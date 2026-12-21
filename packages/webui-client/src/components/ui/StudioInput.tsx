import type { InputHTMLAttributes, JSX, ReactNode, Ref, TextareaHTMLAttributes } from 'react'
import { hasExplicitWrapperSizing, joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

const TEXTAREA_BASE_CLASS = 'studio-input !h-auto min-h-[96px] py-2.5 leading-relaxed resize-y'

/** Props accepted by {@link StudioInput}. */
export interface StudioInputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Optional leading icon rendered inside the input frame. */
  readonly icon?: StudioIconComponent
  /** Optional trailing slot (action button, unit, status indicator). */
  readonly trailing?: ReactNode
  readonly isMono?: boolean
  readonly testId?: string
  readonly wrapperClassName?: string
  readonly ref?: Ref<HTMLInputElement>
}

/**
 * Unified text, number, or password input styled with raised porcelain/selenite chrome
 * and the champagne-rose focus ring.
 */
export function StudioInput(props: StudioInputProps): JSX.Element {
  const {
    icon: Icon,
    trailing,
    isMono = false,
    testId,
    wrapperClassName,
    className,
    ...inputProps
  } = props

  const hasIcon = Icon !== undefined
  const hasTrailing = trailing !== undefined
  const inputElement = (
    <input
      {...inputProps}
      data-testid={testId}
      className={joinClassNames(
        'studio-input',
        isMono && 'studio-mono',
        hasIcon && 'pl-9',
        hasTrailing && 'pr-9',
        className,
      )}
    />
  )

  if (!hasIcon && !hasTrailing) return inputElement

  return (
    <div
      className={joinClassNames(
        'relative flex min-w-0 items-center',
        !hasExplicitWrapperSizing(wrapperClassName) && 'w-full',
        wrapperClassName,
      )}
    >
      {Icon !== undefined && (
        <Icon className="pointer-events-none absolute left-3 h-4 w-4 text-[var(--studio-ink-muted)]" />
      )}
      {inputElement}
      {hasTrailing && <div className="absolute right-2 flex items-center">{trailing}</div>}
    </div>
  )
}

/** Props accepted by {@link StudioTextarea}. */
export interface StudioTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  readonly isMono?: boolean
  readonly testId?: string
  readonly ref?: Ref<HTMLTextAreaElement>
}

/**
 * Unified multi-line text input sharing the exact border, shadow, and focus grammar of
 * {@link StudioInput} with comfortable reading line-height.
 */
export function StudioTextarea(props: StudioTextareaProps): JSX.Element {
  const { isMono = false, testId, className, ...textareaProps } = props
  return (
    <textarea
      {...textareaProps}
      data-testid={testId}
      className={joinClassNames(TEXTAREA_BASE_CLASS, isMono && 'studio-mono', className)}
    />
  )
}
