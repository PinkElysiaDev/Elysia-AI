import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AgentSessionStatus, DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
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
  AgentErrorCode,
  AgentEventType,
  AgentService,
  ContentBlockType,
  createDurableInbox,
  createSessionDbHandle,
  EventAppender,
  FinishReason,
  InboxMode,
  type LlmModelInfo,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type PrincipalRef,
  reconstructPendingInbox,
  ToolApprovalPolicy,
  ToolRiskLevel,
  TurnPhase,
} from '../src/index.ts'

const TEST_MODEL_ID = 'mock/inbox-v1'
const TEST_PROVIDER_ID = 'mock'
const CONTEXT_WINDOW_SIZE = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const CLEAN_SHUTDOWN_EXIT_CODE = 0
const POLL_INTERVAL_MS = 15
const POLL_TIMEOUT_MS = 3_000

const ALICE_INITIATOR: PrincipalRef = Object.freeze({
  userId: 'user-alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

const BOB_MEMBER: PrincipalRef = Object.freeze({
  userId: 'user-bob',
  displayName: 'Bob',
  role: 'member',
  isAdmin: false,
})

const ADMIN_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-admin',
  displayName: 'Admin',
  role: 'admin',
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

class InMemoryConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(
    ctx: Context,
    options?: number | { readonly maxConcurrentTurns?: number; readonly dbUrl?: string },
  ) {
    super(ctx, 'config')
    const maxConcurrentTurns =
      typeof options === 'number' ? options : (options?.maxConcurrentTurns ?? 8)
    const dbUrl =
      typeof options === 'object' ? (options.dbUrl ?? SQLITE_MEMORY_PATH) : SQLITE_MEMORY_PATH
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: dbUrl },
      agent: { defaultModel: TEST_MODEL_ID, maxConcurrentTurns },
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
const tempDirs: string[] = []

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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function waitForInboxCondition(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error('Timed out waiting for persisted DurableInbox startup drain')
}

function buildModelInfo(): LlmModelInfo {
  return {
    id: TEST_MODEL_ID,
    providerId: TEST_PROVIDER_ID,
    displayName: 'Inbox Test Model',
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

async function* yieldText(text: string): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: TEST_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: 'text' }
  yield { type: 'text_delta', index: 0, text }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.STOP }
}

async function* yieldSingleToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: TEST_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: 'tool_use', toolUseId: id, toolName: name }
  yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(args) }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
}

async function createInboxServiceHarness(
  maxConcurrentTurns = 8,
  maxQueuedSessions = 128,
): Promise<{
  readonly kernel: KernelHandle
  readonly sessionId: string
  registerProvider(
    streamFn: (req: LlmStreamRequest, callIndex: number) => AsyncIterable<LlmStreamChunk>,
  ): void
}> {
  const kernel = createKernel({
    rootDir: '/virtual/durable-inbox-test',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  await kernel.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    InMemoryConfigService,
    maxConcurrentTurns,
  )
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
    loopConfig: { defaultModel: TEST_MODEL_ID, maxConcurrentTurns, maxQueuedSessions },
  })

  const session = await kernel.root.agent.createSession({
    conversationKey: 'test:durable-inbox',
    platform: 'cli',
    botId: 'local',
    channelId: 'inbox-ch',
    modelId: TEST_MODEL_ID,
  })

  const registerProvider = (
    streamFn: (req: LlmStreamRequest, callIndex: number) => AsyncIterable<LlmStreamChunk>,
  ): void => {
    let callCount = 0
    const provider: LlmProvider = {
      id: TEST_PROVIDER_ID,
      displayName: 'Mock Inbox Provider',
      listModels: () => [buildModelInfo()],
      stream(req) {
        const index = callCount
        callCount += 1
        return streamFn(req, index)
      },
    }
    kernel.root.llm.registerProvider(provider)
  }

  return { kernel, sessionId: session.id, registerProvider }
}

function extractAllUserTexts(req: LlmStreamRequest): readonly string[] {
  const texts: string[] = []
  for (const message of req.messages) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      if (block.type === ContentBlockType.TEXT) {
        texts.push(block.text)
      }
    }
  }
  return texts
}

describe('DurableInbox followup, steer authorization, and crash replay', () => {
  it('auto-dequeues followup messages on the next Turn after the active Turn finishes', async () => {
    const harness = await createInboxServiceHarness()
    const turn1Started = createDeferred()
    const releaseTurn1 = createDeferred()

    harness.registerProvider((req, callIndex) => ({
      async *[Symbol.asyncIterator]() {
        if (callIndex === 0) {
          turn1Started.resolve()
          await releaseTurn1.promise
          yield* yieldText('Turn 1 reply')
          return
        }
        const texts = extractAllUserTexts(req)
        yield* yieldText(`Turn 2 saw: ${texts.join(' | ')}`)
      },
    }))

    const handle1 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'First question' }],
      principal: ALICE_INITIATOR,
    })
    await turn1Started.promise

    const handle2 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Followup question' }],
      principal: BOB_MEMBER,
      inboxMode: InboxMode.FOLLOWUP,
    })
    expect(handle1.queued).toBe(false)
    expect(handle2.queued).toBe(true)
    expect(handle2.inboxMode).toBe(InboxMode.FOLLOWUP)

    releaseTurn1.resolve()
    const [outcome1, outcome2] = await Promise.all([handle1.done, handle2.done])

    expect(outcome1.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome1.finalText).toBe('Turn 1 reply')
    expect(outcome2.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome2.turnId).toBe(handle2.turnId)
    expect(outcome2.finalText).toContain('Followup question')

    const thread = await harness.kernel.root.agent.getThread(harness.sessionId)
    const eventTypes = thread?.events.map((event) => event.type) ?? []
    expect(eventTypes).toContain(AgentEventType.INBOX_ENQUEUED)
    expect(eventTypes).toContain(AgentEventType.INBOX_DEQUEUED)
  })

  it('injects initiator and admin steers on the next step while downgrading ordinary member steers to followup', async () => {
    const harness = await createInboxServiceHarness()
    const toolStarted = createDeferred()
    const releaseTool = createDeferred()
    const seenTextsPerCall: Array<readonly string[]> = []

    harness.kernel.root.agent.registerTool({
      name: 'work.step',
      description: 'Controlled blocking tool',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        toolStarted.resolve()
        await releaseTool.promise
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'step-done' }] }
      },
    })

    harness.registerProvider((req, callIndex) => {
      seenTextsPerCall.push(extractAllUserTexts(req))
      if (callIndex === 0) {
        return yieldSingleToolCall('call-work', 'work.step', {})
      }
      if (callIndex === 1) {
        return yieldText('Turn 1 finished with steers')
      }
      return yieldText('Turn 2 handled downgraded Bob message')
    })

    const turn1 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Start task' }],
      principal: ALICE_INITIATOR,
    })
    await toolStarted.promise

    // Bob (non-initiator, non-admin) attempts to steer -> MUST be downgraded to followup.
    const bobAttempt = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Bob unauthorized hijack' }],
      principal: BOB_MEMBER,
      inboxMode: InboxMode.STEER,
    })
    expect(bobAttempt.queued).toBe(true)
    expect(bobAttempt.inboxMode).toBe(InboxMode.FOLLOWUP)

    // Alice (active Turn initiator) steers -> MUST stay steer and inject into Step 2.
    const aliceSteer = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Alice initiator steer' }],
      principal: ALICE_INITIATOR,
      inboxMode: InboxMode.STEER,
    })
    expect(aliceSteer.queued).toBe(true)
    expect(aliceSteer.inboxMode).toBe(InboxMode.STEER)

    // Admin steers -> MUST stay steer and inject into Step 2.
    const adminSteer = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Admin priority steer' }],
      principal: ADMIN_PRINCIPAL,
      inboxMode: InboxMode.STEER,
    })
    expect(adminSteer.queued).toBe(true)
    expect(adminSteer.inboxMode).toBe(InboxMode.STEER)

    releaseTool.resolve()
    const [turn1Outcome, bobOutcome] = await Promise.all([turn1.done, bobAttempt.done])
    expect(turn1Outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(bobOutcome.finalPhase).toBe(TurnPhase.COMPLETED)

    // Turn 1 Step 2 saw Alice + Admin steers, and strictly did NOT see Bob's downgraded message!
    const step2Texts = seenTextsPerCall[1] ?? []
    expect(step2Texts).toContain('Alice initiator steer')
    expect(step2Texts).toContain('Admin priority steer')
    expect(step2Texts).not.toContain('Bob unauthorized hijack')

    // Turn 2 saw Bob's downgraded followup after Turn 1 completed.
    const turn2Texts = seenTextsPerCall[2] ?? []
    expect(turn2Texts).toContain('Bob unauthorized hijack')
  })

  it('reconstructs unconsumed steer and followup queues identically from append-only events after crash restart', async () => {
    const harness = await createInboxServiceHarness()
    const dbHandle = createSessionDbHandle(harness.kernel.root.db.kysely)
    const appender1 = new EventAppender({ db: dbHandle })
    const inbox1 = createDurableInbox({ appender: appender1 })

    const session = await appender1.createSession({
      conversationKey: 'test:crash-replay',
      platform: 'cli',
      botId: 'local',
      channelId: 'replay-ch',
      modelId: TEST_MODEL_ID,
    })

    const enqueuedSteer = await inbox1.enqueue({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Pending steer' }],
      principal: ALICE_INITIATOR,
      requestedMode: InboxMode.STEER,
      activeTurnPrincipal: ALICE_INITIATOR,
    })
    const enqueuedFollowup1 = await inbox1.enqueue({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Followup 1 (consumed)' }],
      principal: BOB_MEMBER,
      requestedMode: InboxMode.FOLLOWUP,
    })
    const enqueuedFollowup2 = await inbox1.enqueue({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Followup 2 (survives crash)' }],
      principal: BOB_MEMBER,
      requestedMode: InboxMode.FOLLOWUP,
    })

    // Consume first followup before simulated crash.
    const consumed = await inbox1.dequeueNext(session.id, InboxMode.FOLLOWUP, {
      turnId: enqueuedFollowup1.item.inboxId,
    })
    expect(consumed?.inboxId).toBe(enqueuedFollowup1.item.inboxId)

    // Simulate process restart with brand-new store & inbox instances (zero memory carried over).
    const appender2 = new EventAppender({ db: dbHandle })
    const inbox2 = createDurableInbox({ appender: appender2 })
    const reconstructed = await inbox2.listPending(session.id)

    expect(reconstructed.steer.map((item) => item.inboxId)).toEqual([enqueuedSteer.item.inboxId])
    expect(reconstructed.followup.map((item) => item.inboxId)).toEqual([
      enqueuedFollowup2.item.inboxId,
    ])

    // Pure reconstruction over loaded events matches listPending identically.
    const rawEvents = await appender2.loadAllEvents(session.id)
    expect(reconstructPendingInbox(rawEvents)).toEqual(reconstructed)

    // AgentService.drainSessionInbox replays the surviving followup to completion once online.
    harness.registerProvider(() => yieldText('Replayed followup completed'))
    const replayHandle = await (
      harness.kernel.root.agent as unknown as AgentService
    ).drainSessionInbox(session.id)
    expect(replayHandle).not.toBeNull()
    const replayOutcome = await replayHandle?.done
    expect(replayOutcome?.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(replayOutcome?.finalText).toBe('Replayed followup completed')
  })

  it('serializes concurrent Promise.all submitTurn calls on the same session without race conditions', async () => {
    const harness = await createInboxServiceHarness()
    let modelRunIndex = 0
    harness.registerProvider(() => {
      modelRunIndex += 1
      return yieldText(`Reply #${String(modelRunIndex)}`)
    })

    const handles = await Promise.all([
      harness.kernel.root.agent.submitTurn({
        sessionId: harness.sessionId,
        content: [{ type: ContentBlockType.TEXT, text: 'Concurrent 1' }],
        principal: ALICE_INITIATOR,
      }),
      harness.kernel.root.agent.submitTurn({
        sessionId: harness.sessionId,
        content: [{ type: ContentBlockType.TEXT, text: 'Concurrent 2' }],
        principal: ALICE_INITIATOR,
      }),
      harness.kernel.root.agent.submitTurn({
        sessionId: harness.sessionId,
        content: [{ type: ContentBlockType.TEXT, text: 'Concurrent 3' }],
        principal: ALICE_INITIATOR,
      }),
    ])

    expect(handles.filter((handle) => !handle.queued)).toHaveLength(1)
    expect(handles.filter((handle) => handle.queued)).toHaveLength(2)

    const outcomes = await Promise.all(handles.map((handle) => handle.done))
    expect(outcomes.every((outcome) => outcome.finalPhase === TurnPhase.COMPLETED)).toBe(true)

    const session = await harness.kernel.root.agent.getSession(harness.sessionId)
    expect(session?.status).toBe(AgentSessionStatus.IDLE)
  })

  it('queues additional sessions durably when global maxConcurrentTurns is reached and dispatches once a slot frees', async () => {
    const harness = await createInboxServiceHarness(1)
    const sessionB = await harness.kernel.root.agent.createSession({
      conversationKey: 'test:durable-inbox-b',
      platform: 'cli',
      botId: 'local',
      channelId: 'inbox-ch-b',
      modelId: TEST_MODEL_ID,
    })

    const sessionAStarted = createDeferred()
    const releaseSessionA = createDeferred()
    harness.registerProvider((_req, callIndex) => ({
      async *[Symbol.asyncIterator]() {
        if (callIndex === 0) {
          sessionAStarted.resolve()
          await releaseSessionA.promise
          yield* yieldText('Session A completed')
          return
        }
        yield* yieldText('Session B dispatched after slot freed')
      },
    }))

    const handleA = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Run A' }],
      principal: ALICE_INITIATOR,
    })
    await sessionAStarted.promise

    const handleB = await harness.kernel.root.agent.submitTurn({
      sessionId: sessionB.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Run B' }],
      principal: BOB_MEMBER,
    })
    expect(handleA.queued).toBe(false)
    expect(handleB.queued).toBe(true)
    expect(handleB.inboxMode).toBe(InboxMode.FOLLOWUP)

    releaseSessionA.resolve()
    const [outcomeA, outcomeB] = await Promise.all([handleA.done, handleB.done])
    expect(outcomeA.finalText).toBe('Session A completed')
    expect(outcomeB.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcomeB.finalText).toBe('Session B dispatched after slot freed')
  })

  it('durably cancels a queued followup so it cannot resurrect on subsequent inbox replay', async () => {
    const harness = await createInboxServiceHarness()
    const turn1Started = createDeferred()
    const releaseTurn1 = createDeferred()

    harness.registerProvider(() => ({
      async *[Symbol.asyncIterator]() {
        turn1Started.resolve()
        await releaseTurn1.promise
        yield* yieldText('Turn 1 only')
      },
    }))

    const handle1 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Active turn' }],
      principal: ALICE_INITIATOR,
    })
    await turn1Started.promise

    const queuedHandle = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Will be cancelled' }],
      principal: BOB_MEMBER,
      inboxMode: InboxMode.FOLLOWUP,
    })
    expect(queuedHandle.queued).toBe(true)

    const isCancelled = await harness.kernel.root.agent.cancelTurn(queuedHandle.turnId, 'user_undo')
    expect(isCancelled).toBe(true)
    const cancelledOutcome = await queuedHandle.done
    expect(cancelledOutcome.finalPhase).toBe(TurnPhase.ABORTED)

    releaseTurn1.resolve()
    const outcome1 = await handle1.done
    expect(outcome1.finalPhase).toBe(TurnPhase.COMPLETED)

    const thread = await harness.kernel.root.agent.getThread(harness.sessionId)
    const pendingAfterCancel = reconstructPendingInbox(thread?.events ?? [])
    expect(pendingAfterCancel.followup).toHaveLength(0)
    expect(pendingAfterCancel.steer).toHaveLength(0)
  })

  it('consumes initiator steer arriving during a plain-text step and replays orphaned steers via drainSessionInbox', async () => {
    const harness = await createInboxServiceHarness()
    const step1Streaming = createDeferred()
    const releaseStep1 = createDeferred()
    const seenPerStep: Array<readonly string[]> = []

    harness.registerProvider((req, callIndex) => ({
      async *[Symbol.asyncIterator]() {
        seenPerStep.push(extractAllUserTexts(req))
        if (callIndex === 0) {
          yield { type: 'message_start', model: TEST_MODEL_ID }
          yield { type: 'block_start', index: 0, blockType: 'text' }
          yield { type: 'text_delta', index: 0, text: 'Step1-PlainText' }
          step1Streaming.resolve()
          await releaseStep1.promise
          yield { type: 'block_stop', index: 0 }
          yield { type: 'message_stop', finishReason: FinishReason.STOP }
          return
        }
        yield* yieldText('Step2-Honored-Steer')
      },
    }))

    const turn1 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Plain text prompt' }],
      principal: ALICE_INITIATOR,
    })
    await step1Streaming.promise

    const steerHandle = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Switch to concise bullet points' }],
      principal: ALICE_INITIATOR,
      inboxMode: InboxMode.STEER,
    })
    expect(steerHandle.inboxMode).toBe(InboxMode.STEER)

    releaseStep1.resolve()
    const outcome = await turn1.done
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcome.stepCount).toBe(2)
    expect(outcome.finalText).toBe('Step2-Honored-Steer')
    expect(seenPerStep[1]).toContain('Switch to concise bullet points')

    const thread = await harness.kernel.root.agent.getThread(harness.sessionId)
    expect(reconstructPendingInbox(thread?.events ?? []).steer).toHaveLength(0)

    // Verify orphaned steer left behind after a crash is replayed cleanly by drainSessionInbox.
    const dbHandle = createSessionDbHandle(harness.kernel.root.db.kysely)
    const appender = new EventAppender({ db: dbHandle })
    const inbox = createDurableInbox({ appender })
    const crashedSession = await appender.createSession({
      conversationKey: 'test:orphaned-steer',
      platform: 'cli',
      botId: 'local',
      channelId: 'orphan-steer-ch',
      modelId: TEST_MODEL_ID,
    })
    await inbox.enqueue({
      sessionId: crashedSession.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Orphaned steer directive' }],
      principal: ALICE_INITIATOR,
      requestedMode: InboxMode.STEER,
      activeTurnPrincipal: ALICE_INITIATOR,
    })

    const drainedHandle = await (
      harness.kernel.root.agent as unknown as AgentService
    ).drainSessionInbox(crashedSession.id)
    expect(drainedHandle).not.toBeNull()
    const drainedOutcome = await drainedHandle?.done
    expect(drainedOutcome?.finalPhase).toBe(TurnPhase.COMPLETED)
    const orphanThread = await harness.kernel.root.agent.getThread(crashedSession.id)
    expect(reconstructPendingInbox(orphanThread?.events ?? []).steer).toHaveLength(0)
  })

  it('prunes waitingSessionQueue on cancel and prevents concurrent Promise.all maxQueuedSessions TOCTOU', async () => {
    const harness = await createInboxServiceHarness(1, 2)
    const sessionAStarted = createDeferred()
    const releaseSessionA = createDeferred()
    harness.registerProvider((_req, callIndex) => ({
      async *[Symbol.asyncIterator]() {
        if (callIndex === 0) {
          sessionAStarted.resolve()
          await releaseSessionA.promise
        }
        yield* yieldText(`Done-${String(callIndex)}`)
      },
    }))

    const createExtraSession = (label: string) =>
      harness.kernel.root.agent.createSession({
        conversationKey: `test:queue-${label}`,
        platform: 'cli',
        botId: 'local',
        channelId: `ch-${label}`,
        modelId: TEST_MODEL_ID,
      })

    const [sessionB, sessionC, sessionD, sessionE, sessionF] = await Promise.all([
      createExtraSession('b'),
      createExtraSession('c'),
      createExtraSession('d'),
      createExtraSession('e'),
      createExtraSession('f'),
    ])

    const handleA = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Run A' }],
      principal: ALICE_INITIATOR,
    })
    await sessionAStarted.promise

    // Fill both waiting slots (B, C), then cancel both -> slot D must succeed (no ghost slots).
    const handleB = await harness.kernel.root.agent.submitTurn({
      sessionId: sessionB.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Run B' }],
      principal: BOB_MEMBER,
    })
    const handleC = await harness.kernel.root.agent.submitTurn({
      sessionId: sessionC.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Run C' }],
      principal: BOB_MEMBER,
    })
    await harness.kernel.root.agent.cancelTurn(handleB.turnId, 'cancel_b')
    await harness.kernel.root.agent.cancelTurn(handleC.turnId, 'cancel_c')

    // Now fire 3 distinct sessions concurrently into the 2 available slots -> strictly 2 admitted, 1 rejected.
    const burstResults = await Promise.allSettled([
      harness.kernel.root.agent.submitTurn({
        sessionId: sessionD.id,
        content: [{ type: ContentBlockType.TEXT, text: 'Run D' }],
        principal: BOB_MEMBER,
      }),
      harness.kernel.root.agent.submitTurn({
        sessionId: sessionE.id,
        content: [{ type: ContentBlockType.TEXT, text: 'Run E' }],
        principal: BOB_MEMBER,
      }),
      harness.kernel.root.agent.submitTurn({
        sessionId: sessionF.id,
        content: [{ type: ContentBlockType.TEXT, text: 'Run F' }],
        principal: BOB_MEMBER,
      }),
    ])

    const admitted = burstResults.filter((result) => result.status === 'fulfilled')
    const rejected = burstResults.filter((result) => result.status === 'rejected')
    expect(admitted).toHaveLength(2)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ code: AgentErrorCode.CONCURRENCY_LIMIT })

    releaseSessionA.resolve()
    await Promise.all([handleA.done, ...admitted.map((item) => item.value.done)])
  })

  it('honors external AbortSignal on queued followups and prevents archiveSession race with queued turns', async () => {
    const harness = await createInboxServiceHarness()
    const turn1Started = createDeferred()
    const releaseTurn1 = createDeferred()
    let modelCalls = 0

    harness.registerProvider((req) => ({
      async *[Symbol.asyncIterator]() {
        modelCalls += 1
        if (modelCalls === 1) {
          turn1Started.resolve()
          await new Promise<void>((resolve, reject) => {
            const onAbort = (): void => reject(req.signal.reason)
            req.signal.addEventListener('abort', onAbort, { once: true })
            void releaseTurn1.promise.then(() => {
              req.signal.removeEventListener('abort', onAbort)
              resolve()
            })
          })
        }
        yield* yieldText('Should only run for turn 1 if not archived')
      },
    }))

    // Pre-aborted signal MUST be rejected immediately at submitTurn entry.
    const preAborted = new AbortController()
    preAborted.abort('already_cancelled')
    await expect(
      harness.kernel.root.agent.submitTurn({
        sessionId: harness.sessionId,
        content: [{ type: ContentBlockType.TEXT, text: 'Never admit' }],
        principal: ALICE_INITIATOR,
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ code: AgentErrorCode.TURN_CANCELLED })

    const handle1 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Active turn' }],
      principal: ALICE_INITIATOR,
    })
    await turn1Started.promise

    // Queued followup with externalSignal -> aborting externalSignal settles handle2 immediately.
    const followupSignal = new AbortController()
    const handle2 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Queued with external signal' }],
      principal: BOB_MEMBER,
      signal: followupSignal.signal,
    })
    followupSignal.abort('caller_cancelled_queued')
    const outcome2 = await handle2.done
    expect(outcome2.finalPhase).toBe(TurnPhase.ABORTED)

    // Queued followup h3 during archiveSession -> h3 must settle as ABORTED, never run, and session ends ARCHIVED.
    const handle3 = await harness.kernel.root.agent.submitTurn({
      sessionId: harness.sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Queued before archive' }],
      principal: BOB_MEMBER,
    })
    await harness.kernel.root.agent.archiveSession(harness.sessionId)

    const [outcome1, outcome3] = await Promise.all([handle1.done, handle3.done])
    expect(outcome1.finalPhase).toBe(TurnPhase.ABORTED)
    expect(outcome3.finalPhase).toBe(TurnPhase.ABORTED)
    expect(modelCalls).toBe(1)

    const archivedSession = await harness.kernel.root.agent.getSession(harness.sessionId)
    expect(archivedSession?.status).toBe(AgentSessionStatus.ARCHIVED)
  })

  it('automatically lists and drains persisted followup items across sessions after AgentService restart respecting maxConcurrentTurns', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-inbox-restart-'))
    tempDirs.push(tempDir)
    const dbUrl = path.join(tempDir, 'durable-inbox-restart.sqlite')

    // Process 1: seed idle sessions with persisted followups + non-drainable sessions (consumed, waiting_approval, archived).
    const kernel1 = createKernel({
      rootDir: '/virtual/durable-inbox-restart-1',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel1)
    await kernel1.mountRootChild(RootChildGroup.CONTROL_PLANE, InMemoryConfigService, {
      maxConcurrentTurns: 1,
      dbUrl,
    })
    await kernel1.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel1.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
    await kernel1.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID, maxConcurrentTurns: 1 },
    })

    let seedClockMs = Date.now()
    const nextSeedNow = (): number => {
      seedClockMs += 1
      return seedClockMs
    }
    const dbHandle1 = createSessionDbHandle(kernel1.root.db.kysely)
    const appender1 = new EventAppender({ db: dbHandle1, now: nextSeedNow })
    const inbox1 = createDurableInbox({ appender: appender1, db: dbHandle1, now: nextSeedNow })

    const sessionPendingA = await appender1.createSession({
      conversationKey: 'restart-inbox:pending-a',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-a',
      modelId: TEST_MODEL_ID,
    })
    const sessionPendingB = await appender1.createSession({
      conversationKey: 'restart-inbox:pending-b',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-b',
      modelId: TEST_MODEL_ID,
    })
    const sessionConsumed = await appender1.createSession({
      conversationKey: 'restart-inbox:consumed',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-consumed',
      modelId: TEST_MODEL_ID,
    })
    const sessionArchived = await appender1.createSession({
      conversationKey: 'restart-inbox:archived',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-archived',
      modelId: TEST_MODEL_ID,
    })

    await inbox1.enqueue({
      sessionId: sessionPendingA.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Persisted followup A' }],
      principal: ALICE_INITIATOR,
      requestedMode: InboxMode.FOLLOWUP,
    })
    await inbox1.enqueue({
      sessionId: sessionPendingB.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Persisted followup B' }],
      principal: BOB_MEMBER,
      requestedMode: InboxMode.FOLLOWUP,
    })
    const consumedItem = await inbox1.enqueue({
      sessionId: sessionConsumed.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Already consumed' }],
      principal: ALICE_INITIATOR,
      requestedMode: InboxMode.FOLLOWUP,
    })
    await inbox1.dequeueNext(sessionConsumed.id, InboxMode.FOLLOWUP, {
      turnId: consumedItem.item.inboxId,
    })
    await inbox1.enqueue({
      sessionId: sessionArchived.id,
      content: [{ type: ContentBlockType.TEXT, text: 'Archived session message' }],
      principal: BOB_MEMBER,
      requestedMode: InboxMode.FOLLOWUP,
    })
    await appender1.archiveSession(sessionArchived.id)

    expect(await inbox1.listSessionIdsWithPendingItems()).toEqual([
      sessionPendingA.id,
      sessionPendingB.id,
    ])

    // Destroy old AgentService / kernel to simulate process restart.
    const idx1 = activeKernels.indexOf(kernel1)
    if (idx1 >= 0) activeKernels.splice(idx1, 1)
    await kernel1.shutdown({
      reason: ShutdownReason.MANUAL,
      exitCode: CLEAN_SHUTDOWN_EXIT_CODE,
    })

    // Process 2: start brand-new AgentService against the exact same SQLite file with maxConcurrentTurns = 1.
    const kernel2 = createKernel({
      rootDir: '/virtual/durable-inbox-restart-2',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel2)
    await kernel2.mountRootChild(RootChildGroup.CONTROL_PLANE, InMemoryConfigService, {
      maxConcurrentTurns: 1,
      dbUrl,
    })
    await kernel2.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel2.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    let inFlightCount = 0
    let maxObservedConcurrency = 0
    const drainedPrompts: string[] = []
    const provider: LlmProvider = {
      id: TEST_PROVIDER_ID,
      displayName: 'Restart Drain Mock Provider',
      listModels: () => [buildModelInfo()],
      stream(req) {
        return {
          async *[Symbol.asyncIterator]() {
            inFlightCount += 1
            maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlightCount)
            const promptText = extractAllUserTexts(req).join(' | ')
            drainedPrompts.push(promptText)
            try {
              await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
              yield* yieldText(`Auto-drained: ${promptText}`)
            } finally {
              inFlightCount -= 1
            }
          },
        }
      },
    }
    kernel2.root.llm.registerProvider(provider)

    await kernel2.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID, maxConcurrentTurns: 1 },
    })

    // Without any manual drainSessionInbox() call, AgentService automatically drains both persisted sessions!
    await waitForInboxCondition(async () => {
      const threadA = await kernel2.root.agent.getThread(sessionPendingA.id)
      const threadB = await kernel2.root.agent.getThread(sessionPendingB.id)
      const hasCompletedA =
        threadA?.events.some((event) => event.type === AgentEventType.TURN_COMPLETED) ?? false
      const hasCompletedB =
        threadB?.events.some((event) => event.type === AgentEventType.TURN_COMPLETED) ?? false
      return (
        hasCompletedA &&
        hasCompletedB &&
        threadA?.session.status === AgentSessionStatus.IDLE &&
        threadB?.session.status === AgentSessionStatus.IDLE
      )
    })

    expect(maxObservedConcurrency).toBe(1)
    expect(drainedPrompts).toContain('Persisted followup A')
    expect(drainedPrompts).toContain('Persisted followup B')
    expect(drainedPrompts).not.toContain('Already consumed')
    expect(drainedPrompts).not.toContain('Archived session message')

    const threadA = await kernel2.root.agent.getThread(sessionPendingA.id)
    const threadB = await kernel2.root.agent.getThread(sessionPendingB.id)
    expect(reconstructPendingInbox(threadA?.events ?? []).followup).toHaveLength(0)
    expect(reconstructPendingInbox(threadB?.events ?? []).followup).toHaveLength(0)
  })
})
