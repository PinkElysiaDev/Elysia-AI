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
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { CommandPalette } from '../src/components/CommandPalette.tsx'
import { ConfirmDialog } from '../src/components/ConfirmDialog.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import { StudioToaster } from '../src/components/ui/index.ts'
import {
  PLUGIN_PACKAGE_MCP,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  resolveDefaultTabId,
  SCOPE_TAB_LABEL,
  TAB_CONFIG,
  TAB_INSPECTOR,
  TAB_SCOPE,
} from '../src/lib/plugin-workbench-tabs.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { PluginWorkbenchPage } from '../src/pages/PluginWorkbenchPage.tsx'

const PLUGIN_DEMO = '@elysia-ai/plugin-demo'
const PLUGIN_OTHER = '@elysia-ai/plugin-other'
const MCP_DISPLAY_NAME = 'MCP 外部工具接入'
const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const INITIAL_TIMEOUT_MS = 5000
const EDITED_TIMEOUT_MS = 9000
const SERVER_PUSHED_TIMEOUT_MS = 12000
const ENTRY_BETA_TIMEOUT_MS = 3000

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

function buildManifest(overrides: {
  readonly name: string
  readonly displayName: string
  readonly category: ControlPlanePluginManifest['category']
  readonly isProtected?: boolean
}): ControlPlanePluginManifest {
  return {
    manifestVersion: 1,
    name: overrides.name,
    version: '1.0.0',
    kind: overrides.isProtected ? 'system' : 'extension',
    category: overrides.category,
    displayName: overrides.displayName,
    description: `${overrides.displayName}说明`,
    bootStage: overrides.isProtected ? 'control-plane' : 'business',
    protected: Boolean(overrides.isProtected),
    reusable: true,
    ownedTables: [],
    services: { provide: ['runtime'], inject: ['config'], optional: ['db'] },
    ui: { mode: 'schema', sandbox: 'inline-esm' },
  }
}

function createInstalledPluginSummary(overrides: {
  readonly packageName: string
  readonly entryId: string
  readonly displayName: string
  readonly category: ControlPlanePluginManifest['category']
  readonly isProtected?: boolean
}): ControlPlaneInstalledPluginSummary {
  const manifest = buildManifest({
    name: overrides.packageName,
    displayName: overrides.displayName,
    category: overrides.category,
    isProtected: overrides.isProtected,
  })
  return {
    packageName: overrides.packageName,
    version: '1.0.0',
    description: manifest.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: Boolean(overrides.isProtected),
    manifest,
    entries: [
      {
        id: overrides.entryId,
        plugin: overrides.packageName,
        enabled: true,
        required: Boolean(overrides.isProtected),
        config: {},
        status: 'active',
        epoch: 1,
        reloadCount: 0,
        updatedAt: FIXED_TIMESTAMP_MS,
      },
    ],
  }
}

function createStubAuthHandlers(rpcManifest: RpcManifest) {
  return {
    getAuthStatus: async () => ({
      authMode: 'both' as const,
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: TEST_OWNER_PRINCIPAL,
    }),
    login: async () => ({ principal: TEST_OWNER_PRINCIPAL }),
    logout: async () => undefined,
    getManifest: async () => rpcManifest,
  }
}

function createRuntimeNavigationRpcStub(): ControlPlaneRpcClient {
  const catalogItems: readonly ControlPlaneInstalledPluginSummary[] = [
    createInstalledPluginSummary({
      packageName: PLUGIN_PACKAGE_RUNTIME,
      entryId: 'runtime',
      displayName: '核心运行时与消息总线',
      category: 'system',
      isProtected: true,
    }),
    createInstalledPluginSummary({
      packageName: PLUGIN_PACKAGE_MCP,
      entryId: 'mcp',
      displayName: MCP_DISPLAY_NAME,
      category: 'tools',
    }),
    createInstalledPluginSummary({
      packageName: PLUGIN_PACKAGE_MEMORY,
      entryId: 'memory',
      displayName: '长期记忆系统',
      category: 'agent',
    }),
  ]

  const rpcManifest: RpcManifest = {
    apiVersion: 1,
    serverEpoch: 'epoch-1',
    clientBuildHash: 'hash-1',
    principalRole: 'owner',
    methods: [],
    slots: [],
    mcpApps: [],
    capabilities: { hasMemory: true, hasMcp: true },
  }

  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'agent/onboardingStatus') {
        return {
          schemaVersion: 2,
          hasDb: true,
          hasAgent: true,
          hasLlmService: true,
          hasConfiguredLlmProvider: true,
          registeredModelCount: 1,
          defaultModel: 'deepseek/deepseek-chat',
          isDefaultModelAvailable: true,
          needsSetup: false,
          configuredProviders: [],
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: 1,
          schemaVersion: 2,
          items: catalogItems,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/getDetail') {
        const request = input as BuiltinRpcContractMap['plugins/getDetail']['input']
        const matchedPlugin = catalogItems.find(
          (plugin) => plugin.packageName === request.pluginOrEntryId,
        )
        if (!matchedPlugin) throw new Error(`Plugin not found: ${request.pluginOrEntryId}`)
        return {
          rev: 1,
          packageName: matchedPlugin.packageName,
          version: matchedPlugin.version,
          description: matchedPlugin.description,
          isInstalled: matchedPlugin.isInstalled,
          isOfficial: matchedPlugin.isOfficial,
          isProtected: matchedPlugin.isProtected,
          manifest: matchedPlugin.manifest,
          entries: matchedPlugin.entries,
          selectedEntryId: matchedPlugin.entries[0]?.id,
          projectedSchema: null,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {
        items: [],
        nextCursor: null,
      } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    callRaw: (async () => ({ servers: [] })) as ControlPlaneRpcClient['callRaw'],
    ...createStubAuthHandlers(rpcManifest),
  }
}

function createDirtyDraftRpcStub(state: {
  alphaTimeout: number
  rev: number
}): ControlPlaneRpcClient {
  const schema: ControlPlaneProjectedConfigSchema = {
    jsonSchema: {
      type: 'object',
      properties: {
        timeoutMs: { type: 'integer', title: '超时时间', default: INITIAL_TIMEOUT_MS },
      },
    },
    secretPaths: [],
    reloadTiers: { timeoutMs: 'L0' },
    uiGroups: [],
    uiActions: [],
    uiPresets: [],
  }
  const demoManifest = buildManifest({
    name: PLUGIN_DEMO,
    displayName: '示例插件',
    category: 'tools',
  })

  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (rpcKey === 'plugins/getDetail') {
        return {
          rev: state.rev,
          packageName: PLUGIN_DEMO,
          version: '1.0.0',
          description: demoManifest.description,
          isInstalled: true,
          isOfficial: true,
          isProtected: false,
          manifest: demoManifest,
          entries: [
            {
              id: 'demo-alpha',
              plugin: PLUGIN_DEMO,
              enabled: true,
              required: false,
              config: { timeoutMs: state.alphaTimeout },
              status: 'active',
              epoch: 1,
              reloadCount: 0,
              updatedAt: FIXED_TIMESTAMP_MS,
            },
            {
              id: 'demo-beta',
              plugin: PLUGIN_DEMO,
              enabled: true,
              required: false,
              config: { timeoutMs: ENTRY_BETA_TIMEOUT_MS },
              status: 'active',
              epoch: 1,
              reloadCount: 0,
              updatedAt: FIXED_TIMESTAMP_MS,
            },
          ],
          selectedEntryId: 'demo-alpha',
          projectedSchema: schema,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/updateEntry') {
        const request = input as BuiltinRpcContractMap['plugins/updateEntry']['input']
        state.alphaTimeout = (request.patch.config as { timeoutMs: number }).timeoutMs
        state.rev += 1
        return {
          rev: state.rev,
          snapshotHash: `hash-${state.rev}`,
          level: 'L0',
          restartRequired: false,
          changedPointers: ['/entries/0/config/timeoutMs'],
          affectedEntryIds: [request.entryId],
          redactedPatch: [],
          reconciledAt: FIXED_TIMESTAMP_MS,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {
        items: [],
        nextCursor: null,
      } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
    ...createStubAuthHandlers({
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

function ConfirmDialogHarness(props: { readonly onConfirm: () => void }) {
  const [isOpen, setIsOpen] = useState(true)
  return (
    <ConfirmDialog
      isOpen={isOpen}
      title="确认删除条目？"
      description="删除后无法恢复"
      confirmLabel="确认删除"
      cancelLabel="先不了"
      onCancel={() => setIsOpen(false)}
      onConfirm={props.onConfirm}
    />
  )
}

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  localStorage.clear()
  useStudioStore.setState({
    activePage: StudioPage.CHAT,
    isSidebarCollapsed: true,
    pluginsHubTab: 'all',
    selectedPluginId: null,
    activeCustomNavPageId: null,
    hasUnsavedDraft: false,
    unsavedDraftLabel: null,
    isInspectorOpen: false,
    inspectorRecord: null,
    toasts: [],
  })
  vi.restoreAllMocks()
})

describe('PluginWorkbench & Studio navigation', () => {
  it('resolves default tabs cleanly via shared module', () => {
    expect(resolveDefaultTabId(PLUGIN_PACKAGE_RUNTIME)).toBe(TAB_CONFIG)
    expect(resolveDefaultTabId(PLUGIN_PACKAGE_MCP)).toBe(TAB_INSPECTOR)
    expect(resolveDefaultTabId(PLUGIN_OTHER)).toBe(TAB_CONFIG)
  })

  it('returns to 基础配置 when clicking parent plugin row after visiting filters sub-page', async () => {
    const rpcClient = createRuntimeNavigationRpcStub()
    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

    fireEvent.click(await screen.findByTestId('sidebar-toggle-btn'))
    const runtimeParentButton = await screen.findByTestId(
      `sidebar-plugin-${PLUGIN_PACKAGE_RUNTIME}`,
    )

    fireEvent.click(runtimeParentButton)
    const tabList = await screen.findByTestId('plugin-workbench-tabs')
    expect(screen.queryByRole('button', { name: '返回插件中心' })).toBeNull()
    expect(
      within(tabList).getByRole('tab', { name: '基础配置' }).getAttribute('aria-selected'),
    ).toBe('true')
    expect(runtimeParentButton.getAttribute('aria-current')).toBe('page')

    const sidebarFiltersButton = screen.getByRole('button', { name: '过滤器规则' })
    fireEvent.click(sidebarFiltersButton)

    await waitFor(() => {
      expect(window.location.search).toContain('tab=filters')
      expect(
        within(tabList).getByRole('tab', { name: '过滤器规则' }).getAttribute('aria-selected'),
      ).toBe('true')
      expect(sidebarFiltersButton.getAttribute('aria-current')).toBe('page')
      expect(runtimeParentButton.getAttribute('aria-current')).toBeNull()
    })

    fireEvent.click(runtimeParentButton)
    await waitFor(() => {
      expect(window.location.search).toBe('')
      expect(
        within(tabList).getByRole('tab', { name: '基础配置' }).getAttribute('aria-selected'),
      ).toBe('true')
      expect(runtimeParentButton.getAttribute('aria-current')).toBe('page')
      expect(sidebarFiltersButton.getAttribute('aria-current')).toBeNull()
    })

    const mcpParentButton = screen.getByTestId(`sidebar-plugin-${PLUGIN_PACKAGE_MCP}`)
    fireEvent.click(mcpParentButton)
    await waitFor(() => {
      expect(mcpParentButton.getAttribute('aria-current')).toBe('page')
    })
    const mcpConfigShortcut = screen.getByTestId(`sidebar-sub-${PLUGIN_PACKAGE_MCP}-${TAB_CONFIG}`)
    fireEvent.click(mcpConfigShortcut)
    await waitFor(() => {
      expect(window.location.search).toContain('tab=config')
      expect(mcpConfigShortcut.getAttribute('aria-current')).toBe('page')
      expect(mcpParentButton.getAttribute('aria-current')).toBeNull()
    })
  })

  it('renders unified scope sub-items for MCP and memory plugins and updates topbar title', async () => {
    const rpcClient = createRuntimeNavigationRpcStub()
    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

    fireEvent.click(await screen.findByTestId('sidebar-toggle-btn'))
    const mcpParentButton = await screen.findByTestId(`sidebar-plugin-${PLUGIN_PACKAGE_MCP}`)
    const mcpScopeButton = screen.getByTestId(`sidebar-sub-${PLUGIN_PACKAGE_MCP}-${TAB_SCOPE}`)
    const memoryScopeButton = screen.getByTestId(
      `sidebar-sub-${PLUGIN_PACKAGE_MEMORY}-${TAB_SCOPE}`,
    )

    expect(mcpScopeButton.textContent).toContain(SCOPE_TAB_LABEL)
    expect(memoryScopeButton.textContent).toContain(SCOPE_TAB_LABEL)

    fireEvent.click(mcpScopeButton)
    await waitFor(() => {
      expect(window.location.search).toContain(`tab=${TAB_SCOPE}`)
      expect(mcpScopeButton.getAttribute('aria-current')).toBe('page')
      expect(mcpParentButton.getAttribute('aria-current')).toBeNull()
      expect(screen.getByRole('banner').querySelector('h1')?.textContent).toBe(
        `${MCP_DISPLAY_NAME} · ${SCOPE_TAB_LABEL}`,
      )
    })

    fireEvent.click(mcpParentButton)
    const tabList = await screen.findByTestId('plugin-workbench-tabs')
    await waitFor(() => {
      expect(window.location.search).toBe('')
      expect(mcpParentButton.getAttribute('aria-current')).toBe('page')
      expect(mcpScopeButton.getAttribute('aria-current')).toBeNull()
      expect(
        within(tabList)
          .getByRole('tab', { name: 'MCP 服务与工具检查器' })
          .getAttribute('aria-selected'),
      ).toBe('true')
    })
  })

  it('renders and closes ConfirmDialog built on StudioModal and StudioButton', async () => {
    const onConfirm = vi.fn()
    render(<ConfirmDialogHarness onConfirm={onConfirm} />)
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(screen.getByText('确认删除条目？')).toBeTruthy()
    expect(screen.getByText('删除后无法恢复')).toBeTruthy()

    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '先不了' }))
    await waitFor(() => expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull())
  })

  it('protects dirty drafts from background refetches while resetting on entry switch or save', async () => {
    const serverState = { alphaTimeout: INITIAL_TIMEOUT_MS, rev: 1 }
    const rpcClient = createDirtyDraftRpcStub(serverState)
    const queryClient = createTestQueryClient()
    const onInspect = vi.fn()
    render(
      <QueryClientProvider client={queryClient}>
        <PluginWorkbenchPage
          pluginOrEntryId={PLUGIN_DEMO}
          rpcClient={rpcClient}
          onInspect={onInspect}
        />
        <StudioToaster />
      </QueryClientProvider>,
    )

    const timeoutInput = (await screen.findByLabelText(/超时时间/)) as HTMLInputElement
    expect(timeoutInput.value).toBe(String(INITIAL_TIMEOUT_MS))

    fireEvent.click(screen.getByRole('button', { name: '运行信息' }))
    expect(onInspect).toHaveBeenCalledTimes(1)

    fireEvent.change(timeoutInput, { target: { value: String(EDITED_TIMEOUT_MS) } })
    expect(timeoutInput.value).toBe(String(EDITED_TIMEOUT_MS))

    // Background refetch updates server config for the same entry -> dirty draft must stay intact.
    serverState.alphaTimeout = SERVER_PUSHED_TIMEOUT_MS
    await act(async () => {
      await queryClient.invalidateQueries()
    })
    await waitFor(() => {
      expect((screen.getByLabelText(/超时时间/) as HTMLInputElement).value).toBe(
        String(EDITED_TIMEOUT_MS),
      )
    })

    // Invalid JSON draft blocks returning to form without discarding unparsed text.
    fireEvent.click(screen.getByRole('button', { name: '编辑源码' }))
    const jsonArea = screen.getByLabelText('插件配置 JSON 源码') as HTMLTextAreaElement
    fireEvent.change(jsonArea, { target: { value: '{ invalid json' } })
    fireEvent.click(screen.getByRole('button', { name: '返回表单' }))
    expect(screen.getByLabelText('插件配置 JSON 源码')).toBeTruthy()
    expect((screen.getByLabelText('插件配置 JSON 源码') as HTMLTextAreaElement).value).toBe(
      '{ invalid json',
    )

    fireEvent.change(jsonArea, {
      target: { value: JSON.stringify({ timeoutMs: EDITED_TIMEOUT_MS }) },
    })
    fireEvent.click(screen.getByRole('button', { name: '返回表单' }))
    fireEvent.click(screen.getByRole('button', { name: '保存并应用' }))
    await waitFor(() => expect(serverState.alphaTimeout).toBe(EDITED_TIMEOUT_MS))

    fireEvent.click(screen.getByRole('button', { name: 'demo-beta' }))
    await waitFor(() => {
      expect((screen.getByLabelText(/超时时间/) as HTMLInputElement).value).toBe(
        String(ENTRY_BETA_TIMEOUT_MS),
      )
    })
  })

  it('groups CommandPalette items under section overline headers without duplicating section per row', () => {
    const onSelectChat = vi.fn()
    render(
      <CommandPalette
        isOpen
        onOpenChange={() => undefined}
        actions={[
          { id: 'a1', label: '对话空间', section: '导航', onSelect: onSelectChat },
          { id: 'a2', label: '插件中心', section: '导航', onSelect: () => undefined },
          { id: 'a3', label: '切换主题', section: '界面', onSelect: () => undefined },
        ]}
      />,
    )

    expect(screen.getAllByText('导航')).toHaveLength(1)
    expect(screen.getAllByText('界面')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '对话空间' }))
    expect(onSelectChat).toHaveBeenCalledTimes(1)
  })
})
