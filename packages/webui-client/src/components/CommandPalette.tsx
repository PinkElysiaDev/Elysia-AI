import * as Dialog from '@radix-ui/react-dialog'
import { Command, Search } from 'lucide-react'
import {
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

const COMMAND_SHORTCUT_KEY = 'k'

/** Single actionable item displayed in `CommandPalette`. */
export interface CommandPaletteAction {
  /** Unique command identifier. */
  readonly id: string
  /** Display title rendered in the palette list. */
  readonly label: string
  /** Grouping header (e.g. `'导航'`, `'控制平面'`). */
  readonly section: string
  /** Optional shortcut hint shown on the trailing edge. */
  readonly shortcut?: string
  /** Extra search terms matched case-insensitively. */
  readonly keywords?: readonly string[]
  /** Action executed when selected. */
  readonly onSelect: () => void
}

/** Props accepted by `CommandPalette`. */
export interface CommandPaletteProps {
  /** Controlled open state. */
  readonly isOpen: boolean
  /** Callback invoked when open state changes. */
  readonly onOpenChange: (isOpen: boolean) => void
  /** Actionable command entries shown in the palette. */
  readonly actions: readonly CommandPaletteAction[]
}

function isMatchingCommandQuery(action: CommandPaletteAction, normalizedQuery: string): boolean {
  return (
    normalizedQuery.length === 0 ||
    action.label.toLowerCase().includes(normalizedQuery) ||
    action.section.toLowerCase().includes(normalizedQuery) ||
    (action.keywords ?? []).some((word) => word.toLowerCase().includes(normalizedQuery))
  )
}

function useCommandPaletteShortcut(isOpen: boolean, onOpenChange: (isOpen: boolean) => void): void {
  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === COMMAND_SHORTCUT_KEY) {
        event.preventDefault()
        onOpenChange(!isOpen)
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [isOpen, onOpenChange])
}

function CommandSearchBar(props: {
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly query: string
  readonly onChangeQuery: (value: string) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-2 px-3 py-2.5 studio-hairline-b">
      <Search className="w-4 h-4 text-[var(--studio-ink-muted)] shrink-0" />
      <input
        ref={props.inputRef}
        type="text"
        aria-label="搜索命令"
        value={props.query}
        onChange={(event) => props.onChangeQuery(event.target.value)}
        onKeyDown={props.onKeyDown}
        placeholder="输入命令、页面名称或快捷操作..."
        className="w-full bg-transparent text-sm outline-none text-[var(--studio-ink-primary)]"
      />
      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] studio-mono rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)]">
        <Command className="w-2.5 h-2.5" />K
      </span>
    </div>
  )
}

function CommandResultList(props: {
  readonly actions: readonly CommandPaletteAction[]
  readonly activeIndex: number
  readonly onExecute: (action: CommandPaletteAction) => void
}): JSX.Element {
  if (props.actions.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
        未找到匹配命令
      </div>
    )
  }
  return (
    <div className="max-h-72 overflow-y-auto divide-y divide-[var(--studio-hairline)]">
      {props.actions.map((action, index) => (
        <button
          key={action.id}
          type="button"
          onClick={() => props.onExecute(action)}
          className={`w-full flex items-center justify-between px-3 py-2 text-left text-xs cursor-pointer ${
            index === props.activeIndex
              ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
              : 'hover:bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'
          }`}
        >
          <div>
            <span className="font-medium">{action.label}</span>
            <span className="ml-2 text-[11px] text-[var(--studio-ink-muted)]">
              {action.section}
            </span>
          </div>
          {action.shortcut && (
            <span className="studio-mono text-[10px] text-[var(--studio-ink-muted)]">
              {action.shortcut}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}

function computeNextPaletteIndex(key: string, currentIndex: number, total: number): number | null {
  if (total === 0) return null
  if (key === 'ArrowDown') return (currentIndex + 1) % total
  if (key === 'ArrowUp') return (currentIndex - 1 + total) % total
  return null
}

function dispatchPaletteKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  activeIndex: number,
  filteredActions: readonly CommandPaletteAction[],
  setActiveIndex: (index: number) => void,
  onExecute: (action: CommandPaletteAction | undefined) => void,
): void {
  const nextIndex = computeNextPaletteIndex(event.key, activeIndex, filteredActions.length)
  if (nextIndex !== null) {
    event.preventDefault()
    setActiveIndex(nextIndex)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    onExecute(filteredActions[activeIndex])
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

  const filteredActions = useMemo(
    () => actions.filter((action) => isMatchingCommandQuery(action, query.trim().toLowerCase())),
    [actions, query],
  )
  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus()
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

  return {
    query,
    setQuery,
    activeIndex,
    setActiveIndex,
    searchInputRef,
    filteredActions,
    executeAction,
    onInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) =>
      dispatchPaletteKeyDown(event, activeIndex, filteredActions, setActiveIndex, executeAction),
  }
}

/**
 * Accessible global `⌘K / Ctrl+K` command palette built on Radix Dialog.
 *
 * @param props - Controlled open state and searchable action catalog.
 * @returns Modal command palette overlay.
 */
export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const palette = usePaletteState(props.isOpen, props.actions, props.onOpenChange)
  return (
    <Dialog.Root open={props.isOpen} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-label="全局命令面板"
          className="fixed left-1/2 top-[16%] z-50 w-[min(560px,92vw)] -translate-x-1/2 border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] rounded-md overflow-hidden"
        >
          <Dialog.Title className="sr-only">全局命令面板</Dialog.Title>
          <Dialog.Description className="sr-only">
            搜索并快速跳转工作台视图或执行控制平面操作
          </Dialog.Description>
          <CommandSearchBar
            inputRef={palette.searchInputRef}
            query={palette.query}
            onChangeQuery={(value) => {
              palette.setQuery(value)
              palette.setActiveIndex(0)
            }}
            onKeyDown={palette.onInputKeyDown}
          />
          <CommandResultList
            actions={palette.filteredActions}
            activeIndex={palette.activeIndex}
            onExecute={palette.executeAction}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
