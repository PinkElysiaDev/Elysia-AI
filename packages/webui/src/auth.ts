/**
 * Database-independent control plane authentication, fail-closed RBAC (`owner`/`observer`),
 * signed `HttpOnly` session cookies, login rate limiting, and Origin/Host/TrustedProxy
 * CSRF & CSWSH defenses.
 *
 * Persists credentials exclusively in `data/webui-auth.json` (POSIX `0600`) so the
 * control plane remains 100% operational even when `ctx.db` is offline or reloading.
 */

import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { access, mkdir, readFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {
  atomicWriteFile,
  inspectOwnerOnlyFilePermissions,
  type SecretRedactor,
  tightenOwnerOnlyFilePermissions,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from './contracts/rpc.ts'
import { WebuiAuthMode, WebuiErrorCode, type WebuiPrincipal, WebuiRole } from './contracts/types.ts'
import { createWebuiError, WebuiHttpStatus } from './webui-errors.ts'

/** Session cookie name carrying the HMAC-signed control plane session token. */
export const WEBUI_SESSION_COOKIE_NAME = 'elysia_session' as const

/** Relative path to the standalone control plane auth file under the deployment root. */
export const DEFAULT_WEBUI_AUTH_RELATIVE_PATH = 'data/webui-auth.json'

/** Default session lifetime in milliseconds (7 days). */
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000

const AUTH_FILE_VERSION = 1
const AUTH_FILE_MODE = 0o600
const MIN_COOKIE_SIGNING_KEY_LENGTH = 16
const COOKIE_SIGNING_KEY_BYTES = 32
const BOOTSTRAP_TOKEN_BYTES = 24
const SESSION_ID_BYTES = 18
const RECORD_ID_RANDOM_BYTES = 6
const JSON_INDENT_SPACES = 2
const DEFAULT_LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_COOKIE_PATH = '/'
const BOOTSTRAP_OWNER_PRINCIPAL_ID = 'bootstrap_owner' as const
const CFG_ADMIN_TOKEN_PRINCIPAL_ID = 'cfg_admin_token' as const
const USER_ID_PREFIX = 'usr_'
const API_TOKEN_ID_PREFIX = 'tok_'
const ADMIN_TOKEN_FINGERPRINT_CONTEXT = 'admin-token-fp:'
const COOKIE_HEADER_NAME = 'cookie'
const COOKIE_HEADER_DELIMITER = '; '
const GENERIC_HEADER_DELIMITER = ', '
const SCRYPT_SALT_BYTES = 16
const SCRYPT_KEY_LENGTH = 64
const SCRYPT_COST_N = 16_384
const SCRYPT_BLOCK_SIZE_R = 8
const SCRYPT_PARALLELIZATION_P = 1
const SCRYPT_MAXMEM_BYTES = 32 * 1024 * 1024
const SCRYPT_HASH_PREFIX = 'scrypt'
const SCRYPT_ENCODED_PARTS_COUNT = 4
const SCRYPT_PARAMS_PART_INDEX = 1
const SCRYPT_SALT_PART_INDEX = 2
const SCRYPT_DERIVED_PART_INDEX = 3
const SHA256_HASH_PREFIX = 'sha256'
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1_000
const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1_000
const RATE_LIMIT_MAX_FAILURES = 5
const MAX_LOGIN_FAILURE_ENTRIES = 10_000
const MAX_REVOKED_SESSION_ENTRIES = 10_000
const MAX_ACTIVE_SESSION_ENTRIES = 10_000
// Valid scrypt digest evaluated when a login username does not exist to equalize verification latency.
const DUMMY_UNKNOWN_USER_SCRYPT_HASH =
  'scrypt$N=16384,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
const MS_PER_SECOND = 1_000
const BEARER_PREFIX = 'bearer '
const IPV4_MAPPED_PREFIX = '::ffff:'
const IPV4_BITS = 32
const IPV6_BITS = 128
const IPV6_GROUPS = 8
const IPV6_COMPRESSION_MAX_PARTS = 2
const BITS_PER_IPV4_OCTET = 8
const BITS_PER_IPV6_GROUP = 16
const HEX_RADIX = 16
const DECIMAL_RADIX = 10
const OCTET_MASK = 0xff
const VALID_HOST_HEADER_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1'])
const WILDCARD_BIND_HOSTS: ReadonlySet<string> = new Set(['0.0.0.0', '::'])
const MUTATION_HTTP_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const WebuiAuthUserSchema = z
  .object({
    id: z.string().min(1),
    username: z.string().min(1),
    role: z.enum([WebuiRole.OWNER, WebuiRole.OBSERVER]),
    passwordHash: z.string().min(1),
    disabled: z.boolean().default(false),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict()

const WebuiApiTokenSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    role: z.enum([WebuiRole.OWNER, WebuiRole.OBSERVER]),
    tokenHash: z.string().min(1),
    expiresAt: z.number().int().nullable(),
    lastUsedAt: z.number().int().nullable(),
  })
  .strict()

const WebuiAuthStoreFileSchema = z
  .object({
    version: z.literal(AUTH_FILE_VERSION),
    cookieSigningKey: z.string().min(MIN_COOKIE_SIGNING_KEY_LENGTH),
    bootstrapTokenHash: z.string().nullable(),
    users: z.array(WebuiAuthUserSchema).default(() => []),
    apiTokens: z.array(WebuiApiTokenSchema).default(() => []),
  })
  .strict()

/** Persisted user entry inside `data/webui-auth.json`. */
export type WebuiAuthUserRecord = z.infer<typeof WebuiAuthUserSchema>

/** Persisted API bearer token entry inside `data/webui-auth.json`. */
export type WebuiApiTokenRecord = z.infer<typeof WebuiApiTokenSchema>

/** Root JSON structure persisted atomically in `data/webui-auth.json`. */
export type WebuiAuthStoreFile = z.infer<typeof WebuiAuthStoreFileSchema>

/** Resolved client IP, TLS state, and effective host honoring `trustedProxies`. */
export interface ClientNetworkContext {
  readonly remoteIp: string
  readonly isSecure: boolean
  readonly effectiveHost: string
}

/** Options configuring {@link WebuiAuthManager}. */
export interface WebuiAuthManagerOptions {
  /** Absolute path to `data/webui-auth.json`. */
  readonly authFilePath: string
  /** Optional L0 dynamic getter for the active {@link WebuiAuthMode}. */
  readonly getAuthMode?: () => WebuiAuthMode
  /** Optional static fallback authentication mode when `getAuthMode` is omitted. */
  readonly authMode?: WebuiAuthMode
  /** Optional static admin owner token resolved from `webui.auth.adminToken`. */
  readonly getStaticAdminToken?: () => string | undefined
  /** Optional L0 dynamic getter for whether read-only `observer` credentials are permitted. */
  readonly getIsObserverAllowed?: () => boolean
  /** Whether read-only `observer` credentials are permitted (defaults to `true`). */
  readonly isObserverAllowed?: boolean
  /** Optional L0 dynamic getter for session cookie TTL in milliseconds. */
  readonly getSessionTtlMs?: () => number
  /** Session cookie TTL in milliseconds (defaults to 7 days). */
  readonly sessionTtlMs?: number
  /** Bound server host used as an allowed `Host` header candidate. */
  readonly bindHost?: string
  /** Optional L0 dynamic getter for trusted reverse-proxy IPs or CIDR blocks. */
  readonly getTrustedProxies?: () => readonly string[]
  /** Explicit allowlist of trusted reverse-proxy IPs or CIDR blocks (defaults to `[]`). */
  readonly trustedProxies?: readonly string[]
  /** Optional L0 dynamic getter for allowed cross-origin `Origin` values. */
  readonly getAllowedOrigins?: () => readonly string[]
  /** Explicit allowlist of additional permitted cross-origin `Origin` values. */
  readonly allowedOrigins?: readonly string[]
  /** Optional dynamic getter for cookie `Path` attribute (defaults to `'/'`). */
  readonly getCookiePath?: () => string
  /** Optional kernel redactor to register the cookie signing key and bootstrap token. */
  readonly redactor?: SecretRedactor
  /** Optional platform override for deterministic POSIX permission tests. */
  readonly platform?: NodeJS.Platform
  /** Optional warning callback when `data/webui-auth.json` has loose POSIX permissions. */
  readonly onPermissionWarning?: (message: string) => void
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/** Input accepted by {@link WebuiAuthManager.authenticateCredentials}. */
export type LoginCredentialsInput =
  | { readonly username: string; readonly password: string }
  | { readonly token: string }

/** Result returned after a successful credential login. */
export interface AuthenticatedSessionResult {
  readonly principal: WebuiPrincipal
  readonly sessionId: string
  readonly cookieHeaderValue: string
  readonly expiresAt: number
}

interface ActiveSessionRecord {
  readonly sessionId: string
  readonly principal: WebuiPrincipal
  readonly expiresAt: number
  readonly credentialFingerprint?: string
}

interface SignedCookiePayload {
  readonly sid: string
  readonly uid: string
  readonly username: string
  readonly role: WebuiRole
  readonly exp: number
  readonly fp?: string
}

interface LoginFailureWindow {
  failedAttempts: number[]
  lockedUntil: number
}

function deriveScryptBytes(
  secret: string,
  salt: Buffer,
  costN: number,
  blockSizeR: number,
  parallelizationP: number,
  keyLength: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      secret,
      salt,
      keyLength,
      { N: costN, r: blockSizeR, p: parallelizationP, maxmem: SCRYPT_MAXMEM_BYTES },
      (error, derivedKey) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(derivedKey)
      },
    )
  })
}

/**
 * Hash a password or bootstrap token using Node native `crypto.scrypt` with a
 * random 16-byte salt.
 *
 * @param secret - Plaintext password or bootstrap token.
 * @returns Encoded `scrypt$N=16384,r=8,p=1$<salt_b64>$<derived_b64>` string.
 */
export async function hashSecretWithScrypt(secret: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES)
  const derived = await deriveScryptBytes(
    secret,
    salt,
    SCRYPT_COST_N,
    SCRYPT_BLOCK_SIZE_R,
    SCRYPT_PARALLELIZATION_P,
    SCRYPT_KEY_LENGTH,
  )
  return `${SCRYPT_HASH_PREFIX}$N=${String(SCRYPT_COST_N)},r=${String(SCRYPT_BLOCK_SIZE_R)},p=${String(SCRYPT_PARALLELIZATION_P)}$${salt.toString('base64')}$${derived.toString('base64')}`
}

function parseScryptParams(
  rawParams: string,
): { readonly n: number; readonly r: number; readonly p: number } | null {
  const values: Record<string, number> = {}
  for (const pair of rawParams.split(',')) {
    const [key, rawValue] = pair.split('=')
    const numeric = Number.parseInt(rawValue ?? '', DECIMAL_RADIX)
    if (!key || !Number.isInteger(numeric) || numeric <= 0) return null
    if (key !== 'N' && key !== 'r' && key !== 'p') return null
    values[key] = numeric
  }
  const n = values.N ?? 0
  const r = values.r ?? 0
  const p = values.p ?? 0
  return n > 0 && r > 0 && p > 0 ? { n, r, p } : null
}

/**
 * Verify a candidate password or bootstrap token against an encoded `scrypt` hash
 * using constant-time byte comparison (`crypto.timingSafeEqual`).
 *
 * @param candidate - Untrusted candidate secret string.
 * @param storedHash - Persisted `scrypt$...` hash string.
 * @returns `true` if `candidate` matches `storedHash`.
 */
export async function verifyScryptHash(candidate: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$')
  if (parts.length !== SCRYPT_ENCODED_PARTS_COUNT || parts[0] !== SCRYPT_HASH_PREFIX) return false

  const params = parseScryptParams(parts[SCRYPT_PARAMS_PART_INDEX] ?? '')
  if (params === null) return false

  const salt = Buffer.from(parts[SCRYPT_SALT_PART_INDEX] ?? '', 'base64')
  const expected = Buffer.from(parts[SCRYPT_DERIVED_PART_INDEX] ?? '', 'base64')
  if (salt.length === 0 || expected.length === 0) return false

  const actual = await deriveScryptBytes(
    candidate,
    salt,
    params.n,
    params.r,
    params.p,
    expected.length,
  )
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Compute the canonical SHA-256 storage digest for an API bearer token.
 *
 * @param plaintextToken - Raw bearer token value.
 * @returns Encoded `sha256$<hex>` digest string.
 */
export function hashApiTokenSha256(plaintextToken: string): string {
  const hex = createHash('sha256').update(plaintextToken, 'utf8').digest('hex')
  return `${SHA256_HASH_PREFIX}$${hex}`
}

/**
 * Perform a timing-safe comparison between two arbitrary strings by hashing both
 * inputs with SHA-256 prior to `crypto.timingSafeEqual`.
 *
 * @param left - First secret string.
 * @param right - Second secret string.
 * @returns `true` if both strings are byte-identical.
 */
export function isTimingSafeStringEqual(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest()
  const rightDigest = createHash('sha256').update(right, 'utf8').digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

/**
 * Normalize a socket remote address string by stripping IPv4-mapped IPv6 prefixes.
 *
 * @param rawIp - Raw socket remote address or forwarded IP token.
 * @returns Normalized IPv4 or IPv6 address string.
 */
export function normalizeIpAddress(rawIp: string | undefined): string {
  const trimmed = (rawIp ?? '').trim()
  if (trimmed.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)) {
    const mapped = trimmed.slice(IPV4_MAPPED_PREFIX.length)
    if (net.isIPv4(mapped)) return mapped
  }
  return trimmed
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (!net.isIPv4(ip)) return null
  let value = 0n
  for (const octet of ip.split('.')) {
    const parsed = Number.parseInt(octet, DECIMAL_RADIX)
    value = (value << BigInt(BITS_PER_IPV4_OCTET)) | BigInt(parsed & OCTET_MASK)
  }
  return value
}

function expandIpv6Groups(ip: string): readonly string[] | null {
  const parts = ip.split('::')
  if (parts.length > IPV6_COMPRESSION_MAX_PARTS) return null
  const leftGroups = parts[0] ? parts[0].split(':') : []
  const rightGroups =
    parts.length === IPV6_COMPRESSION_MAX_PARTS && parts[1] ? parts[1].split(':') : []
  const missingCount = IPV6_GROUPS - (leftGroups.length + rightGroups.length)
  if ((parts.length === 1 && missingCount !== 0) || missingCount < 0) return null
  return [...leftGroups, ...new Array<string>(missingCount).fill('0'), ...rightGroups]
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null
  const groups = expandIpv6Groups(ip)
  if (groups === null) return null
  let value = 0n
  for (const group of groups) {
    const parsed = Number.parseInt(group, HEX_RADIX)
    if (!Number.isInteger(parsed) || parsed < 0) return null
    value = (value << BigInt(BITS_PER_IPV6_GROUP)) | BigInt(parsed)
  }
  return value
}

function isIpMatchingCidrEntry(candidateIp: string, cidrEntry: string): boolean {
  const [rawNetwork, rawPrefix] = cidrEntry.trim().split('/')
  const networkIp = normalizeIpAddress(rawNetwork)
  if (rawPrefix === undefined) {
    return candidateIp === networkIp
  }

  const prefixLength = Number.parseInt(rawPrefix, DECIMAL_RADIX)
  const isV4 = net.isIPv4(candidateIp) && net.isIPv4(networkIp)
  const isV6 = net.isIPv6(candidateIp) && net.isIPv6(networkIp)
  const totalBits = isV4 ? IPV4_BITS : isV6 ? IPV6_BITS : 0
  if (
    totalBits === 0 ||
    !Number.isInteger(prefixLength) ||
    prefixLength < 0 ||
    prefixLength > totalBits
  ) {
    return false
  }
  if (prefixLength === 0) return true

  const candidateInt = isV4 ? parseIpv4ToBigInt(candidateIp) : parseIpv6ToBigInt(candidateIp)
  const networkInt = isV4 ? parseIpv4ToBigInt(networkIp) : parseIpv6ToBigInt(networkIp)
  if (candidateInt === null || networkInt === null) return false

  const shift = BigInt(totalBits - prefixLength)
  return candidateInt >> shift === networkInt >> shift
}

/**
 * Test whether a TCP peer IP address falls within the configured `trustedProxies`
 * IP or CIDR allowlist.
 *
 * @param remoteIp - Direct TCP peer IP address.
 * @param trustedProxies - Configured list of trusted proxy IPs or CIDR ranges.
 * @returns `true` if `remoteIp` is explicitly trusted.
 */
export function isIpInTrustedProxies(remoteIp: string, trustedProxies: readonly string[]): boolean {
  if (trustedProxies.length === 0) return false
  const normalized = normalizeIpAddress(remoteIp)
  if (normalized.length === 0) return false
  return trustedProxies.some((entry) => isIpMatchingCidrEntry(normalized, entry))
}

/**
 * Read a single normalized header value from either a Fetch `Headers` instance
 * or a Node `IncomingHttpHeaders` record.
 *
 * @param headers - Request headers container.
 * @param name - Case-insensitive header name.
 * @returns First trimmed header value, or `undefined` if absent.
 */
export function readHeaderValue(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    const value = headers.get(name)
    return value !== null ? value.trim() : undefined
  }
  const lowerName = name.toLowerCase()
  const raw = headers[lowerName] ?? headers[name]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw)) {
    const delimiter =
      lowerName === COOKIE_HEADER_NAME ? COOKIE_HEADER_DELIMITER : GENERIC_HEADER_DELIMITER
    const joined = raw.join(delimiter).trim()
    return joined.length > 0 ? joined : undefined
  }
  return undefined
}

/**
 * Parse a `Cookie` header string into a key-value map.
 *
 * @param cookieHeader - Raw `Cookie` request header value.
 * @returns Map of cookie names to raw values.
 */
export function parseCookieHeader(cookieHeader: string | undefined): ReadonlyMap<string, string> {
  const parsed = new Map<string, string>()
  if (!cookieHeader) return parsed
  for (const segment of cookieHeader.split(';')) {
    const separatorIndex = segment.indexOf('=')
    if (separatorIndex <= 0) continue
    const key = segment.slice(0, separatorIndex).trim()
    const value = segment.slice(separatorIndex + 1).trim()
    if (key.length > 0) {
      parsed.set(key, value)
    }
  }
  return parsed
}

/**
 * Strip `elysia_session` cookies and `Authorization` headers before forwarding
 * requests or WebSocket upgrades to a `registerPublicApp` sub-application.
 *
 * @param sourceHeaders - Original incoming Fetch `Headers` or Node headers record.
 * @returns Sanitized Fetch `Headers` guaranteed free of admin session credentials.
 */
export function stripAdminCredentialsFromHeaders(
  sourceHeaders: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
): Headers {
  const sanitized = new Headers()
  if (sourceHeaders instanceof Headers) {
    for (const [key, value] of sourceHeaders.entries()) {
      appendSanitizedHeader(sanitized, key, value)
    }
    return sanitized
  }
  for (const [key, rawValue] of Object.entries(sourceHeaders)) {
    if (rawValue === undefined) continue
    const delimiter =
      key.toLowerCase() === COOKIE_HEADER_NAME ? COOKIE_HEADER_DELIMITER : GENERIC_HEADER_DELIMITER
    const value = typeof rawValue === 'string' ? rawValue : rawValue.join(delimiter)
    appendSanitizedHeader(sanitized, key, value)
  }
  return sanitized
}

function appendSanitizedHeader(target: Headers, key: string, value: string): void {
  const lowerKey = key.toLowerCase()
  if (lowerKey === 'authorization') return
  if (lowerKey === 'cookie') {
    const remainingPairs = value
      .split(';')
      .map((part) => part.trim())
      .filter((part) => {
        const separator = part.indexOf('=')
        if (separator <= 0) return false
        return part.slice(0, separator).trim() !== WEBUI_SESSION_COOKIE_NAME
      })
    if (remainingPairs.length > 0) {
      target.set('cookie', remainingPairs.join('; '))
    }
    return
  }
  target.set(key, value)
}

/**
 * Determine whether `role` satisfies the required {@link RpcAccessLevel} fail-closed.
 *
 * @param role - Authenticated principal role.
 * @param requiredAccess - Endpoint access level (defaults to `'owner'`).
 * @returns `true` if access is permitted.
 */
export function isRoleAuthorized(
  role: WebuiRole,
  requiredAccess: RpcAccessLevel = RpcAccessLevel.OWNER,
): boolean {
  if (requiredAccess === RpcAccessLevel.PUBLIC) return true
  if (requiredAccess === RpcAccessLevel.OBSERVER) {
    return role === WebuiRole.OWNER || role === WebuiRole.OBSERVER
  }
  return role === WebuiRole.OWNER
}

function normalizeHostnameForMatch(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

/**
 * Determine whether a bind host address is an all-interfaces wildcard (`0.0.0.0` or `::`).
 *
 * @param bindHost - Configured or bound listener host string.
 * @returns `true` if `bindHost` is a wildcard interface address.
 */
export function isWildcardBindHost(bindHost: string): boolean {
  return WILDCARD_BIND_HOSTS.has(normalizeHostnameForMatch(bindHost))
}

function readRightmostForwardedToken(rawHeader: string | undefined): string | undefined {
  if (rawHeader === undefined) return undefined
  const parts = rawHeader
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  return parts[parts.length - 1]
}

function resolveClientIpFromForwardedChain(
  forwardedFor: string | undefined,
  directIp: string,
  trustedProxies: readonly string[],
): string {
  const xffParts = (forwardedFor ?? '')
    .split(',')
    .map((part) => normalizeIpAddress(part))
    .filter((part) => part.length > 0)
  const chain = directIp.length > 0 ? [...xffParts, directIp] : xffParts
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const hop = chain[index]
    if (hop !== undefined && !isIpInTrustedProxies(hop, trustedProxies)) {
      return hop
    }
  }
  return chain[0] ?? (directIp || DEFAULT_LOOPBACK_HOST)
}

function extractHostHostname(hostHeader: string): string {
  if (hostHeader.startsWith('[')) {
    const closingIndex = hostHeader.indexOf(']')
    return closingIndex > 0
      ? hostHeader.slice(0, closingIndex + 1).toLowerCase()
      : hostHeader.toLowerCase()
  }
  const colonIndex = hostHeader.indexOf(':')
  return (colonIndex >= 0 ? hostHeader.slice(0, colonIndex) : hostHeader).toLowerCase()
}

function normalizeOriginString(rawOrigin: string): string | null {
  try {
    const parsed = new URL(rawOrigin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return `${parsed.protocol}//${parsed.host}`.toLowerCase()
  } catch {
    return null
  }
}

function isHostAllowedForOrigin(
  hostHeader: string,
  bindHost: string,
  allowedOrigins: readonly string[],
): boolean {
  if (!VALID_HOST_HEADER_PATTERN.test(hostHeader)) return false
  const hostname = normalizeHostnameForMatch(extractHostHostname(hostHeader))
  if (LOOPBACK_HOSTS.has(hostname)) return true
  const normalizedBind = normalizeHostnameForMatch(bindHost)
  if (
    normalizedBind.length > 0 &&
    !WILDCARD_BIND_HOSTS.has(normalizedBind) &&
    hostname === normalizedBind
  ) {
    return true
  }
  return allowedOrigins.some((origin) => {
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      return normalizeHostnameForMatch(parsed.hostname) === hostname
    } catch {
      return false
    }
  })
}

async function hasExistingFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Standalone control plane authentication & network boundary manager backed by
 * `data/webui-auth.json` (`0600`) and an in-memory session store.
 */
export class WebuiAuthManager {
  private readonly options: WebuiAuthManagerOptions
  private readonly now: () => number
  private readonly sessions = new Map<string, ActiveSessionRecord>()
  private readonly revokedSessions = new Map<string, number>()
  private readonly loginFailures = new Map<string, LoginFailureWindow>()
  private store: WebuiAuthStoreFile | null = null
  private initialBootstrapToken: string | null = null
  private effectiveBindHost: string

  /**
   * Construct a {@link WebuiAuthManager} targeting a standalone local auth file.
   *
   * @param options - File path, RBAC settings, proxy/origin lists, and clock overrides.
   */
  constructor(options: WebuiAuthManagerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.effectiveBindHost = options.bindHost ?? DEFAULT_LOOPBACK_HOST
  }

  /**
   * Load `data/webui-auth.json` or initialize a new file (`0600`) with a freshly
   * generated one-time bootstrap token and cookie signing key.
   */
  async loadOrInitialize(): Promise<void> {
    const hasAuthFile = await hasExistingFile(this.options.authFilePath)
    if (hasAuthFile) {
      await this.loadExistingAuthFile()
      return
    }
    await this.initializeNewAuthFile()
  }

  /**
   * Update runtime host binding once the HTTP server binds its listening address.
   *
   * @param host - Bound host address.
   */
  setBoundHost(host: string): void {
    this.effectiveBindHost = host
  }

  /** Return the live L0-hot-read {@link WebuiAuthMode}. */
  getAuthMode(): WebuiAuthMode {
    return this.options.getAuthMode?.() ?? this.options.authMode ?? WebuiAuthMode.BOTH
  }

  /** Return `true` when first-run bootstrap login is still active and no user has replaced it. */
  isBootstrapPending(): boolean {
    const store = this.requireStore()
    return store.bootstrapTokenHash !== null && store.users.length === 0
  }

  /**
   * Return the plaintext bootstrap token generated during this process's first-run
   * initialization (returns `null` when an existing `webui-auth.json` was loaded).
   */
  getGeneratedBootstrapToken(): string | null {
    return this.initialBootstrapToken
  }

  /**
   * Create or update a local password user (`owner` or `observer`) in `data/webui-auth.json`.
   *
   * @param username - Unique login username.
   * @param password - Plaintext password hashed immediately via `crypto.scrypt`.
   * @param role - Assigned RBAC role (`owner` or `observer`).
   * @returns Persisted user record (password stored strictly as scrypt hash).
   */
  async upsertUser(
    username: string,
    password: string,
    role: WebuiRole,
  ): Promise<WebuiAuthUserRecord> {
    const store = this.requireStore()
    const passwordHash = await hashSecretWithScrypt(password)
    const timestamp = this.now()
    const existingIndex = store.users.findIndex((user) => user.username === username)
    const existingUser = existingIndex >= 0 ? store.users[existingIndex] : undefined
    const nextRecord: WebuiAuthUserRecord = {
      id: existingUser?.id ?? `usr_${randomBytes(RECORD_ID_RANDOM_BYTES).toString('hex')}`,
      username,
      role,
      passwordHash,
      disabled: false,
      createdAt: existingUser?.createdAt ?? timestamp,
      updatedAt: timestamp,
    }
    const nextUsers =
      existingIndex >= 0
        ? store.users.map((item, index) => (index === existingIndex ? nextRecord : item))
        : [...store.users, nextRecord]
    const nextBootstrapHash = role === WebuiRole.OWNER ? null : store.bootstrapTokenHash
    await this.persistStore({
      ...store,
      bootstrapTokenHash: nextBootstrapHash,
      users: nextUsers,
    })
    if (role === WebuiRole.OWNER) {
      this.initialBootstrapToken = null
    }
    if (!this.isBootstrapPending()) {
      this.revokeSessionsByPrincipalId(BOOTSTRAP_OWNER_PRINCIPAL_ID)
    }
    return nextRecord
  }

  /**
   * Revoke an issued API bearer token from `data/webui-auth.json` and immediately
   * invalidate any active session cookies minted from that token.
   *
   * @param tokenId - Persisted token identifier (`tok_*`).
   * @returns `true` if the token existed and was revoked, or `false` if not found.
   */
  async revokeApiToken(tokenId: string): Promise<boolean> {
    const store = this.requireStore()
    const nextTokens = store.apiTokens.filter((entry) => entry.id !== tokenId)
    if (nextTokens.length === store.apiTokens.length) return false
    await this.persistStore({ ...store, apiTokens: nextTokens })
    this.revokeSessionsByPrincipalId(tokenId)
    return true
  }

  /**
   * Issue a new API bearer token stored strictly as a SHA-256 hash in `data/webui-auth.json`.
   *
   * @param name - Human-readable token label.
   * @param role - Assigned RBAC role (`owner` or `observer`).
   * @param expiresAt - Optional UTC millisecond expiration timestamp (`null` = non-expiring).
   * @returns Token record and one-time plaintext token string.
   */
  async createApiToken(
    name: string,
    role: WebuiRole,
    expiresAt: number | null = null,
  ): Promise<{ readonly record: WebuiApiTokenRecord; readonly plaintextToken: string }> {
    const store = this.requireStore()
    const plaintextToken = `ely_${randomBytes(BOOTSTRAP_TOKEN_BYTES).toString('base64url')}`
    const record: WebuiApiTokenRecord = {
      id: `tok_${randomBytes(RECORD_ID_RANDOM_BYTES).toString('hex')}`,
      name,
      role,
      tokenHash: hashApiTokenSha256(plaintextToken),
      expiresAt,
      lastUsedAt: null,
    }
    await this.persistStore({ ...store, apiTokens: [...store.apiTokens, record] })
    return { record, plaintextToken }
  }

  /**
   * Resolve client IP, HTTPS status, and effective host honoring `trustedProxies`.
   *
   * @param headers - Request headers container.
   * @param socketRemoteAddress - Direct TCP socket remote IP address.
   * @param isDirectTls - Whether the local listener uses direct TLS.
   * @returns Verified {@link ClientNetworkContext}.
   */
  resolveNetworkContext(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
    socketRemoteAddress: string | undefined,
    isDirectTls: boolean = false,
  ): ClientNetworkContext {
    const directIp = normalizeIpAddress(socketRemoteAddress)
    const trustedProxies = this.getTrustedProxies()
    const isFromTrustedProxy = isIpInTrustedProxies(directIp, trustedProxies)
    const rawHost = readHeaderValue(headers, 'host') ?? ''

    if (!isFromTrustedProxy) {
      return {
        remoteIp: directIp || DEFAULT_LOOPBACK_HOST,
        isSecure: isDirectTls,
        effectiveHost: rawHost,
      }
    }

    const clientIp = resolveClientIpFromForwardedChain(
      readHeaderValue(headers, 'x-forwarded-for'),
      directIp,
      trustedProxies,
    )
    const forwardedProto = readRightmostForwardedToken(
      readHeaderValue(headers, 'x-forwarded-proto'),
    )?.toLowerCase()
    const forwardedHost = readRightmostForwardedToken(readHeaderValue(headers, 'x-forwarded-host'))
    return {
      remoteIp: clientIp,
      isSecure: isDirectTls || forwardedProto === 'https',
      effectiveHost: forwardedHost ?? rawHost,
    }
  }

  /**
   * Enforce Host header anti-DNS-rebinding check and Origin anti-CSRF / anti-CSWSH check.
   *
   * @param headers - Incoming HTTP or WS upgrade request headers.
   * @param networkCtx - Resolved network context from {@link resolveNetworkContext}.
   * @param options - Request method, upgrade flag, and whether an `elysia_session` cookie is present.
   * @throws {ElysiaError} `WEBUI_ORIGIN_REJECTED` (403) on Host or Origin mismatch.
   */
  assertOriginAndHost(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
    networkCtx: ClientNetworkContext,
    options: {
      readonly method: string
      readonly isWebSocketUpgrade: boolean
      readonly hasSessionCookie: boolean
    },
  ): void {
    const allowedOrigins = this.getAllowedOrigins()
    if (
      networkCtx.effectiveHost.length === 0 ||
      !isHostAllowedForOrigin(networkCtx.effectiveHost, this.effectiveBindHost, allowedOrigins)
    ) {
      throw createWebuiError({
        code: WebuiErrorCode.ORIGIN_REJECTED,
        message: `Rejected disallowed Host header "${networkCtx.effectiveHost}"`,
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }

    const rawOrigin = readHeaderValue(headers, 'origin')
    const isMutation = MUTATION_HTTP_METHODS.has(options.method.toUpperCase())
    const shouldRequireOrigin =
      rawOrigin !== undefined ||
      (options.hasSessionCookie && (isMutation || options.isWebSocketUpgrade))
    if (!shouldRequireOrigin) return

    if (rawOrigin === undefined || !this.isOriginPermitted(rawOrigin, networkCtx, allowedOrigins)) {
      throw createWebuiError({
        code: WebuiErrorCode.ORIGIN_REJECTED,
        message: 'Rejected cross-origin or missing Origin header',
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }
  }

  /**
   * Authenticate an incoming HTTP or WebSocket request from its `elysia_session`
   * cookie or `Authorization: Bearer <token>` header.
   *
   * @param headers - Request headers container.
   * @returns Authenticated {@link WebuiPrincipal}, or `null` if unauthenticated.
   */
  async authenticateRequest(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  ): Promise<WebuiPrincipal | null> {
    const authMode = this.getAuthMode()
    const bearerToken = this.extractBearerToken(headers)
    if (bearerToken !== null && authMode !== WebuiAuthMode.COOKIE) {
      const tokenPrincipal = await this.verifyBearerToken(bearerToken)
      if (tokenPrincipal !== null) return tokenPrincipal
    }

    // Signed HttpOnly session cookies are valid across all modes so browser RPC & WS work
    // seamlessly after token login even under default `webui.auth.mode = 'token'`.
    const sessionCookie = parseCookieHeader(readHeaderValue(headers, COOKIE_HEADER_NAME)).get(
      WEBUI_SESSION_COOKIE_NAME,
    )
    if (sessionCookie !== undefined) {
      return this.verifySignedSessionCookie(sessionCookie)
    }

    return null
  }

  /**
   * Check whether the request headers carry an `elysia_session` cookie.
   *
   * @param headers - Request headers container.
   * @returns `true` if `elysia_session` is present in `Cookie`.
   */
  hasSessionCookie(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  ): boolean {
    return parseCookieHeader(readHeaderValue(headers, 'cookie')).has(WEBUI_SESSION_COOKIE_NAME)
  }

  /**
   * Authenticate username/password or token login credentials with sliding-window
   * brute-force lockout protection and issue a signed `HttpOnly` session cookie.
   *
   * @param credentials - Username/password pair or bootstrap/admin/API token.
   * @param networkCtx - Verified client IP and TLS context for rate limiting and `Secure` flag.
   * @returns Authenticated principal and formatted `Set-Cookie` header value.
   */
  async login(
    credentials: LoginCredentialsInput,
    networkCtx: ClientNetworkContext,
  ): Promise<AuthenticatedSessionResult> {
    if (!('token' in credentials) && this.getAuthMode() === WebuiAuthMode.TOKEN) {
      throw createWebuiError({
        code: WebuiErrorCode.FORBIDDEN,
        message: 'Username/password login is disabled when webui.auth.mode is "token"',
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }

    const rateKey = this.buildLoginRateKey(credentials, networkCtx.remoteIp)
    this.assertNotRateLimited(rateKey)

    const principal =
      'token' in credentials
        ? await this.verifyLoginToken(credentials.token)
        : await this.verifyUsernamePassword(credentials.username, credentials.password)

    if (principal === null) {
      this.recordLoginFailure(rateKey)
      throw createWebuiError({
        code: WebuiErrorCode.UNAUTHORIZED,
        message: 'Invalid control plane credentials',
        httpStatus: WebuiHttpStatus.UNAUTHORIZED,
      })
    }

    this.loginFailures.delete(rateKey)
    this.assertObserverEnabled(principal.role)
    return this.issueSessionCookie(principal, networkCtx.isSecure)
  }

  /**
   * Revoke an active session cookie from the in-memory store and return an expired
   * `Set-Cookie` header clearing `elysia_session` in the browser.
   *
   * @param headers - Request headers containing the active `elysia_session` cookie.
   * @param isSecure - Whether the response should include the `Secure` attribute.
   * @returns `Set-Cookie` header value that clears `elysia_session`.
   */
  logout(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
    isSecure: boolean,
  ): string {
    const rawCookie = parseCookieHeader(readHeaderValue(headers, 'cookie')).get(
      WEBUI_SESSION_COOKIE_NAME,
    )
    if (rawCookie !== undefined) {
      const payload = this.decodeVerifiedCookiePayload(rawCookie)
      if (payload !== null) {
        this.sessions.delete(payload.sid)
        this.recordRevokedSession(payload.sid, payload.exp)
      }
    }
    return this.formatSessionCookieHeader('', 0, isSecure)
  }

  /**
   * Enforce fail-closed RBAC against an authenticated principal.
   *
   * @param principal - Authenticated principal from {@link authenticateRequest}.
   * @param requiredAccess - Required {@link RpcAccessLevel} (defaults to `'owner'`).
   * @throws {ElysiaError} `WEBUI_FORBIDDEN` (403) when the principal lacks sufficient role.
   */
  assertAuthorized(
    principal: WebuiPrincipal,
    requiredAccess: RpcAccessLevel = RpcAccessLevel.OWNER,
  ): void {
    this.assertObserverEnabled(principal.role)
    if (!isRoleAuthorized(principal.role, requiredAccess)) {
      throw createWebuiError({
        code: WebuiErrorCode.FORBIDDEN,
        message: `Role "${principal.role}" cannot access "${requiredAccess}" endpoint`,
        httpStatus: WebuiHttpStatus.FORBIDDEN,
        details: { role: principal.role, requiredAccess },
      })
    }
  }

  /** Clear in-memory session and rate-limit caches on service teardown. */
  dispose(): void {
    this.sessions.clear()
    this.revokedSessions.clear()
    this.loginFailures.clear()
  }

  private requireStore(): WebuiAuthStoreFile {
    if (this.store === null) {
      throw createWebuiError({
        code: WebuiErrorCode.UNAUTHORIZED,
        message: 'WebuiAuthManager has not been initialized',
        httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
      })
    }
    return this.store
  }

  private async loadExistingAuthFile(): Promise<void> {
    await this.checkFilePermissions()
    const rawText = await readFile(this.options.authFilePath, 'utf8')
    const parsed = WebuiAuthStoreFileSchema.parse(JSON.parse(rawText))
    this.store = parsed
    this.options.redactor?.register(parsed.cookieSigningKey)
  }

  private async initializeNewAuthFile(): Promise<void> {
    await mkdir(path.dirname(this.options.authFilePath), { recursive: true })
    const cookieSigningKey = randomBytes(COOKIE_SIGNING_KEY_BYTES).toString('hex')
    const bootstrapToken = randomBytes(BOOTSTRAP_TOKEN_BYTES).toString('base64url')
    const bootstrapTokenHash = await hashSecretWithScrypt(bootstrapToken)
    const initialStore: WebuiAuthStoreFile = {
      version: AUTH_FILE_VERSION,
      cookieSigningKey,
      bootstrapTokenHash,
      users: [],
      apiTokens: [],
    }
    await this.persistStore(initialStore)
    this.initialBootstrapToken = bootstrapToken
    this.options.redactor?.register(cookieSigningKey)
  }

  private async persistStore(nextStore: WebuiAuthStoreFile): Promise<void> {
    const serialized = `${JSON.stringify(nextStore, null, JSON_INDENT_SPACES)}\n`
    const activePlatform = this.options.platform ?? process.platform
    await atomicWriteFile(this.options.authFilePath, serialized, {
      fileMode: AUTH_FILE_MODE,
      beforeRename: (tempPath) =>
        tightenOwnerOnlyFilePermissions(tempPath, { platform: activePlatform }),
    })
    this.store = nextStore
  }

  private async checkFilePermissions(): Promise<void> {
    const activePlatform = this.options.platform ?? process.platform
    const inspection = await inspectOwnerOnlyFilePermissions(this.options.authFilePath, {
      platform: activePlatform,
    })
    if (inspection.status !== 'loose') return

    this.options.onPermissionWarning?.(
      `WebUI auth file "${this.options.authFilePath}" has overly permissive permissions (${inspection.detail}); tightening to owner-only`,
    )
    await tightenOwnerOnlyFilePermissions(this.options.authFilePath, { platform: activePlatform })
    const verified = await inspectOwnerOnlyFilePermissions(this.options.authFilePath, {
      platform: activePlatform,
    })
    if (verified.status === 'loose') {
      this.options.onPermissionWarning?.(
        `WebUI auth file "${this.options.authFilePath}" remained overly permissive after tightening (${verified.detail}); manual ACL remediation required`,
      )
    }
  }

  private isOriginPermitted(
    rawOrigin: string,
    networkCtx: ClientNetworkContext,
    allowedOrigins: readonly string[],
  ): boolean {
    const normalizedOrigin = normalizeOriginString(rawOrigin)
    if (normalizedOrigin === null) return false

    const scheme = networkCtx.isSecure ? 'https' : 'http'
    const expectedSameOrigin = `${scheme}://${networkCtx.effectiveHost}`.toLowerCase()
    if (normalizedOrigin === expectedSameOrigin) return true

    return allowedOrigins.some((entry) => normalizeOriginString(entry) === normalizedOrigin)
  }

  private extractBearerToken(
    headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  ): string | null {
    const rawHeader = readHeaderValue(headers, 'authorization')
    if (rawHeader === undefined || !rawHeader.toLowerCase().startsWith(BEARER_PREFIX)) {
      return null
    }
    const token = rawHeader.slice(BEARER_PREFIX.length).trim()
    return token.length > 0 ? token : null
  }

  private isObserverAllowed(): boolean {
    return this.options.getIsObserverAllowed?.() ?? this.options.isObserverAllowed ?? true
  }

  private getSessionTtlMs(): number {
    return this.options.getSessionTtlMs?.() ?? this.options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
  }

  private getTrustedProxies(): readonly string[] {
    return this.options.getTrustedProxies?.() ?? this.options.trustedProxies ?? []
  }

  private getAllowedOrigins(): readonly string[] {
    return this.options.getAllowedOrigins?.() ?? this.options.allowedOrigins ?? []
  }

  private getCookiePath(): string {
    const rawPath = this.options.getCookiePath?.()
    return rawPath?.startsWith('/') ? rawPath : DEFAULT_COOKIE_PATH
  }

  private revokeSessionsByPrincipalId(principalId: string): void {
    for (const [sessionId, record] of this.sessions.entries()) {
      if (record.principal.id === principalId) {
        this.sessions.delete(sessionId)
        this.recordRevokedSession(sessionId, record.expiresAt)
      }
    }
  }

  private computeAdminTokenFingerprint(token: string): string {
    const store = this.requireStore()
    return createHmac('sha256', store.cookieSigningKey)
      .update(`${ADMIN_TOKEN_FINGERPRINT_CONTEXT}${token}`, 'utf8')
      .digest('base64url')
  }

  private async verifyBearerToken(token: string): Promise<WebuiPrincipal | null> {
    const principal = await this.verifyLoginToken(token)
    if (principal === null) return null
    if (principal.role === WebuiRole.OBSERVER && !this.isObserverAllowed()) {
      return null
    }
    return { ...principal, authMode: 'token' }
  }

  private async verifyLoginToken(token: string): Promise<WebuiPrincipal | null> {
    const store = this.requireStore()
    const staticAdminToken = this.options.getStaticAdminToken?.()
    if (
      typeof staticAdminToken === 'string' &&
      staticAdminToken.length > 0 &&
      isTimingSafeStringEqual(token, staticAdminToken)
    ) {
      return {
        id: CFG_ADMIN_TOKEN_PRINCIPAL_ID,
        username: 'admin-token',
        role: WebuiRole.OWNER,
        authMode: 'token',
      }
    }

    if (
      store.bootstrapTokenHash !== null &&
      store.users.length === 0 &&
      (await verifyScryptHash(token, store.bootstrapTokenHash))
    ) {
      return {
        id: BOOTSTRAP_OWNER_PRINCIPAL_ID,
        username: 'bootstrap-owner',
        role: WebuiRole.OWNER,
        authMode: 'token',
      }
    }

    return this.matchStoredApiToken(token, store)
  }

  private matchStoredApiToken(token: string, store: WebuiAuthStoreFile): WebuiPrincipal | null {
    const candidateHash = hashApiTokenSha256(token)
    const nowMs = this.now()
    for (const record of store.apiTokens) {
      if (record.expiresAt !== null && record.expiresAt <= nowMs) continue
      if (isTimingSafeStringEqual(candidateHash, record.tokenHash)) {
        return {
          id: record.id,
          username: record.name,
          role: record.role,
          authMode: 'token',
        }
      }
    }
    return null
  }

  private async verifyUsernamePassword(
    username: string,
    password: string,
  ): Promise<WebuiPrincipal | null> {
    const store = this.requireStore()
    const user = store.users.find((entry) => entry.username === username && !entry.disabled)
    if (user === undefined) {
      // Constant-work dummy scrypt closes the username-enumeration timing oracle.
      await verifyScryptHash(password, DUMMY_UNKNOWN_USER_SCRYPT_HASH)
      return null
    }
    const isValid = await verifyScryptHash(password, user.passwordHash)
    if (!isValid) return null
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      authMode: 'cookie',
    }
  }

  private issueSessionCookie(
    principal: WebuiPrincipal,
    isSecure: boolean,
  ): AuthenticatedSessionResult {
    const ttlMs = this.getSessionTtlMs()
    const expiresAt = this.now() + ttlMs
    const sessionId = randomBytes(SESSION_ID_BYTES).toString('base64url')
    const cookiePrincipal: WebuiPrincipal = { ...principal, authMode: 'cookie' }
    let credentialFingerprint: string | undefined
    if (cookiePrincipal.id === CFG_ADMIN_TOKEN_PRINCIPAL_ID) {
      const staticAdminToken = this.options.getStaticAdminToken?.()
      if (typeof staticAdminToken === 'string' && staticAdminToken.length > 0) {
        credentialFingerprint = this.computeAdminTokenFingerprint(staticAdminToken)
      }
    }
    this.storeActiveSession({
      sessionId,
      principal: cookiePrincipal,
      expiresAt,
      credentialFingerprint,
    })

    const payload: SignedCookiePayload = {
      sid: sessionId,
      uid: cookiePrincipal.id,
      username: cookiePrincipal.username,
      role: cookiePrincipal.role,
      exp: expiresAt,
      ...(credentialFingerprint !== undefined ? { fp: credentialFingerprint } : {}),
    }
    const token = this.signCookiePayload(payload)
    const maxAgeSec = Math.max(1, Math.floor(ttlMs / MS_PER_SECOND))
    return {
      principal: cookiePrincipal,
      sessionId,
      cookieHeaderValue: this.formatSessionCookieHeader(token, maxAgeSec, isSecure),
      expiresAt,
    }
  }

  private signCookiePayload(payload: SignedCookiePayload): string {
    const store = this.requireStore()
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const signature = createHmac('sha256', store.cookieSigningKey)
      .update(encodedPayload, 'utf8')
      .digest('base64url')
    return `${encodedPayload}.${signature}`
  }

  private decodeVerifiedCookiePayload(rawCookie: string): SignedCookiePayload | null {
    const store = this.requireStore()
    const dotIndex = rawCookie.indexOf('.')
    if (dotIndex <= 0 || dotIndex === rawCookie.length - 1) return null

    const encodedPayload = rawCookie.slice(0, dotIndex)
    const actualSignature = rawCookie.slice(dotIndex + 1)
    const expectedSignature = createHmac('sha256', store.cookieSigningKey)
      .update(encodedPayload, 'utf8')
      .digest('base64url')
    if (!isTimingSafeStringEqual(actualSignature, expectedSignature)) return null

    try {
      const decoded = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      ) as Partial<SignedCookiePayload>
      if (
        typeof decoded.sid !== 'string' ||
        typeof decoded.uid !== 'string' ||
        typeof decoded.username !== 'string' ||
        (decoded.role !== WebuiRole.OWNER && decoded.role !== WebuiRole.OBSERVER) ||
        typeof decoded.exp !== 'number' ||
        (decoded.fp !== undefined && typeof decoded.fp !== 'string')
      ) {
        return null
      }
      return decoded as SignedCookiePayload
    } catch {
      return null
    }
  }

  private verifySignedSessionCookie(rawCookie: string): WebuiPrincipal | null {
    const payload = this.decodeVerifiedCookiePayload(rawCookie)
    const nowMs = this.now()
    if (payload === null || payload.exp <= nowMs) return null

    const revokedExp = this.revokedSessions.get(payload.sid)
    if (revokedExp !== undefined) {
      if (revokedExp <= nowMs) this.revokedSessions.delete(payload.sid)
      return null
    }

    const active = this.sessions.get(payload.sid)
    if (active !== undefined) {
      if (
        active.expiresAt <= nowMs ||
        !this.isPrincipalStillActive(active.principal, active.credentialFingerprint)
      ) {
        this.sessions.delete(payload.sid)
        return null
      }
      return active.principal
    }

    // Rehydrate valid pre-restart cookies verified by persisted cookieSigningKey.
    const rehydrated: WebuiPrincipal = {
      id: payload.uid,
      username: payload.username,
      role: payload.role,
      authMode: 'cookie',
    }
    if (!this.isPrincipalStillActive(rehydrated, payload.fp)) return null
    this.sessions.set(payload.sid, {
      sessionId: payload.sid,
      principal: rehydrated,
      expiresAt: payload.exp,
      credentialFingerprint: payload.fp,
    })
    return rehydrated
  }

  private isPrincipalStillActive(
    principal: WebuiPrincipal,
    credentialFingerprint?: string,
  ): boolean {
    if (principal.role === WebuiRole.OBSERVER && !this.isObserverAllowed()) {
      return false
    }
    const store = this.requireStore()
    if (principal.id === BOOTSTRAP_OWNER_PRINCIPAL_ID) {
      return store.bootstrapTokenHash !== null && store.users.length === 0
    }
    if (principal.id === CFG_ADMIN_TOKEN_PRINCIPAL_ID) {
      const currentAdminToken = this.options.getStaticAdminToken?.()
      if (
        typeof currentAdminToken !== 'string' ||
        currentAdminToken.length === 0 ||
        credentialFingerprint === undefined
      ) {
        return false
      }
      return isTimingSafeStringEqual(
        credentialFingerprint,
        this.computeAdminTokenFingerprint(currentAdminToken),
      )
    }
    if (principal.id.startsWith(USER_ID_PREFIX)) {
      const user = store.users.find((entry) => entry.id === principal.id)
      return user !== undefined && !user.disabled && user.role === principal.role
    }
    if (principal.id.startsWith(API_TOKEN_ID_PREFIX)) {
      const tokenRecord = store.apiTokens.find((entry) => entry.id === principal.id)
      if (tokenRecord === undefined || tokenRecord.role !== principal.role) return false
      return tokenRecord.expiresAt === null || tokenRecord.expiresAt > this.now()
    }
    return false
  }

  private formatSessionCookieHeader(token: string, maxAgeSec: number, isSecure: boolean): string {
    const parts = [
      `${WEBUI_SESSION_COOKIE_NAME}=${token}`,
      'HttpOnly',
      'SameSite=Lax',
      `Path=${this.getCookiePath()}`,
      `Max-Age=${String(maxAgeSec)}`,
    ]
    if (isSecure) {
      parts.push('Secure')
    }
    return parts.join('; ')
  }

  private assertObserverEnabled(role: WebuiRole): void {
    if (role === WebuiRole.OBSERVER && !this.isObserverAllowed()) {
      throw createWebuiError({
        code: WebuiErrorCode.FORBIDDEN,
        message: 'Read-only observer access is disabled by configuration',
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }
  }

  private buildLoginRateKey(credentials: LoginCredentialsInput, remoteIp: string): string {
    const accountKey = 'username' in credentials ? credentials.username : '__token__'
    return `${remoteIp}::${accountKey}`
  }

  private assertNotRateLimited(rateKey: string): void {
    const windowRecord = this.loginFailures.get(rateKey)
    if (windowRecord === undefined) return
    const nowMs = this.now()
    if (windowRecord.lockedUntil > nowMs) {
      throw createWebuiError({
        code: WebuiErrorCode.RATE_LIMITED,
        message: 'Too many failed login attempts; try again later',
        httpStatus: WebuiHttpStatus.TOO_MANY_REQUESTS,
        retryable: true,
        details: { retryAfterMs: windowRecord.lockedUntil - nowMs },
      })
    }
  }

  private recordLoginFailure(rateKey: string): void {
    const nowMs = this.now()
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS
    const existing = this.loginFailures.get(rateKey) ?? { failedAttempts: [], lockedUntil: 0 }
    existing.failedAttempts = existing.failedAttempts.filter((ts) => ts >= cutoff)
    existing.failedAttempts.push(nowMs)
    if (existing.failedAttempts.length >= RATE_LIMIT_MAX_FAILURES) {
      existing.lockedUntil = nowMs + RATE_LIMIT_LOCKOUT_MS
      existing.failedAttempts = []
    }
    this.loginFailures.delete(rateKey)
    this.loginFailures.set(rateKey, existing)
    this.pruneLoginFailuresIfOversized(nowMs, cutoff)
  }

  private pruneLoginFailuresIfOversized(nowMs: number, cutoff: number): void {
    if (this.loginFailures.size <= MAX_LOGIN_FAILURE_ENTRIES) return
    for (const [key, entry] of this.loginFailures) {
      if (entry.lockedUntil <= nowMs && entry.failedAttempts.every((ts) => ts < cutoff)) {
        this.loginFailures.delete(key)
      }
    }
    while (this.loginFailures.size > MAX_LOGIN_FAILURE_ENTRIES) {
      const oldestKey = this.loginFailures.keys().next().value
      if (oldestKey === undefined) break
      this.loginFailures.delete(oldestKey)
    }
  }

  private recordRevokedSession(sessionId: string, expiresAt: number): void {
    const nowMs = this.now()
    this.revokedSessions.delete(sessionId)
    this.revokedSessions.set(sessionId, expiresAt)
    if (this.revokedSessions.size <= MAX_REVOKED_SESSION_ENTRIES) return
    for (const [id, exp] of this.revokedSessions) {
      if (exp <= nowMs) this.revokedSessions.delete(id)
    }
    while (this.revokedSessions.size > MAX_REVOKED_SESSION_ENTRIES) {
      const oldestId = this.revokedSessions.keys().next().value
      if (oldestId === undefined) break
      this.revokedSessions.delete(oldestId)
    }
  }

  private storeActiveSession(record: ActiveSessionRecord): void {
    const nowMs = this.now()
    this.sessions.delete(record.sessionId)
    this.sessions.set(record.sessionId, record)
    if (this.sessions.size <= MAX_ACTIVE_SESSION_ENTRIES) return
    for (const [id, entry] of this.sessions) {
      if (entry.expiresAt <= nowMs) this.sessions.delete(id)
    }
    while (this.sessions.size > MAX_ACTIVE_SESSION_ENTRIES) {
      const oldestId = this.sessions.keys().next().value
      if (oldestId === undefined) break
      this.sessions.delete(oldestId)
    }
  }
}
