/**
 * Transactional stream resource budget (`StreamBudget`), streaming SHA-256
 * prefix tracker (`TextTracker`), and array prefix verifier matching Go
 * `stream_runtime.go` and `protocol/stream/text.go`.
 */

import { createHash, type Hash } from 'node:crypto'
import { IssueCode, type Limits } from '../core/index.ts'
import { areValuesSemanticallyEqual, type JsonValue } from '../value/index.ts'
import { type BoundSequenceTracker, createSpecError, STREAM_STAGE } from './types.ts'

const SHA256_ALGORITHM = 'sha256'
const SHA256_DIGEST_BYTES = 32
const SEQUENCE_HEADER_BYTES = 8
const SEQUENCE_RETAINED_PAIR_MULTIPLIER = 2
const RETAINED_SEQUENCE_BYTES =
  SEQUENCE_RETAINED_PAIR_MULTIPLIER * (SEQUENCE_HEADER_BYTES + SHA256_DIGEST_BYTES)
const BUFFER_PATH = '/buffer'
const STATE_PATH = '/state'
const SNAPSHOT_PATH = 'snapshot'
const UTF8_ENCODING = 'utf8'

const REASON_SNAPSHOT_SHORTENED = 'cumulative content shortened an already forwarded prefix'
const REASON_SNAPSHOT_REWRITTEN = 'cumulative content rewrote an already forwarded prefix'
const REASON_ARRAY_ITEMS_REMOVED = 'array snapshot removed retained items'
const REASON_ARRAY_PREFIX_CHANGED = 'array snapshot changed the retained prefix'

/** Read-only snapshot of a {@link StreamBudget}'s committed and staged counters. */
export interface StreamBudgetSnapshot {
  readonly limits: Limits
  readonly committedItems: number
  readonly committedBytes: number
  readonly stagedItems: number
  readonly stagedBytes: number
  readonly isFailed: boolean
}

/**
 * Per-owner reservation within a shared {@link StreamBudget}. Prospective
 * checks substitute the owner's previous committed contribution rather than
 * double-counting it.
 */
export interface StreamBudgetReservation {
  check(items: number, bytes: number): void
  commit(items: number, bytes: number): void
  release(): void
}

/**
 * Bounds retained state across one stream's execution and validation owners.
 * Binding an owner only tightens limits via `min(stateItems)` / `min(bufferBytes)`;
 * capacity failure latches permanently even if cleanup later releases state.
 */
export class StreamBudget {
  private readonly effectiveLimits: Limits
  private readonly sequences: BoundSequenceTracker[] = []
  private committedItems = 0
  private committedBytes = 0
  private stagedItems = 0
  private stagedBytes = 0
  private failure: Error | null = null

  constructor(limits: Limits) {
    this.effectiveLimits = { ...limits }
  }

  /** Tighten `stateItems` and `bufferBytes` to the minimum of current and `limits`. */
  constrain(limits: Limits): void {
    this.effectiveLimits.stateItems = Math.min(this.effectiveLimits.stateItems, limits.stateItems)
    this.effectiveLimits.bufferBytes = Math.min(
      this.effectiveLimits.bufferBytes,
      limits.bufferBytes,
    )
  }

  /** Register a sequence tracker whose optional replay history may be trimmed after commits. */
  bindSequence(sequence: BoundSequenceTracker): void {
    if (!this.sequences.includes(sequence)) {
      this.sequences.push(sequence)
    }
  }

  /** Detach a previously registered sequence tracker. */
  unbindSequence(sequence: BoundSequenceTracker): void {
    const index = this.sequences.indexOf(sequence)
    if (index >= 0) {
      this.sequences.splice(index, 1)
    }
  }

  /** Stage a prospective item-count delta without mutating committed totals. */
  stageItems(delta: number): void {
    this.stagedItems += delta
  }

  /** Stage a prospective byte-count delta without mutating committed totals. */
  stageBytes(delta: number): void {
    this.stagedBytes += delta
  }

  /** Check whether committed plus staged usage fits within effective limits. */
  check(): void {
    this.checkTotals(this.committedItems + this.stagedItems, this.committedBytes + this.stagedBytes)
    this.trimHistory()
  }

  /** Verify limits for staged usage and atomically fold it into committed counters. */
  commit(): void {
    const nextItems = this.committedItems + this.stagedItems
    const nextBytes = this.committedBytes + this.stagedBytes
    this.checkTotals(nextItems, nextBytes)
    this.committedItems = nextItems
    this.committedBytes = nextBytes
    this.stagedItems = 0
    this.stagedBytes = 0
    this.trimHistory()
  }

  /** Discard all staged deltas without altering committed counters. */
  rollback(): void {
    this.stagedItems = 0
    this.stagedBytes = 0
  }

  /** Release all committed, staged, and bound sequence accounting on this budget. */
  release(): void {
    this.committedItems = 0
    this.committedBytes = 0
    this.stagedItems = 0
    this.stagedBytes = 0
    this.sequences.length = 0
  }

  /** Create a reservation handle representing one independent stream owner. */
  createReservation(initialItems = 0, initialBytes = 0): StreamBudgetReservation {
    this.checkTotals(this.committedItems + initialItems, this.committedBytes + initialBytes)
    let reservedItems = initialItems
    let reservedBytes = initialBytes
    let isReleased = false
    this.committedItems += initialItems
    this.committedBytes += initialBytes
    this.trimHistory()

    return {
      check: (items: number, bytes: number): void => {
        if (isReleased) {
          return
        }
        this.checkTotals(
          this.committedItems - reservedItems + items,
          this.committedBytes - reservedBytes + bytes,
        )
      },
      commit: (items: number, bytes: number): void => {
        if (isReleased) {
          return
        }
        const nextItems = this.committedItems - reservedItems + items
        const nextBytes = this.committedBytes - reservedBytes + bytes
        this.checkTotals(nextItems, nextBytes)
        this.committedItems = nextItems
        this.committedBytes = nextBytes
        reservedItems = items
        reservedBytes = bytes
        this.trimHistory()
      },
      release: (): void => {
        if (isReleased) {
          return
        }
        isReleased = true
        this.committedItems -= reservedItems
        this.committedBytes -= reservedBytes
        reservedItems = 0
        reservedBytes = 0
      },
    }
  }

  /** Return a snapshot of current counters and sticky failure status. */
  getSnapshot(): StreamBudgetSnapshot {
    return {
      limits: { ...this.effectiveLimits },
      committedItems: this.committedItems,
      committedBytes: this.committedBytes,
      stagedItems: this.stagedItems,
      stagedBytes: this.stagedBytes,
      isFailed: this.failure !== null,
    }
  }

  private checkTotals(items: number, bytes: number): void {
    if (this.failure !== null) {
      throw this.failure
    }
    let totalBytes = bytes
    for (const sequence of this.sequences) {
      if (sequence.size() !== 0) {
        totalBytes += RETAINED_SEQUENCE_BYTES
      }
    }
    if (items > this.effectiveLimits.stateItems) {
      this.failure = createSpecError(
        IssueCode.LIMIT_EXCEEDED,
        STATE_PATH,
        `stream retained state items (${items}) exceed limit (${this.effectiveLimits.stateItems})`,
        { stage: STREAM_STAGE },
      )
      throw this.failure
    }
    if (totalBytes > this.effectiveLimits.bufferBytes) {
      this.failure = createSpecError(
        IssueCode.LIMIT_EXCEEDED,
        STATE_PATH,
        `stream retained state bytes (${totalBytes}) exceed limit (${this.effectiveLimits.bufferBytes})`,
        { stage: STREAM_STAGE },
      )
      throw this.failure
    }
  }

  private trimHistory(): void {
    if (this.sequences.length === 0) {
      return
    }
    let bytes = this.committedBytes
    let history = 0
    for (const sequence of this.sequences) {
      const size = sequence.size()
      if (size !== 0) {
        bytes += RETAINED_SEQUENCE_BYTES
        history += size - 1
      }
    }
    const remainingItems = this.effectiveLimits.stateItems - this.committedItems
    const remainingSequenceSlots = Math.floor(
      (this.effectiveLimits.bufferBytes - bytes) / RETAINED_SEQUENCE_BYTES,
    )
    const capacity = Math.min(remainingItems, remainingSequenceSlots)
    while (history > 0 && history > capacity) {
      let longest: BoundSequenceTracker | null = null
      for (const sequence of this.sequences) {
        if (sequence.size() > 1 && (longest === null || sequence.size() > longest.size())) {
          longest = sequence
        }
      }
      if (longest === null) {
        break
      }
      longest.dropOldest()
      history -= 1
    }
  }
}

/**
 * Incremental SHA-256 prefix verifier for append-only text streams.
 * Retains only a running hash state and UTF-8 byte count rather than full strings.
 */
export class TextTracker {
  private digest: Hash | null = null
  private trackedBytes = 0

  /** Number of UTF-8 bytes recorded so far. */
  get byteLength(): number {
    return this.trackedBytes
  }

  /** Record an incremental delta without retaining its text. */
  appendDelta(delta: string): void {
    if (delta.length === 0) {
      return
    }
    const bytes = Buffer.from(delta, UTF8_ENCODING)
    if (this.digest === null) {
      this.digest = createHash(SHA256_ALGORITHM)
    }
    this.digest.update(bytes)
    this.trackedBytes += bytes.byteLength
  }

  /**
   * Verify that `snapshot` begins with the already recorded prefix and return
   * only the new suffix without advancing the tracker state.
   */
  computeSnapshotSuffix(snapshot: string): string {
    const snapshotBytes = Buffer.from(snapshot, UTF8_ENCODING)
    if (snapshotBytes.byteLength < this.trackedBytes) {
      throw createSpecError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        SNAPSHOT_PATH,
        REASON_SNAPSHOT_SHORTENED,
        { stage: STREAM_STAGE },
      )
    }
    if (this.digest !== null) {
      const prefixDigest = createHash(SHA256_ALGORITHM)
        .update(snapshotBytes.subarray(0, this.trackedBytes))
        .digest()
      const currentDigest = this.digest.copy().digest()
      if (!prefixDigest.equals(currentDigest)) {
        throw createSpecError(
          IssueCode.UPSTREAM_CONTRACT_VIOLATION,
          SNAPSHOT_PATH,
          REASON_SNAPSHOT_REWRITTEN,
          { stage: STREAM_STAGE },
        )
      }
    }
    return snapshotBytes.subarray(this.trackedBytes).toString(UTF8_ENCODING)
  }

  /**
   * Verify `snapshot` against the recorded prefix, advance the tracker with any
   * new suffix, and return that suffix.
   */
  applySnapshotSuffix(snapshot: string): string {
    const suffix = this.computeSnapshotSuffix(snapshot)
    this.appendDelta(suffix)
    return suffix
  }

  /** Create an independent copy of this tracker's running digest and byte length. */
  clone(): TextTracker {
    const copy = new TextTracker()
    if (this.digest !== null) {
      copy.digest = this.digest.copy()
      copy.trackedBytes = this.trackedBytes
    }
    return copy
  }

  /** Reset digest state and byte counter to empty. */
  reset(): void {
    this.digest = null
    this.trackedBytes = 0
  }
}

/**
 * Verify that `values` beginning at `offset` preserves `expected` semantically.
 * Returns the next offset immediately after the matched prefix.
 */
export function verifyArrayPrefix(
  expected: readonly JsonValue[],
  values: readonly JsonValue[],
  offset = 0,
): number {
  if (offset < 0 || expected.length > values.length - offset) {
    throw createSpecError(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
      BUFFER_PATH,
      REASON_ARRAY_ITEMS_REMOVED,
      { stage: STREAM_STAGE },
    )
  }
  let cursor = offset
  for (const previous of expected) {
    const current = values[cursor]
    if (current === undefined || !areValuesSemanticallyEqual(previous, current)) {
      throw createSpecError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        BUFFER_PATH,
        REASON_ARRAY_PREFIX_CHANGED,
        { stage: STREAM_STAGE },
      )
    }
    cursor += 1
  }
  return cursor
}
