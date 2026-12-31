import { DatabaseService, EventSurface, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaError,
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
  AgentErrorCode,
  type AgentEventRecord,
  AgentEventType,
  AgentService,
  ContentBlockType,
  createDurableInbox,
  createSessionDbHandle,
  EventAppender,
  extractCompletedTurnPrefix,
  FinishReason,
  InboxMode,
  type LlmModelInfo,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type PrincipalRef,
  PromptSectionSlot,
  seedForkedSessionEvents,
  ToolApprovalMode,
  ToolApprovalPolicy,
  ToolCategory,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
  TurnExecutionMode,
  TurnPhase,
} from '../src/index.ts'

const PRIMARY_MODEL_ID = 'mock/primary-v1'
const SECONDARY_MODEL_ID = 'mock/secondary-v1'
const TEST_PROVIDER_ID = 'mock'
const TEST_ROOT_DIR = '/virtual/agent-audit-regressions'
const SOURCE_SESSION_ID = 'sess-src'
const TEST_PLATFORM = 'cli'
const TEST_BOT_ID = 'bot'
const TEST_CHANNEL_ID = 'ch'
const TEST_OWNER_USER_ID = 'alice'
const BASE_TIMESTAMP_MS = 1_700_000_000_000
const DEFAULT_MAX_QUEUED_TURNS = 2
const TEST_MAX_CONCURRENT_TURNS = 4
const CONTEXT_WINDOW_TOKENS = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const CLEAN_EXIT_CODE = 0
const POLL_INTERVAL_MS = 10
const POLL_TIMEOUT_MS = 2_000
const DISABLED_LLM_RETRIES = 0
const SINGLE_QUEUED_TURN_LIMIT = 1
const TAIL_TEST_EVENT_COUNT = 5
const TAIL_TEST_PAGE_LIMIT = 2
const ALLOWED_TOOL_NAME = 'tool_a'
const DISALLOWED_TOOL_NAME = 'tool_b'
const FORBIDDEN_TOOL_CALL_ID = 'call_forbidden_b'
const LOW_RISK_WRITE_TOOL_NAME = 'workspace_write_low'
const DESTRUCTIVE_TOOL_NAME = 'workspace_wipe_high'
const RBAC_DENIED_TOOL_NAME = 'rbac_forbidden_tool'
const PLAN_MODE_READ_TOOL_NAME = 'plan_read'
const PLAN_MODE_WRITE_TOOL_NAME = 'plan_write'
const PLAN_MODE_WRITE_CALL_ID = 'call_plan_write_blocked'
const READ_CALL_ID = 'call_read_1'
const WRITE_CALL_ID = 'call_write_1'
const WIPE_CALL_ID = 'call_wipe_1'
const RBAC_DENIED_CALL_ID = 'call_rbac_1'
const APPROVER_USER_ID = 'admin-approver'
const PROFILE_IM_PERSONA_ID = 'im:persona'
const PROFILE_SUPER_AGENT_ID = 'super-agent'
const PROFILE_HARNESS_TOOL_NAME = 'harness.bash'
const PROFILE_IM_ZETA_TOOL_NAME = 'im.zeta'
const PROFILE_IM_ALPHA_TOOL_NAME = 'im.alpha'
const PROFILE_DENIED_CALL_ID = 'call-denied-harness'
const PROFILE_DEFAULT_IDENTITY_TOKEN = 'DEFAULT_GENERIC_AGENT_IDENTITY'
const PROFILE_DEFAULT_RUNTIME_TOKEN = 'DEFAULT_RUNTIME_CONTEXT_BOILERPLATE'
const PROFILE_HARNESS_GUIDANCE_TOKEN = 'HARNESS_BASH_GUIDANCE_TOKEN'
const PROFILE_IM_ZETA_GUIDANCE_TOKEN = 'IM_ZETA_GUIDANCE_TOKEN'
const PROFILE_PURE_PERSONA_VOICE_TOKEN = 'PURE_PERSONA_VOICE'
const PROFILE_SORT_LOCALE = 'en-US'

const ALICE_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

const BOB_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'bob',
  displayName: 'Bob',
  role: 'member',
  isAdmin: false,
})

interface Deferred {
  readonly promise: Promise<void>
  resolve(): void
}

function createDeferred(): Deferred {
  let resolveFn!: () => void
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

class RegressionConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context, maxQueuedTurnsPerSession: number = DEFAULT_MAX_QUEUED_TURNS) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: {
        defaultModel: PRIMARY_MODEL_ID,
        maxConcurrentTurns: TEST_MAX_CONCURRENT_TURNS,
        maxQueuedTurnsPerSession,
      },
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

function buildModelInfo(id: string): LlmModelInfo {
  return {
    id,
    providerId: TEST_PROVIDER_ID,
    displayName: id,
    capabilities: {
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      supportsPromptCache: false,
    },
  }
}

async function waitUntil(predicate: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error('Timed out waiting for condition')
}

async function* yieldCompleteText(text: string): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: PRIMARY_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: ContentBlockType.TEXT }
  yield { type: 'text_delta', index: 0, text }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.STOP }
}

async function* yieldToolCallChunk(
  toolUseId: string,
  toolName: string,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: PRIMARY_MODEL_ID }
  yield {
    type: 'block_start',
    index: 0,
    blockType: ContentBlockType.TOOL_USE,
    toolUseId,
    toolName,
  }
  yield { type: 'tool_input_delta', index: 0, partialJson: '{}' }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
}

function createScriptedToolStream(
  steps: readonly { readonly toolCallId: string; readonly toolName: string }[],
  finalText: string,
  onRequest?: (req: LlmStreamRequest) => void,
): (req: LlmStreamRequest) => AsyncIterable<LlmStreamChunk> {
  let stepIndex = 0
  return (req) => ({
    async *[Symbol.asyncIterator]() {
      onRequest?.(req)
      const currentStep = steps[stepIndex]
      stepIndex += 1
      if (currentStep) {
        yield* yieldToolCallChunk(currentStep.toolCallId, currentStep.toolName)
        return
      }
      yield* yieldCompleteText(finalText)
    },
  })
}

const activeKernels: KernelHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({
        reason: ShutdownReason.MANUAL,
        exitCode: CLEAN_EXIT_CODE,
      })
    }
  }
})

async function createRegressionHarness(options?: {
  readonly maxQueuedTurnsPerSession?: number
  readonly llmTransientMaxRetries?: number
  readonly streamFn?: (req: LlmStreamRequest) => AsyncIterable<LlmStreamChunk>
}): Promise<{
  readonly kernel: KernelHandle
  readonly appender: EventAppender
  readonly inbox: ReturnType<typeof createDurableInbox>
}> {
  const kernel = createKernel({
    rootDir: TEST_ROOT_DIR,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  const maxQueuedTurnsPerSession = options?.maxQueuedTurnsPerSession ?? DEFAULT_MAX_QUEUED_TURNS

  await kernel.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    RegressionConfigService,
    maxQueuedTurnsPerSession,
  )
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
    defaultMaxRetries: DISABLED_LLM_RETRIES,
  })
  kernel.root.llm.registerProvider({
    id: TEST_PROVIDER_ID,
    displayName: TEST_PROVIDER_ID,
    listModels: () => [buildModelInfo(PRIMARY_MODEL_ID), buildModelInfo(SECONDARY_MODEL_ID)],
    stream: (req) => (options?.streamFn ? options.streamFn(req) : yieldCompleteText('ok')),
  })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
    loopConfig: {
      llmTransientMaxRetries: options?.llmTransientMaxRetries ?? DISABLED_LLM_RETRIES,
      maxQueuedTurnsPerSession,
    },
  })

  const dbHandle = createSessionDbHandle(kernel.root.db.kysely)
  const appender = new EventAppender({ db: dbHandle, ctx: kernel.root })
  const inbox = createDurableInbox({ appender, db: dbHandle })
  return { kernel, appender, inbox }
}

function createTestSession(kernel: KernelHandle, conversationKey: string) {
  return kernel.root.agent.createSession({
    conversationKey,
    platform: TEST_PLATFORM,
    botId: TEST_BOT_ID,
    channelId: TEST_CHANNEL_ID,
    threadId: null,
    ownerUserId: TEST_OWNER_USER_ID,
  })
}

function createTestEvent(
  seq: number,
  turnId: string,
  type: AgentEventType,
  surface: EventSurface,
  payload: Record<string, unknown> = {},
): AgentEventRecord {
  return Object.freeze({
    sessionId: SOURCE_SESSION_ID,
    seq,
    turnId,
    stepId: null,
    type,
    surface,
    payload,
    createdAt: BASE_TIMESTAMP_MS + seq,
  })
}

function registerReadOnlyTestTool(
  kernel: KernelHandle,
  name: string,
  description: string,
  text: string,
  onInvoke?: () => void,
  extra?: { readonly category?: ToolCategory; readonly guidance?: string },
): void {
  kernel.root.agent.registerTool({
    name,
    description,
    inputSchema: z.object({}).strict(),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    needsApproval: ToolApprovalPolicy.NEVER,
    requiredCapabilities: [],
    ...(extra?.category !== undefined ? { category: extra.category } : {}),
    ...(extra?.guidance !== undefined ? { guidance: extra.guidance } : {}),
    execute: async () => {
      onInvoke?.()
      return {
        ok: true,
        isRetryable: false,
        content: [{ type: ContentBlockType.TEXT, text }],
      }
    },
  })
}

function registerMutatingTestTool(
  kernel: KernelHandle,
  params: {
    readonly name: string
    readonly isDestructive: boolean
    readonly riskLevel: ToolRiskLevel
    readonly needsApproval: ToolApprovalPolicy
    readonly onInvoke?: () => void
  },
): void {
  kernel.root.agent.registerTool({
    name: params.name,
    description: `Mutating test tool ${params.name}`,
    inputSchema: z.object({}).strict(),
    readOnly: false,
    destructive: params.isDestructive,
    concurrencySafe: false,
    riskLevel: params.riskLevel,
    needsApproval: params.needsApproval,
    requiredCapabilities: [],
    execute: async () => {
      params.onInvoke?.()
      return {
        ok: true,
        isRetryable: false,
        content: [{ type: ContentBlockType.TEXT, text: `${params.name}:ok` }],
      }
    },
  })
}

describe('A02 reply-seq fork and chained fork preservation', () => {
  it('preserves completed turn when upToSeq targets assistant.message and excludes unpaired tool calls', () => {
    const events: AgentEventRecord[] = [
      createTestEvent(1, 't1', AgentEventType.USER_MESSAGE, EventSurface.APPEND, {
        content: [{ type: ContentBlockType.TEXT, text: 'hi' }],
      }),
      createTestEvent(2, 't1', AgentEventType.ASSISTANT_MESSAGE, EventSurface.APPEND, {
        content: [{ type: ContentBlockType.TEXT, text: 'step 1' }],
      }),
      createTestEvent(3, 't1', AgentEventType.TOOL_CALL, EventSurface.APPEND, {
        toolCallId: 'call_1',
        toolName: 'read_file',
      }),
      createTestEvent(4, 't1', AgentEventType.TOOL_RESULT, EventSurface.APPEND, {
        toolCallId: 'call_1',
        content: 'data',
      }),
      createTestEvent(5, 't1', AgentEventType.ASSISTANT_MESSAGE, EventSurface.APPEND, {
        content: [{ type: ContentBlockType.TEXT, text: 'final reply' }],
      }),
      createTestEvent(6, 't1', AgentEventType.TURN_COMPLETED, EventSurface.EPHEMERAL, {}),
    ]

    const atFinalReply = extractCompletedTurnPrefix(events, 5)
    expect(atFinalReply.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(atFinalReply.completedTurnIds).toEqual(['t1'])

    const midToolCall = extractCompletedTurnPrefix(events, 3)
    expect(midToolCall.events.map((event) => event.seq)).toEqual([1, 2])
  })

  it('seeds ephemeral turn.completed markers so chained forks retain prior turns', async () => {
    const { kernel, appender } = await createRegressionHarness()
    const source = await createTestSession(kernel, 'conv-chain-src')
    const prefix = extractCompletedTurnPrefix([
      createTestEvent(1, 't1', AgentEventType.USER_MESSAGE, EventSurface.APPEND, {
        content: [{ type: ContentBlockType.TEXT, text: 'q1' }],
      }),
      createTestEvent(2, 't1', AgentEventType.ASSISTANT_MESSAGE, EventSurface.APPEND, {
        content: [{ type: ContentBlockType.TEXT, text: 'a1' }],
      }),
      createTestEvent(3, 't1', AgentEventType.TURN_COMPLETED, EventSurface.EPHEMERAL, {}),
    ])

    const child1 = await createTestSession(kernel, 'conv-chain-c1')
    await seedForkedSessionEvents(appender, child1.id, prefix.events)

    const child2 = await kernel.root.agent.forkSession(child1.id, {
      conversationKey: 'conv-chain-c2',
      platform: TEST_PLATFORM,
      botId: TEST_BOT_ID,
      channelId: TEST_CHANNEL_ID,
      threadId: null,
      ownerUserId: TEST_OWNER_USER_ID,
    })
    const child2Events = await appender.loadAllEvents(child2.id)
    expect(child2Events.filter((event) => event.surface !== EventSurface.EPHEMERAL)).toHaveLength(2)
    expect(source.id).not.toBe(child2.id)
  })
})

describe('A03 / A04 / A10 / A11 session cancellation, queue capacity, model mutation, and FIFO wakeup', () => {
  it('A03 cancelSession clears pending steer directives so no replacement turn starts', async () => {
    const started = createDeferred()
    const release = createDeferred()
    let invocations = 0

    const { kernel, inbox } = await createRegressionHarness({
      streamFn: () => ({
        async *[Symbol.asyncIterator]() {
          invocations += 1
          started.resolve()
          await release.promise
          yield* yieldCompleteText('done')
        },
      }),
    })

    const session = await createTestSession(kernel, 'conv-a03')
    const activeHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'first' }],
      principal: ALICE_PRINCIPAL,
    })
    await started.promise

    await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'steer after stop' }],
      principal: ALICE_PRINCIPAL,
      inboxMode: InboxMode.STEER,
    })
    await kernel.root.agent.cancelSession(session.id, 'user_stop')
    release.resolve()
    await activeHandle.done

    const pendingAfterCancel = await inbox.listPending(session.id)
    expect(pendingAfterCancel.steer).toHaveLength(0)
    expect(pendingAfterCancel.followup).toHaveLength(0)
    expect(invocations).toBe(1)
  })

  it('A04 & A10 enforces queue limit on downgraded steer without mutating session.modelId on rejection', async () => {
    const started = createDeferred()
    const release = createDeferred()

    const { kernel } = await createRegressionHarness({
      maxQueuedTurnsPerSession: SINGLE_QUEUED_TURN_LIMIT,
      streamFn: () => ({
        async *[Symbol.asyncIterator]() {
          started.resolve()
          await release.promise
          yield* yieldCompleteText('active')
        },
      }),
    })

    const session = await createTestSession(kernel, 'conv-a04-a10')
    const activeHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'run' }],
      principal: ALICE_PRINCIPAL,
    })
    await started.promise

    // Bob's steer downgrades to followup and fills maxQueuedTurnsPerSession = 1.
    const queuedHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'bob steer 1' }],
      principal: BOB_PRINCIPAL,
      inboxMode: InboxMode.STEER,
    })
    expect(queuedHandle.inboxMode).toBe(InboxMode.FOLLOWUP)

    let caughtError: unknown
    try {
      await kernel.root.agent.submitTurn({
        sessionId: session.id,
        content: [{ type: ContentBlockType.TEXT, text: 'bob steer 2' }],
        principal: BOB_PRINCIPAL,
        inboxMode: InboxMode.STEER,
        modelId: SECONDARY_MODEL_ID,
      })
    } catch (error: unknown) {
      caughtError = error
    }

    expect(ElysiaError.is(caughtError)).toBe(true)
    expect((caughtError as ElysiaError).code).toBe(AgentErrorCode.CONCURRENCY_LIMIT)
    const persisted = await kernel.root.agent.getSession(session.id)
    expect(persisted?.modelId).toBe(PRIMARY_MODEL_ID)

    release.resolve()
    await activeHandle.done
    await queuedHandle.done
  })

  it('A11 queues incoming user message behind existing persisted pending items to preserve FIFO', async () => {
    const executionOrder: string[] = []
    const { kernel, inbox } = await createRegressionHarness({
      streamFn: () => ({
        async *[Symbol.asyncIterator]() {
          yield* yieldCompleteText('fifo-ok')
        },
      }),
    })

    const session = await createTestSession(kernel, 'conv-a11')
    await inbox.enqueue({
      sessionId: session.id,
      inboxId: 'subagent-result-1',
      requestedMode: InboxMode.FOLLOWUP,
      principal: ALICE_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'subagent finished first' }],
    })

    const userHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'user message second' }],
      principal: ALICE_PRINCIPAL,
    })
    expect(userHandle.queued).toBe(true)
    await userHandle.done

    await waitUntil(async () => {
      const pending = await inbox.listPending(session.id)
      return pending.followup.length === 0 && pending.steer.length === 0
    })

    const allEvents = await kernel.root.agent.listEvents(session.id)
    for (const event of allEvents.items) {
      if (event.type === AgentEventType.USER_MESSAGE) {
        const blocks = event.payload.content as readonly { readonly text?: string }[]
        if (blocks[0]?.text) executionOrder.push(blocks[0].text)
      }
    }
    expect(executionOrder).toEqual(['subagent finished first', 'user message second'])
  })
})

describe('A05 incomplete/error stream validation', () => {
  it.each([
    [
      'empty stream',
      async function* (): AsyncIterable<LlmStreamChunk> {
        // yields nothing
      },
    ],
    [
      'missing message_stop',
      async function* (): AsyncIterable<LlmStreamChunk> {
        yield { type: 'message_start', model: PRIMARY_MODEL_ID }
        yield { type: 'block_start', index: 0, blockType: ContentBlockType.TEXT }
        yield { type: 'text_delta', index: 0, text: 'partial sentence' }
      },
    ],
    [
      'error finish reason',
      async function* (): AsyncIterable<LlmStreamChunk> {
        yield { type: 'message_start', model: PRIMARY_MODEL_ID }
        yield { type: 'block_start', index: 0, blockType: ContentBlockType.TEXT }
        yield { type: 'text_delta', index: 0, text: 'broken output' }
        yield { type: 'message_stop', finishReason: FinishReason.ERROR }
      },
    ],
  ])('rejects %s without committing partial assistant.message', async (caseLabel, makeStream) => {
    const { kernel, appender } = await createRegressionHarness({
      llmTransientMaxRetries: DISABLED_LLM_RETRIES,
      streamFn: makeStream,
    })
    const session = await createTestSession(kernel, `conv-a05-${caseLabel}`)
    const handle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'trigger' }],
      principal: ALICE_PRINCIPAL,
    })
    const outcome = await handle.done
    expect(outcome.finalPhase).toBe(TurnPhase.ERROR)

    const events = await appender.loadAllEvents(session.id)
    expect(events.some((event) => event.type === AgentEventType.ASSISTANT_MESSAGE)).toBe(false)
    expect(events.some((event) => event.type === AgentEventType.ASSISTANT_ATTEMPT)).toBe(true)
    expect(events.some((event) => event.type === AgentEventType.TURN_ERROR)).toBe(true)
  })
})

describe('A06 loadEventsByTypes and W02 tail pagination', () => {
  it('filters by event types in ascending seq order and supports isTail/beforeSeq pagination', async () => {
    const { kernel, appender } = await createRegressionHarness()
    const session = await createTestSession(kernel, 'conv-a06-w02')

    for (let index = 1; index <= TAIL_TEST_EVENT_COUNT; index += 1) {
      await appender.append({
        sessionId: session.id,
        turnId: `t-${String(index)}`,
        stepId: null,
        type: index % 2 === 0 ? AgentEventType.ASSISTANT_MESSAGE : AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        payload: { index },
        createdAt: BASE_TIMESTAMP_MS + index,
      })
    }

    expect(await appender.loadEventsByTypes(session.id, [])).toEqual([])
    const assistantOnly = await appender.loadEventsByTypes(session.id, [
      AgentEventType.ASSISTANT_MESSAGE,
    ])
    expect(assistantOnly.map((event) => event.seq)).toEqual([2, 4])

    const tailPage = await kernel.root.agent.getThread(session.id, {
      isTail: true,
      limit: TAIL_TEST_PAGE_LIMIT,
    })
    expect(tailPage?.events.map((event) => event.seq)).toEqual([4, 5])
    expect(tailPage?.nextCursor).toBeNull()
    expect(tailPage?.prevCursor).toBe('4')

    const prevPage = await kernel.root.agent.listEvents(session.id, {
      beforeSeq: Number(tailPage?.prevCursor),
      limit: TAIL_TEST_PAGE_LIMIT,
    })
    expect(prevPage.items.map((event) => event.seq)).toEqual([2, 3])
    expect(prevPage.nextCursor).toBeNull()
    expect(prevPage.prevCursor).toBe('2')

    const oldestPage = await kernel.root.agent.listEvents(session.id, {
      beforeSeq: Number(prevPage.prevCursor),
      limit: TAIL_TEST_PAGE_LIMIT,
    })
    expect(oldestPage.items.map((event) => event.seq)).toEqual([1])
    expect(oldestPage.prevCursor).toBeNull()
  })
})

describe('Round 20 allowedTools whitelist and DurableInbox persistence', () => {
  it('filters visible tool schemas, rejects hallucinated disallowed calls with GUARD_DENIED, and preserves empty allowedTools: []', async () => {
    const seenToolNamesPerCall: string[][] = []
    const { kernel, appender } = await createRegressionHarness({
      streamFn: createScriptedToolStream(
        [{ toolCallId: FORBIDDEN_TOOL_CALL_ID, toolName: DISALLOWED_TOOL_NAME }],
        'whitelist-done',
        (req) => {
          seenToolNamesPerCall.push((req.tools ?? []).map((tool) => tool.name))
        },
      ),
    })

    let hasExecutedToolB = false
    registerReadOnlyTestTool(kernel, ALLOWED_TOOL_NAME, 'Allowed tool A', 'a-ok')
    registerReadOnlyTestTool(
      kernel,
      DISALLOWED_TOOL_NAME,
      'Disallowed tool B',
      'b-should-not-run',
      () => {
        hasExecutedToolB = true
      },
    )

    const session = await createTestSession(kernel, 'conv-r20-allowed-tools')
    const whitelistHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'only tool_a' }],
      principal: ALICE_PRINCIPAL,
      allowedTools: [ALLOWED_TOOL_NAME],
    })
    const whitelistOutcome = await whitelistHandle.done
    expect(whitelistOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(seenToolNamesPerCall[0]).toEqual([ALLOWED_TOOL_NAME])
    expect(hasExecutedToolB).toBe(false)

    const events = await appender.loadAllEvents(session.id)
    const deniedResult = events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === FORBIDDEN_TOOL_CALL_ID,
    )
    expect(deniedResult?.payload.isError).toBe(true)
    expect(deniedResult?.payload.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

    // Empty allowedTools: [] explicitly hides ALL tools (pure chat mode).
    const pureChatHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'pure chat' }],
      principal: ALICE_PRINCIPAL,
      allowedTools: [],
    })
    const pureChatOutcome = await pureChatHandle.done
    expect(pureChatOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(seenToolNamesPerCall[2]).toEqual([])
  })

  it('persists allowedTools (including explicit []) and filterContext in DurableInbox', async () => {
    const { kernel, inbox } = await createRegressionHarness()
    const session = await createTestSession(kernel, 'conv-r20-inbox-persist')
    const filterContext = {
      platform: 'webui',
      scene: 'webui',
      isDirect: true,
      userId: 'alice',
    }

    await inbox.enqueue({
      sessionId: session.id,
      inboxId: 'inbox-whitelist',
      principal: ALICE_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'with whitelist' }],
      allowedTools: [ALLOWED_TOOL_NAME],
      filterContext,
    })
    await inbox.enqueue({
      sessionId: session.id,
      inboxId: 'inbox-empty-whitelist',
      principal: ALICE_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'pure chat queued' }],
      allowedTools: [],
      filterContext,
    })

    const pending = await inbox.listPending(session.id)
    expect(pending.followup).toHaveLength(2)
    expect(pending.followup[0]?.allowedTools).toEqual([ALLOWED_TOOL_NAME])
    expect(pending.followup[0]?.filterContext).toEqual(filterContext)
    expect(pending.followup[1]?.allowedTools).toEqual([])
    expect(pending.followup[1]?.filterContext).toEqual(filterContext)
  })
})

describe('ToolApprovalMode and TurnExecutionMode enforcement', () => {
  it('ask-before-edits auto-executes read-only tools and pauses low-risk write tools for approval', async () => {
    let readCount = 0
    let writeCount = 0
    const requestedApprovals: string[] = []

    const { kernel, appender } = await createRegressionHarness({
      streamFn: createScriptedToolStream(
        [
          { toolCallId: READ_CALL_ID, toolName: PLAN_MODE_READ_TOOL_NAME },
          { toolCallId: WRITE_CALL_ID, toolName: LOW_RISK_WRITE_TOOL_NAME },
        ],
        'ask-before-edits-done',
      ),
    })

    registerReadOnlyTestTool(kernel, PLAN_MODE_READ_TOOL_NAME, 'Read tool', 'read-ok', () => {
      readCount += 1
    })
    registerMutatingTestTool(kernel, {
      name: LOW_RISK_WRITE_TOOL_NAME,
      isDestructive: false,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.AUTO,
      onInvoke: () => {
        writeCount += 1
      },
    })

    kernel.root.on('agent/approval-requested', (event) => {
      requestedApprovals.push(event.toolName)
      void kernel.root.agent.resolveApproval({
        approvalId: event.approvalId,
        decision: 'approved',
        resolvedByUserId: APPROVER_USER_ID,
      })
    })

    const session = await createTestSession(kernel, 'conv-ask-before-edits')
    const handle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'read then write' }],
      principal: ALICE_PRINCIPAL,
      approvalMode: ToolApprovalMode.ASK_BEFORE_EDITS,
    })
    const outcome = await handle.done

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(readCount).toBe(1)
    expect(writeCount).toBe(1)
    expect(requestedApprovals).toEqual([LOW_RISK_WRITE_TOOL_NAME])

    const events = await appender.loadAllEvents(session.id)
    const userEvent = events.find((event) => event.type === AgentEventType.USER_MESSAGE)
    expect(userEvent?.payload.approvalMode).toBe(ToolApprovalMode.ASK_BEFORE_EDITS)
  })

  it('full-control skips approval prompts for high-risk destructive tools while preserving outer RBAC DENY hooks', async () => {
    let destructiveCount = 0
    let rbacDeniedCount = 0
    const requestedApprovals: string[] = []

    const { kernel, appender } = await createRegressionHarness({
      streamFn: createScriptedToolStream(
        [
          { toolCallId: WIPE_CALL_ID, toolName: DESTRUCTIVE_TOOL_NAME },
          { toolCallId: RBAC_DENIED_CALL_ID, toolName: RBAC_DENIED_TOOL_NAME },
        ],
        'full-control-done',
      ),
    })

    registerMutatingTestTool(kernel, {
      name: DESTRUCTIVE_TOOL_NAME,
      isDestructive: true,
      riskLevel: ToolRiskLevel.HIGH,
      needsApproval: ToolApprovalPolicy.ALWAYS,
      onInvoke: () => {
        destructiveCount += 1
      },
    })
    registerMutatingTestTool(kernel, {
      name: RBAC_DENIED_TOOL_NAME,
      isDestructive: false,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.AUTO,
      onInvoke: () => {
        rbacDeniedCount += 1
      },
    })

    kernel.root.on('agent/approval-requested', (event) => {
      requestedApprovals.push(event.toolName)
    })
    kernel.root.on('tools/pre-execute', async (toolCtx, next) => {
      if (toolCtx.toolName === RBAC_DENIED_TOOL_NAME) {
        return { action: ToolGuardAction.DENY, reason: 'Blocked by RBAC policy' }
      }
      return next()
    })

    const session = await createTestSession(kernel, 'conv-full-control')
    const handle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'execute full control' }],
      principal: ALICE_PRINCIPAL,
      approvalMode: ToolApprovalMode.FULL_CONTROL,
    })
    const outcome = await handle.done

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(requestedApprovals).toEqual([])
    expect(destructiveCount).toBe(1)
    expect(rbacDeniedCount).toBe(0)

    const events = await appender.loadAllEvents(session.id)
    const deniedResult = events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === RBAC_DENIED_CALL_ID,
    )
    expect(deniedResult?.payload.isError).toBe(true)
    expect(deniedResult?.payload.errorCode).toBe(ToolErrorCode.GUARD_DENIED)
  })

  it('plan mode hides mutating tools, injects plan-mode-directive, persists executionMode, and denies hallucinated writes', async () => {
    const seenToolNames: string[][] = []
    const seenSystems: string[] = []
    let writeCount = 0

    const { kernel, appender } = await createRegressionHarness({
      streamFn: createScriptedToolStream(
        [{ toolCallId: PLAN_MODE_WRITE_CALL_ID, toolName: PLAN_MODE_WRITE_TOOL_NAME }],
        'structured-plan',
        (req) => {
          seenToolNames.push((req.tools ?? []).map((tool) => tool.name))
          seenSystems.push((req.system ?? []).join('\n'))
        },
      ),
    })

    registerReadOnlyTestTool(kernel, PLAN_MODE_READ_TOOL_NAME, 'Inspect state', 'inspect-ok')
    registerMutatingTestTool(kernel, {
      name: PLAN_MODE_WRITE_TOOL_NAME,
      isDestructive: false,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.AUTO,
      onInvoke: () => {
        writeCount += 1
      },
    })

    const session = await createTestSession(kernel, 'conv-plan-mode')
    const handle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'plan this change' }],
      principal: ALICE_PRINCIPAL,
      executionMode: TurnExecutionMode.PLAN,
    })
    const outcome = await handle.done

    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(seenToolNames[0]).toContain(PLAN_MODE_READ_TOOL_NAME)
    expect(seenToolNames[0]).not.toContain(PLAN_MODE_WRITE_TOOL_NAME)
    expect(seenSystems[0]).toContain('<plan-mode-directive>')
    expect(writeCount).toBe(0)

    const events = await appender.loadAllEvents(session.id)
    const userEvent = events.find((event) => event.type === AgentEventType.USER_MESSAGE)
    expect(userEvent?.payload.executionMode).toBe(TurnExecutionMode.PLAN)
    const deniedResult = events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === PLAN_MODE_WRITE_CALL_ID,
    )
    expect(deniedResult?.payload.isError).toBe(true)
    expect(deniedResult?.payload.errorCode).toBe(ToolErrorCode.GUARD_DENIED)
  })

  it('persists approvalMode and executionMode in DurableInbox', async () => {
    const { kernel, inbox } = await createRegressionHarness()
    const session = await createTestSession(kernel, 'conv-modes-inbox-persist')

    await inbox.enqueue({
      sessionId: session.id,
      inboxId: 'inbox-modes-1',
      principal: ALICE_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'plan queued' }],
      approvalMode: ToolApprovalMode.ASK_BEFORE_EDITS,
      executionMode: TurnExecutionMode.PLAN,
    })

    const pending = await inbox.listPending(session.id)
    expect(pending.followup).toHaveLength(1)
    expect(pending.followup[0]?.approvalMode).toBe(ToolApprovalMode.ASK_BEFORE_EDITS)
    expect(pending.followup[0]?.executionMode).toBe(TurnExecutionMode.PLAN)
  })

  it('AgentProfileRegistry strips denied category schemas & guidance for im:persona, suppresses boilerplate, sorts en-US, and retains harness for super-agent', async () => {
    const seenToolNamesByCall: string[][] = []
    const seenSystemByCall: string[] = []
    const { kernel, appender } = await createRegressionHarness({
      streamFn: createScriptedToolStream(
        [{ toolCallId: PROFILE_DENIED_CALL_ID, toolName: PROFILE_HARNESS_TOOL_NAME }],
        'profile-ok',
        (req) => {
          seenToolNamesByCall.push((req.tools ?? []).map((tool) => tool.name))
          seenSystemByCall.push((req.system ?? []).join('\n\n'))
        },
      ),
    })

    const agentService = kernel.root.agent as AgentService
    agentService.promptComposer.registerSection({
      id: 'core:identity',
      slot: PromptSectionSlot.IDENTITY,
      content: PROFILE_DEFAULT_IDENTITY_TOKEN,
    })
    agentService.promptComposer.registerSection({
      id: 'core:runtime-context',
      slot: PromptSectionSlot.RUNTIME_CONTEXT,
      content: PROFILE_DEFAULT_RUNTIME_TOKEN,
    })

    registerReadOnlyTestTool(
      kernel,
      PROFILE_HARNESS_TOOL_NAME,
      'Execute shell command',
      'ok',
      undefined,
      { category: ToolCategory.HARNESS, guidance: PROFILE_HARNESS_GUIDANCE_TOKEN },
    )
    registerReadOnlyTestTool(kernel, PROFILE_IM_ZETA_TOOL_NAME, 'IM zeta tool', 'ok', undefined, {
      category: ToolCategory.IM,
      guidance: PROFILE_IM_ZETA_GUIDANCE_TOKEN,
    })
    registerReadOnlyTestTool(kernel, PROFILE_IM_ALPHA_TOOL_NAME, 'IM alpha tool', 'ok', undefined, {
      category: ToolCategory.IM,
    })

    kernel.root.agent.registerProfile?.({
      id: PROFILE_IM_PERSONA_ID,
      displayName: 'IM 角色对话',
      isExclusivePersona: true,
      shouldIncludeRuntimeContext: false,
      shouldAutoRecallMemory: true,
      resolveSystemSections: () => [
        {
          id: 'persona:voice',
          slot: PromptSectionSlot.IDENTITY,
          content: PROFILE_PURE_PERSONA_VOICE_TOKEN,
        },
      ],
      resolveToolPolicy: () => ({ deniedCategories: [ToolCategory.HARNESS] }),
    })
    kernel.root.agent.registerProfile?.({
      id: PROFILE_SUPER_AGENT_ID,
      displayName: 'Super Agent',
      isExclusivePersona: false,
      shouldIncludeRuntimeContext: true,
      shouldAutoRecallMemory: true,
    })

    const imSession = await createTestSession(kernel, 'conv-profile-im')
    const imHandle = await kernel.root.agent.submitTurn({
      sessionId: imSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'hi persona' }],
      principal: ALICE_PRINCIPAL,
      profileId: PROFILE_IM_PERSONA_ID,
    })
    const imOutcome = await imHandle.done
    expect(imOutcome.finalPhase).toBe(TurnPhase.COMPLETED)

    const imTools = seenToolNamesByCall[0] ?? []
    expect(imTools).not.toContain(PROFILE_HARNESS_TOOL_NAME)
    expect(imTools).toContain(PROFILE_IM_ALPHA_TOOL_NAME)
    expect(imTools).toContain(PROFILE_IM_ZETA_TOOL_NAME)
    expect(imTools).toContain('skill.read')
    expect(imTools).toContain('tool_search')
    expect(imTools).toEqual(
      [...imTools].sort((left, right) => left.localeCompare(right, PROFILE_SORT_LOCALE)),
    )

    const imSystem = seenSystemByCall[0] ?? ''
    expect(imSystem).toContain(PROFILE_PURE_PERSONA_VOICE_TOKEN)
    expect(imSystem).toContain(PROFILE_IM_ZETA_GUIDANCE_TOKEN)
    expect(imSystem).not.toContain(PROFILE_HARNESS_GUIDANCE_TOKEN)
    expect(imSystem).not.toContain(PROFILE_DEFAULT_IDENTITY_TOKEN)
    expect(imSystem).not.toContain(PROFILE_DEFAULT_RUNTIME_TOKEN)

    const imEvents = await appender.loadAllEvents(imSession.id)
    const deniedResult = imEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === PROFILE_DENIED_CALL_ID,
    )
    expect(deniedResult?.payload.isError).toBe(true)
    expect(deniedResult?.payload.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

    seenToolNamesByCall.length = 0
    seenSystemByCall.length = 0
    const saSession = await createTestSession(kernel, 'conv-profile-sa')
    const saHandle = await kernel.root.agent.submitTurn({
      sessionId: saSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'hi super agent' }],
      principal: ALICE_PRINCIPAL,
      profileId: PROFILE_SUPER_AGENT_ID,
    })
    await saHandle.done

    const saTools = seenToolNamesByCall[0] ?? []
    expect(saTools).toContain(PROFILE_HARNESS_TOOL_NAME)
    expect(saTools).toEqual(
      [...saTools].sort((left, right) => left.localeCompare(right, PROFILE_SORT_LOCALE)),
    )
    const saSystem = seenSystemByCall[0] ?? ''
    expect(saSystem).toContain(PROFILE_HARNESS_GUIDANCE_TOKEN)
    expect(saSystem).toContain(PROFILE_DEFAULT_IDENTITY_TOKEN)
    expect(saSystem).toContain(PROFILE_DEFAULT_RUNTIME_TOKEN)
  })

  it('persists profileId in DurableInbox', async () => {
    const { kernel, inbox } = await createRegressionHarness()
    const session = await createTestSession(kernel, 'conv-profile-inbox-persist')

    await inbox.enqueue({
      sessionId: session.id,
      inboxId: 'inbox-profile-1',
      principal: ALICE_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'queued with profile' }],
      profileId: PROFILE_IM_PERSONA_ID,
    })

    const pending = await inbox.listPending(session.id)
    expect(pending.followup).toHaveLength(1)
    expect(pending.followup[0]?.profileId).toBe(PROFILE_IM_PERSONA_ID)
  })
})
