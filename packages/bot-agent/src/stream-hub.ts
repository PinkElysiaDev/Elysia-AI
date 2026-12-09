/**
 * Single-source multi-endpoint `StreamHub`: subscribes to exact `agent/event-appended`
 * events, fans out via fault-isolated `Promise.allSettled`, and enforces the monotonic
 * status rank state machine (`waiting(0) < working(1) < done(2)`) with per-anchor serial
 * execution to prevent out-of-order network updates from overwriting terminal replies.
 */

import {
  AGENT_EVENT_APPENDED_EVENT,
  AgentEventName,
  type AgentEventRecord,
  AgentEventType,
  type AgentTurnDeltaEvent,
} from '@elysia-ai/agent'
import type { Context, Disposable } from '@elysia-ai/kernel'
import { StatusRank } from './config.ts'

const DEFAULT_DRAIN_TIMEOUT_MS = 3_000
const MAX_TRACKED_ANCHORS = 4_096
const UNINITIALIZED_RANK = -1
const UNINITIALIZED_SEQ = -1

const WAITING_EVENT_TYPES: ReadonlySet<string> = new Set([AgentEventType.INBOX_ENQUEUED])

const WORKING_EVENT_TYPES: ReadonlySet<string> = new Set([
  AgentEventType.INBOX_DEQUEUED,
  AgentEventType.TURN_STARTED,
  AgentEventType.ASSISTANT_MESSAGE,
  AgentEventType.TOOL_CALL,
  AgentEventType.TOOL_RESULT,
  AgentEventType.TOOL_APPROVAL_REQUESTED,
  AgentEventType.TOOL_APPROVAL_RESOLVED,
])

const DONE_EVENT_TYPES: ReadonlySet<string> = new Set([
  AgentEventType.TURN_COMPLETED,
  AgentEventType.TURN_ABORTED,
  AgentEventType.TURN_ERROR,
])

/**
 * Minimal structured warning logger accepted by {@link StreamHub}.
 */
export interface StreamHubLogger {
  warn(details: unknown, message?: string): void
}

/**
 * Endpoint subscriber receiving fault-isolated `agent/event-appended` records from {@link StreamHub}.
 */
export interface StreamSubscriber {
  /** Stable unique identifier used for diagnostics and deduplication. */
  readonly id: string
  /** Handler invoked for each appended Agent event; errors are isolated per subscriber. */
  onEvent(event: AgentEventRecord): Promise<void> | void
  /** Optional handler invoked for ephemeral `agent/turn-delta` token chunks. */
  onDelta?(event: AgentTurnDeltaEvent): Promise<void> | void
}

/**
 * Summary report returned by {@link StreamHub.publish} describing fan-out delivery outcomes.
 */
export interface StreamFanoutReport {
  /** Number of subscribers that completed `onEvent` without throwing or rejecting. */
  readonly deliveredCount: number
  /** Number of subscribers that threw synchronously or rejected asynchronously. */
  readonly failedCount: number
  /** Identifiers of subscribers whose deliveries failed. */
  readonly failedSubscriberIds: readonly string[]
}

/**
 * Monotonic status-ranked update submitted to an anchor queue in {@link StreamHub}.
 */
export interface StatusUpdateTask {
  /** Monotonic progression rank (`waiting(0) < working(1) < done(2)`). */
  readonly rank: StatusRank
  /** Strictly increasing sequence number breaking ties within the same `rank`. */
  readonly seq: number
  /** Rendered message content associated with this update. */
  readonly content: string
  /** Platform send/edit callback executed only if this update is not stale or superseded. */
  readonly apply: (content: string) => Promise<void> | void
}

/**
 * Canonical settlement states returned by {@link StreamHub.submitAnchorUpdate}.
 */
export const StatusUpdateOutcomeStatus = {
  APPLIED: 'applied',
  DROPPED_STALE: 'dropped_stale',
  DROPPED_CLOSED: 'dropped_closed',
  FAILED: 'failed',
} as const

/** Union of valid {@link StatusUpdateOutcomeStatus} string literals. */
export type StatusUpdateOutcomeStatus =
  (typeof StatusUpdateOutcomeStatus)[keyof typeof StatusUpdateOutcomeStatus]

/**
 * Outcome returned for each monotonic anchor status update submission.
 */
export interface StatusUpdateOutcome {
  /** Settlement status (`applied`, `dropped_stale`, `dropped_closed`, or `failed`). */
  readonly status: StatusUpdateOutcomeStatus
  /** Submitted {@link StatusRank}. */
  readonly rank: StatusRank
  /** Submitted sequence number. */
  readonly seq: number
  /** Captured error when `status === 'failed'`. */
  readonly error?: unknown
}

/**
 * Configuration options accepted by {@link StreamHub}.
 */
export interface StreamHubOptions {
  /** Optional warning logger receiving isolated subscriber or anchor failures. */
  readonly logger?: StreamHubLogger
}

interface AnchorQueueState {
  highestRank: number
  highestSeq: number
  appliedRank: number
  appliedSeq: number
  serialTail: Promise<void>
}

function isStaleAtAdmission(state: AnchorQueueState, rank: StatusRank, seq: number): boolean {
  if (!Number.isFinite(rank) || !Number.isFinite(seq)) return true
  if (rank < state.highestRank) return true
  return rank === state.highestRank && seq <= state.highestSeq
}

function isSupersededBeforeApply(state: AnchorQueueState, rank: StatusRank, seq: number): boolean {
  if (rank < state.highestRank) return true
  return rank === state.highestRank && seq < state.highestSeq
}

function waitWithTimeout(tasks: readonly Promise<unknown>[], timeoutMs: number): Promise<void> {
  if (tasks.length === 0) return Promise.resolve()
  let timerId: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<void>((resolve) => {
    timerId = setTimeout(resolve, timeoutMs)
    timerId.unref?.()
  })
  return Promise.race([Promise.allSettled(tasks).then(() => undefined), timeoutPromise]).finally(
    () => {
      if (timerId !== undefined) clearTimeout(timerId)
    },
  )
}

/**
 * Map a persisted {@link AgentEventType} string onto its corresponding monotonic
 * {@link StatusRank} (`waiting(0) < working(1) < done(2)`), or `null` if non-status.
 *
 * @param eventType - Dot-separated `agent_events.type` string.
 * @returns Corresponding {@link StatusRank}, or `null` for non-status events.
 */
export function deriveEventStatusRank(eventType: string): StatusRank | null {
  if (WAITING_EVENT_TYPES.has(eventType)) return StatusRank.WAITING
  if (WORKING_EVENT_TYPES.has(eventType)) return StatusRank.WORKING
  if (DONE_EVENT_TYPES.has(eventType)) return StatusRank.DONE
  return null
}

/**
 * Single-source multi-endpoint streaming hub (`StreamHub`).
 *
 * Consumes `agent/event-appended` once, fans out to all matching session and global
 * subscribers via `Promise.allSettled` for complete fault isolation, and coordinates
 * monotonic `waiting(0) < working(1) < done(2)` per-anchor serial update queues.
 */
export class StreamHub {
  readonly #logger?: StreamHubLogger
  readonly #sessionSubscribers = new Map<string, Map<string, StreamSubscriber>>()
  readonly #globalSubscribers = new Map<string, StreamSubscriber>()
  readonly #anchors = new Map<string, AnchorQueueState>()
  readonly #inFlightTasks = new Set<Promise<void>>()
  #isClosed = false

  /**
   * Construct a new {@link StreamHub}.
   *
   * @param options - Optional structured warning logger.
   */
  constructor(options?: StreamHubOptions) {
    this.#logger = options?.logger
  }

  /** Whether {@link drainAndClose} has closed this hub to new events and updates. */
  get isClosed(): boolean {
    return this.#isClosed
  }

  /** Number of distinct sessions currently holding at least one active subscriber. */
  get trackedSessionCount(): number {
    return this.#sessionSubscribers.size
  }

  /**
   * Bind this hub to the exact Cordis `'agent/event-appended'` and `'agent/turn-delta'`
   * event streams (zero wildcards).
   *
   * @param ctx - Active Cordis {@link Context} emitting agent events and ephemeral deltas.
   * @returns Idempotent {@link Disposable} detaching both listeners.
   */
  attach(ctx: Context): Disposable {
    const offAppended = ctx.on(AGENT_EVENT_APPENDED_EVENT, (record: AgentEventRecord) => {
      void this.publish(record)
    })
    const offDelta = ctx.on(AgentEventName.TURN_DELTA, (delta: AgentTurnDeltaEvent) => {
      void this.publishDelta(delta)
    })
    return () => {
      offDelta()
      offAppended()
    }
  }

  /**
   * Subscribe an endpoint to all events for a specific Agent `sessionId`.
   *
   * @param sessionId - Target Agent session identifier.
   * @param subscriber - Subscriber receiving fault-isolated event deliveries.
   * @returns Idempotent {@link Disposable} removing this subscription.
   */
  subscribe(sessionId: string, subscriber: StreamSubscriber): Disposable {
    if (this.#isClosed) {
      return () => {}
    }
    let bucket = this.#sessionSubscribers.get(sessionId)
    if (bucket === undefined) {
      bucket = new Map<string, StreamSubscriber>()
      this.#sessionSubscribers.set(sessionId, bucket)
    }
    bucket.set(subscriber.id, subscriber)

    return () => {
      const currentBucket = this.#sessionSubscribers.get(sessionId)
      if (currentBucket?.get(subscriber.id) === subscriber) {
        currentBucket.delete(subscriber.id)
        if (currentBucket.size === 0) {
          this.#sessionSubscribers.delete(sessionId)
        }
      }
    }
  }

  /**
   * Subscribe a global observer (such as WebUI WS diagnostics) to all session events.
   *
   * @param subscriber - Global subscriber receiving fault-isolated event deliveries.
   * @returns Idempotent {@link Disposable} removing this global subscription.
   */
  subscribeGlobal(subscriber: StreamSubscriber): Disposable {
    if (this.#isClosed) {
      return () => {}
    }
    this.#globalSubscribers.set(subscriber.id, subscriber)
    return () => {
      if (this.#globalSubscribers.get(subscriber.id) === subscriber) {
        this.#globalSubscribers.delete(subscriber.id)
      }
    }
  }

  /**
   * Fan out a single {@link AgentEventRecord} to all matching session and global subscribers
   * concurrently via `Promise.allSettled`.
   *
   * Any synchronous throw or async rejection from one subscriber is isolated and logged
   * without delaying or aborting sibling subscribers.
   *
   * @param record - Committed event record emitted by `agent/event-appended`.
   * @returns Delivery summary {@link StreamFanoutReport}.
   */
  async publish(record: AgentEventRecord): Promise<StreamFanoutReport> {
    if (this.#isClosed) {
      return Object.freeze({ deliveredCount: 0, failedCount: 0, failedSubscriberIds: [] })
    }

    const targets = this.#collectTargetsForSession(record.sessionId)
    if (targets.length === 0) {
      return Object.freeze({ deliveredCount: 0, failedCount: 0, failedSubscriberIds: [] })
    }

    const fanoutPromise = this.#settleFanout(targets, (subscriber) => subscriber.onEvent(record), {
      sessionId: record.sessionId,
      eventType: record.type,
      seq: record.seq,
    })
    this.#trackInFlight(fanoutPromise.then(() => undefined))
    return fanoutPromise
  }

  /**
   * Fan out an ephemeral {@link AgentTurnDeltaEvent} to all matching session and global
   * subscribers implementing `onDelta` concurrently via `Promise.allSettled`.
   *
   * @param delta - Ephemeral token-level delta emitted by `agent/turn-delta`.
   * @returns Delivery summary {@link StreamFanoutReport}.
   */
  async publishDelta(delta: AgentTurnDeltaEvent): Promise<StreamFanoutReport> {
    if (this.#isClosed) {
      return Object.freeze({ deliveredCount: 0, failedCount: 0, failedSubscriberIds: [] })
    }

    const targets = this.#collectTargetsForSession(delta.sessionId).filter(
      (subscriber) => typeof subscriber.onDelta === 'function',
    )
    if (targets.length === 0) {
      return Object.freeze({ deliveredCount: 0, failedCount: 0, failedSubscriberIds: [] })
    }

    const fanoutPromise = this.#settleFanout(targets, (subscriber) => subscriber.onDelta?.(delta), {
      sessionId: delta.sessionId,
      turnId: delta.turnId,
      stepId: delta.stepId,
    })
    this.#trackInFlight(fanoutPromise.then(() => undefined))
    return fanoutPromise
  }

  /**
   * Submit a monotonic status update (`waiting(0) < working(1) < done(2)`) to a per-anchor
   * serial queue.
   *
   * Rejects any rank regression (`nextRank < currentRank`) or stale/duplicate sequence at
   * the same rank (`nextSeq <= lastSeq`), and skips queued updates superseded before execution.
   *
   * @param anchorKey - Stable reply anchor identifier (e.g. `${sessionId}:${turnId}`).
   * @param task - Ranked update task and platform apply callback.
   * @returns Frozen {@link StatusUpdateOutcome}.
   */
  async submitAnchorUpdate(
    anchorKey: string,
    task: StatusUpdateTask,
  ): Promise<StatusUpdateOutcome> {
    if (this.#isClosed) {
      return Object.freeze({
        status: StatusUpdateOutcomeStatus.DROPPED_CLOSED,
        rank: task.rank,
        seq: task.seq,
      })
    }

    const state = this.#getOrCreateAnchorState(anchorKey)
    if (isStaleAtAdmission(state, task.rank, task.seq)) {
      return Object.freeze({
        status: StatusUpdateOutcomeStatus.DROPPED_STALE,
        rank: task.rank,
        seq: task.seq,
      })
    }

    // Reserve the higher rank/seq synchronously before awaiting the serial chain.
    state.highestRank = task.rank
    state.highestSeq = task.seq

    const updatePromise = state.serialTail.then(() =>
      this.#applyQueuedAnchorTask(anchorKey, state, task),
    )
    const tailMarker = updatePromise.then(() => undefined)
    state.serialTail = tailMarker
    this.#trackInFlight(tailMarker)
    return updatePromise
  }

  /**
   * Read the highest admitted {@link StatusRank} for an anchor key, or `null` if unknown.
   *
   * @param anchorKey - Target reply anchor identifier.
   * @returns Highest admitted {@link StatusRank}, or `null`.
   */
  getAnchorRank(anchorKey: string): StatusRank | null {
    const state = this.#anchors.get(anchorKey)
    if (state === undefined || state.highestRank === UNINITIALIZED_RANK) return null
    return state.highestRank as StatusRank
  }

  /**
   * Remove stored monotonic tracking state for a completed anchor key to bound memory.
   *
   * @param anchorKey - Completed reply anchor identifier.
   */
  clearAnchor(anchorKey: string): void {
    this.#anchors.delete(anchorKey)
  }

  /**
   * Close the hub against new events/updates, drain in-flight fan-out and anchor tasks up
   * to `timeoutMs`, and release all subscriber maps and anchor states.
   *
   * @param timeoutMs - Maximum drain grace period in milliseconds (defaults to `3000`).
   */
  async drainAndClose(timeoutMs: number = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> {
    this.#isClosed = true
    const effectiveTimeout =
      Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? Math.trunc(timeoutMs)
        : DEFAULT_DRAIN_TIMEOUT_MS

    await waitWithTimeout([...this.#inFlightTasks], effectiveTimeout)
    this.#sessionSubscribers.clear()
    this.#globalSubscribers.clear()
    this.#anchors.clear()
  }

  #collectTargetsForSession(sessionId: string): readonly StreamSubscriber[] {
    const deduped = new Map<string, StreamSubscriber>()
    const sessionBucket = this.#sessionSubscribers.get(sessionId)
    if (sessionBucket !== undefined) {
      for (const [id, subscriber] of sessionBucket) {
        deduped.set(id, subscriber)
      }
    }
    for (const [id, subscriber] of this.#globalSubscribers) {
      if (!deduped.has(id)) {
        deduped.set(id, subscriber)
      }
    }
    return [...deduped.values()]
  }

  async #settleFanout(
    targets: readonly StreamSubscriber[],
    invoke: (subscriber: StreamSubscriber) => Promise<void> | void,
    logContext: Readonly<Record<string, unknown>>,
  ): Promise<StreamFanoutReport> {
    const settled = await Promise.allSettled(
      targets.map((subscriber) => Promise.resolve().then(() => invoke(subscriber))),
    )

    let deliveredCount = 0
    const failedSubscriberIds: string[] = []

    for (let idx = 0; idx < settled.length; idx += 1) {
      const outcome = settled[idx]
      const subscriber = targets[idx]
      if (outcome === undefined || subscriber === undefined) continue
      if (outcome.status === 'fulfilled') {
        deliveredCount += 1
        continue
      }
      failedSubscriberIds.push(subscriber.id)
      this.#logger?.warn(
        {
          ...logContext,
          err: outcome.reason,
          subscriberId: subscriber.id,
        },
        'StreamHub subscriber delivery failed (isolated)',
      )
    }

    return Object.freeze({
      deliveredCount,
      failedCount: failedSubscriberIds.length,
      failedSubscriberIds: Object.freeze(failedSubscriberIds),
    })
  }

  #getOrCreateAnchorState(anchorKey: string): AnchorQueueState {
    const existing = this.#anchors.get(anchorKey)
    if (existing !== undefined) {
      this.#anchors.delete(anchorKey)
      this.#anchors.set(anchorKey, existing)
      return existing
    }
    if (this.#anchors.size >= MAX_TRACKED_ANCHORS) {
      const oldestKey = this.#anchors.keys().next().value
      if (oldestKey !== undefined) this.#anchors.delete(oldestKey)
    }
    const created: AnchorQueueState = {
      highestRank: UNINITIALIZED_RANK,
      highestSeq: UNINITIALIZED_SEQ,
      appliedRank: UNINITIALIZED_RANK,
      appliedSeq: UNINITIALIZED_SEQ,
      serialTail: Promise.resolve(),
    }
    this.#anchors.set(anchorKey, created)
    return created
  }

  async #applyQueuedAnchorTask(
    anchorKey: string,
    state: AnchorQueueState,
    task: StatusUpdateTask,
  ): Promise<StatusUpdateOutcome> {
    if (isSupersededBeforeApply(state, task.rank, task.seq)) {
      return Object.freeze({
        status: StatusUpdateOutcomeStatus.DROPPED_STALE,
        rank: task.rank,
        seq: task.seq,
      })
    }

    try {
      await task.apply(task.content)
      state.appliedRank = task.rank
      state.appliedSeq = task.seq
      return Object.freeze({
        status: StatusUpdateOutcomeStatus.APPLIED,
        rank: task.rank,
        seq: task.seq,
      })
    } catch (error: unknown) {
      this.#logger?.warn(
        { err: error, anchorKey, rank: task.rank, seq: task.seq },
        'StreamHub anchor update callback failed',
      )
      return Object.freeze({
        status: StatusUpdateOutcomeStatus.FAILED,
        rank: task.rank,
        seq: task.seq,
        error,
      })
    }
  }

  #trackInFlight(task: Promise<void>): void {
    const tracked = task.finally(() => {
      this.#inFlightTasks.delete(tracked)
    })
    this.#inFlightTasks.add(tracked)
  }
}

/**
 * Construct a new {@link StreamHub}.
 *
 * @param options - Optional warning logger.
 * @returns Configured {@link StreamHub}.
 */
export function createStreamHub(options?: StreamHubOptions): StreamHub {
  return new StreamHub(options)
}
