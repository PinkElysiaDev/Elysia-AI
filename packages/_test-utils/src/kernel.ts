import {
  type Context,
  type CreateKernelOptions,
  createKernel,
  type Events,
  type KernelHandle,
  LogLevel,
  ShutdownReason,
} from '@elysia-ai/kernel'

/** Default virtual workspace directory used when tests omit `rootDir`. */
const DEFAULT_TEST_ROOT_DIR = '/virtual/elysia-test-kernel'

/** Default timeout in milliseconds applied by {@link waitForEvent}. */
const DEFAULT_WAIT_EVENT_TIMEOUT_MS = 5_000

/** Clean process exit code passed to test kernel shutdown cleanup. */
const CLEAN_SHUTDOWN_EXIT_CODE = 0

/** DOM/Node AbortSignal event name used by {@link waitForEvent}. */
const ABORT_EVENT_NAME = 'abort' as const

/**
 * Options configuring an isolated test kernel created by {@link createTestKernel}.
 */
export interface CreateTestKernelOptions extends Omit<CreateKernelOptions, 'rootDir'> {
  /** Optional deployment root directory (defaults to a virtual test path). */
  readonly rootDir?: string
}

/**
 * Isolated {@link KernelHandle} test fixture with captured NDJSON log lines and
 * automatic `AsyncDisposable` (`await using`) graceful teardown.
 */
export interface TestKernelFixture extends KernelHandle, AsyncDisposable {
  /** Raw Pino NDJSON lines written during the test kernel's lifetime. */
  readonly capturedLogLines: readonly string[]
  /** Gracefully shut down this test kernel (idempotent). */
  cleanup(): Promise<void>
}

/**
 * Options controlling {@link waitForEvent}.
 *
 * @typeParam TArgs - Tuple of arguments delivered by the target Cordis event.
 */
export interface WaitForEventOptions<TArgs extends readonly unknown[]> {
  /** Maximum wait duration in milliseconds before rejecting (defaults to `5000`). */
  readonly timeoutMs?: number
  /** Optional filter predicate; only matching event deliveries resolve the promise. */
  readonly predicate?: (...args: TArgs) => boolean
  /** Optional external abort signal canceling the wait early. */
  readonly signal?: AbortSignal
}

type EventParameters<K extends keyof Events> = Events[K] extends (...args: infer TArgs) => unknown
  ? TArgs
  : readonly unknown[]

/**
 * Create an isolated L0 kernel fixture with silent NDJSON capture so unit and
 * integration tests never pollute stdout and always shut down cleanly.
 *
 * @param options - Optional kernel configuration overrides.
 * @returns Frozen {@link TestKernelFixture} supporting `await using`.
 */
export function createTestKernel(options?: CreateTestKernelOptions): TestKernelFixture {
  const capturedLogLines: string[] = []
  const logDestination = options?.logDestination ?? {
    write(chunk: string): void {
      capturedLogLines.push(chunk)
    },
  }

  const kernel = createKernel({
    ...options,
    rootDir: options?.rootDir ?? DEFAULT_TEST_ROOT_DIR,
    logLevel: options?.logLevel ?? LogLevel.INFO,
    logDestination,
  })

  const cleanup = async (): Promise<void> => {
    await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_SHUTDOWN_EXIT_CODE })
  }

  return Object.freeze({
    ...kernel,
    capturedLogLines,
    cleanup,
    async [Symbol.asyncDispose](): Promise<void> {
      await cleanup()
    },
  })
}

function buildAbortError(eventName: PropertyKey, signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error(`Aborted while waiting for event "${String(eventName)}"`)
}

/**
 * Deterministically await the next occurrence of a typed Cordis event on `ctx`
 * without flaky polling or bare `setTimeout` sleeps.
 *
 * Automatically unsubscribes listeners and clears timers on settlement, timeout, or abort.
 *
 * @param ctx - Active Cordis {@link Context} emitting `eventName`.
 * @param eventName - Exact Cordis event key from {@link Events}.
 * @param options - Optional timeout, predicate filter, and `AbortSignal`.
 * @returns Promise resolving with the matched event's argument tuple.
 */
export function waitForEvent<K extends keyof Events>(
  ctx: Context,
  eventName: K,
  options?: WaitForEventOptions<EventParameters<K>>,
): Promise<EventParameters<K>> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_EVENT_TIMEOUT_MS
  const signal = options?.signal
  if (signal?.aborted) {
    return Promise.reject(buildAbortError(eventName, signal))
  }

  return new Promise<EventParameters<K>>((resolve, reject) => {
    let isSettled = false
    let timerId: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => boolean) | undefined

    const settle = (handler: () => void): void => {
      if (isSettled) return
      isSettled = true
      if (timerId !== undefined) clearTimeout(timerId)
      signal?.removeEventListener(ABORT_EVENT_NAME, onAbort)
      unsubscribe?.()
      handler()
    }

    const onAbort = (): void => {
      settle(() => reject(buildAbortError(eventName, signal)))
    }

    const listener = ((...args: EventParameters<K>): void => {
      if (options?.predicate && !options.predicate(...args)) return
      settle(() => resolve(args))
    }) as Events[K]

    unsubscribe = ctx.on(eventName, listener)
    signal?.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    timerId = setTimeout(() => {
      settle(() =>
        reject(
          new Error(
            `Timed out after ${String(timeoutMs)}ms waiting for event "${String(eventName)}"`,
          ),
        ),
      )
    }, timeoutMs)
    timerId.unref?.()
  })
}
