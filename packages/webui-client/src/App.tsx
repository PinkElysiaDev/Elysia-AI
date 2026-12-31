import type {
  AgentOnboardingStatusOutput,
  AuthLoginRequest,
  AuthStatusResponse,
  ControlPlaneInstalledPluginSummary,
  ControlPlaneLogEntry,
  LlmListModelsOutput,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import * as Tooltip from '@radix-ui/react-tooltip'
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
} from '@tanstack/react-query'
import { Eye, EyeOff, KeyRound } from 'lucide-react'
import { MotionConfig } from 'motion/react'
import {
  type FormEvent,
  type JSX,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { AgentCompanionPane } from './components/agent/AgentCompanionPane.tsx'
import type { AgentPageContextChip } from './components/agent/AgentComposerDock.tsx'
import { isPlainRecord } from './components/agent/agent-session-tuning.ts'
import { PlanDetailPane } from './components/agent/PlanDetailPane.tsx'
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette.tsx'
import { McpAppWorkspace } from './components/McpAppWorkspace.tsx'
import { PluginCustomNavPageHost } from './components/PluginUiHost.tsx'
import {
  BUILTIN_PAGE_TO_ROUTE,
  STUDIO_TOOLTIP_DELAY_MS,
  StudioPage,
  StudioShell,
} from './components/StudioShell.tsx'
import { resolveShellTitle } from './components/shell/navigation.ts'
import { RecordInspectorSlideOver } from './components/shell/RecordInspectorSlideOver.tsx'
import { UnsavedDraftLeaveDialog } from './components/UnsavedDraftLeaveDialog.tsx'
import { StudioButton, StudioModal, StudioToaster } from './components/ui/index.ts'
import {
  PendingApprovalBadge,
  StudioStatusBanners,
  WsStatusBadge,
} from './components/WsStatusBadge.tsx'
import { runThemeViewTransition } from './lib/motion.ts'
import { resolvePluginIcon } from './lib/plugin-icons.tsx'
import {
  isPluginIdMatchingPackage,
  isRootStudioPath,
  type NavigateStudioRouteOptions,
  parseStudioLocation,
  type StudioRoute,
  StudioRouteKind,
  useStudioRoute,
} from './lib/router.ts'
import {
  type ControlPlaneRpcClient,
  createUnauthenticatedStatus,
  defaultRpcClient,
  isUnauthorizedError,
  STUDIO_QUERY_KEYS,
} from './lib/rpc-client.ts'
import {
  hasStoredSidebarPreference,
  type StudioInspectorRecord,
  type UnsavedDraftEntry,
  useStudioStore,
} from './lib/store.ts'
import type { DraftGuardBypassOptions } from './lib/unsaved-draft-diff.ts'
import {
  AGENT_TURN_DELTA_TOPIC,
  type ControlPlaneWsManager,
  type ControlPlaneWsOptions,
  createControlPlaneWsClient,
} from './lib/ws-client.ts'
import { AgentWorkspacePage } from './pages/AgentWorkspacePage.tsx'
import { ConfigPage } from './pages/ConfigPage.tsx'
import { DashboardPage } from './pages/DashboardPage.tsx'
import { LogsPage } from './pages/LogsPage.tsx'
import { PluginsHubPage } from './pages/PluginsHubPage.tsx'
import { PluginWorkbenchPage } from './pages/PluginWorkbenchPage.tsx'
import { SplashOnboardingPage } from './pages/SplashOnboardingPage.tsx'

const QUERY_STALE_TIME_MS = 10_000
const DEFAULT_QUERY_RETRY_COUNT = 1
const OBSERVER_ROLE = 'observer'
const COMPANION_TOGGLE_SHORTCUT_KEY = 'j'
const KEY_EVENT_NAME = 'keydown'
const BEFORE_UNLOAD_EVENT_NAME = 'beforeunload'
const THEME_DATA_ATTRIBUTE = 'data-theme'
const QUERY_CACHE_UPDATED_EVENT = 'updated'
const QUERY_CACHE_ERROR_ACTION = 'error'
const ROOT_FALLBACK_PATH = '/'
const QUERY_STRING_SEPARATOR = '?'
const HASH_SEPARATOR = '#'
const SHORTCUT_SIDEBAR_LABEL = '⌘B'
const SHORTCUT_COMPANION_LABEL = '⌘J'
const LOG_INSPECTOR_TITLE_PREFIX = '日志 · '
const PAGE_CONTEXT_ID_PREFIX = 'page:'
const PAGE_CONTEXT_CHIP_PREFIX = '@当前页面: '
const PAGE_CONTEXT_SUMMARY_PREFIX = '当前左侧视图：'
const PALETTE_SECTION_NAV = '导航'
const PALETTE_SECTION_PLUGINS = '已装载插件'
const PALETTE_SECTION_SYSTEM = '系统运维'
const PALETTE_SECTION_UI = '界面'

const PLUGIN_LLM_PACKAGE = '@elysia-ai/plugin-llm'
const PLUGIN_LLM_SOURCES_TAB = 'sources'
const PAGE_TRANSITION_PLUGIN_PREFIX = 'plugin:'
const PAGE_TRANSITION_NAV_PREFIX = 'nav:'
const NOOP = (): void => undefined

const LLM_SOURCES_ROUTE: StudioRoute = {
  kind: StudioRouteKind.PLUGIN_DETAIL,
  packageName: PLUGIN_LLM_PACKAGE,
  tab: PLUGIN_LLM_SOURCES_TAB,
}

const SIDEBAR_AUTO_EXPAND_ROUTE_KINDS: ReadonlySet<StudioRouteKind> = new Set([
  StudioRouteKind.PLUGINS,
  StudioRouteKind.PLUGIN_DETAIL,
  StudioRouteKind.SYSTEM_STATUS,
  StudioRouteKind.SYSTEM_LOGS,
  StudioRouteKind.SYSTEM_CONFIG,
  StudioRouteKind.SYSTEM_SANDBOX,
])

const VIEWPORT_LOCKED_ROUTE_KINDS: ReadonlySet<StudioRouteKind> = new Set([
  StudioRouteKind.CHAT,
  StudioRouteKind.SYSTEM_LOGS,
])

/** Props accepted by `App`. */
export interface AppProps {
  /** Optional custom HTTP RPC client; defaults to `defaultRpcClient`. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Optional externally managed TanStack QueryClient. */
  readonly queryClient?: QueryClient
  /** Optional WebSocket client configuration overrides. */
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
  /** Optional explicit refresh handler invoked ONLY when the operator clicks the update banner. */
  readonly onApplyBuildUpdate?: () => void
  /** Disables automatic WebSocket connection (useful in isolated component tests). */
  readonly shouldAutoConnectWs?: boolean
}

function isAuthStatusQueryKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey.length === STUDIO_QUERY_KEYS.authStatus.length &&
    STUDIO_QUERY_KEYS.authStatus.every((segment, index) => queryKey[index] === segment)
  )
}

function isRootLandingPath(): boolean {
  if (typeof window === 'undefined') return true
  return isRootStudioPath(window.location.pathname)
}

function deriveIsOnboardingNeeded(
  onboardingStatus: AgentOnboardingStatusOutput | undefined,
  llmModelsOutput: LlmListModelsOutput | undefined,
): boolean {
  if (typeof onboardingStatus?.needsSetup === 'boolean') {
    return onboardingStatus.needsSetup
  }
  return (
    Array.isArray(llmModelsOutput?.items) &&
    llmModelsOutput.items.length === 0 &&
    typeof llmModelsOutput.defaultModel === 'string'
  )
}

function isSameStudioRoute(left: StudioRoute, right: StudioRoute): boolean {
  if (left.kind !== right.kind) return false
  switch (left.kind) {
    case StudioRouteKind.CHAT:
      return right.kind === StudioRouteKind.CHAT && left.sessionId === right.sessionId
    case StudioRouteKind.PLUGINS:
      return right.kind === StudioRouteKind.PLUGINS && left.hubTab === right.hubTab
    case StudioRouteKind.PLUGIN_DETAIL:
      return (
        right.kind === StudioRouteKind.PLUGIN_DETAIL &&
        left.packageName === right.packageName &&
        left.entryId === right.entryId &&
        left.tab === right.tab
      )
    case StudioRouteKind.SYSTEM_STATUS:
      return right.kind === StudioRouteKind.SYSTEM_STATUS && left.tab === right.tab
    case StudioRouteKind.CUSTOM_NAV:
      return right.kind === StudioRouteKind.CUSTOM_NAV && left.navPageId === right.navPageId
    default:
      return true
  }
}

function resolvePageTransitionKey(route: StudioRoute): string {
  if (route.kind === StudioRouteKind.PLUGIN_DETAIL) {
    return `${PAGE_TRANSITION_PLUGIN_PREFIX}${route.packageName}`
  }
  if (route.kind === StudioRouteKind.CUSTOM_NAV) {
    return `${PAGE_TRANSITION_NAV_PREFIX}${route.navPageId}`
  }
  return route.kind
}

function mapRouteToStudioPage(route: StudioRoute): StudioPage {
  switch (route.kind) {
    case StudioRouteKind.PLUGINS:
    case StudioRouteKind.PLUGIN_DETAIL:
      return StudioPage.PLUGINS
    case StudioRouteKind.SYSTEM_STATUS:
      return StudioPage.DASHBOARD
    case StudioRouteKind.SYSTEM_LOGS:
      return StudioPage.LOGS
    case StudioRouteKind.SYSTEM_CONFIG:
      return StudioPage.CONFIG
    case StudioRouteKind.SYSTEM_SANDBOX:
      return StudioPage.EXTENSIONS
    case StudioRouteKind.CUSTOM_NAV:
      return StudioPage.CUSTOM_NAV
    case StudioRouteKind.CHAT:
    case StudioRouteKind.SPLASH:
      return StudioPage.CHAT
  }
}

function recoverFromUnauthorizedSession(
  queryClient: QueryClient,
  shouldInvalidateAuthQuery: boolean = true,
): void {
  const previous = queryClient.getQueryData<AuthStatusResponse>(STUDIO_QUERY_KEYS.authStatus)
  const isPreviouslyAuthenticated = previous?.isAuthenticated !== false
  queryClient.setQueryData<AuthStatusResponse>(
    STUDIO_QUERY_KEYS.authStatus,
    createUnauthenticatedStatus(previous),
  )
  if (shouldInvalidateAuthQuery && isPreviouslyAuthenticated) {
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.authStatus })
  }
}

/**
 * Create the default TanStack QueryClient wired with global `401` recovery handlers on both
 * `QueryCache` and `MutationCache` so expired sessions re-open `<LoginModal />` without reloading.
 *
 * @returns Configured {@link QueryClient} instance.
 */
export function createDefaultQueryClient(): QueryClient {
  let clientRef: QueryClient | null = null
  const handleGlobalError = (error: unknown, isAuthQuery: boolean): void => {
    if (clientRef !== null && isUnauthorizedError(error)) {
      recoverFromUnauthorizedSession(clientRef, !isAuthQuery)
    }
  }
  const queryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => handleGlobalError(error, isAuthStatusQueryKey(query.queryKey)),
    }),
    mutationCache: new MutationCache({
      onError: (error) => handleGlobalError(error, false),
    }),
    defaultOptions: {
      queries: {
        staleTime: QUERY_STALE_TIME_MS,
        refetchOnWindowFocus: false,
        retry: (failureCount, error) =>
          !isUnauthorizedError(error) && failureCount < DEFAULT_QUERY_RETRY_COUNT,
      },
    },
  })
  clientRef = queryClient
  return queryClient
}

function navigateToFreshBundle(): void {
  if (typeof window !== 'undefined') {
    window.location.assign(window.location.href)
  }
}

function LoginFormFields(props: {
  readonly token: string
  readonly isTokenVisible: boolean
  readonly username: string
  readonly password: string
  readonly onChangeToken: (value: string) => void
  readonly onToggleTokenVisibility: () => void
  readonly onChangeUsername: (value: string) => void
  readonly onChangePassword: (value: string) => void
}): JSX.Element {
  return (
    <div className="space-y-3 text-xs">
      <label className="block space-y-1">
        <span className="text-[var(--studio-ink-secondary)]">引导令牌 / API Token</span>
        <div className="relative flex items-center">
          <input
            type={props.isTokenVisible ? 'text' : 'password'}
            aria-label="引导令牌或 API Token"
            value={props.token}
            onChange={(event) => props.onChangeToken(event.target.value)}
            placeholder="粘贴 Token 直接登录"
            className="studio-input studio-mono pr-8"
          />
          <button
            type="button"
            aria-label={props.isTokenVisible ? '隐藏令牌' : '显示令牌'}
            onClick={props.onToggleTokenVisibility}
            className="studio-press absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
          >
            {props.isTokenVisible ? (
              <EyeOff className="w-3.5 h-3.5" />
            ) : (
              <Eye className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className="text-[var(--studio-ink-secondary)]">用户名（可选）</span>
          <input
            type="text"
            aria-label="管理员用户名"
            value={props.username}
            onChange={(event) => props.onChangeUsername(event.target.value)}
            className="studio-input"
          />
        </label>
        <label className="space-y-1">
          <span className="text-[var(--studio-ink-secondary)]">密码（可选）</span>
          <input
            type="password"
            aria-label="管理员密码"
            value={props.password}
            onChange={(event) => props.onChangePassword(event.target.value)}
            className="studio-input"
          />
        </label>
      </div>
    </div>
  )
}

function buildAuthLoginPayload(
  token: string,
  username: string,
  password: string,
): AuthLoginRequest | null {
  if (token.trim().length > 0) return { token: token.trim() }
  if (username.trim().length > 0 && password.length > 0) {
    return { username: username.trim(), password }
  }
  return null
}

function LoginModal(props: {
  readonly isOpen: boolean
  readonly errorMessage: string | null
  readonly isPending: boolean
  readonly onSubmit: (payload: AuthLoginRequest) => void
}): JSX.Element {
  const [token, setToken] = useState('')
  const [isTokenVisible, setIsTokenVisible] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const payload = buildAuthLoginPayload(token, username, password)
    if (payload) props.onSubmit(payload)
  }

  return (
    <StudioModal
      isOpen={props.isOpen}
      onClose={NOOP}
      isDismissible={false}
      size="sm"
      icon={KeyRound}
      title="登录 Elysia-AI"
      description="使用终端打印的引导令牌、API Token 或管理员账号登录。"
    >
      <form onSubmit={handleFormSubmit} className="space-y-3">
        <LoginFormFields
          token={token}
          isTokenVisible={isTokenVisible}
          username={username}
          password={password}
          onChangeToken={setToken}
          onToggleTokenVisibility={() => setIsTokenVisible((prev) => !prev)}
          onChangeUsername={setUsername}
          onChangePassword={setPassword}
        />
        {props.errorMessage && (
          <div role="alert" className="text-xs text-[var(--studio-danger)]">
            {props.errorMessage}
          </div>
        )}
        <StudioButton
          type="submit"
          variant="primary"
          size="md"
          isLoading={props.isPending}
          className="w-full"
        >
          {props.isPending ? '验证中…' : '登录控制台'}
        </StudioButton>
      </form>
    </StudioModal>
  )
}

function buildCurrentPageChip(params: {
  readonly route: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId: string | null
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifest?: RpcManifest
  readonly hasMemory: boolean
}): AgentPageContextChip | null {
  const { route } = params
  if (route.kind === StudioRouteKind.CHAT || route.kind === StudioRouteKind.SPLASH) {
    return null
  }
  const title = resolveShellTitle({
    activeRoute: route,
    activePage: params.activePage,
    activeCustomNavPageId: params.activeCustomNavPageId,
    configuredPlugins: params.configuredPlugins,
    manifestMcpApps: params.manifest?.mcpApps,
    dynamicNavPages: params.manifest?.navPages,
    hasMemory: params.hasMemory,
  })
  const routeKey = resolvePageTransitionKey(route)
  return {
    id: `${PAGE_CONTEXT_ID_PREFIX}${routeKey}`,
    label: `${PAGE_CONTEXT_CHIP_PREFIX}${title}`,
    summary: `${PAGE_CONTEXT_SUMMARY_PREFIX}${title} (${routeKey})`,
  }
}

function buildGenericInspectorRecord(title: string, payload: unknown): StudioInspectorRecord {
  return { title, fields: isPlainRecord(payload) ? payload : { value: payload } }
}

function buildLogInspectorRecord(entry: ControlPlaneLogEntry): StudioInspectorRecord {
  return {
    title: `${LOG_INSPECTOR_TITLE_PREFIX}${entry.scope}`,
    subtitle: `${entry.level.toUpperCase()} · #${String(entry.seq)}`,
    fields: {
      seq: entry.seq,
      timestamp: new Date(entry.timestamp).toISOString(),
      level: entry.level,
      scope: entry.scope,
      message: entry.message,
      ...(entry.plugin ? { plugin: entry.plugin } : {}),
      ...(entry.fiberId ? { fiberId: entry.fiberId } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
      ...(entry.traceId ? { traceId: entry.traceId } : {}),
      ...(entry.spanId ? { spanId: entry.spanId } : {}),
      ...(entry.fields ? { fields: entry.fields } : {}),
    },
  }
}

function parseRouteString(routePath: string): StudioRoute {
  const [pathnamePart, queryPart = ''] = routePath.split(QUERY_STRING_SEPARATOR)
  const cleanedPath = pathnamePart?.split(HASH_SEPARATOR)[0] ?? ROOT_FALLBACK_PATH
  const cleanedSearch = queryPart.split(HASH_SEPARATOR)[0] ?? ''
  return parseStudioLocation(
    cleanedPath,
    cleanedSearch.length > 0 ? `${QUERY_STRING_SEPARATOR}${cleanedSearch}` : '',
  )
}

function useAgentCompanionShortcut(onToggleCompanion: () => void): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const isToggleCombo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === COMPANION_TOGGLE_SHORTCUT_KEY
      if (!isToggleCombo) return
      event.preventDefault()
      onToggleCompanion()
    }
    window.addEventListener(KEY_EVENT_NAME, handleKeyDown)
    return () => window.removeEventListener(KEY_EVENT_NAME, handleKeyDown)
  }, [onToggleCompanion])
}

function isCacheUnauthorizedErrorEvent(event: {
  readonly type: string
  readonly action?: { readonly type: string; readonly error?: unknown }
}): boolean {
  return (
    event.type === QUERY_CACHE_UPDATED_EVENT &&
    event.action?.type === QUERY_CACHE_ERROR_ACTION &&
    isUnauthorizedError(event.action.error)
  )
}

function useExternalQueryClient401Recovery(
  queryClient: QueryClient,
  isExternalClient: boolean,
): void {
  useEffect(() => {
    if (!isExternalClient) return
    const unsubscribeQuery = queryClient.getQueryCache().subscribe((event) => {
      if (isCacheUnauthorizedErrorEvent(event)) {
        recoverFromUnauthorizedSession(queryClient, !isAuthStatusQueryKey(event.query.queryKey))
      }
    })
    const unsubscribeMutation = queryClient.getMutationCache().subscribe((event) => {
      if (isCacheUnauthorizedErrorEvent(event)) {
        recoverFromUnauthorizedSession(queryClient, true)
      }
    })
    return () => {
      unsubscribeQuery()
      unsubscribeMutation()
    }
  }, [isExternalClient, queryClient])
}

function mergeVolatileTopics(
  baseTopics: readonly string[] | undefined,
  shouldIncludeTurnDelta: boolean,
): readonly string[] {
  const merged = new Set(baseTopics ?? [])
  if (shouldIncludeTurnDelta) {
    merged.add(AGENT_TURN_DELTA_TOPIC)
  } else {
    merged.delete(AGENT_TURN_DELTA_TOPIC)
  }
  return Array.from(merged)
}

function useWorkbenchLifecycle(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly queryClient: QueryClient
  readonly isExternalQueryClient: boolean
  readonly shouldAutoConnectWs: boolean
  readonly shouldSubscribeTurnDelta: boolean
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
}) {
  const {
    rpcClient,
    queryClient,
    isExternalQueryClient,
    shouldAutoConnectWs,
    shouldSubscribeTurnDelta,
    wsOptions,
  } = params
  const theme = useStudioStore((state) => state.theme)
  const wsClientRef = useRef<ControlPlaneWsManager | null>(null)
  const shouldSubscribeRef = useRef(shouldSubscribeTurnDelta)
  shouldSubscribeRef.current = shouldSubscribeTurnDelta

  useLayoutEffect(() => {
    document.documentElement.setAttribute(THEME_DATA_ATTRIBUTE, theme)
  }, [theme])

  useExternalQueryClient401Recovery(queryClient, isExternalQueryClient)

  const authQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.authStatus,
    queryFn: ({ signal }) => rpcClient.getAuthStatus(signal),
    retry: false,
  })
  const isAuthenticated = authQuery.data?.isAuthenticated === true

  const manifestQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.manifest,
    queryFn: ({ signal }) => rpcClient.getManifest(signal),
    enabled: isAuthenticated,
  })

  const catalogQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsCatalog,
    queryFn: ({ signal }) => rpcClient.call('plugins/catalog', {}, signal),
    enabled: isAuthenticated,
  })

  const onboardingQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.agentOnboardingStatus,
    queryFn: ({ signal }) => rpcClient.call('agent/onboardingStatus', {}, signal),
    enabled: isAuthenticated,
    retry: false,
  })
  const hasExplicitOnboardingFlag = typeof onboardingQuery.data?.needsSetup === 'boolean'

  const llmModelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.llmModels,
    queryFn: ({ signal }) => rpcClient.call('llm/listModels', {}, signal),
    enabled: isAuthenticated && !onboardingQuery.isPending && !hasExplicitOnboardingFlag,
    retry: false,
  })

  useEffect(() => {
    if (!shouldAutoConnectWs || !isAuthenticated) return
    const customOnUnauthorized = wsOptions?.onUnauthorized
    const wsClient = createControlPlaneWsClient({
      ...wsOptions,
      volatileTopics: mergeVolatileTopics(wsOptions?.volatileTopics, shouldSubscribeRef.current),
      queryClient,
      onUnauthorized: (reason) => {
        recoverFromUnauthorizedSession(queryClient, true)
        customOnUnauthorized?.(reason)
      },
    })
    wsClientRef.current = wsClient
    wsClient.connect()
    return () => {
      wsClientRef.current = null
      wsClient.disconnect()
    }
  }, [isAuthenticated, queryClient, shouldAutoConnectWs, wsOptions])

  useEffect(() => {
    wsClientRef.current?.setVolatileTopics(
      mergeVolatileTopics(wsOptions?.volatileTopics, shouldSubscribeTurnDelta),
    )
  }, [shouldSubscribeTurnDelta, wsOptions?.volatileTopics])

  const loginMutation = useMutation({
    mutationFn: (payload: AuthLoginRequest) => rpcClient.login(payload),
    onSuccess: () => {
      void queryClient.invalidateQueries()
    },
  })
  return { authQuery, manifestQuery, catalogQuery, onboardingQuery, llmModelsQuery, loginMutation }
}

function buildPaletteActions(params: {
  readonly navigate: (route: StudioRoute) => void
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly isSidebarCollapsed: boolean
  readonly toggleSidebar: () => void
  readonly toggleTheme: () => void
  readonly toggleAgentCompanion: () => void
}): readonly CommandPaletteAction[] {
  const pluginActions: CommandPaletteAction[] = params.configuredPlugins.map((plugin) => ({
    id: `plugin-${plugin.packageName}`,
    label: plugin.manifest.displayName || plugin.packageName,
    section: PALETTE_SECTION_PLUGINS,
    icon: resolvePluginIcon(plugin.packageName, plugin.manifest.category),
    keywords: [plugin.packageName, plugin.manifest.category, plugin.description],
    onSelect: () =>
      params.navigate({
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: plugin.packageName,
      }),
  }))

  return [
    {
      id: 'nav-chat',
      label: 'Agent 对话空间',
      section: PALETTE_SECTION_NAV,
      onSelect: () => params.navigate({ kind: StudioRouteKind.CHAT }),
    },
    {
      id: 'nav-setup',
      label: '大模型快速连接向导',
      section: PALETTE_SECTION_NAV,
      keywords: ['setup', 'llm', 'onboarding', 'splash'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SPLASH }),
    },
    {
      id: 'nav-plugins',
      label: '插件中心与市场',
      section: PALETTE_SECTION_NAV,
      keywords: ['plugins', 'market', 'install'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.PLUGINS }),
    },
    ...pluginActions,
    {
      id: 'nav-system-status',
      label: '系统状态与诊断',
      section: PALETTE_SECTION_SYSTEM,
      keywords: ['dashboard', 'health', 'diagnostics'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_STATUS }),
    },
    {
      id: 'nav-system-logs',
      label: '实时日志流',
      section: PALETTE_SECTION_SYSTEM,
      keywords: ['logs', 'tail'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_LOGS }),
    },
    {
      id: 'nav-system-config',
      label: '源码与历史',
      section: PALETTE_SECTION_SYSTEM,
      keywords: ['config', 'jsonc', 'history'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_CONFIG }),
    },
    {
      id: 'ui-sidebar',
      label: params.isSidebarCollapsed ? '展开侧边栏' : '收起侧边栏',
      section: PALETTE_SECTION_UI,
      shortcut: SHORTCUT_SIDEBAR_LABEL,
      onSelect: params.toggleSidebar,
    },
    {
      id: 'ui-theme',
      label: '切换浅色 / 深色主题',
      section: PALETTE_SECTION_UI,
      onSelect: params.toggleTheme,
    },
    {
      id: 'ui-agent-companion',
      label: '开关右侧 Agent 对话侧栏',
      section: PALETTE_SECTION_UI,
      shortcut: SHORTCUT_COMPANION_LABEL,
      onSelect: params.toggleAgentCompanion,
    },
  ]
}

interface GuardedNavigateOptions
  extends Omit<NavigateStudioRouteOptions, 'basePath'>,
    DraftGuardBypassOptions {}

interface ActiveWorkspaceParams {
  readonly route: StudioRoute
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isSidebarCollapsed: boolean
  readonly manifest?: RpcManifest
  readonly isLoadingManifest: boolean
  readonly manifestError: unknown
  readonly onRefreshManifest: () => void
  readonly onToggleSidebar: () => void
  readonly onNavigateRoute: (next: StudioRoute, options?: GuardedNavigateOptions) => void
  readonly onOpenRouteString: (routePath: string) => void
  readonly onInspect: (title: string, payload: unknown) => void
  readonly onInspectLogEntry: (entry: ControlPlaneLogEntry) => void
  readonly onDismissSplash: () => void
}

function renderChatWorkspace(
  params: ActiveWorkspaceParams,
  initialSessionId?: string,
  shouldSyncSession?: boolean,
): JSX.Element {
  return (
    <AgentWorkspacePage
      rpcClient={params.rpcClient}
      isReadOnly={params.isReadOnly}
      isSidebarCollapsed={params.isSidebarCollapsed}
      onToggleSidebar={params.onToggleSidebar}
      initialSessionId={initialSessionId}
      onSessionChange={
        shouldSyncSession
          ? (sessionId) =>
              params.onNavigateRoute(
                {
                  kind: StudioRouteKind.CHAT,
                  ...(sessionId !== undefined ? { sessionId } : {}),
                },
                { shouldReplace: true },
              )
          : undefined
      }
      onOpenQuickSetup={() => params.onNavigateRoute({ kind: StudioRouteKind.SPLASH })}
      onOpenPluginsHub={() => params.onNavigateRoute(LLM_SOURCES_ROUTE)}
    />
  )
}

function renderCustomNavWorkspace(
  params: ActiveWorkspaceParams,
  route: Extract<StudioRoute, { readonly kind: typeof StudioRouteKind.CUSTOM_NAV }>,
): JSX.Element {
  const navPage = params.manifest?.navPages?.find((page) => page.id === route.navPageId)
  if (navPage === undefined) return renderChatWorkspace(params)
  const matchingMcpApp = params.manifest?.mcpApps.find(
    (app) =>
      app.entryUrl === navPage.entryUrl ||
      isPluginIdMatchingPackage(app.pluginId, navPage.pluginId),
  )
  return (
    <div className="p-6">
      <PluginCustomNavPageHost
        navPage={navPage}
        rpcClient={params.rpcClient}
        readOnly={params.isReadOnly}
        theme={params.theme}
        registeredMcpApp={matchingMcpApp}
      />
    </div>
  )
}

function renderPluginDetailWorkspace(
  params: ActiveWorkspaceParams,
  route: Extract<StudioRoute, { readonly kind: typeof StudioRouteKind.PLUGIN_DETAIL }>,
): JSX.Element {
  return (
    <PluginWorkbenchPage
      pluginOrEntryId={route.packageName}
      activeEntryId={route.entryId}
      activeTab={route.tab}
      rpcClient={params.rpcClient}
      isReadOnly={params.isReadOnly}
      mcpApps={params.manifest?.mcpApps}
      slots={params.manifest?.slots}
      onSelectEntry={(entryId, options) =>
        params.onNavigateRoute(
          {
            kind: StudioRouteKind.PLUGIN_DETAIL,
            packageName: route.packageName,
            ...(entryId !== null ? { entryId } : {}),
            ...(route.tab !== undefined ? { tab: route.tab } : {}),
          },
          { shouldReplace: true, ...options },
        )
      }
      onSelectTab={(tab, options) =>
        params.onNavigateRoute(
          {
            kind: StudioRouteKind.PLUGIN_DETAIL,
            packageName: route.packageName,
            ...(route.entryId !== undefined ? { entryId: route.entryId } : {}),
            tab,
          },
          options,
        )
      }
      onPluginUninstalled={() =>
        params.onNavigateRoute({ kind: StudioRouteKind.PLUGINS }, { shouldBypassDraftGuard: true })
      }
      onOpenRoute={params.onOpenRouteString}
      onInspect={params.onInspect}
    />
  )
}

function renderRoutedWorkspace(params: ActiveWorkspaceParams): JSX.Element {
  const { route, rpcClient, isReadOnly } = params
  const navigateFromSplash = (target: StudioRoute): void => {
    params.onDismissSplash()
    params.onNavigateRoute(target)
  }

  switch (route.kind) {
    case StudioRouteKind.SPLASH:
      return (
        <SplashOnboardingPage
          rpcClient={rpcClient}
          isReadOnly={isReadOnly}
          onCompleteToChat={() => navigateFromSplash({ kind: StudioRouteKind.CHAT })}
          onSkipToPluginsHub={() => navigateFromSplash(LLM_SOURCES_ROUTE)}
          onEnterChatAnyway={() => navigateFromSplash({ kind: StudioRouteKind.CHAT })}
        />
      )
    case StudioRouteKind.PLUGINS:
      return (
        <PluginsHubPage
          rpcClient={rpcClient}
          isReadOnly={isReadOnly}
          activeTab={route.hubTab}
          onChangeTab={(hubTab) =>
            params.onNavigateRoute({ kind: StudioRouteKind.PLUGINS, hubTab })
          }
          onOpenPluginPage={(packageName, entryId, tab) =>
            params.onNavigateRoute({
              kind: StudioRouteKind.PLUGIN_DETAIL,
              packageName,
              ...(entryId !== undefined ? { entryId } : {}),
              ...(tab !== undefined ? { tab } : {}),
            })
          }
        />
      )
    case StudioRouteKind.PLUGIN_DETAIL:
      return renderPluginDetailWorkspace(params, route)
    case StudioRouteKind.CUSTOM_NAV:
      return renderCustomNavWorkspace(params, route)
    case StudioRouteKind.SYSTEM_STATUS:
      return (
        <DashboardPage
          rpcClient={rpcClient}
          onNavigateRoute={params.onNavigateRoute}
          onOpenPluginWorkbench={(packageName, entryId) =>
            params.onNavigateRoute({
              kind: StudioRouteKind.PLUGIN_DETAIL,
              packageName,
              entryId,
            })
          }
        />
      )
    case StudioRouteKind.SYSTEM_LOGS:
      return <LogsPage rpcClient={rpcClient} onInspect={params.onInspectLogEntry} />
    case StudioRouteKind.SYSTEM_CONFIG:
      return <ConfigPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
    case StudioRouteKind.SYSTEM_SANDBOX:
      return (
        <McpAppWorkspace
          rpcClient={rpcClient}
          manifest={params.manifest}
          isLoadingManifest={params.isLoadingManifest}
          manifestError={params.manifestError}
          onRefreshManifest={params.onRefreshManifest}
          onOpenRoute={params.onOpenRouteString}
        />
      )
    case StudioRouteKind.CHAT:
      return renderChatWorkspace(params, route.sessionId, true)
  }
}

function useShellUiSlice() {
  return useStudioStore(
    useShallow((state) => ({
      theme: state.theme,
      onToggleTheme: state.toggleTheme,
      isSidebarCollapsed: state.isSidebarCollapsed,
      onToggleSidebar: state.toggleSidebar,
      setSidebarCollapsed: state.setSidebarCollapsed,
      isCommandPaletteOpen: state.isCommandPaletteOpen,
      setCommandPaletteOpen: state.setCommandPaletteOpen,
      isInspectorOpen: state.isInspectorOpen,
      inspectorRecord: state.inspectorRecord,
      openInspector: state.openInspector,
      closeInspector: state.closeInspector,
      isAgentCompanionOpen: state.isAgentCompanionOpen,
      agentCompanionWidthPx: state.agentCompanionWidthPx,
      agentCompanionSessionId: state.agentCompanionSessionId,
      activePlanSelection: state.activePlanSelection,
      activeChatPlanSnapshot: state.activeChatPlanSnapshot,
      toggleAgentCompanion: state.toggleAgentCompanion,
      setAgentCompanionOpen: state.setAgentCompanionOpen,
      setAgentCompanionWidthPx: state.setAgentCompanionWidthPx,
      setAgentCompanionSessionId: state.setAgentCompanionSessionId,
      closePlanSelection: state.closePlanSelection,
      hasUnsavedDraft: state.hasUnsavedDraft,
      unsavedDraftLabel: state.unsavedDraftLabel,
      unsavedDrafts: state.unsavedDrafts,
      clearAllUnsavedDrafts: state.clearAllUnsavedDrafts,
      setActivePage: state.setActivePage,
    })),
  )
}

function WorkbenchOverlays(props: {
  readonly isCommandPaletteOpen: boolean
  readonly onCommandPaletteChange: (isOpen: boolean) => void
  readonly paletteActions: readonly CommandPaletteAction[]
  readonly isInspectorOpen: boolean
  readonly inspectorRecord: StudioInspectorRecord | null
  readonly onCloseInspector: () => void
  readonly isLoginRequired: boolean
  readonly isLoginPending: boolean
  readonly loginError: unknown
  readonly onLoginSubmit: (payload: AuthLoginRequest) => void
  readonly isDraftConfirmOpen: boolean
  readonly unsavedDraftLabel: string | null
  readonly unsavedDrafts: Readonly<Record<string, UnsavedDraftEntry>>
  readonly onCancelDraftLeave: () => void
  readonly onConfirmDraftLeave: () => void
}): JSX.Element {
  return (
    <>
      <CommandPalette
        isOpen={props.isCommandPaletteOpen}
        onOpenChange={props.onCommandPaletteChange}
        actions={props.paletteActions}
      />
      <RecordInspectorSlideOver
        isOpen={props.isInspectorOpen}
        record={props.inspectorRecord}
        onClose={props.onCloseInspector}
      />
      <LoginModal
        isOpen={props.isLoginRequired}
        isPending={props.isLoginPending}
        errorMessage={props.loginError instanceof Error ? props.loginError.message : null}
        onSubmit={props.onLoginSubmit}
      />
      <UnsavedDraftLeaveDialog
        isOpen={props.isDraftConfirmOpen}
        fallbackLabel={props.unsavedDraftLabel}
        drafts={props.unsavedDrafts}
        onCancel={props.onCancelDraftLeave}
        onConfirm={props.onConfirmDraftLeave}
      />
    </>
  )
}

function useSyncRouteAndSidebar(
  route: StudioRoute,
  isSidebarCollapsed: boolean,
  setActivePage: (page: StudioPage) => void,
  setSidebarCollapsed: (isCollapsed: boolean, shouldPersist?: boolean) => void,
): void {
  useEffect(() => {
    setActivePage(mapRouteToStudioPage(route))
    if (
      SIDEBAR_AUTO_EXPAND_ROUTE_KINDS.has(route.kind) &&
      !hasStoredSidebarPreference() &&
      isSidebarCollapsed
    ) {
      setSidebarCollapsed(false, false)
    }
  }, [isSidebarCollapsed, route, setActivePage, setSidebarCollapsed])
}

function useBeforeUnloadGuard(hasUnsavedDraft: boolean): void {
  useEffect(() => {
    if (!hasUnsavedDraft || typeof window === 'undefined') return
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener(BEFORE_UNLOAD_EVENT_NAME, handleBeforeUnload)
    return () => window.removeEventListener(BEFORE_UNLOAD_EVENT_NAME, handleBeforeUnload)
  }, [hasUnsavedDraft])
}

function useInspectorRouteReset(routeTransitionKey: string, closeInspector: () => void): void {
  const previousRouteKeyRef = useRef(routeTransitionKey)
  useEffect(() => {
    if (previousRouteKeyRef.current !== routeTransitionKey) {
      previousRouteKeyRef.current = routeTransitionKey
      closeInspector()
    }
  }, [closeInspector, routeTransitionKey])
}

function useStudioNavigation(params: {
  readonly route: StudioRoute
  readonly shouldShowFirstRunSplash: boolean
  readonly hasUnsavedDraft: boolean
  readonly navigate: (
    next: StudioRoute,
    options?: Omit<NavigateStudioRouteOptions, 'basePath'>,
  ) => void
  readonly onDismissSplash: () => void
  readonly onClearUnsavedDraft: () => void
}) {
  const [pendingTransition, setPendingTransition] = useState<{
    readonly route: StudioRoute
    readonly options?: Omit<NavigateStudioRouteOptions, 'basePath'>
  } | null>(null)

  const performNavigation = useCallback(
    (nextRoute: StudioRoute, options?: Omit<NavigateStudioRouteOptions, 'basePath'>) => {
      if (nextRoute.kind !== StudioRouteKind.SPLASH) {
        params.onDismissSplash()
      }
      params.navigate(nextRoute, options)
    },
    [params.navigate, params.onDismissSplash],
  )

  const navigateGuarded = useCallback(
    (nextRoute: StudioRoute, options?: GuardedNavigateOptions) => {
      if (!params.shouldShowFirstRunSplash && isSameStudioRoute(nextRoute, params.route)) return
      // Read live store state so synchronous post-save draft clears take effect before React re-renders.
      const hasLiveUnsavedDraft = useStudioStore.getState().hasUnsavedDraft
      if (hasLiveUnsavedDraft && !options?.shouldBypassDraftGuard) {
        setPendingTransition({ route: nextRoute, options })
        return
      }
      performNavigation(nextRoute, options)
    },
    [params.route, params.shouldShowFirstRunSplash, performNavigation],
  )

  useEffect(() => {
    if (pendingTransition === null || params.hasUnsavedDraft) return
    setPendingTransition(null)
    performNavigation(pendingTransition.route, pendingTransition.options)
  }, [params.hasUnsavedDraft, pendingTransition, performNavigation])

  const handleSelectPageGuarded = useCallback(
    (nextPage: StudioPage) => navigateGuarded(BUILTIN_PAGE_TO_ROUTE[nextPage]),
    [navigateGuarded],
  )

  const handleSelectCustomNavPageGuarded = useCallback(
    (navPageId: string) => navigateGuarded({ kind: StudioRouteKind.CUSTOM_NAV, navPageId }),
    [navigateGuarded],
  )

  const handleOpenRouteString = useCallback(
    (routePath: string) => {
      navigateGuarded(parseRouteString(routePath))
    },
    [navigateGuarded],
  )

  const confirmPendingTransition = useCallback(() => {
    const next = pendingTransition
    setPendingTransition(null)
    params.onClearUnsavedDraft()
    if (next !== null) performNavigation(next.route, next.options)
  }, [params.onClearUnsavedDraft, pendingTransition, performNavigation])

  return {
    pendingTransition,
    clearPendingTransition: () => setPendingTransition(null),
    confirmPendingTransition,
    navigateGuarded,
    handleSelectPageGuarded,
    handleSelectCustomNavPageGuarded,
    handleOpenRouteString,
  }
}

function useWorkbenchActions(params: {
  readonly effectiveRouteKind: StudioRouteKind
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar: () => void
  readonly onToggleTheme: () => void
  readonly toggleAgentCompanion: () => void
  readonly setAgentCompanionOpen: (isOpen: boolean) => void
  readonly setAgentCompanionSessionId: (sessionId: string | null) => void
  readonly openInspector: (record: StudioInspectorRecord) => void
  readonly navigateGuarded: (nextRoute: StudioRoute, options?: GuardedNavigateOptions) => void
}) {
  const handleInspect = useCallback(
    (title: string, payload: unknown) => {
      params.openInspector(buildGenericInspectorRecord(title, payload))
    },
    [params.openInspector],
  )

  const handleInspectLogEntry = useCallback(
    (entry: ControlPlaneLogEntry) => {
      params.openInspector(buildLogInspectorRecord(entry))
    },
    [params.openInspector],
  )

  const handleToggleTheme = useCallback(
    () => runThemeViewTransition(params.onToggleTheme),
    [params.onToggleTheme],
  )

  const handleOpenPendingApprovals = useCallback(() => {
    if (params.effectiveRouteKind === StudioRouteKind.CHAT) {
      params.navigateGuarded({ kind: StudioRouteKind.CHAT })
      return
    }
    const latestPending = useStudioStore.getState().pendingApprovals[0]
    if (latestPending?.sessionId) {
      params.setAgentCompanionSessionId(latestPending.sessionId)
    }
    params.setAgentCompanionOpen(true)
  }, [
    params.effectiveRouteKind,
    params.navigateGuarded,
    params.setAgentCompanionOpen,
    params.setAgentCompanionSessionId,
  ])

  const handleOpenCompanionInMain = useCallback(
    (sessionId: string | null) => {
      params.setAgentCompanionOpen(false)
      params.navigateGuarded({
        kind: StudioRouteKind.CHAT,
        ...(sessionId !== null ? { sessionId } : {}),
      })
    },
    [params.navigateGuarded, params.setAgentCompanionOpen],
  )

  const paletteActions = useMemo(
    () =>
      buildPaletteActions({
        navigate: params.navigateGuarded,
        configuredPlugins: params.configuredPlugins,
        isSidebarCollapsed: params.isSidebarCollapsed,
        toggleSidebar: params.onToggleSidebar,
        toggleTheme: handleToggleTheme,
        toggleAgentCompanion: params.toggleAgentCompanion,
      }),
    [
      params.configuredPlugins,
      handleToggleTheme,
      params.navigateGuarded,
      params.isSidebarCollapsed,
      params.onToggleSidebar,
      params.toggleAgentCompanion,
    ],
  )

  return {
    handleInspect,
    handleInspectLogEntry,
    handleToggleTheme,
    handleOpenPendingApprovals,
    handleOpenCompanionInMain,
    paletteActions,
  }
}

function renderRightCompanionPane(params: {
  readonly effectiveRouteKind: StudioRouteKind
  readonly ui: ReturnType<typeof useShellUiSlice>
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly currentPageChip: AgentPageContextChip | null
  readonly onResizingChange: (isResizing: boolean) => void
  readonly onOpenCompanionInMain: (sessionId: string | null) => void
}): JSX.Element | null {
  const { ui } = params
  const planSelection = ui.activePlanSelection
  const planSnapshot = ui.activeChatPlanSnapshot

  if (
    params.effectiveRouteKind === StudioRouteKind.CHAT &&
    planSelection !== null &&
    planSnapshot !== null &&
    planSelection.sessionId === planSnapshot.sessionId
  ) {
    const selectedPlan = planSnapshot.plansById.get(planSelection.planId)
    if (selectedPlan) {
      return (
        <PlanDetailPane
          plan={selectedPlan}
          widthPx={ui.agentCompanionWidthPx}
          isReadOnly={planSnapshot.isReadOnly}
          isSubmitting={planSnapshot.isSubmitting}
          onResizeWidthPx={ui.setAgentCompanionWidthPx}
          onResizingChange={params.onResizingChange}
          onExecutePlan={planSnapshot.onExecutePlan}
          onClose={() => {
            planSnapshot.onDismissPlan?.(selectedPlan.planId)
            ui.closePlanSelection()
          }}
        />
      )
    }
  }

  if (!ui.isAgentCompanionOpen) return null

  return (
    <AgentCompanionPane
      rpcClient={params.rpcClient}
      isReadOnly={params.isReadOnly}
      widthPx={ui.agentCompanionWidthPx}
      sessionId={ui.agentCompanionSessionId}
      currentPageChip={params.currentPageChip}
      onResizeWidthPx={ui.setAgentCompanionWidthPx}
      onResizingChange={params.onResizingChange}
      onChangeSessionId={ui.setAgentCompanionSessionId}
      onOpenInMainWorkspace={params.onOpenCompanionInMain}
    />
  )
}

function StudioWorkbench(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly queryClient: QueryClient
  readonly isExternalQueryClient: boolean
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
  readonly onApplyBuildUpdate: () => void
  readonly shouldAutoConnectWs: boolean
}): JSX.Element {
  const ui = useShellUiSlice()
  const { route, navigate } = useStudioRoute()
  const [isSplashDismissed, setIsSplashDismissed] = useState(false)
  const [isCompanionResizing, setIsCompanionResizing] = useState(false)
  const dismissSplash = useCallback(() => setIsSplashDismissed(true), [])

  useSyncRouteAndSidebar(route, ui.isSidebarCollapsed, ui.setActivePage, ui.setSidebarCollapsed)
  useBeforeUnloadGuard(ui.hasUnsavedDraft)
  useAgentCompanionShortcut(ui.toggleAgentCompanion)
  useInspectorRouteReset(resolvePageTransitionKey(route), ui.closeInspector)

  const { authQuery, manifestQuery, catalogQuery, onboardingQuery, llmModelsQuery, loginMutation } =
    useWorkbenchLifecycle({
      rpcClient: props.rpcClient,
      queryClient: props.queryClient,
      isExternalQueryClient: props.isExternalQueryClient,
      shouldAutoConnectWs: props.shouldAutoConnectWs,
      shouldSubscribeTurnDelta: route.kind === StudioRouteKind.CHAT || ui.isAgentCompanionOpen,
      wsOptions: props.wsOptions,
    })

  const isAuthenticated = authQuery.data?.isAuthenticated === true
  const isReadOnly = authQuery.data?.principal?.role === OBSERVER_ROLE
  const isLoginRequired = authQuery.data !== undefined && !authQuery.data.isAuthenticated
  const isOnboardingNeeded = deriveIsOnboardingNeeded(onboardingQuery.data, llmModelsQuery.data)
  const shouldShowFirstRunSplash =
    isAuthenticated && !isSplashDismissed && isRootLandingPath() && isOnboardingNeeded
  const effectiveRoute: StudioRoute = shouldShowFirstRunSplash
    ? { kind: StudioRouteKind.SPLASH }
    : route

  const navigation = useStudioNavigation({
    route,
    shouldShowFirstRunSplash,
    hasUnsavedDraft: ui.hasUnsavedDraft,
    navigate,
    onDismissSplash: dismissSplash,
    onClearUnsavedDraft: ui.clearAllUnsavedDrafts,
  })

  const configuredPlugins = useMemo(
    () =>
      (catalogQuery.data?.items ?? []).filter(
        (plugin) => plugin.entries.length > 0 || plugin.isProtected,
      ),
    [catalogQuery.data?.items],
  )
  const hasMemory = manifestQuery.data?.capabilities?.hasMemory ?? true

  const activeStudioPage = mapRouteToStudioPage(effectiveRoute)
  const activeCustomNavPageId =
    effectiveRoute.kind === StudioRouteKind.CUSTOM_NAV ? effectiveRoute.navPageId : null

  const currentPageChip = useMemo(
    () =>
      buildCurrentPageChip({
        route: effectiveRoute,
        activePage: activeStudioPage,
        activeCustomNavPageId,
        configuredPlugins,
        manifest: manifestQuery.data,
        hasMemory,
      }),
    [
      activeCustomNavPageId,
      activeStudioPage,
      configuredPlugins,
      effectiveRoute,
      hasMemory,
      manifestQuery.data,
    ],
  )

  const actions = useWorkbenchActions({
    effectiveRouteKind: effectiveRoute.kind,
    configuredPlugins,
    isSidebarCollapsed: ui.isSidebarCollapsed,
    onToggleSidebar: ui.onToggleSidebar,
    onToggleTheme: ui.onToggleTheme,
    toggleAgentCompanion: ui.toggleAgentCompanion,
    setAgentCompanionOpen: ui.setAgentCompanionOpen,
    setAgentCompanionSessionId: ui.setAgentCompanionSessionId,
    openInspector: ui.openInspector,
    navigateGuarded: navigation.navigateGuarded,
  })

  const companionPane = renderRightCompanionPane({
    effectiveRouteKind: effectiveRoute.kind,
    ui,
    rpcClient: props.rpcClient,
    isReadOnly,
    currentPageChip,
    onResizingChange: setIsCompanionResizing,
    onOpenCompanionInMain: actions.handleOpenCompanionInMain,
  })

  return (
    <>
      <StudioShell
        activePage={activeStudioPage}
        activeRoute={effectiveRoute}
        activeCustomNavPageId={activeCustomNavPageId}
        onSelectPage={navigation.handleSelectPageGuarded}
        onNavigateRoute={navigation.navigateGuarded}
        onSelectCustomNavPage={navigation.handleSelectCustomNavPageGuarded}
        configuredPlugins={configuredPlugins}
        manifestMcpApps={manifestQuery.data?.mcpApps}
        theme={ui.theme}
        onToggleTheme={actions.handleToggleTheme}
        isSidebarCollapsed={ui.isSidebarCollapsed}
        onToggleSidebar={ui.onToggleSidebar}
        wsStatusBadge={<WsStatusBadge />}
        pendingApprovalBadge={
          <PendingApprovalBadge onOpenApprovals={actions.handleOpenPendingApprovals} />
        }
        topBanners={<StudioStatusBanners onApplyBuildUpdate={props.onApplyBuildUpdate} />}
        onOpenCommandPalette={() => ui.setCommandPaletteOpen(true)}
        isCompanionOpen={ui.isAgentCompanionOpen}
        companionWidthPx={ui.agentCompanionWidthPx}
        isCompanionResizing={isCompanionResizing}
        onToggleCompanion={ui.toggleAgentCompanion}
        companionPane={companionPane}
        hasMemory={hasMemory}
        hasMcpApps={(manifestQuery.data?.mcpApps.length ?? 0) > 0}
        dynamicNavPages={manifestQuery.data?.navPages}
        pageTransitionKey={resolvePageTransitionKey(effectiveRoute)}
        isViewportLocked={VIEWPORT_LOCKED_ROUTE_KINDS.has(effectiveRoute.kind)}
      >
        {renderRoutedWorkspace({
          route: effectiveRoute,
          theme: ui.theme,
          rpcClient: props.rpcClient,
          isReadOnly,
          isSidebarCollapsed: ui.isSidebarCollapsed,
          manifest: manifestQuery.data,
          isLoadingManifest: manifestQuery.isPending,
          manifestError: manifestQuery.error,
          onRefreshManifest: () => void manifestQuery.refetch(),
          onToggleSidebar: ui.onToggleSidebar,
          onNavigateRoute: navigation.navigateGuarded,
          onOpenRouteString: navigation.handleOpenRouteString,
          onInspect: actions.handleInspect,
          onInspectLogEntry: actions.handleInspectLogEntry,
          onDismissSplash: dismissSplash,
        })}
      </StudioShell>
      <WorkbenchOverlays
        isCommandPaletteOpen={ui.isCommandPaletteOpen}
        onCommandPaletteChange={ui.setCommandPaletteOpen}
        paletteActions={actions.paletteActions}
        isInspectorOpen={ui.isInspectorOpen}
        inspectorRecord={ui.inspectorRecord}
        onCloseInspector={ui.closeInspector}
        isLoginRequired={isLoginRequired}
        isLoginPending={loginMutation.isPending}
        loginError={loginMutation.error}
        onLoginSubmit={(payload) => loginMutation.mutate(payload)}
        isDraftConfirmOpen={navigation.pendingTransition !== null && ui.hasUnsavedDraft}
        unsavedDraftLabel={ui.unsavedDraftLabel}
        unsavedDrafts={ui.unsavedDrafts}
        onCancelDraftLeave={navigation.clearPendingTransition}
        onConfirmDraftLeave={navigation.confirmPendingTransition}
      />
    </>
  )
}

/**
 * Root React 19 SPA entry component hosting TanStack Query with global 401 session recovery,
 * History API routing, Agent-first Splash onboarding gate, StudioShell, and CommandPalette.
 *
 * @param props - Optional RPC client, QueryClient, and WS overrides.
 * @returns Root control plane SPA tree.
 */
export function App(props: AppProps = {}): JSX.Element {
  const [internalQueryClient] = useState(createDefaultQueryClient)
  const queryClient = props.queryClient ?? internalQueryClient
  const rpcClient = props.rpcClient ?? defaultRpcClient

  return (
    <MotionConfig reducedMotion="user">
      <QueryClientProvider client={queryClient}>
        <Tooltip.Provider delayDuration={STUDIO_TOOLTIP_DELAY_MS}>
          <StudioWorkbench
            rpcClient={rpcClient}
            queryClient={queryClient}
            isExternalQueryClient={props.queryClient !== undefined}
            wsOptions={props.wsOptions}
            onApplyBuildUpdate={props.onApplyBuildUpdate ?? navigateToFreshBundle}
            shouldAutoConnectWs={props.shouldAutoConnectWs ?? true}
          />
          <StudioToaster />
        </Tooltip.Provider>
      </QueryClientProvider>
    </MotionConfig>
  )
}
