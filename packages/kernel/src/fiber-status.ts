/**
 * Erasable string-union lifecycle status mapped from Cordis numeric `FiberState`.
 *
 * Isolates upper layers from Cordis's `const enum FiberState` so all workspace
 * packages remain 100% compatible with Node 24 native type-stripping and JSON
 * serialization for WebUI diagnostics.
 */
export const FiberStatus = {
  PENDING: 'pending',
  LOADING: 'loading',
  ACTIVE: 'active',
  FAILED: 'failed',
  UNLOADING: 'unloading',
  DISPOSED: 'disposed',
} as const

/** Union of all valid {@link FiberStatus} string literals. */
export type FiberStatus = (typeof FiberStatus)[keyof typeof FiberStatus]

// Matches upstream cordis@4.0.0-rc.12 numeric FiberState ordinals (0..5).
const CORDIS_STATE_TO_STATUS: Readonly<Record<number, FiberStatus>> = {
  0: FiberStatus.PENDING,
  1: FiberStatus.LOADING,
  2: FiberStatus.ACTIVE,
  3: FiberStatus.FAILED,
  4: FiberStatus.DISPOSED,
  5: FiberStatus.UNLOADING,
}

const DEFAULT_EPOCH = 0

/**
 * Serializable point-in-time diagnostic snapshot of a Cordis Fiber.
 */
export interface FiberSnapshot {
  /** Unique numeric fiber identifier, or `null` after permanent disposal. */
  readonly uid: number | null
  /** Plugin or fiber display name. */
  readonly name: string
  /** Erasable string lifecycle status translated from Cordis `fiber.state`. */
  readonly status: FiberStatus
  /** Monotonic revision counter for this fiber. */
  readonly epoch: number
  /** Required service keys currently unsatisfied for this fiber. */
  readonly waitingFor: readonly string[]
  /** Last recorded error message when the fiber is in `failed` state. */
  readonly errorMessage?: string
  /** Epoch millisecond timestamp when this snapshot was captured. */
  readonly updatedAt: number
}

/**
 * Minimal structural contract satisfied by a Cordis `Fiber` instance for
 * status translation without leaking direct `'cordis'` imports.
 */
export interface FiberInspectable {
  /** Unique fiber ID assigned by Cordis, or `null` once disposed. */
  readonly uid: number | null
  /** Resolved fiber name. */
  readonly name: string
  /** Raw numeric Cordis `FiberState` ordinal. */
  readonly state: number
  /** Declared required service map for this fiber. */
  readonly inject?: Readonly<Record<string, unknown>>
  /** Committed service implementations when the fiber is active. */
  readonly committed?: Readonly<Record<string, unknown>> | undefined
}

function readRecordField(target: object, key: string): Readonly<Record<string, unknown>> | null {
  const value: unknown = Reflect.get(target, key)
  if (typeof value !== 'object' || value === null) return null
  return value as Readonly<Record<string, unknown>>
}

function readEpochNumber(fiber: FiberInspectable): number {
  const rawRevision: unknown = Reflect.get(fiber, '_revision')
  if (typeof rawRevision === 'number' && Number.isFinite(rawRevision)) {
    return rawRevision
  }
  return DEFAULT_EPOCH
}

function readErrorMessage(fiber: FiberInspectable): string | undefined {
  const rawError: unknown = Reflect.get(fiber, '_error')
  if (rawError === undefined) return undefined
  return rawError instanceof Error ? rawError.message : String(rawError)
}

function computeWaitingServices(fiber: FiberInspectable): readonly string[] {
  const declaredInject = fiber.inject
  if (!declaredInject) return []
  const resolvedStore = readRecordField(fiber, '_store') ?? fiber.committed ?? null
  const missingServices: string[] = []
  for (const serviceKey of Object.keys(declaredInject)) {
    if (!resolvedStore || resolvedStore[serviceKey] === undefined) {
      missingServices.push(serviceKey)
    }
  }
  return Object.freeze(missingServices)
}

/**
 * Translate a Cordis numeric `Fiber.state` ordinal into a serializable {@link FiberStatus}.
 *
 * @param rawState - Numeric state value read from a Cordis Fiber instance.
 * @returns The corresponding string status.
 * @throws {RangeError} When `rawState` is outside the known Cordis state ordinals (0..5).
 */
export function toFiberStatus(rawState: number): FiberStatus {
  const status = CORDIS_STATE_TO_STATUS[rawState]
  if (status === undefined) {
    throw new RangeError(`Unknown Cordis fiber state ordinal: ${String(rawState)}`)
  }
  return status
}

/**
 * Capture an immutable {@link FiberSnapshot} from any Cordis-compatible Fiber.
 *
 * @param fiber - Fiber instance exposing numeric state and dependency metadata.
 * @param updatedAt - Optional timestamp override in epoch milliseconds.
 * @returns Frozen diagnostic snapshot suitable for logs and WebUI events.
 */
export function createFiberSnapshot(
  fiber: FiberInspectable,
  updatedAt: number = Date.now(),
): FiberSnapshot {
  const status = toFiberStatus(fiber.state)
  const errorMessage = readErrorMessage(fiber)
  const baseSnapshot = {
    uid: fiber.uid,
    name: fiber.name,
    status,
    epoch: readEpochNumber(fiber),
    waitingFor: computeWaitingServices(fiber),
    updatedAt,
  }
  const snapshot: FiberSnapshot =
    errorMessage !== undefined ? { ...baseSnapshot, errorMessage } : baseSnapshot
  return Object.freeze(snapshot)
}
