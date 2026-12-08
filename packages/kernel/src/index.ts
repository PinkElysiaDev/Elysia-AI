import { Context, CordisError, Fiber, Service } from 'cordis'
import type { z } from 'zod'

/**
 * Erasable string-union lifecycle status mapped from Cordis numeric FiberState.
 *
 * Isolates upper layers from Cordis's `const enum FiberState` so all workspace
 * packages remain 100% compatible with Node 24 native type-stripping.
 */
export const FiberStatus = {
  PENDING: 'pending',
  LOADING: 'loading',
  ACTIVE: 'active',
  FAILED: 'failed',
  DISPOSED: 'disposed',
  UNLOADING: 'unloading',
} as const

/** Union of all valid Fiber lifecycle status strings. */
export type FiberStatus = (typeof FiberStatus)[keyof typeof FiberStatus]

// Matches upstream cordis@4.0.0-rc.12 FiberState numeric ordinals (0..5).
const CORDIS_STATE_TO_STATUS: Readonly<Record<number, FiberStatus>> = {
  0: FiberStatus.PENDING,
  1: FiberStatus.LOADING,
  2: FiberStatus.ACTIVE,
  3: FiberStatus.FAILED,
  4: FiberStatus.DISPOSED,
  5: FiberStatus.UNLOADING,
}

/** Synchronous or asynchronous return value accepted by plugin lifecycles. */
export type Awaitable<T> = T | Promise<T>

/**
 * Declarative plugin contract compatible with Zod v4 schemas and `erasableSyntaxOnly`.
 */
export interface PluginDefinition<TConfig = void> {
  readonly name: string
  readonly inject?: readonly string[]
  readonly Config?: z.ZodType<TConfig>
  readonly reusable?: boolean
  apply(ctx: Context, config: TConfig): Awaitable<void>
}

/**
 * Define a typed Elysia-AI plugin without decorators or runtime syntax sugar.
 *
 * @param spec - Plugin metadata, optional Zod v4 config schema, and `apply` entry.
 * @returns The same plugin definition with preserved config inference.
 */
export function definePlugin<TConfig = void>(
  spec: PluginDefinition<TConfig>,
): PluginDefinition<TConfig> {
  return spec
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
 * Create a fresh root Cordis {@link Context} for kernel initialization and isolated tests.
 *
 * @returns A newly constructed root Context instance.
 */
export function createRootContext(): Context {
  return new Context()
}

export { Context, CordisError, Fiber, Service }
