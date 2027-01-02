import type {
  AgentSubmitMessageInput,
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneApprovalItem,
  ControlPlaneInstalledPluginSummary,
  ControlPlaneLlmModelItem,
  ControlPlaneLogEntry,
} from '@elysia-ai/webui/contracts'
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  type ControlPlaneRpcClient,
  invalidateModelAndAgentConfigQueries,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import {
  type LiveAgentStreamEvent,
  type StreamingAgentDraft,
  useStudioStore,
} from '../../lib/store.ts'
import { SESSION_TITLE_UPDATED_EVENT_TYPE } from '../../lib/ws-client.ts'
import { useStudioToast } from '../ui/index.ts'
import {
  type ApprovalDecision,
  type ApprovalResolveOptions,
  mergeApprovalsById,
} from './AgentApprovalPanel.tsx'
import type {
  AgentComposerMentionSources,
  AgentComposerSlashHandlers,
  AgentComposerSubmission,
  AgentPageContextChip,
} from './AgentComposerDock.tsx'
import {
  collectCommittedAssistantSteps,
  collectSettledTurnIds,
  extractFirstUserMessageSnippet,
  isDraftCommittedByAssistantMessage,
  truncateSessionSnippet,
} from './AgentMessageTimeline.tsx'
import { normalizeOptionalTitle } from './AgentSessionRail.tsx'
import {
  type AgentSessionTuningState,
  ARCHIVED_SESSION_STATUS,
  buildExecutePlanTuningPayload,
  buildSubmitTuningPayload,
  buildTuningComposerCallbacks,
  countActiveTuningOverrides,
  countEnabledTools,
  DEFAULT_EXECUTION_MODE,
  isPlainRecord,
  PLAN_EXECUTION_MODE,
  resolveEffectiveChatModelId,
  unwrapEventPayload,
  useSessionTuningMap,
} from './agent-session-tuning.ts'
import {
  findLatestSessionModeChange,
  PLAN_ALREADY_RESOLVED_ERROR_CODE,
  projectSessionPlans,
  type SessionPlanItem,
} from './plan-projection.ts'

const SESSIONS_FETCH_LIMIT = 30
const ARCHIVED_SESSIONS_QUERY_KEY = [
  ...STUDIO_QUERY_KEYS.agentSessions,
  ARCHIVED_SESSION_STATUS,
] as const
const THREAD_EVENTS_PAGE_LIMIT = 100
const EMPTY_THREAD_QUERY_SESSION_ID = 'none'
const PENDING_APPROVAL_STATUS = 'pending' as const
const MAX_RECENT_ERROR_LOGS = 8
const ERROR_LOG_LEVELS: ReadonlySet<ControlPlaneLogEntry['level']> = new Set([
  'warn',
  'error',
  'fatal',
])
const PLUGIN_SUMMARY_SEPARATOR = ' · '
const PLUGIN_ENTRY_COUNT_SUFFIX = ' 个实例'
const PLUGIN_UNCONFIGURED_LABEL = '未配置实例'
const SEND_MESSAGE_ERROR_FALLBACK = '发送失败，请稍后重试'
const EXECUTE_PLAN_ERROR_FALLBACK = '执行计划失败，请稍后重试'
const CANCEL_ERROR_FALLBACK = '停止生成失败，请稍后重试'
const SET_DEFAULT_ERROR_FALLBACK = '设置全局默认模型失败'
const ARCHIVE_SESSION_ERROR_FALLBACK = '归档会话失败'
const UNARCHIVE_SESSION_ERROR_FALLBACK = '恢复会话失败'
const DELETE_SESSION_ERROR_FALLBACK = '删除会话失败'
const FORK_SESSION_ERROR_FALLBACK = '分叉会话失败'
const LOAD_EARLIER_ERROR_FALLBACK = '加载更早消息失败，请稍后重试'
const SET_DEFAULT_SUCCESS_MESSAGE = '已更新全局默认对话模型'
const ARCHIVE_SESSION_SUCCESS_MESSAGE = '会话已归档'
const UNARCHIVE_SESSION_SUCCESS_MESSAGE = '会话已恢复'
const DELETE_SESSION_SUCCESS_MESSAGE = '会话已永久删除'
const FORK_SESSION_SUCCESS_MESSAGE = '已创建分叉会话'

const EMPTY_LIST: readonly never[] = []

type CancelTarget = { readonly turnId: string } | { readonly sessionId: string }

interface EarlierThreadPagesState {
  readonly sessionId: string
  readonly events: readonly ControlPlaneAgentEventItem[]
  readonly prevCursor: string | null
}

/** Options controlling {@link useAgentConversationController}. */
export interface UseAgentConversationControllerOptions {
  /** Strongly typed RPC client for sessions, threads, messages, approvals, and config metadata. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Externally controlled active session ID (pass `null` for a fresh draft thread). */
  readonly externalSessionId?: string | null
  /** Callback invoked when switching sessions in controlled mode. */
  readonly onExternalSessionIdChange?: (sessionId: string | null) => void
  /** Initial session ID used when operating in uncontrolled mode. */
  readonly initialSessionId?: string | null
  /** Optional contextual chip describing the left-hand page for `@当前页面` mentions. */
  readonly currentPageChip?: AgentPageContextChip | null
}

/** Snapshot and actions returned by {@link useAgentConversationController}. */
export interface AgentConversationController {
  readonly activeSessionId: string | null
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly archivedSessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSession: ControlPlaneAgentSessionSummary | null
  readonly isDbOffline: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly sessionPlans: readonly SessionPlanItem[]
  readonly sessionPlansById: ReadonlyMap<string, SessionPlanItem>
  readonly hasEarlierMessages: boolean
  readonly isLoadingEarlier: boolean
  readonly mergedApprovals: readonly ControlPlaneApprovalItem[]
  readonly sessionApprovals: readonly ControlPlaneApprovalItem[]
  readonly pendingApprovalId: string | null
  readonly pendingApprovalDecision: ApprovalDecision | null
  readonly approvalResolveError: string | null
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly configuredDefaultModel: string
  readonly isModelsLoaded: boolean
  readonly defaultSystemPromptPlaceholder: string | undefined
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly enabledToolsCount: number
  readonly activeTuning: AgentSessionTuningState
  readonly activeOverrideCount: number
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly isSettingDefaultModel: boolean
  readonly mentionSources: AgentComposerMentionSources
  readonly selectModelId: (modelId: string) => void
  readonly selectSession: (sessionId: string | null) => void
  readonly startNewSession: () => void
  readonly loadEarlier: () => void
  readonly submitMessage: (input: string | AgentComposerSubmission) => void
  readonly executePlan: (planId: string) => void
  readonly stopStreaming: () => void
  readonly resolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    options?: ApprovalResolveOptions,
  ) => void
  readonly setDefaultModel: (modelId: string) => void
  readonly archiveSession: (sessionId: string) => void
  readonly unarchiveSession: (sessionId: string) => void
  readonly deleteSession: (sessionId: string) => void
  readonly forkSession: (sessionId: string, upToSeq?: number) => void
  readonly updateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
  readonly resetTuning: () => void
  readonly createSlashHandlers: (callbacks: {
    readonly onOpenSettings: () => void
  }) => AgentComposerSlashHandlers
}

function extractErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null
}

function readArrayOrEmpty<T>(candidate: readonly T[] | undefined): readonly T[] {
  return Array.isArray(candidate) ? candidate : EMPTY_LIST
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
  if (!cursor) return null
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

function extractConfiguredSystemPrompt(maskedConfig: unknown): string | undefined {
  if (!isPlainRecord(maskedConfig) || !isPlainRecord(maskedConfig.webui)) return undefined
  const assistant = maskedConfig.webui.assistant
  if (!isPlainRecord(assistant) || typeof assistant.systemPrompt !== 'string') return undefined
  const trimmedPrompt = assistant.systemPrompt.trim()
  return trimmedPrompt.length > 0 ? trimmedPrompt : undefined
}

function summarizePluginMention(plugin: ControlPlaneInstalledPluginSummary): string {
  const entrySummary =
    plugin.entries.length > 0
      ? `${String(plugin.entries.length)}${PLUGIN_ENTRY_COUNT_SUFFIX}`
      : PLUGIN_UNCONFIGURED_LABEL
  const description = plugin.description.trim()
  return description.length > 0
    ? `${entrySummary}${PLUGIN_SUMMARY_SEPARATOR}${description}`
    : entrySummary
}

function isPlanAlreadyResolvedError(error: unknown): boolean {
  return isPlainRecord(error) && error.code === PLAN_ALREADY_RESOLVED_ERROR_CODE
}

function updateOptimisticPlanIdSet(
  previous: ReadonlySet<string>,
  planId: string,
  shouldInclude: boolean,
): ReadonlySet<string> {
  if (previous.has(planId) === shouldInclude) return previous
  const next = new Set(previous)
  if (shouldInclude) next.add(planId)
  else next.delete(planId)
  return next
}

function clearRemovedSessionSelection(
  removedSessionId: string,
  activeSessionId: string | null,
  onSelectSession: (sessionId: string | null) => void,
): void {
  const store = useStudioStore.getState()
  if (store.activePlanSelection?.sessionId === removedSessionId) {
    store.closePlanSelection()
  }
  if (activeSessionId === removedSessionId) {
    onSelectSession(null)
  }
}

function formatRecentErrorLogs(logs: readonly ControlPlaneLogEntry[]): readonly string[] {
  const filtered = logs.filter((entry) => ERROR_LOG_LEVELS.has(entry.level))
  if (filtered.length === 0) return EMPTY_LIST
  const recent = filtered.slice(-MAX_RECENT_ERROR_LOGS)
  return recent.map((entry) => `[${entry.level.toUpperCase()}] ${entry.scope}: ${entry.message}`)
}

function normalizeSubmission(input: string | AgentComposerSubmission): AgentComposerSubmission {
  return typeof input === 'string' ? { text: input } : input
}

function invalidateSessionAndThreadQueries(queryClient: QueryClient, sessionId: string): void {
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentThread(sessionId) })
}

function findActiveSessionSummary(
  activeSessionId: string | null,
  threadSession: ControlPlaneAgentSessionSummary | undefined,
  sessions: readonly ControlPlaneAgentSessionSummary[],
  archivedSessions: readonly ControlPlaneAgentSessionSummary[],
): ControlPlaneAgentSessionSummary | null {
  if (threadSession !== undefined) return threadSession
  if (activeSessionId === null) return null
  return (
    sessions.find((session) => session.id === activeSessionId) ??
    archivedSessions.find((session) => session.id === activeSessionId) ??
    null
  )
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
    mutationFn: (pageRequest: { readonly sessionId: string; readonly beforeSeq: number }) =>
      rpcClient.call('agent/getThread', {
        sessionId: pageRequest.sessionId,
        beforeSeq: pageRequest.beforeSeq,
        limit: THREAD_EVENTS_PAGE_LIMIT,
      }),
    onSuccess: (page, pageRequest) => {
      if (activeSessionIdRef.current !== pageRequest.sessionId) return
      setEarlierState((previous) => {
        const previousEvents = previous?.sessionId === pageRequest.sessionId ? previous.events : []
        return {
          sessionId: pageRequest.sessionId,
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

interface UseSessionTitlesParams {
  readonly activeSessionId: string | null
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly archivedSessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSession: ControlPlaneAgentSessionSummary | null
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
}

function extractLatestLiveSessionTitle(events: readonly LiveAgentStreamEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== SESSION_TITLE_UPDATED_EVENT_TYPE || !event.payload) continue
    const unwrapped = unwrapEventPayload(event.payload)
    const normalizedTitle = normalizeOptionalTitle(
      typeof unwrapped.title === 'string' ? unwrapped.title : null,
    )
    if (normalizedTitle !== null) return normalizedTitle
  }
  return null
}

function selectLiveSessionTitles(
  liveAgentEventsBySession: Readonly<Record<string, readonly LiveAgentStreamEvent[]>>,
): Readonly<Record<string, string>> {
  const titles: Record<string, string> = {}
  for (const [sessionId, events] of Object.entries(liveAgentEventsBySession)) {
    const latestTitle = extractLatestLiveSessionTitle(events)
    if (latestTitle !== null) {
      titles[sessionId] = latestTitle
    }
  }
  return titles
}

function assignPersistedSessionTitle(
  target: Record<string, string>,
  session: ControlPlaneAgentSessionSummary,
): void {
  const persistedTitle = normalizeOptionalTitle(session.title)
  if (persistedTitle !== null) {
    target[session.id] = persistedTitle
  }
}

function assignPersistedSessionTitles(
  target: Record<string, string>,
  sessions: readonly ControlPlaneAgentSessionSummary[],
): void {
  for (const session of sessions) {
    assignPersistedSessionTitle(target, session)
  }
}

function useSessionTitles(params: UseSessionTitlesParams) {
  const { activeSessionId, sessions, archivedSessions, activeSession, persistedEvents } = params
  const [localSeedTitles, setLocalSeedTitles] = useState<Readonly<Record<string, string>>>({})
  const liveTitlesBySessionId = useStudioStore(
    useShallow((state) => selectLiveSessionTitles(state.liveAgentEventsBySession)),
  )

  const recordSessionTitle = useCallback((sessionId: string, text: string) => {
    const snippet = truncateSessionSnippet(text)
    if (!snippet) return
    setLocalSeedTitles((previousTitles) =>
      previousTitles[sessionId] ? previousTitles : { ...previousTitles, [sessionId]: snippet },
    )
  }, [])

  const activeFallbackSnippet = useMemo(
    () => (activeSessionId !== null ? extractFirstUserMessageSnippet(persistedEvents) : null),
    [activeSessionId, persistedEvents],
  )

  const titlesBySessionId = useMemo<Readonly<Record<string, string>>>(() => {
    const resolvedTitles: Record<string, string> = { ...localSeedTitles }

    if (activeSessionId !== null && activeFallbackSnippet !== null) {
      resolvedTitles[activeSessionId] = activeFallbackSnippet
    }

    assignPersistedSessionTitles(resolvedTitles, archivedSessions)
    assignPersistedSessionTitles(resolvedTitles, sessions)
    if (activeSession !== null) {
      assignPersistedSessionTitle(resolvedTitles, activeSession)
    }

    for (const [sessionId, liveTitle] of Object.entries(liveTitlesBySessionId)) {
      resolvedTitles[sessionId] = liveTitle
    }

    return resolvedTitles
  }, [
    activeFallbackSnippet,
    activeSession,
    activeSessionId,
    archivedSessions,
    liveTitlesBySessionId,
    localSeedTitles,
    sessions,
  ])

  return { titlesBySessionId, recordSessionTitle }
}

function useConversationQueries(rpcClient: ControlPlaneRpcClient, activeSessionId: string | null) {
  const sessionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSessions,
    queryFn: ({ signal }) =>
      rpcClient.call('agent/listSessions', { limit: SESSIONS_FETCH_LIMIT }, signal),
    retry: false,
  })
  const archivedSessionsQuery = useQuery({
    queryKey: ARCHIVED_SESSIONS_QUERY_KEY,
    queryFn: ({ signal }) =>
      rpcClient.call(
        'agent/listSessions',
        { status: ARCHIVED_SESSION_STATUS, limit: SESSIONS_FETCH_LIMIT },
        signal,
      ),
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
  const configMaskedQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.configMasked,
    queryFn: ({ signal }) => rpcClient.call('config/getMasked', {}, signal),
    retry: false,
  })
  const pluginsCatalogQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsCatalog,
    queryFn: ({ signal }) => rpcClient.call('plugins/catalog', {}, signal),
    retry: false,
  })

  const rawDefaultModel = llmModelsQuery.data?.defaultModel
  const hasDefaultModel = typeof rawDefaultModel === 'string'
  const effectiveDefaultModel = hasDefaultModel ? rawDefaultModel : ''
  const configuredDefaultModel =
    llmModelsQuery.data?.configuredDefaultModel ?? effectiveDefaultModel

  const sessions = readArrayOrEmpty(sessionsQuery.data?.items).filter(
    (session) => session.status !== ARCHIVED_SESSION_STATUS,
  )
  const archivedSessions = readArrayOrEmpty(archivedSessionsQuery.data?.items).filter(
    (session) => session.status === ARCHIVED_SESSION_STATUS,
  )
  const activeSession = findActiveSessionSummary(
    activeSessionId,
    threadQuery.data?.session,
    sessions,
    archivedSessions,
  )

  return {
    sessions,
    archivedSessions,
    activeSession,
    isDbOffline: isServiceUnavailableError(sessionsQuery.error),
    queriedApprovals: readArrayOrEmpty(approvalsQuery.data?.items),
    persistedEvents: readArrayOrEmpty(threadQuery.data?.events),
    threadPrevCursor: threadQuery.data?.prevCursor ?? null,
    models: readArrayOrEmpty(llmModelsQuery.data?.items),
    defaultModel: effectiveDefaultModel,
    configuredDefaultModel,
    isModelsLoaded: llmModelsQuery.isSuccess && hasDefaultModel,
    tools: readArrayOrEmpty(toolsQuery.data?.items),
    skills: readArrayOrEmpty(skillsQuery.data?.items),
    defaultSystemPromptPlaceholder: extractConfiguredSystemPrompt(configMaskedQuery.data?.data),
    catalogPlugins: readArrayOrEmpty(pluginsCatalogQuery.data?.items),
  }
}

interface ConversationMutationParams {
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

function buildSubmitMessagePayload(
  params: Pick<
    ConversationMutationParams,
    | 'activeSessionId'
    | 'effectiveModelId'
    | 'shouldIncludeModelId'
    | 'activeTuning'
    | 'availableToolNames'
  >,
  submission: AgentComposerSubmission,
): AgentSubmitMessageInput {
  const tuningPayload = buildSubmitTuningPayload(params.activeTuning, params.availableToolNames)
  const { executionMode: tuningExecutionMode, ...restTuningPayload } = tuningPayload
  const effectiveExecutionMode = submission.executionModeOverride ?? tuningExecutionMode
  const hasAttachments = (submission.attachments?.length ?? 0) > 0
  const hasContextBlocks = (submission.contextBlocks?.length ?? 0) > 0
  return {
    ...(params.activeSessionId !== null ? { sessionId: params.activeSessionId } : {}),
    text: submission.text,
    ...(params.shouldIncludeModelId ? { modelId: params.effectiveModelId } : {}),
    ...restTuningPayload,
    ...(effectiveExecutionMode === PLAN_EXECUTION_MODE
      ? { executionMode: PLAN_EXECUTION_MODE }
      : {}),
    ...(hasAttachments ? { attachments: submission.attachments } : {}),
    ...(hasContextBlocks ? { contextBlocks: submission.contextBlocks } : {}),
  } as AgentSubmitMessageInput
}

function useTurnExecutionMutations(
  params: ConversationMutationParams,
  notifyError: (error: unknown, fallbackMessage: string) => void,
) {
  const queryClient = useQueryClient()
  const resolveApprovalLocally = useStudioStore((state) => state.resolveApprovalItem)

  const sendMutation = useMutation({
    mutationFn: (submission: AgentComposerSubmission) =>
      params.rpcClient.call('agent/submitMessage', buildSubmitMessagePayload(params, submission)),
    onSuccess: (submitResult, submission) => {
      if (params.activeSessionId === null) {
        params.onMigrateDraftTuning(submitResult.sessionId)
      }
      const titleSeed = submission.text.trim() || submission.attachments?.[0]?.name || ''
      if (titleSeed.length > 0) {
        params.onRecordSessionTitle(submitResult.sessionId, titleSeed)
      }
      params.onSelectSession(submitResult.sessionId)
      invalidateSessionAndThreadQueries(queryClient, submitResult.sessionId)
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
        const cancelResult = await params.rpcClient.call('agent/cancelTurn', {
          turnId: target.turnId,
        })
        return cancelResult.isCancelled
      }
      const cancelResult = await params.rpcClient.call('agent/cancelSession', {
        sessionId: target.sessionId,
      })
      return cancelResult.isCancelled
    },
    onError: (error: unknown) => notifyError(error, CANCEL_ERROR_FALLBACK),
  })

  return { sendMutation, approvalMutation, cancelMutation }
}

function useSessionLifecycleMutations(
  params: Pick<
    ConversationMutationParams,
    'rpcClient' | 'activeSessionId' | 'effectiveModelId' | 'onSelectSession'
  >,
  notifyError: (error: unknown, fallbackMessage: string) => void,
) {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()

  const setDefaultModelMutation = useMutation({
    mutationFn: (modelId: string) => params.rpcClient.call('llm/setDefaultModel', { modelId }),
    onSuccess: () => {
      pushToast({ tone: 'success', message: SET_DEFAULT_SUCCESS_MESSAGE })
      void invalidateModelAndAgentConfigQueries(queryClient)
    },
    onError: (error: unknown) => notifyError(error, SET_DEFAULT_ERROR_FALLBACK),
  })

  const archiveSessionMutation = useMutation({
    mutationFn: (sessionId: string) => params.rpcClient.call('agent/archiveSession', { sessionId }),
    onSuccess: (_result, archivedSessionId) => {
      clearRemovedSessionSelection(
        archivedSessionId,
        params.activeSessionId,
        params.onSelectSession,
      )
      pushToast({ tone: 'success', message: ARCHIVE_SESSION_SUCCESS_MESSAGE })
      invalidateSessionAndThreadQueries(queryClient, archivedSessionId)
    },
    onError: (error: unknown) => notifyError(error, ARCHIVE_SESSION_ERROR_FALLBACK),
  })

  const unarchiveSessionMutation = useMutation({
    mutationFn: (sessionId: string) =>
      params.rpcClient.call('agent/unarchiveSession', { sessionId }),
    onSuccess: (_result, unarchivedSessionId) => {
      pushToast({ tone: 'success', message: UNARCHIVE_SESSION_SUCCESS_MESSAGE })
      invalidateSessionAndThreadQueries(queryClient, unarchivedSessionId)
      params.onSelectSession(unarchivedSessionId)
    },
    onError: (error: unknown) => notifyError(error, UNARCHIVE_SESSION_ERROR_FALLBACK),
  })

  const deleteSessionMutation = useMutation({
    mutationFn: (sessionId: string) => params.rpcClient.call('agent/deleteSession', { sessionId }),
    onSuccess: (_result, deletedSessionId) => {
      clearRemovedSessionSelection(deletedSessionId, params.activeSessionId, params.onSelectSession)
      queryClient.removeQueries({
        queryKey: STUDIO_QUERY_KEYS.agentThread(deletedSessionId),
      })
      pushToast({ tone: 'success', message: DELETE_SESSION_SUCCESS_MESSAGE })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
    },
    onError: (error: unknown) => notifyError(error, DELETE_SESSION_ERROR_FALLBACK),
  })

  const forkSessionMutation = useMutation({
    mutationFn: (forkRequest: { readonly sessionId: string; readonly upToSeq?: number }) =>
      params.rpcClient.call('agent/forkSession', {
        sessionId: forkRequest.sessionId,
        ...(forkRequest.upToSeq !== undefined ? { upToSeq: forkRequest.upToSeq } : {}),
        ...(params.effectiveModelId.length > 0 ? { modelId: params.effectiveModelId } : {}),
      }),
    onSuccess: (forkResult) => {
      params.onSelectSession(forkResult.session.id)
      pushToast({ tone: 'success', message: FORK_SESSION_SUCCESS_MESSAGE })
      invalidateSessionAndThreadQueries(queryClient, forkResult.session.id)
    },
    onError: (error: unknown) => notifyError(error, FORK_SESSION_ERROR_FALLBACK),
  })

  return {
    setDefaultModelMutation,
    archiveSessionMutation,
    unarchiveSessionMutation,
    deleteSessionMutation,
    forkSessionMutation,
  }
}

function useConversationMutations(params: ConversationMutationParams) {
  const pushToast = useStudioToast()
  const notifyError = useCallback(
    (error: unknown, fallbackMessage: string): void => {
      pushToast({
        tone: 'error',
        message: extractErrorMessage(error) ?? fallbackMessage,
      })
    },
    [pushToast],
  )
  const turnMutations = useTurnExecutionMutations(params, notifyError)
  const lifecycleMutations = useSessionLifecycleMutations(params, notifyError)
  return { ...turnMutations, ...lifecycleMutations }
}

function useActiveSessionLiveSlices(activeSessionId: string | null) {
  const liveApprovals = useStudioStore((state) => state.pendingApprovals)
  const liveLogs = useStudioStore((state) => state.liveLogs)
  const liveEvents = useStudioStore((state) =>
    activeSessionId !== null
      ? (state.liveAgentEventsBySession[activeSessionId] ?? EMPTY_LIST)
      : EMPTY_LIST,
  )
  const streamingDrafts = useStudioStore((state) =>
    activeSessionId !== null
      ? (state.streamingDraftsBySession[activeSessionId] ?? EMPTY_LIST)
      : EMPTY_LIST,
  )
  return { liveApprovals, liveLogs, liveEvents, streamingDrafts }
}

function useComposerMentionSources(params: {
  readonly currentPageChip: AgentPageContextChip | null
  readonly catalogPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly liveLogs: readonly ControlPlaneLogEntry[]
}): AgentComposerMentionSources {
  const mentionPlugins = useMemo(
    () =>
      params.catalogPlugins.map((plugin) => ({
        id: plugin.packageName,
        label: plugin.manifest.displayName || plugin.packageName,
        summary: summarizePluginMention(plugin),
      })),
    [params.catalogPlugins],
  )
  const recentErrorLogs = useMemo(() => formatRecentErrorLogs(params.liveLogs), [params.liveLogs])
  return useMemo<AgentComposerMentionSources>(
    () => ({
      currentPage: params.currentPageChip,
      plugins: mentionPlugins,
      tools: params.tools,
      skills: params.skills,
      recentErrorLogs,
    }),
    [params.currentPageChip, mentionPlugins, params.skills, params.tools, recentErrorLogs],
  )
}

function useSessionPlanExecution(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly activeSessionId: string | null
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly activeTuning: AgentSessionTuningState
  readonly availableToolNames: ReadonlySet<string>
  readonly effectiveModelId: string
  readonly shouldIncludeModelId: boolean
  readonly updateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
}) {
  const {
    rpcClient,
    activeSessionId,
    persistedEvents,
    liveEvents,
    streamingDrafts,
    activeTuning,
    availableToolNames,
    effectiveModelId,
    shouldIncludeModelId,
    updateTuning,
  } = params
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()
  const [optimisticExecutedPlanIds, setOptimisticExecutedPlanIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const executingPlanIdsRef = useRef<Set<string>>(new Set())
  const lastSyncedModeSeqRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    if (activeSessionId === null) return
    const latestModeChange = findLatestSessionModeChange(persistedEvents, liveEvents)
    if (!latestModeChange) return
    const lastSyncedSeq = lastSyncedModeSeqRef.current.get(activeSessionId) ?? 0
    if (latestModeChange.seq <= lastSyncedSeq) return
    lastSyncedModeSeqRef.current.set(activeSessionId, latestModeChange.seq)
    updateTuning((current) =>
      current.executionMode === latestModeChange.executionMode
        ? current
        : { ...current, executionMode: latestModeChange.executionMode },
    )
  }, [activeSessionId, liveEvents, persistedEvents, updateTuning])

  const projectedPlans = useMemo(
    () =>
      projectSessionPlans({
        persistedEvents,
        liveEvents,
        streamingDrafts,
        optimisticExecutedPlanIds,
      }),
    [liveEvents, optimisticExecutedPlanIds, persistedEvents, streamingDrafts],
  )

  const executePlan = useCallback(
    (planId: string) => {
      if (activeSessionId === null || executingPlanIdsRef.current.has(planId)) return
      executingPlanIdsRef.current.add(planId)
      setOptimisticExecutedPlanIds((previous) => updateOptimisticPlanIdSet(previous, planId, true))
      updateTuning((current) =>
        current.executionMode === DEFAULT_EXECUTION_MODE
          ? current
          : { ...current, executionMode: DEFAULT_EXECUTION_MODE },
      )
      const planTuning = buildExecutePlanTuningPayload(activeTuning, availableToolNames)
      void rpcClient
        .call('agent/executePlan', {
          sessionId: activeSessionId,
          planId,
          ...(shouldIncludeModelId ? { modelId: effectiveModelId } : {}),
          ...planTuning,
        })
        .then(() => {
          invalidateSessionAndThreadQueries(queryClient, activeSessionId)
        })
        .catch((error: unknown) => {
          if (isPlanAlreadyResolvedError(error)) {
            void queryClient.invalidateQueries({
              queryKey: STUDIO_QUERY_KEYS.agentThread(activeSessionId),
            })
            return
          }
          executingPlanIdsRef.current.delete(planId)
          setOptimisticExecutedPlanIds((previous) =>
            updateOptimisticPlanIdSet(previous, planId, false),
          )
          pushToast({
            tone: 'error',
            message: extractErrorMessage(error) ?? EXECUTE_PLAN_ERROR_FALLBACK,
          })
        })
    },
    [
      activeSessionId,
      activeTuning,
      availableToolNames,
      effectiveModelId,
      pushToast,
      queryClient,
      rpcClient,
      shouldIncludeModelId,
      updateTuning,
    ],
  )

  return { projectedPlans, executePlan }
}

function useConversationActionCallbacks(params: {
  readonly activeSessionId: string | null
  readonly activeStreamingTurnId: string | null
  readonly mutations: ReturnType<typeof useConversationMutations>
  readonly startNewSession: () => void
  readonly updateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
}) {
  const { activeSessionId, activeStreamingTurnId, mutations, startNewSession, updateTuning } =
    params

  const submitMessage = useCallback(
    (input: string | AgentComposerSubmission) => {
      mutations.sendMutation.mutate(normalizeSubmission(input))
    },
    [mutations.sendMutation],
  )
  const stopStreaming = useCallback(() => {
    if (activeStreamingTurnId !== null) {
      mutations.cancelMutation.mutate({ turnId: activeStreamingTurnId })
      return
    }
    if (activeSessionId !== null) {
      mutations.cancelMutation.mutate({ sessionId: activeSessionId })
    }
  }, [activeSessionId, activeStreamingTurnId, mutations.cancelMutation])
  const resolveApproval = useCallback(
    (approvalId: string, decision: ApprovalDecision, resolveOptions?: ApprovalResolveOptions) => {
      mutations.approvalMutation.mutate({
        approvalId,
        decision,
        ...(resolveOptions?.reason !== undefined ? { reason: resolveOptions.reason } : {}),
        ...(resolveOptions?.editedArgs !== undefined
          ? { editedArgs: resolveOptions.editedArgs }
          : {}),
      })
    },
    [mutations.approvalMutation],
  )
  const forkSession = useCallback(
    (sessionId: string, upToSeq?: number) => {
      mutations.forkSessionMutation.mutate({
        sessionId,
        ...(upToSeq !== undefined ? { upToSeq } : {}),
      })
    },
    [mutations.forkSessionMutation],
  )
  const setDefaultModel = useCallback(
    (modelId: string) => mutations.setDefaultModelMutation.mutate(modelId),
    [mutations.setDefaultModelMutation],
  )
  const archiveSession = useCallback(
    (sessionId: string) => mutations.archiveSessionMutation.mutate(sessionId),
    [mutations.archiveSessionMutation],
  )
  const unarchiveSession = useCallback(
    (sessionId: string) => mutations.unarchiveSessionMutation.mutate(sessionId),
    [mutations.unarchiveSessionMutation],
  )
  const deleteSession = useCallback(
    (sessionId: string) => mutations.deleteSessionMutation.mutate(sessionId),
    [mutations.deleteSessionMutation],
  )
  const createSlashHandlers = useCallback(
    (callbacks: { readonly onOpenSettings: () => void }): AgentComposerSlashHandlers => {
      const { onTogglePlanMode, onChangeApprovalMode } = buildTuningComposerCallbacks(updateTuning)
      return {
        onNewSession: startNewSession,
        ...(activeSessionId !== null ? { onForkSession: () => forkSession(activeSessionId) } : {}),
        onOpenSettings: callbacks.onOpenSettings,
        onTogglePlanMode,
        onChangeApprovalMode,
      }
    },
    [activeSessionId, forkSession, startNewSession, updateTuning],
  )

  return {
    submitMessage,
    stopStreaming,
    resolveApproval,
    forkSession,
    setDefaultModel,
    archiveSession,
    unarchiveSession,
    deleteSession,
    createSlashHandlers,
  }
}

/**
 * Shared stateful controller powering both {@link AgentWorkspacePage} and the docked
 * companion pane so main and branch conversations can run concurrently with independent
 * active session IDs while sharing live WS streams, tuning storage, and query caches.
 *
 * @param options - RPC client, optional controlled session ID callbacks, and page context chip.
 * @returns Reactive conversation state and mutation handlers.
 */
export function useAgentConversationController(
  options: UseAgentConversationControllerOptions,
): AgentConversationController {
  const {
    rpcClient,
    externalSessionId,
    onExternalSessionIdChange,
    initialSessionId = null,
    currentPageChip = null,
  } = options

  const isControlled = externalSessionId !== undefined
  const [internalSessionId, setInternalSessionId] = useState<string | null>(initialSessionId)
  const [selectedModelId, setSelectedModelId] = useState('')
  const activeSessionId = isControlled ? externalSessionId : internalSessionId
  const previousSessionIdRef = useRef<string | null>(activeSessionId)

  useEffect(() => {
    if (previousSessionIdRef.current !== activeSessionId) {
      previousSessionIdRef.current = activeSessionId
      setSelectedModelId('')
    }
  }, [activeSessionId])

  const { liveApprovals, liveLogs, liveEvents, streamingDrafts } =
    useActiveSessionLiveSlices(activeSessionId)

  const {
    getTuning,
    updateTuning: updateTuningByKey,
    resetTuning: resetTuningByKey,
    migrateDraftTuning,
  } = useSessionTuningMap()
  const queries = useConversationQueries(rpcClient, activeSessionId)
  const earlierPagination = useEarlierThreadPagination(
    rpcClient,
    activeSessionId,
    queries.persistedEvents,
    queries.threadPrevCursor,
  )
  const { titlesBySessionId, recordSessionTitle } = useSessionTitles({
    activeSessionId,
    sessions: queries.sessions,
    archivedSessions: queries.archivedSessions,
    activeSession: queries.activeSession,
    persistedEvents: earlierPagination.mergedPersistedEvents,
  })

  const selectSession = useCallback(
    (nextSessionId: string | null) => {
      setSelectedModelId('')
      if (!isControlled) setInternalSessionId(nextSessionId)
      onExternalSessionIdChange?.(nextSessionId)
    },
    [isControlled, onExternalSessionIdChange],
  )
  const startNewSession = useCallback(() => selectSession(null), [selectSession])

  const availableToolNames = useMemo(
    () => new Set(queries.tools.map((tool) => tool.name)),
    [queries.tools],
  )
  const activeTuning = getTuning(activeSessionId)
  const activeOverrideCount = countActiveTuningOverrides(activeTuning, availableToolNames)
  const enabledToolsCount = useMemo(
    () => countEnabledTools(queries.tools, activeTuning.disabledTools),
    [activeTuning.disabledTools, queries.tools],
  )

  const effectiveModelId = useMemo(
    () =>
      resolveEffectiveChatModelId({
        selectedModelId,
        sessionModelId: queries.activeSession?.modelId,
        defaultModel: queries.defaultModel,
        models: queries.models,
      }),
    [selectedModelId, queries.activeSession?.modelId, queries.defaultModel, queries.models],
  )
  const shouldIncludeModelId =
    effectiveModelId.length > 0 &&
    (queries.models.length > 0 || selectedModelId.length > 0 || queries.defaultModel.length > 0)

  const mutations = useConversationMutations({
    rpcClient,
    activeSessionId,
    effectiveModelId,
    shouldIncludeModelId,
    activeTuning,
    availableToolNames,
    onSelectSession: selectSession,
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
    () => mergeApprovalsById(liveApprovals, queries.queriedApprovals),
    [liveApprovals, queries.queriedApprovals],
  )
  const sessionApprovals = useMemo(
    () =>
      activeSessionId !== null
        ? mergedApprovals.filter((approval) => approval.sessionId === activeSessionId)
        : mergedApprovals,
    [activeSessionId, mergedApprovals],
  )

  const mentionSources = useComposerMentionSources({
    currentPageChip,
    catalogPlugins: queries.catalogPlugins,
    tools: queries.tools,
    skills: queries.skills,
    liveLogs,
  })

  const updateTuning = useCallback(
    (updater: (current: AgentSessionTuningState) => AgentSessionTuningState) =>
      updateTuningByKey(activeSessionId, updater),
    [activeSessionId, updateTuningByKey],
  )
  const resetTuning = useCallback(
    () => resetTuningByKey(activeSessionId),
    [activeSessionId, resetTuningByKey],
  )

  const { projectedPlans, executePlan } = useSessionPlanExecution({
    rpcClient,
    activeSessionId,
    persistedEvents: earlierPagination.mergedPersistedEvents,
    liveEvents,
    streamingDrafts,
    activeTuning,
    availableToolNames,
    effectiveModelId,
    shouldIncludeModelId,
    updateTuning,
  })

  const actionCallbacks = useConversationActionCallbacks({
    activeSessionId,
    activeStreamingTurnId,
    mutations,
    startNewSession,
    updateTuning,
  })

  const pendingApprovalVariables = mutations.approvalMutation.isPending
    ? mutations.approvalMutation.variables
    : undefined

  return {
    activeSessionId,
    sessions: queries.sessions,
    archivedSessions: queries.archivedSessions,
    activeSession: queries.activeSession,
    isDbOffline: queries.isDbOffline,
    titlesBySessionId,
    persistedEvents: earlierPagination.mergedPersistedEvents,
    liveEvents,
    streamingDrafts,
    sessionPlans: projectedPlans.plans,
    sessionPlansById: projectedPlans.plansById,
    hasEarlierMessages: earlierPagination.hasEarlierMessages,
    isLoadingEarlier: earlierPagination.isLoadingEarlier,
    mergedApprovals,
    sessionApprovals,
    pendingApprovalId: pendingApprovalVariables?.approvalId ?? null,
    pendingApprovalDecision: pendingApprovalVariables?.decision ?? null,
    approvalResolveError: extractErrorMessage(mutations.approvalMutation.error),
    models: queries.models,
    effectiveModelId,
    configuredDefaultModel: queries.configuredDefaultModel,
    isModelsLoaded: queries.isModelsLoaded,
    defaultSystemPromptPlaceholder: queries.defaultSystemPromptPlaceholder,
    tools: queries.tools,
    skills: queries.skills,
    enabledToolsCount,
    activeTuning,
    activeOverrideCount,
    isSubmitting: mutations.sendMutation.isPending,
    isStreaming: activeStreamingTurnId !== null,
    isCancelling: mutations.cancelMutation.isPending,
    isSettingDefaultModel: mutations.setDefaultModelMutation.isPending,
    mentionSources,
    selectModelId: setSelectedModelId,
    selectSession,
    startNewSession,
    loadEarlier: earlierPagination.handleLoadEarlier,
    executePlan,
    updateTuning,
    resetTuning,
    ...actionCallbacks,
  }
}

/** Shared unified settings drawer visibility state and slash-command handlers. */
export interface AgentDrawerControls {
  readonly isSettingsOpen: boolean
  readonly openSettings: () => void
  readonly closeSettings: () => void
  readonly slashHandlers: AgentComposerSlashHandlers
}

/**
 * Manage unified session settings drawer visibility together with memoized slash-command handlers
 * shared by {@link AgentWorkspacePage} and {@link AgentCompanionPane}.
 *
 * @param createSlashHandlers - Factory returned by {@link useAgentConversationController}.
 * @returns Settings drawer state, toggle callbacks, and wired slash handlers.
 */
export function useAgentDrawerControls(
  createSlashHandlers: AgentConversationController['createSlashHandlers'],
): AgentDrawerControls {
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const openSettings = useCallback(() => setIsSettingsOpen(true), [])
  const closeSettings = useCallback(() => setIsSettingsOpen(false), [])

  const slashHandlers = useMemo(
    () => createSlashHandlers({ onOpenSettings: openSettings }),
    [createSlashHandlers, openSettings],
  )

  return {
    isSettingsOpen,
    openSettings,
    closeSettings,
    slashHandlers,
  }
}
