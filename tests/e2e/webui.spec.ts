import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const E2E_ADMIN_TOKEN = 'elysia-playwright-e2e-owner-token-2026'
const INITIAL_SQLITE_URL = 'file:./data/e2e-webui.db'
const FIFTY_RULE_COUNT = 50
const MIDDLE_RULE_INDEX = 24
const MIDDLE_RULE_TYPED_SUFFIX = '-live-focus'
const PERSISTED_GUILD_SCOPE_ID = 'guild_e2e_50'
const PERSISTED_PLUGIN_ID = 'e2e-jukebox'
const REDOS_MALICIOUS_PATTERN = '(a+)+$'
const REDOS_ATTACK_INPUT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!'
const MAX_REDOS_RESPONSE_MS = 1_000
const UNSAVED_DRAFT_DB_URL = 'file:./data/unsaved-browser-draft.db'
const WS_SIMULATED_RESTART_CODE = 1012
const WS_SIMULATED_RESTART_REASON = 'Simulated control-plane WS reset'
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface BrowserElementLike {
  closest(selector: string): { getAttribute(name: string): string | null } | null
}

interface BrowserGlobalLike {
  __ELYSIA_E2E_WINDOW_SENTINEL__?: string
  readonly document?: { readonly activeElement?: BrowserElementLike | null }
  readonly requestAnimationFrame?: (callback: () => void) => number
  readonly performance?: { getEntriesByType(type: string): readonly unknown[] }
}

interface ManagedWebuiServer {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
}

function buildWorkerConfigJson(): string {
  const doc = {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'info', file: { enabled: false } },
    },
    database: { dialect: 'sqlite', url: INITIAL_SQLITE_URL },
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both', adminToken: E2E_ADMIN_TOKEN },
    },
    entries: [],
  }
  return `${JSON.stringify(doc, null, JSON_INDENT_SPACES)}\n`
}

async function startLiveWebuiServer(): Promise<ManagedWebuiServer> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-webui-',
    files: { [CONFIG_FILENAME]: buildWorkerConfigJson() },
  })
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
    await workspace.cleanup()
    throw new Error('Expected live WebuiServiceImpl to expose a bound baseUrl')
  }
  return {
    baseUrl,
    runtime,
    workspace,
    async stop(): Promise<void> {
      if (!runtime.kernel.isShuttingDown()) {
        await runtime.shutdown()
      }
      await workspace.cleanup()
    },
  }
}

async function signInWorkbench(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('引导令牌或 API Token').fill(E2E_ADMIN_TOKEN)
  await page.getByRole('button', { name: '登录控制台' }).click()
  await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')
}

async function seedFiftyFilterConditions(page: Page): Promise<void> {
  await page.getByRole('button', { name: '新建规则' }).click()
  await page.getByLabel('作用域 ID').fill(PERSISTED_GUILD_SCOPE_ID)
  await page.getByLabel('插件条目 ID').fill(PERSISTED_PLUGIN_ID)
  // Delete the initial `in` chip row so all 50 rows are uniform scalar `eq` rows.
  await page.getByLabel('删除条件').nth(1).click()
  const addButton = page.getByRole('button', { name: '添加条件' })
  for (let index = 1; index < FIFTY_RULE_COUNT; index += 1) {
    await addButton.click()
  }
  const fieldSelects = page.getByLabel('条件字段')
  const valueInputs = page.getByLabel('条件值')
  await expect(fieldSelects).toHaveCount(FIFTY_RULE_COUNT)
  for (let index = 1; index < FIFTY_RULE_COUNT; index += 1) {
    await fieldSelects.nth(index).selectOption('guildId')
    await valueInputs.nth(index).fill(`guild_${String(index + 1).padStart(3, '0')}`)
  }
}

async function assertMiddleInputKeepsFocusWhileTyping(page: Page): Promise<string> {
  const middleInput = page.getByLabel('条件值').nth(MIDDLE_RULE_INDEX)
  await middleInput.click()
  const targetUid = await middleInput.evaluate((element) => {
    return element.closest('[data-node-uid]')?.getAttribute('data-node-uid') ?? ''
  })
  expect(targetUid.length).toBeGreaterThan(0)
  await middleInput.pressSequentially(MIDDLE_RULE_TYPED_SUFFIX)
  const activeUidAfterTyping = await page.evaluate(() => {
    const browserGlobal = globalThis as unknown as BrowserGlobalLike
    const active = browserGlobal.document?.activeElement
    return active?.closest('[data-node-uid]')?.getAttribute('data-node-uid') ?? ''
  })
  expect(activeUidAfterTyping).toBe(targetUid)
  const expectedValue = `guild_${String(MIDDLE_RULE_INDEX + 1).padStart(3, '0')}${MIDDLE_RULE_TYPED_SUFFIX}`
  await expect(middleInput).toHaveValue(expectedValue)
  return expectedValue
}

async function patchRemoteLogLevelForL1Drift(runtime: WorkerRuntimeHandle): Promise<void> {
  const currentRev = runtime.kernel.root.config.getSnapshot().rev
  await runtime.kernel.root.config.patch({
    expectedRev: currentRev,
    actor: 'e2e:background-operator',
    summary: 'Trigger remote config.patch WS frame during active draft',
    edits: [{ path: ['runtime', 'log', 'level'], value: 'debug' }],
  })
}

test.describe('WebUI Studio Playwright E2E (E2E-01 ~ E2E-03)', () => {
  let server: ManagedWebuiServer | null = null

  test.afterEach(async () => {
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('E2E-01: builds and edits a 50-item filter rule without losing focus and persists across reload', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '过滤器规则' }).click()

    await seedFiftyFilterConditions(page)
    const editedMiddleValue = await assertMiddleInputKeepsFocusWhileTyping(page)

    await page.getByRole('button', { name: '保存规则' }).click()
    await expect(page.getByTestId('filter-save-feedback')).toContainText(PERSISTED_PLUGIN_ID)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')
    await page.getByRole('button', { name: '过滤器规则' }).click()

    const savedSidebarButton = page.getByRole('button', {
      name: new RegExp(`^${PERSISTED_PLUGIN_ID}`),
    })
    await expect(savedSidebarButton).toBeVisible()
    await savedSidebarButton.click()

    const reloadedValues = page.getByLabel('条件值')
    await expect(reloadedValues).toHaveCount(FIFTY_RULE_COUNT)
    await expect(reloadedValues.nth(MIDDLE_RULE_INDEX)).toHaveValue(editedMiddleValue)
  })

  test('E2E-02: highlights Dry-Run node paths and rejects ReDoS (a+)+$ in < 1s with zero UI freeze', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '过滤器规则' }).click()

    await expect(page.getByTestId('dry-run-verdict')).toContainText('MATCHED')
    expect(await page.locator('[data-explain-status="matched"]').count()).toBeGreaterThan(0)

    await page.getByRole('button', { name: '陌生人私聊 (guildId 缺失)' }).click()
    await expect(page.getByTestId('dry-run-verdict')).toContainText('UNMATCHED')
    expect(await page.locator('[data-explain-status="unmatched"]').count()).toBeGreaterThan(0)

    await page.getByLabel('条件字段').first().selectOption('guildId')
    await page.getByLabel('操作符').first().selectOption('regex')
    await page.getByLabel('模拟 guildId').fill(REDOS_ATTACK_INPUT)

    const startedAt = Date.now()
    await page.getByLabel('匹配模式').first().fill(REDOS_MALICIOUS_PATTERN)
    await expect(page.getByTestId('dry-run-error-banner')).toContainText('FILTER_UNSAFE_REGEX')
    const isMainThreadResponsive = await page.evaluate(() => {
      const browserGlobal = globalThis as unknown as BrowserGlobalLike
      return new Promise<boolean>((resolve) => {
        browserGlobal.requestAnimationFrame?.(() => resolve(true))
      })
    })
    const elapsedMs = Date.now() - startedAt

    expect(isMainThreadResponsive).toBe(true)
    expect(elapsedMs).toBeLessThan(MAX_REDOS_RESPONSE_MS)
  })

  test('E2E-03: preserves unsaved config drafts across WS reconnect and remote config patch with 0 navigations', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    const bridgedSockets: WebSocketRoute[] = []
    await page.routeWebSocket(/\/api\/ws$/, (ws) => {
      ws.connectToServer()
      bridgedSockets.push(ws)
    })

    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '配置与插件' }).click()

    const dbUrlInput = page.getByLabel('database.url')
    await expect(dbUrlInput).toHaveValue(INITIAL_SQLITE_URL)
    await dbUrlInput.fill(UNSAVED_DRAFT_DB_URL)

    let mainFrameNavigations = 0
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) mainFrameNavigations += 1
    })
    await page.evaluate(() => {
      const browserGlobal = globalThis as unknown as BrowserGlobalLike
      browserGlobal.__ELYSIA_E2E_WINDOW_SENTINEL__ = 'alive'
    })

    expect(bridgedSockets.length).toBeGreaterThanOrEqual(1)
    bridgedSockets[0]?.close({
      code: WS_SIMULATED_RESTART_CODE,
      reason: WS_SIMULATED_RESTART_REASON,
    })

    await expect(page.getByTestId('ws-reconnect-banner')).toBeVisible()
    await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')

    await patchRemoteLogLevelForL1Drift(server.runtime)
    await expect(page.getByText(/远端配置已更新至修订版 #2/)).toBeVisible()

    const windowMetrics = await page.evaluate(() => {
      const browserGlobal = globalThis as unknown as BrowserGlobalLike
      return {
        sentinel: browserGlobal.__ELYSIA_E2E_WINDOW_SENTINEL__,
        navigationEntries: browserGlobal.performance?.getEntriesByType('navigation').length ?? 0,
      }
    })
    expect(mainFrameNavigations).toBe(0)
    expect(windowMetrics.sentinel).toBe('alive')
    expect(windowMetrics.navigationEntries).toBe(1)
    await expect(dbUrlInput).toHaveValue(UNSAVED_DRAFT_DB_URL)
  })
})
