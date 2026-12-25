// @vitest-environment jsdom
import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneLogEntry,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../src/lib/rpc-client.ts'
import { createStudioStore, useStudioStore } from '../src/lib/store.ts'
import { createControlPlaneWsClient, type WebSocketLike } from '../src/lib/ws-client.ts'
import {
  formatConsoleTimestamp,
  formatInlineLogPayload,
  LogsPage,
  serializeLogsAsPlainText,
} from '../src/pages/LogsPage.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const SAMPLE_TIMESTAMP_MS = new Date(2026, 11, 21, 20, 42, 8, 142).getTime()
const ONE_SECOND_MS = 1_000
const TWO_SECONDS_MS = ONE_SECOND_MS * 2
const VIEWPORT_WIDTH_PX = 960
const VIEWPORT_HEIGHT_PX = 480
const MOCK_SCROLL_HEIGHT_PX = 1200
const INITIAL_SCROLL_TOP_PX = 0
const HTTP_BAD_GATEWAY = 502
const EXPECTED_REFRESH_FETCH_COUNT = 2
const WS_OPEN_READY_STATE = 1
const TEST_WS_URL = 'ws://127.0.0.1:5140/api/ws'
const FIRST_SERVER_EPOCH = 'epoch-1'
const SECOND_SERVER_EPOCH = 'epoch-2'
const TEST_CLIENT_BUILD_HASH = 'hash-1'
const OLD_EPOCH_LOG_SEQ = 1001
const OLD_EPOCH_CURRENT_SEQ = 1002
const NEW_EPOCH_LOG_SEQ = 1
const NEW_EPOCH_CURRENT_SEQ = 2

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

interface LogsStubRpcOptions {
  readonly latestSeq?: number
  readonly onFetch?: () => void
}

function createMockWsSocket(): {
  readonly socket: WebSocketLike
  readonly emitOpen: () => void
  readonly emitServerFrame: (frame: unknown) => void
} {
  const socket: WebSocketLike = {
    readyState: WS_OPEN_READY_STATE,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: vi.fn(),
    close: vi.fn(),
  }
  return {
    socket,
    emitOpen: () => socket.onopen?.(new Event('open')),
    emitServerFrame: (frame) =>
      socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>),
  }
}

function createMockBaselinePayload(recentLogs: readonly ControlPlaneLogEntry[]) {
  return {
    configRevision: 1,
    fibers: [],
    bots: [],
    pendingApprovals: [],
    recentLogs,
  }
}

function createLogsStubRpc(
  items: readonly ControlPlaneLogEntry[],
  options: LogsStubRpcOptions = {},
): ControlPlaneRpcClient {
  const latestSeq = options.latestSeq ?? items[items.length - 1]?.seq ?? 0
  return createStubRpc(async (rpcKey) => {
    if (rpcKey === 'diagnostics/logs') {
      options.onFetch?.()
      return {
        items,
        latestSeq,
        expired: false,
      } as BuiltinRpcContractMap[typeof rpcKey]['output']
    }
    throw new Error(`Unexpected RPC: ${rpcKey}`)
  })
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEWPORT_HEIGHT_PX)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_HEIGHT_PX)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: VIEWPORT_WIDTH_PX,
    height: VIEWPORT_HEIGHT_PX,
    top: 0,
    left: 0,
    bottom: VIEWPORT_HEIGHT_PX,
    right: VIEWPORT_WIDTH_PX,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useStudioStore.setState({
    liveLogs: [],
    serverEpoch: null,
    toasts: [],
  })
})

describe('LogsPage console stream formatting helpers', () => {
  it('formats local MM-DD HH:mm:ss.SSS timestamps unambiguously', () => {
    expect(formatConsoleTimestamp(SAMPLE_TIMESTAMP_MS)).toBe('12-21 20:42:08.142')
  })

  it('formats inline metadata, scalar fields, and multi-line stack traces', () => {
    const entry: ControlPlaneLogEntry = {
      seq: 10,
      timestamp: SAMPLE_TIMESTAMP_MS,
      level: 'error',
      scope: 'agent',
      traceId: 'trace-xyz',
      message: 'Tool execution failed',
      fields: {
        attempt: 3,
        stack: 'Error: boom\n    at runTool (agent.ts:12)',
        meta: { retry: false },
      },
    }

    const lines = formatInlineLogPayload(entry)
    expect(lines[0]).toBe('traceId=trace-xyz')
    expect(lines).toContain('attempt=3')
    expect(lines).toContain('stack:')
    expect(lines).toContain('Error: boom')
    expect(lines).toContain('    at runTool (agent.ts:12)')

    const serialized = serializeLogsAsPlainText([entry])
    expect(serialized).toContain('12-21 20:42:08.142 ERROR [agent] Tool execution failed')
    expect(serialized).toContain('  │ traceId=trace-xyz')
    expect(serialized).toContain('  │ attempt=3')
  })
})

describe('LogsPage authentic console stream behavior', () => {
  it('renders timestamp, scope, multi-line message, and structured payload inline without click-to-expand', async () => {
    const entry: ControlPlaneLogEntry = {
      seq: 1,
      timestamp: SAMPLE_TIMESTAMP_MS,
      level: 'error',
      scope: 'runtime',
      plugin: 'plugin-llm',
      message: 'Request failed\nRetrying upstream endpoint',
      traceId: 'trace-inline-01',
      fields: {
        status: HTTP_BAD_GATEWAY,
        stack: 'Error: Bad Gateway\n    at fetchUpstream (llm.ts:44)',
      },
    }

    const rpcClient = createLogsStubRpc([entry], { latestSeq: 1 })

    const onInspect = vi.fn()
    renderWithQueryClient(<LogsPage rpcClient={rpcClient} onInspect={onInspect} />)

    const row = await screen.findByTestId('log-row-1')
    expect(row.textContent).toContain('12-21 20:42:08.142')
    expect(row.textContent).toContain('ERROR')
    expect(row.textContent).toContain('[plugin-llm]')
    expect(row.textContent).toContain('Request failed\nRetrying upstream endpoint')
    expect(row.textContent).toContain('traceId=trace-inline-01')
    expect(row.textContent).toContain('status=502')
    expect(row.textContent).toContain('Error: Bad Gateway')
    expect(row.textContent).toContain('at fetchUpstream (llm.ts:44)')
    expect(row.querySelector('[aria-expanded]')).toBeNull()

    fireEvent.click(screen.getByLabelText('查看日志详情 1'))
    expect(onInspect).toHaveBeenCalledWith(entry)
  })

  it('clears both hydrated history and live logs via clearedAtSeq, keeps showing newer seq logs, and restores history', async () => {
    const initialLogs: readonly ControlPlaneLogEntry[] = [
      {
        seq: 1,
        timestamp: SAMPLE_TIMESTAMP_MS - TWO_SECONDS_MS,
        level: 'info',
        scope: 'config',
        message: 'Old boot log from 03:15',
      },
      {
        seq: 2,
        timestamp: SAMPLE_TIMESTAMP_MS - ONE_SECOND_MS,
        level: 'warn',
        scope: 'webui',
        message: 'Stale warning entry',
      },
    ]

    useStudioStore.setState({
      liveLogs: [
        {
          seq: 3,
          timestamp: SAMPLE_TIMESTAMP_MS,
          level: 'info',
          scope: 'agent',
          message: 'Live message before clear',
        },
      ],
    })

    let fetchCount = 0
    const rpcClient = createLogsStubRpc(initialLogs, {
      latestSeq: 2,
      onFetch: () => {
        fetchCount += 1
      },
    })

    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)

    await waitFor(() => expect(screen.getByText('3 条')).toBeTruthy())
    expect(screen.getByTestId('log-row-1')).toBeTruthy()
    expect(screen.getByTestId('log-row-3')).toBeTruthy()

    fireEvent.click(screen.getByText('清屏'))

    expect(useStudioStore.getState().liveLogs).toEqual([])
    expect(screen.getByText('0 条')).toBeTruthy()
    expect(screen.getByText('已清屏，等待新日志输出…')).toBeTruthy()
    expect(screen.queryByTestId('log-row-1')).toBeNull()

    // Refresh must preserve clearedAtSeq so boot logs do not jump back unexpectedly.
    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(fetchCount).toBe(EXPECTED_REFRESH_FETCH_COUNT))
    expect(screen.getByText('0 条')).toBeTruthy()

    // Subsequent higher-seq live log arrives immediately after clear.
    act(() => {
      useStudioStore.getState().appendLiveLogs([
        {
          seq: 4,
          timestamp: SAMPLE_TIMESTAMP_MS + ONE_SECOND_MS,
          level: 'info',
          scope: 'webui',
          message: 'Fresh live log after clear',
        },
      ])
    })

    await waitFor(() => expect(screen.getByText('1 条')).toBeTruthy())
    expect(screen.getByTestId('log-row-4').textContent).toContain('Fresh live log after clear')
    expect(screen.queryByTestId('log-row-1')).toBeNull()

    // Restoring history reveals earlier entries again.
    fireEvent.click(screen.getByText('恢复历史'))
    await waitFor(() => expect(screen.getByText('3 条')).toBeTruthy())
    expect(screen.getByTestId('log-row-1')).toBeTruthy()
    expect(screen.getByTestId('log-row-4')).toBeTruthy()
  })

  it('filters by level, scope, keyword/traceId and copies formatted console output', async () => {
    const writeTextSpy = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    })

    const initialLogs: readonly ControlPlaneLogEntry[] = [
      {
        seq: 1,
        timestamp: SAMPLE_TIMESTAMP_MS,
        level: 'info',
        scope: 'webui',
        message: 'Server listening',
        traceId: 'trace-alpha',
      },
      {
        seq: 2,
        timestamp: SAMPLE_TIMESTAMP_MS + ONE_SECOND_MS,
        level: 'error',
        scope: 'agent',
        message: 'Model call failed',
        traceId: 'trace-beta',
      },
      {
        seq: 3,
        timestamp: SAMPLE_TIMESTAMP_MS + TWO_SECONDS_MS,
        level: 'warn',
        scope: 'agent',
        message: 'Token budget near limit',
        traceId: 'trace-gamma',
      },
    ]

    const rpcClient = createLogsStubRpc(initialLogs, { latestSeq: 3 })

    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)
    await waitFor(() => expect(screen.getByText('3 条')).toBeTruthy())

    const levelFilterSelect = screen.getByLabelText('日志级别过滤')
    selectStudioOption(levelFilterSelect, 'error')
    expect(screen.getByText('1 条')).toBeTruthy()
    expect(screen.getByTestId('log-row-2')).toBeTruthy()

    selectStudioOption(levelFilterSelect, 'all')
    selectStudioOption(screen.getByLabelText('模块筛选'), 'agent')
    expect(screen.getByText('2 条')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('筛选日志关键字或 traceId'), {
      target: { value: 'trace-gamma' },
    })
    expect(screen.getByText('1 条')).toBeTruthy()

    fireEvent.click(screen.getByText('复制输出'))
    await waitFor(() => expect(writeTextSpy).toHaveBeenCalledTimes(1))
    expect(writeTextSpy.mock.calls[0]?.[0]).toContain(
      '12-21 20:42:10.142 WARN  [agent] Token budget near limit',
    )
    expect(writeTextSpy.mock.calls[0]?.[0]).toContain('traceId=trace-gamma')
    expect(
      useStudioStore.getState().toasts.some((toast) => toast.message === '已复制 1 条日志'),
    ).toBe(true)
  })

  it('pauses auto-follow when scrolling up and displays jump-to-latest pill with unread count', async () => {
    const initialLogs: readonly ControlPlaneLogEntry[] = [
      {
        seq: 1,
        timestamp: SAMPLE_TIMESTAMP_MS,
        level: 'info',
        scope: 'webui',
        message: 'Initial line',
      },
    ]

    const rpcClient = createLogsStubRpc(initialLogs, { latestSeq: 1 })

    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)
    await screen.findByTestId('log-row-1')

    const logViewport = screen.getByRole('log', { name: '控制台日志流' })
    Object.defineProperty(logViewport, 'scrollHeight', {
      value: MOCK_SCROLL_HEIGHT_PX,
      configurable: true,
    })
    Object.defineProperty(logViewport, 'scrollTop', {
      value: INITIAL_SCROLL_TOP_PX,
      writable: true,
      configurable: true,
    })

    fireEvent.scroll(logViewport)

    const jumpPill = await screen.findByTestId('jump-to-latest-logs')
    expect(jumpPill.textContent).toContain('跳至最新日志')

    act(() => {
      useStudioStore.getState().appendLiveLogs([
        {
          seq: 2,
          timestamp: SAMPLE_TIMESTAMP_MS + ONE_SECOND_MS,
          level: 'info',
          scope: 'webui',
          message: 'New unread line',
        },
      ])
    })

    await waitFor(() => expect(jumpPill.textContent).toContain('1'))

    fireEvent.click(jumpPill)
    await waitFor(() => expect(screen.queryByTestId('jump-to-latest-logs')).toBeNull())
  })

  it('W05: replaces old-process logs and resets clearedAtSeq when serverEpoch changes', async () => {
    const queryClient = createTestQueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const store = createStudioStore()
    const mockWs = createMockWsSocket()
    const wsClient = createControlPlaneWsClient({
      url: TEST_WS_URL,
      queryClient,
      store,
      socketFactory: () => mockWs.socket,
    })

    wsClient.connect()
    mockWs.emitOpen()
    mockWs.emitServerFrame({
      type: 'baseline',
      serverEpoch: FIRST_SERVER_EPOCH,
      clientBuildHash: TEST_CLIENT_BUILD_HASH,
      currentSeq: OLD_EPOCH_CURRENT_SEQ,
      baseline: createMockBaselinePayload([
        {
          seq: OLD_EPOCH_LOG_SEQ,
          timestamp: SAMPLE_TIMESTAMP_MS,
          level: 'info',
          scope: 'webui',
          message: 'Old epoch log 1001',
        },
      ]),
    })

    expect(store.getState().liveLogs.map((entry) => entry.seq)).toEqual([OLD_EPOCH_LOG_SEQ])

    mockWs.emitServerFrame({
      type: 'baseline_required',
      reason: 'epoch_changed',
      serverEpoch: SECOND_SERVER_EPOCH,
      clientBuildHash: TEST_CLIENT_BUILD_HASH,
      currentSeq: NEW_EPOCH_CURRENT_SEQ,
      baseline: createMockBaselinePayload([
        {
          seq: NEW_EPOCH_LOG_SEQ,
          timestamp: SAMPLE_TIMESTAMP_MS + ONE_SECOND_MS,
          level: 'info',
          scope: 'webui',
          message: 'New epoch log 1',
        },
      ]),
    })

    expect(store.getState().liveLogs.map((entry) => entry.seq)).toEqual([NEW_EPOCH_LOG_SEQ])
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.diagnosticsLogs })
    wsClient.disconnect()

    // UI clearedAtSeq reset on serverEpoch change.
    useStudioStore.setState({
      serverEpoch: FIRST_SERVER_EPOCH,
      liveLogs: [
        {
          seq: OLD_EPOCH_LOG_SEQ,
          timestamp: SAMPLE_TIMESTAMP_MS,
          level: 'info',
          scope: 'webui',
          message: 'Before clear in epoch-1',
        },
      ],
    })
    const rpcClient = createLogsStubRpc([], { latestSeq: OLD_EPOCH_LOG_SEQ })
    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)
    await screen.findByTestId(`log-row-${String(OLD_EPOCH_LOG_SEQ)}`)

    fireEvent.click(screen.getByText('清屏'))
    expect(screen.getByText('0 条')).toBeTruthy()

    act(() => {
      useStudioStore.setState({
        serverEpoch: SECOND_SERVER_EPOCH,
        liveLogs: [
          {
            seq: NEW_EPOCH_LOG_SEQ,
            timestamp: SAMPLE_TIMESTAMP_MS + TWO_SECONDS_MS,
            level: 'info',
            scope: 'webui',
            message: 'Restarted server log seq 1',
          },
        ],
      })
    })

    const restartedRow = await screen.findByTestId(`log-row-${String(NEW_EPOCH_LOG_SEQ)}`)
    expect(restartedRow.textContent).toContain('Restarted server log seq 1')
  })
})
