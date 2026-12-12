/**
 * Built-in Agent approval and live thread RPC methods (`approvals.*`, `agent.*`).
 *
 * Soft-probes `ctx.get('agent', true)` (and read-only `ctx.get('db', true)` fallback
 * for listing approvals) so WebUI maintains zero hard coupling to L1/L3 services.
 */

import {
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlaneAgentEventItem,
  type ControlPlaneAgentMemoryItem,
  type ControlPlaneAgentSessionSummary,
  type ControlPlaneApprovalItem,
  type ControlPlaneMemoryCategory,
  type ControlPlaneMemoryNamespaceType,
  type ControlPlaneMemoryVisibility,
  WebuiErrorCode,
} from '../contracts/types.ts'
import {
  createServiceUnavailableError,
  createWebuiError,
  probeOptionalService,
  requireOptionalService,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import {
  AgentSessionSummaryOutputSchema,
  ApprovalItemOutputSchema,
  type BuiltinRpcRegistrationDeps,
  MIN_NON_EMPTY_LENGTH,
  mapAgentSessionDbRow,
  parseOffsetCursor,
  runWithDbUnavailableTranslation,
} from './shared.ts'

const DEFAULT_APPROVALS_LIMIT = 50
const MAX_APPROVALS_LIMIT = 200
const DEFAULT_SESSIONS_LIMIT = 50
const MAX_SESSIONS_LIMIT = 100
const DEFAULT_THREAD_EVENTS_LIMIT = 100
const MAX_THREAD_EVENTS_LIMIT = 500
const DEFAULT_MEMORIES_LIMIT = 100
const MAX_MEMORIES_LIMIT = 500
const MIN_MEMORY_CONFIDENCE = 0
const MAX_MEMORY_CONFIDENCE = 1
const WEBUI_PLATFORM_ID = 'webui'
const WEBUI_BOT_ID = 'control-plane'
const WEBUI_CHANNEL_ID = 'console'
const WEBUI_OWNER_ADMIN_LEVEL = 100
const PENDING_APPROVAL_STATUS = 'pending'
const APPROVED_APPROVAL_STATUS = 'approved'
const REJECTED_APPROVAL_STATUS = 'rejected'
const ALREADY_RESOLVED_OUTCOME_STATUS = 'already_resolved_or_expired'
const APPROVAL_CONFLICT_ERROR_CODE = 'APPROVAL_CONFLICT'

const ApprovalsListInputSchema = z
  .object({
    status: z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']).optional(),
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_APPROVALS_LIMIT).default(DEFAULT_APPROVALS_LIMIT),
  })
  .strict()
  .prefault({})

const ApprovalsListOutputSchema = z.object({ items: z.array(ApprovalItemOutputSchema) }).strict()

const ApprovalsResolveInputSchema = z
  .object({
    approvalId: z.string().min(MIN_NON_EMPTY_LENGTH),
    decision: z.enum(['approved', 'rejected']),
    reason: z.string().optional(),
    editedArgs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const ApprovalsResolveOutputSchema = z
  .object({
    approvalId: z.string(),
    status: z.enum(['approved', 'rejected']),
    resolvedBy: z.string(),
    resolvedAt: z.number(),
  })
  .strict()

const AgentSubmitMessageInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    text: z.string().min(MIN_NON_EMPTY_LENGTH),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentSubmitMessageOutputSchema = z
  .object({
    sessionId: z.string(),
    turnId: z.string(),
    isQueued: z.boolean(),
  })
  .strict()

const AgentGetThreadInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    afterSeq: z.number().int().min(0).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_THREAD_EVENTS_LIMIT)
      .default(DEFAULT_THREAD_EVENTS_LIMIT),
  })
  .strict()

const AgentGetThreadOutputSchema = z
  .object({
    session: z.record(z.string(), z.unknown()),
    events: z.array(z.record(z.string(), z.unknown())),
    nextCursor: z.string().nullable(),
  })
  .strict()

const MemoryNamespaceTypeSchema = z.enum(['global', 'guild', 'channel', 'user'])
const MemoryCategorySchema = z.enum(['fact', 'preference', 'rule', 'summary', 'episode'])
const MemoryVisibilitySchema = z.enum(['private', 'public'])

const AgentListSessionsInputSchema = z
  .object({
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_SESSIONS_LIMIT).default(DEFAULT_SESSIONS_LIMIT),
    status: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    channelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const AgentListSessionsOutputSchema = z
  .object({
    items: z.array(AgentSessionSummaryOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const AgentGetEventsInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    afterSeq: z.number().int().min(0).optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_THREAD_EVENTS_LIMIT)
      .default(DEFAULT_THREAD_EVENTS_LIMIT),
  })
  .strict()

const AgentEventItemOutputSchema = z
  .object({
    sessionId: z.string(),
    seq: z.number().int().min(0),
    turnId: z.string(),
    stepId: z.string().nullable(),
    type: z.string(),
    surface: z.string(),
    ignorable: z.number().int().min(0),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.number(),
  })
  .strict()

const AgentGetEventsOutputSchema = z
  .object({
    items: z.array(AgentEventItemOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const AgentCancelTurnInputSchema = z
  .object({
    turnId: z.string().min(MIN_NON_EMPTY_LENGTH),
    reason: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentCancelTurnOutputSchema = z
  .object({
    turnId: z.string(),
    isCancelled: z.boolean(),
  })
  .strict()

const AgentCancelSessionInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    reason: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentCancelSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isCancelled: z.boolean(),
  })
  .strict()

const AgentMemoryItemOutputSchema = z
  .object({
    id: z.string(),
    namespaceType: MemoryNamespaceTypeSchema,
    namespaceId: z.string(),
    category: MemoryCategorySchema,
    title: z.string(),
    content: z.string(),
    visibility: MemoryVisibilitySchema,
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE),
    sourceSessionId: z.string().nullable(),
    lastRecalledAt: z.number().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict()

const AgentListMemoriesInputSchema = z
  .object({
    namespaceType: MemoryNamespaceTypeSchema.optional(),
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    category: MemoryCategorySchema.optional(),
    allowPrivate: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_MEMORIES_LIMIT).default(DEFAULT_MEMORIES_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .strict()
  .prefault({})

const AgentListMemoriesOutputSchema = z
  .object({
    items: z.array(AgentMemoryItemOutputSchema),
  })
  .strict()

const AgentUpdateMemoryDeleteSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    delete: z.literal(true),
  })
  .strict()

const AgentUpdateMemoryCreateSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    delete: z.literal(false).optional(),
    namespaceType: MemoryNamespaceTypeSchema,
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH),
    category: MemoryCategorySchema,
    title: z.string().min(MIN_NON_EMPTY_LENGTH),
    content: z.string().min(MIN_NON_EMPTY_LENGTH),
    visibility: MemoryVisibilitySchema.optional(),
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE).optional(),
    sourceSessionId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
  })
  .strict()

const AgentUpdateMemoryPatchSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    delete: z.literal(false).optional(),
    namespaceType: MemoryNamespaceTypeSchema.optional(),
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    category: MemoryCategorySchema.optional(),
    title: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    content: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    visibility: MemoryVisibilitySchema.optional(),
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE).optional(),
    sourceSessionId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
  })
  .strict()

const AgentUpdateMemoryInputSchema = z.union([
  AgentUpdateMemoryDeleteSchema,
  AgentUpdateMemoryCreateSchema,
  AgentUpdateMemoryPatchSchema,
])

const AgentUpdateMemoryOutputSchema = z
  .object({
    memory: AgentMemoryItemOutputSchema.nullable(),
    isDeleted: z.boolean(),
  })
  .strict()

type ApprovalStatusLike = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
type ApprovalDecisionStatus = 'approved' | 'rejected'
type ApprovalListItem = ControlPlaneApprovalItem & { readonly justification?: string }
type ApprovalsListQuery = z.infer<typeof ApprovalsListInputSchema>

interface OptionalPendingApprovalViewLike {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: string
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

interface OptionalResolveApprovalResultLike {
  readonly approvalId: string
  readonly status: 'resolved' | 'already_resolved_or_expired'
  readonly finalStatus?: ApprovalStatusLike
  readonly resolvedAt?: number
}

interface OptionalMemoryServiceLike {
  list(query?: {
    readonly namespaceType?: ControlPlaneMemoryNamespaceType
    readonly namespaceId?: string
    readonly category?: ControlPlaneMemoryCategory
    readonly allowPrivate?: boolean
    readonly limit?: number
    readonly offset?: number
  }): Promise<readonly ControlPlaneAgentMemoryItem[]>
  get?(memoryId: string): Promise<ControlPlaneAgentMemoryItem | null>
  upsert(input: {
    readonly id?: string
    readonly namespaceType: ControlPlaneMemoryNamespaceType
    readonly namespaceId: string
    readonly category: ControlPlaneMemoryCategory
    readonly title: string
    readonly content: string
    readonly visibility?: ControlPlaneMemoryVisibility
    readonly confidence?: number
    readonly sourceSessionId?: string | null
  }): Promise<ControlPlaneAgentMemoryItem>
  delete?(memoryId: string): Promise<boolean>
}

interface OptionalAgentServiceLike {
  listPendingApprovals?(filter?: {
    readonly sessionId?: string
    readonly limit?: number
  }): Promise<readonly OptionalPendingApprovalViewLike[]>
  resolveApproval?(input: {
    readonly approvalId: string
    readonly decision: ApprovalDecisionStatus
    readonly resolvedByUserId: string
    readonly reason?: string
    readonly editedArgs?: Readonly<Record<string, unknown>>
    readonly source?: 'webui'
  }): Promise<OptionalResolveApprovalResultLike>
  listSessions?(query?: {
    readonly cursor?: string
    readonly limit?: number
    readonly status?: string
    readonly platform?: string
    readonly channelId?: string
  }): Promise<{
    readonly items: readonly ControlPlaneAgentSessionSummary[]
    readonly nextCursor: string | null
  }>
  listEvents?(
    sessionId: string,
    query?: { readonly afterSeq?: number; readonly cursor?: string; readonly limit?: number },
  ): Promise<{
    readonly items: readonly ControlPlaneAgentEventItem[]
    readonly nextCursor: string | null
  }>
  cancelTurn?(turnId: string, reason?: string): Promise<boolean>
  cancelSession?(sessionId: string, reason?: string): Promise<boolean>
  readonly memory?: OptionalMemoryServiceLike
  createSession(input: {
    readonly conversationKey: string
    readonly platform: string
    readonly botId: string
    readonly channelId: string
    readonly ownerUserId?: string
    readonly modelId?: string
  }): Promise<{ readonly id: string }>
  submitTurn(input: {
    readonly sessionId: string
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    readonly principal: {
      readonly userId: string | null
      readonly displayName: string
      readonly role: string
      readonly isAdmin: boolean
    }
    readonly modelId?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly turnId: string; readonly sessionId: string; readonly queued: boolean }>
  getThread(
    sessionId: string,
    query?: { readonly afterSeq?: number; readonly limit?: number },
  ): Promise<{
    readonly session: Readonly<Record<string, unknown>>
    readonly events: readonly Readonly<Record<string, unknown>>[]
    readonly nextCursor: string | null
  } | null>
}

interface ApprovalQueryBuilderLike {
  selectAll(): ApprovalQueryBuilderLike
  where(column: string, op: '=', value: string): ApprovalQueryBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): ApprovalQueryBuilderLike
  limit(limit: number): ApprovalQueryBuilderLike
  offset?(offset: number): ApprovalQueryBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
}

interface OptionalDbForApprovalsLike {
  readonly kysely: {
    selectFrom(table: string): ApprovalQueryBuilderLike
  }
}

function parseJsonRecord(rawJson: unknown): Readonly<Record<string, unknown>> {
  if (typeof rawJson !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : {}
  } catch {
    return {}
  }
}

function mapApprovalDbRow(row: Readonly<Record<string, unknown>>): ControlPlaneApprovalItem {
  return {
    id: String(row.id ?? ''),
    sessionId: String(row.session_id ?? ''),
    turnId: String(row.turn_id ?? ''),
    toolCallId: String(row.tool_call_id ?? ''),
    toolName: String(row.tool_name ?? ''),
    normalizedArgs: parseJsonRecord(row.normalized_args_json),
    riskLevel: String(row.risk_level ?? 'high'),
    requestedByUserId:
      typeof row.requested_by_user_id === 'string' ? row.requested_by_user_id : null,
    status: String(row.status ?? PENDING_APPROVAL_STATUS),
    resolvedByUserId: typeof row.resolved_by_user_id === 'string' ? row.resolved_by_user_id : null,
    expiresAt: typeof row.expires_at === 'number' ? row.expires_at : 0,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    resolvedAt: typeof row.resolved_at === 'number' ? row.resolved_at : null,
  }
}

function mapPendingApprovalView(view: OptionalPendingApprovalViewLike): ApprovalListItem {
  return {
    id: view.id,
    sessionId: view.sessionId,
    turnId: view.turnId,
    toolCallId: view.toolCallId,
    toolName: view.toolName,
    normalizedArgs: { ...view.normalizedArgs },
    riskLevel: view.riskLevel,
    requestedByUserId: view.requestedByUserId,
    ...(view.justification !== undefined ? { justification: view.justification } : {}),
    status: PENDING_APPROVAL_STATUS,
    resolvedByUserId: null,
    expiresAt: view.expiresAt,
    createdAt: view.createdAt,
    resolvedAt: null,
  }
}

function isPendingApprovalQuery(status: ApprovalsListQuery['status']): boolean {
  return status === undefined || status === PENDING_APPROVAL_STATUS
}

async function queryApprovalsFromOptionalDb(
  db: OptionalDbForApprovalsLike,
  query: {
    readonly status?: string
    readonly sessionId?: string
    readonly limit: number
  },
): Promise<readonly ControlPlaneApprovalItem[]> {
  let builder = db.kysely.selectFrom('agent_approvals').selectAll()
  if (query.status !== undefined) builder = builder.where('status', '=', query.status)
  if (query.sessionId !== undefined) builder = builder.where('session_id', '=', query.sessionId)
  const rows = await builder.orderBy('created_at', 'desc').limit(query.limit).execute()
  return rows.map(mapApprovalDbRow)
}

async function queryApprovalsFromDbOrThrow(
  db: OptionalDbForApprovalsLike,
  query: ApprovalsListQuery,
): Promise<readonly ApprovalListItem[]> {
  try {
    return await queryApprovalsFromOptionalDb(db, query)
  } catch (error: unknown) {
    throw createServiceUnavailableError(
      'db',
      error instanceof Error ? error.message : 'Unable to query agent approvals',
    )
  }
}

async function listApprovalsWithOptionalFallback(
  ctx: Context,
  input: ApprovalsListQuery,
): Promise<readonly ApprovalListItem[]> {
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, 'agent')
  if (isPendingApprovalQuery(input.status) && typeof agent?.listPendingApprovals === 'function') {
    const pending = await agent.listPendingApprovals({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      limit: input.limit,
    })
    return pending.map(mapPendingApprovalView)
  }

  const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, 'db')
  if (optionalDb !== undefined) {
    return queryApprovalsFromDbOrThrow(optionalDb, input)
  }
  if (agent === undefined) {
    throw createServiceUnavailableError('agent')
  }
  throw createServiceUnavailableError(
    'db',
    'Optional service "db" is unavailable to query historical approvals',
  )
}

function createApprovalConflictError(
  approvalId: string,
  finalStatus: ApprovalStatusLike | undefined,
): ElysiaError {
  const details: Record<string, unknown> = {
    approvalId,
    ...(finalStatus !== undefined ? { finalStatus } : {}),
  }
  const message =
    finalStatus !== undefined
      ? `Approval "${approvalId}" is already resolved or expired (finalStatus: ${finalStatus})`
      : `Approval "${approvalId}" was not found, already resolved, or expired`
  return new ElysiaError({
    code: APPROVAL_CONFLICT_ERROR_CODE,
    domain: ErrorDomain.WEBUI,
    message,
    httpStatus: WebuiHttpStatus.CONFLICT,
    retryable: false,
    details,
  })
}

function resolveDecisionStatus(
  finalStatus: ApprovalStatusLike | undefined,
  fallback: ApprovalDecisionStatus,
): ApprovalDecisionStatus {
  return finalStatus === APPROVED_APPROVAL_STATUS || finalStatus === REJECTED_APPROVAL_STATUS
    ? finalStatus
    : fallback
}

/**
 * Soft-probe pending Agent tool approvals for WebSocket baseline construction without
 * throwing when `ctx.agent` or `ctx.db` is offline or reloading.
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param limit - Maximum number of pending approvals to include.
 * @returns Array of pending {@link ControlPlaneApprovalItem} records (empty when unavailable).
 */
export async function listPendingApprovalsSoft(
  ctx: Context,
  limit: number = DEFAULT_APPROVALS_LIMIT,
): Promise<readonly ControlPlaneApprovalItem[]> {
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, 'agent')
  try {
    if (typeof agent?.listPendingApprovals === 'function') {
      const pending = await agent.listPendingApprovals({ limit })
      return pending.map(mapPendingApprovalView)
    }
    const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, 'db')
    if (optionalDb === undefined) return []
    return await queryApprovalsFromOptionalDb(optionalDb, {
      status: PENDING_APPROVAL_STATUS,
      limit,
    })
  } catch {
    return []
  }
}

function registerApprovalsListRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'approvals',
    method: 'list',
    summary: 'List pending or historical Agent tool approvals via optional ctx.agent/ctx.db probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['agent'],
    input: ApprovalsListInputSchema,
    output: ApprovalsListOutputSchema,
    handler: async (input) => ({
      items: [...(await listApprovalsWithOptionalFallback(deps.ctx, input))],
    }),
  })
}

function registerApprovalsResolveRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'approvals',
    method: 'resolve',
    summary: 'Approve or reject a pending Agent tool approval via optional ctx.agent probe',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['agent'],
    input: ApprovalsResolveInputSchema,
    output: ApprovalsResolveOutputSchema,
    handler: async (input, rpcCtx) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      if (typeof agent.resolveApproval !== 'function') {
        throw createServiceUnavailableError(
          'agent',
          'Agent approval resolution broker is not active in this runtime',
        )
      }
      const resolvedBy = `webui:${rpcCtx.principal.username}`
      const outcome = await agent.resolveApproval({
        approvalId: input.approvalId,
        decision: input.decision,
        resolvedByUserId: resolvedBy,
        reason: input.reason,
        editedArgs: input.editedArgs,
        source: WEBUI_PLATFORM_ID,
      })
      if (outcome.status === ALREADY_RESOLVED_OUTCOME_STATUS) {
        throw createApprovalConflictError(outcome.approvalId, outcome.finalStatus)
      }
      return {
        approvalId: outcome.approvalId,
        status: resolveDecisionStatus(outcome.finalStatus, input.decision),
        resolvedBy,
        resolvedAt: outcome.resolvedAt ?? Date.now(),
      }
    },
  })
}

interface OptionalIdentityServiceLike {
  resolveOrCreateAccount?(input: {
    readonly platform: string
    readonly platformUid: string
    readonly displayName: string
    readonly isBot?: boolean
  }): Promise<{ readonly id: string; readonly level: number }>
  setUserLevel?(userId: string, level: number): Promise<void>
}

async function resolveWebuiOwnerUserId(
  ctx: Context,
  principal: { readonly id: string; readonly username: string },
): Promise<string> {
  const identity = probeOptionalService<OptionalIdentityServiceLike>(ctx, 'identity')
  if (identity === undefined || typeof identity.resolveOrCreateAccount !== 'function') {
    return principal.id
  }
  const account = await identity.resolveOrCreateAccount({
    platform: WEBUI_PLATFORM_ID,
    platformUid: principal.id,
    displayName: principal.username,
    isBot: false,
  })
  if (account.level < WEBUI_OWNER_ADMIN_LEVEL && typeof identity.setUserLevel === 'function') {
    await identity.setUserLevel(account.id, WEBUI_OWNER_ADMIN_LEVEL)
  }
  return account.id
}

function registerAgentSubmitMessageRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'submitMessage',
    summary: 'Submit a test console turn to ctx.agent from the WebUI Chat workbench',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['agent'],
    input: AgentSubmitMessageInputSchema,
    output: AgentSubmitMessageOutputSchema,
    handler: async (input, rpcCtx) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      const resolvedUserId = await resolveWebuiOwnerUserId(deps.ctx, rpcCtx.principal)
      const sessionId =
        input.sessionId ??
        (
          await agent.createSession({
            conversationKey: `${WEBUI_PLATFORM_ID}:${rpcCtx.principal.id}:${String(Date.now())}`,
            platform: WEBUI_PLATFORM_ID,
            botId: WEBUI_BOT_ID,
            channelId: WEBUI_CHANNEL_ID,
            ownerUserId: resolvedUserId,
            modelId: input.modelId,
          })
        ).id
      const turnHandle = await agent.submitTurn({
        sessionId,
        content: [{ type: 'text', text: input.text }],
        principal: {
          userId: resolvedUserId,
          displayName: rpcCtx.principal.username,
          role: rpcCtx.principal.role,
          isAdmin: true,
        },
        modelId: input.modelId,
        signal: rpcCtx.signal,
      })
      return {
        sessionId: turnHandle.sessionId,
        turnId: turnHandle.turnId,
        isQueued: turnHandle.queued,
      }
    },
  })
}

function registerAgentGetThreadRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'getThread',
    summary: 'Load a read-only Agent session event thread via optional ctx.agent probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['agent'],
    input: AgentGetThreadInputSchema,
    output: AgentGetThreadOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      const thread = await agent.getThread(input.sessionId, {
        afterSeq: input.afterSeq,
        limit: input.limit,
      })
      if (thread === null) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
          message: `Agent session "${input.sessionId}" not found`,
          httpStatus: WebuiHttpStatus.NOT_FOUND,
          details: { sessionId: input.sessionId },
        })
      }
      return {
        session: { ...thread.session },
        events: thread.events.map((eventRecord) => {
          const redacted = deps.redactor.redactValue(eventRecord)
          return isPlainRecord(redacted) ? { ...redacted } : {}
        }),
        nextCursor: thread.nextCursor,
      }
    },
  })
}

function redactAgentEventRecord(
  event: ControlPlaneAgentEventItem,
  redactor: SecretRedactor,
): ControlPlaneAgentEventItem {
  const redactedPayload = redactor.redactValue(event.payload)
  return {
    sessionId: event.sessionId,
    seq: event.seq,
    turnId: event.turnId,
    stepId: event.stepId,
    type: event.type,
    surface: event.surface,
    ignorable: event.ignorable,
    payload: isPlainRecord(redactedPayload) ? { ...redactedPayload } : {},
    createdAt: event.createdAt,
  }
}

function redactAgentMemoryItem(
  entry: ControlPlaneAgentMemoryItem,
  redactor: SecretRedactor,
): ControlPlaneAgentMemoryItem {
  return {
    id: entry.id,
    namespaceType: entry.namespaceType,
    namespaceId: entry.namespaceId,
    category: entry.category,
    title: redactor.redactString(entry.title),
    content: redactor.redactString(entry.content),
    visibility: entry.visibility,
    confidence: entry.confidence,
    sourceSessionId: entry.sourceSessionId,
    lastRecalledAt: entry.lastRecalledAt,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

function registerAgentListSessionsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'listSessions',
    summary: 'List persisted Agent sessions with cursor pagination via optional ctx.db/ctx.agent',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['db'],
    input: AgentListSessionsInputSchema,
    output: AgentListSessionsOutputSchema,
    handler: async (input) => {
      const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      if (typeof agent?.listSessions === 'function') {
        const page = await agent.listSessions(input)
        return { items: [...page.items], nextCursor: page.nextCursor }
      }
      const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(deps.ctx, 'db')
      if (optionalDb === undefined) {
        throw createServiceUnavailableError(agent === undefined ? 'agent' : 'db')
      }
      return runWithDbUnavailableTranslation(async () => {
        const offset = parseOffsetCursor(input.cursor)
        let builder = optionalDb.kysely.selectFrom('agent_sessions').selectAll()
        if (input.status !== undefined) builder = builder.where('status', '=', input.status)
        if (input.platform !== undefined) builder = builder.where('platform', '=', input.platform)
        if (input.channelId !== undefined) {
          builder = builder.where('channel_id', '=', input.channelId)
        }
        builder = builder.orderBy('updated_at', 'desc').limit(input.limit + 1)
        const rows =
          typeof builder.offset === 'function'
            ? await builder.offset(offset).execute()
            : await builder.execute()
        const hasMore = rows.length > input.limit
        const pageRows = hasMore ? rows.slice(0, input.limit) : rows
        return {
          items: pageRows.map(mapAgentSessionDbRow),
          nextCursor: hasMore ? String(offset + pageRows.length) : null,
        }
      }, 'Agent session listing unavailable')
    },
  })
}

function registerAgentGetEventsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'getEvents',
    summary: 'Paginate secret-redacted Agent session events via optional ctx.agent probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['agent'],
    input: AgentGetEventsInputSchema,
    output: AgentGetEventsOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      if (typeof agent.listEvents !== 'function') {
        throw createServiceUnavailableError('agent', 'Agent event pagination is not active')
      }
      const page = await agent.listEvents(input.sessionId, {
        ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        limit: input.limit,
      })
      return {
        items: page.items.map((event) => redactAgentEventRecord(event, deps.redactor)),
        nextCursor: page.nextCursor,
      }
    },
  })
}

function registerAgentCancelTurnRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'cancelTurn',
    summary: 'Request deterministic cancellation of an active or queued Agent turn',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['agent'],
    input: AgentCancelTurnInputSchema,
    output: AgentCancelTurnOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      if (typeof agent.cancelTurn !== 'function') {
        throw createServiceUnavailableError('agent', 'Agent turn cancellation is not active')
      }
      const isCancelled = await agent.cancelTurn(input.turnId, input.reason)
      return { turnId: input.turnId, isCancelled }
    },
  })
}

function registerAgentCancelSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'cancelSession',
    summary: 'Cancel all active and queued turns plus child subagents on an Agent session',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['agent'],
    input: AgentCancelSessionInputSchema,
    output: AgentCancelSessionOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      if (typeof agent.cancelSession !== 'function') {
        throw createServiceUnavailableError('agent', 'Agent session cancellation is not active')
      }
      const isCancelled = await agent.cancelSession(input.sessionId, input.reason)
      return { sessionId: input.sessionId, isCancelled }
    },
  })
}

type AgentMemoryMutationInput = z.infer<
  typeof AgentUpdateMemoryCreateSchema | typeof AgentUpdateMemoryPatchSchema
>

function registerAgentListMemoriesRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'listMemories',
    summary: 'List layered Agent long-term memories via optional ctx.agent.memory probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['agent'],
    input: AgentListMemoriesInputSchema,
    output: AgentListMemoriesOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      const memoryService = agent.memory
      if (typeof memoryService?.list !== 'function') {
        throw createServiceUnavailableError('agent', 'Agent memory subsystem is not active')
      }
      const entries = await memoryService.list({
        ...(input.namespaceType !== undefined ? { namespaceType: input.namespaceType } : {}),
        ...(input.namespaceId !== undefined ? { namespaceId: input.namespaceId } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        allowPrivate: input.allowPrivate ?? false,
        limit: input.limit,
        offset: input.offset,
      })
      return {
        items: entries.map((entry) => redactAgentMemoryItem(entry, deps.redactor)),
      }
    },
  })
}

async function resolveMemoryUpsertPayload(
  memoryService: NonNullable<OptionalAgentServiceLike['memory']>,
  input: AgentMemoryMutationInput,
): Promise<Parameters<NonNullable<OptionalAgentServiceLike['memory']>['upsert']>[0]> {
  const hasFullFields =
    input.namespaceType !== undefined &&
    input.namespaceId !== undefined &&
    input.category !== undefined &&
    input.title !== undefined &&
    input.content !== undefined

  let existing: ControlPlaneAgentMemoryItem | null = null
  if (!hasFullFields) {
    if (input.id === undefined || typeof memoryService.get !== 'function') {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message:
          'Creating a memory requires namespaceType, namespaceId, category, title, and content',
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
    existing = await memoryService.get(input.id)
    if (existing === null) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_METHOD_NOT_FOUND,
        message: `Agent memory "${input.id}" not found`,
        httpStatus: WebuiHttpStatus.NOT_FOUND,
        details: { memoryId: input.id },
      })
    }
  }

  const namespaceType = input.namespaceType ?? existing?.namespaceType
  const namespaceId = input.namespaceId ?? existing?.namespaceId
  const category = input.category ?? existing?.category
  const title = input.title ?? existing?.title
  const content = input.content ?? existing?.content
  if (
    namespaceType === undefined ||
    namespaceId === undefined ||
    category === undefined ||
    title === undefined ||
    content === undefined
  ) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: 'Incomplete memory payload after hydration',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  const visibility = input.visibility ?? existing?.visibility
  const confidence = input.confidence ?? existing?.confidence
  const sourceSessionId =
    input.sourceSessionId !== undefined ? input.sourceSessionId : existing?.sourceSessionId

  return {
    ...(input.id !== undefined ? { id: input.id } : {}),
    namespaceType,
    namespaceId,
    category,
    title,
    content,
    ...(visibility !== undefined ? { visibility } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
  }
}

function registerAgentUpdateMemoryRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'updateMemory',
    summary: 'Create, update, or delete an Agent memory entry via optional ctx.agent.memory',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['agent'],
    input: AgentUpdateMemoryInputSchema,
    output: AgentUpdateMemoryOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, 'agent')
      const memoryService = agent.memory
      if (memoryService === undefined || memoryService === null) {
        throw createServiceUnavailableError('agent', 'Agent memory subsystem is not active')
      }
      if (input.delete === true) {
        if (typeof memoryService.delete !== 'function') {
          throw createServiceUnavailableError('agent', 'Agent memory deletion is not active')
        }
        const isDeleted = await memoryService.delete(input.id)
        return { memory: null, isDeleted }
      }
      const payload = await resolveMemoryUpsertPayload(memoryService, input)
      const saved = await memoryService.upsert(payload)
      return { memory: redactAgentMemoryItem(saved, deps.redactor), isDeleted: false }
    },
  })
}

function registerAgentMemoryRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [registerAgentListMemoriesRpc(deps), registerAgentUpdateMemoryRpc(deps)]
}

/**
 * Register built-in Agent approval (`approvals.list`, `approvals.resolve`) and
 * Agent operations (`agent.*`) RPC methods.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerApprovalsRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    registerApprovalsListRpc(deps),
    registerApprovalsResolveRpc(deps),
    registerAgentListSessionsRpc(deps),
    registerAgentGetEventsRpc(deps),
    registerAgentCancelTurnRpc(deps),
    registerAgentCancelSessionRpc(deps),
    ...registerAgentMemoryRpcs(deps),
    registerAgentSubmitMessageRpc(deps),
    registerAgentGetThreadRpc(deps),
  ]
}
