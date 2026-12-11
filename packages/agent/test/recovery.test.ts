import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AgentSessionStatus,
  ApprovalRiskLevel,
  ApprovalStatus,
  createSqliteConnection,
  DatabaseService,
  DbDialect,
  EventSurface,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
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
import { LlmService } from '../src/llm/service.ts'
import {
  ContentBlockType,
  FinishReason,
  type LlmModelInfo,
  type LlmProvider,
  type LlmStreamChunk,
} from '../src/llm/types.ts'
import { AgentService } from '../src/loop/service.ts'
import { AgentEventName, type ApprovalRequestEvent, TurnPhase } from '../src/loop/types.ts'
import { deriveMessages } from '../src/session/projection.ts'
import {
  buildRecoveredToolResultEvent,
  buildRehydratedApprovalAbortedEvent,
  buildRehydratedApprovalCompletedEvent,
  buildRehydratedApprovalErrorResultEvent,
  CRASH_RECOVERY_ABORT_REASON,
  extractRecoveredApprovalOriginContext,
  REHYDRATED_APPROVAL_CANCELLED_CODE,
  REHYDRATED_APPROVAL_DENIED_CODE,
  REHYDRATED_APPROVAL_EXPIRED_CODE,
  recoverCrashedSessions,
} from '../src/session/recovery.ts'
import { createSessionDbHandle, EventAppender, type SessionDbHandle } from '../src/session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type PrincipalRef,
  SessionErrorCode,
} from '../src/session/types.ts'
import { createApprovalBroker } from '../src/tools/approvals.ts'
import {
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
} from '../src/tools/types.ts'

const NOW_TIMESTAMP_MS = 1_765_173_600_000
const PAST_EXPIRY_OFFSET_MS = 10_000
const FUTURE_EXPIRY_OFFSET_MS = 60_000
const MODEL_ID = 'anthropic/claude-sonnet-4-5'
const RESTART_PROVIDER_ID = 'restart-mock'
const RESTART_MODEL_ID = 'restart-mock/v1'
const CONTEXT_WINDOW_SIZE = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const CLEAN_SHUTDOWN_EXIT_CODE = 0
const SHORT_RESTART_EXPIRY_MS = 150
const POLL_INTERVAL_MS = 15
const POLL_TIMEOUT_MS = 3_000
const TURN_ID_A = '0196f8a2-7c12-7000-8000-000000000101'
const TURN_ID_B = '0196f8a2-7c12-7000-8000-000000000102'
const STEP_ID_1 = '0196f8a2-7c14-7000-8000-000000000201'

const REQUESTER_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

interface TestDbHarness {
  readonly connection: SqliteConnectionHandle
  readonly db: SessionDbHandle
  readonly appender: EventAppender
  readonly emittedEvents: AgentEventRecord[]
}

const activeConnections: SqliteConnectionHandle[] = []
const activeKernels: KernelHandle[] = []
const tempDirs: string[] = []

class FileBackedConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context, dbUrl: string) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: dbUrl },
      agent: { defaultModel: RESTART_MODEL_ID },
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

function buildRestartModelInfo(): LlmModelInfo {
  return {
    id: RESTART_MODEL_ID,
    providerId: RESTART_PROVIDER_ID,
    displayName: 'Restart Mock Model',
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

async function* yieldToolCallStream(
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: RESTART_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: 'tool_use', toolUseId, toolName }
  yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(input) }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
}

async function* yieldSimpleTextStream(text: string): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: RESTART_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: 'text' }
  yield { type: 'text_delta', index: 0, text }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.STOP }
}

async function createTempSqliteUrl(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-recovery-test-'))
  tempDirs.push(dir)
  return path.join(dir, 'agent-recovery.sqlite')
}

async function bootRestartKernel(options: {
  readonly dbUrl: string
  readonly approvalTimeoutMs?: number
}): Promise<{
  readonly kernel: KernelHandle
  readonly requestedEvents: ApprovalRequestEvent[]
}> {
  const kernel = createKernel({
    rootDir: '/virtual/recovery-restart',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  const requestedEvents: ApprovalRequestEvent[] = []
  kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
    requestedEvents.push(event)
  })

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, FileBackedConfigService, options.dbUrl)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
    loopConfig: { defaultModel: RESTART_MODEL_ID },
    approvalTimeoutMs: options.approvalTimeoutMs,
  })

  return { kernel, requestedEvents }
}

async function shutdownKernel(kernel: KernelHandle): Promise<void> {
  const idx = activeKernels.indexOf(kernel)
  if (idx >= 0) activeKernels.splice(idx, 1)
  await kernel.shutdown({
    reason: ShutdownReason.MANUAL,
    exitCode: CLEAN_SHUTDOWN_EXIT_CODE,
  })
}

async function waitForCondition(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error('Timed out waiting for recovery condition')
}

function registerDeployTool(
  kernel: KernelHandle,
  onExecute: (
    input: { readonly target: string; readonly count: number },
    userId: string | null,
  ) => void,
): void {
  kernel.root.agent.registerTool({
    name: 'ops.deploy',
    description: 'High-risk deployment tool requiring human approval',
    inputSchema: z.object({
      target: z.string().min(1),
      count: z.number().int().positive(),
    }),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    async execute(input, ctx) {
      onExecute(input, ctx.principal.userId)
      return {
        ok: true,
        content: [
          {
            type: ContentBlockType.TEXT,
            text: `Deployed ${input.target} x${String(input.count)}`,
          },
        ],
      }
    },
  })
}

function registerMockToolProvider(kernel: KernelHandle, toolCallId: string): void {
  const provider: LlmProvider = {
    id: RESTART_PROVIDER_ID,
    displayName: 'Restart Mock',
    listModels: () => [buildRestartModelInfo()],
    stream() {
      return yieldToolCallStream(toolCallId, 'ops.deploy', { target: 'staging', count: 1 })
    },
  }
  kernel.root.llm.registerProvider(provider)
}

async function createPendingApprovalBeforeRestart(options: {
  readonly dbUrl: string
  readonly toolCallId: string
  readonly approvalTimeoutMs?: number
}): Promise<{
  readonly sessionId: string
  readonly approvalId: string
  readonly preRestartExecutions: number
}> {
  const { kernel: kernel1 } = await bootRestartKernel({
    dbUrl: options.dbUrl,
    approvalTimeoutMs: options.approvalTimeoutMs,
  })
  let preRestartExecutions = 0
  registerDeployTool(kernel1, () => {
    preRestartExecutions += 1
  })
  registerMockToolProvider(kernel1, options.toolCallId)

  let capturedApprovalId: string | null = null
  const approvalRequested = new Promise<string>((resolve) => {
    kernel1.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      capturedApprovalId = event.approvalId
      resolve(event.approvalId)
    })
  })

  const session = await kernel1.root.agent.createSession({
    conversationKey: `restart:${options.toolCallId}`,
    platform: 'cli',
    botId: 'local',
    channelId: 'restart-ch',
    modelId: RESTART_MODEL_ID,
  })

  const handle = await kernel1.root.agent.submitTurn({
    sessionId: session.id,
    content: [{ type: ContentBlockType.TEXT, text: 'Deploy staging now' }],
    principal: REQUESTER_PRINCIPAL,
  })
  const approvalId = await approvalRequested
  expect(capturedApprovalId).toBe(approvalId)
  expect((await kernel1.root.agent.getSession(session.id))?.status).toBe(
    AgentSessionStatus.WAITING_APPROVAL,
  )
  expect(preRestartExecutions).toBe(0)

  // Destroy old AgentService to simulate process restart while approval is unexpired.
  await shutdownKernel(kernel1)
  await handle.done
  return { sessionId: session.id, approvalId, preRestartExecutions }
}

async function createRecoveryHarness(): Promise<TestDbHarness> {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()

  const db = createSessionDbHandle(connection.kysely)
  const emittedEvents: AgentEventRecord[] = []
  const appender = new EventAppender({
    db,
    onEventAppended: (record) => {
      emittedEvents.push(record)
    },
    now: () => NOW_TIMESTAMP_MS,
  })

  return { connection, db, appender, emittedEvents }
}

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
  while (activeConnections.length > 0) {
    const handle = activeConnections.pop()
    await handle?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('recoverCrashedSessions conservative idempotent recovery', () => {
  it('appends TOOL_OUTCOME_UNKNOWN for dangling tool.call and turn.aborted(crash_recovered), and is strictly idempotent', async () => {
    const { db, appender } = await createRecoveryHarness()
    const session = await appender.createSession({
      conversationKey: 'cli:local:session-1',
      platform: 'cli',
      botId: 'local',
      channelId: 'default',
      modelId: MODEL_ID,
    })

    await appender.updateSessionStatus(session.id, AgentSessionStatus.RUNNING)
    await appender.append({
      sessionId: session.id,
      turnId: TURN_ID_A,
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'Deploy staging build' }] },
    })
    await appender.append({
      sessionId: session.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_CALL,
      payload: { toolCallId: 'call_done', toolName: 'core.get_time', input: {} },
    })
    await appender.append({
      sessionId: session.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_RESULT,
      payload: {
        toolCallId: 'call_done',
        toolName: 'core.get_time',
        isError: false,
        content: [{ type: ContentBlockType.TEXT, text: 'ok' }],
      },
    })
    await appender.append({
      sessionId: session.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_CALL,
      payload: {
        toolCallId: 'call_dangling_1',
        toolName: 'deploy.push',
        input: { env: 'staging' },
      },
    })
    await appender.append({
      sessionId: session.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_CALL,
      payload: { toolCallId: 'call_dangling_2', toolName: 'notify.webhook', input: { id: 9 } },
    })

    const firstReport = await recoverCrashedSessions({
      db,
      appender,
      now: () => NOW_TIMESTAMP_MS,
    })

    expect(firstReport.scannedSessions).toBe(1)
    expect(firstReport.recoveredToolCallCount).toBe(2)
    expect(firstReport.recoveredSessions).toHaveLength(1)
    expect(firstReport.recoveredSessions[0]).toMatchObject({
      sessionId: session.id,
      turnId: TURN_ID_A,
      previousStatus: AgentSessionStatus.RUNNING,
      nextStatus: AgentSessionStatus.IDLE,
      recoveredToolCallIds: ['call_dangling_1', 'call_dangling_2'],
      isTurnAborted: true,
    })

    const updatedSession = await appender.getSession(session.id)
    expect(updatedSession?.status).toBe(AgentSessionStatus.IDLE)
    expect(updatedSession?.lastSeq).toBe(8)

    const allEvents = await appender.loadAllEvents(session.id)
    expect(allEvents).toHaveLength(8)

    const synth1 = allEvents[5]
    const synth2 = allEvents[6]
    const aborted = allEvents[7]

    expect(synth1?.type).toBe(AgentEventType.TOOL_RESULT)
    expect(synth1?.surface).toBe(EventSurface.APPEND)
    expect(synth1?.ignorable).toBe(0)
    expect(synth1?.payload.toolCallId).toBe('call_dangling_1')
    expect(synth1?.payload.errorCode).toBe(SessionErrorCode.TOOL_OUTCOME_UNKNOWN)
    expect(synth1?.payload.isError).toBe(true)

    expect(synth2?.type).toBe(AgentEventType.TOOL_RESULT)
    expect(synth2?.payload.toolCallId).toBe('call_dangling_2')
    expect(synth2?.payload.errorCode).toBe(SessionErrorCode.TOOL_OUTCOME_UNKNOWN)

    expect(aborted?.type).toBe(AgentEventType.TURN_ABORTED)
    expect(aborted?.surface).toBe(EventSurface.EPHEMERAL)
    expect(aborted?.ignorable).toBe(1)
    expect(aborted?.payload.reason).toBe(CRASH_RECOVERY_ABORT_REASON)

    // Projected messages must now have every tool_use paired with a tool_result (and hide turn.aborted).
    const projected = deriveMessages(allEvents)
    const toolUseIds = projected.flatMap((msg) =>
      msg.content
        .filter((block) => block.type === ContentBlockType.TOOL_USE)
        .map((block) => block.id),
    )
    const toolResultIds = projected.flatMap((msg) =>
      msg.content
        .filter((block) => block.type === ContentBlockType.TOOL_RESULT)
        .map((block) => block.toolUseId),
    )
    expect(toolResultIds).toEqual(toolUseIds)

    // Second consecutive run must be 100% idempotent with zero additional events.
    const secondReport = await recoverCrashedSessions({
      db,
      appender,
      now: () => NOW_TIMESTAMP_MS + 1,
    })
    expect(secondReport.scannedSessions).toBe(0)
    expect(secondReport.recoveredSessions).toHaveLength(0)
    expect(secondReport.recoveredToolCallCount).toBe(0)
    expect((await appender.loadAllEvents(session.id)).length).toBe(8)
  })

  it('expires overdue agent_approvals while keeping unexpired pending approvals intact', async () => {
    const { db, appender } = await createRecoveryHarness()

    const expiredSession = await appender.createSession({
      conversationKey: 'cli:local:approval-expired',
      platform: 'cli',
      botId: 'local',
      channelId: 'chan-a',
      modelId: MODEL_ID,
    })
    const activeSession = await appender.createSession({
      conversationKey: 'cli:local:approval-active',
      platform: 'cli',
      botId: 'local',
      channelId: 'chan-b',
      modelId: MODEL_ID,
    })

    await appender.updateSessionStatus(expiredSession.id, AgentSessionStatus.WAITING_APPROVAL)
    await appender.updateSessionStatus(activeSession.id, AgentSessionStatus.WAITING_APPROVAL)

    await appender.append({
      sessionId: expiredSession.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_CALL,
      payload: { toolCallId: 'call_exp', toolName: 'fs.delete', input: { path: '/tmp/a' } },
    })
    await appender.append({
      sessionId: activeSession.id,
      turnId: TURN_ID_B,
      stepId: STEP_ID_1,
      type: AgentEventType.TOOL_CALL,
      payload: { toolCallId: 'call_fresh', toolName: 'fs.delete', input: { path: '/tmp/b' } },
    })

    await db.kysely
      .insertInto('agent_approvals')
      .values([
        {
          id: 'appr_expired',
          session_id: expiredSession.id,
          turn_id: TURN_ID_A,
          tool_call_id: 'call_exp',
          tool_name: 'fs.delete',
          normalized_args_json: '{"path":"/tmp/a"}',
          risk_level: ApprovalRiskLevel.HIGH,
          requested_by_user_id: null,
          status: ApprovalStatus.PENDING,
          resolved_by_user_id: null,
          resolution_json: null,
          expires_at: NOW_TIMESTAMP_MS - PAST_EXPIRY_OFFSET_MS,
          created_at: NOW_TIMESTAMP_MS - FUTURE_EXPIRY_OFFSET_MS,
          resolved_at: null,
        },
        {
          id: 'appr_fresh',
          session_id: activeSession.id,
          turn_id: TURN_ID_B,
          tool_call_id: 'call_fresh',
          tool_name: 'fs.delete',
          normalized_args_json: '{"path":"/tmp/b"}',
          risk_level: ApprovalRiskLevel.HIGH,
          requested_by_user_id: null,
          status: ApprovalStatus.PENDING,
          resolved_by_user_id: null,
          resolution_json: null,
          expires_at: NOW_TIMESTAMP_MS + FUTURE_EXPIRY_OFFSET_MS,
          created_at: NOW_TIMESTAMP_MS - PAST_EXPIRY_OFFSET_MS,
          resolved_at: null,
        },
      ])
      .execute()

    const report = await recoverCrashedSessions({
      db,
      appender,
      now: () => NOW_TIMESTAMP_MS,
    })

    expect(report.expiredApprovalIds).toEqual(['appr_expired'])
    expect(report.pendingApprovalIds).toEqual(['appr_fresh'])
    expect(report.recoveredSessions).toHaveLength(1)
    expect(report.recoveredSessions[0]?.sessionId).toBe(expiredSession.id)

    const approvalRows = await db.kysely
      .selectFrom('agent_approvals')
      .select(['id', 'status', 'resolved_at'])
      .orderBy('id', 'asc')
      .execute()

    expect(approvalRows).toEqual([
      { id: 'appr_expired', status: ApprovalStatus.EXPIRED, resolved_at: NOW_TIMESTAMP_MS },
      { id: 'appr_fresh', status: ApprovalStatus.PENDING, resolved_at: null },
    ])

    // Expired waiting_approval session transitions to idle with APPROVAL_TIMEOUT + turn.aborted.
    const expiredSessionAfter = await appender.getSession(expiredSession.id)
    expect(expiredSessionAfter?.status).toBe(AgentSessionStatus.IDLE)
    const expiredEvents = await appender.loadAllEvents(expiredSession.id)
    expect(expiredEvents[1]?.payload.errorCode).toBe(SessionErrorCode.APPROVAL_TIMEOUT)
    expect(expiredEvents[2]?.type).toBe(AgentEventType.TURN_ABORTED)
    expect(expiredEvents[2]?.payload.reason).toBe(CRASH_RECOVERY_ABORT_REASON)

    // Unexpired waiting_approval session stays waiting_approval with no premature synthetic result.
    const activeSessionAfter = await appender.getSession(activeSession.id)
    expect(activeSessionAfter?.status).toBe(AgentSessionStatus.WAITING_APPROVAL)
    expect((await appender.loadAllEvents(activeSession.id)).length).toBe(1)

    // Second scan remains strictly idempotent while active approval is still unexpired.
    const secondReport = await recoverCrashedSessions({
      db,
      appender,
      now: () => NOW_TIMESTAMP_MS + 1,
    })
    expect(secondReport.expiredApprovalIds).toEqual([])
    expect(secondReport.pendingApprovalIds).toEqual(['appr_fresh'])
    expect(secondReport.recoveredSessions).toEqual([])
    expect((await appender.loadAllEvents(expiredSession.id)).length).toBe(3)
    expect((await appender.loadAllEvents(activeSession.id)).length).toBe(1)
  })
})

describe('rehydrated unexpired approval recovery across AgentService restart', () => {
  it('rehydrates unexpired approval across restart, enforces G1/G2 on editedArgs, executes tool on approve, and converges session to idle', async () => {
    const dbUrl = await createTempSqliteUrl()
    const { sessionId, approvalId, preRestartExecutions } =
      await createPendingApprovalBeforeRestart({
        dbUrl,
        toolCallId: 'call_restart_approve',
      })
    expect(preRestartExecutions).toBe(0)

    // Boot brand-new AgentService against the exact same SQLite file on disk.
    const { kernel: kernel2, requestedEvents } = await bootRestartKernel({ dbUrl })
    expect(kernel2.root.agent.lastRecoveryReport?.pendingApprovalIds).toContain(approvalId)
    expect(kernel2.root.agent.approvals.hasActiveWaiter(approvalId)).toBe(true)
    expect(requestedEvents.map((event) => event.approvalId)).toContain(approvalId)
    expect((await kernel2.root.agent.getSession(sessionId))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )

    const executedCalls: Array<{
      readonly target: string
      readonly count: number
      readonly userId: string | null
    }> = []
    registerDeployTool(kernel2, (input, userId) => {
      executedCalls.push({ target: input.target, count: input.count, userId })
    })
    kernel2.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      const resolved = toolCtx.resolvedInput as { readonly target?: string }
      if (resolved.target === 'forbidden') {
        return { action: ToolGuardAction.DENY, reason: 'forbidden target blocked by guard' }
      }
      return next()
    })

    // 1) Invalid editedArgs fails G1 Zod without mutating pending ticket.
    await expect(
      kernel2.root.agent.resolveApproval({
        approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs: { target: 'canary', count: -1 },
      }),
    ).rejects.toMatchObject({ code: ToolErrorCode.INVALID_INPUT })

    // 2) Guard-forbidden editedArgs fails G2 without mutating pending ticket.
    await expect(
      kernel2.root.agent.resolveApproval({
        approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs: { target: 'forbidden', count: 1 },
      }),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_DENIED })
    expect(executedCalls).toHaveLength(0)

    // 3) Valid editedArgs approves, executes tool once with original principal, persists tool.result, and converges to IDLE.
    const outcome = await kernel2.root.agent.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-1',
      editedArgs: { target: 'canary', count: 2 },
    })
    expect(outcome.status).toBe('resolved')
    expect(executedCalls).toEqual([
      { target: 'canary', count: 2, userId: REQUESTER_PRINCIPAL.userId },
    ])

    const thread = await kernel2.root.agent.getThread(sessionId)
    expect(thread?.session.status).toBe(AgentSessionStatus.IDLE)
    const toolResult = thread?.events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === 'call_restart_approve',
    )
    expect(toolResult).toBeDefined()
    expect(toolResult?.payload.isError).toBe(false)
    expect(JSON.stringify(toolResult?.payload.content)).toContain('Deployed canary x2')

    const projected = deriveMessages(thread?.events ?? [])
    const toolUseIds = projected.flatMap((msg) =>
      msg.content
        .filter((block) => block.type === ContentBlockType.TOOL_USE)
        .map((block) => block.id),
    )
    const toolResultIds = projected.flatMap((msg) =>
      msg.content
        .filter((block) => block.type === ContentBlockType.TOOL_RESULT)
        .map((block) => block.toolUseId),
    )
    expect(toolResultIds).toEqual(toolUseIds)

    // Subsequent normal turn on the recovered session executes cleanly.
    kernel2.root.llm.registerProvider({
      id: RESTART_PROVIDER_ID,
      displayName: 'Followup Mock',
      listModels: () => [buildRestartModelInfo()],
      stream: () => yieldSimpleTextStream('Follow-up turn succeeded'),
    })
    const nextHandle = await kernel2.root.agent.submitTurn({
      sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Confirm deployment status' }],
      principal: REQUESTER_PRINCIPAL,
    })
    const nextOutcome = await nextHandle.done
    expect(nextOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(nextOutcome.finalText).toBe('Follow-up turn succeeded')
  })

  it('persists synthetic TOOL_APPROVAL_DENIED tool.result + turn.aborted and converges to idle when rejected after restart', async () => {
    const dbUrl = await createTempSqliteUrl()
    const { sessionId, approvalId } = await createPendingApprovalBeforeRestart({
      dbUrl,
      toolCallId: 'call_restart_reject',
    })

    const { kernel: kernel2 } = await bootRestartKernel({ dbUrl })
    let postRestartExecutions = 0
    registerDeployTool(kernel2, () => {
      postRestartExecutions += 1
    })

    const outcome = await kernel2.root.agent.resolveApproval({
      approvalId,
      decision: ApprovalStatus.REJECTED,
      resolvedByUserId: 'admin-2',
      reason: 'release freeze active',
    })
    expect(outcome.status).toBe('resolved')
    expect(postRestartExecutions).toBe(0)

    const thread = await kernel2.root.agent.getThread(sessionId)
    expect(thread?.session.status).toBe(AgentSessionStatus.IDLE)

    const syntheticResult = thread?.events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === 'call_restart_reject',
    )
    expect(syntheticResult?.payload.isError).toBe(true)
    expect(syntheticResult?.payload.errorCode).toBe(REHYDRATED_APPROVAL_DENIED_CODE)

    const abortedEvent = thread?.events.find((event) => event.type === AgentEventType.TURN_ABORTED)
    expect(abortedEvent).toBeDefined()
    expect(abortedEvent?.payload.approvalId).toBe(approvalId)
  })

  it('automatically expires rehydrated approval via expires_at timer after restart and converges to idle', async () => {
    const dbUrl = await createTempSqliteUrl()
    const { sessionId, approvalId } = await createPendingApprovalBeforeRestart({
      dbUrl,
      toolCallId: 'call_restart_expire',
      approvalTimeoutMs: SHORT_RESTART_EXPIRY_MS,
    })

    const { kernel: kernel2 } = await bootRestartKernel({ dbUrl })
    let postRestartExecutions = 0
    registerDeployTool(kernel2, () => {
      postRestartExecutions += 1
    })

    await waitForCondition(async () => {
      const session = await kernel2.root.agent.getSession(sessionId)
      return session?.status === AgentSessionStatus.IDLE
    })

    expect(postRestartExecutions).toBe(0)
    expect((await kernel2.root.agent.getApproval(approvalId))?.status).toBe(ApprovalStatus.EXPIRED)

    const thread = await kernel2.root.agent.getThread(sessionId)
    const expiredResult = thread?.events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT &&
        event.payload.toolCallId === 'call_restart_expire',
    )
    expect(expiredResult?.payload.isError).toBe(true)
    expect(expiredResult?.payload.errorCode).toBe(REHYDRATED_APPROVAL_EXPIRED_CODE)
    expect(thread?.events.some((event) => event.type === AgentEventType.TURN_ABORTED)).toBe(true)
  })

  it('queues concurrent submitTurn while session awaits rehydrated approval and drains after tool.result commits', async () => {
    const dbUrl = await createTempSqliteUrl()
    const { sessionId, approvalId } = await createPendingApprovalBeforeRestart({
      dbUrl,
      toolCallId: 'call_restart_queued_turn',
      approvalTimeoutMs: FUTURE_EXPIRY_OFFSET_MS,
    })

    const observedPrompts: unknown[] = []
    const { kernel: kernel2 } = await bootRestartKernel({ dbUrl })
    kernel2.root.llm.registerProvider({
      id: RESTART_PROVIDER_ID,
      displayName: 'Restart Provider',
      listModels: () => [
        {
          id: RESTART_MODEL_ID,
          providerId: RESTART_PROVIDER_ID,
          displayName: 'v1',
          capabilities: {
            contextWindow: CONTEXT_WINDOW_SIZE,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            supportsTools: true,
            supportsVision: false,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
      ],
      stream(req) {
        observedPrompts.push(req.messages)
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'message_start', model: req.modelId }
            yield { type: 'block_start', index: 0, blockType: 'text' }
            yield { type: 'text_delta', index: 0, text: 'Follow-up after approval' }
            yield { type: 'block_stop', index: 0 }
            yield { type: 'message_stop', finishReason: FinishReason.STOP }
          },
        }
      },
    })
    let executedCount = 0
    registerDeployTool(kernel2, () => {
      executedCount += 1
    })

    // Submitting a new turn while session is still WAITING_APPROVAL must enqueue to Durable Inbox
    const queuedHandle = await kernel2.root.agent.submitTurn({
      sessionId,
      content: [{ type: ContentBlockType.TEXT, text: 'Status check after deploy' }],
      principal: {
        userId: 'u-restart-queued',
        displayName: 'Tester',
        role: 'admin',
        isAdmin: true,
      },
    })
    expect(queuedHandle.queued).toBe(true)
    expect(observedPrompts).toHaveLength(0)

    // Approving the rehydrated ticket executes the recovered tool first, then drains the queued turn
    const resolved = await kernel2.root.agent.resolveApproval({
      approvalId,
      decision: 'approved',
      resolvedByUserId: 'admin-rehydrate',
    })
    expect(resolved.status).toBe('resolved')

    const followUpOutcome = await queuedHandle.done
    expect(followUpOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(executedCount).toBe(1)
    expect(observedPrompts).toHaveLength(1)
    // The follow-up turn prompt MUST see the recovered tool_result (never stripped as orphan!)
    expect(JSON.stringify(observedPrompts[0])).toContain('call_restart_queued_turn')
  })

  it('never transitions session status to RUNNING when standalone ApprovalBroker resolves without an active waiter', async () => {
    const { db, appender } = await createRecoveryHarness()
    let clockMs = NOW_TIMESTAMP_MS
    const broker = createApprovalBroker({
      db,
      approvalTimeoutMs: FUTURE_EXPIRY_OFFSET_MS,
      now: () => clockMs,
    })

    const sessionA = await appender.createSession({
      conversationKey: 'standalone:approve-no-waiter',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-standalone-a',
      modelId: MODEL_ID,
    })
    const sessionB = await appender.createSession({
      conversationKey: 'standalone:expire-no-waiter',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-standalone-b',
      modelId: MODEL_ID,
    })

    const ticketA = await broker.createApproval({
      sessionId: sessionA.id,
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      toolCallId: 'call_no_waiter_approve',
      toolName: 'ops.deploy',
      normalizedArgs: { target: 'prod' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-1',
    })
    const ticketB = await broker.createApproval({
      sessionId: sessionB.id,
      turnId: TURN_ID_B,
      stepId: STEP_ID_1,
      toolCallId: 'call_no_waiter_expire',
      toolName: 'ops.deploy',
      normalizedArgs: { target: 'prod' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-1',
    })

    expect(broker.activeWaiterCount).toBe(0)
    expect((await appender.getSession(sessionA.id))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )

    // Resolving without any attached waiter MUST NOT blindly flip session status to RUNNING.
    const resolveOutcome = await broker.resolveApproval({
      approvalId: ticketA.id,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-1',
    })
    expect(resolveOutcome.status).toBe('resolved')
    expect((await appender.getSession(sessionA.id))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )

    // Expiring without any attached waiter MUST NOT blindly flip session status to RUNNING either.
    clockMs = NOW_TIMESTAMP_MS + FUTURE_EXPIRY_OFFSET_MS + 1
    expect(await broker.sweepExpired()).toEqual([ticketB.id])
    expect((await appender.getSession(sessionB.id))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )
  })
})

function makeSyntheticEvent(
  seq: number,
  turnId: string,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>>,
  stepId: string | null = null,
): AgentEventRecord {
  return Object.freeze({
    sessionId: 'sess-origin-test',
    seq,
    turnId,
    stepId,
    type,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload,
    createdAt: NOW_TIMESTAMP_MS + seq,
  })
}

function buildMalformedOriginEvents(): readonly AgentEventRecord[] {
  return [
    makeSyntheticEvent(1, 'other-turn', AgentEventType.TURN_STARTED, {
      principal: { userId: 'other', displayName: 'Other', role: 'admin', isAdmin: true },
    }),
    makeSyntheticEvent(2, TURN_ID_A, AgentEventType.TURN_STARTED, {
      principal: { userId: 42, displayName: 'BadUser', role: 'member', isAdmin: 'no' },
      modelId: 999,
      metadata: 'not-a-record',
    }),
    makeSyntheticEvent(3, TURN_ID_A, AgentEventType.USER_MESSAGE, {
      principal: { userId: null, displayName: 'Guest Fallback', role: 'guest', isAdmin: false },
    }),
    makeSyntheticEvent(4, TURN_ID_A, AgentEventType.USER_MESSAGE, {
      principal: { userId: 'u-ignored', displayName: 'Ignored', role: 'admin', isAdmin: true },
    }),
    makeSyntheticEvent(
      5,
      TURN_ID_A,
      AgentEventType.TOOL_CALL,
      { toolCallId: 'call-origin-1', toolName: 'ops.deploy', input: 'malformed-non-record' },
      STEP_ID_1,
    ),
    makeSyntheticEvent(6, TURN_ID_A, AgentEventType.TOOL_RESULT, {
      toolCallId: 'call-origin-1',
      ok: true,
    }),
  ]
}

async function seedMultiApprovalRunningSession(
  db: SessionDbHandle,
  appender: EventAppender,
): Promise<string> {
  const session = await appender.createSession({
    conversationKey: 'cli:multi-approval',
    platform: 'cli',
    botId: 'local',
    channelId: 'ch-multi',
    modelId: MODEL_ID,
  })
  const base = {
    sessionId: session.id,
    turnId: TURN_ID_A,
    surface: EventSurface.APPEND,
    ignorable: 0 as const,
  }
  await appender.appendBatchInSession(
    session.id,
    [
      { ...base, type: AgentEventType.TOOL_CALL, payload: { toolCallId: 999, toolName: 'bad' } },
      { ...base, type: AgentEventType.TOOL_RESULT, payload: { toolCallId: '' } },
      {
        ...base,
        stepId: STEP_ID_1,
        type: AgentEventType.TOOL_CALL,
        payload: { toolCallId: 'call-active-1', toolName: 'ops.a', input: {} },
      },
      {
        ...base,
        stepId: STEP_ID_1,
        type: AgentEventType.TOOL_CALL,
        payload: { toolCallId: 'call-active-2', toolName: 'ops.b', input: {} },
      },
    ],
    { nextSessionStatus: AgentSessionStatus.RUNNING },
  )
  await insertPendingApprovalPair(db, session.id)
  return session.id
}

async function insertPendingApprovalPair(db: SessionDbHandle, sessionId: string): Promise<void> {
  const baseRow = {
    session_id: sessionId,
    turn_id: TURN_ID_A,
    normalized_args_json: '{}',
    risk_level: ApprovalRiskLevel.HIGH,
    requested_by_user_id: 'u1',
    status: ApprovalStatus.PENDING,
    resolved_by_user_id: null,
    resolution_json: null,
    expires_at: NOW_TIMESTAMP_MS + FUTURE_EXPIRY_OFFSET_MS,
    resolved_at: null,
  }
  await db.kysely
    .insertInto('agent_approvals')
    .values([
      {
        ...baseRow,
        id: 'apr-multi-1',
        tool_call_id: 'call-active-1',
        tool_name: 'ops.a',
        created_at: NOW_TIMESTAMP_MS,
      },
      {
        ...baseRow,
        id: 'apr-multi-2',
        tool_call_id: 'call-active-2',
        tool_name: 'ops.b',
        created_at: NOW_TIMESTAMP_MS + 1,
      },
    ])
    .execute()
}

describe('recovery origin extraction, synthetic event builders, and edge branches', () => {
  it('reconstructs origin context across malformed, fallback, and already-resolved events', () => {
    const fallbackArgs = Object.freeze({ target: 'fallback' })
    const resolved = extractRecoveredApprovalOriginContext(buildMalformedOriginEvents(), {
      turnId: TURN_ID_A,
      toolCallId: 'call-origin-1',
      requestedByUserId: 'req-user',
      fallbackArgs,
    })
    expect(resolved.hasExistingToolResult).toBe(true)
    expect(resolved.stepId).toBe(STEP_ID_1)
    expect(resolved.rawInput).toBe(fallbackArgs)
    expect(resolved.principal).toEqual({
      userId: null,
      displayName: 'Guest Fallback',
      role: 'guest',
      isAdmin: false,
    })

    const failClosed = extractRecoveredApprovalOriginContext([], {
      turnId: TURN_ID_B,
      toolCallId: 'call-missing',
      requestedByUserId: null,
      fallbackArgs,
    })
    expect(failClosed.principal).toEqual({
      userId: null,
      displayName: 'recovered-user',
      role: 'member',
      isAdmin: false,
    })

    const withMeta = extractRecoveredApprovalOriginContext(
      [
        makeSyntheticEvent(1, TURN_ID_B, AgentEventType.TURN_STARTED, {
          principal: 'not-an-object',
          modelId: MODEL_ID,
          metadata: { channel: 'ops' },
        }),
      ],
      {
        turnId: TURN_ID_B,
        toolCallId: 'call-missing',
        requestedByUserId: 'usr-fallback',
        fallbackArgs,
      },
    )
    expect(withMeta.principal.userId).toBe('usr-fallback')
    expect(withMeta.modelId).toBe(MODEL_ID)
    expect(withMeta.metadata).toEqual({ channel: 'ops' })
  })

  it('builds rehydrated failure, aborted, and completed events across all statuses', () => {
    const base = {
      sessionId: 'sess-1',
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      approvalId: 'apr-cancel',
      toolCallId: 'call-cancel',
      toolName: 'ops.deploy',
      resolvedByUserId: 'admin-1',
      createdAt: NOW_TIMESTAMP_MS,
    }
    expect(
      buildRehydratedApprovalErrorResultEvent({ ...base, status: ApprovalStatus.CANCELLED }).payload
        .errorCode,
    ).toBe(REHYDRATED_APPROVAL_CANCELLED_CODE)
    expect(
      buildRehydratedApprovalAbortedEvent({
        ...base,
        status: ApprovalStatus.CANCELLED,
        reason: 'operator_abort',
      }).payload.reason,
    ).toBe('approval_cancelled')
    expect(
      buildRehydratedApprovalErrorResultEvent({ ...base, status: ApprovalStatus.REJECTED }).payload
        .errorCode,
    ).toBe(REHYDRATED_APPROVAL_DENIED_CODE)
    expect(
      buildRehydratedApprovalCompletedEvent({
        sessionId: 'sess-1',
        turnId: TURN_ID_A,
        approvalId: 'apr-ok',
        toolCallId: 'call-ok',
        createdAt: NOW_TIMESTAMP_MS,
      }).type,
    ).toBe(AgentEventType.TURN_COMPLETED)
  })

  it('builds recovered tool.result events with valid or malformed spill metadata and error codes', () => {
    const validSpill = {
      id: 'spill-1',
      relPath: 'data/spills/s1.txt',
      byteSize: 2048,
      sha256: 'abc',
    }
    const spilled = buildRecoveredToolResultEvent({
      sessionId: 'sess-1',
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      toolCallId: 'call-spill',
      toolName: 'ops.dump',
      createdAt: NOW_TIMESTAMP_MS,
      result: {
        ok: false,
        errorCode: ToolErrorCode.EXECUTION_FAILED,
        content: [{ type: ContentBlockType.TEXT, text: 'failed output' }],
        metadata: { spill: validSpill, spillPreview: 'preview slice' },
      },
    })
    expect(spilled.payload.spill).toEqual(validSpill)
    expect(spilled.payload.preview).toBe('preview slice')

    const badSpill = buildRecoveredToolResultEvent({
      sessionId: 'sess-1',
      turnId: TURN_ID_A,
      stepId: STEP_ID_1,
      toolCallId: 'call-bad-spill',
      toolName: 'ops.dump',
      createdAt: NOW_TIMESTAMP_MS,
      result: {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: 'ok' }],
        metadata: {
          spill: { id: 'bad', relPath: '', byteSize: -1, sha256: '' },
          spillPreview: 123,
        },
      },
    })
    expect(badSpill.payload.spill).toBeUndefined()
    expect(badSpill.payload.preview).toBeUndefined()
  })

  it('handles multi-approval grouping, empty RUNNING sessions, malformed events, and logger diagnostics', async () => {
    const { db, appender } = await createRecoveryHarness()
    const emptyRunning = await appender.createSession({
      conversationKey: 'cli:empty-running',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-empty',
      modelId: MODEL_ID,
    })
    await appender.updateSessionStatus(emptyRunning.id, AgentSessionStatus.RUNNING)
    const multiId = await seedMultiApprovalRunningSession(db, appender)

    const loggedInfos: unknown[] = []
    const logger = {
      info(obj: unknown): void {
        loggedInfos.push(obj)
      },
      warn(): void {},
      error(): void {},
    }
    const report = await recoverCrashedSessions({
      db,
      appender,
      logger,
      now: () => NOW_TIMESTAMP_MS,
    })
    expect(report.pendingApprovalIds).toEqual(['apr-multi-1', 'apr-multi-2'])
    expect((await appender.getSession(emptyRunning.id))?.status).toBe(AgentSessionStatus.IDLE)
    expect((await appender.getSession(multiId))?.status).toBe(AgentSessionStatus.WAITING_APPROVAL)
    expect(loggedInfos).toHaveLength(1)

    const secondPass = await recoverCrashedSessions({
      db,
      appender,
      logger,
      now: () => NOW_TIMESTAMP_MS + 1,
    })
    expect(secondPass.recoveredSessions).toEqual([])
    expect(loggedInfos).toHaveLength(1)
  })
})
