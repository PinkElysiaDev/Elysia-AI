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
import { type PluginStatusTone, resolvePluginIcon } from '../../lib/plugin-icons.tsx'
import {
  APP_TAB_PREFIX,
  canPluginHaveScopeTab,
  createScopeSubShortcut,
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

const DEFAULT_NAV_PAGE_ORDER = 100
const DEFAULT_SHELL_TITLE = '控制台'
const SPLASH_SHELL_TITLE = '快速连接向导'
const DEFAULT_CUSTOM_NAV_TITLE = '扩展页面'
const SHELL_TITLE_SEPARATOR = ' · '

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

const PLUGIN_STATUS_LABEL_BY_TONE: Readonly<Record<PluginStatusTone, string>> = {
  ok: '运行中',
  warn: '等待中',
  danger: '异常',
  idle: '已停用',
}

/** Descriptor for a rendered sidebar navigation row. */
export interface NavItemDefinition {
  readonly id: string
  readonly label: string
  readonly tooltipLabel?: string
  readonly icon: ComponentType<{ className?: string }>
  readonly targetPage?: StudioPage
  readonly targetRoute?: StudioRoute
  readonly customPageId?: string
  readonly plugin?: ControlPlaneInstalledPluginSummary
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

/** Primary top-of-rail navigation entries always pinned above the plugin tree. */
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

/** System operations & diagnostic navigation entries pinned at the bottom of the rail. */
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
  const legacyPage = shortcut.legacyPageId
    ? BUILTIN_ROUTE_TO_PAGE[shortcut.legacyPageId]
    : undefined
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

/** Resolve the semantic status tone for a plugin summary row in the sidebar tree. */
export function resolvePluginStatusTone(
  plugin: ControlPlaneInstalledPluginSummary,
): PluginStatusTone {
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
  manifestMcpApps?: readonly McpAppManifestEntry[],
): readonly SubShortcutDefinition[] {
  if (plugin.entries.length === 0) return []
  const hasEnabledEntry = plugin.entries.some((entry) => entry.enabled)
  const staticShortcuts =
    plugin.packageName === PLUGIN_PACKAGE_MEMORY && !hasMemory && !hasEnabledEntry
      ? []
      : getPluginSubShortcuts(plugin.packageName)
  const shortcuts: SubShortcutDefinition[] = [...staticShortcuts]
  const canShowScope = canPluginHaveScopeTab({
    packageName: plugin.packageName,
    category: plugin.manifest.category,
    hasConfiguredEntry: true,
    hasEntryFilter: plugin.entries.some((entry) => Boolean(entry.filter)),
  })
  if (canShowScope) {
    shortcuts.push(createScopeSubShortcut(plugin.packageName))
  }
  for (const app of manifestMcpApps ?? []) {
    if (!isPluginIdMatchingPackage(app.pluginId, plugin.packageName)) continue
    shortcuts.push({
      id: `${plugin.packageName}-app-${app.appId}`,
      label: app.title,
      icon: Blocks,
      packageName: plugin.packageName,
      tab: `${APP_TAB_PREFIX}${app.appId}`,
    })
  }
  return shortcuts
}

function resolveBuiltinNavPage(navPage: WebuiNavPageRegistration): StudioPage | undefined {
  return navPage.builtinRoute ? BUILTIN_ROUTE_TO_PAGE[navPage.builtinRoute] : undefined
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
  const builtinPage = resolveBuiltinNavPage(navPage)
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
  const navItems: NavItemDefinition[] = []
  const seenBuiltinPages = new Set<StudioPage>()
  for (const navPage of sortNavPages(dynamicNavPages)) {
    const builtinPage = resolveBuiltinNavPage(navPage)
    if (builtinPage !== undefined) {
      if ((builtinPage === StudioPage.MEMORY && !hasMemory) || seenBuiltinPages.has(builtinPage)) {
        continue
      }
      seenBuiltinPages.add(builtinPage)
    }
    const navItem = buildDynamicNavItem(navPage)
    if (navItem !== null) navItems.push(navItem)
  }
  if (hasMemory && !seenBuiltinPages.has(StudioPage.MEMORY)) {
    navItems.push(...MEMORY_SHORTCUT_NAV_ITEMS)
  }
  return navItems
}

function toCollapsedPluginNavItem(plugin: ControlPlaneInstalledPluginSummary): NavItemDefinition {
  const displayName = plugin.manifest.displayName || plugin.packageName
  const statusLabel = PLUGIN_STATUS_LABEL_BY_TONE[resolvePluginStatusTone(plugin)]
  return {
    id: `plugin-${plugin.packageName}`,
    label: displayName,
    tooltipLabel: `${displayName}${SHELL_TITLE_SEPARATOR}${statusLabel}`,
    icon: resolvePluginIcon(plugin.packageName, plugin.manifest.category),
    targetRoute: { kind: StudioRouteKind.PLUGIN_DETAIL, packageName: plugin.packageName },
    plugin,
  }
}

/** Resolve sidebar shortcut items rendered in the collapsed rail or non-tree fallback. */
export function resolveCollapsedShortcutItems(params: {
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): readonly NavItemDefinition[] {
  const shortcutItems = resolvePluginShortcutNavItems(params.dynamicNavPages, params.hasMemory)
  const configuredPlugins = params.configuredPlugins
  if (configuredPlugins === undefined || configuredPlugins.length === 0) {
    return shortcutItems
  }
  const pluginItems = configuredPlugins.map(toCollapsedPluginNavItem)
  const seenIds = new Set(pluginItems.map((item) => item.id))
  return [...pluginItems, ...shortcutItems.filter((item) => !seenIds.has(item.id))]
}

function isDynamicNavPageCoveredByTree(
  navPage: WebuiNavPageRegistration,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[],
  hasMemory: boolean,
  hasRuntimePlugin: boolean,
  hasMemoryPlugin: boolean,
): boolean {
  const builtinPage = resolveBuiltinNavPage(navPage)
  if (
    (builtinPage === StudioPage.MEMORY && (!hasMemory || hasMemoryPlugin)) ||
    (builtinPage !== undefined && RUNTIME_BUILTIN_PAGES.has(builtinPage) && hasRuntimePlugin)
  ) {
    return true
  }
  const targetPlugin = navPage.targetPlugin
  return Boolean(
    targetPlugin &&
      configuredPlugins.some((plugin) =>
        isPluginIdMatchingPackage(targetPlugin, plugin.packageName),
      ),
  )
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
  const navItems: NavItemDefinition[] = []
  for (const navPage of sortNavPages(dynamicNavPages)) {
    if (
      isDynamicNavPageCoveredByTree(
        navPage,
        configuredPlugins,
        hasMemory,
        hasRuntimePlugin,
        hasMemoryPlugin,
      )
    ) {
      continue
    }
    const navItem = buildDynamicNavItem(navPage)
    if (navItem !== null) navItems.push(navItem)
  }
  return navItems
}

/** Check whether a route targets a specific plugin package and optional sub-tab. */
export function isMatchingPluginDetailRoute(
  activeRoute: StudioRoute | undefined,
  packageName: string,
  tab?: string,
): boolean {
  if (
    activeRoute?.kind !== StudioRouteKind.PLUGIN_DETAIL ||
    !isPluginIdMatchingPackage(activeRoute.packageName, packageName)
  ) {
    return false
  }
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

function resolvePluginDetailTabLabel(
  packageName: string,
  tabId: string | undefined,
  manifestMcpApps: readonly McpAppManifestEntry[] | undefined,
): string | undefined {
  if (!tabId) return undefined
  const shortcut = findPluginSubShortcut(packageName, tabId)
  if (shortcut) return shortcut.label
  if (!tabId.startsWith(APP_TAB_PREFIX) || !manifestMcpApps) return undefined
  const appId = tabId.slice(APP_TAB_PREFIX.length)
  return manifestMcpApps.find(
    (app) => app.appId === appId && isPluginIdMatchingPackage(app.pluginId, packageName),
  )?.title
}

function resolvePluginDetailTitle(
  route: Extract<StudioRoute, { readonly kind: typeof StudioRouteKind.PLUGIN_DETAIL }>,
  configuredPlugins: readonly ControlPlaneInstalledPluginSummary[] | undefined,
  manifestMcpApps: readonly McpAppManifestEntry[] | undefined,
): string {
  const matchedPlugin = configuredPlugins?.find((plugin) =>
    isPluginIdMatchingPackage(route.packageName, plugin.packageName),
  )
  const canonicalPackageName = matchedPlugin?.packageName ?? route.packageName
  const baseName = matchedPlugin?.manifest.displayName || route.packageName
  const tabLabel = resolvePluginDetailTabLabel(canonicalPackageName, route.tab, manifestMcpApps)
  return tabLabel ? `${baseName}${SHELL_TITLE_SEPARATOR}${tabLabel}` : baseName
}

function findCustomNavPageTitle(
  dynamicNavPages: readonly WebuiNavPageRegistration[] | undefined,
  navPageId: string,
): string | undefined {
  return dynamicNavPages?.find((navPage) => navPage.id === navPageId)?.title
}

/** Resolve the title displayed inside the top bar for the active route or legacy page. */
export function resolveShellTitle(params: {
  readonly activeRoute?: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId?: string | null
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly hasMemory: boolean
}): string {
  const { activeRoute, configuredPlugins, manifestMcpApps, dynamicNavPages } = params
  if (activeRoute !== undefined) {
    if (activeRoute.kind === StudioRouteKind.PLUGIN_DETAIL) {
      return resolvePluginDetailTitle(activeRoute, configuredPlugins, manifestMcpApps)
    }
    if (activeRoute.kind === StudioRouteKind.CUSTOM_NAV) {
      return (
        findCustomNavPageTitle(dynamicNavPages, activeRoute.navPageId) ?? DEFAULT_CUSTOM_NAV_TITLE
      )
    }
    return STATIC_ROUTE_TITLES[activeRoute.kind] ?? DEFAULT_SHELL_TITLE
  }
  if (params.activePage === StudioPage.CUSTOM_NAV && params.activeCustomNavPageId) {
    return (
      findCustomNavPageTitle(dynamicNavPages, params.activeCustomNavPageId) ?? DEFAULT_SHELL_TITLE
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
