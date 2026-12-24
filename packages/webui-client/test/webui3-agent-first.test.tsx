// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneChannelRule,
  ControlPlaneInstalledPluginSummary,
  ControlPlanePluginEntryView,
  ControlPlanePluginManifest,
  FilterAst,
  McpAppManifestEntry,
  RpcManifest,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { McpInspectorPanel } from '../src/components/McpInspectorPanel.tsx'
import { PluginScopeFilterPanel } from '../src/components/PluginScopeFilterPanel.tsx'
import { StudioPage } from '../src/components/StudioShell.tsx'
import { resolveShellTitle } from '../src/components/shell/navigation.ts'
import {
  coerceEntryFilterAst,
  compilePresetToFilter,
  decompileFilterToPreset,
  KNOWN_SCOPE_PLATFORMS,
  PluginScopePresetMode,
  summarizePluginScope,
} from '../src/lib/filter-preset-codec.ts'
import {
  canPluginHaveScopeTab,
  PLUGIN_PACKAGE_LLM,
  PLUGIN_PACKAGE_MCP,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  SCOPE_TAB_LABEL,
} from '../src/lib/plugin-workbench-tabs.ts'
import {
  formatStudioRouteHref,
  isPluginIdMatchingPackage,
  navigateStudioRoute,
  parseStudioLocation,
  StudioRouteKind,
  useStudioRoute,
} from '../src/lib/router.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
import { AgentWorkspacePage } from '../src/pages/AgentWorkspacePage.tsx'
import { SplashOnboardingPage } from '../src/pages/SplashOnboardingPage.tsx'

const PLUGIN_WEBUI = '@elysia-ai/plugin-webui'
const PLUGIN_LIVE_STUDIO = '@elysia-ai/plugin-live-studio'

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'
const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'
const OLLAMA_MODELS_ENDPOINT = `${OLLAMA_BASE_URL}/v1/models`
const MOCK_MCP_WEATHER_URL = 'https://mcp.example.com/weather'

const FIXED_TIMESTAMP_MS = 1_760_000_000_000
const MCP_TOKEN_TTL_MS = 60_000
const HTTP_SERVICE_UNAVAILABLE = 503
const INITIAL_SCOPE_REV = 7
const UPDATED_SCOPE_REV = 8
const EXAMPLE_OVERRIDE_COUNT = 3
const EXISTING_SESSION_KEY = 'webui:existing'
const HISTORY_BUTTON_LABEL = '会话历史'
const NEW_CHAT_BUTTON_LABEL = '新对话'
const DEMO_GUILD_SCOPE_ID = 'onebot:777'
const LIVE_STUDIO_SCOPE_DRAFT_ID = 'plugin-scope:live-studio'

const TEST_OWNER_PRINCIPAL = {
  id: 'u-owner',
  username: 'owner',
  role: 'owner',
  authMode: 'cookie',
} as const

const LIVE_STUDIO_WORKSPACE_TABS = [
  { appId: 'director', title: '直播导播台' },
  { appId: 'jukebox', title: '点歌台' },
  { appId: 'danmaku', title: '弹幕监控' },
  { appId: 'gifts', title: '礼物统计' },
  { appId: 'tts', title: '语音播报' },
] as const

const MOCK_MCP_SERVERS = [
  {
    id: 'fs-tools',
    isEnabled: true,
    transport: 'stdio',
    targetSummary: 'npx @modelcontextprotocol/server-filesystem',
    isolation: 'workspace',
    hasDeferredTools: false,
    state: 'ready',
    generation: 2,
    hasPendingSwap: false,
    reconnectAttempts: 0,
    toolCount: 1,
    tools: [
      {
        name: 'search_files',
        qualifiedName: 'mcp.fs-tools.search_files',
        description: '在工作区内检索匹配文件',
        riskLevel: 'medium',
        isReadOnly: true,
        isDestructive: false,
        needsApproval: false,
        isDeferred: false,
        parameters: [
          {
            name: 'mode',
            type: 'string',
            required: true,
            enumValues: ['glob', 'regex'],
            description: '匹配模式',
          },
          {
            name: 'limit',
            type: 'integer',
            required: false,
            description: '最大返回条数',
          },
        ],
        inputSchema: { type: 'object' },
      },
    ],
  },
  {
    id: 'weather-http',
    isEnabled: false,
    transport: 'streamable_http',
    targetSummary: MOCK_MCP_WEATHER_URL,
    isolation: 'per_session',
    hasDeferredTools: true,
    state: 'stopped',
    generation: 1,
    hasPendingSwap: false,
    reconnectAttempts: 0,
    toolCount: 0,
    tools: [],
  },
] as const

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderWithQueryClient(element: JSX.Element): ReturnType<typeof render> {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>{element}</QueryClientProvider>,
  )
}

function buildDefaultManifest(overrides: Partial<RpcManifest> = {}): RpcManifest {
  return {
    apiVersion: 1,
    serverEpoch: 'epoch-1',
    clientBuildHash: 'hash-v3',
    principalRole: 'owner',
    methods: [],
    slots: [],
    mcpApps: [],
    capabilities: { hasMemory: false, hasMcp: true },
    ...overrides,
  }
}

function createStubRpc(options: {
  readonly manifest?: RpcManifest
  readonly call?: <TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
  ) => Promise<BuiltinRpcContractMap[TKey]['output']> | BuiltinRpcContractMap[TKey]['output']
  readonly untypedCall?: (rpcKey: string, input: unknown) => Promise<unknown> | unknown
}): ControlPlaneRpcClient {
  const manifest = options.manifest ?? buildDefaultManifest()

  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (options.call) return options.call(rpcKey, input)
      if (options.untypedCall) {
        return (await options.untypedCall(rpcKey, input)) as BuiltinRpcContractMap[TKey]['output']
      }
      return { items: [], nextCursor: null } as unknown as BuiltinRpcContractMap[TKey]['output']
    },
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

function createPluginManifest(overrides: {
  readonly name: string
  readonly displayName: string
  readonly category: ControlPlanePluginManifest['category']
  readonly kind?: ControlPlanePluginManifest['kind']
  readonly isProtected?: boolean
}): ControlPlanePluginManifest {
  return {
    manifestVersion: 1,
    name: overrides.name,
    version: '1.0.0',
    kind: overrides.kind ?? 'extension',
    category: overrides.category,
    displayName: overrides.displayName,
    description: `${overrides.displayName} description`,
    bootStage: overrides.isProtected ? 'control-plane' : 'business',
    protected: Boolean(overrides.isProtected),
    reusable: false,
    ownedTables: [],
    services: { provide: [], inject: ['config'], optional: [] },
    ui: { mode: 'schema', sandbox: 'inline-esm' },
  }
}

function createConfiguredPluginSummary(overrides: {
  readonly packageName: string
  readonly entryId: string
  readonly displayName: string
  readonly category: ControlPlanePluginManifest['category']
  readonly isProtected?: boolean
}): ControlPlaneInstalledPluginSummary {
  const manifest = createPluginManifest({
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

function createSplashOnboardingRpcStub(recorder: {
  readonly discoverCalls: BuiltinRpcContractMap['llm/discoverModels']['input'][]
  readonly setupCalls: BuiltinRpcContractMap['llm/quickSetup']['input'][]
}): ControlPlaneRpcClient {
  return createStubRpc({
    call: async (rpcKey, input) => {
      if (rpcKey === 'llm/discoverModels') {
        recorder.discoverCalls.push(input as BuiltinRpcContractMap['llm/discoverModels']['input'])
        return {
          endpoint: OLLAMA_MODELS_ENDPOINT,
          items: [
            { id: 'qwen2.5:14b', displayName: 'Qwen 2.5 14B' },
            { id: 'deepseek-r1:8b', displayName: 'DeepSeek R1 8B' },
          ],
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'llm/quickSetup') {
        recorder.setupCalls.push(input as BuiltinRpcContractMap['llm/quickSetup']['input'])
        return {
          rev: 2,
          entryId: 'llm-ollama',
          packageName: PLUGIN_PACKAGE_LLM,
          sourceId: 'ollama',
          providerId: 'ollama',
          defaultModel: 'ollama/deepseek-r1:8b',
          availableModels: ['qwen2.5:14b', 'deepseek-r1:8b'],
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    },
  })
}

function createAgentWorkspaceRpcStub(
  submitted: BuiltinRpcContractMap['agent/submitMessage']['input'][],
): ControlPlaneRpcClient {
  return createStubRpc({
    call: async (rpcKey, input) => {
      if (rpcKey === 'llm/listModels') {
        return { defaultModel: '', items: [] } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/listTools' || rpcKey === 'agent/listSkills') {
        return { items: [] } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/listSessions') {
        return {
          items: [
            {
              id: 'sess-existing',
              conversationKey: EXISTING_SESSION_KEY,
              platform: 'webui',
              botId: 'control-plane',
              channelId: 'console',
              threadId: null,
              ownerUserId: 'u-1',
              modelId: 'deepseek/deepseek-chat',
              status: 'active',
              lastSeq: 2,
              createdAt: FIXED_TIMESTAMP_MS,
              updatedAt: FIXED_TIMESTAMP_MS,
            },
          ],
          nextCursor: null,
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/getThread') {
        return {
          session: { id: 'sess-existing' },
          events: [],
          nextCursor: null,
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'agent/submitMessage') {
        submitted.push(input as BuiltinRpcContractMap['agent/submitMessage']['input'])
        return {
          sessionId: 'sess-new',
          turnId: 'turn-1',
          isQueued: true,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {
        items: [],
        nextCursor: null,
      } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
  })
}

function createMcpInspectorRpcStub(options: {
  readonly rawCalls: Array<{ readonly rpcKey: string; readonly input: unknown }>
  readonly shouldRollbackReload: () => boolean
}): ControlPlaneRpcClient {
  return createStubRpc({
    untypedCall: async (rpcKey, input) => {
      options.rawCalls.push({ rpcKey, input })
      if (rpcKey === 'mcp/inspectServers') return { servers: MOCK_MCP_SERVERS }
      if (rpcKey === 'mcp/setServerEnabled') return { ok: true }
      if (rpcKey === 'mcp/reloadServer') {
        if (options.shouldRollbackReload()) {
          return {
            ok: false,
            serverId: 'fs-tools',
            attemptedGeneration: 3,
            activeGeneration: 2,
            rolledBack: true,
            issues: [
              {
                code: 'SCHEMA_INVALID',
                toolName: 'search_files',
                reason: 'Invalid enum declaration',
              },
            ],
          }
        }
        return {
          ok: true,
          serverId: 'fs-tools',
          generation: 3,
          previousGeneration: 2,
          toolCount: 1,
        }
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    },
  })
}

function createPluginScopeRpcStub(recorder: {
  readonly updateCalls: BuiltinRpcContractMap['plugins/updateEntry']['input'][]
  readonly saveRuleCalls: BuiltinRpcContractMap['filters/saveChannelRule']['input'][]
  readonly deleteRuleCalls: BuiltinRpcContractMap['filters/deleteChannelRule']['input'][]
  readonly dryRunCalls: BuiltinRpcContractMap['filters/dryRunPlugin']['input'][]
}): ControlPlaneRpcClient {
  let currentRules: ControlPlaneChannelRule[] = [
    {
      id: 'rule-1',
      scopeType: 'guild',
      scopeId: DEMO_GUILD_SCOPE_ID,
      pluginId: 'live-studio',
      enabled: true,
      filter: null,
      updatedBy: 'owner',
      updatedAt: FIXED_TIMESTAMP_MS,
    },
  ]

  return createStubRpc({
    call: async (rpcKey, input) => {
      if (rpcKey === 'plugins/updateEntry') {
        recorder.updateCalls.push(input as BuiltinRpcContractMap['plugins/updateEntry']['input'])
        return {
          rev: UPDATED_SCOPE_REV,
          snapshotHash: `hash-${UPDATED_SCOPE_REV}`,
          level: 'L1',
          restartRequired: false,
          changedPointers: ['/entries/0/filter'],
          affectedEntryIds: ['live-studio'],
          redactedPatch: [],
          reconciledAt: FIXED_TIMESTAMP_MS,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/listChannelRules') {
        return { items: currentRules } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/saveChannelRule') {
        const request = input as BuiltinRpcContractMap['filters/saveChannelRule']['input']
        recorder.saveRuleCalls.push(request)
        const saved: ControlPlaneChannelRule = {
          id: `rule-${String(currentRules.length + 1)}`,
          scopeType: request.scopeType,
          scopeId: request.scopeId,
          pluginId: request.pluginId,
          enabled: request.enabled,
          filter: request.filter ?? null,
          updatedBy: 'owner',
          updatedAt: FIXED_TIMESTAMP_MS,
        }
        currentRules = [...currentRules.filter((rule) => rule.scopeId !== request.scopeId), saved]
        return { rule: saved } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/deleteChannelRule') {
        const request = input as BuiltinRpcContractMap['filters/deleteChannelRule']['input']
        recorder.deleteRuleCalls.push(request)
        currentRules = currentRules.filter((rule) => rule.scopeId !== request.scopeId)
        return { isDeleted: true } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/dryRunPlugin') {
        const request = input as BuiltinRpcContractMap['filters/dryRunPlugin']['input']
        recorder.dryRunCalls.push(request)
        return {
          matched: false,
          reason: 'FILTER_GUILD_NOT_IN_ALLOWLIST',
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    },
  })
}

function createWebui3AppRpcStub(): ControlPlaneRpcClient {
  const catalogItems: readonly ControlPlaneInstalledPluginSummary[] = [
    createConfiguredPluginSummary({
      packageName: PLUGIN_PACKAGE_RUNTIME,
      entryId: 'runtime',
      displayName: '核心运行时与消息总线',
      category: 'system',
      isProtected: true,
    }),
    createConfiguredPluginSummary({
      packageName: PLUGIN_WEBUI,
      entryId: 'webui',
      displayName: 'WebUI 控制平面',
      category: 'system',
      isProtected: true,
    }),
    createConfiguredPluginSummary({
      packageName: PLUGIN_PACKAGE_MCP,
      entryId: 'mcp',
      displayName: 'MCP 工具网关',
      category: 'tools',
    }),
    createConfiguredPluginSummary({
      packageName: PLUGIN_LIVE_STUDIO,
      entryId: 'live-studio',
      displayName: '直播互动工坊',
      category: 'streaming',
    }),
  ]

  const liveStudioApps: readonly McpAppManifestEntry[] = LIVE_STUDIO_WORKSPACE_TABS.map((tab) => ({
    pluginId: 'live-studio',
    appId: tab.appId,
    title: tab.title,
    entryUrl: `/apps/live-studio/${tab.appId}.html`,
    allowedRpcs: [],
    assetHash: `hash-${tab.appId}`,
  }))
  const liveStudioSlots: readonly WebuiSlotRegistration[] = LIVE_STUDIO_WORKSPACE_TABS.map(
    (tab, index) => ({
      pluginId: 'live-studio',
      slotId: `slot-${tab.appId}`,
      targetSlot: 'studio.mcpApps',
      title: tab.title,
      order: index + 1,
      assetHash: `hash-${tab.appId}`,
      kind: 'mcp-app',
      mcpAppId: tab.appId,
    }),
  )

  return createStubRpc({
    manifest: buildDefaultManifest({ slots: liveStudioSlots, mcpApps: liveStudioApps }),
    call: async (rpcKey, input) => {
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
          rev: 5,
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
          rev: 5,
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
      if (rpcKey === 'mcpApps/issueSessionToken') {
        const request = input as BuiltinRpcContractMap['mcpApps/issueSessionToken']['input']
        return {
          appSessionToken: `tok-${request.appId}`,
          pluginId: request.pluginId,
          appId: request.appId,
          allowedRpcs: [],
          issuedAt: FIXED_TIMESTAMP_MS,
          expiresAt: FIXED_TIMESTAMP_MS + MCP_TOKEN_TTL_MS,
          isOneTime: true,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      return {
        items: [],
        nextCursor: null,
      } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
    },
  })
}

function RouteProbe(): JSX.Element {
  const { route, navigate } = useStudioRoute()
  return (
    <div>
      <div data-testid="route-probe-json">{JSON.stringify(route)}</div>
      <button
        type="button"
        onClick={() =>
          navigate({
            kind: StudioRouteKind.PLUGIN_DETAIL,
            packageName: PLUGIN_WEBUI,
            entryId: 'webui',
            tab: 'config',
          })
        }
      >
        go-webui
      </button>
    </div>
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
    liveAgentEventsBySession: {},
    streamingDraftsBySession: {},
    pendingApprovals: [],
  })
  vi.restoreAllMocks()
})

describe('router.ts WebUI 3.0 URL parsing, formatting, alias matching, and static location hardening', () => {
  it('parses all canonical routes, legacy aliases, invalid queries, and basePath prefixes', () => {
    expect(parseStudioLocation('/', '')).toEqual({ kind: StudioRouteKind.CHAT })
    expect(parseStudioLocation('/chat', '?session=s-42')).toEqual({
      kind: StudioRouteKind.CHAT,
      sessionId: 's-42',
    })
    expect(parseStudioLocation('/setup', '')).toEqual({ kind: StudioRouteKind.SPLASH })
    expect(parseStudioLocation('/plugins', '?tab=llm')).toEqual({
      kind: StudioRouteKind.PLUGINS,
      hubTab: 'llm',
    })
    expect(parseStudioLocation('/plugins', '?tab=invalid')).toEqual({
      kind: StudioRouteKind.PLUGINS,
    })
    expect(parseStudioLocation('/plugin/', '')).toEqual({ kind: StudioRouteKind.CHAT })
    expect(
      parseStudioLocation(`/plugin/${encodeURIComponent(PLUGIN_WEBUI)}`, '?entry=webui&tab=scope'),
    ).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_WEBUI,
      entryId: 'webui',
      tab: 'scope',
    })
    expect(parseStudioLocation('/plugin/%E0%A4%A', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: '%E0%A4%A',
    })
    expect(parseStudioLocation('/system/status', '?tab=logs')).toEqual({
      kind: StudioRouteKind.SYSTEM_STATUS,
      tab: 'logs',
    })
    expect(parseStudioLocation('/dashboard', '')).toEqual({
      kind: StudioRouteKind.SYSTEM_STATUS,
    })
    expect(parseStudioLocation('/system/logs', '')).toEqual({ kind: StudioRouteKind.SYSTEM_LOGS })
    expect(parseStudioLocation('/logs', '')).toEqual({ kind: StudioRouteKind.SYSTEM_LOGS })
    expect(parseStudioLocation('/system/config', '')).toEqual({
      kind: StudioRouteKind.SYSTEM_CONFIG,
    })
    expect(parseStudioLocation('/config', '')).toEqual({ kind: StudioRouteKind.SYSTEM_CONFIG })
    expect(parseStudioLocation('/system/sandbox', '')).toEqual({
      kind: StudioRouteKind.SYSTEM_SANDBOX,
    })
    expect(parseStudioLocation('/extensions', '')).toEqual({
      kind: StudioRouteKind.SYSTEM_SANDBOX,
    })
    expect(parseStudioLocation('/nav/my%20page', '')).toEqual({
      kind: StudioRouteKind.CUSTOM_NAV,
      navPageId: 'my page',
    })
    expect(parseStudioLocation('/nav/', '')).toEqual({ kind: StudioRouteKind.CHAT })
    expect(parseStudioLocation('/unknown-path', '')).toEqual({ kind: StudioRouteKind.CHAT })

    expect(parseStudioLocation('/filters', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: 'filters',
    })
    expect(parseStudioLocation('/permissions', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: 'permissions',
    })
    expect(parseStudioLocation('/channels', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: 'channels',
    })
    expect(parseStudioLocation('/memory', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_MEMORY,
      tab: 'memory',
    })
    expect(parseStudioLocation('/mcp', '')).toEqual({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_MCP,
      tab: 'inspector',
    })

    expect(parseStudioLocation('/studio', '', '/studio')).toEqual({ kind: StudioRouteKind.CHAT })
    expect(parseStudioLocation('/studio/plugins/', '?tab=system', '/studio/')).toEqual({
      kind: StudioRouteKind.PLUGINS,
      hubTab: 'system',
    })
  })

  it('formats hrefs cleanly with and without basePath overrides', () => {
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SPLASH }, '/studio')).toBe('/studio/setup')
    expect(formatStudioRouteHref({ kind: StudioRouteKind.CHAT, sessionId: 's1' })).toBe(
      '/?session=s1',
    )
    expect(formatStudioRouteHref({ kind: StudioRouteKind.PLUGINS, hubTab: 'all' })).toBe('/plugins')
    expect(formatStudioRouteHref({ kind: StudioRouteKind.PLUGINS, hubTab: 'llm' }, '/app')).toBe(
      '/app/plugins?tab=llm',
    )
    expect(
      formatStudioRouteHref({
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: PLUGIN_LIVE_STUDIO,
        entryId: 'live-1',
        tab: 'scope',
      }),
    ).toBe(`/plugin/${encodeURIComponent(PLUGIN_LIVE_STUDIO)}?entry=live-1&tab=scope`)
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SYSTEM_STATUS, tab: 'overview' })).toBe(
      '/system/status',
    )
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SYSTEM_STATUS, tab: 'logs' })).toBe(
      '/system/status?tab=logs',
    )
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SYSTEM_LOGS })).toBe('/system/logs')
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SYSTEM_CONFIG })).toBe('/system/config')
    expect(formatStudioRouteHref({ kind: StudioRouteKind.SYSTEM_SANDBOX })).toBe('/system/sandbox')
    expect(
      formatStudioRouteHref({ kind: StudioRouteKind.CUSTOM_NAV, navPageId: 'ops board' }),
    ).toBe('/nav/ops%20board')
  })

  it('matches scoped package names against unscoped and short plugin IDs', () => {
    expect(isPluginIdMatchingPackage(PLUGIN_LIVE_STUDIO, PLUGIN_LIVE_STUDIO)).toBe(true)
    expect(isPluginIdMatchingPackage('plugin-live-studio', PLUGIN_LIVE_STUDIO)).toBe(true)
    expect(isPluginIdMatchingPackage('live-studio', PLUGIN_LIVE_STUDIO)).toBe(true)
    expect(isPluginIdMatchingPackage(' LIVE-STUDIO ', PLUGIN_LIVE_STUDIO)).toBe(true)
    expect(isPluginIdMatchingPackage('', PLUGIN_LIVE_STUDIO)).toBe(false)
    expect(isPluginIdMatchingPackage('live-studio', '')).toBe(false)
    expect(isPluginIdMatchingPackage('memory', PLUGIN_LIVE_STUDIO)).toBe(false)
  })

  it('updates useStudioRoute from CustomEvent detail even when window.location is a static mock', () => {
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/', search: '', reload: vi.fn() },
    })

    try {
      render(<RouteProbe />)
      expect(screen.getByTestId('route-probe-json').textContent).toBe(
        JSON.stringify({ kind: StudioRouteKind.CHAT }),
      )

      fireEvent.click(screen.getByRole('button', { name: 'go-webui' }))
      expect(screen.getByTestId('route-probe-json').textContent).toBe(
        JSON.stringify({
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: PLUGIN_WEBUI,
          entryId: 'webui',
          tab: 'config',
        }),
      )

      act(() => {
        navigateStudioRoute({ kind: StudioRouteKind.SYSTEM_LOGS }, { shouldReplace: true })
      })
      expect(screen.getByTestId('route-probe-json').textContent).toBe(
        JSON.stringify({ kind: StudioRouteKind.SYSTEM_LOGS }),
      )
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    }
  })
})

describe('SplashOnboardingPage 2-stage flow with protocol cards and model discovery', () => {
  it('progresses from Welcome to Quick Connect, follows the chosen protocol, discovers models, and completes setup', async () => {
    const discoverCalls: BuiltinRpcContractMap['llm/discoverModels']['input'][] = []
    const setupCalls: BuiltinRpcContractMap['llm/quickSetup']['input'][] = []
    const onCompleteToChat = vi.fn()
    const onSkipToPluginsHub = vi.fn()
    const rpcClient = createSplashOnboardingRpcStub({ discoverCalls, setupCalls })

    renderWithQueryClient(
      <SplashOnboardingPage
        rpcClient={rpcClient}
        onCompleteToChat={onCompleteToChat}
        onSkipToPluginsHub={onSkipToPluginsHub}
      />,
    )

    const onboardingBanner = screen.getByTestId('llm-onboarding-banner')
    expect(onboardingBanner).toBeTruthy()
    expect(onboardingBanner.getAttribute('data-active')).toBe('false')
    expect(onboardingBanner.textContent).toContain('尚未配置大模型，请选择开始方式')
    expect(screen.getByTestId('splash-start-connect').textContent).toContain('快速配置模型')
    expect(screen.getByTestId('splash-skip-to-chat').textContent).toContain('跳过配置')
    expect(screen.queryByRole('button', { name: '打开大模型插件配置' })).toBeNull()

    fireEvent.click(screen.getByTestId('splash-start-connect'))

    const baseUrlInput = (await screen.findByTestId('quick-setup-base-url')) as HTMLInputElement
    expect(screen.getByTestId('llm-onboarding-banner').getAttribute('data-active')).toBe('true')
    expect(screen.getByTestId('splash-open-llm-plugin-btn').textContent).toContain(
      '打开大模型插件配置',
    )
    expect(baseUrlInput.value).toBe('')
    expect(screen.queryByText('常用预设')).toBeNull()
    expect(screen.queryByTestId('quick-setup-endpoint-preview')).toBeNull()

    fireEvent.change(baseUrlInput, { target: { value: DEEPSEEK_BASE_URL } })
    expect(screen.getByTestId('quick-setup-endpoint-preview').textContent).toContain(
      'POST https://api.deepseek.com/v1/chat/completions',
    )

    fireEvent.click(screen.getByTestId('quick-setup-protocol-anthropic-messages'))
    expect(
      screen.getByTestId('quick-setup-protocol-anthropic-messages').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(baseUrlInput.placeholder).toBe(ANTHROPIC_BASE_URL)
    fireEvent.change(baseUrlInput, { target: { value: ANTHROPIC_BASE_URL } })
    expect(screen.getByTestId('quick-setup-endpoint-preview').textContent).toContain(
      'POST https://api.anthropic.com/v1/messages',
    )

    fireEvent.click(screen.getByTestId('quick-setup-protocol-google-generate-content'))
    fireEvent.change(baseUrlInput, { target: { value: GEMINI_BASE_URL } })
    expect(screen.getByTestId('quick-setup-endpoint-preview').textContent).toContain(
      'POST https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    )

    fireEvent.click(screen.getByTestId('quick-setup-protocol-openai-chat-completions'))
    fireEvent.change(baseUrlInput, { target: { value: OLLAMA_BASE_URL } })

    fireEvent.click(screen.getByTestId('quick-setup-discover-btn'))
    const secondChip = await screen.findByRole('button', { name: 'deepseek-r1:8b' })
    fireEvent.click(secondChip)
    expect(discoverCalls).toEqual([
      { protocol: 'openai-chat-completions', baseUrl: OLLAMA_BASE_URL },
    ])

    fireEvent.click(screen.getByTestId('quick-setup-submit-btn'))
    await waitFor(() => expect(onCompleteToChat).toHaveBeenCalledWith('ollama/deepseek-r1:8b'))
    expect(onSkipToPluginsHub).not.toHaveBeenCalled()
    expect(setupCalls[0]).toEqual({
      protocol: 'openai-chat-completions',
      baseUrl: OLLAMA_BASE_URL,
      modelId: 'deepseek-r1:8b',
      setAsDefault: true,
      models: ['qwen2.5:14b', 'deepseek-r1:8b'],
    })
  })
})

describe('AgentWorkspacePage Agent-first ergonomics', () => {
  it('shows expand-sidebar button, inline setup CTA for 0 models, starter prompt send, and session rail toggle', async () => {
    const submitted: BuiltinRpcContractMap['agent/submitMessage']['input'][] = []
    const onToggleSidebar = vi.fn()
    const onOpenQuickSetup = vi.fn()
    const rpcClient = createAgentWorkspaceRpcStub(submitted)

    renderWithQueryClient(
      <AgentWorkspacePage
        rpcClient={rpcClient}
        isSidebarCollapsed
        onToggleSidebar={onToggleSidebar}
        onOpenQuickSetup={onOpenQuickSetup}
      />,
    )

    fireEvent.click(screen.getByTestId('agent-expand-sidebar-btn'))
    expect(onToggleSidebar).toHaveBeenCalledTimes(1)

    const setupCta = await screen.findByTestId('agent-inline-setup-cta')
    fireEvent.click(setupCta)
    expect(onOpenQuickSetup).toHaveBeenCalledTimes(1)

    expect(screen.getAllByRole('button', { name: HISTORY_BUTTON_LABEL })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: NEW_CHAT_BUTTON_LABEL })).toHaveLength(1)
    const openHistoryButton = screen.getByRole('button', { name: HISTORY_BUTTON_LABEL })
    expect(openHistoryButton.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(openHistoryButton)

    expect(screen.getAllByRole('button', { name: HISTORY_BUTTON_LABEL })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: NEW_CHAT_BUTTON_LABEL })).toHaveLength(1)
    const closeHistoryButton = screen.getByRole('button', { name: HISTORY_BUTTON_LABEL })
    expect(closeHistoryButton.getAttribute('aria-pressed')).toBe('true')
    expect(await screen.findByTitle(EXISTING_SESSION_KEY)).toBeTruthy()

    fireEvent.click(closeHistoryButton)
    const reopenedHistoryButton = screen.getByRole('button', { name: HISTORY_BUTTON_LABEL })
    expect(reopenedHistoryButton.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByTitle(EXISTING_SESSION_KEY)).toBeNull()

    fireEvent.click(reopenedHistoryButton)
    expect(
      screen.getByRole('button', { name: HISTORY_BUTTON_LABEL }).getAttribute('aria-pressed'),
    ).toBe('true')
    fireEvent.click(await screen.findByTitle(EXISTING_SESSION_KEY))
    fireEvent.click(screen.getByRole('button', { name: NEW_CHAT_BUTTON_LABEL }))

    fireEvent.click(screen.getByRole('button', { name: '查看当前运行状态与可用工具' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0]).toEqual({ text: '查看当前运行状态与可用工具' })
  })
})

describe('McpInspectorPanel server lifecycle, parameter table, rollback issues, and 503 fallback', () => {
  it('renders enabled and disabled servers, tool parameter table, toggles, and displays reload rollback issues', async () => {
    const rawCalls: Array<{ readonly rpcKey: string; readonly input: unknown }> = []
    let shouldRollbackReload = false
    const rpcClient = createMcpInspectorRpcStub({
      rawCalls,
      shouldRollbackReload: () => shouldRollbackReload,
    })

    renderWithQueryClient(<McpInspectorPanel rpcClient={rpcClient} />)

    expect(await screen.findByTestId('mcp-server-card-fs-tools')).toBeTruthy()
    expect(screen.getByTestId('mcp-server-card-weather-http')).toBeTruthy()
    expect(screen.getByText('已停用')).toBeTruthy()

    const toolCard = screen.getByTestId('mcp-tool-card-search_files')
    expect(within(toolCard).getByText('mode')).toBeTruthy()
    expect(within(toolCard).getByText('string')).toBeTruthy()
    expect(within(toolCard).getByText('glob')).toBeTruthy()
    expect(within(toolCard).getByText('regex')).toBeTruthy()
    expect(within(toolCard).getByText('必填')).toBeTruthy()
    expect(within(toolCard).getByText('可选')).toBeTruthy()
    expect(within(toolCard).getByText('匹配模式')).toBeTruthy()

    fireEvent.click(screen.getByTestId('mcp-server-toggle-weather-http'))
    await waitFor(() =>
      expect(rawCalls).toContainEqual({
        rpcKey: 'mcp/setServerEnabled',
        input: { serverId: 'weather-http', enabled: true },
      }),
    )

    const reloadButton = screen.getByRole('button', { name: '重载 MCP 服务 fs-tools' })
    fireEvent.click(reloadButton)
    await waitFor(() => {
      const toastMessages = useStudioStore.getState().toasts.map((toast) => toast.message)
      expect(toastMessages.some((message) => message.includes('已重新加载「fs-tools」'))).toBe(true)
    })

    shouldRollbackReload = true
    fireEvent.click(reloadButton)
    await waitFor(() => {
      const feedback = screen.getByTestId('mcp-inspector-feedback')
      expect(feedback.textContent).toContain('已恢复原工具列表')
      expect(feedback.textContent).toContain('SCHEMA_INVALID')
      expect(feedback.textContent).toContain('Invalid enum declaration')
    })
  })

  it('degrades gracefully when mcp runtime service returns 503 offline', async () => {
    const onSwitchToConfigTab = vi.fn()
    const rpcClient = createStubRpc({
      untypedCall: async () => {
        throw new RpcClientError({
          status: HTTP_SERVICE_UNAVAILABLE,
          code: 'KERNEL_SERVICE_UNAVAILABLE',
          message: 'mcp service offline',
          isRetryable: true,
        })
      },
    })

    renderWithQueryClient(
      <McpInspectorPanel rpcClient={rpcClient} onSwitchToConfigTab={onSwitchToConfigTab} />,
    )

    const errorBanner = await screen.findByTestId('mcp-inspector-error')
    expect(errorBanner.textContent).toContain('连接配置')
    fireEvent.click(screen.getByRole('button', { name: '前往连接配置' }))
    expect(onSwitchToConfigTab).toHaveBeenCalledTimes(1)
  })
})

describe('filter-preset-codec.ts & PluginScopeFilterPanel 3-layer scope editor', () => {
  it('round-trips cross-platform scope modes and backwards-compatible legacy ASTs losslessly', () => {
    const roundTripCases: readonly {
      readonly ast: FilterAst | null
      readonly expectedMode: PluginScopePresetMode
      readonly expectedSummary: string
    }[] = [
      { ast: null, expectedMode: PluginScopePresetMode.ALL, expectedSummary: '全平台与场景' },
      {
        ast: { op: 'eq', field: 'isDirect', value: false },
        expectedMode: PluginScopePresetMode.MULTI_SPACE,
        expectedSummary: '仅多人空间',
      },
      {
        ast: { op: 'eq', field: 'isDirect', value: true },
        expectedMode: PluginScopePresetMode.DIRECT_ONLY,
        expectedSummary: '仅私聊会话',
      },
      {
        ast: { op: 'in', field: 'platform', values: ['discord', 'telegram'] },
        expectedMode: PluginScopePresetMode.PLATFORM_ONLY,
        expectedSummary: '平台 discord、telegram',
      },
      {
        ast: {
          op: 'and',
          children: [
            { op: 'in', field: 'platform', values: ['onebot', 'discord'] },
            { op: 'in', field: 'guildId', values: ['10086', '20000'] },
          ],
        },
        expectedMode: PluginScopePresetMode.SPACE_ALLOWLIST,
        expectedSummary: '仅限 2 个空间 / 群组 · 平台 onebot、discord',
      },
      {
        ast: {
          op: 'and',
          children: [
            { op: 'in', field: 'platform', values: ['bililive'] },
            { op: 'in', field: 'scene', values: ['live'] },
            { op: 'in', field: 'channelId', values: ['21452505'] },
          ],
        },
        expectedMode: PluginScopePresetMode.SPACE_ALLOWLIST,
        expectedSummary: '仅限 1 个频道 / 房间 · 平台 bililive · 场景 直播间',
      },
      {
        ast: {
          op: 'and',
          children: [
            { op: 'eq', field: 'isDirect', value: false },
            { op: 'nin', field: 'guildId', values: ['999'] },
          ],
        },
        expectedMode: PluginScopePresetMode.SPACE_BLOCKLIST,
        expectedSummary: '已排除 1 个空间 / 群组',
      },
      {
        ast: {
          op: 'or',
          children: [
            { op: 'eq', field: 'platform', value: 'lark' },
            { op: 'in', field: 'guildId', values: [12345] },
          ],
        },
        expectedMode: PluginScopePresetMode.CUSTOM,
        expectedSummary: '自定义组合规则',
      },
    ]

    for (const testCase of roundTripCases) {
      const decoded = decompileFilterToPreset(testCase.ast)
      expect(decoded.mode).toBe(testCase.expectedMode)
      expect(compilePresetToFilter(decoded)).toEqual(testCase.ast)
      expect(summarizePluginScope(testCase.ast)).toBe(testCase.expectedSummary)
    }

    // Legacy guildId null-check ASTs still decompile cleanly and compile to cross-platform isDirect.
    const legacyGroup = decompileFilterToPreset({ op: 'not_null', field: 'guildId' })
    expect(legacyGroup.mode).toBe(PluginScopePresetMode.MULTI_SPACE)
    expect(compilePresetToFilter(legacyGroup)).toEqual({
      op: 'eq',
      field: 'isDirect',
      value: false,
    })

    const legacyDirect = decompileFilterToPreset({ op: 'is_null', field: 'guildId' })
    expect(legacyDirect.mode).toBe(PluginScopePresetMode.DIRECT_ONLY)
    expect(compilePresetToFilter(legacyDirect)).toEqual({
      op: 'eq',
      field: 'isDirect',
      value: true,
    })

    expect(
      summarizePluginScope({ op: 'eq', field: 'isDirect', value: false }, EXAMPLE_OVERRIDE_COUNT),
    ).toBe(`仅多人空间 · ${EXAMPLE_OVERRIDE_COUNT} 条作用域特例`)
    expect(KNOWN_SCOPE_PLATFORMS).toContain('qq')
    expect(KNOWN_SCOPE_PLATFORMS).toContain('webui')
    expect(
      canPluginHaveScopeTab({
        packageName: '@elysia-ai/plugin-bot-agent',
        category: 'agent',
        hasConfiguredEntry: true,
      }),
    ).toBe(true)
    expect(coerceEntryFilterAst('raw-legacy-expr')).toBeNull()
    expect(coerceEntryFilterAst({ op: 'is_null', field: 'guildId' })).toEqual({
      op: 'is_null',
      field: 'guildId',
    })
  })

  it('supports 2-state direct RuleBuilder authoring, A->B->A semantic dirty reset, legacy rules notice, Venn diagram, and dry-run', async () => {
    const updateCalls: BuiltinRpcContractMap['plugins/updateEntry']['input'][] = []
    const saveRuleCalls: BuiltinRpcContractMap['filters/saveChannelRule']['input'][] = []
    const deleteRuleCalls: BuiltinRpcContractMap['filters/deleteChannelRule']['input'][] = []
    const dryRunCalls: BuiltinRpcContractMap['filters/dryRunPlugin']['input'][] = []

    const entry: ControlPlanePluginEntryView = {
      id: 'live-studio',
      plugin: PLUGIN_LIVE_STUDIO,
      enabled: true,
      required: false,
      config: {},
      status: 'active',
      epoch: 1,
      reloadCount: 0,
      updatedAt: FIXED_TIMESTAMP_MS,
    }

    const rpcClient = createPluginScopeRpcStub({
      updateCalls,
      saveRuleCalls,
      deleteRuleCalls,
      dryRunCalls,
    })

    const firstRender = renderWithQueryClient(
      <PluginScopeFilterPanel
        entry={entry}
        expectedRev={INITIAL_SCOPE_REV}
        rpcClient={rpcClient}
      />,
    )

    // Initial unrestricted state displays summary, Venn diagram, and legacy DB rules banner.
    expect(
      screen.getByTestId('plugin-scope-policy-mode-unrestricted').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(screen.getByTestId('rule-summary')).toBeTruthy()
    expect(screen.getByTestId('filter-scope-venn')).toBeTruthy()
    expect(await screen.findByTestId('plugin-scope-legacy-rules-notice')).toBeTruthy()

    // A -> B -> A semantic dirty reset on policy mode toggle.
    fireEvent.click(screen.getByTestId('plugin-scope-policy-mode-conditional'))
    await waitFor(() =>
      expect(Boolean(useStudioStore.getState().unsavedDrafts[LIVE_STUDIO_SCOPE_DRAFT_ID])).toBe(
        true,
      ),
    )
    fireEvent.click(screen.getByTestId('plugin-scope-policy-mode-unrestricted'))
    await waitFor(() =>
      expect(useStudioStore.getState().unsavedDrafts[LIVE_STUDIO_SCOPE_DRAFT_ID]).toBeUndefined(),
    )

    // Switch back to conditional mode and author `platform in ['onebot'] AND guildId in ['10086', '20001']`.
    fireEvent.click(screen.getByTestId('plugin-scope-policy-mode-conditional'))
    const fieldSelects = screen.getAllByLabelText('条件字段')
    fireEvent.change(fieldSelects[0] as HTMLSelectElement, { target: { value: 'platform' } })
    fireEvent.change(screen.getAllByLabelText('操作符')[0] as HTMLSelectElement, {
      target: { value: 'in' },
    })
    const platformInput = screen.getAllByLabelText('批量粘贴或输入集合项')[0] as HTMLInputElement
    fireEvent.change(platformInput, { target: { value: 'onebot' } })
    fireEvent.keyDown(platformInput, { key: 'Enter', code: 'Enter' })

    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))
    fireEvent.change(screen.getAllByLabelText('条件字段')[1] as HTMLSelectElement, {
      target: { value: 'guildId' },
    })
    fireEvent.change(screen.getAllByLabelText('操作符')[1] as HTMLSelectElement, {
      target: { value: 'in' },
    })
    const guildInput = screen.getAllByLabelText('批量粘贴或输入集合项')[1] as HTMLInputElement
    fireEvent.paste(guildInput, {
      clipboardData: { getData: () => '10086, 20001\n10086' },
    })

    // Save conditional filter AST.
    fireEvent.click(screen.getByTestId('plugin-scope-save-btn'))
    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]).toMatchObject({
      expectedRev: INITIAL_SCOPE_REV,
      entryId: 'live-studio',
      patch: {
        filter: {
          op: 'and',
          children: [
            { op: 'in', field: 'platform', values: ['onebot'] },
            { op: 'in', field: 'guildId', values: ['10086', '20001'] },
          ],
        },
      },
    })

    // Execute dry-run hit test while conditional AST is active.
    fireEvent.click(screen.getByRole('button', { name: '运行测试' }))
    const verdict = await screen.findByTestId('plugin-scope-dry-run-verdict')
    expect(verdict.textContent).toContain('拦截')
    expect(verdict.textContent).toContain('FILTER_GUILD_NOT_IN_ALLOWLIST')
    expect(dryRunCalls).toHaveLength(1)

    // Switch back to unrestricted and save `filter: null`.
    fireEvent.click(screen.getByTestId('plugin-scope-policy-mode-unrestricted'))
    fireEvent.click(screen.getByTestId('plugin-scope-save-btn'))
    await waitFor(() => expect(updateCalls).toHaveLength(2))
    expect(updateCalls[1]).toMatchObject({
      expectedRev: INITIAL_SCOPE_REV,
      entryId: 'live-studio',
      patch: { filter: null },
    })

    // Legacy notice hides when filters/listChannelRules returns zero rules for the entry.
    firstRender.unmount()
    const emptyRulesClient = createStubRpc({
      call: async (rpcKey) => {
        if (rpcKey === 'filters/listChannelRules') {
          return { items: [] } as BuiltinRpcContractMap[typeof rpcKey]['output']
        }
        throw new Error(`Unexpected RPC: ${rpcKey}`)
      },
    })
    renderWithQueryClient(
      <PluginScopeFilterPanel
        entry={entry}
        expectedRev={INITIAL_SCOPE_REV}
        rpcClient={emptyRulesClient}
      />,
    )
    await waitFor(() => expect(screen.queryByTestId('plugin-scope-legacy-rules-notice')).toBeNull())
  })
})

describe('End-to-end WebUI 3.0 navigation inside <App />', () => {
  it('resolves topbar title for app:<appId> workspace tabs via manifestMcpApps', () => {
    const liveStudioSummary = createConfiguredPluginSummary({
      packageName: PLUGIN_LIVE_STUDIO,
      entryId: 'live-studio',
      displayName: '直播间认知编排与导播台',
      category: 'streaming',
    })
    const manifestMcpApps: readonly McpAppManifestEntry[] = LIVE_STUDIO_WORKSPACE_TABS.map(
      (tab) => ({
        pluginId: 'live-studio',
        appId: tab.appId,
        title: tab.title,
        entryUrl: `/apps/live-studio/${tab.appId}.html`,
        allowedRpcs: [],
        assetHash: `hash-${tab.appId}`,
      }),
    )

    expect(
      resolveShellTitle({
        activePage: StudioPage.PLUGINS,
        activeRoute: {
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: PLUGIN_LIVE_STUDIO,
          tab: 'app:director',
        },
        configuredPlugins: [liveStudioSummary],
        manifestMcpApps,
        hasMemory: false,
      }),
    ).toBe('直播间认知编排与导播台 · 直播导播台')

    expect(
      resolveShellTitle({
        activePage: StudioPage.PLUGINS,
        activeRoute: {
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: PLUGIN_LIVE_STUDIO,
          tab: 'scope',
        },
        configuredPlugins: [liveStudioSummary],
        manifestMcpApps,
        hasMemory: false,
      }),
    ).toBe(`直播间认知编排与导播台 · ${SCOPE_TAB_LABEL}`)

    expect(
      resolveShellTitle({
        activePage: StudioPage.PLUGINS,
        activeRoute: {
          kind: StudioRouteKind.PLUGIN_DETAIL,
          packageName: PLUGIN_LIVE_STUDIO,
        },
        configuredPlugins: [liveStudioSummary],
        manifestMcpApps,
        hasMemory: false,
      }),
    ).toBe('直播间认知编排与导播台')
  })

  it('lists configured plugins by category in sidebar, routes Hub cards to dedicated URLs, and embeds all 5 live-studio tabs while hiding 扩展工作区', async () => {
    const rpcClient = createWebui3AppRpcStub()

    render(<App rpcClient={rpcClient} shouldAutoConnectWs={false} />)

    fireEvent.click(await screen.findByTestId('sidebar-toggle-btn'))
    expect(await screen.findByTestId(`sidebar-plugin-${PLUGIN_PACKAGE_RUNTIME}`)).toBeTruthy()
    expect(screen.getByTestId(`sidebar-plugin-${PLUGIN_WEBUI}`)).toBeTruthy()
    expect(screen.getByTestId(`sidebar-plugin-${PLUGIN_PACKAGE_MCP}`)).toBeTruthy()
    expect(screen.getByTestId(`sidebar-plugin-${PLUGIN_LIVE_STUDIO}`)).toBeTruthy()
    // All 5 MCP Apps belong to configured plugin-live-studio -> standalone 扩展工作区 stays hidden.
    expect(screen.queryByRole('button', { name: '扩展工作区' })).toBeNull()
    expect(screen.getByTestId(`sidebar-sub-${PLUGIN_LIVE_STUDIO}-scope`)).toBeTruthy()
    for (const tab of LIVE_STUDIO_WORKSPACE_TABS) {
      expect(screen.getByTestId(`sidebar-sub-${PLUGIN_LIVE_STUDIO}-app:${tab.appId}`)).toBeTruthy()
    }

    const quickNavButton = screen.getByTestId('topbar-quick-nav-btn')
    expect(quickNavButton.textContent).toContain('K')
    fireEvent.mouseEnter(quickNavButton)
    await waitFor(() => {
      expect(quickNavButton.textContent).toContain('快速导航')
    })
    fireEvent.mouseLeave(quickNavButton)
    await waitFor(() => {
      expect(quickNavButton.textContent).toContain('K')
    })

    fireEvent.click(screen.getByRole('button', { name: '插件中心' }))
    const hubPage = await screen.findByTestId('plugins-hub-page')
    const webuiCard = hubPage.querySelector(`[data-plugin-card="${PLUGIN_WEBUI}"]`) as HTMLElement
    expect(webuiCard).toBeTruthy()
    fireEvent.click(within(webuiCard).getByRole('button', { name: '配置' }))

    await screen.findByTestId('plugin-detail-page')
    expect(window.location.pathname).toBe(`/plugin/${encodeURIComponent(PLUGIN_WEBUI)}`)
    expect(screen.queryByTestId('plugins-hub-page')).toBeNull()

    fireEvent.click(screen.getByTestId(`sidebar-plugin-${PLUGIN_LIVE_STUDIO}`))
    const tabList = await screen.findByTestId('plugin-workbench-tabs')
    expect(
      within(tabList).getByRole('tab', { name: '插件配置' }).getAttribute('aria-selected'),
    ).toBe('true')
    for (const tab of LIVE_STUDIO_WORKSPACE_TABS) {
      expect(within(tabList).getByRole('tab', { name: tab.title })).toBeTruthy()
    }
  })
})
