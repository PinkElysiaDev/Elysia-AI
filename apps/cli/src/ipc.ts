import type { ChildProcess } from 'node:child_process'

/** IPC message type discriminators emitted by a Worker child process to its Supervisor. */
export const WorkerIpcMessageType = {
  READY: 'worker:ready',
  PONG: 'worker:pong',
  REQUEST_RELOAD: 'worker:request-reload',
  FATAL_SUMMARY: 'worker:fatal-summary',
} as const

/** Union of valid {@link WorkerIpcMessageType} values. */
export type WorkerIpcMessageType = (typeof WorkerIpcMessageType)[keyof typeof WorkerIpcMessageType]

/** IPC message type discriminators sent by the Supervisor parent process to its Worker. */
export const SupervisorIpcMessageType = {
  PING: 'supervisor:ping',
  SHUTDOWN: 'supervisor:shutdown',
  DEV_CHANGE: 'supervisor:dev-change',
} as const

/** Union of valid {@link SupervisorIpcMessageType} values. */
export type SupervisorIpcMessageType =
  (typeof SupervisorIpcMessageType)[keyof typeof SupervisorIpcMessageType]

/** Shutdown signals forwarded from Supervisor to Worker. */
export type ShutdownSignalName = 'SIGINT' | 'SIGTERM'

/** Hot-reload tier hints forwarded during development file watching. */
export type DevChangeTier = 'L0' | 'L1' | 'L2'

/** Worker readiness notification payload sent after P0 -> P4 cold start succeeds. */
export interface WorkerReadyIpcMessage {
  readonly type: typeof WorkerIpcMessageType.READY
  readonly pid: number
  readonly webuiUrl: string | null
  readonly bootMs: number
  readonly degradedServices: readonly string[]
}

/** Worker heartbeat reply reporting event-loop responsiveness and RSS memory. */
export interface WorkerPongIpcMessage {
  readonly type: typeof WorkerIpcMessageType.PONG
  readonly ts: number
  readonly eventLoopLagMs: number
  readonly rssBytes: number
}

/** Worker notice requesting an L2 controlled reload before exiting with code `51`. */
export interface WorkerRequestReloadIpcMessage {
  readonly type: typeof WorkerIpcMessageType.REQUEST_RELOAD
  readonly reason: string
  readonly tier: 'L2'
}

/** Worker fatal startup/configuration error summary preventing blind supervisor restarts. */
export interface WorkerFatalSummaryIpcMessage {
  readonly type: typeof WorkerIpcMessageType.FATAL_SUMMARY
  readonly code: string
  readonly message: string
}

/** Authoritative discriminated union of all Worker -> Supervisor IPC messages. */
export type WorkerIpcMessage =
  | WorkerReadyIpcMessage
  | WorkerPongIpcMessage
  | WorkerRequestReloadIpcMessage
  | WorkerFatalSummaryIpcMessage

/** Supervisor liveness heartbeat probe sent periodically to the active Worker. */
export interface SupervisorPingIpcMessage {
  readonly type: typeof SupervisorIpcMessageType.PING
  readonly ts: number
}

/** Supervisor cross-platform graceful shutdown command (works identically on Windows and POSIX). */
export interface SupervisorShutdownIpcMessage {
  readonly type: typeof SupervisorIpcMessageType.SHUTDOWN
  readonly signal: ShutdownSignalName
  readonly deadlineMs: number
}

/** Supervisor notification describing changed workspace files in `elysia dev`. */
export interface SupervisorDevChangeIpcMessage {
  readonly type: typeof SupervisorIpcMessageType.DEV_CHANGE
  readonly changedPaths: readonly string[]
  readonly suggestedTier: DevChangeTier
}

/** Authoritative discriminated union of all Supervisor -> Worker IPC messages. */
export type SupervisorIpcMessage =
  | SupervisorPingIpcMessage
  | SupervisorShutdownIpcMessage
  | SupervisorDevChangeIpcMessage

/** Minimal child-process IPC channel contract accepted by {@link sendIpcMessageToChild}. */
export interface IpcChildChannel {
  readonly connected: boolean
  send(message: SupervisorIpcMessage): boolean
}

const WORKER_MESSAGE_TYPES: ReadonlySet<string> = new Set(Object.values(WorkerIpcMessageType))
const SUPERVISOR_MESSAGE_TYPES: ReadonlySet<string> = new Set(
  Object.values(SupervisorIpcMessageType),
)

function readMessageType(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const rawType = Reflect.get(value, 'type')
  return typeof rawType === 'string' ? rawType : null
}

/**
 * Type guard validating whether an unknown Node IPC payload is a recognized {@link WorkerIpcMessage}.
 *
 * @param value - Raw payload received from a child process `'message'` event.
 * @returns `true` when `value` carries a valid {@link WorkerIpcMessageType}.
 */
export function isWorkerIpcMessage(value: unknown): value is WorkerIpcMessage {
  const messageType = readMessageType(value)
  return messageType !== null && WORKER_MESSAGE_TYPES.has(messageType)
}

/**
 * Type guard validating whether an unknown Node IPC payload is a recognized {@link SupervisorIpcMessage}.
 *
 * @param value - Raw payload received from `process.on('message', ...)`.
 * @returns `true` when `value` carries a valid {@link SupervisorIpcMessageType}.
 */
export function isSupervisorIpcMessage(value: unknown): value is SupervisorIpcMessage {
  const messageType = readMessageType(value)
  return messageType !== null && SUPERVISOR_MESSAGE_TYPES.has(messageType)
}

/**
 * Construct a {@link WorkerPongIpcMessage} carrying the echoed probe timestamp,
 * measured event-loop lag, and current process RSS bytes.
 *
 * @param pingTimestampMs - Timestamp copied from the incoming `supervisor:ping` message.
 * @param nowMs - Current wall-clock time in milliseconds (defaults to `Date.now()`).
 * @returns Frozen {@link WorkerPongIpcMessage}.
 */
export function createWorkerPongMessage(
  pingTimestampMs: number,
  nowMs: number = Date.now(),
): WorkerPongIpcMessage {
  return Object.freeze({
    type: WorkerIpcMessageType.PONG,
    ts: pingTimestampMs,
    eventLoopLagMs: Math.max(0, nowMs - pingTimestampMs),
    rssBytes: process.memoryUsage().rss,
  })
}

/**
 * Send a typed {@link WorkerIpcMessage} from a Worker child process to its Supervisor parent.
 *
 * Returns `false` safely when the process is running standalone (no IPC channel) or the
 * channel has already closed during teardown.
 *
 * @param message - Typed message payload to emit.
 * @returns `true` if queued onto an open parent IPC channel.
 */
export function sendIpcMessageToParent(message: WorkerIpcMessage): boolean {
  if (typeof process.send !== 'function' || !process.connected) {
    return false
  }
  try {
    return process.send(message)
  } catch {
    return false
  }
}

/**
 * Send a typed {@link SupervisorIpcMessage} from the Supervisor to a managed Worker child process.
 *
 * Returns `false` safely if the child IPC pipe is closed or disconnecting.
 *
 * @param child - Managed Node `ChildProcess` or compatible {@link IpcChildChannel}.
 * @param message - Typed supervisor command payload.
 * @returns `true` if queued onto the child IPC channel.
 */
export function sendIpcMessageToChild(
  child: Pick<ChildProcess, 'connected' | 'send'> | IpcChildChannel,
  message: SupervisorIpcMessage,
): boolean {
  if (!child.connected) {
    return false
  }
  try {
    return child.send(message)
  } catch {
    return false
  }
}
