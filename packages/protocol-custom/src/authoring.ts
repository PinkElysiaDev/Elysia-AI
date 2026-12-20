/**
 * Authoring helpers for validating custom EAPI v5 packages and previewing exact
 * outbound HTTP requests (resolved URL, redacted headers, and final wire JSON
 * body after `ConversionWire` overrides).
 */

import {
  buildProtocolHttpRequest,
  type CompiledProtocol,
  type CoreRequest,
  encodeStringValue,
  NodeKind,
  PROTOCOL_CORE_VERSION,
} from '@elysia-ai/maheshvara'
import { type ProtocolRegistry, validateAndVerifyCustomPackage } from './registry.ts'
import {
  applyWireOverridesToJson,
  mergeOperationTransportOverrides,
  type WireOverrideSpec,
} from './wire-overrides.ts'

const DEFAULT_SAMPLE_PROMPT = 'Hello'
const DEFAULT_GENERATE_OPERATION = 'generate'
const USER_ROLE = 'user'
const URL_TRAILING_SLASH = '/'
const TRAILING_SLASH_STRIP_PATTERN = /\/+$/
const DEDUP_PATH_PREFIXES = ['/v1beta', '/v1'] as const
const REDACTED_SENTINEL = '[REDACTED]'
const PREVIEW_PLACEHOLDER_CREDENTIAL = '__ELYSIA_PREVIEW_PLACEHOLDER__'
const AUTH_LOCATION_HEADER = 'header'
const AUTH_LOCATION_QUERY = 'query'
const JSON_INDENT_SPACES = 2
const SET_BODY_STRICT_MODE = 'strict-contract'
const SET_BODY_ALLOW_UNMODELED_MODE = 'allow-unmodeled'
const DIAGNOSTIC_VERBATIM_URL_MODE =
  'trailing-slash verbatim URL mode active: operation path was not appended'
const DIAGNOSTIC_TRANSFORM_APPLIED = 'applied wireOverrides.transformExpr'

export { validateAndVerifyCustomPackage }

/** Options for {@link previewWireRequest}. */
export interface PreviewWireRequestOptions {
  readonly registry: ProtocolRegistry
  readonly protocolId: string
  readonly baseUrl: string
  readonly model: string
  readonly samplePrompt?: string
  readonly operationName?: string
  readonly wireOverrides?: WireOverrideSpec
}

/** Materialized outbound wire request preview with secrets redacted. */
export interface WireRequestPreview {
  readonly resolvedUrl: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly wireBodyJson: string
  readonly diagnostics: readonly string[]
}

function buildSampleCoreRequest(
  compiled: CompiledProtocol,
  model: string,
  samplePrompt: string,
): CoreRequest {
  return {
    schemaVersion: PROTOCOL_CORE_VERSION,
    source: compiled.getIdentity(),
    model: encodeStringValue(model),
    content: [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue(USER_ROLE),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue(samplePrompt) }],
      },
    ],
  }
}

function collectOverrideDiagnostics(overrides: WireOverrideSpec | undefined): string[] {
  if (overrides === undefined) {
    return []
  }
  const diagnostics: string[] = []
  if (overrides.setBody !== undefined && Object.keys(overrides.setBody).length > 0) {
    const modeLabel =
      overrides.allowUnmodeledWireFields === false
        ? SET_BODY_STRICT_MODE
        : SET_BODY_ALLOW_UNMODELED_MODE
    diagnostics.push(`applied wireOverrides.setBody (${modeLabel})`)
  }
  if (overrides.removeBody !== undefined && overrides.removeBody.length > 0) {
    diagnostics.push(`applied wireOverrides.removeBody (${overrides.removeBody.length} pointer(s))`)
  }
  if (overrides.transformExpr !== undefined) {
    diagnostics.push(DIAGNOSTIC_TRANSFORM_APPLIED)
  }
  return diagnostics
}

function redactAuthHeaders(
  headers: Record<string, string>,
  authLocation: string | undefined,
  authName: string | undefined,
  authPrefix: string | undefined,
): Record<string, string> {
  if (authLocation !== AUTH_LOCATION_HEADER || !authName) {
    return headers
  }
  const lowerAuthName = authName.toLowerCase()
  const redacted: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] =
      name.toLowerCase() === lowerAuthName ? `${authPrefix ?? ''}${REDACTED_SENTINEL}` : value
  }
  return redacted
}

function redactAuthQueryInUrl(
  rawUrl: string,
  authLocation: string | undefined,
  authName: string | undefined,
): string {
  if (authLocation !== AUTH_LOCATION_QUERY || !authName) {
    return rawUrl
  }
  const parsed = new URL(rawUrl)
  if (parsed.searchParams.has(authName)) {
    parsed.searchParams.set(authName, REDACTED_SENTINEL)
  }
  return parsed.toString()
}

/**
 * Strip a redundant `/v1` or `/v1beta` pathname suffix when the caller did not
 * opt into trailing-slash verbatim mode and `operationPath` already begins
 * with that same version prefix.
 */
export function normalizeUserOriginBaseUrl(rawBaseUrl: string, operationPath: string): string {
  const trimmed = rawBaseUrl.trim()
  // Trailing slash explicitly activates verbatim target URL mode; never rewrite it.
  if (trimmed.endsWith(URL_TRAILING_SLASH)) return trimmed
  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    return trimmed
  }
  const cleanPathname = parsedUrl.pathname.replace(TRAILING_SLASH_STRIP_PATTERN, '')
  for (const prefix of DEDUP_PATH_PREFIXES) {
    if (cleanPathname.endsWith(prefix) && operationPath.startsWith(`${prefix}/`)) {
      const strippedPathname = cleanPathname.slice(0, cleanPathname.length - prefix.length)
      return `${parsedUrl.origin}${strippedPathname}${parsedUrl.search}${parsedUrl.hash}`
    }
  }
  return trimmed
}

/**
 * Preview the exact outbound HTTP request that would be sent for a protocol,
 * base URL, model, and optional {@link WireOverrideSpec}, with authentication
 * headers and query parameters redacted.
 */
export function previewWireRequest(options: PreviewWireRequestOptions): WireRequestPreview {
  const compiled = options.registry.resolveProtocol(options.protocolId)
  const operationName = options.operationName ?? DEFAULT_GENERATE_OPERATION
  const baseOperation = compiled.getOperation(operationName)
  if (baseOperation === undefined) {
    throw new Error(`protocol "${options.protocolId}" has no "${operationName}" operation`)
  }

  const trimmedBaseUrl = options.baseUrl.trim()
  const overrides = options.wireOverrides
  const diagnostics: string[] = [
    ...(trimmedBaseUrl.endsWith(URL_TRAILING_SLASH) ? [DIAGNOSTIC_VERBATIM_URL_MODE] : []),
    ...collectOverrideDiagnostics(overrides),
  ]

  const mergedOperation = overrides
    ? mergeOperationTransportOverrides(baseOperation, overrides)
    : baseOperation

  const sampleRequest = buildSampleCoreRequest(
    compiled,
    options.model,
    options.samplePrompt ?? DEFAULT_SAMPLE_PROMPT,
  )
  const encodedWire = compiled.encodeRequest(sampleRequest)
  const finalWire = overrides
    ? applyWireOverridesToJson(compiled, encodedWire, overrides)
    : encodedWire

  const wireBodyJson = JSON.stringify(JSON.parse(finalWire.raw), null, JSON_INDENT_SPACES)
  const builtRequest = buildProtocolHttpRequest({
    baseUrl: normalizeUserOriginBaseUrl(trimmedBaseUrl, mergedOperation.path),
    credential: PREVIEW_PLACEHOLDER_CREDENTIAL,
    operation: mergedOperation,
    body: wireBodyJson,
  })

  const headers = redactAuthHeaders(
    builtRequest.headers,
    mergedOperation.auth.location,
    mergedOperation.auth.name,
    mergedOperation.auth.prefix,
  )
  const resolvedUrl = redactAuthQueryInUrl(
    builtRequest.url,
    mergedOperation.auth.location,
    mergedOperation.auth.name,
  )

  return {
    resolvedUrl,
    method: builtRequest.method,
    headers,
    wireBodyJson,
    diagnostics,
  }
}
