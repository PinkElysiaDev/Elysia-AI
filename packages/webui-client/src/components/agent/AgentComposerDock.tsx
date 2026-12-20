import { Send, Square } from 'lucide-react'
import { type JSX, type KeyboardEvent, useRef, useState } from 'react'
import { StudioButton } from '../ui/index.ts'

const MIN_COMPOSER_ROWS = 1
const MAX_COMPOSER_ROWS = 8
const DEFAULT_LINE_HEIGHT_PX = 22
const MAX_LINE_HEIGHT_PX = 24
const MAX_COMPOSER_HEIGHT_PX = MAX_COMPOSER_ROWS * MAX_LINE_HEIGHT_PX
const ACTIVE_PLACEHOLDER = '给智能体发消息，Enter 发送，Shift+Enter 换行'
const READ_ONLY_PLACEHOLDER = '只读模式下不可发送消息'

function computeRowsForText(value: string): number {
  const lineCount = value.split('\n').length
  return Math.min(MAX_COMPOSER_ROWS, Math.max(MIN_COMPOSER_ROWS, lineCount))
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
 * Floating glass composer dock with taut filament top highlight, auto-growing textarea (1–8 rows),
 * primary icon send action, and an abort control when a turn is actively streaming.
 */
export function AgentComposerDock(props: AgentComposerDockProps): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const [isFocused, setIsFocused] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const canSend = !props.isReadOnly && !props.isSubmitting && draftText.trim().length > 0
  const rowCount = computeRowsForText(draftText)

  const submitMessage = (): void => {
    if (!canSend) return
    props.onSendMessage(draftText.trim())
    setDraftText('')
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submitMessage()
  }

  const handleChange = (value: string): void => {
    setDraftText(value)
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    const lineHeightPx =
      Number.parseFloat(window.getComputedStyle(element).lineHeight) || DEFAULT_LINE_HEIGHT_PX
    const maxHeightPx = lineHeightPx * MAX_COMPOSER_ROWS
    element.style.height = `${String(Math.min(element.scrollHeight, maxHeightPx))}px`
  }

  return (
    <div className="px-4 sm:px-6 pb-4 pt-2 shrink-0">
      <div
        data-testid="agent-composer-dock"
        data-active={isFocused ? 'true' : undefined}
        className="studio-glass studio-filament-top max-w-3xl mx-auto flex items-end gap-2 p-2.5 rounded-[var(--studio-radius-lg)] border border-[var(--studio-hairline)] shadow-[var(--studio-shadow-crystal)]"
      >
        <textarea
          ref={textareaRef}
          aria-label="对话输入框"
          disabled={props.isReadOnly}
          value={draftText}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onChange={(event) => handleChange(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={rowCount}
          placeholder={props.isReadOnly ? READ_ONLY_PLACEHOLDER : ACTIVE_PLACEHOLDER}
          style={{ maxHeight: MAX_COMPOSER_HEIGHT_PX }}
          className="flex-1 resize-none px-2 py-1.5 text-sm leading-relaxed bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] outline-none"
        />
        <div className="flex items-center gap-1.5 shrink-0 pb-0.5">
          {props.isStreaming && !props.isReadOnly && (
            <StudioButton
              variant="danger-ghost"
              size="sm"
              icon={Square}
              isLoading={props.isCancelling}
              onClick={props.onStopStreaming}
            >
              停止
            </StudioButton>
          )}
          <StudioButton
            variant="primary"
            size="md"
            isIconOnly
            icon={Send}
            aria-label="发送"
            disabled={!canSend}
            isLoading={props.isSubmitting}
            onClick={submitMessage}
          />
        </div>
      </div>
    </div>
  )
}
