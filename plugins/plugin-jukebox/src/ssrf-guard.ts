/**
 * Outbound SSRF protection, official per-source domain allowlists, local music path
 * containment (anti-traversal / anti-symlink escape), and anti-masked-credential-leak
 * validation for `@elysia-ai/plugin-jukebox`.
 */

import { lookup as dnsLookupPromises } from 'node:dns/promises'
import { lstat, realpath } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isPathInsideRoot, parseExactSecretReference } from '@elysia-ai/kernel'
import {
  createJukeboxError,
  JukeboxErrorCode,
  MASKED_SECRET_VALUE,
  MusicSourceKind,
  type OnlineMusicSourceKind,
} from './config.ts'

/** Maximum redirect hops followed with per-hop SSRF and allowlist verification. */
export const MAX_SOURCE_REDIRECT_HOPS = 5

/** Supported audio file extensions permitted inside `localMusicDir`. */
export const ALLOWED_LOCAL_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.aac',
  '.opus',
])

/**
 * Strict official domain allowlists per online music source (exact hosts + suffix domains).
 *
 * Covers official API, song page, and audio CDN hosts while rejecting arbitrary third-party
 * or internal hosts.
 */
export const OFFICIAL_SOURCE_DOMAIN_ALLOWLIST: Readonly<
  Record<OnlineMusicSourceKind, readonly string[]>
> = Object.freeze({
  [MusicSourceKind.NETEASE]: Object.freeze([
    'music.163.com',
    'y.music.163.com',
    'interface.music.163.com',
    'interface3.music.163.com',
    '.music.126.net',
  ]),
  [MusicSourceKind.QQMUSIC]: Object.freeze([
    'y.qq.com',
    'c.y.qq.com',
    'u.y.qq.com',
    'i.y.qq.com',
    'ws.stream.qqmusic.qq.com',
    '.stream.qqmusic.qq.com',
    '.aqqmusic.tc.qq.com',
  ]),
  [MusicSourceKind.BILIBILI]: Object.freeze([
    'bilibili.com',
    'www.bilibili.com',
    'm.bilibili.com',
    'api.bilibili.com',
    'b23.tv',
    '.bilivideo.com',
    '.bilivideo.cn',
    '.akamaized.net',
  ]),
  [MusicSourceKind.KUGOU]: Object.freeze([
    'kugou.com',
    'www.kugou.com',
    'm.kugou.com',
    'songsearch.kugou.com',
    'wwwapi.kugou.com',
    'trackercdn.kugou.com',
    '.kugou.com',
  ]),
  [MusicSourceKind.KUWO]: Object.freeze([
    'kuwo.cn',
    'www.kuwo.cn',
    'm.kuwo.cn',
    'antiserver.kuwo.cn',
    'search.kuwo.cn',
    '.sycdn.kuwo.cn',
    '.kuwo.cn',
  ]),
})

const HTTPS_PROTOCOL = 'https:'
const NULL_BYTE_CHAR = '\0'
const ENCODED_NULL_BYTE_PATTERN = /%00/i
const WINDOWS_UNC_PREFIX = '\\\\'
const MASKED_ASTERISK_PATTERN = /^[*•·]{3,}$/
const MASKED_PLACEHOLDER_LITERALS: ReadonlySet<string> = new Set([
  MASKED_SECRET_VALUE,
  '[redacted]',
  '<redacted>',
  'redacted',
  '[masked]',
  '<masked>',
])
const MASKED_PLACEHOLDER_TOKEN_PATTERN = /(?:\*{3,}|\[redacted\]|<redacted>|\[masked\]|<masked>)/i

const BLOCKED_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
])

const BLOCKED_HOSTNAME_SUFFIXES: readonly string[] = Object.freeze([
  '.localhost',
  '.localdomain',
  '.local',
  '.internal',
  '.home.arpa',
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
const IPV6_EMBEDDED_IPV4_GROUP_COUNT = 2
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

/**
 * Single DNS resolution record returned by {@link JukeboxDnsLookupFn}.
 */
export interface ResolvedIpRecord {
  readonly address: string
  readonly family: typeof IPV4_FAMILY | typeof IPV6_FAMILY
}

/**
 * Injectable DNS lookup signature returning all A/AAAA records for a hostname.
 */
export type JukeboxDnsLookupFn = (
  hostname: string,
  signal?: AbortSignal,
) => Promise<readonly ResolvedIpRecord[]>

/**
 * Input validated by {@link assertSafeSecretUpdate} to block masked-credential exfiltration.
 */
export interface SecretUpdateValidationInput {
  readonly source: OnlineMusicSourceKind
  readonly currentEndpoint: string
  readonly nextEndpoint?: string
  readonly currentSecretRef?: string
  readonly submittedSecretRef?: string
}

/**
 * Outcome returned by {@link assertSafeSecretUpdate}.
 */
export interface SafeSecretUpdateResult {
  readonly endpoint: string
  readonly secretRef: string | undefined
}

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1)
  }
  return hostname
}

function trimTrailingDots(value: string): string {
  let endIndex = value.length
  while (endIndex > 0 && value[endIndex - 1] === '.') {
    endIndex -= 1
  }
  return endIndex === value.length ? value : value.slice(0, endIndex)
}

/**
 * Normalize a raw hostname string (lowercase, strip IPv6 brackets and trailing FQDN dots).
 *
 * @param rawHostname - Raw URL hostname.
 * @returns Normalized lowercase bare hostname.
 */
export function normalizeHostname(rawHostname: string): string {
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
  const ipv4Int = parseIpv4ToUint32(rawIpv6.slice(lastColonIndex + 1))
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

  const parts = normalized.split(IPV6_DOUBLE_COLON)
  if (parts.length > IPV6_EMBEDDED_IPV4_GROUP_COUNT) return null

  const [leftSeg = '', rightSeg = ''] = parts
  const leftGroups = parseHexGroupSegment(leftSeg)
  if (leftGroups === null) return null

  if (parts.length === 1) {
    return leftGroups.length === IPV6_GROUP_COUNT ? (leftGroups as unknown as Ipv6Groups) : null
  }

  const rightGroups = parseHexGroupSegment(rightSeg)
  if (rightGroups === null) return null

  const missingZeros = IPV6_GROUP_COUNT - leftGroups.length - rightGroups.length
  if (missingZeros < 1) return null

  return [
    ...leftGroups,
    ...new Array<number>(missingZeros).fill(0),
    ...rightGroups,
  ] as unknown as Ipv6Groups
}

function hasZeroPrefix(groups: readonly number[], count: number): boolean {
  for (let index = 0; index < count; index += 1) {
    if (groups[index] !== 0) return false
  }
  return true
}

function combineGroupsToIpv4(highGroup: number, lowGroup: number): number {
  return ((highGroup << IPV6_GROUP_BITS) | lowGroup) >>> 0
}

function isBlockedIpv6Groups(groups: Ipv6Groups): boolean {
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups
  const isZeroOrMapped =
    hasZeroPrefix(groups, IPV6_COMPAT_ZERO_PREFIX_COUNT) ||
    (hasZeroPrefix(groups, IPV6_MAPPED_ZERO_PREFIX_COUNT) && sixth === IPV6_MAPPED_TAG_GROUP) ||
    (hasZeroPrefix(groups, IPV6_TRANSLATED_ZERO_PREFIX_COUNT) &&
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
    hasZeroPrefix(groups.slice(IPV6_EMBEDDED_IPV4_GROUP_COUNT), IPV4_OCTET_COUNT)
  ) {
    return isBlockedIpv4Uint32(combineGroupsToIpv4(seventh, eighth))
  }
  return first === IPV6_SIX_TO_FOUR_PREFIX
    ? isBlockedIpv4Uint32(combineGroupsToIpv4(second, third))
    : false
}

/**
 * Determine whether a hostname refers to localhost, mDNS `.local`, or cloud metadata hosts.
 *
 * @param hostname - Raw or normalized hostname.
 * @returns `true` if the hostname is forbidden by SSRF policy.
 */
export function isBlockedInternalHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  if (normalized.length === 0 || BLOCKED_EXACT_HOSTNAMES.has(normalized)) {
    return true
  }
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/**
 * Determine whether an IPv4 or IPv6 literal belongs to a private, loopback, link-local,
 * cloud metadata, unspecified, multicast, IPv4-mapped (`::ffff:*`), or non-public range.
 *
 * Fails closed (`true`) for zone-scoped or syntactically invalid IP addresses.
 *
 * @param ipAddress - Candidate IPv4 or IPv6 address literal.
 * @returns `true` if the IP must be rejected by SSRF defenses.
 */
export function isPrivateOrReservedIp(ipAddress: string): boolean {
  const normalized = stripIpv6Brackets(ipAddress.trim().toLowerCase())
  if (normalized.length === 0 || normalized.includes(IPV6_ZONE_DELIMITER)) {
    return true
  }

  const ipv4Int = parseIpv4ToUint32(normalized)
  if (ipv4Int !== null) return isBlockedIpv4Uint32(ipv4Int)

  const ipv6Groups = parseIpv6Groups(normalized)
  if (ipv6Groups !== null) return isBlockedIpv6Groups(ipv6Groups)

  return true
}

/**
 * Determine whether a normalized hostname matches a source's official domain allowlist.
 *
 * Entries starting with `.` match subdomains of that suffix (and never bare suffix spoofing
 * like `evilmusic.126.net`); entries without `.` require exact match.
 *
 * @param hostname - Raw or normalized hostname.
 * @param source - Online music source identifier.
 * @returns `true` when `hostname` is explicitly allowed for `source`.
 */
export function isHostAllowedForSource(hostname: string, source: OnlineMusicSourceKind): boolean {
  const normalized = normalizeHostname(hostname)
  if (
    normalized.length === 0 ||
    normalized.startsWith('.') ||
    isBlockedInternalHostname(normalized)
  ) {
    return false
  }
  const allowlist = OFFICIAL_SOURCE_DOMAIN_ALLOWLIST[source]
  return allowlist.some((rule) =>
    rule.startsWith('.')
      ? normalized.length > rule.length && normalized.endsWith(rule)
      : normalized === rule,
  )
}

/**
 * Detect which online music source owns `rawUrl` based on its HTTPS hostname allowlist.
 *
 * @param rawUrl - Candidate absolute URL string.
 * @returns Matching {@link OnlineMusicSourceKind}, or `null` if not an official allowlisted URL.
 */
export function identifySourceByUrl(rawUrl: string): OnlineMusicSourceKind | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsedUrl.protocol !== HTTPS_PROTOCOL) return null
  const host = normalizeHostname(parsedUrl.hostname)
  for (const source of Object.keys(OFFICIAL_SOURCE_DOMAIN_ALLOWLIST) as OnlineMusicSourceKind[]) {
    if (isHostAllowedForSource(host, source)) return source
  }
  return null
}

/**
 * Default DNS resolver returning all A/AAAA addresses using `node:dns/promises`.
 *
 * @param hostname - Domain name to resolve.
 * @param signal - Optional cancellation signal.
 * @returns Frozen array of resolved IPv4/IPv6 records.
 */
export async function defaultJukeboxDnsLookup(
  hostname: string,
  signal?: AbortSignal,
): Promise<readonly ResolvedIpRecord[]> {
  signal?.throwIfAborted()
  const entries = await dnsLookupPromises(hostname, { all: true, verbatim: true })
  return Object.freeze(
    entries.map((entry) =>
      Object.freeze({
        address: entry.address,
        family: entry.family === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY,
      }),
    ),
  )
}

function assertPermittedSourceHost(parsedUrl: URL, source?: OnlineMusicSourceKind): void {
  if (parsedUrl.protocol !== HTTPS_PROTOCOL) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Disallowed URL protocol "${parsedUrl.protocol}"; only https: is permitted`,
      details: { protocol: parsedUrl.protocol },
    })
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: 'Blocked URL containing embedded credentials',
    })
  }

  const host = normalizeHostname(parsedUrl.hostname)
  if (isBlockedInternalHostname(host) || isIP(host) !== 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Blocked direct IP or internal hostname "${host}"`,
      details: { host },
    })
  }

  const isPermittedHost =
    source !== undefined
      ? isHostAllowedForSource(host, source)
      : identifySourceByUrl(parsedUrl.href) !== null
  if (!isPermittedHost) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Hostname "${host}" is outside the official music source domain allowlist`,
      details: { host, source: source ?? null },
    })
  }
}

function parseAndValidateHttpsUrl(rawUrl: string, source?: OnlineMusicSourceKind): URL {
  const trimmed = rawUrl.trim()
  if (
    trimmed.length === 0 ||
    trimmed.includes(NULL_BYTE_CHAR) ||
    ENCODED_NULL_BYTE_PATTERN.test(trimmed)
  ) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: 'Blocked empty or null-byte-containing source URL',
    })
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Invalid source URL "${trimmed}"`,
      cause: error,
    })
  }

  assertPermittedSourceHost(parsedUrl, source)
  return parsedUrl
}

/**
 * Validate an outbound online-source URL synchronously against HTTPS + official domain allowlist
 * rules and asynchronously against DNS resolution to reject private/loopback/metadata IPs.
 *
 * @param rawUrl - Candidate HTTPS URL (including redirect targets).
 * @param options - Optional source scope, custom DNS lookup, and AbortSignal.
 * @returns Validated {@link URL} instance safe for outbound fetch.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SSRF_BLOCKED` (403) on any SSRF violation.
 */
export async function validateOutboundSourceUrl(
  rawUrl: string,
  options?: {
    readonly source?: OnlineMusicSourceKind
    readonly dnsLookup?: JukeboxDnsLookupFn
    readonly signal?: AbortSignal
  },
): Promise<URL> {
  const parsedUrl = parseAndValidateHttpsUrl(rawUrl, options?.source)
  const host = normalizeHostname(parsedUrl.hostname)
  const dnsLookup = options?.dnsLookup ?? defaultJukeboxDnsLookup

  let addresses: readonly ResolvedIpRecord[]
  try {
    addresses = await dnsLookup(host, options?.signal)
  } catch (error: unknown) {
    options?.signal?.throwIfAborted()
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `DNS resolution failed for "${host}"`,
      details: { host },
      cause: error,
    })
  }

  if (addresses.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `DNS resolution returned no addresses for "${host}"`,
      details: { host },
    })
  }

  for (const record of addresses) {
    if (isPrivateOrReservedIp(record.address)) {
      throw createJukeboxError({
        code: JukeboxErrorCode.SSRF_BLOCKED,
        message: `Blocked SSRF target: "${host}" resolved to non-public IP "${record.address}"`,
        details: { host, resolvedAddress: record.address },
      })
    }
  }

  return parsedUrl
}

async function resolveCanonicalAnchor(targetPath: string): Promise<string> {
  const absolutePath = path.resolve(targetPath)
  const trailingSegments: string[] = []
  let currentPath = absolutePath

  while (true) {
    try {
      const canonical = await realpath(currentPath)
      return trailingSegments.length === 0
        ? canonical
        : path.join(canonical, ...trailingSegments.reverse())
    } catch {
      const parentPath = path.dirname(currentPath)
      if (parentPath === currentPath) return absolutePath
      trailingSegments.push(path.basename(currentPath))
      currentPath = parentPath
    }
  }
}

async function canonicalizeExistingLocalFile(
  resolvedCandidate: string,
  candidatePath: string,
): Promise<string> {
  let linkStats: Awaited<ReturnType<typeof lstat>>
  try {
    linkStats = await lstat(resolvedCandidate)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music file does not exist or cannot be inspected safely',
      details: { candidatePath },
      cause: error,
    })
  }

  try {
    return await realpath(resolvedCandidate)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: linkStats.isSymbolicLink()
        ? 'Blocked dangling symbolic link inside localMusicDir'
        : 'Unable to canonicalize local music file path',
      details: { candidatePath },
      cause: error,
    })
  }
}

function resolveLexicallyContainedPath(candidatePath: string, resolvedRoot: string): string {
  const trimmed = candidatePath.trim()
  if (
    trimmed.length === 0 ||
    trimmed.includes(NULL_BYTE_CHAR) ||
    ENCODED_NULL_BYTE_PATTERN.test(trimmed) ||
    trimmed.startsWith(WINDOWS_UNC_PREFIX)
  ) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music path contains forbidden null bytes, UNC prefix, or is empty',
    })
  }

  const resolvedCandidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed)
  if (!isPathInsideRoot(resolvedCandidate, resolvedRoot)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music path escapes the configured localMusicDir boundary',
      details: { candidatePath },
    })
  }
  return resolvedCandidate
}

/**
 * Validate a candidate local audio file path strictly inside `localMusicDir`.
 *
 * Defends against `..` traversal, null bytes, UNC paths, non-audio extensions, and both
 * live and dangling symbolic links escaping `localMusicDir`.
 *
 * @param candidatePath - Relative or absolute candidate audio file path.
 * @param localMusicDir - Configured trusted local music directory.
 * @param rootDir - Workspace root used to resolve relative `localMusicDir`.
 * @returns Canonical absolute path and `file://` URL guaranteed inside `localMusicDir`.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_PATH_FORBIDDEN` (403) on escape or invalid path.
 */
export async function validateLocalMusicFilePath(
  candidatePath: string,
  localMusicDir: string,
  rootDir: string,
): Promise<{
  readonly canonicalPath: string
  readonly relativePosixPath: string
  readonly fileUrl: string
}> {
  const resolvedRoot = path.resolve(rootDir, localMusicDir)
  const resolvedCandidate = resolveLexicallyContainedPath(candidatePath, resolvedRoot)
  const canonicalRoot = await resolveCanonicalAnchor(resolvedRoot)
  const canonicalTarget = await canonicalizeExistingLocalFile(resolvedCandidate, candidatePath)
  const relativePath = path.relative(canonicalRoot, canonicalTarget)
  if (relativePath.length === 0 || !isPathInsideRoot(canonicalTarget, canonicalRoot)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Canonicalized local music file escapes localMusicDir via symbolic link',
      details: { candidatePath },
    })
  }

  const ext = path.extname(canonicalTarget).toLowerCase()
  if (!ALLOWED_LOCAL_AUDIO_EXTENSIONS.has(ext)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: `Disallowed local audio file extension "${ext || '(none)'}"`,
      details: { extension: ext },
    })
  }

  return {
    canonicalPath: canonicalTarget,
    relativePosixPath: relativePath.split(path.sep).join('/'),
    fileUrl: pathToFileURL(canonicalTarget).href,
  }
}

/**
 * Determine whether a credential string is a masked placeholder (such as `'***'`).
 *
 * @param value - Candidate credential string.
 * @returns `true` if `value` is a masked placeholder that must never be sent or persisted.
 */
export function isMaskedSecretPlaceholder(value: string): boolean {
  const trimmed = value.trim()
  const lowered = trimmed.toLowerCase()
  return (
    MASKED_PLACEHOLDER_LITERALS.has(lowered) ||
    MASKED_ASTERISK_PATTERN.test(trimmed) ||
    MASKED_PLACEHOLDER_TOKEN_PATTERN.test(trimmed)
  )
}

/**
 * Assert that a resolved runtime cookie/credential is NOT a masked placeholder before attaching
 * it to any outbound HTTP request.
 *
 * @param resolvedCredential - Resolved secret string about to be placed in an outbound header.
 * @param source - Online music source identifier.
 * @returns Clean credential string, or `undefined` when empty/unconfigured.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` (403) if masked.
 */
export function assertUsableOutboundCredential(
  resolvedCredential: string | undefined,
  source: OnlineMusicSourceKind,
): string | undefined {
  if (resolvedCredential === undefined) return undefined
  const trimmed = resolvedCredential.trim()
  if (trimmed.length === 0) return undefined
  if (isMaskedSecretPlaceholder(trimmed)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Refused to transmit masked credential placeholder to "${source}"`,
      details: { source },
    })
  }
  return trimmed
}

/**
 * Assert that a persisted secret configuration value uses `${secret:<key>}` or `${env:<VAR>}`
 * reference syntax rather than raw plaintext credentials or masked placeholders.
 *
 * @param secretRef - Candidate secret reference string to store.
 * @param fieldName - Configuration field name for diagnostics.
 * @returns Trimmed validated `${secret:...}` or `${env:...}` reference.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` or `RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN`.
 */
export function assertSecretReferenceOnly(secretRef: string, fieldName: string): string {
  const trimmed = secretRef.trim()
  if (isMaskedSecretPlaceholder(trimmed)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Refused to persist masked placeholder into "${fieldName}"`,
      details: { fieldName },
    })
  }
  if (parseExactSecretReference(trimmed) === undefined) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN,
      message: `Plaintext credential forbidden in "${fieldName}"; use "\${secret:<key>}" or "\${env:<VAR>}"`,
      details: { fieldName },
    })
  }
  return trimmed
}

/**
 * Enforce anti-masked-credential-leak protection when updating an online source's endpoint
 * and/or secret reference.
 *
 * Blocks the classic exfiltration attack where an attacker submits a masked placeholder (`***`)
 * while simultaneously changing the upstream endpoint host to trick the backend into forwarding
 * an existing stored Cookie to a different host. Also enforces official domain allowlisting and
 * `${secret:...}`-only storage on non-masked updates.
 *
 * @param input - Current and submitted source endpoint & secret reference values.
 * @returns Validated next `{ endpoint, secretRef }` pair.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` (403), `RUNTIME_JUKEBOX_SSRF_BLOCKED` (403), or `RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN` (400).
 */
export function assertSafeSecretUpdate(input: SecretUpdateValidationInput): SafeSecretUpdateResult {
  const currentUrl = parseAndValidateHttpsUrl(input.currentEndpoint, input.source)
  const submittedSecret = input.submittedSecretRef?.trim()
  const hasSubmittedMasked =
    submittedSecret !== undefined && isMaskedSecretPlaceholder(submittedSecret)
  const hasEndpointChange =
    input.nextEndpoint !== undefined && input.nextEndpoint.trim() !== input.currentEndpoint.trim()

  if (hasSubmittedMasked && hasEndpointChange) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Blocked source config update for "${input.source}": cannot retain masked secret while changing upstream endpoint`,
      details: { source: input.source },
    })
  }

  const nextUrl =
    input.nextEndpoint !== undefined
      ? parseAndValidateHttpsUrl(input.nextEndpoint, input.source)
      : currentUrl
  const isOriginChanged = nextUrl.origin !== currentUrl.origin

  if (isOriginChanged && input.currentSecretRef !== undefined && submittedSecret === undefined) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Blocked endpoint origin change for "${input.source}" while retaining existing stored credential`,
      details: { source: input.source },
    })
  }

  if (submittedSecret === undefined) {
    return { endpoint: nextUrl.href, secretRef: input.currentSecretRef }
  }
  if (submittedSecret.length === 0) {
    return { endpoint: nextUrl.href, secretRef: undefined }
  }
  if (hasSubmittedMasked) {
    if (input.currentSecretRef === undefined) {
      throw createJukeboxError({
        code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
        message: `Refused to store masked secret placeholder for "${input.source}"`,
        details: { source: input.source },
      })
    }
    return { endpoint: nextUrl.href, secretRef: input.currentSecretRef }
  }

  const validatedRef = assertSecretReferenceOnly(submittedSecret, `sourceSecrets.${input.source}`)
  return { endpoint: nextUrl.href, secretRef: validatedRef }
}
