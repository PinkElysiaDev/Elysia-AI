import { ChevronDown } from 'lucide-react'
import type { JSX, Ref, SelectHTMLAttributes } from 'react'
import { hasExplicitWrapperSizing, joinClassNames } from './ui-helpers.ts'

/** Height/padding scale of a {@link StudioSelect}. */
export type StudioSelectSize = 'xs' | 'sm' | 'md'

const SELECT_SIZE_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'h-7 pl-2.5 pr-7 text-xs',
  sm: 'h-8 pl-2.5 pr-7 text-xs',
  md: 'h-9 text-[13px]',
}

const SELECT_CHEVRON_OFFSET_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'right-2',
  sm: 'right-2',
  md: 'right-2.5',
}

/** Props accepted by {@link StudioSelect}. */
export interface StudioSelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  readonly size?: StudioSelectSize
  readonly isMono?: boolean
  readonly testId?: string
  readonly wrapperClassName?: string
  readonly ref?: Ref<HTMLSelectElement>
}

/**
 * Unified native `<select>` wrapped in faceted porcelain/selenite chrome with a custom
 * chevron indicator. Preserves native `<option>`/`<optgroup>` markup and standard change events.
 */
export function StudioSelect(props: StudioSelectProps): JSX.Element {
  const {
    size = 'md',
    isMono = false,
    testId,
    wrapperClassName,
    className,
    children,
    ...selectProps
  } = props

  return (
    <div
      className={joinClassNames(
        'relative inline-flex min-w-0 items-center',
        !hasExplicitWrapperSizing(wrapperClassName) && 'w-full',
        wrapperClassName,
      )}
    >
      <select
        {...selectProps}
        data-testid={testId}
        className={joinClassNames(
          'studio-select',
          SELECT_SIZE_CLASS[size],
          isMono && 'studio-mono',
          className,
        )}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className={joinClassNames(
          'pointer-events-none absolute h-3.5 w-3.5 text-[var(--studio-ink-muted)]',
          SELECT_CHEVRON_OFFSET_CLASS[size],
        )}
      />
    </div>
  )
}
