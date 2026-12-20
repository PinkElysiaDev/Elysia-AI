import type { CSSProperties, JSX, ReactNode } from 'react'

const COLLAPSE_TRANSITION =
  'grid-template-rows var(--studio-duration-unfold) var(--studio-ease-lunar), opacity var(--studio-duration-settle) var(--studio-ease-lunar)'

/** Props accepted by {@link StudioCollapse}. */
export interface StudioCollapseProps {
  readonly isOpen: boolean
  readonly children: ReactNode
  readonly className?: string
  readonly testId?: string
}

/**
 * Symmetric expand/collapse container: animates the real content height in both directions
 * so advanced sections, expandable rows and accordions never make the page jump.
 * Collapsed content stays mounted but inert, keeping draft state intact.
 */
export function StudioCollapse(props: StudioCollapseProps): JSX.Element {
  const style: CSSProperties = {
    display: 'grid',
    gridTemplateRows: props.isOpen ? '1fr' : '0fr',
    opacity: props.isOpen ? 1 : 0,
    transition: COLLAPSE_TRANSITION,
  }
  return (
    <div
      data-state={props.isOpen ? 'open' : 'closed'}
      data-testid={props.testId}
      aria-hidden={!props.isOpen}
      inert={!props.isOpen}
      style={style}
      className={props.className}
    >
      <div className="min-h-0 overflow-hidden">{props.children}</div>
    </div>
  )
}
