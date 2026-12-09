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
import { WebuiServiceImpl, type WebuiServiceOptions } from '@elysia-ai/webui'
import { DEFAULT_CONFIG_FILENAME } from './commands/init.ts'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  isExitCode,
  readNextFlagValue,
  resolveCliOutputWriters,
} from './exit-codes.ts'
import {
  createWorkerPongMessage,
  isSupervisorIpcMessage,
  type SupervisorDevChangeIpcMessage,
  SupervisorIpcMessageType,
  sendIpcMessageToParent,
  WorkerIpcMessageType,
} from './ipc.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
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
const FATAL_STARTUP_CODE = 'WORKER_FATAL_STARTUP' as const
const SIGNAL_SIGINT = 'SIGINT' as const
const SIGNAL_SIGTERM = 'SIGTERM' as const
const PROCESS_MESSAGE_EVENT = 'message' as const
const CLI_ARG_OFFSET = 2
const MIN_CLI_PORT = 0
const MAX_CLI_PORT = 65_535
const NON_NEGATIVE_INT_PATTERN = /^\d+$/
const BOOTSTRAP_ENTRY_BASENAMES: ReadonlySet<string> = new Set(['bootstrap.ts', 'bootstrap.js'])
const WEBUI_CLIENT_INDEX_FILENAME = 'index.html'
const WORKSPACE_WEBUI_CLIENT_DIST_RELATIVE_PATH = '../../../packages/webui-client/dist'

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
  /** Optional P2 control-plane mount hook invoked after default `WebuiServiceImpl` startup. */
  readonly mountControlPlane?: (kernel: KernelHandle) => Awaitable<void>
  /** Optional override controlling whether the P2 WebUI control plane is mounted (defaults to `config.webui.enabled`). */
  readonly isWebuiEnabled?: boolean
  /** Optional override for the P2 WebUI bind host (defaults to `config.webui.host`). */
  readonly webuiHost?: string
  /** Optional override for the P2 WebUI bind port (`0` selects an ephemeral port; defaults to `config.webui.port`). */
  readonly webuiPort?: number
  /** Optional explicit directory containing built `@elysia-ai/webui-client` static assets. */
  readonly webuiClientDistDir?: string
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
  /** Active `ctx.webui` resident control plane service, or `undefined` when disabled. */
  readonly webui: WebuiServiceImpl | undefined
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
  /** Optional callback invoked when the Supervisor forwards a `supervisor:dev-change` IPC event. */
  readonly onDevChange?: (message: SupervisorDevChangeIpcMessage) => void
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
  /** Optional `--host` override for the P2 WebUI control plane. */
  readonly webuiHost?: string
  /** Optional `--port` numeric override (`0`–`65535`) for the P2 WebUI control plane. */
  readonly webuiPort?: number
  /** Set to `true` when `--no-supervisor` was explicitly passed. */
  readonly isSupervisorDisabled?: boolean
}

/**
 * Options controlling {@link runWorkerProcess}.
 */
export interface RunWorkerProcessOptions extends CliOutputOptions {
  /** Working directory used to resolve default `elysia.config.json`. */
  readonly cwd?: string
  /** Optional custom Pino destination stream. */
  readonly logDestination?: LogDestinationStream
  /** Optional override forcing the P2 WebUI control plane enabled (used by `elysia web`). */
  readonly isWebuiEnabled?: boolean
  /** Whether `ctx.config` should watch `configPath` for external disk edits. */
  readonly shouldWatchConfig?: boolean
  /** Optional lifecycle hook executed after startup and before emitting `worker:ready`. */
  readonly onRuntimeReady?: (
    runtime: WorkerRuntimeHandle,
    triggerControlledReload: (reason: string) => Promise<void>,
  ) => Awaitable<(() => void) | undefined>
  /** Optional handler invoked on `supervisor:dev-change` IPC notifications. */
  readonly onDevChange?: (message: SupervisorDevChangeIpcMessage) => void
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
  const webuiUrl = runtime.webui?.baseUrl ?? null
  const degradedServices = runtime.bootstrap.auditReport.failedItems.map((item) => item.fiberName)
  sendIpcMessageToParent({
    type: WorkerIpcMessageType.READY,
    pid: process.pid,
    webuiUrl,
    bootMs,
    degradedServices,
  })
  const webuiSuffix = webuiUrl !== null ? `，WebUI：${webuiUrl}` : ''
  writeStdout(
    `Elysia-AI Worker 已就绪（耗时 ${String(bootMs)}ms，配置：${configPath}${webuiSuffix}）`,
  )
}

function parseNonNegativeIntFlag(rawValue: string, flagName: string, maxValue?: number): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(`无效的 ${flagName} 参数："${rawValue}"`)
  }
  const parsed = Number(rawValue)
  if (maxValue !== undefined && parsed > maxValue) {
    throw new Error(
      `${flagName} 超出合法端口范围（${String(MIN_CLI_PORT)}-${String(maxValue)}）："${rawValue}"`,
    )
  }
  return parsed
}

interface MutableWorkerArgsState {
  configPath: string | undefined
  isSafeMode: boolean
  isStrictRequired: boolean
  auditGraceMs: number | undefined
  webuiHost: string | undefined
  webuiPort: number | undefined
  isSupervisorDisabled: boolean
}

function consumeWorkerArgToken(
  argv: readonly string[],
  index: number,
  state: MutableWorkerArgsState,
): number {
  const token = argv[index]
  if (token === undefined) return 0
  switch (token) {
    case '--config':
    case '-c':
      state.configPath = readNextFlagValue(argv, index, token)
      return 1
    case '--safe-mode':
      state.isSafeMode = true
      return 0
    case '--strict-required':
      state.isStrictRequired = true
      return 0
    case '--no-supervisor':
      state.isSupervisorDisabled = true
      return 0
    case '--audit-grace-ms':
      state.auditGraceMs = parseNonNegativeIntFlag(readNextFlagValue(argv, index, token), token)
      return 1
    case '--host':
      state.webuiHost = readNextFlagValue(argv, index, token)
      return 1
    case '--port':
      state.webuiPort = parseNonNegativeIntFlag(
        readNextFlagValue(argv, index, token),
        token,
        MAX_CLI_PORT,
      )
      return 1
    default:
      throw new Error(`未知启动选项："${token}"`)
  }
}

/**
 * Parse CLI flags accepted by `elysia start`, `elysia web`, `elysia dev`, and direct `bootstrap.ts` execution.
 *
 * @param argv - Command-line arguments excluding `node` and script path.
 * @returns Parsed {@link ParsedWorkerArgs}.
 */
export function parseWorkerArgs(argv: readonly string[]): ParsedWorkerArgs {
  const state: MutableWorkerArgsState = {
    configPath: undefined,
    isSafeMode: false,
    isStrictRequired: false,
    auditGraceMs: undefined,
    webuiHost: undefined,
    webuiPort: undefined,
    isSupervisorDisabled: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    index += consumeWorkerArgToken(argv, index, state)
  }
  return Object.freeze({
    configPath: state.configPath,
    isSafeMode: state.isSafeMode,
    isStrictRequired: state.isStrictRequired,
    auditGraceMs: state.auditGraceMs,
    ...(state.webuiHost !== undefined ? { webuiHost: state.webuiHost } : {}),
    ...(state.webuiPort !== undefined ? { webuiPort: state.webuiPort } : {}),
    ...(state.isSupervisorDisabled ? { isSupervisorDisabled: true } : {}),
  })
}

function resolveWebuiClientDistDir(explicitDir: string | undefined): string | undefined {
  if (explicitDir !== undefined) return path.resolve(explicitDir)
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const candidateDir = path.resolve(moduleDir, WORKSPACE_WEBUI_CLIENT_DIST_RELATIVE_PATH)
  return fs.existsSync(path.join(candidateDir, WEBUI_CLIENT_INDEX_FILENAME))
    ? candidateDir
    : undefined
}

async function mountDefaultControlPlane(
  kernel: KernelHandle,
  rootDir: string,
  options: WorkerBootstrapOptions | undefined,
): Promise<void> {
  const shouldMountWebui =
    options?.isWebuiEnabled ?? kernel.root.config.getSnapshot().data.webui.enabled
  if (!shouldMountWebui) return

  const webuiOptions: WebuiServiceOptions = {
    rootDir,
    host: options?.webuiHost,
    port: options?.webuiPort,
    shouldStartServer: true,
    clientDistDir: resolveWebuiClientDistDir(options?.webuiClientDistDir),
    logBuffer: kernel.logBuffer,
    redactor: kernel.redactor,
  }
  const fiber = kernel.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    WebuiServiceImpl as KernelPlugin<WebuiServiceOptions>,
    webuiOptions,
  )
  await Promise.resolve(fiber)
}

function createDatabaseCoordinator(
  rootDir: string,
  onKernelObserved: (kernel: KernelHandle) => void,
  onDatabaseMounted: (kernel: KernelHandle) => Promise<void>,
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
    try {
      await Promise.resolve(fiber)
      currentDbFiber = fiber
    } catch (error: unknown) {
      await fiber.dispose().catch(() => undefined)
      throw error
    }
  }

  const reload = async (kernel: KernelHandle): Promise<void> => {
    if (currentDbFiber !== null) {
      await currentDbFiber.dispose()
      currentDbFiber = null
    }
    if (!kernel.isShuttingDown()) {
      await mount(kernel)
      await onDatabaseMounted(kernel)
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
    webui: WEBUI_SERVICE_KEY,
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

function createDefaultBusinessCoreEnsurer(
  rootDir: string,
): (kernel: KernelHandle) => Promise<void> {
  let hasMountedDefaultBusinessCore = false
  return async (kernel: KernelHandle): Promise<void> => {
    if (hasMountedDefaultBusinessCore || kernel.root.get(DB_SERVICE_KEY, true) === undefined) return
    await mountDefaultBusinessCore(kernel, rootDir)
    hasMountedDefaultBusinessCore = true
  }
}

function createBootstrapPhaseHooks(
  rootDir: string,
  options: WorkerBootstrapOptions | undefined,
  setActiveKernel: (kernel: KernelHandle) => void,
  dbCoordinator: {
    readonly mount: (kernel: KernelHandle) => Promise<void>
  },
  ensureBusinessCore: (kernel: KernelHandle) => Promise<void>,
) {
  return {
    mountControlPlane: async (kernel: KernelHandle): Promise<void> => {
      setActiveKernel(kernel)
      await mountDefaultControlPlane(kernel, rootDir, options)
      await options?.mountControlPlane?.(kernel)
    },
    mountDatabase: dbCoordinator.mount,
    mountBusinessCore: async (kernel: KernelHandle): Promise<void> => {
      await ensureBusinessCore(kernel)
      await options?.mountBusinessCore?.(kernel)
    },
  }
}

/**
 * Orchestrate Worker cold start (`P0_KERNEL -> P1_CONFIG -> P2_CONTROL_PLANE -> P3_DATABASE -> P4_BUSINESS`):
 * loads JSONC configuration and secrets, mounts the database-independent P2 WebUI control plane
 * (`ctx.webui` in `RootChildGroup.CONTROL_PLANE`), mounts `ctx.db` (executing all 12 core table
 * migrations), assembles the P4 business core (`protocol -> runtime services -> llm + agent -> fusion`),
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
  const setActiveKernel = (kernel: KernelHandle): void => {
    activeKernel = kernel
  }
  const ensureBusinessCore = createDefaultBusinessCoreEnsurer(rootDir)
  const dbCoordinator = createDatabaseCoordinator(rootDir, setActiveKernel, ensureBusinessCore)
  const phaseHooks = createBootstrapPhaseHooks(
    rootDir,
    options,
    setActiveKernel,
    dbCoordinator,
    ensureBusinessCore,
  )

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
    ...phaseHooks,
    auditGraceMs: options?.auditGraceMs,
    shouldFailOnRequired: options?.isStrictRequired,
    onStageTransition: options?.onStageTransition,
  })

  await ensureDatabaseAvailableOrThrow(bootstrap, options?.isSafeMode ?? false)
  return buildWorkerRuntimeHandle(bootstrap)
}

function routeWorkerIpcMessage(
  message: unknown,
  onShutdown: (source: string) => void,
  onDevChange: ((message: SupervisorDevChangeIpcMessage) => void) | undefined,
): void {
  if (!isSupervisorIpcMessage(message)) return
  if (message.type === SupervisorIpcMessageType.PING) {
    sendIpcMessageToParent(createWorkerPongMessage(message.ts))
    return
  }
  if (message.type === SupervisorIpcMessageType.SHUTDOWN) {
    onShutdown(SupervisorIpcMessageType.SHUTDOWN)
    return
  }
  onDevChange?.(message)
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

  const handleSignal = (signal: NodeJS.Signals): void => triggerGracefulShutdown(signal)
  const handleIpcMessage = (message: unknown): void =>
    routeWorkerIpcMessage(message, triggerGracefulShutdown, options?.onDevChange)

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
  processOptions: RunWorkerProcessOptions | undefined,
  onControlledReload: (runtime: WorkerRuntimeHandle, reason: string) => Promise<void>,
  writeStderr: (line: string) => void,
): Promise<WorkerRuntimeHandle | null> {
  let runtime: WorkerRuntimeHandle | undefined
  try {
    runtime = await startWorkerBootstrap({
      configPath,
      auditGraceMs: parsedArgs.auditGraceMs,
      isSafeMode: parsedArgs.isSafeMode,
      isStrictRequired: parsedArgs.isStrictRequired,
      isWebuiEnabled: processOptions?.isWebuiEnabled,
      webuiHost: parsedArgs.webuiHost,
      webuiPort: parsedArgs.webuiPort,
      shouldWatchConfig: processOptions?.shouldWatchConfig,
      logDestination: processOptions?.logDestination,
      onControlledReloadRequested: async () => {
        if (runtime !== undefined) await onControlledReload(runtime, 'L2 configuration reload')
      },
    })
    return runtime
  } catch (error: unknown) {
    const message = formatCliError(error)
    sendIpcMessageToParent({
      type: WorkerIpcMessageType.FATAL_SUMMARY,
      code: FATAL_STARTUP_CODE,
      message,
    })
    writeStderr(`启动失败：${message}`)
    return null
  }
}

async function executeControlledReloadShutdown(
  liveRuntime: WorkerRuntimeHandle,
  reason: string,
  detachReadyHook: (() => void) | undefined,
  detachHandlers: (() => void) | undefined,
): Promise<ExitCode> {
  sendIpcMessageToParent({ type: WorkerIpcMessageType.REQUEST_RELOAD, reason, tier: 'L2' })
  detachReadyHook?.()
  const report = await liveRuntime.shutdown({
    reason: ShutdownReason.L2_RESTART,
    exitCode: ExitCode.CONTROLLED_RELOAD,
  })
  detachHandlers?.()
  return toSafeExitCode(report.exitCode)
}

/**
 * Run the Worker lifecycle until a shutdown signal (`SIGINT` / `SIGTERM` / IPC)
 * or L2 reload request completes 6-step graceful shutdown.
 *
 * @param argv - Command-line flags forwarded to {@link parseWorkerArgs}.
 * @param options - Working directory, optional dev hooks, and output writers.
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
  let detachReadyHook: (() => void) | undefined
  const onReload = async (liveRuntime: WorkerRuntimeHandle, reason: string): Promise<void> => {
    resolveExit(
      await executeControlledReloadShutdown(liveRuntime, reason, detachReadyHook, detachHandlers),
    )
  }

  const runtime = await startWorkerForProcess(
    configPath,
    parsedArgs,
    options,
    onReload,
    writeStderr,
  )
  if (runtime === null) return ExitCode.FATAL_STARTUP

  detachHandlers = attachProcessShutdownHandlers(runtime, {
    onDevChange: options?.onDevChange,
    onShutdownComplete(report) {
      detachReadyHook?.()
      resolveExit(toSafeExitCode(report.exitCode))
    },
  })
  detachReadyHook = await options?.onRuntimeReady?.(runtime, (reason) => onReload(runtime, reason))
  notifyWorkerReady(runtime, configPath, startedAtMs, writeStdout)
  return exitPromise
}

if (isDirectModuleExecution(import.meta.url, BOOTSTRAP_ENTRY_BASENAMES)) {
  void runWorkerProcess(process.argv.slice(CLI_ARG_OFFSET)).then((exitCode) => {
    process.exitCode = exitCode
  })
}
