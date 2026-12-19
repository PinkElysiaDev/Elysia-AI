// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneInstalledPluginSummary,
  ControlPlanePluginManifest,
  ControlPlaneProjectedConfigSchema,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { AgentWorkspacePage as ChatPage } from '../src/pages/AgentWorkspacePage.tsx'

afterEach(() => {
  cleanup()
  useStudioStore.setState({
    activePage: StudioPage.DASHBOARD,
    pluginsHubTab: 'all',
    selectedPluginId: null,
    activeCustomNavPageId: null,
    pluginInstallLogs: [],
    hasUnsavedDraft: false,
    unsavedDraftLabel: null,
  })
  vi.restoreAllMocks()
})

const WEBUI_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: '@elysia-ai/plugin-webui',
  version: '0.1.0',
  kind: 'system',
  category: 'system',
  displayName: 'WebUI 控制平面',
  description: '内置控制平面网关与 Studio 前端',
  bootStage: 'control-plane',
  protected: true,
  reusable: false,
  ownedTables: [],
  services: { provide: ['webui'], inject: ['config'], optional: ['db'] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const OPENAI_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: '@elysia-ai/plugin-llm-openai',
  version: '0.1.0',
  kind: 'provider',
  category: 'llm',
  displayName: 'OpenAI 兼容大模型',
  description: '支持 OpenAI / DeepSeek / Ollama',
  bootStage: 'business',
  protected: false,
  reusable: true,
  ownedTables: [],
  services: { provide: ['llm'], inject: ['config'], optional: [] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const WEBUI_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      port: { type: 'integer', title: '监听端口', default: 5140, group: 'network' },
      basePath: { type: 'string', title: '挂载子路径', default: '/', group: 'network' },
    },
    required: ['port'],
  },
  secretPaths: [],
  reloadTiers: { port: 'L2', basePath: 'L2' },
  uiGroups: [{ id: 'network', title: '网络与挂载', order: 1 }],
  uiActions: [],
  uiPresets: [],
}

const CATALOG_ITEMS: readonly ControlPlaneInstalledPluginSummary[] = [
  {
    packageName: '@elysia-ai/plugin-webui',
    version: '0.1.0',
    description: WEBUI_MANIFEST.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: true,
    manifest: WEBUI_MANIFEST,
    entries: [
      {
        id: 'webui',
        plugin: '@elysia-ai/plugin-webui',
        enabled: true,
        required: true,
        config: { port: 5140, basePath: '/' },
        status: 'active',
        epoch: 1,
        reloadCount: 0,
        updatedAt: 1_700_000_000_000,
      },
    ],
  },
  {
    packageName: '@elysia-ai/plugin-llm-openai',
    version: '0.1.0',
    description: OPENAI_MANIFEST.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: false,
    manifest: OPENAI_MANIFEST,
    entries: [],
  },
]

function createHubRpcClient(options?: {
  readonly manifest?: RpcManifest
  readonly onUpdateEntry?: (input: BuiltinRpcContractMap['plugins/updateEntry']['input']) => void
  readonly onInstall?: (input: BuiltinRpcContractMap['plugins/install']['input']) => void
  readonly onSubmitMessage?: (input: BuiltinRpcContractMap['agent/submitMessage']['input']) => void
  readonly llmModels?: BuiltinRpcContractMap['llm/listModels']['output']
}): ControlPlaneRpcClient {
  const manifest: RpcManifest = options?.manifest ?? {
    apiVersion: 1,
    serverEpoch: 'epoch-1',
    clientBuildHash: 'hash-1',
    principalRole: 'owner',
    methods: [],
    slots: [],
    navPages: [
      {
        id: 'filters',
        pluginId: '@elysia-ai/plugin-runtime',
        title: '过滤器规则',
        icon: 'filter',
        order: 10,
        section: 'workspace',
        builtinRoute: 'filters',
      },
    ],
    mcpApps: [],
    capabilities: { hasMemory: false, hasMcp: false },
  }

  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'system/health') {
        return {
          status: 'ok',
          serverEpoch: 'epoch-1',
          uptimeMs: 5_000,
          services: { config: 'active', loader: 'active', db: 'active' },
          fibers: { active: 2, pending: 0, failed: 0 },
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: 3,
          schemaVersion: 2,
          items: CATALOG_ITEMS,
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'plugins/getDetail') {
        return {
          rev: 3,
          packageName: '@elysia-ai/plugin-webui',
          version: '0.1.0',
          description: WEBUI_MANIFEST.description,
          isInstalled: true,
          isOfficial: true,
          isProtected: true,
          manifest: WEBUI_MANIFEST,
          entries: CATALOG_ITEMS[0]?.entries ?? [],
          selectedEntryId: 'webui',
          projectedSchema: WEBUI_SCHEMA,
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'plugins/updateEntry') {
        const req = input as BuiltinRpcContractMap['plugins/updateEntry']['input']
        options?.onUpdateEntry?.(req)
        return {
          rev: req.dryRun ? 3 : 4,
          snapshotHash: 'hash-4',
          level: 'L2',
          restartRequired: true,
          changedPointers: ['/entries/0/config/port'],
          affectedEntryIds: ['webui'],
          redactedPatch: [],
          reconciledAt: 1_700_000_000_000,
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'plugins/marketSearch') {
        return {
          registry: 'https://registry.npmmirror.com',
          total: 1,
          items: [
            {
              packageName: 'elysia-ai-plugin-weather',
              version: '1.2.0',
              description: '查询城市实时天气预报插件',
              keywords: ['elysia-ai-plugin'],
              isOfficial: false,
              isInstalled: false,
              configuredEntryCount: 0,
              category: 'tools',
            },
          ],
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'plugins/install') {
        const req = input as BuiltinRpcContractMap['plugins/install']['input']
        options?.onInstall?.(req)
        return {
          jobId: 'job-1',
          packageName: 'elysia-ai-plugin-weather',
          installedVersion: '1.2.0',
          registry: 'https://registry.npmmirror.com',
          addedEntryId: 'weather',
          durationMs: 420,
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'llm/listModels') {
        return (options?.llmModels ?? {
          defaultModel: '',
          items: [],
        }) as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'agent/listTools') {
        return {
          items: [
            {
              name: 'read_file',
              description: '读取工作区文件',
              riskLevel: 'low',
              isReadOnly: true,
              requiredCapabilities: [],
            },
          ],
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'agent/listSkills') {
        return {
          items: [{ name: 'daily-summary', description: '每日简报汇总技能' }],
        } as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'agent/submitMessage') {
        const req = input as BuiltinRpcContractMap['agent/submitMessage']['input']
        options?.onSubmitMessage?.(req)
        return {
          sessionId: 'sess-1',
          turnId: 'turn-1',
          isQueued: true,
        } as BuiltinRpcContractMap[TKey]['output']
      }
      return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
    },
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: { id: 'u-owner', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
    login: async () => ({
      principal: { id: 'u-owner', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
    logout: async () => undefined,
    getManifest: async () => manifest,
  }
}

describe('WebUI 2.0 Plugins Hub, Self-Configuring WebUI, Market, Dynamic Nav, and Chat Model Picker', () => {
  it('shows LLM onboarding on Dashboard, navigates to Plugins Hub categories, and configures WebUI itself via SchemaForm', async () => {
    const updateCalls: BuiltinRpcContractMap['plugins/updateEntry']['input'][] = []
    const rpcClient = createHubRpcClient({
      onUpdateEntry: (req) => updateCalls.push(req),
    })

    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

    // First-run onboarding banner appears when 0 LLM models are configured
    const onboarding = await screen.findByTestId('llm-onboarding-banner')
    expect(onboarding.textContent).toContain('尚未配置大模型')

    // Sidebar dynamically renders plugin-contributed navPages (only '过滤器规则', no '记忆浏览器')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '过滤器规则' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: '记忆浏览器' })).toBeNull()
    })

    // Clicking CTA jumps straight into Plugins Hub -> 'llm' tab
    fireEvent.click(screen.getByRole('button', { name: /前往配置大模型/ }))
    await screen.findByTestId('plugins-hub-page')
    expect(await screen.findByText('OpenAI 兼容大模型')).toBeTruthy()
    expect(screen.queryByText('WebUI 控制平面')).toBeNull()

    // Switch to '系统底座' tab and open WebUI itself!
    fireEvent.click(screen.getByRole('tab', { name: /系统底座/ }))
    expect(await screen.findByText('WebUI 控制平面')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '配置' }))

    await screen.findByTestId('plugin-detail-page')
    expect(screen.getByText('核心保护')).toBeTruthy()

    // Protected toggle button must be disabled
    const toggleBtn = screen.getByRole('button', { name: '已启用' }) as HTMLButtonElement
    expect(toggleBtn.disabled).toBe(true)

    // Edit port via SchemaForm, preview impact, then save
    const portInput = screen.getByLabelText(/监听端口/) as HTMLInputElement
    fireEvent.change(portInput, { target: { value: '6140' } })
    fireEvent.click(screen.getByRole('button', { name: '预览影响' }))
    await screen.findByTestId('plugin-config-impact-banner')
    expect(updateCalls[0]).toMatchObject({ entryId: 'webui', dryRun: true })

    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    await waitFor(() => expect(updateCalls).toHaveLength(2))
    expect(updateCalls[1]).toMatchObject({
      entryId: 'webui',
      dryRun: false,
      patch: { config: { port: 6140, basePath: '/' } },
    })
  })

  it('searches npm Plugin Market, installs a community plugin, and renders live WS install logs', async () => {
    const installCalls: BuiltinRpcContractMap['plugins/install']['input'][] = []
    const rpcClient = createHubRpcClient({
      onInstall: (req) => installCalls.push(req),
    })

    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)
    await screen.findByText('控制面状态')

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    await screen.findByTestId('plugins-hub-page')

    fireEvent.click(screen.getByRole('tab', { name: /插件市场/ }))
    await screen.findByTestId('plugin-market-panel')
    expect(await screen.findByText('elysia-ai-plugin-weather')).toBeTruthy()

    // Simulate incoming WS plugin.install.log line
    act(() => {
      useStudioStore.getState().appendPluginInstallLog({
        jobId: 'job-1',
        action: 'install',
        packageSpec: 'elysia-ai-plugin-weather',
        stream: 'stdout',
        line: 'Packages: +1 added from registry.npmmirror.com',
        timestamp: 1_700_000_000_000,
      })
    })
    expect(screen.getByTestId('plugin-install-log-console').textContent).toContain(
      'registry.npmmirror.com',
    )

    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    await waitFor(() => expect(installCalls).toHaveLength(1))
    expect(installCalls[0]).toMatchObject({
      packageSpec: 'elysia-ai-plugin-weather',
      autoAddEntry: true,
      enableEntry: true,
    })
  })

  it('lets operator choose a live LLM model in ChatPage and shows active tools & skills counts', async () => {
    const submittedPayloads: BuiltinRpcContractMap['agent/submitMessage']['input'][] = []
    const rpcClient = createHubRpcClient({
      llmModels: {
        defaultModel: 'deepseek/deepseek-chat',
        items: [
          {
            id: 'deepseek/deepseek-chat',
            providerId: 'deepseek',
            modelName: 'deepseek-chat',
            displayName: 'DeepSeek V3',
          },
          {
            id: 'openai/gpt-4.1',
            providerId: 'openai',
            modelName: 'gpt-4.1',
            displayName: 'GPT-4.1',
          },
        ],
      },
      onSubmitMessage: (req) => submittedPayloads.push(req),
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ChatPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    const modelSelect = (await screen.findByLabelText('选择对话模型')) as HTMLSelectElement
    fireEvent.change(modelSelect, { target: { value: 'openai/gpt-4.1' } })

    // Verify tools & skills indicator pill and expandable capabilities list
    const capsButton = await screen.findByRole('button', { name: /工具 1.*技能 1/ })
    fireEvent.click(capsButton)
    expect(screen.getByText('read_file')).toBeTruthy()
    expect(screen.getByText('daily-summary')).toBeTruthy()

    // Send a message and confirm selected modelId is forwarded
    fireEvent.change(screen.getByLabelText('对话输入框'), { target: { value: '你好 Elysia' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(submittedPayloads).toHaveLength(1))
    expect(submittedPayloads[0]).toEqual({
      text: '你好 Elysia',
      modelId: 'openai/gpt-4.1',
    })
  })
})
