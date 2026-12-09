import type { Kysely } from 'kysely'

const MIGRATION_ERROR_DOMAIN = 'database' as const
const DEFAULT_MIGRATION_HTTP_STATUS = 500

/**
 * Supported SQL storage dialects targeted by the Elysia-AI migration engine.
 */
export const DbDialect = {
  SQLITE: 'sqlite',
  POSTGRES: 'postgres',
} as const

/** Union of supported SQL storage dialect identifiers. */
export type DbDialect = (typeof DbDialect)[keyof typeof DbDialect]

/**
 * Machine-readable error codes emitted by the explicit forward-only migration engine.
 */
export const MigrationErrorCode = {
  CHECKSUM_MISMATCH: 'DB_MIGRATION_CHECKSUM_MISMATCH',
  DUPLICATE_VERSION: 'DB_MIGRATION_DUPLICATE_VERSION',
  INVALID_VERSION: 'DB_MIGRATION_INVALID_VERSION',
  INVALID_PLUGIN_NAME: 'DB_MIGRATION_INVALID_PLUGIN_NAME',
  RESERVED_PLUGIN_NAME: 'DB_MIGRATION_RESERVED_PLUGIN_NAME',
  FORBIDDEN_TABLE_ACCESS: 'DB_MIGRATION_FORBIDDEN_TABLE_ACCESS',
  FORBIDDEN_CROSS_DOMAIN_FK: 'DB_MIGRATION_FORBIDDEN_CROSS_DOMAIN_FK',
  BACKUP_FAILED: 'DB_MIGRATION_BACKUP_FAILED',
  EXECUTION_FAILED: 'DB_MIGRATION_EXECUTION_FAILED',
} as const

/** Union of all migration engine error codes. */
export type MigrationErrorCode = (typeof MigrationErrorCode)[keyof typeof MigrationErrorCode]

/**
 * Construction parameters for {@link MigrationError}.
 */
export interface MigrationErrorOptions {
  readonly code: MigrationErrorCode
  readonly message: string
  readonly httpStatus?: number
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

/**
 * Structured database migration error carrying Elysia-compatible error metadata (`code`, `domain`,
 * `httpStatus`, `retryable`, `details`) without coupling Wave 1A to in-flight kernel error exports.
 */
export class MigrationError extends Error {
  readonly code: MigrationErrorCode
  readonly domain: typeof MIGRATION_ERROR_DOMAIN = MIGRATION_ERROR_DOMAIN
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(options: MigrationErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'MigrationError'
    this.code = options.code
    this.httpStatus = options.httpStatus ?? DEFAULT_MIGRATION_HTTP_STATUS
    this.retryable = options.retryable ?? false
    this.details = options.details
  }

  /**
   * Type guard verifying whether an unknown thrown value is a {@link MigrationError}.
   *
   * @param value - Unknown caught value.
   * @returns `true` if `value` is a `MigrationError` instance.
   */
  static is(value: unknown): value is MigrationError {
    return value instanceof MigrationError
  }
}

/**
 * Forward-only core schema migration unit executed under `scope = 'core'`.
 */
export interface MigrationDefinition {
  /** Lexicographically ordered version identifier, e.g. `'0001_init_core'`. */
  readonly version: string
  /** Human-readable migration description stored in `schema_migrations.name`. */
  readonly name: string
  /** Canonical deterministic source text hashed with SHA-256 for tamper detection. */
  readonly checksumSource: string
  /** Apply forward-only schema evolution inside the runner-managed transaction. */
  up(db: Kysely<unknown>, dialect: DbDialect): Promise<void>
}

/**
 * Sandboxed execution context passed to third-party plugin migrations.
 *
 * Every SQL statement executed via either `db` or `executeSql` is checked at runtime so plugins
 * can only touch tables prefixed with `<pluginShortName>__` and can never touch the 12 core tables
 * or create cross-domain physical foreign keys.
 */
export interface PluginMigrationContext {
  readonly pluginShortName: string
  readonly scope: string
  readonly tablePrefix: string
  readonly indexPrefix: string
  readonly dialect: DbDialect
  readonly db: Kysely<unknown>
  /** Build and validate a scoped table name (`<pluginShortName>__<baseName>`). */
  qualifyTableName(baseName: string): string
  /** Build and validate a scoped index name (`idx_<pluginShortName>__<baseName>`). */
  qualifyIndexName(baseName: string): string
  /** Assert that an explicit table name belongs strictly to this plugin's double-underscore scope. */
  assertTableName(tableName: string): string
  /** Assert that an explicit index name belongs strictly to this plugin's scope. */
  assertIndexName(indexName: string): string
  /** Validate and execute a raw SQL statement inside the plugin's guarded transaction connection. */
  executeSql(statement: string, parameters?: readonly unknown[]): Promise<void>
}

/**
 * Forward-only plugin schema migration unit executed under `scope = 'plugin:<pluginShortName>'`.
 */
export interface PluginMigrationDefinition {
  /** Lexicographically ordered version identifier, e.g. `'0001_init_rss'`. */
  readonly version: string
  /** Human-readable migration description stored in `schema_migrations.name`. */
  readonly name: string
  /** Canonical deterministic source text hashed with SHA-256 for tamper detection. */
  readonly checksumSource: string
  /** Apply forward-only plugin table changes through the guarded {@link PluginMigrationContext}. */
  up(context: PluginMigrationContext): Promise<void>
}

/**
 * Audit row representing a single applied migration stored in `schema_migrations`.
 */
export interface AppliedMigrationRecord {
  readonly scope: string
  readonly version: string
  readonly name: string
  readonly checksum: string
  readonly appliedAt: number
  readonly executionMs: number
}

/**
 * Summary returned after executing pending migrations for a single scope.
 */
export interface MigrationRunReport {
  readonly scope: string
  readonly backupPath: string | null
  /** Logical backup advisory emitted on PostgreSQL when SQLite `VACUUM INTO` is skipped. */
  readonly backupNotice?: string
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
}
