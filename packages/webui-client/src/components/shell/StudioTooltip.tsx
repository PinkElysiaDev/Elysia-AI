import * as Tooltip from '@radix-ui/react-tooltip'
import type { JSX } from 'react'

/** Shared hover delay (ms) applied to Studio Tooltip providers. */
export const STUDIO_TOOLTIP_DELAY_MS = 300

const TOOLTIP_SIDE_OFFSET_PX = 8

/** Props accepted by {@link StudioTooltip}. */
export interface StudioTooltipProps {
  readonly label: string
  readonly side?: 'right' | 'bottom'
  readonly isEnabled?: boolean
  readonly children: JSX.Element
}

/**
 * Shared Plane-4 glass tooltip wrapper used across Studio chrome and workbench toolbars.
 *
 * @param props - Tooltip label, placement, enable toggle, and trigger element.
 * @returns Trigger element wrapped in Radix Tooltip, or the bare child when disabled.
 */
export function StudioTooltip(props: StudioTooltipProps): JSX.Element {
  if (props.isEnabled === false) return props.children
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{props.children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={props.side ?? 'bottom'}
          sideOffset={TOOLTIP_SIDE_OFFSET_PX}
          className="z-50 px-2.5 py-1 text-xs rounded-[var(--studio-radius-sm)] studio-glass-elevated border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]"
        >
          {props.label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
