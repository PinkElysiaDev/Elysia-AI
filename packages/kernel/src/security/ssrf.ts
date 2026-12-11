/**
 * Unified L0 SSRF defense and DNS-pinning outbound HTTP/HTTPS guard.
 *
 * Consolidates IPv4/IPv6 CIDR and obfuscated-literal blocking, hostname blocklists,
 * single-lookup DNS validation with optional allowlists and loopback opt-in, and
 * TOCTOU-resistant `node:http`/`node:https` requests with custom pinned `lookup`,
 * preserved `Host` / TLS SNI `servername`, per-hop manual redirect re-validation,
 * cross-origin safe-header allowlist stripping, and streaming response byte caps.
 */

import { lookup as dnsLookupPromises } from 'node:dns/promises'
import http, {
  type ClientRequest,
  type RequestOptions as HttpRequestOptions,
  type IncomingMessage,
} from 'node:http'
import https, { type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { ElysiaError, ErrorDomain } from '../errors.ts'

const ABORT_EVENT_NAME = 'abort' as const
const HTTP_PROTOCOL = 'http:'
const HTTPS_PROTOCOL = 'https:'
const DEFAULT_HTTP_PORT = 80
const DEFAULT_HTTPS_PORT = 443
const DEFAULT_HTTP_METHOD = 'GET'
const HTTP_METHOD_POST = 'POST'
const DEFAULT_ALLOWED_PROTOCOLS: readonly string[] = Object.freeze([HTTP_PROTOCOL, HTTPS_PROTOCOL])

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

const REDIRECT_STATUS_MOVED_PERMANENTLY = 301
const REDIRECT_STATUS_FOUND = 302
const REDIRECT_STATUS_SEE_OTHER = 303
const REDIRECT_STATUS_TEMPORARY = 307
const REDIRECT_STATUS_PERMANENT = 308
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([
  REDIRECT_STATUS_MOVED_PERMANENTLY,
  REDIRECT_STATUS_FOUND,
  REDIRECT_STATUS_SEE_OTHER,
  REDIRECT_STATUS_TEMPORARY,
  REDIRECT_STATUS_PERMANENT,
])

const MAX_ASCII_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const ENCODED_NULL_PATTERN = /%00/i

const IPV4_FAMILY = 4 as const
const IPV6_FAMILY = 6 as const
const DECIMAL_RADIX = 10
const OCTAL_RADIX = 8
const HEX_RADIX = 16
const HEX_PREFIX_LENGTH = 2
const IPV4_OCTET_COUNT = 4
const IPV4_OCTET_BITS = 8
const IPV4_BIT_LENGTH = 32
const IPV4_MAX_OCTET = 0xff
const IPV4_ALL_BITS_MASK = 0xffff_ffff
const IPV4_LOOPBACK_FIRST_OCTET = 127
const IPV4_LOOPBACK_SHIFT = 24
const IPV4_DECIMAL_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/
const IPV4_HEX_PART_PATTERN = /^0x[0-9a-f]+$/i
const IPV4_OCTAL_PART_PATTERN = /^0[0-7]+$/
const IPV4_DECIMAL_PART_PATTERN = /^(?:0|[1-9]\d*)$/
const IPV4_MAX_PART_LIMITS: readonly number[] = Object.freeze([
  0xffff_ffff, 0x00ff_ffff, 0x0000_ffff, 0x0000_00ff,
])

const IPV6_GROUP_COUNT = 8
const IPV6_GROUP_BITS = 16
const IPV6_MAX_GROUP = 0xffff
const IPV6_DOUBLE_COLON_MAX_HALVES = 2
const IPV6_TRANSLATED_ZERO_PREFIX_COUNT = 4
const IPV6_MAPPED_ZERO_PREFIX_COUNT = 5
const IPV6_COMPAT_ZERO_PREFIX_COUNT = 6
const IPV6_MAPPED_TAG_GROUP = 0xffff
const IPV6_DISCARD_PREFIX_GROUP = 0x0100
const IPV6_TEREDO_FIRST_GROUP = 0x2001
const IPV6_DOC_SECOND_GROUP = 0x0db8
const IPV6_NAT64_FIRST_GROUP = 0x0064
const IPV6_NAT64_SECOND_GROUP = 0xff9b
const IPV6_NAT64_LOCAL_THIRD_GROUP = 0x0001
const IPV6_NAT64_PREFIX_GROUP_COUNT = 2
const IPV6_NAT64_ZERO_MIDDLE_GROUPS = 4
const IPV6_SIX_TO_FOUR_PREFIX = 0x2002
const IPV6_ULA_MASK = 0xfe00
const IPV6_ULA_PREFIX = 0xfc00
const IPV6_LINK_LOCAL_MASK = 0xffc0
const IPV6_LINK_LOCAL_PREFIX = 0xfe80
const IPV6_SITE_LOCAL_PREFIX = 0xfec0
const IPV6_MULTICAST_MASK = 0xff00
const IPV6_MULTICAST_PREFIX = 0xff00
const IPV6_HEX_GROUP_PATTERN = /^[0-9a-f]{1,4}$/
const IPV6_DOUBLE_COLON = '::'
const IPV6_SINGLE_COLON = ':'
const IPV6_ZONE_DELIMITER = '%'

const LOOPBACK_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
])
const LOOPBACK_HOSTNAME_SUFFIX = '.localhost'

const BLOCKED_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  ...LOOPBACK_EXACT_HOSTNAMES,
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.aws.internal',
  'instance-data',
])

const BLOCKED_HOSTNAME_SUFFIXES: readonly string[] = Object.freeze([
  LOOPBACK_HOSTNAME_SUFFIX,
  '.localdomain',
  '.local',
  '.internal',
  '.home.arpa',
])

interface Ipv4CidrBlock {
  readonly network: number
  readonly prefixLength: number
}

const IPV4_BLOCKED_CIDRS: readonly Ipv4CidrBlock[] = Object.freeze([
  { network: 0x0000_0000, prefixLength: 8 },
  { network: 0x0a00_0000, prefixLength: 8 },
  { network: 0x6440_0000, prefixLength: 10 },
  { network: 0x7f00_0000, prefixLength: 8 },
  { network: 0xa9fe_0000, prefixLength: 16 },
  { network: 0xac10_0000, prefixLength: 12 },
  { network: 0xc000_0000, prefixLength: 24 },
  { network: 0xc000_0200, prefixLength: 24 },
  { network: 0xc0a8_0000, prefixLength: 16 },
  { network: 0xc612_0000, prefixLength: 15 },
  { network: 0xc633_6400, prefixLength: 24 },
  { network: 0xcb00_7100, prefixLength: 24 },
  { network: 0xe000_0000, prefixLength: 4 },
  { network: 0xf000_0000, prefixLength: 4 },
])

const HOST_HEADER_NAME = 'host'
const LOCATION_HEADER_NAME = 'location'
const CONTENT_LENGTH_HEADER_NAME = 'content-length'
const CONTENT_TYPE_HEADER_NAME = 'content-type'
const TRANSFER_ENCODING_HEADER_NAME = 'transfer-encoding'
const HEADER_JOIN_DELIMITER = ', '

const BODY_DROP_HEADER_NAMES: ReadonlySet<string> = new Set([
  CONTENT_LENGTH_HEADER_NAME,
  CONTENT_TYPE_HEADER_NAME,
  TRANSFER_ENCODING_HEADER_NAME,
])

const SAFE_CROSS_ORIGIN_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  CONTENT_TYPE_HEADER_NAME,
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
])

const NEVER_FORWARD_CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'api-key',
])

/** Default maximum redirect hops validated by {@link fetchWithPinnedSsrfGuard} (`3`). */
export const DEFAULT_SSRF_MAX_REDIRECTS = 3

/** Default maximum response bytes buffered by {@link fetchWithPinnedSsrfGuard} (`1 MiB`). */
export const DEFAULT_SSRF_MAX_RESPONSE_BYTES = 1_048_576

/** Default total request timeout in milliseconds for {@link fetchWithPinnedSsrfGuard} (`15s`). */
export const DEFAULT_SSRF_TIMEOUT_MS = 15_000

/**
 * Stable machine-readable error codes emitted by the L0 SSRF guard.
 */
export const SsrfErrorCode = {
  INVALID_URL: 'KERNEL_SSRF_INVALID_URL',
  DISALLOWED_PROTOCOL: 'KERNEL_SSRF_DISALLOWED_PROTOCOL',
  EMBEDDED_CREDENTIALS: 'KERNEL_SSRF_EMBEDDED_CREDENTIALS',
  BLOCKED_HOST: 'KERNEL_SSRF_BLOCKED_HOST',
  BLOCKED_IP: 'KERNEL_SSRF_BLOCKED_IP',
  HOST_NOT_ALLOWLISTED: 'KERNEL_SSRF_HOST_NOT_ALLOWLISTED',
  DNS_FAILED: 'KERNEL_SSRF_DNS_FAILED',
  TOO_MANY_REDIRECTS: 'KERNEL_SSRF_TOO_MANY_REDIRECTS',
  INVALID_REDIRECT: 'KERNEL_SSRF_INVALID_REDIRECT',
  RESPONSE_TOO_LARGE: 'KERNEL_SSRF_RESPONSE_TOO_LARGE',
  REQUEST_TIMEOUT: 'KERNEL_SSRF_REQUEST_TIMEOUT',
  TRANSPORT_ERROR: 'KERNEL_SSRF_TRANSPORT_ERROR',
} as const

/** Union of all valid {@link SsrfErrorCode} string values. */
export type SsrfErrorCode = (typeof SsrfErrorCode)[keyof typeof SsrfErrorCode]

/** IP address family literal (`4` for IPv4, `6` for IPv6). */
export type IpAddressFamily = typeof IPV4_FAMILY | typeof IPV6_FAMILY

/**
 * Single DNS resolution record returned by {@link OutboundDnsLookupFn}.
 */
export interface ResolvedIpRecord {
  /** Resolved canonical IPv4 or IPv6 literal address. */
  readonly address: string
  /** IP address family (`4` or `6`). */
  readonly family: IpAddressFamily
}

/**
 * Injectable DNS lookup signature returning all resolved A/AAAA records for a hostname.
 */
export type OutboundDnsLookupFn = (
  hostname: string,
  signal?: AbortSignal,
) => Promise<readonly ResolvedIpRecord[]>

/**
 * Options controlling outbound URL validation in {@link validateOutboundUrl}.
 */
export interface ValidateOutboundUrlOptions {
  /** Permitted URL schemes including trailing colon (defaults to `['http:', 'https:']`). */
  readonly allowedProtocols?: readonly string[]
  /** Optional exact allowed hostnames (case-insensitive, trailing dots stripped). */
  readonly allowedHosts?: readonly string[]
  /**
   * Optional allowed domain suffixes matched on DNS label boundaries.
   *
   * - Leading dot (`'.example.com'`) matches subdomains only (`api.example.com`).
   * - Bare domain (`'example.com'`) matches both the apex (`example.com`) and subdomains.
   */
  readonly allowedHostSuffixes?: readonly string[]
  /**
   * Opt-in permitting loopback targets (`127.0.0.0/8`, `::1`, `localhost`) for local
   * services such as GPT-SoVITS. Private RFC1918, link-local, and cloud-metadata ranges
   * remain strictly blocked even when enabled (defaults to `false`).
   */
  readonly allowLoopback?: boolean
  /** Optional custom DNS resolver replacing `node:dns/promises.lookup`. */
  readonly lookupFn?: OutboundDnsLookupFn
  /** Optional cancellation signal checked before and during DNS resolution. */
  readonly signal?: AbortSignal
}

/**
 * Validated outbound target returned by {@link validateOutboundUrl} with all verified pinned IPs.
 */
export interface ValidatedOutboundUrl {
  /** Parsed and validated destination URL. */
  readonly url: URL
  /** First verified IP literal pinned for outbound TCP/TLS socket connection. */
  readonly pinnedAddress: string
  /** IP address family (`4` or `6`) matching {@link pinnedAddress}. */
  readonly family: IpAddressFamily
  /** Ordered deduplicated list of all verified IP literals returned by the single DNS lookup. */
  readonly resolvedAddresses: readonly ResolvedIpRecord[]
}

/**
 * Options controlling DNS-pinned outbound requests in {@link fetchWithPinnedSsrfGuard}.
 */
export interface PinnedSsrfFetchOptions extends ValidateOutboundUrlOptions {
  /** HTTP request method (defaults to `'GET'`). */
  readonly method?: string
  /** Outbound request headers (stripped to safe allowlist across cross-origin redirects). */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional request body payload (`string` or `Uint8Array`). */
  readonly body?: string | Uint8Array
  /** Maximum manual redirect hops re-validated per hop (defaults to `3`). */
  readonly maxRedirects?: number
  /** Maximum response bytes buffered before aborting or truncating the stream (defaults to `1 MiB`). */
  readonly maxResponseBytes?: number
  /**
   * When `true`, truncates oversized responses cleanly at `maxResponseBytes` and sets
   * `response.isTruncated = true` instead of rejecting with `KERNEL_SSRF_RESPONSE_TOO_LARGE`.
   */
  readonly truncateOnMaxBytes?: boolean
  /** Overall request timeout across all hops in milliseconds (defaults to `15_000`). */
  readonly timeoutMs?: number
  /**
   * Additional case-insensitive header names allowed across cross-origin redirects.
   * Built-in sensitive headers (`authorization`, `cookie`, `x-api-key`, etc.) are always stripped.
   */
  readonly extraSafeRedirectHeaders?: readonly string[]
}

/**
 * Completed HTTP response returned by {@link fetchWithPinnedSsrfGuard}.
 */
export interface PinnedSsrfFetchResponse {
  /** Final HTTP status code. */
  readonly status: number
  /** Normalized lowercase response headers. */
  readonly headers: Readonly<Record<string, string>>
  /** Buffered response bytes (guaranteed `byteLength <= maxResponseBytes`). */
  readonly body: Uint8Array
  /** `true` when `truncateOnMaxBytes` was enabled and payload exceeded `maxResponseBytes`. */
  readonly isTruncated: boolean
  /** Final validated URL after following all redirect hops. */
  readonly finalUrl: URL
  /** Pinned IP address actually dialed on the final hop. */
  readonly pinnedAddress: string
  /** IP address family (`4` or `6`) matching {@link pinnedAddress}. */
  readonly family: IpAddressFamily
  /** Number of validated redirect hops followed (`0` when no redirect occurred). */
  readonly redirectCount: number
}

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

interface HopExecutionParams {
  readonly validated: ValidatedOutboundUrl
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | undefined
  readonly maxResponseBytes: number
  readonly shouldTruncateOnMaxBytes: boolean
  readonly signal: AbortSignal
}

type HopExecutionOutcome =
  | {
      readonly isRedirect: true
      readonly status: number
      readonly location: string | undefined
    }
  | {
      readonly isRedirect: false
      readonly status: number
      readonly headers: Readonly<Record<string, string>>
      readonly body: Uint8Array
      readonly isTruncated: boolean
      readonly dialedAddress: string | undefined
    }

interface CombinedRequestSignal {
  readonly signal: AbortSignal
  readonly cleanup: () => void
}

interface RedirectRequestState {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: Uint8Array | undefined
}

interface PinnedFetchLoopParams {
  readonly initialUrl: string
  readonly initialState: RedirectRequestState
  readonly maxRedirects: number
  readonly maxResponseBytes: number
  readonly shouldTruncateOnMaxBytes: boolean
  readonly validationOptions: ValidateOutboundUrlOptions
  readonly signal: AbortSignal
  readonly extraSafeRedirectHeaders: readonly string[] | undefined
}

function createSsrfError(
  code: SsrfErrorCode,
  message: string,
  httpStatus: number,
  isRetryable = false,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.KERNEL,
    message,
    httpStatus,
    retryable: isRetryable,
    details,
  })
}

function createResponseTooLargeError(
  message: string,
  maxResponseBytes: number,
  receivedBytes?: number,
): ElysiaError {
  return createSsrfError(
    SsrfErrorCode.RESPONSE_TOO_LARGE,
    message,
    HTTP_STATUS_PAYLOAD_TOO_LARGE,
    false,
    receivedBytes === undefined ? { maxResponseBytes } : { maxResponseBytes, receivedBytes },
  )
}

function stripIpv6Brackets(rawValue: string): string {
  return rawValue.startsWith('[') && rawValue.endsWith(']') ? rawValue.slice(1, -1) : rawValue
}

function trimTrailingDots(rawValue: string): string {
  let endIndex = rawValue.length
  while (endIndex > 0 && rawValue[endIndex - 1] === '.') {
    endIndex -= 1
  }
  return endIndex === rawValue.length ? rawValue : rawValue.slice(0, endIndex)
}

function normalizeHostname(rawHostname: string): string {
  return trimTrailingDots(stripIpv6Brackets(rawHostname.trim().toLowerCase()))
}

function hasControlCharacterOrNull(rawValue: string): boolean {
  if (ENCODED_NULL_PATTERN.test(rawValue)) return true
  for (let index = 0; index < rawValue.length; index += 1) {
    const code = rawValue.charCodeAt(index)
    if (code <= MAX_ASCII_CONTROL_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

function parseCanonicalIpv4ToUint32(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== IPV4_OCTET_COUNT) return null
  let value = 0
  for (const part of parts) {
    if (!IPV4_DECIMAL_OCTET_PATTERN.test(part)) return null
    const octet = Number.parseInt(part, DECIMAL_RADIX)
    if (octet > IPV4_MAX_OCTET) return null
    value = ((value << IPV4_OCTET_BITS) | octet) >>> 0
  }
  return value
}

function parseIpv4VariantPart(part: string): number | null {
  if (IPV4_HEX_PART_PATTERN.test(part)) {
    const parsed = Number.parseInt(part.slice(HEX_PREFIX_LENGTH), HEX_RADIX)
    return Number.isSafeInteger(parsed) && parsed <= IPV4_ALL_BITS_MASK ? parsed : null
  }
  if (IPV4_OCTAL_PART_PATTERN.test(part)) {
    const parsed = Number.parseInt(part, OCTAL_RADIX)
    return Number.isSafeInteger(parsed) && parsed <= IPV4_ALL_BITS_MASK ? parsed : null
  }
  if (IPV4_DECIMAL_PART_PATTERN.test(part)) {
    const parsed = Number.parseInt(part, DECIMAL_RADIX)
    return Number.isSafeInteger(parsed) && parsed <= IPV4_ALL_BITS_MASK ? parsed : null
  }
  return null
}

function parseDeformedIpv4ToUint32(address: string): number | null {
  const parts = address.split('.')
  if (parts.length === 0 || parts.length > IPV4_OCTET_COUNT) return null
  const values: number[] = []
  for (const part of parts) {
    const parsed = parseIpv4VariantPart(part)
    if (parsed === null) return null
    values.push(parsed)
  }

  const lastIndex = values.length - 1
  const lastLimit = IPV4_MAX_PART_LIMITS[lastIndex] ?? IPV4_MAX_OCTET
  const lastValue = values[lastIndex] ?? 0
  if (lastValue > lastLimit) return null

  let result = 0
  for (let index = 0; index < lastIndex; index += 1) {
    const octet = values[index] ?? 0
    if (octet > IPV4_MAX_OCTET) return null
    result = (result | (octet << (IPV4_LOOPBACK_SHIFT - index * IPV4_OCTET_BITS))) >>> 0
  }
  return (result | lastValue) >>> 0
}

function isBlockedIpv4Uint32(addressInt: number): boolean {
  for (const cidr of IPV4_BLOCKED_CIDRS) {
    const mask = (IPV4_ALL_BITS_MASK << (IPV4_BIT_LENGTH - cidr.prefixLength)) >>> 0
    if ((addressInt & mask) >>> 0 === cidr.network) return true
  }
  return false
}

function isLoopbackIpv4Uint32(addressInt: number): boolean {
  return addressInt >>> IPV4_LOOPBACK_SHIFT === IPV4_LOOPBACK_FIRST_OCTET
}

function expandEmbeddedIpv4Tail(rawIpv6: string): string | null {
  const lastColonIndex = rawIpv6.lastIndexOf(IPV6_SINGLE_COLON)
  if (lastColonIndex < 0) return null
  const ipv4Int = parseCanonicalIpv4ToUint32(rawIpv6.slice(lastColonIndex + 1))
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

function parseIpv6Groups(rawIp: string): Ipv6Groups | null {
  const normalized = rawIp.includes('.') ? expandEmbeddedIpv4Tail(rawIp) : rawIp
  if (normalized === null) return null
  const halves = normalized.split(IPV6_DOUBLE_COLON)
  if (halves.length > IPV6_DOUBLE_COLON_MAX_HALVES) return null

  const leftGroups = parseHexGroupSegment(halves[0] ?? '')
  if (leftGroups === null) return null
  if (halves.length === 1) {
    return leftGroups.length === IPV6_GROUP_COUNT ? (leftGroups as unknown as Ipv6Groups) : null
  }
  const rightGroups = parseHexGroupSegment(halves[1] ?? '')
  if (rightGroups === null) return null
  const missingZeroes = IPV6_GROUP_COUNT - leftGroups.length - rightGroups.length
  if (missingZeroes < 1) return null
  return [
    ...leftGroups,
    ...new Array<number>(missingZeroes).fill(0),
    ...rightGroups,
  ] as unknown as Ipv6Groups
}

function hasAllZeroPrefix(groups: readonly number[], count: number): boolean {
  for (let index = 0; index < count; index += 1) {
    if (groups[index] !== 0) return false
  }
  return true
}

function combineGroupsToIpv4Uint32(highGroup: number, lowGroup: number): number {
  return ((highGroup << IPV6_GROUP_BITS) | lowGroup) >>> 0
}

function isLoopbackIpv6Groups(groups: Ipv6Groups): boolean {
  return hasAllZeroPrefix(groups, IPV6_GROUP_COUNT - 1) && groups[IPV6_GROUP_COUNT - 1] === 1
}

function isBlockedIpv6Groups(groups: Ipv6Groups): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups

  // Block ::/96 (::, ::1, ::a.b.c.d), ::ffff:0:0/96 (IPv4-mapped), and ::ffff:0:0:0/96 (SIIT).
  const isZeroOrMapped =
    hasAllZeroPrefix(groups, IPV6_COMPAT_ZERO_PREFIX_COUNT) ||
    (hasAllZeroPrefix(groups, IPV6_MAPPED_ZERO_PREFIX_COUNT) && g5 === IPV6_MAPPED_TAG_GROUP) ||
    (hasAllZeroPrefix(groups, IPV6_TRANSLATED_ZERO_PREFIX_COUNT) &&
      g4 === IPV6_MAPPED_TAG_GROUP &&
      g5 === 0)

  const isLocalOrReserved =
    (g0 & IPV6_ULA_MASK) === IPV6_ULA_PREFIX ||
    (g0 & IPV6_LINK_LOCAL_MASK) === IPV6_LINK_LOCAL_PREFIX ||
    (g0 & IPV6_LINK_LOCAL_MASK) === IPV6_SITE_LOCAL_PREFIX ||
    (g0 & IPV6_MULTICAST_MASK) === IPV6_MULTICAST_PREFIX ||
    (g0 === IPV6_DISCARD_PREFIX_GROUP && g1 === 0 && g2 === 0 && g3 === 0) ||
    (g0 === IPV6_TEREDO_FIRST_GROUP && (g1 === 0 || g1 === IPV6_DOC_SECOND_GROUP)) ||
    (g0 === IPV6_NAT64_FIRST_GROUP &&
      g1 === IPV6_NAT64_SECOND_GROUP &&
      g2 === IPV6_NAT64_LOCAL_THIRD_GROUP)

  if (isZeroOrMapped || isLocalOrReserved) return true

  if (
    g0 === IPV6_NAT64_FIRST_GROUP &&
    g1 === IPV6_NAT64_SECOND_GROUP &&
    hasAllZeroPrefix(groups.slice(IPV6_NAT64_PREFIX_GROUP_COUNT), IPV6_NAT64_ZERO_MIDDLE_GROUPS)
  ) {
    return isBlockedIpv4Uint32(combineGroupsToIpv4Uint32(g6, g7))
  }
  if (g0 === IPV6_SIX_TO_FOUR_PREFIX) {
    return isBlockedIpv4Uint32(combineGroupsToIpv4Uint32(g1, g2))
  }
  return false
}

function isLoopbackIp(ipAddress: string): boolean {
  const normalized = stripIpv6Brackets(ipAddress.trim().toLowerCase())
  if (normalized.length === 0 || normalized.includes(IPV6_ZONE_DELIMITER)) return false
  const ipv4Int = parseCanonicalIpv4ToUint32(normalized)
  if (ipv4Int !== null) return isLoopbackIpv4Uint32(ipv4Int)
  const ipv6Groups = parseIpv6Groups(normalized)
  return ipv6Groups !== null && isLoopbackIpv6Groups(ipv6Groups)
}

function isLoopbackHostname(normalizedHostname: string): boolean {
  return (
    LOOPBACK_EXACT_HOSTNAMES.has(normalizedHostname) ||
    normalizedHostname.endsWith(LOOPBACK_HOSTNAME_SUFFIX)
  )
}

function isAllowedResolvedIp(ipAddress: string, isLoopbackAllowed: boolean): boolean {
  if (!isPrivateOrReservedIp(ipAddress)) return true
  return isLoopbackAllowed && isLoopbackIp(ipAddress)
}

/**
 * Determine whether an IPv4 or IPv6 address falls within a private, loopback, CGNAT,
 * link-local, cloud-metadata (`169.254.169.254`), multicast, reserved, obfuscated/deformed
 * IPv4 (single decimal integer, octal, hexadecimal, or shorthand), IPv4-mapped (`::ffff:0:0/96`),
 * SIIT (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`), Teredo, or 6to4 range.
 *
 * Fails closed (`true`) for empty, zone-scoped (`%`), or malformed IP strings.
 *
 * @param ip - Candidate IP literal string (optionally bracketed IPv6).
 * @returns `true` if the IP must be blocked by SSRF defenses.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = stripIpv6Brackets(ip.trim().toLowerCase())
  if (normalized.length === 0 || normalized.includes(IPV6_ZONE_DELIMITER)) {
    return true
  }
  const canonicalIpv4 = parseCanonicalIpv4ToUint32(normalized)
  if (canonicalIpv4 !== null) {
    return isBlockedIpv4Uint32(canonicalIpv4)
  }
  if (parseDeformedIpv4ToUint32(normalized) !== null) {
    return true
  }
  const ipv6Groups = parseIpv6Groups(normalized)
  return ipv6Groups === null || isBlockedIpv6Groups(ipv6Groups)
}

/**
 * Determine whether a hostname refers to localhost, mDNS/link-local `.local`,
 * internal `.internal`/`.home.arpa` domains, cloud metadata endpoints, or a blocked IP literal.
 *
 * @param hostname - Raw or normalized hostname string.
 * @returns `true` if the hostname must be blocked by SSRF defenses.
 */
export function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  if (
    normalized.length === 0 ||
    BLOCKED_EXACT_HOSTNAMES.has(normalized) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  ) {
    return true
  }
  if (isIP(normalized) !== 0 || parseDeformedIpv4ToUint32(normalized) !== null) {
    return isPrivateOrReservedIp(normalized)
  }
  return false
}

function isSuffixMatch(bareHost: string, rawSuffix: string): boolean {
  const trimmed = rawSuffix.trim().toLowerCase()
  const isSubdomainOnly = trimmed.startsWith('.')
  const normalizedDomain = trimTrailingDots(isSubdomainOnly ? trimmed.slice(1) : trimmed)
  if (normalizedDomain.length === 0) return false
  if (isSubdomainOnly) {
    return bareHost.endsWith(`.${normalizedDomain}`)
  }
  return bareHost === normalizedDomain || bareHost.endsWith(`.${normalizedDomain}`)
}

function isHostnameAllowlisted(bareHost: string, options: ValidateOutboundUrlOptions): boolean {
  const hasHostRules =
    options.allowedHosts !== undefined || options.allowedHostSuffixes !== undefined
  if (!hasHostRules) return true

  const isExactMatch = (options.allowedHosts ?? []).some(
    (allowedHost) => normalizeHostname(allowedHost) === bareHost,
  )
  if (isExactMatch) return true
  return (options.allowedHostSuffixes ?? []).some((suffix) => isSuffixMatch(bareHost, suffix))
}

function parseRawOutboundUrl(rawUrl: string): URL {
  if (hasControlCharacterOrNull(rawUrl)) {
    throw createSsrfError(
      SsrfErrorCode.INVALID_URL,
      'Blocked URL containing forbidden control or null characters',
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  try {
    return new URL(rawUrl)
  } catch {
    throw createSsrfError(
      SsrfErrorCode.INVALID_URL,
      `Invalid outbound URL syntax: "${rawUrl}"`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
}

function assertAllowedUrlPolicy(parsedUrl: URL, options: ValidateOutboundUrlOptions): string {
  const allowedProtocols = new Set(
    (options.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS).map((protocol) =>
      protocol.trim().toLowerCase(),
    ),
  )
  if (!allowedProtocols.has(parsedUrl.protocol)) {
    throw createSsrfError(
      SsrfErrorCode.DISALLOWED_PROTOCOL,
      `Blocked disallowed URL protocol "${parsedUrl.protocol}"`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { protocol: parsedUrl.protocol },
    )
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw createSsrfError(
      SsrfErrorCode.EMBEDDED_CREDENTIALS,
      'Blocked outbound URL containing embedded credentials',
      HTTP_STATUS_FORBIDDEN,
    )
  }
  const bareHost = normalizeHostname(parsedUrl.hostname)
  if (!isHostnameAllowlisted(bareHost, options)) {
    throw createSsrfError(
      SsrfErrorCode.HOST_NOT_ALLOWLISTED,
      `Outbound host "${bareHost}" is not in the configured allowlist`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { hostname: bareHost },
    )
  }
  return bareHost
}

function racePromiseWithAbort<TResult>(
  operation: Promise<TResult>,
  signal: AbortSignal | undefined,
): Promise<TResult> {
  if (signal === undefined) return operation
  if (signal.aborted) return Promise.reject(signal.reason)

  return new Promise<TResult>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason)
    }
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        reject(error)
      },
    )
  })
}

async function defaultOutboundDnsLookup(
  hostname: string,
  signal?: AbortSignal,
): Promise<readonly ResolvedIpRecord[]> {
  signal?.throwIfAborted()
  const lookupPromise = dnsLookupPromises(hostname, { all: true, verbatim: true }).then((entries) =>
    entries.map((entry) =>
      Object.freeze({
        address: entry.address,
        family: entry.family === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY,
      }),
    ),
  )
  return racePromiseWithAbort(lookupPromise, signal)
}

function assertAllResolvedIpsAllowed(
  bareHost: string,
  records: readonly ResolvedIpRecord[],
  isLoopbackAllowed: boolean,
): readonly ResolvedIpRecord[] {
  if (records.length === 0) {
    throw createSsrfError(
      SsrfErrorCode.DNS_FAILED,
      `DNS lookup returned no addresses for "${bareHost}"`,
      HTTP_STATUS_BAD_GATEWAY,
      true,
      { hostname: bareHost },
    )
  }
  const verified: ResolvedIpRecord[] = []
  const seenAddresses = new Set<string>()
  for (const record of records) {
    if (!isAllowedResolvedIp(record.address, isLoopbackAllowed)) {
      throw createSsrfError(
        SsrfErrorCode.BLOCKED_IP,
        `Blocked SSRF target: "${bareHost}" resolved to disallowed IP "${record.address}"`,
        HTTP_STATUS_FORBIDDEN,
        false,
        { hostname: bareHost, address: record.address },
      )
    }
    if (seenAddresses.has(record.address)) continue
    seenAddresses.add(record.address)
    const detectedFamily: IpAddressFamily =
      isIP(record.address) === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY
    verified.push(Object.freeze({ address: record.address, family: detectedFamily }))
  }
  return Object.freeze(verified)
}

async function resolveAndVerifyHostRecords(
  bareHost: string,
  options: ValidateOutboundUrlOptions,
  isLoopbackAllowed: boolean,
): Promise<readonly ResolvedIpRecord[]> {
  const lookupFn = options.lookupFn ?? defaultOutboundDnsLookup
  let records: readonly ResolvedIpRecord[]
  try {
    records = await racePromiseWithAbort(lookupFn(bareHost, options.signal), options.signal)
  } catch (error: unknown) {
    options.signal?.throwIfAborted()
    const detail = error instanceof Error ? error.message : String(error)
    throw createSsrfError(
      SsrfErrorCode.DNS_FAILED,
      `DNS lookup failed for "${bareHost}": ${detail}`,
      HTTP_STATUS_BAD_GATEWAY,
      true,
      { hostname: bareHost },
    )
  }
  return assertAllResolvedIpsAllowed(bareHost, records, isLoopbackAllowed)
}

/**
 * Validate an outbound URL against protocol allowlists, optional host/suffix allowlists,
 * hostname blocklists, literal IP checks, and a single DNS lookup verifying every returned
 * A/AAAA address.
 *
 * Returns the first verified address as `pinnedAddress` so callers can bind the socket
 * directly without a second TOCTOU DNS lookup.
 *
 * @param rawUrl - Candidate absolute URL string.
 * @param options - Optional protocol/host allowlists, loopback opt-in, DNS lookup, and abort signal.
 * @returns Frozen {@link ValidatedOutboundUrl} containing `{ url, pinnedAddress, family }`.
 * @throws {ElysiaError} Structured `KERNEL_SSRF_*` error when any policy or DNS check fails.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: ValidateOutboundUrlOptions = {},
): Promise<ValidatedOutboundUrl> {
  options.signal?.throwIfAborted()
  const url = parseRawOutboundUrl(rawUrl)
  const bareHost = assertAllowedUrlPolicy(url, options)
  const isLoopbackAllowed = options.allowLoopback === true

  const literalFamily = isIP(bareHost)
  if (literalFamily === IPV4_FAMILY || literalFamily === IPV6_FAMILY) {
    if (!isAllowedResolvedIp(bareHost, isLoopbackAllowed)) {
      throw createSsrfError(
        SsrfErrorCode.BLOCKED_IP,
        `Blocked disallowed IP literal "${bareHost}"`,
        HTTP_STATUS_FORBIDDEN,
        false,
        { address: bareHost },
      )
    }
    const literalRecord: ResolvedIpRecord = Object.freeze({
      address: bareHost,
      family: literalFamily,
    })
    return Object.freeze({
      url,
      pinnedAddress: bareHost,
      family: literalFamily,
      resolvedAddresses: Object.freeze([literalRecord]),
    })
  }

  const isAllowedLoopbackName = isLoopbackAllowed && isLoopbackHostname(bareHost)
  if (isBlockedHostname(bareHost) && !isAllowedLoopbackName) {
    throw createSsrfError(
      SsrfErrorCode.BLOCKED_HOST,
      `Blocked non-public hostname "${bareHost}"`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { hostname: bareHost },
    )
  }

  const resolvedAddresses = await resolveAndVerifyHostRecords(bareHost, options, isLoopbackAllowed)
  const primaryRecord = resolvedAddresses[0]
  if (primaryRecord === undefined) {
    throw createSsrfError(
      SsrfErrorCode.DNS_FAILED,
      `DNS lookup returned no verified addresses for "${bareHost}"`,
      HTTP_STATUS_BAD_GATEWAY,
      true,
      { hostname: bareHost },
    )
  }
  return Object.freeze({
    url,
    pinnedAddress: primaryRecord.address,
    family: primaryRecord.family,
    resolvedAddresses,
  })
}

function assertPositiveFiniteOption(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number, received ${String(value)}`)
  }
}

function assertNonNegativeIntegerOption(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, received ${String(value)}`)
  }
}

function createCombinedRequestSignal(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
): CombinedRequestSignal {
  const controller = new AbortController()
  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason)
  } else {
    externalSignal?.addEventListener(ABORT_EVENT_NAME, onExternalAbort, { once: true })
  }

  const timerId = setTimeout(() => {
    controller.abort(
      createSsrfError(
        SsrfErrorCode.REQUEST_TIMEOUT,
        `Pinned outbound request timed out after ${String(timeoutMs)}ms`,
        HTTP_STATUS_GATEWAY_TIMEOUT,
        true,
        { timeoutMs },
      ),
    )
  }, timeoutMs)
  timerId.unref?.()

  return {
    signal: controller.signal,
    cleanup(): void {
      clearTimeout(timerId)
      externalSignal?.removeEventListener(ABORT_EVENT_NAME, onExternalAbort)
    },
  }
}

function normalizeOutboundHeaders(
  rawHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {}
  if (rawHeaders === undefined) return normalized
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lowerKey = key.toLowerCase()
    if (lowerKey !== HOST_HEADER_NAME) {
      normalized[lowerKey] = value
    }
  }
  return normalized
}

function filterHeadersForCrossOriginRedirect(
  currentHeaders: Readonly<Record<string, string>>,
  extraSafeHeaders: readonly string[] | undefined,
): Record<string, string> {
  const allowedSet = new Set(SAFE_CROSS_ORIGIN_REDIRECT_HEADERS)
  for (const extraName of extraSafeHeaders ?? []) {
    const lowerName = extraName.trim().toLowerCase()
    if (lowerName.length > 0 && !NEVER_FORWARD_CROSS_ORIGIN_HEADERS.has(lowerName)) {
      allowedSet.add(lowerName)
    }
  }
  const filtered: Record<string, string> = {}
  for (const [key, value] of Object.entries(currentHeaders)) {
    if (allowedSet.has(key) && !NEVER_FORWARD_CROSS_ORIGIN_HEADERS.has(key)) {
      filtered[key] = value
    }
  }
  return filtered
}

function stripBodyHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!BODY_DROP_HEADER_NAMES.has(key)) {
      cleaned[key] = value
    }
  }
  return cleaned
}

function normalizeIncomingHeaders(
  rawHeaders: IncomingMessage['headers'],
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue
    normalized[key.toLowerCase()] = Array.isArray(value) ? value.join(HEADER_JOIN_DELIMITER) : value
  }
  return Object.freeze(normalized)
}

/**
 * Create a Node `net.LookupFunction` pinned exclusively to a pre-validated list of
 * {@link ResolvedIpRecord} entries so outbound `http(s).request` supports dual-stack
 * (`autoSelectFamily: true`) and multi-record fallback with zero secondary DNS lookups.
 *
 * @param records - Non-empty pre-validated IP records from {@link validateOutboundUrl}.
 * @returns Node-compatible `LookupFunction`.
 */
export function createPinnedLookup(records: readonly ResolvedIpRecord[]): LookupFunction {
  const firstRecord = records[0]
  if (firstRecord === undefined) {
    throw new RangeError('createPinnedLookup requires at least one verified IP record')
  }
  const allEntries = records.map((record) => ({
    address: record.address,
    family: record.family,
  }))
  return (_hostname, lookupOptions, callback) => {
    const isAllRequested =
      typeof lookupOptions === 'object' && lookupOptions !== null && Boolean(lookupOptions.all)
    process.nextTick(() => {
      if (isAllRequested) {
        callback(
          null,
          allEntries.map((entry) => ({ ...entry })),
        )
        return
      }
      callback(null, firstRecord.address, firstRecord.family)
    })
  }
}

type PinnedHttpRequestOptions = HttpRequestOptions & { readonly autoSelectFamily?: boolean }
type PinnedHttpsRequestOptions = HttpsRequestOptions & { readonly autoSelectFamily?: boolean }

function buildPinnedRequestOptions(
  params: HopExecutionParams,
): PinnedHttpRequestOptions | PinnedHttpsRequestOptions {
  const { url, resolvedAddresses } = params.validated
  const isHttps = url.protocol === HTTPS_PROTOCOL
  const defaultPort = isHttps ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT
  const port = url.port.length > 0 ? Number.parseInt(url.port, DECIMAL_RADIX) : defaultPort
  const bareHost = normalizeHostname(url.hostname)

  const baseOptions: PinnedHttpRequestOptions = {
    protocol: url.protocol,
    hostname: stripIpv6Brackets(url.hostname),
    port,
    method: params.method,
    path: `${url.pathname}${url.search}`,
    headers: { ...params.headers, [HOST_HEADER_NAME]: url.host },
    agent: false,
    autoSelectFamily: true,
    lookup: createPinnedLookup(resolvedAddresses),
  }
  if (!isHttps) return baseOptions
  return {
    ...baseOptions,
    ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
  } satisfies PinnedHttpsRequestOptions
}

function readLocationHeader(headers: IncomingMessage['headers']): string | undefined {
  const rawLocation = headers[LOCATION_HEADER_NAME]
  const value = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation
  const trimmed = value?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

function isDeclaredContentLengthOverLimit(
  headers: IncomingMessage['headers'],
  maxResponseBytes: number,
): boolean {
  const rawContentLength = headers[CONTENT_LENGTH_HEADER_NAME]
  const lengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength
  if (lengthStr === undefined) return false
  const parsed = Number.parseInt(lengthStr.trim(), DECIMAL_RADIX)
  return Number.isFinite(parsed) && parsed > maxResponseBytes
}

function createTransportError(message: string): ElysiaError {
  return createSsrfError(SsrfErrorCode.TRANSPORT_ERROR, message, HTTP_STATUS_BAD_GATEWAY, true)
}

function attachResponseFailureListeners(
  response: IncomingMessage,
  onFailure: (error: unknown) => void,
): void {
  response.on('close', () => {
    if (!response.complete) {
      onFailure(createTransportError('Outbound HTTP response closed before completion'))
    }
  })
  response.on('error', (error: Error) => {
    onFailure(createTransportError(`Outbound HTTP response stream error: ${error.message}`))
  })
}

function collectBoundedResponseBody(
  response: IncomingMessage,
  maxResponseBytes: number,
  shouldTruncateOnMaxBytes: boolean,
  onSuccess: (body: Uint8Array, isTruncated: boolean) => void,
  onFailure: (error: unknown) => void,
): void {
  if (
    !shouldTruncateOnMaxBytes &&
    isDeclaredContentLengthOverLimit(response.headers, maxResponseBytes)
  ) {
    onFailure(
      createResponseTooLargeError(
        `Response Content-Length exceeds maxResponseBytes limit (${String(maxResponseBytes)})`,
        maxResponseBytes,
      ),
    )
    response.destroy()
    return
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  let isCompleted = false
  response.on('data', (chunk: Buffer | string) => {
    if (isCompleted) return
    const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const nextTotal = totalBytes + bufferChunk.byteLength
    if (nextTotal > maxResponseBytes) {
      if (shouldTruncateOnMaxBytes) {
        const remaining = maxResponseBytes - totalBytes
        if (remaining > 0) {
          chunks.push(bufferChunk.subarray(0, remaining))
        }
        isCompleted = true
        onSuccess(Buffer.concat(chunks), true)
        response.destroy()
        return
      }
      isCompleted = true
      onFailure(
        createResponseTooLargeError(
          `Streaming response exceeded maxResponseBytes limit (${String(maxResponseBytes)})`,
          maxResponseBytes,
          nextTotal,
        ),
      )
      response.destroy()
      return
    }
    totalBytes = nextTotal
    chunks.push(bufferChunk)
  })
  response.on('end', () => {
    if (isCompleted) return
    isCompleted = true
    onSuccess(Buffer.concat(chunks), false)
  })
  attachResponseFailureListeners(response, (error) => {
    if (isCompleted) return
    onFailure(error)
  })
}

function handleHopResponse(
  clientRequest: ClientRequest,
  response: IncomingMessage,
  params: HopExecutionParams,
  settleResolve: (outcome: HopExecutionOutcome) => void,
  settleReject: (error: unknown) => void,
): void {
  const status = response.statusCode ?? 0
  if (REDIRECT_STATUS_CODES.has(status)) {
    const location = readLocationHeader(response.headers)
    response.destroy()
    settleResolve({ isRedirect: true, status, location })
    return
  }
  const dialedAddress = response.socket?.remoteAddress
  collectBoundedResponseBody(
    response,
    params.maxResponseBytes,
    params.shouldTruncateOnMaxBytes,
    (body, isTruncated) => {
      settleResolve({
        isRedirect: false,
        status,
        headers: normalizeIncomingHeaders(response.headers),
        body,
        isTruncated,
        dialedAddress,
      })
    },
    (error) => {
      settleReject(error)
      clientRequest.destroy()
    },
  )
}

function openPinnedClientRequest(params: HopExecutionParams): ClientRequest {
  const requestOptions = buildPinnedRequestOptions(params)
  return params.validated.url.protocol === HTTPS_PROTOCOL
    ? https.request(requestOptions as HttpsRequestOptions)
    : http.request(requestOptions)
}

function attachHopClientListeners(
  clientRequest: ClientRequest,
  params: HopExecutionParams,
  settleResolve: (outcome: HopExecutionOutcome) => void,
  settleReject: (error: unknown) => void,
): void {
  clientRequest.on('error', (error: Error) => {
    if (params.signal.aborted) {
      settleReject(params.signal.reason)
      return
    }
    settleReject(createTransportError(`Outbound request transport failed: ${error.message}`))
  })
  clientRequest.on('response', (response: IncomingMessage) => {
    handleHopResponse(clientRequest, response, params, settleResolve, settleReject)
  })
}

function sendPinnedHttpHop(params: HopExecutionParams): Promise<HopExecutionOutcome> {
  if (params.signal.aborted) {
    return Promise.reject(params.signal.reason)
  }

  return new Promise<HopExecutionOutcome>((resolve, reject) => {
    const clientRequest = openPinnedClientRequest(params)
    let isSettled = false
    const onAbort = (): void => {
      settleReject(params.signal.reason)
      clientRequest.destroy()
    }
    const settleResolve = (outcome: HopExecutionOutcome): void => {
      if (isSettled) return
      isSettled = true
      params.signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
      resolve(outcome)
    }
    const settleReject = (error: unknown): void => {
      if (isSettled) return
      isSettled = true
      params.signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
      reject(error)
    }

    params.signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    attachHopClientListeners(clientRequest, params, settleResolve, settleReject)
    if (params.body !== undefined) {
      clientRequest.end(params.body)
      return
    }
    clientRequest.end()
  })
}

function resolveNextRedirectUrl(currentUrl: URL, location: string | undefined): URL {
  if (location === undefined) {
    throw createSsrfError(
      SsrfErrorCode.INVALID_REDIRECT,
      'Redirect response omitted a valid Location header',
      HTTP_STATUS_BAD_GATEWAY,
    )
  }
  try {
    return new URL(location, currentUrl)
  } catch {
    throw createSsrfError(
      SsrfErrorCode.INVALID_REDIRECT,
      `Redirect Location header is not a valid URL: "${location}"`,
      HTTP_STATUS_BAD_GATEWAY,
    )
  }
}

function advanceRedirectState(
  status: number,
  currentUrl: URL,
  nextUrl: URL,
  currentState: RedirectRequestState,
  extraSafeHeaders: readonly string[] | undefined,
): RedirectRequestState {
  const shouldDropBody =
    status === REDIRECT_STATUS_SEE_OTHER ||
    ((status === REDIRECT_STATUS_MOVED_PERMANENTLY || status === REDIRECT_STATUS_FOUND) &&
      currentState.method === HTTP_METHOD_POST)
  const nextMethod = shouldDropBody ? DEFAULT_HTTP_METHOD : currentState.method
  const nextBody = shouldDropBody ? undefined : currentState.body
  const isCrossOrigin = nextUrl.origin !== currentUrl.origin
  const scopedHeaders = isCrossOrigin
    ? filterHeadersForCrossOriginRedirect(currentState.headers, extraSafeHeaders)
    : { ...currentState.headers }
  const nextHeaders = shouldDropBody ? stripBodyHeaders(scopedHeaders) : scopedHeaders
  return { method: nextMethod, headers: nextHeaders, body: nextBody }
}

function resolveEffectiveDialedAddress(
  validated: ValidatedOutboundUrl,
  dialedAddress: string | undefined,
): { readonly address: string; readonly family: IpAddressFamily } {
  if (dialedAddress !== undefined) {
    const matched = validated.resolvedAddresses.find((entry) => entry.address === dialedAddress)
    if (matched !== undefined) return matched
    const detected = isIP(dialedAddress)
    if (detected === IPV4_FAMILY || detected === IPV6_FAMILY) {
      return { address: dialedAddress, family: detected }
    }
  }
  return { address: validated.pinnedAddress, family: validated.family }
}

function freezeFinalFetchResponse(
  validated: ValidatedOutboundUrl,
  outcome: Extract<HopExecutionOutcome, { readonly isRedirect: false }>,
  redirectCount: number,
): PinnedSsrfFetchResponse {
  const effectiveDialed = resolveEffectiveDialedAddress(validated, outcome.dialedAddress)
  return Object.freeze({
    status: outcome.status,
    headers: outcome.headers,
    body: outcome.body,
    isTruncated: outcome.isTruncated,
    finalUrl: validated.url,
    pinnedAddress: effectiveDialed.address,
    family: effectiveDialed.family,
    redirectCount,
  })
}

async function executePinnedFetchLoop(
  params: PinnedFetchLoopParams,
): Promise<PinnedSsrfFetchResponse> {
  let currentUrlStr = params.initialUrl
  let currentState = params.initialState

  for (let redirectCount = 0; ; redirectCount += 1) {
    const validated = await validateOutboundUrl(currentUrlStr, params.validationOptions)
    const outcome = await sendPinnedHttpHop({
      validated,
      method: currentState.method,
      headers: currentState.headers,
      body: currentState.body,
      maxResponseBytes: params.maxResponseBytes,
      shouldTruncateOnMaxBytes: params.shouldTruncateOnMaxBytes,
      signal: params.signal,
    })

    if (!outcome.isRedirect) {
      return freezeFinalFetchResponse(validated, outcome, redirectCount)
    }
    if (redirectCount >= params.maxRedirects) {
      throw createSsrfError(
        SsrfErrorCode.TOO_MANY_REDIRECTS,
        `Outbound request exceeded maxRedirects limit (${String(params.maxRedirects)})`,
        HTTP_STATUS_BAD_GATEWAY,
        false,
        { maxRedirects: params.maxRedirects },
      )
    }

    const nextUrl = resolveNextRedirectUrl(validated.url, outcome.location)
    currentState = advanceRedirectState(
      outcome.status,
      validated.url,
      nextUrl,
      currentState,
      params.extraSafeRedirectHeaders,
    )
    currentUrlStr = nextUrl.href
  }
}

/**
 * Execute an SSRF-guarded outbound HTTP/HTTPS request with true DNS-pinning anti-TOCTOU
 * protection.
 *
 * For each hop:
 * 1. Validates scheme, credentials, host allowlist/blocklist, and resolves DNS once via
 *    {@link validateOutboundUrl}.
 * 2. Dials the verified `pinnedAddress` directly through a custom `node:http`/`node:https`
 *    `lookup` hook with `agent: false`, preserving the original `Host` header and TLS SNI
 *    `servername`.
 * 3. Manually handles redirects up to `maxRedirects` (default `3`), re-validating every hop
 *    and stripping cross-origin headers down to a strict safe-header allowlist so credentials
 *    (`authorization`, `cookie`, `x-api-key`, etc.) never leak across origins.
 * 4. Enforces `maxResponseBytes` both from `Content-Length` and while streaming chunks,
 *    immediately aborting oversized payloads.
 *
 * @param rawUrl - Initial absolute `http://` or `https://` target URL.
 * @param options - Validation, HTTP method/headers/body, redirect, byte-cap, and timeout options.
 * @returns Frozen {@link PinnedSsrfFetchResponse} for the final non-redirect response.
 * @throws {ElysiaError} Structured `KERNEL_SSRF_*` error on SSRF, redirect, size, timeout, or I/O failure.
 * @throws {RangeError} When `maxRedirects`, `maxResponseBytes`, or `timeoutMs` is invalid.
 */
export async function fetchWithPinnedSsrfGuard(
  rawUrl: string,
  options: PinnedSsrfFetchOptions = {},
): Promise<PinnedSsrfFetchResponse> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_SSRF_MAX_REDIRECTS
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_SSRF_MAX_RESPONSE_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSRF_TIMEOUT_MS
  assertNonNegativeIntegerOption(maxRedirects, 'maxRedirects')
  assertNonNegativeIntegerOption(maxResponseBytes, 'maxResponseBytes')
  assertPositiveFiniteOption(timeoutMs, 'timeoutMs')

  const combined = createCombinedRequestSignal(timeoutMs, options.signal)
  const initialState: RedirectRequestState = {
    method: (options.method ?? DEFAULT_HTTP_METHOD).toUpperCase(),
    headers: normalizeOutboundHeaders(options.headers),
    body: typeof options.body === 'string' ? Buffer.from(options.body) : options.body,
  }

  try {
    return await executePinnedFetchLoop({
      initialUrl: rawUrl,
      initialState,
      maxRedirects,
      maxResponseBytes,
      shouldTruncateOnMaxBytes: options.truncateOnMaxBytes === true,
      validationOptions: {
        allowedProtocols: options.allowedProtocols,
        allowedHosts: options.allowedHosts,
        allowedHostSuffixes: options.allowedHostSuffixes,
        allowLoopback: options.allowLoopback,
        lookupFn: options.lookupFn,
        signal: combined.signal,
      },
      signal: combined.signal,
      extraSafeRedirectHeaders: options.extraSafeRedirectHeaders,
    })
  } finally {
    combined.cleanup()
  }
}
