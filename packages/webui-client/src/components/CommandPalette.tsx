import * as Dialog from '@radix-ui/react-dialog'
import { Command, Search } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import {
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { MODAL_BACKDROP_VARIANTS, MODAL_PANEL_VARIANTS } from '../lib/motion.ts'
import type { StudioIconComponent } from './ui/ui-helpers.ts'

const COMMAND_SHORTCUT_KEY = 'k'
const KEY_EVENT_NAME = 'keydown'
const KEY_NEXT = 'ArrowDown'
const KEY_PREVIOUS = 'ArrowUp'
const KEY_CONFIRM = 'Enter'

const SEARCH_INPUT_ARIA_LABEL = '搜索命令'
const SEARCH_INPUT_PLACEHOLDER = '输入命令、页面名称或快捷操作...'
const EMPTY_RESULTS_LABEL = '未找到匹配命令'
const PALETTE_DIALOG_TITLE = '全局命令面板'
const PALETTE_DIALOG_DESCRIPTION = '搜索并快速跳转工作台视图或执行操作'

const SEARCH_INPUT_CLASS =
  'w-full bg-transparent text-sm outline-none shadow-none focus:outline-none focus:shadow-none focus-visible:outline-none focus-visible:shadow-none text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)]'
const PALETTE_ITEM_BASE_CLASS =
  'studio-press w-full h-8 flex items-center justify-between px-2.5 rounded-[var(--studio-radius-sm)] text-left text-xs cursor-pointer'
const PALETTE_ITEM_SELECTED_CLASS =
  'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
const PALETTE_ITEM_IDLE_CLASS =
  'text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
const PALETTE_OVERLAY_CLASS =
  'fixed inset-0 z-50 flex items-start justify-center px-4 pt-[14vh] pb-8 bg-[var(--studio-backdrop)] backdrop-blur-[2px]'
const PALETTE_PANEL_CLASS =
  'studio-glass-elevated w-[min(560px,92vw)] rounded-[var(--studio-radius-lg)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)] overflow-hidden'

/** Single actionable item displayed in {@link CommandPalette}. */
export interface CommandPaletteAction {
  /** Unique command identifier. */
  readonly id: string
  /** Display title rendered in the palette list. */
  readonly label: string
  /** Grouping header (e.g. `'导航'`, `'已装载插件'`). */
  readonly section: string
  /** Optional leading icon displayed beside the action label. */
  readonly icon?: StudioIconComponent
  /** Optional shortcut hint shown on the trailing edge. */
  readonly shortcut?: string
  /** Extra search terms matched case-insensitively. */
  readonly keywords?: readonly string[]
  /** Action executed when selected. */
  readonly onSelect: () => void
}

/** Props accepted by {@link CommandPalette}. */
export interface CommandPaletteProps {
  /** Controlled open state. */
  readonly isOpen: boolean
  /** Callback invoked when open state changes. */
  readonly onOpenChange: (isOpen: boolean) => void
  /** Actionable command entries shown in the palette. */
  readonly actions: readonly CommandPaletteAction[]
}

interface ActionSectionGroup {
  readonly section: string
  readonly items: readonly {
    readonly action: CommandPaletteAction
    readonly flatIndex: number
  }[]
}

function isMatchingCommandQuery(action: CommandPaletteAction, normalizedQuery: string): boolean {
  return (
    normalizedQuery.length === 0 ||
    action.label.toLowerCase().includes(normalizedQuery) ||
    action.section.toLowerCase().includes(normalizedQuery) ||
    (action.keywords ?? []).some((keyword) => keyword.toLowerCase().includes(normalizedQuery))
  )
}

function groupActionsBySection(actions: readonly CommandPaletteAction[]): {
  readonly groups: readonly ActionSectionGroup[]
  readonly orderedActions: readonly CommandPaletteAction[]
} {
  const sectionBuckets = new Map<string, CommandPaletteAction[]>()
  for (const action of actions) {
    const existingBucket = sectionBuckets.get(action.section)
    if (existingBucket) existingBucket.push(action)
    else sectionBuckets.set(action.section, [action])
  }

  const groups: ActionSectionGroup[] = []
  const orderedActions: CommandPaletteAction[] = []
  for (const [section, sectionActions] of sectionBuckets.entries()) {
    const items = sectionActions.map((action) => {
      const flatIndex = orderedActions.length
      orderedActions.push(action)
      return { action, flatIndex }
    })
    groups.push({ section, items })
  }
  return { groups, orderedActions }
}

function useCommandPaletteShortcut(isOpen: boolean, onOpenChange: (isOpen: boolean) => void): void {
  useEffect(() => {
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === COMMAND_SHORTCUT_KEY) {
        event.preventDefault()
        onOpenChange(!isOpen)
      }
    }
    window.addEventListener(KEY_EVENT_NAME, handleGlobalKeyDown)
    return () => window.removeEventListener(KEY_EVENT_NAME, handleGlobalKeyDown)
  }, [isOpen, onOpenChange])
}

function CommandSearchBar(props: {
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly query: string
  readonly onChangeQuery: (nextQuery: string) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-2.5 px-3.5 py-2.5 studio-hairline-b">
      <Search className="w-4 h-4 text-[var(--studio-ink-muted)] shrink-0" />
      <input
        ref={props.inputRef}
        type="text"
        aria-label={SEARCH_INPUT_ARIA_LABEL}
        value={props.query}
        onChange={(event) => props.onChangeQuery(event.target.value)}
        onKeyDown={props.onKeyDown}
        placeholder={SEARCH_INPUT_PLACEHOLDER}
        className={SEARCH_INPUT_CLASS}
      />
      <kbd className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] studio-mono rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)]">
        <Command className="w-2.5 h-2.5" />K
      </kbd>
    </div>
  )
}

function CommandResultList(props: {
  readonly groups: readonly ActionSectionGroup[]
  readonly activeIndex: number
  readonly onExecute: (action: CommandPaletteAction) => void
}): JSX.Element {
  if (props.groups.length === 0) {
    return (
      <div className="px-4 py-8 text-center text-xs text-[var(--studio-ink-muted)]">
        {EMPTY_RESULTS_LABEL}
      </div>
    )
  }
  return (
    <div className="max-h-72 overflow-y-auto py-1.5">
      {props.groups.map((group, groupIndex) => (
        <div
          key={group.section}
          className={groupIndex > 0 ? 'mt-1.5 pt-1.5 studio-hairline-t' : ''}
        >
          <div className="px-3.5 py-1 studio-overline">{group.section}</div>
          <div className="px-1.5 space-y-0.5">
            {group.items.map(({ action, flatIndex }) => {
              const isSelected = flatIndex === props.activeIndex
              const ActionIcon = action.icon
              return (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => props.onExecute(action)}
                  className={`${PALETTE_ITEM_BASE_CLASS} ${
                    isSelected ? PALETTE_ITEM_SELECTED_CLASS : PALETTE_ITEM_IDLE_CLASS
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    {ActionIcon !== undefined && (
                      <ActionIcon className="w-3.5 h-3.5 shrink-0 text-[var(--studio-ink-muted)]" />
                    )}
                    <span className="truncate">{action.label}</span>
                  </span>
                  {action.shortcut !== undefined && (
                    <kbd className="studio-mono text-[10px] text-[var(--studio-ink-muted)] shrink-0 ml-2">
                      {action.shortcut}
                    </kbd>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

function computeNextPaletteIndex(key: string, currentIndex: number, total: number): number | null {
  if (total === 0) return null
  if (key === KEY_NEXT) return (currentIndex + 1) % total
  if (key === KEY_PREVIOUS) return (currentIndex - 1 + total) % total
  return null
}

function dispatchPaletteKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  activeIndex: number,
  orderedActions: readonly CommandPaletteAction[],
  setActiveIndex: (index: number) => void,
  onExecute: (action: CommandPaletteAction | undefined) => void,
): void {
  const nextIndex = computeNextPaletteIndex(event.key, activeIndex, orderedActions.length)
  if (nextIndex !== null) {
    event.preventDefault()
    setActiveIndex(nextIndex)
  } else if (event.key === KEY_CONFIRM) {
    event.preventDefault()
    onExecute(orderedActions[activeIndex])
  }
}

function usePaletteState(
  isOpen: boolean,
  actions: readonly CommandPaletteAction[],
  onOpenChange: (isOpen: boolean) => void,
) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  useCommandPaletteShortcut(isOpen, onOpenChange)

  const { groups, orderedActions } = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    const filtered = actions.filter((action) => isMatchingCommandQuery(action, normalizedQuery))
    return groupActionsBySection(filtered)
  }, [actions, query])

  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus({ preventScroll: true })
      return
    }
    setQuery('')
    setActiveIndex(0)
  }, [isOpen])

  const executeAction = (action: CommandPaletteAction | undefined): void => {
    if (!action) return
    onOpenChange(false)
    action.onSelect()
  }

  const handleQueryChange = (nextQuery: string): void => {
    setQuery(nextQuery)
    setActiveIndex(0)
  }

  return {
    query,
    activeIndex,
    searchInputRef,
    groups,
    executeAction,
    handleQueryChange,
    handleInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) =>
      dispatchPaletteKeyDown(event, activeIndex, orderedActions, setActiveIndex, executeAction),
  }
}

/**
 * Accessible global `⌘K / Ctrl+K` command palette built on Radix Dialog and Plane-4 glass.
 *
 * @param props - Controlled open state and searchable action catalog.
 * @returns Animated modal command palette overlay.
 */
export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const palette = usePaletteState(props.isOpen, props.actions, props.onOpenChange)
  return (
    <Dialog.Root open={props.isOpen} onOpenChange={props.onOpenChange}>
      <AnimatePresence>
        {props.isOpen && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                variants={MODAL_BACKDROP_VARIANTS}
                initial="hidden"
                animate="visible"
                exit="hidden"
                className={PALETTE_OVERLAY_CLASS}
              >
                <Dialog.Content
                  asChild
                  forceMount
                  aria-label={PALETTE_DIALOG_TITLE}
                  onOpenAutoFocus={(event) => {
                    event.preventDefault()
                    palette.searchInputRef.current?.focus({ preventScroll: true })
                  }}
                >
                  <motion.div
                    variants={MODAL_PANEL_VARIANTS}
                    initial="hidden"
                    animate="visible"
                    exit="exit"
                    className={PALETTE_PANEL_CLASS}
                  >
                    <Dialog.Title className="sr-only">{PALETTE_DIALOG_TITLE}</Dialog.Title>
                    <Dialog.Description className="sr-only">
                      {PALETTE_DIALOG_DESCRIPTION}
                    </Dialog.Description>
                    <CommandSearchBar
                      inputRef={palette.searchInputRef}
                      query={palette.query}
                      onChangeQuery={palette.handleQueryChange}
                      onKeyDown={palette.handleInputKeyDown}
                    />
                    <CommandResultList
                      groups={palette.groups}
                      activeIndex={palette.activeIndex}
                      onExecute={palette.executeAction}
                    />
                  </motion.div>
                </Dialog.Content>
              </motion.div>
            </Dialog.Overlay>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}
