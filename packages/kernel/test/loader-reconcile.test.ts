import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  bootstrapKernel,
  type ConfigEntry,
  ConfigErrorCode,
  ConfigServiceImpl,
  type Context,
  createKernel,
  createWhenContext,
  type DynamicModuleImporter,
  definePlugin,
  ElysiaError,
  FiberStatus,
  KernelErrorCode,
  type KernelHandle,
  LoaderServiceImpl,
  type PluginStatusChangedEvent,
  RootChildGroup,
  resolvePluginModuleUrl,
  Service,
  ShutdownReason,
  StartupStage,
  type WhenEvalContext,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-loader-'
const UTF8_ENCODING = 'utf8'
const CONFIG_FILENAME = 'elysia.config.json'
const INITIAL_COOLDOWN = 1000
const UPDATED_COOLDOWN = 5000
const STATUS_DEBOUNCE_ZERO = 0
const AUDIT_GRACE_ZERO = 0
const WAKE_FILTER_SETTLE_MS = 25
const METADATA_TICK_MS = 5
const PAGE_LIMIT_TWO = 2
const HTTP_BAD_REQUEST = 400
const SILENT_LOG_SINK = { write(): void {} }

const DISALLOWED_SPECIFIERS: readonly string[] = [
  'file:///C:/Windows/evil.mjs',
  'data:text/javascript,export default {}',
  'node:fs',
  'https://evil.example/plugin.mjs',
  'http://evil.example/plugin.mjs',
  'blob:https://evil.example/1234',
  '../../outside.mjs',
  '..\\..\\outside.mjs',
  '.\\..\\outside.mjs',
  'C:\\Windows\\evil.mjs',
  '@elysia-ai/adapter-onebot/../../outside.mjs',
]

const DEV_WHEN_CONTEXT: WhenEvalContext = {
  env: { NODE_ENV: 'development' },
  platform: 'linux',
  arch: 'x64',
  nodeMajor: 24,
  mode: 'dev',
  features: { voice: true },
}

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function createSilentKernel(rootDir: string): KernelHandle {
  const kernel = createKernel({ rootDir, logDestination: SILENT_LOG_SINK })
  activeKernels.push(kernel)
  return kernel
}

function makeEntry(overrides: Partial<ConfigEntry> & { readonly id: string }): ConfigEntry {
  return {
    plugin: `virtual:${overrides.id}`,
    enabled: true,
    required: false,
    config: {},
    ...overrides,
  }
}

function waitMs(durationMs: number): Promise<void> {
  return new Promise((resolveTick) => {
    setTimeout(resolveTick, durationMs)
  })
}

function restoreEnvVar(key: string, previousValue: string | undefined): void {
  if (previousValue === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = previousValue
  }
}

class MockFilterService extends Service {
  static readonly provide = 'filters' as const
  readonly scopedFilters: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, MockFilterService.provide)
  }

  scope(ctx: Context, filter: unknown): Context {
    this.scopedFilters.push(filter)
    return ctx.extend()
  }
}

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('LoaderService minimal diff, error isolation, fail-closed filter, and status aggregation', () => {
  it('applies minimal diff (added/updated/removed/unchanged) without disturbing sibling fibers', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const applyCounts = new Map<string, number>()
    const disposedIds: string[] = []
    const lastSeenConfigs = new Map<string, Record<string, unknown>>()

    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin<Record<string, unknown>>({
        name: specifier,
        apply(ctx, pluginConfig) {
          applyCounts.set(specifier, (applyCounts.get(specifier) ?? 0) + 1)
          lastSeenConfigs.set(specifier, pluginConfig)
          ctx.effect(() => () => {
            disposedIds.push(specifier)
          })
        },
      }),
    })

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    const loaderFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
      rootDir: workspaceDir,
      moduleImporter,
      getWhenContext: () => DEV_WHEN_CONTEXT,
      statusDebounceMs: STATUS_DEBOUNCE_ZERO,
    })
    await Promise.resolve(loaderFiber)

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    const entryA = makeEntry({
      id: 'entry-a',
      group: 'core',
      config: { cooldownMs: INITIAL_COOLDOWN },
    })
    const entryB = makeEntry({
      id: 'entry-b',
      group: 'community',
      config: { cooldownMs: INITIAL_COOLDOWN },
    })
    const entryC = makeEntry({
      id: 'entry-c',
      group: 'community',
      config: { cooldownMs: INITIAL_COOLDOWN },
    })

    const firstSummary = await loader.reconcile([entryA, entryB, entryC])
    expect(firstSummary.added).toEqual(['entry-a', 'entry-b', 'entry-c'])
    expect(firstSummary.failed).toEqual([])

    const uidA = loader.getEntryFiberUid('entry-a')
    const uidB = loader.getEntryFiberUid('entry-b')
    const uidC = loader.getEntryFiberUid('entry-c')
    expect(uidA).not.toBeNull()
    expect(uidB).not.toBeNull()
    expect(uidC).not.toBeNull()

    // Update only entry-b config: entry-a and entry-c must be untouched (0 churn).
    const updatedB = makeEntry({
      id: 'entry-b',
      group: 'community',
      config: { cooldownMs: UPDATED_COOLDOWN },
    })
    const secondSummary = await loader.reconcile([entryA, updatedB, entryC])
    expect(secondSummary.updated).toEqual(['entry-b'])
    expect(secondSummary.unchanged).toEqual(['entry-a', 'entry-c'])
    expect(loader.getEntryFiberUid('entry-a')).toBe(uidA)
    expect(loader.getEntryFiberUid('entry-b')).toBe(uidB)
    expect(loader.getEntryFiberUid('entry-c')).toBe(uidC)
    expect(applyCounts.get('virtual:entry-a')).toBe(1)
    expect(applyCounts.get('virtual:entry-c')).toBe(1)
    expect(lastSeenConfigs.get('virtual:entry-b')).toEqual({ cooldownMs: UPDATED_COOLDOWN })

    // Disabling community group disposes B & C while keeping core group A active.
    const groupDisableSummary = await loader.setGroupEnabled('community', false)
    expect(groupDisableSummary.removed).toEqual(['entry-b', 'entry-c'])
    expect(loader.getEntryStatus('entry-a')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('entry-b')?.status).toBe(FiberStatus.DISPOSED)
    expect(disposedIds).toContain('virtual:entry-b')
    expect(disposedIds).toContain('virtual:entry-c')

    // Reloading an inactive entry (paused group) is rejected with HTTP 400.
    try {
      await loader.reloadEntry('entry-b')
      expect.unreachable('Expected reloadEntry to reject inactive entry')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      const domainError = error as ElysiaError
      expect(domainError.code).toBe(KernelErrorCode.RECONCILE_FAILED)
      expect(domainError.httpStatus).toBe(HTTP_BAD_REQUEST)
    }

    // Pagination & filtering on listEntries().
    const pageOne = loader.listEntries({ limit: PAGE_LIMIT_TWO })
    expect(pageOne.items).toHaveLength(PAGE_LIMIT_TWO)
    expect(pageOne.nextCursor).toBe('entry-c')
    const pageTwo = loader.listEntries({
      cursor: pageOne.nextCursor ?? undefined,
      limit: PAGE_LIMIT_TWO,
    })
    expect(pageTwo.items.map((record) => record.id)).toEqual(['entry-c'])
    expect(pageTwo.nextCursor).toBeNull()
  })

  it('isolates sync/async crashing and pending entries, emits complete plugin/status-changed, and enforces fail-closed filters', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const statusEvents: PluginStatusChangedEvent[] = []
    let filteredApplyCount = 0

    const moduleImporter: DynamicModuleImporter = async (specifier) => {
      if (specifier === 'virtual:healthy') {
        return { default: definePlugin({ name: 'healthy', apply() {} }) }
      }
      if (specifier === 'virtual:broken') {
        return {
          default: definePlugin({
            name: 'broken',
            apply() {
              throw new Error('plugin initialization exploded')
            },
          }),
        }
      }
      if (specifier === 'virtual:sync-zod-fail') {
        return {
          default: definePlugin({
            name: 'sync-zod-fail',
            Config: z.object({ requiredPort: z.number().int().positive() }),
            apply() {},
          }),
        }
      }
      if (specifier === 'virtual:pending-dep') {
        return {
          default: definePlugin({
            name: 'pending-dep',
            inject: ['missingService'] as const,
            apply() {},
          }),
        }
      }
      return {
        default: definePlugin({
          name: 'filtered-plugin',
          apply() {
            filteredApplyCount += 1
          },
        }),
      }
    }

    const kernel = createSilentKernel(workspaceDir)
    kernel.root.on('plugin/status-changed', (event) => {
      statusEvents.push(event)
    })

    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter,
        getWhenContext: () => DEV_WHEN_CONTEXT,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    const summary = await loader.reconcile([
      makeEntry({ id: 'healthy', plugin: 'virtual:healthy' }),
      makeEntry({ id: 'broken', plugin: 'virtual:broken' }),
      makeEntry({ id: 'sync-zod-fail', plugin: 'virtual:sync-zod-fail', config: {} }),
      makeEntry({ id: 'pending-dep', plugin: 'virtual:pending-dep' }),
      makeEntry({ id: 'filtered', plugin: 'virtual:filtered', filter: "platform == 'onebot'" }),
      makeEntry({ id: 'prod-only', plugin: 'virtual:healthy', when: "mode === 'prod'" }),
    ])

    expect(summary.failed).toEqual(['broken', 'sync-zod-fail'])
    expect(loader.getEntryStatus('healthy')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('broken')?.status).toBe(FiberStatus.FAILED)
    expect(loader.getEntryStatus('sync-zod-fail')?.status).toBe(FiberStatus.FAILED)
    expect(loader.getEntryStatus('pending-dep')?.status).toBe(FiberStatus.PENDING)
    expect(loader.getEntryStatus('prod-only')?.whenMatched).toBe(false)

    // Reloading a whenMatched: false inactive entry must be rejected.
    await expect(loader.reloadEntry('prod-only')).rejects.toThrow(ElysiaError)

    // Fail-closed: filtered entry MUST NOT run unscoped while ctx.filters is absent.
    expect(filteredApplyCount).toBe(0)
    expect(loader.getEntryStatus('filtered')?.status).toBe(FiberStatus.PENDING)
    expect(loader.getEntryStatus('filtered')?.diagnostic?.missingServices).toEqual(['filters'])

    // auditPending() accurately enumerates broken, sync-zod-fail, pending-dep, and fail-closed filtered entries.
    const audited = await loader.auditPending(AUDIT_GRACE_ZERO)
    expect(audited.map((record) => record.id)).toEqual(
      expect.arrayContaining(['broken', 'sync-zod-fail', 'pending-dep', 'filtered']),
    )
    const pendingDepRecord = audited.find((record) => record.id === 'pending-dep')
    expect(pendingDepRecord?.diagnostic?.missingServices).toEqual(['missingService'])

    // Every tracked entry appears in plugin/status-changed with pure string FiberStatus values.
    const latestStatusByEntry = new Map<string, FiberStatus>()
    for (const changeItem of statusEvents.flatMap((event) => event.changes)) {
      expect(typeof changeItem.currentStatus).toBe('string')
      latestStatusByEntry.set(changeItem.entryId, changeItem.currentStatus)
    }
    expect(latestStatusByEntry.get('healthy')).toBe(FiberStatus.ACTIVE)
    expect(latestStatusByEntry.get('broken')).toBe(FiberStatus.FAILED)
    expect(latestStatusByEntry.get('sync-zod-fail')).toBe(FiberStatus.FAILED)
    expect(latestStatusByEntry.get('pending-dep')).toBe(FiberStatus.PENDING)
    expect(latestStatusByEntry.get('filtered')).toBe(FiberStatus.PENDING)

    // Once ctx.filters mounts, pending filtered entries auto-activate (K02) and explicit reload remounts cleanly.
    await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockFilterService))
    await waitMs(WAKE_FILTER_SETTLE_MS)
    expect(loader.getEntryStatus('filtered')?.status).toBe(FiberStatus.ACTIVE)
    expect(filteredApplyCount).toBe(1)

    const reloaded = await loader.reloadEntry('filtered')
    expect(reloaded.status).toBe(FiberStatus.ACTIVE)
    expect(filteredApplyCount).toBe(2)
  })

  it('blocks disallowed protocol schemes/traversal and runs P0->P4 bootstrapKernel with L0 log watch & rollback', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    for (const maliciousSpecifier of DISALLOWED_SPECIFIERS) {
      try {
        resolvePluginModuleUrl(maliciousSpecifier, workspaceDir)
        expect.unreachable(`Expected traversal/scheme error for: ${maliciousSpecifier}`)
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ElysiaError)
        expect((error as ElysiaError).code).toBe(KernelErrorCode.RECONCILE_FAILED)
      }
    }

    // Valid local relative specifier inside workspaceDir succeeds.
    const localPluginPath = path.join(workspaceDir, 'hello-plugin.mjs')
    await writeFile(
      localPluginPath,
      'export default { name: "local-hello", apply() {} }\n',
      UTF8_ENCODING,
    )

    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        entries: [{ id: 'local-hello', plugin: './hello-plugin.mjs', enabled: true, config: {} }],
      }),
      UTF8_ENCODING,
    )

    const observedStages: StartupStage[] = []
    let isControlPlaneActive = false

    const result = await bootstrapKernel({
      kernelOptions: { rootDir: workspaceDir, logDestination: SILENT_LOG_SINK },
      configOptions: { configPath },
      auditGraceMs: AUDIT_GRACE_ZERO,
      onStageTransition: (stage) => observedStages.push(stage),
      mountControlPlane: () => {
        isControlPlaneActive = true
      },
      mountDatabase: () => {
        throw new Error('simulated sqlite connection failure')
      },
    })
    activeKernels.push(result.kernel)

    expect(observedStages).toEqual([
      StartupStage.P0_KERNEL,
      StartupStage.P1_CONFIG,
      StartupStage.P2_CONTROL_PLANE,
      StartupStage.P3_DATABASE,
      StartupStage.P4_BUSINESS,
    ])
    expect(isControlPlaneActive).toBe(true)
    expect(result.auditReport.degraded).toBe(true)
    expect(result.auditReport.failedItems).toHaveLength(1)
    expect(result.auditReport.failedItems[0]?.fiberName).toBe('database')
    expect(result.loader.getEntryStatus('local-hello')?.status).toBe(FiberStatus.ACTIVE)

    // L0 hot reload of runtime.log.level updates kernel.loggerBridge dynamically.
    expect(result.kernel.loggerBridge.getLevel()).toBe('info')
    await result.config.patch({
      expectedRev: result.config.getSnapshot().rev,
      actor: 'test:admin',
      summary: 'hot-switch log level to debug',
      edits: [{ path: ['runtime', 'log', 'level'], value: 'debug' }],
    })
    expect(result.kernel.loggerBridge.getLevel()).toBe('debug')

    // Disable and re-enable an entry via ctx.config.patch() through loader helpers.
    await result.loader.disableEntry('local-hello', 'test:admin')
    expect(result.loader.getEntryStatus('local-hello')?.status).toBe(FiberStatus.DISPOSED)
    await result.loader.enableEntry('local-hello', 'test:admin')
    expect(result.loader.getEntryStatus('local-hello')?.status).toBe(FiberStatus.ACTIVE)

    // P2 failure cleans up already-mounted P1 foundation resources before rethrowing.
    let capturedFailedKernel: KernelHandle | undefined
    await expect(
      bootstrapKernel({
        kernelOptions: { rootDir: workspaceDir, logDestination: SILENT_LOG_SINK },
        configOptions: { configPath },
        mountControlPlane: (kernel) => {
          capturedFailedKernel = kernel
          throw new Error('P2 port bind EADDRINUSE')
        },
      }),
    ).rejects.toThrow('P2 port bind EADDRINUSE')
    expect(capturedFailedKernel?.isShuttingDown()).toBe(true)

    // Strict required mode fails bootstrap cleanly when a required entry cannot activate.
    const strictConfigPath = path.join(workspaceDir, 'strict.config.json')
    await writeFile(
      strictConfigPath,
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: 'required-missing',
            plugin: 'virtual:missing-dep',
            enabled: true,
            required: true,
            config: {},
          },
        ],
      }),
      UTF8_ENCODING,
    )
    await expect(
      bootstrapKernel({
        kernelOptions: { rootDir: workspaceDir, logDestination: SILENT_LOG_SINK },
        configOptions: { configPath: strictConfigPath },
        loaderOptions: {
          moduleImporter: async () => ({
            default: definePlugin({
              name: 'required-missing',
              inject: ['neverProvided'] as const,
              apply() {},
            }),
          }),
        },
        auditGraceMs: AUDIT_GRACE_ZERO,
        shouldFailOnRequired: true,
      }),
    ).rejects.toThrow(ElysiaError)
  })

  it('isolates WhenEvalError per entry without crashing sibling entries and recovers cleanly when fixed', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const mountedIds: string[] = []
    const disposedIds: string[] = []
    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply(ctx) {
          mountedIds.push(specifier)
          ctx.effect(() => () => {
            disposedIds.push(specifier)
          })
        },
      }),
    })

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter,
        getWhenContext: () => DEV_WHEN_CONTEXT,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    const healthyBefore = makeEntry({ id: 'healthy-before', when: "mode === 'dev'" })
    const badSyntax = makeEntry({ id: 'bad-when-syntax', when: "mode === 'unterminated" })
    const badForbidden = makeEntry({ id: 'bad-when-forbidden', when: 'process.exit(1)' })
    const healthyAfter = makeEntry({ id: 'healthy-after' })

    const firstSummary = await loader.reconcile([
      healthyBefore,
      badSyntax,
      badForbidden,
      healthyAfter,
    ])
    expect(firstSummary.added).toEqual(['healthy-before', 'healthy-after'])
    expect(firstSummary.failed).toEqual(['bad-when-syntax', 'bad-when-forbidden'])
    expect(loader.getEntryStatus('healthy-before')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('healthy-after')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('bad-when-syntax')?.status).toBe(FiberStatus.FAILED)
    expect(loader.getEntryStatus('bad-when-syntax')?.whenMatched).toBe(false)
    expect(loader.getEntryStatus('bad-when-syntax')?.diagnostic?.code).toBe(
      ConfigErrorCode.VALIDATION_FAILED,
    )
    expect(loader.getEntryStatus('bad-when-forbidden')?.status).toBe(FiberStatus.FAILED)
    expect(loader.getEntryStatus('bad-when-forbidden')?.diagnostic?.code).toBe(
      ConfigErrorCode.VALIDATION_FAILED,
    )

    // Breaking a previously active entry's `when` disposes its fiber, marks it FAILED, and leaves siblings active.
    const uidAfter = loader.getEntryFiberUid('healthy-after')
    const brokenBefore = makeEntry({ id: 'healthy-before', when: 'globalThis.pwn()' })
    const secondSummary = await loader.reconcile([brokenBefore, healthyAfter])
    expect(secondSummary.removed).toEqual(['healthy-before'])
    expect(secondSummary.failed).toEqual(['healthy-before'])
    expect(disposedIds).toContain('virtual:healthy-before')
    expect(loader.getEntryStatus('healthy-before')?.status).toBe(FiberStatus.FAILED)
    expect(loader.getEntryStatus('healthy-before')?.diagnostic?.code).toBe(
      ConfigErrorCode.VALIDATION_FAILED,
    )
    expect(loader.getEntryStatus('healthy-after')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryFiberUid('healthy-after')).toBe(uidAfter)

    // Fixing the broken `when` expression recovers the entry cleanly.
    const recoveredSummary = await loader.reconcile([healthyBefore, healthyAfter])
    expect(recoveredSummary.added).toEqual(['healthy-before'])
    expect(recoveredSummary.failed).toEqual([])
    expect(loader.getEntryStatus('healthy-before')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('healthy-before')?.diagnostic).toBeUndefined()
    expect(mountedIds).toContain('virtual:healthy-before')
    expect(mountedIds).toContain('virtual:healthy-after')
  })

  it('K01: resolves when-context mode from explicit override, ELYSIA_MODE, and NODE_ENV fallback', () => {
    const previousElysiaMode = process.env.ELYSIA_MODE
    const previousNodeEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'development'
      process.env.ELYSIA_MODE = 'production'
      expect(createWhenContext().mode).toBe('prod')
      expect(createWhenContext('dev').mode).toBe('dev')

      process.env.ELYSIA_MODE = 'prod'
      expect(createWhenContext().mode).toBe('prod')

      process.env.ELYSIA_MODE = 'development'
      process.env.NODE_ENV = 'production'
      expect(createWhenContext().mode).toBe('dev')

      process.env.ELYSIA_MODE = 'dev'
      expect(createWhenContext().mode).toBe('dev')

      delete process.env.ELYSIA_MODE
      expect(createWhenContext().mode).toBe('prod')
      expect(createWhenContext().env).toBe(process.env)
    } finally {
      restoreEnvVar('ELYSIA_MODE', previousElysiaMode)
      restoreEnvVar('NODE_ENV', previousNodeEnv)
    }
  })

  it('K02: wakes pending filtered entries automatically once filters service mounts', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    let mountCount = 0
    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply() {
          mountCount += 1
        },
      }),
    })

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const statusEvents: PluginStatusChangedEvent[] = []
    kernel.root.on('plugin/status-changed', (event) => statusEvents.push(event))

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    const filteredEntry = makeEntry({
      id: 'filtered-late',
      filter: { guildId: 'g-1' },
    })
    await loader.reconcile([filteredEntry])

    expect(loader.getEntryStatus('filtered-late')?.status).toBe(FiberStatus.PENDING)
    expect(mountCount).toBe(0)

    await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockFilterService))
    // Allow serialized wake task queued under reconcileMutex to settle.
    await waitMs(WAKE_FILTER_SETTLE_MS)
    await loader.auditPending(AUDIT_GRACE_ZERO)

    expect(loader.getEntryStatus('filtered-late')?.status).toBe(FiberStatus.ACTIVE)
    expect(mountCount).toBe(1)
    expect(
      statusEvents.some((event) =>
        event.changes.some(
          (change) =>
            change.entryId === 'filtered-late' && change.currentStatus === FiberStatus.ACTIVE,
        ),
      ),
    ).toBe(true)
  })

  it('K05: refreshes slot metadata for unchanged entries without remounting their fiber', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    let mountCount = 0
    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply() {
          mountCount += 1
        },
      }),
    })

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    await loader.reconcile([
      makeEntry({
        id: 'stable-meta',
        group: 'alpha',
        required: false,
        config: { cooldownMs: INITIAL_COOLDOWN },
      }),
    ])
    const initialUid = loader.getEntryFiberUid('stable-meta')
    const initialUpdatedAt = loader.getEntryStatus('stable-meta')?.updatedAt ?? 0

    await waitMs(METADATA_TICK_MS)
    const summary = await loader.reconcile([
      makeEntry({
        id: 'stable-meta',
        group: 'beta',
        required: true,
        config: { cooldownMs: INITIAL_COOLDOWN },
      }),
    ])

    expect(summary.unchanged).toEqual(['stable-meta'])
    expect(mountCount).toBe(1)
    expect(loader.getEntryFiberUid('stable-meta')).toBe(initialUid)
    const updatedRecord = loader.getEntryStatus('stable-meta')
    expect(updatedRecord?.group).toBe('beta')
    expect(updatedRecord?.required).toBe(true)
    expect((updatedRecord?.updatedAt ?? 0) >= initialUpdatedAt).toBe(true)
  })
})
