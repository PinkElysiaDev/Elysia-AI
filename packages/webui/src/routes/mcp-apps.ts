/**
 * Sandboxed MCP Apps HTTP static host (`/apps/:pluginId/*`), dual-mode CSP builder
 * (Mode A single-file inline HTML vs Mode B static ESM zero-`unsafe-inline`),
 * symlink-safe asset resolution, short-lived one-time `appSessionToken` lifecycle,
 * and authenticated `mcpApps/*` metadata/token RPC endpoints.
 *
 * Strictly zero hard dependency on `@elysia-ai/database` (Architecture Redline 3).
 * Never sets or trusts admin session cookies on `/apps/:pluginId/*`.
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  type McpAppsIssueSessionTokenOutput,
  type McpAppsVerifySessionTokenOutput,
  RpcAccessLevel,
} from '../contracts/rpc.ts'
import {
  type McpAppBundleMode,
  type McpAppCspWhitelist,
  type McpAppDescriptor,
  type McpAppManifestEntry,
  type McpAppRegistration,
  WebuiErrorCode,
  type WebuiRole,
} from '../contracts/types.ts'
import {
  createWebuiError,
  isPathInsideDirectory,
  isValidPluginId,
  resolveSafeStaticAssetPath,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import { type BuiltinRpcRegistrationDeps, MIN_NON_EMPTY_LENGTH } from './shared.ts'

/** Default entry HTML relative path when `McpAppRegistration.entryHtml` is omitted. */
export const DEFAULT_MCP_ENTRY_HTML = 'index.html'

/** Default lifetime in milliseconds for a single-app one-time `appSessionToken` (60 seconds). */
export const DEFAULT_APP_SESSION_TTL_MS = 60_000

/** Minimum allowed lifetime in milliseconds for an `appSessionToken` (5 seconds). */
export const MIN_APP_SESSION_TTL_MS = 5_000

/** Maximum allowed lifetime in milliseconds for an `appSessionToken` (5 minutes). */
export const MAX_APP_SESSION_TTL_MS = 300_000

const MCP_APPS_URL_PREFIX = '/apps/'
const APP_SESSION_TOKEN_PREFIX = 'mcpapp_'
const APP_SESSION_TOKEN_BYTES = 32
const MAX_ACTIVE_APP_SESSION_TOKENS = 1_024
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const ASCII_CONTROL_MAX_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f

const HEADER_CONTENT_TYPE = 'Content-Type'
const HEADER_CSP = 'Content-Security-Policy'
const HEADER_NOSNIFF = 'X-Content-Type-Options'
const HEADER_REFERRER_POLICY = 'Referrer-Policy'
const HEADER_CORP = 'Cross-Origin-Resource-Policy'
const HEADER_CACHE_CONTROL = 'Cache-Control'
const HEADER_ACAO = 'Access-Control-Allow-Origin'
const HEADER_ALLOW = 'Allow'

const VALUE_NOSNIFF = 'nosniff'
const VALUE_REFERRER_NO_REFERRER = 'no-referrer'
const VALUE_CORP_SAME_ORIGIN = 'same-origin'
const VALUE_CACHE_NO_STORE = 'no-store'
const VALUE_ACAO_WILDCARD = '*'
const VALUE_ALLOW_GET_HEAD = 'GET, HEAD'
const DEFAULT_BINARY_MIME = 'application/octet-stream'
const TEXT_PLAIN_MIME = 'text/plain; charset=utf-8'

const VALID_APP_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const VALID_RPC_TARGET_PATTERN = /^[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,64}$/
const SAFE_CSP_ORIGIN_PATTERN = /^https?:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[^\s;,'"<>]*)?$/
const FORBIDDEN_ENCODED_TOKENS_PATTERN = /%(?:00|5c|2e|2f|25|3a)/i
const FORBIDDEN_MCP_RPC_PREFIXES: readonly string[] = ['auth/', 'secrets/']
const FORBIDDEN_MCP_RPC_EXACT: ReadonlySet<string> = new Set([
  'mcpapps/issuesessiontoken',
  'mcpapps/verifysessiontoken',
])
const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

const MCP_ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': TEXT_PLAIN_MIME,
}

const McpAppsListInputSchema = z
  .object({
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const McpAppDescriptorOutputSchema = z
  .object({
    pluginId: z.string(),
    appId: z.string(),
    title: z.string(),
    entryUrl: z.string(),
    bundleMode: z.enum(['singlefile', 'esm']),
    allowedRpcs: z.array(z.string()),
    assetHash: z.string(),
  })
  .strict()

const McpAppsListOutputSchema = z
  .object({
    items: z.array(McpAppDescriptorOutputSchema),
  })
  .strict()

const McpAppsIssueSessionTokenInputSchema = z
  .object({
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH),
    appId: z.string().min(MIN_NON_EMPTY_LENGTH),
    ttlMs: z.number().int().min(MIN_APP_SESSION_TTL_MS).max(MAX_APP_SESSION_TTL_MS).optional(),
  })
  .strict()

const McpAppsIssueSessionTokenOutputSchema = z
  .object({
    appSessionToken: z.string().min(MIN_NON_EMPTY_LENGTH),
    pluginId: z.string(),
    appId: z.string(),
    allowedRpcs: z.array(z.string()),
    issuedAt: z.number().int(),
    expiresAt: z.number().int(),
    isOneTime: z.literal(true),
  })
  .strict()

const McpAppsVerifySessionTokenInputSchema = z
  .object({
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH),
    appId: z.string().min(MIN_NON_EMPTY_LENGTH),
    appSessionToken: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const McpAppsVerifySessionTokenOutputSchema = z
  .object({
    isValid: z.literal(true),
    pluginId: z.string(),
    appId: z.string(),
    allowedRpcs: z.array(z.string()),
    expiresAt: z.number().int(),
  })
  .strict()

/** Configuration options accepted by {@link McpAppsRegistry}. */
export interface McpAppsRegistryOptions {
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/** Parameters required to issue a short-lived single-app one-time bridge token. */
export interface IssueMcpAppSessionTokenParams {
  readonly pluginId: string
  readonly appId: string
  readonly principalId: string
  readonly principalRole: WebuiRole
  readonly ttlMs?: number
}

/** Parameters required to verify and atomically consume a one-time `appSessionToken`. */
export interface ConsumeMcpAppSessionTokenParams {
  readonly token: string
  readonly pluginId: string
  readonly appId: string
  readonly principalId: string
}

/** Verified metadata returned once when a valid `appSessionToken` is atomically consumed. */
export interface ConsumedMcpAppSessionToken {
  readonly pluginId: string
  readonly appId: string
  readonly principalId: string
  readonly principalRole: WebuiRole
  readonly allowedRpcs: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number
}

/** Request metadata forwarded to {@link McpAppsRegistry.handleHttpRequest}. */
export interface McpAppHttpRequestContext {
  readonly pluginId: string | undefined
  readonly rawIncomingUrl: string | undefined
  readonly hostOrigin: string
}

interface RegisteredMcpAppRecord {
  readonly registration: McpAppRegistration
  readonly entryHtml: string
  readonly bundleMode: McpAppBundleMode
  readonly cspWhitelist: McpAppCspWhitelist
}

interface ActiveAppSessionTokenRecord {
  readonly tokenHash: string
  readonly pluginId: string
  readonly appId: string
  readonly principalId: string
  readonly principalRole: WebuiRole
  readonly allowedRpcs: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number
}

type AssetLookupResult =
  | {
      readonly status: 'ok'
      readonly app: RegisteredMcpAppRecord
      readonly filePath: string
      readonly bytes: Buffer
    }
  | { readonly status: 'bad_request' | 'forbidden' | 'not_found' }

function isValidAppId(appId: string): boolean {
  return VALID_APP_ID_PATTERN.test(appId) && appId !== '.' && appId !== '..'
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= ASCII_CONTROL_MAX_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

function isAllowedMcpRpcSpec(rpcTarget: string): boolean {
  if (!VALID_RPC_TARGET_PATTERN.test(rpcTarget)) return false
  const normalized = rpcTarget.toLowerCase()
  if (FORBIDDEN_MCP_RPC_EXACT.has(normalized)) return false
  return !FORBIDDEN_MCP_RPC_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function validateCspSourceList(sources: readonly string[] | undefined): readonly string[] {
  if (sources === undefined || sources.length === 0) return []
  const validated: string[] = []
  for (const rawSource of sources) {
    const source = rawSource.trim()
    if (!SAFE_CSP_ORIGIN_PATTERN.test(source)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Rejected unsafe MCP App CSP whitelist source "${rawSource}"`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    validated.push(source)
  }
  return Object.freeze(validated)
}

function validateCspWhitelist(whitelist: McpAppCspWhitelist | undefined): McpAppCspWhitelist {
  return Object.freeze({
    scriptSrc: validateCspSourceList(whitelist?.scriptSrc),
    styleSrc: validateCspSourceList(whitelist?.styleSrc),
    imgSrc: validateCspSourceList(whitelist?.imgSrc),
    fontSrc: validateCspSourceList(whitelist?.fontSrc),
  })
}

function validateAllowedRpcs(allowedRpcs: readonly string[]): readonly string[] {
  for (const target of allowedRpcs) {
    if (!isAllowedMcpRpcSpec(target)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Disallowed or malformed MCP App RPC whitelist target "${target}"`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
  }
  return Object.freeze([...allowedRpcs])
}

function sanitizeHostOriginForCsp(rawHostOrigin: string): string | null {
  try {
    const parsed = new URL(rawHostOrigin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

function joinCspDirective(name: string, sources: readonly string[]): string {
  return `${name} ${sources.join(' ')}`
}

/**
 * Build the strict dual-mode `Content-Security-Policy` header for `/apps/:pluginId/*`.
 *
 * - Mode A (`'singlefile'`): self-contained inline HTML bundle permitting inline scripts/styles
 *   while locking down `default-src 'none'`, `object-src 'none'`, `base-uri 'none'`,
 *   `form-action 'none'`, `connect-src 'none'`, and `frame-ancestors 'self'`.
 * - Mode B (`'esm'`): static ESM bundle strictly forbidding `'unsafe-inline'` across ALL
 *   directives and permitting only `'self'`, the plugin's own `/apps/<pluginId>/` prefix,
 *   and validated explicit whitelist origins.
 *
 * @param pluginId - Validated owning plugin identifier.
 * @param bundleMode - Asset bundling strategy (`'singlefile'` or `'esm'`).
 * @param hostOrigin - Canonical HTTP(S) host origin serving `/apps/<pluginId>/`.
 * @param whitelist - Optional validated explicit CSP source whitelist.
 * @returns Complete `Content-Security-Policy` header value.
 */
export function buildMcpAppCspHeader(
  pluginId: string,
  bundleMode: McpAppBundleMode,
  hostOrigin: string,
  whitelist?: McpAppCspWhitelist,
): string {
  if (!isValidPluginId(pluginId)) {
    throw createWebuiError({
      code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
      message: `Invalid pluginId "${pluginId}" for MCP App CSP header`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const scriptExtra = whitelist?.scriptSrc ?? []
  const styleExtra = whitelist?.styleSrc ?? []
  const imgExtra = whitelist?.imgSrc ?? []
  const fontExtra = whitelist?.fontSrc ?? []

  if (bundleMode === 'esm') {
    const safeOrigin = sanitizeHostOriginForCsp(hostOrigin)
    const pluginAssetPrefix = safeOrigin !== null ? [`${safeOrigin}/apps/${pluginId}/`] : []
    return [
      "default-src 'none'",
      joinCspDirective('script-src', ["'self'", ...pluginAssetPrefix, ...scriptExtra]),
      joinCspDirective('style-src', ["'self'", ...pluginAssetPrefix, ...styleExtra]),
      joinCspDirective('img-src', ["'self'", 'data:', 'blob:', ...pluginAssetPrefix, ...imgExtra]),
      joinCspDirective('font-src', ["'self'", 'data:', ...pluginAssetPrefix, ...fontExtra]),
      "object-src 'none'",
      "connect-src 'none'",
      "frame-ancestors 'self'",
      "form-action 'none'",
      "base-uri 'none'",
    ].join('; ')
  }

  return [
    "default-src 'none'",
    joinCspDirective('script-src', ["'unsafe-inline'", ...scriptExtra]),
    joinCspDirective('style-src', ["'unsafe-inline'", ...styleExtra]),
    joinCspDirective('img-src', ['data:', 'blob:', ...imgExtra]),
    joinCspDirective('font-src', ['data:', ...fontExtra]),
    "object-src 'none'",
    "connect-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

function buildBaselineSecurityHeaders(): Record<string, string> {
  return {
    [HEADER_NOSNIFF]: VALUE_NOSNIFF,
    [HEADER_REFERRER_POLICY]: VALUE_REFERRER_NO_REFERRER,
    [HEADER_CORP]: VALUE_CORP_SAME_ORIGIN,
    [HEADER_CACHE_CONTROL]: VALUE_CACHE_NO_STORE,
  }
}

/**
 * Build a hardened HTTP `403 Forbidden` response with baseline MCP Apps security headers
 * and zero `Set-Cookie` headers (used when rejecting disallowed `Host` headers).
 *
 * @returns Hardened `403 Forbidden` response.
 */
export function buildMcpAppForbiddenResponse(): Response {
  return buildErrorTextResponse('Forbidden', WebuiHttpStatus.FORBIDDEN)
}

function buildErrorTextResponse(
  message: string,
  status: number,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(message, {
    status,
    headers: {
      [HEADER_CONTENT_TYPE]: TEXT_PLAIN_MIME,
      ...buildBaselineSecurityHeaders(),
      ...extraHeaders,
    },
  })
}

function mapFailedLookupToResponse(status: 'bad_request' | 'forbidden' | 'not_found'): Response {
  if (status === 'bad_request') {
    return buildErrorTextResponse('Bad Request', WebuiHttpStatus.BAD_REQUEST)
  }
  if (status === 'forbidden') {
    return buildErrorTextResponse('Forbidden', WebuiHttpStatus.FORBIDDEN)
  }
  return buildErrorTextResponse('Not Found', WebuiHttpStatus.NOT_FOUND)
}

function resolveMcpAssetMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MCP_ASSET_MIME_BY_EXT[ext] ?? DEFAULT_BINARY_MIME
}

function stripQueryAndHash(rawUrl: string): string {
  const queryIdx = rawUrl.indexOf('?')
  const hashIdx = rawUrl.indexOf('#')
  let cutoff = rawUrl.length
  if (queryIdx >= 0 && queryIdx < cutoff) cutoff = queryIdx
  if (hashIdx >= 0 && hashIdx < cutoff) cutoff = hashIdx
  return rawUrl.slice(0, cutoff)
}

function hasTraversalSegment(pathString: string): boolean {
  return pathString.split('/').some((segment) => segment === '.' || segment === '..')
}

function inspectRawSubpathSafety(rawSubpath: string): 'ok' | 'bad_request' | 'forbidden' {
  if (
    rawSubpath.includes('\\') ||
    rawSubpath.includes('\0') ||
    rawSubpath.includes(':') ||
    hasControlCharacters(rawSubpath) ||
    hasTraversalSegment(rawSubpath)
  ) {
    return 'forbidden'
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawSubpath)
  } catch {
    return 'bad_request'
  }
  if (
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes(':') ||
    hasControlCharacters(decoded) ||
    hasTraversalSegment(decoded) ||
    FORBIDDEN_ENCODED_TOKENS_PATTERN.test(decoded)
  ) {
    return 'forbidden'
  }
  return 'ok'
}

/**
 * Check a raw incoming wire URL targeting `/apps/*` before WHATWG URL normalization
 * so raw `..` escapes like `/apps/plugin/../../healthz` are rejected with HTTP 400/403.
 *
 * @param rawIncomingUrl - Raw Node `IncomingMessage.url` string, if present.
 * @returns Hardened HTTP 400/403 `Response` if unsafe, or `null` when safe/not `/apps/*`.
 */
export function guardRawMcpAppsWireUrl(rawIncomingUrl: string | undefined): Response | null {
  const wireSafety = inspectIncomingWireUrl(rawIncomingUrl)
  if (wireSafety === 'bad_request') {
    return buildErrorTextResponse('Bad Request', WebuiHttpStatus.BAD_REQUEST)
  }
  if (wireSafety === 'forbidden') {
    return buildErrorTextResponse('Forbidden', WebuiHttpStatus.FORBIDDEN)
  }
  return null
}

function inspectIncomingWireUrl(
  rawIncomingUrl: string | undefined,
): 'ok' | 'bad_request' | 'forbidden' {
  if (rawIncomingUrl === undefined) return 'ok'
  const rawPathname = stripQueryAndHash(rawIncomingUrl)
  if (!rawPathname.startsWith(MCP_APPS_URL_PREFIX)) return 'ok'
  return inspectRawSubpathSafety(rawPathname.slice(MCP_APPS_URL_PREFIX.length))
}

function getFsErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

async function readVerifiedAssetInsideRealRoot(
  assetDir: string,
  relativeSubpath: string,
): Promise<
  | { readonly status: 'ok'; readonly filePath: string; readonly bytes: Buffer }
  | { readonly status: 'forbidden' | 'not_found' }
> {
  const lexicalPath = resolveSafeStaticAssetPath(assetDir, relativeSubpath)
  if (lexicalPath === null) return { status: 'forbidden' }

  let realAssetRoot: string
  try {
    realAssetRoot = await realpath(assetDir)
  } catch {
    return { status: 'not_found' }
  }

  let candidateLstat: Awaited<ReturnType<typeof lstat>>
  try {
    candidateLstat = await lstat(lexicalPath)
  } catch (error: unknown) {
    const code = getFsErrorCode(error)
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { status: 'not_found' }
      : { status: 'forbidden' }
  }

  let realCandidatePath: string
  try {
    realCandidatePath = await realpath(lexicalPath)
  } catch {
    return candidateLstat.isSymbolicLink() ? { status: 'forbidden' } : { status: 'not_found' }
  }

  if (!isPathInsideDirectory(realCandidatePath, realAssetRoot)) {
    return { status: 'forbidden' }
  }

  const targetStat = await stat(realCandidatePath)
  if (!targetStat.isFile()) return { status: 'not_found' }
  const bytes = await readFile(realCandidatePath)
  return { status: 'ok', filePath: realCandidatePath, bytes }
}

function hashSessionTokenSha256(plaintextToken: string): string {
  return createHash('sha256').update(plaintextToken, 'utf8').digest('hex')
}

function buildManifestEntry(record: RegisteredMcpAppRecord): McpAppManifestEntry {
  return {
    pluginId: record.registration.pluginId,
    appId: record.registration.appId,
    title: record.registration.title,
    entryUrl: `/apps/${record.registration.pluginId}/${record.entryHtml.replace(/^\/+/, '')}`,
    allowedRpcs: record.registration.allowedRpcs,
    assetHash: record.registration.assetHash,
  }
}

function buildDescriptor(record: RegisteredMcpAppRecord): McpAppDescriptor {
  return {
    ...buildManifestEntry(record),
    bundleMode: record.bundleMode,
  }
}

/**
 * Cohesive host registry for sandboxed MCP Apps, cookie-free `/apps/:pluginId/*`
 * asset delivery, and short-lived single-app-scoped one-time bridge tokens.
 */
export class McpAppsRegistry {
  private readonly now: () => number
  private readonly appsByKey = new Map<string, RegisteredMcpAppRecord>()
  private readonly appsByPluginId = new Map<string, RegisteredMcpAppRecord[]>()
  private readonly activeTokens = new Map<string, ActiveAppSessionTokenRecord>()

  /**
   * Construct an isolated {@link McpAppsRegistry}.
   *
   * @param options - Optional injectable clock for deterministic token TTL tests.
   */
  constructor(options?: McpAppsRegistryOptions) {
    this.now = options?.now ?? Date.now
  }

  /**
   * Validate and register an MCP App, returning its canonical key and deterministic cleanup hook.
   *
   * @param app - Plugin-supplied MCP App registration descriptor.
   * @returns Canonical `pluginId:appId` key and cleanup function removing routes and tokens.
   */
  register(app: McpAppRegistration): { readonly appKey: string; readonly unregister: () => void } {
    this.validateRegistration(app)
    const entryHtml = (app.entryHtml ?? DEFAULT_MCP_ENTRY_HTML).replace(/^\/+/, '')
    const appKey = `${app.pluginId}:${app.appId}`
    const previousRecord = this.appsByKey.get(appKey)
    if (previousRecord !== undefined) {
      this.unregisterRecord(appKey, previousRecord)
    }

    const record: RegisteredMcpAppRecord = {
      registration: Object.freeze({
        ...app,
        assetDir: path.resolve(app.assetDir),
        allowedRpcs: validateAllowedRpcs(app.allowedRpcs),
      }),
      entryHtml,
      bundleMode: app.bundleMode ?? 'singlefile',
      cspWhitelist: validateCspWhitelist(app.cspWhitelist),
    }

    this.appsByKey.set(appKey, record)
    const pluginApps = this.appsByPluginId.get(app.pluginId) ?? []
    pluginApps.push(record)
    this.appsByPluginId.set(app.pluginId, pluginApps)

    return {
      appKey,
      unregister: () => this.unregisterRecord(appKey, record),
    }
  }

  /** Return all registered MCP Apps formatted for `RpcManifest.mcpApps`. */
  listManifestEntries(): readonly McpAppManifestEntry[] {
    return [...this.appsByKey.values()].map(buildManifestEntry)
  }

  /**
   * Return detailed metadata descriptors for authenticated `mcpApps/list` queries.
   *
   * @param pluginId - Optional filter confining results to a single owning plugin.
   * @returns Readonly list of {@link McpAppDescriptor} records (never exposes filesystem paths).
   */
  listDescriptors(pluginId?: string): readonly McpAppDescriptor[] {
    const records =
      pluginId !== undefined
        ? (this.appsByPluginId.get(pluginId) ?? [])
        : [...this.appsByKey.values()]
    return records.map(buildDescriptor)
  }

  /**
   * Issue a short-lived, single-app-scoped, one-time bridge token (`appSessionToken`).
   *
   * Stored strictly by SHA-256 digest and revoked immediately on consumption, expiry,
   * or plugin unload. Never accepted as an admin session cookie or bearer token.
   *
   * @param params - Target app coordinates, issuing operator principal, and optional TTL.
   * @returns Issued one-time {@link McpAppsIssueSessionTokenOutput}.
   */
  issueSessionToken(params: IssueMcpAppSessionTokenParams): McpAppsIssueSessionTokenOutput {
    const record = this.appsByKey.get(`${params.pluginId}:${params.appId}`)
    if (record === undefined) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
        message: `MCP App "${params.pluginId}:${params.appId}" is not registered`,
        httpStatus: WebuiHttpStatus.NOT_FOUND,
      })
    }

    const issuedAt = this.now()
    this.pruneExpiredTokens(issuedAt)
    this.evictOldestTokenIfFull()

    const clampedTtl = Math.min(
      MAX_APP_SESSION_TTL_MS,
      Math.max(MIN_APP_SESSION_TTL_MS, params.ttlMs ?? DEFAULT_APP_SESSION_TTL_MS),
    )
    const expiresAt = issuedAt + clampedTtl
    const plaintextToken = `${APP_SESSION_TOKEN_PREFIX}${randomBytes(APP_SESSION_TOKEN_BYTES).toString('base64url')}`
    const tokenHash = hashSessionTokenSha256(plaintextToken)

    this.activeTokens.set(tokenHash, {
      tokenHash,
      pluginId: params.pluginId,
      appId: params.appId,
      principalId: params.principalId,
      principalRole: params.principalRole,
      allowedRpcs: record.registration.allowedRpcs,
      issuedAt,
      expiresAt,
    })

    return {
      appSessionToken: plaintextToken,
      pluginId: params.pluginId,
      appId: params.appId,
      allowedRpcs: record.registration.allowedRpcs,
      issuedAt,
      expiresAt,
      isOneTime: true,
    }
  }

  /**
   * Verify and atomically consume a one-time `appSessionToken` bound to a specific app
   * and issuing principal. Any expired, replayed, or cross-app token returns `null`.
   *
   * @param params - Candidate plaintext token and expected `(pluginId, appId, principalId)` scope.
   * @returns Verified token record on first valid use, or `null` if rejected.
   */
  consumeSessionToken(params: ConsumeMcpAppSessionTokenParams): ConsumedMcpAppSessionToken | null {
    const currentTime = this.now()
    this.pruneExpiredTokens(currentTime)

    const tokenHash = hashSessionTokenSha256(params.token)
    const stored = this.activeTokens.get(tokenHash)
    if (stored === undefined) return null
    if (stored.expiresAt <= currentTime) {
      this.activeTokens.delete(tokenHash)
      return null
    }
    if (
      stored.pluginId !== params.pluginId ||
      stored.appId !== params.appId ||
      stored.principalId !== params.principalId
    ) {
      return null
    }

    this.activeTokens.delete(tokenHash)
    return {
      pluginId: stored.pluginId,
      appId: stored.appId,
      principalId: stored.principalId,
      principalRole: stored.principalRole,
      allowedRpcs: stored.allowedRpcs,
      issuedAt: stored.issuedAt,
      expiresAt: stored.expiresAt,
    }
  }

  /**
   * Serve an isolated, cookie-free static asset or HTML bundle for `/apps/:pluginId/*`.
   *
   * Rejects non-GET/HEAD verbs, path traversal, double-encoding, null bytes, and
   * symlink/junction escapes while attaching strict dual-mode CSP and security headers.
   *
   * @param request - Incoming Web Standard `Request` (cookies/auth headers are ignored).
   * @param reqCtx - Matched `pluginId`, raw incoming wire URL, and host origin.
   * @returns Hardened HTTP `Response` guaranteed never to emit `Set-Cookie`.
   */
  async handleHttpRequest(request: Request, reqCtx: McpAppHttpRequestContext): Promise<Response> {
    const method = request.method.toUpperCase()
    if (!ALLOWED_HTTP_METHODS.has(method)) {
      return buildErrorTextResponse('Method Not Allowed', HTTP_STATUS_METHOD_NOT_ALLOWED, {
        [HEADER_ALLOW]: VALUE_ALLOW_GET_HEAD,
      })
    }

    const wireSafety = inspectIncomingWireUrl(reqCtx.rawIncomingUrl)
    if (wireSafety === 'bad_request') {
      return buildErrorTextResponse('Bad Request', WebuiHttpStatus.BAD_REQUEST)
    }
    if (wireSafety === 'forbidden') {
      return buildErrorTextResponse('Forbidden', WebuiHttpStatus.FORBIDDEN)
    }

    const pluginId = reqCtx.pluginId
    const pluginApps = pluginId !== undefined ? this.appsByPluginId.get(pluginId) : undefined
    if (pluginId === undefined || pluginApps === undefined || pluginApps.length === 0) {
      return buildErrorTextResponse('Not Found', WebuiHttpStatus.NOT_FOUND)
    }

    const rawRelative = this.extractRawRelativeSubpath(request.url, pluginId, reqCtx.rawIncomingUrl)
    const lookup = await this.lookupPluginAsset(pluginApps, rawRelative)
    if (lookup.status !== 'ok') {
      return mapFailedLookupToResponse(lookup.status)
    }

    const headers: Record<string, string> = {
      [HEADER_CONTENT_TYPE]: resolveMcpAssetMimeType(lookup.filePath),
      [HEADER_CSP]: buildMcpAppCspHeader(
        pluginId,
        lookup.app.bundleMode,
        reqCtx.hostOrigin,
        lookup.app.cspWhitelist,
      ),
      [HEADER_ACAO]: VALUE_ACAO_WILDCARD,
      ...buildBaselineSecurityHeaders(),
    }
    const responseBody = method === 'HEAD' ? null : new Uint8Array(lookup.bytes)
    return new Response(responseBody, { status: WebuiHttpStatus.OK, headers })
  }

  /** Clear all registered MCP Apps and revoke every active `appSessionToken` on shutdown. */
  disposeAll(): void {
    this.appsByKey.clear()
    this.appsByPluginId.clear()
    this.activeTokens.clear()
  }

  private validateRegistration(app: McpAppRegistration): void {
    if (!isValidPluginId(app.pluginId)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Invalid pluginId "${app.pluginId}" for MCP App registration`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    if (!isValidAppId(app.appId)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Invalid appId "${app.appId}" for MCP App registration`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    const entryHtml = app.entryHtml ?? DEFAULT_MCP_ENTRY_HTML
    if (
      inspectRawSubpathSafety(entryHtml) !== 'ok' ||
      resolveSafeStaticAssetPath(app.assetDir, entryHtml) === null
    ) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `MCP App entryHtml "${entryHtml}" escapes assetDir`,
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }
  }

  private unregisterRecord(appKey: string, targetRecord: RegisteredMcpAppRecord): void {
    if (this.appsByKey.get(appKey) !== targetRecord) return
    this.appsByKey.delete(appKey)
    const pluginId = targetRecord.registration.pluginId
    const activeApps = this.appsByPluginId.get(pluginId)
    if (activeApps !== undefined) {
      const remaining = activeApps.filter((item) => item !== targetRecord)
      if (remaining.length === 0) this.appsByPluginId.delete(pluginId)
      else this.appsByPluginId.set(pluginId, remaining)
    }
    this.revokeTokensForApp(pluginId, targetRecord.registration.appId)
  }

  private revokeTokensForApp(pluginId: string, appId: string): void {
    for (const [tokenHash, record] of this.activeTokens.entries()) {
      if (record.pluginId === pluginId && record.appId === appId) {
        this.activeTokens.delete(tokenHash)
      }
    }
  }

  private pruneExpiredTokens(currentTime: number): void {
    for (const [tokenHash, record] of this.activeTokens.entries()) {
      if (record.expiresAt <= currentTime) {
        this.activeTokens.delete(tokenHash)
      }
    }
  }

  private evictOldestTokenIfFull(): void {
    if (this.activeTokens.size < MAX_ACTIVE_APP_SESSION_TOKENS) return
    const oldestKey = this.activeTokens.keys().next().value
    if (oldestKey !== undefined) {
      this.activeTokens.delete(oldestKey)
    }
  }

  private extractRawRelativeSubpath(
    requestUrl: string,
    pluginId: string,
    rawIncomingUrl: string | undefined,
  ): string {
    const prefix = `/apps/${pluginId}`
    if (rawIncomingUrl !== undefined) {
      const rawPath = stripQueryAndHash(rawIncomingUrl)
      if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) {
        return rawPath.slice(prefix.length)
      }
    }
    return new URL(requestUrl).pathname.slice(prefix.length)
  }

  private async lookupPluginAsset(
    pluginApps: readonly RegisteredMcpAppRecord[],
    rawRelative: string,
  ): Promise<AssetLookupResult> {
    const pathSafety = inspectRawSubpathSafety(rawRelative)
    if (pathSafety !== 'ok') return { status: pathSafety }

    for (const candidateApp of pluginApps) {
      const targetRelative =
        rawRelative === '' || rawRelative === '/' ? `/${candidateApp.entryHtml}` : rawRelative
      const readResult = await readVerifiedAssetInsideRealRoot(
        candidateApp.registration.assetDir,
        targetRelative,
      )
      if (readResult.status === 'forbidden') return { status: 'forbidden' }
      if (readResult.status === 'ok') {
        return {
          status: 'ok',
          app: candidateApp,
          filePath: readResult.filePath,
          bytes: readResult.bytes,
        }
      }
    }
    return { status: 'not_found' }
  }
}

function buildVerifySessionTokenHandler(registry: McpAppsRegistry) {
  return (
    input: z.infer<typeof McpAppsVerifySessionTokenInputSchema>,
    rpcCtx: { readonly principal: { readonly id: string } },
  ): McpAppsVerifySessionTokenOutput => {
    const consumed = registry.consumeSessionToken({
      token: input.appSessionToken,
      pluginId: input.pluginId,
      appId: input.appId,
      principalId: rpcCtx.principal.id,
    })
    if (consumed === null) {
      throw createWebuiError({
        code: WebuiErrorCode.UNAUTHORIZED,
        message: 'Invalid, expired, replayed, or out-of-scope MCP App session token',
        httpStatus: WebuiHttpStatus.UNAUTHORIZED,
      })
    }
    return {
      isValid: true,
      pluginId: consumed.pluginId,
      appId: consumed.appId,
      allowedRpcs: [...consumed.allowedRpcs],
      expiresAt: consumed.expiresAt,
    }
  }
}

/**
 * Register authenticated control plane RPC methods for MCP Apps discovery and
 * short-lived one-time bridge token issuance/verification (`mcpApps/*`).
 *
 * @param deps - Shared control plane route dependencies.
 * @param registry - Active {@link McpAppsRegistry} backing `/apps/:pluginId/*`.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerMcpAppsRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
  registry: McpAppsRegistry,
): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'mcpApps',
      method: 'list',
      summary: 'List registered sandboxed MCP Apps metadata for authenticated operators',
      access: RpcAccessLevel.OBSERVER,
      input: McpAppsListInputSchema,
      output: McpAppsListOutputSchema,
      handler: (input) => ({ items: [...registry.listDescriptors(input.pluginId)] }),
    }),
    deps.registerRpc({
      namespace: 'mcpApps',
      method: 'issueSessionToken',
      summary: 'Issue a short-lived single-app-scoped one-time bridge token for an MCP App',
      access: RpcAccessLevel.OBSERVER,
      input: McpAppsIssueSessionTokenInputSchema,
      output: McpAppsIssueSessionTokenOutputSchema,
      handler: (input, rpcCtx) =>
        registry.issueSessionToken({
          pluginId: input.pluginId,
          appId: input.appId,
          principalId: rpcCtx.principal.id,
          principalRole: rpcCtx.principal.role,
          ttlMs: input.ttlMs,
        }),
    }),
    deps.registerRpc({
      namespace: 'mcpApps',
      method: 'verifySessionToken',
      summary: 'Atomically verify and consume a one-time MCP App bridge session token',
      access: RpcAccessLevel.OBSERVER,
      input: McpAppsVerifySessionTokenInputSchema,
      output: McpAppsVerifySessionTokenOutputSchema,
      handler: buildVerifySessionTokenHandler(registry),
    }),
  ]
}
