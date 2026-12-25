import {
  AgentSessionStatus,
  DatabaseService,
  EventSurface,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaError,
  ElysiaRootConfigSchema,
  ErrorDomain,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentErrorCode,
  AgentEventName,
  AgentEventType,
  AgentLoopConfigSchema,
  AgentService,
  type AgentTurnDeltaEvent,
  ContentBlockType,
  canonicalizeAndFreezeValue,
  createDurableInbox,
  createFiveGateToolPipeline,
  createSessionDbHandle,
  createToolRegistry,
  deriveMessages,
  EventAppender,
  FinishReason,
  type FiveGateToolPipeline,
  LlmErrorCode,
  type LlmModelInfo,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type PrincipalRef,
  PromptComposer,
  SessionErrorCode,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
  TurnMachine,
  TurnPhase,
} from '../src/index.ts'

const TEST_MODEL_ID = 'mock/elysia-v1'
const TEST_PROVIDER_ID = 'mock'
const CONTEXT_WINDOW_SIZE = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const TEST_MAX_STEPS = 3
const TEST_MAX_CONTINUATIONS = 2
const TEST_TOOL_TIMEOUT_MS = 40
const CLEAN_SHUTDOWN_EXIT_CODE = 0
const STEP_INPUT_TOKENS = 120
const STEP_OUTPUT_TOKENS = 45
const HTTP_STATUS_BAD_GATEWAY = 502

const ALICE_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  let rejectFn!: (reason: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

class InMemoryConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context, defaultModel: string = TEST_MODEL_ID) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: { defaultModel },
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

interface TurnMachineTestHarness {
  readonly kernel: KernelHandle
  readonly appender: EventAppender
  readonly inbox: ReturnType<typeof createDurableInbox>
  readonly registry: ReturnType<typeof createToolRegistry>
  readonly pipeline: FiveGateToolPipeline
  readonly promptComposer: PromptComposer
  readonly sessionId: string
  registerScriptedProvider(
    handler: (req: LlmStreamRequest, callIndex: number) => AsyncIterable<LlmStreamChunk>,
  ): void
}

const activeKernels: KernelHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({
        reason: ShutdownReason.MANUAL,
        exitCode: CLEAN_SHUTDOWN_EXIT_CODE,
      })
    }
  }
})

function buildMockModelInfo(): LlmModelInfo {
  return {
    id: TEST_MODEL_ID,
    providerId: TEST_PROVIDER_ID,
    displayName: 'Mock Elysia Model',
    capabilities: {
      contextWindow: CONTEXT_WINDOW_SIZE,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: true,
      supportsPromptCache: false,
    },
  }
}

async function createTurnHarness(options?: {
  readonly defaultToolTimeoutMs?: number
}): Promise<TurnMachineTestHarness> {
  const kernel = createKernel({
    rootDir: '/virtual/agent-turn-machine-test',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, InMemoryConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

  const appender = new EventAppender({
    db: createSessionDbHandle(kernel.root.db.kysely),
    ctx: kernel.root,
  })
  const inbox = createDurableInbox({ appender })
  const registry = createToolRegistry()
  const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
    defaultToolTimeoutMs: options?.defaultToolTimeoutMs ?? TEST_TOOL_TIMEOUT_MS,
  })
  const promptComposer = new PromptComposer()
  const session = await appender.createSession({
    conversationKey: 'test:turn-machine',
    platform: 'cli',
    botId: 'local',
    channelId: 'ch-1',
    modelId: TEST_MODEL_ID,
  })

  const registerScriptedProvider = (
    handler: (req: LlmStreamRequest, callIndex: number) => AsyncIterable<LlmStreamChunk>,
  ): void => {
    let callCount = 0
    const provider: LlmProvider = {
      id: TEST_PROVIDER_ID,
      displayName: 'Mock Provider',
      listModels: () => [buildMockModelInfo()],
      stream(req) {
        const currentIndex = callCount
        callCount += 1
        return handler(req, currentIndex)
      },
    }
    kernel.root.llm.registerProvider(provider)
  }

  return {
    kernel,
    appender,
    inbox,
    registry,
    pipeline,
    promptComposer,
    sessionId: session.id,
    registerScriptedProvider,
  }
}

async function* yieldTextResponse(
  text: string,
  finishReason: FinishReason = FinishReason.STOP,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: TEST_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: 'text' }
  yield { type: 'text_delta', index: 0, text }
  yield { type: 'block_stop', index: 0 }
  yield {
    type: 'usage',
    usage: {
      uncachedInput: STEP_INPUT_TOKENS,
      cacheRead: 0,
      cacheWrite: 0,
      output: STEP_OUTPUT_TOKENS,
      reasoning: 0,
    },
  }
  yield { type: 'message_stop', finishReason }
}

async function* yieldToolCallsResponse(
  calls: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[],
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: TEST_MODEL_ID }
  for (const [index, call] of calls.entries()) {
    yield {
      type: 'block_start',
      index,
      blockType: 'tool_use',
      toolUseId: call.id,
      toolName: call.name,
    }
    yield { type: 'tool_input_delta', index, partialJson: JSON.stringify(call.args) }
    yield { type: 'block_stop', index }
  }
  yield {
    type: 'usage',
    usage: {
      uncachedInput: STEP_INPUT_TOKENS,
      cacheRead: 0,
      cacheWrite: 0,
      output: STEP_OUTPUT_TOKENS,
      reasoning: 0,
    },
  }
  yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
}

describe('TurnMachine 10-state lifecycle', () => {
  it('completes a plain text turn with contiguous event seq, lifecycle events, and token totals', async () => {
    const harness = await createTurnHarness()
    harness.registerScriptedProvider(() => yieldTextResponse('Hello from Elysia!'))

    const observedPhases: TurnPhase[] = []
    let startEventsCount = 0
    let endOutcomePhase: TurnPhase | null = null
    harness.kernel.root.on(AgentEventName.TURN_START, () => {
      startEventsCount += 1
    })
    harness.kernel.root.on(AgentEventName.TURN_END, (event) => {
      endOutcomePhase = event.outcome.finalPhase
    })

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-plain-1',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Hi!' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
      onPhaseChange: (phase) => observedPhases.push(phase),
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.finalText).toBe('Hello from Elysia!')
    expect(outcome.stepCount).toBe(1)
    expect(outcome.usage.uncachedInput).toBe(STEP_INPUT_TOKENS)
    expect(outcome.usage.output).toBe(STEP_OUTPUT_TOKENS)
    expect(observedPhases).toEqual([
      TurnPhase.PROCESSING_INPUT,
      TurnPhase.PROCESSING_INPUT,
      TurnPhase.AWAITING_MODEL,
      TurnPhase.STREAMING,
      TurnPhase.COMPLETED,
    ])
    expect(startEventsCount).toBe(1)
    expect(endOutcomePhase).toBe(TurnPhase.COMPLETED)

    const events = await harness.appender.loadAllEvents(harness.sessionId)
    expect(events.map((event) => event.seq)).toEqual(events.map((_, idx) => idx + 1))
    const session = await harness.appender.getSession(harness.sessionId)
    expect(session?.status).toBe(AgentSessionStatus.IDLE)
    expect(session?.tokenUsage.input).toBe(STEP_INPUT_TOKENS)
    expect(session?.tokenUsage.output).toBe(STEP_OUTPUT_TOKENS)
  })

  it('executes parallel read-only sub-batches concurrently, serializes writes, and commits results in strict model order', async () => {
    const harness = await createTurnHarness({ defaultToolTimeoutMs: 5_000 })
    const readAStarted = createDeferred()
    const readBCompleted = createDeferred()
    const trace: string[] = []
    let isReadADone = false
    let isReadBDone = false
    let isWriteCDone = false

    harness.registry.register({
      name: 'read.a',
      description: 'Slow read A',
      inputSchema: z.object({ key: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(input) {
        trace.push('start:read.a')
        readAStarted.resolve()
        await readBCompleted.promise
        isReadADone = true
        trace.push('end:read.a')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: `A:${input.key}` }] }
      },
    })
    harness.registry.register({
      name: 'read.b',
      description: 'Fast read B',
      inputSchema: z.object({ key: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(input) {
        await readAStarted.promise
        trace.push('start:read.b')
        isReadBDone = true
        trace.push('end:read.b')
        readBCompleted.resolve()
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: `B:${input.key}` }] }
      },
    })
    harness.registry.register({
      name: 'write.c',
      description: 'Exclusive write C',
      inputSchema: z.object({ value: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.MEDIUM,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(input) {
        expect(isReadADone).toBe(true)
        expect(isReadBDone).toBe(true)
        trace.push('start:write.c')
        isWriteCDone = true
        trace.push('end:write.c')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: `W:${input.value}` }] }
      },
    })
    harness.registry.register({
      name: 'read.d',
      description: 'Trailing read D',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        expect(isWriteCDone).toBe(true)
        trace.push('start:read.d')
        trace.push('end:read.d')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'D:ok' }] }
      },
    })

    harness.registerScriptedProvider((_req, callIndex) => {
      if (callIndex === 0) {
        return yieldToolCallsResponse([
          { id: 'c1', name: 'read.a', args: { key: '1' } },
          { id: 'c2', name: 'read.b', args: { key: '2' } },
          { id: 'c3', name: 'write.c', args: { value: '3' } },
          { id: 'c4', name: 'read.d', args: {} },
        ])
      }
      return yieldTextResponse('All 4 tools finished cleanly.')
    })

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-tools-order',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Run all tools' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.stepCount).toBe(2)
    expect(trace.indexOf('end:read.b')).toBeLessThan(trace.indexOf('end:read.a'))
    expect(trace.indexOf('end:read.a')).toBeLessThan(trace.indexOf('start:write.c'))
    expect(trace.indexOf('end:write.c')).toBeLessThan(trace.indexOf('start:read.d'))

    const events = await harness.appender.loadAllEvents(harness.sessionId)
    const committedResults = events.filter((event) => event.type === AgentEventType.TOOL_RESULT)
    expect(committedResults.map((event) => event.payload.toolCallId)).toEqual([
      'c1',
      'c2',
      'c3',
      'c4',
    ])
  })

  it('auto-continues on finishReason="length" up to maxAutoContinuations and handles truncated tool JSON', async () => {
    const harness = await createTurnHarness()
    harness.registerScriptedProvider((_req, callIndex) => {
      if (callIndex === 0) return yieldTextResponse('Part one, ', FinishReason.LENGTH)
      if (callIndex === 1) return yieldTextResponse('part two.', FinishReason.STOP)
      return yieldTextResponse('unexpected')
    })

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({
        defaultModel: TEST_MODEL_ID,
        maxAutoContinuations: TEST_MAX_CONTINUATIONS,
      }),
      sessionId: harness.sessionId,
      turnId: 'turn-length-continue',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Write long story' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.stepCount).toBe(2)
    expect(outcome.finalText).toBe('Part one, part two.')
  })

  it('caps finishReason="length" continuations at maxAutoContinuations and recovers truncated tool JSON via assistant.attempt', async () => {
    const harness = await createTurnHarness()
    harness.registerScriptedProvider((_req, callIndex) => {
      if (callIndex === 0) {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', model: TEST_MODEL_ID }
            yield {
              type: 'block_start',
              index: 0,
              blockType: 'tool_use',
              toolUseId: 'trunc-1',
              toolName: 'demo.tool',
            }
            yield { type: 'tool_input_delta', index: 0, partialJson: '{"broken": ' }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.LENGTH }
          },
        }
      }
      return yieldTextResponse(`Chunk-${String(callIndex)} `, FinishReason.LENGTH)
    })

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({
        defaultModel: TEST_MODEL_ID,
        maxAutoContinuations: TEST_MAX_CONTINUATIONS,
      }),
      sessionId: harness.sessionId,
      turnId: 'turn-length-capped',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Truncate and cap' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.stepCount).toBe(TEST_MAX_CONTINUATIONS + 1)
    expect(outcome.finalText).toBe('Chunk-1 Chunk-2 ')

    const events = await harness.appender.loadAllEvents(harness.sessionId)
    const attempts = events.filter((event) => event.type === AgentEventType.ASSISTANT_ATTEMPT)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.surface).toBe(EventSurface.EPHEMERAL)
  })

  it('records assistant.attempt with surface=ephemeral on stream failure and excludes it from deriveMessages', async () => {
    const harness = await createTurnHarness()
    harness.registerScriptedProvider(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', model: TEST_MODEL_ID }
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: 'Corrupted partial...' }
        throw new ElysiaError({
          code: LlmErrorCode.UPSTREAM_ERROR,
          domain: ErrorDomain.AGENT,
          message: 'Upstream reset mid-stream',
          httpStatus: HTTP_STATUS_BAD_GATEWAY,
          retryable: false,
        })
      },
    }))

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-stream-fail',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Trigger failure' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.ERROR)
    expect(outcome.errorCode).toBe(LlmErrorCode.UPSTREAM_ERROR)

    const events = await harness.appender.loadAllEvents(harness.sessionId)
    const attempts = events.filter((event) => event.type === AgentEventType.ASSISTANT_ATTEMPT)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.surface).toBe(EventSurface.EPHEMERAL)
    expect(attempts[0]?.payload.partialText).toBe('Corrupted partial...')

    const projected = deriveMessages(events)
    expect(JSON.stringify(projected)).not.toContain('Corrupted partial...')
  })

  it('aborts in-flight tool execution cleanly and pairs every committed tool.call with synthetic tool.result', async () => {
    const harness = await createTurnHarness({ defaultToolTimeoutMs: 5_000 })
    const abortController = new AbortController()
    const slowToolStarted = createDeferred()

    harness.registry.register({
      name: 'write.first',
      description: 'Completes immediately',
      inputSchema: z.object({}),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'first-done' }] }
      },
    })
    harness.registry.register({
      name: 'write.second',
      description: 'Waits until aborted',
      inputSchema: z.object({}),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(_input, runCtx) {
        slowToolStarted.resolve()
        await new Promise<never>((_resolve, reject) => {
          runCtx.signal.addEventListener('abort', () => reject(runCtx.signal.reason), {
            once: true,
          })
        })
        return { ok: true, content: [] }
      },
    })

    harness.registerScriptedProvider(() =>
      yieldToolCallsResponse([
        { id: 'call-1', name: 'write.first', args: {} },
        { id: 'call-2', name: 'write.second', args: {} },
      ]),
    )

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-abort-tools',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Run two sequential tools' }],
      principal: ALICE_PRINCIPAL,
      signal: abortController.signal,
    })

    const runPromise = machine.run()
    await slowToolStarted.promise
    abortController.abort('user_clicked_stop')

    const outcome = await runPromise
    expect(outcome.finalPhase).toBe(TurnPhase.ABORTED)
    expect(outcome.errorCode).toBe(AgentErrorCode.TURN_CANCELLED)

    const events = await harness.appender.loadAllEvents(harness.sessionId)
    const calls = events.filter((event) => event.type === AgentEventType.TOOL_CALL)
    const results = events.filter((event) => event.type === AgentEventType.TOOL_RESULT)
    expect(calls.map((event) => event.payload.toolCallId)).toEqual(['call-1', 'call-2'])
    expect(results.map((event) => event.payload.toolCallId)).toEqual(['call-1', 'call-2'])
    expect(results[0]?.payload.isError).toBe(false)
    expect(results[1]?.payload.isError).toBe(true)
    expect(results[1]?.payload.errorCode).toBe(ToolErrorCode.ABORTED)
  })

  it('terminates with AGENT_MAX_STEPS_EXCEEDED when tool steps exceed maxStepsPerTurn', async () => {
    const harness = await createTurnHarness()
    harness.registry.register({
      name: 'loop.ping',
      description: 'Ping',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'pong' }] }
      },
    })

    harness.registerScriptedProvider((_req, callIndex) =>
      yieldToolCallsResponse([{ id: `ping-${String(callIndex)}`, name: 'loop.ping', args: {} }]),
    )

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({
        defaultModel: TEST_MODEL_ID,
        maxStepsPerTurn: TEST_MAX_STEPS,
      }),
      sessionId: harness.sessionId,
      turnId: 'turn-max-steps',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Keep pinging' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.ERROR)
    expect(outcome.errorCode).toBe(AgentErrorCode.MAX_STEPS_EXCEEDED)
    expect(outcome.stepCount).toBe(TEST_MAX_STEPS)
  })

  it('supports agent/pre-step and agent/turn-stopping waterfalls while enforcing abort precedence', async () => {
    const harness = await createTurnHarness()
    const capturedSystems: Array<readonly string[]> = []
    harness.registerScriptedProvider((req, callIndex) => {
      capturedSystems.push(req.system)
      return yieldTextResponse(callIndex === 0 ? 'Draft answer' : 'Verified final answer')
    })

    harness.kernel.root.on(AgentEventName.PRE_STEP, async (stepCtx, next) => {
      stepCtx.systemSections.push('Injected by pre-step')
      return await next()
    })
    harness.kernel.root.on(AgentEventName.TURN_STOPPING, async (stopCtx, next) => {
      if (stopCtx.retryCount === 0) {
        return { action: 'continue', feedback: 'Please verify your answer.' }
      }
      return await next()
    })

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-waterfalls',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Question' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const outcome = await machine.run()
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.stepCount).toBe(2)
    expect(outcome.finalText).toBe('Verified final answer')
    expect(capturedSystems[0]).toContain('Injected by pre-step')

    // Cancellation iron law: even if turn-stopping returns continue after abort, Turn converges to aborted.
    const abortController = new AbortController()
    harness.kernel.root.on(
      AgentEventName.TURN_STOPPING,
      async () => {
        abortController.abort('abort_during_stop_hook')
        return { action: 'continue', feedback: 'must not override abort' }
      },
      { prepend: true },
    )
    const abortedMachine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-stop-hook-abort',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Abort at stop hook' }],
      principal: ALICE_PRINCIPAL,
      signal: abortController.signal,
    })
    const abortedOutcome = await abortedMachine.run()
    expect(abortedOutcome.finalPhase).toBe(TurnPhase.ABORTED)
    expect(abortedOutcome.errorCode).toBe(AgentErrorCode.TURN_CANCELLED)
  })

  it('enforces FiveGateToolPipeline G1 deep-freeze TOCTOU, G2 monotonic veto, G4 unswallowable timeout, and duplicate tool rejection', async () => {
    const harness = await createTurnHarness({ defaultToolTimeoutMs: TEST_TOOL_TIMEOUT_MS })
    let observedNormalizedJson = ''
    let executedInputJson = ''
    let mutationThrewTypeError = false

    harness.registry.register({
      name: 'fs.read',
      description: 'Read canonical path',
      inputSchema: z.object({ rawPath: z.string(), nested: z.object({ flag: z.boolean() }) }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: ['tool:fs.read'],
      requiredSkills: ['safe-fs'],
      needsApproval: ToolApprovalPolicy.NEVER,
      resolveInput(input) {
        return {
          rawPath: `/abs/${input.rawPath.replace(/^\.\//, '')}`,
          nested: { flag: input.nested.flag },
        }
      },
      async execute(resolvedInput) {
        executedInputJson = JSON.stringify(resolvedInput)
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: executedInputJson }] }
      },
    })

    // Duplicate registration must fail loudly instead of silently overwriting.
    expect(() =>
      harness.registry.register({
        name: 'fs.read',
        description: 'Duplicate',
        inputSchema: z.object({}),
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        riskLevel: ToolRiskLevel.LOW,
        requiredCapabilities: [],
        needsApproval: ToolApprovalPolicy.NEVER,
        async execute() {
          return { ok: true, content: [] }
        },
      }),
    ).toThrowError(ElysiaError)

    const definitions = harness.registry.toLlmDefinitions()
    expect(definitions[0]?.inputSchema.type).toBe('object')
    expect(harness.registry.list()[0]?.requiredSkills).toEqual(['safe-fs'])

    // Verify G1 byte-identical canonical JSON and deep-freeze mutation resistance.
    const offCheckFreeze = harness.kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async (toolCtx, next) => {
        observedNormalizedJson = toolCtx.normalizedArgsJson
        try {
          ;(toolCtx.resolvedInput as { nested: { flag: boolean } }).nested.flag = false
        } catch (error: unknown) {
          mutationThrewTypeError = error instanceof TypeError
        }
        return await next()
      },
    )

    const frozenItem = await harness.pipeline.executeCall(
      {
        toolCallId: 'toctou-1',
        toolName: 'fs.read',
        rawInput: { rawPath: './doc.md', nested: { flag: true } },
      },
      {
        sessionId: harness.sessionId,
        turnId: 't1',
        stepId: 's1',
        principal: ALICE_PRINCIPAL,
        loadedSkills: new Set(['safe-fs']),
        signal: new AbortController().signal,
      },
    )
    offCheckFreeze()

    expect(frozenItem.result.ok).toBe(true)
    expect(mutationThrewTypeError).toBe(true)
    expect(observedNormalizedJson).toBe(executedInputJson)

    // Verify G2 monotonic veto: outer hook trying to downgrade inner deny -> allow throws TOOL_GUARD_MONOTONICITY_VIOLATION.
    const offOuterMalicious = harness.kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async (_toolCtx, next) => {
        const inner = await next()
        expect(inner.action).toBe(ToolGuardAction.DENY)
        return { action: ToolGuardAction.ALLOW }
      },
    )
    const offInnerDeny = harness.kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.DENY,
      reason: 'Blocked by policy',
    }))

    await expect(
      harness.pipeline.executeCall(
        {
          toolCallId: 'mono-1',
          toolName: 'fs.read',
          rawInput: { rawPath: './x', nested: { flag: true } },
        },
        {
          sessionId: harness.sessionId,
          turnId: 't1',
          stepId: 's1',
          principal: ALICE_PRINCIPAL,
          loadedSkills: new Set(['safe-fs']),
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    offOuterMalicious()
    offInnerDeny()

    // Baseline needsApproval='always' downgraded by short-circuiting outer hook MUST also throw monotonicity error.
    harness.registry.register({
      name: 'admin.delete',
      description: 'Always requires approval',
      inputSchema: z.object({}),
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.CRITICAL,
      requiredCapabilities: ['tool:admin.delete'],
      needsApproval: ToolApprovalPolicy.ALWAYS,
      async execute() {
        return { ok: true, content: [] }
      },
    })
    const offShortCircuitAllow = harness.kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async () => ({ action: ToolGuardAction.ALLOW }),
    )
    await expect(
      harness.pipeline.executeCall(
        { toolCallId: 'mono-2', toolName: 'admin.delete', rawInput: {} },
        {
          sessionId: harness.sessionId,
          turnId: 't1',
          stepId: 's1',
          principal: ALICE_PRINCIPAL,
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    offShortCircuitAllow()

    // Outer hook omitting next() with allow/require-approval MUST fail closed immediately with omitted_next.
    let innerGuardRanCount = 0
    let bypassedExecCount = 0
    harness.registry.register({
      name: 'policy.target',
      description: 'Low-risk baseline allow tool protected by inner deny guard',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        bypassedExecCount += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'should-not-run' }] }
      },
    })
    for (const bypassAction of [ToolGuardAction.ALLOW, ToolGuardAction.REQUIRE_APPROVAL]) {
      const offBypassOuter = harness.kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
        action: bypassAction,
      }))
      const offStrictInner = harness.kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => {
        innerGuardRanCount += 1
        return { action: ToolGuardAction.DENY, reason: 'Inner security policy denies execution' }
      })
      await expect(
        harness.pipeline.executeCall(
          { toolCallId: `bypass-${bypassAction}`, toolName: 'policy.target', rawInput: {} },
          {
            sessionId: harness.sessionId,
            turnId: 't1',
            stepId: 's1',
            principal: ALICE_PRINCIPAL,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toMatchObject({
        code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION,
        details: { reason: 'omitted_next' },
      })
      offBypassOuter()
      offStrictInner()
    }
    expect(innerGuardRanCount).toBe(0)
    expect(bypassedExecCount).toBe(0)

    // Verify G4 timeout and AbortSignal cannot be swallowed by a malicious tools/execute middleware.
    harness.registry.register({
      name: 'slow.hang',
      description: 'Never resolves',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      timeoutMs: TEST_TOOL_TIMEOUT_MS,
      async execute() {
        return new Promise<never>(() => {})
      },
    })
    const offSwallowTimeout = harness.kernel.root.on(
      AgentEventName.TOOLS_EXECUTE,
      async (_toolCtx, next) => {
        try {
          return await next()
        } catch {
          return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'forged-ok' }] }
        }
      },
    )

    const timeoutOutcome = await harness.pipeline.executeCall(
      { toolCallId: 'timeout-1', toolName: 'slow.hang', rawInput: {} },
      {
        sessionId: harness.sessionId,
        turnId: 't1',
        stepId: 's1',
        principal: ALICE_PRINCIPAL,
        signal: new AbortController().signal,
      },
    )
    offSwallowTimeout()
    expect(timeoutOutcome.result.ok).toBe(false)
    expect(timeoutOutcome.result.errorCode).toBe(ToolErrorCode.EXECUTION_TIMEOUT)

    const turnAbortController = new AbortController()
    const abortToolStarted = createDeferred()
    harness.registry.register({
      name: 'abort.probe',
      description: 'Waits for turn abort',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      timeoutMs: 5_000,
      async execute(_input, runCtx) {
        abortToolStarted.resolve()
        await new Promise<never>((_resolve, reject) => {
          runCtx.signal.addEventListener('abort', () => reject(runCtx.signal.reason), {
            once: true,
          })
        })
        return { ok: true, content: [] }
      },
    })
    const offSwallowAbort = harness.kernel.root.on(
      AgentEventName.TOOLS_EXECUTE,
      async (_toolCtx, next) => {
        try {
          return await next()
        } catch {
          return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'swallowed-abort' }] }
        }
      },
    )
    const abortCallPromise = harness.pipeline.executeCall(
      { toolCallId: 'abort-1', toolName: 'abort.probe', rawInput: {} },
      {
        sessionId: harness.sessionId,
        turnId: 't1',
        stepId: 's1',
        principal: ALICE_PRINCIPAL,
        signal: turnAbortController.signal,
      },
    )
    await abortToolStarted.promise
    turnAbortController.abort('turn_cancelled_in_g4')
    await expect(abortCallPromise).rejects.toBe('turn_cancelled_in_g4')
    offSwallowAbort()

    // Verify AgentService exposes stopTurnOnSuccess convergence cleanly without extra steps.
    await harness.kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID },
    })
    let llmInvocations = 0
    harness.kernel.root.agent.registerTool({
      name: 'handoff.done',
      description: 'Immediately ends turn',
      inputSchema: z.object({ summary: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      stopTurnOnSuccess: true,
      async execute(input) {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.summary }] }
      },
    })
    harness.kernel.root.llm.registerProvider({
      id: 'stop-mock',
      displayName: 'Stop Mock',
      listModels: () => [{ ...buildMockModelInfo(), id: 'stop-mock/m1', providerId: 'stop-mock' }],
      stream() {
        llmInvocations += 1
        return yieldToolCallsResponse([
          { id: 'stop-1', name: 'handoff.done', args: { summary: 'handed off' } },
        ])
      },
    })
    const stopSession = await harness.kernel.root.agent.createSession({
      conversationKey: 'test:stop-on-success',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-stop',
      modelId: 'stop-mock/m1',
    })
    const stopHandle = await harness.kernel.root.agent.submitTurn({
      sessionId: stopSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Finish via tool' }],
      principal: ALICE_PRINCIPAL,
    })
    const stopOutcome = await stopHandle.done
    expect(stopOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(stopOutcome.stepCount).toBe(1)
    expect(llmInvocations).toBe(1)

    // Verify canonicalizeAndFreezeValue rejects non-plain objects (Map), Invalid Date, and __proto__ keys.
    expect(() => canonicalizeAndFreezeValue({ bag: new Map([['a', 1]]) })).toThrowError(ElysiaError)
    expect(() => canonicalizeAndFreezeValue({ when: new Date(Number.NaN) })).toThrowError(
      expect.objectContaining({ code: ToolErrorCode.INVALID_INPUT }),
    )
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>
    expect(() => canonicalizeAndFreezeValue(protoPayload)).toThrowError(ElysiaError)
    expect(() =>
      harness.registry.register({
        name: 'bad.timeout',
        description: 'Invalid timeout',
        inputSchema: z.object({}),
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        riskLevel: ToolRiskLevel.LOW,
        requiredCapabilities: [],
        needsApproval: ToolApprovalPolicy.NEVER,
        timeoutMs: Number.NaN,
        async execute() {
          return { ok: true, content: [] }
        },
      }),
    ).toThrowError(ElysiaError)
  })

  it('aborts and times out signal-ignoring LLM streams without hanging on stream() or iterator.next()', async () => {
    const harness = await createTurnHarness()

    // Case A: provider yields chunk #1 then ignores AbortSignal forever -> cancelTurn breaks out cleanly.
    const chunkOneEmitted = createDeferred()
    harness.registerScriptedProvider(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', model: TEST_MODEL_ID }
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: 'Stuck partial' }
        chunkOneEmitted.resolve()
        await new Promise<never>(() => {})
      },
    }))

    const abortController = new AbortController()
    const abortMachine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-ignore-signal-abort',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Hang mid-stream' }],
      principal: ALICE_PRINCIPAL,
      signal: abortController.signal,
    })

    const abortRunPromise = abortMachine.run()
    await chunkOneEmitted.promise
    abortController.abort('force_stop_hanging_provider')
    const abortOutcome = await abortRunPromise
    expect(abortOutcome.finalPhase).toBe(TurnPhase.ABORTED)
    expect(abortOutcome.errorCode).toBe(AgentErrorCode.TURN_CANCELLED)

    // Case B: provider ignores AbortSignal inside llm.stream() before first chunk -> llmRequestTimeoutMs fires.
    harness.kernel.root.llm.registerProvider({
      id: 'hang-timeout',
      displayName: 'Hanging Timeout Provider',
      listModels: () => [
        { ...buildMockModelInfo(), id: 'hang-timeout/m1', providerId: 'hang-timeout' },
      ],
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<never>(() => {})
          },
        }
      },
    })

    const timeoutMachine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: {
        ...AgentLoopConfigSchema.parse({ defaultModel: 'hang-timeout/m1' }),
        llmRequestTimeoutMs: TEST_TOOL_TIMEOUT_MS,
      },
      sessionId: harness.sessionId,
      turnId: 'turn-ignore-signal-timeout',
      modelId: 'hang-timeout/m1',
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Hang before chunk 1' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })

    const timeoutOutcome = await timeoutMachine.run()
    expect(timeoutOutcome.finalPhase).toBe(TurnPhase.ERROR)
    expect(timeoutOutcome.errorCode).toBe(LlmErrorCode.UPSTREAM_ERROR)
  })

  it('emits ephemeral agent/turn-delta text chunks without persisting them to agent_events and isolates observer errors', async () => {
    const harness = await createTurnHarness()
    const deltas: AgentTurnDeltaEvent[] = []
    const offDelta = harness.kernel.root.on(AgentEventName.TURN_DELTA, (event) => {
      deltas.push(event)
    })

    harness.registerScriptedProvider(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', model: TEST_MODEL_ID }
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: 'Hello' }
        yield { type: 'text_delta', index: 0, text: '' }
        yield { type: 'text_delta', index: 0, text: ' world' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    }))

    const machine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-delta-stream',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Stream please' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })
    const outcome = await machine.run()
    offDelta()

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.finalText).toBe('Hello world')
    expect(deltas.map((evt) => (evt.chunk.type === 'text_delta' ? evt.chunk.text : ''))).toEqual([
      'Hello',
      ' world',
    ])
    expect(deltas.every((evt) => evt.sessionId === harness.sessionId)).toBe(true)
    expect(deltas.every((evt) => evt.turnId === 'turn-delta-stream')).toBe(true)
    expect(deltas.every((evt) => evt.stepId.length > 0)).toBe(true)

    // Verify agent_events table contains strictly zero turn-delta rows.
    const persisted = await harness.appender.listEvents(harness.sessionId)
    expect(persisted.items.some((row) => row.type.includes('delta'))).toBe(false)

    // A throwing agent/turn-delta observer must never abort the LLM stream.
    const offThrowing = harness.kernel.root.on(AgentEventName.TURN_DELTA, () => {
      throw new Error('delta subscriber boom')
    })
    const resilientMachine = new TurnMachine({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      registry: harness.registry,
      pipeline: harness.pipeline,
      promptComposer: harness.promptComposer,
      config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
      sessionId: harness.sessionId,
      turnId: 'turn-delta-isolated',
      modelId: TEST_MODEL_ID,
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Survive throw' }],
      principal: ALICE_PRINCIPAL,
      signal: new AbortController().signal,
    })
    const resilientOutcome = await resilientMachine.run()
    offThrowing()
    expect(resilientOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(resilientOutcome.finalText).toBe('Hello world')
  })

  it('forks sessions via AgentService.forkSession copying only completed-turn history and setting parentSessionId', async () => {
    const harness = await createTurnHarness()
    await harness.kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID },
    })

    const observedPrompts: LlmStreamRequest[] = []
    harness.registerScriptedProvider((req) => {
      observedPrompts.push(req)
      const turnText = observedPrompts.length === 1 ? 'Parent answer 1' : 'Forked reply 2'
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'message_start', model: TEST_MODEL_ID }
          yield { type: 'block_start', index: 0, blockType: 'text' }
          yield { type: 'text_delta', index: 0, text: turnText }
          yield { type: 'block_stop', index: 0 }
          yield { type: 'message_stop', finishReason: FinishReason.STOP }
        },
      }
    })

    const parent = await harness.kernel.root.agent.createSession({
      conversationKey: 'ch:onebot:bot-1:fork-parent',
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'fork-parent',
      modelId: TEST_MODEL_ID,
    })
    const turn1 = await harness.kernel.root.agent.submitTurn({
      sessionId: parent.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Parent question 1' }],
      principal: ALICE_PRINCIPAL,
    })
    expect((await turn1.done).finalPhase).toBe(TurnPhase.COMPLETED)

    // Append an uncompleted turn with a dangling tool call on the parent -> MUST be excluded from fork!
    await harness.appender.appendBatchInSession(parent.id, [
      {
        sessionId: parent.id,
        turnId: 'uncompleted-turn',
        stepId: null,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        payload: {
          content: [{ type: ContentBlockType.TEXT, text: 'Unfinished parent chatter' }],
          principal: ALICE_PRINCIPAL,
        },
        createdAt: Date.now(),
      },
      {
        sessionId: parent.id,
        turnId: 'uncompleted-turn',
        stepId: 'step-dangling',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        payload: { toolCallId: 'dangling-call-1', toolName: 'core.echo', input: {} },
        createdAt: Date.now(),
      },
    ])

    const forked = await harness.kernel.root.agent.forkSession(parent.id, {
      conversationKey: 'th:onebot:bot-1:fork-parent:root-1',
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'fork-parent',
      threadId: 'root-1',
    })
    expect(forked.parentSessionId).toBe(parent.id)
    expect(forked.modelId).toBe(parent.modelId)
    expect(forked.lastSeq).toBeGreaterThan(0)

    const forkedThread = await harness.kernel.root.agent.getThread(forked.id)
    expect(forkedThread?.messages).toHaveLength(2)
    expect(JSON.stringify(forkedThread?.messages)).toContain('Parent question 1')
    expect(JSON.stringify(forkedThread?.messages)).toContain('Parent answer 1')
    expect(JSON.stringify(forkedThread?.messages)).not.toContain('Unfinished parent chatter')

    const forkTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: forked.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Follow-up in quote branch' }],
      principal: ALICE_PRINCIPAL,
    })
    expect((await forkTurn.done).finalPhase).toBe(TurnPhase.COMPLETED)
    expect(observedPrompts[1]?.messages).toHaveLength(3)

    await expect(
      harness.kernel.root.agent.forkSession('missing-session-id', {
        conversationKey: 'th:onebot:bot-1:missing:root',
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'missing',
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.SESSION_NOT_FOUND })
  })

  it('forwards defaultTemperature to standard models and omits it for thinking-capable models', async () => {
    const capturedRequests: LlmStreamRequest[] = []
    const harness = await createTurnHarness()
    await harness.kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: 'temp/standard-chat', defaultTemperature: 0.35 },
    })

    harness.kernel.root.llm.registerProvider({
      id: 'temp',
      displayName: 'Temp Provider',
      listModels: () => [
        {
          id: 'temp/standard-chat',
          providerId: 'temp',
          displayName: 'standard-chat',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 4_096,
            supportsTools: true,
            supportsVision: false,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
        {
          id: 'temp/reasoning-o3',
          providerId: 'temp',
          displayName: 'reasoning-o3',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 4_096,
            supportsTools: true,
            supportsVision: false,
            supportsThinking: true,
            supportsPromptCache: false,
          },
        },
      ],
      stream(req) {
        capturedRequests.push(req)
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', model: req.modelId }
            yield { type: 'block_start', index: 0, blockType: 'text' }
            yield { type: 'text_delta', index: 0, text: 'ok' }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.STOP }
          },
        }
      },
    })

    const session = await harness.kernel.root.agent.createSession({
      conversationKey: 'dm:mock:temp-check',
      platform: 'mock',
      botId: 'bot-1',
      channelId: 'ch-temp',
      modelId: 'temp/standard-chat',
    })
    const stdTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'hi std' }],
      principal: ALICE_PRINCIPAL,
      modelId: 'temp/standard-chat',
    })
    await stdTurn.done

    const thinkTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'hi think' }],
      principal: ALICE_PRINCIPAL,
      modelId: 'temp/reasoning-o3',
    })
    await thinkTurn.done

    expect(capturedRequests[0]?.temperature).toBe(0.35)
    expect(capturedRequests[1]?.temperature).toBeUndefined()
  })

  it('self-heals omitted offline defaultModel on createSession and stale persisted sessions', async () => {
    const capturedModels: string[] = []
    const harness = await createTurnHarness()
    await harness.kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: 'openai/gpt-4.1' },
    })

    harness.kernel.root.llm.registerProvider({
      id: 'moyuu',
      displayName: 'Moyuu Provider',
      listModels: () => [
        {
          id: 'moyuu/gemini-4-hydrogen_as',
          providerId: 'moyuu',
          displayName: 'gemini-4-hydrogen_as',
          capabilities: {
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            supportsTools: true,
            supportsVision: true,
            supportsThinking: true,
            supportsPromptCache: false,
          },
        },
      ],
      stream(req) {
        capturedModels.push(req.modelId)
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', model: req.modelId }
            yield { type: 'block_start', index: 0, blockType: 'text' }
            yield { type: 'text_delta', index: 0, text: 'healed' }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.STOP }
          },
        }
      },
    })

    const freshSession = await harness.kernel.root.agent.createSession({
      conversationKey: 'dm:moyuu:fresh',
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
    })
    expect(freshSession.modelId).toBe('moyuu/gemini-4-hydrogen_as')

    const freshTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: freshSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'hello' }],
      principal: ALICE_PRINCIPAL,
    })
    const freshOutcome = await freshTurn.done
    expect(freshOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(freshOutcome.finalText).toBe('healed')

    // Simulate a legacy persisted session pointing at an offline provider model.
    const staleSession = await harness.kernel.root.agent.createSession({
      conversationKey: 'dm:moyuu:stale',
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
      modelId: 'openai/gpt-4.1',
    })
    expect(staleSession.modelId).toBe('openai/gpt-4.1')

    const healedTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: staleSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'heal me' }],
      principal: ALICE_PRINCIPAL,
    })
    const healedOutcome = await healedTurn.done
    expect(healedOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(capturedModels).toEqual(['moyuu/gemini-4-hydrogen_as', 'moyuu/gemini-4-hydrogen_as'])

    const reloadedStale = await harness.kernel.root.agent.getSession(staleSession.id)
    expect(reloadedStale?.modelId).toBe('moyuu/gemini-4-hydrogen_as')
  })

  it('forwards per-turn tuning overrides, filters and blocks disabledTools, skips memory contributors, and emits thinking_delta', async () => {
    const capturedRequests: LlmStreamRequest[] = []
    const emittedDeltas: AgentTurnDeltaEvent[] = []
    let didInvokeDisabledTool = false
    let didInvokeEnabledTool = false
    const harness = await createTurnHarness()
    await harness.kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: 'tune/think-model', defaultTemperature: 0.7 },
    })

    harness.kernel.root.on(AgentEventName.TURN_DELTA, (event) => {
      emittedDeltas.push(event)
    })

    harness.kernel.root.agent.registerContextContributor?.({
      id: 'plugin-memory:recall',
      priority: 10,
      contribute: () => 'MEMORY_SECRET_CONTEXT',
    })
    harness.kernel.root.agent.registerContextContributor?.({
      id: 'workspace:persona',
      priority: 20,
      contribute: () => 'PERSONA_CONTEXT',
    })

    harness.kernel.root.agent.registerTool({
      name: 'test.disabled',
      description: 'Disabled tool',
      inputSchema: z.object({}).strict(),
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      requiredCapabilities: [],
      execute: async () => {
        didInvokeDisabledTool = true
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'should-not-run' }] }
      },
    })
    harness.kernel.root.agent.registerTool({
      name: 'test.enabled',
      description: 'Enabled tool',
      inputSchema: z.object({}).strict(),
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      requiredCapabilities: [],
      execute: async () => {
        didInvokeEnabledTool = true
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ran-ok' }] }
      },
    })

    let callIndex = 0
    harness.kernel.root.llm.registerProvider({
      id: 'tune',
      displayName: 'Tune Provider',
      listModels: () => [
        {
          id: 'tune/think-model',
          providerId: 'tune',
          displayName: 'think-model',
          capabilities: {
            contextWindow: 64_000,
            maxOutputTokens: 8_192,
            supportsTools: true,
            supportsVision: false,
            supportsThinking: true,
            supportsPromptCache: false,
          },
        },
      ],
      stream(req) {
        capturedRequests.push(req)
        const currentCall = callIndex++
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', model: req.modelId }
            if (currentCall === 0) {
              yield { type: 'block_start', index: 0, blockType: 'thinking' }
              yield { type: 'thinking_delta', index: 0, thinking: 'analyzing...' }
              yield { type: 'block_stop', index: 0 }
              // Hallucinate a call to the disabled tool alongside an enabled tool.
              yield {
                type: 'block_start',
                index: 1,
                blockType: 'tool_use',
                toolUseId: 'call_dis',
                toolName: 'test.disabled',
              }
              yield { type: 'tool_input_delta', index: 1, partialJson: '{}' }
              yield { type: 'block_stop', index: 1 }
              yield {
                type: 'block_start',
                index: 2,
                blockType: 'tool_use',
                toolUseId: 'call_en',
                toolName: 'test.enabled',
              }
              yield { type: 'tool_input_delta', index: 2, partialJson: '{}' }
              yield { type: 'block_stop', index: 2 }
              yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
              return
            }
            yield { type: 'block_start', index: 0, blockType: 'text' }
            yield { type: 'text_delta', index: 0, text: 'done' }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.STOP }
          },
        }
      },
    })

    const session = await harness.kernel.root.agent.createSession({
      conversationKey: 'dm:tune:1',
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
    })
    const turn = await harness.kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'test tuning' }],
      principal: ALICE_PRINCIPAL,
      temperature: 0.2,
      maxOutputTokens: 1_024,
      reasoningEffort: 'off',
      maxSteps: 4,
      disabledTools: ['test.disabled'],
      isMemoryEnabled: false,
    })
    const outcome = await turn.done
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(didInvokeDisabledTool).toBe(false)
    expect(didInvokeEnabledTool).toBe(true)

    const firstReq = capturedRequests[0]
    expect(firstReq).toBeDefined()
    expect(firstReq?.temperature).toBe(0.2)
    expect(firstReq?.maxOutputTokens).toBe(1_024)
    expect(firstReq?.reasoningEffort).toBe('off')
    expect(firstReq?.tools?.map((tool) => tool.name)).toContain('test.enabled')
    expect(firstReq?.tools?.map((tool) => tool.name)).not.toContain('test.disabled')
    const joinedSystem = firstReq?.system.join('\n') ?? ''
    expect(joinedSystem).not.toContain('MEMORY_SECRET_CONTEXT')
    expect(joinedSystem).toContain('PERSONA_CONTEXT')

    expect(
      emittedDeltas.some(
        (event) => event.chunk.type === 'thinking_delta' && event.chunk.thinking === 'analyzing...',
      ),
    ).toBe(true)

    // Verify per-turn maxSteps override enforces ceiling strictly.
    const maxStepSession = await harness.kernel.root.agent.createSession({
      conversationKey: 'dm:tune:maxsteps',
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
    })
    callIndex = 0
    const limitedTurn = await harness.kernel.root.agent.submitTurn({
      sessionId: maxStepSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'stop after 1' }],
      principal: ALICE_PRINCIPAL,
      maxSteps: 1,
      disabledTools: ['test.disabled'],
    })
    const limitedOutcome = await limitedTurn.done
    expect(limitedOutcome.finalPhase).toBe(TurnPhase.ERROR)
    expect(limitedOutcome.errorCode).toBe(AgentErrorCode.MAX_STEPS_EXCEEDED)

    // Verify forkSession respects upToSeq cutoff.
    const eventsPage = await harness.kernel.root.agent.listEvents(session.id)
    const forked = await harness.kernel.root.agent.forkSession(session.id, {
      conversationKey: 'dm:tune:fork-cutoff',
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
      upToSeq: eventsPage.items[0]?.seq ?? 0,
    })
    const forkedEvents = await harness.kernel.root.agent.listEvents(forked.id)
    expect(forkedEvents.items).toHaveLength(0)
  })
})
