import { Command, MessageSquareCode, Moon, Sun, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion, type Variants } from 'motion/react'
import { type JSX, type ReactNode, useState } from 'react'
import {
  INSTANT_TRANSITION,
  pickTransition,
  SLIDE_OVER_VARIANTS,
  TRANSITION_LABEL_FADE,
} from '../../lib/motion.ts'
import { SlotHost, SlotKind, SlotScope } from '../../slots/index.ts'
import { StudioButton } from '../ui/index.ts'
import { StudioTooltip } from './StudioTooltip.tsx'

const SLOT_INSPECTOR_PANEL = 'inspector.panel'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const QUICK_NAV_LABEL = '快速导航'
const QUICK_NAV_KEY_HINT = 'K'
const QUICK_NAV_TEST_ID = 'topbar-quick-nav-btn'
const QUICK_NAV_LABEL_KEY = 'label'
const QUICK_NAV_SHORTCUT_KEY = 'shortcut'
const FOCUS_VISIBLE_SELECTOR = ':focus-visible'
const TOP_BAR_TOOLTIP_SIDE = 'bottom' as const
const INSPECTOR_DRAWER_KEY = 'studio-inspector'
const COMPANION_TOGGLE_TEST_ID = 'topbar-agent-companion-btn'
const COMPANION_TOOLTIP_LABEL = '侧栏对话 (Ctrl+J)'
const COMPANION_ARIA_LABEL = '伴随式 Agent 对话'
const DARK_THEME = 'dark'
const LIGHT_THEME_LABEL = '切换浅色主题'
const DARK_THEME_LABEL = '切换深色主题'
const THEME_TOGGLE_ARIA_LABEL = '切换浅色深色主题'
const INSPECTOR_DRAWER_ARIA_LABEL = '详情侧滑抽屉'
const INSPECTOR_CLOSE_ARIA_LABEL = '关闭详情栏'
const INSPECTOR_EMPTY_HINT = '选择任意条目查看详情'
const COMPANION_ACTIVE_CLASS =
  'bg-[var(--studio-accent-soft)] text-[var(--studio-accent)] border border-[var(--studio-accent-border)]'
const FADE_HIDDEN_STATE = { opacity: 0 } as const
const FADE_VISIBLE_STATE = { opacity: 1 } as const
const QUICK_NAV_BUTTON_CLASS =
  'studio-press h-8 px-2.5 inline-flex items-center gap-1.5 rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-xs font-medium text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] hover:border-[var(--studio-hairline-strong)] cursor-pointer'
const TOP_BAR_CLASS =
  'sticky top-0 z-20 h-11 px-4 flex items-center justify-between gap-3 studio-glass studio-hairline-b shrink-0'
const INSPECTOR_DRAWER_CLASS =
  'absolute right-0 top-0 bottom-0 z-30 w-80 max-w-full flex flex-col studio-glass-elevated border-l border-[var(--studio-hairline)] overflow-y-auto'

const REDUCED_SLIDE_OVER_VARIANTS: Variants = {
  hidden: { x: '100%', opacity: 0, transition: INSTANT_TRANSITION },
  visible: { x: 0, opacity: 1, transition: INSTANT_TRANSITION },
}

function QuickNavButton(props: { readonly onClick: () => void }): JSX.Element {
  const isReducedMotion = useReducedMotion()
  const labelTransition = pickTransition(isReducedMotion, TRANSITION_LABEL_FADE)
  const [isHovered, setIsHovered] = useState(false)
  const [isFocused, setIsFocused] = useState(false)
  const isExpanded = isHovered || isFocused

  return (
    <button
      type="button"
      data-testid={QUICK_NAV_TEST_ID}
      aria-label={QUICK_NAV_LABEL}
      onClick={props.onClick}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onFocus={(event) => setIsFocused(event.currentTarget.matches(FOCUS_VISIBLE_SELECTOR))}
      onBlur={() => setIsFocused(false)}
      className={QUICK_NAV_BUTTON_CLASS}
    >
      <Command className="w-3.5 h-3.5 shrink-0" />
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={isExpanded ? QUICK_NAV_LABEL_KEY : QUICK_NAV_SHORTCUT_KEY}
          initial={FADE_HIDDEN_STATE}
          animate={FADE_VISIBLE_STATE}
          exit={FADE_HIDDEN_STATE}
          transition={labelTransition}
          className={isExpanded ? 'whitespace-nowrap' : 'studio-mono whitespace-nowrap'}
        >
          {isExpanded ? QUICK_NAV_LABEL : QUICK_NAV_KEY_HINT}
        </motion.span>
      </AnimatePresence>
    </button>
  )
}

function TopBarIconActions(props: {
  readonly theme: 'light' | 'dark'
  readonly isCompanionOpen: boolean
  readonly onToggleCompanion?: () => void
  readonly onToggleTheme: () => void
}): JSX.Element {
  const isDarkTheme = props.theme === DARK_THEME
  const nextThemeLabel = isDarkTheme ? LIGHT_THEME_LABEL : DARK_THEME_LABEL
  return (
    <>
      {props.onToggleCompanion && (
        <StudioTooltip label={COMPANION_TOOLTIP_LABEL} side={TOP_BAR_TOOLTIP_SIDE}>
          <StudioButton
            variant="ghost"
            size="sm"
            isIconOnly
            icon={MessageSquareCode}
            data-testid={COMPANION_TOGGLE_TEST_ID}
            aria-label={COMPANION_ARIA_LABEL}
            aria-pressed={props.isCompanionOpen}
            className={props.isCompanionOpen ? COMPANION_ACTIVE_CLASS : undefined}
            onClick={props.onToggleCompanion}
          />
        </StudioTooltip>
      )}
      <StudioTooltip label={nextThemeLabel} side={TOP_BAR_TOOLTIP_SIDE}>
        <StudioButton
          variant="ghost"
          size="sm"
          isIconOnly
          icon={isDarkTheme ? Sun : Moon}
          aria-label={THEME_TOGGLE_ARIA_LABEL}
          onClick={props.onToggleTheme}
        />
      </StudioTooltip>
    </>
  )
}

/**
 * Sticky Plane-2 glass top bar showing the active route title, command trigger, status pills,
 * Agent companion pane toggle, and theme switch.
 *
 * @param props - Title, isolated badge nodes, theme state, and action callbacks.
 * @returns Top navigation `<header>`.
 */
export function StudioTopBar(props: {
  readonly title: string
  readonly wsStatusBadge: ReactNode
  readonly pendingApprovalBadge: ReactNode
  readonly theme: 'light' | 'dark'
  readonly isCompanionOpen?: boolean
  readonly onOpenCommandPalette: () => void
  readonly onToggleCompanion?: () => void
  readonly onToggleInspector?: () => void
  readonly onToggleTheme: () => void
}): JSX.Element {
  return (
    <header className={TOP_BAR_CLASS}>
      <h1 className="studio-title text-sm truncate">{props.title}</h1>
      <div className="flex items-center gap-2">
        <QuickNavButton onClick={props.onOpenCommandPalette} />
        {props.wsStatusBadge}
        {props.pendingApprovalBadge}
        <TopBarIconActions
          theme={props.theme}
          isCompanionOpen={props.isCompanionOpen === true}
          onToggleCompanion={props.onToggleCompanion ?? props.onToggleInspector}
          onToggleTheme={props.onToggleTheme}
        />
      </div>
    </header>
  )
}

/**
 * Floating right-edge detail drawer positioned inside the workspace frame without dimming main content.
 *
 * @param props - Open state, heading, optional detail content, reduced-motion flag, and close callback.
 * @returns Animated detail drawer `<aside>`.
 */
export function InspectorDrawer(props: {
  readonly isOpen: boolean
  readonly title: string
  readonly content: ReactNode
  readonly isReducedMotion: boolean
  readonly onClose: () => void
}): JSX.Element {
  return (
    <AnimatePresence initial={false}>
      {props.isOpen && (
        <motion.aside
          key={INSPECTOR_DRAWER_KEY}
          aria-label={INSPECTOR_DRAWER_ARIA_LABEL}
          variants={props.isReducedMotion ? REDUCED_SLIDE_OVER_VARIANTS : SLIDE_OVER_VARIANTS}
          initial="hidden"
          animate="visible"
          exit="hidden"
          className={INSPECTOR_DRAWER_CLASS}
        >
          <div className="h-10 px-3 flex items-center justify-between studio-hairline-b shrink-0">
            <span className="studio-title text-xs truncate">{props.title}</span>
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={X}
              aria-label={INSPECTOR_CLOSE_ARIA_LABEL}
              onClick={props.onClose}
            />
          </div>
          <div className="p-3 text-xs space-y-3">
            {props.content ?? (
              <div className="text-[var(--studio-ink-muted)]">{INSPECTOR_EMPTY_HINT}</div>
            )}
            <SlotHost
              targetSlot={SLOT_INSPECTOR_PANEL}
              kind={SlotKind.LIST}
              context={ROOT_SLOT_CONTEXT}
            />
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}
