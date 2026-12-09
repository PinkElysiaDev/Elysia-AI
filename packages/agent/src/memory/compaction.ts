import { EventSurface } from '@elysia-ai/database'
import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  estimateEventTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  type TokenMeter,
} from '../llm/token-meter.ts'
import {
  type ContentBlock,
  ContentBlockType,
  LlmErrorCode,
  type LlmMessage,
  LlmMessageRole,
  type LlmServiceApi,
} from '../llm/types.ts'
import { AgentErrorCode } from '../loop/types.ts'
import { deriveMessages } from '../session/projection.ts'
import type { EventAppender } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AppendEventInput,
  type CompactionPayload,
  type SpillLocator,
} from '../session/types.ts'

/** Default number of most recent tool results preserved in full by L1 `microcompact`. */
export const DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS = 4

/** Default inline character threshold above which stale tool results fold in L1 `microcompact`. */
export const DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT = 2_048

/** Default context window occupancy ratio triggering L2 `autoCompact` (75%). */
export const DEFAULT_AUTO_COMPACT_RATIO = 0.75

/** Default number of recent turns preserved verbatim during L2 `autoCompact`. */
export const DEFAULT_KEEP_TAIL_TURNS = 4

/** Default number of recent turns preserved on the first L3 `reactiveCompact` attempt. */
export const DEFAULT_REACTIVE_KEEP_TAIL_TURNS = 1

/** Default maximum number of L3 `reactiveCompact` attempts allowed within a single Turn. */
export const DEFAULT_MAX_REACTIVE_COMPACTS_PER_TURN = 2

/** Default minimum net token reclaim ratio required to avoid tripping the rapid-refill breaker (15%). */
export const DEFAULT_MIN_RECLAIM_RATIO = 0.15

/** Default maximum consecutive rapid-refill compactions before tripping the circuit breaker. */
export const DEFAULT_MAX_CONSECUTIVE_RAPID_REFILLS = 3

/** Default summary token ceiling requested from the summarization LLM. */
export const DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 1_024

/** Default maximum number of per-turn circuit breaker states retained in LRU order. */
export const DEFAULT_MAX_CIRCUIT_BREAKER_TURNS = 2_048

const MIN_KEEP_RECENT_TOOLS = 1
const MAX_KEEP_RECENT_TOOLS = 32
const MIN_INLINE_CHAR_LIMIT = 256
const MAX_INLINE_CHAR_LIMIT = 16_384
const MIN_AUTO_COMPACT_RATIO = 0.4
const MAX_AUTO_COMPACT_RATIO = 0.95
const MIN_TAIL_TURNS = 0
const MAX_TAIL_TURNS = 20
const MAX_REACTIVE_TAIL_TURNS = 10
const MIN_REACTIVE_ATTEMPTS = 1
const MAX_REACTIVE_ATTEMPTS = 5
const MIN_RECLAIM_RATIO_BOUND = 0.05
const MAX_RECLAIM_RATIO_BOUND = 0.9
const MIN_CONSECUTIVE_REFILLS = 1
const MAX_CONSECUTIVE_REFILLS = 10
const HTTP_STATUS_UNPROCESSABLE = 422
const HTTP_STATUS_BAD_GATEWAY = 502
const PERCENT_MULTIPLIER = 100
const PERCENT_DECIMAL_PLACES = 1
const SUMMARY_EVENT_OVERHEAD_TOKENS = 16
const FALLBACK_SUMMARY_MAX_CHARS = 1_200
const TRANSCRIPT_PREVIEW_LIMIT = 4_000

const COMPACTION_SYSTEM_PROMPT =
  'Summarize the earlier conversation into a concise structured working state containing: ' +
  '(1) Goal, (2) Confirmed Facts, (3) Pending Tasks, and (4) Key Files/IDs. ' +
  'Preserve exact identifiers, file paths, and error codes; omit conversational filler.'

/**
 * Compaction mode stored in `compaction.applied` event payloads.
 */
export const CompactionKind = {
  AUTO: 'auto',
  REACTIVE: 'reactive',
  MANUAL: 'manual',
} as const

/** Union of all valid {@link CompactionKind} values. */
export type CompactionKind = (typeof CompactionKind)[keyof typeof CompactionKind]

/**
 * Machine-readable trip reasons emitted by {@link RapidRefillCircuitBreaker}.
 */
export const CircuitBreakerTripReason = {
  MAX_TURN_ATTEMPTS_EXCEEDED: 'max_turn_attempts_exceeded',
  INSUFFICIENT_RECLAIM_RATIO: 'insufficient_reclaim_ratio',
  CONSECUTIVE_RAPID_REFILLS: 'consecutive_rapid_refills',
  NO_COMPACTABLE_HISTORY: 'no_compactable_history',
} as const

/** Union of all valid {@link CircuitBreakerTripReason} values. */
export type CircuitBreakerTripReason =
  (typeof CircuitBreakerTripReason)[keyof typeof CircuitBreakerTripReason]

/**
 * Zod v4 schema governing L1 `microcompact`, L2 `autoCompact`, and L3 `reactiveCompact` budgets.
 */
export const CompactionConfigSchema = z
  .object({
    microcompact: z
      .object({
        enabled: z.boolean().default(true),
        keepRecentToolResults: z
          .number()
          .int()
          .min(MIN_KEEP_RECENT_TOOLS)
          .max(MAX_KEEP_RECENT_TOOLS)
          .default(DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS),
        inlineCharLimit: z
          .number()
          .int()
          .min(MIN_INLINE_CHAR_LIMIT)
          .max(MAX_INLINE_CHAR_LIMIT)
          .default(DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT),
      })
      .prefault({}),
    autoCompact: z
      .object({
        autoCompactRatio: z
          .number()
          .min(MIN_AUTO_COMPACT_RATIO)
          .max(MAX_AUTO_COMPACT_RATIO)
          .default(DEFAULT_AUTO_COMPACT_RATIO),
        keepTailTurns: z
          .number()
          .int()
          .min(MIN_TAIL_TURNS)
          .max(MAX_TAIL_TURNS)
          .default(DEFAULT_KEEP_TAIL_TURNS),
        summaryModelId: z.string().optional(),
      })
      .prefault({}),
    reactiveCompact: z
      .object({
        keepTailTurns: z
          .number()
          .int()
          .min(MIN_TAIL_TURNS)
          .max(MAX_REACTIVE_TAIL_TURNS)
          .default(DEFAULT_REACTIVE_KEEP_TAIL_TURNS),
        maxAttemptsPerTurn: z
          .number()
          .int()
          .min(MIN_REACTIVE_ATTEMPTS)
          .max(MAX_REACTIVE_ATTEMPTS)
          .default(DEFAULT_MAX_REACTIVE_COMPACTS_PER_TURN),
        minReclaimRatio: z
          .number()
          .min(MIN_RECLAIM_RATIO_BOUND)
          .max(MAX_RECLAIM_RATIO_BOUND)
          .default(DEFAULT_MIN_RECLAIM_RATIO),
        maxConsecutiveRapidRefills: z
          .number()
          .int()
          .min(MIN_CONSECUTIVE_REFILLS)
          .max(MAX_CONSECUTIVE_REFILLS)
          .default(DEFAULT_MAX_CONSECUTIVE_RAPID_REFILLS),
      })
      .prefault({}),
  })
  .strict()

/** Parsed three-tier compaction configuration inferred from {@link CompactionConfigSchema}. */
export type CompactionConfig = z.infer<typeof CompactionConfigSchema>

/**
 * Minimal logger interface accepted by {@link CompactionEngine} and compaction runners.
 */
export interface CompactionLogger {
  info(details: unknown, message?: string): void
  warn(details: unknown, message?: string): void
}

/**
 * Options controlling pure local L1 {@link microcompactEvents}.
 */
export interface MicrocompactOptions {
  /** Toggle microcompact folding (`true` by default). */
  readonly enabled?: boolean
  /** Number of most recent `tool.result` events kept verbatim (defaults to `4`). */
  readonly keepRecentToolResults?: number
  /** Optional turn-based retention count; when set, preserves all tool outputs in the latest N turns. */
  readonly keepRecentTurns?: number
  /** Character length threshold above which older inline tool outputs are folded (defaults to `2_048`). */
  readonly inlineCharLimit?: number
}

/**
 * Pure in-memory projection result produced by {@link microcompactEvents}.
 */
export interface MicrocompactResult {
  readonly messages: readonly LlmMessage[]
  readonly foldedCount: number
  readonly estimatedTokensBefore: number
  readonly estimatedTokensAfter: number
  readonly savedEstimatedTokens: number
}

/**
 * Validated split separating older history to summarize from recent history to keep verbatim.
 */
export interface SafeCompactionBoundary {
  readonly replacesThroughSeq: number
  readonly eventsToCompact: readonly AgentEventRecord[]
  readonly preservedTailEvents: readonly AgentEventRecord[]
  readonly previousSummary: string | null
}

/**
 * Options configuring {@link findSafeCompactionBoundary}.
 */
export interface FindCompactionBoundaryOptions {
  /** Target number of recent complete turns to preserve verbatim. */
  readonly keepTailTurns: number
  /** Allow splitting at an atomic intra-turn step boundary when all events belong to few turns. */
  readonly shouldAllowIntraTurnSplit?: boolean
  /** Number of trailing atomic step units to preserve when intra-turn splitting triggers. */
  readonly keepTailAtomicUnits?: number
}

/**
 * Input delivered to a {@link CompactionSummarizerFn} during L2/L3 compaction.
 */
export interface CompactionSummaryRequest {
  readonly sessionId: string
  readonly kind: CompactionKind
  readonly eventsToCompact: readonly AgentEventRecord[]
  readonly projectedMessages: readonly LlmMessage[]
  readonly previousSummary: string | null
  readonly signal?: AbortSignal
}

/**
 * Injectable summarization callback returning a concise working-state summary string.
 */
export type CompactionSummarizerFn = (request: CompactionSummaryRequest) => Promise<string>

/**
 * Options configuring {@link RapidRefillCircuitBreaker}.
 */
export interface RapidRefillCircuitBreakerOptions {
  /** Maximum reactive compactions allowed in a single Turn (defaults to `2`). */
  readonly maxAttemptsPerTurn?: number
  /** Minimum net token reclaim fraction required to continue (defaults to `0.15`). */
  readonly minReclaimRatio?: number
  /** Maximum consecutive rapid-refill compactions across adjacent steps (defaults to `3`). */
  readonly maxConsecutiveRapidRefills?: number
  /** Maximum distinct Turn states retained in LRU order (defaults to `2_048`). */
  readonly maxTrackedTurns?: number
}

/**
 * Read-only diagnostic snapshot of {@link RapidRefillCircuitBreaker} state.
 */
export interface CircuitBreakerSnapshot {
  readonly isTripped: boolean
  readonly tripReason: CircuitBreakerTripReason | null
  readonly consecutiveRapidRefills: number
  readonly lastReclaimRatio: number | null
}

/**
 * Input accepted by {@link CompactionEngine.autoCompact}.
 */
export interface AutoCompactInput {
  readonly sessionId: string
  readonly turnId: string
  readonly contextWindow: number
  readonly systemPromptTokens?: number
  readonly signal?: AbortSignal
}

/**
 * Outcome returned by {@link CompactionEngine.autoCompact}.
 */
export type AutoCompactResult =
  | {
      readonly status: 'skipped'
      readonly reason: 'below_threshold' | 'no_compactable_boundary'
      readonly estimatedTokens: number
      readonly messages: readonly LlmMessage[]
    }
  | {
      readonly status: 'compacted'
      readonly compactionEvent: AgentEventRecord
      readonly payload: CompactionPayload
      readonly messages: readonly LlmMessage[]
      readonly tokensBefore: number
      readonly tokensAfter: number
      readonly reclaimRatio: number
    }
  | {
      readonly status: 'fallback_microcompact'
      readonly microcompact: MicrocompactResult
      readonly messages: readonly LlmMessage[]
      readonly errorMessage: string
    }

/**
 * Input accepted by {@link CompactionEngine.reactiveCompact}.
 */
export interface ReactiveCompactInput {
  readonly sessionId: string
  readonly turnId: string
  readonly systemPromptTokens?: number
  readonly stepNumber?: number
  readonly signal?: AbortSignal
}

/**
 * Outcome returned by {@link CompactionEngine.reactiveCompact}.
 */
export interface ReactiveCompactResult {
  readonly status: 'compacted'
  readonly attemptNumber: number
  readonly compactionEvent: AgentEventRecord
  readonly payload: CompactionPayload
  readonly messages: readonly LlmMessage[]
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly reclaimRatio: number
}

/**
 * Construction options for {@link CompactionEngine}.
 */
export interface CompactionEngineOptions {
  readonly appender: EventAppender
  readonly tokenMeter: TokenMeter
  readonly summarize: CompactionSummarizerFn
  readonly config?: Partial<CompactionConfig>
  readonly circuitBreaker?: RapidRefillCircuitBreaker
  readonly logger?: CompactionLogger
  readonly now?: () => number
}

interface CompactionCommitParams {
  readonly sessionId: string
  readonly turnId: string
  readonly kind: CompactionKind
  readonly boundary: SafeCompactionBoundary
  readonly tokensBefore: number
  readonly systemPromptTokens: number
  readonly signal?: AbortSignal
}

interface CompactionCommitOutcome {
  readonly compactionEvent: AgentEventRecord
  readonly payload: CompactionPayload
  readonly messages: readonly LlmMessage[]
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly reclaimRatio: number
}

interface EventInterval {
  start: number
  end: number
}

interface AtomicEventGroup {
  readonly startIndex: number
  readonly endIndex: number
  readonly events: readonly AgentEventRecord[]
  readonly turnIds: ReadonlySet<string>
  readonly isReplaceAnchor: boolean
  readonly hasDanglingToolCall: boolean
}

function createOverflowUnrecoverableError(
  reason: CircuitBreakerTripReason,
  message: string,
  details: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.CONTEXT_OVERFLOW_UNRECOVERABLE,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus: HTTP_STATUS_UNPROCESSABLE,
    retryable: false,
    details: { reason, ...details },
  })
}

/**
 * Determine whether an unknown error represents an upstream LLM context window overflow
 * (`AGENT_LLM_CONTEXT_OVERFLOW`) eligible for L3 {@link CompactionEngine.reactiveCompact}.
 *
 * @param error - Caught error value from an inference step.
 * @returns `true` if `error` is an {@link ElysiaError} with code `AGENT_LLM_CONTEXT_OVERFLOW`.
 */
export function isContextOverflowError(error: unknown): boolean {
  return ElysiaError.is(error) && error.code === LlmErrorCode.CONTEXT_OVERFLOW
}

function sortEventsAscending(events: readonly AgentEventRecord[]): readonly AgentEventRecord[] {
  for (let index = 1; index < events.length; index += 1) {
    const prev = events[index - 1]
    const curr = events[index]
    if (prev && curr && curr.seq < prev.seq) {
      return [...events].sort((left, right) => left.seq - right.seq)
    }
  }
  return events
}

function extractActiveVisibleEvents(
  events: readonly AgentEventRecord[],
): readonly AgentEventRecord[] {
  const ordered = sortEventsAscending(events)
  let anchorIndex = 0
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const candidate = ordered[index]
    if (candidate && candidate.surface === EventSurface.REPLACE && candidate.ignorable === 0) {
      anchorIndex = index
      break
    }
  }

  const visible: AgentEventRecord[] = []
  for (let index = anchorIndex; index < ordered.length; index += 1) {
    const event = ordered[index]
    if (!event || event.ignorable === 1 || event.surface === EventSurface.EPHEMERAL) continue
    visible.push(event)
  }
  return visible
}

function readSpillFromPayload(payload: Readonly<Record<string, unknown>>): SpillLocator | null {
  const candidate = payload.spill
  if (!isPlainRecord(candidate)) return null
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.relPath !== 'string' ||
    typeof candidate.byteSize !== 'number' ||
    typeof candidate.sha256 !== 'string'
  ) {
    return null
  }
  return candidate as unknown as SpillLocator
}

function measureToolResultTextChars(payload: Readonly<Record<string, unknown>>): number {
  if (typeof payload.preview === 'string') {
    return payload.preview.length
  }
  if (!Array.isArray(payload.content)) return 0
  let charCount = 0
  for (const item of payload.content) {
    if (
      isPlainRecord(item) &&
      item.type === ContentBlockType.TEXT &&
      typeof item.text === 'string'
    ) {
      charCount += item.text.length
    }
  }
  return charCount
}

function collectProtectedToolResultSeqs(
  visibleEvents: readonly AgentEventRecord[],
  options: MicrocompactOptions,
): ReadonlySet<number> {
  if (options.keepRecentTurns !== undefined) {
    const distinctTurns: string[] = []
    const seenTurns = new Set<string>()
    for (const event of visibleEvents) {
      if (event.surface === EventSurface.REPLACE || seenTurns.has(event.turnId)) continue
      seenTurns.add(event.turnId)
      distinctTurns.push(event.turnId)
    }
    const keepTurns = Math.max(0, options.keepRecentTurns)
    const protectedTurns = new Set(keepTurns > 0 ? distinctTurns.slice(-keepTurns) : [])
    const protectedSeqs = new Set<number>()
    for (const event of visibleEvents) {
      if (event.type === AgentEventType.TOOL_RESULT && protectedTurns.has(event.turnId)) {
        protectedSeqs.add(event.seq)
      }
    }
    return protectedSeqs
  }

  const toolResultSeqs: number[] = []
  for (const event of visibleEvents) {
    if (event.type === AgentEventType.TOOL_RESULT) {
      toolResultSeqs.push(event.seq)
    }
  }
  const keepCount = Math.max(
    0,
    options.keepRecentToolResults ?? DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS,
  )
  return new Set(keepCount > 0 ? toolResultSeqs.slice(-keepCount) : [])
}

function buildFoldedToolResultEvent(
  event: AgentEventRecord,
  inlineCharLimit: number,
): { readonly event: AgentEventRecord; readonly isFolded: boolean } {
  const toolName = typeof event.payload.toolName === 'string' ? event.payload.toolName : 'tool'
  const spill = readSpillFromPayload(event.payload)
  const textChars = measureToolResultTextChars(event.payload)

  if (spill === null && textChars <= inlineCharLimit) {
    return { event, isFolded: false }
  }

  const referenceText =
    spill !== null
      ? `[Folded historical tool output: ${toolName}, ${String(spill.byteSize)} B, spillId=${spill.id}, path=${spill.relPath}]`
      : `[Folded historical tool output: ${toolName}, ${String(textChars)} chars]`

  const compactedPayload: Record<string, unknown> = {
    toolCallId: event.payload.toolCallId,
    toolName,
    content: [{ type: ContentBlockType.TEXT, text: referenceText }],
  }
  if (typeof event.payload.isError === 'boolean') compactedPayload.isError = event.payload.isError
  if (typeof event.payload.ok === 'boolean') compactedPayload.ok = event.payload.ok

  return {
    event: Object.freeze({ ...event, payload: Object.freeze(compactedPayload) }),
    isFolded: true,
  }
}

/**
 * Pure local L1 `microcompact`: fold stale oversized `tool.result` payloads into compact
 * references in memory while retaining full outputs for the most recent window.
 *
 * Performs zero LLM calls, zero database mutations, and strictly preserves `tool.call` / `tool.result`
 * pairing across the projected {@link LlmMessage} sequence.
 *
 * @param events - Persisted session events covering the active window.
 * @param options - Optional retention count and inline folding threshold.
 * @returns Frozen {@link MicrocompactResult} with projected messages and token savings.
 */
export function microcompactEvents(
  events: readonly AgentEventRecord[],
  options: MicrocompactOptions = {},
): MicrocompactResult {
  const visibleEvents = extractActiveVisibleEvents(events)
  const messagesBefore = deriveMessages(visibleEvents)
  const estimatedTokensBefore = estimateMessagesTokens(messagesBefore)

  if (options.enabled === false || visibleEvents.length === 0) {
    return Object.freeze({
      messages: messagesBefore,
      foldedCount: 0,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      savedEstimatedTokens: 0,
    })
  }

  const protectedSeqs = collectProtectedToolResultSeqs(visibleEvents, options)
  const inlineCharLimit = options.inlineCharLimit ?? DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT
  const transformedEvents: AgentEventRecord[] = []
  let foldedCount = 0

  for (const event of visibleEvents) {
    if (event.type !== AgentEventType.TOOL_RESULT || protectedSeqs.has(event.seq)) {
      transformedEvents.push(event)
      continue
    }
    const folded = buildFoldedToolResultEvent(event, inlineCharLimit)
    if (folded.isFolded) foldedCount += 1
    transformedEvents.push(folded.event)
  }

  const messagesAfter = foldedCount > 0 ? deriveMessages(transformedEvents) : messagesBefore
  const estimatedTokensAfter =
    foldedCount > 0 ? estimateMessagesTokens(messagesAfter) : estimatedTokensBefore

  return Object.freeze({
    messages: messagesAfter,
    foldedCount,
    estimatedTokensBefore,
    estimatedTokensAfter,
    savedEstimatedTokens: Math.max(0, estimatedTokensBefore - estimatedTokensAfter),
  })
}

function recordIndexRange(map: Map<string, EventInterval>, key: string, index: number): void {
  const existing = map.get(key)
  if (!existing) {
    map.set(key, { start: index, end: index })
    return
  }
  existing.start = Math.min(existing.start, index)
  existing.end = Math.max(existing.end, index)
}

function recordToolEventIntervals(
  visibleEvents: readonly AgentEventRecord[],
  index: number,
  byToolCallId: Map<string, EventInterval>,
  intervals: EventInterval[],
): void {
  const event = visibleEvents[index]
  if (!event) return
  if (event.type !== AgentEventType.TOOL_CALL && event.type !== AgentEventType.TOOL_RESULT) return

  const toolCallId = event.payload.toolCallId
  if (typeof toolCallId === 'string' && toolCallId.length > 0) {
    recordIndexRange(byToolCallId, toolCallId, index)
  }
  const prevEvent = visibleEvents[index - 1]
  const isPrecededBySameTurnAssistant =
    event.type === AgentEventType.TOOL_CALL &&
    prevEvent !== undefined &&
    prevEvent.type === AgentEventType.ASSISTANT_MESSAGE &&
    prevEvent.turnId === event.turnId
  if (isPrecededBySameTurnAssistant) {
    intervals.push({ start: index - 1, end: index })
  }
}

function collectIndivisibleIntervals(visibleEvents: readonly AgentEventRecord[]): EventInterval[] {
  const byToolCallId = new Map<string, EventInterval>()
  const byStepKey = new Map<string, EventInterval>()
  const intervals: EventInterval[] = []

  for (let index = 0; index < visibleEvents.length; index += 1) {
    const event = visibleEvents[index]
    if (!event) continue
    recordToolEventIntervals(visibleEvents, index, byToolCallId, intervals)
    if (event.stepId !== null && event.surface !== EventSurface.REPLACE) {
      recordIndexRange(byStepKey, `${event.turnId}:${event.stepId}`, index)
    }
  }

  intervals.push(...byToolCallId.values(), ...byStepKey.values())
  return mergeOverlappingIntervals(intervals, visibleEvents.length)
}

function mergeOverlappingIntervals(
  rawIntervals: readonly EventInterval[],
  totalCount: number,
): EventInterval[] {
  const allIntervals: EventInterval[] = []
  for (let index = 0; index < totalCount; index += 1) {
    allIntervals.push({ start: index, end: index })
  }
  allIntervals.push(...rawIntervals)
  allIntervals.sort((left, right) => left.start - right.start || left.end - right.end)

  const merged: EventInterval[] = []
  for (const current of allIntervals) {
    const previous = merged[merged.length - 1]
    if (!previous || current.start > previous.end) {
      merged.push({ start: current.start, end: current.end })
    } else {
      previous.end = Math.max(previous.end, current.end)
    }
  }
  return merged
}

function findDanglingToolCallIds(events: readonly AgentEventRecord[]): ReadonlySet<string> {
  const resolved = new Set<string>()
  const dangling = new Set<string>()
  for (const event of events) {
    const toolCallId = event.payload.toolCallId
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) continue
    if (event.type === AgentEventType.TOOL_RESULT) resolved.add(toolCallId)
  }
  for (const event of events) {
    if (event.type !== AgentEventType.TOOL_CALL) continue
    const toolCallId = event.payload.toolCallId
    if (typeof toolCallId === 'string' && toolCallId.length > 0 && !resolved.has(toolCallId)) {
      dangling.add(toolCallId)
    }
  }
  return dangling
}

function buildAtomicEventGroups(
  visibleEvents: readonly AgentEventRecord[],
): readonly AtomicEventGroup[] {
  const intervals = collectIndivisibleIntervals(visibleEvents)
  const danglingIds = findDanglingToolCallIds(visibleEvents)

  return intervals.map((interval) => {
    const slice = visibleEvents.slice(interval.start, interval.end + 1)
    const turnIds = new Set<string>()
    let isReplaceAnchor = false
    let hasDanglingToolCall = false

    for (const event of slice) {
      turnIds.add(event.turnId)
      if (event.surface === EventSurface.REPLACE) isReplaceAnchor = true
      const toolCallId = event.payload.toolCallId
      if (
        event.type === AgentEventType.TOOL_CALL &&
        typeof toolCallId === 'string' &&
        danglingIds.has(toolCallId)
      ) {
        hasDanglingToolCall = true
      }
    }

    return {
      startIndex: interval.start,
      endIndex: interval.end,
      events: slice,
      turnIds,
      isReplaceAnchor,
      hasDanglingToolCall,
    }
  })
}

function groupAtomicUnitsByTurn(
  atomicGroups: readonly AtomicEventGroup[],
): readonly (readonly AtomicEventGroup[])[] {
  const turnBlocks: AtomicEventGroup[][] = []
  let activeTurnKey: string | null = null

  for (const group of atomicGroups) {
    const firstTurnId = group.events[0]?.turnId ?? ''
    const currentBlock = turnBlocks[turnBlocks.length - 1]
    const shouldMergeIntoCurrentTurn =
      currentBlock !== undefined &&
      activeTurnKey !== null &&
      (group.turnIds.has(activeTurnKey) || firstTurnId === activeTurnKey)

    if (shouldMergeIntoCurrentTurn) {
      currentBlock.push(group)
    } else {
      turnBlocks.push([group])
      activeTurnKey = firstTurnId
    }
  }
  return turnBlocks
}

function countCompactableAtomicGroups(
  nonAnchorGroups: readonly AtomicEventGroup[],
  options: FindCompactionBoundaryOptions,
): number {
  const turnBlocks = groupAtomicUnitsByTurn(nonAnchorGroups)
  const safeKeepTailTurns = Math.max(0, options.keepTailTurns)

  if (safeKeepTailTurns === 0) {
    let splitGroups = nonAnchorGroups.length
    while (splitGroups > 0 && nonAnchorGroups[splitGroups - 1]?.hasDanglingToolCall) {
      splitGroups -= 1
    }
    return splitGroups
  }

  if (turnBlocks.length > safeKeepTailTurns) {
    const blocksToCompact = turnBlocks.slice(0, turnBlocks.length - safeKeepTailTurns)
    return blocksToCompact.reduce((total, block) => total + block.length, 0)
  }

  if (!options.shouldAllowIntraTurnSplit || nonAnchorGroups.length <= 1) {
    return 0
  }

  const keepAtomicUnits = Math.max(1, options.keepTailAtomicUnits ?? 1)
  return Math.max(0, nonAnchorGroups.length - keepAtomicUnits)
}

/**
 * Assert that a compaction split never separates any `tool.call` from its paired `tool.result`.
 *
 * @param eventsToCompact - Older event slice scheduled to be replaced by a summary anchor.
 * @param preservedTailEvents - Recent event slice carried forward verbatim after the summary.
 * @returns `true` if tool pairing integrity holds with zero cross-boundary splits.
 */
export function isToolPairingSplitValid(
  eventsToCompact: readonly AgentEventRecord[],
  preservedTailEvents: readonly AgentEventRecord[],
): boolean {
  const compactedCalls = new Set<string>()
  const compactedResults = new Set<string>()

  for (const event of eventsToCompact) {
    const id = event.payload.toolCallId
    if (typeof id !== 'string' || id.length === 0) continue
    if (event.type === AgentEventType.TOOL_CALL) compactedCalls.add(id)
    if (event.type === AgentEventType.TOOL_RESULT) compactedResults.add(id)
  }

  for (const event of preservedTailEvents) {
    const id = event.payload.toolCallId
    if (typeof id !== 'string' || id.length === 0) continue
    if (event.type === AgentEventType.TOOL_RESULT && compactedCalls.has(id)) return false
    if (event.type === AgentEventType.TOOL_CALL && compactedResults.has(id)) return false
  }
  return true
}

/**
 * Compute a safe `replacesThroughSeq` compaction split aligned to complete Turn/Step boundaries
 * that strictly guarantees no `tool.call` / `tool.result` pair is ever split across the boundary.
 *
 * @param events - Persisted session events (active window or full history).
 * @param options - Tail retention count and optional intra-turn fallback policy.
 * @returns Validated {@link SafeCompactionBoundary}, or `null` if no safe prefix can be compacted.
 */
export function findSafeCompactionBoundary(
  events: readonly AgentEventRecord[],
  options: FindCompactionBoundaryOptions,
): SafeCompactionBoundary | null {
  const visibleEvents = extractActiveVisibleEvents(events)
  if (visibleEvents.length === 0) return null

  const atomicGroups = buildAtomicEventGroups(visibleEvents)
  const leadingAnchor = atomicGroups[0]?.isReplaceAnchor ? atomicGroups[0] : null
  const nonAnchorGroups = leadingAnchor ? atomicGroups.slice(1) : atomicGroups
  if (nonAnchorGroups.length === 0) return null

  const compactGroupCount = countCompactableAtomicGroups(nonAnchorGroups, options)
  if (compactGroupCount === 0) return null

  const compactedGroups = [
    ...(leadingAnchor ? [leadingAnchor] : []),
    ...nonAnchorGroups.slice(0, compactGroupCount),
  ]
  const preservedGroups = nonAnchorGroups.slice(compactGroupCount)

  const eventsToCompact = compactedGroups.flatMap((group) => group.events)
  const preservedTailEvents = preservedGroups.flatMap((group) => group.events)
  const lastCompactedEvent = eventsToCompact[eventsToCompact.length - 1]
  if (!lastCompactedEvent || !isToolPairingSplitValid(eventsToCompact, preservedTailEvents)) {
    return null
  }

  const rawSummary = leadingAnchor?.events[0]?.payload.summary
  const previousSummary = typeof rawSummary === 'string' ? rawSummary : null

  return Object.freeze({
    replacesThroughSeq: lastCompactedEvent.seq,
    eventsToCompact: Object.freeze(eventsToCompact),
    preservedTailEvents: Object.freeze(preservedTailEvents),
    previousSummary,
  })
}

interface TurnCircuitState {
  attempts: number
  consecutiveRapidRefills: number
  lastCompactionStep: number | null
  lastReclaimRatio: number | null
  isTripped: boolean
  tripReason: CircuitBreakerTripReason | null
}

const EMPTY_CIRCUIT_BREAKER_SNAPSHOT: CircuitBreakerSnapshot = Object.freeze({
  isTripped: false,
  tripReason: null,
  consecutiveRapidRefills: 0,
  lastReclaimRatio: null,
})

function normalizeMaxTrackedTurns(rawLimit: number | undefined): number {
  if (rawLimit === undefined || !Number.isFinite(rawLimit) || rawLimit < 1) {
    return DEFAULT_MAX_CIRCUIT_BREAKER_TURNS
  }
  return Math.trunc(rawLimit)
}

function createInitialTurnCircuitState(): TurnCircuitState {
  return {
    attempts: 0,
    consecutiveRapidRefills: 0,
    lastCompactionStep: null,
    lastReclaimRatio: null,
    isTripped: false,
    tripReason: null,
  }
}

function toCircuitBreakerSnapshot(state: TurnCircuitState | undefined): CircuitBreakerSnapshot {
  if (!state) return EMPTY_CIRCUIT_BREAKER_SNAPSHOT
  return Object.freeze({
    isTripped: state.isTripped,
    tripReason: state.tripReason,
    consecutiveRapidRefills: state.consecutiveRapidRefills,
    lastReclaimRatio: state.lastReclaimRatio,
  })
}

/**
 * Per-turn circuit breaker guarding L3 `reactiveCompact` against infinite overflow / rapid-refill loops.
 *
 * All trip latches and counters are strictly isolated per `turnId` inside a bounded LRU map so a
 * tripped turn never poisons concurrent or subsequent turns/sessions. Trips and throws
 * `AGENT_CONTEXT_OVERFLOW_UNRECOVERABLE` whenever:
 * - A single Turn exceeds `maxAttemptsPerTurn` (default `2`),
 * - Net reclaimed tokens fall below `minReclaimRatio` (default `15%`),
 * - Consecutive rapid-refill compactions exceed `maxConsecutiveRapidRefills`, or
 * - No further safe compaction boundary exists.
 */
export class RapidRefillCircuitBreaker {
  readonly #maxAttemptsPerTurn: number
  readonly #minReclaimRatio: number
  readonly #maxConsecutiveRapidRefills: number
  readonly #maxTrackedTurns: number
  readonly #statesByTurn = new Map<string, TurnCircuitState>()
  #lastUpdatedTurnId: string | null = null

  /**
   * Construct a {@link RapidRefillCircuitBreaker}.
   *
   * @param options - Attempt cap, minimum reclaim ratio, consecutive refill ceiling, and turn cap.
   */
  constructor(options: RapidRefillCircuitBreakerOptions = {}) {
    this.#maxAttemptsPerTurn = options.maxAttemptsPerTurn ?? DEFAULT_MAX_REACTIVE_COMPACTS_PER_TURN
    this.#minReclaimRatio = options.minReclaimRatio ?? DEFAULT_MIN_RECLAIM_RATIO
    this.#maxConsecutiveRapidRefills =
      options.maxConsecutiveRapidRefills ?? DEFAULT_MAX_CONSECUTIVE_RAPID_REFILLS
    this.#maxTrackedTurns = normalizeMaxTrackedTurns(options.maxTrackedTurns)
  }

  /** Whether any currently tracked Turn is in the tripped state. */
  get isTripped(): boolean {
    for (const state of this.#statesByTurn.values()) {
      if (state.isTripped) return true
    }
    return false
  }

  /** Machine-readable reason why the most recent tripped Turn opened, or `null` when healthy. */
  get tripReason(): CircuitBreakerTripReason | null {
    if (this.#lastUpdatedTurnId !== null) {
      const latest = this.#statesByTurn.get(this.#lastUpdatedTurnId)
      if (latest?.isTripped) return latest.tripReason
    }
    return this.#findLatestTripReason()
  }

  /** Number of distinct Turns currently tracked in per-turn circuit breaker state. */
  get trackedTurnCount(): number {
    return this.#statesByTurn.size
  }

  /**
   * Check whether a specific Turn has tripped the circuit breaker.
   *
   * @param turnId - Target Turn identifier.
   * @returns `true` if `turnId` is tripped.
   */
  isTurnTripped(turnId: string): boolean {
    return this.#statesByTurn.get(turnId)?.isTripped ?? false
  }

  /**
   * Return an immutable diagnostic snapshot for `turnId` (or the most recently updated Turn).
   *
   * @param turnId - Optional Turn identifier to inspect.
   * @returns Frozen {@link CircuitBreakerSnapshot}.
   */
  getSnapshot(turnId?: string): CircuitBreakerSnapshot {
    const resolvedTurnId = turnId ?? this.#lastUpdatedTurnId
    if (resolvedTurnId === null) return EMPTY_CIRCUIT_BREAKER_SNAPSHOT
    return toCircuitBreakerSnapshot(this.#statesByTurn.get(resolvedTurnId))
  }

  /**
   * Return the number of reactive compaction attempts already executed for `turnId`.
   *
   * @param turnId - Active Turn identifier.
   * @returns Non-negative attempt count.
   */
  getTurnAttemptCount(turnId: string): number {
    return this.#statesByTurn.get(turnId)?.attempts ?? 0
  }

  /**
   * Verify whether another reactive compaction attempt is permitted for `turnId`.
   *
   * Checks strictly `turnId`'s own isolated circuit state; other tripped Turns never block `turnId`.
   * Throws `AGENT_CONTEXT_OVERFLOW_UNRECOVERABLE` immediately when `turnId` is already tripped or
   * has exhausted `maxAttemptsPerTurn`.
   *
   * @param turnId - Active Turn identifier.
   * @returns Next 1-based attempt number for `turnId`.
   */
  assertCanAttempt(turnId: string): number {
    const state = this.#statesByTurn.get(turnId)
    if (state?.isTripped) {
      throw createOverflowUnrecoverableError(
        state.tripReason ?? CircuitBreakerTripReason.MAX_TURN_ATTEMPTS_EXCEEDED,
        'Rapid-refill circuit breaker is tripped; refusing further reactive compaction',
        { turnId, consecutiveRapidRefills: state.consecutiveRapidRefills },
      )
    }

    const previousAttempts = state?.attempts ?? 0
    if (previousAttempts >= this.#maxAttemptsPerTurn) {
      this.#tripTurn(turnId, CircuitBreakerTripReason.MAX_TURN_ATTEMPTS_EXCEEDED)
      throw createOverflowUnrecoverableError(
        CircuitBreakerTripReason.MAX_TURN_ATTEMPTS_EXCEEDED,
        `Reactive compaction exceeded maxAttemptsPerTurn (${String(this.#maxAttemptsPerTurn)})`,
        {
          turnId,
          attemptCount: previousAttempts,
          maxAttemptsPerTurn: this.#maxAttemptsPerTurn,
        },
      )
    }

    return previousAttempts + 1
  }

  /**
   * Trip the breaker strictly for `turnId` when no compactable history boundary exists during overflow.
   *
   * @param turnId - Active Turn identifier.
   */
  tripNoCompactableHistory(turnId: string): never {
    this.#tripTurn(turnId, CircuitBreakerTripReason.NO_COMPACTABLE_HISTORY)
    throw createOverflowUnrecoverableError(
      CircuitBreakerTripReason.NO_COMPACTABLE_HISTORY,
      'Context overflow cannot be recovered because no safe compaction boundary remains',
      { turnId },
    )
  }

  /**
   * Record the outcome of a completed reactive compaction attempt for `outcome.turnId` and
   * enforce both the minimum net reclaim ratio and consecutive rapid-refill limits.
   *
   * @param outcome - Turn identifier, pre/post token counts, and optional step index.
   * @returns Computed reclaim ratio in `[-Infinity, 1]`.
   */
  recordAttemptOutcome(outcome: {
    readonly turnId: string
    readonly tokensBefore: number
    readonly tokensAfter: number
    readonly stepNumber?: number
  }): number {
    const state = this.#getOrCreateTurnState(outcome.turnId)
    state.attempts += 1

    const reclaimRatio =
      outcome.tokensBefore > 0
        ? (outcome.tokensBefore - outcome.tokensAfter) / outcome.tokensBefore
        : 0
    state.lastReclaimRatio = reclaimRatio

    const isAdjacentRapidRefill =
      outcome.stepNumber === undefined ||
      state.lastCompactionStep === null ||
      outcome.stepNumber - state.lastCompactionStep <= 1
    state.consecutiveRapidRefills = isAdjacentRapidRefill ? state.consecutiveRapidRefills + 1 : 1
    state.lastCompactionStep = outcome.stepNumber ?? state.lastCompactionStep

    this.#assertOutcomeWithinLimits(outcome, state, reclaimRatio)
    return reclaimRatio
  }

  #assertOutcomeWithinLimits(
    outcome: {
      readonly turnId: string
      readonly tokensBefore: number
      readonly tokensAfter: number
    },
    state: TurnCircuitState,
    reclaimRatio: number,
  ): void {
    if (reclaimRatio < this.#minReclaimRatio) {
      this.#tripState(outcome.turnId, state, CircuitBreakerTripReason.INSUFFICIENT_RECLAIM_RATIO)
      const actualPct = (reclaimRatio * PERCENT_MULTIPLIER).toFixed(PERCENT_DECIMAL_PLACES)
      const requiredPct = (this.#minReclaimRatio * PERCENT_MULTIPLIER).toFixed(
        PERCENT_DECIMAL_PLACES,
      )
      throw createOverflowUnrecoverableError(
        CircuitBreakerTripReason.INSUFFICIENT_RECLAIM_RATIO,
        `Reactive compaction reclaimed ${actualPct}% (< ${requiredPct}% threshold)`,
        {
          turnId: outcome.turnId,
          tokensBefore: outcome.tokensBefore,
          tokensAfter: outcome.tokensAfter,
          reclaimRatio,
          minReclaimRatio: this.#minReclaimRatio,
        },
      )
    }

    if (state.consecutiveRapidRefills >= this.#maxConsecutiveRapidRefills) {
      this.#tripState(outcome.turnId, state, CircuitBreakerTripReason.CONSECUTIVE_RAPID_REFILLS)
      throw createOverflowUnrecoverableError(
        CircuitBreakerTripReason.CONSECUTIVE_RAPID_REFILLS,
        `Reactive compaction tripped after ${String(state.consecutiveRapidRefills)} consecutive rapid refills`,
        {
          turnId: outcome.turnId,
          consecutiveRapidRefills: state.consecutiveRapidRefills,
          maxConsecutiveRapidRefills: this.#maxConsecutiveRapidRefills,
        },
      )
    }
  }

  /**
   * Notify the breaker that a normal inference step completed without overflow inside `turnId`,
   * clearing consecutive rapid-refill pressure while preserving `attempts` until turn completion.
   *
   * @param turnId - Active Turn identifier.
   */
  recordHealthyStep(turnId: string): void {
    const state = this.#statesByTurn.get(turnId)
    if (!state || state.isTripped) return
    state.consecutiveRapidRefills = 0
    state.lastCompactionStep = null
  }

  /**
   * Notify the breaker of healthy progress: when `turnId` is provided, releases all per-turn
   * tracking state for that completed Turn; when omitted, clears rapid-refill pressure on the
   * most recently updated Turn.
   *
   * @param turnId - Completed Turn identifier to clear from per-turn tracking (optional).
   */
  recordHealthyProgress(turnId?: string): void {
    if (turnId !== undefined) {
      this.reset(turnId)
      return
    }
    if (this.#lastUpdatedTurnId !== null) {
      this.recordHealthyStep(this.#lastUpdatedTurnId)
    }
  }

  /**
   * Reset either one specific Turn's circuit breaker state (`turnId` provided) or clear all
   * tracked Turns (`turnId` omitted).
   *
   * @param turnId - Optional Turn identifier to remove; clears all tracked Turns when omitted.
   */
  reset(turnId?: string): void {
    if (turnId !== undefined) {
      this.#statesByTurn.delete(turnId)
      if (this.#lastUpdatedTurnId === turnId) {
        this.#lastUpdatedTurnId = this.#findLatestTrackedTurnId()
      }
      return
    }
    this.#statesByTurn.clear()
    this.#lastUpdatedTurnId = null
  }

  #getOrCreateTurnState(turnId: string): TurnCircuitState {
    const existing = this.#statesByTurn.get(turnId)
    if (existing !== undefined) {
      this.#statesByTurn.delete(turnId)
      this.#statesByTurn.set(turnId, existing)
      this.#lastUpdatedTurnId = turnId
      return existing
    }

    const created = createInitialTurnCircuitState()
    this.#statesByTurn.set(turnId, created)
    this.#lastUpdatedTurnId = turnId
    while (this.#statesByTurn.size > this.#maxTrackedTurns) {
      const oldestTurnId = this.#statesByTurn.keys().next().value
      if (oldestTurnId === undefined) break
      this.#statesByTurn.delete(oldestTurnId)
    }
    return created
  }

  #tripTurn(turnId: string, reason: CircuitBreakerTripReason): void {
    const state = this.#getOrCreateTurnState(turnId)
    this.#tripState(turnId, state, reason)
  }

  #tripState(turnId: string, state: TurnCircuitState, reason: CircuitBreakerTripReason): void {
    state.isTripped = true
    state.tripReason = reason
    this.#lastUpdatedTurnId = turnId
  }

  #findLatestTrackedTurnId(): string | null {
    let latest: string | null = null
    for (const key of this.#statesByTurn.keys()) {
      latest = key
    }
    return latest
  }

  #findLatestTripReason(): CircuitBreakerTripReason | null {
    let latestReason: CircuitBreakerTripReason | null = null
    for (const state of this.#statesByTurn.values()) {
      if (state.isTripped) {
        latestReason = state.tripReason
      }
    }
    return latestReason
  }
}

function formatMessageBlocksForTranscript(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === ContentBlockType.TEXT) parts.push(block.text)
    else if (block.type === ContentBlockType.TOOL_USE) {
      parts.push(`[tool_use ${block.name}: ${JSON.stringify(block.input)}]`)
    } else if (block.type === ContentBlockType.TOOL_RESULT) {
      parts.push(
        `[tool_result ${block.toolUseId}: ${formatMessageBlocksForTranscript(block.content)}]`,
      )
    }
  }
  return parts.join('\n')
}

function buildSummarizationPromptText(request: CompactionSummaryRequest): string {
  const lines: string[] = []
  if (request.previousSummary) {
    lines.push(`Previous summary:\n${request.previousSummary}`)
  }
  for (const message of request.projectedMessages) {
    const rendered = formatMessageBlocksForTranscript(message.content)
    const clamped =
      rendered.length > TRANSCRIPT_PREVIEW_LIMIT
        ? `${rendered.slice(0, TRANSCRIPT_PREVIEW_LIMIT)}...[truncated]`
        : rendered
    lines.push(`${message.role.toUpperCase()}: ${clamped}`)
  }
  return lines.join('\n\n')
}

function extractTextFromCompleteContent(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === ContentBlockType.TEXT) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Create a {@link CompactionSummarizerFn} backed by `ctx.llm.complete()`.
 *
 * @param llm - Provider-neutral LLM service instance.
 * @param modelId - Canonical `<providerId>/<modelName>` model used for summarization.
 * @param maxOutputTokens - Optional output token cap (defaults to `1_024`).
 * @returns {@link CompactionSummarizerFn} suitable for {@link CompactionEngine}.
 */
export function createLlmCompactionSummarizer(
  llm: LlmServiceApi,
  modelId: string,
  maxOutputTokens: number = DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
): CompactionSummarizerFn {
  return async (request: CompactionSummaryRequest): Promise<string> => {
    const transcript = buildSummarizationPromptText(request)
    const response = await llm.complete({
      modelId,
      system: [COMPACTION_SYSTEM_PROMPT],
      messages: [
        {
          role: LlmMessageRole.USER,
          content: [{ type: ContentBlockType.TEXT, text: transcript }],
        },
      ],
      maxOutputTokens,
      signal: request.signal ?? new AbortController().signal,
      metadata: { sessionId: request.sessionId },
    })
    const summaryText = extractTextFromCompleteContent(response.content)
    if (summaryText.length > 0) return summaryText
    return transcript.slice(0, FALLBACK_SUMMARY_MAX_CHARS)
  }
}

function buildCarriedTailEventInputs(
  sessionId: string,
  preservedTailEvents: readonly AgentEventRecord[],
): readonly AppendEventInput[] {
  return preservedTailEvents.map((event) => ({
    sessionId,
    turnId: event.turnId,
    stepId: event.stepId,
    type: event.type,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload: event.payload,
    createdAt: event.createdAt,
  }))
}

function estimatePreservedEventsTokens(events: readonly AgentEventRecord[]): number {
  let total = 0
  for (const event of events) {
    total += estimateEventTokens(event)
  }
  return total
}

function buildCompactionCommitBatch(params: {
  readonly sessionId: string
  readonly turnId: string
  readonly payload: CompactionPayload
  readonly preservedTailEvents: readonly AgentEventRecord[]
  readonly createdAt: number
}): readonly AppendEventInput[] {
  return [
    {
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: null,
      type: AgentEventType.COMPACTION_APPLIED,
      surface: EventSurface.REPLACE,
      ignorable: 0,
      payload: params.payload as unknown as Record<string, unknown>,
      createdAt: params.createdAt,
    },
    ...buildCarriedTailEventInputs(params.sessionId, params.preservedTailEvents),
  ]
}

function buildCompactionPayload(params: {
  readonly kind: CompactionKind
  readonly boundary: SafeCompactionBoundary
  readonly summary: string
  readonly tokensBefore: number
  readonly systemPromptTokens: number
}): CompactionPayload {
  const estimatedNewTokens =
    params.systemPromptTokens +
    SUMMARY_EVENT_OVERHEAD_TOKENS +
    estimateTextTokens(params.summary) +
    estimatePreservedEventsTokens(params.boundary.preservedTailEvents)
  return Object.freeze({
    kind: params.kind,
    replacesThroughSeq: params.boundary.replacesThroughSeq,
    summary: params.summary,
    reclaimedEstimatedTokens: Math.max(0, params.tokensBefore - estimatedNewTokens),
    compactedEventCount: params.boundary.eventsToCompact.length,
  })
}

/**
 * Three-tier progressive context compaction engine orchestrating L1 `microcompact`,
 * L2 `autoCompact` (`surface = 'replace'` without deleting history), and L3 `reactiveCompact`
 * protected by {@link RapidRefillCircuitBreaker}.
 */
export class CompactionEngine {
  readonly #appender: EventAppender
  readonly #tokenMeter: TokenMeter
  readonly #summarize: CompactionSummarizerFn
  readonly #config: CompactionConfig
  readonly #circuitBreaker: RapidRefillCircuitBreaker
  readonly #logger: CompactionLogger | undefined
  readonly #now: () => number

  /**
   * Construct a {@link CompactionEngine}.
   *
   * @param options - Event store, token meter, summarizer function, config, and circuit breaker.
   */
  constructor(options: CompactionEngineOptions) {
    this.#appender = options.appender
    this.#tokenMeter = options.tokenMeter
    this.#summarize = options.summarize
    this.#config = CompactionConfigSchema.parse(options.config ?? {})
    this.#circuitBreaker =
      options.circuitBreaker ??
      new RapidRefillCircuitBreaker({
        maxAttemptsPerTurn: this.#config.reactiveCompact.maxAttemptsPerTurn,
        minReclaimRatio: this.#config.reactiveCompact.minReclaimRatio,
        maxConsecutiveRapidRefills: this.#config.reactiveCompact.maxConsecutiveRapidRefills,
      })
    this.#logger = options.logger
    this.#now = options.now ?? Date.now
  }

  /** Effective parsed {@link CompactionConfig}. */
  get config(): CompactionConfig {
    return this.#config
  }

  /** Active {@link RapidRefillCircuitBreaker} protecting L3 reactive compaction. */
  get circuitBreaker(): RapidRefillCircuitBreaker {
    return this.#circuitBreaker
  }

  /** Shared {@link TokenMeter} tracking per-session usage anchors for this engine. */
  get tokenMeter(): TokenMeter {
    return this.#tokenMeter
  }

  /**
   * Release all per-turn reactive-compaction circuit breaker state tracked for `turnId`.
   *
   * Must be called on every terminal Turn convergence (`completed`, `aborted`, `error`) so a
   * tripped or aborted Turn never leaks memory or poisons subsequent Turns.
   *
   * @param turnId - Terminal Turn identifier to evict from breaker tracking.
   */
  clearTurnState(turnId: string): void {
    this.#circuitBreaker.reset(turnId)
  }

  /**
   * Run pure local L1 `microcompact` over `events` using configured retention limits.
   *
   * @param events - Persisted session events.
   * @param overrides - Optional per-call retention or folding limit overrides.
   * @returns Frozen {@link MicrocompactResult}.
   */
  microcompact(
    events: readonly AgentEventRecord[],
    overrides?: MicrocompactOptions,
  ): MicrocompactResult {
    return microcompactEvents(events, {
      enabled: overrides?.enabled ?? this.#config.microcompact.enabled,
      keepRecentToolResults:
        overrides?.keepRecentToolResults ?? this.#config.microcompact.keepRecentToolResults,
      keepRecentTurns: overrides?.keepRecentTurns,
      inlineCharLimit: overrides?.inlineCharLimit ?? this.#config.microcompact.inlineCharLimit,
    })
  }

  /**
   * Run L2 `autoCompact` when the {@link TokenMeter} estimate reaches `contextWindow * autoCompactRatio`.
   *
   * Appends a `compaction.applied` (`surface = 'replace'`, `ignorable = 0`) anchor followed
   * atomically by intact preserved tail events without deleting any historical `agent_events` rows.
   * On non-abort summarizer errors, degrades gracefully to L1 `microcompact` with a `warn` log.
   *
   * @param input - Session ID, Turn ID, context window size, and optional cancellation signal.
   * @returns Skipped, compacted, or microcompact-fallback {@link AutoCompactResult}.
   */
  async autoCompact(input: AutoCompactInput): Promise<AutoCompactResult> {
    const activeEvents = await this.#appender.loadEventsFromLatestReplace(input.sessionId)
    const systemPromptTokens = input.systemPromptTokens ?? 0
    const estimate = this.#tokenMeter.measureContextTokens(
      activeEvents,
      systemPromptTokens,
      input.sessionId,
    )
    const shouldCompact = this.#tokenMeter.shouldTriggerAutoCompact(
      estimate.totalTokens,
      input.contextWindow,
      this.#config.autoCompact.autoCompactRatio,
    )
    if (!shouldCompact) {
      return this.#buildSkippedAutoResult('below_threshold', estimate.totalTokens, activeEvents)
    }

    const boundary = findSafeCompactionBoundary(activeEvents, {
      keepTailTurns: this.#config.autoCompact.keepTailTurns,
      shouldAllowIntraTurnSplit: true,
    })
    if (!boundary) {
      return this.#buildSkippedAutoResult(
        'no_compactable_boundary',
        estimate.totalTokens,
        activeEvents,
      )
    }

    return this.#executeAutoCompactWithFallback(input, activeEvents, boundary, estimate.totalTokens)
  }

  #buildSkippedAutoResult(
    reason: 'below_threshold' | 'no_compactable_boundary',
    estimatedTokens: number,
    activeEvents: readonly AgentEventRecord[],
  ): AutoCompactResult {
    return Object.freeze({
      status: 'skipped',
      reason,
      estimatedTokens,
      messages: this.microcompact(activeEvents).messages,
    })
  }

  async #executeAutoCompactWithFallback(
    input: AutoCompactInput,
    activeEvents: readonly AgentEventRecord[],
    boundary: SafeCompactionBoundary,
    tokensBefore: number,
  ): Promise<AutoCompactResult> {
    try {
      const committed = await this.#summarizeAndCommitCompaction({
        sessionId: input.sessionId,
        turnId: input.turnId,
        kind: CompactionKind.AUTO,
        boundary,
        tokensBefore,
        systemPromptTokens: input.systemPromptTokens ?? 0,
        signal: input.signal,
      })
      return Object.freeze({ status: 'compacted', ...committed })
    } catch (error: unknown) {
      if (input.signal?.aborted) throw error
      const errorMessage = error instanceof Error ? error.message : String(error)
      this.#logger?.warn(
        { err: error, sessionId: input.sessionId, turnId: input.turnId },
        'autoCompact summarization failed; falling back to L1 microcompact',
      )
      const fallback = this.microcompact(activeEvents)
      return Object.freeze({
        status: 'fallback_microcompact',
        microcompact: fallback,
        messages: fallback.messages,
        errorMessage,
      })
    }
  }

  /**
   * Run L3 `reactiveCompact` after hitting `AGENT_LLM_CONTEXT_OVERFLOW`, guarded by
   * {@link RapidRefillCircuitBreaker} to prevent infinite compaction / refill loops.
   *
   * Progressively tightens tail retention across attempts while strictly preserving atomic
   * `tool.call` / `tool.result` pairs.
   *
   * @param input - Session ID, Turn ID, system prompt token estimate, optional step index, and signal.
   * @returns Frozen {@link ReactiveCompactResult} when sufficient context space was reclaimed.
   */
  async reactiveCompact(input: ReactiveCompactInput): Promise<ReactiveCompactResult> {
    const attemptNumber = this.#circuitBreaker.assertCanAttempt(input.turnId)
    const activeEvents = await this.#appender.loadEventsFromLatestReplace(input.sessionId)
    const systemPromptTokens = input.systemPromptTokens ?? 0
    const tokensBefore = this.#tokenMeter.measureContextTokens(
      activeEvents,
      systemPromptTokens,
      input.sessionId,
    ).totalTokens

    const keepTailTurns = attemptNumber === 1 ? this.#config.reactiveCompact.keepTailTurns : 0
    const boundary = findSafeCompactionBoundary(activeEvents, {
      keepTailTurns,
      shouldAllowIntraTurnSplit: true,
    })
    if (!boundary) {
      this.#circuitBreaker.tripNoCompactableHistory(input.turnId)
    }

    const committed = await this.#summarizeAndCommitCompaction({
      sessionId: input.sessionId,
      turnId: input.turnId,
      kind: CompactionKind.REACTIVE,
      boundary,
      tokensBefore,
      systemPromptTokens,
      signal: input.signal,
    })

    const reclaimRatio = this.#circuitBreaker.recordAttemptOutcome({
      turnId: input.turnId,
      tokensBefore: committed.tokensBefore,
      tokensAfter: committed.tokensAfter,
      stepNumber: input.stepNumber,
    })

    return Object.freeze({
      status: 'compacted',
      attemptNumber,
      compactionEvent: committed.compactionEvent,
      payload: committed.payload,
      messages: committed.messages,
      tokensBefore: committed.tokensBefore,
      tokensAfter: committed.tokensAfter,
      reclaimRatio,
    })
  }

  async #requestNonEmptySummary(params: CompactionCommitParams): Promise<string> {
    params.signal?.throwIfAborted()
    const rawSummary = await this.#summarize({
      sessionId: params.sessionId,
      kind: params.kind,
      eventsToCompact: params.boundary.eventsToCompact,
      projectedMessages: deriveMessages(params.boundary.eventsToCompact),
      previousSummary: params.boundary.previousSummary,
      signal: params.signal,
    })
    params.signal?.throwIfAborted()

    const summary = rawSummary.trim()
    if (summary.length === 0) {
      throw new ElysiaError({
        code: LlmErrorCode.UPSTREAM_ERROR,
        domain: ErrorDomain.AGENT,
        message: 'Compaction summarizer returned an empty summary',
        httpStatus: HTTP_STATUS_BAD_GATEWAY,
        retryable: true,
      })
    }
    return summary
  }

  async #summarizeAndCommitCompaction(
    params: CompactionCommitParams,
  ): Promise<CompactionCommitOutcome> {
    const summary = await this.#requestNonEmptySummary(params)
    const payload = buildCompactionPayload({
      kind: params.kind,
      boundary: params.boundary,
      summary,
      tokensBefore: params.tokensBefore,
      systemPromptTokens: params.systemPromptTokens,
    })
    const batch = buildCompactionCommitBatch({
      sessionId: params.sessionId,
      turnId: params.turnId,
      payload,
      preservedTailEvents: params.boundary.preservedTailEvents,
      createdAt: this.#now(),
    })

    const committedBatch = await this.#appender.appendBatchInSession(params.sessionId, batch)
    this.#tokenMeter.resetAnchor(params.sessionId)
    const tokensAfter = this.#tokenMeter.measureContextTokens(
      committedBatch,
      params.systemPromptTokens,
      params.sessionId,
    ).totalTokens
    const reclaimRatio =
      params.tokensBefore > 0 ? (params.tokensBefore - tokensAfter) / params.tokensBefore : 0

    return {
      compactionEvent: committedBatch[0] as AgentEventRecord,
      payload,
      messages: deriveMessages(committedBatch),
      tokensBefore: params.tokensBefore,
      tokensAfter,
      reclaimRatio,
    }
  }
}

/**
 * Factory creating a configured {@link CompactionEngine}.
 *
 * @param options - Event store, token meter, summarizer, configuration, and breaker options.
 * @returns Configured {@link CompactionEngine}.
 */
export function createCompactionEngine(options: CompactionEngineOptions): CompactionEngine {
  return new CompactionEngine(options)
}
