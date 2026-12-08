/**
 * Built-in read-only database explorer RPC methods (`explorer.tables`, `explorer.sessions`).
 *
 * Enforces Architecture Redline 3: zero static dependency on `@elysia-ai/database` and
 * zero `db` entry in `inject`. Always probes `ctx.get('db', true)` dynamically and returns
 * HTTP `503 KERNEL_SERVICE_UNAVAILABLE (retryable: true)` whenever the database is absent,
 * closed, or undergoing an L1 reload — keeping the WebUI host and WS clients uninterrupted.
 */

import type { Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import type {
  ControlPlaneAgentSessionSummary,
  ControlPlaneExplorerTableSummary,
} from '../contracts/types.ts'
import { createServiceUnavailableError, requireOptionalService } from '../webui-errors.ts'
import {
  AgentSessionSummaryOutputSchema,
  type BuiltinRpcRegistrationDeps,
  EmptyInputSchema,
  MIN_NON_EMPTY_LENGTH,
} from './shared.ts'

/** Whitelisted 12 core table names permitted for read-only explorer inspection (no raw SQL). */
const EXPLORER_CORE_TABLE_NAMES = [
  'schema_migrations',
  'users',
  'identities',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'agent_memories',
  'config_revisions',
] as const

const DEFAULT_SESSIONS_LIMIT = 50
const MAX_SESSIONS_LIMIT = 100
const DECIMAL_RADIX = 10

const ExplorerTablesOutputSchema = z
  .object({
    dialect: z.string(),
    tables: z.array(
      z
        .object({
          name: z.string(),
          rowCount: z.number().int().min(0),
        })
        .strict(),
    ),
  })
  .strict()

const ExplorerSessionsInputSchema = z
  .object({
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_SESSIONS_LIMIT).default(DEFAULT_SESSIONS_LIMIT),
    status: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const ExplorerSessionsOutputSchema = z
  .object({
    items: z.array(AgentSessionSummaryOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

interface ExpressionBuilderLike {
  readonly fn: {
    countAll(): { as(alias: string): unknown }
  }
}

interface SelectBuilderLike {
  select(selector: unknown): SelectBuilderLike
  selectAll(): SelectBuilderLike
  where(column: string, op: '=', value: string): SelectBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): SelectBuilderLike
  limit(limit: number): SelectBuilderLike
  offset(offset: number): SelectBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
  executeTakeFirst(): Promise<Readonly<Record<string, unknown>> | undefined>
}

interface OptionalReadOnlyDbLike {
  readonly dialect?: string
  readonly kysely: {
    selectFrom(tableName: string): SelectBuilderLike
  }
}

function parseOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const parsed = Number.parseInt(cursor, DECIMAL_RADIX)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function mapSessionRow(row: Readonly<Record<string, unknown>>): ControlPlaneAgentSessionSummary {
  return {
    id: String(row.id ?? ''),
    conversationKey: String(row.conversation_key ?? ''),
    platform: String(row.platform ?? ''),
    botId: String(row.bot_id ?? ''),
    channelId: String(row.channel_id ?? ''),
    threadId: typeof row.thread_id === 'string' ? row.thread_id : null,
    ownerUserId: typeof row.owner_user_id === 'string' ? row.owner_user_id : null,
    modelId: String(row.model_id ?? ''),
    status: String(row.status ?? 'idle'),
    lastSeq: typeof row.last_seq === 'number' ? row.last_seq : 0,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
  }
}

async function runWithDbUnavailableTranslation<TResult>(
  task: () => Promise<TResult>,
): Promise<TResult> {
  try {
    return await task()
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'Database query failed'
    throw createServiceUnavailableError('db', `Database explorer unavailable: ${reason}`)
  }
}

async function countSingleCoreTable(
  db: OptionalReadOnlyDbLike,
  tableName: string,
): Promise<ControlPlaneExplorerTableSummary> {
  const row = await db.kysely
    .selectFrom(tableName)
    .select((eb: ExpressionBuilderLike) => eb.fn.countAll().as('total'))
    .executeTakeFirst()
  const rawTotal = row?.total
  const rowCount =
    typeof rawTotal === 'number'
      ? rawTotal
      : typeof rawTotal === 'bigint'
        ? Number(rawTotal)
        : Number(rawTotal ?? 0)
  return { name: tableName, rowCount: Number.isFinite(rowCount) ? rowCount : 0 }
}

function registerExplorerTablesRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'explorer',
    method: 'tables',
    summary: 'Inspect row counts across the 12 whitelisted core tables (503 when DB offline)',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['db'],
    input: EmptyInputSchema,
    output: ExplorerTablesOutputSchema,
    handler: () => {
      const db = requireOptionalService<OptionalReadOnlyDbLike>(deps.ctx, 'db')
      return runWithDbUnavailableTranslation(async () => {
        const tables: ControlPlaneExplorerTableSummary[] = []
        for (const tableName of EXPLORER_CORE_TABLE_NAMES) {
          tables.push(await countSingleCoreTable(db, tableName))
        }
        return { dialect: db.dialect ?? 'sqlite', tables }
      })
    },
  })
}

function registerExplorerSessionsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'explorer',
    method: 'sessions',
    summary: 'Browse read-only agent_sessions rows with pagination (503 when DB offline)',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['db'],
    input: ExplorerSessionsInputSchema,
    output: ExplorerSessionsOutputSchema,
    handler: (input) => {
      const db = requireOptionalService<OptionalReadOnlyDbLike>(deps.ctx, 'db')
      return runWithDbUnavailableTranslation(async () => {
        const offset = parseOffsetCursor(input.cursor)
        let builder = db.kysely.selectFrom('agent_sessions').selectAll()
        if (input.status !== undefined) builder = builder.where('status', '=', input.status)
        if (input.platform !== undefined) builder = builder.where('platform', '=', input.platform)
        const rows = await builder
          .orderBy('updated_at', 'desc')
          .limit(input.limit + 1)
          .offset(offset)
          .execute()

        const hasMore = rows.length > input.limit
        const pageRows = hasMore ? rows.slice(0, input.limit) : rows
        return {
          items: pageRows.map(mapSessionRow),
          nextCursor: hasMore ? String(offset + pageRows.length) : null,
        }
      })
    },
  })
}

/**
 * Register built-in read-only database explorer RPCs (`explorer.tables`, `explorer.sessions`).
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerDataExplorerRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [registerExplorerTablesRpc(deps), registerExplorerSessionsRpc(deps)]
}
