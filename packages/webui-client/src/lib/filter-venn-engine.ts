import type { FilterEvalInput, FilterField } from '@elysia-ai/webui/contracts'
import { explainFilterAstLocal } from './filter-explain-local.ts'
import {
  type FilterEditorGroupNode,
  type FilterEditorNode,
  getFilterFieldSpec,
  isEditorGroupNode,
  serializeEditorTreeToAst,
  summarizeFilterEditorTree,
} from './filter-model.ts'

const MAX_DIRECT_VENN_CIRCLES = 3
const MIN_CUSTOM_SLICE_SIZE = 2
const CLUSTER_LABEL_MAX_CHARS = 18
const TOP_LEVEL_OPTION_LABEL_MAX_CHARS = 24
const REGION_FORMULA_LABEL_MAX_CHARS = 28
const SHORT_LABEL_ELLIPSIS = '…'

const NULLABLE_STRICT_FIELDS: ReadonlySet<FilterField> = new Set<FilterField>([
  'guildId',
  'threadId',
  'locale',
  'botId',
  'platformUid',
  'principal.level',
  'principal.levelId',
])

const CLUSTER_ORDER = ['platform-bot', 'scene-space', 'user-content'] as const

/** Semantic dimension cluster identifiers used when 4+ top-level conditions exist. */
export type VennDimensionClusterId = (typeof CLUSTER_ORDER)[number]

/** Projection strategy when rendering a rule with 4 or more valid top-level clauses. */
export type VennProjectionMode = 'orthogonal-clusters' | 'custom-slice'

const CLUSTER_META: Readonly<
  Record<
    VennDimensionClusterId,
    {
      readonly label: string
      readonly fields: ReadonlySet<FilterField>
    }
  >
> = {
  'platform-bot': {
    label: '接入平台与 Bot',
    fields: new Set<FilterField>(['platform', 'botId']),
  },
  'scene-space': {
    label: '会话场景与空间频道',
    fields: new Set<FilterField>(['scene', 'isDirect', 'guildId', 'channelId', 'threadId']),
  },
  'user-content': {
    label: '用户身份权限与内容',
    fields: new Set<FilterField>([
      'userId',
      'platformUid',
      'principal.level',
      'principal.levelId',
      'isSelf',
      'isBot',
      'isMentionedSelf',
      'locale',
      'text',
    ]),
  },
}

const CIRCLE_STROKE_VARS: readonly string[] = [
  'var(--studio-accent)',
  'var(--studio-gilt)',
  'var(--studio-crest-solid)',
]

/** Circle definition mapped to one bit of the Venn region bitmask. */
export interface VennCircleSpec {
  readonly bitIndex: number
  readonly id: string
  readonly shortLabel: string
  readonly fullLabel: string
  readonly childCount: number
  readonly strokeColorVar: string
  readonly memberNodes: readonly FilterEditorNode[]
  readonly node: FilterEditorNode
}

/** Satisfaction breakdown entry for one circle inside a disjoint Venn region. */
export interface VennClauseBreakdownItem {
  readonly label: string
  readonly isMatched: boolean
}

/** One mutually exclusive, collectively exhaustive region inside Universe $U$. */
export interface VennRegionSpec {
  readonly mask: number
  readonly regionKey: string
  readonly isPass: boolean
  readonly humanFormula: string
  readonly clauseBreakdown: readonly VennClauseBreakdownItem[]
}

/** Selectable top-level clause item offered in custom-slice projection mode. */
export interface VennTopLevelOption {
  readonly uid: string
  readonly index: number
  readonly label: string
}

/** Complete Boolean set model powering {@link FilterScopeVennDiagram}. */
export interface VennModel {
  readonly isUnrestricted: boolean
  readonly isRootNegated: boolean
  readonly rootCombinator: 'and' | 'or'
  readonly circleCount: 0 | 1 | 2 | 3
  readonly totalTopLevelCount: number
  readonly validTopLevelCount: number
  readonly skippedDraftCount: number
  readonly projectionMode: VennProjectionMode
  readonly isClustered: boolean
  readonly unselectedSiblingCount: number
  readonly unselectedSiblingHint: string | null
  readonly circles: readonly VennCircleSpec[]
  readonly regions: readonly VennRegionSpec[]
  readonly passRegionCount: number
  readonly rejectRegionCount: number
  readonly strictNullWarningFields: readonly string[]
  readonly allTopLevelOptions: readonly VennTopLevelOption[]
  readonly selectedCustomUids: readonly string[]
}

/** Evaluated Dry-Run sample location projected onto a disjoint Venn region. */
export interface VennSamplePin {
  readonly mask: number
  readonly isPass: boolean
  readonly fullAstMatched: boolean
  readonly reason: string
}

function truncateLabel(text: string, maxChars = CLUSTER_LABEL_MAX_CHARS): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}${SHORT_LABEL_ELLIPSIS}` : text
}

function collectNodeFields(node: FilterEditorNode, target: FilterField[]): void {
  if (isEditorGroupNode(node)) {
    for (const child of node.children) collectNodeFields(child, target)
    return
  }
  if (node.field) target.push(node.field)
}

function collectStrictNullWarningLabels(node: FilterEditorNode, seenLabels: Set<string>): void {
  if (isEditorGroupNode(node)) {
    for (const child of node.children) collectStrictNullWarningLabels(child, seenLabels)
    return
  }
  if (
    !node.isDraft &&
    node.field &&
    (node.op === 'neq' || node.op === 'nin') &&
    NULLABLE_STRICT_FIELDS.has(node.field)
  ) {
    seenLabels.add(getFilterFieldSpec(node.field)?.label ?? node.field)
  }
}

function classifyNodeDimension(node: FilterEditorNode): VennDimensionClusterId {
  const fields: FilterField[] = []
  collectNodeFields(node, fields)
  if (fields.length === 0) return 'user-content'

  let bestCluster: VennDimensionClusterId = 'user-content'
  let bestScore = -1
  for (const clusterId of CLUSTER_ORDER) {
    const clusterFields = CLUSTER_META[clusterId].fields
    const score = fields.filter((field) => clusterFields.has(field)).length
    if (score > bestScore) {
      bestScore = score
      bestCluster = clusterId
    }
  }
  return bestCluster
}

function wrapClusterNodes(
  clusterId: VennDimensionClusterId,
  members: readonly FilterEditorNode[],
  rootOp: 'and' | 'or',
): FilterEditorNode {
  if (members.length === 1 && members[0] !== undefined) return members[0]
  return {
    _uid: `venn_cluster_${clusterId}`,
    op: rootOp,
    isNegated: false,
    children: members,
  }
}

function buildClusteredCircles(
  validChildren: readonly FilterEditorNode[],
  rootOp: 'and' | 'or',
): readonly VennCircleSpec[] {
  const buckets = new Map<VennDimensionClusterId, FilterEditorNode[]>()
  for (const child of validChildren) {
    const clusterId = classifyNodeDimension(child)
    const list = buckets.get(clusterId) ?? []
    list.push(child)
    buckets.set(clusterId, list)
  }

  const circles: VennCircleSpec[] = []
  for (const clusterId of CLUSTER_ORDER) {
    const members = buckets.get(clusterId)
    if (!members || members.length === 0) continue
    const bitIndex = circles.length
    const clusterLabel = CLUSTER_META[clusterId].label
    const countSuffix = members.length > 1 ? ` (${members.length})` : ''
    circles.push({
      bitIndex,
      id: clusterId,
      shortLabel: `${clusterLabel}${countSuffix}`,
      fullLabel:
        members.length === 1 && members[0] !== undefined
          ? summarizeFilterEditorTree(members[0])
          : `${clusterLabel}：${members.map(summarizeFilterEditorTree).join(rootOp === 'and' ? ' 且 ' : ' 或 ')}`,
      childCount: members.length,
      strokeColorVar: CIRCLE_STROKE_VARS[bitIndex] ?? 'var(--studio-accent)',
      memberNodes: members,
      node: wrapClusterNodes(clusterId, members, rootOp),
    })
  }
  return circles
}

function buildDirectCircles(nodes: readonly FilterEditorNode[]): readonly VennCircleSpec[] {
  return nodes.slice(0, MAX_DIRECT_VENN_CIRCLES).map((node, bitIndex) => {
    const fullLabel = summarizeFilterEditorTree(node)
    return {
      bitIndex,
      id: node._uid,
      shortLabel: truncateLabel(fullLabel),
      fullLabel,
      childCount: 1,
      strokeColorVar: CIRCLE_STROKE_VARS[bitIndex] ?? 'var(--studio-accent)',
      memberNodes: [node],
      node,
    }
  })
}

function resolveSelectedCustomChildren(
  validChildren: readonly FilterEditorNode[],
  requestedUids: readonly string[] | undefined,
): readonly FilterEditorNode[] {
  const validByUid = new Map(validChildren.map((child) => [child._uid, child]))
  const picked: FilterEditorNode[] = []
  const seen = new Set<string>()

  if (requestedUids) {
    for (const uid of requestedUids) {
      const node = validByUid.get(uid)
      if (!node || seen.has(uid)) continue
      seen.add(uid)
      picked.push(node)
      if (picked.length === MAX_DIRECT_VENN_CIRCLES) break
    }
  }

  if (picked.length >= MIN_CUSTOM_SLICE_SIZE) return picked
  for (const child of validChildren) {
    if (seen.has(child._uid)) continue
    seen.add(child._uid)
    picked.push(child)
    if (picked.length === MAX_DIRECT_VENN_CIRCLES) break
  }
  return picked
}

function buildRegionFormula(clauseBreakdown: readonly VennClauseBreakdownItem[]): string {
  if (clauseBreakdown.length === 0) return '全量入站事件 / 会话全集'
  if (clauseBreakdown.every((item) => !item.isMatched)) return '以上条件均不满足'
  return clauseBreakdown
    .map(
      (item) =>
        `${item.isMatched ? '满足' : '不满足'}「${truncateLabel(item.label, REGION_FORMULA_LABEL_MAX_CHARS)}」`,
    )
    .join(' 且 ')
}

function computeTruthRegions(
  circles: readonly VennCircleSpec[],
  rootCombinator: 'and' | 'or',
  isRootNegated: boolean,
  isUnrestricted: boolean,
): readonly VennRegionSpec[] {
  if (isUnrestricted || circles.length === 0) {
    return [
      {
        mask: 0,
        regionKey: 'universe',
        isPass: isUnrestricted ? true : !isRootNegated,
        humanFormula: isUnrestricted
          ? '全平台、全场景无条件放行（无过滤条件）'
          : '暂无有效条件（默认按空条件策略处理）',
        clauseBreakdown: [],
      },
    ]
  }

  const totalRegions = 1 << circles.length
  const regions: VennRegionSpec[] = []
  for (let mask = 0; mask < totalRegions; mask += 1) {
    const clauseBreakdown = circles.map((circle) => ({
      label: circle.fullLabel,
      isMatched: (mask & (1 << circle.bitIndex)) !== 0,
    }))
    const isRawMatched =
      rootCombinator === 'and'
        ? clauseBreakdown.every((item) => item.isMatched)
        : clauseBreakdown.some((item) => item.isMatched)
    const isPass = isRootNegated ? !isRawMatched : isRawMatched
    const regionKey = `m${mask.toString(2).padStart(circles.length, '0')}`
    regions.push({
      mask,
      regionKey,
      isPass,
      humanFormula: buildRegionFormula(clauseBreakdown),
      clauseBreakdown,
    })
  }
  return regions
}

/** Options accepted by {@link buildFilterVennModel}. */
export interface BuildFilterVennOptions {
  /** When `true`, models unrestricted `filter: null` (single emerald universe). */
  readonly isUnrestricted: boolean
  /** Projection strategy when 4 or more valid top-level clauses exist. */
  readonly projectionMode?: VennProjectionMode
  /** Selected top-level `_uid` keys when `projectionMode` is `'custom-slice'`. */
  readonly customSelectedUids?: readonly string[]
}

interface ResolvedVennProjection {
  readonly circles: readonly VennCircleSpec[]
  readonly isClustered: boolean
  readonly unselectedSiblingCount: number
  readonly unselectedSiblingHint: string | null
  readonly selectedCustomUids: readonly string[]
}

function resolveVennProjection(
  validChildren: readonly FilterEditorNode[],
  rootOp: 'and' | 'or',
  projectionMode: VennProjectionMode,
  customSelectedUids: readonly string[] | undefined,
): ResolvedVennProjection {
  if (validChildren.length === 0) {
    return {
      circles: [],
      isClustered: false,
      unselectedSiblingCount: 0,
      unselectedSiblingHint: null,
      selectedCustomUids: [],
    }
  }
  if (validChildren.length <= MAX_DIRECT_VENN_CIRCLES) {
    return {
      circles: buildDirectCircles(validChildren),
      isClustered: false,
      unselectedSiblingCount: 0,
      unselectedSiblingHint: null,
      selectedCustomUids: [],
    }
  }
  if (projectionMode === 'custom-slice') {
    const pickedNodes = resolveSelectedCustomChildren(validChildren, customSelectedUids)
    const unselectedSiblingCount = validChildren.length - pickedNodes.length
    const neutralLabel = rootOp === 'and' ? '默认满足态' : '默认未命中态'
    return {
      circles: buildDirectCircles(pickedNodes),
      isClustered: false,
      unselectedSiblingCount,
      unselectedSiblingHint:
        unselectedSiblingCount > 0
          ? `其余 ${String(unselectedSiblingCount)} 条并列条件按${neutralLabel}投影`
          : null,
      selectedCustomUids: pickedNodes.map((node) => node._uid),
    }
  }
  return {
    circles: buildClusteredCircles(validChildren, rootOp),
    isClustered: true,
    unselectedSiblingCount: 0,
    unselectedSiblingHint: null,
    selectedCustomUids: [],
  }
}

/**
 * Compile a {@link FilterEditorGroupNode} into a mathematically exact Boolean set Venn model
 * covering $k \in \{0, 1, 2, 3\}$ circles (automatically clustering $k \ge 4$ top-level clauses
 * into 3 orthogonal semantic dimensions, or projecting a user-chosen 2–3 clause slice).
 *
 * @param tree - Controlled root editor group node.
 * @param options - Unrestricted toggle and optional projection strategy.
 * @returns Deterministic {@link VennModel} ready for SVG rendering and Dry-Run pin placement.
 */
export function buildFilterVennModel(
  tree: FilterEditorGroupNode,
  options: BuildFilterVennOptions,
): VennModel {
  const { isUnrestricted, projectionMode = 'orthogonal-clusters', customSelectedUids } = options
  const totalTopLevelCount = isUnrestricted ? 0 : tree.children.length
  const validChildren = isUnrestricted
    ? []
    : tree.children.filter((child) => serializeEditorTreeToAst(child).isValid)
  const skippedDraftCount = Math.max(0, totalTopLevelCount - validChildren.length)

  const strictNullLabels = new Set<string>()
  if (!isUnrestricted) {
    for (const child of validChildren) collectStrictNullWarningLabels(child, strictNullLabels)
  }

  const allTopLevelOptions: VennTopLevelOption[] = validChildren.map((child, index) => ({
    uid: child._uid,
    index,
    label: truncateLabel(summarizeFilterEditorTree(child), TOP_LEVEL_OPTION_LABEL_MAX_CHARS),
  }))

  const projection = resolveVennProjection(
    validChildren,
    tree.op,
    projectionMode,
    customSelectedUids,
  )
  const isModelUnrestricted = isUnrestricted || validChildren.length === 0
  const regions = computeTruthRegions(
    projection.circles,
    tree.op,
    tree.isNegated,
    isModelUnrestricted,
  )
  const passRegionCount = regions.filter((region) => region.isPass).length

  return {
    isUnrestricted: isModelUnrestricted,
    isRootNegated: tree.isNegated,
    rootCombinator: tree.op,
    circleCount: projection.circles.length as 0 | 1 | 2 | 3,
    totalTopLevelCount,
    validTopLevelCount: validChildren.length,
    skippedDraftCount,
    projectionMode,
    isClustered: projection.isClustered,
    unselectedSiblingCount: projection.unselectedSiblingCount,
    unselectedSiblingHint: projection.unselectedSiblingHint,
    circles: projection.circles,
    regions,
    passRegionCount,
    rejectRegionCount: regions.length - passRegionCount,
    strictNullWarningFields: [...strictNullLabels],
    allTopLevelOptions,
    selectedCustomUids: projection.selectedCustomUids,
  }
}

/**
 * Evaluate a simulated Dry-Run input against a {@link VennModel} using the browser-side
 * strict-null evaluator (`explainFilterAstLocal`) to locate the exact disjoint Venn region.
 *
 * @param model - Compiled Boolean Venn model.
 * @param tree - Full root editor tree (used to verify overall verdict in custom-slice mode).
 * @param evalInput - Simulated message/session context, or `null` when unavailable.
 * @returns Sample pin coordinates bitmask and verdict, or `null` if no sample input is provided.
 */
export function evaluateVennSamplePin(
  model: VennModel,
  tree: FilterEditorGroupNode,
  evalInput: FilterEvalInput | null,
): VennSamplePin | null {
  if (!evalInput) return null
  if (model.isUnrestricted || model.circleCount === 0) {
    return {
      mask: 0,
      isPass: model.regions[0]?.isPass ?? true,
      fullAstMatched: model.regions[0]?.isPass ?? true,
      reason: model.isUnrestricted ? '无限制全量放行' : '暂无有效条件',
    }
  }

  let mask = 0
  for (const circle of model.circles) {
    const serializedCircle = serializeEditorTreeToAst(circle.node)
    if (!serializedCircle.isValid) continue
    const explain = explainFilterAstLocal(serializedCircle.ast, evalInput)
    if (explain.matched) mask |= 1 << circle.bitIndex
  }

  const matchedRegion = model.regions.find((region) => region.mask === mask)
  const isRegionPass = matchedRegion?.isPass ?? false
  const fullAstResult = serializeEditorTreeToAst(tree)
  const isFullAstMatched = fullAstResult.isValid
    ? explainFilterAstLocal(fullAstResult.ast, evalInput).matched
    : isRegionPass

  return {
    mask,
    isPass: isRegionPass,
    fullAstMatched: isFullAstMatched,
    reason: matchedRegion?.humanFormula ?? '',
  }
}
