import type { ControlPlaneInboxMode, ControlPlaneReasoningEffort } from '@elysia-ai/webui/contracts'
import { Send, SlidersHorizontal, Square } from 'lucide-react'
import { type JSX, type KeyboardEvent, useRef, useState } from 'react'
import { StudioButton, StudioSelect, type StudioSelectOptionItem } from '../ui/index.ts'
import { DEFAULT_INBOX_MODE, STEER_INBOX_MODE } from './agent-session-tuning.ts'

const MIN_COMPOSER_ROWS = 1
const MAX_COMPOSER_ROWS = 8
const DEFAULT_LINE_HEIGHT_PX = 22
const MAX_COMPOSER_HEIGHT_PX = MAX_COMPOSER_ROWS * DEFAULT_LINE_HEIGHT_PX
const AUTO_HEIGHT_CSS = 'auto'
const SUBMIT_KEY = 'Enter'

const COMPOSER_DOCK_TEST_ID = 'agent-composer-dock'
const COMPOSER_TUNING_BTN_TEST_ID = 'composer-open-tuning-btn'
const ACTIVE_PLACEHOLDER = '给智能体发消息，Enter 发送，Shift+Enter 换行'
const READ_ONLY_PLACEHOLDER = '只读模式下不可发送消息'
const COMPOSER_ARIA_LABEL = '对话输入框'
const STOP_STREAMING_LABEL = '停止'
const SEND_MESSAGE_ARIA_LABEL = '发送'
const QUICK_REASONING_ARIA_LABEL = '快速切换思考深度'
const DEFAULT_TUNING_BUTTON_LABEL = '会话参数'
const FOLLOWUP_MODE_LABEL = '队列追加'
const STEER_MODE_LABEL = '即时插话'

const QUICK_REASONING_OPTIONS: readonly StudioSelectOptionItem[] = [
  { value: '', label: '思考: 默认' },
  { value: 'off', label: '思考: 关闭' },
  { value: 'low', label: '思考: 低' },
  { value: 'medium', label: '思考: 中' },
  { value: 'high', label: '思考: 高' },
]

const INBOX_TOGGLE_OPTIONS: readonly {
  readonly value: ControlPlaneInboxMode
  readonly label: string
  readonly activeClass: string
}[] = [
  {
    value: DEFAULT_INBOX_MODE,
    label: FOLLOWUP_MODE_LABEL,
    activeClass:
      'bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] font-medium shadow-[var(--studio-shadow-key)]',
  },
  {
    value: STEER_INBOX_MODE,
    label: STEER_MODE_LABEL,
    activeClass:
      'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium shadow-[var(--studio-shadow-key)]',
  },
]

const DOCK_CAPSULE_BASE_CLASS =
  'max-w-3xl mx-auto flex items-end gap-2 p-2 rounded-[var(--studio-radius-lg)] bg-[var(--studio-surface)] border shadow-[var(--studio-shadow-crystal)] transition-colors'
const DOCK_FOCUSED_BORDER_CLASS = 'border-[var(--studio-ink-muted)]'
const DOCK_IDLE_BORDER_CLASS = 'border-[var(--studio-hairline-strong)]'
const COMPOSER_TEXTAREA_CLASS =
  'flex-1 resize-none min-h-9 px-2.5 py-[7px] text-sm leading-[22px] bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] outline-none focus:outline-none focus:shadow-none'
const ACTIVE_TUNING_BUTTON_CLASS =
  'text-[var(--studio-accent-ink)] bg-[var(--studio-accent-soft)] hover:bg-[var(--studio-accent-soft)]'
const INBOX_TOGGLE_BUTTON_BASE_CLASS =
  'rounded-[var(--studio-radius-xs)] px-2 py-0.5 cursor-pointer transition-colors'
const INBOX_TOGGLE_IDLE_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]'

function computeRowsForText(draftText: string): number {
  const lineCount = draftText.split('\n').length
  return Math.min(MAX_COMPOSER_ROWS, Math.max(MIN_COMPOSER_ROWS, lineCount))
}

function resizeComposerTextarea(textarea: HTMLTextAreaElement): void {
  textarea.style.height = AUTO_HEIGHT_CSS
  const lineHeightPx =
    Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || DEFAULT_LINE_HEIGHT_PX
  const maxHeightPx = lineHeightPx * MAX_COMPOSER_ROWS
  textarea.style.height = `${String(Math.min(textarea.scrollHeight, maxHeightPx))}px`
}

/** Props accepted by {@link AgentComposerDock}. */
export interface AgentComposerDockProps {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly onSendMessage: (text: string) => void
  readonly onStopStreaming: () => void
  readonly reasoningEffort?: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort?: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode?: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly tuningSummary?: string | null
  readonly activeOverrideCount?: number
  readonly onOpenTuning?: () => void
}

function ComposerTuningSubBar(props: {
  readonly isReadOnly: boolean
  readonly isStreaming: boolean
  readonly reasoningEffort: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort?: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly tuningSummary?: string | null
  readonly activeOverrideCount: number
  readonly onOpenTuning?: () => void
}): JSX.Element {
  const { onChangeReasoningEffort, onChangeInboxMode, onOpenTuning } = props

  return (
    <div className="max-w-3xl mx-auto flex flex-wrap items-center justify-between gap-2 px-1">
      <div className="flex items-center gap-1.5 min-w-0">
        {onChangeReasoningEffort && (
          <StudioSelect
            size="xs"
            aria-label={QUICK_REASONING_ARIA_LABEL}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto"
            options={QUICK_REASONING_OPTIONS}
            value={props.reasoningEffort}
            onValueChange={(nextValue) =>
              onChangeReasoningEffort(nextValue as '' | ControlPlaneReasoningEffort)
            }
          />
        )}
        {onOpenTuning && (
          <StudioButton
            variant="ghost"
            size="xs"
            icon={SlidersHorizontal}
            data-testid={COMPOSER_TUNING_BTN_TEST_ID}
            onClick={onOpenTuning}
            className={props.activeOverrideCount > 0 ? ACTIVE_TUNING_BUTTON_CLASS : undefined}
          >
            <span className="truncate max-w-[260px]">
              {props.tuningSummary ?? DEFAULT_TUNING_BUTTON_LABEL}
            </span>
          </StudioButton>
        )}
      </div>

      {props.isStreaming && !props.isReadOnly && onChangeInboxMode && (
        <div className="inline-flex items-center rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-0.5 text-[11px]">
          {INBOX_TOGGLE_OPTIONS.map((option) => {
            const isSelected = props.inboxMode === option.value
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={isSelected}
                onClick={() => onChangeInboxMode(option.value)}
                className={`${INBOX_TOGGLE_BUTTON_BASE_CLASS} ${
                  isSelected ? option.activeClass : INBOX_TOGGLE_IDLE_CLASS
                }`}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Floating composer capsule with auto-growing textarea (1–8 rows), exact 36px baseline alignment,
 * primary icon send action, and an abort control when a turn is actively streaming.
 *
 * @param props - Composer read-only/streaming state and send/stop callbacks.
 * @returns Floating composer dock element.
 */
export function AgentComposerDock(props: AgentComposerDockProps): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const [isFocused, setIsFocused] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const canSend = !props.isReadOnly && !props.isSubmitting && draftText.trim().length > 0
  const rowCount = computeRowsForText(draftText)
  const dockBorderClass = isFocused ? DOCK_FOCUSED_BORDER_CLASS : DOCK_IDLE_BORDER_CLASS
  const shouldShowTuningSubBar =
    props.onOpenTuning !== undefined || props.onChangeReasoningEffort !== undefined

  const submitMessage = (): void => {
    if (!canSend) return
    props.onSendMessage(draftText.trim())
    setDraftText('')
    if (textareaRef.current) {
      textareaRef.current.style.height = AUTO_HEIGHT_CSS
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== SUBMIT_KEY || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submitMessage()
  }

  const handleDraftChange = (nextDraftText: string): void => {
    setDraftText(nextDraftText)
    if (textareaRef.current) {
      resizeComposerTextarea(textareaRef.current)
    }
  }

  return (
    <div className="px-4 sm:px-6 pb-4 pt-2 shrink-0 space-y-1.5">
      <div
        data-testid={COMPOSER_DOCK_TEST_ID}
        data-active={isFocused ? 'true' : undefined}
        className={`${DOCK_CAPSULE_BASE_CLASS} ${dockBorderClass}`}
      >
        <textarea
          ref={textareaRef}
          aria-label={COMPOSER_ARIA_LABEL}
          disabled={props.isReadOnly}
          value={draftText}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onChange={(event) => handleDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={rowCount}
          placeholder={props.isReadOnly ? READ_ONLY_PLACEHOLDER : ACTIVE_PLACEHOLDER}
          style={{ maxHeight: MAX_COMPOSER_HEIGHT_PX }}
          className={COMPOSER_TEXTAREA_CLASS}
        />
        <div className="flex items-center gap-1.5 shrink-0">
          {props.isStreaming && !props.isReadOnly && (
            <StudioButton
              variant="danger-ghost"
              size="md"
              icon={Square}
              isLoading={props.isCancelling}
              onClick={props.onStopStreaming}
            >
              {STOP_STREAMING_LABEL}
            </StudioButton>
          )}
          <StudioButton
            variant="primary"
            size="md"
            isIconOnly
            icon={Send}
            aria-label={SEND_MESSAGE_ARIA_LABEL}
            disabled={!canSend}
            isLoading={props.isSubmitting}
            onClick={submitMessage}
          />
        </div>
      </div>

      {shouldShowTuningSubBar && (
        <ComposerTuningSubBar
          isReadOnly={props.isReadOnly}
          isStreaming={props.isStreaming}
          reasoningEffort={props.reasoningEffort ?? ''}
          onChangeReasoningEffort={props.onChangeReasoningEffort}
          inboxMode={props.inboxMode ?? DEFAULT_INBOX_MODE}
          onChangeInboxMode={props.onChangeInboxMode}
          tuningSummary={props.tuningSummary}
          activeOverrideCount={props.activeOverrideCount ?? 0}
          onOpenTuning={props.onOpenTuning}
        />
      )}
    </div>
  )
}
