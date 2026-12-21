import type { JSX } from 'react'
import { SeraphimWatermark } from './ColumbinaMotifs.tsx'

/** Props accepted by {@link CrossedLatticeWatermark}. */
export interface CrossedLatticeWatermarkProps {
  /** Adds the soft upper-right moonlight bloom behind the lattice. */
  readonly hasAura?: boolean
  /** Weaves Columbina's subtle six-wing & harp-string watermark into the backdrop. */
  readonly hasSeraphim?: boolean
}

/**
 * Faint crossed-lattice veil (45° / −45° hairline reticle) woven with Columbina's subtle
 * seraphim feather & harp-string watermark. Place inside a `relative` empty or welcome state;
 * it never captures pointer events.
 */
export function CrossedLatticeWatermark(props: CrossedLatticeWatermarkProps): JSX.Element {
  const { hasAura = false, hasSeraphim = true } = props
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {hasAura && <div className="absolute inset-0 studio-aura" />}
      <div className="studio-lattice" />
      {hasSeraphim && <SeraphimWatermark variant="center" />}
    </div>
  )
}
