import type { JSX } from 'react'

/** Props accepted by {@link CrossedLatticeWatermark}. */
export interface CrossedLatticeWatermarkProps {
  /** Adds the soft upper-right moonlight bloom behind the lattice. */
  readonly hasAura?: boolean
}

/**
 * Faint crossed-lattice veil (45° / −45° hairline reticle) fading out from the center.
 * Place inside a `relative` empty or welcome state; it never captures pointer events.
 */
export function CrossedLatticeWatermark(props: CrossedLatticeWatermarkProps): JSX.Element {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {props.hasAura === true && <div className="absolute inset-0 studio-aura" />}
      <div className="studio-lattice" />
    </div>
  )
}
