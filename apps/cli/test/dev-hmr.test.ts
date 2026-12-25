import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type ConfigEntry,
  DEV_PROCESS_RESTART_EXIT_CODE,
  DevHmrAction,
  type DevHmrDecision,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkerRuntimeHandle } from '../src/bootstrap.ts'
import {
  attachDevWatcherToWorker,
  findSubModuleChangeForEntry,
  isServiceProviderEntry,
  resolveAffectedEntriesForFiles,
  resolveCoreRestartPrefixes,
  resolveExistingWatchRoots,
  startDevWorker,
} from '../src/commands/dev.ts'

const TEMP_DIR_PREFIX = 'elysia-dev-hmr-'
const UTF8_ENCODING = 'utf8'
const PACKAGE_JSON_FILENAME = 'package.json'
const CONFIG_FILENAME = 'elysia.config.json'
const ZERO_GRACE_MS = 0
const EPHEMERAL_PORT = 0
const JSON_INDENT_SPACES = 2
const HMR_VERSION_ONE = 1
const HMR_VERSION_TWO = 2
const EXPECTED_PAIR_COUNT = 2
const SUBPROCESS_INTEGRATION_TIMEOUT_MS = 15_000
const SILENT_LOG_SINK = { write(): void {} }

interface RecordedReloadCall {
  readonly id: string
  readonly version: number | undefined
}

const createdTempDirs: string[] = []

afterEach(async () => {
  for (const dirPath of createdTempDirs.splice(0)) {
    await fs.rm(dirPath, { recursive: true, force: true })
  }
})

async function createTempDir(): Promise<string> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function makeEntry(id: string, plugin: string): ConfigEntry {
  return {
    id,
    plugin,
    enabled: true,
    required: false,
    config: {},
  }
}

async function writePluginManifest(
  dirPath: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true })
  await fs.writeFile(
    path.join(dirPath, PACKAGE_JSON_FILENAME),
    JSON.stringify(manifest, null, JSON_INDENT_SPACES),
    UTF8_ENCODING,
  )
}

function buildMarkerPluginSource(markerFilePath: string, versionTag: string): string {
  return `import fs from 'node:fs'
export default {
  name: ${JSON.stringify(`demo-leaf-${versionTag}`)},
  apply() {
    fs.writeFileSync(${JSON.stringify(markerFilePath)}, ${JSON.stringify(versionTag)}, 'utf8')
  },
}
`
}

function createMinimalDevRuntime(
  rootDir: string,
  entries: readonly ConfigEntry[],
  reloadCalls: RecordedReloadCall[],
): WorkerRuntimeHandle {
  const loggerStub = {
    info(): void {},
    error(): void {},
  }
  return {
    kernel: {
      rootDir,
      root: {
        logger: () => loggerStub,
      },
    },
    config: {
      getSnapshot: () => ({
        data: { entries },
      }),
    },
    loader: {
      reloadEntry: async (id: string, cacheBustVersion?: number) => {
        reloadCalls.push({ id, version: cacheBustVersion })
        return {
          id,
          plugin: '',
          enabled: true,
          required: false,
          whenMatched: true,
          status: 'active',
          epoch: 1,
          reloadCount: reloadCalls.length,
          updatedAt: Date.now(),
        }
      },
    },
  } as unknown as WorkerRuntimeHandle
}

describe('CLI dev HMR Matching, Service-Provider Redline & Version Passthrough', () => {
  it('matches changed plugin files strictly by exact segment without prefix collisions', () => {
    const entries: readonly ConfigEntry[] = [
      makeEntry('tools', '@elysia-ai/tools'),
      makeEntry('tools-core', '@elysia-ai/tools-core'),
      makeEntry('my-tools-extra', '@elysia-ai/my-tools-extra'),
      makeEntry('bare-tools', 'tools'),
      makeEntry('local-tools', './plugins/tools/dist/index.js'),
      makeEntry('local-tools-core', './plugins/tools-core/dist/index.js'),
    ]

    expect(
      resolveAffectedEntriesForFiles(entries, [
        'plugins/tools/src/index.ts',
        'plugins\\tools\\src\\helper.ts',
        './plugins/tools/src/extra.ts',
      ]),
    ).toEqual(['tools', 'bare-tools', 'local-tools'])

    expect(resolveAffectedEntriesForFiles(entries, ['plugins/tools-core/src/time.ts'])).toEqual([
      'tools-core',
      'local-tools-core',
    ])

    expect(
      resolveAffectedEntriesForFiles(entries, [
        'docs/plugins/tools/readme.md',
        'packages/tools/src/index.ts',
      ]),
    ).toEqual([])
  })

  it('detects service-provider entries via package.json#elysia.services.provide or kind === "service"', async () => {
    const workspaceDir = await createTempDir()

    await writePluginManifest(path.join(workspaceDir, 'plugins', 'adapter-bililive'), {
      name: '@elysia-ai/adapter-bililive',
      elysia: {
        kind: 'adapter',
        services: { provide: ['bililive'], inject: ['protocol'] },
      },
    })
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'plugin-tts'), {
      name: '@elysia-ai/plugin-tts',
      elysia: { kind: 'service' },
    })
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'tools-core'), {
      name: '@elysia-ai/tools-core',
      elysia: {
        kind: 'plugin',
        services: { inject: ['agent'] },
      },
    })
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'empty-provide'), {
      name: '@elysia-ai/empty-provide',
      elysia: {
        kind: 'extension',
        services: { provide: [] },
      },
    })
    await writePluginManifest(path.join(workspaceDir, 'node_modules', '@demo', 'node-svc'), {
      name: '@demo/node-svc',
      elysia: {
        kind: 'adapter',
        services: { provide: ['demoSvc'] },
      },
    })
    const corruptDir = path.join(workspaceDir, 'plugins', 'corrupt-pkg')
    await fs.mkdir(corruptDir, { recursive: true })
    await fs.writeFile(
      path.join(corruptDir, PACKAGE_JSON_FILENAME),
      '{ malformed json',
      UTF8_ENCODING,
    )

    const entries: readonly ConfigEntry[] = [
      makeEntry('adapter-bililive', '@elysia-ai/adapter-bililive'),
      makeEntry('local-bililive', './plugins/adapter-bililive/dist/index.js'),
      makeEntry('plugin-tts', '@elysia-ai/plugin-tts'),
      makeEntry('tools-core', '@elysia-ai/tools-core'),
      makeEntry('empty-provide', '@elysia-ai/empty-provide'),
      makeEntry('node-svc', '@demo/node-svc'),
      makeEntry('corrupt-pkg', '@elysia-ai/corrupt-pkg'),
    ]

    expect(isServiceProviderEntry(workspaceDir, entries, 'adapter-bililive')).toBe(true)
    expect(isServiceProviderEntry(workspaceDir, entries, 'local-bililive')).toBe(true)
    expect(isServiceProviderEntry(workspaceDir, entries, 'plugin-tts')).toBe(true)
    expect(isServiceProviderEntry(workspaceDir, entries, 'node-svc')).toBe(true)
    expect(isServiceProviderEntry(workspaceDir, entries, 'tools-core')).toBe(false)
    expect(isServiceProviderEntry(workspaceDir, entries, 'empty-provide')).toBe(false)
    expect(isServiceProviderEntry(workspaceDir, entries, 'corrupt-pkg')).toBe(false)
    expect(isServiceProviderEntry(workspaceDir, entries, 'unknown-entry')).toBe(false)
  })

  it('forwards monotonic hmrVersion to loader.reloadEntry and escalates service-provider edits to exit 51', async () => {
    const workspaceDir = await createTempDir()
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'demo-leaf'), {
      name: '@demo/demo-leaf',
      elysia: { kind: 'extension', services: { inject: ['agent'] } },
    })
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'shared-provider'), {
      name: '@demo/shared-provider',
      elysia: { kind: 'adapter', services: { provide: ['shared'] } },
    })
    await writePluginManifest(path.join(workspaceDir, 'plugins', 'kind-service'), {
      name: '@demo/kind-service',
      elysia: { kind: 'service' },
    })

    const entries: readonly ConfigEntry[] = [
      makeEntry('demo-leaf', '@demo/demo-leaf'),
      makeEntry('shared-provider', '@demo/shared-provider'),
      makeEntry('kind-service', '@demo/kind-service'),
    ]
    const reloadCalls: RecordedReloadCall[] = []
    const restartDecisions: DevHmrDecision[] = []
    const runtime = createMinimalDevRuntime(workspaceDir, entries, reloadCalls)

    const attachment = attachDevWatcherToWorker(runtime, {
      rootDir: workspaceDir,
      watchRoots: [],
      nodeEnv: 'development',
      onRestartRequested: (decision) => {
        restartDecisions.push(decision)
      },
    })

    try {
      const firstLeaf = await attachment.watcher.handleChangedFiles([
        'plugins/demo-leaf/src/index.ts',
      ])
      expect(firstLeaf.action).toBe(DevHmrAction.LOCAL_RELOAD)

      const secondLeaf = await attachment.watcher.handleChangedFiles([
        'plugins/demo-leaf/src/index.ts',
      ])
      expect(secondLeaf.action).toBe(DevHmrAction.LOCAL_RELOAD)
      expect(reloadCalls).toEqual([
        { id: 'demo-leaf', version: HMR_VERSION_ONE },
        { id: 'demo-leaf', version: HMR_VERSION_TWO },
      ])

      const provideRestart = await attachment.watcher.handleChangedFiles([
        'plugins/shared-provider/src/index.ts',
      ])
      expect(provideRestart.action).toBe(DevHmrAction.PROCESS_RESTART)
      expect(provideRestart.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)

      const kindRestart = await attachment.watcher.handleChangedFiles([
        'plugins/kind-service/src/index.ts',
      ])
      expect(kindRestart.action).toBe(DevHmrAction.PROCESS_RESTART)
      expect(kindRestart.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)

      expect(restartDecisions).toHaveLength(EXPECTED_PAIR_COUNT)
      expect(reloadCalls).toHaveLength(EXPECTED_PAIR_COUNT)
    } finally {
      attachment.stop()
    }
  })

  it(
    'executes updated leaf plugin code on HMR reload in a real dev worker while escalating service providers',
    async () => {
      const workspaceDir = await createTempDir()
      const markerPath = path.join(workspaceDir, 'leaf-version.txt')
      const leafDir = path.join(workspaceDir, 'plugins', 'demo-leaf')
      const leafEntryPath = path.join(leafDir, 'index.mjs')
      await writePluginManifest(leafDir, {
        name: '@demo/demo-leaf',
        type: 'module',
        elysia: { kind: 'extension' },
      })
      await fs.writeFile(leafEntryPath, buildMarkerPluginSource(markerPath, 'v1'), UTF8_ENCODING)

      const providerDir = path.join(workspaceDir, 'plugins', 'demo-provider')
      const providerEntryPath = path.join(providerDir, 'index.mjs')
      await writePluginManifest(providerDir, {
        name: '@demo/demo-provider',
        type: 'module',
        elysia: { kind: 'service', services: { provide: ['demoService'] } },
      })
      await fs.writeFile(
        providerEntryPath,
        'export default { name: "demo-provider", apply() {} }\n',
        UTF8_ENCODING,
      )

      const configPath = path.join(workspaceDir, CONFIG_FILENAME)
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            webui: { enabled: false },
            entries: [
              {
                id: 'demo-leaf',
                plugin: './plugins/demo-leaf/index.mjs',
                enabled: true,
                config: {},
              },
              {
                id: 'demo-provider',
                plugin: './plugins/demo-provider/index.mjs',
                enabled: true,
                config: {},
              },
            ],
          },
          null,
          JSON_INDENT_SPACES,
        ),
        UTF8_ENCODING,
      )

      const restartExitCodes: number[] = []
      const devHandle = await startDevWorker({
        configPath,
        rootDir: workspaceDir,
        webuiPort: EPHEMERAL_PORT,
        auditGraceMs: ZERO_GRACE_MS,
        shouldWatchConfig: false,
        logDestination: SILENT_LOG_SINK,
        devWatcherOptions: {
          rootDir: workspaceDir,
          nodeEnv: 'development',
          watchRoots: [],
          onRestartRequested: (decision) => {
            if (decision.exitCode !== undefined) {
              restartExitCodes.push(decision.exitCode)
            }
          },
        },
      })

      try {
        expect(devHandle.runtime.kernel.loggerBridge.isPrettyLogs()).toBe(true)
        expect(await fs.readFile(markerPath, UTF8_ENCODING)).toBe('v1')

        // Update leaf plugin file on disk and trigger DevWatcher HMR reload.
        await fs.writeFile(leafEntryPath, buildMarkerPluginSource(markerPath, 'v2'), UTF8_ENCODING)
        const leafDecision = await devHandle.devWatcher.watcher.handleChangedFiles([
          'plugins/demo-leaf/index.mjs',
        ])
        expect(leafDecision.action).toBe(DevHmrAction.LOCAL_RELOAD)
        expect(await fs.readFile(markerPath, UTF8_ENCODING)).toBe('v2')
        expect(restartExitCodes).toEqual([])

        // Editing the service-provider plugin must escalate immediately to exit 51.
        const providerDecision = await devHandle.devWatcher.watcher.handleChangedFiles([
          'plugins/demo-provider/index.mjs',
        ])
        expect(providerDecision.action).toBe(DevHmrAction.PROCESS_RESTART)
        expect(providerDecision.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)
        expect(restartExitCodes).toEqual([DEV_PROCESS_RESTART_EXIT_CODE])
      } finally {
        await devHandle.shutdown()
      }
    },
    SUBPROCESS_INTEGRATION_TIMEOUT_MS,
  )

  it('dynamically detects workspace restart prefixes and local plugin watch roots without hardcoding monorepo layout', async () => {
    const standaloneRoot = await createTempDir()
    await fs.mkdir(path.join(standaloneRoot, 'custom-plugin'), { recursive: true })
    await fs.mkdir(path.join(standaloneRoot, 'src'), { recursive: true })

    expect(resolveCoreRestartPrefixes(standaloneRoot)).toContain('package.json')
    expect(resolveCoreRestartPrefixes(standaloneRoot)).not.toContain('pnpm-workspace.yaml')
    expect(resolveCoreRestartPrefixes(standaloneRoot)).not.toContain('native/')

    const entries: ConfigEntry[] = [
      {
        id: 'custom-local',
        plugin: './custom-plugin/index.mjs',
        enabled: true,
        config: {},
      },
    ]
    const watchRoots = resolveExistingWatchRoots(standaloneRoot, undefined, entries)
    expect(watchRoots).toContain(path.join(standaloneRoot, 'src'))
    expect(watchRoots).toContain(path.join(standaloneRoot, 'custom-plugin'))
    expect(watchRoots).not.toContain(path.join(standaloneRoot, 'packages'))

    await fs.mkdir(path.join(standaloneRoot, 'native'), { recursive: true })
    await fs.writeFile(
      path.join(standaloneRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - plugins/*\n',
    )
    const detected = resolveCoreRestartPrefixes(standaloneRoot)
    expect(detected).toContain('pnpm-workspace.yaml')
    expect(detected).toContain('native/')
  })

  it('K08 & K09: routes custom local plugin edits with strict boundaries and escalates sub-module edits to exit 51', async () => {
    const workspaceDir = await createTempDir()
    const customEntry: ConfigEntry = makeEntry('custom-local', './my-local-plugin/index.mjs')
    const entries: readonly ConfigEntry[] = [customEntry]

    expect(resolveAffectedEntriesForFiles(entries, ['my-local-plugin/index.mjs'])).toEqual([
      'custom-local',
    ])
    expect(resolveAffectedEntriesForFiles(entries, ['my-local-plugin/sub.mjs'])).toEqual([
      'custom-local',
    ])
    expect(resolveAffectedEntriesForFiles(entries, ['./my-local-plugin/nested/util.mjs'])).toEqual([
      'custom-local',
    ])
    expect(resolveAffectedEntriesForFiles(entries, ['my-local-plugin-extra/index.mjs'])).toEqual([])
    expect(findSubModuleChangeForEntry(customEntry, ['my-local-plugin/index.mjs'])).toBeUndefined()
    expect(findSubModuleChangeForEntry(customEntry, ['my-local-plugin/sub.mjs'])).toBe(
      'my-local-plugin/sub.mjs',
    )

    const reloadCalls: RecordedReloadCall[] = []
    const restartDecisions: DevHmrDecision[] = []
    const runtime = createMinimalDevRuntime(workspaceDir, entries, reloadCalls)
    const attachment = attachDevWatcherToWorker(runtime, {
      rootDir: workspaceDir,
      watchRoots: [],
      nodeEnv: 'development',
      onRestartRequested: (decision) => {
        restartDecisions.push(decision)
      },
    })

    try {
      const entryEdit = await attachment.watcher.handleChangedFiles(['my-local-plugin/index.mjs'])
      expect(entryEdit.action).toBe(DevHmrAction.LOCAL_RELOAD)
      expect(reloadCalls).toEqual([{ id: 'custom-local', version: HMR_VERSION_ONE }])

      const subModuleEdit = await attachment.watcher.handleChangedFiles(['my-local-plugin/sub.mjs'])
      expect(subModuleEdit.action).toBe(DevHmrAction.PROCESS_RESTART)
      expect(subModuleEdit.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)
      expect(reloadCalls).toHaveLength(1)

      const mixedBatch = await attachment.watcher.handleChangedFiles([
        'my-local-plugin/index.mjs',
        'my-local-plugin/sub.mjs',
      ])
      expect(mixedBatch.action).toBe(DevHmrAction.PROCESS_RESTART)
      expect(mixedBatch.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)
      expect(reloadCalls).toHaveLength(1)
      expect(restartDecisions).toHaveLength(EXPECTED_PAIR_COUNT)
    } finally {
      attachment.stop()
    }
  })
})
