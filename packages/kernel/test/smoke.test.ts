import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  type Context,
  CordisError,
  createRootContext,
  definePlugin,
  FiberStatus,
  Service,
  toFiberStatus,
} from '../src/index.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '../../..')
const KERNEL_ENTRY_URL = pathToFileURL(path.resolve(TEST_DIR, '../src/index.ts')).href
const CHECK_DEPS_SCRIPT = path.resolve(REPO_ROOT, 'scripts/check-deps.mjs')
const CHECK_ARCH_SCRIPT = path.resolve(REPO_ROOT, 'scripts/check-arch.mjs')

const TEMP_DIR_PREFIX = 'elysia-check-deps-'
const INVALID_FIBER_STATE_ORDINAL = 99
const DEPS_CLI_TIMEOUT_MS = 10_000
const MULTI_CLI_TEST_TIMEOUT_MS = 15_000
const CAPABILITY_CLI_SUITE_TIMEOUT_MS = 30_000
const JSON_INDENT_SPACES = 2
const EXIT_OK = 0
const EXIT_FAIL = 1
const VALID_RETRIES = 3
const DEFAULT_TEST_RETRIES = 2
const INVALID_RETRIES = -1
const DISPOSABLE_COUNT_ZERO = 0
const FIRST_UNLOAD_PASS = 1

const RULE_CODES = {
  CORDIS_ISOLATION: 'REDLINE-1/cordis-isolation',
  LAYER_CYCLE: 'REDLINE-2/layer-or-cycle',
  WEBUI_NO_DB: 'REDLINE-3/webui-no-hard-db',
  AGENT_NO_PLATFORM: 'REDLINE-4/agent-no-platform',
  PRIVATE_PATH_EXPORTS: 'REDLINE-5/exports-and-private-path',
  TABLE_SINGLE_WRITER: 'REDLINE-6/table-single-writer',
  FORBIDDEN_SYNTAX: 'SYNTAX/erasable-esm',
} as const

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

const createdTempDirs: string[] = []

afterEach(() => {
  for (const dirPath of createdTempDirs.splice(0)) {
    fs.rmSync(dirPath, { recursive: true, force: true })
  }
})

function createTempWorkspace(files: Readonly<Record<string, string>>): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(workspaceDir)
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(workspaceDir, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, 'utf8')
  }
  return workspaceDir
}

function createValidPackageManifest(
  name: string,
  extra: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify(
    {
      name,
      version: '0.1.0',
      type: 'module',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          default: './dist/index.js',
        },
      },
      ...extra,
    },
    null,
    JSON_INDENT_SPACES,
  )
}

function runCheckDepsCli(
  workspaceDir: string,
  scriptPath: string = CHECK_DEPS_SCRIPT,
): {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
} {
  const result = spawnSync(process.execPath, [scriptPath, '--root', workspaceDir], {
    encoding: 'utf8',
    timeout: DEPS_CLI_TIMEOUT_MS,
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

class GreetingService extends Service {
  static readonly provide = 'greeting' as const

  constructor(ctx: Context) {
    super(ctx, GreetingService.provide)
  }

  formatGreeting(target: string): string {
    return `hello ${target}`
  }
}

describe('Step 0 Kernel Facade, Zod v4 & Node 24 Type-Stripping', () => {
  it('validates Zod v4 plugin config via Cordis Standard Schema and maps FiberStatus', async () => {
    const root = createRootContext()
    const seenConfigs: Array<{ readonly prefix: string; readonly retries: number }> = []

    const ConfigSchema = z.object({
      prefix: z.string().default('elysia'),
      retries: z.number().int().positive(),
    })

    const samplePlugin = definePlugin({
      name: 'smoke-plugin',
      Config: ConfigSchema,
      apply(_ctx, config) {
        seenConfigs.push(config)
      },
    })

    const activeFiber = root.plugin(samplePlugin, {
      prefix: 'custom',
      retries: VALID_RETRIES,
    })
    await activeFiber

    expect(toFiberStatus(activeFiber.state)).toBe(FiberStatus.ACTIVE)
    expect(seenConfigs).toEqual([{ prefix: 'custom', retries: VALID_RETRIES }])

    await activeFiber.dispose()
    expect(toFiberStatus(activeFiber.state)).toBe(FiberStatus.DISPOSED)

    const defaultConfigFiber = root.registry.plugin(samplePlugin, {
      retries: DEFAULT_TEST_RETRIES,
    })
    await defaultConfigFiber
    expect(seenConfigs[1]).toEqual({ prefix: 'elysia', retries: DEFAULT_TEST_RETRIES })
    await defaultConfigFiber.dispose()

    const invalidFiber = root.registry.plugin(samplePlugin, { retries: INVALID_RETRIES })
    await expect(invalidFiber).rejects.toThrow(/invalid config/)
    expect(toFiberStatus(invalidFiber.state)).toBe(FiberStatus.FAILED)
    await invalidFiber.dispose()
  })

  it('provides and injects an erasable Service subclass without decorators', async () => {
    const root = createRootContext()
    const greetings: string[] = []

    const consumerPlugin = definePlugin({
      name: 'greeting-consumer',
      inject: [GreetingService.provide] as const,
      apply(ctx) {
        const service = ctx.get(GreetingService.provide, true)
        expect(service).toBeInstanceOf(GreetingService)
        greetings.push((service as GreetingService).formatGreeting('elysia'))
      },
    })

    const consumerFiber = root.plugin(consumerPlugin)
    expect(toFiberStatus(consumerFiber.state)).toBe(FiberStatus.PENDING)

    const providerFiber = root.plugin(GreetingService)
    await providerFiber
    await consumerFiber

    expect(greetings).toEqual(['hello elysia'])
    await consumerFiber.dispose()
    await providerFiber.dispose()
  })

  it('throws RangeError when translating an unknown Cordis state ordinal', () => {
    expect(() => toFiberStatus(INVALID_FIBER_STATE_ORDINAL)).toThrow(RangeError)
  })

  it('executes packages/kernel/src/index.ts directly under Node 24 native type-stripping', () => {
    const inlineScript = `
      import { createRootContext, FiberStatus, toFiberStatus } from ${JSON.stringify(KERNEL_ENTRY_URL)};
      const root = createRootContext();
      console.log(JSON.stringify({
        status: toFiberStatus(root.fiber.state),
        isExpectedActive: toFiberStatus(root.fiber.state) === FiberStatus.ACTIVE,
      }));
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', inlineScript], {
      encoding: 'utf8',
      timeout: DEPS_CLI_TIMEOUT_MS,
    })

    expect(result.status).toBe(EXIT_OK)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout.trim())).toEqual({
      status: FiberStatus.ACTIVE,
      isExpectedActive: true,
    })
  })
})

describe('Cordis@4.0.0-rc.12 V6 Fiber Concurrency Hardening Patches', () => {
  it('V6-1: rejects effect(), on(), and plugin() during restart UNLOADING while uid is still active', async () => {
    const root = createRootContext()
    const caughtCodes: string[] = []
    let unloadCount = 0
    const leakPlugin = definePlugin({
      name: 'never-mounted',
      apply() {},
    })

    const targetPlugin = definePlugin({
      name: 'unloading-guard-target',
      apply(ctx) {
        ctx.effect(() => () => {
          unloadCount += 1
          if (unloadCount !== FIRST_UNLOAD_PASS) return
          // Restart keeps uid non-null so assertActive() passes and V6-1 UNLOADING guard fires.
          expect(ctx.fiber.uid).not.toBeNull()
          expect(toFiberStatus(ctx.fiber.state)).toBe(FiberStatus.UNLOADING)

          const attempts: ReadonlyArray<() => unknown> = [
            () => ctx.effect(() => () => {}),
            () => ctx.on('internal/status', () => {}),
            () => ctx.plugin(leakPlugin),
          ]
          for (const attempt of attempts) {
            try {
              attempt()
            } catch (error) {
              expect(error).toBeInstanceOf(CordisError)
              caughtCodes.push((error as CordisError).code)
            }
          }
        })
      },
    })

    const fiber = root.plugin(targetPlugin)
    await fiber
    await fiber.restart()

    expect(caughtCodes).toEqual(['INACTIVE_EFFECT', 'INACTIVE_EFFECT', 'INACTIVE_EFFECT'])
    expect(root.registry.has(leakPlugin)).toBe(false)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.ACTIVE)

    await fiber.dispose()
    expect(fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.DISPOSED)
  })

  it('V6-2a: rolls back sync and async generator cleanups in strict LIFO order when setup throws', async () => {
    const root = createRootContext()
    const syncOrder: string[] = []
    const asyncOrder: string[] = []

    expect(() => {
      root.effect(function* () {
        yield () => {
          syncOrder.push('A')
        }
        yield () => {
          syncOrder.push('B')
        }
        throw new Error('sync-setup-failure')
      })
    }).toThrow('sync-setup-failure')

    expect(syncOrder).toEqual(['B', 'A'])
    expect(root.fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)

    const asyncCleanupDone = createDeferred<void>()
    const asyncEffect = root.effect(async function* () {
      yield () => {
        asyncOrder.push('A')
        asyncCleanupDone.resolve()
      }
      await Promise.resolve()
      yield () => {
        asyncOrder.push('B')
      }
      throw new Error('async-setup-failure')
    })

    // Assimilate the callable thenable into a real Promise before passing to expect().rejects.
    await expect(Promise.resolve(asyncEffect)).rejects.toThrow('async-setup-failure')
    await asyncCleanupDone.promise

    expect(asyncOrder).toEqual(['B', 'A'])
    expect(root.fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
  })

  it('V6-2b: drains wrapper pushed before setup when ACTIVE fiber unloads synchronously mid-execute', async () => {
    const root = createRootContext()
    const reentrantEvents: string[] = []

    const activePlugin = definePlugin({
      name: 'sync-reentrant-plugin',
      apply() {},
    })

    const syncFiber = root.plugin(activePlugin)
    await syncFiber
    expect(syncFiber.inertia).toBeUndefined()

    let disposeTask!: Promise<void>
    let isUnloadingDuringSetup = false

    syncFiber.ctx.effect(() => {
      // With inertia === undefined, dispose() invokes _unload() and _disposables.clear() immediately.
      disposeTask = syncFiber.dispose()
      isUnloadingDuringSetup = toFiberStatus(syncFiber.state) === FiberStatus.UNLOADING
      return () => {
        reentrantEvents.push('sync-reentrant-cleaned')
      }
    })

    await disposeTask

    expect(isUnloadingDuringSetup).toBe(true)
    expect(reentrantEvents).toEqual(['sync-reentrant-cleaned'])
    expect(syncFiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
  })

  it('V6-2c: drains in-flight async generator cleanups in LIFO order and stops after cancellation', async () => {
    const root = createRootContext()
    const gate = createDeferred<void>()
    const asyncEntered = createDeferred<void>()
    const asyncOrder: string[] = []
    let hasStepAfterCancelRun = false

    const asyncPlugin = definePlugin({
      name: 'async-mid-dispose-plugin',
      apply(ctx) {
        ctx.effect(async function* () {
          yield () => {
            asyncOrder.push('A')
          }
          yield () => {
            asyncOrder.push('B')
          }
          asyncEntered.resolve()
          await gate.promise
          yield () => {
            asyncOrder.push('C')
          }
          hasStepAfterCancelRun = true
          yield () => {
            asyncOrder.push('D')
          }
        })
      },
    })

    const asyncFiber = root.plugin(asyncPlugin)
    await asyncFiber
    await asyncEntered.promise

    const disposePromise = asyncFiber.dispose()
    gate.resolve()
    await disposePromise

    // The already-in-flight yield ('C') is collected and rolled back in LIFO order,
    // while steps past the cancellation point ('D') never execute.
    expect(asyncOrder).toEqual(['C', 'B', 'A'])
    expect(hasStepAfterCancelRun).toBe(false)
    expect(asyncFiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
  })

  it('V6-3a: binds this.dispose before internal/plugin and drains pre-activation PENDING effects', async () => {
    const root = createRootContext()
    let hasApplyExecuted = false
    let isPendingEffectCleaned = false

    const vetoedPlugin = definePlugin({
      name: 'vetoed-plugin',
      apply() {
        hasApplyExecuted = true
      },
    })

    let observerDisposeTask: Promise<void> | undefined

    root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name !== 'vetoed-plugin' || fiber.uid === null) return
      fiber.ctx.effect(() => () => {
        isPendingEffectCleaned = true
      })
      observerDisposeTask = fiber.dispose()
    })

    const fiber = root.plugin(vetoedPlugin)
    expect(observerDisposeTask).toBeDefined()
    await observerDisposeTask

    expect(hasApplyExecuted).toBe(false)
    expect(isPendingEffectCleaned).toBe(true)
    expect(fiber.uid).toBeNull()
    expect(fiber._disposables.length).toBe(DISPOSABLE_COUNT_ZERO)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.DISPOSED)
    expect(root.registry.has(vetoedPlugin)).toBe(false)
  })

  it('V6-3b: cleans up child fiber with zero orphans when a creation internal/plugin observer throws', () => {
    const root = createRootContext()
    const failingCreationPlugin = definePlugin({
      name: 'failing-creation-plugin',
      apply() {},
    })

    root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'failing-creation-plugin' && fiber.uid !== null) {
        throw new Error('creation-observer-boom')
      }
    })

    expect(() => root.plugin(failingCreationPlugin)).toThrow('creation-observer-boom')
    expect(root.registry.has(failingCreationPlugin)).toBe(false)
  })

  it('V6-3c: isolates throwing teardown observers so sibling observers and cleanup still complete', async () => {
    const root = createRootContext()
    const siblingNotifications: string[] = []
    let isEffectCleaned = false

    const teardownPlugin = definePlugin({
      name: 'teardown-isolation-plugin',
      apply(ctx) {
        ctx.effect(() => () => {
          isEffectCleaned = true
        })
      },
    })

    root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'teardown-isolation-plugin' && fiber.uid === null) {
        throw new Error('teardown-observer-boom')
      }
    })
    root.on('internal/plugin', (fiber) => {
      if (fiber.runtime?.name === 'teardown-isolation-plugin' && fiber.uid === null) {
        siblingNotifications.push('sibling-notified')
      }
    })

    const fiber = root.plugin(teardownPlugin)
    await fiber
    await fiber.dispose()

    expect(siblingNotifications).toEqual(['sibling-notified'])
    expect(isEffectCleaned).toBe(true)
    expect(root.registry.has(teardownPlugin)).toBe(false)
    expect(toFiberStatus(fiber.state)).toBe(FiberStatus.DISPOSED)
  })

  it('V6-4: does not pre-occupy ctx.runtime as an accessor so Service("runtime") can be provided and injected', async () => {
    const root = createRootContext()
    const observedTags: string[] = []

    class CustomRuntimeService extends Service {
      static readonly provide = 'runtime' as const
      readonly tag = 'elysia-runtime-ok'

      constructor(ctx: Context) {
        super(ctx, CustomRuntimeService.provide)
      }
    }

    const consumer = definePlugin({
      name: 'runtime-consumer',
      inject: [CustomRuntimeService.provide] as const,
      apply(ctx) {
        const svc = ctx.get('runtime', true) as CustomRuntimeService | undefined
        expect(svc).toBeInstanceOf(CustomRuntimeService)
        observedTags.push(svc?.tag ?? 'missing')
      },
    })

    const consumerFiber = root.plugin(consumer)
    const providerFiber = root.plugin(CustomRuntimeService)
    await providerFiber
    await consumerFiber

    expect(observedTags).toEqual(['elysia-runtime-ok'])
    await consumerFiber.dispose()
    await providerFiber.dispose()
  })
})

describe('scripts/check-deps.mjs Dependency & Syntax Gate Verification', () => {
  it('passes on a clean multi-layer workspace including valid constructor types and member require()', () => {
    const workspaceDir = createTempWorkspace({
      'packages/kernel/package.json': createValidPackageManifest('@elysia-ai/kernel', {
        devDependencies: { cordis: '4.0.0-rc.12' },
      }),
      'packages/kernel/src/index.ts': [
        `import { Context } from 'cordis'`,
        `export class SafeConfig { constructor(options: { name: string; readonly timeoutMs: number }) { void options } }`,
        `export const probe = (obj: { require: (k: string) => string }) => obj.require('ok')`,
        `export { Context }`,
      ].join('\n'),
      'packages/database/package.json': createValidPackageManifest('@elysia-ai/database', {
        dependencies: { '@elysia-ai/kernel': 'workspace:*' },
      }),
      'packages/database/src/index.ts': `import type { Context } from '@elysia-ai/kernel'\nexport type DbCtx = Context\n`,
      'packages/agent/package.json': createValidPackageManifest('@elysia-ai/agent', {
        dependencies: {
          '@elysia-ai/kernel': 'workspace:*',
          '@elysia-ai/database': 'workspace:*',
        },
      }),
      'packages/agent/src/index.ts': `import type { DbCtx } from '@elysia-ai/database'\nexport const writeSession = (db: { insertInto: (t: string) => void }, _c: DbCtx) => db.insertInto('agent_sessions')\n`,
      'packages/webui/package.json': createValidPackageManifest('@elysia-ai/webui', {
        exports: {
          '.': { types: './dist/index.d.ts', default: './dist/index.js' },
          './contracts': { types: './dist/contracts.d.ts', default: './dist/contracts.js' },
        },
        dependencies: { '@elysia-ai/kernel': 'workspace:*' },
      }),
      'packages/webui/src/index.ts': `export const inject = ['config'] as const\n`,
      'packages/webui-client/package.json': createValidPackageManifest('@elysia-ai/webui-client', {
        devDependencies: { '@elysia-ai/webui': 'workspace:*' },
      }),
      'packages/webui-client/src/index.ts': `import type { StatusDto } from '@elysia-ai/webui/contracts'\nexport type ClientStatus = StatusDto\n`,
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_OK)
    expect(output.stdout).toContain('PASS: 0 dependency or syntax violations')
  })

  it('blocks Red Line 1 (direct & compact cordis imports) and Red Line 2 (upward dep & import type cycle)', () => {
    const workspaceDir = createTempWorkspace({
      'packages/kernel/package.json': createValidPackageManifest('@elysia-ai/kernel', {
        dependencies: { cordis: '^4.0.0-rc.12' },
      }),
      'packages/kernel/src/index.ts': `export const version = 1\n`,
      'packages/protocol/package.json': createValidPackageManifest('@elysia-ai/protocol', {
        dependencies: { cordis: '4.0.0-rc.12' },
      }),
      'packages/protocol/src/index.ts': [
        `import{Context}from'cordis'`,
        `import { Fiber }from 'cordis'`,
        `import type { RuntimeState } from '@elysia-ai/runtime'`,
        `export type ProtoRef = Context & Fiber & RuntimeState`,
      ].join('\n'),
      'packages/runtime/package.json': createValidPackageManifest('@elysia-ai/runtime'),
      'packages/runtime/src/index.ts': `import type { ProtoRef } from '@elysia-ai/protocol'\nexport type RuntimeState = { readonly ref?: ProtoRef }\n`,
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(RULE_CODES.CORDIS_ISOLATION)
    expect(output.stderr).toContain(RULE_CODES.LAYER_CYCLE)
    expect(output.stderr).toContain('Circular package dependency detected')
  })

  it('blocks Red Line 3 (webui db dep, typed inject array, object inject call) and Red Line 4 (agent platform import)', () => {
    const workspaceDir = createTempWorkspace({
      'packages/webui/package.json': createValidPackageManifest('@elysia-ai/webui', {
        dependencies: { '@elysia-ai/database': 'workspace:*' },
      }),
      'packages/webui/src/index.ts': [
        `import { db } from '@elysia-ai/database'`,
        `export class WebuiPanel { static readonly inject: readonly string[] = ['config', 'db'] }`,
        `export const register = (ctx: { inject: (deps: Record<string, boolean>, fn: () => void) => void }) => ctx.inject({ db: true }, () => {})`,
        `export const ref = db`,
      ].join('\n'),
      'packages/agent/package.json': createValidPackageManifest('@elysia-ai/agent', {
        dependencies: { '@elysia-ai/protocol': 'workspace:*' },
      }),
      'packages/agent/src/index.ts': `import type { Runtime } from '@elysia-ai/runtime'\nexport type BadRef = Runtime\n`,
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(RULE_CODES.WEBUI_NO_DB)
    expect(output.stderr).toContain('Cordis inject list')
    expect(output.stderr).toContain('Cordis inject map')
    expect(output.stderr).toContain(RULE_CODES.AGENT_NO_PLATFORM)
  })

  it('blocks webui-client from importing server packages or value-importing webui', () => {
    const workspaceDir = createTempWorkspace({
      'packages/webui-client/package.json': createValidPackageManifest('@elysia-ai/webui-client', {
        dependencies: { '@elysia-ai/kernel': 'workspace:*' },
      }),
      'packages/webui-client/src/index.ts': [
        `import { Context } from '@elysia-ai/kernel'`,
        `import type { Db } from '@elysia-ai/database'`,
        `import { server } from '@elysia-ai/webui'`,
        `export type Bad = Context & Db & typeof server`,
      ].join('\n'),
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(RULE_CODES.LAYER_CYCLE)
    expect(output.stderr).toContain('@elysia-ai/kernel')
    expect(output.stderr).toContain('@elysia-ai/database')
    expect(output.stderr).toContain('@elysia-ai/webui')
  })

  it('blocks Red Line 5, Red Line 6, template interpolation bypasses, complex constructor param props, and .mjs CJS/wildcards', () => {
    const workspaceDir = createTempWorkspace({
      'packages/kernel/package.json': JSON.stringify({
        name: '@elysia-ai/kernel',
        version: '0.1.0',
        type: 'module',
        exports: { './*': './src/*' },
        devDependencies: { cordis: '4.0.0-rc.12' },
      }),
      'packages/kernel/src/index.ts': `export const ok = true\n`,
      'packages/bot-agent/package.json': createValidPackageManifest('@elysia-ai/bot-agent'),
      'packages/bot-agent/src/index.ts': [
        `const text = \`prefix \${'a'.replace('\`', '')} suffix\``,
        `import { Context } from 'cordis'`,
        `import { ok } from '@elysia-ai/kernel/src/index.ts'`,
        `import { ok as leaked } from '../../kernel/src/index.ts'`,
        `export enum BadEnum { A = 1 }`,
        `@Inject('db')`,
        `export class BadService { constructor(onDone: () => void, private readonly id: string) { void text; void Context; void ok; void leaked; void onDone; void this.id } }`,
        `export const badWrite = (db: { insertInto: (t: string) => void }) => db.insertInto('users')`,
      ].join('\n'),
      'packages/bot-agent/src/legacy.mjs': [
        `const fs = require('node:fs')`,
        `export const attach = (bus) => bus.once('session.*', () => fs)`,
      ].join('\n'),
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(RULE_CODES.CORDIS_ISOLATION)
    expect(output.stderr).toContain(RULE_CODES.PRIVATE_PATH_EXPORTS)
    expect(output.stderr).toContain(RULE_CODES.TABLE_SINGLE_WRITER)
    expect(output.stderr).toContain(RULE_CODES.FORBIDDEN_SYNTAX)
    expect(output.stderr).toContain('Forbidden constructor parameter property')
    expect(output.stderr).toContain('legacy.mjs:1')
    expect(output.stderr).toContain('legacy.mjs:2')
  })

  it('bypass vector 1: blocks template/concat/const-folded dynamic cordis imports and fail-closes unanalyzable import()', () => {
    const blockedWorkspace = createTempWorkspace({
      'packages/protocol/package.json': createValidPackageManifest('@elysia-ai/protocol'),
      'packages/protocol/src/bypass.ts': [
        `const prefix = 'cor'`,
        `const foldedTarget = prefix + 'dis'`,
        `export const loadTemplate = () => import(\`cordis\`)`,
        `export const loadConcat = () => import('cor' + 'dis')`,
        `export const loadConst = () => import(foldedTarget)`,
        `export type TypeLeak = import('cordis').Context`,
        `export const loadDynamic = (specifier: string) => import(specifier)`,
      ].join('\n'),
    })

    const blockedOutput = runCheckDepsCli(blockedWorkspace)
    expect(blockedOutput.status).toBe(EXIT_FAIL)
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.CORDIS_ISOLATION}] packages/protocol/src/bypass.ts:3`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.CORDIS_ISOLATION}] packages/protocol/src/bypass.ts:4`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.CORDIS_ISOLATION}] packages/protocol/src/bypass.ts:5`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.CORDIS_ISOLATION}] packages/protocol/src/bypass.ts:6`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.PRIVATE_PATH_EXPORTS}] packages/protocol/src/bypass.ts:7`,
    )
    expect(blockedOutput.stderr).toContain('Unanalyzable dynamic import()')

    const whitelistedWorkspace = createTempWorkspace({
      'packages/kernel/package.json': createValidPackageManifest('@elysia-ai/kernel', {
        devDependencies: { cordis: '4.0.0-rc.12' },
      }),
      'packages/kernel/src/loader/module-resolver.ts': `export const load = (moduleSpecifier: string) => import(moduleSpecifier)\n`,
    })

    const allowedOutput = runCheckDepsCli(whitelistedWorkspace)
    expect(allowedOutput.status).toBe(EXIT_OK)
  })

  it('bypass vector 2: blocks webui static get inject(), folded constants, and object property bindings containing db', () => {
    const workspaceDir = createTempWorkspace({
      'packages/webui/package.json': createValidPackageManifest('@elysia-ai/webui'),
      'packages/webui/src/bypass.ts': [
        `const DB_KEY = 'd' + 'b'`,
        `const SHARED_DEPS = ['config', DB_KEY] as const`,
        `export class GetterBypass { static get inject() { return ['db'] } }`,
        `export class ConstGetterBypass { static get inject() { return SHARED_DEPS } }`,
        `export const pluginSpec = { inject: SHARED_DEPS, apply() {} }`,
        `export const callBypass = (ctx: { inject: (m: Record<string, boolean>, fn: () => void) => void }) => ctx.inject({ [DB_KEY]: true }, () => {})`,
      ].join('\n'),
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(`${RULE_CODES.WEBUI_NO_DB}] packages/webui/src/bypass.ts:3`)
    expect(output.stderr).toContain(`${RULE_CODES.WEBUI_NO_DB}] packages/webui/src/bypass.ts:4`)
    expect(output.stderr).toContain(`${RULE_CODES.WEBUI_NO_DB}] packages/webui/src/bypass.ts:5`)
    expect(output.stderr).toContain(`${RULE_CODES.WEBUI_NO_DB}] packages/webui/src/bypass.ts:6`)
  })

  it('bypass vector 3: blocks webui declaring @elysia-ai/database in devDependencies or optionalDependencies', () => {
    const workspaceDir = createTempWorkspace({
      'packages/database/package.json': createValidPackageManifest('@elysia-ai/database'),
      'packages/database/src/index.ts': `export interface DatabaseService { readonly ok: true }\n`,
      'packages/webui/package.json': createValidPackageManifest('@elysia-ai/webui', {
        devDependencies: { '@elysia-ai/database': 'workspace:*' },
        optionalDependencies: { '@elysia-ai/database': 'workspace:*' },
      }),
      'packages/webui/src/index.ts': `import type { DatabaseService } from '@elysia-ai/database'\nexport type Leak = DatabaseService\n`,
    })

    const output = runCheckDepsCli(workspaceDir)
    expect(output.status).toBe(EXIT_FAIL)
    expect(output.stderr).toContain(RULE_CODES.WEBUI_NO_DB)
    expect(output.stderr).toContain('in devDependencies')
    expect(output.stderr).toContain('in optionalDependencies')
    expect(output.stderr).toContain('packages/webui/src/index.ts:1')
  })

  it('bypass vector 4: blocks constant-folded Kysely writes, raw sql/DDL cross-owner writes, and dynamic table writes outside migrations', () => {
    const blockedWorkspace = createTempWorkspace({
      'packages/bot-agent/package.json': createValidPackageManifest('@elysia-ai/bot-agent'),
      'packages/bot-agent/src/bypass.ts': [
        `declare const sql: ((strings: TemplateStringsArray, ...vals: unknown[]) => unknown) & { raw: (q: string) => unknown }`,
        `export const writeFolded = (db: { insertInto: (t: string) => void }) => db.insertInto('us' + 'ers')`,
        `export const writeDynamic = (db: { updateTable: (t: string) => void }, tbl: string) => db.updateTable(tbl)`,
        `export const writeTaggedSql = (id: string) => sql\`INSERT INTO users (id) VALUES (\${id})\``,
        `export const writePluginTable = () => sql.raw('DELETE FROM jukebox__play_history WHERE id = 1')`,
        `export const alterPluginTable = () => 'ALTER TABLE live_studio__instant_rules ADD COLUMN x TEXT'`,
        `export const dropPluginTable = () => sql\`DROP TABLE IF EXISTS bililive__sessions\``,
      ].join('\n'),
    })

    const blockedOutput = runCheckDepsCli(blockedWorkspace)
    expect(blockedOutput.status).toBe(EXIT_FAIL)
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.TABLE_SINGLE_WRITER}] packages/bot-agent/src/bypass.ts:2`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.TABLE_SINGLE_WRITER}] packages/bot-agent/src/bypass.ts:3`,
    )
    expect(blockedOutput.stderr).toContain(
      `${RULE_CODES.TABLE_SINGLE_WRITER}] packages/bot-agent/src/bypass.ts:4`,
    )
    expect(blockedOutput.stderr).toContain('sole writer: @elysia-ai/plugin-jukebox')
    expect(blockedOutput.stderr).toContain('sole writer: @elysia-ai/plugin-live-studio')
    expect(blockedOutput.stderr).toContain('sole writer: @elysia-ai/plugin-adapter-bililive')

    const validOwnerWorkspace = createTempWorkspace({
      'packages/database/package.json': createValidPackageManifest('@elysia-ai/database'),
      'packages/database/src/migrations/helper.ts': `export const dynamicInit = (db: { insertInto: (t: string) => void }, tbl: string) => db.insertInto(tbl)\n`,
      'plugins/plugin-jukebox/package.json': createValidPackageManifest(
        '@elysia-ai/plugin-jukebox',
      ),
      'plugins/plugin-jukebox/src/store.ts': `export const save = (db: { insertInto: (t: string) => void }) => db.insertInto('jukebox__play_history')\n`,
    })

    const allowedOutput = runCheckDepsCli(validOwnerWorkspace)
    expect(allowedOutput.status).toBe(EXIT_OK)
  })

  it(
    'bypass vector 5: scans root tests/ and scripts/ for /dist/ private imports, cordis, Zod .default({}), and matches check-arch.mjs CLI',
    () => {
      const blockedWorkspace = createTempWorkspace({
        'packages/kernel/package.json': createValidPackageManifest('@elysia-ai/kernel', {
          devDependencies: { cordis: '4.0.0-rc.12' },
        }),
        'packages/kernel/src/index.ts': `export const ok = true\n`,
        'tests/integration/private-leak.test.ts': [
          `import { ok } from '@elysia-ai/kernel/dist/index.js'`,
          `import { ok as relOk } from '../../packages/kernel/dist/index.js'`,
          `import { z } from 'zod'`,
          `export const BadSchema = z.object({ retries: z.number().default(1) }).default({})`,
          `export const refs = [ok, relOk]`,
        ].join('\n'),
        'scripts/bad-helper.mjs': `import { Context } from 'cordis'\nexport { Context }\n`,
      })

      const depsOutput = runCheckDepsCli(blockedWorkspace, CHECK_DEPS_SCRIPT)
      const archOutput = runCheckDepsCli(blockedWorkspace, CHECK_ARCH_SCRIPT)
      for (const output of [depsOutput, archOutput]) {
        expect(output.status).toBe(EXIT_FAIL)
        expect(output.stderr).toContain(
          `${RULE_CODES.PRIVATE_PATH_EXPORTS}] tests/integration/private-leak.test.ts:1`,
        )
        expect(output.stderr).toContain(
          `${RULE_CODES.PRIVATE_PATH_EXPORTS}] tests/integration/private-leak.test.ts:2`,
        )
        expect(output.stderr).toContain(
          `${RULE_CODES.FORBIDDEN_SYNTAX}] tests/integration/private-leak.test.ts:4`,
        )
        expect(output.stderr).toContain('prefault({})')
        expect(output.stderr).toContain(`${RULE_CODES.CORDIS_ISOLATION}] scripts/bad-helper.mjs:1`)
      }

      const cleanWorkspace = createTempWorkspace({
        'packages/kernel/package.json': createValidPackageManifest('@elysia-ai/kernel', {
          devDependencies: { cordis: '4.0.0-rc.12' },
        }),
        'packages/kernel/src/index.ts': `export const ok = true\n`,
        'tests/integration/clean.test.ts': [
          `import { ok } from '@elysia-ai/kernel'`,
          `import { z } from 'zod'`,
          `export const MapSchema = z.record(z.string(), z.string()).default({})`,
          `export const ObjSchema = z.object({ retries: z.number().default(1) }).prefault({})`,
          `export const val = ok`,
        ].join('\n'),
      })

      expect(runCheckDepsCli(cleanWorkspace, CHECK_ARCH_SCRIPT).status).toBe(EXIT_OK)
    },
    MULTI_CLI_TEST_TIMEOUT_MS,
  )

  it('bypass vector 6: blocks createRequire, destructured/bound Kysely writes, import=require, defineProperty inject, no-space SQL writes, and ignores diagnostic log strings', () => {
    const blockedWorkspace = createTempWorkspace({
      'packages/webui/package.json': createValidPackageManifest('@elysia-ai/webui'),
      'packages/webui/src/bypass.ts': [
        `import { createRequire } from 'node:module'`,
        `import legacy = require('node:fs')`,
        `const req = createRequire(import.meta.url)`,
        `export const cjsLoad = () => req('cordis')`,
        `export class SneakyWebui {}`,
        `Object.defineProperty(SneakyWebui, 'inject', { value: ['db'] })`,
        `export const boundWrite = (db: { insertInto: (t: string) => void }) => {`,
        `  const { insertInto: ins } = db`,
        `  ins('users')`,
        `  const bound = db.insertInto.bind(db)`,
        `  bound('users')`,
        `}`,
        `export const compactSql = () => 'DELETE FROM"users" WHERE id=1'`,
        `export const keepLegacy = legacy`,
      ].join('\n'),
    })

    const blockedOutput = runCheckDepsCli(blockedWorkspace)
    expect(blockedOutput.status).toBe(EXIT_FAIL)
    expect(blockedOutput.stderr).toContain('Forbidden CommonJS syntax "require("')
    expect(blockedOutput.stderr).toContain('Forbidden TypeScript import = require(...)')
    expect(blockedOutput.stderr).toContain(RULE_CODES.WEBUI_NO_DB)
    expect(blockedOutput.stderr).toContain('packages/webui/src/bypass.ts:9')
    expect(blockedOutput.stderr).toContain('packages/webui/src/bypass.ts:11')
    expect(blockedOutput.stderr).toContain('packages/webui/src/bypass.ts:13')

    const benignLogWorkspace = createTempWorkspace({
      'packages/bot-agent/package.json': createValidPackageManifest('@elysia-ai/bot-agent'),
      'packages/bot-agent/src/logger-only.ts': [
        `export function logSqlRejection(logger: { warn: (msg: string) => void }) {`,
        `  logger.warn('DROP TABLE users requested by untrusted plugin')`,
        `  console.error('DELETE FROM users failed validation')`,
        `  throw new Error('ALTER TABLE users is forbidden')`,
        `}`,
      ].join('\n'),
    })

    const benignOutput = runCheckDepsCli(benignLogWorkspace)
    expect(benignOutput.status).toBe(EXIT_OK)
  })

  it(
    'check-capabilities.mjs rejects unregistered static requiredCapabilities and passes on live repo',
    () => {
      const CHECK_CAPABILITIES_SCRIPT = path.resolve(REPO_ROOT, 'scripts/check-capabilities.mjs')
      const missingCapWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `const SECRET_CAP = 'demo:unregistered' as const`,
          `export const tool = { name: 'demo.run', requiredCapabilities: [SECRET_CAP] }`,
        ].join('\n'),
      })

      const missingResult = runCheckDepsCli(missingCapWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(missingResult.status).toBe(EXIT_FAIL)
      expect(missingResult.stderr).toContain('CAPABILITY/unregistered')
      expect(missingResult.stderr).toContain('demo:unregistered')

      // R3-N6 Mutation 1: Ternary branch in requiredCapabilities must evaluate BOTH branches.
      const ternaryMissingWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `const CAP_FORK = 'demo:fork' as const`,
          `const CAP_SPAWN = 'demo:spawn' as const`,
          `export function buildTool(isFork: boolean) {`,
          `  return { name: 'demo.run', requiredCapabilities: [isFork ? CAP_FORK : CAP_SPAWN] }`,
          `}`,
          `export function apply(p: { registerCapability: (s: unknown) => void }) {`,
          `  p.registerCapability({ id: CAP_FORK, defaultTier: 'member' })`,
          `}`,
        ].join('\n'),
      })
      const ternaryRes = runCheckDepsCli(ternaryMissingWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(ternaryRes.status).toBe(EXIT_FAIL)
      expect(ternaryRes.stderr).toContain('demo:spawn')

      // R3-N6 Mutation 2: Keeping catalog array while deleting registerCapability() call must FAIL.
      const deletedCallWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `const CAP = 'demo:orphan_catalog' as const`,
          `const CATALOG = [{ id: CAP, defaultTier: 'member' }] as const`,
          `export const tool = { name: 'demo.run', requiredCapabilities: [CAP] }`,
          `export function unusedCatalog() { return CATALOG.length }`,
        ].join('\n'),
      })
      const deletedCallRes = runCheckDepsCli(deletedCallWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(deletedCallRes.status).toBe(EXIT_FAIL)
      expect(deletedCallRes.stderr).toContain('demo:orphan_catalog')

      // R3-N6 Mutation 3: Changing `const` to `let` must still resolve and catch missing caps.
      const letBindingWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `let DYNAMIC_LET_CAP = 'demo:let_cap'`,
          `export const tool = { name: 'demo.run', requiredCapabilities: [DYNAMIC_LET_CAP] }`,
        ].join('\n'),
      })
      const letRes = runCheckDepsCli(letBindingWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(letRes.status).toBe(EXIT_FAIL)
      expect(letRes.stderr).toContain('demo:let_cap')

      // R3-N6 Mutation 4: Registration inside an unreferenced dead helper function must NOT count.
      const deadFnWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `const DEAD_CAP = 'demo:dead_register' as const`,
          `function neverCalledRegister(p: { registerCapability: (s: unknown) => void }) {`,
          `  p.registerCapability({ id: DEAD_CAP, defaultTier: 'member' })`,
          `}`,
          `export const tool = { name: 'demo.run', requiredCapabilities: [DEAD_CAP] }`,
        ].join('\n'),
      })
      const deadFnRes = runCheckDepsCli(deadFnWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(deadFnRes.status).toBe(EXIT_FAIL)
      expect(deadFnRes.stderr).toContain('demo:dead_register')

      // R3-N6 Mutation 5: Unanalyzable expression without explicit dynamic annotation fails closed.
      const unanalyzableWorkspace = createTempWorkspace({
        'plugins/plugin-demo/package.json': createValidPackageManifest('@elysia-ai/plugin-demo'),
        'plugins/plugin-demo/src/tool.ts': [
          `export function makeTool(name: string) {`,
          `  return { name, requiredCapabilities: ['tool:' + name] }`,
          `}`,
        ].join('\n'),
      })
      const unanalyzableRes = runCheckDepsCli(unanalyzableWorkspace, CHECK_CAPABILITIES_SCRIPT)
      expect(unanalyzableRes.status).toBe(EXIT_FAIL)
      expect(unanalyzableRes.stderr).toContain('CAPABILITY/unanalyzable')

      const liveResult = runCheckDepsCli(REPO_ROOT, CHECK_CAPABILITIES_SCRIPT)
      expect(liveResult.status).toBe(EXIT_OK)
    },
    CAPABILITY_CLI_SUITE_TIMEOUT_MS,
  )
})
