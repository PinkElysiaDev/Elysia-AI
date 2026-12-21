import type { JSX } from 'react'
import { joinClassNames } from './ui-helpers.ts'

/** Semantic tone of a {@link LunarDiamondDot}. */
export type LunarTone = 'ok' | 'warn' | 'danger' | 'idle' | 'accent' | 'pulse'

const DEFAULT_DIAMOND_SIZE_PX = 6

const TONE_CLASS: Readonly<Record<LunarTone, string>> = {
  ok: 'bg-[var(--studio-ok)] shadow-[0_0_0_3px_var(--studio-ok-soft)]',
  warn: 'bg-[var(--studio-warn)] shadow-[0_0_0_3px_var(--studio-warn-soft)]',
  danger: 'bg-[var(--studio-danger)] shadow-[0_0_0_3px_var(--studio-danger-soft)]',
  idle: 'bg-[var(--studio-ink-faint)]',
  accent: 'bg-[var(--studio-accent)] shadow-[0_0_0_3px_var(--studio-accent-soft)]',
  pulse: 'bg-[var(--studio-pulse)] shadow-[0_0_0_3px_var(--studio-pulse-soft)]',
}

/** Props accepted by {@link LunarDiamondDot}. */
export interface LunarDiamondDotProps {
  readonly tone: LunarTone
  /** Gently breathes to signal live activity (streaming, pending approval). */
  readonly isBreathing?: boolean
  /** Screen-reader text; omit when the adjacent label already conveys the state. */
  readonly label?: string
  readonly sizePx?: number
  readonly className?: string
}

/**
 * Rotated micro-diamond status node echoing the faceted crystal wings — the Studio's only
 * status indicator shape (replaces round dots everywhere).
 */
export function LunarDiamondDot(props: LunarDiamondDotProps): JSX.Element {
  const sizePx = props.sizePx ?? DEFAULT_DIAMOND_SIZE_PX
  return (
    <>
      <span
        aria-hidden
        data-tone={props.tone}
        style={{ width: sizePx, height: sizePx }}
        className={joinClassNames(
          'inline-block shrink-0 rotate-45 rounded-[1px]',
          TONE_CLASS[props.tone],
          props.isBreathing && 'studio-breathing',
          props.className,
        )}
      />
      {props.label !== undefined && <span className="sr-only">{props.label}</span>}
    </>
  )
}
