import { X } from 'lucide-react'
import { type ClipboardEvent, type JSX, type KeyboardEvent, useMemo, useState } from 'react'
import { parseBulkChipTokens } from '../lib/filter-model.ts'
import { joinClassNames } from './ui/ui-helpers.ts'

const CLIPBOARD_TEXT_MIME = 'text'
const KEY_COMMIT_TOKEN = 'Enter'
const CHIP_PILL_CLASS =
  'inline-flex h-6 items-center gap-1 px-2 text-xs leading-none studio-mono rounded-[var(--studio-radius-xs)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const CHIP_CONTAINER_CLASS =
  'flex min-h-8 flex-wrap items-center gap-1 px-2 py-[3px] border border-[var(--studio-hairline-strong)] rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface)] shadow-[var(--studio-shadow-key)] transition-colors focus-within:border-[var(--studio-ink-muted)]'
const DRAFT_INPUT_BASE_CLASS =
  'flex-1 h-6 min-w-[120px] bg-transparent text-xs outline-none shadow-none focus:outline-none focus:shadow-none focus-visible:outline-none focus-visible:shadow-none px-1 text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)]'
const DRAFT_INPUT_MONO_CLASS = 'studio-mono'
const CHIP_REMOVE_BUTTON_CLASS = 'hover:text-[var(--studio-danger)] cursor-pointer'
const DUPLICATE_NOTICE_CLASS = 'text-[11px] text-[var(--studio-info)]'

/** Props accepted by {@link BulkChipInput}. */
export interface BulkChipInputProps {
  /** Current chip token list (coerced to strings for display and deduplication). */
  readonly values: readonly (string | number)[]
  /** Accessible label applied to the draft text input. */
  readonly inputAriaLabel: string
  /** Prefix used for each chip remove button (`<prefix><token>`). */
  readonly removeAriaLabelPrefix: string
  /** Placeholder shown when no tokens have been entered yet. */
  readonly emptyPlaceholder: string
  /** Placeholder shown after at least one token exists. */
  readonly filledPlaceholder: string
  /** Localized duplicate-skip feedback template receiving the skipped count. */
  readonly formatDuplicateHint: (duplicateCount: number) => string
  /** Whether to expose `role="status"` on the duplicate-skip feedback line. */
  readonly shouldAnnounceDuplicates?: boolean
  /** Optional class name forwarded to the root wrapper. */
  readonly className?: string
  /** Optional monospace class toggle for the input field. */
  readonly isInputMonospace?: boolean
  /** Disables chip removal and text entry when read-only. */
  readonly isReadOnly: boolean
  /** Callback invoked with the deduplicated next string token array. */
  readonly onChange: (nextValues: readonly string[]) => void
}

function ChipPill(props: {
  readonly token: string
  readonly removeAriaLabel: string
  readonly isReadOnly: boolean
  readonly onRemove: () => void
}): JSX.Element {
  return (
    <span data-chip-value={props.token} className={CHIP_PILL_CLASS}>
      {props.token}
      {!props.isReadOnly && (
        <button
          type="button"
          aria-label={props.removeAriaLabel}
          onClick={props.onRemove}
          className={CHIP_REMOVE_BUTTON_CLASS}
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </span>
  )
}

/**
 * Bulk-paste token chip editor supporting English/Chinese commas, semicolons, whitespace,
 * and newlines with automatic deduplication and inline duplicate feedback.
 */
export function BulkChipInput(props: BulkChipInputProps): JSX.Element {
  const [draftToken, setDraftToken] = useState('')
  const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null)
  const stringValues = useMemo(() => props.values.map(String), [props.values])
  const hasDraftToken = draftToken.trim().length > 0

  const commitRawText = (rawText: string): void => {
    const parsedTokens = parseBulkChipTokens(rawText, stringValues)
    setDuplicateNotice(
      parsedTokens.duplicates.length > 0
        ? props.formatDuplicateHint(parsedTokens.duplicates.length)
        : null,
    )
    if (parsedTokens.added.length > 0) props.onChange(parsedTokens.nextValues)
    setDraftToken('')
  }

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pastedText = event.clipboardData.getData(CLIPBOARD_TEXT_MIME)
    if (!pastedText) return
    event.preventDefault()
    commitRawText(pastedText)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== KEY_COMMIT_TOKEN || !hasDraftToken) return
    event.preventDefault()
    commitRawText(draftToken)
  }

  const handleBlur = (): void => {
    if (hasDraftToken) commitRawText(draftToken)
  }

  const inputPlaceholder =
    stringValues.length === 0 ? props.emptyPlaceholder : props.filledPlaceholder

  return (
    <div className={joinClassNames('space-y-1.5', props.className)}>
      <div className={CHIP_CONTAINER_CLASS}>
        {stringValues.map((token) => (
          <ChipPill
            key={token}
            token={token}
            removeAriaLabel={`${props.removeAriaLabelPrefix}${token}`}
            isReadOnly={props.isReadOnly}
            onRemove={() =>
              props.onChange(stringValues.filter((existingToken) => existingToken !== token))
            }
          />
        ))}
        {!props.isReadOnly && (
          <input
            type="text"
            aria-label={props.inputAriaLabel}
            value={draftToken}
            onChange={(event) => setDraftToken(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            onBlur={handleBlur}
            placeholder={inputPlaceholder}
            className={joinClassNames(
              DRAFT_INPUT_BASE_CLASS,
              props.isInputMonospace && DRAFT_INPUT_MONO_CLASS,
            )}
          />
        )}
      </div>
      {duplicateNotice && (
        <div
          role={props.shouldAnnounceDuplicates ? 'status' : undefined}
          className={DUPLICATE_NOTICE_CLASS}
        >
          {duplicateNotice}
        </div>
      )}
    </div>
  )
}
