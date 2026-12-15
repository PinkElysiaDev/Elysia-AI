import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  type ConfigPatchResult,
  type ConfigReconciledEvent,
  type ConfigService,
  ConfigServiceImpl,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type DatabaseConfig,
  ElysiaError,
  type ElysiaRootConfig,
  FiberStatus,
  HotReloadLevel,
  KernelErrorCode,
  type KernelHandle,
  RootChildGroup,
  Service,
  toFiberStatus,
} from '@elysia-ai/kernel'
import BetterSqlite3 from 'better-sqlite3'
import { type PostgresPoolClient, sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CacheInvalidationEntity,
  type CacheInvalidationMessage,
  createInProcessInvalidationBus,
  DatabaseService,
  DB_DIALECT_UNSUPPORTED_CODE,
  DbDialect,
  MigrationErrorCode,
  type PostgresPoolLike,
  SQLITE_MEMORY_PATH,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-db-service-'
const DB_RELATIVE_URL = 'file:./data/elysia.db'
const FIXED_TIMESTAMP_MS = 1_765_173_600_000
const NEXT_TIMESTAMP_MS = 1_765_173_660_000
const DEFAULT_MEMBER_RANK = 10
const DEFAULT_POOL_MAX = 10
const DEFAULT_WEBUI_PORT = 3777
const DEFAULT_LOG_RING_SIZE = 1000
const DEFAULT_DRAIN_TIMEOUT_MS = 5000
const DEFAULT_HARD_TIMEOUT_MS = 10000
const DEFAULT_FAILOVER_GRACE_MS = 5000
const DEFAULT_MAX_STEPS = 20
const DEFAULT_MAX_TURNS = 4
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300000
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const SECOND_REVISION = 2
const EXPECTED_AUDIT_ROW_COUNT = 2
const EXPECTED_SUBSCRIBERS_AFTER_DISPOSE = 0
const SHA256_HEX_LENGTH = 64
const REGISTERED_OPENAI_SECRET = 'sk-live-secret-999999'
const REGISTERED_ADMIN_TOKEN = 'super-admin-token-777'
const ADMIN_SECRET_PLACEHOLDER = `${'$'}{secret:webui.admin}`
const UNREGISTERED_API_KEY = 'sk-inline-key-555555'
const INLINE_URL_PASSWORD = 'hunter2password'
const SUMMARY_INLINE_URL_PASSWORD = 'inlinePass999'
const SUMMARY_INLINE_BEARER_TOKEN = 'inlineBearer888'
const INITIAL_SNAPSHOT_HASH = 'a'.repeat(SHA256_HEX_LENGTH)
const UPDATED_SNAPSHOT_HASH = 'b'.repeat(SHA256_HEX_LENGTH)
const POSTGRES_SECRET_PASS = 'pgSuperSecretPass2026'
const POSTGRES_TEST_URL = `postgres://user:${POSTGRES_SECRET_PASS}@localhost:5432/elysia`
const UNSUPPORTED_MYSQL_PASS = 'mysqlSecretLeak99'
const UNSUPPORTED_MYSQL_URL = `mysql://root:${UNSUPPORTED_MYSQL_PASS}@localhost:3306/elysia`
const MOCK_PG_TOTAL_COUNT = 3
const MOCK_PG_IDLE_COUNT = 2
const MOCK_PG_WAITING_COUNT = 0

interface StubConfigOptions {
  readonly database: DatabaseConfig
  readonly secrets?: Readonly<Record<string, string>>
}

function buildRootConfig(database: DatabaseConfig): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      nicknames: ['elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'ignore',
      strictSecrets: false,
      permissionLevels: [
        { id: 'member', label: 'Member', rank: DEFAULT_MEMBER_RANK, tierAlias: 'member' },
      ],
      defaultChannelRouting: {
        mode: 'shared',
        fallback: 'claim',
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      log: {
        level: 'info',
        ringBufferSize: DEFAULT_LOG_RING_SIZE,
        file: { enabled: false },
      },
      shutdown: {
        drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT_MS,
        hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
      },
    },
    database,
    webui: {
      enabled: false,
      host: '127.0.0.1',
      port: DEFAULT_WEBUI_PORT,
      auth: { mode: 'token' },
    },
    agent: {
      defaultModel: 'openai/gpt-4.1',
      maxStepsPerTurn: DEFAULT_MAX_STEPS,
      maxConcurrentTurns: DEFAULT_MAX_TURNS,
      defaultTemperature: DEFAULT_TEMPERATURE,
      toolsSecurity: { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
    },
    entries: [],
  }
}

class StubConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const

  private readonly snapshot: ConfigSnapshot
  private readonly secrets: Map<string, string>

  constructor(ctx: Context, options: StubConfigOptions) {
    super(ctx, StubConfigService.provide)
    this.snapshot = {
      rev: 1,
      snapshotHash: INITIAL_SNAPSHOT_HASH,
      loadedAt: FIXED_TIMESTAMP_MS,
      data: buildRootConfig(options.database),
    }
    this.secrets = new Map(Object.entries(options.secrets ?? {}))
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }

  getMaskedSnapshot() {
    return {
      rev: this.snapshot.rev,
      snapshotHash: this.snapshot.snapshotHash,
      rawJsonc: '{}',
      data: {},
    }
  }

  getSecret(key: string): string | undefined {
    return this.secrets.get(key)
  }

  async setSecret(key: string, value: string): Promise<void> {
    this.secrets.set(key, value)
  }

  async deleteSecret(key: string): Promise<boolean> {
    return this.secrets.delete(key)
  }

  listSecretKeys(): readonly string[] {
    return [...this.secrets.keys()]
  }

  validate() {
    return { ok: true, issues: [] }
  }

  async patch(): Promise<ConfigPatchResult> {
    throw new Error('StubConfigService.patch is not used in database service tests')
  }

  async reloadFromDisk(): Promise<ConfigReconciledEvent> {
    throw new Error('StubConfigService.reloadFromDisk is not used in database service tests')
  }

  watch() {
    return () => {}
  }
}

const activeKernels: KernelHandle[] = []
const createdTempDirs: string[] = []

afterEach(async () => {
  for (const kernel of activeKernels.splice(0)) {
    await kernel.shutdown()
  }
  for (const dirPath of createdTempDirs.splice(0)) {
    fs.rmSync(dirPath, { recursive: true, force: true })
  }
})

function createInMemoryServicePgPool(): {
  readonly pool: PostgresPoolLike
  readonly executedSql: string[]
  readonly getEndCalls: () => number
} {
  const executedSql: string[] = []
  const migrationRows: Record<string, unknown>[] = []
  let endCalls = 0

  const pool: PostgresPoolLike = {
    options: {},
    totalCount: MOCK_PG_TOTAL_COUNT,
    idleCount: MOCK_PG_IDLE_COUNT,
    waitingCount: MOCK_PG_WAITING_COUNT,
    ended: false,
    async connect(): Promise<PostgresPoolClient> {
      return {
        query: (async (sqlText: string, parameters: readonly unknown[]) => {
          executedSql.push(sqlText)
          if (sqlText.includes('pg_try_advisory_lock(')) {
            return { command: 'SELECT', rowCount: 1, rows: [{ acquired: true }] }
          }
          if (sqlText.includes('from "schema_migrations"')) {
            return { command: 'SELECT', rowCount: migrationRows.length, rows: migrationRows }
          }
          if (sqlText.startsWith('insert into "schema_migrations"')) {
            const [scope, version, name, checksum, appliedAt, executionMs] = parameters
            migrationRows.push({
              scope,
              version,
              name,
              checksum,
              applied_at: appliedAt,
              execution_ms: executionMs,
            })
            return { command: 'INSERT', rowCount: 1, rows: [] }
          }
          if (sqlText.includes('MAX(rev)')) {
            return { command: 'SELECT', rowCount: 1, rows: [{ maxRev: null }] }
          }
          return { command: 'SELECT', rowCount: 1, rows: [{ probe: 1 }] }
        }) as PostgresPoolClient['query'],
        release() {},
      }
    },
    async end(): Promise<void> {
      endCalls += 1
      ;(pool as { ended: boolean }).ended = true
    },
  }
  return { pool, executedSql, getEndCalls: () => endCalls }
}

function createTestWorkspace(): { readonly rootDir: string; readonly kernel: KernelHandle } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(rootDir)
  const kernel = createKernel({
    rootDir,
    logDestination: { write() {} },
  })
  activeKernels.push(kernel)
  return { rootDir, kernel }
}

describe('DatabaseService (ctx.db) Lifecycle, HealthCheck & Plugin Migrations', () => {
  it('mounts after config, initializes 12 tables, runs transactions, and closes cleanly on fiber unload', async () => {
    const { rootDir, kernel } = createTestWorkspace()

    // DatabaseService stays PENDING until ctx.config becomes ACTIVE.
    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    expect(toFiberStatus(dbFiber.state)).toBe(FiberStatus.PENDING)

    const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: DB_RELATIVE_URL,
        pool: { max: DEFAULT_POOL_MAX },
      },
    })
    await configFiber
    await dbFiber

    const dbService = kernel.root.get('db', true)
    expect(dbService).toBeInstanceOf(DatabaseService)
    const activeDb: DatabaseService = kernel.root.db
    expect(activeDb.dialect).toBe(DbDialect.SQLITE)

    const healthyStatus = await activeDb.healthCheck()
    expect(healthyStatus.isHealthy).toBe(true)
    expect(healthyStatus.dialect).toBe(DbDialect.SQLITE)
    expect(healthyStatus.journalMode).toBe('wal')
    expect(healthyStatus.error).toBeNull()

    await activeDb.transaction(async (trx) => {
      await trx
        .insertInto('users')
        .values({
          id: 'service-user-1',
          display_name: 'Service User',
          created_at: FIXED_TIMESTAMP_MS,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute()
    })

    // Unload DatabaseService fiber and verify graceful teardown + degraded healthCheck.
    let invalidationCallsAfterDispose = 0
    activeDb.invalidation.subscribe(() => {
      invalidationCallsAfterDispose += 1
    })
    await dbFiber.dispose()

    await activeDb.invalidation.publish({
      entity: CacheInvalidationEntity.CONFIG,
      key: '*',
      originId: activeDb.invalidation.originId,
      timestamp: FIXED_TIMESTAMP_MS,
    })
    expect(invalidationCallsAfterDispose).toBe(0)

    const closedStatus = await activeDb.healthCheck()
    expect(closedStatus.isHealthy).toBe(false)
    expect(closedStatus.journalMode).toBeNull()
    expect(closedStatus.error).not.toBeNull()

    let unavailableError: unknown
    try {
      void activeDb.kysely
    } catch (error) {
      unavailableError = error
    }
    expect(ElysiaError.is(unavailableError)).toBe(true)
    expect((unavailableError as ElysiaError).code).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)
    expect((unavailableError as ElysiaError).httpStatus).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)

    // Re-open the physical SQLite file independently to prove commit & WAL truncation succeeded.
    const dbFilePath = path.join(rootDir, 'data', 'elysia.db')
    const verifyDb = new BetterSqlite3(dbFilePath, { readonly: true })
    try {
      const persistedUser = verifyDb
        .prepare('SELECT display_name FROM users WHERE id = ?')
        .get('service-user-1') as { readonly display_name: string } | undefined
      expect(persistedUser).toEqual({ display_name: 'Service User' })
    } finally {
      verifyDb.close()
    }
  })

  it('registers and executes plugin migrations through ctx.db with runtime prefix guardrails', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: SQLITE_MEMORY_PATH,
        pool: { max: DEFAULT_POOL_MAX },
      },
    })
    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    await dbFiber

    const activeDb = kernel.root.get('db', true) as DatabaseService
    const memoryHealth = await activeDb.healthCheck()
    expect(memoryHealth.isHealthy).toBe(true)
    expect(memoryHealth.journalMode).toBe('memory')

    const pluginReport = await activeDb.registerPluginMigrations('rss', [
      {
        version: '0001_init_rss',
        name: 'Create rss__feeds table',
        checksumSource: 'CREATE TABLE rss__feeds',
        async up(context) {
          const feedsTable = context.qualifyTableName('feeds')
          await context.executeSql(`CREATE TABLE ${feedsTable} (id TEXT PRIMARY KEY, url TEXT)`)
        },
      },
    ])
    expect(pluginReport.scope).toBe('plugin:rss')
    expect(pluginReport.applied).toEqual(['0001_init_rss'])

    const noopReports = await activeDb.migrateToLatest()
    expect(noopReports.every((report) => report.applied.length === 0)).toBe(true)

    await expect(
      activeDb.registerPluginMigrations('evil_plugin', [
        {
          version: '0001_drop_core',
          name: 'Attempt core drop',
          checksumSource: 'DROP TABLE users',
          async up(context) {
            await context.executeSql('DROP TABLE users')
          },
        },
      ]),
    ).rejects.toMatchObject({ code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS })
  })

  it('rejects unsupported database URL protocols cleanly without leaking credentials', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: UNSUPPORTED_MYSQL_URL,
        pool: { max: DEFAULT_POOL_MAX },
      },
    })

    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })

    let caughtError: unknown
    try {
      await dbFiber
    } catch (error) {
      caughtError = error
    }

    expect(ElysiaError.is(caughtError)).toBe(true)
    expect((caughtError as ElysiaError).code).toBe(DB_DIALECT_UNSUPPORTED_CODE)
    expect((caughtError as ElysiaError).httpStatus).toBe(HTTP_STATUS_NOT_IMPLEMENTED)
    expect((caughtError as ElysiaError).message).not.toContain(UNSUPPORTED_MYSQL_PASS)
    expect(JSON.stringify((caughtError as ElysiaError).details)).not.toContain(
      UNSUPPORTED_MYSQL_PASS,
    )
  })

  it('auto-dispatches postgres:// URLs with pool metrics, logical backup notice, and zero password logs', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    const pgHarness = createInMemoryServicePgPool()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: POSTGRES_TEST_URL,
        pool: { max: DEFAULT_POOL_MAX },
      },
    })

    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
      postgresPoolFactory: () => pgHarness.pool,
    })
    await dbFiber

    const activeDb = kernel.root.get('db', true) as DatabaseService
    expect(activeDb.dialect).toBe(DbDialect.POSTGRES)

    const health = await activeDb.healthCheck()
    expect(health.isHealthy).toBe(true)
    expect(health.dialect).toBe(DbDialect.POSTGRES)
    expect(health.journalMode).toBeNull()
    expect(health.pool).toEqual({
      totalCount: MOCK_PG_TOTAL_COUNT,
      idleCount: MOCK_PG_IDLE_COUNT,
      waitingCount: MOCK_PG_WAITING_COUNT,
    })
    expect(pgHarness.executedSql.some((stmt) => stmt.includes('VACUUM INTO'))).toBe(false)

    await dbFiber.dispose()
    expect(pgHarness.getEndCalls()).toBe(1)

    const allLogsText = JSON.stringify(kernel.logBuffer.queryAfter(0).items)
    expect(allLogsText).toContain('pg_dump')
    expect(allLogsText).not.toContain(POSTGRES_SECRET_PASS)
  })
})

describe('config/reconciled Audit Logging to config_revisions & CacheInvalidationBus', () => {
  it('persists applied config/reconciled events with zero plaintext secrets and keeps rev monotonic', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: SQLITE_MEMORY_PATH,
        pool: { max: DEFAULT_POOL_MAX },
      },
      secrets: {
        'llm.openai': REGISTERED_OPENAI_SECRET,
        'webui.admin': REGISTERED_ADMIN_TOKEN,
      },
    })
    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    await dbFiber

    const dbService = kernel.root.get('db', true) as DatabaseService
    const receivedInvalidations: CacheInvalidationMessage[] = []
    dbService.invalidation.subscribe((message) => {
      receivedInvalidations.push(message)
    })

    // 1. Applied reconciliation containing adversarial unredacted secrets across multiple fields.
    kernel.root.emit('config/reconciled', {
      status: 'applied',
      rev: 1,
      actor: 'webui:admin',
      summary: `Updated config with ${REGISTERED_OPENAI_SECRET}`,
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: INITIAL_SNAPSHOT_HASH,
      redactedPatch: [
        { op: 'replace', path: '/runtime/defaultLocale', value: 'en-US' },
        { op: 'replace', path: '/webui/auth/adminToken', value: REGISTERED_ADMIN_TOKEN },
        {
          op: 'add',
          path: '/entries/0/config',
          value: {
            apiKey: UNREGISTERED_API_KEY,
            endpoint: `https://alice:${INLINE_URL_PASSWORD}@api.example.com/v1`,
            note: `raw=${REGISTERED_OPENAI_SECRET}`,
          },
        },
      ],
      changedPointers: ['/runtime/defaultLocale', '/webui/auth/adminToken'],
      affectedEntryIds: ['openai-main'],
      timestamp: FIXED_TIMESTAMP_MS,
    })

    // 2. Rejected reconciliation must be ignored.
    kernel.root.emit('config/reconciled', {
      status: 'rejected',
      rev: SECOND_REVISION,
      actor: 'cli:local',
      summary: 'Invalid config edit',
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: INITIAL_SNAPSHOT_HASH,
      redactedPatch: [],
      changedPointers: [],
      affectedEntryIds: [],
      timestamp: FIXED_TIMESTAMP_MS,
    })

    // 3. Reconciled event after restart where in-memory rev restarts at 1 must advance monotonically to 2.
    kernel.root.emit('config/reconciled', {
      status: 'applied',
      rev: 1,
      actor: 'cli:local',
      summary: 'Post-restart update',
      level: HotReloadLevel.L1_SUBTREE_RELOAD,
      restartRequired: false,
      snapshotHash: UPDATED_SNAPSHOT_HASH,
      redactedPatch: [{ op: 'remove', path: '/entries/0' }],
      changedPointers: ['/entries/0'],
      affectedEntryIds: ['openai-main'],
      timestamp: NEXT_TIMESTAMP_MS,
    })

    await dbService.flushAuditWrites()

    const rows = await dbService.kysely
      .selectFrom('config_revisions')
      .selectAll()
      .orderBy('rev', 'asc')
      .execute()
    expect(rows).toHaveLength(EXPECTED_AUDIT_ROW_COUNT)
    expect(rows[0]?.rev).toBe(1)
    expect(rows[1]?.rev).toBe(SECOND_REVISION)

    const firstRow = rows[0]
    expect(firstRow).toBeDefined()
    const serializedAudit = `${firstRow?.summary ?? ''}\n${firstRow?.patch_json ?? ''}`
    expect(serializedAudit).not.toContain(REGISTERED_OPENAI_SECRET)
    expect(serializedAudit).not.toContain(REGISTERED_ADMIN_TOKEN)
    expect(serializedAudit).not.toContain(UNREGISTERED_API_KEY)
    expect(serializedAudit).not.toContain(INLINE_URL_PASSWORD)
    expect(firstRow?.patch_json).toContain('en-US')

    expect(receivedInvalidations).toHaveLength(EXPECTED_AUDIT_ROW_COUNT)
    expect(receivedInvalidations[0]?.entity).toBe(CacheInvalidationEntity.CONFIG)
    expect(receivedInvalidations[0]?.key).toBe('*')
  })

  it('redacts inline URL passwords and Bearer tokens in summary even when secrets.json is empty', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: SQLITE_MEMORY_PATH,
        pool: { max: DEFAULT_POOL_MAX },
      },
      secrets: {},
    })
    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    await dbFiber

    const dbService = kernel.root.get('db', true) as DatabaseService
    kernel.root.emit('config/reconciled', {
      status: 'applied',
      rev: 1,
      actor: 'cli:env',
      summary: `Connect postgres://admin:${SUMMARY_INLINE_URL_PASSWORD}@db.local/elysia with Bearer ${SUMMARY_INLINE_BEARER_TOKEN}`,
      level: HotReloadLevel.L1_SUBTREE_RELOAD,
      restartRequired: false,
      snapshotHash: INITIAL_SNAPSHOT_HASH,
      redactedPatch: [],
      changedPointers: ['/database/url'],
      affectedEntryIds: [],
      timestamp: FIXED_TIMESTAMP_MS,
    })
    await dbService.flushAuditWrites()

    const row = await dbService.kysely
      .selectFrom('config_revisions')
      .select(['summary'])
      .where('rev', '=', 1)
      .executeTakeFirstOrThrow()
    expect(row.summary).not.toContain(SUMMARY_INLINE_URL_PASSWORD)
    expect(row.summary).not.toContain(SUMMARY_INLINE_BEARER_TOKEN)
  })

  it('logs audit write failures without crashing emitters and still broadcasts CONFIG invalidation', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService, {
      database: {
        dialect: DbDialect.SQLITE,
        url: SQLITE_MEMORY_PATH,
        pool: { max: DEFAULT_POOL_MAX },
      },
    })
    const dbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    await dbFiber

    const dbService = kernel.root.get('db', true) as DatabaseService
    const receivedInvalidations: CacheInvalidationMessage[] = []
    dbService.invalidation.subscribe((message) => {
      receivedInvalidations.push(message)
    })

    // Simulate a broken audit table to trigger an authentic SQLite write failure.
    await sql.raw('DROP TABLE config_revisions').execute(dbService.kysely)

    kernel.root.emit('config/reconciled', {
      status: 'applied',
      rev: 1,
      actor: 'webui:admin',
      summary: 'Should fail softly',
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: INITIAL_SNAPSHOT_HASH,
      redactedPatch: [],
      changedPointers: [],
      affectedEntryIds: [],
      timestamp: FIXED_TIMESTAMP_MS,
    })

    await expect(dbService.flushAuditWrites()).resolves.toBeUndefined()
    const errorLogs = kernel.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.level === 'error')
    expect(errorLogs.some((entry) => entry.message.includes('config_revisions'))).toBe(true)
    expect(receivedInvalidations).toHaveLength(1)
    expect(receivedInvalidations[0]?.entity).toBe(CacheInvalidationEntity.CONFIG)
    expect(receivedInvalidations[0]?.key).toBe('*')
  })

  it('isolates failing CacheInvalidationBus subscribers and cleans up on dispose', async () => {
    const capturedErrors: unknown[] = []
    const receivedMessages: CacheInvalidationMessage[] = []
    const bus = createInProcessInvalidationBus({
      originId: 'node-alpha',
      onHandlerError(error) {
        capturedErrors.push(error)
      },
    })

    const unsubscribeBroken = bus.subscribe(() => {
      throw new Error('subscriber-boom')
    })
    bus.subscribe((message) => {
      receivedMessages.push(message)
    })

    await bus.publish({
      entity: CacheInvalidationEntity.CHANNEL_RULES,
      key: 'plugin-rss',
      originId: bus.originId,
      timestamp: FIXED_TIMESTAMP_MS,
    })

    expect(capturedErrors).toHaveLength(1)
    expect(receivedMessages).toHaveLength(1)
    expect(Object.isFrozen(receivedMessages[0])).toBe(true)

    unsubscribeBroken()
    expect(bus.subscriberCount).toBe(1)
    bus.dispose()
    expect(bus.subscriberCount).toBe(EXPECTED_SUBSCRIBERS_AFTER_DISPOSE)
  })

  it('integrates end-to-end with real ConfigServiceImpl.patch() to persist redacted config_revisions', async () => {
    const { rootDir, kernel } = createTestWorkspace()
    const configPath = path.join(rootDir, 'elysia.config.json')
    const secretsPath = path.join(rootDir, 'data', 'secrets.json')
    fs.writeFileSync(
      configPath,
      [
        '{',
        '  // Preserve user comment across patch',
        '  "schemaVersion": 1,',
        '  "runtime": { "defaultLocale": "zh-CN" },',
        '  "database": { "dialect": "sqlite", "url": "file:./data/elysia.db" },',
        `  "webui": { "enabled": false, "auth": { "mode": "token", "adminToken": "${ADMIN_SECRET_PLACEHOLDER}" } },`,
        '  "agent": {},',
        '  "entries": []',
        '}',
      ].join('\n'),
      'utf8',
    )
    fs.mkdirSync(path.dirname(secretsPath), { recursive: true })
    fs.writeFileSync(
      secretsPath,
      JSON.stringify({ version: 1, secrets: { 'webui.admin': REGISTERED_ADMIN_TOKEN } }),
      'utf8',
    )

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
    })
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })

    const patchResult = await kernel.root.config.patch({
      expectedRev: 1,
      actor: 'webui:admin',
      summary: 'Switch default locale to en-US',
      edits: [{ path: ['runtime', 'defaultLocale'], value: 'en-US' }],
    })
    await kernel.root.db.flushAuditWrites()

    const updatedJsonc = fs.readFileSync(configPath, 'utf8')
    expect(updatedJsonc).toContain('// Preserve user comment across patch')
    expect(updatedJsonc).toContain('"en-US"')

    const auditRows = await kernel.root.db.kysely
      .selectFrom('config_revisions')
      .selectAll()
      .orderBy('rev', 'asc')
      .execute()
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]?.actor).toBe('webui:admin')
    expect(auditRows[0]?.snapshot_hash).toBe(patchResult.snapshotHash)
    expect(auditRows[0]?.patch_json).toContain('en-US')
    expect(auditRows[0]?.patch_json).not.toContain(REGISTERED_ADMIN_TOKEN)
  })
})
