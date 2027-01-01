import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import { ArrowDown, CheckCircle2 } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type JSX,
  type ReactNode,
  type RefObject,
  type UIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import {
  INSTANT_TRANSITION,
  pickTransition,
  TRANSITION_FEATHER_SETTLE,
  VEIL_EXIT_TRANSITION,
} from '../../lib/motion.ts'
import type { LiveAgentStreamEvent, StreamingAgentDraft } from '../../lib/store.ts'
import type { AgentComposerSubmission } from './AgentComposerDock.tsx'
import { readNonEmptyString, unwrapEventPayload } from './agent-session-tuning.ts'
import { EXIT_PLAN_MODE_TOOL_NAME, PLAN_SUBMITTED_EVENT_TYPE } from './plan-projection.ts'

const BOTTOM_STICK_THRESHOLD_PX = 48
const HISTORY_JUMP_PILL_THRESHOLD_PX = 180
const USER_SCROLL_UP_EPSILON_PX = 4
const PROGRAMMATIC_SCROLL_RESET_MS = 450
const PILL_ENTER_TRAVEL_PX = 8
const PILL_EXIT_TRAVEL_PX = 6

const SCROLL_BEHAVIOR_AUTO: ScrollBehavior = 'auto'
const SCROLL_BEHAVIOR_SMOOTH: ScrollBehavior = 'smooth'

const DRAFT_SESSION_KEY = 'draft'
const SIGNATURE_SEPARATOR = ':'
const EMPTY_SEQ_SENTINEL = -1
const TURN_COMPLETED_EVENT_TYPE = 'turn.completed'
const TOOL_APPROVAL_REQUESTED_EVENT_TYPE = 'tool.approval_requested'
const TURN_ERROR_EVENT_TYPE = 'turn.error'
const TOOL_RESULT_EVENT_TYPE = 'tool.result'
const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'
const TOOL_NAME_PAYLOAD_KEY = 'toolName'

const COMPLETION_EVENT_TYPES: ReadonlySet<string> = new Set([
  TURN_COMPLETED_EVENT_TYPE,
  PLAN_SUBMITTED_EVENT_TYPE,
  TOOL_APPROVAL_REQUESTED_EVENT_TYPE,
  TURN_ERROR_EVENT_TYPE,
])

const INTERACTIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ASK_USER_QUESTION_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
])

const SCROLL_VIEWPORT_TEST_ID = 'agent-conversation-scroll-viewport'
const REPLY_COMPLETED_PILL_TEST_ID = 'agent-reply-completed-pill'
const SCROLL_BOTTOM_PILL_TEST_ID = 'agent-scroll-bottom-pill'

const REPLY_COMPLETED_LABEL = '已完成回答 · 点击跳转最新'
const STREAMING_JUMP_LABEL = '正在生成 · 回到底部'
const SCROLL_BOTTOM_LABEL = '回到底部'

const VIEWPORT_OUTER_CLASS = 'relative flex-1 min-h-0 flex flex-col'
const VIEWPORT_REGULAR_CLASS =
  'flex-1 min-h-0 overflow-y-auto studio-scroll-stable px-4 sm:px-6 py-4'
const VIEWPORT_COMPACT_CLASS = 'flex-1 min-h-0 overflow-y-auto studio-scroll-stable px-3 py-3'
const PILL_OVERLAY_CLASS =
  'pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-4'
const COMPLETED_PILL_CLASS =
  'pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium studio-glass-elevated border border-[var(--studio-accent)]/35 text-[var(--studio-ink-primary)] hover:border-[var(--studio-accent)] studio-press cursor-pointer'
const GENERIC_PILL_CLASS =
  'pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium studio-glass-elevated border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:border-[var(--studio-accent)]/40 studio-press cursor-pointer'
const COMPLETED_CHECK_ICON_CLASS = 'h-3.5 w-3.5 text-[var(--studio-ok)] shrink-0'
const COMPLETED_ARROW_ICON_CLASS = 'h-3.5 w-3.5 text-[var(--studio-accent)] shrink-0'
const STREAMING_PULSE_DOT_CLASS =
  'h-2 w-2 rounded-full bg-[var(--studio-accent)] animate-pulse shrink-0'
const GENERIC_ARROW_ICON_CLASS = 'h-3.5 w-3.5 shrink-0'

const PILL_MODE_NONE = 'none' as const
const PILL_MODE_COMPLETED = 'completed' as const
const PILL_MODE_STREAMING = 'streaming' as const
const PILL_MODE_HISTORY = 'history' as const
const PILL_PRESENCE_MODE = 'wait' as const

type ActivePillMode =
  | typeof PILL_MODE_NONE
  | typeof PILL_MODE_COMPLETED
  | typeof PILL_MODE_STREAMING
  | typeof PILL_MODE_HISTORY

type VisiblePillMode = Exclude<ActivePillMode, typeof PILL_MODE_NONE>

type CompletionCandidate = ControlPlaneAgentEventItem | LiveAgentStreamEvent

interface DraftActivityTotals {
  readonly textLength: number
  readonly thinkingLength: number
  readonly toolCallCount: number
  readonly toolPayloadLength: number
}

interface PillPresentation {
  readonly testId: string
  readonly className: string
  readonly label: string
  readonly arrowIconClassName: string
}

interface ViewportScrollActions {
  readonly viewportRef: RefObject<HTMLDivElement | null>
  readonly lastScrollTopRef: RefObject<number>
  readonly isProgrammaticScrollRef: RefObject<boolean>
  readonly cancelProgrammaticScroll: () => void
  readonly scrollToBottom: (behavior: ScrollBehavior) => void
  readonly scheduleFollowUpScroll: (shouldRun: () => boolean) => void
  readonly applyPrependScrollOffset: (heightDeltaPx: number) => number | null
  readonly resetScrollTracking: () => void
}

/** Props accepted by {@link AgentConversationViewport}. */
export interface AgentConversationViewportProps {
  /** Active session identifier (`null` for fresh unsaved draft). */
  readonly sessionId: string | null
  /** Whether compact padding/sizing should be applied (used by `AgentCompanionPane`). */
  readonly isCompact?: boolean
  /** Whether an active assistant turn is currently streaming (`controller.isStreaming`). */
  readonly isStreaming: boolean
  /** Whether a message submission RPC is currently in flight (`controller.isSubmitting`). */
  readonly isSubmitting: boolean
  /** Whether older history pages are currently being prepended (`controller.isLoadingEarlier`). */
  readonly isLoadingEarlier: boolean
  /** Monotonic user-submission counter incremented whenever the user sends a message or executes a plan. */
  readonly userSubmitGeneration: number
  /** Persisted events for the active session (`controller.persistedEvents`). */
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  /** Live WS events for the active session (`controller.liveEvents`). */
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  /** Active ephemeral streaming drafts (`controller.streamingDrafts`). */
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  /** Timeline node rendered inside the scrollable container. */
  readonly children: ReactNode
}

/** Input callbacks accepted by {@link useScrollAwareSubmission}. */
export interface UseScrollAwareSubmissionParams {
  /** Base callback forwarding user messages or composer submissions to the controller. */
  readonly onSubmitMessage: (input: string | AgentComposerSubmission) => void
  /** Base callback triggering one-time execution of a submitted plan artifact. */
  readonly onExecutePlan: (planId: string) => void
}

/** Scroll-aware submission wrappers returned by {@link useScrollAwareSubmission}. */
export interface ScrollAwareSubmissionHandlers {
  /** Monotonic counter incremented whenever the user submits a message or executes a plan. */
  readonly userSubmitGeneration: number
  /** Wrapped message submission handler that snaps the viewport to the latest message. */
  readonly handleSendMessage: (input: string | AgentComposerSubmission) => void
  /** Wrapped plan execution handler that snaps the viewport to the latest message. */
  readonly handleExecutePlan: (planId: string) => void
}

function computeDistanceFromBottom(viewportElement: HTMLElement): number {
  return Math.max(
    0,
    viewportElement.scrollHeight - viewportElement.scrollTop - viewportElement.clientHeight,
  )
}

function resolveEventToolName(event: CompletionCandidate): string | undefined {
  if ('toolName' in event && typeof event.toolName === 'string') {
    const trimmedToolName = event.toolName.trim()
    if (trimmedToolName !== '') return trimmedToolName
  }
  if (event.payload === undefined) return undefined
  return readNonEmptyString(unwrapEventPayload(event.payload), TOOL_NAME_PAYLOAD_KEY)
}

function isReplyCompletionEvent(event: CompletionCandidate): boolean {
  if (COMPLETION_EVENT_TYPES.has(event.type)) return true
  if (event.type !== TOOL_RESULT_EVENT_TYPE) return false
  const toolName = resolveEventToolName(event)
  return toolName !== undefined && INTERACTIVE_TOOL_NAMES.has(toolName)
}

function findLatestCompletionEvent(
  events: readonly CompletionCandidate[],
): CompletionCandidate | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index]
    if (candidate !== undefined && isReplyCompletionEvent(candidate)) {
      return candidate
    }
  }
  return null
}

function extractLatestCompletionToken(
  sessionId: string | null,
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): string | null {
  const latestEvent =
    findLatestCompletionEvent(liveEvents) ?? findLatestCompletionEvent(persistedEvents)
  if (latestEvent === null) return null
  const turnKey = latestEvent.turnId ?? ''
  return [sessionId ?? DRAFT_SESSION_KEY, turnKey, latestEvent.type, String(latestEvent.seq)].join(
    SIGNATURE_SEPARATOR,
  )
}

function computeDraftActivityTotals(
  streamingDrafts: readonly StreamingAgentDraft[],
): DraftActivityTotals {
  let textLength = 0
  let thinkingLength = 0
  let toolCallCount = 0
  let toolPayloadLength = 0
  for (const draft of streamingDrafts) {
    textLength += draft.text.length
    thinkingLength += draft.thinking.length
    if (draft.toolCalls === undefined) continue
    toolCallCount += draft.toolCalls.length
    for (const toolCall of draft.toolCalls) {
      toolPayloadLength += toolCall.partialJson.length
    }
  }
  return { textLength, thinkingLength, toolCallCount, toolPayloadLength }
}

function computeTailActivitySignature(params: {
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly isSubmitting: boolean
}): string {
  const lastPersistedSeq = params.persistedEvents.at(-1)?.seq ?? EMPTY_SEQ_SENTINEL
  const lastLiveSeq = params.liveEvents.at(-1)?.seq ?? EMPTY_SEQ_SENTINEL
  const draftTotals = computeDraftActivityTotals(params.streamingDrafts)
  return [
    params.persistedEvents.length,
    lastPersistedSeq,
    params.liveEvents.length,
    lastLiveSeq,
    params.streamingDrafts.length,
    draftTotals.textLength,
    draftTotals.thinkingLength,
    draftTotals.toolCallCount,
    draftTotals.toolPayloadLength,
    params.isSubmitting ? 1 : 0,
  ].join(SIGNATURE_SEPARATOR)
}

function resolveActivePillMode(params: {
  readonly hasUnreadCompletedReply: boolean
  readonly isPinnedToBottom: boolean
  readonly isStreaming: boolean
  readonly distanceFromBottom: number
}): ActivePillMode {
  if (params.isPinnedToBottom) return PILL_MODE_NONE
  if (params.hasUnreadCompletedReply) return PILL_MODE_COMPLETED
  if (params.isStreaming) return PILL_MODE_STREAMING
  if (params.distanceFromBottom >= HISTORY_JUMP_PILL_THRESHOLD_PX) return PILL_MODE_HISTORY
  return PILL_MODE_NONE
}

function resolvePillPresentation(mode: VisiblePillMode): PillPresentation {
  if (mode === PILL_MODE_COMPLETED) {
    return {
      testId: REPLY_COMPLETED_PILL_TEST_ID,
      className: COMPLETED_PILL_CLASS,
      label: REPLY_COMPLETED_LABEL,
      arrowIconClassName: COMPLETED_ARROW_ICON_CLASS,
    }
  }
  return {
    testId: SCROLL_BOTTOM_PILL_TEST_ID,
    className: GENERIC_PILL_CLASS,
    label: mode === PILL_MODE_STREAMING ? STREAMING_JUMP_LABEL : SCROLL_BOTTOM_LABEL,
    arrowIconClassName: GENERIC_ARROW_ICON_CLASS,
  }
}

function useViewportScrollActions(shouldReduceMotion: boolean): ViewportScrollActions {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const lastScrollTopRef = useRef(0)
  const isProgrammaticScrollRef = useRef(false)
  const programmaticScrollTimerRef = useRef<number | null>(null)
  const pendingFollowUpFrameRef = useRef<number | null>(null)

  const clearProgrammaticScrollTimer = useCallback((): void => {
    if (programmaticScrollTimerRef.current === null) return
    window.clearTimeout(programmaticScrollTimerRef.current)
    programmaticScrollTimerRef.current = null
  }, [])

  const cancelProgrammaticScroll = useCallback((): void => {
    isProgrammaticScrollRef.current = false
    clearProgrammaticScrollTimer()
  }, [clearProgrammaticScrollTimer])

  const cancelPendingFollowUpFrame = useCallback((): void => {
    if (pendingFollowUpFrameRef.current === null) return
    window.cancelAnimationFrame(pendingFollowUpFrameRef.current)
    pendingFollowUpFrameRef.current = null
  }, [])

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior): void => {
      const viewportElement = viewportRef.current
      if (viewportElement === null) return
      clearProgrammaticScrollTimer()
      const shouldUseSmoothScroll =
        behavior === SCROLL_BEHAVIOR_SMOOTH &&
        !shouldReduceMotion &&
        typeof viewportElement.scrollTo === 'function'
      isProgrammaticScrollRef.current = true
      if (shouldUseSmoothScroll) {
        viewportElement.scrollTo({
          top: viewportElement.scrollHeight,
          behavior: SCROLL_BEHAVIOR_SMOOTH,
        })
        programmaticScrollTimerRef.current = window.setTimeout(() => {
          isProgrammaticScrollRef.current = false
          programmaticScrollTimerRef.current = null
        }, PROGRAMMATIC_SCROLL_RESET_MS)
        return
      }
      viewportElement.scrollTop = viewportElement.scrollHeight
      lastScrollTopRef.current = viewportElement.scrollTop
      isProgrammaticScrollRef.current = false
    },
    [clearProgrammaticScrollTimer, shouldReduceMotion],
  )

  const scheduleFollowUpScroll = useCallback(
    (shouldRun: () => boolean): void => {
      cancelPendingFollowUpFrame()
      pendingFollowUpFrameRef.current = window.requestAnimationFrame(() => {
        pendingFollowUpFrameRef.current = null
        if (shouldRun()) {
          scrollToBottom(SCROLL_BEHAVIOR_AUTO)
        }
      })
    },
    [cancelPendingFollowUpFrame, scrollToBottom],
  )

  const applyPrependScrollOffset = useCallback((heightDeltaPx: number): number | null => {
    const viewportElement = viewportRef.current
    if (viewportElement === null) return null
    isProgrammaticScrollRef.current = true
    viewportElement.scrollTop += heightDeltaPx
    lastScrollTopRef.current = viewportElement.scrollTop
    isProgrammaticScrollRef.current = false
    return computeDistanceFromBottom(viewportElement)
  }, [])

  const resetScrollTracking = useCallback((): void => {
    lastScrollTopRef.current = 0
  }, [])

  useEffect(() => {
    return () => {
      clearProgrammaticScrollTimer()
      cancelPendingFollowUpFrame()
    }
  }, [cancelPendingFollowUpFrame, clearProgrammaticScrollTimer])

  return useMemo(
    () => ({
      viewportRef,
      lastScrollTopRef,
      isProgrammaticScrollRef,
      cancelProgrammaticScroll,
      scrollToBottom,
      scheduleFollowUpScroll,
      applyPrependScrollOffset,
      resetScrollTracking,
    }),
    [
      applyPrependScrollOffset,
      cancelProgrammaticScroll,
      resetScrollTracking,
      scheduleFollowUpScroll,
      scrollToBottom,
    ],
  )
}

function useViewportPinState(scrollActions: ViewportScrollActions) {
  const isPinnedToBottomRef = useRef(true)
  const [isPinnedToBottom, setIsPinnedToBottom] = useState(true)
  const [hasUnreadCompletedReply, setHasUnreadCompletedReply] = useState(false)
  const [distanceFromBottom, setDistanceFromBottom] = useState(0)

  const updatePinnedState = useCallback((isNextPinned: boolean): void => {
    if (isPinnedToBottomRef.current === isNextPinned) return
    isPinnedToBottomRef.current = isNextPinned
    setIsPinnedToBottom(isNextPinned)
  }, [])

  const pinToBottom = useCallback(
    (behavior: ScrollBehavior, shouldScheduleFollowUp: boolean): void => {
      isPinnedToBottomRef.current = true
      setIsPinnedToBottom(true)
      setHasUnreadCompletedReply(false)
      setDistanceFromBottom(0)
      scrollActions.scrollToBottom(behavior)
      if (!shouldScheduleFollowUp) return
      scrollActions.scheduleFollowUpScroll(() => isPinnedToBottomRef.current)
    },
    [scrollActions],
  )

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>): void => {
      const viewportElement = event.currentTarget
      const distanceFromBottomPx = computeDistanceFromBottom(viewportElement)
      const isScrolledUp =
        viewportElement.scrollTop <
        scrollActions.lastScrollTopRef.current - USER_SCROLL_UP_EPSILON_PX
      scrollActions.lastScrollTopRef.current = viewportElement.scrollTop
      setDistanceFromBottom(distanceFromBottomPx)

      if (distanceFromBottomPx <= BOTTOM_STICK_THRESHOLD_PX) {
        scrollActions.cancelProgrammaticScroll()
        updatePinnedState(true)
        setHasUnreadCompletedReply(false)
        return
      }

      if (isScrolledUp && scrollActions.isProgrammaticScrollRef.current) {
        scrollActions.cancelProgrammaticScroll()
      }
      if (!scrollActions.isProgrammaticScrollRef.current) {
        updatePinnedState(false)
      }
    },
    [scrollActions, updatePinnedState],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>): void => {
      if (event.deltaY >= 0) return
      const viewportElement = event.currentTarget
      const distanceFromBottomPx = computeDistanceFromBottom(viewportElement)
      // Immediately release programmatic smooth-scroll so upward wheel input is never fought.
      if (scrollActions.isProgrammaticScrollRef.current) {
        scrollActions.cancelProgrammaticScroll()
        if (typeof viewportElement.scrollTo === 'function') {
          viewportElement.scrollTo({
            top: viewportElement.scrollTop,
            behavior: SCROLL_BEHAVIOR_AUTO,
          })
        }
      }
      if (distanceFromBottomPx > BOTTOM_STICK_THRESHOLD_PX && isPinnedToBottomRef.current) {
        updatePinnedState(false)
        setDistanceFromBottom(distanceFromBottomPx)
      }
    },
    [scrollActions, updatePinnedState],
  )

  return {
    isPinnedToBottom,
    isPinnedToBottomRef,
    hasUnreadCompletedReply,
    setHasUnreadCompletedReply,
    distanceFromBottom,
    setDistanceFromBottom,
    pinToBottom,
    handleScroll,
    handleWheel,
  }
}

function useEarlierHistoryAnchor(params: {
  readonly sessionId: string | null
  readonly isLoadingEarlier: boolean
  readonly viewportRef: RefObject<HTMLDivElement | null>
  readonly isPinnedToBottomRef: RefObject<boolean>
  readonly onApplyPrependOffset: (heightDeltaPx: number) => void
}): void {
  const { sessionId, isLoadingEarlier, viewportRef, isPinnedToBottomRef, onApplyPrependOffset } =
    params
  const prevSessionIdRef = useRef<string | null>(sessionId)
  const isPrevLoadingEarlierRef = useRef(false)
  const prevScrollHeightRef = useRef<number | null>(null)

  // Preserve reading position when older messages are prepended above the viewport.
  useLayoutEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId
      prevScrollHeightRef.current = null
      isPrevLoadingEarlierRef.current = false
      return
    }

    const isStartingLoad = isLoadingEarlier && !isPrevLoadingEarlierRef.current
    const isFinishingLoad = !isLoadingEarlier && isPrevLoadingEarlierRef.current
    isPrevLoadingEarlierRef.current = isLoadingEarlier

    if (isStartingLoad) {
      prevScrollHeightRef.current = viewportRef.current?.scrollHeight ?? null
      return
    }
    if (!isFinishingLoad) return

    const previousScrollHeight = prevScrollHeightRef.current
    prevScrollHeightRef.current = null
    if (isPinnedToBottomRef.current || previousScrollHeight === null) return

    const viewportElement = viewportRef.current
    if (viewportElement === null) return
    const heightDeltaPx = viewportElement.scrollHeight - previousScrollHeight
    if (heightDeltaPx <= 0) return
    onApplyPrependOffset(heightDeltaPx)
  }, [isLoadingEarlier, isPinnedToBottomRef, onApplyPrependOffset, sessionId, viewportRef])
}

function useTailAutoFollow(params: {
  readonly contentRef: RefObject<HTMLDivElement | null>
  readonly isPinnedToBottomRef: RefObject<boolean>
  readonly isLoadingEarlier: boolean
  readonly tailActivitySignature: string
  readonly scrollToBottom: (behavior: ScrollBehavior) => void
}): void {
  const {
    contentRef,
    isPinnedToBottomRef,
    isLoadingEarlier,
    tailActivitySignature,
    scrollToBottom,
  } = params
  const isLoadingEarlierRef = useRef(isLoadingEarlier)
  const prevTailSignatureRef = useRef<string | null>(null)

  useEffect(() => {
    isLoadingEarlierRef.current = isLoadingEarlier
  }, [isLoadingEarlier])

  // Keep streaming and newly appended tail events glued to the bottom while pinned.
  useLayoutEffect(() => {
    if (isLoadingEarlier || !isPinnedToBottomRef.current) return
    if (prevTailSignatureRef.current === tailActivitySignature) return
    prevTailSignatureRef.current = tailActivitySignature
    scrollToBottom(SCROLL_BEHAVIOR_AUTO)
  }, [isLoadingEarlier, isPinnedToBottomRef, scrollToBottom, tailActivitySignature])

  // Observe dynamic height changes (code blocks, markdown tables, images) while pinned.
  useEffect(() => {
    const contentElement = contentRef.current
    if (contentElement === null || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      if (!isPinnedToBottomRef.current || isLoadingEarlierRef.current) return
      scrollToBottom(SCROLL_BEHAVIOR_AUTO)
    })
    observer.observe(contentElement)
    return () => observer.disconnect()
  }, [contentRef, isPinnedToBottomRef, scrollToBottom])
}

function useReplyCompletionTracker(params: {
  readonly sessionId: string | null
  readonly isStreaming: boolean
  readonly persistedEventCount: number
  readonly liveEventCount: number
  readonly latestCompletionToken: string | null
  readonly isPinnedToBottomRef: RefObject<boolean>
  readonly onReplyCompletedWhilePinned: () => void
  readonly onReplyCompletedWhileScrolledUp: () => void
}): void {
  const {
    sessionId,
    isStreaming,
    persistedEventCount,
    liveEventCount,
    latestCompletionToken,
    isPinnedToBottomRef,
    onReplyCompletedWhilePinned,
    onReplyCompletedWhileScrolledUp,
  } = params
  const trackedSessionIdRef = useRef<string | null>(sessionId)
  const isSessionHydratedRef = useRef(false)
  const seenCompletionTokenRef = useRef<string | null>(null)
  const isPrevStreamingRef = useRef(isStreaming)

  // Detect live reply completion while scrolled up without false-triggering on session history.
  useEffect(() => {
    if (trackedSessionIdRef.current !== sessionId) {
      trackedSessionIdRef.current = sessionId
      isSessionHydratedRef.current = persistedEventCount > 0 || liveEventCount > 0 || isStreaming
      seenCompletionTokenRef.current = latestCompletionToken
      isPrevStreamingRef.current = isStreaming
      return
    }

    if (!isSessionHydratedRef.current && liveEventCount === 0 && !isStreaming) {
      if (persistedEventCount > 0) {
        seenCompletionTokenRef.current = latestCompletionToken
        isSessionHydratedRef.current = true
      }
      isPrevStreamingRef.current = isStreaming
      return
    }
    isSessionHydratedRef.current = true

    const hasStreamFinished = isPrevStreamingRef.current && !isStreaming
    const hasNewCompletionArrived =
      latestCompletionToken !== null && latestCompletionToken !== seenCompletionTokenRef.current

    seenCompletionTokenRef.current = latestCompletionToken
    isPrevStreamingRef.current = isStreaming

    if (!hasStreamFinished && !hasNewCompletionArrived) return
    if (isPinnedToBottomRef.current) {
      onReplyCompletedWhilePinned()
      return
    }
    onReplyCompletedWhileScrolledUp()
  }, [
    isPinnedToBottomRef,
    isStreaming,
    latestCompletionToken,
    liveEventCount,
    onReplyCompletedWhilePinned,
    onReplyCompletedWhileScrolledUp,
    persistedEventCount,
    sessionId,
  ])
}

function ViewportJumpPillOverlay(props: {
  readonly activePillMode: ActivePillMode
  readonly shouldReduceMotion: boolean
  readonly onJumpToLatest: () => void
}): JSX.Element {
  const { activePillMode, shouldReduceMotion, onJumpToLatest } = props
  const enterTransition = pickTransition(shouldReduceMotion, TRANSITION_FEATHER_SETTLE)
  const exitTransition = pickTransition(shouldReduceMotion, VEIL_EXIT_TRANSITION)
  const pillInitial = shouldReduceMotion
    ? { opacity: 1, y: 0 }
    : { opacity: 0, y: PILL_ENTER_TRAVEL_PX }
  const pillAnimate = { opacity: 1, y: 0, transition: enterTransition }
  const pillExit = shouldReduceMotion
    ? { opacity: 0, transition: INSTANT_TRANSITION }
    : { opacity: 0, y: PILL_EXIT_TRAVEL_PX, transition: exitTransition }

  const presentation =
    activePillMode === PILL_MODE_NONE ? null : resolvePillPresentation(activePillMode)

  return (
    <div className={PILL_OVERLAY_CLASS}>
      <AnimatePresence mode={PILL_PRESENCE_MODE}>
        {presentation !== null && (
          <motion.button
            key={activePillMode}
            type="button"
            data-testid={presentation.testId}
            onClick={onJumpToLatest}
            initial={pillInitial}
            animate={pillAnimate}
            exit={pillExit}
            className={presentation.className}
          >
            {activePillMode === PILL_MODE_COMPLETED && (
              <CheckCircle2 className={COMPLETED_CHECK_ICON_CLASS} />
            )}
            {activePillMode === PILL_MODE_STREAMING && (
              <span aria-hidden="true" className={STREAMING_PULSE_DOT_CLASS} />
            )}
            <span>{presentation.label}</span>
            <ArrowDown className={presentation.arrowIconClassName} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  )
}

/**
 * Wrap conversation submission callbacks so every user-initiated message send or plan execution
 * increments a monotonic generation counter consumed by {@link AgentConversationViewport}.
 *
 * @param params - Base submission and plan-execution callbacks from the conversation controller.
 * @returns Generation counter paired with wrapped submission handlers.
 */
export function useScrollAwareSubmission(
  params: UseScrollAwareSubmissionParams,
): ScrollAwareSubmissionHandlers {
  const { onSubmitMessage, onExecutePlan } = params
  const [userSubmitGeneration, setUserSubmitGeneration] = useState(0)

  const handleSendMessage = useCallback(
    (input: string | AgentComposerSubmission) => {
      setUserSubmitGeneration((generation) => generation + 1)
      onSubmitMessage(input)
    },
    [onSubmitMessage],
  )

  const handleExecutePlan = useCallback(
    (planId: string) => {
      setUserSubmitGeneration((generation) => generation + 1)
      onExecutePlan(planId)
    },
    [onExecutePlan],
  )

  return { userSubmitGeneration, handleSendMessage, handleExecutePlan }
}

/**
 * Shared scrollable viewport wrapper providing sticky-bottom streaming auto-follow, upward-scroll
 * preservation, history-prepend anchor stability, forced jump-to-bottom on user submissions, and
 * a floating "reply completed -> jump to latest" notification pill across both WebUI chat surfaces.
 *
 * @param props - Session lifecycle state, event streams, submission counter, and timeline content.
 * @returns Relative container hosting the scrollable viewport and floating jump pill overlay.
 */
export function AgentConversationViewport(props: AgentConversationViewportProps): JSX.Element {
  const {
    sessionId,
    isCompact = false,
    isStreaming,
    isSubmitting,
    isLoadingEarlier,
    userSubmitGeneration,
    persistedEvents,
    liveEvents,
    streamingDrafts,
    children,
  } = props

  const shouldReduceMotion = useReducedMotion() === true
  const contentRef = useRef<HTMLDivElement | null>(null)
  const prevSessionIdRef = useRef<string | null>(sessionId)
  const prevSubmitGenerationRef = useRef(userSubmitGeneration)

  const scrollActions = useViewportScrollActions(shouldReduceMotion)
  const {
    isPinnedToBottom,
    isPinnedToBottomRef,
    hasUnreadCompletedReply,
    setHasUnreadCompletedReply,
    distanceFromBottom,
    setDistanceFromBottom,
    pinToBottom,
    handleScroll,
    handleWheel,
  } = useViewportPinState(scrollActions)

  const latestCompletionToken = useMemo(
    () => extractLatestCompletionToken(sessionId, persistedEvents, liveEvents),
    [liveEvents, persistedEvents, sessionId],
  )

  const tailActivitySignature = useMemo(
    () =>
      computeTailActivitySignature({
        persistedEvents,
        liveEvents,
        streamingDrafts,
        isSubmitting,
      }),
    [isSubmitting, liveEvents, persistedEvents, streamingDrafts],
  )

  // Reset pinning and snap to the bottom whenever switching active sessions.
  useLayoutEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    scrollActions.resetScrollTracking()
    pinToBottom(SCROLL_BEHAVIOR_AUTO, true)
  }, [pinToBottom, scrollActions, sessionId])

  // Always jump to the bottom when the user sends a message or triggers plan execution.
  useEffect(() => {
    if (userSubmitGeneration <= prevSubmitGenerationRef.current) return
    prevSubmitGenerationRef.current = userSubmitGeneration
    pinToBottom(SCROLL_BEHAVIOR_SMOOTH, true)
  }, [pinToBottom, userSubmitGeneration])

  const handleApplyPrependOffset = useCallback(
    (heightDeltaPx: number): void => {
      const nextDistanceFromBottom = scrollActions.applyPrependScrollOffset(heightDeltaPx)
      if (nextDistanceFromBottom !== null) {
        setDistanceFromBottom(nextDistanceFromBottom)
      }
    },
    [scrollActions, setDistanceFromBottom],
  )

  const handleReplyCompletedWhilePinned = useCallback((): void => {
    setHasUnreadCompletedReply(false)
    scrollActions.scrollToBottom(SCROLL_BEHAVIOR_AUTO)
  }, [scrollActions, setHasUnreadCompletedReply])

  const handleReplyCompletedWhileScrolledUp = useCallback((): void => {
    setHasUnreadCompletedReply(true)
  }, [setHasUnreadCompletedReply])

  useEarlierHistoryAnchor({
    sessionId,
    isLoadingEarlier,
    viewportRef: scrollActions.viewportRef,
    isPinnedToBottomRef,
    onApplyPrependOffset: handleApplyPrependOffset,
  })

  useTailAutoFollow({
    contentRef,
    isPinnedToBottomRef,
    isLoadingEarlier,
    tailActivitySignature,
    scrollToBottom: scrollActions.scrollToBottom,
  })

  useReplyCompletionTracker({
    sessionId,
    isStreaming,
    persistedEventCount: persistedEvents.length,
    liveEventCount: liveEvents.length,
    latestCompletionToken,
    isPinnedToBottomRef,
    onReplyCompletedWhilePinned: handleReplyCompletedWhilePinned,
    onReplyCompletedWhileScrolledUp: handleReplyCompletedWhileScrolledUp,
  })

  const handleJumpToLatest = useCallback((): void => {
    pinToBottom(SCROLL_BEHAVIOR_SMOOTH, true)
  }, [pinToBottom])

  const activePillMode = resolveActivePillMode({
    hasUnreadCompletedReply,
    isPinnedToBottom,
    isStreaming,
    distanceFromBottom,
  })

  return (
    <div className={VIEWPORT_OUTER_CLASS}>
      <div
        ref={scrollActions.viewportRef}
        data-testid={SCROLL_VIEWPORT_TEST_ID}
        onScroll={handleScroll}
        onWheel={handleWheel}
        className={isCompact ? VIEWPORT_COMPACT_CLASS : VIEWPORT_REGULAR_CLASS}
      >
        <div ref={contentRef}>{children}</div>
      </div>

      <ViewportJumpPillOverlay
        activePillMode={activePillMode}
        shouldReduceMotion={shouldReduceMotion}
        onJumpToLatest={handleJumpToLatest}
      />
    </div>
  )
}
