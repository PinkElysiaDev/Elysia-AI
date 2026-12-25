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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import { PLUGIN_PACKAGE_LLM, PLUGIN_PACKAGE_RUNTIME } from '../src/lib/plugin-workbench-tabs.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { AgentWorkspacePage } from '../src/pages/AgentWorkspacePage.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const PLUGIN_WEBUI = '@elysia-ai/plugin-webui'
const WEBUI_ENTRY_ID = 'webui'
const COMMUNITY_WEATHER_PLUGIN = 'elysia-ai-plugin-weather'
const MOCK_NPM_REGISTRY = 'https://registry.npmmirror.com'
const MODEL_DEEPSEEK_CHAT = 'deepseek/deepseek-chat'
const MODEL_OPENAI_GPT41 = 'openai/gpt-4.1'
const DEFAULT_WEBUI_PORT = 5140
const UPDATED_WEBUI_PORT = 6140
const FIXED_TIMESTAMP_MS = 1_700_000_000_000
const HEALTHY_UPTIME_MS = 5_000
const INSTALL_DURATION_MS = 420

const TEST_OWNER_PRINCIPAL = {
  id: 'u-owner',
  username: 'owner',
  role: 'owner',
  authMode: 'cookie',
} as const

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  localStorage.clear()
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
  name: PLUGIN_WEBUI,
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

const LLM_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: PLUGIN_PACKAGE_LLM,
  version: '0.1.0',
  kind: 'provider',
  category: 'llm',
  displayName: '大模型协议接入',
  description: '支持 Chat Completions / Responses / Anthropic / Gemini / 自定义协议',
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
      port: { type: 'integer', title: '监听端口', default: DEFAULT_WEBUI_PORT, group: 'network' },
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

const WEBUI_ENTRY = {
  id: WEBUI_ENTRY_ID,
  plugin: PLUGIN_WEBUI,
  enabled: true,
  required: true,
  config: { port: DEFAULT_WEBUI_PORT, basePath: '/' },
  status: 'active',
  epoch: 1,
  reloadCount: 0,
  updatedAt: FIXED_TIMESTAMP_MS,
} as const

const CATALOG_ITEMS: readonly ControlPlaneInstalledPluginSummary[] = [
  {
    packageName: PLUGIN_WEBUI,
    version: '0.1.0',
    description: WEBUI_MANIFEST.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: true,
    manifest: WEBUI_MANIFEST,
    entries: [WEBUI_ENTRY],
  },
  {
    packageName: PLUGIN_PACKAGE_LLM,
    version: '0.1.0',
    description: LLM_MANIFEST.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: false,
    manifest: LLM_MANIFEST,
    entries: [],
  },
]

const DEFAULT_HUB_MANIFEST: RpcManifest = {
  apiVersion: 1,
  serverEpoch: 'epoch-1',
  clientBuildHash: 'hash-1',
  principalRole: 'owner',
  methods: [],
  slots: [],
  navPages: [
    {
      id: 'filters',
      pluginId: PLUGIN_PACKAGE_RUNTIME,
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

const DEFAULT_HUB_RPC_RESPONSES: Readonly<Record<string, unknown>> = {
  'system/health': {
    status: 'ok',
    serverEpoch: 'epoch-1',
    uptimeMs: HEALTHY_UPTIME_MS,
    services: { config: 'active', loader: 'active', db: 'active' },
    fibers: { active: 2, pending: 0, failed: 0 },
  },
  'plugins/catalog': {
    rev: 3,
    schemaVersion: 2,
    items: CATALOG_ITEMS,
  },
  'plugins/getDetail': {
    rev: 3,
    packageName: PLUGIN_WEBUI,
    version: '0.1.0',
    description: WEBUI_MANIFEST.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: true,
    manifest: WEBUI_MANIFEST,
    entries: [WEBUI_ENTRY],
    selectedEntryId: WEBUI_ENTRY_ID,
    projectedSchema: WEBUI_SCHEMA,
  },
  'plugins/marketSearch': {
    registry: MOCK_NPM_REGISTRY,
    total: 1,
    items: [
      {
        packageName: COMMUNITY_WEATHER_PLUGIN,
        version: '1.2.0',
        description: '查询城市实时天气预报插件',
        keywords: ['elysia-ai-plugin'],
        isOfficial: false,
        isInstalled: false,
        configuredEntryCount: 0,
        category: 'tools',
      },
    ],
  },
  'agent/listTools': {
    items: [
      {
        name: 'read_file',
        description: '读取工作区文件',
        riskLevel: 'low',
        isReadOnly: true,
        requiredCapabilities: [],
      },
    ],
  },
  'agent/listSkills': {
    items: [{ name: 'daily-summary', description: '每日简报汇总技能' }],
  },
}

interface HubRpcClientOptions {
  readonly manifest?: RpcManifest
  readonly onUpdateEntry?: (input: BuiltinRpcContractMap['plugins/updateEntry']['input']) => void
  readonly onInstall?: (input: BuiltinRpcContractMap['plugins/install']['input']) => void
  readonly onSubmitMessage?: (input: BuiltinRpcContractMap['agent/submitMessage']['input']) => void
  readonly llmModels?: BuiltinRpcContractMap['llm/listModels']['output']
}

function resolveHubRpcCall<TKey extends BuiltinRpcKey>(
  rpcKey: TKey,
  input: BuiltinRpcContractMap[TKey]['input'],
  options?: HubRpcClientOptions,
): BuiltinRpcContractMap[TKey]['output'] {
  if (rpcKey === 'plugins/updateEntry') {
    const request = input as BuiltinRpcContractMap['plugins/updateEntry']['input']
    options?.onUpdateEntry?.(request)
    return {
      rev: request.dryRun ? 3 : 4,
      snapshotHash: 'hash-4',
      level: 'L2',
      restartRequired: true,
      changedPointers: ['/entries/0/config/port'],
      affectedEntryIds: [WEBUI_ENTRY_ID],
      redactedPatch: [],
      reconciledAt: FIXED_TIMESTAMP_MS,
    } as BuiltinRpcContractMap[TKey]['output']
  }
  if (rpcKey === 'plugins/install') {
    const request = input as BuiltinRpcContractMap['plugins/install']['input']
    options?.onInstall?.(request)
    return {
      jobId: 'job-1',
      packageName: COMMUNITY_WEATHER_PLUGIN,
      installedVersion: '1.2.0',
      registry: MOCK_NPM_REGISTRY,
      addedEntryId: 'weather',
      durationMs: INSTALL_DURATION_MS,
    } as BuiltinRpcContractMap[TKey]['output']
  }
  if (rpcKey === 'llm/listModels') {
    return (options?.llmModels ?? {
      defaultModel: '',
      items: [],
    }) as BuiltinRpcContractMap[TKey]['output']
  }
  if (rpcKey === 'agent/submitMessage') {
    const request = input as BuiltinRpcContractMap['agent/submitMessage']['input']
    options?.onSubmitMessage?.(request)
    return {
      sessionId: 'sess-1',
      turnId: 'turn-1',
      isQueued: true,
    } as BuiltinRpcContractMap[TKey]['output']
  }
  const staticResponse = DEFAULT_HUB_RPC_RESPONSES[rpcKey]
  if (staticResponse !== undefined) {
    return staticResponse as BuiltinRpcContractMap[TKey]['output']
  }
  return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
}

function createHubRpcClient(options?: HubRpcClientOptions): ControlPlaneRpcClient {
  const manifest = options?.manifest ?? DEFAULT_HUB_MANIFEST
  return {
    call: async (rpcKey, input) => resolveHubRpcCall(rpcKey, input, options),
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: TEST_OWNER_PRINCIPAL,
    }),
    login: async () => ({ principal: TEST_OWNER_PRINCIPAL }),
    logout: async () => undefined,
    getManifest: async () => manifest,
  }
}

function renderWithQueryClient(element: JSX.Element): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>)
}

describe('WebUI 2.0 Plugins Hub, Self-Configuring WebUI, Market, Dynamic Nav, and Chat Model Picker', () => {
  it('shows LLM onboarding on Dashboard, navigates to Plugins Hub categories, and configures WebUI itself via SchemaForm', async () => {
    const updateCalls: BuiltinRpcContractMap['plugins/updateEntry']['input'][] = []
    const rpcClient = createHubRpcClient({
      onUpdateEntry: (request) => updateCalls.push(request),
    })

    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

    const onboarding = await screen.findByTestId('llm-onboarding-banner')
    expect(onboarding.textContent).toContain('尚未配置大模型，请选择开始方式')
    expect(onboarding.textContent).not.toContain('尚未连接模型')
    expect(screen.getByTestId('splash-onboarding-page')).toBeTruthy()
    expect(screen.getByTestId('splash-start-connect').textContent).toContain('快速配置模型')
    expect(screen.getByTestId('splash-skip-to-chat').textContent).toContain('跳过配置')
    expect(screen.queryByRole('button', { name: '打开大模型插件配置' })).toBeNull()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '过滤器规则' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: '记忆浏览器' })).toBeNull()
    })

    fireEvent.click(screen.getByTestId('splash-start-connect'))
    fireEvent.click(await screen.findByTestId('splash-open-llm-plugin-btn'))
    await screen.findByTestId('plugin-detail-page')
    expect(window.location.pathname).toBe(`/plugin/${encodeURIComponent(PLUGIN_PACKAGE_LLM)}`)
    expect(window.location.search).toBe('?tab=sources')

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    const hubPage = await screen.findByTestId('plugins-hub-page')

    fireEvent.click(within(hubPage).getByRole('tab', { name: /系统底座/ }))
    expect(await within(hubPage).findByText('WebUI 控制平面')).toBeTruthy()
    fireEvent.click(within(hubPage).getByRole('button', { name: '配置' }))

    await screen.findByTestId('plugin-detail-page')
    expect(window.location.pathname).toBe(`/plugin/${encodeURIComponent(PLUGIN_WEBUI)}`)
    expect(screen.queryByTestId('plugins-hub-page')).toBeNull()
    expect(await screen.findByText('运行中')).toBeTruthy()

    const toggleSwitch = screen.getByRole('switch', { name: '已启用' }) as HTMLButtonElement
    expect(toggleSwitch.disabled).toBe(true)

    const portInput = screen.getByLabelText(/监听端口/) as HTMLInputElement
    fireEvent.change(portInput, { target: { value: String(UPDATED_WEBUI_PORT) } })
    fireEvent.click(screen.getByRole('button', { name: '预览影响' }))
    await screen.findByTestId('plugin-config-impact-banner')
    expect(updateCalls[0]).toMatchObject({ entryId: WEBUI_ENTRY_ID, dryRun: true })

    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    await waitFor(() => expect(updateCalls).toHaveLength(2))
    expect(updateCalls[1]).toMatchObject({
      entryId: WEBUI_ENTRY_ID,
      dryRun: false,
      patch: { config: { port: UPDATED_WEBUI_PORT, basePath: '/' } },
    })
  })

  it('searches npm Plugin Market, installs a community plugin, and renders live WS install logs', async () => {
    const installCalls: BuiltinRpcContractMap['plugins/install']['input'][] = []
    const rpcClient = createHubRpcClient({
      onInstall: (request) => installCalls.push(request),
    })

    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)
    await screen.findByTestId('splash-onboarding-page')

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    await screen.findByTestId('plugins-hub-page')

    fireEvent.click(screen.getByRole('tab', { name: /插件市场/ }))
    await screen.findByTestId('plugin-market-panel')
    expect(await screen.findByText(COMMUNITY_WEATHER_PLUGIN)).toBeTruthy()

    act(() => {
      useStudioStore.getState().appendPluginInstallLog({
        jobId: 'job-1',
        action: 'install',
        packageSpec: COMMUNITY_WEATHER_PLUGIN,
        stream: 'stdout',
        line: 'Packages: +1 added from registry.npmmirror.com',
        timestamp: FIXED_TIMESTAMP_MS,
      })
    })
    expect(screen.getByTestId('plugin-install-log-console').textContent).toContain(
      'registry.npmmirror.com',
    )

    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    await waitFor(() => expect(installCalls).toHaveLength(1))
    expect(installCalls[0]).toMatchObject({
      packageSpec: COMMUNITY_WEATHER_PLUGIN,
      autoAddEntry: true,
      enableEntry: true,
    })
  })

  it('lets operator choose a live LLM model in AgentWorkspacePage and shows active tools & skills counts', async () => {
    const submittedPayloads: BuiltinRpcContractMap['agent/submitMessage']['input'][] = []
    const rpcClient = createHubRpcClient({
      llmModels: {
        defaultModel: MODEL_DEEPSEEK_CHAT,
        items: [
          {
            id: MODEL_DEEPSEEK_CHAT,
            providerId: 'deepseek',
            modelName: 'deepseek-chat',
            displayName: 'DeepSeek V3',
          },
          {
            id: MODEL_OPENAI_GPT41,
            providerId: 'openai',
            modelName: 'gpt-4.1',
            displayName: 'GPT-4.1',
          },
        ],
      },
      onSubmitMessage: (request) => submittedPayloads.push(request),
    })

    renderWithQueryClient(<AgentWorkspacePage rpcClient={rpcClient} />)

    const modelSelect = (await screen.findByLabelText('选择对话模型')) as HTMLButtonElement
    selectStudioOption(modelSelect, MODEL_OPENAI_GPT41)

    const capabilitiesButton = await screen.findByRole('button', { name: /工具 1.*技能 1/ })
    fireEvent.click(capabilitiesButton)
    expect(screen.getByText('read_file')).toBeTruthy()
    expect(screen.getByText('daily-summary')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('关闭'))

    fireEvent.change(screen.getByLabelText('对话输入框'), { target: { value: '你好 Elysia' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(submittedPayloads).toHaveLength(1))
    expect(submittedPayloads[0]).toEqual({
      text: '你好 Elysia',
      modelId: MODEL_OPENAI_GPT41,
    })
  })
})
