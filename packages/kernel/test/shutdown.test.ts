import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapKernel } from '../src/bootstrap.ts'
import type { ConfigEntry } from '../src/config/types.ts'
import {
  type Context,
  createKernel,
  definePlugin,
  mountRootChild,
  Service,
} from '../src/cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../src/errors.ts'
import { FiberStatus, toFiberStatus } from '../src/fiber-status.ts'
import type { DynamicModuleImporter } from '../src/loader/module-resolver.ts'
import { createOtelBridge, type OtelBridge } from '../src/logging/otel-bridge.ts'
import { LogLevel } from '../src/logging/types.ts'
import {
  RootChildGroup,
  type ShutdownControllerTarget,
  type ShutdownExitCode,
  ShutdownReason,
  shutdownKernel,
} from '../src/shutdown.ts'

const TEST_ROOT_DIR = '/virtual/elysia-shutdown-test'
const TEMP_DIR_PREFIX = 'elysia-shutdown-order-'
const CONFIG_FILENAME = 'elysia.config.json'
const UTF8_ENCODING = 'utf8'
const AUDIT_GRACE_ZERO = 0
const STATUS_DEBOUNCE_ZERO = 0
const EXIT_CODE_OK: ShutdownExitCode = 0
const EXIT_CODE_L2_RELOAD: ShutdownExitCode = 51
const SHORT_DRAIN_TIMEOUT_MS = 40
const SHORT_HARD_TIMEOUT_MS = 60

const createdTempDirs: string[] = []

afterEach(async () => {
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath !== undefined) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function makeTestEntry(overrides: Partial<ConfigEntry> & { readonly id: string }): ConfigEntry {
  return {
    plugin: `virtual:${overrides.id}`,
    enabled: true,
    required: false,
    config: {},
    ...overrides,
  }
}

interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function createSilentKernel(otelBridge?: OtelBridge) {
  return createKernel({
    rootDir: TEST_ROOT_DIR,
    logLevel: LogLevel.FATAL,
    logDestination: { write(): void {} },
    otelBridge,
  })
}

class MockControlPlaneService extends Service {
  static readonly provide = 'webui' as const

  constructor(ctx: Context) {
    super(ctx, MockControlPlaneService.provide)
  }
}

class MockDatabaseService extends Service {
  static readonly provide = 'db' as const

  constructor(ctx: Context) {
    super(ctx, MockDatabaseService.provide)
  }
}

class MockProtocolService extends Service {
  static readonly provide = 'protocol' as const

  constructor(ctx: Context) {
    super(ctx, MockProtocolService.provide)
  }
}

describe('Safe 6-Step Kernel Shutdown Protocol', () => {
  it('disposes root children in strict business -> database -> control-plane order and NEVER calls root.fiber.dispose()', async () => {
    let flushCalls = 0
    const otelBridge = createOtelBridge({
      tracer: createOtelBridge().tracer,
      async flush() {
        flushCalls += 1
      },
    })
    const kernel = createSilentKernel(otelBridge)
    const rootDisposeSpy = vi.spyOn(kernel.root.fiber, 'dispose')
    const teardownOrder: string[] = []

    const controlPlanePlugin = definePlugin({
      name: 'webui-control-plane',
      apply(ctx) {
        ctx.plugin(MockControlPlaneService)
        ctx.effect(() => async () => {
          teardownOrder.push('control-plane:start')
          await Promise.resolve()
          teardownOrder.push('control-plane:end')
        })
      },
    })

    const databasePlugin = definePlugin({
      name: 'database-core',
      apply(ctx) {
        ctx.plugin(MockDatabaseService)
        ctx.effect(() => async () => {
          teardownOrder.push('database:start')
          await Promise.resolve()
          teardownOrder.push('database:end')
        })
      },
    })

    const protocolPlugin = definePlugin({
      name: 'business-protocol',
      inject: [MockDatabaseService.provide] as const,
      apply(ctx) {
        ctx.plugin(MockProtocolService)
        ctx.effect(() => async () => {
          teardownOrder.push('business-protocol:end')
        })
      },
    })

    const runtimePlugin = definePlugin({
      name: 'business-runtime',
      inject: [MockDatabaseService.provide, MockProtocolService.provide] as const,
      apply(ctx) {
        ctx.effect(() => async () => {
          teardownOrder.push('business-runtime:end')
        })
      },
    })

    const webuiFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, controlPlanePlugin)
    const dbFiber = mountRootChild(kernel, RootChildGroup.DATABASE, databasePlugin)
    const protocolFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, protocolPlugin)
    const runtimeFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, runtimePlugin)

    await Promise.all([webuiFiber, dbFiber, protocolFiber, runtimeFiber])
    expect(kernel.isShuttingDown()).toBe(false)

    const report = await kernel.shutdown({
      reason: ShutdownReason.SIGNAL,
      exitCode: EXIT_CODE_OK,
    })

    expect(rootDisposeSpy).toHaveBeenCalledTimes(0)
    expect(kernel.isShuttingDown()).toBe(true)
    expect(report.exitCode).toBe(EXIT_CODE_OK)
    expect(report.timedOut).toBe(false)
    expect(report.errors).toEqual([])
    expect(report.disposedGroups).toEqual([
      RootChildGroup.BUSINESS,
      RootChildGroup.DATABASE,
      RootChildGroup.CONTROL_PLANE,
    ])
    expect(flushCalls).toBe(1)

    const lastBusinessIdx = Math.max(
      teardownOrder.indexOf('business-runtime:end'),
      teardownOrder.indexOf('business-protocol:end'),
    )
    const dbStartIdx = teardownOrder.indexOf('database:start')
    const dbEndIdx = teardownOrder.indexOf('database:end')
    const cpStartIdx = teardownOrder.indexOf('control-plane:start')
    expect(lastBusinessIdx).toBeLessThan(dbStartIdx)
    expect(dbEndIdx).toBeLessThan(cpStartIdx)

    expect(toFiberStatus(runtimeFiber.state)).toBe(FiberStatus.DISPOSED)
    expect(toFiberStatus(protocolFiber.state)).toBe(FiberStatus.DISPOSED)
    expect(toFiberStatus(dbFiber.state)).toBe(FiberStatus.DISPOSED)
    expect(toFiberStatus(webuiFiber.state)).toBe(FiberStatus.DISPOSED)
  })

  it('flips shuttingDown synchronously, rejects new plugins/effects/listeners, and deduplicates concurrent shutdowns', async () => {
    const kernel = createSilentKernel()

    let childCtx!: Context
    const activeChildPlugin = definePlugin({
      name: 'active-child-plugin',
      apply(ctx) {
        childCtx = ctx
      },
    })
    const childFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, activeChildPlugin)
    await childFiber

    const drainGate = createDeferred<void>()
    let drainInvocations = 0

    const firstShutdown = kernel.shutdown({
      reason: ShutdownReason.L2_RESTART,
      exitCode: EXIT_CODE_L2_RELOAD,
      async onDrain(signal) {
        drainInvocations += 1
        expect(signal.aborted).toBe(false)
        await drainGate.promise
      },
    })

    // Latch must flip synchronously before onDrain yields.
    expect(kernel.isShuttingDown()).toBe(true)

    const duplicateShutdown = shutdownKernel(kernel, {
      reason: ShutdownReason.SIGNAL,
      exitCode: EXIT_CODE_OK,
    })
    expect(duplicateShutdown).toBe(firstShutdown)

    const dummyPlugin = definePlugin({ name: 'late-plugin', apply() {} })
    const blockedCalls: ReadonlyArray<() => unknown> = [
      () => kernel.mountRootChild(RootChildGroup.BUSINESS, dummyPlugin),
      () => kernel.root.plugin(dummyPlugin),
      () => kernel.root.effect(() => () => {}),
      () => kernel.root.on('internal/status', () => {}),
      () => childCtx.effect(() => () => {}),
      () => childCtx.plugin(dummyPlugin),
    ]

    for (const attempt of blockedCalls) {
      let caught: unknown
      try {
        attempt()
      } catch (error) {
        caught = error
      }
      expect(ElysiaError.is(caught)).toBe(true)
      if (ElysiaError.is(caught)) {
        expect(caught.code).toBe(KernelErrorCode.INACTIVE_EFFECT)
        expect(caught.domain).toBe(ErrorDomain.KERNEL)
      }
    }

    drainGate.resolve()
    const report = await firstShutdown
    expect(drainInvocations).toBe(1)
    expect(report.exitCode).toBe(EXIT_CODE_L2_RELOAD)
    expect(report.timedOut).toBe(false)
  })

  it('aborts a stalled drain hook after drainTimeoutMs and still disposes all fiber groups', async () => {
    const kernel = createSilentKernel()
    const drainHold = createDeferred<void>()
    let isSignalAborted = false
    let isBusinessDisposed = false

    const bizPlugin = definePlugin({
      name: 'biz-after-drain-timeout',
      apply(ctx) {
        ctx.effect(() => () => {
          isBusinessDisposed = true
        })
      },
    })
    const bizFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, bizPlugin)
    await bizFiber

    try {
      const report = await kernel.shutdown({
        reason: ShutdownReason.SIGNAL,
        drainTimeoutMs: SHORT_DRAIN_TIMEOUT_MS,
        async onDrain(signal) {
          signal.addEventListener('abort', () => {
            isSignalAborted = true
          })
          await drainHold.promise
        },
      })

      expect(isSignalAborted).toBe(true)
      expect(isBusinessDisposed).toBe(true)
      expect(report.timedOut).toBe(false)
      expect(report.errors.some((entry) => entry.includes('drain: timed out'))).toBe(true)
      expect(report.disposedGroups).toEqual([
        RootChildGroup.BUSINESS,
        RootChildGroup.DATABASE,
        RootChildGroup.CONTROL_PLANE,
      ])
    } finally {
      drainHold.resolve()
    }
  })

  it('trips the hardTimeoutMs fuse and returns timedOut=true when a plugin hangs during dispose', async () => {
    const kernel = createSilentKernel()
    const rootDisposeSpy = vi.spyOn(kernel.root.fiber, 'dispose')
    const hungCleanupGate = createDeferred<void>()

    const hungPlugin = definePlugin({
      name: 'hung-business-plugin',
      apply(ctx) {
        ctx.effect(() => async () => {
          await hungCleanupGate.promise
        })
      },
    })
    const hungFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, hungPlugin)
    await hungFiber

    try {
      const report = await kernel.shutdown({
        reason: ShutdownReason.SIGNAL,
        hardTimeoutMs: SHORT_HARD_TIMEOUT_MS,
      })

      expect(rootDisposeSpy).toHaveBeenCalledTimes(0)
      expect(report.timedOut).toBe(true)
      expect(report.disposedGroups).toEqual([])
      expect(report.errors.some((entry) => entry.includes('hard timeout exceeded'))).toBe(true)
    } finally {
      hungCleanupGate.resolve()
    }
  })

  it('isolates disposal and flush errors across groups on a standalone ShutdownControllerTarget', async () => {
    let isMarkedShuttingDown = false
    const disposedOrder: string[] = []

    const controllerTarget: ShutdownControllerTarget = {
      markShuttingDown() {
        isMarkedShuttingDown = true
      },
      takeGroupFibers(group) {
        if (group === RootChildGroup.BUSINESS) {
          return [
            {
              name: 'failing-biz',
              async dispose() {
                disposedOrder.push('business')
                throw new Error('socket already closed')
              },
            },
          ]
        }
        if (group === RootChildGroup.CONTROL_PLANE) {
          return [
            {
              name: 'webui',
              async dispose() {
                disposedOrder.push('control-plane')
              },
            },
          ]
        }
        return []
      },
      async flushObservability() {
        throw new Error('exporter flush failed')
      },
    }

    const first = shutdownKernel(controllerTarget)
    const second = shutdownKernel(controllerTarget)
    expect(second).toBe(first)
    expect(isMarkedShuttingDown).toBe(true)

    const report = await first
    expect(disposedOrder).toEqual(['business', 'control-plane'])
    expect(report.timedOut).toBe(false)
    expect(report.disposedGroups).toEqual([
      RootChildGroup.BUSINESS,
      RootChildGroup.DATABASE,
      RootChildGroup.CONTROL_PLANE,
    ])
    expect(report.errors).toEqual([
      'business/failing-biz: socket already closed',
      'flush: exporter flush failed',
    ])
  })

  it('disposes ctx.loader user plugin entries in reverse order strictly BEFORE DATABASE disposal and keeps disposeAllEntries idempotent (K1-H1)', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const entryAlpha = makeTestEntry({ id: 'entry-alpha', plugin: 'virtual:entry-alpha' })
    const entryBeta = makeTestEntry({ id: 'entry-beta', plugin: 'virtual:entry-beta' })
    await writeFile(
      configPath,
      JSON.stringify({ schemaVersion: 1, entries: [entryAlpha, entryBeta] }),
      UTF8_ENCODING,
    )

    const timeline: string[] = []
    const cleanupCounts = new Map<string, number>()
    let isDbClosed = false

    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply(ctx) {
          ctx.effect(() => async () => {
            if (isDbClosed || ctx.get('db', true) === undefined) {
              throw new Error(`database already closed during ${specifier} cleanup`)
            }
            cleanupCounts.set(specifier, (cleanupCounts.get(specifier) ?? 0) + 1)
            timeline.push(`${specifier}:cleanup:start`)
            await Promise.resolve()
            timeline.push(`${specifier}:cleanup:end`)
          })
        },
      }),
    })

    const result = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath,
        logLevel: LogLevel.FATAL,
        logDestination: { write(): void {} },
      },
      configOptions: { configPath },
      loaderOptions: {
        rootDir: workspaceDir,
        moduleImporter,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      },
      async mountDatabase(kernel) {
        const dbPlugin = definePlugin({
          name: 'mock-database',
          apply(ctx) {
            ctx.plugin(MockDatabaseService)
            ctx.effect(() => async () => {
              timeline.push('db:close:start')
              await Promise.resolve()
              isDbClosed = true
              timeline.push('db:close:end')
            })
          },
        })
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.DATABASE, dbPlugin))
      },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })

    const report = await result.kernel.shutdown({
      reason: ShutdownReason.SIGNAL,
      exitCode: EXIT_CODE_OK,
    })

    expect(report.timedOut).toBe(false)
    expect(report.errors).toEqual([])
    expect(report.disposedGroups).toEqual([
      RootChildGroup.BUSINESS,
      RootChildGroup.DATABASE,
      RootChildGroup.CONTROL_PLANE,
    ])

    const betaStartIdx = timeline.indexOf('virtual:entry-beta:cleanup:start')
    const betaEndIdx = timeline.indexOf('virtual:entry-beta:cleanup:end')
    const alphaStartIdx = timeline.indexOf('virtual:entry-alpha:cleanup:start')
    const alphaEndIdx = timeline.indexOf('virtual:entry-alpha:cleanup:end')
    const dbCloseStartIdx = timeline.indexOf('db:close:start')
    const dbCloseEndIdx = timeline.indexOf('db:close:end')

    expect(betaStartIdx).toBeGreaterThanOrEqual(0)
    expect(betaStartIdx).toBeLessThan(betaEndIdx)
    expect(betaEndIdx).toBeLessThan(alphaStartIdx)
    expect(alphaStartIdx).toBeLessThan(alphaEndIdx)
    expect(alphaEndIdx).toBeLessThan(dbCloseStartIdx)
    expect(dbCloseStartIdx).toBeLessThan(dbCloseEndIdx)

    // CONTROL_PLANE loader teardown and extra explicit calls must stay strictly idempotent.
    await result.loader.disposeAllEntries()
    expect(cleanupCounts.get('virtual:entry-alpha')).toBe(1)
    expect(cleanupCounts.get('virtual:entry-beta')).toBe(1)
    expect(result.loader.listEntries().items).toEqual([])
  })

  it('blocks concurrent reconcile() and reloadEntry() during disposeAllEntries() so zero entries resurrect (K3-M4)', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const entryA = makeTestEntry({ id: 'entry-a', plugin: 'virtual:entry-a' })
    const entryB = makeTestEntry({ id: 'entry-b', plugin: 'virtual:entry-b' })
    await writeFile(
      configPath,
      JSON.stringify({ schemaVersion: 1, entries: [entryA] }),
      UTF8_ENCODING,
    )

    const cleanupGate = createDeferred<void>()
    const cleanupEntered = createDeferred<void>()
    const mountCounts = new Map<string, number>()

    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply(ctx) {
          mountCounts.set(specifier, (mountCounts.get(specifier) ?? 0) + 1)
          ctx.effect(() => async () => {
            if (specifier === 'virtual:entry-a') {
              cleanupEntered.resolve()
              await cleanupGate.promise
            }
          })
        },
      }),
    })

    const booted = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath,
        logLevel: LogLevel.FATAL,
        logDestination: { write(): void {} },
      },
      configOptions: { configPath },
      loaderOptions: {
        rootDir: workspaceDir,
        moduleImporter,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })

    try {
      const disposePromise = booted.loader.disposeAllEntries()
      await cleanupEntered.promise

      const concurrentReconcile = booted.loader.reconcile([entryA, entryB])
      const concurrentReload = booted.loader.reloadEntry('entry-a')

      cleanupGate.resolve()
      const [, reconcileSummary, reloadRecord] = await Promise.all([
        disposePromise,
        concurrentReconcile,
        concurrentReload,
      ])

      expect(reconcileSummary.added).toEqual([])
      expect(reconcileSummary.updated).toEqual([])
      expect(reconcileSummary.removed).toEqual([])
      expect(reconcileSummary.unchanged).toEqual([])
      expect(reconcileSummary.failed).toEqual([])
      expect(reloadRecord.status).toBe(FiberStatus.DISPOSED)

      // Post-dispose reconcile must also short-circuit without reviving entries.
      const lateSummary = await booted.loader.reconcile([entryA, entryB])
      expect(lateSummary.added).toEqual([])
      expect(mountCounts.get('virtual:entry-a')).toBe(1)
      expect(mountCounts.get('virtual:entry-b')).toBeUndefined()
      expect(booted.loader.listEntries().items).toEqual([])
    } finally {
      await booted.kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: EXIT_CODE_OK })
    }

    // Reverse K3-M4 interleaving: reloadEntry enters disposeSlotFiber first, then disposeAllEntries arrives.
    const raceCleanupEntered = createDeferred<void>()
    const raceCleanupGate = createDeferred<void>()
    let raceMountCount = 0
    const entryRace = makeTestEntry({ id: 'entry-race', plugin: 'virtual:entry-race' })
    const raceConfigPath = path.join(workspaceDir, 'race.config.json')
    await writeFile(
      raceConfigPath,
      JSON.stringify({ schemaVersion: 1, entries: [entryRace] }),
      UTF8_ENCODING,
    )

    const raceBooted = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath: raceConfigPath,
        logLevel: LogLevel.FATAL,
        logDestination: { write(): void {} },
      },
      configOptions: { configPath: raceConfigPath },
      loaderOptions: {
        rootDir: workspaceDir,
        moduleImporter: async (specifier) => ({
          default: definePlugin({
            name: specifier,
            apply(ctx) {
              raceMountCount += 1
              ctx.effect(() => async () => {
                raceCleanupEntered.resolve()
                await raceCleanupGate.promise
              })
            },
          }),
        }),
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })

    try {
      const reloadInFlight = raceBooted.loader.reloadEntry('entry-race')
      await raceCleanupEntered.promise
      const disposeDuringReload = raceBooted.loader.disposeAllEntries()
      raceCleanupGate.resolve()

      const [reloadedDuringDispose] = await Promise.all([reloadInFlight, disposeDuringReload])
      expect(reloadedDuringDispose.status).toBe(FiberStatus.DISPOSED)
      expect(raceMountCount).toBe(1)
      expect(raceBooted.loader.listEntries().items).toEqual([])
    } finally {
      await raceBooted.kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: EXIT_CODE_OK })
    }
  })
})
