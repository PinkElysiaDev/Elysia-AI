import { Fragment, type JSX, type ReactNode, useMemo } from 'react'
import {
  buildFilterSummaryTree,
  type FilterEditorGroupNode,
  type FilterSummaryGroup,
  type FilterSummaryLeaf,
  type FilterSummaryNode,
} from '../../lib/filter-model.ts'
import { StudioBadge, type StudioBadgeTone } from '../ui/index.ts'

const MAX_INLINE_VALUE_CHIPS = 6
const DRAFT_LEAF_MESSAGE = '待完善条件：尚未填写对比值'

const SUMMARY_CARD_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/55 p-3 space-y-2.5'
const CONNECTOR_BASE_CLASS =
  'inline-flex items-center px-1.5 h-5 rounded-[var(--studio-radius-xs)] text-[10px] font-semibold tracking-wide border'
const CONNECTOR_AND_CLASS =
  'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] border-[var(--studio-accent-border)]'
const CONNECTOR_OR_CLASS =
  'bg-[var(--studio-gilt-soft)] text-[var(--studio-gilt)] border-[var(--studio-gilt-border)]'
const LEAF_PILL_CLASS =
  'inline-flex flex-wrap items-center gap-1 px-2 py-1 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-xs leading-snug'
const DRAFT_PILL_CLASS =
  'inline-flex items-center gap-1.5 px-2 py-1 rounded-[var(--studio-radius-xs)] border border-dashed border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] text-[11px]'
const VALUE_CHIP_CLASS =
  'inline-flex items-center px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-accent-soft)]/70 text-[var(--studio-accent-ink)] studio-mono text-[11px] leading-none'
const NEGATION_CHIP_CLASS =
  'inline-flex items-center px-1 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] border border-[var(--studio-danger-border)] text-[10px] font-semibold leading-none'
const NESTED_GROUP_RAIL_CLASS =
  'border-l-2 border-[var(--studio-hairline-strong)] pl-3 py-1 space-y-1.5'

const UNRESTRICTED_STRATEGY_TEXT = '实际生效策略：未设限制条件 — 全平台、全场景默认放行'
const BLOCKLIST_STRATEGY_TEXT =
  '实际生效策略：黑名单排除 — 命中下列条件组合时拦截跳过，其余全部放行'
const ALLOWLIST_STRATEGY_TEXT =
  '实际生效策略：白名单放行 — 仅当满足下列条件组合时执行，其余自动跳过'

const GROUP_OPERATOR_DISPLAY: Readonly<
  Record<
    'and' | 'or',
    {
      readonly connectorLabel: string
      readonly connectorClass: string
      readonly headerLabel: string
    }
  >
> = {
  and: { connectorLabel: '且 (AND)', connectorClass: CONNECTOR_AND_CLASS, headerLabel: '全部满足' },
  or: { connectorLabel: '或 (OR)', connectorClass: CONNECTOR_OR_CLASS, headerLabel: '任一满足' },
}

/** Props accepted by {@link RuleExecutionSummary}. */
export interface RuleExecutionSummaryProps {
  /** Optional policy override; when omitted, `tree.children.length === 0` implies unrestricted. */
  readonly mode?: 'unrestricted' | 'conditional'
  /** Current controlled editor tree rendered when conditional clauses exist. */
  readonly tree: FilterEditorGroupNode
  /** Whether current draft differs semantically from the persisted baseline. */
  readonly isDirty?: boolean
  /** Optional count of legacy dynamic `channel_rules` still applied on top of static filter. */
  readonly legacyOverrideCount?: number
  /** Optional action buttons aligned to the right of the summary header strip. */
  readonly actions?: ReactNode
  /** Optional container `data-testid` (defaults to `'rule-summary'`). */
  readonly testId?: string
}

interface StrategyHeaderMeta {
  readonly tone: StudioBadgeTone
  readonly text: string
}

function resolveStrategyHeader(
  isEffectivelyUnrestricted: boolean,
  isRootNegated: boolean,
): StrategyHeaderMeta {
  if (isEffectivelyUnrestricted) {
    return { tone: 'ok', text: UNRESTRICTED_STRATEGY_TEXT }
  }
  if (isRootNegated) {
    return { tone: 'warn', text: BLOCKLIST_STRATEGY_TEXT }
  }
  return { tone: 'accent', text: ALLOWLIST_STRATEGY_TEXT }
}

function buildKeyedSummaryChips(
  uid: string,
  values: readonly string[],
): readonly { readonly key: string; readonly value: string }[] {
  const occurrenceCounts = new Map<string, number>()
  return values.map((value) => {
    const occurrence = (occurrenceCounts.get(value) ?? 0) + 1
    occurrenceCounts.set(value, occurrence)
    return { key: `${uid}-${value}-${String(occurrence)}`, value }
  })
}

function LeafSummaryPill(props: { readonly leaf: FilterSummaryLeaf }): JSX.Element {
  const { leaf } = props
  if (leaf.isDraft) {
    return (
      <span className={DRAFT_PILL_CLASS}>
        <span>{leaf.field ? `${leaf.fieldLabel} · ` : ''}</span>
        <span>{DRAFT_LEAF_MESSAGE}</span>
      </span>
    )
  }

  const visibleChips = buildKeyedSummaryChips(
    leaf.uid,
    leaf.values.slice(0, MAX_INLINE_VALUE_CHIPS),
  )
  const hiddenCount = leaf.values.length - visibleChips.length

  return (
    <span className={LEAF_PILL_CLASS}>
      {leaf.isNegated && <span className={NEGATION_CHIP_CLASS}>非</span>}
      <span className="font-medium text-[var(--studio-ink-primary)]">{leaf.fieldLabel}</span>
      <span className="text-[var(--studio-ink-muted)]">{leaf.opLabel}</span>
      {visibleChips.map((chip) => (
        <span key={chip.key} className={VALUE_CHIP_CLASS}>
          {chip.value}
        </span>
      ))}
      {hiddenCount > 0 && (
        <span className="text-[11px] text-[var(--studio-ink-muted)]">
          等共 {leaf.values.length} 项
        </span>
      )}
    </span>
  )
}

function SummaryNodeBranch(props: {
  readonly node: FilterSummaryNode
  readonly isRoot: boolean
}): JSX.Element {
  const { node, isRoot } = props
  if (node.kind === 'leaf') {
    return <LeafSummaryPill leaf={node} />
  }
  return <GroupSummaryFormula group={node} isRoot={isRoot} />
}

function GroupSummaryFormula(props: {
  readonly group: FilterSummaryGroup
  readonly isRoot: boolean
}): JSX.Element {
  const { group, isRoot } = props
  const operatorDisplay = GROUP_OPERATOR_DISPLAY[group.op]

  const childrenContent = (
    <div className="flex flex-wrap items-center gap-1.5">
      {group.children.map((child, index) => (
        <Fragment key={child.uid}>
          {index > 0 && (
            <span className={`${CONNECTOR_BASE_CLASS} ${operatorDisplay.connectorClass}`}>
              {operatorDisplay.connectorLabel}
            </span>
          )}
          <SummaryNodeBranch node={child} isRoot={false} />
        </Fragment>
      ))}
    </div>
  )

  if (isRoot) return childrenContent

  return (
    <div className={NESTED_GROUP_RAIL_CLASS}>
      <div className="flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-muted)]">
        <span>{operatorDisplay.headerLabel}</span>
        {group.isNegated && <span className={NEGATION_CHIP_CLASS}>结果取反</span>}
      </div>
      {childrenContent}
    </div>
  )
}

/**
 * Structured execution-strategy summary card showing the exact verdict mode (unrestricted,
 * allowlist, or blocklist negation), unsaved draft badge, and inline token formula tree.
 *
 * @param props - Policy mode, editor tree, dirty flag, and optional right-aligned actions.
 * @returns Structured human-readable summary panel.
 */
export function RuleExecutionSummary(props: RuleExecutionSummaryProps): JSX.Element {
  const {
    mode,
    tree,
    isDirty = false,
    legacyOverrideCount = 0,
    actions,
    testId = 'rule-summary',
  } = props
  const isEffectivelyUnrestricted = mode === 'unrestricted' || tree.children.length === 0
  const strategyHeader = resolveStrategyHeader(isEffectivelyUnrestricted, tree.isNegated)
  const summaryTree = useMemo(
    () => (isEffectivelyUnrestricted ? null : buildFilterSummaryTree(tree)),
    [isEffectivelyUnrestricted, tree],
  )

  return (
    <div data-testid={testId} className={SUMMARY_CARD_CLASS}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <StudioBadge
            size="sm"
            shape="control"
            tone={strategyHeader.tone}
            hasDot
            className="max-w-full whitespace-normal h-auto min-h-7 py-1 leading-snug"
          >
            {strategyHeader.text}
          </StudioBadge>
          {isDirty && (
            <StudioBadge size="sm" shape="control" tone="gilt" hasStar>
              未保存草稿预览
            </StudioBadge>
          )}
          {legacyOverrideCount > 0 && (
            <StudioBadge size="sm" shape="control" tone="neutral">
              叠加 {legacyOverrideCount} 条动态规则
            </StudioBadge>
          )}
        </div>
        {actions}
      </div>
      {summaryTree?.kind === 'group' && (
        <div className="pt-2 studio-hairline-t">
          <GroupSummaryFormula group={summaryTree} isRoot />
        </div>
      )}
    </div>
  )
}
