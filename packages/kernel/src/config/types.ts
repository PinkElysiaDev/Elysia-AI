/** Domain identifier shared by all configuration-layer errors. */
export const CONFIG_ERROR_DOMAIN = 'config' as const

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

/** Canonical error codes emitted by the configuration engine and `when` evaluator. */
export const ConfigErrorCode = {
  SYNTAX_ERROR: 'CONFIG_SYNTAX_ERROR',
  VALIDATION_FAILED: 'CONFIG_VALIDATION_FAILED',
  SECRET_NOT_FOUND: 'CONFIG_SECRET_NOT_FOUND',
  SECRET_PLAINTEXT: 'CONFIG_SECRET_PLAINTEXT',
  CONFLICT: 'CONFIG_CONFLICT',
  WRITE_LOCKED: 'CONFIG_WRITE_LOCKED',
} as const

/** Union of all canonical configuration error codes. */
export type ConfigErrorCode = (typeof ConfigErrorCode)[keyof typeof ConfigErrorCode]

/** Three-tier hot-reload classification ordered by blast radius (`L2 > L1 > L0`). */
export const HotReloadLevel = {
  L0_HOT_READ: 'L0',
  L1_SUBTREE_RELOAD: 'L1',
  L2_PROCESS_RESTART: 'L2',
} as const

/** Union of all hot-reload classification tiers. */
export type HotReloadLevel = (typeof HotReloadLevel)[keyof typeof HotReloadLevel]

/** Self-authored message handling policy configured at runtime level. */
export type SelfMessagePolicy = 'ignore' | 'observe-only' | 'passthrough'

/** Semantic permission tier aliases used to map sparse ranks. */
export type PermissionTierAlias = 'guest' | 'member' | 'moderator' | 'admin' | 'owner'

/** Global multi-bot channel routing strategies. */
export type DefaultChannelRoutingMode = 'shared' | 'mention-only' | 'primary-bot' | 'exclusive-auto'

/** Fallback behavior when `exclusive-auto` has no active primary bot. */
export type DefaultChannelRoutingFallback = 'claim' | 'silent'

/** Supported structured log levels in `runtime.log.level`. */
export type ConfigLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** Supported database engines in `database.dialect`. */
export type DatabaseDialect = 'sqlite' | 'postgres'

/** Supported WebUI control-plane authentication modes. */
export type WebuiAuthMode = 'token' | 'cookie' | 'both'

/** Single segment of a JSON Path (object property name or 0-based array index). */
export type JsonPathSegment = string | number

/** Ordered sequence of JSON Path segments targeting a node in a configuration tree. */
export type JsonPath = readonly JsonPathSegment[]

/** Metadata attached to Zod config fields via `.meta(...)`. */
export interface ConfigFieldMeta {
  /** Marks a field as carrying sensitive credentials that must never leak in plaintext. */
  readonly secret?: boolean
  /** Declares the hot-reload tier triggered when this field changes. */
  readonly reloadTier?: HotReloadLevel
  /** Optional human-readable description for diagnostics and schema introspection. */
  readonly description?: string
}

/** Single entry in the sparse `runtime.permissionLevels` table. */
export interface PermissionLevelConfig {
  readonly id: string
  readonly label: string
  readonly rank: number
  readonly tierAlias?: PermissionTierAlias
}

/** Global default multi-bot channel routing configuration. */
export interface DefaultChannelRoutingConfig {
  readonly mode: DefaultChannelRoutingMode
  readonly fallback: DefaultChannelRoutingFallback
  readonly allowMentionOverride: boolean
  readonly failoverGraceMs: number
}

/** Persistent log file sink configuration under `runtime.log.file`. */
export interface LogFileConfig {
  readonly enabled: boolean
  readonly dir?: string
}

/** Logging configuration under `runtime.log`. */
export interface RuntimeLogConfig {
  readonly level: ConfigLogLevel
  readonly ringBufferSize: number
  readonly file: LogFileConfig
}

/** Graceful shutdown timeout configuration under `runtime.shutdown`. */
export interface RuntimeShutdownConfig {
  readonly drainTimeoutMs: number
  readonly hardTimeoutMs: number
}

/** Global runtime settings (`elysia.config.json#runtime`). */
export interface RuntimeConfig {
  readonly prefixes: readonly string[]
  readonly nicknames: readonly string[]
  readonly defaultLocale: string
  readonly selfMessagePolicy: SelfMessagePolicy
  readonly strictSecrets: boolean
  readonly permissionLevels: readonly PermissionLevelConfig[]
  readonly defaultChannelRouting: DefaultChannelRoutingConfig
  readonly log: RuntimeLogConfig
  readonly shutdown: RuntimeShutdownConfig
}

/** Connection pool sizing parameters under `database.pool`. */
export interface DatabasePoolConfig {
  readonly max: number
  readonly min?: number
  readonly idleTimeoutMs?: number
}

/** Database connection configuration (`elysia.config.json#database`). */
export interface DatabaseConfig {
  readonly dialect: DatabaseDialect
  readonly url: string
  readonly pool: DatabasePoolConfig
}

/** Control-plane authentication settings under `webui.auth`. */
export interface WebuiAuthConfig {
  readonly mode: WebuiAuthMode
  readonly adminToken?: string
}

/** Optional TLS certificate paths under `webui.tls`. */
export interface WebuiTlsConfig {
  readonly certPath: string
  readonly keyPath: string
  readonly caPath?: string
}

/** Control-plane WebUI server configuration (`elysia.config.json#webui`). */
export interface WebuiConfig {
  readonly enabled: boolean
  readonly host: string
  readonly port: number
  readonly auth: WebuiAuthConfig
  readonly tls?: WebuiTlsConfig
}

/** Global defaults for the Agent runtime (`elysia.config.json#agent`). */
export interface AgentGlobalConfig {
  readonly defaultModel: string
  readonly maxStepsPerTurn: number
  readonly maxConcurrentTurns: number
  readonly defaultTemperature: number
  readonly approvalTimeoutMs: number
}

/** Declarative plugin / adapter / provider entry (`elysia.config.json#entries[i]`). */
export interface ConfigEntry {
  /** Stable unique entry identifier used for reconciliation, diffing, and WebUI editing. */
  readonly id: string
  /** Pure ESM package specifier or workspace-relative entry path. */
  readonly plugin: string
  /** Explicit activation flag replacing legacy `~plugin` key syntax. */
  readonly enabled: boolean
  /** Marks an entry as required during P4 startup audit (defaults to `false`). */
  readonly required?: boolean
  /** Optional logical group name for batch toggling and UI grouping. */
  readonly group?: string
  /** Optional whitelisted environment condition expression evaluated by `when-evaluator`. */
  readonly when?: string
  /** Optional opaque Filter AST object or expression string forwarded to `ctx.filters`. */
  readonly filter?: unknown
  /** Plugin-specific configuration object validated by the plugin's synchronous Zod schema. */
  readonly config: Readonly<Record<string, unknown>>
}

/** Authoritative seven-key root schema for `elysia.config.json`. */
export interface ElysiaRootConfig {
  readonly $schema?: string
  readonly schemaVersion: 1
  readonly runtime: RuntimeConfig
  readonly database: DatabaseConfig
  readonly webui: WebuiConfig
  readonly agent: AgentGlobalConfig
  readonly entries: readonly ConfigEntry[]
}

/** Structured diagnostic pinpointing a syntax, schema, or secret error in JSONC. */
export interface ConfigValidationIssue {
  readonly code: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly jsonPointer: string
  readonly message: string
  readonly suggestion?: string
}

/** Outcome returned by `ConfigService.validate()`. */
export interface ConfigValidationResult {
  readonly ok: boolean
  readonly issues: readonly ConfigValidationIssue[]
}

/** Single comment-preserving JSONC edit operation. */
export interface JsoncPatchOp {
  /** JSON Path segments such as `['entries', 0, 'config', 'cooldownMs']`. */
  readonly path: JsonPath
  /** Replacement value; `undefined` deletes the target property or array element. */
  readonly value: unknown
}

/** Optimistic-locked configuration patch request submitted to `ctx.config.patch()`. */
export interface ConfigPatchRequest {
  /** Expected revision number; mismatches raise {@link StaleWriteError}. */
  readonly expectedRev: number
  /** Audit actor identifier such as `'webui:admin'`, `'cli:local'`, or `'agent:ops'`. */
  readonly actor: string
  /** Human-readable change summary recorded in logs and `config_revisions`. */
  readonly summary: string
  /** Ordered list of comment-preserving JSONC edits. */
  readonly edits: readonly JsoncPatchOp[]
  /** When true, runs validation and tier prediction without touching disk or state. */
  readonly dryRun?: boolean
  /** When true (default), allows disjoint-path three-way merging with external disk edits. */
  readonly allowThreeWayMerge?: boolean
}

/** Single redacted RFC 6902 patch operation safe for logs, WebUI, and `config_revisions`. */
export interface RedactedPatchItem {
  readonly op: 'add' | 'remove' | 'replace'
  readonly path: string
  readonly value?: unknown
}

/** Result returned after a successful `ctx.config.patch()` reconciliation. */
export interface ConfigPatchResult {
  readonly rev: number
  readonly snapshotHash: string
  readonly level: HotReloadLevel
  readonly restartRequired: boolean
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly redactedPatch: readonly RedactedPatchItem[]
  readonly reconciledAt: number
}

/** Authoritative `config/reconciled` event payload emitted on apply or rejection. */
export interface ConfigReconciledEvent {
  readonly status: 'applied' | 'rejected'
  readonly rev: number
  readonly actor: string
  readonly summary: string
  readonly level: HotReloadLevel
  readonly restartRequired: boolean
  readonly snapshotHash: string
  readonly redactedPatch: readonly RedactedPatchItem[]
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly issues?: readonly ConfigValidationIssue[]
  readonly timestamp: number
}

/** Immutable in-memory configuration snapshot exposed for L0 hot reads. */
export interface ConfigSnapshot {
  readonly rev: number
  readonly snapshotHash: string
  readonly loadedAt: number
  readonly data: Readonly<ElysiaRootConfig>
}

/** Redacted descriptor replacing sensitive values in WebUI / RPC views. */
export interface MaskedSecretDescriptor {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: '***'
}

/** Fully masked configuration view safe to expose over WebUI HTTP/WS APIs. */
export interface MaskedConfigSnapshot {
  readonly rev: number
  readonly snapshotHash: string
  readonly rawJsonc: string
  readonly data: Readonly<Record<string, unknown>>
}

/** Cleanup callback returned by `ConfigService.watch()`, structurally matching `Disposable`. */
export type ConfigWatchUnsubscribe = () => void

/** Authoritative contract for the `ctx.config` kernel service. */
export interface ConfigService {
  /** Return the current frozen configuration snapshot for L0 hot reads. */
  getSnapshot(): ConfigSnapshot
  /** Return a fully masked snapshot suitable for WebUI and external RPC consumers. */
  getMaskedSnapshot(): MaskedConfigSnapshot
  /** Read a resolved secret value for controlled internal use only. */
  getSecret(key: string): string | undefined
  /** Atomically write or update a managed secret in `data/secrets.json`. */
  setSecret(key: string, value: string): Promise<void>
  /** Delete a managed secret from `data/secrets.json`. */
  deleteSecret(key: string): Promise<boolean>
  /** List all registered secret key names without exposing secret values. */
  listSecretKeys(): readonly string[]
  /** Validate raw JSONC text without mutating disk or in-memory snapshots. */
  validate(rawText: string): ConfigValidationResult
  /** Apply optimistic-locked, comment-preserving edits and reconcile L0/L1/L2 tiers. */
  patch(request: ConfigPatchRequest): Promise<ConfigPatchResult>
  /** Reload and reconcile configuration from disk (manual or watcher triggered). */
  reloadFromDisk(actor?: string): Promise<ConfigReconciledEvent>
  /** Subscribe to L0 changes at an exact RFC 6901 JSON Pointer (wildcards forbidden). */
  watch(
    pointer: string,
    listener: (nextValue: unknown, previousValue: unknown) => void,
  ): ConfigWatchUnsubscribe
}

/** Construction parameters shared by all configuration-domain error classes. */
interface ConfigDomainErrorOptions {
  readonly name: string
  readonly code: ConfigErrorCode
  readonly message: string
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

/**
 * Base error for the configuration domain, extending standard `Error` with
 * canonical machine-readable metadata (`code`, `domain`, `httpStatus`, `retryable`).
 */
export class ConfigDomainError extends Error {
  readonly code: ConfigErrorCode
  readonly domain = CONFIG_ERROR_DOMAIN
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details: Readonly<Record<string, unknown>> | undefined

  /**
   * Construct a structured configuration-domain error.
   *
   * @param options - Machine-readable error attributes and optional cause.
   */
  constructor(options: ConfigDomainErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = options.name
    this.code = options.code
    this.httpStatus = options.httpStatus
    this.retryable = options.retryable
    this.details = options.details
  }
}

/** Construction parameters for {@link StaleWriteError}. */
export interface StaleWriteErrorParams {
  readonly expectedRev: number
  readonly currentRev: number
  readonly conflictPointers: readonly string[]
}

/**
 * Raised with HTTP 409 (`CONFIG_CONFLICT`) when optimistic revision checks fail
 * or an external disk edit intersects the caller's patch paths.
 */
export class StaleWriteError extends ConfigDomainError {
  readonly expectedRev: number
  readonly currentRev: number
  readonly conflictPointers: readonly string[]

  /**
   * Create a conflict error describing the expected vs. actual revisions and overlapping pointers.
   *
   * @param params - Revision metadata and conflicting RFC 6901 JSON Pointers.
   */
  constructor(params: StaleWriteErrorParams) {
    super({
      name: 'StaleWriteError',
      code: ConfigErrorCode.CONFLICT,
      message: `Config version mismatch: expected rev ${String(params.expectedRev)}, current rev ${String(params.currentRev)}`,
      httpStatus: HTTP_STATUS_CONFLICT,
      retryable: true,
      details: {
        expectedRev: params.expectedRev,
        currentRev: params.currentRev,
        conflictPointers: params.conflictPointers,
      },
    })
    this.expectedRev = params.expectedRev
    this.currentRev = params.currentRev
    this.conflictPointers = params.conflictPointers
  }
}

/** Construction parameters for {@link ConfigParseError}. */
export interface ConfigParseErrorParams {
  readonly code?: typeof ConfigErrorCode.SYNTAX_ERROR | typeof ConfigErrorCode.VALIDATION_FAILED
  readonly message: string
  readonly issues: readonly ConfigValidationIssue[]
}

/**
 * Raised with HTTP 400 when JSONC syntax parsing or Zod schema validation fails,
 * carrying structured `file:line:column` issues for CLI and WebUI highlighting.
 */
export class ConfigParseError extends ConfigDomainError {
  readonly issues: readonly ConfigValidationIssue[]

  /**
   * Create a configuration parse or validation error carrying enriched issues.
   *
   * @param params - Error code, summary message, and enriched validation issues.
   */
  constructor(params: ConfigParseErrorParams) {
    super({
      name: 'ConfigParseError',
      code: params.code ?? ConfigErrorCode.SYNTAX_ERROR,
      message: params.message,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: {
        issues: params.issues,
      },
    })
    this.issues = params.issues
  }
}

/** Construction parameters for {@link WhenEvalError}. */
export interface WhenEvalErrorParams {
  readonly source: string
  readonly offset: number
  readonly reason: string
}

/**
 * Raised with HTTP 400 (`CONFIG_VALIDATION_FAILED`) when a `when` expression violates
 * syntax, AST complexity bounds, or whitelist security rules.
 */
export class WhenEvalError extends ConfigDomainError {
  readonly source: string
  readonly offset: number
  readonly reason: string

  /**
   * Create an error reporting an invalid or disallowed `when` expression.
   *
   * @param params - Original expression text, 0-based error offset, and reason.
   */
  constructor(params: WhenEvalErrorParams) {
    super({
      name: 'WhenEvalError',
      code: ConfigErrorCode.VALIDATION_FAILED,
      message: `Invalid "when" expression at offset ${String(params.offset)}: ${params.reason}`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: {
        source: params.source,
        offset: params.offset,
        reason: params.reason,
      },
    })
    this.source = params.source
    this.offset = params.offset
    this.reason = params.reason
  }
}

/** Construction parameters for {@link ConfigWriteLockedError}. */
export interface ConfigWriteLockedErrorParams {
  readonly targetPath: string
  readonly attempts: number
  readonly errnoCode: string
  readonly cause?: unknown
}

/**
 * Raised with HTTP 503 (`CONFIG_WRITE_LOCKED`) when atomic rename exhausts all
 * Windows file-lock retry attempts while leaving the original file intact.
 */
export class ConfigWriteLockedError extends ConfigDomainError {
  readonly targetPath: string
  readonly attempts: number
  readonly errnoCode: string

  /**
   * Create a retryable lock-exhaustion error after failed atomic renames.
   *
   * @param params - Target file path, total attempt count, last errno code, and cause.
   */
  constructor(params: ConfigWriteLockedErrorParams) {
    super({
      name: 'ConfigWriteLockedError',
      code: ConfigErrorCode.WRITE_LOCKED,
      message: `Failed to atomically replace "${params.targetPath}" after ${String(params.attempts)} attempts (${params.errnoCode})`,
      httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
      retryable: true,
      details: {
        targetPath: params.targetPath,
        attempts: params.attempts,
        errnoCode: params.errnoCode,
      },
      cause: params.cause,
    })
    this.targetPath = params.targetPath
    this.attempts = params.attempts
    this.errnoCode = params.errnoCode
  }
}
