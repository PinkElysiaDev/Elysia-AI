/**
 * Shared built-in LLM protocol metadata, display label helpers, and request
 * endpoint URL preview logic shared by Splash onboarding and the LLM workbench.
 */

const DEDUP_PATH_PREFIXES = ['/v1beta', '/v1'] as const
const MODEL_PLACEHOLDER_TOKEN = '{model}'
const URL_TRAILING_SLASH = '/'
const TRAILING_SLASH_PATTERN = /\/+$/
const DEFAULT_MODEL_FALLBACK = 'model'

/** Prefix denoting user-defined protocols inside `protocols[]`. */
export const CUSTOM_PROTOCOL_PREFIX = 'custom:'

/** Default built-in protocol ID selected when no protocol is specified. */
export const DEFAULT_BUILTIN_LLM_PROTOCOL_ID = 'openai-chat-completions'

/** Default sample model ID used for request previews when none is entered yet. */
export const DEFAULT_PREVIEW_MODEL_ID = 'gpt-4.1'

/** Canonical identifiers for the four built-in LLM wire protocols. */
export type BuiltinLlmProtocolId =
  | 'openai-chat-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generate-content'

/** Descriptor for one of the four built-in LLM protocols. */
export interface BuiltinLlmProtocolMeta {
  readonly id: BuiltinLlmProtocolId
  readonly label: string
  readonly shortLabel: string
  readonly endpointPath: string
  readonly baseUrlPlaceholder: string
  readonly modelPlaceholder: string
  readonly isUniversal: boolean
}

/** Ordered metadata list for all built-in LLM protocols. */
export const BUILTIN_LLM_PROTOCOLS: readonly BuiltinLlmProtocolMeta[] = [
  {
    id: 'openai-chat-completions',
    label: 'OpenAI Chat',
    shortLabel: 'OpenAI Chat',
    endpointPath: '/v1/chat/completions',
    baseUrlPlaceholder: 'https://api.openai.com',
    modelPlaceholder: 'gpt-4.1',
    isUniversal: true,
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses',
    shortLabel: 'Responses',
    endpointPath: '/v1/responses',
    baseUrlPlaceholder: 'https://api.openai.com',
    modelPlaceholder: 'gpt-5',
    isUniversal: false,
  },
  {
    id: 'anthropic-messages',
    label: 'Anthropic Messages',
    shortLabel: 'Anthropic',
    endpointPath: '/v1/messages',
    baseUrlPlaceholder: 'https://api.anthropic.com',
    modelPlaceholder: 'claude-sonnet-4-5',
    isUniversal: false,
  },
  {
    id: 'google-generate-content',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    endpointPath: '/v1beta/models/{model}:streamGenerateContent?alt=sse',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
    modelPlaceholder: 'gemini-2.5-flash',
    isUniversal: false,
  },
]

/** Lookup map of built-in LLM protocol metadata keyed by canonical protocol ID. */
export const BUILTIN_LLM_PROTOCOL_BY_ID: Readonly<
  Record<BuiltinLlmProtocolId, BuiltinLlmProtocolMeta>
> = Object.fromEntries(BUILTIN_LLM_PROTOCOLS.map((item) => [item.id, item])) as Readonly<
  Record<BuiltinLlmProtocolId, BuiltinLlmProtocolMeta>
>

const PROTOCOL_ALIAS_TO_BUILTIN: Readonly<Record<string, BuiltinLlmProtocolId>> = {
  'openai-chat': 'openai-chat-completions',
  'openai-compatible': 'openai-chat-completions',
  'chat-completions': 'openai-chat-completions',
  'openai-chat-completions': 'openai-chat-completions',
  responses: 'openai-responses',
  'openai-responses': 'openai-responses',
  anthropic: 'anthropic-messages',
  'anthropic-messages': 'anthropic-messages',
  claude: 'anthropic-messages',
  gemini: 'google-generate-content',
  'google-gemini': 'google-generate-content',
  'google-generate-content': 'google-generate-content',
}

/** Result returned by {@link buildRequestPreview}. */
export interface LlmRequestPreviewResult {
  readonly previewUrl: string
  readonly isVerbatim: boolean
}

/**
 * Normalize legacy or short protocol aliases to canonical built-in IDs while
 * preserving `custom:<id>` identifiers verbatim.
 */
export function normalizeLlmProtocolId(rawProtocolId: string): string {
  const trimmed = rawProtocolId.trim()
  if (trimmed.length === 0) return ''
  const lower = trimmed.toLowerCase()
  if (lower.startsWith(CUSTOM_PROTOCOL_PREFIX)) {
    return `${CUSTOM_PROTOCOL_PREFIX}${trimmed.slice(CUSTOM_PROTOCOL_PREFIX.length)}`
  }
  return PROTOCOL_ALIAS_TO_BUILTIN[lower] ?? lower
}

/**
 * Resolve a built-in protocol metadata entry if `protocolId` matches a built-in protocol.
 */
export function findBuiltinLlmProtocol(protocolId: string): BuiltinLlmProtocolMeta | undefined {
  const normalized = normalizeLlmProtocolId(protocolId)
  return (BUILTIN_LLM_PROTOCOL_BY_ID as Readonly<Record<string, BuiltinLlmProtocolMeta>>)[
    normalized
  ]
}

/**
 * Return `true` when `value` is a non-null, non-array plain object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Return a trimmed non-empty string, or `undefined` when absent or blank.
 */
export function readTrimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Strip the `custom:` prefix when looking up an entry inside `customProtocols`.
 */
export function resolveCustomProtocolKey(protocolId: string): string {
  return protocolId.startsWith(CUSTOM_PROTOCOL_PREFIX)
    ? protocolId.slice(CUSTOM_PROTOCOL_PREFIX.length)
    : protocolId
}

/**
 * Extract the display name from either a full protocol package or a quick-mapping spec.
 */
export function extractCustomProtocolDisplayName(
  protocolKey: string,
  rawEntry: Readonly<Record<string, unknown>>,
): string {
  const directName = readTrimmedNonEmptyString(rawEntry.name)
  if (directName !== undefined) return directName
  if (isPlainRecord(rawEntry.spec)) {
    const specName = readTrimmedNonEmptyString(rawEntry.spec.name)
    if (specName !== undefined) return specName
  }
  return protocolKey
}

/**
 * Format the trailing explanation suffix for live `POST <url>` endpoint previews.
 */
export function formatRequestPreviewHint(isVerbatim: boolean): string {
  return isVerbatim ? ' · 按完整地址请求' : ' · 以 / 结尾可按完整地址请求'
}

/**
 * Format a compact display label for a built-in or custom protocol identifier.
 */
export function formatLlmProtocolLabel(
  protocolId: string | undefined,
  customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string {
  if (!protocolId) return '未指定'
  const builtin = findBuiltinLlmProtocol(protocolId)
  if (builtin !== undefined) return builtin.shortLabel
  const bareId = resolveCustomProtocolKey(protocolId)
  const entry = customProtocols?.[bareId] ?? customProtocols?.[protocolId]
  return entry ? extractCustomProtocolDisplayName(bareId, entry) : bareId
}

/**
 * Drop a trailing `/v1` or `/v1beta` typed by the user when the protocol path already begins
 * with that same version prefix.
 */
export function stripRedundantVersionSuffix(
  rawBaseUrl: string,
  expandedPath: string,
): string | null {
  if (!URL.canParse(rawBaseUrl)) return null
  const parsedUrl = new URL(rawBaseUrl)
  const cleanPathname = parsedUrl.pathname.replace(TRAILING_SLASH_PATTERN, '')
  const duplicatedPrefix = DEDUP_PATH_PREFIXES.find(
    (prefix) => cleanPathname.endsWith(prefix) && expandedPath.startsWith(`${prefix}/`),
  )
  if (duplicatedPrefix === undefined) return rawBaseUrl
  const strippedPathname = cleanPathname.slice(0, cleanPathname.length - duplicatedPrefix.length)
  return `${parsedUrl.origin}${strippedPathname}${parsedUrl.search}${parsedUrl.hash}`
}

/**
 * Build the live `POST <url>` endpoint preview from a protocol ID, base URL, and optional model.
 */
export function buildRequestPreview(
  protocolId: string,
  rawBaseUrl: string,
  modelId = '',
  customEndpointPath?: string,
): LlmRequestPreviewResult | null {
  const trimmedBaseUrl = rawBaseUrl.trim()
  if (trimmedBaseUrl.length === 0) return null
  if (trimmedBaseUrl.endsWith(URL_TRAILING_SLASH)) {
    return {
      previewUrl: trimmedBaseUrl.replace(TRAILING_SLASH_PATTERN, '') || URL_TRAILING_SLASH,
      isVerbatim: true,
    }
  }
  const builtin = findBuiltinLlmProtocol(protocolId)
  const endpointPath = customEndpointPath ?? builtin?.endpointPath
  if (!endpointPath) {
    return URL.canParse(trimmedBaseUrl) ? { previewUrl: trimmedBaseUrl, isVerbatim: false } : null
  }
  const effectiveModel = modelId.trim() || builtin?.modelPlaceholder || DEFAULT_MODEL_FALLBACK
  const expandedPath = endpointPath.replace(
    MODEL_PLACEHOLDER_TOKEN,
    encodeURIComponent(effectiveModel),
  )
  const normalizedOrigin = stripRedundantVersionSuffix(trimmedBaseUrl, expandedPath)
  if (normalizedOrigin === null) return null
  return {
    previewUrl: `${normalizedOrigin.replace(TRAILING_SLASH_PATTERN, '')}${expandedPath}`,
    isVerbatim: false,
  }
}
