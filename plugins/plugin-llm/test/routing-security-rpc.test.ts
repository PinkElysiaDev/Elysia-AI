import { LlmErrorCode, LlmService, type LlmStreamChunk } from '@elysia-ai/agent'
import { SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  type Disposable,
  ElysiaError,
  ElysiaRootConfigSchema,
  type KernelHandle,
  LogLevel,
  projectPluginConfigSchema,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import {
  BUILTIN_PROTOCOL_IDS,
  ProtocolRegistry,
  validateAndVerifyCustomPackage,
} from '@elysia-ai/protocol-custom'
import { afterEach, describe, expect, it } from 'vitest'
import { createBridgeContinuationCodec } from '../src/bridge.ts'
import { createProtocolRegistry } from '../src/config.ts'
import {
  LlmGatewayConfigSchema,
  LlmSourceItemConfigSchema,
  LlmSourceProvider,
  llmSourcePlugin,
  normalizeLegacyLlmConfig,
  prepareWireRequest,
  registerLlmSourceWebuiRpcs,
  type WebuiRpcHostLike,
} from '../src/index.ts'

const CLEAN_EXIT_CODE = 0
const HTTP_OK = 200
const HTTP_FOUND = 302
const HTTP_BAD_REQUEST = 400
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVICE_UNAVAILABLE = 503
const EXPECTED_RETRY_AFTER_MS = 3_000
const TEST_MAX_OUTPUT_TOKENS = 1_024
const TEST_VENDOR_FIELD_VALUE = 42
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
const SAMPLE_PDF_BASE64 = Buffer.from('%PDF-1.4\n%test\n').toString('base64')
const SAMPLE_TEXT_CONTENT = 'console.log("hello")\n'
const EXPECTED_ATTACHED_TS_TAG = '<attached-file name=\\"demo.ts\\" mime=\\"text/typescript\\">'
const TEST_PUBLIC_DNS_LOOKUP = async (): Promise<readonly string[]> => ['93.184.216.34']

class MutableSecretConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly secrets = new Map<string, string>()
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: { defaultModel: 'src/gpt-4.1' },
    })
  }

  getSnapshot(): { readonly data: ReturnType<typeof ElysiaRootConfigSchema.parse> } {
    return { data: this.snapshotData }
  }

  setSecretValue(key: string, value: string): void {
    this.secrets.set(key, value)
  }

  listSecretKeys(): readonly string[] {
    return [...this.secrets.keys()]
  }

  getSecret(key: string): string | undefined {
    return this.secrets.get(key)
  }
}

function createFakeWebuiHost(): {
  readonly host: WebuiRpcHostLike & object
  readonly routes: Map<
    string,
    {
      handler: (input: unknown) => Promise<unknown> | unknown
      input: { parse(value: unknown): unknown }
    }
  >
} {
  const routes = new Map<
    string,
    {
      handler: (input: unknown) => Promise<unknown> | unknown
      input: { parse(value: unknown): unknown }
    }
  >()
  const host: WebuiRpcHostLike & object = {
    registerRpc(spec): Disposable {
      const key = `${spec.namespace}/${spec.method}`
      if (routes.has(key)) {
        throw new Error(`duplicate rpc ${key}`)
      }
      routes.set(key, {
        handler: spec.handler as (input: unknown) => Promise<unknown> | unknown,
        input: spec.input,
      })
      return () => {
        routes.delete(key)
      }
    },
  }
  return { host, routes }
}

function createTextSseResponse(text: string): Response {
  const payloadJson = JSON.stringify({
    id: 'chat_ok',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-4.1',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  })
  return new Response(`data: ${payloadJson}\n\ndata: [DONE]\n\n`, {
    status: HTTP_OK,
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collectProviderStreamChunks(
  provider: LlmSourceProvider,
  modelId: string,
  promptText = 'hi',
): Promise<LlmStreamChunk[]> {
  const chunks: LlmStreamChunk[] = []
  for await (const chunk of provider.stream({
    modelId,
    system: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  return chunks
}

async function createTestKernelWithSecrets(
  rootDir: string,
  kernels: KernelHandle[],
): Promise<KernelHandle> {
  const kernel = createKernel({
    rootDir,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  kernels.push(kernel)
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MutableSecretConfigService)
  return kernel
}

describe('@elysia-ai/plugin-llm routing, security, and RPCs', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const handle = kernels.pop()
      if (handle) {
        await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
      }
    }
  })

  it('fails over across protocols and honors native-first ordering', async () => {
    const calledUrls: string[] = []
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'multi',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-multi',
        protocolStrategy: 'native-first',
        protocols: [
          { protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true },
          { protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES, enabled: true },
        ],
        models: [
          {
            id: 'claude-sonnet-4-5',
            protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
          },
        ],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url) => {
        calledUrls.push(url)
        if (url.endsWith('/v1/messages')) {
          return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
            status: HTTP_SERVICE_UNAVAILABLE,
            headers: { 'content-type': 'application/json' },
          })
        }
        return createTextSseResponse('fallback-ok')
      },
    })

    const chunks = await collectProviderStreamChunks(provider, 'multi/claude-sonnet-4-5')

    expect(calledUrls).toEqual([
      'https://api.example.com/v1/messages',
      'https://api.example.com/v1/chat/completions',
    ])
    expect(
      chunks.some((chunk) => chunk.type === 'text_delta' && chunk.text === 'fallback-ok'),
    ).toBe(true)
  })

  it('isolates round-robin key rotation per protocol and respects protocol allowlist', async () => {
    const chatAuths: string[] = []
    const anthropicAuths: string[] = []
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'keys-src',
        baseUrl: 'https://api.example.com',
        keyStrategy: 'round-robin',
        protocols: [
          { protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true },
          { protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES, enabled: true },
        ],
        apiKeys: [
          { key: 'sk-chat-1', protocols: [BUILTIN_PROTOCOL_IDS.OPENAI_CHAT] },
          { key: 'sk-chat-2', protocols: [BUILTIN_PROTOCOL_IDS.OPENAI_CHAT] },
          { key: 'sk-ant-only', protocols: [BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES] },
        ],
        models: [
          { id: 'gpt-4.1', protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT },
          { id: 'claude-4', protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES },
        ],
        protocolStrategy: 'native-first',
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url, init) => {
        const headers = new Headers(init.headers)
        if (url.endsWith('/v1/chat/completions')) {
          chatAuths.push(headers.get('authorization') ?? '')
          return createTextSseResponse('ok')
        }
        anthropicAuths.push(headers.get('x-api-key') ?? '')
        return new Response(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-4","content":[]}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
          { status: HTTP_OK, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })

    await collectProviderStreamChunks(provider, 'keys-src/gpt-4.1')
    await collectProviderStreamChunks(provider, 'keys-src/claude-4')
    await collectProviderStreamChunks(provider, 'keys-src/gpt-4.1')

    expect(chatAuths).toEqual(['Bearer sk-chat-1', 'Bearer sk-chat-2'])
    expect(anthropicAuths).toEqual(['sk-ant-only'])
  })

  it('ignores legacy config.apiKey when apiKeys[] is non-empty (EffectiveKeys authority)', async () => {
    const seenAuths: string[] = []
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'authority-src',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-legacy-should-be-ignored',
        apiKeys: [{ key: 'sk-authoritative', enabled: true }],
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (_url, init) => {
        seenAuths.push(new Headers(init.headers).get('authorization') ?? '')
        return createTextSseResponse('ok')
      },
    })

    await collectProviderStreamChunks(provider, 'authority-src/gpt-4.1')

    expect(seenAuths).toEqual(['Bearer sk-authoritative'])
  })

  it('skips protocols with zero permitted keys on keyed sources while allowing keyless sources like Ollama', async () => {
    const calledPaths: string[] = []
    const keyedProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'partial-keyed',
        baseUrl: 'https://api.example.com',
        protocolStrategy: 'native-first',
        protocols: [
          { protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES, enabled: true },
          { protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true },
        ],
        apiKeys: [{ key: 'sk-openai-only', protocols: [BUILTIN_PROTOCOL_IDS.OPENAI_CHAT] }],
        models: [{ id: 'claude-4', protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES }],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url) => {
        calledPaths.push(new URL(url).pathname)
        return createTextSseResponse('skipped-anthropic')
      },
    })

    await collectProviderStreamChunks(keyedProvider, 'partial-keyed/claude-4')

    // Anthropic has 0 permitted keys so it must be skipped instead of sending an empty auth call.
    expect(calledPaths).toEqual(['/v1/chat/completions'])

    // Keyless source (Ollama) still dispatches keylessly without skipping the protocol.
    const ollamaPaths: string[] = []
    const ollamaAuths: Array<string | null> = []
    const keylessProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'local-ollama',
        baseUrl: 'https://ollama.example.com',
        models: ['llama3'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url, init) => {
        ollamaPaths.push(new URL(url).pathname)
        ollamaAuths.push(new Headers(init.headers).get('authorization'))
        return createTextSseResponse('keyless-ok')
      },
    })

    await collectProviderStreamChunks(keylessProvider, 'local-ollama/llama3')

    expect(ollamaPaths).toEqual(['/v1/chat/completions'])
    expect(ollamaAuths).toEqual(['Bearer'])
  })

  it(`resolves \${secret:...} live on every request and redacts secrets from thrown errors`, async () => {
    const kernel = await createTestKernelWithSecrets('/virtual/plugin-llm-secret', kernels)
    const configService = kernel.root.config as unknown as MutableSecretConfigService
    configService.setSecretValue('openai_key', 'sk-secret-v1')

    const seenAuth: string[] = []
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'sec',
        baseUrl: 'https://api.example.com',
        apiKey: `\${secret:openai_key}`,
        models: ['gpt-4.1'],
      }),
      getConfigService: () => kernel.root.config,
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (_url, init) => {
        const auth = new Headers(init.headers).get('authorization') ?? ''
        seenAuth.push(auth)
        if (seenAuth.length === 1) {
          return createTextSseResponse('v1')
        }
        return new Response(
          JSON.stringify({
            error: { message: 'bad key sk-secret-v2 at https://api.example.com?key=sk-secret-v2' },
          }),
          { status: HTTP_BAD_REQUEST, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    await collectProviderStreamChunks(provider, 'sec/gpt-4.1', 'first')

    configService.setSecretValue('openai_key', 'sk-secret-v2')

    let caught: unknown
    try {
      await collectProviderStreamChunks(provider, 'sec/gpt-4.1', 'second')
    } catch (error: unknown) {
      caught = error
    }

    expect(seenAuth).toEqual(['Bearer sk-secret-v1', 'Bearer sk-secret-v2'])
    expect(ElysiaError.is(caught)).toBe(true)
    expect((caught as ElysiaError).message).not.toContain('sk-secret-v2')
    expect((caught as ElysiaError).message).not.toContain('?key=')
  })

  it('maps 429 Retry-After to RATE_LIMITED and 413/context_length to CONTEXT_OVERFLOW', async () => {
    const rateLimitProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'rl',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-rl',
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: HTTP_TOO_MANY_REQUESTS,
          headers: { 'content-type': 'application/json', 'retry-after': '3' },
        }),
    })

    await expect(
      collectProviderStreamChunks(rateLimitProvider, 'rl/gpt-4.1'),
    ).rejects.toMatchObject({
      code: LlmErrorCode.RATE_LIMITED,
      retryable: true,
      details: expect.objectContaining({ retryAfterMs: EXPECTED_RETRY_AFTER_MS }),
    })

    const overflowProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'ov',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-ov',
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: { code: 'context_length_exceeded', message: 'too many tokens' },
          }),
          { status: HTTP_BAD_REQUEST, headers: { 'content-type': 'application/json' } },
        ),
    })

    await expect(collectProviderStreamChunks(overflowProvider, 'ov/gpt-4.1')).rejects.toMatchObject(
      {
        code: LlmErrorCode.CONTEXT_OVERFLOW,
        retryable: false,
      },
    )
  })

  it('honors trailing-slash verbatim URL mode and blocks HTTP 302 redirects', async () => {
    const seenUrls: string[] = []
    const verbatimProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'verb',
        baseUrl: 'https://proxy.example.com/custom/endpoint/',
        apiKey: 'sk-verb',
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url) => {
        seenUrls.push(url)
        return createTextSseResponse('verbatim-ok')
      },
    })

    await collectProviderStreamChunks(verbatimProvider, 'verb/gpt-4.1')
    expect(seenUrls).toEqual(['https://proxy.example.com/custom/endpoint'])

    const redirectProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'redir',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-redir',
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async () =>
        new Response(null, {
          status: HTTP_FOUND,
          headers: { location: 'https://evil.example.com' },
        }),
    })

    await expect(collectProviderStreamChunks(redirectProvider, 'redir/gpt-4.1')).rejects.toThrow(
      /redirect/i,
    )
  })

  it('registers previewWire and verifyCustomProtocol RPCs safely across multiple reusable instances', async () => {
    const kernel = await createTestKernelWithSecrets('/virtual/plugin-llm-rpcs', kernels)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    const fakeWebui = createFakeWebuiHost()
    kernel.root.provide('webui', fakeWebui.host, true)

    const firstProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({ sourceId: 's1', models: ['gpt-4.1'] }),
    })
    const secondProvider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({ sourceId: 's2', models: ['gpt-4.1'] }),
    })
    const disposeFirst = registerLlmSourceWebuiRpcs(kernel.root, () => firstProvider.getRegistry())
    const disposeSecond = registerLlmSourceWebuiRpcs(kernel.root, () =>
      secondProvider.getRegistry(),
    )

    expect(fakeWebui.routes.has('llmSource/previewWire')).toBe(true)
    expect(fakeWebui.routes.has('llmSource/verifyCustomProtocol')).toBe(true)
    expect(fakeWebui.routes.has('llmSource/listBuiltinProtocols')).toBe(true)
    expect(fakeWebui.routes.has('llmSource/getBuiltinProtocolPackage')).toBe(true)

    const previewRoute = fakeWebui.routes.get('llmSource/previewWire')
    const previewInput = previewRoute?.input.parse({
      protocolId: 'google-gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-2.5-pro',
      wireOverrides: { setBody: { '/extra_vendor_field': TEST_VENDOR_FIELD_VALUE } },
    })
    const previewOut = (await previewRoute?.handler(previewInput)) as {
      resolvedUrl: string
      wireBodyJson: string
      headers: Record<string, string>
      diagnostics: string[]
    }
    expect(previewOut.resolvedUrl).toContain('gemini-2.5-pro:streamGenerateContent')
    expect(previewOut.headers['x-goog-api-key']).toBe('[REDACTED]')
    expect(JSON.parse(previewOut.wireBodyJson)).toMatchObject({
      extra_vendor_field: TEST_VENDOR_FIELD_VALUE,
    })

    const verbatimPreviewOut = (await previewRoute?.handler(
      previewRoute.input.parse({
        protocolId: 'openai-chat',
        baseUrl: 'https://proxy.example.com/chat/',
        model: 'gpt-4.1',
      }),
    )) as {
      resolvedUrl: string
      diagnostics: string[]
    }
    expect(verbatimPreviewOut.resolvedUrl).toBe('https://proxy.example.com/chat')
    expect(verbatimPreviewOut.diagnostics).toContain('地址以 / 结尾，按完整地址请求')

    const listBuiltinRoute = fakeWebui.routes.get('llmSource/listBuiltinProtocols')
    const listBuiltinOut = (await listBuiltinRoute?.handler(listBuiltinRoute.input.parse({}))) as {
      items: Array<{
        protocolId: string
        displayName: string
        family: string
        defaultBaseUrl: string
        generationPath: string
        requiresApiKey: boolean
      }>
    }
    expect(listBuiltinOut.items.map((protocol) => protocol.protocolId)).toEqual([
      BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
      BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
      BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
      BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI,
    ])
    expect(listBuiltinOut.items[0]).toMatchObject({
      protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
      defaultBaseUrl: 'https://api.openai.com',
      generationPath: '/v1/chat/completions',
      requiresApiKey: true,
    })

    const getPkgRoute = fakeWebui.routes.get('llmSource/getBuiltinProtocolPackage')
    const pkgOut = (await getPkgRoute?.handler(
      getPkgRoute.input.parse({ protocolId: 'openai-chat' }),
    )) as { protocolId: string; packageJson: string }
    expect(pkgOut.protocolId).toBe(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    expect(validateAndVerifyCustomPackage(pkgOut.packageJson).isOk).toBe(true)

    const verifyRoute = fakeWebui.routes.get('llmSource/verifyCustomProtocol')
    const verifyOut = (await verifyRoute?.handler(
      verifyRoute.input.parse({
        simpleSpec: {
          id: 'verify-me',
          name: 'Verify Me',
          basePath: '/chat',
          auth: { location: 'none' },
          requestMap: { modelField: 'model', messagesField: 'messages' },
          responseMap: { textPointer: '/text' },
        },
      }),
    )) as { isOk: boolean; protocolId?: string }
    expect(verifyOut.isOk).toBe(true)
    expect(verifyOut.protocolId).toBe('custom:verify-me')

    // Disposing first instance keeps shared RPCs mounted for second instance.
    disposeFirst()
    expect(fakeWebui.routes.has('llmSource/previewWire')).toBe(true)
    disposeSecond()
    expect(fakeWebui.routes.has('llmSource/previewWire')).toBe(false)

    // Mounting llmSourcePlugin directly on Cordis registers providers cleanly.
    const disposePlugin = await kernel.root.plugin(
      llmSourcePlugin as unknown as typeof Service,
      LlmGatewayConfigSchema.parse({
        sources: [{ sourceId: 'mounted', displayName: 'Mounted Src', models: ['gpt-4.1'] }],
      }),
    )
    const mountedInfo = kernel.root.llm.getModelInfo('mounted/gpt-4.1')
    expect(mountedInfo).toBeDefined()
    expect(mountedInfo?.sourceDisplayName).toBe('Mounted Src')
    expect(mountedInfo?.protocolId).toBe(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)
    disposePlugin.dispose()
  })

  it('normalizes legacy configs, rejects duplicate sourceIds, projects WebUI schema, and shares customProtocols across multi-source entries', async () => {
    // 1. Empty {} -> { sources: [], customProtocols: {} }
    expect(LlmGatewayConfigSchema.parse({})).toEqual({
      sources: [],
      customProtocols: {},
    })
    expect(normalizeLegacyLlmConfig(undefined)).toEqual({
      sources: [],
      customProtocols: {},
    })

    // 2. Legacy single-source config migrates into sources[0] and lifts customProtocols
    const migrated = LlmGatewayConfigSchema.parse({
      sourceId: 'legacy-one',
      displayName: 'Legacy Source',
      baseUrl: 'https://legacy.example.com',
      apiKey: 'sk-legacy',
      protocols: [{ protocolId: 'custom:my-api', enabled: true }],
      models: ['legacy-model'],
      customProtocols: {
        'my-api': {
          id: 'my-api',
          name: 'My API',
          basePath: '/chat',
          auth: { location: 'none' },
          requestMap: { modelField: 'model', messagesField: 'messages' },
          responseMap: { textPointer: '/text' },
        },
      },
    })
    expect(migrated.sources).toHaveLength(1)
    expect(migrated.sources[0]?.sourceId).toBe('legacy-one')
    expect(migrated.sources[0]?.enabled).toBe(true)
    expect(migrated.customProtocols['my-api']).toBeDefined()

    // 3. Rejects duplicate sourceIds with Chinese message
    const dupResult = LlmGatewayConfigSchema.safeParse({
      sources: [
        { sourceId: 'dup', models: ['m1'] },
        { sourceId: 'dup', models: ['m2'] },
      ],
    })
    expect(dupResult.success).toBe(false)
    if (!dupResult.success) {
      expect(dupResult.error.issues[0]?.message).toBe('模型源标识「dup」重复')
    }

    // 4. Schema projector preserves properties, secretPaths, and clears legacy uiGroups/uiPresets
    const projected = projectPluginConfigSchema(LlmGatewayConfigSchema)
    const props = projected.jsonSchema.properties as Record<string, unknown> | undefined
    expect(props?.sources).toBeDefined()
    expect(props?.customProtocols).toBeDefined()
    expect(projected.secretPaths).toContain('/sources/*/apiKey')
    expect(projected.secretPaths).toContain('/sources/*/apiKeys/*/key')
    expect(projected.uiGroups).toEqual([])
    expect(projected.uiPresets).toEqual([])

    // 5. Multi-source registration sharing customProtocols and honoring enabled: false
    const kernel = await createTestKernelWithSecrets('/virtual/plugin-llm-multi-source', kernels)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    const fakeWebui = createFakeWebuiHost()
    kernel.root.provide('webui', fakeWebui.host, true)

    const disposePlugin = await kernel.root.plugin(
      llmSourcePlugin as unknown as typeof Service,
      LlmGatewayConfigSchema.parse({
        sources: [
          {
            sourceId: 'src-a',
            displayName: 'Channel A',
            baseUrl: 'https://a.example.com',
            protocols: [{ protocolId: 'custom:shared-proto', enabled: true }],
            models: ['model-a'],
          },
          {
            sourceId: 'src-b',
            displayName: 'Channel B',
            baseUrl: 'https://b.example.com',
            protocols: [{ protocolId: 'custom:shared-proto', enabled: true }],
            models: ['model-b'],
          },
          {
            sourceId: 'src-disabled',
            displayName: 'Disabled Channel',
            enabled: false,
            models: ['model-off'],
          },
        ],
        customProtocols: {
          'shared-proto': {
            id: 'shared-proto',
            name: 'Shared Proto',
            basePath: '/chat',
            auth: { location: 'none' },
            requestMap: { modelField: 'model', messagesField: 'messages' },
            responseMap: { textPointer: '/text' },
          },
        },
      }),
    )

    expect(kernel.root.llm.getModelInfo('src-a/model-a')).toMatchObject({
      providerId: 'src-a',
      sourceDisplayName: 'Channel A',
      protocolId: 'custom:shared-proto',
    })
    expect(kernel.root.llm.getModelInfo('src-b/model-b')).toMatchObject({
      providerId: 'src-b',
      sourceDisplayName: 'Channel B',
      protocolId: 'custom:shared-proto',
    })
    expect(kernel.root.llm.getModelInfo('src-disabled/model-off')).toBeUndefined()
    expect(new ProtocolRegistry().hasProtocol(BUILTIN_PROTOCOL_IDS.OPENAI_CHAT)).toBe(true)
    disposePlugin.dispose()
  })

  it('encodes inline images, data-URI images, text files, and binary PDF documents across all 4 built-in protocols', () => {
    const registry = createProtocolRegistry()
    const codec = createBridgeContinuationCodec()
    const request = {
      modelId: 'test/multimodal',
      system: ['You are a helpful multimodal assistant.'],
      messages: [
        {
          role: 'user' as const,
          content: [
            { type: 'image' as const, mimeType: 'image/png', dataBase64: SAMPLE_PNG_BASE64 },
            {
              type: 'image' as const,
              mimeType: 'image/jpeg',
              url: `data:image/jpeg;base64,${SAMPLE_PNG_BASE64}`,
            },
            {
              type: 'file' as const,
              mimeType: 'text/typescript',
              name: 'demo.ts',
              ref: 'webui-upload:demo.ts',
              textContent: SAMPLE_TEXT_CONTENT,
            },
            {
              type: 'file' as const,
              mimeType: 'application/pdf',
              name: 'spec.pdf',
              ref: 'webui-upload:spec.pdf',
              dataBase64: SAMPLE_PDF_BASE64,
            },
            { type: 'text' as const, text: 'Inspect these attachments.' },
          ],
        },
      ],
      signal: new AbortController().signal,
    }

    const protocolExpectations: readonly {
      readonly protocolId: string
      readonly expectedMarkers: readonly string[]
    }[] = [
      { protocolId: BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI, expectedMarkers: ['inlineData'] },
      {
        protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
        expectedMarkers: ['"type":"base64"', '"type":"document"'],
      },
      {
        protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
        expectedMarkers: ['image_url', '"type":"file"'],
      },
      {
        protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
        expectedMarkers: ['input_image', 'input_file'],
      },
    ]

    for (const { protocolId, expectedMarkers } of protocolExpectations) {
      const compiled = registry.resolveProtocol(protocolId)
      const prepared = prepareWireRequest(request, {
        compiled,
        modelName: 'test-model',
        owner: 'test-owner',
        scope: { source: 'test' },
        operationName: 'generate',
        isStreaming: false,
        maxOutputTokens: TEST_MAX_OUTPUT_TOKENS,
        codec,
      })
      const serializedWire = JSON.stringify(JSON.parse(prepared.wireBodyJson))
      for (const marker of expectedMarkers) {
        expect(serializedWire).toContain(marker)
      }
      expect(serializedWire).toContain(SAMPLE_PNG_BASE64)
      expect(serializedWire).toContain(SAMPLE_PDF_BASE64)
      expect(serializedWire).toContain(EXPECTED_ATTACHED_TS_TAG)
    }
  })
})
