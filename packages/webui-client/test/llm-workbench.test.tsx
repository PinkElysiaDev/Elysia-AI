// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneLlmModelItem,
  ControlPlanePluginManifest,
  PluginsGetDetailOutput,
  PluginsUpdateEntryInput,
  SecretsSetKeyInput,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioToaster } from '../src/components/ui/index.ts'
import {
  PLUGIN_PACKAGE_LLM,
  resolveDefaultTabId,
  TAB_LLM_MODELS,
  TAB_LLM_SOURCES,
} from '../src/lib/plugin-workbench-tabs.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { LlmModelsOverviewPane } from '../src/pages/llm/LlmModelsOverviewPane.tsx'
import { LlmProtocolDesignerPane } from '../src/pages/llm/LlmProtocolDesignerPane.tsx'
import { LlmSourcesManagerPane } from '../src/pages/llm/LlmSourcesManagerPane.tsx'
import { PluginWorkbenchPage } from '../src/pages/PluginWorkbenchPage.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const HTTP_STATUS_CONFLICT = 409
const INITIAL_REV = 1
const SECOND_REV = 2
const DEEPSEEK_VAULT_KEY_PATTERN = /^llm_deepseek-gateway_openai-chat-completions_[0-9a-f]{8}$/
const ANTHROPIC_VAULT_KEY_PATTERN = /^llm_hub-multi_anthropic-messages_[0-9a-f]{8}$/
const SHARED_VAULT_REF = 'llm_hub-multi_openai-chat-completions_aaaaaaaa'
const EXPECTED_OVERVIEW_COLUMN_ALIGNS = ['left', 'center', 'center', 'center', 'right'] as const

const DEFAULT_GATEWAY_CONFIG: Readonly<Record<string, unknown>> = {
  sources: [
    {
      sourceId: 'openai-main',
      displayName: 'OpenAI 官方',
      enabled: true,
      baseUrl: 'https://api.openai.com',
      protocols: [{ protocolId: 'openai-chat-completions', enabled: true }],
      apiKey: { masked: true, source: 'secret', ref: 'llm_openai-main_api_key', value: '***' },
      models: ['gpt-4.1'],
    },
  ],
  customProtocols: {},
}

const DEFAULT_TEST_MODELS: readonly ControlPlaneLlmModelItem[] = [
  {
    id: 'openai-main/gpt-4.1',
    providerId: 'openai-main',
    modelName: 'gpt-4.1',
    displayName: 'GPT-4.1',
    sourceDisplayName: 'OpenAI 官方',
    protocolId: 'openai-chat-completions',
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: false,
  },
  {
    id: 'anthropic-main/claude-sonnet-4-5',
    providerId: 'anthropic-main',
    modelName: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    sourceDisplayName: 'Anthropic 官方',
    protocolId: 'anthropic-messages',
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
  },
]

const SAMPLE_BUILTIN_PROTOCOL_PACKAGE = {
  schemaVersion: 5,
  spec: {
    id: 'openai-chat-completions',
    name: 'OpenAI Chat',
    version: '1.0.0',
    family: 'openai_chat',
    wireVersion: 'v1',
    documents: {},
    operations: {},
  },
  mapping: {
    coreVersion: 2,
    dslVersion: 3,
    native: { preserve: false },
    capabilities: {},
    directions: {},
    operations: {},
    samples: [],
  },
} as const

const LLM_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: PLUGIN_PACKAGE_LLM,
  version: '0.1.0',
  kind: 'provider',
  category: 'llm',
  displayName: '大模型协议接入',
  description: '统一管理多协议大模型渠道、可用模型与自定义 API 协议',
  bootStage: 'business',
  protected: false,
  reusable: false,
  ownedTables: [],
  services: { provide: [], inject: ['llm', 'config'], optional: ['webui'] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const TEST_OWNER_PRINCIPAL = {
  id: 'u-owner',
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

function createBaseAuthAndManifestMethods(): Omit<ControlPlaneRpcClient, 'call' | 'callRaw'> {
  return {
    getAuthStatus: async () => ({
      authMode: 'both' as const,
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

function resolveBuiltinProtocolRawRpc(
  rpcKey: string,
  input: Readonly<Record<string, unknown>>,
  verifyCalls: Record<string, unknown>[],
): unknown {
  if (rpcKey === 'llmSource/listBuiltinProtocols') {
    return {
      items: [
        {
          protocolId: 'openai-chat-completions',
          displayName: 'OpenAI Chat',
          family: 'openai_chat',
          defaultBaseUrl: 'https://api.openai.com',
          generationPath: '/v1/chat/completions',
          requiresApiKey: true,
        },
        {
          protocolId: 'anthropic-messages',
          displayName: 'Anthropic Messages',
          family: 'anthropic',
          defaultBaseUrl: 'https://api.anthropic.com',
          generationPath: '/v1/messages',
          requiresApiKey: true,
        },
      ],
    }
  }
  if (rpcKey === 'llmSource/getBuiltinProtocolPackage') {
    return {
      protocolId: input.protocolId,
      packageJson: JSON.stringify(SAMPLE_BUILTIN_PROTOCOL_PACKAGE),
    }
  }
  if (rpcKey === 'llmSource/verifyCustomProtocol') {
    verifyCalls.push(input)
    return {
      isOk: true,
      protocolId: 'custom:openai-chat-completions-copy',
      displayName: 'OpenAI Chat 副本',
      hash: 'abcdef1234567890',
      issues: [],
    }
  }
  if (rpcKey === 'llmSource/previewWire') {
    return {
      resolvedUrl: 'https://api.example.com/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: 'Bearer [REDACTED]' },
      wireBodyJson: '{\n  "model": "gpt-4.1"\n}',
      diagnostics: [],
    }
  }
  return {}
}

function createLlmRpcHarness(options?: {
  readonly initialConfig?: Record<string, unknown>
  readonly initialModels?: readonly ControlPlaneLlmModelItem[]
  readonly defaultModel?: string
  readonly configuredDefaultModel?: string
  readonly shouldBumpRevOnSetKey?: boolean
}) {
  let gatewayConfig: Record<string, unknown> = options?.initialConfig ?? {
    ...DEFAULT_GATEWAY_CONFIG,
  }
  let rev = INITIAL_REV
  let defaultModel = options?.defaultModel ?? 'openai-main/gpt-4.1'
  let configuredDefaultModel = options?.configuredDefaultModel
  const models: readonly ControlPlaneLlmModelItem[] = options?.initialModels ?? DEFAULT_TEST_MODELS

  const updateEntryCalls: PluginsUpdateEntryInput[] = []
  const setKeyCalls: SecretsSetKeyInput[] = []
  const setDefaultCalls: string[] = []
  const verifyCalls: Record<string, unknown>[] = []
  const discoverCalls: BuiltinRpcContractMap['llm/discoverModels']['input'][] = []

  const buildLlmEntryView = () => ({
    id: 'llm',
    plugin: PLUGIN_PACKAGE_LLM,
    enabled: true,
    required: false,
    config: gatewayConfig,
    status: 'active' as const,
    epoch: 1,
    reloadCount: 0,
    updatedAt: FIXED_TIMESTAMP_MS,
  })

  const rpcClient: ControlPlaneRpcClient = {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'plugins/catalog') {
        return {
          rev,
          schemaVersion: 2,
          items: [
            {
              packageName: PLUGIN_PACKAGE_LLM,
              version: '0.1.0',
              description: LLM_MANIFEST.description,
              isInstalled: true,
              isOfficial: true,
              isProtected: false,
              manifest: LLM_MANIFEST,
              entries: [buildLlmEntryView()],
            },
          ],
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/onboardingStatus') {
        return { needsSetup: false } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/getDetail') {
        const detail: PluginsGetDetailOutput = {
          rev,
          packageName: PLUGIN_PACKAGE_LLM,
          version: '0.1.0',
          description: LLM_MANIFEST.description,
          isInstalled: true,
          isOfficial: true,
          isProtected: false,
          manifest: LLM_MANIFEST,
          entries: [buildLlmEntryView()],
          selectedEntryId: 'llm',
          projectedSchema: null,
        }
        return detail as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/updateEntry') {
        const request = input as PluginsUpdateEntryInput
        updateEntryCalls.push(request)
        if (request.expectedRev !== rev) {
          throw new RpcClientError({
            status: HTTP_STATUS_CONFLICT,
            code: 'CONFIG_CONFLICT',
            message: `expected rev ${String(request.expectedRev)} but current is ${String(rev)}`,
            isRetryable: true,
          })
        }
        if (request.patch.config) {
          gatewayConfig = request.patch.config as Record<string, unknown>
        }
        rev += 1
        return {
          rev,
          snapshotHash: `hash-${String(rev)}`,
          level: 'L1',
          restartRequired: false,
          changedPointers: ['/entries/0/config'],
          affectedEntryIds: [request.entryId],
          redactedPatch: [],
          reconciledAt: FIXED_TIMESTAMP_MS,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'secrets/setKey') {
        const request = input as SecretsSetKeyInput
        setKeyCalls.push(request)
        if (options?.shouldBumpRevOnSetKey) rev += 1
        return { ok: true, key: request.key } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'llm/listModels') {
        return {
          defaultModel,
          ...(configuredDefaultModel !== undefined ? { configuredDefaultModel } : {}),
          items: models,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'llm/setDefaultModel') {
        const request = input as BuiltinRpcContractMap['llm/setDefaultModel']['input']
        defaultModel = request.modelId
        configuredDefaultModel = request.modelId
        setDefaultCalls.push(request.modelId)
        rev += 1
        return { defaultModel, rev } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'llm/discoverModels') {
        discoverCalls.push(input as BuiltinRpcContractMap['llm/discoverModels']['input'])
        return {
          endpoint: 'https://api.example.com/v1/models',
          items: [{ id: 'deepseek-chat', displayName: 'deepseek-chat' }],
          ok: true,
          endpointUrl: 'https://api.example.com/v1/models',
          models: [
            {
              id: 'deepseek-chat',
              name: 'deepseek-chat',
              protocol: 'openai-chat-completions',
            },
          ],
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {
        items: [],
        nextCursor: null,
      } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    async callRaw(rpcKey: string, input: Readonly<Record<string, unknown>>): Promise<unknown> {
      return resolveBuiltinProtocolRawRpc(rpcKey, input, verifyCalls)
    },
    ...createBaseAuthAndManifestMethods(),
  }

  return {
    rpcClient,
    updateEntryCalls,
    setKeyCalls,
    setDefaultCalls,
    verifyCalls,
    discoverCalls,
    getGatewayConfig: () => gatewayConfig,
  }
}

function renderWithProviders(element: React.ReactElement) {
  const queryClient = createTestQueryClient()
  return render(
    <QueryClientProvider client={queryClient}>
      {element}
      <StudioToaster />
    </QueryClientProvider>,
  )
}

function addOpenAiKeyAndManualModel(modal: HTMLElement, apiKey: string, modelName: string): void {
  const openaiCard = within(modal).getByTestId('llm-protocol-card-openai-chat-completions')
  fireEvent.click(within(openaiCard).getByRole('button', { name: '添加 Key' }))
  fireEvent.change(within(openaiCard).getByLabelText('OpenAI Chat API Key 1'), {
    target: { value: apiKey },
  })
  const manualModelInput = within(modal).getByLabelText('手动添加模型')
  fireEvent.change(manualModelInput, { target: { value: modelName } })
  fireEvent.keyDown(manualModelInput, { key: 'Enter' })
}

function expectOverviewColumnAlignments(cells: readonly HTMLElement[]): void {
  expect(cells).toHaveLength(EXPECTED_OVERVIEW_COLUMN_ALIGNS.length)
  for (const [columnIndex, expectedAlign] of EXPECTED_OVERVIEW_COLUMN_ALIGNS.entries()) {
    const className = cells[columnIndex]?.className ?? ''
    expect(className).toContain(`text-${expectedAlign}`)
    if (expectedAlign === 'center') {
      expect(className).not.toContain('text-left')
    }
  }
}

afterEach(() => {
  cleanup()
  useStudioStore.getState().clearAllUnsavedDrafts()
  useStudioStore.setState({ toasts: [] })
  window.history.replaceState(null, '', '/')
  vi.restoreAllMocks()
})

describe('@elysia-ai/plugin-llm three-page workbench', () => {
  it('registers models as default tab and omits 插件配置 / 生效范围 tabs', async () => {
    expect(resolveDefaultTabId(PLUGIN_PACKAGE_LLM)).toBe(TAB_LLM_MODELS)
    const { rpcClient } = createLlmRpcHarness()
    renderWithProviders(
      <PluginWorkbenchPage pluginOrEntryId={PLUGIN_PACKAGE_LLM} rpcClient={rpcClient} />,
    )

    const tabList = await screen.findByTestId('plugin-workbench-tabs')
    expect(
      within(tabList).getByRole('tab', { name: '可用模型' }).getAttribute('aria-selected'),
    ).toBe('true')
    expect(within(tabList).getByRole('tab', { name: '模型源' })).toBeTruthy()
    expect(within(tabList).getByRole('tab', { name: '协议设计器' })).toBeTruthy()
    expect(within(tabList).queryByRole('tab', { name: '插件配置' })).toBeNull()
    expect(within(tabList).queryByRole('tab', { name: '生效范围与过滤' })).toBeNull()
  })

  it('overview renders models with source and protocol and calls llm/setDefaultModel', async () => {
    const harness = createLlmRpcHarness()
    const onNavigateSources = vi.fn()
    renderWithProviders(
      <LlmModelsOverviewPane
        rpcClient={harness.rpcClient}
        onNavigateSources={onNavigateSources}
        onRequestAddSource={vi.fn()}
      />,
    )

    const table = await screen.findByRole('table')
    expect(within(table).getByText('GPT-4.1')).toBeTruthy()
    expect(within(table).getByText('Claude Sonnet 4.5')).toBeTruthy()
    expect(within(table).getByText('Anthropic 官方')).toBeTruthy()
    expect(within(table).getByText('Anthropic')).toBeTruthy()
    expect(within(table).getByText('默认')).toBeTruthy()

    const claudeRow = within(table).getByText('Claude Sonnet 4.5').closest('tr')
    if (!claudeRow) throw new Error('Expected Claude Sonnet 4.5 row')
    fireEvent.click(within(claudeRow).getByRole('button', { name: '设为默认' }))

    await waitFor(() => {
      expect(harness.setDefaultCalls).toEqual(['anthropic-main/claude-sonnet-4-5'])
    })
    expect(await screen.findByText('已将 Claude Sonnet 4.5 设为默认对话模型')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '管理模型源' })).toBeNull()
    expect(onNavigateSources).not.toHaveBeenCalled()
  })

  it('sources pane adds a source, toggles enabled, and deletes with ConfirmDialog', async () => {
    const harness = createLlmRpcHarness()
    renderWithProviders(<LlmSourcesManagerPane rpcClient={harness.rpcClient} />)

    const existingRow = await screen.findByTestId('llm-source-row-openai-main')
    expect(existingRow).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '添加模型源' }))
    const modal = await screen.findByTestId('llm-source-form-modal')

    fireEvent.change(within(modal).getByLabelText('名称'), {
      target: { value: 'DeepSeek Gateway' },
    })
    const sourceIdInput = within(modal).getByLabelText('标识') as HTMLInputElement
    expect(sourceIdInput.value).toBe('deepseek-gateway')

    fireEvent.change(within(modal).getByLabelText('接口地址'), {
      target: { value: 'https://api.deepseek.com' },
    })
    addOpenAiKeyAndManualModel(modal, 'sk-test-deepseek', 'deepseek-chat')

    fireEvent.click(within(modal).getByTestId('llm-source-save-btn'))

    await waitFor(() => {
      expect(harness.setKeyCalls).toHaveLength(1)
      expect(harness.updateEntryCalls.length).toBe(1)
      expect(screen.queryByTestId('llm-source-form-modal')).toBeNull()
    })

    const savedVaultKey = harness.setKeyCalls[0]?.key ?? ''
    expect(savedVaultKey).toMatch(DEEPSEEK_VAULT_KEY_PATTERN)
    expect(harness.setKeyCalls[0]?.value).toBe('sk-test-deepseek')

    const firstUpdateConfig = harness.updateEntryCalls[0]?.patch.config as
      | {
          sources: Array<{
            sourceId: string
            apiKey?: unknown
            apiKeys?: Array<{ key: unknown; enabled?: boolean; protocols?: string[] }>
            models: string[]
          }>
        }
      | undefined
    const savedSources = firstUpdateConfig?.sources ?? []
    expect(savedSources).toHaveLength(2)
    expect(savedSources[1]?.apiKey).toBeUndefined()
    expect(savedSources[1]).toMatchObject({
      sourceId: 'deepseek-gateway',
      apiKeys: [{ key: `\${secret:${savedVaultKey}}`, enabled: true }],
      models: ['deepseek-chat'],
    })

    const switchBtn = within(screen.getByTestId('llm-source-row-openai-main')).getByRole('switch')
    fireEvent.click(switchBtn)
    await waitFor(() => {
      expect(harness.updateEntryCalls.length).toBe(2)
    })

    const deepseekRow = await screen.findByTestId('llm-source-row-deepseek-gateway')
    fireEvent.click(within(deepseekRow).getByRole('button', { name: '删除 DeepSeek Gateway' }))
    const confirmDialog = await screen.findByTestId('studio-confirm-dialog')
    fireEvent.click(within(confirmDialog).getByTestId('studio-confirm-accept'))

    await waitFor(() => {
      expect(harness.updateEntryCalls.length).toBe(3)
    })
    const afterDeleteConfig = harness.updateEntryCalls[2]?.patch.config as
      | { sources: Array<{ sourceId: string }> }
      | undefined
    const afterDeleteSources = afterDeleteConfig?.sources ?? []
    expect(afterDeleteSources.map((source) => source.sourceId)).toEqual(['openai-main'])
  })

  it('manages multi-protocol per-protocol keys, safe reused-key replacement, URL overrides, and matrix discoverModels', async () => {
    const harness = createLlmRpcHarness({
      initialConfig: {
        sources: [
          {
            sourceId: 'hub-multi',
            displayName: 'Multi Hub',
            enabled: true,
            baseUrl: 'https://hub.example.com',
            protocols: [{ protocolId: 'openai-chat-completions', enabled: true }],
            apiKeys: [
              {
                key: { masked: true, source: 'secret', ref: SHARED_VAULT_REF, value: '***' },
                enabled: true,
              },
            ],
            models: ['gpt-4.1'],
          },
        ],
        customProtocols: {},
      },
    })
    renderWithProviders(<LlmSourcesManagerPane rpcClient={harness.rpcClient} />)

    const hubRow = await screen.findByTestId('llm-source-row-hub-multi')
    fireEvent.click(within(hubRow).getByRole('button', { name: '编辑 Multi Hub' }))
    const modal = await screen.findByTestId('llm-source-form-modal')

    // Enable per-protocol URL override on OpenAI Chat card.
    const openaiCard = within(modal).getByTestId('llm-protocol-card-openai-chat-completions')
    fireEvent.click(within(openaiCard).getByRole('button', { name: '覆写地址' }))
    fireEvent.change(within(openaiCard).getByLabelText('协议 1 覆写地址'), {
      target: { value: 'https://openai-override.example.com' },
    })

    // Add second protocol (defaults to next unused: openai-responses), switch to anthropic-messages.
    fireEvent.click(within(modal).getByRole('button', { name: '添加协议' }))
    selectStudioOption(within(modal).getByLabelText('协议 2'), 'anthropic-messages')

    const anthropicCard = within(modal).getByTestId('llm-protocol-card-anthropic-messages')
    // Reuse OpenAI Chat's saved Vault key, then click 更换 to allocate a brand-new Vault UID.
    fireEvent.click(within(anthropicCard).getByRole('button', { name: '复用其他协议 Key' }))
    expect(within(anthropicCard).getByText(`已存入密钥库 (${SHARED_VAULT_REF})`)).toBeTruthy()
    fireEvent.click(within(anthropicCard).getByRole('button', { name: '更换' }))
    fireEvent.change(within(anthropicCard).getByLabelText('Anthropic API Key 1'), {
      target: { value: 'sk-ant-isolated' },
    })

    // Trigger matrix model discovery and assert payload carries both protocols and keys.
    fireEvent.click(within(modal).getByRole('button', { name: '获取模型列表' }))
    await waitFor(() => expect(harness.discoverCalls).toHaveLength(1))
    expect(harness.discoverCalls[0]).toMatchObject({
      baseUrl: 'https://hub.example.com',
      protocols: [
        {
          id: 'openai-chat-completions',
          enabled: true,
          baseUrl: 'https://openai-override.example.com',
        },
        { id: 'anthropic-messages', enabled: true },
      ],
      keys: [
        {
          key: { masked: true, source: 'secret', ref: SHARED_VAULT_REF, value: '***' },
          enabled: true,
          protocols: ['openai-chat-completions'],
        },
        {
          key: 'sk-ant-isolated',
          enabled: true,
          protocols: ['anthropic-messages'],
        },
      ],
    })

    // Save source and verify fresh Vault UID for Anthropic without mutating OpenAI's donor ref.
    fireEvent.click(within(modal).getByTestId('llm-source-save-btn'))
    await waitFor(() => {
      expect(harness.setKeyCalls).toHaveLength(1)
      expect(harness.updateEntryCalls).toHaveLength(1)
    })
    const anthropicVaultKey = harness.setKeyCalls[0]?.key ?? ''
    expect(anthropicVaultKey).toMatch(ANTHROPIC_VAULT_KEY_PATTERN)
    expect(anthropicVaultKey).not.toBe(SHARED_VAULT_REF)

    const savedConfig = harness.updateEntryCalls[0]?.patch.config as {
      sources: Array<{
        sourceId: string
        apiKey?: unknown
        protocols: Array<{ protocolId: string; baseUrl?: string }>
        apiKeys: Array<{ key: unknown; protocols?: string[] }>
      }>
    }
    const savedHub = savedConfig.sources[0]
    expect(savedHub?.apiKey).toBeUndefined()
    expect(savedHub?.apiKeys).toEqual([
      {
        key: { masked: true, source: 'secret', ref: SHARED_VAULT_REF, value: '***' },
        enabled: true,
        protocols: ['openai-chat-completions'],
      },
      {
        key: `\${secret:${anthropicVaultKey}}`,
        enabled: true,
        protocols: ['anthropic-messages'],
      },
    ])
  })

  it('protocol designer clones a built-in protocol and saves only after verification', async () => {
    const harness = createLlmRpcHarness()
    renderWithProviders(<LlmProtocolDesignerPane rpcClient={harness.rpcClient} />)

    const openaiRow = await screen.findByTestId('builtin-protocol-row-openai-chat-completions')
    fireEvent.click(within(openaiRow).getByRole('button', { name: '创建副本' }))

    const modal = await screen.findByTestId('llm-protocol-editor-modal')
    const saveButton = within(modal).getByTestId('llm-protocol-save-btn') as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)

    fireEvent.click(within(modal).getByTestId('llm-protocol-verify-btn'))
    await waitFor(() => {
      expect(harness.verifyCalls.length).toBe(1)
      expect(saveButton.disabled).toBe(false)
    })
    expect(within(modal).getByTestId('llm-protocol-verify-result').textContent).toContain(
      '校验通过',
    )

    // Any edit invalidates verification and blocks saving until re-verified
    const jsonTextarea = within(modal).getByLabelText('协议 JSON 内容') as HTMLTextAreaElement
    fireEvent.change(jsonTextarea, { target: { value: `${jsonTextarea.value} ` } })
    expect(saveButton.disabled).toBe(true)
    expect(within(modal).getByText('内容已修改，请重新校验')).toBeTruthy()

    fireEvent.click(within(modal).getByTestId('llm-protocol-verify-btn'))
    await waitFor(() => expect(saveButton.disabled).toBe(false))
    fireEvent.click(saveButton)

    await waitFor(() => {
      expect(harness.updateEntryCalls.length).toBe(1)
    })
    const savedConfig = harness.updateEntryCalls[0]?.patch.config as {
      customProtocols: Record<string, { spec: { id: string; name: string } }>
    }
    expect(savedConfig.customProtocols['openai-chat-completions-copy']?.spec.name).toBe(
      'OpenAI Chat 副本',
    )
  })

  it('recovers transparently on first click when replacing an API key bumps rev before updateEntry', async () => {
    const harness = createLlmRpcHarness({
      shouldBumpRevOnSetKey: true,
      initialConfig: {
        sources: [
          {
            sourceId: 'openai-main',
            displayName: 'OpenAI 官方',
            enabled: true,
            baseUrl: 'https://api.openai.com',
            protocols: [{ protocolId: 'openai-chat-completions', enabled: true }],
            apiKeys: [
              {
                key: { masked: true, source: 'secret', ref: 'llm_openai-main_old', value: '***' },
                enabled: true,
              },
            ],
            models: ['gpt-4.1'],
          },
        ],
        customProtocols: {},
      },
    })
    renderWithProviders(<LlmSourcesManagerPane rpcClient={harness.rpcClient} />)

    const row = await screen.findByTestId('llm-source-row-openai-main')
    fireEvent.click(within(row).getByRole('button', { name: '编辑 OpenAI 官方' }))
    const modal = await screen.findByTestId('llm-source-form-modal')

    fireEvent.click(within(modal).getByRole('button', { name: '更换' }))
    fireEvent.change(within(modal).getByLabelText('OpenAI Chat API Key 1'), {
      target: { value: 'sk-rotated-key' },
    })
    fireEvent.click(within(modal).getByTestId('llm-source-save-btn'))

    await waitFor(() => expect(screen.queryByTestId('llm-source-form-modal')).toBeNull())
    expect(harness.setKeyCalls).toHaveLength(1)
    expect(harness.updateEntryCalls).toHaveLength(2)
    expect(harness.updateEntryCalls[0]?.expectedRev).toBe(INITIAL_REV)
    expect(harness.updateEntryCalls[1]?.expectedRev).toBe(SECOND_REV)
  })

  it('does not register false unsaved drafts when saving a source onto a sparse {} llm config and navigating away', async () => {
    window.history.replaceState(
      null,
      '',
      `/plugin/${encodeURIComponent(PLUGIN_PACKAGE_LLM)}?tab=${TAB_LLM_SOURCES}`,
    )
    const harness = createLlmRpcHarness({ initialConfig: {} })
    const queryClient = createTestQueryClient()

    render(
      <App rpcClient={harness.rpcClient} queryClient={queryClient} shouldAutoConnectWs={false} />,
    )

    const [addSourceButton] = await screen.findAllByRole('button', { name: '添加模型源' })
    if (!addSourceButton) throw new Error('Expected 添加模型源 button')
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
    expect(useStudioStore.getState().unsavedDrafts).toEqual({})

    fireEvent.click(addSourceButton)
    const modal = await screen.findByTestId('llm-source-form-modal')
    fireEvent.change(within(modal).getByLabelText('名称'), { target: { value: 'moyuu' } })
    fireEvent.change(within(modal).getByLabelText('接口地址'), {
      target: { value: 'https://api.moyuu.example.com' },
    })
    addOpenAiKeyAndManualModel(modal, 'sk-moyuu-test', 'gpt-4.1-mini')

    fireEvent.click(within(modal).getByTestId('llm-source-save-btn'))

    await waitFor(() => expect(harness.updateEntryCalls).toHaveLength(1))
    expect(await screen.findByTestId('llm-source-row-moyuu')).toBeTruthy()
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
    expect(useStudioStore.getState().unsavedDrafts).toEqual({})

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    await waitFor(() => expect(window.location.pathname).toBe('/plugins'))
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()
  })

  it('centers 渠道/协议/能力 columns and lets operator persist an online model when configuredDefaultModel is offline', async () => {
    const harness = createLlmRpcHarness({
      defaultModel: 'moyuu/gemini-4-hydrogen_as',
      configuredDefaultModel: 'openai/gpt-4.1',
      initialModels: [
        {
          id: 'moyuu/gemini-4-hydrogen_as',
          providerId: 'moyuu',
          modelName: 'gemini-4-hydrogen_as',
          displayName: 'Gemini 4 Hydrogen',
          sourceDisplayName: 'moyuu',
          protocolId: 'openai-chat-completions',
          supportsTools: true,
          supportsVision: true,
          supportsReasoning: true,
        },
      ],
    })
    renderWithProviders(
      <LlmModelsOverviewPane
        rpcClient={harness.rpcClient}
        onNavigateSources={vi.fn()}
        onRequestAddSource={vi.fn()}
      />,
    )

    const table = await screen.findByRole('table')
    expectOverviewColumnAlignments(within(table).getAllByRole('columnheader'))

    const modelRow = within(table).getByText('Gemini 4 Hydrogen').closest('tr')
    if (!modelRow) throw new Error('Expected Gemini 4 Hydrogen row')
    expectOverviewColumnAlignments(within(modelRow).getAllByRole('cell'))

    // Offline configuredDefaultModel must not badge the fallback model as already persisted default.
    expect(within(modelRow).queryByText('默认')).toBeNull()
    fireEvent.click(within(modelRow).getByRole('button', { name: '设为默认' }))
    await waitFor(() => {
      expect(harness.setDefaultCalls).toEqual(['moyuu/gemini-4-hydrogen_as'])
    })
  })
})
