import type {
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneApprovalItem,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpen,
  Check,
  Clock,
  History,
  PanelLeftOpen,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react'
import { type JSX, type KeyboardEvent, useCallback, useEffect, useState } from 'react'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import {
  type LiveAgentStreamEvent,
  type StreamingAgentDraft,
  useStudioStore,
} from '../lib/store.ts'
import {
  defaultSlotRegistry,
  SlotHost,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
} from '../slots/index.ts'

const CHAT_COMPOSER_SLOT = 'chat.composer'
const CHAT_COMPOSER_SLOT_ID = 'chat-composer-base'
const CHAT_COMPOSER_PLUGIN_ID = 'studio-core'
const CHAT_COMPOSER_ASSET_HASH = 'builtin-v1'
const CHAT_COMPOSER_SLOT_PRIORITY = 1

const SESSIONS_FETCH_LIMIT = 30
const COMPOSER_TEXTAREA_ROWS = 2
const JSON_INDENT_SPACES = 2
const COUNTDOWN_TICK_MS = 1_000
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const URGENT_APPROVAL_THRESHOLD_MS = 15_000

const EMPTY_THREAD_QUERY_SESSION_ID = 'none'
const DEFAULT_LLM_HUB_TAB = 'llm'
const USER_MESSAGE_EVENT_TYPE = 'user.message'
const CONTENT_BLOCK_TYPE_TEXT = 'text'
const CONTENT_BLOCK_TYPE_THINKING = 'thinking'
const APPROVAL_DECISION_APPROVED = 'approved'
const APPROVAL_DECISION_REJECTED = 'rejected'
const THINKING_SUMMARY_LABEL = '展开思维链 (thinking)'
const STREAMING_THINKING_SUMMARY_LABEL = '实时思维链 (thinking)'
const SEND_MESSAGE_ERROR_FALLBACK = '请稍后重试'

const EMPTY_LIVE_AGENT_EVENTS: readonly LiveAgentStreamEvent[] = []
const EMPTY_STREAMING_DRAFTS: readonly StreamingAgentDraft[] = []

const PERSISTED_TERMINAL_TYPES: ReadonlySet<string> = new Set([
  'assistant.message',
  'turn.end',
  'turn.completed',
  'turn.error',
  'turn.aborted',
])

const STARTER_PROMPTS: readonly string[] = [
  '查看当前运行状态与可用工具',
  '帮我规划一套多平台机器人能力',
  '测试时间查询与基础工具调用',
]

type ApprovalDecision = typeof APPROVAL_DECISION_APPROVED | typeof APPROVAL_DECISION_REJECTED

/** Props accepted by {@link AgentWorkspacePage}. */
export interface AgentWorkspacePageProps {
  /** Strongly typed RPC client for sessions, threads, messages, and approvals. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables message submission and approval decisions for `observer` principals. */
  readonly isReadOnly?: boolean
  /** Mirrors the outer Studio shell sidebar collapse state to surface a quick-expand button. */
  readonly isSidebarCollapsed?: boolean
  /** Toggle callback expanding or collapsing the outer Studio shell sidebar. */
  readonly onToggleSidebar?: () => void
  /** Callback opening the 1-step LLM quick-connect splash/setup screen. */
  readonly onOpenQuickSetup?: () => void
  /** Callback opening the Plugins Hub (used as fallback when quick setup is unavailable). */
  readonly onOpenPluginsHub?: () => void
  /** Optional session ID synced from the URL query parameter (`?session=...`). */
  readonly initialSessionId?: string
  /** Optional callback notified whenever the active session changes. */
  readonly onSessionChange?: (sessionId: string | undefined) => void
}

interface ComposerSlotPayload {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendMessage: (text: string) => void
}

function extractErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null
}

function BuiltinWorkspaceComposer(props: SlotRenderProps<ComposerSlotPayload>): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const { isReadOnly, isSubmitting, onSendMessage } = props.payload
  const canSend = !isReadOnly && !isSubmitting && draftText.trim().length > 0

  const submitMessage = (): void => {
    if (!canSend) return
    onSendMessage(draftText.trim())
    setDraftText('')
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submitMessage()
  }

  return (
    <div className="px-4 py-3 sm:px-6 bg-[var(--studio-surface)] studio-hairline-t">
      <div className="max-w-3xl mx-auto flex items-end gap-2.5 p-2 rounded-xl border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] focus-within:border-[var(--studio-accent)] transition-colors">
        <textarea
          aria-label="对话输入框"
          disabled={isReadOnly}
          value={draftText}
          onChange={(event) => setDraftText(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={COMPOSER_TEXTAREA_ROWS}
          placeholder={
            isReadOnly
              ? '只读观察者模式不可发送消息'
              : '输入指令或对话内容（Enter 发送，Shift+Enter 换行；断连或审批弹出时草稿完整保留）...'
          }
          className="flex-1 resize-none px-2 py-1 text-sm leading-relaxed bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-muted)] outline-none"
        />
        <button
          type="button"
          disabled={!canSend}
          onClick={submitMessage}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-[var(--studio-accent)] text-white hover:opacity-92 transition-opacity disabled:opacity-45 shrink-0 cursor-pointer"
        >
          <Send className="w-3.5 h-3.5" />
          发送
        </button>
      </div>
    </div>
  )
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
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border studio-mono text-[10px] ${toneClass}`}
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
  readonly onResolve: (decision: ApprovalDecision) => void
}): JSX.Element {
  const { item } = props
  const isExpired = item.expiresAt > 0 && item.expiresAt <= props.nowMs
  const isPending = props.pendingDecision !== null
  const isActionDisabled = isExpired || isPending

  return (
    <div
      data-testid={`approval-card-${item.id}`}
      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border bg-[var(--studio-surface)] text-xs ${
        isExpired
          ? 'border-[var(--studio-danger-border)] opacity-75'
          : 'border-[var(--studio-warn-border)]'
      }`}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2 font-medium studio-mono">
          <span>
            {item.toolName}{' '}
            <span className="text-[var(--studio-ink-muted)]">({item.riskLevel})</span>
          </span>
          <ApprovalExpiryBadge
            approvalId={item.id}
            expiresAt={item.expiresAt}
            nowMs={props.nowMs}
          />
        </div>
        <div className="text-[11px] studio-mono text-[var(--studio-ink-secondary)] truncate">
          {JSON.stringify(item.normalizedArgs)}
        </div>
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={isActionDisabled}
            aria-busy={props.pendingDecision === APPROVAL_DECISION_APPROVED}
            onClick={() => props.onResolve(APPROVAL_DECISION_APPROVED)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)] disabled:opacity-45 cursor-pointer"
          >
            <Check className="w-3 h-3" />
            {props.pendingDecision === APPROVAL_DECISION_APPROVED ? '批准中…' : '批准'}
          </button>
          <button
            type="button"
            disabled={isActionDisabled}
            aria-busy={props.pendingDecision === APPROVAL_DECISION_REJECTED}
            onClick={() => props.onResolve(APPROVAL_DECISION_REJECTED)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] disabled:opacity-45 cursor-pointer"
          >
            <X className="w-3 h-3" />
            {props.pendingDecision === APPROVAL_DECISION_REJECTED ? '拒绝中…' : '拒绝'}
          </button>
        </div>
      )}
    </div>
  )
}

function ApprovalQueueStrip(props: {
  readonly approvals: readonly ControlPlaneApprovalItem[]
  readonly isReadOnly: boolean
  readonly pendingApprovalId: string | null
  readonly pendingDecision: ApprovalDecision | null
  readonly resolveErrorMessage: string | null
  readonly onResolve: (approvalId: string, decision: ApprovalDecision) => void
}): JSX.Element | null {
  const hasDeadlines = props.approvals.some((item) => item.expiresAt > 0)
  const nowMs = useApprovalCountdownClock(hasDeadlines)
  if (props.approvals.length === 0) return null
  return (
    <div className="px-4 sm:px-6 py-3 bg-[var(--studio-warn-soft)] studio-hairline-b space-y-2">
      <div className="max-w-3xl mx-auto space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--studio-warn)]">
          <ShieldAlert className="w-4 h-4" />
          <span>跨端同步审批中心 ({props.approvals.length} 项待裁决)</span>
        </div>
        {props.resolveErrorMessage && (
          <div
            role="alert"
            data-testid="approval-resolve-error"
            className="px-2.5 py-1.5 rounded-md border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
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
              onResolve={(decision) => props.onResolve(item.id, decision)}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

function SessionHistoryList(props: {
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly onSelectSession: (sessionId: string) => void
}): JSX.Element {
  if (props.isDbOffline) {
    return (
      <div className="p-4 text-xs leading-relaxed text-[var(--studio-warn)]">
        数据库服务离线 (503)，无法查询历史会话，WS 实时流仍保持就绪。
      </div>
    )
  }
  if (props.sessions.length === 0) {
    return (
      <div className="p-4 text-xs text-[var(--studio-ink-muted)]">
        暂无历史会话，发起第一条对话即可自动保存。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.sessions.map((session) => {
        const isSelected = session.id === props.activeSessionId
        return (
          <button
            key={session.id}
            type="button"
            onClick={() => props.onSelectSession(session.id)}
            className={`w-full px-3.5 py-2.5 text-left text-xs transition-colors cursor-pointer ${
              isSelected
                ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                : 'hover:bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'
            }`}
          >
            <div className="studio-mono font-medium truncate">
              {session.conversationKey || session.id}
            </div>
            <div className="text-[11px] text-[var(--studio-ink-muted)] truncate mt-0.5">
              {session.platform} · {session.status}
            </div>
          </button>
        )
      })}
    </div>
  )
}

function SessionHistoryRail(props: {
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly onSelectSession: (sessionId: string) => void
  readonly onNewSession: () => void
}): JSX.Element {
  return (
    <aside className="studio-hairline-r bg-[var(--studio-surface)] flex flex-col min-h-0 overflow-hidden">
      <div className="px-3 py-2.5 flex items-center justify-between gap-2 studio-hairline-b shrink-0">
        <span className="text-xs font-semibold tracking-wide text-[var(--studio-ink-secondary)]">
          会话历史
        </span>
        <button
          type="button"
          onClick={props.onNewSession}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[11px] font-medium text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>新对话</span>
        </button>
      </div>
      <div className="flex-1 overflow-y-auto">
        <SessionHistoryList
          sessions={props.sessions}
          activeSessionId={props.activeSessionId}
          isDbOffline={props.isDbOffline}
          onSelectSession={props.onSelectSession}
        />
      </div>
    </aside>
  )
}

function extractPersistedEventSummary(eventRecord: ControlPlaneAgentEventItem): {
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
} {
  const payload = eventRecord.payload
  const content = payload.content
  const textParts: string[] = []
  const thinkingParts: string[] = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
      const record = block as Readonly<Record<string, unknown>>
      if (record.type === CONTENT_BLOCK_TYPE_TEXT && typeof record.text === 'string') {
        textParts.push(record.text)
      } else if (
        record.type === CONTENT_BLOCK_TYPE_THINKING &&
        typeof record.thinking === 'string'
      ) {
        thinkingParts.push(record.thinking)
      }
    }
  }
  const text =
    typeof payload.text === 'string'
      ? payload.text
      : textParts.length > 0
        ? textParts.join('')
        : undefined
  const thinking =
    typeof payload.thinking === 'string'
      ? payload.thinking
      : thinkingParts.length > 0
        ? thinkingParts.join('')
        : undefined
  const toolName = typeof payload.toolName === 'string' ? payload.toolName : undefined
  return {
    ...(text !== undefined ? { text } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
  }
}

function deduplicateTimelineStreams(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
  streamingDrafts: readonly StreamingAgentDraft[],
): {
  readonly dedupedLiveEvents: readonly LiveAgentStreamEvent[]
  readonly visibleDrafts: readonly StreamingAgentDraft[]
} {
  const persistedSeqs = new Set<number>()
  const settledTurnIds = new Set<string>()
  for (const record of persistedEvents) {
    persistedSeqs.add(record.seq)
    if (PERSISTED_TERMINAL_TYPES.has(record.type)) {
      settledTurnIds.add(record.turnId)
    }
  }
  for (const liveEvent of liveEvents) {
    if (typeof liveEvent.turnId === 'string' && PERSISTED_TERMINAL_TYPES.has(liveEvent.type)) {
      settledTurnIds.add(liveEvent.turnId)
    }
  }
  return {
    dedupedLiveEvents: liveEvents.filter(
      (event) => event.seq <= 0 || !persistedSeqs.has(event.seq),
    ),
    visibleDrafts: streamingDrafts.filter((draft) => !settledTurnIds.has(draft.turnId)),
  }
}

function ThinkingDisclosure(props: {
  readonly thinking: string
  readonly summaryLabel: string
  readonly isInitiallyOpen?: boolean
}): JSX.Element {
  return (
    <details
      open={props.isInitiallyOpen}
      className="text-[11px] text-[var(--studio-ink-secondary)]"
    >
      <summary className="cursor-pointer">{props.summaryLabel}</summary>
      <p className="mt-1 whitespace-pre-wrap leading-relaxed">{props.thinking}</p>
    </details>
  )
}

function PersistedEventCard(props: {
  readonly eventRecord: ControlPlaneAgentEventItem
}): JSX.Element {
  const { eventRecord } = props
  const summary = extractPersistedEventSummary(eventRecord)
  const isUserMessage = eventRecord.type === USER_MESSAGE_EVENT_TYPE
  const surfaceClass = isUserMessage
    ? 'border-[var(--studio-accent)] bg-[var(--studio-accent-soft)]'
    : 'border-[var(--studio-hairline)] bg-[var(--studio-surface)]'

  return (
    <div className={`p-3.5 rounded-xl border text-xs space-y-2 ${surfaceClass}`}>
      <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
        <span>
          {eventRecord.type} #{String(eventRecord.seq)}
        </span>
        {summary.toolName && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]">
            {summary.toolName}
          </span>
        )}
      </div>
      {summary.thinking && (
        <ThinkingDisclosure thinking={summary.thinking} summaryLabel={THINKING_SUMMARY_LABEL} />
      )}
      {summary.text ? (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--studio-ink-primary)]">
          {summary.text}
        </p>
      ) : (
        <pre className="whitespace-pre-wrap studio-mono text-[11px] text-[var(--studio-ink-primary)] overflow-x-auto">
          {JSON.stringify(eventRecord.payload, null, JSON_INDENT_SPACES)}
        </pre>
      )}
    </div>
  )
}

function LiveEventCard(props: { readonly event: LiveAgentStreamEvent }): JSX.Element {
  const { event } = props
  return (
    <div
      data-testid={`agent-live-event-${String(event.seq)}`}
      className="p-3.5 rounded-xl border border-[var(--studio-accent)] bg-[var(--studio-surface)] text-xs space-y-1.5"
    >
      <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-accent-ink)]">
        <span>
          [LIVE] {event.type} #{event.seq}
        </span>
        {event.toolName && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--studio-accent-soft)]">
            {event.toolName}
          </span>
        )}
      </div>
      {event.thinking && (
        <ThinkingDisclosure thinking={event.thinking} summaryLabel={THINKING_SUMMARY_LABEL} />
      )}
      {event.text && <p className="whitespace-pre-wrap text-sm leading-relaxed">{event.text}</p>}
    </div>
  )
}

function StreamingDraftCard(props: { readonly draft: StreamingAgentDraft }): JSX.Element {
  const { draft } = props
  return (
    <div
      data-testid={`agent-streaming-draft-${draft.turnId}`}
      className="p-3.5 rounded-xl border border-dashed border-[var(--studio-accent)] bg-[var(--studio-surface)] text-xs space-y-1.5"
    >
      <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-accent-ink)]">
        <span>[STREAMING] {draft.turnId}</span>
        {draft.toolName && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--studio-accent-soft)]">
            调用工具：{draft.toolName}
          </span>
        )}
      </div>
      {draft.thinking && (
        <ThinkingDisclosure
          thinking={draft.thinking}
          summaryLabel={STREAMING_THINKING_SUMMARY_LABEL}
          isInitiallyOpen
        />
      )}
      {draft.text && <p className="whitespace-pre-wrap text-sm leading-relaxed">{draft.text}</p>}
    </div>
  )
}

function EmptyWelcomeState(props: {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt: (prompt: string) => void
}): JSX.Element {
  return (
    <div className="min-h-full flex flex-col items-center justify-center text-center py-12 px-4 space-y-6">
      <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl border border-[var(--studio-hairline)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)]">
        <Sparkles className="w-6 h-6" />
      </div>
      <div className="space-y-2 max-w-md">
        <h1 className="text-xl font-semibold tracking-tight text-[var(--studio-ink-primary)]">
          你好，我是 Elysia
        </h1>
        <p className="text-sm leading-relaxed text-[var(--studio-ink-secondary)]">
          选择左侧会话继续对话，或直接发送一条指令开始协作；思维链、工具调用与跨端审批均在此实时呈现。
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 max-w-2xl">
        {STARTER_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            disabled={props.isReadOnly || props.isSubmitting}
            onClick={() => props.onSendPrompt(prompt)}
            className="px-3.5 py-2 rounded-xl border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-xs text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] transition-colors disabled:opacity-45 cursor-pointer"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  )
}

function AgentTimeline(props: {
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt: (prompt: string) => void
}): JSX.Element {
  const { dedupedLiveEvents, visibleDrafts } = deduplicateTimelineStreams(
    props.persistedEvents,
    props.liveEvents,
    props.streamingDrafts,
  )

  const isTimelineEmpty =
    props.persistedEvents.length === 0 &&
    dedupedLiveEvents.length === 0 &&
    visibleDrafts.length === 0

  if (isTimelineEmpty) {
    return (
      <EmptyWelcomeState
        isReadOnly={props.isReadOnly}
        isSubmitting={props.isSubmitting}
        onSendPrompt={props.onSendPrompt}
      />
    )
  }

  return (
    <div className="max-w-3xl mx-auto space-y-3">
      {props.persistedEvents.map((eventRecord) => (
        <PersistedEventCard
          key={`persisted-${String(eventRecord.seq)}`}
          eventRecord={eventRecord}
        />
      ))}
      {dedupedLiveEvents.map((event) => (
        <LiveEventCard key={`live-${event.seq}-${event.timestamp}`} event={event} />
      ))}
      {visibleDrafts.map((draft) => (
        <StreamingDraftCard key={`streaming-${draft.turnId}`} draft={draft} />
      ))}
    </div>
  )
}

function CapabilityBadgeGroup(props: {
  readonly title: string
  readonly emptyMessage: string
  readonly items: readonly { readonly name: string; readonly description: string }[]
  readonly isMonospace?: boolean
}): JSX.Element {
  return (
    <div className="space-y-1.5">
      <div className="font-semibold text-[11px] text-[var(--studio-ink-secondary)]">
        {props.title} ({props.items.length})
      </div>
      {props.items.length === 0 ? (
        <div className="text-[11px] text-[var(--studio-ink-muted)]">{props.emptyMessage}</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {props.items.map((item) => (
            <span
              key={item.name}
              title={item.description}
              className={`px-2 py-0.5 text-[11px] rounded-md border border-[var(--studio-hairline)] bg-[var(--studio-surface)] ${
                props.isMonospace ? 'studio-mono' : ''
              }`}
            >
              {item.name}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function CapabilitiesDrawer(props: {
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element {
  return (
    <div className="px-4 sm:px-6 py-3 studio-hairline-t bg-[var(--studio-surface-subtle)]">
      <div className="max-w-3xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        <CapabilityBadgeGroup
          title="已注册 Agent 工具"
          emptyMessage="暂无已注册工具"
          items={props.tools}
          isMonospace
        />
        <CapabilityBadgeGroup
          title="已加载 Skills"
          emptyMessage="暂无已加载技能包"
          items={props.skills}
        />
      </div>
    </div>
  )
}

function ModelSelectorControl(props: {
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly isModelsLoaded: boolean
  readonly onSelectModelId: (modelId: string) => void
  readonly onSetupAction: () => void
}): JSX.Element {
  if (props.models.length > 0) {
    return (
      <select
        aria-label="选择对话模型"
        value={props.effectiveModelId}
        onChange={(event) => props.onSelectModelId(event.target.value)}
        className="h-8 px-2.5 text-xs studio-mono rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
      >
        {props.models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.displayName} ({model.providerId})
          </option>
        ))}
      </select>
    )
  }
  if (props.isModelsLoaded) {
    return (
      <button
        type="button"
        data-testid="agent-inline-setup-cta"
        onClick={props.onSetupAction}
        className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] font-medium hover:opacity-90 cursor-pointer"
      >
        尚未连接大模型 · 一键配置
      </button>
    )
  }
  return <span className="text-[var(--studio-ink-muted)] px-1">默认模型</span>
}

function WorkspaceHeader(props: {
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar?: () => void
  readonly isHistoryOpen: boolean
  readonly onToggleHistory: () => void
  readonly onNewSession: () => void
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly defaultModel: string
  readonly selectedModelId: string
  readonly onSelectModelId: (modelId: string) => void
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly isModelsLoaded: boolean
  readonly onSetupAction: () => void
}): JSX.Element {
  const [isCapabilitiesOpen, setIsCapabilitiesOpen] = useState(false)
  const effectiveModelId = props.selectedModelId || props.defaultModel || props.models[0]?.id || ''

  return (
    <header className="bg-[var(--studio-surface)] studio-hairline-b shrink-0">
      <div className="px-3.5 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {props.isSidebarCollapsed && props.onToggleSidebar && (
            <button
              type="button"
              aria-label="展开控制台侧边栏"
              data-testid="agent-expand-sidebar-btn"
              onClick={props.onToggleSidebar}
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <PanelLeftOpen className="w-3.5 h-3.5" />
              <span>展开侧边栏</span>
            </button>
          )}
          <button
            type="button"
            aria-pressed={props.isHistoryOpen}
            onClick={props.onToggleHistory}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border text-xs transition-colors cursor-pointer ${
              props.isHistoryOpen
                ? 'border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-primary)]'
                : 'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>会话历史</span>
          </button>
          {!props.isHistoryOpen && (
            <button
              type="button"
              onClick={props.onNewSession}
              className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新对话</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[var(--studio-accent)] shrink-0" />
            <ModelSelectorControl
              models={props.models}
              effectiveModelId={effectiveModelId}
              isModelsLoaded={props.isModelsLoaded}
              onSelectModelId={props.onSelectModelId}
              onSetupAction={props.onSetupAction}
            />
          </div>

          <button
            type="button"
            aria-expanded={isCapabilitiesOpen}
            onClick={() => setIsCapabilitiesOpen((isOpen) => !isOpen)}
            className="inline-flex items-center gap-2 h-8 px-2.5 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[11px] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <span className="inline-flex items-center gap-1">
              <Wrench className="w-3 h-3" />
              工具 {props.tools.length}
            </span>
            <span className="opacity-40">·</span>
            <span className="inline-flex items-center gap-1">
              <BookOpen className="w-3 h-3" />
              技能 {props.skills.length}
            </span>
          </button>
        </div>
      </div>

      {isCapabilitiesOpen && <CapabilitiesDrawer tools={props.tools} skills={props.skills} />}
    </header>
  )
}

function useWorkspaceMutations(
  rpcClient: ControlPlaneRpcClient,
  activeSessionId: string | null,
  selectedModelId: string,
  onSelectSession: (sessionId: string | null) => void,
) {
  const queryClient = useQueryClient()
  const resolveApprovalLocally = useStudioStore((state) => state.resolveApprovalItem)

  const sendMutation = useMutation({
    mutationFn: (text: string) =>
      rpcClient.call('agent/submitMessage', {
        ...(activeSessionId !== null ? { sessionId: activeSessionId } : {}),
        text,
        ...(selectedModelId.length > 0 ? { modelId: selectedModelId } : {}),
      }),
    onSuccess: (result) => {
      onSelectSession(result.sessionId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
      void queryClient.invalidateQueries({
        queryKey: STUDIO_QUERY_KEYS.agentThread(result.sessionId),
      })
    },
  })

  const approvalMutation = useMutation({
    mutationFn: (payload: { readonly approvalId: string; readonly decision: ApprovalDecision }) =>
      rpcClient.call('approvals/resolve', payload),
    onSuccess: (_result, variables) => {
      resolveApprovalLocally(variables.approvalId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.approvals })
    },
  })

  return { sendMutation, approvalMutation }
}

function useWorkspaceQueries(
  rpcClient: ControlPlaneRpcClient,
  activeSessionId: string | null,
  selectedModelId: string,
  onSelectSession: (sessionId: string | null) => void,
) {
  const sessionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSessions,
    queryFn: ({ signal }) =>
      rpcClient.call('agent/listSessions', { limit: SESSIONS_FETCH_LIMIT }, signal),
    retry: false,
  })
  const approvalsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.approvals,
    queryFn: ({ signal }) => rpcClient.call('approvals/list', { status: 'pending' }, signal),
    retry: false,
  })
  const threadQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentThread(activeSessionId ?? EMPTY_THREAD_QUERY_SESSION_ID),
    queryFn: ({ signal }) =>
      rpcClient.call('agent/getThread', { sessionId: activeSessionId ?? '' }, signal),
    enabled: activeSessionId !== null,
    retry: false,
  })
  const llmModelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.llmModels,
    queryFn: ({ signal }) => rpcClient.call('llm/listModels', {}, signal),
    retry: false,
  })
  const toolsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentTools,
    queryFn: ({ signal }) => rpcClient.call('agent/listTools', {}, signal),
    retry: false,
  })
  const skillsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSkills,
    queryFn: ({ signal }) => rpcClient.call('agent/listSkills', {}, signal),
    retry: false,
  })
  const { sendMutation, approvalMutation } = useWorkspaceMutations(
    rpcClient,
    activeSessionId,
    selectedModelId,
    onSelectSession,
  )

  const hasDefaultModel = typeof llmModelsQuery.data?.defaultModel === 'string'

  return {
    sessions: sessionsQuery.data?.items ?? [],
    isDbOffline: isServiceUnavailableError(sessionsQuery.error),
    queriedApprovals: approvalsQuery.data?.items ?? [],
    persistedEvents: threadQuery.data?.events ?? [],
    models: Array.isArray(llmModelsQuery.data?.items) ? llmModelsQuery.data.items : [],
    defaultModel: hasDefaultModel ? (llmModelsQuery.data?.defaultModel ?? '') : '',
    isModelsLoaded: llmModelsQuery.isSuccess && hasDefaultModel,
    tools: Array.isArray(toolsQuery.data?.items) ? toolsQuery.data.items : [],
    skills: Array.isArray(skillsQuery.data?.items) ? skillsQuery.data.items : [],
    sendMutation,
    approvalMutation,
  }
}

function useBuiltinComposerSlotRegistration(): void {
  useEffect(() => {
    return defaultSlotRegistry.register<ComposerSlotPayload>({
      pluginId: CHAT_COMPOSER_PLUGIN_ID,
      slotId: CHAT_COMPOSER_SLOT_ID,
      assetHash: CHAT_COMPOSER_ASSET_HASH,
      targetSlot: CHAT_COMPOSER_SLOT,
      kind: SlotKind.CHAIN,
      scope: SlotScope.SESSION,
      priority: CHAT_COMPOSER_SLOT_PRIORITY,
      component: BuiltinWorkspaceComposer,
    })
  }, [])
}

function useWorkspaceSessionStreams(
  initialSessionId: string | undefined,
  onSessionChange?: (sessionId: string | undefined) => void,
) {
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialSessionId ?? null)
  const liveApprovals = useStudioStore((state) => state.pendingApprovals)
  const liveEvents = useStudioStore((state) =>
    activeSessionId !== null
      ? (state.liveAgentEventsBySession[activeSessionId] ?? EMPTY_LIVE_AGENT_EVENTS)
      : EMPTY_LIVE_AGENT_EVENTS,
  )
  const streamingDrafts = useStudioStore((state) =>
    activeSessionId !== null
      ? (state.streamingDraftsBySession[activeSessionId] ?? EMPTY_STREAMING_DRAFTS)
      : EMPTY_STREAMING_DRAFTS,
  )

  useEffect(() => {
    if (initialSessionId !== undefined) {
      setActiveSessionId(initialSessionId)
    }
  }, [initialSessionId])

  const handleSelectSession = useCallback(
    (nextSessionId: string | null) => {
      setActiveSessionId(nextSessionId)
      onSessionChange?.(nextSessionId ?? undefined)
    },
    [onSessionChange],
  )

  return { activeSessionId, liveApprovals, liveEvents, streamingDrafts, handleSelectSession }
}

/**
 * Full-screen Agent-first conversational workspace preserving real-time WS streaming,
 * cross-channel approval countdowns, model/capabilities bar, and `chat.composer` SlotHost.
 *
 * @param props - Optional RPC client, sidebar collapse toggle, setup callbacks, and session sync.
 * @returns Full-height Agent workspace layout.
 */
export function AgentWorkspacePage(props: AgentWorkspacePageProps): JSX.Element {
  const {
    rpcClient = defaultRpcClient,
    isReadOnly = false,
    isSidebarCollapsed = false,
    onToggleSidebar,
    onOpenQuickSetup,
    onOpenPluginsHub,
    initialSessionId,
    onSessionChange,
  } = props

  const [selectedModelId, setSelectedModelId] = useState('')
  const [isHistoryOpen, setIsHistoryOpen] = useState(true)
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const { activeSessionId, liveApprovals, liveEvents, streamingDrafts, handleSelectSession } =
    useWorkspaceSessionStreams(initialSessionId, onSessionChange)

  useBuiltinComposerSlotRegistration()

  const workspace = useWorkspaceQueries(
    rpcClient,
    activeSessionId,
    selectedModelId,
    handleSelectSession,
  )

  const handleSetupAction = (): void => {
    if (onOpenQuickSetup) {
      onOpenQuickSetup()
      return
    }
    if (onOpenPluginsHub) {
      onOpenPluginsHub()
      return
    }
    openPluginsHub(DEFAULT_LLM_HUB_TAB)
  }

  const handleSendMessage = (text: string): void => {
    workspace.sendMutation.mutate(text)
  }

  const mergedApprovals = liveApprovals.length > 0 ? liveApprovals : workspace.queriedApprovals
  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }
  const layoutGridClass = isHistoryOpen
    ? 'h-full grid grid-cols-1 lg:grid-cols-[268px_1fr] bg-[var(--studio-canvas)]'
    : 'h-full grid grid-cols-1 bg-[var(--studio-canvas)]'

  return (
    <div data-testid="agent-workspace-page" className={layoutGridClass}>
      {isHistoryOpen && (
        <SessionHistoryRail
          sessions={workspace.sessions}
          activeSessionId={activeSessionId}
          isDbOffline={workspace.isDbOffline}
          onSelectSession={(sessionId) => handleSelectSession(sessionId)}
          onNewSession={() => handleSelectSession(null)}
        />
      )}

      <div className="flex flex-col min-h-0 min-w-0">
        <WorkspaceHeader
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          isHistoryOpen={isHistoryOpen}
          onToggleHistory={() => setIsHistoryOpen((isOpen) => !isOpen)}
          onNewSession={() => handleSelectSession(null)}
          models={workspace.models}
          defaultModel={workspace.defaultModel}
          selectedModelId={selectedModelId}
          onSelectModelId={setSelectedModelId}
          tools={workspace.tools}
          skills={workspace.skills}
          isModelsLoaded={workspace.isModelsLoaded}
          onSetupAction={handleSetupAction}
        />

        <ApprovalQueueStrip
          approvals={mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={
            workspace.approvalMutation.isPending
              ? (workspace.approvalMutation.variables?.approvalId ?? null)
              : null
          }
          pendingDecision={
            workspace.approvalMutation.isPending
              ? (workspace.approvalMutation.variables?.decision ?? null)
              : null
          }
          resolveErrorMessage={extractErrorMessage(workspace.approvalMutation.error)}
          onResolve={(approvalId, decision) =>
            workspace.approvalMutation.mutate({ approvalId, decision })
          }
        />

        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5">
          <AgentTimeline
            persistedEvents={workspace.persistedEvents}
            liveEvents={liveEvents}
            streamingDrafts={streamingDrafts}
            isReadOnly={isReadOnly}
            isSubmitting={workspace.sendMutation.isPending}
            onSendPrompt={handleSendMessage}
          />
        </div>

        {workspace.sendMutation.isError && (
          <div
            role="alert"
            className="px-4 sm:px-6 py-2 studio-hairline-t bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
          >
            <div className="max-w-3xl mx-auto">
              消息发送失败：
              {extractErrorMessage(workspace.sendMutation.error) ?? SEND_MESSAGE_ERROR_FALLBACK}
            </div>
          </div>
        )}

        <SlotHost<ComposerSlotPayload>
          targetSlot={CHAT_COMPOSER_SLOT}
          kind={SlotKind.CHAIN}
          context={composerContext}
          payload={{
            isReadOnly,
            isSubmitting: workspace.sendMutation.isPending,
            onSendMessage: handleSendMessage,
          }}
        />
      </div>
    </div>
  )
}
