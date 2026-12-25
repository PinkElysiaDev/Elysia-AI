import type { ControlPlaneApprovalItem } from '@elysia-ai/webui/contracts'
import { Check, Clock, Eye, Pencil, X } from 'lucide-react'
import { type JSX, useEffect, useId, useMemo, useState } from 'react'
import { STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSlideOver,
  StudioTextarea,
} from '../ui/index.ts'
import { isPlainRecord } from './agent-session-tuning.ts'

const JSON_INDENT_SPACES = 2
const COUNTDOWN_TICK_MS = 1_000
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const URGENT_APPROVAL_THRESHOLD_MS = 15_000
const SLIDE_OVER_WIDTH_PX = 460
const EDITED_ARGS_TEXTAREA_ROWS = 6

const APPROVAL_ARGS_SLIDE_OVER_TEST_ID = 'approval-args-slide-over'
const APPROVAL_RESOLVE_ERROR_TEST_ID = 'approval-resolve-error'
const APPROVAL_COUNTDOWN_TEST_ID_PREFIX = 'approval-countdown-'
const APPROVAL_CARD_TEST_ID_PREFIX = 'approval-card-'

const INSPECT_DIALOG_FALLBACK_TITLE = '参数详情'
const EXPIRED_LABEL = '已过期'
const INSPECT_ARGS_LABEL = '查看完整参数'
const APPROVE_LABEL = '批准'
const APPROVING_LABEL = '批准中…'
const APPROVE_WITH_EDITED_ARGS_LABEL = '以此参数批准'
const REJECT_LABEL = '拒绝'
const REJECTING_LABEL = '拒绝中…'
const REJECT_WITH_REASON_LABEL = '带备注拒绝'
const CALL_ARGS_HEADING = '调用参数'
const EDIT_ARGS_JSON_LABEL = '编辑参数 JSON'
const CANCEL_EDIT_ARGS_LABEL = '取消编辑'
const MODIFIED_ARGS_HEADING = '修改后的参数 JSON'
const APPROVAL_REASON_LABEL = '审批备注（可选）'
const APPROVAL_REASON_ARIA_LABEL = '审批备注'
const APPROVAL_REASON_PLACEHOLDER = '填写批准或拒绝的原因'
const RISK_LEVEL_PREFIX = '风险等级：'
const PENDING_APPROVALS_PREFIX = '待审批'
const RESOLVE_ERROR_PREFIX = '审批提交失败：'
const ARGS_MUST_BE_OBJECT_ERROR = '参数必须是 JSON 对象'
const INVALID_JSON_ERROR = 'JSON 格式无效'

/** Decision value sent when approving a pending tool call. */
export const APPROVAL_DECISION_APPROVED = 'approved'
/** Decision value sent when rejecting a pending tool call. */
export const APPROVAL_DECISION_REJECTED = 'rejected'

/** Decision submitted when resolving a pending tool approval. */
export type ApprovalDecision = typeof APPROVAL_DECISION_APPROVED | typeof APPROVAL_DECISION_REJECTED

/** Optional override arguments and operator note forwarded to `approvals/resolve`. */
export interface ApprovalResolveOptions {
  readonly reason?: string
  readonly editedArgs?: Readonly<Record<string, unknown>>
}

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
  const toneClass = isExpired || isUrgent ? STUDIO_TONE_CLASSES.danger : STUDIO_TONE_CLASSES.warn
  return (
    <span
      data-testid={`${APPROVAL_COUNTDOWN_TEST_ID_PREFIX}${props.approvalId}`}
      data-expired={isExpired ? 'true' : 'false'}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border studio-mono text-[10px] ${toneClass}`}
    >
      <Clock className="w-3 h-3" />
      <span>{isExpired ? EXPIRED_LABEL : formatApprovalCountdown(remainingMs)}</span>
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
      data-testid={`${APPROVAL_CARD_TEST_ID_PREFIX}${item.id}`}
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
          {INSPECT_ARGS_LABEL}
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
              {props.pendingDecision === APPROVAL_DECISION_APPROVED
                ? APPROVING_LABEL
                : APPROVE_LABEL}
            </StudioButton>
            <StudioButton
              variant="danger-ghost"
              size="xs"
              icon={X}
              disabled={isActionDisabled}
              isLoading={props.pendingDecision === APPROVAL_DECISION_REJECTED}
              onClick={() => props.onResolve(APPROVAL_DECISION_REJECTED)}
            >
              {props.pendingDecision === APPROVAL_DECISION_REJECTED
                ? REJECTING_LABEL
                : REJECT_LABEL}
            </StudioButton>
          </>
        )}
      </div>
    </div>
  )
}

function parseEditedArgsJson(rawText: string): {
  readonly value?: Readonly<Record<string, unknown>>
  readonly error?: string
} {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!isPlainRecord(parsed)) {
      return { error: ARGS_MUST_BE_OBJECT_ERROR }
    }
    return { value: parsed }
  } catch (error) {
    return { error: error instanceof Error ? error.message : INVALID_JSON_ERROR }
  }
}

function ApprovalDecisionControls(props: {
  readonly isEditingArgs: boolean
  readonly editedArgsText: string
  readonly reason: string
  readonly parseError: string | null
  readonly isPending: boolean
  readonly onChangeEditedArgsText: (nextText: string) => void
  readonly onChangeReason: (nextReason: string) => void
  readonly onSubmitDecision: (decision: ApprovalDecision) => void
}): JSX.Element {
  const reasonInputId = useId()

  return (
    <div className="space-y-3 pt-2 studio-hairline-t">
      {props.isEditingArgs && (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
            {MODIFIED_ARGS_HEADING}
          </div>
          <StudioTextarea
            isMono
            rows={EDITED_ARGS_TEXTAREA_ROWS}
            aria-label={EDIT_ARGS_JSON_LABEL}
            value={props.editedArgsText}
            onChange={(event) => props.onChangeEditedArgsText(event.target.value)}
          />
          {props.parseError && (
            <p role="alert" className="text-xs text-[var(--studio-danger)]">
              {props.parseError}
            </p>
          )}
        </div>
      )}

      <label htmlFor={reasonInputId} className="block space-y-1.5">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {APPROVAL_REASON_LABEL}
        </span>
        <StudioInput
          id={reasonInputId}
          size="sm"
          aria-label={APPROVAL_REASON_ARIA_LABEL}
          placeholder={APPROVAL_REASON_PLACEHOLDER}
          value={props.reason}
          onChange={(event) => props.onChangeReason(event.target.value)}
        />
      </label>

      <div className="flex items-center justify-end gap-2">
        <StudioButton
          variant="danger-ghost"
          size="sm"
          icon={X}
          disabled={props.isPending}
          onClick={() => props.onSubmitDecision(APPROVAL_DECISION_REJECTED)}
        >
          {REJECT_WITH_REASON_LABEL}
        </StudioButton>
        <StudioButton
          variant="primary"
          size="sm"
          icon={Check}
          disabled={props.isPending}
          onClick={() => props.onSubmitDecision(APPROVAL_DECISION_APPROVED)}
        >
          {props.isEditingArgs ? APPROVE_WITH_EDITED_ARGS_LABEL : APPROVE_LABEL}
        </StudioButton>
      </div>
    </div>
  )
}

function formatApprovalArgsJson(item: ControlPlaneApprovalItem | null): string {
  return item ? JSON.stringify(item.normalizedArgs, null, JSON_INDENT_SPACES) : ''
}

function ApprovalArgsDrawer(props: {
  readonly item: ControlPlaneApprovalItem | null
  readonly isReadOnly: boolean
  readonly isPending: boolean
  readonly onClose: () => void
  readonly onResolve: (
    approvalId: string,
    decision: ApprovalDecision,
    options?: ApprovalResolveOptions,
  ) => void
}): JSX.Element {
  const { item } = props
  const formattedArgsJson = useMemo(() => formatApprovalArgsJson(item), [item])
  const [isEditingArgs, setIsEditingArgs] = useState(false)
  const [editedArgsText, setEditedArgsText] = useState('')
  const [reason, setReason] = useState('')
  const [parseError, setParseError] = useState<string | null>(null)

  useEffect(() => {
    setIsEditingArgs(false)
    setEditedArgsText(formatApprovalArgsJson(item))
    setReason('')
    setParseError(null)
  }, [item])

  const submitWithOptions = (decision: ApprovalDecision): void => {
    if (!item) return
    const trimmedReason = reason.trim()
    let editedArgs: Readonly<Record<string, unknown>> | undefined
    if (isEditingArgs && decision === APPROVAL_DECISION_APPROVED) {
      const parsed = parseEditedArgsJson(editedArgsText)
      if (parsed.error) {
        setParseError(parsed.error)
        return
      }
      editedArgs = parsed.value
    }
    setParseError(null)
    props.onResolve(item.id, decision, {
      ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
      ...(editedArgs !== undefined ? { editedArgs } : {}),
    })
    props.onClose()
  }

  return (
    <StudioSlideOver
      isOpen={item !== null}
      onClose={props.onClose}
      widthPx={SLIDE_OVER_WIDTH_PX}
      title={item?.toolName ?? INSPECT_DIALOG_FALLBACK_TITLE}
      description={item ? `${RISK_LEVEL_PREFIX}${formatRiskLabel(item.riskLevel)}` : undefined}
      testId={APPROVAL_ARGS_SLIDE_OVER_TEST_ID}
    >
      {item && (
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="studio-overline">{CALL_ARGS_HEADING}</div>
              {!props.isReadOnly && (
                <StudioButton
                  variant="ghost"
                  size="xs"
                  icon={Pencil}
                  onClick={() => {
                    setIsEditingArgs((isCurrentlyEditing) => !isCurrentlyEditing)
                    setParseError(null)
                  }}
                >
                  {isEditingArgs ? CANCEL_EDIT_ARGS_LABEL : EDIT_ARGS_JSON_LABEL}
                </StudioButton>
              )}
            </div>
            <pre className="studio-mono text-xs whitespace-pre-wrap break-words rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-3 text-[var(--studio-ink-primary)] overflow-x-auto overflow-y-hidden">
              {formattedArgsJson}
            </pre>
          </div>

          {!props.isReadOnly && (
            <ApprovalDecisionControls
              isEditingArgs={isEditingArgs}
              editedArgsText={editedArgsText}
              reason={reason}
              parseError={parseError}
              isPending={props.isPending}
              onChangeEditedArgsText={(nextText) => {
                setEditedArgsText(nextText)
                setParseError(null)
              }}
              onChangeReason={setReason}
              onSubmitDecision={submitWithOptions}
            />
          )}
        </div>
      )}
    </StudioSlideOver>
  )
}

/** Props accepted by {@link AgentApprovalPanel}. */
export interface AgentApprovalPanelProps {
  readonly approvals: readonly ControlPlaneApprovalItem[]
  readonly isReadOnly: boolean
  readonly pendingApprovalId: string | null
  readonly pendingDecision: ApprovalDecision | null
  readonly resolveErrorMessage: string | null
  readonly onResolve: (
    approvalId: string,
    decision: ApprovalDecision,
    options?: ApprovalResolveOptions,
  ) => void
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
            <span>
              {PENDING_APPROVALS_PREFIX} {props.approvals.length}
            </span>
          </div>
          {props.resolveErrorMessage && (
            <div
              role="alert"
              data-testid={APPROVAL_RESOLVE_ERROR_TEST_ID}
              className={`px-3 py-2 rounded-[var(--studio-radius-sm)] border text-xs ${STUDIO_TONE_CLASSES.danger}`}
            >
              {RESOLVE_ERROR_PREFIX}
              {props.resolveErrorMessage}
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

      <ApprovalArgsDrawer
        item={inspectedItem}
        isReadOnly={props.isReadOnly}
        isPending={
          inspectedItem !== null &&
          props.pendingApprovalId === inspectedItem.id &&
          props.pendingDecision !== null
        }
        onClose={() => setInspectedApprovalId(null)}
        onResolve={props.onResolve}
      />
    </>
  )
}
