import type { ControlPlaneApprovalItem } from '@elysia-ai/webui/contracts'
import { Check, Clock, Eye, X } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import { LunarDiamondDot, StudioButton, StudioSlideOver } from '../ui/index.ts'

const JSON_INDENT_SPACES = 2
const COUNTDOWN_TICK_MS = 1_000
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const URGENT_APPROVAL_THRESHOLD_MS = 15_000
const SLIDE_OVER_WIDTH_PX = 460
const INSPECT_DIALOG_FALLBACK_TITLE = '参数详情'

/** Decision value sent when approving a pending tool call. */
export const APPROVAL_DECISION_APPROVED = 'approved'
/** Decision value sent when rejecting a pending tool call. */
export const APPROVAL_DECISION_REJECTED = 'rejected'

/** Decision submitted when resolving a pending tool approval. */
export type ApprovalDecision = typeof APPROVAL_DECISION_APPROVED | typeof APPROVAL_DECISION_REJECTED

const RISK_LABELS: Readonly<Record<string, string>> = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
}

/**
 * Merge live WebSocket approvals with queried pending approvals by `id` (union, live wins).
 *
 * @param liveApprovals - In-memory pending approvals streamed over WebSocket.
 * @param queriedApprovals - Pending approvals returned by `approvals/list`.
 * @returns Deduplicated list preserving live updates ahead of polled items.
 */
export function mergeApprovalsById(
  liveApprovals: readonly ControlPlaneApprovalItem[],
  queriedApprovals: readonly ControlPlaneApprovalItem[],
): readonly ControlPlaneApprovalItem[] {
  const byId = new Map<string, ControlPlaneApprovalItem>()
  for (const item of queriedApprovals) byId.set(item.id, item)
  for (const item of liveApprovals) byId.set(item.id, item)
  return Array.from(byId.values())
}

function formatRiskLabel(riskLevel: string): string {
  return RISK_LABELS[riskLevel.toLowerCase()] ?? riskLevel
}

function formatApprovalCountdown(remainingMs: number): string {
  const totalSeconds = Math.ceil(remainingMs / MS_PER_SECOND)
  if (totalSeconds >= SECONDS_PER_MINUTE) {
    const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
    const seconds = totalSeconds % SECONDS_PER_MINUTE
    return `剩余 ${String(minutes)}m ${String(seconds)}s`
  }
  return `剩余 ${String(totalSeconds)}s`
}

function useApprovalCountdownClock(hasActiveDeadlines: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!hasActiveDeadlines) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), COUNTDOWN_TICK_MS)
    return () => clearInterval(timer)
  }, [hasActiveDeadlines])
  return nowMs
}

function ApprovalExpiryBadge(props: {
  readonly approvalId: string
  readonly expiresAt: number
  readonly nowMs: number
}): JSX.Element | null {
  if (props.expiresAt <= 0) return null
  const remainingMs = props.expiresAt - props.nowMs
  const isExpired = remainingMs <= 0
  const isUrgent = !isExpired && remainingMs <= URGENT_APPROVAL_THRESHOLD_MS
  const toneClass =
    isExpired || isUrgent
      ? 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
      : 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
  return (
    <span
      data-testid={`approval-countdown-${props.approvalId}`}
      data-expired={isExpired ? 'true' : 'false'}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border studio-mono text-[10px] ${toneClass}`}
    >
      <Clock className="w-3 h-3" />
      <span>{isExpired ? '已过期' : formatApprovalCountdown(remainingMs)}</span>
    </span>
  )
}

function ApprovalCardRow(props: {
  readonly item: ControlPlaneApprovalItem
  readonly nowMs: number
  readonly isReadOnly: boolean
  readonly pendingDecision: ApprovalDecision | null
  readonly onInspectArgs: () => void
  readonly onResolve: (decision: ApprovalDecision) => void
}): JSX.Element {
  const { item } = props
  const isExpired = item.expiresAt > 0 && item.expiresAt <= props.nowMs
  const isPending = props.pendingDecision !== null
  const isActionDisabled = isExpired || isPending

  return (
    <div
      data-testid={`approval-card-${item.id}`}
      className={`studio-crystal flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs ${
        isExpired ? 'opacity-70' : ''
      }`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium studio-mono text-[var(--studio-ink-primary)]">
            {item.toolName}
          </span>
          <span className="text-[11px] text-[var(--studio-ink-muted)]">
            {formatRiskLabel(item.riskLevel)}
          </span>
          <ApprovalExpiryBadge
            approvalId={item.id}
            expiresAt={item.expiresAt}
            nowMs={props.nowMs}
          />
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <StudioButton variant="ghost" size="xs" icon={Eye} onClick={props.onInspectArgs}>
          查看完整参数
        </StudioButton>
        {!props.isReadOnly && (
          <>
            <StudioButton
              variant="primary"
              size="xs"
              icon={Check}
              disabled={isActionDisabled}
              isLoading={props.pendingDecision === APPROVAL_DECISION_APPROVED}
              onClick={() => props.onResolve(APPROVAL_DECISION_APPROVED)}
            >
              {props.pendingDecision === APPROVAL_DECISION_APPROVED ? '批准中…' : '批准'}
            </StudioButton>
            <StudioButton
              variant="danger-ghost"
              size="xs"
              icon={X}
              disabled={isActionDisabled}
              isLoading={props.pendingDecision === APPROVAL_DECISION_REJECTED}
              onClick={() => props.onResolve(APPROVAL_DECISION_REJECTED)}
            >
              {props.pendingDecision === APPROVAL_DECISION_REJECTED ? '拒绝中…' : '拒绝'}
            </StudioButton>
          </>
        )}
      </div>
    </div>
  )
}

/** Props accepted by {@link AgentApprovalPanel}. */
export interface AgentApprovalPanelProps {
  readonly approvals: readonly ControlPlaneApprovalItem[]
  readonly isReadOnly: boolean
  readonly pendingApprovalId: string | null
  readonly pendingDecision: ApprovalDecision | null
  readonly resolveErrorMessage: string | null
  readonly onResolve: (approvalId: string, decision: ApprovalDecision) => void
}

/**
 * Pending tool approval queue strip with live countdowns and a slide-over parameter inspector.
 */
export function AgentApprovalPanel(props: AgentApprovalPanelProps): JSX.Element | null {
  const [inspectedApprovalId, setInspectedApprovalId] = useState<string | null>(null)
  const hasDeadlines = props.approvals.some((item) => item.expiresAt > 0)
  const nowMs = useApprovalCountdownClock(hasDeadlines)
  const inspectedItem =
    inspectedApprovalId !== null
      ? (props.approvals.find((item) => item.id === inspectedApprovalId) ?? null)
      : null

  if (props.approvals.length === 0) return null

  return (
    <>
      <div className="px-4 sm:px-6 py-3 bg-[var(--studio-warn-soft)] studio-hairline-b space-y-2">
        <div className="max-w-3xl mx-auto space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--studio-ink-primary)]">
            <LunarDiamondDot tone="pulse" isBreathing />
            <span>待审批 {props.approvals.length}</span>
          </div>
          {props.resolveErrorMessage && (
            <div
              role="alert"
              data-testid="approval-resolve-error"
              className="px-3 py-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
            >
              审批提交失败：{props.resolveErrorMessage}
            </div>
          )}
          <div className="space-y-1.5">
            {props.approvals.map((item) => (
              <ApprovalCardRow
                key={item.id}
                item={item}
                nowMs={nowMs}
                isReadOnly={props.isReadOnly}
                pendingDecision={props.pendingApprovalId === item.id ? props.pendingDecision : null}
                onInspectArgs={() => setInspectedApprovalId(item.id)}
                onResolve={(decision) => props.onResolve(item.id, decision)}
              />
            ))}
          </div>
        </div>
      </div>

      <StudioSlideOver
        isOpen={inspectedItem !== null}
        onClose={() => setInspectedApprovalId(null)}
        widthPx={SLIDE_OVER_WIDTH_PX}
        title={inspectedItem?.toolName ?? INSPECT_DIALOG_FALLBACK_TITLE}
        description={
          inspectedItem ? `风险等级：${formatRiskLabel(inspectedItem.riskLevel)}` : undefined
        }
        testId="approval-args-slide-over"
      >
        {inspectedItem && (
          <div className="space-y-2">
            <div className="studio-overline">调用参数</div>
            <pre className="studio-mono text-xs whitespace-pre-wrap break-words rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-3 text-[var(--studio-ink-primary)] overflow-x-auto">
              {JSON.stringify(inspectedItem.normalizedArgs, null, JSON_INDENT_SPACES)}
            </pre>
          </div>
        )}
      </StudioSlideOver>
    </>
  )
}
