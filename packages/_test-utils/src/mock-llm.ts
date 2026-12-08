/**
 * Controllable deterministic {@link LlmProvider} test double (`MockLlmProvider`)
 * supporting scripted text/thinking streams, tool-call batches, `finishReason: 'length'`
 * continuations, delay/barrier/abort/fault injection, and immutable `capturedRequests`.
 */

import {
  EMPTY_TOKEN_USAGE_BUCKETS,
  FinishReason,
  LlmErrorCode,
  type LlmMessage,
  type LlmModelInfo,
  type LlmProvider,
  type LlmReasoningEffort,
  type LlmRequestMetadata,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type LlmToolDefinition,
  type TokenUsageBuckets,
} from '@elysia-ai/agent'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { waitAbortableDelay } from './mock-adapter.ts'

const DEFAULT_MOCK_PROVIDER_ID = 'mock'
const DEFAULT_MOCK_DISPLAY_NAME = 'Mock LLM Provider'
const DEFAULT_MOCK_MODEL_NAME = 'elysia-v1'
const DEFAULT_MOCK_MODEL_DISPLAY_NAME = 'Mock Elysia Model'
const DEFAULT_CONTEXT_WINDOW = 32_000
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096
const DEFAULT_UNCACHED_INPUT_TOKENS = 100
const DEFAULT_OUTPUT_TOKENS = 32
const ABORT_EVENT_NAME = 'abort' as const
const HTTP_STATUS_ABORTED = 499
const MOCK_REQUEST_ID_PREFIX = 'mock-req-'
const MOCK_TOOL_CALL_ID_PREFIX = 'mock-call-'

/**
 * Scripted tool invocation emitted as a `tool_use` block during a {@link MockLlmScriptedTurn}.
 */
export interface MockLlmToolCallSpec {
  /** Optional explicit `toolUseId` (auto-generated when omitted). */
  readonly id?: string
  /** Registered tool name to invoke. */
  readonly name: string
  /** Structured JSON input object serialized into `tool_input_delta` frames. */
  readonly input: Readonly<Record<string, unknown>>
  /** Optional explicit partial JSON chunks overriding single-chunk `JSON.stringify(input)`. */
  readonly inputJsonChunks?: readonly string[]
}

/**
 * Deterministic response script consumed by {@link MockLlmProvider.stream} on a single LLM call.
 */
export interface MockLlmScriptedTurn {
  /** Optional text reply emitted either as a single delta or chunk-by-chunk array. */
  readonly text?: string | readonly string[]
  /** Optional reasoning / thinking block emitted before text and tool blocks. */
  readonly thinking?: string | readonly string[]
  /** Optional batch of tool calls emitted in the same assistant step. */
  readonly toolCalls?: readonly MockLlmToolCallSpec[]
  /**
   * Explicit stream {@link FinishReason} (e.g. `FinishReason.LENGTH` to exercise continuation).
   * Defaults to `FinishReason.TOOL_USE` when `toolCalls` is non-empty, otherwise `FinishReason.STOP`.
   */
  readonly finishReason?: FinishReason
  /** Optional mutually exclusive token usage override merged over non-zero defaults. */
  readonly usage?: Partial<TokenUsageBuckets>
  /** Optional explicit `message_start.requestId` value. */
  readonly requestId?: string
  /** Optional abort-aware delay in milliseconds before emitting the first chunk. */
  readonly startDelayMs?: number
  /** Optional abort-aware delay in milliseconds applied before each emitted chunk. */
  readonly chunkDelayMs?: number
  /** Optional deterministic barrier awaited before emitting chunks (honors `req.signal`). */
  readonly gate?: Promise<void>
  /** Optional error or factory thrown to inject upstream failures (immediately or mid-stream). */
  readonly error?: Error | ((req: LlmStreamRequest, callIndex: number) => Error)
  /** When set alongside `error`, emit this many chunks before throwing `error`. */
  readonly failAfterChunks?: number
  /** Optional raw chunk sequence bypassing automatic block construction. */
  readonly customChunks?: readonly LlmStreamChunk[]
}

/**
 * Immutable snapshot of an {@link LlmStreamRequest} captured by {@link MockLlmProvider}.
 */
export interface CapturedLlmRequest {
  /** 0-based invocation counter for this provider instance. */
  readonly callIndex: number
  /** UTC epoch milliseconds when the request entered {@link MockLlmProvider.stream}. */
  readonly timestamp: number
  /** Canonical `<providerId>/<modelName>` requested. */
  readonly modelId: string
  /** Frozen copy of ordered system prompt blocks. */
  readonly system: readonly string[]
  /** Deep-cloned snapshot of projected conversation messages. */
  readonly messages: readonly LlmMessage[]
  /** Optional cloned snapshot of exposed tool definitions. */
  readonly tools?: readonly LlmToolDefinition[]
  /** Optional max output token cap. */
  readonly maxOutputTokens?: number
  /** Optional sampling temperature. */
  readonly temperature?: number
  /** Optional reasoning effort level. */
  readonly reasoningEffort?: LlmReasoningEffort
  /** Optional fallback model list. */
  readonly fallbackModels?: readonly string[]
  /** Optional non-secret correlation metadata. */
  readonly metadata?: Readonly<LlmRequestMetadata>
}

/**
 * Options configuring {@link createMockLlmProvider}.
 */
export interface CreateMockLlmProviderOptions {
  /** Provider identifier prefix (defaults to `'mock'`). */
  readonly id?: string
  /** Human-readable provider display name. */
  readonly displayName?: string
  /** Custom advertised model descriptors (defaults to `<id>/elysia-v1`). */
  readonly models?: readonly LlmModelInfo[]
  /** Initial FIFO queue of scripted LLM responses. */
  readonly scriptedTurns?: readonly MockLlmScriptedTurn[]
  /** Optional fallback turn reused once `scriptedTurns` is exhausted. */
  readonly defaultTurn?: MockLlmScriptedTurn
}

/**
 * Controllable deterministic {@link LlmProvider} exposing request capture and script controls.
 */
export interface MockLlmProvider extends LlmProvider {
  /** Default canonical `<providerId>/<modelName>` identifier advertised by this mock provider. */
  readonly defaultModelId: string
  /** Live read-only snapshots of every {@link LlmStreamRequest} received by `stream()`. */
  readonly capturedRequests: readonly CapturedLlmRequest[]
  /** Append one scripted turn to the FIFO response queue. */
  enqueueTurn(turn: MockLlmScriptedTurn): void
  /** Append multiple scripted turns in order to the FIFO response queue. */
  enqueueTurns(turns: readonly MockLlmScriptedTurn[]): void
  /** Set or clear the fallback turn used after queued turns are consumed. */
  setDefaultTurn(turn: MockLlmScriptedTurn | null): void
  /** Clear captured requests and replace queued turns with `nextScriptedTurns`. */
  reset(nextScriptedTurns?: readonly MockLlmScriptedTurn[]): void
}

function buildDefaultMockModelInfo(providerId: string): LlmModelInfo {
  return Object.freeze({
    id: `${providerId}/${DEFAULT_MOCK_MODEL_NAME}`,
    providerId,
    displayName: DEFAULT_MOCK_MODEL_DISPLAY_NAME,
    capabilities: Object.freeze({
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      supportsVision: true,
      supportsTools: true,
      supportsThinking: true,
      supportsPromptCache: true,
    }),
  })
}

function createAbortLlmError(signal: AbortSignal): ElysiaError {
  if (ElysiaError.is(signal.reason)) return signal.reason
  const reasonMessage =
    signal.reason instanceof Error
      ? signal.reason.message
      : typeof signal.reason === 'string' && signal.reason.length > 0
        ? signal.reason
        : 'Mock LLM stream aborted'
  return new ElysiaError({
    code: LlmErrorCode.ABORTED,
    domain: ErrorDomain.AGENT,
    message: reasonMessage,
    httpStatus: HTTP_STATUS_ABORTED,
    retryable: false,
  })
}

function throwIfAbortedForLlm(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortLlmError(signal)
  }
}

async function waitForGateWithAbort(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  throwIfAbortedForLlm(signal)
  let removeAbortListener: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(createAbortLlmError(signal))
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    removeAbortListener = () => signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
  })
  try {
    await Promise.race([gate, abortPromise])
  } finally {
    removeAbortListener?.()
  }
}

async function delayForLlm(delayMs: number | undefined, signal: AbortSignal): Promise<void> {
  if (delayMs === undefined || delayMs <= 0) return
  try {
    await waitAbortableDelay(delayMs, signal)
  } catch {
    throw createAbortLlmError(signal)
  }
}

function snapshotRequest(req: LlmStreamRequest, callIndex: number): CapturedLlmRequest {
  return Object.freeze({
    callIndex,
    timestamp: Date.now(),
    modelId: req.modelId,
    system: Object.freeze([...req.system]),
    messages: structuredClone(req.messages),
    tools: req.tools !== undefined ? structuredClone(req.tools) : undefined,
    maxOutputTokens: req.maxOutputTokens,
    temperature: req.temperature,
    reasoningEffort: req.reasoningEffort,
    fallbackModels:
      req.fallbackModels !== undefined ? Object.freeze([...req.fallbackModels]) : undefined,
    metadata: req.metadata !== undefined ? Object.freeze({ ...req.metadata }) : undefined,
  })
}

function toDeltaList(value: string | readonly string[] | undefined): readonly string[] {
  if (value === undefined) return []
  return typeof value === 'string' ? [value] : value
}

function resolveTurnUsage(usage: Partial<TokenUsageBuckets> | undefined): TokenUsageBuckets {
  return Object.freeze({
    ...EMPTY_TOKEN_USAGE_BUCKETS,
    uncachedInput: DEFAULT_UNCACHED_INPUT_TOKENS,
    output: DEFAULT_OUTPUT_TOKENS,
    ...usage,
  })
}

function appendTextOrThinkingChunks(
  chunks: LlmStreamChunk[],
  blockIndex: number,
  blockType: 'text' | 'thinking',
  deltas: readonly string[],
): number {
  if (deltas.length === 0) return blockIndex
  chunks.push({ type: 'block_start', index: blockIndex, blockType })
  for (const delta of deltas) {
    if (blockType === 'thinking') {
      chunks.push({ type: 'thinking_delta', index: blockIndex, thinking: delta })
    } else {
      chunks.push({ type: 'text_delta', index: blockIndex, text: delta })
    }
  }
  chunks.push({ type: 'block_stop', index: blockIndex })
  return blockIndex + 1
}

function appendToolCallChunks(
  chunks: LlmStreamChunk[],
  startBlockIndex: number,
  toolCalls: readonly MockLlmToolCallSpec[],
  callIndex: number,
): number {
  let blockIndex = startBlockIndex
  for (const [toolIdx, spec] of toolCalls.entries()) {
    const toolUseId =
      spec.id ?? `${MOCK_TOOL_CALL_ID_PREFIX}${String(callIndex)}-${String(toolIdx + 1)}`
    chunks.push({
      type: 'block_start',
      index: blockIndex,
      blockType: 'tool_use',
      toolUseId,
      toolName: spec.name,
    })
    const jsonDeltas = spec.inputJsonChunks ?? [JSON.stringify(spec.input)]
    for (const partialJson of jsonDeltas) {
      chunks.push({ type: 'tool_input_delta', index: blockIndex, partialJson })
    }
    chunks.push({ type: 'block_stop', index: blockIndex })
    blockIndex += 1
  }
  return blockIndex
}

function materializeScriptedChunks(
  turn: MockLlmScriptedTurn,
  req: LlmStreamRequest,
  callIndex: number,
): readonly LlmStreamChunk[] {
  if (turn.customChunks !== undefined) return turn.customChunks

  const chunks: LlmStreamChunk[] = [
    {
      type: 'message_start',
      model: req.modelId,
      requestId: turn.requestId ?? `${MOCK_REQUEST_ID_PREFIX}${String(callIndex + 1)}`,
    },
  ]

  let nextBlockIndex = 0
  nextBlockIndex = appendTextOrThinkingChunks(
    chunks,
    nextBlockIndex,
    'thinking',
    toDeltaList(turn.thinking),
  )
  nextBlockIndex = appendTextOrThinkingChunks(
    chunks,
    nextBlockIndex,
    'text',
    toDeltaList(turn.text),
  )
  if (turn.toolCalls !== undefined && turn.toolCalls.length > 0) {
    appendToolCallChunks(chunks, nextBlockIndex, turn.toolCalls, callIndex)
  }

  const hasToolCalls = (turn.toolCalls?.length ?? 0) > 0
  const finishReason =
    turn.finishReason ?? (hasToolCalls ? FinishReason.TOOL_USE : FinishReason.STOP)
  chunks.push({ type: 'usage', usage: resolveTurnUsage(turn.usage) })
  chunks.push({ type: 'message_stop', finishReason })
  return chunks
}

function resolveInjectedError(
  errorSpec: NonNullable<MockLlmScriptedTurn['error']>,
  req: LlmStreamRequest,
  callIndex: number,
): Error {
  return typeof errorSpec === 'function' ? errorSpec(req, callIndex) : errorSpec
}

async function* streamScriptedTurn(
  turn: MockLlmScriptedTurn,
  req: LlmStreamRequest,
  callIndex: number,
): AsyncIterable<LlmStreamChunk> {
  throwIfAbortedForLlm(req.signal)
  if (turn.gate !== undefined) {
    await waitForGateWithAbort(turn.gate, req.signal)
  }
  await delayForLlm(turn.startDelayMs, req.signal)

  if (
    turn.error !== undefined &&
    (turn.failAfterChunks === undefined || turn.failAfterChunks <= 0)
  ) {
    throw resolveInjectedError(turn.error, req, callIndex)
  }

  const chunks = materializeScriptedChunks(turn, req, callIndex)
  let emittedCount = 0
  for (const chunk of chunks) {
    throwIfAbortedForLlm(req.signal)
    await delayForLlm(turn.chunkDelayMs, req.signal)
    throwIfAbortedForLlm(req.signal)
    yield chunk
    emittedCount += 1
    if (
      turn.error !== undefined &&
      turn.failAfterChunks !== undefined &&
      emittedCount >= turn.failAfterChunks
    ) {
      throw resolveInjectedError(turn.error, req, callIndex)
    }
  }
}

function resolveMockModels(
  providerId: string,
  customModels: readonly LlmModelInfo[] | undefined,
): readonly LlmModelInfo[] {
  return customModels !== undefined && customModels.length > 0
    ? Object.freeze([...customModels])
    : Object.freeze([buildDefaultMockModelInfo(providerId)])
}

/**
 * Create a controllable deterministic {@link MockLlmProvider} ready to register on `ctx.llm`.
 *
 * Each `stream()` invocation records an immutable {@link CapturedLlmRequest} snapshot and
 * consumes the next scripted turn from the FIFO queue (or `defaultTurn` if configured).
 *
 * @param options - Provider metadata, initial scripted turns, and optional default fallback turn.
 * @returns Frozen {@link MockLlmProvider} implementing {@link LlmProvider}.
 */
export function createMockLlmProvider(options?: CreateMockLlmProviderOptions): MockLlmProvider {
  const id = options?.id ?? DEFAULT_MOCK_PROVIDER_ID
  const displayName = options?.displayName ?? DEFAULT_MOCK_DISPLAY_NAME
  const models = resolveMockModels(id, options?.models)
  const defaultModelId = (models[0] as LlmModelInfo).id
  const turnQueue: MockLlmScriptedTurn[] = [...(options?.scriptedTurns ?? [])]
  let fallbackTurn: MockLlmScriptedTurn | null = options?.defaultTurn ?? null
  const captured: CapturedLlmRequest[] = []

  return Object.freeze({
    id,
    displayName,
    defaultModelId,
    get capturedRequests(): readonly CapturedLlmRequest[] {
      return captured
    },
    listModels: () => models,
    enqueueTurn: (turn: MockLlmScriptedTurn): void => {
      turnQueue.push(turn)
    },
    enqueueTurns: (turns: readonly MockLlmScriptedTurn[]): void => {
      turnQueue.push(...turns)
    },
    setDefaultTurn: (turn: MockLlmScriptedTurn | null): void => {
      fallbackTurn = turn
    },
    reset: (nextScriptedTurns?: readonly MockLlmScriptedTurn[]): void => {
      captured.length = 0
      turnQueue.length = 0
      if (nextScriptedTurns !== undefined) turnQueue.push(...nextScriptedTurns)
    },
    stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
      const callIndex = captured.length
      captured.push(snapshotRequest(req, callIndex))
      const turn = turnQueue.shift() ?? fallbackTurn
      if (turn === null) {
        throw new Error(
          `MockLlmProvider "${id}" has no scripted turn remaining for call #${String(callIndex + 1)} (model=${req.modelId})`,
        )
      }
      return streamScriptedTurn(turn, req, callIndex)
    },
  })
}
