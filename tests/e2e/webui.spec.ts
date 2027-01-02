import {
  ContentBlockType,
  FinishReason,
  type LlmStreamChunk,
  ToolApprovalPolicy,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Locator, type Page, test, type WebSocketRoute } from '@playwright/test'
import { z } from 'zod'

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
const PERSISTED_GUILD_SCOPE_ID = 'onebot:guild_e2e_50'
const GLOBAL_PLUGIN_WILDCARD = '*'
const REDOS_MALICIOUS_PATTERN = '(a+)+$'
const REDOS_ATTACK_INPUT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!'
const MAX_REDOS_RESPONSE_MS = 1_000
const UNSAVED_DRAFT_DB_URL = 'file:./data/unsaved-browser-draft.db'
const WS_SIMULATED_RESTART_CODE = 1012
const WS_SIMULATED_RESTART_REASON = 'Simulated control-plane WS reset'
const E2E_MOCK_MODEL_ID = 'e2e/mock-stream-model'
const E2E_MODEL_CONTEXT_WINDOW = 32_000
const E2E_MODEL_MAX_OUTPUT_TOKENS = 1_024
const E2E_APPROVAL_TOOL_NAME = 'e2e.deploy_release'
const FIRST_TURN_STEP_CALL_INDEX = 1
const SECOND_TURN_STEP_CALL_INDEX = 2
const E2E_DEPLOY_REPLY_PREFIX = '部署 '
const E2E_DEPLOY_REPLY_SUFFIX = 'v2.4.0 已通过审批并完成！'
const E2E_DEPLOY_REPLY_TEXT = `${E2E_DEPLOY_REPLY_PREFIX}${E2E_DEPLOY_REPLY_SUFFIX}`
const E2E_AUTO_SUMMARY_TITLE = 'v2.4.0 发布审批部署'
const CONVERSATION_VIEWPORT_TEST_ID = 'agent-conversation-scroll-viewport'
const ADMIN_SESSION_ROW_SELECTOR = 'button[title^="webui:cfg_admin_token:"]'
const STREAM_DELTA_PAUSE_MS = 120
const STUDIO_SELECT_PORTAL_SELECTOR = '[data-studio-select-portal]'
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
  const configDocument = {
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
    agent: {
      defaultModel: E2E_MOCK_MODEL_ID,
    },
    entries: [],
  }
  return `${JSON.stringify(configDocument, null, JSON_INDENT_SPACES)}\n`
}

async function startLiveWebuiServer(): Promise<ManagedWebuiServer> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-webui-',
    files: { [CONFIG_FILENAME]: buildWorkerConfigJson() },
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

async function signInWorkbench(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('引导令牌或 API Token').fill(E2E_ADMIN_TOKEN)
  await page.getByRole('button', { name: '登录控制台' }).click()
  await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute('data-status', 'connected')
}

async function resolveOpenListbox(page: Page, trigger: Locator): Promise<Locator> {
  const controlsId = await trigger.getAttribute('aria-controls')
  const listbox =
    controlsId !== null
      ? page.locator(`#${controlsId}`)
      : page.locator(`${STUDIO_SELECT_PORTAL_SELECTOR} [role="listbox"]`).last()
  await expect(listbox).toBeVisible()
  return listbox
}

async function readListboxOptionValues(listbox: Locator): Promise<readonly string[]> {
  return listbox
    .locator('[role="option"]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-value') ?? ''))
}

async function selectCustomOption(page: Page, trigger: Locator, value: string): Promise<void> {
  await trigger.click()
  const listbox = await resolveOpenListbox(page, trigger)
  const option = listbox.locator(`[role="option"][data-value=${JSON.stringify(value)}]`)
  await option.scrollIntoViewIfNeeded()
  await option.click()
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function seedFiftyFilterConditions(page: Page): Promise<string> {
  await page.getByRole('button', { name: '新建规则' }).click()
  await page.getByLabel('作用域 ID').fill(PERSISTED_GUILD_SCOPE_ID)
  const pluginSelect = page.getByLabel('插件条目 ID')
  await pluginSelect.click()
  const pluginListbox = await resolveOpenListbox(page, pluginSelect)
  await expect
    .poll(async () => {
      const optionValues = await readListboxOptionValues(pluginListbox)
      return optionValues.some((value) => value.length > 0)
    })
    .toBe(true)
  const optionValues = await readListboxOptionValues(pluginListbox)
  const nonEmptyValues = optionValues.filter((value) => value.length > 0)
  const selectedPluginId =
    nonEmptyValues.find((value) => value !== GLOBAL_PLUGIN_WILDCARD) ?? nonEmptyValues[0] ?? ''
  const targetPluginOption = pluginListbox.locator(
    `[role="option"][data-value=${JSON.stringify(selectedPluginId)}]`,
  )
  await targetPluginOption.scrollIntoViewIfNeeded()
  await targetPluginOption.click()
  // Normalize the initial 2-row sample AST into 1 uniform scalar string `eq` row before adding 49 more.
  await page.getByLabel('删除条件').nth(1).click()
  const fieldSelects = page.getByLabel('条件字段')
  const valueInputs = page.getByLabel('条件值')
  await selectCustomOption(page, fieldSelects.first(), 'guildId')
  await selectCustomOption(page, page.getByLabel('操作符').first(), 'eq')
  await valueInputs.first().fill('guild_001')
  const addButton = page.getByRole('button', { name: '添加条件' })
  for (let index = 1; index < FIFTY_RULE_COUNT; index += 1) {
    await addButton.click()
  }
  await expect(fieldSelects).toHaveCount(FIFTY_RULE_COUNT)
  await expect(valueInputs).toHaveCount(FIFTY_RULE_COUNT)
  for (let index = 1; index < FIFTY_RULE_COUNT; index += 1) {
    await selectCustomOption(page, fieldSelects.nth(index), 'guildId')
    await valueInputs.nth(index).fill(`guild_${String(index + 1).padStart(3, '0')}`)
  }
  return selectedPluginId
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

async function* streamTextMessage(
  chunks: readonly string[],
  pauseMs = 0,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'block_start', index: 0, blockType: 'text' }
  for (const [index, text] of chunks.entries()) {
    if (index > 0 && pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs))
    }
    yield { type: 'text_delta', index: 0, text }
  }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.STOP }
}

function registerScriptedApprovalScenario(
  runtime: WorkerRuntimeHandle,
  executedReleases: string[],
): void {
  let llmCallIndex = 0
  runtime.kernel.root.llm.registerProvider({
    id: 'e2e',
    displayName: 'E2E Scripted Streaming LLM',
    listModels: () => [
      {
        id: E2E_MOCK_MODEL_ID,
        providerId: 'e2e',
        displayName: 'E2E Stream Model',
        capabilities: {
          contextWindow: E2E_MODEL_CONTEXT_WINDOW,
          maxOutputTokens: E2E_MODEL_MAX_OUTPUT_TOKENS,
          supportsVision: false,
          supportsTools: true,
          supportsThinking: true,
          supportsPromptCache: false,
        },
      },
    ],
    stream: async function* (): AsyncIterable<LlmStreamChunk> {
      llmCallIndex += 1
      if (llmCallIndex === FIRST_TURN_STEP_CALL_INDEX) {
        yield { type: 'block_start', index: 0, blockType: 'thinking' }
        yield { type: 'thinking_delta', index: 0, thinking: '正在检查发布版本并申请审批…' }
        await new Promise((resolve) => setTimeout(resolve, STREAM_DELTA_PAUSE_MS))
        yield { type: 'block_stop', index: 0 }
        yield {
          type: 'block_start',
          index: 1,
          blockType: 'tool_use',
          toolUseId: 'tc-e2e-deploy-1',
          toolName: E2E_APPROVAL_TOOL_NAME,
        }
        yield {
          type: 'tool_input_delta',
          index: 1,
          partialJson: JSON.stringify({ version: 'v2.4.0' }),
        }
        yield { type: 'block_stop', index: 1 }
        yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
        return
      }
      if (llmCallIndex === SECOND_TURN_STEP_CALL_INDEX) {
        yield* streamTextMessage(
          [E2E_DEPLOY_REPLY_PREFIX, E2E_DEPLOY_REPLY_SUFFIX],
          STREAM_DELTA_PAUSE_MS,
        )
        return
      }
      // Subsequent call is background post-turn auto-title summary; return a distinct title.
      yield* streamTextMessage([E2E_AUTO_SUMMARY_TITLE])
    },
  })

  runtime.agent?.registerTool({
    name: E2E_APPROVAL_TOOL_NAME,
    description: 'High-risk E2E deployment tool requiring explicit WebUI approval',
    inputSchema: z.object({ version: z.string() }),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    execute: async (input) => {
      executedReleases.push(input.version)
      return {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: `deployed:${input.version}` }],
      }
    },
  })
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

    const targetPluginId = await seedFiftyFilterConditions(page)
    const editedMiddleValue = await assertMiddleInputKeepsFocusWhileTyping(page)

    await page.getByRole('button', { name: '保存规则' }).click()
    await expect(page.getByTestId('filter-save-feedback')).toContainText(targetPluginId)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute(
      'data-status',
      'connected',
    )
    await page.getByRole('button', { name: '过滤器规则' }).click()

    const savedSidebarButton = page.getByRole('button', {
      name: new RegExp(`^${escapeRegExp(targetPluginId)}`),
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

    await page.getByTestId('filter-simulator-toggle-btn').click()
    await expect(page.getByTestId('dry-run-verdict')).toContainText('放行')
    expect(await page.locator('[data-explain-status="matched"]').count()).toBeGreaterThan(0)

    await selectCustomOption(page, page.getByLabel('模拟 scene'), 'direct')
    await expect(page.getByTestId('dry-run-verdict')).toContainText('拦截')
    expect(await page.locator('[data-explain-status="unmatched"]').count()).toBeGreaterThan(0)

    await selectCustomOption(page, page.getByLabel('模拟 scene'), 'channel')
    await selectCustomOption(page, page.getByLabel('条件字段').first(), 'guildId')
    await selectCustomOption(page, page.getByLabel('操作符').first(), 'regex')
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
    await page.getByRole('button', { name: '源码与历史' }).click()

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
    await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute(
      'data-status',
      'connected',
    )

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

  test('E2E-04: streams live agent.turnDelta in ChatPage and resolves a real Approval end-to-end', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    const executedReleases: string[] = []
    registerScriptedApprovalScenario(server.runtime, executedReleases)

    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '对话与审批' }).click()

    await page.getByLabel('对话输入框').fill('请部署 v2.4.0 版本')
    await page.getByRole('button', { name: '发送' }).click()

    // Approval card renders live in the approval strip with countdown badge and slide-over args
    await expect(page.getByText('待审批 1')).toBeVisible()
    const approvalCard = page.locator('[data-testid^="approval-card-"]').first()
    await expect(approvalCard).toContainText(E2E_APPROVAL_TOOL_NAME)
    await approvalCard.getByRole('button', { name: '查看完整参数' }).click()
    const argsSlideOver = page.getByTestId('approval-args-slide-over')
    await expect(argsSlideOver).toContainText('v2.4.0')
    await argsSlideOver.getByRole('button', { name: '关闭' }).click()
    expect(executedReleases).toHaveLength(0)

    await approvalCard.getByRole('button', { name: '批准' }).click()

    // Tool executes and final streaming response renders in timeline
    const conversationViewport = page.getByTestId(CONVERSATION_VIEWPORT_TEST_ID)
    const sessionRow = page.locator(ADMIN_SESSION_ROW_SELECTOR).first()
    await expect(conversationViewport.getByText(E2E_DEPLOY_REPLY_TEXT)).toBeVisible()
    expect(executedReleases).toEqual(['v2.4.0'])
    await expect(page.getByText(/^待审批 /)).toHaveCount(0)
    await expect(sessionRow).toContainText(E2E_AUTO_SUMMARY_TITLE)

    // Reload and verify persisted assistant message remains visible in session thread
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute(
      'data-status',
      'connected',
    )
    await page.getByRole('button', { name: '对话与审批' }).click()
    const historyToggle = page.getByRole('button', { name: '会话历史' })
    if ((await historyToggle.getAttribute('aria-pressed')) === 'false') {
      await historyToggle.click()
    }
    await expect(sessionRow).toContainText(E2E_AUTO_SUMMARY_TITLE)
    await sessionRow.click()
    await expect(conversationViewport.getByText(E2E_DEPLOY_REPLY_TEXT)).toBeVisible()
  })

  test('E2E-04B: hides MemoryPage navigation cleanly when @elysia-ai/plugin-memory is not mounted in Core', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    await signInWorkbench(page, server.baseUrl)
    await expect(page.getByRole('button', { name: '对话与审批' })).toBeVisible()
    await expect(page.getByRole('button', { name: '记忆浏览器' })).toHaveCount(0)
  })
})
