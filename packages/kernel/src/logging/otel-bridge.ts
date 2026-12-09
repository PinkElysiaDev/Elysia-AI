import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { createSecretRedactor } from './redactor.ts'
import type { SecretRedactor } from './types.ts'

/**
 * Span completion status vocabulary mirroring OpenTelemetry semantics without
 * requiring `@opentelemetry/api` as a mandatory dependency.
 */
export const SpanStatusCode = {
  UNSET: 'unset',
  OK: 'ok',
  ERROR: 'error',
} as const

/** Union of valid {@link SpanStatusCode} values. */
export type SpanStatusCode = (typeof SpanStatusCode)[keyof typeof SpanStatusCode]

/** Primitive attribute values permitted on trace spans. */
export type SpanAttributeValue = string | number | boolean

/**
 * Active distributed trace identifiers injected into structured logs when
 * OpenTelemetry instrumentation is enabled.
 */
export interface SpanContext {
  /** W3C 32-hex-character trace identifier for the current execution flow. */
  readonly traceId: string
  /** W3C 16-hex-character identifier of the currently active span. */
  readonly spanId: string
}

/**
 * Lightweight span handle exposed by {@link KernelTracer}.
 */
export interface KernelSpan {
  /** Human-readable operation name of the span. */
  readonly name: string
  /**
   * Attach a scalar attribute to this span.
   *
   * @param key - Attribute name.
   * @param value - Scalar attribute value.
   */
  setAttribute(key: string, value: SpanAttributeValue): void
  /**
   * Record the final status of this span.
   *
   * @param code - Span outcome status code.
   * @param message - Optional diagnostic status description.
   */
  setStatus(code: SpanStatusCode, message?: string): void
  /**
   * Record an exception observed while executing within this span.
   *
   * @param error - Thrown error or rejection reason.
   */
  recordException(error: unknown): void
  /** Complete and emit this span. */
  end(): void
}

/**
 * Minimal tracer seam consumed by kernel and upper layers.
 *
 * Defaults to a zero-overhead no-op implementation when tracing is disabled and
 * connects to the built-in zero-dependency OTLP/HTTP JSON exporter or an external
 * OpenTelemetry adapter without changing any caller code.
 */
export interface KernelTracer {
  /**
   * Start a new trace span.
   *
   * @param name - Operation name.
   * @param attributes - Optional initial span attributes.
   * @returns Started {@link KernelSpan}.
   */
  startSpan(name: string, attributes?: Readonly<Record<string, SpanAttributeValue>>): KernelSpan
  /**
   * Execute a synchronous or asynchronous callback inside a managed span.
   *
   * Automatically propagates W3C trace context across async boundaries, records
   * exceptions, sets status, and calls `end()`.
   *
   * @param name - Operation name.
   * @param callback - Work executed inside the span.
   * @param attributes - Optional initial span attributes.
   * @returns Return value or Promise produced by `callback`.
   */
  withSpan<TResult>(
    name: string,
    callback: (span: KernelSpan) => TResult,
    attributes?: Readonly<Record<string, SpanAttributeValue>>,
  ): TResult
  /**
   * Inspect the currently active trace and span identifiers, if any.
   *
   * @returns Active {@link SpanContext}, or `undefined` when tracing is inactive.
   */
  getActiveSpanContext(): SpanContext | undefined
}

/**
 * Lifecycle bridge connecting `@elysia-ai/kernel` logging and shutdown to an
 * OpenTelemetry OTLP exporter or external SDK adapter.
 */
export interface OtelBridge {
  /** `true` when backed by an active tracing backend; `false` for the no-op seam. */
  readonly isEnabled: boolean
  /** Tracer exposed to internal kernel instrumentation and upper layers. */
  readonly tracer: KernelTracer
  /** Return the active span context for automatic log correlation. */
  getActiveSpanContext(): SpanContext | undefined
  /** Flush buffered telemetry spans prior to process exit. */
  flush(): Promise<void>
  /** Shut down underlying telemetry exporters gracefully. */
  shutdown(): Promise<void>
}

/**
 * External OpenTelemetry backend adapter accepted by {@link createOtelBridge}.
 */
export interface OtelBridgeAdapter {
  /** Backing tracer implementation. */
  readonly tracer: KernelTracer
  /** Optional flush hook invoked during graceful shutdown. */
  readonly flush?: () => Promise<void>
  /** Optional shutdown hook invoked when tearing down telemetry. */
  readonly shutdown?: () => Promise<void>
}

/**
 * Minimal HTTP response surface required by {@link OtlpFetchFn}.
 */
export interface OtlpFetchResponse {
  /** `true` when the collector returned a 2xx status code. */
  readonly ok: boolean
  /** Numeric HTTP status code returned by the collector. */
  readonly status: number
}

/**
 * Injectable fetch function used by {@link OtlpHttpSpanExporter} for deterministic testing.
 */
export type OtlpFetchFn = (url: string, init: RequestInit) => Promise<OtlpFetchResponse>

/**
 * Completed span event captured inside an {@link OtlpSpanRecord}.
 */
export interface OtlpSpanEvent {
  /** Event name (for example `'exception'`). */
  readonly name: string
  /** Event timestamp in epoch nanoseconds serialized as a decimal string. */
  readonly timeUnixNano: string
  /** Raw event attributes sanitized prior to OTLP JSON encoding. */
  readonly attributes: Readonly<Record<string, SpanAttributeValue>>
}

/**
 * Completed span payload queued for OTLP/HTTP JSON export.
 */
export interface OtlpSpanRecord {
  /** W3C 32-hex trace identifier. */
  readonly traceId: string
  /** W3C 16-hex span identifier. */
  readonly spanId: string
  /** Optional parent span identifier within the same trace. */
  readonly parentSpanId?: string
  /** Operation name of the span. */
  readonly name: string
  /** Start timestamp in epoch nanoseconds serialized as a decimal string. */
  readonly startTimeUnixNano: string
  /** End timestamp in epoch nanoseconds serialized as a decimal string. */
  readonly endTimeUnixNano: string
  /** Span scalar attributes (redacted before serialization). */
  readonly attributes: Readonly<Record<string, SpanAttributeValue>>
  /** Recorded span events such as exceptions. */
  readonly events: readonly OtlpSpanEvent[]
  /** Final span status code. */
  readonly statusCode: SpanStatusCode
  /** Optional status description message. */
  readonly statusMessage?: string
}

/**
 * Configuration options for the zero-dependency {@link OtlpHttpSpanExporter}.
 */
export interface OtlpExporterOptions {
  /** Base OTLP/HTTP endpoint URL (for example `http://127.0.0.1:4318` or `.../v1/traces`). */
  readonly otlpEndpoint: string
  /** Logical OTel `service.name` resource attribute (defaults to `'elysia-ai'`). */
  readonly serviceName?: string
  /** Optional extra HTTP headers attached to OTLP export requests. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional secret redactor used to scrub span attributes, events, and messages. */
  readonly redactor?: SecretRedactor
  /** Optional additional OTel resource attributes (scrubbed via `redactor`). */
  readonly resourceAttributes?: Readonly<Record<string, SpanAttributeValue>>
  /** Maximum number of spans exported in one HTTP batch (defaults to `64`). */
  readonly maxBatchSize?: number
  /** Maximum queued spans retained in memory before oldest spans are dropped (defaults to `512`). */
  readonly maxQueueSize?: number
  /** Periodic background flush interval in milliseconds (`0` disables timer; defaults to `5000`). */
  readonly flushIntervalMs?: number
  /** Per-request HTTP export timeout in milliseconds (defaults to `5000`). */
  readonly exportTimeoutMs?: number
  /** Optional injectable `fetch` implementation for deterministic tests. */
  readonly fetchFn?: OtlpFetchFn
  /** Optional error hook invoked when an OTLP export fails silently. */
  readonly onExportError?: (error: unknown) => void
}

/**
 * Options accepted by {@link createOtlpOtelBridge} and {@link createOtelBridge}.
 */
export interface OtelOtlpBridgeOptions extends OtlpExporterOptions {
  /** When explicitly `false`, returns the zero-overhead no-op bridge (defaults to `true`). */
  readonly enabled?: boolean
}

interface OtlpAnyValue {
  readonly stringValue?: string
  readonly intValue?: string
  readonly doubleValue?: number
  readonly boolValue?: boolean
}

interface OtlpKeyValue {
  readonly key: string
  readonly value: OtlpAnyValue
}

interface OtlpWireSpanEvent {
  readonly timeUnixNano: string
  readonly name: string
  readonly attributes: readonly OtlpKeyValue[]
}

interface OtlpWireSpan {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly name: string
  readonly kind: number
  readonly startTimeUnixNano: string
  readonly endTimeUnixNano: string
  readonly attributes: readonly OtlpKeyValue[]
  readonly events: readonly OtlpWireSpanEvent[]
  readonly status: {
    readonly code: number
    readonly message?: string
  }
}

interface OtlpExportTraceRequest {
  readonly resourceSpans: readonly [
    {
      readonly resource: {
        readonly attributes: readonly OtlpKeyValue[]
      }
      readonly scopeSpans: readonly [
        {
          readonly scope: {
            readonly name: string
            readonly version: string
          }
          readonly spans: readonly OtlpWireSpan[]
        },
      ]
    },
  ]
}

const NOOP_SPAN_NAME = 'noop'
const DEFAULT_OTEL_SERVICE_NAME = 'elysia-ai'
const OTEL_SCOPE_NAME = '@elysia-ai/kernel'
const OTEL_SCOPE_VERSION = '1.0.0'
const OTLP_TRACES_PATH = '/v1/traces'
const DEFAULT_MAX_BATCH_SIZE = 64
const DEFAULT_MAX_QUEUE_SIZE = 512
const DEFAULT_FLUSH_INTERVAL_MS = 5_000
const DEFAULT_EXPORT_TIMEOUT_MS = 5_000
const TRACE_ID_BYTE_LENGTH = 16
const SPAN_ID_BYTE_LENGTH = 8
const W3C_TRACE_ID_PATTERN = /^[0-9a-f]{32}$/
const W3C_SPAN_ID_PATTERN = /^[0-9a-f]{16}$/
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000'
const ALL_ZERO_SPAN_ID = '0000000000000000'
const NANOSECONDS_PER_MILLISECOND = 1_000_000n
const OTLP_SPAN_KIND_INTERNAL = 1
const OTLP_STATUS_CODE_MAP: Readonly<Record<SpanStatusCode, number>> = Object.freeze({
  [SpanStatusCode.UNSET]: 0,
  [SpanStatusCode.OK]: 1,
  [SpanStatusCode.ERROR]: 2,
})
const EXCEPTION_EVENT_NAME = 'exception'
const SERVICE_NAME_ATTRIBUTE_KEY = 'service.name'
const CONTENT_TYPE_HEADER = 'content-type'
const CONTENT_TYPE_JSON = 'application/json'
const POST_HTTP_METHOD = 'POST'
const TRAILING_SLASH_PATTERN = /\/+$/

const NOOP_SPAN: KernelSpan = Object.freeze({
  name: NOOP_SPAN_NAME,
  setAttribute(): void {},
  setStatus(): void {},
  recordException(): void {},
  end(): void {},
})

const NOOP_TRACER: KernelTracer = Object.freeze({
  startSpan(): KernelSpan {
    return NOOP_SPAN
  },
  withSpan<TResult>(_name: string, callback: (span: KernelSpan) => TResult): TResult {
    return callback(NOOP_SPAN)
  },
  getActiveSpanContext(): SpanContext | undefined {
    return undefined
  },
})

const NOOP_BRIDGE: OtelBridge = Object.freeze({
  isEnabled: false,
  tracer: NOOP_TRACER,
  getActiveSpanContext(): SpanContext | undefined {
    return undefined
  },
  async flush(): Promise<void> {},
  async shutdown(): Promise<void> {},
})

/**
 * Generate a W3C Trace Context compliant 32-character lowercase hexadecimal trace ID.
 *
 * @returns 16-byte cryptographic random trace identifier as 32 hex characters.
 */
export function generateW3cTraceId(): string {
  return randomBytes(TRACE_ID_BYTE_LENGTH).toString('hex')
}

/**
 * Generate a W3C Trace Context compliant 16-character lowercase hexadecimal span ID.
 *
 * @returns 8-byte cryptographic random span identifier as 16 hex characters.
 */
export function generateW3cSpanId(): string {
  return randomBytes(SPAN_ID_BYTE_LENGTH).toString('hex')
}

/**
 * Validate whether a string is a legal non-zero W3C 32-hex trace identifier.
 *
 * @param traceId - Candidate trace identifier string.
 * @returns `true` when `traceId` matches 32 lowercase hex characters and is not all zeros.
 */
export function isValidW3cTraceId(traceId: string): boolean {
  return W3C_TRACE_ID_PATTERN.test(traceId) && traceId !== ALL_ZERO_TRACE_ID
}

/**
 * Validate whether a string is a legal non-zero W3C 16-hex span identifier.
 *
 * @param spanId - Candidate span identifier string.
 * @returns `true` when `spanId` matches 16 lowercase hex characters and is not all zeros.
 */
export function isValidW3cSpanId(spanId: string): boolean {
  return W3C_SPAN_ID_PATTERN.test(spanId) && spanId !== ALL_ZERO_SPAN_ID
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof Reflect.get(value, 'then') === 'function'
  )
}

function isOtelBridgeAdapter(
  input: OtelBridgeAdapter | OtelOtlpBridgeOptions,
): input is OtelBridgeAdapter {
  return 'tracer' in input
}

function normalizeOtlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(TRAILING_SLASH_PATTERN, '')
  return trimmed.endsWith(OTLP_TRACES_PATH) ? trimmed : `${trimmed}${OTLP_TRACES_PATH}`
}

function toOtlpAnyValue(value: unknown): OtlpAnyValue {
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  }
  return { stringValue: String(value) }
}

function encodeRedactedAttributes(
  rawAttributes: Readonly<Record<string, SpanAttributeValue>>,
  redactor: SecretRedactor,
): readonly OtlpKeyValue[] {
  const sanitizedRecord = redactor.redactValue(rawAttributes) as Record<string, unknown>
  return Object.entries(sanitizedRecord).map(([key, value]) => ({
    key,
    value: toOtlpAnyValue(value),
  }))
}

function encodeWireSpan(span: OtlpSpanRecord, redactor: SecretRedactor): OtlpWireSpan {
  const events: OtlpWireSpanEvent[] = span.events.map((event) => ({
    timeUnixNano: event.timeUnixNano,
    name: redactor.redactString(event.name),
    attributes: encodeRedactedAttributes(event.attributes, redactor),
  }))
  const statusMessage =
    span.statusMessage !== undefined ? redactor.redactString(span.statusMessage) : undefined

  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
    name: redactor.redactString(span.name),
    kind: OTLP_SPAN_KIND_INTERNAL,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: encodeRedactedAttributes(span.attributes, redactor),
    events,
    status: {
      code: OTLP_STATUS_CODE_MAP[span.statusCode],
      ...(statusMessage !== undefined ? { message: statusMessage } : {}),
    },
  }
}

function buildOtlpTracePayload(
  spans: readonly OtlpSpanRecord[],
  serviceName: string,
  resourceAttributes: Readonly<Record<string, SpanAttributeValue>>,
  redactor: SecretRedactor,
): OtlpExportTraceRequest {
  const mergedResource: Record<string, SpanAttributeValue> = {
    ...resourceAttributes,
    [SERVICE_NAME_ATTRIBUTE_KEY]: serviceName,
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeRedactedAttributes(mergedResource, redactor),
        },
        scopeSpans: [
          {
            scope: {
              name: OTEL_SCOPE_NAME,
              version: OTEL_SCOPE_VERSION,
            },
            spans: spans.map((span) => encodeWireSpan(span, redactor)),
          },
        ],
      },
    ],
  }
}

function buildExportHeaders(
  customHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (customHeaders === undefined) {
    return { [CONTENT_TYPE_HEADER]: CONTENT_TYPE_JSON }
  }
  const headers: Record<string, string> = {}
  let hasContentType = false
  for (const [key, value] of Object.entries(customHeaders)) {
    headers[key] = value
    if (key.toLowerCase() === CONTENT_TYPE_HEADER) {
      hasContentType = true
    }
  }
  if (!hasContentType) {
    headers[CONTENT_TYPE_HEADER] = CONTENT_TYPE_JSON
  }
  return headers
}

function finishSpanOk(span: KernelSpan): void {
  span.setStatus(SpanStatusCode.OK)
  span.end()
}

function finishSpanWithError(span: KernelSpan, error: unknown): void {
  span.recordException(error)
  span.setStatus(SpanStatusCode.ERROR, error instanceof Error ? error.message : String(error))
  span.end()
}

class ActiveOtlpSpan implements KernelSpan {
  readonly name: string
  readonly #traceId: string
  readonly #spanId: string
  readonly #parentSpanId: string | undefined
  readonly #startEpochNs: bigint
  readonly #startHrNs: bigint
  readonly #attributes: Record<string, SpanAttributeValue>
  readonly #events: OtlpSpanEvent[] = []
  readonly #onEnd: (record: OtlpSpanRecord) => void

  #statusCode: SpanStatusCode = SpanStatusCode.UNSET
  #statusMessage: string | undefined
  #hasEnded = false

  constructor(options: {
    readonly name: string
    readonly traceId: string
    readonly spanId: string
    readonly parentSpanId?: string
    readonly initialAttributes?: Readonly<Record<string, SpanAttributeValue>>
    readonly onEnd: (record: OtlpSpanRecord) => void
  }) {
    this.name = options.name
    this.#traceId = options.traceId
    this.#spanId = options.spanId
    this.#parentSpanId = options.parentSpanId
    this.#startEpochNs = BigInt(Date.now()) * NANOSECONDS_PER_MILLISECOND
    this.#startHrNs = process.hrtime.bigint()
    this.#attributes = options.initialAttributes ? { ...options.initialAttributes } : {}
    this.#onEnd = options.onEnd
  }

  setAttribute(key: string, value: SpanAttributeValue): void {
    if (this.#hasEnded) return
    this.#attributes[key] = value
  }

  setStatus(code: SpanStatusCode, message?: string): void {
    if (this.#hasEnded) return
    if (this.#statusCode === SpanStatusCode.ERROR && code === SpanStatusCode.OK) return
    this.#statusCode = code
    this.#statusMessage = message
  }

  recordException(error: unknown): void {
    if (this.#hasEnded) return
    const attributes: Record<string, SpanAttributeValue> = {
      'exception.type': error instanceof Error ? error.name : typeof error,
      'exception.message': error instanceof Error ? error.message : String(error),
    }
    if (error instanceof Error && error.stack !== undefined) {
      attributes['exception.stacktrace'] = error.stack
    }
    this.#events.push({
      name: EXCEPTION_EVENT_NAME,
      timeUnixNano: this.#readCurrentUnixNano(),
      attributes,
    })
  }

  end(): void {
    if (this.#hasEnded) return
    this.#hasEnded = true
    this.#onEnd({
      traceId: this.#traceId,
      spanId: this.#spanId,
      parentSpanId: this.#parentSpanId,
      name: this.name,
      startTimeUnixNano: this.#startEpochNs.toString(),
      endTimeUnixNano: this.#readCurrentUnixNano(),
      attributes: { ...this.#attributes },
      events: [...this.#events],
      statusCode: this.#statusCode,
      statusMessage: this.#statusMessage,
    })
  }

  #readCurrentUnixNano(): string {
    const elapsedNs = process.hrtime.bigint() - this.#startHrNs
    return (this.#startEpochNs + elapsedNs).toString()
  }
}

/**
 * Zero-dependency OTLP/HTTP JSON (`POST <endpoint>/v1/traces`) batching span exporter.
 *
 * Scrubs all span attributes, exception details, status messages, and resource attributes
 * via {@link SecretRedactor} prior to serialization and degrades silently on transport
 * or collector errors so telemetry faults never impact main process stability.
 */
export class OtlpHttpSpanExporter {
  readonly #tracesUrl: string
  readonly #serviceName: string
  readonly #headers: Readonly<Record<string, string>>
  readonly #redactor: SecretRedactor
  readonly #resourceAttributes: Readonly<Record<string, SpanAttributeValue>>
  readonly #maxBatchSize: number
  readonly #maxQueueSize: number
  readonly #exportTimeoutMs: number
  readonly #fetchFn: OtlpFetchFn
  readonly #onExportError: ((error: unknown) => void) | undefined
  readonly #queue: OtlpSpanRecord[] = []

  #flushTimer: ReturnType<typeof setInterval> | undefined
  #activeFlush: Promise<void> | null = null
  #isShutDown = false

  /**
   * Construct a batched {@link OtlpHttpSpanExporter}.
   *
   * @param options - Collector endpoint, service metadata, redactor, batching, and fetch options.
   */
  constructor(options: OtlpExporterOptions) {
    this.#tracesUrl = normalizeOtlpTracesUrl(options.otlpEndpoint)
    this.#serviceName = options.serviceName ?? DEFAULT_OTEL_SERVICE_NAME
    this.#headers = buildExportHeaders(options.headers)
    this.#redactor = options.redactor ?? createSecretRedactor()
    this.#resourceAttributes = options.resourceAttributes ?? {}
    this.#maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
    this.#maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE)
    this.#exportTimeoutMs = options.exportTimeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS
    this.#fetchFn = options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.#onExportError = options.onExportError

    const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    if (flushIntervalMs > 0) {
      this.#flushTimer = setInterval(() => {
        if (this.#queue.length > 0) {
          void this.flush()
        }
      }, flushIntervalMs)
      this.#flushTimer.unref?.()
    }
  }

  /** Resolved OTLP/HTTP trace ingestion URL (`<endpoint>/v1/traces`). */
  get tracesUrl(): string {
    return this.#tracesUrl
  }

  /** Number of completed spans currently waiting in the local export buffer. */
  get pendingCount(): number {
    return this.#queue.length
  }

  /**
   * Queue a completed span for batched OTLP/HTTP JSON delivery.
   *
   * Drops the oldest buffered span if `maxQueueSize` is exceeded and triggers an
   * asynchronous batch flush once `maxBatchSize` spans accumulate.
   *
   * @param span - Completed {@link OtlpSpanRecord}.
   */
  enqueue(span: OtlpSpanRecord): void {
    if (this.#isShutDown) return
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#queue.shift()
    }
    this.#queue.push(span)
    if (this.#queue.length >= this.#maxBatchSize) {
      void this.flush()
    }
  }

  /**
   * Drain and transmit all currently buffered spans in batches of `maxBatchSize`.
   *
   * Export failures are caught and forwarded to `onExportError` without rejecting.
   */
  async flush(): Promise<void> {
    if (this.#activeFlush !== null) {
      await this.#activeFlush
      if (this.#queue.length === 0) return
    }
    const flushTask = this.#drainQueue().finally(() => {
      if (this.#activeFlush === flushTask) {
        this.#activeFlush = null
      }
    })
    this.#activeFlush = flushTask
    await flushTask
  }

  /**
   * Stop accepting new spans, clear the periodic flush timer, and flush buffered spans.
   */
  async shutdown(): Promise<void> {
    this.#isShutDown = true
    if (this.#flushTimer !== undefined) {
      clearInterval(this.#flushTimer)
      this.#flushTimer = undefined
    }
    await this.flush()
  }

  async #drainQueue(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue.splice(0, this.#maxBatchSize)
      await this.#sendBatch(batch)
    }
  }

  async #sendBatch(batch: readonly OtlpSpanRecord[]): Promise<void> {
    const payload = buildOtlpTracePayload(
      batch,
      this.#serviceName,
      this.#resourceAttributes,
      this.#redactor,
    )
    try {
      const response = await this.#fetchFn(this.#tracesUrl, {
        method: POST_HTTP_METHOD,
        headers: this.#headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.#exportTimeoutMs),
      })
      if (!response.ok) {
        this.#onExportError?.(
          new Error(`OTLP export failed with HTTP status ${String(response.status)}`),
        )
      }
    } catch (error: unknown) {
      this.#onExportError?.(error)
    }
  }
}

/**
 * Native Node.js {@link KernelTracer} backed by `AsyncLocalStorage` W3C trace
 * propagation and an {@link OtlpHttpSpanExporter}.
 */
export class OtlpTracer implements KernelTracer {
  readonly #contextStorage = new AsyncLocalStorage<SpanContext>()
  readonly #exporter: OtlpHttpSpanExporter

  /**
   * Construct an {@link OtlpTracer} emitting completed spans into `exporter`.
   *
   * @param exporter - Target {@link OtlpHttpSpanExporter}.
   */
  constructor(exporter: OtlpHttpSpanExporter) {
    this.#exporter = exporter
  }

  /**
   * Start a new trace span inheriting any active `AsyncLocalStorage` parent context.
   *
   * @param name - Operation name.
   * @param attributes - Optional initial scalar attributes.
   * @returns Started {@link KernelSpan}.
   */
  startSpan(name: string, attributes?: Readonly<Record<string, SpanAttributeValue>>): KernelSpan {
    return this.#createSpan(name, attributes).span
  }

  /**
   * Execute `callback` inside a new span whose W3C `traceId` and `spanId` are propagated
   * automatically via `AsyncLocalStorage` across synchronous and asynchronous calls.
   *
   * @param name - Operation name.
   * @param callback - Operation executed under the active span context.
   * @param attributes - Optional initial scalar attributes.
   * @returns Synchronous return value or Promise produced by `callback`.
   */
  withSpan<TResult>(
    name: string,
    callback: (span: KernelSpan) => TResult,
    attributes?: Readonly<Record<string, SpanAttributeValue>>,
  ): TResult {
    const { span, context } = this.#createSpan(name, attributes)
    return this.#contextStorage.run(context, () => runWithSpan(span, callback))
  }

  /**
   * Return the active W3C {@link SpanContext} for the current async execution flow.
   *
   * @returns Active {@link SpanContext}, or `undefined` outside a `withSpan` scope.
   */
  getActiveSpanContext(): SpanContext | undefined {
    return this.#contextStorage.getStore()
  }

  #createSpan(
    name: string,
    attributes?: Readonly<Record<string, SpanAttributeValue>>,
  ): { readonly span: KernelSpan; readonly context: SpanContext } {
    const parentContext = this.#contextStorage.getStore()
    const traceId = parentContext?.traceId ?? generateW3cTraceId()
    const spanId = generateW3cSpanId()
    const span = new ActiveOtlpSpan({
      name,
      traceId,
      spanId,
      parentSpanId: parentContext?.spanId,
      initialAttributes: attributes,
      onEnd: (record) => {
        this.#exporter.enqueue(record)
      },
    })
    return { span, context: Object.freeze({ traceId, spanId }) }
  }
}

/**
 * Execute `callback` inside `span`, recording exceptions and guaranteeing `span.end()`
 * for both synchronous and promise-returning functions.
 *
 * @param span - Active span created by a custom {@link KernelTracer}.
 * @param callback - Operation executed under `span`.
 * @returns Synchronous return value or Promise preserving the original result/rejection.
 */
export function runWithSpan<TResult>(
  span: KernelSpan,
  callback: (activeSpan: KernelSpan) => TResult,
): TResult {
  try {
    const result = callback(span)
    if (isPromiseLike(result)) {
      const settled = Promise.resolve(result).then(
        (resolved) => {
          finishSpanOk(span)
          return resolved
        },
        (error: unknown) => {
          finishSpanWithError(span, error)
          throw error
        },
      )
      return settled as TResult
    }
    finishSpanOk(span)
    return result
  } catch (error) {
    finishSpanWithError(span, error)
    throw error
  }
}

/**
 * Create a zero-dependency OTLP/HTTP JSON {@link OtelBridge} with `AsyncLocalStorage`
 * W3C trace propagation and automatic secret redaction.
 *
 * Returns the shared zero-allocation no-op bridge when `options.enabled === false`.
 *
 * @param options - OTLP endpoint, service name, headers, redactor, and batching configuration.
 * @returns Configured {@link OtelBridge}.
 */
export function createOtlpOtelBridge(options: OtelOtlpBridgeOptions): OtelBridge {
  if (options.enabled === false) {
    return NOOP_BRIDGE
  }
  const exporter = new OtlpHttpSpanExporter(options)
  const tracer = new OtlpTracer(exporter)
  return Object.freeze({
    isEnabled: true,
    tracer,
    getActiveSpanContext(): SpanContext | undefined {
      return tracer.getActiveSpanContext()
    },
    async flush(): Promise<void> {
      await exporter.flush()
    },
    async shutdown(): Promise<void> {
      await exporter.shutdown()
    },
  })
}

/**
 * Create an {@link OtelBridge}.
 *
 * - With no arguments: returns the shared zero-allocation no-op bridge.
 * - With an {@link OtelBridgeAdapter}: wraps an external OpenTelemetry SDK backend.
 * - With {@link OtelOtlpBridgeOptions}: creates the built-in zero-dependency OTLP/HTTP JSON bridge.
 *
 * @param adapterOrOptions - Optional external tracing adapter or OTLP exporter configuration.
 * @returns Configured {@link OtelBridge}.
 */
export function createOtelBridge(
  adapterOrOptions?: OtelBridgeAdapter | OtelOtlpBridgeOptions,
): OtelBridge {
  if (adapterOrOptions === undefined) {
    return NOOP_BRIDGE
  }
  if (!isOtelBridgeAdapter(adapterOrOptions)) {
    return createOtlpOtelBridge(adapterOrOptions)
  }
  return Object.freeze({
    isEnabled: true,
    tracer: adapterOrOptions.tracer,
    getActiveSpanContext(): SpanContext | undefined {
      return adapterOrOptions.tracer.getActiveSpanContext()
    },
    async flush(): Promise<void> {
      await adapterOrOptions.flush?.()
    },
    async shutdown(): Promise<void> {
      await adapterOrOptions.shutdown?.()
    },
  })
}
