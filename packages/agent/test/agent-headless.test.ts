import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AgentSessionStatus,
  ApprovalStatus,
  DatabaseService,
  EventSurface,
  MemoryNamespaceType,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  asUserId,
  type Context,
  createKernel,
  definePlugin,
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
  AgentEventName,
  AgentEventType,
  AgentService,
  ContentBlockType,
  CRASH_RECOVERY_ABORT_REASON,
  createSessionDbHandle,
  EventAppender,
  FinishReason,
  type LlmModelInfo,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type PrincipalRef,
  SessionErrorCode,
  ToolApprovalPolicy,
  ToolRiskLevel,
  TurnPhase,
} from '../src/index.ts'

const HEADLESS_MODEL_ID = 'headless-mock/reasoner-1'
const HEADLESS_PROVIDER_ID = 'headless-mock'
const CONTEXT_WINDOW_SIZE = 64_000
const MAX_OUTPUT_TOKENS = 4_096
const CLEAN_SHUTDOWN_EXIT_CODE = 0
const FIXED_TIMESTAMP_MS = 1_765_200_000_000
const FORBIDDEN_PLATFORM_DEPS = ['@elysia-ai/protocol', '@elysia-ai/runtime'] as const

const CLI_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'cli-operator',
  displayName: 'CLI Operator',
  role: 'owner',
  isAdmin: true,
})

interface Deferred<T = void> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

class HeadlessConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: { defaultModel: HEADLESS_MODEL_ID },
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

function buildHeadlessModelInfo(): LlmModelInfo {
  return {
    id: HEADLESS_MODEL_ID,
    providerId: HEADLESS_PROVIDER_ID,
    displayName: 'Headless Mock Reasoner',
    capabilities: {
      contextWindow: CONTEXT_WINDOW_SIZE,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      supportsPromptCache: false,
    },
  }
}

async function createBaseHeadlessKernel(): Promise<KernelHandle> {
  const kernel = createKernel({
    rootDir: '/virtual/agent-headless',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, HeadlessConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
  return kernel
}

describe('AgentService headless execution (Red Line 4 zero protocol/runtime isolation)', () => {
  it('runs a multi-turn tool-calling conversation completely standalone without protocol or runtime', async () => {
    const manifestPath = path.resolve(import.meta.dirname, '..', 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>
      readonly devDependencies?: Readonly<Record<string, string>>
    }
    for (const forbidden of FORBIDDEN_PLATFORM_DEPS) {
      expect(manifest.dependencies?.[forbidden]).toBeUndefined()
      expect(manifest.devDependencies?.[forbidden]).toBeUndefined()
    }

    const kernel = await createBaseHeadlessKernel()
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService)

    // Verify neither protocol nor runtime exists in the Cordis service graph.
    expect(kernel.root.get('protocol' as never, true)).toBeUndefined()
    expect(kernel.root.get('runtime' as never, true)).toBeUndefined()

    const capturedRequests: LlmStreamRequest[] = []
    let llmCallIndex = 0
    const mockProvider: LlmProvider = {
      id: HEADLESS_PROVIDER_ID,
      displayName: 'Headless Mock',
      listModels: () => [buildHeadlessModelInfo()],
      stream(req) {
        capturedRequests.push(req)
        const currentCall = llmCallIndex
        llmCallIndex += 1
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            yield { type: 'message_start', model: HEADLESS_MODEL_ID }
            if (currentCall === 0) {
              yield {
                type: 'block_start',
                index: 0,
                blockType: 'tool_use',
                toolUseId: 'calc-1',
                toolName: 'math.add',
              }
              yield { type: 'tool_input_delta', index: 0, partialJson: '{"a":19,"b":23}' }
              yield { type: 'block_stop', index: 0 }
              yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
              return
            }
            const replyText =
              currentCall === 1 ? 'The sum is 42.' : 'Earlier we calculated 19 + 23 = 42.'
            yield { type: 'block_start', index: 0, blockType: 'text' }
            yield { type: 'text_delta', index: 0, text: replyText }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.STOP }
          },
        }
      },
    }
    kernel.root.llm.registerProvider(mockProvider)

    // Mount a child tool plugin and verify automatic ctx.effect tool registration & cleanup.
    const mathPlugin = definePlugin({
      name: 'headless-math-tools',
      inject: ['agent'],
      apply(ctx) {
        ctx.agent.registerTool({
          name: 'math.add',
          description: 'Add two numbers',
          inputSchema: z.object({ a: z.number(), b: z.number() }),
          readOnly: true,
          destructive: false,
          concurrencySafe: true,
          riskLevel: ToolRiskLevel.LOW,
          requiredCapabilities: [],
          needsApproval: ToolApprovalPolicy.NEVER,
          async execute(input) {
            return {
              ok: true,
              content: [{ type: ContentBlockType.TEXT, text: String(input.a + input.b) }],
            }
          },
        })
      },
    })
    const mathFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, mathPlugin)
    expect(kernel.root.agent.listTools().map((tool) => tool.name)).toContain('math.add')

    const session = await kernel.root.agent.createSession({
      conversationKey: 'cli:headless:main',
      platform: 'cli',
      botId: 'local',
      channelId: 'stdio',
    })

    // Turn 1: multi-step tool call + answer.
    const turn1 = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'What is 19 + 23?' }],
      principal: CLI_PRINCIPAL,
    })
    const outcome1 = await turn1.done
    expect(outcome1.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome1.stepCount).toBe(2)
    expect(outcome1.finalText).toBe('The sum is 42.')

    // Turn 2: verifies full projected multi-turn context via getThread + deriveMessages.
    const turn2 = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'What did we compute earlier?' }],
      principal: CLI_PRINCIPAL,
    })
    const outcome2 = await turn2.done
    expect(outcome2.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome2.finalText).toBe('Earlier we calculated 19 + 23 = 42.')
    expect(capturedRequests[2]?.messages.length).toBeGreaterThanOrEqual(5)

    const thread = await kernel.root.agent.getThread(session.id)
    expect(thread?.session.id).toBe(session.id)
    expect(thread?.activeTurn).toBeNull()
    expect(thread?.messages.length).toBeGreaterThanOrEqual(5)

    // Unloading the child tool plugin must automatically unregister `math.add` via ctx.effect.
    await mathFiber.dispose()
    expect(kernel.root.agent.listTools().map((tool) => tool.name)).not.toContain('math.add')

    // Registering a tool on an already-disposed plugin context must fail without leaving a ghost tool.
    expect(() =>
      mathFiber.ctx.agent.registerTool({
        name: 'ghost.tool',
        description: 'Should never register on disposed fiber',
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
    ).toThrow()
    expect(kernel.root.agent.listTools().map((tool) => tool.name)).not.toContain('ghost.tool')
  })

  it('automatically runs crash recovery on AgentService startup for dangling running sessions', async () => {
    const kernel = await createBaseHeadlessKernel()
    const seedAppender = new EventAppender({
      db: createSessionDbHandle(kernel.root.db.kysely),
      now: () => FIXED_TIMESTAMP_MS,
    })
    const crashedSession = await seedAppender.createSession({
      conversationKey: 'cli:crashed',
      platform: 'cli',
      botId: 'local',
      channelId: 'crash-ch',
      modelId: HEADLESS_MODEL_ID,
    })
    await seedAppender.appendBatchInSession(
      crashedSession.id,
      [
        {
          sessionId: crashedSession.id,
          turnId: 'turn-crashed',
          type: AgentEventType.USER_MESSAGE,
          surface: EventSurface.APPEND,
          ignorable: 0,
          payload: { content: [{ type: ContentBlockType.TEXT, text: 'Run risky tool' }] },
        },
        {
          sessionId: crashedSession.id,
          turnId: 'turn-crashed',
          stepId: 'step-crashed',
          type: AgentEventType.TOOL_CALL,
          surface: EventSurface.APPEND,
          ignorable: 0,
          payload: { toolCallId: 'orphan-call-1', toolName: 'ops.deploy', input: {} },
        },
      ],
      { nextSessionStatus: AgentSessionStatus.RUNNING },
    )

    // Mount AgentService -> must automatically recover crashedSession before opening ingress.
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService)
    const report = kernel.root.agent.lastRecoveryReport
    expect(report?.recoveredSessions).toHaveLength(1)
    expect(report?.recoveredToolCallCount).toBe(1)

    const thread = await kernel.root.agent.getThread(crashedSession.id)
    expect(thread?.session.status).toBe(AgentSessionStatus.IDLE)
    const syntheticResult = thread?.events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'orphan-call-1',
    )
    expect(syntheticResult?.payload.errorCode).toBe(SessionErrorCode.TOOL_OUTCOME_UNKNOWN)
    const abortedEvent = thread?.events.find((event) => event.type === AgentEventType.TURN_ABORTED)
    expect(abortedEvent?.payload.reason).toBe(CRASH_RECOVERY_ABORT_REASON)
  })

  it('tears down in strict LIFO order: closes ingress, aborts and drains active turns, then closes EventAppender', async () => {
    const kernel = await createBaseHeadlessKernel()
    const agentFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService)

    const streamStarted = createDeferred()
    kernel.root.llm.registerProvider({
      id: HEADLESS_PROVIDER_ID,
      displayName: 'Hanging Mock',
      listModels: () => [buildHeadlessModelInfo()],
      stream(req) {
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            yield { type: 'message_start', model: HEADLESS_MODEL_ID }
            streamStarted.resolve()
            await new Promise<never>((_resolve, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true })
            })
          },
        }
      },
    })

    const session = await kernel.root.agent.createSession({
      conversationKey: 'cli:lifo-teardown',
      platform: 'cli',
      botId: 'local',
      channelId: 'lifo-ch',
    })
    const agentServiceRef = kernel.root.agent
    const handle = await agentServiceRef.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Long running request' }],
      principal: CLI_PRINCIPAL,
    })
    await streamStarted.promise

    // Disposing AgentService must close ingress, abort the running turn, and persist turn.aborted BEFORE closing DB writes.
    await agentFiber.dispose()
    await expect(
      agentServiceRef.submitTurn({
        sessionId: session.id,
        content: [{ type: ContentBlockType.TEXT, text: 'Rejected after shutdown' }],
        principal: CLI_PRINCIPAL,
      }),
    ).rejects.toMatchObject({ code: AgentErrorCode.SERVICE_STOPPING })

    const outcome = await handle.done
    expect(outcome.finalPhase).toBe(TurnPhase.ABORTED)
    expect(outcome.errorCode).toBe(AgentErrorCode.TURN_CANCELLED)

    // Verify turn.aborted was durably persisted into SQLite before EventAppender closed!
    const rows = await kernel.root.db.kysely
      .selectFrom('agent_events')
      .select(['type'])
      .where('session_id', '=', session.id)
      .orderBy('seq', 'asc')
      .execute()
    expect(rows.map((row) => row.type)).toContain(AgentEventType.TURN_ABORTED)
  })

  it('rebinds agent_sessions.owner_user_id and user-scoped agent_memories on identity/users-merged (R3-N12)', async () => {
    const kernel = await createBaseHeadlessKernel()
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService)

    const legacyUserId = asUserId('user-legacy-split')
    const targetUserId = asUserId('user-target-surviving')
    const session = await kernel.root.agent.createSession({
      conversationKey: 'dm:bililive:open_split',
      platform: 'bililive',
      botId: 'room-1',
      channelId: 'room-1',
      ownerUserId: legacyUserId,
    })

    await kernel.root.agent.memory.upsert({
      namespaceType: MemoryNamespaceType.USER,
      namespaceId: legacyUserId,
      category: 'preference',
      title: 'Favorite song',
      content: 'Prefers acoustic ballads',
    })
    await kernel.root.agent.memory.upsert({
      namespaceType: MemoryNamespaceType.CHANNEL,
      namespaceId: 'bililive:room-1',
      category: 'fact',
      title: 'Channel topic',
      content: 'Unrelated channel memory stays put',
    })

    await kernel.root.parallel('identity/users-merged', {
      fromPlatform: 'bililive',
      toPlatform: 'bililive-open',
      mergedPairs: [
        { fromUserId: legacyUserId, toUserId: targetUserId, platformUid: 'open_split' },
      ],
      timestamp: Date.now(),
    })

    const updatedSession = await kernel.root.agent.getSession(session.id)
    expect(updatedSession?.ownerUserId).toBe(targetUserId)

    const targetMemories = await kernel.root.agent.memory.list({
      namespaceType: MemoryNamespaceType.USER,
      namespaceId: targetUserId,
      allowPrivate: true,
    })
    expect(targetMemories).toHaveLength(1)
    expect(targetMemories[0]?.title).toBe('Favorite song')

    const legacyMemories = await kernel.root.agent.memory.list({
      namespaceType: MemoryNamespaceType.USER,
      namespaceId: legacyUserId,
      allowPrivate: true,
    })
    expect(legacyMemories).toHaveLength(0)

    const channelMemories = await kernel.root.agent.memory.list({
      namespaceType: MemoryNamespaceType.CHANNEL,
      namespaceId: 'bililive:room-1',
    })
    expect(channelMemories).toHaveLength(1)
  })

  it('enforces maxQueuedTurnsPerSession and emits approval-resolved for startup-expired approvals', async () => {
    const kernel = await createBaseHeadlessKernel()

    // Seed an already-expired pending approval before mounting AgentService
    const now = Date.now()
    const seedAppender = new EventAppender({ db: createSessionDbHandle(kernel.root.db.kysely) })
    const expiredSession = await seedAppender.createSession({
      conversationKey: 'cli:startup-expired-approval',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-expired',
      modelId: HEADLESS_MODEL_ID,
    })
    await kernel.root.db.kysely
      .updateTable('agent_sessions')
      .set({ status: AgentSessionStatus.WAITING_APPROVAL })
      .where('id', '=', expiredSession.id)
      .execute()
    await kernel.root.db.kysely
      .insertInto('agent_approvals')
      .values({
        id: 'apr-startup-expired-1',
        session_id: expiredSession.id,
        turn_id: 'turn-exp-1',
        tool_call_id: 'tc-exp-1',
        tool_name: 'ops.wipe',
        normalized_args_json: '{}',
        risk_level: 'high',
        requested_by_user_id: 'cli-owner',
        status: ApprovalStatus.PENDING,
        resolved_by_user_id: null,
        resolution_json: null,
        expires_at: now - 5_000,
        created_at: now - 10_000,
        resolved_at: null,
      })
      .execute()

    const expiredEvents: unknown[] = []
    kernel.root.on(AgentEventName.APPROVAL_RESOLVED, (event) => {
      expiredEvents.push(event)
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { maxQueuedTurnsPerSession: 2 },
    })

    expect(expiredEvents).toEqual([
      expect.objectContaining({
        approvalId: 'apr-startup-expired-1',
        sessionId: expiredSession.id,
        status: ApprovalStatus.EXPIRED,
      }),
    ])

    const streamStarted = createDeferred()
    kernel.root.llm.registerProvider({
      id: HEADLESS_PROVIDER_ID,
      displayName: 'Hold Stream Mock',
      listModels: () => [buildHeadlessModelInfo()],
      stream(req) {
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            yield { type: 'message_start', model: HEADLESS_MODEL_ID }
            streamStarted.resolve()
            await new Promise<never>((_resolve, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true })
            })
          },
        }
      },
    })

    const session = await kernel.root.agent.createSession({
      conversationKey: 'cli:queue-cap',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-cap',
    })
    const activeHandle = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'active turn' }],
      principal: CLI_PRINCIPAL,
    })
    await streamStarted.promise

    const q1 = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'queued 1' }],
      principal: CLI_PRINCIPAL,
    })
    const q2 = await kernel.root.agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'queued 2' }],
      principal: CLI_PRINCIPAL,
    })
    await expect(
      kernel.root.agent.submitTurn({
        sessionId: session.id,
        content: [{ type: ContentBlockType.TEXT, text: 'queued 3 overflows cap' }],
        principal: CLI_PRINCIPAL,
      }),
    ).rejects.toMatchObject({ code: AgentErrorCode.CONCURRENCY_LIMIT })

    await kernel.root.agent.cancelSession(session.id, 'test_cleanup')
    await Promise.all([activeHandle.done, q1.done, q2.done])
  })
})
