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
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import {
  type ControlPlaneRpcClient,
  createRpcClient,
  RpcClientError,
} from '../src/lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../src/lib/scope-id.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { DashboardPage } from '../src/pages/DashboardPage.tsx'
import { LogsPage } from '../src/pages/LogsPage.tsx'

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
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
      principal: { id: 'u-1', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
    login: async () => ({
      principal: { id: 'u-1', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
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
      uptimeMs: 125_000,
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
          occurredAt: 1_760_000_000_000,
        },
        updatedAt: 1_760_000_000_000,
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

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <DashboardPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('db-degraded-banner')).toBeTruthy()
    expect(screen.getByText('2 活跃 / 1 等待 / 1 故障')).toBeTruthy()
    expect(screen.getByText('等待缺失服务: protocol')).toBeTruthy()

    fireEvent.click(screen.getByText('adapter-onebot'))
    expect(useStudioStore.getState().isInspectorOpen).toBe(true)
    expect(useStudioStore.getState().inspectorRecord?.title).toBe('Fiber · adapter-onebot')

    fireEvent.click(screen.getByText('前往修复配置'))
    expect(useStudioStore.getState().activePage).toBe(StudioPage.PLUGINS)
    expect(useStudioStore.getState().selectedPluginId).toBe('@elysia-ai/plugin-database')
  })

  it('hydrates historical ring-buffer logs, merges live WS logs, filters by level/keyword, and clears stream', async () => {
    const initialLogs: readonly ControlPlaneLogEntry[] = [
      {
        seq: 1,
        timestamp: 1_760_000_000_000,
        level: 'info',
        scope: 'kernel',
        message: 'Kernel boot complete',
        traceId: 'trace-aaa',
      },
      {
        seq: 2,
        timestamp: 1_760_000_001_000,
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
          timestamp: 1_760_000_002_000,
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

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <LogsPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByText('3 条')).toBeTruthy())

    fireEvent.change(screen.getByLabelText('日志级别过滤'), { target: { value: 'error' } })
    expect(screen.getByText('1 条')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('日志级别过滤'), { target: { value: 'all' } })
    fireEvent.change(screen.getByLabelText('筛选日志关键字或 traceId'), {
      target: { value: 'trace-ccc' },
    })
    expect(screen.getByText('1 条')).toBeTruthy()

    fireEvent.click(screen.getByText('暂停跟随'))
    expect(screen.getByText('恢复跟随')).toBeTruthy()

    fireEvent.click(screen.getByText('清空实时流'))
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
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = createRpcClient({ fetchFn: fetchMock as unknown as typeof fetch })
    let caught: unknown = null
    try {
      await client.call('system/health', {})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RpcClientError)
    const rpcErr = caught as RpcClientError
    expect(rpcErr.status).toBe(400)
    expect(rpcErr.code).toBe('WEBUI_RPC_INVALID_INPUT')
    expect(rpcErr.isRetryable).toBe(false)
  })

  it('provides dynamic scopeId placeholders and validates qualified <platform>:<id> syntax', () => {
    expect(resolveScopeIdPlaceholder('global')).toBe('*')
    expect(resolveScopeIdPlaceholder('channel')).toContain('onebot:10086')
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
          uptimeMs: 1_000,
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

    // Verify beforeunload calls preventDefault when unsaved draft exists
    const beforeUnloadEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(beforeUnloadEvent)
    expect(beforeUnloadEvent.defaultPrevented).toBe(true)

    // Clicking another nav page opens confirmation modal and blocks immediate navigation
    fireEvent.click(screen.getByText('实时日志流'))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(useStudioStore.getState().activePage).toBe(StudioPage.DASHBOARD)

    // Confirming discards draft flag and completes page switch
    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    await waitFor(() => expect(useStudioStore.getState().activePage).toBe(StudioPage.LOGS))
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
  })
})
