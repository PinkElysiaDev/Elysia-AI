/**
 * Native audio executor lifecycle manager supporting `managed` and `attach` modes.
 *
 * - `managed`: probes the loopback port first; if idle, spawns the local executor
 *   binary and polls readiness every 300ms (15s timeout), restarts crashes with
 *   5s -> 60s exponential backoff, and performs `system.shutdown` (2s grace) with
 *   forced kill fallback on unload.
 * - `attach`: connects to an externally managed executor and reconnects on loss
 *   without spawning or terminating any OS child process.
 */

import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import {
  AudioErrorCode,
  AudioExecutorMode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  createAudioError,
  DEFAULT_EXECUTOR_HOST,
  formatAudioErrorMessage,
} from './config.ts'
import {
  type AudioRpcClient,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type ExecutorHelloInfo,
} from './rpc-client.ts'

/** Default readiness probe interval in milliseconds after spawning (`300ms`). */
export const DEFAULT_PROBE_INTERVAL_MS = 300

/** Default maximum startup wait time in milliseconds after spawning (`15s`). */
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000

/** Default single TCP port probe timeout in milliseconds (`250ms`). */
export const DEFAULT_PORT_PROBE_TIMEOUT_MS = 250

/** Default initial crash-recovery / reconnect backoff delay (`5s`). */
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 5_000

/** Default maximum crash-recovery / reconnect backoff ceiling (`60s`). */
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 60_000

const BACKOFF_MULTIPLIER = 2
const FORCE_KILL_SETTLE_MS = 500
const PORT_CLI_FLAG = '--port'
const TOKEN_CLI_FLAG = '--token'
const SIGKILL_SIGNAL = 'SIGKILL' as const

/**
 * Minimal child-process handle contract satisfied by Node's `ChildProcess` and test doubles.
 */
export interface ManagedChildProcess {
  /** OS process identifier when spawned successfully. */
  readonly pid?: number
  /** Numeric exit code once exited, or `null` while running / terminated by signal. */
  readonly exitCode: number | null
  /** Whether a kill signal has already been dispatched. */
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
export type PortProbeFn = (host: string, port: number) => Promise<boolean>

/** Injectable process spawner callback. */
export type ProcessSpawnFn = (
  executablePath: string,
  args: readonly string[],
) => ManagedChildProcess

/**
 * Construction options for {@link ExecutorProcessManager}.
 */
export interface ExecutorProcessManagerOptions {
  /** Executor hosting mode (`managed` or `attach`). */
  readonly mode: AudioExecutorMode
  /** Path to the native `elysia-audio-executor` binary for `managed` mode. */
  readonly executablePath: string
  /** Loopback host address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Loopback TCP port where the executor listens. */
  readonly port: number
  /** Bearer token passed to a spawned executor via `--token`. */
  readonly token: string
  /** Underlying WS JSON-RPC 2.0 client managed by this lifecycle coordinator. */
  readonly rpcClient: AudioRpcClient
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
  /** Optional custom port probe function (defaults to loopback TCP connect probe). */
  readonly probePort?: PortProbeFn
  /** Optional custom process spawner (defaults to `child_process.spawn`). */
  readonly spawnProcess?: ProcessSpawnFn
  /** Callback invoked on every lifecycle state transition. */
  readonly onStateChange?: (event: AudioExecutorStateEvent) => void
  /** Callback invoked after each successful connect + `system.hello` handshake. */
  readonly onOnline?: (hello: ExecutorHelloInfo) => void | Promise<void>
  /** Optional injectable wall clock returning UTC milliseconds. */
  readonly now?: () => number
}

function defaultSpawnProcess(executablePath: string, args: readonly string[]): ManagedChildProcess {
  return spawn(executablePath, [...args], {
    windowsHide: true,
    stdio: 'ignore',
  })
}

function sleepWithAbort(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      createAudioError({
        code: AudioErrorCode.RPC_ABORTED,
        message: 'Executor readiness wait aborted',
        cause: signal.reason,
      }),
    )
  }

  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(
        createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: 'Executor readiness wait aborted',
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
export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_RECONNECT_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_RECONNECT_MAX_DELAY_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt))
  return Math.min(maxDelayMs, baseDelayMs * BACKOFF_MULTIPLIER ** safeAttempt)
}

/**
 * Probe whether a TCP server is accepting connections on `host:port`.
 *
 * @param host - Target hostname or loopback IP.
 * @param port - Target TCP port.
 * @param timeoutMs - Connection probe timeout in milliseconds (defaults to `250`).
 * @returns `true` if a TCP connection succeeds before timeout, `false` otherwise.
 */
export function isTcpPortListening(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_PORT_PROBE_TIMEOUT_MS,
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

function waitForChildExit(child: ManagedChildProcess, timeoutMs: number): Promise<boolean> {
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
 * and graceful-then-forced teardown of the native `elysia-audio-executor` process.
 */
export class ExecutorProcessManager {
  private readonly mode: AudioExecutorMode
  private readonly executablePath: string
  private readonly host: string
  private readonly port: number
  private readonly token: string
  private readonly rpcClient: AudioRpcClient
  private readonly probeIntervalMs: number
  private readonly startupTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly probePort: PortProbeFn
  private readonly spawnProcess: ProcessSpawnFn
  private readonly onStateChange: ((event: AudioExecutorStateEvent) => void) | undefined
  private readonly onOnline: ((hello: ExecutorHelloInfo) => void | Promise<void>) | undefined
  private readonly now: () => number

  private currentState: AudioExecutorState = AudioExecutorState.STOPPED
  private isStopped = true
  private isConnecting = false
  private isRecoveryScheduled = false
  private reconnectAttempt = 0
  private lifecycleAbort: AbortController | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private managedChild: ManagedChildProcess | null = null
  private detachChildListeners: (() => void) | null = null

  /**
   * Construct an {@link ExecutorProcessManager}.
   *
   * @param options - Executor mode, binary path, timeouts, RPC client, and hooks.
   */
  constructor(options: ExecutorProcessManagerOptions) {
    this.mode = options.mode
    this.executablePath = options.executablePath
    this.host = options.host ?? DEFAULT_EXECUTOR_HOST
    this.port = options.port
    this.token = options.token
    this.rpcClient = options.rpcClient
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS
    this.probePort = options.probePort ?? isTcpPortListening
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
    this.onStateChange = options.onStateChange
    this.onOnline = options.onOnline
    this.now = options.now ?? Date.now
  }

  /** Latest reported {@link AudioExecutorState}. */
  get state(): AudioExecutorState {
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
   * @returns Validated {@link ExecutorHelloInfo} from `system.hello`.
   */
  async start(signal?: AbortSignal): Promise<ExecutorHelloInfo> {
    this.isStopped = false
    this.isRecoveryScheduled = false
    this.reconnectAttempt = 0
    this.lifecycleAbort = new AbortController()
    const combinedSignal =
      signal !== undefined
        ? AbortSignal.any([this.lifecycleAbort.signal, signal])
        : this.lifecycleAbort.signal

    this.transitionState(AudioExecutorState.STARTING)
    try {
      return await this.connectAndActivate(combinedSignal)
    } catch (error: unknown) {
      this.transitionState(AudioExecutorState.ERROR, formatAudioErrorMessage(error))
      throw error
    }
  }

  /**
   * Notify the process manager that the active WS transport disconnected unexpectedly.
   *
   * Transitions to `error` -> `reconnecting` and schedules exponential backoff recovery.
   *
   * @param reason - Diagnostic reason describing the disconnect.
   */
  handleTransportDisconnected(reason: string): void {
    this.triggerRecovery(reason)
  }

  /**
   * Gracefully stop the managed executor (`system.shutdown` up to 2s, force-kill on timeout),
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
    this.transitionState(AudioExecutorState.STOPPED)
  }

  private async connectAndActivate(signal: AbortSignal): Promise<ExecutorHelloInfo> {
    this.isConnecting = true
    try {
      if (this.mode === AudioExecutorMode.MANAGED) {
        await this.ensureManagedExecutorListening(signal)
      }

      const hello = await this.rpcClient.connect(signal)
      this.reconnectAttempt = 0
      this.isRecoveryScheduled = false
      this.transitionState(AudioExecutorState.ONLINE)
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
    const isAlreadyListening = await this.probePort(this.host, this.port)
    if (isAlreadyListening) return

    const binaryPath = this.executablePath.trim()
    if (binaryPath.length === 0) {
      throw createAudioError({
        code: AudioErrorCode.EXECUTOR_START_FAILED,
        message: 'Managed audio mode requires executablePath when executor port is not listening',
        details: { host: this.host, port: this.port },
      })
    }

    const spawnArgs = [PORT_CLI_FLAG, String(this.port), TOKEN_CLI_FLAG, this.token]
    const child = this.spawnProcess(binaryPath, spawnArgs)
    this.attachManagedChild(child)
    await this.waitForExecutorReady(child, signal)
  }

  private attachManagedChild(child: ManagedChildProcess): void {
    this.detachChildListeners?.()
    this.managedChild = child

    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      const detail = `Managed audio executor exited unexpectedly (code=${String(code)}, signal=${String(exitSignal)})`
      this.rpcClient.disconnect()
      this.triggerRecovery(detail)
    }

    const onError = (error: Error): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      this.rpcClient.disconnect()
      this.triggerRecovery(`Managed audio executor process error: ${error.message}`)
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
    child: ManagedChildProcess,
    signal: AbortSignal,
  ): Promise<void> {
    const deadlineMs = this.now() + this.startupTimeoutMs

    while (!signal.aborted) {
      if (child.exitCode !== null || this.managedChild !== child) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Audio executor exited before listening on ${this.host}:${String(this.port)}`,
          details: { exitCode: child.exitCode, port: this.port },
        })
      }

      if (await this.probePort(this.host, this.port)) return

      const remainingMs = deadlineMs - this.now()
      if (remainingMs <= 0) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Audio executor failed to open ${this.host}:${String(this.port)} within ${String(this.startupTimeoutMs)}ms`,
          details: { timeoutMs: this.startupTimeoutMs, port: this.port },
        })
      }

      await sleepWithAbort(Math.min(this.probeIntervalMs, remainingMs), signal)
    }

    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'Audio executor startup probe aborted',
      cause: signal.reason,
    })
  }

  private triggerRecovery(reason: string): void {
    if (this.isStopped || this.isRecoveryScheduled) return
    this.isRecoveryScheduled = true
    this.transitionState(AudioExecutorState.ERROR, reason)
    this.transitionState(AudioExecutorState.RECONNECTING, reason)
    this.scheduleReconnectAttempt()
  }

  private scheduleReconnectAttempt(): void {
    this.clearReconnectTimer()
    const delayMs = computeBackoffDelayMs(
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
      const message = formatAudioErrorMessage(error)
      this.transitionState(AudioExecutorState.ERROR, message)
      this.transitionState(AudioExecutorState.RECONNECTING, message)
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
      const hasExitedGracefully = await exitPromise
      if (!hasExitedGracefully) {
        child.kill(SIGKILL_SIGNAL)
        await waitForChildExit(child, FORCE_KILL_SETTLE_MS)
      }
      return
    }

    if (this.mode === AudioExecutorMode.MANAGED && this.rpcClient.isConnected) {
      try {
        await this.rpcClient.requestShutdown(this.shutdownTimeoutMs)
      } catch {
        // Executor may close the transport immediately upon receiving system.shutdown.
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

  private transitionState(nextState: AudioExecutorState, message?: string): void {
    this.currentState = nextState
    this.onStateChange?.(
      Object.freeze(message !== undefined ? { state: nextState, message } : { state: nextState }),
    )
  }
}
