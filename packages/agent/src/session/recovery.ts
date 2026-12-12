import { AgentSessionStatus, ApprovalStatus, EventSurface } from '@elysia-ai/database'
import { isPlainRecord } from '@elysia-ai/kernel'
import { ContentBlockType } from '../llm/types.ts'
import type { ToolExecutionResult } from '../tools/types.ts'
import { type EventAppender, generateUuidV7, type SessionDbHandle } from './store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AppendEventInput,
  type CrashRecoveryReport,
  type PrincipalRef,
  type RecoveredSessionItem,
  SessionErrorCode,
  type SpillLocator,
} from './types.ts'

/** Standardized `turn.aborted` reason recorded when crash recovery closes an interrupted turn. */
export const CRASH_RECOVERY_ABORT_REASON = 'crash_recovered' as const

/** Synthetic `tool.result` error code recorded when a rehydrated approval is rejected. */
export const REHYDRATED_APPROVAL_DENIED_CODE = 'TOOL_APPROVAL_DENIED' as const

/** Synthetic `tool.result` error code recorded when a rehydrated approval expires after restart. */
export const REHYDRATED_APPROVAL_EXPIRED_CODE = 'TOOL_APPROVAL_EXPIRED' as const

/** Synthetic `tool.result` error code recorded when a rehydrated approval is cancelled after restart. */
export const REHYDRATED_APPROVAL_CANCELLED_CODE = 'TOOL_APPROVAL_CANCELLED' as const

const APPROVAL_EXPIRED_RESOLUTION_JSON = JSON.stringify({
  reason: 'approval_expired_during_recovery',
})
const DEFAULT_RECOVERED_USER_NAME = 'recovered-user'
const DEFAULT_RECOVERED_ROLE = 'member'
const DEFAULT_REJECTED_REASON = 'rejected by approver'
const DEFAULT_CANCELLED_REASON = 'cancelled'
const APPROVAL_REJECTED_ABORT_REASON = 'approval_rejected'
const APPROVAL_EXPIRED_ABORT_REASON = 'approval_expired'
const APPROVAL_CANCELLED_ABORT_REASON = 'approval_cancelled'

/**
 * Minimal structured logger surface accepted by {@link recoverCrashedSessions}.
 */
export interface RecoveryLogger {
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
  error(obj: unknown, msg?: string): void
}

/**
 * Dependency options passed to {@link recoverCrashedSessions}.
 */
export interface RecoverCrashedSessionsOptions {
  /** Database handle targeting `agent_sessions`, `agent_events`, and `agent_approvals`. */
  readonly db: SessionDbHandle
  /** Event appender used to commit synthetic recovery events atomically. */
  readonly appender: EventAppender
  /** Optional structured logger for startup recovery diagnostics. */
  readonly logger?: RecoveryLogger
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/**
 * Reconstructed originating turn and tool call context extracted from persisted `agent_events`
 * when resuming a rehydrated pending approval after process restart.
 */
export interface RecoveredApprovalOriginContext {
  /** Originating step identifier from `tool.call`, or `null` when unavailable. */
  readonly stepId: string | null
  /** Originating unredacted tool call input, or fallback normalized arguments. */
  readonly rawInput: Readonly<Record<string, unknown>>
  /** Authenticated principal reconstructed from `turn.started` / `user.message` (non-admin fallback). */
  readonly principal: PrincipalRef
  /** Optional originating model identifier from `turn.started`. */
  readonly modelId?: string
  /** Optional opaque metadata reconstructed from `turn.started`. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** `true` when `events` already include a `tool.result` for this `toolCallId`. */
  readonly hasExistingToolResult: boolean
}

/**
 * Input required to construct synthetic rejection/expiration/cancellation events for a rehydrated approval.
 */
export interface RehydratedApprovalFailureEventInput {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string | null
  readonly approvalId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly status:
    | typeof ApprovalStatus.REJECTED
    | typeof ApprovalStatus.EXPIRED
    | typeof ApprovalStatus.CANCELLED
  readonly resolvedByUserId: string | null
  readonly reason?: string
  readonly createdAt: number
}

/**
 * Input required to persist a real tool execution result for a rehydrated approved tool call.
 */
export interface RecoveredToolResultEventInput {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly result: ToolExecutionResult
  readonly createdAt: number
}

interface PendingApprovalRow {
  readonly id: string
  readonly session_id: string
  readonly turn_id: string
  readonly tool_call_id: string
  readonly tool_name: string
  readonly expires_at: number
}

interface DanglingToolCall {
  readonly toolCallId: string
  readonly toolName: string
  readonly turnId: string
  readonly stepId: string | null
}

function parseStoredPrincipalRef(raw: unknown): PrincipalRef | null {
  if (!isPlainRecord(raw)) return null
  if (
    (raw.userId !== null && typeof raw.userId !== 'string') ||
    typeof raw.displayName !== 'string' ||
    typeof raw.role !== 'string' ||
    typeof raw.isAdmin !== 'boolean'
  ) {
    return null
  }
  return Object.freeze({
    userId: raw.userId,
    displayName: raw.displayName,
    role: raw.role,
    isAdmin: raw.isAdmin,
  })
}

function isSpillLocatorRecord(value: unknown): value is SpillLocator {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.relPath === 'string' &&
    value.relPath.length > 0 &&
    typeof value.byteSize === 'number' &&
    Number.isFinite(value.byteSize) &&
    value.byteSize >= 0 &&
    typeof value.sha256 === 'string' &&
    value.sha256.length > 0
  )
}

function resolveRehydratedFailureDescriptor(
  toolName: string,
  status: RehydratedApprovalFailureEventInput['status'],
  reason?: string,
): { readonly errorCode: string; readonly abortReason: string; readonly message: string } {
  if (status === ApprovalStatus.EXPIRED) {
    return {
      errorCode: REHYDRATED_APPROVAL_EXPIRED_CODE,
      abortReason: APPROVAL_EXPIRED_ABORT_REASON,
      message: `Approval for tool "${toolName}" expired without resolution and was denied fail-closed.`,
    }
  }
  if (status === ApprovalStatus.CANCELLED) {
    return {
      errorCode: REHYDRATED_APPROVAL_CANCELLED_CODE,
      abortReason: APPROVAL_CANCELLED_ABORT_REASON,
      message: `Approval for tool "${toolName}" was cancelled (${reason ?? DEFAULT_CANCELLED_REASON}).`,
    }
  }
  return {
    errorCode: REHYDRATED_APPROVAL_DENIED_CODE,
    abortReason: APPROVAL_REJECTED_ABORT_REASON,
    message: `Approval for tool "${toolName}" was rejected (${reason ?? DEFAULT_REJECTED_REASON}).`,
  }
}

interface MutableOriginState {
  stepId: string | null
  rawInput: Readonly<Record<string, unknown>>
  turnPrincipal: PrincipalRef | null
  fallbackPrincipal: PrincipalRef | null
  modelId: string | undefined
  metadata: Readonly<Record<string, unknown>> | undefined
  hasExistingToolResult: boolean
}

function applyEventToOriginState(
  event: AgentEventRecord,
  turnId: string,
  toolCallId: string,
  state: MutableOriginState,
): void {
  if (event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === toolCallId) {
    state.hasExistingToolResult = true
    return
  }
  if (event.type === AgentEventType.TOOL_CALL && event.payload.toolCallId === toolCallId) {
    state.stepId = event.stepId
    if (isPlainRecord(event.payload.input)) state.rawInput = event.payload.input
    return
  }
  if (event.turnId !== turnId) return
  if (event.type === AgentEventType.TURN_STARTED) {
    state.turnPrincipal = parseStoredPrincipalRef(event.payload.principal) ?? state.turnPrincipal
    if (typeof event.payload.modelId === 'string') state.modelId = event.payload.modelId
    if (isPlainRecord(event.payload.metadata)) state.metadata = event.payload.metadata
    return
  }
  if (event.type === AgentEventType.USER_MESSAGE && state.fallbackPrincipal === null) {
    state.fallbackPrincipal = parseStoredPrincipalRef(event.payload.principal)
  }
}

/**
 * Reconstruct the originating `tool.call` input and `turn.started` principal context from persisted
 * `agent_events` for a pending approval surviving process restart.
 *
 * Falls back fail-closed to a non-admin {@link PrincipalRef} if no persisted principal is found.
 *
 * @param events - Persisted active events for the target session.
 * @param params - Approval correlation identifiers and fallback arguments.
 * @returns Frozen {@link RecoveredApprovalOriginContext}.
 */
export function extractRecoveredApprovalOriginContext(
  events: readonly AgentEventRecord[],
  params: {
    readonly turnId: string
    readonly toolCallId: string
    readonly requestedByUserId: string | null
    readonly fallbackArgs: Readonly<Record<string, unknown>>
  },
): RecoveredApprovalOriginContext {
  const state: MutableOriginState = {
    stepId: null,
    rawInput: params.fallbackArgs,
    turnPrincipal: null,
    fallbackPrincipal: null,
    modelId: undefined,
    metadata: undefined,
    hasExistingToolResult: false,
  }
  for (const event of events) {
    applyEventToOriginState(event, params.turnId, params.toolCallId, state)
  }

  const principal: PrincipalRef =
    state.turnPrincipal ??
    state.fallbackPrincipal ??
    Object.freeze({
      userId: params.requestedByUserId,
      displayName: params.requestedByUserId ?? DEFAULT_RECOVERED_USER_NAME,
      role: DEFAULT_RECOVERED_ROLE,
      isAdmin: false,
    })

  return Object.freeze({
    stepId: state.stepId,
    rawInput: state.rawInput,
    principal,
    modelId: state.modelId,
    metadata: state.metadata,
    hasExistingToolResult: state.hasExistingToolResult,
  })
}

/**
 * Build a synthetic error `tool.result` event when a rehydrated approval is rejected, expired,
 * or cancelled after process restart.
 *
 * @param input - Approval and tool call metadata for the failed approval.
 * @returns Append-ready `tool.result` {@link AppendEventInput}.
 */
export function buildRehydratedApprovalErrorResultEvent(
  input: RehydratedApprovalFailureEventInput,
): AppendEventInput {
  const descriptor = resolveRehydratedFailureDescriptor(input.toolName, input.status, input.reason)
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepId: input.stepId,
    type: AgentEventType.TOOL_RESULT,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload: {
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      ok: false,
      isError: true,
      errorCode: descriptor.errorCode,
      content: [{ type: ContentBlockType.TEXT, text: descriptor.message }],
      metadata: {
        approvalId: input.approvalId,
        approvalStatus: input.status,
        resolvedByUserId: input.resolvedByUserId,
      },
    },
    createdAt: input.createdAt,
  }
}

/**
 * Build an ephemeral `turn.aborted` event closing an interrupted turn whose rehydrated approval
 * ended in rejection, expiration, or cancellation.
 *
 * @param input - Approval and turn correlation metadata.
 * @returns Append-ready `turn.aborted` {@link AppendEventInput}.
 */
export function buildRehydratedApprovalAbortedEvent(
  input: RehydratedApprovalFailureEventInput,
): AppendEventInput {
  const descriptor = resolveRehydratedFailureDescriptor(input.toolName, input.status, input.reason)
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepId: null,
    type: AgentEventType.TURN_ABORTED,
    surface: EventSurface.EPHEMERAL,
    ignorable: 1,
    payload: {
      reason: descriptor.abortReason,
      approvalId: input.approvalId,
      toolCallId: input.toolCallId,
      approvalStatus: input.status,
      errorCode: descriptor.errorCode,
    },
    createdAt: input.createdAt,
  }
}

/**
 * Build a model-visible `tool.result` event from a real {@link ToolExecutionResult} produced
 * after executing a rehydrated approved tool call.
 *
 * @param input - Session/turn/tool identifiers and settled tool execution result.
 * @returns Append-ready `tool.result` {@link AppendEventInput}.
 */
export function buildRecoveredToolResultEvent(
  input: RecoveredToolResultEventInput,
): AppendEventInput {
  const payload: Record<string, unknown> = {
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    content: input.result.content,
    isError: !input.result.ok,
    ok: input.result.ok,
  }
  if (input.result.errorCode !== undefined) {
    payload.errorCode = input.result.errorCode
  }
  if (input.result.metadata !== undefined) {
    payload.metadata = input.result.metadata
    if (isSpillLocatorRecord(input.result.metadata.spill)) {
      payload.spill = input.result.metadata.spill
    }
    if (typeof input.result.metadata.spillPreview === 'string') {
      payload.preview = input.result.metadata.spillPreview
    }
  }
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepId: input.stepId,
    type: AgentEventType.TOOL_RESULT,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload,
    createdAt: input.createdAt,
  }
}

/**
 * Build an ephemeral `turn.completed` event closing a recovered turn once its final approved
 * rehydrated tool call finishes executing and all pending approvals reach zero.
 *
 * @param input - Session, turn, approval correlation metadata, and commit timestamp.
 * @returns Append-ready `turn.completed` {@link AppendEventInput}.
 */
export function buildRehydratedApprovalCompletedEvent(input: {
  readonly sessionId: string
  readonly turnId: string
  readonly approvalId: string
  readonly toolCallId: string
  readonly createdAt: number
}): AppendEventInput {
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    stepId: null,
    type: AgentEventType.TURN_COMPLETED,
    surface: EventSurface.EPHEMERAL,
    ignorable: 1,
    payload: {
      recoveredApprovalId: input.approvalId,
      toolCallId: input.toolCallId,
    },
    createdAt: input.createdAt,
  }
}

/**
 * Build the instructive synthetic error message written when a process crash leaves a
 * `tool.call` without a matching `tool.result`.
 *
 * Explicitly instructs the model NOT to blindly retry side-effecting calls before verifying state.
 *
 * @param toolName - Name of the interrupted tool.
 * @param toolCallId - Original `toolCallId` emitted by the model.
 * @returns Instructive recovery text block content.
 */
export function buildToolOutcomeUnknownMessage(toolName: string, toolCallId: string): string {
  return (
    `[SYSTEM RECOVERY: ${SessionErrorCode.TOOL_OUTCOME_UNKNOWN}] ` +
    `Process crashed while executing tool "${toolName}" (callId=${toolCallId}). ` +
    'The external operation may have succeeded, partially executed, or never started. ' +
    'Do NOT blindly retry operations with external side effects; verify real state using ' +
    'read-only tools or inform the user before deciding the next action.'
  )
}

function buildApprovalExpiredMessage(toolName: string, toolCallId: string): string {
  return (
    `[SYSTEM RECOVERY: ${SessionErrorCode.APPROVAL_TIMEOUT}] ` +
    `Pending human approval for tool "${toolName}" (callId=${toolCallId}) expired before resolution. ` +
    'Execution was denied fail-closed.'
  )
}

function findDanglingToolCalls(events: readonly AgentEventRecord[]): readonly DanglingToolCall[] {
  const resolvedToolCallIds = new Set<string>()
  for (const event of events) {
    if (event.type !== AgentEventType.TOOL_RESULT) continue
    const toolCallId = event.payload.toolCallId
    if (typeof toolCallId === 'string' && toolCallId.length > 0) {
      resolvedToolCallIds.add(toolCallId)
    }
  }

  const dangling: DanglingToolCall[] = []
  for (const event of events) {
    if (event.type !== AgentEventType.TOOL_CALL) continue
    const toolCallId = event.payload.toolCallId
    const toolName = event.payload.toolName
    if (typeof toolCallId !== 'string' || typeof toolName !== 'string') continue
    if (resolvedToolCallIds.has(toolCallId)) continue
    dangling.push({
      toolCallId,
      toolName,
      turnId: event.turnId,
      stepId: event.stepId,
    })
  }
  return dangling
}

function groupBySessionId(
  rows: readonly PendingApprovalRow[],
): Map<string, readonly PendingApprovalRow[]> {
  const grouped = new Map<string, PendingApprovalRow[]>()
  for (const row of rows) {
    const existing = grouped.get(row.session_id)
    if (existing) {
      existing.push(row)
    } else {
      grouped.set(row.session_id, [row])
    }
  }
  return grouped
}

async function expireStaleApprovals(
  db: SessionDbHandle,
  nowMs: number,
): Promise<{
  readonly expiredRows: readonly PendingApprovalRow[]
  readonly activePendingRows: readonly PendingApprovalRow[]
}> {
  const pendingRows = await db.kysely
    .selectFrom('agent_approvals')
    .select(['id', 'session_id', 'turn_id', 'tool_call_id', 'tool_name', 'expires_at'])
    .where('status', '=', ApprovalStatus.PENDING)
    .orderBy('created_at', 'asc')
    .execute()

  const expiredCandidates: PendingApprovalRow[] = []
  const activePendingRows: PendingApprovalRow[] = []
  for (const row of pendingRows) {
    if (row.expires_at <= nowMs) {
      expiredCandidates.push(row)
    } else {
      activePendingRows.push(row)
    }
  }

  if (expiredCandidates.length === 0) {
    return { expiredRows: [], activePendingRows }
  }

  const expiredRows: PendingApprovalRow[] = []
  await db.transaction(async (trx) => {
    for (const candidate of expiredCandidates) {
      const updateResult = await trx
        .updateTable('agent_approvals')
        .set({
          status: ApprovalStatus.EXPIRED,
          resolved_at: nowMs,
          resolution_json: APPROVAL_EXPIRED_RESOLUTION_JSON,
        })
        .where('id', '=', candidate.id)
        .where('status', '=', ApprovalStatus.PENDING)
        .where('expires_at', '<=', nowMs)
        .executeTakeFirst()
      if (updateResult.numUpdatedRows > 0n) {
        expiredRows.push(candidate)
      }
    }
  })

  return { expiredRows, activePendingRows }
}

function buildSyntheticToolResultEvent(
  sessionId: string,
  call: DanglingToolCall,
  isExpiredApproval: boolean,
  nowMs: number,
): AppendEventInput {
  const errorCode = isExpiredApproval
    ? SessionErrorCode.APPROVAL_TIMEOUT
    : SessionErrorCode.TOOL_OUTCOME_UNKNOWN
  const text = isExpiredApproval
    ? buildApprovalExpiredMessage(call.toolName, call.toolCallId)
    : buildToolOutcomeUnknownMessage(call.toolName, call.toolCallId)

  return {
    sessionId,
    turnId: call.turnId,
    stepId: call.stepId,
    type: AgentEventType.TOOL_RESULT,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload: {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      isError: true,
      errorCode,
      content: [{ type: ContentBlockType.TEXT, text }],
    },
    createdAt: nowMs,
  }
}

interface SessionRecoveryPlan {
  readonly eventsToAppend: readonly AppendEventInput[]
  readonly recoveredToolCallIds: readonly string[]
  readonly expiredApprovalIds: readonly string[]
  readonly nextStatus: AgentSessionStatus
  readonly resolvedTurnId: string
  readonly isTurnAborted: boolean
}

function collectSyntheticToolResultEvents(params: {
  readonly sessionId: string
  readonly danglingCalls: readonly DanglingToolCall[]
  readonly pendingCallIds: ReadonlySet<string>
  readonly expiredCallIds: ReadonlySet<string>
  readonly nowMs: number
}): {
  readonly syntheticEvents: AppendEventInput[]
  readonly recoveredToolCallIds: string[]
} {
  const syntheticEvents: AppendEventInput[] = []
  const recoveredToolCallIds: string[] = []
  for (const call of params.danglingCalls) {
    if (params.pendingCallIds.has(call.toolCallId)) continue
    const isExpiredApproval = params.expiredCallIds.has(call.toolCallId)
    syntheticEvents.push(
      buildSyntheticToolResultEvent(params.sessionId, call, isExpiredApproval, params.nowMs),
    )
    if (!isExpiredApproval) {
      recoveredToolCallIds.push(call.toolCallId)
    }
  }
  return { syntheticEvents, recoveredToolCallIds }
}

function buildTurnAbortedEvent(params: {
  readonly sessionId: string
  readonly turnId: string
  readonly recoveredToolCallIds: readonly string[]
  readonly expiredApprovalIds: readonly string[]
  readonly nowMs: number
}): AppendEventInput {
  return {
    sessionId: params.sessionId,
    turnId: params.turnId,
    stepId: null,
    type: AgentEventType.TURN_ABORTED,
    surface: EventSurface.EPHEMERAL,
    ignorable: 1,
    payload: {
      reason: CRASH_RECOVERY_ABORT_REASON,
      recoveredToolCallIds: params.recoveredToolCallIds,
      expiredApprovalIds: params.expiredApprovalIds,
    },
    createdAt: params.nowMs,
  }
}

function resolveInterruptedTurnId(
  danglingCalls: readonly DanglingToolCall[],
  expiredApprovals: readonly PendingApprovalRow[],
  activeEvents: readonly AgentEventRecord[],
  nowMs: number,
): string {
  return (
    danglingCalls[danglingCalls.length - 1]?.turnId ??
    expiredApprovals[expiredApprovals.length - 1]?.turn_id ??
    activeEvents[activeEvents.length - 1]?.turnId ??
    generateUuidV7(nowMs)
  )
}

interface SessionRecoveryPlanInput {
  readonly sessionId: string
  readonly previousStatus: AgentSessionStatus
  readonly activeEvents: readonly AgentEventRecord[]
  readonly activePendingApprovals: readonly PendingApprovalRow[]
  readonly expiredApprovals: readonly PendingApprovalRow[]
  readonly nowMs: number
}

function buildRecoveryEventsForSession(params: SessionRecoveryPlanInput): SessionRecoveryPlan {
  const danglingCalls = findDanglingToolCalls(params.activeEvents)
  const { syntheticEvents, recoveredToolCallIds } = collectSyntheticToolResultEvents({
    sessionId: params.sessionId,
    danglingCalls,
    pendingCallIds: new Set(params.activePendingApprovals.map((row) => row.tool_call_id)),
    expiredCallIds: new Set(params.expiredApprovals.map((row) => row.tool_call_id)),
    nowMs: params.nowMs,
  })

  const hasActivePendingApprovals = params.activePendingApprovals.length > 0
  const nextStatus = hasActivePendingApprovals
    ? AgentSessionStatus.WAITING_APPROVAL
    : AgentSessionStatus.IDLE
  const isTurnAborted =
    !hasActivePendingApprovals &&
    (params.previousStatus === AgentSessionStatus.RUNNING ||
      params.previousStatus === AgentSessionStatus.WAITING_APPROVAL)
  const resolvedTurnId = resolveInterruptedTurnId(
    danglingCalls,
    params.expiredApprovals,
    params.activeEvents,
    params.nowMs,
  )
  const expiredApprovalIds = params.expiredApprovals.map((row) => row.id)

  if (isTurnAborted) {
    syntheticEvents.push(
      buildTurnAbortedEvent({
        sessionId: params.sessionId,
        turnId: resolvedTurnId,
        recoveredToolCallIds,
        expiredApprovalIds,
        nowMs: params.nowMs,
      }),
    )
  }

  return {
    eventsToAppend: syntheticEvents,
    recoveredToolCallIds,
    expiredApprovalIds,
    nextStatus,
    resolvedTurnId,
    isTurnAborted,
  }
}

async function recoverSingleSession(params: {
  readonly sessionId: string
  readonly previousStatus: AgentSessionStatus
  readonly appender: EventAppender
  readonly activePendingApprovals: readonly PendingApprovalRow[]
  readonly expiredApprovals: readonly PendingApprovalRow[]
  readonly nowMs: number
}): Promise<RecoveredSessionItem | null> {
  const activeEvents = await params.appender.loadEventsFromLatestReplace(params.sessionId)
  const plan = buildRecoveryEventsForSession({
    sessionId: params.sessionId,
    previousStatus: params.previousStatus,
    activeEvents,
    activePendingApprovals: params.activePendingApprovals,
    expiredApprovals: params.expiredApprovals,
    nowMs: params.nowMs,
  })

  if (plan.eventsToAppend.length === 0 && plan.nextStatus === params.previousStatus) {
    return null
  }

  await params.appender.appendBatchInSession(params.sessionId, plan.eventsToAppend, {
    nextSessionStatus: plan.nextStatus,
  })

  return Object.freeze({
    sessionId: params.sessionId,
    turnId: plan.resolvedTurnId,
    previousStatus: params.previousStatus,
    nextStatus: plan.nextStatus,
    recoveredToolCallIds: Object.freeze(plan.recoveredToolCallIds),
    expiredApprovalIds: Object.freeze(plan.expiredApprovalIds),
    isTurnAborted: plan.isTurnAborted,
  })
}

function logRecoveryReport(logger: RecoveryLogger | undefined, report: CrashRecoveryReport): void {
  if (
    !logger ||
    (report.recoveredSessions.length === 0 && report.expiredApprovalIds.length === 0)
  ) {
    return
  }
  logger.info(
    {
      scannedSessions: report.scannedSessions,
      recoveredSessionCount: report.recoveredSessions.length,
      recoveredToolCallCount: report.recoveredToolCallCount,
      expiredApprovalCount: report.expiredApprovalIds.length,
      pendingApprovalCount: report.pendingApprovalIds.length,
    },
    'completed conservative crash recovery scan',
  )
}

/**
 * Idempotently scan interrupted agent sessions and pending approval tickets on startup.
 *
 * - Marks expired `agent_approvals` rows (`expires_at <= now`) as `expired` fail-closed while
 *   preserving unexpired `pending` approvals untouched.
 * - For every `status = 'running'` (or orphaned `waiting_approval`) session, appends instructive
 *   `TOOL_OUTCOME_UNKNOWN` synthetic `tool.result` records for any dangling `tool.call`,
 *   appends `turn.aborted` (`reason = 'crash_recovered'`), and resets session status to `idle`.
 * - Running this scan consecutively is strictly idempotent and writes zero duplicate events.
 *
 * @param options - Database handle, event appender, optional logger, and clock.
 * @returns Frozen {@link CrashRecoveryReport} summarizing all recovered sessions and approvals.
 */
export async function recoverCrashedSessions(
  options: RecoverCrashedSessionsOptions,
): Promise<CrashRecoveryReport> {
  const nowMs = (options.now ?? Date.now)()
  const { expiredRows, activePendingRows } = await expireStaleApprovals(options.db, nowMs)
  const activeBySession = groupBySessionId(activePendingRows)
  const expiredBySession = groupBySessionId(expiredRows)

  const interruptedSessions = await options.db.kysely
    .selectFrom('agent_sessions')
    .select(['id', 'status'])
    .where('status', 'in', [AgentSessionStatus.RUNNING, AgentSessionStatus.WAITING_APPROVAL])
    .orderBy('updated_at', 'asc')
    .execute()

  const recoveredSessions: RecoveredSessionItem[] = []
  let recoveredToolCallCount = 0

  for (const sessionRow of interruptedSessions) {
    const recovered = await recoverSingleSession({
      sessionId: sessionRow.id,
      previousStatus: sessionRow.status,
      appender: options.appender,
      activePendingApprovals: activeBySession.get(sessionRow.id) ?? [],
      expiredApprovals: expiredBySession.get(sessionRow.id) ?? [],
      nowMs,
    })
    if (!recovered) continue
    recoveredSessions.push(recovered)
    recoveredToolCallCount += recovered.recoveredToolCallIds.length
  }

  const report: CrashRecoveryReport = Object.freeze({
    scannedSessions: interruptedSessions.length,
    recoveredSessions: Object.freeze(recoveredSessions),
    expiredApprovalIds: Object.freeze(expiredRows.map((row) => row.id)),
    expiredApprovals: Object.freeze(
      expiredRows.map((row) =>
        Object.freeze({
          id: row.id,
          sessionId: row.session_id,
          turnId: row.turn_id,
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
        }),
      ),
    ),
    pendingApprovalIds: Object.freeze(activePendingRows.map((row) => row.id)),
    recoveredToolCallCount,
  })
  logRecoveryReport(options.logger, report)
  return report
}
