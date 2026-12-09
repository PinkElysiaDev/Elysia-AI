/**
 * Single-port `/api/ws` control plane WebSocket gateway featuring:
 * - Handshake authentication + Origin/Host anti-CSWSH rejection prior to upgrade;
 * - Fixed-capacity monotonic `EventSeqRingBuffer` (default 2000 frames) with `lastSeq`
 *   gapless replay and `baseline_required` fallback on window expiration or L2 epoch change;
 * - Zero-`seq` high-frequency `broadcastVolatile(topic, payload)` with explicit opt-in
 *   routing and per-connection Drop-Oldest backpressure (`volatileMaxBufferedBytes`);
 * - Per-connection ordered send isolation and slow-consumer eviction (`4008`).
 */

import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { SecretRedactor } from '@elysia-ai/kernel'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { WebuiAuthManager } from './auth.ts'
import { RpcAccessLevel } from './contracts/rpc.ts'
import { WebuiErrorCode, type WebuiPrincipal } from './contracts/types.ts'
import {
  ALL_WS_TOPICS,
  type WsBaselinePayload,
  type WsBaselineRequiredReason,
  type WsClientFrame,
  type WsServerFrame,
  WsTopic,
} from './contracts/ws.ts'
import { mapErrorToWebuiPayload, redactSecretStringsDeep, WebuiHttpStatus } from './webui-errors.ts'

/** Default number of ordered control plane frames retained in {@link EventSeqRingBuffer}. */
export const DEFAULT_WS_REPLAY_BUFFER_SIZE = 2_000

/** Default server heartbeat interval in milliseconds. */
export const DEFAULT_WS_HEARTBEAT_MS = 20_000

/** Default per-connection ordered buffer ceiling before disconnecting a slow consumer (`4 MiB`). */
export const DEFAULT_WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/** Default per-connection volatile buffer threshold triggering Drop-Oldest (`256 KiB`). */
export const DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES = 256 * 1024

/** Default maximum inbound WebSocket frame payload in bytes (`256 KiB`). */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 256 * 1024

/** Custom WebSocket close code sent when evicting a stalled slow consumer. */
export const WS_CLOSE_SLOW_CONSUMER = 4008

/** Standard WebSocket close code sent during graceful control plane shutdown. */
export const WS_CLOSE_GOING_AWAY = 1001

const FIRST_EVENT_SEQ = 1
const MIN_BUFFER_CAPACITY = 1
const MAX_BUFFER_CAPACITY = 20_000
const LOG_TAIL_DROP_DIVISOR = 2
const VOLATILE_DRAIN_DELAY_MS = 16
const WS_HEARTBEAT_TIMEOUT_MULTIPLIER = 2.5
const WS_INVALID_FRAME_CODE = 'WEBUI_WS_INVALID_FRAME'
const HTTP_STATUS_TEXT_BY_CODE: Readonly<Record<number, string>> = {
  [WebuiHttpStatus.UNAUTHORIZED]: 'Unauthorized',
  [WebuiHttpStatus.FORBIDDEN]: 'Forbidden',
  [WebuiHttpStatus.NOT_FOUND]: 'Not Found',
  [WebuiHttpStatus.INTERNAL_ERROR]: 'Internal Server Error',
}

const WsTopicSchema = z.enum(ALL_WS_TOPICS as [WsTopic, ...WsTopic[]])

const WsClientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hello'),
      lastSeq: z.number().int().min(0).nullable(),
      serverEpoch: z.string().min(1).optional(),
      topics: z.array(WsTopicSchema),
      volatileTopics: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('subscribe'),
      topics: z.array(WsTopicSchema),
      volatileTopics: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z.object({ type: z.literal('heartbeat'), ts: z.number().finite() }).strict(),
  z.object({ type: z.literal('pong'), ts: z.number().finite() }).strict(),
])

/** Immutable sequenced event record stored inside {@link EventSeqRingBuffer}. */
export interface SequencedWsEvent {
  readonly seq: number
  readonly ts: number
  readonly topic: WsTopic
  readonly payload: unknown
}

/** Result of querying {@link EventSeqRingBuffer.queryReplay} for missed frames. */
export type ReplayQueryOutcome =
  | { readonly ok: true; readonly frames: readonly SequencedWsEvent[]; readonly currentSeq: number }
  | { readonly ok: false; readonly reason: WsBaselineRequiredReason; readonly currentSeq: number }

/** Telemetry counters exposing live WebSocket gateway health and volatile drop counts. */
export interface WsGatewayStats {
  readonly connectedClients: number
  readonly currentSeq: number
  readonly oldestSeq: number
  readonly droppedVolatileFrames: number
  readonly droppedLogFrames: number
  readonly evictedSlowConsumers: number
}

/** Configuration options for {@link WebuiWsGateway}. */
export interface WebuiWsGatewayOptions {
  readonly serverEpoch: string
  readonly getClientBuildHash: () => string
  readonly authManager: WebuiAuthManager
  readonly redactor: SecretRedactor
  readonly getBaseline: () => Promise<WsBaselinePayload> | WsBaselinePayload
  readonly replayBufferSize?: number
  readonly heartbeatMs?: number
  readonly getHeartbeatMs?: () => number
  readonly maxBufferedBytes?: number
  readonly getMaxBufferedBytes?: () => number
  readonly volatileMaxBufferedBytes?: number
  readonly getVolatileMaxBufferedBytes?: () => number
  readonly maxPayloadBytes?: number
  readonly isDirectTls?: boolean
  readonly now?: () => number
}

interface WsClientSession {
  readonly socket: WebSocket
  readonly principal: WebuiPrincipal
  readonly topics: Set<WsTopic>
  readonly volatileTopics: Set<string>
  readonly pendingVolatileByTopic: Map<string, WsServerFrame>
  isHelloCompleted: boolean
  lastHeartbeatAt: number
  volatileDrainTimer: ReturnType<typeof setTimeout> | null
}

/**
 * Fixed-capacity circular buffer assigning strictly monotonic sequence numbers (`seq`)
 * to ordered control plane WebSocket events for gapless `lastSeq` reconnect replay.
 */
export class EventSeqRingBuffer {
  /** Maximum number of ordered frames retained simultaneously. */
  readonly capacity: number

  private readonly slots: Array<SequencedWsEvent | undefined>
  private head = 0
  private count = 0
  private nextSeq = FIRST_EVENT_SEQ

  /**
   * Construct an {@link EventSeqRingBuffer}.
   *
   * @param capacity - Maximum retained frames (defaults to `2000`).
   * @throws {RangeError} When `capacity` is not an integer within `[1, 20000]`.
   */
  constructor(capacity: number = DEFAULT_WS_REPLAY_BUFFER_SIZE) {
    if (
      !Number.isInteger(capacity) ||
      capacity < MIN_BUFFER_CAPACITY ||
      capacity > MAX_BUFFER_CAPACITY
    ) {
      throw new RangeError(
        `EventSeqRingBuffer capacity must be an integer in [${String(MIN_BUFFER_CAPACITY)}, ${String(MAX_BUFFER_CAPACITY)}], received ${String(capacity)}`,
      )
    }
    this.capacity = capacity
    this.slots = new Array<SequencedWsEvent | undefined>(capacity)
  }

  /** Latest assigned monotonic sequence number (`0` before the first frame). */
  get currentSeq(): number {
    return this.nextSeq - 1
  }

  /** Earliest sequence number still retained in memory (`0` when empty). */
  get oldestSeq(): number {
    return this.count === 0 ? 0 : this.currentSeq - this.count + 1
  }

  /** Number of frames currently retained in the circular buffer. */
  get size(): number {
    return this.count
  }

  /**
   * Append an ordered control plane event in `O(1)` time, overwriting the oldest
   * entry when full, and return the frozen sequenced record.
   *
   * @param topic - Authoritative {@link WsTopic} key.
   * @param payload - Already-redacted JSON-serializable payload.
   * @param ts - UTC millisecond timestamp (defaults to `Date.now()`).
   * @returns Frozen {@link SequencedWsEvent} carrying its monotonic `seq`.
   */
  push(topic: WsTopic, payload: unknown, ts: number = Date.now()): SequencedWsEvent {
    const record: SequencedWsEvent = Object.freeze({
      seq: this.nextSeq,
      ts,
      topic,
      payload,
    })
    this.nextSeq += 1
    this.slots[this.head] = record
    this.head = (this.head + 1) % this.capacity
    if (this.count < this.capacity) {
      this.count += 1
    }
    return record
  }

  /**
   * Retrieve all frames strictly newer than `lastSeq` matching `topics` (plus all
   * `system.notice` frames), or report `cursor_expired` when `lastSeq` fell behind
   * the retained ring window or exceeds `currentSeq`.
   *
   * @param lastSeq - Last sequence number acknowledged by the reconnecting client.
   * @param topics - Subscribed authoritative {@link WsTopic} set.
   * @returns Either ordered replay frames or a `cursor_expired` resync signal.
   */
  queryReplay(lastSeq: number, topics: ReadonlySet<WsTopic>): ReplayQueryOutcome {
    const latestSeq = this.currentSeq
    if (!Number.isInteger(lastSeq) || lastSeq < 0 || lastSeq > latestSeq) {
      return { ok: false, reason: 'cursor_expired', currentSeq: latestSeq }
    }
    if (this.count === 0) {
      return { ok: true, frames: [], currentSeq: latestSeq }
    }

    const earliestSeq = this.oldestSeq
    if (lastSeq < earliestSeq - 1) {
      return { ok: false, reason: 'cursor_expired', currentSeq: latestSeq }
    }

    const startSeq = Math.max(earliestSeq, lastSeq + 1)
    if (startSeq > latestSeq) {
      return { ok: true, frames: [], currentSeq: latestSeq }
    }

    const frames = this.collectMatchingRange(earliestSeq, startSeq, latestSeq, topics)
    return { ok: true, frames, currentSeq: latestSeq }
  }

  private collectMatchingRange(
    earliestSeq: number,
    startSeq: number,
    latestSeq: number,
    topics: ReadonlySet<WsTopic>,
  ): readonly SequencedWsEvent[] {
    const oldestSlotIndex = (this.head - this.count + this.capacity) % this.capacity
    const startOffset = startSeq - earliestSeq
    const totalCount = latestSeq - startSeq + 1
    const matched: SequencedWsEvent[] = []
    for (let index = 0; index < totalCount; index += 1) {
      const slotIndex = (oldestSlotIndex + startOffset + index) % this.capacity
      const record = this.slots[slotIndex]
      if (record === undefined) continue
      if (record.topic === WsTopic.SYSTEM_NOTICE || topics.has(record.topic)) {
        matched.push(record)
      }
    }
    return matched
  }
}

function buildSequencedServerFrame(record: SequencedWsEvent): WsServerFrame {
  if (record.topic === WsTopic.SYSTEM_NOTICE) {
    return {
      type: 'system.notice',
      seq: record.seq,
      ts: record.ts,
      topic: WsTopic.SYSTEM_NOTICE,
      payload: record.payload,
    }
  }
  return {
    type: 'event',
    seq: record.seq,
    ts: record.ts,
    topic: record.topic,
    payload: record.payload,
  }
}

function writeRawUpgradeRejection(
  socket: Duplex,
  httpStatus: number,
  body: Record<string, unknown>,
): void {
  const statusText = HTTP_STATUS_TEXT_BY_CODE[httpStatus] ?? 'Error'
  const jsonBody = JSON.stringify(body)
  const response = [
    `HTTP/1.1 ${String(httpStatus)} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${String(Buffer.byteLength(jsonBody, 'utf8'))}`,
    'Connection: close',
    '',
    jsonBody,
  ].join('\r\n')
  socket.write(response)
  socket.destroy()
}

function rawDataToUtf8String(rawData: unknown): string {
  if (typeof rawData === 'string') return rawData
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8')
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData.filter((part): part is Buffer => Buffer.isBuffer(part))).toString(
      'utf8',
    )
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString('utf8')
  }
  return ''
}

/**
 * Single-port `/api/ws` control plane WebSocket gateway managing handshake auth,
 * gapless `lastSeq` replay, isolated backpressure, and zero-`seq` volatile streams.
 */
export class WebuiWsGateway {
  private readonly options: WebuiWsGatewayOptions
  private readonly now: () => number
  private readonly maxBufferedBytes: number
  private readonly volatileMaxBufferedBytes: number
  private readonly ringBuffer: EventSeqRingBuffer
  private readonly wss: WebSocketServer
  private readonly clients = new Set<WsClientSession>()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private activeHeartbeatIntervalMs: number | null = null
  private droppedVolatileFrames = 0
  private droppedLogFrames = 0
  private evictedSlowConsumers = 0

  /**
   * Construct a {@link WebuiWsGateway} bound to the shared control plane auth manager.
   *
   * @param options - Epoch, auth manager, redactor, baseline provider, and backpressure limits.
   */
  constructor(options: WebuiWsGatewayOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES
    this.volatileMaxBufferedBytes =
      options.volatileMaxBufferedBytes ?? DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES
    this.ringBuffer = new EventSeqRingBuffer(
      options.replayBufferSize ?? DEFAULT_WS_REPLAY_BUFFER_SIZE,
    )
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
    })
  }

  /** Start the periodic WebSocket heartbeat interval (`timer.unref()`). */
  startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return
    const intervalMs = this.getHeartbeatMs()
    this.activeHeartbeatIntervalMs = intervalMs
    this.heartbeatTimer = setInterval(() => {
      this.broadcastHeartbeat()
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  /** Reschedule the active heartbeat timer when L0 config updates `webui.ws.heartbeatMs`. */
  refreshHeartbeatInterval(): void {
    if (this.heartbeatTimer === null) return
    const nextIntervalMs = this.getHeartbeatMs()
    if (nextIntervalMs === this.activeHeartbeatIntervalMs) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.activeHeartbeatIntervalMs = null
    this.startHeartbeat()
  }

  /**
   * Authenticate and validate `Origin`/`Host` before upgrading an HTTP `GET /api/ws`
   * request onto the WebSocket gateway. Rejects unauthorized or cross-origin requests
   * with raw HTTP `401` / `403` without establishing a WebSocket connection.
   *
   * @param request - Incoming Node HTTP upgrade request.
   * @param socket - Raw TCP duplex socket.
   * @param head - Initial buffered upgrade bytes.
   */
  async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    try {
      const networkCtx = this.options.authManager.resolveNetworkContext(
        request.headers,
        request.socket.remoteAddress,
        this.options.isDirectTls ?? false,
      )
      this.options.authManager.assertOriginAndHost(request.headers, networkCtx, {
        method: request.method ?? 'GET',
        isWebSocketUpgrade: true,
        hasSessionCookie: this.options.authManager.hasSessionCookie(request.headers),
      })

      const principal = await this.options.authManager.authenticateRequest(request.headers)
      if (principal === null) {
        writeRawUpgradeRejection(socket, WebuiHttpStatus.UNAUTHORIZED, {
          ok: false,
          error: {
            code: WebuiErrorCode.UNAUTHORIZED,
            message: 'Authentication required for WebSocket upgrade',
            retryable: false,
          },
        })
        return
      }
      this.options.authManager.assertAuthorized(principal, RpcAccessLevel.OBSERVER)

      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.registerClient(ws, principal)
      })
    } catch (error: unknown) {
      const mapped = mapErrorToWebuiPayload(error, 'ws-upgrade', this.options.redactor)
      writeRawUpgradeRejection(socket, mapped.httpStatus, { ok: false, error: mapped.payload })
    }
  }

  /**
   * Broadcast an ordered control plane event: redacts secrets, assigns a strictly
   * monotonic `seq`, writes into {@link EventSeqRingBuffer}, and fans out to matching
   * connected clients with per-connection backpressure isolation.
   *
   * @param topic - Authoritative {@link WsTopic} key.
   * @param payload - Arbitrary structured payload (redacted prior to buffering and sending).
   * @returns Monotonic `seq` assigned to this event.
   */
  broadcast(topic: WsTopic, payload: unknown): number {
    const redactedPayload = redactSecretStringsDeep(payload, this.options.redactor)
    const record = this.ringBuffer.push(topic, redactedPayload, this.now())
    const serialized = JSON.stringify(buildSequencedServerFrame(record))
    const isSystemNotice = topic === WsTopic.SYSTEM_NOTICE

    for (const client of [...this.clients]) {
      if (!client.isHelloCompleted) continue
      if (!isSystemNotice && !client.topics.has(topic)) continue
      this.sendOrderedSerialized(client, serialized, topic)
    }
    return record.seq
  }

  /**
   * Broadcast a high-frequency volatile telemetry frame (e.g., 30Hz audio levels).
   *
   * Never allocates a `seq` and never writes to {@link EventSeqRingBuffer}. Only targets
   * clients explicitly subscribed to `volatileTopics` containing `topic`; when a client's
   * send buffer exceeds `volatileMaxBufferedBytes`, applies Drop-Oldest without blocking
   * or disconnecting the control plane connection.
   *
   * @param topic - Volatile telemetry topic identifier (e.g. `'audio.levels'`).
   * @param payload - Latest telemetry snapshot.
   */
  broadcastVolatile(topic: string, payload: unknown): void {
    const subscribers = this.collectVolatileSubscribers(topic)
    if (subscribers.length === 0) return

    const frame: WsServerFrame = {
      type: 'volatile',
      ts: this.now(),
      topic,
      payload: redactSecretStringsDeep(payload, this.options.redactor),
    }
    let serialized: string | null = null

    for (const client of subscribers) {
      if (this.shouldDropOldestVolatile(client, topic)) {
        this.enqueueDropOldestVolatile(client, topic, frame)
        continue
      }
      serialized ??= JSON.stringify(frame)
      this.writeRawFrameSafe(client, serialized)
    }
  }

  /** Return live gateway counters and ring buffer bounds for diagnostics and tests. */
  getStats(): WsGatewayStats {
    return {
      connectedClients: this.clients.size,
      currentSeq: this.ringBuffer.currentSeq,
      oldestSeq: this.ringBuffer.oldestSeq,
      droppedVolatileFrames: this.droppedVolatileFrames,
      droppedLogFrames: this.droppedLogFrames,
      evictedSlowConsumers: this.evictedSlowConsumers,
    }
  }

  /**
   * Gracefully close all connected WebSocket clients and stop internal timers.
   *
   * @param code - WebSocket close code (defaults to `1001 Going Away`).
   * @param reason - Human-readable close reason.
   */
  async closeAll(code: number = WS_CLOSE_GOING_AWAY, reason: string = 'Going Away'): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
      this.activeHeartbeatIntervalMs = null
    }
    for (const client of [...this.clients]) {
      this.clearClientVolatileTimer(client)
    }
    this.clients.clear()
    for (const socket of this.wss.clients) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
        socket.close(code, reason)
      } else {
        socket.terminate()
      }
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve())
    })
  }

  private registerClient(socket: WebSocket, principal: WebuiPrincipal): void {
    const client: WsClientSession = {
      socket,
      principal,
      topics: new Set<WsTopic>(),
      volatileTopics: new Set<string>(),
      pendingVolatileByTopic: new Map<string, WsServerFrame>(),
      isHelloCompleted: false,
      lastHeartbeatAt: this.now(),
      volatileDrainTimer: null,
    }
    this.clients.add(client)

    socket.on('message', (rawData) => {
      void this.handleClientMessage(client, rawDataToUtf8String(rawData))
    })
    socket.on('pong', () => {
      client.lastHeartbeatAt = this.now()
    })
    socket.on('close', () => {
      this.detachClient(client)
    })
    socket.on('error', () => {
      this.detachClient(client)
    })
  }

  private detachClient(client: WsClientSession): void {
    this.clearClientVolatileTimer(client)
    client.pendingVolatileByTopic.clear()
    this.clients.delete(client)
  }

  private async handleClientMessage(client: WsClientSession, rawText: string): Promise<void> {
    const frame = this.parseClientFrame(rawText)
    if (frame === null) {
      this.sendDirectFrame(client, {
        type: 'error',
        code: WS_INVALID_FRAME_CODE,
        message: 'Invalid WebSocket client frame payload',
      })
      return
    }

    if (frame.type === 'heartbeat' || frame.type === 'pong') {
      client.lastHeartbeatAt = this.now()
      return
    }

    this.applyTopicSubscriptions(client, frame.topics, frame.volatileTopics)
    if (frame.type === 'subscribe') return

    await this.handleHelloHandshake(client, frame.lastSeq, frame.serverEpoch)
  }

  private parseClientFrame(rawText: string): WsClientFrame | null {
    try {
      const parsedJson: unknown = JSON.parse(rawText)
      const validated = WsClientFrameSchema.safeParse(parsedJson)
      return validated.success ? validated.data : null
    } catch {
      return null
    }
  }

  private applyTopicSubscriptions(
    client: WsClientSession,
    topics: readonly WsTopic[],
    volatileTopics?: readonly string[],
  ): void {
    client.topics.clear()
    for (const topic of topics) {
      client.topics.add(topic)
    }
    if (volatileTopics !== undefined) {
      client.volatileTopics.clear()
      for (const volatileTopic of volatileTopics) {
        client.volatileTopics.add(volatileTopic)
      }
    }
  }

  private async handleHelloHandshake(
    client: WsClientSession,
    lastSeq: number | null,
    clientEpoch: string | undefined,
  ): Promise<void> {
    if (lastSeq === null) {
      await this.sendBaselineAndCatchUp(client, null)
      return
    }

    if (clientEpoch !== undefined && clientEpoch !== this.options.serverEpoch) {
      await this.sendBaselineAndCatchUp(client, 'epoch_changed')
      return
    }

    const replay = this.ringBuffer.queryReplay(lastSeq, client.topics)
    if (!replay.ok) {
      await this.sendBaselineAndCatchUp(client, replay.reason)
      return
    }

    for (const record of replay.frames) {
      this.sendDirectFrame(client, buildSequencedServerFrame(record))
    }
    this.sendDirectFrame(client, {
      type: 'replay_end',
      currentSeq: replay.currentSeq,
      clientBuildHash: this.options.getClientBuildHash(),
      replayedCount: replay.frames.length,
    })
    client.isHelloCompleted = true
  }

  private async sendBaselineAndCatchUp(
    client: WsClientSession,
    reason: WsBaselineRequiredReason | null,
  ): Promise<void> {
    // Capture ring cursor before async baseline capture so concurrent broadcasts
    // are buffered in the ring and flushed strictly AFTER baseline delivery.
    const snapshotSeq = this.ringBuffer.currentSeq
    const baseline = await this.options.getBaseline()
    if (client.socket.readyState !== WebSocket.OPEN) return

    const frame: WsServerFrame =
      reason === null
        ? {
            type: 'baseline',
            serverEpoch: this.options.serverEpoch,
            clientBuildHash: this.options.getClientBuildHash(),
            currentSeq: snapshotSeq,
            baseline,
          }
        : {
            type: 'baseline_required',
            reason,
            serverEpoch: this.options.serverEpoch,
            clientBuildHash: this.options.getClientBuildHash(),
            currentSeq: snapshotSeq,
            baseline,
          }
    this.sendDirectFrame(client, frame)

    if (this.ringBuffer.currentSeq > snapshotSeq) {
      const catchUp = this.ringBuffer.queryReplay(snapshotSeq, client.topics)
      if (catchUp.ok) {
        for (const record of catchUp.frames) {
          this.sendDirectFrame(client, buildSequencedServerFrame(record))
        }
      }
    }
    client.isHelloCompleted = true
  }

  private getHeartbeatMs(): number {
    return this.options.getHeartbeatMs?.() ?? this.options.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS
  }

  private getMaxBufferedBytes(): number {
    return this.options.getMaxBufferedBytes?.() ?? this.maxBufferedBytes
  }

  private getVolatileMaxBufferedBytes(): number {
    return this.options.getVolatileMaxBufferedBytes?.() ?? this.volatileMaxBufferedBytes
  }

  private sendOrderedSerialized(client: WsClientSession, serialized: string, topic: WsTopic): void {
    if (client.socket.readyState !== WebSocket.OPEN) return
    const maxBuffered = this.getMaxBufferedBytes()
    const buffered = client.socket.bufferedAmount
    if (buffered >= maxBuffered) {
      this.evictedSlowConsumers += 1
      client.socket.close(WS_CLOSE_SLOW_CONSUMER, 'Slow Consumer')
      this.detachClient(client)
      return
    }
    if (topic === WsTopic.LOG_TAIL && buffered >= maxBuffered / LOG_TAIL_DROP_DIVISOR) {
      this.droppedLogFrames += 1
      return
    }
    this.writeRawFrameSafe(client, serialized)
  }

  private collectVolatileSubscribers(topic: string): WsClientSession[] {
    const subscribers: WsClientSession[] = []
    for (const client of this.clients) {
      if (
        client.isHelloCompleted &&
        client.socket.readyState === WebSocket.OPEN &&
        client.volatileTopics.has(topic)
      ) {
        subscribers.push(client)
      }
    }
    return subscribers
  }

  private shouldDropOldestVolatile(client: WsClientSession, topic: string): boolean {
    return (
      client.socket.bufferedAmount > this.getVolatileMaxBufferedBytes() ||
      client.pendingVolatileByTopic.has(topic)
    )
  }

  private enqueueDropOldestVolatile(
    client: WsClientSession,
    topic: string,
    frame: WsServerFrame,
  ): void {
    if (client.pendingVolatileByTopic.has(topic)) {
      this.droppedVolatileFrames += 1
    }
    client.pendingVolatileByTopic.set(topic, frame)
    if (client.volatileDrainTimer !== null) return

    client.volatileDrainTimer = setTimeout(() => {
      client.volatileDrainTimer = null
      this.flushPendingVolatile(client)
    }, VOLATILE_DRAIN_DELAY_MS)
    client.volatileDrainTimer.unref?.()
  }

  private flushPendingVolatile(client: WsClientSession): void {
    if (client.socket.readyState !== WebSocket.OPEN || client.pendingVolatileByTopic.size === 0) {
      client.pendingVolatileByTopic.clear()
      return
    }
    if (client.socket.bufferedAmount > this.getVolatileMaxBufferedBytes()) {
      client.volatileDrainTimer = setTimeout(() => {
        client.volatileDrainTimer = null
        this.flushPendingVolatile(client)
      }, VOLATILE_DRAIN_DELAY_MS)
      client.volatileDrainTimer.unref?.()
      return
    }
    const frames = [...client.pendingVolatileByTopic.values()]
    client.pendingVolatileByTopic.clear()
    for (const frame of frames) {
      this.writeRawFrameSafe(client, JSON.stringify(frame))
    }
  }

  private clearClientVolatileTimer(client: WsClientSession): void {
    if (client.volatileDrainTimer !== null) {
      clearTimeout(client.volatileDrainTimer)
      client.volatileDrainTimer = null
    }
  }

  private broadcastHeartbeat(): void {
    const nowMs = this.now()
    const staleThresholdMs = this.getHeartbeatMs() * WS_HEARTBEAT_TIMEOUT_MULTIPLIER
    const serialized = JSON.stringify({
      type: 'heartbeat',
      ts: nowMs,
      serverEpoch: this.options.serverEpoch,
    } satisfies WsServerFrame)
    for (const client of [...this.clients]) {
      if (client.socket.readyState !== WebSocket.OPEN) {
        this.detachClient(client)
        continue
      }
      if (nowMs - client.lastHeartbeatAt > staleThresholdMs) {
        this.detachClient(client)
        client.socket.terminate()
        continue
      }
      this.writeRawFrameSafe(client, serialized)
      this.pingSocketSafe(client)
    }
  }

  private pingSocketSafe(client: WsClientSession): void {
    try {
      client.socket.ping(undefined, undefined, (error: Error | undefined) => {
        if (error !== undefined && error !== null) {
          this.detachClient(client)
        }
      })
    } catch {
      this.detachClient(client)
    }
  }

  private sendDirectFrame(client: WsClientSession, frame: WsServerFrame): void {
    if (client.socket.readyState !== WebSocket.OPEN) return
    this.writeRawFrameSafe(client, JSON.stringify(frame))
  }

  private writeRawFrameSafe(client: WsClientSession, serialized: string): void {
    try {
      client.socket.send(serialized, (error) => {
        if (error !== undefined && error !== null) {
          this.detachClient(client)
        }
      })
    } catch {
      this.detachClient(client)
    }
  }
}
