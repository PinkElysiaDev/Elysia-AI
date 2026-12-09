/**
 * Native Live2D executor lifecycle manager supporting `managed` and `attach` modes.
 *
 * - `managed`: verifies the loopback port is not occupied by an unmanaged process, spawns
 *   `elysia-live2d-executor` with pinned `--port`, `--models-dir`, and `--bg-dir` flags
 *   plus `ELYSIA_LIVE2D_TOKEN` injected via child process environment (never `--token` in argv),
 *   polls readiness every 300ms (15s timeout), restarts crashes with capped exponential backoff
 *   (`5s -> 60s`), and performs graceful `system.shutdown` (2s grace) with `SIGKILL` fallback on stop.
 * - `attach`: connects to an externally managed executor and reconnects on transport loss
 *   without spawning or killing any OS child process.
 */

import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import {
  createLive2dError,
  DEFAULT_LIVE2D_HOST,
  formatLive2dErrorMessage,
  Live2dErrorCode,
  Live2dExecutorMode,
  Live2dExecutorState,
  type Live2dExecutorStateEvent,
} from './config.ts'
import {
  DEFAULT_LIVE2D_SHUTDOWN_TIMEOUT_MS,
  type Live2dHelloInfo,
  type Live2dRpcClient,
} from './rpc-client.ts'

/** Default readiness probe interval after spawning (`300ms`). */
export const DEFAULT_LIVE2D_PROBE_INTERVAL_MS = 300

/** Default maximum startup wait time after spawning (`15s`). */
export const DEFAULT_LIVE2D_STARTUP_TIMEOUT_MS = 15_000

/** Default single TCP port probe timeout (`250ms`). */
export const DEFAULT_LIVE2D_PORT_PROBE_TIMEOUT_MS = 250

/** Default initial crash-recovery / reconnect backoff delay (`5s`). */
export const DEFAULT_LIVE2D_RECONNECT_BASE_MS = 5_000

/** Default maximum crash-recovery / reconnect backoff ceiling (`60s`). */
export const DEFAULT_LIVE2D_RECONNECT_MAX_MS = 60_000

/** Environment variable carrying the Bearer token to a managed `elysia-live2d-executor` child. */
export const LIVE2D_TOKEN_ENV_VAR = 'ELYSIA_LIVE2D_TOKEN' as const

const BACKOFF_MULTIPLIER = 2
const FORCE_KILL_SETTLE_MS = 500
const PORT_CLI_FLAG = '--port'
const MODELS_DIR_CLI_FLAG = '--models-dir'
const BG_DIR_CLI_FLAG = '--bg-dir'
const HEADLESS_CLI_FLAG = '--headless'
const SIGKILL_SIGNAL = 'SIGKILL' as const

/**
 * Minimal child-process handle contract satisfied by Node's `ChildProcess` and test doubles.
 */
export interface ManagedLive2dChildProcess {
  /** OS process identifier when spawned successfully. */
  readonly pid?: number
  /** Numeric exit code once exited, or `null` while running / terminated by signal. */
  readonly exitCode: number | null
  /** Whether a termination signal has already been dispatched. */
  readonly killed: boolean
  /** Send a termination signal to the child process. */
  kill(signal?: NodeJS.Signals | number): boolean
  /** Attach a one-shot exit listener. */
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  /** Attach a one-shot spawn-error listener. */
  once(event: 'error', listener: (error: Error) => void): this
  /** Remove an exit listener. */
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  /** Remove a spawn-error listener. */
  off(event: 'error', listener: (error: Error) => void): this
}

/** Injectable TCP port readiness probe callback. */
export type Live2dPortProbeFn = (host: string, port: number) => Promise<boolean>

/** Spawn environment options forwarded when launching a managed `elysia-live2d-executor`. */
export interface Live2dProcessSpawnOptions {
  /** Child process environment carrying `ELYSIA_LIVE2D_TOKEN` (never passed in argv). */
  readonly env: Readonly<Record<string, string | undefined>>
}

/** Injectable process spawner callback. */
export type Live2dProcessSpawnFn = (
  executablePath: string,
  args: readonly string[],
  options?: Live2dProcessSpawnOptions,
) => ManagedLive2dChildProcess

/**
 * Construction options for {@link Live2dProcessManager}.
 */
export interface Live2dProcessManagerOptions {
  /** Executor hosting mode (`managed` or `attach`). */
  readonly mode: Live2dExecutorMode
  /** Path to the native `elysia-live2d-executor` binary for `managed` mode. */
  readonly executablePath: string
  /** Loopback host address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Loopback TCP port where the executor listens. */
  readonly port: number
  /** Bearer token injected to a spawned executor via `ELYSIA_LIVE2D_TOKEN` env var. */
  readonly token: string
  /** Resolved absolute whitelisted models directory passed via `--models-dir`. */
  readonly modelsDir: string
  /** Resolved absolute stage background directory passed via `--bg-dir`. */
  readonly stageBackgroundDir: string
  /** Whether to pass `--headless` when spawning the native executor. */
  readonly isHeadless?: boolean
  /** Underlying WS JSON-RPC 2.0 client coordinated by this manager. */
  readonly rpcClient: Live2dRpcClient
  /** Readiness poll interval in milliseconds after spawn (defaults to `300`). */
  readonly probeIntervalMs?: number
  /** Startup readiness timeout in milliseconds after spawn (defaults to `15000`). */
  readonly startupTimeoutMs?: number
  /** Graceful `system.shutdown` timeout before force-kill in milliseconds (defaults to `2000`). */
  readonly shutdownTimeoutMs?: number
  /** Initial crash-recovery backoff delay in milliseconds (defaults to `5000`). */
  readonly reconnectBaseDelayMs?: number
  /** Maximum crash-recovery backoff ceiling in milliseconds (defaults to `60000`). */
  readonly reconnectMaxDelayMs?: number
  /** Optional custom port probe function. */
  readonly probePort?: Live2dPortProbeFn
  /** Optional custom process spawner. */
  readonly spawnProcess?: Live2dProcessSpawnFn
  /** Callback invoked on every lifecycle state transition. */
  readonly onStateChange?: (event: Live2dExecutorStateEvent) => void
  /** Callback invoked after each successful connect + `system.hello` handshake. */
  readonly onOnline?: (hello: Live2dHelloInfo) => void | Promise<void>
  /** Optional injectable wall clock returning UTC milliseconds. */
  readonly now?: () => number
}

function defaultSpawnProcess(
  executablePath: string,
  args: readonly string[],
  options?: Live2dProcessSpawnOptions,
): ManagedLive2dChildProcess {
  return spawn(executablePath, [...args], {
    windowsHide: true,
    stdio: 'ignore',
    env: options?.env,
  })
}

function sleepWithAbort(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      createLive2dError({
        code: Live2dErrorCode.RPC_ABORTED,
        message: 'Live2D executor readiness wait aborted',
        cause: signal.reason,
      }),
    )
  }

  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(
        createLive2dError({
          code: Live2dErrorCode.RPC_ABORTED,
          message: 'Live2D executor readiness wait aborted',
          cause: signal.reason,
        }),
      )
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveSleep()
    }, durationMs)

    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Compute capped exponential backoff delay in milliseconds (`5s -> 10s -> 20s -> 40s -> 60s`).
 *
 * @param attempt - Zero-based consecutive retry attempt index.
 * @param baseDelayMs - Initial retry delay in milliseconds (defaults to `5000`).
 * @param maxDelayMs - Maximum retry delay ceiling in milliseconds (defaults to `60000`).
 * @returns Computed delay in milliseconds.
 */
export function computeReconnectBackoffMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_LIVE2D_RECONNECT_BASE_MS,
  maxDelayMs: number = DEFAULT_LIVE2D_RECONNECT_MAX_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt))
  return Math.min(maxDelayMs, baseDelayMs * BACKOFF_MULTIPLIER ** safeAttempt)
}

/**
 * Probe whether a TCP server is accepting connections on `host:port`.
 *
 * @param host - Target loopback host address.
 * @param port - Target TCP port.
 * @param timeoutMs - Connection probe timeout in milliseconds (defaults to `250`).
 * @returns `true` if a TCP connection succeeds before timeout, `false` otherwise.
 */
export function isLoopbackPortListening(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_LIVE2D_PORT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let isSettled = false
    const socket = createConnection({ host, port })

    const finish = (isOpen: boolean): void => {
      if (isSettled) return
      isSettled = true
      socket.destroy()
      resolveProbe(isOpen)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function waitForChildExit(child: ManagedLive2dChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true)

  return new Promise<boolean>((resolveExit) => {
    let isSettled = false
    const finish = (hasExited: boolean): void => {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolveExit(hasExited)
    }

    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', onExit)
  })
}

/**
 * Coordinates spawning, readiness probing, WS reconnection with exponential backoff,
 * and graceful-then-forced teardown of the native `elysia-live2d-executor` process.
 */
export class Live2dProcessManager {
  private readonly mode: Live2dExecutorMode
  private readonly executablePath: string
  private readonly host: string
  private readonly port: number
  private readonly token: string
  private readonly modelsDir: string
  private readonly stageBackgroundDir: string
  private readonly isHeadless: boolean
  private readonly rpcClient: Live2dRpcClient
  private readonly probeIntervalMs: number
  private readonly startupTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly probePort: Live2dPortProbeFn
  private readonly spawnProcess: Live2dProcessSpawnFn
  private readonly onStateChange: ((event: Live2dExecutorStateEvent) => void) | undefined
  private readonly onOnline: ((hello: Live2dHelloInfo) => void | Promise<void>) | undefined
  private readonly now: () => number

  private currentState: Live2dExecutorState = Live2dExecutorState.STOPPED
  private isStopped = true
  private isConnecting = false
  private isRecoveryScheduled = false
  private reconnectAttempt = 0
  private lifecycleAbort: AbortController | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private managedChild: ManagedLive2dChildProcess | null = null
  private detachChildListeners: (() => void) | null = null

  /**
   * Construct a {@link Live2dProcessManager}.
   *
   * @param options - Executor mode, binary path, whitelist dirs, timeouts, RPC client, and hooks.
   */
  constructor(options: Live2dProcessManagerOptions) {
    this.mode = options.mode
    this.executablePath = options.executablePath
    this.host = options.host ?? DEFAULT_LIVE2D_HOST
    this.port = options.port
    this.token = options.token
    this.modelsDir = options.modelsDir
    this.stageBackgroundDir = options.stageBackgroundDir
    this.isHeadless = options.isHeadless ?? false
    this.rpcClient = options.rpcClient
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_LIVE2D_PROBE_INTERVAL_MS
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_LIVE2D_STARTUP_TIMEOUT_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_LIVE2D_SHUTDOWN_TIMEOUT_MS
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_LIVE2D_RECONNECT_BASE_MS
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_LIVE2D_RECONNECT_MAX_MS
    this.probePort = options.probePort ?? isLoopbackPortListening
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
    this.onStateChange = options.onStateChange
    this.onOnline = options.onOnline
    this.now = options.now ?? Date.now
  }

  /** Latest reported {@link Live2dExecutorState}. */
  get state(): Live2dExecutorState {
    return this.currentState
  }

  /** Whether this manager currently tracks a live spawned OS child process. */
  get hasManagedChild(): boolean {
    return this.managedChild !== null && this.managedChild.exitCode === null
  }

  /**
   * Start the executor (spawning if needed in `managed` mode) and establish the WS RPC session.
   *
   * @param signal - Optional caller cancellation signal.
   * @returns Validated {@link Live2dHelloInfo} from `system.hello`.
   */
  async start(signal?: AbortSignal): Promise<Live2dHelloInfo> {
    this.isStopped = false
    this.isRecoveryScheduled = false
    this.reconnectAttempt = 0
    this.lifecycleAbort = new AbortController()
    const combinedSignal =
      signal !== undefined
        ? AbortSignal.any([this.lifecycleAbort.signal, signal])
        : this.lifecycleAbort.signal

    this.transitionState(Live2dExecutorState.STARTING)
    try {
      return await this.connectAndActivate(combinedSignal)
    } catch (error: unknown) {
      this.transitionState(Live2dExecutorState.ERROR, formatLive2dErrorMessage(error))
      throw error
    }
  }

  /**
   * Notify the process manager that the active WS transport disconnected unexpectedly.
   *
   * @param reason - Diagnostic reason describing the disconnect.
   */
  notifyTransportDisconnected(reason: string): void {
    this.triggerRecovery(reason)
  }

  /**
   * Gracefully stop the managed executor (`system.shutdown` up to 2s, `SIGKILL` fallback),
   * cancel pending reconnect timers, and disconnect the WS RPC client.
   */
  async stop(): Promise<void> {
    this.isStopped = true
    this.isRecoveryScheduled = false
    this.clearReconnectTimer()
    this.lifecycleAbort?.abort()
    this.lifecycleAbort = null

    await this.shutdownManagedExecutor()
    this.rpcClient.disconnect()
    this.transitionState(Live2dExecutorState.STOPPED)
  }

  private buildSpawnArgs(): readonly string[] {
    const args: string[] = [
      PORT_CLI_FLAG,
      String(this.port),
      MODELS_DIR_CLI_FLAG,
      this.modelsDir,
      BG_DIR_CLI_FLAG,
      this.stageBackgroundDir,
    ]
    if (this.isHeadless) args.push(HEADLESS_CLI_FLAG)
    return args
  }

  private buildSpawnEnv(): Readonly<Record<string, string | undefined>> {
    return {
      ...process.env,
      [LIVE2D_TOKEN_ENV_VAR]: this.token,
    }
  }

  private async connectAndActivate(signal: AbortSignal): Promise<Live2dHelloInfo> {
    this.isConnecting = true
    try {
      if (this.mode === Live2dExecutorMode.MANAGED) {
        await this.ensureManagedExecutorListening(signal)
      }

      const hello = await this.rpcClient.connect(signal)
      this.reconnectAttempt = 0
      this.isRecoveryScheduled = false
      this.transitionState(Live2dExecutorState.ONLINE)
      await this.onOnline?.(hello)
      return hello
    } catch (error: unknown) {
      await this.forceKillManagedChild()
      this.rpcClient.disconnect()
      throw error
    } finally {
      this.isConnecting = false
    }
  }

  private async ensureManagedExecutorListening(signal: AbortSignal): Promise<void> {
    if (this.hasManagedChild && this.managedChild !== null) {
      if (await this.probePort(this.host, this.port)) return
      await this.waitForExecutorReady(this.managedChild, signal)
      return
    }

    // Security guard: in managed mode, NEVER transmit our Bearer token to an unmanaged
    // process that is already occupying the target loopback port (prevents local port hijacking).
    if (await this.probePort(this.host, this.port)) {
      throw createLive2dError({
        code: Live2dErrorCode.EXECUTOR_START_FAILED,
        message: `Refusing to connect in managed mode: loopback port ${this.host}:${String(this.port)} is already occupied by an unmanaged process`,
        details: { host: this.host, port: this.port },
      })
    }

    const binaryPath = this.executablePath.trim()
    if (binaryPath.length === 0) {
      throw createLive2dError({
        code: Live2dErrorCode.EXECUTOR_START_FAILED,
        message: 'Managed Live2D mode requires executablePath when executor port is not listening',
        details: { host: this.host, port: this.port },
      })
    }

    const child = this.spawnProcess(binaryPath, this.buildSpawnArgs(), {
      env: this.buildSpawnEnv(),
    })
    this.attachManagedChild(child)
    await this.waitForExecutorReady(child, signal)
  }

  private attachManagedChild(child: ManagedLive2dChildProcess): void {
    this.detachChildListeners?.()
    this.managedChild = child

    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      this.rpcClient.disconnect()
      this.triggerRecovery(
        `Managed Live2D executor exited unexpectedly (code=${String(code)}, signal=${String(exitSignal)})`,
      )
    }

    const onError = (error: Error): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      this.rpcClient.disconnect()
      this.triggerRecovery(`Managed Live2D executor process error: ${error.message}`)
    }

    child.once('exit', onExit)
    child.once('error', onError)
    this.detachChildListeners = () => {
      child.off('exit', onExit)
      child.off('error', onError)
      this.detachChildListeners = null
    }
  }

  private async waitForExecutorReady(
    child: ManagedLive2dChildProcess,
    signal: AbortSignal,
  ): Promise<void> {
    const deadlineMs = this.now() + this.startupTimeoutMs

    while (!signal.aborted) {
      if (child.exitCode !== null || this.managedChild !== child) {
        throw createLive2dError({
          code: Live2dErrorCode.EXECUTOR_START_FAILED,
          message: `Live2D executor exited before listening on ${this.host}:${String(this.port)}`,
          details: { exitCode: child.exitCode, port: this.port },
        })
      }
      if (await this.probePort(this.host, this.port)) return

      const remainingMs = deadlineMs - this.now()
      if (remainingMs <= 0) {
        throw createLive2dError({
          code: Live2dErrorCode.EXECUTOR_START_FAILED,
          message: `Live2D executor failed to open ${this.host}:${String(this.port)} within ${String(this.startupTimeoutMs)}ms`,
          details: { timeoutMs: this.startupTimeoutMs, port: this.port },
        })
      }
      await sleepWithAbort(Math.min(this.probeIntervalMs, remainingMs), signal)
    }

    throw createLive2dError({
      code: Live2dErrorCode.RPC_ABORTED,
      message: 'Live2D executor startup probe aborted',
      cause: signal.reason,
    })
  }

  private triggerRecovery(reason: string): void {
    if (this.isStopped || this.isRecoveryScheduled) return
    this.isRecoveryScheduled = true
    this.transitionState(Live2dExecutorState.ERROR, reason)
    this.transitionState(Live2dExecutorState.RECONNECTING, reason)
    this.scheduleReconnectAttempt()
  }

  private scheduleReconnectAttempt(): void {
    this.clearReconnectTimer()
    const delayMs = computeReconnectBackoffMs(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
    )
    this.reconnectAttempt += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.runReconnectAttempt()
    }, delayMs)
  }

  private async runReconnectAttempt(): Promise<void> {
    const signal = this.lifecycleAbort?.signal
    if (this.isStopped || signal === undefined || signal.aborted) return

    try {
      await this.connectAndActivate(signal)
    } catch (error: unknown) {
      if (this.isStopped) return
      const message = formatLive2dErrorMessage(error)
      this.transitionState(Live2dExecutorState.ERROR, message)
      this.transitionState(Live2dExecutorState.RECONNECTING, message)
      this.scheduleReconnectAttempt()
    }
  }

  private async shutdownManagedExecutor(): Promise<void> {
    const child = this.managedChild
    this.detachChildListeners?.()
    this.managedChild = null

    if (child !== null && child.exitCode === null) {
      const exitPromise = waitForChildExit(child, this.shutdownTimeoutMs)
      if (this.rpcClient.isConnected) {
        void this.rpcClient.requestShutdown(this.shutdownTimeoutMs).catch(() => {})
      }
      if (!(await exitPromise)) {
        child.kill(SIGKILL_SIGNAL)
        await waitForChildExit(child, FORCE_KILL_SETTLE_MS)
      }
      return
    }

    if (this.mode === Live2dExecutorMode.MANAGED && this.rpcClient.isConnected) {
      try {
        await this.rpcClient.requestShutdown(this.shutdownTimeoutMs)
      } catch {
        // Executor may close the socket immediately upon handling system.shutdown.
      }
    }
  }

  private async forceKillManagedChild(): Promise<void> {
    const child = this.managedChild
    this.detachChildListeners?.()
    this.managedChild = null
    if (child === null || child.exitCode !== null) return
    child.kill(SIGKILL_SIGNAL)
    await waitForChildExit(child, FORCE_KILL_SETTLE_MS)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private transitionState(nextState: Live2dExecutorState, message?: string): void {
    this.currentState = nextState
    this.onStateChange?.(
      Object.freeze(message !== undefined ? { state: nextState, message } : { state: nextState }),
    )
  }
}
