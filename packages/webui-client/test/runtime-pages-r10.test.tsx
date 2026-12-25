// @vitest-environment jsdom

import type {
  ControlPlaneAgentMemoryItem,
  ControlPlanePluginEntryView,
  ControlPlaneProjectedConfigSchema,
  McpAppManifestEntry,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsoncEditor } from '../src/components/JsoncEditor.tsx'
import { McpAppWorkspace } from '../src/components/McpAppWorkspace.tsx'
import { McpInspectorPanel } from '../src/components/McpInspectorPanel.tsx'
import { PluginScopeFilterPanel } from '../src/components/PluginScopeFilterPanel.tsx'
import { DynamicComboboxField } from '../src/components/schema-form/DynamicComboboxField.tsx'
import { SchemaForm } from '../src/components/schema-form/SchemaForm.tsx'
import { SecretVaultField } from '../src/components/schema-form/SecretVaultField.tsx'
import { StudioToaster } from '../src/components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { ChannelsPage } from '../src/pages/ChannelsPage.tsx'
import { ConfigPage } from '../src/pages/ConfigPage.tsx'
import { DashboardPage } from '../src/pages/DashboardPage.tsx'
import { FiltersPage } from '../src/pages/FiltersPage.tsx'
import { LogsPage } from '../src/pages/LogsPage.tsx'
import { MemoryPage } from '../src/pages/MemoryPage.tsx'
import { PermissionsPage } from '../src/pages/PermissionsPage.tsx'
import { readStudioSelectOptions, selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const SAMPLE_TIMESTAMP = 1_760_000_000_000
const INITIAL_POLICY_PRIORITY = 10
const DEFAULT_REVISION = 3
const LOG_VIEWPORT_WIDTH_PX = 800
const LOG_VIEWPORT_HEIGHT_PX = 480

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
}

function renderWithQueryClient(ui: JSX.Element): void {
  const queryClient = createTestQueryClient()
  render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

function createMockRpcClient(
  callHandler: (rpcKey: string, input: unknown) => Promise<unknown>,
  rawHandler?: (rpcKey: string, input: unknown) => Promise<unknown>,
): ControlPlaneRpcClient {
  return {
    getBaseUrl: () => '',
    getBasePath: () => '/',
    getToken: () => 'test-token',
    setToken: () => undefined,
    call: callHandler as ControlPlaneRpcClient['call'],
    callRaw: (rawHandler ?? (async () => ({}))) as ControlPlaneRpcClient['callRaw'],
    getManifest: async () =>
      ({
        version: '1.0',
        protocolVersion: '1.0',
        methods: [],
        mcpApps: [],
        slots: [],
        authRequired: false,
      }) as unknown as RpcManifest,
    uploadRaw: async () => ({}),
    onUnauthorized: () => undefined,
  } as unknown as ControlPlaneRpcClient
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useStudioStore.setState({
    toasts: [],
    isInspectorOpen: false,
    inspectorRecord: null,
    liveBots: {},
    liveLogs: [],
  })
})

describe('Track E2 Runtime Pages & Scope/Filter/MCP/SchemaForm Upgrades', () => {
  it('PluginScopeFilterPanel emits global toast with entry.id and leaves no duplicate role="status" (E2E-08)', async () => {
    const entry: ControlPlanePluginEntryView = {
      id: 'demo-scope',
      plugin: '@elysia-ai/plugin-demo',
      enabled: true,
      required: false,
      epoch: 1,
      reloadCount: 0,
      updatedAt: SAMPLE_TIMESTAMP,
      config: {},
      status: 'active',
    }
    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'filters/listChannelRules') {
        return { items: [] }
      }
      if (rpcKey === 'plugins/updateEntry') {
        return {
          rev: 2,
          snapshotHash: 'snap-2',
          level: 'L1',
          restartRequired: false,
          changedPointers: ['/plugins/demo-scope'],
          affectedEntryIds: ['demo-scope'],
          redactedPatch: [],
          reconciledAt: SAMPLE_TIMESTAMP,
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(
      <>
        <PluginScopeFilterPanel entry={entry} expectedRev={1} rpcClient={rpcClient} />
        <StudioToaster />
      </>,
    )

    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))
    selectStudioOption(screen.getByLabelText('条件字段'), 'guildId')
    selectStudioOption(screen.getByLabelText('操作符'), 'in')
    const bulkInput = screen.getByLabelText('批量粘贴或输入集合项')
    fireEvent.change(bulkInput, { target: { value: '10086, 20002' } })
    fireEvent.keyDown(bulkInput, { key: 'Enter', code: 'Enter' })
    fireEvent.click(screen.getByTestId('plugin-scope-save-btn'))

    await waitFor(() => {
      const statusElements = screen.getAllByRole('status')
      expect(statusElements).toHaveLength(1)
      expect(statusElements[0]?.textContent).toContain('demo-scope')
    })
  })

  it('FiltersPage populates plugin select from catalog and guards unsaved edits with ConfirmDialog', async () => {
    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'filters/listChannelRules') {
        return {
          items: [
            {
              id: 'rule-1',
              scopeType: 'guild',
              scopeId: '10086',
              pluginId: 'plugin-jukebox',
              enabled: true,
              filter: { op: 'eq', field: 'platform', value: 'onebot' },
              updatedBy: 'webui:owner',
              updatedAt: SAMPLE_TIMESTAMP,
            },
          ],
        }
      }
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: 1,
          schemaVersion: 2,
          items: [
            {
              manifest: { displayName: '点歌台' },
              entries: [{ id: 'plugin-jukebox' }],
            },
          ],
        }
      }
      if (rpcKey === 'filters/explain') {
        return {
          matched: true,
          elapsedUs: 5,
          tree: { op: 'eq', field: 'platform', matched: true },
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<FiltersPage rpcClient={rpcClient} />)

    const pluginSelect = (await screen.findByLabelText('插件条目 ID')) as HTMLButtonElement
    fireEvent.click(pluginSelect)
    await waitFor(() => {
      const controlsId = pluginSelect.getAttribute('aria-controls')
      const listbox = controlsId !== null ? document.getElementById(controlsId) : null
      const optionTexts = Array.from(listbox?.querySelectorAll('[role="option"]') ?? []).map(
        (option) => option.textContent ?? '',
      )
      expect(optionTexts.some((text) => text.includes('点歌台 · plugin-jukebox'))).toBe(true)
    })
    fireEvent.keyDown(pluginSelect, { key: 'Escape' })

    const scopeIdInput = screen.getByLabelText('作用域 ID') as HTMLInputElement
    fireEvent.change(scopeIdInput, { target: { value: '99999' } })

    fireEvent.click(screen.getByText('新建规则'))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(scopeIdInput.value).toBe('99999')

    fireEvent.click(screen.getByText('新建规则'))
    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    expect(scopeIdInput.value).toBe('')
  })

  it('PermissionsPage preserves draft on failed upsert and supports row edit prefill', async () => {
    let shouldFailUpsert = true
    const upsertedInputs: unknown[] = []
    const rpcClient = createMockRpcClient(async (rpcKey, input) => {
      if (rpcKey === 'permissions/getLevels') {
        return {
          rev: 2,
          snapshotHash: 'perm-snap-2',
          levels: [{ alias: 'admin', rank: 80, label: '管理员' }],
        }
      }
      if (rpcKey === 'permissions/listPolicies') {
        return {
          items: [
            {
              id: 'pol-1',
              subjectType: 'user',
              subjectId: 'u_alice',
              scopeType: 'guild',
              scopeId: 'onebot:10086',
              capability: 'plugin.jukebox.skip',
              effect: 'allow',
              priority: INITIAL_POLICY_PRIORITY,
              reason: 'VIP 切歌',
              createdAt: SAMPLE_TIMESTAMP,
              updatedAt: SAMPLE_TIMESTAMP,
              updatedBy: 'webui:owner',
            },
          ],
          nextCursor: null,
        }
      }
      if (rpcKey === 'permissions/upsertPolicy') {
        if (shouldFailUpsert) throw new Error('upsert failed')
        upsertedInputs.push(input)
        return {
          policy: {
            id: 'pol-1',
            subjectType: 'user',
            subjectId: 'u_alice',
            scopeType: 'guild',
            scopeId: '10086',
            capability: 'plugin.jukebox.skip',
            effect: 'allow',
            priority: 25,
            reason: 'VIP 切歌',
            createdAt: SAMPLE_TIMESTAMP,
            updatedAt: SAMPLE_TIMESTAMP,
            updatedBy: 'webui:owner',
          },
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<PermissionsPage rpcClient={rpcClient} />)
    await screen.findByText('plugin.jukebox.skip')

    const subjectInput = screen.getByLabelText('策略主体 ID') as HTMLInputElement
    const capabilityInput = screen.getByLabelText('能力标识') as HTMLInputElement
    fireEvent.change(subjectInput, { target: { value: 'u_draft' } })
    fireEvent.change(capabilityInput, { target: { value: 'agent.tool.write' } })
    fireEvent.click(screen.getByText('保存策略'))

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(subjectInput.value).toBe('u_draft')
    expect(capabilityInput.value).toBe('agent.tool.write')

    shouldFailUpsert = false
    fireEvent.click(screen.getByLabelText('编辑策略 pol-1'))
    expect(subjectInput.value).toBe('u_alice')
    expect(capabilityInput.value).toBe('plugin.jukebox.skip')
    fireEvent.change(screen.getByLabelText('策略优先级'), { target: { value: '25' } })
    fireEvent.click(screen.getByText('保存策略'))

    await waitFor(() => expect(upsertedInputs).toHaveLength(1))
    expect(upsertedInputs[0]).toMatchObject({
      subjectId: 'u_alice',
      capability: 'plugin.jukebox.skip',
      priority: 25,
    })
  })

  it('ChannelsPage renders online bot select and saves routing directly with toast', async () => {
    const updatedPayloads: unknown[] = []
    const rpcClient = createMockRpcClient(async (rpcKey, input) => {
      if (rpcKey === 'channels/listBots') {
        return {
          items: [
            {
              platform: 'onebot',
              botId: 'bot_alpha',
              selfName: 'Elysia Alpha',
              status: 'online',
              updatedAt: SAMPLE_TIMESTAMP,
              features: [],
            },
          ],
        }
      }
      if (rpcKey === 'channels/listChannels') {
        return {
          items: [
            {
              platform: 'onebot',
              channelId: 'group_10086',
              guildId: '10086',
              type: 'group',
              name: '测试群',
              locale: null,
              routingMode: 'mention-only',
              primaryBotId: null,
              updatedAt: SAMPLE_TIMESTAMP,
            },
          ],
          nextCursor: null,
        }
      }
      if (rpcKey === 'channels/getRoutingDiagnostics') {
        return { items: [] }
      }
      if (rpcKey === 'channels/updateRouting') {
        updatedPayloads.push(input)
        return {
          channel: {
            platform: 'onebot',
            channelId: 'group_10086',
            guildId: '10086',
            type: 'group',
            name: '测试群',
            locale: null,
            routingMode: 'primary-bot',
            primaryBotId: 'bot_alpha',
            updatedAt: SAMPLE_TIMESTAMP,
          },
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<ChannelsPage rpcClient={rpcClient} />)

    const botSelect = (await screen.findByLabelText(
      '频道 group_10086 主 Bot ID',
    )) as HTMLButtonElement
    expect(botSelect.getAttribute('role')).toBe('combobox')
    expect(readStudioSelectOptions(botSelect).some((option) => option.value === 'bot_alpha')).toBe(
      true,
    )

    selectStudioOption(screen.getByLabelText('频道 group_10086 路由模式'), 'primary-bot')
    selectStudioOption(botSelect, 'bot_alpha')
    fireEvent.click(screen.getByText('应用路由'))

    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()
    await waitFor(() => expect(updatedPayloads).toHaveLength(1))
    expect(useStudioStore.getState().toasts.some((toast) => toast.tone === 'success')).toBe(true)
  })

  it('MemoryPage displays Chinese page number, disables next when <20 items, hides raw IDs, and uses StudioModal', async () => {
    const records: ControlPlaneAgentMemoryItem[] = [
      {
        id: 'mem-raw-id-1',
        namespaceType: 'guild',
        namespaceId: '10086',
        category: 'preference',
        title: '主题偏好',
        content: '群友偏好使用夜间模式',
        visibility: 'public',
        confidence: 0.85,
        sourceSessionId: null,
        lastRecalledAt: null,
        createdAt: SAMPLE_TIMESTAMP,
        updatedAt: SAMPLE_TIMESTAMP,
      },
    ]
    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'agent/listMemories') {
        return {
          items: records,
          nextCursor: null,
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<MemoryPage rpcClient={rpcClient} />)

    const card = await screen.findByTestId('memory-card-mem-raw-id-1')
    expect(card.textContent).not.toContain('mem-raw-id-1')
    expect(card.textContent).toContain('85%')
    expect(screen.getByText('第 1 页')).toBeTruthy()
    expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    fireEvent.click(screen.getByText('新建记忆'))
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('DashboardPage routes failed plugin clicks to onOpenPluginWorkbench and active clicks to Inspector', async () => {
    const openWorkbenchSpy = vi.fn()
    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'system/health') {
        return {
          status: 'degraded',
          uptimeMs: 120_000,
          services: { config: 'active', agent: 'active' },
          fibers: { active: 1, pending: 0, failed: 1 },
          reconcileVersion: 1,
          serverEpoch: 1,
        }
      }
      if (rpcKey === 'diagnostics/plugins') {
        return {
          items: [
            {
              id: 'ok-entry',
              plugin: '@elysia-ai/plugin-ok',
              status: 'active',
              revision: 1,
              updatedAt: SAMPLE_TIMESTAMP,
            },
            {
              id: 'broken-entry',
              plugin: '@elysia-ai/plugin-broken',
              status: 'failed',
              lastError: 'Init failed',
              revision: 1,
              updatedAt: SAMPLE_TIMESTAMP,
            },
          ],
          nextCursor: null,
        }
      }
      if (rpcKey === 'llm/listModels') {
        return { items: [{ id: 'gpt-4o' }], defaultModel: 'gpt-4o' }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(
      <DashboardPage rpcClient={rpcClient} onOpenPluginWorkbench={openWorkbenchSpy} />,
    )

    const failedRow = await screen.findByTestId('dashboard-plugin-row-broken-entry')
    expect(failedRow.textContent).toContain('启动失败')
    expect(screen.getByTestId('dashboard-plugin-row-ok-entry').textContent).toContain('运行中')

    fireEvent.click(screen.getByTestId('dashboard-plugin-row-ok-entry'))
    expect(openWorkbenchSpy).not.toHaveBeenCalled()
    expect(useStudioStore.getState().isInspectorOpen).toBe(true)

    fireEvent.click(failedRow)
    expect(openWorkbenchSpy).toHaveBeenCalledWith('@elysia-ai/plugin-broken', 'broken-entry')
  })

  it('LogsPage renders inline console stream with ERROR level, trace metadata, and copies log text', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(LOG_VIEWPORT_HEIGHT_PX)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(LOG_VIEWPORT_HEIGHT_PX)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: LOG_VIEWPORT_WIDTH_PX,
      height: LOG_VIEWPORT_HEIGHT_PX,
      top: 0,
      left: 0,
      bottom: LOG_VIEWPORT_HEIGHT_PX,
      right: LOG_VIEWPORT_WIDTH_PX,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const writeTextSpy = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    })

    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'diagnostics/logs') {
        return {
          items: [
            {
              seq: 1,
              timestamp: SAMPLE_TIMESTAMP,
              level: 'error',
              scope: 'runtime',
              plugin: 'plugin-llm',
              message: 'Provider request timed out after 30s',
              traceId: 'trace-r10-99',
              fields: { attempt: 2 },
            },
          ],
          latestSeq: 1,
          expired: false,
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<LogsPage rpcClient={rpcClient} />)

    const row = await screen.findByTestId('log-row-1')
    expect(row.textContent).toContain('ERROR')
    expect(row.textContent).toContain('traceId=trace-r10-99')
    expect(row.textContent).toContain('attempt=2')
    expect(row.querySelector('[aria-expanded]')).toBeNull()

    fireEvent.click(screen.getByLabelText('复制日志 1'))
    await waitFor(() => expect(writeTextSpy).toHaveBeenCalledTimes(1))
    expect(writeTextSpy.mock.calls[0]?.[0]).toContain('Provider request timed out')
    expect(writeTextSpy.mock.calls[0]?.[0]).toContain('traceId=trace-r10-99')
    expect(useStudioStore.getState().toasts.some((toast) => toast.tone === 'success')).toBe(true)
  })

  it('ConfigPage & JsoncEditor hide rev/tier jargon and inspect non-empty revision patches', async () => {
    const rpcClient = createMockRpcClient(async (rpcKey) => {
      if (rpcKey === 'config/getMasked') {
        return {
          rev: DEFAULT_REVISION,
          snapshotHash: 'snap-3',
          rawJsonc: '{\n  "webui": { "port": 5140 }\n}',
          data: { webui: { port: 5140 } },
          secretKeys: ['openai_api_key'],
        }
      }
      if (rpcKey === 'config/revisions') {
        return {
          source: 'db',
          isDbAvailable: true,
          items: [
            {
              rev: 3,
              actor: 'webui:owner',
              summary: '修改端口',
              createdAt: SAMPLE_TIMESTAMP,
              snapshotHash: 'snap-3',
              patch: [{ op: 'replace', path: '/webui/port', value: 5140 }],
              source: 'db',
            },
            {
              rev: 2,
              actor: 'system',
              summary: '初始化快照',
              createdAt: SAMPLE_TIMESTAMP - 5000,
              snapshotHash: 'snap-2',
              patch: [],
              source: 'db',
            },
          ],
        }
      }
      if (rpcKey === 'diagnostics/plugins') {
        return { items: [], nextCursor: null }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    renderWithQueryClient(<ConfigPage rpcClient={rpcClient} />)

    await screen.findByText('修订版 #3')
    expect(screen.getByText('预览影响')).toBeTruthy()
    expect(document.body.textContent).not.toContain('expectedRev')

    const secretSelect = screen.getByLabelText('密钥名称') as HTMLButtonElement
    expect(
      readStudioSelectOptions(secretSelect).some((option) => option.value === 'openai_api_key'),
    ).toBe(true)

    const diffButton = screen.getByRole('button', { name: /修改端口/ })
    fireEvent.click(diffButton)
    expect(useStudioStore.getState().isInspectorOpen).toBe(true)

    const emptyPatchItem = screen.getByText('初始化快照').closest('button')
    expect(emptyPatchItem).toBeNull()

    render(
      <JsoncEditor
        snapshot={{
          rev: 3,
          snapshotHash: 'snap-3',
          rawJsonc: '{\n  "webui": { "port": 5140 }\n}',
          data: { webui: { port: 5140 } },
          secretKeys: [],
        }}
        previewResult={{
          rev: 4,
          snapshotHash: 'snap-4',
          level: 'L2',
          restartRequired: true,
          changedPointers: ['/webui/port'],
          affectedEntryIds: [],
          redactedPatch: [],
          reconciledAt: SAMPLE_TIMESTAMP,
        }}
        onSubmitPatch={() => undefined}
      />,
    )
    expect(screen.getByText('需要重启')).toBeTruthy()
  })

  it('McpInspectorPanel omits gen/per_session jargon, gives distinct tooltips, and copies schema; McpAppWorkspace uses title-only tabs', async () => {
    const writeTextSpy = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    })

    const rpcClient = createMockRpcClient(
      async (rpcKey) => {
        if (rpcKey === 'mcp/issueAppToken') {
          return {
            token: 'tok-1',
            expiresAt: SAMPLE_TIMESTAMP + 60_000,
            entryPath: '/mcp-app/demo',
          }
        }
        throw new Error(`Unexpected RPC: ${rpcKey}`)
      },
      async (rpcKey) => {
        if (rpcKey === 'mcp/inspectServers') {
          return {
            servers: [
              {
                id: 'fs-tools',
                isEnabled: true,
                transport: 'stdio',
                targetSummary: 'npx mcp-fs',
                isolation: 'per_session',
                hasDeferredTools: false,
                state: 'ready',
                generation: 2,
                hasPendingSwap: false,
                reconnectAttempts: 0,
                toolCount: 1,
                tools: [
                  {
                    name: 'read_file',
                    qualifiedName: 'mcp.fs-tools.read_file',
                    description: 'Read a file',
                    riskLevel: 'low',
                    isReadOnly: true,
                    isDestructive: false,
                    needsApproval: false,
                    isDeferred: false,
                    parameters: [
                      {
                        name: 'path',
                        type: 'string',
                        required: true,
                        description: 'Target path',
                      },
                    ],
                    inputSchema: {
                      type: 'object',
                      properties: { path: { type: 'string', description: 'Target path' } },
                    },
                  },
                ],
              },
            ],
          }
        }
        return {}
      },
    )

    renderWithQueryClient(<McpInspectorPanel rpcClient={rpcClient} />)

    await screen.findByText('fs-tools')
    expect(document.body.textContent).not.toContain('gen #')
    expect(document.body.textContent).not.toContain('per_session')

    const reloadBtn = screen.getByRole('button', { name: '重载 MCP 服务 fs-tools' })
    const toggleBtn = screen.getByTestId('mcp-server-toggle-fs-tools')
    expect(reloadBtn.getAttribute('title')).toBeTruthy()
    expect(toggleBtn.getAttribute('title')).toBeTruthy()
    expect(reloadBtn.getAttribute('title')).not.toBe(toggleBtn.getAttribute('title'))

    fireEvent.click(screen.getByRole('button', { name: /查看完整参数定义/ }))
    fireEvent.click(screen.getByRole('button', { name: /复制.*Schema/ }))
    await waitFor(() => expect(writeTextSpy).toHaveBeenCalledTimes(1))

    const appEntry: McpAppManifestEntry = {
      pluginId: '@elysia-ai/plugin-demo',
      appId: 'diff-viewer',
      title: '变更预览',
      entryUrl: '/api/mcp-apps/demo',
      allowedRpcs: [],
      assetHash: 'hash-1',
    }
    const manifest = {
      version: '1.0',
      protocolVersion: '1.0',
      methods: [],
      mcpApps: [appEntry],
      slots: [],
      authRequired: false,
    } as unknown as RpcManifest
    renderWithQueryClient(<McpAppWorkspace rpcClient={rpcClient} manifest={manifest} />)
    const tab = screen.getByRole('tab', { name: '变更预览' })
    expect(tab.textContent).toBe('变更预览')
  })

  it('SchemaForm R10 upgrades: L2-only restart badge, stable ObjectList keys, SecretVault errors, and DynamicCombobox keyboard nav', async () => {
    const projectedSchema: ControlPlaneProjectedConfigSchema = {
      jsonSchema: {
        type: 'object',
        properties: {
          fastFlag: { type: 'boolean', title: '即时开关' },
          port: { type: 'number', title: '监听端口' },
          items: {
            type: 'array',
            title: '路由列表',
            widget: 'object-list',
            itemTitle: '路由项',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', title: '名称' },
              },
            },
          },
        },
      },
      secretPaths: [],
      reloadTiers: {
        fastFlag: 'L0',
        port: 'L2',
      },
      uiGroups: [],
      uiActions: [],
      uiPresets: [],
    }

    let draft: Record<string, unknown> = {
      fastFlag: true,
      port: 5140,
      items: [{ name: 'Alpha' }, { name: 'Beta' }],
    }
    const rpcClient = createMockRpcClient(
      async (rpcKey) => {
        if (rpcKey === 'secrets/listKeys') {
          return { keys: ['k_existing'] }
        }
        if (rpcKey === 'secrets/setKey') {
          throw new Error('vault write rejected')
        }
        throw new Error(`Unexpected RPC: ${rpcKey}`)
      },
      async () => ({
        items: [
          { id: 'gpt-4o', label: 'GPT-4o' },
          { id: 'claude-3-7', label: 'Claude 3.7' },
        ],
      }),
    )

    const { rerender } = render(
      <SchemaForm
        projectedSchema={projectedSchema}
        value={draft}
        onChange={(nextDraft) => {
          draft = nextDraft
        }}
        rpcClient={rpcClient}
      />,
    )

    expect(screen.queryByText('热更新')).toBeNull()
    expect(screen.queryByText('重载')).toBeNull()
    expect(screen.getByText('需重启')).toBeTruthy()

    // Move second object-list item up and confirm input element instance identity stays preserved
    const inputsBefore = screen.getAllByDisplayValue(/Alpha|Beta/)
    const betaInputBefore = inputsBefore[1]
    const moveUpButtons = screen.getAllByLabelText('上移')
    const secondMoveUp = moveUpButtons[1]
    if (!secondMoveUp) throw new Error('Expected second move-up button')
    fireEvent.click(secondMoveUp)
    await act(async () => {
      rerender(
        <SchemaForm
          projectedSchema={projectedSchema}
          value={draft}
          onChange={(next) => {
            draft = next
          }}
          rpcClient={rpcClient}
        />,
      )
    })
    const inputsAfter = screen.getAllByDisplayValue(/Alpha|Beta/)
    expect(inputsAfter[0]).toBe(betaInputBefore)

    // SecretVaultField masks ref and surfaces RPC write failure via toast
    render(
      <SecretVaultField
        value={{ masked: true, source: 'secret', ref: 'k_existing', preview: '****' }}
        onChange={vi.fn()}
        rpcClient={rpcClient}
      />,
    )
    expect(document.body.textContent).toContain('已加密保存')
    expect(document.body.textContent).not.toContain(`\${secret:k_existing}`)
    fireEvent.click(screen.getByRole('button', { name: '更换' }))
    fireEvent.change(screen.getByPlaceholderText('例如 openai_api_key'), {
      target: { value: 'new_k' },
    })
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'sk-123' } })
    fireEvent.click(screen.getByText('存入密钥库并绑定'))
    await waitFor(() =>
      expect(useStudioStore.getState().toasts.some((toast) => toast.tone === 'error')).toBe(true),
    )

    // DynamicComboboxField keyboard nav + clean refresh tooltip
    cleanup()
    const onSelectModel = vi.fn()
    render(
      <DynamicComboboxField
        value=""
        onChange={onSelectModel}
        optionsSource={{
          rpc: 'llm/discoverModels',
          valueField: 'id',
          labelField: 'label',
        }}
        rootValues={{}}
        parentPath={[]}
        rpcClient={rpcClient}
      />,
    )
    const refreshBtn = screen.getByTitle('刷新候选项')
    expect(refreshBtn).toBeTruthy()
    const comboInput = screen.getByRole('combobox')
    fireEvent.focus(comboInput)
    await screen.findByText('GPT-4o')
    fireEvent.keyDown(comboInput, { key: 'ArrowDown' })
    fireEvent.keyDown(comboInput, { key: 'Enter' })
    expect(onSelectModel).toHaveBeenCalledWith('gpt-4o')
  })
})
