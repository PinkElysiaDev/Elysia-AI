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
  type ControlPlaneApprovalItem,
  type ControlPlaneInboxMode,
  type ControlPlaneMemoryCategory,
  type ControlPlaneMemoryNamespaceType,
  type ControlPlaneMemoryVisibility,
  type ControlPlaneReasoningEffort,
  FilterScene,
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
  mapAgentSessionSummary,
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
const MAX_SYSTEM_PROMPT_CHARS = 32_000
const MIN_TEMPERATURE = 0
const MAX_TEMPERATURE = 2
const MAX_OUTPUT_TOKENS_LIMIT = 262_144
const MAX_STEPS_LIMIT = 64
const MAX_DISABLED_TOOLS_COUNT = 256
const AGENT_SERVICE_KEY = 'agent'
const DB_SERVICE_KEY = 'db'
const IDENTITY_SERVICE_KEY = 'identity'
const AGENT_APPROVALS_TABLE = 'agent_approvals'
const AGENT_SESSIONS_TABLE = 'agent_sessions'
const ARCHIVED_SESSION_STATUS = 'archived'
const WEBUI_PLATFORM_ID = 'webui'
const WEBUI_ACTOR_PREFIX = 'webui:'
const WEBUI_BOT_ID = 'control-plane'
const WEBUI_CHANNEL_ID = 'console'
const WEBUI_OWNER_ADMIN_LEVEL = 100
const TEXT_CONTENT_BLOCK_TYPE = 'text' as const
const DEFAULT_APPROVAL_RISK_LEVEL = 'high'
const PENDING_APPROVAL_STATUS = 'pending'
const APPROVED_APPROVAL_STATUS = 'approved'
const REJECTED_APPROVAL_STATUS = 'rejected'
const EXPIRED_APPROVAL_STATUS = 'expired'
const CANCELLED_APPROVAL_STATUS = 'cancelled'
const ALREADY_RESOLVED_OUTCOME_STATUS = 'already_resolved_or_expired'

const ApprovalStatusSchema = z.enum([
  PENDING_APPROVAL_STATUS,
  APPROVED_APPROVAL_STATUS,
  REJECTED_APPROVAL_STATUS,
  EXPIRED_APPROVAL_STATUS,
  CANCELLED_APPROVAL_STATUS,
])

const ApprovalDecisionSchema = z.enum([APPROVED_APPROVAL_STATUS, REJECTED_APPROVAL_STATUS])

const ApprovalsListInputSchema = z
  .object({
    status: ApprovalStatusSchema.optional(),
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_APPROVALS_LIMIT).default(DEFAULT_APPROVALS_LIMIT),
  })
  .strict()
  .prefault({})

const ApprovalsListOutputSchema = z.object({ items: z.array(ApprovalItemOutputSchema) }).strict()

const ApprovalsResolveInputSchema = z
  .object({
    approvalId: z.string().min(MIN_NON_EMPTY_LENGTH),
    decision: ApprovalDecisionSchema,
    reason: z.string().optional(),
    editedArgs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const ApprovalsResolveOutputSchema = z
  .object({
    approvalId: z.string(),
    status: ApprovalDecisionSchema,
    resolvedBy: z.string(),
    resolvedAt: z.number(),
  })
  .strict()

const ReasoningEffortSchema = z.enum(['off', 'low', 'medium', 'high'])
const InboxModeSchema = z.enum(['followup', 'steer'])

const AgentSubmitMessageInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    text: z.string().min(MIN_NON_EMPTY_LENGTH),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    systemPrompt: z.string().max(MAX_SYSTEM_PROMPT_CHARS).optional(),
    temperature: z.number().min(MIN_TEMPERATURE).max(MAX_TEMPERATURE).optional(),
    maxOutputTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS_LIMIT).optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    maxSteps: z.number().int().min(1).max(MAX_STEPS_LIMIT).optional(),
    disabledTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .max(MAX_DISABLED_TOOLS_COUNT)
      .optional(),
    isMemoryEnabled: z.boolean().optional(),
    inboxMode: InboxModeSchema.optional(),
  })
  .strict()

const AgentSubmitMessageOutputSchema = z
  .object({
    sessionId: z.string(),
    turnId: z.string(),
    isQueued: z.boolean(),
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
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.number(),
  })
  .strict()

const AgentGetThreadInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    afterSeq: z.number().int().min(0).optional(),
    beforeSeq: z.number().int().positive().optional(),
    tail: z.boolean().optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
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
    session: AgentSessionSummaryOutputSchema,
    events: z.array(AgentEventItemOutputSchema),
    nextCursor: z.string().nullable(),
    prevCursor: z.string().nullable().optional(),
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

const AgentArchiveSessionInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const AgentArchiveSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isArchived: z.boolean(),
  })
  .strict()

const AgentForkSessionInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    upToSeq: z.number().int().min(0).optional(),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentForkSessionOutputSchema = z
  .object({
    session: AgentSessionSummaryOutputSchema,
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

type ApprovalStatusLike = z.infer<typeof ApprovalStatusSchema>
type ApprovalDecisionStatus = z.infer<typeof ApprovalDecisionSchema>
type ApprovalsListQuery = z.infer<typeof ApprovalsListInputSchema>
type AgentSubmitMessagePayload = z.infer<typeof AgentSubmitMessageInputSchema>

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
  cancelTurn?(turnId: string, reason?: string): Promise<boolean>
  cancelSession?(sessionId: string, reason?: string): Promise<boolean>
  archiveSession?(sessionId: string): Promise<void>
  getSession?(sessionId: string): Promise<Readonly<Record<string, unknown>> | null>
  forkSession?(
    sourceSessionId: string,
    input: {
      readonly conversationKey: string
      readonly platform: string
      readonly botId: string
      readonly channelId: string
      readonly threadId?: string | null
      readonly ownerUserId?: string | null
      readonly upToSeq?: number
      readonly modelId?: string
    },
  ): Promise<Readonly<Record<string, unknown>>>
  readonly memory?: OptionalMemoryServiceLike | null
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
    readonly systemSections?: readonly string[]
    readonly temperature?: number
    readonly maxOutputTokens?: number
    readonly reasoningEffort?: ControlPlaneReasoningEffort
    readonly maxSteps?: number
    readonly disabledTools?: readonly string[]
    readonly isMemoryEnabled?: boolean
    readonly inboxMode?: ControlPlaneInboxMode
    readonly filterContext?: Readonly<Record<string, unknown>>
    readonly signal?: AbortSignal
  }): Promise<{ readonly turnId: string; readonly sessionId: string; readonly queued: boolean }>
  getThread(
    sessionId: string,
    query?: {
      readonly afterSeq?: number
      readonly beforeSeq?: number
      readonly isTail?: boolean
      readonly cursor?: string
      readonly limit?: number
    },
  ): Promise<{
    readonly session: Readonly<Record<string, unknown>>
    readonly events: readonly ControlPlaneAgentEventItem[]
    readonly nextCursor: string | null
    readonly prevCursor?: string | null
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

interface OptionalDbUpdateBuilderLike {
  set(values: Readonly<Record<string, unknown>>): OptionalDbUpdateBuilderLike
  where(column: string, op: '=', value: string): OptionalDbUpdateBuilderLike
  executeTakeFirst(): Promise<{ readonly numUpdatedRows?: bigint | number } | undefined>
}

interface OptionalDbForApprovalsLike {
  readonly kysely: {
    selectFrom(table: string): ApprovalQueryBuilderLike
    updateTable?(table: string): OptionalDbUpdateBuilderLike
  }
}

function parseJsonRecord(rawJson: unknown): Readonly<Record<string, unknown>> {
  if (typeof rawJson !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function createAgentSessionNotFoundError(sessionId: string): ElysiaError {
  return createWebuiError({
    code: WebuiErrorCode.NOT_FOUND,
    message: `Agent session "${sessionId}" not found`,
    httpStatus: WebuiHttpStatus.NOT_FOUND,
    details: { sessionId },
  })
}

function mapApprovalDbRow(row: Readonly<Record<string, unknown>>): ControlPlaneApprovalItem {
  const justification =
    typeof row.justification === 'string' && row.justification.length > 0
      ? row.justification
      : undefined
  return {
    id: String(row.id ?? ''),
    sessionId: String(row.session_id ?? ''),
    turnId: String(row.turn_id ?? ''),
    toolCallId: String(row.tool_call_id ?? ''),
    toolName: String(row.tool_name ?? ''),
    normalizedArgs: parseJsonRecord(row.normalized_args_json),
    riskLevel: String(row.risk_level ?? DEFAULT_APPROVAL_RISK_LEVEL),
    requestedByUserId:
      typeof row.requested_by_user_id === 'string' ? row.requested_by_user_id : null,
    ...(justification !== undefined ? { justification } : {}),
    status: String(row.status ?? PENDING_APPROVAL_STATUS),
    resolvedByUserId: typeof row.resolved_by_user_id === 'string' ? row.resolved_by_user_id : null,
    expiresAt: typeof row.expires_at === 'number' ? row.expires_at : 0,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    resolvedAt: typeof row.resolved_at === 'number' ? row.resolved_at : null,
  }
}

function mapPendingApprovalView(view: OptionalPendingApprovalViewLike): ControlPlaneApprovalItem {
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
  let builder = db.kysely.selectFrom(AGENT_APPROVALS_TABLE).selectAll()
  if (query.status !== undefined) builder = builder.where('status', '=', query.status)
  if (query.sessionId !== undefined) builder = builder.where('session_id', '=', query.sessionId)
  const rows = await builder.orderBy('created_at', 'desc').limit(query.limit).execute()
  return rows.map(mapApprovalDbRow)
}

async function queryApprovalsFromDbOrThrow(
  db: OptionalDbForApprovalsLike,
  query: ApprovalsListQuery,
): Promise<readonly ControlPlaneApprovalItem[]> {
  try {
    return await queryApprovalsFromOptionalDb(db, query)
  } catch (error: unknown) {
    throw createServiceUnavailableError(
      DB_SERVICE_KEY,
      error instanceof Error ? error.message : 'Unable to query agent approvals',
    )
  }
}

async function listApprovalsWithOptionalFallback(
  ctx: Context,
  input: ApprovalsListQuery,
): Promise<readonly ControlPlaneApprovalItem[]> {
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY)
  if (isPendingApprovalQuery(input.status) && typeof agent?.listPendingApprovals === 'function') {
    const pending = await agent.listPendingApprovals({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      limit: input.limit,
    })
    return pending.map(mapPendingApprovalView)
  }

  const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, DB_SERVICE_KEY)
  if (optionalDb !== undefined) {
    return queryApprovalsFromDbOrThrow(optionalDb, input)
  }
  if (agent === undefined) {
    throw createServiceUnavailableError(AGENT_SERVICE_KEY)
  }
  throw createServiceUnavailableError(
    DB_SERVICE_KEY,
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
    code: WebuiErrorCode.APPROVAL_CONFLICT,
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
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY)
  try {
    if (typeof agent?.listPendingApprovals === 'function') {
      const pending = await agent.listPendingApprovals({ limit })
      return pending.map(mapPendingApprovalView)
    }
    const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, DB_SERVICE_KEY)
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
    requiresServices: [AGENT_SERVICE_KEY],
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
    requiresServices: [AGENT_SERVICE_KEY],
    input: ApprovalsResolveInputSchema,
    output: ApprovalsResolveOutputSchema,
    handler: async (input, rpcCtx) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.resolveApproval !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent approval resolution broker is not active in this runtime',
        )
      }
      const resolvedBy = `${WEBUI_ACTOR_PREFIX}${rpcCtx.principal.username}`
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
  const identity = probeOptionalService<OptionalIdentityServiceLike>(ctx, IDENTITY_SERVICE_KEY)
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

function buildOptionalSubmitTurnTuning(input: AgentSubmitMessagePayload) {
  const trimmedSystemPrompt = input.systemPrompt?.trim()
  return {
    ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    ...(trimmedSystemPrompt !== undefined && trimmedSystemPrompt.length > 0
      ? { systemSections: [trimmedSystemPrompt] }
      : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
    ...(input.isMemoryEnabled !== undefined ? { isMemoryEnabled: input.isMemoryEnabled } : {}),
    ...(input.inboxMode !== undefined ? { inboxMode: input.inboxMode } : {}),
  }
}

function registerAgentSubmitMessageRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'submitMessage',
    summary: 'Submit a test console turn to ctx.agent from the WebUI Chat workbench',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentSubmitMessageInputSchema,
    output: AgentSubmitMessageOutputSchema,
    handler: async (input, rpcCtx) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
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
        content: [{ type: TEXT_CONTENT_BLOCK_TYPE, text: input.text }],
        principal: {
          userId: resolvedUserId,
          displayName: rpcCtx.principal.username,
          role: rpcCtx.principal.role,
          isAdmin: true,
        },
        ...buildOptionalSubmitTurnTuning(input),
        filterContext: {
          platform: WEBUI_PLATFORM_ID,
          scene: FilterScene.WEBUI,
          isDirect: true,
          userId: resolvedUserId,
          principal: { levelId: rpcCtx.principal.role },
        },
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
    summary: 'Load a read-only Agent session thread with cursor-paginated redacted events',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentGetThreadInputSchema,
    output: AgentGetThreadOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const thread = await agent.getThread(input.sessionId, {
        ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
        ...(input.tail !== undefined ? { isTail: input.tail } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        limit: input.limit,
      })
      if (thread === null) {
        throw createAgentSessionNotFoundError(input.sessionId)
      }
      return {
        session: mapAgentSessionSummary(thread.session),
        events: thread.events.map((eventRecord) =>
          redactAgentEventRecord(eventRecord, deps.redactor),
        ),
        nextCursor: thread.nextCursor,
        ...(thread.prevCursor !== undefined ? { prevCursor: thread.prevCursor } : {}),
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
    summary: 'List persisted Agent sessions with cursor pagination via optional ctx.db',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [DB_SERVICE_KEY],
    input: AgentListSessionsInputSchema,
    output: AgentListSessionsOutputSchema,
    handler: async (input) => {
      const optionalDb = requireOptionalService<OptionalDbForApprovalsLike>(
        deps.ctx,
        DB_SERVICE_KEY,
      )
      return runWithDbUnavailableTranslation(async () => {
        const offset = parseOffsetCursor(input.cursor)
        let builder = optionalDb.kysely.selectFrom(AGENT_SESSIONS_TABLE).selectAll()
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

function registerAgentCancelTurnRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'cancelTurn',
    summary: 'Request deterministic cancellation of an active or queued Agent turn',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentCancelTurnInputSchema,
    output: AgentCancelTurnOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.cancelTurn !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent turn cancellation is not active',
        )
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
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentCancelSessionInputSchema,
    output: AgentCancelSessionOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.cancelSession !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent session cancellation is not active',
        )
      }
      const isCancelled = await agent.cancelSession(input.sessionId, input.reason)
      return { sessionId: input.sessionId, isCancelled }
    },
  })
}

function registerAgentArchiveSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'archiveSession',
    summary: 'Archive an Agent session after cancelling any active or queued work',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentArchiveSessionInputSchema,
    output: AgentArchiveSessionOutputSchema,
    handler: async (input) => {
      const agent = probeOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent?.archiveSession === 'function') {
        await agent.archiveSession(input.sessionId)
        return { sessionId: input.sessionId, isArchived: true }
      }
      const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(deps.ctx, DB_SERVICE_KEY)
      const updateTable = optionalDb?.kysely.updateTable
      if (optionalDb === undefined || typeof updateTable !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent session archival is not active',
        )
      }
      const updateResult = await runWithDbUnavailableTranslation(
        () =>
          updateTable
            .call(optionalDb.kysely, AGENT_SESSIONS_TABLE)
            .set({ status: ARCHIVED_SESSION_STATUS, updated_at: Date.now() })
            .where('id', '=', input.sessionId)
            .executeTakeFirst(),
        'Agent session archival unavailable',
      )
      if (updateResult !== undefined && Number(updateResult.numUpdatedRows) === 0) {
        throw createAgentSessionNotFoundError(input.sessionId)
      }
      return { sessionId: input.sessionId, isArchived: true }
    },
  })
}

function registerAgentForkSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'forkSession',
    summary: 'Fork an Agent session from its completed-turn history prefix',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentForkSessionInputSchema,
    output: AgentForkSessionOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.forkSession !== 'function' || typeof agent.getSession !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent session forking is not active',
        )
      }
      const sourceRecord = await agent.getSession(input.sessionId)
      if (sourceRecord === null) {
        throw createAgentSessionNotFoundError(input.sessionId)
      }
      const source = mapAgentSessionSummary(sourceRecord)
      const forked = await agent.forkSession(input.sessionId, {
        conversationKey: `${source.conversationKey}:fork:${String(Date.now())}`,
        platform: source.platform,
        botId: source.botId,
        channelId: source.channelId,
        ...(source.threadId !== null ? { threadId: source.threadId } : {}),
        ...(source.ownerUserId !== null ? { ownerUserId: source.ownerUserId } : {}),
        ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      })
      return { session: mapAgentSessionSummary(forked) }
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
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentListMemoriesInputSchema,
    output: AgentListMemoriesOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const memoryService = agent.memory
      if (typeof memoryService?.list !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent memory subsystem is not active',
        )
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
  if (
    input.namespaceType !== undefined &&
    input.namespaceId !== undefined &&
    input.category !== undefined &&
    input.title !== undefined &&
    input.content !== undefined
  ) {
    return {
      ...(input.id !== undefined ? { id: input.id } : {}),
      namespaceType: input.namespaceType,
      namespaceId: input.namespaceId,
      category: input.category,
      title: input.title,
      content: input.content,
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.sourceSessionId !== undefined ? { sourceSessionId: input.sourceSessionId } : {}),
    }
  }

  if (input.id === undefined || typeof memoryService.get !== 'function') {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message:
        'Creating a memory requires namespaceType, namespaceId, category, title, and content',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const existing = await memoryService.get(input.id)
  if (existing === null) {
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: `Agent memory "${input.id}" not found`,
      httpStatus: WebuiHttpStatus.NOT_FOUND,
      details: { memoryId: input.id },
    })
  }

  return {
    id: input.id,
    namespaceType: input.namespaceType ?? existing.namespaceType,
    namespaceId: input.namespaceId ?? existing.namespaceId,
    category: input.category ?? existing.category,
    title: input.title ?? existing.title,
    content: input.content ?? existing.content,
    visibility: input.visibility ?? existing.visibility,
    confidence: input.confidence ?? existing.confidence,
    sourceSessionId:
      input.sourceSessionId !== undefined ? input.sourceSessionId : existing.sourceSessionId,
  }
}

function registerAgentUpdateMemoryRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'agent',
    method: 'updateMemory',
    summary: 'Create, update, or delete an Agent memory entry via optional ctx.agent.memory',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentUpdateMemoryInputSchema,
    output: AgentUpdateMemoryOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const memoryService = agent.memory
      if (memoryService === undefined || memoryService === null) {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent memory subsystem is not active',
        )
      }
      if (input.delete === true) {
        if (typeof memoryService.delete !== 'function') {
          throw createServiceUnavailableError(
            AGENT_SERVICE_KEY,
            'Agent memory deletion is not active',
          )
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
    registerAgentCancelTurnRpc(deps),
    registerAgentCancelSessionRpc(deps),
    registerAgentArchiveSessionRpc(deps),
    registerAgentForkSessionRpc(deps),
    ...registerAgentMemoryRpcs(deps),
    registerAgentSubmitMessageRpc(deps),
    registerAgentGetThreadRpc(deps),
  ]
}
