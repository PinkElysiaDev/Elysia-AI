/**
 * Cohesive error translation, path-boundary guards, and soft service probing helpers
 * shared across `@elysia-ai/webui` runtime modules.
 */

import path from 'node:path'
import {
  ConfigDomainError,
  type Context,
  ElysiaError,
  ErrorDomain,
  KernelErrorCode,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { WebuiErrorCode, type WebuiErrorPayload } from './contracts/types.ts'

/** HTTP status codes used by control plane error responses. */
export const WebuiHttpStatus = {
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const

const EXT_ROUTE_PREFIX = '/api/ext/'
const OVERLAY_BASE_PATH = '/overlay'
const PUBLIC_ROUTE_PREFIX = '/public/'
const FORBIDDEN_PUBLIC_PREFIXES: readonly string[] = ['/api', '/apps', '/healthz', '/readyz']
const VALID_PLUGIN_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const ASCII_CONTROL_MAX_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const INTERNAL_ERROR_CODE = 'WEBUI_INTERNAL_ERROR'
const INTERNAL_ERROR_MESSAGE = 'Control plane internal error'
const MULTI_SLASH_PATTERN = /\/{2,}/g

/** Options accepted by {@link createWebuiError}. */
export interface CreateWebuiErrorOptions {
  readonly code: WebuiErrorCode
  readonly message: string
  readonly httpStatus: number
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

/** Translated HTTP status and redacted payload ready to serialize as JSON. */
export interface MappedWebuiError {
  readonly httpStatus: number
  readonly payload: WebuiErrorPayload
}

/** Result of validating an admin-protected plugin route mounted under `/api/ext/<pluginId>`. */
export interface ValidatedExtRoutePath {
  readonly basePath: string
  readonly pluginId: string
}

/**
 * Create a structured {@link ElysiaError} belonging to the `webui` error domain.
 *
 * @param options - Error code, message, HTTP status, retryability, and optional details.
 * @returns Structured {@link ElysiaError}.
 */
export function createWebuiError(options: CreateWebuiErrorOptions): ElysiaError {
  return new ElysiaError({
    code: options.code,
    domain: ErrorDomain.WEBUI,
    message: options.message,
    httpStatus: options.httpStatus,
    retryable: options.retryable ?? false,
    details: options.details,
    cause: options.cause,
  })
}

/**
 * Create a retryable HTTP 503 `KERNEL_SERVICE_UNAVAILABLE` error when an optional
 * data-plane service (such as `db`, `filters`, `protocol`, or `agent`) is offline.
 *
 * @param serviceKey - Optional Cordis service key that is currently unavailable.
 * @param detailMessage - Optional diagnostic reason explaining the unavailability.
 * @returns Structured {@link ElysiaError} with `httpStatus: 503` and `retryable: true`.
 */
export function createServiceUnavailableError(
  serviceKey: string,
  detailMessage?: string,
): ElysiaError {
  return new ElysiaError({
    code: KernelErrorCode.SERVICE_UNAVAILABLE,
    domain: ErrorDomain.KERNEL,
    message:
      detailMessage ??
      `Optional service "${serviceKey}" is unavailable or reloading; control plane remains online`,
    httpStatus: WebuiHttpStatus.SERVICE_UNAVAILABLE,
    retryable: true,
    details: { service: serviceKey },
  })
}

/**
 * Soft-probe an optional data-plane service via `ctx.get(serviceKey, true)` without
 * declaring a hard Cordis `inject` dependency (enforces Architecture Redline 3).
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param serviceKey - Service key to probe (`'db'`, `'filters'`, `'protocol'`, `'agent'`).
 * @returns Active service instance cast to `TService`, or `undefined` when absent.
 */
export function probeOptionalService<TService>(
  ctx: Context,
  serviceKey: string,
): TService | undefined {
  return ctx.get(serviceKey, true) as TService | undefined
}

/**
 * Soft-probe an optional service and throw HTTP 503 `KERNEL_SERVICE_UNAVAILABLE`
 * (`retryable: true`) when the service is offline or reloading.
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param serviceKey - Required optional service key for the current RPC call.
 * @returns Active service instance cast to `TService`.
 * @throws {ElysiaError} With code `KERNEL_SERVICE_UNAVAILABLE` (503) when absent.
 */
export function requireOptionalService<TService>(ctx: Context, serviceKey: string): TService {
  const service = probeOptionalService<TService>(ctx, serviceKey)
  if (service === undefined) {
    throw createServiceUnavailableError(serviceKey)
  }
  return service
}

const MAX_REDACT_DEPTH = 16
const MAX_DEPTH_PLACEHOLDER = '[MaxDepth]'
const CIRCULAR_PLACEHOLDER = '[Circular]'

function redactStringsRecursive(
  value: unknown,
  redactor: SecretRedactor,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (typeof value === 'string') return redactor.redactString(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_REDACT_DEPTH) return MAX_DEPTH_PLACEHOLDER
  if (ancestors.has(value)) return CIRCULAR_PLACEHOLDER

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactStringsRecursive(item, redactor, depth + 1, ancestors))
    }
    const sanitized: Record<string, unknown> = {}
    for (const [key, fieldValue] of Object.entries(value)) {
      sanitized[key] = redactStringsRecursive(fieldValue, redactor, depth + 1, ancestors)
    }
    return sanitized
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Recursively scrub registered plaintext secrets and inline credentials from all
 * string values inside a JSON-serializable payload while preserving structural API keys.
 *
 * @param value - Arbitrary JSON-serializable RPC or WS payload.
 * @param redactor - Active kernel {@link SecretRedactor}.
 * @returns Deep-cloned payload with all embedded secret strings replaced by `***`.
 */
export function redactSecretStringsDeep<TValue>(value: TValue, redactor: SecretRedactor): TValue {
  return redactStringsRecursive(value, redactor, 0, new WeakSet<object>()) as TValue
}

/**
 * Translate any thrown error into an HTTP status and fully secret-redacted
 * {@link WebuiErrorPayload} suitable for HTTP RPC and REST responses.
 *
 * @param error - Unknown thrown error from auth, Zod, kernel, or RPC handlers.
 * @param requestId - Request correlation identifier.
 * @param redactor - Active kernel {@link SecretRedactor} scrubbing all outgoing fields.
 * @returns Mapped HTTP status and redacted error payload.
 */
export function mapErrorToWebuiPayload(
  error: unknown,
  requestId: string,
  redactor: SecretRedactor,
): MappedWebuiError {
  if (error instanceof ElysiaError || error instanceof ConfigDomainError) {
    const redactedDetails =
      error.details !== undefined
        ? (redactSecretStringsDeep(error.details, redactor) as Readonly<Record<string, unknown>>)
        : undefined
    return {
      httpStatus: error.httpStatus,
      payload: {
        code: error.code,
        message: redactor.redactString(error.message),
        retryable: error.retryable,
        requestId,
        ...(redactedDetails !== undefined ? { details: redactedDetails } : {}),
      },
    }
  }

  // Return a generic message on unexpected 500s so internal paths/SQL details never leak to clients.
  return {
    httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
    payload: {
      code: INTERNAL_ERROR_CODE,
      message: INTERNAL_ERROR_MESSAGE,
      retryable: false,
      requestId,
    },
  }
}

/**
 * Validate whether `pluginId` is a safe single-segment identifier for URL namespaces.
 *
 * @param pluginId - Candidate plugin identifier.
 * @returns `true` if `pluginId` contains only safe path segment characters and no traversal.
 */
export function isValidPluginId(pluginId: string): boolean {
  return VALID_PLUGIN_ID_PATTERN.test(pluginId) && pluginId !== '.' && pluginId !== '..'
}

function hasAsciiControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= ASCII_CONTROL_MAX_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

/**
 * Normalize a registered HTTP mount path while rejecting traversal segments,
 * backslashes, query/hash fragments, and ASCII control characters.
 *
 * @param rawPath - Raw URL base path passed by a caller plugin.
 * @param errorCode - Error code thrown when normalization rejects the path.
 * @returns Canonical leading-slash path without trailing slash (except `'/'`).
 */
export function normalizeMountBasePath(
  rawPath: string,
  errorCode: WebuiErrorCode = WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
): string {
  const trimmed = rawPath.trim()
  if (
    trimmed.length === 0 ||
    !trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    hasAsciiControlChar(trimmed)
  ) {
    throw createWebuiError({
      code: errorCode,
      message: `Invalid mount path "${rawPath}"`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
      details: { basePath: rawPath },
    })
  }

  const collapsed = trimmed.replace(MULTI_SLASH_PATTERN, '/')
  const normalized =
    collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed
  const segments = normalized.split('/').slice(1)
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw createWebuiError({
      code: errorCode,
      message: `Mount path "${rawPath}" must not contain dot traversal segments`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
      details: { basePath: rawPath },
    })
  }
  return normalized
}

/**
 * Validate a plugin route path registered via `registerRoute`, enforcing strict
 * confinement to `/api/ext/<pluginId>` (with optional nested sub-paths).
 *
 * @param rawPath - Requested route base path.
 * @returns Normalized base path and extracted `pluginId`.
 * @throws {ElysiaError} `WEBUI_ROUTE_PATH_FORBIDDEN` (403) when outside `/api/ext/<pluginId>`.
 */
export function validateExtRouteBasePath(rawPath: string): ValidatedExtRoutePath {
  const basePath = normalizeMountBasePath(rawPath, WebuiErrorCode.ROUTE_PATH_FORBIDDEN)
  if (!basePath.startsWith(EXT_ROUTE_PREFIX)) {
    throw createWebuiError({
      code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
      message: `Plugin routes must mount under "${EXT_ROUTE_PREFIX}<pluginId>", received "${rawPath}"`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
      details: { basePath: rawPath },
    })
  }

  const rest = basePath.slice(EXT_ROUTE_PREFIX.length)
  const pluginId = rest.split('/')[0] ?? ''
  if (!isValidPluginId(pluginId)) {
    throw createWebuiError({
      code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
      message: `Invalid plugin identifier "${pluginId}" in route path "${rawPath}"`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
      details: { basePath: rawPath, pluginId },
    })
  }
  return { basePath, pluginId }
}

/**
 * Check whether `pathname` equals `prefix` or starts with `${prefix}/`.
 *
 * @param pathname - Normalized URL pathname.
 * @param prefix - Normalized mount prefix.
 * @returns `true` if `pathname` is mounted under `prefix`.
 */
export function isPrefixMatch(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

/**
 * Validate a public sub-app mount path registered via `registerPublicApp`.
 *
 * Enforces the strict fail-closed whitelist: ONLY `/overlay` (and `/overlay/*`)
 * or `/public/<pluginId>` (and `/public/<pluginId>/*`, requiring an explicit matching
 * `pluginId`). Never permits hijacking `/`, `/api/*`, `/apps/*`, `/healthz`, or `/readyz`.
 *
 * @param rawPath - Requested public base path.
 * @param pluginId - Owning plugin ID (mandatory for `/public/<pluginId>` mounts).
 * @returns Normalized validated base path.
 * @throws {ElysiaError} `WEBUI_PUBLIC_PATH_FORBIDDEN` (403) on any whitelist violation.
 */
export function validatePublicAppBasePath(rawPath: string, pluginId?: string): string {
  const basePath = normalizeMountBasePath(rawPath, WebuiErrorCode.PUBLIC_PATH_FORBIDDEN)
  if (
    basePath === '/' ||
    FORBIDDEN_PUBLIC_PREFIXES.some((prefix) => isPrefixMatch(basePath, prefix))
  ) {
    throw createWebuiError({
      code: WebuiErrorCode.PUBLIC_PATH_FORBIDDEN,
      message: `Public app path "${rawPath}" targets a reserved control plane namespace`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
      details: { basePath: rawPath },
    })
  }

  if (isPrefixMatch(basePath, OVERLAY_BASE_PATH)) {
    return basePath
  }

  if (basePath.startsWith(PUBLIC_ROUTE_PREFIX)) {
    const mountedPluginId = basePath.slice(PUBLIC_ROUTE_PREFIX.length).split('/')[0] ?? ''
    if (pluginId !== undefined && isValidPluginId(pluginId) && mountedPluginId === pluginId) {
      return basePath
    }
  }

  throw createWebuiError({
    code: WebuiErrorCode.PUBLIC_PATH_FORBIDDEN,
    message: `Public app path "${rawPath}" must live under "/overlay" or "/public/<pluginId>" with matching options.pluginId`,
    httpStatus: WebuiHttpStatus.FORBIDDEN,
    details: { basePath: rawPath, pluginId },
  })
}

/**
 * Check whether a resolved filesystem path remains strictly inside `rootDir`.
 *
 * @param candidatePath - Resolved absolute path of a requested asset file.
 * @param rootDir - Resolved absolute root directory containing allowed static files.
 * @returns `true` if `candidatePath` is inside or equal to `rootDir`.
 */
export function isPathInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const relative = path.relative(resolvedRoot, resolvedCandidate)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Resolve a URL-encoded relative asset path beneath `rootDir`, rejecting null bytes,
 * malformed percent-encoding, backslashes, and directory traversal escapes.
 *
 * @param rootDir - Base directory on disk.
 * @param rawRelativePath - Untrusted URL subpath relative to the mount root.
 * @returns Safe absolute file path inside `rootDir`, or `null` if invalid or escaping.
 */
export function resolveSafeStaticAssetPath(
  rootDir: string,
  rawRelativePath: string,
): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawRelativePath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null
  }
  const strippedLeading = decoded.replace(/^\/+/, '')
  const candidate = path.resolve(rootDir, strippedLeading)
  return isPathInsideDirectory(candidate, rootDir) ? candidate : null
}
