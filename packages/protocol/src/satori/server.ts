/**
 * Satori v1 federation server (`SatoriServer`) automatically dispatching `POST /v1/:method`
 * from `ProtocolMethods`, pushing monotonic `sn` events over `WS /v1/events` with a bounded
 * 5-minute replay ring buffer, and serving SSRF-hardened `GET /v1/proxy/:url`.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { type Context, type Disposable, ElysiaError } from '@elysia-ai/kernel'
import WebSocket, { WebSocketServer } from 'ws'
import type { Bot } from '../adapter.ts'
import { type BotStatusEvent, PROTOCOL_EVENT_NAMES, type ProtocolEventName } from '../events.ts'
import {
  isProtocolMethodName,
  type ProtocolMethodName,
  type ProtocolMethodSpec,
  ProtocolMethods,
} from '../methods.ts'
import { type ChannelTarget, validateChannelTarget } from '../target.ts'
import type { ResolvedMedia } from '../temp-media.ts'
import { createProtocolError, LoginStatus, ProtocolErrorCode } from '../universal.ts'
import {
  elysiaMessageToSatoriMessage,
  loginToSatoriLogin,
  parseSatoriXmlToElements,
  protocolEventToSatoriEvent,
} from './codec.ts'
import {
  decodeWsRawData,
  extractBearerToken,
  isConstantTimeTokenEqual,
  normalizeSatoriBasePath,
} from './shared.ts'
import {
  filterSafeSatoriProxyUrls,
  type SatoriDnsLookupFn,
  validateSatoriProxyUrl,
} from './ssrf.ts'
import {
  DEFAULT_SATORI_BASE_PATH,
  DEFAULT_SATORI_HOST,
  DEFAULT_SATORI_IDENTIFY_TIMEOUT_MS,
  DEFAULT_SATORI_MAX_BUFFERED_EVENTS,
  DEFAULT_SATORI_MAX_JSON_BODY_BYTES,
  DEFAULT_SATORI_MAX_MULTIPART_BODY_BYTES,
  DEFAULT_SATORI_MAX_PROXY_BYTES,
  DEFAULT_SATORI_MAX_WS_BUFFERED_BYTES,
  DEFAULT_SATORI_PORT,
  DEFAULT_SATORI_PROXY_TIMEOUT_MS,
  DEFAULT_SATORI_REPLAY_WINDOW_MS,
  SatoriCloseCode,
  type SatoriEvent,
  SatoriEventType,
  type SatoriFetchLike,
  type SatoriLogin,
  SatoriOpcode,
  type SatoriReadyBody,
  type SatoriSignalFrame,
} from './types.ts'

const LOGGER_SCOPE = 'protocol:satori-server'
const SERVER_EFFECT_LABEL = 'protocol.satori.server'
const V1_API_PREFIX = '/v1/'
const V1_EVENTS_SUFFIX = '/v1/events'
const V1_PROXY_PREFIX = '/v1/proxy/'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const JSON_MIME_PREFIX = 'application/json'
const MULTIPART_MIME_PREFIX = 'multipart/form-data'
const DEFAULT_BINARY_MIME = 'application/octet-stream'
const DEFAULT_UPLOAD_FILENAME = 'upload.bin'
const LOCAL_HTTP_ORIGIN = 'http://satori.local'
const BOT_KEY_DELIMITER = ':'
const HEADER_SATORI_PLATFORM = 'satori-platform'
const HEADER_X_PLATFORM = 'x-platform'
const HEADER_SATORI_USER_ID = 'satori-user-id'
const HEADER_X_SELF_ID = 'x-self-id'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_REDIRECT_MIN = 300
const HTTP_STATUS_REDIRECT_MAX = 400
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE = 415
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_UPGRADE_BAD_REQUEST = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'
const HTTP_UPGRADE_NOT_FOUND = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'

interface BufferedSatoriEvent {
  readonly sn: number
  readonly recordedAt: number
  readonly event: SatoriEvent
}

interface SatoriWsClientSession {
  readonly socket: WebSocket
  isAuthenticated: boolean
  lastSentSn: number
  identifyTimer: ReturnType<typeof setTimeout> | null
}

interface ResolvedBotHeaders {
  readonly platform: string
  readonly selfId: string
}

/**
 * Outcome returned by {@link SatoriEventRingBuffer.replayAfter}.
 */
export interface SatoriReplayResult {
  /** Ordered missed events (`sn > lastSn`), empty when caught up or out of window. */
  readonly events: readonly SatoriEvent[]
  /** `true` when `lastSn` has fallen behind the oldest retained event in the replay window. */
  readonly isGapDetected: boolean
}

/**
 * Constructor options configuring {@link SatoriServer}.
 */
export interface SatoriServerOptions {
  /** Bind address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Bind TCP port (`0` requests an ephemeral OS port; defaults to `5500`). */
  readonly port?: number
  /** Optional route prefix before `/v1/*` (defaults to `''`). */
  readonly basePath?: string
  /** Static Bearer authentication token required on HTTP and WS `IDENTIFY`. */
  readonly token?: string
  /** Optional dynamic secret resolver invoked per request/identify (preferred over static `token`). */
  readonly resolveToken?: () => string | undefined
  /** Maximum retention duration for event replay in milliseconds (defaults to `300_000`). */
  readonly replayWindowMs?: number
  /** Maximum number of events held in the replay ring (defaults to `5_000`). */
  readonly maxBufferedEvents?: number
  /** Maximum JSON body size for `POST /v1/:method` in bytes (defaults to `1 MiB`). */
  readonly maxJsonBodyBytes?: number
  /** Maximum multipart upload body size for `POST /v1/upload.create` in bytes (defaults to `16 MiB`). */
  readonly maxMultipartBodyBytes?: number
  /** Explicit URL prefixes permitted by `GET /v1/proxy/:url` in addition to online bot `proxyUrls`. */
  readonly proxyUrlAllowlist?: readonly string[]
  /** Maximum response bytes forwarded by `GET /v1/proxy/:url` (defaults to `32 MiB`). */
  readonly maxProxyBytes?: number
  /** Upstream fetch timeout for `GET /v1/proxy/:url` in milliseconds (defaults to `15_000`). */
  readonly proxyTimeoutMs?: number
  /** Slow-consumer `ws.bufferedAmount` threshold in bytes (defaults to `4 MiB`). */
  readonly maxWsBufferedBytes?: number
  /** Timeout awaiting initial `IDENTIFY` after WS upgrade in milliseconds (defaults to `10_000`). */
  readonly identifyTimeoutMs?: number
  /** Optional predicate selecting which bots/events are exposed through this server. */
  readonly botFilter?: (platform: string, botId: string) => boolean
  /** Optional injectable DNS resolver for deterministic SSRF testing. */
  readonly dnsLookup?: SatoriDnsLookupFn
  /** Optional injectable `fetch` implementation for deterministic proxy testing. */
  readonly fetchFn?: SatoriFetchLike
  /** Optional injectable clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Bounded time- and capacity-windowed Satori event ring buffer powering `IDENTIFY(sn)` replay.
 */
export class SatoriEventRingBuffer {
  private readonly replayWindowMs: number
  private readonly maxBufferedEvents: number
  private readonly now: () => number
  private readonly entries: BufferedSatoriEvent[] = []
  private sequence = 0

  /**
   * Construct a {@link SatoriEventRingBuffer}.
   *
   * @param options - Retention window, max capacity, and optional injectable clock.
   */
  constructor(
    options: {
      readonly replayWindowMs?: number
      readonly maxBufferedEvents?: number
      readonly now?: () => number
    } = {},
  ) {
    this.replayWindowMs = options.replayWindowMs ?? DEFAULT_SATORI_REPLAY_WINDOW_MS
    this.maxBufferedEvents = options.maxBufferedEvents ?? DEFAULT_SATORI_MAX_BUFFERED_EVENTS
    this.now = options.now ?? (() => Date.now())
  }

  /** Latest monotonic sequence number assigned (`0` before any event is recorded). */
  get latestSn(): number {
    return this.sequence
  }

  /** Number of non-expired events currently retained in memory. */
  get size(): number {
    this.pruneExpired()
    return this.entries.length
  }

  /**
   * Atomically allocate the next monotonic `sn`, build the event, and append it to the ring.
   *
   * @param buildEvent - Factory receiving the newly allocated `sn`.
   * @returns Newly recorded {@link SatoriEvent}.
   */
  append(buildEvent: (sn: number) => SatoriEvent): SatoriEvent {
    this.sequence += 1
    const event = buildEvent(this.sequence)
    this.entries.push({ sn: event.sn, recordedAt: this.now(), event })
    this.pruneExpired()
    return event
  }

  /**
   * Collect all retained events strictly newer than `lastSn` in ascending `sn` order.
   *
   * Reports `isGapDetected: true` with an empty event list when `lastSn` has fallen
   * outside the retention window or capacity bound.
   *
   * @param lastSn - Last sequence number processed by the reconnecting client.
   * @returns Ordered {@link SatoriReplayResult}.
   */
  replayAfter(lastSn: number): SatoriReplayResult {
    this.pruneExpired()
    if (lastSn >= this.sequence) {
      return Object.freeze({ events: Object.freeze([]), isGapDetected: false })
    }
    const oldest = this.entries[0]
    if (oldest === undefined || lastSn < oldest.sn - 1) {
      return Object.freeze({ events: Object.freeze([]), isGapDetected: true })
    }
    const missed = this.entries.filter((entry) => entry.sn > lastSn).map((entry) => entry.event)
    return Object.freeze({ events: Object.freeze(missed), isGapDetected: false })
  }

  /** Remove all buffered entries while preserving the monotonic `sequence` counter. */
  clear(): void {
    this.entries.length = 0
  }

  private pruneExpired(): void {
    const cutoff = this.now() - this.replayWindowMs
    let removeCount = 0
    while (removeCount < this.entries.length) {
      const entry = this.entries[removeCount]
      const isExpired = entry !== undefined && entry.recordedAt < cutoff
      const isOverCapacity = this.entries.length - removeCount > this.maxBufferedEvents
      if (!isExpired && !isOverCapacity) break
      removeCount += 1
    }
    if (removeCount > 0) {
      this.entries.splice(0, removeCount)
    }
  }
}

function readSingleHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

function writeJsonResponse(response: ServerResponse, statusCode: number, body: unknown): void {
  if (response.writableEnded) return
  const payload = JSON.stringify(body)
  response.writeHead(statusCode, {
    'content-type': JSON_CONTENT_TYPE,
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'x-content-type-options': 'nosniff',
  })
  response.end(payload)
}

function writeErrorResponse(
  response: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
): void {
  writeJsonResponse(response, statusCode, { code, message })
}

function resolveBotRoutingHeaders(request: IncomingMessage): ResolvedBotHeaders | string {
  const satoriPlatform = readSingleHeader(request, HEADER_SATORI_PLATFORM)?.trim()
  const legacyPlatform = readSingleHeader(request, HEADER_X_PLATFORM)?.trim()
  if (
    satoriPlatform !== undefined &&
    legacyPlatform !== undefined &&
    satoriPlatform !== legacyPlatform
  ) {
    return 'Conflicting Satori-Platform and X-Platform headers'
  }
  const satoriUserId = readSingleHeader(request, HEADER_SATORI_USER_ID)?.trim()
  const legacySelfId = readSingleHeader(request, HEADER_X_SELF_ID)?.trim()
  if (satoriUserId !== undefined && legacySelfId !== undefined && satoriUserId !== legacySelfId) {
    return 'Conflicting Satori-User-ID and X-Self-ID headers'
  }
  const platform = satoriPlatform || legacyPlatform
  const selfId = satoriUserId || legacySelfId
  if (!platform || !selfId) {
    return 'Missing required X-Platform/Satori-Platform or X-Self-ID/Satori-User-ID headers'
  }
  return { platform, selfId }
}

function readRequestBodyWithLimit(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declaredLength = Number(readSingleHeader(request, 'content-length') ?? '0')
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return Promise.reject(
      createProtocolError({
        code: ProtocolErrorCode.MEDIA_TOO_LARGE,
        message: `Request body exceeds ${maxBytes} bytes`,
        httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
      }),
    )
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let isSettled = false
    const rejectOnce = (error: Error): void => {
      if (isSettled) return
      isSettled = true
      reject(error)
    }
    request.on('data', (chunk: Buffer) => {
      if (isSettled) return
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        request.resume()
        rejectOnce(
          createProtocolError({
            code: ProtocolErrorCode.MEDIA_TOO_LARGE,
            message: `Request body exceeds ${maxBytes} bytes`,
            httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
          }),
        )
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (isSettled) return
      isSettled = true
      resolve(Buffer.concat(chunks, totalBytes))
    })
    request.on('error', (error) => rejectOnce(error))
  })
}

function parseJsonObjectBody(rawBody: Buffer): Record<string, unknown> {
  const text = rawBody.toString('utf8').trim()
  if (text.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw createProtocolError({
      code: ProtocolErrorCode.INVALID_ELEMENT,
      message: 'Malformed JSON request body',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw createProtocolError({
      code: ProtocolErrorCode.INVALID_ELEMENT,
      message: 'Request body must be a JSON object',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  return parsed as Record<string, unknown>
}

function readRequiredStringParam(params: Readonly<Record<string, unknown>>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw createProtocolError({
      code: ProtocolErrorCode.INVALID_TARGET,
      message: `Missing required string parameter "${key}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  return value
}

function buildTargetFromParams(
  platform: string,
  selfId: string,
  params: Readonly<Record<string, unknown>>,
): ChannelTarget {
  const channelId = readRequiredStringParam(params, 'channel_id')
  const isDirect = params.is_direct === true
  const rawGuildId =
    typeof params.guild_id === 'string' && params.guild_id.length > 0 ? params.guild_id : undefined
  const threadId =
    typeof params.thread_id === 'string' && params.thread_id.length > 0
      ? params.thread_id
      : undefined
  return validateChannelTarget({
    platform,
    botId: selfId,
    channelId,
    ...(isDirect || rawGuildId === undefined ? {} : { guildId: rawGuildId }),
    ...(threadId !== undefined ? { threadId } : {}),
    isDirect,
  })
}

function createProxyTooLargeError(maxBytes: number): ElysiaError {
  return createProtocolError({
    code: ProtocolErrorCode.MEDIA_TOO_LARGE,
    message: `Proxied response exceeds ${maxBytes} bytes`,
    httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
  })
}

function mergeByteChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readProxyResponseBytes(
  upstream: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const declaredLength = Number(upstream.headers.get('content-length') ?? '0')
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await upstream.body?.cancel()
    throw createProxyTooLargeError(maxBytes)
  }
  if (upstream.body === null) {
    const bytes = new Uint8Array(await upstream.arrayBuffer())
    if (bytes.byteLength > maxBytes) throw createProxyTooLargeError(maxBytes)
    return bytes
  }
  const reader = upstream.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel('proxy response size limit exceeded')
        throw createProxyTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return mergeByteChunks(chunks, totalBytes)
}

function parseRequestUrlSafely(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', LOCAL_HTTP_ORIGIN)
  } catch {
    return null
  }
}

async function parseMultipartUploadParts(
  contentType: string,
  rawBody: Buffer,
): Promise<readonly ResolvedMedia[]> {
  const syntheticRequest = new Request(LOCAL_HTTP_ORIGIN, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: new Uint8Array(rawBody),
  })
  const formData = await syntheticRequest.formData()
  const uploads: ResolvedMedia[] = []
  for (const [, value] of formData.entries()) {
    if (typeof value === 'string') continue
    const fileBytes = new Uint8Array(await value.arrayBuffer())
    const filename =
      'name' in value && typeof value.name === 'string' && value.name.length > 0
        ? value.name
        : DEFAULT_UPLOAD_FILENAME
    uploads.push({
      data: fileBytes,
      mime: value.type || DEFAULT_BINARY_MIME,
      filename,
    })
  }
  return uploads
}

function formatBotKey(platform: string, botId: string): string {
  return `${encodeURIComponent(platform)}${BOT_KEY_DELIMITER}${encodeURIComponent(botId)}`
}

/**
 * Built-in Satori v1 bidirectional federation server backed by `ctx.protocol`.
 */
export class SatoriServer {
  private readonly ctx: Context
  private readonly host: string
  private readonly port: number
  private readonly basePath: string
  private readonly resolveToken: () => string | undefined
  private readonly maxJsonBodyBytes: number
  private readonly maxMultipartBodyBytes: number
  private readonly proxyUrlAllowlist: readonly string[]
  private readonly maxProxyBytes: number
  private readonly proxyTimeoutMs: number
  private readonly maxWsBufferedBytes: number
  private readonly identifyTimeoutMs: number
  private readonly botFilter: ((platform: string, botId: string) => boolean) | undefined
  private readonly dnsLookup: SatoriDnsLookupFn | undefined
  private readonly fetchFn: SatoriFetchLike
  private readonly ringBuffer: SatoriEventRingBuffer
  private readonly clients = new Set<SatoriWsClientSession>()
  private readonly knownBotKeys = new Set<string>()
  private readonly eventDisposers: Disposable[] = []
  private httpServer: Server | null = null
  private wss: WebSocketServer | null = null
  private detachAbort: (() => void) | null = null
  private isEffectBound = false
  private stopPromise: Promise<void> | null = null
  private isStopped = false

  /**
   * Construct a {@link SatoriServer} attached to a Cordis {@link Context} with `ctx.protocol`.
   *
   * @param ctx - Owning service or plugin context.
   * @param options - Listener, authentication, replay buffer, and SSRF proxy configuration.
   */
  constructor(ctx: Context, options: SatoriServerOptions) {
    const staticToken = options.token?.trim()
    if (options.resolveToken === undefined && (!staticToken || staticToken.length === 0)) {
      throw createProtocolError({
        code: ProtocolErrorCode.INVALID_TARGET,
        message: 'SatoriServer requires a non-empty authentication token or resolveToken callback',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    this.ctx = ctx
    this.host = options.host ?? DEFAULT_SATORI_HOST
    this.port = options.port ?? DEFAULT_SATORI_PORT
    this.basePath = normalizeSatoriBasePath(options.basePath ?? DEFAULT_SATORI_BASE_PATH)
    this.resolveToken = options.resolveToken ?? (() => staticToken)
    this.maxJsonBodyBytes = options.maxJsonBodyBytes ?? DEFAULT_SATORI_MAX_JSON_BODY_BYTES
    this.maxMultipartBodyBytes =
      options.maxMultipartBodyBytes ?? DEFAULT_SATORI_MAX_MULTIPART_BODY_BYTES
    this.proxyUrlAllowlist = filterSafeSatoriProxyUrls(options.proxyUrlAllowlist ?? [])
    this.maxProxyBytes = options.maxProxyBytes ?? DEFAULT_SATORI_MAX_PROXY_BYTES
    this.proxyTimeoutMs = options.proxyTimeoutMs ?? DEFAULT_SATORI_PROXY_TIMEOUT_MS
    this.maxWsBufferedBytes = options.maxWsBufferedBytes ?? DEFAULT_SATORI_MAX_WS_BUFFERED_BYTES
    this.identifyTimeoutMs = options.identifyTimeoutMs ?? DEFAULT_SATORI_IDENTIFY_TIMEOUT_MS
    this.botFilter = options.botFilter
    this.dnsLookup = options.dnsLookup
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.ringBuffer = new SatoriEventRingBuffer({
      replayWindowMs: options.replayWindowMs,
      maxBufferedEvents: options.maxBufferedEvents,
      now: options.now,
    })
  }

  /** Actual TCP port bound by the HTTP/WS listener, or `null` when stopped. */
  get listeningPort(): number | null {
    const address = this.httpServer?.address()
    if (address === null || address === undefined || typeof address === 'string') return null
    return (address as AddressInfo).port
  }

  /** Full HTTP base URL (`http://<host>:<port><basePath>`) when listening, or `null`. */
  get endpointUrl(): string | null {
    const port = this.listeningPort
    if (port === null) return null
    const hostSegment = this.host.includes(':') ? `[${this.host}]` : this.host
    return `http://${hostSegment}:${port}${this.basePath}`
  }

  /** Latest monotonic sequence number assigned to any emitted Satori event. */
  get latestSn(): number {
    return this.ringBuffer.latestSn
  }

  /** Number of currently connected WebSocket clients (authenticated and pending identify). */
  get activeClientCount(): number {
    return this.clients.size
  }

  /**
   * Bind the HTTP/WS listener (supporting dynamic port `0`), subscribe explicitly to
   * all 7 `PROTOCOL_EVENT_NAMES`, and register automatic `ctx.effect` teardown.
   *
   * @param signal - Optional external lifecycle abort signal.
   */
  async start(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    if (this.httpServer !== null) return
    this.isStopped = false
    this.stopPromise = null

    if (signal !== undefined) {
      const onAbort = (): void => {
        void this.stop()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.detachAbort = () => signal.removeEventListener('abort', onAbort)
    }

    const wss = new WebSocketServer({ noServer: true })
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response).catch((error: unknown) => {
        this.writeDispatchError(response, error)
      })
    })
    server.on('upgrade', (request, socket, head) => {
      this.handleWsUpgrade(wss, request, socket, head)
    })
    this.wss = wss
    this.httpServer = server

    try {
      await this.listenServer(server)
    } catch (error: unknown) {
      await this.stop()
      throw error
    }
    this.seedKnownBots()
    this.subscribeProtocolEvents()
    this.bindEffectTeardown()

    if (this.isStopped || signal?.aborted) {
      await this.stop()
    }
  }

  /**
   * Gracefully disconnect all WebSocket clients, detach protocol listeners, and close
   * the HTTP/WS server. Safe to invoke multiple times.
   */
  stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.isStopped = true
    this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async listenServer(server: Server): Promise<void> {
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
      server.listen(this.port, this.host)
    })
  }

  private bindEffectTeardown(): void {
    if (this.isEffectBound) return
    this.isEffectBound = true
    this.ctx.effect(() => {
      return async () => {
        await this.stop()
      }
    }, SERVER_EFFECT_LABEL)
  }

  private async performStop(): Promise<void> {
    this.detachAbort?.()
    this.detachAbort = null
    for (const dispose of this.eventDisposers) {
      dispose()
    }
    this.eventDisposers.length = 0

    for (const session of [...this.clients]) {
      this.closeClientSession(session, SatoriCloseCode.NORMAL, 'server stopping')
    }
    this.clients.clear()

    const activeWss = this.wss
    this.wss = null
    if (activeWss !== null) {
      await new Promise<void>((resolve) => activeWss.close(() => resolve()))
    }
    const activeHttp = this.httpServer
    this.httpServer = null
    if (activeHttp !== null) {
      activeHttp.closeAllConnections?.()
      await new Promise<void>((resolve) => activeHttp.close(() => resolve()))
    }
  }

  private isBotIncluded(platform: string, botId: string): boolean {
    return this.botFilter === undefined || this.botFilter(platform, botId)
  }

  private seedKnownBots(): void {
    this.knownBotKeys.clear()
    for (const bot of this.ctx.protocol.listBots()) {
      if (this.isBotIncluded(bot.platform, bot.botId)) {
        this.knownBotKeys.add(formatBotKey(bot.platform, bot.botId))
      }
    }
  }

  private subscribeProtocolEvents(): void {
    // Explicit enumeration of all 7 protocol events (Cordis v4 forbids wildcard ctx.on('*')).
    for (const eventName of PROTOCOL_EVENT_NAMES) {
      const dispose = this.ctx.on(eventName, (payload: unknown) => {
        this.handleProtocolEvent(eventName, payload as BotStatusEvent)
      })
      this.eventDisposers.push(dispose)
    }
  }

  private handleProtocolEvent(eventName: ProtocolEventName, payload: BotStatusEvent): void {
    if (this.isStopped || !this.isBotIncluded(payload.platform, payload.botId)) return
    const safeProxyUrls = this.collectSafeAdvertisedProxyUrls()
    const { login, loginEventType } = this.resolveEventLogin(eventName, payload, safeProxyUrls)
    const satoriEvent = this.ringBuffer.append((sn) =>
      protocolEventToSatoriEvent({
        sn,
        eventName,
        payload,
        login,
        loginEventType,
      }),
    )
    this.broadcastEvent(satoriEvent)
  }

  private resolveEventLogin(
    eventName: ProtocolEventName,
    payload: BotStatusEvent,
    safeProxyUrls: readonly string[],
  ): {
    readonly login: SatoriLogin
    readonly loginEventType?:
      | typeof SatoriEventType.LOGIN_ADDED
      | typeof SatoriEventType.LOGIN_UPDATED
      | typeof SatoriEventType.LOGIN_REMOVED
  } {
    const botKey = formatBotKey(payload.platform, payload.botId)
    const activeBot = this.ctx.protocol.getBot(payload.platform, payload.botId)
    const baseLogin =
      eventName === 'protocol/bot-status'
        ? payload.login
        : (activeBot?.toLogin() ?? {
            platform: payload.platform,
            botId: payload.botId,
            selfId: payload.botId,
            status: LoginStatus.ONLINE,
            features: [],
            updatedAt: payload.timestamp,
          })
    const wireLogin = loginToSatoriLogin(baseLogin, safeProxyUrls)
    if (eventName !== 'protocol/bot-status') {
      return { login: wireLogin }
    }
    if (activeBot === undefined && payload.status === LoginStatus.OFFLINE) {
      this.knownBotKeys.delete(botKey)
      return { login: wireLogin, loginEventType: SatoriEventType.LOGIN_REMOVED }
    }
    if (!this.knownBotKeys.has(botKey)) {
      this.knownBotKeys.add(botKey)
      return { login: wireLogin, loginEventType: SatoriEventType.LOGIN_ADDED }
    }
    return { login: wireLogin, loginEventType: SatoriEventType.LOGIN_UPDATED }
  }

  private collectSafeAdvertisedProxyUrls(): readonly string[] {
    const candidates: string[] = [...this.proxyUrlAllowlist]
    for (const bot of this.ctx.protocol.listBots()) {
      if (!this.isBotIncluded(bot.platform, bot.botId)) continue
      const proxyUrls = bot.toLogin().proxyUrls
      if (proxyUrls !== undefined) candidates.push(...proxyUrls)
    }
    return filterSafeSatoriProxyUrls(candidates)
  }

  private isTokenAuthorized(candidate: string | undefined): boolean {
    const expected = this.resolveToken()?.trim()
    if (!expected || candidate === undefined || candidate.length === 0) return false
    return isConstantTimeTokenEqual(candidate, expected)
  }

  private handleWsUpgrade(
    wss: WebSocketServer,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const parsedUrl = parseRequestUrlSafely(request.url)
    if (parsedUrl === null) {
      socket.write(HTTP_UPGRADE_BAD_REQUEST)
      socket.destroy()
      return
    }
    if (parsedUrl.pathname !== `${this.basePath}${V1_EVENTS_SUFFIX}`) {
      socket.write(HTTP_UPGRADE_NOT_FOUND)
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      this.attachWsClient(ws)
    })
  }

  private attachWsClient(socket: WebSocket): void {
    const session: SatoriWsClientSession = {
      socket,
      isAuthenticated: false,
      lastSentSn: 0,
      identifyTimer: null,
    }
    session.identifyTimer = setTimeout(() => {
      if (!session.isAuthenticated) {
        this.closeClientSession(session, SatoriCloseCode.UNAUTHORIZED, 'identify timeout')
      }
    }, this.identifyTimeoutMs)
    session.identifyTimer.unref?.()
    this.clients.add(session)

    socket.on('message', (rawData) => {
      this.handleWsClientMessage(session, rawData)
    })
    socket.on('close', () => {
      if (session.identifyTimer !== null) clearTimeout(session.identifyTimer)
      session.identifyTimer = null
      this.clients.delete(session)
    })
    socket.on('error', () => {
      this.ctx.logger(LOGGER_SCOPE).warn('satori server websocket client error')
    })
  }

  private handleWsClientMessage(session: SatoriWsClientSession, rawData: unknown): void {
    const text = decodeWsRawData(rawData)
    if (text === null) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      this.closeClientSession(session, SatoriCloseCode.UNAUTHORIZED, 'invalid signal frame')
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const frame = parsed as Partial<SatoriSignalFrame>

    if (frame.op === SatoriOpcode.IDENTIFY) {
      if (!session.isAuthenticated) {
        this.handleIdentifyFrame(session, frame.body)
      }
      return
    }
    if (!session.isAuthenticated) {
      this.closeClientSession(session, SatoriCloseCode.UNAUTHORIZED, 'identify required')
      return
    }
    if (frame.op === SatoriOpcode.PING) {
      this.sendWsFrame(session, { op: SatoriOpcode.PONG })
    }
  }

  private handleIdentifyFrame(session: SatoriWsClientSession, body: unknown): void {
    const identify =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as { readonly token?: unknown; readonly sn?: unknown })
        : {}
    const candidateToken = typeof identify.token === 'string' ? identify.token : undefined
    if (!this.isTokenAuthorized(candidateToken)) {
      this.closeClientSession(session, SatoriCloseCode.UNAUTHORIZED, 'unauthorized')
      return
    }
    if (session.identifyTimer !== null) {
      clearTimeout(session.identifyTimer)
      session.identifyTimer = null
    }

    const safeProxyUrls = this.collectSafeAdvertisedProxyUrls()
    const logins = this.ctx.protocol
      .listBots()
      .filter((bot) => this.isBotIncluded(bot.platform, bot.botId))
      .map((bot) => loginToSatoriLogin(bot.toLogin(), safeProxyUrls))
    const readyBody: SatoriReadyBody = {
      logins,
      proxy_urls: safeProxyUrls,
      proxyUrls: safeProxyUrls,
    }
    session.isAuthenticated = true
    this.sendWsFrame(session, { op: SatoriOpcode.READY, body: readyBody })
    this.replayMissedEvents(session, identify.sn)
  }

  private replayMissedEvents(session: SatoriWsClientSession, requestedSn: unknown): void {
    if (typeof requestedSn !== 'number' || !Number.isInteger(requestedSn) || requestedSn < 0) {
      session.lastSentSn = this.ringBuffer.latestSn
      return
    }
    const replay = this.ringBuffer.replayAfter(requestedSn)
    if (replay.isGapDetected) {
      this.ctx
        .logger(LOGGER_SCOPE)
        .warn(
          { requestedSn, latestSn: this.ringBuffer.latestSn },
          'requested Satori sn fell outside replay window; delivering READY snapshot only',
        )
      session.lastSentSn = this.ringBuffer.latestSn
      return
    }
    for (const missedEvent of replay.events) {
      if (session.socket.readyState !== WebSocket.OPEN) return
      session.lastSentSn = missedEvent.sn
      this.sendWsFrame(session, { op: SatoriOpcode.EVENT, body: missedEvent })
    }
    session.lastSentSn = Math.max(session.lastSentSn, this.ringBuffer.latestSn)
  }

  private broadcastEvent(event: SatoriEvent): void {
    for (const session of [...this.clients]) {
      if (!session.isAuthenticated || session.socket.readyState !== WebSocket.OPEN) continue
      if (event.sn <= session.lastSentSn) continue
      if (session.socket.bufferedAmount > this.maxWsBufferedBytes) {
        this.closeClientSession(session, SatoriCloseCode.SLOW_CONSUMER, 'slow consumer')
        continue
      }
      session.lastSentSn = event.sn
      this.sendWsFrame(session, { op: SatoriOpcode.EVENT, body: event })
    }
  }

  private sendWsFrame(session: SatoriWsClientSession, frame: SatoriSignalFrame): void {
    if (session.socket.readyState !== WebSocket.OPEN) return
    session.socket.send(JSON.stringify(frame))
  }

  private closeClientSession(session: SatoriWsClientSession, code: number, reason: string): void {
    if (session.identifyTimer !== null) {
      clearTimeout(session.identifyTimer)
      session.identifyTimer = null
    }
    this.clients.delete(session)
    if (session.socket.readyState === WebSocket.OPEN) {
      session.socket.close(code, reason)
    } else if (session.socket.readyState === WebSocket.CONNECTING) {
      session.socket.terminate()
    }
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const parsedUrl = parseRequestUrlSafely(request.url)
    if (parsedUrl === null) {
      writeErrorResponse(
        response,
        HTTP_STATUS_BAD_REQUEST,
        'SATORI_INVALID_URL',
        'Malformed request URL',
      )
      return
    }
    const pathname = parsedUrl.pathname
    const proxyPrefix = `${this.basePath}${V1_PROXY_PREFIX}`
    if (pathname.startsWith(proxyPrefix)) {
      const rawEncoded = pathname.slice(proxyPrefix.length)
      const hasRawQuery = parsedUrl.search.length > 0 && !/%3f/i.test(rawEncoded)
      const targetSegment = hasRawQuery ? `${rawEncoded}${parsedUrl.search}` : rawEncoded
      await this.handleProxyRequest(request, response, targetSegment)
      return
    }
    const apiPrefix = `${this.basePath}${V1_API_PREFIX}`
    if (pathname.startsWith(apiPrefix)) {
      await this.handleMethodRequest(request, response, pathname.slice(apiPrefix.length))
      return
    }
    writeErrorResponse(response, HTTP_STATUS_NOT_FOUND, 'SATORI_NOT_FOUND', 'Route not found')
  }

  private async handleMethodRequest(
    request: IncomingMessage,
    response: ServerResponse,
    methodName: string,
  ): Promise<void> {
    if (request.method !== 'POST') {
      writeErrorResponse(
        response,
        HTTP_STATUS_METHOD_NOT_ALLOWED,
        'SATORI_METHOD_NOT_ALLOWED',
        'Satori API endpoints require HTTP POST',
      )
      return
    }
    const token = extractBearerToken(readSingleHeader(request, 'authorization'))
    if (!this.isTokenAuthorized(token)) {
      writeErrorResponse(response, HTTP_STATUS_UNAUTHORIZED, 'SATORI_UNAUTHORIZED', 'Unauthorized')
      return
    }
    if (!isProtocolMethodName(methodName)) {
      writeErrorResponse(
        response,
        HTTP_STATUS_NOT_FOUND,
        'SATORI_METHOD_NOT_FOUND',
        `Unknown Satori protocol method "${methodName}"`,
      )
      return
    }
    const botHeaders = resolveBotRoutingHeaders(request)
    if (typeof botHeaders === 'string') {
      writeErrorResponse(response, HTTP_STATUS_BAD_REQUEST, 'SATORI_INVALID_HEADERS', botHeaders)
      return
    }
    await this.executeAuthorizedMethod(request, response, methodName, botHeaders)
  }

  private async executeAuthorizedMethod(
    request: IncomingMessage,
    response: ServerResponse,
    methodName: ProtocolMethodName,
    headers: ResolvedBotHeaders,
  ): Promise<void> {
    const spec: ProtocolMethodSpec = ProtocolMethods[methodName]
    const rawContentType = readSingleHeader(request, 'content-type') ?? ''
    const loweredType = rawContentType.toLowerCase()
    const isMultipart = loweredType.startsWith(MULTIPART_MIME_PREFIX)
    const isJson = loweredType.startsWith(JSON_MIME_PREFIX)
    const isAllowedType = spec.multipart === true ? isMultipart || isJson : isJson
    if (!isAllowedType) {
      writeErrorResponse(
        response,
        HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE,
        'SATORI_UNSUPPORTED_MEDIA_TYPE',
        spec.multipart === true
          ? 'Expected multipart/form-data or application/json Content-Type'
          : 'Expected application/json Content-Type',
      )
      return
    }

    const bot = this.resolveTargetBotForMethod(response, methodName, headers)
    if (bot === null) return

    const controller = new AbortController()
    response.once('close', () => {
      if (!response.writableEnded) controller.abort()
    })
    try {
      const limit = isMultipart ? this.maxMultipartBodyBytes : this.maxJsonBodyBytes
      const rawBody = await readRequestBodyWithLimit(request, limit)
      const result = await this.dispatchBotMethod(
        bot,
        methodName,
        rawContentType,
        isMultipart,
        rawBody,
        controller.signal,
      )
      writeJsonResponse(response, HTTP_STATUS_OK, result)
    } catch (error: unknown) {
      this.writeDispatchError(response, error)
    }
  }

  private resolveTargetBotForMethod(
    response: ServerResponse,
    methodName: ProtocolMethodName,
    headers: ResolvedBotHeaders,
  ): Bot | null {
    if (!this.isBotIncluded(headers.platform, headers.selfId)) {
      writeErrorResponse(
        response,
        HTTP_STATUS_SERVICE_UNAVAILABLE,
        ProtocolErrorCode.BOT_OFFLINE,
        `Bot ${headers.platform}:${headers.selfId} is unavailable`,
      )
      return null
    }
    const bot = this.ctx.protocol.getBot(headers.platform, headers.selfId)
    if (bot === undefined || (methodName !== 'login.get' && bot.status !== LoginStatus.ONLINE)) {
      writeErrorResponse(
        response,
        HTTP_STATUS_SERVICE_UNAVAILABLE,
        ProtocolErrorCode.BOT_OFFLINE,
        `Bot ${headers.platform}:${headers.selfId} is offline or unregistered`,
      )
      return null
    }
    if (methodName !== 'login.get' && !bot.features.includes(methodName)) {
      writeErrorResponse(
        response,
        HTTP_STATUS_NOT_IMPLEMENTED,
        ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
        `Bot ${headers.platform}:${headers.selfId} does not support "${methodName}"`,
      )
      return null
    }
    return bot
  }

  private async dispatchBotMethod(
    bot: Bot,
    methodName: ProtocolMethodName,
    rawContentType: string,
    isMultipart: boolean,
    rawBody: Buffer,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (methodName === 'login.get') {
      return loginToSatoriLogin(bot.toLogin(), this.collectSafeAdvertisedProxyUrls())
    }
    if (methodName === 'upload.create') {
      return this.dispatchUploadCreate(bot, rawContentType, isMultipart, rawBody, signal)
    }
    const params = parseJsonObjectBody(rawBody)
    if (methodName === 'message.create') {
      return this.dispatchMessageCreate(bot, params, signal)
    }
    if (methodName === 'message.update') {
      const target = buildTargetFromParams(bot.platform, bot.botId, params)
      const messageId = readRequiredStringParam(params, 'message_id')
      const content = typeof params.content === 'string' ? params.content : ''
      await bot.editMessage(target, messageId, parseSatoriXmlToElements(content), { signal })
      return {}
    }
    if (methodName === 'message.delete') {
      const target = buildTargetFromParams(bot.platform, bot.botId, params)
      const messageId = readRequiredStringParam(params, 'message_id')
      await bot.deleteMessage(target, messageId, { signal })
      return {}
    }
    return this.dispatchDynamicProtocolMethod(bot, methodName, params, signal)
  }

  private async dispatchMessageCreate(
    bot: Bot,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const target = buildTargetFromParams(bot.platform, bot.botId, params)
    if (typeof params.content !== 'string') {
      throw createProtocolError({
        code: ProtocolErrorCode.INVALID_ELEMENT,
        message: 'message.create requires a string "content" field',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    const elements = parseSatoriXmlToElements(params.content)
    const quoteMessageId =
      typeof params.quote_id === 'string' && params.quote_id.length > 0
        ? params.quote_id
        : undefined
    const sentMessages = await bot.createMessage(target, elements, { signal, quoteMessageId })
    return sentMessages.map((msg) => ({
      ...elysiaMessageToSatoriMessage(msg),
      content: msg.elements.length > 0 ? elysiaMessageToSatoriMessage(msg).content : params.content,
    }))
  }

  private async dispatchUploadCreate(
    bot: Bot,
    rawContentType: string,
    isMultipart: boolean,
    rawBody: Buffer,
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const parts = isMultipart
      ? await parseMultipartUploadParts(rawContentType, rawBody)
      : this.parseJsonUploadPart(rawBody)
    if (parts.length === 0) {
      throw createProtocolError({
        code: ProtocolErrorCode.INVALID_ELEMENT,
        message: 'upload.create requires at least one binary file part',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    const urls: string[] = []
    for (const part of parts) {
      urls.push(await bot.uploadMedia(part, { signal }))
    }
    return urls
  }

  private parseJsonUploadPart(rawBody: Buffer): readonly ResolvedMedia[] {
    const params = parseJsonObjectBody(rawBody)
    const rawBase64 = readRequiredStringParam(params, 'data')
    const filename =
      typeof params.filename === 'string' && params.filename.length > 0
        ? params.filename
        : DEFAULT_UPLOAD_FILENAME
    const mime =
      typeof params.mime === 'string' && params.mime.length > 0 ? params.mime : DEFAULT_BINARY_MIME
    return [{ data: new Uint8Array(Buffer.from(rawBase64, 'base64')), filename, mime }]
  }

  private async dispatchDynamicProtocolMethod(
    bot: Bot,
    methodName: ProtocolMethodName,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const spec = ProtocolMethods[methodName]
    const botRecord = bot as unknown as Record<string, unknown>
    const methodFn = botRecord[spec.botMethod]
    if (typeof methodFn !== 'function') {
      throw createProtocolError({
        code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
        message: `Bot ${bot.platform}:${bot.botId} does not implement "${spec.botMethod}"`,
        httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
      })
    }
    const output: unknown = await (
      methodFn as (
        args: Readonly<Record<string, unknown>>,
        options: { readonly signal: AbortSignal },
      ) => Promise<unknown>
    ).call(bot, params, { signal })
    return output ?? {}
  }

  private async handleProxyRequest(
    request: IncomingMessage,
    response: ServerResponse,
    encodedTarget: string,
  ): Promise<void> {
    if (request.method !== 'GET') {
      writeErrorResponse(
        response,
        HTTP_STATUS_METHOD_NOT_ALLOWED,
        'SATORI_METHOD_NOT_ALLOWED',
        'Proxy endpoint requires HTTP GET',
      )
      return
    }
    const token = extractBearerToken(readSingleHeader(request, 'authorization'))
    if (!this.isTokenAuthorized(token)) {
      writeErrorResponse(response, HTTP_STATUS_UNAUTHORIZED, 'SATORI_UNAUTHORIZED', 'Unauthorized')
      return
    }
    let decodedUrl: string
    try {
      decodedUrl = decodeURIComponent(encodedTarget)
    } catch {
      writeErrorResponse(
        response,
        HTTP_STATUS_BAD_REQUEST,
        'SATORI_INVALID_PROXY_URL',
        'Malformed percent-encoding in proxy URL',
      )
      return
    }
    await this.executeProxyFetch(response, decodedUrl)
  }

  private async isUpstreamProxyStatusAllowed(
    response: ServerResponse,
    upstream: Response,
  ): Promise<boolean> {
    const isRedirect =
      upstream.type === 'opaqueredirect' ||
      (upstream.status >= HTTP_STATUS_REDIRECT_MIN && upstream.status < HTTP_STATUS_REDIRECT_MAX)
    if (isRedirect) {
      await upstream.body?.cancel()
      writeErrorResponse(
        response,
        HTTP_STATUS_FORBIDDEN,
        ProtocolErrorCode.INVALID_MEDIA_URI,
        'Blocked Satori proxy URL: upstream HTTP redirects are forbidden',
      )
      return false
    }
    if (!upstream.ok) {
      await upstream.body?.cancel()
      writeErrorResponse(
        response,
        HTTP_STATUS_BAD_GATEWAY,
        ProtocolErrorCode.UPSTREAM_FAILED,
        `Upstream media server returned HTTP ${upstream.status}`,
      )
      return false
    }
    return true
  }

  private async executeProxyFetch(response: ServerResponse, decodedUrl: string): Promise<void> {
    const allowlist = this.collectSafeAdvertisedProxyUrls()
    const signal = AbortSignal.timeout(this.proxyTimeoutMs)
    try {
      const validatedUrl = await validateSatoriProxyUrl(decodedUrl, {
        allowlist,
        dnsLookup: this.dnsLookup,
      })
      // Never follow 3xx redirects so upstream cannot pivot to private/metadata IPs.
      const upstream = await this.fetchFn(validatedUrl, {
        method: 'GET',
        redirect: 'manual',
        signal,
      })
      if (!(await this.isUpstreamProxyStatusAllowed(response, upstream))) return
      const bytes = await readProxyResponseBytes(upstream, this.maxProxyBytes, signal)
      const contentType = upstream.headers.get('content-type') || DEFAULT_BINARY_MIME
      response.writeHead(HTTP_STATUS_OK, {
        'content-type': contentType,
        'content-length': bytes.byteLength,
        'x-content-type-options': 'nosniff',
      })
      response.end(Buffer.from(bytes))
    } catch (error: unknown) {
      this.writeDispatchError(response, error)
    }
  }

  private writeDispatchError(response: ServerResponse, error: unknown): void {
    if (error instanceof ElysiaError) {
      writeErrorResponse(response, error.httpStatus, error.code, error.message)
      return
    }
    this.ctx.logger(LOGGER_SCOPE).error({ err: error }, 'satori server request failed')
    writeErrorResponse(
      response,
      HTTP_STATUS_INTERNAL_ERROR,
      ProtocolErrorCode.UPSTREAM_FAILED,
      'Internal Satori server error',
    )
  }
}
