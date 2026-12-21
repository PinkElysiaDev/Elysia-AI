import { AlertTriangle, Plus, Save, Trash2 } from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import { STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import {
  createDraftLeafNode,
  createEditorGroupNode,
  describeExplainNode,
  FILTER_FIELD_SPECS,
  type FilterEditorGroupNode,
  type FilterEditorLeafNode,
  type FilterEditorNode,
  type FilterExplainNode,
  type FilterField,
  type FilterLeafOp,
  type FilterNode,
  getFilterFieldSpec,
  isEditorGroupNode,
  LARGE_CHIP_SET_THRESHOLD,
  listOperatorsForField,
  mapExplainTreeToEditorUids,
  removeEditorNodeByUid,
  serializeEditorTreeToAst,
  summarizeFilterEditorTree,
  transitionLeafNode,
  updateEditorNodeByUid,
} from '../lib/filter-model.ts'
import { BulkChipInput } from './BulkChipInput.tsx'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioBadge,
  StudioButton,
  StudioSelect,
} from './ui/index.ts'

const EXPLAIN_DOT_SIZE_PX = 5
const MAX_CHIP_COUNT_WARNING_TEXT = '单个列表已超过 100 项，建议改用频道规则管理。'
const INCOMPLETE_LEAF_MESSAGE = '该条件尚未填写完整，请补全字段与值。'
const DEFAULT_GLOB_PLACEHOLDER = '*告警*prod*'
const DEFAULT_REGEX_PLACEHOLDER = '^order-[0-9]{4}$'

type ExplainVisualStatus = 'matched' | 'unmatched' | 'skipped' | 'none'

const EXPLAIN_STATUS_STYLE: Readonly<Record<ExplainVisualStatus, string>> = {
  matched: 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)]',
  unmatched: 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]',
  skipped: 'border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] opacity-80',
  none: 'border-[var(--studio-hairline)] bg-[var(--studio-surface)]',
}

const EXPLAIN_BADGE_META: Readonly<
  Record<
    Exclude<ExplainVisualStatus, 'none'>,
    { readonly label: string; readonly tone: LunarTone; readonly className: string }
  >
> = {
  matched: { label: '放行', tone: 'ok', className: STUDIO_TONE_CLASSES.ok },
  unmatched: { label: '拦截', tone: 'danger', className: STUDIO_TONE_CLASSES.danger },
  skipped: { label: '跳过', tone: 'idle', className: STUDIO_TONE_CLASSES.muted },
}

/** Props accepted by `RuleBuilder`. */
export interface RuleBuilderProps {
  /** Controlled editor tree carrying stable immutable `_uid` keys. */
  readonly tree: FilterEditorGroupNode
  /** Callback invoked on every immutable tree edit. */
  readonly onChange: (nextTree: FilterEditorGroupNode) => void
  /** Optional save callback receiving a strictly validated `FilterNode` AST (never `{}`). */
  readonly onSave?: (ast: FilterNode) => void
  /** Optional rule-test explain tree highlighting each branch and leaf in real time. */
  readonly explainTree?: FilterExplainNode | null
  /** Disables editing controls when the current user has `observer` role. */
  readonly isReadOnly?: boolean
}

function resolveExplainStatus(explainNode: FilterExplainNode | undefined): ExplainVisualStatus {
  if (!explainNode) return 'none'
  if (explainNode.isShortCircuited) return 'skipped'
  return explainNode.matched ? 'matched' : 'unmatched'
}

function hasOversizedChipSet(node: FilterEditorNode): boolean {
  if (!isEditorGroupNode(node)) {
    return (node.op === 'in' || node.op === 'nin') && node.values.length > LARGE_CHIP_SET_THRESHOLD
  }
  return node.children.some(hasOversizedChipSet)
}

function ExplainBadge(props: {
  readonly explainNode: FilterExplainNode | undefined
}): JSX.Element | null {
  const status = resolveExplainStatus(props.explainNode)
  if (status === 'none') return null
  const meta = EXPLAIN_BADGE_META[status]
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] rounded-[var(--studio-radius-xs)] border ${meta.className}`}
    >
      <LunarDiamondDot tone={meta.tone} sizePx={EXPLAIN_DOT_SIZE_PX} />
      {meta.label}
    </span>
  )
}

type ScalarLeafNode = Extract<
  FilterEditorLeafNode,
  { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'starts_with' | 'contains' }
>

type NumericLeafNode = Extract<
  FilterEditorLeafNode,
  { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' }
>

function NumericLeafInput(props: {
  readonly leaf: NumericLeafNode
  readonly isReadOnly: boolean
  readonly onUpdateLeaf: (nextLeaf: FilterEditorLeafNode) => void
}): JSX.Element {
  const { leaf, isReadOnly, onUpdateLeaf } = props
  const numericValue =
    typeof leaf.value === 'number' && Number.isFinite(leaf.value) ? String(leaf.value) : ''
  return (
    <input
      type="number"
      aria-label="条件数值"
      disabled={isReadOnly}
      value={numericValue}
      onChange={(event) => {
        const rawText = event.target.value
        const parsed = rawText.trim().length === 0 ? Number.NaN : Number(rawText)
        onUpdateLeaf({ ...leaf, value: parsed, isDraft: !leaf.field || !Number.isFinite(parsed) })
      }}
      className="studio-input studio-mono w-28"
    />
  )
}

function isNumericOpLeaf(
  leaf: ScalarLeafNode,
): leaf is Extract<ScalarLeafNode, { op: 'gt' | 'gte' | 'lt' | 'lte' }> {
  return leaf.op === 'gt' || leaf.op === 'gte' || leaf.op === 'lt' || leaf.op === 'lte'
}

function ScalarLeafInput(props: {
  readonly leaf: ScalarLeafNode
  readonly valueKind: 'string' | 'number' | 'boolean'
  readonly placeholder: string
  readonly isReadOnly: boolean
  readonly onUpdateLeaf: (nextLeaf: FilterEditorLeafNode) => void
}): JSX.Element {
  const { leaf, valueKind, placeholder, isReadOnly, onUpdateLeaf } = props
  if (valueKind === 'boolean' && (leaf.op === 'eq' || leaf.op === 'neq')) {
    return (
      <StudioSelect
        aria-label="布尔值"
        size="sm"
        disabled={isReadOnly}
        value={String(Boolean(leaf.value))}
        onChange={(event) =>
          onUpdateLeaf({ ...leaf, value: event.target.value === 'true', isDraft: !leaf.field })
        }
        wrapperClassName="w-auto"
      >
        <option value="true">是</option>
        <option value="false">否</option>
      </StudioSelect>
    )
  }
  if (
    leaf.op !== 'starts_with' &&
    leaf.op !== 'contains' &&
    (isNumericOpLeaf(leaf) || valueKind === 'number')
  ) {
    return <NumericLeafInput leaf={leaf} isReadOnly={isReadOnly} onUpdateLeaf={onUpdateLeaf} />
  }
  return (
    <input
      type="text"
      aria-label="条件值"
      disabled={isReadOnly}
      value={String(leaf.value)}
      placeholder={placeholder}
      onChange={(event) => {
        const nextValue = event.target.value
        onUpdateLeaf({
          ...leaf,
          value: nextValue,
          isDraft: !leaf.field || nextValue.trim().length === 0,
        })
      }}
      className="studio-input studio-mono flex-1 min-w-[160px]"
    />
  )
}

function PatternLeafInput(props: {
  readonly leaf: Extract<FilterEditorLeafNode, { op: 'glob' | 'regex' }>
  readonly isReadOnly: boolean
  readonly onUpdateLeaf: (nextLeaf: FilterEditorLeafNode) => void
}): JSX.Element {
  const { leaf, isReadOnly, onUpdateLeaf } = props
  return (
    <input
      type="text"
      aria-label="匹配模式"
      disabled={isReadOnly}
      value={leaf.pattern}
      placeholder={leaf.op === 'glob' ? DEFAULT_GLOB_PLACEHOLDER : DEFAULT_REGEX_PLACEHOLDER}
      onChange={(event) => {
        const nextPattern = event.target.value
        onUpdateLeaf({
          ...leaf,
          pattern: nextPattern,
          isDraft: !leaf.field || nextPattern.trim().length === 0,
        })
      }}
      className="studio-input studio-mono flex-1 min-w-[160px]"
    />
  )
}

function LeafValueControl(props: {
  readonly leaf: FilterEditorLeafNode
  readonly isReadOnly: boolean
  readonly onUpdateLeaf: (nextLeaf: FilterEditorLeafNode) => void
}): JSX.Element {
  const { leaf, isReadOnly, onUpdateLeaf } = props
  const fieldSpec = getFilterFieldSpec(leaf.field)
  const placeholder = fieldSpec?.placeholder ?? '输入匹配值'

  if (leaf.op === 'is_null' || leaf.op === 'not_null') {
    return <span className="text-xs text-[var(--studio-ink-muted)] px-2">无需填写值</span>
  }
  if (leaf.op === 'in' || leaf.op === 'nin') {
    return (
      <BulkChipInput
        values={leaf.values}
        inputAriaLabel="批量粘贴或输入集合项"
        removeAriaLabelPrefix="移除 "
        emptyPlaceholder={`粘贴逗号或换行分隔的 ${placeholder}...`}
        filledPlaceholder="继续粘贴或回车..."
        formatDuplicateHint={(count) => `已自动过滤 ${count} 个重复项`}
        shouldAnnounceDuplicates
        className="flex-1 min-w-[220px]"
        isReadOnly={isReadOnly}
        onChange={(nextValues) =>
          onUpdateLeaf({
            ...leaf,
            values: nextValues,
            isDraft: !leaf.field || nextValues.length === 0,
          })
        }
      />
    )
  }
  if (leaf.op === 'glob' || leaf.op === 'regex') {
    return <PatternLeafInput leaf={leaf} isReadOnly={isReadOnly} onUpdateLeaf={onUpdateLeaf} />
  }
  return (
    <ScalarLeafInput
      leaf={leaf}
      valueKind={fieldSpec?.valueKind ?? 'string'}
      placeholder={placeholder}
      isReadOnly={isReadOnly}
      onUpdateLeaf={onUpdateLeaf}
    />
  )
}

function LeafSelectors(props: {
  readonly leaf: FilterEditorLeafNode
  readonly isReadOnly: boolean
  readonly onUpdate: (nextLeaf: FilterEditorLeafNode) => void
}): JSX.Element {
  const { leaf, isReadOnly, onUpdate } = props
  const allowedOperators = listOperatorsForField(leaf.field)
  return (
    <>
      <StudioButton
        variant={leaf.isNegated ? 'danger-ghost' : 'secondary'}
        size="xs"
        disabled={isReadOnly}
        aria-pressed={Boolean(leaf.isNegated)}
        onClick={() => onUpdate({ ...leaf, isNegated: !leaf.isNegated })}
        className={
          leaf.isNegated
            ? 'border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
            : undefined
        }
      >
        {leaf.isNegated ? '排除' : '匹配'}
      </StudioButton>
      <StudioSelect
        aria-label="条件字段"
        size="sm"
        disabled={isReadOnly}
        value={leaf.field}
        onChange={(event) =>
          onUpdate(transitionLeafNode(leaf, event.target.value as FilterField | '', leaf.op))
        }
        wrapperClassName="w-auto min-w-[140px]"
      >
        <option value="">请选择字段...</option>
        {FILTER_FIELD_SPECS.map((spec) => (
          <option key={spec.field} value={spec.field}>
            {spec.label}
          </option>
        ))}
      </StudioSelect>
      <StudioSelect
        aria-label="操作符"
        size="sm"
        disabled={isReadOnly}
        value={leaf.op}
        onChange={(event) =>
          onUpdate(transitionLeafNode(leaf, leaf.field, event.target.value as FilterLeafOp))
        }
        wrapperClassName="w-auto min-w-[116px]"
      >
        {allowedOperators.map((spec) => (
          <option key={spec.op} value={spec.op}>
            {spec.label}
          </option>
        ))}
      </StudioSelect>
    </>
  )
}

function FilterLeafRow(props: {
  readonly leaf: FilterEditorLeafNode
  readonly isInvalid: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onUpdate: (nextLeaf: FilterEditorLeafNode) => void
  readonly onDelete: () => void
}): JSX.Element {
  const { leaf, isInvalid, isReadOnly, explainNode, onUpdate, onDelete } = props
  const explainStatus = resolveExplainStatus(explainNode)
  const rowClass = isInvalid
    ? 'border-[var(--studio-danger)] bg-[var(--studio-danger-soft)]'
    : EXPLAIN_STATUS_STYLE[explainStatus]

  return (
    <div
      data-node-uid={leaf._uid}
      data-explain-status={explainStatus}
      aria-invalid={isInvalid || undefined}
      className={`p-2 rounded-[var(--studio-radius-sm)] border transition-colors ${rowClass}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <LeafSelectors leaf={leaf} isReadOnly={isReadOnly} onUpdate={onUpdate} />
        <LeafValueControl leaf={leaf} isReadOnly={isReadOnly} onUpdateLeaf={onUpdate} />
        <ExplainBadge explainNode={explainNode} />
        {!isReadOnly && (
          <StudioButton
            variant="danger-ghost"
            size="xs"
            isIconOnly
            icon={Trash2}
            aria-label="删除条件"
            onClick={onDelete}
          />
        )}
      </div>
      {isInvalid && (
        <div className="mt-1 text-[11px] text-[var(--studio-danger)]">
          {INCOMPLETE_LEAF_MESSAGE}
        </div>
      )}
      {explainNode && (
        <div className="mt-1 text-[11px] text-[var(--studio-ink-secondary)]">
          {describeExplainNode(explainNode)}
        </div>
      )}
    </div>
  )
}

function GroupLogicControls(props: {
  readonly op: 'and' | 'or'
  readonly isRoot: boolean
  readonly isNegated: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onSetOp: (op: 'and' | 'or') => void
  readonly onToggleNegated: () => void
}): JSX.Element {
  const isAndOp = props.op === 'and'
  const activeModeLabel = isAndOp ? '全部满足' : '任一满足'

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <StudioBadge tone={isAndOp ? 'accent' : 'gilt'} hasStar={props.isRoot} hasDot={!props.isRoot}>
        {activeModeLabel}
      </StudioBadge>
      {!props.isReadOnly && (
        <>
          <StudioButton
            variant={isAndOp ? 'secondary' : 'ghost'}
            size="xs"
            aria-label="切换为全部满足"
            aria-pressed={isAndOp}
            onClick={() => props.onSetOp('and')}
            className={
              isAndOp
                ? 'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                : undefined
            }
          >
            全部
          </StudioButton>
          <StudioButton
            variant={!isAndOp ? 'secondary' : 'ghost'}
            size="xs"
            aria-label="切换为任一满足"
            aria-pressed={!isAndOp}
            onClick={() => props.onSetOp('or')}
            className={
              !isAndOp
                ? 'border-[var(--studio-gilt-border)] bg-[var(--studio-gilt-soft)] text-[var(--studio-gilt)]'
                : undefined
            }
          >
            任一
          </StudioButton>
          <StudioButton
            variant={props.isNegated ? 'danger-ghost' : 'ghost'}
            size="xs"
            aria-pressed={props.isNegated}
            onClick={props.onToggleNegated}
            className={
              props.isNegated
                ? 'border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]'
                : undefined
            }
          >
            结果取反
          </StudioButton>
        </>
      )}
      {props.isReadOnly && props.isNegated && <StudioBadge tone="danger">结果取反</StudioBadge>}
      <ExplainBadge explainNode={props.explainNode} />
    </div>
  )
}

function GroupActionButtons(props: {
  readonly isRoot: boolean
  readonly onAddLeaf: () => void
  readonly onAddGroup: () => void
  readonly onDeleteGroup: () => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onAddLeaf}>
        添加条件
      </StudioButton>
      <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onAddGroup}>
        添加子分组
      </StudioButton>
      {!props.isRoot && (
        <StudioButton
          variant="danger-ghost"
          size="xs"
          isIconOnly
          icon={Trash2}
          aria-label="删除分组"
          onClick={props.onDeleteGroup}
        />
      )}
    </div>
  )
}

function FilterGroupChildren(props: {
  readonly nodes: readonly FilterEditorNode[]
  readonly isReadOnly: boolean
  readonly invalidUidSet: ReadonlySet<string>
  readonly explainByUid: ReadonlyMap<string, FilterExplainNode>
  readonly onUpdateNode: (
    uid: string,
    updater: (node: FilterEditorNode) => FilterEditorNode,
  ) => void
  readonly onDeleteNode: (uid: string) => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      {props.nodes.map((child) =>
        isEditorGroupNode(child) ? (
          <FilterGroupCard
            key={child._uid}
            group={child}
            isRoot={false}
            isReadOnly={props.isReadOnly}
            invalidUidSet={props.invalidUidSet}
            explainByUid={props.explainByUid}
            onUpdateNode={props.onUpdateNode}
            onDeleteNode={props.onDeleteNode}
          />
        ) : (
          <FilterLeafRow
            key={child._uid}
            leaf={child}
            isInvalid={props.invalidUidSet.has(child._uid)}
            isReadOnly={props.isReadOnly}
            explainNode={props.explainByUid.get(child._uid)}
            onUpdate={(nextLeaf) => props.onUpdateNode(child._uid, () => nextLeaf)}
            onDelete={() => props.onDeleteNode(child._uid)}
          />
        ),
      )}
    </div>
  )
}

function FilterGroupToolbar(props: {
  readonly group: FilterEditorGroupNode
  readonly isRoot: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onUpdateGroup: (
    updater: (currentGroup: FilterEditorGroupNode) => FilterEditorGroupNode,
  ) => void
  readonly onDeleteGroup: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 studio-hairline-b">
      <GroupLogicControls
        op={props.group.op}
        isRoot={props.isRoot}
        isNegated={props.group.isNegated}
        isReadOnly={props.isReadOnly}
        explainNode={props.explainNode}
        onSetOp={(op) => props.onUpdateGroup((currentGroup) => ({ ...currentGroup, op }))}
        onToggleNegated={() =>
          props.onUpdateGroup((currentGroup) => ({
            ...currentGroup,
            isNegated: !currentGroup.isNegated,
          }))
        }
      />
      {!props.isReadOnly && (
        <GroupActionButtons
          isRoot={props.isRoot}
          onAddLeaf={() =>
            props.onUpdateGroup((currentGroup) => ({
              ...currentGroup,
              children: [...currentGroup.children, createDraftLeafNode()],
            }))
          }
          onAddGroup={() =>
            props.onUpdateGroup((currentGroup) => ({
              ...currentGroup,
              children: [...currentGroup.children, createEditorGroupNode('or')],
            }))
          }
          onDeleteGroup={props.onDeleteGroup}
        />
      )}
    </div>
  )
}

function FilterGroupCard(props: {
  readonly group: FilterEditorGroupNode
  readonly isRoot: boolean
  readonly isReadOnly: boolean
  readonly invalidUidSet: ReadonlySet<string>
  readonly explainByUid: ReadonlyMap<string, FilterExplainNode>
  readonly onUpdateNode: (
    uid: string,
    updater: (node: FilterEditorNode) => FilterEditorNode,
  ) => void
  readonly onDeleteNode: (uid: string) => void
}): JSX.Element {
  const { group, isRoot, isReadOnly, invalidUidSet, explainByUid, onUpdateNode, onDeleteNode } =
    props
  const explainNode = explainByUid.get(group._uid)
  const isInvalidGroup = invalidUidSet.has(group._uid)
  const cardToneClass = isInvalidGroup
    ? 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]'
    : 'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/45'
  const updateGroup = (
    updater: (currentGroup: FilterEditorGroupNode) => FilterEditorGroupNode,
  ): void => onUpdateNode(group._uid, (node) => (isEditorGroupNode(node) ? updater(node) : node))

  return (
    <div
      data-node-uid={group._uid}
      data-explain-status={resolveExplainStatus(explainNode)}
      className={`rounded-[var(--studio-radius-md)] border ${cardToneClass} p-3.5 space-y-2.5`}
    >
      <FilterGroupToolbar
        group={group}
        isRoot={isRoot}
        isReadOnly={isReadOnly}
        explainNode={explainNode}
        onUpdateGroup={updateGroup}
        onDeleteGroup={() => onDeleteNode(group._uid)}
      />
      <FilterGroupChildren
        nodes={group.children}
        isReadOnly={isReadOnly}
        invalidUidSet={invalidUidSet}
        explainByUid={explainByUid}
        onUpdateNode={onUpdateNode}
        onDeleteNode={onDeleteNode}
      />
    </div>
  )
}

function RuleBuilderHeader(props: {
  readonly summaryText: string
  readonly canSave: boolean
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 studio-hairline-b">
      <div className="min-w-0 flex-1">
        <div className="studio-overline">规则摘要</div>
        <div data-testid="rule-summary" className="text-xs text-[var(--studio-ink-primary)] mt-0.5">
          当 {props.summaryText} 时放行
        </div>
      </div>
      {props.canSave && (
        <StudioButton variant="primary" size="sm" icon={Save} onClick={props.onSave}>
          保存规则
        </StudioButton>
      )}
    </div>
  )
}

function RuleBuilderAlerts(props: {
  readonly isShowingLargeListHint: boolean
  readonly invalidCount: number
}): JSX.Element | null {
  if (!props.isShowingLargeListHint && props.invalidCount === 0) return null
  return (
    <div className="space-y-2">
      {props.isShowingLargeListHint && (
        <div
          role="note"
          className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.info}`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{MAX_CHIP_COUNT_WARNING_TEXT}</span>
        </div>
      )}
      {props.invalidCount > 0 && (
        <div
          role="alert"
          data-testid="rule-validation-error"
          className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>有 {props.invalidCount} 个条件未填写完整，请先补全。</span>
        </div>
      )}
    </div>
  )
}

/**
 * Visual filter rule builder with stable `_uid` keys, bulk-pasted tag chips,
 * draft isolation, Chinese rule summary, and live hit-test highlighting.
 *
 * @param props - Controlled editor tree, save callback, and optional explain tree.
 * @returns Interactive visual rule builder component.
 */
export function RuleBuilder(props: RuleBuilderProps): JSX.Element {
  const { tree, onChange, onSave, explainTree = null, isReadOnly = false } = props
  const [invalidUids, setInvalidUids] = useState<readonly string[]>([])

  const invalidUidSet = useMemo(() => new Set(invalidUids), [invalidUids])
  const explainByUid = useMemo(
    () => mapExplainTreeToEditorUids(tree, explainTree),
    [tree, explainTree],
  )
  const summaryText = useMemo(() => summarizeFilterEditorTree(tree), [tree])
  const isShowingLargeListHint = useMemo(() => hasOversizedChipSet(tree), [tree])

  const applyTreeChange = (nextTree: FilterEditorGroupNode): void => {
    if (invalidUids.length > 0) setInvalidUids([])
    onChange(nextTree)
  }

  const submitSerializedAst = (): void => {
    const serialized = serializeEditorTreeToAst(tree)
    if (!serialized.isValid) {
      setInvalidUids(serialized.invalidUids)
      return
    }
    setInvalidUids([])
    onSave?.(serialized.ast)
  }

  return (
    <section aria-label="规则条件编辑器" className="space-y-3">
      <RuleBuilderHeader
        summaryText={summaryText}
        canSave={Boolean(onSave && !isReadOnly)}
        onSave={submitSerializedAst}
      />
      <RuleBuilderAlerts
        isShowingLargeListHint={isShowingLargeListHint}
        invalidCount={invalidUids.length}
      />
      <FilterGroupCard
        group={tree}
        isRoot
        isReadOnly={isReadOnly}
        invalidUidSet={invalidUidSet}
        explainByUid={explainByUid}
        onUpdateNode={(uid, updater) => applyTreeChange(updateEditorNodeByUid(tree, uid, updater))}
        onDeleteNode={(uid) => applyTreeChange(removeEditorNodeByUid(tree, uid))}
      />
    </section>
  )
}
