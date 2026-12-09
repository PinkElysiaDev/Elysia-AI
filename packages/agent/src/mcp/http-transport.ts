import { lookup as dnsLookupPromises } from 'node:dns/promises'
import { isIP } from 'node:net'
import { type Disposable, isPlainRecord } from '@elysia-ai/kernel'
import { raceWithAbortSignal } from '../tools/pipeline-shared.ts'
import {
  buildMcpCallToolParams,
  buildMcpInitializeParams,
  createMcpError,
  createMcpJsonRpcError,
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_SHUTDOWN_GRACE_MS,
  JSONRPC_VERSION,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  MCP_PROTOCOL_VERSION,
  McpErrorCode,
  type McpLogger,
  McpMethod,
  type McpNotification,
  type McpServerConfig,
  type McpToolCallMeta,
  type McpToolCallResult,
  type McpToolDescriptor,
  type McpTransport,
  parseMcpToolCallResult,
  parseMcpToolsListPage,
} from './types.ts'

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_SERVER_ERROR_MIN = 500
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const HTTP_STATUS_OK_MIN = 200
const HTTP_STATUS_OK_MAX = 299
const HTTP_STATUS_ACCEPTED = 202
const HTTP_STATUS_NO_CONTENT = 204

const MAX_HTTP_RESPONSE_BYTES = 4_194_304
const MAX_HTTP_REDIRECTS = 3
const MAX_LIST_TOOLS_PAGES = 32
const SESSION_DELETE_TIMEOUT_MS = 2_000
const SSE_EVENT_DELIMITER = '\n\n'

const HTTP_METHOD_POST = 'POST'
const HTTP_METHOD_DELETE = 'DELETE'
const REDIRECT_MODE_MANUAL = 'manual' as const
const MCP_SESSION_HEADER = 'mcp-session-id'
const MCP_PROTOCOL_HEADER = 'mcp-protocol-version'
const CONTENT_TYPE_HEADER = 'content-type'
const LOCATION_HEADER = 'location'
const ACCEPT_HEADER_VALUE = 'application/json, text/event-stream'
const JSON_CONTENT_TYPE = 'application/json'
const SSE_CONTENT_TYPE = 'text/event-stream'
const AUTHORIZATION_HEADER_LOWER = 'authorization'
const COOKIE_HEADER_LOWER = 'cookie'
const UTF8_ENCODING = 'utf-8'
const SSE_DATA_PREFIX = 'data:'
const SSE_COMMENT_PREFIX = ':'
const CARRIAGE_RETURN_CHAR = '\r'
const CRLF_NORMALIZE_PATTERN = /\r\n?/g

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const BLOCKED_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
])
const BLOCKED_HOSTNAME_SUFFIXES: readonly string[] = Object.freeze([
  '.localhost',
  '.localdomain',
  '.local',
  '.internal',
])

const IPV4_FAMILY = 4 as const
const IPV6_FAMILY = 6 as const
const IPV4_OCTET_COUNT = 4
const IPV4_OCTET_BITS = 8
const IPV4_BIT_LENGTH = 32
const IPV4_MAX_OCTET = 255
const IPV4_ALL_BITS_MASK = 0xffff_ffff
const DECIMAL_RADIX = 10
const HEX_RADIX = 16
const IPV6_GROUP_COUNT = 8
const IPV6_GROUP_BITS = 16
const IPV6_MAX_GROUP = 0xffff
const IPV6_SPLIT_LIMIT = 2
const IPV6_TRANSLATED_ZERO_PREFIX_COUNT = 4
const IPV6_MAPPED_ZERO_PREFIX_COUNT = 5
const IPV6_COMPAT_ZERO_PREFIX_COUNT = 6
const IPV6_MAPPED_TAG_GROUP = 0xffff
const IPV6_DISCARD_PREFIX_GROUP = 0x0100
const IPV6_TEREDO_FIRST_GROUP = 0x2001
const IPV6_NAT64_FIRST_GROUP = 0x0064
const IPV6_NAT64_SECOND_GROUP = 0xff9b
const IPV6_NAT64_LOCAL_THIRD_GROUP = 0x0001
const IPV6_SIX_TO_FOUR_PREFIX = 0x2002
const IPV6_ULA_MASK = 0xfe00
const IPV6_ULA_PREFIX = 0xfc00
const IPV6_LINK_LOCAL_MASK = 0xffc0
const IPV6_LINK_LOCAL_PREFIX = 0xfe80
const IPV6_SITE_LOCAL_PREFIX = 0xfec0
const IPV6_MULTICAST_MASK = 0xff00
const IPV6_MULTICAST_PREFIX = 0xff00
const IPV6_ZONE_DELIMITER = '%'
const IPV6_DOUBLE_COLON = '::'
const IPV6_SINGLE_COLON = ':'
const IPV4_DECIMAL_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/
const IPV6_HEX_GROUP_PATTERN = /^[0-9a-f]{1,4}$/

interface Ipv4CidrRange {
  readonly network: number
  readonly prefixLength: number
}

const IPV4_BLOCKED_CIDR_RANGES: readonly Ipv4CidrRange[] = Object.freeze([
  { network: 0x0000_0000, prefixLength: 8 },
  { network: 0x0a00_0000, prefixLength: 8 },
  { network: 0x6440_0000, prefixLength: 10 },
  { network: 0x7f00_0000, prefixLength: 8 },
  { network: 0xa9fe_0000, prefixLength: 16 },
  { network: 0xac10_0000, prefixLength: 12 },
  { network: 0xc000_0000, prefixLength: 24 },
  { network: 0xc0a8_0000, prefixLength: 16 },
  { network: 0xc612_0000, prefixLength: 15 },
  { network: 0xe000_0000, prefixLength: 4 },
  { network: 0xf000_0000, prefixLength: 4 },
])

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

/**
 * Single resolved IP address record returned by {@link McpDnsLookupFn}.
 */
export interface McpResolvedAddress {
  readonly address: string
  readonly family: 4 | 6
}

/** Injectable DNS resolver inspecting A/AAAA records for SSRF checks. */
export type McpDnsLookupFn = (
  hostname: string,
  signal: AbortSignal,
) => Promise<readonly McpResolvedAddress[]>

/** Injectable Fetch API function used by {@link HttpMcpTransport}. */
export type McpFetchFn = (url: string, init: RequestInit) => Promise<Response>

/** Dynamic header supplier enabling secret lookup via `ctx.config.getSecret()` per request. */
export type McpHeaderResolver = () =>
  | Promise<Readonly<Record<string, string>>>
  | Readonly<Record<string, string>>

/**
 * Construction options for {@link HttpMcpTransport}.
 */
export interface HttpMcpTransportOptions {
  /** Declarative server configuration (`transport` must be `'streamable_http'`). */
  readonly config: McpServerConfig
  /** Default request timeout in milliseconds. */
  readonly defaultTimeoutMs?: number
  /** Optional dynamic header resolver merged on top of static `config.headers`. */
  readonly resolveHeaders?: McpHeaderResolver
  /** Optional structured logger for HTTP/SSE diagnostics. */
  readonly logger?: McpLogger
  /** Injectable HTTP fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchFn?: McpFetchFn
  /** Injectable DNS resolver for SSRF checks (defaults to `node:dns/promises.lookup`). */
  readonly dnsLookup?: McpDnsLookupFn
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1)
  }
  return hostname
}

function trimTrailingDots(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '.') {
    end -= 1
  }
  return end === value.length ? value : value.slice(0, end)
}

function normalizeHostname(rawHostname: string): string {
  return trimTrailingDots(stripIpv6Brackets(rawHostname.trim().toLowerCase()))
}

function parseIpv4ToUint32(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== IPV4_OCTET_COUNT) return null

  let result = 0
  for (const part of parts) {
    if (!IPV4_DECIMAL_OCTET_PATTERN.test(part)) return null
    const octet = Number.parseInt(part, DECIMAL_RADIX)
    if (octet > IPV4_MAX_OCTET) return null
    result = ((result << IPV4_OCTET_BITS) | octet) >>> 0
  }
  return result
}

function isBlockedIpv4Uint32(addressInt: number): boolean {
  for (const range of IPV4_BLOCKED_CIDR_RANGES) {
    const mask = (IPV4_ALL_BITS_MASK << (IPV4_BIT_LENGTH - range.prefixLength)) >>> 0
    if ((addressInt & mask) >>> 0 === range.network) {
      return true
    }
  }
  return false
}

function expandEmbeddedIpv4Tail(rawIpv6: string): string | null {
  const lastColonIndex = rawIpv6.lastIndexOf(IPV6_SINGLE_COLON)
  if (lastColonIndex < 0) return null

  const tail = rawIpv6.slice(lastColonIndex + 1)
  const ipv4Int = parseIpv4ToUint32(tail)
  if (ipv4Int === null) return null

  const highGroup = (ipv4Int >>> IPV6_GROUP_BITS).toString(HEX_RADIX)
  const lowGroup = (ipv4Int & IPV6_MAX_GROUP).toString(HEX_RADIX)
  return `${rawIpv6.slice(0, lastColonIndex + 1)}${highGroup}:${lowGroup}`
}

function parseHexGroupSegment(segment: string): readonly number[] | null {
  if (segment.length === 0) return []
  const groups: number[] = []
  for (const token of segment.split(IPV6_SINGLE_COLON)) {
    if (!IPV6_HEX_GROUP_PATTERN.test(token)) return null
    groups.push(Number.parseInt(token, HEX_RADIX))
  }
  return groups
}

function toIpv6Tuple(groups: readonly number[]): Ipv6Groups | null {
  if (groups.length !== IPV6_GROUP_COUNT) return null
  return groups as unknown as Ipv6Groups
}

function parseIpv6Groups(rawIp: string): Ipv6Groups | null {
  const normalized = rawIp.includes('.') ? expandEmbeddedIpv4Tail(rawIp) : rawIp
  if (normalized === null) return null

  const parts = normalized.split(IPV6_DOUBLE_COLON)
  if (parts.length > IPV6_SPLIT_LIMIT) return null

  const [left = '', right = ''] = parts
  if (parts.length === 1) {
    const full = parseHexGroupSegment(left)
    return full !== null ? toIpv6Tuple(full) : null
  }

  const leftGroups = parseHexGroupSegment(left)
  const rightGroups = parseHexGroupSegment(right)
  if (leftGroups === null || rightGroups === null) return null

  const missingZeros = IPV6_GROUP_COUNT - leftGroups.length - rightGroups.length
  if (missingZeros < 1) return null
  return toIpv6Tuple([...leftGroups, ...new Array<number>(missingZeros).fill(0), ...rightGroups])
}

function hasAllZeroPrefix(groups: readonly number[], count: number): boolean {
  for (let index = 0; index < count; index += 1) {
    if (groups[index] !== 0) return false
  }
  return true
}

function combineTwoGroupsToIpv4Uint32(highGroup: number, lowGroup: number): number {
  return ((highGroup << IPV6_GROUP_BITS) | lowGroup) >>> 0
}

function isBlockedIpv6Groups(groups: Ipv6Groups): boolean {
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups
  const isZeroOrMapped =
    hasAllZeroPrefix(groups, IPV6_COMPAT_ZERO_PREFIX_COUNT) ||
    (hasAllZeroPrefix(groups, IPV6_MAPPED_ZERO_PREFIX_COUNT) && sixth === IPV6_MAPPED_TAG_GROUP) ||
    (hasAllZeroPrefix(groups, IPV6_TRANSLATED_ZERO_PREFIX_COUNT) &&
      fifth === IPV6_MAPPED_TAG_GROUP &&
      sixth === 0)
  if (isZeroOrMapped) return true

  const isLocalOrReserved =
    (first & IPV6_ULA_MASK) === IPV6_ULA_PREFIX ||
    (first & IPV6_LINK_LOCAL_MASK) === IPV6_LINK_LOCAL_PREFIX ||
    (first & IPV6_LINK_LOCAL_MASK) === IPV6_SITE_LOCAL_PREFIX ||
    (first & IPV6_MULTICAST_MASK) === IPV6_MULTICAST_PREFIX ||
    (first === IPV6_DISCARD_PREFIX_GROUP && second === 0 && third === 0 && fourth === 0) ||
    (first === IPV6_TEREDO_FIRST_GROUP && second === 0) ||
    (first === IPV6_NAT64_FIRST_GROUP &&
      second === IPV6_NAT64_SECOND_GROUP &&
      third === IPV6_NAT64_LOCAL_THIRD_GROUP)
  if (isLocalOrReserved) return true

  if (
    first === IPV6_NAT64_FIRST_GROUP &&
    second === IPV6_NAT64_SECOND_GROUP &&
    hasAllZeroPrefix(groups.slice(IPV6_SPLIT_LIMIT), IPV4_OCTET_COUNT)
  ) {
    return isBlockedIpv4Uint32(combineTwoGroupsToIpv4Uint32(seventh, eighth))
  }
  if (first === IPV6_SIX_TO_FOUR_PREFIX) {
    return isBlockedIpv4Uint32(combineTwoGroupsToIpv4Uint32(second, third))
  }
  return false
}

/**
 * Determine whether a hostname targets localhost, link-local, or cloud metadata internal domains.
 *
 * @param hostname - Raw or normalized hostname string.
 * @returns `true` if the hostname must be blocked under default SSRF policy.
 */
export function isBlockedMcpHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  if (normalized.length === 0 || BLOCKED_EXACT_HOSTNAMES.has(normalized)) {
    return true
  }
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/**
 * Determine whether an IPv4 or IPv6 literal belongs to a private, loopback, link-local,
 * cloud metadata, unspecified, multicast, IPv4-mapped, or otherwise non-public address range.
 *
 * @param ipAddress - Candidate IPv4 or IPv6 literal (with or without IPv6 brackets).
 * @returns `true` when the address is private, reserved, or malformed (fail-closed).
 */
export function isPrivateOrReservedIp(ipAddress: string): boolean {
  const normalized = stripIpv6Brackets(ipAddress.trim().toLowerCase())
  if (normalized.length === 0 || normalized.includes(IPV6_ZONE_DELIMITER)) {
    return true
  }
  const ipv4Int = parseIpv4ToUint32(normalized)
  if (ipv4Int !== null) {
    return isBlockedIpv4Uint32(ipv4Int)
  }
  const ipv6Groups = parseIpv6Groups(normalized)
  return ipv6Groups !== null ? isBlockedIpv6Groups(ipv6Groups) : true
}

function defaultMcpDnsLookup(
  hostname: string,
  signal: AbortSignal,
): Promise<readonly McpResolvedAddress[]> {
  signal.throwIfAborted()
  const lookupPromise = dnsLookupPromises(hostname, { all: true, verbatim: true }).then((entries) =>
    entries.map((entry) =>
      Object.freeze({
        address: entry.address,
        family: entry.family === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY,
      }),
    ),
  )
  return raceWithAbortSignal(lookupPromise, signal)
}

function parseAndValidateHttpSyntax(rawUrl: string): {
  readonly url: URL
  readonly bareHost: string
} {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw createMcpError(
      McpErrorCode.INVALID_CONFIG,
      `Invalid Streamable HTTP MCP URL "${rawUrl}"`,
      { httpStatus: HTTP_STATUS_BAD_REQUEST, details: { url: rawUrl } },
    )
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw createMcpError(
      McpErrorCode.SSRF_BLOCKED,
      `Blocked disallowed MCP URL scheme "${url.protocol}"; only http: and https: are allowed`,
      { httpStatus: HTTP_STATUS_FORBIDDEN, details: { protocol: url.protocol } },
    )
  }

  if (url.username.length > 0 || url.password.length > 0) {
    throw createMcpError(
      McpErrorCode.SSRF_BLOCKED,
      'Blocked MCP URL containing embedded userinfo credentials',
      { httpStatus: HTTP_STATUS_FORBIDDEN },
    )
  }

  return { url, bareHost: normalizeHostname(url.hostname) }
}

function assertResolvedAddressesPublic(
  bareHost: string,
  addresses: readonly McpResolvedAddress[],
): void {
  if (addresses.length === 0) {
    throw createMcpError(
      McpErrorCode.TRANSPORT_ERROR,
      `DNS lookup returned no addresses for MCP host "${bareHost}"`,
      { retryable: true, details: { hostname: bareHost } },
    )
  }
  for (const record of addresses) {
    if (isPrivateOrReservedIp(record.address)) {
      throw createMcpError(
        McpErrorCode.SSRF_BLOCKED,
        `Blocked SSRF target: MCP host "${bareHost}" resolved to private address "${record.address}"`,
        {
          httpStatus: HTTP_STATUS_FORBIDDEN,
          details: { hostname: bareHost, address: record.address },
        },
      )
    }
  }
}

/**
 * Validate a Streamable HTTP MCP endpoint URL against scheme, embedded credentials,
 * private/loopback hostname, literal IP, and resolved DNS SSRF rules.
 *
 * @param rawUrl - Candidate endpoint or redirect target URL.
 * @param options - Private network opt-in, DNS resolver, and cancellation signal.
 * @returns Validated {@link URL} instance.
 * @throws {ElysiaError} With `MCP_SSRF_BLOCKED` (403) when blocked by SSRF rules.
 */
export async function validateMcpHttpUrl(
  rawUrl: string,
  options: {
    readonly allowPrivateNetwork: boolean
    readonly dnsLookup: McpDnsLookupFn
    readonly signal: AbortSignal
  },
): Promise<URL> {
  const { url, bareHost } = parseAndValidateHttpSyntax(rawUrl)
  if (options.allowPrivateNetwork) {
    return url
  }

  if (isBlockedMcpHostname(bareHost)) {
    throw createMcpError(
      McpErrorCode.SSRF_BLOCKED,
      `Blocked non-public MCP hostname "${bareHost}"`,
      { httpStatus: HTTP_STATUS_FORBIDDEN, details: { hostname: bareHost } },
    )
  }

  const ipFamily = isIP(bareHost)
  if (ipFamily === IPV4_FAMILY || ipFamily === IPV6_FAMILY) {
    if (isPrivateOrReservedIp(bareHost)) {
      throw createMcpError(
        McpErrorCode.SSRF_BLOCKED,
        `Blocked private or reserved MCP IP address "${bareHost}"`,
        { httpStatus: HTTP_STATUS_FORBIDDEN, details: { address: bareHost } },
      )
    }
    return url
  }

  const addresses = await raceWithAbortSignal(
    options.dnsLookup(bareHost, options.signal),
    options.signal,
  )
  assertResolvedAddressesPublic(bareHost, addresses)
  return url
}

function normalizeMediaType(headerValue: string | null): string {
  if (!headerValue) return ''
  const [mediaType = ''] = headerValue.split(';')
  return mediaType.trim().toLowerCase()
}

function isRetryableHttpStatus(status: number): boolean {
  return status === HTTP_STATUS_TOO_MANY_REQUESTS || status >= HTTP_STATUS_SERVER_ERROR_MIN
}

function stripCrossOriginSensitiveHeaders(
  headers: Readonly<Record<string, string>>,
  fromOrigin: string,
  toOrigin: string,
): Record<string, string> {
  if (fromOrigin === toOrigin) {
    return { ...headers }
  }
  const filtered: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === AUTHORIZATION_HEADER_LOWER || lower === COOKIE_HEADER_LOWER) continue
    filtered[key] = value
  }
  return filtered
}

function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader
    .cancel()
    .catch(() => {})
    .finally(() => {
      try {
        reader.releaseLock()
      } catch {
        // Lock already released.
      }
    })
}

async function readBoundedResponseText(
  response: Response,
  signal: AbortSignal,
  serverId: string,
): Promise<string> {
  if (!response.body) {
    return raceWithAbortSignal(response.text(), signal)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder(UTF8_ENCODING, { fatal: false })
  const parts: string[] = []
  let totalBytes = 0

  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await raceWithAbortSignal(reader.read(), signal)
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
        throw createMcpError(
          McpErrorCode.PROTOCOL_ERROR,
          `MCP HTTP response from "${serverId}" exceeded ${String(MAX_HTTP_RESPONSE_BYTES)} byte limit`,
          { details: { serverId, maxBytes: MAX_HTTP_RESPONSE_BYTES } },
        )
      }
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  } finally {
    cancelReaderQuietly(reader)
  }
}

type MatchedJsonRpcResult =
  | { readonly isFound: true; readonly value: unknown }
  | { readonly isFound: false }

interface ParsedJsonRpcEnvelope {
  readonly matchedResult: MatchedJsonRpcResult
  readonly notifications: readonly McpNotification[]
}

function extractResponseOrThrow(
  frame: Readonly<Record<string, unknown>>,
  serverId: string,
  method: string,
): unknown {
  if (isPlainRecord(frame.error)) {
    throw createMcpJsonRpcError(serverId, method, frame.error)
  }
  return frame.result
}

function processJsonRpcPayload(
  rawJson: string,
  expectedId: JsonRpcId,
  serverId: string,
  method: string,
): ParsedJsonRpcEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error: unknown) {
    throw createMcpError(
      McpErrorCode.PROTOCOL_ERROR,
      `MCP HTTP server "${serverId}" returned invalid JSON payload`,
      { cause: error, details: { serverId, method } },
    )
  }

  const frames = Array.isArray(parsed) ? parsed : [parsed]
  const notifications: McpNotification[] = []
  let matchedResult: MatchedJsonRpcResult = { isFound: false }

  for (const frame of frames) {
    if (!isPlainRecord(frame)) continue
    if (frame.id === expectedId) {
      matchedResult = { isFound: true, value: extractResponseOrThrow(frame, serverId, method) }
      continue
    }
    if (frame.id === undefined && typeof frame.method === 'string') {
      notifications.push({
        method: frame.method,
        params: isPlainRecord(frame.params) ? frame.params : undefined,
      })
    }
  }

  return { matchedResult, notifications }
}

function extractSseEventData(rawBlock: string): string | null {
  const dataLines: string[] = []
  for (const rawLine of rawBlock.split('\n')) {
    if (rawLine.length === 0 || rawLine.startsWith(SSE_COMMENT_PREFIX)) continue
    if (!rawLine.startsWith(SSE_DATA_PREFIX)) continue
    const afterColon = rawLine.slice(SSE_DATA_PREFIX.length)
    dataLines.push(afterColon.startsWith(' ') ? afterColon.slice(1) : afterColon)
  }
  return dataLines.length > 0 ? dataLines.join('\n') : null
}

/**
 * Streamable HTTP MCP client supporting `application/json` and `text/event-stream` (SSE)
 * responses, `Mcp-Session-Id` tracking, custom/dynamic headers, SSRF protection, timeouts,
 * `AbortSignal` cancellation, and injectable `fetchFn`.
 */
export class HttpMcpTransport implements McpTransport {
  /** Configured identifier of the owning MCP server. */
  readonly serverId: string
  readonly #config: McpServerConfig
  readonly #endpointUrl: string
  readonly #defaultTimeoutMs: number
  readonly #allowPrivateNetwork: boolean
  readonly #resolveHeaders: McpHeaderResolver | undefined
  readonly #logger: McpLogger | undefined
  readonly #fetchFn: McpFetchFn
  readonly #dnsLookup: McpDnsLookupFn

  #isConnected = false
  #sessionId: string | null = null
  #nextRequestId = 1
  #closeController = new AbortController()
  readonly #notificationHandlers = new Set<(notification: McpNotification) => void>()
  readonly #closeHandlers = new Set<(reason?: Error) => void>()

  /**
   * Construct an {@link HttpMcpTransport} for a configured `streamable_http` MCP server.
   *
   * @param options - Server config, optional header resolver, logger, fetch, and DNS hooks.
   */
  constructor(options: HttpMcpTransportOptions) {
    if (!options.config.url || options.config.url.trim().length === 0) {
      throw createMcpError(
        McpErrorCode.INVALID_CONFIG,
        `Streamable HTTP MCP server "${options.config.id}" requires a non-empty "url"`,
        { httpStatus: HTTP_STATUS_BAD_REQUEST, details: { serverId: options.config.id } },
      )
    }
    this.serverId = options.config.id
    this.#config = options.config
    this.#endpointUrl = options.config.url.trim()
    this.#defaultTimeoutMs =
      options.config.timeoutMs ?? options.defaultTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS
    this.#allowPrivateNetwork = options.config.allowPrivateNetwork === true
    this.#resolveHeaders = options.resolveHeaders
    this.#logger = options.logger
    this.#fetchFn = options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.#dnsLookup = options.dnsLookup ?? defaultMcpDnsLookup
  }

  /** Whether the HTTP MCP session has completed initialization. */
  get isConnected(): boolean {
    return this.#isConnected
  }

  /** Current `Mcp-Session-Id` negotiated with the remote MCP server, if any. */
  get sessionId(): string | null {
    return this.#sessionId
  }

  /**
   * Validate target endpoint SSRF policy and complete MCP `initialize` +
   * `notifications/initialized` over Streamable HTTP.
   *
   * @param signal - Optional cancellation signal aborting connection setup.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#isConnected) return
    signal?.throwIfAborted()
    if (this.#closeController.signal.aborted) {
      this.#closeController = new AbortController()
    }
    this.#sessionId = null

    await this.#sendRpcRequest(McpMethod.INITIALIZE, buildMcpInitializeParams(), {
      signal,
      timeoutMs: this.#defaultTimeoutMs,
    })
    await this.#sendRpcNotification(McpMethod.INITIALIZED_NOTIFICATION, undefined, {
      signal,
      timeoutMs: this.#defaultTimeoutMs,
    })
    this.#isConnected = true
  }

  /**
   * Fetch all tool descriptors exposed by the HTTP MCP server across paginated `tools/list` pages.
   *
   * @param signal - Optional cancellation signal.
   * @returns Frozen list of {@link McpToolDescriptor} entries.
   */
  async listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]> {
    this.#assertConnected()
    const collected: McpToolDescriptor[] = []
    let cursor: string | undefined

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page += 1) {
      signal?.throwIfAborted()
      const params = cursor !== undefined ? { cursor } : undefined
      const raw = await this.#sendRpcRequest(McpMethod.TOOLS_LIST, params, {
        signal,
        timeoutMs: this.#defaultTimeoutMs,
      })
      const parsedPage = parseMcpToolsListPage(raw, this.serverId)
      collected.push(...parsedPage.tools)
      if (!parsedPage.nextCursor) {
        return Object.freeze(collected)
      }
      cursor = parsedPage.nextCursor
    }

    throw createMcpError(
      McpErrorCode.PROTOCOL_ERROR,
      `MCP HTTP server "${this.serverId}" exceeded maximum tools/list pagination depth`,
      { details: { serverId: this.serverId } },
    )
  }

  /**
   * Invoke a remote MCP tool over Streamable HTTP `tools/call`.
   *
   * @param toolName - Raw server-local tool name.
   * @param args - Validated input object.
   * @param meta - Optional session correlation metadata, timeout override, and abort signal.
   * @returns Normalized {@link McpToolCallResult}.
   */
  async callTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    meta?: McpToolCallMeta,
  ): Promise<McpToolCallResult> {
    this.#assertConnected()
    const rawResult = await this.#sendRpcRequest(
      McpMethod.TOOLS_CALL,
      buildMcpCallToolParams(toolName, args, meta),
      {
        signal: meta?.signal,
        timeoutMs: meta?.timeoutMs ?? this.#defaultTimeoutMs,
      },
    )
    return parseMcpToolCallResult(rawResult, this.serverId, toolName)
  }

  /**
   * Subscribe to JSON-RPC notifications received inside SSE response streams.
   *
   * @param handler - Callback invoked for each received {@link McpNotification}.
   * @returns Synchronous {@link Disposable} detaching the handler.
   */
  onNotification(handler: (notification: McpNotification) => void): Disposable {
    this.#notificationHandlers.add(handler)
    return () => {
      this.#notificationHandlers.delete(handler)
    }
  }

  /**
   * Subscribe to unexpected session expirations or transport disconnects.
   *
   * @param handler - Callback invoked when the remote HTTP session is invalidated.
   * @returns Synchronous {@link Disposable} detaching the handler.
   */
  onClose(handler: (reason?: Error) => void): Disposable {
    this.#closeHandlers.add(handler)
    return () => {
      this.#closeHandlers.delete(handler)
    }
  }

  /**
   * Abort active HTTP/SSE calls and issue a best-effort `DELETE` to terminate the remote
   * `Mcp-Session-Id` cleanly.
   *
   * @param options - Optional graceful teardown window in milliseconds.
   */
  async close(options?: { readonly graceMs?: number }): Promise<void> {
    const activeSessionId = this.#sessionId
    this.#isConnected = false
    this.#sessionId = null
    this.#closeController.abort(
      createMcpError(
        McpErrorCode.TRANSPORT_CLOSED,
        `MCP HTTP transport "${this.serverId}" closed`,
        { details: { serverId: this.serverId } },
      ),
    )

    if (!activeSessionId) return
    const deleteBudgetMs = Math.min(
      options?.graceMs ?? DEFAULT_MCP_SHUTDOWN_GRACE_MS,
      SESSION_DELETE_TIMEOUT_MS,
    )
    await this.#deleteRemoteSessionBestEffort(activeSessionId, deleteBudgetMs)
  }

  #assertConnected(): void {
    if (!this.#isConnected) {
      throw createMcpError(
        McpErrorCode.TRANSPORT_CLOSED,
        `MCP HTTP transport "${this.serverId}" is not connected`,
        { retryable: true, details: { serverId: this.serverId } },
      )
    }
  }

  async #deleteRemoteSessionBestEffort(sessionId: string, timeoutMs: number): Promise<void> {
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      const headers = await this.#buildRequestHeaders(sessionId)
      const validatedUrl = await validateMcpHttpUrl(this.#endpointUrl, {
        allowPrivateNetwork: this.#allowPrivateNetwork,
        dnsLookup: this.#dnsLookup,
        signal,
      })
      await raceWithAbortSignal(
        this.#fetchFn(validatedUrl.href, {
          method: HTTP_METHOD_DELETE,
          headers,
          redirect: REDIRECT_MODE_MANUAL,
          signal,
        }),
        signal,
      )
    } catch {
      // Best-effort session teardown; ignore network failures during close.
    }
  }

  async #buildRequestHeaders(sessionIdOverride?: string | null): Promise<Record<string, string>> {
    const dynamicHeaders = this.#resolveHeaders ? await this.#resolveHeaders() : undefined
    const headers: Record<string, string> = {
      ...this.#config.headers,
      ...dynamicHeaders,
      accept: ACCEPT_HEADER_VALUE,
      [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE,
      [MCP_PROTOCOL_HEADER]: MCP_PROTOCOL_VERSION,
    }
    const effectiveSessionId = sessionIdOverride !== undefined ? sessionIdOverride : this.#sessionId
    if (effectiveSessionId) {
      headers[MCP_SESSION_HEADER] = effectiveSessionId
    }
    return headers
  }

  #resolveRedirectHop(
    response: Response,
    validatedUrl: URL,
    currentHeaders: Readonly<Record<string, string>>,
  ): { readonly nextUrl: string; readonly nextHeaders: Record<string, string> } {
    const location = response.headers.get(LOCATION_HEADER)
    void response.body?.cancel().catch(() => {})
    if (!location) {
      throw createMcpError(
        McpErrorCode.TRANSPORT_ERROR,
        `MCP HTTP server "${this.serverId}" redirect response missing Location header`,
        { details: { serverId: this.serverId, status: response.status } },
      )
    }
    const nextUrl = new URL(location, validatedUrl)
    return {
      nextUrl: nextUrl.href,
      nextHeaders: stripCrossOriginSensitiveHeaders(
        currentHeaders,
        validatedUrl.origin,
        nextUrl.origin,
      ),
    }
  }

  async #fetchWithSsrfRedirects(
    bodyJson: string,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<Response> {
    let currentUrl = this.#endpointUrl
    let currentHeaders: Record<string, string> = { ...headers }

    for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
      const validatedUrl = await validateMcpHttpUrl(currentUrl, {
        allowPrivateNetwork: this.#allowPrivateNetwork,
        dnsLookup: this.#dnsLookup,
        signal,
      })
      const response = await raceWithAbortSignal(
        this.#fetchFn(validatedUrl.href, {
          method: HTTP_METHOD_POST,
          headers: currentHeaders,
          body: bodyJson,
          redirect: REDIRECT_MODE_MANUAL,
          signal,
        }),
        signal,
      )
      if (!REDIRECT_STATUS_CODES.has(response.status)) {
        return response
      }
      if (hop === MAX_HTTP_REDIRECTS) {
        void response.body?.cancel().catch(() => {})
        break
      }
      const next = this.#resolveRedirectHop(response, validatedUrl, currentHeaders)
      currentUrl = next.nextUrl
      currentHeaders = next.nextHeaders
    }

    throw createMcpError(
      McpErrorCode.TRANSPORT_ERROR,
      `MCP HTTP server "${this.serverId}" exceeded redirect limit (${String(MAX_HTTP_REDIRECTS)})`,
      { details: { serverId: this.serverId } },
    )
  }

  #captureSessionIdHeader(response: Response): void {
    const incomingSessionId = response.headers.get(MCP_SESSION_HEADER)
    if (incomingSessionId && incomingSessionId.trim().length > 0) {
      this.#sessionId = incomingSessionId.trim()
    }
  }

  #assertHttpOk(response: Response, method: string): void {
    if (response.status >= HTTP_STATUS_OK_MIN && response.status <= HTTP_STATUS_OK_MAX) {
      return
    }
    void response.body?.cancel().catch(() => {})
    if (response.status === HTTP_STATUS_NOT_FOUND && this.#sessionId !== null) {
      const expiredError = createMcpError(
        McpErrorCode.TRANSPORT_CLOSED,
        `MCP HTTP session "${this.#sessionId}" expired on "${this.serverId}" (HTTP 404)`,
        {
          httpStatus: HTTP_STATUS_NOT_FOUND,
          retryable: true,
          details: { serverId: this.serverId },
        },
      )
      this.#handleSessionExpired(expiredError)
      throw expiredError
    }
    throw createMcpError(
      McpErrorCode.TRANSPORT_ERROR,
      `MCP HTTP server "${this.serverId}" returned HTTP ${String(response.status)} for "${method}"`,
      {
        httpStatus: response.status,
        retryable: isRetryableHttpStatus(response.status),
        details: { serverId: this.serverId, method, status: response.status },
      },
    )
  }

  async #executeWithCombinedSignal<T>(
    method: string,
    options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
    operation: (combinedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    options.signal?.throwIfAborted()
    const timeoutController = new AbortController()
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort(
        createMcpError(
          McpErrorCode.REQUEST_TIMEOUT,
          `MCP HTTP request "${method}" to "${this.serverId}" timed out after ${String(options.timeoutMs)}ms`,
          {
            httpStatus: HTTP_STATUS_GATEWAY_TIMEOUT,
            retryable: true,
            details: { serverId: this.serverId, method, timeoutMs: options.timeoutMs },
          },
        ),
      )
    }, options.timeoutMs)
    timeoutHandle.unref?.()

    const signals: AbortSignal[] = [this.#closeController.signal, timeoutController.signal]
    if (options.signal) signals.push(options.signal)
    const combinedSignal = AbortSignal.any(signals)

    try {
      return await operation(combinedSignal)
    } finally {
      clearTimeout(timeoutHandle)
    }
  }

  async #sendRpcNotification(
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  ): Promise<void> {
    const notification: JsonRpcNotification =
      params !== undefined
        ? { jsonrpc: JSONRPC_VERSION, method, params }
        : { jsonrpc: JSONRPC_VERSION, method }

    await this.#executeWithCombinedSignal(method, options, async (combinedSignal) => {
      const headers = await this.#buildRequestHeaders()
      const response = await this.#fetchWithSsrfRedirects(
        JSON.stringify(notification),
        headers,
        combinedSignal,
      )
      this.#captureSessionIdHeader(response)
      if (response.status === HTTP_STATUS_ACCEPTED || response.status === HTTP_STATUS_NO_CONTENT) {
        void response.body?.cancel().catch(() => {})
        return
      }
      this.#assertHttpOk(response, method)
      void response.body?.cancel().catch(() => {})
    })
  }

  async #sendRpcRequest(
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  ): Promise<unknown> {
    const id = this.#nextRequestId
    this.#nextRequestId += 1
    const request: JsonRpcRequest =
      params !== undefined
        ? { jsonrpc: JSONRPC_VERSION, id, method, params }
        : { jsonrpc: JSONRPC_VERSION, id, method }

    return this.#executeWithCombinedSignal(method, options, async (combinedSignal) => {
      const headers = await this.#buildRequestHeaders()
      const response = await this.#fetchWithSsrfRedirects(
        JSON.stringify(request),
        headers,
        combinedSignal,
      )
      this.#captureSessionIdHeader(response)
      this.#assertHttpOk(response, method)

      const mediaType = normalizeMediaType(response.headers.get(CONTENT_TYPE_HEADER))
      if (mediaType === SSE_CONTENT_TYPE) {
        return this.#readSseResponse(response, id, method, combinedSignal)
      }
      return this.#readJsonResponse(response, id, method, combinedSignal)
    })
  }

  async #readJsonResponse(
    response: Response,
    expectedId: JsonRpcId,
    method: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const rawText = await readBoundedResponseText(response, signal, this.serverId)
    const envelope = processJsonRpcPayload(rawText, expectedId, this.serverId, method)
    this.#emitNotifications(envelope.notifications)
    if (!envelope.matchedResult.isFound) {
      throw createMcpError(
        McpErrorCode.PROTOCOL_ERROR,
        `MCP HTTP server "${this.serverId}" JSON response did not contain id ${String(expectedId)}`,
        { details: { serverId: this.serverId, method, expectedId } },
      )
    }
    return envelope.matchedResult.value
  }

  async #readSseResponse(
    response: Response,
    expectedId: JsonRpcId,
    method: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!response.body) {
      throw createMcpError(
        McpErrorCode.PROTOCOL_ERROR,
        `MCP HTTP server "${this.serverId}" returned empty SSE body for "${method}"`,
        { details: { serverId: this.serverId, method } },
      )
    }

    const reader = response.body.getReader()
    try {
      const matched = await this.#consumeSseStream(reader, expectedId, method, signal)
      if (!matched.isFound) {
        throw createMcpError(
          McpErrorCode.PROTOCOL_ERROR,
          `MCP SSE stream from "${this.serverId}" ended before delivering response id ${String(expectedId)}`,
          { details: { serverId: this.serverId, method, expectedId } },
        )
      }
      return matched.value
    } finally {
      cancelReaderQuietly(reader)
    }
  }

  async #consumeSseStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    expectedId: JsonRpcId,
    method: string,
    signal: AbortSignal,
  ): Promise<MatchedJsonRpcResult> {
    const decoder = new TextDecoder(UTF8_ENCODING, { fatal: false })
    let buffer = ''
    let hasTrailingCr = false
    let totalBytes = 0

    while (true) {
      signal.throwIfAborted()
      const { done, value } = await raceWithAbortSignal(reader.read(), signal)
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
        throw createMcpError(
          McpErrorCode.PROTOCOL_ERROR,
          `MCP SSE stream from "${this.serverId}" exceeded byte limit`,
          { details: { serverId: this.serverId, maxBytes: MAX_HTTP_RESPONSE_BYTES } },
        )
      }
      const rawChunk: string =
        (hasTrailingCr ? CARRIAGE_RETURN_CHAR : '') + decoder.decode(value, { stream: true })
      hasTrailingCr = rawChunk.endsWith(CARRIAGE_RETURN_CHAR)
      const readyText = hasTrailingCr ? rawChunk.slice(0, -1) : rawChunk
      buffer += readyText.replace(CRLF_NORMALIZE_PATTERN, '\n')
      const step = this.#drainSseBuffer(buffer, expectedId, method)
      buffer = step.remaining
      if (step.matchedResult.isFound) return step.matchedResult
    }

    const finalText = (hasTrailingCr ? CARRIAGE_RETURN_CHAR : '') + decoder.decode()
    const tail = (buffer + finalText.replace(CRLF_NORMALIZE_PATTERN, '\n')).trim()
    if (tail.length === 0) return { isFound: false }
    return this.#processSingleSseBlock(tail, expectedId, method)
  }

  #drainSseBuffer(
    buffer: string,
    expectedId: JsonRpcId,
    method: string,
  ): { readonly remaining: string; readonly matchedResult: MatchedJsonRpcResult } {
    let remaining = buffer
    let matchedResult: MatchedJsonRpcResult = { isFound: false }

    let separatorIndex = remaining.indexOf(SSE_EVENT_DELIMITER)
    while (separatorIndex >= 0) {
      const rawBlock = remaining.slice(0, separatorIndex)
      remaining = remaining.slice(separatorIndex + SSE_EVENT_DELIMITER.length)
      const outcome = this.#processSingleSseBlock(rawBlock, expectedId, method)
      if (outcome.isFound) {
        matchedResult = outcome
      }
      separatorIndex = remaining.indexOf(SSE_EVENT_DELIMITER)
    }
    return { remaining, matchedResult }
  }

  #processSingleSseBlock(
    rawBlock: string,
    expectedId: JsonRpcId,
    method: string,
  ): MatchedJsonRpcResult {
    const data = extractSseEventData(rawBlock)
    if (data === null || data.trim().length === 0) {
      return { isFound: false }
    }
    const envelope = processJsonRpcPayload(data, expectedId, this.serverId, method)
    this.#emitNotifications(envelope.notifications)
    return envelope.matchedResult
  }

  #emitNotifications(notifications: readonly McpNotification[]): void {
    for (const notification of notifications) {
      for (const handler of this.#notificationHandlers) {
        try {
          handler(notification)
        } catch (error: unknown) {
          this.#logger?.warn(
            { serverId: this.serverId, method: notification.method, err: error },
            'mcp HTTP notification handler threw',
          )
        }
      }
    }
  }

  #handleSessionExpired(reason: Error): void {
    const isConnectedBeforeExpiry = this.#isConnected
    this.#isConnected = false
    this.#sessionId = null
    if (!isConnectedBeforeExpiry) return
    for (const handler of this.#closeHandlers) {
      try {
        handler(reason)
      } catch (error: unknown) {
        this.#logger?.warn({ serverId: this.serverId, err: error }, 'mcp HTTP close handler threw')
      }
    }
  }
}
