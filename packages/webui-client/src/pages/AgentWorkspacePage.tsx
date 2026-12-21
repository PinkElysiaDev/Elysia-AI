import type {
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, History, PanelLeftOpen, Plus, Wrench } from 'lucide-react'
import { type JSX, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AgentApprovalPanel,
  type ApprovalDecision,
  mergeApprovalsById,
} from '../components/agent/AgentApprovalPanel.tsx'
import { AgentComposerDock } from '../components/agent/AgentComposerDock.tsx'
import {
  AgentMessageTimeline,
  collectSettledTurnIds,
  extractFirstUserMessageSnippet,
  truncateSessionSnippet,
} from '../components/agent/AgentMessageTimeline.tsx'
import {
  AgentSessionRail,
  DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
} from '../components/agent/AgentSessionRail.tsx'
import { StudioButton, StudioSelect, useStudioToast } from '../components/ui/index.ts'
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
const EMPTY_THREAD_QUERY_SESSION_ID = 'none'
const DEFAULT_LLM_HUB_TAB = 'llm'
const PENDING_APPROVAL_STATUS = 'pending' as const
const ESCAPE_KEY = 'Escape'

const HISTORY_LABEL = '会话历史'
const NEW_SESSION_LABEL = '新对话'
const SETUP_LLM_LABEL = '连接大模型'
const EXPAND_SIDEBAR_ARIA_LABEL = '展开控制台侧边栏'
const EXPAND_SIDEBAR_LABEL = '展开侧边栏'
const MODEL_SELECT_ARIA_LABEL = '选择对话模型'
const DEFAULT_MODEL_FALLBACK_LABEL = '默认模型'
const CAPABILITIES_POPOVER_LABEL = '可用工具与技能'
const AVAILABLE_TOOLS_TITLE = '可用工具'
const EMPTY_TOOLS_MESSAGE = '暂无可用工具'
const LOADED_SKILLS_TITLE = '已加载技能'
const EMPTY_SKILLS_MESSAGE = '暂无已加载技能'
const TOOLS_COUNT_PREFIX = '工具'
const SKILLS_COUNT_PREFIX = '技能'
const SEND_MESSAGE_ERROR_FALLBACK = '发送失败，请稍后重试'
const CANCEL_ERROR_FALLBACK = '停止生成失败，请稍后重试'

const CAPABILITY_BADGE_BASE_CLASS =
  'px-2 py-0.5 text-[11px] rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]'
const CAPABILITIES_POPOVER_CLASS =
  'absolute right-4 top-full mt-1.5 z-20 w-[min(520px,calc(100vw-2rem))] studio-glass-elevated rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] p-4'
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
}

type CancelTarget = { readonly turnId: string } | { readonly sessionId: string }

interface WorkspaceMutationParams {
  readonly rpcClient: ControlPlaneRpcClient
  readonly activeSessionId: string | null
  readonly selectedModelId: string
  readonly onSelectSession: (sessionId: string | null) => void
  readonly onRecordSessionTitle: (sessionId: string, text: string) => void
}

function extractErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null
}

function readArrayOrEmpty<T>(candidate: readonly T[] | undefined): readonly T[] {
  return Array.isArray(candidate) ? candidate : []
}

function useDismissablePopover(
  isOpen: boolean,
  onClose: () => void,
  containerRef: RefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && containerRef.current?.contains(target)) return
      onClose()
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === ESCAPE_KEY) onClose()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [containerRef, isOpen, onClose])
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

  const rawDefaultModel = llmModelsQuery.data?.defaultModel
  const hasDefaultModel = typeof rawDefaultModel === 'string'

  return {
    sessions: sessionsQuery.data?.items ?? [],
    isDbOffline: isServiceUnavailableError(sessionsQuery.error),
    queriedApprovals: approvalsQuery.data?.items ?? [],
    persistedEvents: threadQuery.data?.events ?? [],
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
    mutationFn: (text: string) =>
      params.rpcClient.call('agent/submitMessage', {
        ...(params.activeSessionId !== null ? { sessionId: params.activeSessionId } : {}),
        text,
        ...(params.selectedModelId.length > 0 ? { modelId: params.selectedModelId } : {}),
      }),
    onSuccess: (result, text) => {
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
    mutationFn: (payload: { readonly approvalId: string; readonly decision: ApprovalDecision }) =>
      params.rpcClient.call('approvals/resolve', payload),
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

  return { sendMutation, approvalMutation, cancelMutation }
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
    />
  )
}

function CapabilityBadgeGroup(props: {
  readonly title: string
  readonly emptyMessage: string
  readonly capabilities: readonly { readonly name: string; readonly description: string }[]
  readonly isMonospace?: boolean
}): JSX.Element {
  return (
    <div className="space-y-1.5">
      <div className="font-semibold text-[11px] text-[var(--studio-ink-secondary)]">
        {props.title} ({props.capabilities.length})
      </div>
      {props.capabilities.length === 0 ? (
        <div className="text-[11px] text-[var(--studio-ink-muted)]">{props.emptyMessage}</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {props.capabilities.map((capability) => (
            <span
              key={capability.name}
              title={capability.description}
              className={`${CAPABILITY_BADGE_BASE_CLASS} ${props.isMonospace ? 'studio-mono' : ''}`}
            >
              {capability.name}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function CapabilitiesPopover(props: {
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element {
  return (
    <section aria-label={CAPABILITIES_POPOVER_LABEL} className={CAPABILITIES_POPOVER_CLASS}>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        <CapabilityBadgeGroup
          title={AVAILABLE_TOOLS_TITLE}
          emptyMessage={EMPTY_TOOLS_MESSAGE}
          capabilities={props.tools}
          isMonospace
        />
        <CapabilityBadgeGroup
          title={LOADED_SKILLS_TITLE}
          emptyMessage={EMPTY_SKILLS_MESSAGE}
          capabilities={props.skills}
        />
      </div>
    </section>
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
      <StudioSelect
        aria-label={MODEL_SELECT_ARIA_LABEL}
        size="sm"
        isMono
        value={props.effectiveModelId}
        onChange={(event) => props.onSelectModelId(event.target.value)}
        wrapperClassName="w-auto max-w-64"
      >
        {props.models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.displayName} ({model.providerId})
          </option>
        ))}
      </StudioSelect>
    )
  }
  if (props.isModelsLoaded) {
    return (
      <StudioButton
        variant="secondary"
        size="sm"
        data-testid="agent-inline-setup-cta"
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
  readonly defaultModel: string
  readonly selectedModelId: string
  readonly onSelectModelId: (modelId: string) => void
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly isModelsLoaded: boolean
  readonly onSetupAction: () => void
}): JSX.Element {
  const [isCapabilitiesOpen, setIsCapabilitiesOpen] = useState(false)
  const popoverContainerRef = useRef<HTMLDivElement | null>(null)
  const closeCapabilities = useCallback(() => setIsCapabilitiesOpen(false), [])
  useDismissablePopover(isCapabilitiesOpen, closeCapabilities, popoverContainerRef)
  const effectiveModelId = props.selectedModelId || props.defaultModel || props.models[0]?.id || ''

  return (
    <div ref={popoverContainerRef} className={FLOATING_BAR_CLASS}>
      <div className="flex items-center gap-1.5 min-w-0">
        {props.isSidebarCollapsed && props.onToggleSidebar && (
          <StudioButton
            variant="ghost"
            size="sm"
            icon={PanelLeftOpen}
            aria-label={EXPAND_SIDEBAR_ARIA_LABEL}
            data-testid="agent-expand-sidebar-btn"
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

      <div className="flex items-center gap-2 shrink-0">
        <ModelSelectorControl
          models={props.models}
          effectiveModelId={effectiveModelId}
          isModelsLoaded={props.isModelsLoaded}
          onSelectModelId={props.onSelectModelId}
          onSetupAction={props.onSetupAction}
        />
        <StudioButton
          variant={isCapabilitiesOpen ? 'secondary' : 'ghost'}
          size="sm"
          aria-expanded={isCapabilitiesOpen}
          onClick={() => setIsCapabilitiesOpen((isOpen) => !isOpen)}
        >
          <span className="inline-flex items-center gap-1">
            <Wrench className="w-3 h-3" />
            {TOOLS_COUNT_PREFIX} {props.tools.length}
          </span>
          <span className="opacity-40">·</span>
          <span className="inline-flex items-center gap-1">
            <BookOpen className="w-3 h-3" />
            {SKILLS_COUNT_PREFIX} {props.skills.length}
          </span>
        </StudioButton>
      </div>

      {isCapabilitiesOpen && <CapabilitiesPopover tools={props.tools} skills={props.skills} />}
    </div>
  )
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
  const [isHistoryOpen, setIsHistoryOpen] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
  )
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const { activeSessionId, liveApprovals, liveEvents, streamingDrafts, handleSelectSession } =
    useWorkspaceSessionStreams(initialSessionId, onSessionChange)

  useBuiltinComposerSlotRegistration()

  const workspaceQueries = useWorkspaceQueries(rpcClient, activeSessionId)
  const { titlesBySessionId, recordSessionTitle } = useSessionTitles(
    activeSessionId,
    workspaceQueries.persistedEvents,
  )
  const { sendMutation, approvalMutation, cancelMutation } = useWorkspaceMutations({
    rpcClient,
    activeSessionId,
    selectedModelId,
    onSelectSession: handleSelectSession,
    onRecordSessionTitle: recordSessionTitle,
  })

  const activeStreamingTurnId = useMemo(() => {
    const settledTurns = collectSettledTurnIds(workspaceQueries.persistedEvents, liveEvents)
    const activeDraft = streamingDrafts.find(
      (draft) => !draft.isComplete && !settledTurns.has(draft.turnId),
    )
    return activeDraft?.turnId ?? null
  }, [liveEvents, streamingDrafts, workspaceQueries.persistedEvents])

  const mergedApprovals = useMemo(
    () => mergeApprovalsById(liveApprovals, workspaceQueries.queriedApprovals),
    [liveApprovals, workspaceQueries.queriedApprovals],
  )
  const pendingApprovalVariables = approvalMutation.isPending
    ? approvalMutation.variables
    : undefined

  const handleNewSession = useCallback(() => handleSelectSession(null), [handleSelectSession])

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

  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }

  return (
    <div data-testid="agent-workspace-page" className="h-full flex overflow-hidden">
      <AgentSessionRail
        isOpen={isHistoryOpen}
        sessions={workspaceQueries.sessions}
        activeSessionId={activeSessionId}
        isDbOffline={workspaceQueries.isDbOffline}
        titlesBySessionId={titlesBySessionId}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onClose={() => setIsHistoryOpen(false)}
      />

      <div className="flex-1 flex flex-col min-h-0 min-w-0">
        <WorkspaceFloatingBar
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          isHistoryOpen={isHistoryOpen}
          onOpenHistory={() => setIsHistoryOpen(true)}
          onNewSession={handleNewSession}
          models={workspaceQueries.models}
          defaultModel={workspaceQueries.defaultModel}
          selectedModelId={selectedModelId}
          onSelectModelId={setSelectedModelId}
          tools={workspaceQueries.tools}
          skills={workspaceQueries.skills}
          isModelsLoaded={workspaceQueries.isModelsLoaded}
          onSetupAction={handleSetupAction}
        />

        <AgentApprovalPanel
          approvals={mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={pendingApprovalVariables?.approvalId ?? null}
          pendingDecision={pendingApprovalVariables?.decision ?? null}
          resolveErrorMessage={extractErrorMessage(approvalMutation.error)}
          onResolve={(approvalId, decision) => approvalMutation.mutate({ approvalId, decision })}
        />

        <div className="flex-1 overflow-y-auto studio-scroll-stable px-4 sm:px-6 py-4">
          <AgentMessageTimeline
            persistedEvents={workspaceQueries.persistedEvents}
            liveEvents={liveEvents}
            streamingDrafts={streamingDrafts}
            isReadOnly={isReadOnly}
            isSubmitting={sendMutation.isPending}
            onSendPrompt={handleSendMessage}
          />
        </div>

        <SlotHost<ComposerSlotPayload>
          targetSlot={CHAT_COMPOSER_SLOT}
          kind={SlotKind.CHAIN}
          context={composerContext}
          payload={{
            isReadOnly,
            isSubmitting: sendMutation.isPending,
            isStreaming: activeStreamingTurnId !== null,
            isCancelling: cancelMutation.isPending,
            onSendMessage: handleSendMessage,
            onStopStreaming: handleStopStreaming,
          }}
        />
      </div>
    </div>
  )
}
