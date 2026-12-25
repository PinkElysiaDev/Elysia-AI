// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  FilterExplainNode,
  FilterNode,
  WsServerFrame,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type JSX, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { DryRunPanel } from '../src/components/DryRunPanel.tsx'
import { JsoncEditor } from '../src/components/JsoncEditor.tsx'
import { RuleBuilder } from '../src/components/RuleBuilder.tsx'
import { StudioPage, StudioShell } from '../src/components/StudioShell.tsx'
import {
  type FilterEditorGroupNode,
  hydrateEditorTree,
  parseBulkChipTokens,
  serializeEditorTreeToAst,
} from '../src/lib/filter-model.ts'
import {
  type ControlPlaneRpcClient,
  createRpcClient,
  isConfigConflictError,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../src/lib/rpc-client.ts'
import { createStudioStore } from '../src/lib/store.ts'
import { createControlPlaneWsClient, type WebSocketLike } from '../src/lib/ws-client.ts'
import { AgentWorkspacePage as ChatPage } from '../src/pages/AgentWorkspacePage.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const FIFTY_RULE_COUNT = 50
const DELETE_INDEX_TWELFTH = 11
const EDIT_TARGET_ORIGINAL_INDEX = 39
const RECONNECT_FIRST_BACKOFF_MS = 600
const SOCKET_OPEN_STATE = 1
const SOCKET_CLOSED_STATE = 3
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const DEFAULT_TEST_PRINCIPAL = {
  id: 'u1',
  username: 'admin',
  role: 'owner',
  authMode: 'cookie',
} as const

function createStubRpcClient(options: {
  readonly call: ControlPlaneRpcClient['call']
  readonly isAuthenticated?: () => boolean
  readonly onLogin?: () => void
}): ControlPlaneRpcClient {
  const resolveAuth = options.isAuthenticated ?? (() => true)
  return {
    call: options.call,
    getAuthStatus: async () => {
      const isAuthenticated = resolveAuth()
      return {
        authMode: 'token',
        isBootstrapPending: false,
        isAuthenticated,
        principal: isAuthenticated ? DEFAULT_TEST_PRINCIPAL : null,
      }
    },
    login: async () => {
      options.onLogin?.()
      return { principal: DEFAULT_TEST_PRINCIPAL }
    },
    logout: async () => undefined,
    getManifest: async () => ({
      apiVersion: 1,
      serverEpoch: 'e1',
      clientBuildHash: 'h1',
      principalRole: 'owner',
      methods: [],
      slots: [],
      mcpApps: [],
    }),
  }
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

  close(): void {
    if (this.readyState === SOCKET_CLOSED_STATE) return
    this.readyState = SOCKET_CLOSED_STATE
    this.onclose?.(new Event('close') as CloseEvent)
  }

  emitOpen(): void {
    this.readyState = SOCKET_OPEN_STATE
    this.onopen?.(new Event('open'))
  }

  emitServerFrame(frame: WsServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>)
  }
}

function buildFiftyRuleAst(): FilterNode {
  const children: FilterNode[] = Array.from({ length: FIFTY_RULE_COUNT }, (_, index) => ({
    op: 'eq',
    field: 'guildId',
    value: `guild_${String(index + 1).padStart(3, '0')}`,
  }))
  return { op: 'and', children }
}

function RuleBuilderHarness(props: {
  readonly initialAst: FilterNode
  readonly onSave: (ast: FilterNode) => void
}): JSX.Element {
  const [tree, setTree] = useState<FilterEditorGroupNode>(() => hydrateEditorTree(props.initialAst))
  return <RuleBuilder tree={tree} onChange={setTree} onSave={props.onSave} />
}

function DryRunTestHarness(props: { readonly ast: FilterNode }): JSX.Element {
  const [tree, setTree] = useState<FilterEditorGroupNode>(() => hydrateEditorTree(props.ast))
  const [explainTree, setExplainTree] = useState<FilterExplainNode | null>(null)
  return (
    <div>
      <RuleBuilder tree={tree} onChange={setTree} explainTree={explainTree} />
      <DryRunPanel ast={props.ast} onExplainResult={setExplainTree} />
    </div>
  )
}

function WsResilienceHarness(props: {
  readonly store: ReturnType<typeof createStudioStore>
  readonly queryClient: QueryClient
  readonly onApplyBuildUpdate: () => void
}): JSX.Element {
  const wsStatus = props.store((state) => state.wsStatus)
  const lastSeq = props.store((state) => state.lastSeq)
  const nextRetryMs = props.store((state) => state.nextRetryMs)
  const hasBuildUpdate = props.store((state) => state.hasBuildUpdate)
  return (
    <QueryClientProvider client={props.queryClient}>
      <StudioShell
        activePage={StudioPage.CONFIG}
        onSelectPage={() => undefined}
        theme="light"
        onToggleTheme={() => undefined}
        isSidebarCollapsed={false}
        onToggleSidebar={() => undefined}
        wsStatus={wsStatus}
        lastSeq={lastSeq}
        nextRetryMs={nextRetryMs}
        hasBuildUpdate={hasBuildUpdate}
        onApplyBuildUpdate={props.onApplyBuildUpdate}
        pendingApprovalCount={0}
        onOpenCommandPalette={() => undefined}
        isInspectorOpen={false}
        inspectorTitle="Inspector"
        onToggleInspector={() => undefined}
      >
        <JsoncEditor
          snapshot={{
            rev: 1,
            snapshotHash: 'snap-1',
            rawJsonc: '{ // comment\n  "database": { "url": "sqlite://./a.db" }\n}',
            data: { database: { url: 'sqlite://./a.db' } },
            secretKeys: [],
          }}
        />
      </StudioShell>
    </QueryClientProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RuleBuilder (E2E-01: 50-item stability, Tag Chips paste, zero {} leakage)', () => {
  it('deletes item #12 and edits item #40 in a 50-item list with zero index shift or value corruption', () => {
    const initialAst = buildFiftyRuleAst()
    const savedResults: FilterNode[] = []

    render(<RuleBuilderHarness initialAst={initialAst} onSave={(ast) => savedResults.push(ast)} />)

    const initialValueInputs = screen.getAllByLabelText('条件值') as HTMLInputElement[]
    expect(initialValueInputs).toHaveLength(FIFTY_RULE_COUNT)
    expect(initialValueInputs[DELETE_INDEX_TWELFTH]?.value).toBe('guild_012')

    const deleteButtons = screen.getAllByLabelText('删除条件')
    const deleteTwelfth = deleteButtons[DELETE_INDEX_TWELFTH]
    expect(deleteTwelfth).toBeDefined()
    if (deleteTwelfth) fireEvent.click(deleteTwelfth)

    const afterDeleteInputs = screen.getAllByLabelText('条件值') as HTMLInputElement[]
    expect(afterDeleteInputs).toHaveLength(FIFTY_RULE_COUNT - 1)
    expect(afterDeleteInputs.map((input) => input.value)).not.toContain('guild_012')
    const shiftedIndex = EDIT_TARGET_ORIGINAL_INDEX - 1
    expect(afterDeleteInputs[shiftedIndex]?.value).toBe('guild_040')

    const fieldSelects = screen.getAllByLabelText('条件字段') as HTMLButtonElement[]
    const targetFieldSelect = fieldSelects[shiftedIndex]
    expect(targetFieldSelect).toBeDefined()
    if (targetFieldSelect) {
      selectStudioOption(targetFieldSelect, 'userId')
    }

    const updatedValueInputs = screen.getAllByLabelText('条件值') as HTMLInputElement[]
    const targetValueInput = updatedValueInputs[shiftedIndex]
    expect(targetValueInput).toBeDefined()
    if (targetValueInput) {
      fireEvent.change(targetValueInput, { target: { value: 'u_vip_40' } })
    }

    fireEvent.click(screen.getByText('保存规则'))
    expect(savedResults).toHaveLength(1)

    const serialized = savedResults[0]
    expect(serialized?.op).toBe('and')
    if (serialized?.op === 'and') {
      expect(serialized.children).toHaveLength(FIFTY_RULE_COUNT - 1)
      expect(serialized.children[0]).toEqual({ op: 'eq', field: 'guildId', value: 'guild_001' })
      expect(serialized.children[DELETE_INDEX_TWELFTH]).toEqual({
        op: 'eq',
        field: 'guildId',
        value: 'guild_013',
      })
      expect(serialized.children[shiftedIndex]).toEqual({
        op: 'eq',
        field: 'userId',
        value: 'u_vip_40',
      })
      expect(serialized.children[FIFTY_RULE_COUNT - 2]).toEqual({
        op: 'eq',
        field: 'guildId',
        value: 'guild_050',
      })
    }
  })

  it('batch-pastes mixed commas/Chinese commas/newlines/spaces into a single string-coerced `in` node', () => {
    const pastedPayload = '10086, 10001，9007199254740993123\n10086  10002;10003；10001\r\n  10004 '
    const parsed = parseBulkChipTokens(pastedPayload, [])
    expect(parsed.added).toEqual([
      '10086',
      '10001',
      '9007199254740993123',
      '10002',
      '10003',
      '10004',
    ])
    expect(parsed.duplicates).toEqual(['10086', '10001'])

    const savedResults: FilterNode[] = []
    const baseAst: FilterNode = { op: 'in', field: 'guildId', values: ['999'] }

    render(<RuleBuilderHarness initialAst={baseAst} onSave={(ast) => savedResults.push(ast)} />)

    const chipInput = screen.getByLabelText('批量粘贴或输入集合项')
    fireEvent.paste(chipInput, {
      clipboardData: { getData: () => pastedPayload },
    })

    expect(screen.getByRole('status').textContent).toContain('已自动过滤 2 个重复项')
    fireEvent.click(screen.getByText('保存规则'))

    expect(savedResults).toHaveLength(1)
    expect(savedResults[0]).toEqual({
      op: 'and',
      children: [
        {
          op: 'in',
          field: 'guildId',
          values: ['999', '10086', '10001', '9007199254740993123', '10002', '10003', '10004'],
        },
      ],
    })
  })

  it('blocks saving incomplete draft rows and never emits empty `{}` AST nodes', () => {
    const onSave = vi.fn()
    const baseAst: FilterNode = { op: 'eq', field: 'platform', value: 'onebot' }

    render(<RuleBuilderHarness initialAst={baseAst} onSave={onSave} />)

    fireEvent.click(screen.getByText('添加条件'))
    fireEvent.click(screen.getByText('保存规则'))

    expect(onSave).toHaveBeenCalledTimes(0)
    expect(screen.getByTestId('rule-validation-error')).toBeTruthy()
    expect(document.querySelector('[aria-invalid="true"]')).toBeTruthy()

    const emptyTree = hydrateEditorTree(null)
    const serialized = serializeEditorTreeToAst(emptyTree)
    expect(serialized.isValid).toBe(false)
    if (!serialized.isValid) {
      expect(serialized.invalidUids.length).toBeGreaterThan(0)
    }
  })
})

describe('DryRunPanel (E2E-02: strict null DM isolation & per-node green/red/skipped highlight)', () => {
  it('highlights guildId == 10086 red on stranger DM (guildId: undefined) and marks short-circuited branches', () => {
    const ast: FilterNode = {
      op: 'and',
      children: [
        { op: 'eq', field: 'guildId', value: '10086' },
        { op: 'eq', field: 'platform', value: 'onebot' },
      ],
    }

    render(<DryRunTestHarness ast={ast} />)

    expect(screen.getByTestId('dry-run-verdict').textContent).toContain('放行')
    expect(document.querySelectorAll('[data-explain-status="matched"]').length).toBeGreaterThan(0)

    selectStudioOption(screen.getByLabelText('模拟 scene'), 'direct')

    expect(screen.getByTestId('dry-run-verdict').textContent).toContain('拦截')
    expect(document.querySelectorAll('[data-explain-status="unmatched"]').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('[data-explain-status="skipped"]').length).toBe(1)
    expect(document.body.textContent).toContain('缺失字段 guildId，严格返回 false')
  })
})

describe('ControlPlane WS & RPC resilience (E2E-03: draft preservation, zero reload, 409/503)', () => {
  it('preserves unsaved config drafts across WS disconnect, lastSeq replay, baseline_required, and build hash update with 0 reloads', async () => {
    vi.useFakeTimers()
    const sockets: FakeWebSocket[] = []
    const store = createStudioStore()
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const applyUpdateSpy = vi.fn()

    const wsClient = createControlPlaneWsClient({
      url: 'ws://127.0.0.1:5140/api/ws',
      queryClient,
      store,
      localBuildHash: 'hash-v1',
      socketFactory: () => {
        const socket = new FakeWebSocket()
        sockets.push(socket)
        return socket
      },
    })

    render(
      <WsResilienceHarness
        store={store}
        queryClient={queryClient}
        onApplyBuildUpdate={applyUpdateSpy}
      />,
    )
    act(() => wsClient.connect())
    expect(sockets).toHaveLength(1)

    act(() => {
      sockets[0]?.emitOpen()
      sockets[0]?.emitServerFrame({
        type: 'baseline',
        serverEpoch: 'epoch-1',
        clientBuildHash: 'hash-v1',
        currentSeq: 10,
        baseline: {
          configRevision: 1,
          fibers: [],
          bots: [],
          pendingApprovals: [],
          recentLogs: [],
        },
      })
    })
    expect(store.getState().wsStatus).toBe('connected')
    expect(store.getState().lastSeq).toBe(10)

    const dbUrlInput = screen.getByLabelText('database.url') as HTMLInputElement
    fireEvent.change(dbUrlInput, { target: { value: 'sqlite://./unsaved-draft.db' } })
    expect(dbUrlInput.value).toBe('sqlite://./unsaved-draft.db')

    act(() => {
      sockets[0]?.close()
    })
    expect(store.getState().wsStatus).toBe('reconnecting')
    expect(screen.getByTestId('ws-reconnect-banner')).toBeTruthy()
    expect((screen.getByLabelText('database.url') as HTMLInputElement).value).toBe(
      'sqlite://./unsaved-draft.db',
    )

    act(() => {
      vi.advanceTimersByTime(RECONNECT_FIRST_BACKOFF_MS)
    })
    expect(sockets).toHaveLength(2)

    act(() => {
      sockets[1]?.emitOpen()
    })
    expect(sockets[1]?.sentFrames[0]).toMatchObject({
      type: 'hello',
      lastSeq: 10,
      serverEpoch: 'epoch-1',
    })

    act(() => {
      sockets[1]?.emitServerFrame({
        type: 'baseline_required',
        reason: 'epoch_changed',
        serverEpoch: 'epoch-2',
        clientBuildHash: 'hash-v2',
        currentSeq: 25,
        baseline: {
          configRevision: 2,
          fibers: [],
          bots: [],
          pendingApprovals: [],
          recentLogs: [],
        },
      })
    })

    expect(store.getState().wsStatus).toBe('connected')
    expect(store.getState().lastSeq).toBe(25)
    expect(store.getState().hasBuildUpdate).toBe(true)
    expect(screen.getByTestId('build-update-banner')).toBeTruthy()
    expect(applyUpdateSpy).toHaveBeenCalledTimes(0)
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.configMasked })
    expect((screen.getByLabelText('database.url') as HTMLInputElement).value).toBe(
      'sqlite://./unsaved-draft.db',
    )

    wsClient.disconnect()
  })

  it('sends credentials: same-origin and classifies 409 CONFIG_CONFLICT and 503 KERNEL_SERVICE_UNAVAILABLE', async () => {
    const capturedInits: RequestInit[] = []
    const rpcClient = createRpcClient({
      fetchFn: async (input, init) => {
        if (init) capturedInits.push(init)
        const url = String(input)
        if (url.endsWith('/api/rpc/config/patch')) {
          return new Response(
            JSON.stringify({
              ok: false,
              requestId: 'req-409',
              error: {
                code: 'CONFIG_CONFLICT',
                message: 'Expected rev 1, current rev is 2',
                retryable: false,
              },
            }),
            { status: HTTP_STATUS_CONFLICT, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            ok: false,
            requestId: 'req-503',
            error: {
              code: 'KERNEL_SERVICE_UNAVAILABLE',
              message: 'Database service is reloading',
              retryable: true,
            },
          }),
          {
            status: HTTP_STATUS_SERVICE_UNAVAILABLE,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      },
    })

    await expect(
      rpcClient.call('config/patch', { expectedRev: 1, summary: 'test', edits: [] }),
    ).rejects.toSatisfy((error: unknown) => isConfigConflictError(error))

    await expect(rpcClient.call('explorer/tables', {})).rejects.toSatisfy(
      (error: unknown) => isServiceUnavailableError(error) && error.isRetryable,
    )

    expect(capturedInits).toHaveLength(2)
    expect(capturedInits.every((init) => init.credentials === 'same-origin')).toBe(true)
  })

  it('rejects cleared numeric filter input instead of coercing empty string to 0', () => {
    const onSave = vi.fn()
    const levelAst: FilterNode = { op: 'gte', field: 'principal.level', value: 100 }
    render(<RuleBuilderHarness initialAst={levelAst} onSave={onSave} />)

    const numberInput = screen.getByLabelText('条件数值') as HTMLInputElement
    expect(numberInput.value).toBe('100')

    fireEvent.change(numberInput, { target: { value: '' } })
    expect(numberInput.value).toBe('')

    fireEvent.click(screen.getByText('保存规则'))
    expect(onSave).toHaveBeenCalledTimes(0)
    expect(screen.getByTestId('rule-validation-error')).toBeTruthy()

    const blankEqResult = serializeEditorTreeToAst({
      _uid: 'root',
      op: 'and',
      isNegated: false,
      children: [{ _uid: 'leaf-1', op: 'eq', field: 'principal.level', value: '' }],
    })
    expect(blankEqResult.isValid).toBe(false)
  })

  it('reads/writes runtime.log.level, defaults DB URL to file:./data/elysia.db, and blocks empty patch edits', () => {
    const submittedPatches: unknown[] = []
    render(
      <JsoncEditor
        snapshot={{
          rev: 3,
          snapshotHash: 'snap-3',
          rawJsonc: '{}',
          data: { runtime: { log: { level: 'warn' } } },
          secretKeys: [],
        }}
        onSubmitPatch={(patchRequest) => submittedPatches.push(patchRequest)}
      />,
    )

    expect((screen.getByLabelText('database.url') as HTMLInputElement).value).toBe(
      'file:./data/elysia.db',
    )
    const logSelect = screen.getByLabelText('runtime.log.level') as HTMLButtonElement
    expect(logSelect.value).toBe('warn')

    const saveButton = screen.getByText('保存配置') as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    fireEvent.click(saveButton)
    expect(submittedPatches).toHaveLength(0)

    selectStudioOption(logSelect, 'debug')
    expect(saveButton.disabled).toBe(false)
    fireEvent.click(saveButton)

    expect(submittedPatches).toEqual([
      {
        expectedRev: 3,
        summary: 'WebUI Studio 配置更新',
        edits: [{ path: ['runtime', 'log', 'level'], value: 'debug' }],
        isDryRun: false,
      },
    ])
  })

  it('normalizes real approval.update WS frames keyed by approvalId (requested and resolved)', () => {
    const sockets: FakeWebSocket[] = []
    const store = createStudioStore()
    const wsClient = createControlPlaneWsClient({
      url: 'ws://127.0.0.1:5140/api/ws',
      store,
      socketFactory: () => {
        const socket = new FakeWebSocket()
        sockets.push(socket)
        return socket
      },
    })

    wsClient.connect()
    sockets[0]?.emitOpen()
    sockets[0]?.emitServerFrame({
      type: 'event',
      seq: 42,
      ts: 1000,
      topic: 'approval.update',
      payload: {
        kind: 'requested',
        event: {
          approvalId: 'apr-real-1',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          toolCallId: 'tc-1',
          toolName: 'shell.exec',
          normalizedArgs: { command: 'whoami' },
          riskLevel: 'high',
          requestedByUserId: 'u-1',
          expiresAt: 999_999,
          createdAt: 1000,
        },
      },
    })

    expect(store.getState().pendingApprovals).toHaveLength(1)
    expect(store.getState().pendingApprovals[0]).toMatchObject({
      id: 'apr-real-1',
      status: 'pending',
      toolName: 'shell.exec',
    })

    sockets[0]?.emitServerFrame({
      type: 'event',
      seq: 43,
      ts: 2000,
      topic: 'approval.update',
      payload: {
        kind: 'resolved',
        event: {
          approvalId: 'apr-real-1',
          status: 'approved',
          resolvedByUserId: 'u-admin',
          resolvedAt: 2000,
        },
      },
    })

    expect(store.getState().pendingApprovals).toHaveLength(0)
    wsClient.disconnect()
  })

  it('omits sessionId on first ChatPage submit so backend creates a real session, then reuses returned sessionId', async () => {
    const submitInputs: unknown[] = []
    const queryClient = new QueryClient()
    const mockRpcClient = createStubRpcClient({
      async call<TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
        input: BuiltinRpcContractMap[TKey]['input'],
      ): Promise<BuiltinRpcContractMap[TKey]['output']> {
        if (rpcKey === 'agent/listSessions') {
          return { items: [], nextCursor: null } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'approvals/list') {
          return { items: [] } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'agent/submitMessage') {
          submitInputs.push(input)
          return {
            sessionId: 'sess-created-99',
            turnId: 'turn-1',
            isQueued: false,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        if (rpcKey === 'agent/getThread') {
          return {
            session: {
              id: 'sess-created-99',
              conversationKey: 'webui:sess-created-99',
              platform: 'webui',
              botId: 'webui',
              channelId: 'webui',
              threadId: null,
              ownerUserId: 'owner',
              modelId: 'default',
              status: 'idle',
              lastSeq: 0,
              createdAt: 1,
              updatedAt: 1,
            },
            events: [],
            nextCursor: null,
          } as BuiltinRpcContractMap[TKey]['output']
        }
        throw new Error(`Unexpected RPC call: ${rpcKey}`)
      },
    })

    render(
      <QueryClientProvider client={queryClient}>
        <ChatPage rpcClient={mockRpcClient} />
      </QueryClientProvider>,
    )

    const composer = await screen.findByLabelText('对话输入框')
    fireEvent.change(composer, { target: { value: 'hello first turn' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(submitInputs).toHaveLength(1))
    expect(submitInputs[0]).toEqual({ text: 'hello first turn' })

    fireEvent.change(composer, { target: { value: 'follow up turn' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(submitInputs).toHaveLength(2))
    expect(submitInputs[1]).toEqual({ sessionId: 'sess-created-99', text: 'follow up turn' })
  })

  it('defers WS connection until authenticated and invalidates all protected queries after login', async () => {
    let isLoggedIn = false
    const sockets: FakeWebSocket[] = []
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    const mockRpcClient = createStubRpcClient({
      async call<TKey extends BuiltinRpcKey>(
        rpcKey: TKey,
      ): Promise<BuiltinRpcContractMap[TKey]['output']> {
        if (rpcKey === 'system/health') {
          return {
            status: 'ok',
            serverEpoch: 'e1',
            uptimeMs: 1000,
            services: { config: 'active', loader: 'active', db: 'active' },
            fibers: { active: 1, pending: 0, failed: 0 },
          } as BuiltinRpcContractMap[TKey]['output']
        }
        return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
      },
      isAuthenticated: () => isLoggedIn,
      onLogin: () => {
        isLoggedIn = true
      },
    })

    render(
      <App
        rpcClient={mockRpcClient}
        queryClient={queryClient}
        wsOptions={{
          socketFactory: () => {
            const socket = new FakeWebSocket()
            sockets.push(socket)
            return socket
          },
        }}
      />,
    )

    // Login dialog appears and WS has NOT connected while unauthenticated
    const tokenInput = await screen.findByLabelText('引导令牌或 API Token')
    expect(sockets).toHaveLength(0)

    fireEvent.change(tokenInput, { target: { value: 'bootstrap-token-xyz' } })
    fireEvent.click(screen.getByText('登录控制台'))

    await waitFor(() => expect(sockets).toHaveLength(1))
    expect(invalidateSpy).toHaveBeenCalledWith()
  })
})
