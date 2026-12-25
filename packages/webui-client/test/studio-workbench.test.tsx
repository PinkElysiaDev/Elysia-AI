// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneApprovalItem,
  ControlPlaneBotDetail,
  ControlPlaneChannelSummary,
  ControlPlanePermissionLevel,
  ControlPlanePermissionPolicy,
  ControlPlaneRoutingDiagnostic,
  McpAppManifestEntry,
  RpcManifest,
  WsServerFrame,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { MCP_APP_IFRAME_SANDBOX } from '../src/components/McpAppSandbox.tsx'
import { STUDIO_EXTENSIONS_SLOT } from '../src/components/McpAppWorkspace.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import {
  type ControlPlaneRpcClient,
  RpcClientError,
  STUDIO_QUERY_KEYS,
} from '../src/lib/rpc-client.ts'
import { createStudioStore, useStudioStore } from '../src/lib/store.ts'
import {
  computeReconnectDelayMs,
  createControlPlaneWsClient,
  type WebSocketLike,
} from '../src/lib/ws-client.ts'
import { AgentWorkspacePage as ChatPage } from '../src/pages/AgentWorkspacePage.tsx'
import { ChannelsPage } from '../src/pages/ChannelsPage.tsx'
import { PermissionsPage } from '../src/pages/PermissionsPage.tsx'
import { defaultSlotRegistry, SlotKind, SlotScope } from '../src/slots/index.ts'

const SOCKET_OPEN_STATE = 1
const SOCKET_CLOSED_STATE = 3
const WS_NORMAL_CLOSE_CODE = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_SERVICE_UNAVAILABLE = 503
const JITTER_MIN_FIRST_MS = 400
const JITTER_MID_FIRST_MS = 500
const JITTER_MAX_FIRST_MS = 600
const JITTER_MIN_MAX_ATTEMPT_MS = 8_000
const JITTER_MAX_MAX_ATTEMPT_MS = 12_000
const HIGH_RECONNECT_ATTEMPT = 10
const WS_EVENT_FRAME_COUNT = 5
const WS_BASE_SEQ = 10
const WS_UNAUTHORIZED_CLOSE_CODE = 4401
const FIXED_CLOCK_EPOCH_MS = 1_700_000_000_000
const HEALTHY_UPTIME_MS = 12_000
const APPROVAL_TTL_MS = 5_000
const LONG_LIVED_APPROVAL_TTL_MS = 120_000
const APPROVAL_STEP_MS = 3_000
const RAF_DRAIN_MS = 50
const MCP_TOKEN_TTL_MS = 60_000
const UNRECONNECT_WAIT_MS = 2_000
const DEFAULT_DIAGNOSTICS_LIMIT = 50
const SYSTEM_STATUS_PATH = '/system/status'
const STUDIO_TEST_HOST = '127.0.0.1:5140'
const STUDIO_TEST_ORIGIN = `http://${STUDIO_TEST_HOST}/`
const STUDIO_TEST_WS_URL = `ws://${STUDIO_TEST_HOST}/api/ws`

const TEST_OWNER_PRINCIPAL = {
  id: 'u-owner',
  username: 'owner',
  role: 'owner',
  authMode: 'cookie',
} as const

const FORBIDDEN_IFRAME_SANDBOX_TOKENS: readonly string[] = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-popups',
  'allow-forms',
  'allow-modals',
]

const SAMPLE_PR_DIFF_APP: McpAppManifestEntry = {
  pluginId: 'demo-plugin',
  appId: 'pr-diff',
  title: 'PR Diff Viewer',
  entryUrl: '/apps/demo-plugin/index.html',
  allowedRpcs: ['diagnostics/plugins'],
  assetHash: 'sha256-pr-diff-1',
}

const SAMPLE_METRICS_APP: McpAppManifestEntry = {
  pluginId: 'metrics-plugin',
  appId: 'live-board',
  title: 'Live Metrics Board',
  entryUrl: '/apps/metrics-plugin/board.html',
  allowedRpcs: ['system/health'],
  assetHash: 'sha256-metrics-1',
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  readonly sentFrames: unknown[] = []

  send(payload: string): void {
    this.sentFrames.push(JSON.parse(payload))
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === SOCKET_CLOSED_STATE) return
    this.readyState = SOCKET_CLOSED_STATE
    const closeEvent = new Event('close') as CloseEvent
    Object.defineProperty(closeEvent, 'code', { value: code ?? WS_NORMAL_CLOSE_CODE })
    Object.defineProperty(closeEvent, 'reason', { value: reason ?? '' })
    this.onclose?.(closeEvent)
  }

  emitOpen(): void {
    this.readyState = SOCKET_OPEN_STATE
    this.onopen?.(new Event('open'))
  }

  emitServerFrame(frame: WsServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>)
  }
}

function resetGlobalStudioStore(): void {
  useStudioStore.setState({
    wsStatus: 'idle',
    lastSeq: null,
    serverEpoch: null,
    reconnectAttempt: 0,
    nextRetryMs: 0,
    localBuildHash: null,
    remoteBuildHash: null,
    hasBuildUpdate: false,
    systemNotice: null,
    liveLogs: [],
    pendingApprovals: [],
    liveBots: {},
    liveAgentEventsBySession: {},
    streamingDraftsBySession: {},
    volatileLevels: {},
    activePage: StudioPage.DASHBOARD,
    isCommandPaletteOpen: false,
    isInspectorOpen: false,
    inspectorRecord: null,
  })
}

function buildDefaultManifest(overrides: Partial<RpcManifest> = {}): RpcManifest {
  return {
    apiVersion: 1,
    serverEpoch: 'epoch-1',
    clientBuildHash: 'hash-v1',
    principalRole: 'owner',
    methods: [],
    slots: [],
    mcpApps: [],
    ...overrides,
  }
}

function createUnauthorizedRpcError(): RpcClientError {
  return new RpcClientError({
    status: HTTP_UNAUTHORIZED,
    code: 'WEBUI_UNAUTHORIZED',
    message: 'Session cookie expired',
    isRetryable: false,
  })
}

function createServiceUnavailableRpcError(serviceName: string): RpcClientError {
  return new RpcClientError({
    status: HTTP_SERVICE_UNAVAILABLE,
    code: 'KERNEL_SERVICE_UNAVAILABLE',
    message: `Service "${serviceName}" is unavailable`,
    isRetryable: true,
  })
}

function createHealthySnapshot(): BuiltinRpcContractMap['system/health']['output'] {
  return {
    status: 'ok',
    serverEpoch: 'epoch-1',
    uptimeMs: HEALTHY_UPTIME_MS,
    services: { config: 'active', loader: 'active', db: 'active' },
    fibers: { active: 1, pending: 0, failed: 0 },
  }
}

function createSocketRecorder(): {
  readonly sockets: FakeWebSocket[]
  readonly socketFactory: () => FakeWebSocket
} {
  const sockets: FakeWebSocket[] = []
  return {
    sockets,
    socketFactory: () => {
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    },
  }
}

function createStubRpcClient(options: {
  readonly isAuthenticated?: () => boolean
  readonly onLogin?: () => void
  readonly manifest?: RpcManifest
  readonly onCall?: <TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
  ) => Promise<BuiltinRpcContractMap[TKey]['output']> | BuiltinRpcContractMap[TKey]['output']
}): ControlPlaneRpcClient {
  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (options.onCall) return options.onCall(rpcKey, input)
      if (rpcKey === 'system/health') {
        return createHealthySnapshot() as BuiltinRpcContractMap[TKey]['output']
      }
      return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
    },
    getAuthStatus: async () => {
      const isAuthenticated = options.isAuthenticated ? options.isAuthenticated() : true
      return {
        authMode: 'both',
        isBootstrapPending: false,
        isAuthenticated,
        principal: isAuthenticated ? TEST_OWNER_PRINCIPAL : null,
      }
    },
    login: async () => {
      options.onLogin?.()
      return { principal: TEST_OWNER_PRINCIPAL }
    },
    logout: async () => undefined,
    getManifest: async () => options.manifest ?? buildDefaultManifest(),
  }
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
}

function renderWithQueryClient(element: JSX.Element): void {
  render(<QueryClientProvider client={createTestQueryClient()}>{element}</QueryClientProvider>)
}

let activePageProbeRenderCount = 0

function DashboardRenderProbe(): JSX.Element {
  activePageProbeRenderCount += 1
  return <div data-testid="active-page-render-probe">renders:{activePageProbeRenderCount}</div>
}

function CrashingExtension(): JSX.Element {
  throw new Error('Synthetic extension crash')
}

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  localStorage.clear()
  resetGlobalStudioStore()
  activePageProbeRenderCount = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('WS status isolation & ws-client hardening', () => {
  it('updates only WsStatusBadge on incoming WS frames without re-rendering the active page', async () => {
    const { sockets, socketFactory } = createSocketRecorder()

    const disposeProbe = defaultSlotRegistry.register({
      pluginId: 'test-probe',
      slotId: 'render-counter',
      assetHash: 'v1',
      targetSlot: 'dashboard.widgets',
      kind: SlotKind.LIST,
      scope: SlotScope.ROOT,
      component: DashboardRenderProbe,
    })

    try {
      const rpcClient = createStubRpcClient({})
      window.history.replaceState(null, '', SYSTEM_STATUS_PATH)
      render(<App rpcClient={rpcClient} wsOptions={{ socketFactory }} />)

      await waitFor(() => expect(sockets).toHaveLength(1))
      await screen.findByTestId('active-page-render-probe')

      act(() => {
        sockets[0]?.emitOpen()
        sockets[0]?.emitServerFrame({
          type: 'baseline',
          serverEpoch: 'epoch-1',
          clientBuildHash: 'hash-v1',
          currentSeq: WS_BASE_SEQ,
          baseline: {
            configRevision: 1,
            fibers: [],
            bots: [],
            pendingApprovals: [],
            recentLogs: [],
          },
        })
      })

      await waitFor(() => {
        const badge = screen.getByTestId('ws-status-indicator')
        expect(badge.getAttribute('data-status')).toBe('connected')
        expect(badge.getAttribute('data-seq')).toBe('10')
      })

      const rendersBeforeEvents = activePageProbeRenderCount

      for (let frameIndex = 1; frameIndex <= WS_EVENT_FRAME_COUNT; frameIndex += 1) {
        const nextSeq = WS_BASE_SEQ + frameIndex
        act(() => {
          sockets[0]?.emitServerFrame({
            type: 'event',
            seq: nextSeq,
            ts: FIXED_CLOCK_EPOCH_MS + frameIndex,
            topic: 'log.tail',
            payload: {
              seq: nextSeq,
              timestamp: FIXED_CLOCK_EPOCH_MS + frameIndex,
              level: 'info',
              scope: 'runtime',
              message: `log line ${String(frameIndex)}`,
            },
          })
        })
      }

      const updatedBadge = screen.getByTestId('ws-status-indicator')
      expect(updatedBadge.getAttribute('data-seq')).toBe(String(WS_BASE_SEQ + WS_EVENT_FRAME_COUNT))
      expect(updatedBadge.textContent).toContain('在线')
      expect(activePageProbeRenderCount).toBe(rendersBeforeEvents)
    } finally {
      disposeProbe()
    }
  })

  it('applies ±20% reconnect jitter, reads global build hash, and triggers onUnauthorized on auth errors', () => {
    expect(computeReconnectDelayMs(1, () => 0)).toBe(JITTER_MIN_FIRST_MS)
    expect(computeReconnectDelayMs(1, () => 0.5)).toBe(JITTER_MID_FIRST_MS)
    expect(computeReconnectDelayMs(1, () => 1)).toBe(JITTER_MAX_FIRST_MS)
    expect(computeReconnectDelayMs(HIGH_RECONNECT_ATTEMPT, () => 0)).toBe(JITTER_MIN_MAX_ATTEMPT_MS)
    expect(computeReconnectDelayMs(HIGH_RECONNECT_ATTEMPT, () => 1)).toBe(JITTER_MAX_MAX_ATTEMPT_MS)

    vi.useFakeTimers()
    const globalHolder = globalThis as { __ELYSIA_CLIENT_BUILD_HASH__?: string }
    const previousHash = globalHolder.__ELYSIA_CLIENT_BUILD_HASH__
    globalHolder.__ELYSIA_CLIENT_BUILD_HASH__ = 'bundle-hash-v1'

    try {
      const store = createStudioStore()
      const { sockets, socketFactory } = createSocketRecorder()
      const unauthorizedReasons: string[] = []
      const wsClient = createControlPlaneWsClient({
        url: STUDIO_TEST_WS_URL,
        store,
        onUnauthorized: (reason) => unauthorizedReasons.push(reason),
        socketFactory,
      })

      wsClient.connect()
      sockets[0]?.emitOpen()
      sockets[0]?.emitServerFrame({
        type: 'baseline',
        serverEpoch: 'epoch-1',
        clientBuildHash: 'bundle-hash-v2',
        currentSeq: 1,
        baseline: {
          configRevision: 1,
          fibers: [],
          bots: [],
          pendingApprovals: [],
          recentLogs: [],
        },
      })
      expect(store.getState().localBuildHash).toBe('bundle-hash-v1')
      expect(store.getState().hasBuildUpdate).toBe(true)

      sockets[0]?.emitServerFrame({
        type: 'error',
        code: 'WEBUI_UNAUTHORIZED',
        message: 'Session revoked by owner',
      })
      expect(unauthorizedReasons).toEqual(['Session revoked by owner'])
      expect(store.getState().wsStatus).toBe('disconnected')

      vi.advanceTimersByTime(UNRECONNECT_WAIT_MS)
      expect(sockets).toHaveLength(1)

      // Also verify WS auth close code 4401 triggers onUnauthorized without reconnect storm.
      wsClient.connect()
      expect(sockets).toHaveLength(2)
      sockets[1]?.emitOpen()
      sockets[1]?.close(WS_UNAUTHORIZED_CLOSE_CODE, 'Token expired')
      expect(unauthorizedReasons).toEqual(['Session revoked by owner', 'Token expired'])
      vi.advanceTimersByTime(UNRECONNECT_WAIT_MS)
      expect(sockets).toHaveLength(2)
    } finally {
      if (previousHash === undefined) {
        delete globalHolder.__ELYSIA_CLIENT_BUILD_HASH__
      } else {
        globalHolder.__ELYSIA_CLIENT_BUILD_HASH__ = previousHash
      }
    }
  })
})

describe('401 session recovery without location.reload', () => {
  it('opens LoginModal automatically on RPC 401 while keeping active drafts intact and never calling location.reload', async () => {
    let isSessionValid = true
    const { sockets, socketFactory } = createSocketRecorder()
    const reloadSpy = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        reload: reloadSpy,
        assign: vi.fn(),
        protocol: 'http:',
        host: STUDIO_TEST_HOST,
        href: STUDIO_TEST_ORIGIN,
      },
    })

    try {
      const rpcClient = createStubRpcClient({
        isAuthenticated: () => isSessionValid,
        onLogin: () => {
          isSessionValid = true
        },
        onCall: async <TKey extends BuiltinRpcKey>(
          rpcKey: TKey,
        ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
          if (!isSessionValid) throw createUnauthorizedRpcError()
          if (rpcKey === 'system/health') {
            return createHealthySnapshot() as BuiltinRpcContractMap[TKey]['output']
          }
          if (rpcKey === 'permissions/getLevels') {
            return {
              rev: 1,
              levels: [{ id: 'guest', label: '访客', rank: 0, tierAlias: 'guest' }],
            } as BuiltinRpcContractMap[TKey]['output']
          }
          if (rpcKey === 'permissions/listPolicies') {
            return { items: [], nextCursor: null } as BuiltinRpcContractMap[TKey]['output']
          }
          return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
        },
      })

      render(<App rpcClient={rpcClient} wsOptions={{ socketFactory }} />)

      await waitFor(() => expect(sockets).toHaveLength(1))
      fireEvent.click(screen.getByRole('button', { name: '权限矩阵' }))

      const levelNameInput = (await screen.findByLabelText('权限等级名称')) as HTMLInputElement
      fireEvent.change(levelNameInput, { target: { value: '未保存的自定义等级草稿' } })
      expect(levelNameInput.value).toBe('未保存的自定义等级草稿')

      // Expire the server session and trigger a mutation that fails with 401.
      isSessionValid = false
      fireEvent.click(screen.getByText('保存等级表'))

      const loginTokenInput = await screen.findByLabelText('引导令牌或 API Token')
      expect(loginTokenInput).toBeTruthy()
      expect(reloadSpy).toHaveBeenCalledTimes(0)

      // Sign back in via modal and confirm unsaved draft stayed intact throughout recovery.
      fireEvent.change(loginTokenInput, { target: { value: 'recovered-token' } })
      fireEvent.click(screen.getByText('登录控制台'))

      await waitFor(() => expect(screen.queryByLabelText('引导令牌或 API Token')).toBeNull())
      expect((screen.getByLabelText('权限等级名称') as HTMLInputElement).value).toBe(
        '未保存的自定义等级草稿',
      )

      // Also verify WS WEBUI_UNAUTHORIZED frame opens LoginModal without losing draft or reloading.
      await waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2))
      isSessionValid = false
      act(() => {
        sockets.at(-1)?.emitOpen()
        sockets.at(-1)?.emitServerFrame({
          type: 'error',
          code: 'WEBUI_UNAUTHORIZED',
          message: 'WS token revoked',
        })
      })
      expect(await screen.findByLabelText('引导令牌或 API Token')).toBeTruthy()
      expect((screen.getByLabelText('权限等级名称') as HTMLInputElement).value).toBe(
        '未保存的自定义等级草稿',
      )
      expect(reloadSpy).toHaveBeenCalledTimes(0)
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    }
  })

  it('opens LoginModal automatically when a background TanStack Query fails with 401', async () => {
    let isSessionValid = true
    const rpcClient = createStubRpcClient({
      isAuthenticated: () => isSessionValid,
      onCall: async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
      ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
        if (rpcKey === 'system/health') {
          if (!isSessionValid) throw createUnauthorizedRpcError()
          return createHealthySnapshot() as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
    })

    window.history.replaceState(null, '', SYSTEM_STATUS_PATH)
    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)
    await screen.findByText('控制面状态')

    isSessionValid = false
    fireEvent.click(screen.getByText('刷新诊断'))

    expect(await screen.findByLabelText('引导令牌或 API Token')).toBeTruthy()
  })
})

describe('system/manifest + McpAppWorkspace + McpAppSandbox mounting', () => {
  it('issues one-time session tokens on demand and mounts restricted sandbox="allow-scripts" iframes with SlotErrorBoundary isolation', async () => {
    const issuedTokens: Array<{ readonly pluginId: string; readonly appId: string }> = []
    const manifest = buildDefaultManifest({
      mcpApps: [SAMPLE_PR_DIFF_APP, SAMPLE_METRICS_APP],
      slots: [
        {
          pluginId: SAMPLE_PR_DIFF_APP.pluginId,
          slotId: 'pr-diff-slot',
          targetSlot: 'studio.mcpApps',
          title: 'PR Diff Studio',
          order: 1,
          assetHash: SAMPLE_PR_DIFF_APP.assetHash,
          kind: 'mcp-app',
          mcpAppId: SAMPLE_PR_DIFF_APP.appId,
        },
      ],
    })

    const rpcClient = createStubRpcClient({
      manifest,
      onCall: async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
        if (rpcKey === 'mcpApps/issueSessionToken') {
          const request = input as BuiltinRpcContractMap['mcpApps/issueSessionToken']['input']
          issuedTokens.push({ pluginId: request.pluginId, appId: request.appId })
          return {
            appSessionToken: `tok-${request.pluginId}-${request.appId}`,
            pluginId: request.pluginId,
            appId: request.appId,
            allowedRpcs: [],
            issuedAt: FIXED_CLOCK_EPOCH_MS,
            expiresAt: FIXED_CLOCK_EPOCH_MS + MCP_TOKEN_TTL_MS,
            isOneTime: true,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'system/health') {
          return createHealthySnapshot() as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
    })

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const disposeCrasher = defaultSlotRegistry.register({
      pluginId: 'faulty-ext',
      slotId: 'crash-card',
      assetHash: 'v1',
      targetSlot: STUDIO_EXTENSIONS_SLOT,
      kind: SlotKind.LIST,
      scope: SlotScope.ROOT,
      component: CrashingExtension,
    })

    try {
      window.history.replaceState(null, '', SYSTEM_STATUS_PATH)
      render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

      // Tokens are issued strictly on demand (never eagerly while on Dashboard).
      await screen.findByText('控制面状态')
      expect(issuedTokens).toHaveLength(0)

      fireEvent.click(await screen.findByRole('button', { name: '扩展工作区' }))

      const firstIframe = (await screen.findByTitle('PR Diff Viewer')) as HTMLIFrameElement
      expect(issuedTokens).toEqual([{ pluginId: 'demo-plugin', appId: 'pr-diff' }])

      const sandboxAttribute = firstIframe.getAttribute('sandbox') ?? ''
      expect(sandboxAttribute).toBe(MCP_APP_IFRAME_SANDBOX)
      for (const forbidden of FORBIDDEN_IFRAME_SANDBOX_TOKENS) {
        expect(sandboxAttribute.split(/\s+/)).not.toContain(forbidden)
      }
      expect(firstIframe.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(firstIframe.getAttribute('src')).toBe('/apps/demo-plugin/index.html')

      // Crashing SlotCore sibling degrades cleanly without tearing down the MCP App sandbox.
      expect(screen.getByText(/扩展槽位已降级退位 · faulty-ext/)).toBeTruthy()

      // Switching tabs issues a separate one-time token for the second MCP App.
      fireEvent.click(screen.getByRole('tab', { name: /Live Metrics Board/ }))
      const secondIframe = (await screen.findByTitle('Live Metrics Board')) as HTMLIFrameElement
      expect(secondIframe.getAttribute('sandbox')).toBe(MCP_APP_IFRAME_SANDBOX)
      expect(issuedTokens).toEqual([
        { pluginId: 'demo-plugin', appId: 'pr-diff' },
        { pluginId: 'metrics-plugin', appId: 'live-board' },
      ])
    } finally {
      disposeCrasher()
      consoleErrorSpy.mockRestore()
    }
  })
})

describe('PermissionsPage & ChannelsPage real control-plane RPC integration', () => {
  it('renders sparse permission levels and allow/deny policies, saves edits, and degrades gracefully on 503', async () => {
    const savedLevelCalls: unknown[] = []
    const upsertedPolicies: unknown[] = []
    const deletedPolicyIds: string[] = []
    let isPoliciesOffline = false

    const initialLevels: readonly ControlPlanePermissionLevel[] = [
      { id: 'guest', label: '访客', rank: 0, tierAlias: 'guest' },
      { id: 'admin', label: '管理员', rank: 80, tierAlias: 'admin' },
    ]
    const initialPolicies: readonly ControlPlanePermissionPolicy[] = [
      {
        id: 'pol-allow-1',
        subjectType: 'level',
        subjectId: 'admin',
        scopeType: 'global',
        scopeId: '*',
        capability: 'plugin.jukebox.skip',
        effect: 'allow',
        priority: 10,
        reason: 'Admins can skip songs',
        createdAt: FIXED_CLOCK_EPOCH_MS,
      },
      {
        id: 'pol-deny-2',
        subjectType: 'everyone',
        subjectId: '*',
        scopeType: 'guild',
        scopeId: 'g-100',
        capability: 'agent.tool.shell',
        effect: 'deny',
        priority: 100,
        reason: 'Block shell in public guild',
        createdAt: FIXED_CLOCK_EPOCH_MS,
      },
    ]

    const rpcClient = createStubRpcClient({
      onCall: async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
        if (rpcKey === 'permissions/getLevels') {
          return { rev: 4, levels: initialLevels } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'permissions/saveLevels') {
          const request = input as BuiltinRpcContractMap['permissions/saveLevels']['input']
          savedLevelCalls.push(request)
          return {
            rev: 5,
            snapshotHash: 'snap-5',
            levels: request.levels,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'permissions/listPolicies') {
          if (isPoliciesOffline) throw createServiceUnavailableRpcError('permissions')
          return {
            items: initialPolicies,
            nextCursor: null,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'permissions/upsertPolicy') {
          const request = input as BuiltinRpcContractMap['permissions/upsertPolicy']['input']
          upsertedPolicies.push(request)
          return {
            policy: {
              id: 'pol-new-3',
              subjectType: request.subjectType,
              subjectId: request.subjectId,
              scopeType: request.scopeType,
              scopeId: request.scopeId,
              capability: request.capability,
              effect: request.effect,
              priority: request.priority ?? 0,
              reason: request.reason ?? '',
              createdAt: FIXED_CLOCK_EPOCH_MS,
            },
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'permissions/deletePolicy') {
          const request = input as BuiltinRpcContractMap['permissions/deletePolicy']['input']
          deletedPolicyIds.push(request.policyId)
          return {
            isDeleted: true,
            policyId: request.policyId,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        throw new Error(`Unexpected RPC: ${rpcKey}`)
      },
    })

    renderWithQueryClient(<PermissionsPage rpcClient={rpcClient} />)

    await screen.findByText('plugin.jukebox.skip')
    expect(screen.getByText('agent.tool.shell')).toBeTruthy()
    expect(screen.getByTestId('policy-row-pol-allow-1').textContent).toContain('允许')
    expect(screen.getByTestId('policy-row-pol-deny-2').textContent).toContain('拒绝')

    fireEvent.click(screen.getByText('添加等级'))
    fireEvent.click(screen.getByText('保存等级表'))
    await waitFor(() => expect(savedLevelCalls).toHaveLength(1))
    expect(savedLevelCalls[0]).toMatchObject({ expectedRev: 4 })

    fireEvent.change(screen.getByLabelText('策略主体 ID'), { target: { value: 'u_alice' } })
    fireEvent.change(screen.getByLabelText('能力标识'), { target: { value: 'agent.tool.read' } })
    fireEvent.click(screen.getByText('保存策略'))
    await waitFor(() => expect(upsertedPolicies).toHaveLength(1))
    expect(upsertedPolicies[0]).toMatchObject({
      subjectType: 'user',
      subjectId: 'u_alice',
      capability: 'agent.tool.read',
      effect: 'allow',
    })

    fireEvent.click(screen.getByLabelText('撤销策略 pol-deny-2'))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(deletedPolicyIds).toEqual([])
    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    await waitFor(() => expect(deletedPolicyIds).toEqual(['pol-deny-2']))

    cleanup()
    isPoliciesOffline = true
    renderWithQueryClient(<PermissionsPage rpcClient={rpcClient} />)
    expect(await screen.findByTestId('permissions-service-offline')).toBeTruthy()
    expect(screen.getByTestId('permissions-levels-section')).toBeTruthy()
  })

  it('renders online bots, updates 6-state channel routing, and filters reasonCode diagnostics', async () => {
    const routingUpdates: unknown[] = []
    const diagnosticQueries: unknown[] = []

    const bots: readonly ControlPlaneBotDetail[] = [
      {
        platform: 'onebot',
        botId: 'bot_alpha',
        status: 'online',
        selfName: 'Elysia Alpha',
        features: ['group', 'mention'],
      },
    ]
    const channels: readonly ControlPlaneChannelSummary[] = [
      {
        platform: 'onebot',
        channelId: 'group_10086',
        guildId: 'g-1',
        type: 'group',
        name: '核心运维群',
        locale: 'zh-CN',
        routingMode: 'mention-only',
        primaryBotId: null,
        flags: 0,
        updatedAt: FIXED_CLOCK_EPOCH_MS,
      },
    ]
    const diagnostics: readonly ControlPlaneRoutingDiagnostic[] = [
      {
        timestamp: FIXED_CLOCK_EPOCH_MS,
        traceId: 'trace-skip-1',
        platform: 'onebot',
        botId: 'bot_beta',
        channelId: 'group_10086',
        guildId: 'g-1',
        messageId: 'msg-1',
        reasonCode: 'ROUTING_SKIPPED_NOT_MENTIONED',
        effectiveMode: 'mention-only',
        primaryBotId: null,
      },
      {
        timestamp: FIXED_CLOCK_EPOCH_MS + 1000,
        traceId: 'trace-skip-2',
        platform: 'onebot',
        botId: 'bot_beta',
        channelId: 'group_10086',
        guildId: 'g-1',
        messageId: 'msg-2',
        reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
        effectiveMode: 'primary-bot',
        primaryBotId: 'bot_alpha',
      },
    ]

    const rpcClient = createStubRpcClient({
      onCall: async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
        if (rpcKey === 'channels/listBots') {
          return { items: bots } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'channels/listChannels') {
          return { items: channels, nextCursor: null } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'channels/updateRouting') {
          const request = input as BuiltinRpcContractMap['channels/updateRouting']['input']
          routingUpdates.push(request)
          return {
            platform: request.platform,
            channelId: request.channelId,
            routingMode: request.routingMode,
            primaryBotId: request.primaryBotId ?? null,
            updatedAt: FIXED_CLOCK_EPOCH_MS + 2000,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'channels/getRoutingDiagnostics') {
          const request = input as BuiltinRpcContractMap['channels/getRoutingDiagnostics']['input']
          diagnosticQueries.push(request)
          const filtered = request.reasonCode
            ? diagnostics.filter((item) => item.reasonCode === request.reasonCode)
            : diagnostics
          return { items: filtered } as BuiltinRpcContractMap[TKey]['output']
        }
        throw new Error(`Unexpected RPC: ${rpcKey}`)
      },
    })

    renderWithQueryClient(<ChannelsPage rpcClient={rpcClient} />)

    await screen.findByTestId('bot-card-onebot-bot_alpha')
    expect(screen.getByText('Elysia Alpha')).toBeTruthy()
    expect((await screen.findByTestId('routing-diagnostic-trace-skip-1')).textContent).toContain(
      '未 @ 提及跳过',
    )
    expect(screen.getByTestId('routing-diagnostic-trace-skip-2').textContent).toContain(
      '非指定主机器人跳过',
    )

    fireEvent.change(screen.getByLabelText('频道 group_10086 路由模式'), {
      target: { value: 'primary-bot' },
    })
    fireEvent.change(screen.getByLabelText('频道 group_10086 主 Bot ID'), {
      target: { value: 'bot_alpha' },
    })
    fireEvent.click(screen.getByText('应用路由'))

    await waitFor(() => expect(routingUpdates).toHaveLength(1))
    expect(routingUpdates[0]).toEqual({
      platform: 'onebot',
      channelId: 'group_10086',
      routingMode: 'primary-bot',
      primaryBotId: 'bot_alpha',
    })

    fireEvent.change(screen.getByLabelText('按原因码筛选路由诊断'), {
      target: { value: 'ROUTING_SKIPPED_NOT_PRIMARY' },
    })
    await waitFor(() =>
      expect(diagnosticQueries).toContainEqual({
        limit: DEFAULT_DIAGNOSTICS_LIMIT,
        reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
      }),
    )
  })
})

describe('ChatPage approval countdown and action button feedback', () => {
  it('ticks expiresAt countdown to expired disabled state and shows pending/error feedback on resolve', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(FIXED_CLOCK_EPOCH_MS)

      let rejectResolve: ((error: Error) => void) | null = null
      const expiringApproval: ControlPlaneApprovalItem = {
        id: 'apr-expiring',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        toolCallId: 'tc-1',
        toolName: 'shell.exec',
        normalizedArgs: { command: 'rm -rf /tmp/demo' },
        riskLevel: 'high',
        requestedByUserId: 'u-1',
        status: 'pending',
        resolvedByUserId: null,
        expiresAt: FIXED_CLOCK_EPOCH_MS + APPROVAL_TTL_MS,
        createdAt: FIXED_CLOCK_EPOCH_MS,
        resolvedAt: null,
      }
      const longLivedApproval: ControlPlaneApprovalItem = {
        ...expiringApproval,
        id: 'apr-active',
        toolName: 'files.write',
        expiresAt: FIXED_CLOCK_EPOCH_MS + LONG_LIVED_APPROVAL_TTL_MS,
      }

      useStudioStore.setState({ pendingApprovals: [expiringApproval, longLivedApproval] })

      const rpcClient = createStubRpcClient({
        onCall: async <TKey extends BuiltinRpcKey>(
          rpcKey: TKey,
        ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
          if (rpcKey === 'approvals/resolve') {
            return new Promise<BuiltinRpcContractMap[TKey]['output']>((_resolve, reject) => {
              rejectResolve = reject
            })
          }
          return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
        },
      })

      renderWithQueryClient(<ChatPage rpcClient={rpcClient} />)

      const expiringBadge = screen.getByTestId('approval-countdown-apr-expiring')
      expect(expiringBadge.textContent).toContain('剩余 5s')
      expect(expiringBadge.getAttribute('data-expired')).toBe('false')

      act(() => {
        vi.advanceTimersByTime(APPROVAL_STEP_MS)
      })
      expect(screen.getByTestId('approval-countdown-apr-expiring').textContent).toContain('剩余 2s')

      act(() => {
        vi.advanceTimersByTime(APPROVAL_STEP_MS)
      })
      const expiredBadge = screen.getByTestId('approval-countdown-apr-expiring')
      expect(expiredBadge.textContent).toContain('已过期')
      expect(expiredBadge.getAttribute('data-expired')).toBe('true')

      const expiredCard = screen.getByTestId('approval-card-apr-expiring')
      const expiredApproveButton = within(expiredCard).getByRole('button', {
        name: '批准',
      }) as HTMLButtonElement
      const expiredRejectButton = within(expiredCard).getByRole('button', {
        name: '拒绝',
      }) as HTMLButtonElement
      expect(expiredApproveButton.disabled).toBe(true)
      expect(expiredRejectButton.disabled).toBe(true)

      const activeCard = screen.getByTestId('approval-card-apr-active')
      const approveButton = within(activeCard).getByRole('button', {
        name: '批准',
      }) as HTMLButtonElement
      expect(approveButton.disabled).toBe(false)

      fireEvent.click(approveButton)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(approveButton.textContent).toContain('批准中…')
      expect(approveButton.disabled).toBe(true)

      await act(async () => {
        rejectResolve?.(new Error('Approval already resolved on Telegram'))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByTestId('approval-resolve-error').textContent).toContain(
        'Approval already resolved on Telegram',
      )
    } finally {
      // Drain jsdom's queued 16ms rAF timer before restoring real timers so subsequent tests receive rAF callbacks.
      cleanup()
      vi.advanceTimersByTime(RAF_DRAIN_MS)
      vi.useRealTimers()
    }
  })

  it('streams volatile agent.turnDelta chunks, parses nested AgentEventRecord payloads, and deduplicates once persisted', async () => {
    const store = createStudioStore()
    const { sockets, socketFactory } = createSocketRecorder()
    const wsClient = createControlPlaneWsClient({
      store,
      volatileTopics: ['agent.turnDelta'],
      socketFactory,
    })
    wsClient.connect()
    const activeSocket = sockets[0]
    expect(activeSocket).toBeDefined()
    activeSocket?.emitOpen()

    // 1. Stream thinking_delta + text_delta + tool_use block_start over volatile agent.turnDelta
    activeSocket?.emitServerFrame({
      type: 'volatile',
      ts: 1000,
      topic: 'agent.turnDelta',
      payload: {
        sessionId: 'sess-live',
        turnId: 'turn-42',
        stepId: 'step-1',
        chunk: { type: 'thinking_delta', index: 0, thinking: 'Analyzing ' },
      },
    })
    activeSocket?.emitServerFrame({
      type: 'volatile',
      ts: 1001,
      topic: 'agent.turnDelta',
      payload: {
        sessionId: 'sess-live',
        turnId: 'turn-42',
        stepId: 'step-1',
        chunk: { type: 'thinking_delta', index: 0, thinking: 'request' },
      },
    })
    activeSocket?.emitServerFrame({
      type: 'volatile',
      ts: 1002,
      topic: 'agent.turnDelta',
      payload: {
        sessionId: 'sess-live',
        turnId: 'turn-42',
        stepId: 'step-1',
        chunk: { type: 'text_delta', index: 1, text: 'Hello ' },
      },
    })
    activeSocket?.emitServerFrame({
      type: 'volatile',
      ts: 1003,
      topic: 'agent.turnDelta',
      payload: {
        sessionId: 'sess-live',
        turnId: 'turn-42',
        stepId: 'step-1',
        chunk: { type: 'text_delta', index: 1, text: 'Elysia!' },
      },
    })
    activeSocket?.emitServerFrame({
      type: 'volatile',
      ts: 1004,
      topic: 'agent.turnDelta',
      payload: {
        sessionId: 'sess-live',
        turnId: 'turn-42',
        stepId: 'step-1',
        chunk: { type: 'block_start', index: 2, blockType: 'tool_use', toolName: 'core.time' },
      },
    })

    await waitFor(() => {
      const drafts = store.getState().streamingDraftsBySession['sess-live'] ?? []
      expect(drafts).toHaveLength(1)
    })
    const draft = store.getState().streamingDraftsBySession['sess-live']?.[0]
    expect(draft?.thinking).toBe('Analyzing request')
    expect(draft?.text).toBe('Hello Elysia!')
    expect(draft?.toolName).toBe('core.time')

    // 2. Render ChatPage bound to singleton store with an active draft + nested persisted live event
    useStudioStore.setState({
      streamingDraftsBySession: { 'sess-live': draft ? [draft] : [] },
      liveAgentEventsBySession: {},
    })
    const rpcClient = createStubRpcClient({
      onCall: async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
      ): Promise<BuiltinRpcContractMap[TKey]['output']> => {
        if (rpcKey === 'agent/listSessions') {
          return {
            items: [
              {
                id: 'sess-live',
                conversationKey: 'webui:console',
                platform: 'webui',
                botId: 'control-plane',
                channelId: 'console',
                threadId: null,
                ownerUserId: 'usr-1',
                modelId: 'openai/gpt-4o',
                status: 'active',
                lastSeq: 1,
                createdAt: 1000,
                updatedAt: 1005,
              },
            ],
            nextCursor: null,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'agent/getThread') {
          return {
            session: { id: 'sess-live' },
            events: [],
            nextCursor: null,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
    })

    renderWithQueryClient(<ChatPage rpcClient={rpcClient} />)

    const historyToggle = screen.getByRole('button', { name: '会话历史' })
    if (historyToggle.getAttribute('aria-pressed') === 'false') {
      fireEvent.click(historyToggle)
    }
    fireEvent.click(await screen.findByTitle('webui:console'))
    expect(await screen.findByTestId('agent-streaming-draft-turn-42')).toBeTruthy()
    expect(screen.getByTestId('agent-streaming-draft-turn-42').textContent).toContain(
      'Hello Elysia!',
    )
    expect(screen.getByTestId('agent-streaming-draft-turn-42').textContent).toContain('core.time')

    // 3. Emit real nested AgentEventRecord on agent.stream -> parses nested payload.content & clears draft
    activeSocket?.emitServerFrame({
      type: 'event',
      seq: 10,
      ts: 1010,
      topic: 'agent.stream',
      payload: {
        sessionId: 'sess-live',
        seq: 10,
        turnId: 'turn-42',
        stepId: 'step-1',
        type: 'assistant.message',
        createdAt: 1010,
        payload: {
          content: [
            { type: 'thinking', thinking: 'Final thought' },
            { type: 'text', text: 'Final persisted reply' },
          ],
        },
      },
    })

    await waitFor(() => {
      const liveEvents = store.getState().liveAgentEventsBySession['sess-live'] ?? []
      expect(liveEvents).toHaveLength(1)
    })
    const liveRecord = store.getState().liveAgentEventsBySession['sess-live']?.[0]
    expect(liveRecord?.thinking).toBe('Final thought')
    expect(liveRecord?.text).toBe('Final persisted reply')
    expect(store.getState().streamingDraftsBySession['sess-live']).toEqual([])

    wsClient.disconnect()
  })

  it('invalidates plugin detail prefix, permissionsLevels, and secretsKeys on config.patch WS frame', () => {
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const store = createStudioStore()
    const { sockets, socketFactory } = createSocketRecorder()
    const wsClient = createControlPlaneWsClient({
      queryClient,
      store,
      socketFactory,
    })

    wsClient.connect()
    const activeSocket = sockets[0]
    activeSocket?.emitOpen()

    activeSocket?.emitServerFrame({
      type: 'event',
      seq: 1,
      ts: FIXED_CLOCK_EPOCH_MS,
      topic: 'config.patch',
      payload: { rev: 2 },
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.pluginDetailsAll })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.secretsKeys })

    wsClient.disconnect()
  })
})
