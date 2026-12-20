import {
  type ConfigService,
  type Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import { addTokenUsageBuckets } from './token-meter.ts'
import {
  type ContentBlock,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  FinishReason,
  LLM_STREAM_EVENT,
  type LlmCompleteResult,
  LlmErrorCode,
  type LlmModelInfo,
  type LlmProvider,
  type LlmServiceApi,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type TokenUsageBuckets,
} from './types.ts'

const LLM_SERVICE_KEY = 'llm' as const
const CONFIG_SERVICE_KEY = 'config' as const
const LLM_LOGGER_SCOPE = 'llm'
const LLM_SERVICE_EFFECT_LABEL = 'llm:provider-registry'
const MODEL_ID_SEPARATOR = '/'
const ABORT_EVENT_NAME = 'abort' as const
const RETRY_AFTER_HEADER_KEY = 'retry-after'

const DEFAULT_MAX_TRANSIENT_RETRIES = 2
const DEFAULT_RETRY_BASE_DELAY_MS = 500
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000
const DEFAULT_RETRY_JITTER_RATIO = 0.2
const MS_PER_SECOND = 1_000
const BACKOFF_EXPONENT_BASE = 2

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_RATE_LIMITED = 429
const HTTP_STATUS_ABORTED = 499
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS_RATE_LIMITED,
  HTTP_STATUS_INTERNAL_ERROR,
  HTTP_STATUS_BAD_GATEWAY,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  HTTP_STATUS_GATEWAY_TIMEOUT,
])

const NUMERIC_RETRY_AFTER_PATTERN = /^\d+(?:\.\d+)?$/

/**
 * Parsed `<providerId>/<modelName>` components extracted by {@link parseCanonicalModelId}.
 */
export interface ParsedModelId {
  readonly providerId: string
  readonly modelName: string
}

/**
 * Tunable retry backoff parameters accepted by {@link computeRetryDelayMs}.
 */
export interface RetryBackoffOptions {
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  readonly jitterRatio?: number
  readonly random?: () => number
}

/**
 * Optional configuration customizing {@link LlmService} retry, fallback, and clock behavior.
 */
export interface LlmServiceOptions {
  /** Maximum transient retry attempts per model candidate (defaults to `2`). */
  readonly defaultMaxRetries?: number
  /** Initial exponential backoff delay in milliseconds when `Retry-After` is absent (defaults to `500`). */
  readonly retryBaseDelayMs?: number
  /** Upper ceiling on any retry backoff delay in milliseconds (defaults to `30_000`). */
  readonly maxRetryDelayMs?: number
  /** Random jitter ratio applied to exponential backoff in `[0, 1]` (defaults to `0.2`). */
  readonly retryJitterRatio?: number
  /** Per-model ordered fallback chains keyed by canonical `<providerId>/<modelName>`. */
  readonly fallbackModelsByModel?: Readonly<Record<string, readonly string[]>>
  /** Global fallback models tried after per-request and per-model fallbacks. */
  readonly defaultFallbackModels?: readonly string[]
  /** Injectable abort-aware sleep helper for deterministic unit tests. */
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>
  /** Injectable wall-clock provider for HTTP-date `Retry-After` parsing. */
  readonly now?: () => number
  /** Injectable RNG returning `[0, 1)` for deterministic jitter tests. */
  readonly random?: () => number
}

interface RegisteredProviderEntry {
  readonly provider: LlmProvider
  readonly abortController: AbortController
}

interface ActiveBlockAccumulator {
  readonly blockType: 'text' | 'thinking' | 'tool_use'
  readonly toolUseId?: string
  readonly toolName?: string
  readonly redactedData?: string
  readonly continuationToken?: string
  readonly parts: string[]
  readonly signatureParts: string[]
}

/**
 * Split and validate a canonical `<providerId>/<modelName>` model identifier.
 *
 * @param modelId - Canonical model identifier string.
 * @returns Parsed `providerId` and `modelName`.
 * @throws {ElysiaError} With code `AGENT_LLM_INVALID_MODEL_ID` (400) if malformed.
 */
export function parseCanonicalModelId(modelId: string): ParsedModelId {
  const separatorIndex = modelId.indexOf(MODEL_ID_SEPARATOR)
  const providerId = separatorIndex > 0 ? modelId.slice(0, separatorIndex).trim() : ''
  const modelName = separatorIndex > 0 ? modelId.slice(separatorIndex + 1).trim() : ''
  if (providerId.length === 0 || modelName.length === 0) {
    throw new ElysiaError({
      code: LlmErrorCode.INVALID_MODEL_ID,
      domain: ErrorDomain.AGENT,
      message: `Model identifier "${modelId}" must use canonical "<providerId>/<modelName>" format`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { modelId },
    })
  }
  return { providerId, modelName }
}

/**
 * Parse a `Retry-After` value (numeric seconds, numeric string, or RFC 9110 HTTP-date)
 * into a non-negative delay in milliseconds.
 *
 * @param rawValue - Candidate header value or numeric seconds/string value.
 * @param nowMs - Current UTC timestamp in milliseconds for HTTP-date calculations.
 * @returns Delay in milliseconds, or `null` when unparseable.
 */
export function parseRetryAfterMs(rawValue: unknown, nowMs: number = Date.now()): number | null {
  if (typeof rawValue === 'number') {
    return Number.isFinite(rawValue) && rawValue >= 0 ? Math.ceil(rawValue * MS_PER_SECOND) : null
  }
  if (typeof rawValue !== 'string') return null
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) return null

  if (NUMERIC_RETRY_AFTER_PATTERN.test(trimmed)) {
    return Math.ceil(Number(trimmed) * MS_PER_SECOND)
  }
  const targetTimestamp = Date.parse(trimmed)
  if (Number.isNaN(targetTimestamp)) return null
  return Math.max(0, targetTimestamp - nowMs)
}

/**
 * Compute retry delay in milliseconds, honoring `Retry-After` when supplied and falling back
 * to bounded exponential backoff with jitter.
 *
 * @param attempt - 1-based retry attempt number.
 * @param retryAfterMs - Parsed `Retry-After` delay in milliseconds, or `null`.
 * @param options - Optional base delay, max ceiling, jitter ratio, and RNG overrides.
 * @returns Non-negative integer delay in milliseconds.
 */
export function computeRetryDelayMs(
  attempt: number,
  retryAfterMs: number | null,
  options?: RetryBackoffOptions,
): number {
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS
  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, Math.max(0, Math.ceil(retryAfterMs)))
  }

  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const jitterRatio = options?.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO
  const randomValue = (options?.random ?? Math.random)()
  const exponentialDelay = Math.min(
    maxDelayMs,
    baseDelayMs * BACKOFF_EXPONENT_BASE ** Math.max(0, attempt - 1),
  )
  const jitterOffset = Math.round(exponentialDelay * jitterRatio * randomValue)
  return Math.min(maxDelayMs, exponentialDelay + jitterOffset)
}

function readHeaderValueCaseInsensitive(headers: unknown, targetKey: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(targetKey) ?? undefined
  }
  if (!isPlainRecord(headers)) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetKey && typeof value === 'string') {
      return value
    }
  }
  return undefined
}

function extractRetryAfterMs(error: unknown, nowMs: number): number | null {
  if (ElysiaError.is(error) && error.details) {
    const explicitMs = error.details.retryAfterMs
    if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs >= 0) {
      return Math.ceil(explicitMs)
    }
    const detailRetryAfter = parseRetryAfterMs(error.details.retryAfter, nowMs)
    if (detailRetryAfter !== null) return detailRetryAfter
  }

  if (error === null || typeof error !== 'object') return null
  const record = error as Readonly<Record<string, unknown>>
  if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs)) {
    return Math.max(0, Math.ceil(record.retryAfterMs))
  }
  const directHeader = parseRetryAfterMs(record.retryAfter, nowMs)
  if (directHeader !== null) return directHeader
  return parseRetryAfterMs(
    readHeaderValueCaseInsensitive(record.headers, RETRY_AFTER_HEADER_KEY),
    nowMs,
  )
}

function isAbortLikeError(error: unknown): boolean {
  if (ElysiaError.is(error) && error.code === LlmErrorCode.ABORTED) return true
  return error instanceof Error && error.name === 'AbortError'
}

function isContextOverflowError(error: unknown): boolean {
  return ElysiaError.is(error) && error.code === LlmErrorCode.CONTEXT_OVERFLOW
}

/**
 * Determine whether an upstream LLM error is transient and eligible for retry backoff.
 *
 * Never retries abort signals or context overflow errors (which route to Reactive Compact).
 *
 * @param error - Thrown error value from a provider call.
 * @returns `true` when retrying the same candidate after backoff is safe.
 */
export function isRetryableLlmError(error: unknown): boolean {
  if (isAbortLikeError(error) || isContextOverflowError(error)) {
    return false
  }
  if (ElysiaError.is(error)) {
    return (
      error.retryable ||
      error.code === LlmErrorCode.RATE_LIMITED ||
      RETRYABLE_HTTP_STATUSES.has(error.httpStatus)
    )
  }
  if (error !== null && typeof error === 'object') {
    const status = (error as Readonly<Record<string, unknown>>).status
    if (typeof status === 'number' && RETRYABLE_HTTP_STATUSES.has(status)) {
      return true
    }
  }
  return false
}

function defaultAbortableSleep(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  if (delayMs <= 0) return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timerId)
      reject(signal.reason)
    }
    const timerId = setTimeout(() => {
      signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
      resolve()
    }, delayMs)
    timerId.unref?.()
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
  })
}

function collectSecretValuesFromConfig(
  configService: ConfigService | undefined,
): readonly string[] {
  if (!configService) return []
  const secretValues: string[] = []
  for (const secretKey of configService.listSecretKeys()) {
    const value = configService.getSecret(secretKey)
    if (value !== undefined && value.length > 0) {
      secretValues.push(value)
    }
  }
  return secretValues
}

function createRedactedLlmError(
  error: unknown,
  redactor: SecretRedactor,
  modelId: string,
): ElysiaError {
  if (ElysiaError.is(error)) {
    const redactedMessage = redactor.redactString(error.message)
    const redactedDetails = error.details
      ? (redactor.redactValue(error.details) as Readonly<Record<string, unknown>>)
      : undefined
    return new ElysiaError({
      code: error.code,
      domain: error.domain,
      message: redactedMessage,
      httpStatus: error.httpStatus,
      retryable: error.retryable,
      details: redactedDetails,
    })
  }

  const rawMessage = error instanceof Error ? error.message : String(error)
  return new ElysiaError({
    code: LlmErrorCode.UPSTREAM_ERROR,
    domain: ErrorDomain.AGENT,
    message: redactor.redactString(rawMessage),
    httpStatus: HTTP_STATUS_BAD_GATEWAY,
    retryable: isRetryableLlmError(error),
    details: { modelId },
  })
}

function sanitizeNonRetryableError(
  error: unknown,
  redactor: SecretRedactor,
  modelId: string,
): unknown {
  if (ElysiaError.is(error)) {
    return createRedactedLlmError(error, redactor, modelId)
  }
  if (error instanceof Error) {
    const redactedMessage = redactor.redactString(error.message)
    if (redactedMessage === error.message) return error
    const safeError = new Error(redactedMessage)
    safeError.name = error.name
    return safeError
  }
  return redactor.redactString(String(error))
}

const EMPTY_CHUNK_STREAM: AsyncIterable<LlmStreamChunk> = {
  [Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
    return {
      async next(): Promise<IteratorResult<LlmStreamChunk>> {
        return { done: true, value: undefined }
      },
    }
  },
}

async function* iteratePrimedStream(
  firstChunk: LlmStreamChunk,
  iterator: AsyncIterator<LlmStreamChunk>,
  signal: AbortSignal,
  onAbort: () => void,
  closeIterator: () => Promise<void>,
): AsyncGenerator<LlmStreamChunk> {
  signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
  try {
    yield firstChunk
    while (true) {
      signal.throwIfAborted()
      const nextResult = await iterator.next()
      if (nextResult.done) return
      yield nextResult.value
    }
  } finally {
    await closeIterator()
  }
}

function createPrimedStreamIterable(
  firstChunk: LlmStreamChunk,
  iterator: AsyncIterator<LlmStreamChunk>,
  signal: AbortSignal,
  closeIterator: () => Promise<void>,
): AsyncIterable<LlmStreamChunk> {
  const onAbort = (): void => {
    void closeIterator().catch(() => {})
  }
  signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })

  return {
    [Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
      return iteratePrimedStream(firstChunk, iterator, signal, onAbort, closeIterator)
    },
  }
}

async function closeAllPrimedIterators(closers: Set<() => Promise<void>>): Promise<void> {
  const pendingClosers = [...closers]
  closers.clear()
  await Promise.allSettled(pendingClosers.map((closeFn) => closeFn()))
}

function parseToolInputJson(rawJson: string, toolName: string): Readonly<Record<string, unknown>> {
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) return Object.freeze({})

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    throw new ElysiaError({
      code: LlmErrorCode.INVALID_TOOL_JSON,
      domain: ErrorDomain.AGENT,
      message: `Tool "${toolName}" produced invalid JSON input payload`,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: false,
      cause: error,
    })
  }
  if (!isPlainRecord(parsed)) {
    throw new ElysiaError({
      code: LlmErrorCode.INVALID_TOOL_JSON,
      domain: ErrorDomain.AGENT,
      message: `Tool "${toolName}" JSON input payload must be a plain object`,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: false,
    })
  }
  return parsed
}

function finalizeThinkingBlock(accumulator: ActiveBlockAccumulator): ContentBlock {
  const thinking = accumulator.parts.join('')
  const signature = accumulator.signatureParts.join('')
  return {
    type: ContentBlockType.THINKING,
    thinking,
    ...(signature.length > 0 ? { signature } : {}),
    ...(accumulator.redactedData !== undefined && accumulator.redactedData.length > 0
      ? { redactedData: accumulator.redactedData }
      : {}),
  }
}

function finalizeAccumulatedBlock(accumulator: ActiveBlockAccumulator): ContentBlock {
  const joined = accumulator.parts.join('')
  if (accumulator.blockType === 'text') {
    return { type: ContentBlockType.TEXT, text: joined }
  }
  if (accumulator.blockType === 'thinking') {
    return finalizeThinkingBlock(accumulator)
  }
  const toolName = accumulator.toolName ?? ''
  const hasContinuationToken =
    accumulator.continuationToken !== undefined && accumulator.continuationToken.length > 0
  return {
    type: ContentBlockType.TOOL_USE,
    id: accumulator.toolUseId ?? '',
    name: toolName,
    input: parseToolInputJson(joined, toolName),
    ...(hasContinuationToken ? { continuationToken: accumulator.continuationToken } : {}),
  }
}

function applyStreamChunkToAccumulators(
  chunk: LlmStreamChunk,
  blocks: Map<number, ActiveBlockAccumulator>,
): void {
  if (chunk.type === 'block_start') {
    blocks.set(chunk.index, {
      blockType: chunk.blockType,
      toolUseId: chunk.toolUseId,
      toolName: chunk.toolName,
      redactedData: chunk.redactedData,
      continuationToken: chunk.continuationToken,
      parts: [],
      signatureParts: [],
    })
    return
  }
  if (chunk.type === 'text_delta') {
    blocks.get(chunk.index)?.parts.push(chunk.text)
    return
  }
  if (chunk.type === 'thinking_delta') {
    blocks.get(chunk.index)?.parts.push(chunk.thinking)
    return
  }
  if (chunk.type === 'thinking_signature_delta') {
    blocks.get(chunk.index)?.signatureParts.push(chunk.signature)
    return
  }
  if (chunk.type === 'tool_input_delta') {
    blocks.get(chunk.index)?.parts.push(chunk.partialJson)
  }
}

/**
 * Provider-neutral L3 LLM gateway service (`ctx.llm`) managing provider registration,
 * `llm/stream` waterfall dispatch, `Retry-After` backoff, model fallbacks, and zero-secret logging.
 */
export class LlmService extends Service implements LlmServiceApi {
  /** Authoritative Cordis service key registered on `ctx.llm`. */
  static readonly provide = LLM_SERVICE_KEY
  /** Required configuration service dependency for secret-safe redaction and settings. */
  static readonly inject = [CONFIG_SERVICE_KEY] as const

  private readonly serviceCtx: Context
  private readonly options: LlmServiceOptions
  private readonly providers = new Map<string, RegisteredProviderEntry>()

  /**
   * Construct an {@link LlmService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context.
   * @param options - Optional retry, fallback, and clock/sleep overrides.
   */
  constructor(ctx: Context, options?: LlmServiceOptions) {
    super(ctx, LlmService.provide)
    this.serviceCtx = ctx
    this.options = options ?? {}
  }

  /**
   * Bind lifecycle cleanup so unloading `LlmService` aborts active streams and clears providers.
   */
  async [Service.init](): Promise<void> {
    this.serviceCtx.effect(() => {
      return () => {
        for (const [providerId, entry] of this.providers.entries()) {
          this.providers.delete(providerId)
          entry.abortController.abort(
            new ElysiaError({
              code: LlmErrorCode.ABORTED,
              domain: ErrorDomain.AGENT,
              message: `LLM provider "${providerId}" unloaded with LlmService`,
              httpStatus: HTTP_STATUS_ABORTED,
              retryable: false,
            }),
          )
        }
      }
    }, LLM_SERVICE_EFFECT_LABEL)
  }

  /**
   * Register an {@link LlmProvider} on `ctx.llm`.
   *
   * Automatically unregisters the provider and aborts its in-flight streams when either the
   * returned {@link Disposable} is invoked or the registering plugin fiber unloads.
   *
   * @param provider - Vendor adapter implementing `listModels()` and `stream()`.
   * @returns Synchronous idempotent {@link Disposable} to unregister the provider.
   * @throws {ElysiaError} With code `AGENT_LLM_DUPLICATE_PROVIDER` (409) on duplicate `provider.id`.
   */
  registerProvider(provider: LlmProvider): Disposable {
    const providerId = provider.id.trim()
    if (providerId.length === 0 || this.providers.has(providerId)) {
      throw new ElysiaError({
        code: LlmErrorCode.DUPLICATE_PROVIDER,
        domain: ErrorDomain.AGENT,
        message:
          providerId.length === 0
            ? 'LlmProvider.id must be a non-empty string'
            : `LLM provider "${providerId}" is already registered`,
        httpStatus: providerId.length === 0 ? HTTP_STATUS_BAD_REQUEST : HTTP_STATUS_CONFLICT,
        retryable: false,
        details: { providerId },
      })
    }

    const entry: RegisteredProviderEntry = {
      provider,
      abortController: new AbortController(),
    }

    const removeEntry = (): void => {
      if (this.providers.get(providerId) !== entry) return
      this.providers.delete(providerId)
      entry.abortController.abort(
        new ElysiaError({
          code: LlmErrorCode.ABORTED,
          domain: ErrorDomain.AGENT,
          message: `LLM provider "${providerId}" was unregistered`,
          httpStatus: HTTP_STATUS_ABORTED,
          retryable: false,
        }),
      )
    }

    // Mutate registry only inside ctx.effect so inactive/unloading fibers never leak ghost entries.
    const disposeEffect = this.ctx.effect(() => {
      this.providers.set(providerId, entry)
      return removeEntry
    }, `llm:provider(${providerId})`)

    return () => {
      disposeEffect()
      removeEntry()
    }
  }

  /**
   * Return all models advertised across currently registered providers.
   */
  listModels(): readonly LlmModelInfo[] {
    const models: LlmModelInfo[] = []
    for (const entry of this.providers.values()) {
      for (const model of entry.provider.listModels()) {
        models.push(model)
      }
    }
    return models
  }

  /**
   * Look up capability metadata for a canonical `<providerId>/<modelName>` identifier.
   *
   * @param modelId - Canonical model identifier.
   * @returns Matching {@link LlmModelInfo}, or `undefined` if unknown or offline.
   */
  getModelInfo(modelId: string): LlmModelInfo | undefined {
    const separatorIndex = modelId.indexOf(MODEL_ID_SEPARATOR)
    if (separatorIndex <= 0) return undefined
    const providerId = modelId.slice(0, separatorIndex)
    const entry = this.providers.get(providerId)
    if (!entry) return undefined
    return entry.provider.listModels().find((model) => model.id === modelId)
  }

  /**
   * Execute a streaming LLM request through the `llm/stream` waterfall, `Retry-After` backoff,
   * and ordered model fallback chain.
   *
   * Enforces `req.signal.throwIfAborted()` at both waterfall entry and exit so middleware
   * cannot swallow cancellation.
   *
   * @param req - Provider-neutral streaming request.
   * @returns Async iterable yielding standardized {@link LlmStreamChunk} frames.
   */
  async stream(req: LlmStreamRequest): Promise<AsyncIterable<LlmStreamChunk>> {
    if (req.signal.aborted) {
      throw sanitizeNonRetryableError(req.signal.reason, this.buildRedactor(), req.modelId)
    }
    const primedClosers = new Set<() => Promise<void>>()
    try {
      const streamIterable = (await this.serviceCtx.events.waterfall(
        LLM_STREAM_EVENT,
        req,
        async () => this.dispatchWithFallback(req, primedClosers),
      )) as AsyncIterable<LlmStreamChunk>
      if (req.signal.aborted) {
        await closeAllPrimedIterators(primedClosers)
        throw sanitizeNonRetryableError(req.signal.reason, this.buildRedactor(), req.modelId)
      }
      return this.guardOutputStream(streamIterable, req)
    } catch (error: unknown) {
      await closeAllPrimedIterators(primedClosers)
      throw sanitizeNonRetryableError(error, this.buildRedactor(), req.modelId)
    }
  }

  /**
   * Consume {@link stream} into a single aggregated {@link LlmCompleteResult}.
   *
   * @param req - Provider-neutral streaming request.
   * @returns Aggregated content blocks, finish reason, and mutually exclusive token usage.
   */
  async complete(req: LlmStreamRequest): Promise<LlmCompleteResult> {
    const streamIterable = await this.stream(req)
    const blocks = new Map<number, ActiveBlockAccumulator>()
    let finishReason: FinishReason = FinishReason.STOP
    let totalUsage: TokenUsageBuckets = EMPTY_TOKEN_USAGE_BUCKETS

    for await (const chunk of streamIterable) {
      applyStreamChunkToAccumulators(chunk, blocks)
      if (chunk.type === 'usage') {
        totalUsage = addTokenUsageBuckets(totalUsage, chunk.usage)
      } else if (chunk.type === 'message_stop') {
        finishReason = chunk.finishReason
      }
    }

    const orderedBlocks = [...blocks.entries()]
      .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
      .map(([, accumulator]) => finalizeAccumulatedBlock(accumulator))

    return Object.freeze({
      content: orderedBlocks,
      finishReason,
      usage: totalUsage,
    })
  }

  private buildRedactor(): SecretRedactor {
    const configService = this.serviceCtx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
    return createSecretRedactor(collectSecretValuesFromConfig(configService))
  }

  private buildCandidateModels(req: LlmStreamRequest): readonly string[] {
    const seen = new Set<string>()
    const candidates: string[] = []
    const configuredForModel = this.options.fallbackModelsByModel?.[req.modelId] ?? []
    const rawList = [
      req.modelId,
      ...(req.fallbackModels ?? []),
      ...configuredForModel,
      ...(this.options.defaultFallbackModels ?? []),
    ]
    for (const modelId of rawList) {
      if (seen.has(modelId)) continue
      seen.add(modelId)
      candidates.push(modelId)
    }
    return candidates
  }

  private async dispatchWithFallback(
    req: LlmStreamRequest,
    primedClosers: Set<() => Promise<void>>,
  ): Promise<AsyncIterable<LlmStreamChunk>> {
    const candidates = this.buildCandidateModels(req)
    const redactor = this.buildRedactor()
    const logger = this.serviceCtx.logger(LLM_LOGGER_SCOPE)

    let index = 0
    while (true) {
      const candidateModelId = candidates[index] as string
      req.signal.throwIfAborted()
      const candidateReq: LlmStreamRequest =
        candidateModelId === req.modelId ? req : { ...req, modelId: candidateModelId }
      try {
        return await this.dispatchSingleModelWithRetry(candidateReq, redactor, primedClosers)
      } catch (error: unknown) {
        if (req.signal.aborted || isAbortLikeError(error) || isContextOverflowError(error)) {
          throw sanitizeNonRetryableError(error, redactor, candidateModelId)
        }
        const safeError = createRedactedLlmError(error, redactor, candidateModelId)
        const nextModelId = candidates[index + 1]
        if (nextModelId === undefined) throw safeError
        logger.warn(
          {
            modelId: candidateModelId,
            nextModelId,
            errorCode: safeError.code,
            errorMessage: safeError.message,
            sessionId: req.metadata?.sessionId,
            turnId: req.metadata?.turnId,
          },
          'LLM candidate failed; falling back to next configured model',
        )
        index += 1
      }
    }
  }

  private resolveProviderEntry(modelId: string): RegisteredProviderEntry {
    const { providerId } = parseCanonicalModelId(modelId)
    const entry = this.providers.get(providerId)
    if (!entry) {
      throw new ElysiaError({
        code: LlmErrorCode.UPSTREAM_ERROR,
        domain: ErrorDomain.AGENT,
        message: `LLM provider "${providerId}" is not registered or is offline`,
        httpStatus: HTTP_STATUS_BAD_GATEWAY,
        retryable: true,
        details: { providerId, modelId, reason: 'provider_offline' },
      })
    }
    return entry
  }

  private async waitBeforeRetry(
    req: LlmStreamRequest,
    attemptNumber: number,
    error: unknown,
    redactor: SecretRedactor,
    signal: AbortSignal,
  ): Promise<void> {
    const nowFn = this.options.now ?? Date.now
    const sleepFn = this.options.sleep ?? defaultAbortableSleep
    const retryAfterMs = extractRetryAfterMs(error, nowFn())
    const delayMs = computeRetryDelayMs(attemptNumber, retryAfterMs, {
      baseDelayMs: this.options.retryBaseDelayMs,
      maxDelayMs: this.options.maxRetryDelayMs,
      jitterRatio: this.options.retryJitterRatio,
      random: this.options.random,
    })
    this.serviceCtx.logger(LLM_LOGGER_SCOPE).warn(
      {
        modelId: req.modelId,
        attempt: attemptNumber,
        delayMs,
        errorMessage: redactor.redactString(error instanceof Error ? error.message : String(error)),
        sessionId: req.metadata?.sessionId,
        turnId: req.metadata?.turnId,
      },
      'retrying transient LLM stream failure after backoff',
    )
    await sleepFn(delayMs, signal)
  }

  private async dispatchSingleModelWithRetry(
    req: LlmStreamRequest,
    redactor: SecretRedactor,
    primedClosers: Set<() => Promise<void>>,
  ): Promise<AsyncIterable<LlmStreamChunk>> {
    const maxRetries = Math.max(0, this.options.defaultMaxRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES)

    let attempt = 0
    while (true) {
      req.signal.throwIfAborted()
      const entry = this.resolveProviderEntry(req.modelId)
      const combinedSignal = AbortSignal.any([req.signal, entry.abortController.signal])
      try {
        return await this.primeProviderStream(
          entry.provider,
          { ...req, signal: combinedSignal },
          primedClosers,
        )
      } catch (error: unknown) {
        if (combinedSignal.aborted || isAbortLikeError(error) || isContextOverflowError(error)) {
          throw sanitizeNonRetryableError(error, redactor, req.modelId)
        }
        const canRetry = attempt < maxRetries && isRetryableLlmError(error)
        if (!canRetry) {
          throw createRedactedLlmError(error, redactor, req.modelId)
        }
        attempt += 1
        await this.waitBeforeRetry(req, attempt, error, redactor, combinedSignal)
      }
    }
  }

  /**
   * Pull the initial chunk eagerly so connection/429/503 errors before stream emission are
   * caught by the retry and fallback loops while guaranteeing iterator cleanup on abort or exit.
   */
  private async primeProviderStream(
    provider: LlmProvider,
    req: LlmStreamRequest,
    primedClosers: Set<() => Promise<void>>,
  ): Promise<AsyncIterable<LlmStreamChunk>> {
    const iterator = provider.stream(req)[Symbol.asyncIterator]()
    let isClosed = false
    const closeIterator = async (): Promise<void> => {
      if (isClosed) return
      isClosed = true
      primedClosers.delete(closeIterator)
      await iterator.return?.()
    }

    let firstResult: IteratorResult<LlmStreamChunk>
    try {
      firstResult = await iterator.next()
    } catch (error: unknown) {
      await closeIterator()
      throw error
    }

    if (firstResult.done) {
      await closeIterator()
      return EMPTY_CHUNK_STREAM
    }

    primedClosers.add(closeIterator)
    return createPrimedStreamIterable(firstResult.value, iterator, req.signal, closeIterator)
  }

  private guardOutputStream(
    source: AsyncIterable<LlmStreamChunk>,
    req: LlmStreamRequest,
  ): AsyncIterable<LlmStreamChunk> {
    const buildRedactor = (): SecretRedactor => this.buildRedactor()
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
        try {
          for await (const chunk of source) {
            req.signal.throwIfAborted()
            yield chunk
          }
        } catch (error: unknown) {
          if (req.signal.aborted || isAbortLikeError(error) || isContextOverflowError(error)) {
            throw sanitizeNonRetryableError(error, buildRedactor(), req.modelId)
          }
          throw createRedactedLlmError(error, buildRedactor(), req.modelId)
        }
      },
    }
  }
}
