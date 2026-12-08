import {
  type ConfigReconciledEvent,
  type ConfigService,
  type Context,
  createSecretRedactor,
  ElysiaError,
  ErrorDomain,
  fromJsonPointer,
  KernelErrorCode,
  type RedactedPatchItem,
  redactConfigValue,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import { type Kysely, sql } from 'kysely'
import {
  createSqliteConnection,
  readSqlitePragmas,
  runImmediateTransaction,
  runWalCheckpoint,
  type SqliteConnectionHandle,
  WalCheckpointMode,
} from './dialects/sqlite.ts'
import {
  type CacheInvalidationBus,
  CacheInvalidationEntity,
  createInProcessInvalidationBus,
} from './invalidation.ts'
import { MigrationRunner } from './migrations/runner.ts'
import {
  DbDialect,
  type MigrationDefinition,
  type MigrationRunReport,
  type PluginMigrationDefinition,
} from './migrations/types.ts'
import type { DatabaseSchema } from './schema.ts'

const DB_SERVICE_KEY = 'db' as const
const DB_LOGGER_SCOPE = 'database'
const DB_EFFECT_LABEL = 'database:connection'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const CONFIG_RECONCILED_STATUS_APPLIED = 'applied' as const
const CONFIG_INVALIDATION_WILDCARD_KEY = '*'
const HEALTH_PROBE_SQL = 'SELECT 1 AS probe'
const DB_DIALECT_UNSUPPORTED_CODE = 'DB_DIALECT_UNSUPPORTED'
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const DB_UNAVAILABLE_MESSAGE = 'DatabaseService is not active or has already been closed'
const DB_CLOSED_HEALTH_MESSAGE = 'Database connection is closed or not initialized'

/**
 * Optional settings customizing {@link DatabaseService} initialization and maintenance.
 */
export interface DatabaseServiceOptions {
  /** Base directory used to resolve relative SQLite URLs and default backup paths. */
  readonly baseDir?: string
  /** Optional explicit directory for SQLite pre-migration `.db.bak` snapshots. */
  readonly backupDir?: string
  /** Maximum rolling SQLite `.db.bak` snapshots retained on disk (defaults to `10`). */
  readonly maxBackupFiles?: number
  /** Optional override for built-in core migrations (defaults to `CORE_MIGRATIONS`). */
  readonly coreMigrations?: readonly MigrationDefinition[]
  /** Optional custom cache invalidation bus (defaults to {@link InProcessInvalidationBus}). */
  readonly invalidationBus?: CacheInvalidationBus
}

/**
 * Structured diagnostic probe returned by {@link DatabaseService.healthCheck}.
 */
export interface DatabaseHealthStatus {
  /** Whether the underlying database connection responded to a live probe query. */
  readonly isHealthy: boolean
  /** Active configured storage dialect (`sqlite` or `postgres`). */
  readonly dialect: DbDialect
  /** Round-trip latency of the probe query in milliseconds (`0` when disconnected). */
  readonly latencyMs: number
  /** Active SQLite journal mode (e.g. `'wal'` or `'memory'`), or `null` when unavailable. */
  readonly journalMode: string | null
  /** Diagnostic failure summary when `isHealthy` is `false`, otherwise `null`. */
  readonly error: string | null
}

interface ActiveDatabaseState {
  readonly connection: SqliteConnectionHandle
  readonly runner: MigrationRunner
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function collectActiveSecretValues(configService: ConfigService): readonly string[] {
  const secretValues: string[] = []
  for (const secretKey of configService.listSecretKeys()) {
    const secretValue = configService.getSecret(secretKey)
    if (secretValue !== undefined && secretValue.length > 0) {
      secretValues.push(secretValue)
    }
  }
  return secretValues
}

function sanitizeAuditPatch(
  patch: readonly RedactedPatchItem[],
  secretRedactor: SecretRedactor,
): readonly RedactedPatchItem[] {
  return patch.map((item) => {
    if (item.op === 'remove' || item.value === undefined) {
      return { op: item.op, path: item.path }
    }
    const pathRedacted = redactConfigValue(item.value, fromJsonPointer(item.path))
    return { op: item.op, path: item.path, value: secretRedactor.redactValue(pathRedacted) }
  })
}

/**
 * Core L1 database service (`ctx.db`) managing Kysely SQLite connections, explicit forward-only
 * schema migrations, `BEGIN IMMEDIATE` transactions, cache invalidation signaling, and redacted
 * `config_revisions` audit persistence.
 */
export class DatabaseService extends Service {
  /** Authoritative Cordis service key registered on `ctx.db`. */
  static readonly provide = DB_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is `ACTIVE` before database initialization. */
  static readonly inject = ['config'] as const

  private readonly options: DatabaseServiceOptions
  private readonly invalidationBus: CacheInvalidationBus
  private activeState: ActiveDatabaseState | null = null
  private activeDialect: DbDialect = DbDialect.SQLITE
  private auditWriteChain: Promise<void> = Promise.resolve()

  /**
   * Construct a new {@link DatabaseService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context with `config` injected.
   * @param options - Optional directory, backup retention, migration, and bus overrides.
   */
  constructor(ctx: Context, options?: DatabaseServiceOptions) {
    super(ctx, DatabaseService.provide)
    this.options = options ?? {}
    this.invalidationBus =
      options?.invalidationBus ??
      createInProcessInvalidationBus({
        onHandlerError: (error, message) => {
          this.ctx
            .logger(DB_LOGGER_SCOPE)
            .error(
              { err: error, entity: message.entity, key: message.key },
              'cache invalidation subscriber failed',
            )
        },
      })
  }

  /**
   * Active strongly typed Kysely instance targeting all 12 core Elysia-AI tables.
   *
   * @throws {ElysiaError} With `KERNEL_SERVICE_UNAVAILABLE` (503) if not initialized or closed.
   */
  get kysely(): Kysely<DatabaseSchema> {
    return this.requireActiveState().connection.kysely
  }

  /** Active configured SQL dialect (`sqlite` or `postgres`). */
  get dialect(): DbDialect {
    return this.activeDialect
  }

  /** Cache invalidation bus used by runtime services to fan out post-commit invalidation signals. */
  get invalidation(): CacheInvalidationBus {
    return this.invalidationBus
  }

  /**
   * Open the configured database connection, execute pending core migrations, wire the
   * `config/reconciled` audit listener, and bind graceful teardown to `ctx.effect`.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(async () => {
      const state = await this.openAndMigrate()
      this.activeState = state

      const unsubscribeReconciled = this.ctx.on(CONFIG_RECONCILED_EVENT, (event) => {
        this.enqueueConfigAudit(event)
      })

      return async () => {
        unsubscribeReconciled()
        await this.auditWriteChain
        this.invalidationBus.dispose()
        this.activeState = null
        await this.closeConnectionCleanly(state.connection)
      }
    }, DB_EFFECT_LABEL)
  }

  /**
   * Execute an atomic write transaction (`BEGIN IMMEDIATE` on SQLite) against the 12-table schema.
   *
   * @param callback - Async transaction body receiving a connection-pinned Kysely handle.
   * @returns Value resolved by `callback`.
   */
  async transaction<TResult>(
    callback: (trx: Kysely<DatabaseSchema>) => Promise<TResult>,
  ): Promise<TResult> {
    const { connection } = this.requireActiveState()
    return runImmediateTransaction(connection.kysely, callback)
  }

  /**
   * Run all pending core and registered plugin migrations forward to the latest versions.
   *
   * @returns Ordered migration execution reports for every active scope.
   */
  async migrateToLatest(): Promise<readonly MigrationRunReport[]> {
    return this.requireActiveState().runner.migrateToLatest()
  }

  /**
   * Register and execute isolated forward-only migrations for a third-party plugin under
   * `scope = 'plugin:<pluginShortName>'` with strict `<pluginShortName>__` guardrails.
   *
   * @param pluginShortName - Lowercase plugin table prefix (`[a-z][a-z0-9_]{1,31}`).
   * @param migrations - Plugin migration definitions targeting only `<pluginShortName>__` tables.
   * @returns Execution report for that plugin scope.
   */
  async registerPluginMigrations(
    pluginShortName: string,
    migrations: readonly PluginMigrationDefinition[],
  ): Promise<MigrationRunReport> {
    const { runner } = this.requireActiveState()
    runner.registerPluginMigrations(pluginShortName, migrations)
    return runner.runPluginMigrations(pluginShortName)
  }

  /**
   * Probe live database connectivity and report latency and SQLite journal diagnostics.
   *
   * Never throws on connection failure; callers inspect `isHealthy` and `error`.
   *
   * @returns Structured {@link DatabaseHealthStatus} snapshot.
   */
  async healthCheck(): Promise<DatabaseHealthStatus> {
    const state = this.getOpenState()
    if (!state) {
      return this.createUnhealthyStatus(0, DB_CLOSED_HEALTH_MESSAGE)
    }

    const startedAt = performance.now()
    try {
      await sql.raw(HEALTH_PROBE_SQL).execute(state.connection.kysely)
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))
      const journalMode = readSqlitePragmas(state.connection.raw).journalMode
      return {
        isHealthy: true,
        dialect: this.activeDialect,
        latencyMs,
        journalMode,
        error: null,
      }
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))
      return this.createUnhealthyStatus(latencyMs, formatErrorMessage(error))
    }
  }

  /**
   * Wait until all queued asynchronous `config_revisions` audit writes have settled.
   */
  async flushAuditWrites(): Promise<void> {
    await this.auditWriteChain
  }

  private getOpenState(): ActiveDatabaseState | null {
    return this.activeState?.connection.raw.open ? this.activeState : null
  }

  private requireActiveState(): ActiveDatabaseState {
    const state = this.getOpenState()
    if (!state) {
      throw new ElysiaError({
        code: KernelErrorCode.SERVICE_UNAVAILABLE,
        domain: ErrorDomain.KERNEL,
        message: DB_UNAVAILABLE_MESSAGE,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
      })
    }
    return state
  }

  private async openAndMigrate(): Promise<ActiveDatabaseState> {
    const databaseConfig = this.ctx.config.getSnapshot().data.database
    if (databaseConfig.dialect !== DbDialect.SQLITE) {
      throw new ElysiaError({
        code: DB_DIALECT_UNSUPPORTED_CODE,
        domain: ErrorDomain.KERNEL,
        message: `Database dialect "${databaseConfig.dialect}" is not enabled in M1; configure "sqlite"`,
        httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
        retryable: false,
        details: { dialect: databaseConfig.dialect },
      })
    }

    this.activeDialect = DbDialect.SQLITE
    const connection = createSqliteConnection({
      filename: databaseConfig.url,
      baseDir: this.options.baseDir,
    })

    const runner = new MigrationRunner({
      db: connection.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: connection.raw,
      backupDir: this.options.backupDir,
      maxBackupFiles: this.options.maxBackupFiles,
      coreMigrations: this.options.coreMigrations,
    })

    try {
      await runner.migrateToLatest()
    } catch (error) {
      await connection.close()
      throw error
    }

    return { connection, runner }
  }

  private async closeConnectionCleanly(connection: SqliteConnectionHandle): Promise<void> {
    const logger = this.ctx.logger(DB_LOGGER_SCOPE)
    if (!connection.isInMemory && connection.raw.open) {
      try {
        runWalCheckpoint(connection.raw, WalCheckpointMode.TRUNCATE)
      } catch (error) {
        logger.warn({ err: error }, 'failed to truncate SQLite WAL during shutdown')
      }
    }
    await connection.close()
    logger.info({ filename: connection.filename }, 'database connection closed')
  }

  private createUnhealthyStatus(latencyMs: number, errorMessage: string): DatabaseHealthStatus {
    return {
      isHealthy: false,
      dialect: this.activeDialect,
      latencyMs,
      journalMode: null,
      error: errorMessage,
    }
  }

  private enqueueConfigAudit(event: ConfigReconciledEvent): void {
    if (event.status !== CONFIG_RECONCILED_STATUS_APPLIED) {
      return
    }
    this.auditWriteChain = this.auditWriteChain.then(() => this.recordConfigRevision(event))
  }

  private async persistConfigRevisionRow(
    state: ActiveDatabaseState,
    event: ConfigReconciledEvent,
  ): Promise<void> {
    try {
      const secretRedactor = createSecretRedactor(collectActiveSecretValues(this.ctx.config))
      const sanitizedPatch = sanitizeAuditPatch(event.redactedPatch, secretRedactor)
      const sanitizedSummary = secretRedactor.redactString(event.summary)

      await runImmediateTransaction(state.connection.kysely, async (trx) => {
        const latestRow = await trx
          .selectFrom('config_revisions')
          .select(sql<number | null>`MAX(rev)`.as('maxRev'))
          .executeTakeFirst()
        const nextRev = Math.max(event.rev, (latestRow?.maxRev ?? 0) + 1)

        await trx
          .insertInto('config_revisions')
          .values({
            rev: nextRev,
            actor: event.actor,
            summary: sanitizedSummary,
            patch_json: JSON.stringify(sanitizedPatch),
            snapshot_hash: event.snapshotHash,
            created_at: event.timestamp,
          })
          .execute()
      })
    } catch (error) {
      // Audit failures must never crash config reconciliation or block cache invalidation.
      this.ctx
        .logger(DB_LOGGER_SCOPE)
        .error(
          { err: error, rev: event.rev, actor: event.actor },
          'failed to persist config_revisions audit entry',
        )
    }
  }

  private async recordConfigRevision(event: ConfigReconciledEvent): Promise<void> {
    const state = this.getOpenState()
    if (state) {
      await this.persistConfigRevisionRow(state, event)
    }

    await this.invalidationBus.publish({
      entity: CacheInvalidationEntity.CONFIG,
      key: CONFIG_INVALIDATION_WILDCARD_KEY,
      originId: this.invalidationBus.originId,
      timestamp: event.timestamp,
    })
  }
}
