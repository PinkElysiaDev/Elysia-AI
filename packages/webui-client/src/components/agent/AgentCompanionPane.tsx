import { Maximize2, Plus, SlidersHorizontal, Wrench } from 'lucide-react'
import { type JSX, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  clampAgentCompanionWidthPx,
  MAX_AGENT_COMPANION_WIDTH_PX,
  MIN_AGENT_COMPANION_WIDTH_PX,
} from '../../lib/store.ts'
import { StudioButton, StudioSelect, type StudioSelectOptionItem } from '../ui/index.ts'
import { AgentApprovalPanel } from './AgentApprovalPanel.tsx'
import { AgentCapabilitiesDrawer } from './AgentCapabilitiesDrawer.tsx'
import { AgentComposerDock, type AgentPageContextChip } from './AgentComposerDock.tsx'
import { AgentMessageTimeline } from './AgentMessageTimeline.tsx'
import { AgentTuningDrawer } from './AgentTuningDrawer.tsx'
import { buildTuningComposerCallbacks } from './agent-session-tuning.ts'
import {
  type AgentConversationController,
  useAgentConversationController,
  useAgentDrawerControls,
} from './useAgentConversationController.ts'

const COMPANION_PANE_TEST_ID = 'agent-companion-pane'
const COMPANION_RESIZE_HANDLE_TEST_ID = 'agent-companion-resize-handle'
const COMPANION_NEW_BTN_TEST_ID = 'agent-companion-new-btn'
const COMPANION_MAXIMIZE_BTN_TEST_ID = 'agent-companion-maximize-btn'
const COMPANION_CAPABILITIES_BTN_TEST_ID = 'agent-companion-capabilities-btn'
const COMPANION_TUNING_BTN_TEST_ID = 'agent-companion-tuning-btn'
const COMPANION_SESSION_DRAFT_VALUE = '__new__'
const COMPANION_SESSION_DRAFT_LABEL = '支线新对话'
const COMPANION_PANE_ARIA_LABEL = '伴随式 Agent 对话'
const COMPANION_SESSION_SELECT_ARIA_LABEL = '切换侧栏对话会话'
const COMPANION_NEW_TITLE = '新建支线对话'
const COMPANION_CAPABILITIES_TITLE = '工具与技能'
const COMPANION_TUNING_TITLE = '对话参数'
const COMPANION_MAXIMIZE_TITLE = '在主工作台打开'
const COMPANION_RESIZE_ARIA_LABEL = '拖动调整侧栏对话宽度'
const COMPANION_FALLBACK_SESSION_PREFIX = '会话 '
const COMPANION_SESSION_SHORT_ID_LEN = 8
const COMPANION_DRAFT_COMPOSER_KEY = 'companion-draft'

const PANE_WRAPPER_CLASS = 'flex h-full w-full min-w-0'
const RESIZE_GUTTER_CLASS =
  'hidden lg:flex relative w-2 shrink-0 h-full items-center justify-center group'
const RESIZE_HANDLE_CLASS =
  'absolute inset-0 m-0 border-0 h-full w-full cursor-col-resize bg-transparent'
const RESIZE_GRIP_PILL_CLASS =
  'pointer-events-none h-8 w-1 rounded-full bg-[var(--studio-hairline-strong)] opacity-60 group-hover:opacity-100 group-hover:bg-[var(--studio-accent)] group-active:opacity-100 group-active:bg-[var(--studio-accent)] transition-colors'
const PANE_CARD_CLASS =
  'flex-1 min-w-0 h-full flex flex-col min-h-0 overflow-clip rounded-[16px] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] shadow-[var(--studio-shadow-key)]'
const HEADER_CLASS =
  'h-11 px-2.5 flex items-center justify-between gap-1.5 studio-glass studio-hairline-b shrink-0'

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

interface ResizeDragState {
  readonly pointerId: number
  readonly startX: number
  readonly startWidthPx: number
}

function formatSessionOptionLabel(sessionId: string, title: string | undefined): string {
  const trimmedTitle = title?.trim()
  if (trimmedTitle) return trimmedTitle
  return `${COMPANION_FALLBACK_SESSION_PREFIX}${sessionId.slice(0, COMPANION_SESSION_SHORT_ID_LEN)}`
}

function buildCompanionSessionOptions(
  sessions: readonly { readonly id: string }[],
  activeSessionId: string | null,
  titlesBySessionId: Readonly<Record<string, string>>,
): readonly StudioSelectOptionItem[] {
  const sessionOptions: StudioSelectOptionItem[] = sessions.map((session) => ({
    value: session.id,
    label: formatSessionOptionLabel(session.id, titlesBySessionId[session.id]),
  }))
  if (
    activeSessionId !== null &&
    !sessionOptions.some((option) => option.value === activeSessionId)
  ) {
    sessionOptions.unshift({
      value: activeSessionId,
      label: formatSessionOptionLabel(activeSessionId, titlesBySessionId[activeSessionId]),
    })
  }
  return [
    { value: COMPANION_SESSION_DRAFT_VALUE, label: COMPANION_SESSION_DRAFT_LABEL },
    ...sessionOptions,
  ]
}

function CompanionPaneHeader(props: {
  readonly sessionOptions: readonly StudioSelectOptionItem[]
  readonly activeSessionId: string | null
  readonly onSelectSession: (sessionId: string | null) => void
  readonly onStartNewSession: () => void
  readonly onOpenCapabilities: () => void
  readonly onOpenTuning: () => void
  readonly onOpenInMainWorkspace: () => void
}): JSX.Element {
  return (
    <header className={HEADER_CLASS}>
      <div className="flex items-center gap-1 min-w-0 flex-1">
        <StudioSelect
          aria-label={COMPANION_SESSION_SELECT_ARIA_LABEL}
          size="xs"
          options={props.sessionOptions}
          value={props.activeSessionId ?? COMPANION_SESSION_DRAFT_VALUE}
          onValueChange={(nextValue) =>
            props.onSelectSession(nextValue === COMPANION_SESSION_DRAFT_VALUE ? null : nextValue)
          }
          wrapperClassName="min-w-0 flex-1 max-w-52"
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

      <div className="flex items-center gap-0.5 shrink-0">
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Wrench}
          title={COMPANION_CAPABILITIES_TITLE}
          aria-label={COMPANION_CAPABILITIES_TITLE}
          data-testid={COMPANION_CAPABILITIES_BTN_TEST_ID}
          onClick={props.onOpenCapabilities}
        />
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={SlidersHorizontal}
          title={COMPANION_TUNING_TITLE}
          aria-label={COMPANION_TUNING_TITLE}
          data-testid={COMPANION_TUNING_BTN_TEST_ID}
          onClick={props.onOpenTuning}
        />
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

function useCompanionResizeHandle(
  widthPx: number,
  onResizeWidthPx: (nextWidthPx: number) => void,
  onResizingChange?: (isResizing: boolean) => void,
) {
  const dragRef = useRef<ResizeDragState | null>(null)
  const onResizingChangeRef = useRef(onResizingChange)
  onResizingChangeRef.current = onResizingChange

  useEffect(() => {
    return () => {
      if (dragRef.current !== null) {
        dragRef.current = null
        onResizingChangeRef.current?.(false)
      }
    }
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLHRElement>): void => {
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidthPx: widthPx,
    }
    onResizingChangeRef.current?.(true)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLHRElement>): void => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const deltaX = drag.startX - event.clientX
    onResizeWidthPx(clampAgentCompanionWidthPx(drag.startWidthPx + deltaX))
  }

  const handlePointerUp = (event: ReactPointerEvent<HTMLHRElement>): void => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    dragRef.current = null
    onResizingChangeRef.current?.(false)
  }

  return { handlePointerDown, handlePointerMove, handlePointerUp }
}

/** Props accepted by {@link AgentSessionDrawers}. */
export interface AgentSessionDrawersProps {
  readonly controller: AgentConversationController
  readonly isReadOnly: boolean
  readonly isTuningOpen: boolean
  readonly isCapabilitiesOpen: boolean
  readonly onCloseTuning: () => void
  readonly onCloseCapabilities: () => void
}

/**
 * Shared tuning and capabilities drawer pair rendered by both {@link AgentWorkspacePage}
 * and {@link AgentCompanionPane}.
 *
 * @param props - Active conversation controller, read-only guard, and drawer open controls.
 * @returns Paired tuning and capabilities slide-over drawers.
 */
export function AgentSessionDrawers(props: AgentSessionDrawersProps): JSX.Element {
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
        profiles={controller.profiles}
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

  const controller = useAgentConversationController({
    rpcClient: props.rpcClient,
    externalSessionId: props.sessionId,
    onExternalSessionIdChange: props.onChangeSessionId,
    currentPageChip,
  })
  const drawers = useAgentDrawerControls(controller.createSlashHandlers)
  const resize = useCompanionResizeHandle(
    props.widthPx,
    props.onResizeWidthPx,
    props.onResizingChange,
  )

  const sessionOptions = useMemo(
    () =>
      buildCompanionSessionOptions(
        controller.sessions,
        controller.activeSessionId,
        controller.titlesBySessionId,
      ),
    [controller.activeSessionId, controller.sessions, controller.titlesBySessionId],
  )

  const tuningCallbacks = useMemo(
    () => buildTuningComposerCallbacks(controller.updateTuning),
    [controller.updateTuning],
  )

  const activeSessionId = controller.activeSessionId

  return (
    <div className={PANE_WRAPPER_CLASS}>
      <div className={RESIZE_GUTTER_CLASS}>
        <hr
          aria-orientation="vertical"
          aria-label={COMPANION_RESIZE_ARIA_LABEL}
          aria-valuemin={MIN_AGENT_COMPANION_WIDTH_PX}
          aria-valuemax={MAX_AGENT_COMPANION_WIDTH_PX}
          aria-valuenow={props.widthPx}
          data-testid={COMPANION_RESIZE_HANDLE_TEST_ID}
          onPointerDown={resize.handlePointerDown}
          onPointerMove={resize.handlePointerMove}
          onPointerUp={resize.handlePointerUp}
          onPointerCancel={resize.handlePointerUp}
          className={RESIZE_HANDLE_CLASS}
        />
        <span aria-hidden className={RESIZE_GRIP_PILL_CLASS} />
      </div>

      <aside
        data-testid={COMPANION_PANE_TEST_ID}
        aria-label={COMPANION_PANE_ARIA_LABEL}
        className={PANE_CARD_CLASS}
      >
        <CompanionPaneHeader
          sessionOptions={sessionOptions}
          activeSessionId={activeSessionId}
          onSelectSession={controller.selectSession}
          onStartNewSession={controller.startNewSession}
          onOpenCapabilities={drawers.openCapabilities}
          onOpenTuning={drawers.openTuning}
          onOpenInMainWorkspace={() => props.onOpenInMainWorkspace(activeSessionId)}
        />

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

        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll-stable px-3 py-3">
          <AgentMessageTimeline
            isCompact
            persistedEvents={controller.persistedEvents}
            liveEvents={controller.liveEvents}
            streamingDrafts={controller.streamingDrafts}
            isReadOnly={props.isReadOnly}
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

        {/* Render AgentComposerDock directly so closing this pane never unregisters the main chat slot. */}
        <AgentComposerDock
          sessionKey={activeSessionId ?? COMPANION_DRAFT_COMPOSER_KEY}
          isCompact
          isReadOnly={props.isReadOnly}
          isSubmitting={controller.isSubmitting}
          isStreaming={controller.isStreaming}
          isCancelling={controller.isCancelling}
          onSendMessage={controller.submitMessage}
          onSendSubmission={controller.submitMessage}
          onStopStreaming={controller.stopStreaming}
          models={controller.models}
          effectiveModelId={controller.effectiveModelId}
          onSelectModelId={controller.selectModelId}
          reasoningEffort={controller.activeTuning.reasoningEffort}
          inboxMode={controller.activeTuning.inboxMode}
          approvalMode={controller.activeTuning.approvalMode}
          executionMode={controller.activeTuning.executionMode}
          {...tuningCallbacks}
          onOpenTuning={drawers.openTuning}
          onOpenCapabilities={drawers.openCapabilities}
          defaultPageContextChip={currentPageChip}
          mentionSources={controller.mentionSources}
          slashHandlers={drawers.slashHandlers}
        />

        <AgentSessionDrawers
          controller={controller}
          isReadOnly={props.isReadOnly}
          isTuningOpen={drawers.isTuningOpen}
          isCapabilitiesOpen={drawers.isCapabilitiesOpen}
          onCloseTuning={drawers.closeTuning}
          onCloseCapabilities={drawers.closeCapabilities}
        />
      </aside>
    </div>
  )
}
