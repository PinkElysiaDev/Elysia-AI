import type { CSSProperties, JSX } from 'react'
import { joinClassNames } from './ui-helpers.ts'

const DEFAULT_STAR_SIZE_PX = 12
const DEFAULT_DIVIDER_STAR_SIZE_PX = 10
const CELESTIAL_STAR_VIEW_BOX = '0 0 24 24'
const CELESTIAL_STAR_PATH =
  'M12 1.5C12.35 7.4 16.6 11.65 22.5 12C16.6 12.35 12.35 16.6 12 22.5C11.65 16.6 7.4 12.35 1.5 12C7.4 11.65 11.65 7.4 12 1.5Z'

const LEFT_FILIGREE_RULE_STYLE: CSSProperties = {
  background:
    'linear-gradient(90deg, transparent 0%, var(--studio-filament-gilt) 75%, var(--studio-accent-border) 100%)',
}

const RIGHT_FILIGREE_RULE_STYLE: CSSProperties = {
  background:
    'linear-gradient(90deg, var(--studio-accent-border) 0%, var(--studio-filament-gilt) 25%, transparent 100%)',
}

const SERAPHIM_VIEW_BOX = '0 0 800 440'
const SERAPHIM_HALO_CENTER_X = 400
const SERAPHIM_HALO_CENTER_Y = 220
const SERAPHIM_HALO_RADIUS = 152
const CRESCENT_HALO_PATH = 'M400 72 A148 148 0 1 1 295.4 324.6 A142 142 0 1 0 400 72 Z'
const OUTER_DIAMOND_PATH = 'M400 132 L454 220 L400 308 L346 220 Z'
const INNER_DIAMOND_PATH = 'M400 164 L434 220 L400 276 L366 220 Z'
const CENTER_STAR_PATH =
  'M400 198 C401.2 212 408 218.8 422 220 C408 221.2 401.2 228 400 242 C398.8 228 392 221.2 378 220 C392 218.8 398.8 212 400 198 Z'

interface HarpStringLine {
  readonly id: string
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly strokeOpacity?: number
}

const HARP_STRING_LINES: readonly HarpStringLine[] = [
  { id: 'diag-tl-br-outer', x1: 70, y1: 74, x2: 730, y2: 366 },
  { id: 'diag-tl-br-inner', x1: 120, y1: 28, x2: 680, y2: 412 },
  { id: 'diag-tr-bl-outer', x1: 730, y1: 74, x2: 70, y2: 366 },
  { id: 'diag-tr-bl-inner', x1: 680, y1: 28, x2: 120, y2: 412 },
  { id: 'axis-vertical', x1: 400, y1: 16, x2: 400, y2: 424, strokeOpacity: 0.7 },
]

const WING_FACET_PATHS: readonly { readonly id: string; readonly d: string }[] = [
  { id: 'upper-left', d: 'M368 208 L180 96 L232 168 L352 218 Z' },
  { id: 'upper-right', d: 'M432 208 L620 96 L568 168 L448 218 Z' },
  { id: 'middle-left', d: 'M358 224 L118 198 L194 252 L348 238 Z' },
  { id: 'middle-right', d: 'M442 224 L682 198 L606 252 L452 238 Z' },
  { id: 'lower-left', d: 'M372 242 L204 334 L274 344 L382 254 Z' },
  { id: 'lower-right', d: 'M428 242 L596 334 L526 344 L418 254 Z' },
]

const WING_TIP_STARS: readonly {
  readonly id: string
  readonly cx: number
  readonly cy: number
  readonly r: number
}[] = [
  { id: 'upper-left-tip', cx: 180, cy: 96, r: 2.5 },
  { id: 'upper-right-tip', cx: 620, cy: 96, r: 2.5 },
  { id: 'lower-left-tip', cx: 204, cy: 334, r: 2 },
  { id: 'lower-right-tip', cx: 596, cy: 334, r: 2 },
]

/** Visual placement mode of {@link SeraphimWatermark}. */
export type SeraphimWatermarkVariant = 'center' | 'header'

const RADIAL_MASK_BY_VARIANT: Readonly<Record<SeraphimWatermarkVariant, CSSProperties>> = {
  center: {
    maskImage: 'radial-gradient(60% 60% at 50% 48%, black 18%, transparent 100%)',
    WebkitMaskImage: 'radial-gradient(60% 60% at 50% 48%, black 18%, transparent 100%)',
  },
  header: {
    maskImage: 'radial-gradient(56% 110% at 88% 12%, black 10%, transparent 100%)',
    WebkitMaskImage: 'radial-gradient(56% 110% at 88% 12%, black 10%, transparent 100%)',
  },
}

const POSITION_CLASS_BY_VARIANT: Readonly<Record<SeraphimWatermarkVariant, string>> = {
  center: 'pointer-events-none absolute inset-0 flex items-center justify-center',
  header: 'pointer-events-none absolute -top-12 -right-8 w-[520px] max-w-[90%] h-[280px]',
}

const PRESERVE_ASPECT_BY_VARIANT: Readonly<Record<SeraphimWatermarkVariant, string>> = {
  center: 'xMidYMid meet',
  header: 'xMaxYMin slice',
}

/** Props accepted by {@link CelestialStarIcon}. */
export interface CelestialStarIconProps {
  /** Edge size of the square SVG viewport in pixels. */
  readonly sizePx?: number
  readonly className?: string
}

/**
 * Slender four-point lunar star ornament echoing Columbina's serene nocturnal motif.
 * Used as a classical editorial marker in section headers, dividers, and empty states.
 */
export function CelestialStarIcon(props: CelestialStarIconProps): JSX.Element {
  const sizePx = props.sizePx ?? DEFAULT_STAR_SIZE_PX
  return (
    <svg
      aria-hidden
      width={sizePx}
      height={sizePx}
      viewBox={CELESTIAL_STAR_VIEW_BOX}
      fill="none"
      className={joinClassNames('shrink-0 text-[var(--studio-gilt)]', props.className)}
    >
      <path d={CELESTIAL_STAR_PATH} fill="currentColor" />
    </svg>
  )
}

/** Props accepted by {@link CelestialFiligreeDivider}. */
export interface CelestialFiligreeDividerProps {
  /** When `false`, renders a pure tapering gilt-and-rose rule without the centered star. */
  readonly hasStar?: boolean
  readonly starSizePx?: number
  readonly className?: string
}

/**
 * Horizontal gossamer champagne-gold and rose tapering rule with an optional centered
 * four-point lunar star (`─── ✦ ───`). Replaces heavy solid dividers across pages.
 */
export function CelestialFiligreeDivider(props: CelestialFiligreeDividerProps): JSX.Element {
  const { hasStar = true, starSizePx = DEFAULT_DIVIDER_STAR_SIZE_PX, className } = props
  const containerClass = joinClassNames('flex items-center gap-3 w-full', className)
  if (!hasStar) {
    return (
      <div aria-hidden className={containerClass}>
        <span className="studio-filigree-rule" />
      </div>
    )
  }
  return (
    <div aria-hidden className={containerClass}>
      <span className="h-px flex-1" style={LEFT_FILIGREE_RULE_STYLE} />
      <CelestialStarIcon sizePx={starSizePx} />
      <span className="h-px flex-1" style={RIGHT_FILIGREE_RULE_STYLE} />
    </div>
  )
}

/** Props accepted by {@link SeraphimWatermark}. */
export interface SeraphimWatermarkProps {
  /** Placement mask tuned for centered hero/empty stages or upper-right page headers. */
  readonly variant?: SeraphimWatermarkVariant
  readonly className?: string
}

/**
 * Architectural stained-glass watermark depicting Columbina's six-wing feather facets,
 * intersecting champagne-gold harp strings, and a delicate crescent moon arc. Masked radially
 * and rendered at ultra-restrained opacity so it lends unmistakable identity without clutter.
 */
export function SeraphimWatermark(props: SeraphimWatermarkProps): JSX.Element {
  const variant = props.variant ?? 'center'
  return (
    <div
      aria-hidden
      style={RADIAL_MASK_BY_VARIANT[variant]}
      className={joinClassNames(
        POSITION_CLASS_BY_VARIANT[variant],
        'opacity-[var(--studio-watermark-opacity)]',
        props.className,
      )}
    >
      <svg
        aria-hidden
        viewBox={SERAPHIM_VIEW_BOX}
        fill="none"
        className="h-full w-full max-w-[820px]"
        preserveAspectRatio={PRESERVE_ASPECT_BY_VARIANT[variant]}
      >
        <circle
          cx={SERAPHIM_HALO_CENTER_X}
          cy={SERAPHIM_HALO_CENTER_Y}
          r={SERAPHIM_HALO_RADIUS}
          stroke="var(--studio-watermark-ink)"
          strokeWidth="1"
          strokeDasharray="6 8"
        />
        <path
          d={CRESCENT_HALO_PATH}
          stroke="var(--studio-watermark-gilt)"
          strokeWidth="1.2"
          fill="var(--studio-watermark-ink)"
          fillOpacity="0.06"
        />

        <g stroke="var(--studio-watermark-gilt)" strokeWidth="0.9">
          {HARP_STRING_LINES.map((line) => (
            <line
              key={line.id}
              x1={line.x1}
              y1={line.y1}
              x2={line.x2}
              y2={line.y2}
              strokeOpacity={line.strokeOpacity}
            />
          ))}
        </g>

        <g
          stroke="var(--studio-watermark-ink)"
          strokeWidth="1.1"
          fill="var(--studio-watermark-ink)"
          fillOpacity="0.04"
        >
          {WING_FACET_PATHS.map((wing) => (
            <path key={wing.id} d={wing.d} />
          ))}
        </g>

        <g stroke="var(--studio-watermark-rose)" strokeWidth="1.15">
          <path d={OUTER_DIAMOND_PATH} />
          <path d={INNER_DIAMOND_PATH} fill="var(--studio-watermark-rose)" fillOpacity="0.08" />
        </g>

        <g fill="var(--studio-watermark-gilt)">
          <path d={CENTER_STAR_PATH} />
          {WING_TIP_STARS.map((star) => (
            <circle key={star.id} cx={star.cx} cy={star.cy} r={star.r} />
          ))}
        </g>
      </svg>
    </div>
  )
}
