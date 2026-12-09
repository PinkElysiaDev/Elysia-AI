import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type ConfigEntry,
  ConfigServiceImpl,
  type Context,
  createKernel,
  type DynamicModuleImporter,
  definePlugin,
  FiberStatus,
  type FilterScopeProvider,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-loader-attr-'
const CONFIG_FILENAME = 'elysia.config.json'
const UTF8_ENCODING = 'utf8'
const STATUS_DEBOUNCE_ZERO = 0
const SCOPE_TAG_SYMBOL = Symbol.for('elysia.test.loaderScopeTag')
const SILENT_LOG_SINK = { write(): void {} }

interface RecordedScopeCall {
  readonly filter: unknown
  readonly pluginId: string | undefined
}

class RecordingFilterScopeService extends Service implements FilterScopeProvider {
  static readonly provide = 'filters' as const
  readonly calls: RecordedScopeCall[] = []

  constructor(ctx: Context) {
    super(ctx, RecordingFilterScopeService.provide)
  }

  scope(ctx: Context, filter: unknown, pluginId?: string): Context {
    this.calls.push({ filter, pluginId })
    return ctx.extend({ [SCOPE_TAG_SYMBOL]: { filter, pluginId } }) as unknown as Context
  }
}

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function makeEntry(overrides: Partial<ConfigEntry> & { readonly id: string }): ConfigEntry {
  return {
    plugin: 'virtual:shared-plugin',
    enabled: true,
    required: false,
    config: {},
    ...overrides,
  }
}

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel !== undefined) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath !== undefined) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('LoaderService entry.id FilterScopeProvider attribution', () => {
  it('passes slot.id as pluginId to ctx.filters.scope for both filtered and unfiltered entries', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const observedTags: Array<{ readonly fiberName: string; readonly tag: unknown }> = []
    const moduleImporter: DynamicModuleImporter = async () => ({
      default: definePlugin({
        name: 'shared-export-name',
        apply(pluginCtx) {
          const tag = (pluginCtx as unknown as Record<symbol, unknown>)[SCOPE_TAG_SYMBOL]
          observedTags.push({ fiberName: pluginCtx.fiber.name, tag })
        },
      }),
    })

    const kernel = createKernel({ rootDir: workspaceDir, logDestination: SILENT_LOG_SINK })
    activeKernels.push(kernel)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.BUSINESS, RecordingFilterScopeService),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const filters = kernel.root.get('filters', true) as RecordingFilterScopeService
    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    const summary = await loader.reconcile([
      makeEntry({ id: 'entry-unfiltered-a' }),
      makeEntry({ id: 'entry-filtered-b', filter: "platform == 'onebot'" }),
    ])

    expect(summary.added).toEqual(['entry-unfiltered-a', 'entry-filtered-b'])
    expect(summary.failed).toEqual([])
    expect(loader.getEntryStatus('entry-unfiltered-a')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('entry-filtered-b')?.status).toBe(FiberStatus.ACTIVE)

    expect(filters.calls).toEqual([
      { filter: undefined, pluginId: 'entry-unfiltered-a' },
      { filter: "platform == 'onebot'", pluginId: 'entry-filtered-b' },
    ])
    expect(observedTags).toEqual([
      {
        fiberName: 'shared-export-name',
        tag: { filter: undefined, pluginId: 'entry-unfiltered-a' },
      },
      {
        fiberName: 'shared-export-name',
        tag: { filter: "platform == 'onebot'", pluginId: 'entry-filtered-b' },
      },
    ])
  })

  it('keeps unfiltered entries active when ctx.filters is absent while failing closed on filtered entries', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const mountedIds: string[] = []
    const moduleImporter: DynamicModuleImporter = async (specifier) => ({
      default: definePlugin({
        name: specifier,
        apply() {
          mountedIds.push(specifier)
        },
      }),
    })

    const kernel = createKernel({ rootDir: workspaceDir, logDestination: SILENT_LOG_SINK })
    activeKernels.push(kernel)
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
      makeEntry({ id: 'open-entry', plugin: 'virtual:open' }),
      makeEntry({ id: 'guarded-entry', plugin: 'virtual:guarded', filter: "guildId == 'g-1'" }),
    ])

    expect(loader.getEntryStatus('open-entry')?.status).toBe(FiberStatus.ACTIVE)
    expect(loader.getEntryStatus('guarded-entry')?.status).toBe(FiberStatus.PENDING)
    expect(mountedIds).toEqual(['virtual:open'])
  })
})
