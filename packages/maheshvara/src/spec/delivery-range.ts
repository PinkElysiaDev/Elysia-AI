/**
 * Transactional delivery coordinate range tracker matching Go `delivery_range.go`
 * and `protocol/stream/positions.go`. Projects source text reference intervals
 * across rewritten output chunks without retaining forwarded text.
 */

import { IssueCode } from '../core/index.ts'
import { TextTracker } from './budget.ts'
import { createSpecError, measureUtf8ByteLength, WIRE_STAGE } from './types.ts'

const RANGE_PATH = '/range'
const MEASURE_PATH = '/measure'
const DELIVERY_MODE_SNAPSHOT: DeliveryTextMode = 'snapshot'
const RANGE_PAIR_SEPARATOR = '\0'

const BMP_MAX_CODE_POINT = 0xffff
const HIGH_SURROGATE_MIN = 0xd800
const HIGH_SURROGATE_MAX = 0xdbff
const LOW_SURROGATE_MIN = 0xdc00
const LOW_SURROGATE_MAX = 0xdfff
const SURROGATE_PAIR_UNITS = 2
const SINGLE_CODE_UNIT = 1

const REASON_MODE_CHANGED = 'wire edit changed the text observation mode'
const REASON_SOURCE_SNAPSHOT_REWRITTEN = 'source snapshot rewrote an already observed prefix'
const REASON_OUTPUT_SNAPSHOT_REWRITTEN = 'output snapshot rewrote an already delivered prefix'
const REASON_UNPROVEN_ASSOCIATION = 'reference has no proven original text association'
const REASON_INTERVAL_MISMATCH = 'reference indices do not match the proven delivery interval'
const REASON_POSITION_OVERFLOW = 'delivery position exceeds integer range'
const REASON_MEASURE_INCONSISTENT = 'text measure is inconsistent across unchanged regions'
const REASON_RANGE_EXCEEDS_SOURCE = 'reference exceeds observed source text'
const REASON_RANGE_INTERSECTS_REWRITE = 'reference intersects rewritten or unproven text'
const REASON_MEASURE_NEGATIVE = 'text measure must produce a nonnegative integer'
const REASON_DUPLICATE_TEXT_KEY = 'delivery texts require unique nonempty keys within a frame'
const REASON_INVALID_RANGE_RECORD =
  'delivery references require unique identities and ordered coordinates'

/** Delivery text observation mode. */
export type DeliveryTextMode = 'append' | 'snapshot'

/** Text increment or cumulative snapshot observed on one channel key. */
export interface DeliveryTextObservation {
  readonly key: string
  readonly text: string
  readonly mode: DeliveryTextMode
  readonly path: string
}

/** Reference interval observed against one text channel key. */
export interface DeliveryRangeObservation {
  readonly key: string
  readonly id: string
  readonly start: number
  readonly end: number
  readonly path: string
}

/** Projected source-to-output coordinate interval. */
export interface ProjectedRange {
  readonly start: number
  readonly end: number
}

/** Function measuring string length in the channel's coordinate system (default UTF-16). */
export type DeliveryTextMeasure = (text: string) => number

interface PositionSpan {
  local: number
  output: number
  length: number
}

interface TextPositions {
  source: number
  output: number
  isDiverged: boolean
  spans: PositionSpan[]
}

interface CommittedTextState {
  readonly key: string
  readonly source: TextTracker
  output: TextTracker
  readonly positions: TextPositions
}

interface PendingTextState {
  readonly committed: CommittedTextState
  readonly nextPositions: TextPositions
  readonly sourceDeltas: string[]
  readonly outputDeltas: string[]
  stagedSourceTracker: TextTracker
  stagedOutputTracker: TextTracker
}

/** Default UTF-16 code-unit length measure matching Go `utf16TextLength`. */
export function measureUtf16Length(text: string): number {
  return text.length
}

/**
 * Compute UTF-16 code-unit lengths of the longest unchanged prefix and suffix
 * shared by `before` and `after` without splitting UTF-16 surrogate pairs.
 */
export function findUnchangedTextEdges(
  before: string,
  after: string,
): { prefix: number; suffix: number } {
  let prefix = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefix < maxPrefix) {
    const leftPoint = before.codePointAt(prefix)
    const rightPoint = after.codePointAt(prefix)
    if (leftPoint === undefined || leftPoint !== rightPoint) {
      break
    }
    prefix += leftPoint > BMP_MAX_CODE_POINT ? SURROGATE_PAIR_UNITS : SINGLE_CODE_UNIT
  }

  let suffix = 0
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix)
  while (suffix < maxSuffix) {
    const leftIndex = before.length - suffix - 1
    const rightIndex = after.length - suffix - 1
    const leftUnit = before.charCodeAt(leftIndex)
    const rightUnit = after.charCodeAt(rightIndex)
    if (leftUnit !== rightUnit) {
      break
    }
    if (leftUnit >= LOW_SURROGATE_MIN && leftUnit <= LOW_SURROGATE_MAX && suffix + 1 < maxSuffix) {
      const leftHigh = before.charCodeAt(leftIndex - 1)
      const rightHigh = after.charCodeAt(rightIndex - 1)
      if (leftHigh >= HIGH_SURROGATE_MIN && leftHigh <= HIGH_SURROGATE_MAX) {
        if (leftHigh !== rightHigh) {
          break
        }
        suffix += SURROGATE_PAIR_UNITS
        continue
      }
    }
    suffix += SINGLE_CODE_UNIT
  }

  return { prefix, suffix }
}

/**
 * Tracks coordinate spans across append/snapshot text streams and commits edits
 * atomically on `commit()`. Uses {@link TextTracker} digests so full text is
 * never retained across frames.
 */
export class DeliveryRangeTracker {
  private readonly committed = new Map<string, CommittedTextState>()
  private readonly pending = new Map<string, PendingTextState>()
  private itemCount = 0
  private byteCount = 0
  private pendingByteCount = 0

  /** Number of retained keys plus coordinate spans. */
  get retainedItems(): number {
    return this.itemCount
  }

  /** Total retained bytes including committed keys and currently staged deltas. */
  get retainedBytes(): number {
    return this.byteCount + this.pendingByteCount
  }

  /** Bytes currently staged awaiting {@link commit} or {@link abort}. */
  get stagedBytes(): number {
    return this.pendingByteCount
  }

  /** Stage a single text pair observation (`before` -> `after`) for `key`. */
  observeText(
    key: string,
    before: DeliveryTextObservation,
    after: DeliveryTextObservation,
    measure: DeliveryTextMeasure = measureUtf16Length,
  ): void {
    if (before.mode !== after.mode) {
      throw createSpecError(IssueCode.INVALID_ASSOCIATION, after.path, REASON_MODE_CHANGED, {
        stage: WIRE_STAGE,
      })
    }
    const pending = this.getOrCreatePendingState(key)
    let sourceChunk = before.text
    let outputChunk = after.text
    if (before.mode === DELIVERY_MODE_SNAPSHOT) {
      sourceChunk = advanceSnapshotChunk(
        pending.stagedSourceTracker,
        sourceChunk,
        before.path,
        REASON_SOURCE_SNAPSHOT_REWRITTEN,
      )
      outputChunk = advanceSnapshotChunk(
        pending.stagedOutputTracker,
        outputChunk,
        after.path,
        REASON_OUTPUT_SNAPSHOT_REWRITTEN,
      )
    }
    const beforeSpanCount = pending.nextPositions.spans.length
    appendPositionSpan(pending.nextPositions, sourceChunk, outputChunk, measure)
    this.itemCount += pending.nextPositions.spans.length - beforeSpanCount

    if (sourceChunk.length > 0) {
      pending.sourceDeltas.push(sourceChunk)
    }
    if (outputChunk.length > 0) {
      pending.outputDeltas.push(outputChunk)
    }
    this.pendingByteCount +=
      sourceChunk === outputChunk
        ? measureUtf8ByteLength(sourceChunk)
        : measureUtf8ByteLength(sourceChunk) + measureUtf8ByteLength(outputChunk)
  }

  /**
   * Observe all text increments and verify all reference intervals for one frame.
   * Changes remain staged until {@link commit} is called.
   */
  observeFrame(
    beforeTexts: readonly DeliveryTextObservation[],
    afterTexts: readonly DeliveryTextObservation[],
    beforeRanges: readonly DeliveryRangeObservation[],
    afterRanges: readonly DeliveryRangeObservation[],
    measure: DeliveryTextMeasure = measureUtf16Length,
  ): void {
    validateUniqueTexts(beforeTexts)
    validateUniqueTexts(afterTexts)
    validateUniqueRanges(beforeRanges)
    validateUniqueRanges(afterRanges)

    const afterByKey = new Map<string, DeliveryTextObservation>()
    for (const observation of afterTexts) {
      afterByKey.set(observation.key, observation)
    }
    for (const original of beforeTexts) {
      const updated = afterByKey.get(original.key)
      afterByKey.delete(original.key)
      // Removing an append still advances source position so later refs stay aligned.
      const effectiveAfter: DeliveryTextObservation = updated ?? { ...original, text: '' }
      this.observeText(original.key, original, effectiveAfter, measure)
    }
    for (const added of afterByKey.values()) {
      const emptyBefore: DeliveryTextObservation = { ...added, text: '' }
      this.observeText(added.key, emptyBefore, added, measure)
    }
    this.verifyFrameRanges(beforeRanges, afterRanges)
  }

  /** Project a `[start, end]` interval from source coordinates to delivered output coordinates. */
  projectRange(key: string, start: number, end: number, path = RANGE_PATH): ProjectedRange {
    const pending = this.pending.get(key)
    const positions = pending?.nextPositions ?? this.committed.get(key)?.positions
    if (positions === undefined) {
      throw createSpecError(IssueCode.INVALID_ASSOCIATION, path, REASON_UNPROVEN_ASSOCIATION, {
        stage: WIRE_STAGE,
      })
    }
    return projectPositions(positions, start, end, path)
  }

  /** Commit all staged text digests and coordinate spans into retained state. */
  commit(): void {
    for (const [key, pending] of this.pending) {
      const target = pending.committed
      if (target.output === target.source && pending.nextPositions.isDiverged) {
        target.output = target.source.clone()
      }
      for (const delta of pending.sourceDeltas) {
        target.source.appendDelta(delta)
      }
      if (target.output !== target.source) {
        for (const delta of pending.outputDeltas) {
          target.output.appendDelta(delta)
        }
      }
      target.positions.source = pending.nextPositions.source
      target.positions.output = pending.nextPositions.output
      target.positions.isDiverged = pending.nextPositions.isDiverged
      target.positions.spans = pending.nextPositions.spans
      this.committed.set(key, target)
    }
    this.pending.clear()
    this.pendingByteCount = 0
  }

  /** Discard all staged edits without mutating committed coordinate state. */
  abort(): void {
    for (const [key, pending] of this.pending) {
      const existing = this.committed.get(key)
      if (existing === undefined) {
        this.itemCount -= 1
        this.byteCount -= measureUtf8ByteLength(key)
      }
      const committedSpanCount = existing?.positions.spans.length ?? 0
      this.itemCount -= pending.nextPositions.spans.length - committedSpanCount
    }
    this.pending.clear()
    this.pendingByteCount = 0
  }

  /** Release all committed and staged tracking state. */
  reset(): void {
    this.committed.clear()
    this.pending.clear()
    this.itemCount = 0
    this.byteCount = 0
    this.pendingByteCount = 0
  }

  private verifyFrameRanges(
    beforeRanges: readonly DeliveryRangeObservation[],
    afterRanges: readonly DeliveryRangeObservation[],
  ): void {
    if (afterRanges.length === 0) {
      return
    }
    const beforeRangeMap = new Map<string, DeliveryRangeObservation>()
    for (const reference of beforeRanges) {
      beforeRangeMap.set(buildRangePairKey(reference.key, reference.id), reference)
    }
    for (const reference of afterRanges) {
      const original = beforeRangeMap.get(buildRangePairKey(reference.key, reference.id))
      if (original === undefined) {
        throw createSpecError(
          IssueCode.INVALID_ASSOCIATION,
          reference.path,
          REASON_UNPROVEN_ASSOCIATION,
          { stage: WIRE_STAGE },
        )
      }
      const projected = this.projectRange(
        reference.key,
        original.start,
        original.end,
        reference.path,
      )
      if (projected.start !== reference.start || projected.end !== reference.end) {
        throw createSpecError(
          IssueCode.CONVERSION_REJECTED,
          reference.path,
          REASON_INTERVAL_MISMATCH,
          { stage: WIRE_STAGE },
        )
      }
    }
  }

  private getOrCreatePendingState(key: string): PendingTextState {
    const existing = this.pending.get(key)
    if (existing !== undefined) {
      return existing
    }
    let committed = this.committed.get(key)
    if (committed === undefined) {
      const source = new TextTracker()
      committed = {
        key,
        source,
        output: source,
        positions: { source: 0, output: 0, isDiverged: false, spans: [] },
      }
      this.itemCount += 1
      this.byteCount += measureUtf8ByteLength(key)
    }
    const staged: PendingTextState = {
      committed,
      nextPositions: {
        source: committed.positions.source,
        output: committed.positions.output,
        isDiverged: committed.positions.isDiverged,
        spans: committed.positions.spans.map((span) => ({ ...span })),
      },
      sourceDeltas: [],
      outputDeltas: [],
      stagedSourceTracker: committed.source.clone(),
      stagedOutputTracker: committed.output.clone(),
    }
    this.pending.set(key, staged)
    return staged
  }
}

function advanceSnapshotChunk(
  tracker: TextTracker,
  snapshot: string,
  path: string,
  reason: string,
): string {
  try {
    return tracker.applySnapshotSuffix(snapshot)
  } catch (cause) {
    throw createSpecError(IssueCode.CONVERSION_REJECTED, path, reason, {
      stage: WIRE_STAGE,
      cause,
    })
  }
}

function appendPositionSpan(
  positions: TextPositions,
  before: string,
  after: string,
  measure: DeliveryTextMeasure,
): void {
  const sourceLength = measureTextLengthChecked(before, measure)
  const outputLength = before === after ? sourceLength : measureTextLengthChecked(after, measure)
  if (
    !Number.isSafeInteger(positions.source + sourceLength) ||
    !Number.isSafeInteger(positions.output + outputLength)
  ) {
    throw createSpecError(IssueCode.LIMIT_EXCEEDED, RANGE_PATH, REASON_POSITION_OVERFLOW, {
      stage: WIRE_STAGE,
    })
  }
  if (before === after) {
    if (positions.isDiverged) {
      addMergedSpan(positions.spans, positions.source, positions.output, sourceLength)
    }
  } else {
    if (!positions.isDiverged) {
      addMergedSpan(positions.spans, 0, 0, positions.source)
      positions.isDiverged = true
    }
    const { prefix, suffix } = findUnchangedTextEdges(before, after)
    const prefixLength = measureTextLengthChecked(before.slice(0, prefix), measure)
    const suffixLength = measureTextLengthChecked(before.slice(before.length - suffix), measure)
    if (prefixLength > sourceLength - suffixLength || prefixLength > outputLength - suffixLength) {
      throw createSpecError(IssueCode.INVALID_INPUT, MEASURE_PATH, REASON_MEASURE_INCONSISTENT, {
        stage: WIRE_STAGE,
      })
    }
    addMergedSpan(positions.spans, positions.source, positions.output, prefixLength)
    addMergedSpan(
      positions.spans,
      positions.source + sourceLength - suffixLength,
      positions.output + outputLength - suffixLength,
      suffixLength,
    )
  }
  positions.source += sourceLength
  positions.output += outputLength
}

function addMergedSpan(
  spans: PositionSpan[],
  source: number,
  output: number,
  length: number,
): void {
  if (length === 0) {
    return
  }
  const last = spans[spans.length - 1]
  if (
    last !== undefined &&
    last.local + last.length === source &&
    last.output + last.length === output
  ) {
    last.length += length
    return
  }
  spans.push({ local: source, output, length })
}

function projectPositions(
  positions: TextPositions,
  start: number,
  end: number,
  path: string,
): ProjectedRange {
  if (start < 0 || end < start || end > positions.source) {
    throw createSpecError(IssueCode.INVALID_ASSOCIATION, path, REASON_RANGE_EXCEEDS_SOURCE, {
      stage: WIRE_STAGE,
    })
  }
  if (!positions.isDiverged) {
    return { start, end }
  }
  let low = 0
  let high = positions.spans.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const span = positions.spans[mid]
    if (span !== undefined && span.local + span.length >= end) {
      high = mid
    } else {
      low = mid + 1
    }
  }
  const candidate = positions.spans[low]
  if (candidate === undefined || candidate.local > start) {
    throw createSpecError(IssueCode.CONVERSION_REJECTED, path, REASON_RANGE_INTERSECTS_REWRITE, {
      stage: WIRE_STAGE,
    })
  }
  const offset = candidate.output - candidate.local
  return { start: start + offset, end: end + offset }
}

function measureTextLengthChecked(text: string, measure: DeliveryTextMeasure): number {
  const length = measure(text)
  if (!Number.isSafeInteger(length) || length < 0) {
    throw createSpecError(IssueCode.INVALID_INPUT, MEASURE_PATH, REASON_MEASURE_NEGATIVE, {
      stage: WIRE_STAGE,
    })
  }
  return length
}

function buildRangePairKey(key: string, id: string): string {
  return `${key}${RANGE_PAIR_SEPARATOR}${id}`
}

function validateUniqueTexts(texts: readonly DeliveryTextObservation[]): void {
  const seen = new Set<string>()
  for (const item of texts) {
    if (item.key === '' || seen.has(item.key)) {
      throw createSpecError(IssueCode.INVALID_ASSOCIATION, item.path, REASON_DUPLICATE_TEXT_KEY, {
        stage: WIRE_STAGE,
      })
    }
    seen.add(item.key)
  }
}

function validateUniqueRanges(ranges: readonly DeliveryRangeObservation[]): void {
  const seen = new Set<string>()
  for (const item of ranges) {
    const pairKey = buildRangePairKey(item.key, item.id)
    if (item.key === '' || item.id === '' || seen.has(pairKey) || item.start > item.end) {
      throw createSpecError(IssueCode.INVALID_ASSOCIATION, item.path, REASON_INVALID_RANGE_RECORD, {
        stage: WIRE_STAGE,
      })
    }
    seen.add(pairKey)
  }
}
