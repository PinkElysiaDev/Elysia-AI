import {
  AgentLoopConfigSchema,
  ContentBlockType,
  createDurableInbox,
  createFiveGateToolPipeline,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  FinishReason,
  LlmService,
  type LlmStreamRequest,
  type PrincipalRef,
  PromptComposer,
  ToolApprovalPolicy,
  ToolRiskLevel,
  TurnMachine,
  TurnPhase,
} from '@elysia-ai/agent'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { BUILTIN_PROTOCOL_IDS, type SimpleCustomProtocolSpec } from '@elysia-ai/protocol-custom'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  createProtocolRegistry,
  LlmSourceItemConfigSchema,
  LlmSourceProvider,
} from '../src/index.ts'

const CLEAN_EXIT_CODE = 0
const TEST_PUBLIC_DNS_LOOKUP = async (): Promise<readonly string[]> => ['93.184.216.34']
const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'u-1',
  displayName: 'Tester',
  role: 'member',
  isAdmin: false,
})

class StubConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: { defaultModel: 'test/model' },
    })
  }

  getSnapshot(): { readonly data: ReturnType<typeof ElysiaRootConfigSchema.parse> } {
    return { data: this.snapshotData }
  }

  listSecretKeys(): readonly string[] {
    return []
  }

  getSecret(_key: string): string | undefined {
    return undefined
  }
}

function createSseResponse(
  events: readonly { readonly event?: string; readonly data: string }[],
): Response {
  const payload = events
    .map((entry) => {
      const eventLine = entry.event ? `event: ${entry.event}\n` : ''
      return `${eventLine}data: ${entry.data}\n\n`
    })
    .join('')
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  )
}

async function createAgentHarness(provider: LlmSourceProvider): Promise<{
  readonly kernel: KernelHandle
  readonly runTurn: (
    modelId: string,
    prompt: string,
  ) => Promise<{
    readonly finalPhase: string
    readonly finalText: string
    readonly events: readonly Record<string, unknown>[]
  }>
}> {
  const kernel = createKernel({
    rootDir: '/virtual/plugin-llm-e2e',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
  kernel.root.llm.registerProvider(provider)

  const appender = new EventAppender({
    db: createSessionDbHandle(kernel.root.db.kysely),
    ctx: kernel.root,
  })
  const inbox = createDurableInbox({ appender })
  const registry = createToolRegistry()
  registry.register({
    name: 'lookup_weather',
    description: 'Look up weather for a city',
    inputSchema: z.object({ city: z.string() }).strict(),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    async execute(input) {
      return {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: `${input.city}: sunny 24C` }],
      }
    },
  })
  const pipeline = createFiveGateToolPipeline(kernel.root, registry)

  return {
    kernel,
    async runTurn(modelId: string, prompt: string) {
      const session = await appender.createSession({
        conversationKey: `e2e:${modelId}`,
        platform: 'test',
        botId: 'bot',
        channelId: 'ch',
        modelId,
      })
      const machine = new TurnMachine({
        ctx: kernel.root,
        llm: kernel.root.llm,
        appender,
        inbox,
        registry,
        pipeline,
        promptComposer: new PromptComposer(),
        config: AgentLoopConfigSchema.parse({ maxStepsPerTurn: 4 }),
        sessionId: session.id,
        turnId: `turn-${modelId}`,
        modelId,
        initialContent: [{ type: ContentBlockType.TEXT, text: prompt }],
        principal: TEST_PRINCIPAL,
        signal: new AbortController().signal,
      })
      const outcome = await machine.run()
      const events = await appender.loadEventsFromLatestReplace(session.id)
      return {
        finalPhase: outcome.finalPhase,
        finalText: outcome.finalText,
        events: events as unknown as Record<string, unknown>[],
      }
    },
  }
}

describe('@elysia-ai/plugin-llm all-protocol E2E bridge', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const handle = kernels.pop()
      if (handle) {
        await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
      }
    }
  })

  it('streams openai-chat-completions with wireOverrides (setBody, removeBody, headers) through TurnMachine', async () => {
    const capturedRequests: Array<{
      url: string
      headers: Headers
      body: Record<string, unknown>
    }> = []
    let callCount = 0
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'chat-src',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test-chat',
        protocols: [
          {
            protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
            enabled: true,
            wireOverrides: {
              setBody: { '/chat_template_kwargs/enable_thinking': false },
              removeBody: ['/temperature'],
              headers: { 'X-Vendor-Flag': 'enabled' },
            },
          },
        ],
        models: ['gpt-4.1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url, init) => {
        callCount += 1
        capturedRequests.push({
          url,
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        })
        if (callCount === 1) {
          return createSseResponse([
            {
              data: JSON.stringify({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4.1',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_chat_1',
                          type: 'function',
                          function: { name: 'lookup_weather', arguments: '{"city":"Tokyo"}' },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              }),
            },
            { data: '[DONE]' },
          ])
        }
        return createSseResponse([
          {
            data: JSON.stringify({
              id: 'chatcmpl_2',
              object: 'chat.completion.chunk',
              created: 2,
              model: 'gpt-4.1',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'Tokyo is sunny 24C.' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
            }),
          },
          { data: '[DONE]' },
        ])
      },
    })

    const harness = await createAgentHarness(provider)
    kernels.push(harness.kernel)
    const outcome = await harness.runTurn('chat-src/gpt-4.1', 'Weather in Tokyo?')

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.finalText).toBe('Tokyo is sunny 24C.')
    expect(capturedRequests[0]?.url).toBe('https://api.example.com/v1/chat/completions')
    expect(capturedRequests[0]?.headers.get('x-vendor-flag')).toBe('enabled')
    expect(capturedRequests[0]?.body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect('temperature' in (capturedRequests[0]?.body ?? {})).toBe(false)
  })

  it('streams openai-responses with structured reasoning summary and usage through LlmService', async () => {
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'resp-src',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test-resp',
        protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES, enabled: true }],
        models: ['gpt-5'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async () =>
        createSseResponse([
          {
            event: 'response.created',
            data: JSON.stringify({
              type: 'response.created',
              response: { id: 'resp_1', model: 'gpt-5', status: 'in_progress', output: [] },
            }),
          },
          {
            event: 'response.output_item.added',
            data: JSON.stringify({
              type: 'response.output_item.added',
              output_index: 0,
              item: { id: 'rs_1', type: 'reasoning', summary: [] },
            }),
          },
          {
            event: 'response.reasoning_summary_part.added',
            data: JSON.stringify({
              type: 'response.reasoning_summary_part.added',
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 0,
              part: { type: 'summary_text', text: '' },
            }),
          },
          {
            event: 'response.reasoning_summary_text.delta',
            data: JSON.stringify({
              type: 'response.reasoning_summary_text.delta',
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 0,
              delta: 'checking facts',
            }),
          },
          {
            event: 'response.reasoning_summary_part.done',
            data: JSON.stringify({
              type: 'response.reasoning_summary_part.done',
              item_id: 'rs_1',
              output_index: 0,
              summary_index: 0,
              part: { type: 'summary_text', text: 'checking facts' },
            }),
          },
          {
            event: 'response.output_item.done',
            data: JSON.stringify({
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                id: 'rs_1',
                type: 'reasoning',
                summary: [{ type: 'summary_text', text: 'checking facts' }],
              },
            }),
          },
          {
            event: 'response.output_item.added',
            data: JSON.stringify({
              type: 'response.output_item.added',
              output_index: 1,
              item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
            }),
          },
          {
            event: 'response.content_part.added',
            data: JSON.stringify({
              type: 'response.content_part.added',
              item_id: 'msg_1',
              output_index: 1,
              content_index: 0,
              part: { type: 'output_text', text: '' },
            }),
          },
          {
            event: 'response.output_text.delta',
            data: JSON.stringify({
              type: 'response.output_text.delta',
              item_id: 'msg_1',
              output_index: 1,
              content_index: 0,
              delta: 'Responses OK',
            }),
          },
          {
            event: 'response.content_part.done',
            data: JSON.stringify({
              type: 'response.content_part.done',
              item_id: 'msg_1',
              output_index: 1,
              content_index: 0,
              part: { type: 'output_text', text: 'Responses OK' },
            }),
          },
          {
            event: 'response.output_item.done',
            data: JSON.stringify({
              type: 'response.output_item.done',
              output_index: 1,
              item: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Responses OK' }],
              },
            }),
          },
          {
            event: 'response.completed',
            data: JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp_1',
                model: 'gpt-5',
                status: 'completed',
                output: [
                  {
                    id: 'rs_1',
                    type: 'reasoning',
                    summary: [{ type: 'summary_text', text: 'checking facts' }],
                  },
                  {
                    id: 'msg_1',
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'Responses OK' }],
                  },
                ],
                usage: {
                  input_tokens: 100,
                  output_tokens: 20,
                  total_tokens: 120,
                  input_tokens_details: { cached_tokens: 30 },
                  output_tokens_details: { reasoning_tokens: 5 },
                },
              },
            }),
          },
        ]),
    })

    const kernel = createKernel({
      rootDir: '/virtual/plugin-llm-responses',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    kernels.push(kernel)
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
    kernel.root.llm.registerProvider(provider)

    const result = await kernel.root.llm.complete({
      modelId: 'resp-src/gpt-5',
      system: ['Be brief.'],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: new AbortController().signal,
    })

    expect(result.finishReason).toBe(FinishReason.STOP)
    expect(result.content).toEqual([
      { type: ContentBlockType.THINKING, thinking: 'checking facts' },
      { type: ContentBlockType.TEXT, text: 'Responses OK' },
    ])
    expect(result.usage).toEqual({
      uncachedInput: 70,
      cacheRead: 30,
      cacheWrite: 0,
      output: 15,
      reasoning: 5,
    })
  })

  it('streams anthropic-messages with automatic cache_control breakpoint synthesis', async () => {
    let capturedBody: Record<string, unknown> | undefined
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'ant-src',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-test',
        protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES, enabled: true }],
        models: ['claude-sonnet-4-5'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>
        return createSseResponse([
          {
            event: 'message_start',
            data: JSON.stringify({
              type: 'message_start',
              message: {
                id: 'msg_ant_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [],
                usage: {
                  input_tokens: 10,
                  cache_read_input_tokens: 40,
                  cache_creation_input_tokens: 5,
                  output_tokens: 0,
                },
              },
            }),
          },
          {
            event: 'content_block_start',
            data: JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            }),
          },
          {
            event: 'content_block_delta',
            data: JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Claude cached reply' },
            }),
          },
          {
            event: 'content_block_stop',
            data: JSON.stringify({ type: 'content_block_stop', index: 0 }),
          },
          {
            event: 'message_delta',
            data: JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 7 },
            }),
          },
          { event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) },
        ])
      },
    })

    const kernel = createKernel({
      rootDir: '/virtual/plugin-llm/anthropic',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    kernels.push(kernel)
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
    kernel.root.llm.registerProvider(provider)

    const result = await kernel.root.llm.complete({
      modelId: 'ant-src/claude-sonnet-4-5',
      system: ['You are Elysia.'],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      tools: [
        {
          name: 'lookup_weather',
          description: 'Weather lookup',
          inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
      signal: new AbortController().signal,
    })

    expect(result.content).toEqual([{ type: ContentBlockType.TEXT, text: 'Claude cached reply' }])
    expect(result.usage).toEqual({
      uncachedInput: 10,
      cacheRead: 40,
      cacheWrite: 5,
      output: 7,
      reasoning: 0,
    })
    // Automatic 4-slot cache synthesis must inject cache_control on tools/system/user.
    const rawJson = JSON.stringify(capturedBody)
    expect(rawJson).toContain('"cache_control":{"type":"ephemeral"}')
  })

  it('round-trips google-generate-content thoughtSignature on functionCall across TurnMachine steps', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    let callCount = 0
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'gem-src',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'AIzaTestKey',
        protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI, enabled: true }],
        models: ['gemini-2.5-pro'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url, init) => {
        callCount += 1
        capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        expect(url).toContain('/v1beta/models/gemini-2.5-pro:streamGenerateContent')
        if (callCount === 1) {
          return createSseResponse([
            {
              data: JSON.stringify({
                responseId: 'gem_1',
                modelVersion: 'gemini-2.5-pro',
                candidates: [
                  {
                    index: 0,
                    content: {
                      role: 'model',
                      parts: [
                        {
                          functionCall: { name: 'lookup_weather', args: { city: 'Kyoto' } },
                          thoughtSignature: 'sig-gemini-tool-123',
                        },
                      ],
                    },
                    finishReason: 'STOP',
                  },
                ],
              }),
            },
          ])
        }
        return createSseResponse([
          {
            data: JSON.stringify({
              responseId: 'gem_2',
              modelVersion: 'gemini-2.5-pro',
              candidates: [
                {
                  index: 0,
                  content: { role: 'model', parts: [{ text: 'Kyoto is sunny 24C.' }] },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 8, totalTokenCount: 33 },
            }),
          },
        ])
      },
    })

    const harness = await createAgentHarness(provider)
    kernels.push(harness.kernel)
    const outcome = await harness.runTurn('gem-src/gemini-2.5-pro', 'Weather in Kyoto?')

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.finalText).toBe('Kyoto is sunny 24C.')
    expect(capturedBodies).toHaveLength(2)
    // Persisted tool.call event must hold a sealed elysia-continuation.v1.* token.
    const toolCallEvent = outcome.events.find((event) => event.type === 'tool.call')
    const payload = toolCallEvent?.payload as Record<string, unknown>
    expect(String(payload.continuationToken ?? '')).toMatch(/^elysia-continuation\.v1\./)
    // Second step Gemini wire body must replay the restored thoughtSignature verbatim.
    expect(JSON.stringify(capturedBodies[1])).toContain('sig-gemini-tool-123')
  })

  it('executes custom:<id> SimpleCustomProtocolSpec (http_json fallback)', async () => {
    const simpleSpec: SimpleCustomProtocolSpec = {
      id: 'acme-chat',
      name: 'Acme Chat JSON',
      basePath: '/api/chat',
      auth: { location: 'header', name: 'X-Acme-Key' },
      requestMap: {
        modelField: 'model_name',
        systemField: 'sys_prompt',
        messagesField: 'history',
      },
      responseMap: {
        idPointer: '/request_id',
        textPointer: '/answer/text',
        finishReasonPointer: '/stop_kind',
        usagePointers: { input: '/stats/in', output: '/stats/out' },
      },
    }

    const capturedBodies: Record<string, unknown>[] = []
    const provider = new LlmSourceProvider({
      registry: createProtocolRegistry({
        'acme-chat': simpleSpec as unknown as Record<string, unknown>,
      }),
      config: LlmSourceItemConfigSchema.parse({
        sourceId: 'acme',
        baseUrl: 'https://acme.example.com',
        apiKey: 'acme-secret-key',
        protocols: [{ protocolId: 'custom:acme-chat', enabled: true }],
        models: ['acme-1'],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async (url, init) => {
        expect(url).toBe('https://acme.example.com/api/chat')
        expect(new Headers(init.headers).get('x-acme-key')).toBe('acme-secret-key')
        capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return new Response(
          JSON.stringify({
            request_id: 'acme_req_1',
            answer: { text: 'Hello from custom API!' },
            stop_kind: 'stop',
            stats: { in: 12, out: 6 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const kernel = createKernel({
      rootDir: '/virtual/plugin-llm-custom',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    kernels.push(kernel)
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
    kernel.root.llm.registerProvider(provider)

    const request: LlmStreamRequest = {
      modelId: 'acme/acme-1',
      system: ['Be concise.'],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: new AbortController().signal,
    }
    const result = await kernel.root.llm.complete(request)

    expect(result.content).toEqual([
      { type: ContentBlockType.TEXT, text: 'Hello from custom API!' },
    ])
    expect(result.usage).toEqual({
      uncachedInput: 12,
      cacheRead: 0,
      cacheWrite: 0,
      output: 6,
      reasoning: 0,
    })
    expect(capturedBodies[0]?.model_name).toBe('acme-1')
    expect(capturedBodies[0]?.sys_prompt).toBe('Be concise.')
  })
})
