/**
 * Bounded, redacted, zero-DB in-memory sliding ring buffer (`AmbientBuffer`) storing
 * recent group chatter per `(platform, channelId)` with cursor-based consumption so
 * ambient entries are never re-injected across consecutive Agent turns.
 */

import { createSecretRedactor, type SecretRedactor, VALUE_REDACTED_MARKER } from '@elysia-ai/kernel'
import {
  DEFAULT_AMBIENT_MAX_AGE_MS,
  DEFAULT_AMBIENT_MAX_CHANNELS,
  DEFAULT_AMBIENT_MAX_CHARS,
  DEFAULT_AMBIENT_MAX_MESSAGES,
} from './config.ts'

const CHANNEL_KEY_DELIMITER = ':'
const DEFAULT_CONSUMER_KEY = '__default__'
const MAX_CURSORS_PER_CHANNEL = 128
const MAX_DISPLAY_NAME_CHARS = 80
const TRUNCATION_ELLIPSIS = '…'
const HIGH_SURROGATE_MIN = 0xd800
const HIGH_SURROGATE_MAX = 0xdbff

// Linear single-pass patterns (zero nested quantifiers) supplementing kernel SecretRedactor.
const INLINE_KEY_VALUE_SECRET_PATTERN =
  /\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"<>]+)/gi
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/g
const CONTROL_CHAR_PATTERN = /[\r\n\t\0]+/g

/**
 * Sanitized ambient group message stored inside the in-memory sliding ring buffer.
 */
export interface AmbientMessageEntry {
  /** Platform message identifier used for recall/edit synchronization and deduplication. */
  readonly messageId: string
  /** Unified internal user ID (`users.id`), or `null` for anonymous speakers. */
  readonly userId: string | null
  /** Sanitized speaker display name. */
  readonly displayName: string
  /** Authenticated speaker role/level identifier (e.g. `'member'`, `'admin'`). */
  readonly role: string
  /** Redacted and length-bounded plain-text excerpt of the message. */
  readonly text: string
  /** UTC epoch milliseconds when the message was created. */
  readonly timestamp: number
}

/**
 * Configuration options accepted by {@link AmbientBuffer}.
 */
export interface AmbientBufferOptions {
  /** Maximum retained entries per channel ring buffer (defaults to `20`). */
  readonly maxMessagesPerChannel?: number
  /** Entry retention TTL in milliseconds (defaults to `900000`, i.e. 15 minutes). */
  readonly maxAgeMs?: number
  /** Maximum characters kept per message text after redaction (defaults to `300`). */
  readonly maxCharsPerMessage?: number
  /** Maximum distinct channels tracked before LRU eviction (defaults to `1000`). */
  readonly maxTrackedChannels?: number
  /** Optional shared kernel {@link SecretRedactor} scrubbing registered runtime secrets. */
  readonly redactor?: SecretRedactor
  /** Optional injectable wall clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Options controlling cursor-tracked ambient consumption in {@link AmbientBuffer.consume}.
 */
export interface AmbientConsumeOptions {
  /** Logical consumer cursor key (typically `conversationKey`; defaults to channel-wide cursor). */
  readonly consumerKey?: string
  /** Optional native thread identifier isolating sibling threads under the same parent channel. */
  readonly threadId?: string
  /** Message IDs to exclude from the returned batch (e.g. the triggering user turn itself). */
  readonly excludeMessageIds?: ReadonlySet<string>
  /** Optional per-channel cap narrowing how many unread entries to return. */
  readonly maxMessages?: number
  /** Optional explicit clock timestamp overriding the buffer's clock. */
  readonly now?: number
}

interface StoredAmbientItem {
  readonly cursorSeq: number
  entry: AmbientMessageEntry
}

interface ChannelRingState {
  readonly items: StoredAmbientItem[]
  readonly cursors: Map<string, number>
  lastSeq: number
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function buildChannelKey(platform: string, channelId: string, threadId?: string): string {
  const baseKey = `${encodeURIComponent(platform)}${CHANNEL_KEY_DELIMITER}${encodeURIComponent(channelId)}`
  if (threadId !== undefined && threadId.length > 0) {
    return `${baseKey}${CHANNEL_KEY_DELIMITER}${encodeURIComponent(threadId)}`
  }
  return baseKey
}

function truncatePreservingSurrogates(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= TRUNCATION_ELLIPSIS.length) {
    return text.slice(0, maxChars)
  }
  let endIndex = maxChars - TRUNCATION_ELLIPSIS.length
  const lastCode = text.charCodeAt(endIndex - 1)
  if (lastCode >= HIGH_SURROGATE_MIN && lastCode <= HIGH_SURROGATE_MAX) {
    endIndex -= 1
  }
  return `${text.slice(0, endIndex)}${TRUNCATION_ELLIPSIS}`
}

function sanitizeAmbientText(rawText: string, maxChars: number, redactor: SecretRedactor): string {
  const kernelRedacted = redactor.redactString(rawText)
  const scrubbed = kernelRedacted
    .replace(INLINE_KEY_VALUE_SECRET_PATTERN, `$1${VALUE_REDACTED_MARKER}`)
    .replace(SK_TOKEN_PATTERN, VALUE_REDACTED_MARKER)
    .trim()
  return truncatePreservingSurrogates(scrubbed, maxChars)
}

function sanitizeDisplayName(rawName: string, redactor: SecretRedactor): string {
  const singleLine = redactor.redactString(rawName).replace(CONTROL_CHAR_PATTERN, ' ').trim()
  return truncatePreservingSurrogates(singleLine, MAX_DISPLAY_NAME_CHARS)
}

/**
 * Pure in-memory, bounded, redacted sliding ring buffer tracking per-`(platform, channelId)`
 * ambient chat context with LRU channel eviction, TTL expiration, recall/edit sync,
 * and monotonic consume cursors so previously injected messages are never duplicated.
 *
 * Performs strictly zero database I/O.
 */
export class AmbientBuffer {
  readonly #maxMessagesPerChannel: number
  readonly #maxAgeMs: number
  readonly #maxCharsPerMessage: number
  readonly #maxTrackedChannels: number
  readonly #redactor: SecretRedactor
  readonly #now: () => number
  readonly #channels = new Map<string, ChannelRingState>()

  /**
   * Construct an {@link AmbientBuffer} with bounded ring, TTL, truncation, and redaction limits.
   *
   * @param options - Optional capacity, TTL, truncation, redactor, and clock overrides.
   */
  constructor(options?: AmbientBufferOptions) {
    this.#maxMessagesPerChannel = normalizePositiveInt(
      options?.maxMessagesPerChannel,
      DEFAULT_AMBIENT_MAX_MESSAGES,
    )
    this.#maxAgeMs = normalizePositiveInt(options?.maxAgeMs, DEFAULT_AMBIENT_MAX_AGE_MS)
    this.#maxCharsPerMessage = normalizePositiveInt(
      options?.maxCharsPerMessage,
      DEFAULT_AMBIENT_MAX_CHARS,
    )
    this.#maxTrackedChannels = normalizePositiveInt(
      options?.maxTrackedChannels,
      DEFAULT_AMBIENT_MAX_CHANNELS,
    )
    this.#redactor = options?.redactor ?? createSecretRedactor()
    this.#now = options?.now ?? Date.now
  }

  /** Number of channels currently tracked in memory. */
  get trackedChannelCount(): number {
    return this.#channels.size
  }

  /**
   * Record an inbound ambient message into the channel's sliding ring buffer after
   * secret redaction and length truncation.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param rawEntry - Raw ambient entry metadata and plain text.
   * @param threadId - Optional native thread identifier isolating sibling threads.
   * @returns Stored sanitized {@link AmbientMessageEntry}, or `null` if text was empty.
   */
  record(
    platform: string,
    channelId: string,
    rawEntry: AmbientMessageEntry,
    threadId?: string,
  ): AmbientMessageEntry | null {
    const sanitizedText = sanitizeAmbientText(
      rawEntry.text,
      this.#maxCharsPerMessage,
      this.#redactor,
    )
    if (sanitizedText.length === 0) return null

    const nowMs = this.#now()
    if (this.#isExpired(rawEntry.timestamp, nowMs)) return null

    const sanitizedEntry: AmbientMessageEntry = Object.freeze({
      messageId: rawEntry.messageId,
      userId: rawEntry.userId,
      displayName: sanitizeDisplayName(rawEntry.displayName, this.#redactor),
      role: rawEntry.role,
      text: sanitizedText,
      timestamp: rawEntry.timestamp,
    })

    const state = this.#getOrCreateChannelState(buildChannelKey(platform, channelId, threadId))
    this.#pruneExpiredItems(state, nowMs)
    this.#upsertRingItem(state, sanitizedEntry)
    return sanitizedEntry
  }

  /**
   * Synchronize an edited message in memory so updated content replaces the earlier
   * excerpt without breaking ordering or redaction guarantees.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param messageId - Platform message ID that was edited.
   * @param updatedText - New plain-text content of the message.
   * @param threadId - Optional native thread identifier isolating sibling threads.
   * @returns `true` if a matching buffered entry was updated.
   */
  updateMessage(
    platform: string,
    channelId: string,
    messageId: string,
    updatedText: string,
    threadId?: string,
  ): boolean {
    const state = this.#channels.get(buildChannelKey(platform, channelId, threadId))
    if (state === undefined) return false

    const target = state.items.find((item) => item.entry.messageId === messageId)
    if (target === undefined) return false

    const sanitizedText = sanitizeAmbientText(updatedText, this.#maxCharsPerMessage, this.#redactor)
    if (sanitizedText.length === 0) {
      return this.deleteMessage(platform, channelId, messageId, threadId)
    }
    target.entry = Object.freeze({ ...target.entry, text: sanitizedText })
    return true
  }

  /**
   * Erase a recalled or deleted message from the channel's in-memory buffer so deleted
   * content can never leak into subsequent Agent prompts.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param messageId - Platform message ID that was deleted or recalled.
   * @param threadId - Optional native thread identifier isolating sibling threads.
   * @returns `true` if a matching buffered entry was removed.
   */
  deleteMessage(
    platform: string,
    channelId: string,
    messageId: string,
    threadId?: string,
  ): boolean {
    const state = this.#channels.get(buildChannelKey(platform, channelId, threadId))
    if (state === undefined) return false

    const idx = state.items.findIndex((item) => item.entry.messageId === messageId)
    if (idx === -1) return false
    state.items.splice(idx, 1)
    return true
  }

  /**
   * Read unread ambient entries since the consumer's last cursor and advance the cursor
   * monotonically so consumed messages are never injected twice.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param options - Optional consumer key, thread ID, excluded trigger message IDs, cap, and clock.
   * @returns Frozen chronological list of newly consumed {@link AmbientMessageEntry} items.
   */
  consume(
    platform: string,
    channelId: string,
    options?: AmbientConsumeOptions,
  ): readonly AmbientMessageEntry[] {
    const key = buildChannelKey(platform, channelId, options?.threadId)
    const state = this.#touchChannelState(key)
    if (state === undefined) return Object.freeze([])

    const nowMs = options?.now ?? this.#now()
    this.#pruneExpiredItems(state, nowMs)

    const consumerKey = options?.consumerKey ?? DEFAULT_CONSUMER_KEY
    const lastConsumedSeq = state.cursors.get(consumerKey) ?? 0
    const excludedIds = options?.excludeMessageIds
    const unread: AmbientMessageEntry[] = []

    for (const item of state.items) {
      if (item.cursorSeq <= lastConsumedSeq) continue
      if (excludedIds?.has(item.entry.messageId)) continue
      unread.push(item.entry)
    }

    this.#recordConsumerCursor(state, consumerKey, state.lastSeq)
    const maxCount = normalizePositiveInt(options?.maxMessages, this.#maxMessagesPerChannel)
    const bounded = unread.length > maxCount ? unread.slice(unread.length - maxCount) : unread
    return Object.freeze(bounded)
  }

  /**
   * Return a read-only snapshot of all non-expired ambient entries for a channel without
   * advancing any consumption cursor.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param now - Optional explicit clock timestamp overriding the buffer's clock.
   * @param threadId - Optional native thread identifier isolating sibling threads.
   * @returns Frozen chronological snapshot of buffered {@link AmbientMessageEntry} items.
   */
  getSnapshot(
    platform: string,
    channelId: string,
    now?: number,
    threadId?: string,
  ): readonly AmbientMessageEntry[] {
    const state = this.#channels.get(buildChannelKey(platform, channelId, threadId))
    if (state === undefined) return Object.freeze([])

    this.#pruneExpiredItems(state, now ?? this.#now())
    return Object.freeze(state.items.map((item) => item.entry))
  }

  /**
   * Clear all buffered entries and consume cursors for a single channel or thread.
   *
   * @param platform - Platform identifier.
   * @param channelId - Channel or group identifier.
   * @param threadId - Optional native thread identifier isolating sibling threads.
   */
  clearChannel(platform: string, channelId: string, threadId?: string): void {
    this.#channels.delete(buildChannelKey(platform, channelId, threadId))
  }

  /**
   * Clear all tracked channels, buffered entries, and cursors across the buffer.
   */
  clearAll(): void {
    this.#channels.clear()
  }

  #isExpired(timestamp: number, nowMs: number): boolean {
    if (!Number.isFinite(timestamp) || !Number.isFinite(nowMs)) return true
    return nowMs - timestamp >= this.#maxAgeMs
  }

  #touchChannelState(key: string): ChannelRingState | undefined {
    const existing = this.#channels.get(key)
    if (existing === undefined) return undefined
    this.#channels.delete(key)
    this.#channels.set(key, existing)
    return existing
  }

  #getOrCreateChannelState(key: string): ChannelRingState {
    const existing = this.#touchChannelState(key)
    if (existing !== undefined) return existing

    if (this.#channels.size >= this.#maxTrackedChannels) {
      const oldestKey = this.#channels.keys().next().value
      if (oldestKey !== undefined) this.#channels.delete(oldestKey)
    }

    const created: ChannelRingState = {
      items: [],
      cursors: new Map<string, number>(),
      lastSeq: 0,
    }
    this.#channels.set(key, created)
    return created
  }

  #pruneExpiredItems(state: ChannelRingState, nowMs: number): void {
    let writeIndex = 0
    for (let readIndex = 0; readIndex < state.items.length; readIndex += 1) {
      const item = state.items[readIndex]
      if (item !== undefined && !this.#isExpired(item.entry.timestamp, nowMs)) {
        state.items[writeIndex] = item
        writeIndex += 1
      }
    }
    if (writeIndex < state.items.length) {
      state.items.length = writeIndex
    }
  }

  #upsertRingItem(state: ChannelRingState, entry: AmbientMessageEntry): void {
    const existingIdx = state.items.findIndex((item) => item.entry.messageId === entry.messageId)
    if (existingIdx !== -1) {
      const existing = state.items[existingIdx]
      if (existing !== undefined) existing.entry = entry
      return
    }

    state.lastSeq += 1
    state.items.push({ cursorSeq: state.lastSeq, entry })
    const overflow = state.items.length - this.#maxMessagesPerChannel
    if (overflow > 0) {
      state.items.splice(0, overflow)
    }
  }

  #recordConsumerCursor(state: ChannelRingState, consumerKey: string, seq: number): void {
    if (state.cursors.has(consumerKey)) {
      state.cursors.delete(consumerKey)
    } else if (state.cursors.size >= MAX_CURSORS_PER_CHANNEL) {
      const oldestCursorKey = state.cursors.keys().next().value
      if (oldestCursorKey !== undefined) state.cursors.delete(oldestCursorKey)
    }
    state.cursors.set(consumerKey, seq)
  }
}

/**
 * Construct a new in-memory {@link AmbientBuffer}.
 *
 * @param options - Optional capacity, TTL, truncation, redactor, and clock overrides.
 * @returns Configured {@link AmbientBuffer}.
 */
export function createAmbientBuffer(options?: AmbientBufferOptions): AmbientBuffer {
  return new AmbientBuffer(options)
}
