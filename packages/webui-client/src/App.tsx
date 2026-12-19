import type {
  AgentOnboardingStatusOutput,
  AuthLoginRequest,
  AuthStatusResponse,
  ControlPlaneInstalledPluginSummary,
  LlmListModelsOutput,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import * as Dialog from '@radix-ui/react-dialog'
import * as Tooltip from '@radix-ui/react-tooltip'
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
} from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette.tsx'
import { ConfirmDialog } from './components/ConfirmDialog.tsx'
import { McpAppWorkspace } from './components/McpAppWorkspace.tsx'
import { PluginCustomNavPageHost } from './components/PluginUiHost.tsx'
import { StudioPage, StudioShell } from './components/StudioShell.tsx'
import {
  PendingApprovalBadge,
  StudioStatusBanners,
  WsStatusBadge,
} from './components/WsStatusBadge.tsx'
import {
  isPluginIdMatchingPackage,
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
  resolveRuntimeBasePath,
  STUDIO_QUERY_KEYS,
} from './lib/rpc-client.ts'
import {
  hasStoredSidebarPreference,
  type StudioInspectorRecord,
  useStudioStore,
} from './lib/store.ts'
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
const TOOLTIP_DELAY_MS = 300
const JSON_INDENT_SPACES = 2
const DEFAULT_INSPECTOR_TITLE = '详情 Inspector'
const DEFAULT_UNSAVED_DRAFT_LABEL = '当前表单'

const PLUGIN_PACKAGE_RUNTIME = '@elysia-ai/plugin-runtime'
const PLUGIN_PACKAGE_MEMORY = '@elysia-ai/plugin-memory'
const TAB_FILTERS = 'filters'
const TAB_PERMISSIONS = 'permissions'
const TAB_CHANNELS = 'channels'
const TAB_MEMORY = 'memory'
const HUB_TAB_LLM = 'llm'

const SIDEBAR_AUTO_EXPAND_ROUTE_KINDS: ReadonlySet<StudioRouteKind> = new Set([
  StudioRouteKind.PLUGINS,
  StudioRouteKind.PLUGIN_DETAIL,
  StudioRouteKind.SYSTEM_STATUS,
  StudioRouteKind.SYSTEM_LOGS,
  StudioRouteKind.SYSTEM_CONFIG,
  StudioRouteKind.SYSTEM_SANDBOX,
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
    queryKey[0] === STUDIO_QUERY_KEYS.authStatus[0] &&
    queryKey[1] === STUDIO_QUERY_KEYS.authStatus[1] &&
    queryKey[2] === STUDIO_QUERY_KEYS.authStatus[2]
  )
}

function normalizeBasePath(rawBase: string): string {
  if (rawBase.length === 0 || rawBase === '/') return ''
  return rawBase.endsWith('/') ? rawBase.slice(0, -1) : rawBase
}

function isRootLandingPath(): boolean {
  if (typeof window === 'undefined') return true
  const normalizedBase = normalizeBasePath(resolveRuntimeBasePath())
  let pathname = window.location.pathname || '/'
  if (normalizedBase.length > 0 && pathname.startsWith(normalizedBase)) {
    pathname = pathname.slice(normalizedBase.length) || '/'
  }
  return pathname === '/' || pathname === ''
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

function mapStudioPageToRoute(page: StudioPage): StudioRoute {
  switch (page) {
    case StudioPage.DASHBOARD:
      return { kind: StudioRouteKind.SYSTEM_STATUS }
    case StudioPage.PLUGINS:
      return { kind: StudioRouteKind.PLUGINS }
    case StudioPage.CONFIG:
      return { kind: StudioRouteKind.SYSTEM_CONFIG }
    case StudioPage.FILTERS:
      return {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: PLUGIN_PACKAGE_RUNTIME,
        tab: TAB_FILTERS,
      }
    case StudioPage.PERMISSIONS:
      return {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: PLUGIN_PACKAGE_RUNTIME,
        tab: TAB_PERMISSIONS,
      }
    case StudioPage.CHANNELS:
      return {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: PLUGIN_PACKAGE_RUNTIME,
        tab: TAB_CHANNELS,
      }
    case StudioPage.MEMORY:
      return {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: PLUGIN_PACKAGE_MEMORY,
        tab: TAB_MEMORY,
      }
    case StudioPage.LOGS:
      return { kind: StudioRouteKind.SYSTEM_LOGS }
    case StudioPage.EXTENSIONS:
      return { kind: StudioRouteKind.SYSTEM_SANDBOX }
    case StudioPage.CHAT:
    case StudioPage.CUSTOM_NAV:
      return { kind: StudioRouteKind.CHAT }
  }
}

function recoverFromUnauthorizedSession(
  queryClient: QueryClient,
  shouldInvalidateAuthQuery: boolean = true,
): void {
  const previous = queryClient.getQueryData<AuthStatusResponse>(STUDIO_QUERY_KEYS.authStatus)
  const wasAuthenticated = previous?.isAuthenticated !== false
  queryClient.setQueryData<AuthStatusResponse>(
    STUDIO_QUERY_KEYS.authStatus,
    createUnauthenticatedStatus(previous),
  )
  if (shouldInvalidateAuthQuery && wasAuthenticated) {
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
  readonly username: string
  readonly password: string
  readonly onChangeToken: (value: string) => void
  readonly onChangeUsername: (value: string) => void
  readonly onChangePassword: (value: string) => void
}): JSX.Element {
  return (
    <div className="space-y-2.5 text-xs">
      <label className="block space-y-1">
        <span className="text-[var(--studio-ink-secondary)]">引导令牌 / API Token</span>
        <input
          type="password"
          aria-label="引导令牌或 API Token"
          value={props.token}
          onChange={(event) => props.onChangeToken(event.target.value)}
          placeholder="粘贴 Token 直接登录"
          className="w-full px-2.5 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className="text-[var(--studio-ink-secondary)]">用户名（可选）</span>
          <input
            type="text"
            aria-label="管理员用户名"
            value={props.username}
            onChange={(event) => props.onChangeUsername(event.target.value)}
            className="w-full px-2.5 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
          />
        </label>
        <label className="space-y-1">
          <span className="text-[var(--studio-ink-secondary)]">密码（可选）</span>
          <input
            type="password"
            aria-label="管理员密码"
            value={props.password}
            onChange={(event) => props.onChangePassword(event.target.value)}
            className="w-full px-2.5 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
          />
        </label>
      </div>
    </div>
  )
}

function LoginModalHeader(): JSX.Element {
  return (
    <div className="space-y-1">
      <Dialog.Title className="text-sm font-semibold flex items-center gap-1.5">
        <KeyRound className="w-4 h-4 text-[var(--studio-accent)]" />
        登录 Elysia-AI 控制平面
      </Dialog.Title>
      <Dialog.Description className="text-xs text-[var(--studio-ink-muted)]">
        使用终端输出的引导令牌、API Token 或管理员账号密码认证（背景工作区状态保持不变）。
      </Dialog.Description>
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
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const submitLogin = (): void => {
    const payload = buildAuthLoginPayload(token, username, password)
    if (payload) props.onSubmit(payload)
  }

  return (
    <Dialog.Root open={props.isOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 p-5 rounded-md border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] space-y-4">
          <LoginModalHeader />
          <LoginFormFields
            token={token}
            username={username}
            password={password}
            onChangeToken={setToken}
            onChangeUsername={setUsername}
            onChangePassword={setPassword}
          />
          {props.errorMessage && (
            <div role="alert" className="text-xs text-[var(--studio-danger)]">
              {props.errorMessage}
            </div>
          )}
          <button
            type="button"
            disabled={props.isPending}
            onClick={submitLogin}
            className="w-full py-1.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {props.isPending ? '验证中…' : '登录控制台'}
          </button>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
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
      <pre className="p-2.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] studio-mono text-[11px] overflow-x-auto whitespace-pre-wrap">
        {JSON.stringify(record.fields, null, JSON_INDENT_SPACES)}
      </pre>
    </div>
  )
}

function useExternalQueryClient401Recovery(
  queryClient: QueryClient,
  isExternalClient: boolean,
): void {
  useEffect(() => {
    if (!isExternalClient) return
    const unsubscribeQuery = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type === 'updated' &&
        event.action.type === 'error' &&
        isUnauthorizedError(event.action.error)
      ) {
        recoverFromUnauthorizedSession(queryClient, !isAuthStatusQueryKey(event.query.queryKey))
      }
    })
    const unsubscribeMutation = queryClient.getMutationCache().subscribe((event) => {
      if (
        event.type === 'updated' &&
        event.action.type === 'error' &&
        isUnauthorizedError(event.action.error)
      ) {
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

  useEffect(() => {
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
  const pluginActions: CommandPaletteAction[] = params.configuredPlugins.map((item) => ({
    id: `plugin-${item.packageName}`,
    label: item.manifest.displayName || item.packageName,
    section: '已装载插件',
    keywords: [item.packageName, item.manifest.category, item.description],
    onSelect: () =>
      params.navigate({
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: item.packageName,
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
      label: '开关右侧 Inspector 详情抽屉',
      section: '界面',
      onSelect: params.toggleInspector,
    },
  ]
}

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
  readonly onNavigateRoute: (
    next: StudioRoute,
    options?: Omit<NavigateStudioRouteOptions, 'basePath'>,
  ) => void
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
      onOpenPluginsHub={() =>
        params.onNavigateRoute({ kind: StudioRouteKind.PLUGINS, hubTab: HUB_TAB_LLM })
      }
    />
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
      onSelectEntry={(entryId) =>
        params.onNavigateRoute(
          {
            kind: StudioRouteKind.PLUGIN_DETAIL,
            packageName: route.packageName,
            entryId,
            ...(route.tab !== undefined ? { tab: route.tab } : {}),
          },
          { shouldReplace: true },
        )
      }
      onSelectTab={(tab) =>
        params.onNavigateRoute(
          {
            kind: StudioRouteKind.PLUGIN_DETAIL,
            packageName: route.packageName,
            ...(route.entryId !== undefined ? { entryId: route.entryId } : {}),
            tab,
          },
          { shouldReplace: true },
        )
      }
      onNavigateToPluginsHub={() => params.onNavigateRoute({ kind: StudioRouteKind.PLUGINS })}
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
          onSkipToPluginsHub={() =>
            navigateFromSplash({ kind: StudioRouteKind.PLUGINS, hubTab: HUB_TAB_LLM })
          }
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
    case StudioRouteKind.CUSTOM_NAV: {
      const navPage = params.manifest?.navPages?.find((item) => item.id === route.navPageId)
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
            rpcClient={rpcClient}
            readOnly={isReadOnly}
            theme={params.theme}
            registeredMcpApp={matchingMcpApp}
          />
        </div>
      )
    }
    case StudioRouteKind.SYSTEM_STATUS:
      return <DashboardPage rpcClient={rpcClient} onNavigateRoute={params.onNavigateRoute} />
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
      setUnsavedDraft: state.setUnsavedDraft,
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
    </>
  )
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

  const navigateGuarded = useCallback(
    (nextRoute: StudioRoute, options?: Omit<NavigateStudioRouteOptions, 'basePath'>) => {
      if (!params.shouldShowFirstRunSplash && isSameStudioRoute(nextRoute, params.route)) return
      if (params.hasUnsavedDraft) {
        setPendingTransition({ route: nextRoute, options })
        return
      }
      if (nextRoute.kind !== StudioRouteKind.SPLASH) {
        params.onDismissSplash()
      }
      params.navigate(nextRoute, options)
    },
    [
      params.hasUnsavedDraft,
      params.navigate,
      params.onDismissSplash,
      params.route,
      params.shouldShowFirstRunSplash,
    ],
  )

  const handleSelectPageGuarded = useCallback(
    (nextPage: StudioPage) => navigateGuarded(mapStudioPageToRoute(nextPage)),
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
    if (next === null) return
    if (next.route.kind !== StudioRouteKind.SPLASH) {
      params.onDismissSplash()
    }
    params.navigate(next.route, next.options)
  }, [params.navigate, params.onClearUnsavedDraft, params.onDismissSplash, pendingTransition])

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

  useEffect(() => {
    ui.setActivePage(mapRouteToStudioPage(route))
    if (
      SIDEBAR_AUTO_EXPAND_ROUTE_KINDS.has(route.kind) &&
      !hasStoredSidebarPreference() &&
      ui.isSidebarCollapsed
    ) {
      ui.setSidebarCollapsed(false, false)
    }
  }, [route, ui.isSidebarCollapsed, ui.setActivePage, ui.setSidebarCollapsed])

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
  const isReadOnly = authQuery.data?.principal?.role === 'observer'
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
    onClearUnsavedDraft: () => ui.setUnsavedDraft(false),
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
        (item) => item.entries.length > 0 || item.isProtected,
      ),
    [catalogQuery.data?.items],
  )
  const hasMemory = manifestQuery.data?.capabilities?.hasMemory ?? true

  const paletteActions = useMemo(
    () =>
      buildPaletteActions({
        navigate: navigation.navigateGuarded,
        configuredPlugins,
        isSidebarCollapsed: ui.isSidebarCollapsed,
        toggleSidebar: ui.onToggleSidebar,
        toggleTheme: ui.onToggleTheme,
        toggleInspector: ui.onToggleInspector,
      }),
    [
      configuredPlugins,
      navigation.navigateGuarded,
      ui.isSidebarCollapsed,
      ui.onToggleInspector,
      ui.onToggleSidebar,
      ui.onToggleTheme,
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
        onToggleTheme={ui.onToggleTheme}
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
      />
      <ConfirmDialog
        isOpen={navigation.pendingTransition !== null}
        title="存在未保存草稿，确认离开？"
        description={`「${ui.unsavedDraftLabel ?? DEFAULT_UNSAVED_DRAFT_LABEL}」仍有未保存的修改。切换页面将丢弃本次未提交草稿，确认继续吗？`}
        confirmLabel="丢弃草稿并切换"
        tone="danger"
        onCancel={navigation.clearPendingTransition}
        onConfirm={navigation.confirmPendingTransition}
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
    <QueryClientProvider client={queryClient}>
      <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS}>
        <StudioWorkbench
          rpcClient={rpcClient}
          queryClient={queryClient}
          isExternalQueryClient={props.queryClient !== undefined}
          wsOptions={props.wsOptions}
          onApplyBuildUpdate={props.onApplyBuildUpdate ?? navigateToFreshBundle}
          shouldAutoConnectWs={props.shouldAutoConnectWs ?? true}
        />
      </Tooltip.Provider>
    </QueryClientProvider>
  )
}
