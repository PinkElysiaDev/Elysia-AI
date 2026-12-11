/**
 * Bounded TTL store tracking degraded `/act <N>` button action mappings emitted on
 * non-native-button IM platforms (`capabilities.nativeButtons === false`).
 */

import type { DegradedButtonAction, OutboundSentRecord } from '@elysia-ai/protocol'

/** Default maximum entries tracked per index map (`byMessage` and `latestByChannel`). */
export const DEFAULT_DEGRADED_ACTIONS_CAPACITY = 512

/** Default expiration window for degraded `/act <N>` cards (15 minutes). */
export const DEFAULT_DEGRADED_ACTIONS_TTL_MS = 15 * 60 * 1_000

const KEY_DELIMITER = '\0'
const DEGRADED_ACTION_COMMAND_PATTERN = /^\/act\s+([1-9]\d*)$/i

/** Configuration overrides for {@link DegradedActionStore}. */
export interface DegradedActionStoreOptions {
  readonly capacity?: number
  readonly ttlMs?: number
}

/** Resolution result returned by {@link DegradedActionStore.resolve}. */
export interface ResolvedDegradedAction {
  readonly action: DegradedButtonAction
  readonly messageId: string
}

interface TrackedDegradedCard {
  readonly messageId: string
  readonly actions: readonly DegradedButtonAction[]
  readonly expiresAt: number
}

function buildChannelKey(platform: string, botId: string, channelId: string): string {
  return `${platform}${KEY_DELIMITER}${botId}${KEY_DELIMITER}${channelId}`
}

function buildMessageKey(channelKey: string, messageId: string): string {
  return `${channelKey}${KEY_DELIMITER}${messageId}`
}

function upsertBounded<K, V>(map: Map<K, V>, key: K, value: V, capacity: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= capacity) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) map.delete(oldestKey)
  }
  map.set(key, value)
}

/**
 * Parse a degraded button fallback invocation such as `/act 1` into its 1-based action index.
 *
 * @param text - Trimmed message text (with optional mentions already omitted).
 * @returns Positive integer action index, or `null` when text is not a `/act <N>` command.
 */
export function parseDegradedActionIndex(text: string): number | null {
  const match = DEGRADED_ACTION_COMMAND_PATTERN.exec(text.trim())
  if (match === null) return null
  const parsed = Number.parseInt(match[1] ?? '', 10)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
}

/**
 * Bounded LRU + TTL index mapping sent degraded button cards to their original `actionId`s
 * by both `(platform, botId, channelId, messageId)` and latest card per channel.
 */
export class DegradedActionStore {
  readonly #capacity: number
  readonly #ttlMs: number
  readonly #byMessage = new Map<string, TrackedDegradedCard>()
  readonly #latestByChannel = new Map<string, TrackedDegradedCard>()

  constructor(options: DegradedActionStoreOptions = {}) {
    this.#capacity =
      options.capacity !== undefined && Number.isFinite(options.capacity) && options.capacity >= 1
        ? Math.trunc(options.capacity)
        : DEFAULT_DEGRADED_ACTIONS_CAPACITY
    this.#ttlMs =
      options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs >= 1
        ? Math.trunc(options.ttlMs)
        : DEFAULT_DEGRADED_ACTIONS_TTL_MS
  }

  /**
   * Record all degraded button actions attached to an {@link OutboundSentRecord}.
   */
  record(record: OutboundSentRecord, nowMs: number): void {
    const actions = record.degradedActions
    if (actions === undefined || actions.length === 0 || record.messageIds.length === 0) return

    const channelKey = buildChannelKey(
      record.target.platform,
      record.target.botId,
      record.target.channelId,
    )
    const primaryMessageId = record.messageIds[0]
    if (primaryMessageId === undefined) return

    const expiresAt = nowMs + this.#ttlMs
    const latestCard: TrackedDegradedCard = Object.freeze({
      messageId: primaryMessageId,
      actions,
      expiresAt,
    })
    upsertBounded(this.#latestByChannel, channelKey, latestCard, this.#capacity)

    for (const messageId of record.messageIds) {
      const card: TrackedDegradedCard =
        messageId === primaryMessageId
          ? latestCard
          : Object.freeze({ messageId, actions, expiresAt })
      upsertBounded(this.#byMessage, buildMessageKey(channelKey, messageId), card, this.#capacity)
    }
  }

  /**
   * Resolve a `/act <index>` invocation to its original degraded button action.
   *
   * When `quotedMessageId` is provided, only that exact card is queried to avoid accidentally
   * triggering a newer unrelated card. Without a quote, the most recent card in the channel is used.
   */
  resolve(params: {
    readonly platform: string
    readonly botId: string
    readonly channelId: string
    readonly actionIndex: number
    readonly nowMs: number
    readonly quotedMessageId?: string
  }): ResolvedDegradedAction | null {
    const channelKey = buildChannelKey(params.platform, params.botId, params.channelId)
    const entry =
      params.quotedMessageId !== undefined
        ? this.readValidEntry(
            this.#byMessage,
            buildMessageKey(channelKey, params.quotedMessageId),
            params.nowMs,
          )
        : this.readValidEntry(this.#latestByChannel, channelKey, params.nowMs)
    if (entry === null) return null

    const action = entry.actions.find((item) => item.index === params.actionIndex)
    if (action === undefined) return null
    return Object.freeze({ action, messageId: entry.messageId })
  }

  /** Evict all expired card entries as of `nowMs`. */
  sweepExpired(nowMs: number): void {
    for (const [key, entry] of this.#byMessage) {
      if (entry.expiresAt <= nowMs) this.#byMessage.delete(key)
    }
    for (const [key, entry] of this.#latestByChannel) {
      if (entry.expiresAt <= nowMs) this.#latestByChannel.delete(key)
    }
  }

  /** Clear all tracked entries. */
  clear(): void {
    this.#byMessage.clear()
    this.#latestByChannel.clear()
  }

  private readValidEntry(
    map: Map<string, TrackedDegradedCard>,
    key: string,
    nowMs: number,
  ): TrackedDegradedCard | null {
    const entry = map.get(key)
    if (entry === undefined) return null
    if (entry.expiresAt <= nowMs) {
      map.delete(key)
      return null
    }
    return entry
  }
}
