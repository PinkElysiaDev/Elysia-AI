/**
 * Unit and end-to-end transport tests for `@elysia-ai/protocol-custom`.
 */

import {
  type CoreRequest,
  Direction,
  discoverSourceModels,
  EventType,
  encodeStringValue,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  ProtocolTransport,
  parseRawJsonValue,
  ReasoningForm,
  ResponseCollector,
  TRUE_VALUE,
  verifyCompiledPackage,
} from '@elysia-ai/maheshvara'
import { describe, expect, it } from 'vitest'
import {
  applyWireOverridesToJson,
  BUILTIN_PROTOCOL_IDS,
  buildWireOverrideConversionPolicy,
  compileSimpleCustomProtocolSpec,
  mergeOperationTransportOverrides,
  normalizeProtocolIdentifier,
  normalizeUserOriginBaseUrl,
  ProtocolRegistrationError,
  ProtocolRegistry,
  previewWireRequest,
  registerInlineCustomProtocol,
  type SimpleCustomProtocolSpec,
  serializeSimpleCustomProtocolSpec,
  validateAndVerifyCustomPackage,
} from '../src/index.ts'

// Lazy compilation of all 4 built-in EAPI v5 presets under v8 coverage exceeds the 5s default.
const PRESET_REGISTRY_TEST_TIMEOUT_MS = 30_000

const CUSTOM_SIMPLE_SPEC: SimpleCustomProtocolSpec = {
  id: 'acme-infer-v2',
  name: 'Acme Inference v2',
  basePath: '/api/v2/infer',
  streamPath: '/api/v2/infer/stream',
  modelsPath: '/api/v2/catalog',
  method: 'POST',
  auth: { location: 'header', name: 'X-Custom-Token', prefix: 'Token ' },
  headers: { 'X-Client-App': 'elysia-test' },
  framing: { transport: 'sse', done: ['[DONE]'] },
  requestMap: {
    modelField: 'target_model',
    systemField: 'sys_prompt',
    messagesField: 'prompt_turns',
    messageRoleField: 'speaker',
    messageContentField: 'text',
    temperatureField: 'temp',
    maxOutputTokensField: 'max_len',
    streamField: 'is_stream',
    staticBody: { extra_flag: true },
  },
  responseMap: {
    idPointer: '/data/req_id',
    modelPointer: '/data/served_model',
    textPointer: '/data/reply_text',
    reasoningPointer: '/data/thought',
    finishReasonPointer: '/data/stop_reason',
    usagePointers: {
      input: '/data/token_stats/in_tok',
      output: '/data/token_stats/out_tok',
      total: '/data/token_stats/all_tok',
    },
  },
  streamMap: {
    idPointer: '/data/req_id',
    textDeltaPointer: '/data/delta_text',
    reasoningDeltaPointer: '/data/delta_thought',
    finishReasonPointer: '/data/stop_reason',
    usagePointers: {
      input: '/data/token_stats/in_tok',
      output: '/data/token_stats/out_tok',
    },
  },
  modelsMap: {
    itemsPointer: '/catalog/items',
    idPointer: '/model_code',
    namePointer: '/display_label',
  },
}

function buildOpenAiSampleRequest(registry: ProtocolRegistry, isStreaming = false): CoreRequest {
  const compiled = registry.resolveProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
  return {
    schemaVersion: PROTOCOL_CORE_VERSION,
    source: compiled.getIdentity(),
    model: encodeStringValue('gpt-4o-mini'),
    content: [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('Say hello') }],
      },
    ],
    parameters: isStreaming ? { stream: TRUE_VALUE } : undefined,
    clientOutput: isStreaming ? { collectUsage: true } : undefined,
  }
}

function createSseStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
}

interface CapturedRequest {
  readonly url: string
  readonly headers: unknown
  readonly body?: string
}

function createMockAcmeFetch(
  capturedRequests: CapturedRequest[],
): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    capturedRequests.push({
      url,
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? init.body : undefined,
    })
    if (url.endsWith('/api/v2/infer')) {
      return new Response(
        JSON.stringify({
          data: {
            req_id: 'req_1',
            served_model: 'acme-pro',
            thought: 'plan first',
            reply_text: 'final answer',
            stop_reason: 'end_turn',
            token_stats: { in_tok: 20, out_tok: 10, all_tok: 30 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.endsWith('/api/v2/infer/stream')) {
      return new Response(
        createSseStream([
          'data: {"data":{"req_id":"s_1","delta_thought":"hmm "}}\n\n',
          'data: {"data":{"delta_text":"Hel"}}\n\n',
          'data: {"data":{"delta_text":"lo!","stop_reason":"stop","token_stats":{"in_tok":5,"out_tok":2}}}\n\n',
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }
    if (url.endsWith('/api/v2/catalog')) {
      return new Response(
        JSON.stringify({
          catalog: {
            items: [
              { model_code: 'acme-pro', display_label: 'Acme Pro' },
              { model_code: 'acme-fast', display_label: 'Acme Fast' },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }
}

describe('normalizeProtocolIdentifier & ProtocolRegistry', () => {
  it('normalizes built-in aliases and preserves custom:<id> casing', () => {
    expect(normalizeProtocolIdentifier('openai-chat')).toBe(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    expect(normalizeProtocolIdentifier('  OpenAI-Compatible ')).toBe(
      BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
    )
    expect(normalizeProtocolIdentifier('chat-completions')).toBe(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    expect(normalizeProtocolIdentifier('responses')).toBe(BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES)
    expect(normalizeProtocolIdentifier('openai-responses')).toBe(
      BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
    )
    expect(normalizeProtocolIdentifier('anthropic')).toBe(BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES)
    expect(normalizeProtocolIdentifier('claude')).toBe(BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES)
    expect(normalizeProtocolIdentifier('gemini')).toBe(BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI)
    expect(normalizeProtocolIdentifier('google-gemini')).toBe(BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI)
    expect(normalizeProtocolIdentifier('Custom:MyVendor-V2')).toBe('custom:MyVendor-V2')
    expect(normalizeProtocolIdentifier('')).toBe('')
  })

  it(
    'resolves all 4 built-in presets lazily and lists them cleanly',
    () => {
      const registry = new ProtocolRegistry()
      expect(registry.hasProtocol('openai-chat')).toBe(true)
      expect(registry.hasProtocol('responses')).toBe(true)
      expect(registry.hasProtocol('claude')).toBe(true)
      expect(registry.hasProtocol('gemini')).toBe(true)
      expect(registry.hasProtocol('custom:missing')).toBe(false)

      const entries = registry.listProtocols()
      expect(entries.map((entry) => entry.id)).toEqual([
        BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
        BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
        BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
        BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI,
      ])
      expect(entries.every((entry) => !entry.isCustom)).toBe(true)
      expect(registry.unregisterCustomProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)).toBe(false)
    },
    PRESET_REGISTRY_TEST_TIMEOUT_MS,
  )

  it(
    'registers, resolves, lists, and unregisters verified custom packages',
    () => {
      const registry = new ProtocolRegistry()
      const rawJson = serializeSimpleCustomProtocolSpec(CUSTOM_SIMPLE_SPEC)
      const registered = registry.registerCustomPackageRaw(rawJson)

      expect(registered.id).toBe('custom:acme-infer-v2')
      expect(registered.verification?.passed).toBe(true)
      expect(registry.hasProtocol('custom:acme-infer-v2')).toBe(true)
      expect(registry.hasProtocol('acme-infer-v2')).toBe(true)
      expect(registry.resolveProtocol('custom:acme-infer-v2').getHash()).toBe(
        registry.resolveProtocol('acme-infer-v2').getHash(),
      )

      const customEntries = registry.listProtocols().filter((entry) => entry.isCustom)
      expect(customEntries).toHaveLength(1)
      expect(customEntries[0]?.id).toBe('custom:acme-infer-v2')

      expect(registry.unregisterCustomProtocol('acme-infer-v2')).toBe(true)
      expect(registry.hasProtocol('custom:acme-infer-v2')).toBe(false)
      expect(() => registry.resolveProtocol('custom:acme-infer-v2')).toThrow(/unknown protocol/)
    },
    PRESET_REGISTRY_TEST_TIMEOUT_MS,
  )

  it('rejects malformed and unverified custom packages with structured diagnostics', () => {
    const registry = new ProtocolRegistry()
    expect(() => registry.registerCustomPackageRaw('{not json')).toThrow(ProtocolRegistrationError)

    const brokenPkg = JSON.parse(serializeSimpleCustomProtocolSpec(CUSTOM_SIMPLE_SPEC)) as {
      mapping: { samples: Array<{ expected: unknown }> }
    }
    if (brokenPkg.mapping.samples[0]) {
      brokenPkg.mapping.samples[0].expected = { wrong_field: true }
    }
    const brokenRaw = JSON.stringify(brokenPkg)

    const validation = validateAndVerifyCustomPackage(brokenRaw)
    expect(validation.isOk).toBe(false)
    expect(validation.verification?.passed).toBe(false)
    expect(validation.issues.length).toBeGreaterThan(0)

    expect(() => registry.registerCustomPackageRaw(brokenRaw)).toThrow(ProtocolRegistrationError)

    const unchecked = registry.registerCustomPackageRaw(brokenRaw, {
      shouldRequireVerification: false,
    })
    expect(unchecked.id).toBe('custom:acme-infer-v2')
    expect(unchecked.verification).toBeUndefined()
  })
})

describe('WireOverrideSpec', () => {
  it('builds a valid ConversionPolicy v2 with deterministic wire rules', () => {
    const policy = buildWireOverrideConversionPolicy('tenant-a', {
      setBody: {
        '/top_k': 40,
        '/chat_template_kwargs/enable_thinking': false,
      },
      removeBody: ['/stream_options'],
      transformExpr: {
        op: 'merge',
        policy: 'last',
        items: [
          { op: 'read', path: '' },
          { op: 'object', fields: { seed: { op: 'literal', value: 7 } } },
        ],
      },
    })

    expect(policy.schemaVersion).toBe(2)
    expect(policy.mode).toBe('compatible')
    expect(policy.rules.map((rule) => rule.action)).toEqual(['set', 'set', 'remove', 'transform'])
    expect(policy.rules.every((rule) => rule.phase === 'wire')).toBe(true)
    expect(policy.rules[3]?.path).toBeUndefined()
  })

  it('applies nested vendor setBody, removeBody, and DSL 3 transformExpr on OpenAI requests', () => {
    const registry = new ProtocolRegistry()
    const openai = registry.resolveProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    const encoded = openai.encodeRequest(buildOpenAiSampleRequest(registry, true))
    const initialParsed = JSON.parse(encoded.raw) as Record<string, unknown>
    expect(initialParsed.stream_options).toBeDefined()

    const overridden = applyWireOverridesToJson(openai, encoded, {
      setBody: {
        '/chat_template_kwargs/enable_thinking': false,
        '/provider/order': ['groq', 'together'],
      },
      removeBody: ['/stream_options'],
      transformExpr: {
        op: 'merge',
        policy: 'last',
        items: [
          { op: 'read', path: '' },
          { op: 'object', fields: { custom_seed: { op: 'literal', value: 42 } } },
        ],
      },
    })

    const parsed = JSON.parse(overridden.raw) as Record<string, unknown>
    expect(parsed.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(parsed.provider).toEqual({ order: ['groq', 'together'] })
    expect(parsed.stream_options).toBeUndefined()
    expect(parsed.custom_seed).toBe(42)
  })

  it('allows unmodeled vendor fields by default and rejects them when allowUnmodeledWireFields is false', () => {
    const registry = new ProtocolRegistry()
    const strictRaw = serializeSimpleCustomProtocolSpec({
      ...CUSTOM_SIMPLE_SPEC,
      id: 'strict-custom-v1',
      requestMap: {
        modelField: 'target_model',
        messagesField: 'prompt_turns',
        messageRoleField: 'speaker',
        messageContentField: 'text',
      },
    })
    const strictParsed = JSON.parse(strictRaw) as {
      spec: {
        documents: Record<
          string,
          { schema: { allowUnknown?: boolean; properties?: Record<string, unknown> } }
        >
      }
    }
    const requestDoc = strictParsed.spec.documents['request-body']
    if (requestDoc) {
      requestDoc.schema.allowUnknown = false
    }
    const { compiled: strictTarget } = registry.registerCustomPackageRaw(
      JSON.stringify(strictParsed),
    )
    const encoded = strictTarget.encodeRequest({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: strictTarget.getIdentity(),
      model: encodeStringValue('acme-pro'),
      content: [
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('user'),
          children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('Hi') }],
        },
      ],
    })

    const allowed = applyWireOverridesToJson(strictTarget, encoded, {
      setBody: { '/chat_template_kwargs/enable_thinking': false },
    })
    expect(JSON.parse(allowed.raw)).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
    })

    expect(() =>
      applyWireOverridesToJson(strictTarget, encoded, {
        setBody: { '/chat_template_kwargs/enable_thinking': false },
        allowUnmodeledWireFields: false,
      }),
    ).toThrow()
  })

  it('merges safe static headers/query and blocks protected headers, CRLF, and auth query', () => {
    const registry = new ProtocolRegistry()
    const openai = registry.resolveProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    const generateOp = openai.getOperation('generate')
    expect(generateOp).toBeDefined()
    if (!generateOp) return

    const merged = mergeOperationTransportOverrides(generateOp, {
      headers: { 'HTTP-Referer': 'https://elysia.example', 'X-Title': 'Elysia' },
      query: { api_version: '2025-01' },
    })
    expect(merged.headers).toEqual({
      'HTTP-Referer': 'https://elysia.example',
      'X-Title': 'Elysia',
    })
    expect(merged.query).toEqual({ api_version: '2025-01' })

    for (const forbiddenHeader of [
      'Authorization',
      'x-api-key',
      'x-goog-api-key',
      'Host',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
    ]) {
      expect(() =>
        mergeOperationTransportOverrides(generateOp, {
          headers: { [forbiddenHeader]: 'evil' },
        }),
      ).toThrow(/protected/)
    }

    expect(() =>
      mergeOperationTransportOverrides(generateOp, {
        headers: { 'X-Title': 'good\r\nInjected: bad' },
      }),
    ).toThrow(/line break/)

    const queryAuthOp = { ...generateOp, auth: { location: 'query', name: 'key' } }
    expect(() =>
      mergeOperationTransportOverrides(queryAuthOp, {
        query: { key: 'override-secret' },
      }),
    ).toThrow(/protected/)
  })

  it('blocks provenance forgery via setBody and transformExpr', () => {
    const registry = new ProtocolRegistry()
    const openai = registry.resolveProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    const encoded = openai.encodeRequest(buildOpenAiSampleRequest(registry))

    expect(() =>
      applyWireOverridesToJson(openai, encoded, {
        setBody: { '/signature': 'forged' },
      }),
    ).toThrow(/protected/)

    expect(() =>
      applyWireOverridesToJson(openai, encoded, {
        setBody: { '/chat_template_kwargs/signature': 'forged' },
      }),
    ).toThrow(/protected/)

    expect(() =>
      applyWireOverridesToJson(openai, encoded, {
        transformExpr: {
          op: 'merge',
          policy: 'last',
          items: [
            { op: 'read', path: '' },
            { op: 'object', fields: { elysia_continuation: { op: 'literal', value: 'forged' } } },
          ],
        },
      }),
    ).toThrow(/protected/)
  })
})

describe('compileSimpleCustomProtocolSpec & end-to-end ProtocolTransport', () => {
  it('compiles and passes offline verifyCompiledPackage 100%', () => {
    const registry = new ProtocolRegistry()
    const registered = registry.registerSimpleCustomSpec(CUSTOM_SIMPLE_SPEC)
    const directReport = verifyCompiledPackage(registered.compiled)

    expect(directReport.passed).toBe(true)
    expect(directReport.issues).toEqual([])
    expect(directReport.checks.length).toBeGreaterThanOrEqual(4)
    expect(compileSimpleCustomProtocolSpec(CUSTOM_SIMPLE_SPEC).spec.id).toBe('acme-infer-v2')
  })

  it('executes non-streaming JSON, SSE streaming, and model discovery via mocked fetch', async () => {
    const registry = new ProtocolRegistry()
    const { compiled } = registry.registerSimpleCustomSpec(CUSTOM_SIMPLE_SPEC)
    const capturedRequests: CapturedRequest[] = []

    const transport = new ProtocolTransport({
      canAllowLoopback: true,
      lookupAddresses: async () => ['93.184.216.34'],
      fetch: createMockAcmeFetch(capturedRequests),
    })

    // 1. Non-streaming JSON round-trip
    const coreRequest: CoreRequest = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: compiled.getIdentity(),
      model: encodeStringValue('acme-pro'),
      content: [
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('system'),
          children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('Be concise.') }],
        },
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('user'),
          children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('Hi!') }],
        },
      ],
      parameters: {
        temperature: parseRawJsonValue('0.2'),
        maxOutputTokens: parseRawJsonValue('128'),
      },
    }
    const encodedBody = compiled.encodeRequest(coreRequest)
    expect(JSON.parse(encodedBody.raw)).toEqual({
      extra_flag: true,
      target_model: 'acme-pro',
      sys_prompt: 'Be concise.',
      prompt_turns: [{ speaker: 'user', text: 'Hi!' }],
      temp: 0.2,
      max_len: 128,
    })

    const generateOp = compiled.getOperation('generate')
    expect(generateOp).toBeDefined()
    if (!generateOp) return

    const jsonResponse = await transport.sendJsonRequest({
      baseUrl: 'https://acme.example',
      credential: 'secret-acme-key',
      operation: generateOp,
      body: encodedBody.raw,
    })
    const decoded = compiled.decodeResponse(parseRawJsonValue(jsonResponse.rawBody))
    expect(decoded.content[0]?.children).toEqual([
      {
        kind: NodeKind.REASONING,
        reasoningForm: ReasoningForm.SUMMARY,
        payload: encodeStringValue('plan first'),
      },
      {
        kind: NodeKind.TEXT,
        payload: encodeStringValue('final answer'),
      },
    ])
    expect(decoded.usage?.input?.count).toBe(20n)
    expect(decoded.usage?.output?.count).toBe(10n)
    expect(decoded.usage?.total?.count).toBe(30n)
    const firstHeaders = (capturedRequests[0]?.headers ?? {}) as Record<string, string>
    expect(firstHeaders['X-Custom-Token']).toBe('Token secret-acme-key')

    // 2. SSE streaming round-trip through ResponseCollector
    const collector = new ResponseCollector({
      target: {
        protocol: compiled.getIdentity(),
        direction: Direction.DECODE_EVENT,
        scope: {},
        capabilities: compiled.getCapabilities(),
      },
    })
    const events = await transport.executeStreamGeneration({
      compiled,
      operationName: 'stream',
      baseUrl: 'https://acme.example',
      credential: 'secret-acme-key',
      body: encodedBody.raw,
      onEvent: (event) => {
        collector.consume(event)
      },
    })
    expect(events.some((event) => event.type === EventType.ITEM_DELTA)).toBe(true)
    const collected = collector.finish()
    expect(collected.content.map((node) => node.payload?.raw)).toEqual(['"hmm "', '"Hello!"'])
    expect(collected.usage?.input?.count).toBe(5n)
    expect(collected.usage?.output?.count).toBe(2n)

    // 3. Model discovery round-trip
    const discovery = await discoverSourceModels({
      baseUrl: 'https://acme.example',
      apiKey: 'secret-acme-key',
      protocols: [{ platform: 'custom:acme-infer-v2', compiled }],
      transport,
    })
    expect(discovery.models.map((model) => model.id)).toEqual(['acme-pro', 'acme-fast'])
  })
})

describe('previewWireRequest', () => {
  it('returns exact URL, redacted headers, and pretty-printed wire JSON body', () => {
    const registry = new ProtocolRegistry()
    const preview = previewWireRequest({
      registry,
      protocolId: 'openai-chat',
      baseUrl: 'https://gateway.example',
      model: 'gpt-4o-mini',
      samplePrompt: 'Ping',
      wireOverrides: {
        headers: { 'X-Trace': 'demo' },
        query: { region: 'us' },
        setBody: { '/chat_template_kwargs/enable_thinking': false },
      },
    })

    expect(preview.resolvedUrl).toBe('https://gateway.example/v1/chat/completions?region=us')
    expect(preview.method).toBe('POST')
    expect(preview.headers.Authorization).toBe('Bearer [REDACTED]')
    expect(preview.headers['X-Trace']).toBe('demo')
    expect(preview.wireBodyJson).toContain('\n  "chat_template_kwargs": {')
    expect(JSON.parse(preview.wireBodyJson)).toMatchObject({
      model: 'gpt-4o-mini',
      chat_template_kwargs: { enable_thinking: false },
    })
    expect(preview.diagnostics.some((line) => line.includes('setBody'))).toBe(true)
  })

  it('supports trailing-slash verbatim URL mode and redacts query-auth credentials', () => {
    const registry = new ProtocolRegistry()
    const verbatim = previewWireRequest({
      registry,
      protocolId: 'openai-chat',
      baseUrl: 'https://custom.example/proxy/chat/',
      model: 'gpt-4o-mini',
    })
    expect(verbatim.resolvedUrl).toBe('https://custom.example/proxy/chat')
    expect(verbatim.diagnostics.some((line) => line.includes('verbatim'))).toBe(true)

    registry.registerSimpleCustomSpec({
      ...CUSTOM_SIMPLE_SPEC,
      id: 'query-auth-custom',
      auth: { location: 'query', name: 'api_key' },
    })
    const queryAuthPreview = previewWireRequest({
      registry,
      protocolId: 'custom:query-auth-custom',
      baseUrl: 'https://q.example',
      model: 'm1',
    })
    expect(queryAuthPreview.resolvedUrl).toBe(
      'https://q.example/api/v2/infer?api_key=%5BREDACTED%5D',
    )
  })

  it('deduplicates redundant /v1 and /v1beta suffixes in normalizeUserOriginBaseUrl while preserving trailing-slash verbatim mode', () => {
    expect(normalizeUserOriginBaseUrl('https://api.openai.com/v1', '/v1/chat/completions')).toBe(
      'https://api.openai.com',
    )
    expect(normalizeUserOriginBaseUrl('https://openrouter.ai/api/v1', '/v1/models')).toBe(
      'https://openrouter.ai/api',
    )
    expect(
      normalizeUserOriginBaseUrl(
        'https://generativelanguage.googleapis.com/v1beta',
        '/v1beta/models',
      ),
    ).toBe('https://generativelanguage.googleapis.com')
    expect(
      normalizeUserOriginBaseUrl('https://custom.example/proxy/v1/', '/v1/chat/completions'),
    ).toBe('https://custom.example/proxy/v1/')
    expect(normalizeUserOriginBaseUrl('not a url', '/v1/models')).toBe('not a url')

    const registry = new ProtocolRegistry()
    const simpleWithoutId = {
      ...CUSTOM_SIMPLE_SPEC,
      id: '',
    } as unknown as Record<string, unknown>
    const registeredSimple = registerInlineCustomProtocol(registry, simpleWithoutId, 'fallback-id')
    expect(registeredSimple.id).toBe('custom:fallback-id')

    const rawPkg = JSON.parse(serializeSimpleCustomProtocolSpec(CUSTOM_SIMPLE_SPEC)) as Record<
      string,
      unknown
    >
    const registeredRaw = registerInlineCustomProtocol(registry, rawPkg, 'ignored-id')
    expect(registeredRaw.id).toBe('custom:acme-infer-v2')
  })
})
