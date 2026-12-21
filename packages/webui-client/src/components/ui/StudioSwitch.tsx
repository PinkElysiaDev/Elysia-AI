import { motion, useReducedMotion } from 'motion/react'
import type { JSX } from 'react'
import { pickTransition, SPRING_SWITCH_THUMB } from '../../lib/motion.ts'
import { joinClassNames } from './ui-helpers.ts'

/** Size scale of a {@link StudioSwitch}. */
export type StudioSwitchSize = 'sm' | 'md'

const TRACK_BASE_CLASS =
  'studio-press relative inline-flex shrink-0 items-center rounded-full border cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed'

const CHECKED_TRACK_CLASS =
  'bg-[var(--studio-crest-solid)] border-[var(--studio-crest-border)] shadow-[inset_0_1px_2px_rgba(0,0,0,0.18)]'

const UNCHECKED_TRACK_CLASS =
  'bg-[var(--studio-surface-subtle)] border-[var(--studio-hairline-strong)] shadow-[inset_0_1px_2px_rgba(14,18,36,0.08)] hover:border-[var(--studio-accent-border)]'

const THUMB_BASE_CLASS =
  'pointer-events-none block rounded-full bg-[var(--studio-surface)] shadow-[0_1px_2px_rgba(14,18,36,0.22),inset_0_1px_0_rgba(255,255,255,0.92)] ring-1 ring-black/5'

const TRACK_CLASS: Readonly<Record<StudioSwitchSize, string>> = {
  sm: 'h-[18px] w-[32px] p-[2px]',
  md: 'h-[22px] w-[40px] p-[2px]',
}

const THUMB_CLASS: Readonly<Record<StudioSwitchSize, string>> = {
  sm: 'h-[14px] w-[14px]',
  md: 'h-[18px] w-[18px]',
}

const THUMB_TRAVEL_PX: Readonly<Record<StudioSwitchSize, number>> = {
  sm: 14,
  md: 18,
}

/** Props accepted by {@link StudioSwitch}. */
export interface StudioSwitchProps {
  readonly isChecked: boolean
  readonly onCheckedChange: (next: boolean) => void
  readonly disabled?: boolean
  readonly size?: StudioSwitchSize
  readonly ariaLabel?: string
  readonly title?: string
  readonly id?: string
  readonly testId?: string
  readonly className?: string
}

/**
 * Single canonical toggle switch (`role="switch"`) across the entire Studio.
 * Uses the Damselette velvet carmine-rose crest fill when active with a gliding porcelain thumb.
 */
export function StudioSwitch(props: StudioSwitchProps): JSX.Element {
  const isReducedMotion = useReducedMotion()
  const size = props.size ?? 'md'
  const transition = pickTransition(isReducedMotion, SPRING_SWITCH_THUMB)
  const thumbOffsetPx = props.isChecked ? THUMB_TRAVEL_PX[size] : 0

  return (
    <button
      id={props.id}
      type="button"
      role="switch"
      aria-checked={props.isChecked}
      aria-label={props.ariaLabel}
      title={props.title}
      data-testid={props.testId}
      data-state={props.isChecked ? 'checked' : 'unchecked'}
      disabled={props.disabled}
      onClick={() => props.onCheckedChange(!props.isChecked)}
      className={joinClassNames(
        TRACK_BASE_CLASS,
        TRACK_CLASS[size],
        props.isChecked ? CHECKED_TRACK_CLASS : UNCHECKED_TRACK_CLASS,
        props.className,
      )}
    >
      <motion.span
        aria-hidden
        initial={false}
        animate={{ x: thumbOffsetPx }}
        transition={transition}
        className={joinClassNames(THUMB_BASE_CLASS, THUMB_CLASS[size])}
      />
    </button>
  )
}
