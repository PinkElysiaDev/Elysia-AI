/**
 * Upstream HTTP transport matching Go `relay/protocol_transport.go`: enforces
 * SSRF URL validation, `redirect: 'manual'` redirect blocking (`5e1fc5c5`),
 * URL secret scrubbing on transport failures, bounded JSON response reads,
 * two-phase stream idle timeouts, and end-to-end streaming execution through
 * `CompiledProtocol` + `ConversionPolicy`.
 */

import type { CompiledConversion, ConversionContext } from '../conversion/index.ts'
import { type CoreEvent, Direction } from '../core/index.ts'
import type { CompiledProtocol, EvaluationOptions } from '../package/index.ts'
import type { ProtocolOperationSpec } from '../spec/index.ts'
import type { JsonValue } from '../value/index.ts'
import {
  decodeUpstreamHttpFailure,
  ErrorClass,
  GatewayError,
  isSuccessHttpStatus,
  sanitizeTransportError,
} from './errors.ts'
import {
  cancelReaderSafely,
  extractFramingIdleMs,
  mergeByteChunks,
  readProtocolFrames,
  UTF8_DECODER,
} from './framing.ts'
import { buildProtocolHttpRequest, type ProtocolHttpRequest } from './http-request.ts'
import {
  linkParentAbortSignal,
  resolveStreamIdleMs,
  TwoPhaseStreamIdleController,
} from './idle-timer.ts'
import { type ValidateOutboundBaseUrlOptions, validateOutboundBaseUrl } from './ssrf-ip.ts'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024
const DEFAULT_GENERATE_OPERATION = 'generate'
const REDIRECT_MIN_STATUS = 300
const REDIRECT_MAX_STATUS_EXCLUSIVE = 400
const HTTP_STATUS_FOUND = 302
const HTTP_STATUS_BAD_GATEWAY = 502
const OPAQUE_REDIRECT_TYPE = 'opaqueredirect'
const REDIRECT_MODE_MANUAL = 'manual' as const
const ABORT_EVENT_NAME = 'abort'
const REDIRECT_BLOCKED_MESSAGE = 'upstream redirect blocked to prevent credential leakage'

/** Minimal `fetch`-compatible signature accepted by {@link ProtocolTransport}. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** Configuration options for {@link ProtocolTransport}. */
export interface ProtocolTransportOptions extends ValidateOutboundBaseUrlOptions {
  readonly fetch?: FetchLike
  readonly timeoutMs?: number
  readonly maxBodyBytes?: number
}

/** Shared options for sending a single protocol operation request. */
export interface ProtocolRequestOptions {
  readonly baseUrl: string
  readonly credential: string
  readonly operation: ProtocolOperationSpec
  readonly body?: string
  readonly parameters?: Readonly<Record<string, string>>
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly extraQuery?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly maxBodyBytes?: number
  readonly idleTimeoutMs?: number
}

/** Materialized bounded non-streaming HTTP response. */
export interface ProtocolJsonResponse {
  readonly status: number
  readonly headers: Headers
  readonly body: Uint8Array
  readonly rawBody: string
}

/** Active streaming HTTP response guarded by a {@link TwoPhaseStreamIdleController}. */
export interface ProtocolStreamResponse {
  readonly status: number
  readonly headers: Headers
  readonly body: ReadableStream<Uint8Array>
  readonly idleController: TwoPhaseStreamIdleController
  close(): void
}

/** Options for end-to-end streaming generation decoding and policy conversion. */
export interface ExecuteStreamGenerationOptions {
  readonly compiled: CompiledProtocol
  readonly operationName?: string
  readonly baseUrl: string
  readonly credential: string
  readonly body?: string
  readonly parameters?: Readonly<Record<string, string>>
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly extraQuery?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly idleTimeoutMs?: number
  readonly conversion?: CompiledConversion
  readonly route?: ConversionContext
  readonly decodeOptions?: EvaluationOptions
  readonly onEvent?: (event: CoreEvent) => Promise<void> | void
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === OPAQUE_REDIRECT_TYPE ||
    (response.status >= REDIRECT_MIN_STATUS && response.status < REDIRECT_MAX_STATUS_EXCLUSIVE)
  )
}

function createRedirectBlockedError(status: number): GatewayError {
  return new GatewayError({
    message: `${REDIRECT_BLOCKED_MESSAGE} (HTTP ${status})`,
    errorClass: ErrorClass.UPSTREAM,
    status: status > 0 ? status : HTTP_STATUS_FOUND,
    isRetryable: false,
  })
}

function buildFetchInit(request: ProtocolHttpRequest, signal: AbortSignal): RequestInit {
  return {
    method: request.method,
    headers: request.headers,
    body: request.body,
    redirect: REDIRECT_MODE_MANUAL,
    signal,
  }
}

async function cancelBodySafely(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) return
  try {
    await body.cancel()
  } catch {
    // Best-effort cleanup for rejected or blocked responses.
  }
}

/** Read a stream up to `limitBytes`, throwing if the payload exceeds the bound. */
export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  limitBytes: number,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value: chunk } = await reader.read()
      if (done) break
      if (!chunk || chunk.byteLength === 0) continue
      totalBytes += chunk.byteLength
      if (totalBytes > limitBytes) {
        throw new GatewayError({
          message: `upstream response body exceeded limit (${limitBytes} bytes)`,
          errorClass: ErrorClass.UPSTREAM,
          status: HTTP_STATUS_BAD_GATEWAY,
          isRetryable: false,
        })
      }
      chunks.push(chunk)
    }
  } finally {
    await cancelReaderSafely(reader)
  }
  return mergeByteChunks(chunks, totalBytes)
}

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ readonly done: boolean; readonly value?: Uint8Array }> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise<{ readonly done: boolean; readonly value?: Uint8Array }>((resolve, reject) => {
    const onAbort = (): void => {
      void reader.cancel(signal.reason).catch(() => undefined)
      reject(signal.reason)
    }
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    reader.read().then(
      (result) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        resolve(result)
      },
      (error: unknown) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        reject(error)
      },
    )
  })
}

function wrapBodyWithIdleTimer(
  source: ReadableStream<Uint8Array>,
  idleController: TwoPhaseStreamIdleController,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      idleController.startReadingBody()
      try {
        const { done, value: chunk } = await readChunkWithAbort(reader, idleController.signal)
        idleController.stopTimer()
        if (idleController.idleError !== undefined) {
          controller.error(idleController.idleError)
          return
        }
        if (done) {
          controller.close()
          return
        }
        if (chunk !== undefined) {
          controller.enqueue(chunk)
        }
      } catch (error) {
        idleController.stopTimer()
        controller.error(idleController.idleError ?? sanitizeTransportError(error))
      }
    },
    async cancel(reason) {
      idleController.dispose()
      try {
        await reader.cancel(reason)
      } catch {
        // Ignore cleanup errors on cancel.
      }
    },
  })
}

function createTimeoutLinkedSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { readonly signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const detachParentAbort = linkParentAbortSignal(controller, parentSignal, clearTimer)
  if (timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timer = undefined
      controller.abort(new Error(`upstream request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimer()
      detachParentAbort?.()
    },
  }
}

async function decodeStreamGenerationBody(
  streamResponse: ProtocolStreamResponse,
  operation: ProtocolOperationSpec,
  options: ExecuteStreamGenerationOptions,
): Promise<CoreEvent[]> {
  const limits = options.compiled.getLimits()
  const session = options.compiled.createStreamSession(
    Direction.DECODE_EVENT,
    options.decodeOptions,
  )
  const activeConversion =
    options.conversion !== undefined && options.route !== undefined
      ? {
          route: options.route,
          sourceState: options.conversion.createSourceEventState(),
          eventState: options.conversion.createEventState(options.route),
        }
      : undefined
  const collected: CoreEvent[] = []

  const emitEvent = async (event: CoreEvent): Promise<void> => {
    const converted =
      activeConversion !== undefined ? activeConversion.eventState.apply(event) : [event]
    for (const nextEvent of converted) {
      collected.push(nextEvent)
      await options.onEvent?.(nextEvent)
    }
  }

  const processFrame = async (frame: JsonValue): Promise<void> => {
    for (const event of session.decodeFrame(frame)) {
      await emitEvent(event)
    }
  }

  await readProtocolFrames(
    streamResponse.body,
    operation,
    limits,
    async (frame) => {
      if (activeConversion === undefined) {
        await processFrame(frame)
        return
      }
      for (const orderedFrame of activeConversion.sourceState.push(frame, activeConversion.route)) {
        await processFrame(orderedFrame)
      }
    },
    streamResponse.idleController.signal,
  )

  if (activeConversion !== undefined) {
    for (const flushedFrame of activeConversion.sourceState.flush()) {
      await processFrame(flushedFrame)
    }
  }
  for (const event of session.finish().events) {
    await emitEvent(event)
  }
  return collected
}

/**
 * Shared outbound protocol transport enforcing SSRF checks, redirect blocking,
 * credential-safe error sanitization, and two-phase stream idle deadlines.
 */
export class ProtocolTransport {
  private readonly fetchImpl: FetchLike
  private readonly outboundOptions: ValidateOutboundBaseUrlOptions
  private readonly defaultMaxBodyBytes: number
  private timeoutMs: number

  constructor(options: ProtocolTransportOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.defaultMaxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.outboundOptions = {
      canAllowLoopback: options.canAllowLoopback,
      deniedCidrs: options.deniedCidrs,
      lookupAddresses: options.lookupAddresses,
      validateUrl: options.validateUrl,
    }
  }

  /** Replace the default non-streaming HTTP request timeout atomically. */
  setTimeoutMs(timeoutMs: number): void {
    this.timeoutMs = timeoutMs
  }

  /** Return the configured outbound URL validation options. */
  getOutboundOptions(): ValidateOutboundBaseUrlOptions {
    return this.outboundOptions
  }

  /** Send a non-streaming protocol request and return a bounded response body. */
  async sendJsonRequest(options: ProtocolRequestOptions): Promise<ProtocolJsonResponse> {
    await validateOutboundBaseUrl(options.baseUrl, this.outboundOptions)
    const request = buildProtocolHttpRequest(options)
    const linked = createTimeoutLinkedSignal(this.timeoutMs, options.signal)
    try {
      const response = await this.fetchImpl(request.url, buildFetchInit(request, linked.signal))
      if (isRedirectResponse(response)) {
        await cancelBodySafely(response.body)
        throw createRedirectBlockedError(response.status)
      }
      const body = await readBoundedBody(
        response.body,
        options.maxBodyBytes ?? this.defaultMaxBodyBytes,
      )
      return {
        status: response.status,
        headers: response.headers,
        body,
        rawBody: UTF8_DECODER.decode(body),
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error
      throw sanitizeTransportError(error)
    } finally {
      linked.dispose()
    }
  }

  /** Open a streaming protocol request protected by a two-phase idle controller. */
  async openStreamRequest(options: ProtocolRequestOptions): Promise<ProtocolStreamResponse> {
    await validateOutboundBaseUrl(options.baseUrl, this.outboundOptions)
    const request = buildProtocolHttpRequest(options)
    const idleMs = resolveStreamIdleMs(
      extractFramingIdleMs(options.operation),
      options.idleTimeoutMs,
    )
    const idleController = new TwoPhaseStreamIdleController(idleMs, options.signal)
    idleController.startAwaitingResponse()
    let response: Response
    try {
      response = await this.fetchImpl(request.url, buildFetchInit(request, idleController.signal))
    } catch (error) {
      idleController.dispose()
      throw idleController.idleError ?? sanitizeTransportError(error)
    }
    idleController.stopTimer()
    if (idleController.idleError !== undefined) {
      await cancelBodySafely(response.body)
      idleController.dispose()
      throw idleController.idleError
    }
    if (isRedirectResponse(response)) {
      await cancelBodySafely(response.body)
      idleController.dispose()
      throw createRedirectBlockedError(response.status)
    }
    if (response.body === null) {
      idleController.dispose()
      throw new GatewayError({
        message: 'upstream streaming response has no body',
        errorClass: ErrorClass.UPSTREAM,
        status: response.status,
        isRetryable: false,
      })
    }

    const guardedBody = wrapBodyWithIdleTimer(response.body, idleController)
    return {
      status: response.status,
      headers: response.headers,
      body: guardedBody,
      idleController,
      close() {
        idleController.dispose()
        void cancelBodySafely(guardedBody)
      },
    }
  }

  /**
   * Execute a streaming generation operation end-to-end, decoding SSE/NDJSON
   * frames through `CompiledProtocol.createStreamSession` and optional
   * `ConversionPolicy` source/event states.
   */
  async executeStreamGeneration(options: ExecuteStreamGenerationOptions): Promise<CoreEvent[]> {
    const operationName = options.operationName ?? DEFAULT_GENERATE_OPERATION
    const operation = options.compiled.getOperation(operationName)
    if (operation === undefined) {
      throw new Error(`protocol does not declare operation "${operationName}"`)
    }
    const streamResponse = await this.openStreamRequest({
      baseUrl: options.baseUrl,
      credential: options.credential,
      operation,
      body: options.body,
      parameters: options.parameters,
      extraHeaders: options.extraHeaders,
      extraQuery: options.extraQuery,
      signal: options.signal,
      idleTimeoutMs: options.idleTimeoutMs,
    })

    try {
      if (!isSuccessHttpStatus(streamResponse.status)) {
        const errorBytes = await readBoundedBody(streamResponse.body, this.defaultMaxBodyBytes)
        throw decodeUpstreamHttpFailure(
          options.compiled,
          streamResponse.status,
          UTF8_DECODER.decode(errorBytes),
          streamResponse.headers,
        )
      }
      return await decodeStreamGenerationBody(streamResponse, operation, options)
    } finally {
      streamResponse.close()
    }
  }
}
