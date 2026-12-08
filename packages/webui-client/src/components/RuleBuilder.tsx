import {
  AlertTriangle,
  CheckCircle2,
  MinusCircle,
  Plus,
  Save,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { type ClipboardEvent, type JSX, type KeyboardEvent, useMemo, useState } from 'react'
import {
  createDraftLeafNode,
  createEditorGroupNode,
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
  parseBulkChipTokens,
  removeEditorNodeByUid,
  serializeEditorTreeToAst,
  summarizeFilterEditorTree,
  transitionLeafNode,
  updateEditorNodeByUid,
} from '../lib/filter-model.ts'

const MAX_CHIP_COUNT_WARNING_TEXT =
  '单个集合超过 100 项，建议高频变动的大规模群开关转入数据库 channel_rules 频道规则矩阵管理。'

type ExplainVisualStatus = 'matched' | 'unmatched' | 'skipped' | 'none'

/** Props accepted by `RuleBuilder`. */
export interface RuleBuilderProps {
  /** Controlled editor tree carrying stable immutable `_uid` keys. */
  readonly tree: FilterEditorGroupNode
  /** Callback invoked on every immutable tree edit. */
  readonly onChange: (nextTree: FilterEditorGroupNode) => void
  /** Optional save callback receiving a strictly validated `FilterNode` AST (never `{}`). */
  readonly onSave?: (ast: FilterNode) => void
  /** Optional Dry-Run explain tree highlighting each branch and leaf in real time. */
  readonly explainTree?: FilterExplainNode | null
  /** Disables editing controls when the current user has `observer` role. */
  readonly isReadOnly?: boolean
}

function resolveExplainStatus(explainNode: FilterExplainNode | undefined): ExplainVisualStatus {
  if (!explainNode) return 'none'
  if (explainNode.isShortCircuited) return 'skipped'
  return explainNode.matched ? 'matched' : 'unmatched'
}

function getExplainStatusClasses(status: ExplainVisualStatus): string {
  if (status === 'matched') return 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)]'
  if (status === 'unmatched') {
    return 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]'
  }
  if (status === 'skipped') {
    return 'border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] opacity-80'
  }
  return 'border-[var(--studio-hairline)] bg-[var(--studio-surface)]'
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
  if (!props.explainNode) return null
  const status = resolveExplainStatus(props.explainNode)
  if (status === 'skipped') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)] border border-[var(--studio-hairline)]">
        <MinusCircle className="w-3 h-3" />
        短路跳过
      </span>
    )
  }
  if (status === 'matched') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded bg-[var(--studio-ok-soft)] text-[var(--studio-ok)] border border-[var(--studio-ok-border)]">
        <CheckCircle2 className="w-3 h-3" />
        命中
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] border border-[var(--studio-danger-border)]">
      <XCircle className="w-3 h-3" />
      未命中
    </span>
  )
}

function ChipPill(props: {
  readonly token: string
  readonly isReadOnly: boolean
  readonly onRemove: () => void
}): JSX.Element {
  return (
    <span
      data-chip-value={props.token}
      className="inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]"
    >
      {props.token}
      {!props.isReadOnly && (
        <button
          type="button"
          aria-label={`移除 ${props.token}`}
          onClick={props.onRemove}
          className="hover:text-[var(--studio-danger)] cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </span>
  )
}

function ChipDraftInput(props: {
  readonly value: string
  readonly placeholder: string
  readonly onChange: (value: string) => void
  readonly onCommit: (rawText: string) => void
}): JSX.Element {
  const onPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData('text')
    if (!pasted) return
    event.preventDefault()
    props.onCommit(pasted)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || props.value.trim().length === 0) return
    event.preventDefault()
    props.onCommit(props.value)
  }
  return (
    <input
      type="text"
      aria-label="批量粘贴或输入集合项"
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
      onPaste={onPaste}
      onKeyDown={onKeyDown}
      onBlur={() => {
        if (props.value.trim().length > 0) props.onCommit(props.value)
      }}
      placeholder={props.placeholder}
      className="flex-1 min-w-[140px] bg-transparent text-xs outline-none px-1 py-0.5 text-[var(--studio-ink-primary)]"
    />
  )
}

function TagChipsInput(props: {
  readonly values: readonly (string | number)[]
  readonly placeholder: string
  readonly isReadOnly: boolean
  readonly onChange: (nextValues: readonly string[]) => void
}): JSX.Element {
  const [draftToken, setDraftToken] = useState('')
  const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null)
  const stringValues = useMemo(() => props.values.map(String), [props.values])

  const commitRawText = (rawText: string): void => {
    const parsed = parseBulkChipTokens(rawText, stringValues)
    setDuplicateNotice(
      parsed.duplicates.length > 0 ? `已自动过滤 ${parsed.duplicates.length} 个重复项` : null,
    )
    if (parsed.added.length > 0) props.onChange(parsed.nextValues)
    setDraftToken('')
  }
  const inputPlaceholder =
    stringValues.length === 0 ? `粘贴逗号/换行分隔的 ${props.placeholder}...` : '继续粘贴或回车...'

  return (
    <div className="flex-1 min-w-[220px] space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 p-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]">
        {stringValues.map((token) => (
          <ChipPill
            key={token}
            token={token}
            isReadOnly={props.isReadOnly}
            onRemove={() => props.onChange(stringValues.filter((item) => item !== token))}
          />
        ))}
        {!props.isReadOnly && (
          <ChipDraftInput
            value={draftToken}
            placeholder={inputPlaceholder}
            onChange={setDraftToken}
            onCommit={commitRawText}
          />
        )}
      </div>
      {duplicateNotice && (
        <div role="status" className="text-[11px] text-[var(--studio-info)]">
          {duplicateNotice}
        </div>
      )}
    </div>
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
      className="w-28 px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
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
      <select
        aria-label="布尔值"
        disabled={isReadOnly}
        value={String(Boolean(leaf.value))}
        onChange={(event) =>
          onUpdateLeaf({ ...leaf, value: event.target.value === 'true', isDraft: !leaf.field })
        }
        className="px-2 py-1 text-xs border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        <option value="true">是 (true)</option>
        <option value="false">否 (false)</option>
      </select>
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
      className="flex-1 min-w-[160px] px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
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
      placeholder={leaf.op === 'glob' ? '*告警*prod*' : '^order-[0-9]{4}$'}
      onChange={(event) => {
        const nextPattern = event.target.value
        onUpdateLeaf({
          ...leaf,
          pattern: nextPattern,
          isDraft: !leaf.field || nextPattern.trim().length === 0,
        })
      }}
      className="flex-1 min-w-[160px] px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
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
      <TagChipsInput
        values={leaf.values}
        placeholder={placeholder}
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

function LeafNegationButton(props: {
  readonly isNegated: boolean
  readonly isReadOnly: boolean
  readonly onToggle: () => void
}): JSX.Element {
  const toneClass = props.isNegated
    ? 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
    : 'border-[var(--studio-hairline)] text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)]'
  return (
    <button
      type="button"
      disabled={props.isReadOnly}
      aria-pressed={props.isNegated}
      onClick={props.onToggle}
      className={`px-1.5 py-1 text-[11px] font-medium rounded border cursor-pointer ${toneClass}`}
    >
      {props.isNegated ? 'NOT' : '正向'}
    </button>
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
      <LeafNegationButton
        isNegated={Boolean(leaf.isNegated)}
        isReadOnly={isReadOnly}
        onToggle={() => onUpdate({ ...leaf, isNegated: !leaf.isNegated })}
      />
      <select
        aria-label="条件字段"
        disabled={isReadOnly}
        value={leaf.field}
        onChange={(event) =>
          onUpdate(transitionLeafNode(leaf, event.target.value as FilterField | '', leaf.op))
        }
        className="px-2 py-1 text-xs border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        <option value="">请选择字段...</option>
        {FILTER_FIELD_SPECS.map((spec) => (
          <option key={spec.field} value={spec.field}>
            {spec.label}
          </option>
        ))}
      </select>
      <select
        aria-label="操作符"
        disabled={isReadOnly}
        value={leaf.op}
        onChange={(event) =>
          onUpdate(transitionLeafNode(leaf, leaf.field, event.target.value as FilterLeafOp))
        }
        className="px-2 py-1 text-xs border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        {allowedOperators.map((spec) => (
          <option key={spec.op} value={spec.op}>
            {spec.label}
          </option>
        ))}
      </select>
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
    : getExplainStatusClasses(explainStatus)

  return (
    <div
      data-node-uid={leaf._uid}
      data-explain-status={explainStatus}
      aria-invalid={isInvalid || undefined}
      className={`p-2 rounded border transition-colors ${rowClass}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <LeafSelectors leaf={leaf} isReadOnly={isReadOnly} onUpdate={onUpdate} />
        <LeafValueControl leaf={leaf} isReadOnly={isReadOnly} onUpdateLeaf={onUpdate} />
        <ExplainBadge explainNode={explainNode} />
        {!isReadOnly && (
          <button
            type="button"
            aria-label="删除条件"
            onClick={onDelete}
            className="p-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] rounded cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {isInvalid && (
        <div className="mt-1 text-[11px] text-[var(--studio-danger)]">
          该条件尚未填写完整，请补全字段与值（草稿绝不会被序列化为空对象）。
        </div>
      )}
      {explainNode && (
        <div className="mt-1 text-[11px] text-[var(--studio-ink-secondary)] studio-mono">
          {explainNode.reason}
        </div>
      )}
    </div>
  )
}

function LogicTogglePill(props: {
  readonly label: string
  readonly isPressed: boolean
  readonly isReadOnly: boolean
  readonly activeToneClass: string
  readonly onClick: () => void
}): JSX.Element {
  const toneClass = props.isPressed
    ? `${props.activeToneClass} font-medium`
    : 'border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)]'
  return (
    <button
      type="button"
      disabled={props.isReadOnly}
      aria-pressed={props.isPressed}
      onClick={props.onClick}
      className={`px-2 py-0.5 text-xs rounded border cursor-pointer ${toneClass}`}
    >
      {props.label}
    </button>
  )
}

function GroupLogicControls(props: {
  readonly op: 'and' | 'or'
  readonly isNegated: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onSetOp: (op: 'and' | 'or') => void
  readonly onToggleNegated: () => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <LogicTogglePill
        label="全部满足 (AND)"
        isPressed={props.op === 'and'}
        isReadOnly={props.isReadOnly}
        activeToneClass="border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]"
        onClick={() => props.onSetOp('and')}
      />
      <LogicTogglePill
        label="任一满足 (OR)"
        isPressed={props.op === 'or'}
        isReadOnly={props.isReadOnly}
        activeToneClass="border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]"
        onClick={() => props.onSetOp('or')}
      />
      <LogicTogglePill
        label="取反 (NOT)"
        isPressed={props.isNegated}
        isReadOnly={props.isReadOnly}
        activeToneClass="border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
        onClick={props.onToggleNegated}
      />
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
      <button
        type="button"
        onClick={props.onAddLeaf}
        className="inline-flex items-center gap-1 px-2 py-0.5 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <Plus className="w-3 h-3" />
        添加条件
      </button>
      <button
        type="button"
        onClick={props.onAddGroup}
        className="inline-flex items-center gap-1 px-2 py-0.5 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <Plus className="w-3 h-3" />
        添加子分组
      </button>
      {!props.isRoot && (
        <button
          type="button"
          aria-label="删除分组"
          onClick={props.onDeleteGroup}
          className="p-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] rounded cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  )
}

function FilterGroupChildren(props: {
  readonly items: readonly FilterEditorNode[]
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
      {props.items.map((child) =>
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
  readonly onUpdateGroup: (fn: (cur: FilterEditorGroupNode) => FilterEditorGroupNode) => void
  readonly onDeleteGroup: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 studio-hairline-b">
      <GroupLogicControls
        op={props.group.op}
        isNegated={props.group.isNegated}
        isReadOnly={props.isReadOnly}
        explainNode={props.explainNode}
        onSetOp={(op) => props.onUpdateGroup((cur) => ({ ...cur, op }))}
        onToggleNegated={() =>
          props.onUpdateGroup((cur) => ({ ...cur, isNegated: !cur.isNegated }))
        }
      />
      {!props.isReadOnly && (
        <GroupActionButtons
          isRoot={props.isRoot}
          onAddLeaf={() =>
            props.onUpdateGroup((cur) => ({
              ...cur,
              children: [...cur.children, createDraftLeafNode()],
            }))
          }
          onAddGroup={() =>
            props.onUpdateGroup((cur) => ({
              ...cur,
              children: [...cur.children, createEditorGroupNode('or')],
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
  const accentBorder =
    group.op === 'and' ? 'border-l-[var(--studio-accent)]' : 'border-l-[var(--studio-warn)]'
  const updateGroup = (fn: (cur: FilterEditorGroupNode) => FilterEditorGroupNode): void =>
    onUpdateNode(group._uid, (node) => (isEditorGroupNode(node) ? fn(node) : node))

  return (
    <div
      data-node-uid={group._uid}
      data-explain-status={resolveExplainStatus(explainNode)}
      className={`pl-3 py-2 border-l-2 ${accentBorder} space-y-2 ${invalidUidSet.has(group._uid) ? 'bg-[var(--studio-danger-soft)]' : ''}`}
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
        items={group.children}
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
        <div className="text-[11px] uppercase tracking-wider text-[var(--studio-ink-muted)]">
          自然语言摘要
        </div>
        <div data-testid="rule-summary" className="text-xs text-[var(--studio-ink-primary)] mt-0.5">
          当 {props.summaryText} 时放行
        </div>
      </div>
      {props.canSave && (
        <button
          type="button"
          onClick={props.onSave}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer"
        >
          <Save className="w-3.5 h-3.5" />
          保存规则
        </button>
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
          className="flex items-center gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{MAX_CHIP_COUNT_WARNING_TEXT}</span>
        </div>
      )}
      {props.invalidCount > 0 && (
        <div
          role="alert"
          data-testid="rule-validation-error"
          className="flex items-center gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>存在 {props.invalidCount} 项未填完或无效的条件，已阻止提交以避免空节点污染。</span>
        </div>
      )}
    </div>
  )
}

/**
 * Visual Filter AST Rule Builder with stable `_uid` keys, Tag Chips bulk pasting,
 * draft isolation (zero `{}` leakage), Chinese summary, and live Dry-Run highlighting.
 *
 * @param props - Controlled editor tree, save callback, and optional Dry-Run explain tree.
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
    <section aria-label="可视化过滤器规则编辑器" className="space-y-3">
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
        isRoot={true}
        isReadOnly={isReadOnly}
        invalidUidSet={invalidUidSet}
        explainByUid={explainByUid}
        onUpdateNode={(uid, updater) => applyTreeChange(updateEditorNodeByUid(tree, uid, updater))}
        onDeleteNode={(uid) => applyTreeChange(removeEditorNodeByUid(tree, uid))}
      />
    </section>
  )
}
