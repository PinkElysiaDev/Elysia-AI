import type {
  ControlPlaneApprovalItem,
  ControlPlaneBotSummary,
  ControlPlaneLogEntry,
  WsClientFrame,
  WsServerFrame,
  WsTopic,
} from '@elysia-ai/webui/contracts'
import type { QueryClient } from '@tanstack/react-query'
import { resolveRuntimeBasePath, STUDIO_QUERY_KEYS } from './rpc-client.ts'
import {
  type AgentTurnDeltaInput,
  type LiveAgentStreamEvent,
  type PluginInstallLogEntry,
  type StudioStoreState,
  useStudioStore,
} from './store.ts'

declare const __ELYSIA_CLIENT_BUILD_HASH__: string | undefined

const INITIAL_RECONNECT_DELAY_MS = 500
const MAX_RECONNECT_DELAY_MS = 10_000
const BACKOFF_MULTIPLIER = 2
const RECONNECT_JITTER_RATIO = 0.2
const JITTER_CENTER_OFFSET = 0.5
const JITTER_SPAN_MULTIPLIER = 2
const MIN_RECONNECT_DELAY_MS = 1
const WS_OPEN_READY_STATE = 1
const WS_CLOSE_POLICY_VIOLATION = 1008
const DEFAULT_WS_ORIGIN = 'ws://127.0.0.1'
const WS_ENDPOINT_PATH = '/api/ws'
const DEFAULT_WS_UNAUTHORIZED_REASON = 'WebSocket authentication expired'

/** High-frequency volatile WS topic carrying ephemeral `agent/turn-delta` chunks. */
export const AGENT_TURN_DELTA_TOPIC = 'agent.turnDelta' as const

const WS_CLOSE_UNAUTHORIZED_CODES: ReadonlySet<number> = new Set([4001, 4401])
const WS_UNAUTHORIZED_ERROR_CODES: ReadonlySet<string> = new Set([
  'WEBUI_UNAUTHORIZED',
  'UNAUTHORIZED',
  'AUTH_EXPIRED',
  'SESSION_EXPIRED',
])
const WS_UNAUTHORIZED_REASON_PATTERN = /(?:unauthoriz|auth|401|expired|session)/i

const SUBSCRIBED_WS_TOPICS: readonly WsTopic[] = [
  'config.patch',
  'plugin.delta',
  'bot.status',
  'log.tail',
  'agent.stream',
  'approval.update',
  'system.notice',
  'plugin.install.log',
]

/** Minimal browser WebSocket surface enabling deterministic mocking in unit tests. */
export interface WebSocketLike {
  readonly readyState: number
  onopen: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent<string>) => void) | null
  send(payload: string): void
  close(code?: number, reason?: string): void
}

/** Configuration options for {@link createControlPlaneWsClient}. */
export interface ControlPlaneWsOptions {
  /** WebSocket endpoint URL; defaults to current origin `/api/ws`. */
  readonly url?: string
  /** Optional TanStack QueryClient invalidated smoothly on `baseline_required` and deltas. */
  readonly queryClient?: QueryClient
  /** Optional Zustand store handle; defaults to {@link useStudioStore}. */
  readonly store?: { readonly getState: () => StudioStoreState }
  /** Optional custom WebSocket constructor for deterministic tests. */
  readonly socketFactory?: (url: string) => WebSocketLike
  /** Optional build hash baked into the SPA bundle to detect server upgrades. */
  readonly localBuildHash?: string | null
  /** Optional high-frequency volatile telemetry topics to subscribe explicitly. */
  readonly volatileTopics?: readonly string[]
  /** Optional callback triggered when the server rejects or closes WS due to auth expiration. */
  readonly onUnauthorized?: (reason: string) => void
  /** Optional PRNG returning `[0, 1)` for deterministic reconnect jitter testing. */
  readonly randomFn?: () => number
}

/** Handle managing the single `/api/ws` reconnect lifecycle (strictly zero forced page reloads). */
export interface ControlPlaneWsManager {
  /** Open the WebSocket connection and begin incremental sync. */
  connect(): void
  /** Cleanly close the connection and stop any scheduled reconnect timer. */
  disconnect(): void
  /** Update subscribed high-frequency volatile topics on the live socket. */
  setVolatileTopics(topics: readonly string[]): void
}

function resolveDefaultLocalBuildHash(): string | null {
  const fromGlobal = (globalThis as { readonly __ELYSIA_CLIENT_BUILD_HASH__?: string })
    .__ELYSIA_CLIENT_BUILD_HASH__
  if (typeof fromGlobal === 'string' && fromGlobal.length > 0) {
    return fromGlobal
  }
  if (typeof __ELYSIA_CLIENT_BUILD_HASH__ === 'string' && __ELYSIA_CLIENT_BUILD_HASH__.length > 0) {
    return __ELYSIA_CLIENT_BUILD_HASH__
  }
  return null
}

function resolveDefaultWsUrl(): string {
  const basePath = resolveRuntimeBasePath()
  if (typeof window === 'undefined') return `${DEFAULT_WS_ORIGIN}${basePath}${WS_ENDPOINT_PATH}`
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}${basePath}${WS_ENDPOINT_PATH}`
}

/**
 * Compute exponential reconnect backoff delay with symmetric `±20%` jitter to prevent
 * synchronized client reconnect storms after a control plane restart.
 *
 * @param attempt - 1-based reconnect attempt counter.
 * @param randomFn - Uniform `[0, 1)` random generator (defaults to `Math.random`).
 * @returns Jittered reconnect delay in milliseconds.
 */
export function computeReconnectDelayMs(
  attempt: number,
  randomFn: () => number = Math.random,
): number {
  const exponential = INITIAL_RECONNECT_DELAY_MS * BACKOFF_MULTIPLIER ** Math.max(0, attempt - 1)
  const baseDelay = Math.min(MAX_RECONNECT_DELAY_MS, exponential)
  const sample = Math.min(1, Math.max(0, randomFn()))
  const jitterFactor =
    1 + (sample - JITTER_CENTER_OFFSET) * JITTER_SPAN_MULTIPLIER * RECONNECT_JITTER_RATIO
  return Math.max(MIN_RECONNECT_DELAY_MS, Math.round(baseDelay * jitterFactor))
}

function isUnauthorizedWsErrorCode(code: string): boolean {
  return WS_UNAUTHORIZED_ERROR_CODES.has(code.trim().toUpperCase())
}

function isUnauthorizedCloseEvent(event: CloseEvent | undefined): boolean {
  if (!event || typeof event.code !== 'number') return false
  if (WS_CLOSE_UNAUTHORIZED_CODES.has(event.code)) return true
  return (
    event.code === WS_CLOSE_POLICY_VIOLATION &&
    typeof event.reason === 'string' &&
    WS_UNAUTHORIZED_REASON_PATTERN.test(event.reason)
  )
}

function isRecord(candidate: unknown): candidate is Readonly<Record<string, unknown>> {
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
}

function parseServerFrame(rawMessage: string): WsServerFrame | null {
  try {
    const parsed: unknown = JSON.parse(rawMessage)
    if (!isRecord(parsed) || typeof parsed.type !== 'string') return null
    return parsed as unknown as WsServerFrame
  } catch {
    return null
  }
}

function extractContentBlockTexts(content: unknown): {
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
} {
  if (!Array.isArray(content)) return {}
  const textParts: string[] = []
  const thinkingParts: string[] = []
  let toolName: string | undefined

  for (const block of content) {
    if (!isRecord(block) || typeof block.type !== 'string') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking)
    } else if (
      block.type === 'tool_use' &&
      typeof block.name === 'string' &&
      toolName === undefined
    ) {
      toolName = block.name
    }
  }

  return {
    ...(textParts.length > 0 ? { text: textParts.join('') } : {}),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join('') } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
  }
}

function readOptionalString(
  primary: Readonly<Record<string, unknown>> | null,
  fallback: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const fromPrimary = primary?.[key]
  if (typeof fromPrimary === 'string') return fromPrimary
  const fromFallback = fallback[key]
  return typeof fromFallback === 'string' ? fromFallback : undefined
}

function toAgentStreamEvent(
  payload: unknown,
  fallbackSeq: number,
  ts: number,
): LiveAgentStreamEvent | null {
  if (!isRecord(payload) || typeof payload.sessionId !== 'string') return null
  const nested = isRecord(payload.payload) ? payload.payload : null
  const extracted = extractContentBlockTexts(nested?.content ?? payload.content)
  const text =
    readOptionalString(nested, payload, 'text') ??
    readOptionalString(nested, payload, 'preview') ??
    readOptionalString(nested, payload, 'reason') ??
    extracted.text
  const thinking = readOptionalString(nested, payload, 'thinking') ?? extracted.thinking
  const toolName = readOptionalString(nested, payload, 'toolName') ?? extracted.toolName
  const status = readOptionalString(nested, payload, 'status')
  const timestamp =
    typeof payload.timestamp === 'number'
      ? payload.timestamp
      : typeof payload.createdAt === 'number'
        ? payload.createdAt
        : ts

  return {
    seq: typeof payload.seq === 'number' ? payload.seq : fallbackSeq,
    sessionId: payload.sessionId,
    ...(typeof payload.turnId === 'string' ? { turnId: payload.turnId } : {}),
    type: typeof payload.type === 'string' ? payload.type : 'agent.event',
    ...(text !== undefined ? { text } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(status !== undefined ? { status } : {}),
    timestamp,
    payload,
  }
}

function toAgentTurnDelta(payload: unknown, ts: number): AgentTurnDeltaInput | null {
  if (
    !isRecord(payload) ||
    typeof payload.sessionId !== 'string' ||
    typeof payload.turnId !== 'string' ||
    !isRecord(payload.chunk) ||
    typeof payload.chunk.type !== 'string'
  ) {
    return null
  }
  const stepId = typeof payload.stepId === 'string' ? payload.stepId : ''
  const chunk = payload.chunk
  if (chunk.type === 'text_delta' && typeof chunk.text === 'string') {
    return {
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      stepId,
      textDelta: chunk.text,
      timestamp: ts,
    }
  }
  if (chunk.type === 'thinking_delta' && typeof chunk.thinking === 'string') {
    return {
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      stepId,
      thinkingDelta: chunk.thinking,
      timestamp: ts,
    }
  }
  if (
    chunk.type === 'block_start' &&
    chunk.blockType === 'tool_use' &&
    typeof chunk.toolName === 'string'
  ) {
    return {
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      stepId,
      toolName: chunk.toolName,
      timestamp: ts,
    }
  }
  if (chunk.type === 'message_stop') {
    return {
      sessionId: payload.sessionId,
      turnId: payload.turnId,
      stepId,
      isComplete: true,
      timestamp: ts,
    }
  }
  return null
}

function invalidateQueriesAfterBaseline(queryClient: QueryClient | undefined): void {
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.systemHealth })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configRevisions })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.approvals })
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSessions })
}

function toPluginInstallLogEntry(payload: unknown, ts: number): PluginInstallLogEntry | null {
  if (!isRecord(payload) || typeof payload.jobId !== 'string' || typeof payload.line !== 'string') {
    return null
  }
  const action = payload.action === 'uninstall' ? 'uninstall' : 'install'
  const stream =
    payload.stream === 'stdout' || payload.stream === 'stderr' ? payload.stream : 'system'
  return {
    jobId: payload.jobId,
    action,
    packageSpec: typeof payload.packageSpec === 'string' ? payload.packageSpec : '',
    stream,
    line: payload.line,
    timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : ts,
    ...(typeof payload.done === 'boolean' ? { done: payload.done } : {}),
    ...(typeof payload.ok === 'boolean' ? { ok: payload.ok } : {}),
  }
}

function normalizeApprovalFromEvent(
  eventRecord: Readonly<Record<string, unknown>>,
  approvalId: string,
): ControlPlaneApprovalItem | null {
  if (typeof eventRecord.toolName !== 'string') return null
  return {
    id: approvalId,
    sessionId: typeof eventRecord.sessionId === 'string' ? eventRecord.sessionId : '',
    turnId: typeof eventRecord.turnId === 'string' ? eventRecord.turnId : '',
    toolCallId: typeof eventRecord.toolCallId === 'string' ? eventRecord.toolCallId : '',
    toolName: eventRecord.toolName,
    normalizedArgs: isRecord(eventRecord.normalizedArgs) ? eventRecord.normalizedArgs : {},
    riskLevel: typeof eventRecord.riskLevel === 'string' ? eventRecord.riskLevel : 'high',
    requestedByUserId:
      typeof eventRecord.requestedByUserId === 'string' ? eventRecord.requestedByUserId : null,
    status: typeof eventRecord.status === 'string' ? eventRecord.status : 'pending',
    resolvedByUserId:
      typeof eventRecord.resolvedByUserId === 'string' ? eventRecord.resolvedByUserId : null,
    expiresAt: typeof eventRecord.expiresAt === 'number' ? eventRecord.expiresAt : 0,
    createdAt: typeof eventRecord.createdAt === 'number' ? eventRecord.createdAt : Date.now(),
    resolvedAt: typeof eventRecord.resolvedAt === 'number' ? eventRecord.resolvedAt : null,
  }
}

function formatSystemNotice(payload: unknown): string {
  if (isRecord(payload) && typeof payload.reason === 'string') {
    return payload.kind === 'restarting'
      ? `控制平面正在执行受控重启：${payload.reason}`
      : `控制平面通知：${payload.reason}`
  }
  return '收到控制平面系统状态通知'
}

class ControlPlaneWsClient implements ControlPlaneWsManager {
  readonly #url: string
  readonly #queryClient?: QueryClient
  readonly #store: { readonly getState: () => StudioStoreState }
  readonly #socketFactory: (url: string) => WebSocketLike
  readonly #localBuildHash: string | null
  readonly #onUnauthorized?: (reason: string) => void
  readonly #randomFn: () => number
  #volatileTopics: readonly string[]
  #socket: WebSocketLike | null = null
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #rafId: number | null = null
  #pendingLogQueue: ControlPlaneLogEntry[] = []
  #pendingAgentQueue: LiveAgentStreamEvent[] = []
  #pendingTurnDeltaQueue: AgentTurnDeltaInput[] = []
  #isManuallyDisconnected = false

  constructor(options: ControlPlaneWsOptions) {
    this.#url = options.url ?? resolveDefaultWsUrl()
    this.#queryClient = options.queryClient
    this.#store = options.store ?? useStudioStore
    this.#socketFactory = options.socketFactory ?? ((targetUrl) => new WebSocket(targetUrl))
    this.#localBuildHash =
      options.localBuildHash !== undefined ? options.localBuildHash : resolveDefaultLocalBuildHash()
    this.#onUnauthorized = options.onUnauthorized
    this.#randomFn = options.randomFn ?? Math.random
    this.#volatileTopics = options.volatileTopics ?? []
  }

  #sendFrame(frame: WsClientFrame): void {
    if (this.#socket?.readyState !== WS_OPEN_READY_STATE) return
    this.#socket.send(JSON.stringify(frame))
  }

  #scheduleBatchFlush(): void {
    if (this.#rafId !== null) return
    const flushNow = (): void => {
      this.#rafId = null
      const state = this.#store.getState()
      if (this.#pendingLogQueue.length > 0) {
        const logBatch = this.#pendingLogQueue
        this.#pendingLogQueue = []
        state.appendLiveLogs(logBatch)
      }
      if (this.#pendingAgentQueue.length > 0) {
        const agentBatch = this.#pendingAgentQueue
        this.#pendingAgentQueue = []
        state.appendAgentStreamBatch(agentBatch)
      }
      if (this.#pendingTurnDeltaQueue.length > 0) {
        const deltaBatch = this.#pendingTurnDeltaQueue
        this.#pendingTurnDeltaQueue = []
        state.appendAgentTurnDeltaBatch(deltaBatch)
      }
    }

    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.#rafId = globalThis.requestAnimationFrame(flushNow)
    } else {
      flushNow()
    }
  }

  #handleEventTopic(topic: WsTopic, payload: unknown, seq: number, ts: number): void {
    const state = this.#store.getState()
    if (topic === 'log.tail' && isRecord(payload) && typeof payload.message === 'string') {
      this.#pendingLogQueue.push(payload as unknown as ControlPlaneLogEntry)
      this.#scheduleBatchFlush()
      return
    }
    if (topic === 'agent.stream') {
      const event = toAgentStreamEvent(payload, seq, ts)
      if (event) {
        this.#pendingAgentQueue.push(event)
        this.#scheduleBatchFlush()
      }
      return
    }
    if (topic === 'config.patch') {
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configRevisions })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
      return
    }
    if (topic === 'plugin.delta') {
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.systemHealth })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentTools })
      void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentSkills })
      return
    }
    if (topic === 'plugin.install.log') {
      const entry = toPluginInstallLogEntry(payload, ts)
      if (entry) {
        state.appendPluginInstallLog(entry)
        if (entry.done === true) {
          void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
          void this.#queryClient?.invalidateQueries({
            queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins,
          })
          void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
          void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
        }
      }
      return
    }
    if (topic === 'bot.status' && isRecord(payload) && typeof payload.botId === 'string') {
      state.upsertBotStatus(payload as unknown as ControlPlaneBotSummary)
      return
    }
    if (topic === 'approval.update' && isRecord(payload)) {
      this.#handleApprovalDelta(payload)
      return
    }
    if (topic === 'system.notice') {
      state.setSystemNotice(formatSystemNotice(payload))
    }
  }

  #handleApprovalDelta(payload: Readonly<Record<string, unknown>>): void {
    const state = this.#store.getState()
    const eventRecord = isRecord(payload.event) ? payload.event : payload
    const approvalId =
      typeof eventRecord.id === 'string'
        ? eventRecord.id
        : typeof eventRecord.approvalId === 'string'
          ? eventRecord.approvalId
          : null

    if (approvalId && payload.kind === 'resolved') {
      state.resolveApprovalItem(approvalId)
    } else if (approvalId) {
      const normalized = normalizeApprovalFromEvent(eventRecord, approvalId)
      if (normalized) state.upsertApprovalItem(normalized)
    }
    void this.#queryClient?.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.approvals })
  }

  #handleUnauthorizedShutdown(reason: string): void {
    this.#isManuallyDisconnected = true
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    const activeSocket = this.#socket
    this.#socket = null
    activeSocket?.close()
    this.#store.getState().setWsConnectionState({ wsStatus: 'disconnected', nextRetryMs: 0 })
    this.#onUnauthorized?.(reason)
  }

  #handleErrorFrame(code: string, message: string): void {
    if (isUnauthorizedWsErrorCode(code)) {
      this.#handleUnauthorizedShutdown(message || DEFAULT_WS_UNAUTHORIZED_REASON)
      return
    }
    this.#store.getState().setSystemNotice(`控制平面 WS 错误 (${code})：${message}`)
  }

  #handleServerFrame(frame: WsServerFrame): void {
    const state = this.#store.getState()
    if (frame.type === 'heartbeat') {
      this.#sendFrame({ type: 'pong', ts: frame.ts })
      return
    }
    if (frame.type === 'error') {
      this.#handleErrorFrame(frame.code, frame.message)
      return
    }
    if (frame.type === 'baseline' || frame.type === 'baseline_required') {
      state.recordServerBuildHash(frame.clientBuildHash, this.#localBuildHash)
      state.applyWsBaseline(frame.baseline)
      state.setWsConnectionState({
        wsStatus: 'connected',
        lastSeq: frame.currentSeq,
        serverEpoch: frame.serverEpoch,
        reconnectAttempt: 0,
        nextRetryMs: 0,
      })
      if (frame.type === 'baseline_required') {
        invalidateQueriesAfterBaseline(this.#queryClient)
      }
      return
    }
    if (frame.type === 'replay_end') {
      state.recordServerBuildHash(frame.clientBuildHash, this.#localBuildHash)
      state.setWsConnectionState({
        wsStatus: 'connected',
        lastSeq: frame.currentSeq,
        reconnectAttempt: 0,
        nextRetryMs: 0,
      })
      return
    }
    if (frame.type === 'event') {
      state.setWsConnectionState({ lastSeq: frame.seq })
      this.#handleEventTopic(frame.topic, frame.payload, frame.seq, frame.ts)
      return
    }
    if (frame.type === 'system.notice') {
      state.setWsConnectionState({ lastSeq: frame.seq })
      state.setSystemNotice(formatSystemNotice(frame.payload))
      return
    }
    if (frame.type === 'volatile' && isRecord(frame.payload)) {
      if (frame.topic === AGENT_TURN_DELTA_TOPIC) {
        const delta = toAgentTurnDelta(frame.payload, frame.ts)
        if (delta !== null) {
          this.#pendingTurnDeltaQueue.push(delta)
          this.#scheduleBatchFlush()
        }
        return
      }
      const rms = typeof frame.payload.rms === 'number' ? frame.payload.rms : 0
      const peak = typeof frame.payload.peak === 'number' ? frame.payload.peak : 0
      state.recordVolatileLevel(frame.topic, { topic: frame.topic, rms, peak, updatedAt: frame.ts })
    }
  }

  #scheduleReconnect(): void {
    if (this.#isManuallyDisconnected || this.#reconnectTimer !== null) return
    const state = this.#store.getState()
    const nextAttempt = state.reconnectAttempt + 1
    const delayMs = computeReconnectDelayMs(nextAttempt, this.#randomFn)
    state.setWsConnectionState({
      wsStatus: 'reconnecting',
      reconnectAttempt: nextAttempt,
      nextRetryMs: delayMs,
    })
    // Never reload the page on disconnect: keep active route and all form drafts intact.
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      this.#openSocket()
    }, delayMs)
  }

  #openSocket(): void {
    if (this.#isManuallyDisconnected) return
    const state = this.#store.getState()
    state.setWsConnectionState({
      wsStatus: state.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    })
    const socket = this.#socketFactory(this.#url)
    this.#socket = socket

    socket.onopen = () => {
      if (this.#socket !== socket) return
      const current = this.#store.getState()
      current.setWsConnectionState({
        wsStatus: current.lastSeq !== null ? 'catching_up' : 'connected',
      })
      this.#sendFrame({
        type: 'hello',
        lastSeq: current.lastSeq,
        ...(current.serverEpoch ? { serverEpoch: current.serverEpoch } : {}),
        topics: SUBSCRIBED_WS_TOPICS,
        ...(this.#volatileTopics.length > 0 ? { volatileTopics: this.#volatileTopics } : {}),
      })
    }

    socket.onmessage = (event) => {
      if (this.#socket !== socket || typeof event.data !== 'string') return
      const frame = parseServerFrame(event.data)
      if (frame) this.#handleServerFrame(frame)
    }

    socket.onclose = (event) => {
      if (this.#socket !== socket) return
      this.#socket = null
      if (isUnauthorizedCloseEvent(event)) {
        this.#handleUnauthorizedShutdown(event.reason || DEFAULT_WS_UNAUTHORIZED_REASON)
        return
      }
      this.#scheduleReconnect()
    }

    socket.onerror = () => {
      if (this.#socket !== socket) return
      socket.close()
    }
  }

  connect(): void {
    this.#isManuallyDisconnected = false
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    if (this.#socket) return
    this.#openSocket()
  }

  disconnect(): void {
    this.#isManuallyDisconnected = true
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    if (this.#rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this.#rafId)
      this.#rafId = null
    }
    const activeSocket = this.#socket
    this.#socket = null
    activeSocket?.close()
    this.#store.getState().setWsConnectionState({ wsStatus: 'disconnected', nextRetryMs: 0 })
  }

  setVolatileTopics(topics: readonly string[]): void {
    this.#volatileTopics = topics
    this.#sendFrame({
      type: 'subscribe',
      topics: SUBSCRIBED_WS_TOPICS,
      volatileTopics: topics,
    })
  }
}

/**
 * Create a resilient single-connection `/api/ws` manager supporting `lastSeq` replay,
 * `baseline_required` smooth Query invalidation, volatile telemetry, and zero page reloads.
 *
 * @param options - Endpoint URL, QueryClient, Zustand store, and optional test socket factory.
 * @returns Lifecycle manager handle.
 */
export function createControlPlaneWsClient(
  options: ControlPlaneWsOptions = {},
): ControlPlaneWsManager {
  return new ControlPlaneWsClient(options)
}
