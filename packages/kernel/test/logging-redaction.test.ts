import { describe, expect, it } from 'vitest'
import { redactConfigValue } from '../src/config/diff-tier.ts'
import { createKernel, definePlugin } from '../src/cordis-facade.ts'
import {
  createOtelBridge,
  type KernelSpan,
  runWithSpan,
  SpanStatusCode,
} from '../src/logging/otel-bridge.ts'
import { createPinoLogBridge } from '../src/logging/pino-exporter.ts'
import {
  createSecretRedactor,
  isSensitiveFieldName,
  KEY_REDACTED_MARKER,
  scrubInlineCredentials,
  VALUE_REDACTED_MARKER,
} from '../src/logging/redactor.ts'
import { createLogRingBuffer, DEFAULT_RING_BUFFER_CAPACITY } from '../src/logging/ring-buffer.ts'
import { type LogEntry, LogLevel } from '../src/logging/types.ts'

const TEST_ROOT_DIR = '/virtual/elysia-logging-test'
const TEST_SECRET = 'sk-test-secret-998877'
const TEST_LONG_SECRET = 'sk-test-secret-998877-extended'
const TEST_SHORT_WORD = 'abcde'
const TEST_BEARER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.secretpayload'
const TEST_BASIC_TOKEN = 'dXNlcjpzdXBlcnNlY3JldA=='
const TEST_DB_URL = 'postgres://user:pass@host/db'
const OVERFLOW_EXTRA_LOGS = 5
const SMALL_RING_CAPACITY = 3
const QUERY_SLICE_LIMIT = 3
const OVERFLOW_TOTAL_LOGS = DEFAULT_RING_BUFFER_CAPACITY + OVERFLOW_EXTRA_LOGS
const BUFFER_SAMPLE_SIZE = 16
const BIG_INT_SAMPLE = 9007199254740993n
const DEEP_OBJECT_LEVELS = 20
const INVALID_RING_CAPACITY = 0

function createCaptureStream(): {
  readonly lines: string[]
  readonly stream: { write(chunk: string): void; flush(cb?: () => void): void }
  readonly getFlushCount: () => number
} {
  const lines: string[] = []
  let flushCount = 0
  return {
    lines,
    stream: {
      write(chunk: string): void {
        lines.push(chunk)
      },
      flush(cb?: () => void): void {
        flushCount += 1
        cb?.()
      },
    },
    getFlushCount: () => flushCount,
  }
}

describe('SecretRedactor & Two-Layer Zero-Leak Pipeline', () => {
  it('redacts nested sensitive keys, plaintext secrets, Bearer/Basic auth, URLs, and Error stacks', async () => {
    const capture = createCaptureStream()
    const kernel = createKernel({
      rootDir: TEST_ROOT_DIR,
      logLevel: LogLevel.TRACE,
      logDestination: capture.stream,
    })

    kernel.redactor.register(TEST_SECRET)
    kernel.redactor.register(TEST_LONG_SECRET)
    // Short values (< 6 chars) must be ignored so normal words are never corrupted.
    kernel.redactor.register(TEST_SHORT_WORD)

    const leakPlugin = definePlugin({
      name: 'secret-probe-plugin',
      apply(ctx) {
        const turnLogger = ctx.logger('agent').child({
          traceId: 'trace-001',
          sessionId: 'sess-001',
          turnId: 'turn-001',
        })
        turnLogger.info(
          {
            apiKey: TEST_SECRET,
            headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
            nested: {
              dbUrl: TEST_DB_URL,
              userPassword: 'my-secret-password',
              extendedNote: `longer secret ${TEST_LONG_SECRET}`,
              benign: TEST_SHORT_WORD,
            },
          },
          'request auth Basic %s for %s',
          TEST_BASIC_TOKEN,
          TEST_DB_URL,
        )

        const failure = new Error(`upstream rejected ${TEST_SECRET} at ${TEST_DB_URL}`)
        ctx.logger('agent').error(failure)
        ctx.logger('agent').trace('trace packet %d', 1)
        ctx.logger('agent').fatal({ token: TEST_SECRET }, 'fatal panic')
      },
    })

    const mounted = kernel.root.plugin(leakPlugin)
    await mounted
    await kernel.loggerBridge.flush()

    const combinedNdjson = capture.lines.join('')
    const ringSnapshot = kernel.logBuffer.queryAfter(0)
    const combinedRingJson = JSON.stringify(ringSnapshot.items)

    for (const leakedToken of [
      TEST_SECRET,
      TEST_LONG_SECRET,
      TEST_BEARER_TOKEN,
      TEST_BASIC_TOKEN,
      'my-secret-password',
      'user:pass',
      ':pass@',
    ]) {
      expect(combinedNdjson).not.toContain(leakedToken)
      expect(combinedRingJson).not.toContain(leakedToken)
    }

    const firstRecord = ringSnapshot.items[0]
    expect(firstRecord?.scope).toBe('agent')
    expect(firstRecord?.plugin).toBe('secret-probe-plugin')
    expect(firstRecord?.traceId).toBe('trace-001')
    expect(firstRecord?.sessionId).toBe('sess-001')
    expect(firstRecord?.turnId).toBe('turn-001')
    expect(firstRecord?.fields?.apiKey).toBe(KEY_REDACTED_MARKER)
    expect((firstRecord?.fields?.headers as Record<string, unknown>)?.Authorization).toBe(
      KEY_REDACTED_MARKER,
    )
    expect((firstRecord?.fields?.nested as Record<string, unknown>)?.dbUrl).toBe(
      `postgres://user:${VALUE_REDACTED_MARKER}@host/db`,
    )
    expect((firstRecord?.fields?.nested as Record<string, unknown>)?.benign).toBe(TEST_SHORT_WORD)
    expect(firstRecord?.message).toContain(`Basic ${VALUE_REDACTED_MARKER}`)

    const parsedNdjsonLines = capture.lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    )
    expect(parsedNdjsonLines.some((line) => line.scope === 'agent' && line.seq === 1)).toBe(true)
    expect(ringSnapshot.items.map((item) => item.level)).toEqual([
      LogLevel.INFO,
      LogLevel.ERROR,
      LogLevel.TRACE,
      LogLevel.FATAL,
    ])
    expect(capture.getFlushCount()).toBe(1)

    await mounted.dispose()
  })

  it('redacts unregistered sensitive keys inside printf %o and trailing object arguments', async () => {
    const capture = createCaptureStream()
    const kernel = createKernel({
      rootDir: TEST_ROOT_DIR,
      logLevel: LogLevel.INFO,
      logDestination: capture.stream,
    })

    const unregisteredApiKey = 'unreg-api-key-alpha'
    const unregisteredPassword = 'unreg-password-beta'
    const unregisteredToken = 'unreg-token-gamma'
    const unregisteredNestedSecret = 'unreg-nested-delta'
    const unregisteredAuth = 'unreg-auth-epsilon'

    kernel.root.logger('printf-probe').info('payload %o', {
      apiKey: unregisteredApiKey,
      password: unregisteredPassword,
      safeField: 'visible',
    })
    kernel.root.logger('printf-probe').info('request failed', {
      token: unregisteredToken,
      nested: { clientSecret: unregisteredNestedSecret },
    })
    kernel.root.logger('printf-probe').info({ status: 'degraded' }, 'with trailing', {
      authorization: unregisteredAuth,
    })
    await kernel.loggerBridge.flush()

    const combinedNdjson = capture.lines.join('')
    const ringItems = kernel.logBuffer.queryAfter(0).items
    const combinedRingJson = JSON.stringify(ringItems)

    for (const leaked of [
      unregisteredApiKey,
      unregisteredPassword,
      unregisteredToken,
      unregisteredNestedSecret,
      unregisteredAuth,
    ]) {
      expect(combinedNdjson).not.toContain(leaked)
      expect(combinedRingJson).not.toContain(leaked)
    }

    expect(ringItems[0]?.message).toContain(KEY_REDACTED_MARKER)
    expect(ringItems[0]?.message).toContain('"safeField":"visible"')
    expect(ringItems[1]?.message).toContain(KEY_REDACTED_MARKER)
    expect(ringItems[2]?.message).toContain(KEY_REDACTED_MARKER)
  })

  it('replaces active secret sets cleanly and safely redacts circular/special values', () => {
    const customVaultSecret = 'vault-token-alpha-998877'
    const redactor = createSecretRedactor([customVaultSecret])
    expect(redactor.redactString(`key=${customVaultSecret}`)).toBe(`key=${VALUE_REDACTED_MARKER}`)
    expect(isSensitiveFieldName('x_api_key')).toBe(true)
    expect(isSensitiveFieldName('clientCredential')).toBe(true)
    expect(isSensitiveFieldName('displayName')).toBe(false)

    const replacementSecret = 'vault-token-beta-999111'
    redactor.replaceAll([replacementSecret])
    expect(redactor.redactString(customVaultSecret)).toBe(customVaultSecret)
    expect(redactor.redactString(replacementSecret)).toBe(VALUE_REDACTED_MARKER)
    // Inline provider API keys (sk-*) remain unconditionally redacted even when not registered.
    expect(redactor.redactString(TEST_SECRET)).toBe(VALUE_REDACTED_MARKER)

    const sharedNode = { label: `shared ${replacementSecret}` }
    const circularPayload: Record<string, unknown> = {
      firstRef: sharedNode,
      secondRef: sharedNode,
      binary: Buffer.alloc(BUFFER_SAMPLE_SIZE),
      count: BIG_INT_SAMPLE,
      tags: new Set([`tag:${replacementSecret}`]),
      secretMap: new Map<string, string>([['raw', 'hidden']]),
      metadataMap: new Map<string, string>([
        ['privateKey', 'raw-key'],
        ['safe', `val:${replacementSecret}`],
      ]),
    }
    circularPayload.self = circularPayload

    let deepHead: Record<string, unknown> = { leaf: replacementSecret }
    for (let depth = 0; depth < DEEP_OBJECT_LEVELS; depth += 1) {
      deepHead = { next: deepHead }
    }
    circularPayload.deep = deepHead

    const redacted = redactor.redactValue(circularPayload) as Record<string, unknown>
    expect(redacted.self).toBe('[Circular]')
    expect(redacted.firstRef).toEqual({ label: `shared ${VALUE_REDACTED_MARKER}` })
    expect(redacted.secondRef).toEqual({ label: `shared ${VALUE_REDACTED_MARKER}` })
    expect(redacted.binary).toBe(`[Buffer(${String(BUFFER_SAMPLE_SIZE)} bytes)]`)
    expect(redacted.count).toBe(`${BIG_INT_SAMPLE.toString()}n`)
    expect(redacted.tags).toEqual([`tag:${VALUE_REDACTED_MARKER}`])
    expect(redacted.secretMap).toBe(KEY_REDACTED_MARKER)
    expect(redacted.metadataMap).toEqual({
      privateKey: KEY_REDACTED_MARKER,
      safe: `val:${VALUE_REDACTED_MARKER}`,
    })
    expect(JSON.stringify(redacted)).toContain('[MaxDepth]')
    expect(JSON.stringify(redacted)).not.toContain(replacementSecret)
  })

  it('degrades gracefully when Pino sink throws and updates level dynamically via setLevel', () => {
    const redactor = createSecretRedactor()
    const ringBuffer = createLogRingBuffer(SMALL_RING_CAPACITY)
    const exportErrors: unknown[] = []

    const bridge = createPinoLogBridge({
      level: LogLevel.WARN,
      redactor,
      ringBuffer,
      destination: {
        write(): void {
          throw new Error('ENOSPC: disk full')
        },
      },
      onExportError(error): void {
        exportErrors.push(error)
      },
    })

    expect(bridge.getLevel()).toBe(LogLevel.WARN)
    expect(
      bridge.emit({ level: LogLevel.INFO, scope: 'test', args: ['suppressed'] }),
    ).toBeUndefined()

    const warnRecord = bridge.emit({ level: LogLevel.WARN, scope: 'test', args: ['disk warning'] })
    expect(warnRecord?.message).toBe('disk warning')
    expect(exportErrors).toHaveLength(1)
    expect(ringBuffer.queryAfter(0).items).toHaveLength(1)

    bridge.setLevel(LogLevel.DEBUG)
    expect(bridge.getLevel()).toBe(LogLevel.DEBUG)
    const debugRecord = bridge.emit({ level: LogLevel.DEBUG, scope: 'test', args: ['now visible'] })
    expect(debugRecord?.level).toBe(LogLevel.DEBUG)
  })

  it('prevents short numeric/alphanumeric secrets from corrupting longer IDs while redacting standalone secrets and long tokens', () => {
    const shortNumericPin = '654321'
    const shortAlphaCode = 'ab12cd34'
    const highEntropyToken = 'sk-high-entropy-token-99887766'
    const longAlphanumericToken = 'a1b2c3d4e5f67890'
    const redactor = createSecretRedactor([
      shortNumericPin,
      shortAlphaCode,
      highEntropyToken,
      longAlphanumericToken,
    ])

    // Short numeric secret must never corrupt longer numeric or alphanumeric identifiers.
    expect(redactor.redactString('user_id=65432199')).toBe('user_id=65432199')
    expect(redactor.redactString('order_id=99654321')).toBe('order_id=99654321')
    expect(redactor.redactString('trace=abc654321xyz')).toBe('trace=abc654321xyz')
    expect(redactor.redactString('session=ab12cd3499')).toBe('session=ab12cd3499')

    // Standalone / non-alphanumeric-bounded short secrets are still 100% redacted.
    expect(redactor.redactString('654321')).toBe(VALUE_REDACTED_MARKER)
    expect(redactor.redactString('pin=654321, user_id=65432199')).toBe(
      `pin=${VALUE_REDACTED_MARKER}, user_id=65432199`,
    )
    expect(redactor.redactString('{"code":"ab12cd34","next":"ab12cd345"}')).toBe(
      `{"code":"${VALUE_REDACTED_MARKER}","next":"ab12cd345"}`,
    )

    // High-entropy and >=12-char tokens remain 100% redacted even when concatenated.
    expect(redactor.redactString(`prefix${highEntropyToken}suffix`)).toBe(
      `prefix${VALUE_REDACTED_MARKER}suffix`,
    )
    expect(redactor.redactString(`tok=${longAlphanumericToken}tail`)).toBe(
      `tok=${VALUE_REDACTED_MARKER}tail`,
    )

    // URL scrubber does not corrupt JSON strings containing host:port followed by an email field.
    const benignJson = '{"url":"https://api.internal:8443","contact":"ops@example.com"}'
    expect(redactor.redactString(benignJson)).toBe(benignJson)
    expect(redactor.redactString('redis://:myRedisPass@cache.internal:6379/0')).toBe(
      `redis://:${VALUE_REDACTED_MARKER}@cache.internal:6379/0`,
    )
  })
})

describe('LogRingBuffer (1000-entry circular window & cursor replay)', () => {
  it('retains the latest 1000 entries, reports expired cursors accurately, and isolates subscribers', () => {
    const buffer = createLogRingBuffer()
    expect(buffer.capacity).toBe(DEFAULT_RING_BUFFER_CAPACITY)
    expect(buffer.queryAfter(0)).toEqual({ items: [], latestSeq: 0, expired: false })

    const liveReceived: LogEntry[] = []
    const unsubscribeGood = buffer.subscribe((entry) => {
      liveReceived.push(entry)
    })
    const unsubscribeBad = buffer.subscribe(() => {
      throw new Error('broken websocket subscriber')
    })

    for (let index = 1; index <= OVERFLOW_TOTAL_LOGS; index += 1) {
      buffer.push({
        timestamp: index,
        level: LogLevel.INFO,
        scope: 'ring-test',
        message: `msg-${String(index)}`,
      })
    }

    expect(liveReceived).toHaveLength(OVERFLOW_TOTAL_LOGS)
    unsubscribeGood()
    unsubscribeBad()

    // Initial screen fetch with afterSeq=0 returns all 1000 retained records (seq 6..1005).
    const initial = buffer.queryAfter(0)
    expect(initial.expired).toBe(false)
    expect(initial.latestSeq).toBe(OVERFLOW_TOTAL_LOGS)
    expect(initial.items).toHaveLength(DEFAULT_RING_BUFFER_CAPACITY)
    expect(initial.items[0]?.seq).toBe(OVERFLOW_EXTRA_LOGS + 1)
    expect(initial.items[initial.items.length - 1]?.seq).toBe(OVERFLOW_TOTAL_LOGS)

    // Exact boundary cursor (afterSeq=5 -> next expected seq=6 is still retained): no gap.
    const boundary = buffer.queryAfter(OVERFLOW_EXTRA_LOGS)
    expect(boundary.expired).toBe(false)
    expect(boundary.items).toHaveLength(DEFAULT_RING_BUFFER_CAPACITY)

    // Stale cursor (afterSeq=4 -> seq 5 was evicted): expired=true.
    const stale = buffer.queryAfter(OVERFLOW_EXTRA_LOGS - 1)
    expect(stale.expired).toBe(true)
    expect(stale.items[0]?.seq).toBe(OVERFLOW_EXTRA_LOGS + 1)

    // Limited incremental slice.
    const incremental = buffer.queryAfter(DEFAULT_RING_BUFFER_CAPACITY, QUERY_SLICE_LIMIT)
    expect(incremental.expired).toBe(false)
    expect(incremental.items.map((item) => item.seq)).toEqual([
      DEFAULT_RING_BUFFER_CAPACITY + 1,
      DEFAULT_RING_BUFFER_CAPACITY + 2,
      DEFAULT_RING_BUFFER_CAPACITY + QUERY_SLICE_LIMIT,
    ])

    // Up-to-date cursor returns empty list without expiration.
    expect(buffer.queryAfter(OVERFLOW_TOTAL_LOGS)).toEqual({
      items: [],
      latestSeq: OVERFLOW_TOTAL_LOGS,
      expired: false,
    })

    expect(() => createLogRingBuffer(INVALID_RING_CAPACITY)).toThrow(RangeError)
  })
})

describe('OtelBridge Seam & Active Span Log Correlation', () => {
  it('provides a zero-overhead no-op bridge by default and injects custom span context when enabled', async () => {
    const noopBridge = createOtelBridge()
    expect(noopBridge.isEnabled).toBe(false)
    expect(noopBridge.getActiveSpanContext()).toBeUndefined()
    expect(noopBridge.tracer.withSpan('op', () => 'ok')).toBe('ok')
    await noopBridge.flush()
    await noopBridge.shutdown()

    const recordedEvents: string[] = []
    const createMockSpan = (name: string): KernelSpan => ({
      name,
      setAttribute(key, value) {
        recordedEvents.push(`attr:${key}=${String(value)}`)
      },
      setStatus(code) {
        recordedEvents.push(`status:${code}`)
      },
      recordException() {
        recordedEvents.push('exception')
      },
      end() {
        recordedEvents.push(`end:${name}`)
      },
    })

    let isFlushed = false
    const customBridge = createOtelBridge({
      tracer: {
        startSpan: createMockSpan,
        withSpan(name, callback) {
          return runWithSpan(createMockSpan(name), callback)
        },
        getActiveSpanContext() {
          return { traceId: 'otel-trace-abc', spanId: 'otel-span-123' }
        },
      },
      async flush() {
        isFlushed = true
      },
    })

    expect(customBridge.isEnabled).toBe(true)
    const asyncValue = await customBridge.tracer.withSpan('async-op', async (span) => {
      span.setAttribute('step', 1)
      return 'done'
    })
    expect(asyncValue).toBe('done')

    await expect(
      customBridge.tracer.withSpan('failing-op', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')

    expect(recordedEvents).toEqual([
      'attr:step=1',
      `status:${SpanStatusCode.OK}`,
      'end:async-op',
      'exception',
      `status:${SpanStatusCode.ERROR}`,
      'end:failing-op',
    ])

    const capture = createCaptureStream()
    const kernel = createKernel({
      rootDir: TEST_ROOT_DIR,
      logLevel: LogLevel.INFO,
      logDestination: capture.stream,
      otelBridge: customBridge,
    })
    kernel.root.logger('otel-test').info('correlated record')
    const entry = kernel.logBuffer.queryAfter(0).items[0]
    expect(entry?.traceId).toBe('otel-trace-abc')
    expect(entry?.spanId).toBe('otel-span-123')

    await kernel.loggerBridge.flush()
    expect(isFlushed).toBe(true)
  })

  it('unifies Bearer scrubbing across redactor and config diff-tier and masks 15-char alphabetic tokens (KM4-N9 / DB5-N6)', () => {
    const alphaToken = 'abcdefghijklmno'
    const logScrubbed = scrubInlineCredentials(`Header: Bearer ${alphaToken}`)
    const configScrubbed = redactConfigValue(`Header: Bearer ${alphaToken}`, ['runtime', 'note'])
    expect(logScrubbed).toBe('Header: Bearer ***')
    expect(configScrubbed).toBe('Header: Bearer ***')

    // Plain English prose following "Bearer" must remain intact in both paths.
    expect(scrubInlineCredentials('Supports Bearer authentication header')).toBe(
      'Supports Bearer authentication header',
    )
    expect(redactConfigValue('Supports Bearer authentication header', ['runtime', 'note'])).toBe(
      'Supports Bearer authentication header',
    )

    // R6-N11: verify 7/8/12-char pure-alpha boundaries and RFC 6750 ASCII charset (CJK prose preserved).
    expect(scrubInlineCredentials('Bearer abcdefg')).toBe('Bearer abcdefg')
    expect(scrubInlineCredentials('Bearer abcdefgh')).toBe('Bearer ***')
    expect(scrubInlineCredentials('Bearer abcdefghijkl')).toBe('Bearer ***')
    expect(scrubInlineCredentials('需要 Bearer 令牌鉴权才能访问')).toBe(
      '需要 Bearer 令牌鉴权才能访问',
    )
    expect(scrubInlineCredentials('请求失败：Bearer abc12345，已拒绝')).toBe(
      '请求失败：Bearer ***，已拒绝',
    )
    expect(scrubInlineCredentials('Header: Bearer eyJ0eXAi.abc_123~+/= done')).toBe(
      'Header: Bearer *** done',
    )
  })
})
