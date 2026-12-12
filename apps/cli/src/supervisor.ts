import { type ChildProcess, type ForkOptions, fork } from 'node:child_process'
import { createSecretRedactor } from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  resolveCliOutputWriters,
} from './exit-codes.ts'
import {
  isWorkerIpcMessage,
  type ShutdownSignalName,
  type SupervisorIpcMessage,
  SupervisorIpcMessageType,
  sendIpcMessageToChild,
  type WorkerFatalSummaryIpcMessage,
  type WorkerIpcMessage,
  WorkerIpcMessageType,
  type WorkerReadyIpcMessage,
} from './ipc.ts'

/** Default startup readiness grace timeout in milliseconds before reaping an unready Worker (120 seconds). */
export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000

/** Default IPC heartbeat interval in milliseconds (10 seconds). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000

/** Default consecutive missed heartbeats before declaring the Worker frozen (3 misses = 30s). */
export const DEFAULT_MAX_MISSED_HEARTBEATS = 3

/** Default hard shutdown timeout fuse in milliseconds (15 seconds). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000

/** Default grace period in milliseconds between `SIGTERM` and `SIGKILL` when reaping a frozen Worker. */
export const DEFAULT_FORCE_KILL_GRACE_MS = 2_000

/** Default rolling window in milliseconds for counting unexpected Worker crashes (60 seconds). */
export const DEFAULT_CRASH_WINDOW_MS = 60_000

/** Default unexpected crashes inside {@link DEFAULT_CRASH_WINDOW_MS} before opening the circuit breaker. */
export const DEFAULT_MAX_CRASHES_IN_WINDOW = 5

/** Default rolling window in milliseconds for counting controlled exit-51 reloads (60 seconds). */
export const DEFAULT_RELOAD_WINDOW_MS = 60_000

/** Default maximum controlled reloads (exit 51) allowed inside {@link DEFAULT_RELOAD_WINDOW_MS} before halting reload loops. */
export const DEFAULT_MAX_RELOADS_IN_WINDOW = 5

/** Default continuous ready uptime in milliseconds after which crash backoff counters reset (30 seconds). */
export const DEFAULT_STABLE_UPTIME_MS = 30_000

/** Default initial exponential crash backoff delay in milliseconds (1 second). */
export const DEFAULT_BACKOFF_BASE_MS = 1_000

/** Default maximum exponential crash backoff delay in milliseconds (16 seconds). */
export const DEFAULT_BACKOFF_MAX_MS = 16_000

const BACKOFF_MULTIPLIER = 2
const FORCE_KILL_SIGINT_THRESHOLD = 2
const WINDOWS_PLATFORM = 'win32'
const ENV_SUPERVISED_FLAG = '1'
const SIGNAL_SIGINT: ShutdownSignalName = 'SIGINT'
const SIGNAL_SIGTERM: ShutdownSignalName = 'SIGTERM'
const SIGNAL_SIGKILL = 'SIGKILL' as const
const CHILD_EVENT_MESSAGE = 'message' as const
const CHILD_EVENT_EXIT = 'exit' as const
const CHILD_EVENT_ERROR = 'error' as const
const PROCESS_UNCAUGHT_EXCEPTION_EVENT = 'uncaughtException' as const
const PROCESS_UNHANDLED_REJECTION_EVENT = 'unhandledRejection' as const

const ReapReason = {
  NONE: 'none',
  HEARTBEAT_TIMEOUT: 'heartbeat_timeout',
  STARTUP_TIMEOUT: 'startup_timeout',
} as const

type ReapReason = (typeof ReapReason)[keyof typeof ReapReason]

/** Finite lifecycle states of {@link ProcessSupervisor}. */
export const SupervisorState = {
  IDLE: 'idle',
  SPAWNING: 'spawning',
  RUNNING: 'running',
  READY: 'ready',
  CONTROLLED_RELOAD: 'controlled_reload',
  CRASH_BACKOFF: 'crash_backoff',
  DRAINING: 'draining',
  STOPPED: 'stopped',
} as const

/** Union of valid {@link SupervisorState} values. */
export type SupervisorState = (typeof SupervisorState)[keyof typeof SupervisorState]

/** Operating mode passed to the managed Worker environment. */
export type SupervisorMode = 'production' | 'development'

/** Diagnostic snapshot delivered when a managed Worker exits. */
export interface WorkerExitSnapshot {
  /** Exited Worker OS process ID, if assigned. */
  readonly pid: number | undefined
  /** Process exit status code, or `null` when terminated by a signal. */
  readonly code: number | null
  /** Terminating OS signal name, or `null` when exited with a status code. */
  readonly signal: NodeJS.Signals | null
  /** Cumulative number of Workers spawned during this Supervisor session. */
  readonly spawnCount: number
  /** `true` when the exit resulted from heartbeat-timeout reaping. */
  readonly isReapedForHeartbeatTimeout: boolean
  /** `true` when the exit resulted from startup-timeout reaping before `worker:ready`. */
  readonly isReapedForStartupTimeout: boolean
}

/** Diagnostic snapshot emitted when a Worker fails to report `worker:ready` within `startupTimeoutMs`. */
export interface StartupTimeoutSnapshot {
  /** Timed-out Worker process ID. */
  readonly pid: number | undefined
  /** Configured startup readiness timeout in milliseconds. */
  readonly timeoutMs: number
}

/** Diagnostic snapshot emitted when the Worker misses consecutive IPC heartbeats. */
export interface HeartbeatTimeoutSnapshot {
  /** Frozen Worker process ID. */
  readonly pid: number | undefined
  /** Consecutive missed heartbeat probes that triggered reaping. */
  readonly missedCount: number
  /** Last reported Worker RSS memory in bytes, or `null` if no pong was received. */
  readonly lastRssBytes: number | null
  /** Last reported Worker event-loop lag in milliseconds, or `null` if no pong was received. */
  readonly lastEventLoopLagMs: number | null
}

/** Diagnostic snapshot emitted when the crash circuit breaker opens. */
export interface CircuitBreakerSnapshot {
  /** Number of crashes recorded within the active rolling window. */
  readonly crashesInWindow: number
  /** Configured rolling window duration in milliseconds. */
  readonly windowMs: number
}

/** Injectable fork factory compatible with Node `child_process.fork`. */
export type SupervisorForkFn = (
  modulePath: string,
  args: readonly string[],
  options: ForkOptions,
) => ChildProcess

/**
 * Configuration options for {@link ProcessSupervisor} and {@link runSupervisor}.
 */
export interface SupervisorOptions extends CliOutputOptions {
  /** Path to the Node.js entrypoint script executed by the managed Worker child process. */
  readonly entryScript: string
  /** Optional explicit CLI argument list forwarded to the Worker child process. */
  readonly workerArgs?: readonly string[]
  /** Optional configuration file path forwarded when `workerArgs` is omitted. */
  readonly configPath?: string
  /** Supervisor operating mode (`'production'` or `'development'`, defaults to `'production'`). */
  readonly mode?: SupervisorMode
  /** Forward `--safe-mode` when `workerArgs` is omitted (defaults to `false`). */
  readonly isSafeMode?: boolean
  /** Working directory for spawned Worker processes (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional environment overrides merged into the spawned Worker environment. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional Node `execArgv` forwarded to `fork()` (defaults to `[]`). */
  readonly execArgv?: readonly string[]
  /** Child stdio strategy (`'inherit'` or `'pipe'`, defaults to `'inherit'`). */
  readonly stdio?: 'inherit' | 'pipe'
  /** Startup readiness grace timeout in milliseconds before reaping an unready Worker (`0` disables; defaults to `120_000`). */
  readonly startupTimeoutMs?: number
  /** IPC heartbeat interval in milliseconds (`0` disables heartbeat; defaults to `10_000`). */
  readonly heartbeatIntervalMs?: number
  /** Consecutive missed heartbeats before reaping the Worker (defaults to `3`). */
  readonly maxMissedHeartbeats?: number
  /** Graceful shutdown hard timeout fuse in milliseconds (defaults to `15_000`). */
  readonly shutdownTimeoutMs?: number
  /** Grace delay in milliseconds between `SIGTERM` and `SIGKILL` during frozen reaping (defaults to `2_000`). */
  readonly forceKillGraceMs?: number
  /** Rolling crash circuit-breaker window in milliseconds (defaults to `60_000`). */
  readonly crashWindowMs?: number
  /** Maximum unexpected crashes allowed within `crashWindowMs` before tripping breaker (defaults to `5`). */
  readonly maxCrashesInWindow?: number
  /** Rolling window in milliseconds for counting controlled exit-51 reloads (defaults to `60_000`). */
  readonly reloadWindowMs?: number
  /** Maximum controlled exit-51 reloads allowed within `reloadWindowMs` before halting runaway loops (defaults to `5`). */
  readonly maxReloadsInWindow?: number
  /** Continuous ready uptime in milliseconds required to reset backoff counters (defaults to `30_000`). */
  readonly stableUptimeMs?: number
  /** Initial exponential backoff delay in milliseconds (defaults to `1_000`). */
  readonly backoffBaseMs?: number
  /** Maximum exponential backoff delay in milliseconds (defaults to `16_000`). */
  readonly backoffMaxMs?: number
  /** Whether to bind `process.on('SIGINT'|'SIGTERM')` automatically (defaults to `true`). */
  readonly shouldAttachProcessSignals?: boolean
  /** Whether to bind Supervisor process-level `uncaughtException`/`unhandledRejection` safety guards (defaults to `shouldAttachProcessSignals`). */
  readonly shouldAttachProcessErrorHandlers?: boolean
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
  /** Optional custom `fork` implementation for unit tests. */
  readonly forkFn?: SupervisorForkFn
  /** Optional hook notified each time a Worker process is spawned. */
  readonly onWorkerSpawned?: (info: {
    readonly pid: number | undefined
    readonly spawnCount: number
  }) => void
  /** Optional hook notified when a Worker emits `worker:ready`. */
  readonly onWorkerReady?: (message: WorkerReadyIpcMessage) => void
  /** Optional hook notified whenever a Worker exits. */
  readonly onWorkerExit?: (snapshot: WorkerExitSnapshot) => void
  /** Optional hook notified when startup readiness timeout triggers forced reaping. */
  readonly onStartupTimeout?: (snapshot: StartupTimeoutSnapshot) => void
  /** Optional hook notified when IPC heartbeat timeout triggers forced reaping. */
  readonly onHeartbeatTimeout?: (snapshot: HeartbeatTimeoutSnapshot) => void
  /** Optional hook notified when the crash circuit breaker opens. */
  readonly onCircuitBreakerOpen?: (snapshot: CircuitBreakerSnapshot) => void
}

interface ResolvedSupervisorConfig {
  readonly entryScript: string
  readonly workerArgs: readonly string[]
  readonly mode: SupervisorMode
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly execArgv: readonly string[]
  readonly stdio: 'inherit' | 'pipe'
  readonly startupTimeoutMs: number
  readonly heartbeatIntervalMs: number
  readonly maxMissedHeartbeats: number
  readonly shutdownTimeoutMs: number
  readonly forceKillGraceMs: number
  readonly crashWindowMs: number
  readonly maxCrashesInWindow: number
  readonly reloadWindowMs: number
  readonly maxReloadsInWindow: number
  readonly stableUptimeMs: number
  readonly backoffBaseMs: number
  readonly backoffMaxMs: number
  readonly shouldAttachProcessSignals: boolean
  readonly shouldAttachProcessErrorHandlers: boolean
  readonly now: () => number
  readonly forkFn: SupervisorForkFn
}

interface WorkerTimers {
  startupGrace: ReturnType<typeof setTimeout> | undefined
  heartbeat: ReturnType<typeof setInterval> | undefined
  stableUptime: ReturnType<typeof setTimeout> | undefined
  forceKill: ReturnType<typeof setTimeout> | undefined
  shutdownFuse: ReturnType<typeof setTimeout> | undefined
  backoff: ReturnType<typeof setTimeout> | undefined
}

function buildDefaultWorkerArgs(options: SupervisorOptions): readonly string[] {
  if (options.workerArgs !== undefined) {
    return [...options.workerArgs]
  }
  const args: string[] = []
  if (options.configPath !== undefined) {
    args.push('--config', options.configPath)
  }
  if (options.isSafeMode) {
    args.push('--safe-mode')
  }
  return args
}

function resolveSupervisorConfig(options: SupervisorOptions): ResolvedSupervisorConfig {
  return {
    entryScript: options.entryScript,
    workerArgs: buildDefaultWorkerArgs(options),
    mode: options.mode ?? 'production',
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ...options.env },
    execArgv: options.execArgv ?? [],
    stdio: options.stdio ?? 'inherit',
    startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    maxMissedHeartbeats: Math.max(1, options.maxMissedHeartbeats ?? DEFAULT_MAX_MISSED_HEARTBEATS),
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
    forceKillGraceMs: options.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS,
    crashWindowMs: options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS,
    maxCrashesInWindow: Math.max(1, options.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES_IN_WINDOW),
    reloadWindowMs: options.reloadWindowMs ?? DEFAULT_RELOAD_WINDOW_MS,
    maxReloadsInWindow: Math.max(1, options.maxReloadsInWindow ?? DEFAULT_MAX_RELOADS_IN_WINDOW),
    stableUptimeMs: options.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS,
    backoffBaseMs: options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
    backoffMaxMs: options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
    shouldAttachProcessSignals: options.shouldAttachProcessSignals ?? true,
    shouldAttachProcessErrorHandlers:
      options.shouldAttachProcessErrorHandlers ?? options.shouldAttachProcessSignals ?? true,
    now: options.now ?? Date.now,
    forkFn: options.forkFn ?? fork,
  }
}

function computeCrashBackoffMs(
  attemptCount: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const exponent = Math.max(0, attemptCount - 1)
  return Math.min(maxDelayMs, baseDelayMs * BACKOFF_MULTIPLIER ** exponent)
}

function isChildAlive(child: ChildProcess | null): child is ChildProcess {
  return child !== null && child.exitCode === null && child.signalCode === null
}

function resolveDrainingExitCode(code: number | null): ExitCode {
  if (code === ExitCode.FATAL_STARTUP || code === ExitCode.FORCED_HALT) {
    return code
  }
  return ExitCode.OK
}

function formatUnexpectedCrashReason(
  code: number | null,
  signal: NodeJS.Signals | null,
  reapReason: ReapReason,
): string {
  if (reapReason === ReapReason.HEARTBEAT_TIMEOUT) return '心跳假死回收'
  if (reapReason === ReapReason.STARTUP_TIMEOUT) return '启动超时回收'
  return signal !== null ? `信号 ${signal}` : `退出码 ${String(code)}`
}

/**
 * Lightweight dual-process Supervisor managing an Elysia-AI Worker child process over Node IPC.
 *
 * Enforces deterministic exit-code handling (`0` clean stop, `1` fatal startup halt without
 * restart, `51` zero-backoff L2 reload, `52` forced halt without restart, other non-zero
 * codes/signals/reaped timeouts via crash backoff), startup readiness grace before periodic
 * IPC heartbeat reaping (`SIGTERM` -> `SIGKILL`), rolling-window crash circuit breaking, and
 * cross-platform graceful `SIGINT`/`SIGTERM` forwarding.
 */
export class ProcessSupervisor {
  readonly #options: SupervisorOptions
  readonly #config: ResolvedSupervisorConfig
  readonly #writeStdout: (line: string) => void
  readonly #writeStderr: (line: string) => void
  readonly #crashTimestamps: number[] = []
  readonly #reloadTimestamps: number[] = []
  readonly #timers: WorkerTimers = {
    startupGrace: undefined,
    heartbeat: undefined,
    stableUptime: undefined,
    forceKill: undefined,
    shutdownFuse: undefined,
    backoff: undefined,
  }

  #state: SupervisorState = SupervisorState.IDLE
  #activeChild: ChildProcess | null = null
  #spawnCount = 0
  #consecutiveCrashCount = 0
  #missedHeartbeats = 0
  #isAwaitingPong = false
  #hasReachedReady = false
  #reapReason: ReapReason = ReapReason.NONE
  #lastFatalSummary: WorkerFatalSummaryIpcMessage | null = null
  #lastRssBytes: number | null = null
  #lastEventLoopLagMs: number | null = null
  #sigintCount = 0
  #runPromise: Promise<ExitCode> | null = null
  #resolveRun: ((code: ExitCode) => void) | null = null
  #hasAttachedSignals = false
  #hasAttachedErrorHandlers = false

  readonly #onProcessSigint = (): void => {
    this.#handleProcessSignal(SIGNAL_SIGINT)
  }

  readonly #onProcessSigterm = (): void => {
    this.#handleProcessSignal(SIGNAL_SIGTERM)
  }

  readonly #onProcessUncaughtException = (error: Error): void => {
    this.#handleSupervisorFatalError(PROCESS_UNCAUGHT_EXCEPTION_EVENT, error)
  }

  readonly #onProcessUnhandledRejection = (reason: unknown): void => {
    this.#handleSupervisorFatalError(PROCESS_UNHANDLED_REJECTION_EVENT, reason)
  }

  /**
   * Construct a {@link ProcessSupervisor}.
   *
   * @param options - Worker script path, IPC timing budgets, and lifecycle hooks.
   */
  constructor(options: SupervisorOptions) {
    this.#options = options
    this.#config = resolveSupervisorConfig(options)
    const writers = resolveCliOutputWriters(options)
    this.#writeStdout = writers.writeStdout
    this.#writeStderr = writers.writeStderr
  }

  /** Current supervisor lifecycle state. */
  get state(): SupervisorState {
    return this.#state
  }

  /** Cumulative number of Worker child processes spawned during this run. */
  get spawnCount(): number {
    return this.#spawnCount
  }

  /** Current OS process ID of the active Worker, or `undefined` when none is running. */
  get activeWorkerPid(): number | undefined {
    return this.#activeChild?.pid
  }

  /**
   * Start supervising the configured Worker process until clean shutdown, fatal halt,
   * or crash circuit-breaker termination.
   *
   * Calling `run()` while already running returns the existing lifecycle promise.
   *
   * @returns Deterministic {@link ExitCode}.
   */
  run(): Promise<ExitCode> {
    if (this.#runPromise !== null) {
      return this.#runPromise
    }
    this.#runPromise = new Promise<ExitCode>((resolve) => {
      this.#resolveRun = resolve
    })
    if (this.#config.shouldAttachProcessSignals) {
      this.#attachProcessSignals()
    }
    if (this.#config.shouldAttachProcessErrorHandlers) {
      this.#attachProcessErrorHandlers()
    }
    this.#spawnWorker()
    return this.#runPromise
  }

  /**
   * Forward an IPC command (for example `supervisor:dev-change`) to the active Worker.
   *
   * @param message - Typed {@link SupervisorIpcMessage}.
   * @returns `true` if delivered onto an open Worker IPC channel.
   */
  sendMessage(message: SupervisorIpcMessage): boolean {
    if (this.#activeChild === null) return false
    return sendIpcMessageToChild(this.#activeChild, message)
  }

  /**
   * Initiate graceful shutdown, forwarding `supervisor:shutdown` over IPC (and POSIX
   * signal when not on Windows) and waiting for the Worker's 6-step shutdown sequence.
   *
   * @param signal - Shutdown signal label (`'SIGINT'` or `'SIGTERM'`, defaults to `'SIGTERM'`).
   * @returns Final supervisor {@link ExitCode}.
   */
  async shutdown(signal: ShutdownSignalName = SIGNAL_SIGTERM): Promise<ExitCode> {
    if (this.#runPromise === null) {
      this.#state = SupervisorState.STOPPED
      return ExitCode.OK
    }
    this.#beginGracefulDrain(signal)
    return this.#runPromise
  }

  #attachProcessSignals(): void {
    if (this.#hasAttachedSignals) return
    this.#hasAttachedSignals = true
    process.on(SIGNAL_SIGINT, this.#onProcessSigint)
    process.on(SIGNAL_SIGTERM, this.#onProcessSigterm)
  }

  #detachProcessSignals(): void {
    if (!this.#hasAttachedSignals) return
    this.#hasAttachedSignals = false
    process.off(SIGNAL_SIGINT, this.#onProcessSigint)
    process.off(SIGNAL_SIGTERM, this.#onProcessSigterm)
  }

  #attachProcessErrorHandlers(): void {
    if (this.#hasAttachedErrorHandlers) return
    this.#hasAttachedErrorHandlers = true
    process.on(PROCESS_UNCAUGHT_EXCEPTION_EVENT, this.#onProcessUncaughtException)
    process.on(PROCESS_UNHANDLED_REJECTION_EVENT, this.#onProcessUnhandledRejection)
  }

  #detachProcessErrorHandlers(): void {
    if (!this.#hasAttachedErrorHandlers) return
    this.#hasAttachedErrorHandlers = false
    process.off(PROCESS_UNCAUGHT_EXCEPTION_EVENT, this.#onProcessUncaughtException)
    process.off(PROCESS_UNHANDLED_REJECTION_EVENT, this.#onProcessUnhandledRejection)
  }

  #handleSupervisorFatalError(source: string, error: unknown): void {
    const redactedMessage = createSecretRedactor().redactString(formatCliError(error))
    this.#writeStderr(`Supervisor 致命未捕获异常 [${source}]：${redactedMessage}`)
    this.#forceKillActiveChild()
    this.#finishRun(ExitCode.FATAL_STARTUP)
  }

  #handleProcessSignal(signal: ShutdownSignalName): void {
    if (signal === SIGNAL_SIGINT) {
      this.#sigintCount += 1
      if (
        this.#state === SupervisorState.DRAINING &&
        this.#sigintCount >= FORCE_KILL_SIGINT_THRESHOLD
      ) {
        this.#writeStderr('收到连续第二次 SIGINT，立即强制结束 Worker。')
        this.#forceKillActiveChild()
        return
      }
    }
    this.#beginGracefulDrain(signal)
  }

  #beginGracefulDrain(signal: ShutdownSignalName): void {
    if (this.#state === SupervisorState.STOPPED || this.#state === SupervisorState.DRAINING) {
      return
    }
    this.#state = SupervisorState.DRAINING
    this.#clearNonShutdownTimers()

    if (!isChildAlive(this.#activeChild)) {
      this.#finishRun(ExitCode.OK)
      return
    }

    const child = this.#activeChild
    const hasSentIpc = sendIpcMessageToChild(child, {
      type: SupervisorIpcMessageType.SHUTDOWN,
      signal,
      deadlineMs: this.#config.shutdownTimeoutMs,
    })
    if (process.platform !== WINDOWS_PLATFORM || !hasSentIpc) {
      child.kill(signal)
    }

    this.#timers.shutdownFuse = setTimeout(() => {
      if (this.#activeChild === child && isChildAlive(child)) {
        this.#writeStderr(
          `Worker 优雅关机超过 ${String(this.#config.shutdownTimeoutMs)}ms，执行 SIGKILL 兜底回收。`,
        )
        child.kill(SIGNAL_SIGKILL)
      }
    }, this.#config.shutdownTimeoutMs)
    this.#timers.shutdownFuse.unref?.()
  }

  #forceKillActiveChild(): void {
    if (isChildAlive(this.#activeChild)) {
      this.#activeChild.kill(SIGNAL_SIGKILL)
    }
  }

  #spawnWorker(): void {
    if (this.#state === SupervisorState.DRAINING || this.#state === SupervisorState.STOPPED) {
      return
    }
    this.#state = SupervisorState.SPAWNING
    this.#resetWorkerTracking()

    const forkOptions: ForkOptions = {
      cwd: this.#config.cwd,
      env: {
        ...this.#config.env,
        ELYSIA_SUPERVISED: ENV_SUPERVISED_FLAG,
        ELYSIA_MODE: this.#config.mode,
      },
      execArgv: [...this.#config.execArgv],
      stdio: this.#config.stdio === 'inherit' ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'pipe',
    }
    const child = this.#config.forkFn(
      this.#config.entryScript,
      [...this.#config.workerArgs],
      forkOptions,
    )
    this.#activeChild = child
    this.#spawnCount += 1
    this.#state = SupervisorState.RUNNING

    this.#attachChildListeners(child)
    if (this.#config.stdio === 'pipe') {
      child.stdout?.resume()
      child.stderr?.resume()
    }
    this.#startStartupGraceTimer(child)
    this.#options.onWorkerSpawned?.({ pid: child.pid, spawnCount: this.#spawnCount })
  }

  #resetWorkerTracking(): void {
    this.#missedHeartbeats = 0
    this.#isAwaitingPong = false
    this.#hasReachedReady = false
    this.#reapReason = ReapReason.NONE
    this.#lastFatalSummary = null
    this.#lastRssBytes = null
    this.#lastEventLoopLagMs = null
  }

  #attachChildListeners(child: ChildProcess): void {
    child.on(CHILD_EVENT_MESSAGE, (rawMessage: unknown) => {
      if (this.#activeChild !== child || !isWorkerIpcMessage(rawMessage)) return
      this.#handleWorkerMessage(child, rawMessage)
    })

    child.once(CHILD_EVENT_ERROR, (error: Error) => {
      if (this.#activeChild !== child) return
      this.#writeStderr(`Worker 进程通道异常：${error.message}`)
      if (child.pid === undefined) {
        this.#handleWorkerExit(child, ExitCode.FATAL_STARTUP, null)
      }
    })

    child.once(CHILD_EVENT_EXIT, (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.#activeChild !== child) return
      this.#handleWorkerExit(child, code, signal)
    })
  }

  #handleWorkerMessage(child: ChildProcess, message: WorkerIpcMessage): void {
    switch (message.type) {
      case WorkerIpcMessageType.READY:
        if (this.#state !== SupervisorState.RUNNING) return
        this.#state = SupervisorState.READY
        this.#hasReachedReady = true
        this.#clearTimer('startupGrace')
        this.#isAwaitingPong = false
        this.#missedHeartbeats = 0
        this.#startHeartbeatMonitor(child)
        this.#scheduleStableUptimeReset(child)
        this.#options.onWorkerReady?.(message)
        return
      case WorkerIpcMessageType.PONG:
        this.#isAwaitingPong = false
        this.#missedHeartbeats = 0
        this.#lastRssBytes = message.rssBytes
        this.#lastEventLoopLagMs = message.eventLoopLagMs
        return
      case WorkerIpcMessageType.FATAL_SUMMARY:
        this.#lastFatalSummary = message
        return
      case WorkerIpcMessageType.REQUEST_RELOAD:
        this.#writeStdout(`收到 Worker 受控热重载请求（${message.tier}）：${message.reason}`)
    }
  }

  #scheduleStableUptimeReset(child: ChildProcess): void {
    if (this.#timers.stableUptime !== undefined) {
      clearTimeout(this.#timers.stableUptime)
    }
    this.#timers.stableUptime = setTimeout(() => {
      if (this.#activeChild !== child) return
      this.#consecutiveCrashCount = 0
      this.#crashTimestamps.length = 0
    }, this.#config.stableUptimeMs)
    this.#timers.stableUptime.unref?.()
  }

  #startStartupGraceTimer(child: ChildProcess): void {
    if (this.#config.startupTimeoutMs <= 0) return
    this.#clearTimer('startupGrace')
    this.#timers.startupGrace = setTimeout(() => {
      if (this.#activeChild !== child || this.#state !== SupervisorState.RUNNING) return
      this.#reapStartupTimedOutWorker(child)
    }, this.#config.startupTimeoutMs)
    this.#timers.startupGrace.unref?.()
  }

  #startHeartbeatMonitor(child: ChildProcess): void {
    if (this.#config.heartbeatIntervalMs <= 0) return
    this.#clearTimer('heartbeat')
    this.#timers.heartbeat = setInterval(() => {
      if (this.#activeChild !== child || this.#state === SupervisorState.DRAINING) return
      this.#onHeartbeatTick(child)
    }, this.#config.heartbeatIntervalMs)
    this.#timers.heartbeat.unref?.()
  }

  #onHeartbeatTick(child: ChildProcess): void {
    if (this.#isAwaitingPong) {
      this.#missedHeartbeats += 1
      if (this.#missedHeartbeats >= this.#config.maxMissedHeartbeats) {
        this.#reapFrozenWorker(child)
        return
      }
    }
    const isPingSent = sendIpcMessageToChild(child, {
      type: SupervisorIpcMessageType.PING,
      ts: this.#config.now(),
    })
    this.#isAwaitingPong = true
    if (!isPingSent) {
      this.#missedHeartbeats += 1
      if (this.#missedHeartbeats >= this.#config.maxMissedHeartbeats) {
        this.#reapFrozenWorker(child)
      }
    }
  }

  #terminateChildWithForceKillFallback(child: ChildProcess): void {
    if (!isChildAlive(child)) return
    child.kill(SIGNAL_SIGTERM)
    this.#timers.forceKill = setTimeout(() => {
      if (this.#activeChild === child && isChildAlive(child)) {
        child.kill(SIGNAL_SIGKILL)
      }
    }, this.#config.forceKillGraceMs)
    this.#timers.forceKill.unref?.()
  }

  #reapStartupTimedOutWorker(child: ChildProcess): void {
    if (this.#reapReason !== ReapReason.NONE) return
    this.#reapReason = ReapReason.STARTUP_TIMEOUT
    this.#clearTimer('startupGrace')
    this.#clearTimer('heartbeat')

    const snapshot: StartupTimeoutSnapshot = Object.freeze({
      pid: child.pid,
      timeoutMs: this.#config.startupTimeoutMs,
    })
    this.#writeStderr(
      `Worker (pid=${String(child.pid ?? 'unknown')}) 启动超过 ${String(snapshot.timeoutMs)}ms 未发送 ready，判定启动超时并执行回收。`,
    )
    this.#options.onStartupTimeout?.(snapshot)
    this.#terminateChildWithForceKillFallback(child)
  }

  #reapFrozenWorker(child: ChildProcess): void {
    if (this.#reapReason !== ReapReason.NONE) return
    this.#reapReason = ReapReason.HEARTBEAT_TIMEOUT
    this.#clearTimer('startupGrace')
    this.#clearTimer('heartbeat')

    const snapshot: HeartbeatTimeoutSnapshot = Object.freeze({
      pid: child.pid,
      missedCount: this.#missedHeartbeats,
      lastRssBytes: this.#lastRssBytes,
      lastEventLoopLagMs: this.#lastEventLoopLagMs,
    })
    this.#writeStderr(
      `Worker (pid=${String(child.pid ?? 'unknown')}) 连续 ${String(snapshot.missedCount)} 次 IPC 心跳超时，判定事件循环假死并执行回收。`,
    )
    this.#options.onHeartbeatTimeout?.(snapshot)
    this.#terminateChildWithForceKillFallback(child)
  }

  #handleWorkerExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    const reapReason = this.#reapReason
    const isReaped = reapReason !== ReapReason.NONE
    const fatalSummary = this.#lastFatalSummary
    this.#clearAllTimers()
    this.#activeChild = null

    this.#options.onWorkerExit?.(
      Object.freeze({
        pid: child.pid,
        code,
        signal,
        spawnCount: this.#spawnCount,
        isReapedForHeartbeatTimeout: reapReason === ReapReason.HEARTBEAT_TIMEOUT,
        isReapedForStartupTimeout: reapReason === ReapReason.STARTUP_TIMEOUT,
      }),
    )

    if (this.#state === SupervisorState.DRAINING) {
      this.#finishRun(resolveDrainingExitCode(code))
      return
    }
    if (!isReaped && code === ExitCode.OK) {
      this.#finishRun(ExitCode.OK)
      return
    }
    if (!isReaped && code === ExitCode.CONTROLLED_RELOAD) {
      this.#handleControlledReload()
      return
    }
    if (!isReaped && code === ExitCode.FORCED_HALT) {
      this.#writeStderr('Worker 以强制安全停机码 52 退出，Supervisor 停止重启。')
      this.#finishRun(ExitCode.FORCED_HALT)
      return
    }
    const isFatalStartupExit =
      !isReaped &&
      code === ExitCode.FATAL_STARTUP &&
      (!this.#hasReachedReady || fatalSummary !== null)
    if (isFatalStartupExit) {
      const diagnostic =
        fatalSummary !== null
          ? `Worker 启动致命错误 [${fatalSummary.code}]：${fatalSummary.message}`
          : 'Worker 以启动/配置致命错误码 1 退出，Supervisor 停止重启。'
      this.#writeStderr(diagnostic)
      this.#finishRun(ExitCode.FATAL_STARTUP)
      return
    }

    this.#handleUnexpectedCrash(code, signal, reapReason)
  }

  #handleControlledReload(): void {
    const nowMs = this.#config.now()
    const cutoffMs = nowMs - this.#config.reloadWindowMs
    while (this.#reloadTimestamps.length > 0 && (this.#reloadTimestamps[0] ?? 0) < cutoffMs) {
      this.#reloadTimestamps.shift()
    }
    this.#reloadTimestamps.push(nowMs)
    if (this.#reloadTimestamps.length > this.#config.maxReloadsInWindow) {
      const snapshot: CircuitBreakerSnapshot = Object.freeze({
        crashesInWindow: this.#reloadTimestamps.length,
        windowMs: this.#config.reloadWindowMs,
      })
      this.#writeStderr(
        `Worker 在 ${String(snapshot.windowMs)}ms 内连续触发控制重载（退出码 51）${String(snapshot.crashesInWindow)} 次，超出上限 ${String(this.#config.maxReloadsInWindow)}，触发重载熔断并停止重启。`,
      )
      this.#options.onCircuitBreakerOpen?.(snapshot)
      this.#finishRun(ExitCode.FATAL_STARTUP)
      return
    }

    this.#state = SupervisorState.CONTROLLED_RELOAD
    this.#consecutiveCrashCount = 0
    this.#crashTimestamps.length = 0
    this.#spawnWorker()
  }

  #handleUnexpectedCrash(
    code: number | null,
    signal: NodeJS.Signals | null,
    reapReason: ReapReason,
  ): void {
    const nowMs = this.#config.now()
    const cutoffMs = nowMs - this.#config.crashWindowMs
    while (this.#crashTimestamps.length > 0 && (this.#crashTimestamps[0] ?? 0) < cutoffMs) {
      this.#crashTimestamps.shift()
    }
    this.#crashTimestamps.push(nowMs)
    this.#consecutiveCrashCount += 1

    if (this.#crashTimestamps.length >= this.#config.maxCrashesInWindow) {
      const snapshot: CircuitBreakerSnapshot = Object.freeze({
        crashesInWindow: this.#crashTimestamps.length,
        windowMs: this.#config.crashWindowMs,
      })
      this.#writeStderr(
        `Worker 在 ${String(snapshot.windowMs)}ms 内连续异常崩溃 ${String(snapshot.crashesInWindow)} 次，触发崩溃熔断并停止重启。`,
      )
      this.#options.onCircuitBreakerOpen?.(snapshot)
      this.#finishRun(ExitCode.FATAL_STARTUP)
      return
    }

    const delayMs = computeCrashBackoffMs(
      this.#consecutiveCrashCount,
      this.#config.backoffBaseMs,
      this.#config.backoffMaxMs,
    )
    const reasonLabel = formatUnexpectedCrashReason(code, signal, reapReason)
    this.#writeStderr(`Worker 异常退出（${reasonLabel}），${String(delayMs)}ms 后执行退避重启。`)
    this.#state = SupervisorState.CRASH_BACKOFF
    this.#timers.backoff = setTimeout(() => {
      this.#timers.backoff = undefined
      this.#spawnWorker()
    }, delayMs)
  }

  #clearTimer(key: keyof WorkerTimers): void {
    const handle = this.#timers[key]
    if (handle === undefined) return
    if (key === 'heartbeat') {
      clearInterval(handle)
    } else {
      clearTimeout(handle)
    }
    this.#timers[key] = undefined
  }

  #clearNonShutdownTimers(): void {
    this.#clearTimer('startupGrace')
    this.#clearTimer('heartbeat')
    this.#clearTimer('stableUptime')
    this.#clearTimer('forceKill')
    this.#clearTimer('backoff')
  }

  #clearAllTimers(): void {
    this.#clearNonShutdownTimers()
    this.#clearTimer('shutdownFuse')
  }

  #finishRun(exitCode: ExitCode): void {
    this.#clearAllTimers()
    this.#detachProcessSignals()
    this.#detachProcessErrorHandlers()
    this.#state = SupervisorState.STOPPED
    const resolve = this.#resolveRun
    this.#resolveRun = null
    resolve?.(exitCode)
  }
}

/**
 * Convenience helper constructing and running a {@link ProcessSupervisor} until completion.
 *
 * @param options - Supervisor configuration options.
 * @returns Final deterministic {@link ExitCode}.
 */
export function runSupervisor(options: SupervisorOptions): Promise<ExitCode> {
  return new ProcessSupervisor(options).run()
}
