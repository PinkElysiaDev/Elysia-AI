import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  type Context,
  createKernel,
  definePlugin,
  orderedEffect,
  Service,
} from '../src/cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../src/errors.ts'
import { createFiberSnapshot, FiberStatus, toFiberStatus } from '../src/fiber-status.ts'
import { LogLevel } from '../src/logging/types.ts'

const TEST_ROOT_DIR = '/virtual/elysia-fiber-test'
const HTTP_INTERNAL_ERROR = 500
const DISPOSABLE_COUNT_ZERO = 0
const FIRST_UNLOAD_PASS = 1
const RAPID_UPDATE_COUNT = 5
const FINAL_CONVERGED_VERSION = 5
const BAD_CONFIG_PORT = -1
const VALID_CONFIG_PORT = 8080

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

function createSilentKernel() {
  return createKernel({
    rootDir: TEST_ROOT_DIR,
    logLevel: LogLevel.FATAL,
    logDestination: { write(): void {} },
  })
}

class UpstreamService extends Service {
  static readonly provide = 'upstream' as const

  constructor(ctx: Context) {
    super(ctx, UpstreamService.provide)
  }
}

describe('Cordis V6 Fiber Concurrency, Epoch Convergence & FAILED Valve', () => {
  it('V6-1: rejects effect(), on(), and plugin() during UNLOADING with KERNEL_INACTIVE_EFFECT', async () => {
    const kernel = createSilentKernel()
    const caughtErrors: ElysiaError[] = []
    let unloadCount = 0

    const leakPlugin = definePlugin({
      name: 'unloading-leak-plugin',
      apply() {},
    })

    const targetPlugin = definePlugin({
      name: 'unloading-guard-plugin',
      apply(ctx) {
        ctx.effect(() => () => {
          unloadCount += 1
          if (unloadCount !== FIRST_UNLOAD_PASS) return
          expect(ctx.fiber.uid).not.toBeNull()
          expect(toFiberStatus(ctx.fiber.state)).toBe(FiberStatus.UNLOADING)

          const forbiddenRegistrations: ReadonlyArray<() => unknown> = [
            () => ctx.effect(() => () => {}),
            () => ctx.on('internal/status', () => {}),
            () => ctx.plugin(leakPlugin),
          ]
          for (const attempt of forbiddenRegistrations) {
            try {
              attempt()
            } catch (error) {
              expect(ElysiaError.is(error)).toBe(true)
              if (ElysiaError.is(error)) {
                caughtErrors.push(error)
              }
            }
          }
        })
      },
    })

    const fiber = kernel.root.plugin(targetPlugin)
    await fiber
    await fiber.restart()

    expect(caughtErrors.map((err) => err.code)).toEqual([
      KernelErrorCode.INACTIVE_EFFECT,
      KernelErrorCode.INACTIVE_EFFECT,
      KernelErrorCode.INACTIVE_EFFECT,
    ])
    for (const err of caughtErrors) {
      expect(err.domain).toBe(ErrorDomain.KERNEL)
      expect(err.httpStatus).toBe(HTTP_INTERNAL_ERROR)
      expect(err.retryable).toBe(false)
    }
    expect(kernel.root.registry.has(leakPlugin)).toBe(false)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.ACTIVE)

    await fiber.dispose()
    expect(fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.DISPOSED)
  })

  it('V6-2a: rolls back sync and async orderedEffect generators in strict serial LIFO order', async () => {
    const kernel = createSilentKernel()
    const syncRollbackOrder: string[] = []
    const asyncRollbackOrder: string[] = []
    const serialDisposeOrder: string[] = []

    expect(() => {
      orderedEffect(
        kernel.root,
        function* () {
          yield () => {
            syncRollbackOrder.push('A')
          }
          yield () => {
            syncRollbackOrder.push('B')
          }
          throw new Error('sync-ordered-failure')
        },
        'test:sync-ordered',
      )
    }).toThrow('sync-ordered-failure')
    expect(syncRollbackOrder).toEqual(['B', 'A'])

    const asyncCleanupDone = createDeferred<void>()
    const failingAsyncEffect = orderedEffect(
      kernel.root,
      async function* () {
        yield () => {
          asyncRollbackOrder.push('A')
          asyncCleanupDone.resolve()
        }
        await Promise.resolve()
        yield () => {
          asyncRollbackOrder.push('B')
        }
        throw new Error('async-ordered-failure')
      },
      'test:async-ordered',
    )
    await expect(Promise.resolve(failingAsyncEffect)).rejects.toThrow('async-ordered-failure')
    await asyncCleanupDone.promise
    expect(asyncRollbackOrder).toEqual(['B', 'A'])

    const gateB = createDeferred<void>()
    const pluginWithOrderedEffects = definePlugin({
      name: 'ordered-serial-teardown',
      apply(ctx) {
        orderedEffect(
          ctx,
          function* () {
            yield () => {
              serialDisposeOrder.push('A-start')
              serialDisposeOrder.push('A-end')
            }
            yield async () => {
              serialDisposeOrder.push('B-start')
              await gateB.promise
              serialDisposeOrder.push('B-end')
            }
          },
          'ordered-serial-teardown:lifo',
        )
      },
    })

    const fiber = kernel.root.plugin(pluginWithOrderedEffects)
    await fiber
    const disposePromise = fiber.dispose()
    gateB.resolve()
    await disposePromise

    // B must finish completely before A begins when folded into a single orderedEffect.
    expect(serialDisposeOrder).toEqual(['B-start', 'B-end', 'A-start', 'A-end'])
    expect(fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
  })

  it('V6-2b & V6-2c: drains mid-setup synchronous and in-flight async disposals without leaks', async () => {
    const kernel = createSilentKernel()
    const syncReentrantEvents: string[] = []

    const activePlugin = definePlugin({ name: 'reentrant-sync-plugin', apply() {} })
    const syncFiber = kernel.root.plugin(activePlugin)
    await syncFiber

    let disposeTask!: Promise<void>
    syncFiber.ctx.effect(() => {
      disposeTask = syncFiber.dispose()
      return () => {
        syncReentrantEvents.push('cleaned')
      }
    })
    await disposeTask
    expect(syncReentrantEvents).toEqual(['cleaned'])
    expect(syncFiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)

    const enteredAsync = createDeferred<void>()
    const resumeGate = createDeferred<void>()
    const asyncOrder: string[] = []
    let hasRunPastCancel = false

    const asyncPlugin = definePlugin({
      name: 'mid-flight-async-plugin',
      apply(ctx) {
        orderedEffect(ctx, async function* () {
          yield () => {
            asyncOrder.push('A')
          }
          yield () => {
            asyncOrder.push('B')
          }
          enteredAsync.resolve()
          await resumeGate.promise
          yield () => {
            asyncOrder.push('C')
          }
          hasRunPastCancel = true
        })
      },
    })

    const asyncFiber = kernel.root.plugin(asyncPlugin)
    await asyncFiber
    await enteredAsync.promise

    const asyncDispose = asyncFiber.dispose()
    resumeGate.resolve()
    await asyncDispose

    expect(asyncOrder).toEqual(['C', 'B', 'A'])
    expect(hasRunPastCancel).toBe(false)
    expect(asyncFiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
  })

  it('V6-3: binds dispose before internal/plugin, prevents orphans on throw, and isolates teardown observers', async () => {
    const kernel = createSilentKernel()
    let hasVetoedApplyRun = false
    let isPendingEffectCleaned = false

    const vetoedPlugin = definePlugin({
      name: 'vetoed-child',
      apply() {
        hasVetoedApplyRun = true
      },
    })
    let vetoDisposeTask: Promise<void> | undefined
    kernel.root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name !== 'vetoed-child' || fiber.uid === null) return
      fiber.ctx.effect(() => () => {
        isPendingEffectCleaned = true
      })
      vetoDisposeTask = fiber.dispose()
    })

    const vetoedFiber = kernel.root.plugin(vetoedPlugin)
    expect(vetoDisposeTask).toBeDefined()
    await vetoDisposeTask
    expect(vetoedFiber.uid).toBeNull()
    expect(toFiberStatus(vetoedFiber.state)).toBe(FiberStatus.DISPOSED)
    expect(hasVetoedApplyRun).toBe(false)
    expect(isPendingEffectCleaned).toBe(true)
    expect(kernel.root.registry.has(vetoedPlugin)).toBe(false)

    const throwingCreationPlugin = definePlugin({ name: 'creation-throw-target', apply() {} })
    kernel.root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'creation-throw-target' && fiber.uid !== null) {
        throw new Error('creation-observer-failed')
      }
    })
    expect(() => kernel.root.plugin(throwingCreationPlugin)).toThrow('creation-observer-failed')
    expect(kernel.root.registry.has(throwingCreationPlugin)).toBe(false)

    const siblingNotifications: string[] = []
    const teardownTargetPlugin = definePlugin({ name: 'teardown-isolation-target', apply() {} })
    kernel.root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'teardown-isolation-target' && fiber.uid === null) {
        throw new Error('teardown-observer-failed')
      }
    })
    kernel.root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'teardown-isolation-target' && fiber.uid === null) {
        siblingNotifications.push('notified')
      }
    })

    const teardownFiber = kernel.root.plugin(teardownTargetPlugin)
    await teardownFiber
    await teardownFiber.dispose()
    expect(siblingNotifications).toEqual(['notified'])
  })

  it('converges 5 rapid fiber.update() calls to the latest config and enforces FAILED one-way valve', async () => {
    const kernel = createSilentKernel()
    const appliedVersions: number[] = []
    let activeVersion = 0

    const VersionedConfig = z.object({ version: z.number().int().positive() })
    const versionedPlugin = definePlugin({
      name: 'rapid-update-plugin',
      Config: VersionedConfig,
      async apply(_ctx, config) {
        await Promise.resolve()
        appliedVersions.push(config.version)
        activeVersion = config.version
      },
    })

    const versionedFiber = kernel.root.plugin(versionedPlugin, { version: 1 })
    await versionedFiber

    for (let nextVersion = 2; nextVersion <= RAPID_UPDATE_COUNT; nextVersion += 1) {
      void versionedFiber.update({ version: nextVersion })
    }
    await versionedFiber.await()

    expect(activeVersion).toBe(FINAL_CONVERGED_VERSION)
    expect(appliedVersions[appliedVersions.length - 1]).toBe(FINAL_CONVERGED_VERSION)
    expect(toFiberStatus(versionedFiber.state)).toBe(FiberStatus.ACTIVE)

    const upstreamFiber = kernel.root.plugin(UpstreamService)
    await upstreamFiber

    let consumerRuns = 0
    const PortConfig = z.object({ port: z.number().int().positive() })
    const flakyConsumer = definePlugin({
      name: 'failed-valve-consumer',
      inject: [UpstreamService.provide] as const,
      Config: PortConfig,
      apply(_ctx, config) {
        consumerRuns += 1
        expect(config.port).toBe(VALID_CONFIG_PORT)
      },
    })

    const consumerFiber = kernel.root.registry.plugin(flakyConsumer, { port: BAD_CONFIG_PORT })
    await expect(consumerFiber).rejects.toThrow(/invalid config/)

    const failedSnapshot = createFiberSnapshot(consumerFiber)
    expect(failedSnapshot.status).toBe(FiberStatus.FAILED)
    expect(failedSnapshot.errorMessage).toContain('invalid config')
    expect(consumerRuns).toBe(0)

    // Restarting upstream must NOT auto-revive a FAILED fiber (one-way valve).
    await upstreamFiber.restart()
    expect(toFiberStatus(consumerFiber.state)).toBe(FiberStatus.FAILED)
    expect(consumerRuns).toBe(0)

    // Only explicit fiber.update() clears _error and reactivates the fiber.
    await consumerFiber.update({ port: VALID_CONFIG_PORT })
    await consumerFiber.await()
    expect(toFiberStatus(consumerFiber.state)).toBe(FiberStatus.ACTIVE)
    expect(consumerRuns).toBe(1)

    await consumerFiber.dispose()
    await upstreamFiber.dispose()
    await versionedFiber.dispose()
  })
})
