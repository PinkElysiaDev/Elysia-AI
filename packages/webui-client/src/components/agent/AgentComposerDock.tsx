import { Send, Square } from 'lucide-react'
import { type JSX, type KeyboardEvent, useRef, useState } from 'react'
import { StudioButton } from '../ui/index.ts'

const MIN_COMPOSER_ROWS = 1
const MAX_COMPOSER_ROWS = 8
const DEFAULT_LINE_HEIGHT_PX = 22
const MAX_COMPOSER_HEIGHT_PX = MAX_COMPOSER_ROWS * DEFAULT_LINE_HEIGHT_PX
const AUTO_HEIGHT_CSS = 'auto'
const SUBMIT_KEY = 'Enter'

const ACTIVE_PLACEHOLDER = '给智能体发消息，Enter 发送，Shift+Enter 换行'
const READ_ONLY_PLACEHOLDER = '只读模式下不可发送消息'
const COMPOSER_ARIA_LABEL = '对话输入框'
const STOP_STREAMING_LABEL = '停止'
const SEND_MESSAGE_ARIA_LABEL = '发送'

const DOCK_CAPSULE_BASE_CLASS =
  'max-w-3xl mx-auto flex items-end gap-2 p-2 rounded-[var(--studio-radius-lg)] bg-[var(--studio-surface)] border shadow-[var(--studio-shadow-crystal)] transition-colors'
const DOCK_FOCUSED_BORDER_CLASS = 'border-[var(--studio-ink-muted)]'
const DOCK_IDLE_BORDER_CLASS = 'border-[var(--studio-hairline-strong)]'
const COMPOSER_TEXTAREA_CLASS =
  'flex-1 resize-none min-h-9 px-2.5 py-[7px] text-sm leading-[22px] bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] outline-none focus:outline-none focus:shadow-none'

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
    <div className="px-4 sm:px-6 pb-4 pt-2 shrink-0">
      <div
        data-testid="agent-composer-dock"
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
    </div>
  )
}
