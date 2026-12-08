/**
 * Span completion status vocabulary mirroring OpenTelemetry semantics without
 * requiring `@opentelemetry/api` as a mandatory M1 dependency.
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
  /** W3C trace identifier for the current execution flow. */
  readonly traceId: string
  /** Identifier of the currently active span. */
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
 * Defaults to a zero-overhead no-op implementation in M1 and connects to OTLP
 * exporters in M6 without changing any caller code.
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
   * Automatically records exceptions, sets error status, and calls `end()`.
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
 * optional OpenTelemetry SDK backend.
 */
export interface OtelBridge {
  /** `true` when backed by an active tracing adapter; `false` for the M1 no-op seam. */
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

const NOOP_SPAN_NAME = 'noop'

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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof Reflect.get(value, 'then') === 'function'
  )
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
 * Create an {@link OtelBridge}.
 *
 * Returns a shared zero-allocation no-op bridge when called with no adapter,
 * or wraps a concrete OpenTelemetry adapter for live tracing and log correlation.
 *
 * @param adapter - Optional concrete tracing backend.
 * @returns Configured {@link OtelBridge}.
 */
export function createOtelBridge(adapter?: OtelBridgeAdapter): OtelBridge {
  if (adapter === undefined) {
    return NOOP_BRIDGE
  }
  return Object.freeze({
    isEnabled: true,
    tracer: adapter.tracer,
    getActiveSpanContext(): SpanContext | undefined {
      return adapter.tracer.getActiveSpanContext()
    },
    async flush(): Promise<void> {
      await adapter.flush?.()
    },
    async shutdown(): Promise<void> {
      await adapter.shutdown?.()
    },
  })
}
