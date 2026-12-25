import type {
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, History, PanelLeftOpen, Plus, SlidersHorizontal, Wrench } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AgentApprovalPanel,
  type ApprovalDecision,
  type ApprovalResolveOptions,
  mergeApprovalsById,
} from '../components/agent/AgentApprovalPanel.tsx'
import { AgentComposerDock } from '../components/agent/AgentComposerDock.tsx'
import {
  AgentMessageTimeline,
  collectCommittedAssistantSteps,
  collectSettledTurnIds,
  extractFirstUserMessageSnippet,
  isDraftCommittedByAssistantMessage,
  truncateSessionSnippet,
} from '../components/agent/AgentMessageTimeline.tsx'
import {
  AgentSessionRail,
  DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
} from '../components/agent/AgentSessionRail.tsx'
import {
  AgentTuningDrawer,
  type AgentTuningDrawerFocusSection,
} from '../components/agent/AgentTuningDrawer.tsx'
import {
  type AgentSessionTuningState,
  buildSubmitTuningPayload,
  countActiveTuningOverrides,
  formatModelCapabilityBadge,
  formatTuningSummaryLabel,
  resolveEffectiveChatModelId,
  useSessionTuningMap,
} from '../components/agent/agent-session-tuning.ts'
import {
  StudioBadge,
  StudioButton,
  StudioSelect,
  type StudioSelectOptionItem,
  useStudioToast,
} from '../components/ui/index.ts'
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
const THREAD_EVENTS_PAGE_LIMIT = 100
const EMPTY_THREAD_QUERY_SESSION_ID = 'none'
const DEFAULT_LLM_HUB_TAB = 'llm'
const PENDING_APPROVAL_STATUS = 'pending' as const
const TUNING_FOCUS_MODEL: AgentTuningDrawerFocusSection = 'model'
const TUNING_FOCUS_TOOLS: AgentTuningDrawerFocusSection = 'tools'

const WORKSPACE_PAGE_TEST_ID = 'agent-workspace-page'
const EXPAND_SIDEBAR_TEST_ID = 'agent-expand-sidebar-btn'
const INLINE_SETUP_CTA_TEST_ID = 'agent-inline-setup-cta'
const TUNING_OPEN_BTN_TEST_ID = 'agent-tuning-open-btn'

const HISTORY_LABEL = '会话历史'
const NEW_SESSION_LABEL = '新对话'
const TUNING_BUTTON_LABEL = '对话参数'
const SETUP_LLM_LABEL = '连接大模型'
const EXPAND_SIDEBAR_ARIA_LABEL = '展开控制台侧边栏'
const EXPAND_SIDEBAR_LABEL = '展开侧边栏'
const MODEL_SELECT_ARIA_LABEL = '选择对话模型'
const DEFAULT_MODEL_FALLBACK_LABEL = '默认模型'
const TOOLS_COUNT_PREFIX = '工具'
const SKILLS_COUNT_PREFIX = '技能'
const SEND_MESSAGE_ERROR_FALLBACK = '发送失败，请稍后重试'
const CANCEL_ERROR_FALLBACK = '停止生成失败，请稍后重试'
const SET_DEFAULT_ERROR_FALLBACK = '设置全局默认模型失败'
const ARCHIVE_SESSION_ERROR_FALLBACK = '归档会话失败'
const FORK_SESSION_ERROR_FALLBACK = '分叉会话失败'
const LOAD_EARLIER_ERROR_FALLBACK = '加载更早消息失败，请稍后重试'
const SET_DEFAULT_SUCCESS_MESSAGE = '已更新全局默认对话模型'
const ARCHIVE_SESSION_SUCCESS_MESSAGE = '会话已归档'
const FORK_SESSION_SUCCESS_MESSAGE = '已创建分叉会话'

const FLOATING_BAR_CLASS =
  'relative z-10 px-4 pt-2.5 pb-1 flex items-center justify-between gap-2 shrink-0 text-xs'

const EMPTY_LIVE_AGENT_EVENTS: readonly LiveAgentStreamEvent[] = []
const EMPTY_STREAMING_DRAFTS: readonly StreamingAgentDraft[] = []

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
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly onSendMessage: (text: string) => void
  readonly onStopStreaming: () => void
  readonly reasoningEffort: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort: (next: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode: (next: ControlPlaneInboxMode) => void
  readonly tuningSummary: string | null
  readonly activeOverrideCount: number
  readonly onOpenTuning: () => void
}

type CancelTarget = { readonly turnId: string } | { readonly sessionId: string }

interface WorkspaceMutationParams {
  readonly rpcClient: ControlPlaneRpcClient
  readonly activeSessionId: string | null
  readonly effectiveModelId: string
  readonly shouldIncludeModelId: boolean
  readonly activeTuning: AgentSessionTuningState
  readonly availableToolNames: ReadonlySet<string>
  readonly onSelectSession: (sessionId: string | null) => void
  readonly onRecordSessionTitle: (sessionId: string, text: string) => void
  readonly onMigrateDraftTuning: (sessionId: string) => void
}

function extractErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null
}

function readArrayOrEmpty<T>(candidate: readonly T[] | undefined): readonly T[] {
  return Array.isArray(candidate) ? candidate : []
}

function countEnabledTools(
  tools: readonly { readonly name: string }[],
  disabledTools: readonly string[],
): number {
  const disabledSet = new Set(disabledTools)
  return tools.filter((tool) => !disabledSet.has(tool.name)).length
}

function mergeThreadEventsBySeq(
  earlierEvents: readonly ControlPlaneAgentEventItem[],
  latestEvents: readonly ControlPlaneAgentEventItem[],
): readonly ControlPlaneAgentEventItem[] {
  if (earlierEvents.length === 0) return latestEvents
  const bySeq = new Map<number, ControlPlaneAgentEventItem>()
  for (const earlierEvent of earlierEvents) bySeq.set(earlierEvent.seq, earlierEvent)
  for (const latestEvent of latestEvents) bySeq.set(latestEvent.seq, latestEvent)
  return Array.from(bySeq.values()).sort((left, right) => left.seq - right.seq)
}

function parsePositiveBeforeSeq(cursor: string | null): number | null {
  if (cursor === null || cursor.length === 0) return null
  const parsed = Number(cursor)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

function findActiveStreamingTurnId(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
  streamingDrafts: readonly StreamingAgentDraft[],
): string | null {
  const settledTurns = collectSettledTurnIds(persistedEvents, liveEvents)
  const committedSteps = collectCommittedAssistantSteps(persistedEvents, liveEvents)
  const activeDraft = streamingDrafts.find(
    (draft) =>
      !draft.isComplete &&
      !settledTurns.has(draft.turnId) &&
      !isDraftCommittedByAssistantMessage(draft, committedSteps),
  )
  return activeDraft?.turnId ?? null
}

interface EarlierThreadPagesState {
  readonly sessionId: string
  readonly events: readonly ControlPlaneAgentEventItem[]
  readonly prevCursor: string | null
}

function useEarlierThreadPagination(
  rpcClient: ControlPlaneRpcClient,
  activeSessionId: string | null,
  latestEvents: readonly ControlPlaneAgentEventItem[],
  latestPrevCursor: string | null,
) {
  const pushToast = useStudioToast()
  const serverEpoch = useStudioStore((state) => state.serverEpoch)
  const [earlierState, setEarlierState] = useState<EarlierThreadPagesState | null>(null)
  const activeSessionIdRef = useRef(activeSessionId)
  const previousEpochRef = useRef<string | null>(serverEpoch)

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId
  }, [activeSessionId])

  useEffect(() => {
    if (serverEpoch === null) return
    if (previousEpochRef.current !== null && previousEpochRef.current !== serverEpoch) {
      setEarlierState(null)
    }
    previousEpochRef.current = serverEpoch
  }, [serverEpoch])

  const activeEarlierState =
    activeSessionId !== null && earlierState?.sessionId === activeSessionId ? earlierState : null
  const effectivePrevCursor = activeEarlierState ? activeEarlierState.prevCursor : latestPrevCursor
  const nextBeforeSeq = parsePositiveBeforeSeq(effectivePrevCursor)

  const loadEarlierMutation = useMutation({
    mutationFn: (input: { readonly sessionId: string; readonly beforeSeq: number }) =>
      rpcClient.call('agent/getThread', {
        sessionId: input.sessionId,
        beforeSeq: input.beforeSeq,
        limit: THREAD_EVENTS_PAGE_LIMIT,
      }),
    onSuccess: (page, variables) => {
      if (activeSessionIdRef.current !== variables.sessionId) return
      setEarlierState((previous) => {
        const previousEvents = previous?.sessionId === variables.sessionId ? previous.events : []
        return {
          sessionId: variables.sessionId,
          events: mergeThreadEventsBySeq(page.events, previousEvents),
          prevCursor: page.prevCursor ?? null,
        }
      })
    },
    onError: (error: unknown) => {
      pushToast({
        tone: 'error',
        message: extractErrorMessage(error) ?? LOAD_EARLIER_ERROR_FALLBACK,
      })
    },
  })

  const mergedPersistedEvents = useMemo(
    () =>
      activeEarlierState
        ? mergeThreadEventsBySeq(activeEarlierState.events, latestEvents)
        : latestEvents,
    [activeEarlierState, latestEvents],
  )

  const handleLoadEarlier = useCallback(() => {
    if (activeSessionId === null || nextBeforeSeq === null || loadEarlierMutation.isPending) return
    loadEarlierMutation.mutate({ sessionId: activeSessionId, beforeSeq: nextBeforeSeq })
  }, [activeSessionId, loadEarlierMutation, nextBeforeSeq])

  return {
    mergedPersistedEvents,
    hasEarlierMessages: nextBeforeSeq !== null,
    isLoadingEarlier: loadEarlierMutation.isPending,
    handleLoadEarlier,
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
    if (initialSessionId !== undefined) setActiveSessionId(initialSessionId)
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

function useSessionTitles(
  activeSessionId: string | null,
  persistedEvents: readonly ControlPlaneAgentEventItem[],
) {
  const [titlesBySessionId, setTitlesBySessionId] = useState<Readonly<Record<string, string>>>({})

  const recordSessionTitle = useCallback((sessionId: string, text: string) => {
    const snippet = truncateSessionSnippet(text)
    if (!snippet) return
    setTitlesBySessionId((previousTitles) =>
      previousTitles[sessionId] ? previousTitles : { ...previousTitles, [sessionId]: snippet },
    )
  }, [])

  useEffect(() => {
    if (activeSessionId === null) return
    const snippet = extractFirstUserMessageSnippet(persistedEvents)
    if (!snippet) return
    setTitlesBySessionId((previousTitles) =>
      previousTitles[activeSessionId] === snippet
        ? previousTitles
        : { ...previousTitles, [activeSessionId]: snippet },
    )
  }, [activeSessionId, persistedEvents])

  return { titlesBySessionId, recordSessionTitle }
}

function useWorkspaceQueries(rpcClient: ControlPlaneRpcClient, activeSessionId: string | null) {
  const sessionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSessions,
    queryFn: ({ signal }) =>
      rpcClient.call('agent/listSessions', { limit: SESSIONS_FETCH_LIMIT }, signal),
    retry: false,
  })
  const approvalsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.approvals,
    queryFn: ({ signal }) =>
      rpcClient.call('approvals/list', { status: PENDING_APPROVAL_STATUS }, signal),
    retry: false,
  })
  const threadQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentThread(activeSessionId ?? EMPTY_THREAD_QUERY_SESSION_ID),
    queryFn: ({ signal }) =>
      rpcClient.call(
        'agent/getThread',
        { sessionId: activeSessionId ?? '', tail: true, limit: THREAD_EVENTS_PAGE_LIMIT },
        signal,
      ),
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

  const rawDefaultModel = llmModelsQuery.data?.defaultModel
  const hasDefaultModel = typeof rawDefaultModel === 'string'
  const sessions: readonly ControlPlaneAgentSessionSummary[] = sessionsQuery.data?.items ?? []
  const activeSession =
    threadQuery.data?.session ??
    (activeSessionId !== null
      ? (sessions.find((session) => session.id === activeSessionId) ?? null)
      : null)

  return {
    sessions,
    activeSession,
    isDbOffline: isServiceUnavailableError(sessionsQuery.error),
    queriedApprovals: approvalsQuery.data?.items ?? [],
    persistedEvents: threadQuery.data?.events ?? [],
    threadPrevCursor: threadQuery.data?.prevCursor ?? null,
    models: readArrayOrEmpty(llmModelsQuery.data?.items),
    defaultModel: hasDefaultModel ? rawDefaultModel : '',
    isModelsLoaded: llmModelsQuery.isSuccess && hasDefaultModel,
    tools: readArrayOrEmpty(toolsQuery.data?.items),
    skills: readArrayOrEmpty(skillsQuery.data?.items),
  }
}

function useWorkspaceMutations(params: WorkspaceMutationParams) {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()
  const resolveApprovalLocally = useStudioStore((state) => state.resolveApprovalItem)

  const notifyError = (error: unknown, fallbackMessage: string): void => {
    pushToast({
      tone: 'error',
      message: extractErrorMessage(error) ?? fallbackMessage,
    })
  }

  const sendMutation = useMutation({
    mutationFn: (text: string) => {
      const tuningPayload = buildSubmitTuningPayload(params.activeTuning, params.availableToolNames)
      return params.rpcClient.call('agent/submitMessage', {
        ...(params.activeSessionId !== null ? { sessionId: params.activeSessionId } : {}),
        text,
        ...(params.shouldIncludeModelId ? { modelId: params.effectiveModelId } : {}),
        ...tuningPayload,
      })
    },
    onSuccess: (result, text) => {
      if (params.activeSessionId === null) {
        params.onMigrateDraftTuning(result.sessionId)
      }
      params.onRecordSessionTitle(result.sessionId, text)
      params.onSelectSession(result.sessionId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
      void queryClient.invalidateQueries({
        queryKey: STUDIO_QUERY_KEYS.agentThread(result.sessionId),
      })
    },
    onError: (error: unknown) => notifyError(error, SEND_MESSAGE_ERROR_FALLBACK),
  })

  const approvalMutation = useMutation({
    mutationFn: (payload: {
      readonly approvalId: string
      readonly decision: ApprovalDecision
      readonly reason?: string
      readonly editedArgs?: Readonly<Record<string, unknown>>
    }) => params.rpcClient.call('approvals/resolve', payload),
    onSuccess: (_result, approvalRequest) => {
      resolveApprovalLocally(approvalRequest.approvalId)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.approvals })
    },
  })

  const cancelMutation = useMutation({
    mutationFn: async (target: CancelTarget): Promise<boolean> => {
      if ('turnId' in target) {
        const result = await params.rpcClient.call('agent/cancelTurn', { turnId: target.turnId })
        return result.isCancelled
      }
      const result = await params.rpcClient.call('agent/cancelSession', {
        sessionId: target.sessionId,
      })
      return result.isCancelled
    },
    onError: (error: unknown) => notifyError(error, CANCEL_ERROR_FALLBACK),
  })

  const setDefaultModelMutation = useMutation({
    mutationFn: (modelId: string) => params.rpcClient.call('llm/setDefaultModel', { modelId }),
    onSuccess: () => {
      pushToast({ tone: 'success', message: SET_DEFAULT_SUCCESS_MESSAGE })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
    },
    onError: (error: unknown) => notifyError(error, SET_DEFAULT_ERROR_FALLBACK),
  })

  const archiveSessionMutation = useMutation({
    mutationFn: (sessionId: string) => params.rpcClient.call('agent/archiveSession', { sessionId }),
    onSuccess: (_result, archivedSessionId) => {
      if (params.activeSessionId === archivedSessionId) {
        params.onSelectSession(null)
      }
      pushToast({ tone: 'success', message: ARCHIVE_SESSION_SUCCESS_MESSAGE })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
    },
    onError: (error: unknown) => notifyError(error, ARCHIVE_SESSION_ERROR_FALLBACK),
  })

  const forkSessionMutation = useMutation({
    mutationFn: (input: { readonly sessionId: string; readonly upToSeq?: number }) =>
      params.rpcClient.call('agent/forkSession', {
        sessionId: input.sessionId,
        ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
        ...(params.effectiveModelId.length > 0 ? { modelId: params.effectiveModelId } : {}),
      }),
    onSuccess: (result) => {
      params.onSelectSession(result.session.id)
      pushToast({ tone: 'success', message: FORK_SESSION_SUCCESS_MESSAGE })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
      void queryClient.invalidateQueries({
        queryKey: STUDIO_QUERY_KEYS.agentThread(result.session.id),
      })
    },
    onError: (error: unknown) => notifyError(error, FORK_SESSION_ERROR_FALLBACK),
  })

  return {
    sendMutation,
    approvalMutation,
    cancelMutation,
    setDefaultModelMutation,
    archiveSessionMutation,
    forkSessionMutation,
  }
}

function BuiltinWorkspaceComposer(props: SlotRenderProps<ComposerSlotPayload>): JSX.Element {
  return (
    <AgentComposerDock
      isReadOnly={props.payload.isReadOnly}
      isSubmitting={props.payload.isSubmitting}
      isStreaming={props.payload.isStreaming}
      isCancelling={props.payload.isCancelling}
      onSendMessage={props.payload.onSendMessage}
      onStopStreaming={props.payload.onStopStreaming}
      reasoningEffort={props.payload.reasoningEffort}
      onChangeReasoningEffort={props.payload.onChangeReasoningEffort}
      inboxMode={props.payload.inboxMode}
      onChangeInboxMode={props.payload.onChangeInboxMode}
      tuningSummary={props.payload.tuningSummary}
      activeOverrideCount={props.payload.activeOverrideCount}
      onOpenTuning={props.payload.onOpenTuning}
    />
  )
}

function ModelSelectorControl(props: {
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly isModelsLoaded: boolean
  readonly onSelectModelId: (modelId: string) => void
  readonly onSetupAction: () => void
}): JSX.Element {
  const options: readonly StudioSelectOptionItem[] = useMemo(
    () =>
      props.models.map((model) => {
        const badge = formatModelCapabilityBadge(model)
        return {
          value: model.id,
          label: `${model.displayName} (${model.providerId})`,
          ...(badge.length > 0 ? { badge } : {}),
        }
      }),
    [props.models],
  )

  if (props.models.length > 0) {
    return (
      <StudioSelect
        aria-label={MODEL_SELECT_ARIA_LABEL}
        size="sm"
        isMono
        options={options}
        value={props.effectiveModelId}
        onValueChange={props.onSelectModelId}
        wrapperClassName="w-auto max-w-72"
      />
    )
  }
  if (props.isModelsLoaded) {
    return (
      <StudioButton
        variant="secondary"
        size="sm"
        data-testid={INLINE_SETUP_CTA_TEST_ID}
        onClick={props.onSetupAction}
        className="border-[var(--studio-warn-border)] text-[var(--studio-warn)]"
      >
        {SETUP_LLM_LABEL}
      </StudioButton>
    )
  }
  return <span className="text-[var(--studio-ink-muted)] px-1">{DEFAULT_MODEL_FALLBACK_LABEL}</span>
}

function WorkspaceFloatingBar(props: {
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar?: () => void
  readonly isHistoryOpen: boolean
  readonly onOpenHistory: () => void
  readonly onNewSession: () => void
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly onSelectModelId: (modelId: string) => void
  readonly enabledToolsCount: number
  readonly totalToolsCount: number
  readonly skillsCount: number
  readonly activeOverrideCount: number
  readonly isModelsLoaded: boolean
  readonly onSetupAction: () => void
  readonly onOpenTuning: (section: AgentTuningDrawerFocusSection) => void
}): JSX.Element {
  const toolLabel =
    props.enabledToolsCount < props.totalToolsCount
      ? `${TOOLS_COUNT_PREFIX} ${String(props.enabledToolsCount)}/${String(props.totalToolsCount)}`
      : `${TOOLS_COUNT_PREFIX} ${String(props.totalToolsCount)}`

  return (
    <div className={FLOATING_BAR_CLASS}>
      <div className="flex items-center gap-1.5 min-w-0">
        {props.isSidebarCollapsed && props.onToggleSidebar && (
          <StudioButton
            variant="ghost"
            size="sm"
            icon={PanelLeftOpen}
            aria-label={EXPAND_SIDEBAR_ARIA_LABEL}
            data-testid={EXPAND_SIDEBAR_TEST_ID}
            onClick={props.onToggleSidebar}
          >
            {EXPAND_SIDEBAR_LABEL}
          </StudioButton>
        )}
        {!props.isHistoryOpen && (
          <>
            <StudioButton
              variant="ghost"
              size="sm"
              icon={History}
              aria-pressed={false}
              onClick={props.onOpenHistory}
            >
              {HISTORY_LABEL}
            </StudioButton>
            <StudioButton variant="ghost" size="sm" icon={Plus} onClick={props.onNewSession}>
              {NEW_SESSION_LABEL}
            </StudioButton>
          </>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <ModelSelectorControl
          models={props.models}
          effectiveModelId={props.effectiveModelId}
          isModelsLoaded={props.isModelsLoaded}
          onSelectModelId={props.onSelectModelId}
          onSetupAction={props.onSetupAction}
        />
        <StudioButton
          variant="ghost"
          size="sm"
          icon={SlidersHorizontal}
          data-testid={TUNING_OPEN_BTN_TEST_ID}
          onClick={() => props.onOpenTuning(TUNING_FOCUS_MODEL)}
        >
          <span>{TUNING_BUTTON_LABEL}</span>
          {props.activeOverrideCount > 0 && (
            <StudioBadge tone="accent">{props.activeOverrideCount}</StudioBadge>
          )}
        </StudioButton>
        <StudioButton
          variant="ghost"
          size="sm"
          onClick={() => props.onOpenTuning(TUNING_FOCUS_TOOLS)}
        >
          <span className="inline-flex items-center gap-1">
            <Wrench className="w-3 h-3" />
            {toolLabel}
          </span>
          <span className="opacity-40">·</span>
          <span className="inline-flex items-center gap-1">
            <BookOpen className="w-3 h-3" />
            {SKILLS_COUNT_PREFIX} {props.skillsCount}
          </span>
        </StudioButton>
      </div>
    </div>
  )
}

function buildComposerSlotPayload(params: {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly activeSessionId: string | null
  readonly activeTuning: AgentSessionTuningState
  readonly tuningSummary: string | null
  readonly activeOverrideCount: number
  readonly onSendMessage: (text: string) => void
  readonly onStopStreaming: () => void
  readonly onUpdateTuning: (
    sessionId: string | null,
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
  readonly onOpenTuning: () => void
}): ComposerSlotPayload {
  return {
    isReadOnly: params.isReadOnly,
    isSubmitting: params.isSubmitting,
    isStreaming: params.isStreaming,
    isCancelling: params.isCancelling,
    onSendMessage: params.onSendMessage,
    onStopStreaming: params.onStopStreaming,
    reasoningEffort: params.activeTuning.reasoningEffort,
    onChangeReasoningEffort: (nextEffort) =>
      params.onUpdateTuning(params.activeSessionId, (current) => ({
        ...current,
        reasoningEffort: nextEffort,
      })),
    inboxMode: params.activeTuning.inboxMode,
    onChangeInboxMode: (nextMode) =>
      params.onUpdateTuning(params.activeSessionId, (current) => ({
        ...current,
        inboxMode: nextMode,
      })),
    tuningSummary: params.tuningSummary,
    activeOverrideCount: params.activeOverrideCount,
    onOpenTuning: params.onOpenTuning,
  }
}

/**
 * Full-screen Agent-first conversational workspace preserving real-time WS streaming,
 * cross-channel approval countdowns with editable args, session tuning drawer,
 * online-validated model routing, and `chat.composer` SlotHost.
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
  const [isTuningOpen, setIsTuningOpen] = useState(false)
  const [tuningFocusSection, setTuningFocusSection] =
    useState<AgentTuningDrawerFocusSection>(TUNING_FOCUS_MODEL)
  const [isHistoryOpen, setIsHistoryOpen] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
  )
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const { activeSessionId, liveApprovals, liveEvents, streamingDrafts, handleSelectSession } =
    useWorkspaceSessionStreams(initialSessionId, onSessionChange)
  const { getTuning, updateTuning, resetTuning, migrateDraftTuning } = useSessionTuningMap()

  useBuiltinComposerSlotRegistration()

  const workspaceQueries = useWorkspaceQueries(rpcClient, activeSessionId)
  const earlierPagination = useEarlierThreadPagination(
    rpcClient,
    activeSessionId,
    workspaceQueries.persistedEvents,
    workspaceQueries.threadPrevCursor,
  )
  const { titlesBySessionId, recordSessionTitle } = useSessionTitles(
    activeSessionId,
    earlierPagination.mergedPersistedEvents,
  )

  const availableToolNames = useMemo(
    () => new Set(workspaceQueries.tools.map((tool) => tool.name)),
    [workspaceQueries.tools],
  )
  const activeTuning = getTuning(activeSessionId)
  const activeOverrideCount = countActiveTuningOverrides(activeTuning, availableToolNames)
  const tuningSummary = formatTuningSummaryLabel(activeTuning, availableToolNames)
  const enabledToolsCount = useMemo(
    () => countEnabledTools(workspaceQueries.tools, activeTuning.disabledTools),
    [activeTuning.disabledTools, workspaceQueries.tools],
  )

  const effectiveModelId = useMemo(
    () =>
      resolveEffectiveChatModelId({
        selectedModelId,
        sessionModelId: workspaceQueries.activeSession?.modelId,
        defaultModel: workspaceQueries.defaultModel,
        models: workspaceQueries.models,
      }),
    [
      selectedModelId,
      workspaceQueries.activeSession?.modelId,
      workspaceQueries.defaultModel,
      workspaceQueries.models,
    ],
  )

  const switchToSession = useCallback(
    (nextSessionId: string | null) => {
      setSelectedModelId('')
      handleSelectSession(nextSessionId)
    },
    [handleSelectSession],
  )

  const shouldIncludeModelId =
    effectiveModelId.length > 0 &&
    (workspaceQueries.models.length > 0 ||
      selectedModelId.length > 0 ||
      workspaceQueries.defaultModel.length > 0)

  const {
    sendMutation,
    approvalMutation,
    cancelMutation,
    setDefaultModelMutation,
    archiveSessionMutation,
    forkSessionMutation,
  } = useWorkspaceMutations({
    rpcClient,
    activeSessionId,
    effectiveModelId,
    shouldIncludeModelId,
    activeTuning,
    availableToolNames,
    onSelectSession: switchToSession,
    onRecordSessionTitle: recordSessionTitle,
    onMigrateDraftTuning: migrateDraftTuning,
  })

  const activeStreamingTurnId = useMemo(
    () =>
      findActiveStreamingTurnId(
        earlierPagination.mergedPersistedEvents,
        liveEvents,
        streamingDrafts,
      ),
    [earlierPagination.mergedPersistedEvents, liveEvents, streamingDrafts],
  )

  const mergedApprovals = useMemo(
    () => mergeApprovalsById(liveApprovals, workspaceQueries.queriedApprovals),
    [liveApprovals, workspaceQueries.queriedApprovals],
  )
  const pendingApprovalVariables = approvalMutation.isPending
    ? approvalMutation.variables
    : undefined

  const handleNewSession = useCallback(() => switchToSession(null), [switchToSession])

  const handleOpenTuning = useCallback((section: AgentTuningDrawerFocusSection) => {
    setTuningFocusSection(section)
    setIsTuningOpen(true)
  }, [])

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
    sendMutation.mutate(text)
  }

  const handleStopStreaming = (): void => {
    if (activeStreamingTurnId !== null) {
      cancelMutation.mutate({ turnId: activeStreamingTurnId })
      return
    }
    if (activeSessionId !== null) {
      cancelMutation.mutate({ sessionId: activeSessionId })
    }
  }

  const handleResolveApproval = (
    approvalId: string,
    decision: ApprovalDecision,
    options?: ApprovalResolveOptions,
  ): void => {
    approvalMutation.mutate({
      approvalId,
      decision,
      ...(options?.reason !== undefined ? { reason: options.reason } : {}),
      ...(options?.editedArgs !== undefined ? { editedArgs: options.editedArgs } : {}),
    })
  }

  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }
  const composerPayload = buildComposerSlotPayload({
    isReadOnly,
    isSubmitting: sendMutation.isPending,
    isStreaming: activeStreamingTurnId !== null,
    isCancelling: cancelMutation.isPending,
    activeSessionId,
    activeTuning,
    tuningSummary,
    activeOverrideCount,
    onSendMessage: handleSendMessage,
    onStopStreaming: handleStopStreaming,
    onUpdateTuning: updateTuning,
    onOpenTuning: () => handleOpenTuning(TUNING_FOCUS_MODEL),
  })

  return (
    <div data-testid={WORKSPACE_PAGE_TEST_ID} className="h-full flex overflow-hidden">
      <AgentSessionRail
        isOpen={isHistoryOpen}
        sessions={workspaceQueries.sessions}
        activeSessionId={activeSessionId}
        isDbOffline={workspaceQueries.isDbOffline}
        isReadOnly={isReadOnly}
        titlesBySessionId={titlesBySessionId}
        onSelectSession={switchToSession}
        onNewSession={handleNewSession}
        onClose={() => setIsHistoryOpen(false)}
        onArchiveSession={(sessionId) => archiveSessionMutation.mutate(sessionId)}
        onForkSession={(sessionId) => forkSessionMutation.mutate({ sessionId })}
      />

      <div className="flex-1 flex flex-col min-h-0 min-w-0">
        <WorkspaceFloatingBar
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          isHistoryOpen={isHistoryOpen}
          onOpenHistory={() => setIsHistoryOpen(true)}
          onNewSession={handleNewSession}
          models={workspaceQueries.models}
          effectiveModelId={effectiveModelId}
          onSelectModelId={setSelectedModelId}
          enabledToolsCount={enabledToolsCount}
          totalToolsCount={workspaceQueries.tools.length}
          skillsCount={workspaceQueries.skills.length}
          activeOverrideCount={activeOverrideCount}
          isModelsLoaded={workspaceQueries.isModelsLoaded}
          onSetupAction={handleSetupAction}
          onOpenTuning={handleOpenTuning}
        />

        <AgentApprovalPanel
          approvals={mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={pendingApprovalVariables?.approvalId ?? null}
          pendingDecision={pendingApprovalVariables?.decision ?? null}
          resolveErrorMessage={extractErrorMessage(approvalMutation.error)}
          onResolve={handleResolveApproval}
        />

        <div className="flex-1 overflow-y-auto studio-scroll-stable px-4 sm:px-6 py-4">
          <AgentMessageTimeline
            persistedEvents={earlierPagination.mergedPersistedEvents}
            liveEvents={liveEvents}
            streamingDrafts={streamingDrafts}
            isReadOnly={isReadOnly}
            isSubmitting={sendMutation.isPending}
            hasEarlierMessages={earlierPagination.hasEarlierMessages}
            isLoadingEarlier={earlierPagination.isLoadingEarlier}
            onLoadEarlier={earlierPagination.handleLoadEarlier}
            onSendPrompt={handleSendMessage}
            onRetryPrompt={handleSendMessage}
            onForkFromSeq={
              activeSessionId !== null
                ? (seq) => forkSessionMutation.mutate({ sessionId: activeSessionId, upToSeq: seq })
                : undefined
            }
          />
        </div>

        <SlotHost<ComposerSlotPayload>
          targetSlot={CHAT_COMPOSER_SLOT}
          kind={SlotKind.CHAIN}
          context={composerContext}
          payload={composerPayload}
        />
      </div>

      <AgentTuningDrawer
        isOpen={isTuningOpen}
        onClose={() => setIsTuningOpen(false)}
        focusSection={tuningFocusSection}
        isReadOnly={isReadOnly}
        models={workspaceQueries.models}
        effectiveModelId={effectiveModelId}
        configuredDefaultModel={workspaceQueries.defaultModel}
        isSettingDefaultModel={setDefaultModelMutation.isPending}
        onSelectModelId={setSelectedModelId}
        onSetDefaultModel={(modelId) => setDefaultModelMutation.mutate(modelId)}
        tuning={activeTuning}
        onUpdateTuning={(updater) => updateTuning(activeSessionId, updater)}
        onResetTuning={() => resetTuning(activeSessionId)}
        tools={workspaceQueries.tools}
        skills={workspaceQueries.skills}
        tokenUsage={workspaceQueries.activeSession?.tokenUsage}
      />
    </div>
  )
}
