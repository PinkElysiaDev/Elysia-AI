import {
  Activity,
  Bell,
  Command,
  Filter,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  RefreshCw,
  ScrollText,
  Settings2,
  Sun,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { ComponentType, JSX, ReactNode } from 'react'
import { SlotHost, SlotKind, SlotScope } from '../slots/index.ts'

const SPRING_TRANSITION = { type: 'spring' as const, stiffness: 420, damping: 36 }
const INSTANT_TRANSITION = { duration: 0 }
const MS_PER_SECOND = 1000
const RECONNECT_BANNER_HEIGHT_PX = 32
const UPDATE_BANNER_HEIGHT_PX = 34
const INSPECTOR_SLIDE_OFFSET_PX = 320

/** Available top-level Studio navigation pages. */
export const StudioPage = {
  DASHBOARD: 'dashboard',
  CONFIG: 'config',
  FILTERS: 'filters',
  LOGS: 'logs',
  CHAT: 'chat',
} as const

/** Union of built-in Studio navigation routes. */
export type StudioPage = (typeof StudioPage)[keyof typeof StudioPage]

/** Connection lifecycle state displayed by the non-blocking WS status bar. */
export type StudioWsStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'catching_up'
  | 'disconnected'

/** Props accepted by `StudioShell`. */
export interface StudioShellProps {
  readonly activePage: StudioPage
  readonly onSelectPage: (page: StudioPage) => void
  readonly theme: 'light' | 'dark'
  readonly onToggleTheme: () => void
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar: () => void
  readonly wsStatus: StudioWsStatus
  readonly lastSeq: number | null
  readonly nextRetryMs: number
  readonly hasBuildUpdate: boolean
  readonly onApplyBuildUpdate: () => void
  readonly pendingApprovalCount: number
  readonly onOpenCommandPalette: () => void
  readonly isInspectorOpen: boolean
  readonly inspectorTitle: string
  readonly inspectorContent?: ReactNode
  readonly onToggleInspector: () => void
  readonly children: ReactNode
}

interface NavItemDefinition {
  readonly id: StudioPage
  readonly label: string
  readonly icon: ComponentType<{ className?: string }>
}

const NAV_ITEMS: readonly NavItemDefinition[] = [
  { id: StudioPage.DASHBOARD, label: '仪表盘与诊断', icon: Activity },
  { id: StudioPage.CONFIG, label: '配置与插件', icon: Settings2 },
  { id: StudioPage.FILTERS, label: '过滤器规则', icon: Filter },
  { id: StudioPage.LOGS, label: '实时日志流', icon: ScrollText },
  { id: StudioPage.CHAT, label: '对话与审批', icon: MessageSquare },
]

function formatReconnectLabel(wsStatus: StudioWsStatus, nextRetryMs: number): string {
  if (wsStatus === 'catching_up') return '已恢复连接，正在按游标增量补洞同步中…'
  if (wsStatus === 'connecting') return '正在连接控制平面事件通道…'
  const seconds = Math.max(1, Math.round(nextRetryMs / MS_PER_SECOND))
  return `与控制平面断开，${seconds} 秒后自动重连（当前页面与未保存草稿已完整保留）`
}

function WsReconnectBanner(props: {
  readonly wsStatus: StudioWsStatus
  readonly nextRetryMs: number
  readonly isReducedMotion: boolean
}): JSX.Element {
  const isVisible =
    props.wsStatus === 'reconnecting' ||
    props.wsStatus === 'disconnected' ||
    props.wsStatus === 'catching_up'
  const transition = props.isReducedMotion ? INSTANT_TRANSITION : SPRING_TRANSITION
  return (
    <AnimatePresence initial={false}>
      {isVisible && (
        <motion.div
          key="ws-reconnect-bar"
          role="status"
          data-testid="ws-reconnect-banner"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: RECONNECT_BANNER_HEIGHT_PX, opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
          className="overflow-hidden flex items-center justify-center gap-2 px-4 text-xs bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] studio-hairline-b"
        >
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          <span>{formatReconnectLabel(props.wsStatus, props.nextRetryMs)}</span>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function BuildUpdateBanner(props: {
  readonly hasBuildUpdate: boolean
  readonly onApplyBuildUpdate: () => void
  readonly isReducedMotion: boolean
}): JSX.Element {
  const transition = props.isReducedMotion ? INSTANT_TRANSITION : SPRING_TRANSITION
  return (
    <AnimatePresence initial={false}>
      {props.hasBuildUpdate && (
        <motion.div
          key="build-update-bar"
          role="status"
          data-testid="build-update-banner"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: UPDATE_BANNER_HEIGHT_PX, opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
          className="overflow-hidden flex items-center justify-center gap-3 px-4 text-xs bg-[var(--studio-info-soft)] text-[var(--studio-info)] studio-hairline-b"
        >
          <span>检测到控制台新版本（前端构建哈希已更新），当前草稿不会自动丢失。</span>
          <button
            type="button"
            onClick={props.onApplyBuildUpdate}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--studio-info-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            点击刷新应用更新
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function SidebarNavButton(props: {
  readonly item: NavItemDefinition
  readonly isActive: boolean
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly onSelect: () => void
}): JSX.Element {
  const IconComponent = props.item.icon
  const transition = props.isReducedMotion ? INSTANT_TRANSITION : SPRING_TRANSITION
  return (
    <button
      type="button"
      aria-current={props.isActive ? 'page' : undefined}
      onClick={props.onSelect}
      className={`relative w-full flex items-center gap-2.5 px-2.5 py-2 rounded text-xs cursor-pointer ${
        props.isActive
          ? 'text-[var(--studio-accent-ink)] font-medium'
          : 'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
      }`}
    >
      {props.isActive && (
        <motion.span
          layoutId={props.isReducedMotion ? undefined : 'studio-nav-pill'}
          transition={transition}
          className="absolute inset-0 rounded bg-[var(--studio-accent-soft)] -z-0"
        />
      )}
      <IconComponent className="w-4 h-4 shrink-0 relative z-10" />
      {!props.isSidebarCollapsed && (
        <span className="relative z-10 truncate">{props.item.label}</span>
      )}
    </button>
  )
}

function SidebarHeader(props: {
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar: () => void
}): JSX.Element {
  return (
    <div className="h-11 px-3 flex items-center justify-between studio-hairline-b">
      {!props.isSidebarCollapsed && (
        <span className="text-xs font-semibold tracking-wide truncate">Elysia-AI Studio</span>
      )}
      <button
        type="button"
        aria-label={props.isSidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
        onClick={props.onToggleSidebar}
        className="p-1 rounded text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        {props.isSidebarCollapsed ? (
          <PanelLeftOpen className="w-4 h-4" />
        ) : (
          <PanelLeftClose className="w-4 h-4" />
        )}
      </button>
    </div>
  )
}

function SidebarRail(props: {
  readonly activePage: StudioPage
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly onSelectPage: (page: StudioPage) => void
  readonly onToggleSidebar: () => void
}): JSX.Element {
  const widthClass = props.isSidebarCollapsed ? 'w-14' : 'w-52'
  return (
    <aside
      aria-label="主导航栏"
      className={`shrink-0 flex flex-col bg-[var(--studio-surface)] studio-hairline-r transition-[width] duration-150 ${widthClass}`}
    >
      <SidebarHeader
        isSidebarCollapsed={props.isSidebarCollapsed}
        onToggleSidebar={props.onToggleSidebar}
      />
      <nav className="flex-1 py-2 px-2 space-y-0.5">
        {NAV_ITEMS.map((item) => (
          <SidebarNavButton
            key={item.id}
            item={item}
            isActive={props.activePage === item.id}
            isSidebarCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
            onSelect={() => props.onSelectPage(item.id)}
          />
        ))}
        <div className="pt-2 mt-2 studio-hairline-t">
          <SlotHost
            targetSlot="nav.sidebar"
            kind={SlotKind.LIST}
            context={{ scope: SlotScope.ROOT }}
          />
        </div>
      </nav>
    </aside>
  )
}

function WsStatusPill(props: {
  readonly wsStatus: StudioWsStatus
  readonly lastSeq: number | null
}): JSX.Element {
  return (
    <span
      data-testid="ws-status-indicator"
      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] studio-mono rounded border border-[var(--studio-hairline)]"
    >
      {props.wsStatus === 'connected' ? (
        <Wifi className="w-3 h-3 text-[var(--studio-ok)]" />
      ) : (
        <WifiOff className="w-3 h-3 text-[var(--studio-warn)]" />
      )}
      <span>{props.wsStatus}</span>
      {props.lastSeq !== null && (
        <span className="text-[var(--studio-ink-muted)]">#{props.lastSeq}</span>
      )}
    </span>
  )
}

function TopBarIconActions(props: {
  readonly theme: 'light' | 'dark'
  readonly onToggleInspector: () => void
  readonly onToggleTheme: () => void
}): JSX.Element {
  return (
    <>
      <button
        type="button"
        aria-label="切换侧滑详情抽屉"
        onClick={props.onToggleInspector}
        className="p-1.5 rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <PanelRight className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        aria-label="切换浅色深色主题"
        onClick={props.onToggleTheme}
        className="p-1.5 rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        {props.theme === 'dark' ? (
          <Sun className="w-3.5 h-3.5" />
        ) : (
          <Moon className="w-3.5 h-3.5" />
        )}
      </button>
    </>
  )
}

function StudioTopBar(props: {
  readonly title: string
  readonly wsStatus: StudioWsStatus
  readonly lastSeq: number | null
  readonly pendingApprovalCount: number
  readonly theme: 'light' | 'dark'
  readonly onOpenCommandPalette: () => void
  readonly onOpenApprovals: () => void
  readonly onToggleInspector: () => void
  readonly onToggleTheme: () => void
}): JSX.Element {
  return (
    <header className="h-11 px-4 flex items-center justify-between gap-3 bg-[var(--studio-surface)] studio-hairline-b shrink-0">
      <h1 className="text-sm font-medium truncate">{props.title}</h1>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={props.onOpenCommandPalette}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <Command className="w-3 h-3" />
          <span>命令面板</span>
          <span className="studio-mono text-[10px] opacity-70">⌘K</span>
        </button>
        <WsStatusPill wsStatus={props.wsStatus} lastSeq={props.lastSeq} />
        {props.pendingApprovalCount > 0 && (
          <button
            type="button"
            onClick={props.onOpenApprovals}
            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] cursor-pointer"
          >
            <Bell className="w-3 h-3" />
            <span>{props.pendingApprovalCount} 待审批</span>
          </button>
        )}
        <TopBarIconActions
          theme={props.theme}
          onToggleInspector={props.onToggleInspector}
          onToggleTheme={props.onToggleTheme}
        />
      </div>
    </header>
  )
}

function InspectorDrawer(props: {
  readonly isOpen: boolean
  readonly title: string
  readonly content: ReactNode
  readonly isReducedMotion: boolean
  readonly onClose: () => void
}): JSX.Element {
  const transition = props.isReducedMotion ? INSTANT_TRANSITION : SPRING_TRANSITION
  return (
    <AnimatePresence initial={false}>
      {props.isOpen && (
        <motion.aside
          key="studio-inspector"
          aria-label="Inspector 侧滑抽屉"
          initial={{ x: INSPECTOR_SLIDE_OFFSET_PX, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: INSPECTOR_SLIDE_OFFSET_PX, opacity: 0 }}
          transition={transition}
          className="w-80 shrink-0 flex flex-col bg-[var(--studio-surface)] studio-hairline-l overflow-y-auto"
        >
          <div className="h-10 px-3 flex items-center justify-between studio-hairline-b shrink-0">
            <span className="text-xs font-medium truncate">{props.title}</span>
            <button
              type="button"
              aria-label="关闭 Inspector"
              onClick={props.onClose}
              className="p-1 rounded text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="p-3 text-xs space-y-3">
            {props.content ?? (
              <div className="text-[var(--studio-ink-muted)]">
                在工作台任一视图点击条目即可在此查看结构化详情，不打断主列表上下文。
              </div>
            )}
            <SlotHost
              targetSlot="inspector.panel"
              kind={SlotKind.LIST}
              context={{ scope: SlotScope.ROOT }}
            />
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}

/**
 * Borderless hairline Studio shell with non-blocking WS reconnect bar, gentle `clientBuildHash`
 * update banner, collapsible left navigation rail, and spring slide-over Inspector drawer.
 *
 * @param props - Navigation, connection status, theme, and Inspector controls.
 * @returns Full-viewport control plane application frame.
 */
export function StudioShell(props: StudioShellProps): JSX.Element {
  const isReducedMotion = Boolean(useReducedMotion())
  const activeTitle = NAV_ITEMS.find((item) => item.id === props.activePage)?.label ?? '控制台'
  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)]">
      <WsReconnectBanner
        wsStatus={props.wsStatus}
        nextRetryMs={props.nextRetryMs}
        isReducedMotion={isReducedMotion}
      />
      <BuildUpdateBanner
        hasBuildUpdate={props.hasBuildUpdate}
        onApplyBuildUpdate={props.onApplyBuildUpdate}
        isReducedMotion={isReducedMotion}
      />
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <SidebarRail
          activePage={props.activePage}
          isSidebarCollapsed={props.isSidebarCollapsed}
          isReducedMotion={isReducedMotion}
          onSelectPage={props.onSelectPage}
          onToggleSidebar={props.onToggleSidebar}
        />
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <StudioTopBar
            title={activeTitle}
            wsStatus={props.wsStatus}
            lastSeq={props.lastSeq}
            pendingApprovalCount={props.pendingApprovalCount}
            theme={props.theme}
            onOpenCommandPalette={props.onOpenCommandPalette}
            onOpenApprovals={() => props.onSelectPage(StudioPage.CHAT)}
            onToggleInspector={props.onToggleInspector}
            onToggleTheme={props.onToggleTheme}
          />
          <div className="flex-1 min-h-0 flex overflow-hidden relative">
            <main className="flex-1 min-w-0 overflow-y-auto">{props.children}</main>
            <InspectorDrawer
              isOpen={props.isInspectorOpen}
              title={props.inspectorTitle}
              content={props.inspectorContent}
              isReducedMotion={isReducedMotion}
              onClose={props.onToggleInspector}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
