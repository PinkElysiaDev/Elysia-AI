/**
 * Debounced L0 silent configuration writeback coordinator with strict echo suppression.
 *
 * Coalesces rapid `window.moved` drag notifications and `live2d.stageChanged` floating-panel
 * notifications into minimal comment-preserving `ctx.config.patch()` edits tagged with
 * {@link LIVE2D_SILENT_WRITEBACK_ACTOR}. While flushing (and whenever matching config events
 * arrive), guarantees zero echo RPCs (`window.apply` / `live2d.setStage` / `live2d.transform`)
 * are sent back to the native executor.
 */

import {
  type ConfigEntry,
  type ConfigService,
  type JsoncPatchOp,
  StaleWriteError,
} from '@elysia-ai/kernel'
import {
  formatLive2dErrorMessage,
  LIVE2D_PACKAGE_NAME,
  type Live2dStageChangedEvent,
  type Live2dStageConfig,
  type Live2dTransformConfig,
  type Live2dWindowMovedEvent,
} from './config.ts'

/** Audit actor identifier marking silent executor-originated L0 config writebacks. */
export const LIVE2D_SILENT_WRITEBACK_ACTOR = 'plugin:live2d:silent-writeback' as const

/** Default debounce window in milliseconds coalescing rapid window drag events (`300ms`). */
export const DEFAULT_WRITEBACK_DEBOUNCE_MS = 300

const MAX_CONFLICT_RETRIES = 2
const ENTRIES_ROOT_SEGMENT = 'entries'
const CONFIG_KEY_SEGMENT = 'config'
const WINDOW_KEY_SEGMENT = 'window'
const STAGE_KEY_SEGMENT = 'stage'
const TRANSFORM_KEY_SEGMENT = 'transform'
const PLUGIN_SHORT_SUFFIX = 'plugin-live2d'
const WRITEBACK_SUMMARY = 'Silent sync of Live2D desktop window/stage state'

/**
 * Construction options for {@link Live2dConfigWritebackCoordinator}.
 */
export interface Live2dConfigWritebackOptions {
  /** Authoritative `ctx.config` service receiving comment-preserving L0 patches. */
  readonly configService: ConfigService
  /** Optional explicit `entries[i].id` to target; auto-detected by plugin name when omitted. */
  readonly entryId?: string
  /** Debounce window in milliseconds merging rapid drag/stage notifications (defaults to `300`). */
  readonly debounceMs?: number
  /** Optional warning callback invoked if config persistence fails after retry. */
  readonly onWriteError?: (message: string, error: unknown) => void
}

/**
 * Outcome returned when manually flushing buffered silent config edits.
 */
export interface ConfigWritebackFlushResult {
  /** Whether a config patch was actually persisted to `ctx.config`. */
  readonly isWritten: boolean
  /** Number of leaf JSONC patch operations committed. */
  readonly editCount: number
}

interface PendingWritebackBatch {
  readonly window: Record<string, number>
  readonly stage: Record<string, unknown>
  readonly transform: Record<string, number>
}

/**
 * Determine whether a configuration entry belongs to `@elysia-ai/plugin-live2d`
 * (or matches an explicit `entryId` override).
 *
 * @param entry - Declarative plugin configuration entry from `elysia.config.json`.
 * @param explicitEntryId - Optional explicit `entry.id` to match.
 * @returns `true` if `entry` targets this Live2D plugin instance.
 */
export function isLive2dConfigEntry(entry: ConfigEntry, explicitEntryId?: string): boolean {
  if (explicitEntryId !== undefined) return entry.id === explicitEntryId
  return entry.plugin === LIVE2D_PACKAGE_NAME || entry.plugin.endsWith(PLUGIN_SHORT_SUFFIX)
}

/**
 * Find the array index of the active Live2D plugin entry inside `entries`.
 *
 * @param entries - Ordered `elysia.config.json#entries` array.
 * @param explicitEntryId - Optional explicit `entry.id` override.
 * @returns Zero-based entry index, or `-1` when not present.
 */
export function findLive2dEntryIndex(
  entries: readonly ConfigEntry[],
  explicitEntryId?: string,
): number {
  return entries.findIndex((entry) => isLive2dConfigEntry(entry, explicitEntryId))
}

/**
 * Locate the active Live2D plugin entry inside `entries`.
 *
 * @param entries - Ordered `elysia.config.json#entries` array.
 * @param explicitEntryId - Optional explicit `entry.id` override.
 * @returns Matching {@link ConfigEntry} or `undefined` when absent.
 */
export function findLive2dConfigEntry(
  entries: readonly ConfigEntry[],
  explicitEntryId?: string,
): ConfigEntry | undefined {
  return entries.find((entry) => isLive2dConfigEntry(entry, explicitEntryId))
}

function appendLeafEdits(
  edits: JsoncPatchOp[],
  entryIndex: number,
  sectionKey: string,
  values: Readonly<Record<string, unknown>>,
): void {
  for (const [fieldKey, fieldValue] of Object.entries(values)) {
    if (fieldValue === undefined) continue
    edits.push({
      path: [ENTRIES_ROOT_SEGMENT, entryIndex, CONFIG_KEY_SEGMENT, sectionKey, fieldKey],
      value: fieldValue,
    })
  }
}

function buildPatchEdits(
  entryIndex: number,
  batch: PendingWritebackBatch,
): readonly JsoncPatchOp[] {
  const edits: JsoncPatchOp[] = []
  appendLeafEdits(edits, entryIndex, WINDOW_KEY_SEGMENT, batch.window)
  appendLeafEdits(edits, entryIndex, STAGE_KEY_SEGMENT, batch.stage)
  appendLeafEdits(edits, entryIndex, TRANSFORM_KEY_SEGMENT, batch.transform)
  return edits
}

/**
 * Debounces and merges executor-originated desktop window drags and floating-panel stage edits
 * into comment-preserving L0 `ctx.config.patch()` writes while tracking echo suppression state.
 */
export class Live2dConfigWritebackCoordinator {
  private readonly configService: ConfigService
  private readonly entryId: string | undefined
  private readonly debounceMs: number
  private readonly onWriteError: ((message: string, error: unknown) => void) | undefined

  private pendingWindow: Partial<Live2dWindowMovedEvent> = {}
  private pendingStage: Partial<Live2dStageConfig> = {}
  private pendingTransform: Partial<Live2dTransformConfig> = {}
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private activeFlushPromise: Promise<ConfigWritebackFlushResult> | null = null
  private isFlushingSilently = false
  private isDisposed = false

  /**
   * Construct a {@link Live2dConfigWritebackCoordinator}.
   *
   * @param options - Config service reference, optional entry ID, debounce window, and error hook.
   */
  constructor(options: Live2dConfigWritebackOptions) {
    this.configService = options.configService
    this.entryId = options.entryId
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_WRITEBACK_DEBOUNCE_MS)
    this.onWriteError = options.onWriteError
  }

  /** Whether a silent writeback patch is currently executing (used to suppress config echoes). */
  get isSuppressingEcho(): boolean {
    return this.isFlushingSilently
  }

  /** Whether desktop window coordinates/dimensions are currently queued for debounced writeback. */
  get hasPendingWindowEdits(): boolean {
    return Object.keys(this.pendingWindow).length > 0
  }

  /** Whether stage physics/background changes are currently queued for debounced writeback. */
  get hasPendingStageEdits(): boolean {
    return Object.keys(this.pendingStage).length > 0
  }

  /** Whether model affine transform changes are currently queued for debounced writeback. */
  get hasPendingTransformEdits(): boolean {
    return Object.keys(this.pendingTransform).length > 0
  }

  /** Whether unsaved window, stage, or transform edits are buffered waiting for debounce flush. */
  get hasPendingEdits(): boolean {
    return this.hasPendingWindowEdits || this.hasPendingStageEdits || this.hasPendingTransformEdits
  }

  /**
   * Queue a desktop `window.moved` notification for debounced L0 silent writeback.
   *
   * Multiple consecutive drag events merge to the latest coordinates before patching.
   *
   * @param event - Validated window coordinate/dimension delta from the executor.
   */
  queueWindowMoved(event: Live2dWindowMovedEvent): void {
    if (this.isDisposed) return
    if (event.x !== undefined) this.pendingWindow = { ...this.pendingWindow, x: event.x }
    if (event.y !== undefined) this.pendingWindow = { ...this.pendingWindow, y: event.y }
    if (event.width !== undefined) {
      this.pendingWindow = { ...this.pendingWindow, width: event.width }
    }
    if (event.height !== undefined) {
      this.pendingWindow = { ...this.pendingWindow, height: event.height }
    }
    this.scheduleDebounceFlush()
  }

  /**
   * Queue an executor `live2d.stageChanged` notification for debounced L0 silent writeback.
   *
   * @param event - Validated partial stage and/or transform update from the executor.
   */
  queueStageChanged(event: Live2dStageChangedEvent): void {
    if (this.isDisposed) return
    if (event.stage !== undefined) {
      this.pendingStage = { ...this.pendingStage, ...event.stage }
    }
    if (event.transform !== undefined) {
      this.pendingTransform = { ...this.pendingTransform, ...event.transform }
    }
    this.scheduleDebounceFlush()
  }

  /**
   * Immediately flush any buffered silent config edits without waiting for the debounce timer.
   *
   * @returns Outcome describing whether a patch was committed and how many leaf edits ran.
   */
  async flushNow(): Promise<ConfigWritebackFlushResult> {
    this.clearDebounceTimer()
    if (this.activeFlushPromise !== null) {
      await this.activeFlushPromise
    }
    if (this.isDisposed || !this.hasPendingEdits) {
      return { isWritten: false, editCount: 0 }
    }

    const batch = this.takePendingBatch()
    const runPromise = this.commitBatchWithRetry(batch)
    this.activeFlushPromise = runPromise
    try {
      return await runPromise
    } finally {
      this.activeFlushPromise = null
      if (!this.isDisposed && this.hasPendingEdits) {
        this.scheduleDebounceFlush()
      }
    }
  }

  /** Cancel pending debounce timers and drop unsent writeback state on plugin unload. */
  dispose(): void {
    this.isDisposed = true
    this.clearDebounceTimer()
    this.pendingWindow = {}
    this.pendingStage = {}
    this.pendingTransform = {}
  }

  private takePendingBatch(): PendingWritebackBatch {
    const batch: PendingWritebackBatch = {
      window: { ...this.pendingWindow } as Record<string, number>,
      stage: { ...this.pendingStage },
      transform: { ...this.pendingTransform } as Record<string, number>,
    }
    this.pendingWindow = {}
    this.pendingStage = {}
    this.pendingTransform = {}
    return batch
  }

  private scheduleDebounceFlush(): void {
    this.clearDebounceTimer()
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.flushNow()
    }, this.debounceMs)
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer === null) return
    clearTimeout(this.debounceTimer)
    this.debounceTimer = null
  }

  private async commitBatchWithRetry(
    batch: PendingWritebackBatch,
  ): Promise<ConfigWritebackFlushResult> {
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt += 1) {
      const snapshot = this.configService.getSnapshot()
      const entryIndex = findLive2dEntryIndex(snapshot.data.entries, this.entryId)
      if (entryIndex < 0) return { isWritten: false, editCount: 0 }

      const edits = buildPatchEdits(entryIndex, batch)
      if (edits.length === 0) return { isWritten: false, editCount: 0 }

      this.isFlushingSilently = true
      try {
        await this.configService.patch({
          expectedRev: snapshot.rev,
          actor: LIVE2D_SILENT_WRITEBACK_ACTOR,
          summary: WRITEBACK_SUMMARY,
          edits,
        })
        return { isWritten: true, editCount: edits.length }
      } catch (error: unknown) {
        if (error instanceof StaleWriteError && attempt + 1 < MAX_CONFLICT_RETRIES) {
          continue
        }
        this.onWriteError?.(
          `Failed silent Live2D config writeback: ${formatLive2dErrorMessage(error)}`,
          error,
        )
        return { isWritten: false, editCount: 0 }
      } finally {
        this.isFlushingSilently = false
      }
    }
    return { isWritten: false, editCount: 0 }
  }
}
