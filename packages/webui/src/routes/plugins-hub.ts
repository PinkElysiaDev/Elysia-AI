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
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlaneAgentSkillItem,
  type ControlPlaneAgentToolItem,
  type ControlPlaneDiscoveredModelItem,
  type ControlPlaneEntryRecord,
  type ControlPlaneInstalledPluginSummary,
  type ControlPlaneLlmModelItem,
  type ControlPlanePluginEntryView,
  type ControlPlanePluginManifest,
  type ControlPlaneProjectedConfigSchema,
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
const DISCOVER_MODELS_MAX_BYTES = 2 * 1024 * 1024
const ANTHROPIC_API_VERSION = '2023-06-01'
const SECRET_REF_PATTERN = /^\$\{secret:([a-zA-Z0-9._-]+)\}$/
const SAFE_ENTRY_ID_SANITIZER = /[^a-zA-Z0-9._:-]+/g
const ALLOWED_DISCOVER_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])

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

// Output schemas for newly added RPCs (validated strictly at response boundary).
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

interface OptionalLlmServiceLike {
  listModels(): readonly {
    readonly id: string
    readonly providerId?: string
    readonly displayName?: string
    readonly name?: string
    readonly contextWindow?: number
    readonly maxOutputTokens?: number
    readonly supportsTools?: boolean
    readonly supportsVision?: boolean
    readonly supportsReasoning?: boolean
  }[]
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

function readMaskedEntries(deps: BuiltinRpcRegistrationDeps): {
  readonly rev: number
  readonly schemaVersion: 1 | 2
  readonly entries: readonly MaskedEntryLike[]
} {
  const masked = deps.ctx.config.getMaskedSnapshot()
  const rawEntries = Array.isArray(masked.data.entries)
    ? (masked.data.entries as readonly MaskedEntryLike[])
    : []
  const schemaVersion = masked.data.schemaVersion === 1 ? 1 : 2
  return { rev: masked.rev, schemaVersion, entries: rawEntries }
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
    status: runtime?.status ?? (entry.enabled ? FiberStatus.PENDING : FiberStatus.DISPOSED),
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
  const cleanEntry = ui.entry.replace(/^\.?\//, '')
  const encodedPkg = encodeURIComponent(packageName)
  if (ui.sandbox === PluginUiSandbox.IFRAME_MCP) {
    return `/apps/${encodedPkg}/${cleanEntry}`
  }
  return `/api/plugin-ui/${encodedPkg}/${cleanEntry}`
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

function buildSyntheticUninstalledSummary(
  packageName: string,
  entries: readonly ControlPlanePluginEntryView[],
): ControlPlaneInstalledPluginSummary {
  const manifest = parseElysiaPluginManifest({
    name: packageName,
    version: '0.0.0',
  }) as ControlPlanePluginManifest
  return Object.freeze({
    packageName,
    version: 'uninstalled',
    description: manifest.description,
    isInstalled: false,
    isOfficial: isOfficialPluginPackageName(packageName),
    isProtected: isProtectedPluginPackage(packageName, manifest),
    manifest,
    entries: Object.freeze(entries),
  })
}

async function buildPluginCatalogItems(deps: BuiltinRpcRegistrationDeps): Promise<{
  readonly rev: number
  readonly schemaVersion: 1 | 2
  readonly items: readonly ControlPlaneInstalledPluginSummary[]
}> {
  const { rev, schemaVersion, entries } = readMaskedEntries(deps)
  const installedRecords = await deps.ctx.loader.scanInstalledPlugins()
  const installedByName = new Map<string, InstalledPluginRecord>(
    installedRecords.map((record) => [record.packageName, record]),
  )
  const runtimeRecords = deps.ctx.loader.listEntries({ limit: MAX_CATALOG_ENTRIES_LIMIT }).items
  const runtimeById = new Map<string, ControlPlaneEntryRecord>(
    runtimeRecords.map((record) => [record.id, record]),
  )

  const entriesByPackage = new Map<string, ControlPlanePluginEntryView[]>()
  for (const entry of entries) {
    const canonicalName = canonicalizeEntryPluginName(entry.plugin, installedByName)
    const bucket = entriesByPackage.get(canonicalName) ?? []
    bucket.push(buildEntryView(entry, runtimeById))
    entriesByPackage.set(canonicalName, bucket)
  }

  const summaries: ControlPlaneInstalledPluginSummary[] = []
  const emittedPackages = new Set<string>()

  for (const record of installedRecords) {
    emittedPackages.add(record.packageName)
    const matchedEntries = entriesByPackage.get(record.packageName) ?? []
    summaries.push(
      Object.freeze({
        packageName: record.packageName,
        version: record.version,
        description: record.manifest.description,
        isInstalled: true,
        isOfficial: isOfficialPluginPackageName(record.packageName),
        isProtected: isProtectedPluginPackage(record.packageName, record.manifest),
        manifest: record.manifest as ControlPlanePluginManifest,
        ...(record.iconDataUrl !== undefined ? { iconDataUrl: record.iconDataUrl } : {}),
        entries: Object.freeze(matchedEntries),
      }),
    )
  }

  for (const [packageName, orphanEntries] of entriesByPackage.entries()) {
    if (emittedPackages.has(packageName)) continue
    summaries.push(buildSyntheticUninstalledSummary(packageName, orphanEntries))
  }

  summaries.sort((left, right) => {
    const leftConfigured = left.entries.length > 0 ? 0 : 1
    const rightConfigured = right.entries.length > 0 ? 0 : 1
    if (left.isProtected !== right.isProtected) return left.isProtected ? -1 : 1
    if (leftConfigured !== rightConfigured) return leftConfigured - rightConfigured
    if (left.isOfficial !== right.isOfficial) return left.isOfficial ? -1 : 1
    return left.manifest.displayName.localeCompare(right.manifest.displayName)
  })

  return { rev, schemaVersion, items: Object.freeze(summaries) }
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

function deriveDefaultEntryId(packageName: string, existingIds: ReadonlySet<string>): string {
  const stripped = packageName
    .replace(/^@elysia-ai\/plugin-/, '')
    .replace(/^@[^/]+\/elysia-ai-plugin-/, '')
    .replace(/^elysia-ai-plugin-/, '')
    .replace(SAFE_ENTRY_ID_SANITIZER, '-')
    .replace(/^-+|-+$/g, '')
  const baseId = stripped.length > 0 ? stripped : 'plugin'
  if (!existingIds.has(baseId)) return baseId
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${baseId}-${String(suffix)}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${baseId}-${String(Date.now())}`
}

function resolveMaybeSecretApiKey(
  deps: BuiltinRpcRegistrationDeps,
  rawApiKey: string | undefined,
): string | undefined {
  if (rawApiKey === undefined) return undefined
  const trimmed = rawApiKey.trim()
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

function normalizeDiscoverModelsEndpoint(
  protocol: 'openai-compatible' | 'anthropic',
  rawBaseUrl: string,
): string {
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
      message: `仅支持 http:// 或 https:// 协议的模型接口地址`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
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

function parseDiscoveredModelsPayload(
  payload: unknown,
): readonly ControlPlaneDiscoveredModelItem[] {
  const record =
    payload !== null && typeof payload === 'object'
      ? (payload as Readonly<Record<string, unknown>>)
      : {}
  const rawList = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : Array.isArray(payload)
        ? payload
        : []

  const items: ControlPlaneDiscoveredModelItem[] = []
  const seen = new Set<string>()
  for (const entry of rawList) {
    if (entry === null || typeof entry !== 'object') continue
    const obj = entry as Readonly<Record<string, unknown>>
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    const displayName =
      typeof obj.display_name === 'string' && obj.display_name.trim().length > 0
        ? obj.display_name.trim()
        : id
    items.push(
      Object.freeze({
        id,
        displayName,
        ...(typeof obj.owned_by === 'string' ? { ownedBy: obj.owned_by } : {}),
        ...(typeof obj.created === 'number' ? { created: obj.created } : {}),
      }),
    )
  }
  items.sort((a, b) => a.id.localeCompare(b.id))
  return Object.freeze(items)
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
        let matchedItem = items.find((item) => item.packageName === input.pluginOrEntryId)
        let selectedEntryId: string | undefined

        if (matchedItem === undefined) {
          for (const item of items) {
            const entry = item.entries.find((candidate) => candidate.id === input.pluginOrEntryId)
            if (entry !== undefined) {
              matchedItem = item
              selectedEntryId = entry.id
              break
            }
          }
        }
        if (matchedItem === undefined) {
          const installed = await deps.ctx.loader.getInstalledPlugin(input.pluginOrEntryId)
          if (installed !== null) {
            matchedItem = items.find((item) => item.packageName === installed.packageName)
          }
        }
        if (matchedItem === undefined) {
          throw createWebuiError({
            code: WebuiErrorCode.NOT_FOUND,
            message: `未找到插件或配置实例 "${input.pluginOrEntryId}"`,
            httpStatus: WebuiHttpStatus.NOT_FOUND,
          })
        }

        const projectedSchema = await resolveProjectedSchemaWithFallback(
          deps,
          matchedItem.packageName,
        )
        const customConfigEntryUrl = resolveCustomConfigEntryUrl(
          matchedItem.packageName,
          matchedItem.manifest,
        )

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
          ...(selectedEntryId !== undefined
            ? { selectedEntryId }
            : matchedItem.entries[0] !== undefined
              ? { selectedEntryId: matchedItem.entries[0].id }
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

const MASKED_SECRET_VALUE = '***' as const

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
    const existingObj = isPlainRecord(existingRaw) ? existingRaw : {}
    const restored: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(incoming)) {
      restored[key] = restoreMaskedNode(val, existingObj[key])
    }
    return restored
  }
  return incoming
}

function requireConfigCrudMethod<
  TKey extends 'createEntry' | 'updateEntry' | 'deleteEntry' | 'cloneEntry' | 'reorderEntries',
>(deps: BuiltinRpcRegistrationDeps, methodName: TKey): NonNullable<ConfigService[TKey]> {
  const fn = deps.ctx.config[methodName]
  if (typeof fn !== 'function') {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `ConfigService does not support ${methodName}()`,
      httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
    })
  }
  return (fn as (...args: unknown[]) => unknown).bind(deps.ctx.config) as NonNullable<
    ConfigService[TKey]
  >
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
            actor: `webui:${rpcCtx.principal.username}`,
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
            actor: `webui:${rpcCtx.principal.username}`,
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
            actor: `webui:${rpcCtx.principal.username}`,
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
            actor: `webui:${rpcCtx.principal.username}`,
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
            actor: `webui:${rpcCtx.principal.username}`,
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
        const searchRes = await searchNpmPlugins({
          query: input.query,
          category: input.category,
          size: input.size,
          signal: rpcCtx.signal,
          installedVersionsByPackage: installedVersions,
          configuredCountsByPackage: configuredCounts,
        })
        return {
          registry: searchRes.registry,
          items: [...searchRes.items],
          total: searchRes.total,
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
            actor: `webui:${rpcCtx.principal.username}`,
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
              actor: `webui:${rpcCtx.principal.username}`,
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
        const llm = probeOptionalService<OptionalLlmServiceLike>(deps.ctx, 'llm')
        if (llm === undefined || typeof llm.listModels !== 'function') {
          return { defaultModel, items: [] }
        }
        const rawModels = llm.listModels()
        const items: ControlPlaneLlmModelItem[] = []
        for (const model of rawModels) {
          const slashIdx = model.id.indexOf('/')
          const providerId =
            model.providerId ?? (slashIdx > 0 ? model.id.slice(0, slashIdx) : 'default')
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

        const signal = AbortSignal.any([
          rpcCtx.signal,
          AbortSignal.timeout(DISCOVER_MODELS_TIMEOUT_MS),
        ])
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
            retryable: response.status >= 500,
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
          items: [...parseDiscoveredModelsPayload(parsed)],
        }
      },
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
          riskLevel: tool.riskLevel ?? 'low',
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
