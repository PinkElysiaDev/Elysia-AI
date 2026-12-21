import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, History, PanelLeftOpen, Plus, Sparkles, Wrench } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react'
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
import {
  StudioButton,
  StudioCollapse,
  StudioSelect,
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
const EMPTY_THREAD_QUERY_SESSION_ID = 'none'
const DEFAULT_LLM_HUB_TAB = 'llm'
const SEND_MESSAGE_ERROR_FALLBACK = '发送失败，请稍后重试'
const CANCEL_ERROR_FALLBACK = '停止生成失败，请稍后重试'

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

interface WorkspaceHookParams {
  readonly rpcClient: ControlPlaneRpcClient
  readonly activeSessionId: string | null
  readonly selectedModelId: string
  readonly onSelectSession: (sessionId: string | null) => void
  readonly onRecordSessionTitle: (sessionId: string, text: string) => void
}

function extractErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null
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
              className={`px-2 py-0.5 text-[11px] rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] ${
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
  readonly isOpen: boolean
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element {
  return (
    <StudioCollapse isOpen={props.isOpen}>
      <div className="px-4 sm:px-6 py-3 studio-hairline-t bg-[var(--studio-surface-subtle)]">
        <div className="max-w-3xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <CapabilityBadgeGroup
            title="可用工具"
            emptyMessage="暂无可用工具"
            items={props.tools}
            isMonospace
          />
          <CapabilityBadgeGroup
            title="已加载技能"
            emptyMessage="暂无已加载技能"
            items={props.skills}
          />
        </div>
      </div>
    </StudioCollapse>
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
        aria-label="选择对话模型"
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
        尚未连接大模型 · 一键配置
      </StudioButton>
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
    <header className="studio-glass studio-hairline-b shrink-0">
      <div className="px-3.5 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {props.isSidebarCollapsed && props.onToggleSidebar && (
            <StudioButton
              variant="secondary"
              size="sm"
              icon={PanelLeftOpen}
              aria-label="展开控制台侧边栏"
              data-testid="agent-expand-sidebar-btn"
              onClick={props.onToggleSidebar}
            >
              展开侧边栏
            </StudioButton>
          )}
          <StudioButton
            variant={props.isHistoryOpen ? 'secondary' : 'ghost'}
            size="sm"
            icon={History}
            aria-pressed={props.isHistoryOpen}
            onClick={props.onToggleHistory}
          >
            会话历史
          </StudioButton>
          {!props.isHistoryOpen && (
            <StudioButton variant="ghost" size="sm" icon={Plus} onClick={props.onNewSession}>
              新对话
            </StudioButton>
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

          <StudioButton
            variant={isCapabilitiesOpen ? 'secondary' : 'ghost'}
            size="sm"
            aria-expanded={isCapabilitiesOpen}
            onClick={() => setIsCapabilitiesOpen((isOpen) => !isOpen)}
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
          </StudioButton>
        </div>
      </div>

      <CapabilitiesDrawer isOpen={isCapabilitiesOpen} tools={props.tools} skills={props.skills} />
    </header>
  )
}

function useWorkspaceMutations(params: WorkspaceHookParams) {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()
  const resolveApprovalLocally = useStudioStore((state) => state.resolveApprovalItem)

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
    onError: (error: unknown) => {
      pushToast({
        tone: 'error',
        message: extractErrorMessage(error) ?? SEND_MESSAGE_ERROR_FALLBACK,
      })
    },
  })

  const approvalMutation = useMutation({
    mutationFn: (payload: { readonly approvalId: string; readonly decision: ApprovalDecision }) =>
      params.rpcClient.call('approvals/resolve', payload),
    onSuccess: (_result, variables) => {
      resolveApprovalLocally(variables.approvalId)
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
    onError: (error: unknown) => {
      pushToast({
        tone: 'error',
        message: extractErrorMessage(error) ?? CANCEL_ERROR_FALLBACK,
      })
    },
  })

  return { sendMutation, approvalMutation, cancelMutation }
}

function useWorkspaceQueries(params: WorkspaceHookParams) {
  const sessionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSessions,
    queryFn: ({ signal }) =>
      params.rpcClient.call('agent/listSessions', { limit: SESSIONS_FETCH_LIMIT }, signal),
    retry: false,
  })
  const approvalsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.approvals,
    queryFn: ({ signal }) => params.rpcClient.call('approvals/list', { status: 'pending' }, signal),
    retry: false,
  })
  const threadQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentThread(
      params.activeSessionId ?? EMPTY_THREAD_QUERY_SESSION_ID,
    ),
    queryFn: ({ signal }) =>
      params.rpcClient.call('agent/getThread', { sessionId: params.activeSessionId ?? '' }, signal),
    enabled: params.activeSessionId !== null,
    retry: false,
  })
  const llmModelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.llmModels,
    queryFn: ({ signal }) => params.rpcClient.call('llm/listModels', {}, signal),
    retry: false,
  })
  const toolsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentTools,
    queryFn: ({ signal }) => params.rpcClient.call('agent/listTools', {}, signal),
    retry: false,
  })
  const skillsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentSkills,
    queryFn: ({ signal }) => params.rpcClient.call('agent/listSkills', {}, signal),
    retry: false,
  })
  const mutations = useWorkspaceMutations(params)

  const rawDefaultModel = llmModelsQuery.data?.defaultModel
  const hasDefaultModel = typeof rawDefaultModel === 'string'

  return {
    sessions: sessionsQuery.data?.items ?? [],
    isDbOffline: isServiceUnavailableError(sessionsQuery.error),
    queriedApprovals: approvalsQuery.data?.items ?? [],
    persistedEvents: threadQuery.data?.events ?? [],
    models: Array.isArray(llmModelsQuery.data?.items) ? llmModelsQuery.data.items : [],
    defaultModel: hasDefaultModel ? rawDefaultModel : '',
    isModelsLoaded: llmModelsQuery.isSuccess && hasDefaultModel,
    tools: Array.isArray(toolsQuery.data?.items) ? toolsQuery.data.items : [],
    skills: Array.isArray(skillsQuery.data?.items) ? skillsQuery.data.items : [],
    ...mutations,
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
  const [titlesBySessionId, setTitlesBySessionId] = useState<Readonly<Record<string, string>>>({})
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const { activeSessionId, liveApprovals, liveEvents, streamingDrafts, handleSelectSession } =
    useWorkspaceSessionStreams(initialSessionId, onSessionChange)

  const recordSessionTitle = useCallback((sessionId: string, text: string) => {
    const snippet = truncateSessionSnippet(text)
    if (!snippet) return
    setTitlesBySessionId((prev) => (prev[sessionId] ? prev : { ...prev, [sessionId]: snippet }))
  }, [])

  useBuiltinComposerSlotRegistration()

  const workspace = useWorkspaceQueries({
    rpcClient,
    activeSessionId,
    selectedModelId,
    onSelectSession: handleSelectSession,
    onRecordSessionTitle: recordSessionTitle,
  })

  useEffect(() => {
    if (activeSessionId === null) return
    const snippet = extractFirstUserMessageSnippet(workspace.persistedEvents)
    if (!snippet) return
    setTitlesBySessionId((prev) =>
      prev[activeSessionId] === snippet ? prev : { ...prev, [activeSessionId]: snippet },
    )
  }, [activeSessionId, workspace.persistedEvents])

  const activeStreamingTurnId = useMemo(() => {
    const settledTurns = collectSettledTurnIds(workspace.persistedEvents, liveEvents)
    const activeDraft = streamingDrafts.find(
      (draft) => !draft.isComplete && !settledTurns.has(draft.turnId),
    )
    return activeDraft?.turnId ?? null
  }, [liveEvents, streamingDrafts, workspace.persistedEvents])

  const mergedApprovals = useMemo(
    () => mergeApprovalsById(liveApprovals, workspace.queriedApprovals),
    [liveApprovals, workspace.queriedApprovals],
  )
  const pendingApprovalVars = workspace.approvalMutation.isPending
    ? workspace.approvalMutation.variables
    : undefined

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

  const handleStopStreaming = (): void => {
    if (activeStreamingTurnId !== null) {
      workspace.cancelMutation.mutate({ turnId: activeStreamingTurnId })
      return
    }
    if (activeSessionId !== null) {
      workspace.cancelMutation.mutate({ sessionId: activeSessionId })
    }
  }

  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }

  return (
    <div
      data-testid="agent-workspace-page"
      className="h-full flex bg-[var(--studio-canvas)] overflow-hidden"
    >
      <AgentSessionRail
        isOpen={isHistoryOpen}
        sessions={workspace.sessions}
        activeSessionId={activeSessionId}
        isDbOffline={workspace.isDbOffline}
        titlesBySessionId={titlesBySessionId}
        onSelectSession={handleSelectSession}
        onNewSession={() => handleSelectSession(null)}
      />

      <div className="flex-1 flex flex-col min-h-0 min-w-0">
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

        <AgentApprovalPanel
          approvals={mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={pendingApprovalVars?.approvalId ?? null}
          pendingDecision={pendingApprovalVars?.decision ?? null}
          resolveErrorMessage={extractErrorMessage(workspace.approvalMutation.error)}
          onResolve={(approvalId, decision) =>
            workspace.approvalMutation.mutate({ approvalId, decision })
          }
        />

        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5">
          <AgentMessageTimeline
            persistedEvents={workspace.persistedEvents}
            liveEvents={liveEvents}
            streamingDrafts={streamingDrafts}
            isReadOnly={isReadOnly}
            isSubmitting={workspace.sendMutation.isPending}
            onSendPrompt={handleSendMessage}
          />
        </div>

        <SlotHost<ComposerSlotPayload>
          targetSlot={CHAT_COMPOSER_SLOT}
          kind={SlotKind.CHAIN}
          context={composerContext}
          payload={{
            isReadOnly,
            isSubmitting: workspace.sendMutation.isPending,
            isStreaming: activeStreamingTurnId !== null,
            isCancelling: workspace.cancelMutation.isPending,
            onSendMessage: handleSendMessage,
            onStopStreaming: handleStopStreaming,
          }}
        />
      </div>
    </div>
  )
}
