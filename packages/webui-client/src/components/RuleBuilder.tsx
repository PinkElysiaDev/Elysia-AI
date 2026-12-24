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
  serializeRootEditorTreeToAst,
  transitionLeafNode,
  updateEditorNodeByUid,
} from '../lib/filter-model.ts'
import { BulkChipInput } from './BulkChipInput.tsx'
import { RuleExecutionSummary } from './filter/RuleExecutionSummary.tsx'
import {
  StudioBadge,
  type StudioBadgeSize,
  type StudioBadgeTone,
  StudioButton,
  StudioInput,
  StudioSegmentedControl,
  StudioSelect,
} from './ui/index.ts'

const MAX_CHIP_COUNT_WARNING_TEXT = `单个列表已超过 ${String(LARGE_CHIP_SET_THRESHOLD)} 项，建议改用频道规则管理。`
const INCOMPLETE_LEAF_MESSAGE = '该条件尚未填写完整，请补全字段与值。'
const EMPTY_ROOT_UNRESTRICTED_HINT =
  '未设置任何限制条件 — 当前默认对所有平台与会话全量放行。点击右上角「+ 添加条件」即可按需收窄范围。'
const CLEAR_ALL_CONDITIONS_LABEL = '清空条件'
const DEFAULT_VALUE_PLACEHOLDER = '输入匹配值'
const DEFAULT_GLOB_PLACEHOLDER = '*告警*prod*'
const DEFAULT_REGEX_PLACEHOLDER = '^order-[0-9]{4}$'
const DEFAULT_CHILD_GROUP_OP = 'or' as const
const LEAF_TEXT_INPUT_CLASS = 'flex-1 min-w-[160px]'
const RULE_ALERT_BASE_CLASS =
  'flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border'
const NEGATED_LEAF_BUTTON_CLASS = `border ${STUDIO_TONE_CLASSES.warn}`
const INVALID_LEAF_ROW_CLASS = 'border-[var(--studio-danger)] bg-[var(--studio-danger-soft)]'
const NEGATED_GROUP_BUTTON_CLASS =
  'border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]'
const INVALID_GROUP_CARD_CLASS =
  'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)]'
const DEFAULT_GROUP_CARD_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/45'

const GROUP_OP_OPTIONS: readonly { readonly value: 'and' | 'or'; readonly label: string }[] = [
  { value: 'and', label: '全部满足' },
  { value: 'or', label: '任一满足' },
]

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
    { readonly label: string; readonly tone: StudioBadgeTone }
  >
> = {
  matched: { label: '放行', tone: 'ok' },
  unmatched: { label: '拦截', tone: 'danger' },
  skipped: { label: '跳过', tone: 'neutral' },
}

/** Props accepted by `RuleBuilder`. */
export interface RuleBuilderProps {
  /** Controlled editor tree carrying stable immutable `_uid` keys. */
  readonly tree: FilterEditorGroupNode
  /** Callback invoked on every immutable tree edit. */
  readonly onChange: (nextTree: FilterEditorGroupNode) => void
  /** Optional save callback receiving a strictly validated non-null `FilterNode` AST. */
  readonly onSave?: (ast: FilterNode) => void
  /** Optional save callback accepting `null` when `canAllowEmptyRoot` allows 0 conditions. */
  readonly onSaveRoot?: (ast: FilterNode | null) => void
  /** Allows deleting all root conditions (`0` conditions = unrestricted universal pass). */
  readonly canAllowEmptyRoot?: boolean
  /** Optional rule-test explain tree highlighting each branch and leaf in real time. */
  readonly explainTree?: FilterExplainNode | null
  /** Marks the inline execution summary with an unsaved draft indicator. */
  readonly isDirty?: boolean
  /** Hides the built-in summary card when a parent container renders its own header summary. */
  readonly isSummaryHidden?: boolean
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
  readonly size: StudioBadgeSize
}): JSX.Element | null {
  const status = resolveExplainStatus(props.explainNode)
  if (status === 'none') return null
  const badgeMeta = EXPLAIN_BADGE_META[status]
  return (
    <StudioBadge size={props.size} shape="control" tone={badgeMeta.tone} hasDot>
      {badgeMeta.label}
    </StudioBadge>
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
    <StudioInput
      type="number"
      size="sm"
      isMono
      aria-label="条件数值"
      disabled={isReadOnly}
      value={numericValue}
      onChange={(event) => {
        const rawText = event.target.value
        const parsedNumber = rawText.trim().length === 0 ? Number.NaN : Number(rawText)
        onUpdateLeaf({
          ...leaf,
          value: parsedNumber,
          isDraft: !leaf.field || !Number.isFinite(parsedNumber),
        })
      }}
      className="w-28"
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
    <StudioInput
      type="text"
      size="sm"
      isMono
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
      className={LEAF_TEXT_INPUT_CLASS}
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
    <StudioInput
      type="text"
      size="sm"
      isMono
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
      className={LEAF_TEXT_INPUT_CLASS}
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
  const placeholder = fieldSpec?.placeholder ?? DEFAULT_VALUE_PLACEHOLDER

  if (leaf.op === 'is_null' || leaf.op === 'not_null') {
    return (
      <span className="inline-flex items-center h-8 text-xs text-[var(--studio-ink-muted)] px-2">
        无需填写值
      </span>
    )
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
        size="sm"
        disabled={isReadOnly}
        aria-pressed={Boolean(leaf.isNegated)}
        onClick={() => onUpdate({ ...leaf, isNegated: !leaf.isNegated })}
        className={leaf.isNegated ? NEGATED_LEAF_BUTTON_CLASS : undefined}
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
        {FILTER_FIELD_SPECS.map((fieldSpec) => (
          <option key={fieldSpec.field} value={fieldSpec.field}>
            {fieldSpec.label}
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
        {allowedOperators.map((operatorSpec) => (
          <option key={operatorSpec.op} value={operatorSpec.op}>
            {operatorSpec.label}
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
  const rowClass = isInvalid ? INVALID_LEAF_ROW_CLASS : EXPLAIN_STATUS_STYLE[explainStatus]

  return (
    <div
      data-node-uid={leaf._uid}
      data-explain-status={explainStatus === 'none' ? undefined : explainStatus}
      aria-invalid={isInvalid || undefined}
      className={`p-2 rounded-[var(--studio-radius-sm)] border transition-colors ${rowClass}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <LeafSelectors leaf={leaf} isReadOnly={isReadOnly} onUpdate={onUpdate} />
        <LeafValueControl leaf={leaf} isReadOnly={isReadOnly} onUpdateLeaf={onUpdate} />
        <ExplainBadge explainNode={explainNode} size="md" />
        {!isReadOnly && (
          <StudioButton
            variant="danger-ghost"
            size="sm"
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
  readonly groupUid: string
  readonly op: 'and' | 'or'
  readonly isNegated: boolean
  readonly isNegationDisabled: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onSetOp: (op: 'and' | 'or') => void
  readonly onToggleNegated: () => void
}): JSX.Element {
  const isAndOp = props.op === 'and'
  const activeModeLabel = isAndOp ? '全部满足' : '任一满足'

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {props.isReadOnly ? (
        <>
          <StudioBadge size="sm" shape="control" tone={isAndOp ? 'accent' : 'gilt'} hasDot>
            {activeModeLabel}
          </StudioBadge>
          {props.isNegated && (
            <StudioBadge size="sm" shape="control" tone="danger">
              结果取反
            </StudioBadge>
          )}
        </>
      ) : (
        <>
          <StudioSegmentedControl
            size="xs"
            layoutGroupId={`rule-group-op-${props.groupUid}`}
            ariaLabel="分组逻辑组合方式"
            testId={`rule-group-op-${props.groupUid}`}
            options={GROUP_OP_OPTIONS}
            value={props.op}
            onChange={props.onSetOp}
          />
          <StudioButton
            variant={props.isNegated ? 'danger-ghost' : 'secondary'}
            size="xs"
            disabled={props.isNegationDisabled}
            aria-pressed={props.isNegated}
            onClick={props.onToggleNegated}
            className={props.isNegated ? NEGATED_GROUP_BUTTON_CLASS : undefined}
          >
            结果取反
          </StudioButton>
        </>
      )}
      <ExplainBadge explainNode={props.explainNode} size="sm" />
    </div>
  )
}

function GroupActionButtons(props: {
  readonly isRoot: boolean
  readonly canClearAll: boolean
  readonly onAddLeaf: () => void
  readonly onAddGroup: () => void
  readonly onClearAll: () => void
  readonly onDeleteGroup: () => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      {props.canClearAll && (
        <StudioButton
          variant="ghost"
          size="xs"
          data-testid="rule-clear-all-btn"
          onClick={props.onClearAll}
        >
          {CLEAR_ALL_CONDITIONS_LABEL}
        </StudioButton>
      )}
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
  readonly canAllowEmptyRoot: boolean
  readonly isReadOnly: boolean
  readonly explainNode: FilterExplainNode | undefined
  readonly onUpdateGroup: (
    updater: (currentGroup: FilterEditorGroupNode) => FilterEditorGroupNode,
  ) => void
  readonly onDeleteGroup: () => void
}): JSX.Element {
  const isEmptyRoot = props.isRoot && props.canAllowEmptyRoot && props.group.children.length === 0
  const canClearAll = props.isRoot && props.canAllowEmptyRoot && props.group.children.length > 0

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 ${
        props.isRoot ? 'pb-0.5' : 'pb-1.5 studio-hairline-b'
      }`}
    >
      <GroupLogicControls
        groupUid={props.group._uid}
        op={props.group.op}
        isNegated={props.group.isNegated}
        isNegationDisabled={isEmptyRoot}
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
          canClearAll={canClearAll}
          onAddLeaf={() =>
            props.onUpdateGroup((currentGroup) => ({
              ...currentGroup,
              children: [...currentGroup.children, createDraftLeafNode()],
            }))
          }
          onAddGroup={() =>
            props.onUpdateGroup((currentGroup) => ({
              ...currentGroup,
              children: [...currentGroup.children, createEditorGroupNode(DEFAULT_CHILD_GROUP_OP)],
            }))
          }
          onClearAll={() =>
            props.onUpdateGroup((currentGroup) => ({
              ...currentGroup,
              isNegated: false,
              children: [],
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
  readonly canAllowEmptyRoot?: boolean
  readonly isReadOnly: boolean
  readonly invalidUidSet: ReadonlySet<string>
  readonly explainByUid: ReadonlyMap<string, FilterExplainNode>
  readonly onUpdateNode: (
    uid: string,
    updater: (node: FilterEditorNode) => FilterEditorNode,
  ) => void
  readonly onDeleteNode: (uid: string) => void
}): JSX.Element {
  const {
    group,
    isRoot,
    canAllowEmptyRoot = false,
    isReadOnly,
    invalidUidSet,
    explainByUid,
    onUpdateNode,
    onDeleteNode,
  } = props
  const explainNode = explainByUid.get(group._uid)
  const explainStatus = resolveExplainStatus(explainNode)
  const isInvalidGroup = invalidUidSet.has(group._uid)
  const cardToneClass = isInvalidGroup ? INVALID_GROUP_CARD_CLASS : DEFAULT_GROUP_CARD_CLASS
  const isEmptyUnrestrictedRoot = isRoot && canAllowEmptyRoot && group.children.length === 0
  const updateGroup = (
    updater: (currentGroup: FilterEditorGroupNode) => FilterEditorGroupNode,
  ): void => onUpdateNode(group._uid, (node) => (isEditorGroupNode(node) ? updater(node) : node))

  return (
    <div
      data-node-uid={group._uid}
      data-explain-status={explainStatus === 'none' ? undefined : explainStatus}
      className={`rounded-[var(--studio-radius-md)] border ${cardToneClass} p-3.5 space-y-2.5`}
    >
      <FilterGroupToolbar
        group={group}
        isRoot={isRoot}
        canAllowEmptyRoot={canAllowEmptyRoot}
        isReadOnly={isReadOnly}
        explainNode={explainNode}
        onUpdateGroup={updateGroup}
        onDeleteGroup={() => onDeleteNode(group._uid)}
      />
      {isEmptyUnrestrictedRoot ? (
        <div
          data-testid="rule-empty-unrestricted-hint"
          className={`px-3 py-2.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.ok}`}
        >
          {EMPTY_ROOT_UNRESTRICTED_HINT}
        </div>
      ) : (
        <FilterGroupChildren
          nodes={group.children}
          isReadOnly={isReadOnly}
          invalidUidSet={invalidUidSet}
          explainByUid={explainByUid}
          onUpdateNode={onUpdateNode}
          onDeleteNode={onDeleteNode}
        />
      )}
    </div>
  )
}

function RuleBuilderHeader(props: {
  readonly tree: FilterEditorGroupNode
  readonly isDirty: boolean
  readonly isSummaryHidden: boolean
  readonly canSave: boolean
  readonly onSave: () => void
}): JSX.Element | null {
  const saveAction = props.canSave ? (
    <StudioButton variant="primary" size="sm" icon={Save} onClick={props.onSave}>
      保存规则
    </StudioButton>
  ) : undefined

  if (props.isSummaryHidden) {
    if (!saveAction) return null
    return <div className="flex justify-end">{saveAction}</div>
  }

  return <RuleExecutionSummary tree={props.tree} isDirty={props.isDirty} actions={saveAction} />
}

function RuleBuilderAlerts(props: {
  readonly isShowingLargeListHint: boolean
  readonly invalidCount: number
}): JSX.Element | null {
  if (!props.isShowingLargeListHint && props.invalidCount === 0) return null
  return (
    <div className="space-y-2">
      {props.isShowingLargeListHint && (
        <div role="note" className={`${RULE_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.info}`}>
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{MAX_CHIP_COUNT_WARNING_TEXT}</span>
        </div>
      )}
      {props.invalidCount > 0 && (
        <div
          role="alert"
          data-testid="rule-validation-error"
          className={`${RULE_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger}`}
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
  const {
    tree,
    onChange,
    onSave,
    onSaveRoot,
    canAllowEmptyRoot = false,
    explainTree = null,
    isDirty = false,
    isSummaryHidden = false,
    isReadOnly = false,
  } = props
  const [invalidUids, setInvalidUids] = useState<readonly string[]>([])

  const invalidUidSet = useMemo(() => new Set(invalidUids), [invalidUids])
  const explainByUid = useMemo(
    () => mapExplainTreeToEditorUids(tree, explainTree),
    [tree, explainTree],
  )
  const isShowingLargeListHint = useMemo(() => hasOversizedChipSet(tree), [tree])

  const applyTreeChange = (nextTree: FilterEditorGroupNode): void => {
    if (invalidUids.length > 0) setInvalidUids([])
    if (canAllowEmptyRoot && nextTree.children.length === 0 && nextTree.isNegated) {
      onChange({ ...nextTree, isNegated: false })
      return
    }
    onChange(nextTree)
  }

  const submitSerializedAst = (): void => {
    const serializedResult = canAllowEmptyRoot
      ? serializeRootEditorTreeToAst(tree)
      : serializeEditorTreeToAst(tree)
    if (!serializedResult.isValid) {
      setInvalidUids(serializedResult.invalidUids)
      return
    }
    setInvalidUids([])
    if (canAllowEmptyRoot && onSaveRoot) {
      onSaveRoot(serializedResult.ast)
      return
    }
    if (serializedResult.ast !== null) onSave?.(serializedResult.ast)
  }

  return (
    <section aria-label="规则条件编辑器" className="space-y-3">
      <RuleBuilderHeader
        tree={tree}
        isDirty={isDirty}
        isSummaryHidden={isSummaryHidden}
        canSave={Boolean((onSave || onSaveRoot) && !isReadOnly)}
        onSave={submitSerializedAst}
      />
      <RuleBuilderAlerts
        isShowingLargeListHint={isShowingLargeListHint}
        invalidCount={invalidUids.length}
      />
      <FilterGroupCard
        group={tree}
        isRoot
        canAllowEmptyRoot={canAllowEmptyRoot}
        isReadOnly={isReadOnly}
        invalidUidSet={invalidUidSet}
        explainByUid={explainByUid}
        onUpdateNode={(uid, updater) => applyTreeChange(updateEditorNodeByUid(tree, uid, updater))}
        onDeleteNode={(uid) => applyTreeChange(removeEditorNodeByUid(tree, uid))}
      />
    </section>
  )
}
