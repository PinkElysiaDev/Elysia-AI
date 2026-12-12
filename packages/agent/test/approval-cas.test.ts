import {
  AgentSessionStatus,
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import {
  createKernel,
  createSecretRedactor,
  ElysiaError,
  type KernelHandle,
  LogLevel,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentErrorCode,
  AgentEventName,
  AgentEventType,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  ContentBlockType,
  createFiveGateToolPipeline,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
} from '../src/index.ts'
import {
  type ApprovalBroker,
  ApprovalResolutionSource,
  createApprovalBroker,
  type EditedArgsValidator,
} from '../src/tools/approvals.ts'

const MODEL_ID = 'mock/elysia-v1'
const TURN_ID = '0196f8a2-7c12-7000-8000-000000003001'
const STEP_ID = '0196f8a2-7c14-7000-8000-000000004001'
const BASE_TIMESTAMP_MS = 1_765_173_600_000
const APPROVAL_WINDOW_MS = 60_000
const SHORT_EXPIRY_MS = 40
const CONCURRENT_APPROVERS = 5
const CONCURRENT_REJECTORS = 5
const TOTAL_CONCURRENT_RACERS = CONCURRENT_APPROVERS + CONCURRENT_REJECTORS
const CLEAN_EXIT_CODE = 0
const MAX_ALLOWED_LIMIT = 100
const FORBIDDEN_HIGH_LIMIT = 500
const SAFE_EDITED_LIMIT = 25
const LIST_LIMIT_ONE = 1
const EXPECTED_EDIT_VALIDATOR_CALLS = 2
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_BAD_REQUEST = 400
const INVALID_NEGATIVE_ROWS = -10

const PASSTHROUGH_TEST_VALIDATOR: EditedArgsValidator = ({ editedArgs }) => ({
  isValid: true,
  normalizedArgs: editedArgs,
  normalizedArgsJson: JSON.stringify(editedArgs),
})

function wireStandaloneExportValidator(kernel: KernelHandle, broker: ApprovalBroker): void {
  const registry = createToolRegistry()
  registry.register({
    name: 'db.export_rows',
    description: 'Export bounded table rows',
    inputSchema: z.object({
      table: z.string().min(1),
      limit: z.number().int().positive(),
    }),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: ['tool:db.export_rows'],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    resolveInput: (input) => ({ table: input.table.trim().toLowerCase(), limit: input.limit }),
    execute: async () => ({
      ok: true,
      content: [{ type: ContentBlockType.TEXT, text: 'exported' }],
    }),
  })
  kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
    const resolved = toolCtx.resolvedInput as { readonly table: string; readonly limit: number }
    if (resolved.table === 'secrets' || resolved.limit > MAX_ALLOWED_LIMIT) {
      return {
        action: ToolGuardAction.DENY,
        errorCode: ToolErrorCode.GUARD_DENIED,
        reason: 'Standalone G2 policy denied editedArgs',
      }
    }
    return next()
  })
  const pipeline = createFiveGateToolPipeline(kernel.root, registry, { approvalBroker: broker })
  broker.setDefaultEditedArgsValidator(({ approval, editedArgs, resolvedByUserId }) =>
    pipeline.revalidateEditedArgsStandalone(approval, editedArgs, resolvedByUserId),
  )
}

interface ApprovalHarness {
  readonly kernel: KernelHandle
  readonly connection: SqliteConnectionHandle
  readonly appender: EventAppender
  readonly broker: ApprovalBroker
  readonly sessionId: string
  readonly requestedEvents: ApprovalRequestEvent[]
  readonly resolvedEvents: ApprovalResolvedEvent[]
  setClock(nextNowMs: number): void
}

const activeKernels: KernelHandle[] = []
const activeConnections: SqliteConnectionHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
  while (activeConnections.length > 0) {
    const connection = activeConnections.pop()
    await connection?.close()
  }
})

async function openMigratedMemoryConnection(): Promise<SqliteConnectionHandle> {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()
  return connection
}

function collectApprovalEvents(kernel: KernelHandle): {
  readonly requestedEvents: ApprovalRequestEvent[]
  readonly resolvedEvents: ApprovalResolvedEvent[]
} {
  const requestedEvents: ApprovalRequestEvent[] = []
  const resolvedEvents: ApprovalResolvedEvent[] = []
  kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => requestedEvents.push(event))
  kernel.root.on(AgentEventName.APPROVAL_RESOLVED, (event) => resolvedEvents.push(event))
  return { requestedEvents, resolvedEvents }
}

async function createApprovalHarness(options?: {
  readonly approvalTimeoutMs?: number
  readonly isUsingRealClock?: boolean
  readonly secretValue?: string
}): Promise<ApprovalHarness> {
  const kernel = createKernel({
    rootDir: '/virtual/approval-cas-test',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)
  const connection = await openMigratedMemoryConnection()

  let clockNowMs = BASE_TIMESTAMP_MS
  const nowFn = options?.isUsingRealClock ? Date.now : () => clockNowMs
  const db = createSessionDbHandle(connection.kysely)
  const appender = new EventAppender({ db, ctx: kernel.root, now: nowFn })
  const session = await appender.createSession({
    conversationKey: 'test:approval-cas',
    platform: 'cli',
    botId: 'local',
    channelId: 'ch-appr',
    modelId: MODEL_ID,
  })
  const { requestedEvents, resolvedEvents } = collectApprovalEvents(kernel)
  const broker = createApprovalBroker({
    db,
    ctx: kernel.root,
    approvalTimeoutMs: options?.approvalTimeoutMs ?? APPROVAL_WINDOW_MS,
    redactor:
      options?.secretValue !== undefined ? createSecretRedactor([options.secretValue]) : undefined,
    now: nowFn,
  })
  return {
    kernel,
    connection,
    appender,
    broker,
    sessionId: session.id,
    requestedEvents,
    resolvedEvents,
    setClock: (nextNowMs: number) => {
      clockNowMs = nextNowMs
    },
  }
}

describe('ApprovalBroker atomic CAS & fail-closed lifecycle', () => {
  it('guarantees strictly single winner across 10-way concurrent cross-channel CAS races', async () => {
    const { appender, broker, sessionId, requestedEvents, resolvedEvents } =
      await createApprovalHarness()

    const ticket = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_cas_race',
      toolName: 'fs.delete',
      normalizedArgs: { path: '/workspace/temp.log' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-requester',
      justification: 'Cleanup stale log file',
    })

    expect(ticket.isExisting).toBe(false)
    expect(requestedEvents).toHaveLength(1)
    expect((await appender.getSession(sessionId))?.status).toBe(AgentSessionStatus.WAITING_APPROVAL)

    // Duplicate creation with identical (sessionId, turnId, toolCallId) is idempotent.
    const duplicate = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_cas_race',
      toolName: 'fs.delete',
      normalizedArgs: { path: '/workspace/temp.log' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-requester',
    })
    expect(duplicate.id).toBe(ticket.id)
    expect(duplicate.isExisting).toBe(true)
    expect(requestedEvents).toHaveLength(1)

    const waitPromise = broker.waitForResolution(ticket.id)

    const racers = [
      ...Array.from({ length: CONCURRENT_APPROVERS }, (_, index) =>
        broker.resolveApproval({
          approvalId: ticket.id,
          decision: ApprovalStatus.APPROVED,
          resolvedByUserId: `chat-admin-${String(index)}`,
          source: ApprovalResolutionSource.CHAT,
        }),
      ),
      ...Array.from({ length: CONCURRENT_REJECTORS }, (_, index) =>
        broker.resolveApproval({
          approvalId: ticket.id,
          decision: ApprovalStatus.REJECTED,
          resolvedByUserId: `webui-owner-${String(index)}`,
          reason: 'Rejected from WebUI',
          source: ApprovalResolutionSource.WEBUI,
        }),
      ),
    ]

    const outcomes = await Promise.all(racers)
    const winners = outcomes.filter((outcome) => outcome.status === 'resolved')
    const losers = outcomes.filter((outcome) => outcome.status === 'already_resolved_or_expired')

    expect(outcomes).toHaveLength(TOTAL_CONCURRENT_RACERS)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(TOTAL_CONCURRENT_RACERS - 1)
    expect(resolvedEvents).toHaveLength(1)

    const winningStatus = winners[0]?.finalStatus
    expect(
      winningStatus === ApprovalStatus.APPROVED || winningStatus === ApprovalStatus.REJECTED,
    ).toBe(true)
    for (const loser of losers) {
      expect(loser.finalStatus).toBe(winningStatus)
    }

    const waitOutcome = await waitPromise
    expect(waitOutcome.status).toBe(winningStatus)
    expect((await appender.getSession(sessionId))?.status).toBe(AgentSessionStatus.RUNNING)

    const events = await appender.loadAllEvents(sessionId)
    expect(events.map((event) => event.type)).toEqual([
      AgentEventType.TOOL_APPROVAL_REQUESTED,
      AgentEventType.TOOL_APPROVAL_RESOLVED,
    ])
  })

  it('re-validates editedArgs synchronously even when resolved inside approval-requested listener', async () => {
    const { kernel, broker, sessionId, resolvedEvents } = await createApprovalHarness()
    let validatorCalls = 0
    let rejectedEditError: unknown = null

    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      void (async () => {
        try {
          await broker.resolveApproval({
            approvalId: event.approvalId,
            decision: ApprovalStatus.APPROVED,
            resolvedByUserId: 'admin-1',
            editedArgs: { limit: FORBIDDEN_HIGH_LIMIT },
          })
        } catch (error) {
          rejectedEditError = error
        }

        await broker.resolveApproval({
          approvalId: event.approvalId,
          decision: ApprovalStatus.APPROVED,
          resolvedByUserId: 'admin-1',
          editedArgs: { limit: SAFE_EDITED_LIMIT },
          source: ApprovalResolutionSource.WEBUI,
        })
      })()
    })

    const resolution = await broker.requestAndWait({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_sync_edit',
      toolName: 'query.rows',
      normalizedArgs: { limit: FORBIDDEN_HIGH_LIMIT },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-1',
      validateEditedArgs: ({ editedArgs }) => {
        validatorCalls += 1
        const limitValue = Number(editedArgs.limit)
        if (!Number.isFinite(limitValue) || limitValue > MAX_ALLOWED_LIMIT) {
          return {
            isValid: false,
            errorCode: ToolErrorCode.GUARD_DENIED,
            reason: 'limit exceeds maximum policy bound',
          }
        }
        return {
          isValid: true,
          normalizedArgs: Object.freeze({ limit: limitValue }),
          normalizedArgsJson: JSON.stringify({ limit: limitValue }),
        }
      },
    })

    expect(validatorCalls).toBe(EXPECTED_EDIT_VALIDATOR_CALLS)
    expect(rejectedEditError).toMatchObject({ code: ToolErrorCode.GUARD_DENIED })
    expect(resolution.status).toBe(ApprovalStatus.APPROVED)
    expect(resolution.editedArgs).toEqual({ limit: SAFE_EDITED_LIMIT })
    expect(resolvedEvents).toHaveLength(1)

    const stored = await broker.getApproval(resolution.approvalId)
    expect(stored?.status).toBe(ApprovalStatus.APPROVED)
    expect(stored?.resolution?.normalizedEditedArgs).toEqual({ limit: SAFE_EDITED_LIMIT })
  })

  it('auto-expires overdue approvals fail-closed via both live timer and sweepExpired', async () => {
    const liveHarness = await createApprovalHarness({
      approvalTimeoutMs: SHORT_EXPIRY_MS,
      isUsingRealClock: true,
    })

    const waitOutcome = await liveHarness.broker.requestAndWait({
      sessionId: liveHarness.sessionId,
      turnId: TURN_ID,
      toolCallId: 'call_live_expire',
      toolName: 'shell.exec',
      normalizedArgs: { cmd: 'rm -rf /tmp/demo' },
      riskLevel: ToolRiskLevel.CRITICAL,
      requestedByUserId: null,
    })

    expect(waitOutcome.status).toBe(ApprovalStatus.EXPIRED)
    expect(waitOutcome.resolvedByUserId).toBeNull()
    expect(liveHarness.resolvedEvents).toHaveLength(1)
    expect(liveHarness.resolvedEvents[0]?.status).toBe(ApprovalStatus.EXPIRED)

    const lateAttempt = await liveHarness.broker.resolveApproval({
      approvalId: waitOutcome.approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-late',
    })
    expect(lateAttempt.status).toBe('already_resolved_or_expired')
    expect(lateAttempt.finalStatus).toBe(ApprovalStatus.EXPIRED)

    // Controllable clock sweepExpired test.
    const sweepHarness = await createApprovalHarness({ approvalTimeoutMs: APPROVAL_WINDOW_MS })
    const pendingTicket = await sweepHarness.broker.createApproval({
      sessionId: sweepHarness.sessionId,
      turnId: TURN_ID,
      toolCallId: 'call_sweep_expire',
      toolName: 'deploy.prod',
      normalizedArgs: { env: 'prod' },
      riskLevel: ToolRiskLevel.CRITICAL,
      requestedByUserId: 'user-dev',
    })
    expect(await sweepHarness.broker.sweepExpired()).toEqual([])

    sweepHarness.setClock(BASE_TIMESTAMP_MS + APPROVAL_WINDOW_MS)
    expect(await sweepHarness.broker.sweepExpired()).toEqual([pendingTicket.id])
    expect(await sweepHarness.broker.sweepExpired()).toEqual([])
    expect((await sweepHarness.broker.getApproval(pendingTicket.id))?.status).toBe(
      ApprovalStatus.EXPIRED,
    )
  })

  it('supports listPendingApprovals filtering, cancellation, secret redaction, and shutdown waiter detachment preserving DB rows', async () => {
    const secretToken = 'sk-super-secret-value-999'
    const { appender, broker, sessionId, requestedEvents } = await createApprovalHarness({
      secretValue: secretToken,
    })

    const secondSession = await appender.createSession({
      conversationKey: 'test:approval-session-2',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-appr-2',
      modelId: MODEL_ID,
    })

    const ticket1 = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      toolCallId: 'call_list_1',
      toolName: 'http.post',
      normalizedArgs: { url: 'https://example.com', apiKey: secretToken },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'u1',
    })
    const ticket2 = await broker.createApproval({
      sessionId: secondSession.id,
      turnId: TURN_ID,
      toolCallId: 'call_list_2',
      toolName: 'http.post',
      normalizedArgs: { url: 'https://example.org' },
      riskLevel: ToolRiskLevel.MEDIUM,
      requestedByUserId: 'u2',
    })

    // Secret redactor scrubs apiKey in persisted args and emitted event.
    expect(ticket1.normalizedArgsJson).not.toContain(secretToken)
    expect(requestedEvents[0]?.normalizedArgs.apiKey).toBe('[REDACTED]')

    // listPendingApprovals filters by sessionId and respects limit.
    expect((await broker.listPendingApprovals()).map((item) => item.id)).toEqual([
      ticket1.id,
      ticket2.id,
    ])
    expect((await broker.listPendingApprovals({ sessionId })).map((item) => item.id)).toEqual([
      ticket1.id,
    ])
    expect((await broker.listPendingApprovals({ limit: LIST_LIMIT_ONE })).length).toBe(
      LIST_LIMIT_ONE,
    )

    // Cancel ticket1 atomically.
    const cancelled = await broker.cancelApproval(ticket1.id, 'admin-1', 'no longer needed')
    expect(cancelled.status).toBe('resolved')
    expect(cancelled.finalStatus).toBe(ApprovalStatus.CANCELLED)

    // Reject editedArgs when decision !== approved.
    await expect(
      broker.resolveApproval({
        approvalId: ticket2.id,
        decision: ApprovalStatus.REJECTED,
        resolvedByUserId: 'admin-1',
        editedArgs: { url: 'https://bad.example' },
      }),
    ).rejects.toMatchObject({ code: ToolErrorCode.INVALID_INPUT })

    // detachAllWaiters rejects in-memory waiters without mutating unexpired DB pending rows.
    const pendingWait = broker.waitForResolution(ticket2.id)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(broker.activeWaiterCount).toBe(1)
    const detachedCount = broker.detachAllWaiters('service_shutdown')
    expect(detachedCount).toBe(1)
    expect(broker.activeWaiterCount).toBe(0)
    await expect(pendingWait).rejects.toMatchObject({ code: AgentErrorCode.TURN_CANCELLED })
    expect((await broker.getApproval(ticket2.id))?.status).toBe(ApprovalStatus.PENDING)

    // Aborting signal with shouldPreservePendingOnAbort keeps DB row pending; default cancels DB row.
    const preserveController = new AbortController()
    const preserveWait = broker.waitForResolution(ticket2.id, {
      signal: preserveController.signal,
      shouldPreservePendingOnAbort: true,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    preserveController.abort(new Error('preserve_abort'))
    await expect(preserveWait).rejects.toThrow('preserve_abort')
    expect((await broker.getApproval(ticket2.id))?.status).toBe(ApprovalStatus.PENDING)

    const cancelController = new AbortController()
    const cancelWait = broker.waitForResolution(ticket2.id, { signal: cancelController.signal })
    await new Promise<void>((resolve) => setImmediate(resolve))
    cancelController.abort(new Error('user_cancelled_turn'))
    await expect(cancelWait).rejects.toThrow('user_cancelled_turn')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect((await broker.getApproval(ticket2.id))?.status).toBe(ApprovalStatus.CANCELLED)

    // startExpirySweeper returns an idempotent Disposable cleanly.
    const stopSweeper = broker.startExpirySweeper(APPROVAL_WINDOW_MS)
    stopSweeper()
    stopSweeper()
  })

  it('redacts secrets in persisted resolution_json for editedArgs while preserving real values in memory and cleans up waiter if listener throws', async () => {
    const editedSecret = 'sk-edited-secret-token-777'
    const { kernel, connection, broker, sessionId } = await createApprovalHarness({
      secretValue: editedSecret,
    })

    const waitPromise = broker.requestAndWait({
      sessionId,
      turnId: TURN_ID,
      toolCallId: 'call_redact_edit',
      toolName: 'http.post',
      normalizedArgs: { url: 'https://api.example.com', apiKey: editedSecret },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'u1',
      validateEditedArgs: PASSTHROUGH_TEST_VALIDATOR,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    const pending = await broker.listPendingApprovals({ sessionId })
    const approvalId = pending[0]?.id as string
    const resolveOutcome = await broker.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-1',
      editedArgs: {
        url: 'https://api.example.com/v2',
        apiKey: editedSecret,
        note: `Bearer ${editedSecret}`,
      },
    })
    expect(resolveOutcome.status).toBe('resolved')

    // In-memory waiter receives unredacted validated editedArgs for actual execution.
    const settled = await waitPromise
    expect(settled.editedArgs?.apiKey).toBe(editedSecret)

    // Persisted DB resolution_json MUST NOT contain any plaintext secret.
    const rawRow = await connection.kysely
      .selectFrom('agent_approvals')
      .select(['normalized_args_json', 'resolution_json'])
      .where('id', '=', approvalId)
      .executeTakeFirst()
    expect(rawRow?.normalized_args_json).not.toContain(editedSecret)
    expect(rawRow?.resolution_json).not.toContain(editedSecret)
    expect(rawRow?.resolution_json).toContain('[REDACTED]')

    // 1) Broadcast listener errors on ctx.on(APPROVAL_REQUESTED) are isolated without blocking peers.
    let healthyListenerCalls = 0
    const disposeThrowingBroadcast = kernel.root.on(AgentEventName.APPROVAL_REQUESTED, () => {
      throw new Error('isolated_broadcast_listener_failure')
    })
    const disposeHealthyBroadcast = kernel.root.on(AgentEventName.APPROVAL_REQUESTED, () => {
      healthyListenerCalls += 1
    })
    await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      toolCallId: 'call_isolated_broadcast',
      toolName: 'http.post',
      normalizedArgs: { url: 'https://example.com/isolated' },
      riskLevel: ToolRiskLevel.MEDIUM,
      requestedByUserId: 'u1',
    })
    expect(healthyListenerCalls).toBe(1)
    disposeHealthyBroadcast()
    disposeThrowingBroadcast()

    // 2) If synchronous options.onApprovalRequested throws, waiter/timer/abortListener are cleaned up.
    const throwingBroker = createApprovalBroker({
      db: createSessionDbHandle(connection.kysely),
      ctx: kernel.root,
      approvalTimeoutMs: APPROVAL_WINDOW_MS,
      onApprovalRequested: () => {
        throw new Error('ui_card_render_failed')
      },
    })
    await expect(
      throwingBroker.requestAndWait({
        sessionId,
        turnId: TURN_ID,
        toolCallId: 'call_listener_throw',
        toolName: 'http.post',
        normalizedArgs: { url: 'https://example.com' },
        riskLevel: ToolRiskLevel.MEDIUM,
        requestedByUserId: 'u1',
      }),
    ).rejects.toThrow('ui_card_render_failed')
    expect(throwingBroker.activeWaiterCount).toBe(0)
  })

  it('auto-redacts sk-ant, Bearer, and URL credentials in persisted args, resolution, and events even when no redactor is supplied', async () => {
    const apiKeySecret = 'sk-ant-api03-keyfield-99887766'
    const inlineSkSecret = 'sk-ant-api03-inline-55443322'
    const bearerSecret = 'eyJ-bearer-prod-secret-112233'
    const dbPassword = 'p'
    const dbUrlWithCreds = `postgres://u:${dbPassword}@db.internal:5432/elysia`
    const justSecret = 'sk-ant-api03-just-77665544'
    const editSkSecret = 'sk-ant-api03-edited-33221100'
    const editBearerSecret = 'tok-edited-bearer-889900'
    const editDbPass = 'editPass999'
    const reasonBearerSecret = 'tok-reason-bearer-445566'

    // Explicitly omit secretValue so createApprovalBroker receives redactor: undefined.
    const { connection, broker, sessionId, requestedEvents, resolvedEvents } =
      await createApprovalHarness()
    broker.setDefaultEditedArgsValidator(PASSTHROUGH_TEST_VALIDATOR)

    const ticket = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_default_redact',
      toolName: 'shell.exec',
      normalizedArgs: {
        apiKey: apiKeySecret,
        command: `curl -H "x-key: ${inlineSkSecret}" -H "Authorization: Bearer ${bearerSecret}" https://api.example.com`,
        dsn: dbUrlWithCreds,
      },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'u-requester',
      justification: `Deploy using ${justSecret} and Bearer ${bearerSecret}`,
    })

    const resolveOutcome = await broker.resolveApproval({
      approvalId: ticket.id,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-1',
      reason: `Approved with Bearer ${reasonBearerSecret}`,
      editedArgs: {
        command: `run ${editSkSecret} Bearer ${editBearerSecret}`,
        dsn: `postgres://admin:${editDbPass}@db.internal:5432/app`,
      },
    })
    expect(resolveOutcome.status).toBe('resolved')

    const rawApproval = await connection.kysely
      .selectFrom('agent_approvals')
      .select(['normalized_args_json', 'resolution_json'])
      .where('id', '=', ticket.id)
      .executeTakeFirst()
    const rawEvents = await connection.kysely
      .selectFrom('agent_events')
      .select(['type', 'payload_json'])
      .where('session_id', '=', sessionId)
      .execute()

    const persistedText = [
      ticket.normalizedArgsJson,
      rawApproval?.normalized_args_json ?? '',
      rawApproval?.resolution_json ?? '',
      ...rawEvents.map((row) => row.payload_json),
      JSON.stringify(requestedEvents[0]),
      JSON.stringify(resolvedEvents[0]),
    ].join('\n')

    for (const leakedToken of [
      apiKeySecret,
      inlineSkSecret,
      bearerSecret,
      dbUrlWithCreds,
      justSecret,
      editSkSecret,
      editBearerSecret,
      editDbPass,
      reasonBearerSecret,
    ]) {
      expect(persistedText).not.toContain(leakedToken)
    }

    expect(rawApproval?.normalized_args_json).toContain('[REDACTED]')
    expect(rawApproval?.normalized_args_json).toContain('Bearer ***')
    expect(rawApproval?.normalized_args_json).toContain('postgres://u:***@db.internal:5432/elysia')
    expect(rawApproval?.resolution_json).toContain('Bearer ***')
    expect(rawApproval?.resolution_json).toContain('postgres://admin:***@db.internal:5432/app')
  })

  it('fails closed with 403 GUARD_DENIED when editedArgs is supplied without any validator', async () => {
    const { broker, sessionId } = await createApprovalHarness()
    const ticket = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_fail_closed_edit',
      toolName: 'db.export_rows',
      normalizedArgs: { table: 'orders', limit: FORBIDDEN_HIGH_LIMIT },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-requester',
    })

    let caughtError: unknown
    try {
      await broker.resolveApproval({
        approvalId: ticket.id,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs: { table: 'orders', limit: SAFE_EDITED_LIMIT },
      })
    } catch (error: unknown) {
      caughtError = error
    }
    expect(ElysiaError.is(caughtError)).toBe(true)
    if (ElysiaError.is(caughtError)) {
      expect(caughtError.code).toBe(ToolErrorCode.GUARD_DENIED)
      expect(caughtError.httpStatus).toBe(HTTP_STATUS_FORBIDDEN)
    }
    expect((await broker.getApproval(ticket.id))?.status).toBe(ApprovalStatus.PENDING)
  })

  it('enforces full standalone G1/G2 re-validation once default editedArgs validator is wired', async () => {
    const { kernel, broker, sessionId } = await createApprovalHarness()
    wireStandaloneExportValidator(kernel, broker)
    const ticket = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_wired_standalone_edit',
      toolName: 'db.export_rows',
      normalizedArgs: { table: 'orders', limit: FORBIDDEN_HIGH_LIMIT },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-requester',
    })
    const resolveWithArgs = (approvalId: string, editedArgs: Readonly<Record<string, unknown>>) =>
      broker.resolveApproval({
        approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs,
      })

    await expect(
      resolveWithArgs(ticket.id, { table: 'orders', limit: INVALID_NEGATIVE_ROWS }),
    ).rejects.toMatchObject({
      code: ToolErrorCode.INVALID_INPUT,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
    await expect(
      resolveWithArgs(ticket.id, { table: '  SECRETS  ', limit: SAFE_EDITED_LIMIT }),
    ).rejects.toMatchObject({
      code: ToolErrorCode.GUARD_DENIED,
      httpStatus: HTTP_STATUS_FORBIDDEN,
    })
    expect((await broker.getApproval(ticket.id))?.status).toBe(ApprovalStatus.PENDING)

    const approved = await resolveWithArgs(ticket.id, {
      table: '  Orders  ',
      limit: SAFE_EDITED_LIMIT,
    })
    expect(approved.status).toBe('resolved')
    expect((await broker.getApproval(ticket.id))?.resolution?.normalizedEditedArgs).toEqual({
      table: 'orders',
      limit: SAFE_EDITED_LIMIT,
    })

    const unknownTicket = await broker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_unknown_tool_edit',
      toolName: 'ghost.unregistered',
      normalizedArgs: {},
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'user-requester',
    })
    await expect(resolveWithArgs(unknownTicket.id, { force: true })).rejects.toMatchObject({
      code: ToolErrorCode.NOT_FOUND,
    })
  })

  it('enforces dual-control approval when allowSelfApproval is false while permitting distinct approvers', async () => {
    const { connection, kernel, sessionId } = await createApprovalHarness()
    const strictBroker = createApprovalBroker({
      db: createSessionDbHandle(connection.kysely),
      ctx: kernel.root,
      approvalTimeoutMs: APPROVAL_WINDOW_MS,
      allowSelfApproval: false,
    })
    const ticket = await strictBroker.createApproval({
      sessionId,
      turnId: TURN_ID,
      stepId: STEP_ID,
      toolCallId: 'call_dual_control',
      toolName: 'ops.deploy',
      normalizedArgs: { env: 'prod' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: 'admin-requester',
    })

    await expect(
      strictBroker.resolveApproval({
        approvalId: ticket.id,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-requester',
      }),
    ).rejects.toMatchObject({
      code: ToolErrorCode.GUARD_DENIED,
      httpStatus: HTTP_STATUS_FORBIDDEN,
    })

    const peerResult = await strictBroker.resolveApproval({
      approvalId: ticket.id,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-peer',
    })
    expect(peerResult.status).toBe('resolved')
  })
})
