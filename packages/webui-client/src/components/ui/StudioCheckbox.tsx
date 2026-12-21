import { motion, useReducedMotion } from 'motion/react'
import { type JSX, type ReactNode, useId } from 'react'
import { pickTransition, TRANSITION_LABEL_FADE } from '../../lib/motion.ts'
import { joinClassNames } from './ui-helpers.ts'

const CHECKMARK_VIEW_BOX = '0 0 12 12'
const CHECKMARK_SVG_PATH = 'M2.5 6.2L5 8.7L9.5 3.5'
const CHECKMARK_STROKE_WIDTH = 1.75
const HIDDEN_INPUT_CLASS =
  'peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed'
const CHECKBOX_BOX_BASE_CLASS =
  'inline-flex h-4 w-4 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:border-[var(--studio-ink-muted)]'
const CHECKBOX_CHECKED_CLASS =
  'bg-[var(--studio-crest-solid)] border-[var(--studio-crest-border)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
const CHECKBOX_UNCHECKED_CLASS =
  'bg-[var(--studio-surface)] border-[var(--studio-hairline-strong)] shadow-[var(--studio-shadow-key)] hover:border-[var(--studio-accent-border)]'
const CHECKBOX_LABEL_CLASS = 'text-[13px] font-medium leading-snug text-[var(--studio-ink-primary)]'
const CHECKBOX_DESCRIPTION_CLASS = 'text-xs leading-relaxed text-[var(--studio-ink-muted)]'

/** Props accepted by {@link StudioCheckbox}. */
export interface StudioCheckboxProps {
  readonly isChecked: boolean
  readonly onCheckedChange: (next: boolean) => void
  readonly label?: ReactNode
  readonly description?: ReactNode
  readonly disabled?: boolean
  readonly id?: string
  readonly ariaLabel?: string
  readonly testId?: string
  readonly className?: string
}

/**
 * Faceted porcelain/selenite checkbox replacing raw OS browser checkboxes.
 * Keeps a native visually-hidden `<input type="checkbox">` so labels, keyboard navigation,
 * and accessibility/testing queries behave identically to standard HTML controls.
 */
export function StudioCheckbox(props: StudioCheckboxProps): JSX.Element {
  const generatedId = useId()
  const inputId = props.id ?? generatedId
  const isReducedMotion = useReducedMotion()
  const transition = pickTransition(isReducedMotion, TRANSITION_LABEL_FADE)
  const hasDescription = props.description !== undefined
  const hasText = props.label !== undefined || hasDescription

  return (
    <label
      htmlFor={inputId}
      className={joinClassNames(
        'inline-flex gap-2.5 select-none',
        hasDescription ? 'items-start' : 'items-center',
        props.disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer',
        props.className,
      )}
    >
      <span className={joinClassNames('relative inline-flex shrink-0', hasDescription && 'mt-0.5')}>
        <input
          id={inputId}
          type="checkbox"
          checked={props.isChecked}
          disabled={props.disabled}
          aria-label={props.ariaLabel}
          data-testid={props.testId}
          onChange={(event) => props.onCheckedChange(event.target.checked)}
          className={HIDDEN_INPUT_CLASS}
        />
        <span
          aria-hidden
          className={joinClassNames(
            CHECKBOX_BOX_BASE_CLASS,
            props.isChecked ? CHECKBOX_CHECKED_CLASS : CHECKBOX_UNCHECKED_CLASS,
          )}
        >
          <svg aria-hidden viewBox={CHECKMARK_VIEW_BOX} fill="none" className="h-3 w-3">
            <motion.path
              d={CHECKMARK_SVG_PATH}
              stroke="currentColor"
              strokeWidth={CHECKMARK_STROKE_WIDTH}
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={false}
              animate={{
                pathLength: props.isChecked ? 1 : 0,
                opacity: props.isChecked ? 1 : 0,
              }}
              transition={transition}
            />
          </svg>
        </span>
      </span>
      {hasText && (
        <span className="min-w-0 flex flex-col gap-0.5">
          {props.label !== undefined && <span className={CHECKBOX_LABEL_CLASS}>{props.label}</span>}
          {hasDescription && (
            <span className={CHECKBOX_DESCRIPTION_CLASS}>{props.description}</span>
          )}
        </span>
      )}
    </label>
  )
}
