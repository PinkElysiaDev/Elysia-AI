/**
 * Built-in Plugins Hub, Entry CRUD, npm Plugin Market, LLM Model Discovery, and
 * Agent Tools/Skills introspection RPC methods (`plugins/*`, `llm/*`, `agent/*`).
 *
 * Strictly zero hard dependency on `@elysia-ai/database` or upper-layer business packages
 * (Architecture Redline 3). All optional business services are soft-probed via `ctx.get(..., true)`.
 */

import {
  type ConfigPatchResult,
  type ConfigService,
  type Disposable,
  FiberStatus,
  findSystemPluginBridgeSpec,
  type InstalledPluginRecord,
  isOfficialPluginPackageName,
  isPlainRecord,
  isProtectedPluginPackage,
  PluginCategory,
  PluginUiSandbox,
  parseElysiaPluginManifest,
  projectPluginConfigSchema,
  resolveSystemPluginConfigSchema,
  StaleWriteError,
  SYSTEM_PLUGIN_BRIDGE_SPECS,
  type SystemPluginBridgeSpec,
  SystemPluginPackage,
} from '@elysia-ai/kernel'
import {
  type CompiledProtocol,
  type DiscoveryFetchEndpoint,
  type DiscoveryKeyEntry,
  type DiscoveryProtocolEntry,
  discoverSourceModels,
  type ProtocolOperationSpec,
  ProtocolTransport,
  resolveTargetUrl,
} from '@elysia-ai/maheshvara'
import {
  BUILTIN_PROTOCOL_IDS,
  mergeOperationTransportOverrides,
  normalizeProtocolIdentifier,
  normalizeUserOriginBaseUrl,
  ProtocolRegistry,
  registerInlineCustomProtocol,
} from '@elysia-ai/protocol-custom'
import { z } from 'zod'
import {
  type LlmDiscoverModelsInput,
  type LlmSetDefaultModelInput,
  type LlmSetDefaultModelOutput,
  RpcAccessLevel,
  type RpcRequestContext,
} from '../contracts/rpc.ts'
import {
  type AgentOnboardingStatusOutput,
  type ControlPlaneAgentSkillItem,
  type ControlPlaneAgentToolItem,
  type ControlPlaneConfiguredLlmProviderItem,
  type ControlPlaneDiscoveredModelItem,
  type ControlPlaneEntryRecord,
  type ControlPlaneFiberStatus,
  type ControlPlaneInstalledPluginSummary,
  type ControlPlaneLlmModelItem,
  ControlPlaneLlmProtocolId,
  type ControlPlanePluginEntryView,
  type ControlPlanePluginManifest,
  type ControlPlaneProjectedConfigSchema,
  type LlmDiscoverFetchEndpointInput,
  type LlmDiscoverKeyInput,
  type LlmDiscoverProtocolTarget,
  type LlmDiscoverWarningItem,
  type LlmMatrixDiscoveredModel,
  type LlmQuickSetupInput,
  type LlmQuickSetupOutput,
  WebuiErrorCode,
} from '../contracts/types.ts'
import { WsTopic } from '../contracts/ws.ts'
import { installPluginPackage, uninstallPluginPackage } from '../market/installer.ts'
import { fetchNpmPackageDetail, searchNpmPlugins } from '../market/npm-market.ts'
import { createWebuiError, probeOptionalService, WebuiHttpStatus } from '../webui-errors.ts'
import {
  type BuiltinRpcRegistrationDeps,
  EmptyInputSchema,
  enrichStaleWriteError,
  HotReloadLevelOutputSchema,
  MIN_NON_EMPTY_LENGTH,
  RedactedPatchItemOutputSchema,
} from './shared.ts'

const MAX_CATALOG_ENTRIES_LIMIT = 500
const MAX_MARKET_SEARCH_SIZE = 100
const DISCOVER_MODELS_TIMEOUT_MS = 10_000
const QUICK_SETUP_DISCOVER_TIMEOUT_MS = 4_000
const QUICK_SETUP_MAX_DISCOVERED_MODELS = 8
const DISCOVER_MODELS_MAX_BYTES = 2 * 1024 * 1024
const ENTRY_ID_SUFFIX_START = 2
const ENTRY_ID_SUFFIX_MAX = 1000
const MASKED_SECRET_VALUE = '***' as const
const SECRET_SOURCE_KIND = 'secret' as const
const ENV_SOURCE_KIND = 'env' as const
const PLAINTEXT_SOURCE_KIND = 'plaintext' as const
const SCHEMA_UI_MODE = 'schema' as const
const WEBUI_ACTOR_PREFIX = 'webui:'
const PLUGIN_LLM_ENTRY_ID = 'llm'
const PLUGIN_LLM_SHORTHAND = 'llm'
const LLM_SERVICE_KEY = 'llm'
const DB_SERVICE_KEY = 'db'
const AGENT_SERVICE_KEY = 'agent'
const OFFICIAL_PLUGIN_PACKAGE_PREFIX = '@elysia-ai/plugin-'
const COMMUNITY_PLUGIN_PACKAGE_PREFIX = 'elysia-ai-plugin-'
const MCP_APPS_ROUTE_PREFIX = '/apps'
const PLUGIN_UI_ROUTE_PREFIX = '/api/plugin-ui'
const CONFIGURED_SORT_RANK = 0
const UNCONFIGURED_SORT_RANK = 1
const MODEL_ID_SEPARATOR = '/'
const FALLBACK_ENTRY_ID = 'plugin'
const OFFICIAL_PLUGIN_PREFIX_PATTERN = /^@elysia-ai\/plugin-/
const SCOPED_COMMUNITY_PLUGIN_PREFIX_PATTERN = /^@[^/]+\/elysia-ai-plugin-/
const COMMUNITY_PLUGIN_PREFIX_PATTERN = /^elysia-ai-plugin-/
const EDGE_HYPHENS_PATTERN = /^-+|-+$/g
const LEADING_NON_ALNUM_PATTERN = /^[^a-z0-9]+/
const TRAILING_SOURCE_PUNCTUATION_PATTERN = /[-._]+$/
const LEGACY_LLM_SOURCE_KEYS: ReadonlySet<string> = new Set([
  'sourceId',
  'displayName',
  'enabled',
  'baseUrl',
  'protocols',
  'protocolStrategy',
  'apiKey',
  'apiKeys',
  'keyStrategy',
  'models',
  'fetchEndpoints',
  'defaultMaxOutputTokens',
  'requestTimeoutMs',
  'streamIdleTimeoutMs',
  'canAllowLoopback',
  'canAllowPrivateNetwork',
])
const UNINSTALLED_MANIFEST_VERSION = '0.0.0'
const UNINSTALLED_VERSION_LABEL = 'uninstalled'
const SECRET_REF_PATTERN = /^\$\{secret:([a-zA-Z0-9._-]+)\}$/
const ENV_REF_PATTERN = /^\$\{env:([a-zA-Z0-9._-]+)\}$/
const LEADING_RELATIVE_SLASH_PATTERN = /^\.?\//
const SAFE_ENTRY_ID_SANITIZER = /[^a-zA-Z0-9._:-]+/g
const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/
const SOURCE_ID_SLUG_SANITIZER = /[^a-z0-9._-]+/g
const HOST_PREFIX_STRIP_PATTERN = /^(?:api|www)\./
const SECRET_KEY_SANITIZER = /[^a-zA-Z0-9._-]/g
const SOURCE_ID_MAX_LENGTH = 32
const ALLOWED_DISCOVER_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1'])
const PLUGIN_LLM_PACKAGE_NAME = '@elysia-ai/plugin-llm'
const LLM_PACKAGE_PREFIX = '@elysia-ai/plugin-llm-'
const MODELS_OPERATION_KIND = 'models'
const OPENAI_ORGANIZATION_HEADER = 'OpenAI-Organization'
const OLLAMA_DEFAULT_PORT = '11434'
const OLLAMA_SOURCE_ID = 'ollama'
/** Loopback endpoints that are not Ollama get a readable id instead of the `127` host label. */
const LOCAL_SOURCE_ID = 'local'
const DEFAULT_SOURCE_SLUG = 'custom-source'
const FALLBACK_PROVIDER_ID = 'default'
const DEFAULT_TOOL_RISK_LEVEL = 'low'
const DEFAULT_QUICK_SETUP_MODEL = 'gpt-4.1'
const DEFAULT_CUSTOM_SOURCE_NAME = 'discovery'
const HTTP_STATUS_IN_MESSAGE_PATTERN = /HTTP\s+(\d{3})/i
const DECIMAL_RADIX = 10
const ENDPOINT_SUMMARY_SEPARATOR = ', '
const DEFAULT_FETCH_ENDPOINT_ID_PREFIX = 'fetch-'
const AGENT_CORE_ENTRY_ID = 'core-agent'
const FALLBACK_SYSTEM_PLUGIN_VERSION = '0.1.0'
const DEFAULT_QUICK_SETUP_MODEL_BY_PROTOCOL: Readonly<Record<string, string>> = {
  [BUILTIN_PROTOCOL_IDS.OPENAI_CHAT]: 'gpt-4.1',
  [BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES]: 'gpt-4.1',
  [BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES]: 'claude-sonnet-4-5',
  [BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI]: 'gemini-2.5-flash',
}
const DEFAULT_SOURCE_ID_BY_HOST: Readonly<Record<string, string>> = {
  'api.openai.com': 'openai',
  'api.deepseek.com': 'deepseek',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  'openrouter.ai': 'openrouter',
  'api.siliconflow.cn': 'siliconflow',
}
const DEFAULT_SOURCE_ID_BY_PROTOCOL: Readonly<Record<string, string>> = {
  [BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES]: 'anthropic',
  [BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI]: 'gemini',
}
const DEFAULT_DISPLAY_NAME_BY_SOURCE_ID: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  anthropic: 'Anthropic Messages',
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
  siliconflow: 'SiliconFlow',
  ollama: 'Ollama',
  [LOCAL_SOURCE_ID]: '本地模型服务',
}
const PROTOCOLS_REQUIRING_API_KEY: ReadonlySet<string> = new Set([
  BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
  BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI,
])

interface BuiltinSystemPluginMetadata {
  readonly kind: 'system'
  readonly category: 'system' | 'agent'
  readonly displayName: string
  readonly description: string
  readonly icon: string
  readonly bootStage: 'control-plane' | 'database' | 'business'
  readonly protected: boolean
  readonly reusable: boolean
  readonly services: {
    readonly provide: readonly string[]
  }
}

const BUILTIN_SYSTEM_PLUGIN_METADATA: Readonly<
  Record<SystemPluginPackage, BuiltinSystemPluginMetadata>
> = {
  [SystemPluginPackage.WEBUI]: {
    kind: 'system',
    category: 'system',
    displayName: 'WebUI 控制平面',
    description: '内置网页控制台、插件中心、实时日志查看、可视化配置与审批工作台',
    icon: 'layout-dashboard',
    bootStage: 'control-plane',
    protected: true,
    reusable: false,
    services: {
      provide: ['webui'],
    },
  },
  [SystemPluginPackage.DATABASE]: {
    kind: 'system',
    category: 'system',
    displayName: '数据库存储引擎',
    description: '保存会话、记忆、配置历史与插件数据（支持 SQLite 与 PostgreSQL）',
    icon: 'database',
    bootStage: 'database',
    protected: true,
    reusable: false,
    services: {
      provide: ['db'],
    },
  },
  [SystemPluginPackage.RUNTIME]: {
    kind: 'system',
    category: 'system',
    displayName: '核心运行时与消息总线',
    description: '统一管理多平台消息收发、用户身份、多语言、过滤规则、权限策略、指令与定时任务',
    icon: 'cpu',
    bootStage: 'business',
    protected: true,
    reusable: false,
    services: {
      provide: [
        'protocol',
        'identity',
        'i18n',
        'filters',
        'permissions',
        'runtime',
        'commands',
        'scheduler',
      ],
    },
  },
  [SystemPluginPackage.AGENT]: {
    kind: 'system',
    category: 'agent',
    displayName: 'Agent 推理引擎与沙箱',
    description: '负责智能体思考、调用工具、管理上下文记忆、调度子任务与安全执行',
    icon: 'bot',
    bootStage: 'business',
    protected: false,
    reusable: false,
    services: {
      provide: ['llm', 'agent'],
    },
  },
  [SystemPluginPackage.BOT_AGENT]: {
    kind: 'system',
    category: 'agent',
    displayName: 'Bot-Agent 聊天融合层',
    description: '管理群聊与私聊触发策略、上下文缓冲、消息防抖合并、流式回复与审批通知',
    icon: 'messages-square',
    bootStage: 'business',
    protected: false,
    reusable: false,
    services: {
      provide: ['fusion'],
    },
  },
}

const PluginCategorySchema = z.enum([
  PluginCategory.SYSTEM,
  PluginCategory.LLM,
  PluginCategory.AGENT,
  PluginCategory.TOOLS,
  PluginCategory.ADAPTER,
  PluginCategory.MEDIA,
  PluginCategory.STREAMING,
  PluginCategory.OTHER,
])

const ConfigPatchResultOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    level: HotReloadLevelOutputSchema,
    restartRequired: z.boolean(),
    changedPointers: z.array(z.string()),
    affectedEntryIds: z.array(z.string()),
    redactedPatch: z.array(RedactedPatchItemOutputSchema),
    reconciledAt: z.number(),
  })
  .strict()

const PluginsCatalogInputSchema = z
  .object({
    category: PluginCategorySchema.optional(),
    keyword: z.string().optional(),
    onlyConfigured: z.boolean().optional(),
  })
  .strict()
  .prefault({})

const PluginsGetDetailInputSchema = z
  .object({
    pluginOrEntryId: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PluginsCreateEntryInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    summary: z.string().optional(),
    dryRun: z.boolean().optional(),
    entry: z
      .object({
        id: z.string().min(MIN_NON_EMPTY_LENGTH),
        plugin: z.string().min(MIN_NON_EMPTY_LENGTH),
        enabled: z.boolean().optional(),
        required: z.boolean().optional(),
        group: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
        when: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
        filter: z
          .union([z.string().min(MIN_NON_EMPTY_LENGTH), z.record(z.string(), z.unknown())])
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict()

const PluginsUpdateEntryInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    entryId: z.string().min(MIN_NON_EMPTY_LENGTH),
    summary: z.string().optional(),
    dryRun: z.boolean().optional(),
    patch: z
      .object({
        enabled: z.boolean().optional(),
        required: z.boolean().optional(),
        group: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
        when: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
        filter: z
          .union([z.string().min(MIN_NON_EMPTY_LENGTH), z.record(z.string(), z.unknown())])
          .nullable()
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict()

const PluginsDeleteEntryInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    entryId: z.string().min(MIN_NON_EMPTY_LENGTH),
    summary: z.string().optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()

const PluginsCloneEntryInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    sourceEntryId: z.string().min(MIN_NON_EMPTY_LENGTH),
    newEntryId: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean().optional(),
    summary: z.string().optional(),
  })
  .strict()

const PluginsReorderEntriesInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    orderedEntryIds: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).min(MIN_NON_EMPTY_LENGTH),
    summary: z.string().optional(),
  })
  .strict()

const PluginsInspectInputSchema = z
  .object({
    plugin: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PluginsMarketSearchInputSchema = z
  .object({
    query: z.string().optional(),
    category: PluginCategorySchema.optional(),
    size: z.number().int().min(1).max(MAX_MARKET_SEARCH_SIZE).optional(),
  })
  .strict()
  .prefault({})

const PluginsMarketDetailInputSchema = z
  .object({
    packageName: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PluginsInstallInputSchema = z
  .object({
    packageSpec: z.string().min(MIN_NON_EMPTY_LENGTH),
    autoAddEntry: z.boolean().optional(),
    entryId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    enableEntry: z.boolean().optional(),
  })
  .strict()

const PluginsUninstallInputSchema = z
  .object({
    packageName: z.string().min(MIN_NON_EMPTY_LENGTH),
    removeEntries: z.boolean().optional(),
  })
  .strict()

const LlmListModelsInputSchema = z
  .object({
    providerId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const LlmDiscoverProtocolTargetSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean().optional(),
    baseUrl: z.string().optional(),
  })
  .strict()

const LlmDiscoverKeyEntrySchema = z
  .object({
    key: z.unknown(),
    enabled: z.boolean().optional(),
    protocols: z.array(z.string()).optional(),
    note: z.string().optional(),
  })
  .strict()

const LlmDiscoverFetchEndpointSchema = z
  .object({
    id: z.string().optional(),
    protocolId: z.string().optional(),
    url: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean().optional(),
    note: z.string().optional(),
  })
  .strict()

const LlmDiscoverModelsInputSchema = z
  .object({
    protocol: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    baseUrl: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    apiKey: z.string().optional(),
    organization: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    customProtocol: z.record(z.string(), z.unknown()).optional(),
    customProtocols: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    protocols: z.array(LlmDiscoverProtocolTargetSchema).optional(),
    keys: z.array(LlmDiscoverKeyEntrySchema).optional(),
    fetchEndpoints: z.array(LlmDiscoverFetchEndpointSchema).optional(),
  })
  .strict()

const LlmQuickSetupInputSchema = z
  .object({
    protocol: z.string().min(MIN_NON_EMPTY_LENGTH),
    baseUrl: z.string().min(MIN_NON_EMPTY_LENGTH),
    apiKey: z.string().optional(),
    modelId: z.string().optional(),
    models: z.array(z.string()).optional(),
    sourceId: z.string().optional(),
    providerId: z.string().optional(),
    displayName: z.string().optional(),
    wireOverrides: z.record(z.string(), z.unknown()).optional(),
    setAsDefault: z.boolean().optional(),
  })
  .strict()

const LlmSetDefaultModelInputSchema = z
  .object({
    modelId: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PassthroughRecordOutputSchema = z.record(z.string(), z.unknown())

const PluginsCatalogOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    items: z.array(z.unknown()),
  })
  .strict()

const PluginsGetDetailOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    packageName: z.string(),
    version: z.string(),
    description: z.string(),
    isInstalled: z.boolean(),
    isOfficial: z.boolean(),
    isProtected: z.boolean(),
    manifest: PassthroughRecordOutputSchema,
    iconDataUrl: z.string().optional(),
    entries: z.array(z.unknown()),
    selectedEntryId: z.string().optional(),
    projectedSchema: PassthroughRecordOutputSchema.nullable(),
    customConfigEntryUrl: z.string().optional(),
  })
  .strict()

const PluginsInspectOutputSchema = z
  .object({
    plugin: z.string(),
    projectedSchema: PassthroughRecordOutputSchema.nullable(),
  })
  .strict()

const PluginsMarketSearchOutputSchema = z
  .object({
    registry: z.string(),
    items: z.array(z.unknown()),
    total: z.number().int().min(0),
  })
  .strict()

const PluginsMarketDetailOutputSchema = z
  .object({
    registry: z.string(),
    detail: PassthroughRecordOutputSchema,
  })
  .strict()

const PluginsInstallOutputSchema = z
  .object({
    jobId: z.string(),
    packageName: z.string(),
    installedVersion: z.string().optional(),
    registry: z.string(),
    addedEntryId: z.string().optional(),
    durationMs: z.number().min(0),
  })
  .strict()

const PluginsUninstallOutputSchema = z
  .object({
    jobId: z.string(),
    packageName: z.string(),
    removedEntryIds: z.array(z.string()),
    durationMs: z.number().min(0),
  })
  .strict()

const LlmListModelsOutputSchema = z
  .object({
    defaultModel: z.string(),
    configuredDefaultModel: z.string().optional(),
    isConfiguredDefaultOnline: z.boolean().optional(),
    items: z.array(
      z
        .object({
          id: z.string(),
          providerId: z.string(),
          modelName: z.string(),
          displayName: z.string(),
          sourceDisplayName: z.string().optional(),
          protocolId: z.string().optional(),
          contextWindow: z.number().optional(),
          maxOutputTokens: z.number().optional(),
          supportsTools: z.boolean().optional(),
          supportsVision: z.boolean().optional(),
          supportsReasoning: z.boolean().optional(),
        })
        .strict(),
    ),
  })
  .strict()

const LlmDiscoverWarningOutputSchema = z
  .object({
    endpointUrl: z.string(),
    protocolId: z.string().optional(),
    status: z.number().optional(),
    error: z.string(),
  })
  .strict()

const LlmDiscoverModelsOutputSchema = z
  .object({
    endpoint: z.string(),
    items: z.array(
      z
        .object({
          id: z.string(),
          displayName: z.string(),
          ownedBy: z.string().optional(),
          created: z.number().optional(),
          protocol: z.string().optional(),
        })
        .strict(),
    ),
    ok: z.boolean().optional(),
    endpointUrl: z.string().optional(),
    models: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string().optional(),
            protocol: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    warnings: z.array(LlmDiscoverWarningOutputSchema).optional(),
  })
  .strict()

const LlmQuickSetupOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    entryId: z.string(),
    packageName: z.string(),
    sourceId: z.string(),
    providerId: z.string(),
    secretKey: z.string().optional(),
    defaultModel: z.string(),
    availableModels: z.array(z.string()),
  })
  .strict()

const LlmSetDefaultModelOutputSchema = z
  .object({
    defaultModel: z.string(),
    rev: z.number().int().min(1),
  })
  .strict()

const AgentOnboardingStatusOutputSchema = z
  .object({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    hasDb: z.boolean(),
    hasAgent: z.boolean(),
    hasLlmService: z.boolean(),
    hasConfiguredLlmProvider: z.boolean(),
    registeredModelCount: z.number().int().min(0),
    defaultModel: z.string(),
    isDefaultModelAvailable: z.boolean(),
    needsSetup: z.boolean(),
    configuredProviders: z.array(
      z
        .object({
          entryId: z.string(),
          packageName: z.string(),
          providerId: z.string(),
          displayName: z.string(),
          enabled: z.boolean(),
          status: z.string(),
          hasApiKey: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()

const AgentListToolsOutputSchema = z
  .object({
    items: z.array(
      z
        .object({
          name: z.string(),
          description: z.string(),
          riskLevel: z.string(),
          isReadOnly: z.boolean(),
          /* check-capabilities: dynamic */ requiredCapabilities: z.array(z.string()),
        })
        .strict(),
    ),
  })
  .strict()

const AgentListSkillsOutputSchema = z
  .object({
    items: z.array(
      z
        .object({
          name: z.string(),
          description: z.string(),
          sourcePath: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict()

interface MaskedEntryLike {
  readonly id: string
  readonly plugin: string
  readonly enabled: boolean
  readonly required?: boolean
  readonly group?: string
  readonly when?: string
  readonly filter?: string | Readonly<Record<string, unknown>>
  readonly config?: Readonly<Record<string, unknown>>
}

interface OptionalLlmModelCapabilitiesLike {
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly supportsTools?: boolean
  readonly supportsVision?: boolean
  readonly supportsThinking?: boolean
  readonly supportsReasoning?: boolean
}

interface OptionalLlmModelLike {
  readonly id: string
  readonly providerId?: string
  readonly displayName?: string
  readonly name?: string
  readonly sourceDisplayName?: string
  readonly protocolId?: string
  readonly capabilities?: OptionalLlmModelCapabilitiesLike
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly supportsTools?: boolean
  readonly supportsVision?: boolean
  readonly supportsThinking?: boolean
  readonly supportsReasoning?: boolean
}

interface OptionalLlmServiceLike {
  listModels(): readonly OptionalLlmModelLike[]
}

interface OptionalAgentServiceLike {
  listTools?(): readonly {
    readonly name: string
    readonly description?: string
    readonly riskLevel?: string
    readonly isReadOnly?: boolean
    readonly requiredCapabilities?: readonly string[]
  }[]
  readonly skills?: {
    listSkills?(): readonly {
      readonly name: string
      readonly description?: string
      readonly sourcePath?: string
    }[]
  }
}

function formatWebuiActor(username: string): string {
  return `${WEBUI_ACTOR_PREFIX}${username}`
}

function resolveEntryFiberStatus(
  isEnabled: boolean,
  runtime: ControlPlaneEntryRecord | undefined,
): ControlPlaneFiberStatus {
  return runtime?.status ?? (isEnabled ? FiberStatus.PENDING : FiberStatus.DISPOSED)
}

function readLiveLlmModels(deps: BuiltinRpcRegistrationDeps): {
  readonly hasLlmService: boolean
  readonly models: readonly OptionalLlmModelLike[]
} {
  const llm = probeOptionalService<OptionalLlmServiceLike>(deps.ctx, LLM_SERVICE_KEY)
  const hasLlmService = llm !== undefined
  const models = hasLlmService && typeof llm.listModels === 'function' ? llm.listModels() : []
  return { hasLlmService, models }
}

async function loadPluginRuntimeIndex(deps: BuiltinRpcRegistrationDeps): Promise<{
  readonly installedRecords: readonly InstalledPluginRecord[]
  readonly installedByName: ReadonlyMap<string, InstalledPluginRecord>
  readonly runtimeById: ReadonlyMap<string, ControlPlaneEntryRecord>
}> {
  const installedRecords = await deps.ctx.loader.scanInstalledPlugins()
  const installedByName = new Map<string, InstalledPluginRecord>(
    installedRecords.map((record) => [record.packageName, record]),
  )
  const runtimeRecords = deps.ctx.loader.listEntries({ limit: MAX_CATALOG_ENTRIES_LIMIT }).items
  const runtimeById = new Map<string, ControlPlaneEntryRecord>(
    runtimeRecords.map((record) => [record.id, record]),
  )
  return { installedRecords, installedByName, runtimeById }
}

function readMaskedEntries(deps: BuiltinRpcRegistrationDeps): {
  readonly rev: number
  readonly schemaVersion: 1 | 2
  readonly maskedData: Readonly<Record<string, unknown>>
  readonly entries: readonly MaskedEntryLike[]
} {
  const masked = deps.ctx.config.getMaskedSnapshot()
  const rawEntries = Array.isArray(masked.data.entries)
    ? (masked.data.entries as readonly MaskedEntryLike[])
    : []
  const schemaVersion = masked.data.schemaVersion === 1 ? 1 : 2
  return { rev: masked.rev, schemaVersion, maskedData: masked.data, entries: rawEntries }
}

function canonicalizeEntryPluginName(
  specifier: string,
  installedByName: ReadonlyMap<string, InstalledPluginRecord>,
): string {
  if (installedByName.has(specifier)) return specifier
  const systemSpec = findSystemPluginBridgeSpec(specifier)
  if (systemSpec !== undefined) return systemSpec.packageName
  const officialCandidate = `${OFFICIAL_PLUGIN_PACKAGE_PREFIX}${specifier}`
  if (installedByName.has(officialCandidate)) return officialCandidate
  const communityCandidate = `${COMMUNITY_PLUGIN_PACKAGE_PREFIX}${specifier}`
  if (installedByName.has(communityCandidate)) return communityCandidate
  return specifier
}

function buildEntryView(
  entry: MaskedEntryLike,
  runtimeById: ReadonlyMap<string, ControlPlaneEntryRecord>,
): ControlPlanePluginEntryView {
  const runtime = runtimeById.get(entry.id)
  return Object.freeze({
    id: entry.id,
    plugin: entry.plugin,
    enabled: entry.enabled,
    required: entry.required ?? false,
    ...(entry.group !== undefined ? { group: entry.group } : {}),
    ...(entry.when !== undefined ? { when: entry.when } : {}),
    ...(entry.filter !== undefined ? { filter: entry.filter } : {}),
    config: entry.config ?? {},
    status: resolveEntryFiberStatus(entry.enabled, runtime),
    epoch: runtime?.epoch ?? 0,
    reloadCount: runtime?.reloadCount ?? 0,
    ...(runtime?.diagnostic !== undefined ? { diagnostic: runtime.diagnostic } : {}),
    updatedAt: runtime?.updatedAt ?? 0,
  })
}

function resolveCustomConfigEntryUrl(
  packageName: string,
  manifest: ControlPlanePluginManifest,
): string | undefined {
  const ui = manifest.ui
  if (ui.mode === SCHEMA_UI_MODE || ui.entry === undefined) return undefined
  const cleanEntry = ui.entry.replace(LEADING_RELATIVE_SLASH_PATTERN, '')
  const encodedPackage = encodeURIComponent(packageName)
  const routePrefix =
    ui.sandbox === PluginUiSandbox.IFRAME_MCP ? MCP_APPS_ROUTE_PREFIX : PLUGIN_UI_ROUTE_PREFIX
  return `${routePrefix}/${encodedPackage}/${cleanEntry}`
}

async function resolveProjectedSchemaWithFallback(
  deps: BuiltinRpcRegistrationDeps,
  packageName: string,
): Promise<ControlPlaneProjectedConfigSchema | null> {
  const loaderSchema = await deps.ctx.loader.inspectPluginSchema(packageName)
  if (loaderSchema !== null) {
    return loaderSchema as unknown as ControlPlaneProjectedConfigSchema
  }
  const builtinSystemSchema = resolveSystemPluginConfigSchema(packageName)
  if (builtinSystemSchema !== undefined) {
    return projectPluginConfigSchema(
      builtinSystemSchema,
    ) as unknown as ControlPlaneProjectedConfigSchema
  }
  return null
}

function buildInstalledPluginSummary(
  record: InstalledPluginRecord,
  entries: readonly ControlPlanePluginEntryView[],
): ControlPlaneInstalledPluginSummary {
  return Object.freeze({
    packageName: record.packageName,
    version: record.version,
    description: record.manifest.description,
    isInstalled: true,
    isOfficial: isOfficialPluginPackageName(record.packageName),
    isProtected: isProtectedPluginPackage(record.packageName, record.manifest),
    manifest: record.manifest as ControlPlanePluginManifest,
    ...(record.iconDataUrl !== undefined ? { iconDataUrl: record.iconDataUrl } : {}),
    entries: Object.freeze(entries),
  })
}

function buildSyntheticUninstalledSummary(
  packageName: string,
  entries: readonly ControlPlanePluginEntryView[],
): ControlPlaneInstalledPluginSummary {
  const manifest = parseElysiaPluginManifest({
    name: packageName,
    version: UNINSTALLED_MANIFEST_VERSION,
  }) as ControlPlanePluginManifest
  return Object.freeze({
    packageName,
    version: UNINSTALLED_VERSION_LABEL,
    description: manifest.description,
    isInstalled: false,
    isOfficial: isOfficialPluginPackageName(packageName),
    isProtected: isProtectedPluginPackage(packageName, manifest),
    manifest,
    entries: Object.freeze(entries),
  })
}

function buildFallbackSystemPluginManifest(
  spec: SystemPluginBridgeSpec,
  version: string,
): ControlPlanePluginManifest {
  const meta = BUILTIN_SYSTEM_PLUGIN_METADATA[spec.packageName]
  return parseElysiaPluginManifest({
    name: spec.packageName,
    version,
    description: meta.description,
    elysia: {
      manifestVersion: 1,
      ...meta,
      minEngineVersion: `>=${FALLBACK_SYSTEM_PLUGIN_VERSION}`,
    },
  }) as ControlPlanePluginManifest
}

function buildSyntheticSystemPluginSummary(
  spec: SystemPluginBridgeSpec,
  entries: readonly ControlPlanePluginEntryView[],
): ControlPlaneInstalledPluginSummary {
  const manifest = buildFallbackSystemPluginManifest(spec, FALLBACK_SYSTEM_PLUGIN_VERSION)
  return Object.freeze({
    packageName: spec.packageName,
    version: FALLBACK_SYSTEM_PLUGIN_VERSION,
    description: manifest.description,
    isInstalled: true,
    isOfficial: true,
    isProtected: isProtectedPluginPackage(spec.packageName, manifest),
    manifest,
    entries: Object.freeze(entries),
  })
}

function buildVirtualV1SystemEntryView(
  spec: SystemPluginBridgeSpec,
  maskedData: Readonly<Record<string, unknown>>,
  runtimeById: ReadonlyMap<string, ControlPlaneEntryRecord>,
): ControlPlanePluginEntryView {
  const runtime = runtimeById.get(spec.defaultEntryId)
  const rawBlock = maskedData[spec.legacyRootKey]
  return Object.freeze({
    id: spec.defaultEntryId,
    plugin: spec.packageName,
    enabled: true,
    required: spec.isRequiredByDefault,
    config: isPlainRecord(rawBlock) ? rawBlock : {},
    status: runtime?.status ?? FiberStatus.ACTIVE,
    epoch: runtime?.epoch ?? 0,
    reloadCount: runtime?.reloadCount ?? 0,
    ...(runtime?.diagnostic !== undefined ? { diagnostic: runtime.diagnostic } : {}),
    updatedAt: runtime?.updatedAt ?? 0,
  })
}

async function buildPluginCatalogItems(deps: BuiltinRpcRegistrationDeps): Promise<{
  readonly rev: number
  readonly schemaVersion: 1 | 2
  readonly items: readonly ControlPlaneInstalledPluginSummary[]
}> {
  const { rev, schemaVersion, maskedData, entries } = readMaskedEntries(deps)
  const { installedRecords, installedByName, runtimeById } = await loadPluginRuntimeIndex(deps)

  const entriesByPackage = new Map<string, ControlPlanePluginEntryView[]>()
  for (const entry of entries) {
    const canonicalName = canonicalizeEntryPluginName(entry.plugin, installedByName)
    const bucket = entriesByPackage.get(canonicalName) ?? []
    bucket.push(buildEntryView(entry, runtimeById))
    entriesByPackage.set(canonicalName, bucket)
  }

  // Synthesize virtual entry views for built-in system plugins in schemaVersion: 1 so all 5
  // appear uniformly alongside explicit v2 entries in sidebar and detail views.
  if (schemaVersion === 1) {
    for (const spec of SYSTEM_PLUGIN_BRIDGE_SPECS) {
      const existing = entriesByPackage.get(spec.packageName)
      if (existing !== undefined && existing.length > 0) continue
      entriesByPackage.set(spec.packageName, [
        buildVirtualV1SystemEntryView(spec, maskedData, runtimeById),
      ])
    }
  }

  const summaries: ControlPlaneInstalledPluginSummary[] = []
  const emittedPackages = new Set<string>()

  for (const record of installedRecords) {
    emittedPackages.add(record.packageName)
    summaries.push(
      buildInstalledPluginSummary(record, entriesByPackage.get(record.packageName) ?? []),
    )
  }

  // Always include all 5 built-in system plugins even when omitted from node_modules scanning.
  for (const spec of SYSTEM_PLUGIN_BRIDGE_SPECS) {
    if (emittedPackages.has(spec.packageName)) continue
    emittedPackages.add(spec.packageName)
    summaries.push(
      buildSyntheticSystemPluginSummary(spec, entriesByPackage.get(spec.packageName) ?? []),
    )
  }

  for (const [packageName, orphanEntries] of entriesByPackage.entries()) {
    if (emittedPackages.has(packageName)) continue
    summaries.push(buildSyntheticUninstalledSummary(packageName, orphanEntries))
  }

  summaries.sort((left, right) => {
    const leftSortRank = left.entries.length > 0 ? CONFIGURED_SORT_RANK : UNCONFIGURED_SORT_RANK
    const rightSortRank = right.entries.length > 0 ? CONFIGURED_SORT_RANK : UNCONFIGURED_SORT_RANK
    if (left.isProtected !== right.isProtected) return left.isProtected ? -1 : 1
    if (leftSortRank !== rightSortRank) return leftSortRank - rightSortRank
    if (left.isOfficial !== right.isOfficial) return left.isOfficial ? -1 : 1
    return left.manifest.displayName.localeCompare(right.manifest.displayName)
  })

  return { rev, schemaVersion, items: Object.freeze(summaries) }
}

async function findCatalogPluginItem(
  deps: BuiltinRpcRegistrationDeps,
  summaries: readonly ControlPlaneInstalledPluginSummary[],
  pluginOrEntryId: string,
): Promise<{
  readonly summary: ControlPlaneInstalledPluginSummary
  readonly selectedEntryId?: string
} | null> {
  const directMatch = summaries.find((summary) => summary.packageName === pluginOrEntryId)
  if (directMatch !== undefined) return { summary: directMatch }

  for (const summary of summaries) {
    const entry = summary.entries.find((candidate) => candidate.id === pluginOrEntryId)
    if (entry !== undefined) return { summary, selectedEntryId: entry.id }
  }

  const installed = await deps.ctx.loader.getInstalledPlugin(pluginOrEntryId)
  if (installed === null) return null
  const installedMatch = summaries.find((summary) => summary.packageName === installed.packageName)
  return installedMatch !== undefined ? { summary: installedMatch } : null
}

function isMaskedSecretDescriptor(value: unknown): value is {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: string
} {
  return (
    isPlainRecord(value) &&
    value.masked === true &&
    value.value === MASKED_SECRET_VALUE &&
    (value.source === SECRET_SOURCE_KIND ||
      value.source === ENV_SOURCE_KIND ||
      value.source === PLAINTEXT_SOURCE_KIND)
  )
}

function readExistingEntryConfig(
  deps: BuiltinRpcRegistrationDeps,
  entryId: string,
): Readonly<Record<string, unknown>> {
  const entries = deps.ctx.config.getSnapshot().data.entries
  const matched = entries.find((entry) => entry.id === entryId)
  return matched && isPlainRecord(matched.config) ? matched.config : {}
}

function restoreMaskedNode(incoming: unknown, existingRaw: unknown): unknown {
  if (isMaskedSecretDescriptor(incoming)) {
    if (incoming.source === SECRET_SOURCE_KIND && typeof incoming.ref === 'string') {
      return `\${secret:${incoming.ref}}`
    }
    if (incoming.source === ENV_SOURCE_KIND && typeof incoming.ref === 'string') {
      return `\${env:${incoming.ref}}`
    }
    if (typeof existingRaw === 'string') {
      return existingRaw
    }
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: '不能直接保存未绑定的掩码占位符，请重新录入密钥或绑定密钥库引用',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  if (incoming === MASKED_SECRET_VALUE && typeof existingRaw === 'string') {
    return existingRaw
  }
  if (Array.isArray(incoming)) {
    const existingArray = Array.isArray(existingRaw) ? existingRaw : []
    return incoming.map((element, index) => restoreMaskedNode(element, existingArray[index]))
  }
  if (isPlainRecord(incoming)) {
    const existingRecord = isPlainRecord(existingRaw) ? existingRaw : {}
    const restored: Record<string, unknown> = {}
    for (const [key, entryValue] of Object.entries(incoming)) {
      restored[key] = restoreMaskedNode(entryValue, existingRecord[key])
    }
    return restored
  }
  return incoming
}

function requireConfigCrudMethod<
  TKey extends 'createEntry' | 'updateEntry' | 'deleteEntry' | 'cloneEntry' | 'reorderEntries',
>(deps: BuiltinRpcRegistrationDeps, methodName: TKey): NonNullable<ConfigService[TKey]> {
  const method = deps.ctx.config[methodName]
  if (typeof method !== 'function') {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `ConfigService does not support ${methodName}()`,
      httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
    })
  }
  return (method as (...args: unknown[]) => unknown).bind(deps.ctx.config) as NonNullable<
    ConfigService[TKey]
  >
}

function mapPatchResult(result: ConfigPatchResult) {
  return {
    rev: result.rev,
    snapshotHash: result.snapshotHash,
    level: result.level,
    restartRequired: result.restartRequired,
    changedPointers: [...result.changedPointers],
    affectedEntryIds: [...result.affectedEntryIds],
    redactedPatch: [...result.redactedPatch],
    reconciledAt: result.reconciledAt,
  }
}

async function runConfigMutationOrEnrichConflict(
  deps: BuiltinRpcRegistrationDeps,
  task: () => Promise<ConfigPatchResult>,
) {
  try {
    return mapPatchResult(await task())
  } catch (error: unknown) {
    if (error instanceof StaleWriteError) {
      throw enrichStaleWriteError(error, deps)
    }
    throw error
  }
}

function buildUniqueEntryId(preferredId: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(preferredId)) return preferredId
  for (let suffix = ENTRY_ID_SUFFIX_START; suffix < ENTRY_ID_SUFFIX_MAX; suffix += 1) {
    const candidate = `${preferredId}-${String(suffix)}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${preferredId}-${String(Date.now())}`
}

function deriveDefaultEntryId(packageName: string, existingIds: ReadonlySet<string>): string {
  const stripped = packageName
    .replace(OFFICIAL_PLUGIN_PREFIX_PATTERN, '')
    .replace(SCOPED_COMMUNITY_PLUGIN_PREFIX_PATTERN, '')
    .replace(COMMUNITY_PLUGIN_PREFIX_PATTERN, '')
    .replace(SAFE_ENTRY_ID_SANITIZER, '-')
    .replace(EDGE_HYPHENS_PATTERN, '')
  const baseId = stripped.length > 0 ? stripped : FALLBACK_ENTRY_ID
  return buildUniqueEntryId(baseId, existingIds)
}

function resolveNamedCredentialRef(
  deps: BuiltinRpcRegistrationDeps,
  source: typeof SECRET_SOURCE_KIND | typeof ENV_SOURCE_KIND,
  ref: string,
): { readonly value?: string; readonly missingMessage?: string } {
  if (source === SECRET_SOURCE_KIND) {
    const resolved = deps.ctx.config.getSecret(ref)
    return resolved !== undefined && resolved.trim().length > 0
      ? { value: resolved.trim() }
      : { missingMessage: `密钥库中未找到引用的密钥 "${ref}"，请先保存密钥后再拉取模型列表` }
  }
  const resolved = process.env[ref]
  return resolved !== undefined && resolved.trim().length > 0
    ? { value: resolved.trim() }
    : { missingMessage: `环境变量 "${ref}" 未设置或为空，无法拉取模型列表` }
}

function resolveCredentialRefOrThrow(
  deps: BuiltinRpcRegistrationDeps,
  source: typeof SECRET_SOURCE_KIND | typeof ENV_SOURCE_KIND,
  ref: string,
): string {
  const resolved = resolveNamedCredentialRef(deps, source, ref)
  if (resolved.value === undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: resolved.missingMessage ?? '',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return resolved.value
}

function resolveMaybeSecretApiKey(
  deps: BuiltinRpcRegistrationDeps,
  rawApiKey: string | undefined,
): string | undefined {
  const trimmed = readNonEmptyString(rawApiKey)
  if (trimmed === undefined) return undefined
  const secretMatch = SECRET_REF_PATTERN.exec(trimmed)
  if (secretMatch?.[1] !== undefined) {
    return resolveCredentialRefOrThrow(deps, SECRET_SOURCE_KIND, secretMatch[1])
  }
  const envMatch = ENV_REF_PATTERN.exec(trimmed)
  if (envMatch?.[1] !== undefined) {
    return resolveCredentialRefOrThrow(deps, ENV_SOURCE_KIND, envMatch[1])
  }
  return trimmed
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isCredentialReference(value: string): boolean {
  return SECRET_REF_PATTERN.test(value) || ENV_REF_PATTERN.test(value)
}

function parseHttpBaseUrl(rawBaseUrl: string): URL {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawBaseUrl.trim())
  } catch {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `无效的 API Base URL："${rawBaseUrl}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  if (!ALLOWED_DISCOVER_PROTOCOLS.has(parsedUrl.protocol)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: '仅支持 http:// 或 https:// 协议的模型接口地址',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return parsedUrl
}

function createDiscoveryProtocolRegistry(
  customProtocol?: Readonly<Record<string, unknown>>,
  customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): {
  readonly registry: ProtocolRegistry
  readonly registeredCustomId?: string
} {
  const registry = new ProtocolRegistry()
  let registeredCustomId: string | undefined
  if (customProtocols !== undefined) {
    for (const [entryKey, rawEntry] of Object.entries(customProtocols)) {
      if (!isPlainRecord(rawEntry)) continue
      try {
        registerInlineCustomProtocol(registry, rawEntry, entryKey)
      } catch {
        // Ignore unverified custom protocol definitions not targeted by this discovery call.
      }
    }
  }
  if (customProtocol === undefined) return { registry, registeredCustomId }
  try {
    const registered = registerInlineCustomProtocol(
      registry,
      customProtocol,
      DEFAULT_CUSTOM_SOURCE_NAME,
    )
    registeredCustomId = registered.id
    return { registry, registeredCustomId }
  } catch (error: unknown) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `自定义协议包编译或验证失败：${formatErrorMessage(error)}`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
}

function findModelsOperation(
  compiled: CompiledProtocol,
): readonly [string, ProtocolOperationSpec] | undefined {
  return Object.entries(compiled.getOperations()).find(
    ([, operation]) => operation.kind === MODELS_OPERATION_KIND,
  )
}

function resolveCompiledProtocolFromRegistry(
  registry: ProtocolRegistry,
  rawProtocol: string,
  registeredCustomId?: string,
): {
  readonly protocolId: string
  readonly compiled: CompiledProtocol
  readonly modelsOperationName: string
  readonly modelsOperation: ProtocolOperationSpec
} {
  const normalizedInput = normalizeProtocolIdentifier(rawProtocol)
  const candidateId =
    normalizedInput === ControlPlaneLlmProtocolId.CUSTOM && registeredCustomId !== undefined
      ? registeredCustomId
      : normalizedInput
  let compiled: CompiledProtocol
  try {
    compiled = registry.resolveProtocol(candidateId)
  } catch {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `不支持的模型协议 "${rawProtocol}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const foundModelsOp = findModelsOperation(compiled)
  if (foundModelsOp === undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `协议 "${candidateId}" 未声明模型列表探测接口 (kind: "models")`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return {
    protocolId: candidateId,
    compiled,
    modelsOperationName: foundModelsOp[0],
    modelsOperation: foundModelsOp[1],
  }
}

function resolveCompiledProtocolForDiscovery(
  rawProtocol: string,
  customProtocol?: Readonly<Record<string, unknown>>,
): {
  readonly protocolId: string
  readonly compiled: CompiledProtocol
  readonly modelsOperationName: string
  readonly modelsOperation: ProtocolOperationSpec
} {
  const { registry, registeredCustomId } = createDiscoveryProtocolRegistry(customProtocol)
  return resolveCompiledProtocolFromRegistry(registry, rawProtocol, registeredCustomId)
}

function buildDiscoveryExtraHeaders(
  organization: string | undefined,
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {}
  if (headers !== undefined) {
    for (const [name, value] of Object.entries(headers)) {
      if (name.trim().length > 0) merged[name] = value
    }
  }
  const trimmedOrg = readNonEmptyString(organization)
  if (trimmedOrg !== undefined) {
    merged[OPENAI_ORGANIZATION_HEADER] = trimmedOrg
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function wrapCompiledProtocolWithOperation(
  compiled: CompiledProtocol,
  operationName: string,
  overrideOperation: ProtocolOperationSpec,
  onDecodedModel?: (modelId: string) => void,
): CompiledProtocol {
  const patchedOperations = {
    ...compiled.getOperations(),
    [operationName]: overrideOperation,
  }
  return {
    getIdentity: () => compiled.getIdentity(),
    getLimits: () => compiled.getLimits(),
    getOperations: () => patchedOperations,
    decodeModelPage: (opName, wire) => {
      const page = compiled.decodeModelPage(opName, wire)
      if (onDecodedModel !== undefined) {
        for (const model of page.models) {
          onDecodedModel(model.id)
        }
      }
      return page
    },
  } as CompiledProtocol
}

interface DiscoveryEndpointTarget {
  readonly protocolId: string
  readonly normalizedBaseUrl: string
  readonly endpoint: string
  readonly discoveryCompiled: CompiledProtocol
}

function applyExtraHeadersToOperation(
  operation: ProtocolOperationSpec,
  extraHeaders: Readonly<Record<string, string>> | undefined,
): ProtocolOperationSpec {
  return extraHeaders !== undefined
    ? mergeOperationTransportOverrides(operation, { headers: extraHeaders })
    : operation
}

function prepareDiscoveryEndpoint(input: {
  readonly protocol: string
  readonly baseUrl: string
  readonly organization?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly customProtocol?: Readonly<Record<string, unknown>>
}): DiscoveryEndpointTarget {
  parseHttpBaseUrl(input.baseUrl)
  const resolved = resolveCompiledProtocolForDiscovery(input.protocol, input.customProtocol)
  const normalizedBaseUrl = normalizeUserOriginBaseUrl(input.baseUrl, resolved.modelsOperation.path)
  const extraHeaders = buildDiscoveryExtraHeaders(input.organization, input.headers)

  let effectiveOperation: ProtocolOperationSpec
  let endpoint: string
  try {
    effectiveOperation = applyExtraHeadersToOperation(resolved.modelsOperation, extraHeaders)
    endpoint = resolveTargetUrl(normalizedBaseUrl, effectiveOperation).toString()
  } catch (error: unknown) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: formatErrorMessage(error),
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  const discoveryCompiled =
    extraHeaders !== undefined
      ? wrapCompiledProtocolWithOperation(
          resolved.compiled,
          resolved.modelsOperationName,
          effectiveOperation,
        )
      : resolved.compiled

  return {
    protocolId: resolved.protocolId,
    normalizedBaseUrl,
    endpoint,
    discoveryCompiled,
  }
}

function extractHttpStatusFromMessage(message: string): number | undefined {
  const match = HTTP_STATUS_IN_MESSAGE_PATTERN.exec(message)
  if (match?.[1] === undefined) return undefined
  const parsed = Number.parseInt(match[1], DECIMAL_RADIX)
  return Number.isFinite(parsed) ? parsed : undefined
}

function resolveMatrixKeyValue(
  deps: BuiltinRpcRegistrationDeps,
  rawKey: unknown,
): { readonly value?: string; readonly error?: string } {
  if (isMaskedSecretDescriptor(rawKey)) {
    if (
      (rawKey.source === SECRET_SOURCE_KIND || rawKey.source === ENV_SOURCE_KIND) &&
      typeof rawKey.ref === 'string'
    ) {
      const resolved = resolveNamedCredentialRef(deps, rawKey.source, rawKey.ref)
      return resolved.value !== undefined
        ? { value: resolved.value }
        : { error: resolved.missingMessage }
    }
    return { error: '无法解析已保存的明文掩码密钥，请重新录入或存入密钥库' }
  }
  if (typeof rawKey !== 'string') return {}
  try {
    return { value: resolveMaybeSecretApiKey(deps, rawKey) }
  } catch (error: unknown) {
    return { error: formatErrorMessage(error) }
  }
}

function buildMatrixKeySlots(
  deps: BuiltinRpcRegistrationDeps,
  rawKeys: readonly LlmDiscoverKeyInput[] | undefined,
  fallbackEndpoint: string,
  warnings: LlmDiscoverWarningItem[],
): { readonly hasKeyInput: boolean; readonly slots: DiscoveryKeyEntry[] } {
  if (!rawKeys || rawKeys.length === 0) {
    return { hasKeyInput: false, slots: [] }
  }
  const slots: DiscoveryKeyEntry[] = []
  for (const [index, entry] of rawKeys.entries()) {
    if (entry.enabled === false) continue
    const resolved = resolveMatrixKeyValue(deps, entry.key)
    if (resolved.error !== undefined) {
      warnings.push({
        endpointUrl: fallbackEndpoint,
        protocolId: entry.protocols?.[0],
        error: deps.redactor.redactString(resolved.error),
      })
      continue
    }
    if (!resolved.value) continue
    const normalizedProtocols = entry.protocols
      ?.map((id) => id.trim())
      .filter((id) => id.length > 0)
      .map((id) => normalizeProtocolIdentifier(id))
    slots.push({
      index,
      value: resolved.value,
      note: entry.note,
      protocols: normalizedProtocols,
    })
  }
  return { hasKeyInput: true, slots }
}

function buildMatrixProtocolEntries(params: {
  readonly registry: ProtocolRegistry
  readonly registeredCustomId?: string
  readonly rawProtocols: readonly LlmDiscoverProtocolTarget[]
  readonly defaultBaseUrl?: string
  readonly hasCustomFetchEndpoints: boolean
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly modelProtocolById: Map<string, string>
  readonly warnings: LlmDiscoverWarningItem[]
}): {
  readonly entries: DiscoveryProtocolEntry[]
  readonly previewUrls: string[]
} {
  const entries: DiscoveryProtocolEntry[] = []
  const previewUrls: string[] = []
  const seenProtocolIds = new Set<string>()

  for (const target of params.rawProtocols) {
    if (target.enabled === false) continue
    const candidateBaseUrl = readNonEmptyString(target.baseUrl) ?? params.defaultBaseUrl
    if (candidateBaseUrl === undefined && !params.hasCustomFetchEndpoints) continue
    try {
      if (candidateBaseUrl !== undefined) {
        parseHttpBaseUrl(candidateBaseUrl)
      }
      const resolved = resolveCompiledProtocolFromRegistry(
        params.registry,
        target.id,
        params.registeredCustomId,
      )
      if (seenProtocolIds.has(resolved.protocolId)) continue
      seenProtocolIds.add(resolved.protocolId)

      const normalizedBaseUrl =
        candidateBaseUrl !== undefined
          ? normalizeUserOriginBaseUrl(candidateBaseUrl, resolved.modelsOperation.path)
          : undefined
      const effectiveOperation = applyExtraHeadersToOperation(
        resolved.modelsOperation,
        params.extraHeaders,
      )
      if (normalizedBaseUrl !== undefined) {
        previewUrls.push(resolveTargetUrl(normalizedBaseUrl, effectiveOperation).toString())
      }

      const wrappedCompiled = wrapCompiledProtocolWithOperation(
        resolved.compiled,
        resolved.modelsOperationName,
        effectiveOperation,
        (modelId) => {
          if (!params.modelProtocolById.has(modelId)) {
            params.modelProtocolById.set(modelId, resolved.protocolId)
          }
        },
      )
      entries.push({
        platform: resolved.protocolId,
        compiled: wrappedCompiled,
        ...(normalizedBaseUrl !== undefined ? { baseUrl: normalizedBaseUrl } : {}),
      })
    } catch (error: unknown) {
      params.warnings.push({
        endpointUrl: candidateBaseUrl ?? '',
        protocolId: target.id,
        error: formatErrorMessage(error),
      })
    }
  }

  return { entries, previewUrls }
}

function buildMatrixFetchEndpoints(params: {
  readonly rawFetchEndpoints: readonly LlmDiscoverFetchEndpointInput[] | undefined
  readonly protocolEntries: readonly DiscoveryProtocolEntry[]
  readonly warnings: LlmDiscoverWarningItem[]
}): {
  readonly endpoints: DiscoveryFetchEndpoint[]
  readonly previewUrls: string[]
} {
  if (!params.rawFetchEndpoints || params.rawFetchEndpoints.length === 0) {
    return { endpoints: [], previewUrls: [] }
  }
  const entryByPlatform = new Map<string, DiscoveryProtocolEntry>(
    params.protocolEntries.map((entry) => [entry.platform, entry]),
  )
  const fallbackPlatform = params.protocolEntries[0]?.platform
  const endpoints: DiscoveryFetchEndpoint[] = []
  const previewUrls: string[] = []

  for (const [index, rawEndpoint] of params.rawFetchEndpoints.entries()) {
    if (rawEndpoint.enabled === false) continue
    const trimmedUrl = rawEndpoint.url.trim()
    if (trimmedUrl.length === 0) continue
    const platformId = rawEndpoint.protocolId
      ? normalizeProtocolIdentifier(rawEndpoint.protocolId)
      : fallbackPlatform
    const matchedEntry = platformId !== undefined ? entryByPlatform.get(platformId) : undefined
    if (platformId === undefined || matchedEntry === undefined) {
      params.warnings.push({
        endpointUrl: trimmedUrl,
        protocolId: rawEndpoint.protocolId,
        error: `未找到与拉取地址匹配的启用协议「${rawEndpoint.protocolId ?? ''}」`,
      })
      continue
    }
    try {
      parseHttpBaseUrl(trimmedUrl)
      const modelsOp = findModelsOperation(matchedEntry.compiled)?.[1]
      const normalizedUrl = modelsOp
        ? normalizeUserOriginBaseUrl(trimmedUrl, modelsOp.path)
        : trimmedUrl
      previewUrls.push(
        modelsOp ? resolveTargetUrl(normalizedUrl, modelsOp).toString() : normalizedUrl,
      )
      endpoints.push({
        id:
          readNonEmptyString(rawEndpoint.id) ??
          `${DEFAULT_FETCH_ENDPOINT_ID_PREFIX}${String(index + 1)}`,
        platform: platformId,
        url: normalizedUrl,
        note: readNonEmptyString(rawEndpoint.note),
      })
    } catch (error: unknown) {
      params.warnings.push({
        endpointUrl: trimmedUrl,
        protocolId: platformId,
        error: formatErrorMessage(error),
      })
    }
  }

  return { endpoints, previewUrls }
}

function buildMatrixDiscoveryResult(params: {
  readonly endpointUrl: string
  readonly isOk: boolean
  readonly models: readonly LlmMatrixDiscoveredModel[]
  readonly warnings: readonly LlmDiscoverWarningItem[]
}) {
  const items: ControlPlaneDiscoveredModelItem[] = params.models.map((model) =>
    Object.freeze({
      id: model.id,
      displayName: readNonEmptyString(model.name) ?? model.id,
      ...(model.protocol !== undefined ? { protocol: model.protocol } : {}),
    }),
  )
  return {
    endpoint: params.endpointUrl,
    items,
    ok: params.isOk,
    endpointUrl: params.endpointUrl,
    models: params.models.map((model) => ({ ...model })),
    ...(params.warnings.length > 0
      ? { warnings: params.warnings.map((warning) => ({ ...warning })) }
      : {}),
  }
}

function buildFailedMatrixDiscoveryResult(
  endpointUrl: string,
  warnings: readonly LlmDiscoverWarningItem[],
  fallbackError: string,
) {
  return buildMatrixDiscoveryResult({
    endpointUrl,
    isOk: false,
    models: [],
    warnings: warnings.length > 0 ? warnings : [{ endpointUrl, error: fallbackError }],
  })
}

function appendMatrixDiscoveryOutcomeWarnings(
  deps: BuiltinRpcRegistrationDeps,
  discovery: Awaited<ReturnType<typeof discoverSourceModels>>,
  summaryEndpoint: string,
  warnings: LlmDiscoverWarningItem[],
): void {
  const targetErrorMessages = new Set<string>()
  for (const targetOutcome of discovery.targets) {
    if (!targetOutcome.error) continue
    const safeError = deps.redactor.redactString(targetOutcome.error)
    targetErrorMessages.add(safeError)
    const status = extractHttpStatusFromMessage(safeError)
    warnings.push({
      endpointUrl: targetOutcome.url,
      protocolId: targetOutcome.platform,
      ...(status !== undefined ? { status } : {}),
      error: safeError,
    })
  }
  for (const keyOutcome of discovery.keys) {
    if (!keyOutcome.error) continue
    const safeError = deps.redactor.redactString(keyOutcome.error)
    if (targetErrorMessages.has(safeError)) continue
    warnings.push({
      endpointUrl: summaryEndpoint,
      protocolId: keyOutcome.protocols?.[0],
      error: safeError,
    })
  }
}

function createDiscoveryTransportAndSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { readonly transport: ProtocolTransport; readonly signal: AbortSignal } {
  return {
    transport: new ProtocolTransport({
      timeoutMs,
      maxBodyBytes: DISCOVER_MODELS_MAX_BYTES,
      canAllowLoopback: true,
    }),
    signal: AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)]),
  }
}

async function runMatrixDiscoveryWithTransport(params: {
  readonly deps: BuiltinRpcRegistrationDeps
  readonly defaultBaseUrl?: string
  readonly fallbackApiKey?: string
  readonly protocolEntries: readonly DiscoveryProtocolEntry[]
  readonly fetchEndpoints: readonly DiscoveryFetchEndpoint[]
  readonly hasKeyInput: boolean
  readonly keySlots: readonly DiscoveryKeyEntry[]
  readonly modelProtocolById: ReadonlyMap<string, string>
  readonly summaryEndpoint: string
  readonly warnings: LlmDiscoverWarningItem[]
  readonly parentSignal: AbortSignal
  readonly timeoutMs: number
}) {
  const { transport, signal } = createDiscoveryTransportAndSignal(
    params.parentSignal,
    params.timeoutMs,
  )

  try {
    const discovery = await discoverSourceModels({
      sourceName: DEFAULT_CUSTOM_SOURCE_NAME,
      baseUrl: params.defaultBaseUrl,
      apiKey: params.fallbackApiKey,
      protocols: [...params.protocolEntries],
      ...(params.fetchEndpoints.length > 0 ? { fetchEndpoints: [...params.fetchEndpoints] } : {}),
      ...(params.hasKeyInput ? { keys: [...params.keySlots] } : {}),
      transport,
      signal,
    })

    appendMatrixDiscoveryOutcomeWarnings(
      params.deps,
      discovery,
      params.summaryEndpoint,
      params.warnings,
    )

    const models = discovery.models
      .map((model) => {
        const protocol = params.modelProtocolById.get(model.id)
        return Object.freeze({
          id: model.id,
          name: readNonEmptyString(model.name) ?? model.id,
          ...(protocol !== undefined ? { protocol } : {}),
        })
      })
      .sort((left, right) => left.id.localeCompare(right.id))

    return buildMatrixDiscoveryResult({
      endpointUrl: params.summaryEndpoint,
      isOk: true,
      models,
      warnings: params.warnings,
    })
  } catch (error: unknown) {
    const safeError = params.deps.redactor.redactString(formatErrorMessage(error))
    const status = extractHttpStatusFromMessage(safeError)
    params.warnings.push({
      endpointUrl: params.summaryEndpoint,
      ...(status !== undefined ? { status } : {}),
      error: safeError,
    })
    return buildMatrixDiscoveryResult({
      endpointUrl: params.summaryEndpoint,
      isOk: false,
      models: [],
      warnings: params.warnings,
    })
  }
}

async function executeMatrixModelDiscovery(
  deps: BuiltinRpcRegistrationDeps,
  input: LlmDiscoverModelsInput,
  parentSignal: AbortSignal,
  timeoutMs: number,
) {
  const { registry, registeredCustomId } = createDiscoveryProtocolRegistry(
    input.customProtocol,
    input.customProtocols,
  )
  const extraHeaders = buildDiscoveryExtraHeaders(input.organization, input.headers)
  const rawProtocols: readonly LlmDiscoverProtocolTarget[] =
    input.protocols && input.protocols.length > 0
      ? input.protocols
      : input.protocol !== undefined
        ? [{ id: input.protocol, enabled: true, baseUrl: input.baseUrl }]
        : []
  const warnings: LlmDiscoverWarningItem[] = []
  const modelProtocolById = new Map<string, string>()
  const defaultBaseUrl = readNonEmptyString(input.baseUrl)

  const hasCustomFetchInput = Boolean(input.fetchEndpoints && input.fetchEndpoints.length > 0)
  const { entries: protocolEntries, previewUrls: protocolPreviewUrls } = buildMatrixProtocolEntries(
    {
      registry,
      registeredCustomId,
      rawProtocols,
      defaultBaseUrl,
      hasCustomFetchEndpoints: hasCustomFetchInput,
      extraHeaders,
      modelProtocolById,
      warnings,
    },
  )

  const { endpoints: fetchEndpoints, previewUrls: customPreviewUrls } = buildMatrixFetchEndpoints({
    rawFetchEndpoints: input.fetchEndpoints,
    protocolEntries,
    warnings,
  })
  const activePreviewUrls = customPreviewUrls.length > 0 ? customPreviewUrls : protocolPreviewUrls
  const summaryEndpoint =
    activePreviewUrls.length > 0
      ? [...new Set(activePreviewUrls)].join(ENDPOINT_SUMMARY_SEPARATOR)
      : (defaultBaseUrl ?? '')

  if (protocolEntries.length === 0) {
    return buildFailedMatrixDiscoveryResult(
      summaryEndpoint,
      warnings,
      '没有可用于模型发现的启用协议',
    )
  }
  if (hasCustomFetchInput && fetchEndpoints.length === 0) {
    return buildFailedMatrixDiscoveryResult(
      summaryEndpoint,
      warnings,
      '自定义模型拉取地址均无效或已停用',
    )
  }

  const { hasKeyInput, slots: keySlots } = buildMatrixKeySlots(
    deps,
    input.keys,
    summaryEndpoint,
    warnings,
  )
  if (hasKeyInput && keySlots.length === 0) {
    return buildFailedMatrixDiscoveryResult(
      summaryEndpoint,
      warnings,
      '没有可用的 API Key（均为空或已停用）',
    )
  }

  const fallbackApiKey = hasKeyInput ? undefined : resolveMaybeSecretApiKey(deps, input.apiKey)
  return runMatrixDiscoveryWithTransport({
    deps,
    defaultBaseUrl,
    fallbackApiKey,
    protocolEntries,
    fetchEndpoints,
    hasKeyInput,
    keySlots,
    modelProtocolById,
    summaryEndpoint,
    warnings,
    parentSignal,
    timeoutMs,
  })
}

async function fetchDiscoveredModels(
  deps: BuiltinRpcRegistrationDeps,
  input: {
    readonly protocol: string
    readonly baseUrl: string
    readonly apiKey?: string
    readonly organization?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly customProtocol?: Readonly<Record<string, unknown>>
  },
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<{
  readonly endpoint: string
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
}> {
  const target = prepareDiscoveryEndpoint(input)
  const resolvedKey = resolveMaybeSecretApiKey(deps, input.apiKey)
  const { transport, signal } = createDiscoveryTransportAndSignal(parentSignal, timeoutMs)

  try {
    const discovery = await discoverSourceModels({
      sourceName: target.protocolId,
      baseUrl: target.normalizedBaseUrl,
      apiKey: resolvedKey,
      protocols: [{ platform: target.protocolId, compiled: target.discoveryCompiled }],
      transport,
      signal,
    })
    const items = discovery.models
      .map((model) =>
        Object.freeze({
          id: model.id,
          displayName: readNonEmptyString(model.name) ?? model.id,
        }),
      )
      .sort((left, right) => left.id.localeCompare(right.id))
    return { endpoint: target.endpoint, items: Object.freeze(items) }
  } catch (error: unknown) {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `连接模型服务失败（${target.endpoint}）：${deps.redactor.redactString(formatErrorMessage(error))}`,
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
      retryable: true,
    })
  }
}

function hasConfiguredApiKeyValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  return isMaskedSecretDescriptor(value)
}

function hasConfiguredApiKeyPool(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some(
    (entry) =>
      isPlainRecord(entry) && entry.enabled !== false && hasConfiguredApiKeyValue(entry.key),
  )
}

function isLlmProviderPackage(
  canonicalPackageName: string,
  installedByName: ReadonlyMap<string, InstalledPluginRecord>,
): boolean {
  if (
    canonicalPackageName === PLUGIN_LLM_PACKAGE_NAME ||
    canonicalPackageName.startsWith(LLM_PACKAGE_PREFIX)
  ) {
    return true
  }
  return installedByName.get(canonicalPackageName)?.manifest.category === PluginCategory.LLM
}

function sanitizeSourceIdSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(SOURCE_ID_SLUG_SANITIZER, '-')
    .replace(LEADING_NON_ALNUM_PATTERN, '')
    .replace(TRAILING_SOURCE_PUNCTUATION_PATTERN, '')
    .slice(0, SOURCE_ID_MAX_LENGTH)
  return SOURCE_ID_PATTERN.test(cleaned) ? cleaned : ''
}

function deriveQuickSetupSourceId(
  protocolId: string,
  parsedUrl: URL,
  explicitSourceId: string | undefined,
): string {
  const trimmedExplicit = readNonEmptyString(explicitSourceId)
  if (trimmedExplicit !== undefined) {
    const slug = sanitizeSourceIdSlug(trimmedExplicit)
    if (slug.length === 0) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `sourceId "${trimmedExplicit}" 格式无效，仅支持小写字母、数字及 ._-`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    return slug
  }
  const hostname = parsedUrl.hostname.toLowerCase()
  const knownHostSourceId = DEFAULT_SOURCE_ID_BY_HOST[hostname]
  if (knownHostSourceId !== undefined) return knownHostSourceId
  const isLoopbackHost = LOOPBACK_HOSTNAMES.has(hostname)
  if (isLoopbackHost && parsedUrl.port === OLLAMA_DEFAULT_PORT) return OLLAMA_SOURCE_ID
  const protocolSourceId = DEFAULT_SOURCE_ID_BY_PROTOCOL[protocolId]
  if (protocolSourceId !== undefined) return protocolSourceId
  if (isLoopbackHost) return LOCAL_SOURCE_ID
  const strippedHost = hostname.replace(HOST_PREFIX_STRIP_PATTERN, '')
  const primaryLabel = strippedHost.split('.')[0] ?? ''
  return sanitizeSourceIdSlug(primaryLabel) || DEFAULT_SOURCE_SLUG
}

function resolveQuickSetupDisplayName(
  sourceId: string,
  explicitDisplayName: string | undefined,
): string {
  return (
    readNonEmptyString(explicitDisplayName) ??
    DEFAULT_DISPLAY_NAME_BY_SOURCE_ID[sourceId] ??
    sourceId
  )
}

function getDefaultQuickSetupModel(protocolId: string): string {
  return DEFAULT_QUICK_SETUP_MODEL_BY_PROTOCOL[protocolId] ?? DEFAULT_QUICK_SETUP_MODEL
}

function normalizeQuickSetupModelList(
  sourceId: string,
  explicitModels: readonly string[] | undefined,
  explicitModelId: string | undefined,
): string[] {
  const prefix = `${sourceId}/`
  const rawCandidates = [
    ...(explicitModels ?? []),
    ...(explicitModelId !== undefined ? [explicitModelId] : []),
  ]
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of rawCandidates) {
    const trimmed = raw.trim()
    const stripped = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed
    if (stripped.length === 0 || seen.has(stripped)) continue
    seen.add(stripped)
    normalized.push(stripped)
  }
  return normalized
}

async function resolveQuickSetupModels(
  deps: BuiltinRpcRegistrationDeps,
  protocolId: string,
  baseUrl: string,
  explicitModels: readonly string[] | undefined,
  explicitModelId: string | undefined,
  sourceId: string,
  discoveryApiKey: string | undefined,
  parentSignal: AbortSignal,
): Promise<readonly [string, ...string[]]> {
  const explicit = normalizeQuickSetupModelList(sourceId, explicitModels, explicitModelId)
  if (explicit.length > 0) return explicit as [string, ...string[]]

  try {
    const discovered = await fetchDiscoveredModels(
      deps,
      { protocol: protocolId, baseUrl, apiKey: discoveryApiKey },
      parentSignal,
      QUICK_SETUP_DISCOVER_TIMEOUT_MS,
    )
    const discoveredIds = normalizeQuickSetupModelList(
      sourceId,
      discovered.items.slice(0, QUICK_SETUP_MAX_DISCOVERED_MODELS).map((model) => model.id),
      undefined,
    )
    if (discoveredIds.length > 0) return discoveredIds as [string, ...string[]]
  } catch {
    // Fall back to a well-known default model so gateways disabling GET /models still succeed.
  }

  return [getDefaultQuickSetupModel(protocolId)]
}

async function resolveQuickSetupApiKeyRef(
  deps: BuiltinRpcRegistrationDeps,
  protocolId: string,
  rawApiKey: string | undefined,
  sourceId: string,
  existingConfig: Readonly<Record<string, unknown>> | undefined,
): Promise<{
  readonly apiKeyRef?: string
  readonly secretKey?: string
  readonly discoveryApiKey?: string
}> {
  const trimmedApiKey = readNonEmptyString(rawApiKey)
  if (trimmedApiKey !== undefined) {
    if (isCredentialReference(trimmedApiKey)) {
      return {
        apiKeyRef: trimmedApiKey,
        discoveryApiKey: trimmedApiKey,
      }
    }
    const secretKey = `llm_${sourceId.replace(SECRET_KEY_SANITIZER, '_')}_api_key`
    await deps.ctx.config.setSecret(secretKey, trimmedApiKey)
    deps.redactor.register(trimmedApiKey)
    return {
      apiKeyRef: `\${secret:${secretKey}}`,
      secretKey,
      discoveryApiKey: trimmedApiKey,
    }
  }

  const existingApiKey = readNonEmptyString(existingConfig?.apiKey)
  const hasExistingPoolKey = hasConfiguredApiKeyPool(existingConfig?.apiKeys)
  if (
    PROTOCOLS_REQUIRING_API_KEY.has(protocolId) &&
    existingApiKey === undefined &&
    !hasExistingPoolKey
  ) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `协议 "${protocolId}" 需要填写 API Key（或先在密钥库中配置）`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return {
    discoveryApiKey:
      existingApiKey !== undefined && isCredentialReference(existingApiKey)
        ? existingApiKey
        : undefined,
  }
}

interface NormalizedPluginLlmGatewayConfig {
  readonly sources: Readonly<Record<string, unknown>>[]
  readonly customProtocols: Readonly<Record<string, unknown>>
}

function restoreEntryConfigFromMasked(
  maskedConfig: unknown,
  resolvedConfig: unknown,
): Readonly<Record<string, unknown>> {
  const fallback = isPlainRecord(resolvedConfig) ? resolvedConfig : {}
  if (!isPlainRecord(maskedConfig)) return fallback
  return restoreMaskedNode(maskedConfig, fallback) as Readonly<Record<string, unknown>>
}

function resolveSourceId(source: Readonly<Record<string, unknown>>, fallbackId: string): string {
  return readNonEmptyString(source.sourceId) ?? readNonEmptyString(source.providerId) ?? fallbackId
}

function normalizePluginLlmGatewayConfig(rawConfig: unknown): NormalizedPluginLlmGatewayConfig {
  if (!isPlainRecord(rawConfig)) {
    return { sources: [], customProtocols: {} }
  }
  const customProtocols = isPlainRecord(rawConfig.customProtocols) ? rawConfig.customProtocols : {}
  if (Object.hasOwn(rawConfig, 'sources')) {
    return {
      sources: Array.isArray(rawConfig.sources) ? rawConfig.sources.filter(isPlainRecord) : [],
      customProtocols,
    }
  }
  if (Object.keys(rawConfig).some((key) => LEGACY_LLM_SOURCE_KEYS.has(key))) {
    const { customProtocols: _ignoredCustomProtocols, ...legacySource } = rawConfig
    return {
      sources: [legacySource],
      customProtocols,
    }
  }
  return { sources: [], customProtocols }
}

function findPluginLlmEntry(
  entries: readonly {
    readonly id: string
    readonly plugin: string
    readonly config?: unknown
  }[],
): { readonly id: string; readonly config?: Readonly<Record<string, unknown>> } | undefined {
  const matched =
    entries.find((entry) => entry.plugin === PLUGIN_LLM_PACKAGE_NAME) ??
    entries.find((entry) => entry.plugin === PLUGIN_LLM_SHORTHAND)
  if (matched === undefined) return undefined
  return {
    id: matched.id,
    config: isPlainRecord(matched.config) ? matched.config : undefined,
  }
}

function buildQuickSetupSourceConfig(options: {
  readonly existingConfig?: Readonly<Record<string, unknown>>
  readonly protocolId: string
  readonly normalizedBaseUrl: string
  readonly sourceId: string
  readonly displayName: string
  readonly modelNames: readonly string[]
  readonly apiKeyRef?: string
  readonly wireOverrides?: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const {
    customProtocols: _ignoredCustomProtocols,
    providerId: _ignoredProviderId,
    ...baseSource
  } = options.existingConfig ?? {}
  return {
    ...baseSource,
    sourceId: options.sourceId,
    displayName: options.displayName,
    enabled: true,
    baseUrl: options.normalizedBaseUrl,
    ...(options.apiKeyRef !== undefined ? { apiKey: options.apiKeyRef } : {}),
    protocols: [
      {
        protocolId: options.protocolId,
        enabled: true,
        ...(options.wireOverrides !== undefined ? { wireOverrides: options.wireOverrides } : {}),
      },
    ],
    models: [...options.modelNames],
  }
}

async function upsertQuickSetupProviderEntry(
  deps: BuiltinRpcRegistrationDeps,
  options: {
    readonly existingEntryId?: string
    readonly preferredEntryId: string
    readonly packageName: string
    readonly sourceId: string
    readonly gatewayConfig: Readonly<Record<string, unknown>>
    readonly actor: string
  },
): Promise<{ readonly entryId: string; readonly rev: number }> {
  const latestSnapshot = deps.ctx.config.getSnapshot()
  if (options.existingEntryId !== undefined) {
    const updateEntry = requireConfigCrudMethod(deps, 'updateEntry')
    const updateResult = await updateEntry({
      expectedRev: latestSnapshot.rev,
      entryId: options.existingEntryId,
      actor: options.actor,
      summary: `Quick-setup update LLM source "${options.sourceId}"`,
      patch: { enabled: true, config: options.gatewayConfig },
    })
    return { entryId: options.existingEntryId, rev: updateResult.rev }
  }

  const existingIds = new Set(latestSnapshot.data.entries.map((entry) => entry.id))
  const entryId = buildUniqueEntryId(options.preferredEntryId, existingIds)
  const createEntry = requireConfigCrudMethod(deps, 'createEntry')
  const createResult = await createEntry({
    expectedRev: latestSnapshot.rev,
    actor: options.actor,
    summary: `Quick-setup create LLM source "${options.sourceId}"`,
    entry: {
      id: entryId,
      plugin: options.packageName,
      enabled: true,
      config: options.gatewayConfig,
    },
  })
  return { entryId, rev: createResult.rev }
}

async function applyAgentDefaultModel(
  deps: BuiltinRpcRegistrationDeps,
  fullModelId: string,
  actor: string,
  summary: string,
): Promise<number> {
  const snapshot = deps.ctx.config.getSnapshot()

  if (snapshot.data.schemaVersion === 1) {
    const patchResult = await deps.ctx.config.patch({
      expectedRev: snapshot.rev,
      actor,
      summary,
      edits: [{ path: ['agent', 'defaultModel'], value: fullModelId }],
    })
    return patchResult.rev
  }

  const agentEntry = snapshot.data.entries.find(
    (entry) => findSystemPluginBridgeSpec(entry.plugin)?.packageName === SystemPluginPackage.AGENT,
  )
  if (agentEntry !== undefined) {
    const agentMaskedEntry = readMaskedEntries(deps).entries.find(
      (entry) => entry.id === agentEntry.id,
    )
    const updateEntry = requireConfigCrudMethod(deps, 'updateEntry')
    const baseConfig = restoreEntryConfigFromMasked(agentMaskedEntry?.config, agentEntry.config)
    const updateResult = await updateEntry({
      expectedRev: snapshot.rev,
      entryId: agentEntry.id,
      actor,
      summary,
      patch: {
        config: {
          ...baseConfig,
          defaultModel: fullModelId,
        },
      },
    })
    return updateResult.rev
  }

  const createEntry = requireConfigCrudMethod(deps, 'createEntry')
  const existingIds = new Set(snapshot.data.entries.map((entry) => entry.id))
  const createResult = await createEntry({
    expectedRev: snapshot.rev,
    actor,
    summary,
    entry: {
      id: buildUniqueEntryId(AGENT_CORE_ENTRY_ID, existingIds),
      plugin: SystemPluginPackage.AGENT,
      enabled: true,
      config: { defaultModel: fullModelId },
    },
  })
  return createResult.rev
}

function loadExistingLlmGatewayState(
  deps: BuiltinRpcRegistrationDeps,
  sourceId: string,
): {
  readonly existingEntryId?: string
  readonly gateway: NormalizedPluginLlmGatewayConfig
  readonly existingSourceIndex: number
  readonly existingSourceConfig?: Readonly<Record<string, unknown>>
} {
  const maskedEntry = findPluginLlmEntry(readMaskedEntries(deps).entries)
  const resolvedEntry = findPluginLlmEntry(deps.ctx.config.getSnapshot().data.entries)
  const preservedConfig = restoreEntryConfigFromMasked(maskedEntry?.config, resolvedEntry?.config)
  const gateway = normalizePluginLlmGatewayConfig(preservedConfig)
  const existingSourceIndex = gateway.sources.findIndex(
    (source) => source.sourceId === sourceId || source.providerId === sourceId,
  )
  return {
    existingEntryId: maskedEntry?.id ?? resolvedEntry?.id,
    gateway,
    existingSourceIndex,
    existingSourceConfig:
      existingSourceIndex >= 0 ? gateway.sources[existingSourceIndex] : undefined,
  }
}

function buildUpdatedGatewayConfig(
  gateway: NormalizedPluginLlmGatewayConfig,
  existingSourceIndex: number,
  nextSourceConfig: Record<string, unknown>,
): Record<string, unknown> {
  const nextSources = [...gateway.sources]
  if (existingSourceIndex >= 0) {
    nextSources[existingSourceIndex] = nextSourceConfig
  } else {
    nextSources.push(nextSourceConfig)
  }
  return {
    sources: nextSources,
    ...(Object.keys(gateway.customProtocols).length > 0
      ? { customProtocols: gateway.customProtocols }
      : {}),
  }
}

async function executeLlmQuickSetup(
  deps: BuiltinRpcRegistrationDeps,
  input: LlmQuickSetupInput,
  rpcCtx: RpcRequestContext,
): Promise<LlmQuickSetupOutput> {
  const resolvedProtocol = resolveCompiledProtocolForDiscovery(input.protocol)
  const parsedUrl = parseHttpBaseUrl(input.baseUrl)
  const normalizedBaseUrl = normalizeUserOriginBaseUrl(
    input.baseUrl,
    resolvedProtocol.modelsOperation.path,
  )
  const sourceId = deriveQuickSetupSourceId(
    resolvedProtocol.protocolId,
    parsedUrl,
    input.sourceId ?? input.providerId,
  )
  const displayName = resolveQuickSetupDisplayName(sourceId, input.displayName)
  const { existingEntryId, gateway, existingSourceIndex, existingSourceConfig } =
    loadExistingLlmGatewayState(deps, sourceId)

  const { apiKeyRef, secretKey, discoveryApiKey } = await resolveQuickSetupApiKeyRef(
    deps,
    resolvedProtocol.protocolId,
    input.apiKey,
    sourceId,
    existingSourceConfig,
  )
  const modelNames = await resolveQuickSetupModels(
    deps,
    resolvedProtocol.protocolId,
    normalizedBaseUrl,
    input.models,
    input.modelId,
    sourceId,
    discoveryApiKey,
    rpcCtx.signal,
  )
  const nextSourceConfig = buildQuickSetupSourceConfig({
    existingConfig: existingSourceConfig,
    protocolId: resolvedProtocol.protocolId,
    normalizedBaseUrl,
    sourceId,
    displayName,
    modelNames,
    apiKeyRef,
    wireOverrides: input.wireOverrides,
  })
  const gatewayConfig = buildUpdatedGatewayConfig(gateway, existingSourceIndex, nextSourceConfig)

  const actor = formatWebuiActor(rpcCtx.principal.username)
  const upserted = await upsertQuickSetupProviderEntry(deps, {
    existingEntryId,
    preferredEntryId: PLUGIN_LLM_ENTRY_ID,
    packageName: PLUGIN_LLM_PACKAGE_NAME,
    sourceId,
    gatewayConfig,
    actor,
  })

  const shouldSetAsDefault = input.setAsDefault !== false
  const fullModelId = `${sourceId}/${modelNames[0]}`
  const rev = shouldSetAsDefault
    ? await applyAgentDefaultModel(
        deps,
        fullModelId,
        actor,
        `Set default Agent model to "${fullModelId}" via quick setup`,
      )
    : upserted.rev

  const { models: liveModels } = readLiveLlmModels(deps)
  const availableModels =
    liveModels.length > 0
      ? liveModels.map((model) => model.id)
      : modelNames.map((modelName) => `${sourceId}/${modelName}`)
  const effectiveDefaultModel = shouldSetAsDefault
    ? fullModelId
    : deps.ctx.config.getSnapshot().data.agent.defaultModel

  return {
    rev,
    entryId: upserted.entryId,
    packageName: PLUGIN_LLM_PACKAGE_NAME,
    sourceId,
    providerId: sourceId,
    ...(secretKey !== undefined ? { secretKey } : {}),
    defaultModel: effectiveDefaultModel,
    availableModels,
  }
}

async function executeLlmSetDefaultModel(
  deps: BuiltinRpcRegistrationDeps,
  input: LlmSetDefaultModelInput,
  rpcCtx: RpcRequestContext,
): Promise<LlmSetDefaultModelOutput> {
  const { models } = readLiveLlmModels(deps)
  if (!models.some((model) => model.id === input.modelId)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `模型「${input.modelId}」未在当前可用模型列表中，无法设为默认对话模型`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const actor = formatWebuiActor(rpcCtx.principal.username)
  const rev = await applyAgentDefaultModel(
    deps,
    input.modelId,
    actor,
    `Set default Agent model to "${input.modelId}"`,
  )
  return {
    defaultModel: input.modelId,
    rev,
  }
}

function buildConfiguredProviderRecord(options: {
  readonly entryId: string
  readonly packageName: string
  readonly isEntryEnabled: boolean
  readonly sourceId: string
  readonly displayName: string
  readonly sourceConfig: Readonly<Record<string, unknown>>
  readonly runtime: ControlPlaneEntryRecord | undefined
}): ControlPlaneConfiguredLlmProviderItem {
  const isEnabled = options.isEntryEnabled && options.sourceConfig.enabled !== false
  return {
    entryId: options.entryId,
    packageName: options.packageName,
    providerId: options.sourceId,
    displayName: options.displayName,
    enabled: isEnabled,
    status: resolveEntryFiberStatus(isEnabled, options.runtime),
    hasApiKey:
      hasConfiguredApiKeyValue(options.sourceConfig.apiKey) ||
      hasConfiguredApiKeyPool(options.sourceConfig.apiKeys),
  }
}

function collectConfiguredLlmProviders(
  entries: readonly MaskedEntryLike[],
  installedByName: ReadonlyMap<string, InstalledPluginRecord>,
  runtimeById: ReadonlyMap<string, ControlPlaneEntryRecord>,
): readonly ControlPlaneConfiguredLlmProviderItem[] {
  const configuredProviders: ControlPlaneConfiguredLlmProviderItem[] = []
  for (const entry of entries) {
    const canonicalName = canonicalizeEntryPluginName(entry.plugin, installedByName)
    if (!isLlmProviderPackage(canonicalName, installedByName)) continue
    const runtime = runtimeById.get(entry.id)
    const sources =
      canonicalName === PLUGIN_LLM_PACKAGE_NAME
        ? normalizePluginLlmGatewayConfig(entry.config).sources
        : [isPlainRecord(entry.config) ? entry.config : {}]
    for (const source of sources) {
      const sourceId = resolveSourceId(source, entry.id)
      configuredProviders.push(
        buildConfiguredProviderRecord({
          entryId: entry.id,
          packageName: canonicalName,
          isEntryEnabled: entry.enabled,
          sourceId,
          displayName: readNonEmptyString(source.displayName) ?? sourceId,
          sourceConfig: source,
          runtime,
        }),
      )
    }
  }
  return configuredProviders
}

async function buildAgentOnboardingStatus(
  deps: BuiltinRpcRegistrationDeps,
): Promise<AgentOnboardingStatusOutput> {
  const { schemaVersion, entries } = readMaskedEntries(deps)
  const { installedByName, runtimeById } = await loadPluginRuntimeIndex(deps)
  const configuredProviders = collectConfiguredLlmProviders(entries, installedByName, runtimeById)

  const hasDb = probeOptionalService(deps.ctx, DB_SERVICE_KEY) !== undefined
  const hasAgent = probeOptionalService(deps.ctx, AGENT_SERVICE_KEY) !== undefined
  const { hasLlmService, models: registeredModels } = readLiveLlmModels(deps)
  const registeredModelCount = registeredModels.length
  const defaultModel = deps.ctx.config.getSnapshot().data.agent.defaultModel
  const isDefaultModelAvailable =
    defaultModel.length > 0 && registeredModels.some((model) => model.id === defaultModel)
  const hasConfiguredLlmProvider = configuredProviders.some((provider) => provider.enabled)
  const isSetupRequired = !hasConfiguredLlmProvider && registeredModelCount === 0

  return {
    schemaVersion,
    hasDb,
    hasAgent,
    hasLlmService,
    hasConfiguredLlmProvider,
    registeredModelCount,
    defaultModel,
    isDefaultModelAvailable,
    needsSetup: isSetupRequired,
    configuredProviders,
  }
}

function matchesCatalogFilter(
  summary: ControlPlaneInstalledPluginSummary,
  input: z.infer<typeof PluginsCatalogInputSchema>,
  normalizedKeyword: string,
): boolean {
  if (input.category !== undefined && summary.manifest.category !== input.category) return false
  if (input.onlyConfigured && summary.entries.length === 0) return false
  if (normalizedKeyword.length === 0) return true
  const haystack = [
    summary.packageName,
    summary.manifest.displayName,
    summary.description,
    ...summary.entries.map((entry) => entry.id),
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(normalizedKeyword)
}

function registerPluginCatalogAndDetailRpcs(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'plugins',
      method: 'catalog',
      summary:
        'List locally installed and configured plugins grouped with manifest metadata and live status',
      access: RpcAccessLevel.OBSERVER,
      input: PluginsCatalogInputSchema,
      output: PluginsCatalogOutputSchema,
      handler: async (input) => {
        const { rev, schemaVersion, items } = await buildPluginCatalogItems(deps)
        const normalizedKeyword = input.keyword?.trim().toLowerCase() ?? ''
        const filtered = items.filter((summary) =>
          matchesCatalogFilter(summary, input, normalizedKeyword),
        )
        return { rev, schemaVersion, items: filtered }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'getDetail',
      summary:
        'Inspect a plugin manifest, masked entries, projected Draft 2020-12 Config schema, and custom UI URL',
      access: RpcAccessLevel.OBSERVER,
      input: PluginsGetDetailInputSchema,
      output: PluginsGetDetailOutputSchema,
      handler: async (input) => {
        const { rev, items } = await buildPluginCatalogItems(deps)
        const matched = await findCatalogPluginItem(deps, items, input.pluginOrEntryId)
        if (matched === null) {
          throw createWebuiError({
            code: WebuiErrorCode.NOT_FOUND,
            message: `未找到插件或配置实例 "${input.pluginOrEntryId}"`,
            httpStatus: WebuiHttpStatus.NOT_FOUND,
          })
        }

        const { summary: matchedSummary } = matched
        const projectedSchema = await resolveProjectedSchemaWithFallback(
          deps,
          matchedSummary.packageName,
        )
        const customConfigEntryUrl = resolveCustomConfigEntryUrl(
          matchedSummary.packageName,
          matchedSummary.manifest,
        )
        const effectiveSelectedEntryId = matched.selectedEntryId ?? matchedSummary.entries[0]?.id

        return {
          rev,
          packageName: matchedSummary.packageName,
          version: matchedSummary.version,
          description: matchedSummary.description,
          isInstalled: matchedSummary.isInstalled,
          isOfficial: matchedSummary.isOfficial,
          isProtected: matchedSummary.isProtected,
          manifest: matchedSummary.manifest as unknown as Readonly<Record<string, unknown>>,
          ...(matchedSummary.iconDataUrl !== undefined
            ? { iconDataUrl: matchedSummary.iconDataUrl }
            : {}),
          entries: [...matchedSummary.entries],
          ...(effectiveSelectedEntryId !== undefined
            ? { selectedEntryId: effectiveSelectedEntryId }
            : {}),
          projectedSchema:
            projectedSchema !== null
              ? (projectedSchema as unknown as Readonly<Record<string, unknown>>)
              : null,
          ...(customConfigEntryUrl !== undefined ? { customConfigEntryUrl } : {}),
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'inspect',
      summary:
        'Inspect a plugin package Zod v4 Config schema projected to Draft 2020-12 JSON Schema',
      access: RpcAccessLevel.OBSERVER,
      input: PluginsInspectInputSchema,
      output: PluginsInspectOutputSchema,
      handler: async (input) => {
        const projectedSchema = await resolveProjectedSchemaWithFallback(deps, input.plugin)
        return {
          plugin: input.plugin,
          projectedSchema:
            projectedSchema !== null
              ? (projectedSchema as unknown as Readonly<Record<string, unknown>>)
              : null,
        }
      },
    }),
  ]
}

function isLlmSourcePluginSpecifier(pluginSpecifier: string | undefined): boolean {
  return pluginSpecifier === PLUGIN_LLM_PACKAGE_NAME || pluginSpecifier === PLUGIN_LLM_SHORTHAND
}

async function tryReconcileOfflineDefaultModel(
  deps: BuiltinRpcRegistrationDeps,
  actor: string,
): Promise<void> {
  try {
    const { models: rawModels } = readLiveLlmModels(deps)
    const fallbackModel = rawModels[0]
    const configuredDefaultModel = deps.ctx.config.getSnapshot().data.agent.defaultModel
    if (
      fallbackModel === undefined ||
      rawModels.some((model) => model.id === configuredDefaultModel)
    ) {
      return
    }
    await applyAgentDefaultModel(
      deps,
      fallbackModel.id,
      actor,
      `Auto-reconcile offline defaultModel "${configuredDefaultModel}" to "${fallbackModel.id}"`,
    )
  } catch {
    // Best-effort reconciliation must never fail a successful plugin-llm entry save.
  }
}

function registerPluginEntryCrudRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'plugins',
      method: 'createEntry',
      summary: 'Create a new plugin entry in elysia.config.json with pre-write Zod validation',
      access: RpcAccessLevel.OWNER,
      input: PluginsCreateEntryInputSchema,
      output: ConfigPatchResultOutputSchema,
      handler: async (input, rpcCtx) => {
        const createEntry = requireConfigCrudMethod(deps, 'createEntry')
        const actor = formatWebuiActor(rpcCtx.principal.username)
        const result = await runConfigMutationOrEnrichConflict(deps, () =>
          createEntry({
            expectedRev: input.expectedRev,
            actor,
            summary: input.summary,
            dryRun: input.dryRun,
            entry: input.entry,
          }),
        )
        if (!input.dryRun && isLlmSourcePluginSpecifier(input.entry.plugin)) {
          await tryReconcileOfflineDefaultModel(deps, actor)
        }
        return result
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'updateEntry',
      summary: 'Update an existing plugin entry config or metadata with pre-write Zod validation',
      access: RpcAccessLevel.OWNER,
      input: PluginsUpdateEntryInputSchema,
      output: ConfigPatchResultOutputSchema,
      handler: async (input, rpcCtx) => {
        const updateEntry = requireConfigCrudMethod(deps, 'updateEntry')
        const actor = formatWebuiActor(rpcCtx.principal.username)
        const targetEntryPlugin = deps.ctx.config
          .getSnapshot()
          .data.entries.find((entry) => entry.id === input.entryId)?.plugin
        const restoredConfig =
          input.patch.config !== undefined
            ? (restoreMaskedNode(
                input.patch.config,
                readExistingEntryConfig(deps, input.entryId),
              ) as Readonly<Record<string, unknown>>)
            : undefined
        const result = await runConfigMutationOrEnrichConflict(deps, () =>
          updateEntry({
            expectedRev: input.expectedRev,
            entryId: input.entryId,
            actor,
            summary: input.summary,
            dryRun: input.dryRun,
            patch: {
              ...input.patch,
              ...(restoredConfig !== undefined ? { config: restoredConfig } : {}),
            },
          }),
        )
        if (!input.dryRun && isLlmSourcePluginSpecifier(targetEntryPlugin)) {
          await tryReconcileOfflineDefaultModel(deps, actor)
        }
        return result
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'deleteEntry',
      summary: 'Delete a non-protected plugin entry from elysia.config.json',
      access: RpcAccessLevel.OWNER,
      input: PluginsDeleteEntryInputSchema,
      output: ConfigPatchResultOutputSchema,
      handler: async (input, rpcCtx) => {
        const deleteEntry = requireConfigCrudMethod(deps, 'deleteEntry')
        return runConfigMutationOrEnrichConflict(deps, () =>
          deleteEntry({
            expectedRev: input.expectedRev,
            entryId: input.entryId,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: input.summary,
          }),
        )
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'cloneEntry',
      summary: 'Clone an existing multi-instance plugin entry under a new ID',
      access: RpcAccessLevel.OWNER,
      input: PluginsCloneEntryInputSchema,
      output: ConfigPatchResultOutputSchema,
      handler: async (input, rpcCtx) => {
        const cloneEntry = requireConfigCrudMethod(deps, 'cloneEntry')
        return runConfigMutationOrEnrichConflict(deps, () =>
          cloneEntry({
            expectedRev: input.expectedRev,
            sourceEntryId: input.sourceEntryId,
            newEntryId: input.newEntryId,
            enabled: input.enabled,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: input.summary,
          }),
        )
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'reorderEntries',
      summary: 'Reorder plugin entries deterministically in elysia.config.json',
      access: RpcAccessLevel.OWNER,
      input: PluginsReorderEntriesInputSchema,
      output: ConfigPatchResultOutputSchema,
      handler: async (input, rpcCtx) => {
        const reorderEntries = requireConfigCrudMethod(deps, 'reorderEntries')
        return runConfigMutationOrEnrichConflict(deps, () =>
          reorderEntries({
            expectedRev: input.expectedRev,
            orderedIds: input.orderedEntryIds,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: input.summary,
          }),
        )
      },
    }),
  ]
}

async function removePluginEntriesForUninstall(
  deps: BuiltinRpcRegistrationDeps,
  matchingEntries: readonly { readonly id: string }[],
  packageName: string,
  username: string,
): Promise<string[]> {
  if (matchingEntries.length === 0 || deps.ctx.config.deleteEntry === undefined) {
    return []
  }
  const removedEntryIds: string[] = []
  const actor = formatWebuiActor(username)
  for (const entry of matchingEntries) {
    const currentRev = deps.ctx.config.getSnapshot().rev
    await deps.ctx.config.deleteEntry({
      expectedRev: currentRev,
      entryId: entry.id,
      actor,
      summary: `Remove entry "${entry.id}" prior to uninstalling "${packageName}"`,
    })
    removedEntryIds.push(entry.id)
  }
  return removedEntryIds
}

function registerPluginMarketRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  const rootDir = deps.rootDir ?? process.cwd()
  return [
    deps.registerRpc({
      namespace: 'plugins',
      method: 'marketSearch',
      summary:
        'Search npm directly for official @elysia-ai/plugin-* and community elysia-ai-plugin-* packages',
      access: RpcAccessLevel.OBSERVER,
      input: PluginsMarketSearchInputSchema,
      output: PluginsMarketSearchOutputSchema,
      handler: async (input, rpcCtx) => {
        const installed = await deps.ctx.loader.scanInstalledPlugins()
        const installedVersions = new Map<string, string>(
          installed.map((plugin) => [plugin.packageName, plugin.version]),
        )
        const configuredCounts = new Map<string, number>()
        for (const entry of deps.ctx.config.getSnapshot().data.entries) {
          const count = configuredCounts.get(entry.plugin) ?? 0
          configuredCounts.set(entry.plugin, count + 1)
        }
        const searchResult = await searchNpmPlugins({
          query: input.query,
          category: input.category,
          size: input.size,
          signal: rpcCtx.signal,
          installedVersionsByPackage: installedVersions,
          configuredCountsByPackage: configuredCounts,
        })
        return {
          registry: searchResult.registry,
          items: [...searchResult.items],
          total: searchResult.total,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'marketDetail',
      summary: 'Fetch detailed npm packument metadata and README excerpt for a plugin package',
      access: RpcAccessLevel.OBSERVER,
      input: PluginsMarketDetailInputSchema,
      output: PluginsMarketDetailOutputSchema,
      handler: async (input, rpcCtx) => {
        const installed = await deps.ctx.loader.getInstalledPlugin(input.packageName)
        const result = await fetchNpmPackageDetail(input.packageName, {
          signal: rpcCtx.signal,
          installedVersion: installed?.version,
        })
        return {
          registry: result.registry,
          detail: result.detail as unknown as Readonly<Record<string, unknown>>,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'install',
      summary:
        'Install an Elysia npm plugin package via pnpm with streaming WS logs and rollback guard',
      access: RpcAccessLevel.OWNER,
      input: PluginsInstallInputSchema,
      output: PluginsInstallOutputSchema,
      handler: async (input, rpcCtx) => {
        const result = await installPluginPackage(input.packageSpec, {
          rootDir,
          signal: rpcCtx.signal,
          redactor: deps.redactor,
          onLog: (logEvent) => {
            deps.broadcast?.(WsTopic.PLUGIN_INSTALL_LOG, logEvent)
          },
        })

        let addedEntryId: string | undefined
        if (input.autoAddEntry && deps.ctx.config.createEntry !== undefined) {
          const snapshot = deps.ctx.config.getSnapshot()
          const existingIds = new Set(snapshot.data.entries.map((entry) => entry.id))
          const newEntryId = input.entryId ?? deriveDefaultEntryId(result.packageName, existingIds)
          await deps.ctx.config.createEntry({
            expectedRev: snapshot.rev,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: `Install and add plugin "${result.packageName}"`,
            entry: {
              id: newEntryId,
              plugin: result.packageName,
              enabled: input.enableEntry ?? false,
              config: {},
            },
          })
          addedEntryId = newEntryId
        }

        return {
          jobId: result.jobId,
          packageName: result.packageName,
          ...(result.installedVersion !== undefined
            ? { installedVersion: result.installedVersion }
            : {}),
          registry: result.registry,
          ...(addedEntryId !== undefined ? { addedEntryId } : {}),
          durationMs: result.durationMs,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'uninstall',
      summary: 'Uninstall a non-protected Elysia plugin package via pnpm with streaming WS logs',
      access: RpcAccessLevel.OWNER,
      input: PluginsUninstallInputSchema,
      output: PluginsUninstallOutputSchema,
      handler: async (input, rpcCtx) => {
        const snapshot = deps.ctx.config.getSnapshot()
        const matchingEntries = snapshot.data.entries.filter(
          (entry) => entry.plugin === input.packageName,
        )
        if (matchingEntries.length > 0 && !input.removeEntries) {
          throw createWebuiError({
            code: WebuiErrorCode.CONFLICT,
            message: `插件 "${input.packageName}" 仍有 ${String(matchingEntries.length)} 个配置实例，请先删除实例或勾选"同时移除配置条目"`,
            httpStatus: WebuiHttpStatus.CONFLICT,
          })
        }

        const removedEntryIds = await removePluginEntriesForUninstall(
          deps,
          matchingEntries,
          input.packageName,
          rpcCtx.principal.username,
        )

        const result = await uninstallPluginPackage(input.packageName, {
          rootDir,
          signal: rpcCtx.signal,
          redactor: deps.redactor,
          onLog: (logEvent) => {
            deps.broadcast?.(WsTopic.PLUGIN_INSTALL_LOG, logEvent)
          },
        })
        return {
          jobId: result.jobId,
          packageName: result.packageName,
          removedEntryIds,
          durationMs: result.durationMs,
        }
      },
    }),
  ]
}

interface ConfiguredSourceFallbackMeta {
  readonly displayName?: string
  readonly firstEnabledProtocolId?: string
  readonly modelProtocolIds: ReadonlyMap<string, string>
}

function extractSourceProtocolId(source: Readonly<Record<string, unknown>>): string | undefined {
  if (!Array.isArray(source.protocols)) return undefined
  for (const protocolEntry of source.protocols) {
    if (!isPlainRecord(protocolEntry) || protocolEntry.enabled === false) continue
    const protocolId = readNonEmptyString(protocolEntry.protocolId)
    if (protocolId !== undefined) return normalizeProtocolIdentifier(protocolId)
  }
  return undefined
}

function extractModelProtocolIds(
  source: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, string> {
  const modelProtocolIds = new Map<string, string>()
  if (!Array.isArray(source.models)) return modelProtocolIds
  for (const modelEntry of source.models) {
    if (!isPlainRecord(modelEntry)) continue
    const modelId = readNonEmptyString(modelEntry.id)
    const modelProtocolId = readNonEmptyString(modelEntry.protocolId)
    if (modelId !== undefined && modelProtocolId !== undefined) {
      modelProtocolIds.set(modelId, normalizeProtocolIdentifier(modelProtocolId))
    }
  }
  return modelProtocolIds
}

function buildConfiguredSourceFallbackMap(
  deps: BuiltinRpcRegistrationDeps,
): ReadonlyMap<string, ConfiguredSourceFallbackMeta> {
  const { entries } = readMaskedEntries(deps)
  const llmEntry = findPluginLlmEntry(entries)
  if (llmEntry === undefined) return new Map()
  const { sources } = normalizePluginLlmGatewayConfig(llmEntry.config)
  const fallbackBySourceId = new Map<string, ConfiguredSourceFallbackMeta>()

  for (const source of sources) {
    const sourceId = resolveSourceId(source, llmEntry.id)
    fallbackBySourceId.set(sourceId, {
      displayName: readNonEmptyString(source.displayName),
      firstEnabledProtocolId: extractSourceProtocolId(source),
      modelProtocolIds: extractModelProtocolIds(source),
    })
  }
  return fallbackBySourceId
}

function mapLiveLlmModelItem(
  model: OptionalLlmModelLike,
  providerId: string,
  modelName: string,
  fallbackMeta: ConfiguredSourceFallbackMeta | undefined,
): ControlPlaneLlmModelItem {
  const sourceDisplayName = readNonEmptyString(model.sourceDisplayName) ?? fallbackMeta?.displayName
  const protocolId =
    readNonEmptyString(model.protocolId) ??
    fallbackMeta?.firstEnabledProtocolId ??
    fallbackMeta?.modelProtocolIds.get(modelName)
  const contextWindow = model.capabilities?.contextWindow ?? model.contextWindow
  const maxOutputTokens = model.capabilities?.maxOutputTokens ?? model.maxOutputTokens
  const supportsTools = model.capabilities?.supportsTools ?? model.supportsTools
  const supportsVision = model.capabilities?.supportsVision ?? model.supportsVision
  const supportsReasoning =
    model.capabilities?.supportsThinking ??
    model.capabilities?.supportsReasoning ??
    model.supportsThinking ??
    model.supportsReasoning
  return {
    id: model.id,
    providerId,
    modelName,
    displayName: model.displayName ?? model.name ?? model.id,
    ...(sourceDisplayName !== undefined ? { sourceDisplayName } : {}),
    ...(protocolId !== undefined ? { protocolId } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
  }
}

function listLiveLlmModelsOutput(
  deps: BuiltinRpcRegistrationDeps,
  providerIdFilter: string | undefined,
): {
  readonly defaultModel: string
  readonly configuredDefaultModel: string
  readonly isConfiguredDefaultOnline: boolean
  readonly items: ControlPlaneLlmModelItem[]
} {
  const configuredDefaultModel = deps.ctx.config.getSnapshot().data.agent.defaultModel
  const { models: rawModels } = readLiveLlmModels(deps)
  if (rawModels.length === 0) {
    return {
      defaultModel: configuredDefaultModel,
      configuredDefaultModel,
      isConfiguredDefaultOnline: false,
      items: [],
    }
  }
  const fallbackBySourceId = buildConfiguredSourceFallbackMap(deps)
  const items: ControlPlaneLlmModelItem[] = []
  for (const model of rawModels) {
    const separatorIndex = model.id.indexOf(MODEL_ID_SEPARATOR)
    const providerId =
      model.providerId ??
      (separatorIndex > 0 ? model.id.slice(0, separatorIndex) : FALLBACK_PROVIDER_ID)
    if (providerIdFilter !== undefined && providerId !== providerIdFilter) continue
    const modelName = separatorIndex > 0 ? model.id.slice(separatorIndex + 1) : model.id
    items.push(
      mapLiveLlmModelItem(model, providerId, modelName, fallbackBySourceId.get(providerId)),
    )
  }
  const isConfiguredDefaultOnline = rawModels.some((model) => model.id === configuredDefaultModel)
  const effectiveDefaultModel = isConfiguredDefaultOnline
    ? configuredDefaultModel
    : (items[0]?.id ?? rawModels[0]?.id ?? configuredDefaultModel)
  return {
    defaultModel: effectiveDefaultModel,
    configuredDefaultModel,
    isConfiguredDefaultOnline,
    items,
  }
}

async function executeDiscoverModelsRpc(
  deps: BuiltinRpcRegistrationDeps,
  input: LlmDiscoverModelsInput,
  rpcCtx: RpcRequestContext,
) {
  const isMatrixMode =
    (input.protocols !== undefined && input.protocols.length > 0) ||
    (input.fetchEndpoints !== undefined && input.fetchEndpoints.length > 0) ||
    (input.keys !== undefined && input.keys.length > 0)
  if (isMatrixMode) {
    return executeMatrixModelDiscovery(deps, input, rpcCtx.signal, DISCOVER_MODELS_TIMEOUT_MS)
  }
  if (input.protocol === undefined || input.baseUrl === undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: '请提供 protocol 与 baseUrl，或传入 protocols / fetchEndpoints 进行矩阵探测',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const discovered = await fetchDiscoveredModels(
    deps,
    {
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      organization: input.organization,
      headers: input.headers,
      customProtocol: input.customProtocol,
    },
    rpcCtx.signal,
    DISCOVER_MODELS_TIMEOUT_MS,
  )
  return {
    endpoint: discovered.endpoint,
    items: [...discovered.items],
    ok: true,
    endpointUrl: discovered.endpoint,
    models: discovered.items.map((model) => ({
      id: model.id,
      name: model.displayName,
      protocol: input.protocol,
    })),
  }
}

function registerLlmAndAgentIntrospectionRpcs(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'llm',
      method: 'listModels',
      summary: 'List all currently registered LLM models across active LLM provider plugins',
      access: RpcAccessLevel.OBSERVER,
      input: LlmListModelsInputSchema,
      output: LlmListModelsOutputSchema,
      handler: (input) => listLiveLlmModelsOutput(deps, input.providerId),
    }),
    deps.registerRpc({
      namespace: 'llm',
      method: 'discoverModels',
      summary: '探测模型服务接口以获取可用模型列表（支持多协议与多密钥矩阵发现）',
      access: RpcAccessLevel.OWNER,
      input: LlmDiscoverModelsInputSchema,
      output: LlmDiscoverModelsOutputSchema,
      handler: (input, rpcCtx) => executeDiscoverModelsRpc(deps, input, rpcCtx),
    }),
    deps.registerRpc({
      namespace: 'llm',
      method: 'quickSetup',
      summary: '配置模型源接入并将密钥加密保存至密钥库，按需设为默认模型',
      access: RpcAccessLevel.OWNER,
      input: LlmQuickSetupInputSchema,
      output: LlmQuickSetupOutputSchema,
      handler: (input, rpcCtx) => executeLlmQuickSetup(deps, input, rpcCtx),
    }),
    deps.registerRpc({
      namespace: 'llm',
      method: 'setDefaultModel',
      summary: '将指定可用模型设为默认对话模型并持久化配置',
      access: RpcAccessLevel.OWNER,
      input: LlmSetDefaultModelInputSchema,
      output: LlmSetDefaultModelOutputSchema,
      handler: (input, rpcCtx) => executeLlmSetDefaultModel(deps, input, rpcCtx),
    }),
    deps.registerRpc({
      namespace: 'agent',
      method: 'onboardingStatus',
      summary:
        'Inspect whether database, Agent, LLM service, configured LLM providers, and default model are ready',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: AgentOnboardingStatusOutputSchema,
      handler: () => buildAgentOnboardingStatus(deps),
    }),
    deps.registerRpc({
      namespace: 'agent',
      method: 'listTools',
      summary: 'List all currently registered Agent tools and their risk levels',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: AgentListToolsOutputSchema,
      handler: () => {
        const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
        if (agent === undefined || typeof agent.listTools !== 'function') {
          return { items: [] }
        }
        const items: ControlPlaneAgentToolItem[] = agent.listTools().map((tool) => ({
          name: tool.name,
          description: tool.description ?? '',
          riskLevel: tool.riskLevel ?? DEFAULT_TOOL_RISK_LEVEL,
          isReadOnly: tool.isReadOnly ?? false,
          /* check-capabilities: dynamic */ requiredCapabilities: [
            ...(tool.requiredCapabilities ?? []),
          ],
        }))
        return { items }
      },
    }),
    deps.registerRpc({
      namespace: 'agent',
      method: 'listSkills',
      summary: 'List all currently discovered Agent SKILL.md entries',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: AgentListSkillsOutputSchema,
      handler: () => {
        const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
        if (agent?.skills === undefined || typeof agent.skills.listSkills !== 'function') {
          return { items: [] }
        }
        const items: ControlPlaneAgentSkillItem[] = agent.skills.listSkills().map((skill) => ({
          name: skill.name,
          description: skill.description ?? '',
          ...(skill.sourcePath !== undefined ? { sourcePath: skill.sourcePath } : {}),
        }))
        return { items }
      },
    }),
  ]
}

/**
 * Register all Plugins Hub, Entry CRUD, npm Plugin Market, LLM model discovery,
 * and Agent tools/skills introspection RPC endpoints.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerPluginsHubRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    ...registerPluginCatalogAndDetailRpcs(deps),
    ...registerPluginEntryCrudRpcs(deps),
    ...registerPluginMarketRpcs(deps),
    ...registerLlmAndAgentIntrospectionRpcs(deps),
  ]
}
