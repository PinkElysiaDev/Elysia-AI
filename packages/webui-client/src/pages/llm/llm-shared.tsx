/**
 * Shared UI primitives and row-motion helpers scoped to the `@elysia-ai/plugin-llm` workbench.
 */

import type { JSX, ReactNode } from 'react'

const ROW_STAGGER_STEP_SECONDS = 0.03
const MAX_STAGGER_ROWS = 12

/** Shared initial motion pose for staggered hairline rows inside LLM workbench panes. */
export const LLM_ROW_ENTRANCE_INITIAL = { opacity: 0, y: 4 } as const

/** Shared settled motion pose for staggered hairline rows inside LLM workbench panes. */
export const LLM_ROW_ENTRANCE_ANIMATE = { opacity: 1, y: 0 } as const

/**
 * Compute capped entrance stagger delay for hairline table and list rows.
 */
export function computeRowStaggerDelay(index: number): number {
  return Math.min(index, MAX_STAGGER_ROWS) * ROW_STAGGER_STEP_SECONDS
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
 * Centered empty state rendered cleanly inside LLM workbench panes.
 */
export function LlmEmptyState(props: LlmEmptyStateProps): JSX.Element {
  const Heading = props.headingLevel ?? 'h3'
  const paddingClass = props.isCompact ? 'py-16' : 'py-20'
  const headingClass =
    props.headingLevel === 'h4' ? 'studio-title text-sm' : 'studio-title text-base'

  return (
    <div
      className={`${paddingClass} px-6 flex flex-col items-center justify-center text-center rounded-[var(--studio-radius-md)]`}
    >
      <div className="max-w-sm space-y-2.5">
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
