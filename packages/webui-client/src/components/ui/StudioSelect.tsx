import { Check, ChevronDown, Search } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type ButtonHTMLAttributes,
  type ChangeEvent,
  Fragment,
  isValidElement,
  type JSX,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { pickTransition, TRANSITION_FEATHER_SETTLE } from '../../lib/motion.ts'
import { STUDIO_PORTAL_MENU_PROPS } from './StudioOverlay.tsx'
import type { StudioIconComponent } from './ui-helpers.ts'
import { hasExplicitWrapperSizing, joinClassNames } from './ui-helpers.ts'

/** Height/padding scale of a {@link StudioSelect}. */
export type StudioSelectSize = 'xs' | 'sm' | 'md'

/** Visual trigger style of a {@link StudioSelect}. */
export type StudioSelectVariant = 'default' | 'ghost'

/** Structured option descriptor accepted by {@link StudioSelect}. */
export interface StudioSelectOptionItem {
  readonly value: string
  readonly label: string
  readonly badge?: string
  readonly description?: string
  readonly disabled?: boolean
  readonly group?: string
}

/** Viewport-clamped fixed coordinates computed for a portaled floating dropdown menu. */
export interface FloatingDropdownPosition {
  readonly top?: number
  readonly bottom?: number
  readonly left: number
  readonly width: number
  readonly minWidth: number
  readonly maxWidth: number
  readonly maxHeight: number
  readonly isFlipped: boolean
}

/** Geometry options customizing {@link computeFloatingDropdownPosition} and {@link useFloatingAnchorPosition}. */
export interface FloatingDropdownOptions {
  readonly offsetPx?: number
  readonly viewportMarginPx?: number
  readonly flipThresholdPx?: number
  readonly maxWidthPx?: number
  readonly maxHeightPx?: number
  readonly minHeightPx?: number
}

const SEARCH_THRESHOLD = 10
const SEARCH_INPUT_ARIA_LABEL = '筛选下拉选项'
const SEARCH_INPUT_PLACEHOLDER = '搜索选项…'
const EMPTY_SEARCH_MESSAGE = '无匹配选项'
const NO_HIGHLIGHTED_INDEX = -1
const DEFAULT_SELECT_SIZE: StudioSelectSize = 'md'
const DEFAULT_SELECT_VARIANT: StudioSelectVariant = 'default'
const DEFAULT_MENU_OFFSET_PX = 6
const DEFAULT_VIEWPORT_MARGIN_PX = 8
const VIEWPORT_MARGIN_SIDES = 2
const DEFAULT_MAX_MENU_WIDTH_PX = 420
const DEFAULT_FLIP_THRESHOLD_PX = 180
const DEFAULT_MAX_MENU_HEIGHT_PX = 280
const DEFAULT_MIN_MENU_HEIGHT_PX = 120
const POPOVER_TRAVEL_PX = 4
const POPOVER_EXIT_TRAVEL_PX = 3
const POPOVER_INITIAL_SCALE = 0.985
const OPTION_ID_SEGMENT = '-opt-'
const OPTGROUP_TAG = 'optgroup'
const OPTION_TAG = 'option'
const KEY_ARROW_DOWN = 'ArrowDown'
const KEY_ARROW_UP = 'ArrowUp'
const KEY_HOME = 'Home'
const KEY_END = 'End'
const KEY_ENTER = 'Enter'
const KEY_SPACE = ' '
const KEY_ESCAPE = 'Escape'
const KEY_TAB = 'Tab'

const DEFAULT_TRIGGER_BASE_CLASS =
  'studio-select flex items-center text-left focus-visible:outline-none focus-visible:border-[var(--studio-accent)] focus-visible:shadow-none'
const GHOST_CHEVRON_CLASS = 'h-3 w-3 right-1.5'
const DEFAULT_CHEVRON_SIZE_CLASS = 'h-3.5 w-3.5'

const SELECT_SIZE_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'h-7 pl-2.5 pr-7 text-xs',
  sm: 'h-8 pl-2.5 pr-7 text-xs',
  md: 'h-9 pl-3 pr-8 text-[13px]',
}

const SELECT_CHEVRON_OFFSET_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'right-2',
  sm: 'right-2',
  md: 'right-2.5',
}

const GHOST_SELECT_SIZE_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'h-7 pl-2.5 pr-6 text-xs',
  sm: 'h-8 pl-2.5 pr-6 text-xs',
  md: 'h-9 pl-3 pr-7 text-[13px]',
}

const GHOST_SELECT_ICON_SIZE_CLASS: Readonly<Record<StudioSelectSize, string>> = {
  xs: 'h-7 pl-2 pr-6 text-xs',
  sm: 'h-8 pl-2 pr-6 text-xs',
  md: 'h-9 pl-2.5 pr-7 text-[13px]',
}

const GHOST_TRIGGER_BASE_CLASS =
  'inline-flex items-center gap-1.5 rounded-full border border-transparent text-left font-medium transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed max-w-full focus-visible:outline-none focus-visible:bg-[var(--studio-surface-hover)]'
const GHOST_TRIGGER_IDLE_TEXT_CLASS =
  'text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)]'
const GHOST_TRIGGER_IDLE_BG_CLASS = 'bg-transparent hover:bg-[var(--studio-surface-hover)]'
const GHOST_TRIGGER_OPEN_CLASS =
  'bg-[var(--studio-surface-active)] text-[var(--studio-ink-primary)]'
const EXPLICIT_TEXT_COLOR_PATTERN = /\btext-\[/
const EXPLICIT_BG_COLOR_PATTERN = /\bbg-\[/

interface ParsedOptionEntry {
  readonly option: StudioSelectOptionItem
  readonly shouldShowGroupHeader: boolean
}

type SelectValueInput = string | number | readonly string[]

/** Props accepted by {@link StudioSelect}. */
export interface StudioSelectProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    'onChange' | 'value' | 'defaultValue' | 'children' | 'type'
  > {
  readonly size?: StudioSelectSize
  readonly variant?: StudioSelectVariant
  readonly leadingIcon?: StudioIconComponent
  readonly isMono?: boolean
  readonly testId?: string
  readonly wrapperClassName?: string
  readonly value?: SelectValueInput
  readonly defaultValue?: SelectValueInput
  readonly placeholder?: string
  readonly options?: readonly StudioSelectOptionItem[]
  readonly required?: boolean
  readonly onChange?: (event: ChangeEvent<HTMLSelectElement>) => void
  readonly onValueChange?: (nextValue: string) => void
  readonly children?: ReactNode
  readonly ref?: Ref<HTMLButtonElement>
}

function toOptionValueString(rawValue: SelectValueInput): string {
  return Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue)
}

function flattenNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenNodeText).join('')
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    return flattenNodeText(node.props.children)
  }
  return ''
}

function collectOptionsFromNode(
  node: ReactNode,
  currentGroup: string | undefined,
  collector: StudioSelectOptionItem[],
): void {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) collectOptionsFromNode(child, currentGroup, collector)
    return
  }
  if (!isValidElement(node)) return

  if (node.type === Fragment) {
    const fragmentProps = node.props as { readonly children?: ReactNode }
    collectOptionsFromNode(fragmentProps.children, currentGroup, collector)
    return
  }

  if (node.type === OPTGROUP_TAG) {
    const optgroupProps = node.props as {
      readonly label?: string
      readonly children?: ReactNode
    }
    const nextGroup =
      typeof optgroupProps.label === 'string' && optgroupProps.label.length > 0
        ? optgroupProps.label
        : currentGroup
    collectOptionsFromNode(optgroupProps.children, nextGroup, collector)
    return
  }

  if (node.type === OPTION_TAG) {
    const optionElement = node as ReactElement<{
      readonly value?: string | number
      readonly disabled?: boolean
      readonly children?: ReactNode
    }>
    const label = flattenNodeText(optionElement.props.children)
    const value =
      optionElement.props.value !== undefined ? String(optionElement.props.value) : label
    collector.push({
      value,
      label,
      ...(optionElement.props.disabled ? { disabled: true } : {}),
      ...(currentGroup ? { group: currentGroup } : {}),
    })
  }
}

function parseChildrenOptions(children: ReactNode): readonly StudioSelectOptionItem[] {
  const collected: StudioSelectOptionItem[] = []
  collectOptionsFromNode(children, undefined, collected)
  return collected
}

function matchesSearchQuery(option: StudioSelectOptionItem, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) return true
  return (
    option.label.toLowerCase().includes(normalizedQuery) ||
    option.value.toLowerCase().includes(normalizedQuery) ||
    (option.badge?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (option.group?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (option.description?.toLowerCase().includes(normalizedQuery) ?? false)
  )
}

function filterOptionsByQuery(
  options: readonly StudioSelectOptionItem[],
  query: string,
): readonly StudioSelectOptionItem[] {
  const normalizedQuery = query.trim().toLowerCase()
  if (normalizedQuery.length === 0) return options
  return options.filter((option) => matchesSearchQuery(option, normalizedQuery))
}

function formatOptionElementId(listboxId: string, index: number): string {
  return `${listboxId}${OPTION_ID_SEGMENT}${String(index)}`
}

function groupFilteredOptions(
  options: readonly StudioSelectOptionItem[],
): readonly ParsedOptionEntry[] {
  let previousGroup: string | undefined
  return options.map((option) => {
    const hasGroup = typeof option.group === 'string' && option.group.length > 0
    const shouldShowGroupHeader = hasGroup && option.group !== previousGroup
    if (hasGroup) previousGroup = option.group
    return { option, shouldShowGroupHeader }
  })
}

function findNextEnabledIndex(
  options: readonly StudioSelectOptionItem[],
  startIndex: number,
  direction: 1 | -1,
): number {
  const count = options.length
  if (count === 0) return NO_HIGHLIGHTED_INDEX
  for (let step = 1; step <= count; step += 1) {
    const candidateIndex = (startIndex + direction * step + count) % count
    if (!options[candidateIndex]?.disabled) return candidateIndex
  }
  return NO_HIGHLIGHTED_INDEX
}

function findBoundaryEnabledIndex(
  options: readonly StudioSelectOptionItem[],
  isFromStart: boolean,
): number {
  if (isFromStart) return options.findIndex((option) => !option.disabled)
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index
  }
  return NO_HIGHLIGHTED_INDEX
}

/**
 * Compute viewport-clamped `position: fixed` coordinates for a portaled floating dropdown,
 * flipping above the anchor automatically when space below falls beneath `flipThresholdPx`.
 *
 * @param anchorRect - Bounding box of the anchor trigger element.
 * @param options - Optional offset, margin, width/height limits, and measured menu width.
 * @returns Frozen-safe viewport coordinates with `top` or `bottom` and `isFlipped`.
 */
export function computeFloatingDropdownPosition(
  anchorRect: DOMRect,
  options?: FloatingDropdownOptions & { readonly measuredWidth?: number },
): FloatingDropdownPosition {
  const offsetPx = options?.offsetPx ?? DEFAULT_MENU_OFFSET_PX
  const viewportMarginPx = options?.viewportMarginPx ?? DEFAULT_VIEWPORT_MARGIN_PX
  const flipThresholdPx = options?.flipThresholdPx ?? DEFAULT_FLIP_THRESHOLD_PX
  const maxMenuWidthPx = options?.maxWidthPx ?? DEFAULT_MAX_MENU_WIDTH_PX
  const maxMenuHeightPx = options?.maxHeightPx ?? DEFAULT_MAX_MENU_HEIGHT_PX
  const minMenuHeightPx = options?.minHeightPx ?? DEFAULT_MIN_MENU_HEIGHT_PX

  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const maxWidth = Math.max(
    0,
    Math.min(maxMenuWidthPx, viewportWidth - viewportMarginPx * VIEWPORT_MARGIN_SIDES),
  )
  const minWidth = Math.min(Math.max(0, anchorRect.width), maxWidth)
  const effectiveWidth = Math.min(Math.max(options?.measuredWidth ?? minWidth, minWidth), maxWidth)
  const maxLeft = Math.max(viewportMarginPx, viewportWidth - effectiveWidth - viewportMarginPx)
  const left = Math.max(viewportMarginPx, Math.min(anchorRect.left, maxLeft))

  const spaceBelow = viewportHeight - anchorRect.bottom - offsetPx - viewportMarginPx
  const spaceAbove = anchorRect.top - offsetPx - viewportMarginPx
  const isFlipped = spaceBelow < flipThresholdPx && spaceAbove > spaceBelow
  const availableHeight = isFlipped ? spaceAbove : spaceBelow
  const sharedPosition = {
    left,
    width: anchorRect.width,
    minWidth,
    maxWidth,
    maxHeight: Math.min(maxMenuHeightPx, Math.max(minMenuHeightPx, availableHeight)),
    isFlipped,
  }

  return isFlipped
    ? { ...sharedPosition, bottom: viewportHeight - anchorRect.top + offsetPx }
    : { ...sharedPosition, top: anchorRect.bottom + offsetPx }
}

/**
 * Track viewport-clamped floating dropdown coordinates for an anchor element across
 * open transitions, window resizes, and ancestor scroll events (ignoring scrolls inside `menuRef`).
 *
 * @param params - Active open state, anchor/menu refs, and optional geometry constraints.
 * @returns Current {@link FloatingDropdownPosition} (or `null` before measurement) and imperative `syncPosition`.
 */
export function useFloatingAnchorPosition(params: {
  readonly isOpen: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly menuRef: RefObject<HTMLElement | null>
  readonly options?: FloatingDropdownOptions
}): {
  readonly position: FloatingDropdownPosition | null
  readonly syncPosition: () => void
} {
  const { isOpen, anchorRef, menuRef, options } = params
  const offsetPx = options?.offsetPx
  const viewportMarginPx = options?.viewportMarginPx
  const flipThresholdPx = options?.flipThresholdPx
  const maxWidthPx = options?.maxWidthPx
  const maxHeightPx = options?.maxHeightPx
  const minHeightPx = options?.minHeightPx

  const [position, setPosition] = useState<FloatingDropdownPosition | null>(null)

  const syncPosition = useCallback((): void => {
    const anchorElement = anchorRef.current
    if (anchorElement === null) return
    const measuredWidth = menuRef.current?.offsetWidth
    setPosition(
      computeFloatingDropdownPosition(anchorElement.getBoundingClientRect(), {
        offsetPx,
        viewportMarginPx,
        flipThresholdPx,
        maxWidthPx,
        maxHeightPx,
        minHeightPx,
        measuredWidth,
      }),
    )
  }, [
    anchorRef,
    menuRef,
    offsetPx,
    viewportMarginPx,
    flipThresholdPx,
    maxWidthPx,
    maxHeightPx,
    minHeightPx,
  ])

  useLayoutEffect(() => {
    if (!isOpen) return
    syncPosition()
  }, [isOpen, syncPosition])

  useEffect(() => {
    if (!isOpen) return
    const handleScroll = (event: Event): void => {
      const target = event.target as Node | null
      if (target !== null && menuRef.current?.contains(target)) return
      syncPosition()
    }
    window.addEventListener('resize', syncPosition)
    window.addEventListener('scroll', handleScroll, true)
    return () => {
      window.removeEventListener('resize', syncPosition)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [isOpen, menuRef, syncPosition])

  return { position, syncPosition }
}

function createSyntheticChangeEvent(nextValue: string): ChangeEvent<HTMLSelectElement> {
  return {
    target: { value: nextValue },
    currentTarget: { value: nextValue },
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ChangeEvent<HTMLSelectElement>
}

function assignTriggerRef(
  targetRef: Ref<HTMLButtonElement> | undefined,
  triggerElement: HTMLButtonElement | null,
): void {
  if (typeof targetRef === 'function') {
    targetRef(triggerElement)
    return
  }
  if (targetRef) {
    ;(targetRef as { current: HTMLButtonElement | null }).current = triggerElement
  }
}

function buildSelectTriggerClassName(params: {
  readonly isGhost: boolean
  readonly isOpen: boolean
  readonly hasLeadingIcon: boolean
  readonly size: StudioSelectSize
  readonly isMono: boolean
  readonly className?: string
}): string {
  const { isGhost, isOpen, hasLeadingIcon, size, isMono, className } = params
  if (!isGhost) {
    return joinClassNames(
      DEFAULT_TRIGGER_BASE_CLASS,
      isOpen && 'border-[var(--studio-accent)]',
      SELECT_SIZE_CLASS[size],
      isMono && 'studio-mono',
      className,
    )
  }
  const hasCustomGhostText = className !== undefined && EXPLICIT_TEXT_COLOR_PATTERN.test(className)
  const hasCustomGhostBg = className !== undefined && EXPLICIT_BG_COLOR_PATTERN.test(className)
  return joinClassNames(
    GHOST_TRIGGER_BASE_CLASS,
    isOpen
      ? GHOST_TRIGGER_OPEN_CLASS
      : joinClassNames(
          !hasCustomGhostBg && GHOST_TRIGGER_IDLE_BG_CLASS,
          !hasCustomGhostText && GHOST_TRIGGER_IDLE_TEXT_CLASS,
        ),
    hasLeadingIcon ? GHOST_SELECT_ICON_SIZE_CLASS[size] : GHOST_SELECT_SIZE_CLASS[size],
    isMono && 'studio-mono',
    className,
  )
}

function handleSelectOpenKeyDown(params: {
  readonly event: KeyboardEvent<HTMLElement>
  readonly isSearchInputFocused: boolean
  readonly filteredOptions: readonly StudioSelectOptionItem[]
  readonly highlightedIndex: number
  readonly onHighlight: (index: number) => void
  readonly onCommitSelection: (nextValue: string) => void
  readonly onCloseMenu: (shouldRestoreFocus: boolean) => void
}): void {
  const { event, isSearchInputFocused, filteredOptions, highlightedIndex } = params
  if (event.key === KEY_ARROW_DOWN || event.key === KEY_ARROW_UP) {
    event.preventDefault()
    const direction: 1 | -1 = event.key === KEY_ARROW_DOWN ? 1 : -1
    const baseIndex =
      highlightedIndex >= 0
        ? highlightedIndex
        : direction === 1
          ? NO_HIGHLIGHTED_INDEX
          : filteredOptions.length
    params.onHighlight(findNextEnabledIndex(filteredOptions, baseIndex, direction))
    return
  }
  if (event.key === KEY_HOME || event.key === KEY_END) {
    event.preventDefault()
    params.onHighlight(findBoundaryEnabledIndex(filteredOptions, event.key === KEY_HOME))
    return
  }
  if (event.key === KEY_ENTER || (event.key === KEY_SPACE && !isSearchInputFocused)) {
    event.preventDefault()
    const activeOption = filteredOptions[highlightedIndex]
    if (activeOption !== undefined && !activeOption.disabled) {
      params.onCommitSelection(activeOption.value)
    }
    return
  }
  if (event.key === KEY_ESCAPE) {
    event.preventDefault()
    event.stopPropagation()
    params.onCloseMenu(true)
    return
  }
  if (event.key === KEY_TAB) {
    params.onCloseMenu(false)
  }
}

function SelectOptionRow(props: {
  readonly id: string
  readonly option: StudioSelectOptionItem
  readonly isSelected: boolean
  readonly isHighlighted: boolean
  readonly onHighlight: () => void
  readonly onSelect: () => void
}): JSX.Element {
  const { id, option, isSelected, isHighlighted, onHighlight, onSelect } = props
  const isDisabled = option.disabled === true

  return (
    <button
      id={id}
      type="button"
      role="option"
      tabIndex={-1}
      disabled={isDisabled}
      data-value={option.value}
      aria-selected={isSelected}
      aria-disabled={isDisabled || undefined}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => {
        if (!isDisabled) onHighlight()
      }}
      onClick={() => {
        if (!isDisabled) onSelect()
      }}
      className={joinClassNames(
        'flex w-full items-center justify-between gap-2 rounded-[var(--studio-radius-xs)] px-2.5 py-1.5 text-left text-xs transition-colors select-none',
        isDisabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer',
        isSelected
          ? 'bg-[var(--studio-accent-soft)] font-medium text-[var(--studio-accent-ink)]'
          : isHighlighted
            ? 'bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'
            : 'text-[var(--studio-ink-primary)]',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="truncate">{option.label}</span>
          {option.badge !== undefined && option.badge.length > 0 && (
            <span className="shrink-0 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--studio-ink-muted)]">
              {option.badge}
            </span>
          )}
        </div>
        {option.description !== undefined && option.description.length > 0 && (
          <div className="mt-0.5 truncate text-[11px] font-normal text-[var(--studio-ink-muted)]">
            {option.description}
          </div>
        )}
      </div>
      {isSelected && (
        <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
      )}
    </button>
  )
}

function useStudioSelectDismissEffects(params: {
  readonly isOpen: boolean
  readonly shouldShowSearch: boolean
  readonly highlightedIndex: number
  readonly listboxId: string
  readonly triggerRef: RefObject<HTMLButtonElement | null>
  readonly menuRef: RefObject<HTMLDivElement | null>
  readonly searchInputRef: RefObject<HTMLInputElement | null>
  readonly closeMenu: (shouldRestoreFocus: boolean) => void
}): void {
  const {
    isOpen,
    shouldShowSearch,
    highlightedIndex,
    listboxId,
    triggerRef,
    menuRef,
    searchInputRef,
    closeMenu,
  } = params

  useEffect(() => {
    if (!isOpen || !shouldShowSearch) return
    searchInputRef.current?.focus({ preventScroll: true })
  }, [isOpen, shouldShowSearch, searchInputRef])

  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (
        target === null ||
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return
      }
      closeMenu(false)
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== KEY_ESCAPE) return
      event.preventDefault()
      closeMenu(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, closeMenu, triggerRef, menuRef])

  useEffect(() => {
    if (!isOpen || highlightedIndex < 0) return
    const optionElement = menuRef.current?.querySelector<HTMLElement>(
      `[id="${formatOptionElementId(listboxId, highlightedIndex)}"]`,
    )
    optionElement?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, highlightedIndex, listboxId, menuRef])
}

function StudioSelectPopover(props: {
  readonly isOpen: boolean
  readonly menuCoords: FloatingDropdownPosition | null
  readonly menuRef: RefObject<HTMLDivElement | null>
  readonly searchInputRef: RefObject<HTMLInputElement | null>
  readonly listboxId: string
  readonly shouldShowSearch: boolean
  readonly searchQuery: string
  readonly groupedEntries: readonly ParsedOptionEntry[]
  readonly resolvedValue: string
  readonly highlightedIndex: number
  readonly onSearchChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onSearchKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  readonly onHighlight: (index: number) => void
  readonly onSelect: (nextValue: string) => void
}): JSX.Element | null {
  const isReducedMotion = useReducedMotion()
  if (typeof document === 'undefined') return null

  const motionTransition = pickTransition(isReducedMotion, TRANSITION_FEATHER_SETTLE)
  const enterOffsetY = props.menuCoords?.isFlipped ? POPOVER_TRAVEL_PX : -POPOVER_TRAVEL_PX
  const exitOffsetY = props.menuCoords?.isFlipped ? POPOVER_EXIT_TRAVEL_PX : -POPOVER_EXIT_TRAVEL_PX

  return createPortal(
    <AnimatePresence>
      {props.isOpen && props.menuCoords !== null && (
        <motion.div
          ref={props.menuRef}
          {...STUDIO_PORTAL_MENU_PROPS}
          initial={{ opacity: 0, y: enterOffsetY, scale: POPOVER_INITIAL_SCALE }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: exitOffsetY, scale: POPOVER_INITIAL_SCALE }}
          transition={motionTransition}
          style={{
            position: 'fixed',
            pointerEvents: 'auto',
            left: props.menuCoords.left,
            minWidth: props.menuCoords.minWidth,
            maxWidth: props.menuCoords.maxWidth,
            ...(props.menuCoords.isFlipped
              ? { bottom: props.menuCoords.bottom }
              : { top: props.menuCoords.top }),
          }}
          className="studio-glass-elevated studio-filament-top z-[70] flex flex-col rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] p-1 shadow-[var(--studio-shadow-float)]"
        >
          {props.shouldShowSearch && (
            <div className="mb-1 flex items-center gap-1.5 border-b border-[var(--studio-hairline)] px-2 pb-1.5 pt-1">
              <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ink-muted)]" />
              <input
                ref={props.searchInputRef}
                type="text"
                value={props.searchQuery}
                aria-label={SEARCH_INPUT_ARIA_LABEL}
                placeholder={SEARCH_INPUT_PLACEHOLDER}
                onChange={props.onSearchChange}
                onKeyDown={props.onSearchKeyDown}
                className="w-full bg-transparent text-xs text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] focus:outline-none focus-visible:outline-none"
              />
            </div>
          )}
          <div
            id={props.listboxId}
            role="listbox"
            style={{ maxHeight: props.menuCoords.maxHeight }}
            className="overflow-y-auto overscroll-contain"
          >
            {props.groupedEntries.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-[var(--studio-ink-muted)] select-none">
                {EMPTY_SEARCH_MESSAGE}
              </div>
            ) : (
              props.groupedEntries.map(({ option, shouldShowGroupHeader }, index) => (
                <Fragment key={`${option.group ?? ''}::${option.value}::${String(index)}`}>
                  {shouldShowGroupHeader && (
                    <div
                      role="presentation"
                      className="studio-overline px-2.5 pt-2 pb-1 text-[10px] select-none"
                    >
                      {option.group}
                    </div>
                  )}
                  <SelectOptionRow
                    id={formatOptionElementId(props.listboxId, index)}
                    option={option}
                    isSelected={option.value === props.resolvedValue}
                    isHighlighted={index === props.highlightedIndex}
                    onHighlight={() => props.onHighlight(index)}
                    onSelect={() => props.onSelect(option.value)}
                  />
                </Fragment>
              ))
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  )
}

/**
 * Custom Columbina combobox with a portaled floating listbox (zero native OS `<select>` popup).
 * Accepts either structured `options` or standard JSX `<option>`/`<optgroup>` children,
 * auto-enables search filtering above ten options, and supports full keyboard navigation.
 */
export function StudioSelect(props: StudioSelectProps): JSX.Element {
  const {
    size = DEFAULT_SELECT_SIZE,
    variant = DEFAULT_SELECT_VARIANT,
    leadingIcon: LeadingIcon,
    isMono = false,
    testId,
    wrapperClassName,
    className,
    children,
    options: structuredOptions,
    placeholder,
    value,
    defaultValue,
    disabled = false,
    name,
    required,
    onChange,
    onValueChange,
    onKeyDown,
    onClick,
    ref,
    ...buttonProps
  } = props

  const listboxId = useId()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const parsedOptions = useMemo(
    () => structuredOptions ?? parseChildrenOptions(children),
    [structuredOptions, children],
  )
  const firstEnabledOption = useMemo(
    () => parsedOptions.find((option) => !option.disabled),
    [parsedOptions],
  )

  const isControlled = value !== undefined
  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() =>
    defaultValue !== undefined
      ? toOptionValueString(defaultValue)
      : (firstEnabledOption?.value ?? ''),
  )
  const resolvedValue = isControlled ? toOptionValueString(value) : uncontrolledValue

  const matchedOption = useMemo(
    () => parsedOptions.find((option) => option.value === resolvedValue),
    [parsedOptions, resolvedValue],
  )
  const displayLabel = matchedOption?.label ?? placeholder ?? parsedOptions[0]?.label ?? ''

  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(NO_HIGHLIGHTED_INDEX)

  const { position: menuCoords, syncPosition } = useFloatingAnchorPosition({
    isOpen,
    anchorRef: triggerRef,
    menuRef,
  })

  const shouldShowSearch = parsedOptions.length > SEARCH_THRESHOLD
  const filteredOptions = useMemo(
    () => filterOptionsByQuery(parsedOptions, searchQuery),
    [parsedOptions, searchQuery],
  )
  const groupedEntries = useMemo(() => groupFilteredOptions(filteredOptions), [filteredOptions])

  const closeMenu = useCallback((shouldRestoreFocus: boolean): void => {
    setIsOpen(false)
    setSearchQuery('')
    setHighlightedIndex(NO_HIGHLIGHTED_INDEX)
    if (shouldRestoreFocus) {
      triggerRef.current?.focus({ preventScroll: true })
    }
  }, [])

  const openMenu = useCallback((): void => {
    if (disabled) return
    syncPosition()
    const selectedIndex = parsedOptions.findIndex(
      (option) => option.value === resolvedValue && !option.disabled,
    )
    const initialIndex =
      selectedIndex >= 0 ? selectedIndex : findBoundaryEnabledIndex(parsedOptions, true)
    setSearchQuery('')
    setHighlightedIndex(initialIndex)
    setIsOpen(true)
  }, [disabled, parsedOptions, resolvedValue, syncPosition])

  const commitSelection = useCallback(
    (nextValue: string): void => {
      if (!isControlled) setUncontrolledValue(nextValue)
      closeMenu(true)
      onValueChange?.(nextValue)
      onChange?.(createSyntheticChangeEvent(nextValue))
    },
    [isControlled, closeMenu, onValueChange, onChange],
  )

  useStudioSelectDismissEffects({
    isOpen,
    shouldShowSearch,
    highlightedIndex,
    listboxId,
    triggerRef,
    menuRef,
    searchInputRef,
    closeMenu,
  })

  const handleOpenNavigationKey = (
    event: KeyboardEvent<HTMLElement>,
    isSearchInputFocused: boolean,
  ): void => {
    handleSelectOpenKeyDown({
      event,
      isSearchInputFocused,
      filteredOptions,
      highlightedIndex,
      onHighlight: setHighlightedIndex,
      onCommitSelection: commitSelection,
      onCloseMenu: closeMenu,
    })
  }

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    onKeyDown?.(event)
    if (event.defaultPrevented || disabled) return
    if (!isOpen) {
      if (
        event.key === KEY_ARROW_DOWN ||
        event.key === KEY_ARROW_UP ||
        event.key === KEY_ENTER ||
        event.key === KEY_SPACE
      ) {
        event.preventDefault()
        openMenu()
      }
      return
    }
    handleOpenNavigationKey(event, false)
  }

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const nextQuery = event.target.value
    setSearchQuery(nextQuery)
    setHighlightedIndex(
      findBoundaryEnabledIndex(filterOptionsByQuery(parsedOptions, nextQuery), true),
    )
  }

  const activeOptionId =
    isOpen && highlightedIndex >= 0 && highlightedIndex < filteredOptions.length
      ? formatOptionElementId(listboxId, highlightedIndex)
      : undefined

  const isGhost = variant === 'ghost'
  const triggerClassName = buildSelectTriggerClassName({
    isGhost,
    isOpen,
    hasLeadingIcon: LeadingIcon !== undefined,
    size,
    isMono,
    className,
  })

  return (
    <div
      className={joinClassNames(
        'relative inline-flex min-w-0 items-center',
        !hasExplicitWrapperSizing(wrapperClassName) && 'w-full',
        wrapperClassName,
      )}
    >
      <button
        {...buttonProps}
        ref={(node) => {
          triggerRef.current = node
          assignTriggerRef(ref, node)
        }}
        type="button"
        role="combobox"
        data-testid={testId}
        disabled={disabled}
        value={resolvedValue}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-required={required || undefined}
        onClick={(event) => {
          onClick?.(event)
          if (event.defaultPrevented || disabled) return
          if (isOpen) {
            closeMenu(false)
          } else {
            openMenu()
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        className={triggerClassName}
      >
        {LeadingIcon && <LeadingIcon aria-hidden className="h-3.5 w-3.5 shrink-0 opacity-80" />}
        <span className="truncate">{displayLabel}</span>
      </button>
      <ChevronDown
        aria-hidden
        className={joinClassNames(
          'pointer-events-none absolute text-[var(--studio-ink-muted)] transition-transform duration-150',
          isOpen && 'rotate-180 text-[var(--studio-accent)]',
          isGhost
            ? GHOST_CHEVRON_CLASS
            : joinClassNames(DEFAULT_CHEVRON_SIZE_CLASS, SELECT_CHEVRON_OFFSET_CLASS[size]),
        )}
      />
      {name !== undefined && (
        <input type="hidden" name={name} value={resolvedValue} disabled={disabled} />
      )}
      <StudioSelectPopover
        isOpen={isOpen}
        menuCoords={menuCoords}
        menuRef={menuRef}
        searchInputRef={searchInputRef}
        listboxId={listboxId}
        shouldShowSearch={shouldShowSearch}
        searchQuery={searchQuery}
        groupedEntries={groupedEntries}
        resolvedValue={resolvedValue}
        highlightedIndex={highlightedIndex}
        onSearchChange={handleSearchChange}
        onSearchKeyDown={(event) => handleOpenNavigationKey(event, true)}
        onHighlight={setHighlightedIndex}
        onSelect={commitSelection}
      />
    </div>
  )
}
