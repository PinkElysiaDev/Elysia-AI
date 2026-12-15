import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  type ConfigPatchResult,
  type ConfigReconciledEvent,
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type DatabaseConfig,
  ElysiaError,
  type ElysiaRootConfig,
  HotReloadLevel,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { type PostgresPoolClient, type PostgresQueryResult, sql } from 'kysely'
import { type PoolConfig, types as pgGlobalTypes } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  assertPluginSqlAllowed,
  assertPostgresCompatibleSql,
  buildInsertIgnoreStatement,
  buildLockingClause,
  buildPostgresPoolConfig,
  CORE_MIGRATION_SCOPE,
  computeMigrationScopeLockKey,
  createPgInt8Parser,
  createPgJsonbParser,
  createPgTypeOverrides,
  createPostgresConnection,
  DatabaseService,
  DB_DIALECT_MISMATCH_CODE,
  DB_DIALECT_UNSUPPORTED_CODE,
  DB_PG_SQL_INCOMPATIBLE_CODE,
  DbDialect,
  DEFAULT_PG_APPLICATION_NAME,
  DEFAULT_PG_CONNECTION_TIMEOUT_MS,
  DEFAULT_PG_IDLE_TIMEOUT_MS,
  DEFAULT_PG_POOL_MAX,
  DEFAULT_PG_POOL_MIN,
  decodeJsonbColumn,
  describePreMigrationBackupStrategy,
  detectDialectFromUrl,
  encodeJsonbParameter,
  extractDatabaseUrlSecrets,
  findSqliteOnlySyntaxLeaks,
  formatJsonColumnDefault,
  getDialectColumnTypes,
  Int8OverflowStrategy,
  isPostgresUrl,
  isSqliteUrl,
  JsonbReadMode,
  MigrationError,
  MigrationErrorCode,
  MigrationRunner,
  PG_CONFIG_REVISIONS_LOCK_KEY,
  PG_OID_INT8,
  PG_OID_JSON,
  PG_OID_JSONB,
  PostgresErrorCode,
  PostgresLockMode,
  type PostgresPoolLike,
  PostgresTransactionIsolation,
  type PreMigrationBackupGuidance,
  parsePgInt8,
  parsePgJsonb,
  redactDatabaseUrl,
  redactPostgresUrl,
  resolveConfiguredDialect,
  resolveSqliteFilename,
  rewriteInsertIgnoreForDialect,
  runDialectWriteTransaction,
  SQLITE_MEMORY_PATH,
  sanitizeDatabaseErrorMessage,
} from '../src/index.ts'

const PG_SECRET_PASSWORD = 's3cr3tPGPassword!2026'
const PG_ENCODED_PASSWORD = 'p%40ss%3Aword99'
const PG_DECODED_PASSWORD = 'p@ss:word99'
const PG_SHORT_PASSWORD = 'pw1'
const PG_TEST_URL = `postgres://elysia_admin:${PG_SECRET_PASSWORD}@db.internal:5432/elysia_prod?sslmode=require`
const PG_ENCODED_URL = `postgresql://alice:${PG_ENCODED_PASSWORD}@10.0.0.5:5433/app?password=querySecret42`
const PG_SHORT_PW_URL = `postgres://dev:${PG_SHORT_PASSWORD}@localhost:5432/devdb`
const PG_MALFORMED_URL = `postgres://bad:${PG_SECRET_PASSWORD}@[invalid-host/db`
const PG_AT_PASSWORD = 'p@ssSuperSecret99'
const PG_MALFORMED_AT_URL = `postgres://admin:${PG_AT_PASSWORD}@bad host/db`
const PG_MULTI_AT_URL = 'postgres://admin:a@b@c@db.internal:5432/elysia'
const PG_NO_HOST_URL = 'postgres:///elysia_without_host'
const MYSQL_UNSUPPORTED_URL = 'mysql://root:mySqlSecret99@db.local:3306/elysia'
const UTC_TIMESTAMP_MS = 1_765_173_600_123
const NEGATIVE_INT8_SAMPLE = -42
const INT8_OVERFLOW_POSITIVE = '9007199254740992'
const INT8_MAX_SIGNED_64 = '9223372036854775807'
const INT8_OVERFLOW_NEGATIVE = '-9007199254740992'
const INT8_MIN_SIGNED_64 = '-9223372036854775808'
const SAMPLE_INPUT_TOKENS = 12
const SAMPLE_OUTPUT_TOKENS = 34
const CUSTOM_POOL_MAX = 16
const CUSTOM_POOL_MIN = 2
const CUSTOM_IDLE_TIMEOUT_MS = 15_000
const CUSTOM_CONN_TIMEOUT_MS = 4_000
const INVALID_POOL_MAX_ZERO = 0
const INVALID_NEGATIVE_TIMEOUT = -50
const MOCK_TOTAL_CLIENTS = 6
const MOCK_IDLE_CLIENTS = 4
const MOCK_WAITING_CLIENTS = 1
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const AUDIT_TEST_TEMP_PREFIX = 'elysia-pg-audit-lock-'
const AUDIT_SHA256_LENGTH = 64
const AUDIT_DEFAULT_RANK = 10
const AUDIT_DEFAULT_PORT = 3777
const AUDIT_DEFAULT_RING_SIZE = 1000
const AUDIT_DEFAULT_DRAIN_MS = 5000
const AUDIT_DEFAULT_HARD_MS = 10000
const AUDIT_DEFAULT_FAILOVER_MS = 5000
const AUDIT_DEFAULT_MAX_STEPS = 20
const AUDIT_DEFAULT_MAX_TURNS = 4
const AUDIT_DEFAULT_TEMP = 0.7
const AUDIT_DEFAULT_APPROVAL_MS = 300000

interface RecordedQueryCall {
  readonly clientId: number
  readonly sql: string
  readonly parameters: readonly unknown[]
}

interface FakePgPoolOptions {
  readonly totalCount?: number
  readonly idleCount?: number
  readonly waitingCount?: number
  readonly connectError?: Error
  readonly endError?: Error
  readonly onQuery?: (
    sqlText: string,
    parameters: readonly unknown[],
  ) => Promise<PostgresQueryResult<Record<string, unknown>>>
}

class FakePgPool extends EventEmitter implements PostgresPoolLike {
  readonly options: PoolConfig
  readonly totalCount: number
  readonly idleCount: number
  readonly waitingCount: number
  readonly executedQueries: RecordedQueryCall[] = []
  ended = false
  endCallCount = 0

  private nextClientId = 0
  private readonly connectError: Error | undefined
  private readonly endError: Error | undefined
  private readonly onQuery: FakePgPoolOptions['onQuery']

  constructor(config: PoolConfig, opts: FakePgPoolOptions = {}) {
    super()
    this.options = config
    this.totalCount = opts.totalCount ?? MOCK_TOTAL_CLIENTS
    this.idleCount = opts.idleCount ?? MOCK_IDLE_CLIENTS
    this.waitingCount = opts.waitingCount ?? MOCK_WAITING_CLIENTS
    this.connectError = opts.connectError
    this.endError = opts.endError
    this.onQuery = opts.onQuery
  }

  async connect(): Promise<PostgresPoolClient> {
    if (this.connectError) {
      throw this.connectError
    }
    this.nextClientId += 1
    const clientId = this.nextClientId
    const executedQueries = this.executedQueries
    const onQuery = this.onQuery
    const client: PostgresPoolClient = {
      query: (async (sqlOrConfig: unknown, parameters?: readonly unknown[]) => {
        const sqlText =
          typeof sqlOrConfig === 'string'
            ? sqlOrConfig
            : String((sqlOrConfig as { readonly text?: unknown }).text ?? '')
        const normalizedParams = parameters ?? []
        executedQueries.push({ clientId, sql: sqlText, parameters: [...normalizedParams] })
        if (onQuery) {
          return onQuery(sqlText, normalizedParams)
        }
        return { command: 'SELECT', rowCount: 1, rows: [{ probe: 1 }] }
      }) as PostgresPoolClient['query'],
      release() {},
    }
    return client
  }

  async end(): Promise<void> {
    this.endCallCount += 1
    this.ended = true
    if (this.endError) {
      throw this.endError
    }
  }
}

function createFakePoolFactory(opts: FakePgPoolOptions = {}): {
  readonly factory: (config: PoolConfig) => FakePgPool
  readonly getCreatedPool: () => FakePgPool
} {
  let createdPool: FakePgPool | null = null
  return {
    factory(config: PoolConfig): FakePgPool {
      createdPool = new FakePgPool(config, opts)
      return createdPool
    },
    getCreatedPool(): FakePgPool {
      if (!createdPool) {
        throw new Error('Expected FakePgPool factory to have been invoked')
      }
      return createdPool
    },
  }
}

function captureSyncElysiaError(action: () => unknown): ElysiaError {
  let caught: unknown
  try {
    action()
  } catch (error) {
    caught = error
  }
  expect(ElysiaError.is(caught)).toBe(true)
  return caught as ElysiaError
}

describe('PostgreSQL INT8 (OID 20) Safe Parser', () => {
  it('converts in-range INT8 integers and UTC millisecond timestamps to safe JS numbers', () => {
    expect(parsePgInt8('0')).toBe(0)
    expect(parsePgInt8(String(NEGATIVE_INT8_SAMPLE))).toBe(NEGATIVE_INT8_SAMPLE)
    expect(parsePgInt8(String(UTC_TIMESTAMP_MS))).toBe(UTC_TIMESTAMP_MS)
    expect(parsePgInt8(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER)
    expect(parsePgInt8(String(Number.MIN_SAFE_INTEGER))).toBe(Number.MIN_SAFE_INTEGER)
    expect(Number.isSafeInteger(parsePgInt8(String(Number.MAX_SAFE_INTEGER)))).toBe(true)
  })

  it('rejects values outside Number.MAX_SAFE_INTEGER by default to prevent silent truncation', () => {
    const overflowCases = [
      INT8_OVERFLOW_POSITIVE,
      INT8_MAX_SIGNED_64,
      INT8_OVERFLOW_NEGATIVE,
      INT8_MIN_SIGNED_64,
    ]
    for (const rawOverflow of overflowCases) {
      const error = captureSyncElysiaError(() => parsePgInt8(rawOverflow))
      expect(error.code).toBe(PostgresErrorCode.INT8_OUT_OF_SAFE_RANGE)
    }
  })

  it('supports explicit bigint and string overflow strategies and rejects malformed INT8 text', () => {
    const bigintParser = createPgInt8Parser(Int8OverflowStrategy.BIGINT)
    expect(bigintParser(INT8_OVERFLOW_POSITIVE)).toBe(BigInt(INT8_OVERFLOW_POSITIVE))
    expect(bigintParser(INT8_MAX_SIGNED_64)).toBe(BigInt(INT8_MAX_SIGNED_64))
    expect(bigintParser(INT8_MIN_SIGNED_64)).toBe(BigInt(INT8_MIN_SIGNED_64))
    expect(bigintParser(String(UTC_TIMESTAMP_MS))).toBe(UTC_TIMESTAMP_MS)

    const stringParser = createPgInt8Parser(Int8OverflowStrategy.STRING)
    expect(stringParser(INT8_OVERFLOW_POSITIVE)).toBe(INT8_OVERFLOW_POSITIVE)
    expect(stringParser(INT8_OVERFLOW_NEGATIVE)).toBe(INT8_OVERFLOW_NEGATIVE)

    for (const malformed of ['', '12.34', 'abc', '1e20', 'NaN']) {
      const error = captureSyncElysiaError(() => parsePgInt8(malformed))
      expect(error.code).toBe(PostgresErrorCode.INT8_INVALID_FORMAT)
    }
  })

  it('registers isolated per-pool TypeOverrides without mutating global pg.types', () => {
    const originalGlobalInt8 = pgGlobalTypes.getTypeParser(PG_OID_INT8 as never, 'text')
    const originalGlobalJsonb = pgGlobalTypes.getTypeParser(PG_OID_JSONB as never, 'text')

    const overrides = createPgTypeOverrides()
    const poolInt8Parser = overrides.getTypeParser(PG_OID_INT8 as never, 'text')
    const poolJsonbParser = overrides.getTypeParser(PG_OID_JSONB as never, 'text')
    const poolJsonParser = overrides.getTypeParser(PG_OID_JSON as never, 'text')

    expect(poolInt8Parser(String(UTC_TIMESTAMP_MS))).toBe(UTC_TIMESTAMP_MS)
    expect(() => poolInt8Parser(INT8_OVERFLOW_POSITIVE)).toThrow(ElysiaError)
    expect(poolJsonbParser('{"op": "and", "children": []}')).toBe('{"op":"and","children":[]}')
    expect(poolJsonParser('{"a": 1}')).toBe('{"a":1}')

    expect(pgGlobalTypes.getTypeParser(PG_OID_INT8 as never, 'text')).toBe(originalGlobalInt8)
    expect(pgGlobalTypes.getTypeParser(PG_OID_JSONB as never, 'text')).toBe(originalGlobalJsonb)
  })
})

describe('PostgreSQL JSONB (OID 3802) Codec & Parameter Serialization', () => {
  it('normalizes PG pretty-printed JSONB into compact strings matching SQLite TEXT', () => {
    expect(parsePgJsonb('{"op": "and", "children": []}')).toBe('{"op":"and","children":[]}')
    const parsedReader = createPgJsonbParser(JsonbReadMode.PARSED_VALUE)
    expect(
      parsedReader(`{"input": ${SAMPLE_INPUT_TOKENS}, "output": ${SAMPLE_OUTPUT_TOKENS}}`),
    ).toEqual({
      input: SAMPLE_INPUT_TOKENS,
      output: SAMPLE_OUTPUT_TOKENS,
    })

    expect(encodeJsonbParameter({ op: 'and', children: [] })).toBe('{"op":"and","children":[]}')
    expect(encodeJsonbParameter('{"op": "or", "children": []}')).toBe('{"op":"or","children":[]}')
    expect(decodeJsonbColumn<{ readonly op: string }>('{"op":"and"}')).toEqual({ op: 'and' })
    expect(decodeJsonbColumn({ op: 'and' })).toEqual({ op: 'and' })
  })

  it('rejects malformed JSON strings, BigInt/circular objects, and undefined with HTTP 400', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular

    for (const invalidEncode of [
      () => encodeJsonbParameter('{bad json'),
      () => encodeJsonbParameter({ big: 1n }),
      () => encodeJsonbParameter(circular),
      () => encodeJsonbParameter(undefined),
    ]) {
      const error = captureSyncElysiaError(invalidEncode)
      expect(error.code).toBe(PostgresErrorCode.JSONB_INVALID_PAYLOAD)
      expect(error.httpStatus).toBe(HTTP_STATUS_BAD_REQUEST)
    }

    for (const invalidDecode of [
      () => parsePgJsonb('{bad json'),
      () => decodeJsonbColumn('{broken'),
    ]) {
      const error = captureSyncElysiaError(invalidDecode)
      expect(error.code).toBe(PostgresErrorCode.JSONB_INVALID_PAYLOAD)
    }
  })
})

describe('PostgreSQL URL Redaction, Pool Configuration, HealthCheck & Graceful Drain', () => {
  it('masks embedded, encoded, query, and short passwords across URLs and URL validation errors', () => {
    const redactedMain = redactPostgresUrl(PG_TEST_URL)
    expect(redactedMain).toBe(
      'postgres://elysia_admin:***@db.internal:5432/elysia_prod?sslmode=require',
    )
    expect(redactedMain).not.toContain(PG_SECRET_PASSWORD)

    const redactedEncoded = redactDatabaseUrl(PG_ENCODED_URL)
    expect(redactedEncoded).not.toContain(PG_ENCODED_PASSWORD)
    expect(redactedEncoded).not.toContain(PG_DECODED_PASSWORD)
    expect(redactedEncoded).not.toContain('querySecret42')
    expect(redactDatabaseUrl(PG_MALFORMED_URL)).not.toContain(PG_SECRET_PASSWORD)
    expect(redactDatabaseUrl(PG_MALFORMED_AT_URL)).toBe('postgres://admin:***@bad host/db')
    expect(redactDatabaseUrl(PG_MALFORMED_AT_URL)).not.toContain('ssSuperSecret99')
    expect(redactDatabaseUrl(PG_MULTI_AT_URL)).toBe('postgres://admin:***@db.internal:5432/elysia')
    expect(extractDatabaseUrlSecrets(PG_MALFORMED_AT_URL)).toContain(PG_AT_PASSWORD)

    const extracted = extractDatabaseUrlSecrets(PG_ENCODED_URL)
    expect(extracted).toContain(PG_DECODED_PASSWORD)
    expect(extracted).toContain('querySecret42')

    const shortSecrets = extractDatabaseUrlSecrets(PG_SHORT_PW_URL)
    const sanitizedShort = sanitizeDatabaseErrorMessage(
      new Error(`auth failed for ${PG_SHORT_PW_URL} password=${PG_SHORT_PASSWORD}`),
      shortSecrets,
    )
    expect(sanitizedShort).not.toContain(PG_SHORT_PASSWORD)

    for (const badUrl of [MYSQL_UNSUPPORTED_URL, PG_MALFORMED_URL, PG_NO_HOST_URL]) {
      const error = captureSyncElysiaError(() =>
        buildPostgresPoolConfig({ connectionString: badUrl }),
      )
      expect(error.code).toBe(PostgresErrorCode.INVALID_CONNECTION_URL)
      expect(JSON.stringify(error)).not.toContain(PG_SECRET_PASSWORD)
      expect(JSON.stringify(error)).not.toContain('mySqlSecret99')
    }
  })

  it('scrubs PG passwords from connect failures, healthCheck, and idle pool errors', async () => {
    const leakedConnectError = new Error(
      `FATAL password authentication failed for ${PG_TEST_URL} (raw=${PG_SECRET_PASSWORD})`,
    )
    Object.assign(leakedConnectError, { code: '28P01' })
    const connectFake = createFakePoolFactory({ connectError: leakedConnectError })
    const capturedPoolErrors: ElysiaError[] = []

    const failingHandle = createPostgresConnection({
      connectionString: PG_TEST_URL,
      poolFactory: connectFake.factory,
      onPoolError: (sanitizedErr) => {
        capturedPoolErrors.push(sanitizedErr)
      },
    })

    const failedHealth = await failingHandle.healthCheck()
    expect(failedHealth.isHealthy).toBe(false)
    expect(failedHealth.error).not.toContain(PG_SECRET_PASSWORD)

    let caughtQueryError: unknown
    try {
      await sql.raw('SELECT 1').execute(failingHandle.kysely)
    } catch (error) {
      caughtQueryError = error
    }
    expect((caughtQueryError as Error).message).not.toContain(PG_SECRET_PASSWORD)
    expect((caughtQueryError as { readonly code?: string }).code).toBe('28P01')

    connectFake
      .getCreatedPool()
      .emit('error', new Error(`idle disconnect password=${PG_SECRET_PASSWORD}`))
    expect(capturedPoolErrors).toHaveLength(1)
    expect(capturedPoolErrors[0]?.httpStatus).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    expect(capturedPoolErrors[0]?.message).not.toContain(PG_SECRET_PASSWORD)
    await failingHandle.destroy()
  })

  it('scrubs PG passwords from query-execution failures on both string and query-object calls', async () => {
    const queryFailFake = createFakePoolFactory({
      onQuery: async () => {
        throw new Error(`query failed for ${PG_TEST_URL}`)
      },
    })
    const queryFailHandle = createPostgresConnection({
      connectionString: PG_TEST_URL,
      poolFactory: queryFailFake.factory,
    })
    const queryFailHealth = await queryFailHandle.healthCheck()
    expect(queryFailHealth.isHealthy).toBe(false)
    expect(queryFailHealth.error).not.toContain(PG_SECRET_PASSWORD)

    const client = await queryFailHandle.pool.connect()
    let objectQueryErr: unknown
    try {
      await client.query({ text: 'SELECT 1', values: [] } as never)
    } catch (error) {
      objectQueryErr = error
    } finally {
      client.release()
    }
    expect(objectQueryErr).toBeInstanceOf(Error)
    expect((objectQueryErr as Error).message).not.toContain(PG_SECRET_PASSWORD)
    await queryFailHandle.destroy()
  })

  it('validates pool bounds and produces production defaults with per-pool types', () => {
    const defaultConfig = buildPostgresPoolConfig({ connectionString: PG_TEST_URL })
    expect(defaultConfig.max).toBe(DEFAULT_PG_POOL_MAX)
    expect(defaultConfig.min).toBe(DEFAULT_PG_POOL_MIN)
    expect(defaultConfig.idleTimeoutMillis).toBe(DEFAULT_PG_IDLE_TIMEOUT_MS)
    expect(defaultConfig.connectionTimeoutMillis).toBe(DEFAULT_PG_CONNECTION_TIMEOUT_MS)
    expect(defaultConfig.application_name).toBe(DEFAULT_PG_APPLICATION_NAME)
    expect(defaultConfig.types).toBeDefined()

    const customConfig = buildPostgresPoolConfig({
      connectionString: PG_TEST_URL,
      max: CUSTOM_POOL_MAX,
      min: CUSTOM_POOL_MIN,
      idleTimeoutMillis: CUSTOM_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: CUSTOM_CONN_TIMEOUT_MS,
      applicationName: 'elysia-worker',
    })
    expect(customConfig.max).toBe(CUSTOM_POOL_MAX)
    expect(customConfig.min).toBe(CUSTOM_POOL_MIN)
    expect(customConfig.idleTimeoutMillis).toBe(CUSTOM_IDLE_TIMEOUT_MS)
    expect(customConfig.connectionTimeoutMillis).toBe(CUSTOM_CONN_TIMEOUT_MS)
    expect(customConfig.application_name).toBe('elysia-worker')

    expect(() =>
      buildPostgresPoolConfig({ connectionString: PG_TEST_URL, max: INVALID_POOL_MAX_ZERO }),
    ).toThrow(RangeError)
    expect(() =>
      buildPostgresPoolConfig({
        connectionString: PG_TEST_URL,
        max: CUSTOM_POOL_MIN,
        min: CUSTOM_POOL_MAX,
      }),
    ).toThrow(RangeError)
    expect(() =>
      buildPostgresPoolConfig({
        connectionString: PG_TEST_URL,
        idleTimeoutMillis: INVALID_NEGATIVE_TIMEOUT,
      }),
    ).toThrow(RangeError)
  })

  it('probes SELECT 1 with pool metrics and drains idempotently even when unqueried', async () => {
    const { factory, getCreatedPool } = createFakePoolFactory()
    const handle = createPostgresConnection({
      connectionString: PG_TEST_URL,
      poolFactory: factory,
    })

    expect(handle.isClosed).toBe(false)
    expect(handle.redactedUrl).not.toContain(PG_SECRET_PASSWORD)

    const healthy = await handle.healthCheck()
    expect(healthy.isHealthy).toBe(true)
    expect(healthy.error).toBeNull()
    expect(healthy.pool).toEqual({
      totalCount: MOCK_TOTAL_CLIENTS,
      idleCount: MOCK_IDLE_CLIENTS,
      waitingCount: MOCK_WAITING_CLIENTS,
    })
    expect(getCreatedPool().executedQueries[0]?.sql).toBe('SELECT 1 AS probe')

    await Promise.all([handle.destroy(), handle.destroy()])
    expect(handle.isClosed).toBe(true)
    expect(getCreatedPool().endCallCount).toBe(1)

    const afterDestroyHealth = await handle.healthCheck()
    expect(afterDestroyHealth.isHealthy).toBe(false)
    expect(afterDestroyHealth.error).not.toBeNull()

    const unused = createFakePoolFactory()
    const unusedHandle = createPostgresConnection({
      connectionString: PG_TEST_URL,
      poolFactory: unused.factory,
    })
    await unusedHandle.destroy()
    expect(unused.getCreatedPool().endCallCount).toBe(1)
  })
})

describe('PostgreSQL Compatibility Helpers (pg-compat.ts) & MigrationRunner PG Mode', () => {
  it('resolves SQLite and PostgreSQL URL protocols accurately and rejects unknown schemes', () => {
    expect(isPostgresUrl('postgres://localhost:5432/elysia')).toBe(true)
    expect(isPostgresUrl('postgresql://localhost:5432/elysia')).toBe(true)
    expect(isSqliteUrl('sqlite:./data/elysia.db')).toBe(true)
    expect(isSqliteUrl('sqlite::memory:')).toBe(true)
    expect(isSqliteUrl('file:./data/elysia.db')).toBe(true)
    expect(isSqliteUrl(':memory:')).toBe(true)
    expect(isSqliteUrl('C:\\data\\elysia.db')).toBe(true)

    expect(detectDialectFromUrl('postgres://localhost/elysia')).toBe(DbDialect.POSTGRES)
    expect(detectDialectFromUrl('postgresql://localhost/elysia')).toBe(DbDialect.POSTGRES)
    expect(detectDialectFromUrl('sqlite:./data/elysia.db')).toBe(DbDialect.SQLITE)
    expect(detectDialectFromUrl('./data/elysia.db')).toBe(DbDialect.SQLITE)
    expect(resolveSqliteFilename('sqlite::memory:')).toBe(SQLITE_MEMORY_PATH)
    expect(resolveSqliteFilename('sqlite:./data/elysia.db', '/tmp/base')).toMatch(
      /data[\\/]elysia\.db$/,
    )
    expect(resolveConfiguredDialect('postgres://localhost/elysia', DbDialect.SQLITE)).toBe(
      DbDialect.POSTGRES,
    )

    const unsupportedErr = captureSyncElysiaError(() => detectDialectFromUrl(MYSQL_UNSUPPORTED_URL))
    expect(unsupportedErr.code).toBe(DB_DIALECT_UNSUPPORTED_CODE)
    expect(unsupportedErr.httpStatus).toBe(HTTP_STATUS_NOT_IMPLEMENTED)
    expect(unsupportedErr.message).not.toContain('mySqlSecret99')

    const mismatchErr = captureSyncElysiaError(() =>
      resolveConfiguredDialect('file:./data/elysia.db', DbDialect.POSTGRES),
    )
    expect(mismatchErr.code).toBe(DB_DIALECT_MISMATCH_CODE)
    expect(mismatchErr.httpStatus).toBe(HTTP_STATUS_BAD_REQUEST)
  })

  it('builds portable INSERT IGNORE statements, locking clauses, and JSONB defaults', () => {
    expect(getDialectColumnTypes(DbDialect.POSTGRES)).toMatchObject({
      bigInt: 'BIGINT',
      intBool: 'SMALLINT',
      json: 'JSONB',
      float64: 'DOUBLE PRECISION',
    })
    expect(formatJsonColumnDefault(DbDialect.SQLITE, '{}')).toBe("'{}'")
    expect(formatJsonColumnDefault(DbDialect.POSTGRES, '{}')).toBe("'{}'::jsonb")

    expect(buildInsertIgnoreStatement(DbDialect.SQLITE, 'users', ['id'], ['?'])).toBe(
      'INSERT OR IGNORE INTO users (id) VALUES (?)',
    )
    expect(buildInsertIgnoreStatement(DbDialect.POSTGRES, 'users', ['id'], ['$1'], ['id'])).toBe(
      'INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
    )
    expect(
      rewriteInsertIgnoreForDialect(
        'INSERT OR IGNORE INTO users (id) VALUES ($1);',
        DbDialect.POSTGRES,
      ),
    ).toBe('INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING;')
    expect(
      rewriteInsertIgnoreForDialect(
        'INSERT OR IGNORE INTO users (id) VALUES (?)',
        DbDialect.SQLITE,
      ),
    ).toBe('INSERT OR IGNORE INTO users (id) VALUES (?)')

    expect(buildLockingClause(DbDialect.SQLITE)).toBe('')
    expect(buildLockingClause(DbDialect.POSTGRES)).toBe(PostgresLockMode.FOR_UPDATE_SKIP_LOCKED)
    expect(buildLockingClause(DbDialect.POSTGRES, PostgresLockMode.FOR_UPDATE)).toBe('FOR UPDATE')
  })

  it('detects SQLite-exclusive syntax leaks while ignoring comments and string literals', () => {
    const leaks = findSqliteOnlySyntaxLeaks(
      'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT OR IGNORE INTO t VALUES (1); PRAGMA foreign_keys = ON',
    )
    expect(leaks.map((item) => item.rule)).toEqual([
      'sqlite_autoincrement',
      'sqlite_insert_or_conflict',
      'sqlite_pragma',
    ])

    const beginError = captureSyncElysiaError(() => assertPostgresCompatibleSql('BEGIN IMMEDIATE'))
    expect(beginError.code).toBe(DB_PG_SQL_INCOMPATIBLE_CODE)

    const vacuumError = captureSyncElysiaError(() =>
      assertPostgresCompatibleSql("VACUUM INTO '/tmp/a.bak'"),
    )
    expect(vacuumError.code).toBe(DB_PG_SQL_INCOMPATIBLE_CODE)

    expect(
      findSqliteOnlySyntaxLeaks(
        `-- AUTOINCREMENT PRAGMA\nSELECT 'INSERT OR IGNORE' AS a, $$VACUUM INTO$$ AS b`,
      ),
    ).toEqual([])
  })

  it('skips SQLite VACUUM INTO on PostgreSQL migrations and emits logical backup guidance', async () => {
    const appliedMigrations: Record<string, unknown>[] = []
    const { factory, getCreatedPool } = createFakePoolFactory({
      async onQuery(sqlText, parameters) {
        if (sqlText.includes('pg_try_advisory_lock(')) {
          return { command: 'SELECT', rowCount: 1, rows: [{ acquired: true }] }
        }
        if (sqlText.includes('from "schema_migrations"')) {
          return { command: 'SELECT', rowCount: appliedMigrations.length, rows: appliedMigrations }
        }
        if (sqlText.startsWith('insert into "schema_migrations"')) {
          const [scope, version, name, checksum, appliedAt, executionMs] = parameters
          appliedMigrations.push({
            scope,
            version,
            name,
            checksum,
            applied_at: appliedAt,
            execution_ms: executionMs,
          })
          return { command: 'INSERT', rowCount: 1, rows: [] }
        }
        return { command: 'SELECT', rowCount: 0, rows: [] }
      },
    })

    const handle = createPostgresConnection({ connectionString: PG_TEST_URL, poolFactory: factory })
    const notices: PreMigrationBackupGuidance[] = []
    const runner = new MigrationRunner({
      db: handle.kysely,
      dialect: DbDialect.POSTGRES,
      onBackupNotice: (guidance) => notices.push(guidance),
    })

    const pgGuidance = describePreMigrationBackupStrategy(DbDialect.POSTGRES, '0001_init_core')
    expect(pgGuidance.isAutomatedSnapshotSupported).toBe(false)
    expect(pgGuidance.strategy).toBe('postgres_logical_backup')

    const report = await runner.runCoreMigrations()
    expect(report.backupPath).toBeNull()
    expect(report.backupNotice).toContain('pg_dump')
    expect(report.applied).toEqual(['0001_init_core'])
    expect(notices).toHaveLength(1)
    expect(
      getCreatedPool().executedQueries.some((entry) => entry.sql.includes('VACUUM INTO')),
    ).toBe(false)
    await handle.destroy()
  })

  it('issues explicit START TRANSACTION ISOLATION LEVEL for PostgreSQL write transactions', async () => {
    const { factory, getCreatedPool } = createFakePoolFactory()
    const handle = createPostgresConnection({ connectionString: PG_TEST_URL, poolFactory: factory })

    await runDialectWriteTransaction(
      handle.kysely,
      DbDialect.POSTGRES,
      async (trx) => {
        await sql.raw('SELECT 1').execute(trx)
      },
      { isolationLevel: PostgresTransactionIsolation.SERIALIZABLE },
    )
    expect(
      getCreatedPool().executedQueries.some((entry) =>
        entry.sql.toLowerCase().includes('isolation level serializable'),
      ),
    ).toBe(true)
    await handle.destroy()
  })

  it('enforces PG 16 plugin write-domain SQL guardrails for MERGE, MATERIALIZED VIEW, and UNLOGGED tables', () => {
    const forbiddenPgStatements = [
      'MERGE INTO users USING rss__feeds ON users.id = rss__feeds.id WHEN MATCHED THEN DELETE',
      'CREATE MATERIALIZED VIEW evil_mv AS SELECT * FROM users',
      'CREATE OR REPLACE VIEW evil_view AS SELECT * FROM users',
      'REFRESH MATERIALIZED VIEW CONCURRENTLY evil_mv',
      'DROP MATERIALIZED VIEW IF EXISTS evil_mv',
      'CREATE UNLOGGED TABLE evil_unlogged (id TEXT PRIMARY KEY)',
      'DO $$ BEGIN DROP TABLE users; END $$',
    ]
    for (const statement of forbiddenPgStatements) {
      let caughtError: unknown
      try {
        assertPluginSqlAllowed(statement, 'rss')
      } catch (error) {
        caughtError = error
      }
      expect(MigrationError.is(caughtError)).toBe(true)
      expect((caughtError as MigrationError).code).toBe(MigrationErrorCode.FORBIDDEN_TABLE_ACCESS)
    }

    const allowedScopedPgStatements = [
      'MERGE INTO rss__feeds USING rss__staging ON rss__feeds.id = rss__staging.id WHEN MATCHED THEN DELETE',
      'CREATE MATERIALIZED VIEW rss__stats_mv AS SELECT id FROM rss__feeds',
      'REFRESH MATERIALIZED VIEW CONCURRENTLY rss__stats_mv',
      'DROP MATERIALIZED VIEW IF EXISTS rss__stats_mv',
      'CREATE UNLOGGED TABLE rss__cache (id TEXT PRIMARY KEY)',
    ]
    for (const statement of allowedScopedPgStatements) {
      expect(() => assertPluginSqlAllowed(statement, 'rss')).not.toThrow()
    }
  })

  it('acquires and releases session-scoped pg_try_advisory_lock on the same pinned connection with bounded timeout', async () => {
    const appliedMigrations: Record<string, unknown>[] = []
    const { factory, getCreatedPool } = createFakePoolFactory({
      async onQuery(sqlText, parameters) {
        if (sqlText.includes('pg_try_advisory_lock(')) {
          return { command: 'SELECT', rowCount: 1, rows: [{ acquired: true }] }
        }
        if (sqlText.includes('from "schema_migrations"')) {
          return { command: 'SELECT', rowCount: appliedMigrations.length, rows: appliedMigrations }
        }
        if (sqlText.startsWith('insert into "schema_migrations"')) {
          const [scope, version, name, checksum, appliedAt, executionMs] = parameters
          appliedMigrations.push({
            scope,
            version,
            name,
            checksum,
            applied_at: appliedAt,
            execution_ms: executionMs,
          })
          return { command: 'INSERT', rowCount: 1, rows: [] }
        }
        return { command: 'SELECT', rowCount: 0, rows: [] }
      },
    })

    const handle = createPostgresConnection({ connectionString: PG_TEST_URL, poolFactory: factory })
    const runner = new MigrationRunner({
      db: handle.kysely,
      dialect: DbDialect.POSTGRES,
    })

    const expectedLockKey = computeMigrationScopeLockKey(CORE_MIGRATION_SCOPE)
    await runner.runCoreMigrations()

    const queries = getCreatedPool().executedQueries
    const lockIndex = queries.findIndex((entry) =>
      entry.sql.includes(`pg_try_advisory_lock(${expectedLockKey})`),
    )
    const selectAppliedIndex = queries.findIndex((entry) =>
      entry.sql.includes('from "schema_migrations"'),
    )
    const insertMigrationIndex = queries.findIndex((entry) =>
      entry.sql.startsWith('insert into "schema_migrations"'),
    )
    const unlockIndex = queries.findIndex((entry) =>
      entry.sql.includes(`pg_advisory_unlock(${expectedLockKey})`),
    )

    expect(lockIndex).toBe(0)
    expect(selectAppliedIndex).toBeGreaterThan(lockIndex)
    expect(insertMigrationIndex).toBeGreaterThan(selectAppliedIndex)
    expect(unlockIndex).toBeGreaterThan(insertMigrationIndex)
    expect(queries[lockIndex]?.clientId).toBe(queries[unlockIndex]?.clientId)

    // Verify pg_advisory_unlock still executes in finally when a migration throws.
    const failingRunner = new MigrationRunner({
      db: handle.kysely,
      dialect: DbDialect.POSTGRES,
      coreMigrations: [
        {
          version: '0001_init_core',
          name: 'Matching applied core',
          checksumSource: 'tampered-mismatch',
          async up() {},
        },
      ],
    })
    const queryCountBeforeFailure = queries.length
    await expect(failingRunner.runCoreMigrations()).rejects.toThrow(MigrationError)

    const failureQueries = queries.slice(queryCountBeforeFailure)
    const failLock = failureQueries.find((entry) =>
      entry.sql.includes(`pg_try_advisory_lock(${expectedLockKey})`),
    )
    const failUnlock = failureQueries.find((entry) =>
      entry.sql.includes(`pg_advisory_unlock(${expectedLockKey})`),
    )
    expect(failLock).toBeDefined()
    expect(failUnlock).toBeDefined()
    expect(failLock?.clientId).toBe(failUnlock?.clientId)
    await handle.destroy()

    // Verify bounded timeout fails closed with retryable HTTP 503 MigrationError when lock stays busy.
    const busyFactory = createFakePoolFactory({
      async onQuery(sqlText) {
        if (sqlText.includes('pg_try_advisory_lock(')) {
          return { command: 'SELECT', rowCount: 1, rows: [{ acquired: false }] }
        }
        return { command: 'SELECT', rowCount: 0, rows: [] }
      },
    })
    const busyHandle = createPostgresConnection({
      connectionString: PG_TEST_URL,
      poolFactory: busyFactory.factory,
    })
    const busyRunner = new MigrationRunner({
      db: busyHandle.kysely,
      dialect: DbDialect.POSTGRES,
      busyTimeoutMs: 60,
    })
    await expect(busyRunner.runCoreMigrations()).rejects.toMatchObject({
      httpStatus: 503,
      retryable: true,
    })
    await busyHandle.destroy()
  })

  it('executes pg_advisory_xact_lock before SELECT MAX(rev) inside PostgreSQL config_revisions audit transactions', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), AUDIT_TEST_TEMP_PREFIX))
    const appliedMigrations: Record<string, unknown>[] = []
    const { factory, getCreatedPool } = createFakePoolFactory({
      async onQuery(sqlText, parameters) {
        if (sqlText.includes('pg_try_advisory_lock(')) {
          return { command: 'SELECT', rowCount: 1, rows: [{ acquired: true }] }
        }
        if (sqlText.includes('from "schema_migrations"')) {
          return { command: 'SELECT', rowCount: appliedMigrations.length, rows: appliedMigrations }
        }
        if (sqlText.startsWith('insert into "schema_migrations"')) {
          const [scope, version, name, checksum, appliedAt, executionMs] = parameters
          appliedMigrations.push({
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
          return { command: 'SELECT', rowCount: 1, rows: [{ maxRev: 1 }] }
        }
        return { command: 'SELECT', rowCount: 0, rows: [] }
      },
    })

    class PgAuditStubConfigService extends Service implements ConfigService {
      static readonly provide = 'config' as const
      private readonly snapshot: ConfigSnapshot

      constructor(ctx: Context, database: DatabaseConfig) {
        super(ctx, PgAuditStubConfigService.provide)
        const data: ElysiaRootConfig = {
          schemaVersion: 1,
          runtime: {
            prefixes: ['/'],
            nicknames: ['elysia'],
            defaultLocale: 'zh-CN',
            selfMessagePolicy: 'ignore',
            strictSecrets: false,
            permissionLevels: [
              { id: 'member', label: 'Member', rank: AUDIT_DEFAULT_RANK, tierAlias: 'member' },
            ],
            defaultChannelRouting: {
              mode: 'shared',
              fallback: 'claim',
              allowMentionOverride: true,
              failoverGraceMs: AUDIT_DEFAULT_FAILOVER_MS,
            },
            log: {
              level: 'info',
              ringBufferSize: AUDIT_DEFAULT_RING_SIZE,
              file: { enabled: false },
            },
            shutdown: {
              drainTimeoutMs: AUDIT_DEFAULT_DRAIN_MS,
              hardTimeoutMs: AUDIT_DEFAULT_HARD_MS,
            },
          },
          database,
          webui: {
            enabled: false,
            host: '127.0.0.1',
            port: AUDIT_DEFAULT_PORT,
            auth: { mode: 'token' },
          },
          agent: {
            defaultModel: 'openai/gpt-4.1',
            maxStepsPerTurn: AUDIT_DEFAULT_MAX_STEPS,
            maxConcurrentTurns: AUDIT_DEFAULT_MAX_TURNS,
            defaultTemperature: AUDIT_DEFAULT_TEMP,
            toolsSecurity: { approvalTimeoutMs: AUDIT_DEFAULT_APPROVAL_MS },
          },
          entries: [],
        }
        this.snapshot = {
          rev: 1,
          snapshotHash: 'a'.repeat(AUDIT_SHA256_LENGTH),
          loadedAt: UTC_TIMESTAMP_MS,
          data,
        }
      }

      getSnapshot(): ConfigSnapshot {
        return this.snapshot
      }
      getMaskedSnapshot() {
        return { rev: 1, snapshotHash: this.snapshot.snapshotHash, rawJsonc: '{}', data: {} }
      }
      getSecret() {
        return undefined
      }
      async setSecret() {}
      async deleteSecret() {
        return false
      }
      listSecretKeys() {
        return []
      }
      validate() {
        return { ok: true, issues: [] }
      }
      async patch(): Promise<ConfigPatchResult> {
        throw new Error('unused')
      }
      async reloadFromDisk(): Promise<ConfigReconciledEvent> {
        throw new Error('unused')
      }
      watch() {
        return () => {}
      }
    }

    const kernel = createKernel({ rootDir: tempDir, logDestination: { write() {} } })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, PgAuditStubConfigService, {
        dialect: DbDialect.POSTGRES,
        url: PG_TEST_URL,
        pool: { max: DEFAULT_PG_POOL_MAX },
      })
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
        baseDir: tempDir,
        postgresPoolFactory: factory,
      })

      const pool = getCreatedPool()
      const queriesBeforeAudit = pool.executedQueries.length

      kernel.root.emit('config/reconciled', {
        status: 'applied',
        rev: 2,
        actor: 'webui:admin',
        summary: 'Update locale on PG',
        level: HotReloadLevel.L0_HOT_READ,
        restartRequired: false,
        snapshotHash: 'b'.repeat(AUDIT_SHA256_LENGTH),
        redactedPatch: [{ op: 'replace', path: '/runtime/defaultLocale', value: 'en-US' }],
        changedPointers: ['/runtime/defaultLocale'],
        affectedEntryIds: [],
        timestamp: UTC_TIMESTAMP_MS,
      })
      await kernel.root.db.flushAuditWrites()

      const auditQueries = pool.executedQueries.slice(queriesBeforeAudit)
      const beginTxIndex = auditQueries.findIndex((entry) =>
        /^\s*(?:begin|start\s+transaction)/i.test(entry.sql),
      )
      const xactLockIndex = auditQueries.findIndex((entry) =>
        entry.sql.includes(`pg_advisory_xact_lock(${PG_CONFIG_REVISIONS_LOCK_KEY})`),
      )
      const maxRevIndex = auditQueries.findIndex((entry) => entry.sql.includes('MAX(rev)'))
      const insertIndex = auditQueries.findIndex((entry) =>
        entry.sql.includes('insert into "config_revisions"'),
      )
      const commitIndex = auditQueries.findIndex((entry) => /^\s*commit\b/i.test(entry.sql))

      expect(beginTxIndex).toBeGreaterThanOrEqual(0)
      expect(xactLockIndex).toBeGreaterThan(beginTxIndex)
      expect(maxRevIndex).toBeGreaterThan(xactLockIndex)
      expect(insertIndex).toBeGreaterThan(maxRevIndex)
      expect(commitIndex).toBeGreaterThan(insertIndex)
      expect(auditQueries[xactLockIndex]?.clientId).toBe(auditQueries[maxRevIndex]?.clientId)
      expect(auditQueries[xactLockIndex]?.clientId).toBe(auditQueries[insertIndex]?.clientId)
    } finally {
      await kernel.shutdown()
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
