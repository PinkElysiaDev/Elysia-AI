import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type CloseableWatcher,
  DEFAULT_DEV_DEBOUNCE_MS,
  DEFAULT_DEV_MAX_HEAP_DELTA_MB,
  DEFAULT_DEV_MAX_LOCAL_RELOADS,
  DEV_PROCESS_RESTART_EXIT_CODE,
  DevHmrAction,
  type DevHmrDecision,
  type DevMemorySnapshot,
  DevWatcher,
  ElysiaError,
  KernelErrorCode,
} from '../src/index.ts'

const WORKSPACE_ROOT = '/workspace/elysia-ai'
const CORE_PREFIXES: readonly string[] = ['packages/', 'package.json', 'patches/']
const LEAF_PLUGIN_FILE = 'plugins/demo-leaf/src/index.ts'
const PROVIDER_PLUGIN_FILE = 'plugins/shared-provider/src/index.ts'
const CORE_RUNTIME_FILE = 'packages/runtime/src/index.ts'
const UNMAPPED_README_FILE = 'docs/notes.md'
const BYTES_PER_MIB = 1024 * 1024
const BASELINE_HEAP_MB = 100
const HEAP_LIMIT_MB = 1024
const HEAP_RATIO_LIMIT_BYTES = 1000 * BYTES_PER_MIB
const HEAP_RATIO_EXCEEDED_BYTES = 800 * BYTES_PER_MIB
const FAST_DISPOSE_TIMEOUT_MS = 5_000

function createMemoryMb(
  heapUsedMb: number,
  heapLimitMb: number = HEAP_LIMIT_MB,
): DevMemorySnapshot {
  return {
    heapUsedBytes: heapUsedMb * BYTES_PER_MIB,
    heapSizeLimitBytes: heapLimitMb * BYTES_PER_MIB,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('DevWatcher pure-ESM HMR redlines and production safety guard', () => {
  it('throws immediately when instantiated under NODE_ENV=production', () => {
    try {
      new DevWatcher({
        enabled: true,
        rootDir: WORKSPACE_ROOT,
        watchRoots: [],
        coreRestartPrefixes: CORE_PREFIXES,
        resolveAffectedEntries: () => [],
        nodeEnv: 'production',
      })
      expect.unreachable('Expected DevWatcher to refuse production mode')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      expect((error as ElysiaError).code).toBe(KernelErrorCode.RECONCILE_FAILED)
    }
  })

  it('escalates immediately to exit 51 on core package or service-provider edits (Redline 1)', async () => {
    const restartCalls: { readonly exitCode: number; readonly decision: DevHmrDecision }[] = []

    const watcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      getMemorySnapshot: () => createMemoryMb(BASELINE_HEAP_MB),
      resolveAffectedEntries: (files) =>
        files.includes(PROVIDER_PLUGIN_FILE) ? ['provider-entry'] : [],
      isServiceProviderEntry: (entryId) => entryId === 'provider-entry',
      onProcessRestart: (exitCode, decision) => {
        restartCalls.push({ exitCode, decision })
      },
    })

    const ignored = await watcher.handleChangedFiles([UNMAPPED_README_FILE])
    expect(ignored.action).toBe(DevHmrAction.IGNORE)

    const coreDecision = await watcher.handleChangedFiles([CORE_RUNTIME_FILE])
    expect(coreDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(coreDecision.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)

    const providerDecision = await watcher.handleChangedFiles([PROVIDER_PLUGIN_FILE])
    expect(providerDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(providerDecision.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)

    expect(restartCalls).toHaveLength(2)
    expect(restartCalls.every((call) => call.exitCode === DEV_PROCESS_RESTART_EXIT_CODE)).toBe(true)
  })

  it('allows up to 25 local leaf reloads then escalates the 26th to exit 51 (Redline 2)', async () => {
    const reloadedVersions: number[] = []
    const restartCalls: DevHmrDecision[] = []

    const watcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      getMemorySnapshot: () => createMemoryMb(BASELINE_HEAP_MB),
      resolveAffectedEntries: () => ['demo-leaf'],
      reloadLeafEntry: async (_entryId, version) => {
        reloadedVersions.push(version)
      },
      onProcessRestart: (_exitCode, decision) => {
        restartCalls.push(decision)
      },
    })

    for (let index = 0; index < DEFAULT_DEV_MAX_LOCAL_RELOADS; index += 1) {
      const decision = await watcher.handleChangedFiles([LEAF_PLUGIN_FILE])
      expect(decision.action).toBe(DevHmrAction.LOCAL_RELOAD)
    }
    expect(watcher.localReloadCount).toBe(DEFAULT_DEV_MAX_LOCAL_RELOADS)
    expect(reloadedVersions).toHaveLength(DEFAULT_DEV_MAX_LOCAL_RELOADS)
    expect(restartCalls).toHaveLength(0)

    // 26th reload hits the 25-reload ESM module-graph ceiling and escalates to exit 51.
    const escalated = await watcher.handleChangedFiles([LEAF_PLUGIN_FILE])
    expect(escalated.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(escalated.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)
    expect(restartCalls).toHaveLength(1)
  })

  it('escalates to exit 51 when V8 heap growth reaches 256 MiB or ratio reaches 0.75 (Redline 3)', async () => {
    let currentMemory = createMemoryMb(BASELINE_HEAP_MB)
    const watcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      getMemorySnapshot: () => currentMemory,
      resolveAffectedEntries: () => ['demo-leaf'],
    })

    expect(watcher.decideChanges([LEAF_PLUGIN_FILE]).action).toBe(DevHmrAction.LOCAL_RELOAD)

    // Net heap growth hits 256 MiB threshold.
    currentMemory = createMemoryMb(BASELINE_HEAP_MB + DEFAULT_DEV_MAX_HEAP_DELTA_MB)
    const deltaDecision = watcher.decideChanges([LEAF_PLUGIN_FILE])
    expect(deltaDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(deltaDecision.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)

    // Heap occupancy ratio hits 0.80 >= 0.75 even with small baseline delta.
    const ratioWatcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      getMemorySnapshot: () => ({
        heapUsedBytes: HEAP_RATIO_EXCEEDED_BYTES,
        heapSizeLimitBytes: HEAP_RATIO_LIMIT_BYTES,
      }),
      resolveAffectedEntries: () => ['demo-leaf'],
    })
    expect(ratioWatcher.decideChanges([LEAF_PLUGIN_FILE]).action).toBe(DevHmrAction.PROCESS_RESTART)
  })

  it('escalates deterministically on timeout/error without unhandled rejections and coalesces debounced edits', async () => {
    vi.useFakeTimers()
    const restartReasons: string[] = []
    let rejectHangingReload!: (error: Error) => void

    const timeoutWatcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      disposeTimeoutMs: FAST_DISPOSE_TIMEOUT_MS,
      getMemorySnapshot: () => createMemoryMb(BASELINE_HEAP_MB),
      resolveAffectedEntries: () => ['hanging-leaf'],
      reloadLeafEntry: () =>
        new Promise<void>((_resolve, reject) => {
          rejectHangingReload = reject
        }),
      onProcessRestart: (_exitCode, decision) => {
        restartReasons.push(decision.reason)
      },
    })

    const timeoutDecisionPromise = timeoutWatcher.handleChangedFiles([LEAF_PLUGIN_FILE])
    await vi.advanceTimersByTimeAsync(FAST_DISPOSE_TIMEOUT_MS)
    const timeoutDecision = await timeoutDecisionPromise
    expect(timeoutDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(restartReasons[0]).toContain('dispose timeout')

    // Rejecting the abandoned reload promise after timeout must not produce unhandledRejection.
    rejectHangingReload(new Error('late disposal failure after timeout'))
    await Promise.resolve()

    const throwingWatcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [],
      coreRestartPrefixes: CORE_PREFIXES,
      nodeEnv: 'development',
      getMemorySnapshot: () => createMemoryMb(BASELINE_HEAP_MB),
      resolveAffectedEntries: () => ['throwing-leaf'],
      reloadLeafEntry: async () => {
        throw new Error('module syntax crash')
      },
      onProcessRestart: (_exitCode, decision) => {
        restartReasons.push(decision.reason)
      },
    })

    const errorDecision = await throwingWatcher.handleChangedFiles([LEAF_PLUGIN_FILE])
    expect(errorDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
    expect(restartReasons[1]).toContain('module syntax crash')

    // Deterministic fake-timer debounce coalesces burst file events and stop() closes watchers cleanly.
    let capturedListener:
      | ((eventType: string, filename: string | Buffer | null) => void)
      | undefined
    let isWatcherClosed = false
    const reloadedBatches: string[] = []

    const debouncedWatcher = new DevWatcher({
      enabled: true,
      rootDir: WORKSPACE_ROOT,
      watchRoots: [`${WORKSPACE_ROOT}/plugins`],
      coreRestartPrefixes: CORE_PREFIXES,
      debounceMs: DEFAULT_DEV_DEBOUNCE_MS,
      nodeEnv: 'development',
      getMemorySnapshot: () => createMemoryMb(BASELINE_HEAP_MB),
      resolveAffectedEntries: () => ['demo-leaf'],
      reloadLeafEntry: async (entryId) => {
        reloadedBatches.push(entryId)
      },
      watchFn: (_dirPath, listener): CloseableWatcher => {
        capturedListener = listener
        return {
          close(): void {
            isWatcherClosed = true
          },
        }
      },
    })

    debouncedWatcher.start()
    capturedListener?.('change', 'demo-leaf/src/index.ts')
    capturedListener?.('change', 'demo-leaf/src/index.ts')
    await vi.advanceTimersByTimeAsync(DEFAULT_DEV_DEBOUNCE_MS)
    expect(reloadedBatches).toEqual(['demo-leaf'])

    debouncedWatcher.stop()
    expect(isWatcherClosed).toBe(true)
  })
})
