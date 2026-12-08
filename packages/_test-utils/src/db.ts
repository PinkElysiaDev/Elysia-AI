import {
  createSqliteConnection,
  DbDialect,
  type MigrationDefinition,
  MigrationRunner,
  type MigrationRunReport,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'

/**
 * Options configuring an in-memory SQLite fixture created by {@link createMemoryDb}.
 */
export interface CreateMemoryDbOptions {
  /** Whether to run core 12-table migrations immediately (defaults to `true`). */
  readonly shouldMigrate?: boolean
  /** Optional custom core migration list replacing the default `CORE_MIGRATIONS`. */
  readonly coreMigrations?: readonly MigrationDefinition[]
  /** Optional `PRAGMA busy_timeout` override in milliseconds. */
  readonly busyTimeoutMs?: number
}

/**
 * Isolated in-memory SQLite database fixture supporting `await using` automatic close.
 */
export interface MemoryDbFixture extends AsyncDisposable {
  /** Underlying SQLite + Kysely connection handle. */
  readonly connection: SqliteConnectionHandle
  /** Strongly typed Kysely query builder bound to all 12 core tables. */
  readonly kysely: SqliteConnectionHandle['kysely']
  /** Forward-only migration runner bound to this in-memory database. */
  readonly runner: MigrationRunner
  /** Core and plugin migration reports when `shouldMigrate` was enabled, otherwise empty. */
  readonly migrationReports: readonly MigrationRunReport[]
  /** Close the in-memory SQLite connection (idempotent). */
  cleanup(): Promise<void>
}

/**
 * Create an isolated in-memory SQLite database (`:memory:`) with Elysia-AI golden
 * PRAGMAs and optional automatic 12-table core migration execution.
 *
 * @param options - Optional migration and SQLite timeout settings.
 * @returns Frozen {@link MemoryDbFixture} supporting `await using`.
 */
export async function createMemoryDb(options?: CreateMemoryDbOptions): Promise<MemoryDbFixture> {
  const connection = createSqliteConnection({
    filename: SQLITE_MEMORY_PATH,
    busyTimeoutMs: options?.busyTimeoutMs,
  })
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
    coreMigrations: options?.coreMigrations,
  })

  let migrationReports: readonly MigrationRunReport[] = Object.freeze([])
  if (options?.shouldMigrate !== false) {
    try {
      migrationReports = Object.freeze(await runner.migrateToLatest())
    } catch (error: unknown) {
      await connection.close()
      throw error
    }
  }

  let isClosed = false
  const cleanup = async (): Promise<void> => {
    if (isClosed) return
    isClosed = true
    await connection.close()
  }

  return Object.freeze({
    connection,
    kysely: connection.kysely,
    runner,
    migrationReports,
    cleanup,
    async [Symbol.asyncDispose](): Promise<void> {
      await cleanup()
    },
  })
}
