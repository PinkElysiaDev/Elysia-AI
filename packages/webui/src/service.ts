/**
 * Resident L5 control plane host (`WebuiServiceImpl` / `ctx.webui`).
 *
 * Mounts Hono HTTP routes, strongly typed `/api/rpc/:namespace/:method`, single-port
 * `/api/ws` incremental sync + volatile telemetry, sandboxed `/apps/<pluginId>/*`,
 * credential-stripped `/overlay` & `/public/<pluginId>` public apps, and static SPA
 * fallback on one shared Node HTTP server.
 *
 * Strictly obeys Architecture Redline 3: `static readonly inject = ['config', 'loader'] as const`
 * with zero hard dependency on `ctx.db` or upper-layer business packages.
 */

import { randomUUID } from 'node:crypto'
import { access, readFile, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  type ConfigReconciledEvent,
  type Context,
  createSecretRedactor,
  type Disposable,
  FiberStatus,
  type LogRingBuffer,
  type PluginStatusChangedEvent,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import { createAdaptorServer, type HttpBindings, type ServerType } from '@hono/node-server'
import { Hono, type Context as HonoContext } from 'hono'
import { z } from 'zod'
import {
  type ClientNetworkContext,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_WEBUI_AUTH_RELATIVE_PATH,
  isRoleAuthorized,
  isWildcardBindHost,
  stripAdminCredentialsFromHeaders,
  WebuiAuthManager,
} from './auth.ts'
import {
  RpcAccessLevel,
  type RpcManifest,
  type RpcManifestEntry,
  type RpcMethodSpec,
  type RpcRequestContext,
  type RpcSchemaLike,
} from './contracts/rpc.ts'
import {
  type ControlPlaneBotSummary,
  type ControlPlaneHealthSnapshot,
  type ControlPlaneServiceStatus,
  type McpAppRegistration,
  type PublicAppOptions,
  type PublicAppWsUpgradeContext,
  WebuiErrorCode,
  type WebuiExplorerTableRegistration,
  type WebuiNavPageRegistration,
  type WebuiPrincipal,
  WebuiRole,
  type WebuiSlotRegistration,
} from './contracts/types.ts'
import { AGENT_TURN_DELTA_VOLATILE_TOPIC, type WsBaselinePayload, WsTopic } from './contracts/ws.ts'
import { listPendingApprovalsSoft, registerApprovalsRpcRoutes } from './routes/approvals.ts'
import { registerConfigRpcRoutes } from './routes/config.ts'
import {
  registerDataExplorerRpcRoutes,
  validateExplorerTableRegistration,
} from './routes/data-explorer.ts'
import { registerDiagnosticsRpcRoutes } from './routes/diagnostics.ts'
import {
  buildMcpAppForbiddenResponse,
  guardRawMcpAppsWireUrl,
  McpAppsRegistry,
  registerMcpAppsRpcRoutes,
} from './routes/mcp-apps.ts'
import { servePluginUiAsset } from './routes/plugin-ui-assets.ts'
import { registerPluginsHubRpcRoutes } from './routes/plugins-hub.ts'
import type { BuiltinRpcRegistrationDeps } from './routes/shared.ts'
import {
  createWebuiError,
  isPrefixMatch,
  isValidPluginId,
  mapErrorToWebuiPayload,
  normalizeMountBasePath,
  probeOptionalService,
  redactSecretStringsDeep,
  resolveSafeStaticAssetPath,
  validateExtRouteBasePath,
  validatePublicAppBasePath,
  WebuiHttpStatus,
} from './webui-errors.ts'
import {
  DEFAULT_WS_HEARTBEAT_MS,
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  DEFAULT_WS_MAX_PAYLOAD_BYTES,
  DEFAULT_WS_REPLAY_BUFFER_SIZE,
  DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
  WebuiWsGateway,
  WS_CLOSE_GOING_AWAY,
} from './ws-gateway.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
const WEBUI_LOGGER_SCOPE = 'webui'
const WEBUI_LIFECYCLE_EFFECT_LABEL = 'webui:control-plane'
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const AUTH_BODY_MAX_BYTES = 16 * 1024
const DECIMAL_RADIX = 10
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const RPC_TIMEOUT_ERROR_MESSAGE = 'The operation was aborted due to timeout'
const RPC_TIMEOUT_ERROR_NAME = 'TimeoutError'
const RPC_MANIFEST_API_VERSION = 1 as const
const DEFAULT_NAV_PAGE_ORDER = 100
const SHUTDOWN_NOTICE_FLUSH_WAIT_MS = 30
const DEFAULT_CLIENT_BUILD_HASH = 'dev-local'
const WEBUI_CLIENT_PACKAGE_NAME = '@elysia-ai/webui-client'
const DEFAULT_SPA_ENTRY_HTML = 'index.html'
const DEFAULT_BACKUP_RELATIVE_DIR = 'data/backups/config'
const DEFAULT_BASELINE_LOGS_LIMIT = 200
const DEFAULT_BASELINE_APPROVALS_LIMIT = 50
const DEFAULT_HEALTH_ENTRIES_LIMIT = 500
const MIN_OWNER_PASSWORD_LENGTH = 8
const ROOT_BASE_PATH = '/'
const HEALTHZ_PATH = '/healthz'
const READYZ_PATH = '/readyz'
const SPA_IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const SPA_NO_CACHE_CONTROL = 'no-cache'
const FRAME_ANCESTORS_NONE = "'none'"
const WS_UPGRADE_PATH = '/api/ws'
const CLIENT_MANIFEST_FILENAME = 'client-manifest.json'
const STRICT_QUERY_TRUE_VALUES: ReadonlySet<string> = new Set(['1', 'true'])
const UNSAFE_BASE_PATH_CHARS_PATTERN = /[<>"'\s]/
const HTML_HEAD_OPEN_PATTERN = /<head(?:\s[^>]*)?>/i
const HTML_ROOT_ASSET_ATTR_PATTERN = /\b(href|src)=(["'])\/assets\//g
const PUBLIC_SOCKET_CLOSE_RESPONSE =
  'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
const BAD_UPGRADE_REQUEST_RESPONSE =
  'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'

const OPTIONAL_HEALTH_SERVICE_KEYS = [
  'db',
  'protocol',
  'runtime',
  'filters',
  'permissions',
  'agent',
  'fusion',
] as const

const RESERVED_SPA_PREFIXES: readonly string[] = [
  '/api',
  '/apps',
  '/overlay',
  '/public',
  '/healthz',
  '/readyz',
]

const SPA_DOT_SAFE_PREFIXES: readonly string[] = [
  '/chat',
  '/setup',
  '/plugins',
  '/system',
  '/filters',
  '/permissions',
  '/channels',
  '/memory',
  '/logs',
  '/config',
  '/extensions',
]

const SPA_PLUGIN_DETAIL_PREFIX = '/plugin'

const STATIC_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.png',
  '.jpg',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.wasm',
])

const STATIC_MIME_BY_EXT: Readonly<Record<string, string>> = {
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
  '.txt': 'text/plain; charset=utf-8',
}

const LoginBodySchema = z.union([
  z.object({ username: z.string().min(1), password: z.string().min(1) }).strict(),
  z.object({ token: z.string().min(1) }).strict(),
])

const SetupOwnerBodySchema = z
  .object({
    username: z.string().min(1),
    password: z.string().min(MIN_OWNER_PASSWORD_LENGTH),
  })
  .strict()

type WebuiHonoApp = Hono<{ Bindings: HttpBindings }>
type WebuiHonoContext = HonoContext<{ Bindings: HttpBindings }>
type DynamicExactEventRegistrar = (
  eventName:
    | 'protocol/bot-status'
    | 'agent/event-appended'
    | 'agent/turn-delta'
    | 'agent/approval-requested'
    | 'agent/approval-resolved',
  listener: (payload: unknown) => void,
) => () => void

/** Bound TCP host and numeric port exposed by {@link WebuiServiceImpl}. */
export interface WebuiBoundAddress {
  readonly host: string
  readonly port: number
}

/** Optional WebSocket gateway tuning overrides accepted by {@link WebuiServiceOptions}. */
export interface WebuiWsRuntimeOptions {
  readonly heartbeatMs?: number
  readonly replayBufferSize?: number
  readonly maxBufferedBytes?: number
  readonly volatileMaxBufferedBytes?: number
  readonly maxPayloadBytes?: number
}

/** Optional metadata and abort signal forwarded to {@link WebuiService.notifyShutdown}. */
export interface WebuiShutdownNoticeOptions {
  readonly exitCode?: number
  readonly flushWaitMs?: number
  readonly signal?: AbortSignal
}

/** Optional TLS certificate paths accepted by {@link WebuiServiceOptions}. */
export interface WebuiTlsRuntimeOptions {
  /** Path to PEM-encoded TLS server certificate (or fullchain). */
  readonly certPath: string
  /** Path to PEM-encoded TLS private key. */
  readonly keyPath: string
  /** Optional path to PEM-encoded CA certificate bundle. */
  readonly caPath?: string
}

/** Configuration options accepted when mounting {@link WebuiServiceImpl}. */
export interface WebuiServiceOptions {
  /** Workspace/deployment root directory (defaults to `process.cwd()`). */
  readonly rootDir?: string
  /** Override path to standalone `data/webui-auth.json`. */
  readonly authFilePath?: string
  /** Override directory containing local rolling config backups. */
  readonly backupDir?: string
  /** Optional static build directory for `@elysia-ai/webui-client/dist`. */
  readonly clientDistDir?: string
  /** Optional deterministic client build hash overriding `client-manifest.json`. */
  readonly clientBuildHash?: string
  /** Optional kernel circular log buffer for zero-DB diagnostics and WS `log.tail`. */
  readonly logBuffer?: LogRingBuffer
  /** Optional shared kernel {@link SecretRedactor}. */
  readonly redactor?: SecretRedactor
  /** Optional bind host overriding `ctx.config.webui.host`. */
  readonly host?: string
  /** Optional bind port overriding `ctx.config.webui.port` (`0` binds an ephemeral port). */
  readonly port?: number
  /** Optional mount prefix overriding `ctx.config.webui.basePath` (defaults to `'/'`). */
  readonly basePath?: string
  /** Trusted reverse-proxy IPs or CIDR ranges overriding `ctx.config.webui.trustedProxies`. */
  readonly trustedProxies?: readonly string[]
  /** Extra allowed cross-origin `Origin` values overriding `ctx.config.webui.allowedOrigins`. */
  readonly allowedOrigins?: readonly string[]
  /** Whether read-only `observer` role is enabled overriding `ctx.config.webui.auth.allowObserver`. */
  readonly isObserverAllowed?: boolean
  /** Session cookie TTL in milliseconds overriding `ctx.config.webui.auth.sessionTtlMs`. */
  readonly sessionTtlMs?: number
  /** Maximum JSON RPC / body size in bytes overriding `ctx.config.webui.maxUploadBytes`. */
  readonly maxUploadBytes?: number
  /** Default HTTP RPC execution timeout in milliseconds (defaults to 30 seconds). */
  readonly rpcTimeoutMs?: number
  /** Optional WebSocket replay buffer and backpressure limits overriding `ctx.config.webui.ws`. */
  readonly ws?: WebuiWsRuntimeOptions
  /** Optional TLS certificate paths overriding `ctx.config.webui.tls` to serve direct HTTPS. */
  readonly tls?: WebuiTlsRuntimeOptions
  /** Optional host callback invoked when an owner requests an L2 controlled process restart. */
  readonly onRequestL2Restart?: (reason: string) => Promise<void> | void
  /** Override whether to bind a TCP HTTP listener (defaults to `config.webui.enabled`). */
  readonly shouldStartServer?: boolean
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/** Authoritative control plane service contract registered on `ctx.webui`. */
export interface WebuiService {
  /** Register an admin-protected Hono sub-app under `/api/ext/<pluginId>` bound to `ctx.effect`. */
  registerRoute(basePath: string, subApp: Hono): Disposable
  /**
   * Register a credential-stripped public sub-app strictly under `/overlay` or
   * `/public/<pluginId>` (forbidden: `/`, `/api/*`, `/apps/*`, `/healthz`, `/readyz`).
   */
  registerPublicApp(basePath: string, subApp: Hono, options?: PublicAppOptions): Disposable
  /** Register a strongly typed HTTP RPC method bound to the caller's `ctx.effect`. */
  registerRpc<TInput, TOutput>(spec: RpcMethodSpec<TInput, TOutput>): Disposable
  /** Register a deterministic UI slot descriptor bound to the caller's `ctx.effect`. */
  registerSlot(slot: WebuiSlotRegistration): Disposable
  /** Register a dynamic sidebar navigation page bound to the caller's `ctx.effect`. */
  registerNavPage(page: WebuiNavPageRegistration): Disposable
  /** Register sandboxed MCP App static assets mounted under `/apps/<pluginId>/*`. */
  registerMcpApp(app: McpAppRegistration): Disposable
  /** Broadcast an ordered control plane event (assigns monotonic `seq` + replay ring). */
  broadcast(topic: WsTopic, payload: unknown): number
  /** Broadcast a high-frequency volatile frame (zero `seq`, explicit subscribers, Drop-Oldest). */
  broadcastVolatile(topic: string, payload: unknown): void
  /**
   * Broadcast a high-priority `system.notice` warning to all connected WebSocket clients
   * before shutdown or L2 restart and wait briefly for frames to flush over TCP.
   */
  notifyShutdown(
    kind: 'shutting_down' | 'restarting',
    reason: string,
    options?: WebuiShutdownNoticeOptions,
  ): Promise<void>
  /**
   * Request an L2 controlled process restart from the hosting runtime (for example CLI Worker).
   *
   * @param reason - Operator or system reason describing why L2 restart was requested.
   * @returns `true` if a host restart callback handled the request, or `false` when unavailable.
   */
  requestL2Restart(reason: string): Promise<boolean>
  /** Register a plugin-owned read-only table into the WebUI Data Explorer whitelist. */
  registerExplorerTable(spec: WebuiExplorerTableRegistration): Disposable
  /** Generate a role-scoped capability and extension manifest snapshot. */
  getManifest(role: WebuiRole): RpcManifest
  /** Compute a live control plane health snapshot reusable by `/readyz` and diagnostics. */
  getHealthSnapshot(): ControlPlaneHealthSnapshot
}

interface RegisteredExtRoute {
  readonly basePath: string
  readonly pluginId: string
  readonly subApp: Hono
}

interface RegisteredPublicApp {
  readonly basePath: string
  readonly pluginId: string
  readonly subApp: Hono
  readonly onUpgrade?: (upgradeCtx: PublicAppWsUpgradeContext) => void | Promise<void>
  readonly frameAncestors?: readonly string[]
  readonly activeSockets: Set<Duplex>
}

interface RegisteredRpcMethod {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access: RpcAccessLevel
  readonly requiresServices: readonly string[]
  readonly input: RpcSchemaLike<unknown>
  readonly output: RpcSchemaLike<unknown>
  readonly handler: (input: unknown, rpcCtx: RpcRequestContext) => Promise<unknown> | unknown
}

interface OptionalProtocolLike {
  listBots(): readonly {
    readonly platform: string
    readonly botId: string
    readonly status: string
    readonly user?: { readonly name?: string }
  }[]
}

function forwardConfigReconciledEvent(
  event: ConfigReconciledEvent,
  broadcast: (topic: WsTopic, payload: unknown) => number,
  onConfigReconciled?: (event: ConfigReconciledEvent) => void,
): void {
  onConfigReconciled?.(event)
  broadcast(WsTopic.CONFIG_PATCH, {
    rev: event.rev,
    status: event.status,
    level: event.level,
    restartRequired: event.restartRequired,
    redactedPatch: event.redactedPatch,
    changedPointers: event.changedPointers,
    affectedEntryIds: event.affectedEntryIds,
    issues: event.issues,
    timestamp: event.timestamp,
  })
}

function forwardPluginStatusEvent(
  event: PluginStatusChangedEvent,
  broadcast: (topic: WsTopic, payload: unknown) => number,
): void {
  for (const change of event.changes) {
    broadcast(WsTopic.PLUGIN_DELTA, {
      entryId: change.entryId,
      plugin: change.plugin,
      group: change.group,
      previousStatus: change.previousStatus,
      currentStatus: change.currentStatus,
      epoch: change.epoch,
      missingServices: change.missingServices,
      errorMessage: change.errorMessage,
      updatedAt: event.timestamp,
    })
  }
}

function countEntryFiberStatuses(entries: readonly { readonly status: FiberStatus }[]): {
  readonly active: number
  readonly pending: number
  readonly failed: number
} {
  let active = 0
  let pending = 0
  let failed = 0
  for (const entry of entries) {
    switch (entry.status) {
      case FiberStatus.ACTIVE:
        active += 1
        break
      case FiberStatus.PENDING:
      case FiberStatus.LOADING:
        pending += 1
        break
      case FiberStatus.FAILED:
        failed += 1
        break
      default:
        break
    }
  }
  return { active, pending, failed }
}

/**
 * Subscribe strictly to the 7 authoritative exact Cordis event names (zero wildcards)
 * and forward each transition into the control plane WebSocket gateway.
 *
 * Ephemeral `agent/turn-delta` chunks are forwarded strictly over `broadcastVolatile`
 * (`agent.turnDelta`) so token-level streaming never consumes `seq` or pollutes the replay ring.
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param broadcast - Ordered broadcast callback returning the assigned `seq`.
 * @param onConfigReconciled - Optional side-effect callback triggered after `config/reconciled`.
 * @param broadcastVolatile - Optional volatile frame broadcaster for ephemeral streaming deltas.
 * @returns Single {@link Disposable} detaching all listeners.
 */
export function bindAuthoritativeControlPlaneEvents(
  ctx: Context,
  broadcast: (topic: WsTopic, payload: unknown) => number,
  onConfigReconciled?: (event: ConfigReconciledEvent) => void,
  broadcastVolatile?: (topic: string, payload: unknown) => void,
): Disposable {
  const registerCrossLayer = ctx.on.bind(ctx) as unknown as DynamicExactEventRegistrar
  const unsubscribers: Array<() => void> = [
    ctx.on('config/reconciled', (event: ConfigReconciledEvent) => {
      forwardConfigReconciledEvent(event, broadcast, onConfigReconciled)
    }),
    ctx.on('plugin/status-changed', (event: PluginStatusChangedEvent) => {
      forwardPluginStatusEvent(event, broadcast)
    }),
    registerCrossLayer('protocol/bot-status', (event) => {
      broadcast(WsTopic.BOT_STATUS, event)
    }),
    registerCrossLayer('agent/event-appended', (record) => {
      broadcast(WsTopic.AGENT_STREAM, record)
    }),
    registerCrossLayer('agent/approval-requested', (event) => {
      broadcast(WsTopic.APPROVAL_UPDATE, { kind: 'requested', event })
    }),
    registerCrossLayer('agent/approval-resolved', (event) => {
      broadcast(WsTopic.APPROVAL_UPDATE, { kind: 'resolved', event })
    }),
  ]
  if (broadcastVolatile !== undefined) {
    unsubscribers.push(
      registerCrossLayer('agent/turn-delta', (deltaEvent) => {
        broadcastVolatile(AGENT_TURN_DELTA_VOLATILE_TOPIC, deltaEvent)
      }),
    )
  }
  return () => {
    for (const unsubscribe of unsubscribers) {
      unsubscribe()
    }
  }
}

function findLongestPrefixMatch<TEntry extends { readonly basePath: string }>(
  pathname: string,
  entries: Iterable<TEntry>,
): TEntry | null {
  let bestMatch: TEntry | null = null
  for (const entry of entries) {
    if (!isPrefixMatch(pathname, entry.basePath)) continue
    if (bestMatch === null || entry.basePath.length > bestMatch.basePath.length) {
      bestMatch = entry
    }
  }
  return bestMatch
}

function buildRewrittenSubRequest(
  rawRequest: Request,
  basePath: string,
  overrideHeaders?: Headers,
): Request {
  const parsedUrl = new URL(rawRequest.url)
  const remainder = parsedUrl.pathname.slice(basePath.length)
  parsedUrl.pathname =
    remainder.length === 0 ? '/' : remainder.startsWith('/') ? remainder : `/${remainder}`
  const method = rawRequest.method.toUpperCase()
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const headers = overrideHeaders ?? new Headers(rawRequest.headers)
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    signal: rawRequest.signal,
  }
  if (hasBody && rawRequest.body !== null) {
    init.body = rawRequest.body
    init.duplex = 'half'
  }
  return new Request(parsedUrl.toString(), init)
}

function resolveMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return STATIC_MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

function shouldServeSpaIndexHtml(pathname: string): boolean {
  const ext = path.extname(pathname).toLowerCase()
  if (ext.length === 0 || isPrefixMatch(pathname, SPA_PLUGIN_DETAIL_PREFIX)) return true
  if (STATIC_ASSET_EXTENSIONS.has(ext)) return false
  return SPA_DOT_SAFE_PREFIXES.some((prefix) => isPrefixMatch(pathname, prefix))
}

async function readStaticFileIfRegular(filePath: string): Promise<Buffer | null> {
  try {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile()) return null
    return await readFile(filePath)
  } catch {
    return null
  }
}

/** Resolution origin reported by {@link resolveDefaultClientDistDirWithSource}. */
export type ClientDistResolutionSource =
  | 'explicit'
  | 'package-esm'
  | 'host-require'
  | 'workspace-fallback'
  | 'none'

/**
 * Resolve the browser SPA `dist/` directory together with its resolution source (`R4-N6`).
 *
 * Probing order:
 * 1. Explicit `explicitDir` override.
 * 2. Native ESM package lookup (`import.meta.resolve('@elysia-ai/webui-client')`).
 * 3. Host workspace `createRequire(process.cwd()/package.json)` lookup.
 * 4. Monorepo sibling fallback (`../../webui-client/dist`).
 */
export async function resolveDefaultClientDistDirWithSource(
  explicitDir?: string,
  hostCwd = process.cwd(),
): Promise<{ readonly dir: string | null; readonly source: ClientDistResolutionSource }> {
  if (explicitDir !== undefined) {
    try {
      await access(explicitDir)
      return { dir: path.resolve(explicitDir), source: 'explicit' }
    } catch {
      return { dir: null, source: 'none' }
    }
  }

  const candidates: Array<{
    readonly dir: string
    readonly source: Exclude<ClientDistResolutionSource, 'explicit' | 'none'>
  }> = []

  try {
    const resolvedEntryUrl = import.meta.resolve(WEBUI_CLIENT_PACKAGE_NAME)
    candidates.push({
      dir: path.dirname(fileURLToPath(resolvedEntryUrl)),
      source: 'package-esm',
    })
  } catch {
    // Package not directly resolvable from @elysia-ai/webui; try host workspace next.
  }

  try {
    const hostRequire = createRequire(path.join(hostCwd, 'package.json'))
    const resolvedHostEntry = hostRequire.resolve(WEBUI_CLIENT_PACKAGE_NAME)
    candidates.push({ dir: path.dirname(resolvedHostEntry), source: 'host-require' })
  } catch {
    // Host workspace does not declare @elysia-ai/webui-client; fall back to monorepo sibling.
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  candidates.push(
    { dir: path.resolve(moduleDir, '../../webui-client/dist'), source: 'workspace-fallback' },
    { dir: path.resolve(moduleDir, '../../../webui-client/dist'), source: 'workspace-fallback' },
  )

  for (const candidate of candidates) {
    try {
      await access(path.join(candidate.dir, DEFAULT_SPA_ENTRY_HTML))
      return candidate
    } catch {
      // Candidate directory is absent; continue probing.
    }
  }
  return { dir: null, source: 'none' }
}

async function readClientBuildHashFromDist(distDir: string | null): Promise<string> {
  if (distDir === null) return DEFAULT_CLIENT_BUILD_HASH
  try {
    const manifestPath = path.join(distDir, CLIENT_MANIFEST_FILENAME)
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      readonly clientBuildHash?: unknown
    }
    if (typeof parsed.clientBuildHash === 'string' && parsed.clientBuildHash.length > 0) {
      return parsed.clientBuildHash
    }
  } catch {
    // Manifest missing or unreadable; fall back to default local build hash.
  }
  return DEFAULT_CLIENT_BUILD_HASH
}

function sanitizeUpgradeHeadersRecord(
  rawHeaders: IncomingMessage['headers'],
): Readonly<Record<string, string | readonly string[] | undefined>> {
  const sanitizedFetchHeaders = stripAdminCredentialsFromHeaders(rawHeaders)
  const record: Record<string, string> = {}
  for (const [key, value] of sanitizedFetchHeaders.entries()) {
    record[key] = value
  }
  return Object.freeze(record)
}

function normalizeConfiguredBasePath(rawBasePath: string): string {
  const trimmed = rawBasePath.trim()
  if (trimmed.length === 0 || trimmed === ROOT_BASE_PATH) return ROOT_BASE_PATH
  if (UNSAFE_BASE_PATH_CHARS_PATTERN.test(trimmed)) {
    throw createWebuiError({
      code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
      message: `Invalid webui.basePath "${rawBasePath}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return normalizeMountBasePath(trimmed, WebuiErrorCode.ROUTE_PATH_FORBIDDEN)
}

function stripWireBasePath(rawUrl: string | undefined, basePath: string): string | undefined {
  if (rawUrl === undefined || basePath === ROOT_BASE_PATH) return rawUrl
  if (rawUrl === basePath) return ROOT_BASE_PATH
  if (rawUrl.startsWith(`${basePath}/`)) return rawUrl.slice(basePath.length)
  if (rawUrl.startsWith(`${basePath}?`)) return `${ROOT_BASE_PATH}${rawUrl.slice(basePath.length)}`
  return rawUrl
}

function injectBasePathIntoHtml(rawHtmlBytes: Buffer, basePath: string): Uint8Array {
  if (basePath === ROOT_BASE_PATH) return new Uint8Array(rawHtmlBytes)
  const safeJsonBasePath = JSON.stringify(basePath).replaceAll('<', '\\u003c')
  const injection = `<base href="${basePath}/"><script>window.__ELYSIA_BASE_PATH__=${safeJsonBasePath}</script>`
  const rewrittenAssets = rawHtmlBytes
    .toString('utf8')
    .replace(HTML_ROOT_ASSET_ATTR_PATTERN, `$1=$2${basePath}/assets/`)
  const injectedHtml = HTML_HEAD_OPEN_PATTERN.test(rewrittenAssets)
    ? rewrittenAssets.replace(HTML_HEAD_OPEN_PATTERN, (match) => `${match}${injection}`)
    : `${injection}${rewrittenAssets}`
  return new Uint8Array(Buffer.from(injectedHtml, 'utf8'))
}

function countDegradedModules(snapshot: ControlPlaneHealthSnapshot): number {
  let unavailableServices = 0
  for (const state of Object.values(snapshot.services)) {
    if (state !== 'active') {
      unavailableServices += 1
    }
  }
  return unavailableServices + snapshot.fibers.failed
}

function createPayloadTooLargeError(maxBytes: number) {
  return createWebuiError({
    code: WebuiErrorCode.PAYLOAD_TOO_LARGE,
    message: `Request body exceeds maximum size of ${String(maxBytes)} bytes`,
    httpStatus: WebuiHttpStatus.PAYLOAD_TOO_LARGE,
  })
}

function createUnrefTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const timeoutController = new AbortController()
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort(new DOMException(RPC_TIMEOUT_ERROR_MESSAGE, RPC_TIMEOUT_ERROR_NAME))
  }, timeoutMs)
  timeoutHandle.unref?.()
  return {
    signal: AbortSignal.any([parentSignal, timeoutController.signal]),
    dispose: () => {
      clearTimeout(timeoutHandle)
    },
  }
}

function waitForFlushWindow(waitMs: number, signal?: AbortSignal): Promise<void> {
  if (waitMs <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, waitMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Resident L5 control plane service (`ctx.webui`) providing Hono HTTP RPC, single-port
 * WebSocket incremental sync, standalone local auth, and isolated extension hosting.
 *
 * Strictly zero hard dependency on `ctx.db` (Redline 3).
 */
export class WebuiServiceImpl extends Service implements WebuiService {
  /** Authoritative Cordis service key mounted on `ctx.webui`. */
  static readonly provide = WEBUI_SERVICE_KEY
  /** Minimal L0-only dependencies so WebUI boots in P2 ahead of database and business layers. */
  static readonly inject = ['config', 'loader'] as const

  // TS `private` fields remain Proxy-safe across Cordis caller-tracking wrappers.
  private readonly serviceCtx: Context
  private readonly options: WebuiServiceOptions
  private readonly now: () => number
  private readonly startedAtMs: number
  private readonly epochId: string
  private readonly redactor: SecretRedactor
  private readonly authManager: WebuiAuthManager
  private readonly wsGatewayInstance: WebuiWsGateway
  private readonly app: WebuiHonoApp
  private readonly routesApp: WebuiHonoApp
  private readonly rpcMethods = new Map<string, RegisteredRpcMethod>()
  private readonly extRoutes = new Map<string, RegisteredExtRoute>()
  private readonly publicApps = new Map<string, RegisteredPublicApp>()
  private readonly slots = new Map<string, WebuiSlotRegistration>()
  private readonly navPages = new Map<string, WebuiNavPageRegistration>()
  private readonly extraExplorerTables = new Map<string, WebuiExplorerTableRegistration>()
  private readonly mcpAppsRegistry: McpAppsRegistry

  private httpServer: ServerType | null = null
  private resolvedBoundAddress: WebuiBoundAddress | null = null
  private resolvedClientDistDir: string | null = null
  private currentClientBuildHash: string
  private isTlsActive = false
  private isDisposing = false
  private hasNotifiedShutdown = false

  /**
   * Construct a {@link WebuiServiceImpl} bound to a Cordis context providing `config` and `loader`.
   *
   * @param ctx - Active Cordis {@link Context} with `config` and `loader` injected.
   * @param options - Optional bind address, auth file, log buffer, and WS backpressure settings.
   */
  constructor(ctx: Context, options?: WebuiServiceOptions) {
    super(ctx, WebuiServiceImpl.provide)
    this.serviceCtx = ctx
    this.options = options ?? {}
    this.now = options?.now ?? Date.now
    this.startedAtMs = this.now()
    this.epochId = randomUUID()
    this.currentClientBuildHash = options?.clientBuildHash ?? DEFAULT_CLIENT_BUILD_HASH
    this.redactor = options?.redactor ?? createSecretRedactor()
    this.authManager = this.createAuthManager(ctx, this.options)
    this.wsGatewayInstance = this.createWsGateway(ctx, this.options)
    this.mcpAppsRegistry = new McpAppsRegistry({ now: this.now })
    this.app = new Hono<{ Bindings: HttpBindings }>()
    this.routesApp = new Hono<{ Bindings: HttpBindings }>()
    this.installAllHttpRoutes()
  }

  private getNormalizedBasePath(): string {
    const configured =
      this.options.basePath ??
      this.serviceCtx.config.getSnapshot().data.webui.basePath ??
      ROOT_BASE_PATH
    return normalizeConfiguredBasePath(configured)
  }

  private stripConfiguredBasePath(rawPathname: string): string | null {
    const basePath = this.getNormalizedBasePath()
    if (basePath === ROOT_BASE_PATH) return rawPathname
    if (!isPrefixMatch(rawPathname, basePath)) return null
    const remainder = rawPathname.slice(basePath.length)
    return remainder.length === 0 ? ROOT_BASE_PATH : remainder
  }

  private getMaxUploadBytes(): number {
    return (
      this.options.maxUploadBytes ??
      this.serviceCtx.config.getSnapshot().data.webui.maxUploadBytes ??
      DEFAULT_MAX_UPLOAD_BYTES
    )
  }

  private createAuthManager(ctx: Context, options: WebuiServiceOptions): WebuiAuthManager {
    const rootDir = path.resolve(options.rootDir ?? process.cwd())
    const webuiConfig = ctx.config.getSnapshot().data.webui
    return new WebuiAuthManager({
      authFilePath: options.authFilePath ?? path.join(rootDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH),
      getAuthMode: () => this.serviceCtx.config.getSnapshot().data.webui.auth.mode,
      getStaticAdminToken: () => this.serviceCtx.config.getSnapshot().data.webui.auth.adminToken,
      getIsObserverAllowed: () =>
        options.isObserverAllowed ??
        this.serviceCtx.config.getSnapshot().data.webui.auth.allowObserver ??
        true,
      getSessionTtlMs: () =>
        options.sessionTtlMs ??
        this.serviceCtx.config.getSnapshot().data.webui.auth.sessionTtlMs ??
        DEFAULT_SESSION_TTL_MS,
      bindHost: options.host ?? webuiConfig.host,
      getTrustedProxies: () =>
        options.trustedProxies ??
        this.serviceCtx.config.getSnapshot().data.webui.trustedProxies ??
        [],
      getAllowedOrigins: () =>
        options.allowedOrigins ??
        this.serviceCtx.config.getSnapshot().data.webui.allowedOrigins ??
        [],
      getCookiePath: () => this.getNormalizedBasePath(),
      redactor: this.redactor,
      onPermissionWarning: (message) => {
        this.serviceCtx.logger(WEBUI_LOGGER_SCOPE).warn(message)
      },
      now: this.now,
    })
  }

  private createWsGateway(ctx: Context, options: WebuiServiceOptions): WebuiWsGateway {
    const webuiConfig = ctx.config.getSnapshot().data.webui
    return new WebuiWsGateway({
      serverEpoch: this.epochId,
      getClientBuildHash: () => this.currentClientBuildHash,
      authManager: this.authManager,
      redactor: this.redactor,
      getBaseline: () => this.buildWsBaseline(),
      replayBufferSize:
        options.ws?.replayBufferSize ??
        webuiConfig.ws?.replayBufferSize ??
        DEFAULT_WS_REPLAY_BUFFER_SIZE,
      heartbeatMs:
        options.ws?.heartbeatMs ?? webuiConfig.ws?.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS,
      getHeartbeatMs: () =>
        this.options.ws?.heartbeatMs ??
        this.serviceCtx.config.getSnapshot().data.webui.ws?.heartbeatMs ??
        DEFAULT_WS_HEARTBEAT_MS,
      maxBufferedBytes:
        options.ws?.maxBufferedBytes ??
        webuiConfig.ws?.maxBufferedBytes ??
        DEFAULT_WS_MAX_BUFFERED_BYTES,
      getMaxBufferedBytes: () =>
        this.options.ws?.maxBufferedBytes ??
        this.serviceCtx.config.getSnapshot().data.webui.ws?.maxBufferedBytes ??
        DEFAULT_WS_MAX_BUFFERED_BYTES,
      volatileMaxBufferedBytes:
        options.ws?.volatileMaxBufferedBytes ??
        webuiConfig.ws?.volatileMaxBufferedBytes ??
        DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
      getVolatileMaxBufferedBytes: () =>
        this.options.ws?.volatileMaxBufferedBytes ??
        this.serviceCtx.config.getSnapshot().data.webui.ws?.volatileMaxBufferedBytes ??
        DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
      maxPayloadBytes: options.ws?.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
      isDirectTls: this.getEffectiveTlsConfig() !== undefined,
      now: this.now,
    })
  }

  private getEffectiveTlsConfig(): WebuiTlsRuntimeOptions | undefined {
    return this.options.tls ?? this.serviceCtx.config.getSnapshot().data.webui.tls
  }

  /** Active bound TCP host and port, or `null` when server listening is disabled/stopped. */
  get boundAddress(): WebuiBoundAddress | null {
    return this.resolvedBoundAddress
  }

  /** Base HTTP/HTTPS URL of the bound control plane listener, or `null` when not listening. */
  get baseUrl(): string | null {
    if (this.resolvedBoundAddress === null) return null
    const host = this.resolvedBoundAddress.host.includes(':')
      ? `[${this.resolvedBoundAddress.host}]`
      : this.resolvedBoundAddress.host
    const basePath = this.getNormalizedBasePath()
    const suffix = basePath === ROOT_BASE_PATH ? '' : basePath
    const scheme = this.isTlsActive ? 'https' : 'http'
    return `${scheme}://${host}:${String(this.resolvedBoundAddress.port)}${suffix}`
  }

  /** Unique server boot epoch identifier included in WS handshakes and manifests. */
  get serverEpoch(): string {
    return this.epochId
  }

  /** Standalone database-free {@link WebuiAuthManager} powering cookies, tokens, and RBAC. */
  get auth(): WebuiAuthManager {
    return this.authManager
  }

  /** Single-port `/api/ws` {@link WebuiWsGateway} instance. */
  get wsGateway(): WebuiWsGateway {
    return this.wsGatewayInstance
  }

  /** Isolated MCP Apps asset host and scoped one-time bridge token registry. */
  get mcpApps(): McpAppsRegistry {
    return this.mcpAppsRegistry
  }

  /** Underlying Hono application (useful for direct in-process `fetch` testing). */
  get honoApp(): WebuiHonoApp {
    return this.app
  }

  /**
   * Initialize standalone local auth, resolve client static assets, register built-in RPCs,
   * bind the 6 exact authoritative events + log buffer stream, start the single-port
   * HTTP + WS server, and attach deterministic LIFO teardown to `serviceCtx.effect`.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      this.syncConfigSecretsToRedactor()
      await this.authManager.loadOrInitialize()
      const resolvedClientDist = await resolveDefaultClientDistDirWithSource(
        this.options.clientDistDir,
      )
      this.resolvedClientDistDir = resolvedClientDist.dir
      this.serviceCtx.logger(WEBUI_LOGGER_SCOPE).info(
        {
          clientDistSource: resolvedClientDist.source,
          clientDistDir: resolvedClientDist.dir,
        },
        'resolved WebUI client static assets',
      )
      if (this.options.clientBuildHash === undefined) {
        this.currentClientBuildHash = await readClientBuildHashFromDist(this.resolvedClientDistDir)
      }

      const builtinDisposables = this.registerBuiltinRpcRoutes()
      const unbindEvents = bindAuthoritativeControlPlaneEvents(
        this.serviceCtx,
        (topic, payload) => this.broadcast(topic, payload),
        () => {
          this.syncConfigSecretsToRedactor()
          this.wsGatewayInstance.refreshHeartbeatInterval()
        },
        (topic, payload) => this.broadcastVolatile(topic, payload),
      )
      const unsubscribeLogs = this.options.logBuffer?.subscribe((entry) => {
        this.broadcast(WsTopic.LOG_TAIL, entry)
      })

      const webuiConfig = this.serviceCtx.config.getSnapshot().data.webui
      const shouldStart = this.options.shouldStartServer ?? webuiConfig.enabled
      if (shouldStart) {
        const bindHost = this.options.host ?? webuiConfig.host
        const bindPort = this.options.port ?? webuiConfig.port
        await this.startHttpServer(bindHost, bindPort)
      }

      return async () => {
        this.isDisposing = true
        unsubscribeLogs?.()
        unbindEvents()
        for (const disposeRpc of builtinDisposables) {
          disposeRpc()
        }
        if (!this.hasNotifiedShutdown) {
          await this.notifyShutdown('shutting_down', 'webui_dispose')
        }
        await this.stopHttpServer()
        this.mcpAppsRegistry.disposeAll()
        this.authManager.dispose()
      }
    }, WEBUI_LIFECYCLE_EFFECT_LABEL)
  }

  /** @inheritdoc */
  registerRoute(basePath: string, subApp: Hono): Disposable {
    const validated = validateExtRouteBasePath(basePath)
    if (this.extRoutes.has(validated.basePath)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Extension route "${validated.basePath}" is already registered`,
        httpStatus: WebuiHttpStatus.CONFLICT,
        details: { basePath: validated.basePath },
      })
    }

    const entry: RegisteredExtRoute = {
      basePath: validated.basePath,
      pluginId: validated.pluginId,
      subApp,
    }
    return this.attachCallerEffect(`webui.registerRoute(${validated.basePath})`, () => {
      this.extRoutes.set(validated.basePath, entry)
      return () => {
        if (this.extRoutes.get(validated.basePath) === entry) {
          this.extRoutes.delete(validated.basePath)
        }
      }
    })
  }

  /** @inheritdoc */
  registerPublicApp(basePath: string, subApp: Hono, options?: PublicAppOptions): Disposable {
    const validatedPath = validatePublicAppBasePath(basePath, options?.pluginId)
    if (this.publicApps.has(validatedPath)) {
      throw createWebuiError({
        code: WebuiErrorCode.PUBLIC_PATH_FORBIDDEN,
        message: `Public app path "${validatedPath}" is already registered`,
        httpStatus: WebuiHttpStatus.CONFLICT,
        details: { basePath: validatedPath },
      })
    }

    const entry: RegisteredPublicApp = {
      basePath: validatedPath,
      pluginId: options?.pluginId ?? 'overlay',
      subApp,
      onUpgrade: options?.onUpgrade,
      frameAncestors: options?.frameAncestors,
      activeSockets: new Set<Duplex>(),
    }

    return this.attachCallerEffect(`webui.registerPublicApp(${validatedPath})`, () => {
      this.publicApps.set(validatedPath, entry)
      return () => {
        if (this.publicApps.get(validatedPath) === entry) {
          this.publicApps.delete(validatedPath)
        }
        for (const activeSocket of [...entry.activeSockets]) {
          activeSocket.destroy()
        }
        entry.activeSockets.clear()
      }
    })
  }

  /** @inheritdoc */
  registerRpc<TInput, TOutput>(spec: RpcMethodSpec<TInput, TOutput>): Disposable {
    const routeKey = `${spec.namespace}/${spec.method}`
    if (this.rpcMethods.has(routeKey)) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `RPC method "${routeKey}" is already registered`,
        httpStatus: WebuiHttpStatus.CONFLICT,
        details: { routeKey },
      })
    }

    const registered: RegisteredRpcMethod = {
      namespace: spec.namespace,
      method: spec.method,
      summary: spec.summary,
      access: spec.access ?? RpcAccessLevel.OWNER,
      requiresServices: spec.requiresServices ?? [],
      input: spec.input as RpcSchemaLike<unknown>,
      output: spec.output as RpcSchemaLike<unknown>,
      handler: spec.handler as (
        input: unknown,
        rpcCtx: RpcRequestContext,
      ) => Promise<unknown> | unknown,
    }

    return this.attachCallerEffect(`webui.registerRpc(${routeKey})`, () => {
      this.rpcMethods.set(routeKey, registered)
      return () => {
        if (this.rpcMethods.get(routeKey) === registered) {
          this.rpcMethods.delete(routeKey)
        }
      }
    })
  }

  /** @inheritdoc */
  registerSlot(slot: WebuiSlotRegistration): Disposable {
    if (!isValidPluginId(slot.pluginId)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Invalid pluginId "${slot.pluginId}" for slot registration`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    const deterministicId = `${slot.pluginId}:${slot.slotId}:${slot.assetHash}`
    return this.attachCallerEffect(`webui.registerSlot(${deterministicId})`, () => {
      this.slots.set(deterministicId, Object.freeze({ ...slot }))
      return () => {
        this.slots.delete(deterministicId)
      }
    })
  }

  /** @inheritdoc */
  registerNavPage(page: WebuiNavPageRegistration): Disposable {
    const pageKey = `${page.pluginId}:${page.id}`
    const frozenPage = Object.freeze({ ...page })
    return this.attachCallerEffect(`webui.registerNavPage(${pageKey})`, () => {
      this.navPages.set(pageKey, frozenPage)
      return () => {
        if (this.navPages.get(pageKey) === frozenPage) {
          this.navPages.delete(pageKey)
        }
      }
    })
  }

  /** @inheritdoc */
  registerMcpApp(app: McpAppRegistration): Disposable {
    const registered = this.mcpAppsRegistry.register(app)
    try {
      return this.attachCallerEffect(
        `webui.registerMcpApp(${registered.appKey})`,
        () => registered.unregister,
      )
    } catch (error: unknown) {
      registered.unregister()
      throw error
    }
  }

  /** @inheritdoc */
  broadcast(topic: WsTopic, payload: unknown): number {
    return this.wsGatewayInstance.broadcast(topic, payload)
  }

  /** @inheritdoc */
  broadcastVolatile(topic: string, payload: unknown): void {
    this.wsGatewayInstance.broadcastVolatile(topic, payload)
  }

  /** @inheritdoc */
  async notifyShutdown(
    kind: 'shutting_down' | 'restarting',
    reason: string,
    options?: WebuiShutdownNoticeOptions,
  ): Promise<void> {
    if (this.hasNotifiedShutdown) return
    this.hasNotifiedShutdown = true
    const payload: Record<string, unknown> = {
      kind,
      reason,
      timestamp: this.now(),
      ...(options?.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
    }
    this.broadcast(WsTopic.SYSTEM_NOTICE, payload)
    const flushWaitMs = options?.flushWaitMs ?? SHUTDOWN_NOTICE_FLUSH_WAIT_MS
    const shouldWaitForFlush =
      options?.flushWaitMs !== undefined || this.wsGatewayInstance.getStats().connectedClients > 0
    if (shouldWaitForFlush) {
      await waitForFlushWindow(flushWaitMs, options?.signal)
    }
  }

  /** @inheritdoc */
  async requestL2Restart(reason: string): Promise<boolean> {
    if (this.options.onRequestL2Restart === undefined) return false
    await this.options.onRequestL2Restart(reason)
    return true
  }

  /** @inheritdoc */
  registerExplorerTable(spec: WebuiExplorerTableRegistration): Disposable {
    const validated = validateExplorerTableRegistration(spec)
    return this.attachCallerEffect(`webui:explorer-table:${validated.table}`, () => {
      this.extraExplorerTables.set(validated.table, validated)
      return () => {
        if (this.extraExplorerTables.get(validated.table) === validated) {
          this.extraExplorerTables.delete(validated.table)
        }
      }
    })
  }

  private resolveDynamicCapabilities(): { readonly hasMemory: boolean; readonly hasMcp: boolean } {
    const agent = probeOptionalService<{
      readonly memory?: unknown
      readonly mcp?: unknown
    }>(this.serviceCtx, 'agent')
    const hasMemory =
      (agent?.memory !== null && agent?.memory !== undefined) ||
      probeOptionalService(this.serviceCtx, 'memory') !== undefined
    const hasMcp =
      (agent?.mcp !== null && agent?.mcp !== undefined) ||
      probeOptionalService(this.serviceCtx, 'mcp') !== undefined
    return { hasMemory, hasMcp }
  }

  /** @inheritdoc */
  getManifest(role: WebuiRole): RpcManifest {
    const methods: RpcManifestEntry[] = []
    for (const spec of this.rpcMethods.values()) {
      const missingServices = spec.requiresServices.filter(
        (serviceKey) => probeOptionalService(this.serviceCtx, serviceKey) === undefined,
      )
      methods.push({
        namespace: spec.namespace,
        method: spec.method,
        summary: spec.summary,
        access: spec.access,
        available: missingServices.length === 0,
        missingServices,
      })
    }

    const sortedNavPages = [...this.navPages.values()].sort((left, right) => {
      const orderDiff =
        (left.order ?? DEFAULT_NAV_PAGE_ORDER) - (right.order ?? DEFAULT_NAV_PAGE_ORDER)
      return orderDiff !== 0 ? orderDiff : left.title.localeCompare(right.title)
    })

    return {
      apiVersion: RPC_MANIFEST_API_VERSION,
      serverEpoch: this.epochId,
      clientBuildHash: this.currentClientBuildHash,
      principalRole: role,
      methods,
      slots: [...this.slots.values()],
      navPages: sortedNavPages,
      mcpApps: [...this.mcpAppsRegistry.listManifestEntries()],
      capabilities: this.resolveDynamicCapabilities(),
    }
  }

  private isShuttingDown(): boolean {
    return this.isDisposing || this.hasNotifiedShutdown
  }

  /** @inheritdoc */
  getHealthSnapshot(): ControlPlaneHealthSnapshot {
    const isStopping = this.isShuttingDown()
    const services: Record<string, ControlPlaneServiceStatus> = {
      config: 'active',
      loader: 'active',
      webui: isStopping ? 'unavailable' : 'active',
    }
    for (const key of OPTIONAL_HEALTH_SERVICE_KEYS) {
      services[key] =
        probeOptionalService(this.serviceCtx, key) !== undefined ? 'active' : 'unavailable'
    }

    const entries = this.serviceCtx.loader.listEntries({
      limit: DEFAULT_HEALTH_ENTRIES_LIMIT,
    }).items
    const fibers = countEntryFiberStatuses(entries)
    const status = isStopping
      ? 'shutting_down'
      : fibers.failed > 0 || services.db !== 'active'
        ? 'degraded'
        : 'ok'

    return {
      status,
      serverEpoch: this.epochId,
      uptimeMs: Math.max(0, this.now() - this.startedAtMs),
      services,
      fibers,
    }
  }

  private attachCallerEffect(label: string, setup: () => () => void): Disposable {
    let isDisposed = false
    const disposeEffect = this.ctx.effect(() => {
      const cleanup = setup()
      return () => {
        if (isDisposed) return
        isDisposed = true
        cleanup()
      }
    }, label)
    return () => {
      void Promise.resolve(disposeEffect()).catch(() => undefined)
    }
  }

  private syncConfigSecretsToRedactor(): void {
    const config = this.serviceCtx.config
    for (const key of config.listSecretKeys()) {
      const secretValue = config.getSecret(key)
      if (secretValue !== undefined && secretValue.length > 0) {
        this.redactor.register(secretValue)
      }
    }
    const adminToken = config.getSnapshot().data.webui.auth.adminToken
    if (adminToken !== undefined && adminToken.length > 0) {
      this.redactor.register(adminToken)
    }
  }

  private registerBuiltinRpcRoutes(): readonly Disposable[] {
    const rootDir = path.resolve(this.options.rootDir ?? process.cwd())
    const deps: BuiltinRpcRegistrationDeps = {
      ctx: this.serviceCtx,
      rootDir,
      registerRpc: (spec) => this.registerRpc(spec),
      broadcast: (topic, payload) => this.broadcast(topic, payload),
      getHealthSnapshot: () => this.getHealthSnapshot(),
      getManifest: (role) => this.getManifest(role),
      logBuffer: this.options.logBuffer,
      redactor: this.redactor,
      backupDir: this.options.backupDir ?? path.join(rootDir, DEFAULT_BACKUP_RELATIVE_DIR),
      webui: { requestL2Restart: (reason) => this.requestL2Restart(reason) },
      listExtraExplorerTables: () => [...this.extraExplorerTables.values()],
    }
    return [
      ...registerDiagnosticsRpcRoutes(deps),
      ...registerConfigRpcRoutes(deps),
      ...registerPluginsHubRpcRoutes(deps),
      ...registerApprovalsRpcRoutes(deps),
      ...registerDataExplorerRpcRoutes(deps),
      ...registerMcpAppsRpcRoutes(deps, this.mcpAppsRegistry),
    ]
  }

  private installAllHttpRoutes(): void {
    this.registerHealthAndAuthRoutes()
    this.registerManifestAndRpcRoutes()
    this.registerExtensionAndStaticRoutes()
    this.app.all('*', (c) => this.dispatchWithBasePath(c))
  }

  private dispatchWithBasePath(c: WebuiHonoContext): Promise<Response> | Response {
    const basePath = this.getNormalizedBasePath()
    const rawIncomingUrl = stripWireBasePath(c.env?.incoming?.url, basePath)
    const blocked = guardRawMcpAppsWireUrl(rawIncomingUrl)
    if (blocked !== null) return blocked

    if (basePath === ROOT_BASE_PATH) {
      return this.routesApp.fetch(c.req.raw, c.env)
    }

    const pathname = new URL(c.req.url).pathname
    if (isPrefixMatch(pathname, basePath)) {
      const rewrittenRequest = buildRewrittenSubRequest(c.req.raw, basePath)
      const rewrittenEnv =
        c.env?.incoming !== undefined && rawIncomingUrl !== undefined
          ? {
              ...c.env,
              incoming: Object.create(c.env.incoming, {
                url: { value: rawIncomingUrl, enumerable: true, configurable: true },
              }) as IncomingMessage,
            }
          : c.env
      return this.routesApp.fetch(rewrittenRequest, rewrittenEnv)
    }

    if (pathname === HEALTHZ_PATH || pathname === READYZ_PATH) {
      return this.routesApp.fetch(c.req.raw, c.env)
    }

    return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
  }

  private registerHealthAndAuthRoutes(): void {
    this.routesApp.get('/healthz', (c) => {
      if (this.isShuttingDown()) {
        return c.json({ status: 'shutting_down' }, WebuiHttpStatus.SERVICE_UNAVAILABLE)
      }
      return c.json({ status: 'ok' }, WebuiHttpStatus.OK)
    })

    this.routesApp.get('/readyz', async (c) => {
      const snapshot = this.getHealthSnapshot()
      const strictParam = c.req.query('strict')?.toLowerCase()
      const isStrict = strictParam !== undefined && STRICT_QUERY_TRUE_VALUES.has(strictParam)
      const status =
        snapshot.status === 'shutting_down' || (snapshot.status === 'degraded' && isStrict)
          ? WebuiHttpStatus.SERVICE_UNAVAILABLE
          : WebuiHttpStatus.OK
      const degradedModulesCount = countDegradedModules(snapshot)
      const principal = await this.authManager.authenticateRequest(c.req.raw.headers)
      if (principal !== null && isRoleAuthorized(principal.role, RpcAccessLevel.OBSERVER)) {
        return c.json({ ...snapshot, degradedModulesCount }, status)
      }
      return c.json({ status: snapshot.status, degradedModulesCount }, status)
    })

    this.routesApp.get('/api/auth/status', async (c) => {
      const requestId = randomUUID()
      try {
        const networkCtx = this.resolveHonoNetworkContext(c)
        this.authManager.assertOriginAndHost(c.req.raw.headers, networkCtx, {
          method: c.req.method,
          isWebSocketUpgrade: false,
          hasSessionCookie: this.authManager.hasSessionCookie(c.req.raw.headers),
        })
        const principal = await this.authManager.authenticateRequest(c.req.raw.headers)
        return c.json({
          authMode: this.authManager.getAuthMode(),
          isBootstrapPending: this.authManager.isBootstrapPending(),
          isAuthenticated: principal !== null,
          principal,
        })
      } catch (error: unknown) {
        return this.buildErrorJsonResponse(c, error, requestId)
      }
    })

    this.routesApp.post('/api/auth/login', (c) => this.handleLoginRequest(c))
    this.routesApp.post('/api/auth/logout', (c) => this.handleLogoutRequest(c))
    this.routesApp.post('/api/auth/setup', (c) => this.handleSetupOwnerRequest(c))
  }

  private registerManifestAndRpcRoutes(): void {
    this.routesApp.get('/api/manifest', async (c) => {
      const requestId = randomUUID()
      try {
        const principal = await this.authenticateAndAuthorize(c, RpcAccessLevel.OBSERVER)
        return c.json(this.getManifest(principal.role), WebuiHttpStatus.OK)
      } catch (error: unknown) {
        return this.buildErrorJsonResponse(c, error, requestId)
      }
    })

    this.routesApp.post('/api/rpc/:namespace/:method', (c) => this.handleRpcRequest(c))
  }

  private registerExtensionAndStaticRoutes(): void {
    this.routesApp.all('/api/ext/*', (c) => this.handleExtRouteRequest(c))
    this.routesApp.all('/api/plugin-ui/:pluginId/*', (c) => this.handlePluginUiAssetRequest(c))
    this.routesApp.all('/apps/:pluginId', (c) => this.handleMcpAppRequest(c))
    this.routesApp.all('/apps/:pluginId/*', (c) => this.handleMcpAppRequest(c))
    this.routesApp.all('/overlay', (c) => this.handlePublicAppRequest(c))
    this.routesApp.all('/overlay/*', (c) => this.handlePublicAppRequest(c))
    this.routesApp.all('/public/*', (c) => this.handlePublicAppRequest(c))
    this.routesApp.all('*', (c) => this.handleSpaFallbackRequest(c))
  }

  private resolveHonoNetworkContext(c: WebuiHonoContext): ClientNetworkContext {
    const remoteAddress = c.env?.incoming?.socket?.remoteAddress
    const isDirectTls = this.isTlsActive || this.getEffectiveTlsConfig() !== undefined
    return this.authManager.resolveNetworkContext(c.req.raw.headers, remoteAddress, isDirectTls)
  }

  private async authenticateAndAuthorize(
    c: WebuiHonoContext,
    requiredAccess: RpcAccessLevel,
    preResolvedNetworkCtx?: ClientNetworkContext,
  ): Promise<WebuiPrincipal> {
    const networkCtx = preResolvedNetworkCtx ?? this.resolveHonoNetworkContext(c)
    this.authManager.assertOriginAndHost(c.req.raw.headers, networkCtx, {
      method: c.req.method,
      isWebSocketUpgrade: false,
      hasSessionCookie: this.authManager.hasSessionCookie(c.req.raw.headers),
    })

    const principal = await this.authManager.authenticateRequest(c.req.raw.headers)
    if (principal === null) {
      throw createWebuiError({
        code: WebuiErrorCode.UNAUTHORIZED,
        message: 'Authentication required',
        httpStatus: WebuiHttpStatus.UNAUTHORIZED,
      })
    }
    this.authManager.assertAuthorized(principal, requiredAccess)
    return principal
  }

  private async parseJsonBodyWithLimit(
    c: WebuiHonoContext,
    maxBytesOverride?: number,
  ): Promise<unknown> {
    const configuredMaxBytes = this.getMaxUploadBytes()
    const maxBytes =
      maxBytesOverride !== undefined
        ? Math.min(maxBytesOverride, configuredMaxBytes)
        : configuredMaxBytes

    const rawContentLength = c.req.header('content-length')
    if (rawContentLength !== undefined) {
      const declaredBytes = Number.parseInt(rawContentLength.trim(), DECIMAL_RADIX)
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await c.req.raw.body?.cancel('Payload exceeds limit').catch(() => undefined)
        throw createPayloadTooLargeError(maxBytes)
      }
    }

    const bodyStream = c.req.raw.body
    if (bodyStream === null) return {}
    const rawBuffer = await this.readStreamWithinLimit(bodyStream, maxBytes)
    const text = rawBuffer.toString('utf8').trim()
    if (text.length === 0) return {}
    try {
      return JSON.parse(text) as unknown
    } catch (error: unknown) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: 'Malformed JSON request body',
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
        cause: error,
      })
    }
  }

  private async readStreamWithinLimit(
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
  ): Promise<Buffer> {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined || value.byteLength === 0) continue
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel('Payload exceeds limit').catch(() => undefined)
          throw createPayloadTooLargeError(maxBytes)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return totalBytes === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes)
  }

  private async handleLoginRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      const networkCtx = this.resolveHonoNetworkContext(c)
      this.authManager.assertOriginAndHost(c.req.raw.headers, networkCtx, {
        method: c.req.method,
        isWebSocketUpgrade: false,
        hasSessionCookie: this.authManager.hasSessionCookie(c.req.raw.headers),
      })
      const rawBody = await this.parseJsonBodyWithLimit(c, AUTH_BODY_MAX_BYTES)
      const parsed = LoginBodySchema.safeParse(rawBody)
      if (!parsed.success) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_INVALID_INPUT,
          message: 'Invalid login payload',
          httpStatus: WebuiHttpStatus.BAD_REQUEST,
          details: { issues: parsed.error.issues },
        })
      }
      const session = await this.authManager.login(parsed.data, networkCtx)
      c.header('Set-Cookie', session.cookieHeaderValue)
      return c.json({ principal: session.principal }, WebuiHttpStatus.OK)
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
    }
  }

  private async handleLogoutRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      const networkCtx = this.resolveHonoNetworkContext(c)
      this.authManager.assertOriginAndHost(c.req.raw.headers, networkCtx, {
        method: c.req.method,
        isWebSocketUpgrade: false,
        hasSessionCookie: this.authManager.hasSessionCookie(c.req.raw.headers),
      })
      const clearCookie = this.authManager.logout(c.req.raw.headers, networkCtx.isSecure)
      c.header('Set-Cookie', clearCookie)
      return c.json({ ok: true }, WebuiHttpStatus.OK)
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
    }
  }

  private async handleSetupOwnerRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      await this.authenticateAndAuthorize(c, RpcAccessLevel.OWNER)
      const rawBody = await this.parseJsonBodyWithLimit(c, AUTH_BODY_MAX_BYTES)
      const parsed = SetupOwnerBodySchema.safeParse(rawBody)
      if (!parsed.success) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_INVALID_INPUT,
          message: 'Username and password (>= 8 chars) are required',
          httpStatus: WebuiHttpStatus.BAD_REQUEST,
          details: { issues: parsed.error.issues },
        })
      }
      const user = await this.authManager.upsertUser(
        parsed.data.username,
        parsed.data.password,
        WebuiRole.OWNER,
      )
      return c.json({ id: user.id, username: user.username, role: user.role }, WebuiHttpStatus.OK)
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
    }
  }

  private async handleRpcRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    let rpcMethodKey: string | undefined
    try {
      const networkCtx = this.resolveHonoNetworkContext(c)
      // Authenticate before checking route existence so unauthenticated callers cannot enumerate RPC names.
      const principal = await this.authenticateAndAuthorize(c, RpcAccessLevel.OBSERVER, networkCtx)

      rpcMethodKey = `${c.req.param('namespace')}/${c.req.param('method')}`
      const spec = this.rpcMethods.get(rpcMethodKey)
      if (spec === undefined) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
          message: `RPC method "${rpcMethodKey}" not found`,
          httpStatus: WebuiHttpStatus.NOT_FOUND,
        })
      }

      this.authManager.assertAuthorized(principal, spec.access)
      const rawBody = await this.parseJsonBodyWithLimit(c)
      const rpcTimeout = createUnrefTimeoutSignal(
        c.req.raw.signal,
        this.options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
      )
      try {
        const redactedResult = await this.executeValidatedRpc(spec, rpcMethodKey, rawBody, {
          principal,
          requestId,
          signal: rpcTimeout.signal,
          remoteIp: networkCtx.remoteIp,
        })
        return c.json({ ok: true, requestId, result: redactedResult }, WebuiHttpStatus.OK)
      } finally {
        rpcTimeout.dispose()
      }
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId, rpcMethodKey)
    }
  }

  private async executeValidatedRpc(
    spec: RegisteredRpcMethod,
    routeKey: string,
    rawBody: unknown,
    rpcCtx: RpcRequestContext,
  ): Promise<unknown> {
    const parsedInput = spec.input.safeParse(rawBody)
    if (!parsedInput.success) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `Invalid input for RPC "${routeKey}"`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
        details: { issues: parsedInput.error.issues },
      })
    }

    const rawResult = await spec.handler(parsedInput.data, rpcCtx)
    const validatedOutput = spec.output.safeParse(rawResult)
    if (!validatedOutput.success) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_OUTPUT,
        message: `Output contract validation failed for RPC "${routeKey}"`,
        httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
      })
    }
    return redactSecretStringsDeep(validatedOutput.data, this.redactor)
  }

  private async handlePluginUiAssetRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      await this.authenticateAndAuthorize(c, RpcAccessLevel.OBSERVER)
      const pluginId = c.req.param('pluginId') ?? ''
      if (pluginId.length === 0) {
        return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
      }
      const pathname = new URL(c.req.url).pathname
      const prefix = `/api/plugin-ui/${encodeURIComponent(pluginId)}/`
      const rawPrefix = `/api/plugin-ui/${pluginId}/`
      const assetPath = pathname.startsWith(prefix)
        ? pathname.slice(prefix.length)
        : pathname.startsWith(rawPrefix)
          ? pathname.slice(rawPrefix.length)
          : ''
      if (assetPath.length === 0) {
        return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
      }
      return await servePluginUiAsset({
        loader: this.serviceCtx.loader,
        rawPluginId: pluginId,
        rawAssetPath: assetPath,
        method: c.req.method,
      })
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
    }
  }

  private async handleExtRouteRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      const requiredAccess =
        c.req.method === 'GET' || c.req.method === 'HEAD'
          ? RpcAccessLevel.OBSERVER
          : RpcAccessLevel.OWNER
      await this.authenticateAndAuthorize(c, requiredAccess)
      const pathname = new URL(c.req.url).pathname
      const matched = findLongestPrefixMatch(pathname, this.extRoutes.values())
      if (matched === null) {
        return c.json(
          {
            ok: false,
            requestId,
            error: {
              code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
              message: `Extension route "${pathname}" not found`,
              retryable: false,
            },
          },
          WebuiHttpStatus.NOT_FOUND,
        )
      }
      const subRequest = buildRewrittenSubRequest(c.req.raw, matched.basePath)
      return await matched.subApp.fetch(subRequest)
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
    }
  }

  private async handlePublicAppRequest(c: WebuiHonoContext): Promise<Response> {
    const pathname = new URL(c.req.url).pathname
    const matched = findLongestPrefixMatch(pathname, this.publicApps.values())
    if (matched === null) {
      return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
    }

    // Strictly strip admin elysia_session cookies and Authorization before entering public sub-apps.
    const sanitizedHeaders = stripAdminCredentialsFromHeaders(c.req.raw.headers)
    const subRequest = buildRewrittenSubRequest(c.req.raw, matched.basePath, sanitizedHeaders)
    const response = await matched.subApp.fetch(subRequest)
    if (matched.frameAncestors !== undefined && !response.headers.has('Content-Security-Policy')) {
      const clonedHeaders = new Headers(response.headers)
      const ancestorsDirective =
        matched.frameAncestors.length > 0 ? matched.frameAncestors.join(' ') : FRAME_ANCESTORS_NONE
      clonedHeaders.set('Content-Security-Policy', `frame-ancestors ${ancestorsDirective}`)
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: clonedHeaders,
      })
    }
    return response
  }

  private handleMcpAppRequest(c: WebuiHonoContext): Promise<Response> {
    const networkCtx = this.resolveHonoNetworkContext(c)
    // Validate Host against DNS rebinding while keeping Origin: null valid for sandboxed iframes.
    try {
      this.authManager.assertOriginAndHost({ host: networkCtx.effectiveHost }, networkCtx, {
        method: 'GET',
        isWebSocketUpgrade: false,
        hasSessionCookie: false,
      })
    } catch {
      return Promise.resolve(buildMcpAppForbiddenResponse())
    }
    const hostOrigin = `${networkCtx.isSecure ? 'https' : 'http'}://${networkCtx.effectiveHost}`
    return this.mcpAppsRegistry.handleHttpRequest(c.req.raw, {
      pluginId: c.req.param('pluginId'),
      rawIncomingUrl: c.env?.incoming?.url,
      hostOrigin,
    })
  }

  private async handleSpaFallbackRequest(c: WebuiHonoContext): Promise<Response> {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
    }
    const pathname = new URL(c.req.url).pathname
    if (
      RESERVED_SPA_PREFIXES.some((prefix) => isPrefixMatch(pathname, prefix)) ||
      this.resolvedClientDistDir === null
    ) {
      return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
    }

    const basePath = this.getNormalizedBasePath()
    const requestedPath = pathname === '/' ? `/${DEFAULT_SPA_ENTRY_HTML}` : pathname
    const safeAssetPath = resolveSafeStaticAssetPath(this.resolvedClientDistDir, requestedPath)
    if (safeAssetPath !== null) {
      const assetBytes = await readStaticFileIfRegular(safeAssetPath)
      if (assetBytes !== null) {
        const isEntryHtml =
          path.basename(safeAssetPath).toLowerCase() === DEFAULT_SPA_ENTRY_HTML &&
          path.dirname(safeAssetPath) === path.resolve(this.resolvedClientDistDir)
        const responseBytes = isEntryHtml
          ? injectBasePathIntoHtml(assetBytes, basePath)
          : new Uint8Array(assetBytes)
        return new Response(responseBytes, {
          status: WebuiHttpStatus.OK,
          headers: {
            'Content-Type': resolveMimeType(safeAssetPath),
            'Cache-Control': pathname.startsWith('/assets/')
              ? SPA_IMMUTABLE_CACHE_CONTROL
              : SPA_NO_CACHE_CONTROL,
          },
        })
      }
    }

    if (shouldServeSpaIndexHtml(pathname)) {
      const indexBytes = await readStaticFileIfRegular(
        path.join(this.resolvedClientDistDir, DEFAULT_SPA_ENTRY_HTML),
      )
      if (indexBytes !== null) {
        return new Response(injectBasePathIntoHtml(indexBytes, basePath), {
          status: WebuiHttpStatus.OK,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': SPA_NO_CACHE_CONTROL,
          },
        })
      }
    }

    return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
  }

  private buildErrorJsonResponse(
    c: WebuiHonoContext,
    error: unknown,
    requestId: string,
    rpcMethodKey?: string,
  ): Response {
    const mapped = mapErrorToWebuiPayload(error, requestId, this.redactor)
    if (rpcMethodKey !== undefined) {
      const logger = this.serviceCtx.logger(WEBUI_LOGGER_SCOPE)
      const logMessage = `RPC ${rpcMethodKey} 请求失败 (${mapped.payload.code}): ${mapped.payload.message}`
      if (mapped.httpStatus >= WebuiHttpStatus.INTERNAL_ERROR) {
        logger.error(logMessage)
      } else {
        logger.warn(logMessage)
      }
    }
    type ErrorStatus = (typeof WebuiHttpStatus)[keyof typeof WebuiHttpStatus]
    return c.json({ ok: false, requestId, error: mapped.payload }, mapped.httpStatus as ErrorStatus)
  }

  private async startHttpServer(host: string, port: number): Promise<void> {
    const tlsConfig = this.getEffectiveTlsConfig()
    let server: ServerType
    let isTlsEnabled = false
    if (tlsConfig !== undefined) {
      const rootDir = path.resolve(this.options.rootDir ?? process.cwd())
      const resolveTlsPath = (filePath: string): string =>
        path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath)
      const [cert, key, ca] = await Promise.all([
        readFile(resolveTlsPath(tlsConfig.certPath)),
        readFile(resolveTlsPath(tlsConfig.keyPath)),
        tlsConfig.caPath !== undefined
          ? readFile(resolveTlsPath(tlsConfig.caPath))
          : Promise.resolve(undefined),
      ])
      server = createAdaptorServer({
        fetch: this.app.fetch,
        createServer: createHttpsServer,
        serverOptions: {
          cert,
          key,
          ...(ca !== undefined ? { ca } : {}),
        },
      })
      isTlsEnabled = true
    } else {
      server = createAdaptorServer({ fetch: this.app.fetch })
    }
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleHttpUpgrade(request, socket, head)
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

    const rawAddress = server.address() as AddressInfo | null
    const boundPort = rawAddress?.port ?? port
    this.httpServer = server
    this.isTlsActive = isTlsEnabled
    this.resolvedBoundAddress = Object.freeze({ host, port: boundPort })
    this.authManager.setBoundHost(host)
    this.wsGatewayInstance.startHeartbeat()

    const effectiveAllowedOrigins =
      this.options.allowedOrigins ??
      this.serviceCtx.config.getSnapshot().data.webui.allowedOrigins ??
      []
    if (isWildcardBindHost(host) && effectiveAllowedOrigins.length === 0) {
      this.serviceCtx
        .logger(WEBUI_LOGGER_SCOPE)
        .warn(
          { host },
          'WebUI is bound to a wildcard address without webui.allowedOrigins; only loopback Host headers are allowed until allowedOrigins is configured',
        )
    }
  }

  private async stopHttpServer(): Promise<void> {
    await this.wsGatewayInstance.closeAll(WS_CLOSE_GOING_AWAY, 'Going Away')
    for (const entry of this.publicApps.values()) {
      for (const activeSocket of [...entry.activeSockets]) {
        activeSocket.destroy()
      }
      entry.activeSockets.clear()
    }
    const server = this.httpServer
    this.httpServer = null
    this.isTlsActive = false
    this.resolvedBoundAddress = null
    if (server === null) return

    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
    })
  }

  private async handleHttpUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    let rawPathname: string
    try {
      rawPathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      socket.write(BAD_UPGRADE_REQUEST_RESPONSE)
      socket.destroy()
      return
    }

    const pathname = this.stripConfiguredBasePath(rawPathname)
    if (pathname === null) {
      socket.write(PUBLIC_SOCKET_CLOSE_RESPONSE)
      socket.destroy()
      return
    }

    try {
      if (pathname === WS_UPGRADE_PATH) {
        await this.wsGatewayInstance.handleUpgrade(request, socket, head)
        return
      }

      const matchedPublic = findLongestPrefixMatch(pathname, this.publicApps.values())
      if (matchedPublic?.onUpgrade !== undefined) {
        await this.delegatePublicAppUpgrade(matchedPublic, request, socket, head, pathname)
        return
      }

      socket.write(PUBLIC_SOCKET_CLOSE_RESPONSE)
      socket.destroy()
    } catch {
      socket.destroy()
    }
  }

  private async delegatePublicAppUpgrade(
    entry: RegisteredPublicApp,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    pathname: string,
  ): Promise<void> {
    entry.activeSockets.add(socket)
    socket.once('close', () => {
      entry.activeSockets.delete(socket)
    })

    const remoteAddress =
      request.socket?.remoteAddress ?? (socket as { readonly remoteAddress?: string }).remoteAddress
    const sanitizedRequest = {
      url: request.url,
      method: request.method,
      headers: sanitizeUpgradeHeadersRecord(request.headers),
    }
    try {
      await entry.onUpgrade?.({
        request: sanitizedRequest,
        socket,
        head,
        pathname,
        ...(remoteAddress !== undefined ? { remoteAddress } : {}),
      })
    } catch {
      socket.destroy()
    }
  }

  private async buildWsBaseline(): Promise<WsBaselinePayload> {
    const configRevision = this.serviceCtx.config.getSnapshot().rev
    const fibers = this.serviceCtx.loader.listEntries({ limit: DEFAULT_HEALTH_ENTRIES_LIMIT }).items
    const protocol = probeOptionalService<OptionalProtocolLike>(this.serviceCtx, 'protocol')
    const bots: ControlPlaneBotSummary[] = protocol
      ? protocol.listBots().map((bot) => ({
          platform: bot.platform,
          botId: bot.botId,
          status: bot.status,
          ...(bot.user?.name !== undefined ? { selfName: bot.user.name } : {}),
        }))
      : []
    const pendingApprovals = await listPendingApprovalsSoft(
      this.serviceCtx,
      DEFAULT_BASELINE_APPROVALS_LIMIT,
    )
    const recentLogs =
      this.options.logBuffer?.queryAfter(0).items.slice(-DEFAULT_BASELINE_LOGS_LIMIT) ?? []
    return {
      configRevision,
      fibers,
      bots,
      pendingApprovals,
      recentLogs,
    }
  }
}
