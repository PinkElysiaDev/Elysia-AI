import { describe, expect, it } from 'vitest'
import {
  buildProtocolHttpRequest,
  type CompiledProtocol,
  CompleteSseGuard,
  classifyHttpStatus,
  computeFetchRequestFingerprint,
  createDefaultLimits,
  DEFAULT_DENIED_IP_RANGES,
  DEFAULT_STREAM_IDLE_MS,
  type DiscoveredModel,
  decodeUpstreamHttpFailure,
  discoverSourceModels,
  ErrorClass,
  expandOperationPath,
  type FetchLike,
  GatewayError,
  getErrorClassHttpStatus,
  IncompleteSseError,
  IssueCode,
  isDeniedIpAddress,
  isRetryableErrorClass,
  MAX_STREAM_IDLE_MS,
  ProtocolError,
  type ProtocolOperationSpec,
  ProtocolTransport,
  parseRawJsonValue,
  parseRetryAfterHeaderMs,
  readBoundedBody,
  readProtocolFrames,
  resolveStreamIdleMs,
  resolveTargetUrl,
  StreamIdleError,
  StreamIdlePhase,
  sanitizeTransportError,
  validateOutboundBaseUrl,
} from '../src/index.ts'

const ENCODER = new TextEncoder()
const PUBLIC_TEST_IP = '93.184.216.34'
const EXAMPLE_BASE_URL = 'https://api.example.com'
const SHORT_IDLE_TIMEOUT_MS = 25
const OVERSIZED_FRAME_LIMIT_BYTES = 32
const OVERSIZED_PAYLOAD_LENGTH = 64

async function resolvePublicTestIp(): Promise<readonly string[]> {
  return [PUBLIC_TEST_IP]
}

function createTestTransport(fetchImpl: FetchLike): ProtocolTransport {
  return new ProtocolTransport({
    lookupAddresses: resolvePublicTestIp,
    fetch: fetchImpl,
  })
}

function makeOperation(overrides: Partial<ProtocolOperationSpec> = {}): ProtocolOperationSpec {
  return {
    kind: 'generate',
    method: 'POST',
    path: '/v1/chat/completions',
    transport: 'sse',
    auth: {
      location: 'header',
      name: 'Authorization',
      prefix: 'Bearer ',
    },
    framing: {
      done: ['[DONE]'],
    },
    ...overrides,
  }
}

function makeModelsOperation(
  overrides: Partial<ProtocolOperationSpec> = {},
): ProtocolOperationSpec {
  return {
    kind: 'models',
    method: 'GET',
    path: '/v1/models',
    transport: 'json',
    auth: {
      location: 'header',
      name: 'Authorization',
      prefix: 'Bearer ',
    },
    models: {
      cursorParameter: 'after_id',
    },
    ...overrides,
  }
}

function makeByteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      const chunk = chunks[index]
      index += 1
      if (chunk !== undefined) {
        controller.enqueue(chunk)
      }
    },
  })
}

function makeStringStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return makeByteStream(chunks.map((chunk) => ENCODER.encode(chunk)))
}

function makeMockCompiledForModels(
  definitionId: string,
  operation: ProtocolOperationSpec,
  decodePage?: (wire: { raw: string }) => { models: DiscoveredModel[]; next?: string },
): CompiledProtocol {
  const limits = createDefaultLimits()
  const mock = {
    getIdentity: () => ({
      family: 'openai',
      wireVersion: '1',
      definitionId,
      revision: '1',
    }),
    getLimits: () => limits,
    getOperations: () => ({ list_models: operation }),
    getOperation: (name: string) => (name === 'list_models' ? operation : undefined),
    decodeModelPage: (_opName: string, wire: { raw: string }) => {
      if (decodePage !== undefined) {
        return decodePage(wire)
      }
      const parsed = JSON.parse(wire.raw) as {
        data: Array<{ id: string; max_tokens?: number }>
        has_more?: boolean
        last_id?: string
      }
      return {
        models: parsed.data.map((item) => ({
          id: item.id,
          maxTokens: item.max_tokens,
        })),
        next: parsed.has_more ? parsed.last_id : undefined,
      }
    },
    decodeHttpFailure: (status: number, wire: { raw: string }) => {
      let errorNode = parseRawJsonValue(wire.raw)
      try {
        const parsed = JSON.parse(wire.raw) as { error?: unknown }
        if (parsed.error !== undefined) {
          errorNode = parseRawJsonValue(JSON.stringify(parsed.error))
        }
      } catch {
        errorNode = parseRawJsonValue(JSON.stringify({ message: wire.raw, status }))
      }
      return {
        schemaVersion: '2',
        source: mock.getIdentity(),
        status: parseRawJsonValue('"failed"'),
        content: [],
        error: errorNode,
      }
    },
  }
  return mock as unknown as CompiledProtocol
}

describe('URL resolution and HTTP request builder', () => {
  it('expands {param} path templates with escaping and does not deduplicate /v1', () => {
    const operation = makeOperation({
      path: '/v1beta/models/{model}:streamGenerateContent',
    })
    const expanded = expandOperationPath(operation.path, { model: 'gemini/2.5 pro' })
    expect(expanded).toBe('/v1beta/models/gemini%2F2.5%20pro:streamGenerateContent')

    const resolved = resolveTargetUrl('https://api.example.com/v1beta', operation, {
      model: 'gemini-2.5-pro',
    })
    expect(resolved.toString()).toBe(
      'https://api.example.com/v1beta/v1beta/models/gemini-2.5-pro:streamGenerateContent',
    )
  })

  it('supports trailing-slash verbatim mode without appending operation.path', () => {
    const operation = makeOperation({ path: '/v1/chat/completions' })
    expect(resolveTargetUrl('https://proxy.example/custom/chat/', operation).toString()).toBe(
      'https://proxy.example/custom/chat',
    )
    expect(resolveTargetUrl('https://example.com/', operation).toString()).toBe(
      'https://example.com/',
    )
    expect(resolveTargetUrl('  https://proxy.example/a/b///  ', operation).toString()).toBe(
      'https://proxy.example/a/b',
    )
  })

  it('rejects empty, non-http(s), embedded userinfo, and invalid operation paths', () => {
    const operation = makeOperation({ path: '/v1/chat/completions' })
    expect(() => resolveTargetUrl('   ', operation)).toThrow()
    expect(() => resolveTargetUrl('ftp://example.com', operation)).toThrow()
    expect(() => resolveTargetUrl('https://user:pass@example.com', operation)).toThrow()
    expect(() => resolveTargetUrl('https://@example.com', operation)).toThrow()
    expect(() => expandOperationPath('/v1/{missing}/chat', {})).toThrow()
    expect(() => expandOperationPath('//evil.example/chat')).toThrow()
    expect(() => expandOperationPath('/v1\\evil')).toThrow()
    expect(() => expandOperationPath('/v1/chat#frag')).toThrow()
    expect(() => expandOperationPath('v1/chat')).toThrow()
  })

  it('builds headers, merges query auth, and blocks CRLF and protected overrides', () => {
    const queryOperation = makeOperation({
      transport: 'json',
      method: 'POST',
      query: { alt: 'json' },
      headers: { 'X-Custom-Op': 'ok' },
      auth: { location: 'query', name: 'key', prefix: '' },
    })
    const built = buildProtocolHttpRequest({
      baseUrl: 'https://generativelanguage.googleapis.com',
      credential: 'secret-key',
      operation: queryOperation,
      body: '{"ok":true}',
      extraHeaders: { 'X-Trace-Id': 'trace-1' },
      extraQuery: { extra: 'yes' },
    })
    expect(built.headers['Content-Type']).toBe('application/json')
    expect(built.headers.Accept).toBe('application/json')
    expect(built.headers['X-Custom-Op']).toBe('ok')
    expect(built.headers['X-Trace-Id']).toBe('trace-1')
    expect(built.url).toContain('alt=json')
    expect(built.url).toContain('extra=yes')
    expect(built.url).toContain('key=secret-key')

    const headerOperation = makeOperation({
      auth: { location: 'header', name: 'x-api-key', prefix: '' },
    })
    const requestWithoutBody = buildProtocolHttpRequest({
      baseUrl: EXAMPLE_BASE_URL,
      credential: 'k1',
      operation: headerOperation,
    })
    expect(requestWithoutBody.headers['Content-Type']).toBeUndefined()
    expect(requestWithoutBody.headers.Accept).toBe('text/event-stream')
    expect(requestWithoutBody.headers['x-api-key']).toBe('k1')

    expect(() =>
      buildProtocolHttpRequest({
        baseUrl: EXAMPLE_BASE_URL,
        credential: 'bad\r\nInjected: yes',
        operation: headerOperation,
      }),
    ).toThrow(/line break/)
    expect(() =>
      buildProtocolHttpRequest({
        baseUrl: EXAMPLE_BASE_URL,
        credential: 'k1',
        operation: headerOperation,
        extraHeaders: { Authorization: 'Bearer hijack' },
      }),
    ).toThrow(/protected/)
    expect(() =>
      buildProtocolHttpRequest({
        baseUrl: EXAMPLE_BASE_URL,
        credential: 'k1',
        operation: headerOperation,
        extraHeaders: { 'X-Api-Key': 'override' },
      }),
    ).toThrow(/protected/)
    expect(() =>
      buildProtocolHttpRequest({
        baseUrl: 'https://generativelanguage.googleapis.com',
        credential: 'k1',
        operation: queryOperation,
        extraQuery: { key: 'override' },
      }),
    ).toThrow(/auth parameter/)
  })
})

describe('SSRF IP CIDR matching and outbound base URL validation', () => {
  it('blocks loopback, private, metadata, and IPv6-embedded IPv4 bypass addresses', () => {
    expect(DEFAULT_DENIED_IP_RANGES.length).toBeGreaterThanOrEqual(18)
    const denied = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.5',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.10',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '2002:7f00:0001::',
      '2001:0000:4136:e378:8000:63bf:5601:5601',
      '::127.0.0.1',
      '::ffff:0:127.0.0.1',
      'not-an-ip',
    ]
    for (const ip of denied) {
      expect(isDeniedIpAddress(ip), `expected ${ip} to be denied`).toBe(true)
    }

    expect(isDeniedIpAddress('1.1.1.1')).toBe(false)
    expect(isDeniedIpAddress('8.8.8.8')).toBe(false)
    expect(isDeniedIpAddress('2606:4700:4700::1111')).toBe(false)
  })

  it('honors canAllowLoopback while still blocking cloud metadata and RFC1918', async () => {
    expect(isDeniedIpAddress('127.0.0.1', undefined, { canAllowLoopback: true })).toBe(false)
    expect(isDeniedIpAddress('::1', undefined, { canAllowLoopback: true })).toBe(false)
    expect(isDeniedIpAddress('::ffff:127.0.0.1', undefined, { canAllowLoopback: true })).toBe(false)
    expect(isDeniedIpAddress('169.254.169.254', undefined, { canAllowLoopback: true })).toBe(true)
    expect(isDeniedIpAddress('::ffff:169.254.169.254', undefined, { canAllowLoopback: true })).toBe(
      true,
    )
    expect(isDeniedIpAddress('10.0.0.5', undefined, { canAllowLoopback: true })).toBe(true)

    await expect(
      validateOutboundBaseUrl('http://127.0.0.1:8080', { canAllowLoopback: true }),
    ).resolves.toBeUndefined()
    await expect(
      validateOutboundBaseUrl('http://169.254.169.254', { canAllowLoopback: true }),
    ).rejects.toThrow(/deny list/)
    await expect(
      validateOutboundBaseUrl('https://evil.example', {
        lookupAddresses: async () => ['192.168.1.2'],
      }),
    ).rejects.toThrow(/deny list/)
    await expect(
      validateOutboundBaseUrl('https://good.example', {
        lookupAddresses: resolvePublicTestIp,
      }),
    ).resolves.toBeUndefined()
  })
})

describe('8-class error taxonomy, Retry-After, and URL secret scrubbing', () => {
  it('classifies HTTP statuses and enforces retryability rules', () => {
    expect(DEFAULT_STREAM_IDLE_MS).toBe(600_000)
    expect(MAX_STREAM_IDLE_MS).toBe(3_600_000)
    expect(resolveStreamIdleMs(5000, undefined)).toBe(5000)
    expect(resolveStreamIdleMs(5000, 9_999_999)).toBe(MAX_STREAM_IDLE_MS)

    expect(classifyHttpStatus(400)).toBe(ErrorClass.INVALID_REQUEST)
    expect(classifyHttpStatus(401)).toBe(ErrorClass.AUTHENTICATION)
    expect(classifyHttpStatus(403)).toBe(ErrorClass.PERMISSION)
    expect(classifyHttpStatus(404)).toBe(ErrorClass.MODEL_NOT_FOUND)
    expect(classifyHttpStatus(429)).toBe(ErrorClass.RATE_LIMIT)
    expect(classifyHttpStatus(503)).toBe(ErrorClass.OVERLOADED)
    expect(classifyHttpStatus(529)).toBe(ErrorClass.OVERLOADED)
    expect(classifyHttpStatus(502)).toBe(ErrorClass.UPSTREAM)
    expect(getErrorClassHttpStatus(ErrorClass.SERVER)).toBe(500)

    expect(isRetryableErrorClass(429, ErrorClass.RATE_LIMIT)).toBe(true)
    expect(isRetryableErrorClass(500, ErrorClass.UPSTREAM)).toBe(true)
    expect(isRetryableErrorClass(502, ErrorClass.UPSTREAM)).toBe(true)
    expect(isRetryableErrorClass(503, ErrorClass.OVERLOADED)).toBe(true)
    expect(isRetryableErrorClass(504, ErrorClass.UPSTREAM)).toBe(true)
    expect(isRetryableErrorClass(529, ErrorClass.OVERLOADED)).toBe(true)
    expect(isRetryableErrorClass(429, ErrorClass.AUTHENTICATION)).toBe(false)
    expect(isRetryableErrorClass(503, ErrorClass.PERMISSION)).toBe(false)
    expect(isRetryableErrorClass(500, ErrorClass.MODEL_NOT_FOUND)).toBe(false)
    expect(isRetryableErrorClass(500, ErrorClass.INVALID_REQUEST)).toBe(false)
  })

  it('parses Retry-After headers and decodes upstream HTTP failures', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0)
    expect(parseRetryAfterHeaderMs('2.5', now)).toBe(2500)
    expect(parseRetryAfterHeaderMs(new Date(now + 4000).toUTCString(), now)).toBe(4000)
    expect(parseRetryAfterHeaderMs('-5', now)).toBeUndefined()
    expect(parseRetryAfterHeaderMs('garbage', now)).toBeUndefined()

    const compiled = makeMockCompiledForModels('openai-chat', makeModelsOperation())
    const gatewayError = decodeUpstreamHttpFailure(
      compiled,
      429,
      JSON.stringify({
        error: { message: 'rate limit hit', code: 'rate_limit_exceeded', param: 'model' },
      }),
      new Headers({ 'Retry-After': '3' }),
    )
    expect(gatewayError).toBeInstanceOf(GatewayError)
    expect(gatewayError.errorClass).toBe(ErrorClass.RATE_LIMIT)
    expect(gatewayError.status).toBe(429)
    expect(gatewayError.effectiveStatus()).toBe(429)
    expect(gatewayError.message).toBe('rate limit hit')
    expect(gatewayError.code).toBe('rate_limit_exceeded')
    expect(gatewayError.param).toBe('model')
    expect(gatewayError.retryAfterMs).toBe(3000)
    expect(gatewayError.isRetryable).toBe(true)
  })

  it('scrubs query strings, fragments, and userinfo from transport errors and causes', () => {
    const cleanCause = new Error('socket hang up')
    const cleanError = new Error('fetch failed', { cause: cleanCause })
    expect(sanitizeTransportError(cleanError)).toBe(cleanError)

    const raw = new Error(
      'fetch failed for https://alice:secret@api.example.com/v1/models?key=super-secret#frag',
      { cause: new Error('dial https://bob:pw@api.example.com/v1?token=leak') },
    )
    const sanitized = sanitizeTransportError(raw)
    expect(sanitized.message).toContain('https://api.example.com/v1/models')
    expect(sanitized.message).not.toContain('super-secret')
    expect(sanitized.message).not.toContain('alice')
    expect(sanitized.message).not.toContain('frag')
    expect((sanitized.cause as Error).message).toContain('https://api.example.com/v1')
    expect((sanitized.cause as Error).message).not.toContain('leak')
    expect((sanitized.cause as Error).message).not.toContain('bob')
  })
})

describe('ProtocolTransport redirect blocking and 2-phase idle timeout', () => {
  it('enforces redirect: manual and rejects 302 redirects without leaking credentials', async () => {
    let observedRedirect: RequestInit['redirect']
    const transport = createTestTransport(async (_url, init) => {
      observedRedirect = init.redirect
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal' },
      })
    })

    await expect(
      transport.sendJsonRequest({
        baseUrl: EXAMPLE_BASE_URL,
        credential: 'sk-secret',
        operation: makeModelsOperation(),
      }),
    ).rejects.toMatchObject({
      errorClass: ErrorClass.UPSTREAM,
      status: 302,
      isRetryable: false,
    })
    expect(observedRedirect).toBe('manual')

    await expect(readBoundedBody(makeStringStream(['12345', '67890']), 6)).rejects.toMatchObject({
      errorClass: ErrorClass.UPSTREAM,
      status: 502,
      isRetryable: false,
    })
  })

  it('triggers StreamIdleError in awaiting_response and reading_body phases', async () => {
    const awaitingTransport = createTestTransport(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason)
          })
        }),
    )

    let awaitingError: unknown
    try {
      await awaitingTransport.openStreamRequest({
        baseUrl: EXAMPLE_BASE_URL,
        credential: 'sk-test',
        operation: makeOperation(),
        idleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
      })
    } catch (error) {
      awaitingError = error
    }
    expect(awaitingError).toBeInstanceOf(StreamIdleError)
    expect((awaitingError as StreamIdleError).phase).toBe(StreamIdlePhase.AWAITING_RESPONSE)

    const stalledBody = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueue or close to simulate body stall.
      },
    })
    const readingTransport = createTestTransport(
      async () => new Response(stalledBody, { status: 200 }),
    )

    const opened = await readingTransport.openStreamRequest({
      baseUrl: EXAMPLE_BASE_URL,
      credential: 'sk-test',
      operation: makeOperation(),
      idleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
    })
    await expect(opened.body.getReader().read()).rejects.toMatchObject({
      name: 'StreamIdleError',
      phase: StreamIdlePhase.READING_BODY,
    })
    opened.close()
  })
})

describe('SSE and NDJSON framing with 4-byte EOF guard', () => {
  it('handles split multi-byte UTF-8 chunks, CRLF/LF framing, event metadata, and late usage before [DONE]', async () => {
    const wire = [
      'id: evt-1\r\n',
      'event: message\r\n',
      'data: {"text":"你好🎉"}\r\n',
      '\r\n',
      'data: {"usage":{"total":42}}\n',
      '\n',
      'data: [DONE]\n',
      '\n',
      'data: {"shouldNotAppear":true}\n\n',
    ].join('')
    const fullBytes = ENCODER.encode(wire)
    const oneByteChunks: Uint8Array[] = []
    for (let index = 0; index < fullBytes.byteLength; index += 1) {
      oneByteChunks.push(fullBytes.subarray(index, index + 1))
    }

    const received: Array<{ raw: string; eventName: string; eventId: string }> = []
    await readProtocolFrames(
      makeByteStream(oneByteChunks),
      makeOperation(),
      createDefaultLimits(),
      (frame, context) => {
        received.push({ raw: frame.raw, ...context })
      },
    )

    expect(received).toEqual([
      { raw: '{"text":"你好🎉"}', eventName: 'message', eventId: 'evt-1' },
      { raw: '{"usage":{"total":42}}', eventName: '', eventId: 'evt-1' },
    ])
  })

  it('rejects truncated SSE streams missing a trailing blank line via CompleteSseGuard', async () => {
    const guard = new CompleteSseGuard()
    guard.push(ENCODER.encode('data: {"a":1}\n'))
    expect(guard.hasCompleteEnding()).toBe(false)

    guard.push(ENCODER.encode('\n'))
    expect(guard.hasCompleteEnding()).toBe(true)

    await expect(
      readProtocolFrames(
        makeStringStream(['data: {"delta":"hi"}\n']),
        makeOperation(),
        createDefaultLimits(),
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(IncompleteSseError)

    await expect(
      readProtocolFrames(
        makeStringStream(['data: {"delta":"hi"}\r\n']),
        makeOperation(),
        createDefaultLimits(),
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(IncompleteSseError)
  })

  it('enforces bufferBytes limit on oversized SSE frames and parses NDJSON', async () => {
    const limits = { ...createDefaultLimits(), bufferBytes: OVERSIZED_FRAME_LIMIT_BYTES }
    await expect(
      readProtocolFrames(
        makeStringStream([`data: {"x":"${'a'.repeat(OVERSIZED_PAYLOAD_LENGTH)}"}\n\n`]),
        makeOperation(),
        limits,
        () => undefined,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ProtocolError &&
        error.issues.some((issue) => issue.code === IssueCode.LIMIT_EXCEEDED),
    )

    const ndjsonFrames: string[] = []
    await readProtocolFrames(
      makeStringStream(['\n  \n{"step":1}\r\n', '{"step":2}']),
      makeOperation({ transport: 'ndjson', framing: {} }),
      createDefaultLimits(),
      (frame) => {
        ndjsonFrames.push(frame.raw)
      },
    )
    expect(ndjsonFrames).toEqual(['{"step":1}', '{"step":2}'])
  })
})

describe('Multi-target deduped model discovery engine', () => {
  it('singleflight-deduplicates identical GET /v1/models calls across Chat and Responses', async () => {
    const operation = makeModelsOperation()
    const chat = makeMockCompiledForModels('openai-chat', operation)
    const responses = makeMockCompiledForModels('openai-responses', operation)

    const firstFingerprint = computeFetchRequestFingerprint(
      'sk-shared',
      EXAMPLE_BASE_URL,
      operation,
    )
    const secondFingerprint = computeFetchRequestFingerprint(
      'sk-shared',
      EXAMPLE_BASE_URL,
      operation,
    )
    expect(firstFingerprint).toBe(secondFingerprint)
    expect(firstFingerprint).not.toContain('sk-shared')

    let fetchCount = 0
    const transport = createTestTransport(async () => {
      fetchCount += 1
      return new Response(
        JSON.stringify({ data: [{ id: 'gpt-5', max_tokens: 128000 }], has_more: false }),
        { status: 200 },
      )
    })

    const result = await discoverSourceModels({
      sourceName: 'openai-main',
      baseUrl: EXAMPLE_BASE_URL,
      apiKey: 'sk-shared',
      protocols: [
        { platform: 'openai-chat', compiled: chat },
        { platform: 'openai-responses', compiled: responses },
      ],
      transport,
    })

    expect(fetchCount).toBe(1)
    expect(result.models.map((model) => model.id)).toEqual(['gpt-5'])
    expect(result.targets).toHaveLength(2)
  })

  it('paginates cursors and rejects repeated cursors or duplicate model IDs', async () => {
    const operation = makeModelsOperation({ models: { cursorParameter: 'after_id' } })
    const compiled = makeMockCompiledForModels('openai-chat', operation)

    const seenUrls: string[] = []
    const pagedTransport = createTestTransport(async (url) => {
      seenUrls.push(url)
      if (!url.includes('after_id=')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'm1' }], has_more: true, last_id: 'm1' }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'm2' }], has_more: false }), {
        status: 200,
      })
    })

    const paged = await discoverSourceModels({
      baseUrl: EXAMPLE_BASE_URL,
      apiKey: 'sk-1',
      protocols: [{ platform: 'openai-chat', compiled }],
      transport: pagedTransport,
    })
    expect(paged.models.map((model) => model.id)).toEqual(['m1', 'm2'])
    expect(seenUrls[1]).toContain('after_id=m1')

    const repeatCursorTransport = createTestTransport(
      async (url) =>
        new Response(
          JSON.stringify({
            data: [{ id: url.includes('after_id=') ? 'm2' : 'm1' }],
            has_more: true,
            last_id: 'loop-cursor',
          }),
          { status: 200 },
        ),
    )
    await expect(
      discoverSourceModels({
        baseUrl: EXAMPLE_BASE_URL,
        apiKey: 'sk-1',
        protocols: [{ platform: 'openai-chat', compiled }],
        transport: repeatCursorTransport,
      }),
    ).rejects.toThrow(/failed/)

    const duplicateIdTransport = createTestTransport(
      async (url) =>
        new Response(
          JSON.stringify({
            data: [{ id: 'dup-model' }],
            has_more: !url.includes('after_id='),
            last_id: 'page-2',
          }),
          { status: 200 },
        ),
    )
    await expect(
      discoverSourceModels({
        baseUrl: EXAMPLE_BASE_URL,
        apiKey: 'sk-1',
        protocols: [{ platform: 'openai-chat', compiled }],
        transport: duplicateIdTransport,
      }),
    ).rejects.toThrow(/failed/)
  })

  it('preserves prior models with warnings on partial failure and scopes keys by protocol', async () => {
    const operation = makeModelsOperation()
    const chat = makeMockCompiledForModels('openai-chat', operation)

    const transport = createTestTransport(async (_url, init) => {
      const auth = new Headers(init.headers).get('authorization')
      if (auth === 'Bearer sk-bad') {
        return new Response('secret-body-must-not-leak', { status: 401 })
      }
      return new Response(JSON.stringify({ data: [{ id: 'gpt-good' }], has_more: false }), {
        status: 200,
      })
    })

    const result = await discoverSourceModels({
      sourceName: 'multi-key',
      baseUrl: EXAMPLE_BASE_URL,
      protocols: [{ platform: 'openai-chat', compiled: chat }],
      keys: [
        { index: 0, value: 'sk-good', note: 'primary', protocols: ['openai-chat'] },
        { index: 1, value: 'sk-bad', note: 'backup', fetchedModels: ['legacy-model'] },
        {
          index: 2,
          value: 'sk-unmatched',
          protocols: ['anthropic'],
          fetchedModels: ['claude-old'],
        },
      ],
      transport,
    })

    expect(result.models.map((model) => model.id)).toEqual(['gpt-good'])
    expect(result.keyModels.get(0)).toEqual(['gpt-good'])
    expect(result.preservedModelIds.has('legacy-model')).toBe(true)
    expect(result.preservedModelIds.has('claude-old')).toBe(true)
    expect(result.warnings.length).toBeGreaterThanOrEqual(2)
    expect(result.warnings.join('\n')).not.toContain('secret-body-must-not-leak')
  })
})
