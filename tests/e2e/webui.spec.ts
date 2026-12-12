import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ContentBlockType,
  FinishReason,
  type LlmStreamChunk,
  ToolApprovalPolicy,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel, RootChildGroup } from '@elysia-ai/kernel'
import {
  createLiveStudioServiceClass,
  type LiveStudioService,
  OverlayViewKind,
} from '@elysia-ai/plugin-live-studio'
import { createLive2dPlugin, type Live2dService } from '@elysia-ai/plugin-live2d'
import { createMemoryPlugin } from '@elysia-ai/plugin-memory'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test'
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
const PERSISTED_PLUGIN_ID = 'e2e-jukebox'
const REDOS_MALICIOUS_PATTERN = '(a+)+$'
const REDOS_ATTACK_INPUT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!'
const MAX_REDOS_RESPONSE_MS = 1_000
const UNSAVED_DRAFT_DB_URL = 'file:./data/unsaved-browser-draft.db'
const WS_SIMULATED_RESTART_CODE = 1012
const WS_SIMULATED_RESTART_REASON = 'Simulated control-plane WS reset'
const E2E_MOCK_MODEL_ID = 'e2e/mock-stream-model'
const E2E_APPROVAL_TOOL_NAME = 'e2e.deploy_release'
const STREAM_DELTA_PAUSE_MS = 120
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
    agent: {
      defaultModel: E2E_MOCK_MODEL_ID,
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

  test('E2E-04: streams live agent.turnDelta in ChatPage and resolves a real Approval end-to-end', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    const executedReleases: string[] = []
    let llmCallIndex = 0

    server.runtime.kernel.root.llm.registerProvider({
      id: 'e2e',
      displayName: 'E2E Scripted Streaming LLM',
      listModels: () => [
        {
          id: E2E_MOCK_MODEL_ID,
          providerId: 'e2e',
          displayName: 'E2E Stream Model',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 1_024,
            supportsVision: false,
            supportsTools: true,
            supportsThinking: true,
            supportsPromptCache: false,
          },
        },
      ],
      stream: async function* (): AsyncIterable<LlmStreamChunk> {
        llmCallIndex += 1
        if (llmCallIndex === 1) {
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
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: '部署 ' }
        await new Promise((resolve) => setTimeout(resolve, STREAM_DELTA_PAUSE_MS))
        yield { type: 'text_delta', index: 0, text: 'v2.4.0 已通过审批并完成！' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    })

    server.runtime.agent?.registerTool({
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

    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '对话与审批' }).click()

    await page.getByLabel('对话输入框').fill('请部署 v2.4.0 版本')
    await page.getByRole('button', { name: '发送' }).click()

    // Approval card renders live in the ChatPage approval center with countdown badge
    await expect(page.getByText('跨端同步审批中心 (1 项待裁决)')).toBeVisible()
    const approvalCard = page.locator('[data-testid^="approval-card-"]').first()
    await expect(approvalCard).toContainText(E2E_APPROVAL_TOOL_NAME)
    await expect(approvalCard).toContainText('v2.4.0')
    expect(executedReleases).toHaveLength(0)

    await approvalCard.getByRole('button', { name: '批准' }).click()

    // Tool executes and final streaming response renders in timeline
    await expect(page.getByText('部署 v2.4.0 已通过审批并完成！')).toBeVisible()
    expect(executedReleases).toEqual(['v2.4.0'])
    await expect(page.getByText('跨端同步审批中心')).toHaveCount(0)

    // Reload and verify persisted assistant message remains visible in session thread
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')
    await page.getByRole('button', { name: '对话与审批' }).click()
    await page.getByRole('button', { name: /^webui:cfg_admin_token:/ }).click()
    await expect(page.getByText('部署 v2.4.0 已通过审批并完成！')).toBeVisible()
  })

  test('E2E-05: performs full 4-dimension MemoryPage CRUD, privacy filtering, and reload persistence', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    await server.runtime.kernel.mountRootChild(RootChildGroup.BUSINESS, createMemoryPlugin())
    await signInWorkbench(page, server.baseUrl)
    await page.getByRole('button', { name: '记忆浏览器' }).click()

    // Create a private user-scoped preference memory
    await page.getByTestId('memory-create-button').click()
    const editorDialog = page.getByTestId('memory-editor-dialog')
    await expect(editorDialog).toBeVisible()
    await editorDialog.getByLabel('记忆维度', { exact: true }).selectOption('user')
    await editorDialog.getByLabel('记忆命名空间 ID', { exact: true }).fill('u-e2e-42')
    await editorDialog.getByLabel('记忆分类', { exact: true }).selectOption('preference')
    await editorDialog.getByLabel('记忆可见性', { exact: true }).selectOption('private')
    await editorDialog.getByLabel('记忆标题', { exact: true }).fill('喜欢抹茶拿铁')
    await editorDialog.getByLabel('记忆正文', { exact: true }).fill('用户偏好无糖冰抹茶拿铁')
    await editorDialog.getByTestId('memory-save-button').click()

    await expect(page.getByText('喜欢抹茶拿铁')).toBeVisible()
    await expect(page.getByText('user:u-e2e-42')).toBeVisible()

    // Privacy filter hides and restores private memory accurately
    await page.getByLabel('包含私密记忆').uncheck()
    await expect(page.getByText('喜欢抹茶拿铁')).toHaveCount(0)
    await page.getByLabel('包含私密记忆').check()
    await expect(page.getByText('喜欢抹茶拿铁')).toBeVisible()

    // Edit memory title and verify persistence across reload + tab filter
    await page.getByLabel('编辑记忆 喜欢抹茶拿铁').click()
    await page.getByLabel('记忆标题').fill('喜欢宇治抹茶')
    await page.getByTestId('memory-save-button').click()
    await expect(page.getByText('喜欢宇治抹茶')).toBeVisible()

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('ws-status-indicator')).toContainText('connected')
    await page.getByRole('button', { name: '记忆浏览器' }).click()
    await page.getByRole('tab', { name: '用户 (user)' }).click()
    await expect(page.getByText('喜欢宇治抹茶')).toBeVisible()

    // Delete memory via ConfirmDialog and confirm empty state
    await page.getByLabel('删除记忆 喜欢宇治抹茶').click()
    await page.getByRole('button', { name: '确认删除' }).click()
    await expect(page.getByText('喜欢宇治抹茶')).toHaveCount(0)
  })

  test('E2E-06: renders OBS /overlay/live2d WebGL canvas and streams live lip-sync and subtitles over WS', async ({
    page,
  }) => {
    server = await startLiveWebuiServer()
    const kernel = server.runtime.kernel
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: server.workspace.rootDir }),
      { standaloneEnabled: false, token: 'e2e-live2d-internal-token' },
    )
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLiveStudioServiceClass({ danmakuPacingMs: 0 }),
    )

    const live2d = kernel.root.get('live2d', true) as Live2dService
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService
    const issued = await liveStudio.issueOverlayToken({
      label: 'E2E OBS Live2D Overlay',
      views: [OverlayViewKind.LIVE2D],
    })

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.goto(
      `${server.baseUrl}/overlay/live2d?token=${encodeURIComponent(issued.rawToken)}`,
      {
        waitUntil: 'domcontentloaded',
      },
    )

    const canvas = page.locator('#live2d-canvas')
    await expect(canvas).toBeVisible()
    const box = await canvas.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThan(0)
    expect(box?.height ?? 0).toBeGreaterThan(0)
    await expect(page.locator('#backend-badge')).toHaveText('webgl-preview')

    // Wait for overlay WebSocket to connect, then push live lip-sync + subtitle frames
    await expect
      .poll(() => liveStudio.getRuntimeStats().connectedOverlays, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1)

    // Seed a valid minimal texture model and assert the WebGL2 canvas actually paints non-transparent pixels.
    const modelDir = path.join(server.workspace.rootDir, 'data', 'models', 'demo')
    await fs.mkdir(modelDir, { recursive: true })
    // Valid 1x1 opaque pink PNG (67 bytes)
    const solidPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
      'base64',
    )
    await fs.writeFile(path.join(modelDir, 'tex.png'), solidPng)
    await fs.writeFile(path.join(modelDir, 'demo.moc3'), Buffer.from('MOC3\0\0\0\x04demo'))
    await fs.writeFile(
      path.join(modelDir, 'demo.model3.json'),
      JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'demo.moc3', Textures: ['tex.png'] },
      }),
    )
    await live2d.loadModel('demo/demo.model3.json')
    expect(live2d.getWebglState().model.loaded).toBe(true)

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            interface BrowserCanvasLike {
              readonly width: number
              readonly height: number
              getContext(kind: string): {
                readonly RGBA: number
                readonly UNSIGNED_BYTE: number
                readPixels(
                  x: number,
                  y: number,
                  w: number,
                  h: number,
                  format: number,
                  type: number,
                  pixels: Uint8Array,
                ): void
              } | null
            }
            const doc = (
              globalThis as unknown as {
                readonly document?: { getElementById(id: string): BrowserCanvasLike | null }
              }
            ).document
            const el = doc?.getElementById('live2d-canvas') ?? null
            if (!el || el.width === 0 || el.height === 0) return 0
            const gl = el.getContext('webgl2') ?? el.getContext('webgl')
            if (!gl) return 0
            const px = new Uint8Array(4)
            gl.readPixels(
              Math.floor(el.width / 2),
              Math.floor(el.height / 2),
              1,
              1,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              px,
            )
            return px[3] ?? 0
          }),
        { timeout: 5_000 },
      )
      .toBeGreaterThan(0)

    live2d.sendLipSync(0.85)
    await live2d.showDisplay({ text: 'Live2D WebGL 实时联调成功！', durationMs: 10_000 })

    await expect(page.locator('#mouth-value')).toHaveText('85%')
    await expect(page.locator('#subtitle')).toHaveText('Live2D WebGL 实时联调成功！')
    expect(pageErrors).toEqual([])
  })
})
