/**
 * Shared UI primitives and row-motion helpers scoped to the `@elysia-ai/plugin-llm` workbench.
 */

import type { JSX, ReactNode } from 'react'
import { CrossedLatticeWatermark } from '../../components/ui/index.ts'

const ROW_STAGGER_STEP_SECONDS = 0.03
const MAX_STAGGER_ROWS = 12

/**
 * Compute capped entrance stagger delay for hairline table and list rows.
 */
export function computeRowStaggerDelay(index: number): number {
  return Math.min(index, MAX_STAGGER_ROWS) * ROW_STAGGER_STEP_SECONDS
}

/** Props accepted by {@link LlmToggleSwitch}. */
export interface LlmToggleSwitchProps {
  readonly isChecked: boolean
  readonly ariaLabel: string
  readonly isDisabled?: boolean
  readonly onToggle: () => void
}

/**
 * Compact accessible boolean switch styled with Studio design tokens.
 */
export function LlmToggleSwitch(props: LlmToggleSwitchProps): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.isChecked}
      aria-label={props.ariaLabel}
      disabled={props.isDisabled}
      onClick={props.onToggle}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-45 ${
        props.isChecked
          ? 'bg-[var(--studio-accent-solid)] border-transparent'
          : 'bg-[var(--studio-surface-subtle)] border-[var(--studio-hairline-strong)]'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-[var(--studio-accent-on-solid)] transition-transform ${
          props.isChecked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  )
}

/** Props accepted by {@link LlmEmptyState}. */
export interface LlmEmptyStateProps {
  readonly title: string
  readonly description?: string
  readonly headingLevel?: 'h3' | 'h4'
  readonly isCompact?: boolean
  readonly action?: ReactNode
}

/**
 * Centered empty state rendered over the subtle crossed-lattice watermark.
 */
export function LlmEmptyState(props: LlmEmptyStateProps): JSX.Element {
  const Heading = props.headingLevel ?? 'h3'
  const paddingClass = props.isCompact ? 'py-16' : 'py-20'
  const headingClass =
    props.headingLevel === 'h4' ? 'studio-title text-sm' : 'studio-title text-base'

  return (
    <div
      className={`relative ${paddingClass} px-6 flex flex-col items-center justify-center text-center overflow-hidden rounded-[var(--studio-radius-md)]`}
    >
      <CrossedLatticeWatermark />
      <div className="relative z-10 max-w-sm space-y-2.5">
        <Heading className={headingClass}>{props.title}</Heading>
        {props.description !== undefined && (
          <p className="text-xs leading-relaxed text-[var(--studio-ink-muted)]">
            {props.description}
          </p>
        )}
        {props.action !== undefined && <div className="pt-2">{props.action}</div>}
      </div>
    </div>
  )
}
