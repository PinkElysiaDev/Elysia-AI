import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentService, LlmService } from '@elysia-ai/agent'
import { BotAgentFusionService } from '@elysia-ai/bot-agent'
import { DatabaseService } from '@elysia-ai/database'
import {
  type Awaitable,
  type BootstrapResult,
  bootstrapKernel,
  type ConfigService,
  type FiberHandle,
  type KernelHandle,
  type KernelPlugin,
  type LoaderService,
  type LogDestinationStream,
  type LogLevel,
  RootChildGroup,
  type ShutdownOptions,
  ShutdownReason,
  type ShutdownReport,
  type StartupStage,
  shutdownKernel,
} from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  type CommandService,
  CommandServiceImpl,
  type FilterService,
  FilterServiceImpl,
  type I18nService,
  I18nServiceImpl,
  type IdentityService,
  IdentityServiceImpl,
  type PermissionService,
  PermissionServiceImpl,
  type RuntimeService,
  RuntimeServiceImpl,
  type SchedulerService,
  SchedulerServiceImpl,
} from '@elysia-ai/runtime'
import { DEFAULT_CONFIG_FILENAME } from './commands/init.ts'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  isExitCode,
  readNextFlagValue,
  resolveCliOutputWriters,
} from './exit-codes.ts'

const DB_SERVICE_KEY = 'db' as const
const PROTOCOL_SERVICE_KEY = 'protocol' as const
const IDENTITY_SERVICE_KEY = 'identity' as const
const I18N_SERVICE_KEY = 'i18n' as const
const FILTERS_SERVICE_KEY = 'filters' as const
const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const RUNTIME_SERVICE_KEY = 'runtime' as const
const COMMANDS_SERVICE_KEY = 'commands' as const
const SCHEDULER_SERVICE_KEY = 'scheduler' as const
const LLM_SERVICE_KEY = 'llm' as const
const AGENT_SERVICE_KEY = 'agent' as const
const FUSION_SERVICE_KEY = 'fusion' as const
const DATABASE_AUDIT_FIBER_NAME = 'database'
const WORKER_LOGGER_SCOPE = 'cli:worker'
const IPC_WORKER_READY_TYPE = 'worker:ready' as const
const IPC_SUPERVISOR_SHUTDOWN_TYPE = 'supervisor:shutdown' as const
const SIGNAL_SIGINT = 'SIGINT' as const
const SIGNAL_SIGTERM = 'SIGTERM' as const
const PROCESS_MESSAGE_EVENT = 'message' as const
const CLI_ARG_OFFSET = 2
const NON_NEGATIVE_INT_PATTERN = /^\d+$/
const BOOTSTRAP_ENTRY_BASENAMES: ReadonlySet<string> = new Set(['bootstrap.ts', 'bootstrap.js'])

/**
 * Options accepted by {@link startWorkerBootstrap}.
 */
export interface WorkerBootstrapOptions {
  /** Path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Optional base directory overriding `path.dirname(configPath)`. */
  readonly rootDir?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Optional environment variable map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Initial log level applied before `P1_CONFIG` loads `runtime.log.level`. */
  readonly logLevel?: LogLevel
  /** Optional custom Pino destination stream for silent or captured tests. */
  readonly logDestination?: LogDestinationStream
  /** Optional P2 control-plane mount hook (reserved for M3 WebUI). */
  readonly mountControlPlane?: (kernel: KernelHandle) => Awaitable<void>
  /** Optional P4 business-core mount hook. */
  readonly mountBusinessCore?: (kernel: KernelHandle) => Awaitable<void>
  /** Startup audit grace window in milliseconds. */
  readonly auditGraceMs?: number
  /** Fail startup if any `required: true` entry fails P4 audit (`--strict-required`). */
  readonly isStrictRequired?: boolean
  /** When `true`, continue running in degraded mode if P3 database fails (`--safe-mode`). */
  readonly isSafeMode?: boolean
  /** Whether `ctx.config` should watch `configPath` for external disk edits. */
  readonly shouldWatchConfig?: boolean
  /** Optional stage transition observer. */
  readonly onStageTransition?: (stage: StartupStage) => void
  /** Optional callback invoked when an L2 config change requests controlled reload (`51`). */
  readonly onControlledReloadRequested?: () => Promise<void> | void
}

/**
 * Live worker runtime handle returned by {@link startWorkerBootstrap}.
 */
export interface WorkerRuntimeHandle {
  /** Full P0 -> P4 bootstrap result from `@elysia-ai/kernel`. */
  readonly bootstrap: BootstrapResult
  /** Managed L0 kernel handle. */
  readonly kernel: KernelHandle
  /** Active `ctx.config` service instance. */
  readonly config: ConfigService
  /** Active `ctx.loader` service instance. */
  readonly loader: LoaderService
  /** Active `ctx.db` service instance, or `undefined` when P3 degraded in `--safe-mode`. */
  readonly db: DatabaseService | undefined
  /** Active `ctx.protocol` service instance, or `undefined` when P4 business core is unmounted. */
  readonly protocol: ProtocolService | undefined
  /** Active `ctx.identity` service instance, or `undefined` when P4 business core is unmounted. */
  readonly identity: IdentityService | undefined
  /** Active `ctx.i18n` service instance, or `undefined` when P4 business core is unmounted. */
  readonly i18n: I18nService | undefined
  /** Active `ctx.filters` service instance, or `undefined` when P4 business core is unmounted. */
  readonly filters: FilterService | undefined
  /** Active `ctx.permissions` service instance, or `undefined` when P4 business core is unmounted. */
  readonly permissions: PermissionService | undefined
  /** Active `ctx.runtime` service instance, or `undefined` when P4 business core is unmounted. */
  readonly runtime: RuntimeService | undefined
  /** Active `ctx.commands` service instance, or `undefined` when P4 business core is unmounted. */
  readonly commands: CommandService | undefined
  /** Active `ctx.scheduler` service instance, or `undefined` when P4 business core is unmounted. */
  readonly scheduler: SchedulerService | undefined
  /** Active `ctx.llm` service instance, or `undefined` when P4 business core is unmounted. */
  readonly llm: LlmService | undefined
  /** Active `ctx.agent` service instance, or `undefined` when P4 business core is unmounted. */
  readonly agent: AgentService | undefined
  /** Active `ctx.fusion` service instance, or `undefined` when P4 business core is unmounted. */
  readonly fusion: BotAgentFusionService | undefined
  /** Execute the 6-step graceful kernel shutdown sequence. */
  shutdown(options?: ShutdownOptions): Promise<ShutdownReport>
}

/**
 * Options for {@link attachProcessShutdownHandlers}.
 */
export interface ProcessShutdownBindingOptions {
  /** Callback invoked once the 6-step graceful shutdown finishes. */
  readonly onShutdownComplete?: (report: ShutdownReport) => void
}

/**
 * Parsed worker CLI startup flags returned by {@link parseWorkerArgs}.
 */
export interface ParsedWorkerArgs {
  /** Optional explicit configuration file path. */
  readonly configPath?: string
  /** Whether `--safe-mode` was passed. */
  readonly isSafeMode: boolean
  /** Whether `--strict-required` was passed. */
  readonly isStrictRequired: boolean
  /** Optional `--audit-grace-ms` numeric override. */
  readonly auditGraceMs?: number
}

/**
 * Options controlling {@link runWorkerProcess}.
 */
export interface RunWorkerProcessOptions extends CliOutputOptions {
  /** Working directory used to resolve default `elysia.config.json`. */
  readonly cwd?: string
  /** Optional custom Pino destination stream. */
  readonly logDestination?: LogDestinationStream
}

function resolveCanonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

/**
 * Check whether the given ESM `import.meta.url` is the direct Node.js entry script.
 *
 * When `allowedBasenames` is supplied, also verifies the resolved script basename so
 * bundled entrypoints (such as `dist/bin.js`) never trigger secondary script guards.
 *
 * @param moduleUrl - Caller module's `import.meta.url`.
 * @param allowedBasenames - Optional whitelist of script basenames allowed to auto-run.
 * @returns `true` when executed directly via `node <file>`.
 */
export function isDirectModuleExecution(
  moduleUrl: string,
  allowedBasenames?: ReadonlySet<string>,
): boolean {
  const entryPath = process.argv[1]
  if (entryPath === undefined) return false
  const resolvedEntry = resolveCanonicalPath(entryPath)
  const resolvedModule = resolveCanonicalPath(fileURLToPath(moduleUrl))
  if (resolvedEntry !== resolvedModule) return false
  if (allowedBasenames !== undefined && !allowedBasenames.has(path.basename(resolvedModule))) {
    return false
  }
  return true
}

function isSupervisorShutdownMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    Reflect.get(message, 'type') === IPC_SUPERVISOR_SHUTDOWN_TYPE
  )
}

function toSafeExitCode(code: number): ExitCode {
  return isExitCode(code) ? code : ExitCode.FATAL_STARTUP
}

function notifyWorkerReady(
  runtime: WorkerRuntimeHandle,
  configPath: string,
  startedAtMs: number,
  writeStdout: (line: string) => void,
): void {
  const bootMs = Date.now() - startedAtMs
  const degradedServices = runtime.bootstrap.auditReport.failedItems.map((item) => item.fiberName)
  if (typeof process.send === 'function') {
    process.send({
      type: IPC_WORKER_READY_TYPE,
      pid: process.pid,
      webuiUrl: null,
      bootMs,
      degradedServices,
    })
  }
  writeStdout(`Elysia-AI Worker 已就绪（耗时 ${String(bootMs)}ms，配置：${configPath}）`)
}

/**
 * Parse CLI flags accepted by `elysia start` and direct `bootstrap.ts` execution.
 *
 * @param argv - Command-line arguments excluding `node` and script path.
 * @returns Parsed {@link ParsedWorkerArgs}.
 */
export function parseWorkerArgs(argv: readonly string[]): ParsedWorkerArgs {
  let configPath: string | undefined
  let isSafeMode = false
  let isStrictRequired = false
  let auditGraceMs: number | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    if (token === '--config' || token === '-c') {
      configPath = readNextFlagValue(argv, index, token)
      index += 1
    } else if (token === '--safe-mode') {
      isSafeMode = true
    } else if (token === '--strict-required') {
      isStrictRequired = true
    } else if (token === '--audit-grace-ms') {
      const rawGrace = readNextFlagValue(argv, index, token)
      if (!NON_NEGATIVE_INT_PATTERN.test(rawGrace)) {
        throw new Error(`无效的 --audit-grace-ms 参数："${rawGrace}"`)
      }
      auditGraceMs = Number(rawGrace)
      index += 1
    } else {
      throw new Error(`未知启动选项："${token}"`)
    }
  }

  return Object.freeze({ configPath, isSafeMode, isStrictRequired, auditGraceMs })
}

function createDatabaseCoordinator(
  rootDir: string,
  onKernelObserved: (kernel: KernelHandle) => void,
): {
  mount: (kernel: KernelHandle) => Promise<void>
  reload: (kernel: KernelHandle) => Promise<void>
} {
  let currentDbFiber: FiberHandle | null = null

  const mount = async (kernel: KernelHandle): Promise<void> => {
    onKernelObserved(kernel)
    const fiber = kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
      baseDir: rootDir,
    })
    currentDbFiber = fiber
    await Promise.resolve(fiber)
  }

  const reload = async (kernel: KernelHandle): Promise<void> => {
    if (currentDbFiber !== null) {
      await currentDbFiber.dispose()
      currentDbFiber = null
    }
    if (!kernel.isShuttingDown()) {
      await mount(kernel)
    }
  }

  return { mount, reload }
}

interface BusinessServiceMountSpec {
  readonly plugin: KernelPlugin<Record<string, unknown>>
  readonly config?: Record<string, unknown>
}

function buildCoreBusinessMountPlan(rootDir: string): readonly BusinessServiceMountSpec[] {
  return [
    { plugin: ProtocolService as KernelPlugin<Record<string, unknown>> },
    { plugin: IdentityServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: I18nServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: FilterServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: PermissionServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: RuntimeServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: CommandServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: SchedulerServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: LlmService as KernelPlugin<Record<string, unknown>> },
    {
      plugin: AgentService as KernelPlugin<Record<string, unknown>>,
      config: { workspaceRoot: rootDir },
    },
    { plugin: BotAgentFusionService as KernelPlugin<Record<string, unknown>> },
  ]
}

async function mountDefaultBusinessCore(kernel: KernelHandle, rootDir: string): Promise<void> {
  if (kernel.root.get(DB_SERVICE_KEY, true) === undefined) return
  for (const spec of buildCoreBusinessMountPlan(rootDir)) {
    const fiber = kernel.mountRootChild(RootChildGroup.BUSINESS, spec.plugin, spec.config)
    await Promise.resolve(fiber)
  }
}

function readOptionalService<T>(kernel: KernelHandle, key: string): T | undefined {
  return kernel.root.get(key, true) as T | undefined
}

function createWorkerShutdown(bootstrap: BootstrapResult): WorkerRuntimeHandle['shutdown'] {
  return (shutdownOptions?: ShutdownOptions): Promise<ShutdownReport> => {
    const configuredShutdown = bootstrap.config.getSnapshot().data.runtime.shutdown
    return shutdownKernel(bootstrap.kernel, {
      reason: shutdownOptions?.reason ?? ShutdownReason.MANUAL,
      exitCode: shutdownOptions?.exitCode ?? ExitCode.OK,
      drainTimeoutMs: shutdownOptions?.drainTimeoutMs ?? configuredShutdown.drainTimeoutMs,
      hardTimeoutMs: shutdownOptions?.hardTimeoutMs ?? configuredShutdown.hardTimeoutMs,
      onDrain: shutdownOptions?.onDrain,
    })
  }
}

function buildWorkerRuntimeHandle(bootstrap: BootstrapResult): WorkerRuntimeHandle {
  const { kernel } = bootstrap
  const handle = {
    bootstrap,
    kernel,
    config: bootstrap.config,
    loader: bootstrap.loader,
    shutdown: createWorkerShutdown(bootstrap),
  }
  const serviceGetters: Readonly<Record<string, string>> = {
    db: DB_SERVICE_KEY,
    protocol: PROTOCOL_SERVICE_KEY,
    identity: IDENTITY_SERVICE_KEY,
    i18n: I18N_SERVICE_KEY,
    filters: FILTERS_SERVICE_KEY,
    permissions: PERMISSIONS_SERVICE_KEY,
    runtime: RUNTIME_SERVICE_KEY,
    commands: COMMANDS_SERVICE_KEY,
    scheduler: SCHEDULER_SERVICE_KEY,
    llm: LLM_SERVICE_KEY,
    agent: AGENT_SERVICE_KEY,
    fusion: FUSION_SERVICE_KEY,
  }
  for (const [prop, serviceKey] of Object.entries(serviceGetters)) {
    Object.defineProperty(handle, prop, {
      enumerable: true,
      get: () => readOptionalService(kernel, serviceKey),
    })
  }
  return Object.freeze(handle as WorkerRuntimeHandle)
}

async function ensureDatabaseAvailableOrThrow(
  bootstrap: BootstrapResult,
  isSafeMode: boolean,
): Promise<void> {
  const db = bootstrap.kernel.root.get(DB_SERVICE_KEY, true) as DatabaseService | undefined
  if (db !== undefined || isSafeMode) return
  const dbFailure = bootstrap.auditReport.failedItems.find(
    (item) => item.fiberName === DATABASE_AUDIT_FIBER_NAME,
  )
  await shutdownKernel(bootstrap.kernel, {
    reason: ShutdownReason.FATAL_ERROR,
    exitCode: ExitCode.FATAL_STARTUP,
  })
  throw new Error(
    `数据库初始化失败：${dbFailure?.errorMessage ?? 'DatabaseService 未就绪'}（可使用 --safe-mode 降级启动）`,
  )
}

function createL2RestartHandler(
  getActiveKernel: () => KernelHandle | null,
  onControlledReloadRequested: (() => Promise<void> | void) | undefined,
): () => Promise<void> {
  return async (): Promise<void> => {
    if (onControlledReloadRequested !== undefined) {
      await onControlledReloadRequested()
      return
    }
    const activeKernel = getActiveKernel()
    if (activeKernel !== null) {
      await shutdownKernel(activeKernel, {
        reason: ShutdownReason.L2_RESTART,
        exitCode: ExitCode.CONTROLLED_RELOAD,
      })
    }
  }
}

/**
 * Orchestrate Worker cold start (`P0_KERNEL -> P1_CONFIG -> P2_CONTROL_PLANE -> P3_DATABASE -> P4_BUSINESS`):
 * loads JSONC configuration and secrets, mounts `ctx.db` (executing all 12 core table migrations),
 * assembles the P4 business core (`protocol -> runtime services -> llm + agent -> fusion`),
 * and reconciles declarative plugin `entries` via `ctx.loader`.
 *
 * @param options - Configuration path, hooks, and startup mode options.
 * @returns Frozen {@link WorkerRuntimeHandle} exposing active services and safe shutdown.
 */
export async function startWorkerBootstrap(
  options?: WorkerBootstrapOptions,
): Promise<WorkerRuntimeHandle> {
  const configPath = path.resolve(options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const rootDir = path.resolve(options?.rootDir ?? path.dirname(configPath))
  let activeKernel: KernelHandle | null = null
  const dbCoordinator = createDatabaseCoordinator(rootDir, (kernel) => {
    activeKernel = kernel
  })

  const bootstrap = await bootstrapKernel({
    kernelOptions: {
      rootDir,
      configPath,
      logLevel: options?.logLevel,
      logDestination: options?.logDestination,
    },
    configOptions: {
      configPath,
      secretsPath: options?.secretsPath,
      env: options?.env,
      shouldWatchDisk: options?.shouldWatchConfig ?? false,
      onDatabaseReloadRequested: async () => {
        if (activeKernel !== null) await dbCoordinator.reload(activeKernel)
      },
      onL2RestartRequested: createL2RestartHandler(
        () => activeKernel,
        options?.onControlledReloadRequested,
      ),
    },
    mountControlPlane: options?.mountControlPlane,
    mountDatabase: dbCoordinator.mount,
    mountBusinessCore: async (kernel) => {
      await mountDefaultBusinessCore(kernel, rootDir)
      await options?.mountBusinessCore?.(kernel)
    },
    auditGraceMs: options?.auditGraceMs,
    shouldFailOnRequired: options?.isStrictRequired,
    onStageTransition: options?.onStageTransition,
  })

  await ensureDatabaseAvailableOrThrow(bootstrap, options?.isSafeMode ?? false)
  return buildWorkerRuntimeHandle(bootstrap)
}

/**
 * Bind `SIGINT`, `SIGTERM`, and supervisor IPC shutdown messages to the 6-step
 * graceful kernel shutdown protocol, returning an idempotent detach callback.
 *
 * @param runtime - Running {@link WorkerRuntimeHandle}.
 * @param options - Optional completion callback invoked with the final {@link ShutdownReport}.
 * @returns Idempotent cleanup function removing all registered process listeners.
 */
export function attachProcessShutdownHandlers(
  runtime: WorkerRuntimeHandle,
  options?: ProcessShutdownBindingOptions,
): () => void {
  let isDetached = false
  let hasTriggered = false

  const detach = (): void => {
    if (isDetached) return
    isDetached = true
    process.off(SIGNAL_SIGINT, handleSignal)
    process.off(SIGNAL_SIGTERM, handleSignal)
    process.off(PROCESS_MESSAGE_EVENT, handleIpcMessage)
  }

  const triggerGracefulShutdown = (source: string): void => {
    if (hasTriggered) return
    hasTriggered = true
    runtime.kernel.root
      .logger(WORKER_LOGGER_SCOPE)
      .info({ source }, 'received shutdown trigger; starting 6-step graceful shutdown')
    void runtime
      .shutdown({ reason: ShutdownReason.SIGNAL, exitCode: ExitCode.OK })
      .then((report) => {
        detach()
        options?.onShutdownComplete?.(report)
      })
  }

  const handleSignal = (signal: NodeJS.Signals): void => {
    triggerGracefulShutdown(signal)
  }

  const handleIpcMessage = (message: unknown): void => {
    if (isSupervisorShutdownMessage(message)) {
      triggerGracefulShutdown(IPC_SUPERVISOR_SHUTDOWN_TYPE)
    }
  }

  process.on(SIGNAL_SIGINT, handleSignal)
  process.on(SIGNAL_SIGTERM, handleSignal)
  process.on(PROCESS_MESSAGE_EVENT, handleIpcMessage)
  return detach
}

function parseWorkerArgsOrReport(
  argv: readonly string[],
  writeStderr: (line: string) => void,
): ParsedWorkerArgs | null {
  try {
    return parseWorkerArgs(argv)
  } catch (error: unknown) {
    writeStderr(formatCliError(error))
    return null
  }
}

async function startWorkerForProcess(
  configPath: string,
  parsedArgs: ParsedWorkerArgs,
  logDestination: LogDestinationStream | undefined,
  onControlledReload: (runtime: WorkerRuntimeHandle) => Promise<void>,
  writeStderr: (line: string) => void,
): Promise<WorkerRuntimeHandle | null> {
  let runtime: WorkerRuntimeHandle | undefined
  try {
    runtime = await startWorkerBootstrap({
      configPath,
      auditGraceMs: parsedArgs.auditGraceMs,
      isSafeMode: parsedArgs.isSafeMode,
      isStrictRequired: parsedArgs.isStrictRequired,
      logDestination,
      onControlledReloadRequested: async () => {
        if (runtime !== undefined) await onControlledReload(runtime)
      },
    })
    return runtime
  } catch (error: unknown) {
    writeStderr(`启动失败：${formatCliError(error)}`)
    return null
  }
}

/**
 * Run the M1 Worker lifecycle until a shutdown signal (`SIGINT` / `SIGTERM` / IPC)
 * or L2 reload request completes 6-step graceful shutdown.
 *
 * @param argv - Command-line flags forwarded to {@link parseWorkerArgs}.
 * @param options - Working directory and output hooks.
 * @returns Deterministic {@link ExitCode} (`0` on clean shutdown, `1` on fatal startup error, `51` on L2 reload).
 */
export async function runWorkerProcess(
  argv: readonly string[],
  options?: RunWorkerProcessOptions,
): Promise<ExitCode> {
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  const startedAtMs = Date.now()

  const parsedArgs = parseWorkerArgsOrReport(argv, writeStderr)
  if (parsedArgs === null) return ExitCode.FATAL_STARTUP

  const configPath = path.resolve(
    options?.cwd ?? process.cwd(),
    parsedArgs.configPath ?? DEFAULT_CONFIG_FILENAME,
  )

  let resolveExit!: (code: ExitCode) => void
  const exitPromise = new Promise<ExitCode>((resolve) => {
    resolveExit = resolve
  })
  let detachHandlers: (() => void) | undefined

  const runtime = await startWorkerForProcess(
    configPath,
    parsedArgs,
    options?.logDestination,
    async (liveRuntime) => {
      const report = await liveRuntime.shutdown({
        reason: ShutdownReason.L2_RESTART,
        exitCode: ExitCode.CONTROLLED_RELOAD,
      })
      detachHandlers?.()
      resolveExit(toSafeExitCode(report.exitCode))
    },
    writeStderr,
  )
  if (runtime === null) return ExitCode.FATAL_STARTUP

  detachHandlers = attachProcessShutdownHandlers(runtime, {
    onShutdownComplete(report) {
      resolveExit(toSafeExitCode(report.exitCode))
    },
  })
  notifyWorkerReady(runtime, configPath, startedAtMs, writeStdout)
  return exitPromise
}

if (isDirectModuleExecution(import.meta.url, BOOTSTRAP_ENTRY_BASENAMES)) {
  void runWorkerProcess(process.argv.slice(CLI_ARG_OFFSET)).then((exitCode) => {
    process.exitCode = exitCode
  })
}
