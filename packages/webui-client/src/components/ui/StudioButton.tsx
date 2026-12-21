import { Loader2 } from 'lucide-react'
import type { ButtonHTMLAttributes, JSX, ReactNode, Ref } from 'react'
import { joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

/** Visual intent of a {@link StudioButton}. */
export type StudioButtonVariant =
  | 'primary'
  | 'crest'
  | 'secondary'
  | 'ghost'
  | 'danger'
  | 'danger-ghost'

/** Height/padding scale of a {@link StudioButton}. */
export type StudioButtonSize = 'xs' | 'sm' | 'md' | 'lg'

const BASE_CLASS =
  'studio-press inline-flex items-center justify-center gap-1.5 shrink-0 font-medium whitespace-nowrap select-none rounded-[var(--studio-radius-sm)] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed'

const VARIANT_CLASS: Readonly<Record<StudioButtonVariant, string>> = {
  primary:
    'bg-[var(--studio-accent-solid)] text-[var(--studio-accent-on-solid)] border border-[var(--studio-hairline-strong)] shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_2px_rgba(14,18,36,0.18)] hover:bg-[var(--studio-accent-solid-hover)]',
  crest:
    'bg-[var(--studio-crest-solid)] text-white border border-[var(--studio-crest-border)] shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_2px_8px_-2px_rgba(158,42,91,0.34)] hover:bg-[var(--studio-crest-hover)]',
  secondary:
    'bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] border border-[var(--studio-hairline-strong)] shadow-[var(--studio-shadow-key)] hover:border-[var(--studio-accent-border)] hover:bg-[var(--studio-surface-hover)]',
  ghost:
    'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]',
  danger:
    'bg-[var(--studio-danger-solid)] text-white border border-transparent shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] hover:opacity-92',
  'danger-ghost': 'text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)]',
}

const SIZE_CLASS: Readonly<Record<StudioButtonSize, string>> = {
  xs: 'h-7 px-2.5 text-[11px]',
  sm: 'h-8 px-3 text-xs',
  md: 'h-9 px-4 text-[13px]',
  lg: 'h-10 px-5 text-sm',
}

const ICON_ONLY_SIZE_CLASS: Readonly<Record<StudioButtonSize, string>> = {
  xs: 'h-7 w-7',
  sm: 'h-8 w-8',
  md: 'h-9 w-9',
  lg: 'h-10 w-10',
}

const ICON_SIZE_CLASS: Readonly<Record<StudioButtonSize, string>> = {
  xs: 'w-3 h-3',
  sm: 'w-3.5 h-3.5',
  md: 'w-3.5 h-3.5',
  lg: 'w-4 h-4',
}

/**
 * Build the class list of a Studio button so non-`<button>` elements (links, labels) can
 * share the exact same look.
 *
 * @param variant - Visual intent.
 * @param size - Height/padding scale.
 * @param isIconOnly - Render as a square icon button.
 * @returns Space-separated Tailwind class list.
 */
export function studioButtonClass(
  variant: StudioButtonVariant = 'secondary',
  size: StudioButtonSize = 'md',
  isIconOnly = false,
): string {
  const sizeClass = isIconOnly ? ICON_ONLY_SIZE_CLASS[size] : SIZE_CLASS[size]
  return `${BASE_CLASS} ${VARIANT_CLASS[variant]} ${sizeClass}`
}

/** Props accepted by {@link StudioButton}. */
export interface StudioButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: StudioButtonVariant
  readonly size?: StudioButtonSize
  /** Leading icon; replaced by a spinner while `isLoading`. */
  readonly icon?: StudioIconComponent
  /** Square icon-only button; `aria-label` becomes mandatory for accessibility. */
  readonly isIconOnly?: boolean
  /** Shows a spinner and disables the button while an async action runs. */
  readonly isLoading?: boolean
  readonly children?: ReactNode
  readonly ref?: Ref<HTMLButtonElement>
}

function renderLeadingIcon(
  isLoading: boolean,
  Icon: StudioIconComponent | undefined,
  iconClass: string,
): JSX.Element | null {
  if (isLoading) return <Loader2 className={`${iconClass} animate-spin`} />
  if (Icon !== undefined) return <Icon className={iconClass} />
  return null
}

/**
 * The single button primitive of the Studio: every primary, secondary, ghost and danger
 * action in the console renders through it so hover, press and focus feel identical.
 */
export function StudioButton(props: StudioButtonProps): JSX.Element {
  const {
    variant = 'secondary',
    size = 'md',
    icon: Icon,
    isIconOnly = false,
    isLoading = false,
    className,
    children,
    disabled = false,
    type = 'button',
    ...buttonProps
  } = props
  return (
    <button
      {...buttonProps}
      type={type}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      className={joinClassNames(studioButtonClass(variant, size, isIconOnly), className)}
    >
      {renderLeadingIcon(isLoading, Icon, ICON_SIZE_CLASS[size])}
      {children}
    </button>
  )
}
