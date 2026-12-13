import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElysiaError, type ElysiaErrorOptions, ErrorDomain } from '@elysia-ai/kernel'
import BetterSqlite3, { type Database as BetterSqlite3Database } from 'better-sqlite3'
import {
  CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  type RawBuilder,
  SqliteDialect,
  type SqliteDialectConfig,
  SqliteDriver,
  sql,
} from 'kysely'
import type { DatabaseSchema } from '../schema.ts'

/** Special SQLite filename designating an in-memory database. */
export const SQLITE_MEMORY_PATH = ':memory:'

const SQLITE_MEMORY_URL = 'file::memory:'
const SQLITE_SCHEME_MEMORY_URL = 'sqlite::memory:'
const FILE_URL_SCHEME = 'file://'
const FILE_PREFIX = 'file:'
const SQLITE_TRIPLE_SLASH_SCHEME = 'sqlite:///'
const SQLITE_URL_SCHEME = 'sqlite://'
const SQLITE_PREFIX = 'sqlite:'

/** Default SQLite journal mode enabling concurrent readers and writer. */
export const SQLITE_JOURNAL_MODE = 'WAL'

/** Default SQLite synchronous durability setting balanced for WAL mode. */
export const SQLITE_SYNCHRONOUS_MODE = 'NORMAL'

/** Default SQLite busy wait timeout in milliseconds before raising `SQLITE_BUSY`. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000

/** Default SQLite foreign-key enforcement mode. */
export const SQLITE_FOREIGN_KEYS_MODE = 'ON'

/** Default SQLite page cache size in KiB (negative value denotes KiB: ~32 MiB). */
export const SQLITE_CACHE_SIZE_KIB = -32000

/** Default SQLite temporary table storage target. */
export const SQLITE_TEMP_STORE_MODE = 'MEMORY'

/** Default SQLite WAL auto-checkpoint threshold in pages (~4 MiB). */
export const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 1000

const SQLITE_JOURNAL_MODE_LOWER = SQLITE_JOURNAL_MODE.toLowerCase()
const SQL_BEGIN_IMMEDIATE = 'BEGIN IMMEDIATE'
const SQL_COMMIT = 'COMMIT'
const SQL_ROLLBACK = 'ROLLBACK'

const SAFE_BITMASK_MIN = 0
const SAFE_BITMASK_MAX = 0x7fffffff
const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const NO_ACTIVE_TRANSACTION_MESSAGE = 'no transaction is active'
const DATABASE_ERROR_NAME = 'DatabaseError'
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_INTERNAL_ERROR = 500
const SQLITE_BUSY_CODE_PREFIX = 'SQLITE_BUSY'
const SQLITE_DATABASE_LOCKED_MESSAGE = 'database is locked'
const WAL_RETRY_BASE_DELAY_MS = 15
const WAL_RETRY_MAX_DELAY_MS = 200
const WAL_RETRY_BACKOFF_FACTOR = 2
const WAL_RETRY_MAX_ATTEMPTS = 6
const SLEEP_BUFFER_BYTE_LENGTH = 4

const syncSleepState = new Int32Array(new SharedArrayBuffer(SLEEP_BUFFER_BYTE_LENGTH))

/**
 * Structured error codes emitted by the SQLite dialect connection and PRAGMA initialization layer.
 */
export const SqliteErrorCode = {
  BUSY: 'DB_SQLITE_BUSY',
  PRAGMA_FAILED: 'DB_SQLITE_PRAGMA_FAILED',
} as const

/** Union of all SQLite dialect error codes. */
export type SqliteErrorCode = (typeof SqliteErrorCode)[keyof typeof SqliteErrorCode]

/**
 * Construction options for {@link DatabaseError}.
 */
export interface DatabaseErrorOptions extends Omit<ElysiaErrorOptions, 'domain'> {
  /** Architectural domain override (defaults to {@link ErrorDomain.KERNEL}). */
  readonly domain?: ErrorDomain
}

/**
 * Structured database error extending {@link ElysiaError} for SQLite lock/PRAGMA failures
 * and connection-level storage faults.
 */
export class DatabaseError extends ElysiaError {
  /**
   * Create a structured {@link DatabaseError}.
   *
   * @param options - Structured database error code, message, retryability, and diagnostic details.
   */
  constructor(options: DatabaseErrorOptions) {
    super({
      ...options,
      domain: options.domain ?? ErrorDomain.KERNEL,
    })
    this.name = DATABASE_ERROR_NAME
  }

  /**
   * Narrow an unknown caught value to {@link DatabaseError}.
   *
   * @param value - Unknown caught value.
   * @returns `true` when `value` is a {@link DatabaseError} instance.
   */
  static override is(value: unknown): value is DatabaseError {
    return value instanceof DatabaseError
  }
}

/**
 * Supported SQLite `PRAGMA wal_checkpoint(<mode>)` checkpoint modes.
 */
export const WalCheckpointMode = {
  PASSIVE: 'PASSIVE',
  FULL: 'FULL',
  RESTART: 'RESTART',
  TRUNCATE: 'TRUNCATE',
} as const

/** Union of valid SQLite WAL checkpoint modes. */
export type WalCheckpointMode = (typeof WalCheckpointMode)[keyof typeof WalCheckpointMode]

const VALID_WAL_CHECKPOINT_MODES: ReadonlySet<string> = new Set<string>(
  Object.values(WalCheckpointMode),
)

function buildSqlitePragmaDirectives(
  busyTimeoutMs: number,
  isReadonly: boolean,
): readonly string[] {
  const busyTimeoutDirective = `busy_timeout = ${busyTimeoutMs}`
  const trailingSharedDirectives = [
    `foreign_keys = ${SQLITE_FOREIGN_KEYS_MODE}`,
    `cache_size = ${SQLITE_CACHE_SIZE_KIB}`,
    `temp_store = ${SQLITE_TEMP_STORE_MODE}`,
  ]
  if (isReadonly) {
    return [busyTimeoutDirective, ...trailingSharedDirectives]
  }
  return [
    busyTimeoutDirective,
    `journal_mode = ${SQLITE_JOURNAL_MODE}`,
    `synchronous = ${SQLITE_SYNCHRONOUS_MODE}`,
    ...trailingSharedDirectives,
    `wal_autocheckpoint = ${SQLITE_WAL_AUTOCHECKPOINT_PAGES}`,
  ]
}

/**
 * Ordered list of production-grade SQLite PRAGMA directives applied to every connection.
 */
export const SQLITE_GOLDEN_PRAGMAS: readonly string[] = buildSqlitePragmaDirectives(
  SQLITE_BUSY_TIMEOUT_MS,
  false,
)

/**
 * Options for applying Elysia-AI golden SQLite PRAGMA directives.
 */
export interface SqlitePragmaOptions {
  /** Override `PRAGMA busy_timeout` in milliseconds (defaults to {@link SQLITE_BUSY_TIMEOUT_MS}). */
  readonly busyTimeoutMs?: number
  /** Skip write-only PRAGMAs when opening a read-only SQLite connection. */
  readonly isReadonly?: boolean
}

/**
 * Runtime snapshot of the 7 golden SQLite PRAGMA settings read back from an open connection.
 */
export interface SqlitePragmaSnapshot {
  readonly journalMode: string
  readonly synchronous: number
  readonly busyTimeoutMs: number
  readonly isForeignKeysEnabled: boolean
  readonly cacheSize: number
  readonly tempStore: number
  readonly walAutocheckpointPages: number
}

/**
 * Options for opening a managed SQLite connection backed by `better-sqlite3` and Kysely.
 */
export interface SqliteConnectionOptions extends SqlitePragmaOptions {
  /** Filesystem path, `file:` URL, or `:memory:`. */
  readonly filename: string
  /** Base directory for resolving relative paths and relative `file:` URLs. */
  readonly baseDir?: string
  /** Automatically create missing parent directories for file-backed databases (default `true`). */
  readonly shouldCreateParentDir?: boolean
}

/**
 * Managed SQLite handle exposing both the typed Kysely query builder and underlying driver handle.
 */
export interface SqliteConnectionHandle {
  readonly kysely: Kysely<DatabaseSchema>
  readonly raw: BetterSqlite3Database
  readonly filename: string
  readonly isInMemory: boolean
  /** Closes the Kysely pool and ensures the underlying `better-sqlite3` descriptor is closed. */
  close(): Promise<void>
}

/**
 * Structured result returned by SQLite `PRAGMA wal_checkpoint(<mode>)`.
 */
export interface WalCheckpointResult {
  readonly mode: WalCheckpointMode
  readonly isBusy: boolean
  readonly logFrames: number
  readonly checkpointedFrames: number
}

interface RawCheckpointRow {
  readonly busy: number
  readonly log: number
  readonly checkpointed: number
}

/**
 * Kysely SQLite driver subclass that starts transactions with `BEGIN IMMEDIATE` instead of
 * SQLite's default `BEGIN DEFERRED`, preventing write-upgrade deadlocks that bypass `busy_timeout`.
 */
export class ImmediateSqliteDriver extends SqliteDriver {
  /** Begin a SQLite write transaction using `BEGIN IMMEDIATE` to honor `busy_timeout`. */
  override async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw(SQL_BEGIN_IMMEDIATE))
  }
}

/**
 * Kysely SQLite dialect backed by {@link ImmediateSqliteDriver} so all `db.transaction()` calls
 * acquire the SQLite write reservation up front via `BEGIN IMMEDIATE`.
 */
export class ImmediateSqliteDialect extends SqliteDialect {
  readonly #dialectConfig: SqliteDialectConfig

  constructor(config: SqliteDialectConfig) {
    super(config)
    this.#dialectConfig = config
  }

  /** Create an {@link ImmediateSqliteDriver} bound to the configured SQLite database. */
  override createDriver(): Driver {
    return new ImmediateSqliteDriver(this.#dialectConfig)
  }
}

/**
 * Normalize a SQLite database target (`:memory:`, `sqlite:...`, `file:./...`, `file:///...`,
 * or raw path) into a concrete filename accepted by `better-sqlite3`.
 *
 * @param target - Configured database URL or filesystem path.
 * @param baseDir - Optional base directory for relative paths (defaults to `process.cwd()`).
 * @returns Either `:memory:` or an absolute filesystem path.
 */
export function resolveSqliteFilename(target: string, baseDir?: string): string {
  const trimmedTarget = target.trim()
  const lowerTarget = trimmedTarget.toLowerCase()
  if (
    lowerTarget === SQLITE_MEMORY_PATH ||
    lowerTarget === SQLITE_MEMORY_URL ||
    lowerTarget === SQLITE_SCHEME_MEMORY_URL
  ) {
    return SQLITE_MEMORY_PATH
  }
  if (lowerTarget.startsWith(FILE_URL_SCHEME)) {
    return fileURLToPath(trimmedTarget)
  }
  if (lowerTarget.startsWith(SQLITE_TRIPLE_SLASH_SCHEME)) {
    return fileURLToPath(`${FILE_URL_SCHEME}${trimmedTarget.slice(SQLITE_URL_SCHEME.length)}`)
  }
  const strippedTarget = stripSqlitePrefix(trimmedTarget, lowerTarget)
  return path.resolve(baseDir ?? process.cwd(), strippedTarget)
}

function stripSqlitePrefix(trimmedTarget: string, lowerTarget: string): string {
  if (lowerTarget.startsWith(FILE_PREFIX)) {
    return trimmedTarget.slice(FILE_PREFIX.length)
  }
  if (lowerTarget.startsWith(SQLITE_URL_SCHEME)) {
    return trimmedTarget.slice(SQLITE_URL_SCHEME.length)
  }
  if (lowerTarget.startsWith(SQLITE_PREFIX)) {
    return trimmedTarget.slice(SQLITE_PREFIX.length)
  }
  return trimmedTarget
}

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) return
  Atomics.wait(syncSleepState, 0, 0, delayMs)
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const errorCode = (error as { readonly code?: unknown }).code
  if (typeof errorCode === 'string' && errorCode.startsWith(SQLITE_BUSY_CODE_PREFIX)) {
    return true
  }
  const errorMessage = (error as { readonly message?: unknown }).message
  return (
    typeof errorMessage === 'string' &&
    errorMessage.toLowerCase().includes(SQLITE_DATABASE_LOCKED_MESSAGE)
  )
}

function wrapSqlitePragmaError(
  error: unknown,
  directive: string,
  attempts: number,
  busyTimeoutMs: number,
): DatabaseError {
  if (DatabaseError.is(error)) {
    return error
  }
  const isBusy = isSqliteBusyError(error)
  return new DatabaseError({
    code: isBusy ? SqliteErrorCode.BUSY : SqliteErrorCode.PRAGMA_FAILED,
    message: isBusy
      ? `SQLite database remained busy while applying PRAGMA ${directive} after ${attempts} attempt(s)`
      : `Failed to apply SQLite PRAGMA ${directive}: ${error instanceof Error ? error.message : String(error)}`,
    httpStatus: isBusy ? HTTP_STATUS_SERVICE_UNAVAILABLE : HTTP_STATUS_INTERNAL_ERROR,
    retryable: isBusy,
    details: { directive, attempts, busyTimeoutMs },
    cause: error,
  })
}

function ensureSqliteWalMode(rawDb: BetterSqlite3Database, busyTimeoutMs: number): void {
  const walDirective = `journal_mode = ${SQLITE_JOURNAL_MODE}`
  const deadline = Date.now() + busyTimeoutMs
  let retryDelayMs = WAL_RETRY_BASE_DELAY_MS

  for (let attempt = 1; attempt <= WAL_RETRY_MAX_ATTEMPTS; attempt += 1) {
    try {
      const currentMode = String(rawDb.pragma('journal_mode', { simple: true })).toLowerCase()
      if (currentMode === SQLITE_JOURNAL_MODE_LOWER) {
        return
      }
      rawDb.pragma(walDirective)
      return
    } catch (error) {
      const remainingMs = deadline - Date.now()
      const canRetry =
        isSqliteBusyError(error) && attempt < WAL_RETRY_MAX_ATTEMPTS && remainingMs > 0
      if (!canRetry) {
        throw wrapSqlitePragmaError(error, walDirective, attempt, busyTimeoutMs)
      }
      sleepSyncMs(Math.min(remainingMs, retryDelayMs))
      retryDelayMs = Math.min(WAL_RETRY_MAX_DELAY_MS, retryDelayMs * WAL_RETRY_BACKOFF_FACTOR)
    }
  }
}

/**
 * Apply the 7 Elysia-AI production SQLite PRAGMA directives in deterministic order, configuring
 * `busy_timeout` before `journal_mode = WAL`, skipping redundant WAL switches when already active,
 * and wrapping exhausted `SQLITE_BUSY` / PRAGMA errors in {@link DatabaseError}.
 *
 * @param rawDb - Open `better-sqlite3` database instance.
 * @param options - Optional busy timeout override and readonly flag.
 */
export function applySqliteGoldenPragmas(
  rawDb: BetterSqlite3Database,
  options?: SqlitePragmaOptions,
): void {
  const busyTimeoutMs = options?.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError(`SQLite busy_timeout must be a non-negative integer, got ${busyTimeoutMs}`)
  }

  const directives = buildSqlitePragmaDirectives(busyTimeoutMs, options?.isReadonly ?? false)
  const walDirective = `journal_mode = ${SQLITE_JOURNAL_MODE}`

  for (const directive of directives) {
    if (directive === walDirective) {
      ensureSqliteWalMode(rawDb, busyTimeoutMs)
      continue
    }
    try {
      rawDb.pragma(directive)
    } catch (error) {
      throw wrapSqlitePragmaError(error, directive, 1, busyTimeoutMs)
    }
  }
}

/**
 * Read the effective values of all 7 golden SQLite PRAGMAs from an open connection.
 *
 * @param rawDb - Open `better-sqlite3` database instance.
 * @returns Typed snapshot of active SQLite PRAGMA values.
 */
export function readSqlitePragmas(rawDb: BetterSqlite3Database): SqlitePragmaSnapshot {
  const journalMode = String(rawDb.pragma('journal_mode', { simple: true })).toLowerCase()
  const synchronous = Number(rawDb.pragma('synchronous', { simple: true }))
  const busyTimeoutMs = Number(rawDb.pragma('busy_timeout', { simple: true }))
  const foreignKeys = Number(rawDb.pragma('foreign_keys', { simple: true }))
  const cacheSize = Number(rawDb.pragma('cache_size', { simple: true }))
  const tempStore = Number(rawDb.pragma('temp_store', { simple: true }))
  const walAutocheckpointPages = Number(rawDb.pragma('wal_autocheckpoint', { simple: true }))

  return {
    journalMode,
    synchronous,
    busyTimeoutMs,
    isForeignKeysEnabled: foreignKeys === 1,
    cacheSize,
    tempStore,
    walAutocheckpointPages,
  }
}

/**
 * Open a `better-sqlite3` database, apply the 7 golden PRAGMAs immediately, and wrap it in a
 * strongly typed Kysely instance configured with `BEGIN IMMEDIATE` write transactions.
 *
 * @param options - Connection path, busy timeout, and directory creation options.
 * @returns A managed {@link SqliteConnectionHandle} with idempotent `close()`.
 */
export function createSqliteConnection(options: SqliteConnectionOptions): SqliteConnectionHandle {
  const resolvedFilename = resolveSqliteFilename(options.filename, options.baseDir)
  const isInMemory = resolvedFilename === SQLITE_MEMORY_PATH
  const isReadonly = options.isReadonly ?? false
  const shouldCreateParentDir = options.shouldCreateParentDir ?? true

  if (!isInMemory && !isReadonly && shouldCreateParentDir) {
    fs.mkdirSync(path.dirname(resolvedFilename), { recursive: true })
  }

  const busyTimeoutMs = options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS
  const rawDb = new BetterSqlite3(resolvedFilename, {
    readonly: isReadonly,
    timeout: busyTimeoutMs,
  })

  try {
    applySqliteGoldenPragmas(rawDb, { busyTimeoutMs, isReadonly })
  } catch (error) {
    rawDb.close()
    throw error
  }

  const kysely = new Kysely<DatabaseSchema>({
    dialect: new ImmediateSqliteDialect({
      database: rawDb,
    }),
  })

  return {
    kysely,
    raw: rawDb,
    filename: resolvedFilename,
    isInMemory,
    async close(): Promise<void> {
      await kysely.destroy()
      // Kysely skips driver.destroy() if no query ever initialized the driver.
      if (rawDb.open) {
        rawDb.close()
      }
    },
  }
}

async function rollbackTransactionSafely<TDatabase>(
  connectionDb: Kysely<TDatabase>,
): Promise<void> {
  try {
    await sql.raw(SQL_ROLLBACK).execute(connectionDb)
  } catch (rollbackError) {
    const isAlreadyRolledBack =
      rollbackError instanceof Error &&
      rollbackError.message.toLowerCase().includes(NO_ACTIVE_TRANSACTION_MESSAGE)
    if (!isAlreadyRolledBack) {
      throw rollbackError
    }
  }
}

/**
 * Execute an asynchronous write transaction explicitly framed with `BEGIN IMMEDIATE`, `COMMIT`,
 * and automatic `ROLLBACK` on failure while holding Kysely's pinned connection mutex.
 *
 * @param db - Kysely instance targeting SQLite.
 * @param callback - Async transaction body receiving the pinned connection-scoped Kysely handle.
 * @returns The value resolved by `callback`.
 */
export async function runImmediateTransaction<TDatabase, TResult>(
  db: Kysely<TDatabase>,
  callback: (trx: Kysely<TDatabase>) => Promise<TResult>,
): Promise<TResult> {
  return db.connection().execute(async (connectionDb) => {
    await sql.raw(SQL_BEGIN_IMMEDIATE).execute(connectionDb)
    try {
      const outcome = await callback(connectionDb)
      await sql.raw(SQL_COMMIT).execute(connectionDb)
      return outcome
    } catch (error) {
      await rollbackTransactionSafely(connectionDb)
      throw error
    }
  })
}

/**
 * Trigger an explicit SQLite WAL checkpoint (`PRAGMA wal_checkpoint(<mode>)`).
 *
 * Defaults to `TRUNCATE` to flush frames into the main database file and truncate the WAL file
 * cleanly before shutdown or maintenance operations.
 *
 * @param rawDb - Open `better-sqlite3` database instance.
 * @param mode - SQLite WAL checkpoint mode (defaults to {@link WalCheckpointMode.TRUNCATE}).
 * @returns Checkpoint frame counts and busy status reported by SQLite.
 */
export function runWalCheckpoint(
  rawDb: BetterSqlite3Database,
  mode: WalCheckpointMode = WalCheckpointMode.TRUNCATE,
): WalCheckpointResult {
  if (!VALID_WAL_CHECKPOINT_MODES.has(mode)) {
    throw new RangeError(`Unsupported SQLite WAL checkpoint mode: ${String(mode)}`)
  }

  const rows = rawDb.pragma(`wal_checkpoint(${mode})`) as RawCheckpointRow[]
  const firstRow = rows[0]
  if (!firstRow) {
    throw new Error(`SQLite wal_checkpoint(${mode}) returned no diagnostic row`)
  }

  return {
    mode,
    isBusy: firstRow.busy !== 0,
    logFrames: firstRow.log,
    checkpointedFrames: firstRow.checkpointed,
  }
}

/**
 * Validate that a bitmask occupies only the non-negative low 31 bits (`0..30`), avoiding
 * JavaScript signed 32-bit bitwise sign overflow across SQLite and PostgreSQL.
 *
 * @param mask - Integer bitmask to validate.
 * @returns The validated bitmask integer.
 * @throws {RangeError} When `mask` is not an integer in `[0, 0x7fffffff]`.
 */
export function assertSafeBitMask(mask: number): number {
  if (!Number.isInteger(mask) || mask < SAFE_BITMASK_MIN || mask > SAFE_BITMASK_MAX) {
    throw new RangeError(
      `Bitmask must be a safe 31-bit integer in [${SAFE_BITMASK_MIN}, ${SAFE_BITMASK_MAX}], got ${mask}`,
    )
  }
  return mask
}

function assertSqlColumnIdentifier(columnName: string): string {
  if (!SQL_IDENTIFIER_PATTERN.test(columnName)) {
    throw new RangeError(`Invalid SQL column identifier for bitwise operation: "${columnName}"`)
  }
  return columnName
}

/**
 * Build a cross-dialect SQL expression that atomically sets bitmask flags (`<col> | <mask>`).
 *
 * @param columnName - Name of the integer flags column (e.g. `'flags'`).
 * @param mask - Safe 31-bit integer mask to OR into the column.
 * @returns Kysely raw SQL expression for use inside `.set({ ... })`.
 */
export function createBitwiseSetExpression(columnName: string, mask: number): RawBuilder<number> {
  const safeColumn = assertSqlColumnIdentifier(columnName)
  const safeMask = assertSafeBitMask(mask)
  return sql<number>`${sql.ref(safeColumn)} | CAST(${safeMask} AS BIGINT)`
}

/**
 * Build a cross-dialect SQL expression that atomically clears bitmask flags (`<col> & ~<mask>`).
 *
 * @param columnName - Name of the integer flags column (e.g. `'flags'`).
 * @param mask - Safe 31-bit integer mask to clear from the column.
 * @returns Kysely raw SQL expression for use inside `.set({ ... })`.
 */
export function createBitwiseClearExpression(columnName: string, mask: number): RawBuilder<number> {
  const safeColumn = assertSqlColumnIdentifier(columnName)
  const safeMask = assertSafeBitMask(mask)
  return sql<number>`${sql.ref(safeColumn)} & ~CAST(${safeMask} AS BIGINT)`
}

/**
 * Build a cross-dialect SQL expression that atomically enables or disables bitmask flags.
 *
 * @param columnName - Name of the integer flags column (e.g. `'flags'`).
 * @param mask - Safe 31-bit integer mask to set or clear.
 * @param isEnabled - When `true`, sets bits (`| mask`); when `false`, clears bits (`& ~mask`).
 * @returns Kysely raw SQL expression for use inside `.set({ ... })`.
 */
export function createBitwiseToggleExpression(
  columnName: string,
  mask: number,
  isEnabled: boolean,
): RawBuilder<number> {
  return isEnabled
    ? createBitwiseSetExpression(columnName, mask)
    : createBitwiseClearExpression(columnName, mask)
}

/**
 * Test whether every bit in `mask` is currently set on a stored integer `flags` value.
 *
 * @param flags - Current integer flags bitmask loaded from the database.
 * @param mask - Safe 31-bit integer mask to test.
 * @returns `true` if all bits in `mask` are set in `flags`.
 */
export function hasBitFlag(flags: number, mask: number): boolean {
  const safeMask = assertSafeBitMask(mask)
  return (flags & safeMask) === safeMask
}
