import type { AuthLoginRequest } from '@elysia-ai/webui/contracts'
import * as Dialog from '@radix-ui/react-dialog'
import * as Tooltip from '@radix-ui/react-tooltip'
import { QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { type JSX, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette.tsx'
import { StudioPage, StudioShell } from './components/StudioShell.tsx'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from './lib/rpc-client.ts'
import { type StudioInspectorRecord, useStudioStore } from './lib/store.ts'
import { type ControlPlaneWsOptions, createControlPlaneWsClient } from './lib/ws-client.ts'
import { ChatPage } from './pages/ChatPage.tsx'
import { ConfigPage } from './pages/ConfigPage.tsx'
import { DashboardPage } from './pages/DashboardPage.tsx'
import { FiltersPage } from './pages/FiltersPage.tsx'
import { LogsPage } from './pages/LogsPage.tsx'

const QUERY_STALE_TIME_MS = 10_000
const TOOLTIP_DELAY_MS = 300
const JSON_INDENT_SPACES = 2
const DEFAULT_INSPECTOR_TITLE = '详情 Inspector'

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

function createDefaultQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: QUERY_STALE_TIME_MS,
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  })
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

function renderActiveWorkspace(
  activePage: StudioPage,
  rpcClient: ControlPlaneRpcClient,
  isReadOnly: boolean,
): JSX.Element {
  if (activePage === StudioPage.CONFIG) {
    return <ConfigPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.FILTERS) {
    return <FiltersPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  if (activePage === StudioPage.LOGS) return <LogsPage rpcClient={rpcClient} />
  if (activePage === StudioPage.CHAT) {
    return <ChatPage rpcClient={rpcClient} isReadOnly={isReadOnly} />
  }
  return <DashboardPage rpcClient={rpcClient} />
}

function useWorkbenchLifecycle(
  rpcClient: ControlPlaneRpcClient,
  queryClient: QueryClient,
  shouldAutoConnectWs: boolean,
  wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>,
) {
  const theme = useStudioStore((state) => state.theme)
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  const authQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.authStatus,
    queryFn: ({ signal }) => rpcClient.getAuthStatus(signal),
    retry: false,
  })
  const isAuthenticated = authQuery.data?.isAuthenticated === true

  useEffect(() => {
    if (!shouldAutoConnectWs || !isAuthenticated) return
    const wsClient = createControlPlaneWsClient({ ...wsOptions, queryClient })
    wsClient.connect()
    return () => wsClient.disconnect()
  }, [isAuthenticated, queryClient, shouldAutoConnectWs, wsOptions])

  const loginMutation = useMutation({
    mutationFn: (payload: AuthLoginRequest) => rpcClient.login(payload),
    onSuccess: () => {
      void queryClient.invalidateQueries()
    },
  })
  return { authQuery, loginMutation }
}

function buildPaletteActions(
  setActivePage: (page: StudioPage) => void,
  toggleTheme: () => void,
  toggleInspector: () => void,
): readonly CommandPaletteAction[] {
  return [
    {
      id: 'nav-dashboard',
      label: '仪表盘与诊断台',
      section: '导航',
      onSelect: () => setActivePage(StudioPage.DASHBOARD),
    },
    {
      id: 'nav-config',
      label: '配置与插件管理台',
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
      onSelectPage: state.setActivePage,
      theme: state.theme,
      onToggleTheme: state.toggleTheme,
      isSidebarCollapsed: state.isSidebarCollapsed,
      onToggleSidebar: state.toggleSidebar,
      wsStatus: state.wsStatus,
      lastSeq: state.lastSeq,
      nextRetryMs: state.nextRetryMs,
      hasBuildUpdate: state.hasBuildUpdate,
      pendingApprovalCount: state.pendingApprovals.length,
      isCommandPaletteOpen: state.isCommandPaletteOpen,
      setCommandPaletteOpen: state.setCommandPaletteOpen,
      isInspectorOpen: state.isInspectorOpen,
      inspectorRecord: state.inspectorRecord,
      onToggleInspector: state.toggleInspector,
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
  readonly wsOptions?: Omit<ControlPlaneWsOptions, 'queryClient'>
  readonly onApplyBuildUpdate: () => void
  readonly shouldAutoConnectWs: boolean
}): JSX.Element {
  const ui = useShellUiSlice()
  const { authQuery, loginMutation } = useWorkbenchLifecycle(
    props.rpcClient,
    props.queryClient,
    props.shouldAutoConnectWs,
    props.wsOptions,
  )
  const paletteActions = useMemo(
    () => buildPaletteActions(ui.onSelectPage, ui.onToggleTheme, ui.onToggleInspector),
    [ui.onSelectPage, ui.onToggleInspector, ui.onToggleTheme],
  )
  const isReadOnly = authQuery.data?.principal?.role === 'observer'
  const isLoginRequired = authQuery.data !== undefined && !authQuery.data.isAuthenticated

  return (
    <>
      <StudioShell
        {...ui}
        onApplyBuildUpdate={props.onApplyBuildUpdate}
        onOpenCommandPalette={() => ui.setCommandPaletteOpen(true)}
        inspectorTitle={ui.inspectorRecord?.title ?? DEFAULT_INSPECTOR_TITLE}
        inspectorContent={renderInspectorDetails(ui.inspectorRecord)}
      >
        {renderActiveWorkspace(ui.activePage, props.rpcClient, isReadOnly)}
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
    </>
  )
}

/**
 * Root React 19 SPA entry component hosting TanStack Query, Radix Tooltip,
 * StudioShell, CommandPalette, and all 5 control plane MVP pages.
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
          wsOptions={props.wsOptions}
          onApplyBuildUpdate={props.onApplyBuildUpdate ?? navigateToFreshBundle}
          shouldAutoConnectWs={props.shouldAutoConnectWs ?? true}
        />
      </Tooltip.Provider>
    </QueryClientProvider>
  )
}
