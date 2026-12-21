import { ChevronDown } from 'lucide-react'
import type { JSX, Ref, SelectHTMLAttributes } from 'react'
import { hasExplicitWrapperSizing, joinClassNames } from './ui-helpers.ts'

/** Height/padding scale of a {@link StudioSelect}. */
export type StudioSelectSize = 'sm' | 'md'

const SELECT_SIZE_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  sm: 'h-8 text-xs',
  md: 'h-9 text-[13px]',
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
        className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-[var(--studio-ink-muted)]"
      />
    </div>
  )
}
