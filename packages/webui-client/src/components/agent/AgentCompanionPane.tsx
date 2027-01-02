import { Maximize2, Plus, SlidersHorizontal } from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  StudioBadge,
  StudioButton,
  StudioSelect,
  type StudioSelectOptionItem,
} from '../ui/index.ts'
import { AgentApprovalPanel } from './AgentApprovalPanel.tsx'
import { AgentComposerDock, type AgentPageContextChip } from './AgentComposerDock.tsx'
import {
  AgentConversationViewport,
  useScrollAwareSubmission,
} from './AgentConversationViewport.tsx'
import { AgentMessageTimeline } from './AgentMessageTimeline.tsx'
import { ArchivedSessionBanner, normalizeOptionalTitle } from './AgentSessionRail.tsx'
import { AgentSessionSettingsDrawer } from './AgentSessionSettingsDrawer.tsx'
import { ARCHIVED_SESSION_STATUS, buildTuningComposerCallbacks } from './agent-session-tuning.ts'
import {
  PlanDetailPane,
  RIGHT_PANE_CARD_CLASS,
  RIGHT_PANE_WRAPPER_CLASS,
  RightPaneResizeGutter,
} from './PlanDetailPane.tsx'
import {
  useAgentConversationController,
  useAgentDrawerControls,
} from './useAgentConversationController.ts'

const COMPANION_PANE_TEST_ID = 'agent-companion-pane'
const COMPANION_RESIZE_HANDLE_TEST_ID = 'agent-companion-resize-handle'
const COMPANION_NEW_BTN_TEST_ID = 'agent-companion-new-btn'
const COMPANION_MAXIMIZE_BTN_TEST_ID = 'agent-companion-maximize-btn'
const SESSION_SETTINGS_BTN_TEST_ID = 'agent-session-settings-btn'
const COMPANION_SESSION_DRAFT_VALUE = '__new__'
const COMPANION_SESSION_DRAFT_LABEL = '支线新对话'
const COMPANION_PANE_ARIA_LABEL = '伴随式 Agent 对话'
const COMPANION_SESSION_SELECT_ARIA_LABEL = '切换侧栏对话会话'
const COMPANION_NEW_TITLE = '新建支线对话'
const COMPANION_SETTINGS_TITLE = '会话配置与工具'
const COMPANION_MAXIMIZE_TITLE = '在主工作台打开'
const COMPANION_RESIZE_ARIA_LABEL = '拖动调整侧栏对话宽度'
const COMPANION_FALLBACK_SESSION_PREFIX = '会话 '
const COMPANION_SESSION_SHORT_ID_LEN = 8
const COMPANION_DRAFT_COMPOSER_KEY = 'companion-draft'

const HEADER_CLASS =
  'h-11 px-2.5 flex items-center justify-between gap-1.5 studio-glass studio-hairline-b shrink-0'
const HEADER_LEFT_CLASS = 'flex items-center gap-1 min-w-0 flex-1'
const SESSION_SELECT_WRAPPER_CLASS = 'min-w-0 flex-1 max-w-52'
const HEADER_ACTIONS_CLASS = 'flex items-center gap-0.5 shrink-0'

/** Props accepted by {@link AgentCompanionPane}. */
export interface AgentCompanionPaneProps {
  /** Strongly typed RPC client shared with the main Studio workbench. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Disables write mutations and approvals for `observer` principals. */
  readonly isReadOnly: boolean
  /** Current pane width (px) persisted in Zustand / `localStorage`. */
  readonly widthPx: number
  /** Active companion session ID (`null` starts a fresh branch thread). */
  readonly sessionId: string | null
  /** Optional contextual page chip injected into composer mentions when away from `/chat`. */
  readonly currentPageChip?: AgentPageContextChip | null
  /** Persist a resized pane width (clamped to `[MIN_AGENT_COMPANION_WIDTH_PX, MAX_AGENT_COMPANION_WIDTH_PX]`). */
  readonly onResizeWidthPx: (widthPx: number) => void
  /** Notify the shell while pointer-dragging the resize handle so width animations switch to instant. */
  readonly onResizingChange?: (isResizing: boolean) => void
  /** Update the active companion session ID. */
  readonly onChangeSessionId: (sessionId: string | null) => void
  /** Navigate to `/chat` with the companion session active and close the side pane. */
  readonly onOpenInMainWorkspace: (sessionId: string | null) => void
}

function formatSessionOptionLabel(
  sessionId: string,
  primaryTitle: string | null | undefined,
  fallbackTitle?: string | null,
): string {
  const normalizedTitle =
    normalizeOptionalTitle(primaryTitle) ?? normalizeOptionalTitle(fallbackTitle)
  if (normalizedTitle !== null) return normalizedTitle
  return `${COMPANION_FALLBACK_SESSION_PREFIX}${sessionId.slice(0, COMPANION_SESSION_SHORT_ID_LEN)}`
}

function createCompanionSessionOption(
  sessionId: string,
  sessionTitle: string | null | undefined,
  titlesBySessionId: Readonly<Record<string, string>>,
): StudioSelectOptionItem {
  return {
    value: sessionId,
    label: formatSessionOptionLabel(sessionId, titlesBySessionId[sessionId], sessionTitle),
  }
}

function buildCompanionSessionOptions(
  sessions: readonly { readonly id: string; readonly title?: string | null }[],
  activeSessionId: string | null,
  activeSessionTitle: string | null | undefined,
  titlesBySessionId: Readonly<Record<string, string>>,
): readonly StudioSelectOptionItem[] {
  const sessionOptions: StudioSelectOptionItem[] = sessions.map((session) =>
    createCompanionSessionOption(session.id, session.title, titlesBySessionId),
  )
  if (
    activeSessionId !== null &&
    !sessionOptions.some((option) => option.value === activeSessionId)
  ) {
    sessionOptions.unshift(
      createCompanionSessionOption(activeSessionId, activeSessionTitle, titlesBySessionId),
    )
  }
  return [
    { value: COMPANION_SESSION_DRAFT_VALUE, label: COMPANION_SESSION_DRAFT_LABEL },
    ...sessionOptions,
  ]
}

function CompanionPaneHeader(props: {
  readonly sessionOptions: readonly StudioSelectOptionItem[]
  readonly activeSessionId: string | null
  readonly activeOverrideCount: number
  readonly onSelectSession: (sessionId: string | null) => void
  readonly onStartNewSession: () => void
  readonly onOpenSettings: () => void
  readonly onOpenInMainWorkspace: () => void
}): JSX.Element {
  return (
    <header className={HEADER_CLASS}>
      <div className={HEADER_LEFT_CLASS}>
        <StudioSelect
          aria-label={COMPANION_SESSION_SELECT_ARIA_LABEL}
          size="xs"
          options={props.sessionOptions}
          value={props.activeSessionId ?? COMPANION_SESSION_DRAFT_VALUE}
          onValueChange={(nextValue) =>
            props.onSelectSession(nextValue === COMPANION_SESSION_DRAFT_VALUE ? null : nextValue)
          }
          wrapperClassName={SESSION_SELECT_WRAPPER_CLASS}
        />
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Plus}
          title={COMPANION_NEW_TITLE}
          aria-label={COMPANION_NEW_TITLE}
          data-testid={COMPANION_NEW_BTN_TEST_ID}
          onClick={props.onStartNewSession}
        />
      </div>

      <div className={HEADER_ACTIONS_CLASS}>
        <StudioButton
          variant="ghost"
          size="xs"
          icon={SlidersHorizontal}
          title={COMPANION_SETTINGS_TITLE}
          aria-label={COMPANION_SETTINGS_TITLE}
          data-testid={SESSION_SETTINGS_BTN_TEST_ID}
          onClick={props.onOpenSettings}
        >
          {props.activeOverrideCount > 0 && (
            <StudioBadge tone="accent">{props.activeOverrideCount}</StudioBadge>
          )}
        </StudioButton>
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Maximize2}
          title={COMPANION_MAXIMIZE_TITLE}
          aria-label={COMPANION_MAXIMIZE_TITLE}
          data-testid={COMPANION_MAXIMIZE_BTN_TEST_ID}
          onClick={props.onOpenInMainWorkspace}
        />
      </div>
    </header>
  )
}

/**
 * Peer-sibling resizable Agent companion card docked alongside the main workspace card on
 * desktop (`lg+`) and presented as a floating overlay card on narrower viewports.
 * Shares live WS streams and query caches with {@link AgentWorkspacePage} while owning
 * an independent session ID so operators can run side questions without leaving forms.
 *
 * @param props - RPC client, pane width/session controls, and navigation callbacks.
 * @returns Docked Agent companion card with centered gutter resize handle.
 */
export function AgentCompanionPane(props: AgentCompanionPaneProps): JSX.Element {
  const currentPageChip = props.currentPageChip ?? null
  const [selectedPlanState, setSelectedPlanState] = useState<{
    readonly sessionId: string | null
    readonly planId: string
  } | null>(null)

  const controller = useAgentConversationController({
    rpcClient: props.rpcClient,
    externalSessionId: props.sessionId,
    onExternalSessionIdChange: props.onChangeSessionId,
    currentPageChip,
  })
  const drawers = useAgentDrawerControls(controller.createSlashHandlers)
  const { userSubmitGeneration, handleSendMessage, handleExecutePlan } = useScrollAwareSubmission({
    onSubmitMessage: controller.submitMessage,
    onExecutePlan: controller.executePlan,
  })

  const activeSessionId = controller.activeSessionId
  const isSessionArchived = controller.activeSession?.status === ARCHIVED_SESSION_STATUS
  const isEffectiveReadOnly = props.isReadOnly || isSessionArchived
  const selectedPlanId =
    selectedPlanState !== null && selectedPlanState.sessionId === activeSessionId
      ? selectedPlanState.planId
      : null
  const setSelectedPlanId = (planId: string | null): void => {
    setSelectedPlanState(planId !== null ? { sessionId: activeSessionId, planId } : null)
  }

  const selectedPlan =
    selectedPlanId !== null ? (controller.sessionPlansById.get(selectedPlanId) ?? null) : null

  const sessionOptions = useMemo(
    () =>
      buildCompanionSessionOptions(
        controller.sessions,
        activeSessionId,
        controller.activeSession?.title,
        controller.titlesBySessionId,
      ),
    [
      activeSessionId,
      controller.activeSession?.title,
      controller.sessions,
      controller.titlesBySessionId,
    ],
  )

  const tuningCallbacks = useMemo(
    () => buildTuningComposerCallbacks(controller.updateTuning),
    [controller.updateTuning],
  )

  return (
    <div className={RIGHT_PANE_WRAPPER_CLASS}>
      <RightPaneResizeGutter
        widthPx={props.widthPx}
        ariaLabel={COMPANION_RESIZE_ARIA_LABEL}
        testId={COMPANION_RESIZE_HANDLE_TEST_ID}
        onResizeWidthPx={props.onResizeWidthPx}
        onResizingChange={props.onResizingChange}
      />

      {selectedPlan !== null ? (
        <PlanDetailPane
          plan={selectedPlan}
          isReadOnly={isEffectiveReadOnly}
          isSubmitting={controller.isSubmitting}
          onExecutePlan={handleExecutePlan}
          onBack={() => setSelectedPlanId(null)}
          onClose={() => setSelectedPlanId(null)}
        />
      ) : (
        <aside
          data-testid={COMPANION_PANE_TEST_ID}
          aria-label={COMPANION_PANE_ARIA_LABEL}
          className={RIGHT_PANE_CARD_CLASS}
        >
          <CompanionPaneHeader
            sessionOptions={sessionOptions}
            activeSessionId={activeSessionId}
            activeOverrideCount={controller.activeOverrideCount}
            onSelectSession={controller.selectSession}
            onStartNewSession={controller.startNewSession}
            onOpenSettings={drawers.openSettings}
            onOpenInMainWorkspace={() => props.onOpenInMainWorkspace(activeSessionId)}
          />

          {isSessionArchived && (
            <ArchivedSessionBanner
              sessionId={activeSessionId}
              isReadOnly={props.isReadOnly}
              isCompact
              onUnarchiveSession={controller.unarchiveSession}
            />
          )}

          {controller.sessionApprovals.length > 0 && (
            <AgentApprovalPanel
              approvals={controller.sessionApprovals}
              isReadOnly={props.isReadOnly}
              pendingApprovalId={controller.pendingApprovalId}
              pendingDecision={controller.pendingApprovalDecision}
              resolveErrorMessage={controller.approvalResolveError}
              onResolve={controller.resolveApproval}
            />
          )}

          <AgentConversationViewport
            isCompact
            sessionId={activeSessionId}
            isStreaming={controller.isStreaming}
            isSubmitting={controller.isSubmitting}
            isLoadingEarlier={controller.isLoadingEarlier}
            userSubmitGeneration={userSubmitGeneration}
            persistedEvents={controller.persistedEvents}
            liveEvents={controller.liveEvents}
            streamingDrafts={controller.streamingDrafts}
          >
            <AgentMessageTimeline
              isCompact
              persistedEvents={controller.persistedEvents}
              liveEvents={controller.liveEvents}
              streamingDrafts={controller.streamingDrafts}
              plansById={controller.sessionPlansById}
              isReadOnly={isEffectiveReadOnly}
              isSubmitting={controller.isSubmitting}
              hasEarlierMessages={controller.hasEarlierMessages}
              isLoadingEarlier={controller.isLoadingEarlier}
              onLoadEarlier={controller.loadEarlier}
              onSendPrompt={handleSendMessage}
              onRetryPrompt={handleSendMessage}
              onOpenPlan={setSelectedPlanId}
              onExecutePlan={handleExecutePlan}
              onForkFromSeq={
                activeSessionId !== null
                  ? (seq) => controller.forkSession(activeSessionId, seq)
                  : undefined
              }
            />
          </AgentConversationViewport>

          {!isSessionArchived && (
            <AgentComposerDock
              sessionKey={activeSessionId ?? COMPANION_DRAFT_COMPOSER_KEY}
              isCompact
              isReadOnly={props.isReadOnly}
              isSubmitting={controller.isSubmitting}
              isStreaming={controller.isStreaming}
              isCancelling={controller.isCancelling}
              onSendMessage={handleSendMessage}
              onSendSubmission={handleSendMessage}
              onStopStreaming={controller.stopStreaming}
              models={controller.models}
              effectiveModelId={controller.effectiveModelId}
              onSelectModelId={controller.selectModelId}
              reasoningEffort={controller.activeTuning.reasoningEffort}
              inboxMode={controller.activeTuning.inboxMode}
              approvalMode={controller.activeTuning.approvalMode}
              executionMode={controller.activeTuning.executionMode}
              {...tuningCallbacks}
              onOpenSettings={drawers.openSettings}
              defaultPageContextChip={currentPageChip}
              mentionSources={controller.mentionSources}
              slashHandlers={drawers.slashHandlers}
            />
          )}

          <AgentSessionSettingsDrawer
            isOpen={drawers.isSettingsOpen}
            onClose={drawers.closeSettings}
            isReadOnly={props.isReadOnly}
            tuning={controller.activeTuning}
            onUpdateTuning={controller.updateTuning}
            onResetTuning={controller.resetTuning}
            tools={controller.tools}
            skills={controller.skills}
            tokenUsage={controller.activeSession?.tokenUsage}
            defaultSystemPromptPlaceholder={controller.defaultSystemPromptPlaceholder}
          />
        </aside>
      )}
    </div>
  )
}
