import { randomUUID } from 'node:crypto'

/**
 * Logical cache domains supported by {@link CacheInvalidationBus}.
 *
 * Keeps invalidation payloads compact (< 200 bytes) so single-instance in-process
 * buses and future PostgreSQL `LISTEN/NOTIFY` adapters share one stable wire contract.
 */
export const CacheInvalidationEntity = {
  CHANNEL_RULES: 'channel_rules',
  PERMISSION_POLICIES: 'permission_policies',
  IDENTITY: 'identity',
  CHANNEL: 'channel',
  CONFIG: 'config',
} as const

/** Union of valid cache invalidation entity names. */
export type CacheInvalidationEntity =
  (typeof CacheInvalidationEntity)[keyof typeof CacheInvalidationEntity]

/**
 * Compact cache invalidation signal broadcast after committed mutations.
 */
export interface CacheInvalidationMessage {
  /** Domain entity whose cached entries must be invalidated. */
  readonly entity: CacheInvalidationEntity
  /** Targeted cache key such as a `plugin_id`, `user_id`, `'platform:channel_id'`, or `'*'`. */
  readonly key: string
  /** Emitting instance identifier so multi-node subscribers can skip self-echoes. */
  readonly originId: string
  /** UTC epoch millisecond timestamp when the invalidation was emitted. */
  readonly timestamp: number
}

/** Synchronous listener invoked for each published {@link CacheInvalidationMessage}. */
export type CacheInvalidationHandler = (message: CacheInvalidationMessage) => void

/**
 * Cross-instance cache invalidation bus contract exposed on `ctx.db.invalidation`.
 *
 * Single-instance SQLite deployments use {@link InProcessInvalidationBus};
 * multi-instance PostgreSQL deployments can swap in a `LISTEN/NOTIFY` implementation
 * behind the same interface without changing upstream cache consumers.
 */
export interface CacheInvalidationBus {
  /** Stable identifier representing this local node on the invalidation bus. */
  readonly originId: string
  /** Broadcast an invalidation signal to all active subscribers. */
  publish(message: CacheInvalidationMessage): Promise<void>
  /**
   * Register a subscriber invoked on every published invalidation signal.
   *
   * @param handler - Callback executed with each frozen invalidation message.
   * @returns Idempotent unsubscribe cleanup function.
   */
  subscribe(handler: CacheInvalidationHandler): () => void
  /** Clear all registered subscribers during service teardown. */
  dispose(): void
}

/**
 * Configuration options for {@link InProcessInvalidationBus}.
 */
export interface InProcessInvalidationBusOptions {
  /** Optional stable origin identifier (defaults to a random UUID). */
  readonly originId?: string
  /** Optional isolation hook invoked if a subscriber throws synchronously. */
  readonly onHandlerError?: (error: unknown, message: CacheInvalidationMessage) => void
}

/**
 * Single-instance in-memory {@link CacheInvalidationBus} with per-subscriber fault isolation.
 */
export class InProcessInvalidationBus implements CacheInvalidationBus {
  readonly originId: string
  readonly #handlers = new Set<CacheInvalidationHandler>()
  readonly #onHandlerError:
    | ((error: unknown, message: CacheInvalidationMessage) => void)
    | undefined

  /**
   * Construct an in-process cache invalidation bus for single-instance deployments.
   *
   * @param options - Optional node origin identifier and per-subscriber error handler.
   */
  constructor(options?: InProcessInvalidationBusOptions) {
    this.originId = options?.originId ?? randomUUID()
    this.#onHandlerError = options?.onHandlerError
  }

  /** Number of currently active subscribers attached to this bus. */
  get subscriberCount(): number {
    return this.#handlers.size
  }

  /**
   * Broadcast a frozen copy of `message` to all currently subscribed handlers.
   *
   * Errors thrown by one subscriber are isolated so sibling caches still invalidate.
   *
   * @param message - Invalidation signal describing the mutated entity and key.
   */
  async publish(message: CacheInvalidationMessage): Promise<void> {
    const frozenMessage: CacheInvalidationMessage = Object.freeze({ ...message })
    for (const handler of [...this.#handlers]) {
      this.#dispatchToHandler(handler, frozenMessage)
    }
  }

  /**
   * Subscribe to invalidation messages published through this bus.
   *
   * @param handler - Listener invoked on each published message.
   * @returns Idempotent unsubscribe function.
   */
  subscribe(handler: CacheInvalidationHandler): () => void {
    this.#handlers.add(handler)
    return () => {
      this.#handlers.delete(handler)
    }
  }

  /** Remove all subscribers and release references during service unload. */
  dispose(): void {
    this.#handlers.clear()
  }

  #dispatchToHandler(handler: CacheInvalidationHandler, message: CacheInvalidationMessage): void {
    try {
      handler(message)
    } catch (error) {
      this.#onHandlerError?.(error, message)
    }
  }
}

/**
 * Create a single-instance {@link InProcessInvalidationBus}.
 *
 * @param options - Optional node origin identifier and subscriber error hook.
 * @returns Newly constructed in-process invalidation bus.
 */
export function createInProcessInvalidationBus(
  options?: InProcessInvalidationBusOptions,
): InProcessInvalidationBus {
  return new InProcessInvalidationBus(options)
}
