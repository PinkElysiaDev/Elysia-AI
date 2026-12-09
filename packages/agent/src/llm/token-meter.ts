import { EventSurface } from '@elysia-ai/database'
import type { AgentEventRecord, SessionTokenUsageTotals } from '../session/types.ts'
import {
  type ContentBlock,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  type LlmMessage,
  type TokenUsageBuckets,
} from './types.ts'

const ASCII_CHAR_CODE_MAX = 0x7f
const ASCII_CHARS_PER_TOKEN = 4
const NON_ASCII_TOKENS_PER_CHAR = 1.5
const MESSAGE_OVERHEAD_TOKENS = 4
const TOOL_CALL_OVERHEAD_TOKENS = 12
const IMAGE_ESTIMATE_TOKENS = 256
const FILE_ESTIMATE_TOKENS = 64
const DEFAULT_AUTO_COMPACT_RATIO = 0.75
const DEFAULT_ANCHOR_SESSION_SLOT = '__default__'

/** Default maximum number of per-session exact usage anchors retained in LRU order. */
export const DEFAULT_MAX_ANCHOR_SESSIONS = 2_048

/**
 * Optional configuration for {@link TokenMeter}.
 */
export interface TokenMeterOptions {
  /** Maximum distinct session anchors retained in LRU order (defaults to `2_048`). */
  readonly maxAnchorSessions?: number
}

/**
 * Exact API usage anchor captured after a completed LLM inference step.
 */
export interface TokenUsageAnchor {
  /** Session event sequence number corresponding to the anchored step. */
  readonly anchorSeq: number
  /** Exact total input tokens (`uncachedInput + cacheRead + cacheWrite`) reported by the provider. */
  readonly exactPromptTokens: number
  /** Exact total output tokens (`output + reasoning`) reported by the provider. */
  readonly exactOutputTokens: number
  /** UTC millisecond timestamp when this anchor was recorded. */
  readonly recordedAt: number
}

/**
 * Provider-agnostic raw usage payload normalized into mutually exclusive {@link TokenUsageBuckets}.
 */
export interface ProviderRawTokenUsage {
  /** Total prompt input tokens including cache tokens (e.g. OpenAI `prompt_tokens`). */
  readonly totalInputTokens?: number
  /** Uncached input tokens already excluding cache tokens (e.g. Anthropic `input_tokens`). */
  readonly uncachedInput?: number
  /** Prompt-cache read tokens. */
  readonly cacheRead?: number
  /** Prompt-cache creation/write tokens. */
  readonly cacheWrite?: number
  /** Reported completion output tokens. */
  readonly output?: number
  /** Reported reasoning/thinking tokens. */
  readonly reasoning?: number
  /** Set `true` when `output` already includes `reasoning` (e.g. OpenAI `completion_tokens`). */
  readonly isReasoningIncludedInOutput?: boolean
}

/**
 * Context window occupancy estimate produced by {@link TokenMeter.measureContextTokens}.
 */
export interface ContextTokenEstimate {
  /** Total estimated context tokens ready for the next inference step. */
  readonly totalTokens: number
  /** Exact token baseline contributed by the active usage anchor (`0` when unanchored). */
  readonly anchorTokens: number
  /** Heuristic token estimate for events added after the anchor (or all visible events). */
  readonly deltaEstimatedTokens: number
  /** Sequence number of the active usage anchor, or `null` if unanchored or reset by compaction. */
  readonly anchorSeq: number | null
  /** Whether the estimate is grounded in a valid API usage anchor. */
  readonly isAnchored: boolean
  /** Latest model-visible `surface = 'replace'` sequence number observed in the event stream. */
  readonly replaceAnchorSeq: number | null
}

function sanitizeTokenCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.trunc(value)
}

/**
 * Normalize a partial usage object into frozen non-negative integer {@link TokenUsageBuckets}.
 *
 * @param raw - Partial or unvalidated token counts.
 * @returns Frozen normalized {@link TokenUsageBuckets}.
 */
export function normalizeTokenUsageBuckets(raw: Partial<TokenUsageBuckets>): TokenUsageBuckets {
  return Object.freeze({
    uncachedInput: sanitizeTokenCount(raw.uncachedInput),
    cacheRead: sanitizeTokenCount(raw.cacheRead),
    cacheWrite: sanitizeTokenCount(raw.cacheWrite),
    output: sanitizeTokenCount(raw.output),
    reasoning: sanitizeTokenCount(raw.reasoning),
  })
}

/**
 * Normalize vendor-specific token usage figures (Anthropic separate buckets or OpenAI inclusive
 * prompt/completion totals) into strictly mutually exclusive {@link TokenUsageBuckets}.
 *
 * @param input - Vendor usage counts with optional inclusivity flags.
 * @returns Frozen mutually exclusive {@link TokenUsageBuckets}.
 */
export function normalizeProviderTokenUsage(input: ProviderRawTokenUsage): TokenUsageBuckets {
  const cacheRead = sanitizeTokenCount(input.cacheRead)
  const cacheWrite = sanitizeTokenCount(input.cacheWrite)
  const reasoning = sanitizeTokenCount(input.reasoning)
  const rawOutput = sanitizeTokenCount(input.output)

  const uncachedInput =
    input.uncachedInput !== undefined
      ? sanitizeTokenCount(input.uncachedInput)
      : Math.max(0, sanitizeTokenCount(input.totalInputTokens) - cacheRead - cacheWrite)

  const output = input.isReasoningIncludedInOutput ? Math.max(0, rawOutput - reasoning) : rawOutput

  return Object.freeze({
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
  })
}

/**
 * Add two {@link TokenUsageBuckets} instances bucket-by-bucket without cross-bucket overlap.
 *
 * @param base - Existing accumulated usage buckets.
 * @param delta - Incremental usage buckets to add.
 * @returns Frozen summed {@link TokenUsageBuckets}.
 */
export function addTokenUsageBuckets(
  base: TokenUsageBuckets,
  delta: TokenUsageBuckets,
): TokenUsageBuckets {
  const normalizedDelta = normalizeTokenUsageBuckets(delta)
  return Object.freeze({
    uncachedInput: base.uncachedInput + normalizedDelta.uncachedInput,
    cacheRead: base.cacheRead + normalizedDelta.cacheRead,
    cacheWrite: base.cacheWrite + normalizedDelta.cacheWrite,
    output: base.output + normalizedDelta.output,
    reasoning: base.reasoning + normalizedDelta.reasoning,
  })
}

/**
 * Compute total prompt input tokens across all three mutually exclusive input buckets.
 *
 * @param usage - Normalized token usage buckets.
 * @returns `uncachedInput + cacheRead + cacheWrite`.
 */
export function getPromptInputTokens(usage: TokenUsageBuckets): number {
  return usage.uncachedInput + usage.cacheRead + usage.cacheWrite
}

/**
 * Compute total generated output tokens across standard output and separate reasoning buckets.
 *
 * @param usage - Normalized token usage buckets.
 * @returns `output + reasoning`.
 */
export function getTotalOutputTokens(usage: TokenUsageBuckets): number {
  return usage.output + usage.reasoning
}

/**
 * Compute total billed tokens as the exact sum of all mutually exclusive buckets.
 *
 * @param usage - Normalized token usage buckets.
 * @returns Sum of `uncachedInput`, `cacheRead`, `cacheWrite`, `output`, and `reasoning`.
 */
export function getTotalTokens(usage: TokenUsageBuckets): number {
  return getPromptInputTokens(usage) + getTotalOutputTokens(usage)
}

/**
 * Map {@link TokenUsageBuckets} into the persisted `agent_sessions.token_usage_json` shape.
 *
 * @param usage - Mutually exclusive token usage buckets.
 * @returns Frozen {@link SessionTokenUsageTotals}.
 */
export function toSessionTokenUsageTotals(usage: TokenUsageBuckets): SessionTokenUsageTotals {
  const normalized = normalizeTokenUsageBuckets(usage)
  return Object.freeze({
    input: normalized.uncachedInput,
    output: normalized.output,
    cacheRead: normalized.cacheRead,
    cacheWrite: normalized.cacheWrite,
    reasoning: normalized.reasoning,
  })
}

/**
 * Accumulate a {@link TokenUsageBuckets} delta into persisted {@link SessionTokenUsageTotals}.
 *
 * @param existing - Stored session totals from `agent_sessions.token_usage_json`.
 * @param delta - Newly measured turn or step usage buckets.
 * @returns Frozen merged {@link SessionTokenUsageTotals}.
 */
export function mergeSessionTokenUsageTotals(
  existing: SessionTokenUsageTotals,
  delta: TokenUsageBuckets,
): SessionTokenUsageTotals {
  const normalized = normalizeTokenUsageBuckets(delta)
  return Object.freeze({
    input: sanitizeTokenCount(existing.input) + normalized.uncachedInput,
    output: sanitizeTokenCount(existing.output) + normalized.output,
    cacheRead: sanitizeTokenCount(existing.cacheRead) + normalized.cacheRead,
    cacheWrite: sanitizeTokenCount(existing.cacheWrite) + normalized.cacheWrite,
    reasoning: sanitizeTokenCount(existing.reasoning) + normalized.reasoning,
  })
}

/**
 * Estimate token count for a UTF-8 string using script-aware ASCII vs non-ASCII density ratios.
 *
 * @param text - Input text to estimate.
 * @returns Non-negative integer token estimate.
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let asciiChars = 0
  let nonAsciiChars = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) <= ASCII_CHAR_CODE_MAX) {
      asciiChars += 1
    } else {
      nonAsciiChars += 1
    }
  }
  return Math.ceil(asciiChars / ASCII_CHARS_PER_TOKEN + nonAsciiChars * NON_ASCII_TOKENS_PER_CHAR)
}

/**
 * Estimate token consumption for a single provider-neutral {@link ContentBlock}.
 *
 * @param block - Content block to measure.
 * @returns Non-negative integer token estimate.
 */
export function estimateContentBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case ContentBlockType.TEXT:
      return estimateTextTokens(block.text)
    case ContentBlockType.THINKING:
      return estimateTextTokens(block.thinking)
    case ContentBlockType.IMAGE:
      return IMAGE_ESTIMATE_TOKENS
    case ContentBlockType.FILE:
      return FILE_ESTIMATE_TOKENS + estimateTextTokens(block.name)
    case ContentBlockType.TOOL_USE:
      return (
        TOOL_CALL_OVERHEAD_TOKENS +
        estimateTextTokens(block.name) +
        estimateTextTokens(JSON.stringify(block.input))
      )
    case ContentBlockType.TOOL_RESULT: {
      let nestedTokens = TOOL_CALL_OVERHEAD_TOKENS
      for (const childBlock of block.content) {
        nestedTokens += estimateContentBlockTokens(childBlock)
      }
      return nestedTokens
    }
  }
}

/**
 * Estimate total tokens across a sequence of projected {@link LlmMessage} items.
 *
 * @param messages - Projected model-visible messages.
 * @returns Non-negative integer token estimate.
 */
export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS
    for (const block of message.content) {
      total += estimateContentBlockTokens(block)
    }
  }
  return total
}

/**
 * Estimate model-visible token contribution of a single {@link AgentEventRecord}.
 *
 * Skips `ignorable = 1` and `surface = 'ephemeral'` records with a zero cost.
 *
 * @param event - Persisted session event record.
 * @returns Non-negative integer token estimate.
 */
export function estimateEventTokens(event: AgentEventRecord): number {
  if (event.ignorable === 1 || event.surface === EventSurface.EPHEMERAL) {
    return 0
  }
  return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(JSON.stringify(event.payload))
}

function findLatestVisibleReplaceSeq(events: readonly AgentEventRecord[]): number | null {
  let latestReplaceSeq: number | null = null
  for (const event of events) {
    if (event.surface === EventSurface.REPLACE && event.ignorable === 0) {
      if (latestReplaceSeq === null || event.seq > latestReplaceSeq) {
        latestReplaceSeq = event.seq
      }
    }
  }
  return latestReplaceSeq
}

function sumEstimatedTokensFromSeq(
  events: readonly AgentEventRecord[],
  minSeq: number,
  isInclusive: boolean,
): number {
  let total = 0
  for (const event of events) {
    const isIncluded = isInclusive ? event.seq >= minSeq : event.seq > minSeq
    if (!isIncluded) continue
    total += estimateEventTokens(event)
  }
  return total
}

function resolveSessionSlotKey(sessionId: string | undefined): string {
  return sessionId !== undefined && sessionId.length > 0 ? sessionId : DEFAULT_ANCHOR_SESSION_SLOT
}

function normalizeMaxAnchorSessions(rawLimit: number | undefined): number {
  if (rawLimit === undefined || !Number.isFinite(rawLimit) || rawLimit < 1) {
    return DEFAULT_MAX_ANCHOR_SESSIONS
  }
  return Math.trunc(rawLimit)
}

/**
 * Replay-aware token meter combining per-session exact provider usage anchors (bounded LRU),
 * post-anchor incremental estimation, compaction-aware anchor resets, and strictly mutually
 * exclusive usage buckets.
 */
export class TokenMeter {
  readonly #maxAnchorSessions: number
  readonly #anchorsBySession = new Map<string, TokenUsageAnchor>()
  #cumulativeUsage: TokenUsageBuckets = EMPTY_TOKEN_USAGE_BUCKETS
  #lastStepUsage: TokenUsageBuckets | null = null

  /**
   * Construct a {@link TokenMeter}.
   *
   * @param options - Optional LRU session anchor capacity override.
   */
  constructor(options?: TokenMeterOptions) {
    this.#maxAnchorSessions = normalizeMaxAnchorSessions(options?.maxAnchorSessions)
  }

  /**
   * Record exact provider usage returned for a step ending at `anchorSeq`.
   *
   * Accumulates into cumulative billing totals and updates the exact context watermark anchor
   * for `sessionId` (falling back to the default slot when omitted).
   *
   * @param anchorSeq - Latest committed event sequence covered by the model response.
   * @param usage - Mutually exclusive provider usage buckets for this step.
   * @param recordedAt - Optional UTC millisecond timestamp (defaults to `Date.now()`).
   * @param sessionId - Optional session identifier isolating this usage anchor from other sessions.
   * @returns Frozen normalized usage buckets recorded for this step.
   */
  recordUsage(
    anchorSeq: number,
    usage: TokenUsageBuckets,
    recordedAt: number = Date.now(),
    sessionId?: string,
  ): TokenUsageBuckets {
    const normalized = normalizeTokenUsageBuckets(usage)
    this.#cumulativeUsage = addTokenUsageBuckets(this.#cumulativeUsage, normalized)
    this.#lastStepUsage = normalized
    const anchor: TokenUsageAnchor = Object.freeze({
      anchorSeq,
      exactPromptTokens: getPromptInputTokens(normalized),
      exactOutputTokens: getTotalOutputTokens(normalized),
      recordedAt,
    })
    this.#setSessionAnchor(resolveSessionSlotKey(sessionId), anchor)
    return normalized
  }

  /**
   * Return the active exact API usage anchor for `sessionId`, or `null` if none is currently valid.
   *
   * @param sessionId - Optional session identifier (defaults to the legacy shared slot).
   */
  getAnchor(sessionId?: string): TokenUsageAnchor | null {
    return this.#anchorsBySession.get(resolveSessionSlotKey(sessionId)) ?? null
  }

  /**
   * Return cumulative mutually exclusive usage buckets recorded across all steps.
   */
  getCumulativeUsage(): TokenUsageBuckets {
    return this.#cumulativeUsage
  }

  /**
   * Return the most recently recorded step usage buckets, or `null` if no step was recorded.
   */
  getLastStepUsage(): TokenUsageBuckets | null {
    return this.#lastStepUsage
  }

  /**
   * Clear the context estimation anchor for `sessionId` (for example after compaction) while
   * keeping cumulative billing totals and other sessions' anchors intact.
   *
   * @param sessionId - Optional session identifier (defaults to the legacy shared slot).
   */
  resetAnchor(sessionId?: string): void {
    this.#anchorsBySession.delete(resolveSessionSlotKey(sessionId))
  }

  /**
   * Measure current model-visible context occupancy from persisted events.
   *
   * Automatically invalidates a stale anchor for `sessionId` when a newer `surface = 'replace'`
   * compaction event appears after `anchor.anchorSeq`, recomputing cleanly from the compaction summary.
   *
   * @param events - Persisted session events covering the active projection window.
   * @param systemPromptTokens - Estimated token count of the current system prompt (used when unanchored).
   * @param sessionId - Optional session identifier selecting the per-session usage anchor slot.
   * @returns Detailed {@link ContextTokenEstimate}.
   */
  measureContextTokens(
    events: readonly AgentEventRecord[],
    systemPromptTokens: number = 0,
    sessionId?: string,
  ): ContextTokenEstimate {
    const slotKey = resolveSessionSlotKey(sessionId)
    const replaceAnchorSeq = findLatestVisibleReplaceSeq(events)
    let anchor = this.#touchSessionAnchor(slotKey)

    const isAnchorInvalidated =
      anchor !== null && replaceAnchorSeq !== null && replaceAnchorSeq > anchor.anchorSeq
    if (isAnchorInvalidated) {
      this.#anchorsBySession.delete(slotKey)
      anchor = null
    }

    if (anchor !== null) {
      const anchorTokens = anchor.exactPromptTokens + anchor.exactOutputTokens
      const deltaEstimatedTokens = sumEstimatedTokensFromSeq(events, anchor.anchorSeq, false)
      return Object.freeze({
        totalTokens: anchorTokens + deltaEstimatedTokens,
        anchorTokens,
        deltaEstimatedTokens,
        anchorSeq: anchor.anchorSeq,
        isAnchored: true,
        replaceAnchorSeq,
      })
    }

    const minSeq = replaceAnchorSeq ?? 0
    const deltaEstimatedTokens =
      sanitizeTokenCount(systemPromptTokens) + sumEstimatedTokensFromSeq(events, minSeq, true)
    return Object.freeze({
      totalTokens: deltaEstimatedTokens,
      anchorTokens: 0,
      deltaEstimatedTokens,
      anchorSeq: null,
      isAnchored: false,
      replaceAnchorSeq,
    })
  }

  #setSessionAnchor(slotKey: string, anchor: TokenUsageAnchor): void {
    this.#anchorsBySession.delete(slotKey)
    this.#anchorsBySession.set(slotKey, anchor)
    while (this.#anchorsBySession.size > this.#maxAnchorSessions) {
      const oldestKey = this.#anchorsBySession.keys().next().value
      if (oldestKey === undefined) break
      this.#anchorsBySession.delete(oldestKey)
    }
  }

  #touchSessionAnchor(slotKey: string): TokenUsageAnchor | null {
    const anchor = this.#anchorsBySession.get(slotKey)
    if (anchor === undefined) return null
    this.#anchorsBySession.delete(slotKey)
    this.#anchorsBySession.set(slotKey, anchor)
    return anchor
  }

  /**
   * Evaluate whether the estimated context occupancy meets or exceeds the auto-compaction watermark.
   *
   * @param estimatedTokens - Current context token count from {@link measureContextTokens}.
   * @param contextWindow - Target model's maximum context window size.
   * @param ratio - Trigger ratio in `(0, 1]` (defaults to `0.75`).
   * @returns `true` when auto-compaction should run before the next inference step.
   */
  shouldTriggerAutoCompact(
    estimatedTokens: number,
    contextWindow: number,
    ratio: number = DEFAULT_AUTO_COMPACT_RATIO,
  ): boolean {
    if (contextWindow <= 0 || ratio <= 0) return false
    return estimatedTokens >= Math.floor(contextWindow * ratio)
  }
}
