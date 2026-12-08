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
  DEFAULT_WEBUI_AUTH_RELATIVE_PATH,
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
  type McpAppBundleMode,
  type McpAppManifestEntry,
  type McpAppRegistration,
  type PublicAppOptions,
  type PublicAppWsUpgradeContext,
  WebuiErrorCode,
  type WebuiPrincipal,
  WebuiRole,
  type WebuiSlotRegistration,
} from './contracts/types.ts'
import { type WsBaselinePayload, WsTopic } from './contracts/ws.ts'
import { listPendingApprovalsSoft, registerApprovalsRpcRoutes } from './routes/approvals.ts'
import { registerConfigRpcRoutes } from './routes/config.ts'
import { registerDataExplorerRpcRoutes } from './routes/data-explorer.ts'
import { registerDiagnosticsRpcRoutes } from './routes/diagnostics.ts'
import type { BuiltinRpcRegistrationDeps } from './routes/shared.ts'
import {
  createWebuiError,
  isPrefixMatch,
  isValidPluginId,
  mapErrorToWebuiPayload,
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
  DEFAULT_WS_REPLAY_BUFFER_SIZE,
  DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
  WebuiWsGateway,
  WS_CLOSE_GOING_AWAY,
} from './ws-gateway.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
const WEBUI_LOGGER_SCOPE = 'webui'
const WEBUI_LIFECYCLE_EFFECT_LABEL = 'webui:control-plane'
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_CLIENT_BUILD_HASH = 'dev-local'
const DEFAULT_MCP_ENTRY_HTML = 'index.html'
const DEFAULT_SPA_ENTRY_HTML = 'index.html'
const DEFAULT_BACKUP_RELATIVE_DIR = 'data/backups/config'
const DEFAULT_BASELINE_LOGS_LIMIT = 200
const DEFAULT_BASELINE_APPROVALS_LIMIT = 50
const DEFAULT_HEALTH_ENTRIES_LIMIT = 500
const MIN_OWNER_PASSWORD_LENGTH = 8
const MCP_APP_CACHE_CONTROL = 'public, max-age=300'
const SPA_IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const SPA_NO_CACHE_CONTROL = 'no-cache'
const FRAME_ANCESTORS_NONE = "'none'"
const WS_UPGRADE_PATH = '/api/ws'
const CLIENT_MANIFEST_FILENAME = 'client-manifest.json'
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
  /** Trusted reverse-proxy IPs or CIDR ranges (defaults to `[]`). */
  readonly trustedProxies?: readonly string[]
  /** Extra allowed cross-origin `Origin` values (defaults to `[]`). */
  readonly allowedOrigins?: readonly string[]
  /** Whether read-only `observer` role is enabled (defaults to `true`). */
  readonly isObserverAllowed?: boolean
  /** Session cookie TTL in milliseconds (defaults to 7 days). */
  readonly sessionTtlMs?: number
  /** Maximum JSON RPC / body size in bytes (defaults to 20 MiB). */
  readonly maxUploadBytes?: number
  /** Default HTTP RPC execution timeout in milliseconds (defaults to 30 seconds). */
  readonly rpcTimeoutMs?: number
  /** Optional WebSocket replay buffer and backpressure limits. */
  readonly ws?: WebuiWsRuntimeOptions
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
  /** Register sandboxed MCP App static assets mounted under `/apps/<pluginId>/*`. */
  registerMcpApp(app: McpAppRegistration): Disposable
  /** Broadcast an ordered control plane event (assigns monotonic `seq` + replay ring). */
  broadcast(topic: WsTopic, payload: unknown): number
  /** Broadcast a high-frequency volatile frame (zero `seq`, explicit subscribers, Drop-Oldest). */
  broadcastVolatile(topic: string, payload: unknown): void
  /** Generate a role-scoped capability and extension manifest snapshot. */
  getManifest(role: WebuiRole): RpcManifest
  /** Compute a live control plane health snapshot reusable by `/healthz` and diagnostics. */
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

interface RegisteredMcpApp {
  readonly registration: McpAppRegistration
  readonly entryHtml: string
  readonly bundleMode: McpAppBundleMode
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
 * Subscribe strictly to the 6 authoritative exact Cordis event names (zero wildcards)
 * and forward each transition into the control plane WebSocket gateway.
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param broadcast - Ordered broadcast callback returning the assigned `seq`.
 * @param onConfigReconciled - Optional side-effect callback triggered after `config/reconciled`.
 * @returns Single {@link Disposable} detaching all 6 listeners.
 */
export function bindAuthoritativeControlPlaneEvents(
  ctx: Context,
  broadcast: (topic: WsTopic, payload: unknown) => number,
  onConfigReconciled?: (event: ConfigReconciledEvent) => void,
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

function buildMcpAppCspHeader(
  pluginId: string,
  bundleMode: McpAppBundleMode,
  hostOrigin: string,
): string {
  if (bundleMode === 'esm') {
    const assetOriginPrefix = `${hostOrigin}/apps/${pluginId}/`
    return [
      "default-src 'none'",
      `script-src ${assetOriginPrefix}`,
      `style-src 'unsafe-inline' ${assetOriginPrefix}`,
      `img-src data: blob: ${assetOriginPrefix}`,
      "connect-src 'none'",
      "frame-ancestors 'self'",
      "form-action 'none'",
      "base-uri 'none'",
    ].join('; ')
  }
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    "connect-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

function resolveMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return STATIC_MIME_BY_EXT[ext] ?? 'application/octet-stream'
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

async function resolveDefaultClientDistDir(
  explicitDir: string | undefined,
): Promise<string | null> {
  if (explicitDir !== undefined) {
    try {
      await access(explicitDir)
      return path.resolve(explicitDir)
    } catch {
      return null
    }
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const candidateDirs = [
    path.resolve(moduleDir, '../../webui-client/dist'),
    path.resolve(moduleDir, '../../../webui-client/dist'),
  ]
  for (const candidate of candidateDirs) {
    try {
      await access(path.join(candidate, DEFAULT_SPA_ENTRY_HTML))
      return candidate
    } catch {
      // Candidate directory is absent; continue probing.
    }
  }
  return null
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
  private readonly rpcMethods = new Map<string, RegisteredRpcMethod>()
  private readonly extRoutes = new Map<string, RegisteredExtRoute>()
  private readonly publicApps = new Map<string, RegisteredPublicApp>()
  private readonly slots = new Map<string, WebuiSlotRegistration>()
  private readonly mcpApps = new Map<string, RegisteredMcpApp>()
  private readonly mcpAppsByPluginId = new Map<string, RegisteredMcpApp[]>()

  private httpServer: ServerType | null = null
  private resolvedBoundAddress: WebuiBoundAddress | null = null
  private resolvedClientDistDir: string | null = null
  private currentClientBuildHash: string
  private isDisposing = false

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
    this.app = new Hono<{ Bindings: HttpBindings }>()
    this.installAllHttpRoutes()
  }

  private createAuthManager(ctx: Context, options: WebuiServiceOptions): WebuiAuthManager {
    const rootDir = path.resolve(options.rootDir ?? process.cwd())
    const webuiConfig = ctx.config.getSnapshot().data.webui
    return new WebuiAuthManager({
      authFilePath: options.authFilePath ?? path.join(rootDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH),
      getAuthMode: () => this.serviceCtx.config.getSnapshot().data.webui.auth.mode,
      getStaticAdminToken: () => this.serviceCtx.config.getSnapshot().data.webui.auth.adminToken,
      isObserverAllowed: options.isObserverAllowed ?? true,
      sessionTtlMs: options.sessionTtlMs,
      bindHost: options.host ?? webuiConfig.host,
      trustedProxies: options.trustedProxies ?? [],
      allowedOrigins: options.allowedOrigins ?? [],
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
      replayBufferSize: options.ws?.replayBufferSize ?? DEFAULT_WS_REPLAY_BUFFER_SIZE,
      heartbeatMs: options.ws?.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS,
      maxBufferedBytes: options.ws?.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES,
      volatileMaxBufferedBytes:
        options.ws?.volatileMaxBufferedBytes ?? DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
      isDirectTls: webuiConfig.tls !== undefined,
      now: this.now,
    })
  }

  /** Active bound TCP host and port, or `null` when server listening is disabled/stopped. */
  get boundAddress(): WebuiBoundAddress | null {
    return this.resolvedBoundAddress
  }

  /** Base HTTP URL of the bound control plane listener, or `null` when not listening. */
  get baseUrl(): string | null {
    if (this.resolvedBoundAddress === null) return null
    const host = this.resolvedBoundAddress.host.includes(':')
      ? `[${this.resolvedBoundAddress.host}]`
      : this.resolvedBoundAddress.host
    return `http://${host}:${String(this.resolvedBoundAddress.port)}`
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
      this.resolvedClientDistDir = await resolveDefaultClientDistDir(this.options.clientDistDir)
      if (this.options.clientBuildHash === undefined) {
        this.currentClientBuildHash = await readClientBuildHashFromDist(this.resolvedClientDistDir)
      }

      const builtinDisposables = this.registerBuiltinRpcRoutes()
      const unbindEvents = bindAuthoritativeControlPlaneEvents(
        this.serviceCtx,
        (topic, payload) => this.broadcast(topic, payload),
        () => this.syncConfigSecretsToRedactor(),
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
        await this.stopHttpServer()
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
  registerMcpApp(app: McpAppRegistration): Disposable {
    if (!isValidPluginId(app.pluginId)) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `Invalid pluginId "${app.pluginId}" for MCP App registration`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }

    const entryHtml = app.entryHtml ?? DEFAULT_MCP_ENTRY_HTML
    const safeEntry = resolveSafeStaticAssetPath(app.assetDir, entryHtml)
    if (safeEntry === null) {
      throw createWebuiError({
        code: WebuiErrorCode.ROUTE_PATH_FORBIDDEN,
        message: `MCP App entryHtml "${entryHtml}" escapes assetDir`,
        httpStatus: WebuiHttpStatus.FORBIDDEN,
      })
    }

    const appKey = `${app.pluginId}:${app.appId}`
    const registered: RegisteredMcpApp = {
      registration: Object.freeze({ ...app, assetDir: path.resolve(app.assetDir) }),
      entryHtml,
      bundleMode: app.bundleMode ?? 'singlefile',
    }

    return this.attachCallerEffect(`webui.registerMcpApp(${appKey})`, () => {
      this.mcpApps.set(appKey, registered)
      const pluginApps = this.mcpAppsByPluginId.get(app.pluginId) ?? []
      pluginApps.push(registered)
      this.mcpAppsByPluginId.set(app.pluginId, pluginApps)
      return () => {
        this.mcpApps.delete(appKey)
        const activeApps = this.mcpAppsByPluginId.get(app.pluginId)
        if (activeApps === undefined) return
        const remaining = activeApps.filter((item) => item !== registered)
        if (remaining.length === 0) this.mcpAppsByPluginId.delete(app.pluginId)
        else this.mcpAppsByPluginId.set(app.pluginId, remaining)
      }
    })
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

    const mcpApps: McpAppManifestEntry[] = [...this.mcpApps.values()].map((item) => ({
      pluginId: item.registration.pluginId,
      appId: item.registration.appId,
      title: item.registration.title,
      entryUrl: `/apps/${item.registration.pluginId}/${item.entryHtml.replace(/^\/+/, '')}`,
      allowedRpcs: item.registration.allowedRpcs,
      assetHash: item.registration.assetHash,
    }))

    return {
      apiVersion: 1,
      serverEpoch: this.epochId,
      clientBuildHash: this.currentClientBuildHash,
      principalRole: role,
      methods,
      slots: [...this.slots.values()],
      mcpApps,
    }
  }

  /** @inheritdoc */
  getHealthSnapshot(): ControlPlaneHealthSnapshot {
    const services: Record<string, ControlPlaneServiceStatus> = {
      config: 'active',
      loader: 'active',
      webui: this.isDisposing ? 'unavailable' : 'active',
    }
    for (const key of OPTIONAL_HEALTH_SERVICE_KEYS) {
      services[key] =
        probeOptionalService(this.serviceCtx, key) !== undefined ? 'active' : 'unavailable'
    }

    const entries = this.serviceCtx.loader.listEntries({
      limit: DEFAULT_HEALTH_ENTRIES_LIMIT,
    }).items
    const fibers = countEntryFiberStatuses(entries)
    const status = this.isDisposing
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
      registerRpc: (spec) => this.registerRpc(spec),
      getHealthSnapshot: () => this.getHealthSnapshot(),
      getManifest: (role) => this.getManifest(role),
      logBuffer: this.options.logBuffer,
      redactor: this.redactor,
      backupDir: this.options.backupDir ?? path.join(rootDir, DEFAULT_BACKUP_RELATIVE_DIR),
    }
    return [
      ...registerDiagnosticsRpcRoutes(deps),
      ...registerConfigRpcRoutes(deps),
      ...registerApprovalsRpcRoutes(deps),
      ...registerDataExplorerRpcRoutes(deps),
    ]
  }

  private installAllHttpRoutes(): void {
    this.registerHealthAndAuthRoutes()
    this.registerManifestAndRpcRoutes()
    this.registerExtensionAndStaticRoutes()
  }

  private registerHealthAndAuthRoutes(): void {
    this.app.get('/healthz', (c) => {
      const snapshot = this.getHealthSnapshot()
      const status =
        snapshot.status === 'shutting_down'
          ? WebuiHttpStatus.SERVICE_UNAVAILABLE
          : WebuiHttpStatus.OK
      return c.json(snapshot, status)
    })

    this.app.get('/readyz', (c) => {
      const snapshot = this.getHealthSnapshot()
      const status =
        snapshot.status === 'ok' ? WebuiHttpStatus.OK : WebuiHttpStatus.SERVICE_UNAVAILABLE
      return c.json(snapshot, status)
    })

    this.app.get('/api/auth/status', async (c) => {
      const principal = await this.authManager.authenticateRequest(c.req.raw.headers)
      return c.json({
        authMode: this.authManager.getAuthMode(),
        isBootstrapPending: this.authManager.isBootstrapPending(),
        isAuthenticated: principal !== null,
        principal,
      })
    })

    this.app.post('/api/auth/login', (c) => this.handleLoginRequest(c))
    this.app.post('/api/auth/logout', (c) => this.handleLogoutRequest(c))
    this.app.post('/api/auth/setup', (c) => this.handleSetupOwnerRequest(c))
  }

  private registerManifestAndRpcRoutes(): void {
    this.app.get('/api/manifest', async (c) => {
      const requestId = randomUUID()
      try {
        const principal = await this.authenticateAndAuthorize(c, RpcAccessLevel.OBSERVER)
        return c.json(this.getManifest(principal.role), WebuiHttpStatus.OK)
      } catch (error: unknown) {
        return this.buildErrorJsonResponse(c, error, requestId)
      }
    })

    this.app.post('/api/rpc/:namespace/:method', (c) => this.handleRpcRequest(c))
  }

  private registerExtensionAndStaticRoutes(): void {
    this.app.all('/api/ext/*', (c) => this.handleExtRouteRequest(c))
    this.app.get('/apps/:pluginId/*', (c) => this.handleMcpAppRequest(c))
    this.app.all('/overlay', (c) => this.handlePublicAppRequest(c))
    this.app.all('/overlay/*', (c) => this.handlePublicAppRequest(c))
    this.app.all('/public/*', (c) => this.handlePublicAppRequest(c))
    this.app.all('*', (c) => this.handleSpaFallbackRequest(c))
  }

  private resolveHonoNetworkContext(c: WebuiHonoContext) {
    const remoteAddress = c.env?.incoming?.socket?.remoteAddress
    const isDirectTls = this.serviceCtx.config.getSnapshot().data.webui.tls !== undefined
    return this.authManager.resolveNetworkContext(c.req.raw.headers, remoteAddress, isDirectTls)
  }

  private async authenticateAndAuthorize(
    c: WebuiHonoContext,
    requiredAccess: RpcAccessLevel,
  ): Promise<WebuiPrincipal> {
    const networkCtx = this.resolveHonoNetworkContext(c)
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

  private async parseJsonBodyWithLimit(c: WebuiHonoContext): Promise<unknown> {
    const maxBytes = this.options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES
    const rawBuffer = Buffer.from(await c.req.raw.arrayBuffer())
    if (rawBuffer.byteLength > maxBytes) {
      throw createWebuiError({
        code: WebuiErrorCode.PAYLOAD_TOO_LARGE,
        message: `Request body exceeds maximum size of ${String(maxBytes)} bytes`,
        httpStatus: WebuiHttpStatus.PAYLOAD_TOO_LARGE,
      })
    }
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

  private async handleLoginRequest(c: WebuiHonoContext): Promise<Response> {
    const requestId = randomUUID()
    try {
      const networkCtx = this.resolveHonoNetworkContext(c)
      this.authManager.assertOriginAndHost(c.req.raw.headers, networkCtx, {
        method: c.req.method,
        isWebSocketUpgrade: false,
        hasSessionCookie: this.authManager.hasSessionCookie(c.req.raw.headers),
      })
      const rawBody = await this.parseJsonBodyWithLimit(c)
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
      const rawBody = await this.parseJsonBodyWithLimit(c)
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
    try {
      const routeKey = `${c.req.param('namespace')}/${c.req.param('method')}`
      const spec = this.rpcMethods.get(routeKey)
      if (spec === undefined) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
          message: `RPC method "${routeKey}" not found`,
          httpStatus: WebuiHttpStatus.NOT_FOUND,
        })
      }

      const networkCtx = this.resolveHonoNetworkContext(c)
      const principal = await this.authenticateAndAuthorize(c, spec.access)
      const rawBody = await this.parseJsonBodyWithLimit(c)
      const redactedResult = await this.executeValidatedRpc(spec, routeKey, rawBody, {
        principal,
        requestId,
        signal: AbortSignal.any([
          c.req.raw.signal,
          AbortSignal.timeout(this.options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS),
        ]),
        remoteIp: networkCtx.remoteIp,
      })
      return c.json({ ok: true, requestId, result: redactedResult }, WebuiHttpStatus.OK)
    } catch (error: unknown) {
      return this.buildErrorJsonResponse(c, error, requestId)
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

  private async handleMcpAppRequest(c: WebuiHonoContext): Promise<Response> {
    const pluginId = c.req.param('pluginId')
    const pluginApps = pluginId !== undefined ? this.mcpAppsByPluginId.get(pluginId) : undefined
    if (pluginId === undefined || pluginApps === undefined || pluginApps.length === 0) {
      return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)
    }

    const prefix = `/apps/${pluginId}`
    const pathname = new URL(c.req.url).pathname
    const rawRelative = pathname.slice(prefix.length)
    const resolved = await this.resolveMcpAppAsset(pluginApps, rawRelative)
    if (resolved === 'forbidden') return c.text('Forbidden', WebuiHttpStatus.FORBIDDEN)
    if (resolved === null) return c.text('Not Found', WebuiHttpStatus.NOT_FOUND)

    const networkCtx = this.resolveHonoNetworkContext(c)
    const hostOrigin = networkCtx.effectiveHost
      ? `${networkCtx.isSecure ? 'https' : 'http'}://${networkCtx.effectiveHost}`
      : new URL(c.req.url).origin
    return new Response(new Uint8Array(resolved.bytes), {
      status: WebuiHttpStatus.OK,
      headers: {
        'Content-Type': resolveMimeType(resolved.filePath),
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': buildMcpAppCspHeader(
          pluginId,
          resolved.app.bundleMode,
          hostOrigin,
        ),
        'Cache-Control': MCP_APP_CACHE_CONTROL,
      },
    })
  }

  private async resolveMcpAppAsset(
    pluginApps: readonly RegisteredMcpApp[],
    rawRelative: string,
  ): Promise<
    | { readonly app: RegisteredMcpApp; readonly filePath: string; readonly bytes: Buffer }
    | 'forbidden'
    | null
  > {
    let hasForbidden = false
    for (const candidateApp of pluginApps) {
      const relativeSubpath = rawRelative || `/${candidateApp.entryHtml}`
      const safeFilePath = resolveSafeStaticAssetPath(
        candidateApp.registration.assetDir,
        relativeSubpath,
      )
      if (safeFilePath === null) {
        hasForbidden = true
        continue
      }
      const bytes = await readStaticFileIfRegular(safeFilePath)
      if (bytes !== null) return { app: candidateApp, filePath: safeFilePath, bytes }
    }
    return hasForbidden ? 'forbidden' : null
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

    const requestedPath = pathname === '/' ? `/${DEFAULT_SPA_ENTRY_HTML}` : pathname
    const safeAssetPath = resolveSafeStaticAssetPath(this.resolvedClientDistDir, requestedPath)
    if (safeAssetPath !== null) {
      const assetBytes = await readStaticFileIfRegular(safeAssetPath)
      if (assetBytes !== null) {
        return new Response(new Uint8Array(assetBytes), {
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

    if (path.extname(pathname).length === 0) {
      const indexBytes = await readStaticFileIfRegular(
        path.join(this.resolvedClientDistDir, DEFAULT_SPA_ENTRY_HTML),
      )
      if (indexBytes !== null) {
        return new Response(new Uint8Array(indexBytes), {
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

  private buildErrorJsonResponse(c: WebuiHonoContext, error: unknown, requestId: string): Response {
    const mapped = mapErrorToWebuiPayload(error, requestId, this.redactor)
    type ErrorStatus = (typeof WebuiHttpStatus)[keyof typeof WebuiHttpStatus]
    return c.json({ ok: false, requestId, error: mapped.payload }, mapped.httpStatus as ErrorStatus)
  }

  private async startHttpServer(host: string, port: number): Promise<void> {
    const server = createAdaptorServer({ fetch: this.app.fetch })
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
    this.resolvedBoundAddress = Object.freeze({ host, port: boundPort })
    this.authManager.setBoundHost(host)
    this.wsGatewayInstance.startHeartbeat()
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
    let pathname: string
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      socket.write(BAD_UPGRADE_REQUEST_RESPONSE)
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
      this.options.logBuffer?.queryAfter(0, DEFAULT_BASELINE_LOGS_LIMIT).items ?? []
    return {
      configRevision,
      fibers,
      bots,
      pendingApprovals,
      recentLogs,
    }
  }
}
