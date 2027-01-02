import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseService, EventSurface, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  createSecretRedactor,
  ElysiaRootConfigSchema,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentEventType,
  AgentService,
  type ContentBlock,
  ContentBlockType,
  createSessionDbHandle,
  createSessionSetTitleTool,
  EventAppender,
  extractUserTextForTitle,
  FinishReason,
  type LlmModelInfo,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  MAX_SEED_TITLE_CHARS,
  MAX_SESSION_TITLE_CHARS,
  type PrincipalRef,
  SESSION_SET_TITLE_TOOL_NAME,
  SESSION_TITLE_UPDATED_METADATA_KIND,
  SessionTitleUpdateSource,
  sanitizeSessionTitle,
  TurnExecutionMode,
  TurnPhase,
} from '../src/index.ts'

const PRIMARY_MODEL_ID = 'mock/title-v1'
const TEST_PROVIDER_ID = 'mock'
const TEST_PLATFORM = 'webui'
const TEST_BOT_ID = 'control-plane'
const TEST_CHANNEL_ID = 'console'
const OWNER_USER_ID = 'owner-1'
const BASE_TIMESTAMP_MS = 1_760_000_000_000
const CONTEXT_WINDOW_TOKENS = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const TEST_MAX_CONCURRENT_TURNS = 4
const TEST_MAX_QUEUED_TURNS = 4
const DISABLED_LLM_RETRIES = 0
const RM_MAX_RETRIES = 10
const RM_RETRY_DELAY_MS = 50
const CLEAN_EXIT_CODE = 0
const TEST_TEMP_PREFIX = 'elysia-agent-title-test-'
const FAKE_SECRET_VALUE = 'sk-proj-secret-title-998877665544'
const TITLE_SUMMARY_SYSTEM_MARKER = '标题提炼器'
const PLAN_MODE_DIRECTIVE_MARKER = '<plan-mode-directive>'
const REASONING_EFFORT_OFF = 'off' as const
const DEFAULT_ASSISTANT_REPLY = 'ok'
const AUTO_SUMMARY_TITLE = 'Gemini 模型配置指南'
const AGENT_DEFAULT_MODE_TITLE = '配置 Gemini Carbon 模型源'
const AGENT_PLAN_MODE_TITLE = '规划鉴权中间件重构方案'
const POLL_INTERVAL_MS = 10
const WAIT_TIMEOUT_MS = 2_000
const LEGACY_CLOCK_ADVANCE_MS = 60_000
const NEGATIVE_MAX_CHARS = -3
const TITLE_OVERFLOW_PADDING = 12
const CUSTOM_TRUNCATION_LIMIT = 10
const SINGLE_CHAR_LIMIT = 1
const IMAGE_PNG_MIME = 'image/png'
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgo='

const OWNER_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: OWNER_USER_ID,
  displayName: 'Owner',
  role: 'owner',
  isAdmin: true,
})

class TitleTestConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: {
        defaultModel: PRIMARY_MODEL_ID,
        maxConcurrentTurns: TEST_MAX_CONCURRENT_TURNS,
        maxQueuedTurnsPerSession: TEST_MAX_QUEUED_TURNS,
      },
    })
  }

  getSnapshot(): { readonly data: ReturnType<typeof ElysiaRootConfigSchema.parse> } {
    return { data: this.snapshotData }
  }

  listSecretKeys(): readonly string[] {
    return []
  }

  getSecret(_key: string): string | undefined {
    return undefined
  }
}

function buildModelInfo(): LlmModelInfo {
  return {
    id: PRIMARY_MODEL_ID,
    providerId: TEST_PROVIDER_ID,
    displayName: PRIMARY_MODEL_ID,
    capabilities: {
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      supportsPromptCache: false,
    },
  }
}

async function* yieldTextResponse(text: string): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: PRIMARY_MODEL_ID }
  yield { type: 'block_start', index: 0, blockType: ContentBlockType.TEXT }
  yield { type: 'text_delta', index: 0, text }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.STOP }
}

async function* yieldToolUseResponse(
  toolUseId: string,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): AsyncIterable<LlmStreamChunk> {
  yield { type: 'message_start', model: PRIMARY_MODEL_ID }
  yield {
    type: 'block_start',
    index: 0,
    blockType: ContentBlockType.TOOL_USE,
    toolUseId,
    toolName,
  }
  yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(args) }
  yield { type: 'block_stop', index: 0 }
  yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
}

function isAutoTitleSummaryRequest(request: LlmStreamRequest): boolean {
  return (
    request.reasoningEffort === REASONING_EFFORT_OFF &&
    (request.system?.some((section) => section.includes(TITLE_SUMMARY_SYSTEM_MARKER)) ?? false)
  )
}

function isPlanModeRequest(request: LlmStreamRequest): boolean {
  return request.system?.some((section) => section.includes(PLAN_MODE_DIRECTIVE_MARKER)) ?? false
}

function createDeferredPromise<TValue>(): {
  readonly promise: Promise<TValue>
  readonly resolve: (value: TValue) => void
} {
  let resolvePromise!: (value: TValue) => void
  const promise = new Promise<TValue>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

async function waitForCondition(predicate: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Timed out waiting for condition after ${String(WAIT_TIMEOUT_MS)}ms`)
}

const activeKernels: KernelHandle[] = []
const createdTempDirs: string[] = []

afterEach(async () => {
  for (const kernel of activeKernels.splice(0).reverse()) {
    await kernel.shutdown({
      reason: ShutdownReason.MANUAL,
      exitCode: CLEAN_EXIT_CODE,
    })
  }
  for (const dirPath of createdTempDirs.splice(0).reverse()) {
    await fs.rm(dirPath, {
      recursive: true,
      force: true,
      maxRetries: RM_MAX_RETRIES,
      retryDelay: RM_RETRY_DELAY_MS,
    })
  }
})

function createTestSession(agent: AgentService, conversationKey: string) {
  return agent.createSession({
    conversationKey,
    platform: TEST_PLATFORM,
    botId: TEST_BOT_ID,
    channelId: TEST_CHANNEL_ID,
    ownerUserId: OWNER_USER_ID,
  })
}

function loadTitleUpdatedEvents(appender: EventAppender, sessionId: string) {
  return appender.loadEventsByTypes(sessionId, [AgentEventType.SESSION_TITLE_UPDATED])
}

async function submitAndAwaitTurn(
  agent: AgentService,
  input: Parameters<AgentService['submitTurn']>[0],
) {
  const turnHandle = await agent.submitTurn(input)
  return turnHandle.done
}

async function createTitleHarness(options?: {
  readonly streamHandler?: (request: LlmStreamRequest) => AsyncIterable<LlmStreamChunk>
  readonly now?: () => number
}): Promise<{
  readonly agent: AgentService
  readonly appender: EventAppender
}> {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), TEST_TEMP_PREFIX))
  createdTempDirs.push(workspaceRoot)

  const kernel = createKernel({
    rootDir: workspaceRoot,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TitleTestConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
    defaultMaxRetries: DISABLED_LLM_RETRIES,
  })
  kernel.root.llm.registerProvider({
    id: TEST_PROVIDER_ID,
    displayName: TEST_PROVIDER_ID,
    listModels: () => [buildModelInfo()],
    stream: (request) =>
      options?.streamHandler
        ? options.streamHandler(request)
        : yieldTextResponse(DEFAULT_ASSISTANT_REPLY),
  })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
    workspaceRoot,
    redactor: createSecretRedactor([FAKE_SECRET_VALUE]),
    now: options?.now,
    loopConfig: {
      enableAutoTitleSummary: true,
      llmTransientMaxRetries: DISABLED_LLM_RETRIES,
      maxQueuedTurnsPerSession: TEST_MAX_QUEUED_TURNS,
    },
  })

  const dbHandle = createSessionDbHandle(kernel.root.db.kysely)
  const appender = new EventAppender({ db: dbHandle, ctx: kernel.root })
  const agent = kernel.root.agent as AgentService
  return { agent, appender }
}

describe('session-title-tool unit & branch coverage', () => {
  it('sanitizes context blocks, @ lines, prefixes, markdown headings, quotes, and newlines', () => {
    const noisyPrompt = [
      '<context>page=/settings</context>',
      '<workspace-context role="ui">route=/chat</workspace-context>',
      '@当前页面: /plugins/qq',
      '[Context: operator=owner]',
      '标题：### 「重构\n鉴权\t中间件」',
    ].join('\n')
    expect(sanitizeSessionTitle(noisyPrompt)).toBe('重构 鉴权 中间件')

    expect(sanitizeSessionTitle('"修复 RPC 超时"')).toBe('修复 RPC 超时')
    expect(sanitizeSessionTitle("'排查审批阻塞'")).toBe('排查审批阻塞')
    expect(sanitizeSessionTitle('《配置模型源》')).toBe('配置模型源')
    expect(sanitizeSessionTitle('“动态更新标题”')).toBe('动态更新标题')
    expect(sanitizeSessionTitle('‘测试单引号’')).toBe('测试单引号')
    expect(sanitizeSessionTitle('Title: # ## 整理工具链路')).toBe('## 整理工具链路')
  })

  it('handles empty, whitespace-only, non-positive maxChars, and truncation ellipsis branches', () => {
    expect(sanitizeSessionTitle('   \n\t  ')).toBeNull()
    expect(sanitizeSessionTitle('<context>only meta</context>\n@当前页面: /chat\n')).toBeNull()
    expect(sanitizeSessionTitle('valid title', 0)).toBeNull()
    expect(sanitizeSessionTitle('valid title', NEGATIVE_MAX_CHARS)).toBeNull()

    const longSeedInput =
      '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥一二三四五六七八'
    const seedTruncated = sanitizeSessionTitle(longSeedInput, MAX_SEED_TITLE_CHARS)
    expect(seedTruncated).toHaveLength(MAX_SEED_TITLE_CHARS)
    expect(seedTruncated?.endsWith('…')).toBe(true)

    const defaultMaxInput = 'a'.repeat(MAX_SESSION_TITLE_CHARS + TITLE_OVERFLOW_PADDING)
    const defaultTruncated = sanitizeSessionTitle(defaultMaxInput)
    expect(defaultTruncated).toBe(`${'a'.repeat(MAX_SESSION_TITLE_CHARS - 1)}…`)

    const customLimitNoEllipsis = sanitizeSessionTitle('abcdefghijklmno', CUSTOM_TRUNCATION_LIMIT)
    expect(customLimitNoEllipsis).toBe('abcdefghij')

    const explicitNoEllipsis = sanitizeSessionTitle(longSeedInput, MAX_SEED_TITLE_CHARS, {
      shouldAppendEllipsis: false,
    })
    expect(explicitNoEllipsis).toHaveLength(MAX_SEED_TITLE_CHARS)
    expect(explicitNoEllipsis?.endsWith('…')).toBe(false)

    const singleCharLimit = sanitizeSessionTitle('abcdef', SINGLE_CHAR_LIMIT, {
      shouldAppendEllipsis: true,
    })
    expect(singleCharLimit).toBe('a')
  })

  it('extracts human text from content blocks with context stripping and attachment fallbacks', () => {
    const contextOnlyBlocks: readonly ContentBlock[] = [
      { type: ContentBlockType.TEXT, text: '<context>meta</context>\n@当前页面: /chat' },
    ]
    expect(extractUserTextForTitle(contextOnlyBlocks)).toBeNull()
    expect(extractUserTextForTitle([])).toBeNull()

    const textAfterContext: readonly ContentBlock[] = [
      { type: ContentBlockType.TEXT, text: '<workspace-context>nav</workspace-context>' },
      { type: ContentBlockType.IMAGE, mimeType: IMAGE_PNG_MIME, dataBase64: SAMPLE_PNG_BASE64 },
      { type: ContentBlockType.TEXT, text: '  [Context: ui]\n排查内存泄漏问题  ' },
    ]
    expect(extractUserTextForTitle(textAfterContext)).toBe('排查内存泄漏问题')

    const imageOnlyBlocks: readonly ContentBlock[] = [
      { type: ContentBlockType.IMAGE, mimeType: IMAGE_PNG_MIME, dataBase64: SAMPLE_PNG_BASE64 },
      {
        type: ContentBlockType.FILE,
        mimeType: 'text/plain',
        name: 'ignored-second.txt',
        ref: 'ref-1',
      },
    ]
    expect(extractUserTextForTitle(imageOnlyBlocks)).toBe('[图片]')

    const namedFileBlocks: readonly ContentBlock[] = [
      {
        type: ContentBlockType.FILE,
        mimeType: 'text/markdown',
        name: '  architecture.md  ',
        ref: 'ref-2',
      },
    ]
    expect(extractUserTextForTitle(namedFileBlocks)).toBe('architecture.md')

    const unnamedFileBlocks: readonly ContentBlock[] = [
      { type: ContentBlockType.FILE, mimeType: 'application/octet-stream', name: '   ', ref: 'r' },
    ]
    expect(extractUserTextForTitle(unnamedFileBlocks)).toBe('[附件]')
  })

  it('executes createSessionSetTitleTool with expected metadata and callback arguments', async () => {
    const onSetTitle = vi.fn(async () => AGENT_DEFAULT_MODE_TITLE)
    const tool = createSessionSetTitleTool({ onSetTitle })

    expect(tool.name).toBe(SESSION_SET_TITLE_TOOL_NAME)
    expect(tool.readOnly).toBe(true)
    expect(tool.destructive).toBe(false)

    const result = await tool.execute(
      { title: AGENT_DEFAULT_MODE_TITLE },
      {
        sessionId: 'sess-1',
        turnId: 'turn-1',
        stepId: 'step-1',
        toolCallId: 'call-1',
        principal: OWNER_PRINCIPAL,
        signal: new AbortController().signal,
        sandboxMode: 'off',
        escalated: false,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
      },
    )

    expect(onSetTitle).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      rawTitle: AGENT_DEFAULT_MODE_TITLE,
    })
    expect(result.ok).toBe(true)
    expect(result.metadata).toEqual({
      kind: SESSION_TITLE_UPDATED_METADATA_KIND,
      title: AGENT_DEFAULT_MODE_TITLE,
    })
  })
})

describe('AgentService session title lifecycle regressions', () => {
  it('seeds a redacted initial title immediately and updates via background auto_summary after Turn 1', async () => {
    const firstTurnGate = createDeferredPromise<void>()
    let summaryCallCount = 0

    const { agent, appender } = await createTitleHarness({
      streamHandler: async function* (request) {
        if (isAutoTitleSummaryRequest(request)) {
          summaryCallCount += 1
          yield* yieldTextResponse(`"${AUTO_SUMMARY_TITLE}"`)
          return
        }
        await firstTurnGate.promise
        yield* yieldTextResponse('已完成 Gemini 模型源配置说明。')
      },
    })

    const session = await createTestSession(agent, 'title:stage1-stage2')
    const turnHandle = await agent.submitTurn({
      sessionId: session.id,
      principal: OWNER_PRINCIPAL,
      content: [
        {
          type: ContentBlockType.TEXT,
          text: `<workspace-context>/models</workspace-context>\n请帮我配置密钥 ${FAKE_SECRET_VALUE} 的 Gemini 模型`,
        },
      ],
    })

    // Stage 1: seed title must already exist and be redacted before Turn 1 finishes.
    const initialTitles = await agent.resolveSessionTitles([session.id])
    const seedTitle = initialTitles.get(session.id)
    expect(seedTitle).toContain('请帮我配置密钥')
    expect(seedTitle).not.toContain(FAKE_SECRET_VALUE)
    expect(summaryCallCount).toBe(0)

    firstTurnGate.resolve()
    const outcome = await turnHandle.done
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)

    // Stage 2: background llm.complete promotes title to concise auto_summary.
    await waitForCondition(async () => {
      const titles = await agent.resolveSessionTitles([session.id])
      return titles.get(session.id) === AUTO_SUMMARY_TITLE
    })

    const titleEvents = await loadTitleUpdatedEvents(appender, session.id)
    expect(titleEvents.map((event) => event.payload.source)).toEqual([
      SessionTitleUpdateSource.INITIAL,
      SessionTitleUpdateSource.AUTO_SUMMARY,
    ])
    expect(summaryCallCount).toBe(1)
  })

  it('allows session_set_title without approval in both default and plan modes and prevents auto_summary overwrite', async () => {
    const turnStepByMode = new Map<string, number>()
    let summaryCallCount = 0

    const { agent, appender } = await createTitleHarness({
      streamHandler: async function* (request) {
        if (isAutoTitleSummaryRequest(request)) {
          summaryCallCount += 1
          yield* yieldTextResponse('不应覆盖的自动摘要标题')
          return
        }
        const isPlan = isPlanModeRequest(request)
        const modeKey = isPlan ? 'plan' : 'default'
        const stepNumber = (turnStepByMode.get(modeKey) ?? 0) + 1
        turnStepByMode.set(modeKey, stepNumber)

        if (stepNumber === 1) {
          const desiredTitle = isPlan ? AGENT_PLAN_MODE_TITLE : AGENT_DEFAULT_MODE_TITLE
          yield* yieldToolUseResponse(`call-title-${modeKey}`, SESSION_SET_TITLE_TOOL_NAME, {
            title: desiredTitle,
          })
          return
        }
        yield* yieldTextResponse(isPlan ? '规划标题已设置。' : '默认模式标题已设置。')
      },
    })

    const defaultSession = await createTestSession(agent, 'title:agent-default')
    const defaultOutcome = await submitAndAwaitTurn(agent, {
      sessionId: defaultSession.id,
      principal: OWNER_PRINCIPAL,
      executionMode: TurnExecutionMode.DEFAULT,
      content: [{ type: ContentBlockType.TEXT, text: '帮我配置 Gemini Carbon 模型源' }],
    })
    expect(defaultOutcome.finalPhase).toBe(TurnPhase.COMPLETED)

    const planSession = await createTestSession(agent, 'title:agent-plan')
    const planOutcome = await submitAndAwaitTurn(agent, {
      sessionId: planSession.id,
      principal: OWNER_PRINCIPAL,
      executionMode: TurnExecutionMode.PLAN,
      content: [{ type: ContentBlockType.TEXT, text: '帮我规划鉴权中间件重构方案' }],
    })
    expect(planOutcome.finalPhase).toBe(TurnPhase.COMPLETED)

    const resolvedTitles = await agent.resolveSessionTitles([defaultSession.id, planSession.id])
    expect(resolvedTitles.get(defaultSession.id)).toBe(AGENT_DEFAULT_MODE_TITLE)
    expect(resolvedTitles.get(planSession.id)).toBe(AGENT_PLAN_MODE_TITLE)
    expect(summaryCallCount).toBe(0)

    const defaultApprovals = await appender.loadEventsByTypes(defaultSession.id, [
      AgentEventType.TOOL_APPROVAL_REQUESTED,
    ])
    const planApprovals = await appender.loadEventsByTypes(planSession.id, [
      AgentEventType.TOOL_APPROVAL_REQUESTED,
    ])
    expect(defaultApprovals).toHaveLength(0)
    expect(planApprovals).toHaveLength(0)

    const defaultTitleEvents = await loadTitleUpdatedEvents(appender, defaultSession.id)
    const planTitleEvents = await loadTitleUpdatedEvents(appender, planSession.id)
    expect(defaultTitleEvents.at(-1)?.payload).toEqual({
      title: AGENT_DEFAULT_MODE_TITLE,
      source: SessionTitleUpdateSource.AGENT,
    })
    expect(planTitleEvents.at(-1)?.payload).toEqual({
      title: AGENT_PLAN_MODE_TITLE,
      source: SessionTitleUpdateSource.AGENT,
    })
  })

  it('derives redacted fallback title for legacy sessions without altering updatedAt and inherits it on forkSession', async () => {
    let currentClockMs = BASE_TIMESTAMP_MS
    const { agent, appender } = await createTitleHarness({
      now: () => currentClockMs,
    })

    const legacySession = await createTestSession(agent, 'title:legacy')
    await appender.append({
      sessionId: legacySession.id,
      turnId: 'legacy-turn-1',
      stepId: null,
      type: AgentEventType.USER_MESSAGE,
      surface: EventSurface.APPEND,
      payload: {
        content: [
          {
            type: ContentBlockType.TEXT,
            text: `<context>legacy</context>\n排查密钥 ${FAKE_SECRET_VALUE} 引发的超时问题`,
          },
        ],
      },
      createdAt: currentClockMs,
    })
    const beforeReadSession = await appender.getSession(legacySession.id)
    expect(beforeReadSession).not.toBeNull()

    currentClockMs += LEGACY_CLOCK_ADVANCE_MS
    const legacyTitleEvents = await loadTitleUpdatedEvents(appender, legacySession.id)
    expect(legacyTitleEvents).toHaveLength(0)

    const resolvedLegacy = await agent.resolveSessionTitles([legacySession.id])
    const expectedTitle = resolvedLegacy.get(legacySession.id)
    expect(expectedTitle).toContain('排查密钥')
    expect(expectedTitle).not.toContain(FAKE_SECRET_VALUE)

    const legacyThread = await agent.getThread(legacySession.id)
    expect(legacyThread?.session.title).toBe(expectedTitle)
    expect(legacyThread?.session.updatedAt).toBe(beforeReadSession?.updatedAt)

    const forkedSession = await agent.forkSession(legacySession.id, {
      conversationKey: 'title:legacy-fork',
      platform: TEST_PLATFORM,
      botId: TEST_BOT_ID,
      channelId: TEST_CHANNEL_ID,
      ownerUserId: OWNER_USER_ID,
    })
    expect(forkedSession.title).toBe(expectedTitle)
    const forkedTitleEvents = await loadTitleUpdatedEvents(appender, forkedSession.id)
    expect(forkedTitleEvents.map((event) => event.payload)).toEqual([
      {
        title: expectedTitle,
        source: SessionTitleUpdateSource.INITIAL,
      },
    ])
  })
})
