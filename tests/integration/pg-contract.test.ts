/**
 * Dual-database contract test suite verifying all 12 core tables + all 11 official VTuber
 * plugin tables (23 tables total) across SQLite 3.45+ and PostgreSQL 16+.
 *
 * Always verifies:
 * - Zero SQLite-exclusive syntax leakage in PG 16 DDL & DML (`AUTOINCREMENT`, `INSERT OR IGNORE`, etc.)
 * - Zero cross-writer-domain physical foreign keys across all 23 tables
 * - Full 23-table migrations, idempotent re-run, SHA-256 tamper detection, and plugin guardrails
 * - Concurrent CAS updates (`agent_approvals` & `scheduled_jobs`), atomic bitwise flags,
 *   and `INT8` / `JSONB` round-trip parity (plus overflow rejection)
 *
 * When `ELYSIA_TEST_PG_URL` is set, executes the exact same 23-table contract suite directly
 * against the live PostgreSQL 16+ server in an isolated temporary schema.
 */

import { randomBytes } from 'node:crypto'
import {
  asBililiveDb,
  BILILIVE_MIGRATIONS,
  BILILIVE_PLUGIN_SHORT_NAME,
  BILILIVE_TABLE_NAMES,
  BililiveCloseReason,
  buildBililiveDdlStatements,
} from '@elysia-ai/adapter-bililive'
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
  MemoryNamespaceType,
  MigrationErrorCode,
  MigrationRunner,
  PG_OID_INT8,
  PG_OID_JSONB,
  type PluginMigrationDefinition,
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
import {
  asJukeboxDb,
  buildJukeboxDdlStatements,
  JUKEBOX_MIGRATIONS,
  JUKEBOX_PLUGIN_SHORT_NAME,
  JUKEBOX_TABLE_NAMES,
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPlayStatus,
  JukeboxQueueItemState,
  MusicSourceKind,
} from '@elysia-ai/plugin-jukebox'
import {
  asLiveStudioDb,
  buildLiveStudioDdlStatements,
  InstantRuleEventType,
  LIVE_STUDIO_MIGRATIONS,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  LIVE_STUDIO_TABLE_NAMES,
} from '@elysia-ai/plugin-live-studio'
import {
  asTtsDb,
  buildTtsDdlStatements,
  TTS_MIGRATIONS,
  TTS_PLUGIN_SHORT_NAME,
  TTS_TABLE_NAMES,
  TtsAudioFormat,
  TtsChannelKind,
} from '@elysia-ai/plugin-tts'
import { afterEach, describe, expect, it } from 'vitest'

const EXPECTED_CORE_TABLE_COUNT = 12
const EXPECTED_PLUGIN_TABLE_COUNT = 11
const EXPECTED_TOTAL_TABLE_COUNT = EXPECTED_CORE_TABLE_COUNT + EXPECTED_PLUGIN_TABLE_COUNT
const SIMULATED_PG_URL = 'postgres://contract_user:contractSecret99@localhost:5432/elysia_contract'
const FIXED_TIMESTAMP_MS = 1_765_173_600_123
const APPROVAL_EXPIRES_AT_MS = 1_765_174_200_123
const OVERFLOW_INT8_WIRE_VALUE = '9007199254740992'
const EXPECTED_BITWISE_FINAL_MASK = 0b101
const EXPECTED_DEFAULT_USER_FLAGS_MASK = UserFlag.BANNED | UserFlag.BETA_TESTER
const EXPECTED_PLUGIN_SCOPE_COUNT = 4
const EXPECTED_TOTAL_MIGRATION_SCOPES = EXPECTED_PLUGIN_SCOPE_COUNT + 1
const SCHEMA_RANDOM_BYTES = 6
const SIMULATOR_POOL_TOTAL = 4
const SIMULATOR_POOL_IDLE = 3
const SIMULATOR_POOL_WAITING = 0
const SAMPLE_DURATION_MS = 215_000
const SAMPLE_PRICE_FEN = 19_800
const SAMPLE_PEAK_ONLINE = 320
const SAMPLE_PRIORITY = 50
const SAMPLE_TOKEN_INPUT = 420
const SAMPLE_TOKEN_OUTPUT = 128
const SAMPLE_DANMAKU_COUNT = 12
const SAMPLE_OVERLAY_FONT_SIZE = 18
const SHA256_HEX_LENGTH = 64
const DECIMAL_RADIX = 10
const PG_PRETTY_JSON_INDENT = 2
const FIRST_CAPTURE_GROUP = 1
const SECOND_CAPTURE_GROUP = 2
const TTS_SECRET_PLACEHOLDER = `${'$'}{secret:tts.main}`

const ALL_23_TABLE_NAMES: readonly string[] = [
  ...CORE_TABLE_NAMES,
  ...BILILIVE_TABLE_NAMES,
  ...JUKEBOX_TABLE_NAMES,
  ...TTS_TABLE_NAMES,
  ...LIVE_STUDIO_TABLE_NAMES,
]

const PLUGIN_MIGRATION_SUITES: ReadonlyArray<{
  readonly shortName: string
  readonly tableNames: readonly string[]
  readonly migrations: readonly PluginMigrationDefinition[]
  readonly buildDdl: (dialect: DbDialect) => readonly string[]
}> = [
  {
    shortName: BILILIVE_PLUGIN_SHORT_NAME,
    tableNames: BILILIVE_TABLE_NAMES,
    migrations: BILILIVE_MIGRATIONS,
    buildDdl: buildBililiveDdlStatements,
  },
  {
    shortName: JUKEBOX_PLUGIN_SHORT_NAME,
    tableNames: JUKEBOX_TABLE_NAMES,
    migrations: JUKEBOX_MIGRATIONS,
    buildDdl: buildJukeboxDdlStatements,
  },
  {
    shortName: TTS_PLUGIN_SHORT_NAME,
    tableNames: TTS_TABLE_NAMES,
    migrations: TTS_MIGRATIONS,
    buildDdl: buildTtsDdlStatements,
  },
  {
    shortName: LIVE_STUDIO_PLUGIN_SHORT_NAME,
    tableNames: LIVE_STUDIO_TABLE_NAMES,
    migrations: LIVE_STUDIO_MIGRATIONS,
    buildDdl: buildLiveStudioDdlStatements,
  },
]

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
  agent_memories: 'agent',
  bililive__sessions: 'plugin:bililive',
  bililive__viewer_stats: 'plugin:bililive',
  bililive__event_log: 'plugin:bililive',
  jukebox__queue: 'plugin:jukebox',
  jukebox__playlists: 'plugin:jukebox',
  jukebox__playlist_items: 'plugin:jukebox',
  jukebox__play_history: 'plugin:jukebox',
  jukebox__blocks: 'plugin:jukebox',
  tts__channels: 'plugin:tts',
  live_studio__instant_rules: 'plugin:live_studio',
  live_studio__overlay_tokens: 'plugin:live_studio',
}

const EXPECTED_INTRA_DOMAIN_FKS: readonly string[] = [
  'agent_approvals->agent_sessions',
  'agent_events->agent_sessions',
  'agent_sessions->agent_sessions',
  'bililive__event_log->bililive__sessions',
  'identities->users',
  'jukebox__playlist_items->jukebox__playlists',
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

async function migrateAll23Tables(backend: ContractBackend): Promise<void> {
  for (const suite of PLUGIN_MIGRATION_SUITES) {
    backend.runner.registerPluginMigrations(suite.shortName, suite.migrations)
  }
  const firstRunReports = await backend.runner.migrateToLatest()
  expect(firstRunReports).toHaveLength(EXPECTED_TOTAL_MIGRATION_SCOPES)
  expect(firstRunReports[0]?.scope).toBe(CORE_MIGRATION_SCOPE)
  expect(firstRunReports[0]?.applied).toEqual(['0001_init_core'])

  if (backend.dialect === DbDialect.POSTGRES) {
    expect(firstRunReports[0]?.backupPath).toBeNull()
    expect(firstRunReports[0]?.backupNotice).toContain('pg_dump')
  }

  const tableNames = await backend.listTableNames()
  expect(tableNames).toHaveLength(EXPECTED_TOTAL_TABLE_COUNT)
  expect(tableNames).toEqual([...ALL_23_TABLE_NAMES].sort())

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
    .insertInto('agent_memories')
    .values({
      id: 'mem-rt-1',
      namespace_type: MemoryNamespaceType.USER,
      namespace_id: 'cas-user-1',
      title: 'Dialect Parity',
      content: 'Both SQLite and PostgreSQL preserve INT8 and JSONB.',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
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
  expect(ruleRow.filter_json).toBe(encodeJsonbParameter(complexFilter))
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

async function seedBililiveSession(backend: ContractBackend): Promise<void> {
  await asBililiveDb(backend.kysely)
    .insertInto('bililive__sessions')
    .values({
      id: 'live-sess-1',
      room_id: '21452505',
      started_at: FIXED_TIMESTAMP_MS,
      ended_at: null,
      title: 'PG 16 Contract Stream',
      area_name: 'VTuber',
      first_event_at: FIXED_TIMESTAMP_MS,
      last_event_at: FIXED_TIMESTAMP_MS,
      peak_online: SAMPLE_PEAK_ONLINE,
      stats_json: encodeJsonbParameter({ danmaku: SAMPLE_DANMAKU_COUNT }),
      close_reason: BililiveCloseReason.MANUAL,
    })
    .execute()
}

async function seedBililiveSessionAndViewer(backend: ContractBackend): Promise<number> {
  await seedBililiveSession(backend)
  const bililiveDb = asBililiveDb(backend.kysely)
  await bililiveDb
    .insertInto('bililive__viewer_stats')
    .values({
      room_id: '21452505',
      user_id: 'cas-user-1',
      last_name: 'ViewerOne',
      avatar_url: null,
      is_anchor: 0,
      is_admin: 0,
      guard_level: 0,
      top_guard_level: 0,
      medal_name: null,
      medal_level: null,
      medal_wearing: 0,
      first_seen_at: FIXED_TIMESTAMP_MS,
      last_seen_at: FIXED_TIMESTAMP_MS,
      follow_at: null,
      danmaku_count: 1,
      gift_count: 1,
      gift_total_fen: SAMPLE_PRICE_FEN,
      sc_count: 0,
      sc_total_fen: 0,
      guard_count: 0,
      guard_total_fen: 0,
      like_count: 0,
      share_count: 0,
      enter_count: 1,
      flag: 'normal',
      note: '',
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  const viewerRow = await bililiveDb
    .selectFrom('bililive__viewer_stats')
    .select(['no', 'gift_total_fen'])
    .where('room_id', '=', '21452505')
    .where('user_id', '=', 'cas-user-1')
    .executeTakeFirstOrThrow()
  expect(viewerRow.no).toBeGreaterThanOrEqual(1)
  expect(viewerRow.gift_total_fen).toBe(SAMPLE_PRICE_FEN)
  return viewerRow.no
}

async function verifyBililiveTablesRoundTrip(backend: ContractBackend): Promise<number> {
  const viewerNo = await seedBililiveSessionAndViewer(backend)
  const bililiveDb = asBililiveDb(backend.kysely)
  const insertEventOnce = () =>
    bililiveDb
      .insertInto('bililive__event_log')
      .values({
        id: 'evt-1',
        room_id: '21452505',
        session_id: 'live-sess-1',
        event_type: 'danmaku',
        dedupe_key: 'dedupe-1',
        user_id: 'cas-user-1',
        viewer_no: viewerNo,
        user_name: 'ViewerOne',
        is_admin: 0,
        is_anchor: 0,
        guard_level: 0,
        medal_wearing: 0,
        content_text: 'hello pg16',
        price_fen: 0,
        payload_json: encodeJsonbParameter({ text: 'hello pg16' }),
        ts: FIXED_TIMESTAMP_MS,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()

  expect(Number((await insertEventOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(1)
  expect(Number((await insertEventOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(0)
  return viewerNo
}

async function verifyJukeboxPlaylistTables(backend: ContractBackend): Promise<void> {
  const jukeboxDb = asJukeboxDb(backend.kysely)
  await jukeboxDb
    .insertInto('jukebox__playlists')
    .values({
      id: 'pl-1',
      name: 'Idle Loop',
      kind: JukeboxPlaylistKind.IDLE,
      enabled: 1,
      loop_mode: JukeboxPlaylistLoopMode.CYCLE,
      sort_order: 0,
      source: 'local',
      ref: 'default',
      item_count: 1,
      last_resolved_at: FIXED_TIMESTAMP_MS,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
  await jukeboxDb
    .insertInto('jukebox__playlist_items')
    .values({
      id: 'pli-1',
      playlist_id: 'pl-1',
      position: 0,
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      added_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function verifyJukeboxQueueAndBlocks(
  backend: ContractBackend,
  viewerNo: number,
): Promise<void> {
  const jukeboxDb = asJukeboxDb(backend.kysely)
  await jukeboxDb
    .insertInto('jukebox__queue')
    .values({
      id: 'q-1',
      position: 0,
      priority: SAMPLE_PRIORITY,
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      user_id: 'cas-user-1',
      viewer_no: viewerNo,
      user_name: 'ViewerOne',
      requested_at: FIXED_TIMESTAMP_MS,
      is_idle: 0,
      state: JukeboxQueueItemState.PENDING,
    })
    .execute()
  await jukeboxDb
    .insertInto('jukebox__blocks')
    .values({
      id: 'blk-1',
      source: 'local',
      song_id: 'blocked-track',
      pattern: '',
      target: JukeboxBlockTarget.SONG,
      match_mode: JukeboxBlockMatchMode.EXACT,
      enabled: 1,
      reason: 'contract-test',
      created_by: 'admin',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function verifyJukeboxPlayHistory(backend: ContractBackend, viewerNo: number): Promise<void> {
  await asJukeboxDb(backend.kysely)
    .insertInto('jukebox__play_history')
    .values({
      id: 'hist-1',
      queue_item_id: 'q-1',
      live_session_id: 'live-sess-1',
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      user_id: 'cas-user-1',
      viewer_no: viewerNo,
      user_name: 'ViewerOne',
      is_idle: 0,
      requested_at: FIXED_TIMESTAMP_MS,
      started_at: FIXED_TIMESTAMP_MS,
      ended_at: FIXED_TIMESTAMP_MS + SAMPLE_DURATION_MS,
      played_ms: SAMPLE_DURATION_MS,
      status: JukeboxPlayStatus.COMPLETED,
      reason: '',
    })
    .execute()
}

async function verifyTtsAndLiveStudioTables(backend: ContractBackend): Promise<void> {
  const ttsDb = asTtsDb(backend.kysely)
  await ttsDb
    .insertInto('tts__channels')
    .values({
      id: 'tts-1',
      name: 'Main Voice',
      kind: TtsChannelKind.OPENAI_SPEECH,
      endpoint: 'https://api.openai.com/v1/audio/speech',
      format: TtsAudioFormat.WAV,
      enabled: 1,
      config_json: encodeJsonbParameter({ apiKey: TTS_SECRET_PLACEHOLDER }),
      revision: 1,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  const studioDb = asLiveStudioDb(backend.kysely)
  await studioDb
    .insertInto('live_studio__instant_rules')
    .values({
      id: 'ir-1',
      name: 'Gift Thanks',
      enabled: 1,
      priority: SAMPLE_PRIORITY,
      event_type: InstantRuleEventType.GIFT,
      match_json: encodeJsonbParameter({ minPriceFen: SAMPLE_PRICE_FEN }),
      actions_json: encodeJsonbParameter({ danmakuTemplate: 'Thank you!' }),
      global_cooldown_ms: 0,
      user_cooldown_ms: 0,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
  await studioDb
    .insertInto('live_studio__overlay_tokens')
    .values({
      id: 'otk-id-1',
      label: 'OBS Main',
      token_hash: 'f'.repeat(SHA256_HEX_LENGTH),
      views_json: encodeJsonbParameter(['danmaku', 'subtitle']),
      style_json: encodeJsonbParameter({ fontSize: SAMPLE_OVERLAY_FONT_SIZE }),
      revoked: 0,
      expires_at: null,
      last_used_at: null,
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

async function runFull23TableContractSuite(backend: ContractBackend): Promise<void> {
  await migrateAll23Tables(backend)
  await verifyTamperAndPluginGuardrails(backend)
  await verifyBitwiseFlagsContract(backend)
  await verifyApprovalCasContract(backend)
  await verifyScheduledJobCasContract(backend)
  await verifyInt8AndJsonbRoundTrip(backend)
  const viewerNo = await verifyBililiveTablesRoundTrip(backend)
  await verifyJukeboxPlaylistTables(backend)
  await verifyJukeboxQueueAndBlocks(backend, viewerNo)
  await verifyJukeboxPlayHistory(backend, viewerNo)
  await verifyTtsAndLiveStudioTables(backend)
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

describe('23-Table Dual-DB Schema DDL & Cross-Domain FK Invariants', () => {
  it('verifies all 12 core + 11 plugin tables generate valid PG 16 DDL with zero SQLite-only leaks', () => {
    expect(CORE_TABLE_NAMES).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    const pluginTableCount = PLUGIN_MIGRATION_SUITES.reduce(
      (sum, suite) => sum + suite.tableNames.length,
      0,
    )
    expect(pluginTableCount).toBe(EXPECTED_PLUGIN_TABLE_COUNT)
    expect(new Set(ALL_23_TABLE_NAMES).size).toBe(EXPECTED_TOTAL_TABLE_COUNT)

    const allPgDdl: string[] = [...buildCoreDdlStatements(DbDialect.POSTGRES)]
    for (const suite of PLUGIN_MIGRATION_SUITES) {
      allPgDdl.push(...suite.buildDdl(DbDialect.POSTGRES))
    }

    for (const statement of allPgDdl) {
      expect(() => assertPostgresCompatibleSql(statement)).not.toThrow()
    }

    const joinedPgDdl = allPgDdl.join('\n')
    expect(joinedPgDdl).toContain('BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
    expect(joinedPgDdl).toContain('JSONB')
    expect(joinedPgDdl).toContain('::jsonb')
    expect(joinedPgDdl).toContain('DOUBLE PRECISION')
    expect(joinedPgDdl).toContain('SMALLINT')
    expect(joinedPgDdl).not.toMatch(/\bAUTOINCREMENT\b/i)
    expect(joinedPgDdl).not.toMatch(/\bINSERT\s+OR\s+IGNORE\b/i)
  })

  it('proves zero cross-writer-domain physical foreign keys across all 23 tables in both dialects', () => {
    for (const dialect of [DbDialect.SQLITE, DbDialect.POSTGRES]) {
      const statements: string[] = [...buildCoreDdlStatements(dialect)]
      for (const suite of PLUGIN_MIGRATION_SUITES) {
        statements.push(...suite.buildDdl(dialect))
      }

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
  it('runs the full 23-table migration, CAS, bitwise, and INT8/JSONB suite on SQLite', async () => {
    const backend = createSqliteBackend()
    await runFull23TableContractSuite(backend)
  })

  it('runs the full 23-table migration, CAS, bitwise, and INT8/JSONB suite on PostgreSQL 16 simulator', async () => {
    const backend = createSimulatedPostgresBackend()
    await runFull23TableContractSuite(backend)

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
    'runs the exact same 23-table contract suite directly against live PostgreSQL 16 (ELYSIA_TEST_PG_URL)',
    async () => {
      const backend = await createLivePostgresBackend(livePgUrl as string)
      await runFull23TableContractSuite(backend)
    },
  )
})
