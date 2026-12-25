import type {
  AgentOnboardingStatusOutput,
  AuthLoginRequest,
  AuthStatusResponse,
  ControlPlaneInstalledPluginSummary,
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
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette.tsx'
import { McpAppWorkspace } from './components/McpAppWorkspace.tsx'
import { PluginCustomNavPageHost } from './components/PluginUiHost.tsx'
import {
  BUILTIN_PAGE_TO_ROUTE,
  STUDIO_TOOLTIP_DELAY_MS,
  StudioPage,
  StudioShell,
} from './components/StudioShell.tsx'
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
const JSON_INDENT_SPACES = 2
const DEFAULT_INSPECTOR_TITLE = '详情栏'
const OBSERVER_ROLE = 'observer'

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
  onboardingData: AgentOnboardingStatusOutput | undefined,
  llmModelsData: LlmListModelsOutput | undefined,
): boolean {
  if (typeof onboardingData?.needsSetup === 'boolean') {
    return onboardingData.needsSetup
  }
  return (
    Array.isArray(llmModelsData?.items) &&
    llmModelsData.items.length === 0 &&
    typeof llmModelsData.defaultModel === 'string'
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

function renderInspectorDetails(record: StudioInspectorRecord | null): JSX.Element | undefined {
  if (!record) return undefined
  return (
    <div className="space-y-2">
      {record.subtitle && (
        <div className="text-[11px] studio-mono text-[var(--studio-ink-muted)]">
          {record.subtitle}
        </div>
      )}
      <pre className="p-2.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] studio-mono text-[11px] overflow-x-auto overflow-y-hidden whitespace-pre-wrap">
        {JSON.stringify(record.fields, null, JSON_INDENT_SPACES)}
      </pre>
    </div>
  )
}

function isCacheUnauthorizedErrorEvent(event: {
  readonly type: string
  readonly action?: { readonly type: string; readonly error?: unknown }
}): boolean {
  return (
    event.type === 'updated' &&
    event.action?.type === 'error' &&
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
    document.documentElement.setAttribute('data-theme', theme)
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
  readonly toggleInspector: () => void
}): readonly CommandPaletteAction[] {
  const pluginActions: CommandPaletteAction[] = params.configuredPlugins.map((plugin) => ({
    id: `plugin-${plugin.packageName}`,
    label: plugin.manifest.displayName || plugin.packageName,
    section: '已装载插件',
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
      section: '导航',
      onSelect: () => params.navigate({ kind: StudioRouteKind.CHAT }),
    },
    {
      id: 'nav-setup',
      label: '大模型快速连接向导',
      section: '导航',
      keywords: ['setup', 'llm', 'onboarding', 'splash'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SPLASH }),
    },
    {
      id: 'nav-plugins',
      label: '插件中心与市场',
      section: '导航',
      keywords: ['plugins', 'market', 'install'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.PLUGINS }),
    },
    ...pluginActions,
    {
      id: 'nav-system-status',
      label: '系统状态与诊断',
      section: '系统运维',
      keywords: ['dashboard', 'health', 'diagnostics'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_STATUS }),
    },
    {
      id: 'nav-system-logs',
      label: '实时日志流',
      section: '系统运维',
      keywords: ['logs', 'tail'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_LOGS }),
    },
    {
      id: 'nav-system-config',
      label: '源码与历史',
      section: '系统运维',
      keywords: ['config', 'jsonc', 'history'],
      onSelect: () => params.navigate({ kind: StudioRouteKind.SYSTEM_CONFIG }),
    },
    {
      id: 'ui-sidebar',
      label: params.isSidebarCollapsed ? '展开侧边栏' : '收起侧边栏',
      section: '界面',
      shortcut: '⌘B',
      onSelect: params.toggleSidebar,
    },
    {
      id: 'ui-theme',
      label: '切换浅色 / 深色主题',
      section: '界面',
      onSelect: params.toggleTheme,
    },
    {
      id: 'ui-inspector',
      label: '开关右侧详情抽屉',
      section: '界面',
      onSelect: params.toggleInspector,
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
      return <LogsPage rpcClient={rpcClient} />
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
      onToggleInspector: state.toggleInspector,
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
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [hasUnsavedDraft])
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
      const [pathnamePart, queryPart = ''] = routePath.split('?')
      const cleanedPath = pathnamePart?.split('#')[0] ?? '/'
      const cleanedSearch = queryPart.split('#')[0] ?? ''
      const parsed = parseStudioLocation(
        cleanedPath,
        cleanedSearch.length > 0 ? `?${cleanedSearch}` : '',
      )
      navigateGuarded(parsed)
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
  const dismissSplash = useCallback(() => setIsSplashDismissed(true), [])

  useSyncRouteAndSidebar(route, ui.isSidebarCollapsed, ui.setActivePage, ui.setSidebarCollapsed)
  useBeforeUnloadGuard(ui.hasUnsavedDraft)

  const { authQuery, manifestQuery, catalogQuery, onboardingQuery, llmModelsQuery, loginMutation } =
    useWorkbenchLifecycle({
      rpcClient: props.rpcClient,
      queryClient: props.queryClient,
      isExternalQueryClient: props.isExternalQueryClient,
      shouldAutoConnectWs: props.shouldAutoConnectWs,
      shouldSubscribeTurnDelta: route.kind === StudioRouteKind.CHAT,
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

  const handleInspect = useCallback(
    (title: string, payload: unknown) => {
      const fields =
        payload !== null && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Readonly<Record<string, unknown>>)
          : { value: payload }
      ui.openInspector({ title, fields })
    },
    [ui.openInspector],
  )

  const configuredPlugins = useMemo(
    () =>
      (catalogQuery.data?.items ?? []).filter(
        (plugin) => plugin.entries.length > 0 || plugin.isProtected,
      ),
    [catalogQuery.data?.items],
  )
  const hasMemory = manifestQuery.data?.capabilities?.hasMemory ?? true

  const handleToggleTheme = useCallback(
    () => runThemeViewTransition(ui.onToggleTheme),
    [ui.onToggleTheme],
  )

  const paletteActions = useMemo(
    () =>
      buildPaletteActions({
        navigate: navigation.navigateGuarded,
        configuredPlugins,
        isSidebarCollapsed: ui.isSidebarCollapsed,
        toggleSidebar: ui.onToggleSidebar,
        toggleTheme: handleToggleTheme,
        toggleInspector: ui.onToggleInspector,
      }),
    [
      configuredPlugins,
      handleToggleTheme,
      navigation.navigateGuarded,
      ui.isSidebarCollapsed,
      ui.onToggleInspector,
      ui.onToggleSidebar,
    ],
  )

  return (
    <>
      <StudioShell
        activePage={mapRouteToStudioPage(effectiveRoute)}
        activeRoute={effectiveRoute}
        activeCustomNavPageId={
          effectiveRoute.kind === StudioRouteKind.CUSTOM_NAV ? effectiveRoute.navPageId : null
        }
        onSelectPage={navigation.handleSelectPageGuarded}
        onNavigateRoute={navigation.navigateGuarded}
        onSelectCustomNavPage={navigation.handleSelectCustomNavPageGuarded}
        configuredPlugins={configuredPlugins}
        manifestMcpApps={manifestQuery.data?.mcpApps}
        theme={ui.theme}
        onToggleTheme={handleToggleTheme}
        isSidebarCollapsed={ui.isSidebarCollapsed}
        onToggleSidebar={ui.onToggleSidebar}
        wsStatusBadge={<WsStatusBadge />}
        pendingApprovalBadge={
          <PendingApprovalBadge
            onOpenApprovals={() => navigation.navigateGuarded({ kind: StudioRouteKind.CHAT })}
          />
        }
        topBanners={<StudioStatusBanners onApplyBuildUpdate={props.onApplyBuildUpdate} />}
        onOpenCommandPalette={() => ui.setCommandPaletteOpen(true)}
        isInspectorOpen={ui.isInspectorOpen}
        inspectorTitle={ui.inspectorRecord?.title ?? DEFAULT_INSPECTOR_TITLE}
        inspectorContent={renderInspectorDetails(ui.inspectorRecord)}
        onToggleInspector={ui.onToggleInspector}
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
          onInspect: handleInspect,
          onDismissSplash: dismissSplash,
        })}
      </StudioShell>
      <WorkbenchOverlays
        isCommandPaletteOpen={ui.isCommandPaletteOpen}
        onCommandPaletteChange={ui.setCommandPaletteOpen}
        paletteActions={paletteActions}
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
