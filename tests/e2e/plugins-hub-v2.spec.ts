import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Page, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const LOOPBACK_HOST = '127.0.0.1'
const WILDCARD_BIND_HOST = '0.0.0.0'
const DEFAULT_WEBUI_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const E2E_ADMIN_TOKEN = 'elysia-pw-v2-plugins-hub-token-2026'
const PLUGIN_WEBUI = '@elysia-ai/plugin-webui'
const PLUGIN_DATABASE = '@elysia-ai/plugin-database'
const PLUGIN_RUNTIME = '@elysia-ai/plugin-runtime'
const PLUGIN_AGENT = '@elysia-ai/plugin-agent'
const PLUGIN_BOT_AGENT = '@elysia-ai/plugin-bot-agent'
const DEMO_CUSTOM_PLUGIN = 'elysia-ai-plugin-demo-custom'
const DEMO_CUSTOM_ENTRY_ID = 'demo-custom'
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
  const configDocument = {
    schemaVersion: 2,
    entries: [
      {
        id: 'webui',
        plugin: PLUGIN_WEBUI,
        enabled: true,
        required: true,
        config: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: DEFAULT_WEBUI_PORT,
          auth: { mode: 'both', adminToken: E2E_ADMIN_TOKEN },
        },
      },
      {
        id: 'database',
        plugin: PLUGIN_DATABASE,
        enabled: true,
        required: true,
        config: { dialect: 'sqlite', url: 'file:./data/v2-e2e.db' },
      },
      {
        id: 'runtime',
        plugin: PLUGIN_RUNTIME,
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
        plugin: PLUGIN_AGENT,
        enabled: true,
        config: {},
      },
      {
        id: 'bot-agent',
        plugin: PLUGIN_BOT_AGENT,
        enabled: true,
        config: {},
      },
      ...extraEntries,
    ],
  }
  return `${JSON.stringify(configDocument, null, JSON_INDENT_SPACES)}\n`
}

const CUSTOM_DEMO_PACKAGE_JSON = JSON.stringify(
  {
    name: DEMO_CUSTOM_PLUGIN,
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

const CUSTOM_DEMO_BACKEND_JS = `export const name = '${DEMO_CUSTOM_PLUGIN}';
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

function buildV2WorkspaceFiles(shouldIncludeCustomPlugin: boolean): Record<string, string> {
  const customEntries = shouldIncludeCustomPlugin
    ? [
        {
          id: DEMO_CUSTOM_ENTRY_ID,
          plugin: DEMO_CUSTOM_PLUGIN,
          enabled: true,
          config: { customTag: 'initial' },
        },
      ]
    : []
  const workspaceFiles: Record<string, string> = {
    [CONFIG_FILENAME]: buildV2ConfigJson(customEntries),
  }

  if (!shouldIncludeCustomPlugin) return workspaceFiles

  workspaceFiles['package.json'] = JSON.stringify(
    {
      name: 'e2e-v2-workspace',
      private: true,
      dependencies: { [DEMO_CUSTOM_PLUGIN]: '1.0.0' },
    },
    null,
    JSON_INDENT_SPACES,
  )
  workspaceFiles[`node_modules/${DEMO_CUSTOM_PLUGIN}/package.json`] = CUSTOM_DEMO_PACKAGE_JSON
  workspaceFiles[`node_modules/${DEMO_CUSTOM_PLUGIN}/dist/index.js`] = CUSTOM_DEMO_BACKEND_JS
  workspaceFiles[`node_modules/${DEMO_CUSTOM_PLUGIN}/dist/ui/config.js`] = CUSTOM_DEMO_UI_JS
  return workspaceFiles
}

async function startLiveV2Server(shouldIncludeCustomPlugin: boolean): Promise<ManagedV2Server> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-v2-',
    files: buildV2WorkspaceFiles(shouldIncludeCustomPlugin),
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
  await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute('data-status', 'connected')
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

    await expect(page.getByTestId('llm-onboarding-banner')).toBeVisible()

    await expect(page.getByRole('button', { name: '过滤器规则' })).toBeVisible()
    await expect(page.getByRole('button', { name: '权限矩阵' })).toBeVisible()
    await expect(page.getByRole('button', { name: '频道与路由' })).toBeVisible()

    await page.getByRole('button', { name: '插件中心', exact: true }).click()
    await expect(page.getByTestId('plugins-hub-page')).toBeVisible()
    await page.locator('[data-plugin-tab="agent"]').click()
    await expect(page.locator(`[data-plugin-card="${PLUGIN_AGENT}"]`)).toBeVisible()
    await expect(page.locator(`[data-plugin-card="${PLUGIN_BOT_AGENT}"]`)).toBeVisible()

    await page.locator('[data-plugin-tab="system"]').click()
    const webuiCard = page.locator(`[data-plugin-card="${PLUGIN_WEBUI}"]`)
    await expect(webuiCard).toBeVisible()
    await expect(page.locator(`[data-plugin-card="${PLUGIN_DATABASE}"]`)).toBeVisible()
    await expect(page.locator(`[data-plugin-card="${PLUGIN_RUNTIME}"]`)).toBeVisible()

    await webuiCard.getByRole('button', { name: '配置' }).click()
    await expect(page.getByTestId('plugin-detail-page')).toBeVisible()
    await expect(page.getByText('运行中')).toBeVisible()
    await expect(page.locator('[data-schema-form]')).toBeVisible()

    const hostInput = page.locator('[data-field-path="host"] input')
    await expect(hostInput).toHaveValue(LOOPBACK_HOST)
    await hostInput.fill(WILDCARD_BIND_HOST)
    await page.getByRole('button', { name: '预览影响' }).click()
    await expect(page.getByTestId('plugin-config-impact-banner')).toContainText('需要重启服务')
  })

  test('E2E-06: serves and mounts author-owned inline-esm custom plugin UI via /api/plugin-ui/ and persists edits', async ({
    page,
  }) => {
    server = await startLiveV2Server(true)
    await signIn(page, server.baseUrl)

    await page.getByRole('button', { name: '插件中心', exact: true }).click()
    await expect(page.getByTestId('plugins-hub-page')).toBeVisible()

    const customCard = page.locator(`[data-plugin-card="${DEMO_CUSTOM_PLUGIN}"]`)
    await expect(customCard).toBeVisible()
    await customCard.getByRole('button', { name: '配置' }).click()

    const banner = page.getByTestId('demo-inline-esm-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText(DEMO_CUSTOM_PLUGIN)

    await banner.getByRole('button', { name: '一键写入自定义字段' }).click()
    await page.getByRole('button', { name: '保存并应用' }).click()
    await expect(page.getByTestId('plugin-config-impact-banner')).toContainText(
      '保存后的影响（已应用）',
    )

    await page.getByRole('button', { name: '编辑源码' }).click()
    await expect(page.getByLabel('插件配置 JSON 源码')).toContainText('from-inline-esm')
  })
})
