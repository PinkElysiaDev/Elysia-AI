import type { LogEntry, LogQueryResult, LogRingBuffer } from './types.ts'

/** Default number of log records retained in memory for WebUI diagnostics. */
export const DEFAULT_RING_BUFFER_CAPACITY = 1000

/** Minimum accepted circular buffer capacity. */
const MIN_RING_BUFFER_CAPACITY = 1

/** Upper bound matching `runtime.log.ringBufferSize` configuration limits. */
const MAX_RING_BUFFER_CAPACITY = 20_000

/** Initial sequence number assigned to the first pushed log record. */
const FIRST_LOG_SEQUENCE = 1

/**
 * Constant-memory circular buffer retaining recent redacted {@link LogEntry} records
 * with globally monotonic sequence numbers (`seq`) for gapless cursor replay.
 */
export class DefaultLogRingBuffer implements LogRingBuffer {
  #capacity: number
  #slots: Array<LogEntry | undefined>
  readonly #listeners = new Set<(entry: LogEntry) => void>()
  #head = 0
  #count = 0
  #nextSeq = FIRST_LOG_SEQUENCE

  /** Maximum number of retained entries. */
  get capacity(): number {
    return this.#capacity
  }

  /**
   * Construct a fixed-size circular log buffer.
   *
   * @param capacity - Maximum number of entries retained in memory (default `1000`).
   * @throws {RangeError} When `capacity` is not an integer between `1` and `20000`.
   */
  constructor(capacity: number = DEFAULT_RING_BUFFER_CAPACITY) {
    assertValidRingBufferCapacity(capacity)
    this.#capacity = capacity
    this.#slots = new Array<LogEntry | undefined>(capacity)
  }

  /**
   * Resize the circular buffer capacity in place while preserving the newest retained
   * entries and maintaining monotonic `seq` numbering.
   *
   * @param nextCapacity - Target capacity between `1` and `20000`.
   * @throws {RangeError} When `nextCapacity` is outside the valid range.
   */
  resize(nextCapacity: number): void {
    assertValidRingBufferCapacity(nextCapacity)
    if (nextCapacity === this.#capacity) return

    const retained = this.#collectChronologicalEntries()
    const keepStart = Math.max(0, retained.length - nextCapacity)
    const nextSlots = new Array<LogEntry | undefined>(nextCapacity)
    let keptCount = 0
    for (let index = keepStart; index < retained.length; index += 1) {
      nextSlots[keptCount] = retained[index]
      keptCount += 1
    }

    this.#capacity = nextCapacity
    this.#slots = nextSlots
    this.#count = keptCount
    this.#head = keptCount % nextCapacity
  }

  /**
   * Append a log record in `O(1)` time, overwriting the oldest slot when full.
   *
   * @param entry - Redacted entry fields without `seq`.
   * @returns Frozen {@link LogEntry} with its assigned monotonic `seq`.
   */
  push(entry: Omit<LogEntry, 'seq'>): LogEntry {
    const record: LogEntry = Object.freeze({ ...entry, seq: this.#nextSeq })
    this.#nextSeq += 1
    this.#slots[this.#head] = record
    this.#head = (this.#head + 1) % this.capacity
    if (this.#count < this.capacity) {
      this.#count += 1
    }
    this.#notifyListeners(record)
    return record
  }

  /**
   * Retrieve entries strictly newer than `afterSeq` in `O(k)` time.
   *
   * Sets `expired: true` whenever a positive replay cursor falls behind the oldest
   * entry still retained in the ring buffer (meaning at least one record was evicted).
   *
   * @param afterSeq - Last sequence number already received by the caller (`0` for initial load).
   * @param limit - Optional upper bound on returned entries.
   * @returns Incremental entries, latest sequence number, and expiration status.
   */
  queryAfter(afterSeq: number, limit?: number): LogQueryResult {
    const latestSeq = this.#nextSeq - 1
    if (this.#count === 0) {
      return Object.freeze({ items: Object.freeze([]), latestSeq, expired: false })
    }

    const oldestSeq = latestSeq - this.#count + 1
    const isExpired = afterSeq > 0 && afterSeq < oldestSeq - 1
    const requestedStartSeq = Math.floor(afterSeq) + 1
    const startSeq = Math.max(oldestSeq, requestedStartSeq)
    if (startSeq > latestSeq) {
      return Object.freeze({ items: Object.freeze([]), latestSeq, expired: isExpired })
    }

    const availableCount = latestSeq - startSeq + 1
    const takeCount =
      limit !== undefined
        ? Math.min(availableCount, Math.max(0, Math.floor(limit)))
        : availableCount
    const items = this.#sliceEntries(oldestSeq, startSeq, takeCount)

    return Object.freeze({
      items: Object.freeze(items),
      latestSeq,
      expired: isExpired,
    })
  }

  /**
   * Register a live subscriber notified synchronously on each pushed entry.
   *
   * @param listener - Callback receiving each newly pushed {@link LogEntry}.
   * @returns Idempotent unsubscribe function.
   */
  subscribe(listener: (entry: LogEntry) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #collectChronologicalEntries(): LogEntry[] {
    if (this.#count === 0) return []
    const oldestSlotIndex = (this.#head - this.#count + this.#capacity) % this.#capacity
    const entries: LogEntry[] = []
    for (let index = 0; index < this.#count; index += 1) {
      const record = this.#slots[(oldestSlotIndex + index) % this.#capacity]
      if (record !== undefined) entries.push(record)
    }
    return entries
  }

  #sliceEntries(oldestSeq: number, startSeq: number, takeCount: number): LogEntry[] {
    const oldestSlotIndex = (this.#head - this.#count + this.#capacity) % this.#capacity
    const startOffset = startSeq - oldestSeq
    const items: LogEntry[] = []
    for (let index = 0; index < takeCount; index += 1) {
      const slotIndex = (oldestSlotIndex + startOffset + index) % this.#capacity
      const record = this.#slots[slotIndex]
      if (record !== undefined) {
        items.push(record)
      }
    }
    return items
  }

  #notifyListeners(record: LogEntry): void {
    for (const listener of this.#listeners) {
      try {
        listener(record)
      } catch {
        // Isolate misbehaving diagnostic listeners so logging never crashes the process.
      }
    }
  }
}

function assertValidRingBufferCapacity(capacity: number): void {
  if (
    !Number.isInteger(capacity) ||
    capacity < MIN_RING_BUFFER_CAPACITY ||
    capacity > MAX_RING_BUFFER_CAPACITY
  ) {
    throw new RangeError(
      `LogRingBuffer capacity must be an integer between ${String(MIN_RING_BUFFER_CAPACITY)} and ${String(MAX_RING_BUFFER_CAPACITY)}, received ${String(capacity)}`,
    )
  }
}

/**
 * Create a new fixed-capacity {@link LogRingBuffer}.
 *
 * @param capacity - Maximum retained entries (defaults to `1000`).
 * @returns Ready-to-use {@link LogRingBuffer} instance.
 */
export function createLogRingBuffer(
  capacity: number = DEFAULT_RING_BUFFER_CAPACITY,
): LogRingBuffer {
  return new DefaultLogRingBuffer(capacity)
}
