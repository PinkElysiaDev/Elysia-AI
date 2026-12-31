import { ArrowLeft, NotepadText, Play, X } from 'lucide-react'
import { type JSX, type PointerEvent as ReactPointerEvent, useEffect, useRef } from 'react'
import {
  clampAgentCompanionWidthPx,
  MAX_AGENT_COMPANION_WIDTH_PX,
  MIN_AGENT_COMPANION_WIDTH_PX,
} from '../../lib/store.ts'
import { StudioButton } from '../ui/index.ts'
import { AgentMarkdownContent } from './AgentMarkdownContent.tsx'
import { PlanCopyButton, PlanStatusBadge } from './AgentRichToolCards.tsx'
import {
  PLAN_STATUS_EXECUTED,
  PLAN_STATUS_PENDING,
  type SessionPlanItem,
} from './plan-projection.ts'

const PLAN_DETAIL_PANE_TEST_ID = 'agent-plan-detail-pane'
const PLAN_PANE_EXECUTE_BTN_TEST_ID = 'plan-pane-execute-btn'
const PLAN_PANE_CLOSE_BTN_TEST_ID = 'plan-pane-close-btn'
const PLAN_PANE_BACK_BTN_TEST_ID = 'plan-pane-back-btn'
const PLAN_PANE_RESIZE_HANDLE_TEST_ID = 'agent-plan-resize-handle'

const PLAN_PANE_ARIA_LABEL = '实施计划详情'
const PLAN_PANE_CLOSE_ARIA_LABEL = '关闭计划窗口'
const PLAN_PANE_BACK_LABEL = '返回对话'
const PLAN_PANE_EXECUTE_LABEL = '执行此计划'
const PLAN_PANE_EXECUTED_BADGE_TEST_ID = 'plan-pane-executed-badge'
const PLAN_PANE_RESIZE_ARIA_LABEL = '拖动调整计划窗口宽度'
const PLAN_STREAMING_PLACEHOLDER = '正在生成实施计划…'

/** Shared outer flex wrapper class for right-side peer floating cards. */
export const RIGHT_PANE_WRAPPER_CLASS = 'flex h-full w-full min-w-0'
const RESIZE_GUTTER_CLASS =
  'hidden lg:flex relative w-2 shrink-0 h-full items-center justify-center group'
const RESIZE_HANDLE_CLASS =
  'absolute inset-0 m-0 border-0 h-full w-full cursor-col-resize bg-transparent'
const RESIZE_GRIP_PILL_CLASS =
  'pointer-events-none h-8 w-1 rounded-full bg-[var(--studio-hairline-strong)] opacity-60 group-hover:opacity-100 group-hover:bg-[var(--studio-accent)] group-active:opacity-100 group-active:bg-[var(--studio-accent)] transition-colors'
/** Shared floating card container class for right-side peer panes (`PlanDetailPane`, `AgentCompanionPane`). */
export const RIGHT_PANE_CARD_CLASS =
  'flex-1 min-w-0 h-full flex flex-col min-h-0 overflow-clip rounded-[16px] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] shadow-[var(--studio-shadow-key)]'
const HEADER_CLASS =
  'min-h-11 px-3 py-2 flex items-center justify-between gap-2 studio-glass studio-hairline-b shrink-0'
const ICON_BTN_CLASS =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] disabled:opacity-40 cursor-pointer transition-colors'

interface ResizeDragState {
  readonly pointerId: number
  readonly startX: number
  readonly startWidthPx: number
}

/**
 * Pointer-capture resize hook shared by right-side peer floating cards (`AgentCompanionPane`
 * and `PlanDetailPane`).
 */
export function useRightPaneResizeHandle(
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

/** Shared centered resize handle gutter placed to the left of right-side peer floating cards. */
export function RightPaneResizeGutter(props: {
  readonly widthPx: number
  readonly ariaLabel: string
  readonly testId: string
  readonly onResizeWidthPx: (nextWidthPx: number) => void
  readonly onResizingChange?: (isResizing: boolean) => void
}): JSX.Element {
  const resize = useRightPaneResizeHandle(
    props.widthPx,
    props.onResizeWidthPx,
    props.onResizingChange,
  )

  return (
    <div className={RESIZE_GUTTER_CLASS}>
      <hr
        aria-orientation="vertical"
        aria-label={props.ariaLabel}
        aria-valuemin={MIN_AGENT_COMPANION_WIDTH_PX}
        aria-valuemax={MAX_AGENT_COMPANION_WIDTH_PX}
        aria-valuenow={props.widthPx}
        data-testid={props.testId}
        onPointerDown={resize.handlePointerDown}
        onPointerMove={resize.handlePointerMove}
        onPointerUp={resize.handlePointerUp}
        onPointerCancel={resize.handlePointerUp}
        className={RESIZE_HANDLE_CLASS}
      />
      <span aria-hidden className={RESIZE_GRIP_PILL_CLASS} />
    </div>
  )
}

/** Props accepted by {@link PlanDetailPane}. */
export interface PlanDetailPaneProps {
  /** Plan artifact to render in full Markdown. */
  readonly plan: Pick<SessionPlanItem, 'planId' | 'title' | 'plan' | 'status'>
  /** Disables execution when the operator is read-only. */
  readonly isReadOnly: boolean
  /** Disables execution while a turn submission is already in flight. */
  readonly isSubmitting: boolean
  /** Trigger single-use execution for the displayed plan. */
  readonly onExecutePlan: (planId: string) => void
  /** Close the plan pane (or return to conversation in companion mode). */
  readonly onClose: () => void
  /** Optional back action shown in compact companion in-pane mode (`← 返回对话`). */
  readonly onBack?: () => void
  /** Optional peer-pane resize width (px); omit when embedded inside `AgentCompanionPane`. */
  readonly widthPx?: number
  /** Optional resize callback paired with `widthPx`. */
  readonly onResizeWidthPx?: (nextWidthPx: number) => void
  /** Optional dragging state notifier paired with `widthPx`. */
  readonly onResizingChange?: (isResizing: boolean) => void
}

/**
 * Full-height right-side peer floating card displaying a single Markdown implementation plan
 * in real time, with status locking, copy button, and single-use `执行此计划` trigger.
 */
export function PlanDetailPane(props: PlanDetailPaneProps): JSX.Element {
  const { plan, widthPx, onResizeWidthPx } = props
  const canExecute = plan.status === PLAN_STATUS_PENDING && !props.isReadOnly && !props.isSubmitting

  const cardElement = (
    <aside
      data-testid={PLAN_DETAIL_PANE_TEST_ID}
      data-plan-id={plan.planId}
      data-plan-status={plan.status}
      aria-label={PLAN_PANE_ARIA_LABEL}
      className={RIGHT_PANE_CARD_CLASS}
    >
      <header className={HEADER_CLASS}>
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {props.onBack && (
            <StudioButton
              variant="ghost"
              size="xs"
              icon={ArrowLeft}
              data-testid={PLAN_PANE_BACK_BTN_TEST_ID}
              onClick={props.onBack}
            >
              {PLAN_PANE_BACK_LABEL}
            </StudioButton>
          )}
          <NotepadText className="h-4 w-4 shrink-0 text-[var(--studio-selenite)]" />
          <h2 className="text-xs font-semibold text-[var(--studio-ink-primary)] truncate">
            {plan.title}
          </h2>
          {plan.status !== PLAN_STATUS_EXECUTED && <PlanStatusBadge status={plan.status} />}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <PlanCopyButton markdown={plan.plan} size="md" />

          {plan.status === PLAN_STATUS_PENDING && (
            <StudioButton
              variant="primary"
              size="xs"
              icon={Play}
              data-testid={PLAN_PANE_EXECUTE_BTN_TEST_ID}
              disabled={!canExecute}
              onClick={() => props.onExecutePlan(plan.planId)}
            >
              {PLAN_PANE_EXECUTE_LABEL}
            </StudioButton>
          )}

          {plan.status === PLAN_STATUS_EXECUTED && (
            <PlanStatusBadge
              status={PLAN_STATUS_EXECUTED}
              testId={PLAN_PANE_EXECUTED_BADGE_TEST_ID}
            />
          )}

          <button
            type="button"
            aria-label={PLAN_PANE_CLOSE_ARIA_LABEL}
            title={PLAN_PANE_CLOSE_ARIA_LABEL}
            data-testid={PLAN_PANE_CLOSE_BTN_TEST_ID}
            onClick={props.onClose}
            className={ICON_BTN_CLASS}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto studio-scroll-stable px-5 py-4">
        {plan.plan.length > 0 ? (
          <AgentMarkdownContent text={plan.plan} />
        ) : (
          <p className="text-xs text-[var(--studio-ink-muted)]">{PLAN_STREAMING_PLACEHOLDER}</p>
        )}
      </div>
    </aside>
  )

  if (widthPx === undefined || onResizeWidthPx === undefined) {
    return cardElement
  }

  return (
    <div className={RIGHT_PANE_WRAPPER_CLASS}>
      <RightPaneResizeGutter
        widthPx={widthPx}
        ariaLabel={PLAN_PANE_RESIZE_ARIA_LABEL}
        testId={PLAN_PANE_RESIZE_HANDLE_TEST_ID}
        onResizeWidthPx={onResizeWidthPx}
        onResizingChange={props.onResizingChange}
      />
      {cardElement}
    </div>
  )
}
