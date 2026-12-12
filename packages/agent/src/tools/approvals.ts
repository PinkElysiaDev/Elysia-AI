import { AgentSessionStatus, ApprovalStatus, EventSurface } from '@elysia-ai/database'
import {
  type Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import {
  AgentErrorCode,
  AgentEventName,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
} from '../loop/types.ts'
import {
  type AgentKysely,
  deepFreeze,
  generateUuidV7,
  type SessionDbHandle,
} from '../session/store.ts'
import {
  AGENT_EVENT_APPENDED_EVENT,
  type AgentEventRecord,
  AgentEventType,
  SessionErrorCode,
} from '../session/types.ts'
import { canonicalizeAndFreezeValue } from './pipeline-shared.ts'
import {
  type PendingApprovalView,
  type ResolveApprovalInput,
  type ResolveApprovalOutcome,
  ToolErrorCode,
  type ToolRiskLevel,
} from './types.ts'

/** Default approval expiration window in milliseconds (5 minutes). */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000

/** Default background expiry sweep interval in milliseconds (5 seconds). */
export const DEFAULT_APPROVAL_SWEEP_INTERVAL_MS = 5_000

/** Default maximum number of pending approvals returned by {@link ApprovalBroker.listPendingApprovals}. */
export const DEFAULT_LIST_APPROVALS_LIMIT = 50

/** Hard upper limit on pending approvals returned in a single list query. */
export const MAX_LIST_APPROVALS_LIMIT = 200

const APPROVAL_LOGGER_SCOPE = 'agent:approvals'
const ABORT_EVENT_NAME = 'abort' as const
const TIMEOUT_REASON = 'approval_timeout'
const DETACHED_DEFAULT_REASON = 'service_shutdown'
const ABORT_CANCEL_ACTOR = 'system:abort'
const ABORT_DEFAULT_REASON = 'turn_aborted'

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_CLIENT_CLOSED = 499
const MIN_POSITIVE_INT = 1
const MAX_JUSTIFICATION_CACHE_ENTRIES = 1_024

// Linear single-pass patterns (zero nested quantifiers) supplementing kernel SecretRedactor.
const INLINE_KEY_VALUE_SECRET_PATTERN =
  /\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"<>]+)/gi
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g

/**
 * Valid origin channels recorded inside `agent_approvals.resolution_json`.
 */
export const ApprovalResolutionSource = {
  CHAT: 'chat',
  WEBUI: 'webui',
  API: 'api',
  TIMEOUT: 'timeout',
  SYSTEM: 'system',
} as const

/** Union of valid {@link ApprovalResolutionSource} strings. */
export type ApprovalResolutionSource =
  (typeof ApprovalResolutionSource)[keyof typeof ApprovalResolutionSource]

/**
 * Input passed to an {@link EditedArgsValidator} before committing an approval with edited args.
 */
export interface EditedArgsValidationRequest {
  /** Pending approval ticket being resolved. */
  readonly approval: PendingApprovalView
  /** Approver-supplied replacement arguments awaiting G1/G2 verification. */
  readonly editedArgs: Readonly<Record<string, unknown>>
  /** Internal user ID of the actor attempting approval. */
  readonly resolvedByUserId: string
}

/**
 * Verification outcome produced by an {@link EditedArgsValidator}.
 */
export interface EditedArgsValidationResult {
  /** Whether `editedArgs` passed G1 validation, `resolveInput`, and G2 guard re-check. */
  readonly isValid: boolean
  /** Canonical deep-frozen normalized arguments when valid. */
  readonly normalizedArgs?: Readonly<Record<string, unknown>>
  /** Deterministic key-sorted JSON of `normalizedArgs` when valid. */
  readonly normalizedArgsJson?: string
  /** Optional opaque pre-validated pipeline context avoiding duplicate G1/G2 re-runs. */
  readonly validatedContext?: unknown
  /** Stable error code when `isValid` is `false`. */
  readonly errorCode?: string
  /** Human-readable explanation when `isValid` is `false`. */
  readonly reason?: string
}

/**
 * Callback re-validating approver-supplied `editedArgs` through G1 Zod + `resolveInput` + G2 guard.
 */
export type EditedArgsValidator = (
  request: EditedArgsValidationRequest,
) => Promise<EditedArgsValidationResult> | EditedArgsValidationResult

/**
 * Configuration options for constructing an {@link ApprovalBroker}.
 */
export interface ApprovalBrokerOptions {
  /** Database handle targeting `agent_approvals`, `agent_events`, and `agent_sessions`. */
  readonly db: SessionDbHandle
  /** Optional Cordis context used to emit `agent/approval-*` events and log warnings. */
  readonly ctx?: Context
  /** Default expiration timeout for newly created pending approvals in milliseconds. */
  readonly approvalTimeoutMs?: number
  /** Default interval for periodic background expiration sweeps in milliseconds. */
  readonly approvalSweepIntervalMs?: number
  /** Optional secret redactor scrubbing sensitive fields before persisting approvals (defaults to `createSecretRedactor()`). */
  readonly redactor?: SecretRedactor
  /** Optional broker-wide validator invoked when approving with `editedArgs`. */
  readonly validateEditedArgs?: EditedArgsValidator
  /** Optional synchronous callback invoked after emitting `agent/approval-requested`. */
  readonly onApprovalRequested?: (event: ApprovalRequestEvent) => void
  /** Optional synchronous callback invoked after emitting `agent/approval-resolved`. */
  readonly onApprovalResolved?: (event: ApprovalResolvedEvent) => void
  /**
   * Whether the requester of an approval may approve their own ticket (defaults to `true` for
   * single-operator deployments; set `false` or return `false` to enforce dual-control approval).
   */
  readonly allowSelfApproval?: boolean | (() => boolean)
  /** Optional injectable wall-clock returning UTC milliseconds. */
  readonly now?: () => number
}

/**
 * Parameters required to persist a new pending approval ticket in `agent_approvals`.
 */
export interface CreateApprovalInput {
  /** Optional explicit approval ID (defaults to a newly generated UUIDv7). */
  readonly id?: string
  /** Owning Agent session ID. */
  readonly sessionId: string
  /** Active Turn ID. */
  readonly turnId: string
  /** Optional Step ID recorded on companion `agent_events` entries. */
  readonly stepId?: string | null
  /** Model-issued tool call identifier (unique per `(sessionId, turnId)`). */
  readonly toolCallId: string
  /** Registered tool name awaiting authorization. */
  readonly toolName: string
  /** Deep-frozen canonical tool input produced by G1 `resolveInput`. */
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  /** Pre-computed deterministic JSON string matching `normalizedArgs`. */
  readonly normalizedArgsJson?: string
  /** Static tool risk level displayed on approval cards. */
  readonly riskLevel: ToolRiskLevel
  /** Optional internal user ID of the Turn requester. */
  readonly requestedByUserId: string | null
  /** Optional escalation or policy justification displayed to approvers. */
  readonly justification?: string
  /** Optional per-request expiration override in milliseconds. */
  readonly timeoutMs?: number
}

/**
 * Persisted approval ticket metadata returned by {@link ApprovalBroker.createApproval}.
 */
export interface ApprovalTicket extends PendingApprovalView {
  /** Deterministic key-sorted JSON persisted in `agent_approvals.normalized_args_json`. */
  readonly normalizedArgsJson: string
  /** `true` when an existing row matched `(sessionId, turnId, toolCallId)` idempotently. */
  readonly isExisting: boolean
}

/**
 * Options passed to {@link ApprovalBroker.waitForResolution} and {@link ApprovalBroker.requestAndWait}.
 */
export interface WaitForApprovalOptions {
  /** Turn cancellation signal; aborting immediately unblocks the waiter. */
  readonly signal?: AbortSignal
  /** Optional per-call `editedArgs` G1/G2 re-validation hook overriding broker default. */
  readonly validateEditedArgs?: EditedArgsValidator
  /** When `true`, aborting `signal` leaves the pending DB ticket intact for restart recovery. */
  readonly shouldPreservePendingOnAbort?: boolean
}

/**
 * Combined input for {@link ApprovalBroker.requestAndWait}.
 */
export interface RequestApprovalAndWaitInput extends CreateApprovalInput, WaitForApprovalOptions {}

/**
 * Extended resolution input allowing callers to tag the resolution origin channel.
 */
export interface ResolveApprovalWithSourceInput extends ResolveApprovalInput {
  /** Optional origin channel tag recorded in `resolution_json`. */
  readonly source?: ApprovalResolutionSource
}

/**
 * CAS resolution outcome returned by {@link ApprovalBroker.resolveApproval}.
 */
export interface ApprovalBrokerResolveResult extends ResolveApprovalOutcome {
  /** Target approval identifier. */
  readonly approvalId: string
  /** Resolution timestamp in UTC milliseconds when this caller won the CAS race. */
  readonly resolvedAt?: number
}

/**
 * Terminal outcome delivered to the suspended caller waiting on an approval ticket.
 */
export interface ApprovalWaitResult {
  /** Approval ticket identifier. */
  readonly approvalId: string
  /** Terminal non-pending status (`approved`, `rejected`, `expired`, or `cancelled`). */
  readonly status: Exclude<ApprovalStatus, typeof ApprovalStatus.PENDING>
  /** Actor who resolved the ticket, or `null` for automatic expiration. */
  readonly resolvedByUserId: string | null
  /** Optional human-readable rejection, approval, or timeout reason. */
  readonly reason?: string
  /** Optional approver-supplied replacement arguments when `status === 'approved'`. */
  readonly editedArgs?: Readonly<Record<string, unknown>>
  /** Optional canonicalized JSON of validated `editedArgs`. */
  readonly normalizedEditedArgsJson?: string
  /** Optional pre-validated pipeline context produced by `validateEditedArgs`. */
  readonly validatedContext?: unknown
  /** Resolution timestamp in UTC milliseconds. */
  readonly resolvedAt: number
}

/**
 * Callback invoked when a rehydrated pending approval resolves, expires, or is cancelled.
 */
export type RehydratedApprovalHandler = (
  result: ApprovalWaitResult,
  ticket: PendingApprovalView,
) => Promise<void> | void

/**
 * Options accepted by {@link ApprovalBroker.rehydratePendingApproval}.
 */
export interface RehydratePendingApprovalOptions extends WaitForApprovalOptions {
  /** When `true`, re-emits `agent/approval-requested` so listeners can republish pending cards. */
  readonly shouldReemitRequest?: boolean
}

/**
 * Outcome returned by {@link ApprovalBroker.rehydratePendingApproval}.
 */
export interface RehydratePendingApprovalResult {
  /** `true` when an in-memory waiter and expiry timer were attached for a live pending ticket. */
  readonly isRehydrated: boolean
  /** Snapshot of the approval ticket when found in `agent_approvals`, or `null` when absent. */
  readonly ticket: PendingApprovalView | null
  /** Terminal status when the approval was already resolved or expired prior to rehydration. */
  readonly terminalStatus?: Exclude<ApprovalStatus, typeof ApprovalStatus.PENDING>
  /** Promise settling once the rehydrated handler finishes, or `null` if no handler was scheduled. */
  readonly settled: Promise<void> | null
}

/**
 * Query filter accepted by {@link ApprovalBroker.listPendingApprovals}.
 */
export interface ListPendingApprovalsFilter {
  /** Optional session ID filter. */
  readonly sessionId?: string
  /** Maximum number of records to return (clamped to `[1, 200]`). */
  readonly limit?: number
}

/**
 * Complete persisted approval row projection returned by {@link ApprovalBroker.getApproval}.
 */
export interface ApprovalRecordView extends PendingApprovalView {
  /** Current lifecycle status stored in `agent_approvals.status`. */
  readonly status: ApprovalStatus
  /** Actor who resolved the approval, or `null` while pending/expired. */
  readonly resolvedByUserId: string | null
  /** Decoded resolution metadata payload, or `null` while pending. */
  readonly resolution: Readonly<Record<string, unknown>> | null
  /** Resolution UTC timestamp in milliseconds, or `null` while pending. */
  readonly resolvedAt: number | null
}

interface ApprovalDbRow {
  readonly id: string
  readonly session_id: string
  readonly turn_id: string
  readonly tool_call_id: string
  readonly tool_name: string
  readonly normalized_args_json: string
  readonly risk_level: ToolRiskLevel
  readonly requested_by_user_id: string | null
  readonly status: ApprovalStatus
  readonly resolved_by_user_id: string | null
  readonly resolution_json: string | null
  readonly expires_at: number
  readonly created_at: number
  readonly resolved_at: number | null
}

interface WaiterScopeRef {
  readonly sessionId: string
  readonly turnId: string
}

interface PendingWaiterEntry {
  readonly approvalId: string
  readonly sessionId: string
  readonly turnId: string
  readonly promise: Promise<ApprovalWaitResult>
  readonly resolve: (result: ApprovalWaitResult) => void
  readonly reject: (error: unknown) => void
  readonly validateEditedArgs?: EditedArgsValidator
  readonly detachAbortListener: () => void
  readonly clearExpiryTimer: () => void
  isSettled: boolean
}

interface ValidatedEditedArgsBundle {
  readonly rawEditedArgs: Readonly<Record<string, unknown>>
  readonly validation: EditedArgsValidationResult
}

interface PersistedApprovalBundle {
  readonly ticket: ApprovalTicket
  readonly eventRecord: AgentEventRecord | null
  readonly requestEvent: ApprovalRequestEvent | null
}

interface AuditEventTrxParams {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string | null
  readonly type: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
  readonly nextSessionStatus?: AgentSessionStatus
}

function scrubInlineSecretString(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(INLINE_KEY_VALUE_SECRET_PATTERN, `$1${VALUE_REDACTED_MARKER}`)
    .replace(SK_TOKEN_PATTERN, VALUE_REDACTED_MARKER)
}

function scrubInlineSecretTree(value: unknown): unknown {
  if (typeof value === 'string') return scrubInlineSecretString(value)
  if (Array.isArray(value)) return value.map((item) => scrubInlineSecretTree(item))
  if (!isPlainRecord(value)) return value
  const output: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    output[key] = scrubInlineSecretTree(entryValue)
  }
  return output
}

function redactTextForStorage(text: string, redactor: SecretRedactor): string {
  return scrubInlineSecretString(redactor.redactString(text))
}

function redactOptionalTextForStorage(
  text: string | undefined,
  redactor: SecretRedactor,
): string | undefined {
  return text !== undefined ? redactTextForStorage(text, redactor) : undefined
}

function redactRecordForStorage(
  record: Readonly<Record<string, unknown>>,
  redactor: SecretRedactor,
): Readonly<Record<string, unknown>> {
  const kernelRedacted = redactor.redactValue(record)
  const fullyRedacted = scrubInlineSecretTree(kernelRedacted)
  return isPlainRecord(fullyRedacted) ? fullyRedacted : Object.freeze({})
}

function assertPositiveInteger(value: number, fieldName: string): number {
  if (!Number.isFinite(value) || value < MIN_POSITIVE_INT) {
    throw new ElysiaError({
      code: ToolErrorCode.INVALID_INPUT,
      domain: ErrorDomain.TOOL,
      message: `${fieldName} must be a positive finite integer`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { fieldName, value },
    })
  }
  return Math.trunc(value)
}

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new ElysiaError({
      code: ToolErrorCode.INVALID_INPUT,
      domain: ErrorDomain.TOOL,
      message: `${fieldName} must be a non-empty string`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { fieldName },
    })
  }
  return trimmed
}

function parseStoredJsonRecord(rawJson: string | null): Readonly<Record<string, unknown>> {
  if (rawJson === null) return Object.freeze({})
  const parsed: unknown = JSON.parse(rawJson)
  return isPlainRecord(parsed) ? deepFreeze(parsed) : Object.freeze({})
}

function mapRowToPendingView(row: ApprovalDbRow, justification?: string): PendingApprovalView {
  return Object.freeze({
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    normalizedArgs: parseStoredJsonRecord(row.normalized_args_json),
    riskLevel: row.risk_level,
    requestedByUserId: row.requested_by_user_id,
    justification,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  })
}

function mapRowToRecordView(row: ApprovalDbRow, justification?: string): ApprovalRecordView {
  return Object.freeze({
    ...mapRowToPendingView(row, justification),
    status: row.status,
    resolvedByUserId: row.resolved_by_user_id,
    resolution: row.resolution_json !== null ? parseStoredJsonRecord(row.resolution_json) : null,
    resolvedAt: row.resolved_at,
  })
}

function mapRowToWaitResult(row: ApprovalDbRow, fallbackNowMs: number): ApprovalWaitResult {
  const resolution =
    row.resolution_json !== null ? parseStoredJsonRecord(row.resolution_json) : null
  const reason = typeof resolution?.reason === 'string' ? resolution.reason : undefined
  const editedArgs = isPlainRecord(resolution?.editedArgs) ? resolution.editedArgs : undefined
  const normalizedEditedArgs = isPlainRecord(resolution?.normalizedEditedArgs)
    ? resolution.normalizedEditedArgs
    : undefined
  return Object.freeze({
    approvalId: row.id,
    status: row.status as Exclude<ApprovalStatus, typeof ApprovalStatus.PENDING>,
    resolvedByUserId: row.resolved_by_user_id,
    reason,
    editedArgs,
    normalizedEditedArgsJson: normalizedEditedArgs
      ? JSON.stringify(normalizedEditedArgs)
      : undefined,
    resolvedAt: row.resolved_at ?? fallbackNowMs,
  })
}

function buildResolutionJson(params: {
  readonly source: ApprovalResolutionSource
  readonly reason?: string
  readonly editedArgs?: Readonly<Record<string, unknown>>
  readonly normalizedEditedArgs?: Readonly<Record<string, unknown>>
}): string {
  const record: Record<string, unknown> = { source: params.source }
  if (params.reason !== undefined) record.reason = params.reason
  if (params.editedArgs !== undefined) record.editedArgs = params.editedArgs
  if (params.normalizedEditedArgs !== undefined) {
    record.normalizedEditedArgs = params.normalizedEditedArgs
  }
  return JSON.stringify(record)
}

function buildDetachedError(reason: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.TURN_CANCELLED,
    domain: ErrorDomain.AGENT,
    message: `Approval waiter detached before resolution (${reason})`,
    httpStatus: HTTP_STATUS_CLIENT_CLOSED,
    retryable: false,
    details: { reason },
  })
}

function extractAbortReason(signal: AbortSignal): string {
  const raw: unknown = signal.reason
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  if (raw instanceof Error && raw.message.trim().length > 0) return raw.message.trim()
  return ABORT_DEFAULT_REASON
}

async function advanceSessionHeadInTrx(
  trx: AgentKysely,
  params: {
    readonly sessionId: string
    readonly previousSeq: number
    readonly nextSeq: number
    readonly updatedAt: number
    readonly nextSessionStatus?: AgentSessionStatus
  },
): Promise<void> {
  const updateFields: { last_seq: number; updated_at: number; status?: AgentSessionStatus } = {
    last_seq: params.nextSeq,
    updated_at: params.updatedAt,
  }
  if (params.nextSessionStatus !== undefined) {
    updateFields.status = params.nextSessionStatus
  }
  const sessionUpdate = await trx
    .updateTable('agent_sessions')
    .set(updateFields)
    .where('id', '=', params.sessionId)
    .where('last_seq', '=', params.previousSeq)
    .executeTakeFirst()
  if (sessionUpdate.numUpdatedRows !== 1n) {
    throw new ElysiaError({
      code: SessionErrorCode.SESSION_CONFLICT,
      domain: ErrorDomain.AGENT,
      message: `Concurrent last_seq conflict while recording approval event for "${params.sessionId}"`,
      httpStatus: HTTP_STATUS_CONFLICT,
      retryable: true,
      details: { sessionId: params.sessionId },
    })
  }
}

async function requireSessionLastSeq(trx: AgentKysely, sessionId: string): Promise<number> {
  const sessionRow = await trx
    .selectFrom('agent_sessions')
    .select(['last_seq'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
  if (!sessionRow) {
    throw new ElysiaError({
      code: SessionErrorCode.SESSION_NOT_FOUND,
      domain: ErrorDomain.AGENT,
      message: `Agent session "${sessionId}" does not exist`,
      httpStatus: HTTP_STATUS_NOT_FOUND,
      retryable: false,
      details: { sessionId },
    })
  }
  return sessionRow.last_seq
}

async function appendApprovalAuditEventInTrx(
  trx: AgentKysely,
  params: AuditEventTrxParams,
): Promise<AgentEventRecord> {
  const previousSeq = await requireSessionLastSeq(trx, params.sessionId)
  const nextSeq = previousSeq + 1
  const frozenPayload = deepFreeze({ ...params.payload })
  await trx
    .insertInto('agent_events')
    .values({
      session_id: params.sessionId,
      seq: nextSeq,
      turn_id: params.turnId,
      step_id: params.stepId,
      type: params.type,
      surface: EventSurface.EPHEMERAL,
      ignorable: 1,
      payload_json: JSON.stringify(frozenPayload),
      created_at: params.createdAt,
    })
    .execute()

  await advanceSessionHeadInTrx(trx, {
    sessionId: params.sessionId,
    previousSeq,
    nextSeq,
    updatedAt: params.createdAt,
    nextSessionStatus: params.nextSessionStatus,
  })
  return Object.freeze({
    sessionId: params.sessionId,
    seq: nextSeq,
    turnId: params.turnId,
    stepId: params.stepId,
    type: params.type,
    surface: EventSurface.EPHEMERAL,
    ignorable: 1 as const,
    payload: frozenPayload,
    createdAt: params.createdAt,
  })
}

interface InsertApprovalParams {
  readonly approvalId: string
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string | null
  readonly toolCallId: string
  readonly toolName: string
  readonly frozenArgs: Readonly<Record<string, unknown>>
  readonly canonicalJson: string
  readonly riskLevel: ToolRiskLevel
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

interface ResolutionCasTxParams {
  readonly decision: 'approved' | 'rejected' | 'cancelled'
  readonly resolvedByUserId: string
  readonly reason?: string
  readonly resolutionJson: string
  readonly hasEditedArgs: boolean
  readonly source: ApprovalResolutionSource
  readonly resolvedAt: number
}

function parseOptionalJustificationEvent(
  payloadJson: string,
): { readonly approvalId: string; readonly justification: string } | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.approvalId !== 'string' || typeof record.justification !== 'string') {
      return null
    }
    if (record.approvalId.length === 0 || record.justification.length === 0) return null
    return { approvalId: record.approvalId, justification: record.justification }
  } catch {
    return null
  }
}

function buildApprovalRequestedPayload(params: InsertApprovalParams): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    approvalId: params.approvalId,
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    normalizedArgs: params.frozenArgs,
    riskLevel: params.riskLevel,
    requestedByUserId: params.requestedByUserId,
    expiresAt: params.expiresAt,
  }
  if (params.justification !== undefined) {
    payload.justification = params.justification
  }
  return payload
}

async function resolveNextSessionStatusAfterApprovalClose(
  trx: AgentKysely,
  sessionId: string,
  hasActiveWaiter: boolean,
): Promise<AgentSessionStatus | undefined> {
  // Never blindly mark a session RUNNING when no live in-memory waiter will resume execution.
  if (!hasActiveWaiter) {
    return undefined
  }
  const sessionRow = await trx
    .selectFrom('agent_sessions')
    .select(['status'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
  if (sessionRow?.status !== AgentSessionStatus.WAITING_APPROVAL) {
    return undefined
  }
  const remainingPending = await trx
    .selectFrom('agent_approvals')
    .select(['id'])
    .where('session_id', '=', sessionId)
    .where('status', '=', ApprovalStatus.PENDING)
    .limit(1)
    .executeTakeFirst()
  return remainingPending ? undefined : AgentSessionStatus.RUNNING
}

/**
 * Persistent cross-channel human approval broker backed by `agent_approvals`.
 *
 * Guarantees single-winner atomic SQL CAS (`WHERE id = ? AND status = 'pending' AND expires_at > ?`),
 * fail-closed expiration sweeps, G1/G2 re-validation of approver `editedArgs`, atomic companion
 * `agent_events` / `agent_sessions` updates, and post-commit `agent/approval-*` event delivery.
 */
export class ApprovalBroker {
  private readonly db: SessionDbHandle
  private readonly ctx: Context | undefined
  private readonly approvalTimeoutMs: number
  private readonly approvalSweepIntervalMs: number
  private readonly redactor: SecretRedactor
  private defaultEditedArgsValidator: EditedArgsValidator | undefined
  private readonly onApprovalRequested: ((event: ApprovalRequestEvent) => void) | undefined
  private readonly onApprovalResolved: ((event: ApprovalResolvedEvent) => void) | undefined
  private readonly allowSelfApproval: boolean | (() => boolean)
  private readonly now: () => number

  private readonly waiters = new Map<string, PendingWaiterEntry>()
  private readonly justificationsById = new Map<string, string>()
  private readonly activeRehydratedResults = new Map<string, ApprovalWaitResult>()
  private detachGeneration = 0
  private lastDetachReason = DETACHED_DEFAULT_REASON

  /**
   * Construct an {@link ApprovalBroker}.
   *
   * @param options - Database handle, optional Cordis context, timeout, redactor, and clock.
   */
  constructor(options: ApprovalBrokerOptions) {
    this.db = options.db
    this.ctx = options.ctx
    this.approvalTimeoutMs =
      options.approvalTimeoutMs !== undefined
        ? assertPositiveInteger(options.approvalTimeoutMs, 'approvalTimeoutMs')
        : DEFAULT_APPROVAL_TIMEOUT_MS
    this.approvalSweepIntervalMs =
      options.approvalSweepIntervalMs !== undefined
        ? assertPositiveInteger(options.approvalSweepIntervalMs, 'approvalSweepIntervalMs')
        : DEFAULT_APPROVAL_SWEEP_INTERVAL_MS
    this.redactor = options.redactor ?? createSecretRedactor()
    this.defaultEditedArgsValidator = options.validateEditedArgs
    this.onApprovalRequested = options.onApprovalRequested
    this.onApprovalResolved = options.onApprovalResolved
    this.allowSelfApproval = options.allowSelfApproval ?? true
    this.now = options.now ?? Date.now
  }

  /** Number of currently attached in-memory waiters suspended on pending approvals. */
  get activeWaiterCount(): number {
    return this.waiters.size
  }

  /**
   * Register or clear the broker-wide fallback {@link EditedArgsValidator} invoked whenever an
   * approval with `editedArgs` is resolved without an active per-waiter validator (for example
   * after process restart or detached resolution).
   *
   * @param validator - Standalone G1/G2 `editedArgs` validator, or `undefined` to clear.
   */
  setDefaultEditedArgsValidator(validator: EditedArgsValidator | undefined): void {
    this.defaultEditedArgsValidator = validator
  }

  /**
   * Check whether an in-memory waiter is currently attached for `approvalId`.
   *
   * @param approvalId - Persisted `agent_approvals.id`.
   * @returns `true` if a live waiter is registered for `approvalId`.
   */
  hasActiveWaiter(approvalId: string): boolean {
    return this.waiters.has(approvalId)
  }

  /**
   * Check whether any in-memory approval waiter is currently suspended for `turnId`.
   *
   * @param turnId - Owning Turn identifier.
   * @returns `true` if at least one live waiter belongs to `turnId`.
   */
  hasActiveWaiterForTurn(turnId: string): boolean {
    for (const entry of this.waiters.values()) {
      if (entry.turnId === turnId && !entry.isSettled) {
        return true
      }
    }
    return false
  }

  /**
   * Persist a pending approval ticket atomically alongside `tool.approval_requested` and
   * `agent_sessions.status = 'waiting_approval'`, then emit `agent/approval-requested`.
   *
   * Idempotent per `(sessionId, turnId, toolCallId)` via the table's `UNIQUE` constraint.
   *
   * @param input - Tool call identity, canonical frozen arguments, risk level, and timeout.
   * @returns Persisted {@link ApprovalTicket}.
   */
  async createApproval(input: CreateApprovalInput): Promise<ApprovalTicket> {
    const persisted = await this.persistApprovalTicket(input)
    this.recordPostCommitApprovalEvents(persisted)
    return persisted.ticket
  }

  /**
   * Atomically persist a pending approval ticket, attach its in-memory waiter synchronously
   * BEFORE broadcasting `agent/approval-requested` (preventing listener races), and await
   * resolution, fail-closed expiration, or cancellation.
   *
   * @param input - Approval ticket data, optional cancellation signal, and `editedArgs` validator.
   * @returns Terminal {@link ApprovalWaitResult}.
   */
  async requestAndWait(input: RequestApprovalAndWaitInput): Promise<ApprovalWaitResult> {
    input.signal?.throwIfAborted()
    const persisted = await this.persistApprovalTicket(input)
    const waitOptions: WaitForApprovalOptions = {
      signal: input.signal,
      validateEditedArgs: input.validateEditedArgs,
      shouldPreservePendingOnAbort: input.shouldPreservePendingOnAbort,
    }

    // Attach waiter synchronously for newly created tickets BEFORE firing agent/approval-requested
    // so synchronous listeners invoking resolveApproval immediately hit validateEditedArgs and wake us.
    const waitPromise = persisted.ticket.isExisting
      ? this.waitForResolution(persisted.ticket.id, waitOptions)
      : this.attachWaiter(
          persisted.ticket.id,
          persisted.ticket.expiresAt,
          { sessionId: persisted.ticket.sessionId, turnId: persisted.ticket.turnId },
          waitOptions,
        )

    try {
      this.recordPostCommitApprovalEvents(persisted)
    } catch (error: unknown) {
      this.cleanupWaiterSilently(persisted.ticket.id)
      waitPromise.catch(() => {})
      throw error
    }
    return waitPromise
  }

  /**
   * Suspend asynchronously until the specified approval ticket reaches a terminal status,
   * expires fail-closed, or `options.signal` aborts.
   *
   * @param approvalId - Persisted `agent_approvals.id`.
   * @param options - Optional cancellation signal and `editedArgs` re-validation hook.
   * @returns Terminal {@link ApprovalWaitResult}.
   */
  async waitForResolution(
    approvalId: string,
    options?: WaitForApprovalOptions,
  ): Promise<ApprovalWaitResult> {
    options?.signal?.throwIfAborted()
    const startGeneration = this.detachGeneration
    const row = await this.selectApprovalRow(approvalId)
    if (this.detachGeneration !== startGeneration) {
      throw buildDetachedError(this.lastDetachReason)
    }
    if (!row) {
      throw new ElysiaError({
        code: ToolErrorCode.INVALID_INPUT,
        domain: ErrorDomain.TOOL,
        message: `Approval ticket "${approvalId}" does not exist`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
        retryable: false,
        details: { approvalId },
      })
    }
    if (row.status !== ApprovalStatus.PENDING) {
      return this.activeRehydratedResults.get(row.id) ?? mapRowToWaitResult(row, this.now())
    }
    if (row.expires_at <= this.now()) {
      await this.expireApprovalById(approvalId)
      const expiredRow = await this.selectApprovalRow(approvalId)
      return mapRowToWaitResult(expiredRow ?? row, this.now())
    }

    return this.attachWaiter(
      row.id,
      row.expires_at,
      { sessionId: row.session_id, turnId: row.turn_id },
      options,
    )
  }

  /**
   * Re-attach an in-memory waiter and `expires_at` fail-closed timer for an unexpired `pending`
   * approval persisted prior to process restart, invoking `onResolved` upon terminal settlement.
   *
   * If the ticket expired between startup recovery and rehydration, expires it immediately via
   * CAS and still delivers the terminal expiration result to `onResolved`.
   *
   * @param approvalId - Persisted `agent_approvals.id` surviving restart.
   * @param onResolved - Recovery handler executed when the ticket resolves or expires.
   * @param options - Optional cancellation signal, `editedArgs` validator, and re-emit flag.
   * @returns Frozen {@link RehydratePendingApprovalResult} describing attachment and settlement.
   */
  async rehydratePendingApproval(
    approvalId: string,
    onResolved: RehydratedApprovalHandler,
    options?: RehydratePendingApprovalOptions,
  ): Promise<RehydratePendingApprovalResult> {
    const normalizedId = assertNonEmptyString(approvalId, 'approvalId')
    options?.signal?.throwIfAborted()
    const startGeneration = this.detachGeneration

    const row = await this.selectApprovalRow(normalizedId)
    if (!row || this.detachGeneration !== startGeneration) {
      return Object.freeze({ isRehydrated: false, ticket: null, settled: null })
    }
    const justifications = await this.resolvePersistedJustifications([row])
    const ticket = mapRowToPendingView(row, justifications.get(row.id))
    if (row.status !== ApprovalStatus.PENDING) {
      return Object.freeze({
        isRehydrated: false,
        ticket,
        terminalStatus: row.status,
        settled: null,
      })
    }
    if (row.expires_at <= this.now()) {
      return this.settleExpiredDuringRehydration(row, ticket, onResolved)
    }

    const waitPromise = this.attachWaiter(
      row.id,
      row.expires_at,
      { sessionId: row.session_id, turnId: row.turn_id },
      options,
    )
    const settled = this.bindRehydratedSettlement(
      row.id,
      ticket,
      waitPromise,
      onResolved,
      options?.signal,
    )
    if (options?.shouldReemitRequest) {
      this.reemitApprovalRequestSafely(row, ticket)
    }
    return Object.freeze({ isRehydrated: true, ticket, settled })
  }

  /**
   * Atomically resolve a pending approval ticket via single-winner SQL CAS
   * (`WHERE id = ? AND status = 'pending' AND expires_at > ?`).
   *
   * When `decision === 'approved'` and `editedArgs` is supplied, validates `editedArgs`
   * via the registered G1/G2 validator BEFORE committing the CAS update; validation or
   * guard denial rejects without mutating the pending ticket.
   *
   * @param input - Approval ID, terminal decision, actor ID, optional reason, and optional `editedArgs`.
   * @returns {@link ApprovalBrokerResolveResult} indicating whether this caller won the CAS race.
   */
  async resolveApproval(
    input: ResolveApprovalWithSourceInput,
  ): Promise<ApprovalBrokerResolveResult> {
    this.validateResolveInput(input)
    const existingRow = await this.selectApprovalRow(input.approvalId)
    if (!existingRow || existingRow.status !== ApprovalStatus.PENDING) {
      return Object.freeze({
        approvalId: input.approvalId,
        status: 'already_resolved_or_expired',
        finalStatus: existingRow?.status,
      })
    }
    if (existingRow.expires_at <= this.now()) {
      await this.expireApprovalById(input.approvalId)
      return Object.freeze({
        approvalId: input.approvalId,
        status: 'already_resolved_or_expired',
        finalStatus: ApprovalStatus.EXPIRED,
      })
    }
    if (
      input.decision === ApprovalStatus.APPROVED &&
      !this.isSelfApprovalAllowed() &&
      existingRow.requested_by_user_id !== null &&
      existingRow.requested_by_user_id === input.resolvedByUserId.trim()
    ) {
      throw new ElysiaError({
        code: ToolErrorCode.GUARD_DENIED,
        domain: ErrorDomain.PERM,
        message: 'Self-approval is disabled by agent.toolsSecurity.allowSelfApproval policy',
        httpStatus: HTTP_STATUS_FORBIDDEN,
        retryable: false,
        details: {
          approvalId: input.approvalId,
          requestedByUserId: existingRow.requested_by_user_id,
        },
      })
    }

    const editedBundle = await this.validateEditedArgsIfPresent(existingRow, input)
    return this.commitApprovalResolutionCas(existingRow, input, editedBundle)
  }

  /**
   * Cancel a pending approval ticket atomically and notify all subscribed channels.
   *
   * @param approvalId - Target approval identifier.
   * @param resolvedByUserId - Actor or system ID requesting cancellation.
   * @param reason - Optional cancellation rationale.
   * @returns CAS resolution outcome.
   */
  async cancelApproval(
    approvalId: string,
    resolvedByUserId: string,
    reason?: string,
  ): Promise<ApprovalBrokerResolveResult> {
    return this.resolveApproval({
      approvalId,
      decision: ApprovalStatus.CANCELLED,
      resolvedByUserId,
      reason,
      source: ApprovalResolutionSource.SYSTEM,
    })
  }

  /**
   * List currently pending, unexpired approvals ordered oldest-first.
   *
   * @param filter - Optional session filter and result limit.
   * @returns Frozen array of {@link PendingApprovalView} items.
   */
  async listPendingApprovals(
    filter?: ListPendingApprovalsFilter,
  ): Promise<readonly PendingApprovalView[]> {
    const requestedLimit =
      filter?.limit !== undefined
        ? assertPositiveInteger(filter.limit, 'limit')
        : DEFAULT_LIST_APPROVALS_LIMIT
    const safeLimit = Math.min(MAX_LIST_APPROVALS_LIMIT, requestedLimit)

    let query = this.db.kysely
      .selectFrom('agent_approvals')
      .selectAll()
      .where('status', '=', ApprovalStatus.PENDING)
      .where('expires_at', '>', this.now())
    if (filter?.sessionId !== undefined) {
      query = query.where('session_id', '=', filter.sessionId)
    }
    const rows = await query.orderBy('created_at', 'asc').limit(safeLimit).execute()
    const justifications = await this.resolvePersistedJustifications(rows)
    return Object.freeze(rows.map((row) => mapRowToPendingView(row, justifications.get(row.id))))
  }

  /**
   * Inspect a single persisted approval record regardless of status.
   *
   * @param approvalId - Target `agent_approvals.id`.
   * @returns Frozen {@link ApprovalRecordView}, or `null` when absent.
   */
  async getApproval(approvalId: string): Promise<ApprovalRecordView | null> {
    const row = await this.selectApprovalRow(approvalId)
    if (!row) return null
    const justifications = await this.resolvePersistedJustifications([row])
    return mapRowToRecordView(row, justifications.get(row.id))
  }

  private async resolvePersistedJustifications(
    rows: readonly ApprovalDbRow[],
  ): Promise<ReadonlyMap<string, string>> {
    const missingRows = rows.filter((row) => !this.justificationsById.has(row.id))
    if (missingRows.length === 0) return this.justificationsById

    const sessionIds = [...new Set(missingRows.map((row) => row.session_id))]
    const missingIds = new Set(missingRows.map((row) => row.id))
    const eventRows = await this.db.kysely
      .selectFrom('agent_events')
      .select(['payload_json'])
      .where('session_id', 'in', sessionIds)
      .where('type', '=', AgentEventType.TOOL_APPROVAL_REQUESTED)
      .execute()

    for (const eventRow of eventRows) {
      const parsed = parseOptionalJustificationEvent(eventRow.payload_json)
      if (parsed !== null && missingIds.has(parsed.approvalId)) {
        this.rememberJustification(parsed.approvalId, parsed.justification)
      }
    }
    return this.justificationsById
  }

  private isSelfApprovalAllowed(): boolean {
    return typeof this.allowSelfApproval === 'function'
      ? this.allowSelfApproval()
      : this.allowSelfApproval
  }

  private rememberJustification(approvalId: string, justification: string): void {
    this.justificationsById.delete(approvalId)
    if (this.justificationsById.size >= MAX_JUSTIFICATION_CACHE_ENTRIES) {
      const oldestKey = this.justificationsById.keys().next().value
      if (oldestKey !== undefined) {
        this.justificationsById.delete(oldestKey)
      }
    }
    this.justificationsById.set(approvalId, justification)
  }

  /**
   * Fail-closed sweep expiring every `pending` approval whose `expires_at <= now`.
   *
   * Uses atomic SQL CAS so concurrent human resolutions and expiry sweeps never double-fire.
   *
   * @returns Frozen list of approval IDs transitioned to `expired` during this sweep.
   */
  async sweepExpired(): Promise<readonly string[]> {
    const nowMs = this.now()
    const overdueRows = await this.db.kysely
      .selectFrom('agent_approvals')
      .selectAll()
      .where('status', '=', ApprovalStatus.PENDING)
      .where('expires_at', '<=', nowMs)
      .orderBy('expires_at', 'asc')
      .execute()

    const expiredIds: string[] = []
    for (const row of overdueRows) {
      const expiredId = await this.expireApprovalRowCas(row, nowMs)
      if (expiredId !== null) {
        expiredIds.push(expiredId)
      }
    }
    return Object.freeze(expiredIds)
  }

  /**
   * Start a background `setInterval` timer calling {@link sweepExpired} periodically.
   *
   * @param intervalMs - Optional override sweep interval in milliseconds.
   * @returns Idempotent {@link Disposable} stopping the timer.
   */
  startExpirySweeper(intervalMs: number = this.approvalSweepIntervalMs): Disposable {
    const safeIntervalMs = assertPositiveInteger(intervalMs, 'approvalSweepIntervalMs')
    let isStopped = false
    const timer = setInterval(() => {
      void this.sweepExpired().catch((error: unknown) => {
        this.ctx?.logger(APPROVAL_LOGGER_SCOPE).warn({ err: error }, 'approval expiry sweep failed')
      })
    }, safeIntervalMs)
    timer.unref?.()

    return () => {
      if (isStopped) return
      isStopped = true
      clearInterval(timer)
    }
  }

  /**
   * Detach all in-memory waiters during graceful shutdown WITHOUT modifying unexpired
   * `pending` rows in `agent_approvals`, preserving them for restart recovery.
   *
   * @param reason - Diagnostic shutdown reason attached to the rejection error.
   * @returns Count of detached waiters.
   */
  detachAllWaiters(reason: string = DETACHED_DEFAULT_REASON): number {
    this.detachGeneration += 1
    this.lastDetachReason = reason
    const activeEntries = [...this.waiters.values()]
    this.waiters.clear()
    const error = buildDetachedError(reason)
    for (const entry of activeEntries) {
      if (entry.isSettled) continue
      entry.isSettled = true
      entry.detachAbortListener()
      entry.clearExpiryTimer()
      entry.reject(error)
    }
    return activeEntries.length
  }

  private recordPostCommitApprovalEvents(persisted: PersistedApprovalBundle): void {
    if (persisted.ticket.justification !== undefined) {
      this.rememberJustification(persisted.ticket.id, persisted.ticket.justification)
    }
    if (persisted.eventRecord !== null) {
      this.emitEventAppended(persisted.eventRecord)
    }
    if (persisted.requestEvent !== null) {
      this.emitApprovalRequested(persisted.requestEvent)
    }
  }

  private async persistApprovalTicket(
    input: CreateApprovalInput,
  ): Promise<PersistedApprovalBundle> {
    const sessionId = assertNonEmptyString(input.sessionId, 'sessionId')
    const turnId = assertNonEmptyString(input.turnId, 'turnId')
    const toolCallId = assertNonEmptyString(input.toolCallId, 'toolCallId')
    const toolName = assertNonEmptyString(input.toolName, 'toolName')
    const timeoutMs =
      input.timeoutMs !== undefined
        ? assertPositiveInteger(input.timeoutMs, 'timeoutMs')
        : this.approvalTimeoutMs

    const sanitized = this.prepareStoredArgs(input.normalizedArgs)
    const sanitizedJustification = redactOptionalTextForStorage(input.justification, this.redactor)
    const createdAt = this.now()
    const expiresAt = createdAt + timeoutMs
    const approvalId = input.id ?? generateUuidV7(createdAt)

    return this.db.transaction(async (trx) => {
      const existing = await trx
        .selectFrom('agent_approvals')
        .selectAll()
        .where('session_id', '=', sessionId)
        .where('turn_id', '=', turnId)
        .where('tool_call_id', '=', toolCallId)
        .executeTakeFirst()
      if (existing) {
        return this.buildExistingApprovalBundle(existing, sanitizedJustification)
      }
      return this.insertApprovalTicketInTrx(trx, {
        approvalId,
        sessionId,
        turnId,
        stepId: input.stepId ?? null,
        toolCallId,
        toolName,
        frozenArgs: sanitized.frozen,
        canonicalJson: sanitized.canonicalJson,
        riskLevel: input.riskLevel,
        requestedByUserId: input.requestedByUserId,
        justification: sanitizedJustification,
        expiresAt,
        createdAt,
      })
    })
  }

  private buildExistingApprovalBundle(
    existing: ApprovalDbRow,
    justification?: string,
  ): PersistedApprovalBundle {
    const view = mapRowToPendingView(existing, justification)
    return {
      ticket: Object.freeze({
        ...view,
        normalizedArgsJson: existing.normalized_args_json,
        isExisting: true,
      }),
      eventRecord: null,
      requestEvent: null,
    }
  }

  private async insertApprovalTicketInTrx(
    trx: AgentKysely,
    params: InsertApprovalParams,
  ): Promise<PersistedApprovalBundle> {
    await trx
      .insertInto('agent_approvals')
      .values({
        id: params.approvalId,
        session_id: params.sessionId,
        turn_id: params.turnId,
        tool_call_id: params.toolCallId,
        tool_name: params.toolName,
        normalized_args_json: params.canonicalJson,
        risk_level: params.riskLevel,
        requested_by_user_id: params.requestedByUserId,
        status: ApprovalStatus.PENDING,
        resolved_by_user_id: null,
        resolution_json: null,
        expires_at: params.expiresAt,
        created_at: params.createdAt,
        resolved_at: null,
      })
      .execute()

    const eventRecord = await appendApprovalAuditEventInTrx(trx, {
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: params.stepId,
      type: AgentEventType.TOOL_APPROVAL_REQUESTED,
      payload: buildApprovalRequestedPayload(params),
      createdAt: params.createdAt,
      nextSessionStatus: AgentSessionStatus.WAITING_APPROVAL,
    })

    return this.buildCreatedApprovalBundle(params, eventRecord)
  }

  private buildCreatedApprovalBundle(
    params: InsertApprovalParams,
    eventRecord: AgentEventRecord,
  ): PersistedApprovalBundle {
    const requestEvent: ApprovalRequestEvent = Object.freeze({
      approvalId: params.approvalId,
      sessionId: params.sessionId,
      turnId: params.turnId,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      normalizedArgs: params.frozenArgs,
      riskLevel: params.riskLevel,
      requestedByUserId: params.requestedByUserId,
      justification: params.justification,
      expiresAt: params.expiresAt,
      createdAt: params.createdAt,
    })
    const ticket: ApprovalTicket = Object.freeze({
      id: params.approvalId,
      sessionId: params.sessionId,
      turnId: params.turnId,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      normalizedArgs: params.frozenArgs,
      normalizedArgsJson: params.canonicalJson,
      riskLevel: params.riskLevel,
      requestedByUserId: params.requestedByUserId,
      justification: params.justification,
      expiresAt: params.expiresAt,
      createdAt: params.createdAt,
      isExisting: false,
    })
    return { ticket, eventRecord, requestEvent }
  }

  private prepareStoredArgs(normalizedArgs: Readonly<Record<string, unknown>>): {
    readonly frozen: Readonly<Record<string, unknown>>
    readonly canonicalJson: string
  } {
    return canonicalizeAndFreezeValue(redactRecordForStorage(normalizedArgs, this.redactor))
  }

  private attachWaiter(
    approvalId: string,
    expiresAt: number,
    scope: WaiterScopeRef,
    options?: WaitForApprovalOptions,
  ): Promise<ApprovalWaitResult> {
    const existing = this.waiters.get(approvalId)
    if (existing) {
      return existing.promise
    }

    let resolvePromise!: (result: ApprovalWaitResult) => void
    let rejectPromise!: (error: unknown) => void
    const promise = new Promise<ApprovalWaitResult>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })

    const delayMs = Math.max(0, expiresAt - this.now())
    const expiryTimer = setTimeout(() => {
      void this.expireApprovalById(approvalId).catch((error: unknown) => {
        this.ctx
          ?.logger(APPROVAL_LOGGER_SCOPE)
          .warn({ err: error, approvalId }, 'single-ticket approval expiry failed')
      })
    }, delayMs)
    expiryTimer.unref?.()

    const detachAbortListener = this.bindWaiterAbortSignal(approvalId, options)
    this.waiters.set(approvalId, {
      approvalId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      validateEditedArgs: options?.validateEditedArgs,
      detachAbortListener,
      clearExpiryTimer: () => clearTimeout(expiryTimer),
      isSettled: false,
    })
    return promise
  }

  private async settleExpiredDuringRehydration(
    row: ApprovalDbRow,
    ticket: PendingApprovalView,
    onResolved: RehydratedApprovalHandler,
  ): Promise<RehydratePendingApprovalResult> {
    await this.expireApprovalById(row.id)
    const latestRow = await this.selectApprovalRow(row.id)
    const terminalRow = latestRow ?? row
    const terminalStatus =
      terminalRow.status === ApprovalStatus.PENDING ? ApprovalStatus.EXPIRED : terminalRow.status
    const waitResult = mapRowToWaitResult({ ...terminalRow, status: terminalStatus }, this.now())
    const settled = this.invokeRehydratedHandler(row.id, ticket, waitResult, onResolved)
    return Object.freeze({
      isRehydrated: false,
      ticket,
      terminalStatus,
      settled,
    })
  }

  private bindRehydratedSettlement(
    approvalId: string,
    ticket: PendingApprovalView,
    waitPromise: Promise<ApprovalWaitResult>,
    onResolved: RehydratedApprovalHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    return waitPromise.then(
      (result) => this.invokeRehydratedHandler(approvalId, ticket, result, onResolved),
      (error: unknown) => {
        const isExpectedDetach =
          signal?.aborted === true ||
          (ElysiaError.is(error) && error.code === AgentErrorCode.TURN_CANCELLED)
        if (!isExpectedDetach) {
          this.ctx
            ?.logger(APPROVAL_LOGGER_SCOPE)
            .warn({ err: error, approvalId }, 'rehydrated approval waiter rejected')
        }
      },
    )
  }

  private async invokeRehydratedHandler(
    approvalId: string,
    ticket: PendingApprovalView,
    result: ApprovalWaitResult,
    onResolved: RehydratedApprovalHandler,
  ): Promise<void> {
    this.activeRehydratedResults.set(approvalId, result)
    try {
      await onResolved(result, ticket)
    } catch (error: unknown) {
      this.ctx
        ?.logger(APPROVAL_LOGGER_SCOPE)
        .error({ err: error, approvalId }, 'rehydrated approval handler failed')
    } finally {
      this.activeRehydratedResults.delete(approvalId)
    }
  }

  private reemitApprovalRequestSafely(row: ApprovalDbRow, ticket: PendingApprovalView): void {
    try {
      this.emitApprovalRequested(
        Object.freeze({
          approvalId: row.id,
          sessionId: row.session_id,
          turnId: row.turn_id,
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
          normalizedArgs: ticket.normalizedArgs,
          riskLevel: row.risk_level,
          requestedByUserId: row.requested_by_user_id,
          justification: ticket.justification,
          expiresAt: row.expires_at,
          createdAt: row.created_at,
        }),
      )
    } catch (error: unknown) {
      this.ctx
        ?.logger(APPROVAL_LOGGER_SCOPE)
        .warn({ err: error, approvalId: row.id }, 'failed to re-emit approval-requested event')
    }
  }

  private bindWaiterAbortSignal(approvalId: string, options?: WaitForApprovalOptions): () => void {
    const activeSignal = options?.signal
    if (!activeSignal) return () => {}
    const onAbort = (): void => {
      this.handleWaiterAbort(approvalId, activeSignal, options?.shouldPreservePendingOnAbort)
    }
    activeSignal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    return () => {
      activeSignal.removeEventListener(ABORT_EVENT_NAME, onAbort)
    }
  }

  private handleWaiterAbort(
    approvalId: string,
    signal: AbortSignal,
    shouldPreservePendingOnAbort?: boolean,
  ): void {
    const entry = this.waiters.get(approvalId)
    if (!entry || entry.isSettled) return
    entry.isSettled = true
    entry.detachAbortListener()
    entry.clearExpiryTimer()
    this.waiters.delete(approvalId)
    entry.reject(signal.reason)

    if (!shouldPreservePendingOnAbort) {
      void this.cancelApproval(approvalId, ABORT_CANCEL_ACTOR, extractAbortReason(signal)).catch(
        (error: unknown) => {
          this.ctx
            ?.logger(APPROVAL_LOGGER_SCOPE)
            .warn({ err: error, approvalId }, 'failed to cancel approval ticket on abort')
        },
      )
    }
  }

  private validateResolveInput(input: ResolveApprovalWithSourceInput): void {
    assertNonEmptyString(input.approvalId, 'approvalId')
    assertNonEmptyString(input.resolvedByUserId, 'resolvedByUserId')
    const isValidDecision =
      input.decision === ApprovalStatus.APPROVED ||
      input.decision === ApprovalStatus.REJECTED ||
      input.decision === ApprovalStatus.CANCELLED
    if (!isValidDecision) {
      throw new ElysiaError({
        code: ToolErrorCode.INVALID_INPUT,
        domain: ErrorDomain.TOOL,
        message: `Unsupported approval decision "${String(input.decision)}"`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        retryable: false,
      })
    }
    if (input.editedArgs !== undefined && input.decision !== ApprovalStatus.APPROVED) {
      throw new ElysiaError({
        code: ToolErrorCode.INVALID_INPUT,
        domain: ErrorDomain.TOOL,
        message: 'editedArgs is only permitted when decision is "approved"',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        retryable: false,
      })
    }
  }

  private async validateEditedArgsIfPresent(
    row: ApprovalDbRow,
    input: ResolveApprovalWithSourceInput,
  ): Promise<ValidatedEditedArgsBundle | null> {
    if (input.editedArgs === undefined) return null
    const sanitizedEdit = canonicalizeAndFreezeValue(input.editedArgs)
    const validator =
      this.waiters.get(row.id)?.validateEditedArgs ?? this.defaultEditedArgsValidator
    if (!validator) {
      throw new ElysiaError({
        code: ToolErrorCode.GUARD_DENIED,
        domain: ErrorDomain.TOOL,
        message: `Approver editedArgs for tool "${row.tool_name}" rejected fail-closed: no G1/G2 editedArgs validator is registered`,
        httpStatus: HTTP_STATUS_FORBIDDEN,
        retryable: false,
        details: { approvalId: row.id, toolName: row.tool_name },
      })
    }

    const validation = await validator({
      approval: mapRowToPendingView(row, this.justificationsById.get(row.id)),
      editedArgs: sanitizedEdit.frozen,
      resolvedByUserId: input.resolvedByUserId,
    })
    if (!validation.isValid) {
      const errorCode = validation.errorCode ?? ToolErrorCode.INVALID_INPUT
      const httpStatus =
        errorCode === ToolErrorCode.GUARD_DENIED ? HTTP_STATUS_FORBIDDEN : HTTP_STATUS_BAD_REQUEST
      throw new ElysiaError({
        code: errorCode,
        domain: ErrorDomain.TOOL,
        message:
          validation.reason ??
          `Approver editedArgs for tool "${row.tool_name}" failed G1/G2 re-validation`,
        httpStatus,
        retryable: false,
        details: { approvalId: row.id, toolName: row.tool_name },
      })
    }
    return { rawEditedArgs: sanitizedEdit.frozen, validation }
  }

  private async commitApprovalResolutionCas(
    existingRow: ApprovalDbRow,
    input: ResolveApprovalWithSourceInput,
    editedBundle: ValidatedEditedArgsBundle | null,
  ): Promise<ApprovalBrokerResolveResult> {
    const resolvedAt = this.now()
    const source = input.source ?? ApprovalResolutionSource.API
    const sanitizedReason = redactOptionalTextForStorage(input.reason, this.redactor)
    const resolutionJson = this.buildRedactedResolutionJson(source, sanitizedReason, editedBundle)

    const txOutcome = await this.executeResolutionCasTransaction(existingRow, {
      decision: input.decision,
      resolvedByUserId: input.resolvedByUserId,
      reason: sanitizedReason,
      resolutionJson,
      hasEditedArgs: editedBundle !== null,
      source,
      resolvedAt,
    })

    if (!txOutcome.hasWonCas) {
      return Object.freeze({
        approvalId: input.approvalId,
        status: 'already_resolved_or_expired',
        finalStatus: txOutcome.finalStatus,
      })
    }

    this.notifyResolutionCommitted(existingRow, {
      decision: input.decision,
      resolvedByUserId: input.resolvedByUserId,
      reason: sanitizedReason,
      resolvedAt,
      eventRecord: txOutcome.eventRecord,
      editedBundle,
    })
    return Object.freeze({
      approvalId: input.approvalId,
      status: 'resolved',
      finalStatus: input.decision,
      resolvedAt,
    })
  }

  private executeResolutionCasTransaction(
    existingRow: ApprovalDbRow,
    params: ResolutionCasTxParams,
  ): Promise<
    | { readonly hasWonCas: false; readonly finalStatus?: ApprovalStatus }
    | { readonly hasWonCas: true; readonly eventRecord: AgentEventRecord }
  > {
    return this.db.transaction(async (trx) => {
      const casResult = await trx
        .updateTable('agent_approvals')
        .set({
          status: params.decision,
          resolved_by_user_id: params.resolvedByUserId,
          resolution_json: params.resolutionJson,
          resolved_at: params.resolvedAt,
        })
        .where('id', '=', existingRow.id)
        .where('status', '=', ApprovalStatus.PENDING)
        .where('expires_at', '>', params.resolvedAt)
        .executeTakeFirst()
      if (casResult.numUpdatedRows !== 1n) {
        const latest = await trx
          .selectFrom('agent_approvals')
          .select(['status'])
          .where('id', '=', existingRow.id)
          .executeTakeFirst()
        return { hasWonCas: false as const, finalStatus: latest?.status }
      }
      return this.recordWinningResolutionAuditInTrx(trx, existingRow, params)
    })
  }

  private async recordWinningResolutionAuditInTrx(
    trx: AgentKysely,
    existingRow: ApprovalDbRow,
    params: ResolutionCasTxParams,
  ): Promise<{ readonly hasWonCas: true; readonly eventRecord: AgentEventRecord }> {
    const nextSessionStatus = await resolveNextSessionStatusAfterApprovalClose(
      trx,
      existingRow.session_id,
      this.waiters.has(existingRow.id),
    )
    const eventRecord = await appendApprovalAuditEventInTrx(trx, {
      sessionId: existingRow.session_id,
      turnId: existingRow.turn_id,
      stepId: null,
      type: AgentEventType.TOOL_APPROVAL_RESOLVED,
      payload: {
        approvalId: existingRow.id,
        toolCallId: existingRow.tool_call_id,
        toolName: existingRow.tool_name,
        status: params.decision,
        resolvedByUserId: params.resolvedByUserId,
        reason: params.reason,
        hasEditedArgs: params.hasEditedArgs,
        source: params.source,
      },
      createdAt: params.resolvedAt,
      nextSessionStatus,
    })
    return { hasWonCas: true as const, eventRecord }
  }

  private notifyResolutionCommitted(
    existingRow: ApprovalDbRow,
    params: {
      readonly decision: 'approved' | 'rejected' | 'cancelled'
      readonly resolvedByUserId: string
      readonly reason?: string
      readonly resolvedAt: number
      readonly eventRecord: AgentEventRecord
      readonly editedBundle: ValidatedEditedArgsBundle | null
    },
  ): void {
    this.justificationsById.delete(existingRow.id)
    this.emitEventAppended(params.eventRecord)
    this.emitApprovalResolved({
      approvalId: existingRow.id,
      sessionId: existingRow.session_id,
      turnId: existingRow.turn_id,
      toolCallId: existingRow.tool_call_id,
      toolName: existingRow.tool_name,
      status: params.decision,
      resolvedByUserId: params.resolvedByUserId,
      reason: params.reason,
      resolvedAt: params.resolvedAt,
    })
    this.settleWaiter(
      existingRow.id,
      Object.freeze({
        approvalId: existingRow.id,
        status: params.decision,
        resolvedByUserId: params.resolvedByUserId,
        reason: params.reason,
        editedArgs: params.editedBundle?.rawEditedArgs,
        normalizedEditedArgsJson: params.editedBundle?.validation.normalizedArgsJson,
        validatedContext: params.editedBundle?.validation.validatedContext,
        resolvedAt: params.resolvedAt,
      }),
    )
  }

  private async expireApprovalById(approvalId: string): Promise<void> {
    const row = await this.selectApprovalRow(approvalId)
    const nowMs = this.now()
    if (!row || row.status !== ApprovalStatus.PENDING || row.expires_at > nowMs) {
      return
    }
    await this.expireApprovalRowCas(row, nowMs)
  }

  private async expireApprovalRowCas(row: ApprovalDbRow, nowMs: number): Promise<string | null> {
    const resolutionJson = buildResolutionJson({
      source: ApprovalResolutionSource.TIMEOUT,
      reason: TIMEOUT_REASON,
    })
    const eventRecord = await this.db.transaction(async (trx) => {
      const casResult = await trx
        .updateTable('agent_approvals')
        .set({
          status: ApprovalStatus.EXPIRED,
          resolved_at: nowMs,
          resolution_json: resolutionJson,
        })
        .where('id', '=', row.id)
        .where('status', '=', ApprovalStatus.PENDING)
        .where('expires_at', '<=', nowMs)
        .executeTakeFirst()
      if (casResult.numUpdatedRows !== 1n) return null

      const nextSessionStatus = await resolveNextSessionStatusAfterApprovalClose(
        trx,
        row.session_id,
        this.waiters.has(row.id),
      )
      return appendApprovalAuditEventInTrx(trx, {
        sessionId: row.session_id,
        turnId: row.turn_id,
        stepId: null,
        type: AgentEventType.TOOL_APPROVAL_RESOLVED,
        payload: {
          approvalId: row.id,
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
          status: ApprovalStatus.EXPIRED,
          resolvedByUserId: null,
          reason: TIMEOUT_REASON,
          source: ApprovalResolutionSource.TIMEOUT,
        },
        createdAt: nowMs,
        nextSessionStatus,
      })
    })

    if (eventRecord === null) return null
    this.notifyExpirationCommitted(row, nowMs, eventRecord)
    return row.id
  }

  private notifyExpirationCommitted(
    row: ApprovalDbRow,
    expiredAt: number,
    eventRecord: AgentEventRecord,
  ): void {
    this.justificationsById.delete(row.id)
    this.emitEventAppended(eventRecord)
    this.emitApprovalResolved({
      approvalId: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      toolCallId: row.tool_call_id,
      toolName: row.tool_name,
      status: ApprovalStatus.EXPIRED,
      resolvedByUserId: null,
      reason: TIMEOUT_REASON,
      resolvedAt: expiredAt,
    })
    this.settleWaiter(
      row.id,
      Object.freeze({
        approvalId: row.id,
        status: ApprovalStatus.EXPIRED,
        resolvedByUserId: null,
        reason: TIMEOUT_REASON,
        resolvedAt: expiredAt,
      }),
    )
  }

  private buildRedactedResolutionJson(
    source: ApprovalResolutionSource,
    reason: string | undefined,
    editedBundle: ValidatedEditedArgsBundle | null,
  ): string {
    return buildResolutionJson({
      source,
      reason,
      editedArgs: this.redactOptionalRecordForStorage(editedBundle?.rawEditedArgs),
      normalizedEditedArgs: this.redactOptionalRecordForStorage(
        editedBundle?.validation.normalizedArgs,
      ),
    })
  }

  private redactOptionalRecordForStorage(
    record: Readonly<Record<string, unknown>> | undefined,
  ): Readonly<Record<string, unknown>> | undefined {
    if (record === undefined) return undefined
    return canonicalizeAndFreezeValue(redactRecordForStorage(record, this.redactor)).frozen
  }

  private cleanupWaiterSilently(approvalId: string): void {
    const entry = this.waiters.get(approvalId)
    if (!entry || entry.isSettled) return
    entry.isSettled = true
    entry.detachAbortListener()
    entry.clearExpiryTimer()
    this.waiters.delete(approvalId)
  }

  private settleWaiter(approvalId: string, result: ApprovalWaitResult): void {
    const entry = this.waiters.get(approvalId)
    if (!entry || entry.isSettled) return
    entry.isSettled = true
    entry.detachAbortListener()
    entry.clearExpiryTimer()
    this.waiters.delete(approvalId)
    entry.resolve(result)
  }

  private async selectApprovalRow(approvalId: string): Promise<ApprovalDbRow | undefined> {
    return this.db.kysely
      .selectFrom('agent_approvals')
      .selectAll()
      .where('id', '=', approvalId)
      .executeTakeFirst()
  }

  private emitEventAppended(record: AgentEventRecord): void {
    this.ctx?.events.emit(AGENT_EVENT_APPENDED_EVENT, record)
  }

  private emitApprovalRequested(event: ApprovalRequestEvent): void {
    this.ctx?.events.emit(AgentEventName.APPROVAL_REQUESTED, event)
    this.onApprovalRequested?.(event)
  }

  private emitApprovalResolved(event: ApprovalResolvedEvent): void {
    const frozenEvent = Object.freeze(event)
    this.ctx?.events.emit(AgentEventName.APPROVAL_RESOLVED, frozenEvent)
    this.onApprovalResolved?.(frozenEvent)
  }
}

/**
 * Create a persistent {@link ApprovalBroker} instance.
 *
 * @param options - Database handle, Cordis context, timeout, redactor, and clock options.
 * @returns Newly initialized {@link ApprovalBroker}.
 */
export function createApprovalBroker(options: ApprovalBrokerOptions): ApprovalBroker {
  return new ApprovalBroker(options)
}
