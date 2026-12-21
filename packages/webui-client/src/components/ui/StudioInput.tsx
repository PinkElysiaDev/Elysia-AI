import type { InputHTMLAttributes, JSX, ReactNode, Ref, TextareaHTMLAttributes } from 'react'
import { hasExplicitWrapperSizing, joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

const INPUT_BASE_CLASS = 'studio-input'
const MONO_FONT_CLASS = 'studio-mono'
const INPUT_WRAPPER_CLASS = 'relative flex min-w-0 items-center'
const LEADING_ICON_CLASS =
  'pointer-events-none absolute left-3 h-4 w-4 text-[var(--studio-ink-muted)]'
const TRAILING_SLOT_CLASS = 'absolute right-2 flex items-center'
const TEXTAREA_BASE_CLASS =
  'studio-input !h-auto min-h-[96px] py-2.5 text-[13px] leading-relaxed resize-y'

/** Height and typography scale of a {@link StudioInput}. */
export type StudioInputSize = 'xs' | 'sm' | 'md'

const INPUT_SIZE_CLASS: Readonly<Record<StudioInputSize, string>> = {
  xs: 'h-7 px-2.5 text-[11px]',
  sm: 'h-8 px-3 text-xs',
  md: 'h-9 px-3 text-[13px]',
}

/** Props accepted by {@link StudioInput}. */
export interface StudioInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /** Height and typography scale matching {@link StudioButton} and {@link StudioSelect}. */
  readonly size?: StudioInputSize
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
    size = 'md',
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
        INPUT_BASE_CLASS,
        INPUT_SIZE_CLASS[size],
        isMono && MONO_FONT_CLASS,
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
        INPUT_WRAPPER_CLASS,
        !hasExplicitWrapperSizing(wrapperClassName) && 'w-full',
        wrapperClassName,
      )}
    >
      {Icon !== undefined && <Icon className={LEADING_ICON_CLASS} />}
      {inputElement}
      {hasTrailing && <div className={TRAILING_SLOT_CLASS}>{trailing}</div>}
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
      className={joinClassNames(TEXTAREA_BASE_CLASS, isMono && MONO_FONT_CLASS, className)}
    />
  )
}
