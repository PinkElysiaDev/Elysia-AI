import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Database as BetterSqlite3Database } from 'better-sqlite3'
import {
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from 'kysely'
import { SQLITE_BUSY_TIMEOUT_MS, SQLITE_MEMORY_PATH } from '../dialects/sqlite.ts'
import { CORE_TABLE_NAME_SET, type DatabaseSchema } from '../schema.ts'
import { buildSchemaMigrationsBootstrapStatements, CORE_MIGRATIONS } from './0001_init_core.ts'
import {
  describePreMigrationBackupStrategy,
  type PreMigrationBackupGuidance,
  runDialectWriteTransaction,
  stripSqlCommentsAndLiterals,
} from './pg-compat.ts'
import {
  type AppliedMigrationRecord,
  DbDialect,
  type MigrationDefinition,
  MigrationError,
  MigrationErrorCode,
  type MigrationRunReport,
  type PluginMigrationContext,
  type PluginMigrationDefinition,
} from './types.ts'

/** Migration scope name reserved for the 12 core Elysia-AI tables. */
export const CORE_MIGRATION_SCOPE = 'core'

/** Default maximum number of SQLite pre-migration `.db.bak` snapshots retained on disk. */
export const DEFAULT_MAX_BACKUP_FILES = 10

/** Regex whitelist governing valid plugin short names for table prefixing. */
export const PLUGIN_SHORT_NAME_PATTERN = /^[a-z][a-z0-9_]{1,31}$/

/** Reserved prefixes disallowed as plugin migration short names. */
export const RESERVED_PLUGIN_PREFIXES: ReadonlySet<string> = new Set([
  'core',
  'agent',
  'elysia',
  'sqlite',
  'schema',
  'system',
  'internal',
  'plugin',
  'admin',
  'runtime',
  'kernel',
  'database',
  'config',
  'webui',
])

const PLUGIN_SCOPE_PREFIX = 'plugin:'
const PLUGIN_TABLE_SEPARATOR = '__'
const PLUGIN_INDEX_PREFIX = 'idx_'
const SQLITE_INTERNAL_PREFIX = 'sqlite_'
const MIGRATION_VERSION_PATTERN = /^\d{4}_[a-z0-9_]+$/
const IDENTIFIER_SUFFIX_PATTERN = /^[a-z][a-z0-9_]*$/
const BACKUP_FILE_PREFIX = 'elysia-pre-'
const BACKUP_FILE_SUFFIX = '.db.bak'
const BACKUP_DIR_SEGMENTS = ['backups', 'db'] as const
const BACKUP_RANDOM_BYTES = 4
const BACKUP_PID_PREFIX = 'p'
const BACKUP_TIMESTAMP_SUFFIX_PATTERN = /-(\d{8}T\d{9}Z-\d+(?:-p\d+-[0-9a-f]{8})?)\.db\.bak$/
const BACKUP_SEQUENCE_PAD_LENGTH = 4
const MTIME_SORT_KEY_PAD_LENGTH = 16
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HASH_ALGORITHM_SHA256 = 'sha256'
const HASH_DIGEST_HEX = 'hex'
const FIRST_CAPTURE_GROUP = 1
const SECOND_CAPTURE_GROUP = 2
const PG_ADVISORY_LOCK_NAMESPACE = 'elysia:migration:'
const PG_ADVISORY_LOCK_INT32_MASK = 0x7fffffff
const SQLITE_MIGRATION_LOCK_SUFFIX = '.migrate.lock'
const DEFAULT_SQLITE_STALE_LOCK_MS = 60_000
const LOCK_RETRY_INITIAL_DELAY_MS = 20
const LOCK_RETRY_MAX_DELAY_MS = 100
const LOCK_RETRY_BACKOFF_FACTOR = 2
const LOCK_RETRY_JITTER_MAX_MS = 15
const LOCK_TOKEN_RANDOM_BYTES = 4
const LOCK_UNLINK_MAX_ATTEMPTS = 5
const LOCK_UNLINK_RETRY_DELAY_MS = 10
const RETRYABLE_FS_LOCK_ERROR_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES'])
const FS_ERROR_EXISTS = 'EEXIST'
const FS_ERROR_NOT_FOUND = 'ENOENT'

const FORBIDDEN_PLUGIN_STATEMENT_PATTERN =
  /^\s*(?:(?:PRAGMA|ATTACH|DETACH|VACUUM|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|REINDEX|COPY|GRANT|REVOKE|LOCK|CLUSTER|ANALYZE|DO|SET|RESET|DISCARD|LISTEN|UNLISTEN|NOTIFY|PREPARE|EXECUTE|DEALLOCATE|COMMENT)\b|(?:CREATE|ALTER|DROP)\s+(?:SCHEMA|EXTENSION|ROLE|USER|DATABASE|TABLESPACE|FUNCTION|PROCEDURE|SYSTEM)\b)/i

const IDENT_TOKEN =
  '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)(?:\\s*\\.\\s*(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*))?'
const IDENT_LIST_TOKEN = `${IDENT_TOKEN}(?:\\s*,\\s*${IDENT_TOKEN})*`

const TABLE_MUTATION_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\bCREATE\\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\\s+)?(?:VIRTUAL\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENT_TOKEN})`, 'gi'),
  new RegExp(
    `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${IDENT_TOKEN}\\s+RENAME\\s+TO\\s+(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(
    `\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:TEMP|TEMPORARY|MATERIALIZED)\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(
    `\\bALTER\\s+(?:MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(
    `\\bALTER\\s+(?:MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+EXISTS\\s+)?${IDENT_TOKEN}\\s+RENAME\\s+TO\\s+(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(`\\bREFRESH\\s+MATERIALIZED\\s+VIEW\\s+(?:CONCURRENTLY\\s+)?(${IDENT_TOKEN})`, 'gi'),
  new RegExp(`\\bMERGE\\s+INTO\\s+(?:ONLY\\s+)?(${IDENT_TOKEN})`, 'gi'),
  new RegExp(
    `\\bINSERT\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?INTO\\s+(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(`\\bREPLACE\\s+INTO\\s+(${IDENT_TOKEN})`, 'gi'),
  new RegExp(
    `(?<!\\b(?:ON|DO|BEFORE|AFTER|OF|FOR)\\s+)\\bUPDATE\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?(?:ONLY\\s+)?(${IDENT_TOKEN})`,
    'gi',
  ),
  new RegExp(`\\bDELETE\\s+FROM\\s+(?:ONLY\\s+)?(${IDENT_TOKEN})`, 'gi'),
  new RegExp(`\\bPARTITION\\s+OF\\s+(${IDENT_TOKEN})`, 'gi'),
  new RegExp(`\\b(?:ATTACH|DETACH)\\s+PARTITION\\s+(${IDENT_TOKEN})`, 'gi'),
]

const TABLE_LIST_MUTATION_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_LIST_TOKEN})`, 'gi'),
  new RegExp(
    `\\bDROP\\s+(?:MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_LIST_TOKEN})`,
    'gi',
  ),
  new RegExp(`\\bTRUNCATE\\s+(?:TABLE\\s+)?(?:ONLY\\s+)?(${IDENT_LIST_TOKEN})`, 'gi'),
  new RegExp(`\\bINHERITS\\s*\\(\\s*(${IDENT_LIST_TOKEN})\\s*\\)`, 'gi'),
]

const ALTER_TABLE_START_PATTERN = /^\s*ALTER\s+TABLE\b/i
const ALTER_TABLE_INHERIT_PATTERN = new RegExp(
  `(?<!\\b(?:ADD|DROP|ALTER|RENAME|COLUMN)\\s+)\\b(?:NO\\s+)?INHERIT\\s+(${IDENT_TOKEN})`,
  'gi',
)

const CREATE_INDEX_PATTERN = new RegExp(
  `\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_TOKEN})\\s+ON\\s+(?:ONLY\\s+)?(${IDENT_TOKEN})`,
  'gi',
)
const DROP_INDEX_PATTERN = new RegExp(
  `\\bDROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT_LIST_TOKEN})`,
  'gi',
)
const ALTER_INDEX_PATTERN = new RegExp(
  `\\bALTER\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_TOKEN})(?:\\s+RENAME\\s+TO\\s+(${IDENT_TOKEN}))?`,
  'gi',
)
const CREATE_TRIGGER_PATTERN = new RegExp(
  `\\bCREATE\\s+(?:TEMP\\s+|TEMPORARY\\s+)?TRIGGER\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT_TOKEN})[\\s\\S]+?\\bON\\s+(${IDENT_TOKEN})`,
  'gi',
)
const DROP_TRIGGER_PATTERN = new RegExp(
  `\\bDROP\\s+TRIGGER\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT_TOKEN})`,
  'gi',
)
const FOREIGN_KEY_REFERENCES_PATTERN = new RegExp(`\\bREFERENCES\\s+(${IDENT_TOKEN})`, 'gi')

let nextBackupSequence = 0

/**
 * Configuration options for constructing a {@link MigrationRunner}.
 */
export interface MigrationRunnerOptions {
  /** Typed Kysely database instance used to execute migrations and update `schema_migrations`. */
  readonly db: Kysely<DatabaseSchema>
  /** Target SQL dialect (`sqlite` or `postgres`). */
  readonly dialect: DbDialect
  /** Underlying `better-sqlite3` handle enabling `VACUUM INTO` snapshots for file-backed DBs. */
  readonly sqliteDb?: BetterSqlite3Database
  /** Directory for SQLite pre-migration snapshots (defaults to `<dbDir>/backups/db`). */
  readonly backupDir?: string
  /** Maximum number of `.db.bak` snapshots kept on disk (defaults to {@link DEFAULT_MAX_BACKUP_FILES}). */
  readonly maxBackupFiles?: number
  /** Override core migration list (defaults to {@link CORE_MIGRATIONS}). */
  readonly coreMigrations?: readonly MigrationDefinition[]
  /** Optional callback invoked when PostgreSQL skips SQLite `VACUUM INTO` for logical backup. */
  readonly onBackupNotice?: (guidance: PreMigrationBackupGuidance) => void
  /** Maximum wait in milliseconds for acquiring a file-backed SQLite `.migrate.lock`. */
  readonly busyTimeoutMs?: number
  /** Age threshold in milliseconds before an abandoned `.migrate.lock` is reclaimed as stale. */
  readonly staleLockTimeoutMs?: number
}

/**
 * Compute a deterministic non-negative 32-bit PostgreSQL advisory lock key for a migration scope.
 *
 * @param scope - Migration scope identifier (e.g. `'core'` or `'plugin:rss'`).
 * @returns Non-negative 32-bit integer key compatible with `pg_advisory_lock`.
 */
export function computeMigrationScopeLockKey(scope: string): number {
  const digest = createHash(HASH_ALGORITHM_SHA256)
    .update(`${PG_ADVISORY_LOCK_NAMESPACE}${scope}`, 'utf8')
    .digest()
  return digest.readUInt32BE(0) & PG_ADVISORY_LOCK_INT32_MASK
}

/**
 * Compute a deterministic 64-char lowercase SHA-256 checksum for a migration's `checksumSource`.
 *
 * Line endings are normalized (`CRLF` → `LF`) so cross-platform checkouts produce identical hashes.
 *
 * @param checksumSource - Canonical migration source text.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function computeMigrationChecksum(checksumSource: string): string {
  const normalized = checksumSource.replaceAll('\r\n', '\n').trim()
  return createHash(HASH_ALGORITHM_SHA256).update(normalized, 'utf8').digest(HASH_DIGEST_HEX)
}

/**
 * Validate a plugin short name against the Elysia-AI regex whitelist and reserved prefix blocklist.
 *
 * @param pluginShortName - Candidate plugin short name used to form `<pluginShortName>__` tables.
 * @throws {MigrationError} With `INVALID_PLUGIN_NAME` or `RESERVED_PLUGIN_NAME` on violation.
 */
export function assertValidPluginShortName(pluginShortName: string): void {
  if (
    !PLUGIN_SHORT_NAME_PATTERN.test(pluginShortName) ||
    pluginShortName.includes(PLUGIN_TABLE_SEPARATOR)
  ) {
    throw new MigrationError({
      code: MigrationErrorCode.INVALID_PLUGIN_NAME,
      message: `Invalid plugin short name "${pluginShortName}": must match ${PLUGIN_SHORT_NAME_PATTERN} without "__"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName },
    })
  }

  if (
    RESERVED_PLUGIN_PREFIXES.has(pluginShortName) ||
    pluginShortName.startsWith(SQLITE_INTERNAL_PREFIX)
  ) {
    throw new MigrationError({
      code: MigrationErrorCode.RESERVED_PLUGIN_NAME,
      message: `Plugin short name "${pluginShortName}" is reserved and cannot be used for plugin migrations`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName },
    })
  }
}

function unquoteSqlIdentifier(rawIdentifier: string, pluginShortName: string): string {
  const trimmed = rawIdentifier.trim()
  if (trimmed.includes('.')) {
    throw new MigrationError({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      message: `Plugin "${pluginShortName}" must not use schema-qualified identifier "${trimmed}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName, identifier: trimmed },
    })
  }

  const isWrapped =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  return (isWrapped ? trimmed.slice(1, -1) : trimmed).toLowerCase()
}

/**
 * Assert that a table identifier belongs exclusively to `<pluginShortName>__` and never targets
 * any of the 12 core tables, SQLite internal tables, or another plugin's namespace.
 *
 * @param tableName - Table identifier (quoted or unquoted).
 * @param pluginShortName - Validated owning plugin short name.
 * @returns Normalized lowercase table name.
 * @throws {MigrationError} With `FORBIDDEN_TABLE_ACCESS` if the table is outside plugin scope.
 */
export function assertPluginTableName(tableName: string, pluginShortName: string): string {
  assertValidPluginShortName(pluginShortName)
  const normalized = unquoteSqlIdentifier(tableName, pluginShortName)
  const requiredPrefix = `${pluginShortName}${PLUGIN_TABLE_SEPARATOR}`
  const suffix = normalized.startsWith(requiredPrefix)
    ? normalized.slice(requiredPrefix.length)
    : ''

  if (
    CORE_TABLE_NAME_SET.has(normalized) ||
    normalized.startsWith(SQLITE_INTERNAL_PREFIX) ||
    !normalized.startsWith(requiredPrefix) ||
    !IDENTIFIER_SUFFIX_PATTERN.test(suffix)
  ) {
    throw new MigrationError({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      message: `Plugin "${pluginShortName}" is forbidden from accessing table "${normalized}"; tables must start with "${requiredPrefix}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName, tableName: normalized, requiredPrefix },
    })
  }

  return normalized
}

/**
 * Assert that an index identifier belongs exclusively to `<pluginShortName>__` or
 * `idx_<pluginShortName>__`.
 *
 * @param indexName - Index identifier (quoted or unquoted).
 * @param pluginShortName - Validated owning plugin short name.
 * @returns Normalized lowercase index name.
 * @throws {MigrationError} With `FORBIDDEN_TABLE_ACCESS` if the index is outside plugin scope.
 */
export function assertPluginIndexName(indexName: string, pluginShortName: string): string {
  assertValidPluginShortName(pluginShortName)
  const normalized = unquoteSqlIdentifier(indexName, pluginShortName)
  const tablePrefix = `${pluginShortName}${PLUGIN_TABLE_SEPARATOR}`
  const indexPrefix = `${PLUGIN_INDEX_PREFIX}${tablePrefix}`

  const matchedPrefix = normalized.startsWith(indexPrefix)
    ? indexPrefix
    : normalized.startsWith(tablePrefix)
      ? tablePrefix
      : null
  const suffix = matchedPrefix ? normalized.slice(matchedPrefix.length) : ''

  if (!matchedPrefix || !IDENTIFIER_SUFFIX_PATTERN.test(suffix)) {
    throw new MigrationError({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      message: `Plugin "${pluginShortName}" index "${normalized}" must start with "${indexPrefix}" or "${tablePrefix}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName, indexName: normalized, expectedPrefix: indexPrefix },
    })
  }

  return normalized
}

function assertForeignKeyTargetsInStatement(statement: string, pluginShortName: string): void {
  const requiredPrefix = `${pluginShortName}${PLUGIN_TABLE_SEPARATOR}`
  for (const match of statement.matchAll(FOREIGN_KEY_REFERENCES_PATTERN)) {
    const rawTarget = match[FIRST_CAPTURE_GROUP]
    if (!rawTarget) continue
    const normalizedTarget = unquoteSqlIdentifier(rawTarget, pluginShortName)
    if (CORE_TABLE_NAME_SET.has(normalizedTarget) || !normalizedTarget.startsWith(requiredPrefix)) {
      throw new MigrationError({
        code: MigrationErrorCode.FORBIDDEN_CROSS_DOMAIN_FK,
        message: `Plugin "${pluginShortName}" cannot declare physical foreign key referencing "${normalizedTarget}"; cross-domain foreign keys are forbidden`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        details: { pluginShortName, referencedTable: normalizedTarget },
      })
    }
  }
}

function assertPatternGroupValid(
  statement: string,
  pattern: RegExp,
  groupIndex: number,
  validateIdentifier: (identifier: string) => void,
): void {
  for (const match of statement.matchAll(pattern)) {
    const captured = match[groupIndex]
    if (captured) {
      validateIdentifier(captured)
    }
  }
}

function assertIdentifierListPatternValid(
  statement: string,
  pattern: RegExp,
  validateIdentifier: (identifier: string) => void,
): void {
  assertPatternGroupValid(statement, pattern, FIRST_CAPTURE_GROUP, (identifierList) => {
    for (const rawItem of identifierList.split(',')) {
      validateIdentifier(rawItem)
    }
  })
}

function assertSinglePluginStatementAllowed(statement: string, pluginShortName: string): void {
  if (FORBIDDEN_PLUGIN_STATEMENT_PATTERN.test(statement)) {
    throw new MigrationError({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      message: `Plugin "${pluginShortName}" migration attempted a forbidden SQL control command`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName },
    })
  }

  const assertTable = (identifier: string): void => {
    assertPluginTableName(identifier, pluginShortName)
  }
  const assertIndex = (identifier: string): void => {
    assertPluginIndexName(identifier, pluginShortName)
  }

  for (const pattern of TABLE_MUTATION_PATTERNS) {
    assertPatternGroupValid(statement, pattern, FIRST_CAPTURE_GROUP, assertTable)
  }
  for (const pattern of TABLE_LIST_MUTATION_PATTERNS) {
    assertIdentifierListPatternValid(statement, pattern, assertTable)
  }
  assertPatternGroupValid(statement, CREATE_INDEX_PATTERN, FIRST_CAPTURE_GROUP, assertIndex)
  assertPatternGroupValid(statement, CREATE_INDEX_PATTERN, SECOND_CAPTURE_GROUP, assertTable)
  assertIdentifierListPatternValid(statement, DROP_INDEX_PATTERN, assertIndex)
  assertPatternGroupValid(statement, ALTER_INDEX_PATTERN, FIRST_CAPTURE_GROUP, assertIndex)
  assertPatternGroupValid(statement, ALTER_INDEX_PATTERN, SECOND_CAPTURE_GROUP, assertIndex)
  assertPatternGroupValid(statement, CREATE_TRIGGER_PATTERN, FIRST_CAPTURE_GROUP, assertTable)
  assertPatternGroupValid(statement, CREATE_TRIGGER_PATTERN, SECOND_CAPTURE_GROUP, assertTable)
  assertPatternGroupValid(statement, DROP_TRIGGER_PATTERN, FIRST_CAPTURE_GROUP, assertTable)
  if (ALTER_TABLE_START_PATTERN.test(statement)) {
    assertPatternGroupValid(
      statement,
      ALTER_TABLE_INHERIT_PATTERN,
      FIRST_CAPTURE_GROUP,
      assertTable,
    )
  }
  assertForeignKeyTargetsInStatement(statement, pluginShortName)
}

/**
 * Inspect raw SQL executed during a plugin migration and reject any DDL/DML statement touching
 * core tables, other plugins' tables, invalid index prefixes, control commands, or cross-domain
 * physical foreign keys.
 *
 * @param rawSql - SQL text about to be executed inside a plugin migration.
 * @param pluginShortName - Validated owning plugin short name.
 * @throws {MigrationError} With `FORBIDDEN_TABLE_ACCESS` or `FORBIDDEN_CROSS_DOMAIN_FK`.
 */
export function assertPluginSqlAllowed(rawSql: string, pluginShortName: string): void {
  assertValidPluginShortName(pluginShortName)
  const sanitized = stripSqlCommentsAndLiterals(rawSql)
  const statements = sanitized
    .split(';')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)

  for (const statement of statements) {
    assertSinglePluginStatementAllowed(statement, pluginShortName)
  }
}

function createGuardedDialect(dialect: DbDialect, guardedDriver: Driver): Dialect {
  if (dialect === DbDialect.POSTGRES) {
    return {
      createDriver: () => guardedDriver,
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
    }
  }
  return {
    createDriver: () => guardedDriver,
    createQueryCompiler: () => new SqliteQueryCompiler(),
    createAdapter: () => new SqliteAdapter(),
    createIntrospector: (db) => new SqliteIntrospector(db),
  }
}

function createGuardedPluginKysely(
  innerConnection: DatabaseConnection,
  dialect: DbDialect,
  pluginShortName: string,
): Kysely<unknown> {
  const guardedConnection: DatabaseConnection = {
    executeQuery(compiledQuery) {
      assertPluginSqlAllowed(compiledQuery.sql, pluginShortName)
      return innerConnection.executeQuery(compiledQuery)
    },
    streamQuery(compiledQuery, chunkSize) {
      assertPluginSqlAllowed(compiledQuery.sql, pluginShortName)
      return innerConnection.streamQuery(compiledQuery, chunkSize)
    },
  }

  const rejectNestedTx = async (): Promise<never> => {
    throw new MigrationError({
      code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
      message: `Plugin "${pluginShortName}" cannot manage nested transactions inside a migration`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { pluginShortName },
    })
  }

  const guardedDriver: Driver = {
    async init() {},
    async acquireConnection() {
      return guardedConnection
    },
    beginTransaction: rejectNestedTx,
    commitTransaction: rejectNestedTx,
    rollbackTransaction: rejectNestedTx,
    async releaseConnection() {},
    async destroy() {},
  }

  return new Kysely<unknown>({ dialect: createGuardedDialect(dialect, guardedDriver) })
}

function createPluginMigrationContext(
  guardedDb: Kysely<unknown>,
  dialect: DbDialect,
  pluginShortName: string,
): PluginMigrationContext {
  const tablePrefix = `${pluginShortName}${PLUGIN_TABLE_SEPARATOR}`
  const indexPrefix = `${PLUGIN_INDEX_PREFIX}${tablePrefix}`
  const scope = `${PLUGIN_SCOPE_PREFIX}${pluginShortName}`

  return {
    pluginShortName,
    scope,
    tablePrefix,
    indexPrefix,
    dialect,
    db: guardedDb,
    qualifyTableName(baseName: string): string {
      return assertPluginTableName(`${tablePrefix}${baseName}`, pluginShortName)
    },
    qualifyIndexName(baseName: string): string {
      return assertPluginIndexName(`${indexPrefix}${baseName}`, pluginShortName)
    },
    assertTableName(tableName: string): string {
      return assertPluginTableName(tableName, pluginShortName)
    },
    assertIndexName(indexName: string): string {
      return assertPluginIndexName(indexName, pluginShortName)
    },
    async executeSql(statement: string, parameters?: readonly unknown[]): Promise<void> {
      // guardedDb enforces assertPluginSqlAllowed at the DatabaseConnection execution boundary.
      await guardedDb.executeQuery(CompiledQuery.raw(statement, parameters ? [...parameters] : []))
    },
  }
}

function formatBackupTimestamp(now: Date): string {
  const isoDigits = now.toISOString().replaceAll('-', '').replaceAll(':', '').replace('.', '')
  nextBackupSequence += 1
  const paddedSequence = String(nextBackupSequence).padStart(BACKUP_SEQUENCE_PAD_LENGTH, '0')
  const randomSuffix = randomBytes(BACKUP_RANDOM_BYTES).toString(HASH_DIGEST_HEX)
  return `${isoDigits}-${paddedSequence}-${BACKUP_PID_PREFIX}${process.pid}-${randomSuffix}`
}

function sleepMs(durationMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs)
  })
}

function getFsErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined
  }
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function parseSqliteLockCreatedAt(rawContent: string): number | null {
  try {
    const parsed: unknown = JSON.parse(rawContent)
    if (!parsed || typeof parsed !== 'object') return null
    const createdAt = (parsed as { readonly createdAt?: unknown }).createdAt
    return typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null
  } catch {
    return null
  }
}

async function tryReclaimStaleSqliteLock(
  lockPath: string,
  staleLockTimeoutMs: number,
): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(lockPath)
    const rawContent = await fs.promises.readFile(lockPath, 'utf8')
    const createdAt = parseSqliteLockCreatedAt(rawContent) ?? stats.mtimeMs
    if (Date.now() - createdAt < staleLockTimeoutMs) {
      return false
    }
    await fs.promises.unlink(lockPath)
    return true
  } catch (error) {
    return getFsErrorCode(error) === FS_ERROR_NOT_FOUND
  }
}

async function tryCreateSqliteLockFile(lockPath: string, payloadJson: string): Promise<boolean> {
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(lockPath, 'wx')
  } catch (error) {
    if (getFsErrorCode(error) === FS_ERROR_EXISTS) return false
    throw error
  }
  let writeSucceeded = false
  try {
    await handle.writeFile(payloadJson, 'utf8')
    writeSucceeded = true
    return true
  } finally {
    await handle.close()
    if (!writeSucceeded) {
      await fs.promises.unlink(lockPath).catch(() => {})
    }
  }
}

async function releaseSqliteLockFile(lockPath: string, expectedToken: string): Promise<void> {
  for (let attempt = 0; attempt < LOCK_UNLINK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const rawContent = await fs.promises.readFile(lockPath, 'utf8')
      if (!rawContent.includes(expectedToken)) return
      await fs.promises.unlink(lockPath)
      return
    } catch (error) {
      const code = getFsErrorCode(error)
      if (code === FS_ERROR_NOT_FOUND) return
      if (!code || !RETRYABLE_FS_LOCK_ERROR_CODES.has(code)) return
      await sleepMs(LOCK_UNLINK_RETRY_DELAY_MS)
    }
  }
}

async function acquireSqliteMigrationLock(
  lockPath: string,
  scope: string,
  busyTimeoutMs: number,
  staleLockTimeoutMs: number,
): Promise<string> {
  const token = randomBytes(LOCK_TOKEN_RANDOM_BYTES).toString(HASH_DIGEST_HEX)
  const deadline = Date.now() + busyTimeoutMs
  let retryDelayMs = LOCK_RETRY_INITIAL_DELAY_MS

  while (true) {
    const payloadJson = JSON.stringify({ pid: process.pid, scope, createdAt: Date.now(), token })
    if (await tryCreateSqliteLockFile(lockPath, payloadJson)) {
      return token
    }
    if (await tryReclaimStaleSqliteLock(lockPath, staleLockTimeoutMs)) {
      continue
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new MigrationError({
        code: MigrationErrorCode.EXECUTION_FAILED,
        message: `Timed out after ${busyTimeoutMs}ms waiting for SQLite migration lock "${lockPath}"`,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
        details: { scope, lockPath, busyTimeoutMs },
      })
    }
    const jitterMs = Math.floor(Math.random() * LOCK_RETRY_JITTER_MAX_MS)
    await sleepMs(Math.min(remainingMs, retryDelayMs + jitterMs))
    retryDelayMs = Math.min(LOCK_RETRY_MAX_DELAY_MS, retryDelayMs * LOCK_RETRY_BACKOFF_FACTOR)
  }
}

async function withSqliteScopeLock<TResult>(
  lockPath: string,
  scope: string,
  busyTimeoutMs: number,
  staleLockTimeoutMs: number,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const token = await acquireSqliteMigrationLock(lockPath, scope, busyTimeoutMs, staleLockTimeoutMs)
  try {
    return await work()
  } finally {
    await releaseSqliteLockFile(lockPath, token)
  }
}

async function unlockPostgresAdvisoryLock(
  pinnedDb: Kysely<DatabaseSchema>,
  lockKey: number,
  shouldSuppressError: boolean,
): Promise<void> {
  try {
    await sql`SELECT pg_advisory_unlock(${sql.lit(lockKey)})`.execute(pinnedDb)
  } catch (unlockError) {
    if (!shouldSuppressError) {
      throw unlockError
    }
  }
}

async function withPostgresScopeLock<TResult>(
  db: Kysely<DatabaseSchema>,
  scope: string,
  work: (pinnedDb: Kysely<DatabaseSchema>) => Promise<TResult>,
): Promise<TResult> {
  const lockKey = computeMigrationScopeLockKey(scope)
  return db.connection().execute(async (pinnedDb) => {
    await sql`SELECT pg_advisory_lock(${sql.lit(lockKey)})`.execute(pinnedDb)
    let hasPrimaryError = false
    try {
      return await work(pinnedDb)
    } catch (error) {
      hasPrimaryError = true
      throw error
    } finally {
      await unlockPostgresAdvisoryLock(pinnedDb, lockKey, hasPrimaryError)
    }
  })
}

function extractBackupSortKey(fileName: string, fullPath: string): string {
  const match = BACKUP_TIMESTAMP_SUFFIX_PATTERN.exec(fileName)
  if (match?.[FIRST_CAPTURE_GROUP]) {
    return match[FIRST_CAPTURE_GROUP]
  }
  const mtimeMs = Math.trunc(fs.statSync(fullPath).mtimeMs)
  return `${String(mtimeMs).padStart(MTIME_SORT_KEY_PAD_LENGTH, '0')}-${fileName}`
}

function pruneOldBackups(backupDir: string, maxBackupFiles: number): void {
  const backupFiles = fs
    .readdirSync(backupDir)
    .filter((name) => name.startsWith(BACKUP_FILE_PREFIX) && name.endsWith(BACKUP_FILE_SUFFIX))
    .map((name) => {
      const fullPath = path.join(backupDir, name)
      return { name, fullPath, sortKey: extractBackupSortKey(name, fullPath) }
    })
    .sort((left, right) =>
      left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
    )

  const expiredBackups = backupFiles.slice(0, Math.max(0, backupFiles.length - maxBackupFiles))
  for (const expired of expiredBackups) {
    fs.rmSync(expired.fullPath, { force: true })
  }
}

function createSqlitePreMigrationBackup(
  sqliteDb: BetterSqlite3Database,
  backupDir: string,
  targetVersion: string,
  maxBackupFiles: number,
): string {
  fs.mkdirSync(backupDir, { recursive: true })
  const timestamp = formatBackupTimestamp(new Date())
  const backupFileName = `${BACKUP_FILE_PREFIX}${targetVersion}-${timestamp}${BACKUP_FILE_SUFFIX}`
  const backupPath = path.resolve(backupDir, backupFileName)
  const escapedPath = backupPath.replaceAll("'", "''")

  try {
    // VACUUM INTO folds active WAL frames into a consistent single-file snapshot.
    sqliteDb.exec(`VACUUM INTO '${escapedPath}'`)
    fs.accessSync(backupPath, fs.constants.R_OK)
    const stats = fs.statSync(backupPath)
    if (stats.size <= 0) {
      throw new Error('Generated SQLite backup snapshot is empty')
    }
  } catch (error) {
    fs.rmSync(backupPath, { force: true })
    throw new MigrationError({
      code: MigrationErrorCode.BACKUP_FAILED,
      message: `Failed to create SQLite pre-migration snapshot at "${backupPath}"`,
      details: { backupPath, targetVersion },
      cause: error,
    })
  }

  pruneOldBackups(backupDir, maxBackupFiles)
  return backupPath
}

interface NormalizedMigrationItem {
  readonly version: string
  readonly name: string
  readonly checksum: string
  readonly run: (trx: Kysely<DatabaseSchema>, dialect: DbDialect) => Promise<void>
}

function validateAndSortMigrations(
  scope: string,
  migrations: readonly NormalizedMigrationItem[],
): readonly NormalizedMigrationItem[] {
  const seenVersions = new Set<string>()
  for (const migration of migrations) {
    if (!MIGRATION_VERSION_PATTERN.test(migration.version)) {
      throw new MigrationError({
        code: MigrationErrorCode.INVALID_VERSION,
        message: `Invalid migration version "${migration.version}" in scope "${scope}"; expected pattern ${MIGRATION_VERSION_PATTERN}`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        details: { scope, version: migration.version },
      })
    }
    if (seenVersions.has(migration.version)) {
      throw new MigrationError({
        code: MigrationErrorCode.DUPLICATE_VERSION,
        message: `Duplicate migration version "${migration.version}" in scope "${scope}"`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        details: { scope, version: migration.version },
      })
    }
    seenVersions.add(migration.version)
  }

  return [...migrations].sort((left, right) =>
    left.version < right.version ? -1 : left.version > right.version ? 1 : 0,
  )
}

function verifyAppliedMigrationChecksums(
  scope: string,
  sortedMigrations: readonly NormalizedMigrationItem[],
  appliedByVersion: ReadonlyMap<string, AppliedMigrationRecord>,
): {
  readonly skipped: readonly string[]
  readonly pending: readonly NormalizedMigrationItem[]
} {
  const definedByVersion = new Map(sortedMigrations.map((item) => [item.version, item]))

  for (const [appliedVersion, appliedRow] of appliedByVersion) {
    const currentDef = definedByVersion.get(appliedVersion)
    if (!currentDef || currentDef.checksum !== appliedRow.checksum) {
      throw new MigrationError({
        code: MigrationErrorCode.CHECKSUM_MISMATCH,
        message: `Migration tamper detected for scope "${scope}" version "${appliedVersion}"`,
        httpStatus: HTTP_STATUS_CONFLICT,
        details: {
          scope,
          version: appliedVersion,
          expectedChecksum: appliedRow.checksum,
          actualChecksum: currentDef?.checksum ?? null,
        },
      })
    }
  }

  const skipped: string[] = []
  const pending: NormalizedMigrationItem[] = []
  for (const item of sortedMigrations) {
    if (appliedByVersion.has(item.version)) {
      skipped.push(item.version)
    } else {
      pending.push(item)
    }
  }

  return { skipped, pending }
}

/**
 * Explicit forward-only database migration engine enforcing SHA-256 tamper detection,
 * SQLite pre-migration `VACUUM INTO` rolling snapshots, and strict plugin table isolation.
 */
export class MigrationRunner {
  readonly #db: Kysely<DatabaseSchema>
  readonly #dialect: DbDialect
  readonly #sqliteDb: BetterSqlite3Database | undefined
  readonly #backupDir: string | undefined
  readonly #maxBackupFiles: number
  readonly #coreMigrations: readonly MigrationDefinition[]
  readonly #onBackupNotice: ((guidance: PreMigrationBackupGuidance) => void) | undefined
  readonly #busyTimeoutMs: number | undefined
  readonly #staleLockTimeoutMs: number
  readonly #pluginMigrations = new Map<string, readonly PluginMigrationDefinition[]>()

  constructor(options: MigrationRunnerOptions) {
    const maxBackupFiles = options.maxBackupFiles ?? DEFAULT_MAX_BACKUP_FILES
    if (!Number.isInteger(maxBackupFiles) || maxBackupFiles < 1) {
      throw new RangeError(
        `MigrationRunner maxBackupFiles must be an integer >= 1, got ${maxBackupFiles}`,
      )
    }
    if (
      options.busyTimeoutMs !== undefined &&
      (!Number.isInteger(options.busyTimeoutMs) || options.busyTimeoutMs < 0)
    ) {
      throw new RangeError(
        `MigrationRunner busyTimeoutMs must be a non-negative integer, got ${options.busyTimeoutMs}`,
      )
    }
    const staleLockTimeoutMs = options.staleLockTimeoutMs ?? DEFAULT_SQLITE_STALE_LOCK_MS
    if (!Number.isInteger(staleLockTimeoutMs) || staleLockTimeoutMs < 1) {
      throw new RangeError(
        `MigrationRunner staleLockTimeoutMs must be an integer >= 1, got ${staleLockTimeoutMs}`,
      )
    }

    this.#db = options.db
    this.#dialect = options.dialect
    this.#sqliteDb = options.sqliteDb
    this.#backupDir = options.backupDir
    this.#maxBackupFiles = maxBackupFiles
    this.#coreMigrations = options.coreMigrations ?? CORE_MIGRATIONS
    this.#onBackupNotice = options.onBackupNotice
    this.#busyTimeoutMs = options.busyTimeoutMs
    this.#staleLockTimeoutMs = staleLockTimeoutMs
  }

  /**
   * Register forward-only schema migrations for a third-party plugin under `plugin:<shortName>`.
   *
   * Validates the plugin short name against the regex whitelist and reserved prefix list eagerly.
   *
   * @param pluginShortName - Lowercase short prefix (`<pluginShortName>__<table>`).
   * @param migrations - Ordered or unordered list of plugin migration definitions.
   */
  registerPluginMigrations(
    pluginShortName: string,
    migrations: readonly PluginMigrationDefinition[],
  ): void {
    assertValidPluginShortName(pluginShortName)
    const scope = `${PLUGIN_SCOPE_PREFIX}${pluginShortName}`
    validateAndSortMigrations(scope, this.#normalizePluginMigrations(pluginShortName, migrations))
    this.#pluginMigrations.set(pluginShortName, [...migrations])
  }

  /**
   * Run all pending core migrations (`scope = 'core'`) after verifying applied SHA-256 checksums.
   *
   * @returns Summary report listing applied versions, skipped versions, and any backup path.
   */
  async runCoreMigrations(): Promise<MigrationRunReport> {
    const items = this.#coreMigrations.map<NormalizedMigrationItem>((migration) => ({
      version: migration.version,
      name: migration.name,
      checksum: computeMigrationChecksum(migration.checksumSource),
      run: (trx, dialect) => migration.up(trx as Kysely<unknown>, dialect),
    }))
    return this.#executeScope(CORE_MIGRATION_SCOPE, items)
  }

  /**
   * Run all pending migrations for a single registered plugin scope (`plugin:<pluginShortName>`).
   *
   * @param pluginShortName - Registered plugin short name.
   * @returns Summary report for that plugin scope.
   */
  async runPluginMigrations(pluginShortName: string): Promise<MigrationRunReport> {
    assertValidPluginShortName(pluginShortName)
    const registered = this.#pluginMigrations.get(pluginShortName) ?? []
    const scope = `${PLUGIN_SCOPE_PREFIX}${pluginShortName}`
    return this.#executeScope(scope, this.#normalizePluginMigrations(pluginShortName, registered))
  }

  /**
   * Run all pending core migrations followed by all registered plugin scopes in deterministic order.
   *
   * @returns Ordered list of per-scope migration execution reports.
   */
  async migrateToLatest(): Promise<readonly MigrationRunReport[]> {
    const reports: MigrationRunReport[] = [await this.runCoreMigrations()]
    const sortedPluginNames = [...this.#pluginMigrations.keys()].sort()
    for (const pluginShortName of sortedPluginNames) {
      reports.push(await this.runPluginMigrations(pluginShortName))
    }
    return reports
  }

  /**
   * List recorded migrations from `schema_migrations`, optionally filtered by `scope`.
   *
   * @param scope - Optional scope filter (e.g. `'core'` or `'plugin:rss'`).
   * @returns Applied migration records ordered by `scope` and `version`.
   */
  async listAppliedMigrations(scope?: string): Promise<readonly AppliedMigrationRecord[]> {
    return this.#listAppliedMigrationsOnDb(this.#db, scope)
  }

  async #listAppliedMigrationsOnDb(
    db: Kysely<DatabaseSchema>,
    scope?: string,
  ): Promise<readonly AppliedMigrationRecord[]> {
    await this.#ensureMigrationsTable(db)
    let query = db
      .selectFrom('schema_migrations')
      .select(['scope', 'version', 'name', 'checksum', 'applied_at', 'execution_ms'])
      .orderBy('scope', 'asc')
      .orderBy('version', 'asc')
    if (scope !== undefined) {
      query = query.where('scope', '=', scope)
    }
    const rows = await query.execute()
    return rows.map((row) => ({
      scope: row.scope,
      version: row.version,
      name: row.name,
      checksum: row.checksum,
      appliedAt: row.applied_at,
      executionMs: row.execution_ms,
    }))
  }

  #normalizePluginMigrations(
    pluginShortName: string,
    migrations: readonly PluginMigrationDefinition[],
  ): readonly NormalizedMigrationItem[] {
    return migrations.map((migration) => ({
      version: migration.version,
      name: migration.name,
      checksum: computeMigrationChecksum(migration.checksumSource),
      run: async (trx, dialect) => {
        await trx.getExecutor().provideConnection(async (innerConnection) => {
          const guardedDb = createGuardedPluginKysely(innerConnection, dialect, pluginShortName)
          const pluginContext = createPluginMigrationContext(guardedDb, dialect, pluginShortName)
          await migration.up(pluginContext)
        })
      },
    }))
  }

  async #ensureMigrationsTable(db: Kysely<DatabaseSchema> = this.#db): Promise<void> {
    for (const statement of buildSchemaMigrationsBootstrapStatements(this.#dialect)) {
      await sql.raw(statement).execute(db)
    }
  }

  #resolveBackupTarget(): {
    readonly sqliteDb: BetterSqlite3Database
    readonly backupDir: string
  } | null {
    if (this.#dialect !== DbDialect.SQLITE || !this.#sqliteDb || this.#sqliteDb.memory) {
      return null
    }
    const backupDir =
      this.#backupDir ?? path.join(path.dirname(this.#sqliteDb.name), ...BACKUP_DIR_SEGMENTS)
    return { sqliteDb: this.#sqliteDb, backupDir }
  }

  #resolveSqliteLockPath(): string | null {
    if (this.#dialect !== DbDialect.SQLITE || !this.#sqliteDb || this.#sqliteDb.memory) {
      return null
    }
    const dbName = this.#sqliteDb.name
    if (!dbName || dbName === SQLITE_MEMORY_PATH) {
      return null
    }
    return `${dbName}${SQLITE_MIGRATION_LOCK_SUFFIX}`
  }

  #resolveSqliteLockTimeoutMs(): number {
    if (this.#busyTimeoutMs !== undefined) {
      return this.#busyTimeoutMs
    }
    if (this.#sqliteDb?.open) {
      const configured = Number(this.#sqliteDb.pragma('busy_timeout', { simple: true }))
      if (Number.isFinite(configured) && configured >= 0) {
        return configured
      }
    }
    return SQLITE_BUSY_TIMEOUT_MS
  }

  async #withScopeLock<TResult>(
    scope: string,
    work: (lockedDb: Kysely<DatabaseSchema>) => Promise<TResult>,
  ): Promise<TResult> {
    if (this.#dialect === DbDialect.POSTGRES) {
      return withPostgresScopeLock(this.#db, scope, work)
    }
    const lockPath = this.#resolveSqliteLockPath()
    if (!lockPath) {
      return work(this.#db)
    }
    return withSqliteScopeLock(
      lockPath,
      scope,
      this.#resolveSqliteLockTimeoutMs(),
      this.#staleLockTimeoutMs,
      () => work(this.#db),
    )
  }

  async #applySingleMigration(
    db: Kysely<DatabaseSchema>,
    scope: string,
    item: NormalizedMigrationItem,
  ): Promise<void> {
    const startedAt = performance.now()
    try {
      await runDialectWriteTransaction(db, this.#dialect, async (trx) => {
        await item.run(trx, this.#dialect)
        const executionMs = Math.max(0, Math.round(performance.now() - startedAt))
        await trx
          .insertInto('schema_migrations')
          .values({
            scope,
            version: item.version,
            name: item.name,
            checksum: item.checksum,
            applied_at: Date.now(),
            execution_ms: executionMs,
          })
          .execute()
      })
    } catch (error) {
      if (MigrationError.is(error)) {
        throw error
      }
      throw new MigrationError({
        code: MigrationErrorCode.EXECUTION_FAILED,
        message: `Migration "${item.version}" failed in scope "${scope}"`,
        details: { scope, version: item.version },
        cause: error,
      })
    }
  }

  async #executeScope(
    scope: string,
    migrations: readonly NormalizedMigrationItem[],
  ): Promise<MigrationRunReport> {
    const sorted = validateAndSortMigrations(scope, migrations)
    return this.#withScopeLock(scope, (lockedDb) =>
      this.#executeScopeLocked(lockedDb, scope, sorted),
    )
  }

  async #executeScopeLocked(
    db: Kysely<DatabaseSchema>,
    scope: string,
    sorted: readonly NormalizedMigrationItem[],
  ): Promise<MigrationRunReport> {
    const appliedRows = await this.#listAppliedMigrationsOnDb(db, scope)
    const appliedByVersion = new Map(appliedRows.map((row) => [row.version, row]))
    const { skipped, pending } = verifyAppliedMigrationChecksums(scope, sorted, appliedByVersion)

    const lastPending = pending[pending.length - 1]
    if (!lastPending) {
      return { scope, backupPath: null, applied: [], skipped }
    }

    const { backupPath, backupNotice } = this.#preparePreMigrationBackup(lastPending.version)

    const applied: string[] = []
    for (const item of pending) {
      await this.#applySingleMigration(db, scope, item)
      applied.push(item.version)
    }

    if (backupNotice !== undefined) {
      return { scope, backupPath, backupNotice, applied, skipped }
    }
    return { scope, backupPath, applied, skipped }
  }

  #preparePreMigrationBackup(targetVersion: string): {
    readonly backupPath: string | null
    readonly backupNotice?: string
  } {
    if (this.#dialect === DbDialect.POSTGRES) {
      const guidance = describePreMigrationBackupStrategy(DbDialect.POSTGRES, targetVersion)
      this.#onBackupNotice?.(guidance)
      return { backupPath: null, backupNotice: guidance.notice }
    }
    const backupTarget = this.#resolveBackupTarget()
    if (!backupTarget) {
      return { backupPath: null }
    }
    const backupPath = createSqlitePreMigrationBackup(
      backupTarget.sqliteDb,
      backupTarget.backupDir,
      targetVersion,
      this.#maxBackupFiles,
    )
    return { backupPath }
  }
}
