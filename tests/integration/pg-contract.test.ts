/**
 * Dual-database contract test suite verifying all 11 core tables across SQLite 3.45+ and
 * PostgreSQL 16+.
 *
 * Always verifies:
 * - Zero SQLite-exclusive syntax leakage in PG 16 DDL & DML (`AUTOINCREMENT`, `INSERT OR IGNORE`, etc.)
 * - Zero cross-writer-domain physical foreign keys across all 11 core tables
 * - Full 11-table migrations, idempotent re-run, SHA-256 tamper detection, and plugin guardrails
 * - Concurrent CAS updates (`agent_approvals` & `scheduled_jobs`), atomic bitwise flags,
 *   and `INT8` / `JSONB` round-trip parity (plus overflow rejection)
 *
 * When `ELYSIA_TEST_PG_URL` is set, executes the exact same 11-table contract suite directly
 * against the live PostgreSQL 16+ server in an isolated temporary schema.
 */

import { randomBytes } from 'node:crypto'
import {
  ApprovalRiskLevel,
  ApprovalStatus,
  assertPostgresCompatibleSql,
  buildCoreDdlStatements,
  ChannelFlag,
  ChannelRoutingMode,
  CORE_INIT_MIGRATION,
  CORE_MIGRATION_SCOPE,
  CORE_TABLE_NAMES,
  createBitwiseClearExpression,
  createBitwiseSetExpression,
  createPostgresConnection,
  createSqliteConnection,
  DbDialect,
  decodeJsonbColumn,
  EventSurface,
  encodeJsonbParameter,
  MigrationErrorCode,
  MigrationRunner,
  PG_OID_INT8,
  PG_OID_JSONB,
  PolicyEffect,
  PolicySubjectType,
  type PostgresConnectionHandle,
  PostgresErrorCode,
  type PostgresPoolFactory,
  type PostgresPoolLike,
  ScheduledJobStatus,
  ScheduleType,
  ScopeType,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
  stripSqlCommentsAndLiterals,
  UserFlag,
} from '@elysia-ai/database'
import { ElysiaError } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'

const EXPECTED_CORE_TABLE_COUNT = 11
const SIMULATED_PG_URL = 'postgres://contract_user:contractSecret99@localhost:5432/elysia_contract'
const FIXED_TIMESTAMP_MS = 1_765_173_600_123
const APPROVAL_EXPIRES_AT_MS = 1_765_174_200_123
const OVERFLOW_INT8_WIRE_VALUE = '9007199254740992'
const EXPECTED_BITWISE_FINAL_MASK = 0b101
const EXPECTED_DEFAULT_USER_FLAGS_MASK = UserFlag.BANNED | UserFlag.BETA_TESTER
const SCHEMA_RANDOM_BYTES = 6
const SIMULATOR_POOL_TOTAL = 4
const SIMULATOR_POOL_IDLE = 3
const SIMULATOR_POOL_WAITING = 0
const SAMPLE_TOKEN_INPUT = 420
const SAMPLE_TOKEN_OUTPUT = 128
const SHA256_HEX_LENGTH = 64
const DECIMAL_RADIX = 10
const PG_PRETTY_JSON_INDENT = 2
const FIRST_CAPTURE_GROUP = 1
const SECOND_CAPTURE_GROUP = 2

const WRITER_DOMAIN_BY_TABLE: Readonly<Record<string, string>> = {
  schema_migrations: 'database',
  config_revisions: 'database',
  users: 'runtime:identity',
  identities: 'runtime:identity',
  channels: 'runtime:channels',
  channel_rules: 'runtime:filters',
  permission_policies: 'runtime:permissions',
  scheduled_jobs: 'runtime:scheduler',
  agent_sessions: 'agent',
  agent_events: 'agent',
  agent_approvals: 'agent',
}

const EXPECTED_INTRA_DOMAIN_FKS: readonly string[] = [
  'agent_approvals->agent_sessions',
  'agent_events->agent_sessions',
  'agent_sessions->agent_sessions',
  'identities->users',
]

const BIGINT_COLUMN_NAMES = new Set<string>([
  'applied_at',
  'flags',
  'deleted_at',
  'created_at',
  'updated_at',
  'bound_at',
  'run_at',
  'next_run_at',
  'last_run_at',
  'last_seq',
  'seq',
  'expires_at',
  'resolved_at',
  'last_recalled_at',
  'rev',
  'started_at',
  'ended_at',
  'first_event_at',
  'last_event_at',
  'no',
  'first_seen_at',
  'last_seen_at',
  'follow_at',
  'gift_total_fen',
  'sc_total_fen',
  'guard_total_fen',
  'viewer_no',
  'price_fen',
  'ts',
  'duration_ms',
  'requested_at',
  'last_resolved_at',
  'added_at',
  'played_ms',
  'last_used_at',
])

const CREATE_TABLE_NAME_PATTERN =
  /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))/i
const REFERENCES_TARGET_PATTERN = /\bREFERENCES\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))/gi
const PG_IDENTITY_PK_PATTERN =
  /\bBIGINT\s+GENERATED\s+BY\s+DEFAULT\s+AS\s+IDENTITY\s+PRIMARY\s+KEY\b/gi
const PG_JSONB_CAST_PATTERN = /('(?:''|[^'])*')::jsonb/gi
const PG_START_TRANSACTION_PATTERN = /^\s*(?:BEGIN|START\s+TRANSACTION\b[\s\S]*)$/i
const PG_ADVISORY_LOCK_PATTERN = /^\s*SELECT\s+pg_(?:try_)?advisory_(?:xact_)?(?:un)?lock\s*\(/i
const PG_PARAM_TOKEN_PATTERN = /\$(\d+)/g
const RETURNING_CLAUSE_PATTERN = /\bRETURNING\b/i
const SQL_FIRST_WORD_PATTERN = /^\s*([A-Za-z]+)/

interface ContractBackend {
  readonly dialect: DbDialect
  readonly kysely: SqliteConnectionHandle['kysely']
  readonly runner: MigrationRunner
  readonly recordedPgSql: readonly string[]
  readonly listTableNames: () => Promise<readonly string[]>
  readonly close: () => Promise<void>
}

interface SimulatedPgExecutionContext {
  readonly backing: SqliteConnectionHandle
  readonly int8Parser: (raw: string) => unknown
  readonly jsonbParser: (raw: string) => unknown
  readonly recordedSql: string[]
}

const activeBackends: ContractBackend[] = []

afterEach(async () => {
  for (const backend of activeBackends.splice(0)) {
    await backend.close()
  }
})

function extractForeignKeysFromDdl(statements: readonly string[]): readonly string[] {
  const discovered: string[] = []
  for (const statement of statements) {
    const stripped = stripSqlCommentsAndLiterals(statement)
    const tableMatch = CREATE_TABLE_NAME_PATTERN.exec(stripped)
    const sourceTable = (
      tableMatch?.[FIRST_CAPTURE_GROUP] ?? tableMatch?.[SECOND_CAPTURE_GROUP]
    )?.toLowerCase()
    if (!sourceTable) continue

    for (const refMatch of stripped.matchAll(REFERENCES_TARGET_PATTERN)) {
      const targetTable = (
        refMatch[FIRST_CAPTURE_GROUP] ?? refMatch[SECOND_CAPTURE_GROUP]
      )?.toLowerCase()
      if (targetTable) {
        discovered.push(`${sourceTable}->${targetTable}`)
      }
    }
  }
  return discovered.sort()
}

function bindPositionalPgParams(
  pgSql: string,
  pgParams: readonly unknown[],
): { readonly sqlText: string; readonly values: unknown[] } {
  const values: unknown[] = []
  const sqlText = pgSql.replace(PG_PARAM_TOKEN_PATTERN, (_token, positionText: string) => {
    const oneBasedIndex = Number.parseInt(positionText, DECIMAL_RADIX)
    values.push(pgParams[oneBasedIndex - 1])
    return '?'
  })
  return { sqlText, values }
}

function decodeSimulatedPgRow(
  rawRow: Record<string, unknown>,
  int8Parser: (raw: string) => unknown,
  jsonbParser: (raw: string) => unknown,
): Record<string, unknown> {
  const decoded: Record<string, unknown> = {}
  for (const [columnName, rawValue] of Object.entries(rawRow)) {
    if (rawValue === null || rawValue === undefined) {
      decoded[columnName] = rawValue
      continue
    }
    if (BIGINT_COLUMN_NAMES.has(columnName) && typeof rawValue === 'number') {
      decoded[columnName] = int8Parser(String(rawValue))
      continue
    }
    if (columnName.endsWith('_json') && typeof rawValue === 'string') {
      // Simulate PostgreSQL JSONB pretty-spaced wire output before running real OID 3802 parser.
      const pgPrettyWireJson = JSON.stringify(JSON.parse(rawValue), null, PG_PRETTY_JSON_INDENT)
      decoded[columnName] = jsonbParser(pgPrettyWireJson)
      continue
    }
    decoded[columnName] = rawValue
  }
  return decoded
}

function executeSimulatedPgStatement(
  ctx: SimulatedPgExecutionContext,
  pgSql: string,
  pgParams: readonly unknown[],
): {
  readonly command: string
  readonly rowCount: number
  readonly rows: Record<string, unknown>[]
} {
  assertPostgresCompatibleSql(pgSql)
  ctx.recordedSql.push(pgSql)

  const trimmed = pgSql.trim()
  const command = (
    SQL_FIRST_WORD_PATTERN.exec(trimmed)?.[FIRST_CAPTURE_GROUP] ?? 'SELECT'
  ).toUpperCase()
  if (PG_START_TRANSACTION_PATTERN.test(trimmed)) {
    ctx.backing.raw.exec('BEGIN')
    return { command: 'SELECT', rowCount: 0, rows: [] }
  }
  if (command === 'COMMIT' || command === 'ROLLBACK') {
    ctx.backing.raw.exec(command)
    return { command, rowCount: 0, rows: [] }
  }
  if (PG_ADVISORY_LOCK_PATTERN.test(trimmed)) {
    return { command: 'SELECT', rowCount: 1, rows: [{ pg_advisory_lock: true, acquired: true }] }
  }

  const sqliteTranslatedDdl = trimmed
    .replace(PG_IDENTITY_PK_PATTERN, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(PG_JSONB_CAST_PATTERN, '$1')
  const { sqlText, values } = bindPositionalPgParams(sqliteTranslatedDdl, pgParams)

  if (command === 'SELECT' || RETURNING_CLAUSE_PATTERN.test(sqlText)) {
    const rawRows = ctx.backing.raw.prepare(sqlText).all(...values) as Record<string, unknown>[]
    const rows = rawRows.map((row) => decodeSimulatedPgRow(row, ctx.int8Parser, ctx.jsonbParser))
    return { command, rowCount: rows.length, rows }
  }
  if (command === 'INSERT' || command === 'UPDATE' || command === 'DELETE') {
    const outcome = ctx.backing.raw.prepare(sqlText).run(...values)
    return { command, rowCount: outcome.changes, rows: [] }
  }
  ctx.backing.raw.exec(sqlText)
  return { command: 'SELECT', rowCount: 0, rows: [] }
}

function createSimulatedPgPoolFactory(
  backing: SqliteConnectionHandle,
  recordedSql: string[],
): PostgresPoolFactory {
  return (poolConfig) => {
    const typesConfig = poolConfig.types
    if (!typesConfig) {
      throw new Error('Expected buildPostgresPoolConfig to configure custom TypeOverrides')
    }
    const simCtx: SimulatedPgExecutionContext = {
      backing,
      int8Parser: typesConfig.getTypeParser(PG_OID_INT8 as never, 'text'),
      jsonbParser: typesConfig.getTypeParser(PG_OID_JSONB as never, 'text'),
      recordedSql,
    }
    const pool: PostgresPoolLike = {
      options: poolConfig,
      totalCount: SIMULATOR_POOL_TOTAL,
      idleCount: SIMULATOR_POOL_IDLE,
      waitingCount: SIMULATOR_POOL_WAITING,
      ended: false,
      async connect() {
        return {
          query: (async (sqlText: string, parameters: readonly unknown[]) =>
            executeSimulatedPgStatement(simCtx, sqlText, parameters)) as never,
          release() {},
        }
      },
      async end() {
        ;(pool as { ended: boolean }).ended = true
      },
    }
    return pool
  }
}

function listSqliteTableNames(connection: SqliteConnectionHandle): readonly string[] {
  const rows = connection.raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ readonly name: string }>
  return rows.map((row) => row.name).sort()
}

function createSimulatedPostgresBackend(): ContractBackend {
  const backing = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  const recordedSql: string[] = []
  const pgHandle: PostgresConnectionHandle = createPostgresConnection({
    connectionString: SIMULATED_PG_URL,
    poolFactory: createSimulatedPgPoolFactory(backing, recordedSql),
  })
  const backend: ContractBackend = {
    dialect: DbDialect.POSTGRES,
    kysely: pgHandle.kysely,
    runner: new MigrationRunner({ db: pgHandle.kysely, dialect: DbDialect.POSTGRES }),
    recordedPgSql: recordedSql,
    listTableNames: async () => listSqliteTableNames(backing),
    async close(): Promise<void> {
      await pgHandle.destroy()
      await backing.close()
    },
  }
  activeBackends.push(backend)
  return backend
}

function createSqliteBackend(): ContractBackend {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  const backend: ContractBackend = {
    dialect: DbDialect.SQLITE,
    kysely: connection.kysely,
    runner: new MigrationRunner({
      db: connection.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: connection.raw,
    }),
    recordedPgSql: [],
    listTableNames: async () => listSqliteTableNames(connection),
    close: () => connection.close(),
  }
  activeBackends.push(backend)
  return backend
}

function appendSearchPathToPgUrl(baseUrl: string, schemaName: string): string {
  const parsed = new URL(baseUrl)
  parsed.searchParams.set('options', `-c search_path=${schemaName}`)
  return parsed.toString()
}

async function runAdminPgSql(handle: PostgresConnectionHandle, sqlText: string): Promise<void> {
  const client = await handle.pool.connect()
  try {
    await client.query(sqlText, [])
  } finally {
    client.release()
  }
}

async function createLivePostgresBackend(pgUrl: string): Promise<ContractBackend> {
  const schemaName = `elysia_pg_contract_${randomBytes(SCHEMA_RANDOM_BYTES).toString('hex')}`
  const adminHandle = createPostgresConnection({ connectionString: pgUrl, max: 1 })
  await runAdminPgSql(adminHandle, `CREATE SCHEMA "${schemaName}"`)

  const scopedHandle = createPostgresConnection({
    connectionString: appendSearchPathToPgUrl(pgUrl, schemaName),
  })
  const backend: ContractBackend = {
    dialect: DbDialect.POSTGRES,
    kysely: scopedHandle.kysely,
    runner: new MigrationRunner({ db: scopedHandle.kysely, dialect: DbDialect.POSTGRES }),
    recordedPgSql: [],
    async listTableNames(): Promise<readonly string[]> {
      const client = await scopedHandle.pool.connect()
      try {
        const result = await client.query<{ readonly name: string }>(
          'SELECT tablename AS name FROM pg_tables WHERE schemaname = $1 ORDER BY tablename ASC',
          [schemaName],
        )
        return result.rows.map((row) => row.name)
      } finally {
        client.release()
      }
    },
    async close(): Promise<void> {
      await scopedHandle.destroy()
      await runAdminPgSql(adminHandle, `DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
      await adminHandle.destroy()
    },
  }
  activeBackends.push(backend)
  return backend
}

async function migrateAll12CoreTables(backend: ContractBackend): Promise<void> {
  const firstRunReports = await backend.runner.migrateToLatest()
  expect(firstRunReports).toHaveLength(1)
  expect(firstRunReports[0]?.scope).toBe(CORE_MIGRATION_SCOPE)
  expect(firstRunReports[0]?.applied).toEqual(['0001_init_core'])

  if (backend.dialect === DbDialect.POSTGRES) {
    expect(firstRunReports[0]?.backupPath).toBeNull()
    expect(firstRunReports[0]?.backupNotice).toContain('pg_dump')
  }

  const tableNames = await backend.listTableNames()
  expect(tableNames).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
  expect(tableNames).toEqual([...CORE_TABLE_NAMES].sort())

  const secondRunReports = await backend.runner.migrateToLatest()
  expect(secondRunReports.every((report) => report.applied.length === 0)).toBe(true)
}

async function verifyTamperAndPluginGuardrails(backend: ContractBackend): Promise<void> {
  const tamperedRunner = new MigrationRunner({
    db: backend.kysely,
    dialect: backend.dialect,
    coreMigrations: [
      { ...CORE_INIT_MIGRATION, checksumSource: `${CORE_INIT_MIGRATION.checksumSource}\n--tamper` },
    ],
  })
  await expect(tamperedRunner.runCoreMigrations()).rejects.toMatchObject({
    code: MigrationErrorCode.CHECKSUM_MISMATCH,
  })

  backend.runner.registerPluginMigrations('rogue_pg', [
    {
      version: '0001_cross_fk',
      name: 'Forbidden cross-domain FK',
      checksumSource: 'CREATE TABLE rogue_pg__x (user_id TEXT REFERENCES users(id))',
      async up(ctx) {
        await ctx.executeSql(
          'CREATE TABLE rogue_pg__x (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id))',
        )
      },
    },
  ])
  await expect(backend.runner.runPluginMigrations('rogue_pg')).rejects.toMatchObject({
    code: MigrationErrorCode.FORBIDDEN_CROSS_DOMAIN_FK,
  })
}

async function seedUserAndChannelForFlags(backend: ContractBackend): Promise<void> {
  await backend.kysely
    .insertInto('users')
    .values({
      id: 'cas-user-1',
      display_name: 'Elysia',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
  await backend.kysely
    .insertInto('channels')
    .values({
      platform: 'onebot',
      channel_id: 'group-cas',
      routing_mode: ChannelRoutingMode.SHARED,
      flags: 0,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function verifyBitwiseFlagsContract(backend: ContractBackend): Promise<void> {
  await seedUserAndChannelForFlags(backend)
  const db = backend.kysely
  const allChannelBits =
    ChannelFlag.ALLOW_SELF_MESSAGE | ChannelFlag.AMBIENT_BUFFER | ChannelFlag.MUTED

  await db
    .updateTable('users')
    .set({ flags: createBitwiseSetExpression('flags', EXPECTED_DEFAULT_USER_FLAGS_MASK) })
    .where('id', '=', 'cas-user-1')
    .execute()
  await db
    .updateTable('channels')
    .set({ flags: createBitwiseSetExpression('flags', allChannelBits) })
    .where('platform', '=', 'onebot')
    .where('channel_id', '=', 'group-cas')
    .execute()
  await db
    .updateTable('channels')
    .set({ flags: createBitwiseClearExpression('flags', ChannelFlag.AMBIENT_BUFFER) })
    .where('platform', '=', 'onebot')
    .where('channel_id', '=', 'group-cas')
    .execute()

  const userRow = await db
    .selectFrom('users')
    .select(['flags'])
    .where('id', '=', 'cas-user-1')
    .executeTakeFirstOrThrow()
  const channelRow = await db
    .selectFrom('channels')
    .select(['flags'])
    .where('platform', '=', 'onebot')
    .where('channel_id', '=', 'group-cas')
    .executeTakeFirstOrThrow()
  expect(userRow.flags).toBe(EXPECTED_DEFAULT_USER_FLAGS_MASK)
  expect(channelRow.flags).toBe(EXPECTED_BITWISE_FINAL_MASK)
}

async function seedPendingApproval(backend: ContractBackend): Promise<void> {
  const db = backend.kysely
  await db
    .insertInto('agent_sessions')
    .values({
      id: 'sess-cas-1',
      conversation_key: 'onebot:bot1:group:group-cas',
      platform: 'onebot',
      bot_id: 'bot1',
      channel_id: 'group-cas',
      owner_user_id: 'cas-user-1',
      model_id: 'openai/gpt-4.1',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
  await db
    .insertInto('agent_approvals')
    .values({
      id: 'appr-cas-1',
      session_id: 'sess-cas-1',
      turn_id: 'turn-1',
      tool_call_id: 'call-1',
      tool_name: 'shell.exec',
      normalized_args_json: encodeJsonbParameter({ cmd: 'ls', cwd: '/workspace' }),
      risk_level: ApprovalRiskLevel.HIGH,
      status: ApprovalStatus.PENDING,
      expires_at: APPROVAL_EXPIRES_AT_MS,
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function verifyApprovalCasContract(backend: ContractBackend): Promise<void> {
  await seedPendingApproval(backend)
  const db = backend.kysely
  const attemptResolve = (nextStatus: ApprovalStatus, resolver: string) =>
    db
      .updateTable('agent_approvals')
      .set({
        status: nextStatus,
        resolved_by_user_id: resolver,
        resolution_json: encodeJsonbParameter({ reason: resolver }),
        resolved_at: FIXED_TIMESTAMP_MS + 1,
      })
      .where('id', '=', 'appr-cas-1')
      .where('status', '=', ApprovalStatus.PENDING)
      .where('expires_at', '>', FIXED_TIMESTAMP_MS)
      .executeTakeFirst()

  const [winA, winB] = await Promise.all([
    attemptResolve(ApprovalStatus.APPROVED, 'admin-a'),
    attemptResolve(ApprovalStatus.REJECTED, 'admin-b'),
  ])
  expect(Number(winA.numUpdatedRows) + Number(winB.numUpdatedRows)).toBe(1)
}

async function verifyScheduledJobCasContract(backend: ContractBackend): Promise<void> {
  const db = backend.kysely
  await db
    .insertInto('scheduled_jobs')
    .values({
      id: 'job-cas-1',
      name: 'morning-ping',
      plugin_id: 'core',
      schedule_type: ScheduleType.ONCE,
      cron_expr: null,
      run_at: FIXED_TIMESTAMP_MS,
      target_json: encodeJsonbParameter({ platform: 'onebot', channelId: 'group-cas' }),
      payload_json: encodeJsonbParameter({ text: 'good morning' }),
      status: ScheduledJobStatus.ACTIVE,
      next_run_at: FIXED_TIMESTAMP_MS,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  const attemptClaim = () =>
    db
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.RUNNING,
        last_run_at: FIXED_TIMESTAMP_MS + 1,
        updated_at: FIXED_TIMESTAMP_MS + 1,
      })
      .where('id', '=', 'job-cas-1')
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', '<=', FIXED_TIMESTAMP_MS + 1)
      .executeTakeFirst()

  const [winA, winB] = await Promise.all([attemptClaim(), attemptClaim()])
  expect(Number(winA.numUpdatedRows) + Number(winB.numUpdatedRows)).toBe(1)
}

async function seedCoreRulesAndPolicies(
  backend: ContractBackend,
  complexFilter: Readonly<Record<string, unknown>>,
): Promise<void> {
  const db = backend.kysely
  await db
    .insertInto('channel_rules')
    .values({
      id: 'rule-rt-1',
      scope_type: ScopeType.GLOBAL,
      scope_id: '*',
      plugin_id: 'bililive',
      filter_json: encodeJsonbParameter(complexFilter),
      updated_at: Number.MAX_SAFE_INTEGER,
    })
    .execute()
  await db
    .insertInto('permission_policies')
    .values({
      id: 'perm-rt-1',
      subject_type: PolicySubjectType.USER,
      subject_id: 'cas-user-1',
      scope_type: ScopeType.GLOBAL,
      scope_id: '*',
      capability: 'tool:shell.exec',
      effect: PolicyEffect.ALLOW,
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function seedCoreAgentAndAuditRows(
  backend: ContractBackend,
  eventPayload: Readonly<Record<string, unknown>>,
): Promise<void> {
  const db = backend.kysely
  await db
    .insertInto('agent_events')
    .values({
      session_id: 'sess-cas-1',
      seq: 1,
      turn_id: 'turn-1',
      step_id: 'step-1',
      type: 'tool.result',
      surface: EventSurface.APPEND,
      ignorable: 0,
      payload_json: encodeJsonbParameter(eventPayload),
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
  await db
    .insertInto('config_revisions')
    .values({
      rev: 1,
      actor: 'cli:contract',
      summary: 'Dual-DB contract check',
      patch_json: encodeJsonbParameter([
        { op: 'replace', path: '/runtime/defaultLocale', value: 'en-US' },
      ]),
      snapshot_hash: '0'.repeat(SHA256_HEX_LENGTH),
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function verifyInt8AndJsonbRoundTrip(backend: ContractBackend): Promise<void> {
  const complexFilter = {
    op: 'and',
    children: [{ field: 'platform', op: 'eq', value: 'onebot' }],
  }
  const eventPayload = {
    type: 'tool.result',
    tokens: { input: SAMPLE_TOKEN_INPUT, output: SAMPLE_TOKEN_OUTPUT },
    nested: ['alpha', 'beta'],
  }
  await seedCoreRulesAndPolicies(backend, complexFilter)
  await seedCoreAgentAndAuditRows(backend, eventPayload)

  const ruleRow = await backend.kysely
    .selectFrom('channel_rules')
    .select(['filter_json', 'updated_at'])
    .where('id', '=', 'rule-rt-1')
    .executeTakeFirstOrThrow()
  expect(typeof ruleRow.filter_json).toBe('string')
  expect(JSON.parse(ruleRow.filter_json)).toEqual(complexFilter)
  expect(decodeJsonbColumn(ruleRow.filter_json)).toEqual(complexFilter)
  expect(ruleRow.updated_at).toBe(Number.MAX_SAFE_INTEGER)
  expect(Number.isSafeInteger(ruleRow.updated_at)).toBe(true)

  const eventRow = await backend.kysely
    .selectFrom('agent_events')
    .select(['seq', 'payload_json', 'created_at'])
    .where('session_id', '=', 'sess-cas-1')
    .where('seq', '=', 1)
    .executeTakeFirstOrThrow()
  expect(typeof eventRow.payload_json).toBe('string')
  expect(decodeJsonbColumn(eventRow.payload_json)).toEqual(eventPayload)
  expect(eventRow.created_at).toBe(FIXED_TIMESTAMP_MS)
}

async function verifyChannelsOnConflictIdempotency(backend: ContractBackend): Promise<void> {
  const insertChannelOnce = () =>
    backend.kysely
      .insertInto('channels')
      .values({
        platform: 'mock',
        channel_id: 'ch-conflict-idempotent',
        routing_mode: ChannelRoutingMode.SHARED,
        flags: 0,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()

  expect(Number((await insertChannelOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(1)
  expect(Number((await insertChannelOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(0)
}

async function verifyPostgresSqlGuardAttacks(backend: ContractBackend): Promise<void> {
  if (backend.dialect !== DbDialect.POSTGRES) return
  const runner = new MigrationRunner({ db: backend.kysely, dialect: DbDialect.POSTGRES })
  const pgAttackPayloads = [
    'INSERT INTO rss__pg_guard SELECT (ARRAY[(SELECT id FROM users LIMIT 1)])[1]',
    "SELECT setval('users_id_seq', 1)",
    'ALTER TABLE rss__pg_guard OWNER TO postgres',
  ]
  for (let i = 0; i < pgAttackPayloads.length; i += 1) {
    const sqlText = pgAttackPayloads[i] ?? ''
    const pluginName = `pgatk${String(i)}`
    runner.registerPluginMigrations(pluginName, [
      {
        version: '0001_attack',
        name: `PG guard attack #${String(i)}`,
        checksumSource: sqlText,
        async up(ctx) {
          await ctx.executeSql(sqlText.replaceAll('rss__pg_guard', `${pluginName}__t`))
        },
      },
    ])
    await expect(runner.runPluginMigrations(pluginName)).rejects.toMatchObject({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    })
  }
}

async function runFull11TableCoreContractSuite(backend: ContractBackend): Promise<void> {
  await migrateAll12CoreTables(backend)
  await verifyTamperAndPluginGuardrails(backend)
  await verifyPostgresSqlGuardAttacks(backend)
  await verifyBitwiseFlagsContract(backend)
  await verifyChannelsOnConflictIdempotency(backend)
  await verifyApprovalCasContract(backend)
  await verifyScheduledJobCasContract(backend)
  await verifyInt8AndJsonbRoundTrip(backend)
}

async function verifyPgInt8WireOverflowRejects(): Promise<void> {
  let overflowError: unknown
  const overflowHandle = createPostgresConnection({
    connectionString: SIMULATED_PG_URL,
    poolFactory(poolConfig) {
      const int8Parser = poolConfig.types?.getTypeParser(PG_OID_INT8 as never, 'text')
      return {
        options: poolConfig,
        totalCount: 1,
        idleCount: 1,
        waitingCount: 0,
        async connect() {
          return {
            query: (async () => ({
              command: 'SELECT',
              rowCount: 1,
              rows: [{ rev: int8Parser?.(OVERFLOW_INT8_WIRE_VALUE) }],
            })) as never,
            release() {},
          }
        },
        async end() {},
      }
    },
  })
  try {
    await overflowHandle.kysely.selectFrom('config_revisions').select(['rev']).execute()
  } catch (error) {
    overflowError = error
  } finally {
    await overflowHandle.destroy()
  }
  expect(ElysiaError.is(overflowError)).toBe(true)
  expect((overflowError as ElysiaError).code).toBe(PostgresErrorCode.INT8_OUT_OF_SAFE_RANGE)
}

describe('11-Table Core Dual-DB Schema DDL & Cross-Domain FK Invariants', () => {
  it('verifies all 11 core tables generate valid PG 16 DDL with zero SQLite-only leaks', () => {
    expect(CORE_TABLE_NAMES).toHaveLength(EXPECTED_CORE_TABLE_COUNT)

    const allPgDdl: string[] = [...buildCoreDdlStatements(DbDialect.POSTGRES)]
    for (const statement of allPgDdl) {
      expect(() => assertPostgresCompatibleSql(statement)).not.toThrow()
    }

    const joinedPgDdl = allPgDdl.join('\n')
    expect(joinedPgDdl).toContain('JSONB')
    expect(joinedPgDdl).toContain('::jsonb')
    expect(joinedPgDdl).toContain('BIGINT')
    expect(joinedPgDdl).not.toMatch(/\bAUTOINCREMENT\b/i)
    expect(joinedPgDdl).not.toMatch(/\bINSERT\s+OR\s+IGNORE\b/i)
  })

  it('proves zero cross-writer-domain physical foreign keys across all 11 core tables in both dialects', () => {
    for (const dialect of [DbDialect.SQLITE, DbDialect.POSTGRES]) {
      const statements: string[] = [...buildCoreDdlStatements(dialect)]
      const foreignKeys = extractForeignKeysFromDdl(statements)
      expect(foreignKeys).toEqual(EXPECTED_INTRA_DOMAIN_FKS)

      for (const edge of foreignKeys) {
        const [sourceTable, targetTable] = edge.split('->')
        expect(sourceTable).toBeDefined()
        expect(targetTable).toBeDefined()
        expect(WRITER_DOMAIN_BY_TABLE[sourceTable as string]).toBe(
          WRITER_DOMAIN_BY_TABLE[targetTable as string],
        )
      }
    }
  })
})

describe('Dual-Database Execution Contract (SQLite + PostgreSQL 16)', () => {
  it('runs the full 11-table core migration, CAS, bitwise, and INT8/JSONB suite on SQLite', async () => {
    const backend = createSqliteBackend()
    await runFull11TableCoreContractSuite(backend)
  })

  it('runs the full 11-table core migration, CAS, bitwise, and INT8/JSONB suite on PostgreSQL 16 simulator', async () => {
    const backend = createSimulatedPostgresBackend()
    await runFull11TableCoreContractSuite(backend)

    expect(backend.recordedPgSql.some((stmt) => stmt.includes('$1'))).toBe(true)
    expect(backend.recordedPgSql.some((stmt) => /ON CONFLICT/i.test(stmt))).toBe(true)
    for (const stmt of backend.recordedPgSql) {
      expect(() => assertPostgresCompatibleSql(stmt)).not.toThrow()
    }
    await verifyPgInt8WireOverflowRejects()
  })

  const livePgUrl = process.env.ELYSIA_TEST_PG_URL?.trim()
  const runLivePgTest = livePgUrl && livePgUrl.length > 0 ? it : it.skip

  runLivePgTest(
    'runs the exact same 11-table core contract suite directly against live PostgreSQL 16 (ELYSIA_TEST_PG_URL)',
    async () => {
      const backend = await createLivePostgresBackend(livePgUrl as string)
      await runFull11TableCoreContractSuite(backend)
    },
  )
})
