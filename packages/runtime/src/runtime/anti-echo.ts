import { createHash } from 'node:crypto'

/** Default maximum number of tracked outbound fingerprints in the anti-echo ring. */
export const DEFAULT_ANTI_ECHO_CAPACITY = 4096

/** Default lifetime in milliseconds for tracked outbound fingerprints. */
export const DEFAULT_ANTI_ECHO_TTL_MS = 15_000

/** Default maximum self-echo hops allowed before circuit-breaking. */
export const DEFAULT_MAX_SELF_ECHO_HOPS = 2

/** Extra burst headroom above `maxSelfEchoHops` for sliding-window self passthrough limiting. */
export const SELF_PASSTHROUGH_BURST_HEADROOM = 2

const FINGERPRINT_HASH_HEX_LENGTH = 16
const KEY_DELIMITER = ':'
const MESSAGE_ID_KEY_PREFIX = 'id'
const CONTENT_HASH_KEY_PREFIX = 'hash'
const BURST_WINDOW_KEY_PREFIX = 'burst'

/** Configuration options accepted by {@link AntiEchoGuard}. */
export interface AntiEchoGuardOptions {
  /** Maximum tracked fingerprint entries before oldest entries are evicted (defaults to `4096`). */
  readonly capacity?: number
  /** Entry retention window in milliseconds (defaults to `15000`). */
  readonly ttlMs?: number
  /** Optional dynamic TTL provider queried on record, lookup, and sweep for L0 config hot reload. */
  readonly getTtlMs?: () => number | undefined
}

/** Outbound message metadata recorded after delivery to detect self-echo loops. */
export interface AntiEchoRecordInput {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly messageIds: readonly string[]
  readonly text: string
  readonly echoHop: number
  readonly ttlMs?: number
  readonly now?: number
}

/** Inbound self-authored message lookup key evaluated against the anti-echo ring. */
export interface AntiEchoLookupInput {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly messageId?: string
  readonly text: string
  readonly now?: number
}

/** Input payload evaluated against the per-channel self-authored `passthrough` burst window. */
export interface AntiEchoPassthroughBurstInput {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly maxSelfEchoHops?: number
  readonly windowMs?: number
  readonly now?: number
}

/** Verdict returned by {@link AntiEchoGuard.tryConsumePassthroughSlot}. */
export interface AntiEchoPassthroughBurstVerdict {
  readonly isAllowed: boolean
  readonly currentCount: number
  readonly limit: number
  readonly windowMs: number
}

interface TrackedEchoEntry {
  readonly echoHop: number
  readonly recordedAt: number
  readonly pinnedTtlMs?: number
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function resolveTimestampMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? value : Date.now()
}

function normalizeHopCount(rawHop: number): number {
  if (!Number.isFinite(rawHop) || rawHop < 0) return 0
  return Math.trunc(rawHop)
}

function buildEchoKey(
  kindPrefix: string,
  platform: string,
  botId: string,
  channelId: string,
  token: string,
): string {
  return [
    kindPrefix,
    encodeURIComponent(platform),
    encodeURIComponent(botId),
    encodeURIComponent(channelId),
    encodeURIComponent(token),
  ].join(KEY_DELIMITER)
}

function buildChannelWindowKey(platform: string, botId: string, channelId: string): string {
  return [
    BURST_WINDOW_KEY_PREFIX,
    encodeURIComponent(platform),
    encodeURIComponent(botId),
    encodeURIComponent(channelId),
  ].join(KEY_DELIMITER)
}

function resolvePassthroughBurstLimit(rawMaxSelfEchoHops: number | undefined): number | null {
  if (rawMaxSelfEchoHops === undefined) {
    return DEFAULT_MAX_SELF_ECHO_HOPS + SELF_PASSTHROUGH_BURST_HEADROOM
  }
  if (!Number.isFinite(rawMaxSelfEchoHops)) return null
  return Math.max(0, Math.trunc(rawMaxSelfEchoHops)) + SELF_PASSTHROUGH_BURST_HEADROOM
}

/**
 * Compute a deterministic short SHA-256 hex digest of normalized plain text for
 * content-based self-echo correlation when platforms omit or rewrite message IDs.
 *
 * @param text - Plain-text message projection.
 * @returns 16-character lowercase hex digest.
 */
export function computeEchoContentFingerprint(text: string): string {
  return createHash('sha256')
    .update(text.trim())
    .digest('hex')
    .slice(0, FINGERPRINT_HASH_HEX_LENGTH)
}

/**
 * Determine whether an inbound self-echo hop count exceeds the configured safety limit.
 *
 * Non-finite hop counts fail closed (`true`) to prevent NaN/Infinity circuit-breaker bypasses.
 *
 * @param echoHop - Resolved hop count for the inbound self-authored event.
 * @param maxSelfEchoHops - Maximum allowed self-echo hops (defaults to {@link DEFAULT_MAX_SELF_ECHO_HOPS}).
 * @returns `true` when the message must be circuit-broken and dropped.
 */
export function isEchoHopExceeded(
  echoHop: number,
  maxSelfEchoHops: number = DEFAULT_MAX_SELF_ECHO_HOPS,
): boolean {
  if (!Number.isFinite(echoHop) || !Number.isFinite(maxSelfEchoHops)) return true
  return echoHop > Math.max(0, Math.trunc(maxSelfEchoHops))
}

/**
 * Fixed-capacity TTL ring tracking outbound message IDs and content fingerprints
 * to break self-echo amplification loops under `passthrough` or `observe-only` policies.
 */
export class AntiEchoGuard {
  readonly #capacity: number
  readonly #defaultTtlMs: number
  readonly #getTtlMs: (() => number | undefined) | undefined
  readonly #entries = new Map<string, TrackedEchoEntry>()
  readonly #passthroughWindows = new Map<string, number[]>()

  /**
   * Construct a bounded {@link AntiEchoGuard}.
   *
   * @param options - Optional capacity, static TTL, and dynamic TTL provider overrides.
   */
  constructor(options?: AntiEchoGuardOptions) {
    this.#capacity = resolvePositiveInt(options?.capacity, DEFAULT_ANTI_ECHO_CAPACITY)
    this.#defaultTtlMs = resolvePositiveInt(options?.ttlMs, DEFAULT_ANTI_ECHO_TTL_MS)
    this.#getTtlMs = options?.getTtlMs
  }

  /** Number of currently retained fingerprint entries. */
  get size(): number {
    return this.#entries.size
  }

  /**
   * Register outbound message IDs and content hash with their `echoHop` after delivery.
   *
   * @param input - Outbound platform coordinates, message IDs, text, and hop counter.
   */
  recordOutbound(input: AntiEchoRecordInput): void {
    const now = resolveTimestampMs(input.now)
    const pinnedTtlMs =
      input.ttlMs !== undefined ? resolvePositiveInt(input.ttlMs, this.#resolveTtlMs()) : undefined
    const hop = Math.max(1, normalizeHopCount(input.echoHop))
    const entry: TrackedEchoEntry = { echoHop: hop, recordedAt: now, pinnedTtlMs }

    for (const messageId of input.messageIds) {
      if (messageId.length === 0) continue
      const idKey = buildEchoKey(
        MESSAGE_ID_KEY_PREFIX,
        input.platform,
        input.botId,
        input.channelId,
        messageId,
      )
      this.#setBounded(idKey, entry)
    }

    const trimmedText = input.text.trim()
    if (trimmedText.length > 0) {
      const hashKey = buildEchoKey(
        CONTENT_HASH_KEY_PREFIX,
        input.platform,
        input.botId,
        input.channelId,
        computeEchoContentFingerprint(trimmedText),
      )
      this.#setBounded(hashKey, entry)
    }
  }

  /**
   * Resolve the tracked `echoHop` for an inbound self-authored message.
   *
   * Checks exact `messageId` first and falls back to the short-window content fingerprint.
   * Returns `0` when no unexpired outbound record matches.
   *
   * @param input - Inbound self-authored message coordinates.
   * @returns Tracked hop count (`>= 1` on match, `0` when untracked).
   */
  resolveEchoHop(input: AntiEchoLookupInput): number {
    const now = resolveTimestampMs(input.now)
    if (input.messageId !== undefined && input.messageId.length > 0) {
      const idKey = buildEchoKey(
        MESSAGE_ID_KEY_PREFIX,
        input.platform,
        input.botId,
        input.channelId,
        input.messageId,
      )
      const matchedById = this.#readLiveEntry(idKey, now)
      if (matchedById !== null) return matchedById.echoHop
    }

    const trimmedText = input.text.trim()
    if (trimmedText.length > 0) {
      const hashKey = buildEchoKey(
        CONTENT_HASH_KEY_PREFIX,
        input.platform,
        input.botId,
        input.channelId,
        computeEchoContentFingerprint(trimmedText),
      )
      const matchedByHash = this.#readLiveEntry(hashKey, now)
      if (matchedByHash !== null) return matchedByHash.echoHop
    }

    return 0
  }

  /**
   * Evaluate and consume a sliding-window burst slot for a self-authored `passthrough` message
   * scoped to `(platform, botId, channelId)`.
   *
   * Enforces a hard ceiling of `maxSelfEchoHops + 2` admissions within `windowMs` so platforms
   * that rewrite both `messageId` and message text cannot bypass fingerprint tracking into an
   * unbounded self-echo loop. Non-finite `maxSelfEchoHops` values fail closed.
   *
   * @param input - Channel coordinates, hop cap, sliding window duration, and timestamp.
   * @returns Frozen {@link AntiEchoPassthroughBurstVerdict} indicating admission or circuit-break.
   */
  tryConsumePassthroughSlot(input: AntiEchoPassthroughBurstInput): AntiEchoPassthroughBurstVerdict {
    const now = resolveTimestampMs(input.now)
    const windowMs = resolvePositiveInt(input.windowMs, this.#resolveTtlMs())
    const limit = resolvePassthroughBurstLimit(input.maxSelfEchoHops)
    if (limit === null) {
      return Object.freeze({ isAllowed: false, currentCount: 0, limit: 0, windowMs })
    }

    const key = buildChannelWindowKey(input.platform, input.botId, input.channelId)
    const cutoff = now - windowMs
    const existing = this.#passthroughWindows.get(key)
    const active = existing !== undefined ? existing.filter((ts) => ts > cutoff) : []

    if (active.length >= limit) {
      this.#setWindowBounded(key, active)
      return Object.freeze({ isAllowed: false, currentCount: active.length, limit, windowMs })
    }

    active.push(now)
    this.#setWindowBounded(key, active)
    return Object.freeze({ isAllowed: true, currentCount: active.length, limit, windowMs })
  }

  /**
   * Purge all entries whose TTL has elapsed as of `now`.
   *
   * @param now - Current UTC epoch milliseconds (defaults to `Date.now()`).
   * @returns Number of expired entries evicted.
   */
  sweepExpired(now: number = Date.now()): number {
    const safeNow = resolveTimestampMs(now)
    const currentTtlMs = this.#resolveTtlMs()
    let evicted = 0
    for (const [key, entry] of this.#entries) {
      if (this.#isEntryExpired(entry, safeNow, currentTtlMs)) {
        this.#entries.delete(key)
        evicted += 1
      }
    }
    this.#sweepExpiredWindows(safeNow - currentTtlMs)
    return evicted
  }

  /** Clear all tracked entries on service teardown. */
  clear(): void {
    this.#entries.clear()
    this.#passthroughWindows.clear()
  }

  #resolveTtlMs(): number {
    const dynamicTtl = this.#getTtlMs?.()
    return resolvePositiveInt(dynamicTtl, this.#defaultTtlMs)
  }

  #isEntryExpired(entry: TrackedEchoEntry, now: number, currentTtlMs: number): boolean {
    const effectiveTtlMs = entry.pinnedTtlMs ?? currentTtlMs
    return entry.recordedAt + effectiveTtlMs <= now
  }

  #readLiveEntry(key: string, now: number): TrackedEchoEntry | null {
    const entry = this.#entries.get(key)
    if (entry === undefined) return null
    if (this.#isEntryExpired(entry, now, this.#resolveTtlMs())) {
      this.#entries.delete(key)
      return null
    }
    return entry
  }

  #setBounded(key: string, entry: TrackedEchoEntry): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key)
    } else if (this.#entries.size >= this.#capacity) {
      const oldestKey = this.#entries.keys().next().value
      if (oldestKey !== undefined) this.#entries.delete(oldestKey)
    }
    this.#entries.set(key, entry)
  }

  #setWindowBounded(key: string, timestamps: number[]): void {
    if (timestamps.length === 0) {
      this.#passthroughWindows.delete(key)
      return
    }
    if (this.#passthroughWindows.has(key)) {
      this.#passthroughWindows.delete(key)
    } else if (this.#passthroughWindows.size >= this.#capacity) {
      const oldestKey = this.#passthroughWindows.keys().next().value
      if (oldestKey !== undefined) this.#passthroughWindows.delete(oldestKey)
    }
    this.#passthroughWindows.set(key, timestamps)
  }

  #sweepExpiredWindows(cutoffMs: number): void {
    for (const [key, timestamps] of this.#passthroughWindows) {
      const active = timestamps.filter((ts) => ts > cutoffMs)
      if (active.length === 0) {
        this.#passthroughWindows.delete(key)
      } else if (active.length !== timestamps.length) {
        this.#passthroughWindows.set(key, active)
      }
    }
  }
}
