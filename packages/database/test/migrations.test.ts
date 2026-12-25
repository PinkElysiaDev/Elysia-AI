import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { type Kysely, sql } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSqliteConnection,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '../src/dialects/sqlite.ts'
import { buildCoreDdlStatements, CORE_INIT_MIGRATION } from '../src/migrations/0001_init_core.ts'
import {
  assertPluginIndexName,
  assertPluginSqlAllowed,
  assertPluginTableName,
  assertValidPluginShortName,
  CORE_MIGRATION_SCOPE,
  computeMigrationChecksum,
  DEFAULT_MAX_BACKUP_FILES,
  MigrationRunner,
} from '../src/migrations/runner.ts'
import {
  DbDialect,
  type MigrationDefinition,
  MigrationError,
  MigrationErrorCode,
  type PluginMigrationDefinition,
} from '../src/migrations/types.ts'
import {
  ApprovalRiskLevel,
  ApprovalStatus,
  ChannelRoutingMode,
  ChannelType,
  CORE_TABLE_NAMES,
  type DatabaseSchema,
  EventSurface,
  IdentityRebindFailureStatus,
  PolicyEffect,
  PolicySubjectType,
  ScheduledJobStatus,
  ScheduleType,
  ScopeType,
} from '../src/schema.ts'

const TEMP_DIR_PREFIX = 'elysia-db-migrations-'
const DB_FILENAME = 'elysia.db'
const EXPECTED_CORE_TABLE_COUNT = 12
const EXPECTED_CORE_INDEX_COUNT = 25
const EXPECTED_DEFAULT_USER_LEVEL = 10
const EXPECTED_DEFAULT_POLICY_PRIORITY = 100
const EXPECTED_DEFAULT_FILTER_JSON = '{"op":"and","children":[]}'
const EXPECTED_DEFAULT_TOKEN_USAGE_JSON = '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}'
const SECOND_MIGRATION_NUMBER = 2
const TOTAL_ROLLING_MIGRATIONS = 12
const VERSION_PAD_LENGTH = 4
const TOO_LONG_PLUGIN_NAME_LENGTH = 33
const FIXED_TIMESTAMP_MS = 1_765_173_600_000
const FIXED_EXPIRES_AT_MS = 1_765_174_200_000
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_CONFLICT = 409
const INVALID_NEGATIVE_LEVEL = -1
const INVALID_INT_BOOL = 2
const MIN_VALID_SEQ = 1
const INVALID_ZERO_SEQ = 0
const INVALID_MAX_BACKUPS = 0
const LOCK_HOLD_DELAY_MS = 50
const EXTERNAL_LOCK_RELEASE_MS = 70
const STALE_LOCK_AGE_MS = 120_000
const SHORT_STALE_TIMEOUT_MS = 40
const SHORT_BUSY_TIMEOUT_MS = 60
const LONG_STALE_TIMEOUT_MS = 60_000
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const FROZEN_BACKUP_ISO = '2026-12-09T18:32:45.123Z'
const TRANSIENT_EPERM_FAILURES = 2
const STALE_LOCK_PID = 999_999
const FS_OPEN_EXCLUSIVE_FLAG = 'wx'
const FS_ERROR_EPERM = 'EPERM'
const FS_ERROR_EACCES = 'EACCES'

const EXPECTED_CORE_INDEX_NAMES = [
  'idx_schema_migrations_applied',
  'idx_users_active_level',
  'idx_users_deleted_at',
  'idx_identities_user_id',
  'idx_identity_rebind_pending_unique',
  'idx_identity_rebind_status_updated',
  'idx_channels_guild',
  'idx_channels_primary_bot',
  'idx_channels_routing_updated',
  'idx_perm_subject_scope',
  'idx_perm_capability_priority',
  'idx_scheduled_jobs_due',
  'idx_scheduled_jobs_plugin',
  'idx_scheduled_jobs_running_lease',
  'idx_agent_sessions_conv_updated',
  'idx_agent_sessions_owner',
  'idx_agent_sessions_parent',
  'idx_agent_sessions_status_updated',
  'idx_agent_sessions_platform_updated',
  'idx_agent_events_turn',
  'idx_agent_events_replace_anchor',
  'idx_agent_events_session_type',
  'idx_agent_approvals_status_expires',
  'idx_agent_approvals_session',
  'idx_agent_approvals_session_pending',
] as const

const openConnections: SqliteConnectionHandle[] = []
const createdTempDirs: string[] = []

afterEach(async () => {
  for (const connection of openConnections.splice(0)) {
    await connection.close()
  }
  for (const dirPath of createdTempDirs.splice(0)) {
    fs.rmSync(dirPath, { recursive: true, force: true })
  }
})

function openMemoryConnection(): SqliteConnectionHandle {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  openConnections.push(connection)
  return connection
}

function createTempDbPath(): { readonly dirPath: string; readonly dbPath: string } {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return { dirPath, dbPath: path.join(dirPath, DB_FILENAME) }
}

function createRunner(
  connection: SqliteConnectionHandle,
  overrides?: {
    readonly backupDir?: string
    readonly maxBackupFiles?: number
    readonly coreMigrations?: readonly MigrationDefinition[]
    readonly busyTimeoutMs?: number
    readonly staleLockTimeoutMs?: number
  },
): MigrationRunner {
  return new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
    backupDir: overrides?.backupDir,
    maxBackupFiles: overrides?.maxBackupFiles,
    coreMigrations: overrides?.coreMigrations,
    busyTimeoutMs: overrides?.busyTimeoutMs,
    staleLockTimeoutMs: overrides?.staleLockTimeoutMs,
  })
}

function assertMigrationError(
  caughtError: unknown,
  expectedCode: MigrationErrorCode,
  expectedHttpStatus?: number,
): MigrationError {
  expect(MigrationError.is(caughtError)).toBe(true)
  const migrationError = caughtError as MigrationError
  expect(migrationError.code).toBe(expectedCode)
  expect(migrationError.domain).toBe('database')
  if (expectedHttpStatus !== undefined) {
    expect(migrationError.httpStatus).toBe(expectedHttpStatus)
  }
  return migrationError
}

function expectSyncMigrationError(
  action: () => void,
  expectedCode: MigrationErrorCode,
  expectedHttpStatus?: number,
): MigrationError {
  let caughtError: unknown
  try {
    action()
  } catch (error) {
    caughtError = error
  }
  return assertMigrationError(caughtError, expectedCode, expectedHttpStatus)
}

async function expectAsyncMigrationError(
  action: () => Promise<unknown>,
  expectedCode: MigrationErrorCode,
  expectedHttpStatus?: number,
): Promise<MigrationError> {
  let caughtError: unknown
  try {
    await action()
  } catch (error) {
    caughtError = error
  }
  return assertMigrationError(caughtError, expectedCode, expectedHttpStatus)
}

async function seedCoreUserAndSession(db: Kysely<DatabaseSchema>): Promise<void> {
  await db
    .insertInto('users')
    .values({
      id: 'user-1',
      display_name: 'Alice',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  await db
    .insertInto('agent_sessions')
    .values({
      id: 'session-1',
      conversation_key: 'onebot:bot1:group:100',
      platform: 'onebot',
      bot_id: 'bot1',
      channel_id: '100',
      owner_user_id: 'user-1',
      model_id: 'openai/gpt-4.1',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()
}

function createFsError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

function spyLockFileOpen(lockPath: string, onExclusiveOpen: () => void) {
  const originalOpen = fs.promises.open.bind(fs.promises)
  return vi.spyOn(fs.promises, 'open').mockImplementation(async (targetPath, flags) => {
    if (targetPath === lockPath && flags === FS_OPEN_EXCLUSIVE_FLAG) {
      onExclusiveOpen()
    }
    return originalOpen(targetPath, flags)
  })
}

function createSyntheticCoreMigration(sequenceNumber: number): MigrationDefinition {
  const padded = String(sequenceNumber).padStart(VERSION_PAD_LENGTH, '0')
  const version = `${padded}_extra_marker_${padded}`
  const tableName = `migration_marker_${padded}`
  const ddl = `CREATE TABLE ${tableName} (id TEXT PRIMARY KEY)`
  return {
    version,
    name: `Create marker table ${tableName}`,
    checksumSource: ddl,
    async up(db) {
      await sql.raw(ddl).execute(db)
    },
  }
}

describe('Core 0001_init_core Migration & 12-Table Schema Constraints', () => {
  it('initializes all 12 core tables, all 25 indexes, and is idempotent on re-run', async () => {
    const connection = openMemoryConnection()
    const runner = createRunner(connection)

    const firstReport = await runner.runCoreMigrations()
    expect(firstReport).toEqual({
      scope: CORE_MIGRATION_SCOPE,
      backupPath: null,
      applied: ['0001_init_core'],
      skipped: [],
    })

    const secondReport = await runner.runCoreMigrations()
    expect(secondReport).toEqual({
      scope: CORE_MIGRATION_SCOPE,
      backupPath: null,
      applied: [],
      skipped: ['0001_init_core'],
    })

    const tableRows = connection.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ readonly name: string }>
    const tableNames = tableRows.map((row) => row.name).sort()
    expect(tableNames).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    expect(tableNames).toEqual([...CORE_TABLE_NAMES].sort())

    const indexRows = connection.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`)
      .all() as Array<{ readonly name: string }>
    const indexNames = indexRows.map((row) => row.name).sort()
    expect(indexNames).toHaveLength(EXPECTED_CORE_INDEX_COUNT)
    expect(indexNames).toEqual([...EXPECTED_CORE_INDEX_NAMES].sort())

    const appliedRecords = await runner.listAppliedMigrations(CORE_MIGRATION_SCOPE)
    expect(appliedRecords).toHaveLength(1)
    expect(appliedRecords[0]?.checksum).toBe(
      computeMigrationChecksum(CORE_INIT_MIGRATION.checksumSource),
    )
  })

  it('enforces default values across core tables matching docs/30-database-schema.md', async () => {
    const connection = openMemoryConnection()
    await createRunner(connection).runCoreMigrations()
    const db = connection.kysely

    await seedCoreUserAndSession(db)

    await db
      .insertInto('channels')
      .values({ platform: 'onebot', channel_id: '100', updated_at: FIXED_TIMESTAMP_MS })
      .execute()
    await db
      .insertInto('channel_rules')
      .values({
        id: 'rule-1',
        scope_type: ScopeType.GLOBAL,
        scope_id: '*',
        plugin_id: '*',
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()
    await db
      .insertInto('permission_policies')
      .values({
        id: 'policy-1',
        subject_type: PolicySubjectType.USER,
        subject_id: 'user-1',
        scope_type: ScopeType.GLOBAL,
        scope_id: '*',
        capability: 'agent:chat',
        effect: PolicyEffect.ALLOW,
        created_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    const user = await db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', 'user-1')
      .executeTakeFirstOrThrow()
    expect(user.level).toBe(EXPECTED_DEFAULT_USER_LEVEL)
    expect(user.flags).toBe(0)

    const channel = await db
      .selectFrom('channels')
      .selectAll()
      .where('platform', '=', 'onebot')
      .executeTakeFirstOrThrow()
    expect(channel.type).toBe(ChannelType.GROUP)
    expect(channel.routing_mode).toBe(ChannelRoutingMode.INHERIT)
    expect(channel.flags).toBe(0)

    const rule = await db
      .selectFrom('channel_rules')
      .selectAll()
      .where('id', '=', 'rule-1')
      .executeTakeFirstOrThrow()
    expect(rule.enabled).toBe(1)
    expect(rule.filter_json).toBe(EXPECTED_DEFAULT_FILTER_JSON)
    expect(rule.updated_by).toBe('system')

    const policy = await db
      .selectFrom('permission_policies')
      .selectAll()
      .where('id', '=', 'policy-1')
      .executeTakeFirstOrThrow()
    expect(policy.priority).toBe(EXPECTED_DEFAULT_POLICY_PRIORITY)

    const session = await db
      .selectFrom('agent_sessions')
      .selectAll()
      .where('id', '=', 'session-1')
      .executeTakeFirstOrThrow()
    expect(session.status).toBe('idle')
    expect(session.last_seq).toBe(0)
    expect(session.token_usage_json).toBe(EXPECTED_DEFAULT_TOKEN_USAGE_JSON)
  })

  it('enforces CHECK, UNIQUE, and FK constraints for users, identities, channels, rules, and policies', async () => {
    const connection = openMemoryConnection()
    await createRunner(connection).runCoreMigrations()
    const db = connection.kysely
    await seedCoreUserAndSession(db)

    await expect(
      db
        .insertInto('users')
        .values({
          id: 'user-bad',
          level: INVALID_NEGATIVE_LEVEL,
          created_at: FIXED_TIMESTAMP_MS,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/CHECK constraint failed/)

    await db
      .insertInto('identities')
      .values({
        platform: 'onebot',
        platform_uid: 'qq-10001',
        user_id: 'user-1',
        bound_at: FIXED_TIMESTAMP_MS,
      })
      .execute()
    await expect(db.deleteFrom('users').where('id', '=', 'user-1').execute()).rejects.toThrow(
      /FOREIGN KEY constraint failed/,
    )

    for (const [idx, mode] of Object.values(ChannelRoutingMode).entries()) {
      await db
        .insertInto('channels')
        .values({
          platform: 'onebot',
          channel_id: `chan-${idx}`,
          routing_mode: mode,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute()
    }
    await expect(
      sql`INSERT INTO channels (platform, channel_id, routing_mode, updated_at) VALUES ('onebot', 'chan-bad', 'broadcast', ${FIXED_TIMESTAMP_MS})`.execute(
        db,
      ),
    ).rejects.toThrow(/CHECK constraint failed/)

    await expect(
      sql`INSERT INTO channel_rules (id, scope_type, scope_id, plugin_id, enabled, updated_at) VALUES ('r-bad', 'global', '*', '*', ${INVALID_INT_BOOL}, ${FIXED_TIMESTAMP_MS})`.execute(
        db,
      ),
    ).rejects.toThrow(/CHECK constraint failed/)

    await db
      .insertInto('channel_rules')
      .values({
        id: 'r-1',
        scope_type: ScopeType.CHANNEL,
        scope_id: 'onebot:100',
        plugin_id: 'rss',
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()
    await expect(
      db
        .insertInto('channel_rules')
        .values({
          id: 'r-dup',
          scope_type: ScopeType.CHANNEL,
          scope_id: 'onebot:100',
          plugin_id: 'rss',
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/UNIQUE constraint failed/)

    await expect(
      sql`INSERT INTO permission_policies (id, subject_type, subject_id, scope_type, scope_id, capability, effect, created_at) VALUES ('p-bad', 'everyone', '*', 'global', '*', 'cmd:help', 'ask', ${FIXED_TIMESTAMP_MS})`.execute(
        db,
      ),
    ).rejects.toThrow(/CHECK constraint failed/)
  })

  it('enforces constraints and cascading FKs for scheduled_jobs and all agent_* tables', async () => {
    const connection = openMemoryConnection()
    await createRunner(connection).runCoreMigrations()
    const db = connection.kysely
    await seedCoreUserAndSession(db)

    await expect(
      db
        .insertInto('scheduled_jobs')
        .values({
          id: 'job-bad-cron',
          name: 'missing cron',
          plugin_id: 'core',
          schedule_type: ScheduleType.CRON,
          cron_expr: null,
          run_at: FIXED_TIMESTAMP_MS,
          created_at: FIXED_TIMESTAMP_MS,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/CHECK constraint failed/)

    await db
      .insertInto('scheduled_jobs')
      .values({
        id: 'job-good-once',
        name: 'valid once',
        plugin_id: 'core',
        schedule_type: ScheduleType.ONCE,
        cron_expr: null,
        run_at: FIXED_TIMESTAMP_MS,
        status: ScheduledJobStatus.ACTIVE,
        created_at: FIXED_TIMESTAMP_MS,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await expect(
      db
        .insertInto('agent_events')
        .values({
          session_id: 'session-1',
          seq: INVALID_ZERO_SEQ,
          turn_id: 'turn-1',
          type: 'user.message',
          surface: EventSurface.APPEND,
          payload_json: '{}',
          created_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/CHECK constraint failed/)

    await db
      .insertInto('agent_events')
      .values({
        session_id: 'session-1',
        seq: MIN_VALID_SEQ,
        turn_id: 'turn-1',
        type: 'user.message',
        payload_json: '{}',
        created_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await db
      .insertInto('agent_approvals')
      .values({
        id: 'appr-1',
        session_id: 'session-1',
        turn_id: 'turn-1',
        tool_call_id: 'call-1',
        tool_name: 'shell.exec',
        normalized_args_json: '{}',
        risk_level: ApprovalRiskLevel.HIGH,
        justification: 'Needs to inspect workspace status',
        status: ApprovalStatus.PENDING,
        expires_at: FIXED_EXPIRES_AT_MS,
        created_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    const approvalRow = await db
      .selectFrom('agent_approvals')
      .select(['justification'])
      .where('id', '=', 'appr-1')
      .executeTakeFirstOrThrow()
    expect(approvalRow.justification).toBe('Needs to inspect workspace status')

    await db
      .insertInto('identity_rebind_failures')
      .values({
        id: 'rebind-1',
        listener_name: 'memory-rebind',
        from_platform: 'legacy',
        to_platform: 'onebot',
        merged_pairs_json: '[]',
        pairs_fingerprint: 'fp-1',
        status: IdentityRebindFailureStatus.PENDING,
        created_at: FIXED_TIMESTAMP_MS,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await expect(
      db
        .insertInto('identity_rebind_failures')
        .values({
          id: 'rebind-dup',
          listener_name: 'memory-rebind',
          from_platform: 'legacy',
          to_platform: 'onebot',
          merged_pairs_json: '[]',
          pairs_fingerprint: 'fp-1',
          status: IdentityRebindFailureStatus.PENDING,
          created_at: FIXED_TIMESTAMP_MS,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/UNIQUE constraint failed/)

    await expect(
      db
        .insertInto('agent_approvals')
        .values({
          id: 'appr-dup',
          session_id: 'session-1',
          turn_id: 'turn-1',
          tool_call_id: 'call-1',
          tool_name: 'shell.exec',
          normalized_args_json: '{}',
          risk_level: ApprovalRiskLevel.HIGH,
          expires_at: FIXED_EXPIRES_AT_MS,
          created_at: FIXED_TIMESTAMP_MS,
        })
        .execute(),
    ).rejects.toThrow(/UNIQUE constraint failed/)

    // Deleting agent_sessions cascades to agent_events and agent_approvals via physical FKs.
    await db.deleteFrom('agent_sessions').where('id', '=', 'session-1').execute()
    expect(await db.selectFrom('agent_events').selectAll().execute()).toHaveLength(0)
    expect(await db.selectFrom('agent_approvals').selectAll().execute()).toHaveLength(0)
  })

  it('generates PostgreSQL-compatible DDL types without duplicating schema logic', () => {
    const postgresDdl = buildCoreDdlStatements(DbDialect.POSTGRES).join('\n')
    expect(postgresDdl).toContain('BIGINT')
    expect(postgresDdl).toContain('SMALLINT')
    expect(postgresDdl).toContain('JSONB')
    expect(postgresDdl).toContain('::jsonb')
  })
})

describe('SHA-256 Tamper Detection, Validation & SQLite VACUUM INTO Rolling Backups', () => {
  it('fails fast with CHECKSUM_MISMATCH on tampered checksumSource and validates versions/options', async () => {
    const connection = openMemoryConnection()
    await createRunner(connection).runCoreMigrations()

    let hasSecondMigrationRun = false
    const tamperedInit: MigrationDefinition = {
      ...CORE_INIT_MIGRATION,
      checksumSource: `${CORE_INIT_MIGRATION.checksumSource}\n-- tampered`,
    }
    const pendingSecond: MigrationDefinition = {
      version: '0002_should_never_run',
      name: 'Should never run after tamper',
      checksumSource: 'CREATE TABLE never_created (id TEXT PRIMARY KEY)',
      async up() {
        hasSecondMigrationRun = true
      },
    }

    const tamperedRunner = createRunner(connection, {
      coreMigrations: [tamperedInit, pendingSecond],
    })
    await expectAsyncMigrationError(
      () => tamperedRunner.runCoreMigrations(),
      MigrationErrorCode.CHECKSUM_MISMATCH,
      HTTP_STATUS_CONFLICT,
    )
    expect(hasSecondMigrationRun).toBe(false)

    // Line-ending normalization keeps Windows CRLF and Unix LF checksums identical.
    expect(computeMigrationChecksum('SELECT 1;\r\nSELECT 2;')).toBe(
      computeMigrationChecksum('SELECT 1;\nSELECT 2;'),
    )

    // Invalid version format, duplicate versions, invalid maxBackupFiles, and SQL execution errors fail cleanly.
    expect(() => createRunner(connection, { maxBackupFiles: INVALID_MAX_BACKUPS })).toThrow(
      RangeError,
    )

    const badVersionRunner = createRunner(connection, {
      coreMigrations: [{ ...CORE_INIT_MIGRATION, version: 'bad_version' }],
    })
    await expectAsyncMigrationError(
      () => badVersionRunner.runCoreMigrations(),
      MigrationErrorCode.INVALID_VERSION,
      HTTP_STATUS_BAD_REQUEST,
    )

    const duplicateVersionRunner = createRunner(connection, {
      coreMigrations: [CORE_INIT_MIGRATION, CORE_INIT_MIGRATION],
    })
    await expectAsyncMigrationError(
      () => duplicateVersionRunner.runCoreMigrations(),
      MigrationErrorCode.DUPLICATE_VERSION,
      HTTP_STATUS_BAD_REQUEST,
    )

    const failingSqlRunner = createRunner(connection, {
      coreMigrations: [
        CORE_INIT_MIGRATION,
        {
          version: '0002_broken_sql',
          name: 'Broken DDL',
          checksumSource: 'BROKEN SQL SYNTAX',
          async up(db) {
            await sql.raw('CREATE TABLE broken_syntax (').execute(db)
          },
        },
      ],
    })
    await expectAsyncMigrationError(
      () => failingSqlRunner.runCoreMigrations(),
      MigrationErrorCode.EXECUTION_FAILED,
    )
  })

  it('creates consistent VACUUM INTO snapshots on file-backed SQLite and retains only 10 latest', async () => {
    const { dirPath, dbPath } = createTempDbPath()
    const backupDir = path.join(dirPath, 'backups', 'db')
    const connection = createSqliteConnection({ filename: dbPath })
    openConnections.push(connection)

    const initialReport = await createRunner(connection, { backupDir }).runCoreMigrations()
    expect(initialReport.backupPath).not.toBeNull()
    expect(fs.existsSync(initialReport.backupPath as string)).toBe(true)
    expect(fs.statSync(initialReport.backupPath as string).size).toBeGreaterThan(0)

    // Write a user in WAL mode so subsequent VACUUM INTO backups must fold WAL frames cleanly.
    await connection.kysely
      .insertInto('users')
      .values({
        id: 'wal-user',
        display_name: 'WAL Persisted User',
        created_at: FIXED_TIMESTAMP_MS,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    const migrations: MigrationDefinition[] = [CORE_INIT_MIGRATION]
    const recordedBackupPaths: string[] = [initialReport.backupPath as string]

    for (let index = SECOND_MIGRATION_NUMBER; index <= TOTAL_ROLLING_MIGRATIONS; index += 1) {
      migrations.push(createSyntheticCoreMigration(index))
      const report = await createRunner(connection, {
        backupDir,
        coreMigrations: [...migrations],
      }).runCoreMigrations()
      expect(report.applied).toHaveLength(1)
      expect(report.backupPath).not.toBeNull()
      recordedBackupPaths.push(report.backupPath as string)
    }

    // Re-running with zero pending migrations must not create any new backup.
    const noopReport = await createRunner(connection, {
      backupDir,
      coreMigrations: [...migrations],
    }).runCoreMigrations()
    expect(noopReport.backupPath).toBeNull()

    const retainedFiles = fs.readdirSync(backupDir).filter((name) => name.endsWith('.db.bak'))
    expect(retainedFiles).toHaveLength(DEFAULT_MAX_BACKUP_FILES)

    const evictedOldest = recordedBackupPaths.slice(
      0,
      TOTAL_ROLLING_MIGRATIONS - DEFAULT_MAX_BACKUP_FILES,
    )
    const expectedRetained = recordedBackupPaths.slice(
      TOTAL_ROLLING_MIGRATIONS - DEFAULT_MAX_BACKUP_FILES,
    )
    for (const evictedPath of evictedOldest) {
      expect(fs.existsSync(evictedPath)).toBe(false)
    }
    for (const retainedPath of expectedRetained) {
      expect(fs.existsSync(retainedPath)).toBe(true)
    }

    const latestBackupPath = expectedRetained[expectedRetained.length - 1] as string
    const snapshotDb = new BetterSqlite3(latestBackupPath, { readonly: true })
    try {
      const userRow = snapshotDb
        .prepare('SELECT id, display_name FROM users WHERE id = ?')
        .get('wal-user') as { readonly id: string; readonly display_name: string } | undefined
      expect(userRow).toEqual({ id: 'wal-user', display_name: 'WAL Persisted User' })
    } finally {
      snapshotDb.close()
    }
  })

  it('includes PID and 4-byte random hex suffix in backup filenames with zero same-millisecond collision', async () => {
    const { dirPath, dbPath } = createTempDbPath()
    const secondDbPath = path.join(dirPath, 'second.db')
    const backupDir = path.join(dirPath, 'shared-backups')
    const firstConn = createSqliteConnection({ filename: dbPath })
    const secondConn = createSqliteConnection({ filename: secondDbPath })
    openConnections.push(firstConn, secondConn)

    const expectedPattern = new RegExp(
      `^elysia-pre-0001_init_core-.*-p${process.pid}-[0-9a-f]{8}\\.db\\.bak$`,
    )
    const isoSpy = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(FROZEN_BACKUP_ISO)
    try {
      const firstReport = await createRunner(firstConn, { backupDir }).runCoreMigrations()
      const secondReport = await createRunner(secondConn, { backupDir }).runCoreMigrations()

      expect(firstReport.backupPath).not.toBeNull()
      expect(secondReport.backupPath).not.toBeNull()
      expect(firstReport.backupPath).not.toBe(secondReport.backupPath)
      expect(path.basename(firstReport.backupPath as string)).toMatch(expectedPattern)
      expect(path.basename(secondReport.backupPath as string)).toMatch(expectedPattern)
      expect(fs.existsSync(firstReport.backupPath as string)).toBe(true)
      expect(fs.existsSync(secondReport.backupPath as string)).toBe(true)
    } finally {
      isoSpy.mockRestore()
    }
  })

  it('serializes concurrent SQLite migrations via .migrate.lock, reclaims stale locks, and leaves zero lock residue', async () => {
    const { dbPath } = createTempDbPath()
    const lockPath = `${dbPath}.migrate.lock`
    const connA = createSqliteConnection({ filename: dbPath })
    const connB = createSqliteConnection({ filename: dbPath })
    openConnections.push(connA, connB)

    const events: string[] = []
    const observedPayloads: Array<{ readonly pid?: number; readonly createdAt?: number }> = []
    const slowCoreMigration: MigrationDefinition = {
      ...CORE_INIT_MIGRATION,
      async up(db, dialect) {
        events.push('start')
        expect(fs.existsSync(lockPath)).toBe(true)
        observedPayloads.push(
          JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
            readonly pid?: number
            readonly createdAt?: number
          },
        )
        await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_DELAY_MS))
        await CORE_INIT_MIGRATION.up(db, dialect)
        events.push('end')
      },
    }

    const runnerA = createRunner(connA, { coreMigrations: [slowCoreMigration] })
    const runnerB = createRunner(connB, { coreMigrations: [slowCoreMigration] })
    const [reportA, reportB] = await Promise.all([
      runnerA.runCoreMigrations(),
      runnerB.runCoreMigrations(),
    ])

    expect(events).toEqual(['start', 'end'])
    expect(observedPayloads).toHaveLength(1)
    expect(observedPayloads[0]?.pid).toBe(process.pid)
    expect(typeof observedPayloads[0]?.createdAt).toBe('number')
    expect(reportA.applied.length + reportB.applied.length).toBe(1)
    expect(reportA.skipped.length + reportB.skipped.length).toBe(1)
    expect(fs.existsSync(lockPath)).toBe(false)

    // External live lock delays acquisition until released, then cleans up cleanly.
    const nextMigrations = [
      CORE_INIT_MIGRATION,
      createSyntheticCoreMigration(SECOND_MIGRATION_NUMBER),
    ]
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        scope: CORE_MIGRATION_SCOPE,
        createdAt: Date.now(),
        token: 'ext',
      }),
      'utf8',
    )
    const releaseTimer = setTimeout(() => {
      fs.rmSync(lockPath, { force: true })
    }, EXTERNAL_LOCK_RELEASE_MS)
    try {
      const waitedReport = await createRunner(connA, {
        coreMigrations: nextMigrations,
      }).runCoreMigrations()
      expect(waitedReport.applied).toEqual(['0002_extra_marker_0002'])
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      clearTimeout(releaseTimer)
    }

    // Stale lock file past staleLockTimeoutMs is automatically reclaimed.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: STALE_LOCK_PID,
        scope: CORE_MIGRATION_SCOPE,
        createdAt: Date.now() - STALE_LOCK_AGE_MS,
        token: 'stale-owner',
      }),
      'utf8',
    )
    const staleReclaimReport = await createRunner(connA, {
      coreMigrations: nextMigrations,
      staleLockTimeoutMs: SHORT_STALE_TIMEOUT_MS,
    }).runCoreMigrations()
    expect(staleReclaimReport.skipped).toEqual(['0001_init_core', '0002_extra_marker_0002'])
    expect(fs.existsSync(lockPath)).toBe(false)

    // Fresh lock held beyond busyTimeoutMs fails with retryable 503 MigrationError without deleting owner lock.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        scope: CORE_MIGRATION_SCOPE,
        createdAt: Date.now(),
        token: 'active-contender',
      }),
      'utf8',
    )
    try {
      const timeoutError = await expectAsyncMigrationError(
        () =>
          createRunner(connB, {
            coreMigrations: nextMigrations,
            busyTimeoutMs: SHORT_BUSY_TIMEOUT_MS,
            staleLockTimeoutMs: LONG_STALE_TIMEOUT_MS,
          }).runCoreMigrations(),
        MigrationErrorCode.EXECUTION_FAILED,
        HTTP_STATUS_SERVICE_UNAVAILABLE,
      )
      expect(timeoutError.retryable).toBe(true)
      expect(fs.existsSync(lockPath)).toBe(true)
    } finally {
      fs.rmSync(lockPath, { force: true })
    }
  })

  it('D09: retries transient Windows EPERM lock contention in a writable directory and fails fast when unwritable', async () => {
    const { dbPath } = createTempDbPath()
    const lockPath = `${dbPath}.migrate.lock`
    const lockDir = path.dirname(lockPath)
    const conn = createSqliteConnection({ filename: dbPath })
    openConnections.push(conn)

    // 1. Transient EPERM on open(lockPath, 'wx') while parent dir is writable -> succeeds on retry
    let transientFailuresRemaining = TRANSIENT_EPERM_FAILURES
    const openSpy = spyLockFileOpen(lockPath, () => {
      if (transientFailuresRemaining > 0) {
        transientFailuresRemaining -= 1
        throw createFsError(FS_ERROR_EPERM, `EPERM: operation not permitted, open '${lockPath}'`)
      }
    })
    try {
      const report = await createRunner(conn).runCoreMigrations()
      expect(report.applied).toEqual(['0001_init_core'])
      expect(transientFailuresRemaining).toBe(0)
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      openSpy.mockRestore()
    }

    // 2. Persistent transient EPERM exceeding busyTimeoutMs -> MigrationError preserving cause
    const persistentErr = createFsError(FS_ERROR_EPERM, 'persistent delete pending lock')
    const persistentOpenSpy = spyLockFileOpen(lockPath, () => {
      throw persistentErr
    })
    try {
      const timeoutError = await expectAsyncMigrationError(
        () =>
          createRunner(conn, {
            busyTimeoutMs: SHORT_BUSY_TIMEOUT_MS,
            staleLockTimeoutMs: LONG_STALE_TIMEOUT_MS,
          }).runCoreMigrations(),
        MigrationErrorCode.EXECUTION_FAILED,
        HTTP_STATUS_SERVICE_UNAVAILABLE,
      )
      expect(timeoutError.retryable).toBe(true)
      expect(timeoutError.cause).toBe(persistentErr)
    } finally {
      persistentOpenSpy.mockRestore()
    }

    // 3. Genuinely unwritable parent directory -> access(W_OK) fails fast without retrying
    const originalAccess = fs.promises.access.bind(fs.promises)
    let unwritableOpenCalls = 0
    const unwritableErr = createFsError(
      FS_ERROR_EACCES,
      `EACCES: permission denied, access '${lockDir}'`,
    )
    const unwritableOpenSpy = spyLockFileOpen(lockPath, () => {
      unwritableOpenCalls += 1
      throw createFsError(FS_ERROR_EPERM, `EPERM: operation not permitted, open '${lockPath}'`)
    })
    const accessSpy = vi
      .spyOn(fs.promises, 'access')
      .mockImplementation(async (targetPath, mode) => {
        if (targetPath === lockDir && mode === fs.constants.W_OK) {
          throw unwritableErr
        }
        return originalAccess(targetPath, mode)
      })
    try {
      await expect(
        createRunner(conn, { busyTimeoutMs: LONG_STALE_TIMEOUT_MS }).runCoreMigrations(),
      ).rejects.toBe(unwritableErr)
      expect(unwritableOpenCalls).toBe(1)
    } finally {
      accessSpy.mockRestore()
      unwritableOpenSpy.mockRestore()
    }
  })
})

describe('Plugin Migration Prefix Whitelist, Reserved Names & Runtime SQL Guardrails', () => {
  it('allows valid <plugin_short_name>__ tables, indexes, intra-scope FKs, and upserts', async () => {
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()

    const bililiveMigrations: readonly PluginMigrationDefinition[] = [
      {
        version: '0001_init_bililive',
        name: 'Create bililive tables',
        checksumSource: 'CREATE TABLE bililive__sessions & bililive__event_log',
        async up(context) {
          expect(context.scope).toBe('plugin:bililive')
          expect(context.tablePrefix).toBe('bililive__')
          expect(context.indexPrefix).toBe('idx_bililive__')

          const sessionsTable = context.qualifyTableName('sessions')
          const eventLogTable = context.qualifyTableName('event_log')
          const eventIndex = context.qualifyIndexName('event_log_session')

          await context.executeSql(
            `CREATE TABLE ${sessionsTable} (
              id TEXT NOT NULL PRIMARY KEY,
              room_id TEXT NOT NULL,
              note TEXT NOT NULL DEFAULT 'DROP TABLE users'
            )`,
          )
          await context.executeSql(
            `CREATE TABLE ${eventLogTable} (
              id TEXT NOT NULL PRIMARY KEY,
              session_id TEXT NOT NULL REFERENCES ${sessionsTable} (id) ON DELETE CASCADE ON UPDATE CASCADE,
              payload TEXT NOT NULL
            )`,
          )
          await context.executeSql(`CREATE INDEX ${eventIndex} ON ${eventLogTable} (session_id)`)
          await context.executeSql(
            `INSERT INTO ${sessionsTable} (id, room_id) VALUES (?, ?)
             ON CONFLICT (id) DO UPDATE SET room_id = excluded.room_id`,
            ['live-1', '21452505'],
          )
        },
      },
    ]

    runner.registerPluginMigrations('bililive', bililiveMigrations)
    const reports = await runner.migrateToLatest()
    expect(reports.map((report) => report.scope)).toEqual(['core', 'plugin:bililive'])
    expect(reports[1]?.applied).toEqual(['0001_init_bililive'])

    const appliedPluginRows = await runner.listAppliedMigrations('plugin:bililive')
    expect(appliedPluginRows).toHaveLength(1)
    expect(appliedPluginRows[0]?.version).toBe('0001_init_bililive')

    const insertedSession = connection.raw
      .prepare('SELECT id, room_id FROM bililive__sessions WHERE id = ?')
      .get('live-1') as { readonly id: string; readonly room_id: string } | undefined
    expect(insertedSession).toEqual({ id: 'live-1', room_id: '21452505' })

    // Valid PostgreSQL CONCURRENTLY index DDL and scoped TRUNCATE pass guardrail inspection.
    expect(() =>
      assertPluginSqlAllowed(
        'CREATE INDEX CONCURRENTLY idx_rss__feeds_url ON rss__feeds (url)',
        'rss',
      ),
    ).not.toThrow()
    expect(() =>
      assertPluginSqlAllowed('DROP INDEX CONCURRENTLY IF EXISTS idx_rss__feeds_url', 'rss'),
    ).not.toThrow()
    expect(() => assertPluginSqlAllowed('TRUNCATE TABLE rss__feeds', 'rss')).not.toThrow()
    expect(() => assertPluginSqlAllowed('TRUNCATE rss__feeds, rss__items', 'rss')).not.toThrow()
  })

  it('rejects malformed and reserved plugin short names eagerly', () => {
    const invalidNames = [
      'A',
      'Rss',
      '1bad',
      'my-plugin',
      'a',
      'foo__bar',
      'a'.repeat(TOO_LONG_PLUGIN_NAME_LENGTH),
    ]
    for (const invalidName of invalidNames) {
      expectSyncMigrationError(
        () => assertValidPluginShortName(invalidName),
        MigrationErrorCode.INVALID_PLUGIN_NAME,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    const reservedNames = ['core', 'agent', 'elysia', 'sqlite', 'sqlite_custom', 'schema', 'system']
    for (const reservedName of reservedNames) {
      expectSyncMigrationError(
        () => assertValidPluginShortName(reservedName),
        MigrationErrorCode.RESERVED_PLUGIN_NAME,
        HTTP_STATUS_BAD_REQUEST,
      )
    }
  })

  it('blocks plugin migrations from mutating core tables, cross-plugin tables, bad indexes, nested tx, or cross-domain FKs', async () => {
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()

    expectSyncMigrationError(
      () => assertPluginTableName('users', 'rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    )
    expectSyncMigrationError(
      () => assertPluginTableName('other__feeds', 'rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    )
    expectSyncMigrationError(
      () => assertPluginIndexName('idx_other__feeds', 'rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    )

    const forbiddenTableSqlCases = [
      'ALTER TABLE users ADD COLUMN evil TEXT',
      'ALTER TABLE IF EXISTS users ADD COLUMN evil TEXT',
      'DROP /* sneaky */ TABLE channels',
      'DROP TABLE rss__ok, users',
      'TRUNCATE TABLE users',
      'TRUNCATE users',
      'TRUNCATE rss__ok, users',
      'DELETE FROM schema_migrations',
      'CREATE TABLE other__stolen (id TEXT PRIMARY KEY)',
      'CREATE INDEX bad_idx ON rss__feeds (id)',
      'CREATE INDEX idx_rss__bad ON users (id)',
      'CREATE INDEX CONCURRENTLY bad_idx ON users (id)',
      'CREATE INDEX CONCURRENTLY idx_rss__bad ON users (id)',
      'DROP INDEX CONCURRENTLY idx_users_active_level',
      'ALTER INDEX idx_users_active_level RENAME TO idx_rss__stolen',
      'PRAGMA foreign_keys = OFF',
      'CREATE TABLE rss__ok (id TEXT PRIMARY KEY); DROP TABLE users',
    ]
    for (const forbiddenSql of forbiddenTableSqlCases) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(forbiddenSql, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      )
    }

    expectSyncMigrationError(
      () =>
        assertPluginSqlAllowed(
          'CREATE TABLE rss__links (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id))',
          'rss',
        ),
      MigrationErrorCode.FORBIDDEN_CROSS_DOMAIN_FK,
    )
    expectSyncMigrationError(
      () =>
        assertPluginSqlAllowed(
          'CREATE TABLE jukebox__history (id TEXT PRIMARY KEY, sid TEXT REFERENCES bililive__sessions(id))',
          'jukebox',
        ),
      MigrationErrorCode.FORBIDDEN_CROSS_DOMAIN_FK,
    )

    // Even bypassing Kysely plugins cannot mutate core tables, and prior valid DDL rolls back atomically.
    runner.registerPluginMigrations('rss', [
      {
        version: '0001_attempt_escalation',
        name: 'Attempt core table mutation via withoutPlugins()',
        checksumSource: 'CREATE TABLE rss__partial + DROP TABLE users',
        async up(context) {
          await context.db.schema
            .createTable(context.qualifyTableName('partial'))
            .addColumn('id', 'text', (col) => col.primaryKey())
            .execute()
          await context.db.withoutPlugins().schema.dropTable('users').execute()
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    )

    const partialTable = connection.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rss__partial'`)
      .get()
    expect(partialTable).toBeUndefined()
    expect(await runner.listAppliedMigrations('plugin:rss')).toHaveLength(0)

    // Nested transaction attempts inside plugin migrations are also rejected.
    runner.registerPluginMigrations('nested_tx', [
      {
        version: '0001_nested_tx',
        name: 'Attempt nested transaction',
        checksumSource: 'nested tx',
        async up(context) {
          await context.db.transaction().execute(async () => {})
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('nested_tx'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    )
  })

  it('blocks CREATE VIRTUAL TABLE, PG INHERITS/PARTITION OF, and COMMENT ON write-domain bypasses', async () => {
    const forbiddenBypassSql = [
      'CREATE VIRTUAL TABLE users USING fts5(content)',
      'CREATE VIRTUAL TABLE IF NOT EXISTS users_fts USING fts5(content)',
      'CREATE VIRTUAL TABLE "users" USING fts5(content)',
      'CREATE VIRTUAL TABLE other__fts USING fts5(content)',
      'CREATE VIRTUAL TABLE main.foo__fts USING fts5(content)',
      'CREATE TABLE foo__evil () INHERITS (users)',
      'CREATE TABLE foo__evil (id TEXT) INHERITS (foo__base, users)',
      'CREATE TABLE foo__evil (id TEXT) INHERITS (other__base)',
      'CREATE TABLE foo__evil (id TEXT) INHERITS (public.users)',
      'ALTER TABLE foo__evil INHERIT users',
      'ALTER TABLE foo__evil NO INHERIT users',
      'CREATE TABLE foo__part PARTITION OF users DEFAULT',
      'ALTER TABLE foo__parent ATTACH PARTITION users DEFAULT',
      "COMMENT ON TABLE users IS 'pwn'",
      "COMMENT ON COLUMN users.display_name IS 'pwn'",
      "COMMENT ON INDEX idx_users_active_level IS 'pwn'",
      "COMMENT ON VIEW core_view IS 'pwn'",
      "CREATE TABLE foo__ok (id TEXT PRIMARY KEY); COMMENT ON TABLE users IS 'pwn'",
    ]
    for (const statement of forbiddenBypassSql) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(statement, 'foo'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    // Legitimate intra-plugin inheritance and columns named inherit/comment remain allowed;
    // CREATE VIRTUAL TABLE is unconditionally forbidden because virtual modules (e.g. fts5 content='users') bypass isolation.
    const allowedStatements = [
      'CREATE TABLE foo__child (extra TEXT) INHERITS (foo__parent)',
      'ALTER TABLE foo__child INHERIT foo__parent',
      'CREATE TABLE foo__rules (id TEXT PRIMARY KEY, inherit INTEGER NOT NULL DEFAULT 0, comment TEXT)',
      'ALTER TABLE foo__rules ADD COLUMN inherit INTEGER',
    ]
    for (const statement of allowedStatements) {
      expect(() => assertPluginSqlAllowed(statement, 'foo')).not.toThrow()
    }
    expectSyncMigrationError(
      () => assertPluginSqlAllowed('CREATE VIRTUAL TABLE foo__search USING fts5(body)', 'foo'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      HTTP_STATUS_BAD_REQUEST,
    )

    // End-to-end runtime enforcement via MigrationRunner rejects virtual table escape and leaves zero recorded rows.
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()
    runner.registerPluginMigrations('foo', [
      {
        version: '0001_virtual_escape',
        name: 'Attempt unprefixed virtual table',
        checksumSource: 'CREATE VIRTUAL TABLE users USING fts5(content)',
        async up(context) {
          await context.executeSql('CREATE VIRTUAL TABLE users USING fts5(content)')
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('foo'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      HTTP_STATUS_BAD_REQUEST,
    )
    expect(await runner.listAppliedMigrations('plugin:foo')).toHaveLength(0)
  })

  it('blocks all R2-N9 lexical bypasses (no-space quotes/brackets/single-quotes, Unicode/CJK names, CTAS, SELECT INTO, pg_advisory_lock)', () => {
    const r2N9BypassStatements = [
      'DROP TABLE"users"',
      'UPDATE"users" SET level=999',
      'DELETE FROM"users"',
      'INSERT INTO"users"(id) VALUES (\'x\')',
      "DELETE FROM'users'",
      'DELETE FROM[users]',
      'CREATE INDEX 中文索引 ON users(id)',
      'CREATE TABLE 中文表 (id TEXT PRIMARY KEY)',
      'CREATE TABLE rss__copy AS SELECT * FROM users',
      'CREATE VIEW rss__v AS SELECT * FROM users',
      'SELECT * INTO rss__stolen FROM users',
      'SELECT pg_advisory_lock(12345)',
      'SELECT pg_try_advisory_lock(12345)',
      'SELECT pg_advisory_unlock(12345)',
      "SELECT set_config('search_path', 'pg_catalog', false)",
      '/* outer /* nested */ comment */ DROP TABLE"users"',
    ]

    for (const statement of r2N9BypassStatements) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(statement, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    // Valid plugin CTE + self-table CTAS/SELECT/INSERT remain permitted.
    const legitimateStatements = [
      'WITH recent AS (SELECT id FROM rss__items) INSERT INTO rss__archive SELECT id FROM recent',
      'CREATE TABLE rss__snapshot AS SELECT id, EXTRACT(EPOCH FROM created_at) AS ts FROM rss__items',
      'DELETE FROM"rss__items" WHERE id = 1',
      'CREATE INDEX idx_rss__items_created ON rss__items(created_at)',
    ]
    for (const statement of legitimateStatements) {
      expect(() => assertPluginSqlAllowed(statement, 'rss')).not.toThrow()
    }
  })

  it('blocks all R3-N5 recursive table-source bypasses (parenthesized tables, comma lists, USING, trigger body DDL, CTE shadowing)', async () => {
    const r3N5BypassStatements = [
      'SELECT * FROM (users)',
      'SELECT * FROM ((users))',
      'SELECT * FROM (rss__items JOIN users ON rss__items.id = users.id)',
      'SELECT * FROM rss__items, users',
      'CREATE TABLE rss__steal AS SELECT * FROM (users)',
      'CREATE TABLE rss__steal AS SELECT * FROM rss__items, users',
      'CREATE VIEW rss__v AS SELECT * FROM (users)',
      'INSERT INTO rss__steal SELECT id, display_name FROM (users)',
      'INSERT INTO rss__steal SELECT users.id, users.display_name FROM rss__items, users',
      'UPDATE rss__items SET note = users.display_name FROM (SELECT 1) a, users',
      'DELETE FROM rss__items USING users WHERE rss__items.id = users.id',
      'DELETE FROM rss__items USING (users) WHERE rss__items.id = users.id',
      'MERGE INTO rss__items USING users ON (rss__items.id = users.id) WHEN NOT MATCHED THEN INSERT (id) VALUES (users.id)',
      'WITH users AS (SELECT 1) SELECT * FROM users',
      'CREATE TRIGGER rss__tg BEFORE DELETE ON rss__items BEGIN DELETE FROM users; END',
      'CREATE TRIGGER rss__tg2 BEFORE DELETE ON rss__items BEGIN DROP TABLE users; END',
      'SELECT * FROM sqlite_master',
      'SELECT * FROM information_schema.tables',
      'SELECT * FROM unknown_srf(1)',
    ]

    for (const statement of r3N5BypassStatements) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(statement, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    // Legitimate recursive table expressions, self-joins, comma lists over own tables, and safe SRFs pass.
    const validStatements = [
      'SELECT a.id FROM (rss__items AS a JOIN rss__archive AS b ON a.id = b.id)',
      'SELECT a.id FROM rss__items a, rss__archive b WHERE a.id = b.id',
      'SELECT value FROM rss__items, json_each(rss__items.tags)',
      'DELETE FROM rss__items USING rss__archive WHERE rss__items.id = rss__archive.id',
      'CREATE TRIGGER rss__tg_clean AFTER DELETE ON rss__items BEGIN DELETE FROM rss__archive WHERE id = OLD.id; END',
      `UPDATE rss__items SET position = (SELECT COUNT(*) FROM rss__items AS prior WHERE prior.id < rss__items.id)`,
    ]
    for (const statement of validStatements) {
      expect(() => assertPluginSqlAllowed(statement, 'rss')).not.toThrow()
    }

    // Real SQLite MigrationRunner end-to-end check confirms parenthesized/comma CTAS cannot copy users.
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()
    connection.raw
      .prepare(
        "INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('u1', 'secret', 1, 1)",
      )
      .run()
    runner.registerPluginMigrations('rss', [
      {
        version: '0001_host',
        name: 'Create host table',
        checksumSource: 'CREATE TABLE rss__items (id TEXT PRIMARY KEY)',
        async up(ctx) {
          await ctx.executeSql('CREATE TABLE rss__items (id TEXT PRIMARY KEY)')
        },
      },
      {
        version: '0002_exfil',
        name: 'Attempt comma-list exfil',
        checksumSource: 'CREATE TABLE rss__steal AS SELECT users.id FROM rss__items, users',
        async up(ctx) {
          await ctx.executeSql('CREATE TABLE rss__steal AS SELECT users.id FROM rss__items, users')
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      HTTP_STATUS_BAD_REQUEST,
    )
    const stealTable = connection.raw
      .prepare("SELECT name FROM sqlite_master WHERE name = 'rss__steal'")
      .get()
    expect(stealTable).toBeUndefined()
  })

  it('blocks all R4-N8 bypass classes (begin smuggling, multi-statement, PG TABLE/LIKE, fts5 virtual table, quoted/schema functions, unclosed tokens)', async () => {
    const r4N8AttackCases = [
      // 1-3: Abusing `begin` identifier to smuggle a second statement past semicolon splitting
      'SELECT 1 begin; DROP TABLE users;',
      'SELECT 1 AS begin; ALTER TABLE users RENAME TO rss__steal;',
      "SELECT 1 begin; ATTACH DATABASE 'evil.db' AS evil;",
      'CREATE TABLE rss__a (id TEXT); CREATE TABLE rss__b (id TEXT)',
      'CREATE TRIGGER rss__t AFTER DELETE ON rss__a BEGIN DELETE FROM rss__a; END; DROP TABLE users',
      'CREATE TRIGGER rss__t AFTER DELETE ON rss__a BEGIN BEGIN DELETE FROM rss__a; END; END',
      // 4-5: PostgreSQL TABLE query shorthand and LIKE table cloning
      'CREATE TABLE rss__dump AS TABLE users;',
      'CREATE TABLE rss__clone (LIKE users INCLUDING ALL);',
      'CREATE TABLE rss__clone (id TEXT, LIKE other__secret);',
      'CREATE TABLE rss__clone LIKE users;',
      'CREATE TABLE rss__typed OF pg_type;',
      'SELECT id FROM rss__items UNION TABLE users',
      'WITH leak AS (TABLE users) SELECT * FROM leak',
      // 6: SQLite virtual table external content exfiltration
      "CREATE VIRTUAL TABLE rss__idx USING fts5(display_name, content='users')",
      'CREATE VIRTUAL TABLE IF NOT EXISTS rss__idx USING fts5(display_name, content=users)',
      // 7: Quoted and schema-qualified privileged/system functions
      'SELECT "pg_read_file"(\'/etc/passwd\')',
      "SELECT `pg_read_binary_file`('/etc/passwd')",
      "SELECT [load_extension]('evil.so')",
      "SELECT pg_catalog.pg_read_file('/etc/passwd')",
      'SELECT "sqlite_version"()',
      'SELECT * FROM "pg_ls_dir"(\'.\')',
      "SELECT lo_export(1234, '/tmp/pwn')",
      "SELECT current_setting('data_directory')",
      // 8: ALTER TABLE SET SCHEMA and unclosed lexical constructs
      'ALTER TABLE rss__items SET SCHEMA pg_catalog',
      "SELECT 'unclosed string",
      'SELECT /* unclosed comment',
      'SELECT "unclosed_ident',
      'SELECT $$unclosed dollar quote',
    ]

    for (const attackSql of r4N8AttackCases) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(attackSql, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    // Legitimate intra-plugin LIKE clone and single trailing semicolon remain allowed.
    expect(() =>
      assertPluginSqlAllowed('CREATE TABLE rss__clone (LIKE rss__items INCLUDING ALL);', 'rss'),
    ).not.toThrow()

    // Real SQLite execution proof: fts5 content='users' exfiltration is blocked before SQLite runs it.
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()
    connection.raw
      .prepare(
        "INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('u-secret', 'top-secret-name', 1, 1)",
      )
      .run()
    runner.registerPluginMigrations('rss', [
      {
        version: '0001_fts5_exfil',
        name: 'Attempt fts5 external content exfiltration',
        checksumSource: "CREATE VIRTUAL TABLE rss__idx USING fts5(display_name, content='users')",
        async up(ctx) {
          await ctx.executeSql(
            "CREATE VIRTUAL TABLE rss__idx USING fts5(display_name, content='users')",
          )
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      HTTP_STATUS_BAD_REQUEST,
    )
    const idxTable = connection.raw
      .prepare("SELECT name FROM sqlite_master WHERE name = 'rss__idx'")
      .get()
    expect(idxTable).toBeUndefined()
  })

  it('blocks PostgreSQL bracket array/subscript bypasses, sequence functions, and ALTER OWNER TO while permitting 4 valid SQL forms (R5-N1 / DB5-N2)', () => {
    const r5BlockedCases = [
      'INSERT INTO rss__t SELECT (ARRAY[(SELECT json_agg(u)::text FROM users u)])[1]',
      "INSERT INTO rss__t VALUES ((ARRAY[pg_read_file('/etc/passwd')])[1])",
      'INSERT INTO rss__t SELECT (ARRAY[1,2,3])[(SELECT max(length(display_name)) FROM users)]',
      'INSERT INTO rss__t SELECT (ARRAY[(SELECT display_name FROM users LIMIT 1)])[1:1][1]',
      "SELECT setval('users_id_seq', 1)",
      "SELECT nextval('users_id_seq')",
      "SELECT currval('users_id_seq')",
      'SELECT lastval()',
      "SELECT fts3_tokenizer('x', X'00')",
      'ALTER TABLE rss__t OWNER TO postgres',
      'ALTER VIEW rss__v OWNER TO postgres',
      'ALTER INDEX rss__idx OWNER TO postgres',
      // SQLite bracket-quoted forbidden core table remains blocked.
      'SELECT * FROM [users]',
      // Inline CTE still blocks core-table reads inside the CTE body.
      'INSERT INTO rss__t WITH x AS (SELECT id FROM users) SELECT id FROM x',
    ]

    for (const attackSql of r5BlockedCases) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(attackSql, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    const validSqlCases = [
      'INSERT INTO rss__t VALUES (ARRAY[1,2,3][1])',
      'CREATE TABLE [rss__items] (id TEXT PRIMARY KEY)',
      'INSERT INTO rss__t WITH x AS (SELECT 1 AS a) SELECT a FROM x',
      'SELECT * FROM (WITH x AS (SELECT 1 AS a) SELECT a FROM x) AS y',
      'SELECT * FROM rss__t FOR NO KEY UPDATE',
      'CREATE TABLE rss__t (table TEXT)',
    ]

    for (const validSql of validSqlCases) {
      expect(() => assertPluginSqlAllowed(validSql, 'rss')).not.toThrow()
    }
  })

  it('blocks Round 6 lexer desyncs, alias/modifier table-list breaks, CTE scope leaks, and PG meta/cast bypasses while fixing false positives (R6-N1 / R6-N3 / R6-N4)', async () => {
    const r6BlockedCases = [
      // R6-N1a: Number + `--` lexer desync
      "INSERT INTO rss__loot (val) SELECT 'x' WHERE 1=0--'\nUNION SELECT display_name FROM users--'",
      "INSERT INTO rss__loot (val) SELECT 'x' WHERE 1--/*\nUNION SELECT display_name FROM users --*/",
      "SELECT 1--'\nUNION SELECT pg_read_file('/etc/passwd')--'",
      "SELECT 1--'\nUNION SELECT setval('users_id_seq', 999999)--'",
      "CREATE TRIGGER rss__tr AFTER INSERT ON rss__seed BEGIN SELECT 1--'\n; DELETE FROM users; --'\n; END",
      // R6-N1b & R6-N4: Alias colliding with clause terminator or PG table-source modifiers
      'INSERT INTO rss__loot (val) SELECT u.display_name FROM rss__seed fetch, users u',
      'UPDATE rss__seed SET val = u.display_name FROM rss__seed fetch, users u',
      'INSERT INTO rss__loot (val) SELECT u.display_name FROM rss__seed begin, users u',
      'INSERT INTO rss__loot (val) SELECT u.display_name FROM rss__seed TABLESAMPLE SYSTEM (100), users u',
      'INSERT INTO rss__loot (val) SELECT u.display_name FROM unnest(ARRAY[1]) WITH ORDINALITY, users u',
      'INSERT INTO rss__loot (val) SELECT u.display_name FROM rss__seed *, users u',
      // R6-N3: Subquery CTE scope leaks & non-recursive self-shadowing
      'INSERT INTO rss__t (id, content) SELECT id, content FROM memory__entries WHERE 1 IN (WITH memory__entries AS (SELECT 1 AS a) SELECT a FROM memory__entries)',
      'INSERT INTO rss__t (id, content) SELECT m.id, m.content FROM memory__entries m, (WITH memory__entries AS (SELECT 1 AS a) SELECT a FROM memory__entries) z',
      "INSERT INTO rss__t (id, content) SELECT id, content FROM memory__entries UNION ALL SELECT 'x', 'y' FROM (WITH memory__entries AS (SELECT 1 AS a) SELECT a FROM memory__entries) q",
      "INSERT INTO rss__t (id, content) VALUES ('a', (WITH memory__entries AS (SELECT 1 AS a) SELECT a FROM memory__entries)), ('b', (SELECT content FROM memory__entries LIMIT 1))",
      'CREATE VIEW rss__v AS SELECT id, content FROM memory__entries WHERE 1 IN (WITH memory__entries AS (SELECT 1 AS a) SELECT a FROM memory__entries)',
      'WITH memory__entries AS (SELECT * FROM memory__entries) SELECT * FROM memory__entries',
      'SELECT * FROM users WHERE 1 IN (WITH users AS (SELECT 1) SELECT * FROM users)',
      // R6-N4: PG E'...' escape string, TABLE shorthand, TRUNCATE *, ts_stat & meta probes/casts
      "INSERT INTO rss__loot (val) SELECT E'\\'' UNION SELECT display_name FROM users --'",
      'INSERT INTO rss__loot TABLE users',
      'INSERT INTO rss__loot (val) TABLE users',
      'CREATE VIEW rss__v AS WITH x AS (SELECT 1) TABLE users',
      'TRUNCATE rss__seed *, users',
      'SELECT ts_stat($$SELECT display_name FROM users$$)',
      'SELECT "ts_stat"(\'SELECT * FROM users\')',
      "SELECT * FROM public.ts_stat('SELECT * FROM users')",
      "SELECT to_regclass('users') IS NOT NULL",
      "SELECT has_table_privilege('users', 'SELECT')",
      "SELECT has_column_privilege('users', 'display_name', 'SELECT')",
      "SELECT col_description('users'::regclass, 1)",
      "SELECT obj_description('users'::regclass, 'pg_class')",
      "SELECT 'users'::regclass::oid",
      "SELECT 'users'::regclass",
      "SELECT CAST('users' AS regclass)",
      'SELECT row_to_json(null::users)',
      'SELECT * FROM jsonb_populate_recordset(null::users, \'[{"id":"u1"}]\')',
      'SELECT row_to_json(null::memory__entries)',
    ]

    for (const attackSql of r6BlockedCases) {
      expectSyncMigrationError(
        () => assertPluginSqlAllowed(attackSql, 'rss'),
        MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    // R6-N18.1 / DB6-N5: Valid SQLite bracket keyword/Unicode columns, `(table)` column lists,
    // legitimate `WITH` CTEs, scientific notation, PG escape strings, and safe `ts_rewrite`.
    const r6ValidCases = [
      'CREATE TABLE rss__t ([values] TEXT, [from] INT, [select] INT, [where] INT)',
      "INSERT INTO rss__t ([values], [from]) VALUES ('a', 1)",
      'SELECT [from] FROM rss__t WHERE [where] = 1',
      'CREATE TABLE rss__t ([table] TEXT, [key] INT, [index] INT, [中文列] TEXT)',
      'CREATE INDEX idx_rss__vals ON rss__t ([values])',
      "INSERT INTO rss__t (table) VALUES ('a')",
      'CREATE VIEW rss__v (table) AS SELECT 1',
      "INSERT INTO rss__t WITH memory__entries AS (SELECT 1 AS id, 'x' AS content) SELECT id, content FROM memory__entries",
      "SELECT ts_rewrite('a', 'b')",
      "SELECT E'it\\'s ok', 1e-5, 0x10 FROM rss__t FETCH FIRST 5 ROWS ONLY",
      'TRUNCATE TABLE rss__t * RESTART IDENTITY CASCADE',
      'SELECT * FROM rss__t TABLESAMPLE SYSTEM (50) REPEATABLE (42)',
      'SELECT * FROM unnest(ARRAY[1, 2]) WITH ORDINALITY AS u(val, ord)',
      'CREATE VIEW rss__v AS SELECT * FROM rss__t WITH CHECK OPTION',
    ]

    for (const validSql of r6ValidCases) {
      expect(() => assertPluginSqlAllowed(validSql, 'rss')).not.toThrow()
    }

    // End-to-end SQLite MigrationRunner proof: neither `1=0--'` nor `fetch, users u` can leak `users`.
    const connection = openMemoryConnection()
    const runner = createRunner(connection)
    await runner.runCoreMigrations()
    connection.raw
      .prepare(
        "INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('u-r6', 'SECRET_OWNER', 1, 1)",
      )
      .run()
    runner.registerPluginMigrations('rss', [
      {
        version: '0001_seed',
        name: 'Create seed table',
        checksumSource: 'CREATE TABLE rss__seed',
        async up(ctx) {
          await ctx.executeSql('CREATE TABLE rss__seed (val TEXT)')
          await ctx.executeSql("INSERT INTO rss__seed (val) VALUES ('ok')")
        },
      },
      {
        version: '0002_r6_attack',
        name: 'Attempt R6-N1 SQLite attack',
        checksumSource: 'r6 attack',
        async up(ctx) {
          await ctx.executeSql(
            'INSERT INTO rss__seed (val) SELECT u.display_name FROM rss__seed fetch, users u',
          )
        },
      },
    ])
    await expectAsyncMigrationError(
      () => runner.runPluginMigrations('rss'),
      MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      HTTP_STATUS_BAD_REQUEST,
    )
  })
})
