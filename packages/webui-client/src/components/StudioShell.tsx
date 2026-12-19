import type {
  ControlPlaneInstalledPluginSummary,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import {
  Activity,
  Bell,
  Blocks,
  Brain,
  Code2,
  Command,
  Filter,
  MessageSquare,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Puzzle,
  Radio,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Sun,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ComponentType, type JSX, type ReactNode, useEffect } from 'react'
import { PLUGIN_CATEGORIES } from '../lib/plugin-categories.ts'
import { isPluginIdMatchingPackage, type StudioRoute, StudioRouteKind } from '../lib/router.ts'
import { SlotHost, SlotKind, SlotScope } from '../slots/index.ts'

const SPRING_TRANSITION = { type: 'spring' as const, stiffness: 420, damping: 36 }
const INSTANT_TRANSITION = { duration: 0 }
const MS_PER_SECOND = 1000
const RECONNECT_BANNER_HEIGHT_PX = 32
const UPDATE_BANNER_HEIGHT_PX = 34
const INSPECTOR_SLIDE_OFFSET_PX = 320
const SIDEBAR_TOGGLE_SHORTCUT_KEY = 'b'

const PLUGIN_PACKAGE_RUNTIME = '@elysia-ai/plugin-runtime'
const PLUGIN_PACKAGE_MEMORY = '@elysia-ai/plugin-memory'
const PLUGIN_PACKAGE_MCP = '@elysia-ai/plugin-mcp'

const TAB_CONFIG = 'config'
const TAB_FILTERS = 'filters'
const TAB_PERMISSIONS = 'permissions'
const TAB_CHANNELS = 'channels'
const TAB_MEMORY = 'memory'
const TAB_INSPECTOR = 'inspector'

const DEFAULT_NAV_PAGE_ORDER = 100
const COLLAPSED_SIDEBAR_WIDTH_CLASS = 'w-14'
const EXPANDED_SIDEBAR_WIDTH_CLASS = 'w-[264px]'
const SLOT_NAV_SIDEBAR = 'nav.sidebar'
const SLOT_INSPECTOR_PANEL = 'inspector.panel'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const

const STATUS_DOT_ACTIVE = 'bg-emerald-500'
const STATUS_DOT_WARN = 'bg-amber-500'
const STATUS_DOT_DISABLED = 'bg-slate-400'

/** Available top-level Studio navigation pages (preserved for backwards compatibility). */
export const StudioPage = {
  DASHBOARD: 'dashboard',
  PLUGINS: 'plugins',
  CONFIG: 'config',
  FILTERS: 'filters',
  PERMISSIONS: 'permissions',
  CHANNELS: 'channels',
  MEMORY: 'memory',
  LOGS: 'logs',
  CHAT: 'chat',
  EXTENSIONS: 'extensions',
  CUSTOM_NAV: 'custom-nav',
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

/** Props accepted by {@link StudioShell}. */
export interface StudioShellProps {
  readonly activePage: StudioPage
  readonly onSelectPage: (page: StudioPage) => void
  /** Optional typed History API route driving active highlight and top bar title. */
  readonly activeRoute?: StudioRoute
  /** Optional typed route navigation callback wired by the root router. */
  readonly onNavigateRoute?: (route: StudioRoute) => void
  /** Optional configured & core plugins rendered as a grouped tree inside the expanded sidebar. */
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  /** Optional manifest MCP Apps used to detect standalone/orphan apps for `扩展工作区`. */
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly theme: 'light' | 'dark'
  readonly onToggleTheme: () => void
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar: () => void
  /** Optional direct WS status override (omit when using isolated `<WsStatusBadge />`). */
  readonly wsStatus?: StudioWsStatus
  /** Optional direct WS cursor override (omit when using isolated `<WsStatusBadge />`). */
  readonly lastSeq?: number | null
  /** Optional direct reconnect backoff override (omit when using `topBanners`). */
  readonly nextRetryMs?: number
  /** Optional direct build-update banner override (omit when using `topBanners`). */
  readonly hasBuildUpdate?: boolean
  /** Optional explicit refresh callback invoked when the user clicks the build-update banner. */
  readonly onApplyBuildUpdate?: () => void
  /** Optional direct pending-approval badge count (omit when using `pendingApprovalBadge`). */
  readonly pendingApprovalCount?: number
  /** Isolated leaf node rendering live WS status without re-rendering the shell tree. */
  readonly wsStatusBadge?: ReactNode
  /** Isolated leaf node rendering live reconnect/update/system-notice banners. */
  readonly topBanners?: ReactNode
  /** Isolated leaf node rendering live pending-approval count in the top bar. */
  readonly pendingApprovalBadge?: ReactNode
  readonly onOpenCommandPalette: () => void
  readonly isInspectorOpen: boolean
  readonly inspectorTitle: string
  readonly inspectorContent?: ReactNode
  readonly onToggleInspector: () => void
  /** Whether the long-term memory capability is available (defaults to `true` when omitted). */
  readonly hasMemory?: boolean
  /** Dynamic navigation pages contributed by active plugins via `ctx.webui.registerNavPage()`. */
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  /** Active custom plugin navPage ID when `activePage === StudioPage.CUSTOM_NAV`. */
  readonly activeCustomNavPageId?: string | null
  /** Callback invoked when the operator clicks a plugin-contributed custom `entryUrl` navPage. */
  readonly onSelectCustomNavPage?: (pageId: string) => void
  /** Whether any MCP Apps are registered in the active manifest. */
  readonly hasMcpApps?: boolean
  readonly children: ReactNode
}

interface NavItemDefinition {
  readonly id: string
  readonly label: string
  readonly icon: ComponentType<{ className?: string }>
  readonly targetPage?: StudioPage
  readonly targetRoute?: StudioRoute
  readonly customPageId?: string
}

interface SubShortcutDefinition {
  readonly id: string
  readonly label: string
  readonly icon: ComponentType<{ className?: string }>
  readonly packageName: string
  readonly tab: string
  readonly fallbackPage: StudioPage
}

const CORE_NAV_ITEMS: readonly NavItemDefinition[] = [
  {
    id: StudioPage.CHAT,
    targetPage: StudioPage.CHAT,
    targetRoute: { kind: StudioRouteKind.CHAT },
    label: '对话与审批',
    icon: MessageSquare,
  },
  {
    id: StudioPage.PLUGINS,
    targetPage: StudioPage.PLUGINS,
    targetRoute: { kind: StudioRouteKind.PLUGINS },
    label: '插件中心',
    icon: Puzzle,
  },
]

const RUNTIME_SUB_SHORTCUTS: readonly SubShortcutDefinition[] = [
  {
    id: 'runtime-filters',
    label: '过滤器规则',
    icon: Filter,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_FILTERS,
    fallbackPage: StudioPage.FILTERS,
  },
  {
    id: 'runtime-permissions',
    label: '权限矩阵',
    icon: ShieldCheck,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_PERMISSIONS,
    fallbackPage: StudioPage.PERMISSIONS,
  },
  {
    id: 'runtime-channels',
    label: '频道与路由',
    icon: Network,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_CHANNELS,
    fallbackPage: StudioPage.CHANNELS,
  },
]

const MEMORY_SUB_SHORTCUT: SubShortcutDefinition = {
  id: 'memory-browser',
  label: '记忆浏览器',
  icon: Brain,
  packageName: PLUGIN_PACKAGE_MEMORY,
  tab: TAB_MEMORY,
  fallbackPage: StudioPage.MEMORY,
}

function toSubShortcutNavItem(shortcut: SubShortcutDefinition): NavItemDefinition {
  return {
    id: shortcut.fallbackPage,
    targetPage: shortcut.fallbackPage,
    targetRoute: {
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: shortcut.packageName,
      tab: shortcut.tab,
    },
    label: shortcut.label,
    icon: shortcut.icon,
  }
}

const RUNTIME_SHORTCUT_NAV_ITEMS: readonly NavItemDefinition[] =
  RUNTIME_SUB_SHORTCUTS.map(toSubShortcutNavItem)

const MEMORY_SHORTCUT_NAV_ITEM: NavItemDefinition = toSubShortcutNavItem(MEMORY_SUB_SHORTCUT)

const FALLBACK_PLUGIN_NAV_ITEMS: readonly NavItemDefinition[] = [
  ...RUNTIME_SHORTCUT_NAV_ITEMS,
  MEMORY_SHORTCUT_NAV_ITEM,
]

const RUNTIME_BUILTIN_PAGES: ReadonlySet<StudioPage> = new Set([
  StudioPage.FILTERS,
  StudioPage.PERMISSIONS,
  StudioPage.CHANNELS,
])

const BUILTIN_PAGE_TO_ROUTE: Readonly<Record<StudioPage, StudioRoute>> = {
  [StudioPage.DASHBOARD]: { kind: StudioRouteKind.SYSTEM_STATUS },
  [StudioPage.PLUGINS]: { kind: StudioRouteKind.PLUGINS },
  [StudioPage.CONFIG]: { kind: StudioRouteKind.SYSTEM_CONFIG },
  [StudioPage.FILTERS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_FILTERS,
  },
  [StudioPage.PERMISSIONS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_PERMISSIONS,
  },
  [StudioPage.CHANNELS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_CHANNELS,
  },
  [StudioPage.MEMORY]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_MEMORY,
    tab: TAB_MEMORY,
  },
  [StudioPage.LOGS]: { kind: StudioRouteKind.SYSTEM_LOGS },
  [StudioPage.CHAT]: { kind: StudioRouteKind.CHAT },
  [StudioPage.EXTENSIONS]: { kind: StudioRouteKind.SYSTEM_SANDBOX },
  [StudioPage.CUSTOM_NAV]: { kind: StudioRouteKind.CHAT },
}

const SYSTEM_OPS_NAV_ITEMS: readonly NavItemDefinition[] = [
  {
    id: StudioPage.DASHBOARD,
    targetPage: StudioPage.DASHBOARD,
    targetRoute: { kind: StudioRouteKind.SYSTEM_STATUS },
    label: '系统状态与诊断',
    icon: Activity,
  },
  {
    id: StudioPage.LOGS,
    targetPage: StudioPage.LOGS,
    targetRoute: { kind: StudioRouteKind.SYSTEM_LOGS },
    label: '实时日志流',
    icon: ScrollText,
  },
  {
    id: StudioPage.CONFIG,
    targetPage: StudioPage.CONFIG,
    targetRoute: { kind: StudioRouteKind.SYSTEM_CONFIG },
    label: '源码与历史',
    icon: Code2,
  },
  {
    id: StudioPage.EXTENSIONS,
    targetPage: StudioPage.EXTENSIONS,
    targetRoute: { kind: StudioRouteKind.SYSTEM_SANDBOX },
    label: '扩展工作区',
    icon: Blocks,
  },
]

const BUILTIN_ROUTE_TO_PAGE: Readonly<Record<string, StudioPage>> = {
  dashboard: StudioPage.DASHBOARD,
  plugins: StudioPage.PLUGINS,
  config: StudioPage.CONFIG,
  filters: StudioPage.FILTERS,
  permissions: StudioPage.PERMISSIONS,
  channels: StudioPage.CHANNELS,
  memory: StudioPage.MEMORY,
  logs: StudioPage.LOGS,
  chat: StudioPage.CHAT,
  extensions: StudioPage.EXTENSIONS,
}

const DYNAMIC_ICON_MAP: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  filter: Filter,
  shield: ShieldCheck,
  'shield-check': ShieldCheck,
  network: Network,
  brain: Brain,
  radio: Radio,
  blocks: Blocks,
  sparkles: Sparkles,
  puzzle: Puzzle,
  activity: Activity,
  message: MessageSquare,
}

function resolveDynamicIcon(iconName: string | undefined): ComponentType<{ className?: string }> {
  if (!iconName) return Puzzle
  return DYNAMIC_ICON_MAP[iconName.toLowerCase()] ?? Puzzle
}

function resolvePluginStatusDotClass(item: ControlPlaneInstalledPluginSummary): string {
  if (item.entries.some((entry) => entry.status === 'failed' || entry.status === 'pending')) {
    return STATUS_DOT_WARN
  }
  if (item.entries.some((entry) => entry.status === 'active')) {
    return STATUS_DOT_ACTIVE
  }
  if (item.isProtected) {
    return STATUS_DOT_ACTIVE
  }
  return STATUS_DOT_DISABLED
}

function hasEnabledEntry(item: ControlPlaneInstalledPluginSummary): boolean {
  return item.entries.some((entry) => entry.enabled)
}

function sortNavPages(
  pages: readonly WebuiNavPageRegistration[],
): readonly WebuiNavPageRegistration[] {
  return [...pages].sort(
    (left, right) =>
      (left.order ?? DEFAULT_NAV_PAGE_ORDER) - (right.order ?? DEFAULT_NAV_PAGE_ORDER),
  )
}

function shouldShowExtensionsNavItem(props: {
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMcpApps: boolean
}): boolean {
  const { manifestMcpApps, configuredPlugins } = props
  if (manifestMcpApps !== undefined) {
    if (manifestMcpApps.length === 0) return false
    if (configuredPlugins !== undefined && configuredPlugins.length > 0) {
      return manifestMcpApps.some(
        (app) =>
          !configuredPlugins.some((plugin) =>
            isPluginIdMatchingPackage(app.pluginId, plugin.packageName),
          ),
      )
    }
    return true
  }
  return props.hasMcpApps
}

function resolvePluginShortcutNavItems(
  dynamicNavPages: readonly WebuiNavPageRegistration[] | undefined,
  hasMemory: boolean,
): readonly NavItemDefinition[] {
  if (dynamicNavPages === undefined) {
    return hasMemory ? FALLBACK_PLUGIN_NAV_ITEMS : RUNTIME_SHORTCUT_NAV_ITEMS
  }
  const result: NavItemDefinition[] = []
  const seenBuiltinPages = new Set<StudioPage>()
  for (const nav of sortNavPages(dynamicNavPages)) {
    const builtinPage = nav.builtinRoute ? BUILTIN_ROUTE_TO_PAGE[nav.builtinRoute] : undefined
    if (builtinPage !== undefined) {
      if (builtinPage === StudioPage.MEMORY && !hasMemory) continue
      if (seenBuiltinPages.has(builtinPage)) continue
      seenBuiltinPages.add(builtinPage)
      result.push({
        id: `nav-${nav.id}`,
        targetPage: builtinPage,
        targetRoute: BUILTIN_PAGE_TO_ROUTE[builtinPage],
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
      continue
    }
    if (nav.targetPlugin) {
      result.push({
        id: `target-${nav.id}`,
        targetRoute: {
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: nav.targetPlugin,
          ...(nav.targetTab !== undefined ? { tab: nav.targetTab } : {}),
        },
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
      continue
    }
    if (nav.entryUrl !== undefined) {
      result.push({
        id: `custom-${nav.id}`,
        customPageId: nav.id,
        targetRoute: { kind: StudioRouteKind.CUSTOM_NAV, navPageId: nav.id },
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
    }
  }
  if (hasMemory && !seenBuiltinPages.has(StudioPage.MEMORY)) {
    result.push(MEMORY_SHORTCUT_NAV_ITEM)
  }
  return result
}

function resolveCollapsedShortcutItems(params: {
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): readonly NavItemDefinition[] {
  if (params.dynamicNavPages !== undefined) {
    return resolvePluginShortcutNavItems(params.dynamicNavPages, params.hasMemory)
  }
  const configured = params.configuredPlugins
  if (configured !== undefined && configured.length > 0) {
    const items: NavItemDefinition[] = []
    if (configured.some((plugin) => plugin.packageName === PLUGIN_PACKAGE_RUNTIME)) {
      items.push(...RUNTIME_SHORTCUT_NAV_ITEMS)
    }
    const memoryPlugin = configured.find((plugin) => plugin.packageName === PLUGIN_PACKAGE_MEMORY)
    if (memoryPlugin !== undefined && (params.hasMemory || hasEnabledEntry(memoryPlugin))) {
      items.push(MEMORY_SHORTCUT_NAV_ITEM)
    }
    return items
  }
  return resolvePluginShortcutNavItems(undefined, params.hasMemory)
}

function resolveStandaloneDynamicNavItems(
  dynamicNavPages: readonly WebuiNavPageRegistration[] | undefined,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[],
  hasMemory: boolean,
): readonly NavItemDefinition[] {
  if (!dynamicNavPages || dynamicNavPages.length === 0) return []
  const hasRuntimePlugin = configuredPlugins.some(
    (item) => item.packageName === PLUGIN_PACKAGE_RUNTIME,
  )
  const hasMemoryPlugin = configuredPlugins.some(
    (item) => item.packageName === PLUGIN_PACKAGE_MEMORY,
  )
  const result: NavItemDefinition[] = []
  for (const nav of sortNavPages(dynamicNavPages)) {
    const builtinPage = nav.builtinRoute ? BUILTIN_ROUTE_TO_PAGE[nav.builtinRoute] : undefined
    if (builtinPage !== undefined) {
      if (builtinPage === StudioPage.MEMORY && (!hasMemory || hasMemoryPlugin)) continue
      if (RUNTIME_BUILTIN_PAGES.has(builtinPage) && hasRuntimePlugin) continue
      result.push({
        id: `nav-${nav.id}`,
        targetPage: builtinPage,
        targetRoute: BUILTIN_PAGE_TO_ROUTE[builtinPage],
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
      continue
    }
    if (nav.targetPlugin) {
      const targetPackage = nav.targetPlugin
      const isAlreadyListed = configuredPlugins.some((item) =>
        isPluginIdMatchingPackage(targetPackage, item.packageName),
      )
      if (isAlreadyListed) continue
      result.push({
        id: `target-${nav.id}`,
        targetRoute: {
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: targetPackage,
          ...(nav.targetTab !== undefined ? { tab: nav.targetTab } : {}),
        },
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
      continue
    }
    if (nav.entryUrl !== undefined) {
      result.push({
        id: `custom-${nav.id}`,
        customPageId: nav.id,
        targetRoute: { kind: StudioRouteKind.CUSTOM_NAV, navPageId: nav.id },
        label: nav.title,
        icon: resolveDynamicIcon(nav.icon),
      })
    }
  }
  return result
}

function isNavItemActive(
  item: NavItemDefinition,
  activePage: StudioPage,
  activeRoute: StudioRoute | undefined,
  activeCustomNavPageId: string | null,
): boolean {
  if (activeRoute !== undefined) {
    if (item.customPageId !== undefined) {
      return (
        activeRoute.kind === StudioRouteKind.CUSTOM_NAV &&
        activeRoute.navPageId === item.customPageId
      )
    }
    if (item.targetRoute !== undefined) {
      if (item.targetRoute.kind === StudioRouteKind.PLUGIN_DETAIL) {
        return (
          activeRoute.kind === StudioRouteKind.PLUGIN_DETAIL &&
          isPluginIdMatchingPackage(activeRoute.packageName, item.targetRoute.packageName) &&
          (item.targetRoute.tab === undefined || activeRoute.tab === item.targetRoute.tab)
        )
      }
      return activeRoute.kind === item.targetRoute.kind
    }
  }
  if (item.customPageId !== undefined) {
    return activePage === StudioPage.CUSTOM_NAV && activeCustomNavPageId === item.customPageId
  }
  return activePage === item.targetPage
}

function resolvePluginDetailTitle(
  route: Extract<StudioRoute, { readonly kind: typeof StudioRouteKind.PLUGIN_DETAIL }>,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[] | undefined,
): string {
  const matched = configuredPlugins?.find((item) =>
    isPluginIdMatchingPackage(route.packageName, item.packageName),
  )
  const baseName = matched?.manifest.displayName ?? route.packageName
  if (route.packageName === PLUGIN_PACKAGE_RUNTIME && route.tab) {
    const shortcut = RUNTIME_SUB_SHORTCUTS.find((item) => item.tab === route.tab)
    if (shortcut) return `${baseName} · ${shortcut.label}`
  }
  if (route.packageName === PLUGIN_PACKAGE_MEMORY && route.tab === TAB_MEMORY) {
    return `${baseName} · 记忆浏览器`
  }
  if (route.packageName === PLUGIN_PACKAGE_MCP && route.tab === TAB_INSPECTOR) {
    return `${baseName} · 工具检查器`
  }
  return baseName
}

function resolveShellTitle(props: {
  readonly activeRoute?: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId?: string | null
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): string {
  const { activeRoute, configuredPlugins, dynamicNavPages } = props
  if (activeRoute !== undefined) {
    switch (activeRoute.kind) {
      case StudioRouteKind.SPLASH:
        return '快速连接向导'
      case StudioRouteKind.CHAT:
        return '对话与审批'
      case StudioRouteKind.PLUGINS:
        return '插件中心'
      case StudioRouteKind.PLUGIN_DETAIL:
        return resolvePluginDetailTitle(activeRoute, configuredPlugins)
      case StudioRouteKind.SYSTEM_STATUS:
        return '系统状态与诊断'
      case StudioRouteKind.SYSTEM_LOGS:
        return '实时日志流'
      case StudioRouteKind.SYSTEM_CONFIG:
        return '源码与历史'
      case StudioRouteKind.SYSTEM_SANDBOX:
        return '扩展工作区'
      case StudioRouteKind.CUSTOM_NAV:
        return dynamicNavPages?.find((nav) => nav.id === activeRoute.navPageId)?.title ?? '扩展页面'
    }
  }
  const allNavItems = [
    ...CORE_NAV_ITEMS,
    ...resolvePluginShortcutNavItems(dynamicNavPages, props.hasMemory),
    ...SYSTEM_OPS_NAV_ITEMS,
  ]
  if (props.activePage === StudioPage.CUSTOM_NAV && props.activeCustomNavPageId) {
    return dynamicNavPages?.find((nav) => nav.id === props.activeCustomNavPageId)?.title ?? '控制台'
  }
  return allNavItems.find((item) => item.targetPage === props.activePage)?.label ?? '控制台'
}

function formatReconnectLabel(wsStatus: StudioWsStatus, nextRetryMs: number): string {
  if (wsStatus === 'catching_up') return '已恢复连接，正在按游标增量补洞同步中…'
  if (wsStatus === 'connecting') return '正在连接控制平面事件通道…'
  const seconds = Math.max(1, Math.round(nextRetryMs / MS_PER_SECOND))
  return `与控制平面断开，${seconds} 秒后自动重连（当前页面与未保存草稿已完整保留）`
}

/**
 * Presentational non-blocking WS reconnect banner shared by prop-driven tests and isolated leaves.
 *
 * @param props - Connection status, next backoff interval, and reduced-motion preference.
 * @returns Animated reconnect status banner.
 */
export function WsReconnectBannerView(props: {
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

/**
 * Presentational gentle build-update notification bar prompting an explicit user-triggered refresh.
 *
 * @param props - Build-update visibility flag, refresh handler, and reduced-motion preference.
 * @returns Animated update notification banner.
 */
export function BuildUpdateBannerView(props: {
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
      aria-label={props.item.label}
      title={props.isSidebarCollapsed ? props.item.label : undefined}
      aria-current={props.isActive ? 'page' : undefined}
      onClick={props.onSelect}
      className={`relative w-full flex items-center ${props.isSidebarCollapsed ? 'justify-center' : ''} gap-2.5 px-2.5 py-2 rounded text-xs cursor-pointer ${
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
    <div
      className={`h-11 px-3 flex items-center ${props.isSidebarCollapsed ? 'justify-center' : 'justify-between'} studio-hairline-b shrink-0`}
    >
      {!props.isSidebarCollapsed && (
        <span className="text-xs font-semibold tracking-wide truncate">Elysia-AI Studio</span>
      )}
      <button
        type="button"
        data-testid="sidebar-toggle-btn"
        aria-label={props.isSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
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

function isSubShortcutActive(
  activeRoute: StudioRoute | undefined,
  shortcut: SubShortcutDefinition,
): boolean {
  return (
    activeRoute?.kind === StudioRouteKind.PLUGIN_DETAIL &&
    isPluginIdMatchingPackage(activeRoute.packageName, shortcut.packageName) &&
    activeRoute.tab === shortcut.tab
  )
}

function PluginSubShortcutList(props: {
  readonly shortcuts: readonly SubShortcutDefinition[]
  readonly activeRoute?: StudioRoute
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
}): JSX.Element {
  return (
    <div className="ml-4 pl-2 border-l border-[var(--studio-hairline)] space-y-0.5">
      {props.shortcuts.map((shortcut) => {
        const ShortcutIcon = shortcut.icon
        const isActive = isSubShortcutActive(props.activeRoute, shortcut)
        return (
          <button
            key={shortcut.id}
            type="button"
            aria-current={isActive ? 'page' : undefined}
            onClick={() => props.onNavigatePlugin(shortcut.packageName, shortcut.tab)}
            className={`w-full flex items-center gap-2 px-2 py-1 rounded text-[11px] cursor-pointer ${
              isActive
                ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
                : 'text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
            }`}
          >
            <ShortcutIcon className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{shortcut.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function ConfiguredPluginRow(props: {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly activeRoute?: StudioRoute
  readonly hasMemory: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
}): JSX.Element {
  const { item } = props
  const isPluginActive =
    props.activeRoute?.kind === StudioRouteKind.PLUGIN_DETAIL &&
    isPluginIdMatchingPackage(props.activeRoute.packageName, item.packageName) &&
    (props.activeRoute.tab === undefined || props.activeRoute.tab === TAB_CONFIG)
  const shouldShowRuntimeSubs = item.packageName === PLUGIN_PACKAGE_RUNTIME
  const shouldShowMemorySub =
    item.packageName === PLUGIN_PACKAGE_MEMORY && (props.hasMemory || hasEnabledEntry(item))
  const statusDotClass = resolvePluginStatusDotClass(item)

  return (
    <div className="space-y-0.5">
      <button
        type="button"
        data-testid={`sidebar-plugin-${item.packageName}`}
        aria-current={isPluginActive ? 'page' : undefined}
        onClick={() => props.onNavigatePlugin(item.packageName)}
        className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-xs cursor-pointer transition-colors ${
          isPluginActive
            ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
            : 'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
        }`}
      >
        <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotClass}`} />
        <span className="truncate">{item.manifest.displayName || item.packageName}</span>
      </button>

      {shouldShowRuntimeSubs && (
        <PluginSubShortcutList
          shortcuts={RUNTIME_SUB_SHORTCUTS}
          activeRoute={props.activeRoute}
          onNavigatePlugin={props.onNavigatePlugin}
        />
      )}

      {shouldShowMemorySub && (
        <PluginSubShortcutList
          shortcuts={[MEMORY_SUB_SHORTCUT]}
          activeRoute={props.activeRoute}
          onNavigatePlugin={props.onNavigatePlugin}
        />
      )}
    </div>
  )
}

function ConfiguredPluginTreeSection(props: {
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly activeRoute?: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId: string | null
  readonly hasMemory: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
  readonly onNavigateNavItem: (item: NavItemDefinition) => void
}): JSX.Element {
  const standaloneItems = resolveStandaloneDynamicNavItems(
    props.dynamicNavPages,
    props.configuredPlugins,
    props.hasMemory,
  )

  return (
    <div className="pt-2 studio-hairline-t space-y-2.5">
      <div className="px-2.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
        已装载插件
      </div>
      {PLUGIN_CATEGORIES.map((category) => {
        const groupItems = props.configuredPlugins.filter(
          (item) => item.manifest.category === category.id,
        )
        if (groupItems.length === 0) return null
        return (
          <div key={category.id} className="space-y-0.5">
            <div className="px-2.5 py-0.5 text-[10px] font-medium text-[var(--studio-ink-muted)]">
              {category.label}
            </div>
            {groupItems.map((item) => (
              <ConfiguredPluginRow
                key={item.packageName}
                item={item}
                activeRoute={props.activeRoute}
                hasMemory={props.hasMemory}
                onNavigatePlugin={props.onNavigatePlugin}
              />
            ))}
          </div>
        )
      })}
      {standaloneItems.length > 0 && (
        <div className="space-y-0.5 pt-1">
          {standaloneItems.map((item) => {
            const IconComponent = item.icon
            const isActive = isNavItemActive(
              item,
              props.activePage,
              props.activeRoute,
              props.activeCustomNavPageId,
            )
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => props.onNavigateNavItem(item)}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-xs cursor-pointer ${
                  isActive
                    ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
                    : 'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
                }`}
              >
                <IconComponent className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function SidebarRail(props: {
  readonly activePage: StudioPage
  readonly activeRoute?: StudioRoute
  readonly activeCustomNavPageId: string | null
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly hasMemory: boolean
  readonly hasMcpApps: boolean
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly onSelectPage: (page: StudioPage) => void
  readonly onNavigateRoute?: (route: StudioRoute) => void
  readonly onSelectCustomNavPage?: (pageId: string) => void
  readonly onToggleSidebar: () => void
}): JSX.Element {
  const widthClass = props.isSidebarCollapsed
    ? COLLAPSED_SIDEBAR_WIDTH_CLASS
    : EXPANDED_SIDEBAR_WIDTH_CLASS
  const shouldShowExtensions = shouldShowExtensionsNavItem({
    configuredPlugins: props.configuredPlugins,
    manifestMcpApps: props.manifestMcpApps,
    dynamicNavPages: props.dynamicNavPages,
    hasMcpApps: props.hasMcpApps,
  })
  const opsNavItems = shouldShowExtensions
    ? SYSTEM_OPS_NAV_ITEMS
    : SYSTEM_OPS_NAV_ITEMS.filter((item) => item.targetPage !== StudioPage.EXTENSIONS)

  const handleNavigateItem = (item: NavItemDefinition): void => {
    if (props.onNavigateRoute && item.targetRoute !== undefined) {
      props.onNavigateRoute(item.targetRoute)
      return
    }
    if (item.customPageId !== undefined) {
      props.onSelectCustomNavPage?.(item.customPageId)
    } else if (item.targetPage !== undefined) {
      props.onSelectPage(item.targetPage)
    }
  }

  const handleNavigatePlugin = (packageName: string, tab?: string): void => {
    if (props.onNavigateRoute) {
      props.onNavigateRoute({
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName,
        ...(tab !== undefined ? { tab } : {}),
      })
      return
    }
    props.onSelectPage(StudioPage.PLUGINS)
  }

  const renderNavGroup = (items: readonly NavItemDefinition[]) =>
    items.map((item) => (
      <SidebarNavButton
        key={item.id}
        item={item}
        isActive={isNavItemActive(
          item,
          props.activePage,
          props.activeRoute,
          props.activeCustomNavPageId,
        )}
        isSidebarCollapsed={props.isSidebarCollapsed}
        isReducedMotion={props.isReducedMotion}
        onSelect={() => handleNavigateItem(item)}
      />
    ))

  const hasPluginTree = props.configuredPlugins !== undefined && props.configuredPlugins.length > 0
  const collapsedShortcutItems = resolveCollapsedShortcutItems({
    configuredPlugins: props.configuredPlugins,
    dynamicNavPages: props.dynamicNavPages,
    hasMemory: props.hasMemory,
  })

  const renderMiddleSection = (): JSX.Element | null => {
    if (props.isSidebarCollapsed) {
      if (collapsedShortcutItems.length === 0) return null
      return (
        <div className="pt-2 studio-hairline-t space-y-0.5">
          {renderNavGroup(collapsedShortcutItems)}
        </div>
      )
    }
    if (hasPluginTree && props.configuredPlugins) {
      return (
        <ConfiguredPluginTreeSection
          configuredPlugins={props.configuredPlugins}
          dynamicNavPages={props.dynamicNavPages}
          activeRoute={props.activeRoute}
          activePage={props.activePage}
          activeCustomNavPageId={props.activeCustomNavPageId}
          hasMemory={props.hasMemory}
          onNavigatePlugin={handleNavigatePlugin}
          onNavigateNavItem={handleNavigateItem}
        />
      )
    }
    if (collapsedShortcutItems.length === 0) return null
    return (
      <div className="pt-2 studio-hairline-t space-y-0.5">
        <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
          功能模块
        </div>
        {renderNavGroup(collapsedShortcutItems)}
      </div>
    )
  }

  return (
    <aside
      aria-label="主导航栏"
      className={`shrink-0 flex flex-col bg-[var(--studio-surface)] studio-hairline-r transition-[width] duration-150 ${widthClass}`}
    >
      <SidebarHeader
        isSidebarCollapsed={props.isSidebarCollapsed}
        onToggleSidebar={props.onToggleSidebar}
      />
      <nav className="flex-1 py-2 px-2 space-y-2 overflow-y-auto">
        <div className="space-y-0.5">{renderNavGroup(CORE_NAV_ITEMS)}</div>
        {renderMiddleSection()}
        <div className="pt-2 mt-2 studio-hairline-t">
          <SlotHost
            targetSlot={SLOT_NAV_SIDEBAR}
            kind={SlotKind.LIST}
            context={ROOT_SLOT_CONTEXT}
          />
        </div>
      </nav>

      <div className="shrink-0 py-2 px-2 studio-hairline-t space-y-0.5">
        {!props.isSidebarCollapsed && (
          <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
            系统运维
          </div>
        )}
        {renderNavGroup(opsNavItems)}
      </div>
    </aside>
  )
}

/**
 * Presentational WebSocket connection status indicator pill rendered inside the Studio top bar.
 *
 * @param props - Current connection state and last acknowledged replay sequence number.
 * @returns Compact monospace status pill.
 */
export function WsStatusPillView(props: {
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

/**
 * Presentational pending-approval counter button rendered in the Studio top bar.
 *
 * @param props - Pending count and click handler navigating to the approval center.
 * @returns Highlighted approval badge button or `null` when count is zero.
 */
export function PendingApprovalButtonView(props: {
  readonly pendingApprovalCount: number
  readonly onOpenApprovals: () => void
}): JSX.Element | null {
  if (props.pendingApprovalCount <= 0) return null
  return (
    <button
      type="button"
      onClick={props.onOpenApprovals}
      className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] cursor-pointer"
    >
      <Bell className="w-3 h-3" />
      <span>{props.pendingApprovalCount} 待审批</span>
    </button>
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
  readonly wsStatusBadge: ReactNode
  readonly pendingApprovalBadge: ReactNode
  readonly theme: 'light' | 'dark'
  readonly onOpenCommandPalette: () => void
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
        {props.wsStatusBadge}
        {props.pendingApprovalBadge}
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

/**
 * Borderless hairline Studio shell with non-blocking WS reconnect bar, gentle `clientBuildHash`
 * update banner, collapsible Agent-first left rail with grouped configured-plugin tree, and
 * spring slide-over Inspector drawer.
 *
 * @param props - Navigation, connection status, theme, plugin tree, and Inspector controls.
 * @returns Full-viewport control plane application frame.
 */
export function StudioShell(props: StudioShellProps): JSX.Element {
  const isReducedMotion = Boolean(useReducedMotion())
  const { onToggleSidebar } = props

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === SIDEBAR_TOGGLE_SHORTCUT_KEY
      ) {
        event.preventDefault()
        onToggleSidebar()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onToggleSidebar])

  const activeTitle = resolveShellTitle({
    activeRoute: props.activeRoute,
    activePage: props.activePage,
    activeCustomNavPageId: props.activeCustomNavPageId,
    configuredPlugins: props.configuredPlugins,
    dynamicNavPages: props.dynamicNavPages,
    hasMemory: props.hasMemory ?? true,
  })
  const wsStatusBadge = props.wsStatusBadge ?? (
    <WsStatusPillView wsStatus={props.wsStatus ?? 'idle'} lastSeq={props.lastSeq ?? null} />
  )
  const pendingApprovalBadge = props.pendingApprovalBadge ?? (
    <PendingApprovalButtonView
      pendingApprovalCount={props.pendingApprovalCount ?? 0}
      onOpenApprovals={() =>
        props.onNavigateRoute
          ? props.onNavigateRoute({ kind: StudioRouteKind.CHAT })
          : props.onSelectPage(StudioPage.CHAT)
      }
    />
  )
  const topBanners = props.topBanners ?? (
    <>
      <WsReconnectBannerView
        wsStatus={props.wsStatus ?? 'idle'}
        nextRetryMs={props.nextRetryMs ?? 0}
        isReducedMotion={isReducedMotion}
      />
      <BuildUpdateBannerView
        hasBuildUpdate={props.hasBuildUpdate ?? false}
        onApplyBuildUpdate={props.onApplyBuildUpdate ?? (() => undefined)}
        isReducedMotion={isReducedMotion}
      />
    </>
  )
  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)]">
      {topBanners}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <SidebarRail
          activePage={props.activePage}
          activeRoute={props.activeRoute}
          activeCustomNavPageId={props.activeCustomNavPageId ?? null}
          isSidebarCollapsed={props.isSidebarCollapsed}
          isReducedMotion={isReducedMotion}
          hasMemory={props.hasMemory ?? true}
          hasMcpApps={props.hasMcpApps ?? true}
          configuredPlugins={props.configuredPlugins}
          manifestMcpApps={props.manifestMcpApps}
          dynamicNavPages={props.dynamicNavPages}
          onSelectPage={props.onSelectPage}
          onNavigateRoute={props.onNavigateRoute}
          onSelectCustomNavPage={props.onSelectCustomNavPage}
          onToggleSidebar={props.onToggleSidebar}
        />
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <StudioTopBar
            title={activeTitle}
            wsStatusBadge={wsStatusBadge}
            pendingApprovalBadge={pendingApprovalBadge}
            theme={props.theme}
            onOpenCommandPalette={props.onOpenCommandPalette}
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
