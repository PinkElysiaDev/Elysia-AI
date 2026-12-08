/**
 * WebSocket JSON-RPC 2.0 client for `elysia-live2d-executor`.
 *
 * Implements Bearer handshake authentication, strict `system.hello` protocol/role and
 * capability negotiation (`protocolVersion === 1 && role === 'live2d-executor'`),
 * 30s `system.ping` heartbeats with reconnect after 2 consecutive failures, 5s default RPC
 * timeout with `AbortSignal` cancellation, fire-and-forget one-way notifications for
 * `live2d.lipSync`, and inbound dispatch for `window.moved`, `live2d.stageChanged`, and
 * `executor.error`.
 */

import { type CancellableOptions, isPlainRecord } from '@elysia-ai/kernel'
import WebSocket, { type RawData } from 'ws'
import {
  createLive2dError,
  DEFAULT_LIVE2D_HOST,
  formatLive2dErrorMessage,
  Live2dErrorCode,
  type Live2dExecutorErrorEvent,
  type Live2dStageChangedEvent,
  Live2dStageConfig,
  Live2dTransformConfig,
  type Live2dWindowMovedEvent,
  MAX_WINDOW_COORD,
  MAX_WINDOW_HEIGHT,
  MAX_WINDOW_WIDTH,
  MIN_WINDOW_COORD,
  MIN_WINDOW_SIZE,
} from './config.ts'

/** JSON-RPC protocol version identifier. */
export const JSONRPC_VERSION = '2.0' as const

/** Expected protocol version negotiated via `system.hello`. */
export const LIVE2D_EXPECTED_PROTOCOL_VERSION = 1

/** Expected executor role string negotiated via `system.hello`. */
export const LIVE2D_EXPECTED_EXECUTOR_ROLE = 'live2d-executor' as const

/** Default per-request RPC timeout in milliseconds (`5s` per `63-plugin-live2d.md` §3.1). */
export const DEFAULT_LIVE2D_RPC_TIMEOUT_MS = 5_000

/** Default WebSocket open + `system.hello` handshake timeout in milliseconds (`5s`). */
export const DEFAULT_LIVE2D_HANDSHAKE_TIMEOUT_MS = 5_000

/** Default periodic `system.ping` heartbeat interval in milliseconds (`30s`). */
export const DEFAULT_LIVE2D_HEARTBEAT_INTERVAL_MS = 30_000

/** Default per-ping response timeout in milliseconds (`5s`). */
export const DEFAULT_LIVE2D_HEARTBEAT_TIMEOUT_MS = 5_000

/** Default graceful `system.shutdown` timeout in milliseconds (`2s`). */
export const DEFAULT_LIVE2D_SHUTDOWN_TIMEOUT_MS = 2_000

/** Consecutive `system.ping` failures required before declaring the transport lost (`2`). */
export const MAX_LIVE2D_PING_FAILURES = 2

const BEARER_HEADER_PREFIX = 'Bearer '
const WS_URL_PREFIX = 'ws://'
const WS_NORMAL_CLOSE_CODE = 1_000
const WS_HEARTBEAT_CLOSE_CODE = 4_001
const WS_HANDSHAKE_FAILED_CLOSE_CODE = 4_002

const STAGE_KEYS = [
  'windX',
  'windY',
  'gravityX',
  'gravityY',
  'physicsSpeed',
  'bgMode',
  'bgColor',
  'bgAlpha',
  'bgImage',
  'fpsOverlay',
] as const

const TRANSFORM_KEYS = ['scale', 'offsetX', 'offsetY'] as const

const PartialStageSchema = Live2dStageConfig.partial()
const PartialTransformSchema = Live2dTransformConfig.partial()

/**
 * All 17 outbound JSON-RPC 2.0 methods exposed by `native/live2d-executor` (`as const`).
 */
export const Live2dRpcMethod = {
  SYSTEM_HELLO: 'system.hello',
  SYSTEM_PING: 'system.ping',
  SYSTEM_SHUTDOWN: 'system.shutdown',
  LIVE2D_LOAD: 'live2d.load',
  LIVE2D_STATUS: 'live2d.status',
  LIVE2D_LIST: 'live2d.list',
  LIVE2D_LOAD_EXTRA: 'live2d.loadExtra',
  LIVE2D_EXPRESSION: 'live2d.expression',
  LIVE2D_RESET_EXPRESSION: 'live2d.resetExpression',
  LIVE2D_MOTION: 'live2d.motion',
  LIVE2D_LIP_SYNC: 'live2d.lipSync',
  LIVE2D_TRANSFORM: 'live2d.transform',
  LIVE2D_SET_STAGE: 'live2d.setStage',
  WINDOW_APPLY: 'window.apply',
  LIVE2D_LOCK: 'live2d.lock',
  DISPLAY_SHOW: 'display.show',
  LIVE2D_SET_ENV: 'live2d.setEnv',
} as const

/** Union of all outbound {@link Live2dRpcMethod} string literals. */
export type Live2dRpcMethod = (typeof Live2dRpcMethod)[keyof typeof Live2dRpcMethod]

/**
 * Inbound JSON-RPC 2.0 notification methods emitted by `elysia-live2d-executor` (`as const`).
 */
export const Live2dNotificationMethod = {
  STAGE_CHANGED: 'live2d.stageChanged',
  WINDOW_MOVED: 'window.moved',
  EXECUTOR_ERROR: 'executor.error',
} as const

/** Union of inbound {@link Live2dNotificationMethod} string literals. */
export type Live2dNotificationMethod =
  (typeof Live2dNotificationMethod)[keyof typeof Live2dNotificationMethod]

/**
 * Validated metadata returned by `system.hello` during Live2D executor capability negotiation.
 */
export interface Live2dHelloInfo {
  /** Protocol version (strictly `1`). */
  readonly protocolVersion: typeof LIVE2D_EXPECTED_PROTOCOL_VERSION
  /** Executor role identifier (strictly `'live2d-executor'`). */
  readonly role: typeof LIVE2D_EXPECTED_EXECUTOR_ROLE
  /** Optional operating system platform tag (`win32`, `darwin`, `linux`). */
  readonly platform?: string
  /** Optional rendering backend identifier (e.g. `d3d11`, `metal`, `opengl`, `stub-headless`). */
  readonly backend?: string
  /** Capability feature flags negotiated with the executor. */
  readonly features: readonly string[]
}

/**
 * Inbound notification and lifecycle callbacks consumed by {@link Live2dRpcClient}.
 */
export interface Live2dRpcNotificationHandlers {
  /** Invoked when the executor emits `window.moved`. */
  readonly onWindowMoved?: (event: Live2dWindowMovedEvent) => void
  /** Invoked when the executor emits `live2d.stageChanged`. */
  readonly onStageChanged?: (event: Live2dStageChangedEvent) => void
  /** Invoked when the executor emits `executor.error`. */
  readonly onExecutorError?: (event: Live2dExecutorErrorEvent) => void
  /** Invoked when an established connection drops or fails heartbeats. */
  readonly onDisconnect?: (reason: string) => void
  /** Invoked when an inbound frame fails JSON-RPC or notification schema validation. */
  readonly onProtocolWarning?: (
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) => void
}

/**
 * Construction options for {@link Live2dRpcClient}.
 */
export interface Live2dRpcClientOptions {
  /** Loopback host address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Loopback TCP port where `elysia-live2d-executor` listens. */
  readonly port: number
  /** Optional Bearer token sent in the `Authorization` WS handshake header. */
  readonly token?: string
  /** Default per-call RPC timeout in milliseconds (defaults to `5000`). */
  readonly rpcTimeoutMs?: number
  /** WebSocket open + `system.hello` handshake timeout in milliseconds (defaults to `5000`). */
  readonly handshakeTimeoutMs?: number
  /** Periodic `system.ping` heartbeat interval in milliseconds (defaults to `30000`). */
  readonly heartbeatIntervalMs?: number
  /** Per-ping timeout in milliseconds (defaults to `5000`). */
  readonly heartbeatTimeoutMs?: number
  /** Consecutive ping failures before triggering disconnect (defaults to `2`). */
  readonly maxConsecutivePingFailures?: number
  /** Inbound notification and lifecycle callbacks. */
  readonly handlers?: Live2dRpcNotificationHandlers
}

interface PendingRpcEntry {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly detachAbort: (() => void) | null
}

function decodeRawSocketData(rawData: RawData): string {
  if (typeof rawData === 'string') return rawData
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8')
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8')
  return Buffer.from(rawData).toString('utf8')
}

function validateTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw createLive2dError({
      code: Live2dErrorCode.INVALID_ARGUMENT,
      message: 'Live2D RPC timeoutMs must be a positive finite number',
      details: { timeoutMs },
    })
  }
  return timeoutMs
}

function closeSocketSafely(socket: WebSocket, closeCode: number): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(closeCode)
    return
  }
  if (socket.readyState === WebSocket.CONNECTING) {
    // Prevent unhandled async error emitted by `ws` when terminating a connecting socket.
    socket.once('error', () => {})
    socket.terminate()
  }
}

function readOptionalBoundedInt(rawValue: unknown, min: number, max: number): number | undefined {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return undefined
  const rounded = Math.round(rawValue)
  return rounded >= min && rounded <= max ? rounded : undefined
}

function pickKnownFields(
  source: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (source[key] !== undefined) picked[key] = source[key]
  }
  return picked
}

function parseWindowMovedParams(
  params: Readonly<Record<string, unknown>>,
): Live2dWindowMovedEvent | null {
  const x = readOptionalBoundedInt(params.x, MIN_WINDOW_COORD, MAX_WINDOW_COORD)
  const y = readOptionalBoundedInt(params.y, MIN_WINDOW_COORD, MAX_WINDOW_COORD)
  const width = readOptionalBoundedInt(params.width, MIN_WINDOW_SIZE, MAX_WINDOW_WIDTH)
  const height = readOptionalBoundedInt(params.height, MIN_WINDOW_SIZE, MAX_WINDOW_HEIGHT)
  if (x === undefined && y === undefined && width === undefined && height === undefined) {
    return null
  }
  return Object.freeze({
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  })
}

function parseStageChangedParams(
  params: Readonly<Record<string, unknown>>,
): Live2dStageChangedEvent | null {
  const stageSource = isPlainRecord(params.stage) ? params.stage : params
  const transformSource = isPlainRecord(params.transform) ? params.transform : params
  const rawStage = pickKnownFields(stageSource, STAGE_KEYS)
  const rawTransform = pickKnownFields(transformSource, TRANSFORM_KEYS)

  const parsedStage =
    Object.keys(rawStage).length > 0 ? PartialStageSchema.safeParse(rawStage) : null
  const parsedTransform =
    Object.keys(rawTransform).length > 0 ? PartialTransformSchema.safeParse(rawTransform) : null

  const stage = parsedStage?.success ? Object.freeze(parsedStage.data) : undefined
  const transform = parsedTransform?.success ? Object.freeze(parsedTransform.data) : undefined
  if (stage === undefined && transform === undefined) return null

  return Object.freeze({
    ...(stage !== undefined ? { stage } : {}),
    ...(transform !== undefined ? { transform } : {}),
  })
}

function parseExecutorErrorParams(
  params: Readonly<Record<string, unknown>>,
): Live2dExecutorErrorEvent | null {
  if (typeof params.message !== 'string' || params.message.length === 0) return null
  const code =
    typeof params.code === 'string' || typeof params.code === 'number' ? params.code : undefined
  return Object.freeze({
    ...(code !== undefined ? { code } : {}),
    message: params.message,
    isFatal: params.fatal === true,
  })
}

/**
 * Parse and strictly verify a `system.hello` payload returned by `elysia-live2d-executor`.
 *
 * @param payload - Raw JSON-RPC `result` returned by `system.hello`.
 * @returns Validated {@link Live2dHelloInfo} with negotiated `features`.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_HANDSHAKE_FAILED` on version or role mismatch.
 */
export function parseLive2dHelloResult(payload: unknown): Live2dHelloInfo {
  if (!isPlainRecord(payload)) {
    throw createLive2dError({
      code: Live2dErrorCode.HANDSHAKE_FAILED,
      message: 'Live2D executor system.hello returned a non-object result',
    })
  }

  const protocolVersion = payload.protocolVersion
  const role = payload.role
  if (
    protocolVersion !== LIVE2D_EXPECTED_PROTOCOL_VERSION ||
    role !== LIVE2D_EXPECTED_EXECUTOR_ROLE
  ) {
    throw createLive2dError({
      code: Live2dErrorCode.HANDSHAKE_FAILED,
      message: `Live2D system.hello mismatch: expected protocolVersion=${String(LIVE2D_EXPECTED_PROTOCOL_VERSION)} and role="${LIVE2D_EXPECTED_EXECUTOR_ROLE}"`,
      details: { protocolVersion, role },
    })
  }

  const features = Array.isArray(payload.features)
    ? payload.features.filter((entry): entry is string => typeof entry === 'string')
    : []
  const platform = typeof payload.platform === 'string' ? payload.platform : undefined
  const backend = typeof payload.backend === 'string' ? payload.backend : undefined
  return Object.freeze({
    protocolVersion: LIVE2D_EXPECTED_PROTOCOL_VERSION,
    role: LIVE2D_EXPECTED_EXECUTOR_ROLE,
    ...(platform !== undefined ? { platform } : {}),
    ...(backend !== undefined ? { backend } : {}),
    features: Object.freeze(features),
  })
}

/**
 * WebSocket JSON-RPC 2.0 client managing authenticated sessions, capability handshake,
 * request correlation, timeouts/cancellation, heartbeats, one-way notifications, and
 * inbound executor notifications.
 */
export class Live2dRpcClient {
  private readonly host: string
  private readonly port: number
  private readonly token: string | undefined
  private readonly rpcTimeoutMs: number
  private readonly handshakeTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly maxConsecutivePingFailures: number
  private readonly handlers: Live2dRpcNotificationHandlers

  private socket: WebSocket | null = null
  private connectionEpoch = 0
  private nextRequestId = 1
  private isReady = false
  private currentHelloInfo: Live2dHelloInfo | null = null
  private consecutivePingFailures = 0
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingRequests = new Map<number, PendingRpcEntry>()

  /**
   * Construct a new {@link Live2dRpcClient}.
   *
   * @param options - Endpoint, Bearer token, timeout/heartbeat settings, and inbound handlers.
   */
  constructor(options: Live2dRpcClientOptions) {
    this.host = options.host ?? DEFAULT_LIVE2D_HOST
    this.port = options.port
    this.token = options.token
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_LIVE2D_RPC_TIMEOUT_MS
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_LIVE2D_HANDSHAKE_TIMEOUT_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_LIVE2D_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_LIVE2D_HEARTBEAT_TIMEOUT_MS
    this.maxConsecutivePingFailures = options.maxConsecutivePingFailures ?? MAX_LIVE2D_PING_FAILURES
    this.handlers = options.handlers ?? {}
  }

  /** Whether the client has completed `system.hello` and holds an open WebSocket session. */
  get isConnected(): boolean {
    return this.isReady && this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }

  /** Latest verified `system.hello` metadata, or `null` when disconnected. */
  get helloInfo(): Live2dHelloInfo | null {
    return this.currentHelloInfo
  }

  /** Number of currently in-flight JSON-RPC requests awaiting responses. */
  get pendingRequestCount(): number {
    return this.pendingRequests.size
  }

  /**
   * Open an authenticated WebSocket session, verify `system.hello`, and start heartbeats.
   *
   * @param signal - Optional cancellation signal aborting the connection attempt.
   * @returns Validated {@link Live2dHelloInfo}.
   * @throws {ElysiaError} On handshake auth failure, protocol mismatch, timeout, or abort.
   */
  async connect(signal?: AbortSignal): Promise<Live2dHelloInfo> {
    if (signal?.aborted) {
      throw createLive2dError({
        code: Live2dErrorCode.RPC_ABORTED,
        message: 'Live2D executor connection aborted before dial',
        cause: signal.reason,
      })
    }

    this.closeSilently()
    const epoch = ++this.connectionEpoch
    const socket = this.createSocket()
    this.socket = socket

    try {
      await this.awaitSocketOpen(socket, signal)
      this.attachActiveSocketHandlers(socket, epoch)
      const rawHello = await this.sendRpcOverSocket(
        socket,
        Live2dRpcMethod.SYSTEM_HELLO,
        {},
        { timeoutMs: this.handshakeTimeoutMs, signal },
      )
      const hello = parseLive2dHelloResult(rawHello)
      if (epoch !== this.connectionEpoch) {
        throw createLive2dError({
          code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
          message: 'Live2D executor connection superseded during handshake',
        })
      }

      this.isReady = true
      this.currentHelloInfo = hello
      this.consecutivePingFailures = 0
      this.scheduleNextHeartbeat(epoch)
      return hello
    } catch (error: unknown) {
      if (epoch === this.connectionEpoch) {
        this.teardownSocket(socket, WS_HANDSHAKE_FAILED_CLOSE_CODE)
      }
      throw error
    }
  }

  /** Close the active WebSocket session, cancel heartbeats, and reject all pending requests. */
  disconnect(): void {
    this.closeSilently()
  }

  /**
   * Send a JSON-RPC 2.0 request to the connected Live2D executor and await its response.
   *
   * @typeParam TResult - Expected JSON-RPC `result` shape.
   * @param method - JSON-RPC method name from {@link Live2dRpcMethod}.
   * @param params - Optional parameter record.
   * @param options - Optional timeout and cancellation signal.
   * @returns Resolved JSON-RPC `result` payload.
   */
  call<TResult = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: CancellableOptions,
  ): Promise<TResult> {
    if (options?.signal?.aborted) {
      return Promise.reject(
        createLive2dError({
          code: Live2dErrorCode.RPC_ABORTED,
          message: `Live2D RPC "${method}" aborted before dispatch`,
          details: { method },
          cause: options.signal.reason,
        }),
      )
    }

    const timeoutMs = validateTimeoutMs(options?.timeoutMs ?? this.rpcTimeoutMs)
    const activeSocket = this.socket
    if (!this.isReady || activeSocket === null || activeSocket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        createLive2dError({
          code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
          message: `Cannot invoke "${method}": Live2D executor is not connected`,
          details: { method },
        }),
      )
    }

    return this.sendRpcOverSocket<TResult>(activeSocket, method, params, {
      timeoutMs,
      signal: options?.signal,
    })
  }

  /**
   * Send a fire-and-forget JSON-RPC 2.0 notification without an `id` field (e.g. 30Hz `live2d.lipSync`).
   *
   * Drops silently when the transport is offline so high-frequency lip-sync never queues up.
   *
   * @param method - JSON-RPC notification method name.
   * @param params - Optional notification parameter object.
   */
  sendNotification(method: string, params?: Readonly<Record<string, unknown>>): void {
    const activeSocket = this.socket
    if (!this.isReady || activeSocket === null || activeSocket.readyState !== WebSocket.OPEN) {
      return
    }
    const frame =
      params !== undefined
        ? { jsonrpc: JSONRPC_VERSION, method, params }
        : { jsonrpc: JSONRPC_VERSION, method }
    try {
      activeSocket.send(JSON.stringify(frame))
    } catch (error: unknown) {
      this.handlers.onProtocolWarning?.(`Failed to send Live2D notification "${method}"`, {
        error: formatLive2dErrorMessage(error),
      })
    }
  }

  /**
   * Request graceful shutdown from the native Live2D executor via `system.shutdown`.
   *
   * @param timeoutMs - Maximum wait duration in milliseconds (defaults to `2000`).
   */
  async requestShutdown(timeoutMs: number = DEFAULT_LIVE2D_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    await this.call(Live2dRpcMethod.SYSTEM_SHUTDOWN, {}, { timeoutMs })
  }

  private createSocket(): WebSocket {
    const endpointUrl = `${WS_URL_PREFIX}${this.host}:${String(this.port)}`
    if (this.token !== undefined && this.token.length > 0) {
      return new WebSocket(endpointUrl, {
        headers: { Authorization: `${BEARER_HEADER_PREFIX}${this.token}` },
      })
    }
    return new WebSocket(endpointUrl)
  }

  private createHandshakeError(message: string, cause?: unknown, closeCode?: number): Error {
    return createLive2dError({
      code: Live2dErrorCode.HANDSHAKE_FAILED,
      message,
      ...(closeCode !== undefined ? { details: { closeCode } } : {}),
      ...(cause !== undefined ? { cause } : {}),
    })
  }

  private createOpenTimeoutError(): Error {
    return createLive2dError({
      code: Live2dErrorCode.RPC_TIMEOUT,
      message: `Live2D WebSocket open timed out after ${String(this.handshakeTimeoutMs)}ms`,
    })
  }

  private createOpenAbortError(cause: unknown): Error {
    return createLive2dError({
      code: Live2dErrorCode.RPC_ABORTED,
      message: 'Live2D WebSocket connection aborted',
      cause,
    })
  }

  private awaitSocketOpen(socket: WebSocket, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolveOpen, rejectOpen) => {
      let isSettled = false
      const settle = (error?: unknown): void => {
        if (isSettled) return
        isSettled = true
        clearTimeout(openTimer)
        socket.off('open', onOpen)
        socket.off('error', onError)
        socket.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
        if (error !== undefined) rejectOpen(error)
        else resolveOpen()
      }

      const onOpen = (): void => settle()
      const onError = (error: Error): void =>
        settle(
          this.createHandshakeError(`Live2D WebSocket handshake failed: ${error.message}`, error),
        )
      const onClose = (code: number): void =>
        settle(
          this.createHandshakeError(
            `Live2D WebSocket closed before handshake (${String(code)})`,
            undefined,
            code,
          ),
        )
      const onAbort = (): void => settle(this.createOpenAbortError(signal?.reason))
      const openTimer = setTimeout(
        () => settle(this.createOpenTimeoutError()),
        this.handshakeTimeoutMs,
      )

      socket.on('open', onOpen)
      socket.on('error', onError)
      socket.on('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private attachActiveSocketHandlers(socket: WebSocket, epoch: number): void {
    socket.on('message', (rawData: RawData) => {
      if (epoch !== this.connectionEpoch) return
      this.processInboundFrame(decodeRawSocketData(rawData))
    })

    socket.on('error', (error: Error) => {
      if (epoch !== this.connectionEpoch) return
      this.handlers.onProtocolWarning?.('Live2D executor socket error', { error: error.message })
    })

    socket.on('close', (code: number, reasonBuffer: Buffer) => {
      if (epoch !== this.connectionEpoch) return
      const reasonText = reasonBuffer.toString('utf8')
      const detail =
        reasonText.length > 0
          ? `Socket closed (${String(code)}): ${reasonText}`
          : `Socket closed (${String(code)})`
      this.processTransportLoss(detail)
    })
  }

  private registerPendingRequest<TResult>(
    requestId: number,
    method: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    resolveCall: (value: TResult) => void,
    rejectCall: (reason: unknown) => void,
  ): void {
    const timer = setTimeout(() => {
      this.takePendingRequest(requestId)?.reject(
        createLive2dError({
          code: Live2dErrorCode.RPC_TIMEOUT,
          message: `Live2D RPC "${method}" timed out after ${String(timeoutMs)}ms`,
          details: { method, timeoutMs },
        }),
      )
    }, timeoutMs)

    let detachAbort: (() => void) | null = null
    if (signal !== undefined) {
      const onAbort = (): void => {
        this.takePendingRequest(requestId)?.reject(
          createLive2dError({
            code: Live2dErrorCode.RPC_ABORTED,
            message: `Live2D RPC "${method}" aborted while in flight`,
            details: { method },
            cause: signal.reason,
          }),
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      detachAbort = () => {
        signal.removeEventListener('abort', onAbort)
      }
    }

    this.pendingRequests.set(requestId, {
      method,
      resolve: resolveCall as (value: unknown) => void,
      reject: rejectCall,
      timer,
      detachAbort,
    })
  }

  private sendRpcOverSocket<TResult>(
    socket: WebSocket,
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<TResult> {
    const requestId = this.nextRequestId++
    const frame =
      params !== undefined
        ? { jsonrpc: JSONRPC_VERSION, id: requestId, method, params }
        : { jsonrpc: JSONRPC_VERSION, id: requestId, method }

    return new Promise<TResult>((resolveCall, rejectCall) => {
      this.registerPendingRequest(
        requestId,
        method,
        options.timeoutMs,
        options.signal,
        resolveCall,
        rejectCall,
      )

      try {
        socket.send(JSON.stringify(frame))
      } catch (error: unknown) {
        this.takePendingRequest(requestId)?.reject(
          createLive2dError({
            code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
            message: `Failed to send Live2D RPC "${method}": ${formatLive2dErrorMessage(error)}`,
            details: { method },
            cause: error,
          }),
        )
      }
    })
  }

  private processInboundFrame(rawText: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (error: unknown) {
      this.handlers.onProtocolWarning?.('Received malformed JSON frame from Live2D executor', {
        error: formatLive2dErrorMessage(error),
      })
      return
    }

    if (!isPlainRecord(parsed) || parsed.jsonrpc !== JSONRPC_VERSION) {
      this.handlers.onProtocolWarning?.('Ignored non-JSON-RPC 2.0 frame from Live2D executor')
      return
    }

    if (typeof parsed.id === 'number') {
      this.processRpcResponse(parsed.id, parsed)
      return
    }
    if (typeof parsed.method === 'string') {
      this.dispatchNotification(parsed.method, parsed.params)
    }
  }

  private processRpcResponse(requestId: number, frame: Readonly<Record<string, unknown>>): void {
    const entry = this.takePendingRequest(requestId)
    if (entry === undefined) return

    if (isPlainRecord(frame.error)) {
      const rpcCode = typeof frame.error.code === 'number' ? frame.error.code : undefined
      const rpcMessage =
        typeof frame.error.message === 'string'
          ? frame.error.message
          : `Remote error in "${entry.method}"`
      entry.reject(
        createLive2dError({
          code: Live2dErrorCode.RPC_REMOTE_ERROR,
          message: rpcMessage,
          details: {
            method: entry.method,
            ...(rpcCode !== undefined ? { rpcCode } : {}),
            ...(frame.error.data !== undefined ? { rpcData: frame.error.data } : {}),
          },
        }),
      )
      return
    }

    entry.resolve(frame.result)
  }

  private dispatchNotification(method: string, params: unknown): void {
    if (!isPlainRecord(params)) {
      this.handlers.onProtocolWarning?.('Ignored Live2D notification with non-object params', {
        method,
      })
      return
    }

    if (method === Live2dNotificationMethod.WINDOW_MOVED) {
      const moved = parseWindowMovedParams(params)
      if (moved !== null) this.handlers.onWindowMoved?.(moved)
      return
    }
    if (method === Live2dNotificationMethod.STAGE_CHANGED) {
      const changed = parseStageChangedParams(params)
      if (changed !== null) this.handlers.onStageChanged?.(changed)
      return
    }
    if (method === Live2dNotificationMethod.EXECUTOR_ERROR) {
      const errEvent = parseExecutorErrorParams(params)
      if (errEvent !== null) this.handlers.onExecutorError?.(errEvent)
    }
  }

  private scheduleNextHeartbeat(epoch: number): void {
    this.clearHeartbeatTimer()
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      void this.runHeartbeatPing(epoch)
    }, this.heartbeatIntervalMs)
  }

  private async runHeartbeatPing(epoch: number): Promise<void> {
    try {
      await this.call(Live2dRpcMethod.SYSTEM_PING, {}, { timeoutMs: this.heartbeatTimeoutMs })
      if (epoch !== this.connectionEpoch) return
      this.consecutivePingFailures = 0
      this.scheduleNextHeartbeat(epoch)
    } catch (error: unknown) {
      if (epoch !== this.connectionEpoch) return
      this.consecutivePingFailures += 1
      if (this.consecutivePingFailures >= this.maxConsecutivePingFailures) {
        this.processTransportLoss(
          `Heartbeat system.ping failed ${String(this.consecutivePingFailures)} consecutive times: ${formatLive2dErrorMessage(error)}`,
          WS_HEARTBEAT_CLOSE_CODE,
        )
        return
      }
      this.scheduleNextHeartbeat(epoch)
    }
  }

  private processTransportLoss(reason: string, closeCode: number = WS_NORMAL_CLOSE_CODE): void {
    const isPreviouslyReady = this.isReady
    const activeSocket = this.socket
    this.connectionEpoch += 1
    this.teardownSocket(activeSocket, closeCode)
    if (isPreviouslyReady) {
      this.handlers.onDisconnect?.(reason)
    }
  }

  private closeSilently(): void {
    this.connectionEpoch += 1
    this.teardownSocket(this.socket, WS_NORMAL_CLOSE_CODE)
  }

  private teardownSocket(socket: WebSocket | null, closeCode: number): void {
    this.clearHeartbeatTimer()
    this.isReady = false
    this.currentHelloInfo = null
    this.consecutivePingFailures = 0
    this.socket = null
    this.rejectAllPending('Live2D executor WebSocket disconnected')
    if (socket !== null) closeSocketSafely(socket, closeCode)
  }

  private takePendingRequest(requestId: number): PendingRpcEntry | undefined {
    const entry = this.pendingRequests.get(requestId)
    if (entry === undefined) return undefined
    this.pendingRequests.delete(requestId)
    clearTimeout(entry.timer)
    entry.detachAbort?.()
    return entry
  }

  private rejectAllPending(reason: string): void {
    const entries = [...this.pendingRequests.values()]
    this.pendingRequests.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.detachAbort?.()
      entry.reject(
        createLive2dError({
          code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
          message: `Live2D RPC "${entry.method}" cancelled: ${reason}`,
          details: { method: entry.method },
        }),
      )
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer === null) return
    clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = null
  }
}
