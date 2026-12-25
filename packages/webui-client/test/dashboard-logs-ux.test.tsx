// @vitest-environment jsdom
import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneEntryRecord,
  ControlPlaneHealthSnapshot,
  ControlPlaneLogEntry,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import { type StudioRoute, StudioRouteKind } from '../src/lib/router.ts'
import {
  type ControlPlaneRpcClient,
  createRpcClient,
  RpcClientError,
} from '../src/lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../src/lib/scope-id.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { DashboardPage } from '../src/pages/DashboardPage.tsx'
import { LogsPage } from '../src/pages/LogsPage.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const LOG_STEP_MS = 1_000
const DEGRADED_UPTIME_MS = 125_000
const HEALTHY_UPTIME_MS = 1_000
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const SYSTEM_STATUS_PATH = '/system/status'

const TEST_OWNER_PRINCIPAL = {
  id: 'u-1',
  username: 'owner',
  role: 'owner',
  authMode: 'cookie',
} as const

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderWithQueryClient(element: JSX.Element): void {
  render(<QueryClientProvider client={createTestQueryClient()}>{element}</QueryClientProvider>)
}

function createStubRpc(
  handler: <TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
  ) => Promise<BuiltinRpcContractMap[TKey]['output']>,
): ControlPlaneRpcClient {
  return {
    call: (rpcKey, input) => handler(rpcKey, input),
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: TEST_OWNER_PRINCIPAL,
    }),
    login: async () => ({ principal: TEST_OWNER_PRINCIPAL }),
    logout: async () => undefined,
    getManifest: async () => ({
      apiVersion: 1,
      serverEpoch: 'epoch-1',
      clientBuildHash: 'hash-1',
      principalRole: 'owner',
      methods: [],
      slots: [],
      mcpApps: [],
    }),
  }
}

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  localStorage.clear()
  useStudioStore.setState({
    activePage: StudioPage.DASHBOARD,
    liveLogs: [],
    liveBots: {},
    pendingApprovals: [],
    volatileLevels: {},
    isInspectorOpen: false,
    inspectorRecord: null,
    hasUnsavedDraft: false,
    unsavedDraftLabel: null,
  })
})

describe('DashboardPage & LogsPage unit coverage (W2-N6)', () => {
  it('renders health metrics, DB offline repair banner, plugin diagnostics, and opens Inspector on click', async () => {
    const health: ControlPlaneHealthSnapshot = {
      status: 'degraded',
      serverEpoch: 'ep-1',
      uptimeMs: DEGRADED_UPTIME_MS,
      services: { config: 'active', loader: 'active', db: 'unavailable' },
      fibers: { active: 2, pending: 1, failed: 1 },
    }
    const entries: readonly ControlPlaneEntryRecord[] = [
      {
        id: 'adapter-onebot',
        plugin: '@elysia-ai/adapter-onebot',
        enabled: true,
        required: false,
        whenMatched: true,
        status: 'failed',
        epoch: 1,
        reloadCount: 2,
        diagnostic: {
          code: 'ECONNREFUSED',
          message: 'Connection refused',
          missingServices: ['protocol'],
          occurredAt: FIXED_TIMESTAMP_MS,
        },
        updatedAt: FIXED_TIMESTAMP_MS,
      },
    ]

    useStudioStore.setState({
      liveBots: {
        'onebot:b1': { platform: 'onebot', botId: 'b1', status: 'online' },
      },
    })

    const rpcClient = createStubRpc(async (rpcKey) => {
      if (rpcKey === 'system/health') {
        return health as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'diagnostics/plugins') {
        return {
          items: entries,
          nextCursor: null,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    const navigatedRoutes: StudioRoute[] = []
    renderWithQueryClient(
      <DashboardPage
        rpcClient={rpcClient}
        onNavigateRoute={(route) => navigatedRoutes.push(route)}
      />,
    )

    expect(await screen.findByTestId('db-degraded-banner')).toBeTruthy()
    expect(screen.getByText('2 活跃 / 1 等待 / 1 故障')).toBeTruthy()
    expect(screen.getByText('等待缺失服务: protocol')).toBeTruthy()

    fireEvent.click(screen.getByText('adapter-onebot'))
    expect(useStudioStore.getState().isInspectorOpen).toBe(true)
    expect(useStudioStore.getState().inspectorRecord?.title).toBe('Fiber · adapter-onebot')

    fireEvent.click(screen.getByText('前往修复配置'))
    expect(navigatedRoutes).toEqual([
      {
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: '@elysia-ai/plugin-database',
      },
    ])
  })

  it('hydrates historical ring-buffer logs, merges live WS logs, filters by level/keyword, and clears stream', async () => {
    const initialLogs: readonly ControlPlaneLogEntry[] = [
      {
        seq: 1,
        timestamp: FIXED_TIMESTAMP_MS,
        level: 'info',
        scope: 'kernel',
        message: 'Kernel boot complete',
        traceId: 'trace-aaa',
      },
      {
        seq: 2,
        timestamp: FIXED_TIMESTAMP_MS + LOG_STEP_MS,
        level: 'error',
        scope: 'adapter-lark',
        plugin: 'lark-bot',
        message: 'Webhook timeout reached',
        traceId: 'trace-bbb',
      },
    ]

    useStudioStore.setState({
      liveLogs: [
        {
          seq: 3,
          timestamp: FIXED_TIMESTAMP_MS + LOG_STEP_MS * 2,
          level: 'warn',
          scope: 'runtime',
          message: 'Echo window triggered',
          traceId: 'trace-ccc',
        },
      ],
    })

    const rpcClient = createStubRpc(async (rpcKey) => {
      if (rpcKey === 'diagnostics/logs') {
        return {
          items: initialLogs,
          latestSeq: 2,
          expired: false,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)

    await waitFor(() => expect(screen.getByText('3 条')).toBeTruthy())

    const levelFilterSelect = screen.getByLabelText('日志级别过滤')
    selectStudioOption(levelFilterSelect, 'error')
    expect(screen.getByText('1 条')).toBeTruthy()

    selectStudioOption(levelFilterSelect, 'all')
    fireEvent.change(screen.getByLabelText('筛选日志关键字或 traceId'), {
      target: { value: 'trace-ccc' },
    })
    expect(screen.getByText('1 条')).toBeTruthy()

    const autoFollowCheckbox = screen.getByLabelText('自动追尾') as HTMLInputElement
    fireEvent.click(autoFollowCheckbox)
    expect(autoFollowCheckbox.checked).toBe(false)

    fireEvent.click(screen.getByText('清屏'))
    expect(useStudioStore.getState().liveLogs).toEqual([])
    expect(screen.getByText('0 条')).toBeTruthy()
  })
})

describe('W2-L7 rpc-client 200+ok:false, R1-N1 scopeId validation, and W2-N3 unsaved draft guard', () => {
  it('maps HTTP 200 ok:false RPC envelopes without hardcoding 503 or retryable=true', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          requestId: 'req-400',
          error: {
            code: 'WEBUI_RPC_INVALID_INPUT',
            message: 'Bad field value',
            retryable: false,
          },
        }),
        { status: HTTP_OK, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = createRpcClient({ fetchFn: fetchMock as unknown as typeof fetch })
    let caughtError: unknown = null
    try {
      await client.call('system/health', {})
    } catch (error) {
      caughtError = error
    }
    expect(caughtError).toBeInstanceOf(RpcClientError)
    const rpcError = caughtError as RpcClientError
    expect(rpcError.status).toBe(HTTP_BAD_REQUEST)
    expect(rpcError.code).toBe('WEBUI_RPC_INVALID_INPUT')
    expect(rpcError.isRetryable).toBe(false)
  })

  it('provides dynamic scopeId placeholders and validates qualified <platform>:<id> syntax', () => {
    expect(resolveScopeIdPlaceholder('global')).toBe('*')
    expect(resolveScopeIdPlaceholder('guild')).toContain('onebot:10086')
    expect(resolveScopeIdPlaceholder('channel')).toContain('discord:987654')
    expect(resolveScopeIdPlaceholder('channel')).toContain('bililive:21452505')
    expect(validateScopeIdInput('global', '*')).toBeNull()
    expect(validateScopeIdInput('global', 'onebot')).not.toBeNull()
    expect(validateScopeIdInput('platform', 'onebot')).toBeNull()
    expect(validateScopeIdInput('platform', 'onebot:10086')).not.toBeNull()
    expect(validateScopeIdInput('guild', '10086')).not.toBeNull()
    expect(validateScopeIdInput('guild', 'onebot:10086')).toBeNull()
    expect(validateScopeIdInput('channel', 'matrix:!room:example.org')).toBeNull()
  })

  it('guards tab switching with ConfirmDialog and registers beforeunload when an unsaved draft exists', async () => {
    const rpcClient = createStubRpc(async (rpcKey) => {
      if (rpcKey === 'system/health') {
        return {
          status: 'ok',
          serverEpoch: 'ep-1',
          uptimeMs: HEALTHY_UPTIME_MS,
          services: { config: 'active', loader: 'active' },
          fibers: { active: 0, pending: 0, failed: 0 },
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'diagnostics/plugins') {
        return { items: [], nextCursor: null } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'diagnostics/logs') {
        return {
          items: [],
          latestSeq: 0,
          expired: false,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    window.history.replaceState(null, '', SYSTEM_STATUS_PATH)
    useStudioStore.setState({
      activePage: StudioPage.DASHBOARD,
      hasUnsavedDraft: true,
      unsavedDraftLabel: '配置编辑器',
    })

    render(
      <App
        rpcClient={rpcClient}
        queryClient={createTestQueryClient()}
        shouldAutoConnectWs={false}
      />,
    )

    const beforeUnloadEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(beforeUnloadEvent)
    expect(beforeUnloadEvent.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '实时日志流' }))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(useStudioStore.getState().activePage).toBe(StudioPage.DASHBOARD)

    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    await waitFor(() => expect(useStudioStore.getState().activePage).toBe(StudioPage.LOGS))
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
  })
})
