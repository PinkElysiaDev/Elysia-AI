import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentEventName,
  type AgentLoopConfig,
  AgentService,
  type AgentServiceOptions,
  createSandboxBackend,
  LlmService,
  type LlmServiceOptions,
  SandboxMode,
  type SandboxPolicy,
} from '@elysia-ai/agent'
import {
  type AdminApprovalTarget,
  type AdminApprovalTargetResolver,
  type BotAgentFusionConfigInput,
  BotAgentFusionService,
  type BotAgentFusionServiceOptions,
} from '@elysia-ai/bot-agent'
import { AgentSessionStatus, DatabaseService } from '@elysia-ai/database'
import {
  type Awaitable,
  type BootstrapResult,
  bootstrapKernel,
  type ConfigService,
  createSecretRedactor,
  definePlugin,
  type ElysiaRootConfig,
  type FiberHandle,
  isPlainRecord,
  type KernelHandle,
  type KernelPlugin,
  type LoaderService,
  type LogDestinationStream,
  type LogLevel,
  RootChildGroup,
  type SecretRedactor,
  type ShutdownOptions,
  ShutdownReason,
  type ShutdownReport,
  type StartupStage,
  shutdownKernel,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import { type ChannelTarget, LoginStatus, ProtocolService } from '@elysia-ai/protocol'
import {
  type AdminIdentityRecord,
  type CommandService,
  CommandServiceImpl,
  type FilterService,
  FilterServiceImpl,
  handled,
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

const CONFIG_SERVICE_KEY = 'config' as const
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
const PROCESS_UNCAUGHT_EXCEPTION_EVENT = 'uncaughtException' as const
const PROCESS_UNHANDLED_REJECTION_EVENT = 'unhandledRejection' as const
const FATAL_EXIT_FORCE_TIMEOUT_MS = 3_000
const L2_RESTART_DEFER_MS = 20
const DEFAULT_L2_RESTART_REASON = 'L2 configuration reload'
const SHUTDOWN_NOTICE_KIND_RESTARTING = 'restarting' as const
const SHUTDOWN_NOTICE_KIND_SHUTTING_DOWN = 'shutting_down' as const
const SHUTDOWN_DRAIN_CANCEL_REASON = 'graceful_shutdown_drain'
const INBOUND_SHUTDOWN_GATE_ORDER = -1_000
const INBOUND_SHUTDOWN_GATE_NAME = 'cli:shutdown-inbound-gate'
const SHUTDOWN_DRAIN_GATE_PLUGIN_NAME = 'cli:shutdown-drain-gate'
const DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS = 8_000
const DEFAULT_FALLBACK_HARD_TIMEOUT_MS = 15_000
const TEST_NODE_ENV = 'test' as const
const CLI_ARG_OFFSET = 2
const MIN_CLI_PORT = 0
const MAX_CLI_PORT = 65_535
const NON_NEGATIVE_INT_PATTERN = /^\d+$/
const INLINE_KEY_VALUE_SECRET_PATTERN =
  /\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"<>]+)/gi
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g
const BOOTSTRAP_ENTRY_BASENAMES: ReadonlySet<string> = new Set(['bootstrap.ts', 'bootstrap.js'])
const WEBUI_CLIENT_PACKAGE_NAME = '@elysia-ai/webui-client'
const WEBUI_CLIENT_INDEX_FILENAME = 'index.html'
const WORKSPACE_WEBUI_CLIENT_DIST_RELATIVE_PATH = '../../../packages/webui-client/dist'
const AGENT_LOOP_NON_NEG_INT_KEYS = [
  'maxAutoContinuations',
  'maxReactiveCompactsPerTurn',
  'maxStopHookRetries',
  'llmTransientMaxRetries',
] as const
const AGENT_LOOP_POS_INT_KEYS = [
  'llmRequestTimeoutMs',
  'maxQueuedSessions',
  'shutdownGraceMs',
] as const
const AGENT_DIRECT_SUBCONFIG_ALIASES: readonly (readonly [string, string])[] = [
  ['skillsConfig', 'skills'],
  ['mcpConfig', 'mcp'],
]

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
  /** Whether human-readable pretty terminal formatting is enabled (default `true` for `elysia dev`). */
  readonly prettyLogs?: boolean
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
  /** Optional callback invoked when an L2 config change or WebUI operator requests controlled reload (`51`). */
  readonly onControlledReloadRequested?: (reason?: string) => Promise<void> | void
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
  /** Whether human-readable pretty terminal formatting is enabled. */
  readonly prettyLogs?: boolean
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
  /**
   * Whether uncaught process errors should call `process.exit(1)` after controlled shutdown
   * (defaults to `true` in production Worker processes and `false` under Vitest / `NODE_ENV=test`).
   */
  readonly shouldExitOnFatalError?: boolean
}

/**
 * Origin process event handled by {@link attachProcessErrorHandlers}.
 */
export type ProcessFatalErrorSource =
  | typeof PROCESS_UNCAUGHT_EXCEPTION_EVENT
  | typeof PROCESS_UNHANDLED_REJECTION_EVENT

/**
 * Redacted fatal error summary passed to {@link ProcessErrorGuardOptions.onFatalError}.
 */
export interface ProcessFatalErrorEvent {
  /** Process event (`'uncaughtException'` or `'unhandledRejection'`). */
  readonly source: ProcessFatalErrorSource
  /** Secret-redacted summary text safe for logs and stderr. */
  readonly redactedMessage: string
  /** Deep-redacted structured error payload safe for logging. */
  readonly redactedError: unknown
}

/**
 * Options configuring {@link attachProcessErrorHandlers}.
 */
export interface ProcessErrorGuardOptions {
  /** Callback returning the active {@link KernelHandle} once booted, or `null` beforehand. */
  readonly getKernel: () => KernelHandle | null
  /** Optional fallback {@link SecretRedactor} used before a kernel instance exists. */
  readonly fallbackRedactor?: SecretRedactor
  /** Optional stderr writer used when kernel logging is unavailable or throws. */
  readonly writeStderr?: (line: string) => void
  /** Optional single-shot callback invoked after fatal logging to trigger controlled exit. */
  readonly onFatalError?: (event: ProcessFatalErrorEvent) => void
}

/**
 * Single core business service plugin and configuration specification assembled for P4 mount.
 */
export interface BusinessServiceMountSpec {
  /** Cordis service plugin constructor or definition mounted under `RootChildGroup.BUSINESS`. */
  readonly plugin: KernelPlugin<Record<string, unknown>>
  /** Optional validated configuration payload injected into the mounted service. */
  readonly config?: Record<string, unknown>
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
  try {
    const resolvedEntryPath = fileURLToPath(import.meta.resolve(WEBUI_CLIENT_PACKAGE_NAME))
    const packageDistDir = path.dirname(resolvedEntryPath)
    if (fs.existsSync(path.join(packageDistDir, WEBUI_CLIENT_INDEX_FILENAME))) {
      return packageDistDir
    }
  } catch {
    // Package export unresolvable from current module location; fall back to monorepo layout.
  }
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
  onRequestL2Restart: (reason?: string) => Promise<void>,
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
    onRequestL2Restart: (reason: string) => {
      // Defer slightly so an in-flight HTTP RPC response can flush before shutdown tears down sockets.
      const timer = setTimeout(() => {
        void onRequestL2Restart(reason).catch((error: unknown) => {
          kernel.root
            .logger(WORKER_LOGGER_SCOPE)
            .error({ err: error, reason }, 'failed to execute requested L2 restart')
        })
      }, L2_RESTART_DEFER_MS)
      timer.unref?.()
    },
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

function readNestedRecord(
  source: object | undefined,
  key: string,
): Readonly<Record<string, unknown>> | undefined {
  if (source === undefined) return undefined
  const candidate: unknown = Reflect.get(source, key)
  return isPlainRecord(candidate) ? candidate : undefined
}

function readOptionalFiniteNumber(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const value = source?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readOptionalNonNegativeInt(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const value = readOptionalFiniteNumber(source, key)
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined
}

function readOptionalPositiveInt(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const value = readOptionalNonNegativeInt(source, key)
  return value !== undefined && value >= 1 ? value : undefined
}

function readOptionalBoolean(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): boolean | undefined {
  const value = source?.[key]
  return typeof value === 'boolean' ? value : undefined
}

function readOptionalNonEmptyString(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = source?.[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function readOptionalStringArray(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly string[] | undefined {
  const value = source?.[key]
  if (!Array.isArray(value)) return undefined
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length === value.length ? strings : undefined
}

function readOptionalStringArrayMap(
  source: Readonly<Record<string, unknown>> | undefined,
  key: string,
): Readonly<Record<string, readonly string[]>> | undefined {
  const record = readNestedRecord(source, key)
  if (record === undefined) return undefined
  const output: Record<string, readonly string[]> = {}
  for (const [entryKey, rawList] of Object.entries(record)) {
    if (!Array.isArray(rawList) || !rawList.every((item) => typeof item === 'string')) {
      continue
    }
    output[entryKey] = rawList
  }
  return Object.keys(output).length > 0 ? output : undefined
}

function parseSandboxMode(raw: unknown): SandboxMode | undefined {
  if (
    raw === SandboxMode.OFF ||
    raw === SandboxMode.READ_ONLY ||
    raw === SandboxMode.WORKSPACE_WRITE
  ) {
    return raw
  }
  return undefined
}

function setDefinedProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) {
    target[key] = value
  }
}

function buildLlmServiceOptions(snapshot: ElysiaRootConfig): LlmServiceOptions {
  const agentRecord = readNestedRecord(snapshot, 'agent')
  const llmSection = readNestedRecord(snapshot, 'llm') ?? readNestedRecord(agentRecord, 'llm')
  const loopSection = readNestedRecord(agentRecord, 'loop')
  const options: Record<string, unknown> = {}

  setDefinedProperty(
    options,
    'defaultMaxRetries',
    readOptionalNonNegativeInt(llmSection, 'defaultMaxRetries') ??
      readOptionalNonNegativeInt(agentRecord, 'llmTransientMaxRetries') ??
      readOptionalNonNegativeInt(loopSection, 'llmTransientMaxRetries'),
  )
  setDefinedProperty(
    options,
    'retryBaseDelayMs',
    readOptionalPositiveInt(llmSection, 'retryBaseDelayMs') ??
      readOptionalPositiveInt(agentRecord, 'retryBaseDelayMs'),
  )
  setDefinedProperty(
    options,
    'maxRetryDelayMs',
    readOptionalPositiveInt(llmSection, 'maxRetryDelayMs') ??
      readOptionalPositiveInt(agentRecord, 'maxRetryDelayMs'),
  )
  setDefinedProperty(
    options,
    'retryJitterRatio',
    readOptionalFiniteNumber(llmSection, 'retryJitterRatio') ??
      readOptionalFiniteNumber(agentRecord, 'retryJitterRatio'),
  )
  setDefinedProperty(
    options,
    'defaultFallbackModels',
    readOptionalStringArray(llmSection, 'defaultFallbackModels') ??
      readOptionalStringArray(agentRecord, 'defaultFallbackModels'),
  )
  setDefinedProperty(
    options,
    'fallbackModelsByModel',
    readOptionalStringArrayMap(llmSection, 'fallbackModelsByModel') ??
      readOptionalStringArrayMap(agentRecord, 'fallbackModelsByModel'),
  )
  return options as LlmServiceOptions
}

function assignOptionalAgentLoopFields(
  target: Record<string, unknown>,
  loopSection: Readonly<Record<string, unknown>> | undefined,
  agentRecord: Readonly<Record<string, unknown>> | undefined,
  toolsSecurity: Readonly<Record<string, unknown>> | undefined,
): void {
  for (const key of AGENT_LOOP_NON_NEG_INT_KEYS) {
    setDefinedProperty(
      target,
      key,
      readOptionalNonNegativeInt(loopSection, key) ?? readOptionalNonNegativeInt(agentRecord, key),
    )
  }
  for (const key of AGENT_LOOP_POS_INT_KEYS) {
    setDefinedProperty(
      target,
      key,
      readOptionalPositiveInt(loopSection, key) ?? readOptionalPositiveInt(agentRecord, key),
    )
  }
  setDefinedProperty(
    target,
    'enableStreamingToolPrefetch',
    readOptionalBoolean(loopSection, 'enableStreamingToolPrefetch') ??
      readOptionalBoolean(agentRecord, 'enableStreamingToolPrefetch'),
  )
  setDefinedProperty(
    target,
    'reactiveCompactMinReclaimRatio',
    readOptionalFiniteNumber(loopSection, 'reactiveCompactMinReclaimRatio') ??
      readOptionalFiniteNumber(agentRecord, 'reactiveCompactMinReclaimRatio'),
  )
  setDefinedProperty(
    target,
    'defaultToolTimeoutMs',
    readOptionalPositiveInt(toolsSecurity, 'defaultToolTimeoutMs') ??
      readOptionalPositiveInt(loopSection, 'defaultToolTimeoutMs') ??
      readOptionalPositiveInt(agentRecord, 'defaultToolTimeoutMs'),
  )
  setDefinedProperty(
    target,
    'maxParallelToolsPerStep',
    readOptionalPositiveInt(toolsSecurity, 'maxParallelToolsPerStep') ??
      readOptionalPositiveInt(loopSection, 'maxParallelToolsPerStep') ??
      readOptionalPositiveInt(agentRecord, 'maxParallelToolsPerStep'),
  )
}

function buildAgentLoopConfig(
  kernel: KernelHandle,
  snapshot: ElysiaRootConfig,
  agentRecord: Readonly<Record<string, unknown>> | undefined,
  toolsSecurity: Readonly<Record<string, unknown>> | undefined,
): Partial<AgentLoopConfig> {
  const loopSection = readNestedRecord(agentRecord, 'loop')
  const loopConfig: Record<string, unknown> = {}
  const readLiveAgent = (): ElysiaRootConfig['agent'] => {
    const liveConfig = kernel.root.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
    return liveConfig !== undefined ? liveConfig.getSnapshot().data.agent : snapshot.agent
  }

  // Enumerable getters keep snapshot.agent fields wired while preserving L0_HOT_READ updates.
  Object.defineProperties(loopConfig, {
    defaultModel: { enumerable: true, get: () => readLiveAgent().defaultModel },
    defaultTemperature: { enumerable: true, get: () => readLiveAgent().defaultTemperature },
    maxStepsPerTurn: { enumerable: true, get: () => readLiveAgent().maxStepsPerTurn },
    maxConcurrentTurns: { enumerable: true, get: () => readLiveAgent().maxConcurrentTurns },
  })
  assignOptionalAgentLoopFields(loopConfig, loopSection, agentRecord, toolsSecurity)
  return loopConfig as Partial<AgentLoopConfig>
}

interface ParsedSandboxConfig {
  readonly policy: SandboxPolicy
  readonly envAllowlist?: readonly string[]
  readonly isStrictKernelIsolationRequired?: boolean
}

function buildParsedSandboxConfig(
  mode: SandboxMode,
  sandboxRecord: Readonly<Record<string, unknown>> | undefined,
  rootDir: string,
): ParsedSandboxConfig {
  const workspaceRoot = readOptionalNonEmptyString(sandboxRecord, 'workspaceRoot') ?? rootDir
  const isNetworkAllowed =
    readOptionalBoolean(sandboxRecord, 'isNetworkAllowed') ??
    readOptionalBoolean(sandboxRecord, 'allowNetwork')
  const isEscalationApprovalAllowed =
    readOptionalBoolean(sandboxRecord, 'isEscalationApprovalAllowed') ??
    readOptionalBoolean(sandboxRecord, 'allowEscalationApproval')
  const deniedPaths = readOptionalStringArray(sandboxRecord, 'deniedPaths')
  const policy: SandboxPolicy = {
    mode,
    workspaceRoot,
    ...(isNetworkAllowed !== undefined ? { isNetworkAllowed } : {}),
    ...(isEscalationApprovalAllowed !== undefined ? { isEscalationApprovalAllowed } : {}),
    ...(deniedPaths !== undefined ? { deniedPaths } : {}),
  }
  return {
    policy,
    envAllowlist: readOptionalStringArray(sandboxRecord, 'envAllowlist'),
    isStrictKernelIsolationRequired: readOptionalBoolean(
      sandboxRecord,
      'isStrictKernelIsolationRequired',
    ),
  }
}

async function resolveAgentSandboxOptions(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
  toolsSecurity: Readonly<Record<string, unknown>> | undefined,
  rootDir: string,
): Promise<Pick<AgentServiceOptions, 'sandboxMode' | 'sandboxPolicy' | 'sandboxBackend'>> {
  const rawSandbox: unknown =
    (toolsSecurity !== undefined ? Reflect.get(toolsSecurity, 'sandbox') : undefined) ??
    (agentRecord !== undefined ? Reflect.get(agentRecord, 'sandbox') : undefined)
  if (rawSandbox === undefined) return {}

  const sandboxRecord = isPlainRecord(rawSandbox) ? rawSandbox : undefined
  const mode =
    typeof rawSandbox === 'string'
      ? parseSandboxMode(rawSandbox)
      : parseSandboxMode(sandboxRecord?.mode)
  if (mode === undefined || mode === SandboxMode.OFF) {
    return mode === SandboxMode.OFF ? { sandboxMode: SandboxMode.OFF } : {}
  }

  const parsed = buildParsedSandboxConfig(mode, sandboxRecord, rootDir)
  const sandboxBackend = await createSandboxBackend({
    mode,
    workspaceRoot: parsed.policy.workspaceRoot,
    isNetworkAllowed: parsed.policy.isNetworkAllowed,
    deniedPaths: parsed.policy.deniedPaths,
    envAllowlist: parsed.envAllowlist,
    isStrictKernelIsolationRequired: parsed.isStrictKernelIsolationRequired,
  })
  return { sandboxMode: mode, sandboxPolicy: parsed.policy, sandboxBackend }
}

function nonEmptyRecordOrUndefined(
  record: Record<string, unknown>,
): Readonly<Record<string, unknown>> | undefined {
  return Object.keys(record).length > 0 ? record : undefined
}

function buildSpillSubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const explicit =
    readNestedRecord(agentRecord, 'spillConfig') ?? readNestedRecord(agentRecord, 'spill')
  if (explicit !== undefined) return explicit
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(
    mapped,
    'spillThresholdBytes',
    readOptionalPositiveInt(agentRecord, 'spillThresholdBytes'),
  )
  setDefinedProperty(
    mapped,
    'spillPreviewChars',
    readOptionalPositiveInt(agentRecord, 'spillPreviewChars'),
  )
  return nonEmptyRecordOrUndefined(mapped)
}

function buildMicrocompactSection(
  rawMicrocompact: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (rawMicrocompact === undefined) return undefined
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(mapped, 'enabled', readOptionalBoolean(rawMicrocompact, 'enabled'))
  setDefinedProperty(
    mapped,
    'keepRecentToolResults',
    readOptionalNonNegativeInt(rawMicrocompact, 'keepRecentToolResults'),
  )
  setDefinedProperty(
    mapped,
    'inlineCharLimit',
    readOptionalPositiveInt(rawMicrocompact, 'inlineCharLimit'),
  )
  return nonEmptyRecordOrUndefined(mapped)
}

function buildAutoCompactSection(
  rawCompaction: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (rawCompaction === undefined) return undefined
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(
    mapped,
    'autoCompactRatio',
    readOptionalFiniteNumber(rawCompaction, 'autoCompactRatio'),
  )
  setDefinedProperty(
    mapped,
    'keepTailTurns',
    readOptionalNonNegativeInt(rawCompaction, 'keepTailTurns'),
  )
  setDefinedProperty(
    mapped,
    'summaryModelId',
    readOptionalNonEmptyString(rawCompaction, 'summaryModelId'),
  )
  return nonEmptyRecordOrUndefined(mapped)
}

function buildCompactionSubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const explicit = readNestedRecord(agentRecord, 'compactionConfig')
  if (explicit !== undefined) return explicit

  const rawCompaction = readNestedRecord(agentRecord, 'compaction')
  const rawMicrocompact = readNestedRecord(agentRecord, 'microcompact')
  const isNestedCompaction =
    rawCompaction !== undefined &&
    ('microcompact' in rawCompaction ||
      'autoCompact' in rawCompaction ||
      'reactiveCompact' in rawCompaction)
  if (isNestedCompaction) {
    if (rawMicrocompact !== undefined && !('microcompact' in rawCompaction)) {
      return { ...rawCompaction, microcompact: buildMicrocompactSection(rawMicrocompact) }
    }
    return rawCompaction
  }

  const mapped: Record<string, unknown> = {}
  setDefinedProperty(mapped, 'microcompact', buildMicrocompactSection(rawMicrocompact))
  setDefinedProperty(mapped, 'autoCompact', buildAutoCompactSection(rawCompaction))
  return nonEmptyRecordOrUndefined(mapped)
}

function buildMemorySubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const rawMemory =
    readNestedRecord(agentRecord, 'memoryConfig') ?? readNestedRecord(agentRecord, 'memory')
  if (rawMemory === undefined) return undefined
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(mapped, 'recallMaxItems', readOptionalPositiveInt(rawMemory, 'recallMaxItems'))
  setDefinedProperty(
    mapped,
    'recallTokenBudget',
    readOptionalPositiveInt(rawMemory, 'recallTokenBudget'),
  )
  return nonEmptyRecordOrUndefined(mapped)
}

function buildExtractionSubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const explicit =
    readNestedRecord(agentRecord, 'extractionConfig') ?? readNestedRecord(agentRecord, 'extraction')
  if (explicit !== undefined) return explicit
  const coalesceMs = readOptionalPositiveInt(
    readNestedRecord(agentRecord, 'memory'),
    'extractionCoalesceMs',
  )
  return coalesceMs !== undefined ? { coalesceMs } : undefined
}

function buildDreamSubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const explicit =
    readNestedRecord(agentRecord, 'dreamConfig') ?? readNestedRecord(agentRecord, 'dream')
  if (explicit !== undefined) return explicit
  const dreamTriggerCount = readOptionalPositiveInt(
    readNestedRecord(agentRecord, 'memory'),
    'dreamTriggerCount',
  )
  return dreamTriggerCount !== undefined ? { dreamTriggerCount } : undefined
}

function buildSubagentsSubconfig(
  agentRecord: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const raw =
    readNestedRecord(agentRecord, 'subagentsConfig') ?? readNestedRecord(agentRecord, 'subagents')
  if (raw === undefined) return undefined
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(
    mapped,
    'isEnabled',
    readOptionalBoolean(raw, 'isEnabled') ?? readOptionalBoolean(raw, 'enabled'),
  )
  setDefinedProperty(mapped, 'profileRoots', readOptionalStringArray(raw, 'profileRoots'))
  setDefinedProperty(
    mapped,
    'maxConcurrentSubagents',
    readOptionalPositiveInt(raw, 'maxConcurrentSubagents') ??
      readOptionalPositiveInt(raw, 'maxConcurrent'),
  )
  setDefinedProperty(
    mapped,
    'maxSubagentDepth',
    readOptionalNonNegativeInt(raw, 'maxSubagentDepth') ??
      readOptionalNonNegativeInt(raw, 'maxDepth'),
  )
  setDefinedProperty(mapped, 'defaultMaxSteps', readOptionalPositiveInt(raw, 'defaultMaxSteps'))
  setDefinedProperty(mapped, 'shutdownGraceMs', readOptionalPositiveInt(raw, 'shutdownGraceMs'))
  return nonEmptyRecordOrUndefined(mapped)
}

function assignOptionalAgentSubconfigs(
  target: Record<string, unknown>,
  agentRecord: Readonly<Record<string, unknown>> | undefined,
  toolsSecurity: Readonly<Record<string, unknown>> | undefined,
): void {
  setDefinedProperty(target, 'spillConfig', buildSpillSubconfig(agentRecord))
  setDefinedProperty(target, 'compactionConfig', buildCompactionSubconfig(agentRecord))
  setDefinedProperty(target, 'memoryConfig', buildMemorySubconfig(agentRecord))
  setDefinedProperty(target, 'extractionConfig', buildExtractionSubconfig(agentRecord))
  setDefinedProperty(target, 'dreamConfig', buildDreamSubconfig(agentRecord))
  setDefinedProperty(target, 'subagentsConfig', buildSubagentsSubconfig(agentRecord))
  for (const [optionKey, shortKey] of AGENT_DIRECT_SUBCONFIG_ALIASES) {
    setDefinedProperty(
      target,
      optionKey,
      readNestedRecord(agentRecord, optionKey) ?? readNestedRecord(agentRecord, shortKey),
    )
  }
  const eagerToolSoftLimit =
    readOptionalPositiveInt(toolsSecurity, 'eagerToolSoftLimit') ??
    readOptionalPositiveInt(agentRecord, 'eagerToolSoftLimit')
  if (eagerToolSoftLimit !== undefined) {
    target.toolSearch = { eagerToolSoftLimit }
  }
}

async function buildAgentServiceOptions(
  kernel: KernelHandle,
  snapshot: ElysiaRootConfig,
  rootDir: string,
): Promise<AgentServiceOptions> {
  const agentRecord = readNestedRecord(snapshot, 'agent')
  const toolsSecurity =
    readNestedRecord(agentRecord, 'toolsSecurity') ?? readNestedRecord(snapshot, 'toolsSecurity')
  const sandboxOptions = await resolveAgentSandboxOptions(agentRecord, toolsSecurity, rootDir)

  const options: Record<string, unknown> = {
    workspaceRoot: rootDir,
    redactor: kernel.redactor,
    loopConfig: buildAgentLoopConfig(kernel, snapshot, agentRecord, toolsSecurity),
    approvalTimeoutMs:
      readOptionalPositiveInt(toolsSecurity, 'approvalTimeoutMs') ??
      snapshot.agent.approvalTimeoutMs,
    ...sandboxOptions,
  }
  setDefinedProperty(
    options,
    'approvalSweepIntervalMs',
    readOptionalPositiveInt(toolsSecurity, 'approvalSweepIntervalMs') ??
      readOptionalPositiveInt(agentRecord, 'approvalSweepIntervalMs'),
  )
  setDefinedProperty(
    options,
    'isAutoApproveLowRiskReadOnly',
    readOptionalBoolean(toolsSecurity, 'autoApproveLowRiskReadOnly') ??
      readOptionalBoolean(agentRecord, 'autoApproveLowRiskReadOnly'),
  )
  assignOptionalAgentSubconfigs(options, agentRecord, toolsSecurity)
  return options as AgentServiceOptions
}

const DEFAULT_ADMIN_APPROVAL_MIN_RANK = 100

function resolveAdminMinimumRank(permissions: PermissionService | undefined): number {
  if (permissions === undefined || typeof permissions.listLevels !== 'function') {
    return DEFAULT_ADMIN_APPROVAL_MIN_RANK
  }
  let minAdminRank: number | undefined
  for (const level of permissions.listLevels()) {
    if (level.tierAlias === 'admin' || level.tierAlias === 'owner') {
      minAdminRank = minAdminRank === undefined ? level.rank : Math.min(minAdminRank, level.rank)
    }
  }
  return minAdminRank ?? DEFAULT_ADMIN_APPROVAL_MIN_RANK
}

function selectPreferredAdminTarget(
  identities: readonly AdminIdentityRecord[],
  onlineBotIdsByPlatform: ReadonlyMap<string, readonly string[]>,
  originTarget: ChannelTarget | null,
): AdminApprovalTarget | null {
  const ordered =
    originTarget !== null
      ? [
          ...identities.filter((item) => item.platform === originTarget.platform),
          ...identities.filter((item) => item.platform !== originTarget.platform),
        ]
      : identities

  for (const identity of ordered) {
    const botIds = onlineBotIdsByPlatform.get(identity.platform)
    if (botIds === undefined || botIds.length === 0) continue
    const preferredBotId =
      originTarget !== null &&
      originTarget.platform === identity.platform &&
      botIds.includes(originTarget.botId)
        ? originTarget.botId
        : botIds[0]
    if (preferredBotId === undefined) continue
    return Object.freeze({
      adminUserId: identity.userId,
      target: Object.freeze({
        platform: identity.platform,
        botId: preferredBotId,
        channelId: identity.platformUid,
        isDirect: true,
      }),
    })
  }
  return null
}

function createAdminApprovalTargetResolver(kernel: KernelHandle): AdminApprovalTargetResolver {
  return async (_event, originTarget) => {
    const identitySvc = readOptionalService<IdentityService>(kernel, IDENTITY_SERVICE_KEY)
    const protocolSvc = readOptionalService<ProtocolService>(kernel, PROTOCOL_SERVICE_KEY)
    const permissionsSvc = readOptionalService<PermissionService>(kernel, PERMISSIONS_SERVICE_KEY)
    if (identitySvc === undefined || protocolSvc === undefined) return Object.freeze([])

    const onlineBots = protocolSvc.listBots({ status: LoginStatus.ONLINE })
    if (onlineBots.length === 0) return Object.freeze([])

    const onlineBotIdsByPlatform = new Map<string, string[]>()
    for (const bot of onlineBots) {
      const list = onlineBotIdsByPlatform.get(bot.platform) ?? []
      list.push(bot.botId)
      onlineBotIdsByPlatform.set(bot.platform, list)
    }

    const minRank = resolveAdminMinimumRank(permissionsSvc)
    const adminIdentities = await identitySvc.listAdminIdentities(minRank)
    const identitiesByUser = new Map<string, AdminIdentityRecord[]>()
    for (const record of adminIdentities) {
      const list = identitiesByUser.get(record.userId) ?? []
      list.push(record)
      identitiesByUser.set(record.userId, list)
    }

    const targets: AdminApprovalTarget[] = []
    for (const userIdentities of identitiesByUser.values()) {
      const selected = selectPreferredAdminTarget(
        userIdentities,
        onlineBotIdsByPlatform,
        originTarget,
      )
      if (selected !== null) targets.push(selected)
    }
    return Object.freeze(targets)
  }
}

function buildFusionServiceOptions(
  kernel: KernelHandle,
  snapshot: ElysiaRootConfig,
): BotAgentFusionServiceOptions {
  const agentRecord = readNestedRecord(snapshot, 'agent')
  const fusionSection =
    readNestedRecord(snapshot, 'fusion') ?? readNestedRecord(agentRecord, 'fusion')
  return {
    redactor: kernel.redactor,
    resolveAdminTargets: createAdminApprovalTargetResolver(kernel),
    ...(fusionSection !== undefined ? { config: fusionSection as BotAgentFusionConfigInput } : {}),
  }
}

/**
 * Assemble the ordered P4 business-core service mount plan with production configuration
 * snapshot fields, optional OS sandbox backend, and the shared {@link KernelHandle.redactor}.
 *
 * @param kernel - Booted L0 kernel handle with `ctx.config` active.
 * @param rootDir - Resolved workspace/deployment root directory.
 * @returns Ordered list of {@link BusinessServiceMountSpec} entries ready for `mountRootChild`.
 */
export async function buildCoreBusinessMountPlan(
  kernel: KernelHandle,
  rootDir: string,
): Promise<readonly BusinessServiceMountSpec[]> {
  const snapshot = kernel.root.config.getSnapshot().data
  const llmOptions = buildLlmServiceOptions(snapshot)
  const agentOptions = await buildAgentServiceOptions(kernel, snapshot, rootDir)
  const fusionOptions = buildFusionServiceOptions(kernel, snapshot)

  return [
    { plugin: ProtocolService as KernelPlugin<Record<string, unknown>> },
    { plugin: IdentityServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: I18nServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: FilterServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: PermissionServiceImpl as KernelPlugin<Record<string, unknown>> },
    {
      plugin: RuntimeServiceImpl as KernelPlugin<Record<string, unknown>>,
      config: { redactor: kernel.redactor } as Record<string, unknown>,
    },
    { plugin: CommandServiceImpl as KernelPlugin<Record<string, unknown>> },
    { plugin: SchedulerServiceImpl as KernelPlugin<Record<string, unknown>> },
    {
      plugin: LlmService as KernelPlugin<Record<string, unknown>>,
      config: llmOptions as Record<string, unknown>,
    },
    {
      plugin: AgentService as KernelPlugin<Record<string, unknown>>,
      config: agentOptions as Record<string, unknown>,
    },
    {
      plugin: BotAgentFusionService as KernelPlugin<Record<string, unknown>>,
      config: fusionOptions as Record<string, unknown>,
    },
  ]
}

interface WorkerDrainState {
  readonly activeTurnIds: Set<string>
  isInboundPaused: boolean
}

interface WorkerShutdownDrainParams {
  readonly kernel: KernelHandle
  readonly drainState: WorkerDrainState
  readonly reason: ShutdownReason
  readonly exitCode: number
  readonly drainTimeoutMs: number
  readonly customOnDrain?: (signal: AbortSignal) => Promise<void>
}

function createWorkerDrainState(): WorkerDrainState {
  return {
    activeTurnIds: new Set<string>(),
    isInboundPaused: false,
  }
}

function awaitWithAbortSignal(task: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    void task.catch(() => undefined)
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void task
      .catch(() => undefined)
      .finally(() => {
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      })
  })
}

function createShutdownDrainGatePlugin(
  kernel: KernelHandle,
  drainState: WorkerDrainState,
): KernelPlugin<void> {
  return definePlugin<void>({
    name: SHUTDOWN_DRAIN_GATE_PLUGIN_NAME,
    inject: [RUNTIME_SERVICE_KEY] as const,
    apply(ctx) {
      ctx.runtime.middleware(
        async (_session, next) => {
          if (drainState.isInboundPaused || kernel.isShuttingDown()) {
            return handled()
          }
          return next()
        },
        {
          order: INBOUND_SHUTDOWN_GATE_ORDER,
          prepend: true,
          includeSelf: true,
          includeUnrouted: true,
          name: INBOUND_SHUTDOWN_GATE_NAME,
        },
      )
      ctx.on(AgentEventName.TURN_START, (event) => {
        drainState.activeTurnIds.add(event.turnId)
        if (!drainState.isInboundPaused && !kernel.isShuttingDown()) return
        const agent = readOptionalService<AgentService>(kernel, AGENT_SERVICE_KEY)
        if (agent === undefined) return
        void agent.cancelTurn(event.turnId, SHUTDOWN_DRAIN_CANCEL_REASON).catch(() => undefined)
      })
      ctx.on(AgentEventName.TURN_END, (event) => {
        drainState.activeTurnIds.delete(event.turnId)
      })
    },
  })
}

async function mountShutdownDrainGate(
  kernel: KernelHandle,
  drainState: WorkerDrainState,
): Promise<void> {
  if (readOptionalService<RuntimeService>(kernel, RUNTIME_SERVICE_KEY) === undefined) return
  const gatePlugin = createShutdownDrainGatePlugin(kernel, drainState)
  const fiber = kernel.mountRootChild(RootChildGroup.BUSINESS, gatePlugin)
  await Promise.resolve(fiber)
}

async function broadcastShutdownNotice(
  kernel: KernelHandle,
  params: {
    readonly reason: ShutdownReason
    readonly exitCode: number
    readonly signal: AbortSignal
  },
): Promise<boolean> {
  const webui = readOptionalService<WebuiServiceImpl>(kernel, WEBUI_SERVICE_KEY)
  if (webui === undefined || typeof webui.notifyShutdown !== 'function') {
    return false
  }
  const kind =
    params.exitCode === ExitCode.CONTROLLED_RELOAD || params.reason === ShutdownReason.L2_RESTART
      ? SHUTDOWN_NOTICE_KIND_RESTARTING
      : SHUTDOWN_NOTICE_KIND_SHUTTING_DOWN
  try {
    await webui.notifyShutdown(kind, params.reason, {
      exitCode: params.exitCode,
      signal: params.signal,
    })
  } catch (error: unknown) {
    kernel.root
      .logger(WORKER_LOGGER_SCOPE)
      .warn({ err: error, kind, reason: params.reason }, 'failed to broadcast shutdown notice')
    return false
  }
  return true
}

async function pauseInboundIntake(
  kernel: KernelHandle,
  drainState: WorkerDrainState,
  signal: AbortSignal,
): Promise<number> {
  drainState.isInboundPaused = true
  const protocol = readOptionalService<ProtocolService>(kernel, PROTOCOL_SERVICE_KEY)
  if (protocol === undefined) return 0
  const adapters = protocol.listAdapters()
  if (adapters.length === 0) return 0

  const logger = kernel.root.logger(WORKER_LOGGER_SCOPE)
  const stopTasks = adapters.map(async (adapter) => {
    try {
      await adapter.stop()
    } catch (error: unknown) {
      logger.warn(
        { err: error, platform: adapter.platform },
        'failed to stop protocol adapter during shutdown drain',
      )
    }
  })
  await awaitWithAbortSignal(Promise.allSettled(stopTasks), signal)
  return adapters.length
}

async function collectActiveTurnIds(
  kernel: KernelHandle,
  agent: AgentService,
  drainState: WorkerDrainState,
): Promise<readonly string[]> {
  const turnIds = new Set<string>(drainState.activeTurnIds)
  const db = readOptionalService<DatabaseService>(kernel, DB_SERVICE_KEY)
  if (db === undefined) return [...turnIds]

  try {
    const runningRows = await db.kysely
      .selectFrom('agent_sessions')
      .select(['id'])
      .where('status', '=', AgentSessionStatus.RUNNING)
      .execute()
    for (const row of runningRows) {
      const activeTurn = agent.getActiveTurn(row.id)
      if (activeTurn !== null) {
        turnIds.add(activeTurn.turnId)
      }
    }
  } catch (error: unknown) {
    kernel.root
      .logger(WORKER_LOGGER_SCOPE)
      .warn({ err: error }, 'failed to query running agent sessions during shutdown drain')
  }
  return [...turnIds]
}

function isTurnAwaitingApproval(agent: AgentService, turnId: string): boolean {
  try {
    return agent.approvals.hasActiveWaiterForTurn(turnId)
  } catch {
    return false
  }
}

async function drainActiveAgentWork(
  kernel: KernelHandle,
  drainState: WorkerDrainState,
  drainTimeoutMs: number,
  signal: AbortSignal,
): Promise<number> {
  const agent = readOptionalService<AgentService>(kernel, AGENT_SERVICE_KEY)
  if (agent === undefined) return 0

  const logger = kernel.root.logger(WORKER_LOGGER_SCOPE)
  // Preserve G3 WAITING_APPROVAL turns during onDrain so AgentService teardown closes
  // EventAppender before detaching approval waiters (keeping unexpired approvals resumable).
  const turnIds = (await collectActiveTurnIds(kernel, agent, drainState)).filter(
    (turnId) => !isTurnAwaitingApproval(agent, turnId),
  )
  const drainTasks: Promise<unknown>[] = turnIds.map((turnId) =>
    agent.cancelTurn(turnId, SHUTDOWN_DRAIN_CANCEL_REASON).catch((error: unknown) => {
      logger.warn({ err: error, turnId }, 'failed to cancel active turn during shutdown drain')
    }),
  )
  try {
    drainTasks.push(
      agent.subagents
        .abortAllAndDrain({ reason: SHUTDOWN_DRAIN_CANCEL_REASON, graceMs: drainTimeoutMs })
        .catch((error: unknown) => {
          logger.warn({ err: error }, 'failed to drain subagents during shutdown drain')
        }),
    )
  } catch (error: unknown) {
    logger.warn({ err: error }, 'failed to access subagents manager during shutdown drain')
  }

  if (drainTasks.length > 0) {
    await awaitWithAbortSignal(Promise.allSettled(drainTasks), signal)
  }
  return turnIds.length
}

async function executeDefaultWorkerDrain(
  params: Omit<WorkerShutdownDrainParams, 'customOnDrain'>,
  signal: AbortSignal,
): Promise<void> {
  const startedAtMs = Date.now()
  const noticeBroadcasted = await broadcastShutdownNotice(params.kernel, {
    reason: params.reason,
    exitCode: params.exitCode,
    signal,
  })
  const stoppedAdapters = await pauseInboundIntake(params.kernel, params.drainState, signal)
  const drainedTurns = await drainActiveAgentWork(
    params.kernel,
    params.drainState,
    params.drainTimeoutMs,
    signal,
  )
  params.kernel.root.logger(WORKER_LOGGER_SCOPE).info(
    {
      reason: params.reason,
      exitCode: params.exitCode,
      noticeBroadcasted,
      stoppedAdapters,
      drainedTurns,
      aborted: signal.aborted,
      durationMs: Date.now() - startedAtMs,
    },
    'completed worker graceful shutdown drain phase',
  )
}

function createWorkerDrainHook(
  params: WorkerShutdownDrainParams,
): (signal: AbortSignal) => Promise<void> {
  return async (signal: AbortSignal): Promise<void> => {
    await executeDefaultWorkerDrain(params, signal)
    if (params.customOnDrain !== undefined && !signal.aborted) {
      await params.customOnDrain(signal)
    }
  }
}

async function mountDefaultBusinessCore(
  kernel: KernelHandle,
  rootDir: string,
  drainState: WorkerDrainState,
): Promise<void> {
  if (kernel.root.get(DB_SERVICE_KEY, true) === undefined) return
  const plan = await buildCoreBusinessMountPlan(kernel, rootDir)
  for (const spec of plan) {
    const fiber = kernel.mountRootChild(RootChildGroup.BUSINESS, spec.plugin, spec.config)
    await Promise.resolve(fiber)
  }
  await mountShutdownDrainGate(kernel, drainState)
}

function readOptionalService<T>(kernel: KernelHandle, key: string): T | undefined {
  return kernel.root.get(key, true) as T | undefined
}

function createWorkerShutdown(
  bootstrap: BootstrapResult,
  drainState: WorkerDrainState,
): WorkerRuntimeHandle['shutdown'] {
  return (shutdownOptions?: ShutdownOptions): Promise<ShutdownReport> => {
    const configuredShutdown = bootstrap.config.getSnapshot().data.runtime.shutdown
    const reason = shutdownOptions?.reason ?? ShutdownReason.MANUAL
    const exitCode = shutdownOptions?.exitCode ?? ExitCode.OK
    const drainTimeoutMs = shutdownOptions?.drainTimeoutMs ?? configuredShutdown.drainTimeoutMs
    const hardTimeoutMs = shutdownOptions?.hardTimeoutMs ?? configuredShutdown.hardTimeoutMs
    return shutdownKernel(bootstrap.kernel, {
      reason,
      exitCode,
      drainTimeoutMs,
      hardTimeoutMs,
      onDrain: createWorkerDrainHook({
        kernel: bootstrap.kernel,
        drainState,
        reason,
        exitCode,
        drainTimeoutMs,
        customOnDrain: shutdownOptions?.onDrain,
      }),
    })
  }
}

function buildWorkerRuntimeHandle(
  bootstrap: BootstrapResult,
  drainState: WorkerDrainState,
): WorkerRuntimeHandle {
  const { kernel } = bootstrap
  const handle = {
    bootstrap,
    kernel,
    config: bootstrap.config,
    loader: bootstrap.loader,
    shutdown: createWorkerShutdown(bootstrap, drainState),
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
  drainState: WorkerDrainState,
  onControlledReloadRequested: ((reason?: string) => Promise<void> | void) | undefined,
): (reason?: string) => Promise<void> {
  let hasTriggeredReload = false
  return async (reason?: string): Promise<void> => {
    if (hasTriggeredReload) return
    hasTriggeredReload = true
    if (onControlledReloadRequested !== undefined) {
      await onControlledReloadRequested(reason)
      return
    }
    const activeKernel = getActiveKernel()
    if (activeKernel !== null) {
      const configuredShutdown = readOptionalService<ConfigService>(
        activeKernel,
        CONFIG_SERVICE_KEY,
      )?.getSnapshot().data.runtime.shutdown
      const drainTimeoutMs = configuredShutdown?.drainTimeoutMs ?? DEFAULT_FALLBACK_DRAIN_TIMEOUT_MS
      const hardTimeoutMs = configuredShutdown?.hardTimeoutMs ?? DEFAULT_FALLBACK_HARD_TIMEOUT_MS
      await shutdownKernel(activeKernel, {
        reason: ShutdownReason.L2_RESTART,
        exitCode: ExitCode.CONTROLLED_RELOAD,
        drainTimeoutMs,
        hardTimeoutMs,
        onDrain: createWorkerDrainHook({
          kernel: activeKernel,
          drainState,
          reason: ShutdownReason.L2_RESTART,
          exitCode: ExitCode.CONTROLLED_RELOAD,
          drainTimeoutMs,
        }),
      })
    }
  }
}

function createDefaultBusinessCoreEnsurer(
  rootDir: string,
  drainState: WorkerDrainState,
): (kernel: KernelHandle) => Promise<void> {
  let hasMountedDefaultBusinessCore = false
  return async (kernel: KernelHandle): Promise<void> => {
    if (hasMountedDefaultBusinessCore || kernel.root.get(DB_SERVICE_KEY, true) === undefined) return
    await mountDefaultBusinessCore(kernel, rootDir, drainState)
    hasMountedDefaultBusinessCore = true
  }
}

interface BootstrapPhaseHooksParams {
  readonly rootDir: string
  readonly options: WorkerBootstrapOptions | undefined
  readonly setActiveKernel: (kernel: KernelHandle) => void
  readonly dbCoordinator: {
    readonly mount: (kernel: KernelHandle) => Promise<void>
  }
  readonly ensureBusinessCore: (kernel: KernelHandle) => Promise<void>
  readonly onRequestL2Restart: (reason?: string) => Promise<void>
}

function createBootstrapPhaseHooks(params: BootstrapPhaseHooksParams) {
  return {
    mountControlPlane: async (kernel: KernelHandle): Promise<void> => {
      params.setActiveKernel(kernel)
      await mountDefaultControlPlane(
        kernel,
        params.rootDir,
        params.options,
        params.onRequestL2Restart,
      )
      await params.options?.mountControlPlane?.(kernel)
    },
    mountDatabase: params.dbCoordinator.mount,
    mountBusinessCore: async (kernel: KernelHandle): Promise<void> => {
      await params.ensureBusinessCore(kernel)
      await params.options?.mountBusinessCore?.(kernel)
    },
  }
}

/** Missing capability entry detected during runtime startup audit (`R3-N6`). */
export interface UnregisteredRuntimeCapabilityFinding {
  readonly source: 'tool' | 'command'
  readonly name: string
  readonly missingCapabilities: readonly string[]
}

/**
 * Audit all currently registered Agent tools and Runtime commands against
 * `ctx.permissions.listCapabilities()`, emitting structured warnings for any
 * declared capability that is unregistered (which would fail closed at runtime).
 *
 * @param kernel - Booted {@link KernelHandle}.
 * @returns List of tools/commands declaring one or more unregistered capabilities.
 */
export function auditRuntimeCapabilities(
  kernel: KernelHandle,
): readonly UnregisteredRuntimeCapabilityFinding[] {
  const permissions = readOptionalService<{
    readonly listCapabilities?: () => readonly { readonly id: string }[]
  }>(kernel, 'permissions')
  if (typeof permissions?.listCapabilities !== 'function') return []

  const registeredIds = new Set(permissions.listCapabilities().map((spec) => spec.id))
  const findings: UnregisteredRuntimeCapabilityFinding[] = []

  const agent = readOptionalService<{
    readonly listTools?: () => readonly {
      readonly name: string
      readonly requiredCapabilities: readonly string[]
    }[]
  }>(kernel, 'agent')
  if (typeof agent?.listTools === 'function') {
    for (const tool of agent.listTools()) {
      const missing = tool.requiredCapabilities.filter((cap) => !registeredIds.has(cap))
      if (missing.length > 0) {
        findings.push(
          Object.freeze({ source: 'tool', name: tool.name, missingCapabilities: missing }),
        )
      }
    }
  }

  const commands = readOptionalService<{
    readonly list?: (filter?: { readonly includeHidden?: boolean }) => readonly {
      readonly name: string
      readonly requiredCapabilities?: readonly string[]
    }[]
  }>(kernel, 'commands')
  if (typeof commands?.list === 'function') {
    for (const command of commands.list({ includeHidden: true })) {
      const caps = command.requiredCapabilities ?? []
      const missing = caps.filter((cap) => !registeredIds.has(cap))
      if (missing.length > 0) {
        findings.push(
          Object.freeze({ source: 'command', name: command.name, missingCapabilities: missing }),
        )
      }
    }
  }

  if (findings.length > 0) {
    kernel.root
      .logger('bootstrap')
      .warn(
        { unregisteredCapabilities: findings },
        `Detected ${String(findings.length)} tool/command(s) declaring unregistered requiredCapabilities (calls will fail closed until registered)`,
      )
  }
  return Object.freeze(findings)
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
  const drainState = createWorkerDrainState()
  const setActiveKernel = (kernel: KernelHandle): void => {
    activeKernel = kernel
  }
  const handleL2Restart = createL2RestartHandler(
    () => activeKernel,
    drainState,
    options?.onControlledReloadRequested,
  )
  const ensureBusinessCore = createDefaultBusinessCoreEnsurer(rootDir, drainState)
  const dbCoordinator = createDatabaseCoordinator(rootDir, setActiveKernel, ensureBusinessCore)
  const phaseHooks = createBootstrapPhaseHooks({
    rootDir,
    options,
    setActiveKernel,
    dbCoordinator,
    ensureBusinessCore,
    onRequestL2Restart: handleL2Restart,
  })

  const bootstrap = await bootstrapKernel({
    kernelOptions: {
      rootDir,
      configPath,
      logLevel: options?.logLevel,
      prettyLogs: options?.prettyLogs,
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
      onL2RestartRequested: () => handleL2Restart(DEFAULT_L2_RESTART_REASON),
    },
    ...phaseHooks,
    auditGraceMs: options?.auditGraceMs,
    shouldFailOnRequired: options?.isStrictRequired,
    onStageTransition: options?.onStageTransition,
  })

  await ensureDatabaseAvailableOrThrow(bootstrap, options?.isSafeMode ?? false)
  auditRuntimeCapabilities(bootstrap.kernel)
  return buildWorkerRuntimeHandle(bootstrap, drainState)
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
      .catch(() => {
        detach()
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

function scrubInlineFatalSecrets(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(INLINE_KEY_VALUE_SECRET_PATTERN, `$1${VALUE_REDACTED_MARKER}`)
    .replace(SK_TOKEN_PATTERN, VALUE_REDACTED_MARKER)
}

function scrubInlineFatalTree(value: unknown): unknown {
  if (typeof value === 'string') return scrubInlineFatalSecrets(value)
  if (Array.isArray(value)) return value.map((item) => scrubInlineFatalTree(item))
  if (!isPlainRecord(value)) return value
  const output: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    output[key] = scrubInlineFatalTree(entryValue)
  }
  return output
}

function formatRedactedFatalEvent(
  source: ProcessFatalErrorSource,
  error: unknown,
  redactor: SecretRedactor,
): ProcessFatalErrorEvent {
  const redactedError = scrubInlineFatalTree(redactor.redactValue(error))
  const redactedMessage = scrubInlineFatalSecrets(redactor.redactString(formatCliError(error)))
  return Object.freeze({ source, redactedMessage, redactedError })
}

function recordFatalProcessError(
  kernel: KernelHandle | null,
  event: ProcessFatalErrorEvent,
  writeStderr: (line: string) => void,
): void {
  if (kernel !== null) {
    try {
      kernel.root
        .logger(WORKER_LOGGER_SCOPE)
        .fatal(
          { source: event.source, err: event.redactedError },
          `fatal ${event.source}: ${event.redactedMessage}`,
        )
      return
    } catch {
      // Fall through to redacted stderr reporting when the kernel logger cannot write.
    }
  }
  writeStderr(`进程致命未捕获异常 [${event.source}]：${event.redactedMessage}`)
}

/**
 * Register process-level `uncaughtException` and `unhandledRejection` safety guards that
 * scrub secrets through the active kernel's {@link SecretRedactor} before emitting fatal logs,
 * returning an idempotent `dispose` callback to prevent listener leaks in tests.
 *
 * @param options - Kernel accessor, fallback redactor, stderr writer, and exit trigger hook.
 * @returns Idempotent cleanup function detaching both process error listeners.
 */
export function attachProcessErrorHandlers(options: ProcessErrorGuardOptions): () => void {
  const fallbackRedactor = options.fallbackRedactor ?? createSecretRedactor()
  const writeStderr = options.writeStderr ?? resolveCliOutputWriters().writeStderr
  let isDetached = false
  let hasTriggeredExit = false

  const handleFatal = (source: ProcessFatalErrorSource, error: unknown): void => {
    const kernel = options.getKernel()
    const redactor = kernel?.redactor ?? fallbackRedactor
    const event = formatRedactedFatalEvent(source, error, redactor)
    recordFatalProcessError(kernel, event, writeStderr)
    if (hasTriggeredExit) return
    hasTriggeredExit = true
    try {
      options.onFatalError?.(event)
    } catch {
      // Never rethrow out of a process-level fatal guard.
    }
  }

  const handleUncaughtException = (error: Error): void => {
    handleFatal(PROCESS_UNCAUGHT_EXCEPTION_EVENT, error)
  }
  const handleUnhandledRejection = (reason: unknown): void => {
    handleFatal(PROCESS_UNHANDLED_REJECTION_EVENT, reason)
  }

  process.on(PROCESS_UNCAUGHT_EXCEPTION_EVENT, handleUncaughtException)
  process.on(PROCESS_UNHANDLED_REJECTION_EVENT, handleUnhandledRejection)

  return (): void => {
    if (isDetached) return
    isDetached = true
    process.off(PROCESS_UNCAUGHT_EXCEPTION_EVENT, handleUncaughtException)
    process.off(PROCESS_UNHANDLED_REJECTION_EVENT, handleUnhandledRejection)
  }
}

function isTestRunnerEnvironment(): boolean {
  return process.env.VITEST !== undefined || process.env.NODE_ENV === TEST_NODE_ENV
}

function triggerControlledFatalExit(params: {
  readonly getKernel: () => KernelHandle | null
  readonly getRuntime: () => WorkerRuntimeHandle | null
  readonly isReady: () => boolean
  readonly redactedMessage: string
  readonly detachActiveHooks: () => void
  readonly resolveExit: (code: ExitCode) => void
  readonly shouldForceProcessExit: boolean
}): void {
  const isPostReadyCrash = params.isReady()
  const exitCode: ExitCode = isPostReadyCrash ? ExitCode.RUNTIME_CRASH : ExitCode.FATAL_STARTUP
  let hasFinalized = false
  let forceTimer: ReturnType<typeof setTimeout> | undefined
  const finalize = (): void => {
    if (hasFinalized) return
    hasFinalized = true
    if (forceTimer !== undefined) clearTimeout(forceTimer)
    params.resolveExit(exitCode)
    if (params.shouldForceProcessExit) {
      process.exitCode = exitCode
      process.exit(exitCode)
    }
  }

  if (params.shouldForceProcessExit) {
    forceTimer = setTimeout(finalize, FATAL_EXIT_FORCE_TIMEOUT_MS)
    forceTimer.unref?.()
  }

  try {
    if (!isPostReadyCrash) {
      sendIpcMessageToParent({
        type: WorkerIpcMessageType.FATAL_SUMMARY,
        code: FATAL_STARTUP_CODE,
        message: params.redactedMessage,
      })
    }
    params.detachActiveHooks()
    const liveRuntime = params.getRuntime()
    const liveKernel = liveRuntime?.kernel ?? params.getKernel()
    if (liveKernel === null || liveKernel.isShuttingDown()) {
      finalize()
      return
    }
    const shutdownPromise =
      liveRuntime !== null
        ? liveRuntime.shutdown({ reason: ShutdownReason.FATAL_ERROR, exitCode })
        : shutdownKernel(liveKernel, { reason: ShutdownReason.FATAL_ERROR, exitCode })
    void shutdownPromise.catch(() => undefined).finally(finalize)
  } catch {
    finalize()
  }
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
  callbacks: {
    readonly onKernelObserved: (kernel: KernelHandle) => void
    readonly getRedactor: () => SecretRedactor
    readonly onControlledReload: (runtime: WorkerRuntimeHandle, reason: string) => Promise<void>
  },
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
      prettyLogs: processOptions?.prettyLogs,
      logDestination: processOptions?.logDestination,
      mountControlPlane: (kernel) => {
        callbacks.onKernelObserved(kernel)
      },
      onControlledReloadRequested: async (reason?: string) => {
        if (runtime !== undefined) {
          await callbacks.onControlledReload(runtime, reason ?? DEFAULT_L2_RESTART_REASON)
        }
      },
    })
    return runtime
  } catch (error: unknown) {
    const message = scrubInlineFatalSecrets(
      callbacks.getRedactor().redactString(formatCliError(error)),
    )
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

interface WorkerProcessState {
  kernel: KernelHandle | null
  runtime: WorkerRuntimeHandle | null
  detachHandlers: (() => void) | undefined
  detachReadyHook: (() => void) | undefined
  hasDetachedReadyHook: boolean
  hasNotifiedReady: boolean
}

interface WorkerProcessLifecycle {
  readonly state: WorkerProcessState
  readonly exitPromise: Promise<ExitCode>
  readonly resolveExit: (code: ExitCode) => void
  readonly getRedactor: () => SecretRedactor
  readonly cleanupReadyHook: () => void
  readonly detachAll: () => void
}

function createInitialWorkerState(): WorkerProcessState {
  return {
    kernel: null,
    runtime: null,
    detachHandlers: undefined,
    detachReadyHook: undefined,
    hasDetachedReadyHook: false,
    hasNotifiedReady: false,
  }
}

function createWorkerProcessLifecycle(
  writeStderr: (line: string) => void,
  shouldForceProcessExit: boolean,
): WorkerProcessLifecycle {
  const fallbackRedactor = createSecretRedactor()
  const state = createInitialWorkerState()
  let resolveExit: (code: ExitCode) => void = () => undefined
  const exitPromise = new Promise<ExitCode>((resolve) => {
    resolveExit = resolve
  })
  const cleanupReadyHook = (): void => {
    if (state.hasDetachedReadyHook) return
    state.hasDetachedReadyHook = true
    state.detachReadyHook?.()
  }
  const detachActiveHooks = (): void => {
    cleanupReadyHook()
    state.detachHandlers?.()
  }
  const detachErrorGuards = attachProcessErrorHandlers({
    getKernel: () => state.kernel,
    fallbackRedactor,
    writeStderr,
    onFatalError: (event) =>
      triggerControlledFatalExit({
        getKernel: () => state.kernel,
        getRuntime: () => state.runtime,
        isReady: () => state.hasNotifiedReady,
        redactedMessage: event.redactedMessage,
        detachActiveHooks,
        resolveExit,
        shouldForceProcessExit,
      }),
  })
  return {
    state,
    exitPromise,
    resolveExit,
    getRedactor: () => state.kernel?.redactor ?? fallbackRedactor,
    cleanupReadyHook,
    detachAll: () => {
      detachActiveHooks()
      detachErrorGuards()
    },
  }
}

async function attachRunningWorkerHooks(params: {
  readonly runtime: WorkerRuntimeHandle
  readonly lifecycle: WorkerProcessLifecycle
  readonly configPath: string
  readonly startedAtMs: number
  readonly options: RunWorkerProcessOptions | undefined
  readonly onReload: (liveRuntime: WorkerRuntimeHandle, reason: string) => Promise<void>
  readonly writeStdout: (line: string) => void
}): Promise<void> {
  const { runtime, lifecycle, configPath, startedAtMs, options, onReload, writeStdout } = params
  lifecycle.state.runtime = runtime
  lifecycle.state.kernel = runtime.kernel
  lifecycle.state.detachHandlers = attachProcessShutdownHandlers(runtime, {
    onDevChange: options?.onDevChange,
    onShutdownComplete(report) {
      lifecycle.cleanupReadyHook()
      lifecycle.resolveExit(toSafeExitCode(report.exitCode))
    },
  })
  lifecycle.state.detachReadyHook = await options?.onRuntimeReady?.(runtime, (reason) =>
    onReload(runtime, reason),
  )
  lifecycle.state.hasNotifiedReady = true
  notifyWorkerReady(runtime, configPath, startedAtMs, writeStdout)
}

function createWorkerReloadHandler(
  lifecycle: WorkerProcessLifecycle,
): (liveRuntime: WorkerRuntimeHandle, reason: string) => Promise<void> {
  return async (liveRuntime: WorkerRuntimeHandle, reason: string): Promise<void> => {
    const code = await executeControlledReloadShutdown(
      liveRuntime,
      reason,
      lifecycle.cleanupReadyHook,
      lifecycle.detachAll,
    )
    lifecycle.resolveExit(code)
  }
}

/**
 * Run the Worker lifecycle until a shutdown signal (`SIGINT` / `SIGTERM` / IPC),
 * fatal process error, or L2 reload request completes 6-step graceful shutdown.
 *
 * @param argv - Command-line flags forwarded to {@link parseWorkerArgs}.
 * @param options - Working directory, optional dev hooks, and output writers.
 * @returns Deterministic {@link ExitCode} (`0` on clean shutdown, `1` on fatal error, `51` on L2 reload).
 */
export async function runWorkerProcess(
  argv: readonly string[],
  options?: RunWorkerProcessOptions,
): Promise<ExitCode> {
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  const startedAtMs = Date.now()
  const shouldForceProcessExit = options?.shouldExitOnFatalError ?? !isTestRunnerEnvironment()
  const lifecycle = createWorkerProcessLifecycle(writeStderr, shouldForceProcessExit)

  try {
    const parsedArgs = parseWorkerArgsOrReport(argv, writeStderr)
    if (parsedArgs === null) return ExitCode.FATAL_STARTUP
    const configPath = path.resolve(
      options?.cwd ?? process.cwd(),
      parsedArgs.configPath ?? DEFAULT_CONFIG_FILENAME,
    )
    const onReload = createWorkerReloadHandler(lifecycle)
    const runtime = await startWorkerForProcess(
      configPath,
      parsedArgs,
      options,
      {
        onKernelObserved: (kernel) => {
          lifecycle.state.kernel = kernel
        },
        getRedactor: lifecycle.getRedactor,
        onControlledReload: onReload,
      },
      writeStderr,
    )
    if (runtime === null) return ExitCode.FATAL_STARTUP
    try {
      await attachRunningWorkerHooks({
        runtime,
        lifecycle,
        configPath,
        startedAtMs,
        options,
        onReload,
        writeStdout,
      })
    } catch (error: unknown) {
      const message = scrubInlineFatalSecrets(
        lifecycle.getRedactor().redactString(formatCliError(error)),
      )
      sendIpcMessageToParent({
        type: WorkerIpcMessageType.FATAL_SUMMARY,
        code: FATAL_STARTUP_CODE,
        message,
      })
      writeStderr(`启动就绪钩子失败：${message}`)
      await runtime
        .shutdown({ reason: ShutdownReason.FATAL_ERROR, exitCode: ExitCode.FATAL_STARTUP })
        .catch(() => undefined)
      return ExitCode.FATAL_STARTUP
    }
    return await lifecycle.exitPromise
  } finally {
    lifecycle.detachAll()
  }
}

if (isDirectModuleExecution(import.meta.url, BOOTSTRAP_ENTRY_BASENAMES)) {
  void runWorkerProcess(process.argv.slice(CLI_ARG_OFFSET))
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch(() => {
      process.exitCode = ExitCode.FATAL_STARTUP
    })
}
