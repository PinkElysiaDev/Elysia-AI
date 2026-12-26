// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneApprovalItem,
  ControlPlaneInstalledPluginSummary,
  ControlPlaneMarketSearchItem,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioToaster } from '../src/components/ui/index.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { AgentWorkspacePage } from '../src/pages/AgentWorkspacePage.tsx'
import { PluginMarketPanel } from '../src/pages/PluginMarketPanel.tsx'
import { PluginsHubPage } from '../src/pages/PluginsHubPage.tsx'

const FIXED_TIME_MS = 1_760_000_000_000
const EVENT_STEP_MS = 100
const DEFAULT_APPROVAL_TTL_MS = 60_000
const SESSION_AGE_MS = 120_000
const DESKTOP_VIEWPORT_WIDTH_PX = 1440
const SEARCH_DEBOUNCE_MS = 300
const HTTP_SERVICE_UNAVAILABLE = 503
const DEFAULT_MODEL_ID = 'openai/gpt-4o'
const ONEBOT_CONVERSATION_KEY = 'onebot:group:10086'
const QQ_CONVERSATION_KEY = 'qq:group:20088'

const TEST_OWNER_PRINCIPAL = {
  id: 'owner-1',
  username: 'owner',
  role: 'owner',
  authMode: 'token',
} as const

const INITIAL_WINDOW_WIDTH = window.innerWidth

function setViewportWidth(widthPx: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: widthPx,
  })
}

async function flushTimers(delayMs = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(delayMs)
  })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setViewportWidth(INITIAL_WINDOW_WIDTH)
  useStudioStore.setState({
    pendingApprovals: [],
    liveAgentEventsBySession: {},
    streamingDraftsBySession: {},
    pluginInstallLogs: [],
    pluginsHubTab: 'all',
    toasts: [],
  })
})

function renderWithProviders(element: JSX.Element) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const wrapWithProviders = (node: JSX.Element): JSX.Element => (
    <QueryClientProvider client={queryClient}>
      {node}
      <StudioToaster />
    </QueryClientProvider>
  )
  const view = render(wrapWithProviders(element))
  return {
    rerender: (nextElement: JSX.Element) => view.rerender(wrapWithProviders(nextElement)),
  }
}

function createRpcStub(
  handler: <TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
  ) => Promise<BuiltinRpcContractMap[TKey]['output']>,
): ControlPlaneRpcClient {
  return {
    call: handler,
    getAuthStatus: async () => ({
      authMode: 'token',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: TEST_OWNER_PRINCIPAL,
    }),
    login: async () => ({
      principal: TEST_OWNER_PRINCIPAL,
    }),
    logout: async () => undefined,
    getManifest: async () =>
      ({
        apiVersion: 1,
        serverEpoch: 'epoch-1',
        clientBuildHash: 'test-build',
        principalRole: 'owner',
        methods: [],
        slots: [],
        navPages: [],
        mcpApps: [],
      }) satisfies RpcManifest,
  }
}

function createApproval(
  overrides: Partial<ControlPlaneApprovalItem> & { readonly id: string; readonly toolName: string },
): ControlPlaneApprovalItem {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    toolCallId: 'tc-1',
    normalizedArgs: { path: '/tmp/example.txt', dryRun: false },
    riskLevel: 'high',
    requestedByUserId: 'user-1',
    status: 'pending',
    resolvedByUserId: null,
    expiresAt: FIXED_TIME_MS + DEFAULT_APPROVAL_TTL_MS,
    createdAt: FIXED_TIME_MS,
    resolvedAt: null,
    ...overrides,
  }
}

function createSessionSummary(overrides: {
  readonly id: string
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly lastSeq: number
}): ControlPlaneAgentSessionSummary {
  return {
    threadId: null,
    ownerUserId: null,
    modelId: DEFAULT_MODEL_ID,
    status: 'active',
    createdAt: FIXED_TIME_MS,
    updatedAt: Date.now() - SESSION_AGE_MS,
    ...overrides,
  }
}

describe('AgentWorkspacePage Round 10 purification & ergonomics', () => {
  it('renders clean empty lattice state, purified timeline without raw labels/JSON dumps, and paired tool collapse', async () => {
    const events: readonly ControlPlaneAgentEventItem[] = [
      {
        sessionId: 'sess-clean',
        seq: 1,
        turnId: 'turn-1',
        stepId: null,
        type: 'turn.started',
        surface: 'ephemeral',
        payload: { internalMarker: 'should-not-dump-json' },
        createdAt: FIXED_TIME_MS,
      },
      {
        sessionId: 'sess-clean',
        seq: 2,
        turnId: 'turn-1',
        stepId: null,
        type: 'user.message',
        surface: 'append',
        payload: { text: '帮我查一下当前时间' },
        createdAt: FIXED_TIME_MS + EVENT_STEP_MS,
      },
      {
        sessionId: 'sess-clean',
        seq: 3,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'tool.call',
        surface: 'append',
        payload: {
          toolCallId: 'call-time-1',
          toolName: 'core.time',
          input: { timezone: 'Asia/Shanghai' },
        },
        createdAt: FIXED_TIME_MS + EVENT_STEP_MS * 2,
      },
      {
        sessionId: 'sess-clean',
        seq: 4,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'tool.result',
        surface: 'append',
        payload: {
          toolCallId: 'call-time-1',
          toolName: 'core.time',
          ok: true,
          content: [{ type: 'text', text: '2026-12-20 20:00:00' }],
        },
        createdAt: FIXED_TIME_MS + EVENT_STEP_MS * 3,
      },
      {
        sessionId: 'sess-clean',
        seq: 5,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: 'assistant.message',
        surface: 'append',
        payload: {
          content: [
            { type: 'thinking', thinking: '用户需要当前时间，直接回复工具查询结果。' },
            { type: 'text', text: '现在是 2026-12-20 20:00:00。' },
          ],
        },
        createdAt: FIXED_TIME_MS + EVENT_STEP_MS * 4,
      },
    ]

    const rpcClient = createRpcStub(async <TKey extends BuiltinRpcKey>(rpcKey: TKey) => {
      if (rpcKey === 'agent/getThread') {
        return {
          session: { id: 'sess-clean' },
          events,
          nextCursor: null,
        } as unknown as BuiltinRpcContractMap[TKey]['output']
      }
      return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
    })

    const { rerender } = renderWithProviders(<AgentWorkspacePage rpcClient={rpcClient} />)

    expect(await screen.findByText('今天想做点什么？')).toBeTruthy()
    expect(document.querySelector('.studio-lattice')).toBeNull()

    rerender(<AgentWorkspacePage rpcClient={rpcClient} initialSessionId="sess-clean" />)

    expect(await screen.findByText('帮我查一下当前时间')).toBeTruthy()
    expect(screen.getByText('现在是 2026-12-20 20:00:00。')).toBeTruthy()
    expect(document.body.textContent).not.toContain('user.message #')
    expect(document.body.textContent).not.toContain('should-not-dump-json')

    const toolToggle = screen.getByRole('button', { name: /调用工具 core\.time/ })
    expect(toolToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toolToggle)
    expect(toolToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/Asia\/Shanghai/)).toBeTruthy()
    expect(screen.getByText('2026-12-20 20:00:00')).toBeTruthy()

    const thinkingToggle = screen.getByRole('button', { name: '思考过程' })
    expect(thinkingToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(thinkingToggle)
    expect(thinkingToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('用户需要当前时间，直接回复工具查询结果。')).toBeTruthy()
  })

  it('merges live + queried approvals by id (live wins), opens SlideOver args, and cancels active turn', async () => {
    const cancelCalls: BuiltinRpcContractMap['agent/cancelTurn']['input'][] = []

    const liveOverride = createApproval({
      id: 'apr-shared',
      toolName: 'shell.exec',
      normalizedArgs: { command: 'echo live-wins' },
      riskLevel: 'high',
    })
    const queriedStale = createApproval({
      id: 'apr-shared',
      toolName: 'shell.exec',
      normalizedArgs: { command: 'echo stale-queried' },
      riskLevel: 'high',
    })
    const queriedExtra = createApproval({
      id: 'apr-extra',
      toolName: 'files.write',
      normalizedArgs: { target: 'README.md' },
      riskLevel: 'medium',
    })

    useStudioStore.setState({
      pendingApprovals: [liveOverride],
      streamingDraftsBySession: {
        'sess-stream': [
          {
            sessionId: 'sess-stream',
            turnId: 'turn-stream-1',
            stepId: 'step-1',
            text: '正在写入',
            thinking: '检查文件权限',
            isComplete: false,
            updatedAt: FIXED_TIME_MS,
          },
        ],
      },
    })

    const rpcClient = createRpcStub(
      async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ) => {
        if (rpcKey === 'approvals/list') {
          return {
            items: [queriedStale, queriedExtra],
            nextCursor: null,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'agent/cancelTurn') {
          cancelCalls.push(input as BuiltinRpcContractMap['agent/cancelTurn']['input'])
          return {
            turnId: 'turn-stream-1',
            isCancelled: true,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'agent/getThread') {
          return {
            session: { id: 'sess-stream' },
            events: [],
            nextCursor: null,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
    )

    renderWithProviders(<AgentWorkspacePage rpcClient={rpcClient} initialSessionId="sess-stream" />)

    expect(await screen.findByText('待审批 2')).toBeTruthy()

    const sharedCard = screen.getByTestId('approval-card-apr-shared')
    fireEvent.click(within(sharedCard).getByRole('button', { name: '查看完整参数' }))

    const slideOver = await screen.findByTestId('approval-args-slide-over')
    expect(slideOver.textContent).toContain('echo live-wins')
    expect(slideOver.textContent).not.toContain('echo stale-queried')

    fireEvent.click(within(slideOver).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByTestId('approval-args-slide-over')).toBeNull())

    const composerInput = screen.getByLabelText('对话输入框')
    expect(composerInput.getAttribute('placeholder')).toBe(
      '随时提问，支持粘贴/拖拽图片与文件，输入 @ 引用上下文，/ 快捷操作',
    )
    fireEvent.focus(composerInput)
    expect(screen.getByTestId('agent-composer-dock').getAttribute('data-active')).toBe('true')
    fireEvent.blur(composerInput)
    expect(screen.getByTestId('agent-composer-dock').getAttribute('data-active')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(cancelCalls).toEqual([{ turnId: 'turn-stream-1' }]))
  })

  it('defaults session rail open on >=1280px, formats friendly session titles/platforms, and simplifies DB offline copy', async () => {
    setViewportWidth(DESKTOP_VIEWPORT_WIDTH_PX)

    const sessions: readonly ControlPlaneAgentSessionSummary[] = [
      createSessionSummary({
        id: 'sess-1',
        conversationKey: ONEBOT_CONVERSATION_KEY,
        platform: 'onebot',
        botId: 'bot-1',
        channelId: '10086',
        lastSeq: 2,
      }),
      createSessionSummary({
        id: 'sess-2',
        conversationKey: QQ_CONVERSATION_KEY,
        platform: 'qq',
        botId: 'bot-qq',
        channelId: '20088',
        lastSeq: 1,
      }),
    ]

    let shouldFailDb = false
    const rpcClient = createRpcStub(async <TKey extends BuiltinRpcKey>(rpcKey: TKey) => {
      if (rpcKey === 'agent/listSessions') {
        if (shouldFailDb) {
          throw new RpcClientError({
            status: HTTP_SERVICE_UNAVAILABLE,
            code: 'KERNEL_SERVICE_UNAVAILABLE',
            message: 'db offline',
            isRetryable: true,
          })
        }
        return {
          items: sessions,
          nextCursor: null,
        } as unknown as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'agent/getThread') {
        return {
          session: sessions[0],
          events: [
            {
              sessionId: 'sess-1',
              seq: 1,
              turnId: 't-1',
              stepId: null,
              type: 'user.message',
              surface: 'append',
              payload: { text: '请帮我整理本周群聊摘要' },
              createdAt: FIXED_TIME_MS,
            },
          ],
          nextCursor: null,
        } as unknown as BuiltinRpcContractMap[TKey]['output']
      }
      return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
    })

    renderWithProviders(<AgentWorkspacePage rpcClient={rpcClient} />)

    expect(screen.getByRole('button', { name: '会话历史' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    const sessionRow = await screen.findByTitle(ONEBOT_CONVERSATION_KEY)
    expect(sessionRow.textContent).toContain('新会话')
    expect(sessionRow.textContent).toContain('QQ')
    const qqSessionRow = await screen.findByTitle(QQ_CONVERSATION_KEY)
    expect(qqSessionRow.textContent).toContain('QQ 官方')

    fireEvent.click(sessionRow)
    expect(await screen.findByTitle(ONEBOT_CONVERSATION_KEY)).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTitle(ONEBOT_CONVERSATION_KEY).textContent).toContain(
        '请帮我整理本周群聊摘要',
      )
    })

    cleanup()
    shouldFailDb = true
    renderWithProviders(<AgentWorkspacePage rpcClient={rpcClient} />)
    expect(await screen.findByText('历史记录暂时不可用，新的对话仍可正常进行。')).toBeTruthy()
  })
})

describe('PluginsHubPage & PluginMarketPanel Round 10 refinements', () => {
  it('makes the entire plugin card clickable while inner toggle stops propagation and drops fallback/schema pills', async () => {
    const openedPlugins: string[] = []
    const toggleCalls: BuiltinRpcContractMap['plugins/toggle']['input'][] = []

    const plugins: readonly ControlPlaneInstalledPluginSummary[] = [
      {
        packageName: '@elysia-ai/plugin-memory',
        version: '1.0.0',
        description: '',
        isInstalled: true,
        isOfficial: true,
        isProtected: false,
        manifest: {
          manifestVersion: 1,
          name: '@elysia-ai/plugin-memory',
          version: '1.0.0',
          kind: 'provider',
          category: 'agent',
          displayName: '长期记忆',
          description: '',
          bootStage: 'business',
          protected: false,
          reusable: false,
          ownedTables: [],
          services: { provide: [], inject: [], optional: [] },
          ui: { mode: 'schema', sandbox: 'inline-esm' },
        },
        entries: [
          {
            id: 'memory',
            plugin: '@elysia-ai/plugin-memory',
            enabled: true,
            required: false,
            config: {},
            status: 'active',
            epoch: 1,
            reloadCount: 0,
            updatedAt: FIXED_TIME_MS,
          },
        ],
      },
    ]

    const rpcClient = createRpcStub(
      async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ) => {
        if (rpcKey === 'plugins/catalog') {
          return {
            schemaVersion: 1,
            rev: 4,
            items: plugins,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'plugins/toggle') {
          toggleCalls.push(input as BuiltinRpcContractMap['plugins/toggle']['input'])
          return {
            id: 'memory',
            enabled: false,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [] } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
    )

    renderWithProviders(
      <PluginsHubPage
        rpcClient={rpcClient}
        isReadOnly={false}
        onOpenPluginPage={(packageName) => openedPlugins.push(packageName)}
      />,
    )

    const card = (await screen.findByText('长期记忆')).closest('[data-plugin-card]') as HTMLElement
    expect(card).toBeTruthy()
    expect(document.body.textContent).not.toContain('点击配置查看')
    expect(document.body.textContent).not.toContain('schema v1')

    fireEvent.click(within(card).getByRole('button', { name: '已启用' }))
    await waitFor(() => expect(toggleCalls).toEqual([{ id: 'memory', enabled: false }]))
    expect(openedPlugins).toHaveLength(0)
    expect(await screen.findByText('插件已停用')).toBeTruthy()

    fireEvent.click(within(card).getByRole('button', { name: '打开 长期记忆' }))
    expect(openedPlugins).toEqual(['@elysia-ai/plugin-memory'])
  })

  it('debounces market search by 300ms, clears query, renders displayName headline, and inspects details in SlideOver', async () => {
    vi.useFakeTimers()
    const queries: Array<string | undefined> = []

    const marketItems: readonly ControlPlaneMarketSearchItem[] = [
      {
        packageName: 'elysia-ai-plugin-weather-forecast',
        version: '0.4.2',
        description: '实时天气查询插件',
        keywords: [],
        isOfficial: false,
        isInstalled: false,
        configuredEntryCount: 0,
        category: 'tools',
      },
    ]

    const rpcClient = createRpcStub(
      async <TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ) => {
        if (rpcKey === 'plugins/marketSearch') {
          const searchInput = input as BuiltinRpcContractMap['plugins/marketSearch']['input']
          queries.push(searchInput.query)
          return {
            registry: undefined,
            items: marketItems,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'plugins/marketDetail') {
          return {
            detail: {
              packageName: 'elysia-ai-plugin-weather-forecast',
              latestVersion: '0.4.2',
              description: '提供全球城市实时天气查询',
              keywords: [],
              versions: ['0.4.2'],
              isOfficial: false,
              isInstalled: false,
              readmeExcerpt: '# Weather Forecast',
            },
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        return {} as BuiltinRpcContractMap[TKey]['output']
      },
    )

    renderWithProviders(
      <PluginMarketPanel
        rpcClient={rpcClient}
        isReadOnly={false}
        onOpenInstalledPlugin={() => undefined}
      />,
    )

    await flushTimers()

    expect(screen.getByText('正在选择最快的镜像…')).toBeTruthy()
    expect(screen.getByText('Weather Forecast')).toBeTruthy()
    expect(screen.getByText('elysia-ai-plugin-weather-forecast')).toBeTruthy()

    const searchBox = screen.getByLabelText('搜索插件市场')
    fireEvent.change(searchBox, { target: { value: 'weather' } })
    expect(queries).toEqual([undefined])

    await flushTimers(SEARCH_DEBOUNCE_MS)
    expect(queries).toEqual([undefined, 'weather'])

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))
    await flushTimers()
    expect((searchBox as HTMLInputElement).value).toBe('')
    expect(queries).toEqual([undefined, 'weather', undefined])

    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    await flushTimers()
    const drawer = screen.getByTestId('market-package-detail-drawer')
    expect(drawer.textContent).toContain('提供全球城市实时天气查询')
    expect(drawer.textContent).toContain('# Weather Forecast')
  })
})
