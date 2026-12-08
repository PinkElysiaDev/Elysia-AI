import type { Context, Disposable, Fiber } from '../cordis-facade.ts'
import { createFiberSnapshot, type FiberStatus, toFiberStatus } from '../fiber-status.ts'
import type { PluginStatusChangedEvent, PluginStatusChangeItem } from './types.ts'

/** Default coalescing window in milliseconds for `plugin/status-changed` events. */
export const DEFAULT_STATUS_AGGREGATOR_DEBOUNCE_MS = 50

const INTERNAL_STATUS_EVENT = 'internal/status' as const
const PLUGIN_STATUS_CHANGED_EVENT = 'plugin/status-changed' as const

/** Entry attribution metadata resolved for a managed Cordis Fiber. */
export interface TrackedFiberMetadata {
  readonly entryId: string
  readonly plugin: string
  readonly group?: string
}

/** Construction options for {@link PluginStatusAggregator}. */
export interface PluginStatusAggregatorOptions {
  /** Root or loader Cordis {@link Context} used to subscribe and emit control-plane events. */
  readonly ctx: Context
  /** Resolve entry attribution metadata for a Cordis Fiber (`undefined` for untracked fibers). */
  readonly resolveFiberMetadata: (fiber: Fiber) => TrackedFiberMetadata | undefined
  /** Coalescing window in milliseconds (defaults to `50`). */
  readonly debounceMs?: number
}

interface PendingChangeRecord {
  readonly entryId: string
  readonly plugin: string
  readonly group?: string
  readonly previousStatus: FiberStatus | null
  currentStatus: FiberStatus
  epoch: number
  missingServices: readonly string[]
  errorMessage?: string
}

function toFrozenStatusChange(pending: PendingChangeRecord): PluginStatusChangeItem {
  const baseChange = {
    entryId: pending.entryId,
    plugin: pending.plugin,
    group: pending.group,
    previousStatus: pending.previousStatus,
    currentStatus: pending.currentStatus,
    epoch: pending.epoch,
    missingServices: pending.missingServices,
  }
  return Object.freeze(
    pending.errorMessage !== undefined
      ? { ...baseChange, errorMessage: pending.errorMessage }
      : baseChange,
  )
}

/**
 * Translates Cordis private `internal/status` events (carrying numeric `FiberState`)
 * into pure string {@link FiberStatus} transitions, coalesces rapid bursts over a 50ms
 * window, and emits the authoritative `plugin/status-changed` control-plane event.
 */
export class PluginStatusAggregator {
  readonly #ctx: Context
  readonly #resolveFiberMetadata: (fiber: Fiber) => TrackedFiberMetadata | undefined
  readonly #debounceMs: number
  readonly #pendingByEntryId = new Map<string, PendingChangeRecord>()

  #unsubscribe: Disposable | null = null
  #flushTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Create a {@link PluginStatusAggregator} bound to `options.ctx`.
   *
   * @param options - Context, fiber attribution lookup, and debounce window.
   */
  constructor(options: PluginStatusAggregatorOptions) {
    this.#ctx = options.ctx
    this.#resolveFiberMetadata = options.resolveFiberMetadata
    this.#debounceMs = options.debounceMs ?? DEFAULT_STATUS_AGGREGATOR_DEBOUNCE_MS
  }

  /** Subscribe to Cordis `internal/status` events and begin coalescing transitions. */
  start(): void {
    if (this.#unsubscribe !== null) return
    this.#unsubscribe = this.#ctx.on(INTERNAL_STATUS_EVENT, (fiber: Fiber, oldRawState: number) => {
      this.#handleInternalStatus(fiber, oldRawState)
    })
  }

  /**
   * Record a status transition for an entry that failed or paused prior to Cordis Fiber
   * creation (for example module import failure or fail-closed missing `filters` service).
   *
   * @param change - Pre-translated status change item.
   */
  recordTransition(change: PluginStatusChangeItem): void {
    this.#enqueueChange(change)
  }

  /** Immediately flush all coalesced pending transitions as one `plugin/status-changed` event. */
  flush(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = undefined
    }
    if (this.#pendingByEntryId.size === 0) return

    const changes = [...this.#pendingByEntryId.values()].map(toFrozenStatusChange)
    this.#pendingByEntryId.clear()

    const event: PluginStatusChangedEvent = Object.freeze({
      changes: Object.freeze(changes),
      timestamp: Date.now(),
    })
    this.#ctx.emit(PLUGIN_STATUS_CHANGED_EVENT, event)
  }

  /** Stop listening to `internal/status` and cancel any scheduled flush timer. */
  stop(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = undefined
    }
    this.#pendingByEntryId.clear()
    if (this.#unsubscribe !== null) {
      this.#unsubscribe()
      this.#unsubscribe = null
    }
  }

  #handleInternalStatus(fiber: Fiber, oldRawState: number): void {
    const metadata = this.#resolveFiberMetadata(fiber)
    if (metadata === undefined) return

    const snapshot = createFiberSnapshot(fiber)
    const previousStatus = toFiberStatus(oldRawState)
    this.#enqueueChange({
      entryId: metadata.entryId,
      plugin: metadata.plugin,
      group: metadata.group,
      previousStatus,
      currentStatus: snapshot.status,
      epoch: snapshot.epoch,
      missingServices: snapshot.waitingFor,
      errorMessage: snapshot.errorMessage,
    })
  }

  #enqueueChange(change: PluginStatusChangeItem): void {
    const existing = this.#pendingByEntryId.get(change.entryId)
    if (existing !== undefined) {
      existing.currentStatus = change.currentStatus
      existing.epoch = change.epoch
      existing.missingServices = change.missingServices
      existing.errorMessage = change.errorMessage
    } else {
      this.#pendingByEntryId.set(change.entryId, {
        entryId: change.entryId,
        plugin: change.plugin,
        group: change.group,
        previousStatus: change.previousStatus,
        currentStatus: change.currentStatus,
        epoch: change.epoch,
        missingServices: change.missingServices,
        errorMessage: change.errorMessage,
      })
    }

    if (this.#debounceMs <= 0) {
      this.flush()
      return
    }
    if (this.#flushTimer === undefined) {
      this.#flushTimer = setTimeout(() => {
        this.#flushTimer = undefined
        this.flush()
      }, this.#debounceMs)
      this.#flushTimer.unref?.()
    }
  }
}
