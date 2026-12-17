import type {
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneApprovalItem,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Check, Clock, Send, ShieldAlert, Sparkles, Wrench, X } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import {
  type ControlPlaneRpcClient,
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

const SESSIONS_FETCH_LIMIT = 30
const COMPOSER_TEXTAREA_ROWS = 2
const JSON_INDENT_SPACES = 2
const COUNTDOWN_TICK_MS = 1_000
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const URGENT_APPROVAL_THRESHOLD_MS = 15_000
const EMPTY_LIVE_AGENT_EVENTS: readonly LiveAgentStreamEvent[] = []
const EMPTY_STREAMING_DRAFTS: readonly StreamingAgentDraft[] = []
const PERSISTED_TERMINAL_TYPES: ReadonlySet<string> = new Set([
  'assistant.message',
  'turn.end',
  'turn.completed',
  'turn.error',
  'turn.aborted',
])

/** Props accepted by `ChatPage`. */
export interface ChatPageProps {
  /** Strongly typed RPC client for sessions, threads, messages, and approvals. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Disables message submission and approval decisions for `observer` principals. */
  readonly isReadOnly?: boolean
}

interface ComposerSlotPayload {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendMessage: (text: string) => void
}

function BuiltinChatComposer(props: SlotRenderProps<ComposerSlotPayload>): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const { isReadOnly, isSubmitting, onSendMessage } = props.payload

  const submitMessage = (): void => {
    const trimmed = draftText.trim()
    if (!trimmed || isReadOnly || isSubmitting) return
    onSendMessage(trimmed)
    setDraftText('')
  }

  return (
    <div className="flex items-end gap-2 p-3 bg-[var(--studio-surface)] studio-hairline-t">
      <textarea
        aria-label="对话输入框"
        disabled={isReadOnly}
        value={draftText}
        onChange={(event) => setDraftText(event.target.value)}
        rows={COMPOSER_TEXTAREA_ROWS}
        placeholder={
          isReadOnly
            ? '只读观察者模式不可发送消息'
            : '输入指令或测试对话（WS 断连或审批浮层弹出时草稿完整保留）...'
        }
        className="flex-1 resize-none px-3 py-2 text-xs border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] outline-none focus:border-[var(--studio-accent)]"
      />
      <button
        type="button"
        disabled={isReadOnly || isSubmitting || draftText.trim().length === 0}
        onClick={submitMessage}
        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded bg-[var(--studio-accent)] text-white disabled:opacity-50 cursor-pointer"
      >
        <Send className="w-3.5 h-3.5" />
        发送
      </button>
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
  readonly pendingDecision: 'approved' | 'rejected' | null
  readonly onResolve: (decision: 'approved' | 'rejected') => void
}): JSX.Element {
  const { item } = props
  const isExpired = item.expiresAt > 0 && item.expiresAt <= props.nowMs
  const isPending = props.pendingDecision !== null
  const isActionDisabled = isExpired || isPending

  return (
    <div
      data-testid={`approval-card-${item.id}`}
      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded border bg-[var(--studio-surface)] text-xs ${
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
            aria-busy={props.pendingDecision === 'approved'}
            onClick={() => props.onResolve('approved')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)] disabled:opacity-45 cursor-pointer"
          >
            <Check className="w-3 h-3" />
            {props.pendingDecision === 'approved' ? '批准中…' : '批准'}
          </button>
          <button
            type="button"
            disabled={isActionDisabled}
            aria-busy={props.pendingDecision === 'rejected'}
            onClick={() => props.onResolve('rejected')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] disabled:opacity-45 cursor-pointer"
          >
            <X className="w-3 h-3" />
            {props.pendingDecision === 'rejected' ? '拒绝中…' : '拒绝'}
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
  readonly pendingDecision: 'approved' | 'rejected' | null
  readonly resolveErrorMessage: string | null
  readonly onResolve: (approvalId: string, decision: 'approved' | 'rejected') => void
}): JSX.Element | null {
  const hasDeadlines = props.approvals.some((item) => item.expiresAt > 0)
  const nowMs = useApprovalCountdownClock(hasDeadlines)
  if (props.approvals.length === 0) return null
  return (
    <div className="px-5 py-3 bg-[var(--studio-warn-soft)] studio-hairline-b space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--studio-warn)]">
        <ShieldAlert className="w-4 h-4" />
        <span>跨端同步审批中心 ({props.approvals.length} 项待裁决)</span>
      </div>
      {props.resolveErrorMessage && (
        <div
          role="alert"
          data-testid="approval-resolve-error"
          className="px-2.5 py-1.5 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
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
  )
}

function SessionListRail(props: {
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly onSelectSession: (sessionId: string) => void
}): JSX.Element {
  return (
    <aside className="studio-hairline-r bg-[var(--studio-surface)] overflow-y-auto">
      <div className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] studio-hairline-b">
        Agent 会话列表
      </div>
      {props.isDbOffline ? (
        <div className="p-4 text-xs text-[var(--studio-warn)]">
          数据库服务离线 (503)，无法查询历史会话，WS 实时流仍保持就绪。
        </div>
      ) : (
        <div className="divide-y divide-[var(--studio-hairline)]">
          {props.sessions.map((session) => (
            <button
              key={session.id}
              type="button"
              onClick={() => props.onSelectSession(session.id)}
              className={`w-full px-4 py-2.5 text-left text-xs cursor-pointer ${
                session.id === props.activeSessionId
                  ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                  : 'hover:bg-[var(--studio-surface-hover)]'
              }`}
            >
              <div className="studio-mono font-medium truncate">{session.conversationKey}</div>
              <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
                {session.platform} · {session.status}
              </div>
            </button>
          ))}
        </div>
      )}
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
      if (record.type === 'text' && typeof record.text === 'string') {
        textParts.push(record.text)
      } else if (record.type === 'thinking' && typeof record.thinking === 'string') {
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

function AgentTimeline(props: {
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
}): JSX.Element {
  const persistedSeqs = new Set<number>()
  const settledTurnIds = new Set<string>()
  for (const record of props.persistedEvents) {
    persistedSeqs.add(record.seq)
    if (PERSISTED_TERMINAL_TYPES.has(record.type)) {
      settledTurnIds.add(record.turnId)
    }
  }
  for (const liveEvent of props.liveEvents) {
    if (typeof liveEvent.turnId === 'string' && PERSISTED_TERMINAL_TYPES.has(liveEvent.type)) {
      settledTurnIds.add(liveEvent.turnId)
    }
  }
  const dedupedLiveEvents = props.liveEvents.filter(
    (event) => event.seq <= 0 || !persistedSeqs.has(event.seq),
  )
  const visibleDrafts = props.streamingDrafts.filter((draft) => !settledTurnIds.has(draft.turnId))

  if (
    props.persistedEvents.length === 0 &&
    dedupedLiveEvents.length === 0 &&
    visibleDrafts.length === 0
  ) {
    return (
      <div className="py-12 text-center text-xs text-[var(--studio-ink-muted)]">
        选择左侧会话或在下方发起测试对话，实时观测思维链与工具调用轨迹。
      </div>
    )
  }
  return (
    <div className="space-y-3">
      {props.persistedEvents.map((eventRecord, index) => {
        const summary = extractPersistedEventSummary(eventRecord)
        return (
          <div
            key={`persisted-${String(eventRecord.seq ?? index)}`}
            className="p-3 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-xs space-y-1.5"
          >
            <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
              <span>
                {String(eventRecord.type ?? 'event')} #{String(eventRecord.seq ?? index)}
              </span>
              {summary.toolName && (
                <span className="px-1.5 py-0.5 rounded bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]">
                  {summary.toolName}
                </span>
              )}
            </div>
            {summary.thinking && (
              <details className="text-[11px] text-[var(--studio-ink-secondary)]">
                <summary className="cursor-pointer">展开思维链 (thinking)</summary>
                <p className="mt-1 whitespace-pre-wrap">{summary.thinking}</p>
              </details>
            )}
            {summary.text ? (
              <p className="whitespace-pre-wrap text-[var(--studio-ink-primary)]">{summary.text}</p>
            ) : (
              <pre className="whitespace-pre-wrap studio-mono text-[var(--studio-ink-primary)]">
                {JSON.stringify(eventRecord.payload ?? eventRecord, null, JSON_INDENT_SPACES)}
              </pre>
            )}
          </div>
        )
      })}
      {dedupedLiveEvents.map((event) => (
        <div
          key={`live-${event.seq}-${event.timestamp}`}
          data-testid={`agent-live-event-${String(event.seq)}`}
          className="p-3 rounded border border-[var(--studio-accent)] bg-[var(--studio-surface)] text-xs space-y-1"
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
            <details className="text-[11px] text-[var(--studio-ink-secondary)]">
              <summary className="cursor-pointer">展开思维链 (thinking)</summary>
              <p className="mt-1 whitespace-pre-wrap">{event.thinking}</p>
            </details>
          )}
          {event.text && <p className="whitespace-pre-wrap">{event.text}</p>}
        </div>
      ))}
      {visibleDrafts.map((draft) => (
        <div
          key={`streaming-${draft.turnId}`}
          data-testid={`agent-streaming-draft-${draft.turnId}`}
          className="p-3 rounded border border-dashed border-[var(--studio-accent)] bg-[var(--studio-surface)] text-xs space-y-1.5"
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
            <details open className="text-[11px] text-[var(--studio-ink-secondary)]">
              <summary className="cursor-pointer">实时思维链 (thinking)</summary>
              <p className="mt-1 whitespace-pre-wrap">{draft.thinking}</p>
            </details>
          )}
          {draft.text && <p className="whitespace-pre-wrap">{draft.text}</p>}
        </div>
      ))}
    </div>
  )
}

function ChatModelAndCapabilitiesBar(props: {
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly defaultModel: string
  readonly selectedModelId: string
  readonly onSelectModelId: (modelId: string) => void
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly isModelsLoaded: boolean
  readonly onConfigureLlm: () => void
}): JSX.Element {
  const [showCapsDrawer, setShowCapsDrawer] = useState(false)
  const effectiveModelId = props.selectedModelId || props.defaultModel || props.models[0]?.id || ''

  return (
    <div className="bg-[var(--studio-surface)] studio-hairline-b">
      <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="w-3.5 h-3.5 text-[var(--studio-accent)] shrink-0" />
          <span className="text-[var(--studio-ink-secondary)]">模型：</span>
          {props.models.length > 0 ? (
            <select
              aria-label="选择对话模型"
              value={effectiveModelId}
              onChange={(event) => props.onSelectModelId(event.target.value)}
              className="h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
            >
              {props.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName} ({model.providerId})
                </option>
              ))}
            </select>
          ) : props.isModelsLoaded ? (
            <button
              type="button"
              onClick={props.onConfigureLlm}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] hover:opacity-90 cursor-pointer"
            >
              未配置模型 · 前往插件中心配置 →
            </button>
          ) : (
            <span className="text-[var(--studio-ink-muted)]">默认模型</span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowCapsDrawer((prev) => !prev)}
          className="inline-flex items-center gap-2 px-2.5 py-1 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[11px] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <span className="inline-flex items-center gap-1">
            <Wrench className="w-3 h-3" />
            工具 {props.tools.length}
          </span>
          <span className="opacity-40">|</span>
          <span className="inline-flex items-center gap-1">
            <BookOpen className="w-3 h-3" />
            技能 {props.skills.length}
          </span>
        </button>
      </div>

      {showCapsDrawer ? (
        <div className="px-4 py-2.5 studio-hairline-t bg-[var(--studio-surface-subtle)] grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div className="space-y-1">
            <div className="font-semibold text-[11px] text-[var(--studio-ink-secondary)]">
              已注册 Agent 工具 ({props.tools.length})
            </div>
            {props.tools.length === 0 ? (
              <div className="text-[11px] text-[var(--studio-ink-muted)]">暂无已注册工具</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {props.tools.map((tool) => (
                  <span
                    key={tool.name}
                    title={tool.description}
                    className="px-2 py-0.5 text-[11px] studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)]"
                  >
                    {tool.name}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1">
            <div className="font-semibold text-[11px] text-[var(--studio-ink-secondary)]">
              已加载 Skills ({props.skills.length})
            </div>
            {props.skills.length === 0 ? (
              <div className="text-[11px] text-[var(--studio-ink-muted)]">暂无已加载技能包</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {props.skills.map((skill) => (
                  <span
                    key={skill.name}
                    title={skill.description}
                    className="px-2 py-0.5 text-[11px] rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)]"
                  >
                    {skill.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function useChatMutations(
  rpcClient: ControlPlaneRpcClient,
  activeSessionId: string | null,
  selectedModelId: string,
  onSessionChange: (id: string) => void,
) {
  const queryClient = useQueryClient()
  const resolveApprovalLocal = useStudioStore((state) => state.resolveApprovalItem)

  const sendMutation = useMutation({
    mutationFn: (text: string) =>
      rpcClient.call('agent/submitMessage', {
        ...(activeSessionId !== null ? { sessionId: activeSessionId } : {}),
        text,
        ...(selectedModelId.length > 0 ? { modelId: selectedModelId } : {}),
      }),
    onSuccess: (result) => {
      onSessionChange(result.sessionId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
      void queryClient.invalidateQueries({
        queryKey: STUDIO_QUERY_KEYS.agentThread(result.sessionId),
      })
    },
  })
  const approvalMutation = useMutation({
    mutationFn: (payload: {
      readonly approvalId: string
      readonly decision: 'approved' | 'rejected'
    }) => rpcClient.call('approvals/resolve', payload),
    onSuccess: (_result, variables) => {
      resolveApprovalLocal(variables.approvalId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.approvals })
    },
  })
  return { sendMutation, approvalMutation }
}

function useChatSessionData(
  rpcClient: ControlPlaneRpcClient,
  activeSessionId: string | null,
  selectedModelId: string,
  onSessionChange: (id: string) => void,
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
    queryKey: STUDIO_QUERY_KEYS.agentThread(activeSessionId ?? 'none'),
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
  const { sendMutation, approvalMutation } = useChatMutations(
    rpcClient,
    activeSessionId,
    selectedModelId,
    onSessionChange,
  )
  return {
    sessionsQuery,
    approvalsQuery,
    threadQuery,
    llmModelsQuery,
    toolsQuery,
    skillsQuery,
    sendMutation,
    approvalMutation,
  }
}

function useBuiltinComposerSlotRegistration(): void {
  useEffect(() => {
    return defaultSlotRegistry.register<ComposerSlotPayload>({
      pluginId: 'studio-core',
      slotId: 'chat-composer-base',
      assetHash: 'builtin-v1',
      targetSlot: 'chat.composer',
      kind: SlotKind.CHAIN,
      scope: SlotScope.SESSION,
      priority: 1,
      component: BuiltinChatComposer,
    })
  }, [])
}

/**
 * View 5: Agent Live Observer, Session Timeline, Cross-Channel Approval Center,
 * and `SlotCore` `chain + overlay: true` draft-preserving chat composer.
 *
 * @param props - Strongly typed RPC client and read-only role flag.
 * @returns Full-height Agent observer and chat workspace.
 */
export function ChatPage(props: ChatPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [selectedModelId, setSelectedModelId] = useState('')
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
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
  useBuiltinComposerSlotRegistration()
  const {
    sessionsQuery,
    approvalsQuery,
    threadQuery,
    llmModelsQuery,
    toolsQuery,
    skillsQuery,
    sendMutation,
    approvalMutation,
  } = useChatSessionData(rpcClient, activeSessionId, selectedModelId, setActiveSessionId)
  const mergedApprovals =
    liveApprovals.length > 0 ? liveApprovals : (approvalsQuery.data?.items ?? [])
  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-[260px_1fr]">
      <SessionListRail
        sessions={sessionsQuery.data?.items ?? []}
        activeSessionId={activeSessionId}
        isDbOffline={isServiceUnavailableError(sessionsQuery.error)}
        onSelectSession={setActiveSessionId}
      />
      <div className="flex flex-col min-h-0">
        <ChatModelAndCapabilitiesBar
          models={Array.isArray(llmModelsQuery.data?.items) ? llmModelsQuery.data.items : []}
          defaultModel={
            typeof llmModelsQuery.data?.defaultModel === 'string'
              ? llmModelsQuery.data.defaultModel
              : ''
          }
          selectedModelId={selectedModelId}
          onSelectModelId={setSelectedModelId}
          tools={Array.isArray(toolsQuery.data?.items) ? toolsQuery.data.items : []}
          skills={Array.isArray(skillsQuery.data?.items) ? skillsQuery.data.items : []}
          isModelsLoaded={
            llmModelsQuery.isSuccess && typeof llmModelsQuery.data?.defaultModel === 'string'
          }
          onConfigureLlm={() => openPluginsHub('llm')}
        />
        <ApprovalQueueStrip
          approvals={mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={
            approvalMutation.isPending ? (approvalMutation.variables?.approvalId ?? null) : null
          }
          pendingDecision={
            approvalMutation.isPending ? (approvalMutation.variables?.decision ?? null) : null
          }
          resolveErrorMessage={
            approvalMutation.error instanceof Error ? approvalMutation.error.message : null
          }
          onResolve={(approvalId, decision) => approvalMutation.mutate({ approvalId, decision })}
        />
        <div className="flex-1 overflow-y-auto p-5">
          <AgentTimeline
            persistedEvents={threadQuery.data?.events ?? []}
            liveEvents={liveEvents}
            streamingDrafts={streamingDrafts}
          />
        </div>
        <SlotHost<ComposerSlotPayload>
          targetSlot="chat.composer"
          kind={SlotKind.CHAIN}
          context={composerContext}
          payload={{
            isReadOnly,
            isSubmitting: sendMutation.isPending,
            onSendMessage: (text) => sendMutation.mutate(text),
          }}
        />
      </div>
    </div>
  )
}
