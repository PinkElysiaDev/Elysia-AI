import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { bootstrapKernel, ShutdownReason, shutdownKernel } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fetchNpmPackageDetail,
  installPluginPackage,
  NPM_MIRROR_REGISTRY,
  NPM_OFFICIAL_REGISTRY,
  parseAndValidatePluginPackageSpec,
  resetNpmMarketCaches,
  searchNpmPlugins,
  uninstallPluginPackage,
  WebuiServiceImpl,
} from '../src/index.ts'

const ADMIN_TOKEN = 'test-plugins-hub-admin-token-99887766'
const AUTH_HEADERS = {
  Host: '127.0.0.1',
  Authorization: `Bearer ${ADMIN_TOKEN}`,
  Origin: 'http://127.0.0.1',
  'Content-Type': 'application/json',
}

async function rpcCall<TResult>(
  webui: WebuiServiceImpl,
  route: string,
  body: Record<string, unknown> = {},
): Promise<{
  readonly status: number
  readonly json: {
    readonly ok: boolean
    readonly result?: TResult
    readonly error?: { readonly code: string; readonly message: string }
  }
}> {
  const response = await webui.honoApp.request(`http://127.0.0.1/api/rpc/${route}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  })
  const json = (await response.json()) as {
    readonly ok: boolean
    readonly result?: TResult
    readonly error?: { readonly code: string; readonly message: string }
  }
  return { status: response.status, json }
}

describe('Step 4: Plugins Hub RPCs, npm Market, Installer, Custom UI Host & LLM Discovery', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    resetNpmMarketCaches()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves plugins catalog/detail/CRUD, dynamic navPages, and symlink-safe /api/plugin-ui assets', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-hub-'))
    tempDirs.push(rootDir)

    // Create a local mock plugin with custom inline-esm UI inside node_modules/elysia-ai-plugin-demo
    const demoPkgDir = path.join(rootDir, 'node_modules', 'elysia-ai-plugin-demo')
    const demoUiDir = path.join(demoPkgDir, 'dist', 'ui')
    await mkdir(demoUiDir, { recursive: true })
    await writeFile(
      path.join(demoPkgDir, 'package.json'),
      JSON.stringify({
        name: 'elysia-ai-plugin-demo',
        version: '1.2.3',
        type: 'module',
        exports: { '.': './index.js' },
        elysia: {
          manifestVersion: 1,
          kind: 'extension',
          category: 'tools',
          displayName: '演示自定义前端插件',
          description: '带有 inline-esm 自定义配置页的测试插件',
          reusable: true,
          ui: {
            mode: 'hybrid',
            sandbox: 'inline-esm',
            entry: './dist/ui/config.js',
          },
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(demoPkgDir, 'index.js'),
      'export default { name: "demo", apply() {} }\n',
      'utf8',
    )
    await writeFile(
      path.join(demoUiDir, 'config.js'),
      'export default function DemoConfig() { return null }\n',
      'utf8',
    )
    await writeFile(path.join(rootDir, 'secret-outside.txt'), 'TOP-SECRET', 'utf8')
    try {
      await symlink(path.join(rootDir, 'secret-outside.txt'), path.join(demoUiDir, 'escape.js'))
    } catch {
      // Symlink creation may require elevation on some Windows setups; traversal is still tested below.
    }

    const configPath = path.join(rootDir, 'elysia.config.json')
    const secretsPath = path.join(rootDir, 'data', 'secrets.json')
    await mkdir(path.join(rootDir, 'data'), { recursive: true })
    await writeFile(
      secretsPath,
      JSON.stringify({
        version: 1,
        secrets: { 'webui.admin_token': ADMIN_TOKEN, 'openai.api_key': 'sk-live-secret-12345' },
      }),
      'utf8',
    )
    await writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          strictSecrets: true,
          entries: [
            {
              id: 'webui',
              plugin: '@elysia-ai/plugin-webui',
              enabled: true,
              required: true,
              config: { auth: { mode: 'token', adminToken: `\${secret:webui.admin_token}` } },
            },
            {
              id: 'demo-1',
              plugin: 'elysia-ai-plugin-demo',
              enabled: true,
              config: { greeting: 'hi' },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const boot = await bootstrapKernel({
      kernelOptions: { rootDir, configPath, logDestination: { write() {} } },
      configOptions: { configPath, secretsPath },
      auditGraceMs: 0,
      mountControlPlane: async (kernel) => {
        const fiber = kernel.mountRootChild('control-plane', WebuiServiceImpl, {
          rootDir,
          shouldStartServer: false,
          redactor: kernel.redactor,
        })
        await Promise.resolve(fiber)
      },
    })

    try {
      const webui = boot.kernel.root.get('webui', true) as WebuiServiceImpl

      // 1) Dynamic navPage registration appears in manifest and auto-cleans on dispose.
      const disposeNav = webui.registerNavPage({
        id: 'demo-page',
        pluginId: 'elysia-ai-plugin-demo',
        title: '演示工作台',
        icon: 'sparkles',
        order: 50,
        section: 'extensions',
        entryUrl: '/api/plugin-ui/elysia-ai-plugin-demo/config.js',
        sandbox: 'inline-esm',
      })
      expect(webui.getManifest('owner').navPages?.some((p) => p.id === 'demo-page')).toBe(true)
      disposeNav()
      expect(webui.getManifest('owner').navPages?.some((p) => p.id === 'demo-page')).toBe(false)

      // 2) plugins/catalog lists installed demo plugin + configured webui entry
      const catalogRes = await rpcCall<{
        readonly rev: number
        readonly schemaVersion: number
        readonly items: readonly { readonly packageName: string; readonly isProtected: boolean }[]
      }>(webui, 'plugins/catalog', {})
      expect(catalogRes.status).toBe(200)
      expect(catalogRes.json.ok).toBe(true)
      expect(catalogRes.json.result?.schemaVersion).toBe(2)
      const demoItem = catalogRes.json.result?.items.find(
        (item) => item.packageName === 'elysia-ai-plugin-demo',
      )
      expect(demoItem).toBeDefined()
      const webuiItem = catalogRes.json.result?.items.find(
        (item) => item.packageName === '@elysia-ai/plugin-webui',
      )
      expect(webuiItem?.isProtected).toBe(true)

      // 3) plugins/getDetail resolves customConfigEntryUrl for demo & projected Draft 2020-12 schema for webui
      const demoDetail = await rpcCall<{
        readonly customConfigEntryUrl?: string
        readonly selectedEntryId?: string
      }>(webui, 'plugins/getDetail', { pluginOrEntryId: 'demo-1' })
      expect(demoDetail.json.ok).toBe(true)
      expect(demoDetail.json.result?.selectedEntryId).toBe('demo-1')
      expect(demoDetail.json.result?.customConfigEntryUrl).toBe(
        '/api/plugin-ui/elysia-ai-plugin-demo/dist/ui/config.js',
      )

      const webuiDetail = await rpcCall<{
        readonly projectedSchema: { readonly uiGroups: readonly unknown[] } | null
      }>(webui, 'plugins/getDetail', { pluginOrEntryId: '@elysia-ai/plugin-webui' })
      expect(webuiDetail.json.ok).toBe(true)
      expect(webuiDetail.json.result?.projectedSchema?.uiGroups.length).toBeGreaterThanOrEqual(3)

      // 4) Entry CRUD: clone, update, reorder, delete, and protected disable/delete block
      const rev1 = catalogRes.json.result?.rev ?? 1
      const cloneRes = await rpcCall<{ readonly rev: number }>(webui, 'plugins/cloneEntry', {
        expectedRev: rev1,
        sourceEntryId: 'demo-1',
        newEntryId: 'demo-2',
        enabled: false,
      })
      expect(cloneRes.json.ok).toBe(true)

      const rev2 = cloneRes.json.result?.rev ?? rev1 + 1
      const updateRes = await rpcCall<{ readonly rev: number }>(webui, 'plugins/updateEntry', {
        expectedRev: rev2,
        entryId: 'demo-2',
        patch: { enabled: true, config: { greeting: 'updated' } },
      })
      expect(updateRes.json.ok).toBe(true)

      const rev3 = updateRes.json.result?.rev ?? rev2 + 1
      const protectedDisable = await rpcCall(webui, 'plugins/toggle', {
        id: 'webui',
        enabled: false,
      })
      expect(protectedDisable.status).toBe(403)

      const protectedDelete = await rpcCall(webui, 'plugins/deleteEntry', {
        expectedRev: rev3,
        entryId: 'webui',
      })
      expect(protectedDelete.json.ok).toBe(false)

      const delRes = await rpcCall<{ readonly rev: number }>(webui, 'plugins/deleteEntry', {
        expectedRev: rev3,
        entryId: 'demo-2',
      })
      expect(delRes.json.ok).toBe(true)

      // 5) /api/plugin-ui/:pluginId/* requires auth, serves valid ESM, rejects traversal & symlink escapes
      const unauthAsset = await webui.honoApp.request(
        'http://127.0.0.1/api/plugin-ui/elysia-ai-plugin-demo/dist/ui/config.js',
        { headers: { Host: '127.0.0.1' } },
      )
      expect(unauthAsset.status).toBe(401)

      const okAsset = await webui.honoApp.request(
        'http://127.0.0.1/api/plugin-ui/elysia-ai-plugin-demo/dist/ui/config.js',
        { headers: { Host: '127.0.0.1', Authorization: `Bearer ${ADMIN_TOKEN}` } },
      )
      expect(okAsset.status).toBe(200)
      expect(okAsset.headers.get('content-type')).toContain('text/javascript')
      expect(await okAsset.text()).toContain('DemoConfig')

      const traversalAsset = await webui.honoApp.request(
        'http://127.0.0.1/api/plugin-ui/elysia-ai-plugin-demo/..%2F..%2Fpackage.json',
        { headers: { Host: '127.0.0.1', Authorization: `Bearer ${ADMIN_TOKEN}` } },
      )
      expect(traversalAsset.status).toBe(404)

      const symlinkAsset = await webui.honoApp.request(
        'http://127.0.0.1/api/plugin-ui/elysia-ai-plugin-demo/dist/ui/escape.js',
        { headers: { Host: '127.0.0.1', Authorization: `Bearer ${ADMIN_TOKEN}` } },
      )
      expect(symlinkAsset.status).toBe(404)

      // 6) llm/listModels & llm/discoverModels (with ${secret:*} resolution and matrix discovery!)
      const mockServer = http.createServer((req, res) => {
        if (
          req.url === '/v1/models' &&
          req.headers.authorization === 'Bearer sk-live-secret-12345'
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              data: [
                { id: 'deepseek-chat', owned_by: 'deepseek' },
                { id: 'deepseek-reasoner', owned_by: 'deepseek' },
              ],
            }),
          )
          return
        }
        if (req.url === '/v1/models' && req.headers['x-api-key'] === 'sk-ant-matrix-key') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
              has_more: false,
            }),
          )
          return
        }
        if (req.url?.startsWith('/v1beta/models')) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'gemini probe failed' } }))
          return
        }
        res.writeHead(401)
        res.end('unauthorized')
      })
      await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
      try {
        const addr = mockServer.address() as { readonly port: number }
        const discoverBaseUrl = `http://127.0.0.1:${String(addr.port)}`
        const discoverRes = await rpcCall<{
          readonly items: readonly { readonly id: string }[]
        }>(webui, 'llm/discoverModels', {
          protocol: 'openai-compatible',
          baseUrl: `${discoverBaseUrl}/v1`,
          apiKey: `\${secret:openai.api_key}`,
        })
        expect(discoverRes.json.ok).toBe(true)
        expect(discoverRes.json.result?.items.map((m) => m.id)).toEqual([
          'deepseek-chat',
          'deepseek-reasoner',
        ])

        // Matrix discovery across 2 working protocols (masked secret + direct key) + 1 failing endpoint.
        const matrixRes = await rpcCall<{
          readonly ok: boolean
          readonly items: readonly { readonly id: string; readonly protocol?: string }[]
          readonly models: readonly { readonly id: string; readonly protocol?: string }[]
          readonly warnings?: readonly {
            readonly endpointUrl: string
            readonly protocolId?: string
            readonly status?: number
            readonly error: string
          }[]
        }>(webui, 'llm/discoverModels', {
          baseUrl: discoverBaseUrl,
          protocols: [
            { id: 'openai-chat-completions', enabled: true },
            { id: 'anthropic-messages', enabled: true },
            { id: 'google-generate-content', enabled: true },
          ],
          keys: [
            {
              key: { masked: true, source: 'secret', ref: 'openai.api_key', value: '***' },
              enabled: true,
              protocols: ['openai-chat-completions'],
            },
            {
              key: 'sk-ant-matrix-key',
              enabled: true,
              protocols: ['anthropic-messages'],
            },
            {
              key: 'sk-gemini-matrix-key',
              enabled: true,
              protocols: ['google-generate-content'],
            },
          ],
        })
        expect(matrixRes.json.ok).toBe(true)
        expect(matrixRes.json.result?.ok).toBe(true)
        const discoveredModels = matrixRes.json.result?.models ?? []
        expect(discoveredModels).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 'deepseek-chat',
              protocol: expect.stringMatching(/^openai-chat/),
            }),
            expect.objectContaining({
              id: 'claude-sonnet-4-5',
              protocol: 'anthropic-messages',
            }),
          ]),
        )
        const warnings = matrixRes.json.result?.warnings ?? []
        expect(warnings.length).toBeGreaterThanOrEqual(1)
        expect(warnings.some((warning) => warning.status === 500)).toBe(true)
      } finally {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()))
      }

      const listModelsRes = await rpcCall<{
        readonly defaultModel: string
        readonly items: readonly unknown[]
      }>(webui, 'llm/listModels', {})
      expect(listModelsRes.json.ok).toBe(true)
      expect(listModelsRes.json.result?.items).toEqual([])
    } finally {
      await shutdownKernel(boot.kernel, { reason: ShutdownReason.MANUAL })
    }
  })

  it('searches npm plugins with naming filter, fetches packument details, and rolls back package.json on failed install', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-market-'))
    tempDirs.push(rootDir)

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/-/ping')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.includes('/-/v1/search')) {
        return new Response(
          JSON.stringify({
            objects: [
              {
                package: {
                  name: '@elysia-ai/plugin-llm',
                  version: '0.2.0',
                  description: 'Unified protocol-centric LLM provider',
                  keywords: ['elysia-ai', 'llm'],
                },
              },
              {
                package: {
                  name: 'elysia-ai-plugin-weather',
                  version: '1.0.0',
                  description: 'Community weather tool plugin',
                  keywords: ['weather', 'tool'],
                },
              },
              {
                package: {
                  name: 'unrelated-npm-package',
                  version: '9.9.9',
                  description: 'Should be filtered out',
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/elysia-ai-plugin-weather')) {
        return new Response(
          JSON.stringify({
            name: 'elysia-ai-plugin-weather',
            'dist-tags': { latest: '1.0.0' },
            readme: '# Weather Plugin',
            versions: {
              '1.0.0': {
                description: 'Community weather tool plugin',
                license: 'Apache-2.0',
              },
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const searchResult = await searchNpmPlugins({
      query: 'weather',
      registryOverride: NPM_MIRROR_REGISTRY,
      fetchFn: mockFetch,
    })
    expect(searchResult.registry).toBe(NPM_MIRROR_REGISTRY)
    expect(searchResult.items.map((item) => item.packageName)).toEqual(['elysia-ai-plugin-weather'])

    const allResult = await searchNpmPlugins({
      registryOverride: NPM_OFFICIAL_REGISTRY,
      fetchFn: mockFetch,
    })
    expect(allResult.items.map((item) => item.packageName)).toEqual([
      '@elysia-ai/plugin-llm',
      'elysia-ai-plugin-weather',
    ])
    expect(allResult.items[0]?.isOfficial).toBe(true)

    const detailRes = await fetchNpmPackageDetail('elysia-ai-plugin-weather', {
      registryOverride: NPM_OFFICIAL_REGISTRY,
      fetchFn: mockFetch,
    })
    expect(detailRes.detail.latestVersion).toBe('1.0.0')
    expect(detailRes.detail.readmeExcerpt).toContain('# Weather Plugin')

    // Validation rejects shell injection & non-elysia package names
    expect(() => parseAndValidatePluginPackageSpec('lodash')).toThrow()
    expect(() => parseAndValidatePluginPackageSpec('elysia-ai-plugin-foo; rm -rf /')).toThrow()
    expect(parseAndValidatePluginPackageSpec('@elysia-ai/plugin-tts@0.1.0').packageName).toBe(
      '@elysia-ai/plugin-tts',
    )

    // Protected core plugin uninstall is rejected with 403
    await expect(uninstallPluginPackage('@elysia-ai/plugin-webui', { rootDir })).rejects.toThrow(
      /受保护/,
    )

    // Failed install rolls back package.json and streams logs
    const originalPkgJson = `${JSON.stringify({ name: 'demo-app', dependencies: {} }, null, 2)}\n`
    await writeFile(path.join(rootDir, 'package.json'), originalPkgJson, 'utf8')
    const logs: string[] = []
    await expect(
      installPluginPackage('elysia-ai-plugin-weather', {
        rootDir,
        registryOverride: NPM_OFFICIAL_REGISTRY,
        onLog: (event) => logs.push(event.line),
        commandRunner: async ({ cwd, onLine }) => {
          await writeFile(path.join(cwd, 'package.json'), '{"corrupted":true}', 'utf8')
          onLine('stderr', 'ERR_PNPM_FETCH_404')
          return { exitCode: 1 }
        },
      }),
    ).rejects.toThrow(/已回滚/)

    expect(await readFile(path.join(rootDir, 'package.json'), 'utf8')).toBe(originalPkgJson)
    expect(logs.some((line) => line.includes('ERR_PNPM_FETCH_404'))).toBe(true)
  })
})
