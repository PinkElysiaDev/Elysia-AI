import { describe, expect, it } from 'vitest'
import { createKernel } from '../src/cordis-facade.ts'
import {
  createOtelBridge,
  createOtlpOtelBridge,
  generateW3cSpanId,
  generateW3cTraceId,
  isValidW3cSpanId,
  isValidW3cTraceId,
  type KernelSpan,
  OtlpHttpSpanExporter,
  type OtlpSpanRecord,
  OtlpTracer,
  runWithSpan,
  SpanStatusCode,
} from '../src/logging/otel-bridge.ts'
import {
  createSecretRedactor,
  KEY_REDACTED_MARKER,
  VALUE_REDACTED_MARKER,
} from '../src/logging/redactor.ts'
import { LogLevel } from '../src/logging/types.ts'

const COLLECTOR_BASE_URL = 'http://127.0.0.1:4318'
const COLLECTOR_TRACES_URL = 'http://127.0.0.1:4318/v1/traces'
const TEST_SERVICE_NAME = 'elysia-ai-test'
const REGISTERED_SECRET = 'sk-otel-super-secret-987654'
const BEARER_SECRET = 'eyJhbGciOiJIUzI1NiJ9.otelpayload'
const URL_WITH_PASSWORD = 'postgres://admin:superpass123@db.internal:5432/elysia'
const ZERO_TRACE_ID = '00000000000000000000000000000000'
const ZERO_SPAN_ID = '0000000000000000'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_REDIRECT = 300
const HTTP_STATUS_UNAVAILABLE = 503
const OTLP_STATUS_OK = 1
const OTLP_STATUS_ERROR = 2
const DISABLED_TIMER_INTERVAL_MS = 0
const SMALL_BATCH_SIZE = 2
const SMALL_QUEUE_SIZE = 3
const LARGE_BATCH_SIZE = 10
const TEST_STEP_COUNT = 7
const TEST_LATENCY_MS = 12.5
const TEST_DISABLED_RESULT = 42
const TEST_ROOT_DIR = '/virtual/elysia-otel-test'

interface CapturedOtlpRequest {
  readonly url: string
  readonly method: string | undefined
  readonly headers: Readonly<Record<string, string>>
  readonly rawBody: string
  readonly parsedBody: ParsedOtlpPayload
}

interface ParsedOtlpAttribute {
  readonly key: string
  readonly value: {
    readonly stringValue?: string
    readonly intValue?: string
    readonly doubleValue?: number
    readonly boolValue?: boolean
  }
}

interface ParsedOtlpSpan {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly name: string
  readonly startTimeUnixNano: string
  readonly endTimeUnixNano: string
  readonly attributes: readonly ParsedOtlpAttribute[]
  readonly events: readonly {
    readonly name: string
    readonly timeUnixNano: string
    readonly attributes: readonly ParsedOtlpAttribute[]
  }[]
  readonly status: {
    readonly code: number
    readonly message?: string
  }
}

interface ParsedOtlpPayload {
  readonly resourceSpans: readonly {
    readonly resource: { readonly attributes: readonly ParsedOtlpAttribute[] }
    readonly scopeSpans: readonly {
      readonly scope: { readonly name: string; readonly version: string }
      readonly spans: readonly ParsedOtlpSpan[]
    }[]
  }[]
}

function createCaptureFetch(status: number = HTTP_STATUS_OK): {
  readonly requests: CapturedOtlpRequest[]
  readonly fetchFn: (
    url: string,
    init: RequestInit,
  ) => Promise<{ readonly ok: boolean; readonly status: number }>
} {
  const requests: CapturedOtlpRequest[] = []
  return {
    requests,
    async fetchFn(url: string, init: RequestInit) {
      const rawBody = typeof init.body === 'string' ? init.body : ''
      requests.push({
        url,
        method: init.method,
        headers: (init.headers ?? {}) as Record<string, string>,
        rawBody,
        parsedBody: JSON.parse(rawBody) as ParsedOtlpPayload,
      })
      return {
        ok: status >= HTTP_STATUS_OK && status < HTTP_STATUS_REDIRECT,
        status,
      }
    },
  }
}

function findAttribute(
  attributes: readonly ParsedOtlpAttribute[],
  key: string,
): ParsedOtlpAttribute | undefined {
  return attributes.find((item) => item.key === key)
}

describe('W3C Trace Context & AsyncLocalStorage Propagation', () => {
  it('generates valid W3C 32-hex traceId and 16-hex spanId and rejects invalid identifiers', () => {
    const traceId = generateW3cTraceId()
    const spanId = generateW3cSpanId()

    expect(isValidW3cTraceId(traceId)).toBe(true)
    expect(isValidW3cSpanId(spanId)).toBe(true)
    expect(isValidW3cTraceId(ZERO_TRACE_ID)).toBe(false)
    expect(isValidW3cSpanId(ZERO_SPAN_ID)).toBe(false)
    expect(isValidW3cTraceId('NOT-HEX')).toBe(false)
    expect(isValidW3cSpanId('short')).toBe(false)
  })

  it('propagates parent-child spans across async awaits, isolates concurrent traces, and correlates kernel logs', async () => {
    const capture = createCaptureFetch()
    const bridge = createOtelBridge({
      otlpEndpoint: COLLECTOR_BASE_URL,
      serviceName: TEST_SERVICE_NAME,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: capture.fetchFn,
    })

    expect(bridge.isEnabled).toBe(true)
    expect(bridge.getActiveSpanContext()).toBeUndefined()

    const kernel = createKernel({
      rootDir: TEST_ROOT_DIR,
      logLevel: LogLevel.INFO,
      logDestination: { write(): void {} },
      otelBridge: bridge,
    })

    const runTraceTree = async (branchLabel: string) =>
      bridge.tracer.withSpan(`root:${branchLabel}`, async () => {
        const rootCtx = bridge.getActiveSpanContext()
        expect(rootCtx).toBeDefined()
        await Promise.resolve()
        kernel.root.logger('otel-corr').info(`inside ${branchLabel}`)

        const childCtx = await bridge.tracer.withSpan(`child:${branchLabel}`, async () => {
          await Promise.resolve()
          return bridge.getActiveSpanContext()
        })

        // Outer span context must be restored after nested span completes.
        expect(bridge.getActiveSpanContext()).toEqual(rootCtx)
        return { rootCtx, childCtx }
      })

    const [treeA, treeB] = await Promise.all([runTraceTree('A'), runTraceTree('B')])
    expect(bridge.getActiveSpanContext()).toBeUndefined()

    expect(treeA.rootCtx?.traceId).toBe(treeA.childCtx?.traceId)
    expect(treeB.rootCtx?.traceId).toBe(treeB.childCtx?.traceId)
    expect(treeA.rootCtx?.traceId).not.toBe(treeB.rootCtx?.traceId)
    expect(treeA.rootCtx?.spanId).not.toBe(treeA.childCtx?.spanId)

    const logItems = kernel.logBuffer.queryAfter(0).items
    expect(logItems).toHaveLength(2)
    expect(logItems.map((item) => item.traceId).sort()).toEqual(
      [treeA.rootCtx?.traceId, treeB.rootCtx?.traceId].sort(),
    )

    await bridge.shutdown()
    expect(capture.requests).toHaveLength(1)
    const exportedSpans = capture.requests[0]?.parsedBody.resourceSpans[0]?.scopeSpans[0]?.spans
    expect(exportedSpans).toHaveLength(4)

    const childSpanA = exportedSpans?.find((span) => span.name === 'child:A')
    const rootSpanA = exportedSpans?.find((span) => span.name === 'root:A')
    expect(childSpanA?.traceId).toBe(rootSpanA?.traceId)
    expect(childSpanA?.parentSpanId).toBe(rootSpanA?.spanId)
    expect(rootSpanA?.parentSpanId).toBeUndefined()
    expect(BigInt(rootSpanA?.endTimeUnixNano ?? '0')).toBeGreaterThanOrEqual(
      BigInt(rootSpanA?.startTimeUnixNano ?? '0'),
    )
  })
})

describe('OTLP/HTTP JSON Batch Exporter & Secret Redaction', () => {
  it('redacts sensitive attribute keys, registered secrets, URL credentials, and exception details before HTTP export', async () => {
    const capture = createCaptureFetch()
    const redactor = createSecretRedactor([REGISTERED_SECRET])
    const bridge = createOtlpOtelBridge({
      otlpEndpoint: `${COLLECTOR_BASE_URL}/`,
      serviceName: TEST_SERVICE_NAME,
      headers: { 'x-otlp-tenant': 'elysia-prod' },
      resourceAttributes: {
        'deployment.environment': 'staging',
        apiKey: REGISTERED_SECRET,
      },
      redactor,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: capture.fetchFn,
    })

    await expect(
      bridge.tracer.withSpan(
        `llm.call ${URL_WITH_PASSWORD}`,
        async (span) => {
          span.setAttribute('apiKey', 'raw-unregistered-key-12345')
          span.setAttribute('http.request.header.authorization', `Bearer ${BEARER_SECRET}`)
          span.setAttribute('llm.prompt_note', `key=${REGISTERED_SECRET} db=${URL_WITH_PASSWORD}`)
          span.setAttribute('llm.step_count', TEST_STEP_COUNT)
          span.setAttribute('llm.latency_ms', TEST_LATENCY_MS)
          span.setAttribute('llm.cached', true)
          throw new Error(`provider failed using ${REGISTERED_SECRET} and Bearer ${BEARER_SECRET}`)
        },
        { token: 'initial-secret-token' },
      ),
    ).rejects.toThrow(/provider failed/)

    await bridge.flush()
    expect(capture.requests).toHaveLength(1)

    const req = capture.requests[0]
    expect(req?.url).toBe(COLLECTOR_TRACES_URL)
    expect(req?.method).toBe('POST')
    expect(req?.headers['content-type']).toBe('application/json')
    expect(req?.headers['x-otlp-tenant']).toBe('elysia-prod')

    for (const secretLiteral of [
      REGISTERED_SECRET,
      'raw-unregistered-key-12345',
      BEARER_SECRET,
      'superpass123',
      'initial-secret-token',
    ]) {
      expect(req?.rawBody).not.toContain(secretLiteral)
    }

    const resourceAttrs = req?.parsedBody.resourceSpans[0]?.resource.attributes ?? []
    expect(findAttribute(resourceAttrs, 'service.name')?.value.stringValue).toBe(TEST_SERVICE_NAME)
    expect(findAttribute(resourceAttrs, 'apiKey')?.value.stringValue).toBe(KEY_REDACTED_MARKER)

    const exportedSpan = req?.parsedBody.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(exportedSpan?.status.code).toBe(OTLP_STATUS_ERROR)
    expect(exportedSpan?.status.message).toContain(VALUE_REDACTED_MARKER)
    expect(exportedSpan?.name).toContain(`postgres://admin:${VALUE_REDACTED_MARKER}@db.internal`)

    const spanAttrs = exportedSpan?.attributes ?? []
    expect(findAttribute(spanAttrs, 'apiKey')?.value.stringValue).toBe(KEY_REDACTED_MARKER)
    expect(findAttribute(spanAttrs, 'token')?.value.stringValue).toBe(KEY_REDACTED_MARKER)
    expect(findAttribute(spanAttrs, 'http.request.header.authorization')?.value.stringValue).toBe(
      KEY_REDACTED_MARKER,
    )
    expect(findAttribute(spanAttrs, 'llm.prompt_note')?.value.stringValue).toContain(
      `key=${VALUE_REDACTED_MARKER}`,
    )
    expect(findAttribute(spanAttrs, 'llm.step_count')?.value.intValue).toBe(String(TEST_STEP_COUNT))
    expect(findAttribute(spanAttrs, 'llm.latency_ms')?.value.doubleValue).toBe(TEST_LATENCY_MS)
    expect(findAttribute(spanAttrs, 'llm.cached')?.value.boolValue).toBe(true)

    const exceptionEvent = exportedSpan?.events[0]
    expect(exceptionEvent?.name).toBe('exception')
    expect(
      findAttribute(exceptionEvent?.attributes ?? [], 'exception.message')?.value.stringValue,
    ).toContain(VALUE_REDACTED_MARKER)

    await bridge.shutdown()
  })

  it('batches exports, bounds queue size, degrades silently on collector errors, and stops cleanly on shutdown', async () => {
    const capture = createCaptureFetch()
    const exporter = new OtlpHttpSpanExporter({
      otlpEndpoint: COLLECTOR_TRACES_URL,
      maxBatchSize: SMALL_BATCH_SIZE,
      maxQueueSize: SMALL_QUEUE_SIZE,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: capture.fetchFn,
    })
    expect(exporter.tracesUrl).toBe(COLLECTOR_TRACES_URL)

    const tracer = new OtlpTracer(exporter)
    const manualSpan = tracer.startSpan('manual-op')
    manualSpan.setStatus(SpanStatusCode.OK)
    manualSpan.end()
    // Calling end() or setAttribute() a second time must be idempotent no-ops.
    manualSpan.setAttribute('late', 'ignored')
    manualSpan.end()
    expect(exporter.pendingCount).toBe(1)

    // Enqueue a second span to hit maxBatchSize=2 and trigger automatic batch flush.
    const secondSpan = tracer.startSpan('auto-flush-op')
    secondSpan.end()
    await exporter.flush()
    expect(capture.requests).toHaveLength(1)
    expect(capture.requests[0]?.parsedBody.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(
      SMALL_BATCH_SIZE,
    )
    expect(
      capture.requests[0]?.parsedBody.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.status.code,
    ).toBe(OTLP_STATUS_OK)

    await exporter.shutdown()
    // Spans enqueued after shutdown are ignored.
    const afterShutdownSpan = tracer.startSpan('after-shutdown')
    afterShutdownSpan.end()
    expect(exporter.pendingCount).toBe(0)

    // Queue overflow drops oldest spans deterministically before flush.
    const boundedCapture = createCaptureFetch()
    const boundedExporter = new OtlpHttpSpanExporter({
      otlpEndpoint: COLLECTOR_BASE_URL,
      maxBatchSize: LARGE_BATCH_SIZE,
      maxQueueSize: SMALL_QUEUE_SIZE,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: boundedCapture.fetchFn,
    })
    const makeRecord = (name: string): OtlpSpanRecord => ({
      traceId: generateW3cTraceId(),
      spanId: generateW3cSpanId(),
      name,
      startTimeUnixNano: '1000',
      endTimeUnixNano: '2000',
      attributes: {},
      events: [],
      statusCode: SpanStatusCode.OK,
    })
    boundedExporter.enqueue(makeRecord('drop-me'))
    boundedExporter.enqueue(makeRecord('keep-1'))
    boundedExporter.enqueue(makeRecord('keep-2'))
    boundedExporter.enqueue(makeRecord('keep-3'))
    expect(boundedExporter.pendingCount).toBe(SMALL_QUEUE_SIZE)
    await boundedExporter.shutdown()
    const keptNames =
      boundedCapture.requests[0]?.parsedBody.resourceSpans[0]?.scopeSpans[0]?.spans.map(
        (span) => span.name,
      )
    expect(keptNames).toEqual(['keep-1', 'keep-2', 'keep-3'])

    // Transport and HTTP error failures degrade silently without ever throwing.
    const observedErrors: unknown[] = []
    const failingHttpBridge = createOtlpOtelBridge({
      otlpEndpoint: COLLECTOR_BASE_URL,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: createCaptureFetch(HTTP_STATUS_UNAVAILABLE).fetchFn,
      onExportError: (error) => {
        observedErrors.push(error)
      },
    })
    failingHttpBridge.tracer.withSpan('http-503-op', () => 'ok')
    await expect(failingHttpBridge.shutdown()).resolves.toBeUndefined()

    const networkErrorBridge = createOtlpOtelBridge({
      otlpEndpoint: COLLECTOR_BASE_URL,
      flushIntervalMs: DISABLED_TIMER_INTERVAL_MS,
      fetchFn: async () => {
        throw new Error('ECONNREFUSED')
      },
      onExportError: (error) => {
        observedErrors.push(error)
      },
    })
    networkErrorBridge.tracer.withSpan('network-fail-op', () => 'ok')
    await expect(networkErrorBridge.shutdown()).resolves.toBeUndefined()

    expect(observedErrors).toHaveLength(2)
    expect(String(observedErrors[0])).toContain(String(HTTP_STATUS_UNAVAILABLE))
    expect(String(observedErrors[1])).toContain('ECONNREFUSED')
  })

  it('preserves no-op mode when disabled and external OtelBridgeAdapter compatibility', async () => {
    const disabledBridge = createOtelBridge({
      enabled: false,
      otlpEndpoint: COLLECTOR_BASE_URL,
    })
    expect(disabledBridge.isEnabled).toBe(false)
    expect(disabledBridge.getActiveSpanContext()).toBeUndefined()
    expect(disabledBridge.tracer.withSpan('disabled-op', () => TEST_DISABLED_RESULT)).toBe(
      TEST_DISABLED_RESULT,
    )

    let isAdapterShutdown = false
    const customSpan: KernelSpan = {
      name: 'external',
      setAttribute(): void {},
      setStatus(): void {},
      recordException(): void {},
      end(): void {},
    }
    const externalBridge = createOtelBridge({
      tracer: {
        startSpan: () => customSpan,
        withSpan: (_name, cb) => runWithSpan(customSpan, cb),
        getActiveSpanContext: () => ({
          traceId: generateW3cTraceId(),
          spanId: generateW3cSpanId(),
        }),
      },
      async shutdown() {
        isAdapterShutdown = true
      },
    })
    expect(externalBridge.isEnabled).toBe(true)
    expect(externalBridge.getActiveSpanContext()).toBeDefined()
    await externalBridge.shutdown()
    expect(isAdapterShutdown).toBe(true)
  })
})
