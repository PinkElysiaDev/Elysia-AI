/**
 * Zod-free domain types, config normalization, secret-reference helpers, and
 * `llmSource/*` dynamic RPC callers for the `@elysia-ai/plugin-llm` workbench.
 */

import type {
  LlmDiscoverKeyInput,
  LlmDiscoverMaskedSecretDescriptor,
  LlmMatrixDiscoverModelsInput,
  LlmMatrixDiscoverModelsOutput,
} from '@elysia-ai/webui/contracts'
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

/** Minimum protocol count on a source that requires explicit protocol-scoped key bindings. */
export const MIN_MULTI_PROTOCOL_COUNT = 2

const DEFAULT_SOURCE_ID = 'openai'
const MASKED_SECRET_VALUE = '***'
const FETCH_ENDPOINT_ID_PREFIX = 'fetch-'
const INITIAL_DRAFT_ROW_SEQUENCE = 1
const SECRET_OR_ENV_REF_RE = /^\$\{(?:secret|env):([^}]+)\}$/
const SLUG_DISALLOWED_CHARS_RE = /[^a-z0-9._-]+/g
const SLUG_EDGE_HYPHENS_RE = /^[^a-z0-9]+|[-_.]+$/g
const MAX_SOURCE_ID_LENGTH = 64
const VAULT_KEY_DEFAULT_SOURCE = 'source'
const VAULT_KEY_DEFAULT_PROTOCOL = 'protocol'
const VAULT_KEY_PREFIX = 'llm_'
const VAULT_KEY_UID_LENGTH = 8
const VAULT_KEY_UID_BYTES = 4
const HEX_RADIX = 16
const HEX_PAD_LENGTH = 2
const VAULT_SLUG_SANITIZE_RE = /[^a-zA-Z0-9-]+/g
const VAULT_SLUG_EDGE_UNDERSCORES_RE = /^_+|_+$/g

const RPC_DISCOVER_MODELS = 'llm/discoverModels' as const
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

/** Custom model-discovery fetch endpoint entry stored inside `source.fetchEndpoints`. */
export interface LlmSourceFetchEndpoint {
  readonly id?: string
  readonly protocolId: string
  readonly url: string
  readonly note?: string
  readonly enabled?: boolean
}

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
  readonly fetchEndpoints?: readonly LlmSourceFetchEndpoint[]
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

/** Editable draft API key row scoped beneath a single protocol card. */
export interface DraftProtocolKeyItem {
  readonly rowId: string
  readonly existingValue?: unknown
  readonly replacementSecret: string
  readonly isReplacing: boolean
  readonly vaultUid: string
  readonly note: string
  readonly enabled: boolean
}

/** Editable draft protocol card combining protocol settings, overrides, and owned keys. */
export interface DraftProtocolItem {
  readonly rowId: string
  readonly protocolId: string
  readonly enabled: boolean
  readonly baseUrl: string
  readonly isUrlOverrideOpen: boolean
  readonly wireOverrides?: WireOverrideConfig
  readonly keys: readonly DraftProtocolKeyItem[]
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

/**
 * Build a deterministic default identifier for a fetch endpoint row (`fetch-1`, `fetch-2`, ...).
 */
export function createFetchEndpointId(index: number): string {
  return `${FETCH_ENDPOINT_ID_PREFIX}${String(index + 1)}`
}

function isKeyEntryAllowedForProtocol(entry: LlmSourceApiKeyEntry, protocolId: string): boolean {
  return !entry.protocols || entry.protocols.length === 0 || entry.protocols.includes(protocolId)
}

function normalizeSourceFetchEndpoint(
  rawEntry: Record<string, unknown>,
  fallbackProtocolId: string,
  index: number,
): LlmSourceFetchEndpoint | null {
  const url = readTrimmedNonEmptyString(rawEntry.url)
  if (url === undefined) return null
  const note = readTrimmedNonEmptyString(rawEntry.note)
  return {
    id: readTrimmedNonEmptyString(rawEntry.id) ?? createFetchEndpointId(index),
    protocolId: readTrimmedNonEmptyString(rawEntry.protocolId) ?? fallbackProtocolId,
    url,
    ...(note !== undefined ? { note } : {}),
    enabled: rawEntry.enabled !== false,
  }
}

function normalizeSourceConfig(rawSource: Record<string, unknown>): LlmSourceConfig {
  const sourceId = readTrimmedNonEmptyString(rawSource.sourceId) ?? DEFAULT_SOURCE_ID
  const protocols = Array.isArray(rawSource.protocols)
    ? rawSource.protocols.filter(isPlainRecord).map(normalizeSourceProtocol)
    : []
  const effectiveProtocols =
    protocols.length > 0
      ? protocols
      : [{ protocolId: DEFAULT_BUILTIN_LLM_PROTOCOL_ID, enabled: true }]
  const models = Array.isArray(rawSource.models)
    ? rawSource.models.filter(
        (entry): entry is LlmSourceModelEntry =>
          typeof entry === 'string' || (isPlainRecord(entry) && typeof entry.id === 'string'),
      )
    : []
  const apiKeys = Array.isArray(rawSource.apiKeys)
    ? rawSource.apiKeys.filter(isPlainRecord).map(normalizeSourceApiKey)
    : undefined
  const firstProtocolId = effectiveProtocols[0]?.protocolId ?? DEFAULT_BUILTIN_LLM_PROTOCOL_ID
  const fetchEndpoints = Array.isArray(rawSource.fetchEndpoints)
    ? rawSource.fetchEndpoints
        .filter(isPlainRecord)
        .map((entry, index) => normalizeSourceFetchEndpoint(entry, firstProtocolId, index))
        .filter((entry): entry is LlmSourceFetchEndpoint => entry !== null)
    : undefined

  return {
    ...(rawSource as Partial<LlmSourceConfig>),
    sourceId,
    displayName: readTrimmedNonEmptyString(rawSource.displayName) ?? sourceId,
    enabled: rawSource.enabled !== false,
    baseUrl: typeof rawSource.baseUrl === 'string' ? rawSource.baseUrl : '',
    protocols: effectiveProtocols,
    models,
    ...(apiKeys !== undefined ? { apiKeys } : {}),
    ...(fetchEndpoints !== undefined ? { fetchEndpoints } : {}),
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
 * Merge newly discovered models (string IDs or objects carrying native `protocol`)
 * into an existing `models[]` list while preserving existing rich capability objects.
 */
export function mergeDiscoveredModelEntries(
  existing: readonly LlmSourceModelEntry[],
  discovered: readonly (string | { readonly id: string; readonly protocol?: string })[],
): LlmSourceModelEntry[] {
  const existingIds = new Set(existing.map(getModelEntryId))
  const next = [...existing]
  for (const item of discovered) {
    const rawId = typeof item === 'string' ? item : item.id
    const protocolId = typeof item === 'string' ? undefined : item.protocol
    const trimmed = rawId.trim()
    if (trimmed.length === 0 || existingIds.has(trimmed)) continue
    existingIds.add(trimmed)
    next.push(protocolId ? { id: trimmed, protocolId } : trimmed)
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
  const allowUnmodeledCount = overrides.allowUnmodeledWireFields !== undefined ? 1 : 0
  return {
    headerCount,
    queryCount,
    setBodyCount,
    removeBodyCount,
    total: headerCount + queryCount + setBodyCount + removeBodyCount + allowUnmodeledCount,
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

/**
 * Return `true` when `value` is a masked secret descriptor emitted by `config.getMasked`.
 */
export function isMaskedSecretDescriptor(
  value: unknown,
): value is LlmDiscoverMaskedSecretDescriptor {
  return (
    isPlainRecord(value) &&
    value.masked === true &&
    value.value === MASKED_SECRET_VALUE &&
    (value.source === 'secret' || value.source === 'env' || value.source === 'plaintext')
  )
}

/**
 * Extract the vault/env reference identifier from a masked secret descriptor or `\${secret:...}` string.
 */
export function extractSecretRefLabel(value: unknown): string | null {
  if (isMaskedSecretDescriptor(value) && typeof value.ref === 'string' && value.ref.trim()) {
    return value.ref.trim()
  }
  if (typeof value !== 'string') return null
  const secretMatch = SECRET_OR_ENV_REF_RE.exec(value.trim())
  return secretMatch?.[1]?.trim() || null
}

/**
 * Return `true` when an API key field holds a configured key, masked value, or vault reference.
 */
export function hasConfiguredKeyValue(value: unknown): boolean {
  if (isMaskedSecretDescriptor(value)) return true
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Generate an 8-character lowercase hex identifier using Web Crypto.
 */
export function generateShortUid(): string {
  const bytes = new Uint8Array(VAULT_KEY_UID_BYTES)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(HEX_RADIX).padStart(HEX_PAD_LENGTH, '0'))
    .join('')
    .slice(0, VAULT_KEY_UID_LENGTH)
}

let draftRowSequence = INITIAL_DRAFT_ROW_SEQUENCE

/**
 * Generate a local React row key for editable protocol/key form rows (never persisted).
 */
export function createDraftRowId(prefix: 'proto' | 'key'): string {
  const id = `${prefix}-${String(draftRowSequence)}`
  draftRowSequence += 1
  return id
}

/**
 * Create a fresh empty API key draft row with a unique vault UID.
 */
export function createEmptyDraftKey(): DraftProtocolKeyItem {
  return {
    rowId: createDraftRowId('key'),
    replacementSecret: '',
    isReplacing: true,
    vaultUid: generateShortUid(),
    note: '',
    enabled: true,
  }
}

/**
 * Clone a key draft row for copying into another protocol card.
 * Saved vault/env references remain shared until the user explicitly clicks replace.
 */
export function cloneDraftKeyForProtocol(source: DraftProtocolKeyItem): DraftProtocolKeyItem {
  return {
    rowId: createDraftRowId('key'),
    existingValue: source.existingValue,
    replacementSecret: source.replacementSecret,
    isReplacing: source.isReplacing,
    vaultUid: generateShortUid(),
    note: source.note,
    enabled: source.enabled,
  }
}

function toDraftKeyFromEntry(entry: LlmSourceApiKeyEntry): DraftProtocolKeyItem {
  const isConfigured = hasConfiguredKeyValue(entry.key)
  return {
    rowId: createDraftRowId('key'),
    existingValue: entry.key,
    replacementSecret: '',
    isReplacing: !isConfigured,
    vaultUid: generateShortUid(),
    note: entry.note ?? '',
    enabled: entry.enabled !== false,
  }
}

/**
 * Hydrate persisted source protocols and API keys into per-protocol draft cards.
 * `apiKeys[]` is authoritative over legacy top-level `apiKey`.
 */
export function distributeKeysIntoProtocols(
  source: LlmSourceConfig | null,
  defaultProtocolId: string,
): DraftProtocolItem[] {
  if (!source) {
    return [
      {
        rowId: createDraftRowId('proto'),
        protocolId: defaultProtocolId,
        enabled: true,
        baseUrl: '',
        isUrlOverrideOpen: false,
        keys: [],
      },
    ]
  }
  const sourceProtocols =
    source.protocols.length > 0
      ? source.protocols
      : [{ protocolId: defaultProtocolId, enabled: true }]
  const rawKeys: readonly LlmSourceApiKeyEntry[] =
    source.apiKeys && source.apiKeys.length > 0
      ? source.apiKeys
      : hasConfiguredKeyValue(source.apiKey)
        ? [{ key: source.apiKey, enabled: true }]
        : []

  return sourceProtocols.map((protocol) => {
    const matchedKeys = rawKeys.filter(
      (entry) =>
        sourceProtocols.length === 1 || isKeyEntryAllowedForProtocol(entry, protocol.protocolId),
    )
    return {
      rowId: createDraftRowId('proto'),
      protocolId: protocol.protocolId,
      enabled: protocol.enabled !== false,
      baseUrl: protocol.baseUrl ?? '',
      isUrlOverrideOpen: Boolean(protocol.baseUrl?.trim()),
      ...(protocol.wireOverrides !== undefined ? { wireOverrides: protocol.wireOverrides } : {}),
      keys: matchedKeys.map(toDraftKeyFromEntry),
    }
  })
}

async function resolveCompiledKeyValue(params: {
  readonly sourceId: string
  readonly protocolId: string
  readonly keyDraft: DraftProtocolKeyItem
  readonly onSaveSecret: (key: string, value: string) => Promise<string>
  readonly onKeyPersisted?: (keyRowId: string, secretRef: string) => void
}): Promise<unknown | undefined> {
  const { keyDraft } = params
  if (keyDraft.isReplacing) {
    const trimmedSecret = keyDraft.replacementSecret.trim()
    if (trimmedSecret.length === 0) return undefined
    const vaultName = buildSourceApiKeyVaultName(
      params.sourceId,
      params.protocolId,
      keyDraft.vaultUid,
    )
    const persistedRef = await params.onSaveSecret(vaultName, trimmedSecret)
    params.onKeyPersisted?.(keyDraft.rowId, persistedRef)
    return persistedRef
  }
  return hasConfiguredKeyValue(keyDraft.existingValue) ? keyDraft.existingValue : undefined
}

/**
 * Flatten draft protocol cards back into persisted `apiKeys[]` entries.
 * Single-protocol sources omit `entry.protocols`; multi-protocol sources bind each entry explicitly.
 */
export async function compileApiKeysPayload(params: {
  readonly sourceId: string
  readonly protocols: readonly DraftProtocolItem[]
  readonly onSaveSecret: (key: string, value: string) => Promise<string>
  readonly onKeyPersisted?: (keyRowId: string, secretRef: string) => void
}): Promise<LlmSourceApiKeyEntry[]> {
  const isMultiProtocol = params.protocols.length >= MIN_MULTI_PROTOCOL_COUNT
  const savedEntries: LlmSourceApiKeyEntry[] = []

  for (const protocol of params.protocols) {
    for (const keyDraft of protocol.keys) {
      const resolvedKey = await resolveCompiledKeyValue({
        sourceId: params.sourceId,
        protocolId: protocol.protocolId,
        keyDraft,
        onSaveSecret: params.onSaveSecret,
        onKeyPersisted: params.onKeyPersisted,
      })
      if (resolvedKey === undefined) continue

      const note = keyDraft.note.trim()
      savedEntries.push({
        key: resolvedKey,
        enabled: keyDraft.enabled,
        ...(note.length > 0 ? { note } : {}),
        ...(isMultiProtocol ? { protocols: [protocol.protocolId] } : {}),
      })
    }
  }
  return savedEntries
}

/**
 * Extract matrix-discovery key entries from live draft protocol cards (preserving masked descriptors).
 */
export function extractDraftDiscoveryKeys(
  protocols: readonly DraftProtocolItem[],
): LlmDiscoverKeyInput[] {
  const discoveryKeys: LlmDiscoverKeyInput[] = []
  for (const protocol of protocols) {
    if (!protocol.enabled) continue
    for (const keyDraft of protocol.keys) {
      if (!keyDraft.enabled) continue
      const candidateKey = keyDraft.isReplacing
        ? keyDraft.replacementSecret.trim()
        : keyDraft.existingValue
      if (!hasConfiguredKeyValue(candidateKey)) continue
      discoveryKeys.push({
        key: candidateKey,
        enabled: true,
        protocols: [protocol.protocolId],
        ...(keyDraft.note.trim().length > 0 ? { note: keyDraft.note.trim() } : {}),
      })
    }
  }
  return discoveryKeys
}

/**
 * Extract matrix-discovery key entries from a persisted {@link LlmSourceConfig}.
 * Honors EAPI authority: `apiKeys[]` overrides legacy `apiKey` when non-empty.
 */
export function extractSourceDiscoveryKeys(source: LlmSourceConfig): LlmDiscoverKeyInput[] {
  if (source.apiKeys && source.apiKeys.length > 0) {
    return source.apiKeys
      .filter((entry) => entry.enabled !== false && hasConfiguredKeyValue(entry.key))
      .map((entry) => ({
        key: entry.key,
        enabled: true,
        ...(entry.protocols && entry.protocols.length > 0 ? { protocols: entry.protocols } : {}),
        ...(entry.note ? { note: entry.note } : {}),
      }))
  }
  if (hasConfiguredKeyValue(source.apiKey)) {
    return [{ key: source.apiKey, enabled: true }]
  }
  return []
}

/**
 * Count enabled configured API keys permitted for a specific protocol on a source.
 */
export function countKeysForProtocol(source: LlmSourceConfig, protocolId: string): number {
  if (source.apiKeys && source.apiKeys.length > 0) {
    let count = 0
    for (const entry of source.apiKeys) {
      if (entry.enabled === false || !hasConfiguredKeyValue(entry.key)) continue
      if (isKeyEntryAllowedForProtocol(entry, protocolId)) {
        count += 1
      }
    }
    return count
  }
  return hasConfiguredKeyValue(source.apiKey) ? 1 : 0
}

/**
 * Extract the generation endpoint path from a stored custom protocol entry.
 */
export function extractCustomProtocolPath(
  protocolId: string,
  customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string | undefined {
  const entry = customProtocols[resolveCustomProtocolKey(protocolId)]
  if (!entry) return undefined
  const directPath = readTrimmedNonEmptyString(entry.basePath)
  if (directPath !== undefined) return directPath
  if (!isPlainRecord(entry.spec) || !isPlainRecord(entry.spec.operations)) return undefined
  const generateOp = entry.spec.operations.generate
  return isPlainRecord(generateOp) ? readTrimmedNonEmptyString(generateOp.path) : undefined
}

/**
 * Format a vault reference string `\${secret:<keyName>}`.
 */
export function buildSecretRef(keyName: string): string {
  return `\${secret:${keyName}}`
}

function sanitizeVaultSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(VAULT_SLUG_SANITIZE_RE, '_')
    .replace(VAULT_SLUG_EDGE_UNDERSCORES_RE, '')
  return cleaned.length > 0 ? cleaned : fallback
}

/**
 * Build a collision-free vault key name: `llm_<sourceId>_<protocolId>_<shortUid>`.
 */
export function buildSourceApiKeyVaultName(
  sourceId: string,
  protocolId: string,
  shortUid = generateShortUid(),
): string {
  const sourceSlug = sanitizeVaultSlug(sourceId, VAULT_KEY_DEFAULT_SOURCE)
  const protocolSlug = sanitizeVaultSlug(
    resolveCustomProtocolKey(protocolId),
    VAULT_KEY_DEFAULT_PROTOCOL,
  )
  return `${VAULT_KEY_PREFIX}${sourceSlug}_${protocolSlug}_${shortUid}`
}

/**
 * Invoke `llm/discoverModels` with full matrix discovery support (protocols, keys, fetchEndpoints).
 */
export async function callDiscoverModels(
  rpcClient: ControlPlaneRpcClient,
  input: LlmMatrixDiscoverModelsInput,
  signal?: AbortSignal,
): Promise<LlmMatrixDiscoverModelsOutput> {
  const response = await rpcClient.call(RPC_DISCOVER_MODELS, input, signal)
  const models =
    response.models && response.models.length > 0
      ? response.models
      : response.items.map((item) => ({
          id: item.id,
          name: item.displayName,
          ...(item.protocol !== undefined ? { protocol: item.protocol } : {}),
        }))
  return {
    endpoint: response.endpoint,
    items: response.items,
    ok: response.ok ?? true,
    endpointUrl: response.endpointUrl ?? response.endpoint,
    models,
    ...(response.warnings !== undefined ? { warnings: response.warnings } : {}),
  }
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
