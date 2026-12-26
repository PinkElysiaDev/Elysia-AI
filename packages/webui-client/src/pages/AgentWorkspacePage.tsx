import type {
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
} from '@elysia-ai/webui/contracts'
import { BookOpen, History, PanelLeftOpen, Plus, SlidersHorizontal, Wrench } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react'
import { AgentApprovalPanel } from '../components/agent/AgentApprovalPanel.tsx'
import { AgentCapabilitiesDrawer } from '../components/agent/AgentCapabilitiesDrawer.tsx'
import {
  AgentComposerDock,
  type AgentComposerMentionSources,
  type AgentComposerSlashHandlers,
  type AgentComposerSubmission,
} from '../components/agent/AgentComposerDock.tsx'
import { AgentMessageTimeline } from '../components/agent/AgentMessageTimeline.tsx'
import {
  AgentSessionRail,
  DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
} from '../components/agent/AgentSessionRail.tsx'
import { AgentTuningDrawer } from '../components/agent/AgentTuningDrawer.tsx'
import {
  buildModelSelectOption,
  buildTuningComposerCallbacks,
  type ControlPlaneApprovalMode,
  type ControlPlaneExecutionMode,
} from '../components/agent/agent-session-tuning.ts'
import {
  type AgentConversationController,
  useAgentConversationController,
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
const TUNING_OPEN_BTN_TEST_ID = 'agent-tuning-open-btn'
const CAPABILITIES_OPEN_BTN_TEST_ID = 'agent-capabilities-open-btn'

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
const CAPABILITIES_SEPARATOR = '·'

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

interface ComposerSlotPayload {
  readonly sessionKey: string | undefined
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly onSendMessage: (text: string) => void
  readonly onSendSubmission: (submission: AgentComposerSubmission) => void
  readonly onStopStreaming: () => void
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly onSelectModelId: (modelId: string) => void
  readonly reasoningEffort: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort: (next: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode: (next: ControlPlaneInboxMode) => void
  readonly approvalMode: ControlPlaneApprovalMode
  readonly onChangeApprovalMode: (next: ControlPlaneApprovalMode) => void
  readonly executionMode: ControlPlaneExecutionMode
  readonly onChangeExecutionMode: (next: ControlPlaneExecutionMode) => void
  readonly onTogglePlanMode: () => void
  readonly tuningSummary: string | null
  readonly activeOverrideCount: number
  readonly onOpenTuning: () => void
  readonly onOpenCapabilities: () => void
  readonly mentionSources: AgentComposerMentionSources
  readonly slashHandlers: AgentComposerSlashHandlers
}

function BuiltinWorkspaceComposer(props: SlotRenderProps<ComposerSlotPayload>): JSX.Element {
  return (
    <AgentComposerDock
      sessionKey={props.payload.sessionKey}
      isReadOnly={props.payload.isReadOnly}
      isSubmitting={props.payload.isSubmitting}
      isStreaming={props.payload.isStreaming}
      isCancelling={props.payload.isCancelling}
      onSendMessage={props.payload.onSendMessage}
      onSendSubmission={props.payload.onSendSubmission}
      onStopStreaming={props.payload.onStopStreaming}
      models={props.payload.models}
      effectiveModelId={props.payload.effectiveModelId}
      onSelectModelId={props.payload.onSelectModelId}
      reasoningEffort={props.payload.reasoningEffort}
      onChangeReasoningEffort={props.payload.onChangeReasoningEffort}
      inboxMode={props.payload.inboxMode}
      onChangeInboxMode={props.payload.onChangeInboxMode}
      approvalMode={props.payload.approvalMode}
      onChangeApprovalMode={props.payload.onChangeApprovalMode}
      executionMode={props.payload.executionMode}
      onChangeExecutionMode={props.payload.onChangeExecutionMode}
      onTogglePlanMode={props.payload.onTogglePlanMode}
      tuningSummary={props.payload.tuningSummary}
      activeOverrideCount={props.payload.activeOverrideCount}
      onOpenTuning={props.payload.onOpenTuning}
      onOpenCapabilities={props.payload.onOpenCapabilities}
      mentionSources={props.payload.mentionSources}
      slashHandlers={props.payload.slashHandlers}
    />
  )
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
  readonly totalToolsCount: number
  readonly skillsCount: number
  readonly activeOverrideCount: number
  readonly isModelsLoaded: boolean
  readonly onSetupAction: () => void
  readonly onOpenTuning: () => void
  readonly onOpenCapabilities: () => void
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
          onClick={props.onOpenTuning}
        >
          <span>{TUNING_BUTTON_LABEL}</span>
          {props.activeOverrideCount > 0 && (
            <StudioBadge tone="accent">{props.activeOverrideCount}</StudioBadge>
          )}
        </StudioButton>
        <StudioButton
          variant="ghost"
          size="sm"
          data-testid={CAPABILITIES_OPEN_BTN_TEST_ID}
          onClick={props.onOpenCapabilities}
        >
          <span className="inline-flex items-center gap-1">
            <Wrench className="w-3 h-3" />
            {toolLabel}
          </span>
          <span className="opacity-40">{CAPABILITIES_SEPARATOR}</span>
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
  readonly controller: AgentConversationController
  readonly isReadOnly: boolean
  readonly onOpenTuning: () => void
  readonly onOpenCapabilities: () => void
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
    ...buildTuningComposerCallbacks(controller.updateTuning),
    tuningSummary: controller.tuningSummary,
    activeOverrideCount: controller.activeOverrideCount,
    onOpenTuning: params.onOpenTuning,
    onOpenCapabilities: params.onOpenCapabilities,
    mentionSources: controller.mentionSources,
    slashHandlers: params.slashHandlers,
  }
}

function WorkspaceDrawers(props: {
  readonly controller: AgentConversationController
  readonly isReadOnly: boolean
  readonly isTuningOpen: boolean
  readonly isCapabilitiesOpen: boolean
  readonly onCloseTuning: () => void
  readonly onCloseCapabilities: () => void
}): JSX.Element {
  const { controller } = props
  return (
    <>
      <AgentTuningDrawer
        isOpen={props.isTuningOpen}
        onClose={props.onCloseTuning}
        isReadOnly={props.isReadOnly}
        models={controller.models}
        effectiveModelId={controller.effectiveModelId}
        configuredDefaultModel={controller.configuredDefaultModel}
        isSettingDefaultModel={controller.isSettingDefaultModel}
        onSelectModelId={controller.selectModelId}
        onSetDefaultModel={controller.setDefaultModel}
        tuning={controller.activeTuning}
        onUpdateTuning={controller.updateTuning}
        onResetTuning={controller.resetTuning}
        tools={controller.tools}
        tokenUsage={controller.activeSession?.tokenUsage}
        defaultSystemPromptPlaceholder={controller.defaultSystemPromptPlaceholder}
      />

      <AgentCapabilitiesDrawer
        isOpen={props.isCapabilitiesOpen}
        onClose={props.onCloseCapabilities}
        isReadOnly={props.isReadOnly}
        tuning={controller.activeTuning}
        onUpdateTuning={controller.updateTuning}
        tools={controller.tools}
        skills={controller.skills}
      />
    </>
  )
}

/**
 * Full-screen Agent-first conversational workspace preserving real-time WS streaming,
 * cross-channel approval countdowns with editable args, separated tuning & capabilities
 * drawers, online-validated model routing, and `chat.composer` SlotHost.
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

  const [isTuningOpen, setIsTuningOpen] = useState(false)
  const [isCapabilitiesOpen, setIsCapabilitiesOpen] = useState(false)
  const [isHistoryOpen, setIsHistoryOpen] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= DEFAULT_SESSION_RAIL_MIN_WIDTH_PX,
  )
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)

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

  useEffect(() => {
    if (initialSessionId !== undefined && initialSessionId !== controller.activeSessionId) {
      controller.selectSession(initialSessionId)
    }
  }, [controller.activeSessionId, controller.selectSession, initialSessionId])

  const handleOpenTuning = useCallback(() => setIsTuningOpen(true), [])
  const handleOpenCapabilities = useCallback(() => setIsCapabilitiesOpen(true), [])

  const slashHandlers = useMemo(
    () =>
      controller.createSlashHandlers({
        onOpenTuning: handleOpenTuning,
        onOpenCapabilities: handleOpenCapabilities,
      }),
    [controller.createSlashHandlers, handleOpenCapabilities, handleOpenTuning],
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

  const activeSessionId = controller.activeSessionId
  const composerContext =
    activeSessionId !== null
      ? { scope: SlotScope.SESSION, sessionId: activeSessionId }
      : { scope: SlotScope.SESSION }

  const composerPayload = buildComposerSlotPayload({
    controller,
    isReadOnly,
    onOpenTuning: handleOpenTuning,
    onOpenCapabilities: handleOpenCapabilities,
    slashHandlers,
  })

  return (
    <div data-testid={WORKSPACE_PAGE_TEST_ID} className="h-full flex overflow-hidden">
      <AgentSessionRail
        isOpen={isHistoryOpen}
        sessions={controller.sessions}
        activeSessionId={activeSessionId}
        isDbOffline={controller.isDbOffline}
        isReadOnly={isReadOnly}
        titlesBySessionId={controller.titlesBySessionId}
        onSelectSession={controller.selectSession}
        onNewSession={controller.startNewSession}
        onClose={() => setIsHistoryOpen(false)}
        onArchiveSession={controller.archiveSession}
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
          totalToolsCount={controller.tools.length}
          skillsCount={controller.skills.length}
          activeOverrideCount={controller.activeOverrideCount}
          isModelsLoaded={controller.isModelsLoaded}
          onSetupAction={handleSetupAction}
          onOpenTuning={handleOpenTuning}
          onOpenCapabilities={handleOpenCapabilities}
        />

        <AgentApprovalPanel
          approvals={controller.mergedApprovals}
          isReadOnly={isReadOnly}
          pendingApprovalId={controller.pendingApprovalId}
          pendingDecision={controller.pendingApprovalDecision}
          resolveErrorMessage={controller.approvalResolveError}
          onResolve={controller.resolveApproval}
        />

        <div className="flex-1 overflow-y-auto studio-scroll-stable px-4 sm:px-6 py-4">
          <AgentMessageTimeline
            persistedEvents={controller.persistedEvents}
            liveEvents={controller.liveEvents}
            streamingDrafts={controller.streamingDrafts}
            isReadOnly={isReadOnly}
            isSubmitting={controller.isSubmitting}
            hasEarlierMessages={controller.hasEarlierMessages}
            isLoadingEarlier={controller.isLoadingEarlier}
            onLoadEarlier={controller.loadEarlier}
            onSendPrompt={controller.submitMessage}
            onRetryPrompt={controller.submitMessage}
            onExecutePlan={controller.executeApprovedPlan}
            onForkFromSeq={
              activeSessionId !== null
                ? (seq) => controller.forkSession(activeSessionId, seq)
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

      <WorkspaceDrawers
        controller={controller}
        isReadOnly={isReadOnly}
        isTuningOpen={isTuningOpen}
        isCapabilitiesOpen={isCapabilitiesOpen}
        onCloseTuning={() => setIsTuningOpen(false)}
        onCloseCapabilities={() => setIsCapabilitiesOpen(false)}
      />
    </div>
  )
}
