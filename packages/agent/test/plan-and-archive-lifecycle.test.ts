import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseService, EventSurface, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaError,
  ElysiaRootConfigSchema,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentErrorCode,
  type AgentEventRecord,
  AgentEventType,
  AgentService,
  ContentBlockType,
  createBuiltinPlanTools,
  createEnterPlanModeTool,
  createExitPlanModeTool,
  createSessionDbHandle,
  ENTER_PLAN_MODE_TOOL_NAME,
  EventAppender,
  EXIT_PLAN_MODE_TOOL_NAME,
  FinishReason,
  type LlmModelInfo,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  listUnresolvedPlanIdsFromEvents,
  PLAN_SUBMITTED_METADATA_KIND,
  PLAN_TRANSITION_METADATA_KIND,
  PlanResolution,
  type PrincipalRef,
  parseSubmittedPlanEvent,
  resolveLatestExecutionModeFromEvents,
  SandboxMode,
  SessionErrorCode,
  supersedePendingSessionPlans,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolRiskLevel,
  type ToolRunContext,
  TurnExecutionMode,
  TurnPhase,
} from '../src/index.ts'

const PRIMARY_MODEL_ID = 'mock/plan-v1'
const TEST_PROVIDER_ID = 'mock'
const TEST_PLATFORM = 'webui'
const TEST_BOT_ID = 'control-plane'
const TEST_CHANNEL_ID = 'console'
const OWNER_USER_ID = 'owner-1'
const BASE_TIMESTAMP_MS = 1_760_000_000_000
const INITIAL_UPDATED_AT_MS = 1_760_000_100_000
const LATER_TIMESTAMP_MS = 1_760_000_900_000
const RESOLVED_TIMESTAMP_MS = 1_760_000_500_000
const CONTEXT_WINDOW_TOKENS = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const TEST_MAX_CONCURRENT_TURNS = 4
const TEST_MAX_QUEUED_TURNS = 4
const DISABLED_LLM_RETRIES = 0
const RM_MAX_RETRIES = 10
const RM_RETRY_DELAY_MS = 50
const CLEAN_EXIT_CODE = 0
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const TEST_TEMP_PREFIX = 'elysia-agent-plan-test-'
const PLAN_DIR_SEGMENT = '.elysia'
const PLANS_SUBDIR_SEGMENT = 'plans'
const PLAN_FILE_PREFIX = 'plan-'
const PLAN_FILE_SUFFIX = '.md'
const SAFE_SESSION_FILENAME_PATTERN = /[^a-zA-Z0-9_-]/g
const MUTATING_TOOL_NAME = 'workspace_mutate'
const READ_TOOL_NAME = 'workspace_read'
const ENTER_PLAN_CALL_ID = 'call-enter-plan-1'
const EXIT_PLAN_CALL_ID = 'call-exit-plan-1'
const SECOND_EXIT_PLAN_CALL_ID = 'call-exit-plan-2'
const PLAN_TITLE = '测试方案'
const PLAN_MARKDOWN = '1. 读取\n2. 修改'
const ENTER_PLAN_REASON = 'multi-file refactor'
const PLAN_MODE_DIRECTIVE_TAG = '<plan-mode-directive>'
const APPROVED_PLAN_TAG = `<approved-plan title="${PLAN_TITLE}">`

const OWNER_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: OWNER_USER_ID,
  displayName: 'Owner',
  role: 'owner',
  isAdmin: true,
})

class PlanTestConfigService extends Service {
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

function createMockToolRunContext(options?: {
  readonly executionMode?: TurnExecutionMode
  readonly toolCallId?: string
}): ToolRunContext {
  return {
    sessionId: 'sess-plan-unit',
    turnId: 'turn-plan-unit',
    stepId: 'step-plan-unit',
    toolCallId: options?.toolCallId ?? 'call-plan-unit',
    principal: OWNER_PRINCIPAL,
    signal: new AbortController().signal,
    sandboxMode: SandboxMode.OFF,
    escalated: false,
    ...(options?.executionMode !== undefined ? { executionMode: options.executionMode } : {}),
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  }
}

function createEventRecord(
  seq: number,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>>,
): AgentEventRecord {
  return Object.freeze({
    sessionId: 'sess-plan-unit',
    seq,
    turnId: 'turn-plan-unit',
    stepId: null,
    type,
    surface: EventSurface.APPEND,
    payload,
    createdAt: BASE_TIMESTAMP_MS + seq,
  })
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

function getFirstTextBlock(
  content: readonly { readonly type: string; readonly text?: string }[],
): string {
  const first = content[0]
  return first !== undefined && first.type === 'text' ? (first.text ?? '') : ''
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

async function createPlanHarness(options?: {
  readonly streamFn?: (req: LlmStreamRequest) => AsyncIterable<LlmStreamChunk>
}): Promise<{
  readonly workspaceRoot: string
  readonly kernel: KernelHandle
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

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, PlanTestConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
    defaultMaxRetries: DISABLED_LLM_RETRIES,
  })
  kernel.root.llm.registerProvider({
    id: TEST_PROVIDER_ID,
    displayName: TEST_PROVIDER_ID,
    listModels: () => [buildModelInfo()],
    stream: (req) => (options?.streamFn ? options.streamFn(req) : yieldTextResponse('ok')),
  })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
    workspaceRoot,
    loopConfig: {
      llmTransientMaxRetries: DISABLED_LLM_RETRIES,
      maxQueuedTurnsPerSession: TEST_MAX_QUEUED_TURNS,
    },
  })

  const dbHandle = createSessionDbHandle(kernel.root.db.kysely)
  const appender = new EventAppender({ db: dbHandle, ctx: kernel.root })
  const agent = kernel.root.agent as AgentService
  return { workspaceRoot, kernel, agent, appender }
}

describe('plan-tools unit & branch coverage', () => {
  it('executes enter_plan_mode in default (with/without reason) and plan modes', async () => {
    const enterTool = createEnterPlanModeTool()
    expect(enterTool.name).toBe(ENTER_PLAN_MODE_TOOL_NAME)
    expect(enterTool.readOnly).toBe(true)

    const withReason = await enterTool.execute(
      { reason: `  ${ENTER_PLAN_REASON}  ` },
      createMockToolRunContext({ executionMode: TurnExecutionMode.DEFAULT }),
    )
    expect(withReason.ok).toBe(true)
    expect(withReason.metadata).toEqual({
      kind: PLAN_TRANSITION_METADATA_KIND,
      targetMode: TurnExecutionMode.PLAN,
      reason: ENTER_PLAN_REASON,
    })

    const withoutReason = await enterTool.execute(
      {},
      createMockToolRunContext({ executionMode: TurnExecutionMode.DEFAULT }),
    )
    expect(withoutReason.ok).toBe(true)
    expect(withoutReason.metadata).toEqual({
      kind: PLAN_TRANSITION_METADATA_KIND,
      targetMode: TurnExecutionMode.PLAN,
    })

    const whitespaceReason = await enterTool.execute(
      { reason: '   ' },
      createMockToolRunContext({ executionMode: TurnExecutionMode.DEFAULT }),
    )
    expect(whitespaceReason.metadata).toEqual({
      kind: PLAN_TRANSITION_METADATA_KIND,
      targetMode: TurnExecutionMode.PLAN,
    })

    const alreadyActive = await enterTool.execute(
      { reason: 'ignored while active' },
      createMockToolRunContext({ executionMode: TurnExecutionMode.PLAN }),
    )
    expect(alreadyActive.ok).toBe(true)
    expect(alreadyActive.metadata).toEqual({
      kind: PLAN_TRANSITION_METADATA_KIND,
      targetMode: TurnExecutionMode.PLAN,
      isAlreadyActive: true,
    })
    expect(getFirstTextBlock(alreadyActive.content)).toContain('Already in Plan mode')
  })

  it('executes exit_plan_mode rejecting non-plan mode and submitting in plan mode', async () => {
    const exitTool = createExitPlanModeTool()
    expect(exitTool.name).toBe(EXIT_PLAN_MODE_TOOL_NAME)
    expect(exitTool.stopTurnOnSuccess).toBe(true)

    const deniedDefault = await exitTool.execute(
      { title: PLAN_TITLE, plan: PLAN_MARKDOWN },
      createMockToolRunContext({ executionMode: TurnExecutionMode.DEFAULT }),
    )
    expect(deniedDefault.ok).toBe(false)
    expect(deniedDefault.errorCode).toBe(ToolErrorCode.INVALID_INPUT)
    expect(deniedDefault.isRetryable).toBe(false)

    const deniedUndefined = await exitTool.execute(
      { title: PLAN_TITLE, plan: PLAN_MARKDOWN },
      createMockToolRunContext(),
    )
    expect(deniedUndefined.ok).toBe(false)
    expect(deniedUndefined.errorCode).toBe(ToolErrorCode.INVALID_INPUT)

    const submitted = await exitTool.execute(
      { title: PLAN_TITLE, plan: PLAN_MARKDOWN },
      createMockToolRunContext({
        executionMode: TurnExecutionMode.PLAN,
        toolCallId: EXIT_PLAN_CALL_ID,
      }),
    )
    expect(submitted.ok).toBe(true)
    expect(submitted.errorCode).toBeUndefined()
    expect(submitted.isRetryable).toBeUndefined()
    expect(submitted.metadata).toEqual({
      kind: PLAN_SUBMITTED_METADATA_KIND,
      planId: EXIT_PLAN_CALL_ID,
      title: PLAN_TITLE,
      plan: PLAN_MARKDOWN,
    })
    expect(getFirstTextBlock(submitted.content)).toContain(PLAN_TITLE)

    const builtinTools = createBuiltinPlanTools()
    expect(Object.isFrozen(builtinTools)).toBe(true)
    expect(builtinTools.map((tool) => tool.name)).toEqual([
      ENTER_PLAN_MODE_TOOL_NAME,
      EXIT_PLAN_MODE_TOOL_NAME,
    ])
  })

  it('parses submitted plans, lists unresolved IDs, and resolves latest execution mode', () => {
    const validSubmitted = createEventRecord(1, AgentEventType.PLAN_SUBMITTED, {
      planId: 'plan-1',
      title: 'Title 1',
      plan: 'Step 1',
    })
    expect(parseSubmittedPlanEvent(validSubmitted)).toEqual({
      seq: 1,
      planId: 'plan-1',
      title: 'Title 1',
      plan: 'Step 1',
    })

    expect(
      parseSubmittedPlanEvent(createEventRecord(2, AgentEventType.USER_MESSAGE, { planId: 'x' })),
    ).toBeNull()
    expect(
      parseSubmittedPlanEvent(
        createEventRecord(
          3,
          AgentEventType.PLAN_SUBMITTED,
          null as unknown as Record<string, unknown>,
        ),
      ),
    ).toBeNull()
    expect(
      parseSubmittedPlanEvent(
        createEventRecord(4, AgentEventType.PLAN_SUBMITTED, {
          planId: '',
          title: 'Valid',
          plan: 'Body',
        }),
      ),
    ).toBeNull()
    expect(
      parseSubmittedPlanEvent(
        createEventRecord(5, AgentEventType.PLAN_SUBMITTED, {
          planId: 'plan-bad-title',
          title: 123,
          plan: 'Body',
        }),
      ),
    ).toBeNull()
    expect(
      parseSubmittedPlanEvent(
        createEventRecord(6, AgentEventType.PLAN_SUBMITTED, {
          planId: 'plan-bad-body',
          title: 'Title',
          plan: '',
        }),
      ),
    ).toBeNull()

    const events: readonly AgentEventRecord[] = [
      validSubmitted,
      createEventRecord(2, AgentEventType.PLAN_SUBMITTED, {
        planId: 'plan-2',
        title: 'Title 2',
        plan: 'Step 2',
      }),
      createEventRecord(3, AgentEventType.PLAN_SUBMITTED, {
        planId: 'plan-2',
        title: 'Title 2 duplicate',
        plan: 'Step 2 duplicate',
      }),
      createEventRecord(4, AgentEventType.PLAN_SUBMITTED, {
        planId: '',
        title: 'bad',
        plan: 'bad',
      }),
      createEventRecord(
        5,
        AgentEventType.PLAN_RESOLVED,
        null as unknown as Record<string, unknown>,
      ),
      createEventRecord(6, AgentEventType.PLAN_RESOLVED, { planId: '' }),
      createEventRecord(7, AgentEventType.PLAN_RESOLVED, {
        planId: 'plan-1',
        resolution: PlanResolution.EXECUTED,
      }),
    ]
    expect(listUnresolvedPlanIdsFromEvents(events)).toEqual(['plan-2'])
    expect(listUnresolvedPlanIdsFromEvents([])).toEqual([])

    expect(resolveLatestExecutionModeFromEvents([])).toBeUndefined()
    expect(
      resolveLatestExecutionModeFromEvents([
        createEventRecord(1, AgentEventType.USER_MESSAGE, {
          executionMode: TurnExecutionMode.PLAN,
        }),
        createEventRecord(
          2,
          AgentEventType.SESSION_MODE_CHANGED,
          null as unknown as Record<string, unknown>,
        ),
        createEventRecord(3, AgentEventType.SESSION_MODE_CHANGED, { executionMode: 42 }),
        createEventRecord(4, AgentEventType.SESSION_MODE_CHANGED, { executionMode: 'invalid' }),
      ]),
    ).toBeUndefined()
    expect(
      resolveLatestExecutionModeFromEvents([
        createEventRecord(1, AgentEventType.SESSION_MODE_CHANGED, {
          executionMode: TurnExecutionMode.PLAN,
        }),
        createEventRecord(2, AgentEventType.SESSION_MODE_CHANGED, {
          executionMode: TurnExecutionMode.DEFAULT,
        }),
        createEventRecord(3, AgentEventType.SESSION_MODE_CHANGED, { executionMode: 'unknown' }),
      ]),
    ).toBe(TurnExecutionMode.DEFAULT)
  })

  it('supersedePendingSessionPlans handles empty state and marks unresolved plans superseded', async () => {
    const { agent, appender } = await createPlanHarness()
    const session = await createTestSession(agent, 'webui:supersede-unit')

    const noneSuperseded = await supersedePendingSessionPlans(
      appender,
      session.id,
      'turn-empty',
      RESOLVED_TIMESTAMP_MS,
    )
    expect(noneSuperseded).toEqual([])

    await appender.appendBatchInSession(session.id, [
      {
        sessionId: session.id,
        turnId: 'turn-sub-1',
        stepId: 'step-1',
        type: AgentEventType.PLAN_SUBMITTED,
        surface: EventSurface.APPEND,
        payload: { planId: 'p-1', title: 'P1', plan: 'Body 1' },
        createdAt: BASE_TIMESTAMP_MS,
      },
      {
        sessionId: session.id,
        turnId: 'turn-sub-2',
        stepId: 'step-2',
        type: AgentEventType.PLAN_SUBMITTED,
        surface: EventSurface.APPEND,
        payload: { planId: 'p-2', title: 'P2', plan: 'Body 2' },
        createdAt: BASE_TIMESTAMP_MS + 10,
      },
    ])

    const superseded = await supersedePendingSessionPlans(
      appender,
      session.id,
      'turn-supersede',
      RESOLVED_TIMESTAMP_MS,
      'step-supersede',
    )
    expect(superseded).toEqual(['p-1', 'p-2'])

    const allEvents = await appender.loadAllEvents(session.id)
    const resolvedEvents = allEvents.filter((event) => event.type === AgentEventType.PLAN_RESOLVED)
    expect(resolvedEvents).toHaveLength(2)
    expect(resolvedEvents.map((event) => event.payload)).toEqual([
      {
        planId: 'p-1',
        resolution: PlanResolution.SUPERSEDED,
        resolvedAt: RESOLVED_TIMESTAMP_MS,
      },
      {
        planId: 'p-2',
        resolution: PlanResolution.SUPERSEDED,
        resolvedAt: RESOLVED_TIMESTAMP_MS,
      },
    ])
    expect(resolvedEvents.every((event) => event.stepId === 'step-supersede')).toBe(true)
  })
})

describe('archive, unarchive, and delete session lifecycle', () => {
  it('archives and unarchives without changing updatedAt, and deletes with cascade cleanup', async () => {
    const { kernel, agent, appender } = await createPlanHarness()
    const parentSession = await createTestSession(agent, 'webui:parent-lifecycle')
    const childSession = await createTestSession(agent, 'webui:child-lifecycle')

    await appender.appendBatchInSession(parentSession.id, [
      {
        sessionId: parentSession.id,
        turnId: 'turn-life-1',
        stepId: null,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'hello' }] },
        createdAt: BASE_TIMESTAMP_MS,
      },
    ])
    await kernel.root.db.kysely
      .updateTable('agent_sessions')
      .set({ updated_at: INITIAL_UPDATED_AT_MS })
      .where('id', '=', parentSession.id)
      .execute()
    await kernel.root.db.kysely
      .updateTable('agent_sessions')
      .set({ parent_session_id: parentSession.id })
      .where('id', '=', childSession.id)
      .execute()
    await kernel.root.db.kysely
      .insertInto('agent_approvals')
      .values({
        id: 'apr-life-1',
        session_id: parentSession.id,
        turn_id: 'turn-life-1',
        tool_call_id: 'call-life-1',
        tool_name: MUTATING_TOOL_NAME,
        normalized_args_json: '{}',
        risk_level: ToolRiskLevel.HIGH,
        requested_by_user_id: OWNER_PRINCIPAL.userId,
        status: 'pending',
        resolved_by_user_id: null,
        expires_at: LATER_TIMESTAMP_MS,
        created_at: BASE_TIMESTAMP_MS,
        resolved_at: null,
      })
      .execute()

    await agent.archiveSession(parentSession.id)
    const archived = await agent.getSession(parentSession.id)
    expect(archived?.status).toBe('archived')
    expect(archived?.updatedAt).toBe(INITIAL_UPDATED_AT_MS)

    await agent.unarchiveSession(parentSession.id)
    const unarchived = await agent.getSession(parentSession.id)
    expect(unarchived?.status).toBe('idle')
    expect(unarchived?.updatedAt).toBe(INITIAL_UPDATED_AT_MS)

    await agent.deleteSession(parentSession.id)
    expect(await agent.getSession(parentSession.id)).toBeNull()

    const remainingEvents = await kernel.root.db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', parentSession.id)
      .execute()
    expect(remainingEvents).toHaveLength(0)

    const remainingApprovals = await kernel.root.db.kysely
      .selectFrom('agent_approvals')
      .selectAll()
      .where('session_id', '=', parentSession.id)
      .execute()
    expect(remainingApprovals).toHaveLength(0)

    const updatedChild = await agent.getSession(childSession.id)
    expect(updatedChild?.parentSessionId).toBeNull()

    await expect(agent.deleteSession('missing-session-id')).rejects.toMatchObject({
      code: SessionErrorCode.SESSION_NOT_FOUND,
    })
  })
})

describe('AgentService autonomous plan transition & single-use executePlan', () => {
  it('transitions default -> plan intra-turn, hides mutating tools, submits plan, and enforces single-use executePlan', async () => {
    const stepToolNames: string[][] = []
    const stepSystemPrompts: string[] = []
    let streamCallCount = 0

    const { workspaceRoot, agent, appender } = await createPlanHarness({
      streamFn: (req) => ({
        async *[Symbol.asyncIterator]() {
          streamCallCount += 1
          stepToolNames.push((req.tools ?? []).map((tool) => tool.name))
          stepSystemPrompts.push((req.system ?? []).join('\n\n'))

          if (streamCallCount === 1) {
            yield* yieldToolUseResponse(ENTER_PLAN_CALL_ID, ENTER_PLAN_MODE_TOOL_NAME, {
              reason: ENTER_PLAN_REASON,
            })
            return
          }
          if (streamCallCount === 2) {
            yield* yieldToolUseResponse(EXIT_PLAN_CALL_ID, EXIT_PLAN_MODE_TOOL_NAME, {
              title: PLAN_TITLE,
              plan: PLAN_MARKDOWN,
            })
            return
          }
          yield* yieldTextResponse('implemented approved plan')
        },
      }),
    })

    let mutatingInvokeCount = 0
    agent.registerTool({
      name: READ_TOOL_NAME,
      description: 'Read workspace file',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      requiredCapabilities: [],
      execute: async () => ({
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: 'read-ok' }],
      }),
    })
    agent.registerTool({
      name: MUTATING_TOOL_NAME,
      description: 'Write workspace file',
      inputSchema: z.object({}).strict(),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      requiredCapabilities: [],
      execute: async () => {
        mutatingInvokeCount += 1
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: 'mutate-ok' }],
        }
      },
    })

    const session = await createTestSession(agent, 'webui:auto-plan-e2e')

    const planTurn = await agent.submitTurn({
      sessionId: session.id,
      principal: OWNER_PRINCIPAL,
      executionMode: TurnExecutionMode.DEFAULT,
      content: [{ type: ContentBlockType.TEXT, text: 'Refactor the module' }],
    })
    const planOutcome = await planTurn.done
    expect(planOutcome.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(mutatingInvokeCount).toBe(0)

    // Step 1 ran in default mode with mutating tool visible; Step 2 ran in plan mode without it.
    expect(stepToolNames[0]).toContain(MUTATING_TOOL_NAME)
    expect(stepToolNames[1]).not.toContain(MUTATING_TOOL_NAME)
    expect(stepToolNames[1]).toContain(READ_TOOL_NAME)
    expect(stepSystemPrompts[1]).toContain(PLAN_MODE_DIRECTIVE_TAG)

    const afterPlanEvents = await appender.loadAllEvents(session.id)
    expect(
      afterPlanEvents.some(
        (event) =>
          event.type === AgentEventType.SESSION_MODE_CHANGED &&
          event.payload.executionMode === TurnExecutionMode.PLAN,
      ),
    ).toBe(true)
    const submittedEvent = afterPlanEvents.find(
      (event) => event.type === AgentEventType.PLAN_SUBMITTED,
    )
    expect(submittedEvent?.payload).toMatchObject({
      planId: EXIT_PLAN_CALL_ID,
      title: PLAN_TITLE,
      plan: PLAN_MARKDOWN,
    })

    // Concurrent executePlan calls: exactly one succeeds, the other rejects with 409 AGENT_PLAN_ALREADY_RESOLVED.
    const concurrentResults = await Promise.allSettled([
      agent.executePlan({ sessionId: session.id, planId: EXIT_PLAN_CALL_ID }),
      agent.executePlan({ sessionId: session.id, planId: EXIT_PLAN_CALL_ID }),
    ])
    const fulfilled = concurrentResults.filter((result) => result.status === 'fulfilled')
    const rejected = concurrentResults.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const concurrentError = rejected[0]?.reason as ElysiaError
    expect(concurrentError).toBeInstanceOf(ElysiaError)
    expect(concurrentError.code).toBe(AgentErrorCode.PLAN_ALREADY_RESOLVED)
    expect(concurrentError.httpStatus).toBe(HTTP_STATUS_CONFLICT)

    const execOutcome = await fulfilled[0]?.value.done
    expect(execOutcome?.finalPhase).toBe(TurnPhase.COMPLETED)

    // Step 3 ran in default mode with <approved-plan> injected.
    expect(stepToolNames[2]).toContain(MUTATING_TOOL_NAME)
    expect(stepSystemPrompts[2]).toContain(APPROVED_PLAN_TAG)
    expect(stepSystemPrompts[2]).toContain(PLAN_MARKDOWN)

    const sanitizedSessionId = session.id.replace(SAFE_SESSION_FILENAME_PATTERN, '_')
    const artifactPath = path.join(
      workspaceRoot,
      PLAN_DIR_SEGMENT,
      PLANS_SUBDIR_SEGMENT,
      `${PLAN_FILE_PREFIX}${sanitizedSessionId}${PLAN_FILE_SUFFIX}`,
    )
    expect(await fs.readFile(artifactPath, 'utf8')).toBe(PLAN_MARKDOWN)

    const afterExecEvents = await appender.loadAllEvents(session.id)
    expect(
      afterExecEvents.some(
        (event) =>
          event.type === AgentEventType.PLAN_RESOLVED &&
          event.payload.planId === EXIT_PLAN_CALL_ID &&
          event.payload.resolution === PlanResolution.EXECUTED,
      ),
    ).toBe(true)
    expect(
      afterExecEvents.some(
        (event) =>
          event.type === AgentEventType.SESSION_MODE_CHANGED &&
          event.payload.executionMode === TurnExecutionMode.DEFAULT,
      ),
    ).toBe(true)

    // Sequential replay rejects with 409 AGENT_PLAN_ALREADY_RESOLVED.
    await expect(
      agent.executePlan({ sessionId: session.id, planId: EXIT_PLAN_CALL_ID }),
    ).rejects.toMatchObject({
      code: AgentErrorCode.PLAN_ALREADY_RESOLVED,
      httpStatus: HTTP_STATUS_CONFLICT,
    })

    // Missing planId rejects with 404.
    await expect(
      agent.executePlan({ sessionId: session.id, planId: 'non-existent-plan-id' }),
    ).rejects.toMatchObject({
      httpStatus: HTTP_STATUS_NOT_FOUND,
    })
  })

  it('supersedes pending plans when a follow-up submitTurn arrives and blocks executePlan on superseded planId', async () => {
    let streamCallCount = 0
    const { agent, appender } = await createPlanHarness({
      streamFn: () => ({
        async *[Symbol.asyncIterator]() {
          streamCallCount += 1
          if (streamCallCount === 1) {
            yield* yieldToolUseResponse(SECOND_EXIT_PLAN_CALL_ID, EXIT_PLAN_MODE_TOOL_NAME, {
              title: PLAN_TITLE,
              plan: PLAN_MARKDOWN,
            })
            return
          }
          yield* yieldTextResponse('follow-up handled')
        },
      }),
    })

    const session = await createTestSession(agent, 'webui:supersede-e2e')

    const planTurn = await agent.submitTurn({
      sessionId: session.id,
      principal: OWNER_PRINCIPAL,
      executionMode: TurnExecutionMode.PLAN,
      content: [{ type: ContentBlockType.TEXT, text: 'Draft a plan' }],
    })
    await planTurn.done

    const followUpTurn = await agent.submitTurn({
      sessionId: session.id,
      principal: OWNER_PRINCIPAL,
      executionMode: TurnExecutionMode.DEFAULT,
      content: [{ type: ContentBlockType.TEXT, text: 'Revise the approach instead' }],
    })
    await followUpTurn.done

    const events = await appender.loadAllEvents(session.id)
    expect(
      events.some(
        (event) =>
          event.type === AgentEventType.PLAN_RESOLVED &&
          event.payload.planId === SECOND_EXIT_PLAN_CALL_ID &&
          event.payload.resolution === PlanResolution.SUPERSEDED,
      ),
    ).toBe(true)

    await expect(
      agent.executePlan({ sessionId: session.id, planId: SECOND_EXIT_PLAN_CALL_ID }),
    ).rejects.toMatchObject({
      code: AgentErrorCode.PLAN_ALREADY_RESOLVED,
      httpStatus: HTTP_STATUS_CONFLICT,
    })
  })
})
