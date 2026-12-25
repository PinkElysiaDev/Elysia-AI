/**
 * Multi-protocol, multi-key `LlmProvider` backed by `@elysia-ai/maheshvara`,
 * `@elysia-ai/protocol-custom`, and `ProtocolTransport`.
 */

import {
  LlmErrorCode,
  type LlmModelInfo,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmStreamRequest,
  parseCanonicalModelId,
} from '@elysia-ai/agent'
import {
  type ConfigService,
  createSecretRedactor,
  ElysiaError,
  ErrorDomain,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import {
  type ContinuationCodec,
  DEFAULT_DENIED_IP_RANGES,
  Direction,
  decodeUpstreamHttpFailure,
  ErrorClass,
  type FetchLike,
  GatewayError,
  type JsonValue,
  type ProtocolOperationSpec,
  ProtocolTransport,
  parseRawJsonValue,
  readBoundedBody,
  readProtocolFrames,
  sanitizeTransportError,
} from '@elysia-ai/maheshvara'
import {
  mergeOperationTransportOverrides,
  normalizeUserOriginBaseUrl,
  type ProtocolRegistry,
  type WireOverrideSpec,
} from '@elysia-ai/protocol-custom'
import {
  type BridgeTargetContext,
  CoreEventToLlmChunkAdapter,
  createBridgeContinuationCodec,
  emitChunksFromCoreResponse,
  type PreparedWireRequest,
  prepareWireRequest,
  resolveGenerationOperation,
} from './bridge.ts'
import {
  buildModelPathParameters,
  createProtocolRegistry,
  KeyStrategy,
  type LlmSourceItemConfig,
  type LlmSourceProtocolConfig,
  mergeWireOverrideSpecs,
  type NormalizedModelSpec,
  normalizeModelSpec,
  ProtocolStrategy,
} from './config.ts'

const SECRET_REF_PATTERN = /^\$\{(secret|env):([^}]+)\}$/
const SECRET_SOURCE_PREFIX = 'secret'
const ABORT_ERROR_NAME = 'AbortError'
const ABORTED_STREAM_MESSAGE = 'LLM stream request was aborted'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_MULTIPLE_CHOICES = 300
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_RATE_LIMITED = 429
const HTTP_STATUS_ABORTED = 499
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024
const KEYLESS_CREDENTIAL = ''
const UTF8_DECODER = new TextDecoder()

const PRIVATE_NETWORK_CIDRS: ReadonlySet<string> = new Set([
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  'fc00::/7',
])

const FAILOVER_HTTP_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS_UNAUTHORIZED,
  HTTP_STATUS_FORBIDDEN,
  HTTP_STATUS_NOT_FOUND,
])

const FAILOVER_ERROR_CLASSES: ReadonlySet<ErrorClass> = new Set([
  ErrorClass.AUTHENTICATION,
  ErrorClass.PERMISSION,
  ErrorClass.RATE_LIMIT,
  ErrorClass.OVERLOADED,
  ErrorClass.MODEL_NOT_FOUND,
])

const CONTEXT_OVERFLOW_MESSAGE_PATTERN =
  /(context[_\s-]?length|context[_\s-]?window|maximum[_\s-]?context|token[_\s-]?limit|prompt[_\s-]?is[_\s-]?too[_\s-]?long|too[_\s-]?many[_\s-]?tokens|exceeds[_\s-]?the[_\s-]?model|request[_\s-]?too[_\s-]?large|input[_\s-]?is[_\s-]?too[_\s-]?long)/i

const CONTEXT_OVERFLOW_CODE_PATTERN = /(context_length_exceeded|prompt_too_long|context_overflow)/i

/** Optional runtime dependencies injected into {@link LlmSourceProvider}. */
export interface LlmSourceProviderOptions {
  /** Initial validated configuration snapshot for this model source. */
  readonly config: LlmSourceItemConfig
  /** Shared protocol registry built from gateway custom protocols. */
  readonly registry?: ProtocolRegistry
  /** Optional `ConfigService` queried live on every request for `${secret:...}` references. */
  readonly getConfigService?: () => ConfigService | undefined
  /** Optional environment map override for `${env:...}` references (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional custom `fetch` implementation for deterministic tests. */
  readonly fetch?: FetchLike
  /** Optional DNS lookup override for SSRF validation in tests. */
  readonly lookupAddresses?: (hostname: string) => Promise<readonly string[]>
  /** Optional explicit continuation master key. */
  readonly continuationMasterKey?: Uint8Array
  /** Optional RNG returning `[0, 1)` for deterministic random key scheduling tests. */
  readonly random?: () => number
}

interface CandidateAttempt {
  readonly protocol: LlmSourceProtocolConfig
  readonly baseUrl: string
  readonly credential: string
}

interface ProtocolCandidateGroup {
  readonly protocol: LlmSourceProtocolConfig
  readonly baseUrl: string
  readonly rawCredentials: readonly string[]
}

interface AsyncChunkQueue<TChunk> {
  readonly push: (chunks: readonly TChunk[]) => void
  readonly complete: () => void
  readonly fail: (error: unknown) => void
  readonly drain: () => AsyncIterable<TChunk>
}

function createAsyncChunkQueue<TChunk>(): AsyncChunkQueue<TChunk> {
  const bufferedChunks: TChunk[] = []
  let isStreamDone = false
  let streamError: unknown
  let notifyConsumer: (() => void) | null = null

  const wakeConsumer = (): void => {
    const resolve = notifyConsumer
    notifyConsumer = null
    resolve?.()
  }

  return {
    push(chunks: readonly TChunk[]): void {
      if (chunks.length === 0) return
      bufferedChunks.push(...chunks)
      wakeConsumer()
    },
    complete(): void {
      isStreamDone = true
      wakeConsumer()
    },
    fail(error: unknown): void {
      streamError = error
      isStreamDone = true
      wakeConsumer()
    },
    async *drain(): AsyncIterable<TChunk> {
      while (!isStreamDone || bufferedChunks.length > 0) {
        const nextChunk = bufferedChunks.shift()
        if (nextChunk !== undefined) {
          yield nextChunk
          continue
        }
        await new Promise<void>((resolve) => {
          notifyConsumer = resolve
        })
      }
      if (streamError !== undefined) {
        throw streamError
      }
    },
  }
}

function buildModelIndex(config: LlmSourceItemConfig): ReadonlyMap<string, NormalizedModelSpec> {
  const specsById = new Map<string, NormalizedModelSpec>()
  for (const entry of config.models) {
    const normalized = normalizeModelSpec(entry, config.defaultMaxOutputTokens)
    specsById.set(normalized.id, normalized)
  }
  return specsById
}

function resolveDeniedCidrs(canAllowPrivateNetwork: boolean): readonly string[] | undefined {
  if (!canAllowPrivateNetwork) return undefined
  return DEFAULT_DENIED_IP_RANGES.filter((cidr) => !PRIVATE_NETWORK_CIDRS.has(cidr))
}

function isContextOverflowGatewayError(error: GatewayError): boolean {
  if (error.status === HTTP_STATUS_PAYLOAD_TOO_LARGE) return true
  if (error.code !== undefined && CONTEXT_OVERFLOW_CODE_PATTERN.test(error.code)) return true
  return CONTEXT_OVERFLOW_MESSAGE_PATTERN.test(error.message)
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (ElysiaError.is(error) && error.code === LlmErrorCode.ABORTED) return true
  return error instanceof Error && error.name === ABORT_ERROR_NAME
}

function mapGatewayErrorToElysiaError(
  error: GatewayError,
  redactor: SecretRedactor,
  modelId: string,
): ElysiaError {
  const safeMessage = redactor.redactString(sanitizeTransportError(error).message)
  if (isContextOverflowGatewayError(error)) {
    return new ElysiaError({
      code: LlmErrorCode.CONTEXT_OVERFLOW,
      domain: ErrorDomain.AGENT,
      message: safeMessage,
      httpStatus: error.status > 0 ? error.status : HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { modelId, upstreamStatus: error.status, errorClass: error.errorClass },
    })
  }
  if (error.errorClass === ErrorClass.RATE_LIMIT || error.status === HTTP_STATUS_RATE_LIMITED) {
    return new ElysiaError({
      code: LlmErrorCode.RATE_LIMITED,
      domain: ErrorDomain.AGENT,
      message: safeMessage,
      httpStatus: HTTP_STATUS_RATE_LIMITED,
      retryable: true,
      details: {
        modelId,
        upstreamStatus: error.status,
        ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      },
    })
  }
  const httpStatus =
    error.status > 0
      ? error.status
      : error.isRetryable
        ? HTTP_STATUS_SERVICE_UNAVAILABLE
        : HTTP_STATUS_BAD_GATEWAY
  return new ElysiaError({
    code: LlmErrorCode.UPSTREAM_ERROR,
    domain: ErrorDomain.AGENT,
    message: safeMessage,
    httpStatus,
    retryable: error.isRetryable,
    details: { modelId, upstreamStatus: error.status, errorClass: error.errorClass },
  })
}

function mapUnknownErrorToElysiaError(
  error: unknown,
  redactor: SecretRedactor,
  modelId: string,
  signal: AbortSignal,
): ElysiaError {
  if (isAbortError(error, signal)) {
    return new ElysiaError({
      code: LlmErrorCode.ABORTED,
      domain: ErrorDomain.AGENT,
      message: redactor.redactString(ABORTED_STREAM_MESSAGE),
      httpStatus: HTTP_STATUS_ABORTED,
      retryable: false,
      details: { modelId },
    })
  }
  if (ElysiaError.is(error)) {
    return new ElysiaError({
      code: error.code,
      domain: error.domain,
      message: redactor.redactString(error.message),
      httpStatus: error.httpStatus,
      retryable: error.retryable,
      details: error.details
        ? (redactor.redactValue(error.details) as Readonly<Record<string, unknown>>)
        : undefined,
    })
  }
  if (error instanceof GatewayError) {
    return mapGatewayErrorToElysiaError(error, redactor, modelId)
  }
  const sanitized = sanitizeTransportError(error)
  const safeMessage = redactor.redactString(sanitized.message)
  const isOverflow = CONTEXT_OVERFLOW_MESSAGE_PATTERN.test(safeMessage)
  return new ElysiaError({
    code: isOverflow ? LlmErrorCode.CONTEXT_OVERFLOW : LlmErrorCode.UPSTREAM_ERROR,
    domain: ErrorDomain.AGENT,
    message: safeMessage,
    httpStatus: isOverflow ? HTTP_STATUS_BAD_REQUEST : HTTP_STATUS_BAD_GATEWAY,
    retryable: !isOverflow,
    details: { modelId },
  })
}

function shouldFailoverCandidate(error: unknown, signal: AbortSignal): boolean {
  if (isAbortError(error, signal)) return false
  if (error instanceof GatewayError) {
    if (isContextOverflowGatewayError(error)) return false
    return (
      error.isRetryable ||
      FAILOVER_HTTP_STATUSES.has(error.status) ||
      FAILOVER_ERROR_CLASSES.has(error.errorClass)
    )
  }
  return !(ElysiaError.is(error) && error.code === LlmErrorCode.CONTEXT_OVERFLOW)
}

function isSuccessHttpStatus(status: number): boolean {
  return status >= HTTP_STATUS_OK && status < HTTP_STATUS_MULTIPLE_CHOICES
}

function shuffleWithRandom<TItem>(items: readonly TItem[], randomFn: () => number): TItem[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(randomFn() * (index + 1))
    const currentItem = copy[index]
    const swapItem = copy[swapIndex]
    if (currentItem !== undefined && swapItem !== undefined) {
      copy[index] = swapItem
      copy[swapIndex] = currentItem
    }
  }
  return copy
}

function rotateArray<TItem>(items: readonly TItem[], offset: number): TItem[] {
  if (items.length <= 1) return [...items]
  const start = offset % items.length
  return [...items.slice(start), ...items.slice(0, start)]
}

/**
 * Resolve a credential reference (`${secret:...}` or `${env:...}`) live against
 * `ConfigService` and `process.env` without caching secrets in memory.
 */
export function resolveDynamicCredential(
  rawRef: string,
  configService: ConfigService | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const trimmed = rawRef.trim()
  if (trimmed.length === 0) return undefined
  const match = SECRET_REF_PATTERN.exec(trimmed)
  if (!match) return trimmed
  const source = match[1]
  const secretKey = match[2]?.trim() ?? ''
  if (secretKey.length === 0) return undefined
  const resolved =
    source === SECRET_SOURCE_PREFIX ? configService?.getSecret(secretKey) : env[secretKey]
  return resolved !== undefined && resolved.trim().length > 0 ? resolved.trim() : undefined
}

/**
 * Protocol-centric, multi-key `LlmProvider` supporting dynamic secret rotation,
 * multi-protocol failover, and streaming inference.
 */
export class LlmSourceProvider implements LlmProvider {
  private readonly getConfigService: () => ConfigService | undefined
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly codec: ContinuationCodec
  private readonly randomFn: () => number
  private readonly roundRobinCursors = new Map<string, number>()

  private readonly config: LlmSourceItemConfig
  private readonly registry: ProtocolRegistry
  private readonly transport: ProtocolTransport
  private readonly modelSpecsById: ReadonlyMap<string, NormalizedModelSpec>

  constructor(options: LlmSourceProviderOptions) {
    this.getConfigService = options.getConfigService ?? (() => undefined)
    this.env = options.env ?? process.env
    this.codec = createBridgeContinuationCodec(options.continuationMasterKey)
    this.randomFn = options.random ?? Math.random
    this.config = options.config
    this.registry = options.registry ?? createProtocolRegistry()
    this.transport = new ProtocolTransport({
      fetch: options.fetch,
      timeoutMs: options.config.requestTimeoutMs,
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      canAllowLoopback: options.config.canAllowLoopback,
      deniedCidrs: resolveDeniedCidrs(options.config.canAllowPrivateNetwork),
      lookupAddresses: options.lookupAddresses,
    })
    this.modelSpecsById = buildModelIndex(options.config)
  }

  /** Canonical provider identifier bound to `ctx.llm`. */
  get id(): string {
    return this.config.sourceId
  }

  /** Human-readable display name shown in WebUI and diagnostics. */
  get displayName(): string {
    return this.config.displayName
  }

  /** Return the active {@link ProtocolRegistry} backing this model source. */
  getRegistry(): ProtocolRegistry {
    return this.registry
  }

  /** List all models advertised under `<sourceId>/<modelName>`. */
  listModels(): readonly LlmModelInfo[] {
    const providerId = this.config.sourceId
    const sourceDisplayName = this.config.displayName
    return [...this.modelSpecsById.values()].map((spec) => {
      const protocolId = this.orderEnabledProtocols(spec)[0]?.protocolId ?? spec.protocolId
      return {
        id: `${providerId}/${spec.id}`,
        providerId,
        displayName: spec.displayName,
        sourceDisplayName,
        ...(protocolId !== undefined ? { protocolId } : {}),
        capabilities: {
          contextWindow: spec.contextWindow,
          maxOutputTokens: spec.maxOutputTokens,
          supportsVision: spec.supportsVision,
          supportsTools: spec.supportsTools,
          supportsThinking: spec.supportsThinking,
          supportsPromptCache: spec.supportsPromptCache,
        },
      }
    })
  }

  /** Execute a streaming inference request with multi-protocol & multi-key failover. */
  async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const { modelName } = parseCanonicalModelId(request.modelId)
    const modelSpec = this.modelSpecsById.get(modelName)
    const { protocolGroups, redactor } = this.expandProtocolGroups(modelSpec)

    if (protocolGroups.length === 0) {
      const hasEnabledProtocol = this.config.protocols.some((entry) => entry.enabled)
      const message = hasEnabledProtocol
        ? `Model source "${this.config.sourceId}" has no enabled protocol endpoint with an available API key`
        : `Model source "${this.config.sourceId}" has no enabled protocol endpoints`
      throw new ElysiaError({
        code: LlmErrorCode.UPSTREAM_ERROR,
        domain: ErrorDomain.AGENT,
        message,
        httpStatus: HTTP_STATUS_BAD_GATEWAY,
        retryable: false,
        details: { modelId: request.modelId },
      })
    }

    let lastError: unknown
    for (const candidate of this.iterateOrderedCandidateAttempts(protocolGroups)) {
      request.signal.throwIfAborted()
      let hasYieldedChunk = false
      try {
        for await (const chunk of this.executeSingleCandidate(
          candidate,
          request,
          modelName,
          modelSpec,
        )) {
          hasYieldedChunk = true
          yield chunk
        }
        return
      } catch (error: unknown) {
        if (hasYieldedChunk || !shouldFailoverCandidate(error, request.signal)) {
          throw mapUnknownErrorToElysiaError(error, redactor, request.modelId, request.signal)
        }
        lastError = error
      }
    }

    throw mapUnknownErrorToElysiaError(lastError, redactor, request.modelId, request.signal)
  }

  private *iterateOrderedCandidateAttempts(
    protocolGroups: readonly ProtocolCandidateGroup[],
  ): IterableIterator<CandidateAttempt> {
    for (const group of protocolGroups) {
      const credentials = this.orderProtocolCredentials(
        group.protocol.protocolId,
        group.rawCredentials,
      )
      for (const credential of credentials) {
        yield {
          protocol: group.protocol,
          baseUrl: group.baseUrl,
          credential,
        }
      }
    }
  }

  private orderEnabledProtocols(
    modelSpec: NormalizedModelSpec | undefined,
  ): LlmSourceProtocolConfig[] {
    const enabled = this.config.protocols.filter((entry) => entry.enabled)
    if (this.config.protocolStrategy !== ProtocolStrategy.NATIVE_FIRST || !modelSpec?.protocolId) {
      return enabled
    }
    const preferred: LlmSourceProtocolConfig[] = []
    const fallback: LlmSourceProtocolConfig[] = []
    for (const entry of enabled) {
      if (entry.protocolId === modelSpec.protocolId) {
        preferred.push(entry)
      } else {
        fallback.push(entry)
      }
    }
    return [...preferred, ...fallback]
  }

  private hasAnyConfiguredKey(): boolean {
    if (this.config.apiKeys.length > 0) {
      return this.config.apiKeys.some((entry) => entry.key.trim().length > 0)
    }
    return typeof this.config.apiKey === 'string' && this.config.apiKey.trim().length > 0
  }

  private resolveRawProtocolCredentials(
    protocolId: string,
    hasAnyConfiguredKey: boolean,
    collectedSecrets: string[],
  ): string[] {
    const configService = this.getConfigService()
    const rawPool: string[] = []

    // apiKeys[] is authoritative when non-empty; legacy apiKey is only a fallback.
    if (this.config.apiKeys.length > 0) {
      for (const entry of this.config.apiKeys) {
        if (!entry.enabled) continue
        const isProtocolAllowed =
          !entry.protocols || entry.protocols.length === 0 || entry.protocols.includes(protocolId)
        if (!isProtocolAllowed) continue
        const resolved = resolveDynamicCredential(entry.key, configService, this.env)
        if (!resolved) continue
        collectedSecrets.push(resolved)
        if (!rawPool.includes(resolved)) {
          rawPool.push(resolved)
        }
      }
      if (rawPool.length > 0) return rawPool
      return hasAnyConfiguredKey ? [] : [KEYLESS_CREDENTIAL]
    }

    if (this.config.apiKey) {
      const resolvedSingle = resolveDynamicCredential(this.config.apiKey, configService, this.env)
      if (resolvedSingle) {
        collectedSecrets.push(resolvedSingle)
        return [resolvedSingle]
      }
      return []
    }

    // Neither apiKeys[] nor legacy apiKey is configured: allow keyless local endpoints (e.g., Ollama).
    return [KEYLESS_CREDENTIAL]
  }

  private orderProtocolCredentials(protocolId: string, rawPool: readonly string[]): string[] {
    if (rawPool.length <= 1) return [...rawPool]
    // Advance round-robin cursor only when this protocol is actually attempted.
    if (this.config.keyStrategy === KeyStrategy.ROUND_ROBIN) {
      const cursor = this.roundRobinCursors.get(protocolId) ?? 0
      this.roundRobinCursors.set(protocolId, (cursor + 1) % rawPool.length)
      return rotateArray(rawPool, cursor)
    }
    if (this.config.keyStrategy === KeyStrategy.RANDOM) {
      return shuffleWithRandom(rawPool, this.randomFn)
    }
    return [...rawPool]
  }

  private expandProtocolGroups(modelSpec: NormalizedModelSpec | undefined): {
    readonly protocolGroups: ProtocolCandidateGroup[]
    readonly redactor: SecretRedactor
  } {
    const orderedProtocols = this.orderEnabledProtocols(modelSpec)
    const secretValues: string[] = []
    const configService = this.getConfigService()
    if (configService) {
      for (const secretKey of configService.listSecretKeys()) {
        const value = configService.getSecret(secretKey)
        if (value) secretValues.push(value)
      }
    }

    const hasAnyConfiguredKey = this.hasAnyConfiguredKey()
    const protocolGroups: ProtocolCandidateGroup[] = []
    for (const protocol of orderedProtocols) {
      const rawCredentials = this.resolveRawProtocolCredentials(
        protocol.protocolId,
        hasAnyConfiguredKey,
        secretValues,
      )
      // Skip protocols with zero permitted keys on keyed sources to avoid doomed unauthenticated calls.
      if (rawCredentials.length === 0) continue
      protocolGroups.push({
        protocol,
        baseUrl: protocol.baseUrl ?? this.config.baseUrl,
        rawCredentials,
      })
    }

    return {
      protocolGroups,
      redactor: createSecretRedactor(secretValues),
    }
  }

  private async *executeSingleCandidate(
    candidate: CandidateAttempt,
    request: LlmStreamRequest,
    modelName: string,
    modelSpec: NormalizedModelSpec | undefined,
  ): AsyncIterable<LlmStreamChunk> {
    const compiled = this.registry.resolveProtocol(candidate.protocol.protocolId)
    const {
      operationName,
      operation: baseOperation,
      isStreaming,
    } = resolveGenerationOperation(compiled)
    const wireOverrides: WireOverrideSpec | undefined = mergeWireOverrideSpecs(
      candidate.protocol.wireOverrides,
      modelSpec?.wireOverrides,
    )
    const effectiveOperation = wireOverrides
      ? mergeOperationTransportOverrides(baseOperation, wireOverrides)
      : baseOperation
    const target: BridgeTargetContext = {
      compiled,
      modelName,
      owner: this.config.sourceId,
      scope: { provider: this.config.sourceId, model: modelName },
      operationName,
      isStreaming,
      maxOutputTokens: modelSpec?.maxOutputTokens ?? this.config.defaultMaxOutputTokens,
      codec: this.codec,
      wireOverrides,
    }
    const prepared = prepareWireRequest(request, target)
    const parameters = buildModelPathParameters(modelName, effectiveOperation.path)

    if (!isStreaming) {
      yield* this.executeJsonCandidate(
        candidate,
        effectiveOperation,
        prepared,
        parameters,
        request,
        target,
      )
      return
    }
    yield* this.executeStreamingCandidate(
      candidate,
      effectiveOperation,
      prepared,
      parameters,
      request,
      target,
    )
  }

  private async *executeJsonCandidate(
    candidate: CandidateAttempt,
    operation: ProtocolOperationSpec,
    prepared: PreparedWireRequest,
    parameters: Readonly<Record<string, string>> | undefined,
    request: LlmStreamRequest,
    target: BridgeTargetContext,
  ): AsyncIterable<LlmStreamChunk> {
    const response = await this.transport.sendJsonRequest({
      baseUrl: normalizeUserOriginBaseUrl(candidate.baseUrl, operation.path),
      credential: candidate.credential,
      operation,
      body: prepared.wireBodyJson,
      parameters,
      signal: request.signal,
    })
    if (!isSuccessHttpStatus(response.status)) {
      throw decodeUpstreamHttpFailure(
        target.compiled,
        response.status,
        response.rawBody,
        response.headers,
      )
    }
    const parsedBody = parseRawJsonValue(response.rawBody)
    const decoded = target.compiled.decodeResponse(parsedBody, { scope: target.scope })
    for (const chunk of emitChunksFromCoreResponse(decoded, target, request.metadata?.sessionId)) {
      yield chunk
    }
  }

  private async *executeStreamingCandidate(
    candidate: CandidateAttempt,
    operation: ProtocolOperationSpec,
    prepared: PreparedWireRequest,
    parameters: Readonly<Record<string, string>> | undefined,
    request: LlmStreamRequest,
    target: BridgeTargetContext,
  ): AsyncIterable<LlmStreamChunk> {
    const streamResponse = await this.transport.openStreamRequest({
      baseUrl: normalizeUserOriginBaseUrl(candidate.baseUrl, operation.path),
      credential: candidate.credential,
      operation,
      body: prepared.wireBodyJson,
      parameters,
      signal: request.signal,
      idleTimeoutMs: this.config.streamIdleTimeoutMs,
    })

    try {
      if (!isSuccessHttpStatus(streamResponse.status)) {
        const errorBytes = await readBoundedBody(streamResponse.body, DEFAULT_MAX_BODY_BYTES)
        throw decodeUpstreamHttpFailure(
          target.compiled,
          streamResponse.status,
          UTF8_DECODER.decode(errorBytes),
          streamResponse.headers,
        )
      }

      const chunkQueue = createAsyncChunkQueue<LlmStreamChunk>()
      const pumpPromise = this.pumpStreamingFramesToQueue(
        streamResponse.body,
        streamResponse.idleController.signal,
        operation,
        prepared,
        target,
        request.metadata?.sessionId,
        chunkQueue,
      )

      yield* chunkQueue.drain()
      await pumpPromise
    } finally {
      streamResponse.close()
    }
  }

  private pumpStreamingFramesToQueue(
    body: ReadableStream<Uint8Array>,
    idleSignal: AbortSignal,
    operation: ProtocolOperationSpec,
    prepared: PreparedWireRequest,
    target: BridgeTargetContext,
    sessionId: string | undefined,
    chunkQueue: AsyncChunkQueue<LlmStreamChunk>,
  ): Promise<void> {
    const session = target.compiled.createStreamSession(Direction.DECODE_EVENT, {
      scope: target.scope,
      deferEvents: false,
    })
    const sourceState = prepared.conversion.createSourceEventState()
    const eventState = prepared.conversion.createEventState(prepared.route)
    const adapter = new CoreEventToLlmChunkAdapter(target, sessionId)

    const applyEventsToChunks = (
      events: Iterable<Parameters<typeof eventState.apply>[0]>,
    ): LlmStreamChunk[] => {
      const chunks: LlmStreamChunk[] = []
      for (const rawEvent of events) {
        for (const converted of eventState.apply(rawEvent)) {
          chunks.push(...adapter.push(converted))
        }
      }
      return chunks
    }

    const decodeFrameToChunks = (frame: JsonValue): LlmStreamChunk[] =>
      applyEventsToChunks(session.decodeFrame(frame))

    return readProtocolFrames(
      body,
      operation,
      target.compiled.getLimits(),
      async (frame) => {
        for (const orderedFrame of sourceState.push(frame, prepared.route)) {
          chunkQueue.push(decodeFrameToChunks(orderedFrame))
        }
      },
      idleSignal,
    )
      .then(() => {
        for (const flushedFrame of sourceState.flush()) {
          chunkQueue.push(decodeFrameToChunks(flushedFrame))
        }
        chunkQueue.push([...applyEventsToChunks(session.finish().events), ...adapter.finish()])
        chunkQueue.complete()
      })
      .catch((error: unknown) => {
        chunkQueue.fail(error)
      })
  }
}
