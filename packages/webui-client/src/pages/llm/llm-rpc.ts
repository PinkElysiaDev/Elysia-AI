/**
 * Zod-free domain types, config normalization, secret-reference helpers, and
 * `llmSource/*` dynamic RPC callers for the `@elysia-ai/plugin-llm` workbench.
 */

import {
  CUSTOM_PROTOCOL_PREFIX,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  extractCustomProtocolDisplayName,
  isPlainRecord,
  readTrimmedNonEmptyString,
  resolveCustomProtocolKey,
} from '../../lib/llm-endpoint-preview.ts'
import { type ControlPlaneRpcClient, invokeClientRawRpc } from '../../lib/rpc-client.ts'

export {
  CUSTOM_PROTOCOL_PREFIX,
  extractCustomProtocolDisplayName,
  isPlainRecord,
  readTrimmedNonEmptyString,
  resolveCustomProtocolKey,
}

/** Canonical package name for `@elysia-ai/plugin-llm`. */
export const PLUGIN_LLM_PACKAGE_NAME = '@elysia-ai/plugin-llm'

/** Default config entry ID created when saving a gateway config for the first time. */
export const PLUGIN_LLM_DEFAULT_ENTRY_ID = 'llm'

/** Validation pattern matching server `LlmSourceItemConfigSchema.sourceId`. */
export const LLM_SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Validation pattern for HTTP/HTTPS endpoint base URLs. */
export const HTTP_URL_PATTERN = /^https?:\/\/.+/i

const DEFAULT_SOURCE_ID = 'openai'
const MASKED_SECRET_VALUE = '***'
const SLUG_DISALLOWED_CHARS_RE = /[^a-z0-9._-]+/g
const SLUG_EDGE_HYPHENS_RE = /^[^a-z0-9]+|[-_.]+$/g
const MAX_SOURCE_ID_LENGTH = 64
const VAULT_KEY_SANITIZE_RE = /[^a-zA-Z0-9._-]+/g
const VAULT_KEY_EDGE_UNDERSCORES_RE = /^_+|_+$/g
const VAULT_KEY_DEFAULT_SOURCE = 'source'
const VAULT_KEY_PREFIX = 'llm_'
const VAULT_KEY_SUFFIX = '_api_key'

const RPC_PREVIEW_WIRE = 'llmSource/previewWire'
const RPC_VERIFY_CUSTOM_PROTOCOL = 'llmSource/verifyCustomProtocol'
const RPC_LIST_BUILTIN_PROTOCOLS = 'llmSource/listBuiltinProtocols'
const RPC_GET_BUILTIN_PROTOCOL_PACKAGE = 'llmSource/getBuiltinProtocolPackage'

const LEGACY_SOURCE_CONFIG_KEYS: ReadonlySet<string> = new Set([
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

/** Protocol routing priority strategies. */
export type ProtocolStrategy = 'priority' | 'native-first'

/** Multi-key scheduling strategies. */
export type KeyStrategy = 'priority' | 'round-robin' | 'random'

/** Declarative request header, query, and body override settings. */
export interface WireOverrideConfig {
  readonly setBody?: Readonly<Record<string, unknown>>
  readonly removeBody?: readonly string[]
  readonly transformExpr?: unknown
  readonly headers?: Readonly<Record<string, string>>
  readonly query?: Readonly<Record<string, string>>
  readonly allowUnmodeledWireFields?: boolean
}

/** Per-protocol entry attached to a model source. */
export interface LlmSourceProtocolItem {
  readonly protocolId: string
  readonly enabled?: boolean
  readonly baseUrl?: string
  readonly wireOverrides?: WireOverrideConfig
}

/** Multi-key pool entry attached to a model source. */
export interface LlmSourceApiKeyEntry {
  readonly key: unknown
  readonly note?: string
  readonly enabled?: boolean
  readonly protocols?: readonly string[]
}

/** Rich model object inside `source.models`. */
export interface LlmSourceModelObject {
  readonly id: string
  readonly displayName?: string
  readonly protocolId?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly supportsVision?: boolean
  readonly supportsTools?: boolean
  readonly supportsThinking?: boolean
  readonly supportsPromptCache?: boolean
  readonly wireOverrides?: WireOverrideConfig
}

/** Model entry in `source.models` (bare string ID or capability object). */
export type LlmSourceModelEntry = string | LlmSourceModelObject

/** Single configured model source item inside `LlmGatewayConfig.sources`. */
export interface LlmSourceConfig {
  readonly sourceId: string
  readonly displayName?: string
  readonly enabled?: boolean
  readonly baseUrl: string
  readonly protocols: readonly LlmSourceProtocolItem[]
  readonly protocolStrategy?: ProtocolStrategy
  readonly apiKey?: unknown
  readonly apiKeys?: readonly LlmSourceApiKeyEntry[]
  readonly keyStrategy?: KeyStrategy
  readonly models: readonly LlmSourceModelEntry[]
  readonly fetchEndpoints?: readonly Readonly<Record<string, unknown>>[]
  readonly defaultMaxOutputTokens?: number
  readonly requestTimeoutMs?: number
  readonly streamIdleTimeoutMs?: number
  readonly canAllowLoopback?: boolean
  readonly canAllowPrivateNetwork?: boolean
}

/** Normalized gateway config stored inside `@elysia-ai/plugin-llm`. */
export interface LlmGatewayConfig {
  readonly sources: readonly LlmSourceConfig[]
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/** Authentication strategy for quick custom protocol mapping. */
export interface SimpleCustomAuthSpec {
  readonly location: 'header' | 'query' | 'none'
  readonly name?: string
  readonly prefix?: string
}

/** Streaming transport framing options for quick custom protocol mapping. */
export interface SimpleCustomFramingSpec {
  readonly transport?: 'sse' | 'ndjson'
  readonly done?: readonly string[]
}

/** Request body field mapping for quick custom protocol mapping. */
export interface SimpleCustomRequestMap {
  readonly modelField: string
  readonly systemField?: string
  readonly messagesField: string
  readonly messageRoleField?: string
  readonly messageContentField?: string
  readonly temperatureField?: string
  readonly maxOutputTokensField?: string
  readonly streamField?: string
  readonly staticBody?: Readonly<Record<string, unknown>>
}

/** Token usage pointer mapping. */
export interface SimpleCustomUsagePointers {
  readonly input?: string
  readonly output?: string
  readonly cacheRead?: string
  readonly cacheCreation?: string
  readonly total?: string
}

/** Non-streaming response field pointer mapping. */
export interface SimpleCustomResponseMap {
  readonly idPointer?: string
  readonly modelPointer?: string
  readonly textPointer: string
  readonly reasoningPointer?: string
  readonly finishReasonPointer?: string
  readonly usagePointers?: SimpleCustomUsagePointers
}

/** Streaming event delta pointer mapping. */
export interface SimpleCustomStreamMap {
  readonly idPointer?: string
  readonly modelPointer?: string
  readonly textDeltaPointer: string
  readonly reasoningDeltaPointer?: string
  readonly finishReasonPointer?: string
  readonly usagePointers?: SimpleCustomUsagePointers
}

/** Model discovery response pointer mapping. */
export interface SimpleCustomModelsMap {
  readonly itemsPointer: string
  readonly idPointer: string
  readonly namePointer?: string
}

/** Quick-mapping custom protocol spec mirrored from `@elysia-ai/protocol-custom`. */
export interface SimpleCustomProtocolSpec {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly family?: string
  readonly wireVersion?: string
  readonly basePath: string
  readonly streamPath?: string
  readonly modelsPath?: string
  readonly method?: 'POST' | 'PUT' | 'PATCH'
  readonly auth: SimpleCustomAuthSpec
  readonly headers?: Readonly<Record<string, string>>
  readonly query?: Readonly<Record<string, string>>
  readonly framing?: SimpleCustomFramingSpec
  readonly requestMap: SimpleCustomRequestMap
  readonly responseMap: SimpleCustomResponseMap
  readonly streamMap?: SimpleCustomStreamMap
  readonly modelsMap?: SimpleCustomModelsMap
}

/** Input payload for `llmSource/previewWire`. */
export interface PreviewWireInput {
  readonly protocolId: string
  readonly baseUrl: string
  readonly model: string
  readonly samplePrompt?: string
  readonly operationName?: string
  readonly wireOverrides?: WireOverrideConfig
  readonly customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/** Output payload for `llmSource/previewWire`. */
export interface PreviewWireOutput {
  readonly resolvedUrl: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly wireBodyJson: string
  readonly diagnostics: readonly string[]
}

/** Input payload for `llmSource/verifyCustomProtocol`. */
export interface VerifyCustomProtocolInput {
  readonly rawJson?: string
  readonly simpleSpec?: SimpleCustomProtocolSpec
}

/** Single diagnostic issue returned by `llmSource/verifyCustomProtocol`. */
export interface VerifyCustomProtocolIssue {
  readonly path: string
  readonly reason: string
  readonly code?: string
  readonly severity?: string
}

/** Output payload returned by `llmSource/verifyCustomProtocol`. */
export interface VerifyCustomProtocolOutput {
  readonly isOk: boolean
  readonly protocolId?: string
  readonly displayName?: string
  readonly family?: string
  readonly wireVersion?: string
  readonly hash?: string
  readonly issues: readonly VerifyCustomProtocolIssue[]
}

/** Built-in protocol descriptor returned by `llmSource/listBuiltinProtocols`. */
export interface BuiltinProtocolSummary {
  readonly protocolId: string
  readonly displayName: string
  readonly family: string
  readonly defaultBaseUrl: string
  readonly generationPath: string
  readonly requiresApiKey: boolean
}

/** Output payload returned by `llmSource/listBuiltinProtocols`. */
export interface ListBuiltinProtocolsOutput {
  readonly items: readonly BuiltinProtocolSummary[]
}

/** Output payload returned by `llmSource/getBuiltinProtocolPackage`. */
export interface GetBuiltinProtocolPackageOutput {
  readonly protocolId: string
  readonly packageJson: string
}

interface MaskedSecretDescriptor {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: string
}

/** Counts of configured header, query, and body override entries. */
export interface WireOverrideCounts {
  readonly headerCount: number
  readonly queryCount: number
  readonly setBodyCount: number
  readonly removeBodyCount: number
  readonly total: number
}

function normalizeSourceProtocol(rawItem: Record<string, unknown>): LlmSourceProtocolItem {
  const baseUrl = readTrimmedNonEmptyString(rawItem.baseUrl)
  return {
    protocolId: readTrimmedNonEmptyString(rawItem.protocolId) ?? DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
    enabled: rawItem.enabled !== false,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(isPlainRecord(rawItem.wireOverrides)
      ? { wireOverrides: rawItem.wireOverrides as WireOverrideConfig }
      : {}),
  }
}

function normalizeSourceApiKey(rawEntry: Record<string, unknown>): LlmSourceApiKeyEntry {
  return {
    key: rawEntry.key,
    ...(typeof rawEntry.note === 'string' ? { note: rawEntry.note } : {}),
    enabled: rawEntry.enabled !== false,
    ...(Array.isArray(rawEntry.protocols)
      ? {
          protocols: rawEntry.protocols.filter((item): item is string => typeof item === 'string'),
        }
      : {}),
  }
}

function normalizeSourceConfig(rawSource: Record<string, unknown>): LlmSourceConfig {
  const sourceId = readTrimmedNonEmptyString(rawSource.sourceId) ?? DEFAULT_SOURCE_ID
  const protocols = Array.isArray(rawSource.protocols)
    ? rawSource.protocols.filter(isPlainRecord).map(normalizeSourceProtocol)
    : []
  const models = Array.isArray(rawSource.models)
    ? rawSource.models.filter(
        (entry): entry is LlmSourceModelEntry =>
          typeof entry === 'string' || (isPlainRecord(entry) && typeof entry.id === 'string'),
      )
    : []
  const apiKeys = Array.isArray(rawSource.apiKeys)
    ? rawSource.apiKeys.filter(isPlainRecord).map(normalizeSourceApiKey)
    : undefined

  return {
    ...(rawSource as Partial<LlmSourceConfig>),
    sourceId,
    displayName: readTrimmedNonEmptyString(rawSource.displayName) ?? sourceId,
    enabled: rawSource.enabled !== false,
    baseUrl: typeof rawSource.baseUrl === 'string' ? rawSource.baseUrl : '',
    protocols:
      protocols.length > 0
        ? protocols
        : [{ protocolId: DEFAULT_BUILTIN_LLM_PROTOCOL_ID, enabled: true }],
    models,
    ...(apiKeys !== undefined ? { apiKeys } : {}),
  }
}

/**
 * Normalize raw `@elysia-ai/plugin-llm` entry config (legacy single-source or
 * current multi-source gateway shape) into {@link LlmGatewayConfig}.
 */
export function normalizeLlmGatewayConfig(rawConfig: unknown): LlmGatewayConfig {
  if (!isPlainRecord(rawConfig)) {
    return { sources: [], customProtocols: {} }
  }
  const rawCustomProtocols = isPlainRecord(rawConfig.customProtocols)
    ? rawConfig.customProtocols
    : {}
  const customProtocols: Record<string, Readonly<Record<string, unknown>>> = {}
  for (const [key, entry] of Object.entries(rawCustomProtocols)) {
    if (isPlainRecord(entry)) {
      customProtocols[key] = entry
    }
  }

  if (Object.hasOwn(rawConfig, 'sources')) {
    const sources = Array.isArray(rawConfig.sources)
      ? rawConfig.sources.filter(isPlainRecord).map(normalizeSourceConfig)
      : []
    return { sources, customProtocols }
  }

  if (Object.keys(rawConfig).some((key) => LEGACY_SOURCE_CONFIG_KEYS.has(key))) {
    const { customProtocols: _ignored, ...legacySource } = rawConfig
    return { sources: [normalizeSourceConfig(legacySource)], customProtocols }
  }

  return { sources: [], customProtocols }
}

/**
 * Serialize {@link LlmGatewayConfig} into the persisted `entry.config` object.
 */
export function serializeLlmGatewayConfig(gateway: LlmGatewayConfig): Record<string, unknown> {
  return {
    sources: gateway.sources,
    ...(Object.keys(gateway.customProtocols).length > 0
      ? { customProtocols: gateway.customProtocols }
      : {}),
  }
}

/**
 * Generate a URL/identifier-safe slug from a human display name.
 */
export function slugifySourceId(displayName: string): string {
  return displayName
    .trim()
    .toLowerCase()
    .replace(SLUG_DISALLOWED_CHARS_RE, '-')
    .replace(SLUG_EDGE_HYPHENS_RE, '')
    .slice(0, MAX_SOURCE_ID_LENGTH)
}

/**
 * Format an unknown thrown error into a user-facing message with a fallback string.
 */
export function formatLlmErrorMessage(error: unknown, fallbackMessage: string): string {
  return error instanceof Error ? error.message : fallbackMessage
}

/**
 * Return the bare model identifier from a string or capability-object model entry.
 */
export function getModelEntryId(entry: LlmSourceModelEntry): string {
  return typeof entry === 'string' ? entry : entry.id
}

/**
 * Merge newly discovered model IDs into an existing `models[]` list while
 * preserving existing rich capability objects.
 */
export function mergeDiscoveredModelEntries(
  existing: readonly LlmSourceModelEntry[],
  discoveredIds: readonly string[],
): LlmSourceModelEntry[] {
  const existingIds = new Set(existing.map(getModelEntryId))
  const next = [...existing]
  for (const id of discoveredIds) {
    const trimmed = id.trim()
    if (trimmed.length > 0 && !existingIds.has(trimmed)) {
      existingIds.add(trimmed)
      next.push(trimmed)
    }
  }
  return next
}

/**
 * Check whether a stored custom protocol object is a full `{ spec, mapping }` package.
 */
export function isFullProtocolPackage(rawEntry: Readonly<Record<string, unknown>>): boolean {
  return isPlainRecord(rawEntry.spec) && isPlainRecord(rawEntry.mapping)
}

/**
 * Count configured header, query, and body override entries in a {@link WireOverrideConfig}.
 */
export function summarizeWireOverrides(
  overrides: WireOverrideConfig | undefined,
): WireOverrideCounts {
  if (!overrides) {
    return { headerCount: 0, queryCount: 0, setBodyCount: 0, removeBodyCount: 0, total: 0 }
  }
  const headerCount = overrides.headers ? Object.keys(overrides.headers).length : 0
  const queryCount = overrides.query ? Object.keys(overrides.query).length : 0
  const setBodyCount = overrides.setBody ? Object.keys(overrides.setBody).length : 0
  const removeBodyCount = overrides.removeBody ? overrides.removeBody.length : 0
  const allowExtra = overrides.allowUnmodeledWireFields !== undefined ? 1 : 0
  return {
    headerCount,
    queryCount,
    setBodyCount,
    removeBodyCount,
    total: headerCount + queryCount + setBodyCount + removeBodyCount + allowExtra,
  }
}

/**
 * Aggregate override counts across all protocol entries on a source.
 */
export function summarizeSourceWireOverrides(source: LlmSourceConfig): WireOverrideCounts {
  let headerCount = 0
  let queryCount = 0
  let setBodyCount = 0
  let removeBodyCount = 0
  let total = 0
  for (const protocol of source.protocols) {
    const counts = summarizeWireOverrides(protocol.wireOverrides)
    headerCount += counts.headerCount
    queryCount += counts.queryCount
    setBodyCount += counts.setBodyCount
    removeBodyCount += counts.removeBodyCount
    total += counts.total
  }
  return { headerCount, queryCount, setBodyCount, removeBodyCount, total }
}

function isMaskedSecretDescriptor(value: unknown): value is MaskedSecretDescriptor {
  return (
    isPlainRecord(value) &&
    value.masked === true &&
    value.value === MASKED_SECRET_VALUE &&
    (value.source === 'secret' || value.source === 'env' || value.source === 'plaintext')
  )
}

/**
 * Return `true` when an API key field holds a configured key, masked value, or vault reference.
 */
export function hasConfiguredKeyValue(value: unknown): boolean {
  if (isMaskedSecretDescriptor(value)) return true
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Convert a stored or masked API key value into a string accepted by `llm/discoverModels`.
 */
export function resolveKeyForDiscovery(value: unknown): string | undefined {
  if (isMaskedSecretDescriptor(value)) {
    if (value.source === 'secret' && typeof value.ref === 'string') {
      return `\${secret:${value.ref}}`
    }
    if (value.source === 'env' && typeof value.ref === 'string') {
      return `\${env:${value.ref}}`
    }
    return undefined
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed === MASKED_SECRET_VALUE) return undefined
  return trimmed
}

/**
 * Format a vault reference string `\${secret:<keyName>}`.
 */
export function buildSecretRef(keyName: string): string {
  return `\${secret:${keyName}}`
}

/**
 * Build the deterministic vault key name for a model source (`llm_<sourceId>_api_key`).
 */
export function buildSourceApiKeyVaultName(sourceId: string, poolIndex?: number): string {
  const sanitized =
    sourceId.replace(VAULT_KEY_SANITIZE_RE, '_').replace(VAULT_KEY_EDGE_UNDERSCORES_RE, '') ||
    VAULT_KEY_DEFAULT_SOURCE
  return poolIndex === undefined
    ? `${VAULT_KEY_PREFIX}${sanitized}${VAULT_KEY_SUFFIX}`
    : `${VAULT_KEY_PREFIX}${sanitized}${VAULT_KEY_SUFFIX}_${String(poolIndex + 1)}`
}

/**
 * Verify a stored custom protocol object (either full package JSON or quick-mapping spec).
 */
export async function verifyCustomProtocolEntry(
  rpcClient: ControlPlaneRpcClient,
  rawEntry: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<VerifyCustomProtocolOutput> {
  const payload: VerifyCustomProtocolInput = isFullProtocolPackage(rawEntry)
    ? { rawJson: JSON.stringify(rawEntry) }
    : { simpleSpec: rawEntry as unknown as SimpleCustomProtocolSpec }
  return callVerifyCustomProtocol(rpcClient, payload, signal)
}

/** Invoke `llmSource/previewWire`. */
export async function callPreviewWire(
  rpcClient: ControlPlaneRpcClient,
  input: PreviewWireInput,
  signal?: AbortSignal,
): Promise<PreviewWireOutput> {
  return (await invokeClientRawRpc(
    rpcClient,
    RPC_PREVIEW_WIRE,
    input as unknown as Readonly<Record<string, unknown>>,
    signal,
  )) as PreviewWireOutput
}

/** Invoke `llmSource/verifyCustomProtocol`. */
export async function callVerifyCustomProtocol(
  rpcClient: ControlPlaneRpcClient,
  input: VerifyCustomProtocolInput,
  signal?: AbortSignal,
): Promise<VerifyCustomProtocolOutput> {
  return (await invokeClientRawRpc(
    rpcClient,
    RPC_VERIFY_CUSTOM_PROTOCOL,
    input as unknown as Readonly<Record<string, unknown>>,
    signal,
  )) as VerifyCustomProtocolOutput
}

/** Invoke `llmSource/listBuiltinProtocols`. */
export async function callListBuiltinProtocols(
  rpcClient: ControlPlaneRpcClient,
  signal?: AbortSignal,
): Promise<ListBuiltinProtocolsOutput> {
  return (await invokeClientRawRpc(
    rpcClient,
    RPC_LIST_BUILTIN_PROTOCOLS,
    {},
    signal,
  )) as ListBuiltinProtocolsOutput
}

/** Invoke `llmSource/getBuiltinProtocolPackage`. */
export async function callGetBuiltinProtocolPackage(
  rpcClient: ControlPlaneRpcClient,
  protocolId: string,
  signal?: AbortSignal,
): Promise<GetBuiltinProtocolPackageOutput> {
  return (await invokeClientRawRpc(
    rpcClient,
    RPC_GET_BUILTIN_PROTOCOL_PACKAGE,
    { protocolId },
    signal,
  )) as GetBuiltinProtocolPackageOutput
}
