// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlanePluginEntryView,
  ControlPlanePluginManifest,
  ControlPlaneProjectedConfigSchema,
  RpcManifest,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { DynamicComboboxField } from '../src/components/schema-form/DynamicComboboxField.tsx'
import { buildSchemaDefaultConfig, SchemaForm } from '../src/components/schema-form/index.ts'
import { StudioToaster } from '../src/components/ui/index.ts'
import { ENTRY_CONFLICT_REFRESHED_MESSAGE } from '../src/lib/config-conflict-retry.ts'
import { PLUGIN_PACKAGE_RUNTIME } from '../src/lib/plugin-workbench-tabs.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { PluginWorkbenchPage } from '../src/pages/PluginWorkbenchPage.tsx'

const PLUGIN_ONEBOT = '@elysia-ai/plugin-adapter-onebot'
const PLUGIN_QQ = '@elysia-ai/plugin-adapter-qq'
const QQ_ENTRY_ID = 'adapter-qq'
const QQ_APP_ID = '1906516517'
const QQ_SECRET_KEY = 'qq_app_secret_1'
const QQ_SECRET_VALUE = 'qq-secret-value-for-test'
const QQ_SECRET_REF = `${'$'}{secret:${QQ_SECRET_KEY}}`
const MASKED_SECRET_PLACEHOLDER = '***'
const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const DEFAULT_WS_PORT = 8080
const DEFAULT_MAX_RETRIES = 5
const DEFAULT_SANDBOX_TIMEOUT_MS = 3_000
const UPDATED_SANDBOX_TIMEOUT_MS = 5_000
const INITIAL_WS_ENDPOINT = 'ws://initial:3001'
const TEST_WS_ENDPOINT = 'ws://127.0.0.1:3001'
const REMOTE_WS_ENDPOINT = 'ws://remote.example:9001'
const CONFLICTING_REMOTE_WS_ENDPOINT = 'ws://remote:9999'
const UPDATED_WS_PORT = 9090
const RUNTIME_TIMEOUT_INITIAL_MS = 10_000
const RUNTIME_TIMEOUT_EDITED_MS = 25_000
const HTTP_STATUS_CONFLICT = 409
const INITIAL_REV = 1
const SECOND_REV = 2
const OFFLINE_COMBOBOX_MODEL_ID = 'openai/gpt-4.1'
const EXPECTED_OFFLINE_HINT_FRAGMENT = `当前配置值 "${OFFLINE_COMBOBOX_MODEL_ID}" 未在线`

const TEST_COMBOBOX_MODEL_ITEMS = [
  {
    id: 'moyuu/gemini-4-hydrogen_as',
    displayName: 'Gemini 4 Hydrogen',
    providerId: 'moyuu',
  },
  {
    id: 'moyuu/gemini-helium_as',
    displayName: 'Gemini Helium',
    providerId: 'moyuu',
  },
  {
    id: 'anthropic/claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    providerId: 'anthropic',
  },
] as const

const TEST_OWNER_PRINCIPAL = {
  id: 'u-owner',
  username: 'owner',
  role: 'owner',
  authMode: 'cookie',
} as const

const TEST_MANIFEST: RpcManifest = {
  apiVersion: 1,
  serverEpoch: 'epoch-1',
  clientBuildHash: 'hash-1',
  principalRole: 'owner',
  methods: [],
  slots: [],
  mcpApps: [],
}

const ONEBOT_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: PLUGIN_ONEBOT,
  version: '0.2.0',
  kind: 'adapter',
  category: 'adapter',
  displayName: 'OneBot 适配器',
  description: 'OneBot v11 协议接入',
  bootStage: 'business',
  protected: false,
  reusable: true,
  ownedTables: [],
  services: { provide: ['adapter'], inject: ['runtime'], optional: [] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const ONEBOT_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        title: '连接模式',
        enum: ['forward-ws', 'reverse-ws'],
        default: 'forward-ws',
        group: 'conn',
        order: 1,
      },
      endpoint: {
        type: 'string',
        title: 'WebSocket 地址',
        placeholder: TEST_WS_ENDPOINT,
        group: 'conn',
        order: 2,
      },
      listenPort: {
        type: 'integer',
        title: '监听端口',
        default: DEFAULT_WS_PORT,
        group: 'conn',
        order: 3,
      },
      nested: {
        type: 'object',
        title: '重连选项',
        group: 'conn',
        order: 4,
        properties: {
          maxRetries: {
            type: 'integer',
            title: '最大重试次数',
            default: DEFAULT_MAX_RETRIES,
          },
        },
      },
    },
    required: ['endpoint'],
  },
  secretPaths: [],
  reloadTiers: {
    mode: 'L2',
  },
  uiGroups: [{ id: 'conn', title: '连接参数', order: 1 }],
  uiActions: [],
  uiPresets: [],
}

const FLATTENED_OBJECT_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      toolsSecurity: {
        type: 'object',
        title: '工具安全、审批与 OS 沙箱',
        group: 'security',
        properties: {
          requireApproval: {
            type: 'boolean',
            title: '敏感工具审批',
            default: true,
            order: 1,
          },
          sandbox: {
            type: 'object',
            title: 'OS 沙箱隔离',
            description: '控制命令执行的隔离策略',
            order: 2,
            properties: {
              timeoutMs: {
                type: 'integer',
                title: '执行超时',
                default: DEFAULT_SANDBOX_TIMEOUT_MS,
              },
            },
          },
        },
      },
    },
  },
  secretPaths: [],
  reloadTiers: {},
  uiGroups: [{ id: 'security', title: '工具安全与 OS 沙箱', order: 1 }],
  uiActions: [],
  uiPresets: [],
}

function ComboboxHarness(props: { readonly rpcClient: ControlPlaneRpcClient }) {
  const [modelValue, setModelValue] = useState(OFFLINE_COMBOBOX_MODEL_ID)
  return (
    <DynamicComboboxField
      value={modelValue}
      onChange={setModelValue}
      optionsSource={{
        rpc: 'llm/listModels',
        itemsPath: 'items',
        valueField: 'id',
        labelField: 'displayName',
        groupField: 'providerId',
      }}
      rootValues={{}}
      parentPath={[]}
      rpcClient={props.rpcClient}
    />
  )
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderWorkbenchPage(rpcClient: ControlPlaneRpcClient): QueryClient {
  const queryClient = createTestQueryClient()
  render(
    <QueryClientProvider client={queryClient}>
      <PluginWorkbenchPage pluginOrEntryId={PLUGIN_ONEBOT} rpcClient={rpcClient} />
      <StudioToaster />
    </QueryClientProvider>,
  )
  return queryClient
}

function buildOnebotEntry(
  config: Record<string, unknown>,
  overrides?: Partial<ControlPlanePluginEntryView>,
): ControlPlanePluginEntryView {
  return {
    id: 'onebot-main',
    plugin: PLUGIN_ONEBOT,
    enabled: true,
    required: false,
    config,
    status: 'active',
    epoch: 1,
    reloadCount: 0,
    updatedAt: FIXED_TIMESTAMP_MS,
    ...overrides,
  }
}

function createBaseAuthAndManifestRpcMethods(): Omit<ControlPlaneRpcClient, 'call'> {
  return {
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: TEST_OWNER_PRINCIPAL,
    }),
    login: async () => ({ principal: TEST_OWNER_PRINCIPAL }),
    logout: async () => undefined,
    getManifest: async () => TEST_MANIFEST,
  }
}

function buildPluginCatalogItem(
  manifest: ControlPlanePluginManifest,
  entries: readonly ControlPlanePluginEntryView[],
) {
  return {
    packageName: manifest.name,
    version: manifest.version,
    description: manifest.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: manifest.protected,
    manifest,
    entries,
  }
}

function buildPluginDetailResponse(params: {
  readonly rev: number
  readonly manifest: ControlPlanePluginManifest
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null
}) {
  return {
    rev: params.rev,
    ...buildPluginCatalogItem(params.manifest, params.entries),
    selectedEntryId: params.entries[0]?.id,
    projectedSchema: params.projectedSchema,
  }
}

function buildConfigMutationReceipt(
  rev: number,
  affectedEntryId: string,
  changedPointers: readonly string[],
) {
  return {
    rev,
    snapshotHash: `hash-${String(rev)}`,
    level: 'L1' as const,
    restartRequired: false,
    changedPointers: [...changedPointers],
    affectedEntryIds: [affectedEntryId],
    redactedPatch: [],
    reconciledAt: FIXED_TIMESTAMP_MS,
  }
}

function createStubRpcHarness(options: {
  readonly initialEntries: readonly ControlPlanePluginEntryView[]
  readonly projectedSchema?: ControlPlaneProjectedConfigSchema | null
  readonly shouldEnforceRev?: boolean
  readonly onCreateEntry?: (input: BuiltinRpcContractMap['plugins/createEntry']['input']) => void
  readonly onUpdateEntry?: (input: BuiltinRpcContractMap['plugins/updateEntry']['input']) => void
}) {
  let entries: ControlPlanePluginEntryView[] = [...options.initialEntries]
  let rev = INITIAL_REV

  const assertExpectedRev = (expectedRev: number): void => {
    if (!options.shouldEnforceRev || expectedRev === rev) return
    throw new RpcClientError({
      status: HTTP_STATUS_CONFLICT,
      code: 'CONFIG_CONFLICT',
      message: `expected rev ${String(expectedRev)} but current is ${String(rev)}`,
      isRetryable: true,
    })
  }

  const rpcClient: ControlPlaneRpcClient = {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'plugins/getDetail') {
        return buildPluginDetailResponse({
          rev,
          manifest: ONEBOT_MANIFEST,
          entries,
          projectedSchema:
            options.projectedSchema !== undefined ? options.projectedSchema : ONEBOT_SCHEMA,
        }) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/createEntry') {
        const request = input as BuiltinRpcContractMap['plugins/createEntry']['input']
        options.onCreateEntry?.(request)
        assertExpectedRev(request.expectedRev)
        rev += 1
        entries = [
          ...entries,
          {
            id: request.entry.id,
            plugin: request.entry.plugin,
            enabled: Boolean(request.entry.enabled),
            required: false,
            config: { ...(request.entry.config ?? {}) },
            status: request.entry.enabled ? 'active' : 'disposed',
            epoch: 1,
            reloadCount: 0,
            updatedAt: FIXED_TIMESTAMP_MS,
          },
        ]
        return buildConfigMutationReceipt(rev, request.entry.id, [
          '/entries',
        ]) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/updateEntry') {
        const request = input as BuiltinRpcContractMap['plugins/updateEntry']['input']
        options.onUpdateEntry?.(request)
        assertExpectedRev(request.expectedRev)
        rev += 1
        entries = entries.map((entry) =>
          entry.id === request.entryId
            ? {
                ...entry,
                enabled: request.patch.enabled ?? entry.enabled,
                config: { ...(request.patch.config ?? entry.config) },
                status: (request.patch.enabled ?? entry.enabled) ? 'active' : 'disposed',
              }
            : entry,
        )
        return buildConfigMutationReceipt(rev, request.entryId, [
          '/entries/0/config',
        ]) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'secrets/listKeys') {
        return { keys: [] } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {} as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    ...createBaseAuthAndManifestRpcMethods(),
  }

  return {
    rpcClient,
    setServerRev: (nextRev: number) => {
      rev = nextRev
    },
    setServerEntries: (nextEntries: readonly ControlPlanePluginEntryView[]) => {
      entries = [...nextEntries]
    },
  }
}

function createStubRpcClient(options: {
  readonly initialEntries: readonly ControlPlanePluginEntryView[]
  readonly projectedSchema?: ControlPlaneProjectedConfigSchema | null
  readonly onCreateEntry?: (input: BuiltinRpcContractMap['plugins/createEntry']['input']) => void
  readonly onUpdateEntry?: (input: BuiltinRpcContractMap['plugins/updateEntry']['input']) => void
}): ControlPlaneRpcClient {
  return createStubRpcHarness(options).rpcClient
}

const QQ_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: PLUGIN_QQ,
  version: '0.2.0',
  kind: 'adapter',
  category: 'adapter',
  displayName: 'QQ 适配器',
  description: 'QQ 官方机器人接入',
  bootStage: 'business',
  protected: false,
  reusable: true,
  ownedTables: [],
  services: { provide: ['adapter'], inject: ['runtime'], optional: [] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const QQ_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      appId: {
        type: 'string',
        title: 'AppID',
        group: 'conn',
        order: 1,
      },
      appSecret: {
        type: 'string',
        title: 'AppSecret',
        secret: true,
        group: 'conn',
        order: 2,
      },
    },
    required: ['appId'],
  },
  secretPaths: ['appSecret'],
  reloadTiers: {
    appId: 'L1',
    appSecret: 'L1',
  },
  uiGroups: [{ id: 'conn', title: '连接参数', order: 1 }],
  uiActions: [],
  uiPresets: [],
}

function createQqAppRpcHarness() {
  let entries: ControlPlanePluginEntryView[] = []
  let rev = INITIAL_REV
  let storedSecrets: string[] = []
  const createdPayloads: BuiltinRpcContractMap['plugins/createEntry']['input'][] = []

  const rpcClient: ControlPlaneRpcClient = {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'plugins/catalog') {
        return {
          items: [buildPluginCatalogItem(QQ_MANIFEST, entries)],
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/getDetail') {
        return buildPluginDetailResponse({
          rev,
          manifest: QQ_MANIFEST,
          entries,
          projectedSchema: QQ_SCHEMA,
        }) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/createEntry') {
        const request = input as BuiltinRpcContractMap['plugins/createEntry']['input']
        createdPayloads.push(request)
        rev += 1
        entries = [
          {
            id: request.entry.id,
            plugin: request.entry.plugin,
            enabled: Boolean(request.entry.enabled),
            required: false,
            config: {
              appId: QQ_APP_ID,
              appSecret: {
                masked: true,
                source: 'secret',
                ref: QQ_SECRET_KEY,
                value: MASKED_SECRET_PLACEHOLDER,
              },
            },
            status: request.entry.enabled ? 'active' : 'disposed',
            epoch: 1,
            reloadCount: 0,
            updatedAt: FIXED_TIMESTAMP_MS,
          },
        ]
        return buildConfigMutationReceipt(rev, request.entry.id, [
          '/entries',
        ]) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'secrets/listKeys') {
        return { keys: storedSecrets } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'secrets/setKey') {
        const request = input as BuiltinRpcContractMap['secrets/setKey']['input']
        storedSecrets = Array.from(new Set([...storedSecrets, request.key])).sort()
        return { ok: true } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/onboardingStatus') {
        return { needsSetup: false } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'llm/listModels') {
        return {
          items: [],
          defaultModel: '',
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {} as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    ...createBaseAuthAndManifestRpcMethods(),
  }

  return { rpcClient, createdPayloads }
}

const RUNTIME_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: PLUGIN_PACKAGE_RUNTIME,
  version: '0.2.0',
  kind: 'system',
  category: 'system',
  displayName: '核心运行时与消息总线',
  description: '核心运行时配置与过滤策略',
  bootStage: 'control-plane',
  protected: true,
  reusable: false,
  ownedTables: [],
  services: { provide: ['runtime'], inject: ['config'], optional: [] },
  ui: { mode: 'schema', sandbox: 'inline-esm' },
}

const RUNTIME_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      dispatchTimeoutMs: {
        type: 'integer',
        title: '分发超时',
        default: RUNTIME_TIMEOUT_INITIAL_MS,
        group: 'runtime',
        order: 1,
      },
    },
  },
  secretPaths: [],
  reloadTiers: { dispatchTimeoutMs: 'L1' },
  uiGroups: [{ id: 'runtime', title: '运行参数', order: 1 }],
  uiActions: [],
  uiPresets: [],
}

function createRuntimeAppRpcClient(): ControlPlaneRpcClient {
  const entry: ControlPlanePluginEntryView = {
    id: 'runtime',
    plugin: PLUGIN_PACKAGE_RUNTIME,
    enabled: true,
    required: true,
    config: { dispatchTimeoutMs: RUNTIME_TIMEOUT_INITIAL_MS },
    status: 'active',
    epoch: 1,
    reloadCount: 0,
    updatedAt: FIXED_TIMESTAMP_MS,
  }
  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: INITIAL_REV,
          schemaVersion: 2,
          items: [buildPluginCatalogItem(RUNTIME_MANIFEST, [entry])],
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/getDetail') {
        return buildPluginDetailResponse({
          rev: INITIAL_REV,
          manifest: RUNTIME_MANIFEST,
          entries: [entry],
          projectedSchema: RUNTIME_SCHEMA,
        }) as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/listChannelRules') {
        return { items: [] } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/onboardingStatus') {
        return { needsSetup: false } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {} as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    ...createBaseAuthAndManifestRpcMethods(),
  }
}

afterEach(() => {
  cleanup()
  useStudioStore.getState().clearAllUnsavedDrafts()
  useStudioStore.setState({ toasts: [] })
  window.history.replaceState(null, '', '/')
  vi.restoreAllMocks()
})

describe('Workbench draft flow & uniform SchemaForm layout', () => {
  it('extracts nested schema defaults without mutating the source schema', () => {
    const defaults = buildSchemaDefaultConfig(ONEBOT_SCHEMA)
    expect(defaults).toEqual({
      mode: 'forward-ws',
      listenPort: DEFAULT_WS_PORT,
      nested: { maxRetries: DEFAULT_MAX_RETRIES },
    })
    expect(buildSchemaDefaultConfig(null)).toEqual({})
    expect(buildSchemaDefaultConfig(undefined)).toEqual({})
  })

  it('renders SchemaForm immediately for unconfigured plugins and supports create-and-enable and save-draft', async () => {
    const createdPayloads: BuiltinRpcContractMap['plugins/createEntry']['input'][] = []
    const rpcClient = createStubRpcClient({
      initialEntries: [],
      onCreateEntry: (input) => createdPayloads.push(input),
    })

    renderWorkbenchPage(rpcClient)

    // SchemaForm is immediately visible without a blocking placeholder card.
    const endpointInput = (await screen.findByLabelText(/WebSocket 地址/)) as HTMLInputElement
    expect(screen.getByTestId('plugin-draft-creation-bar')).toBeTruthy()
    expect(screen.getByText('待创建实例')).toBeTruthy()

    const portInput = screen.getByLabelText(/监听端口/) as HTMLInputElement
    expect(portInput.value).toBe(String(DEFAULT_WS_PORT))

    fireEvent.change(endpointInput, { target: { value: TEST_WS_ENDPOINT } })
    fireEvent.click(screen.getByRole('button', { name: '创建并启用' }))

    await waitFor(() => expect(createdPayloads).toHaveLength(1))
    expect(createdPayloads[0]?.entry).toMatchObject({
      id: 'adapter-onebot',
      plugin: PLUGIN_ONEBOT,
      enabled: true,
      config: {
        mode: 'forward-ws',
        endpoint: TEST_WS_ENDPOINT,
        listenPort: DEFAULT_WS_PORT,
        nested: { maxRetries: DEFAULT_MAX_RETRIES },
      },
    })
  })

  it('saves unconfigured plugin draft with enabled=false via 保存草稿', async () => {
    const createdPayloads: BuiltinRpcContractMap['plugins/createEntry']['input'][] = []
    const rpcClient = createStubRpcClient({
      initialEntries: [],
      onCreateEntry: (input) => createdPayloads.push(input),
    })

    renderWorkbenchPage(rpcClient)

    await screen.findByLabelText(/WebSocket 地址/)
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }))

    await waitFor(() => expect(createdPayloads).toHaveLength(1))
    expect(createdPayloads[0]?.entry.enabled).toBe(false)
    expect(createdPayloads[0]?.entry.config).toEqual({
      mode: 'forward-ws',
      listenPort: DEFAULT_WS_PORT,
      nested: { maxRetries: DEFAULT_MAX_RETRIES },
    })
  })

  it('creates additional reusable instances as disabled drafts and shows 保存并启用 on disabled entries', async () => {
    const createdPayloads: BuiltinRpcContractMap['plugins/createEntry']['input'][] = []
    const updatedPayloads: BuiltinRpcContractMap['plugins/updateEntry']['input'][] = []
    const rpcClient = createStubRpcClient({
      initialEntries: [
        buildOnebotEntry(
          { mode: 'forward-ws', listenPort: DEFAULT_WS_PORT },
          { enabled: false, status: 'disposed' },
        ),
      ],
      onCreateEntry: (input) => createdPayloads.push(input),
      onUpdateEntry: (input) => updatedPayloads.push(input),
    })

    renderWorkbenchPage(rpcClient)

    const saveAndEnableButton = await screen.findByRole('button', { name: '保存并启用' })
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '新增实例' }))
    fireEvent.click(screen.getByRole('button', { name: '确认新增' }))

    await waitFor(() => expect(createdPayloads).toHaveLength(1))
    expect(createdPayloads[0]?.entry.enabled).toBe(false)
    expect(createdPayloads[0]?.entry.config).toEqual({
      mode: 'forward-ws',
      listenPort: DEFAULT_WS_PORT,
      nested: { maxRetries: DEFAULT_MAX_RETRIES },
    })

    fireEvent.click(saveAndEnableButton)
    await waitFor(() => expect(updatedPayloads).toHaveLength(1))
    expect(updatedPayloads[0]?.patch.enabled).toBe(true)
  })

  it('flattens single-object uiGroups without duplicate headings or border-l-2 vertical bars', () => {
    const onChange = vi.fn()
    const rpcClient = createStubRpcClient({ initialEntries: [] })
    const { container } = render(
      <SchemaForm
        projectedSchema={FLATTENED_OBJECT_SCHEMA}
        value={{
          toolsSecurity: {
            requireApproval: true,
            sandbox: { timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS },
          },
        }}
        onChange={onChange}
        rpcClient={rpcClient}
      />,
    )

    // Group heading renders; duplicate sole-object heading is eliminated.
    expect(screen.getByText('工具安全与 OS 沙箱')).toBeTruthy()
    expect(screen.queryByText('工具安全、审批与 OS 沙箱')).toBeNull()

    // Nested object renders cleanly without border-l-2 vertical stripes.
    expect(screen.getByText('OS 沙箱隔离')).toBeTruthy()
    expect(container.querySelectorAll('.border-l-2')).toHaveLength(0)

    // Dotted data-field-path and value updates stay intact after flattening.
    const timeoutInput = container.querySelector(
      '[data-field-path="toolsSecurity.sandbox.timeoutMs"] input',
    ) as HTMLInputElement | null
    expect(timeoutInput).not.toBeNull()
    expect(timeoutInput?.value).toBe(String(DEFAULT_SANDBOX_TIMEOUT_MS))

    fireEvent.change(timeoutInput as HTMLInputElement, {
      target: { value: String(UPDATED_SANDBOX_TIMEOUT_MS) },
    })
    expect(onChange).toHaveBeenCalledWith({
      toolsSecurity: {
        requireApproval: true,
        sandbox: { timeoutMs: UPDATED_SANDBOX_TIMEOUT_MS },
      },
    })
  })

  it('self-heals non-conflicting 409 on createEntry after background rev bump while keeping draft config', async () => {
    const createAttempts: BuiltinRpcContractMap['plugins/createEntry']['input'][] = []
    const harness = createStubRpcHarness({
      initialEntries: [],
      shouldEnforceRev: true,
      onCreateEntry: (input) => createAttempts.push(input),
    })

    renderWorkbenchPage(harness.rpcClient)

    const endpointInput = (await screen.findByLabelText(/WebSocket 地址/)) as HTMLInputElement
    fireEvent.change(endpointInput, { target: { value: TEST_WS_ENDPOINT } })

    // Simulate an unrelated background revision bump (e.g. secret write or another plugin).
    harness.setServerRev(SECOND_REV)
    fireEvent.click(screen.getByRole('button', { name: '创建并启用' }))

    await waitFor(() => expect(createAttempts).toHaveLength(2))
    expect(createAttempts[0]?.expectedRev).toBe(INITIAL_REV)
    expect(createAttempts[1]?.expectedRev).toBe(SECOND_REV)
    expect(createAttempts[1]?.entry.config).toMatchObject({
      endpoint: TEST_WS_ENDPOINT,
      listenPort: DEFAULT_WS_PORT,
    })
  })

  it('refuses to overwrite on genuine 409 entry collision and syncs the latest rev', async () => {
    const initialEntry = buildOnebotEntry({
      mode: 'forward-ws',
      endpoint: INITIAL_WS_ENDPOINT,
      listenPort: DEFAULT_WS_PORT,
    })
    const updateAttempts: BuiltinRpcContractMap['plugins/updateEntry']['input'][] = []
    const harness = createStubRpcHarness({
      initialEntries: [initialEntry],
      shouldEnforceRev: true,
      onUpdateEntry: (input) => updateAttempts.push(input),
    })

    renderWorkbenchPage(harness.rpcClient)

    const endpointInput = (await screen.findByLabelText(/WebSocket 地址/)) as HTMLInputElement
    fireEvent.change(endpointInput, { target: { value: TEST_WS_ENDPOINT } })

    // Simulate another session modifying the exact same entry remotely.
    harness.setServerRev(SECOND_REV)
    harness.setServerEntries([
      {
        ...initialEntry,
        config: {
          mode: 'forward-ws',
          endpoint: CONFLICTING_REMOTE_WS_ENDPOINT,
          listenPort: DEFAULT_WS_PORT,
        },
      },
    ])

    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))

    await waitFor(() =>
      expect(
        useStudioStore
          .getState()
          .toasts.some((toast) => toast.message === ENTRY_CONFLICT_REFRESHED_MESSAGE),
      ).toBe(true),
    )
    expect(updateAttempts).toHaveLength(1)
    expect(endpointInput.value).toBe(TEST_WS_ENDPOINT)
  })

  it('creates and enables QQ adapter with masked secret ref without triggering a false unsaved-draft modal', async () => {
    window.history.replaceState(null, '', `/plugin/${encodeURIComponent(PLUGIN_QQ)}`)
    const harness = createQqAppRpcHarness()
    const queryClient = createTestQueryClient()

    render(
      <App rpcClient={harness.rpcClient} queryClient={queryClient} shouldAutoConnectWs={false} />,
    )

    const appIdInput = (await screen.findByLabelText(/AppID/)) as HTMLInputElement
    fireEvent.change(appIdInput, { target: { value: QQ_APP_ID } })

    fireEvent.click(screen.getByRole('button', { name: '录入新密钥' }))
    fireEvent.change(screen.getByLabelText('新密钥名称'), { target: { value: QQ_SECRET_KEY } })
    fireEvent.change(screen.getByLabelText('密钥内容'), { target: { value: QQ_SECRET_VALUE } })
    fireEvent.click(screen.getByRole('button', { name: '存入密钥库并绑定' }))

    await waitFor(() =>
      expect((screen.getByLabelText('选择已有密钥库键名') as HTMLButtonElement).value).toBe(
        QQ_SECRET_KEY,
      ),
    )
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '创建并启用' }))

    await waitFor(() => expect(harness.createdPayloads).toHaveLength(1))
    expect(harness.createdPayloads[0]?.entry.config).toEqual({
      appId: QQ_APP_ID,
      appSecret: QQ_SECRET_REF,
    })
    await waitFor(() => expect(window.location.search).toContain(`entry=${QQ_ENTRY_ID}`))
    await waitFor(() => expect(useStudioStore.getState().hasUnsavedDraft).toBe(false))
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()

    // Wait for post-create refetch to settle with masked secret descriptor and navigate away cleanly.
    await screen.findByText('运行中')
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    await waitFor(() => expect(window.location.pathname).toBe('/plugins'))
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()
  })

  it('auto-syncs clean sparse config baseline on remote refetch without flagging unsaved drafts', async () => {
    const sparseEntry = buildOnebotEntry({})
    const harness = createStubRpcHarness({ initialEntries: [sparseEntry] })
    const queryClient = renderWorkbenchPage(harness.rpcClient)

    const endpointInput = (await screen.findByLabelText(/WebSocket 地址/)) as HTMLInputElement
    expect(endpointInput.value).toBe('')
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)

    harness.setServerRev(SECOND_REV)
    harness.setServerEntries([
      {
        ...sparseEntry,
        config: { endpoint: REMOTE_WS_ENDPOINT, listenPort: UPDATED_WS_PORT },
      },
    ])
    await act(async () => {
      await queryClient.invalidateQueries()
    })

    await waitFor(() => {
      expect((screen.getByLabelText(/WebSocket 地址/) as HTMLInputElement).value).toBe(
        REMOTE_WS_ENDPOINT,
      )
      expect((screen.getByLabelText(/监听端口/) as HTMLInputElement).value).toBe(
        String(UPDATED_WS_PORT),
      )
    })
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
    expect(useStudioStore.getState().unsavedDrafts).toEqual({})
  })

  it('preserves dirty draft field X across remote update of unrelated field Y and syncs Y after reverting X', async () => {
    const initialEntry = buildOnebotEntry({
      mode: 'forward-ws',
      endpoint: INITIAL_WS_ENDPOINT,
      listenPort: DEFAULT_WS_PORT,
    })
    const harness = createStubRpcHarness({ initialEntries: [initialEntry] })
    const queryClient = renderWorkbenchPage(harness.rpcClient)

    const endpointInput = (await screen.findByLabelText(/WebSocket 地址/)) as HTMLInputElement
    fireEvent.change(endpointInput, { target: { value: TEST_WS_ENDPOINT } })
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(true)

    harness.setServerRev(SECOND_REV)
    harness.setServerEntries([
      {
        ...initialEntry,
        config: { mode: 'forward-ws', endpoint: INITIAL_WS_ENDPOINT, listenPort: UPDATED_WS_PORT },
      },
    ])
    await act(async () => {
      await queryClient.invalidateQueries()
    })

    await waitFor(() => {
      expect((screen.getByLabelText(/WebSocket 地址/) as HTMLInputElement).value).toBe(
        TEST_WS_ENDPOINT,
      )
      const draftEntry = useStudioStore.getState().unsavedDrafts[`plugin-config:${PLUGIN_ONEBOT}`]
      expect(draftEntry?.changes.map((change) => change.id)).toEqual(['endpoint'])
    })

    // Reverting X back to baseline clears dirty state and adopts the latest server config for Y.
    fireEvent.change(endpointInput, { target: { value: INITIAL_WS_ENDPOINT } })
    await waitFor(() => {
      expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
      expect((screen.getByLabelText(/监听端口/) as HTMLInputElement).value).toBe(
        String(UPDATED_WS_PORT),
      )
    })
  })

  it('resets edited runtime config back to server baseline after same-plugin tab discard', async () => {
    window.history.replaceState(null, '', `/plugin/${encodeURIComponent(PLUGIN_PACKAGE_RUNTIME)}`)
    const rpcClient = createRuntimeAppRpcClient()
    const queryClient = createTestQueryClient()

    render(<App rpcClient={rpcClient} queryClient={queryClient} shouldAutoConnectWs={false} />)

    const timeoutInput = (await screen.findByLabelText(/分发超时/)) as HTMLInputElement
    expect(timeoutInput.value).toBe(String(RUNTIME_TIMEOUT_INITIAL_MS))

    fireEvent.change(timeoutInput, { target: { value: String(RUNTIME_TIMEOUT_EDITED_MS) } })
    await waitFor(() => expect(useStudioStore.getState().hasUnsavedDraft).toBe(true))

    const tabList = screen.getByTestId('plugin-workbench-tabs')
    fireEvent.click(within(tabList).getByRole('tab', { name: '过滤器规则' }))

    const dialog = await screen.findByTestId('studio-confirm-dialog')
    fireEvent.click(within(dialog).getByTestId('studio-confirm-accept'))

    await waitFor(() => expect(window.location.search).toContain('tab=filters'))
    await waitFor(() => expect(useStudioStore.getState().hasUnsavedDraft).toBe(false))

    fireEvent.click(within(tabList).getByRole('tab', { name: '基础配置' }))
    const restoredInput = (await screen.findByLabelText(/分发超时/)) as HTMLInputElement
    expect(restoredInput.value).toBe(String(RUNTIME_TIMEOUT_INITIAL_MS))
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
  })

  it('opens DynamicComboboxField with all provider-grouped models when initial value is offline and filters only while typing', async () => {
    const rpcClient: ControlPlaneRpcClient = {
      ...createStubRpcClient({ initialEntries: [] }),
      callRaw: vi.fn(async () => ({ items: TEST_COMBOBOX_MODEL_ITEMS })),
    }

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ComboboxHarness rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    const combobox = screen.getByRole('combobox')
    fireEvent.focus(combobox)

    const listbox = await screen.findByRole('listbox')
    await waitFor(() => {
      expect(within(listbox).getByText('Gemini 4 Hydrogen')).toBeTruthy()
    })
    expect(within(listbox).getByText('Gemini Helium')).toBeTruthy()
    expect(within(listbox).getByText('Claude Sonnet 4.5')).toBeTruthy()
    expect(within(listbox).getByText('moyuu')).toBeTruthy()
    expect(within(listbox).getByText('anthropic')).toBeTruthy()
    expect(listbox.textContent).toContain(EXPECTED_OFFLINE_HINT_FRAGMENT)

    // Filtering activates only during active typing and matches provider group names.
    fireEvent.change(combobox, { target: { value: 'moyuu' } })
    expect(within(listbox).getByText('Gemini 4 Hydrogen')).toBeTruthy()
    expect(within(listbox).getByText('Gemini Helium')).toBeTruthy()
    expect(within(listbox).queryByText('Claude Sonnet 4.5')).toBeNull()

    // Dismissing with Escape and reopening via chevron restores the full list.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.pointerDown(screen.getByRole('button', { name: '展开候选项' }))
    const reopenedListbox = await screen.findByRole('listbox')
    expect(within(reopenedListbox).getByText('Claude Sonnet 4.5')).toBeTruthy()
  })
})
