import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import type { LlmStreamChunk } from '../llm/types.ts'
import {
  type FiveGateStepOptions,
  isMonotonicityViolationError,
  TOOL_APPROVAL_DEFERRED_ERROR_CODE,
} from '../tools/pipeline.ts'
import { DEFAULT_MAX_PARALLEL_TOOLS, raceWithAbortSignal } from '../tools/pipeline-basic.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import {
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  type ToolEntry,
} from '../tools/types.ts'
import { AgentErrorCode } from './types.ts'

const MIN_PARALLEL_PREFETCHES = 1
const HTTP_STATUS_CLIENT_CLOSED = 499
const DEFAULT_DISCARD_REASON = 'stream_discarded'
const FALLBACK_CALL_ID_PREFIX = 'call_'

const StreamingCoordinatorLimitsSchema = z.object({
  maxParallelPrefetches: z
    .number()
    .int()
    .min(MIN_PARALLEL_PREFETCHES)
    .default(DEFAULT_MAX_PARALLEL_TOOLS),
})

/**
 * Minimal tool pipeline executor contract consumed by {@link StreamingToolCoordinator}.
 *
 * Satisfied by both {@link FiveGateToolPipeline} and {@link BasicToolPipeline}.
 */
export interface StreamingToolPipelineExecutor {
  executeCall(
    call: ToolCallRequest,
    stepOptions: FiveGateStepOptions,
  ): Promise<ToolBatchExecutionItem>
  executeBatch(
    calls: readonly ToolCallRequest[],
    stepOptions: FiveGateStepOptions,
  ): Promise<readonly ToolBatchExecutionItem[]>
}

/**
 * Configuration options for constructing a {@link StreamingToolCoordinator}.
 */
export interface StreamingToolCoordinatorOptions {
  /** Tool registry queried to verify static safety flags before prefetch admission. */
  readonly registry: ToolRegistry
  /** Tool execution pipeline executing admitted prefetches and deferred calls. */
  readonly pipeline: StreamingToolPipelineExecutor
  /** Step correlation metadata, principal, loaded skills, and Turn cancellation signal. */
  readonly stepOptions: FiveGateStepOptions
  /** Whether mid-stream read-only prefetching is enabled (defaults to `true`). */
  readonly isEnabled?: boolean
  /** Upper bound on concurrently prefetched read-only tool calls (defaults to `6`). */
  readonly maxParallelPrefetches?: number
}

/**
 * Admission decision emitted when a `tool_use` block closes during LLM streaming.
 */
export const StreamingToolAdmissionStatus = {
  PREFETCHED: 'prefetched',
  DEFERRED: 'deferred',
  MALFORMED_JSON: 'malformed_json',
} as const

/** Union of valid {@link StreamingToolAdmissionStatus} values. */
export type StreamingToolAdmissionStatus =
  (typeof StreamingToolAdmissionStatus)[keyof typeof StreamingToolAdmissionStatus]

/**
 * Decision returned by {@link StreamingToolCoordinator.onChunk} or `enqueueClosedCall`.
 */
export interface StreamingToolAdmissionEvent {
  /** Whether the closed tool call was admitted immediately, deferred, or malformed. */
  readonly status: StreamingToolAdmissionStatus
  /** Model-issued tool call identifier. */
  readonly toolCallId: string
  /** Registered tool name requested by the model. */
  readonly toolName: string
}

/**
 * Point-in-time observability snapshot of {@link StreamingToolCoordinator} state.
 */
export interface StreamingToolCoordinatorSnapshot {
  /** Number of tool calls admitted and started mid-stream. */
  readonly prefetchedCount: number
  /** Number of tool calls deferred to `scheduling_tools`. */
  readonly deferredCount: number
  /** Whether a non-prefetchable barrier tool has prevented further mid-stream prefetches. */
  readonly hasEncounteredBarrier: boolean
  /** Whether {@link StreamingToolCoordinator.discard} has cancelled and discarded all prefetches. */
  readonly isDiscarded: boolean
}

interface StreamingToolDraft {
  readonly toolCallId: string
  readonly toolName: string
  readonly jsonParts: string[]
  isClosed: boolean
}

interface PrefetchedExecutionEntry {
  readonly settledPromise: Promise<PrefetchSettlement>
}

type PrefetchSettlement =
  | { readonly isFulfilled: true; readonly item: ToolBatchExecutionItem }
  | { readonly isFulfilled: false; readonly reason: unknown }

type ParsedJsonObjectResult =
  | { readonly isOk: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly isOk: false }

/**
 * Determine whether a registered {@link ToolEntry} satisfies all safety invariants for
 * mid-stream prefetch admission (`readOnly && !destructive && concurrencySafe && needsApproval === 'never'`).
 *
 * @param entry - Registered tool entry or `undefined` when unknown.
 * @returns `true` only when the tool is strictly safe to run speculatively during streaming.
 */
export function isEligibleForStreamingPrefetch(entry: ToolEntry | undefined): boolean {
  return (
    entry?.readOnly === true &&
    !entry.destructive &&
    entry.concurrencySafe &&
    entry.needsApproval === ToolApprovalPolicy.NEVER
  )
}

function createDiscardAbortError(reason: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.TURN_CANCELLED,
    domain: ErrorDomain.AGENT,
    message: `Streaming tool prefetch discarded (${reason})`,
    httpStatus: HTTP_STATUS_CLIENT_CLOSED,
    retryable: false,
    details: { reason },
  })
}

function isDeferredApprovalPrefetchResult(item: ToolBatchExecutionItem): boolean {
  return (
    !item.result.ok &&
    (item.result.errorCode === TOOL_APPROVAL_DEFERRED_ERROR_CODE ||
      item.result.metadata?.isApprovalDeferred === true)
  )
}

function parseClosedToolInputJson(rawJson: string): ParsedJsonObjectResult {
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) {
    return { isOk: true, value: Object.freeze({}) }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? { isOk: true, value: parsed } : { isOk: false }
  } catch {
    return { isOk: false }
  }
}

/**
 * Coordinates mid-stream speculative tool admission during LLM streaming to reduce latency
 * while preserving strict write-exclusivity barriers, full `AbortSignal` cancellation,
 * and deterministic model-order result aggregation.
 *
 * Only closed `tool_use` calls matching `readOnly: true && !destructive && concurrencySafe: true &&
 * needsApproval === 'never'` prior to any non-prefetchable barrier tool are admitted early.
 * Write tools, approval-requiring tools, and calls following them remain deferred until
 * `scheduling_tools` (`finalizeBatch`).
 */
export class StreamingToolCoordinator {
  private readonly registry: ToolRegistry
  private readonly pipeline: StreamingToolPipelineExecutor
  private readonly stepOptions: FiveGateStepOptions
  private readonly isEnabled: boolean
  private readonly maxParallelPrefetches: number
  private readonly internalAbortController = new AbortController()
  private readonly combinedSignal: AbortSignal

  private readonly draftsByIndex = new Map<number, StreamingToolDraft>()
  private readonly prefetchedByCallId = new Map<string, PrefetchedExecutionEntry>()
  private readonly deferredCallIds = new Set<string>()
  private hasEncounteredBarrier = false
  private isDiscarded = false

  /**
   * Construct a {@link StreamingToolCoordinator} scoped to a single model inference Step.
   *
   * @param options - Registry, pipeline executor, step execution options, and prefetch caps.
   */
  constructor(options: StreamingToolCoordinatorOptions) {
    this.registry = options.registry
    this.pipeline = options.pipeline
    this.stepOptions = options.stepOptions
    this.isEnabled = options.isEnabled ?? true
    this.maxParallelPrefetches = StreamingCoordinatorLimitsSchema.parse({
      maxParallelPrefetches: options.maxParallelPrefetches,
    }).maxParallelPrefetches
    this.combinedSignal = AbortSignal.any([
      options.stepOptions.signal,
      this.internalAbortController.signal,
    ])
  }

  /**
   * Ingest one {@link LlmStreamChunk} from the active model stream.
   *
   * Immediately launches eligible read-only tools as soon as their `tool_use` block closes
   * via `block_stop`, before the remainder of the LLM response finishes streaming.
   *
   * @param chunk - Incoming provider-neutral LLM stream chunk.
   * @returns Admission decision when a `tool_use` block closes, or `null` for other chunks.
   */
  onChunk(chunk: LlmStreamChunk): StreamingToolAdmissionEvent | null {
    if (chunk.type === 'block_start' && chunk.blockType === 'tool_use') {
      this.handleToolBlockStart(chunk.index, chunk.toolUseId, chunk.toolName)
      return null
    }
    if (chunk.type === 'tool_input_delta') {
      const draft = this.draftsByIndex.get(chunk.index)
      if (draft && !draft.isClosed) {
        draft.jsonParts.push(chunk.partialJson)
      }
      return null
    }
    if (chunk.type === 'block_stop') {
      return this.handleToolBlockStop(chunk.index)
    }
    return null
  }

  /**
   * Submit an already-closed {@link ToolCallRequest} for mid-stream prefetch admission.
   *
   * @param call - Closed model tool call request.
   * @returns Admission decision (`prefetched` or `deferred`).
   */
  enqueueClosedCall(call: ToolCallRequest): StreamingToolAdmissionEvent {
    if (this.prefetchedByCallId.has(call.toolCallId)) {
      return Object.freeze({
        status: StreamingToolAdmissionStatus.PREFETCHED,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      })
    }
    if (!this.canAdmitPrefetch(call.toolName)) {
      this.deferredCallIds.add(call.toolCallId)
      return Object.freeze({
        status: StreamingToolAdmissionStatus.DEFERRED,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      })
    }

    this.launchPrefetch(call)
    return Object.freeze({
      status: StreamingToolAdmissionStatus.PREFETCHED,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    })
  }

  /**
   * Check whether a specific `toolCallId` was admitted for mid-stream prefetch execution.
   *
   * @param toolCallId - Model-issued tool call identifier.
   * @returns `true` if started during streaming.
   */
  isPrefetched(toolCallId: string): boolean {
    return this.prefetchedByCallId.has(toolCallId)
  }

  /**
   * List all `toolCallId` values admitted for mid-stream prefetch execution in start order.
   *
   * @returns Frozen array of prefetched `toolCallId` strings.
   */
  getPrefetchedCallIds(): readonly string[] {
    return Object.freeze([...this.prefetchedByCallId.keys()])
  }

  /**
   * Capture a read-only diagnostic snapshot of coordinator state.
   *
   * @returns Frozen {@link StreamingToolCoordinatorSnapshot}.
   */
  getSnapshot(): StreamingToolCoordinatorSnapshot {
    return Object.freeze({
      prefetchedCount: this.prefetchedByCallId.size,
      deferredCount: this.deferredCallIds.size,
      hasEncounteredBarrier: this.hasEncounteredBarrier,
      isDiscarded: this.isDiscarded,
    })
  }

  /**
   * Cancel all in-flight prefetched tools and discard their outputs when the model stream
   * fails, truncates malformed JSON, or the owning Turn aborts.
   *
   * Guarantees zero leaked results and zero unhandled promise rejections.
   *
   * @param reason - Diagnostic reason attached to the internal abort error.
   */
  async discard(reason: string = DEFAULT_DISCARD_REASON): Promise<void> {
    this.isDiscarded = true
    if (!this.internalAbortController.signal.aborted) {
      this.internalAbortController.abort(createDiscardAbortError(reason))
    }
    const inFlight = [...this.prefetchedByCallId.values()].map((entry) => entry.settledPromise)
    this.prefetchedByCallId.clear()
    this.deferredCallIds.clear()
    this.draftsByIndex.clear()
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight)
    }
  }

  /**
   * Collect prefetched outcomes, execute any remaining deferred calls strictly after the
   * prefetched prefix settles, and return all settled results strictly in model call order.
   *
   * @param orderedCalls - Complete ordered list of tool calls emitted by the model in this Step.
   * @returns Frozen ordered list of {@link ToolBatchExecutionItem} values matching `orderedCalls`.
   */
  async finalizeBatch(
    orderedCalls: readonly ToolCallRequest[],
  ): Promise<readonly ToolBatchExecutionItem[]> {
    this.stepOptions.signal.throwIfAborted()
    if (this.isDiscarded) {
      throw createDiscardAbortError(DEFAULT_DISCARD_REASON)
    }
    if (orderedCalls.length === 0) {
      return Object.freeze([])
    }

    const orderedResults: Array<ToolBatchExecutionItem | undefined> = new Array(orderedCalls.length)
    const deferredEntries: Array<{ readonly index: number; readonly call: ToolCallRequest }> = []

    await this.collectPrefetchedResults(orderedCalls, orderedResults, deferredEntries)
    await this.executeDeferredEntries(deferredEntries, orderedResults)

    this.stepOptions.signal.throwIfAborted()
    const frozenResults = Object.freeze(orderedResults as ToolBatchExecutionItem[])
    if (this.stepOptions.onBatchCommit) {
      await raceWithAbortSignal(
        Promise.resolve(this.stepOptions.onBatchCommit(frozenResults)),
        this.stepOptions.signal,
      )
      this.stepOptions.signal.throwIfAborted()
    }
    return frozenResults
  }

  private handleToolBlockStart(
    index: number,
    toolUseId: string | undefined,
    toolName: string | undefined,
  ): void {
    const resolvedName = toolName ?? ''
    const resolvedId = toolUseId ?? `${FALLBACK_CALL_ID_PREFIX}${String(index)}`
    this.draftsByIndex.set(index, {
      toolCallId: resolvedId,
      toolName: resolvedName,
      jsonParts: [],
      isClosed: false,
    })

    // Erect a scheduling barrier as soon as any non-prefetchable tool appears in the stream
    // so subsequent read-only calls cannot overtake an earlier write or approval-gated tool.
    if (!isEligibleForStreamingPrefetch(this.registry.get(resolvedName))) {
      this.hasEncounteredBarrier = true
    }
  }

  private handleToolBlockStop(index: number): StreamingToolAdmissionEvent | null {
    const draft = this.draftsByIndex.get(index)
    if (!draft || draft.isClosed) return null
    draft.isClosed = true

    const parsed = parseClosedToolInputJson(draft.jsonParts.join(''))
    if (!parsed.isOk) {
      this.hasEncounteredBarrier = true
      this.deferredCallIds.add(draft.toolCallId)
      return Object.freeze({
        status: StreamingToolAdmissionStatus.MALFORMED_JSON,
        toolCallId: draft.toolCallId,
        toolName: draft.toolName,
      })
    }

    return this.enqueueClosedCall({
      toolCallId: draft.toolCallId,
      toolName: draft.toolName,
      rawInput: parsed.value,
    })
  }

  private canAdmitPrefetch(toolName: string): boolean {
    if (this.stepOptions.escalationJustification) {
      this.hasEncounteredBarrier = true
      return false
    }
    const entry = this.registry.get(toolName)
    if (!isEligibleForStreamingPrefetch(entry)) {
      this.hasEncounteredBarrier = true
      return false
    }
    return (
      this.isEnabled &&
      !this.isDiscarded &&
      !this.hasEncounteredBarrier &&
      !this.combinedSignal.aborted &&
      this.prefetchedByCallId.size < this.maxParallelPrefetches
    )
  }

  private launchPrefetch(call: ToolCallRequest): void {
    const prefetchStepOptions: FiveGateStepOptions = {
      ...this.stepOptions,
      signal: this.combinedSignal,
      shouldDeferApproval: true,
      onItemSettled: undefined,
      onBatchCommit: undefined,
    }
    const settledPromise: Promise<PrefetchSettlement> = this.pipeline
      .executeCall(call, prefetchStepOptions)
      .then(
        (item): PrefetchSettlement => ({ isFulfilled: true, item }),
        (reason: unknown): PrefetchSettlement => ({ isFulfilled: false, reason }),
      )

    this.prefetchedByCallId.set(call.toolCallId, {
      settledPromise,
    })
  }

  private async collectPrefetchedResults(
    orderedCalls: readonly ToolCallRequest[],
    orderedResults: Array<ToolBatchExecutionItem | undefined>,
    deferredEntries: Array<{ readonly index: number; readonly call: ToolCallRequest }>,
  ): Promise<void> {
    const prefetchedTasks: Array<{
      readonly index: number
      readonly call: ToolCallRequest
      readonly entry: PrefetchedExecutionEntry
    }> = []

    for (const [index, call] of orderedCalls.entries()) {
      const entry = this.prefetchedByCallId.get(call.toolCallId)
      if (entry) {
        prefetchedTasks.push({ index, call, entry })
      } else {
        deferredEntries.push({ index, call })
      }
    }

    if (prefetchedTasks.length === 0) return

    const settlements = await Promise.all(
      prefetchedTasks.map(async ({ index, call, entry }) => ({
        index,
        call,
        settlement: await entry.settledPromise,
      })),
    )

    this.applyPrefetchSettlements(settlements, orderedResults, deferredEntries)
    deferredEntries.sort((left, right) => left.index - right.index)
  }

  private applyPrefetchSettlements(
    settlements: readonly {
      readonly index: number
      readonly call: ToolCallRequest
      readonly settlement: PrefetchSettlement
    }[],
    orderedResults: Array<ToolBatchExecutionItem | undefined>,
    deferredEntries: Array<{ readonly index: number; readonly call: ToolCallRequest }>,
  ): void {
    let firstFailure: unknown
    for (const { index, call, settlement } of settlements) {
      if (!settlement.isFulfilled) {
        if (isMonotonicityViolationError(settlement.reason)) {
          throw settlement.reason
        }
        firstFailure ??= settlement.reason
        continue
      }
      if (isDeferredApprovalPrefetchResult(settlement.item)) {
        deferredEntries.push({ index, call })
        continue
      }
      orderedResults[index] = settlement.item
      this.stepOptions.onItemSettled?.(index, settlement.item)
    }

    this.stepOptions.signal.throwIfAborted()
    if (firstFailure !== undefined) {
      throw firstFailure
    }
  }

  private async executeDeferredEntries(
    deferredEntries: readonly { readonly index: number; readonly call: ToolCallRequest }[],
    orderedResults: Array<ToolBatchExecutionItem | undefined>,
  ): Promise<void> {
    if (deferredEntries.length === 0) return
    this.stepOptions.signal.throwIfAborted()

    const deferredOptions: FiveGateStepOptions = {
      ...this.stepOptions,
      shouldDeferApproval: false,
      onBatchCommit: undefined,
      onItemSettled: (deferredIndex, item) => {
        const entry = deferredEntries[deferredIndex]
        if (!entry) return
        orderedResults[entry.index] = item
        this.stepOptions.onItemSettled?.(entry.index, item)
      },
    }

    const batchItems = await this.pipeline.executeBatch(
      deferredEntries.map((entry) => entry.call),
      deferredOptions,
    )
    for (const [deferredIndex, item] of batchItems.entries()) {
      const entry = deferredEntries[deferredIndex]
      if (entry) {
        orderedResults[entry.index] = item
      }
    }
  }
}

/**
 * Create a {@link StreamingToolCoordinator} for a single model inference Step.
 *
 * @param options - Registry, tool pipeline, step options, and prefetch settings.
 * @returns Newly initialized {@link StreamingToolCoordinator}.
 */
export function createStreamingToolCoordinator(
  options: StreamingToolCoordinatorOptions,
): StreamingToolCoordinator {
  return new StreamingToolCoordinator(options)
}
