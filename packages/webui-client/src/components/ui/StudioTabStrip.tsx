import { motion, useReducedMotion } from 'motion/react'
import { type JSX, type KeyboardEvent, type ReactNode, useCallback, useRef } from 'react'
import { pickTransition, SPRING_GOSSAMER_GLIDE } from '../../lib/motion.ts'
import { joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

const KEY_NEXT = 'ArrowRight'
const KEY_PREVIOUS = 'ArrowLeft'
const KEY_FIRST = 'Home'
const KEY_LAST = 'End'

const ACTIVE_ITEM_TEXT_CLASS = 'text-[var(--studio-ink-primary)] font-medium'
const INACTIVE_ITEM_TEXT_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]'

/**
 * Roving-focus keyboard handler shared by tab strips and segmented controls.
 *
 * @returns Key handler selecting the neighbouring item and moving focus to it.
 */
function useRovingSelection(
  ids: readonly string[],
  activeId: string,
  onSelect: (id: string) => void,
) {
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())

  const registerItem = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element === null) itemRefs.current.delete(id)
    else itemRefs.current.set(id, element)
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const currentIndex = ids.indexOf(activeId)
    const lastIndex = ids.length - 1
    const targetIndexByKey: Readonly<Record<string, number>> = {
      [KEY_NEXT]: currentIndex >= lastIndex ? 0 : currentIndex + 1,
      [KEY_PREVIOUS]: currentIndex <= 0 ? lastIndex : currentIndex - 1,
      [KEY_FIRST]: 0,
      [KEY_LAST]: lastIndex,
    }
    const targetIndex = targetIndexByKey[event.key]
    const targetId = targetIndex === undefined ? undefined : ids[targetIndex]
    if (targetId === undefined) return
    event.preventDefault()
    onSelect(targetId)
    itemRefs.current.get(targetId)?.focus()
  }

  return { registerItem, handleKeyDown }
}

/** Single tab rendered by {@link StudioTabStrip}. */
export interface StudioTabItem {
  readonly id: string
  readonly label: string
  readonly icon?: StudioIconComponent
  /** Optional trailing count or status node. */
  readonly badge?: ReactNode
}

/** Props accepted by {@link StudioTabStrip}. */
export interface StudioTabStripProps {
  readonly items: readonly StudioTabItem[]
  readonly activeId: string
  readonly onSelect: (id: string) => void
  /** Unique per strip so the gliding underline never jumps between unrelated strips. */
  readonly layoutGroupId: string
  readonly ariaLabel: string
  readonly testId?: string
  readonly className?: string
}

/**
 * Page-level tab strip with a gliding selenite underline and arrow-key navigation.
 */
export function StudioTabStrip(props: StudioTabStripProps): JSX.Element {
  const isReducedMotion = useReducedMotion()
  const glideTransition = pickTransition(isReducedMotion, SPRING_GOSSAMER_GLIDE)
  const ids = props.items.map((item) => item.id)
  const { registerItem, handleKeyDown } = useRovingSelection(ids, props.activeId, props.onSelect)
  return (
    <div
      role="tablist"
      aria-label={props.ariaLabel}
      data-testid={props.testId}
      onKeyDown={handleKeyDown}
      className={joinClassNames(
        'flex items-end gap-1 overflow-x-auto studio-hairline-b',
        props.className,
      )}
    >
      {props.items.map((item) => {
        const isActive = item.id === props.activeId
        const Icon = item.icon
        return (
          <button
            key={item.id}
            ref={(element) => registerItem(item.id, element)}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => props.onSelect(item.id)}
            className={joinClassNames(
              'studio-press relative inline-flex items-center gap-1.5 h-10 px-3.5 text-[13px] whitespace-nowrap cursor-pointer',
              isActive ? ACTIVE_ITEM_TEXT_CLASS : INACTIVE_ITEM_TEXT_CLASS,
            )}
          >
            {Icon !== undefined && <Icon className="w-3.5 h-3.5" />}
            {item.label}
            {item.badge}
            {isActive && (
              <motion.span
                layoutId={`${props.layoutGroupId}-underline`}
                transition={glideTransition}
                className="absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-[linear-gradient(90deg,var(--studio-gilt)_0%,var(--studio-crest-solid)_68%,var(--studio-accent)_100%)]"
              />
            )}
          </button>
        )
      })}
    </div>
  )
}

/** Single option rendered by {@link StudioSegmentedControl}. */
export interface StudioSegmentOption<TValue extends string> {
  readonly value: TValue
  readonly label: string
  readonly icon?: StudioIconComponent
  /** Native tooltip explaining the option. */
  readonly hint?: string
}

/** Props accepted by {@link StudioSegmentedControl}. */
export interface StudioSegmentedControlProps<TValue extends string> {
  readonly options: readonly StudioSegmentOption<TValue>[]
  readonly value: TValue
  readonly onChange: (value: TValue) => void
  readonly layoutGroupId: string
  readonly ariaLabel: string
  readonly size?: 'sm' | 'md'
  readonly isFullWidth?: boolean
  readonly testId?: string
}

const SEGMENT_SIZE_CLASS = { sm: 'h-7 px-2.5 text-xs', md: 'h-8 px-3.5 text-[13px]' } as const

/**
 * Recessed well with a raised porcelain key that glides to the selected option.
 * Options are toggle buttons (`aria-pressed`) grouped by a visually hidden legend.
 */
export function StudioSegmentedControl<TValue extends string>(
  props: StudioSegmentedControlProps<TValue>,
): JSX.Element {
  const isReducedMotion = useReducedMotion()
  const glideTransition = pickTransition(isReducedMotion, SPRING_GOSSAMER_GLIDE)
  const ids = props.options.map((option) => option.value)
  const { registerItem, handleKeyDown } = useRovingSelection(ids, props.value, (id) =>
    props.onChange(id as TValue),
  )
  const sizeClass = SEGMENT_SIZE_CLASS[props.size ?? 'md']
  return (
    <fieldset
      data-testid={props.testId}
      onKeyDown={handleKeyDown}
      className={joinClassNames(
        props.isFullWidth ? 'flex w-full' : 'inline-flex',
        'm-0 min-w-0 items-center gap-0.5 p-0.5 rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] shadow-[inset_0_1px_2px_rgba(8,12,28,0.06)]',
      )}
    >
      <legend className="sr-only">{props.ariaLabel}</legend>
      {props.options.map((option) => {
        const isActive = option.value === props.value
        const Icon = option.icon
        return (
          <button
            key={option.value}
            ref={(element) => registerItem(option.value, element)}
            type="button"
            aria-pressed={isActive}
            tabIndex={isActive ? 0 : -1}
            title={option.hint}
            data-testid={props.testId ? `${props.testId}-${option.value}` : undefined}
            onClick={() => props.onChange(option.value)}
            className={joinClassNames(
              'studio-press relative inline-flex items-center justify-center gap-1.5 rounded-[var(--studio-radius-xs)] whitespace-nowrap cursor-pointer',
              sizeClass,
              props.isFullWidth && 'flex-1',
              isActive ? ACTIVE_ITEM_TEXT_CLASS : INACTIVE_ITEM_TEXT_CLASS,
            )}
          >
            {isActive && (
              <motion.span
                layoutId={`${props.layoutGroupId}-key`}
                transition={glideTransition}
                className="absolute inset-0 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface)] border border-[var(--studio-hairline)] shadow-[var(--studio-shadow-crystal)]"
              />
            )}
            <span className="relative inline-flex items-center gap-1.5">
              {Icon !== undefined && <Icon className="w-3.5 h-3.5" />}
              {option.label}
            </span>
          </button>
        )
      })}
    </fieldset>
  )
}
