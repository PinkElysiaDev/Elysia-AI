import {
  AgentSessionStatus,
  ApprovalRiskLevel,
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  EventSurface,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import { afterEach, describe, expect, it } from 'vitest'
import { ContentBlockType } from '../src/llm/types.ts'
import { deriveMessages } from '../src/session/projection.ts'
import { CRASH_RECOVERY_ABORT_REASON, recoverCrashedSessions } from '../src/session/recovery.ts'
import { createSessionDbHandle, EventAppender, type SessionDbHandle } from '../src/session/store.ts'
import { type AgentEventRecord, AgentEventType, SessionErrorCode } from '../src/session/types.ts'

const NOW_TIMESTAMP_MS = 1_765_173_600_000
const PAST_EXPIRY_OFFSET_MS = 10_000
const FUTURE_EXPIRY_OFFSET_MS = 60_000
const MODEL_ID = 'anthropic/claude-sonnet-4-5'
const TURN_ID_A = '0196f8a2-7c12-7000-8000-000000000101'
const TURN_ID_B = '0196f8a2-7c12-7000-8000-000000000102'
const STEP_ID_1 = '0196f8a2-7c14-7000-8000-000000000201'

interface TestDbHarness {
  readonly connection: SqliteConnectionHandle
  readonly db: SessionDbHandle
  readonly appender: EventAppender
  readonly emittedEvents: AgentEventRecord[]
}

const activeConnections: SqliteConnectionHandle[] = []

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
  while (activeConnections.length > 0) {
    const handle = activeConnections.pop()
    await handle?.close()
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
