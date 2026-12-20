/**
 * Two-phase upstream stream idle timeout controller matching Go
 * `relay/stream_idle.go` (`awaiting_response` and `reading_body`).
 */

/** Default idle deadline in milliseconds for streaming upstream exchanges. */
export const DEFAULT_STREAM_IDLE_MS = 600_000

/** Maximum allowed explicit override for stream idle timeout in milliseconds. */
export const MAX_STREAM_IDLE_MS = 3_600_000

const STREAM_IDLE_BASE_MESSAGE = 'upstream stream idle timeout'
const STREAM_IDLE_ERROR_NAME = 'StreamIdleError'
const ABORT_EVENT_NAME = 'abort'

/** Observable HTTP boundary where a stream idle timeout occurred. */
export const StreamIdlePhase = {
  AWAITING_RESPONSE: 'awaiting_response',
  READING_BODY: 'reading_body',
} as const

/** Union of valid two-phase stream idle timeout phases. */
export type StreamIdlePhase = (typeof StreamIdlePhase)[keyof typeof StreamIdlePhase]

/** Request-local idle deadline error distinct from caller cancellation. */
export class StreamIdleError extends Error {
  readonly phase: StreamIdlePhase
  readonly timeoutMs: number

  constructor(phase: StreamIdlePhase, timeoutMs: number) {
    super(`${STREAM_IDLE_BASE_MESSAGE} (${phase})`)
    this.name = STREAM_IDLE_ERROR_NAME
    this.phase = phase
    this.timeoutMs = timeoutMs
  }
}

function selectCandidateIdleMs(operationIdleMs?: number, overrideIdleMs?: number): number {
  if (overrideIdleMs !== undefined && overrideIdleMs > 0) return overrideIdleMs
  if (operationIdleMs !== undefined && operationIdleMs > 0) return operationIdleMs
  return DEFAULT_STREAM_IDLE_MS
}

/** Resolve the effective idle timeout, clamping explicit overrides to `MAX_STREAM_IDLE_MS`. */
export function resolveStreamIdleMs(operationIdleMs?: number, overrideIdleMs?: number): number {
  return Math.min(
    Math.floor(selectCandidateIdleMs(operationIdleMs, overrideIdleMs)),
    MAX_STREAM_IDLE_MS,
  )
}

/**
 * Forward aborts from `parentSignal` into `controller`, returning a cleanup
 * callback that detaches the listener once the request completes.
 */
export function linkParentAbortSignal(
  controller: AbortController,
  parentSignal: AbortSignal | undefined,
  beforeAbort?: () => void,
): (() => void) | undefined {
  if (parentSignal === undefined) return undefined
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason)
    return undefined
  }
  const handleParentAbort = (): void => {
    beforeAbort?.()
    controller.abort(parentSignal.reason)
  }
  parentSignal.addEventListener(ABORT_EVENT_NAME, handleParentAbort, { once: true })
  return () => {
    parentSignal.removeEventListener(ABORT_EVENT_NAME, handleParentAbort)
  }
}

/**
 * Owns a single reusable timer across the sequential `awaiting_response` and
 * `reading_body` phases of a streaming HTTP exchange.
 */
export class TwoPhaseStreamIdleController {
  private readonly controller = new AbortController()
  private readonly timeoutMs: number
  private readonly detachParentAbort?: () => void
  private timer?: ReturnType<typeof setTimeout>
  private currentPhase: StreamIdlePhase = StreamIdlePhase.AWAITING_RESPONSE
  private triggeredError?: StreamIdleError

  constructor(timeoutMs: number, parentSignal?: AbortSignal) {
    this.timeoutMs = resolveStreamIdleMs(undefined, timeoutMs)
    this.detachParentAbort = linkParentAbortSignal(this.controller, parentSignal, () => {
      this.stopTimer()
    })
  }

  /** Abort signal linked to both the caller signal and the active idle deadline. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Idle timeout error if the controller fired due to inactivity. */
  get idleError(): StreamIdleError | undefined {
    return this.triggeredError
  }

  /** Current observable phase (`awaiting_response` or `reading_body`). */
  get phase(): StreamIdlePhase {
    return this.currentPhase
  }

  /** Arm the timer for waiting on upstream HTTP response headers. */
  startAwaitingResponse(): void {
    this.armPhase(StreamIdlePhase.AWAITING_RESPONSE)
  }

  /** Reset the timer for waiting on the next upstream response body chunk. */
  startReadingBody(): void {
    this.armPhase(StreamIdlePhase.READING_BODY)
  }

  /** Clear the currently armed timer without aborting the signal. */
  stopTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** Stop the timer and detach any parent `AbortSignal` listener. */
  dispose(): void {
    this.stopTimer()
    this.detachParentAbort?.()
  }

  private armPhase(phase: StreamIdlePhase): void {
    this.stopTimer()
    if (this.controller.signal.aborted) return
    this.currentPhase = phase
    this.timer = setTimeout(() => {
      this.timer = undefined
      const idleError = new StreamIdleError(this.currentPhase, this.timeoutMs)
      this.triggeredError = idleError
      this.controller.abort(idleError)
    }, this.timeoutMs)
  }
}
