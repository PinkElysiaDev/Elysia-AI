import type { ControlPlaneLlmModelItem } from '@elysia-ai/webui/contracts'
import { History, PanelLeftOpen, Plus, SlidersHorizontal } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentApprovalPanel } from '../components/agent/AgentApprovalPanel.tsx'
import {
  AgentComposerDock,
  type AgentComposerDockProps,
  type AgentComposerSlashHandlers,
} from '../components/agent/AgentComposerDock.tsx'
import { AgentMessageTimeline } from '../components/agent/AgentMessageTimeline.tsx'
import {
  AgentSessionRail,
  ArchivedSessionBanner,
  DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
} from '../components/agent/AgentSessionRail.tsx'
import { AgentSessionSettingsDrawer } from '../components/agent/AgentSessionSettingsDrawer.tsx'
import {
  ARCHIVED_SESSION_STATUS,
  buildModelSelectOption,
  buildTuningComposerCallbacks,
  type TuningComposerCallbacks,
} from '../components/agent/agent-session-tuning.ts'
import {
  PLAN_STATUS_PENDING,
  PLAN_STATUS_STREAMING,
  type SessionPlanItem,
} from '../components/agent/plan-projection.ts'
import {
  type AgentConversationController,
  useAgentConversationController,
  useAgentDrawerControls,
} from '../components/agent/useAgentConversationController.ts'
import {
  StudioBadge,
  StudioButton,
  StudioSelect,
  type StudioSelectOptionItem,
} from '../components/ui/index.ts'
import { type ControlPlaneRpcClient, defaultRpcClient } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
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

const DEFAULT_LLM_HUB_TAB = 'llm'
const WORKSPACE_PAGE_TEST_ID = 'agent-workspace-page'
const EXPAND_SIDEBAR_TEST_ID = 'agent-expand-sidebar-btn'
const INLINE_SETUP_CTA_TEST_ID = 'agent-inline-setup-cta'
const SESSION_SETTINGS_BTN_TEST_ID = 'agent-session-settings-btn'

const HISTORY_LABEL = '会话历史'
const NEW_SESSION_LABEL = '新对话'
const SETTINGS_BUTTON_PREFIX = '会话配置 · 工具 '
const SETUP_LLM_LABEL = '连接大模型'
const EXPAND_SIDEBAR_ARIA_LABEL = '展开控制台侧边栏'
const EXPAND_SIDEBAR_LABEL = '展开侧边栏'
const MODEL_SELECT_ARIA_LABEL = '选择对话模型'
const DEFAULT_MODEL_FALLBACK_LABEL = '默认模型'

const FLOATING_BAR_CLASS =
  'relative z-10 px-4 pt-2.5 pb-1 flex items-center justify-between gap-2 shrink-0 text-xs'

let isBuiltinComposerSlotRegistered = false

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

type ComposerSlotPayload = Omit<AgentComposerDockProps, 'isCompact' | 'defaultPageContextChip'>

function BuiltinWorkspaceComposer(props: SlotRenderProps<ComposerSlotPayload>): JSX.Element {
  return <AgentComposerDock {...props.payload} />
}

function ensureBuiltinComposerSlotRegistered(): void {
  if (isBuiltinComposerSlotRegistered) return
  defaultSlotRegistry.register<ComposerSlotPayload>({
    pluginId: CHAT_COMPOSER_PLUGIN_ID,
    slotId: CHAT_COMPOSER_SLOT_ID,
    assetHash: CHAT_COMPOSER_ASSET_HASH,
    targetSlot: CHAT_COMPOSER_SLOT,
    kind: SlotKind.CHAIN,
    scope: SlotScope.SESSION,
    priority: CHAT_COMPOSER_SLOT_PRIORITY,
    component: BuiltinWorkspaceComposer,
  })
  isBuiltinComposerSlotRegistered = true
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
      props.models.map((model) =>
        buildModelSelectOption(model, `${model.displayName} (${model.providerId})`, false),
      ),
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
  readonly activeOverrideCount: number
  readonly isModelsLoaded: boolean
  readonly onSetupAction: () => void
  readonly onOpenSettings: () => void
}): JSX.Element {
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
          data-testid={SESSION_SETTINGS_BTN_TEST_ID}
          onClick={props.onOpenSettings}
        >
          <span>{`${SETTINGS_BUTTON_PREFIX}${String(props.enabledToolsCount)}`}</span>
          {props.activeOverrideCount > 0 && (
            <StudioBadge tone="accent">{props.activeOverrideCount}</StudioBadge>
          )}
        </StudioButton>
      </div>
    </div>
  )
}

function buildComposerSlotPayload(params: {
  readonly controller: AgentConversationController
  readonly isReadOnly: boolean
  readonly tuningCallbacks: TuningComposerCallbacks
  readonly onOpenSettings: () => void
  readonly slashHandlers: AgentComposerSlashHandlers
}): ComposerSlotPayload {
  const { controller } = params
  return {
    sessionKey: controller.activeSessionId ?? undefined,
    isReadOnly: params.isReadOnly,
    isSubmitting: controller.isSubmitting,
    isStreaming: controller.isStreaming,
    isCancelling: controller.isCancelling,
    onSendMessage: controller.submitMessage,
    onSendSubmission: controller.submitMessage,
    onStopStreaming: controller.stopStreaming,
    models: controller.models,
    effectiveModelId: controller.effectiveModelId,
    onSelectModelId: controller.selectModelId,
    reasoningEffort: controller.activeTuning.reasoningEffort,
    inboxMode: controller.activeTuning.inboxMode,
    approvalMode: controller.activeTuning.approvalMode,
    executionMode: controller.activeTuning.executionMode,
    ...params.tuningCallbacks,
    onOpenSettings: params.onOpenSettings,
    mentionSources: controller.mentionSources,
    slashHandlers: params.slashHandlers,
  }
}

function useWorkspacePlanSync(params: {
  readonly activeSessionId: string | null
  readonly isReadOnly: boolean
  readonly isSessionArchived: boolean
  readonly isSubmitting: boolean
  readonly sessionPlans: readonly SessionPlanItem[]
  readonly sessionPlansById: ReadonlyMap<string, SessionPlanItem>
  readonly onExecutePlan: (planId: string) => void
}): (planId: string) => void {
  const {
    activeSessionId,
    isReadOnly,
    isSessionArchived,
    isSubmitting,
    sessionPlans,
    sessionPlansById,
    onExecutePlan,
  } = params
  const openPlanSelection = useStudioStore((state) => state.openPlanSelection)
  const closePlanSelection = useStudioStore((state) => state.closePlanSelection)
  const setActiveChatPlanSnapshot = useStudioStore((state) => state.setActiveChatPlanSnapshot)
  const dismissedPlanIdsRef = useRef<Set<string>>(new Set())
  const seenPlanIdsBySessionRef = useRef<Map<string, Set<string>>>(new Map())

  const handleDismissPlan = useCallback((planId: string) => {
    dismissedPlanIdsRef.current.add(planId)
  }, [])

  // Clear peer plan selection whenever the active session switches or resets.
  useEffect(() => {
    const currentSelection = useStudioStore.getState().activePlanSelection
    if (currentSelection && currentSelection.sessionId !== activeSessionId) {
      closePlanSelection()
    }
  }, [activeSessionId, closePlanSelection])

  // Publish active `/chat` plan snapshot to Zustand so `App.tsx` renders `<PlanDetailPane />`
  // inside `StudioShell`'s peer right `<CompanionTrack>`.
  useEffect(() => {
    if (activeSessionId === null) {
      setActiveChatPlanSnapshot(null)
      return
    }
    setActiveChatPlanSnapshot({
      sessionId: activeSessionId,
      plansById: sessionPlansById,
      isReadOnly: isReadOnly || isSessionArchived,
      isSubmitting,
      onExecutePlan,
      onDismissPlan: handleDismissPlan,
    })
  }, [
    activeSessionId,
    handleDismissPlan,
    isReadOnly,
    isSessionArchived,
    isSubmitting,
    onExecutePlan,
    sessionPlansById,
    setActiveChatPlanSnapshot,
  ])

  useEffect(() => {
    return () => {
      setActiveChatPlanSnapshot(null)
      closePlanSelection()
    }
  }, [closePlanSelection, setActiveChatPlanSnapshot])

  // Auto-open newly arriving streaming or live pending `exit_plan_mode` plans in the peer pane.
  useEffect(() => {
    if (activeSessionId === null || isSessionArchived) return
    let seenForSession = seenPlanIdsBySessionRef.current.get(activeSessionId)
    if (!seenForSession) {
      seenForSession = new Set<string>()
      seenPlanIdsBySessionRef.current.set(activeSessionId, seenForSession)
      // Pre-seed already persisted historical plans so switching threads doesn't pop open old plans.
      for (const plan of sessionPlans) {
        if (plan.status !== PLAN_STATUS_STREAMING && !plan.isLiveEvent) {
          seenForSession.add(plan.planId)
        }
      }
    }
    for (const plan of sessionPlans) {
      if (seenForSession.has(plan.planId) || dismissedPlanIdsRef.current.has(plan.planId)) {
        continue
      }
      if (
        plan.status === PLAN_STATUS_STREAMING ||
        (plan.status === PLAN_STATUS_PENDING && plan.isLiveEvent)
      ) {
        seenForSession.add(plan.planId)
        openPlanSelection(activeSessionId, plan.planId)
      }
    }
  }, [activeSessionId, isSessionArchived, openPlanSelection, sessionPlans])

  return useCallback(
    (planId: string) => {
      if (activeSessionId === null) return
      dismissedPlanIdsRef.current.delete(planId)
      openPlanSelection(activeSessionId, planId)
    },
    [activeSessionId, openPlanSelection],
  )
}

/**
 * Full-screen Agent-first conversational workspace preserving real-time WS streaming,
 * cross-channel approval countdowns with editable args, unified session settings & tools
 * drawer, peer plan detail pane sync, online-validated model routing, and `chat.composer` SlotHost.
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

  const [isHistoryOpen, setIsHistoryOpen] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
  )
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const prevInitialSessionIdRef = useRef<string | undefined>(initialSessionId)

  // Register the built-in composer slot once without tearing it down on transient remounts.
  ensureBuiltinComposerSlotRegistered()

  const handleSessionChange = useCallback(
    (nextSessionId: string | null) => {
      onSessionChange?.(nextSessionId ?? undefined)
    },
    [onSessionChange],
  )

  const controller = useAgentConversationController({
    rpcClient,
    initialSessionId: initialSessionId ?? null,
    onExternalSessionIdChange: handleSessionChange,
  })
  const drawers = useAgentDrawerControls(controller.createSlashHandlers)

  const activeSessionId = controller.activeSessionId
  const isSessionArchived = controller.activeSession?.status === ARCHIVED_SESSION_STATUS

  // Only sync when `initialSessionId` itself changes due to external navigation so archiving
  // the active session never snaps back to a stale URL prop before router state updates.
  useEffect(() => {
    if (prevInitialSessionIdRef.current === initialSessionId) return
    prevInitialSessionIdRef.current = initialSessionId
    if (initialSessionId !== undefined && initialSessionId !== activeSessionId) {
      controller.selectSession(initialSessionId)
    }
  }, [activeSessionId, controller.selectSession, initialSessionId])

  const handleOpenPlan = useWorkspacePlanSync({
    activeSessionId,
    isReadOnly,
    isSessionArchived,
    isSubmitting: controller.isSubmitting,
    sessionPlans: controller.sessionPlans,
    sessionPlansById: controller.sessionPlansById,
    onExecutePlan: controller.executePlan,
  })

  const tuningCallbacks = useMemo(
    () => buildTuningComposerCallbacks(controller.updateTuning),
    [controller.updateTuning],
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

  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }

  const composerPayload = buildComposerSlotPayload({
    controller,
    isReadOnly,
    tuningCallbacks,
    onOpenSettings: drawers.openSettings,
    slashHandlers: drawers.slashHandlers,
  })

  return (
    <div data-testid={WORKSPACE_PAGE_TEST_ID} className="h-full flex overflow-hidden">
      <AgentSessionRail
        isOpen={isHistoryOpen}
        sessions={controller.sessions}
        archivedSessions={controller.archivedSessions}
        activeSessionId={activeSessionId}
        isDbOffline={controller.isDbOffline}
        isReadOnly={isReadOnly}
        titlesBySessionId={controller.titlesBySessionId}
        onSelectSession={controller.selectSession}
        onNewSession={controller.startNewSession}
        onClose={() => setIsHistoryOpen(false)}
        onArchiveSession={controller.archiveSession}
        onUnarchiveSession={controller.unarchiveSession}
        onDeleteSession={controller.deleteSession}
        onForkSession={(sessionId) => controller.forkSession(sessionId)}
      />

      <div className="flex-1 flex flex-col min-h-0 min-w-0">
        <WorkspaceFloatingBar
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          isHistoryOpen={isHistoryOpen}
          onOpenHistory={() => setIsHistoryOpen(true)}
          onNewSession={controller.startNewSession}
          models={controller.models}
          effectiveModelId={controller.effectiveModelId}
          onSelectModelId={controller.selectModelId}
          enabledToolsCount={controller.enabledToolsCount}
          activeOverrideCount={controller.activeOverrideCount}
          isModelsLoaded={controller.isModelsLoaded}
          onSetupAction={handleSetupAction}
          onOpenSettings={drawers.openSettings}
        />

        <AgentApprovalPanel
          approvals={controller.mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={controller.pendingApprovalId}
          pendingDecision={controller.pendingApprovalDecision}
          resolveErrorMessage={controller.approvalResolveError}
          onResolve={controller.resolveApproval}
        />

        {isSessionArchived && (
          <ArchivedSessionBanner
            sessionId={activeSessionId}
            isReadOnly={isReadOnly}
            onUnarchiveSession={controller.unarchiveSession}
          />
        )}

        <div className="flex-1 overflow-y-auto studio-scroll-stable px-4 sm:px-6 py-4">
          <AgentMessageTimeline
            persistedEvents={controller.persistedEvents}
            liveEvents={controller.liveEvents}
            streamingDrafts={controller.streamingDrafts}
            plansById={controller.sessionPlansById}
            isReadOnly={isReadOnly || isSessionArchived}
            isSubmitting={controller.isSubmitting}
            hasEarlierMessages={controller.hasEarlierMessages}
            isLoadingEarlier={controller.isLoadingEarlier}
            onLoadEarlier={controller.loadEarlier}
            onSendPrompt={controller.submitMessage}
            onRetryPrompt={controller.submitMessage}
            onOpenPlan={handleOpenPlan}
            onExecutePlan={controller.executePlan}
            onForkFromSeq={
              activeSessionId !== null
                ? (seq) => controller.forkSession(activeSessionId, seq)
                : undefined
            }
          />
        </div>

        {!isSessionArchived && (
          <SlotHost<ComposerSlotPayload>
            targetSlot={CHAT_COMPOSER_SLOT}
            kind={SlotKind.CHAIN}
            context={composerContext}
            payload={composerPayload}
          />
        )}
      </div>

      <AgentSessionSettingsDrawer
        isOpen={drawers.isSettingsOpen}
        onClose={drawers.closeSettings}
        isReadOnly={isReadOnly}
        tuning={controller.activeTuning}
        onUpdateTuning={controller.updateTuning}
        onResetTuning={controller.resetTuning}
        tools={controller.tools}
        skills={controller.skills}
        tokenUsage={controller.activeSession?.tokenUsage}
        defaultSystemPromptPlaceholder={controller.defaultSystemPromptPlaceholder}
      />
    </div>
  )
}
