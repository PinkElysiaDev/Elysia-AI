/**
 * Base platform adapter (`Adapter`), reconnect-hardened WebSocket client base
 * (`WsClientAdapter` with explicit `ws` headers and `connectionId` epoch fencing),
 * URL credential redaction, and abstract `Bot` base class.
 */

import { randomUUID } from 'node:crypto'
import type { CancellableOptions, Context, ElysiaError } from '@elysia-ai/kernel'
import WebSocket from 'ws'
import type { Fragment } from './elements.ts'
import type { MessageEncoder } from './encoder.ts'
import type { SendOptions, SendResult } from './events.ts'
import { detectBotFeatures, type ProtocolMethodName } from './methods.ts'
import type { BotCapabilities, ChannelTarget } from './target.ts'
import type { ResolvedMedia } from './temp-media.ts'
import {
  ChannelType,
  createProtocolError,
  type Login,
  LoginStatus,
  type Message,
  ProtocolErrorCode,
  type User,
} from './universal.ts'

const URL_REDACTED_MARKER = '***'
const INVALID_URL_REDACTED = '[INVALID_URL_REDACTED]'
const SENSITIVE_QUERY_PARAM_PATTERN = /token|secret|key|auth|pass/i
const WS_NORMAL_CLOSE_CODE = 1000
const WS_HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000
const WS_STOPPING_CLOSE_REASON = 'adapter stopping'
const WS_STALE_CLOSE_REASON = 'stale connection'
const WS_SUPERSEDED_CLOSE_REASON = 'superseded connection'
const WS_HEARTBEAT_TIMEOUT_CLOSE_REASON = 'heartbeat timeout'
const MIN_RECONNECT_DELAY_MS = 200
const BACKOFF_EXPONENT_BASE = 2
const JITTER_CENTER_SCALE = 2
const ADAPTER_LOGGER_PREFIX = 'adapter:'
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const BOT_STATUS_EVENT_NAME = 'protocol/bot-status' as const
const BASE_MESSAGE_CREATE_METHOD: ProtocolMethodName = 'message.create'

/**
 * Exponential backoff, stability reset, fatal close-code, and heartbeat policy
 * governing {@link WsClientAdapter} reconnections.
 */
export interface WsReconnectPolicy {
  /** Initial reconnect delay in milliseconds before exponential growth. */
  readonly baseDelayMs: number
  /** Upper ceiling on reconnect backoff delay in milliseconds. */
  readonly maxDelayMs: number
  /** Symmetric random jitter fraction applied to backoff delays (`0..1`). */
  readonly jitterRatio: number
  /** Continuous uptime in milliseconds after which the retry attempt counter resets to `0`. */
  readonly stableResetMs: number
  /** WebSocket close codes treated as fatal auth/config errors that halt auto-reconnect. */
  readonly fatalCloseCodes: readonly number[]
  /** Heartbeat probe interval in milliseconds (`<= 0` disables the base heartbeat watchdog). */
  readonly heartbeatIntervalMs: number
  /** Maximum wait for a heartbeat acknowledgement in milliseconds (`<= 0` disables). */
  readonly heartbeatTimeoutMs: number
}

/**
 * Default production reconnect policy shared across {@link WsClientAdapter} subclasses.
 */
export const DefaultWsReconnectPolicy: WsReconnectPolicy = Object.freeze({
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  jitterRatio: 0.25,
  stableResetMs: 30_000,
  fatalCloseCodes: Object.freeze([4001, 4003, 4004]),
  heartbeatIntervalMs: 15_000,
  heartbeatTimeoutMs: 10_000,
})

/**
 * Handshake parameters produced by {@link WsClientAdapter.prepareSocket}.
 */
export interface PreparedSocket {
  /** Target `ws://` or `wss://` endpoint URL. */
  readonly url: string
  /** Optional WebSocket subprotocols negotiated during handshake. */
  readonly protocols?: readonly string[]
  /** Optional custom HTTP upgrade headers (forwarded via Node `ws` library). */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Redact embedded credentials and sensitive query parameters (`token`, `secret`,
 * `key`, `auth`, `pass`) from a URL so secrets never appear in structured logs.
 *
 * @param rawUrl - Candidate connection URL.
 * @returns Sanitized URL string safe for logging.
 */
export function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username.length > 0) parsed.username = URL_REDACTED_MARKER
    if (parsed.password.length > 0) parsed.password = URL_REDACTED_MARKER
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_PATTERN.test(key)) {
        parsed.searchParams.set(key, URL_REDACTED_MARKER)
      }
    }
    return parsed.toString()
  } catch {
    return INVALID_URL_REDACTED
  }
}

/**
 * Abstract platform connection adapter managed by `ctx.protocol.registerAdapter()`.
 */
export abstract class Adapter {
  /** Canonical platform identifier (e.g. `'onebot'`, `'telegram'`, `'discord'`). */
  abstract readonly platform: string

  protected readonly ctx: Context
  protected readonly bots = new Set<Bot>()

  /**
   * Construct a new {@link Adapter} bound to a plugin {@link Context}.
   *
   * @param ctx - Owning adapter plugin Cordis context.
   */
  constructor(ctx: Context) {
    this.ctx = ctx
  }

  /** Establish transport connectivity and run until aborted or stopped. */
  abstract start(signal: AbortSignal): Promise<void>

  /** Gracefully stop transport activity, timers, and open handles. */
  abstract stop(): Promise<void>
}

/**
 * Reconnect-hardened WebSocket client base built explicitly on the Node `ws` package.
 *
 * Guarantees:
 * - Forwards custom HTTP handshake `headers` (avoiding global WHATWG `WebSocket` stripping).
 * - Uses a monotonically increasing `connectionId` epoch fence so delayed events from
 *   previous sockets can never corrupt or close a newer connection.
 * - Applies exponential backoff with jitter and halts on `fatalCloseCodes`.
 * - Runs a configurable heartbeat watchdog (`heartbeatIntervalMs` / `heartbeatTimeoutMs`)
 *   with customizable probe and acknowledgement hooks.
 * - Isolates synchronous and asynchronous subclass callback errors from crashing the process.
 * - Redacts URL credentials before emitting any log record.
 */
export abstract class WsClientAdapter extends Adapter {
  private connectionId = 0
  private attempt = 0
  private socket: WebSocket | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  #watchdogIntervalTimer: ReturnType<typeof setInterval> | null = null
  #watchdogTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private isStopped = false
  private detachAbortListener: (() => void) | null = null

  protected readonly policy: WsReconnectPolicy

  /**
   * Whether inbound `message` frames also satisfy a pending heartbeat timeout.
   *
   * Disabled (`false`) by default so stalled peers that stop acknowledging heartbeats
   * are detected reliably; subclasses may override to `true` for traffic-based liveness.
   */
  protected readonly shouldRefreshHeartbeatOnMessage: boolean = false

  /**
   * Construct a {@link WsClientAdapter} with optional reconnect policy overrides.
   *
   * @param ctx - Owning adapter plugin Cordis context.
   * @param policy - Optional overrides merged onto {@link DefaultWsReconnectPolicy}.
   */
  constructor(ctx: Context, policy?: Partial<WsReconnectPolicy>) {
    super(ctx)
    this.policy = Object.freeze({ ...DefaultWsReconnectPolicy, ...policy })
  }

  /** Monotonically increasing active connection epoch identifier. */
  get currentConnectionId(): number {
    return this.connectionId
  }

  /** Resolve connection URL, optional subprotocols, and HTTP handshake headers. */
  protected abstract prepareSocket(signal: AbortSignal): Promise<PreparedSocket>

  /** Invoked when the active socket epoch finishes its WebSocket handshake. */
  protected abstract onOpen(socket: WebSocket, connectionId: number): void | Promise<void>

  /** Invoked for each inbound frame belonging to the active socket epoch. */
  protected abstract onMessage(data: unknown, connectionId: number): void | Promise<void>

  /** Optional hook invoked when the active socket epoch closes. */
  protected onClose(_code: number, _reason: string, _connectionId: number): void {}

  /**
   * Emit a heartbeat probe for the active socket epoch.
   *
   * Defaults to a Node `ws` RFC 6455 `ping` control frame; subclasses with application-level
   * heartbeats may override this method and call {@link markHeartbeatAlive} upon acknowledgement.
   *
   * @param ws - Active WebSocket instance.
   * @param _connectionId - Monotonic connection epoch identifier.
   */
  protected sendHeartbeat(ws: WebSocket, _connectionId: number): void {
    if (ws.readyState !== WebSocket.OPEN) return
    ws.ping()
  }

  /**
   * Acknowledge heartbeat liveness for `connectionId`, clearing any pending timeout timer.
   *
   * Invoked automatically on inbound WebSocket `pong` control frames (and optionally on inbound
   * messages when {@link shouldRefreshHeartbeatOnMessage} is `true`).
   *
   * @param connectionId - Monotonic connection epoch identifier.
   */
  protected markHeartbeatAlive(connectionId: number): void {
    if (!this.isCurrentConnection(connectionId)) return
    this.#clearWatchdogTimeoutTimer()
  }

  /**
   * Instantiate the underlying `ws` {@link WebSocket} carrying custom HTTP headers.
   * Subclasses or test doubles may override this seam to inject synthetic sockets.
   *
   * @param prepared - Prepared URL, subprotocols, and headers.
   * @returns Newly created `ws` client socket.
   */
  protected createSocket(prepared: PreparedSocket): WebSocket {
    const clientOptions =
      prepared.headers !== undefined ? { headers: { ...prepared.headers } } : undefined
    if (prepared.protocols !== undefined && prepared.protocols.length > 0) {
      return new WebSocket(prepared.url, [...prepared.protocols], clientOptions)
    }
    return new WebSocket(prepared.url, clientOptions)
  }

  /**
   * Start dialing and maintaining the WebSocket connection until `signal` aborts or `stop()` runs.
   *
   * @param signal - Lifecycle cancellation signal.
   */
  override async start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    this.isStopped = false
    this.bindAbortSignal(signal)
    await this.dial(signal)
  }

  /**
   * Permanently halt reconnect timers, bump the `connectionId` fence, and close the active socket.
   */
  override async stop(): Promise<void> {
    this.isStopped = true
    // Bump connectionId before closing so any in-flight async prepareSocket or delayed close is ignored.
    this.connectionId += 1
    this.clearTimers()
    this.unbindAbortSignal()
    this.closeActiveSocket(WS_NORMAL_CLOSE_CODE, WS_STOPPING_CLOSE_REASON)
  }

  private closeActiveSocket(code: number, reason: string): void {
    const activeSocket = this.socket
    this.socket = null
    if (
      activeSocket !== null &&
      (activeSocket.readyState === WebSocket.OPEN ||
        activeSocket.readyState === WebSocket.CONNECTING)
    ) {
      activeSocket.close(code, reason)
    }
  }

  private bindAbortSignal(signal: AbortSignal): void {
    this.unbindAbortSignal()
    const onAbort = (): void => {
      void this.stop()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.detachAbortListener = () => {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private unbindAbortSignal(): void {
    this.detachAbortListener?.()
    this.detachAbortListener = null
  }

  private isCurrentConnection(connId: number): boolean {
    return connId === this.connectionId && !this.isStopped
  }

  private async dial(signal: AbortSignal): Promise<void> {
    if (this.isStopped || signal.aborted) return
    const logger = this.ctx.logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)
    const connId = ++this.connectionId
    this.clearTimers()
    this.closeActiveSocket(WS_NORMAL_CLOSE_CODE, WS_SUPERSEDED_CLOSE_REASON)

    let prepared: PreparedSocket
    try {
      prepared = await this.prepareSocket(signal)
    } catch (error: unknown) {
      if (connId !== this.connectionId || this.isStopped || signal.aborted) return
      logger.warn(
        { err: error, attempt: this.attempt },
        'prepareSocket failed, scheduling reconnect',
      )
      this.scheduleReconnect(signal)
      return
    }

    if (!this.isCurrentConnection(connId) || signal.aborted) return
    const safeUrl = redactUrlCredentials(prepared.url)
    logger.info({ url: safeUrl, connectionId: connId }, 'connecting websocket')

    let ws: WebSocket
    try {
      ws = this.createSocket(prepared)
    } catch (error: unknown) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeErrorMessage = rawMessage.replaceAll(prepared.url, safeUrl)
      logger.warn(
        {
          errorMessage: safeErrorMessage,
          url: safeUrl,
          connectionId: connId,
          attempt: this.attempt,
        },
        'createSocket failed, scheduling reconnect',
      )
      this.scheduleReconnect(signal)
      return
    }

    this.socket = ws
    this.attachSocketHandlers(ws, connId, safeUrl, signal)
  }

  private attachSocketHandlers(
    ws: WebSocket,
    connId: number,
    safeUrl: string,
    signal: AbortSignal,
  ): void {
    const logger = this.ctx.logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)

    ws.addEventListener('open', () => {
      this.handleSocketOpen(ws, connId)
    })

    ws.addEventListener('message', (event) => {
      if (!this.isCurrentConnection(connId)) return
      if (this.shouldRefreshHeartbeatOnMessage) {
        this.markHeartbeatAlive(connId)
      }
      this.#runGuardedHandler(connId, 'onMessage', () => this.onMessage(event.data, connId))
    })

    ws.on('pong', () => {
      this.markHeartbeatAlive(connId)
    })

    ws.addEventListener('close', (event) => {
      this.handleSocketClose(event.code, event.reason, connId, safeUrl, signal)
    })

    ws.addEventListener('error', () => {
      if (!this.isCurrentConnection(connId)) return
      logger.warn({ url: safeUrl, connectionId: connId }, 'websocket transport error')
    })
  }

  #runGuardedHandler(
    connId: number,
    handlerName: string,
    handler: () => void | Promise<void>,
  ): void {
    const logger = this.ctx.logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)
    void Promise.resolve()
      .then(() => {
        if (!this.isCurrentConnection(connId)) return
        return handler()
      })
      .catch((error: unknown) => {
        logger.error({ err: error, connectionId: connId }, `${handlerName} handler error`)
      })
  }

  private handleSocketOpen(ws: WebSocket, connId: number): void {
    if (!this.isCurrentConnection(connId)) {
      ws.close(WS_NORMAL_CLOSE_CODE, WS_STALE_CLOSE_REASON)
      return
    }
    this.stableTimer = setTimeout(() => {
      if (connId === this.connectionId) {
        this.attempt = 0
      }
    }, this.policy.stableResetMs)
    this.stableTimer.unref?.()

    this.#startHeartbeatWatchdog(ws, connId)
    this.#runGuardedHandler(connId, 'onOpen', () => this.onOpen(ws, connId))
  }

  private handleSocketClose(
    code: number,
    reason: string,
    connId: number,
    safeUrl: string,
    signal: AbortSignal,
  ): void {
    // Stale connection fence: ignore delayed close events from superseded sockets.
    if (connId !== this.connectionId) return
    this.clearTimers()
    this.socket = null

    try {
      this.onClose(code, reason, connId)
    } catch (error: unknown) {
      this.ctx
        .logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)
        .error({ err: error, code, reason, connectionId: connId }, 'onClose handler error')
    }

    if (this.isStopped || signal.aborted) return
    if (this.policy.fatalCloseCodes.includes(code)) {
      this.ctx
        .logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)
        .error(
          { code, reason, url: safeUrl, connectionId: connId },
          'fatal websocket close code received, auto-reconnect halted',
        )
      return
    }
    this.scheduleReconnect(signal)
  }

  #isWatchdogEnabled(): boolean {
    const { heartbeatIntervalMs, heartbeatTimeoutMs } = this.policy
    return (
      Number.isFinite(heartbeatIntervalMs) &&
      heartbeatIntervalMs > 0 &&
      Number.isFinite(heartbeatTimeoutMs) &&
      heartbeatTimeoutMs > 0
    )
  }

  #startHeartbeatWatchdog(ws: WebSocket, connId: number): void {
    this.#clearWatchdogTimers()
    if (!this.#isWatchdogEnabled()) return

    this.#watchdogIntervalTimer = setInterval(() => {
      this.#runWatchdogProbe(ws, connId)
    }, this.policy.heartbeatIntervalMs)
    this.#watchdogIntervalTimer.unref?.()
  }

  #runWatchdogProbe(ws: WebSocket, connId: number): void {
    if (!this.isCurrentConnection(connId) || ws.readyState !== WebSocket.OPEN) {
      this.#clearWatchdogTimers()
      return
    }
    this.#armWatchdogTimeout(ws, connId)
    try {
      this.sendHeartbeat(ws, connId)
    } catch (error: unknown) {
      this.#closeUnhealthySocket(
        ws,
        connId,
        'sendHeartbeat failed; closing socket to reconnect',
        error,
      )
    }
  }

  #armWatchdogTimeout(ws: WebSocket, connId: number): void {
    // Keep an already-armed timeout active so shorter probe intervals never reset the deadline.
    if (this.#watchdogTimeoutTimer !== null) return
    this.#watchdogTimeoutTimer = setTimeout(() => {
      this.#watchdogTimeoutTimer = null
      this.#closeUnhealthySocket(
        ws,
        connId,
        'websocket heartbeat timeout; closing socket to reconnect',
      )
    }, this.policy.heartbeatTimeoutMs)
    this.#watchdogTimeoutTimer.unref?.()
  }

  #closeUnhealthySocket(ws: WebSocket, connId: number, logMessage: string, error?: unknown): void {
    if (!this.isCurrentConnection(connId)) return
    this.#clearWatchdogTimers()
    const logPayload =
      error !== undefined ? { err: error, connectionId: connId } : { connectionId: connId }
    this.ctx.logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`).warn(logPayload, logMessage)
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(WS_HEARTBEAT_TIMEOUT_CLOSE_CODE, WS_HEARTBEAT_TIMEOUT_CLOSE_REASON)
    }
  }

  private computeBackoffDelayMs(): number {
    const exponential = Math.min(
      this.policy.maxDelayMs,
      this.policy.baseDelayMs * BACKOFF_EXPONENT_BASE ** this.attempt,
    )
    const jitter = exponential * this.policy.jitterRatio * (Math.random() * JITTER_CENTER_SCALE - 1)
    return Math.max(MIN_RECONNECT_DELAY_MS, Math.round(exponential + jitter))
  }

  private scheduleReconnect(signal: AbortSignal): void {
    if (this.isStopped || signal.aborted) return
    const delayMs = this.computeBackoffDelayMs()
    this.attempt += 1

    this.ctx
      .logger(`${ADAPTER_LOGGER_PREFIX}${this.platform}`)
      .warn({ delayMs, attempt: this.attempt }, 'scheduling websocket reconnect')

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.dial(signal)
    }, delayMs)
    this.retryTimer.unref?.()
  }

  #clearWatchdogTimeoutTimer(): void {
    if (this.#watchdogTimeoutTimer !== null) {
      clearTimeout(this.#watchdogTimeoutTimer)
      this.#watchdogTimeoutTimer = null
    }
  }

  #clearWatchdogTimers(): void {
    if (this.#watchdogIntervalTimer !== null) {
      clearInterval(this.#watchdogIntervalTimer)
      this.#watchdogIntervalTimer = null
    }
    this.#clearWatchdogTimeoutTimer()
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
    this.#clearWatchdogTimers()
  }
}

/**
 * Abstract cross-platform bot account base class.
 *
 * Subclasses provide platform metadata, {@link BotCapabilities}, a {@link MessageEncoder}
 * factory, and override whichever protocol methods the platform supports; {@link features}
 * is derived automatically via {@link detectBotFeatures}.
 */
export abstract class Bot {
  /** Platform identifier matching `ChannelTarget.platform`. */
  abstract readonly platform: string
  /** Bot account identifier matching `ChannelTarget.botId`. */
  abstract readonly botId: string
  /** Static capability and rate-limit profile guiding degradation and streaming. */
  abstract readonly capabilities: BotCapabilities

  /** Owning Cordis {@link Context} used to emit protocol and outbound lifecycle events. */
  readonly ctx: Context

  private currentStatus: LoginStatus = LoginStatus.OFFLINE
  private currentUser: User | undefined
  private cachedFeatures: readonly ProtocolMethodName[] | null = null

  /**
   * Construct a {@link Bot} attached to a Cordis {@link Context}.
   *
   * @param ctx - Owning adapter plugin context.
   */
  constructor(ctx: Context) {
    this.ctx = ctx
  }

  /** Current connection status of this bot account. */
  get status(): LoginStatus {
    return this.currentStatus
  }

  /** Resolved platform user profile of this bot account, if known. */
  get user(): User | undefined {
    return this.currentUser
  }

  /**
   * Lazily introspected frozen list of protocol methods supported by this bot instance.
   *
   * Automatically includes `'message.create'` because every concrete {@link Bot}
   * implements `createEncoder()` backing the base `createMessage()` pipeline.
   */
  get features(): readonly ProtocolMethodName[] {
    if (this.cachedFeatures === null) {
      const detected = detectBotFeatures(this, Bot.prototype)
      this.cachedFeatures = detected.includes(BASE_MESSAGE_CREATE_METHOD)
        ? detected
        : Object.freeze([BASE_MESSAGE_CREATE_METHOD, ...detected])
    }
    return this.cachedFeatures
  }

  /**
   * Transition this bot to `nextStatus` and broadcast `protocol/bot-status` when changed.
   *
   * @param nextStatus - New lifecycle {@link LoginStatus}.
   * @param reason - Optional diagnostic reason for the transition.
   */
  setStatus(nextStatus: LoginStatus, reason?: string): void {
    const previousStatus = this.currentStatus
    if (previousStatus === nextStatus) return
    this.currentStatus = nextStatus
    this.ctx.emit(BOT_STATUS_EVENT_NAME, {
      eventId: randomUUID(),
      type: 'bot-status',
      platform: this.platform,
      botId: this.botId,
      timestamp: Date.now(),
      previousStatus,
      status: nextStatus,
      login: this.toLogin(),
      reason,
    })
  }

  /**
   * Record or refresh the bot's own resolved {@link User} profile.
   *
   * @param user - Resolved platform user entity.
   */
  setUser(user: User): void {
    this.currentUser = user
  }

  /**
   * Build a serializable {@link Login} snapshot reflecting current status and capabilities.
   *
   * @returns Immutable {@link Login} snapshot.
   */
  toLogin(): Login {
    return Object.freeze({
      platform: this.platform,
      botId: this.botId,
      selfId: this.botId,
      status: this.currentStatus,
      user: this.currentUser,
      features: this.features,
      updatedAt: Date.now(),
    })
  }

  /** Instantiate the platform-specific {@link MessageEncoder} for an outbound delivery. */
  abstract createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder

  /**
   * Execute the full 6-stage outbound {@link MessageEncoder} pipeline for `target`.
   *
   * @param target - Validated destination {@link ChannelTarget}.
   * @param content - Rich-message {@link Fragment} to normalize, degrade, and send.
   * @param options - Optional trace, quote, cancellation, and filter context options.
   * @returns Delivery summary {@link SendResult}.
   */
  async sendMessage(
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ): Promise<SendResult> {
    const encoder = this.createEncoder(target, options)
    return encoder.send(content)
  }

  /**
   * Standard `message.create` implementation delegating through {@link sendMessage}.
   *
   * @param target - Destination {@link ChannelTarget}.
   * @param content - Outbound {@link Fragment}.
   * @param options - Optional delivery options.
   * @returns Sent message stubs carrying emitted platform IDs.
   */
  async createMessage(
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ): Promise<readonly Message[]> {
    const result = await this.sendMessage(target, content, options)
    const createdAt = Date.now()
    const channelType = target.isDirect ? ChannelType.DIRECT : ChannelType.TEXT
    const botUser: User = this.currentUser ?? { id: this.botId, isBot: true }
    return result.messageIds.map((id) => ({
      id,
      elements: [],
      text: '',
      channel: { id: target.channelId, type: channelType, guildId: target.guildId },
      author: { user: botUser, isSelf: true },
      createdAt,
    }))
  }

  /** Default placeholder for `message.update`; subclasses override when supported. */
  async editMessage(
    _target: ChannelTarget,
    _messageId: string,
    _content: Fragment,
    _options?: CancellableOptions,
  ): Promise<void> {
    throw this.unsupported('message.update')
  }

  /** Default placeholder for `message.delete`; subclasses override when supported. */
  async deleteMessage(
    _target: ChannelTarget,
    _messageId: string,
    _options?: CancellableOptions,
  ): Promise<void> {
    throw this.unsupported('message.delete')
  }

  /** Default placeholder for `upload.create`; subclasses override when supported. */
  async uploadMedia(_media: ResolvedMedia, _options?: CancellableOptions): Promise<string> {
    throw this.unsupported('upload.create')
  }

  /**
   * Construct a standardized `PROTO_UNSUPPORTED_CAPABILITY` (HTTP 501) error for
   * protocol methods not implemented by this platform.
   *
   * @param method - Unsupported {@link ProtocolMethodName}.
   * @returns Structured {@link ElysiaError}.
   */
  protected unsupported(method: ProtocolMethodName): ElysiaError {
    return createProtocolError({
      code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
      message: `Platform "${this.platform}" does not support protocol method "${method}"`,
      httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
      retryable: false,
      details: { platform: this.platform, botId: this.botId, method },
    })
  }
}
