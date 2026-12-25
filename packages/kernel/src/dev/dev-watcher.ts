import { watch } from 'node:fs'
import path from 'node:path'
import v8 from 'node:v8'
import { AsyncSerialMutex } from '../config/service.ts'
import type { CloseableWatcher, DirectoryWatchFactory } from '../config/watcher.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../errors.ts'

/** Default debounce window in milliseconds for coalescing dev file save bursts. */
export const DEFAULT_DEV_DEBOUNCE_MS = 150

/** Maximum leaf ESM query-busting reloads before escalating to a clean worker restart. */
export const DEFAULT_DEV_MAX_LOCAL_RELOADS = 25

/** Maximum V8 heap net growth in MiB relative to baseline before escalating to restart. */
export const DEFAULT_DEV_MAX_HEAP_DELTA_MB = 256

/** Maximum V8 heap occupancy ratio (`heapUsed / heapSizeLimit`) before escalating to restart. */
export const DEFAULT_DEV_MAX_HEAP_RATIO = 0.75

/** Maximum duration in milliseconds allowed for old fiber disposal before escalating to restart. */
export const DEFAULT_DEV_DISPOSE_TIMEOUT_MS = 5_000

/** Supervisor exit code signaling a controlled zero-backoff worker restart. */
export const DEV_PROCESS_RESTART_EXIT_CODE = 51 as const

const BYTES_PER_MIB = 1024 * 1024
const HEAP_DELTA_DECIMAL_PLACES = 1
const HEAP_RATIO_DECIMAL_PLACES = 2
const PRODUCTION_NODE_ENV = 'production'
const HTTP_STATUS_INTERNAL_ERROR = 500
const BACKSLASH_CHAR = '\\'
const FORWARD_SLASH_CHAR = '/'
const LEADING_DOT_SLASH_PREFIX = './'

/** Action selected by {@link DevWatcher} for a batch of modified workspace files. */
export const DevHmrAction = {
  IGNORE: 'ignore',
  LOCAL_RELOAD: 'local-reload',
  PROCESS_RESTART: 'process-restart',
} as const

/** Union of valid {@link DevHmrAction} values. */
export type DevHmrAction = (typeof DevHmrAction)[keyof typeof DevHmrAction]

/** Memory metrics sampled by {@link DevWatcher} to enforce the ESM heap-growth ceiling. */
export interface DevMemorySnapshot {
  readonly heapUsedBytes: number
  readonly heapSizeLimitBytes: number
}

/** Decision produced when evaluating a batch of changed source files in dev mode. */
export interface DevHmrDecision {
  readonly action: DevHmrAction
  readonly changedFiles: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly reason: string
  readonly exitCode?: typeof DEV_PROCESS_RESTART_EXIT_CODE
}

/** Configuration options for the dev-only {@link DevWatcher}. */
export interface DevWatcherOptions {
  /** Whether file watching is active (must never be constructed in `NODE_ENV=production`). */
  readonly enabled: boolean
  /** Workspace root used to normalize changed paths for prefix matching. */
  readonly rootDir: string
  /** Directories watched for source edits. */
  readonly watchRoots: readonly string[]
  /** Workspace-relative path prefixes that force immediate exit-51 process restart. */
  readonly coreRestartPrefixes: readonly string[]
  /** Resolve changed workspace-relative file paths into affected leaf `entry.id` values. */
  readonly resolveAffectedEntries: (changedFiles: readonly string[]) => readonly string[]
  /** Optional predicate identifying entries that provide services injected by other plugins. */
  readonly isServiceProviderEntry?: (entryId: string) => boolean
  /**
   * Optional predicate returning a restart reason when changed files for an affected entry
   * require a controlled exit-51 restart (e.g. non-entry sub-module changes in native ESM).
   */
  readonly resolveEntryRestartReason?: (
    entryId: string,
    changedFiles: readonly string[],
  ) => string | undefined
  /** Callback executing a bounded leaf reload for one entry with the monotonic HMR version. */
  readonly reloadLeafEntry?: (entryId: string, hmrVersion: number) => Promise<void>
  /** Callback invoked when any of the 4 redlines escalates to a controlled exit-51 restart. */
  readonly onProcessRestart?: (
    exitCode: typeof DEV_PROCESS_RESTART_EXIT_CODE,
    decision: DevHmrDecision,
  ) => Promise<void> | void
  /** Debounce window in milliseconds (defaults to `150`). */
  readonly debounceMs?: number
  /** Local reload ceiling before restart escalation (defaults to `25`). */
  readonly maxLocalReloads?: number
  /** Heap net growth threshold in MiB before restart escalation (defaults to `256`). */
  readonly maxHeapDeltaMb?: number
  /** Heap utilization ratio ceiling before restart escalation (defaults to `0.75`). */
  readonly maxHeapRatio?: number
  /** Old fiber dispose timeout in milliseconds before restart escalation (defaults to `5000`). */
  readonly disposeTimeoutMs?: number
  /** Optional callback notified if an unexpected error occurs inside the debounced watch loop. */
  readonly onError?: (error: unknown) => void
  /** Optional `NODE_ENV` override for deterministic production-guard unit tests. */
  readonly nodeEnv?: string
  /** Optional memory reader override for deterministic heap-threshold tests. */
  readonly getMemorySnapshot?: () => DevMemorySnapshot
  /** Optional recursive directory watch factory for unit tests. */
  readonly watchFn?: DirectoryWatchFactory
}

function normalizeRelativePath(rootDir: string, filePath: string): string {
  const relative = path.isAbsolute(filePath) ? path.relative(rootDir, filePath) : filePath
  const posixPath = relative.split(BACKSLASH_CHAR).join(FORWARD_SLASH_CHAR)
  return posixPath.startsWith(LEADING_DOT_SLASH_PREFIX)
    ? posixPath.slice(LEADING_DOT_SLASH_PREFIX.length)
    : posixPath
}

function readProcessMemorySnapshot(): DevMemorySnapshot {
  return {
    heapUsedBytes: process.memoryUsage().heapUsed,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
  }
}

function defaultRecursiveWatch(
  directoryPath: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
): CloseableWatcher {
  return watch(directoryPath, { recursive: true, persistent: false }, listener)
}

type TimeoutRaceOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'timeout' }
  | { readonly status: 'rejected'; readonly error: unknown }

async function runWithTimeout(task: Promise<void>, timeoutMs: number): Promise<TimeoutRaceOutcome> {
  // Always observe rejections on `task` so late post-timeout rejections never crash Node 24.
  const settledTask: Promise<TimeoutRaceOutcome> = task.then(
    () => ({ status: 'completed' }),
    (error: unknown) => ({ status: 'rejected', error }),
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<TimeoutRaceOutcome>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ status: 'timeout' }), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([settledTask, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Dev-only pure-ESM source watcher implementing bounded leaf query-busting HMR
 * with four mandatory escalation redlines to controlled exit-51 process restart:
 * 1. Core/shared package or service-provider edits (prevents `instanceof` split)
 * 2. Cumulative local reloads >= 25
 * 3. V8 heap growth >= 256 MiB or heap occupancy >= 0.75
 * 4. Leaf dispose/reload failure or timeout > 5000ms
 */
export class DevWatcher {
  readonly #options: DevWatcherOptions
  readonly #normalizedCorePrefixes: readonly string[]
  readonly #debounceMs: number
  readonly #maxLocalReloads: number
  readonly #maxHeapDeltaMb: number
  readonly #maxHeapRatio: number
  readonly #disposeTimeoutMs: number
  readonly #getMemorySnapshot: () => DevMemorySnapshot
  readonly #watchFn: DirectoryWatchFactory
  readonly #baselineHeapUsedBytes: number
  readonly #watchers: CloseableWatcher[] = []
  readonly #pendingFiles = new Set<string>()
  readonly #batchMutex = new AsyncSerialMutex()

  #debounceTimer: ReturnType<typeof setTimeout> | undefined
  #localReloadCount = 0
  #hmrVersion = 0
  #isStopped = false

  /**
   * Construct a dev-only {@link DevWatcher}.
   *
   * @param options - Watch roots, core restart prefixes, budgets, and reload/restart hooks.
   * @throws {ElysiaError} When constructed under `NODE_ENV === 'production'`.
   */
  constructor(options: DevWatcherOptions) {
    const resolvedEnv = options.nodeEnv ?? process.env.NODE_ENV
    if (resolvedEnv === PRODUCTION_NODE_ENV) {
      throw new ElysiaError({
        code: KernelErrorCode.RECONCILE_FAILED,
        domain: ErrorDomain.KERNEL,
        message: 'DevWatcher is strictly forbidden in production mode (NODE_ENV=production)',
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      })
    }

    this.#options = options
    this.#normalizedCorePrefixes = options.coreRestartPrefixes.map((prefix) =>
      normalizeRelativePath(options.rootDir, prefix),
    )
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEV_DEBOUNCE_MS
    this.#maxLocalReloads = options.maxLocalReloads ?? DEFAULT_DEV_MAX_LOCAL_RELOADS
    this.#maxHeapDeltaMb = options.maxHeapDeltaMb ?? DEFAULT_DEV_MAX_HEAP_DELTA_MB
    this.#maxHeapRatio = options.maxHeapRatio ?? DEFAULT_DEV_MAX_HEAP_RATIO
    this.#disposeTimeoutMs = options.disposeTimeoutMs ?? DEFAULT_DEV_DISPOSE_TIMEOUT_MS
    this.#getMemorySnapshot = options.getMemorySnapshot ?? readProcessMemorySnapshot
    this.#watchFn = options.watchFn ?? defaultRecursiveWatch
    this.#baselineHeapUsedBytes = this.#getMemorySnapshot().heapUsedBytes
  }

  /** Number of leaf ESM reloads executed during this worker lifecycle. */
  get localReloadCount(): number {
    return this.#localReloadCount
  }

  /** Start watching configured source roots when `options.enabled` is true. */
  start(): void {
    if (!this.#options.enabled || this.#watchers.length > 0) return
    this.#isStopped = false

    for (const watchRoot of this.#options.watchRoots) {
      const watcher = this.#watchFn(watchRoot, (_eventType, rawFilename) => {
        if (this.#isStopped || rawFilename === null) return
        const resolvedPath = path.join(watchRoot, String(rawFilename))
        this.#queueChangedFile(resolvedPath)
      })
      this.#watchers.push(watcher)
    }
  }

  /** Stop all active filesystem watchers and cancel any pending debounce timer. */
  stop(): void {
    this.#isStopped = true
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer)
      this.#debounceTimer = undefined
    }
    this.#pendingFiles.clear()
    for (const watcher of this.#watchers) {
      watcher.close()
    }
    this.#watchers.length = 0
  }

  /**
   * Classify a batch of changed file paths against all static and budget escalation rules
   * without executing reloads or restarts.
   *
   * @param changedFiles - Absolute or workspace-relative modified file paths.
   * @returns Pure {@link DevHmrDecision}.
   */
  decideChanges(changedFiles: readonly string[]): DevHmrDecision {
    const normalizedFiles = changedFiles.map((file) =>
      normalizeRelativePath(this.#options.rootDir, file),
    )
    if (normalizedFiles.length === 0) {
      return this.#createIgnoreDecision([], 'No changed files')
    }

    const coreHit = this.#findCoreRestartTrigger(normalizedFiles)
    if (coreHit !== undefined) {
      return this.#createRestartDecision(
        normalizedFiles,
        [],
        `Shared/core source modified: ${coreHit}`,
      )
    }

    return this.#decideLeafEntries(normalizedFiles)
  }

  /**
   * Evaluate and execute the HMR action for a batch of changed files, escalating to
   * exit-51 restart if any leaf reload fails or exceeds `disposeTimeoutMs`.
   *
   * @param changedFiles - Absolute or workspace-relative modified file paths.
   * @returns Final executed {@link DevHmrDecision}.
   */
  async handleChangedFiles(changedFiles: readonly string[]): Promise<DevHmrDecision> {
    return this.#batchMutex.runExclusive(async () => {
      const decision = this.decideChanges(changedFiles)
      if (decision.action === DevHmrAction.IGNORE) return decision

      if (decision.action === DevHmrAction.PROCESS_RESTART) {
        await this.#options.onProcessRestart?.(DEV_PROCESS_RESTART_EXIT_CODE, decision)
        return decision
      }

      return this.#executeLeafReloads(decision)
    })
  }

  #decideLeafEntries(normalizedFiles: readonly string[]): DevHmrDecision {
    const affectedEntryIds = [...new Set(this.#options.resolveAffectedEntries(normalizedFiles))]
    if (affectedEntryIds.length === 0) {
      return this.#createIgnoreDecision(
        normalizedFiles,
        'Changed files do not map to any mounted leaf plugin entry',
      )
    }

    const providerHit = affectedEntryIds.find((entryId) =>
      this.#options.isServiceProviderEntry?.(entryId),
    )
    if (providerHit !== undefined) {
      return this.#createRestartDecision(
        normalizedFiles,
        affectedEntryIds,
        `Service-providing plugin "${providerHit}" changed; restarting to prevent instanceof split`,
      )
    }

    const entryRestartReason = this.#findEntryRestartReason(affectedEntryIds, normalizedFiles)
    if (entryRestartReason !== undefined) {
      return this.#createRestartDecision(normalizedFiles, affectedEntryIds, entryRestartReason)
    }

    const budgetFailure = this.#checkBudgetRedlines()
    if (budgetFailure !== undefined) {
      return this.#createRestartDecision(normalizedFiles, affectedEntryIds, budgetFailure)
    }

    return Object.freeze({
      action: DevHmrAction.LOCAL_RELOAD,
      changedFiles: normalizedFiles,
      affectedEntryIds,
      reason: 'Eligible leaf plugin edit within ESM HMR budget',
    })
  }

  #queueChangedFile(filePath: string): void {
    this.#pendingFiles.add(filePath)
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer)
    }
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined
      const batch = [...this.#pendingFiles]
      this.#pendingFiles.clear()
      void this.handleChangedFiles(batch).catch((error: unknown) => {
        this.#options.onError?.(error)
      })
    }, this.#debounceMs)
    this.#debounceTimer.unref?.()
  }

  #findCoreRestartTrigger(normalizedFiles: readonly string[]): string | undefined {
    return normalizedFiles.find((file) =>
      this.#normalizedCorePrefixes.some((prefix) => file === prefix || file.startsWith(prefix)),
    )
  }

  #findEntryRestartReason(
    affectedEntryIds: readonly string[],
    normalizedFiles: readonly string[],
  ): string | undefined {
    const resolveReason = this.#options.resolveEntryRestartReason
    if (resolveReason === undefined) return undefined
    for (const entryId of affectedEntryIds) {
      const reason = resolveReason(entryId, normalizedFiles)
      if (reason !== undefined) return reason
    }
    return undefined
  }

  #checkBudgetRedlines(): string | undefined {
    if (this.#localReloadCount >= this.#maxLocalReloads) {
      return `Local ESM reload ceiling reached (${String(this.#localReloadCount)}/${String(this.#maxLocalReloads)})`
    }

    const memory = this.#getMemorySnapshot()
    const heapDeltaMb = (memory.heapUsedBytes - this.#baselineHeapUsedBytes) / BYTES_PER_MIB
    if (heapDeltaMb >= this.#maxHeapDeltaMb) {
      return `V8 heap growth (${heapDeltaMb.toFixed(HEAP_DELTA_DECIMAL_PLACES)} MiB) reached ceiling (${String(this.#maxHeapDeltaMb)} MiB)`
    }

    const heapRatio =
      memory.heapSizeLimitBytes > 0 ? memory.heapUsedBytes / memory.heapSizeLimitBytes : 0
    if (heapRatio >= this.#maxHeapRatio) {
      return `V8 heap utilization (${heapRatio.toFixed(HEAP_RATIO_DECIMAL_PLACES)}) reached ceiling (${String(this.#maxHeapRatio)})`
    }

    return undefined
  }

  async #escalateToRestart(decision: DevHmrDecision, reason: string): Promise<DevHmrDecision> {
    const escalated = this.#createRestartDecision(
      decision.changedFiles,
      decision.affectedEntryIds,
      reason,
    )
    await this.#options.onProcessRestart?.(DEV_PROCESS_RESTART_EXIT_CODE, escalated)
    return escalated
  }

  async #executeLeafReloads(decision: DevHmrDecision): Promise<DevHmrDecision> {
    const reloadLeafEntry = this.#options.reloadLeafEntry
    if (reloadLeafEntry === undefined) {
      this.#localReloadCount += 1
      return decision
    }

    this.#hmrVersion += 1
    for (const entryId of decision.affectedEntryIds) {
      const outcome = await runWithTimeout(
        Promise.resolve().then(() => reloadLeafEntry(entryId, this.#hmrVersion)),
        this.#disposeTimeoutMs,
      )
      if (outcome.status === 'timeout') {
        return this.#escalateToRestart(
          decision,
          `Leaf entry "${entryId}" reload exceeded ${String(this.#disposeTimeoutMs)}ms dispose timeout`,
        )
      }
      if (outcome.status === 'rejected') {
        const reason =
          outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
        return this.#escalateToRestart(decision, `Leaf entry "${entryId}" reload threw: ${reason}`)
      }
    }

    this.#localReloadCount += 1
    return decision
  }

  #createIgnoreDecision(changedFiles: readonly string[], reason: string): DevHmrDecision {
    return Object.freeze({
      action: DevHmrAction.IGNORE,
      changedFiles,
      affectedEntryIds: [],
      reason,
    })
  }

  #createRestartDecision(
    changedFiles: readonly string[],
    affectedEntryIds: readonly string[],
    reason: string,
  ): DevHmrDecision {
    return Object.freeze({
      action: DevHmrAction.PROCESS_RESTART,
      changedFiles,
      affectedEntryIds,
      reason,
      exitCode: DEV_PROCESS_RESTART_EXIT_CODE,
    })
  }
}
