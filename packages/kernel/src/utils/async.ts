/**
 * Shared L0 async timing primitives: abort-aware sleeping and bounded exponential
 * backoff with configurable multiplier and symmetric jitter.
 */

const ABORT_EVENT_NAME = 'abort' as const
const MIN_BACKOFF_FACTOR = 1
const JITTER_SYMMETRIC_SPAN = 2

/** Default initial exponential backoff delay in milliseconds (`500ms`). */
export const DEFAULT_BACKOFF_BASE_MS = 500

/** Default upper ceiling on exponential backoff delay in milliseconds (`30s`). */
export const DEFAULT_BACKOFF_MAX_MS = 30_000

/** Default exponential growth multiplier per retry attempt (`2`). */
export const DEFAULT_BACKOFF_FACTOR = 2

/** Default symmetric jitter ratio applied around the capped delay (`0.2` = ±20%). */
export const DEFAULT_BACKOFF_JITTER_RATIO = 0.2

/**
 * Configuration options accepted by {@link computeExponentialBackoffMs}.
 */
export interface ExponentialBackoffOptions {
  /** Base delay in milliseconds for `attempt = 0` (defaults to `500`). */
  readonly baseMs?: number
  /** Upper bound in milliseconds on the returned delay (defaults to `30_000`). */
  readonly maxMs?: number
  /** Exponential growth multiplier >= 1 (defaults to `2`). */
  readonly factor?: number
  /**
   * Symmetric jitter ratio in `[0, 1]` applied around the capped exponential delay
   * (defaults to `0.2`, meaning ±20% clamped to `[0, maxMs]`). Set to `0` for no jitter.
   */
  readonly jitterRatio?: number
  /** Optional random source returning a number in `[0, 1]` for deterministic tests. */
  readonly random?: () => number
}

function normalizeNonNegativeFinite(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * Sleep for `durationMs` milliseconds while honoring an optional {@link AbortSignal}.
 *
 * - Rejects immediately with `signal.reason` when `signal` is already aborted.
 * - Cleans up both the timer and abort listener deterministically on completion or abort.
 * - Calls `timer.unref()` when available so idle timers do not block graceful process exit.
 *
 * @param durationMs - Non-negative delay duration in milliseconds (`<= 0` resolves immediately).
 * @param signal - Optional cancellation signal interrupting the sleep early.
 * @returns Promise resolving after `durationMs` or rejecting with `signal.reason` on abort.
 */
export function sleepWithAbort(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason)
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return Promise.resolve()
  }
  if (signal === undefined) {
    return new Promise<void>((resolve) => {
      const timerId = setTimeout(resolve, durationMs)
      timerId.unref?.()
    })
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timerId)
      reject(signal.reason)
    }
    const timerId = setTimeout(() => {
      signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
      resolve()
    }, durationMs)
    timerId.unref?.()
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
  })
}

/**
 * Compute a bounded exponential backoff delay in whole milliseconds with optional symmetric jitter.
 *
 * The raw delay grows as `baseMs * factor ** attempt`, is capped at `maxMs`, and then shifted
 * symmetrically within `[-jitterRatio, +jitterRatio]` before clamping to `[0, maxMs]`.
 *
 * @param attempt - Zero-based retry attempt index (`0` yields `baseMs`; negatives clamp to `0`).
 * @param options - Optional `baseMs`, `maxMs`, `factor`, `jitterRatio`, and `random` overrides.
 * @returns Non-negative integer delay in milliseconds guaranteed to satisfy `0 <= delay <= maxMs`.
 */
export function computeExponentialBackoffMs(
  attempt: number,
  options: ExponentialBackoffOptions = {},
): number {
  const normalizedBaseMs = normalizeNonNegativeFinite(options.baseMs, DEFAULT_BACKOFF_BASE_MS)
  const normalizedMaxMs = Math.max(
    normalizedBaseMs,
    normalizeNonNegativeFinite(options.maxMs, DEFAULT_BACKOFF_MAX_MS),
  )
  const normalizedFactor = Math.max(
    MIN_BACKOFF_FACTOR,
    normalizeNonNegativeFinite(options.factor, DEFAULT_BACKOFF_FACTOR),
  )
  const normalizedJitter = clampUnitInterval(options.jitterRatio ?? DEFAULT_BACKOFF_JITTER_RATIO)
  const normalizedAttempt = Number.isFinite(attempt) ? Math.max(0, Math.trunc(attempt)) : 0

  const rawExponential = normalizedBaseMs * normalizedFactor ** normalizedAttempt
  const cappedDelayMs = Number.isFinite(rawExponential)
    ? Math.min(normalizedMaxMs, rawExponential)
    : normalizedMaxMs

  if (normalizedJitter === 0 || cappedDelayMs === 0) {
    return Math.round(cappedDelayMs)
  }

  const unitRandom = clampUnitInterval((options.random ?? Math.random)())
  const jitterOffset = (unitRandom * JITTER_SYMMETRIC_SPAN - 1) * normalizedJitter * cappedDelayMs
  return Math.max(0, Math.min(normalizedMaxMs, Math.round(cappedDelayMs + jitterOffset)))
}
