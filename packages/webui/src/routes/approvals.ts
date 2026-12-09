/**
 * Built-in Agent approval and live thread RPC methods (`approvals.*`, `agent.*`).
 *
 * Soft-probes `ctx.get('agent', true)` (and read-only `ctx.get('db', true)` fallback
 * for listing approvals) so WebUI maintains zero hard coupling to L1/L3 services.
 */

import { type Context, type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import { type ControlPlaneApprovalItem, WebuiErrorCode } from '../contracts/types.ts'
import {
  createServiceUnavailableError,
  createWebuiError,
  probeOptionalService,
  requireOptionalService,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import {
  ApprovalItemOutputSchema,
  type BuiltinRpcRegistrationDeps,
  MIN_NON_EMPTY_LENGTH,
} from './shared.ts'

const DEFAULT_APPROVALS_LIMIT = 50
const MAX_APPROVALS_LIMIT = 200
const DEFAULT_THREAD_EVENTS_LIMIT = 100
const MAX_THREAD_EVENTS_LIMIT = 500
const WEBUI_PLATFORM_ID = 'webui'
const WEBUI_BOT_ID = 'control-plane'
const WEBUI_CHANNEL_ID = 'console'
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
      const sessionId =
        input.sessionId ??
        (
          await agent.createSession({
            conversationKey: `${WEBUI_PLATFORM_ID}:${rpcCtx.principal.id}:${String(Date.now())}`,
            platform: WEBUI_PLATFORM_ID,
            botId: WEBUI_BOT_ID,
            channelId: WEBUI_CHANNEL_ID,
            ownerUserId: rpcCtx.principal.id,
            modelId: input.modelId,
          })
        ).id
      const turnHandle = await agent.submitTurn({
        sessionId,
        content: [{ type: 'text', text: input.text }],
        principal: {
          userId: rpcCtx.principal.id,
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
        events: thread.events.map((eventRecord) => ({ ...eventRecord })),
        nextCursor: thread.nextCursor,
      }
    },
  })
}

/**
 * Register built-in Agent approval (`approvals.list`, `approvals.resolve`) and
 * console chat (`agent.submitMessage`, `agent.getThread`) RPC methods.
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
    registerAgentSubmitMessageRpc(deps),
    registerAgentGetThreadRpc(deps),
  ]
}
