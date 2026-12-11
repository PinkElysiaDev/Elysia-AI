/** Default exit code returned by a normal graceful shutdown. */
const DEFAULT_EXIT_CODE: ShutdownExitCode = 0

/** Default grace period in milliseconds for draining in-flight business work. */
const DEFAULT_DRAIN_TIMEOUT_MS = 8_000

/** Default hard timeout fuse in milliseconds bounding the entire shutdown protocol. */
const DEFAULT_HARD_TIMEOUT_MS = 15_000

/**
 * Root child fiber groups determining teardown ordering during graceful shutdown.
 *
 * Fibers are disposed strictly in reverse boot order:
 * `business -> database -> control-plane`.
 */
export const RootChildGroup = {
  CONTROL_PLANE: 'control-plane',
  DATABASE: 'database',
  BUSINESS: 'business',
} as const

/** Union of valid {@link RootChildGroup} identifiers. */
export type RootChildGroup = (typeof RootChildGroup)[keyof typeof RootChildGroup]

/** Deterministic reverse-bootstrap group teardown order enforced by {@link shutdownKernel}. */
export const SHUTDOWN_DISPOSAL_ORDER: readonly RootChildGroup[] = Object.freeze([
  RootChildGroup.BUSINESS,
  RootChildGroup.DATABASE,
  RootChildGroup.CONTROL_PLANE,
])

/**
 * Reason classifying why a kernel shutdown sequence was initiated.
 */
export const ShutdownReason = {
  SIGNAL: 'signal',
  L2_RESTART: 'l2_restart',
  FATAL_ERROR: 'fatal_error',
  MANUAL: 'manual',
} as const

/** Union of valid {@link ShutdownReason} values. */
export type ShutdownReason = (typeof ShutdownReason)[keyof typeof ShutdownReason]

/**
 * Deterministic process exit codes recognized by `@elysia-ai/cli` supervisor:
 * - `0`: clean shutdown
 * - `1`: fatal startup error (never auto-restarted)
 * - `2`: unrecoverable post-ready runtime crash (restarted with crash backoff)
 * - `51`: controlled L2 reload (restarted immediately with zero backoff)
 * - `52`: forced safety halt (never auto-restarted)
 */
export type ShutdownExitCode = 0 | 1 | 2 | 51 | 52

/**
 * Options controlling the 6-step graceful kernel shutdown protocol.
 */
export interface ShutdownOptions {
  /** Cause of the shutdown sequence. */
  readonly reason: ShutdownReason
  /** Target exit code propagated to the supervisor (`0` by default). */
  readonly exitCode?: ShutdownExitCode
  /** Business drain grace timeout in milliseconds (`8000` by default). */
  readonly drainTimeoutMs?: number
  /** Overall hard timeout fuse in milliseconds (`15000` by default). */
  readonly hardTimeoutMs?: number
  /** Optional drain hook invoked before child fibers are disposed (for example aborting turns). */
  readonly onDrain?: (signal: AbortSignal) => Promise<void>
}

/**
 * Structured summary produced when {@link shutdownKernel} finishes or hits its hard timeout.
 */
export interface ShutdownReport {
  /** Resolved target process exit code. */
  readonly exitCode: number
  /** Total elapsed shutdown duration in milliseconds. */
  readonly durationMs: number
  /** `true` when the overall hard timeout fuse tripped before all steps settled. */
  readonly timedOut: boolean
  /** Groups whose child fibers finished disposing in execution order. */
  readonly disposedGroups: readonly string[]
  /** Collected error messages observed during drain, disposal, telemetry flush, or timeout. */
  readonly errors: readonly string[]
}

/**
 * Minimal disposable fiber contract consumed by {@link shutdownKernel}.
 */
export interface ShutdownFiberHandle {
  /** Optional display name used in diagnostic error reporting. */
  readonly name?: string
  /** Dispose this child fiber asynchronously. */
  dispose(): Promise<void>
}

/**
 * Internal controller surface operated on by the 6-step shutdown sequence.
 *
 * Intentionally excludes `root.fiber.dispose()` because Cordis implements
 * `root.fiber.dispose()` as `restart()`, which would resurrect the root fiber.
 */
export interface ShutdownControllerTarget {
  /** Flip the irreversible `shuttingDown` latch synchronously to reject new registrations. */
  markShuttingDown(): void
  /** Atomically snapshot and detach all tracked root child fibers belonging to `group`. */
  takeGroupFibers(group: RootChildGroup): readonly ShutdownFiberHandle[]
  /** Optional final hook flushing Pino streams and OpenTelemetry exporters. */
  flushObservability?(): Promise<void>
}

/**
 * High-level kernel handle exposing a bound {@link shutdown} method.
 */
export interface ShutdownableKernel {
  /** Execute the idempotent 6-step graceful shutdown protocol. */
  shutdown(options?: ShutdownOptions): Promise<ShutdownReport>
}

interface TimeoutHandle {
  readonly promise: Promise<'timeout'>
  cancel(): void
}

const activeControllerShutdowns = new WeakMap<ShutdownControllerTarget, Promise<ShutdownReport>>()

function formatFailureReason(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function createTimeoutFuse(timeoutMs: number, onExpire?: () => void): TimeoutHandle {
  let timerId: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<'timeout'>((resolve) => {
    timerId = setTimeout(() => {
      onExpire?.()
      resolve('timeout')
    }, timeoutMs)
    timerId.unref?.()
  })
  return {
    promise,
    cancel(): void {
      if (timerId !== undefined) {
        clearTimeout(timerId)
        timerId = undefined
      }
    },
  }
}

async function runDrainPhase(
  onDrain: (signal: AbortSignal) => Promise<void>,
  drainController: AbortController,
  drainTimeoutMs: number,
  errors: string[],
): Promise<void> {
  const drainFuse = createTimeoutFuse(drainTimeoutMs, () => {
    drainController.abort(new Error(`Shutdown drain timed out after ${String(drainTimeoutMs)}ms`))
  })
  const drainTask = Promise.resolve()
    .then(() => onDrain(drainController.signal))
    .then(
      () => 'completed' as const,
      (error: unknown) => {
        errors.push(`drain: ${formatFailureReason(error)}`)
        return 'failed' as const
      },
    )

  try {
    const outcome = await Promise.race([drainTask, drainFuse.promise])
    if (outcome === 'timeout') {
      errors.push(`drain: timed out after ${String(drainTimeoutMs)}ms`)
    }
  } finally {
    drainFuse.cancel()
  }
}

async function disposeFiberGroup(
  group: RootChildGroup,
  fibers: readonly ShutdownFiberHandle[],
  errors: string[],
): Promise<void> {
  if (fibers.length === 0) return
  // Dispose siblings concurrently so Cordis's native dependency-order teardown cannot deadlock.
  const settlements = await Promise.allSettled(fibers.map((fiber) => fiber.dispose()))
  for (let index = 0; index < settlements.length; index += 1) {
    const settlement = settlements[index]
    if (settlement?.status !== 'rejected') continue
    const fiberLabel = fibers[index]?.name ?? 'anonymous'
    errors.push(`${group}/${fiberLabel}: ${formatFailureReason(settlement.reason)}`)
  }
}

async function executeShutdownSteps(
  target: ShutdownControllerTarget,
  options: ShutdownOptions,
  state: {
    readonly drainController: AbortController
    readonly disposedGroups: string[]
    readonly errors: string[]
    readonly hasTimedOut: () => boolean
  },
): Promise<'completed'> {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
  if (options.onDrain !== undefined) {
    await runDrainPhase(options.onDrain, state.drainController, drainTimeoutMs, state.errors)
  }

  for (const group of SHUTDOWN_DISPOSAL_ORDER) {
    if (state.hasTimedOut()) break
    await disposeFiberGroup(group, target.takeGroupFibers(group), state.errors)
    if (!state.hasTimedOut()) {
      state.disposedGroups.push(group)
    }
  }

  if (!state.hasTimedOut() && target.flushObservability !== undefined) {
    try {
      await target.flushObservability()
    } catch (error) {
      state.errors.push(`flush: ${formatFailureReason(error)}`)
    }
  }

  return 'completed'
}

async function runShutdownSequence(
  target: ShutdownControllerTarget,
  options: ShutdownOptions,
): Promise<ShutdownReport> {
  const startedAt = Date.now()
  // Step 1: Flip the irreversible shuttingDown latch synchronously before any async boundary.
  target.markShuttingDown()

  const exitCode = options.exitCode ?? DEFAULT_EXIT_CODE
  const hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
  const drainController = new AbortController()
  const disposedGroups: string[] = []
  const errors: string[] = []
  let isTimedOut = false

  const hardFuse = createTimeoutFuse(hardTimeoutMs, () => {
    isTimedOut = true
    drainController.abort(new Error(`Shutdown hard timeout exceeded (${String(hardTimeoutMs)}ms)`))
  })

  const stepsPromise = executeShutdownSteps(target, options, {
    drainController,
    disposedGroups,
    errors,
    hasTimedOut: () => isTimedOut,
  })

  try {
    const outcome = await Promise.race([stepsPromise, hardFuse.promise])
    if (outcome === 'timeout') {
      errors.push(`shutdown: hard timeout exceeded after ${String(hardTimeoutMs)}ms`)
    }
  } finally {
    hardFuse.cancel()
  }

  return Object.freeze({
    exitCode,
    durationMs: Date.now() - startedAt,
    timedOut: isTimedOut,
    disposedGroups: Object.freeze([...disposedGroups]),
    errors: Object.freeze([...errors]),
  })
}

/**
 * Create an idempotent shutdown coordinator bound to a {@link ShutdownControllerTarget}.
 *
 * Repeated calls (for example duplicate `SIGTERM` deliveries) share the same
 * in-flight or settled {@link ShutdownReport} Promise.
 *
 * @param target - Low-level kernel shutdown controller surface.
 * @returns Idempotent `shutdown(options?)` function.
 */
export function createShutdownCoordinator(
  target: ShutdownControllerTarget,
): (options?: ShutdownOptions) => Promise<ShutdownReport> {
  return (options?: ShutdownOptions): Promise<ShutdownReport> => {
    const existing = activeControllerShutdowns.get(target)
    if (existing !== undefined) {
      return existing
    }
    const resolvedOptions: ShutdownOptions = options ?? {
      reason: ShutdownReason.MANUAL,
      exitCode: DEFAULT_EXIT_CODE,
    }
    const pending = runShutdownSequence(target, resolvedOptions)
    activeControllerShutdowns.set(target, pending)
    return pending
  }
}

/**
 * Execute the 6-step graceful shutdown protocol for an Elysia-AI kernel.
 *
 * 1. Flips the irreversible `shuttingDown` latch to block new plugins and effects.
 * 2. Stops inbound intake and drains in-flight work via `onDrain` within `drainTimeoutMs`.
 * 3. Explicitly disposes root child fibers in reverse boot order (`business -> database -> control-plane`)
 *    without ever calling `root.fiber.dispose()`.
 * 4. Flushes Pino streams and OpenTelemetry exporters.
 * 5. Enforces `hardTimeoutMs` so stuck plugins cannot hang process exit indefinitely.
 * 6. Returns a frozen {@link ShutdownReport} carrying the resolved exit code.
 *
 * @param target - Kernel handle or low-level shutdown controller target.
 * @param options - Optional reason, exit code, drain hook, and timeout overrides.
 * @returns Frozen {@link ShutdownReport} summarizing the shutdown run.
 */
export function shutdownKernel(
  target: ShutdownableKernel | ShutdownControllerTarget,
  options?: ShutdownOptions,
): Promise<ShutdownReport> {
  if ('shutdown' in target) {
    return target.shutdown(options)
  }
  return createShutdownCoordinator(target)(options)
}
