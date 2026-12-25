/**
 * Semantic IM Markdown chunker with a CommonMark fenced-code-block state machine
 * (auto-closing and reopening fences across chunk boundaries), channel-shared slot
 * reservation rate limiter, and platform-adaptive outbound stream projector.
 */

import {
  type AgentEventRecord,
  AgentEventType,
  type AgentTurnDeltaEvent,
  ContentBlockType,
  FinishReason,
} from '@elysia-ai/agent'
import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import {
  type BotCapabilities,
  type ChannelTarget,
  type Fragment,
  ProtocolErrorCode,
  type SendOptions,
} from '@elysia-ai/protocol'
import {
  DEFAULT_RATE_LIMIT_BURST,
  DEFAULT_RATE_LIMIT_INTERVAL_MS,
  DEFAULT_STREAM_CHUNK_MAX_CHARS,
  DEFAULT_STREAM_EDIT_THROTTLE_MS,
  FusionErrorCode,
  StatusRank,
} from './config.ts'
import { createDefaultTimerScheduler, type TimerScheduler } from './debounce.ts'
import type { StreamHub, StreamSubscriber } from './stream-hub.ts'

const MIN_VALID_CHUNK_CHARS = 32
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const RATE_LIMIT_KEY_DELIMITER = ':'
const ABORT_EVENT_NAME = 'abort' as const
const HIGH_SURROGATE_MIN = 0xd800
const HIGH_SURROGATE_MAX = 0xdbff
const MIN_SEMANTIC_SPLIT_RATIO = 0.4
const PARAGRAPH_SEPARATOR = '\n\n'
const NEWLINE = '\n'
const CRLF_PATTERN = /\r\n?/g
const OPENING_FENCE_PATTERN = /^( {0,3})(`{3,}|~{3,})(.*)$/
const CLOSING_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const BACKTICK_CHAR = '`'
const FENCE_OVERHEAD_RESERVE_CHARS = 4
const FENCE_PAIR_MULTIPLIER = 2
const FENCE_INDENT_CAPTURE_GROUP = 1
const FENCE_MARKER_CAPTURE_GROUP = 2
const FENCE_INFO_CAPTURE_GROUP = 3
const PROJECTOR_ID_PREFIX = 'fusion:projector:'
const DEFAULT_TOOL_NAME = 'tool'
const DEFAULT_TOOL_WORKING_PREFIX = '🔧 '
const DEFAULT_ERROR_FALLBACK_TEXT = '请求处理失败，请稍后重试。'
const DEFAULT_ABORT_NOTICE_TEXT = '本次回复已取消。'

const SENTENCE_BREAK_CHARS: ReadonlySet<string> = new Set(['。', '！', '？', '；', '\n'])
const ASCII_SENTENCE_BREAK_CHARS: ReadonlySet<string> = new Set(['.', '!', '?', ';'])
const WHITESPACE_BREAK_CHARS: ReadonlySet<string> = new Set([' ', '\t'])

interface FenceState {
  readonly markerChar: string
  readonly markerLength: number
  readonly openLine: string
  readonly closeLine: string
}

/**
 * Options controlling {@link chunkMarkdownForIm}.
 */
export interface ImChunkOptions {
  /** Maximum UTF-16 character length per emitted chunk (defaults to `1800`, min `32`). */
  readonly maxChars?: number
}

/**
 * Configuration options accepted by {@link ChannelRateLimiter}.
 */
export interface ChannelRateLimiterOptions {
  /** Minimum steady-state interval in milliseconds between tokens per channel (defaults to `1000`). */
  readonly minIntervalMsPerChannel?: number
  /** Burst token bucket capacity per channel (defaults to `3`). */
  readonly burstSize?: number
  /** Optional injectable wall-clock and timer scheduler (defaults to global dynamic timers). */
  readonly scheduler?: TimerScheduler
}

/**
 * Outbound send receipt shape required by {@link ChannelStreamProjector}.
 */
export interface ProjectorSendOutcome {
  /** Emitted platform message identifiers. */
  readonly messageIds: readonly string[]
  /** Whether delivery was cancelled by `runtime/before-send`. */
  readonly cancelled: boolean
}

/**
 * Configuration dependencies for {@link ChannelStreamProjector}.
 */
export interface ChannelStreamProjectorOptions {
  /** Target Agent session identifier projected by this subscriber. */
  readonly sessionId: string
  /** Persistent destination channel target (never a transient `InboundSession`). */
  readonly target: ChannelTarget
  /** Static capability profile of the destination platform bot. */
  readonly capabilities: BotCapabilities
  /** Owning {@link StreamHub} coordinating monotonic anchor rank updates. */
  readonly streamHub: StreamHub
  /** Shared per-channel rate limiter governing all outbound messages and edits. */
  readonly rateLimiter: ChannelRateLimiter
  /** Outbound message sender backed by `ctx.runtime.send`. */
  readonly sendOutbound: (
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ) => Promise<ProjectorSendOutcome>
  /** Optional in-place message editor for `streamingEdit: true` platforms. */
  readonly editOutbound?: (
    target: ChannelTarget,
    messageId: string,
    content: Fragment,
  ) => Promise<void>
  /** Minimum interval in milliseconds between in-place streaming edits (defaults to `700`). */
  readonly editThrottleMs?: number
  /** Maximum character budget per chunk (capped further by `capabilities.safeChunkLength`). */
  readonly chunkMaxChars?: number
  /** Whether to emit compact tool-progress status updates on editable platforms. */
  readonly isToolSummaryEnabled?: boolean
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

interface PendingRateWaiter {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
  readonly cleanup: () => void
}

interface ChannelBucketState {
  readonly key: string
  tokens: number
  lastRefillAt: number
  cooldownUntil: number
  readonly queue: PendingRateWaiter[]
  timerHandle: unknown | null
}

interface TurnProjectionBuffer {
  target: ChannelTarget
  finalText: string
  streamedDraftText: string
  activeStepId: string | null
  nextWorkingSeq: number
  isContinuingFromLength: boolean
  anchorMessageId: string | null
  lastRenderedContent: string | null
  lastEditAt: number | null
  hasDeliveredTerminal: boolean
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function buildRateLimitChannelKey(target: ChannelTarget): string {
  return [
    encodeURIComponent(target.platform),
    encodeURIComponent(target.botId),
    encodeURIComponent(target.channelId),
  ].join(RATE_LIMIT_KEY_DELIMITER)
}

function adjustEndIndexForSurrogatePair(text: string, endIndex: number): number {
  if (endIndex <= 0 || endIndex >= text.length) return endIndex
  const prevCode = text.charCodeAt(endIndex - 1)
  if (prevCode >= HIGH_SURROGATE_MIN && prevCode <= HIGH_SURROGATE_MAX) {
    return endIndex - 1
  }
  return endIndex
}

function parseOpeningFence(line: string, maxChars: number): FenceState | null {
  const match = OPENING_FENCE_PATTERN.exec(line)
  if (match === null) return null
  const indent = match[FENCE_INDENT_CAPTURE_GROUP] ?? ''
  const marker = match[FENCE_MARKER_CAPTURE_GROUP] ?? ''
  const infoString = match[FENCE_INFO_CAPTURE_GROUP] ?? ''
  const markerChar = marker[0] ?? ''
  // CommonMark rule: backtick fence info strings cannot contain backticks (inline code span).
  if (markerChar === BACKTICK_CHAR && infoString.includes(BACKTICK_CHAR)) {
    return null
  }
  const minFenceBudget =
    indent.length + marker.length * FENCE_PAIR_MULTIPLIER + FENCE_OVERHEAD_RESERVE_CHARS
  if (minFenceBudget > maxChars) {
    return null
  }
  const maxOpenLineChars = maxChars - marker.length - FENCE_OVERHEAD_RESERVE_CHARS
  const boundedOpenLine =
    line.length > maxOpenLineChars ? line.slice(0, maxOpenLineChars).trimEnd() : line
  return {
    markerChar,
    markerLength: marker.length,
    openLine: boundedOpenLine,
    closeLine: markerChar.repeat(marker.length),
  }
}

function isClosingFence(line: string, activeFence: FenceState): boolean {
  const match = CLOSING_FENCE_PATTERN.exec(line)
  if (match === null) return false
  const marker = match[1] ?? ''
  return marker[0] === activeFence.markerChar && marker.length >= activeFence.markerLength
}

function findSemanticLineSplitIndex(line: string, maxLength: number): number {
  const safeMax = adjustEndIndexForSurrogatePair(line, Math.min(line.length, maxLength))
  if (safeMax >= line.length) return line.length

  const minBreakIndex = Math.floor(safeMax * MIN_SEMANTIC_SPLIT_RATIO)
  let bestWhitespace = -1

  for (let index = safeMax - 1; index >= minBreakIndex; index -= 1) {
    const char = line[index] ?? ''
    if (SENTENCE_BREAK_CHARS.has(char)) {
      return index + 1
    }
    if (ASCII_SENTENCE_BREAK_CHARS.has(char) && WHITESPACE_BREAK_CHARS.has(line[index + 1] ?? '')) {
      return index + 1
    }
    if (bestWhitespace === -1 && WHITESPACE_BREAK_CHARS.has(char)) {
      bestWhitespace = index + 1
    }
  }

  return bestWhitespace !== -1 ? bestWhitespace : Math.max(1, safeMax)
}

function splitLongTextLine(line: string, maxLength: number, isInsideFence: boolean): string[] {
  const segments: string[] = []
  let remaining = line

  while (remaining.length > maxLength) {
    const splitAt = isInsideFence
      ? Math.max(1, adjustEndIndexForSurrogatePair(remaining, maxLength))
      : findSemanticLineSplitIndex(remaining, maxLength)
    const piece = remaining.slice(0, splitAt)
    segments.push(piece)
    remaining = isInsideFence ? remaining.slice(splitAt) : remaining.slice(splitAt).trimStart()
  }

  if (remaining.length > 0) {
    segments.push(remaining)
  }
  return segments
}

function validateChunkMaxChars(maxChars: number): number {
  if (!Number.isFinite(maxChars) || Math.trunc(maxChars) < MIN_VALID_CHUNK_CHARS) {
    throw new ElysiaError({
      code: FusionErrorCode.INVALID_CONFIG,
      domain: ErrorDomain.AGENT,
      message: `IM chunk maxChars must be an integer >= ${String(MIN_VALID_CHUNK_CHARS)}`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { maxChars },
    })
  }
  return Math.trunc(maxChars)
}

type FencePendingMode = 'none' | 'fresh' | 'reopen'

class MarkdownChunkAccumulator {
  readonly #maxChars: number
  readonly #chunks: string[] = []
  #current = ''
  #activeFence: FenceState | null = null
  #fencePendingMode: FencePendingMode = 'none'

  constructor(maxChars: number) {
    this.#maxChars = maxChars
  }

  pushLine(line: string): void {
    if (this.#activeFence === null) {
      this.#pushOutsideFenceLine(line)
      return
    }
    this.#pushInsideFenceLine(line, this.#activeFence)
  }

  finish(): readonly string[] {
    this.#emitCurrentChunk(false)
    return Object.freeze(this.#chunks)
  }

  #pushOutsideFenceLine(line: string): void {
    const openingFence = parseOpeningFence(line, this.#maxChars)
    if (openingFence !== null) {
      this.#beginCodeFence(openingFence)
      return
    }

    const candidate = this.#current.length === 0 ? line : `${this.#current}${NEWLINE}${line}`
    if (candidate.length <= this.#maxChars) {
      this.#current = candidate
      return
    }

    this.#flushWithParagraphPreference()
    if (line.length <= this.#maxChars) {
      this.#current = this.#current.length === 0 ? line : `${this.#current}${NEWLINE}${line}`
      if (this.#current.length > this.#maxChars) {
        this.#emitCurrentChunk(false)
        this.#current = line
      }
      return
    }

    this.#emitCurrentChunk(false)
    this.#pushOversizedPlainLine(line)
  }

  #beginCodeFence(fence: FenceState): void {
    this.#activeFence = fence
    this.#fencePendingMode = 'fresh'
  }

  #pushInsideFenceLine(line: string, fence: FenceState): void {
    if (isClosingFence(line, fence)) {
      this.#closeCodeFence(fence)
      return
    }

    const closeReserve = 1 + fence.closeLine.length
    const availableInChunk = this.#maxChars - closeReserve

    if (this.#fencePendingMode !== 'none') {
      this.#pushFirstPendingFenceLine(line, fence, availableInChunk)
      return
    }

    const candidate = `${this.#current}${NEWLINE}${line}`
    if (candidate.length <= availableInChunk) {
      this.#current = candidate
      return
    }

    this.#emitCurrentChunk(true)
    this.#pushFirstPendingFenceLine(line, fence, availableInChunk)
  }

  #pushFirstPendingFenceLine(line: string, fence: FenceState, availableInChunk: number): void {
    const openBlock = `${fence.openLine}${NEWLINE}${line}`
    if (this.#current.length > 0) {
      const combined = `${this.#current}${NEWLINE}${openBlock}`
      if (combined.length <= availableInChunk) {
        this.#current = combined
        this.#fencePendingMode = 'none'
        return
      }
      // Flush preceding prose cleanly before starting the code fence in a fresh chunk.
      this.#emitProseBeforeFence()
    }

    this.#fencePendingMode = 'none'
    if (openBlock.length <= availableInChunk) {
      this.#current = openBlock
      return
    }

    this.#current = fence.openLine
    this.#pushOversizedCodeLine(line, fence, availableInChunk)
  }

  #closeCodeFence(fence: FenceState): void {
    if (this.#fencePendingMode === 'reopen') {
      // Previous chunk already auto-closed the fence; avoid emitting an empty code block.
      this.#activeFence = null
      this.#fencePendingMode = 'none'
      return
    }

    if (this.#fencePendingMode === 'fresh') {
      const emptyBlock = `${fence.openLine}${NEWLINE}${fence.closeLine}`
      const combined =
        this.#current.length === 0 ? emptyBlock : `${this.#current}${NEWLINE}${emptyBlock}`
      if (combined.length <= this.#maxChars) {
        this.#current = combined
      } else {
        this.#emitProseBeforeFence()
        this.#current = emptyBlock
      }
      this.#activeFence = null
      this.#fencePendingMode = 'none'
      return
    }

    const candidate = `${this.#current}${NEWLINE}${fence.closeLine}`
    if (candidate.length <= this.#maxChars) {
      this.#current = candidate
    } else {
      this.#emitCurrentChunk(true)
    }
    this.#activeFence = null
    this.#fencePendingMode = 'none'
  }

  #pushOversizedPlainLine(line: string): void {
    const pieces = splitLongTextLine(line, this.#maxChars, false)
    for (let idx = 0; idx < pieces.length; idx += 1) {
      const piece = pieces[idx] ?? ''
      if (idx < pieces.length - 1) {
        this.#chunks.push(piece)
      } else {
        this.#current = piece
      }
    }
  }

  #pushOversizedCodeLine(line: string, fence: FenceState, availableInChunk: number): void {
    const singleLineBudget = Math.max(1, availableInChunk - fence.openLine.length - 1)
    const pieces = splitLongTextLine(line, singleLineBudget, true)
    for (let idx = 0; idx < pieces.length; idx += 1) {
      const piece = pieces[idx] ?? ''
      if (this.#current.length === 0) {
        this.#current = fence.openLine
      }
      const nextText = `${this.#current}${NEWLINE}${piece}`
      if (nextText.length > availableInChunk && this.#current.length > fence.openLine.length) {
        this.#emitCurrentChunk(true)
        this.#current = `${fence.openLine}${NEWLINE}${piece}`
      } else {
        this.#current = nextText
      }
      if (idx < pieces.length - 1) {
        this.#emitCurrentChunk(true)
      }
    }
    this.#fencePendingMode = 'none'
  }

  #emitProseBeforeFence(): void {
    const trimmed = this.#current.trimEnd()
    if (trimmed.length > 0) {
      this.#chunks.push(trimmed)
    }
    this.#current = ''
  }

  #flushWithParagraphPreference(): void {
    const minBoundary = Math.floor(this.#maxChars * MIN_SEMANTIC_SPLIT_RATIO)
    const breakIdx = this.#current.lastIndexOf(PARAGRAPH_SEPARATOR)
    if (breakIdx >= minBoundary) {
      const head = this.#current.slice(0, breakIdx).trimEnd()
      const tail = this.#current.slice(breakIdx + PARAGRAPH_SEPARATOR.length).trimStart()
      if (head.length > 0) {
        this.#chunks.push(head)
      }
      this.#current = tail
      return
    }
    this.#emitCurrentChunk(false)
  }

  #emitCurrentChunk(shouldAutoCloseFence: boolean): void {
    const trimmedCheck = this.#current.trim()
    if (trimmedCheck.length === 0) {
      this.#current = ''
      return
    }

    if (shouldAutoCloseFence && this.#activeFence !== null) {
      this.#chunks.push(`${this.#current}${NEWLINE}${this.#activeFence.closeLine}`)
      this.#current = ''
      this.#fencePendingMode = 'reopen'
      return
    }

    if (this.#activeFence !== null && this.#fencePendingMode === 'none') {
      // Safeguard if source Markdown itself lacked a closing fence before EOF.
      this.#chunks.push(`${this.#current}${NEWLINE}${this.#activeFence.closeLine}`)
      this.#current = ''
      this.#activeFence = null
      return
    }

    this.#chunks.push(this.#current.trimEnd())
    this.#current = ''
  }
}

/**
 * Split Markdown text into IM-safe semantic chunks bounded by `maxChars` while
 * maintaining a CommonMark fenced-code-block state machine that automatically closes
 * open ```` ``` ```` / `~~~` fences at chunk boundaries and reopens them (preserving
 * language info strings) at the start of the next chunk.
 *
 * @param rawText - Markdown or plain-text reply produced by the Agent.
 * @param options - Optional `maxChars` chunk budget (defaults to `1800`).
 * @returns Frozen ordered list of non-empty chunks each `<= maxChars`.
 */
export function chunkMarkdownForIm(rawText: string, options?: ImChunkOptions): readonly string[] {
  const maxChars = validateChunkMaxChars(options?.maxChars ?? DEFAULT_STREAM_CHUNK_MAX_CHARS)
  const normalized = rawText.replace(CRLF_PATTERN, NEWLINE).trim()
  if (normalized.length === 0) return Object.freeze([])
  if (normalized.length <= maxChars) return Object.freeze([normalized])

  const accumulator = new MarkdownChunkAccumulator(maxChars)
  const lines = normalized.split(NEWLINE)
  for (const line of lines) {
    accumulator.pushLine(line)
  }
  return accumulator.finish()
}

function createRateLimiterClosedError(): ElysiaError {
  return new ElysiaError({
    code: FusionErrorCode.RATE_LIMITER_CLOSED,
    domain: ErrorDomain.AGENT,
    message: 'ChannelRateLimiter was cleared while outbound send was waiting for a slot',
    httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
    retryable: true,
  })
}

function extractRetryAfterMs(error: unknown): number | null {
  if (!ElysiaError.is(error) || error.code !== ProtocolErrorCode.RATE_LIMITED) {
    return null
  }
  const retryAfter = error.details?.retryAfterMs
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.trunc(retryAfter)
  }
  return null
}

/**
 * Per-`(platform, botId, channelId)` shared slot-reservation rate limiter unifying all
 * outbound traffic (chunked text, status edits, tool summaries, approval notices) onto
 * a single paced token bucket with global `429 PROTO_RATE_LIMITED` cooldown deferral.
 */
export class ChannelRateLimiter {
  readonly #minIntervalMs: number
  readonly #burstSize: number
  readonly #scheduler: TimerScheduler
  readonly #buckets = new Map<string, ChannelBucketState>()
  #isClosed = false

  /**
   * Construct a {@link ChannelRateLimiter}.
   *
   * @param options - Steady interval, burst capacity, and optional injectable timer scheduler.
   */
  constructor(options?: ChannelRateLimiterOptions) {
    this.#minIntervalMs = normalizePositiveInt(
      options?.minIntervalMsPerChannel,
      DEFAULT_RATE_LIMIT_INTERVAL_MS,
    )
    this.#burstSize = normalizePositiveInt(options?.burstSize, DEFAULT_RATE_LIMIT_BURST)
    this.#scheduler = options?.scheduler ?? createDefaultTimerScheduler()
  }

  /**
   * Reserve the next permitted outbound send slot for `target`, pausing smoothly when
   * burst tokens are exhausted or the channel is in `429` cooldown.
   *
   * @param target - Persistent destination {@link ChannelTarget}.
   * @param signal - Optional cancellation signal aborting the queued wait immediately.
   */
  acquire(target: ChannelTarget, signal?: AbortSignal): Promise<void> {
    if (this.#isClosed) {
      return Promise.reject(createRateLimiterClosedError())
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason)
    }

    const nowMs = this.#scheduler.now()
    const bucket = this.#getOrCreateBucket(buildRateLimitChannelKey(target))
    this.#refillTokens(bucket, nowMs)

    if (bucket.queue.length === 0 && nowMs >= bucket.cooldownUntil && bucket.tokens >= 1) {
      if (bucket.tokens === this.#burstSize) {
        bucket.lastRefillAt = nowMs
      }
      bucket.tokens -= 1
      return Promise.resolve()
    }

    return this.#enqueueWaiter(bucket, signal)
  }

  /**
   * Apply a channel-wide cooldown window after receiving a platform `429 PROTO_RATE_LIMITED`
   * error so all queued outbound operations for the same channel back off together.
   *
   * @param target - Affected destination {@link ChannelTarget}.
   * @param retryAfterMs - Cooldown duration in milliseconds requested by the platform.
   */
  recordRateLimit(target: ChannelTarget, retryAfterMs: number): void {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return
    const nowMs = this.#scheduler.now()
    const bucket = this.#getOrCreateBucket(buildRateLimitChannelKey(target))
    bucket.cooldownUntil = Math.max(bucket.cooldownUntil, nowMs + Math.trunc(retryAfterMs))
    bucket.tokens = 0
    // Align refill baseline so the first slot opens right when retryAfterMs expires.
    bucket.lastRefillAt = bucket.cooldownUntil - this.#minIntervalMs
    if (bucket.queue.length > 0) {
      this.#scheduleNextPump(bucket, nowMs)
    }
  }

  /**
   * Execute `task` once a rate-limit slot for `target` is acquired, automatically
   * propagating any `PROTO_RATE_LIMITED` `retryAfterMs` into {@link recordRateLimit}.
   *
   * @typeParam TResult - Task return value type.
   * @param target - Destination {@link ChannelTarget}.
   * @param task - Outbound send or edit callback to execute inside the reserved slot.
   * @param signal - Optional cancellation signal.
   * @returns Result resolved by `task`.
   */
  async schedule<TResult>(
    target: ChannelTarget,
    task: () => Promise<TResult>,
    signal?: AbortSignal,
  ): Promise<TResult> {
    await this.acquire(target, signal)
    try {
      return await task()
    } catch (error: unknown) {
      const retryAfterMs = extractRetryAfterMs(error)
      if (retryAfterMs !== null) {
        this.recordRateLimit(target, retryAfterMs)
      }
      throw error
    }
  }

  /**
   * Cancel all pending channel timers, reject queued waiters, and clear internal buckets.
   */
  clear(): void {
    this.#isClosed = true
    const closedError = createRateLimiterClosedError()
    for (const bucket of this.#buckets.values()) {
      this.#clearBucketTimer(bucket)
      const waiters = bucket.queue.splice(0)
      for (const waiter of waiters) {
        waiter.cleanup()
        waiter.reject(closedError)
      }
    }
    this.#buckets.clear()
  }

  #getOrCreateBucket(key: string): ChannelBucketState {
    const existing = this.#buckets.get(key)
    if (existing !== undefined) return existing
    const created: ChannelBucketState = {
      key,
      tokens: this.#burstSize,
      lastRefillAt: this.#scheduler.now(),
      cooldownUntil: 0,
      queue: [],
      timerHandle: null,
    }
    this.#buckets.set(key, created)
    return created
  }

  #refillTokens(bucket: ChannelBucketState, nowMs: number): void {
    if (nowMs < bucket.cooldownUntil || nowMs <= bucket.lastRefillAt) return
    const elapsedMs = nowMs - bucket.lastRefillAt
    const addedTokens = Math.floor(elapsedMs / this.#minIntervalMs)
    if (addedTokens <= 0) return

    const nextTokens = Math.min(this.#burstSize, bucket.tokens + addedTokens)
    bucket.tokens = nextTokens
    bucket.lastRefillAt =
      nextTokens >= this.#burstSize
        ? nowMs
        : bucket.lastRefillAt + addedTokens * this.#minIntervalMs
  }

  #enqueueWaiter(bucket: ChannelBucketState, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = bucket.queue.indexOf(waiter)
        if (idx !== -1) bucket.queue.splice(idx, 1)
        waiter.cleanup()
        reject(signal?.reason)
      }

      const waiter: PendingRateWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener(ABORT_EVENT_NAME, onAbort)
        },
      }

      signal?.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
      bucket.queue.push(waiter)
      this.#scheduleNextPump(bucket, this.#scheduler.now())
    })
  }

  #scheduleNextPump(bucket: ChannelBucketState, nowMs: number): void {
    this.#clearBucketTimer(bucket)
    if (bucket.queue.length === 0) return

    const cooldownWaitMs = Math.max(0, bucket.cooldownUntil - nowMs)
    const tokenWaitMs =
      bucket.tokens >= 1
        ? 0
        : Math.max(1, this.#minIntervalMs - Math.max(0, nowMs - bucket.lastRefillAt))
    const delayMs = Math.max(cooldownWaitMs, tokenWaitMs)

    bucket.timerHandle = this.#scheduler.setTimeout(() => {
      bucket.timerHandle = null
      this.#pumpBucket(bucket)
    }, delayMs)
  }

  #pumpBucket(bucket: ChannelBucketState): void {
    if (this.#isClosed) return
    const nowMs = this.#scheduler.now()
    this.#refillTokens(bucket, nowMs)

    while (bucket.queue.length > 0 && nowMs >= bucket.cooldownUntil && bucket.tokens >= 1) {
      const waiter = bucket.queue.shift()
      if (waiter === undefined) break
      bucket.tokens -= 1
      waiter.cleanup()
      waiter.resolve()
    }

    if (bucket.queue.length > 0) {
      this.#scheduleNextPump(bucket, nowMs)
    }
  }

  #clearBucketTimer(bucket: ChannelBucketState): void {
    if (bucket.timerHandle !== null) {
      this.#scheduler.clearTimeout(bucket.timerHandle)
      bucket.timerHandle = null
    }
  }
}

/**
 * Construct a new shared {@link ChannelRateLimiter}.
 *
 * @param options - Optional interval, burst, and timer scheduler settings.
 * @returns Configured {@link ChannelRateLimiter}.
 */
export function createChannelRateLimiter(options?: ChannelRateLimiterOptions): ChannelRateLimiter {
  return new ChannelRateLimiter(options)
}

function extractPinnedChannelTarget(
  payload: Readonly<Record<string, unknown>>,
): ChannelTarget | null {
  const metadata = payload.metadata
  if (!isPlainRecord(metadata)) return null
  const rawTarget = metadata.fusionTarget
  if (!isPlainRecord(rawTarget)) return null
  if (
    typeof rawTarget.platform !== 'string' ||
    rawTarget.platform.length === 0 ||
    typeof rawTarget.botId !== 'string' ||
    rawTarget.botId.length === 0 ||
    typeof rawTarget.channelId !== 'string' ||
    rawTarget.channelId.length === 0 ||
    typeof rawTarget.isDirect !== 'boolean'
  ) {
    return null
  }
  const target: {
    platform: string
    botId: string
    channelId: string
    isDirect: boolean
    guildId?: string
    threadId?: string
  } = {
    platform: rawTarget.platform,
    botId: rawTarget.botId,
    channelId: rawTarget.channelId,
    isDirect: rawTarget.isDirect,
  }
  if (typeof rawTarget.guildId === 'string') target.guildId = rawTarget.guildId
  if (typeof rawTarget.threadId === 'string') target.threadId = rawTarget.threadId
  return Object.freeze(target)
}

function extractAssistantTextFromPayload(payload: Readonly<Record<string, unknown>>): string {
  const rawContent = payload.content
  if (!Array.isArray(rawContent)) return ''
  const parts: string[] = []
  for (const block of rawContent) {
    if (
      isPlainRecord(block) &&
      block.type === ContentBlockType.TEXT &&
      typeof block.text === 'string'
    ) {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/**
 * Platform-adaptive outbound {@link StreamSubscriber} projecting `agent/event-appended`
 * events onto a persistent {@link ChannelTarget} via {@link StreamHub} monotonic anchor
 * queues, {@link chunkMarkdownForIm}, and {@link ChannelRateLimiter}.
 */
export class ChannelStreamProjector implements StreamSubscriber {
  /** Stable subscriber identifier unique to this session projector. */
  readonly id: string

  readonly #sessionId: string
  #target: ChannelTarget
  #capabilities: BotCapabilities
  readonly #streamHub: StreamHub
  readonly #rateLimiter: ChannelRateLimiter
  readonly #sendOutbound: ChannelStreamProjectorOptions['sendOutbound']
  readonly #editOutbound: ChannelStreamProjectorOptions['editOutbound']
  readonly #configuredEditThrottleMs: number
  readonly #configuredChunkMaxChars: number
  readonly #isToolSummaryEnabled: boolean
  readonly #now: () => number
  readonly #turns = new Map<string, TurnProjectionBuffer>()

  /**
   * Construct a {@link ChannelStreamProjector}.
   *
   * @param options - Session ID, persistent target, platform capabilities, hub, and limiter.
   */
  constructor(options: ChannelStreamProjectorOptions) {
    this.#sessionId = options.sessionId
    this.#target = Object.freeze({ ...options.target })
    this.#capabilities = options.capabilities
    this.#streamHub = options.streamHub
    this.#rateLimiter = options.rateLimiter
    this.#sendOutbound = options.sendOutbound
    this.#editOutbound = options.editOutbound
    this.#configuredEditThrottleMs = normalizePositiveInt(
      options.editThrottleMs,
      DEFAULT_STREAM_EDIT_THROTTLE_MS,
    )
    this.#configuredChunkMaxChars = normalizePositiveInt(
      options.chunkMaxChars,
      DEFAULT_STREAM_CHUNK_MAX_CHARS,
    )
    this.#isToolSummaryEnabled = options.isToolSummaryEnabled ?? true
    this.#now = options.now ?? Date.now
    this.id = `${PROJECTOR_ID_PREFIX}${options.sessionId}`
  }

  /**
   * Refresh the active persistent destination target and capabilities for subsequent turns
   * on the same logical session.
   *
   * @param target - Updated persistent {@link ChannelTarget}.
   * @param capabilities - Updated platform {@link BotCapabilities}.
   */
  updateRoute(target: ChannelTarget, capabilities: BotCapabilities): void {
    this.#target = Object.freeze({ ...target })
    this.#capabilities = capabilities
  }

  /** @inheritdoc */
  async onDelta(event: AgentTurnDeltaEvent): Promise<void> {
    if (
      !this.#capabilities.streamingEdit ||
      event.sessionId !== this.#sessionId ||
      event.chunk.type !== 'text_delta' ||
      event.chunk.text.length === 0
    ) {
      return
    }
    const anchorKey = this.#buildAnchorKey(event.turnId)
    if (this.#streamHub.getAnchorRank(anchorKey) === StatusRank.DONE) return

    const buffer = this.#getOrCreateTurnBuffer(event.turnId)
    if (buffer.hasDeliveredTerminal) return

    this.#appendStreamDraft(buffer, event.stepId, event.chunk.text)
    const trimmedDraft = buffer.streamedDraftText.trim()
    if (trimmedDraft.length === 0) return

    const nowMs = this.#now()
    if (this.#isEditThrottled(buffer, nowMs)) return

    const preview =
      chunkMarkdownForIm(trimmedDraft, { maxChars: this.#resolveEffectiveChunkMaxChars() })[0] ?? ''
    if (preview.length === 0) return

    buffer.lastEditAt = nowMs
    buffer.nextWorkingSeq += 1
    await this.#submitWorkingAnchorUpdate(anchorKey, buffer, preview)
  }

  /** @inheritdoc */
  async onEvent(record: AgentEventRecord): Promise<void> {
    if (record.sessionId !== this.#sessionId) return

    if (record.type === AgentEventType.TURN_STARTED) {
      this.#pinTurnTarget(record)
      return
    }
    if (record.type === AgentEventType.ASSISTANT_MESSAGE) {
      this.#recordAssistantStep(record)
      return
    }
    if (record.type === AgentEventType.TOOL_CALL) {
      await this.#handleToolCallProgress(record)
      return
    }
    if (record.type === AgentEventType.TURN_COMPLETED) {
      await this.#deliverTurnCompleted(record)
      return
    }
    if (record.type === AgentEventType.TURN_ERROR) {
      await this.#deliverTurnFailure(record, DEFAULT_ERROR_FALLBACK_TEXT)
      return
    }
    if (record.type === AgentEventType.TURN_ABORTED) {
      await this.#deliverTurnAbort(record)
    }
  }

  #pinTurnTarget(record: AgentEventRecord): void {
    const buffer = this.#getOrCreateTurnBuffer(record.turnId)
    const pinnedTarget = extractPinnedChannelTarget(record.payload)
    if (pinnedTarget !== null) {
      buffer.target = pinnedTarget
    }
  }

  #getOrCreateTurnBuffer(turnId: string): TurnProjectionBuffer {
    const existing = this.#turns.get(turnId)
    if (existing !== undefined) return existing
    const created: TurnProjectionBuffer = {
      target: this.#target,
      finalText: '',
      streamedDraftText: '',
      activeStepId: null,
      nextWorkingSeq: 0,
      isContinuingFromLength: false,
      anchorMessageId: null,
      lastRenderedContent: null,
      lastEditAt: null,
      hasDeliveredTerminal: false,
    }
    this.#turns.set(turnId, created)
    return created
  }

  #appendStreamDraft(buffer: TurnProjectionBuffer, stepId: string, textDelta: string): void {
    if (buffer.activeStepId !== stepId) {
      if (!buffer.isContinuingFromLength) {
        buffer.streamedDraftText = ''
      }
      buffer.activeStepId = stepId
    }
    buffer.streamedDraftText = `${buffer.streamedDraftText}${textDelta}`
  }

  #resolveEffectiveEditThrottleMs(): number {
    return Math.max(this.#configuredEditThrottleMs, this.#capabilities.minEditIntervalMs ?? 0)
  }

  #resolveEffectiveChunkMaxChars(): number {
    const safeCapLength = normalizePositiveInt(
      this.#capabilities.safeChunkLength,
      this.#configuredChunkMaxChars,
    )
    return Math.max(MIN_VALID_CHUNK_CHARS, Math.min(this.#configuredChunkMaxChars, safeCapLength))
  }

  #isEditThrottled(buffer: TurnProjectionBuffer, nowMs: number): boolean {
    if (buffer.lastEditAt === null) return false
    return nowMs - buffer.lastEditAt < this.#resolveEffectiveEditThrottleMs()
  }

  #recordAssistantStep(record: AgentEventRecord): void {
    const buffer = this.#getOrCreateTurnBuffer(record.turnId)
    const stepText = extractAssistantTextFromPayload(record.payload)
    const finishReason = record.payload.finishReason

    if (buffer.isContinuingFromLength) {
      buffer.finalText = `${buffer.finalText}${stepText}`
      buffer.isContinuingFromLength = finishReason === FinishReason.LENGTH
      return
    }

    if (stepText.length > 0 || finishReason !== FinishReason.TOOL_USE) {
      buffer.finalText = stepText
    }
    buffer.isContinuingFromLength = finishReason === FinishReason.LENGTH
  }

  async #handleToolCallProgress(record: AgentEventRecord): Promise<void> {
    if (!this.#capabilities.streamingEdit || !this.#isToolSummaryEnabled) return
    const buffer = this.#getOrCreateTurnBuffer(record.turnId)
    const nowMs = this.#now()
    if (this.#isEditThrottled(buffer, nowMs)) {
      return
    }

    const toolName =
      typeof record.payload.toolName === 'string' ? record.payload.toolName : DEFAULT_TOOL_NAME
    const progressText = `${DEFAULT_TOOL_WORKING_PREFIX}Running ${toolName}...`
    const anchorKey = this.#buildAnchorKey(record.turnId)

    buffer.lastEditAt = nowMs
    buffer.nextWorkingSeq = Math.max(buffer.nextWorkingSeq + 1, record.seq)
    await this.#submitWorkingAnchorUpdate(anchorKey, buffer, progressText)
  }

  async #submitWorkingAnchorUpdate(
    anchorKey: string,
    buffer: TurnProjectionBuffer,
    contentText: string,
  ): Promise<void> {
    await this.#streamHub.submitAnchorUpdate(anchorKey, {
      rank: StatusRank.WORKING,
      seq: buffer.nextWorkingSeq,
      content: contentText,
      apply: async (content) => {
        await this.#sendOrEditAnchor(buffer, content)
        buffer.lastEditAt = this.#now()
      },
    })
  }

  async #deliverTurnCompleted(record: AgentEventRecord): Promise<void> {
    const buffer = this.#getOrCreateTurnBuffer(record.turnId)
    const finalText = buffer.finalText.trim()
    const anchorKey = this.#buildAnchorKey(record.turnId)

    await this.#streamHub.submitAnchorUpdate(anchorKey, {
      rank: StatusRank.DONE,
      seq: record.seq,
      content: finalText,
      apply: async (content) => {
        if (content.length > 0) {
          await this.#deliverChunkedText(buffer, content)
        }
        buffer.hasDeliveredTerminal = true
      },
    })

    this.#cleanupTurn(record.turnId)
  }

  async #deliverTurnFailure(record: AgentEventRecord, fallbackNotice: string): Promise<void> {
    const buffer = this.#getOrCreateTurnBuffer(record.turnId)
    const errorMessage =
      typeof record.payload.errorMessage === 'string' &&
      record.payload.errorMessage.trim().length > 0
        ? `${fallbackNotice} (${record.payload.errorMessage.trim()})`
        : fallbackNotice
    const contentToDeliver =
      buffer.finalText.trim().length > 0 ? buffer.finalText.trim() : errorMessage
    const anchorKey = this.#buildAnchorKey(record.turnId)

    await this.#streamHub.submitAnchorUpdate(anchorKey, {
      rank: StatusRank.DONE,
      seq: record.seq,
      content: contentToDeliver,
      apply: async (content) => {
        await this.#deliverChunkedText(buffer, content)
        buffer.hasDeliveredTerminal = true
      },
    })

    this.#cleanupTurn(record.turnId)
  }

  async #deliverTurnAbort(record: AgentEventRecord): Promise<void> {
    const buffer = this.#turns.get(record.turnId)
    const anchorKey = this.#buildAnchorKey(record.turnId)

    await this.#streamHub.submitAnchorUpdate(anchorKey, {
      rank: StatusRank.DONE,
      seq: record.seq,
      content: DEFAULT_ABORT_NOTICE_TEXT,
      apply: async (content) => {
        if (buffer !== undefined && buffer.anchorMessageId !== null) {
          await this.#sendOrEditAnchor(buffer, content)
        }
      },
    })

    this.#cleanupTurn(record.turnId)
  }

  async #deliverChunkedText(buffer: TurnProjectionBuffer, text: string): Promise<void> {
    const chunks = chunkMarkdownForIm(text, { maxChars: this.#resolveEffectiveChunkMaxChars() })
    if (chunks.length === 0) return

    const target = buffer.target
    const firstChunk = chunks[0] ?? ''
    if (this.#capabilities.streamingEdit && buffer.anchorMessageId !== null) {
      await this.#sendOrEditAnchor(buffer, firstChunk)
      for (let idx = 1; idx < chunks.length; idx += 1) {
        const chunk = chunks[idx] ?? ''
        await this.#rateLimiter.schedule(target, () => this.#sendOutbound(target, chunk))
      }
      return
    }

    for (const chunk of chunks) {
      await this.#rateLimiter.schedule(target, () => this.#sendOutbound(target, chunk))
    }
  }

  async #sendOrEditAnchor(buffer: TurnProjectionBuffer, content: string): Promise<void> {
    if (buffer.anchorMessageId !== null && buffer.lastRenderedContent === content) {
      return
    }
    const target = buffer.target
    if (buffer.anchorMessageId !== null && this.#editOutbound !== undefined) {
      try {
        const messageId = buffer.anchorMessageId
        await this.#rateLimiter.schedule(
          target,
          () => this.#editOutbound?.(target, messageId, content) ?? Promise.resolve(),
        )
        buffer.lastRenderedContent = content
        return
      } catch {
        // Fallback: if platform edit fails (deleted/uneditable), send a fresh message.
        buffer.anchorMessageId = null
        buffer.lastRenderedContent = null
      }
    }

    const receipt = await this.#rateLimiter.schedule(target, () =>
      this.#sendOutbound(target, content),
    )
    const firstId = receipt.messageIds[0]
    if (!receipt.cancelled && firstId !== undefined) {
      buffer.anchorMessageId = firstId
      buffer.lastRenderedContent = content
    }
  }

  #buildAnchorKey(turnId: string): string {
    return `${this.#sessionId}:${turnId}`
  }

  #cleanupTurn(turnId: string): void {
    // Drop the buffered turn text while keeping StreamHub's bounded monotonic rank fence intact.
    this.#turns.delete(turnId)
  }
}

/**
 * Construct a platform-adaptive {@link ChannelStreamProjector}.
 *
 * @param options - Session ID, target, capabilities, hub, limiter, and send/edit hooks.
 * @returns Configured {@link ChannelStreamProjector}.
 */
export function createChannelStreamProjector(
  options: ChannelStreamProjectorOptions,
): ChannelStreamProjector {
  return new ChannelStreamProjector(options)
}
