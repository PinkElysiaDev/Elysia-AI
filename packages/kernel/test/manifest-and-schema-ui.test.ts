import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ConfigServiceImpl,
  createKernel,
  definePlugin,
  evaluateUiCondition,
  expandPluginShorthandCandidates,
  FiberStatus,
  HotReloadLevel,
  isElysiaPluginPackageName,
  isOfficialPluginPackageName,
  isProtectedPluginPackage,
  type KernelHandle,
  LoaderServiceImpl,
  PluginBootStage,
  PluginCategory,
  PluginKind,
  PluginUiMode,
  parseElysiaPluginManifest,
  projectPluginConfigSchema,
  RootChildGroup,
  ShutdownReason,
  scanInstalledPlugins,
  UiWidgetKind,
  validatePluginConfigWithSchema,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-manifest-ui-'
const UTF8_ENCODING = 'utf8'
const SILENT_LOG_SINK = { write: (): void => {} }
const STATUS_DEBOUNCE_ZERO = 0
const SAMPLE_SVG_CONTENT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>'

const tempDirs: string[] = []
const activeKernels: KernelHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    await activeKernels.pop()?.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  tempDirs.push(dir)
  return dir
}

describe('ElysiaPluginManifest, naming helpers, and UI condition DSL', () => {
  it('classifies official @elysia-ai/plugin-* and community elysia-ai-plugin-* package names and expands shorthands', () => {
    expect(isOfficialPluginPackageName('@elysia-ai/plugin-webui')).toBe(true)
    expect(isOfficialPluginPackageName('@elysia-ai/plugin-llm')).toBe(true)
    expect(isOfficialPluginPackageName('elysia-ai-plugin-weather')).toBe(false)

    expect(isElysiaPluginPackageName('@elysia-ai/plugin-memory')).toBe(true)
    expect(isElysiaPluginPackageName('elysia-ai-plugin-weather')).toBe(true)
    expect(isElysiaPluginPackageName('@acme/elysia-ai-plugin-notion')).toBe(true)
    expect(isElysiaPluginPackageName('@elysia-ai/kernel')).toBe(false)
    expect(isElysiaPluginPackageName('lodash')).toBe(false)

    expect(expandPluginShorthandCandidates('memory')).toEqual([
      '@elysia-ai/plugin-memory',
      'elysia-ai-plugin-memory',
      'memory',
    ])
    expect(expandPluginShorthandCandidates('@elysia-ai/plugin-memory')).toEqual([
      '@elysia-ai/plugin-memory',
    ])
    expect(expandPluginShorthandCandidates('elysia-ai-plugin-weather')).toEqual([
      'elysia-ai-plugin-weather',
    ])

    expect(isProtectedPluginPackage('@elysia-ai/plugin-webui')).toBe(true)
    expect(isProtectedPluginPackage('@elysia-ai/plugin-database')).toBe(true)
    expect(isProtectedPluginPackage('@elysia-ai/plugin-runtime')).toBe(true)
    expect(isProtectedPluginPackage('elysia-ai-plugin-weather')).toBe(false)
    expect(isProtectedPluginPackage('elysia-ai-plugin-guard', { protected: true })).toBe(true)
  })

  it('normalizes package.json#elysia manifests including category aliases and ui metadata', () => {
    const parsed = parseElysiaPluginManifest({
      name: '@elysia-ai/plugin-llm',
      version: '0.2.0',
      description: 'Unified protocol-centric LLM source fallback description',
      elysia: {
        manifestVersion: 1,
        kind: 'provider',
        category: 'llm',
        displayName: '统一多协议大模型源',
        reusable: true,
        services: { inject: ['llm'], optional: ['webui'] },
        ui: {
          mode: 'hybrid',
          entry: './dist/client/index.js',
          surfaces: { configPage: true },
        },
      },
    })
    expect(parsed).not.toBeNull()
    expect(parsed?.kind).toBe(PluginKind.PROVIDER)
    expect(parsed?.category).toBe(PluginCategory.LLM)
    expect(parsed?.reusable).toBe(true)
    expect(parsed?.bootStage).toBe(PluginBootStage.BUSINESS)
    expect(parsed?.ui.mode).toBe(PluginUiMode.HYBRID)
    expect(parsed?.ui.surfaces?.configPage).toBe(true)

    // Non-plugin package without `elysia` field returns null.
    expect(parseElysiaPluginManifest({ name: 'zod', version: '4.6.7' })).toBeNull()
  })

  it('evaluates nested UiConditionExpr rules safely with relative paths and ReDoS guard', () => {
    const draft = {
      mode: 'forward-ws',
      port: 3001,
      auth: { mode: 'token', secret: 'abc-123' },
      tags: ['alpha'],
    }
    expect(evaluateUiCondition({ field: 'mode', eq: 'forward-ws' }, draft)).toBe(true)
    expect(evaluateUiCondition({ field: 'mode', in: ['http', 'reverse-ws'] }, draft)).toBe(false)
    expect(evaluateUiCondition({ field: 'port', gte: 1024, lte: 65535 }, draft)).toBe(true)
    expect(
      evaluateUiCondition(
        {
          all: [
            { field: '../mode', eq: 'forward-ws' },
            { field: 'mode', eq: 'token' },
            { not: { field: 'secret', empty: true } },
          ],
        },
        draft,
        ['auth'],
      ),
    ).toBe(true)
    expect(evaluateUiCondition({ field: 'auth.secret', matches: '^[a-z]+-\\d+$' }, draft)).toBe(
      true,
    )
    // ReDoS-prone nested quantifier fails closed (false).
    expect(evaluateUiCondition({ field: 'auth.secret', matches: '(a+)+$' }, draft)).toBe(false)
  })
})

describe('Code-free LocalPluginScanner, SchemaProjector, and LoaderService introspection', () => {
  it('scans @elysia-ai/plugin-* and elysia-ai-plugin-* packages without executing JS and resolves icons', async () => {
    const rootDir = await createTempDir()
    const officialDir = path.join(rootDir, 'node_modules', '@elysia-ai', 'plugin-demo')
    const communityDir = path.join(rootDir, 'node_modules', 'elysia-ai-plugin-hello')
    const scopedCommunityDir = path.join(rootDir, 'node_modules', '@acme', 'elysia-ai-plugin-sync')
    await fs.mkdir(officialDir, { recursive: true })
    await fs.mkdir(communityDir, { recursive: true })
    await fs.mkdir(scopedCommunityDir, { recursive: true })

    await fs.writeFile(path.join(officialDir, 'icon.svg'), SAMPLE_SVG_CONTENT, UTF8_ENCODING)
    await fs.writeFile(
      path.join(officialDir, 'index.mjs'),
      'throw new Error("MUST NOT BE EXECUTED DURING SCAN")\n',
      UTF8_ENCODING,
    )
    await fs.writeFile(
      path.join(officialDir, 'package.json'),
      JSON.stringify({
        name: '@elysia-ai/plugin-demo',
        version: '1.0.0',
        type: 'module',
        main: './index.mjs',
        elysia: {
          manifestVersion: 1,
          kind: 'tool',
          category: 'tools',
          displayName: '示例官方工具',
          description: '官方工具简介',
          icon: './icon.svg',
        },
      }),
      UTF8_ENCODING,
    )
    await fs.writeFile(
      path.join(communityDir, 'package.json'),
      JSON.stringify({
        name: 'elysia-ai-plugin-hello',
        version: '0.3.0',
        description: '社区插件',
      }),
      UTF8_ENCODING,
    )
    await fs.writeFile(
      path.join(scopedCommunityDir, 'package.json'),
      JSON.stringify({
        name: '@acme/elysia-ai-plugin-sync',
        version: '0.1.0',
        elysia: {
          manifestVersion: 1,
          category: 'adapter',
          displayName: 'Acme 同步插件',
        },
      }),
      UTF8_ENCODING,
    )

    const discovered = await scanInstalledPlugins({ rootDir })
    expect(discovered.map((item) => item.packageName)).toEqual([
      '@acme/elysia-ai-plugin-sync',
      '@elysia-ai/plugin-demo',
      'elysia-ai-plugin-hello',
    ])
    const official = discovered.find((item) => item.packageName === '@elysia-ai/plugin-demo')
    expect(official?.isOfficial).toBe(true)
    expect(official?.manifest.category).toBe(PluginCategory.TOOLS)
    expect(official?.iconDataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
  })

  it('projects Zod v4 Config schema with io:input, secretPaths, reloadTiers, uiGroups/Actions/Presets, and validates input', () => {
    const DemoConfigSchema = z
      .object({
        mode: z.enum(['ws', 'http']).default('ws').meta({
          title: '模式',
          widget: UiWidgetKind.SEGMENTED,
          reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
        }),
        apiKey: z.string().min(1).optional().meta({
          title: 'API Key',
          secret: true,
          reloadTier: HotReloadLevel.L0_HOT_READ,
        }),
        timeoutMs: z.number().int().min(100).default(5000).meta({
          title: '超时时间',
          unit: 'ms',
          reloadTier: HotReloadLevel.L0_HOT_READ,
        }),
      })
      .strict()
      .meta({
        uiGroups: [{ id: 'conn', title: '连接配置' }],
        uiActions: [{ id: 'test', label: '测试连接', rpc: 'demo/ping' }],
        uiPresets: [{ id: 'local', label: '本地默认', values: { mode: 'http', timeoutMs: 3000 } }],
      })

    const projected = projectPluginConfigSchema(DemoConfigSchema)
    expect(projected.secretPaths).toEqual(['/apiKey'])
    expect(projected.reloadTiers['/mode']).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(projected.reloadTiers['/timeoutMs']).toBe(HotReloadLevel.L0_HOT_READ)
    expect(projected.uiGroups).toHaveLength(1)
    expect(projected.uiActions[0]?.rpc).toBe('demo/ping')
    expect(projected.uiPresets[0]?.id).toBe('local')
    // io: 'input' keeps defaulted fields optional rather than forcing them into required[].
    const required = (projected.jsonSchema.required as string[] | undefined) ?? []
    expect(required).not.toContain('mode')
    expect(required).not.toContain('timeoutMs')

    const validIssues = validatePluginConfigWithSchema(DemoConfigSchema, { mode: 'http' })
    expect(validIssues).toEqual([])
    const invalidIssues = validatePluginConfigWithSchema(
      DemoConfigSchema,
      { mode: 'grpc', timeoutMs: 10 },
      '/entries/0/config',
    )
    expect(invalidIssues.length).toBe(2)
    expect(invalidIssues[0]?.jsonPointer).toBe('/entries/0/config/mode')
  })

  it('supports LoaderService staged reconcile, schema inspection, and L0 reactive in-place updates without fiber teardown', async () => {
    const rootDir = await createTempDir()
    const configPath = path.join(rootDir, 'elysia.config.json')
    await fs.writeFile(configPath, '{"schemaVersion": 1}\n', UTF8_ENCODING)

    const ReactiveConfigSchema = z
      .object({
        greeting: z.string().default('hi').meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
        endpoint: z.string().default('http://127.0.0.1:8080').meta({
          reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
        }),
      })
      .strict()

    let mountCount = 0
    const reactiveUpdates: string[] = []
    const reactivePlugin = Object.assign(
      definePlugin({
        name: 'reactive-demo',
        Config: ReactiveConfigSchema,
        apply(_ctx, cfg) {
          mountCount += 1
          reactiveUpdates.push(`mount:${cfg.greeting}`)
        },
      }),
      {
        onConfigUpdate(nextCfg: z.infer<typeof ReactiveConfigSchema>) {
          reactiveUpdates.push(`l0:${nextCfg.greeting}`)
        },
      },
    )

    const kernel = createKernel({ rootDir, logDestination: SILENT_LOG_SINK })
    activeKernels.push(kernel)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, { configPath }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir,
        statusDebounceMs: STATUS_DEBOUNCE_ZERO,
        moduleImporter: async () => ({ default: reactivePlugin }),
      }),
    )

    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    await loader.reconcileStage(
      [
        {
          id: 'reactive-1',
          plugin: '@elysia-ai/plugin-reactive-demo',
          enabled: true,
          required: false,
          config: { greeting: 'hello' },
        },
      ],
      PluginBootStage.BUSINESS,
    )
    expect(loader.getEntryStatus('reactive-1')?.status).toBe(FiberStatus.ACTIVE)
    expect(mountCount).toBe(1)

    // Updating only an L0 field invokes onConfigUpdate in-place with zero remount.
    await loader.reconcile([
      {
        id: 'reactive-1',
        plugin: '@elysia-ai/plugin-reactive-demo',
        enabled: true,
        required: false,
        config: { greeting: 'elysia' },
      },
    ])
    expect(mountCount).toBe(1)
    expect(reactiveUpdates).toEqual(['mount:hello', 'l0:elysia'])

    // Inspect schema directly through LoaderService.
    const projected = await loader.inspectPluginSchema('@elysia-ai/plugin-reactive-demo')
    expect(projected?.reloadTiers['/greeting']).toBe(HotReloadLevel.L0_HOT_READ)
    expect(
      await loader.validateEntryConfig('@elysia-ai/plugin-reactive-demo', { unknownKey: 1 }),
    ).toHaveLength(1)

    await loader.disposeEntriesByStage(PluginBootStage.BUSINESS)
    expect(loader.getEntryStatus('reactive-1')).toBeUndefined()
  })
})
