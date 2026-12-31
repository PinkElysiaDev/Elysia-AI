import { AgentSessionStatus, EventSurface } from '@elysia-ai/database'
import { AsyncSerialMutex, ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import { type ContentBlock, LlmReasoningEffort } from '../llm/types.ts'
import { type EventAppender, generateUuidV7, type SessionDbHandle } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AppendEventInput,
  type PrincipalRef,
} from '../session/types.ts'
import { ToolApprovalMode, type ToolFilterContext, TurnExecutionMode } from '../tools/types.ts'
import {
  AgentErrorCode,
  type InboxDequeuedPayload,
  type InboxEnqueuedPayload,
  InboxMode,
  type PendingInboxItem,
  pickTurnExecutionTuning,
  type TurnExecutionTuning,
} from './types.ts'

const HTTP_STATUS_BAD_REQUEST = 400
const INBOX_LOGGER_SCOPE = 'agent:inbox'
const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set(Object.values(LlmReasoningEffort))
const VALID_APPROVAL_MODES: ReadonlySet<string> = new Set(Object.values(ToolApprovalMode))
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set(Object.values(TurnExecutionMode))
const INBOX_EVENT_TYPES: readonly AgentEventType[] = Object.freeze([
  AgentEventType.INBOX_ENQUEUED,
  AgentEventType.INBOX_DEQUEUED,
])

/**
 * Minimal logger interface accepted by {@link DurableInbox} for security audit warnings.
 */
export interface InboxLogger {
  warn(details: unknown, message?: string): void
}

/**
 * Configuration options for constructing a {@link DurableInbox}.
 */
export interface DurableInboxOptions {
  /** Append-only event store backing `inbox.enqueued` and `inbox.dequeued` persistence. */
  readonly appender: EventAppender
  /** Optional database handle enabling cross-session pending inbox discovery on startup. */
  readonly db?: SessionDbHandle
  /** Optional structured logger recording downgraded unauthorized `steer` attempts. */
  readonly logger?: InboxLogger
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/**
 * Input submitted to {@link DurableInbox.enqueue}.
 */
export interface EnqueueInboxInput extends TurnExecutionTuning {
  /** Target persisted Agent session identifier. */
  readonly sessionId: string
  /** Non-empty content blocks to persist in the Durable Inbox. */
  readonly content: readonly ContentBlock[]
  /** Immutable authenticated principal submitting this message. */
  readonly principal: PrincipalRef
  /** Requested delivery mode (`followup` by default; `steer` requires initiator or admin). */
  readonly requestedMode?: InboxMode
  /** Principal who initiated the currently active Turn, used to authorize `steer` requests. */
  readonly activeTurnPrincipal?: PrincipalRef | null
  /** Optional explicit Turn ID recorded on the `inbox.enqueued` event. */
  readonly turnId?: string
  /** Optional explicit inbox item ID (defaults to generated UUIDv7). */
  readonly inboxId?: string
  /** Optional model override carried forward when the item executes. */
  readonly modelId?: string
  /** Optional extra system prompt sections carried forward when the item executes. */
  readonly systemSections?: readonly string[]
  /** Optional opaque metadata carried forward when the item executes. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional cross-platform scope context used to filter tools via `ctx.filters`. */
  readonly filterContext?: ToolFilterContext
}

/**
 * Outcome returned by {@link DurableInbox.enqueue}.
 */
export interface EnqueueInboxResult {
  /** Persisted pending inbox item reflecting the effective authorized queue mode. */
  readonly item: PendingInboxItem
  /** Committed `inbox.enqueued` event record. */
  readonly record: AgentEventRecord
  /** `true` when an unauthorized `steer` request was downgraded to `followup`. */
  readonly isDowngraded: boolean
}

/**
 * Consumer attribution recorded in `inbox.dequeued` events.
 */
export interface InboxConsumerRef {
  /** Turn identifier consuming the item (defaults to `item.inboxId` when omitted). */
  readonly turnId?: string
  /** Optional Step identifier consuming a `steer` item. */
  readonly stepId?: string | null
}

/**
 * Reconstructed pending queues split by effective delivery mode in ascending `seq` order.
 */
export interface ReconstructedInboxQueues {
  readonly steer: readonly PendingInboxItem[]
  readonly followup: readonly PendingInboxItem[]
}

interface KeyedLockSlot {
  readonly mutex: AsyncSerialMutex
  pendingCount: number
}

/**
 * Per-key serial mutex manager automatically pruning idle lock slots once drained.
 */
export class KeyedSerialLock {
  private readonly slots = new Map<string, KeyedLockSlot>()

  /**
   * Execute `task` exclusively for `key`, serializing concurrent callers sharing the same key.
   *
   * @param key - Logical serialization key (for example `sessionId`).
   * @param task - Asynchronous critical section executed while holding the lock.
   * @returns Value resolved by `task`.
   */
  async runExclusive<TResult>(key: string, task: () => Promise<TResult>): Promise<TResult> {
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { mutex: new AsyncSerialMutex(), pendingCount: 0 }
      this.slots.set(key, slot)
    }
    slot.pendingCount += 1
    try {
      return await slot.mutex.runExclusive(task)
    } finally {
      slot.pendingCount -= 1
      if (slot.pendingCount === 0 && this.slots.get(key) === slot) {
        this.slots.delete(key)
      }
    }
  }
}

/**
 * Verify whether `candidate` is authorized to submit a `steer` directive into an active Turn.
 *
 * Only administrators (`isAdmin === true`) or the exact authenticated initiator (`userId` match)
 * of the active Turn may steer; ordinary members are strictly denied steering privileges.
 *
 * @param candidate - Authenticated principal attempting to steer.
 * @param activeTurnPrincipal - Principal who initiated the currently active Turn, or `null`.
 * @returns `true` if `candidate` is permitted to enqueue a `steer` message.
 */
export function canPrincipalSteerTurn(
  candidate: PrincipalRef,
  activeTurnPrincipal: PrincipalRef | null,
): boolean {
  if (candidate.isAdmin) {
    return true
  }
  if (activeTurnPrincipal === null || candidate.userId === null) {
    return false
  }
  return candidate.userId === activeTurnPrincipal.userId
}

/**
 * Resolve the effective {@link InboxMode} after applying `steer` authorization rules.
 *
 * Unauthorized `steer` requests automatically downgrade to `followup` rather than dropping input.
 *
 * @param requestedMode - Mode requested by the caller (defaults to `followup`).
 * @param candidate - Authenticated submitting principal.
 * @param activeTurnPrincipal - Initiator of the active Turn, or `null`.
 * @returns Authorized effective mode and downgrade indicator.
 */
export function resolveEffectiveInboxMode(
  requestedMode: InboxMode | undefined,
  candidate: PrincipalRef,
  activeTurnPrincipal: PrincipalRef | null,
): { readonly mode: InboxMode; readonly isDowngraded: boolean } {
  const normalizedRequest = requestedMode ?? InboxMode.FOLLOWUP
  if (normalizedRequest !== InboxMode.STEER) {
    return { mode: InboxMode.FOLLOWUP, isDowngraded: false }
  }
  if (canPrincipalSteerTurn(candidate, activeTurnPrincipal)) {
    return { mode: InboxMode.STEER, isDowngraded: false }
  }
  return { mode: InboxMode.FOLLOWUP, isDowngraded: true }
}

function isValidInboxMode(value: unknown): value is InboxMode {
  return value === InboxMode.FOLLOWUP || value === InboxMode.STEER
}

function parseAllowedEnumString<T extends string>(
  value: unknown,
  allowedValues: ReadonlySet<string>,
): T | undefined {
  return typeof value === 'string' && allowedValues.has(value) ? (value as T) : undefined
}

function parsePositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function extractStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function parseOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parsePendingInboxTuning(payload: Readonly<Record<string, unknown>>): TurnExecutionTuning {
  const profileId = parseOptionalTrimmedString(payload.profileId)
  const temperature =
    typeof payload.temperature === 'number' && Number.isFinite(payload.temperature)
      ? payload.temperature
      : undefined
  const maxOutputTokens = parsePositiveInteger(payload.maxOutputTokens)
  const reasoningEffort = parseAllowedEnumString<LlmReasoningEffort>(
    payload.reasoningEffort,
    VALID_REASONING_EFFORTS,
  )
  const maxSteps = parsePositiveInteger(payload.maxSteps)
  const allowedTools = extractStringArray(payload.allowedTools)
  const disabledTools = extractStringArray(payload.disabledTools)
  const approvalMode = parseAllowedEnumString<ToolApprovalMode>(
    payload.approvalMode,
    VALID_APPROVAL_MODES,
  )
  const executionMode = parseAllowedEnumString<TurnExecutionMode>(
    payload.executionMode,
    VALID_EXECUTION_MODES,
  )
  return pickTurnExecutionTuning({
    profileId,
    temperature,
    maxOutputTokens,
    reasoningEffort,
    maxSteps,
    allowedTools,
    disabledTools,
    approvalMode,
    executionMode,
  })
}

function parsePrincipalRef(rawValue: unknown): PrincipalRef | null {
  if (!isPlainRecord(rawValue)) return null
  if (
    (rawValue.userId !== null && typeof rawValue.userId !== 'string') ||
    typeof rawValue.displayName !== 'string' ||
    typeof rawValue.role !== 'string' ||
    typeof rawValue.isAdmin !== 'boolean'
  ) {
    return null
  }
  return Object.freeze({
    userId: rawValue.userId,
    displayName: rawValue.displayName,
    role: rawValue.role,
    isAdmin: rawValue.isAdmin,
  })
}

function parsePendingInboxItem(event: AgentEventRecord): PendingInboxItem | null {
  const payload = event.payload
  const inboxId = typeof payload.inboxId === 'string' ? payload.inboxId : ''
  const mode = payload.mode
  const principal = parsePrincipalRef(payload.principal)
  if (
    inboxId.length === 0 ||
    !isValidInboxMode(mode) ||
    !principal ||
    !Array.isArray(payload.content)
  ) {
    return null
  }
  const requestedMode = isValidInboxMode(payload.requestedMode) ? payload.requestedMode : mode
  const isDowngraded = payload.isDowngraded === true
  const modelId = typeof payload.modelId === 'string' ? payload.modelId : undefined
  const systemSections = extractStringArray(payload.systemSections)
  const metadata = isPlainRecord(payload.metadata) ? payload.metadata : undefined
  const filterContext = isPlainRecord(payload.filterContext)
    ? (payload.filterContext as ToolFilterContext)
    : undefined

  return Object.freeze({
    inboxId,
    seq: event.seq,
    requestedMode,
    mode,
    isDowngraded,
    content: payload.content as readonly ContentBlock[],
    principal,
    modelId,
    systemSections,
    metadata,
    ...(filterContext !== undefined ? { filterContext } : {}),
    ...parsePendingInboxTuning(payload),
    createdAt: event.createdAt,
  })
}

/**
 * Purely reconstruct pending `steer` and `followup` queues from append-only `agent_events`.
 *
 * Computes `enqueued \ dequeued` in ascending `seq` order so crash restarts recover every
 * unconsumed message deterministically with zero volatile queue state.
 *
 * @param events - Persisted session events (in any order; processed ascending by `seq`).
 * @returns Frozen pending `steer` and `followup` queues.
 */
export function reconstructPendingInbox(
  events: readonly AgentEventRecord[],
): ReconstructedInboxQueues {
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  const dequeuedIds = new Set<string>()
  for (const event of ordered) {
    if (event.type !== AgentEventType.INBOX_DEQUEUED) continue
    const inboxId = event.payload.inboxId
    if (typeof inboxId === 'string' && inboxId.length > 0) {
      dequeuedIds.add(inboxId)
    }
  }

  const steer: PendingInboxItem[] = []
  const followup: PendingInboxItem[] = []
  for (const event of ordered) {
    if (event.type !== AgentEventType.INBOX_ENQUEUED) continue
    const pendingItem = parsePendingInboxItem(event)
    if (!pendingItem || dequeuedIds.has(pendingItem.inboxId)) continue
    if (pendingItem.mode === InboxMode.STEER) {
      steer.push(pendingItem)
    } else {
      followup.push(pendingItem)
    }
  }

  return Object.freeze({
    steer: Object.freeze(steer),
    followup: Object.freeze(followup),
  })
}

function buildEnqueuedPayload(
  inboxId: string,
  requestedMode: InboxMode,
  mode: InboxMode,
  isDowngraded: boolean,
  input: EnqueueInboxInput,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    inboxId,
    requestedMode,
    mode,
    isDowngraded,
    content: input.content,
    principal: input.principal,
    ...pickTurnExecutionTuning(input),
  }
  if (input.modelId !== undefined) {
    payload.modelId = input.modelId
  }
  if (input.systemSections !== undefined && input.systemSections.length > 0) {
    payload.systemSections = [...input.systemSections]
  }
  if (input.metadata !== undefined) {
    payload.metadata = input.metadata
  }
  if (input.filterContext !== undefined) {
    payload.filterContext = input.filterContext
  }
  return payload satisfies Partial<InboxEnqueuedPayload> & Record<string, unknown>
}

function buildDequeuedEventInput(
  sessionId: string,
  pendingItem: PendingInboxItem,
  consumer: InboxConsumerRef,
  createdAt: number,
  reason?: string,
): AppendEventInput {
  const effectiveTurnId = consumer.turnId ?? pendingItem.inboxId
  const payload: InboxDequeuedPayload = {
    inboxId: pendingItem.inboxId,
    mode: pendingItem.mode,
    consumedByTurnId: effectiveTurnId,
    consumedByStepId: consumer.stepId ?? null,
    ...(reason !== undefined ? { reason } : {}),
  }
  return {
    sessionId,
    turnId: effectiveTurnId,
    stepId: consumer.stepId ?? null,
    type: AgentEventType.INBOX_DEQUEUED,
    surface: EventSurface.EPHEMERAL,
    payload: payload as unknown as Record<string, unknown>,
    createdAt,
  }
}

interface InboxEventDbRow {
  readonly session_id: string
  readonly seq: number
  readonly turn_id: string
  readonly step_id: string | null
  readonly type: string
  readonly surface: EventSurface
  readonly payload_json: string
  readonly created_at: number
}

function mapInboxEventRow(row: InboxEventDbRow): AgentEventRecord | null {
  try {
    const parsed: unknown = JSON.parse(row.payload_json)
    if (!isPlainRecord(parsed)) return null
    return Object.freeze({
      sessionId: row.session_id,
      seq: row.seq,
      turnId: row.turn_id,
      stepId: row.step_id,
      type: row.type,
      surface: row.surface,
      payload: parsed,
      createdAt: row.created_at,
    })
  } catch {
    return null
  }
}

function groupInboxEventsBySession(
  rows: readonly InboxEventDbRow[],
): Map<string, AgentEventRecord[]> {
  const grouped = new Map<string, AgentEventRecord[]>()
  for (const row of rows) {
    const record = mapInboxEventRow(row)
    if (!record) continue
    const sessionEvents = grouped.get(row.session_id)
    if (sessionEvents) {
      sessionEvents.push(record)
    } else {
      grouped.set(row.session_id, [record])
    }
  }
  return grouped
}

/**
 * Append-only Durable Inbox coordinating `followup` (next-turn) and `steer` (next-step) queues
 * purely through persisted `inbox.enqueued` / `inbox.dequeued` events in `agent_events`.
 */
export class DurableInbox {
  private readonly appender: EventAppender
  private readonly db: SessionDbHandle | undefined
  private readonly logger: InboxLogger | undefined
  private readonly now: () => number
  private readonly sessionLocks = new KeyedSerialLock()

  /**
   * Construct a {@link DurableInbox} backed by an {@link EventAppender}.
   *
   * @param options - Event appender, optional database handle, optional security logger, and clock.
   */
  constructor(options: DurableInboxOptions) {
    this.appender = options.appender
    this.db = options.db
    this.logger = options.logger
    this.now = options.now ?? Date.now
  }

  /**
   * Validate, authorize, and persist a new message into the session's Durable Inbox.
   *
   * Unauthorized `steer` attempts from non-initiator, non-admin principals are automatically
   * downgraded to `followup` with a security warning log.
   *
   * @param input - Session target, content blocks, principal, and optional mode/initiator context.
   * @returns Committed pending item, event record, and downgrade flag.
   */
  async enqueue(input: EnqueueInboxInput): Promise<EnqueueInboxResult> {
    if (input.content.length === 0) {
      throw new ElysiaError({
        code: AgentErrorCode.INBOX_INVALID,
        domain: ErrorDomain.AGENT,
        message: 'Inbox message content must contain at least one ContentBlock',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        retryable: false,
      })
    }

    const requestedMode = input.requestedMode ?? InboxMode.FOLLOWUP
    const { mode, isDowngraded } = resolveEffectiveInboxMode(
      requestedMode,
      input.principal,
      input.activeTurnPrincipal ?? null,
    )
    if (isDowngraded) {
      this.logDowngradedSteer(input, requestedMode, mode)
    }

    const createdAt = this.now()
    const inboxId = input.inboxId ?? generateUuidV7(createdAt)
    const record = await this.appender.append({
      sessionId: input.sessionId,
      turnId: input.turnId ?? inboxId,
      stepId: null,
      type: AgentEventType.INBOX_ENQUEUED,
      surface: EventSurface.EPHEMERAL,
      payload: buildEnqueuedPayload(inboxId, requestedMode, mode, isDowngraded, input),
      createdAt,
    })

    const pendingItem = parsePendingInboxItem(record) as PendingInboxItem
    return Object.freeze({ item: pendingItem, record, isDowngraded })
  }

  private logDowngradedSteer(
    input: EnqueueInboxInput,
    requestedMode: InboxMode,
    effectiveMode: InboxMode,
  ): void {
    this.logger?.warn(
      {
        scope: INBOX_LOGGER_SCOPE,
        sessionId: input.sessionId,
        actorUserId: input.principal.userId,
        actorRole: input.principal.role,
        requestedMode,
        effectiveMode,
      },
      'downgraded unauthorized steer request to followup',
    )
  }

  /**
   * Reconstruct all currently unconsumed `steer` and `followup` items for a session.
   *
   * @param sessionId - Target session identifier.
   * @returns Frozen pending queues ordered by ascending `seq`.
   */
  async listPending(sessionId: string): Promise<ReconstructedInboxQueues> {
    const events = await this.appender.loadEventsByTypes(sessionId, INBOX_EVENT_TYPES)
    return reconstructPendingInbox(events)
  }

  /**
   * List all `idle` session IDs that currently hold at least one unconsumed `inbox.enqueued`
   * event (ordered oldest-updated session first) for automatic startup drain.
   *
   * @returns Frozen list of idle session IDs with pending persisted inbox items.
   */
  async listSessionIdsWithPendingItems(): Promise<readonly string[]> {
    if (!this.db) return Object.freeze([])

    const rows = await this.db.kysely
      .selectFrom('agent_events')
      .innerJoin('agent_sessions', 'agent_sessions.id', 'agent_events.session_id')
      .select([
        'agent_events.session_id',
        'agent_events.seq',
        'agent_events.turn_id',
        'agent_events.step_id',
        'agent_events.type',
        'agent_events.surface',
        'agent_events.payload_json',
        'agent_events.created_at',
      ])
      .where('agent_sessions.status', '=', AgentSessionStatus.IDLE)
      .where('agent_events.type', 'in', [...INBOX_EVENT_TYPES])
      .orderBy('agent_sessions.updated_at', 'asc')
      .orderBy('agent_sessions.id', 'asc')
      .orderBy('agent_events.seq', 'asc')
      .execute()

    const grouped = groupInboxEventsBySession(rows)
    const pendingSessionIds: string[] = []
    for (const [sessionId, sessionEvents] of grouped.entries()) {
      const queues = reconstructPendingInbox(sessionEvents)
      if (queues.steer.length > 0 || queues.followup.length > 0) {
        pendingSessionIds.push(sessionId)
      }
    }
    return Object.freeze(pendingSessionIds)
  }

  /**
   * Atomically dequeue the oldest pending item matching `mode` by appending `inbox.dequeued`.
   *
   * @param sessionId - Target session identifier.
   * @param mode - Queue mode (`followup` or `steer`) to pop from.
   * @param consumer - Turn and optional Step identifier consuming the item.
   * @returns Dequeued {@link PendingInboxItem}, or `null` if the target queue is empty.
   */
  async dequeueNext(
    sessionId: string,
    mode: InboxMode,
    consumer: InboxConsumerRef,
  ): Promise<PendingInboxItem | null> {
    return this.dequeueFirstMatching(sessionId, consumer, (queues) =>
      mode === InboxMode.STEER ? queues.steer[0] : queues.followup[0],
    )
  }

  /**
   * Atomically dequeue the oldest pending item across both `steer` and `followup` queues,
   * prioritizing any orphaned `steer` items first so crash recovery or aborted turns never
   * leave persisted steering directives stranded.
   *
   * @param sessionId - Target session identifier.
   * @param consumer - Turn and optional Step identifier consuming the item.
   * @returns Dequeued {@link PendingInboxItem}, or `null` when both queues are empty.
   */
  async dequeueNextAny(
    sessionId: string,
    consumer: InboxConsumerRef,
  ): Promise<PendingInboxItem | null> {
    return this.dequeueFirstMatching(
      sessionId,
      consumer,
      (queues) => queues.steer[0] ?? queues.followup[0],
    )
  }

  private dequeueFirstMatching(
    sessionId: string,
    consumer: InboxConsumerRef,
    selectNextItem: (queues: ReconstructedInboxQueues) => PendingInboxItem | undefined,
  ): Promise<PendingInboxItem | null> {
    return this.sessionLocks.runExclusive(sessionId, async () => {
      const queues = await this.listPending(sessionId)
      const nextItem = selectNextItem(queues)
      if (!nextItem) return null

      await this.appender.append(buildDequeuedEventInput(sessionId, nextItem, consumer, this.now()))
      return nextItem
    })
  }

  /**
   * Atomically dequeue all currently pending `steer` items in ascending `seq` order
   * before the next model inference step.
   *
   * @param sessionId - Target session identifier.
   * @param consumer - Active Turn and Step identifier consuming the steering directives.
   * @returns Ordered list of dequeued `steer` items (empty when none are pending).
   */
  async dequeueAllSteer(
    sessionId: string,
    consumer: InboxConsumerRef,
  ): Promise<readonly PendingInboxItem[]> {
    return this.sessionLocks.runExclusive(sessionId, async () => {
      const queues = await this.listPending(sessionId)
      if (queues.steer.length === 0) return Object.freeze([])

      const timestamp = this.now()
      const dequeueInputs = queues.steer.map((pendingItem) =>
        buildDequeuedEventInput(sessionId, pendingItem, consumer, timestamp),
      )
      await this.appender.appendBatchInSession(sessionId, dequeueInputs)
      return queues.steer
    })
  }

  /**
   * Durably cancel a still-pending inbox item by appending its `inbox.dequeued` tombstone.
   *
   * Prevents a cancelled queued followup from resurfacing after a process restart.
   *
   * @param sessionId - Target session identifier.
   * @param inboxId - Specific pending inbox item identifier to cancel.
   * @returns `true` if the item was still pending and cancelled, `false` if already consumed.
   */
  async cancelPending(sessionId: string, inboxId: string): Promise<boolean> {
    return this.sessionLocks.runExclusive(sessionId, async () => {
      const queues = await this.listPending(sessionId)
      const target =
        queues.followup.find((pendingItem) => pendingItem.inboxId === inboxId) ??
        queues.steer.find((pendingItem) => pendingItem.inboxId === inboxId)
      if (!target) return false

      await this.appender.append(
        buildDequeuedEventInput(sessionId, target, { turnId: inboxId, stepId: null }, this.now()),
      )
      return true
    })
  }

  /**
   * Durably cancel all unconsumed `steer` and `followup` items for a session.
   *
   * Used by explicit session stop/archive paths so pending steering directives cannot spawn a
   * replacement background turn after the active turn aborts.
   *
   * @param sessionId - Target session identifier.
   * @param reason - Optional cancellation reason recorded on `inbox.dequeued` events.
   * @returns Number of pending items marked dequeued.
   */
  async cancelAllPending(sessionId: string, reason?: string): Promise<number> {
    return this.sessionLocks.runExclusive(sessionId, async () => {
      const queues = await this.listPending(sessionId)
      const pending = [...queues.steer, ...queues.followup]
      if (pending.length === 0) return 0

      const timestamp = this.now()
      const dequeueInputs = pending.map((pendingItem) =>
        buildDequeuedEventInput(
          sessionId,
          pendingItem,
          { turnId: pendingItem.inboxId, stepId: null },
          timestamp,
          reason,
        ),
      )
      await this.appender.appendBatchInSession(sessionId, dequeueInputs)
      return pending.length
    })
  }
}

/**
 * Create a {@link DurableInbox} instance backed by the provided {@link EventAppender}.
 *
 * @param options - Store, optional logger, and clock options.
 * @returns Configured {@link DurableInbox}.
 */
export function createDurableInbox(options: DurableInboxOptions): DurableInbox {
  return new DurableInbox(options)
}
