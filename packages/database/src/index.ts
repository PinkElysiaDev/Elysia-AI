/**
 * Public entrypoint for `@elysia-ai/database`: 12-table Kysely schema, SQLite WAL dialect,
 * explicit forward-only migration engine, cache invalidation bus, and `DatabaseService` (`ctx.db`).
 */

import type { DatabaseService } from './service.ts'

export {
  applySqliteGoldenPragmas,
  assertSafeBitMask,
  createBitwiseClearExpression,
  createBitwiseSetExpression,
  createBitwiseToggleExpression,
  createSqliteConnection,
  hasBitFlag,
  ImmediateSqliteDialect,
  ImmediateSqliteDriver,
  readSqlitePragmas,
  resolveSqliteFilename,
  runImmediateTransaction,
  runWalCheckpoint,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KIB,
  SQLITE_FOREIGN_KEYS_MODE,
  SQLITE_GOLDEN_PRAGMAS,
  SQLITE_JOURNAL_MODE,
  SQLITE_MEMORY_PATH,
  SQLITE_SYNCHRONOUS_MODE,
  SQLITE_TEMP_STORE_MODE,
  SQLITE_WAL_AUTOCHECKPOINT_PAGES,
  type SqliteConnectionHandle,
  type SqliteConnectionOptions,
  type SqlitePragmaOptions,
  type SqlitePragmaSnapshot,
  WalCheckpointMode,
  type WalCheckpointResult,
} from './dialects/sqlite.ts'
export {
  type CacheInvalidationBus,
  CacheInvalidationEntity,
  type CacheInvalidationHandler,
  type CacheInvalidationMessage,
  createInProcessInvalidationBus,
  InProcessInvalidationBus,
  type InProcessInvalidationBusOptions,
} from './invalidation.ts'
export {
  buildCoreDdlStatements,
  buildSchemaMigrationsBootstrapStatements,
  CORE_INIT_MIGRATION,
  CORE_MIGRATIONS,
} from './migrations/0001_init_core.ts'
export {
  assertPluginIndexName,
  assertPluginSqlAllowed,
  assertPluginTableName,
  assertValidPluginShortName,
  CORE_MIGRATION_SCOPE,
  computeMigrationChecksum,
  DEFAULT_MAX_BACKUP_FILES,
  MigrationRunner,
  type MigrationRunnerOptions,
  PLUGIN_SHORT_NAME_PATTERN,
  RESERVED_PLUGIN_PREFIXES,
} from './migrations/runner.ts'
export {
  type AppliedMigrationRecord,
  DbDialect,
  type MigrationDefinition,
  MigrationError,
  MigrationErrorCode,
  type MigrationErrorOptions,
  type MigrationRunReport,
  type PluginMigrationContext,
  type PluginMigrationDefinition,
} from './migrations/types.ts'
export {
  type AgentApprovalsTable,
  type AgentEventsTable,
  type AgentMemoriesTable,
  AgentSessionStatus,
  type AgentSessionsTable,
  ApprovalRiskLevel,
  ApprovalStatus,
  ChannelFlag,
  ChannelRoutingMode,
  type ChannelRulesTable,
  type ChannelsTable,
  ChannelType,
  CORE_TABLE_NAME_SET,
  CORE_TABLE_NAMES,
  type ConfigRevisionsTable,
  type CoreTableName,
  type DatabaseSchema,
  EventSurface,
  type IdentitiesTable,
  type IntBool,
  MemoryNamespaceType,
  type PermissionPoliciesTable,
  PolicyEffect,
  PolicySubjectType,
  ScheduledJobStatus,
  type ScheduledJobsTable,
  ScheduleType,
  type SchemaMigrationsTable,
  ScopeType,
  type TimestampMs,
  UserFlag,
  type UsersTable,
} from './schema.ts'
export {
  type DatabaseHealthStatus,
  DatabaseService,
  type DatabaseServiceOptions,
} from './service.ts'

/** Canonical workspace package identifier for `@elysia-ai/database`. */
export const DATABASE_PACKAGE_NAME = '@elysia-ai/database' as const

declare module '@elysia-ai/kernel' {
  interface Context {
    db: DatabaseService
  }
}
