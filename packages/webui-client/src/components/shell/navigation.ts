import type {
  ControlPlaneInstalledPluginSummary,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import {
  Activity,
  Blocks,
  Brain,
  Code2,
  Filter,
  MessageSquare,
  Network,
  Puzzle,
  Radio,
  ScrollText,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import type { ComponentType } from 'react'
import {
  findPluginSubShortcut,
  getPluginSubShortcuts,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  type SubShortcutDefinition,
  TAB_CHANNELS,
  TAB_FILTERS,
  TAB_MEMORY,
  TAB_PERMISSIONS,
} from '../../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage, type StudioRoute, StudioRouteKind } from '../../lib/router.ts'
import type { LunarTone } from '../ui/index.ts'

const DEFAULT_NAV_PAGE_ORDER = 100
const DEFAULT_SHELL_TITLE = '控制台'
const SPLASH_SHELL_TITLE = '快速连接向导'
const DEFAULT_CUSTOM_NAV_TITLE = '扩展页面'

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

/** Descriptor for a rendered sidebar navigation row. */
export interface NavItemDefinition {
  readonly id: string
  readonly label: string
  readonly icon: ComponentType<{ className?: string }>
  readonly targetPage?: StudioPage
  readonly targetRoute?: StudioRoute
  readonly customPageId?: string
}

/** Canonical mapping from legacy {@link StudioPage} slugs to typed {@link StudioRoute} values. */
export const BUILTIN_PAGE_TO_ROUTE: Readonly<Record<StudioPage, StudioRoute>> = {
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

export const CORE_NAV_ITEMS: readonly NavItemDefinition[] = [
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

export const SYSTEM_OPS_NAV_ITEMS: readonly NavItemDefinition[] = [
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

const STATIC_ROUTE_TITLES: Readonly<Partial<Record<StudioRouteKind, string>>> = Object.fromEntries([
  [StudioRouteKind.SPLASH, SPLASH_SHELL_TITLE],
  ...[...CORE_NAV_ITEMS, ...SYSTEM_OPS_NAV_ITEMS].flatMap((navItem) =>
    navItem.targetRoute !== undefined ? [[navItem.targetRoute.kind, navItem.label]] : [],
  ),
])

const LEGACY_PAGE_BY_SLUG: Readonly<Record<string, StudioPage>> = {
  filters: StudioPage.FILTERS,
  permissions: StudioPage.PERMISSIONS,
  channels: StudioPage.CHANNELS,
  memory: StudioPage.MEMORY,
}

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

const RUNTIME_BUILTIN_PAGES: ReadonlySet<StudioPage> = new Set([
  StudioPage.FILTERS,
  StudioPage.PERMISSIONS,
  StudioPage.CHANNELS,
])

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

function toSubShortcutNavItem(shortcut: SubShortcutDefinition): NavItemDefinition {
  const legacyPage = shortcut.legacyPageId ? LEGACY_PAGE_BY_SLUG[shortcut.legacyPageId] : undefined
  return {
    id: shortcut.id,
    targetPage: legacyPage,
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
  getPluginSubShortcuts(PLUGIN_PACKAGE_RUNTIME).map(toSubShortcutNavItem)

const MEMORY_SHORTCUT_NAV_ITEMS: readonly NavItemDefinition[] =
  getPluginSubShortcuts(PLUGIN_PACKAGE_MEMORY).map(toSubShortcutNavItem)

const FALLBACK_PLUGIN_NAV_ITEMS: readonly NavItemDefinition[] = [
  ...RUNTIME_SHORTCUT_NAV_ITEMS,
  ...MEMORY_SHORTCUT_NAV_ITEMS,
]

function resolveDynamicIcon(iconName: string | undefined): ComponentType<{ className?: string }> {
  if (!iconName) return Puzzle
  return DYNAMIC_ICON_MAP[iconName.toLowerCase()] ?? Puzzle
}

/** Resolve the semantic status dot tone for a plugin summary row in the sidebar tree. */
export function resolvePluginStatusTone(plugin: ControlPlaneInstalledPluginSummary): LunarTone {
  if (plugin.entries.some((entry) => entry.status === 'failed')) return 'danger'
  if (plugin.entries.some((entry) => entry.status === 'pending' || entry.status === 'loading')) {
    return 'warn'
  }
  if (plugin.entries.some((entry) => entry.status === 'active') || plugin.isProtected) return 'ok'
  return 'idle'
}

/** Return the visible sidebar child shortcuts for an installed plugin summary. */
export function resolveVisiblePluginShortcuts(
  plugin: ControlPlaneInstalledPluginSummary,
  hasMemory: boolean,
): readonly SubShortcutDefinition[] {
  const hasEnabledEntry = plugin.entries.some((entry) => entry.enabled)
  if (plugin.packageName === PLUGIN_PACKAGE_MEMORY && !hasMemory && !hasEnabledEntry) return []
  return getPluginSubShortcuts(plugin.packageName)
}

function sortNavPages(
  pages: readonly WebuiNavPageRegistration[],
): readonly WebuiNavPageRegistration[] {
  return [...pages].sort(
    (left, right) =>
      (left.order ?? DEFAULT_NAV_PAGE_ORDER) - (right.order ?? DEFAULT_NAV_PAGE_ORDER),
  )
}

/** Determine whether the standalone Extensions Workspace entry should appear in the sidebar. */
export function shouldShowExtensionsNavItem(params: {
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly hasMcpApps: boolean
}): boolean {
  const { manifestMcpApps, configuredPlugins } = params
  if (manifestMcpApps === undefined) return params.hasMcpApps
  if (manifestMcpApps.length === 0) return false
  if (configuredPlugins === undefined || configuredPlugins.length === 0) return true
  return manifestMcpApps.some(
    (app) =>
      !configuredPlugins.some((plugin) =>
        isPluginIdMatchingPackage(app.pluginId, plugin.packageName),
      ),
  )
}

function buildDynamicNavItem(navPage: WebuiNavPageRegistration): NavItemDefinition | null {
  const builtinPage = navPage.builtinRoute ? BUILTIN_ROUTE_TO_PAGE[navPage.builtinRoute] : undefined
  if (builtinPage !== undefined) {
    return {
      id: `nav-${navPage.id}`,
      targetPage: builtinPage,
      targetRoute: BUILTIN_PAGE_TO_ROUTE[builtinPage],
      label: navPage.title,
      icon: resolveDynamicIcon(navPage.icon),
    }
  }
  if (navPage.targetPlugin) {
    return {
      id: `target-${navPage.id}`,
      targetRoute: {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: navPage.targetPlugin,
        ...(navPage.targetTab !== undefined ? { tab: navPage.targetTab } : {}),
      },
      label: navPage.title,
      icon: resolveDynamicIcon(navPage.icon),
    }
  }
  if (navPage.entryUrl !== undefined) {
    return {
      id: `custom-${navPage.id}`,
      customPageId: navPage.id,
      targetRoute: { kind: StudioRouteKind.CUSTOM_NAV, navPageId: navPage.id },
      label: navPage.title,
      icon: resolveDynamicIcon(navPage.icon),
    }
  }
  return null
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
  for (const navPage of sortNavPages(dynamicNavPages)) {
    const builtinPage = navPage.builtinRoute
      ? BUILTIN_ROUTE_TO_PAGE[navPage.builtinRoute]
      : undefined
    if (builtinPage !== undefined) {
      if ((builtinPage === StudioPage.MEMORY && !hasMemory) || seenBuiltinPages.has(builtinPage)) {
        continue
      }
      seenBuiltinPages.add(builtinPage)
    }
    const navItem = buildDynamicNavItem(navPage)
    if (navItem !== null) result.push(navItem)
  }
  if (hasMemory && !seenBuiltinPages.has(StudioPage.MEMORY)) {
    result.push(...MEMORY_SHORTCUT_NAV_ITEMS)
  }
  return result
}

/** Resolve sidebar shortcut items rendered in the collapsed rail or non-tree fallback. */
export function resolveCollapsedShortcutItems(params: {
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): readonly NavItemDefinition[] {
  if (params.dynamicNavPages !== undefined) {
    return resolvePluginShortcutNavItems(params.dynamicNavPages, params.hasMemory)
  }
  const configured = params.configuredPlugins
  if (configured !== undefined && configured.length > 0) {
    return configured.flatMap((plugin) =>
      resolveVisiblePluginShortcuts(plugin, params.hasMemory).map(toSubShortcutNavItem),
    )
  }
  return resolvePluginShortcutNavItems(undefined, params.hasMemory)
}

/** Resolve dynamic nav pages that do not already nest under a configured plugin row. */
export function resolveStandaloneDynamicNavItems(
  dynamicNavPages: readonly WebuiNavPageRegistration[] | undefined,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[],
  hasMemory: boolean,
): readonly NavItemDefinition[] {
  if (!dynamicNavPages || dynamicNavPages.length === 0) return []
  const hasRuntimePlugin = configuredPlugins.some(
    (plugin) => plugin.packageName === PLUGIN_PACKAGE_RUNTIME,
  )
  const hasMemoryPlugin = configuredPlugins.some(
    (plugin) => plugin.packageName === PLUGIN_PACKAGE_MEMORY,
  )
  const result: NavItemDefinition[] = []
  for (const navPage of sortNavPages(dynamicNavPages)) {
    const builtinPage = navPage.builtinRoute
      ? BUILTIN_ROUTE_TO_PAGE[navPage.builtinRoute]
      : undefined
    if (builtinPage !== undefined) {
      if (builtinPage === StudioPage.MEMORY && (!hasMemory || hasMemoryPlugin)) continue
      if (RUNTIME_BUILTIN_PAGES.has(builtinPage) && hasRuntimePlugin) continue
    }
    const targetPlugin = navPage.targetPlugin
    if (
      targetPlugin &&
      configuredPlugins.some((plugin) =>
        isPluginIdMatchingPackage(targetPlugin, plugin.packageName),
      )
    ) {
      continue
    }
    const navItem = buildDynamicNavItem(navPage)
    if (navItem !== null) result.push(navItem)
  }
  return result
}

/** Check whether a route targets a specific plugin package and optional sub-tab. */
export function isMatchingPluginDetailRoute(
  activeRoute: StudioRoute | undefined,
  packageName: string,
  tab?: string,
): boolean {
  if (activeRoute?.kind !== StudioRouteKind.PLUGIN_DETAIL) return false
  if (!isPluginIdMatchingPackage(activeRoute.packageName, packageName)) return false
  return tab === undefined || activeRoute.tab === tab
}

/** Determine whether a sidebar nav row matches the current route or legacy page slug. */
export function isNavItemActive(
  navItem: NavItemDefinition,
  activePage: StudioPage,
  activeRoute: StudioRoute | undefined,
  activeCustomNavPageId: string | null,
): boolean {
  if (activeRoute !== undefined) {
    if (navItem.customPageId !== undefined) {
      return (
        activeRoute.kind === StudioRouteKind.CUSTOM_NAV &&
        activeRoute.navPageId === navItem.customPageId
      )
    }
    if (navItem.targetRoute?.kind === StudioRouteKind.PLUGIN_DETAIL) {
      return isMatchingPluginDetailRoute(
        activeRoute,
        navItem.targetRoute.packageName,
        navItem.targetRoute.tab,
      )
    }
    if (navItem.targetRoute !== undefined) {
      return activeRoute.kind === navItem.targetRoute.kind
    }
  }
  if (navItem.customPageId !== undefined) {
    return activePage === StudioPage.CUSTOM_NAV && activeCustomNavPageId === navItem.customPageId
  }
  return activePage === navItem.targetPage
}

function resolvePluginDetailTitle(
  route: Extract<StudioRoute, { readonly kind: typeof StudioRouteKind.PLUGIN_DETAIL }>,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[] | undefined,
): string {
  const matched = configuredPlugins?.find((plugin) =>
    isPluginIdMatchingPackage(route.packageName, plugin.packageName),
  )
  const baseName = matched?.manifest.displayName ?? route.packageName
  const shortcut = findPluginSubShortcut(route.packageName, route.tab)
  return shortcut ? `${baseName} · ${shortcut.label}` : baseName
}

/** Resolve the title displayed inside the top bar for the active route or legacy page. */
export function resolveShellTitle(params: {
  readonly activeRoute?: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId?: string | null
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): string {
  const { activeRoute, configuredPlugins, dynamicNavPages } = params
  if (activeRoute !== undefined) {
    if (activeRoute.kind === StudioRouteKind.PLUGIN_DETAIL) {
      return resolvePluginDetailTitle(activeRoute, configuredPlugins)
    }
    if (activeRoute.kind === StudioRouteKind.CUSTOM_NAV) {
      return (
        dynamicNavPages?.find((navPage) => navPage.id === activeRoute.navPageId)?.title ??
        DEFAULT_CUSTOM_NAV_TITLE
      )
    }
    return STATIC_ROUTE_TITLES[activeRoute.kind] ?? DEFAULT_SHELL_TITLE
  }
  if (params.activePage === StudioPage.CUSTOM_NAV && params.activeCustomNavPageId) {
    return (
      dynamicNavPages?.find((navPage) => navPage.id === params.activeCustomNavPageId)?.title ??
      DEFAULT_SHELL_TITLE
    )
  }
  const allNavItems = [
    ...CORE_NAV_ITEMS,
    ...resolvePluginShortcutNavItems(dynamicNavPages, params.hasMemory),
    ...SYSTEM_OPS_NAV_ITEMS,
  ]
  return (
    allNavItems.find((navItem) => navItem.targetPage === params.activePage)?.label ??
    DEFAULT_SHELL_TITLE
  )
}
