import type { JSX, ReactNode } from 'react'
import { CelestialStarIcon } from './ColumbinaMotifs.tsx'
import { LunarDiamondDot, type LunarTone } from './LunarDiamondDot.tsx'
import { joinClassNames } from './ui-helpers.ts'

/** Semantic tone of a {@link StudioBadge}. */
export type StudioBadgeTone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'gilt'

const BADGE_STAR_SIZE_PX = 9
const BADGE_DOT_SIZE_PX = 5

const BADGE_BASE_CLASS =
  'inline-flex items-center gap-1.5 h-5 px-2 rounded-full border text-[11px] font-medium leading-none whitespace-nowrap'

const BADGE_TONE_CLASS: Readonly<Record<StudioBadgeTone, string>> = {
  neutral:
    'bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] border-[var(--studio-hairline)]',
  ok: 'bg-[var(--studio-ok-soft)] text-[var(--studio-ok)] border-[var(--studio-ok-border)]',
  warn: 'bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] border-[var(--studio-warn-border)]',
  danger:
    'bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] border-[var(--studio-danger-border)]',
  accent:
    'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] border-[var(--studio-accent-border)]',
  gilt: 'bg-[var(--studio-gilt-soft)] text-[var(--studio-gilt)] border-[var(--studio-gilt-border)]',
}

const DIAMOND_TONE_BY_BADGE_TONE: Readonly<Record<StudioBadgeTone, LunarTone>> = {
  neutral: 'idle',
  ok: 'ok',
  warn: 'warn',
  danger: 'danger',
  accent: 'accent',
  gilt: 'warn',
}

/** Props accepted by {@link StudioBadge}. */
export interface StudioBadgeProps {
  readonly tone?: StudioBadgeTone
  /** Renders a leading rotated diamond dot matching the badge tone. */
  readonly hasDot?: boolean
  /** Renders a leading four-point lunar star ornament (ideal for `gilt` / `accent` badges). */
  readonly hasStar?: boolean
  /** Gently breathes the leading diamond dot when live activity is underway. */
  readonly isBreathing?: boolean
  readonly className?: string
  readonly children: ReactNode
}

function renderBadgeOrnament(
  tone: StudioBadgeTone,
  hasStar: boolean,
  hasDot: boolean,
  isBreathing: boolean,
): JSX.Element | null {
  if (hasStar) {
    return <CelestialStarIcon sizePx={BADGE_STAR_SIZE_PX} className="text-current" />
  }
  if (hasDot) {
    return (
      <LunarDiamondDot
        tone={DIAMOND_TONE_BY_BADGE_TONE[tone]}
        sizePx={BADGE_DOT_SIZE_PX}
        isBreathing={isBreathing}
      />
    )
  }
  return null
}

/**
 * Refined status and metadata pill styled in porcelain, selenite, champagne gilt, or velvet
 * rose tones with optional diamond or lunar-star leading indicators.
 */
export function StudioBadge(props: StudioBadgeProps): JSX.Element {
  const {
    tone = 'neutral',
    hasStar = false,
    hasDot = false,
    isBreathing = false,
    className,
    children,
  } = props
  return (
    <span
      data-tone={tone}
      className={joinClassNames(BADGE_BASE_CLASS, BADGE_TONE_CLASS[tone], className)}
    >
      {renderBadgeOrnament(tone, hasStar, hasDot, isBreathing)}
      {children}
    </span>
  )
}
