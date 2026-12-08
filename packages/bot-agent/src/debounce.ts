/**
 * Per-`(conversationKey, userId)` sliding debounce coalescer (`MessageCoalescer`) with
 * bounded maximum wait (`maxCoalesceWaitMs`), batch size cap, and injectable timer/clock
 * scheduling for deterministic fake-timer testing with zero bare sleeps.
 */

import type { Awaitable } from '@elysia-ai/kernel'
import { DEFAULT_COALESCE_MAX_WAIT_MS, DEFAULT_COALESCE_WINDOW_MS } from './config.ts'

const KEY_DELIMITER = ':'
const DEFAULT_MAX_ITEMS_PER_BATCH = 50

/**
 * Injectable wall-clock and timer scheduler decoupling coalescing and rate-limiting
 * from wall-clock sleeps so tests can run deterministically under fake or manual clocks.
 */
export interface TimerScheduler {
  /** Return current UTC epoch milliseconds. */
  readonly now: () => number
  /** Schedule a one-shot callback after `delayMs` milliseconds and return an opaque handle. */
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown
  /** Cancel a previously scheduled timer handle. */
  readonly clearTimeout: (handle: unknown) => void
}

/**
 * Flush payload emitted by {@link MessageCoalescer} once a sliding window expires,
 * reaches `maxCoalesceWaitMs`, hits the per-batch item ceiling, or is flushed explicitly.
 *
 * @typeParam TItem - Immutable queued message item type.
 */
export interface CoalescedBatch<TItem> {
  /** Logical conversation key shared by all items in the batch. */
  readonly conversationKey: string
  /** Originating actor identifier shared by all items in the batch. */
  readonly userId: string
  /** Chronologically ordered items merged into this single Turn submission. */
  readonly items: readonly TItem[]
  /** Clock timestamp when the first item in this batch arrived. */
  readonly firstEnqueuedAt: number
  /** Clock timestamp when this batch was flushed. */
  readonly flushedAt: number
  /** Machine-readable trigger explaining why the batch flushed. */
  readonly reason: CoalesceFlushReason
}

/**
 * Canonical reasons explaining why a coalesced batch was flushed.
 */
export const CoalesceFlushReason = {
  WINDOW_ELAPSED: 'window_elapsed',
  MAX_WAIT_REACHED: 'max_wait_reached',
  BATCH_LIMIT_REACHED: 'batch_limit_reached',
  IMMEDIATE: 'immediate',
  MANUAL_FLUSH: 'manual_flush',
} as const

/** Union of valid {@link CoalesceFlushReason} string literals. */
export type CoalesceFlushReason = (typeof CoalesceFlushReason)[keyof typeof CoalesceFlushReason]

/**
 * Per-enqueue input submitted to {@link MessageCoalescer.enqueue}.
 *
 * @typeParam TItem - Immutable queued message item type.
 */
export interface CoalesceEnqueueInput<TItem> {
  /** Target conversation key isolating batches across channels/threads. */
  readonly conversationKey: string
  /** Originating actor identifier isolating batches per speaker. */
  readonly userId: string
  /** Immutable message payload to coalesce. */
  readonly item: TItem
  /** Optional per-channel sliding window override in milliseconds. */
  readonly windowMs?: number
  /** Optional per-channel maximum wait cap override in milliseconds. */
  readonly maxCoalesceWaitMs?: number
  /** When `true`, flush this item (and any pending items for the same key) immediately. */
  readonly shouldFlushImmediately?: boolean
}

/**
 * Configuration options accepted by {@link MessageCoalescer}.
 *
 * @typeParam TItem - Immutable queued message item type.
 */
export interface MessageCoalescerOptions<TItem> {
  /** Whether sliding debounce coalescing is enabled (defaults to `true`). */
  readonly isEnabled?: boolean
  /** Default sliding debounce window in milliseconds (defaults to `1000`). */
  readonly windowMs?: number
  /** Default hard ceiling in milliseconds from first item arrival (defaults to `3000`). */
  readonly maxCoalesceWaitMs?: number
  /** Maximum items accumulated before forcing an immediate flush (defaults to `50`). */
  readonly maxItemsPerBatch?: number
  /** Optional injectable timer/clock scheduler (defaults to global dynamic timers). */
  readonly scheduler?: TimerScheduler
  /** Asynchronous or synchronous handler invoked for each flushed batch. */
  readonly onFlush: (batch: CoalescedBatch<TItem>) => Awaitable<void>
  /** Optional isolated error handler invoked if `onFlush` throws or rejects. */
  readonly onError?: (error: unknown, batch: CoalescedBatch<TItem>) => void
}

interface PendingBucket<TItem> {
  readonly key: string
  readonly conversationKey: string
  readonly userId: string
  readonly items: TItem[]
  readonly firstEnqueuedAt: number
  timerHandle: unknown | null
}

function buildCoalesceKey(conversationKey: string, userId: string): string {
  return `${encodeURIComponent(conversationKey)}${KEY_DELIMITER}${encodeURIComponent(userId)}`
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 0 ? truncated : fallback
}

function normalizePositiveCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function unrefIfPossible(timerHandle: unknown): void {
  if (
    timerHandle !== null &&
    typeof timerHandle === 'object' &&
    'unref' in timerHandle &&
    typeof (timerHandle as { readonly unref?: unknown }).unref === 'function'
  ) {
    ;(timerHandle as { unref(): void }).unref()
  }
}

/**
 * Create the default dynamic {@link TimerScheduler} backed by `Date.now()`,
 * `globalThis.setTimeout` (with `.unref()`), and `globalThis.clearTimeout`.
 *
 * Calls timer globals dynamically on each invocation so Vitest fake timers
 * (`vi.useFakeTimers()`) intercept every delay cleanly without patching imports.
 *
 * @returns Default {@link TimerScheduler}.
 */
export function createDefaultTimerScheduler(): TimerScheduler {
  return Object.freeze({
    now: () => Date.now(),
    setTimeout: (callback: () => void, delayMs: number): unknown => {
      const handle = globalThis.setTimeout(callback, delayMs)
      unrefIfPossible(handle)
      return handle
    },
    clearTimeout: (handle: unknown): void => {
      globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  })
}

/**
 * Sliding-window per-`(conversationKey, userId)` message coalescer merging rapid
 * short-burst chat messages from the same speaker into a single Turn submission.
 *
 * Guarantees:
 * - Strictly caps total wait time at `maxCoalesceWaitMs` from the first message's arrival.
 * - Isolates `onFlush` exceptions (sync or async) so one failing flush never crashes timers.
 * - Cleans up all timers deterministically on `cancelAll()` or `close()`.
 *
 * @typeParam TItem - Immutable queued message item type.
 */
export class MessageCoalescer<TItem> {
  readonly #isEnabled: boolean
  readonly #defaultWindowMs: number
  readonly #defaultMaxWaitMs: number
  readonly #maxItemsPerBatch: number
  readonly #scheduler: TimerScheduler
  readonly #onFlush: (batch: CoalescedBatch<TItem>) => Awaitable<void>
  readonly #onError?: (error: unknown, batch: CoalescedBatch<TItem>) => void
  readonly #pending = new Map<string, PendingBucket<TItem>>()
  readonly #inFlightFlushes = new Set<Promise<void>>()
  #isClosed = false

  /**
   * Construct a {@link MessageCoalescer}.
   *
   * @param options - Debounce window, max wait ceiling, scheduler, and flush callback.
   */
  constructor(options: MessageCoalescerOptions<TItem>) {
    this.#isEnabled = options.isEnabled ?? true
    this.#defaultWindowMs = normalizeNonNegativeMs(options.windowMs, DEFAULT_COALESCE_WINDOW_MS)
    this.#defaultMaxWaitMs = normalizeNonNegativeMs(
      options.maxCoalesceWaitMs,
      DEFAULT_COALESCE_MAX_WAIT_MS,
    )
    this.#maxItemsPerBatch = normalizePositiveCount(
      options.maxItemsPerBatch,
      DEFAULT_MAX_ITEMS_PER_BATCH,
    )
    this.#scheduler = options.scheduler ?? createDefaultTimerScheduler()
    this.#onFlush = options.onFlush
    this.#onError = options.onError
  }

  /** Number of `(conversationKey, userId)` keys currently awaiting debounce flush. */
  get pendingBucketCount(): number {
    return this.#pending.size
  }

  /** Whether {@link close} has been invoked and new submissions are rejected. */
  get isClosed(): boolean {
    return this.#isClosed
  }

  /**
   * Check whether `(conversationKey, userId)` currently has an open debounce window.
   *
   * Enables group-chat burst continuations where a user's immediate follow-up fragments
   * arrive right after an initial `@Bot` mention.
   *
   * @param conversationKey - Target logical conversation key.
   * @param userId - Originating actor identifier.
   * @returns `true` if a pending bucket is open for this speaker and conversation.
   */
  hasPending(conversationKey: string, userId: string): boolean {
    return this.#pending.has(buildCoalesceKey(conversationKey, userId))
  }

  /**
   * Enqueue a message item into its `(conversationKey, userId)` sliding debounce bucket.
   *
   * Flushes immediately when coalescing is disabled, `windowMs === 0`,
   * `shouldFlushImmediately === true`, the batch item cap is reached, or `maxCoalesceWaitMs`
   * has already elapsed.
   *
   * @param input - Conversation key, actor ID, immutable item, and optional timing overrides.
   * @returns `true` when accepted, or `false` if the coalescer is already closed.
   */
  enqueue(input: CoalesceEnqueueInput<TItem>): boolean {
    if (this.#isClosed) return false

    const nowMs = this.#scheduler.now()
    const key = buildCoalesceKey(input.conversationKey, input.userId)
    const bucket = this.#getOrCreateBucket(key, input.conversationKey, input.userId, nowMs)
    bucket.items.push(input.item)

    const effectiveWindowMs = normalizeNonNegativeMs(input.windowMs, this.#defaultWindowMs)
    if (!this.#isEnabled || input.shouldFlushImmediately === true || effectiveWindowMs === 0) {
      void this.#flushBucket(bucket, CoalesceFlushReason.IMMEDIATE)
      return true
    }

    if (bucket.items.length >= this.#maxItemsPerBatch) {
      void this.#flushBucket(bucket, CoalesceFlushReason.BATCH_LIMIT_REACHED)
      return true
    }

    this.#rescheduleBucketTimer(bucket, nowMs, effectiveWindowMs, input.maxCoalesceWaitMs)
    return true
  }

  /**
   * Immediately flush the pending bucket for `(conversationKey, userId)` if present.
   *
   * @param conversationKey - Target logical conversation key.
   * @param userId - Originating actor identifier.
   * @returns Promise resolving once the flush handler completes.
   */
  async flushKey(conversationKey: string, userId: string): Promise<void> {
    const bucket = this.#pending.get(buildCoalesceKey(conversationKey, userId))
    if (bucket === undefined) return
    await this.#flushBucket(bucket, CoalesceFlushReason.MANUAL_FLUSH)
  }

  /**
   * Flush all pending buckets immediately and await completion of all in-flight flushes.
   */
  async flushAll(): Promise<void> {
    const snapshot = [...this.#pending.values()]
    for (const bucket of snapshot) {
      void this.#flushBucket(bucket, CoalesceFlushReason.MANUAL_FLUSH)
    }
    await Promise.allSettled([...this.#inFlightFlushes])
  }

  /**
   * Cancel all pending debounce timers and discard unflushed items without invoking `onFlush`.
   */
  cancelAll(): void {
    for (const bucket of this.#pending.values()) {
      this.#clearBucketTimer(bucket)
    }
    this.#pending.clear()
  }

  /**
   * Close the coalescer against new submissions and either flush or cancel pending buckets.
   *
   * @param options - Set `shouldFlush: true` to flush pending items before resolving.
   */
  async close(options?: { readonly shouldFlush?: boolean }): Promise<void> {
    this.#isClosed = true
    if (options?.shouldFlush === true) {
      await this.flushAll()
      return
    }
    this.cancelAll()
    await Promise.allSettled([...this.#inFlightFlushes])
  }

  #getOrCreateBucket(
    key: string,
    conversationKey: string,
    userId: string,
    nowMs: number,
  ): PendingBucket<TItem> {
    const existing = this.#pending.get(key)
    if (existing !== undefined) return existing

    const created: PendingBucket<TItem> = {
      key,
      conversationKey,
      userId,
      items: [],
      firstEnqueuedAt: nowMs,
      timerHandle: null,
    }
    this.#pending.set(key, created)
    return created
  }

  #rescheduleBucketTimer(
    bucket: PendingBucket<TItem>,
    nowMs: number,
    windowMs: number,
    maxWaitOverrideMs?: number,
  ): void {
    this.#clearBucketTimer(bucket)

    const effectiveMaxWaitMs = normalizeNonNegativeMs(maxWaitOverrideMs, this.#defaultMaxWaitMs)
    const elapsedMs = Math.max(0, nowMs - bucket.firstEnqueuedAt)
    const remainingMaxWaitMs = Math.max(0, effectiveMaxWaitMs - elapsedMs)

    if (remainingMaxWaitMs === 0) {
      void this.#flushBucket(bucket, CoalesceFlushReason.MAX_WAIT_REACHED)
      return
    }

    const isCappedByMaxWait = remainingMaxWaitMs <= windowMs
    const nextDelayMs = isCappedByMaxWait ? remainingMaxWaitMs : windowMs
    const reason = isCappedByMaxWait
      ? CoalesceFlushReason.MAX_WAIT_REACHED
      : CoalesceFlushReason.WINDOW_ELAPSED

    bucket.timerHandle = this.#scheduler.setTimeout(() => {
      bucket.timerHandle = null
      void this.#flushBucket(bucket, reason)
    }, nextDelayMs)
  }

  #clearBucketTimer(bucket: PendingBucket<TItem>): void {
    if (bucket.timerHandle !== null) {
      this.#scheduler.clearTimeout(bucket.timerHandle)
      bucket.timerHandle = null
    }
  }

  #flushBucket(bucket: PendingBucket<TItem>, reason: CoalesceFlushReason): Promise<void> {
    this.#clearBucketTimer(bucket)
    if (this.#pending.get(bucket.key) === bucket) {
      this.#pending.delete(bucket.key)
    }

    const batch: CoalescedBatch<TItem> = Object.freeze({
      conversationKey: bucket.conversationKey,
      userId: bucket.userId,
      items: Object.freeze([...bucket.items]),
      firstEnqueuedAt: bucket.firstEnqueuedAt,
      flushedAt: this.#scheduler.now(),
      reason,
    })

    const task = Promise.resolve()
      .then(() => this.#onFlush(batch))
      .catch((error: unknown) => {
        this.#onError?.(error, batch)
      })
      .finally(() => {
        this.#inFlightFlushes.delete(task)
      })

    this.#inFlightFlushes.add(task)
    return task
  }
}

/**
 * Construct a new {@link MessageCoalescer}.
 *
 * @typeParam TItem - Immutable queued message item type.
 * @param options - Debounce timing, scheduler, and flush callback options.
 * @returns Configured {@link MessageCoalescer}.
 */
export function createMessageCoalescer<TItem>(
  options: MessageCoalescerOptions<TItem>,
): MessageCoalescer<TItem> {
  return new MessageCoalescer<TItem>(options)
}
