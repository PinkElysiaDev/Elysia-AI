import { useCallback, useEffect, useState } from 'react'
import type { PluginsHubTab } from './plugin-categories.ts'
import {
  PLUGIN_PACKAGE_MCP,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  TAB_CHANNELS,
  TAB_FILTERS,
  TAB_INSPECTOR,
  TAB_MEMORY,
  TAB_PERMISSIONS,
} from './plugin-workbench-tabs.ts'
import { resolveRuntimeBasePath } from './rpc-client.ts'

const STUDIO_ROUTE_EVENT = 'elysia:studio-route'
const POPSTATE_EVENT = 'popstate'

const ROUTE_PATH_ROOT = '/'
const ROUTE_PATH_CHAT = '/chat'
const ROUTE_PATH_SETUP = '/setup'
const ROUTE_PATH_PLUGINS = '/plugins'
const ROUTE_PATH_PLUGIN_PREFIX = '/plugin/'
const ROUTE_PATH_SYSTEM_STATUS = '/system/status'
const ROUTE_PATH_DASHBOARD_ALIAS = '/dashboard'
const ROUTE_PATH_SYSTEM_LOGS = '/system/logs'
const ROUTE_PATH_LOGS_ALIAS = '/logs'
const ROUTE_PATH_SYSTEM_CONFIG = '/system/config'
const ROUTE_PATH_CONFIG_ALIAS = '/config'
const ROUTE_PATH_SYSTEM_SANDBOX = '/system/sandbox'
const ROUTE_PATH_EXTENSIONS_ALIAS = '/extensions'
const ROUTE_PATH_NAV_PREFIX = '/nav/'
const ROUTE_PATH_FILTERS_ALIAS = '/filters'
const ROUTE_PATH_PERMISSIONS_ALIAS = '/permissions'
const ROUTE_PATH_CHANNELS_ALIAS = '/channels'
const ROUTE_PATH_MEMORY_ALIAS = '/memory'
const ROUTE_PATH_MCP_ALIAS = '/mcp'

const QUERY_PARAM_SESSION = 'session'
const QUERY_PARAM_TAB = 'tab'
const QUERY_PARAM_ENTRY = 'entry'

const DEFAULT_PLUGINS_HUB_TAB: PluginsHubTab = 'all'
const SYSTEM_STATUS_TAB_OVERVIEW = 'overview'
const SYSTEM_STATUS_TAB_LOGS = 'logs'

const SCOPED_PACKAGE_PREFIX = '@'
const PLUGIN_PREFIX_SEGMENT = 'plugin-'

const VALID_PLUGINS_HUB_TABS: ReadonlySet<string> = new Set<PluginsHubTab>([
  DEFAULT_PLUGINS_HUB_TAB,
  'market',
  'system',
  'llm',
  'agent',
  'tools',
  'adapter',
  'media',
  'streaming',
  'other',
])

const VALID_SYSTEM_STATUS_TABS: ReadonlySet<string> = new Set<SystemStatusTab>([
  SYSTEM_STATUS_TAB_OVERVIEW,
  SYSTEM_STATUS_TAB_LOGS,
])

/** Valid sub-tabs supported by the System Status route. */
export type SystemStatusTab = typeof SYSTEM_STATUS_TAB_OVERVIEW | typeof SYSTEM_STATUS_TAB_LOGS

/** Canonical Studio route kinds supported by the lightweight History API router. */
export const StudioRouteKind = {
  SPLASH: 'splash',
  CHAT: 'chat',
  PLUGINS: 'plugins',
  PLUGIN_DETAIL: 'plugin-detail',
  SYSTEM_STATUS: 'system-status',
  SYSTEM_LOGS: 'system-logs',
  SYSTEM_CONFIG: 'system-config',
  SYSTEM_SANDBOX: 'system-sandbox',
  CUSTOM_NAV: 'custom-nav',
} as const

/** Union of canonical Studio route kind literals. */
export type StudioRouteKind = (typeof StudioRouteKind)[keyof typeof StudioRouteKind]

/** Strongly typed discriminated union representing a parsed Studio client route. */
export type StudioRoute =
  | { readonly kind: typeof StudioRouteKind.SPLASH }
  | { readonly kind: typeof StudioRouteKind.CHAT; readonly sessionId?: string }
  | { readonly kind: typeof StudioRouteKind.PLUGINS; readonly hubTab?: PluginsHubTab }
  | {
      readonly kind: typeof StudioRouteKind.PLUGIN_DETAIL
      readonly packageName: string
      readonly entryId?: string
      readonly tab?: string
    }
  | {
      readonly kind: typeof StudioRouteKind.SYSTEM_STATUS
      readonly tab?: SystemStatusTab
    }
  | { readonly kind: typeof StudioRouteKind.SYSTEM_LOGS }
  | { readonly kind: typeof StudioRouteKind.SYSTEM_CONFIG }
  | { readonly kind: typeof StudioRouteKind.SYSTEM_SANDBOX }
  | { readonly kind: typeof StudioRouteKind.CUSTOM_NAV; readonly navPageId: string }

/** Options accepted by {@link navigateStudioRoute} and `useStudioRoute().navigate`. */
export interface NavigateStudioRouteOptions {
  /** Replace the current history entry instead of pushing a new entry. */
  readonly shouldReplace?: boolean
  /** Override the runtime deployment sub-path prefix. */
  readonly basePath?: string
}

/** Return value exposed by {@link useStudioRoute}. */
export interface UseStudioRouteResult {
  readonly route: StudioRoute
  readonly navigate: (
    next: StudioRoute,
    options?: Omit<NavigateStudioRouteOptions, 'basePath'>,
  ) => void
}

const LEGACY_ROUTE_ALIASES: Readonly<Record<string, StudioRoute>> = {
  [ROUTE_PATH_FILTERS_ALIAS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_FILTERS,
  },
  [ROUTE_PATH_PERMISSIONS_ALIAS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_PERMISSIONS,
  },
  [ROUTE_PATH_CHANNELS_ALIAS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_RUNTIME,
    tab: TAB_CHANNELS,
  },
  [ROUTE_PATH_MEMORY_ALIAS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_MEMORY,
    tab: TAB_MEMORY,
  },
  [ROUTE_PATH_MCP_ALIAS]: {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName: PLUGIN_PACKAGE_MCP,
    tab: TAB_INSPECTOR,
  },
}

const STATIC_ROUTE_TABLE: Readonly<Record<string, StudioRoute>> = {
  ...LEGACY_ROUTE_ALIASES,
  [ROUTE_PATH_SETUP]: { kind: StudioRouteKind.SPLASH },
  [ROUTE_PATH_SYSTEM_LOGS]: { kind: StudioRouteKind.SYSTEM_LOGS },
  [ROUTE_PATH_LOGS_ALIAS]: { kind: StudioRouteKind.SYSTEM_LOGS },
  [ROUTE_PATH_SYSTEM_CONFIG]: { kind: StudioRouteKind.SYSTEM_CONFIG },
  [ROUTE_PATH_CONFIG_ALIAS]: { kind: StudioRouteKind.SYSTEM_CONFIG },
  [ROUTE_PATH_SYSTEM_SANDBOX]: { kind: StudioRouteKind.SYSTEM_SANDBOX },
  [ROUTE_PATH_EXTENSIONS_ALIAS]: { kind: StudioRouteKind.SYSTEM_SANDBOX },
}

function ensureLeadingSlash(pathname: string): string {
  return pathname.startsWith(ROUTE_PATH_ROOT) ? pathname : `${ROUTE_PATH_ROOT}${pathname}`
}

function stripTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith(ROUTE_PATH_ROOT)
    ? pathname.slice(0, -1)
    : pathname
}

function normalizeRouterBasePath(basePath: string | undefined): string {
  const rawBasePath = basePath ?? resolveRuntimeBasePath()
  if (rawBasePath.length === 0 || rawBasePath === ROUTE_PATH_ROOT) return ''
  return stripTrailingSlash(ensureLeadingSlash(rawBasePath))
}

function stripBasePath(pathname: string, basePath: string): string {
  let normalized = ensureLeadingSlash(pathname)
  if (basePath.length > 0) {
    if (normalized === basePath) {
      normalized = ROUTE_PATH_ROOT
    } else if (normalized.startsWith(`${basePath}${ROUTE_PATH_ROOT}`)) {
      normalized = normalized.slice(basePath.length)
    }
  }
  return stripTrailingSlash(normalized)
}

function decodeRouteSegment(rawSegment: string): string {
  try {
    return decodeURIComponent(rawSegment)
  } catch {
    return rawSegment
  }
}

function readOptionalQueryParam(params: URLSearchParams, key: string): string | undefined {
  const rawValue = params.get(key)
  return rawValue !== null && rawValue.length > 0 ? rawValue : undefined
}

function readValidatedQueryParam<TValue extends string>(
  params: URLSearchParams,
  key: string,
  allowedValues: ReadonlySet<string>,
): TValue | undefined {
  const rawValue = readOptionalQueryParam(params, key)
  return rawValue !== undefined && allowedValues.has(rawValue) ? (rawValue as TValue) : undefined
}

function appendSearchParams(pathname: string, params: URLSearchParams): string {
  const queryString = params.toString()
  return queryString.length > 0 ? `${pathname}?${queryString}` : pathname
}

function parsePluginDetailRoute(pathname: string, params: URLSearchParams): StudioRoute | null {
  if (!pathname.startsWith(ROUTE_PATH_PLUGIN_PREFIX)) return null
  const encodedPackageName = pathname.slice(ROUTE_PATH_PLUGIN_PREFIX.length)
  if (encodedPackageName.length === 0) return { kind: StudioRouteKind.PLUGINS }
  const packageName = decodeRouteSegment(encodedPackageName)
  const entryId = readOptionalQueryParam(params, QUERY_PARAM_ENTRY)
  const tab = readOptionalQueryParam(params, QUERY_PARAM_TAB)
  return {
    kind: StudioRouteKind.PLUGIN_DETAIL,
    packageName,
    ...(entryId !== undefined ? { entryId } : {}),
    ...(tab !== undefined ? { tab } : {}),
  }
}

function parseCustomNavRoute(pathname: string): StudioRoute | null {
  if (!pathname.startsWith(ROUTE_PATH_NAV_PREFIX)) return null
  const encodedNavId = pathname.slice(ROUTE_PATH_NAV_PREFIX.length)
  if (encodedNavId.length === 0) return { kind: StudioRouteKind.CHAT }
  return {
    kind: StudioRouteKind.CUSTOM_NAV,
    navPageId: decodeRouteSegment(encodedNavId),
  }
}

/**
 * Parse a browser pathname and query string into a strongly typed {@link StudioRoute}.
 * Honors runtime deployment sub-paths and legacy deep-link aliases.
 *
 * @param pathname - URL pathname (e.g. `window.location.pathname`).
 * @param search - URL query string (e.g. `window.location.search`).
 * @param basePath - Optional deployment sub-path override; defaults to `resolveRuntimeBasePath()`.
 * @returns Parsed {@link StudioRoute} discriminated union value.
 */
export function parseStudioLocation(
  pathname: string,
  search: string,
  basePath?: string,
): StudioRoute {
  const normalizedBase = normalizeRouterBasePath(basePath)
  const localPath = stripBasePath(pathname, normalizedBase)
  const params = new URLSearchParams(search)

  const staticRoute = STATIC_ROUTE_TABLE[localPath]
  if (staticRoute !== undefined) return staticRoute

  if (localPath === ROUTE_PATH_ROOT || localPath === ROUTE_PATH_CHAT) {
    const sessionId = readOptionalQueryParam(params, QUERY_PARAM_SESSION)
    return {
      kind: StudioRouteKind.CHAT,
      ...(sessionId !== undefined ? { sessionId } : {}),
    }
  }
  if (localPath === ROUTE_PATH_PLUGINS) {
    const hubTab = readValidatedQueryParam<PluginsHubTab>(
      params,
      QUERY_PARAM_TAB,
      VALID_PLUGINS_HUB_TABS,
    )
    return {
      kind: StudioRouteKind.PLUGINS,
      ...(hubTab !== undefined ? { hubTab } : {}),
    }
  }
  if (localPath === ROUTE_PATH_SYSTEM_STATUS || localPath === ROUTE_PATH_DASHBOARD_ALIAS) {
    const tab = readValidatedQueryParam<SystemStatusTab>(
      params,
      QUERY_PARAM_TAB,
      VALID_SYSTEM_STATUS_TABS,
    )
    return {
      kind: StudioRouteKind.SYSTEM_STATUS,
      ...(tab !== undefined ? { tab } : {}),
    }
  }

  return (
    parsePluginDetailRoute(localPath, params) ??
    parseCustomNavRoute(localPath) ?? { kind: StudioRouteKind.CHAT }
  )
}

/**
 * Format a {@link StudioRoute} into a browser-navigable href honoring the deployment base path.
 *
 * @param route - Strongly typed Studio route target.
 * @param basePath - Optional deployment sub-path override; defaults to `resolveRuntimeBasePath()`.
 * @returns Full path-and-query href string suitable for `pushState` or `<a href>`.
 */
export function formatStudioRouteHref(route: StudioRoute, basePath?: string): string {
  const prefix = normalizeRouterBasePath(basePath)
  const params = new URLSearchParams()

  switch (route.kind) {
    case StudioRouteKind.SPLASH:
      return `${prefix}${ROUTE_PATH_SETUP}`
    case StudioRouteKind.CHAT:
      if (route.sessionId) params.set(QUERY_PARAM_SESSION, route.sessionId)
      return appendSearchParams(`${prefix}${ROUTE_PATH_ROOT}`, params)
    case StudioRouteKind.PLUGINS:
      if (route.hubTab && route.hubTab !== DEFAULT_PLUGINS_HUB_TAB) {
        params.set(QUERY_PARAM_TAB, route.hubTab)
      }
      return appendSearchParams(`${prefix}${ROUTE_PATH_PLUGINS}`, params)
    case StudioRouteKind.PLUGIN_DETAIL:
      if (route.entryId) params.set(QUERY_PARAM_ENTRY, route.entryId)
      if (route.tab) params.set(QUERY_PARAM_TAB, route.tab)
      return appendSearchParams(
        `${prefix}${ROUTE_PATH_PLUGIN_PREFIX}${encodeURIComponent(route.packageName)}`,
        params,
      )
    case StudioRouteKind.SYSTEM_STATUS:
      if (route.tab && route.tab !== SYSTEM_STATUS_TAB_OVERVIEW) {
        params.set(QUERY_PARAM_TAB, route.tab)
      }
      return appendSearchParams(`${prefix}${ROUTE_PATH_SYSTEM_STATUS}`, params)
    case StudioRouteKind.SYSTEM_LOGS:
      return `${prefix}${ROUTE_PATH_SYSTEM_LOGS}`
    case StudioRouteKind.SYSTEM_CONFIG:
      return `${prefix}${ROUTE_PATH_SYSTEM_CONFIG}`
    case StudioRouteKind.SYSTEM_SANDBOX:
      return `${prefix}${ROUTE_PATH_SYSTEM_SANDBOX}`
    case StudioRouteKind.CUSTOM_NAV:
      return `${prefix}${ROUTE_PATH_NAV_PREFIX}${encodeURIComponent(route.navPageId)}`
  }
}

function extractPluginAliases(normalizedPackageName: string): ReadonlySet<string> {
  const aliases = new Set<string>([normalizedPackageName])
  const slashIndex = normalizedPackageName.lastIndexOf(ROUTE_PATH_ROOT)
  const unscopedName =
    normalizedPackageName.startsWith(SCOPED_PACKAGE_PREFIX) && slashIndex > 0
      ? normalizedPackageName.slice(slashIndex + 1)
      : normalizedPackageName
  aliases.add(unscopedName)

  if (unscopedName.startsWith(PLUGIN_PREFIX_SEGMENT)) {
    const shortName = unscopedName.slice(PLUGIN_PREFIX_SEGMENT.length)
    if (shortName.length > 0) aliases.add(shortName)
  }
  return aliases
}

/**
 * Determine whether a pathname points to the root landing path after stripping the deployment base path.
 *
 * @param pathname - URL pathname (e.g. `window.location.pathname`).
 * @param basePath - Optional deployment sub-path override; defaults to `resolveRuntimeBasePath()`.
 * @returns `true` when the normalized local pathname is `'/'`.
 */
export function isRootStudioPath(pathname: string, basePath?: string): boolean {
  const normalizedBase = normalizeRouterBasePath(basePath)
  const localPath = stripBasePath(pathname.length > 0 ? pathname : ROUTE_PATH_ROOT, normalizedBase)
  return localPath === ROUTE_PATH_ROOT
}

/**
 * Determine whether a plugin identifier (scoped package, unscoped name, or short slug)
 * refers to the same plugin as a canonical package name.
 *
 * @param pluginId - Plugin ID from a manifest, nav registration, or entry record.
 * @param packageName - Canonical npm package name (e.g. `'@elysia-ai/plugin-live-studio'`).
 * @returns `true` when both identifiers match exactly, by unscoped name, or by short name.
 */
export function isPluginIdMatchingPackage(pluginId: string, packageName: string): boolean {
  const trimmedId = pluginId.trim().toLowerCase()
  const trimmedPackageName = packageName.trim().toLowerCase()
  if (trimmedId.length === 0 || trimmedPackageName.length === 0) return false
  if (trimmedId === trimmedPackageName) return true
  return extractPluginAliases(trimmedPackageName).has(trimmedId)
}

function readCurrentStudioRoute(basePath?: string): StudioRoute {
  if (typeof window === 'undefined') return { kind: StudioRouteKind.CHAT }
  return parseStudioLocation(window.location.pathname, window.location.search, basePath)
}

interface StudioRouteEventDetail {
  readonly route: StudioRoute
}

/**
 * Navigate the browser History API to a {@link StudioRoute} and notify all mounted
 * {@link useStudioRoute} subscribers synchronously. Safe no-op in non-DOM/SSR environments.
 *
 * @param route - Target Studio route.
 * @param options - Optional `shouldReplace` flag and `basePath` override.
 */
export function navigateStudioRoute(
  route: StudioRoute,
  options?: NavigateStudioRouteOptions,
): void {
  if (typeof window === 'undefined') return
  const href = formatStudioRouteHref(route, options?.basePath)
  const historyMethod = options?.shouldReplace === true ? 'replaceState' : 'pushState'
  window.history[historyMethod](null, '', href)
  window.dispatchEvent(
    new CustomEvent<StudioRouteEventDetail>(STUDIO_ROUTE_EVENT, { detail: { route } }),
  )
}

/**
 * React hook subscribing to browser History API navigation (`popstate`) and programmatic
 * Studio route changes dispatched by {@link navigateStudioRoute}.
 *
 * @param basePath - Optional deployment sub-path override; defaults to `resolveRuntimeBasePath()`.
 * @returns Current parsed {@link StudioRoute} and a memoized `navigate` callback.
 */
export function useStudioRoute(basePath?: string): UseStudioRouteResult {
  const [route, setRoute] = useState<StudioRoute>(() => readCurrentStudioRoute(basePath))

  useEffect(() => {
    setRoute(readCurrentStudioRoute(basePath))

    const handleRouteChange = (event: Event): void => {
      const detail = (event as CustomEvent<StudioRouteEventDetail | undefined>).detail
      setRoute(detail?.route ?? readCurrentStudioRoute(basePath))
    }
    window.addEventListener(POPSTATE_EVENT, handleRouteChange)
    window.addEventListener(STUDIO_ROUTE_EVENT, handleRouteChange)
    return () => {
      window.removeEventListener(POPSTATE_EVENT, handleRouteChange)
      window.removeEventListener(STUDIO_ROUTE_EVENT, handleRouteChange)
    }
  }, [basePath])

  const navigate = useCallback(
    (next: StudioRoute, options?: Omit<NavigateStudioRouteOptions, 'basePath'>) => {
      navigateStudioRoute(next, { ...options, basePath })
    },
    [basePath],
  )

  return { route, navigate }
}
