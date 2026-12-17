import { ConfigServiceImpl, type ConfigServiceOptions } from './config/service.ts'
import type { ConfigService, LogFileConfig, RuntimeOtelConfig } from './config/types.ts'
import {
  type Awaitable,
  type Context,
  type CreateKernelOptions,
  createKernel,
  definePlugin,
  type KernelHandle,
  Service,
} from './cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from './errors.ts'
import { FiberStatus } from './fiber-status.ts'
import { PluginBootStage } from './loader/manifest.ts'
import { LoaderServiceImpl, type LoaderServiceOptions } from './loader/service.ts'
import type { EntryRuntimeRecord, LoaderService } from './loader/types.ts'
import { createOtelBridge, createOtlpOtelBridge } from './logging/otel-bridge.ts'
import type { LogLevel, LogRingBuffer, SecretRedactor } from './logging/types.ts'
import { RootChildGroup, ShutdownReason } from './shutdown.ts'

/** Canonical Cordis service key exposing read-only host runtime bindings to core system plugins. */
export const HOST_RUNTIME_SERVICE_KEY = 'hostRuntime' as const

/** Read-only host runtime capabilities exposed on `ctx.get('hostRuntime', true)` for built-in system plugins. */
export interface HostRuntimeContext {
  readonly rootDir: string
  readonly logBuffer: LogRingBuffer
  readonly redactor: SecretRedactor
  readonly webuiClientDistDir?: string
  readonly webuiHostOverride?: string
  readonly webuiPortOverride?: number
  readonly isWebuiForced?: boolean
  readonly onRequestL2Restart?: (reason: string) => void
}

/** Lightweight Cordis service providing {@link HostRuntimeContext} to system plugins mounted via `ctx.loader`. */
export class HostRuntimeService extends Service implements HostRuntimeContext {
  static readonly provide = HOST_RUNTIME_SERVICE_KEY
  readonly rootDir: string
  readonly logBuffer: LogRingBuffer
  readonly redactor: SecretRedactor
  readonly webuiClientDistDir?: string
  readonly webuiHostOverride?: string
  readonly webuiPortOverride?: number
  readonly isWebuiForced?: boolean
  readonly onRequestL2Restart?: (reason: string) => void

  constructor(ctx: Context, descriptor: HostRuntimeContext) {
    super(ctx, HOST_RUNTIME_SERVICE_KEY)
    this.rootDir = descriptor.rootDir
    this.logBuffer = descriptor.logBuffer
    this.redactor = descriptor.redactor
    this.webuiClientDistDir = descriptor.webuiClientDistDir
    this.webuiHostOverride = descriptor.webuiHostOverride
    this.webuiPortOverride = descriptor.webuiPortOverride
    this.isWebuiForced = descriptor.isWebuiForced
    this.onRequestL2Restart = descriptor.onRequestL2Restart
  }
}

/** Default P4 startup audit grace period in milliseconds. */
export const DEFAULT_STARTUP_AUDIT_GRACE_MS = 5_000

const BOOTSTRAP_LOGGER_SCOPE = 'bootstrap'
const CONFIG_SERVICE_KEY = 'config' as const
const LOADER_SERVICE_KEY = 'loader' as const
const LOG_LEVEL_POINTER = '/runtime/log/level'
const LOG_RING_BUFFER_SIZE_POINTER = '/runtime/log/ringBufferSize'
const LOG_FILE_POINTER = '/runtime/log/file'
const OTEL_CONFIG_POINTER = '/runtime/otel'
const BOOTSTRAP_RECONCILE_REASON = 'bootstrap:P4'
const DATABASE_AUDIT_FIBER_NAME = 'database'
const LOADER_BUSINESS_SHUTDOWN_PLUGIN_NAME = 'loader:business-entries-shutdown'
const LOADER_BUSINESS_SHUTDOWN_EFFECT_LABEL = 'loader:dispose-business-entries'
const HTTP_STATUS_INTERNAL_ERROR = 500

/** Ordered five-phase cold-start milestones (`P0 -> P4`). */
export const StartupStage = {
  P0_KERNEL: 'P0_KERNEL',
  P1_CONFIG: 'P1_CONFIG',
  P2_CONTROL_PLANE: 'P2_CONTROL_PLANE',
  P3_DATABASE: 'P3_DATABASE',
  P4_BUSINESS: 'P4_BUSINESS',
} as const

/** Union of all valid {@link StartupStage} identifiers. */
export type StartupStage = (typeof StartupStage)[keyof typeof StartupStage]

/** Single pending or failed item captured during the P4 startup audit. */
export interface StartupAuditItem {
  readonly fiberName: string
  readonly entryId?: string
  readonly status: FiberStatus
  readonly missingServices: readonly string[]
  readonly required: boolean
  readonly errorMessage?: string
}

/** Structured summary returned by {@link auditKernelStartup} and {@link bootstrapKernel}. */
export interface StartupAuditReport {
  readonly passed: boolean
  readonly elapsedMs: number
  readonly degraded: boolean
  readonly pendingItems: readonly StartupAuditItem[]
  readonly failedItems: readonly StartupAuditItem[]
}

/** Options orchestrating the five-phase P0 -> P4 kernel cold start. */
export interface BootstrapKernelOptions {
  /** P0 kernel creation options (rootDir, logging, telemetry). */
  readonly kernelOptions: CreateKernelOptions
  /** P1 configuration service options (configPath, secretsPath, env). */
  readonly configOptions: ConfigServiceOptions
  /** Optional host runtime metadata shared with system `@elysia-ai/plugin-*` entries. */
  readonly hostRuntimeOverrides?: Partial<
    Omit<HostRuntimeContext, 'rootDir' | 'logBuffer' | 'redactor'>
  >
  /** Optional P1 loader overrides (rootDir defaults to `kernelOptions.rootDir`). */
  readonly loaderOptions?: Partial<LoaderServiceOptions>
  /** Optional P2 hook mounting the database-free control plane (`ctx.webui`). */
  readonly mountControlPlane?: (kernel: KernelHandle) => Awaitable<void>
  /** Optional P3 hook mounting `ctx.db` (failures isolate gracefully so P2 stays online). */
  readonly mountDatabase?: (kernel: KernelHandle) => Awaitable<void>
  /** Optional P4 hook mounting core business layers before reconciling `entries`. */
  readonly mountBusinessCore?: (kernel: KernelHandle) => Awaitable<void>
  /** Grace window in milliseconds before reporting pending entries (defaults to `5000`). */
  readonly auditGraceMs?: number
  /** When `true` (`--strict-required`), throws if any `required` entry is pending or failed. */
  readonly shouldFailOnRequired?: boolean
  /** Optional stage lifecycle observer invoked as each phase starts. */
  readonly onStageTransition?: (stage: StartupStage) => void
}

/** Result produced when {@link bootstrapKernel} completes stages P0 through P4. */
export interface BootstrapResult {
  readonly kernel: KernelHandle
  readonly config: ConfigService
  readonly loader: LoaderService
  readonly auditReport: StartupAuditReport
  readonly completedStages: readonly StartupStage[]
}

function toAuditItemFromEntry(record: EntryRuntimeRecord): StartupAuditItem {
  const baseItem = {
    fiberName: record.plugin,
    entryId: record.id,
    status: record.status,
    missingServices: record.diagnostic?.missingServices ?? [],
    required: record.required,
  }
  return record.diagnostic?.message !== undefined
    ? Object.freeze({ ...baseItem, errorMessage: record.diagnostic.message })
    : Object.freeze(baseItem)
}

/**
 * Audit all pending and failed entries after the startup grace period and build a
 * frozen {@link StartupAuditReport}.
 *
 * @param loader - Active {@link LoaderService} instance.
 * @param options - Optional grace period, elapsed start timestamp, and extra failed items.
 * @returns Frozen {@link StartupAuditReport}.
 */
export async function auditKernelStartup(
  loader: LoaderService,
  options?: {
    readonly graceMs?: number
    readonly startedAtMs?: number
    readonly extraFailedItems?: readonly StartupAuditItem[]
  },
): Promise<StartupAuditReport> {
  const startedAtMs = options?.startedAtMs ?? Date.now()
  const graceMs = options?.graceMs ?? DEFAULT_STARTUP_AUDIT_GRACE_MS
  const unsettledEntries = await loader.auditPending(graceMs)

  const pendingItems: StartupAuditItem[] = []
  const failedItems: StartupAuditItem[] = [...(options?.extraFailedItems ?? [])]

  for (const record of unsettledEntries) {
    const auditItem = toAuditItemFromEntry(record)
    if (record.status === FiberStatus.PENDING) {
      pendingItems.push(auditItem)
    } else {
      failedItems.push(auditItem)
    }
  }

  const hasRequiredFailure = [...pendingItems, ...failedItems].some((item) => item.required)
  const isDegraded = pendingItems.length > 0 || failedItems.length > 0

  return Object.freeze({
    passed: !hasRequiredFailure,
    elapsedMs: Date.now() - startedAtMs,
    degraded: isDegraded,
    pendingItems: Object.freeze(pendingItems),
    failedItems: Object.freeze(failedItems),
  })
}

async function runIsolatedDatabaseStage(
  kernel: KernelHandle,
  mountDatabase: (kernel: KernelHandle) => Awaitable<void>,
): Promise<StartupAuditItem | undefined> {
  try {
    await mountDatabase(kernel)
    return undefined
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    kernel.root
      .logger(BOOTSTRAP_LOGGER_SCOPE)
      .error(
        { err: error },
        'P3 database initialization failed; continuing in degraded control-plane mode',
      )
    return Object.freeze({
      fiberName: DATABASE_AUDIT_FIBER_NAME,
      status: FiberStatus.FAILED,
      missingServices: [],
      required: false,
      errorMessage,
    })
  }
}

const LOADER_DATABASE_SHUTDOWN_PLUGIN_NAME = 'loader:database-entries-shutdown'
const LOADER_DATABASE_SHUTDOWN_EFFECT_LABEL = 'loader:dispose-database-entries'

async function mountLoaderBusinessShutdownGuard(
  kernel: KernelHandle,
  loader: LoaderService,
): Promise<void> {
  const businessGuard = definePlugin({
    name: LOADER_BUSINESS_SHUTDOWN_PLUGIN_NAME,
    apply(ctx) {
      ctx.effect(
        () => async () => {
          await loader.disposeEntriesByStage(PluginBootStage.BUSINESS)
        },
        LOADER_BUSINESS_SHUTDOWN_EFFECT_LABEL,
      )
    },
  })
  const databaseGuard = definePlugin({
    name: LOADER_DATABASE_SHUTDOWN_PLUGIN_NAME,
    apply(ctx) {
      ctx.effect(
        () => async () => {
          await loader.disposeEntriesByStage(PluginBootStage.DATABASE)
        },
        LOADER_DATABASE_SHUTDOWN_EFFECT_LABEL,
      )
    },
  })
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, businessGuard))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.DATABASE, databaseGuard))
}

function isLogFileConfig(value: unknown): value is LogFileConfig {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { readonly enabled?: unknown }).enabled === 'boolean'
  )
}

function syncLogFileSink(kernel: KernelHandle, rootDir: string, fileConfig: LogFileConfig): void {
  kernel.loggerBridge.configureFileSink({
    rootDir,
    enabled: fileConfig.enabled,
    dir: fileConfig.dir,
    maxFileSizeMb: fileConfig.maxFileSizeMb,
    maxDays: fileConfig.maxDays,
  })
}

function isRuntimeOtelConfig(value: unknown): value is RuntimeOtelConfig {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { readonly enabled?: unknown }).enabled === 'boolean'
  )
}

function syncOtelBridge(kernel: KernelHandle, otelConfig: RuntimeOtelConfig | undefined): void {
  if (kernel.configureOtelBridge === undefined) return
  const nextBridge =
    otelConfig?.enabled && otelConfig.otlpEndpoint !== undefined
      ? createOtlpOtelBridge({
          enabled: true,
          otlpEndpoint: otelConfig.otlpEndpoint,
          serviceName: otelConfig.serviceName,
          headers: otelConfig.headers,
          redactor: kernel.redactor,
        })
      : createOtelBridge()
  void kernel.configureOtelBridge(nextBridge).catch((error: unknown) => {
    kernel.root
      .logger(BOOTSTRAP_LOGGER_SCOPE)
      .warn({ err: error }, 'failed to reconfigure OpenTelemetry bridge')
  })
}

function wireKernelLoggingConfig(
  kernel: KernelHandle,
  config: ConfigService,
  rootDir: string,
  hasExplicitOtelBridge: boolean,
): void {
  const initialRuntime = config.getSnapshot().data.runtime
  const initialLogConfig = initialRuntime.log
  kernel.loggerBridge.setLevel(initialLogConfig.level)
  kernel.logBuffer.resize?.(initialLogConfig.ringBufferSize)
  syncLogFileSink(kernel, rootDir, initialLogConfig.file)
  if (!hasExplicitOtelBridge) {
    syncOtelBridge(kernel, initialRuntime.otel)
  }

  config.watch(LOG_LEVEL_POINTER, (nextLevel) => {
    if (typeof nextLevel === 'string') {
      kernel.loggerBridge.setLevel(nextLevel as LogLevel)
    }
  })
  config.watch(LOG_RING_BUFFER_SIZE_POINTER, (nextSize) => {
    if (typeof nextSize === 'number' && Number.isInteger(nextSize)) {
      kernel.logBuffer.resize?.(nextSize)
    }
  })
  config.watch(LOG_FILE_POINTER, (nextFileConfig) => {
    if (isLogFileConfig(nextFileConfig)) {
      syncLogFileSink(kernel, rootDir, nextFileConfig)
    }
  })
  if (!hasExplicitOtelBridge) {
    config.watch(OTEL_CONFIG_POINTER, (nextOtelConfig) => {
      if (isRuntimeOtelConfig(nextOtelConfig)) {
        syncOtelBridge(kernel, nextOtelConfig)
      }
    })
  }
}

async function mountFoundationServices(
  kernel: KernelHandle,
  options: BootstrapKernelOptions,
): Promise<{ readonly config: ConfigService; readonly loader: LoaderService }> {
  const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    ...options.configOptions,
    redactor: options.configOptions.redactor ?? kernel.redactor,
  })
  await Promise.resolve(configFiber)

  const config = kernel.root.get(CONFIG_SERVICE_KEY, true) as ConfigService
  wireKernelLoggingConfig(
    kernel,
    config,
    options.kernelOptions.rootDir,
    options.kernelOptions.otelBridge !== undefined,
  )

  const hostRuntimeFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, HostRuntimeService, {
    rootDir: options.kernelOptions.rootDir,
    logBuffer: kernel.logBuffer,
    redactor: kernel.redactor,
    ...options.hostRuntimeOverrides,
  })
  await Promise.resolve(hostRuntimeFiber)

  const loaderFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
    rootDir: options.loaderOptions?.rootDir ?? options.kernelOptions.rootDir,
    extraSearchDirs: options.loaderOptions?.extraSearchDirs,
    stageMountContexts: options.loaderOptions?.stageMountContexts,
    getWhenContext: options.loaderOptions?.getWhenContext,
    moduleImporter: options.loaderOptions?.moduleImporter,
    statusDebounceMs: options.loaderOptions?.statusDebounceMs,
  })
  await Promise.resolve(loaderFiber)
  const loader = kernel.root.get(LOADER_SERVICE_KEY, true) as LoaderService
  await mountLoaderBusinessShutdownGuard(kernel, loader)
  return { config, loader }
}

async function runPostFoundationStages(
  kernel: KernelHandle,
  config: ConfigService,
  loader: LoaderService,
  options: BootstrapKernelOptions,
  completedStages: StartupStage[],
  startedAtMs: number,
): Promise<StartupAuditReport> {
  options.onStageTransition?.(StartupStage.P2_CONTROL_PLANE)
  await options.mountControlPlane?.(kernel)
  completedStages.push(StartupStage.P2_CONTROL_PLANE)

  options.onStageTransition?.(StartupStage.P3_DATABASE)
  const extraFailedItems: StartupAuditItem[] = []
  if (options.mountDatabase !== undefined) {
    const dbFailure = await runIsolatedDatabaseStage(kernel, options.mountDatabase)
    if (dbFailure !== undefined) extraFailedItems.push(dbFailure)
  }
  completedStages.push(StartupStage.P3_DATABASE)

  options.onStageTransition?.(StartupStage.P4_BUSINESS)
  await options.mountBusinessCore?.(kernel)
  await loader.reconcile(config.getSnapshot().data.entries, { reason: BOOTSTRAP_RECONCILE_REASON })
  const auditReport = await auditKernelStartup(loader, {
    graceMs: options.auditGraceMs,
    startedAtMs,
    extraFailedItems,
  })
  completedStages.push(StartupStage.P4_BUSINESS)
  return auditReport
}

/**
 * Execute the authoritative five-phase Elysia-AI cold-start sequence (`P0 -> P4`):
 * - `P0_KERNEL`: create isolated kernel with redactor, circular log buffer, and shutdown latch;
 * - `P1_CONFIG`: mount `ctx.config` and `ctx.loader`, syncing and watching `runtime.log.level`
 *   and `runtime.log.file`;
 * - `P2_CONTROL_PLANE`: mount database-free control plane prior to database startup;
 * - `P3_DATABASE`: mount database with failure isolation so P2 stays online in degraded mode;
 * - `P4_BUSINESS`: mount core business services, reconcile `entries`, and run startup audit.
 *
 * Any fatal error in P1, P2, P4, or strict required audit automatically runs graceful
 * shutdown to release already-mounted resources before rethrowing.
 *
 * @param options - Phase hooks, config/loader options, and audit settings.
 * @returns Bootstrapped kernel, config/loader services, audit report, and completed stages.
 * @throws {ElysiaError} When `shouldFailOnRequired` is true and a required entry fails audit.
 */
export async function bootstrapKernel(options: BootstrapKernelOptions): Promise<BootstrapResult> {
  const startedAtMs = Date.now()
  const completedStages: StartupStage[] = []

  options.onStageTransition?.(StartupStage.P0_KERNEL)
  const kernel = createKernel(options.kernelOptions)
  if (options.kernelOptions.prettyLogs !== undefined) {
    kernel.loggerBridge.setPrettyLogs(options.kernelOptions.prettyLogs)
  }
  kernel.loggerBridge.bindShutdownCheck(kernel.isShuttingDown)
  completedStages.push(StartupStage.P0_KERNEL)

  try {
    options.onStageTransition?.(StartupStage.P1_CONFIG)
    const { config, loader } = await mountFoundationServices(kernel, options)
    completedStages.push(StartupStage.P1_CONFIG)

    const auditReport = await runPostFoundationStages(
      kernel,
      config,
      loader,
      options,
      completedStages,
      startedAtMs,
    )

    if (options.shouldFailOnRequired && !auditReport.passed) {
      throw new ElysiaError({
        code: KernelErrorCode.RECONCILE_FAILED,
        domain: ErrorDomain.KERNEL,
        message: 'Required startup entries failed P4 audit',
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
        details: { auditReport },
      })
    }

    return Object.freeze({
      kernel,
      config,
      loader,
      auditReport,
      completedStages: Object.freeze(completedStages),
    })
  } catch (error: unknown) {
    await kernel.shutdown({ reason: ShutdownReason.FATAL_ERROR, exitCode: 1 })
    throw error
  }
}
