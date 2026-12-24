import { motion, useReducedMotion } from 'motion/react'
import { type JSX, type KeyboardEvent, type ReactNode, useCallback, useRef } from 'react'
import { pickTransition, SPRING_GOSSAMER_GLIDE } from '../../lib/motion.ts'
import { joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

const KEY_NEXT = 'ArrowRight'
const KEY_PREVIOUS = 'ArrowLeft'
const KEY_FIRST = 'Home'
const KEY_LAST = 'End'
const DEFAULT_SEGMENT_SIZE = 'md'

const ACTIVE_ITEM_TEXT_CLASS = 'text-[var(--studio-ink-primary)] font-medium'
const INACTIVE_ITEM_TEXT_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]'
const TAB_STRIP_BASE_CLASS =
  'flex items-end gap-1 overflow-x-auto overflow-y-hidden studio-scrollbar-none studio-hairline-b'
const TAB_BUTTON_BASE_CLASS =
  'studio-press relative inline-flex items-center gap-1.5 h-10 px-3.5 text-[13px] whitespace-nowrap cursor-pointer'
const TAB_UNDERLINE_CLASS =
  'absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-[linear-gradient(90deg,var(--studio-gilt)_0%,var(--studio-crest-solid)_68%,var(--studio-accent)_100%)]'
const SEGMENT_GROUP_BASE_CLASS =
  'isolate box-border m-0 min-w-0 items-center gap-0.5 p-0.5 rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] shadow-[inset_0_1px_2px_rgba(8,12,28,0.06)]'
const SEGMENT_OPTION_BASE_CLASS =
  'relative inline-flex items-center justify-center gap-1.5 rounded-[var(--studio-radius-xs)] whitespace-nowrap cursor-pointer transition-colors duration-150'
const SEGMENT_ACTIVE_KEY_CLASS =
  'pointer-events-none absolute inset-0 z-0 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface)] border border-[var(--studio-hairline)] shadow-[var(--studio-shadow-crystal)]'

/** Height and padding scale of a {@link StudioSegmentedControl}. */
export type StudioSegmentedControlSize = 'xs' | 'sm' | 'md'

const SEGMENT_CONTAINER_SIZE_CLASS: Readonly<Record<StudioSegmentedControlSize, string>> = {
  xs: 'h-7',
  sm: 'h-8',
  md: 'h-9',
}
const SEGMENT_ITEM_SIZE_CLASS: Readonly<Record<StudioSegmentedControlSize, string>> = {
  xs: 'h-full px-2.5 text-xs',
  sm: 'h-full px-2.5 text-xs',
  md: 'h-full px-3.5 text-[13px]',
}

function useGlideTransition() {
  const isReducedMotion = useReducedMotion()
  return pickTransition(isReducedMotion, SPRING_GOSSAMER_GLIDE)
}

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
  const glideTransition = useGlideTransition()
  const tabIds = props.items.map((tab) => tab.id)
  const { registerItem, handleKeyDown } = useRovingSelection(tabIds, props.activeId, props.onSelect)
  return (
    <div
      role="tablist"
      aria-label={props.ariaLabel}
      data-testid={props.testId}
      onKeyDown={handleKeyDown}
      className={joinClassNames(TAB_STRIP_BASE_CLASS, props.className)}
    >
      {props.items.map((tab) => {
        const isActive = tab.id === props.activeId
        const Icon = tab.icon
        return (
          <button
            key={tab.id}
            ref={(element) => registerItem(tab.id, element)}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => props.onSelect(tab.id)}
            className={joinClassNames(
              TAB_BUTTON_BASE_CLASS,
              isActive ? ACTIVE_ITEM_TEXT_CLASS : INACTIVE_ITEM_TEXT_CLASS,
            )}
          >
            {Icon !== undefined && <Icon className="w-3.5 h-3.5" />}
            {tab.label}
            {tab.badge}
            {isActive && (
              <motion.span
                layoutId={`${props.layoutGroupId}-underline`}
                transition={glideTransition}
                className={TAB_UNDERLINE_CLASS}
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
  readonly size?: StudioSegmentedControlSize
  readonly isFullWidth?: boolean
  readonly testId?: string
}

/**
 * Recessed well with a raised porcelain key that glides to the selected option.
 * Options are toggle buttons (`aria-pressed`) grouped by a visually hidden legend.
 */
export function StudioSegmentedControl<TValue extends string>(
  props: StudioSegmentedControlProps<TValue>,
): JSX.Element {
  const glideTransition = useGlideTransition()
  const optionValues = props.options.map((option) => option.value)
  const { registerItem, handleKeyDown } = useRovingSelection(
    optionValues,
    props.value,
    (selectedValue) => props.onChange(selectedValue as TValue),
  )
  const resolvedSize = props.size ?? DEFAULT_SEGMENT_SIZE
  return (
    <fieldset
      data-testid={props.testId}
      onKeyDown={handleKeyDown}
      className={joinClassNames(
        props.isFullWidth ? 'flex w-full' : 'inline-flex',
        SEGMENT_GROUP_BASE_CLASS,
        SEGMENT_CONTAINER_SIZE_CLASS[resolvedSize],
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
              SEGMENT_OPTION_BASE_CLASS,
              SEGMENT_ITEM_SIZE_CLASS[resolvedSize],
              props.isFullWidth && 'flex-1',
              isActive ? ACTIVE_ITEM_TEXT_CLASS : INACTIVE_ITEM_TEXT_CLASS,
            )}
          >
            {isActive && (
              <motion.span
                layoutId={`${props.layoutGroupId}-key`}
                transition={glideTransition}
                className={SEGMENT_ACTIVE_KEY_CLASS}
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {Icon !== undefined && <Icon className="w-3.5 h-3.5" />}
              {option.label}
            </span>
          </button>
        )
      })}
    </fieldset>
  )
}
