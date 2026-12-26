import type { Disposable } from '../cordis-facade.ts'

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

/** Supported misfire recovery policies under `runtime.scheduler.defaultMisfirePolicy`. */
export type SchedulerMisfirePolicy = 'skip' | 'catch-up-once'

/** Supported OS sandbox isolation modes under `agent.toolsSecurity.sandbox.mode`. */
export type AgentSandboxMode = 'off' | 'read-only' | 'workspace-write'

/** Supported orchestration ownership modes under `fusion.mode`. */
export type FusionOrchestrationMode = 'standard' | 'delegated'

/** Supported logical conversation routing modes under `fusion.defaultRoutingMode`. */
export type FusionRoutingMode = 'direct' | 'channel_shared' | 'thread_isolated' | 'channel_per_user'

/** Supported busy-turn handling policies under `fusion.busyPolicy`. */
export type FusionBusyPolicy = 'followup' | 'steer_or_followup' | 'busy_notice'

/** Supported cross-channel approval notification modes under `fusion.approvalRelay.notifyMode`. */
export type FusionApprovalNotifyMode = 'channel_card' | 'admin_dm' | 'both'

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
  readonly maxFileSizeMb?: number
  readonly maxDays?: number
}

/** Optional OpenTelemetry OTLP exporter settings under `runtime.otel`. */
export interface RuntimeOtelConfig {
  readonly enabled: boolean
  readonly serviceName?: string
  readonly otlpEndpoint?: string
  readonly headers?: Readonly<Record<string, string>>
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

/** Command typo fuzzy-suggestion settings under `runtime.fuzzySuggest`. */
export interface RuntimeFuzzySuggestConfig {
  readonly enabled?: boolean
  readonly maxDistance?: number
}

/** Filter AST compilation guardrails under `runtime.filters`. */
export interface RuntimeFiltersConfig {
  readonly allowRegex?: boolean
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxSetSize?: number
  readonly maxRegexInputLength?: number
}

/** Unified cross-platform identity settings under `runtime.identity`. */
export interface RuntimeIdentityConfig {
  readonly autoProvisionUser?: boolean
  readonly cacheMaxSize?: number
  readonly cacheTtlMs?: number
  readonly bindCodeTtlMs?: number
}

/** Persistent CAS scheduler settings under `runtime.scheduler`. */
export interface RuntimeSchedulerConfig {
  readonly tickIntervalMs?: number
  readonly defaultTimezone?: string
  readonly defaultMisfirePolicy?: SchedulerMisfirePolicy
  readonly maxRetries?: number
  readonly jobTimeoutMs?: number
  readonly maxRemindersPerUser?: number
  readonly leaseTimeoutMs?: number
  readonly batchSize?: number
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
  readonly otel?: RuntimeOtelConfig
  readonly shutdown: RuntimeShutdownConfig
  readonly maxSelfEchoHops?: number
  readonly echoWindowMs?: number
  readonly promptDefaultTimeoutMs?: number
  readonly emitUserErrorFallback?: boolean
  readonly strictSessionDisposedGuard?: boolean
  readonly directNeedsPrefix?: boolean
  readonly fuzzySuggest?: RuntimeFuzzySuggestConfig
  readonly fallbackLocale?: string
  readonly i18nOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly filters?: RuntimeFiltersConfig
  readonly outbound?: RuntimeOutboundConfig
  readonly identity?: RuntimeIdentityConfig
  readonly scheduler?: RuntimeSchedulerConfig
}

/** Outbound redaction and keyword/regex moderation policy under `runtime.outbound`. */
export interface RuntimeOutboundConfig {
  readonly redactSecrets?: boolean
  readonly blockedKeywords?: readonly string[]
  readonly blockedPatterns?: readonly string[]
  readonly moderationAction?: 'redact' | 'block'
  readonly replacementText?: string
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
  readonly sessionTtlMs?: number
  readonly allowObserver?: boolean
}

/** Optional TLS certificate paths under `webui.tls`. */
export interface WebuiTlsConfig {
  readonly certPath: string
  readonly keyPath: string
  readonly caPath?: string
}

/** WebSocket gateway replay and backpressure settings under `webui.ws`. */
export interface WebuiWsConfig {
  readonly heartbeatMs?: number
  readonly replayBufferSize?: number
  readonly maxBufferedBytes?: number
  readonly volatileMaxBufferedBytes?: number
}

/** Control plane Agent assistant baseline configuration under `webui.assistant`. */
export interface WebuiAssistantConfig {
  readonly systemPrompt?: string
  readonly modelId?: string
  readonly allowedTools?: readonly string[]
  readonly disabledTools?: readonly string[]
}

/** Control-plane WebUI server configuration (`elysia.config.json#webui`). */
export interface WebuiConfig {
  readonly enabled: boolean
  readonly host: string
  readonly port: number
  readonly basePath?: string
  readonly auth: WebuiAuthConfig
  readonly tls?: WebuiTlsConfig
  readonly trustedProxies?: readonly string[]
  readonly allowedOrigins?: readonly string[]
  readonly maxUploadBytes?: number
  readonly ws?: WebuiWsConfig
  readonly assistant?: WebuiAssistantConfig
}

/** L1 micro-compaction settings under `agent.microcompact`. */
export interface AgentMicrocompactConfig {
  readonly enabled?: boolean
  readonly keepRecentToolResults?: number
  readonly inlineCharLimit?: number
}

/** L2/L3 context compaction settings under `agent.compaction`. */
export interface AgentCompactionConfig {
  readonly autoCompactRatio?: number
  readonly keepTailTurns?: number
  readonly summaryModelId?: string
  readonly maxReactiveCompactsPerTurn?: number
  readonly reactiveCompactMinReclaimRatio?: number
}

/** OS sandbox containment policy under `agent.toolsSecurity.sandbox`. */
export interface AgentSandboxConfig {
  readonly mode?: AgentSandboxMode
  readonly workspaceRoot?: string
  readonly allowNetwork?: boolean
  readonly allowEscalationApproval?: boolean
  readonly deniedPaths?: readonly string[]
  readonly envAllowlist?: readonly string[]
  readonly strictKernelIsolation?: boolean
}

/** Tool execution, approval, and sandbox settings under `agent.toolsSecurity`. */
export interface AgentToolsSecurityConfig {
  readonly defaultToolTimeoutMs?: number
  readonly maxParallelToolsPerStep?: number
  readonly eagerToolSoftLimit?: number
  readonly approvalTimeoutMs?: number
  readonly approvalSweepIntervalMs?: number
  readonly autoApproveLowRiskReadOnly?: boolean
  readonly allowSelfApproval?: boolean
  readonly sandbox?: AgentSandboxConfig
}

/** Markdown `SKILL.md` discovery and 428 gate settings under `agent.skills`. */
export interface AgentSkillsConfig {
  readonly roots?: readonly string[]
  readonly indexTokenBudget?: number
  readonly enforceSkillGate428?: boolean
}

/** Multi-agent `spawn`/`fork` guardrail settings under `agent.subagents`. */
export interface AgentSubagentsConfig {
  readonly enabled?: boolean
  readonly profileRoots?: readonly string[]
  readonly maxConcurrent?: number
  readonly maxDepth?: number
  readonly defaultMaxSteps?: number
}

/** Global defaults for the Agent runtime (`elysia.config.json#agent`). */
export interface AgentGlobalConfig {
  readonly defaultModel: string
  readonly maxStepsPerTurn: number
  readonly maxConcurrentTurns: number
  readonly defaultTemperature: number
  readonly maxAutoContinuations?: number
  readonly enableStreamingToolPrefetch?: boolean
  readonly maxStopHookRetries?: number
  readonly llmRequestTimeoutMs?: number
  readonly llmTransientMaxRetries?: number
  readonly maxQueuedSessions?: number
  readonly maxQueuedTurnsPerSession?: number
  readonly shutdownGraceMs?: number
  readonly spillThresholdBytes?: number
  readonly spillPreviewChars?: number
  readonly microcompact?: AgentMicrocompactConfig
  readonly compaction?: AgentCompactionConfig
  readonly toolsSecurity?: AgentToolsSecurityConfig
  readonly skills?: AgentSkillsConfig
  readonly subagents?: AgentSubagentsConfig
}

/** Wake-up trigger configuration under `fusion.trigger`. */
export interface FusionTriggerConfig {
  readonly directAutoReply?: boolean
  readonly mention?: boolean
  readonly replyToBot?: boolean
  readonly nicknames?: readonly string[]
  readonly prefixes?: readonly string[]
}

/** Bounded ambient chat buffer configuration under `fusion.ambient`. */
export interface FusionAmbientConfig {
  readonly enabled?: boolean
  readonly maxMessagesPerChannel?: number
  readonly maxAgeMs?: number
  readonly maxCharsPerMessage?: number
  readonly maxTrackedChannels?: number
}

/** Burst message coalescing configuration under `fusion.coalesce`. */
export interface FusionCoalesceConfig {
  readonly enabled?: boolean
  readonly windowMs?: number
  readonly maxWaitMs?: number
}

/** Platform-adaptive streaming output settings under `fusion.streaming`. */
export interface FusionStreamingConfig {
  readonly editThrottleMs?: number
  readonly chunkMaxChars?: number
  readonly showToolSummary?: boolean
}

/** Shared channel outbound rate limiting settings under `fusion.rateLimit`. */
export interface FusionRateLimitConfig {
  readonly minIntervalMsPerChannel?: number
  readonly burstSize?: number
}

/** Cross-channel approval notification relay settings under `fusion.approvalRelay`. */
export interface FusionApprovalRelayConfig {
  readonly notifyMode?: FusionApprovalNotifyMode
  readonly adminDedupWindowMs?: number
}

/** Bot-Agent persona prompt, model override, and tool scope under `fusion.persona`. */
export interface FusionPersonaConfig {
  readonly systemPrompt?: string
  readonly modelId?: string
  readonly allowedTools?: readonly string[]
  readonly disabledTools?: readonly string[]
}

/** Optional Bot-Agent fusion orchestration settings (`elysia.config.json#fusion`). */
export interface FusionConfig {
  readonly persona?: FusionPersonaConfig
  readonly mode?: FusionOrchestrationMode
  readonly delegatedPlatforms?: readonly string[]
  readonly defaultRoutingMode?: FusionRoutingMode
  readonly autoForkOnQuote?: boolean
  readonly trigger?: FusionTriggerConfig
  readonly ambient?: FusionAmbientConfig
  readonly coalesce?: FusionCoalesceConfig
  readonly busyPolicy?: FusionBusyPolicy
  readonly streaming?: FusionStreamingConfig
  readonly rateLimit?: FusionRateLimitConfig
  readonly approvalRelay?: FusionApprovalRelayConfig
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

/** Authoritative root schema for `elysia.config.json` (v2 unified entries[] + v1 compatible). */
export interface ElysiaRootConfig {
  readonly $schema?: string
  readonly schemaVersion: 1 | 2
  readonly strictSecrets?: boolean
  readonly log?: RuntimeLogConfig
  readonly shutdown?: RuntimeShutdownConfig
  readonly otel?: RuntimeOtelConfig
  readonly runtime: RuntimeConfig
  readonly database: DatabaseConfig
  readonly webui: WebuiConfig
  readonly agent: AgentGlobalConfig
  readonly fusion?: FusionConfig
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
  /** When `true`, inserts `value` at the target array index instead of replacing that element. */
  readonly isArrayInsertion?: boolean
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

/** Input contract for optimistic-locked whole-document JSONC replacement (`replaceRawJsonc`). */
export interface ConfigRawReplaceRequest {
  readonly expectedRev: number
  readonly rawJsonc: string
  readonly actor: string
  readonly summary: string
  readonly dryRun?: boolean
}

/** Result returned after a successful `ctx.config.patch()` or `replaceRawJsonc()` reconciliation. */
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

/** Optimistic-locked request to create a new plugin entry in `entries[]`. */
export interface ConfigCreateEntryRequest {
  readonly expectedRev: number
  readonly actor: string
  readonly summary?: string
  readonly entry: {
    readonly id: string
    readonly plugin: string
    readonly enabled?: boolean
    readonly required?: boolean
    readonly group?: string
    readonly when?: string
    readonly filter?: unknown
    readonly config?: Readonly<Record<string, unknown>>
  }
  readonly dryRun?: boolean
}

/** Optimistic-locked request to update an existing plugin entry by stable `entryId`. */
export interface ConfigUpdateEntryRequest {
  readonly expectedRev: number
  readonly actor: string
  readonly summary?: string
  readonly entryId: string
  readonly patch: {
    readonly enabled?: boolean
    readonly required?: boolean
    readonly group?: string | null
    readonly when?: string | null
    readonly filter?: unknown
    readonly config?: Readonly<Record<string, unknown>>
  }
  readonly dryRun?: boolean
}

/** Optimistic-locked request to delete a plugin entry by stable `entryId`. */
export interface ConfigDeleteEntryRequest {
  readonly expectedRev: number
  readonly actor: string
  readonly summary?: string
  readonly entryId: string
}

/** Optimistic-locked request to clone an existing plugin entry to a new unique ID. */
export interface ConfigCloneEntryRequest {
  readonly expectedRev: number
  readonly actor: string
  readonly summary?: string
  readonly sourceEntryId: string
  readonly newEntryId: string
  readonly enabled?: boolean
}

/** Optimistic-locked request to reorder `entries[]` by full ordered ID list. */
export interface ConfigReorderEntriesRequest {
  readonly expectedRev: number
  readonly actor: string
  readonly summary?: string
  readonly orderedIds: readonly string[]
}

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
  /**
   * Atomically replace the entire raw JSONC config file under `ConfigServiceImpl.writeMutex`
   * with optimistic revision verification (`expectedRev`), backup, validation, and reconciliation.
   */
  replaceRawJsonc?(request: ConfigRawReplaceRequest): Promise<ConfigPatchResult>
  /** Reload and reconcile configuration from disk (manual or watcher triggered). */
  reloadFromDisk(actor?: string): Promise<ConfigReconciledEvent>
  /** Subscribe to L0 changes at an exact RFC 6901 JSON Pointer (wildcards forbidden). */
  watch(
    pointer: string,
    listener: (nextValue: unknown, previousValue: unknown) => void,
  ): ConfigWatchUnsubscribe
  /**
   * Register plugin-declared secret JSON Pointers relative to `entries[i].config` for `entryId`.
   *
   * Resolves entry array indices dynamically by `entryId`, immediately syncs plaintext values
   * into the kernel redactor, and enforces strict-mode plaintext secret rejection.
   * Optional on the interface to remain compatible with lightweight test stubs; always
   * implemented by {@link ConfigServiceImpl}.
   */
  registerExtraSecretPointers?(entryId: string, relativePointers: readonly string[]): Disposable
  /** Create a new plugin entry with pre-write Zod schema validation. */
  createEntry?(request: ConfigCreateEntryRequest): Promise<ConfigPatchResult>
  /** Update an existing plugin entry by stable ID with pre-write Zod schema validation. */
  updateEntry?(request: ConfigUpdateEntryRequest): Promise<ConfigPatchResult>
  /** Delete a non-protected plugin entry by stable ID. */
  deleteEntry?(request: ConfigDeleteEntryRequest): Promise<ConfigPatchResult>
  /** Clone an existing plugin entry to a new ID (defaults to disabled). */
  cloneEntry?(request: ConfigCloneEntryRequest): Promise<ConfigPatchResult>
  /** Reorder configured plugin entries atomically by ordered ID array. */
  reorderEntries?(request: ConfigReorderEntriesRequest): Promise<ConfigPatchResult>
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
