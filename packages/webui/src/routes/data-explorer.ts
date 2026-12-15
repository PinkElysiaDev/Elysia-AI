/**
 * Built-in read-only database explorer RPC methods (`explorer.tables`, `explorer.sessions`,
 * `explorer.queryTable`).
 *
 * Enforces Architecture Redline 3: zero static dependency on `@elysia-ai/database` and
 * zero `db` entry in `inject`. Always probes `ctx.get('db', true)` dynamically and returns
 * HTTP `503 KERNEL_SERVICE_UNAVAILABLE (retryable: true)` whenever the database is absent,
 * closed, or undergoing an L1 reload — keeping the WebUI host and WS clients uninterrupted.
 */

import { type Disposable, isPlainRecord, type SecretRedactor } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlaneCoreExplorerTableName,
  type ControlPlaneExplorerTableSummary,
  WebuiErrorCode,
  type WebuiExplorerTableRegistration,
} from '../contracts/types.ts'
import { createWebuiError, requireOptionalService, WebuiHttpStatus } from '../webui-errors.ts'
import {
  AgentSessionSummaryOutputSchema,
  type BuiltinRpcRegistrationDeps,
  EmptyInputSchema,
  MIN_NON_EMPTY_LENGTH,
  mapAgentSessionDbRow,
  parseOffsetCursor,
  runWithDbUnavailableTranslation,
} from './shared.ts'

/** Whitelisted 12 core table names permitted for read-only explorer inspection (no raw SQL). */
export const EXPLORER_CORE_TABLE_NAMES = [
  'schema_migrations',
  'users',
  'identities',
  'identity_rebind_failures',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'config_revisions',
] as const

const EXPLORER_CORE_TABLE_SET: ReadonlySet<string> = new Set<string>(EXPLORER_CORE_TABLE_NAMES)

const EXPLORER_TABLE_DEFAULT_SORT: Readonly<
  Record<
    ControlPlaneCoreExplorerTableName,
    { readonly column: string; readonly direction: 'asc' | 'desc' }
  >
> = {
  schema_migrations: { column: 'applied_at', direction: 'desc' },
  users: { column: 'updated_at', direction: 'desc' },
  identities: { column: 'bound_at', direction: 'desc' },
  identity_rebind_failures: { column: 'updated_at', direction: 'desc' },
  channels: { column: 'updated_at', direction: 'desc' },
  channel_rules: { column: 'updated_at', direction: 'desc' },
  permission_policies: { column: 'created_at', direction: 'desc' },
  scheduled_jobs: { column: 'updated_at', direction: 'desc' },
  agent_sessions: { column: 'updated_at', direction: 'desc' },
  agent_events: { column: 'created_at', direction: 'desc' },
  agent_approvals: { column: 'created_at', direction: 'desc' },
  config_revisions: { column: 'rev', direction: 'desc' },
}

const DEFAULT_SESSIONS_LIMIT = 50
const MAX_SESSIONS_LIMIT = 100
const DEFAULT_TABLE_QUERY_LIMIT = 50
const MAX_TABLE_QUERY_LIMIT = 200
const JSON_COLUMN_SUFFIX = '_json'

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

const EXPLORER_SQL_IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
const DEFAULT_SORT_DIRECTION = 'desc' as const

const ExplorerTableNameSchema = z.string().min(MIN_NON_EMPTY_LENGTH)

/**
 * Validate a plugin-supplied {@link WebuiExplorerTableRegistration} identifier pair against
 * strict lowercase SQL identifier syntax so no untrusted fragments can reach Kysely.
 */
export function validateExplorerTableRegistration(
  spec: WebuiExplorerTableRegistration,
): WebuiExplorerTableRegistration {
  if (!EXPLORER_SQL_IDENTIFIER_PATTERN.test(spec.table)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Invalid explorer table identifier "${spec.table}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  if (!EXPLORER_SQL_IDENTIFIER_PATTERN.test(spec.defaultSortColumn)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Invalid explorer defaultSortColumn "${spec.defaultSortColumn}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  return Object.freeze({
    table: spec.table,
    defaultSortColumn: spec.defaultSortColumn,
    defaultSortDirection: spec.defaultSortDirection ?? DEFAULT_SORT_DIRECTION,
  })
}

function buildEffectiveExplorerTableMap(
  extraTables: readonly WebuiExplorerTableRegistration[] | undefined,
): Map<string, { readonly column: string; readonly direction: 'asc' | 'desc' }> {
  const tableMap = new Map<
    string,
    { readonly column: string; readonly direction: 'asc' | 'desc' }
  >()
  for (const coreName of EXPLORER_CORE_TABLE_NAMES) {
    tableMap.set(coreName, EXPLORER_TABLE_DEFAULT_SORT[coreName])
  }
  if (extraTables !== undefined) {
    for (const extra of extraTables) {
      if (!EXPLORER_CORE_TABLE_SET.has(extra.table)) {
        tableMap.set(extra.table, {
          column: extra.defaultSortColumn,
          direction: extra.defaultSortDirection ?? DEFAULT_SORT_DIRECTION,
        })
      }
    }
  }
  return tableMap
}

const ExplorerQueryTableInputSchema = z
  .object({
    table: ExplorerTableNameSchema,
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(MAX_TABLE_QUERY_LIMIT).default(DEFAULT_TABLE_QUERY_LIMIT),
    sortDirection: z.enum(['asc', 'desc']).optional(),
  })
  .strict()

const ExplorerQueryTableOutputSchema = z
  .object({
    table: ExplorerTableNameSchema,
    rows: z.array(z.record(z.string(), z.unknown())),
    totalCount: z.number().int().min(0),
    offset: z.number().int().min(0),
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

function redactJsonColumnValue(rawValue: string, redactor: SecretRedactor): string {
  try {
    const parsed: unknown = JSON.parse(rawValue)
    return JSON.stringify(redactor.redactValue(parsed))
  } catch {
    return redactor.redactString(rawValue)
  }
}

function redactExplorerRow(
  row: Readonly<Record<string, unknown>>,
  redactor: SecretRedactor,
): Record<string, unknown> {
  const baseRedacted = redactor.redactValue(row)
  if (!isPlainRecord(baseRedacted)) return {}
  const sanitized: Record<string, unknown> = {}
  for (const [column, value] of Object.entries(baseRedacted)) {
    sanitized[column] =
      column.endsWith(JSON_COLUMN_SUFFIX) && typeof value === 'string'
        ? redactJsonColumnValue(value, redactor)
        : value
  }
  return sanitized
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
        const tableMap = buildEffectiveExplorerTableMap(deps.listExtraExplorerTables?.())
        const tables: ControlPlaneExplorerTableSummary[] = []
        for (const tableName of tableMap.keys()) {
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
          items: pageRows.map(mapAgentSessionDbRow),
          nextCursor: hasMore ? String(offset + pageRows.length) : null,
        }
      })
    },
  })
}

function registerExplorerQueryTableRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'explorer',
    method: 'queryTable',
    summary:
      'Paginate redacted rows from one of the 12 whitelisted core tables (zero arbitrary SQL)',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['db'],
    input: ExplorerQueryTableInputSchema,
    output: ExplorerQueryTableOutputSchema,
    handler: (input) => {
      const tableMap = buildEffectiveExplorerTableMap(deps.listExtraExplorerTables?.())
      const sortSpec = tableMap.get(input.table)
      if (sortSpec === undefined) {
        throw createWebuiError({
          code: WebuiErrorCode.RPC_INVALID_INPUT,
          message: `Table "${String(input.table)}" is not in the explorer whitelist`,
          httpStatus: WebuiHttpStatus.BAD_REQUEST,
        })
      }
      const db = requireOptionalService<OptionalReadOnlyDbLike>(deps.ctx, 'db')
      return runWithDbUnavailableTranslation(async () => {
        const effectiveOffset = input.offset ?? parseOffsetCursor(input.cursor)
        const direction = input.sortDirection ?? sortSpec.direction
        const [rows, totalSummary] = await Promise.all([
          db.kysely
            .selectFrom(input.table)
            .selectAll()
            .orderBy(sortSpec.column, direction)
            .limit(input.limit + 1)
            .offset(effectiveOffset)
            .execute(),
          countSingleCoreTable(db, input.table),
        ])
        const hasMore = rows.length > input.limit
        const pageRows = hasMore ? rows.slice(0, input.limit) : rows
        return {
          table: input.table,
          rows: pageRows.map((row) => redactExplorerRow(row, deps.redactor)),
          totalCount: totalSummary.rowCount,
          offset: effectiveOffset,
          nextCursor: hasMore ? String(effectiveOffset + pageRows.length) : null,
        }
      })
    },
  })
}

/**
 * Register built-in read-only database explorer RPCs (`explorer.tables`, `explorer.sessions`,
 * `explorer.queryTable`).
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerDataExplorerRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    registerExplorerTablesRpc(deps),
    registerExplorerSessionsRpc(deps),
    registerExplorerQueryTableRpc(deps),
  ]
}
