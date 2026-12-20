/**
 * Pure IPv4/IPv6 CIDR SSRF deny-list matching Go `outbound.DefaultDeniedIPRanges`
 * and `outbound.ValidateBaseURL`, including IPv6-embedded IPv4 unwrapping
 * (`::ffff:`, 6to4 `2002::/16`, NAT64 `64:ff9b::/96`, Teredo `2001::/32`,
 * IPv4-compatible `::/96`, and SIIT IPv4-translated `::ffff:0:0:0/96`).
 */

import { lookup as dnsLookup } from 'node:dns/promises'
import { formatUnknownErrorMessage } from './errors.ts'
import { ALLOWED_HTTP_SCHEMES, hasRawUrlUserinfo } from './url.ts'

const IPV4_BYTE_LENGTH = 4
const IPV6_BYTE_LENGTH = 16
const IPV4_MAX_PREFIX = 32
const IPV6_MAX_PREFIX = 128
const IPV6_GROUP_COUNT = 8
const BYTES_PER_IPV6_GROUP = 2
const BITS_PER_BYTE = 8
const BYTE_MASK = 0xff
const HEX_RADIX = 16
const DOUBLE_COLON = '::'
const DOUBLE_COLON_LENGTH = 2
const IPV4_MAPPED_ZERO_PREFIX_LENGTH = 10
const IPV4_COMPATIBLE_ZERO_PREFIX_LENGTH = 12
const SIIT_ZERO_PREFIX_LENGTH = 8
const EMBEDDED_IPV4_TAIL_START = 12
const SIX_TO_FOUR_IPV4_START = 2
const SIX_TO_FOUR_IPV4_END = 6
const SIX_TO_FOUR_BYTE_0 = 0x20
const SIX_TO_FOUR_BYTE_1 = 0x02
const NAT64_BYTE_0 = 0x00
const NAT64_BYTE_1 = 0x64
const NAT64_BYTE_2 = 0xff
const NAT64_BYTE_3 = 0x9b
const TEREDO_BYTE_0 = 0x20
const TEREDO_BYTE_1 = 0x01
const TEREDO_BYTE_2 = 0x00
const TEREDO_BYTE_3 = 0x00
const NON_NEGATIVE_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/
const HEX_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/

/** Default outbound denied IPv4/IPv6 CIDR ranges matching Go `outbound.DefaultDeniedIPRanges`. */
export const DEFAULT_DENIED_IP_RANGES: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::1/128',
  '::/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
]

const LOOPBACK_CIDRS: readonly string[] = ['127.0.0.0/8', '::1/128']

interface ParsedCidr {
  readonly bytes: Uint8Array
  readonly prefixBits: number
}

/** Options for IP deny-list checks. */
export interface DeniedIpOptions {
  readonly canAllowLoopback?: boolean
}

/** Options for validating an outbound base URL against SSRF policy. */
export interface ValidateOutboundBaseUrlOptions extends DeniedIpOptions {
  readonly deniedCidrs?: readonly string[]
  readonly lookupAddresses?: (hostname: string) => Promise<readonly string[]>
  readonly validateUrl?: (rawUrl: string) => Promise<void> | void
}

function readByteAt(bytes: Uint8Array, index: number): number {
  return bytes[index] ?? 0
}

function stripIpv6Brackets(rawAddress: string): string {
  const trimmed = rawAddress.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseIpv4Bytes(rawAddress: string): Uint8Array | undefined {
  const octets = rawAddress.split('.')
  if (octets.length !== IPV4_BYTE_LENGTH) return undefined
  const bytes = new Uint8Array(IPV4_BYTE_LENGTH)
  for (let index = 0; index < IPV4_BYTE_LENGTH; index += 1) {
    const octet = octets[index]
    if (octet === undefined || !NON_NEGATIVE_DECIMAL_PATTERN.test(octet)) return undefined
    const parsedOctet = Number(octet)
    if (parsedOctet > BYTE_MASK) return undefined
    bytes[index] = parsedOctet
  }
  return bytes
}

function parseIpv6Groups(segment: string): number[] | undefined {
  if (segment === '') return []
  const parts = segment.split(':')
  const groups: number[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === undefined || part === '') return undefined
    if (part.includes('.')) {
      if (index !== parts.length - 1) return undefined
      const ipv4Bytes = parseIpv4Bytes(part)
      if (!ipv4Bytes) return undefined
      groups.push(
        (readByteAt(ipv4Bytes, 0) << BITS_PER_BYTE) | readByteAt(ipv4Bytes, 1),
        (readByteAt(ipv4Bytes, 2) << BITS_PER_BYTE) | readByteAt(ipv4Bytes, 3),
      )
      continue
    }
    if (!HEX_GROUP_PATTERN.test(part)) return undefined
    groups.push(Number.parseInt(part, HEX_RADIX))
  }
  return groups
}

function parseIpv6Bytes(rawAddress: string): Uint8Array | undefined {
  if (!rawAddress.includes(':') || rawAddress.includes('%')) return undefined
  const doubleColonIndex = rawAddress.indexOf(DOUBLE_COLON)
  if (
    doubleColonIndex !== -1 &&
    rawAddress.indexOf(DOUBLE_COLON, doubleColonIndex + DOUBLE_COLON_LENGTH) !== -1
  ) {
    return undefined
  }
  let groups: number[]
  if (doubleColonIndex === -1) {
    const parsed = parseIpv6Groups(rawAddress)
    if (parsed?.length !== IPV6_GROUP_COUNT) return undefined
    groups = parsed
  } else {
    const leftGroups = parseIpv6Groups(rawAddress.slice(0, doubleColonIndex))
    const rightGroups = parseIpv6Groups(rawAddress.slice(doubleColonIndex + DOUBLE_COLON_LENGTH))
    if (!leftGroups || !rightGroups) return undefined
    const missingCount = IPV6_GROUP_COUNT - leftGroups.length - rightGroups.length
    if (missingCount < 1) return undefined
    groups = [...leftGroups, ...new Array<number>(missingCount).fill(0), ...rightGroups]
  }
  const bytes = new Uint8Array(IPV6_BYTE_LENGTH)
  for (let index = 0; index < IPV6_GROUP_COUNT; index += 1) {
    const group = groups[index] ?? 0
    bytes[index * BYTES_PER_IPV6_GROUP] = (group >> BITS_PER_BYTE) & BYTE_MASK
    bytes[index * BYTES_PER_IPV6_GROUP + 1] = group & BYTE_MASK
  }
  return bytes
}

function parseIpBytes(rawIp: string): Uint8Array | undefined {
  const cleaned = stripIpv6Brackets(rawIp)
  if (cleaned === '') return undefined
  return cleaned.includes(':') ? parseIpv6Bytes(cleaned) : parseIpv4Bytes(cleaned)
}

function parseCidr(rawCidr: string): ParsedCidr | undefined {
  const trimmed = rawCidr.trim()
  const slashIndex = trimmed.indexOf('/')
  if (slashIndex === -1 || trimmed.indexOf('/', slashIndex + 1) !== -1) return undefined
  const ipPart = trimmed.slice(0, slashIndex)
  const prefixPart = trimmed.slice(slashIndex + 1)
  if (!NON_NEGATIVE_DECIMAL_PATTERN.test(prefixPart)) return undefined
  const bytes = parseIpBytes(ipPart)
  if (!bytes) return undefined
  const prefixBits = Number(prefixPart)
  const maxPrefix = bytes.length === IPV4_BYTE_LENGTH ? IPV4_MAX_PREFIX : IPV6_MAX_PREFIX
  if (prefixBits > maxPrefix) return undefined
  return { bytes, prefixBits }
}

function matchesCidrBytes(ipBytes: Uint8Array, cidr: ParsedCidr): boolean {
  if (ipBytes.length !== cidr.bytes.length) return false
  const fullBytes = Math.floor(cidr.prefixBits / BITS_PER_BYTE)
  for (let index = 0; index < fullBytes; index += 1) {
    if (ipBytes[index] !== cidr.bytes[index]) return false
  }
  const remainingBits = cidr.prefixBits % BITS_PER_BYTE
  if (remainingBits === 0) return true
  const mask = (BYTE_MASK << (BITS_PER_BYTE - remainingBits)) & BYTE_MASK
  return (readByteAt(ipBytes, fullBytes) & mask) === (readByteAt(cidr.bytes, fullBytes) & mask)
}

function hasZeroPrefix(bytes: Uint8Array, length: number): boolean {
  for (let index = 0; index < length; index += 1) {
    if (bytes[index] !== 0) return false
  }
  return true
}

function extractEmbeddedIpv4(ipBytes: Uint8Array): Uint8Array | undefined {
  if (ipBytes.length !== IPV6_BYTE_LENGTH) return undefined
  const byte0 = readByteAt(ipBytes, 0)
  const byte1 = readByteAt(ipBytes, 1)
  const byte2 = readByteAt(ipBytes, 2)
  const byte3 = readByteAt(ipBytes, 3)

  if (
    hasZeroPrefix(ipBytes, IPV4_MAPPED_ZERO_PREFIX_LENGTH) &&
    readByteAt(ipBytes, 10) === BYTE_MASK &&
    readByteAt(ipBytes, 11) === BYTE_MASK
  ) {
    return ipBytes.slice(EMBEDDED_IPV4_TAIL_START, IPV6_BYTE_LENGTH)
  }
  if (byte0 === SIX_TO_FOUR_BYTE_0 && byte1 === SIX_TO_FOUR_BYTE_1) {
    return ipBytes.slice(SIX_TO_FOUR_IPV4_START, SIX_TO_FOUR_IPV4_END)
  }
  if (
    byte0 === NAT64_BYTE_0 &&
    byte1 === NAT64_BYTE_1 &&
    byte2 === NAT64_BYTE_2 &&
    byte3 === NAT64_BYTE_3
  ) {
    return ipBytes.slice(EMBEDDED_IPV4_TAIL_START, IPV6_BYTE_LENGTH)
  }
  if (
    byte0 === TEREDO_BYTE_0 &&
    byte1 === TEREDO_BYTE_1 &&
    byte2 === TEREDO_BYTE_2 &&
    byte3 === TEREDO_BYTE_3
  ) {
    return new Uint8Array([
      readByteAt(ipBytes, 12) ^ BYTE_MASK,
      readByteAt(ipBytes, 13) ^ BYTE_MASK,
      readByteAt(ipBytes, 14) ^ BYTE_MASK,
      readByteAt(ipBytes, 15) ^ BYTE_MASK,
    ])
  }
  if (hasZeroPrefix(ipBytes, IPV4_COMPATIBLE_ZERO_PREFIX_LENGTH)) {
    const isUnspecifiedOrLoopback =
      readByteAt(ipBytes, 12) === 0 &&
      readByteAt(ipBytes, 13) === 0 &&
      readByteAt(ipBytes, 14) === 0 &&
      readByteAt(ipBytes, 15) <= 1
    return isUnspecifiedOrLoopback
      ? undefined
      : ipBytes.slice(EMBEDDED_IPV4_TAIL_START, IPV6_BYTE_LENGTH)
  }
  if (
    hasZeroPrefix(ipBytes, SIIT_ZERO_PREFIX_LENGTH) &&
    readByteAt(ipBytes, 8) === BYTE_MASK &&
    readByteAt(ipBytes, 9) === BYTE_MASK &&
    readByteAt(ipBytes, 10) === 0 &&
    readByteAt(ipBytes, 11) === 0
  ) {
    return ipBytes.slice(EMBEDDED_IPV4_TAIL_START, IPV6_BYTE_LENGTH)
  }
  return undefined
}

function compileCidrs(rawCidrs: readonly string[]): readonly ParsedCidr[] {
  const parsed: ParsedCidr[] = []
  for (const rawCidr of rawCidrs) {
    const cidr = parseCidr(rawCidr)
    if (cidr !== undefined) {
      parsed.push(cidr)
    }
  }
  return parsed
}

const DEFAULT_PARSED_CIDRS: readonly ParsedCidr[] = compileCidrs(DEFAULT_DENIED_IP_RANGES)
const LOOPBACK_PARSED_CIDRS: readonly ParsedCidr[] = compileCidrs(LOOPBACK_CIDRS)

function isLoopbackBytes(ipBytes: Uint8Array): boolean {
  for (const cidr of LOOPBACK_PARSED_CIDRS) {
    if (matchesCidrBytes(ipBytes, cidr)) {
      return true
    }
  }
  return false
}

function isDeniedIpBytes(
  ipBytes: Uint8Array,
  cidrs: readonly ParsedCidr[],
  canAllowLoopback: boolean,
): boolean {
  if (canAllowLoopback && isLoopbackBytes(ipBytes)) {
    return false
  }
  for (const cidr of cidrs) {
    if (matchesCidrBytes(ipBytes, cidr)) {
      return true
    }
  }
  const embedded = extractEmbeddedIpv4(ipBytes)
  if (embedded !== undefined) {
    return isDeniedIpBytes(embedded, cidrs, canAllowLoopback)
  }
  return false
}

/**
 * Determine whether `ip` falls inside any denied outbound CIDR range.
 * Invalid or empty IP strings fail closed (`true`). IPv6 transition addresses
 * unwrap their embedded IPv4 bytes recursively.
 */
export function isDeniedIpAddress(
  ip: string,
  deniedCidrs?: readonly string[],
  options?: DeniedIpOptions,
): boolean {
  const ipBytes = parseIpBytes(ip)
  if (ipBytes === undefined) return true
  const cidrs = deniedCidrs === undefined ? DEFAULT_PARSED_CIDRS : compileCidrs(deniedCidrs)
  return isDeniedIpBytes(ipBytes, cidrs, options?.canAllowLoopback === true)
}

async function defaultLookupAddresses(hostname: string): Promise<readonly string[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true })
  return results.map((entry) => entry.address)
}

function parseOutboundBaseUrl(rawUrl: string): { readonly trimmed: string; readonly parsed: URL } {
  const trimmed = rawUrl.trim()
  if (trimmed === '') {
    throw new Error('invalid URL: empty')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('invalid URL')
  }
  if (!ALLOWED_HTTP_SCHEMES.has(parsed.protocol)) {
    throw new Error(`unsupported scheme: ${parsed.protocol}`)
  }
  if (parsed.host === '') {
    throw new Error('missing host')
  }
  if (parsed.username !== '' || parsed.password !== '' || hasRawUrlUserinfo(trimmed)) {
    throw new Error('userinfo is not allowed in baseUrl')
  }
  return { trimmed, parsed }
}

function assertAllowedIpAddress(address: string, options: ValidateOutboundBaseUrlOptions): void {
  if (isDeniedIpAddress(address, options.deniedCidrs, options)) {
    throw new Error(`resolved IP ${address} is in the outbound deny list`)
  }
}

/**
 * Validate an outbound upstream base URL against scheme, host, userinfo, and
 * SSRF IP deny-list policy. Callers may supply `validateUrl` or
 * `lookupAddresses` to integrate host-level SSRF guards.
 */
export async function validateOutboundBaseUrl(
  rawUrl: string,
  options: ValidateOutboundBaseUrlOptions = {},
): Promise<void> {
  const { trimmed, parsed } = parseOutboundBaseUrl(rawUrl)
  if (options.validateUrl !== undefined) {
    await options.validateUrl(trimmed)
    return
  }
  const hostname = stripIpv6Brackets(parsed.hostname)
  if (hostname === '') {
    throw new Error('missing hostname')
  }
  if (parseIpBytes(hostname) !== undefined) {
    assertAllowedIpAddress(hostname, options)
    return
  }
  const resolveAddresses = options.lookupAddresses ?? defaultLookupAddresses
  let addresses: readonly string[]
  try {
    addresses = await resolveAddresses(hostname)
  } catch (error) {
    throw new Error(`dns resolve failed: ${formatUnknownErrorMessage(error)}`)
  }
  if (addresses.length === 0) {
    throw new Error('hostname resolved to no addresses')
  }
  for (const address of addresses) {
    assertAllowedIpAddress(address, options)
  }
}
