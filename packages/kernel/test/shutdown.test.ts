import { describe, expect, it, vi } from 'vitest'
import {
  type Context,
  createKernel,
  definePlugin,
  mountRootChild,
  Service,
} from '../src/cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../src/errors.ts'
import { FiberStatus, toFiberStatus } from '../src/fiber-status.ts'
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
const EXIT_CODE_OK: ShutdownExitCode = 0
const EXIT_CODE_L2_RELOAD: ShutdownExitCode = 51
const SHORT_DRAIN_TIMEOUT_MS = 40
const SHORT_HARD_TIMEOUT_MS = 60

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
})
