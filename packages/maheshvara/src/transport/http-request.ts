/**
 * Protocol HTTP request builder matching Go `protocol.BuildHTTPRequest`,
 * enforcing CRLF injection protection and blocking caller overrides of
 * protected auth or hop-by-hop headers.
 */

import type { ProtocolOperationSpec } from '../spec/index.ts'
import { resolveTargetUrl } from './url.ts'

/** Transport kind identifier for Server-Sent Events streams. */
export const TRANSPORT_SSE = 'sse'

/** Transport kind identifier for newline-delimited JSON streams. */
export const TRANSPORT_NDJSON = 'ndjson'

const MEDIA_TYPE_JSON = 'application/json'
const MEDIA_TYPE_SSE = 'text/event-stream'
const MEDIA_TYPE_NDJSON = 'application/x-ndjson'
const HEADER_CONTENT_TYPE = 'Content-Type'
const HEADER_ACCEPT = 'Accept'
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const LINE_BREAK_OR_NUL_PATTERN = /[\r\n\0]/
const AUTH_LOCATION_HEADER = 'header'
const AUTH_LOCATION_QUERY = 'query'

const PROTECTED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-connection',
])

/** Options for constructing a validated outbound protocol HTTP request. */
export interface BuildProtocolHttpRequestOptions {
  readonly baseUrl: string
  readonly credential: string
  readonly operation: ProtocolOperationSpec
  readonly body?: string
  readonly parameters?: Readonly<Record<string, string>>
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly extraQuery?: Readonly<Record<string, string>>
}

/** Materialized outbound HTTP request ready for `fetch`. */
export interface ProtocolHttpRequest {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: string
}

/** Return the declared framing media type for an operation transport. */
export function getTransportContentType(transport: string): string {
  if (transport === TRANSPORT_SSE) return MEDIA_TYPE_SSE
  if (transport === TRANSPORT_NDJSON) return MEDIA_TYPE_NDJSON
  return MEDIA_TYPE_JSON
}

function assertSafeHeaderValue(value: string, label: string): void {
  if (LINE_BREAK_OR_NUL_PATTERN.test(value)) {
    throw new Error(`${label} contains a line break or null byte`)
  }
}

function assertValidHeaderName(name: string): void {
  if (!HEADER_NAME_PATTERN.test(name)) {
    throw new Error(`invalid HTTP header name "${name}"`)
  }
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase()
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower && existing !== name) {
      delete headers[existing]
    }
  }
  headers[name] = value
}

function applyQueryParameters(
  target: URL,
  operation: ProtocolOperationSpec,
  credential: string,
  extraQuery?: Readonly<Record<string, string>>,
): void {
  if (operation.query !== undefined) {
    for (const [key, value] of Object.entries(operation.query)) {
      target.searchParams.set(key, value)
    }
  }
  const auth = operation.auth
  const authQueryKey = auth.location === AUTH_LOCATION_QUERY ? auth.name : undefined
  if (extraQuery !== undefined) {
    for (const [key, value] of Object.entries(extraQuery)) {
      if (authQueryKey !== undefined && key === authQueryKey) {
        throw new Error(`extra query parameter cannot override auth parameter "${key}"`)
      }
      target.searchParams.set(key, value)
    }
  }
  if (auth.location === AUTH_LOCATION_QUERY) {
    if (!auth.name) {
      throw new Error('query auth operation requires a non-empty parameter name')
    }
    target.searchParams.set(auth.name, `${auth.prefix ?? ''}${credential}`)
  }
}

function applyHeaders(
  operation: ProtocolOperationSpec,
  credential: string,
  hasBody: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (hasBody) {
    setHeaderCaseInsensitive(headers, HEADER_CONTENT_TYPE, MEDIA_TYPE_JSON)
  }
  setHeaderCaseInsensitive(headers, HEADER_ACCEPT, getTransportContentType(operation.transport))
  if (operation.headers !== undefined) {
    for (const [name, value] of Object.entries(operation.headers)) {
      assertValidHeaderName(name)
      assertSafeHeaderValue(value, `operation header "${name}"`)
      setHeaderCaseInsensitive(headers, name, value)
    }
  }
  const auth = operation.auth
  const authHeaderLower =
    auth.location === AUTH_LOCATION_HEADER && auth.name ? auth.name.toLowerCase() : undefined
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      assertValidHeaderName(name)
      const lower = name.toLowerCase()
      if (PROTECTED_REQUEST_HEADERS.has(lower) || lower === authHeaderLower) {
        throw new Error(`extra header "${name}" is protected and cannot be overridden`)
      }
      assertSafeHeaderValue(value, `extra header "${name}"`)
      setHeaderCaseInsensitive(headers, name, value)
    }
  }
  if (auth.location === AUTH_LOCATION_HEADER) {
    if (!auth.name) {
      throw new Error('header auth operation requires a non-empty header name')
    }
    assertValidHeaderName(auth.name)
    assertSafeHeaderValue(credential, 'protocol credential')
    const prefix = auth.prefix ?? ''
    assertSafeHeaderValue(prefix, 'protocol auth prefix')
    setHeaderCaseInsensitive(headers, auth.name, `${prefix}${credential}`)
  }
  return headers
}

/**
 * Construct a validated outbound HTTP request for a declared protocol operation.
 */
export function buildProtocolHttpRequest(
  options: BuildProtocolHttpRequestOptions,
): ProtocolHttpRequest {
  const target = resolveTargetUrl(options.baseUrl, options.operation, options.parameters)
  applyQueryParameters(target, options.operation, options.credential, options.extraQuery)
  const headers = applyHeaders(
    options.operation,
    options.credential,
    options.body !== undefined,
    options.extraHeaders,
  )
  return {
    url: target.toString(),
    method: options.operation.method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  }
}
