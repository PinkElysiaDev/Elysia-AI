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
import { z } from 'zod'
import { RpcAccessLevel, type RpcRequestContext } from '../contracts/rpc.ts'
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
  type ControlPlanePluginEntryView,
  type ControlPlanePluginManifest,
  type ControlPlaneProjectedConfigSchema,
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
const HTTP_SERVER_ERROR_MIN_STATUS = 500
const ENTRY_ID_SUFFIX_START = 2
const ENTRY_ID_SUFFIX_MAX = 1000
const ANTHROPIC_API_VERSION = '2023-06-01'
const MASKED_SECRET_VALUE = '***' as const
const WEBUI_ACTOR_PREFIX = 'webui:'
const LLM_ENTRY_ID_PREFIX = 'llm-'
const FALLBACK_ENTRY_ID = 'plugin'
const UNINSTALLED_MANIFEST_VERSION = '0.0.0'
const UNINSTALLED_VERSION_LABEL = 'uninstalled'
const SECRET_REF_PATTERN = /^\$\{secret:([a-zA-Z0-9._-]+)\}$/
const ENV_REF_PATTERN = /^\$\{env:([a-zA-Z0-9._-]+)\}$/
const LEADING_RELATIVE_SLASH_PATTERN = /^\.?\//
const SAFE_ENTRY_ID_SANITIZER = /[^a-zA-Z0-9._:-]+/g
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/
const PROVIDER_ID_SLUG_SANITIZER = /[^a-z0-9._-]+/g
const SECRET_KEY_SANITIZER = /[^a-zA-Z0-9._-]/g
const PROVIDER_ID_MAX_LENGTH = 32
const ALLOWED_DISCOVER_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1'])
const LLM_OPENAI_PACKAGE_NAME = '@elysia-ai/plugin-llm-openai'
const LLM_ANTHROPIC_PACKAGE_NAME = '@elysia-ai/plugin-llm-anthropic'
const LLM_PACKAGE_PREFIX = '@elysia-ai/plugin-llm-'
const OFFICIAL_OPENAI_HOST = 'api.openai.com'
const OLLAMA_DEFAULT_PORT = '11434'
const ANTHROPIC_PROVIDER_ID = 'anthropic'
const OPENAI_PROVIDER_ID = 'openai'
const OLLAMA_PROVIDER_ID = 'ollama'
const DEFAULT_PROVIDER_SLUG = 'openai-custom'
const DEFAULT_ANTHROPIC_DISPLAY_NAME = 'Anthropic Messages'
const DEFAULT_OPENAI_DISPLAY_NAME = 'OpenAI'
const FALLBACK_PROVIDER_ID = 'default'
const DEFAULT_TOOL_RISK_LEVEL = 'low'
const DEFAULT_OPENAI_QUICK_SETUP_MODEL = 'gpt-4.1'
const DEFAULT_ANTHROPIC_QUICK_SETUP_MODEL = 'claude-sonnet-4-5'
const AGENT_CORE_ENTRY_ID = 'core-agent'
const FALLBACK_SYSTEM_PLUGIN_VERSION = '0.1.0'

type LlmProtocol = 'openai-compatible' | 'anthropic'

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
    description:
      '常驻 HTTP/WS 控制平面、插件中心、实时日志流、可视化配置与审批工作台（零数据库硬依赖）',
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
    description: 'SQLite WAL 与 PostgreSQL 16 双引擎连接管理、12 张核心表迁移与插件表安全守卫',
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
    description:
      '多协议适配总线、跨平台统一身份、国际化、过滤器、RBAC 权限、中间件、指令与持久化调度器',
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
    description:
      '多模型网关路由、ReAct 循环、自动上下文压缩、Skill 门禁、子代理编排与 OS 沙箱执行器',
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
    description:
      '群聊/私聊唤醒触发策略、环境上下文缓冲、突发消息合并、流式回复限流与跨渠道管理员审批中继',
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

const LlmDiscoverModelsInputSchema = z
  .object({
    protocol: z.enum(['openai-compatible', 'anthropic']),
    baseUrl: z.string().min(MIN_NON_EMPTY_LENGTH),
    apiKey: z.string().optional(),
    organization: z.string().optional(),
  })
  .strict()

const LlmQuickSetupInputSchema = z
  .object({
    protocol: z.enum(['openai-compatible', 'anthropic']),
    baseUrl: z.string().min(MIN_NON_EMPTY_LENGTH),
    apiKey: z.string().optional(),
    modelId: z.string().optional(),
    models: z.array(z.string()).optional(),
    providerId: z.string().optional(),
    displayName: z.string().optional(),
    wireApi: z.enum(['responses', 'chat_completions']).optional(),
    setAsDefault: z.boolean().optional(),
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
    items: z.array(
      z
        .object({
          id: z.string(),
          providerId: z.string(),
          modelName: z.string(),
          displayName: z.string(),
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
        })
        .strict(),
    ),
  })
  .strict()

const LlmQuickSetupOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    entryId: z.string(),
    packageName: z.string(),
    providerId: z.string(),
    secretKey: z.string().optional(),
    defaultModel: z.string(),
    availableModels: z.array(z.string()),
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

interface OptionalLlmModelLike {
  readonly id: string
  readonly providerId?: string
  readonly displayName?: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly supportsTools?: boolean
  readonly supportsVision?: boolean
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
  const llm = probeOptionalService<OptionalLlmServiceLike>(deps.ctx, 'llm')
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
  const officialCandidate = `@elysia-ai/plugin-${specifier}`
  if (installedByName.has(officialCandidate)) return officialCandidate
  const communityCandidate = `elysia-ai-plugin-${specifier}`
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
  if (ui.mode === 'schema' || ui.entry === undefined) return undefined
  const cleanEntry = ui.entry.replace(LEADING_RELATIVE_SLASH_PATTERN, '')
  const encodedPackage = encodeURIComponent(packageName)
  if (ui.sandbox === PluginUiSandbox.IFRAME_MCP) {
    return `/apps/${encodedPackage}/${cleanEntry}`
  }
  return `/api/plugin-ui/${encodedPackage}/${cleanEntry}`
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
    const leftSortRank = left.entries.length > 0 ? 0 : 1
    const rightSortRank = right.entries.length > 0 ? 0 : 1
    if (left.isProtected !== right.isProtected) return left.isProtected ? -1 : 1
    if (leftSortRank !== rightSortRank) return leftSortRank - rightSortRank
    if (left.isOfficial !== right.isOfficial) return left.isOfficial ? -1 : 1
    return left.manifest.displayName.localeCompare(right.manifest.displayName)
  })

  return { rev, schemaVersion, items: Object.freeze(summaries) }
}

async function findCatalogPluginItem(
  deps: BuiltinRpcRegistrationDeps,
  items: readonly ControlPlaneInstalledPluginSummary[],
  pluginOrEntryId: string,
): Promise<{
  readonly item: ControlPlaneInstalledPluginSummary
  readonly selectedEntryId?: string
} | null> {
  const directMatch = items.find((item) => item.packageName === pluginOrEntryId)
  if (directMatch !== undefined) return { item: directMatch }

  for (const item of items) {
    const entry = item.entries.find((candidate) => candidate.id === pluginOrEntryId)
    if (entry !== undefined) return { item, selectedEntryId: entry.id }
  }

  const installed = await deps.ctx.loader.getInstalledPlugin(pluginOrEntryId)
  if (installed === null) return null
  const installedMatch = items.find((item) => item.packageName === installed.packageName)
  return installedMatch !== undefined ? { item: installedMatch } : null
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
    (value.source === 'secret' || value.source === 'env' || value.source === 'plaintext')
  )
}

function readExistingEntryConfig(
  deps: BuiltinRpcRegistrationDeps,
  entryId: string,
): Readonly<Record<string, unknown>> {
  const entries = deps.ctx.config.getSnapshot().data.entries
  const matched = entries.find((item) => item.id === entryId)
  return matched && isPlainRecord(matched.config) ? matched.config : {}
}

function restoreMaskedNode(incoming: unknown, existingRaw: unknown): unknown {
  if (isMaskedSecretDescriptor(incoming)) {
    if (incoming.source === 'secret' && typeof incoming.ref === 'string') {
      return `\${secret:${incoming.ref}}`
    }
    if (incoming.source === 'env' && typeof incoming.ref === 'string') {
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
    return incoming.map((item, idx) => restoreMaskedNode(item, existingArray[idx]))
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
    .replace(/^@elysia-ai\/plugin-/, '')
    .replace(/^@[^/]+\/elysia-ai-plugin-/, '')
    .replace(/^elysia-ai-plugin-/, '')
    .replace(SAFE_ENTRY_ID_SANITIZER, '-')
    .replace(/^-+|-+$/g, '')
  const baseId = stripped.length > 0 ? stripped : FALLBACK_ENTRY_ID
  return buildUniqueEntryId(baseId, existingIds)
}

function resolveMaybeSecretApiKey(
  deps: BuiltinRpcRegistrationDeps,
  rawApiKey: string | undefined,
): string | undefined {
  const trimmed = rawApiKey?.trim() ?? ''
  if (trimmed.length === 0) return undefined
  const secretMatch = SECRET_REF_PATTERN.exec(trimmed)
  if (secretMatch?.[1] !== undefined) {
    const resolved = deps.ctx.config.getSecret(secretMatch[1])
    if (resolved === undefined) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `密钥库中未找到引用的密钥 "${secretMatch[1]}"，请先保存密钥后再拉取模型列表`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    return resolved
  }
  return trimmed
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

function normalizeDiscoverModelsEndpoint(protocol: LlmProtocol, rawBaseUrl: string): string {
  const parsedUrl = parseHttpBaseUrl(rawBaseUrl)
  const cleanBase = parsedUrl.toString().replace(/\/+$/, '')
  if (protocol === 'anthropic') {
    return cleanBase.endsWith('/v1') ? `${cleanBase}/models` : `${cleanBase}/v1/models`
  }
  return `${cleanBase}/models`
}

async function readBoundedTextResponse(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) return await response.text()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel('Response exceeds max size').catch(() => undefined)
        throw createWebuiError({
          code: WebuiErrorCode.INTERNAL_ERROR,
          message: '上游模型列表响应体积超过安全上限 (2 MiB)',
          httpStatus: WebuiHttpStatus.BAD_GATEWAY,
        })
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function extractRawModelList(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isPlainRecord(payload)) return []
  if (Array.isArray(payload.data)) return payload.data
  if (Array.isArray(payload.models)) return payload.models
  return []
}

function parseDiscoveredModelsPayload(
  payload: unknown,
): readonly ControlPlaneDiscoveredModelItem[] {
  const rawList = extractRawModelList(payload)
  const items: ControlPlaneDiscoveredModelItem[] = []
  const seen = new Set<string>()
  for (const entry of rawList) {
    if (!isPlainRecord(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    const displayName =
      typeof entry.display_name === 'string' && entry.display_name.trim().length > 0
        ? entry.display_name.trim()
        : id
    items.push(
      Object.freeze({
        id,
        displayName,
        ...(typeof entry.owned_by === 'string' ? { ownedBy: entry.owned_by } : {}),
        ...(typeof entry.created === 'number' ? { created: entry.created } : {}),
      }),
    )
  }
  items.sort((left, right) => left.id.localeCompare(right.id))
  return Object.freeze(items)
}

async function fetchDiscoveredModels(
  deps: BuiltinRpcRegistrationDeps,
  input: {
    readonly protocol: LlmProtocol
    readonly baseUrl: string
    readonly apiKey?: string
    readonly organization?: string
  },
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<{
  readonly endpoint: string
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
}> {
  const endpoint = normalizeDiscoverModelsEndpoint(input.protocol, input.baseUrl)
  const resolvedKey = resolveMaybeSecretApiKey(deps, input.apiKey)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (input.protocol === 'anthropic') {
    headers['anthropic-version'] = ANTHROPIC_API_VERSION
    if (resolvedKey !== undefined) headers['x-api-key'] = resolvedKey
  } else {
    if (resolvedKey !== undefined) headers.Authorization = `Bearer ${resolvedKey}`
    if (input.organization !== undefined && input.organization.trim().length > 0) {
      headers['OpenAI-Organization'] = input.organization.trim()
    }
  }

  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)])
  let response: Response
  try {
    response = await fetch(endpoint, { method: 'GET', headers, signal })
  } catch (error: unknown) {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `连接模型服务失败（${endpoint}）：${deps.redactor.redactString(error instanceof Error ? error.message : String(error))}`,
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `拉取模型列表失败（HTTP ${String(response.status)}）`,
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
      retryable: response.status >= HTTP_SERVER_ERROR_MIN_STATUS,
    })
  }
  const text = await readBoundedTextResponse(response, DISCOVER_MODELS_MAX_BYTES)
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: '上游模型接口返回的不是合法 JSON 数据',
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
    })
  }
  return {
    endpoint,
    items: parseDiscoveredModelsPayload(parsed),
  }
}

function hasConfiguredApiKeyValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  return isMaskedSecretDescriptor(value)
}

function isLlmProviderPackage(
  canonicalPackageName: string,
  installedByName: ReadonlyMap<string, InstalledPluginRecord>,
): boolean {
  if (canonicalPackageName.startsWith(LLM_PACKAGE_PREFIX)) return true
  return installedByName.get(canonicalPackageName)?.manifest.category === PluginCategory.LLM
}

function sanitizeProviderIdSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(PROVIDER_ID_SLUG_SANITIZER, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, PROVIDER_ID_MAX_LENGTH)
  return PROVIDER_ID_PATTERN.test(cleaned) ? cleaned : ''
}

function deriveQuickSetupProviderId(
  protocol: LlmProtocol,
  parsedUrl: URL,
  explicitProviderId: string | undefined,
): string {
  if (explicitProviderId !== undefined && explicitProviderId.trim().length > 0) {
    const slug = sanitizeProviderIdSlug(explicitProviderId)
    if (slug.length === 0) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `providerId "${explicitProviderId}" 格式无效，仅支持小写字母、数字及 ._-`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    return slug
  }
  if (protocol === 'anthropic') return ANTHROPIC_PROVIDER_ID
  const hostname = parsedUrl.hostname.toLowerCase()
  if (hostname === OFFICIAL_OPENAI_HOST) return OPENAI_PROVIDER_ID
  if (LOOPBACK_HOSTNAMES.has(hostname) && parsedUrl.port === OLLAMA_DEFAULT_PORT) {
    return OLLAMA_PROVIDER_ID
  }
  const strippedHost = hostname.replace(/^(?:api|www)\./, '')
  const primaryLabel = strippedHost.split('.')[0] ?? ''
  return sanitizeProviderIdSlug(primaryLabel) || DEFAULT_PROVIDER_SLUG
}

function resolveQuickSetupDisplayName(
  protocol: LlmProtocol,
  providerId: string,
  explicitDisplayName: string | undefined,
): string {
  const trimmed = explicitDisplayName?.trim()
  if (trimmed !== undefined && trimmed.length > 0) return trimmed
  if (protocol === 'anthropic' && providerId === ANTHROPIC_PROVIDER_ID) {
    return DEFAULT_ANTHROPIC_DISPLAY_NAME
  }
  if (providerId === OPENAI_PROVIDER_ID) return DEFAULT_OPENAI_DISPLAY_NAME
  return providerId
}

function getDefaultQuickSetupModel(protocol: LlmProtocol): string {
  return protocol === 'anthropic'
    ? DEFAULT_ANTHROPIC_QUICK_SETUP_MODEL
    : DEFAULT_OPENAI_QUICK_SETUP_MODEL
}

function normalizeQuickSetupModelList(
  providerId: string,
  explicitModels: readonly string[] | undefined,
  explicitModelId: string | undefined,
): string[] {
  const prefix = `${providerId}/`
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
  input: {
    readonly protocol: LlmProtocol
    readonly baseUrl: string
    readonly modelId?: string
    readonly models?: readonly string[]
  },
  providerId: string,
  discoveryApiKey: string | undefined,
  parentSignal: AbortSignal,
): Promise<readonly [string, ...string[]]> {
  const explicit = normalizeQuickSetupModelList(providerId, input.models, input.modelId)
  if (explicit.length > 0) return explicit as [string, ...string[]]

  try {
    const discovered = await fetchDiscoveredModels(
      deps,
      { protocol: input.protocol, baseUrl: input.baseUrl, apiKey: discoveryApiKey },
      parentSignal,
      QUICK_SETUP_DISCOVER_TIMEOUT_MS,
    )
    const discoveredIds = normalizeQuickSetupModelList(
      providerId,
      discovered.items.slice(0, QUICK_SETUP_MAX_DISCOVERED_MODELS).map((item) => item.id),
      undefined,
    )
    if (discoveredIds.length > 0) return discoveredIds as [string, ...string[]]
  } catch {
    // Fall back to a well-known default model so gateways disabling GET /models still succeed.
  }

  return [getDefaultQuickSetupModel(input.protocol)]
}

async function resolveQuickSetupApiKeyRef(
  deps: BuiltinRpcRegistrationDeps,
  protocol: LlmProtocol,
  rawApiKey: string | undefined,
  providerId: string,
  existingConfig: Readonly<Record<string, unknown>> | undefined,
): Promise<{
  readonly apiKeyRef?: string
  readonly secretKey?: string
  readonly discoveryApiKey?: string
}> {
  const trimmedApiKey = rawApiKey?.trim() ?? ''
  if (trimmedApiKey.length > 0) {
    const isSecretRef = SECRET_REF_PATTERN.test(trimmedApiKey)
    if (isSecretRef || ENV_REF_PATTERN.test(trimmedApiKey)) {
      return {
        apiKeyRef: trimmedApiKey,
        ...(isSecretRef ? { discoveryApiKey: trimmedApiKey } : {}),
      }
    }
    const secretKey = `llm_${providerId.replace(SECRET_KEY_SANITIZER, '_')}_api_key`
    await deps.ctx.config.setSecret(secretKey, trimmedApiKey)
    deps.redactor.register(trimmedApiKey)
    return {
      apiKeyRef: `\${secret:${secretKey}}`,
      secretKey,
      discoveryApiKey: trimmedApiKey,
    }
  }

  const existingApiKey =
    typeof existingConfig?.apiKey === 'string' && existingConfig.apiKey.trim().length > 0
      ? existingConfig.apiKey.trim()
      : undefined
  if (protocol === 'anthropic' && existingApiKey === undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: 'Anthropic 提供方需要填写 API Key（或先在密钥库中配置）',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return {
    discoveryApiKey:
      existingApiKey !== undefined && SECRET_REF_PATTERN.test(existingApiKey)
        ? existingApiKey
        : undefined,
  }
}

function findExistingQuickSetupEntry(
  entries: readonly {
    readonly id: string
    readonly plugin: string
    readonly config?: unknown
  }[],
  packageName: string,
  providerId: string,
  preferredEntryId: string,
): { readonly id: string; readonly config?: Readonly<Record<string, unknown>> } | undefined {
  const matched = entries.find(
    (entry) =>
      entry.plugin === packageName &&
      ((isPlainRecord(entry.config) && entry.config.providerId === providerId) ||
        entry.id === preferredEntryId),
  )
  if (matched === undefined) return undefined
  return {
    id: matched.id,
    config: isPlainRecord(matched.config) ? matched.config : undefined,
  }
}

function buildQuickSetupProviderConfig(options: {
  readonly existingConfig?: Readonly<Record<string, unknown>>
  readonly protocol: LlmProtocol
  readonly parsedUrl: URL
  readonly normalizedBaseUrl: string
  readonly providerId: string
  readonly displayName: string
  readonly modelNames: readonly string[]
  readonly apiKeyRef?: string
  readonly wireApi?: 'responses' | 'chat_completions'
}): Record<string, unknown> {
  const defaultWireApi =
    options.parsedUrl.hostname.toLowerCase() === OFFICIAL_OPENAI_HOST
      ? 'responses'
      : 'chat_completions'
  return {
    ...(options.existingConfig ?? {}),
    providerId: options.providerId,
    displayName: options.displayName,
    baseUrl: options.normalizedBaseUrl,
    models: [...options.modelNames],
    ...(options.apiKeyRef !== undefined ? { apiKey: options.apiKeyRef } : {}),
    ...(options.protocol === 'openai-compatible'
      ? { wireApi: options.wireApi ?? defaultWireApi }
      : {}),
  }
}

async function upsertQuickSetupProviderEntry(
  deps: BuiltinRpcRegistrationDeps,
  options: {
    readonly existingEntryId?: string
    readonly preferredEntryId: string
    readonly packageName: string
    readonly providerId: string
    readonly providerConfig: Readonly<Record<string, unknown>>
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
      summary: `Quick-setup update LLM provider "${options.providerId}"`,
      patch: { enabled: true, config: options.providerConfig },
    })
    return { entryId: options.existingEntryId, rev: updateResult.rev }
  }

  const existingIds = new Set(latestSnapshot.data.entries.map((entry) => entry.id))
  const entryId = buildUniqueEntryId(options.preferredEntryId, existingIds)
  const createEntry = requireConfigCrudMethod(deps, 'createEntry')
  const createResult = await createEntry({
    expectedRev: latestSnapshot.rev,
    actor: options.actor,
    summary: `Quick-setup create LLM provider "${options.providerId}"`,
    entry: {
      id: entryId,
      plugin: options.packageName,
      enabled: true,
      config: options.providerConfig,
    },
  })
  return { entryId, rev: createResult.rev }
}

async function applyQuickSetupDefaultModel(
  deps: BuiltinRpcRegistrationDeps,
  fullModelId: string,
  actor: string,
): Promise<number> {
  const snapshot = deps.ctx.config.getSnapshot()
  const summary = `Set default Agent model to "${fullModelId}" via quick setup`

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
    const updateEntry = requireConfigCrudMethod(deps, 'updateEntry')
    const baseConfig = isPlainRecord(agentEntry.config) ? agentEntry.config : {}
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

async function executeLlmQuickSetup(
  deps: BuiltinRpcRegistrationDeps,
  input: LlmQuickSetupInput,
  rpcCtx: RpcRequestContext,
): Promise<LlmQuickSetupOutput> {
  const parsedUrl = parseHttpBaseUrl(input.baseUrl)
  const normalizedBaseUrl = input.baseUrl.trim().replace(/\/+$/, '')
  const providerId = deriveQuickSetupProviderId(input.protocol, parsedUrl, input.providerId)
  const packageName =
    input.protocol === 'anthropic' ? LLM_ANTHROPIC_PACKAGE_NAME : LLM_OPENAI_PACKAGE_NAME
  const displayName = resolveQuickSetupDisplayName(input.protocol, providerId, input.displayName)
  const preferredEntryId = `${LLM_ENTRY_ID_PREFIX}${providerId}`

  const existingEntry = findExistingQuickSetupEntry(
    deps.ctx.config.getSnapshot().data.entries,
    packageName,
    providerId,
    preferredEntryId,
  )
  const { apiKeyRef, secretKey, discoveryApiKey } = await resolveQuickSetupApiKeyRef(
    deps,
    input.protocol,
    input.apiKey,
    providerId,
    existingEntry?.config,
  )
  const modelNames = await resolveQuickSetupModels(
    deps,
    input,
    providerId,
    discoveryApiKey,
    rpcCtx.signal,
  )
  const providerConfig = buildQuickSetupProviderConfig({
    existingConfig: existingEntry?.config,
    protocol: input.protocol,
    parsedUrl,
    normalizedBaseUrl,
    providerId,
    displayName,
    modelNames,
    apiKeyRef,
    wireApi: input.wireApi,
  })

  const actor = formatWebuiActor(rpcCtx.principal.username)
  const upserted = await upsertQuickSetupProviderEntry(deps, {
    existingEntryId: existingEntry?.id,
    preferredEntryId,
    packageName,
    providerId,
    providerConfig,
    actor,
  })

  const shouldSetAsDefault = input.setAsDefault !== false
  const fullModelId = `${providerId}/${modelNames[0]}`
  const rev = shouldSetAsDefault
    ? await applyQuickSetupDefaultModel(deps, fullModelId, actor)
    : upserted.rev

  const { models: liveModels } = readLiveLlmModels(deps)
  const availableModels =
    liveModels.length > 0
      ? liveModels.map((model) => model.id)
      : modelNames.map((modelName) => `${providerId}/${modelName}`)
  const effectiveDefaultModel = shouldSetAsDefault
    ? fullModelId
    : deps.ctx.config.getSnapshot().data.agent.defaultModel

  return {
    rev,
    entryId: upserted.entryId,
    packageName,
    providerId,
    ...(secretKey !== undefined ? { secretKey } : {}),
    defaultModel: effectiveDefaultModel,
    availableModels,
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
    const entryConfig = isPlainRecord(entry.config) ? entry.config : {}
    const providerId =
      typeof entryConfig.providerId === 'string' && entryConfig.providerId.trim().length > 0
        ? entryConfig.providerId.trim()
        : entry.id
    const displayName =
      typeof entryConfig.displayName === 'string' && entryConfig.displayName.trim().length > 0
        ? entryConfig.displayName.trim()
        : providerId
    configuredProviders.push({
      entryId: entry.id,
      packageName: canonicalName,
      providerId,
      displayName,
      enabled: entry.enabled,
      status: resolveEntryFiberStatus(entry.enabled, runtimeById.get(entry.id)),
      hasApiKey: hasConfiguredApiKeyValue(entryConfig.apiKey),
    })
  }
  return configuredProviders
}

async function buildAgentOnboardingStatus(
  deps: BuiltinRpcRegistrationDeps,
): Promise<AgentOnboardingStatusOutput> {
  const { schemaVersion, entries } = readMaskedEntries(deps)
  const { installedByName, runtimeById } = await loadPluginRuntimeIndex(deps)
  const configuredProviders = collectConfiguredLlmProviders(entries, installedByName, runtimeById)

  const hasDb = probeOptionalService(deps.ctx, 'db') !== undefined
  const hasAgent = probeOptionalService(deps.ctx, 'agent') !== undefined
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
        const keyword = input.keyword?.trim().toLowerCase() ?? ''
        const filtered = items.filter((item) => {
          if (input.category !== undefined && item.manifest.category !== input.category)
            return false
          if (input.onlyConfigured && item.entries.length === 0) return false
          if (keyword.length > 0) {
            const haystack = [
              item.packageName,
              item.manifest.displayName,
              item.description,
              ...item.entries.map((entry) => entry.id),
            ]
              .join(' ')
              .toLowerCase()
            if (!haystack.includes(keyword)) return false
          }
          return true
        })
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

        const { item: matchedItem } = matched
        const projectedSchema = await resolveProjectedSchemaWithFallback(
          deps,
          matchedItem.packageName,
        )
        const customConfigEntryUrl = resolveCustomConfigEntryUrl(
          matchedItem.packageName,
          matchedItem.manifest,
        )
        const effectiveSelectedEntryId = matched.selectedEntryId ?? matchedItem.entries[0]?.id

        return {
          rev,
          packageName: matchedItem.packageName,
          version: matchedItem.version,
          description: matchedItem.description,
          isInstalled: matchedItem.isInstalled,
          isOfficial: matchedItem.isOfficial,
          isProtected: matchedItem.isProtected,
          manifest: matchedItem.manifest as unknown as Readonly<Record<string, unknown>>,
          ...(matchedItem.iconDataUrl !== undefined
            ? { iconDataUrl: matchedItem.iconDataUrl }
            : {}),
          entries: [...matchedItem.entries],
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
        return runConfigMutationOrEnrichConflict(deps, () =>
          createEntry({
            expectedRev: input.expectedRev,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: input.summary,
            dryRun: input.dryRun,
            entry: input.entry,
          }),
        )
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
        const restoredConfig =
          input.patch.config !== undefined
            ? (restoreMaskedNode(
                input.patch.config,
                readExistingEntryConfig(deps, input.entryId),
              ) as Readonly<Record<string, unknown>>)
            : undefined
        return runConfigMutationOrEnrichConflict(deps, () =>
          updateEntry({
            expectedRev: input.expectedRev,
            entryId: input.entryId,
            actor: formatWebuiActor(rpcCtx.principal.username),
            summary: input.summary,
            dryRun: input.dryRun,
            patch: {
              ...input.patch,
              ...(restoredConfig !== undefined ? { config: restoredConfig } : {}),
            },
          }),
        )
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
          installed.map((item) => [item.packageName, item.version]),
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

        const removedEntryIds: string[] = []
        if (matchingEntries.length > 0 && deps.ctx.config.deleteEntry !== undefined) {
          for (const entry of matchingEntries) {
            const currentRev = deps.ctx.config.getSnapshot().rev
            await deps.ctx.config.deleteEntry({
              expectedRev: currentRev,
              entryId: entry.id,
              actor: formatWebuiActor(rpcCtx.principal.username),
              summary: `Remove entry "${entry.id}" prior to uninstalling "${input.packageName}"`,
            })
            removedEntryIds.push(entry.id)
          }
        }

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
      handler: (input) => {
        const defaultModel = deps.ctx.config.getSnapshot().data.agent.defaultModel
        const { models: rawModels } = readLiveLlmModels(deps)
        if (rawModels.length === 0) {
          return { defaultModel, items: [] }
        }
        const items: ControlPlaneLlmModelItem[] = []
        for (const model of rawModels) {
          const slashIdx = model.id.indexOf('/')
          const providerId =
            model.providerId ?? (slashIdx > 0 ? model.id.slice(0, slashIdx) : FALLBACK_PROVIDER_ID)
          if (input.providerId !== undefined && providerId !== input.providerId) continue
          const modelName = slashIdx > 0 ? model.id.slice(slashIdx + 1) : model.id
          items.push({
            id: model.id,
            providerId,
            modelName,
            displayName: model.displayName ?? model.name ?? model.id,
            ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
            ...(model.maxOutputTokens !== undefined
              ? { maxOutputTokens: model.maxOutputTokens }
              : {}),
            ...(model.supportsTools !== undefined ? { supportsTools: model.supportsTools } : {}),
            ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
            ...(model.supportsReasoning !== undefined
              ? { supportsReasoning: model.supportsReasoning }
              : {}),
          })
        }
        return { defaultModel, items }
      },
    }),
    deps.registerRpc({
      namespace: 'llm',
      method: 'discoverModels',
      summary: 'Probe an OpenAI-compatible or Anthropic endpoint to discover available model IDs',
      access: RpcAccessLevel.OWNER,
      input: LlmDiscoverModelsInputSchema,
      output: LlmDiscoverModelsOutputSchema,
      handler: async (input, rpcCtx) => {
        const discovered = await fetchDiscoveredModels(
          deps,
          input,
          rpcCtx.signal,
          DISCOVER_MODELS_TIMEOUT_MS,
        )
        return {
          endpoint: discovered.endpoint,
          items: [...discovered.items],
        }
      },
    }),
    deps.registerRpc({
      namespace: 'llm',
      method: 'quickSetup',
      summary:
        'Configure an OpenAI-compatible or Anthropic LLM provider entry, store API key in Secret Vault, and optionally set the default Agent model',
      access: RpcAccessLevel.OWNER,
      input: LlmQuickSetupInputSchema,
      output: LlmQuickSetupOutputSchema,
      handler: (input, rpcCtx) => executeLlmQuickSetup(deps, input, rpcCtx),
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
        const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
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
        const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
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
