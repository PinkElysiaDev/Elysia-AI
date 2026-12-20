import { DatabaseService, EventSurface, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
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
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentEventType,
  AgentLoopConfigSchema,
  ContentBlockSchema,
  ContentBlockType,
  createDurableInbox,
  createFiveGateToolPipeline,
  createSessionDbHandle,
  createToolRegistry,
  deriveMessages,
  EventAppender,
  FinishReason,
  type LlmModelInfo,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type PrincipalRef,
  PromptComposer,
  ToolApprovalPolicy,
  ToolRiskLevel,
  TurnMachine,
  TurnPhase,
} from '../src/index.ts'

const TEST_PROVIDER_ID = 'gemini-mock'
const TEST_MODEL_ID = `${TEST_PROVIDER_ID}/gemini-2.5-pro`
const TEST_CONTINUATION_TOKEN = 'elysia-continuation.v1.opaque_thought_sig_payload'
const TEST_TOOL_CALL_ID = 'call_sig_1'
const TEST_TOOL_NAME = 'core.echo'
const CONTEXT_WINDOW_SIZE = 64_000
const MAX_OUTPUT_TOKENS = 8_192
const TEST_MAX_STEPS_PER_TURN = 4
const CLEAN_EXIT_CODE = 0

const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-tester',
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
      agent: { defaultModel: TEST_MODEL_ID },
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

function buildModelInfo(): LlmModelInfo {
  return {
    id: TEST_MODEL_ID,
    providerId: TEST_PROVIDER_ID,
    displayName: 'Gemini Mock',
    capabilities: {
      contextWindow: CONTEXT_WINDOW_SIZE,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: true,
      supportsTools: true,
      supportsThinking: true,
      supportsPromptCache: false,
    },
  }
}

function createScriptedProvider(
  steps: readonly (readonly LlmStreamChunk[])[],
  capturedRequests: LlmStreamRequest[],
): LlmProvider {
  let cursor = 0
  return {
    id: TEST_PROVIDER_ID,
    displayName: 'Gemini Mock',
    listModels: () => [buildModelInfo()],
    async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
      capturedRequests.push(request)
      const stepChunks = steps[cursor] ?? []
      cursor += 1
      for (const chunk of stepChunks) {
        yield chunk
      }
    },
  }
}

describe('tool_use continuationToken seam', () => {
  const activeKernels: KernelHandle[] = []

  afterEach(async () => {
    while (activeKernels.length > 0) {
      const handle = activeKernels.pop()
      if (handle) {
        await handle.shutdown({
          reason: ShutdownReason.MANUAL,
          exitCode: CLEAN_EXIT_CODE,
        })
      }
    }
  })

  it('validates non-empty continuationToken in ContentBlockSchema and rejects empty string', () => {
    const valid = ContentBlockSchema.safeParse({
      type: ContentBlockType.TOOL_USE,
      id: TEST_TOOL_CALL_ID,
      name: TEST_TOOL_NAME,
      input: { value: 'hi' },
      continuationToken: TEST_CONTINUATION_TOKEN,
    })
    expect(valid.success).toBe(true)

    const empty = ContentBlockSchema.safeParse({
      type: ContentBlockType.TOOL_USE,
      id: TEST_TOOL_CALL_ID,
      name: TEST_TOOL_NAME,
      input: { value: 'hi' },
      continuationToken: '',
    })
    expect(empty.success).toBe(false)
  })

  it('preserves continuationToken through LlmService.complete() and omits when absent', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/agent-continuation-complete-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    const captured: LlmStreamRequest[] = []
    kernel.root.llm.registerProvider(
      createScriptedProvider(
        [
          [
            { type: 'message_start', model: TEST_MODEL_ID },
            {
              type: 'block_start',
              index: 0,
              blockType: 'tool_use',
              toolUseId: TEST_TOOL_CALL_ID,
              toolName: TEST_TOOL_NAME,
              continuationToken: TEST_CONTINUATION_TOKEN,
            },
            { type: 'tool_input_delta', index: 0, partialJson: '{"value":"ping"}' },
            { type: 'block_stop', index: 0 },
            {
              type: 'block_start',
              index: 1,
              blockType: 'tool_use',
              toolUseId: 'call_no_sig',
              toolName: TEST_TOOL_NAME,
            },
            { type: 'tool_input_delta', index: 1, partialJson: '{"value":"plain"}' },
            { type: 'block_stop', index: 1 },
            { type: 'message_stop', finishReason: FinishReason.TOOL_USE },
          ],
        ],
        captured,
      ),
    )

    const result = await kernel.root.llm.complete({
      modelId: TEST_MODEL_ID,
      system: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }],
      signal: new AbortController().signal,
    })

    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: TEST_TOOL_CALL_ID,
      name: TEST_TOOL_NAME,
      input: { value: 'ping' },
      continuationToken: TEST_CONTINUATION_TOKEN,
    })
    expect(result.content[1]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: 'call_no_sig',
      name: TEST_TOOL_NAME,
      input: { value: 'plain' },
    })
    expect('continuationToken' in (result.content[1] as object)).toBe(false)
  })

  it('round-trips continuationToken across TurnMachine, agent_events, and deriveMessages()', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/agent-continuation-turn-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    const appender = new EventAppender({
      db: createSessionDbHandle(kernel.root.db.kysely),
      ctx: kernel.root,
    })
    const inbox = createDurableInbox({ appender })
    const registry = createToolRegistry()
    registry.register({
      name: TEST_TOOL_NAME,
      description: 'Echo a value',
      inputSchema: z.object({ value: z.string() }).strict(),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(input) {
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: `echo:${input.value}` }],
        }
      },
    })
    const pipeline = createFiveGateToolPipeline(kernel.root, registry)
    const capturedRequests: LlmStreamRequest[] = []
    kernel.root.llm.registerProvider(
      createScriptedProvider(
        [
          [
            { type: 'message_start', model: TEST_MODEL_ID },
            {
              type: 'block_start',
              index: 0,
              blockType: 'tool_use',
              toolUseId: TEST_TOOL_CALL_ID,
              toolName: TEST_TOOL_NAME,
              continuationToken: TEST_CONTINUATION_TOKEN,
            },
            { type: 'tool_input_delta', index: 0, partialJson: '{"value":"hello"}' },
            { type: 'block_stop', index: 0 },
            { type: 'message_stop', finishReason: FinishReason.TOOL_USE },
          ],
          [
            { type: 'message_start', model: TEST_MODEL_ID },
            { type: 'block_start', index: 0, blockType: 'text' },
            { type: 'text_delta', index: 0, text: 'done' },
            { type: 'block_stop', index: 0 },
            { type: 'message_stop', finishReason: FinishReason.STOP },
          ],
        ],
        capturedRequests,
      ),
    )

    const session = await appender.createSession({
      conversationKey: 'test:continuation',
      platform: 'test',
      botId: 'bot-1',
      channelId: 'ch-1',
      modelId: TEST_MODEL_ID,
    })
    const turnMachine = new TurnMachine({
      ctx: kernel.root,
      llm: kernel.root.llm,
      appender,
      inbox,
      registry,
      pipeline,
      promptComposer: new PromptComposer(),
      config: AgentLoopConfigSchema.parse({ maxStepsPerTurn: TEST_MAX_STEPS_PER_TURN }),
      sessionId: session.id,
      turnId: 'turn-sig-1',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'call echo' }],
      principal: TEST_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await turnMachine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.finalText).toBe('done')

    // Second step replay request must carry the persisted continuationToken on tool_use.
    expect(capturedRequests).toHaveLength(2)
    const secondStepAssistant = capturedRequests[1]?.messages.find(
      (message) => message.role === 'assistant',
    )
    expect(secondStepAssistant?.content[0]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: TEST_TOOL_CALL_ID,
      name: TEST_TOOL_NAME,
      input: { value: 'hello' },
      continuationToken: TEST_CONTINUATION_TOKEN,
    })

    // Persisted tool.call event in agent_events must contain continuationToken.
    const events = await appender.loadEventsFromLatestReplace(session.id)
    const toolCallEvent = events.find(
      (event) => event.type === AgentEventType.TOOL_CALL && event.surface === EventSurface.APPEND,
    )
    expect(toolCallEvent?.payload.continuationToken).toBe(TEST_CONTINUATION_TOKEN)

    // Pure projection restores it identically.
    const projected = deriveMessages(events)
    const projectedAssistant = projected.find((message) => message.role === 'assistant')
    expect(projectedAssistant?.content[0]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: TEST_TOOL_CALL_ID,
      name: TEST_TOOL_NAME,
      input: { value: 'hello' },
      continuationToken: TEST_CONTINUATION_TOKEN,
    })
  })
})
