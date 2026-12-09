import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { ElysiaError } from '@elysia-ai/kernel'
import type { Database as BetterSqlite3Database } from 'better-sqlite3'
import type { CompiledQuery, DatabaseConnection } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applySqliteGoldenPragmas,
  assertSafeBitMask,
  createBitwiseClearExpression,
  createBitwiseSetExpression,
  createBitwiseToggleExpression,
  createSqliteConnection,
  DatabaseError,
  hasBitFlag,
  ImmediateSqliteDialect,
  ImmediateSqliteDriver,
  readSqlitePragmas,
  resolveSqliteFilename,
  runImmediateTransaction,
  runWalCheckpoint,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KIB,
  SQLITE_GOLDEN_PRAGMAS,
  SQLITE_MEMORY_PATH,
  SQLITE_WAL_AUTOCHECKPOINT_PAGES,
  type SqliteConnectionHandle,
  SqliteErrorCode,
  WalCheckpointMode,
} from '../src/dialects/sqlite.ts'
import { MigrationRunner } from '../src/migrations/runner.ts'
import { DbDialect } from '../src/migrations/types.ts'
import { ChannelFlag } from '../src/schema.ts'

const TEMP_DIR_PREFIX = 'elysia-sqlite-concurrency-'
const DB_FILENAME = 'concurrency.db'
const BETTER_SQLITE3_MODULE_URL = import.meta.resolve('better-sqlite3')
const SQLITE_SYNCHRONOUS_NORMAL_CODE = 1
const SQLITE_TEMP_STORE_MEMORY_CODE = 2
const FIXED_TIMESTAMP_MS = 1_765_173_600_000
const ASYNC_WRITER_COUNT = 40
const CONCURRENT_FLAG_BIT_COUNT = 20
const EXPECTED_ALL_TWENTY_BITS_MASK = (1 << CONCURRENT_FLAG_BIT_COUNT) - 1
const EXPECTED_ODD_TEN_BITS_MASK = 0b10101010101010101010
const WORKER_THREAD_COUNT = 4
const INCREMENTS_PER_WORKER = 25
const EXPECTED_TOTAL_WORKER_INCREMENTS = WORKER_THREAD_COUNT * INCREMENTS_PER_WORKER
const BITS_PER_WORKER = 5
const INVALID_NEGATIVE_BITMASK = -1
const INVALID_OVERFLOW_BITMASK = 0x80000000
const INVALID_FLOAT_BITMASK = 1.5
const INVALID_BUSY_TIMEOUT_MS = -100
const EVEN_STEP = 2
const CUSTOM_BUSY_TIMEOUT_MS = 2500
const SHORT_WAL_RETRY_BUDGET_MS = 45
const TRANSIENT_BUSY_FAILURES = 2
const EXPECTED_TRANSIENT_WAL_ATTEMPTS = TRANSIENT_BUSY_FAILURES + 1
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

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

function createTempDbPath(): string {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return path.join(dirPath, DB_FILENAME)
}

async function openMigratedFileDb(): Promise<{
  readonly connection: SqliteConnectionHandle
  readonly dbPath: string
}> {
  const dbPath = createTempDbPath()
  const connection = createSqliteConnection({ filename: dbPath })
  openConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.runCoreMigrations()
  return { connection, dbPath }
}

function buildSqliteWorkerModuleUrl(bodyScript: string): URL {
  const moduleSource = `
    import { workerData } from 'node:worker_threads';
    import BetterSqlite3 from ${JSON.stringify(BETTER_SQLITE3_MODULE_URL)};
    const db = new BetterSqlite3(workerData.dbPath, { timeout: workerData.busyTimeoutMs });
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = ' + workerData.busyTimeoutMs);
    db.pragma('foreign_keys = ON');
    try {
      ${bodyScript}
    } finally {
      db.close();
    }
  `
  return new URL(`data:text/javascript;charset=utf-8,${encodeURIComponent(moduleSource)}`)
}

function runEsmWorker(bodyScript: string, workerData: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(buildSqliteWorkerModuleUrl(bodyScript), { workerData })
    worker.once('error', reject)
    worker.once('exit', (exitCode) => {
      if (exitCode === 0) {
        resolve()
        return
      }
      reject(new Error(`SQLite concurrency worker exited with code ${exitCode}`))
    })
  })
}

const MULTI_THREAD_IMMEDIATE_WRITER_BODY = `
  const readStmt = db.prepare('SELECT level FROM users WHERE id = ?');
  const updateStmt = db.prepare('UPDATE users SET level = ?, updated_at = ? WHERE id = ?');
  const incrementTx = db.transaction(() => {
    const current = readStmt.get(workerData.userId);
    updateStmt.run(current.level + 1, workerData.timestamp, workerData.userId);
  });
  for (let step = 0; step < workerData.iterations; step += 1) {
    incrementTx.immediate();
  }
`

const MULTI_THREAD_BITWISE_WRITER_BODY = `
  const setFlagStmt = db.prepare(
    'UPDATE channels SET flags = flags | ?, updated_at = ? WHERE platform = ? AND channel_id = ?',
  );
  const setFlagTx = db.transaction((mask) => {
    setFlagStmt.run(mask, workerData.timestamp, workerData.platform, workerData.channelId);
  });
  for (const bitIndex of workerData.bitIndices) {
    setFlagTx.immediate(1 << bitIndex);
  }
`

describe('SQLite Golden PRAGMAs, URL Resolution & WAL Checkpoint', () => {
  it('applies all 7 golden PRAGMAs on file-backed connections and truncates WAL cleanly', async () => {
    const { connection } = await openMigratedFileDb()

    const pragmas = readSqlitePragmas(connection.raw)
    expect(pragmas.journalMode).toBe('wal')
    expect(pragmas.synchronous).toBe(SQLITE_SYNCHRONOUS_NORMAL_CODE)
    expect(pragmas.busyTimeoutMs).toBe(SQLITE_BUSY_TIMEOUT_MS)
    expect(pragmas.isForeignKeysEnabled).toBe(true)
    expect(pragmas.cacheSize).toBe(SQLITE_CACHE_SIZE_KIB)
    expect(pragmas.tempStore).toBe(SQLITE_TEMP_STORE_MEMORY_CODE)
    expect(pragmas.walAutocheckpointPages).toBe(SQLITE_WAL_AUTOCHECKPOINT_PAGES)

    const checkpoint = runWalCheckpoint(connection.raw, WalCheckpointMode.TRUNCATE)
    expect(checkpoint.mode).toBe(WalCheckpointMode.TRUNCATE)
    expect(checkpoint.isBusy).toBe(false)
    expect(checkpoint.logFrames).toBe(0)
    expect(checkpoint.checkpointedFrames).toBe(0)

    expect(() =>
      applySqliteGoldenPragmas(connection.raw, { busyTimeoutMs: INVALID_BUSY_TIMEOUT_MS }),
    ).toThrow(RangeError)
    expect(() => runWalCheckpoint(connection.raw, 'INVALID' as WalCheckpointMode)).toThrow(
      RangeError,
    )
  })

  it('normalizes :memory:, relative file: URLs, and closes unqueried handles cleanly', async () => {
    const baseDir = path.resolve(os.tmpdir(), 'elysia-base')
    expect(resolveSqliteFilename(':memory:', baseDir)).toBe(SQLITE_MEMORY_PATH)
    expect(resolveSqliteFilename('file::memory:', baseDir)).toBe(SQLITE_MEMORY_PATH)
    expect(resolveSqliteFilename('file:./data/elysia.db', baseDir)).toBe(
      path.resolve(baseDir, './data/elysia.db'),
    )

    const unusedConnection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
    expect(unusedConnection.raw.open).toBe(true)
    await unusedConnection.close()
    expect(unusedConnection.raw.open).toBe(false)
  })

  it('orders busy_timeout strictly before journal_mode = WAL, skips redundant WAL switches, and retries SQLITE_BUSY', async () => {
    const busyTimeoutIndex = SQLITE_GOLDEN_PRAGMAS.findIndex((directive) =>
      directive.startsWith('busy_timeout = '),
    )
    const walIndex = SQLITE_GOLDEN_PRAGMAS.indexOf('journal_mode = WAL')
    expect(busyTimeoutIndex).toBe(0)
    expect(walIndex).toBeGreaterThan(busyTimeoutIndex)

    // Verify cold-start non-WAL DB executes busy_timeout before probing and setting journal_mode = WAL.
    const coldPragmaCalls: string[] = []
    const coldMockDb = {
      pragma(directive: string, options?: { readonly simple?: boolean }) {
        coldPragmaCalls.push(directive)
        if (directive === 'journal_mode' && options?.simple) {
          return 'delete'
        }
        return undefined
      },
    } as unknown as BetterSqlite3Database
    applySqliteGoldenPragmas(coldMockDb, { busyTimeoutMs: CUSTOM_BUSY_TIMEOUT_MS })
    expect(coldPragmaCalls.indexOf(`busy_timeout = ${CUSTOM_BUSY_TIMEOUT_MS}`)).toBe(0)
    expect(coldPragmaCalls.indexOf('journal_mode')).toBe(1)
    expect(coldPragmaCalls.indexOf('journal_mode = WAL')).toBe(2)

    // Verify already-WAL DB skips redundant journal_mode = WAL write pragma.
    const warmPragmaCalls: string[] = []
    const warmMockDb = {
      pragma(directive: string, options?: { readonly simple?: boolean }) {
        warmPragmaCalls.push(directive)
        if (directive === 'journal_mode' && options?.simple) {
          return 'wal'
        }
        return undefined
      },
    } as unknown as BetterSqlite3Database
    applySqliteGoldenPragmas(warmMockDb)
    expect(warmPragmaCalls[0]).toBe(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    expect(warmPragmaCalls).toContain('journal_mode')
    expect(warmPragmaCalls).not.toContain('journal_mode = WAL')

    // Verify transient SQLITE_BUSY during journal_mode = WAL succeeds after short backoff retries.
    let walSwitchAttempts = 0
    const transientBusyDb = {
      pragma(directive: string, options?: { readonly simple?: boolean }) {
        if (directive === 'journal_mode' && options?.simple) {
          return 'delete'
        }
        if (directive === 'journal_mode = WAL') {
          walSwitchAttempts += 1
          if (walSwitchAttempts <= TRANSIENT_BUSY_FAILURES) {
            throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
          }
        }
        return undefined
      },
    } as unknown as BetterSqlite3Database
    applySqliteGoldenPragmas(transientBusyDb)
    expect(walSwitchAttempts).toBe(EXPECTED_TRANSIENT_WAL_ATTEMPTS)

    // Verify persistent SQLITE_BUSY wraps final failure in structured DatabaseError.
    const persistentBusyDb = {
      pragma(directive: string, options?: { readonly simple?: boolean }) {
        if (directive === 'journal_mode' && options?.simple) {
          return 'delete'
        }
        if (directive === 'journal_mode = WAL') {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
        }
        return undefined
      },
    } as unknown as BetterSqlite3Database
    let caughtError: unknown
    try {
      applySqliteGoldenPragmas(persistentBusyDb, { busyTimeoutMs: SHORT_WAL_RETRY_BUDGET_MS })
    } catch (error) {
      caughtError = error
    }
    expect(DatabaseError.is(caughtError)).toBe(true)
    expect(ElysiaError.is(caughtError)).toBe(true)
    const dbError = caughtError as DatabaseError
    expect(dbError.code).toBe(SqliteErrorCode.BUSY)
    expect(dbError.httpStatus).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    expect(dbError.retryable).toBe(true)
    expect(dbError.cause).toBeInstanceOf(Error)

    // Verify opening a second file-backed connection succeeds while the first holds BEGIN IMMEDIATE.
    const { connection: primaryConn, dbPath } = await openMigratedFileDb()
    primaryConn.raw.exec('BEGIN IMMEDIATE')
    try {
      const secondaryConn = createSqliteConnection({ filename: dbPath })
      openConnections.push(secondaryConn)
      expect(readSqlitePragmas(secondaryConn.raw).journalMode).toBe('wal')
    } finally {
      primaryConn.raw.exec('ROLLBACK')
    }
  })
})

describe('SQLite BEGIN IMMEDIATE Concurrency (Zero SQLITE_BUSY)', () => {
  it('routes Kysely db.transaction() through ImmediateSqliteDialect with BEGIN IMMEDIATE, commit, and rollback', async () => {
    const { connection } = await openMigratedFileDb()

    // Verify ImmediateSqliteDialect produces ImmediateSqliteDriver issuing literal BEGIN IMMEDIATE.
    const dialect = new ImmediateSqliteDialect({ database: connection.raw })
    const driver = dialect.createDriver()
    expect(driver).toBeInstanceOf(ImmediateSqliteDriver)

    const executedStatements: string[] = []
    const spyConnection: DatabaseConnection = {
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<{ rows: R[] }> {
        executedStatements.push(compiledQuery.sql)
        return { rows: [] }
      },
      async *streamQuery<R>(): AsyncIterableIterator<{ rows: R[] }> {},
    }
    await driver.beginTransaction(spyConnection, {})
    expect(executedStatements).toEqual(['BEGIN IMMEDIATE'])

    // Verify real Kysely transaction() commits and rolls back cleanly on the managed connection.
    await connection.kysely.transaction().execute(async (trx) => {
      await trx
        .insertInto('users')
        .values({
          id: 'trx-user',
          level: 1,
          created_at: FIXED_TIMESTAMP_MS,
          updated_at: FIXED_TIMESTAMP_MS,
        })
        .execute()
    })

    await expect(
      connection.kysely.transaction().execute(async (trx) => {
        await trx
          .updateTable('users')
          .set({ level: ASYNC_WRITER_COUNT })
          .where('id', '=', 'trx-user')
          .execute()
        throw new Error('kysely-trx-rollback')
      }),
    ).rejects.toThrow('kysely-trx-rollback')

    const persistedUser = await connection.kysely
      .selectFrom('users')
      .select('level')
      .where('id', '=', 'trx-user')
      .executeTakeFirstOrThrow()
    expect(persistedUser.level).toBe(1)
  })

  it('serializes 40 concurrent async read-modify-write transactions with zero SQLITE_BUSY and rolls back on throw', async () => {
    const { connection } = await openMigratedFileDb()
    const db = connection.kysely

    await db
      .insertInto('users')
      .values({
        id: 'counter-user',
        level: 0,
        created_at: FIXED_TIMESTAMP_MS,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await Promise.all(
      Array.from({ length: ASYNC_WRITER_COUNT }, (_, idx) =>
        runImmediateTransaction(db, async (trx) => {
          const row = await trx
            .selectFrom('users')
            .select('level')
            .where('id', '=', 'counter-user')
            .executeTakeFirstOrThrow()
          // Yield a microtask between read and write to prove the pinned connection mutex holds.
          await Promise.resolve()
          await trx
            .updateTable('users')
            .set({ level: row.level + 1, updated_at: FIXED_TIMESTAMP_MS + idx })
            .where('id', '=', 'counter-user')
            .execute()
        }),
      ),
    )

    const finalUser = await db
      .selectFrom('users')
      .select('level')
      .where('id', '=', 'counter-user')
      .executeTakeFirstOrThrow()
    expect(finalUser.level).toBe(ASYNC_WRITER_COUNT)

    // Verify rollback integrity when a BEGIN IMMEDIATE transaction throws after writing.
    await expect(
      runImmediateTransaction(db, async (trx) => {
        await trx
          .updateTable('users')
          .set({ level: ASYNC_WRITER_COUNT + EVEN_STEP })
          .where('id', '=', 'counter-user')
          .execute()
        throw new Error('intentional-rollback')
      }),
    ).rejects.toThrow('intentional-rollback')

    const afterRollback = await db
      .selectFrom('users')
      .select('level')
      .where('id', '=', 'counter-user')
      .executeTakeFirstOrThrow()
    expect(afterRollback.level).toBe(ASYNC_WRITER_COUNT)
  })

  it('handles 100 contended BEGIN IMMEDIATE writes across 4 real OS worker threads with zero SQLITE_BUSY', async () => {
    const { connection, dbPath } = await openMigratedFileDb()

    await connection.kysely
      .insertInto('users')
      .values({
        id: 'mt-counter',
        level: 0,
        created_at: FIXED_TIMESTAMP_MS,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await Promise.all(
      Array.from({ length: WORKER_THREAD_COUNT }, () =>
        runEsmWorker(MULTI_THREAD_IMMEDIATE_WRITER_BODY, {
          dbPath,
          userId: 'mt-counter',
          iterations: INCREMENTS_PER_WORKER,
          busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
          timestamp: FIXED_TIMESTAMP_MS,
        }),
      ),
    )

    const finalRow = await connection.kysely
      .selectFrom('users')
      .select('level')
      .where('id', '=', 'mt-counter')
      .executeTakeFirstOrThrow()
    expect(finalRow.level).toBe(EXPECTED_TOTAL_WORKER_INCREMENTS)
  })
})

describe('20-Way Concurrent channels.flags SQL Atomic Bitwise Operations', () => {
  it('preserves all 20 bits under 20 concurrent async updates and 10 concurrent clears with zero lost updates', async () => {
    const { connection } = await openMigratedFileDb()
    const db = connection.kysely

    await db
      .insertInto('channels')
      .values({
        platform: 'onebot',
        channel_id: 'group-flags-async',
        flags: 0,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await Promise.all(
      Array.from({ length: CONCURRENT_FLAG_BIT_COUNT }, (_, bitIndex) =>
        db
          .updateTable('channels')
          .set({
            flags: createBitwiseSetExpression('flags', 1 << bitIndex),
            updated_at: FIXED_TIMESTAMP_MS + bitIndex,
          })
          .where('platform', '=', 'onebot')
          .where('channel_id', '=', 'group-flags-async')
          .execute(),
      ),
    )

    const allSetRow = await db
      .selectFrom('channels')
      .select('flags')
      .where('platform', '=', 'onebot')
      .where('channel_id', '=', 'group-flags-async')
      .executeTakeFirstOrThrow()
    expect(allSetRow.flags).toBe(EXPECTED_ALL_TWENTY_BITS_MASK)
    for (let bitIndex = 0; bitIndex < CONCURRENT_FLAG_BIT_COUNT; bitIndex += 1) {
      expect(hasBitFlag(allSetRow.flags, 1 << bitIndex)).toBe(true)
    }

    // Concurrently clear every even bit (0, 2, 4, ..., 18) using atomic bitwise clear.
    const evenBitIndices = Array.from(
      { length: CONCURRENT_FLAG_BIT_COUNT / EVEN_STEP },
      (_, idx) => idx * EVEN_STEP,
    )
    await Promise.all(
      evenBitIndices.map((bitIndex) =>
        db
          .updateTable('channels')
          .set({
            flags: createBitwiseClearExpression('flags', 1 << bitIndex),
            updated_at: FIXED_TIMESTAMP_MS,
          })
          .where('platform', '=', 'onebot')
          .where('channel_id', '=', 'group-flags-async')
          .execute(),
      ),
    )

    const afterClearRow = await db
      .selectFrom('channels')
      .select('flags')
      .where('platform', '=', 'onebot')
      .where('channel_id', '=', 'group-flags-async')
      .executeTakeFirstOrThrow()
    expect(afterClearRow.flags).toBe(EXPECTED_ODD_TEN_BITS_MASK)

    await db
      .updateTable('channels')
      .set({
        flags: createBitwiseToggleExpression('flags', ChannelFlag.ALLOW_SELF_MESSAGE, true),
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .where('platform', '=', 'onebot')
      .where('channel_id', '=', 'group-flags-async')
      .execute()
    const toggledOn = await db
      .selectFrom('channels')
      .select('flags')
      .where('platform', '=', 'onebot')
      .where('channel_id', '=', 'group-flags-async')
      .executeTakeFirstOrThrow()
    expect(hasBitFlag(toggledOn.flags, ChannelFlag.ALLOW_SELF_MESSAGE)).toBe(true)
  })

  it('preserves all 20 bits across 4 concurrent OS worker threads updating channels.flags atomically', async () => {
    const { connection, dbPath } = await openMigratedFileDb()

    await connection.kysely
      .insertInto('channels')
      .values({
        platform: 'onebot',
        channel_id: 'group-flags-mt',
        flags: 0,
        updated_at: FIXED_TIMESTAMP_MS,
      })
      .execute()

    await Promise.all(
      Array.from({ length: WORKER_THREAD_COUNT }, (_, workerIndex) => {
        const startBit = workerIndex * BITS_PER_WORKER
        const bitIndices = Array.from({ length: BITS_PER_WORKER }, (_, offset) => startBit + offset)
        return runEsmWorker(MULTI_THREAD_BITWISE_WRITER_BODY, {
          dbPath,
          platform: 'onebot',
          channelId: 'group-flags-mt',
          bitIndices,
          busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
          timestamp: FIXED_TIMESTAMP_MS,
        })
      }),
    )

    const finalRow = await connection.kysely
      .selectFrom('channels')
      .select('flags')
      .where('platform', '=', 'onebot')
      .where('channel_id', '=', 'group-flags-mt')
      .executeTakeFirstOrThrow()
    expect(finalRow.flags).toBe(EXPECTED_ALL_TWENTY_BITS_MASK)
  })

  it('rejects out-of-range or non-integer bitmasks to prevent signed 32-bit overflow', () => {
    expect(() => assertSafeBitMask(INVALID_NEGATIVE_BITMASK)).toThrow(RangeError)
    expect(() => assertSafeBitMask(INVALID_OVERFLOW_BITMASK)).toThrow(RangeError)
    expect(() => assertSafeBitMask(INVALID_FLOAT_BITMASK)).toThrow(RangeError)
    expect(() => createBitwiseSetExpression('bad column!', 1)).toThrow(RangeError)
  })
})
