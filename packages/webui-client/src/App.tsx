import type { AuthLoginRequest, AuthStatusResponse, RpcManifest } from '@elysia-ai/webui/contracts'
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
  type ControlPlaneRpcClient,
  createUnauthenticatedStatus,
  defaultRpcClient,
  isUnauthorizedError,
  STUDIO_QUERY_KEYS,
} from './lib/rpc-client.ts'
import { type StudioInspectorRecord, useStudioStore } from './lib/store.ts'
import {
  AGENT_TURN_DELTA_TOPIC,
  type ControlPlaneWsManager,
  type ControlPlaneWsOptions,
  createControlPlaneWsClient,
} from './lib/ws-client.ts'
import { ChannelsPage } from './pages/ChannelsPage.tsx'
import { ChatPage } from './pages/ChatPage.tsx'
import { ConfigPage } from './pages/ConfigPage.tsx'
import { DashboardPage } from './pages/DashboardPage.tsx'
import { FiltersPage } from './pages/FiltersPage.tsx'
import { LogsPage } from './pages/LogsPage.tsx'
import { MemoryPage } from './pages/MemoryPage.tsx'
import { PermissionsPage } from './pages/PermissionsPage.tsx'
import { PluginsPage } from './pages/PluginsPage.tsx'

const QUERY_STALE_TIME_MS = 10_000
const DEFAULT_QUERY_RETRY_COUNT = 1
const TOOLTIP_DELAY_MS = 300
const JSON_INDENT_SPACES = 2
const DEFAULT_INSPECTOR_TITLE = '详情 Inspector'

const ROUTE_TO_STUDIO_PAGE: Readonly<Record<string, StudioPage>> = {
  '/': StudioPage.DASHBOARD,
  '/dashboard': StudioPage.DASHBOARD,
  '/plugins': StudioPage.PLUGINS,
  '/market': StudioPage.PLUGINS,
  '/config': StudioPage.CONFIG,
  '/filters': StudioPage.FILTERS,
  '/permissions': StudioPage.PERMISSIONS,
  '/channels': StudioPage.CHANNELS,
  '/memory': StudioPage.MEMORY,
  '/memories': StudioPage.MEMORY,
  '/logs': StudioPage.LOGS,
  '/chat': StudioPage.CHAT,
  '/extensions': StudioPage.EXTENSIONS,
  '/studio': StudioPage.EXTENSIONS,
}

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

interface ActiveWorkspaceParams {
  readonly activePage: StudioPage
  readonly activeCustomNavPageId: string | null
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly manifest?: RpcManifest
  readonly isLoadingManifest: boolean
  readonly manifestError: unknown
  readonly onRefreshManifest: () => void
  readonly onOpenRoute: (routePath: string) => void
}

function renderActiveWorkspace(params: ActiveWorkspaceParams): JSX.Element {
  const { activePage, rpcClient, isReadOnly } = params
  if (activePage === StudioPage.PLUGINS) {
    return (
      <PluginsPage
        rpcClient={rpcClient}
        isReadOnly={isReadOnly}
        mcpApps={params.manifest?.mcpApps}
      />
    )
  }
  if (activePage === StudioPage.CUSTOM_NAV && params.activeCustomNavPageId !== null) {
    const navPage = params.manifest?.navPages?.find(
      (item) => item.id === params.activeCustomNavPageId,
    )
    if (navPage !== undefined) {
      const matchingMcpApp = params.manifest?.mcpApps.find(
        (app) => app.entryUrl === navPage.entryUrl || app.pluginId === navPage.pluginId,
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
  }
  if (activePage === StudioPage.CONFIG) {
    return <ConfigPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.FILTERS) {
    return <FiltersPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.PERMISSIONS) {
    return <PermissionsPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.CHANNELS) {
    return <ChannelsPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.MEMORY) {
    return <MemoryPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.LOGS) return <LogsPage rpcClient={rpcClient} />
  if (activePage === StudioPage.CHAT) {
    return <ChatPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.EXTENSIONS) {
    return (
      <McpAppWorkspace
        rpcClient={rpcClient}
        manifest={params.manifest}
        isLoadingManifest={params.isLoadingManifest}
        manifestError={params.manifestError}
        onRefreshManifest={params.onRefreshManifest}
        onOpenRoute={params.onOpenRoute}
      />
    )
  }
  return <DashboardPage rpcClient={rpcClient} />
}

function useExternalQueryClient401Recovery(
  queryClient: QueryClient,
  isExternalClient: boolean,
): void {
  useEffect(() => {
    if (!isExternalClient) return
    const unsubscribeQuery = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') {
        if (isUnauthorizedError(event.action.error)) {
          recoverFromUnauthorizedSession(queryClient, !isAuthStatusQueryKey(event.query.queryKey))
        }
      }
    })
    const unsubscribeMutation = queryClient.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') {
        if (isUnauthorizedError(event.action.error)) {
          recoverFromUnauthorizedSession(queryClient, true)
        }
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
  readonly activePage: StudioPage
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
}) {
  const {
    rpcClient,
    queryClient,
    isExternalQueryClient,
    shouldAutoConnectWs,
    activePage,
    wsOptions,
  } = params
  const theme = useStudioStore((state) => state.theme)
  const wsClientRef = useRef<ControlPlaneWsManager | null>(null)
  const shouldSubscribeTurnDelta = activePage === StudioPage.CHAT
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

  useEffect(() => {
    if (!shouldAutoConnectWs || !isAuthenticated) return
    const customOnUnauthorized = wsOptions?.onUnauthorized
    const wsClient = createControlPlaneWsClient({
      ...wsOptions,
      volatileTopics: mergeVolatileTopics(
        wsOptions?.volatileTopics,
        useStudioStore.getState().activePage === StudioPage.CHAT,
      ),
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
  return { authQuery, manifestQuery, loginMutation }
}

function buildPaletteActions(
  setActivePage: (page: StudioPage) => void,
  toggleTheme: () => void,
  toggleInspector: () => void,
  hasMemory: boolean,
): readonly CommandPaletteAction[] {
  return [
    {
      id: 'nav-dashboard',
      label: '仪表盘与诊断台',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.DASHBOARD),
    },
    {
      id: 'nav-plugins',
      label: '插件中心与市场（可视化配置 / 安装卸载）',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.PLUGINS),
    },
    {
      id: 'nav-config',
      label: '原始 JSONC 源码与历史回滚',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.CONFIG),
    },
    {
      id: 'nav-filters',
      label: '可视化过滤器规则编辑器',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.FILTERS),
    },
    {
      id: 'nav-permissions',
      label: '权限等级与能力策略矩阵',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.PERMISSIONS),
    },
    {
      id: 'nav-channels',
      label: '在线 Bot 与频道路由诊断',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.CHANNELS),
    },
    ...(hasMemory
      ? [
          {
            id: 'nav-memory',
            label: '四维长期记忆浏览器',
            section: '导航',
            onSelect: () => setActivePage(StudioPage.MEMORY),
          },
        ]
      : []),
    {
      id: 'nav-logs',
      label: '实时虚拟滚动日志台',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.LOGS),
    },
    {
      id: 'nav-chat',
      label: 'Agent 观测与跨端审批中心',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.CHAT),
    },
    {
      id: 'nav-extensions',
      label: '扩展工作区 / MCP Apps Studio',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.EXTENSIONS),
    },
    { id: 'ui-theme', label: '切换浅色 / 深色主题', section: '界面', onSelect: toggleTheme },
    {
      id: 'ui-inspector',
      label: '开关右侧 Inspector 详情抽屉',
      section: '界面',
      onSelect: toggleInspector,
    },
  ]
}

function useShellUiSlice() {
  return useStudioStore(
    useShallow((state) => ({
      activePage: state.activePage,
      activeCustomNavPageId: state.activeCustomNavPageId,
      onSelectPage: state.setActivePage,
      onOpenCustomNavPage: state.openCustomNavPage,
      theme: state.theme,
      onToggleTheme: state.toggleTheme,
      isSidebarCollapsed: state.isSidebarCollapsed,
      onToggleSidebar: state.toggleSidebar,
      isCommandPaletteOpen: state.isCommandPaletteOpen,
      setCommandPaletteOpen: state.setCommandPaletteOpen,
      isInspectorOpen: state.isInspectorOpen,
      inspectorRecord: state.inspectorRecord,
      onToggleInspector: state.toggleInspector,
      hasUnsavedDraft: state.hasUnsavedDraft,
      unsavedDraftLabel: state.unsavedDraftLabel,
      setUnsavedDraft: state.setUnsavedDraft,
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

function StudioWorkbench(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly queryClient: QueryClient
  readonly isExternalQueryClient: boolean
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
  readonly onApplyBuildUpdate: () => void
  readonly shouldAutoConnectWs: boolean
}): JSX.Element {
  const ui = useShellUiSlice()
  const [pendingNextPage, setPendingNextPage] = useState<StudioPage | null>(null)
  useEffect(() => {
    if (!ui.hasUnsavedDraft || typeof window === 'undefined') return
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [ui.hasUnsavedDraft])

  const handleSelectPageGuarded = useCallback(
    (nextPage: StudioPage) => {
      if (nextPage === ui.activePage) return
      if (ui.hasUnsavedDraft) {
        setPendingNextPage(nextPage)
        return
      }
      ui.onSelectPage(nextPage)
    },
    [ui.activePage, ui.hasUnsavedDraft, ui.onSelectPage],
  )

  const handleSelectCustomNavPageGuarded = useCallback(
    (pageId: string) => {
      if (ui.activePage === StudioPage.CUSTOM_NAV && ui.activeCustomNavPageId === pageId) return
      ui.onOpenCustomNavPage(pageId)
    },
    [ui.activeCustomNavPageId, ui.activePage, ui.onOpenCustomNavPage],
  )

  const { authQuery, manifestQuery, loginMutation } = useWorkbenchLifecycle({
    rpcClient: props.rpcClient,
    queryClient: props.queryClient,
    isExternalQueryClient: props.isExternalQueryClient,
    shouldAutoConnectWs: props.shouldAutoConnectWs,
    activePage: ui.activePage,
    wsOptions: props.wsOptions,
  })
  const hasMemory = manifestQuery.data?.capabilities?.hasMemory ?? true
  const paletteActions = useMemo(
    () =>
      buildPaletteActions(
        handleSelectPageGuarded,
        ui.onToggleTheme,
        ui.onToggleInspector,
        hasMemory,
      ),
    [handleSelectPageGuarded, hasMemory, ui.onToggleInspector, ui.onToggleTheme],
  )
  const handleOpenRoute = useCallback(
    (routePath: string) => {
      const normalized = routePath.split('?')[0]?.split('#')[0] ?? '/'
      const targetPage = ROUTE_TO_STUDIO_PAGE[normalized]
      if (targetPage !== undefined) handleSelectPageGuarded(targetPage)
    },
    [handleSelectPageGuarded],
  )
  const isReadOnly = authQuery.data?.principal?.role === 'observer'
  const isLoginRequired = authQuery.data !== undefined && !authQuery.data.isAuthenticated

  return (
    <>
      <StudioShell
        activePage={ui.activePage}
        activeCustomNavPageId={ui.activeCustomNavPageId}
        onSelectPage={handleSelectPageGuarded}
        onSelectCustomNavPage={handleSelectCustomNavPageGuarded}
        theme={ui.theme}
        onToggleTheme={ui.onToggleTheme}
        isSidebarCollapsed={ui.isSidebarCollapsed}
        onToggleSidebar={ui.onToggleSidebar}
        wsStatusBadge={<WsStatusBadge />}
        pendingApprovalBadge={
          <PendingApprovalBadge onOpenApprovals={() => handleSelectPageGuarded(StudioPage.CHAT)} />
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
        {renderActiveWorkspace({
          activePage: ui.activePage,
          activeCustomNavPageId: ui.activeCustomNavPageId,
          theme: ui.theme,
          rpcClient: props.rpcClient,
          isReadOnly,
          manifest: manifestQuery.data,
          isLoadingManifest: manifestQuery.isPending,
          manifestError: manifestQuery.error,
          onRefreshManifest: () => void manifestQuery.refetch(),
          onOpenRoute: handleOpenRoute,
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
        isOpen={pendingNextPage !== null}
        title="存在未保存草稿，确认离开？"
        description={`「${ui.unsavedDraftLabel ?? '当前表单'}」仍有未保存的修改。切换页面将丢弃本次未提交草稿，确认继续吗？`}
        confirmLabel="丢弃草稿并切换"
        tone="danger"
        onCancel={() => setPendingNextPage(null)}
        onConfirm={() => {
          const next = pendingNextPage
          setPendingNextPage(null)
          ui.setUnsavedDraft(false)
          if (next !== null) ui.onSelectPage(next)
        }}
      />
    </>
  )
}

/**
 * Root React 19 SPA entry component hosting TanStack Query with global 401 session recovery,
 * Radix Tooltip, isolated WS status leaves, StudioShell, CommandPalette, and all Studio pages.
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
