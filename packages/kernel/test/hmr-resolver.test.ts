import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type ConfigEntry,
  ConfigServiceImpl,
  createKernel,
  type DynamicModuleImporter,
  definePlugin,
  ElysiaError,
  FiberStatus,
  KernelErrorCode,
  type KernelHandle,
  type LoaderService,
  LoaderServiceImpl,
  loadPluginModule,
  RootChildGroup,
  ShutdownReason,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-hmr-resolver-'
const UTF8_ENCODING = 'utf8'
const CONFIG_FILENAME = 'elysia.config.json'
const PACKAGE_JSON_FILENAME = 'package.json'
const NODE_MODULES_DIR = 'node_modules'
const BARE_PACKAGE_SCOPE = '@demo'
const BARE_PACKAGE_SHORT_NAME = 'hmr-leaf'
const BARE_PACKAGE_SPECIFIER = `${BARE_PACKAGE_SCOPE}/${BARE_PACKAGE_SHORT_NAME}`
const MISSING_PACKAGE_SPECIFIER = '@nonexistent/elysia-hmr-missing-pkg'
const HOST_PACKAGE_SPECIFIER = 'zod'
const VIRTUAL_SPECIFIER = 'virtual:synthetic-hmr-leaf'
const LOCAL_MODULE_FILENAME = 'local-leaf.mjs'
const LOCAL_MODULE_SPECIFIER = `./${LOCAL_MODULE_FILENAME}`
const HMR_VERSION_ONE = 1
const HMR_VERSION_TWO = 2
const HMR_VERSION_THREE = 3
const HMR_VERSION_SEVEN = 7
const STATUS_DEBOUNCE_ZERO = 0
const SILENT_LOG_SINK = { write(): void {} }

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []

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

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function buildPluginModuleSource(pluginName: string, versionTag: string): string {
  return `export default {
  name: ${JSON.stringify(pluginName)},
  apply(_ctx, config) {
    if (config && Array.isArray(config.appliedVersions)) {
      config.appliedVersions.push(${JSON.stringify(versionTag)})
    }
  },
}
`
}

async function createBarePackageFixture(
  workspaceDir: string,
  pluginName: string,
  versionTag: string,
): Promise<string> {
  const pkgDir = path.join(
    workspaceDir,
    NODE_MODULES_DIR,
    BARE_PACKAGE_SCOPE,
    BARE_PACKAGE_SHORT_NAME,
  )
  await mkdir(pkgDir, { recursive: true })
  await writeFile(
    path.join(pkgDir, PACKAGE_JSON_FILENAME),
    JSON.stringify({
      name: BARE_PACKAGE_SPECIFIER,
      type: 'module',
      exports: { '.': { default: './index.mjs' } },
    }),
    UTF8_ENCODING,
  )
  const entryPath = path.join(pkgDir, 'index.mjs')
  await writeFile(entryPath, buildPluginModuleSource(pluginName, versionTag), UTF8_ENCODING)
  return entryPath
}

describe('HMR Module Resolver & Cache-Busting Loader Reload', () => {
  it('resolves bare package specifiers to file://...?elysia_hmr=<v> and dynamically loads updated code', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const pkgEntryPath = await createBarePackageFixture(workspaceDir, 'bare-leaf-v1', 'v1')

    const capturedTargets: string[] = []
    const spyImporter: DynamicModuleImporter = async (target) => {
      capturedTargets.push(target)
      return {
        default: definePlugin({ name: 'spy-bare-leaf', apply() {} }),
      }
    }

    const spyLoaded = await loadPluginModule(BARE_PACKAGE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_ONE,
      importer: spyImporter,
    })
    expect(spyLoaded.moduleUrl).toMatch(
      /^file:\/\/\/.*\/node_modules\/@demo\/hmr-leaf\/index\.mjs$/,
    )
    expect(capturedTargets).toEqual([
      `${spyLoaded.moduleUrl}?elysia_hmr=${String(HMR_VERSION_ONE)}`,
    ])

    // Real native dynamic ESM import() succeeds WITHOUT cacheBustVersion (cold-start from rootDir/node_modules).
    const nativeCold = await loadPluginModule(BARE_PACKAGE_SPECIFIER, {
      rootDir: workspaceDir,
    })
    expect(nativeCold.moduleUrl).toMatch(
      /^file:\/\/\/.*\/node_modules\/@demo\/hmr-leaf\/index\.mjs$/,
    )
    expect((nativeCold.plugin as { readonly name?: string }).name).toBe('bare-leaf-v1')

    // Real native dynamic ESM import() succeeds without ERR_MODULE_NOT_FOUND and loads v1.
    const nativeV1 = await loadPluginModule(BARE_PACKAGE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_ONE,
    })
    expect((nativeV1.plugin as { readonly name?: string }).name).toBe('bare-leaf-v1')

    // Overwrite package entry on disk and increment cacheBustVersion to load fresh v2 code.
    await writeFile(pkgEntryPath, buildPluginModuleSource('bare-leaf-v2', 'v2'), UTF8_ENCODING)
    const nativeV2 = await loadPluginModule(BARE_PACKAGE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_TWO,
    })
    expect((nativeV2.plugin as { readonly name?: string }).name).toBe('bare-leaf-v2')
  })

  it('reloads modified local modules with fresh code when cacheBustVersion increments, including through LoaderService.reloadEntry', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const localModulePath = path.join(workspaceDir, LOCAL_MODULE_FILENAME)
    await writeFile(localModulePath, buildPluginModuleSource('local-v1', 'v1'), UTF8_ENCODING)

    const loadedV1 = await loadPluginModule(LOCAL_MODULE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_ONE,
    })
    expect((loadedV1.plugin as { readonly name?: string }).name).toBe('local-v1')

    // Overwrite local module on disk: repeating the same version hits Node's ESM module cache.
    await writeFile(localModulePath, buildPluginModuleSource('local-v2', 'v2'), UTF8_ENCODING)
    const cachedV1 = await loadPluginModule(LOCAL_MODULE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_ONE,
    })
    expect((cachedV1.plugin as { readonly name?: string }).name).toBe('local-v1')

    // Incrementing cacheBustVersion busts Node's ESM cache and imports v2.
    const loadedV2 = await loadPluginModule(LOCAL_MODULE_SPECIFIER, {
      rootDir: workspaceDir,
      cacheBustVersion: HMR_VERSION_TWO,
    })
    expect((loadedV2.plugin as { readonly name?: string }).name).toBe('local-v2')

    // End-to-end check through LoaderService interface signature reloadEntry(id, cacheBustVersion).
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)
    const kernel = createKernel({ rootDir: workspaceDir, logDestination: SILENT_LOG_SINK })
    activeKernels.push(kernel)

    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
      }),
    )

    const loader: LoaderService = kernel.root.get('loader', true) as LoaderService
    const appliedVersions: string[] = []
    const entry: ConfigEntry = {
      id: 'local-leaf',
      plugin: LOCAL_MODULE_SPECIFIER,
      enabled: true,
      required: false,
      config: { appliedVersions },
    }
    const reconcileSummary = await loader.reconcile([entry])
    expect(reconcileSummary.failed).toEqual([])
    expect(appliedVersions).toEqual(['v2'])

    // Modify disk file to v3 and reload via LoaderService.reloadEntry(id, cacheBustVersion).
    await writeFile(localModulePath, buildPluginModuleSource('local-v3', 'v3'), UTF8_ENCODING)
    const reloadedRecord = await loader.reloadEntry('local-leaf', HMR_VERSION_THREE)
    expect(reloadedRecord.status).toBe(FiberStatus.ACTIVE)
    expect(appliedVersions).toEqual(['v2', 'v3'])
  })

  it('preserves virtual: URLs, supports host-installed bare fallback, and fails cleanly on unresolvable packages', async () => {
    const emptyWorkspaceDir = await createTempWorkspaceDir()
    const capturedTargets: string[] = []
    const spyImporter: DynamicModuleImporter = async (target) => {
      capturedTargets.push(target)
      return {
        default: definePlugin({ name: 'spy-plugin', apply() {} }),
      }
    }

    await loadPluginModule(VIRTUAL_SPECIFIER, {
      rootDir: emptyWorkspaceDir,
      cacheBustVersion: HMR_VERSION_SEVEN,
      importer: spyImporter,
    })
    expect(capturedTargets[0]).toBe(`${VIRTUAL_SPECIFIER}?elysia_hmr=${String(HMR_VERSION_SEVEN)}`)

    // Host-installed package resolved via import.meta.resolve fallback when absent from rootDir/node_modules.
    await loadPluginModule(HOST_PACKAGE_SPECIFIER, {
      rootDir: emptyWorkspaceDir,
      cacheBustVersion: HMR_VERSION_ONE,
      importer: spyImporter,
    })
    expect(capturedTargets[1]).toMatch(/^file:\/\/\/.*\?elysia_hmr=1$/)

    // Completely missing bare package raises structured KERNEL_RECONCILE_FAILED ElysiaError.
    try {
      await loadPluginModule(MISSING_PACKAGE_SPECIFIER, {
        rootDir: emptyWorkspaceDir,
        cacheBustVersion: HMR_VERSION_ONE,
        importer: spyImporter,
      })
      expect.unreachable('Expected missing bare package to fail resolution')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      expect((error as ElysiaError).code).toBe(KernelErrorCode.RECONCILE_FAILED)
    }
  })
})
