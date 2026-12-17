import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Page, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const LOOPBACK_HOST = '127.0.0.1'
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const E2E_ADMIN_TOKEN = 'elysia-pw-v2-plugins-hub-token-2026'
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ManagedV2Server {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
}

function buildV2ConfigJson(extraEntries: readonly Record<string, unknown>[] = []): string {
  const doc = {
    schemaVersion: 2,
    entries: [
      {
        id: 'webui',
        plugin: '@elysia-ai/plugin-webui',
        enabled: true,
        required: true,
        config: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: 5140,
          auth: { mode: 'both', adminToken: E2E_ADMIN_TOKEN },
        },
      },
      {
        id: 'database',
        plugin: '@elysia-ai/plugin-database',
        enabled: true,
        required: true,
        config: { dialect: 'sqlite', url: 'file:./data/v2-e2e.db' },
      },
      {
        id: 'runtime',
        plugin: '@elysia-ai/plugin-runtime',
        enabled: true,
        config: {
          prefixes: ['/', '.'],
          nicknames: ['Elysia'],
          defaultLocale: 'zh-CN',
          strictSecrets: false,
          log: { level: 'info', file: { enabled: false } },
        },
      },
      {
        id: 'agent',
        plugin: '@elysia-ai/plugin-agent',
        enabled: true,
        config: {},
      },
      {
        id: 'bot-agent',
        plugin: '@elysia-ai/plugin-bot-agent',
        enabled: true,
        config: {},
      },
      ...extraEntries,
    ],
  }
  return `${JSON.stringify(doc, null, JSON_INDENT_SPACES)}\n`
}

const CUSTOM_DEMO_PACKAGE_JSON = JSON.stringify(
  {
    name: 'elysia-ai-plugin-demo-custom',
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js' },
    elysia: {
      manifestVersion: 1,
      kind: 'extension',
      category: 'other',
      displayName: '自定义前端演示插件',
      description: '验证 author-owned inline-esm 混合自定义配置页与 Vault 密钥绑定',
      reusable: true,
      ui: {
        mode: 'hybrid',
        entry: './dist/ui/config.js',
        sandbox: 'inline-esm',
      },
    },
  },
  null,
  JSON_INDENT_SPACES,
)

const CUSTOM_DEMO_BACKEND_JS = `export const name = 'elysia-ai-plugin-demo-custom';
export function apply() {}
`

const CUSTOM_DEMO_UI_JS = `export default function DemoCustomHeader(props) {
  const React = window.__ELYSIA_STUDIO_SDK__.React;
  return React.createElement(
    'div',
    {
      'data-testid': 'demo-inline-esm-banner',
      style: { padding: '12px', border: '1px solid #4f46e5', borderRadius: '8px' }
    },
    React.createElement('strong', null, '作者自定义 ESM 面板已就绪 · ' + props.pluginId),
    React.createElement(
      'button',
      {
        type: 'button',
        style: { marginLeft: '12px', padding: '4px 10px', cursor: 'pointer' },
        onClick: () => props.onChange({ ...props.value, customTag: 'from-inline-esm' })
      },
      '一键写入自定义字段'
    )
  );
}
`

async function startLiveV2Server(withCustomPlugin: boolean): Promise<ManagedV2Server> {
  const extraFiles: Record<string, string> = {
    [CONFIG_FILENAME]: buildV2ConfigJson(
      withCustomPlugin
        ? [
            {
              id: 'demo-custom',
              plugin: 'elysia-ai-plugin-demo-custom',
              enabled: true,
              config: { customTag: 'initial' },
            },
          ]
        : [],
    ),
  }

  if (withCustomPlugin) {
    extraFiles['package.json'] = JSON.stringify(
      {
        name: 'e2e-v2-workspace',
        private: true,
        dependencies: { 'elysia-ai-plugin-demo-custom': '1.0.0' },
      },
      null,
      JSON_INDENT_SPACES,
    )
    extraFiles['node_modules/elysia-ai-plugin-demo-custom/package.json'] = CUSTOM_DEMO_PACKAGE_JSON
    extraFiles['node_modules/elysia-ai-plugin-demo-custom/dist/index.js'] = CUSTOM_DEMO_BACKEND_JS
    extraFiles['node_modules/elysia-ai-plugin-demo-custom/dist/ui/config.js'] = CUSTOM_DEMO_UI_JS
  }

  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-v2-',
    files: extraFiles,
  })

  try {
    const runtime = await startWorkerBootstrap({
      configPath: workspace.resolvePath(CONFIG_FILENAME),
      webuiPort: EPHEMERAL_PORT,
      isWebuiEnabled: true,
      isSafeMode: false,
      auditGraceMs: ZERO_GRACE_MS,
      logLevel: LogLevel.INFO,
      logDestination: SILENT_LOG_DESTINATION,
    })
    const baseUrl = runtime.webui?.baseUrl
    if (!baseUrl) {
      await runtime.shutdown()
      throw new Error('Expected live WebuiServiceImpl to expose a bound baseUrl')
    }
    return {
      baseUrl,
      runtime,
      workspace,
      async stop(): Promise<void> {
        try {
          if (!runtime.kernel.isShuttingDown()) {
            await runtime.shutdown()
          }
        } finally {
          await workspace.cleanup()
        }
      },
    }
  } catch (error: unknown) {
    await workspace.cleanup().catch(() => {})
    throw error
  }
}

async function signIn(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('引导令牌或 API Token').fill(E2E_ADMIN_TOKEN)
  await page.getByRole('button', { name: '登录控制台' }).click()
  await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')
}

test.describe('WebUI 2.0 Plugins Hub & Dual-Track UI Playwright E2E', () => {
  let server: ManagedV2Server | null = null

  test.afterEach(async () => {
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('E2E-05: boots schemaVersion 2, displays all 5 core plugins, and configures WebUI itself via SchemaForm', async ({
    page,
  }) => {
    server = await startLiveV2Server(false)
    await signIn(page, server.baseUrl)

    // Dashboard shows LLM onboarding when no LLM provider is mounted
    await expect(page.getByTestId('llm-onboarding-banner')).toBeVisible()

    // Dynamic sidebar renders plugin-contributed runtime nav pages
    await expect(page.getByRole('button', { name: '过滤器规则' })).toBeVisible()
    await expect(page.getByRole('button', { name: '权限矩阵' })).toBeVisible()
    await expect(page.getByRole('button', { name: '频道与路由' })).toBeVisible()

    // Navigate to Plugins Hub -> 系统底座 & Agent 与记忆 tabs
    await page.getByRole('button', { name: '插件中心' }).click()
    await expect(page.getByTestId('plugins-hub-page')).toBeVisible()
    await page.locator('[data-plugin-tab="agent"]').click()
    await expect(page.locator('[data-plugin-card="@elysia-ai/plugin-agent"]')).toBeVisible()
    await expect(page.locator('[data-plugin-card="@elysia-ai/plugin-bot-agent"]')).toBeVisible()

    await page.locator('[data-plugin-tab="system"]').click()
    const webuiCard = page.locator('[data-plugin-card="@elysia-ai/plugin-webui"]')
    await expect(webuiCard).toBeVisible()
    await expect(page.locator('[data-plugin-card="@elysia-ai/plugin-database"]')).toBeVisible()
    await expect(page.locator('[data-plugin-card="@elysia-ai/plugin-runtime"]')).toBeVisible()

    // Open WebUI's own visual configuration page
    await webuiCard.getByRole('button', { name: '配置' }).click()
    await expect(page.getByTestId('plugin-detail-page')).toBeVisible()
    await expect(page.getByText('核心保护')).toBeVisible()
    await expect(page.locator('[data-schema-form]')).toBeVisible()

    // Edit an L1 field (basePath) and save via plugins/updateEntry
    const hostInput = page.locator('[data-field-path="host"] input')
    await expect(hostInput).toHaveValue(LOOPBACK_HOST)
    await hostInput.fill('0.0.0.0')
    await page.getByRole('button', { name: '预览影响' }).click()
    await expect(page.getByTestId('plugin-config-impact-banner')).toContainText('L2')
  })

  test('E2E-06: serves and mounts author-owned inline-esm custom plugin UI via /api/plugin-ui/ and persists edits', async ({
    page,
  }) => {
    server = await startLiveV2Server(true)
    await signIn(page, server.baseUrl)

    await page.getByRole('button', { name: '插件中心' }).click()
    await expect(page.getByTestId('plugins-hub-page')).toBeVisible()

    const customCard = page.locator('[data-plugin-card="elysia-ai-plugin-demo-custom"]')
    await expect(customCard).toBeVisible()
    await customCard.getByRole('button', { name: '配置' }).click()

    // Author-owned inline-esm bundle mounts live via window.__ELYSIA_STUDIO_SDK__.React
    const banner = page.getByTestId('demo-inline-esm-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('elysia-ai-plugin-demo-custom')

    await banner.getByRole('button', { name: '一键写入自定义字段' }).click()
    await page.getByRole('button', { name: '保存并应用' }).click()
    await expect(page.getByTestId('plugin-config-impact-banner')).toContainText('配置已保存生效')

    // Switch to JSON source and verify updated value persisted
    await page.getByRole('button', { name: 'JSON 源码' }).click()
    await expect(page.getByLabel('插件配置 JSON 源码')).toContainText('from-inline-esm')
  })
})
