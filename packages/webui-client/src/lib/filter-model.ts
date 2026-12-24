import type {
  FilterField as ContractFilterField,
  FilterExplainNode,
  FilterNode,
} from '@elysia-ai/webui/contracts'

export type { FilterEvalInput, FilterExplainNode, FilterNode } from '@elysia-ai/webui/contracts'

const SUMMARY_CHIP_PREVIEW_LIMIT = 3
const BULK_CHIP_SPLIT_PATTERN = /[,，;；\s\r\n\t]+/
const EVALUATOR_REASON_PATTERN = /^(Predicate|Field|Short-circuited|At least|All |Negated)/
const SHORT_CIRCUITED_TEXT = '前面的条件已决定结果，已跳过'
const GROUP_EXPLAIN_TEXT: Readonly<Record<'and' | 'or' | 'not', readonly [string, string]>> = {
  and: ['全部条件都满足', '有条件不满足'],
  or: ['至少一个条件满足', '所有条件都不满足'],
  not: ['取反后成立', '取反后不成立'],
}
const NAN_SIGNATURE_SENTINEL = '__NaN__'
const DEFAULT_EXPLAIN_FIELD_LABEL = '字段'
const UNSELECTED_FIELD_LABEL = '未选字段'
const INCOMPLETE_CONDITION_SUMMARY = '（未完成条件）'
const EMPTY_GROUP_SUMMARY = '（空条件分组）'

/** Threshold above which the UI advises moving static lists into `channel_rules`. */
export const LARGE_CHIP_SET_THRESHOLD = 100

/** Localized Chinese labels for canonical cross-platform conversation scenes. */
export const FILTER_SCENE_LABELS: Readonly<Record<string, string>> = {
  direct: '私聊',
  group: '群组',
  channel: '子频道',
  thread: '子话题',
  live: '直播间',
  webui: 'WebUI',
}

/** Localized Chinese labels for common messaging/host platforms. */
export const FILTER_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  qq: 'QQ 官方',
  onebot: 'OneBot / QQ',
  discord: 'Discord',
  telegram: 'Telegram',
  lark: '飞书',
  satori: 'Satori',
  bililive: 'BiliLive',
  webui: 'WebUI',
}

/** Structured leaf summary node used by {@link RuleExecutionSummary}. */
export interface FilterSummaryLeaf {
  readonly kind: 'leaf'
  readonly uid: string
  readonly isDraft: boolean
  readonly isNegated: boolean
  readonly field: FilterField | ''
  readonly fieldLabel: string
  readonly opLabel: string
  readonly values: readonly string[]
}

/** Structured group summary node used by {@link RuleExecutionSummary}. */
export interface FilterSummaryGroup {
  readonly kind: 'group'
  readonly uid: string
  readonly op: 'and' | 'or'
  readonly isNegated: boolean
  readonly children: readonly FilterSummaryNode[]
}

/** Discriminated union of structured summary tree nodes. */
export type FilterSummaryNode = FilterSummaryLeaf | FilterSummaryGroup

/** Canonical cross-platform conversation scene values mirroring `@elysia-ai/webui/contracts`. */
export const FilterScene = {
  DIRECT: 'direct',
  GROUP: 'group',
  CHANNEL: 'channel',
  THREAD: 'thread',
  LIVE: 'live',
  WEBUI: 'webui',
} as const

/** Union of all canonical {@link FilterScene} identifiers. */
export type FilterScene = (typeof FilterScene)[keyof typeof FilterScene]

/** Whitelisted runtime fields addressable by Filter AST predicates (aligned with 424-filter-engine). */
export const FilterField = {
  PLATFORM: 'platform',
  BOT_ID: 'botId',
  SCENE: 'scene',
  GUILD_ID: 'guildId',
  CHANNEL_ID: 'channelId',
  THREAD_ID: 'threadId',
  USER_ID: 'userId',
  PLATFORM_UID: 'platformUid',
  IS_DIRECT: 'isDirect',
  IS_SELF: 'isSelf',
  IS_BOT: 'isBot',
  IS_MENTIONED_SELF: 'isMentionedSelf',
  LOCALE: 'locale',
  TEXT: 'text',
  USER_LEVEL: 'principal.level',
  USER_LEVEL_ID: 'principal.levelId',
} as const satisfies Record<string, ContractFilterField>

/** Union of all whitelisted {@link FilterField} identifiers. */
export type FilterField = ContractFilterField

/** Supported primitive value kinds for filter fields. */
export type FilterValueKind = 'string' | 'number' | 'boolean'

/** Supported leaf operator identifiers in the visual rule editor. */
export type FilterLeafOp = Exclude<FilterNode['op'], 'and' | 'or' | 'not'>

/** Field metadata powering dropdown selectors and type-safe input rendering. */
export interface FilterFieldSpec {
  readonly field: FilterField
  readonly label: string
  readonly valueKind: FilterValueKind
  readonly placeholder: string
}

/** Operator metadata powering operator selectors and Chinese summary generation. */
export interface FilterOperatorSpec {
  readonly op: FilterLeafOp
  readonly label: string
  readonly summaryVerb: string
  readonly valueKinds: readonly FilterValueKind[]
}

/** Group node in the client-side visual editor carrying a stable immutable `_uid`. */
export interface FilterEditorGroupNode {
  readonly _uid: string
  readonly op: 'and' | 'or'
  readonly isNegated: boolean
  readonly children: readonly FilterEditorNode[]
}

/** Leaf predicate node in the client-side visual editor carrying `_uid` and draft guard. */
export type FilterEditorLeafNode =
  | {
      readonly _uid: string
      readonly op: 'eq'
      readonly field: FilterField | ''
      readonly value: string | number | boolean
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'neq'
      readonly field: FilterField | ''
      readonly value: string | number | boolean
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'in'
      readonly field: FilterField | ''
      readonly values: readonly (string | number)[]
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'nin'
      readonly field: FilterField | ''
      readonly values: readonly (string | number)[]
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'gt'
      readonly field: FilterField | ''
      readonly value: number
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'gte'
      readonly field: FilterField | ''
      readonly value: number
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'lt'
      readonly field: FilterField | ''
      readonly value: number
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'lte'
      readonly field: FilterField | ''
      readonly value: number
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'starts_with'
      readonly field: FilterField | ''
      readonly value: string
      readonly ignoreCase?: boolean
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'contains'
      readonly field: FilterField | ''
      readonly value: string
      readonly ignoreCase?: boolean
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'glob'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly ignoreCase?: boolean
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'regex'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly flags?: '' | 'i'
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'is_null'
      readonly field: FilterField | ''
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'not_null'
      readonly field: FilterField | ''
      readonly isNegated?: boolean
      readonly isDraft?: boolean
    }

/** Editable filter tree node (group or leaf) with stable React key `_uid`. */
export type FilterEditorNode = FilterEditorGroupNode | FilterEditorLeafNode

/** Result returned when parsing bulk-pasted ID chips. */
export interface BulkChipParseResult {
  readonly added: readonly string[]
  readonly duplicates: readonly string[]
  readonly nextValues: readonly string[]
}

/** Result of converting an editor tree into a strict backend `FilterNode` AST. */
export type SerializeEditorResult =
  | { readonly isValid: true; readonly ast: FilterNode }
  | { readonly isValid: false; readonly invalidUids: readonly string[] }

/** Result of converting a root editor group where 0 conditions means unrestricted (`null`). */
export type SerializeRootEditorResult =
  | {
      readonly isValid: true
      readonly ast: FilterNode | null
      readonly invalidUids: readonly string[]
    }
  | { readonly isValid: false; readonly ast: null; readonly invalidUids: readonly string[] }

/** Catalog of all 16 whitelisted filter fields with Chinese labels and strict value kinds. */
export const FILTER_FIELD_SPECS: readonly FilterFieldSpec[] = [
  {
    field: FilterField.PLATFORM,
    label: '平台',
    valueKind: 'string',
    placeholder: 'discord / onebot / telegram',
  },
  {
    field: FilterField.BOT_ID,
    label: '机器人',
    valueKind: 'string',
    placeholder: 'bot-1',
  },
  {
    field: FilterField.SCENE,
    label: '会话场景',
    valueKind: 'string',
    placeholder: 'direct / group / channel / thread / live / webui',
  },
  {
    field: FilterField.GUILD_ID,
    label: '空间 / 群组 ID',
    valueKind: 'string',
    placeholder: 'Discord 服务器 / QQ 群 ID',
  },
  {
    field: FilterField.CHANNEL_ID,
    label: '频道 / 会话 ID',
    valueKind: 'string',
    placeholder: '子频道 / 直播间房号',
  },
  {
    field: FilterField.THREAD_ID,
    label: '子话题',
    valueKind: 'string',
    placeholder: 'thread-1',
  },
  {
    field: FilterField.USER_ID,
    label: '用户',
    valueKind: 'string',
    placeholder: 'u_1001',
  },
  {
    field: FilterField.PLATFORM_UID,
    label: '平台用户编号',
    valueKind: 'string',
    placeholder: '281930123',
  },
  {
    field: FilterField.IS_DIRECT,
    label: '是否私聊',
    valueKind: 'boolean',
    placeholder: 'true',
  },
  {
    field: FilterField.IS_SELF,
    label: '机器人自身发送',
    valueKind: 'boolean',
    placeholder: 'false',
  },
  {
    field: FilterField.IS_BOT,
    label: '发送者为机器人',
    valueKind: 'boolean',
    placeholder: 'false',
  },
  {
    field: FilterField.IS_MENTIONED_SELF,
    label: '提及机器人',
    valueKind: 'boolean',
    placeholder: 'true',
  },
  {
    field: FilterField.LOCALE,
    label: '语言区域',
    valueKind: 'string',
    placeholder: 'zh-CN',
  },
  { field: FilterField.TEXT, label: '消息内容', valueKind: 'string', placeholder: '/help' },
  {
    field: FilterField.USER_LEVEL,
    label: '权限等级值',
    valueKind: 'number',
    placeholder: '100',
  },
  {
    field: FilterField.USER_LEVEL_ID,
    label: '权限等级',
    valueKind: 'string',
    placeholder: 'admin',
  },
]

/** Catalog of all leaf operators paired with their compatible field value kinds. */
const FILTER_OPERATOR_SPECS: readonly FilterOperatorSpec[] = [
  { op: 'eq', label: '等于', summaryVerb: '=', valueKinds: ['string', 'number', 'boolean'] },
  {
    op: 'neq',
    label: '不等于',
    summaryVerb: '!=',
    valueKinds: ['string', 'number', 'boolean'],
  },
  { op: 'in', label: '属于列表', summaryVerb: '属于', valueKinds: ['string', 'number'] },
  {
    op: 'nin',
    label: '不在列表中',
    summaryVerb: '不属于',
    valueKinds: ['string', 'number'],
  },
  { op: 'starts_with', label: '开头是', summaryVerb: '前缀为', valueKinds: ['string'] },
  { op: 'contains', label: '包含', summaryVerb: '包含', valueKinds: ['string'] },
  { op: 'glob', label: '通配符匹配', summaryVerb: '通配', valueKinds: ['string'] },
  { op: 'regex', label: '正则匹配', summaryVerb: '正则匹配', valueKinds: ['string'] },
  { op: 'gt', label: '大于', summaryVerb: '>', valueKinds: ['number'] },
  { op: 'gte', label: '大于等于', summaryVerb: '>=', valueKinds: ['number'] },
  { op: 'lt', label: '小于', summaryVerb: '<', valueKinds: ['number'] },
  { op: 'lte', label: '小于等于', summaryVerb: '<=', valueKinds: ['number'] },
  {
    op: 'is_null',
    label: '为空 / 缺失',
    summaryVerb: '缺失',
    valueKinds: ['string', 'number', 'boolean'],
  },
  {
    op: 'not_null',
    label: '不为空 / 存在',
    summaryVerb: '存在',
    valueKinds: ['string', 'number', 'boolean'],
  },
]

const FIELD_SPEC_MAP: ReadonlyMap<string, FilterFieldSpec> = new Map(
  FILTER_FIELD_SPECS.map((spec) => [spec.field, spec]),
)
const OP_SPEC_MAP: ReadonlyMap<string, FilterOperatorSpec> = new Map(
  FILTER_OPERATOR_SPECS.map((spec) => [spec.op, spec]),
)

const LOGICAL_OP_LABELS: Readonly<Record<'and' | 'or' | 'not', string>> = {
  and: '全部满足',
  or: '任一满足',
  not: '取反',
}

const DEFAULT_EQUALITY_VALUE_BY_KIND: Readonly<Record<FilterValueKind, string | number | boolean>> =
  {
    boolean: true,
    number: 0,
    string: '',
  }

let nextNodeCounter = 0

/**
 * Generate a monotonic unique client-side identifier for React list `key` stability.
 *
 * @returns Stable node identifier never reused after deletion.
 */
function createStableNodeUid(): string {
  nextNodeCounter += 1
  return `fnode_${String(nextNodeCounter)}`
}

/**
 * Look up field metadata for a whitelisted {@link FilterField}.
 *
 * @param field - Field identifier or empty draft string.
 * @returns Matching field specification or `undefined` when unset.
 */
export function getFilterFieldSpec(field: FilterField | ''): FilterFieldSpec | undefined {
  return FIELD_SPEC_MAP.get(field)
}

/**
 * Resolve a localized Chinese label for any logical or leaf filter operator code.
 *
 * @param op - Filter AST operator identifier.
 * @returns Chinese label or the raw code if unrecognized.
 */
export function getFilterOperatorLabel(op: string): string {
  if (op === 'and' || op === 'or' || op === 'not') {
    return LOGICAL_OP_LABELS[op]
  }
  return OP_SPEC_MAP.get(op)?.label ?? op
}

function resolveFieldLabel(field: string | undefined, fallback: string): string {
  if (!field) return fallback
  return FIELD_SPEC_MAP.get(field)?.label ?? field
}

/**
 * Describe one node of a filter evaluation trace in plain Chinese. Only the evaluator's
 * built-in English diagnostics are rewritten; reasons that are already human-written
 * (localized local checks, unsafe-regex rejections) are shown unchanged.
 *
 * @param node - Explain node returned by `filters/explain` or the local evaluator.
 * @returns Short sentence such as `平台 满足「等于」` or `群号 为空，不满足条件`.
 */
export function describeExplainNode(node: FilterExplainNode): string {
  if (!EVALUATOR_REASON_PATTERN.test(node.reason)) return node.reason
  if (node.isShortCircuited) return SHORT_CIRCUITED_TEXT
  if (node.op === 'and' || node.op === 'or' || node.op === 'not') {
    const [matchedText, unmatchedText] = GROUP_EXPLAIN_TEXT[node.op]
    return node.matched ? matchedText : unmatchedText
  }
  const fieldLabel = resolveFieldLabel(node.field, DEFAULT_EXPLAIN_FIELD_LABEL)
  const isValueMissing = node.actualValue === undefined || node.actualValue === null
  if (isValueMissing && !node.matched) return `${fieldLabel} 为空，不满足条件`
  const opLabel = getFilterOperatorLabel(node.op)
  return `${fieldLabel} ${node.matched ? '满足' : '不满足'}「${opLabel}」`
}

/**
 * List operators valid for the given field's value type.
 *
 * @param field - Field identifier or empty draft string.
 * @returns Compatible leaf operator specifications.
 */
export function listOperatorsForField(field: FilterField | ''): readonly FilterOperatorSpec[] {
  const spec = FIELD_SPEC_MAP.get(field)
  if (!spec) return FILTER_OPERATOR_SPECS
  return FILTER_OPERATOR_SPECS.filter((item) => item.valueKinds.includes(spec.valueKind))
}

/**
 * Check whether an editor node is a logical group (`and` / `or`).
 *
 * @param node - Candidate editor node.
 * @returns `true` if the node is a group container.
 */
export function isEditorGroupNode(node: FilterEditorNode): node is FilterEditorGroupNode {
  return node.op === 'and' || node.op === 'or'
}

/**
 * Create an incomplete draft leaf node isolated from AST serialization until filled.
 *
 * @returns New draft leaf node with a unique `_uid`.
 */
export function createDraftLeafNode(): FilterEditorLeafNode {
  return {
    _uid: createStableNodeUid(),
    op: 'eq',
    field: '',
    value: '',
    isDraft: true,
  }
}

/**
 * Create a new logical group node (`and` / `or`) with a unique `_uid`.
 *
 * @param op - Logical combinator (`'and'` or `'or'`).
 * @param children - Optional initial children; defaults to a single draft leaf.
 * @param isNegated - Whether the group is wrapped in `not`.
 * @returns New group node.
 */
export function createEditorGroupNode(
  op: 'and' | 'or' = 'and',
  children: readonly FilterEditorNode[] = [createDraftLeafNode()],
  isNegated = false,
): FilterEditorGroupNode {
  return {
    _uid: createStableNodeUid(),
    op,
    isNegated,
    children,
  }
}

/**
 * Parse bulk-pasted group/user IDs split by English/Chinese commas, semicolons, whitespace,
 * or newlines, deduplicating and coercing every token strictly to a string.
 *
 * @param rawText - Raw pasted or typed input text.
 * @param existingValues - Already-selected string tokens in the chip list.
 * @returns Added unique string tokens, skipped duplicates, and merged list.
 */
export function parseBulkChipTokens(
  rawText: string,
  existingValues: readonly string[],
): BulkChipParseResult {
  const normalizedExisting = existingValues.map((item) => String(item))
  const seen = new Set(normalizedExisting)
  const added: string[] = []
  const duplicates: string[] = []

  for (const segment of rawText.split(BULK_CHIP_SPLIT_PATTERN)) {
    const token = segment.trim()
    if (token.length === 0) continue
    if (seen.has(token)) {
      duplicates.push(token)
      continue
    }
    seen.add(token)
    added.push(token)
  }

  return {
    added,
    duplicates,
    nextValues: [...normalizedExisting, ...added],
  }
}

function hydrateLeafNode(
  node: Exclude<FilterNode, { op: 'and' | 'or' | 'not' }>,
  isNegated: boolean,
): FilterEditorLeafNode {
  const _uid = createStableNodeUid()
  const base = isNegated ? { _uid, isNegated: true as const } : { _uid }
  if (node.op === 'in' || node.op === 'nin') {
    return { ...base, op: node.op, field: node.field, values: [...node.values] }
  }
  if (node.op === 'is_null' || node.op === 'not_null') {
    return { ...base, op: node.op, field: node.field }
  }
  if (node.op === 'glob') {
    return {
      ...base,
      op: 'glob',
      field: node.field,
      pattern: node.pattern,
      ignoreCase: node.ignoreCase,
    }
  }
  if (node.op === 'regex') {
    return { ...base, op: 'regex', field: node.field, pattern: node.pattern, flags: node.flags }
  }
  if (node.op === 'starts_with' || node.op === 'contains') {
    return {
      ...base,
      op: node.op,
      field: node.field,
      value: node.value,
      ignoreCase: node.ignoreCase,
    }
  }
  return { ...base, op: node.op, field: node.field, value: node.value } as FilterEditorLeafNode
}

function hydrateEditorNode(ast: FilterNode): FilterEditorNode {
  if (ast.op === 'and' || ast.op === 'or') {
    return {
      _uid: createStableNodeUid(),
      op: ast.op,
      isNegated: false,
      children: ast.children.map(hydrateEditorNode),
    }
  }
  if (ast.op === 'not') {
    if (ast.child.op === 'and' || ast.child.op === 'or') {
      return {
        _uid: createStableNodeUid(),
        op: ast.child.op,
        isNegated: true,
        children: ast.child.children.map(hydrateEditorNode),
      }
    }
    if (ast.child.op === 'not') {
      return createEditorGroupNode('and', [hydrateEditorNode(ast.child)], true)
    }
    return hydrateLeafNode(ast.child, true)
  }
  return hydrateLeafNode(ast, false)
}

/**
 * Hydrate a backend `FilterNode` AST into a root {@link FilterEditorGroupNode} with stable `_uid` keys.
 *
 * @param ast - Authoritative filter AST or `null` for a fresh rule.
 * @returns Root group node ready for visual editing.
 */
export function hydrateEditorTree(ast: FilterNode | null): FilterEditorGroupNode {
  if (!ast) return createEditorGroupNode('and')
  const hydrated = hydrateEditorNode(ast)
  return isEditorGroupNode(hydrated) ? hydrated : createEditorGroupNode('and', [hydrated], false)
}

/**
 * Hydrate a root rule AST where `null` means 0 conditions (universal pass) instead of
 * seeding a blank draft row.
 *
 * @param ast - Authoritative filter AST or `null` for unrestricted pass.
 * @returns Root group node ready for zero-toggle visual editing.
 */
export function hydrateRootEditorTree(ast: FilterNode | null): FilterEditorGroupNode {
  if (!ast) return createEditorGroupNode('and', [], false)
  return hydrateEditorTree(ast)
}

function coerceLeafValuesForKind(
  values: readonly (string | number)[],
  kind: FilterValueKind,
): readonly (string | number)[] | null {
  if (kind === 'boolean' || values.length === 0) return null
  if (kind === 'string') return values.map((item) => String(item))
  const numbers: number[] = []
  for (const item of values) {
    const parsed = Number(item)
    if (!Number.isFinite(parsed)) return null
    numbers.push(parsed)
  }
  return numbers
}

function serializeLeafNode(node: FilterEditorLeafNode): FilterNode | null {
  if (node.isDraft || !node.field) return null
  const spec = FIELD_SPEC_MAP.get(node.field)
  if (!spec) return null

  const baseAst = buildSerializedLeafAst(node, node.field, spec.valueKind)
  if (!baseAst) return null
  return node.isNegated ? { op: 'not', child: baseAst } : baseAst
}

function serializeStringPatternLeaf(
  node: Extract<FilterEditorLeafNode, { op: 'starts_with' | 'contains' | 'glob' | 'regex' }>,
  field: FilterField,
): FilterNode | null {
  if (node.op === 'starts_with' || node.op === 'contains') {
    if (node.value.trim().length === 0) return null
    return {
      op: node.op,
      field,
      value: node.value,
      ...(node.ignoreCase ? { ignoreCase: true } : {}),
    }
  }
  if (node.pattern.trim().length === 0) return null
  if (node.op === 'glob') {
    return {
      op: 'glob',
      field,
      pattern: node.pattern,
      ...(node.ignoreCase ? { ignoreCase: true } : {}),
    }
  }
  return { op: 'regex', field, pattern: node.pattern, ...(node.flags ? { flags: node.flags } : {}) }
}

function buildSerializedLeafAst(
  node: FilterEditorLeafNode,
  field: FilterField,
  valueKind: FilterValueKind,
): FilterNode | null {
  if (node.op === 'is_null' || node.op === 'not_null') return { op: node.op, field }
  if (node.op === 'in' || node.op === 'nin') {
    const coerced = coerceLeafValuesForKind(node.values, valueKind)
    return coerced ? { op: node.op, field, values: coerced } : null
  }
  if (node.op === 'eq' || node.op === 'neq') {
    return serializeEqualityLeaf(node.op, field, node.value, valueKind)
  }
  if (node.op === 'gt' || node.op === 'gte' || node.op === 'lt' || node.op === 'lte') {
    return valueKind === 'number' && Number.isFinite(node.value)
      ? { op: node.op, field, value: node.value }
      : null
  }
  return valueKind === 'string' ? serializeStringPatternLeaf(node, field) : null
}

function serializeEqualityLeaf(
  op: 'eq' | 'neq',
  field: FilterField,
  value: string | number | boolean,
  valueKind: FilterValueKind,
): FilterNode | null {
  if (valueKind === 'boolean') {
    return { op, field, value: typeof value === 'boolean' ? value : value === 'true' }
  }
  if (valueKind === 'number') {
    if (typeof value === 'boolean' || (typeof value === 'string' && value.trim().length === 0)) {
      return null
    }
    const numValue = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(numValue) ? { op, field, value: numValue } : null
  }
  const strValue = String(value)
  return strValue.trim().length > 0 ? { op, field, value: strValue } : null
}

function convertEditorNodeRecursive(
  node: FilterEditorNode,
  invalidUids: string[],
): FilterNode | null {
  if (!isEditorGroupNode(node)) {
    const leafAst = serializeLeafNode(node)
    if (!leafAst) invalidUids.push(node._uid)
    return leafAst
  }
  const serializedChildren: FilterNode[] = []
  for (const child of node.children) {
    const childAst = convertEditorNodeRecursive(child, invalidUids)
    if (childAst) serializedChildren.push(childAst)
  }
  if (serializedChildren.length === 0) {
    invalidUids.push(node._uid)
    return null
  }
  const groupAst: FilterNode = { op: node.op, children: serializedChildren }
  return node.isNegated ? { op: 'not', child: groupAst } : groupAst
}

/**
 * Convert an editor tree into a strict 424-compliant {@link FilterNode} AST.
 * Strips `_uid` / `isDraft` and rejects every empty or draft node so `{}` is never emitted.
 *
 * @param root - Root editor node.
 * @returns Either `{ isValid: true, ast }` or `{ isValid: false, invalidUids }`.
 */
export function serializeEditorTreeToAst(root: FilterEditorNode): SerializeEditorResult {
  const invalidUids: string[] = []
  const ast = convertEditorNodeRecursive(root, invalidUids)
  if (invalidUids.length > 0 || !ast) {
    return { isValid: false, invalidUids }
  }
  return { isValid: true, ast }
}

/**
 * Convert a root editor group into a strict {@link FilterNode} AST where an empty root
 * (`children.length === 0`) represents universal pass (`ast: null`), while nested empty
 * subgroups and incomplete draft leaves still fail validation.
 *
 * @param root - Root editor group node.
 * @returns Validated nullable AST result with any `invalidUids`.
 */
export function serializeRootEditorTreeToAst(
  root: FilterEditorGroupNode,
): SerializeRootEditorResult {
  if (root.children.length === 0) {
    return { isValid: true, ast: null, invalidUids: [] }
  }
  const serialized = serializeEditorTreeToAst(root)
  if (!serialized.isValid) {
    return { isValid: false, ast: null, invalidUids: serialized.invalidUids }
  }
  return { isValid: true, ast: serialized.ast, invalidUids: [] }
}

function collectNodeFieldsRecursive(node: FilterEditorNode, fields: Set<FilterField>): void {
  if (isEditorGroupNode(node)) {
    for (const child of node.children) collectNodeFieldsRecursive(child, fields)
    return
  }
  if (node.field) fields.add(node.field)
}

/**
 * Collect every non-empty {@link FilterField} referenced anywhere inside an editor tree
 * so the simulator can surface rule-relevant context fields automatically.
 *
 * @param root - Controlled root editor group node.
 * @returns Readonly set of referenced filter field identifiers.
 */
export function collectReferencedFilterFields(
  root: FilterEditorGroupNode,
): ReadonlySet<FilterField> {
  const fields = new Set<FilterField>()
  collectNodeFieldsRecursive(root, fields)
  return fields
}

function collectPlatformValuesFromLeaf(
  leaf: {
    readonly op: string
    readonly field: string
    readonly value?: unknown
    readonly values?: readonly (string | number)[]
  },
  platforms: Set<string>,
): void {
  if (leaf.field !== FilterField.PLATFORM) return
  if (leaf.op === 'eq' && typeof leaf.value === 'string') {
    const trimmed = leaf.value.trim()
    if (trimmed.length > 0) platforms.add(trimmed)
    return
  }
  if (leaf.op === 'in' && leaf.values) {
    for (const item of leaf.values) {
      const trimmed = String(item).trim()
      if (trimmed.length > 0) platforms.add(trimmed)
    }
  }
}

function collectPlatformValuesRecursive(node: FilterEditorNode, platforms: Set<string>): void {
  if (isEditorGroupNode(node)) {
    for (const child of node.children) collectPlatformValuesRecursive(child, platforms)
    return
  }
  if (node.isDraft) return
  collectPlatformValuesFromLeaf(node, platforms)
}

/**
 * Extract positive `platform` values (`eq` / `in`) referenced in the current rule AST
 * so users can test rules targeting unmounted adapters transparently.
 *
 * @param root - Controlled root editor group node.
 * @returns Ordered unique list of referenced platform identifiers.
 */
export function collectReferencedPlatformValues(root: FilterEditorGroupNode): readonly string[] {
  const platforms = new Set<string>()
  collectPlatformValuesRecursive(root, platforms)
  return [...platforms]
}

function collectAstMetadataRecursive(
  node: FilterNode,
  fields: Set<FilterField>,
  platforms: Set<string>,
): void {
  if (node.op === 'and' || node.op === 'or') {
    for (const child of node.children) collectAstMetadataRecursive(child, fields, platforms)
    return
  }
  if (node.op === 'not') {
    collectAstMetadataRecursive(node.child, fields, platforms)
    return
  }
  fields.add(node.field)
  collectPlatformValuesFromLeaf(node, platforms)
}

/**
 * Extract referenced filter fields and positive `platform` values directly from a compiled
 * {@link FilterNode} AST so standalone simulator panels stay aligned with rule predicates.
 *
 * @param ast - Compiled filter AST or `null`.
 * @returns Referenced field set and ordered unique referenced platform identifiers.
 */
export function collectFilterAstMetadata(ast: FilterNode | null): {
  readonly fields: ReadonlySet<FilterField>
  readonly platforms: readonly string[]
} {
  const fields = new Set<FilterField>()
  const platforms = new Set<string>()
  if (ast) collectAstMetadataRecursive(ast, fields, platforms)
  return { fields, platforms: [...platforms] }
}

function buildEqualityTransition(
  leaf: FilterEditorLeafNode,
  nextField: FilterField | '',
  resolvedOp: 'eq' | 'neq',
  negationProps: { readonly isNegated?: true },
): FilterEditorLeafNode {
  const spec = FIELD_SPEC_MAP.get(nextField)
  const expectedKind = spec?.valueKind ?? 'string'
  const preservedValue =
    'value' in leaf && typeof leaf.value === expectedKind
      ? leaf.value
      : DEFAULT_EQUALITY_VALUE_BY_KIND[expectedKind]
  const isBlankString = typeof preservedValue === 'string' && preservedValue.trim().length === 0
  return {
    _uid: leaf._uid,
    op: resolvedOp,
    field: nextField,
    value: preservedValue,
    isDraft: !nextField || isBlankString,
    ...negationProps,
  }
}

function buildPatternOrTextTransition(
  leaf: FilterEditorLeafNode,
  nextField: FilterField | '',
  resolvedOp: 'glob' | 'regex' | 'starts_with' | 'contains',
  base: { readonly _uid: string; readonly isNegated?: true },
): FilterEditorLeafNode {
  if (resolvedOp === 'glob' || resolvedOp === 'regex') {
    const prevPattern = 'pattern' in leaf ? leaf.pattern : ''
    const isDraft = !nextField || prevPattern.trim().length === 0
    return resolvedOp === 'glob'
      ? { ...base, op: 'glob', field: nextField, pattern: prevPattern, isDraft }
      : { ...base, op: 'regex', field: nextField, pattern: prevPattern, flags: '', isDraft }
  }
  const prevText = 'value' in leaf && typeof leaf.value === 'string' ? leaf.value : ''
  const isDraft = !nextField || prevText.trim().length === 0
  return { ...base, op: resolvedOp, field: nextField, value: prevText, isDraft }
}

/**
 * Rebuild a leaf node cleanly when the user switches its field or operator while preserving `_uid`.
 *
 * @param leaf - Current leaf node.
 * @param nextField - Newly selected field.
 * @param nextOp - Newly selected operator.
 * @returns Updated leaf node compatible with the new field/operator pair.
 */
export function transitionLeafNode(
  leaf: FilterEditorLeafNode,
  nextField: FilterField | '',
  nextOp: FilterLeafOp,
): FilterEditorLeafNode {
  const allowedOps = listOperatorsForField(nextField)
  const resolvedOp = allowedOps.some((item) => item.op === nextOp)
    ? nextOp
    : (allowedOps[0]?.op ?? 'eq')
  const negationProps = leaf.isNegated ? { isNegated: true as const } : {}
  const base = { _uid: leaf._uid, ...negationProps }

  if (resolvedOp === 'is_null' || resolvedOp === 'not_null') {
    return { ...base, op: resolvedOp, field: nextField, isDraft: !nextField }
  }
  if (resolvedOp === 'in' || resolvedOp === 'nin') {
    const prevValues = leaf.op === 'in' || leaf.op === 'nin' ? leaf.values : []
    return {
      ...base,
      op: resolvedOp,
      field: nextField,
      values: prevValues,
      isDraft: !nextField || prevValues.length === 0,
    }
  }
  if (resolvedOp === 'gt' || resolvedOp === 'gte' || resolvedOp === 'lt' || resolvedOp === 'lte') {
    const prevNum = 'value' in leaf && typeof leaf.value === 'number' ? leaf.value : 0
    return { ...base, op: resolvedOp, field: nextField, value: prevNum, isDraft: !nextField }
  }
  if (
    resolvedOp === 'glob' ||
    resolvedOp === 'regex' ||
    resolvedOp === 'starts_with' ||
    resolvedOp === 'contains'
  ) {
    return buildPatternOrTextTransition(leaf, nextField, resolvedOp, base)
  }
  return buildEqualityTransition(leaf, nextField, resolvedOp, negationProps)
}

/**
 * Immutably update a single node anywhere in the editor tree by its stable `_uid`.
 *
 * @param root - Current root group node.
 * @param targetUid - Target node `_uid`.
 * @param updater - Pure transformation applied to the matching node.
 * @returns New root group node with untouched siblings preserving reference identity.
 */
export function updateEditorNodeByUid(
  root: FilterEditorGroupNode,
  targetUid: string,
  updater: (node: FilterEditorNode) => FilterEditorNode,
): FilterEditorGroupNode {
  if (root._uid === targetUid) {
    const updated = updater(root)
    return isEditorGroupNode(updated) ? updated : root
  }
  let hasChanged = false
  const nextChildren = root.children.map((child) => {
    if (child._uid === targetUid) {
      hasChanged = true
      return updater(child)
    }
    if (!isEditorGroupNode(child)) return child
    const nextGroup = updateEditorNodeByUid(child, targetUid, updater)
    if (nextGroup !== child) hasChanged = true
    return nextGroup
  })
  return hasChanged ? { ...root, children: nextChildren } : root
}

/**
 * Immutably remove a node by its stable `_uid` anywhere inside the editor tree.
 *
 * @param root - Current root group node.
 * @param targetUid - `_uid` of the child node to delete.
 * @returns New root group node without the deleted child.
 */
export function removeEditorNodeByUid(
  root: FilterEditorGroupNode,
  targetUid: string,
): FilterEditorGroupNode {
  let hasChanged = false
  const nextChildren: FilterEditorNode[] = []
  for (const child of root.children) {
    if (child._uid === targetUid) {
      hasChanged = true
      continue
    }
    if (isEditorGroupNode(child)) {
      const nextGroup = removeEditorNodeByUid(child, targetUid)
      if (nextGroup !== child) hasChanged = true
      nextChildren.push(nextGroup)
      continue
    }
    nextChildren.push(child)
  }
  return hasChanged ? { ...root, children: nextChildren } : root
}

/**
 * Format a leaf predicate value into a localized human-readable label (e.g. `discord` → `Discord`,
 * `group` → `群组`, booleans → `是` / `否`).
 *
 * @param field - Field identifier owning the value.
 * @param rawValue - Primitive value stored in the predicate.
 * @returns Localized display label.
 */
export function formatFilterValueLabel(
  field: FilterField | '',
  rawValue: string | number | boolean,
): string {
  if (typeof rawValue === 'boolean') return rawValue ? '是' : '否'
  const text = String(rawValue)
  if (field === FilterField.SCENE) return FILTER_SCENE_LABELS[text] ?? text
  if (field === FilterField.PLATFORM) return FILTER_PLATFORM_LABELS[text] ?? text
  return text
}

function buildCanonicalEditorNode(node: FilterEditorNode): unknown {
  if (isEditorGroupNode(node)) {
    return {
      op: node.op,
      isNegated: node.isNegated,
      children: node.children.map(buildCanonicalEditorNode),
    }
  }
  const common = {
    op: node.op,
    field: node.field,
    isNegated: Boolean(node.isNegated),
    isDraft: Boolean(node.isDraft),
  }
  if (node.op === 'in' || node.op === 'nin') {
    return { ...common, values: node.values.map(String) }
  }
  if (node.op === 'is_null' || node.op === 'not_null') {
    return common
  }
  if (node.op === 'glob') {
    return { ...common, pattern: node.pattern, ignoreCase: Boolean(node.ignoreCase) }
  }
  if (node.op === 'regex') {
    return { ...common, pattern: node.pattern, flags: node.flags ?? '' }
  }
  if (node.op === 'starts_with' || node.op === 'contains') {
    return { ...common, value: node.value, ignoreCase: Boolean(node.ignoreCase) }
  }
  const normalizedValue =
    typeof node.value === 'number' && Number.isNaN(node.value) ? NAN_SIGNATURE_SENTINEL : node.value
  return { ...common, value: normalizedValue }
}

/**
 * Serialize an editor tree into a deterministic `_uid`-free JSON signature so dirty-state
 * checks remain accurate across `A → B → A` edits and re-hydrations.
 *
 * @param tree - Root editor group node or `null`.
 * @returns Stable structural signature string.
 */
export function serializeEditorCanonicalSignature(tree: FilterEditorGroupNode | null): string {
  if (tree === null) return 'null'
  return JSON.stringify(buildCanonicalEditorNode(tree))
}

function buildLeafSummaryValues(node: FilterEditorLeafNode): readonly string[] {
  if (node.op === 'is_null' || node.op === 'not_null') return []
  if (node.op === 'in' || node.op === 'nin') {
    return node.values.map((item) => formatFilterValueLabel(node.field, item))
  }
  if (node.op === 'glob' || node.op === 'regex') {
    return node.pattern.trim().length > 0 ? [node.pattern] : []
  }
  if (
    (typeof node.value === 'number' && !Number.isFinite(node.value)) ||
    (typeof node.value === 'string' && node.value.trim().length === 0)
  ) {
    return []
  }
  return [formatFilterValueLabel(node.field, node.value)]
}

/**
 * Build a structured logical summary tree suitable for rendering rich inline pill formulas
 * in {@link RuleExecutionSummary}.
 *
 * @param node - Root or nested editor node.
 * @returns Structured summary representation preserving groups, negation, and draft state.
 */
export function buildFilterSummaryTree(node: FilterEditorNode): FilterSummaryNode {
  if (isEditorGroupNode(node)) {
    return {
      kind: 'group',
      uid: node._uid,
      op: node.op,
      isNegated: node.isNegated,
      children: node.children.map(buildFilterSummaryTree),
    }
  }
  const values = buildLeafSummaryValues(node)
  const isValueRequired = node.op !== 'is_null' && node.op !== 'not_null'
  const isIncomplete =
    Boolean(node.isDraft) || !node.field || (isValueRequired && values.length === 0)
  return {
    kind: 'leaf',
    uid: node._uid,
    isDraft: isIncomplete,
    isNegated: Boolean(node.isNegated),
    field: node.field,
    fieldLabel: resolveFieldLabel(node.field, UNSELECTED_FIELD_LABEL),
    opLabel: getFilterOperatorLabel(node.op),
    values,
  }
}

function formatLeafCoreSummary(
  node: FilterEditorLeafNode,
  fieldLabel: string,
  opVerb: string,
): string {
  if (node.op === 'in' || node.op === 'nin') {
    const preview = node.values
      .slice(0, SUMMARY_CHIP_PREVIEW_LIMIT)
      .map((item) => formatFilterValueLabel(node.field, item))
      .join('、')
    const suffix =
      node.values.length > SUMMARY_CHIP_PREVIEW_LIMIT ? ` 等 ${node.values.length} 项` : ''
    return `${fieldLabel} ${opVerb} [${preview}${suffix}]`
  }
  if (node.op === 'glob' || node.op === 'regex') {
    return `${fieldLabel} ${opVerb} "${node.pattern}"`
  }
  if (node.op === 'is_null' || node.op === 'not_null') {
    return `${fieldLabel} ${opVerb}`
  }
  const displayValue = formatFilterValueLabel(node.field, node.value)
  return `${fieldLabel} ${opVerb} ${displayValue}`
}

function summarizeLeafNode(node: FilterEditorLeafNode): string {
  if (!node.field) return INCOMPLETE_CONDITION_SUMMARY
  const fieldLabel = resolveFieldLabel(node.field, node.field)
  const opVerb = OP_SPEC_MAP.get(node.op)?.summaryVerb ?? node.op
  const coreSummary = formatLeafCoreSummary(node, fieldLabel, opVerb)
  return node.isNegated ? `排除(${coreSummary})` : coreSummary
}

/**
 * Generate a human-readable Chinese natural-language summary of a filter editor tree.
 *
 * @param node - Root or nested editor node.
 * @returns Readable Chinese summary sentence.
 */
export function summarizeFilterEditorTree(node: FilterEditorNode): string {
  if (!isEditorGroupNode(node)) {
    return summarizeLeafNode(node)
  }
  if (node.children.length === 0) return EMPTY_GROUP_SUMMARY
  const joiner = node.op === 'and' ? '，且 ' : '，或 '
  const joined = node.children.map(summarizeFilterEditorTree).join(joiner)
  const wrapped = node.children.length > 1 ? `(${joined})` : joined
  return node.isNegated ? `排除${wrapped}` : wrapped
}

function populateExplainUidMap(
  editorNode: FilterEditorNode,
  explainNode: FilterExplainNode | undefined,
  result: Map<string, FilterExplainNode>,
): void {
  if (!explainNode) return
  result.set(editorNode._uid, explainNode)
  if (!isEditorGroupNode(editorNode)) return

  const innerExplain =
    editorNode.isNegated && explainNode.op === 'not' ? explainNode.children?.[0] : explainNode
  const explainChildren = innerExplain?.children ?? []
  editorNode.children.forEach((child, index) => {
    populateExplainUidMap(child, explainChildren[index], result)
  })
}

/**
 * Align a backend or local {@link FilterExplainNode} tree to client editor `_uid` keys.
 *
 * @param root - Root editor group node.
 * @param explainTree - Explain tree returned by `filters.explain` or local Dry-Run.
 * @returns Lookup map from `_uid` to its corresponding explain node.
 */
export function mapExplainTreeToEditorUids(
  root: FilterEditorGroupNode,
  explainTree: FilterExplainNode | null,
): ReadonlyMap<string, FilterExplainNode> {
  const result = new Map<string, FilterExplainNode>()
  if (!explainTree) return result
  populateExplainUidMap(root, explainTree, result)
  return result
}
