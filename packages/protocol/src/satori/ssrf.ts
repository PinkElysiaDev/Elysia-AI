/**
 * Four-layer SSRF protection for Satori v1 `proxyUrls` validation and `/v1/proxy/:url`
 * media proxying: strict `http(s):` scheme check, origin+path allowlist boundary check,
 * private/loopback/link-local/metadata IPv4/IPv6 CIDR blocking, and DNS A/AAAA verification.
 */

import { lookup as dnsLookupPromises } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { ElysiaError } from '@elysia-ai/kernel'
import { createProtocolError, ProtocolErrorCode } from '../universal.ts'

const ALLOWED_PROXY_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const HTTP_STATUS_FORBIDDEN = 403
const MAX_ASCII_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const ENCODED_NULL_PATTERN = /%00/i
const DECIMAL_RADIX = 10
const HEX_RADIX = 16
const IPV4_FAMILY = 4 as const
const IPV6_FAMILY = 6 as const
const IPV4_OCTET_COUNT = 4
const IPV4_OCTET_BITS = 8
const IPV4_BIT_LENGTH = 32
const IPV4_MAX_OCTET = 255
const IPV4_ALL_BITS_MASK = 0xffff_ffff
const IPV4_DECIMAL_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/
const IPV6_GROUP_COUNT = 8
const IPV6_GROUP_BITS = 16
const IPV6_MAX_GROUP = 0xffff
const IPV6_EMBEDDED_IPV4_GROUP_COUNT = 2
const IPV6_MAPPED_TAG_GROUP = 0xffff
const IPV6_DISCARD_PREFIX_GROUP = 0x0100
const IPV6_TEREDO_FIRST_GROUP = 0x2001
const IPV6_NAT64_FIRST_GROUP = 0x0064
const IPV6_NAT64_SECOND_GROUP = 0xff9b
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

const BLOCKED_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.aws.internal',
  'instance-data',
])

const BLOCKED_HOSTNAME_SUFFIXES: readonly string[] = Object.freeze([
  '.localhost',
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

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

/**
 * Single DNS resolution record returned by {@link SatoriDnsLookupFn}.
 */
export interface SatoriResolvedIpRecord {
  /** Resolved IPv4 or IPv6 literal address. */
  readonly address: string
  /** Address family (`4` or `6`). */
  readonly family: typeof IPV4_FAMILY | typeof IPV6_FAMILY
}

/**
 * Injectable DNS lookup signature returning all resolved A/AAAA records for a hostname.
 */
export type SatoriDnsLookupFn = (hostname: string) => Promise<readonly SatoriResolvedIpRecord[]>

/**
 * Options controlling {@link validateSatoriProxyUrl}.
 */
export interface ValidateSatoriProxyUrlOptions {
  /** Optional prefix allowlist; when provided, target URL must match at least one prefix. */
  readonly allowlist?: readonly string[]
  /** Optional custom DNS resolver overriding `node:dns/promises.lookup`. */
  readonly dnsLookup?: SatoriDnsLookupFn
}

function createSsrfBlockedError(
  reason: string,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return createProtocolError({
    code: ProtocolErrorCode.INVALID_MEDIA_URI,
    message: `Blocked Satori proxy URL: ${reason}`,
    httpStatus: HTTP_STATUS_FORBIDDEN,
    retryable: false,
    details: { reason, ...details },
  })
}

function normalizeBareHostname(rawHostname: string): string {
  const lowered = rawHostname.trim().toLowerCase()
  const unwrapped =
    lowered.startsWith('[') && lowered.endsWith(']') ? lowered.slice(1, -1) : lowered
  let end = unwrapped.length
  while (end > 0 && unwrapped[end - 1] === '.') {
    end -= 1
  }
  return end === unwrapped.length ? unwrapped : unwrapped.slice(0, end)
}

function parseIpv4ToUint32(address: string): number | null {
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

function isIpv4Uint32Blocked(ipv4: number): boolean {
  for (const cidr of IPV4_BLOCKED_CIDRS) {
    const shift = IPV4_BIT_LENGTH - cidr.prefixLength
    const mask = shift === IPV4_BIT_LENGTH ? 0 : (IPV4_ALL_BITS_MASK << shift) >>> 0
    if ((ipv4 & mask) >>> 0 === cidr.network) return true
  }
  return false
}

function parseHexGroupList(raw: string): number[] | null {
  if (raw.length === 0) return []
  const parts = raw.split(IPV6_SINGLE_COLON)
  const groups: number[] = []
  for (const part of parts) {
    if (!IPV6_HEX_GROUP_PATTERN.test(part)) return null
    const parsed = Number.parseInt(part, HEX_RADIX)
    if (parsed > IPV6_MAX_GROUP) return null
    groups.push(parsed)
  }
  return groups
}

function expandIpv6EmbeddedIpv4(raw: string): string | null {
  const lastColon = raw.lastIndexOf(IPV6_SINGLE_COLON)
  if (lastColon < 0) return null
  const ipv4 = parseIpv4ToUint32(raw.slice(lastColon + 1))
  if (ipv4 === null) return null
  const high = (ipv4 >>> IPV6_GROUP_BITS).toString(HEX_RADIX)
  const low = (ipv4 & IPV6_MAX_GROUP).toString(HEX_RADIX)
  return `${raw.slice(0, lastColon + 1)}${high}:${low}`
}

function parseIpv6ToGroups(rawAddress: string): Ipv6Groups | null {
  const zoneIndex = rawAddress.indexOf(IPV6_ZONE_DELIMITER)
  const withoutZone = (zoneIndex >= 0 ? rawAddress.slice(0, zoneIndex) : rawAddress).toLowerCase()
  const normalized = withoutZone.includes('.') ? expandIpv6EmbeddedIpv4(withoutZone) : withoutZone
  if (normalized === null) return null

  const halves = normalized.split(IPV6_DOUBLE_COLON)
  if (halves.length > IPV6_EMBEDDED_IPV4_GROUP_COUNT) return null
  const left = parseHexGroupList(halves[0] ?? '')
  if (left === null) return null

  if (halves.length === 1) {
    return left.length === IPV6_GROUP_COUNT ? (left as unknown as Ipv6Groups) : null
  }
  const right = parseHexGroupList(halves[1] ?? '')
  if (right === null) return null
  const missingZeroes = IPV6_GROUP_COUNT - left.length - right.length
  if (missingZeroes < 1) return null
  return [...left, ...new Array<number>(missingZeroes).fill(0), ...right] as unknown as Ipv6Groups
}

function isIpv6GroupsBlocked(groups: Ipv6Groups): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const areFirstFourZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0
  const areFirstFiveZero = areFirstFourZero && g4 === 0
  const areFirstSixZero = areFirstFiveZero && g5 === 0
  if (areFirstSixZero && g6 === 0 && (g7 === 0 || g7 === 1)) return true

  // Block RFC 2765/6052 SIIT IPv4-translated prefix (::ffff:0:0/96).
  if (areFirstFourZero && g4 === IPV6_MAPPED_TAG_GROUP && g5 === 0) return true

  // Check IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) embedded addresses.
  if (areFirstFiveZero && (g5 === IPV6_MAPPED_TAG_GROUP || g5 === 0)) {
    const embeddedIpv4 = ((g6 << IPV6_GROUP_BITS) | g7) >>> 0
    if (isIpv4Uint32Blocked(embeddedIpv4)) return true
  }
  if (g0 === IPV6_SIX_TO_FOUR_PREFIX) {
    const embeddedIpv4 = ((g1 << IPV6_GROUP_BITS) | g2) >>> 0
    if (isIpv4Uint32Blocked(embeddedIpv4)) return true
  }
  if (g0 === IPV6_NAT64_FIRST_GROUP && g1 === IPV6_NAT64_SECOND_GROUP) return true
  if (g0 === IPV6_DISCARD_PREFIX_GROUP && g1 === 0 && g2 === 0 && g3 === 0) return true
  if (g0 === IPV6_TEREDO_FIRST_GROUP && g1 === 0) return true
  if ((g0 & IPV6_ULA_MASK) === IPV6_ULA_PREFIX) return true
  if ((g0 & IPV6_LINK_LOCAL_MASK) === IPV6_LINK_LOCAL_PREFIX) return true
  if ((g0 & IPV6_LINK_LOCAL_MASK) === IPV6_SITE_LOCAL_PREFIX) return true
  if ((g0 & IPV6_MULTICAST_MASK) === IPV6_MULTICAST_PREFIX) return true
  return false
}

/**
 * Determine whether a literal IPv4 or IPv6 address falls within a private, loopback,
 * link-local, cloud-metadata, multicast, or otherwise SSRF-blocked range.
 *
 * @param rawAddress - Candidate IP literal string (optionally bracketed IPv6).
 * @returns `true` if the IP is blocked or malformed.
 */
export function isBlockedIpAddress(rawAddress: string): boolean {
  const normalized = normalizeBareHostname(rawAddress)
  const family = isIP(normalized)
  if (family === IPV4_FAMILY) {
    const parsed = parseIpv4ToUint32(normalized)
    return parsed === null || isIpv4Uint32Blocked(parsed)
  }
  if (family === IPV6_FAMILY) {
    const parsed = parseIpv6ToGroups(normalized)
    return parsed === null || isIpv6GroupsBlocked(parsed)
  }
  return true
}

function isBlockedHostname(hostname: string): boolean {
  if (hostname.length === 0 || BLOCKED_EXACT_HOSTNAMES.has(hostname)) return true
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true
  if (isIP(hostname) !== 0) return isBlockedIpAddress(hostname)
  return false
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= MAX_ASCII_CONTROL_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

function parseCandidateProxyUrl(rawUrl: string): URL {
  if (hasControlCharacter(rawUrl) || ENCODED_NULL_PATTERN.test(rawUrl)) {
    throw createSsrfBlockedError('URL contains forbidden control or null characters')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw createSsrfBlockedError('malformed proxy URL syntax')
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw createSsrfBlockedError(`disallowed protocol "${parsed.protocol}"`, {
      protocol: parsed.protocol,
    })
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw createSsrfBlockedError('embedded URL credentials are forbidden')
  }
  const hostname = normalizeBareHostname(parsed.hostname)
  if (isBlockedHostname(hostname)) {
    throw createSsrfBlockedError(`target host "${hostname}" is private, loopback, or metadata`, {
      hostname,
    })
  }
  return parsed
}

function isMatchedByAllowlistPrefix(target: URL, rawPrefix: string): boolean {
  let allowed: URL
  try {
    allowed = new URL(rawPrefix)
  } catch {
    return false
  }
  if (target.protocol !== allowed.protocol || target.host !== allowed.host) {
    return false
  }
  if (allowed.pathname === '/' || target.pathname === allowed.pathname) {
    return true
  }
  const boundaryPrefix = allowed.pathname.endsWith('/') ? allowed.pathname : `${allowed.pathname}/`
  return target.pathname.startsWith(boundaryPrefix)
}

/**
 * Check whether `targetUrl` matches at least one allowed origin+path prefix without
 * allowing host-suffix (`evil.com`) or sibling-path confusion.
 *
 * @param targetUrl - Parsed target URL to inspect.
 * @param allowlist - Permitted prefix URLs (from server config or online bot `proxyUrls`).
 * @returns `true` if `targetUrl` is covered by an allowlist entry.
 */
export function isUrlAllowedByPrefixes(targetUrl: URL, allowlist: readonly string[]): boolean {
  return allowlist.some((prefix) => isMatchedByAllowlistPrefix(targetUrl, prefix))
}

/**
 * Synchronously check whether a candidate `proxyUrl` uses an allowed `http(s):` scheme
 * and does not point at localhost, internal domains, or private/loopback/metadata IP literals.
 *
 * @param rawUrl - Candidate proxy URL string.
 * @returns `true` when the URL passes synchronous SSRF checks.
 */
export function isSafeSatoriProxyUrl(rawUrl: string): boolean {
  try {
    parseCandidateProxyUrl(rawUrl)
    return true
  } catch {
    return false
  }
}

/**
 * Filter an array of advertised Satori `proxyUrls`, dropping duplicates and any entries
 * violating synchronous SSRF scheme/host/IP checks.
 *
 * @param rawUrls - Raw `proxy_urls` / `proxyUrls` entries.
 * @returns Frozen deduplicated array of syntactically safe `http(s):` URLs.
 */
export function filterSafeSatoriProxyUrls(rawUrls: readonly string[]): readonly string[] {
  const safeUrls: string[] = []
  const seen = new Set<string>()
  for (const rawUrl of rawUrls) {
    if (seen.has(rawUrl) || !isSafeSatoriProxyUrl(rawUrl)) continue
    seen.add(rawUrl)
    safeUrls.push(rawUrl)
  }
  return Object.freeze(safeUrls)
}

async function defaultDnsLookup(hostname: string): Promise<readonly SatoriResolvedIpRecord[]> {
  const records = await dnsLookupPromises(hostname, { all: true, verbatim: true })
  return records.map((record) => ({
    address: record.address,
    family: record.family === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY,
  }))
}

/**
 * Perform full four-layer SSRF validation on a Satori proxy target URL:
 * 1. Strict `http:` / `https:` scheme and no credentials/control bytes;
 * 2. Optional origin+path prefix allowlist enforcement;
 * 3. Hostname and literal IPv4/IPv6 private/loopback/metadata rejection;
 * 4. DNS A/AAAA resolution verifying EVERY returned IP is globally routable.
 *
 * @param rawUrl - Candidate target URL to validate.
 * @param options - Optional prefix allowlist and injectable DNS lookup.
 * @returns Validated {@link URL} safe for non-redirecting fetch.
 * @throws {ElysiaError} HTTP 403 (`PROTO_INVALID_MEDIA_URI`) if any SSRF rule rejects the URL.
 */
export async function validateSatoriProxyUrl(
  rawUrl: string,
  options: ValidateSatoriProxyUrlOptions = {},
): Promise<URL> {
  const parsed = parseCandidateProxyUrl(rawUrl)
  if (options.allowlist !== undefined && !isUrlAllowedByPrefixes(parsed, options.allowlist)) {
    throw createSsrfBlockedError('URL is not permitted by proxyUrls allowlist', {
      origin: parsed.origin,
    })
  }

  const hostname = normalizeBareHostname(parsed.hostname)
  if (isIP(hostname) !== 0) {
    return parsed
  }

  const lookup = options.dnsLookup ?? defaultDnsLookup
  let records: readonly SatoriResolvedIpRecord[]
  try {
    records = await lookup(hostname)
  } catch {
    throw createSsrfBlockedError(`DNS resolution failed for "${hostname}"`, { hostname })
  }
  if (records.length === 0) {
    throw createSsrfBlockedError(`DNS returned no addresses for "${hostname}"`, { hostname })
  }
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw createSsrfBlockedError(`DNS record "${record.address}" for "${hostname}" is blocked`, {
        hostname,
        address: record.address,
      })
    }
  }
  return parsed
}

/** HTTP status code returned when SSRF validation blocks a proxy target (`403`). */
export const SATORI_SSRF_BLOCKED_STATUS = HTTP_STATUS_FORBIDDEN
