import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Locator, type Page, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const CONFIG_SCHEMA_VERSION = 2
const SECRETS_RELATIVE_PATH = 'data/secrets.json'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const OPENAI_MODELS_PATH = '/v1/models'
const OPENAI_CHAT_COMPLETIONS_SUFFIX = '/chat/completions'
const TRAILING_V1_SUFFIX_PATTERN = /\/v1$/
const LLM_SECRET_REF_PATTERN = /^\$\{secret:llm_.*_api_key\}$/
const E2E_ADMIN_TOKEN = 'elysia-pw-v3-agent-first-token-2026'
const MOCK_OPENAI_API_KEY = 'sk-e2e-mock-secret-2026'
const MOCK_MODEL_ID = 'mock-gpt-4.1'
const PLUGIN_LLM = '@elysia-ai/plugin-llm'
const OPENAI_CHAT_PROTOCOL_ID = 'openai-chat-completions'
const PLUGIN_RUNTIME = '@elysia-ai/plugin-runtime'
const PLUGIN_DATABASE = '@elysia-ai/plugin-database'
const PLUGIN_WEBUI = '@elysia-ai/plugin-webui'
const PLUGIN_AGENT = '@elysia-ai/plugin-agent'
const PLUGIN_BOT_AGENT = '@elysia-ai/plugin-bot-agent'
const DEMO_SCOPE_PLUGIN = 'elysia-ai-plugin-demo-scope'
const DEMO_SCOPE_ENTRY_ID = 'demo-scope'
const DEMO_STRICT_ADAPTER_PLUGIN = 'elysia-ai-plugin-demo-onebot'
const DEMO_STRICT_WS_ENDPOINT = 'ws://127.0.0.1:3001'
const DEMO_STRICT_VALIDATION_MESSAGE = '正向 WebSocket 模式需要填写 ws:// 或 wss:// 连接地址'
const SPLASH_CENTER_TOLERANCE_PX = 24
const COMPOSER_ALIGN_TOLERANCE_PX = 1.5
const HEADER_LAYOUT_TOLERANCE_PX = 0.5
const E2E_DESKTOP_VIEWPORT_WIDTH_PX = 1720
const E2E_DESKTOP_VIEWPORT_HEIGHT_PX = 920
const ADVANCED_PANEL_EXPAND_WAIT_MS = 260
const FLOATING_DOCK_SCROLL_OFFSET_PX = 360
const DOCK_POPOVER_GAP_TOLERANCE_PX = 2
const MAIN_OUTSIDE_CLICK_OFFSET_PX = 24
const MODAL_CENTER_X_TOLERANCE_PX = 24
const MODAL_OPTICAL_CENTER_Y_RATIO = 0.413
const MODAL_CENTER_Y_TOLERANCE_PX = 36
const MODAL_PALETTE_TOP_ALIGNMENT_TOLERANCE_PX = 36
const VIEWPORT_EDGE_TOLERANCE_PX = 1
const OUTLINE_SECTION_VISIBLE_MARGIN_PX = 120
const AGENT_OUTLINE_JUMP_SETTLE_MS = 750
const SIDEBAR_TOGGLE_TEST_ID = 'sidebar-toggle-btn'
const SPLASH_START_CONNECT_TEST_ID = 'splash-start-connect'
const QUICK_SETUP_BASE_URL_TEST_ID = 'quick-setup-base-url'
const QUICK_SETUP_API_KEY_TEST_ID = 'quick-setup-api-key'
const QUICK_SETUP_SUBMIT_TEST_ID = 'quick-setup-submit-btn'
const AGENT_WORKSPACE_TEST_ID = 'agent-workspace-page'
const EXPAND_SIDEBAR_BTN_TEST_ID = 'agent-expand-sidebar-btn'
const COMPOSER_DOCK_TEST_ID = 'agent-composer-dock'
const COMPOSER_ATTACH_BTN_TEST_ID = 'agent-composer-attach-btn'
const COMPOSER_APPROVAL_SELECT_TEST_ID = 'composer-approval-mode-select'
const COMPOSER_PLAN_TOGGLE_TEST_ID = 'composer-plan-toggle'
const TOPBAR_COMPANION_BTN_TEST_ID = 'topbar-agent-companion-btn'
const COMPANION_PANE_TEST_ID = 'agent-companion-pane'
const COMPANION_CLOSE_BTN_TEST_ID = 'agent-companion-close-btn'
const FLOATING_DOCK_OUTLINE_TEST_ID = 'floating-dock-outline'
const FLOATING_DOCK_SAVE_TEST_ID = 'floating-dock-save'
const FLOATING_DOCK_PREVIEW_TEST_ID = 'floating-dock-preview'
const FLOATING_DOCK_POPOVER_TEST_ID = 'floating-dock-popover'
const PLUGINS_HUB_TEST_ID = 'plugins-hub-page'
const PLUGIN_DETAIL_PAGE_TEST_ID = 'plugin-detail-page'
const PLUGIN_WORKBENCH_TABS_TEST_ID = 'plugin-workbench-tabs'
const STUDIO_CONFIRM_DIALOG_TEST_ID = 'studio-confirm-dialog'
const RETURN_TO_HUB_BUTTON_LABEL = '返回插件中心'
const DISABLED_DRAFT_NOTICE_TEXT = '当前为已停用草稿，填写配置后点击「保存并启用」即可启动'
const STUDIO_SELECT_PORTAL_SELECTOR = '[data-studio-select-portal]'
const ZOD_MODULE_FILE_URL = import.meta.resolve('zod')

async function selectCustomOption(page: Page, trigger: Locator, value: string): Promise<void> {
  await trigger.click()
  const controlsId = await trigger.getAttribute('aria-controls')
  const listbox =
    controlsId !== null
      ? page.locator(`#${controlsId}`)
      : page.locator(`${STUDIO_SELECT_PORTAL_SELECTOR} [role="listbox"]`).last()
  await expect(listbox).toBeVisible()
  const option = listbox.locator(`[role="option"][data-value=${JSON.stringify(value)}]`)
  await option.scrollIntoViewIfNeeded()
  await option.click()
}

const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ManagedServer {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
}

interface MockOpenAiServer {
  readonly baseUrl: string
  close(): Promise<void>
}

const DEMO_SCOPE_PACKAGE_JSON = JSON.stringify(
  {
    name: DEMO_SCOPE_PLUGIN,
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js' },
    elysia: {
      manifestVersion: 1,
      kind: 'extension',
      category: 'tools',
      displayName: '范围过滤测试插件',
      description: '用于验证 WebUI 3.0 插件级生效范围与过滤持久化',
      reusable: true,
      ui: { mode: 'schema', sandbox: 'inline-esm' },
    },
  },
  null,
  JSON_INDENT_SPACES,
)

const DEMO_SCOPE_BACKEND_JS = `export const name = '${DEMO_SCOPE_PLUGIN}';
export function apply() {}
export default { name, apply };
`

const DEMO_STRICT_PACKAGE_JSON = JSON.stringify(
  {
    name: DEMO_STRICT_ADAPTER_PLUGIN,
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js' },
    elysia: {
      manifestVersion: 1,
      kind: 'adapter',
      category: 'adapters',
      displayName: 'OneBot 严格校验演示适配器',
      description: '用于验证未配置实例直开表单、草稿落盘、启用校验与日志流同步',
      reusable: true,
      ui: { mode: 'schema', sandbox: 'inline-esm' },
    },
  },
  null,
  JSON_INDENT_SPACES,
)

const DEMO_STRICT_BACKEND_JS = `import { z } from ${JSON.stringify(ZOD_MODULE_FILE_URL)};
export const name = '${DEMO_STRICT_ADAPTER_PLUGIN}';
export const Config = z
  .object({
    mode: z.enum(['ws', 'ws-reverse']).default('ws').meta({ title: '连接模式' }),
    endpoint: z.string().optional().meta({ title: '正向连接地址' }),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === 'ws' && (!value.endpoint || !/^wss?:\\/\\//.test(value.endpoint))) {
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: ${JSON.stringify(DEMO_STRICT_VALIDATION_MESSAGE)},
      });
    }
  });
export function apply() {}
export default { name, Config, apply };
`

function buildV3ConfigJson(extraEntries: readonly Record<string, unknown>[] = []): string {
  const configDocument = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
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
        config: { dialect: 'sqlite', url: 'file:./data/v3-e2e.db' },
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

function buildV3WorkspaceFiles(shouldIncludeDemoScopePlugin: boolean): Record<string, string> {
  const demoEntries = shouldIncludeDemoScopePlugin
    ? [
        {
          id: DEMO_SCOPE_ENTRY_ID,
          plugin: DEMO_SCOPE_PLUGIN,
          enabled: true,
          config: {},
        },
      ]
    : []
  const workspaceFiles: Record<string, string> = {
    [CONFIG_FILENAME]: buildV3ConfigJson(demoEntries),
  }

  if (!shouldIncludeDemoScopePlugin) return workspaceFiles

  workspaceFiles['package.json'] = JSON.stringify(
    {
      name: 'e2e-v3-workspace',
      private: true,
      dependencies: {
        [DEMO_SCOPE_PLUGIN]: '1.0.0',
        [DEMO_STRICT_ADAPTER_PLUGIN]: '1.0.0',
      },
    },
    null,
    JSON_INDENT_SPACES,
  )
  workspaceFiles[`node_modules/${DEMO_SCOPE_PLUGIN}/package.json`] = DEMO_SCOPE_PACKAGE_JSON
  workspaceFiles[`node_modules/${DEMO_SCOPE_PLUGIN}/dist/index.js`] = DEMO_SCOPE_BACKEND_JS
  workspaceFiles[`node_modules/${DEMO_STRICT_ADAPTER_PLUGIN}/package.json`] =
    DEMO_STRICT_PACKAGE_JSON
  workspaceFiles[`node_modules/${DEMO_STRICT_ADAPTER_PLUGIN}/dist/index.js`] =
    DEMO_STRICT_BACKEND_JS
  return workspaceFiles
}

function buildPluginUrl(baseUrl: string, packageName: string): string {
  return `${baseUrl}/plugin/${encodeURIComponent(packageName)}`
}

function buildPluginUrlPattern(packageName: string): RegExp {
  return new RegExp(`/plugin/${encodeURIComponent(packageName)}`)
}

interface BoundingRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function requireBoundingBox(box: BoundingRect | null, label: string): BoundingRect {
  expect(box, `Expected ${label} to expose a bounding box`).not.toBeNull()
  if (box === null) {
    throw new Error(`Expected ${label} to expose a bounding box`)
  }
  return box
}

async function assertVerticalCenterAligned(
  firstLocator: Locator,
  secondLocator: Locator,
  tolerancePx: number,
): Promise<void> {
  const firstBox = requireBoundingBox(await firstLocator.boundingBox(), 'first locator')
  const secondBox = requireBoundingBox(await secondLocator.boundingBox(), 'second locator')
  const firstCenterY = firstBox.y + firstBox.height / 2
  const secondCenterY = secondBox.y + secondBox.height / 2
  expect(Math.abs(firstCenterY - secondCenterY)).toBeLessThanOrEqual(tolerancePx)
}

function assertHeaderLayoutStable(
  beforeBox: BoundingRect | null,
  afterBox: BoundingRect | null,
): void {
  const initialRect = requireBoundingBox(beforeBox, 'initial header')
  const updatedRect = requireBoundingBox(afterBox, 'updated header')
  expect(Math.abs(initialRect.width - updatedRect.width)).toBeLessThanOrEqual(
    HEADER_LAYOUT_TOLERANCE_PX,
  )
  expect(Math.abs(initialRect.x - updatedRect.x)).toBeLessThanOrEqual(HEADER_LAYOUT_TOLERANCE_PX)
}

async function readWorkspaceJson<TDocument>(
  workspace: TempWorkspace,
  relativePath: string,
): Promise<{ readonly rawText: string; readonly parsed: TDocument }> {
  const rawText = await readFile(workspace.resolvePath(relativePath), 'utf8')
  return { rawText, parsed: JSON.parse(rawText) as TDocument }
}

async function assertPersistedLlmQuickSetup(
  workspace: TempWorkspace,
  mockOpenAiBaseUrl: string,
): Promise<void> {
  const { parsed: secretsDocument } = await readWorkspaceJson<{
    version: number
    secrets: Record<string, string>
  }>(workspace, SECRETS_RELATIVE_PATH)
  const firstSecretKey = Object.keys(secretsDocument.secrets).find((key) => key.startsWith('llm_'))
  if (firstSecretKey === undefined) {
    throw new Error('Expected at least one llm_* key in secrets.json')
  }
  expect(secretsDocument.secrets[firstSecretKey]).toBe(MOCK_OPENAI_API_KEY)

  const { rawText: configRawText, parsed: configDocument } = await readWorkspaceJson<{
    entries: Array<{
      plugin: string
      config?: {
        sources?: Array<{
          apiKey?: string
          baseUrl?: string
          protocols?: Array<{ protocolId: string; enabled?: boolean }>
        }>
      }
    }>
  }>(workspace, CONFIG_FILENAME)
  expect(configRawText).not.toContain(MOCK_OPENAI_API_KEY)
  const llmEntry = configDocument.entries.find((entry) => entry.plugin === PLUGIN_LLM)
  expect(llmEntry).toBeDefined()
  const firstSource = llmEntry?.config?.sources?.[0]
  expect(firstSource?.baseUrl).toBe(mockOpenAiBaseUrl.replace(TRAILING_V1_SUFFIX_PATTERN, ''))
  expect(firstSource?.apiKey).toMatch(LLM_SECRET_REF_PATTERN)
  expect(firstSource?.protocols).toContainEqual({
    protocolId: OPENAI_CHAT_PROTOCOL_ID,
    enabled: true,
  })
}

async function startMockOpenAiServer(): Promise<MockOpenAiServer> {
  const server: Server = createServer((request, response) => {
    if (request.url === OPENAI_MODELS_PATH) {
      response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: MOCK_MODEL_ID, object: 'model', owned_by: 'mock-e2e' }],
        }),
      )
      return
    }
    response.writeHead(HTTP_NOT_FOUND, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'Not found' } }))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(EPHEMERAL_PORT, LOOPBACK_HOST, () => resolve())
  })

  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://${LOOPBACK_HOST}:${String(address.port)}/v1`,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function startLiveV3Server(shouldIncludeDemoScopePlugin: boolean): Promise<ManagedServer> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-v3-',
    files: buildV3WorkspaceFiles(shouldIncludeDemoScopePlugin),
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

async function assertFloatingDockPopoverBehavior(page: Page): Promise<void> {
  await page.getByRole('button', { name: '显示高级配置' }).click()
  await page.waitForTimeout(ADVANCED_PANEL_EXPAND_WAIT_MS)
  await page.locator('main').evaluate((mainElement, scrollTopPx) => {
    mainElement.scrollTop = scrollTopPx
  }, FLOATING_DOCK_SCROLL_OFFSET_PX)

  const outlineButton = page.getByTestId(FLOATING_DOCK_OUTLINE_TEST_ID)
  await expect(page.getByTestId(FLOATING_DOCK_SAVE_TEST_ID)).toBeVisible()
  await expect(page.getByTestId(FLOATING_DOCK_PREVIEW_TEST_ID)).toBeVisible()
  await expect(outlineButton).toBeVisible()
  await outlineButton.click()

  const dockPopover = page.getByTestId(FLOATING_DOCK_POPOVER_TEST_ID)
  await expect(dockPopover).toBeVisible()
  const outlineButtonBox = requireBoundingBox(
    await outlineButton.boundingBox(),
    'floating outline button',
  )
  const popoverBox = requireBoundingBox(await dockPopover.boundingBox(), 'floating dock popover')
  expect(popoverBox.x).toBeGreaterThanOrEqual(
    outlineButtonBox.x + outlineButtonBox.width - DOCK_POPOVER_GAP_TOLERANCE_PX,
  )
  expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(E2E_DESKTOP_VIEWPORT_WIDTH_PX)

  // Persistent outline popover stays open across item/main clicks and closes on Escape.
  await dockPopover.locator('[data-testid^="floating-outline-item-"]').first().click()
  await expect(dockPopover).toBeVisible()
  await page.locator('main').click({
    position: { x: MAIN_OUTSIDE_CLICK_OFFSET_PX, y: MAIN_OUTSIDE_CLICK_OFFSET_PX },
  })
  await expect(dockPopover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dockPopover).toHaveCount(0)
}

async function assertTabStripHasNoVerticalOverflow(page: Page): Promise<void> {
  const tabStripOverflow = await page
    .getByTestId(PLUGIN_WORKBENCH_TABS_TEST_ID)
    .evaluate((element) => {
      const browserGlobal = globalThis as unknown as {
        getComputedStyle: (node: unknown) => { readonly overflowY: string }
      }
      return {
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        overflowY: browserGlobal.getComputedStyle(element).overflowY,
      }
    })
  expect(tabStripOverflow.overflowY).toBe('hidden')
  expect(tabStripOverflow.scrollHeight).toBeLessThanOrEqual(tabStripOverflow.clientHeight)
}

async function assertCenteredUnsavedDiffDialogFlow(page: Page): Promise<void> {
  // Verify A -> B -> A semantic dirty auto-clear in the browser (no leave dialog).
  const localeInput = page.locator('[data-field-path="defaultLocale"] input')
  await localeInput.fill('en-US')
  await localeInput.fill('zh-CN')
  await page.getByTestId(`sidebar-plugin-${PLUGIN_DATABASE}`).click()
  await expect(page.getByTestId(STUDIO_CONFIRM_DIALOG_TEST_ID)).toHaveCount(0)
  await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_DATABASE))

  // Navigate back to runtime and verify real unsaved edit triggers the centered diff dialog.
  await page.getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`).click()
  await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_RUNTIME))
  await page.locator('[data-field-path="defaultLocale"] input').fill('en-US')
  await page.getByTestId(`sidebar-plugin-${PLUGIN_DATABASE}`).click()

  const confirmModal = page.getByTestId(STUDIO_CONFIRM_DIALOG_TEST_ID)
  await expect(confirmModal).toBeVisible()
  await expect(page.getByTestId('unsaved-draft-change-list')).toContainText('默认语言区域')
  await expect(page.getByTestId('unsaved-draft-change-list')).toContainText('zh-CN → en-US')
  const modalBox = requireBoundingBox(await confirmModal.boundingBox(), 'unsaved leave dialog')
  const centerX = modalBox.x + modalBox.width / 2
  const centerY = modalBox.y + modalBox.height / 2
  const expectedOpticalCenterY = E2E_DESKTOP_VIEWPORT_HEIGHT_PX * MODAL_OPTICAL_CENTER_Y_RATIO
  expect(Math.abs(centerX - E2E_DESKTOP_VIEWPORT_WIDTH_PX / 2)).toBeLessThanOrEqual(
    MODAL_CENTER_X_TOLERANCE_PX,
  )
  expect(Math.abs(centerY - expectedOpticalCenterY)).toBeLessThanOrEqual(
    MODAL_CENTER_Y_TOLERANCE_PX,
  )

  await page.getByTestId('unsaved-change-item-defaultLocale').click()
  await expect(confirmModal).toHaveCount(0)
  await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_RUNTIME))
  await expect(page.locator('[data-field-path="defaultLocale"] input')).toHaveValue('en-US')

  // Verify Command+K palette top horizon aligns closely with the raised unsaved-draft dialog.
  await page.keyboard.press('Control+k')
  const paletteDialog = page.getByRole('dialog', { name: '全局命令面板' })
  await expect(paletteDialog).toBeVisible()
  const paletteBox = requireBoundingBox(await paletteDialog.boundingBox(), 'command palette')
  expect(Math.abs(modalBox.y - paletteBox.y)).toBeLessThanOrEqual(
    MODAL_PALETTE_TOP_ALIGNMENT_TOLERANCE_PX,
  )
  await page.keyboard.press('Escape')
  await expect(paletteDialog).toHaveCount(0)

  await page.getByTestId(`sidebar-sub-${PLUGIN_BOT_AGENT}-scope`).click()
  await expect(confirmModal).toBeVisible()
  await page.getByTestId('studio-confirm-accept').click()

  await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_BOT_AGENT))
  await expect(page.getByTestId('rule-empty-unrestricted-hint')).toBeVisible()
  await expect(page.getByTestId('filter-scope-venn')).toBeVisible()
}

async function assertAgentOutlineJumpScrollContained(page: Page, baseUrl: string): Promise<void> {
  await page.goto(buildPluginUrl(baseUrl, PLUGIN_AGENT), { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-schema-form]')).toBeVisible()
  await expect(page.getByTestId('schema-advanced-collapse')).toHaveAttribute('data-state', 'closed')

  const initialHeaderBox = requireBoundingBox(
    await page.locator('header').first().boundingBox(),
    'initial shell header',
  )
  const initialMainBox = requireBoundingBox(
    await page.locator('main').boundingBox(),
    'initial shell main',
  )

  await page.getByTestId(FLOATING_DOCK_OUTLINE_TEST_ID).click()
  const extensibilityOutlineButton = page.getByTestId('floating-outline-item-extensibility-adv')
  await expect(extensibilityOutlineButton).toBeVisible()
  await extensibilityOutlineButton.click()
  await page.waitForTimeout(AGENT_OUTLINE_JUMP_SETTLE_MS)

  const afterHeaderBox = requireBoundingBox(
    await page.locator('header').first().boundingBox(),
    'shell header',
  )
  const afterMainBox = requireBoundingBox(await page.locator('main').boundingBox(), 'shell main')
  expect(afterHeaderBox.y).toBeGreaterThanOrEqual(0)
  expect(Math.abs(afterHeaderBox.y - initialHeaderBox.y)).toBeLessThanOrEqual(
    VIEWPORT_EDGE_TOLERANCE_PX,
  )
  expect(Math.abs(afterMainBox.y - initialMainBox.y)).toBeLessThanOrEqual(
    VIEWPORT_EDGE_TOLERANCE_PX,
  )
  expect(Math.abs(afterMainBox.height - initialMainBox.height)).toBeLessThanOrEqual(
    VIEWPORT_EDGE_TOLERANCE_PX,
  )
  expect(afterMainBox.y).toBeGreaterThanOrEqual(
    afterHeaderBox.y + afterHeaderBox.height - VIEWPORT_EDGE_TOLERANCE_PX,
  )

  const nonZeroAncestorScrolls = await page.locator('main').evaluate((mainElement) => {
    const scrolled: Array<{ readonly tagName: string; readonly scrollTop: number }> = []
    let current = mainElement.parentElement
    while (current !== null) {
      if (current.scrollTop !== 0) {
        scrolled.push({ tagName: current.tagName, scrollTop: current.scrollTop })
      }
      current = current.parentElement
    }
    return scrolled
  })
  expect(nonZeroAncestorScrolls).toEqual([])

  const targetSection = page.locator('[data-schema-section="extensibility-adv"]')
  await expect(targetSection).toBeVisible()
  const sectionBox = requireBoundingBox(
    await targetSection.boundingBox(),
    'extensibility-adv section',
  )
  expect(sectionBox.y).toBeGreaterThanOrEqual(afterMainBox.y - VIEWPORT_EDGE_TOLERANCE_PX)
  expect(sectionBox.y).toBeLessThan(
    afterMainBox.y + afterMainBox.height - OUTLINE_SECTION_VISIBLE_MARGIN_PX,
  )
  await expect(page.locator('[data-field-path="subagents.defaultMaxSteps"]')).toBeVisible()
}

async function assertComposerCapsuleAndModeControls(page: Page): Promise<void> {
  await expect(page.getByTestId(EXPAND_SIDEBAR_BTN_TEST_ID)).toBeVisible()
  await expect(page.getByRole('button', { name: '会话历史' })).toHaveCount(1)
  const composerTextareaBox = requireBoundingBox(
    await page.getByLabel('对话输入框').boundingBox(),
    'composer textarea',
  )
  const composerSendBox = requireBoundingBox(
    await page.getByRole('button', { name: '发送' }).boundingBox(),
    'composer send button',
  )
  expect(composerTextareaBox.y + composerTextareaBox.height).toBeLessThanOrEqual(
    composerSendBox.y + COMPOSER_ALIGN_TOLERANCE_PX,
  )
  await assertVerticalCenterAligned(
    page.getByTestId(COMPOSER_ATTACH_BTN_TEST_ID),
    page.getByRole('button', { name: '发送' }),
    COMPOSER_ALIGN_TOLERANCE_PX,
  )
  const composerDock = page.getByTestId(COMPOSER_DOCK_TEST_ID)
  await expect(composerDock.locator('.studio-hairline-t')).toHaveCount(0)
  await expect(page.getByTestId(COMPOSER_APPROVAL_SELECT_TEST_ID)).toContainText('自动审批')
  const planToggle = page.getByTestId(COMPOSER_PLAN_TOGGLE_TEST_ID)
  await expect(planToggle).toHaveAttribute('aria-pressed', 'false')
  await planToggle.click()
  await expect(planToggle).toHaveAttribute('aria-pressed', 'true')
  await planToggle.click()
  await expect(planToggle).toHaveAttribute('aria-pressed', 'false')
}

async function assertCompanionPaneDualCardFlow(page: Page): Promise<void> {
  const companionToggleBtn = page.getByTestId(TOPBAR_COMPANION_BTN_TEST_ID)
  await companionToggleBtn.click()
  const companionPane = page.getByTestId(COMPANION_PANE_TEST_ID)
  await expect(companionPane).toBeVisible()
  await expect(companionPane).toContainText('@当前页面')
  await expect(companionPane).toContainText('核心运行时与消息总线')
  await expect(page.getByTestId(COMPANION_CLOSE_BTN_TEST_ID)).toHaveCount(0)
  const mainCardHeaderBox = requireBoundingBox(
    await page.locator('header').first().boundingBox(),
    'main card header',
  )
  const companionBox = requireBoundingBox(await companionPane.boundingBox(), 'companion pane')
  expect(Math.abs(mainCardHeaderBox.y - companionBox.y)).toBeLessThanOrEqual(
    DOCK_POPOVER_GAP_TOLERANCE_PX,
  )
  await companionToggleBtn.click()
  await expect(companionPane).toHaveCount(0)
}

async function signIn(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('引导令牌或 API Token').fill(E2E_ADMIN_TOKEN)
  await page.getByRole('button', { name: '登录控制台' }).click()
  await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute('data-status', 'connected')
}

test.describe('WebUI 3.0 Agent-First Onboarding & Per-Plugin Workbench E2E', () => {
  let server: ManagedServer | null = null
  let mockOpenAi: MockOpenAiServer | null = null

  test.afterEach(async () => {
    if (mockOpenAi !== null) {
      await mockOpenAi.close()
      mockOpenAi = null
    }
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('E2E-07: cold start lands on Splash Onboarding, shows live endpoint preview, quick-connects mock OpenAI-compatible endpoint, writes secrets.json + @elysia-ai/plugin-llm entry atomically, and enters Agent Workspace', async ({
    page,
  }) => {
    mockOpenAi = await startMockOpenAiServer()
    server = await startLiveV3Server(false)
    await signIn(page, server.baseUrl)

    await expect(page.getByTestId('splash-onboarding-page')).toBeVisible()
    await expect(page.getByTestId('llm-onboarding-banner')).toBeVisible()
    await expect(page.getByTestId('llm-onboarding-banner')).toContainText('尚未配置大模型')
    await expect(page.getByTestId('llm-onboarding-banner')).not.toContainText('尚未连接模型')
    await expect(page.getByTestId(SPLASH_START_CONNECT_TEST_ID)).toBeVisible()
    await expect(page.getByTestId('splash-skip-to-chat')).toBeVisible()
    await expect(page.getByRole('button', { name: '打开大模型插件配置' })).toHaveCount(0)

    await assertVerticalCenterAligned(
      page.locator('main'),
      page.getByTestId('llm-onboarding-banner'),
      SPLASH_CENTER_TOLERANCE_PX,
    )

    await page.getByTestId(SPLASH_START_CONNECT_TEST_ID).click()
    await expect(page.getByRole('button', { name: '打开大模型插件配置' })).toBeVisible()
    await expect(page.getByTestId('quick-setup-endpoint-preview')).toHaveCount(0)
    const baseUrlInput = page.getByTestId(QUICK_SETUP_BASE_URL_TEST_ID)
    await baseUrlInput.focus()
    await expect(baseUrlInput).not.toHaveCSS('box-shadow', /3px/)
    await baseUrlInput.fill(mockOpenAi.baseUrl)
    await expect(page.getByTestId('quick-setup-endpoint-preview')).toContainText(
      `POST ${mockOpenAi.baseUrl}${OPENAI_CHAT_COMPLETIONS_SUFFIX}`,
    )
    await page.getByTestId(QUICK_SETUP_API_KEY_TEST_ID).fill(MOCK_OPENAI_API_KEY)
    await page.getByTestId(QUICK_SETUP_SUBMIT_TEST_ID).click()

    await expect(page.getByTestId(AGENT_WORKSPACE_TEST_ID)).toBeVisible()
    await assertComposerCapsuleAndModeControls(page)

    await assertPersistedLlmQuickSetup(server.workspace, mockOpenAi.baseUrl)
  })

  test('E2E-08: expands sidebar plugin tree, navigates dedicated /plugin/* URLs, and saves visual group allowlist', async ({
    page,
  }) => {
    server = await startLiveV3Server(true)
    await signIn(page, server.baseUrl)

    await page.getByTestId(SIDEBAR_TOGGLE_TEST_ID).click()
    await expect(page.getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`)).toContainText(
      '核心运行时与消息总线',
    )
    await expect(page.getByTestId(`sidebar-plugin-${PLUGIN_DATABASE}`)).toContainText(
      '数据库存储引擎',
    )
    await expect(page.getByTestId(`sidebar-plugin-${PLUGIN_WEBUI}`)).toContainText('WebUI 控制平面')
    await expect(page.getByTestId(`sidebar-plugin-${PLUGIN_AGENT}`)).toContainText(
      'Agent 推理引擎与沙箱',
    )

    await page.getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`).click()
    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_RUNTIME))
    await expect(page.getByRole('button', { name: RETURN_TO_HUB_BUTTON_LABEL })).toHaveCount(0)

    await assertCompanionPaneDualCardFlow(page)
    const runtimeTabs = page.getByTestId(PLUGIN_WORKBENCH_TABS_TEST_ID)
    await expect(runtimeTabs.getByRole('tab', { name: '基础配置' })).toBeVisible()
    await expect(runtimeTabs.getByRole('tab', { name: '过滤器规则' })).toBeVisible()
    await expect(runtimeTabs.getByRole('tab', { name: '权限矩阵' })).toBeVisible()
    await expect(runtimeTabs.getByRole('tab', { name: '频道与路由' })).toBeVisible()

    const runtimeHeader = page.getByTestId(PLUGIN_DETAIL_PAGE_TEST_ID).locator('header').first()
    const configHeaderBox = await runtimeHeader.boundingBox()
    await runtimeTabs.getByRole('tab', { name: '过滤器规则' }).click()
    await expect(page).toHaveURL(/tab=filters/)
    assertHeaderLayoutStable(configHeaderBox, await runtimeHeader.boundingBox())
    await page.getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`).click()
    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_RUNTIME))
    await expect(runtimeTabs.getByRole('tab', { name: '基础配置' })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    await page.getByRole('button', { name: '插件中心', exact: true }).click()
    await expect(page.getByTestId(PLUGINS_HUB_TEST_ID)).toBeVisible()
    await page
      .locator(`[data-plugin-card="${PLUGIN_WEBUI}"]`)
      .getByRole('button', { name: '配置' })
      .click()
    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_WEBUI))
    await expect(page.getByTestId(PLUGIN_DETAIL_PAGE_TEST_ID)).toBeVisible()
    await expect(page.getByTestId(PLUGINS_HUB_TEST_ID)).toHaveCount(0)

    await page.getByTestId(`sidebar-plugin-${DEMO_SCOPE_PLUGIN}`).click()
    await expect(page).toHaveURL(buildPluginUrlPattern(DEMO_SCOPE_PLUGIN))
    await page.getByRole('tab', { name: '生效范围与过滤' }).click()
    await expect(page.getByTestId('plugin-scope-policy-mode')).toHaveCount(0)
    await expect(page.locator('[data-explain-status]')).toHaveCount(0)
    await page.getByRole('button', { name: '添加条件' }).click()
    await selectCustomOption(page, page.getByLabel('条件字段'), 'guildId')
    await selectCustomOption(page, page.getByLabel('操作符'), 'in')
    await page.getByLabel('批量粘贴或输入集合项').fill('10086, 20002')
    await page.getByLabel('批量粘贴或输入集合项').press('Enter')
    await expect(page.getByTestId('filter-scope-venn')).toBeVisible()
    await page.getByTestId('plugin-scope-save-btn').click()
    await expect(page.getByRole('status')).toContainText(DEMO_SCOPE_ENTRY_ID)

    const { parsed: savedConfigDocument } = await readWorkspaceJson<{
      entries: Array<{ id: string; filter?: unknown }>
    }>(server.workspace, CONFIG_FILENAME)
    const demoEntry = savedConfigDocument.entries.find((entry) => entry.id === DEMO_SCOPE_ENTRY_ID)
    expect(demoEntry?.filter).toEqual({
      op: 'and',
      children: [
        {
          op: 'in',
          field: 'guildId',
          values: ['10086', '20002'],
        },
      ],
    })
  })

  test('E2E-09: navigates plugin-llm three-page workbench (可用模型 / 模型源 / 协议设计器), returns to default tab on parent click, and preserves parent-return on runtime', async ({
    page,
  }) => {
    mockOpenAi = await startMockOpenAiServer()
    server = await startLiveV3Server(false)
    await signIn(page, server.baseUrl)

    await page.getByTestId(SPLASH_START_CONNECT_TEST_ID).click()
    await page.getByTestId(QUICK_SETUP_BASE_URL_TEST_ID).fill(mockOpenAi.baseUrl)
    await page.getByTestId(QUICK_SETUP_API_KEY_TEST_ID).fill(MOCK_OPENAI_API_KEY)
    await page.getByTestId(QUICK_SETUP_SUBMIT_TEST_ID).click()
    await expect(page.getByTestId(AGENT_WORKSPACE_TEST_ID)).toBeVisible()

    await page.getByTestId(SIDEBAR_TOGGLE_TEST_ID).click()
    const llmParent = page.getByTestId(`sidebar-plugin-${PLUGIN_LLM}`)
    await expect(llmParent).toContainText('大模型协议接入')
    await llmParent.click()

    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_LLM))
    await expect(page.getByRole('button', { name: RETURN_TO_HUB_BUTTON_LABEL })).toHaveCount(0)
    await expect(page.getByTestId('llm-models-overview-pane')).toBeVisible()
    await expect(page.getByTestId('llm-models-overview-pane')).toContainText(MOCK_MODEL_ID)

    const llmTabs = page.getByTestId(PLUGIN_WORKBENCH_TABS_TEST_ID)
    await expect(llmTabs.getByRole('tab', { name: '可用模型' })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    await page.getByRole('button', { name: '模型源', exact: true }).click()
    await expect(page).toHaveURL(/tab=sources/)
    await expect(page.getByTestId('llm-sources-manager-pane')).toBeVisible()

    await page.getByRole('button', { name: '协议设计器', exact: true }).click()
    await expect(page).toHaveURL(/tab=protocols/)
    await expect(page.getByTestId('llm-protocol-designer-pane')).toBeVisible()

    await llmParent.click()
    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_LLM))
    await expect(page.getByTestId('llm-models-overview-pane')).toBeVisible()
    await expect(llmTabs.getByRole('tab', { name: '可用模型' })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    await page.getByRole('button', { name: '过滤器规则', exact: true }).click()
    await expect(page).toHaveURL(/tab=filters/)
    await page.getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`).click()
    await expect(page).toHaveURL(buildPluginUrlPattern(PLUGIN_RUNTIME))
    const runtimeTabs = page.getByTestId(PLUGIN_WORKBENCH_TABS_TEST_ID)
    await expect(runtimeTabs.getByRole('tab', { name: '基础配置' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(page.getByRole('button', { name: RETURN_TO_HUB_BUTTON_LABEL })).toHaveCount(0)
  })

  test('E2E-10: opens unconfigured strict adapter directly onto SchemaForm, logs validation failure into Console LogsPage, saves disabled draft, and activates once endpoint is filled', async ({
    page,
  }) => {
    server = await startLiveV3Server(true)
    await signIn(page, server.baseUrl)

    const strictAdapterUrl = buildPluginUrl(server.baseUrl, DEMO_STRICT_ADAPTER_PLUGIN)
    await page.goto(strictAdapterUrl, { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId(PLUGIN_DETAIL_PAGE_TEST_ID)).toBeVisible()
    await expect(page.locator('[data-schema-form]')).toBeVisible()
    await expect(page.getByText('待创建实例')).toBeVisible()

    await page.getByRole('button', { name: '创建并启用' }).click()
    await expect(page.getByRole('alert')).toContainText(DEMO_STRICT_VALIDATION_MESSAGE)

    await page.getByTestId(SIDEBAR_TOGGLE_TEST_ID).click()
    await page.getByRole('button', { name: '实时日志流' }).click()
    const consoleViewport = page.locator('.studio-console')
    await expect(consoleViewport).toContainText(DEMO_STRICT_VALIDATION_MESSAGE)
    await expect(consoleViewport).toContainText('plugins/createEntry')

    await page.goto(strictAdapterUrl, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '保存草稿' }).click()
    await expect(page.getByText(DISABLED_DRAFT_NOTICE_TEXT)).toBeVisible()

    await page.locator('[data-field-path="endpoint"] input').fill(DEMO_STRICT_WS_ENDPOINT)
    await page.getByRole('button', { name: '保存并启用' }).click()
    await expect(
      page.getByTestId(PLUGIN_DETAIL_PAGE_TEST_ID).getByText('运行中').first(),
    ).toBeVisible()
    await expect(page.getByTestId(STUDIO_CONFIRM_DIALOG_TEST_ID)).toHaveCount(0)

    const { parsed: savedConfigDocument } = await readWorkspaceJson<{
      entries: Array<{
        plugin: string
        enabled: boolean
        config?: { mode?: string; endpoint?: string }
      }>
    }>(server.workspace, CONFIG_FILENAME)
    const strictEntry = savedConfigDocument.entries.find(
      (entry) => entry.plugin === DEMO_STRICT_ADAPTER_PLUGIN,
    )
    expect(strictEntry?.enabled).toBe(true)
    expect(strictEntry?.config?.endpoint).toBe(DEMO_STRICT_WS_ENDPOINT)
  })

  test('E2E-11: renders hollow vs green-filled root plugin logos, zero-scrollbar tab strip, floating right-popover dock, centered unsaved diff jump dialog, and cross-platform scope UI', async ({
    page,
  }) => {
    await page.setViewportSize({
      width: E2E_DESKTOP_VIEWPORT_WIDTH_PX,
      height: E2E_DESKTOP_VIEWPORT_HEIGHT_PX,
    })
    server = await startLiveV3Server(true)
    await signIn(page, server.baseUrl)

    const strictAdapterUrl = buildPluginUrl(server.baseUrl, DEMO_STRICT_ADAPTER_PLUGIN)
    await page.goto(strictAdapterUrl, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '保存草稿' }).click()
    await expect(page.getByText(DISABLED_DRAFT_NOTICE_TEXT)).toBeVisible()

    const runtimeUrl = buildPluginUrl(server.baseUrl, PLUGIN_RUNTIME)
    await page.goto(runtimeUrl, { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId(PLUGIN_DETAIL_PAGE_TEST_ID)).toBeVisible()

    const runtimeRowLogo = page
      .getByTestId(`sidebar-plugin-${PLUGIN_RUNTIME}`)
      .locator('[data-logo-state]')
    const disabledRowLogo = page
      .getByTestId(`sidebar-plugin-${DEMO_STRICT_ADAPTER_PLUGIN}`)
      .locator('[data-logo-state]')
    await expect(runtimeRowLogo).toHaveAttribute('data-logo-state', 'filled-ok')
    await expect(disabledRowLogo).toHaveAttribute('data-logo-state', 'hollow')

    await assertTabStripHasNoVerticalOverflow(page)
    await assertFloatingDockPopoverBehavior(page)
    await assertCenteredUnsavedDiffDialogFlow(page)
    await assertAgentOutlineJumpScrollContained(page, server.baseUrl)
  })
})
