import type { UserId } from './brands.ts'
import type { ConfigReconciledEvent, ConfigService } from './config/types.ts'
import { type Awaitable, Context } from './cordis-facade.ts'
import type { LoaderService, PluginStatusChangedEvent } from './loader/types.ts'

/** Pair of unified user IDs merged when migrating split-brain platform identities. */
export interface MergedUserPair {
  /** Legacy unified user ID folded into {@link toUserId}. */
  readonly fromUserId: UserId
  /** Surviving unified user ID that retains merged privileges and linked identities. */
  readonly toUserId: UserId
  /** Platform UID whose collision triggered the merge. */
  readonly platformUid: string
}

/**
 * Strongly-typed Cordis event emitted by `ctx.identity.migratePlatformDomain` after
 * committing split-brain user merges so owning services can rebind their own tables
 * without violating Single-Writer Redline 6.
 */
export interface IdentityUsersMergedEvent {
  readonly fromPlatform: string
  readonly toPlatform: string
  readonly mergedPairs: readonly MergedUserPair[]
  readonly timestamp: number
}

declare module 'cordis' {
  interface Context {
    /** Authoritative JSONC configuration, secret, and hot-reload reconciliation service. */
    config: ConfigService
    /** Declarative plugin entry reconciler and lifecycle status aggregator. */
    loader: LoaderService
  }

  interface Events {
    /** Emitted after `ctx.config.patch()` or `reloadFromDisk()` applies or rejects a change. */
    'config/reconciled'(event: ConfigReconciledEvent): void
    /** Debounced control-plane plugin lifecycle transitions translated to pure string status. */
    'plugin/status-changed'(event: PluginStatusChangedEvent): void
    /**
     * Emitted after `ctx.identity.migratePlatformDomain` merges split-brain user rows so
     * owning services (`ctx.agent`, `plugin-memory`, etc.) can rebind their own tables.
     */
    'identity/users-merged'(event: IdentityUsersMergedEvent): Awaitable<void>
  }
}

export type { Events } from 'cordis'

/**
 * Create a fresh bare root Cordis {@link Context} for low-level smoke and isolation tests.
 *
 * Prefer {@link createKernel} or {@link bootstrapKernel} for production runtimes.
 *
 * @returns Newly constructed root {@link Context}.
 */
export function createRootContext(): Context {
  return new Context()
}

export {
  auditKernelStartup,
  type BootstrapKernelOptions,
  type BootstrapResult,
  bootstrapKernel,
  DEFAULT_STARTUP_AUDIT_GRACE_MS,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  HostRuntimeService,
  type StartupAuditItem,
  type StartupAuditReport,
  StartupStage,
} from './bootstrap.ts'
export {
  type AccountId,
  asAccountId,
  asChannelId,
  asFiberId,
  asSessionId,
  asTurnId,
  asUserId,
  type Brand,
  type ChannelId,
  type FiberId,
  type SessionId,
  type TurnId,
  type UserId,
} from './brands.ts'
export {
  type ConfigDiffOptions,
  type ConfigDiffResult,
  collectChangedJsonPaths,
  computeConfigDiff,
  decideHotReloadLevel,
  isJsonValueEqual,
  isPlainRecord,
  redactConfigValue,
  resolvePointerReloadTier,
} from './config/diff-tier.ts'
export {
  type FilePermissionExecFn,
  type FilePermissionInspection,
  type FilePermissionOptions,
  inspectOwnerOnlyFilePermissions,
  OWNER_ONLY_POSIX_MODE,
  tightenOwnerOnlyFilePermissions,
} from './config/file-permissions.ts'
export {
  buildLineStartOffsets,
  type ConfigParseOutcome,
  DEFAULT_CONFIG_FILE_PATH,
  enrichZodIssues,
  formatValidationIssues,
  fromJsonPointer,
  locateOffset,
  type ParsedJsoncDocument,
  parseConfigOrThrow,
  parseJsoncDocument,
  type TextPosition,
  toJsonPointer,
  type ValidateConfigOptions,
  validateConfigDocument,
  type ZodIssueEnrichmentContext,
} from './config/parser.ts'
export {
  AgentGlobalConfigSchema,
  ConfigEntrySchema,
  collectSchemaSecretPaths,
  DatabaseConfigSchema,
  DatabasePoolConfigSchema,
  DefaultChannelRoutingSchema,
  ElysiaRootConfigSchema,
  FusionConfigSchema,
  isSecretConfigPath,
  LogFileConfigSchema,
  PermissionLevelSchema,
  RuntimeConfigSchema,
  RuntimeLogConfigSchema,
  RuntimeOtelConfigSchema,
  RuntimeOutboundConfigSchema,
  RuntimeShutdownConfigSchema,
  resolveConfigFieldMeta,
  resolveSystemPluginConfigSchema,
  WebuiAuthConfigSchema,
  WebuiConfigSchema,
  WebuiTlsConfigSchema,
} from './config/schema.ts'
export {
  DEFAULT_SECRETS_RELATIVE_PATH,
  findEntryIdsReferencingSecret,
  isStrictSecretModeEnabled,
  maskConfigForApi,
  maskJsoncTextForApi,
  parseExactSecretReference,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  type SecretReferenceMatch,
  type SecretResolutionOptions,
  type SecretResolutionResult,
  SecretStore,
  type SecretStoreOptions,
  syncSecretsToRedactor,
} from './config/secrets.ts'
export {
  AsyncSerialMutex,
  ConfigServiceImpl,
  type ConfigServiceOptions,
  type DatabaseReloadHandler,
  type L2RestartHandler,
} from './config/service.ts'
export {
  type AgentGlobalConfig,
  CONFIG_ERROR_DOMAIN,
  type ConfigCloneEntryRequest,
  type ConfigCreateEntryRequest,
  type ConfigDeleteEntryRequest,
  ConfigDomainError,
  type ConfigEntry,
  ConfigErrorCode,
  type ConfigFieldMeta,
  type ConfigLogLevel,
  ConfigParseError,
  type ConfigParseErrorParams,
  type ConfigPatchRequest,
  type ConfigPatchResult,
  type ConfigRawReplaceRequest,
  type ConfigReconciledEvent,
  type ConfigReorderEntriesRequest,
  type ConfigService,
  type ConfigSnapshot,
  type ConfigUpdateEntryRequest,
  type ConfigValidationIssue,
  type ConfigValidationResult,
  type ConfigWatchUnsubscribe,
  ConfigWriteLockedError,
  type ConfigWriteLockedErrorParams,
  type DatabaseConfig,
  type DatabaseDialect,
  type DatabasePoolConfig,
  type DefaultChannelRoutingConfig,
  type DefaultChannelRoutingFallback,
  type DefaultChannelRoutingMode,
  type ElysiaRootConfig,
  type FusionConfig,
  HotReloadLevel,
  type JsoncPatchOp,
  type JsonPath,
  type JsonPathSegment,
  type LogFileConfig,
  type MaskedConfigSnapshot,
  type MaskedSecretDescriptor,
  type PermissionLevelConfig,
  type PermissionTierAlias,
  type RedactedPatchItem,
  type RuntimeConfig,
  type RuntimeLogConfig,
  type RuntimeOtelConfig,
  type RuntimeOutboundConfig,
  type RuntimeShutdownConfig,
  type SelfMessagePolicy,
  StaleWriteError,
  type StaleWriteErrorParams,
  type WebuiAuthConfig,
  type WebuiAuthMode,
  type WebuiConfig,
  type WebuiTlsConfig,
  WhenEvalError,
  type WhenEvalErrorParams,
} from './config/types.ts'
export {
  buildV1ToV2MigrationActions,
  CONFIG_SCHEMA_VERSION_CURRENT,
  CONFIG_SCHEMA_VERSION_V1,
  findSystemEntryInList,
  findSystemPluginBridgeSpec,
  LEGACY_V1_ROOT_KEYS,
  SYSTEM_PLUGIN_BRIDGE_SPECS,
  type SystemPluginBridgeSpec,
  SystemPluginPackage,
  type V1ToV2MigrationAction,
} from './config/v2-bridge.ts'
export {
  type CloseableWatcher,
  ConfigFileWatcher,
  type ConfigFileWatcherOptions,
  DEFAULT_CONFIG_WATCH_DEBOUNCE_MS,
  type DirectoryWatchFactory,
} from './config/watcher.ts'
export {
  type AtomicRenameFn,
  type AtomicWriteOptions,
  type AtomicWriteReport,
  applyJsoncEdits,
  atomicWriteFile,
  type BackoffDelayFn,
  type ConfigBackupOptions,
  computeContentHash,
  createConfigBackup,
  DEFAULT_MAX_BACKUPS,
  DEFAULT_RENAME_BACKOFF_STEP_MS,
  DEFAULT_RENAME_MAX_ATTEMPTS,
  findConflictingPointers,
  hasJsonPathConflict,
  mergeAndApplyJsoncEdits,
  readErrnoCode,
  reorderJsoncArrayElements,
  type ThreeWayMergeOptions,
  type ThreeWayMergeResult,
  type WritePatchedConfigOptions,
  type WritePatchedConfigResult,
  writePatchedConfigFile,
} from './config/writer.ts'
export {
  type AsyncDisposableFn,
  type Awaitable,
  type CancellableOptions,
  Context,
  CordisError,
  type CreateKernelOptions,
  collectEventCallbacks,
  createKernel,
  type Disposable,
  definePlugin,
  Fiber,
  type FiberHandle,
  type KernelHandle,
  type KernelPlugin,
  mountRootChild,
  type OrderedEffectGenerator,
  orderedEffect,
  type PageQuery,
  type PageResult,
  type PluginApplyResult,
  type PluginDefinition,
  Service,
  ValidationError,
} from './cordis-facade.ts'
export {
  DEFAULT_DEV_DEBOUNCE_MS,
  DEFAULT_DEV_DISPOSE_TIMEOUT_MS,
  DEFAULT_DEV_MAX_HEAP_DELTA_MB,
  DEFAULT_DEV_MAX_HEAP_RATIO,
  DEFAULT_DEV_MAX_LOCAL_RELOADS,
  DEV_PROCESS_RESTART_EXIT_CODE,
  DevHmrAction,
  type DevHmrDecision,
  type DevMemorySnapshot,
  DevWatcher,
  type DevWatcherOptions,
} from './dev/dev-watcher.ts'
export {
  ElysiaError,
  type ElysiaErrorOptions,
  ErrorDomain,
  KernelErrorCode,
  SessionUserError,
  type SessionUserErrorOptions,
} from './errors.ts'
export {
  createFiberSnapshot,
  type FiberInspectable,
  type FiberSnapshot,
  FiberStatus,
  toFiberStatus,
} from './fiber-status.ts'
export {
  computeEntryDiffPlan,
  type EntryDiffPlan,
  EntryUpdateMode,
  type EntryUpdatePlanItem,
} from './loader/diff.ts'
export {
  type LocalPluginScanOptions,
  readInstalledPluginRecord,
  scanInstalledPlugins,
} from './loader/local-scanner.ts'
export {
  COMMUNITY_PLUGIN_PACKAGE_PREFIX,
  type ElysiaPluginManifest,
  type ElysiaPluginServicesManifest,
  type ElysiaPluginUiManifest,
  expandPluginShorthandCandidates,
  type InstalledPluginRecord,
  isElysiaPluginPackageName,
  isOfficialPluginPackageName,
  isProtectedPluginPackage,
  OFFICIAL_PLUGIN_PACKAGE_PREFIX,
  PluginBootStage,
  PluginCategory,
  PluginKind,
  type PluginNavPageManifest,
  PluginUiMode,
  PluginUiSandbox,
  PROTECTED_CORE_PLUGIN_PACKAGES,
  parseElysiaPluginManifest,
} from './loader/manifest.ts'
export {
  type DynamicModuleImporter,
  isPathInsideRoot,
  type LoadPluginModuleOptions,
  loadPluginModule,
  normalizePluginModuleExport,
  type ResolvedPluginModule,
  resolvePluginModuleUrl,
} from './loader/module-resolver.ts'
export {
  projectPluginConfigSchema,
  validatePluginConfigWithSchema,
} from './loader/schema-projector.ts'
export {
  createWhenContext,
  LoaderServiceImpl,
  type LoaderServiceOptions,
} from './loader/service.ts'
export {
  DEFAULT_STATUS_AGGREGATOR_DEBOUNCE_MS,
  PluginStatusAggregator,
  type PluginStatusAggregatorOptions,
  type TrackedFiberMetadata,
} from './loader/status-aggregator.ts'
export type {
  EntryDiagnostic,
  EntryListQuery,
  EntryRuntimeRecord,
  FilterScopeProvider,
  LoaderService,
  PluginStatusChangedEvent,
  PluginStatusChangeItem,
  ReconcileDiffSummary,
  ReconcileEntriesOptions,
} from './loader/types.ts'
export {
  type ElysiaFieldUiMeta,
  type ElysiaRootUiMeta,
  evaluateUiCondition,
  type ProjectedConfigSchema,
  readUiFieldValue,
  type UiConditionExpr,
  UiFieldBadge,
  UiFieldSpan,
  type UiFormAction,
  UiFormActionSchema,
  type UiGroupSpec,
  UiGroupSpecSchema,
  type UiOptionsSource,
  UiOptionsSourceSchema,
  type UiPresetSpec,
  UiPresetSpecSchema,
  UiWidgetKind,
} from './loader/ui-meta.ts'
export {
  type CompiledWhenExpression,
  compileWhenExpression,
  isWhenExpressionSatisfied,
  MAX_WHEN_AST_NODES,
  MAX_WHEN_NESTING_DEPTH,
  MAX_WHEN_SOURCE_LENGTH,
  type WhenEvalContext,
} from './loader/when-evaluator.ts'
export {
  createOtelBridge,
  createOtlpOtelBridge,
  generateW3cSpanId,
  generateW3cTraceId,
  isValidW3cSpanId,
  isValidW3cTraceId,
  type KernelSpan,
  type KernelTracer,
  type OtelBridge,
  type OtelBridgeAdapter,
  type OtelOtlpBridgeOptions,
  type OtlpExporterOptions,
  type OtlpFetchFn,
  type OtlpFetchResponse,
  OtlpHttpSpanExporter,
  type OtlpSpanEvent,
  type OtlpSpanRecord,
  OtlpTracer,
  runWithSpan,
  type SpanAttributeValue,
  type SpanContext,
  SpanStatusCode,
} from './logging/otel-bridge.ts'
export {
  type CordisLogExporter,
  type CordisLogMessage,
  createPinoLogBridge,
  type FiberAttribution,
  PinoLogBridge,
  type PinoLogBridgeOptions,
  type StructuredLogInput,
} from './logging/pino-exporter.ts'
export {
  createSecretRedactor,
  DefaultSecretRedactor,
  isSensitiveFieldName,
  KEY_REDACTED_MARKER,
  PINO_REDACT_PATHS,
  scrubInlineCredentials,
  VALUE_REDACTED_MARKER,
} from './logging/redactor.ts'
export {
  createLogRingBuffer,
  DEFAULT_RING_BUFFER_CAPACITY,
  DefaultLogRingBuffer,
} from './logging/ring-buffer.ts'
export {
  LOG_LEVEL_VALUES,
  type LogContext,
  type LogDestinationStream,
  type LogEntry,
  LogLevel,
  type LogMethod,
  type LogQueryResult,
  type LogRingBuffer,
  type SecretRedactor,
  type StructuredLogger,
} from './logging/types.ts'
export {
  createScopePath,
  formatScopeSegments,
  getScopeLevel,
  isScopeAncestor,
  narrowAllowedSet,
  narrowNumericLimit,
  narrowPolicyDecision,
  narrowScopePath,
  ScopeLevel,
  type ScopePath,
  type ScopePathExtension,
  ScopePolicyDecision,
} from './scope.ts'
export {
  MAX_REGEX_AMBIGUITY_FACTOR,
  MAX_REGEX_GROUP_DEPTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_REGEX_QUANTIFIER_BOUND,
  type RegexSafetyResult,
  type SafeRegexFlags,
  validateLinearRegex,
} from './security/linear-regex.ts'
export {
  createPinnedLookup,
  DEFAULT_SSRF_MAX_REDIRECTS,
  DEFAULT_SSRF_MAX_RESPONSE_BYTES,
  DEFAULT_SSRF_TIMEOUT_MS,
  fetchWithPinnedSsrfGuard,
  type IpAddressFamily,
  isBlockedHostname,
  isPrivateOrReservedIp,
  type OutboundDnsLookupFn,
  type PinnedSsrfFetchOptions,
  type PinnedSsrfFetchResponse,
  type ResolvedIpRecord,
  SsrfErrorCode,
  type ValidatedOutboundUrl,
  type ValidateOutboundUrlOptions,
  validateOutboundUrl,
} from './security/ssrf.ts'
export { isTimingSafeStringEqual } from './security/timing-safe.ts'
export {
  createShutdownCoordinator,
  RootChildGroup,
  SHUTDOWN_DISPOSAL_ORDER,
  type ShutdownableKernel,
  type ShutdownControllerTarget,
  type ShutdownExitCode,
  type ShutdownFiberHandle,
  type ShutdownOptions,
  ShutdownReason,
  type ShutdownReport,
  shutdownKernel,
} from './shutdown.ts'
export {
  computeExponentialBackoffMs,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_FACTOR,
  DEFAULT_BACKOFF_JITTER_RATIO,
  DEFAULT_BACKOFF_MAX_MS,
  type ExponentialBackoffOptions,
  sleepWithAbort,
} from './utils/async.ts'
export { generateUuidV7 } from './utils/uuid.ts'
