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
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSchemaDefaultConfig, SchemaForm } from '../src/components/schema-form/index.ts'
import { StudioToaster } from '../src/components/ui/index.ts'
import { ENTRY_CONFLICT_REFRESHED_MESSAGE } from '../src/lib/config-conflict-retry.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { PluginWorkbenchPage } from '../src/pages/PluginWorkbenchPage.tsx'

const PLUGIN_ONEBOT = '@elysia-ai/plugin-adapter-onebot'
const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const DEFAULT_WS_PORT = 8080
const DEFAULT_MAX_RETRIES = 5
const DEFAULT_SANDBOX_TIMEOUT_MS = 3_000
const UPDATED_SANDBOX_TIMEOUT_MS = 5_000
const TEST_WS_ENDPOINT = 'ws://127.0.0.1:3001'
const HTTP_STATUS_CONFLICT = 409
const INITIAL_REV = 1
const SECOND_REV = 2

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

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderWorkbenchPage(rpcClient: ControlPlaneRpcClient): void {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <PluginWorkbenchPage pluginOrEntryId={PLUGIN_ONEBOT} rpcClient={rpcClient} />
      <StudioToaster />
    </QueryClientProvider>,
  )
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
        return {
          rev,
          packageName: PLUGIN_ONEBOT,
          version: ONEBOT_MANIFEST.version,
          description: ONEBOT_MANIFEST.description,
          isInstalled: true,
          isOfficial: true,
          isProtected: false,
          manifest: ONEBOT_MANIFEST,
          entries,
          selectedEntryId: entries[0]?.id,
          projectedSchema:
            options.projectedSchema !== undefined ? options.projectedSchema : ONEBOT_SCHEMA,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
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
        return {
          rev,
          snapshotHash: `hash-${String(rev)}`,
          level: 'L1',
          restartRequired: false,
          changedPointers: ['/entries'],
          affectedEntryIds: [request.entry.id],
          redactedPatch: [],
          reconciledAt: FIXED_TIMESTAMP_MS,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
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
      if (rpcKey === 'secrets/listKeys') {
        return { keys: [] } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {} as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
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

afterEach(() => {
  cleanup()
  useStudioStore.setState({ toasts: [] })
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
        {
          id: 'onebot-main',
          plugin: PLUGIN_ONEBOT,
          enabled: false,
          required: false,
          config: { mode: 'forward-ws', listenPort: DEFAULT_WS_PORT },
          status: 'disposed',
          epoch: 1,
          reloadCount: 0,
          updatedAt: FIXED_TIMESTAMP_MS,
        },
      ],
      onCreateEntry: (input) => createdPayloads.push(input),
      onUpdateEntry: (input) => updatedPayloads.push(input),
    })

    renderWorkbenchPage(rpcClient)

    // Disabled entry shows 保存并启用 and 保存草稿.
    const saveAndEnableButton = await screen.findByRole('button', { name: '保存并启用' })
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy()

    // Clicking + 新增实例 creates a disabled draft with schema defaults.
    fireEvent.click(screen.getByRole('button', { name: '新增实例' }))
    fireEvent.click(screen.getByRole('button', { name: '确认新增' }))

    await waitFor(() => expect(createdPayloads).toHaveLength(1))
    expect(createdPayloads[0]?.entry.enabled).toBe(false)
    expect(createdPayloads[0]?.entry.config).toEqual({
      mode: 'forward-ws',
      listenPort: DEFAULT_WS_PORT,
      nested: { maxRetries: DEFAULT_MAX_RETRIES },
    })

    // Return to main draft and enable it with 保存并启用.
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
    const initialEntry: ControlPlanePluginEntryView = {
      id: 'onebot-main',
      plugin: PLUGIN_ONEBOT,
      enabled: true,
      required: false,
      config: { mode: 'forward-ws', endpoint: 'ws://initial:3001', listenPort: DEFAULT_WS_PORT },
      status: 'active',
      epoch: 1,
      reloadCount: 0,
      updatedAt: FIXED_TIMESTAMP_MS,
    }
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
        config: { mode: 'forward-ws', endpoint: 'ws://remote:9999', listenPort: DEFAULT_WS_PORT },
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
})
