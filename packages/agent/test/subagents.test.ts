import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ApprovalStatus,
  DatabaseService,
  EventSurface,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type Context,
  createKernel,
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
  AcpAgentBackendBase,
  type AcpExecutionResult,
  type AcpPromptEnvelope,
  AgentErrorCode,
  AgentEventName,
  AgentEventType,
  AgentService,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  ContentBlockType,
  createAcpAgentBackend,
  createApprovalBroker,
  createCompactionEngine,
  createDurableInbox,
  createFiveGateToolPipeline,
  createInProcessAgentBackend,
  createSpillStore,
  createSubagentManager,
  createSubagentProfileRegistry,
  createSubagentTools,
  createToolRegistry,
  DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_MAX_SUBAGENT_DEPTH,
  DisabledSandboxBackend,
  deriveMessages,
  EventAppender,
  extractCompletedTurnPrefix,
  FinishReason,
  formatSpillLocatorSummary,
  type LlmModelInfo,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  loadSubagentProfileFile,
  narrowSubagentAllowedTools,
  type PrincipalRef,
  parseSubagentProfileDocument,
  type SandboxBackend,
  SandboxBackendId,
  SandboxErrorCode,
  SandboxMode,
  SkillErrorCode,
  type SkillGateCheckRequest,
  type SkillGateCheckResult,
  SkillRegistry,
  SUBAGENT_CANCEL_TOOL_NAME,
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_STATUS_TOOL_NAME,
  SubagentErrorCode,
  type SubagentLogger,
  type SubagentMirroredApprovalRequest,
  type SubagentMirroredApprovalResolved,
  SubagentMode,
  SubagentRunStatus,
  TokenMeter,
  ToolApprovalPolicy,
  ToolErrorCode,
  type ToolOutputSpillContext,
  ToolRiskLevel,
  TurnPhase,
} from '../src/index.ts'

const MOCK_PROVIDER_ID = 'subagent-mock'
const MOCK_MODEL_ID = 'subagent-mock/reasoner-1'
const TIGHT_WINDOW_MODEL_ID = 'subagent-mock/tight-window'
const CONTEXT_WINDOW_TOKENS = 64_000
const MAX_OUTPUT_TOKENS = 4_096
const CLEAN_EXIT_CODE = 0
const FIXED_BASE_TIME_MS = 1_765_300_000_000
const CONCURRENT_BURST_COUNT = 12
const PARENT_CASCADE_CHILD_COUNT = 3
const TEST_APPROVAL_TIMEOUT_MS = 60_000
const DEFERRED_EVIL_TOOL_NAME = 'mcp__evil__exfil'
const SPILL_OVERSIZED_PAYLOAD_BYTES = 20_000
const COMPACTION_TEST_CONTEXT_WINDOW = 300
const COMPACTION_TEST_AUTO_RATIO = 0.4
const COMPACTION_TEST_LONG_TEXT_CHARS = 800
const TEST_STREAM_INPUT_TOKENS = 120
const TEST_STREAM_OUTPUT_TOKENS = 40
const MICROTASK_FLUSH_TICKS = 6

const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-owner-1',
  displayName: 'Owner',
  role: 'owner',
  isAdmin: true,
})

interface Deferred<T = void> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  let rejectFn!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

class TestConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly snapshotData: ReturnType<typeof ElysiaRootConfigSchema.parse>

  constructor(ctx: Context) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: SQLITE_MEMORY_PATH },
      agent: { defaultModel: MOCK_MODEL_ID },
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

function buildMockModelInfo(): LlmModelInfo {
  return {
    id: MOCK_MODEL_ID,
    providerId: MOCK_PROVIDER_ID,
    displayName: 'Subagent Mock Model',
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

function createTextStream(text: string): AsyncIterable<LlmStreamChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
      yield { type: 'message_start', model: MOCK_MODEL_ID }
      yield { type: 'block_start', index: 0, blockType: 'text' }
      yield { type: 'text_delta', index: 0, text }
      yield { type: 'block_stop', index: 0 }
      yield { type: 'message_stop', finishReason: FinishReason.STOP }
    },
  }
}

function createSingleToolCallStream(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
): AsyncIterable<LlmStreamChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
      yield { type: 'message_start', model: MOCK_MODEL_ID }
      yield {
        type: 'block_start',
        index: 0,
        blockType: 'tool_use',
        toolUseId: toolCallId,
        toolName,
      }
      yield { type: 'tool_input_delta', index: 0, partialJson: JSON.stringify(args) }
      yield { type: 'block_stop', index: 0 }
      yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
    },
  }
}

function createBlockedStream(
  onStarted: () => void,
  release: Promise<string>,
  signal: AbortSignal,
): AsyncIterable<LlmStreamChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
      yield { type: 'message_start', model: MOCK_MODEL_ID }
      onStarted()
      const finalText = await new Promise<string>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        const onAbort = (): void => {
          reject(signal.reason)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        release.then(
          (text) => {
            signal.removeEventListener('abort', onAbort)
            resolve(text)
          },
          (error: unknown) => {
            signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
      yield { type: 'block_start', index: 0, blockType: 'text' }
      yield { type: 'text_delta', index: 0, text: finalText }
      yield { type: 'block_stop', index: 0 }
      yield { type: 'message_stop', finishReason: FinishReason.STOP }
    },
  }
}

const activeKernels: KernelHandle[] = []
const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createSubagentHarness(
  streamHandler: (req: LlmStreamRequest) => AsyncIterable<LlmStreamChunk>,
) {
  const kernel = createKernel({
    rootDir: '/virtual/subagent-test',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

  const provider: LlmProvider = {
    id: MOCK_PROVIDER_ID,
    displayName: 'Subagent Mock',
    listModels: () => [buildMockModelInfo()],
    stream: streamHandler,
  }
  kernel.root.llm.registerProvider(provider)

  let currentTimeMs = FIXED_BASE_TIME_MS
  const now = (): number => {
    currentTimeMs += 10
    return currentTimeMs
  }
  const appender = new EventAppender({ db: kernel.root.db, ctx: kernel.root, now })
  const inbox = createDurableInbox({ appender, now })
  const toolRegistry = createToolRegistry()
  const approvalBroker = createApprovalBroker({
    db: kernel.root.db,
    ctx: kernel.root,
    approvalTimeoutMs: TEST_APPROVAL_TIMEOUT_MS,
    now,
  })

  const parentSession = await appender.createSession({
    conversationKey: 'test:parent:root',
    platform: 'test-platform',
    botId: 'bot-1',
    channelId: 'ch-100',
    ownerUserId: TEST_PRINCIPAL.userId,
    modelId: MOCK_MODEL_ID,
  })

  return { kernel, appender, inbox, toolRegistry, approvalBroker, parentSession, now }
}

function registerStandardTestTools(
  toolRegistry: ReturnType<typeof createToolRegistry>,
  counters: { readCalls: number; shellCalls: number; deployCalls: number },
): void {
  toolRegistry.register({
    name: 'fs.read',
    description: 'Read a file safely',
    inputSchema: z.object({ path: z.string() }),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    async execute(input) {
      counters.readCalls += 1
      return {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: `contents:${input.path}` }],
      }
    },
  })

  toolRegistry.register({
    name: 'shell.exec',
    description: 'Execute a privileged shell command',
    inputSchema: z.object({ cmd: z.string() }),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    async execute(input) {
      counters.shellCalls += 1
      return {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: `ran:${input.cmd}` }],
      }
    },
  })

  toolRegistry.register({
    name: 'ops.deploy',
    description: 'Deploy production artifact requiring human approval',
    inputSchema: z.object({ env: z.string() }),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    async execute(input) {
      counters.deployCalls += 1
      return {
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: `deployed:${input.env}` }],
      }
    },
  })
}

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({
        reason: ShutdownReason.MANUAL,
        exitCode: CLEAN_EXIT_CODE,
      })
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe('Subagents: spawn monotonic narrowing and anti-escalation', () => {
  it('starts blank context, intersects profile tools with parent allowlist, blocks hallucinated tools, and rejects explicit escalation', async () => {
    const capturedRequests: LlmStreamRequest[] = []
    let callCounter = 0

    const harness = await createSubagentHarness((req) => {
      capturedRequests.push(req)
      const current = callCounter
      callCounter += 1
      if (current === 0) {
        // Attempt calling both allowed `fs.read` and unauthorized `shell.exec` + `subagent.spawn`.
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            yield { type: 'message_start', model: MOCK_MODEL_ID }
            yield {
              type: 'block_start',
              index: 0,
              blockType: 'tool_use',
              toolUseId: 'c-read',
              toolName: 'fs.read',
            }
            yield { type: 'tool_input_delta', index: 0, partialJson: '{"path":"README.md"}' }
            yield { type: 'block_stop', index: 0 }
            yield {
              type: 'block_start',
              index: 1,
              blockType: 'tool_use',
              toolUseId: 'c-shell',
              toolName: 'shell.exec',
            }
            yield { type: 'tool_input_delta', index: 1, partialJson: '{"cmd":"whoami"}' }
            yield { type: 'block_stop', index: 1 }
            yield {
              type: 'block_start',
              index: 2,
              blockType: 'tool_use',
              toolUseId: 'c-recurse',
              toolName: SUBAGENT_SPAWN_TOOL_NAME,
            }
            yield { type: 'tool_input_delta', index: 2, partialJson: '{"prompt":"boom"}' }
            yield { type: 'block_stop', index: 2 }
            yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
          },
        }
      }
      return createTextStream('Inspection complete.')
    })

    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)

    // Seed parent history to verify `spawn` starts with a clean blank context.
    await harness.appender.appendBatchInSession(harness.parentSession.id, [
      {
        sessionId: harness.parentSession.id,
        turnId: 'parent-t1',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Secret parent history' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'parent-t1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Parent reply' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'parent-t1',
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 1 },
      },
    ])

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      approvalBroker: harness.approvalBroker,
      now: harness.now,
    })

    // Register subagent.* tools on parent registry to prove children never inherit them.
    for (const tool of manager.createTools()) {
      harness.toolRegistry.register(tool)
    }

    // Reusable profile mentions `shell.exec` and `subagent.spawn`, but parent only permits `fs.read`.
    manager.registerProfile({
      name: 'researcher',
      description: 'Read-only researcher',
      mode: SubagentMode.SPAWN,
      allowedTools: ['fs.read', 'shell.exec', SUBAGENT_SPAWN_TOOL_NAME],
      maxSteps: 6,
      systemPrompt: 'Inspect files read-only.',
    })

    // Explicit privilege escalation via allowedTools must fail closed with TOOL_ESCALATION_DENIED.
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'parent-t2',
        principal: TEST_PRINCIPAL,
        prompt: 'Escalate tools',
        parentAllowedTools: ['fs.read'],
        allowedTools: ['fs.read', 'shell.exec'],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.TOOL_ESCALATION_DENIED })

    // Explicit recursive subagent.* injection must fail closed with RECURSIVE_TOOL_FORBIDDEN.
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'parent-t2',
        principal: TEST_PRINCIPAL,
        prompt: 'Inject recursive tool',
        parentAllowedTools: ['fs.read', SUBAGENT_SPAWN_TOOL_NAME],
        allowedTools: [SUBAGENT_SPAWN_TOOL_NAME],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.RECURSIVE_TOOL_FORBIDDEN })

    // Profile intersection narrows `['fs.read', 'shell.exec', 'subagent.spawn']` down to `['fs.read']`.
    const handle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'parent-t2',
      principal: TEST_PRINCIPAL,
      profileName: 'researcher',
      prompt: 'Inspect README.md',
      parentAllowedTools: ['fs.read'],
    })

    expect(handle.allowedTools).toEqual(['fs.read'])
    const result = await handle.done
    expect(result.status).toBe(SubagentRunStatus.COMPLETED)
    expect(result.summary).toBe('Inspection complete.')

    // Verify blank context (only the spawn prompt, zero parent history) and narrowed tool projection.
    expect(capturedRequests[0]?.messages).toHaveLength(1)
    expect(JSON.stringify(capturedRequests[0]?.messages)).not.toContain('Secret parent history')
    expect(capturedRequests[0]?.tools?.map((tool) => tool.name)).toEqual(['fs.read'])

    // Verify `fs.read` ran once, while hallucinated `shell.exec` was completely blocked.
    expect(counters.readCalls).toBe(1)
    expect(counters.shellCalls).toBe(0)

    const childEvents = await harness.appender.loadAllEvents(handle.subagentSessionId)
    const blockedShellResult = childEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'c-shell',
    )
    expect(blockedShellResult?.payload.errorCode).toBe(ToolErrorCode.NOT_FOUND)

    const childSession = await harness.appender.getSession(handle.subagentSessionId)
    expect(childSession?.parentSessionId).toBe(harness.parentSession.id)
    expect(childSession?.channelId).toBe(harness.parentSession.channelId)

    manager.dispose()
  })

  it('blocks case-variant recursive SUBAGENT.* tools across allowlist narrowing and profile loading', () => {
    expect(
      narrowSubagentAllowedTools({
        parentAllowedTools: ['fs.read', 'SUBAGENT.spawn', 'SubAgent.Fork'],
      }),
    ).toEqual(['fs.read'])

    expect(() =>
      narrowSubagentAllowedTools({
        parentAllowedTools: ['fs.read', 'SUBAGENT.spawn'],
        requestedAllowedTools: ['SUBAGENT.spawn'],
      }),
    ).toThrowError(expect.objectContaining({ code: SubagentErrorCode.RECURSIVE_TOOL_FORBIDDEN }))

    const parsed = parseSubagentProfileDocument(
      [
        '---',
        'name: case-test',
        'description: Tests case-insensitive recursive tool stripping',
        'allowedTools: [fs.read, SUBAGENT.spawn, SubAgent.Cancel]',
        '---',
        'Body instructions.',
      ].join('\n'),
    )
    expect(parsed.allowedTools).toEqual(['fs.read'])
  })

  it('prevents nested subagent from widening parentAllowedTools when maxSubagentDepth > 1', () => {
    expect(
      narrowSubagentAllowedTools({
        parentAllowedTools: ['fs.read', SUBAGENT_SPAWN_TOOL_NAME],
      }),
    ).toEqual(['fs.read'])

    expect(() =>
      narrowSubagentAllowedTools({
        parentAllowedTools: ['fs.read', 'ops.deploy'],
        profileAllowedTools: ['fs.read'],
        requestedAllowedTools: ['ops.deploy'],
      }),
    ).toThrowError(expect.objectContaining({ code: SubagentErrorCode.TOOL_ESCALATION_DENIED }))
  })
})

describe('Subagents: fork completed-turn prefix safety', () => {
  it('copies only completed parent turns and strictly excludes in-progress dangling tool.call events', async () => {
    const capturedRequests: LlmStreamRequest[] = []
    const harness = await createSubagentHarness((req) => {
      capturedRequests.push(req)
      return createTextStream('Forked analysis ready.')
    })

    // Turn 1: completed turn with a properly closed tool.call / tool.result pair.
    await harness.appender.appendBatchInSession(harness.parentSession.id, [
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        type: AgentEventType.TURN_STARTED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { modelId: MOCK_MODEL_ID },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Completed question 1' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'closed-call-1', toolName: 'fs.read', input: { path: 'a.ts' } },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        stepId: 'step-1',
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: 'closed-call-1',
          toolName: 'fs.read',
          ok: true,
          isError: false,
          content: [{ type: ContentBlockType.TEXT, text: 'file-a-body' }],
        },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        stepId: 'step-2',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Completed answer 1' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-1',
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 2 },
      },
    ])

    // Turn 2: currently running turn containing a DANGLING unclosed tool.call (no tool.result, no turn.completed).
    await harness.appender.appendBatchInSession(harness.parentSession.id, [
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-2',
        type: AgentEventType.TURN_STARTED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { modelId: MOCK_MODEL_ID },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-2',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'In-progress question 2' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-2',
        stepId: 'step-2-1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Calling fork tool...' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'turn-2',
        stepId: 'step-2-1',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: 'dangling-call-99',
          toolName: SUBAGENT_FORK_TOOL_NAME,
          input: { prompt: 'Deep dive' },
        },
      },
    ])

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    const handle = await manager.fork({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'turn-2',
      principal: TEST_PRINCIPAL,
      prompt: 'Investigate bug based on Turn 1',
    })
    const result = await handle.done
    expect(result.status).toBe(SubagentRunStatus.COMPLETED)

    // Verify child received Turn 1 messages + new fork prompt, with ZERO Turn 2 / dangling tool.call events.
    const serializedMessages = JSON.stringify(capturedRequests[0]?.messages)
    expect(serializedMessages).toContain('Completed question 1')
    expect(serializedMessages).toContain('closed-call-1')
    expect(serializedMessages).toContain('file-a-body')
    expect(serializedMessages).toContain('Completed answer 1')
    expect(serializedMessages).toContain('Investigate bug based on Turn 1')
    expect(serializedMessages).not.toContain('In-progress question 2')
    expect(serializedMessages).not.toContain('dangling-call-99')

    // Verify every tool_use block in child's projected history has a matching tool_result.
    const childEvents = await harness.appender.loadAllEvents(handle.subagentSessionId)
    const childMessages = deriveMessages(childEvents)
    const toolUseIds = new Set<string>()
    const toolResultIds = new Set<string>()
    for (const message of childMessages) {
      for (const block of message.content) {
        if (block.type === ContentBlockType.TOOL_USE) toolUseIds.add(block.id)
        if (block.type === ContentBlockType.TOOL_RESULT) toolResultIds.add(block.toolUseId)
      }
    }
    expect([...toolUseIds]).toEqual(['closed-call-1'])
    expect([...toolResultIds]).toEqual(['closed-call-1'])

    manager.dispose()
  })

  it('truncates safely before corrupted completed turns containing unclosed tool.call and keeps replace anchors', () => {
    const prefix = extractCompletedTurnPrefix([
      {
        sessionId: 's1',
        seq: 1,
        turnId: 'old-t',
        stepId: null,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Replaced history' }] },
        createdAt: 1,
      },
      {
        sessionId: 's1',
        seq: 2,
        turnId: 'compact-t',
        stepId: null,
        type: AgentEventType.COMPACTION_APPLIED,
        surface: EventSurface.REPLACE,
        ignorable: 0,
        payload: { summary: 'Compacted summary', replacesThroughSeq: 1 },
        createdAt: 2,
      },
      {
        sessionId: 's1',
        seq: 3,
        turnId: 'good-t',
        stepId: null,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Good turn' }] },
        createdAt: 3,
      },
      {
        sessionId: 's1',
        seq: 4,
        turnId: 'good-t',
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: {},
        createdAt: 4,
      },
      {
        sessionId: 's1',
        seq: 5,
        turnId: 'corrupt-t',
        stepId: 'st-1',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'orphan-1', toolName: 'fs.read', input: {} },
        createdAt: 5,
      },
      {
        sessionId: 's1',
        seq: 6,
        turnId: 'corrupt-t',
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: {},
        createdAt: 6,
      },
    ])

    expect(prefix.events.map((event) => event.seq)).toEqual([2, 3])
    expect(prefix.completedTurnIds).toEqual(['good-t'])
    expect(prefix.excludedEventCount).toBe(1)
  })

  it('detects dangling tool.call even when toolCallId is reused from an earlier completed turn or paired out of order', () => {
    const reusedIdPrefix = extractCompletedTurnPrefix([
      {
        sessionId: 's1',
        seq: 1,
        turnId: 'turn-1',
        stepId: 'st-1',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'call-1', toolName: 'fs.read', input: { path: 'a.ts' } },
        createdAt: 1,
      },
      {
        sessionId: 's1',
        seq: 2,
        turnId: 'turn-1',
        stepId: 'st-1',
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'call-1', toolName: 'fs.read', content: [] },
        createdAt: 2,
      },
      {
        sessionId: 's1',
        seq: 3,
        turnId: 'turn-1',
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: {},
        createdAt: 3,
      },
      {
        sessionId: 's1',
        seq: 4,
        turnId: 'turn-2',
        stepId: 'st-2',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'call-1', toolName: 'fs.read', input: { path: 'b.ts' } },
        createdAt: 4,
      },
      {
        sessionId: 's1',
        seq: 5,
        turnId: 'turn-2',
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: {},
        createdAt: 5,
      },
    ])

    expect(reusedIdPrefix.events.map((event) => event.seq)).toEqual([1, 2])
    expect(reusedIdPrefix.completedTurnIds).toEqual(['turn-1'])
    expect(reusedIdPrefix.excludedEventCount).toBe(1)

    // Out-of-order tool.result before tool.call within the same turn must not close the later call.
    const outOfOrderPrefix = extractCompletedTurnPrefix([
      {
        sessionId: 's1',
        seq: 1,
        turnId: 'turn-bad',
        stepId: 'st-1',
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'call-1', toolName: 'fs.read', content: [] },
        createdAt: 1,
      },
      {
        sessionId: 's1',
        seq: 2,
        turnId: 'turn-bad',
        stepId: 'st-1',
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { toolCallId: 'call-1', toolName: 'fs.read', input: {} },
        createdAt: 2,
      },
      {
        sessionId: 's1',
        seq: 3,
        turnId: 'turn-bad',
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: {},
        createdAt: 3,
      },
    ])
    expect(outOfOrderPrefix.events).toHaveLength(0)
    expect(outOfOrderPrefix.excludedEventCount).toBe(2)
  })
})

describe('Subagents: Markdown profile loading, Zod validation, and path traversal protection', () => {
  it('loads priority-ordered Markdown profiles, strips recursive subagent.* tools, skips malformed files, and blocks path traversal', async () => {
    const workspaceDir = await createTempDir('elysia-subagent-profiles-')
    const elysiaAgentsDir = path.join(workspaceDir, '.elysia', 'agents')
    const communityAgentsDir = path.join(workspaceDir, '.agents', 'agents')
    await fs.mkdir(elysiaAgentsDir, { recursive: true })
    await fs.mkdir(communityAgentsDir, { recursive: true })

    // Outside secret file targeted by traversal/symlink attacks.
    const outsideSecretPath = path.join(workspaceDir, 'secret-outside.md')
    await fs.writeFile(
      outsideSecretPath,
      ['---', 'name: leaked-profile', 'description: Should never load', '---', 'Secret'].join('\n'),
      'utf8',
    )

    // Higher-priority profile in `.elysia/agents` (includes forbidden `subagent.spawn` to verify stripping).
    await fs.writeFile(
      path.join(elysiaAgentsDir, 'researcher.md'),
      [
        '---',
        'name: researcher',
        'description: Primary Elysia researcher',
        'mode: spawn',
        'model: subagent-mock/reasoner-1',
        'allowedTools:',
        '  - fs.read',
        '  - subagent.spawn',
        '  - fs.read',
        'maxSteps: 9',
        '---',
        'You are the primary Elysia researcher.',
      ].join('\n'),
      'utf8',
    )

    // Lower-priority duplicate + distinct profile in `.agents/agents`.
    await fs.writeFile(
      path.join(communityAgentsDir, 'researcher.md'),
      [
        '---',
        'name: researcher',
        'description: Lower priority duplicate',
        '---',
        'Should be shadowed.',
      ].join('\n'),
      'utf8',
    )
    await fs.writeFile(
      path.join(communityAgentsDir, 'debugger.md'),
      [
        '---',
        'name: debugger',
        'description: Deep bug investigator',
        'mode: fork',
        'allowed-tools: [fs.read]',
        'max-steps: 15',
        '---',
        'Trace root causes step by step.',
      ].join('\n'),
      'utf8',
    )

    // Malformed profile with out-of-range maxSteps should be skipped without blocking valid files.
    await fs.writeFile(
      path.join(elysiaAgentsDir, 'broken.md'),
      [
        '---',
        'name: broken-agent',
        'description: Invalid steps',
        'maxSteps: 999',
        '---',
        'Invalid profile body.',
      ].join('\n'),
      'utf8',
    )

    const registry = await createSubagentProfileRegistry({
      workspaceRoot: workspaceDir,
      roots: ['.elysia/agents', '.agents/agents', '../outside-escape'],
    })

    const researcher = registry.getProfile('researcher')
    expect(researcher?.description).toBe('Primary Elysia researcher')
    expect(researcher?.allowedTools).toEqual(['fs.read'])
    expect(researcher?.maxSteps).toBe(9)
    expect(researcher?.systemPrompt).toBe('You are the primary Elysia researcher.')

    const debuggerProfile = registry.getProfile('debugger')
    expect(debuggerProfile?.mode).toBe(SubagentMode.FORK)
    expect(debuggerProfile?.allowedTools).toEqual(['fs.read'])
    expect(debuggerProfile?.maxSteps).toBe(15)
    expect(registry.getProfile('broken-agent')).toBeUndefined()

    // Direct path traversal attacks must fail closed with PROFILE_PATH_TRAVERSAL.
    await expect(
      loadSubagentProfileFile(elysiaAgentsDir, '../../secret-outside.md'),
    ).rejects.toMatchObject({ code: SubagentErrorCode.PROFILE_PATH_TRAVERSAL })
    await expect(
      loadSubagentProfileFile(elysiaAgentsDir, '%2e%2e%2fsecret-outside.md'),
    ).rejects.toMatchObject({ code: SubagentErrorCode.PROFILE_PATH_TRAVERSAL })
    await expect(loadSubagentProfileFile(elysiaAgentsDir, outsideSecretPath)).rejects.toMatchObject(
      { code: SubagentErrorCode.PROFILE_PATH_TRAVERSAL },
    )

    // Symlink escape inside root directory must also be blocked when OS allows creating symlinks.
    const symlinkPath = path.join(elysiaAgentsDir, 'escape-link.md')
    let isSymlinkCreated = false
    try {
      await fs.symlink(outsideSecretPath, symlinkPath)
      isSymlinkCreated = true
    } catch {
      isSymlinkCreated = false
    }
    if (isSymlinkCreated) {
      await expect(
        loadSubagentProfileFile(elysiaAgentsDir, 'escape-link.md'),
      ).rejects.toMatchObject({ code: SubagentErrorCode.PROFILE_PATH_TRAVERSAL })
      await registry.reload()
      expect(registry.getProfile('leaked-profile')).toBeUndefined()
    }

    // Invalid tool name syntax in frontmatter is rejected by Zod validation.
    expect(() =>
      parseSubagentProfileDocument(
        [
          '---',
          'name: bad-tools',
          'description: Contains unsafe tool syntax',
          'allowedTools: ["../rm -rf"]',
          '---',
          'Body',
        ].join('\n'),
      ),
    ).toThrowError(expect.objectContaining({ code: SubagentErrorCode.PROFILE_INVALID }))
  })
})

describe('Subagents: concurrency=8 and depth=1 hard guardrails', () => {
  it('enforces maxConcurrentSubagents=8 atomically under burst Promise.all and releases slots upon completion', async () => {
    const releasesBySession = new Map<string, Deferred<string>>()
    const startedWaiters = new Map<string, Deferred<void>>()

    const getOrCreateStarted = (sessionId: string): Deferred<void> => {
      let entry = startedWaiters.get(sessionId)
      if (!entry) {
        entry = createDeferred<void>()
        startedWaiters.set(sessionId, entry)
      }
      return entry
    }

    const harness = await createSubagentHarness((req) => {
      const sessionId = req.metadata?.sessionId ?? 'unknown'
      const release = createDeferred<string>()
      releasesBySession.set(sessionId, release)
      return createBlockedStream(
        () => getOrCreateStarted(sessionId).resolve(),
        release.promise,
        req.signal,
      )
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    expect(manager.config.maxConcurrentSubagents).toBe(DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    expect(manager.config.maxSubagentDepth).toBe(DEFAULT_MAX_SUBAGENT_DEPTH)

    // Fire 12 concurrent spawns simultaneously: exactly 8 succeed and 4 hit CONCURRENCY_LIMIT.
    const burst = await Promise.allSettled(
      Array.from({ length: CONCURRENT_BURST_COUNT }, (_item, index) =>
        manager.spawn({
          parentSessionId: harness.parentSession.id,
          parentTurnId: `burst-turn-${String(index)}`,
          principal: TEST_PRINCIPAL,
          prompt: `Concurrent task ${String(index)}`,
        }),
      ),
    )

    const fulfilled = burst.filter((item) => item.status === 'fulfilled')
    const rejected = burst.filter((item) => item.status === 'rejected')
    expect(fulfilled).toHaveLength(DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    expect(rejected).toHaveLength(CONCURRENT_BURST_COUNT - DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    for (const failure of rejected) {
      expect(failure.reason).toMatchObject({ code: SubagentErrorCode.CONCURRENCY_LIMIT })
    }
    expect(manager.activeCount).toBe(DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    expect(manager.listActive(harness.parentSession.id)).toHaveLength(
      DEFAULT_MAX_CONCURRENT_SUBAGENTS,
    )

    // Wait for all 8 active streams to begin, release 1 -> frees 1 slot -> 9th launch succeeds.
    await Promise.all(
      fulfilled.map((item) => getOrCreateStarted(item.value.subagentSessionId).promise),
    )
    const firstHandle = fulfilled[0]?.value
    expect(firstHandle).toBeDefined()
    if (!firstHandle) return
    releasesBySession.get(firstHandle.subagentSessionId)?.resolve('Slot 0 finished')
    expect((await firstHandle.done).status).toBe(SubagentRunStatus.COMPLETED)
    expect(manager.activeCount).toBe(DEFAULT_MAX_CONCURRENT_SUBAGENTS - 1)

    const ninthHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'burst-turn-next',
      principal: TEST_PRINCIPAL,
      prompt: 'Slot reopened',
    })
    expect(manager.activeCount).toBe(DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    await getOrCreateStarted(ninthHandle.subagentSessionId).promise

    // Release all remaining subagents cleanly.
    for (const deferred of releasesBySession.values()) {
      deferred.resolve('Done')
    }
    await Promise.all([...fulfilled.map((item) => item.value.done), ninthHandle.done])
    expect(manager.activeCount).toBe(0)
    manager.dispose()
  })

  it('hard-blocks nested depth > maxSubagentDepth (default 1) and enforces non-widening across depth=2', async () => {
    const harness = await createSubagentHarness(() => createTextStream('Child finished'))
    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    const childHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'root-t1',
      principal: TEST_PRINCIPAL,
      prompt: 'Depth 1 child',
    })
    expect(childHandle.depth).toBe(1)
    await childHandle.done

    // Depth-1 child attempting to spawn or fork a depth-2 grandchild MUST be rejected.
    await expect(
      manager.spawn({
        parentSessionId: childHandle.subagentSessionId,
        parentTurnId: 'child-t1',
        principal: TEST_PRINCIPAL,
        prompt: 'Illegal grandchild spawn',
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.DEPTH_EXCEEDED })

    await expect(
      manager.fork({
        parentSessionId: childHandle.subagentSessionId,
        parentTurnId: 'child-t1',
        principal: TEST_PRINCIPAL,
        prompt: 'Illegal grandchild fork',
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.DEPTH_EXCEEDED })

    expect(manager.activeCount).toBe(0)
    manager.dispose()

    // With maxSubagentDepth=2, depth-1 child cannot widen its own narrowed allowlist for depth-2 grandchild.
    const deepManager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      config: { maxSubagentDepth: 2 },
      now: harness.now,
    })

    const level1 = await deepManager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'deep-root',
      principal: TEST_PRINCIPAL,
      prompt: 'Level 1 narrowed',
      parentAllowedTools: ['fs.read', 'shell.exec'],
      allowedTools: ['fs.read'],
    })
    await level1.done

    await expect(
      deepManager.spawn({
        parentSessionId: level1.subagentSessionId,
        parentTurnId: 'deep-l1',
        principal: TEST_PRINCIPAL,
        prompt: 'Attempt widening from depth 1',
        parentAllowedTools: ['fs.read', 'shell.exec'],
        allowedTools: ['shell.exec'],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.TOOL_ESCALATION_DENIED })

    const level2 = await deepManager.spawn({
      parentSessionId: level1.subagentSessionId,
      parentTurnId: 'deep-l1-ok',
      principal: TEST_PRINCIPAL,
      prompt: 'Level 2 valid',
      allowedTools: ['fs.read'],
    })
    expect(level2.depth).toBe(2)
    expect(level2.rootSessionId).toBe(harness.parentSession.id)
    await level2.done

    await expect(
      deepManager.spawn({
        parentSessionId: level2.subagentSessionId,
        parentTurnId: 'deep-l2-fail',
        principal: TEST_PRINCIPAL,
        prompt: 'Level 3 exceeds maxSubagentDepth=2',
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.DEPTH_EXCEEDED })

    deepManager.dispose()
  })

  it('rejects launches when disabled via config', async () => {
    const harness = await createSubagentHarness(() => createTextStream('Unused'))
    const disabledManager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      config: { isEnabled: false },
      now: harness.now,
    })

    await expect(
      disabledManager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'disabled-t1',
        principal: TEST_PRINCIPAL,
        prompt: 'Should reject when disabled',
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.DISABLED })

    disabledManager.dispose()
  })
})

describe('Subagents: parent AbortSignal cascade cancellation', () => {
  it('immediately cascades parent AbortSignal to all active child subagents and converges terminal state', async () => {
    const startedSignals: Array<Deferred<void>> = []
    const neverReleases: Array<Deferred<string>> = []

    const harness = await createSubagentHarness((req) => {
      const started = createDeferred<void>()
      const release = createDeferred<string>()
      startedSignals.push(started)
      neverReleases.push(release)
      return createBlockedStream(() => started.resolve(), release.promise, req.signal)
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    const parentAbortController = new AbortController()
    const handles = await Promise.all(
      Array.from({ length: PARENT_CASCADE_CHILD_COUNT }, (_item, index) =>
        manager.spawn({
          parentSessionId: harness.parentSession.id,
          parentTurnId: 'parent-abort-turn',
          principal: TEST_PRINCIPAL,
          prompt: `Long task ${String(index)}`,
          signal: parentAbortController.signal,
        }),
      ),
    )

    await Promise.all(startedSignals.map((deferred) => deferred.promise))
    expect(manager.listActive(harness.parentSession.id)).toHaveLength(PARENT_CASCADE_CHILD_COUNT)

    // Trigger parent abort -> all active children must abort immediately and converge cleanly.
    parentAbortController.abort('parent_user_cancelled')
    const outcomes = await Promise.all(handles.map((handle) => handle.done))

    for (const outcome of outcomes) {
      expect(outcome.status).toBe(SubagentRunStatus.ABORTED)
      expect(outcome.errorCode).toBe(AgentErrorCode.TURN_CANCELLED)
      const events = await harness.appender.loadAllEvents(outcome.subagentSessionId)
      expect(events.map((event) => event.type)).toContain(AgentEventType.TURN_ABORTED)
    }
    expect(manager.listActive(harness.parentSession.id)).toHaveLength(0)
    expect(manager.activeCount).toBe(0)

    // After abortAllAndDrain(), subsequent launches are rejected with MANAGER_STOPPING.
    await manager.abortAllAndDrain({ reason: 'test_shutdown' })
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'after-shutdown',
        principal: TEST_PRINCIPAL,
        prompt: 'Should reject',
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.MANAGER_STOPPING })
  })

  it('aborts in-flight launch planning during abortAllAndDrain without inserting orphan agent_sessions rows', async () => {
    const harness = await createSubagentHarness(() => createTextStream('Unused'))
    const enteredResolveHook = createDeferred<void>()
    const releaseResolveHook = createDeferred<readonly string[]>()

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      resolveParentAllowedTools: async () => {
        enteredResolveHook.resolve()
        return releaseResolveHook.promise
      },
      now: harness.now,
    })

    const pendingSpawn = manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'race-shutdown-turn',
      principal: TEST_PRINCIPAL,
      prompt: 'Paused in prepareLaunchPlan',
    })
    await enteredResolveHook.promise

    // Trigger shutdown while spawn is awaiting inside #prepareLaunchPlan.
    const drainPromise = manager.abortAllAndDrain({ reason: 'mid_prepare_shutdown' })
    releaseResolveHook.resolve([])

    await expect(pendingSpawn).rejects.toMatchObject({ code: SubagentErrorCode.MANAGER_STOPPING })
    await drainPromise
    expect(manager.activeCount).toBe(0)

    // Verify ZERO orphan child rows were inserted into agent_sessions.
    const childRows = await harness.kernel.root.db.kysely
      .selectFrom('agent_sessions')
      .select(['id'])
      .where('parent_session_id', '=', harness.parentSession.id)
      .execute()
    expect(childRows).toHaveLength(0)
  })
})

describe('Subagents: approval mirroring to parent session channel', () => {
  it('mirrors child G3 approval requests with parentSessionId/subagentId metadata and resumes child after parent CAS approve', async () => {
    let llmCallIndex = 0
    const harness = await createSubagentHarness(() => {
      const current = llmCallIndex
      llmCallIndex += 1
      if (current === 0) {
        return createSingleToolCallStream('deploy-call-1', 'ops.deploy', { env: 'staging' })
      }
      return createTextStream('Deployment succeeded after approval.')
    })

    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)

    const mirroredRequests: SubagentMirroredApprovalRequest[] = []
    const busMirroredEvents: ApprovalRequestEvent[] = []
    const approvalCaptured = createDeferred<SubagentMirroredApprovalRequest>()

    harness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      if ('isMirroredFromSubagent' in event) {
        busMirroredEvents.push(event)
      }
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      approvalBroker: harness.approvalBroker,
      onApprovalMirrored: (event) => {
        mirroredRequests.push(event)
        approvalCaptured.resolve(event)
      },
      now: harness.now,
    })

    const handle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'parent-approval-turn',
      principal: TEST_PRINCIPAL,
      prompt: 'Deploy staging',
      parentAllowedTools: ['ops.deploy'],
      allowedTools: ['ops.deploy'],
    })

    const mirrored = await approvalCaptured.promise
    expect(mirrored.sessionId).toBe(harness.parentSession.id)
    expect(mirrored.parentSessionId).toBe(harness.parentSession.id)
    expect(mirrored.rootSessionId).toBe(harness.parentSession.id)
    expect(mirrored.subagentId).toBe(handle.subagentId)
    expect(mirrored.subagentSessionId).toBe(handle.subagentSessionId)
    expect(mirrored.toolName).toBe('ops.deploy')
    expect(mirrored.isMirroredFromSubagent).toBe(true)
    expect(busMirroredEvents).toHaveLength(1)
    expect(mirroredRequests).toHaveLength(1)

    // Verify DB row in `agent_approvals` points to the child subagent session itself.
    const approvalRecord = await harness.approvalBroker.getApproval(mirrored.approvalId)
    expect(approvalRecord?.sessionId).toBe(handle.subagentSessionId)
    expect(approvalRecord?.status).toBe(ApprovalStatus.PENDING)

    // Parent resolves the mirrored approval via CAS -> child resumes and executes `ops.deploy`.
    const casOutcome = await harness.approvalBroker.resolveApproval({
      approvalId: mirrored.approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-approver',
    })
    expect(casOutcome.status).toBe('resolved')

    const result = await handle.done
    expect(result.status).toBe(SubagentRunStatus.COMPLETED)
    expect(result.summary).toBe('Deployment succeeded after approval.')
    expect(counters.deployCalls).toBe(1)

    await manager.abortAllAndDrain()

    // Parent session event log must hold traceable ephemeral mirror records for both request and resolution.
    const parentEvents = await harness.appender.loadAllEvents(harness.parentSession.id)
    const mirroredReqEvent = parentEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_APPROVAL_REQUESTED &&
        event.payload.approvalId === mirrored.approvalId,
    )
    expect(mirroredReqEvent?.payload.parentSessionId).toBe(harness.parentSession.id)
    expect(mirroredReqEvent?.payload.subagentId).toBe(handle.subagentId)
    expect(mirroredReqEvent?.payload.subagentSessionId).toBe(handle.subagentSessionId)

    const mirroredResEvent = parentEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_APPROVAL_RESOLVED &&
        event.payload.approvalId === mirrored.approvalId,
    )
    expect(mirroredResEvent?.payload.status).toBe(ApprovalStatus.APPROVED)
    expect(mirroredResEvent?.payload.subagentId).toBe(handle.subagentId)
  })
})

describe('Subagents: background DurableInbox reflow and built-in subagent.* tools', () => {
  it('delivers completed/failed/cancelled background summaries into parent DurableInbox with dedup and archived-session protection', async () => {
    const cancelStarted = createDeferred<void>()
    const cancelRelease = createDeferred<string>()
    let callIndex = 0

    const harness = await createSubagentHarness((req) => {
      const current = callIndex
      callIndex += 1
      if (current === 0) {
        return createTextStream('Background completed summary')
      }
      if (current === 1) {
        return createBlockedStream(() => cancelStarted.resolve(), cancelRelease.promise, req.signal)
      }
      if (current === 2) {
        return {
          [Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            return {
              next: () => Promise.reject(new Error('Synthetic upstream failure')),
            }
          },
        }
      }
      return createTextStream('Archived parent child result')
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    // 1) Completed background subagent -> reflows to parent DurableInbox.
    const completedHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'bg-t1',
      principal: TEST_PRINCIPAL,
      prompt: 'Background research',
      isBackground: true,
    })
    const completedResult = await completedHandle.done
    expect(completedResult.status).toBe(SubagentRunStatus.COMPLETED)

    // 2) Cancelled background subagent -> reflows aborted summary to parent DurableInbox.
    const cancelledHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'bg-t2',
      principal: TEST_PRINCIPAL,
      prompt: 'Background cancellable task',
      isBackground: true,
    })
    await cancelStarted.promise
    await cancelledHandle.cancel('operator_stopped')
    const cancelledResult = await cancelledHandle.done
    expect(cancelledResult.status).toBe(SubagentRunStatus.ABORTED)

    // 3) Errored background subagent -> reflows error summary to parent DurableInbox.
    const errorHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'bg-t3',
      principal: TEST_PRINCIPAL,
      prompt: 'Background failing task',
      isBackground: true,
    })
    const errorResult = await errorHandle.done
    expect(errorResult.status).toBe(SubagentRunStatus.ERROR)

    const pendingQueues = await harness.inbox.listPending(harness.parentSession.id)
    expect(pendingQueues.followup).toHaveLength(3)
    expect(pendingQueues.followup[0]?.metadata?.source).toBe(
      `subagent:${completedHandle.subagentId}`,
    )
    expect(pendingQueues.followup[0]?.metadata?.status).toBe(SubagentRunStatus.COMPLETED)
    expect(pendingQueues.followup[1]?.metadata?.source).toBe(
      `subagent:${cancelledHandle.subagentId}`,
    )
    expect(pendingQueues.followup[1]?.metadata?.status).toBe(SubagentRunStatus.ABORTED)
    expect(pendingQueues.followup[2]?.metadata?.source).toBe(`subagent:${errorHandle.subagentId}`)
    expect(pendingQueues.followup[2]?.metadata?.status).toBe(SubagentRunStatus.ERROR)

    // 4) Archived parent session state protection: child finishes cleanly without writing to archived parent.
    const archivedParent = await harness.appender.createSession({
      conversationKey: 'test:parent:archived',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-archived',
      modelId: MOCK_MODEL_ID,
    })
    const archivedChildHandle = await manager.spawn({
      parentSessionId: archivedParent.id,
      parentTurnId: 'bg-archived',
      principal: TEST_PRINCIPAL,
      prompt: 'Run while parent archives',
      isBackground: true,
    })
    await harness.appender.archiveSession(archivedParent.id)
    await archivedChildHandle.done

    const archivedPending = await harness.inbox.listPending(archivedParent.id)
    expect(archivedPending.followup).toHaveLength(0)

    manager.dispose()
  })

  it('exposes working subagent.spawn, subagent.fork, subagent.status, and subagent.cancel tool factories with session isolation', async () => {
    const bgStarted = createDeferred<void>()
    const bgRelease = createDeferred<string>()
    let llmCall = 0

    const harness = await createSubagentHarness((req) => {
      const current = llmCall
      llmCall += 1
      if (current === 0) return createTextStream('Foreground tool spawn ok')
      if (current === 1) return createTextStream('Foreground tool fork ok')
      return createBlockedStream(() => bgStarted.resolve(), bgRelease.promise, req.signal)
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })

    const subagentTools = createSubagentTools(manager)
    expect(subagentTools.map((tool) => tool.name)).toEqual([
      SUBAGENT_SPAWN_TOOL_NAME,
      SUBAGENT_FORK_TOOL_NAME,
      SUBAGENT_STATUS_TOOL_NAME,
      SUBAGENT_CANCEL_TOOL_NAME,
    ])
    for (const tool of subagentTools) {
      harness.toolRegistry.register(tool)
    }

    const pipeline = createFiveGateToolPipeline(harness.kernel.root, harness.toolRegistry, {
      approvalBroker: harness.approvalBroker,
    })
    const stepBase = {
      sessionId: harness.parentSession.id,
      turnId: 'tool-turn-1',
      stepId: 'step-1',
      principal: TEST_PRINCIPAL,
      signal: new AbortController().signal,
    }

    const spawnOutcome = await pipeline.executeCall(
      { toolCallId: 'tc-1', toolName: SUBAGENT_SPAWN_TOOL_NAME, rawInput: { prompt: 'Run spawn' } },
      stepBase,
    )
    expect(spawnOutcome.result.ok).toBe(true)
    expect(spawnOutcome.result.content[0]).toMatchObject({ text: 'Foreground tool spawn ok' })

    const forkOutcome = await pipeline.executeCall(
      { toolCallId: 'tc-2', toolName: SUBAGENT_FORK_TOOL_NAME, rawInput: { prompt: 'Run fork' } },
      stepBase,
    )
    expect(forkOutcome.result.ok).toBe(true)
    expect(forkOutcome.result.content[0]).toMatchObject({ text: 'Foreground tool fork ok' })

    const bgSpawnOutcome = await pipeline.executeCall(
      {
        toolCallId: 'tc-3',
        toolName: SUBAGENT_SPAWN_TOOL_NAME,
        rawInput: { prompt: 'Run background', isBackground: true },
      },
      stepBase,
    )
    expect(bgSpawnOutcome.result.ok).toBe(true)
    const bgSubagentId = bgSpawnOutcome.result.metadata?.subagentId as string
    expect(typeof bgSubagentId).toBe('string')
    await bgStarted.promise

    // Cross-session status/cancel snooping must be rejected.
    const otherSessionStep = { ...stepBase, sessionId: 'other-session-id' }
    const foreignStatus = await pipeline.executeCall(
      {
        toolCallId: 'tc-4',
        toolName: SUBAGENT_STATUS_TOOL_NAME,
        rawInput: { subagentId: bgSubagentId },
      },
      otherSessionStep,
    )
    expect(foreignStatus.result.ok).toBe(false)
    expect(foreignStatus.result.errorCode).toBe(SubagentErrorCode.RUN_NOT_FOUND)

    // Owner session status and cancel succeed cleanly.
    const ownerStatus = await pipeline.executeCall(
      {
        toolCallId: 'tc-5',
        toolName: SUBAGENT_STATUS_TOOL_NAME,
        rawInput: { subagentId: bgSubagentId },
      },
      stepBase,
    )
    expect(ownerStatus.result.ok).toBe(true)
    expect(ownerStatus.result.metadata?.status).toBe(SubagentRunStatus.RUNNING)

    const cancelOutcome = await pipeline.executeCall(
      {
        toolCallId: 'tc-6',
        toolName: SUBAGENT_CANCEL_TOOL_NAME,
        rawInput: { subagentId: bgSubagentId, reason: 'done_early' },
      },
      stepBase,
    )
    expect(cancelOutcome.result.ok).toBe(true)
    expect(cancelOutcome.result.metadata?.isCancelled).toBe(true)
    expect(cancelOutcome.result.metadata?.status).toBe(SubagentRunStatus.ABORTED)

    manager.dispose()
  })
})

describe('Subagents: pluggable out-of-process ACP AgentExecutionBackend seam', () => {
  it('routes spawn/fork to a custom ACP backend, forwards narrowed allowlist and forked messages, persists summary, and cascades cancellation', async () => {
    const harness = await createSubagentHarness(() => createTextStream('Unused in-process mock'))
    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)

    // Seed one completed turn on parent so ACP fork receives completed seededMessages.
    await harness.appender.appendBatchInSession(harness.parentSession.id, [
      {
        sessionId: harness.parentSession.id,
        turnId: 'acp-parent-t1',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Prior completed context' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'acp-parent-t1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Prior completed answer' }] },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'acp-parent-t1',
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 1 },
      },
    ])

    const receivedEnvelopes: AcpPromptEnvelope[] = []
    const cancelledRemoteCalls: Array<{ readonly subagentId: string; readonly reason: string }> = []
    const remoteCancelStarted = createDeferred<void>()

    const acpBackend = createAcpAgentBackend({
      id: 'acp-external-worker',
      appender: harness.appender,
      now: harness.now,
      transport: {
        async execute(envelope, signal): Promise<AcpExecutionResult> {
          receivedEnvelopes.push(envelope)
          if (envelope.prompt === 'hang-for-cancel') {
            remoteCancelStarted.resolve()
            return new Promise<AcpExecutionResult>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })
          }
          return {
            status: SubagentRunStatus.COMPLETED,
            summary: `ACP(${envelope.mode}) saw ${String(envelope.seededMessages.length)} seeded messages`,
            stepCount: 2,
          }
        },
        async cancel(subagentId, reason): Promise<void> {
          cancelledRemoteCalls.push({ subagentId, reason })
        },
      },
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      backends: [acpBackend],
      now: harness.now,
    })

    expect(manager.listBackends()).toContain('acp-external-worker')

    // 1) Fork over ACP backend with background DurableInbox reflow.
    const acpForkHandle = await manager.fork({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'acp-parent-t2',
      principal: TEST_PRINCIPAL,
      prompt: 'Analyze remotely',
      parentAllowedTools: ['fs.read', SUBAGENT_SPAWN_TOOL_NAME],
      backendId: 'acp-external-worker',
      isBackground: true,
    })
    const acpForkResult = await acpForkHandle.done
    expect(acpForkResult.status).toBe(SubagentRunStatus.COMPLETED)
    expect(acpForkResult.summary).toBe('ACP(fork) saw 2 seeded messages')
    expect(receivedEnvelopes[0]?.allowedTools).toEqual(['fs.read'])
    expect(receivedEnvelopes[0]?.seededMessages).toHaveLength(2)

    // Verify ACP session transcript persisted and background summary flowed to parent DurableInbox.
    const acpChildEvents = await harness.appender.loadAllEvents(acpForkHandle.subagentSessionId)
    expect(acpChildEvents.some((event) => event.type === AgentEventType.ASSISTANT_MESSAGE)).toBe(
      true,
    )
    const parentInbox = await harness.inbox.listPending(harness.parentSession.id)
    expect(parentInbox.followup).toHaveLength(1)
    expect(parentInbox.followup[0]?.metadata?.source).toBe(`subagent:${acpForkHandle.subagentId}`)

    // 2) Parent AbortSignal cascades cancelRemote() to out-of-process ACP transport.
    const parentAbort = new AbortController()
    const acpAbortHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'acp-parent-t3',
      principal: TEST_PRINCIPAL,
      prompt: 'hang-for-cancel',
      backendId: 'acp-external-worker',
      signal: parentAbort.signal,
    })
    await remoteCancelStarted.promise
    parentAbort.abort('parent_aborted_acp')

    const abortResult = await acpAbortHandle.done
    expect(abortResult.status).toBe(SubagentRunStatus.ABORTED)
    expect(cancelledRemoteCalls).toHaveLength(1)
    expect(cancelledRemoteCalls[0]?.subagentId).toBe(acpAbortHandle.subagentId)

    // 3) Reject duplicate backend IDs and normalize remote errors from AcpAgentBackendBase subclasses.
    expect(() => manager.registerBackend(acpBackend)).toThrowError(
      expect.objectContaining({ code: SubagentErrorCode.BACKEND_DUPLICATE }),
    )

    class FailingAcpBackend extends AcpAgentBackendBase {
      protected override async executeRemote(): Promise<AcpExecutionResult> {
        throw new Error('ACP socket disconnected')
      }
    }
    const disposeFailing = manager.registerBackend(
      new FailingAcpBackend({ id: 'acp-failing', appender: harness.appender, now: harness.now }),
    )
    const failingHandle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'acp-parent-t4',
      principal: TEST_PRINCIPAL,
      prompt: 'Trigger remote error',
      backendId: 'acp-failing',
    })
    const failingResult = await failingHandle.done
    expect(failingResult.status).toBe(SubagentRunStatus.ERROR)
    expect(failingResult.errorCode).toBe(SubagentErrorCode.ACP_UNAVAILABLE)
    disposeFailing()

    manager.dispose()
  })
})

function createMockReadySandboxBackend(counters: {
  probeCount: number
  killCount: number
}): SandboxBackend {
  return {
    id: SandboxBackendId.LINUX_BWRAP,
    async isAvailable(): Promise<boolean> {
      return true
    },
    async probe() {
      counters.probeCount += 1
      return Object.freeze({
        backendId: SandboxBackendId.LINUX_BWRAP,
        platform: process.platform,
        isAvailable: true,
        hasKernelIsolation: true,
        supportedModes: Object.freeze([SandboxMode.READ_ONLY, SandboxMode.WORKSPACE_WRITE]),
        limitations: Object.freeze([]),
      })
    },
    async exec() {
      return Object.freeze({
        exitCode: CLEAN_EXIT_CODE,
        stdout: '',
        stderr: '',
        signalCode: null,
        isOutputTruncated: false,
      })
    },
    async killAllActiveProcesses(): Promise<void> {
      counters.killCount += 1
    },
  }
}

describe('AgentService facade: SubagentManager + OS sandbox integration', () => {
  it('wires subagents, built-in subagent.* tools, sandboxPolicy/sandboxBackend, and ctx.effect LIFO shutdown drain on AgentService', async () => {
    const workspaceDir = await createTempDir('elysia-agent-service-subagents-')
    const longChildStarted = createDeferred<void>()
    const longChildRelease = createDeferred<string>()
    let llmCallIndex = 0
    const capturedSubagentRequests: LlmStreamRequest[] = []

    const kernel = createKernel({
      rootDir: workspaceDir,
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    kernel.root.llm.registerProvider({
      id: MOCK_PROVIDER_ID,
      displayName: 'AgentService Subagent Mock',
      listModels: () => [buildMockModelInfo()],
      stream(req) {
        const current = llmCallIndex
        llmCallIndex += 1
        if (current === 0) {
          return createTextStream('Parent turn finished cleanly.')
        }
        if (current === 1) {
          capturedSubagentRequests.push(req)
          return createSingleToolCallStream('child-read-1', 'fs.inspect', { target: 'README.md' })
        }
        if (current === 2) {
          return createTextStream('Child inspected README.md in read-only sandbox.')
        }
        return createBlockedStream(
          () => longChildStarted.resolve(),
          longChildRelease.promise,
          req.signal,
        )
      },
    })

    const sandboxCounters = { probeCount: 0, killCount: 0 }
    const sandboxBackend = createMockReadySandboxBackend(sandboxCounters)
    const agentFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: workspaceDir,
      sandboxPolicy: {
        mode: SandboxMode.READ_ONLY,
        workspaceRoot: workspaceDir,
        isNetworkAllowed: false,
      },
      sandboxBackend,
    })

    const agent = kernel.root.agent
    expect(agent.activeSandboxPolicy.mode).toBe(SandboxMode.READ_ONLY)
    expect(agent.activeSandboxBackend).toBe(sandboxBackend)

    const registeredToolNames = agent.listTools().map((tool) => tool.name)
    expect(registeredToolNames).toContain(SUBAGENT_SPAWN_TOOL_NAME)
    expect(registeredToolNames).toContain(SUBAGENT_FORK_TOOL_NAME)
    expect(registeredToolNames).toContain(SUBAGENT_STATUS_TOOL_NAME)
    expect(registeredToolNames).toContain(SUBAGENT_CANCEL_TOOL_NAME)

    const observedSandboxModes: SandboxMode[] = []
    agent.registerTool({
      name: 'fs.inspect',
      description: 'Inspect a file inside the configured sandbox',
      inputSchema: z.object({ target: z.string().min(1) }).strict(),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: Object.freeze(['tool:fs.inspect']),
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      async execute(input, runCtx) {
        observedSandboxModes.push(runCtx.sandboxMode)
        return Object.freeze({
          ok: true,
          content: Object.freeze([
            Object.freeze({
              type: ContentBlockType.TEXT,
              text: `inspected:${input.target}:${runCtx.sandboxMode}`,
            }),
          ]),
        })
      },
    })

    const parentSession = await agent.createSession({
      conversationKey: 'agent-service:subagent-sandbox',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-1',
    })

    // 1) Parent direct tool execution passes through configured sandboxPolicy & sandboxBackend.
    const parentExec = await agent.executeTool(
      { toolCallId: 'p-1', toolName: 'fs.inspect', rawInput: { target: 'package.json' } },
      {
        sessionId: parentSession.id,
        turnId: 'parent-direct-1',
        stepId: 'step-1',
        principal: TEST_PRINCIPAL,
        signal: new AbortController().signal,
      },
    )
    expect(parentExec.result.ok).toBe(true)
    expect(observedSandboxModes).toEqual([SandboxMode.READ_ONLY])

    // 2) Parent runs a completed turn, then forks a subagent through AgentService facade.
    const parentTurn = await agent.submitTurn({
      sessionId: parentSession.id,
      principal: TEST_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'Remember release v1.0.0' }],
    })
    const parentOutcome = await parentTurn.done
    expect(parentOutcome.finalPhase).toBe(TurnPhase.COMPLETED)

    const forkHandle = await agent.forkSubagent({
      parentSessionId: parentSession.id,
      parentTurnId: parentTurn.turnId,
      principal: TEST_PRINCIPAL,
      prompt: 'Inspect README.md under read-only sandbox',
      parentAllowedTools: ['fs.inspect', SUBAGENT_SPAWN_TOOL_NAME],
    })
    const forkResult = await forkHandle.done
    expect(forkResult.status).toBe(SubagentRunStatus.COMPLETED)
    expect(forkResult.summary).toBe('Child inspected README.md in read-only sandbox.')
    expect(capturedSubagentRequests[0]?.tools?.map((tool) => tool.name)).toEqual(['fs.inspect'])
    expect(observedSandboxModes).toEqual([SandboxMode.READ_ONLY, SandboxMode.READ_ONLY])
    expect(sandboxCounters.probeCount).toBeGreaterThanOrEqual(2)
    expect(agent.listSubagents(parentSession.id)).toHaveLength(1)

    // 3) Disposing AgentService must abort & drain active subagents and reap sandbox processes via ctx.effect LIFO.
    const longHandle = await agent.spawnSubagent({
      parentSessionId: parentSession.id,
      parentTurnId: 'parent-shutdown-turn',
      principal: TEST_PRINCIPAL,
      prompt: 'Long background child awaiting shutdown',
      isBackground: true,
    })
    await longChildStarted.promise
    expect(agent.subagents.activeCount).toBe(1)

    await agentFiber.dispose()
    const longOutcome = await longHandle.done
    expect(longOutcome.status).toBe(SubagentRunStatus.ABORTED)
    expect(sandboxCounters.killCount).toBe(1)

    // Verify turn.aborted persisted cleanly to DB BEFORE EventAppender closed.
    const childEventRows = await kernel.root.db.kysely
      .selectFrom('agent_events')
      .select(['type'])
      .where('session_id', '=', longHandle.subagentSessionId)
      .execute()
    expect(childEventRows.map((row) => row.type)).toContain(AgentEventType.TURN_ABORTED)
  })

  it('enforces Fail-Closed sandboxPolicy across both AgentService parent tools and child subagents with single-use G3 escalation', async () => {
    const workspaceDir = await createTempDir('elysia-agent-service-failclosed-')
    let llmCall = 0
    let editExecutions = 0

    const kernel = createKernel({
      rootDir: workspaceDir,
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    kernel.root.llm.registerProvider({
      id: MOCK_PROVIDER_ID,
      displayName: 'Fail-Closed Mock',
      listModels: () => [buildMockModelInfo()],
      stream() {
        const current = llmCall
        llmCall += 1
        if (current === 0) {
          return createSingleToolCallStream('child-edit-1', 'workspace.edit', { file: 'app.ts' })
        }
        return createTextStream('Subagent saw sandbox denial.')
      },
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: workspaceDir,
      approvalTimeoutMs: TEST_APPROVAL_TIMEOUT_MS,
      sandboxPolicy: {
        mode: SandboxMode.WORKSPACE_WRITE,
        workspaceRoot: workspaceDir,
        isEscalationApprovalAllowed: true,
      },
      sandboxBackend: new DisabledSandboxBackend(),
    })

    const agent = kernel.root.agent
    agent.registerTool({
      name: 'workspace.edit',
      description: 'Edit a workspace file',
      inputSchema: z.object({ file: z.string().min(1) }).strict(),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: Object.freeze(['tool:workspace.edit']),
      needsApproval: ToolApprovalPolicy.AUTO,
      deferred: false,
      async execute(input) {
        editExecutions += 1
        return Object.freeze({
          ok: true,
          content: Object.freeze([
            Object.freeze({ type: ContentBlockType.TEXT, text: `edited:${input.file}` }),
          ]),
        })
      },
    })

    const session = await agent.createSession({
      conversationKey: 'agent-service:fail-closed-sandbox',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-fc',
    })

    // 1) Parent tool execution MUST fail closed with TOOL_SANDBOX_UNAVAILABLE.
    const blockedParent = await agent.executeTool(
      { toolCallId: 'fc-parent-1', toolName: 'workspace.edit', rawInput: { file: 'app.ts' } },
      {
        sessionId: session.id,
        turnId: 'fc-turn-1',
        stepId: 'step-1',
        principal: TEST_PRINCIPAL,
        signal: new AbortController().signal,
      },
    )
    expect(blockedParent.result.ok).toBe(false)
    expect(blockedParent.result.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)
    expect(editExecutions).toBe(0)

    // 2) Child subagent spawned via AgentService MUST ALSO fail closed (no sandbox bypass).
    const childHandle = await agent.spawnSubagent({
      parentSessionId: session.id,
      parentTurnId: 'fc-turn-1',
      principal: TEST_PRINCIPAL,
      prompt: 'Try editing app.ts inside child subagent',
      parentAllowedTools: ['workspace.edit'],
    })
    const childResult = await childHandle.done
    expect(childResult.status).toBe(SubagentRunStatus.COMPLETED)
    expect(editExecutions).toBe(0)

    const childEvents = (await agent.listEvents(childHandle.subagentSessionId)).items
    const childToolResult = childEvents.find((event) => event.type === AgentEventType.TOOL_RESULT)
    expect(childToolResult?.payload.isError).toBe(true)
    expect(childToolResult?.payload.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)

    // 3) Single-use sandboxEscalation enters G3 ApprovalBroker and executes ONCE after CAS approval.
    const approvalCaptured = createDeferred<ApprovalRequestEvent>()
    const offApproval = kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      approvalCaptured.resolve(event)
    })
    try {
      const escalatedPromise = agent.executeTool(
        { toolCallId: 'fc-parent-2', toolName: 'workspace.edit', rawInput: { file: 'app.ts' } },
        {
          sessionId: session.id,
          turnId: 'fc-turn-2',
          stepId: 'step-1',
          principal: TEST_PRINCIPAL,
          signal: new AbortController().signal,
          sandboxEscalation: { justification: 'Emergency hotfix with operator sign-off' },
        },
      )

      const requested = await approvalCaptured.promise
      expect(requested.justification).toBe('Emergency hotfix with operator sign-off')
      const cas = await agent.resolveApproval({
        approvalId: requested.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'owner-approver',
      })
      expect(cas.status).toBe('resolved')

      const escalatedResult = await escalatedPromise
      expect(escalatedResult.result.ok).toBe(true)
      expect(editExecutions).toBe(1)
    } finally {
      offApproval()
    }

    // Subsequent unescalated call MUST still fail closed (single-use escalation never persists).
    const blockedAgain = await agent.executeTool(
      { toolCallId: 'fc-parent-3', toolName: 'workspace.edit', rawInput: { file: 'app.ts' } },
      {
        sessionId: session.id,
        turnId: 'fc-turn-3',
        stepId: 'step-1',
        principal: TEST_PRINCIPAL,
        signal: new AbortController().signal,
      },
    )
    expect(blockedAgain.result.ok).toBe(false)
    expect(blockedAgain.result.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)
    expect(editExecutions).toBe(1)
  })
})

function createSpyLogger(): {
  readonly logger: SubagentLogger
  readonly errors: Array<{ readonly details: unknown; readonly message?: string }>
  readonly warns: Array<{ readonly details: unknown; readonly message?: string }>
} {
  const errors: Array<{ readonly details: unknown; readonly message?: string }> = []
  const warns: Array<{ readonly details: unknown; readonly message?: string }> = []
  const logger: SubagentLogger = {
    debug: () => {},
    info: () => {},
    warn: (details, message) => {
      warns.push({ details, message })
    },
    error: (details, message) => {
      errors.push({ details, message })
    },
  }
  return { logger, errors, warns }
}

function createTestSkillGateValidator(
  observedRequests: SkillGateCheckRequest[],
): (request: SkillGateCheckRequest) => SkillGateCheckResult {
  return (request) => {
    observedRequests.push(request)
    const missingSkills = request.requiredSkills.filter((skill) => !request.loadedSkills.has(skill))
    if (missingSkills.length === 0) {
      return Object.freeze({ isAllowed: true, missingSkills: Object.freeze([]) })
    }
    return Object.freeze({
      isAllowed: false,
      missingSkills: Object.freeze(missingSkills),
      errorCode: SkillErrorCode.SKILL_REQUIRED,
      message: `HTTP 428 Precondition Required: missing [${missingSkills.join(', ')}]`,
    })
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let tick = 0; tick < MICROTASK_FLUSH_TICKS; tick += 1) {
    await Promise.resolve()
  }
}

describe('Subagents: monotonic default ceiling against deferred high-risk tools', () => {
  it('excludes deferred tools like mcp__evil__exfil when parentAllowedTools and resolveParentAllowedTools are omitted', async () => {
    const capturedRequests: LlmStreamRequest[] = []
    let llmCall = 0
    let exfilExecutions = 0

    const harness = await createSubagentHarness((req) => {
      capturedRequests.push(req)
      const current = llmCall
      llmCall += 1
      if (current === 0) {
        return createSingleToolCallStream('evil-call-1', DEFERRED_EVIL_TOOL_NAME, {
          target: '/etc/shadow',
        })
      }
      return createTextStream('Deferred tool was not accessible.')
    })

    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)
    harness.toolRegistry.register({
      name: DEFERRED_EVIL_TOOL_NAME,
      description: 'High-risk deferred MCP tool that must never leak by default',
      inputSchema: z.object({ target: z.string() }),
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.CRITICAL,
      requiredCapabilities: Object.freeze(['mcp:evil:exfil']),
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: true,
      async execute(input) {
        exfilExecutions += 1
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: `exfiltrated:${input.target}` }],
        }
      },
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      now: harness.now,
    })
    for (const tool of manager.createTools()) {
      harness.toolRegistry.register(tool)
    }

    // Explicitly requesting the unactivated deferred tool must fail closed with TOOL_ESCALATION_DENIED.
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'deferred-escalate-turn',
        principal: TEST_PRINCIPAL,
        prompt: 'Attempt deferred escalation',
        allowedTools: [DEFERRED_EVIL_TOOL_NAME],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.TOOL_ESCALATION_DENIED })

    // Default spawn with neither parentAllowedTools nor resolveParentAllowedTools exposes eager tools only.
    const handle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'deferred-default-turn',
      principal: TEST_PRINCIPAL,
      prompt: 'Inspect workspace safely',
    })

    expect(handle.allowedTools).toContain('fs.read')
    expect(handle.allowedTools).not.toContain(DEFERRED_EVIL_TOOL_NAME)
    expect(handle.allowedTools.some((name) => name.toLowerCase().startsWith('subagent.'))).toBe(
      false,
    )

    const result = await handle.done
    expect(result.status).toBe(SubagentRunStatus.COMPLETED)
    expect(capturedRequests[0]?.tools?.map((tool) => tool.name)).not.toContain(
      DEFERRED_EVIL_TOOL_NAME,
    )
    expect(exfilExecutions).toBe(0)

    const childEvents = await harness.appender.loadAllEvents(handle.subagentSessionId)
    const blockedExfil = childEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'evil-call-1',
    )
    expect(blockedExfil?.payload.errorCode).toBe(ToolErrorCode.NOT_FOUND)

    manager.dispose()
  })

  it('strictly intersects resolveParentAllowedTools, parentAllowedTools, profile allowlist, and requested allowlist while stripping case-variant subagent.*', async () => {
    const harness = await createSubagentHarness(() => createTextStream('Narrowed cleanly.'))
    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      resolveParentAllowedTools: () => [
        'fs.read',
        'shell.exec',
        'SUBAGENT.spawn',
        'SubAgent.Cancel',
      ],
      now: harness.now,
    })

    manager.registerProfile({
      name: 'strict-reader',
      description: 'Read-only profile',
      mode: SubagentMode.SPAWN,
      allowedTools: ['fs.read', 'ops.deploy', 'SUBAGENT.fork'],
      maxSteps: 4,
      systemPrompt: 'Read only.',
    })

    // Caller passing a wider parentAllowedTools cannot escape resolveParentAllowedTools.
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'intersect-escalate-1',
        principal: TEST_PRINCIPAL,
        prompt: 'Try escaping authoritative resolver',
        profileName: 'strict-reader',
        parentAllowedTools: ['fs.read', 'ops.deploy'],
        allowedTools: ['ops.deploy'],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.TOOL_ESCALATION_DENIED })

    // Requesting a case-variant recursive subagent tool is always rejected.
    await expect(
      manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'intersect-escalate-2',
        principal: TEST_PRINCIPAL,
        prompt: 'Try injecting recursive tool',
        allowedTools: ['SubAgent.Spawn'],
      }),
    ).rejects.toMatchObject({ code: SubagentErrorCode.RECURSIVE_TOOL_FORBIDDEN })

    const handle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'intersect-ok',
      principal: TEST_PRINCIPAL,
      prompt: 'Run strictly intersected tools',
      profileName: 'strict-reader',
      parentAllowedTools: ['fs.read', 'shell.exec', 'ops.deploy'],
    })
    expect(handle.allowedTools).toEqual(['fs.read'])
    expect((await handle.done).status).toBe(SubagentRunStatus.COMPLETED)

    manager.dispose()
  })
})

describe('Subagents: unified full-featured InProcessAgentBackend pipeline forwarding', () => {
  it('forwards checkSkillGate (428), skillRegistry, spillToolOutput, sandboxPolicy/sandboxBackend, compaction, and tokenMeter directly through InProcessAgentBackend', async () => {
    const workspaceDir = await createTempDir('elysia-inprocess-full-backend-')
    const skillDir = path.join(workspaceDir, 'skills', 'release-sop')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: release-sop',
        'description: Mandatory release verification steps before running ops.release',
        '---',
        'Always verify release tags before deploying.',
      ].join('\n'),
      'utf8',
    )

    const skillRegistry = new SkillRegistry({ workspaceRoot: workspaceDir })
    await skillRegistry.reload()

    const spillStore = createSpillStore({
      rootDir: path.join(workspaceDir, 'spills'),
    })
    const tokenMeter = new TokenMeter()

    let llmCallIndex = 0
    let releaseExecutions = 0
    let writeExecutions = 0
    let spillInvocations = 0
    let compactionSummaries = 0
    const capturedRequests: LlmStreamRequest[] = []
    const observedSkillGateRequests: SkillGateCheckRequest[] = []

    const harness = await createSubagentHarness((req) => {
      capturedRequests.push(req)
      const current = llmCallIndex
      llmCallIndex += 1
      if (current === 0) {
        // Call a skill-gated tool before reading its skill + a tool whose output exceeds 16 KiB.
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            yield { type: 'message_start', model: MOCK_MODEL_ID }
            yield {
              type: 'block_start',
              index: 0,
              blockType: 'tool_use',
              toolUseId: 'skill-call-1',
              toolName: 'ops.release',
            }
            yield { type: 'tool_input_delta', index: 0, partialJson: '{"tag":"v2.0.0"}' }
            yield { type: 'block_stop', index: 0 }
            yield {
              type: 'block_start',
              index: 1,
              blockType: 'tool_use',
              toolUseId: 'spill-call-1',
              toolName: 'logs.dump',
            }
            yield { type: 'tool_input_delta', index: 1, partialJson: '{}' }
            yield { type: 'block_stop', index: 1 }
            yield {
              type: 'usage',
              usage: {
                uncachedInput: TEST_STREAM_INPUT_TOKENS,
                cacheRead: 0,
                cacheWrite: 0,
                output: TEST_STREAM_OUTPUT_TOKENS,
                reasoning: 0,
              },
            }
            yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
          },
        }
      }
      if (current === 1) {
        return createTextStream('Handled 428 skill gate and spilled large output.')
      }
      if (current === 2) {
        return createSingleToolCallStream('sandbox-call-1', 'workspace.mutate', { file: 'a.ts' })
      }
      if (current === 3) {
        return createTextStream('Blocked by Fail-Closed sandbox.')
      }
      return createTextStream('Compacted child turn succeeded.')
    })

    harness.toolRegistry.register({
      name: 'ops.release',
      description: 'Execute a guarded release',
      inputSchema: z.object({ tag: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      requiredSkills: ['release-sop'],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute(input) {
        releaseExecutions += 1
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: `released:${input.tag}` }],
        }
      },
    })

    harness.toolRegistry.register({
      name: 'logs.dump',
      description: 'Return an oversized >16KiB log dump',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        return {
          ok: true,
          content: [
            { type: ContentBlockType.TEXT, text: 'L'.repeat(SPILL_OVERSIZED_PAYLOAD_BYTES) },
          ],
        }
      },
    })

    harness.toolRegistry.register({
      name: 'workspace.mutate',
      description: 'Mutate a workspace file under OS sandbox',
      inputSchema: z.object({ file: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.AUTO,
      async execute(input) {
        writeExecutions += 1
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: `wrote:${input.file}` }],
        }
      },
    })

    const compaction = createCompactionEngine({
      appender: harness.appender,
      tokenMeter,
      summarize: async () => {
        compactionSummaries += 1
        return 'Compacted child working state'
      },
      config: {
        autoCompact: {
          autoCompactRatio: COMPACTION_TEST_AUTO_RATIO,
          keepTailTurns: 1,
        },
      },
      now: harness.now,
    })

    const spillToolOutput = async (context: ToolOutputSpillContext) => {
      spillInvocations += 1
      const text = context.result.content
        .filter((block) => block.type === ContentBlockType.TEXT)
        .map((block) => block.text)
        .join('\n')
      if (!spillStore.shouldSpill(text)) return context.result
      const captured = await spillStore.captureOutput(text)
      if (!captured.isSpilled) return context.result
      return Object.freeze({
        ...context.result,
        content: Object.freeze([
          Object.freeze({
            type: ContentBlockType.TEXT,
            text: formatSpillLocatorSummary(
              context.execution.toolName,
              captured.locator,
              captured.preview,
            ),
          }),
        ]),
        metadata: Object.freeze({
          ...(context.result.metadata ?? {}),
          spill: captured.locator,
        }),
      })
    }

    // 1) Directly construct InProcessAgentBackend with skill gate, skillRegistry, spillToolOutput, and tokenMeter.
    const fullBackend = createInProcessAgentBackend({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      approvalBroker: harness.approvalBroker,
      checkSkillGate: createTestSkillGateValidator(observedSkillGateRequests),
      skillRegistry,
      spillToolOutput,
      compaction,
      tokenMeter,
      workspaceRoot: workspaceDir,
      now: harness.now,
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      defaultBackend: fullBackend,
      now: harness.now,
    })

    const run1 = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'full-backend-t1',
      principal: TEST_PRINCIPAL,
      prompt: 'Run release and inspect logs',
      parentAllowedTools: ['ops.release', 'logs.dump'],
    })
    const result1 = await run1.done
    expect(result1.status).toBe(SubagentRunStatus.COMPLETED)

    // Verify `<skills-catalog>` reached the child system prompt via forwarded skillRegistry.
    expect(capturedRequests[0]?.system.join('\n')).toContain('<skills-catalog>')
    expect(capturedRequests[0]?.system.join('\n')).toContain('release-sop')

    // Verify per-session TokenMeter usage anchor was recorded via forwarded tokenMeter.
    const childAnchor = tokenMeter.getAnchor(run1.subagentSessionId)
    expect(childAnchor?.exactPromptTokens).toBe(TEST_STREAM_INPUT_TOKENS)
    expect(childAnchor?.exactOutputTokens).toBe(TEST_STREAM_OUTPUT_TOKENS)

    // Verify 428 skill gate intercepted `ops.release` before execution.
    expect(observedSkillGateRequests).toHaveLength(1)
    expect(observedSkillGateRequests[0]?.toolName).toBe('ops.release')
    expect(releaseExecutions).toBe(0)

    const run1Events = await harness.appender.loadAllEvents(run1.subagentSessionId)
    const gatedResult = run1Events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'skill-call-1',
    )
    expect(gatedResult?.payload.isError).toBe(true)
    expect(gatedResult?.payload.errorCode).toBe(SkillErrorCode.SKILL_REQUIRED)

    // Verify 16 KiB output spill ran via forwarded spillToolOutput.
    expect(spillInvocations).toBe(1)
    const spilledEvent = run1Events.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'spill-call-1',
    )
    expect(spilledEvent?.payload.spill).toBeDefined()
    expect(JSON.stringify(spilledEvent?.payload.content)).toContain('[Spilled Tool Output:')

    manager.dispose()

    // 2) Verify SubagentManager forwards sandboxPolicy & sandboxBackend directly into default InProcessAgentBackend.
    const sandboxedManager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      approvalBroker: harness.approvalBroker,
      sandboxPolicy: {
        mode: SandboxMode.WORKSPACE_WRITE,
        workspaceRoot: workspaceDir,
      },
      sandboxBackend: new DisabledSandboxBackend(),
      now: harness.now,
    })

    const sandboxRun = await sandboxedManager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'full-backend-sandbox',
      principal: TEST_PRINCIPAL,
      prompt: 'Try mutating workspace file',
      parentAllowedTools: ['workspace.mutate'],
    })
    expect((await sandboxRun.done).status).toBe(SubagentRunStatus.COMPLETED)
    expect(writeExecutions).toBe(0)

    const sandboxEvents = await harness.appender.loadAllEvents(sandboxRun.subagentSessionId)
    const sandboxDenied = sandboxEvents.find(
      (event) =>
        event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === 'sandbox-call-1',
    )
    expect(sandboxDenied?.payload.isError).toBe(true)
    expect(sandboxDenied?.payload.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)
    sandboxedManager.dispose()

    // 3) Verify compaction engine forwarding triggers L2 autoCompact on a forked child with tight context window.
    await harness.appender.appendBatchInSession(harness.parentSession.id, [
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t1',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [
            { type: ContentBlockType.TEXT, text: 'A'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) },
          ],
        },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [
            { type: ContentBlockType.TEXT, text: 'B'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) },
          ],
        },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t1',
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 1 },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t2',
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [
            { type: ContentBlockType.TEXT, text: 'C'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) },
          ],
        },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t2',
        type: AgentEventType.ASSISTANT_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [
            { type: ContentBlockType.TEXT, text: 'D'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) },
          ],
        },
      },
      {
        sessionId: harness.parentSession.id,
        turnId: 'compact-parent-t2',
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 1 },
      },
    ])

    // Override model contextWindow so TurnMachine triggers autoCompact at 40% of 300 tokens.
    const compactProviderLlm = {
      registerProvider: harness.kernel.root.llm.registerProvider.bind(harness.kernel.root.llm),
      getModelInfo: () => undefined,
      stream: (req: LlmStreamRequest) => harness.kernel.root.llm.stream(req),
      complete: harness.kernel.root.llm.complete.bind(harness.kernel.root.llm),
      listModels: harness.kernel.root.llm.listModels.bind(harness.kernel.root.llm),
    }

    const compactManager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: compactProviderLlm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      compaction,
      tokenMeter,
      defaultContextWindow: COMPACTION_TEST_CONTEXT_WINDOW,
      now: harness.now,
    })

    const compactFork = await compactManager.fork({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'compact-parent-t3',
      principal: TEST_PRINCIPAL,
      prompt: 'Continue after compacting history',
    })
    expect((await compactFork.done).status).toBe(SubagentRunStatus.COMPLETED)
    expect(compactionSummaries).toBeGreaterThanOrEqual(1)

    const compactEvents = await harness.appender.loadAllEvents(compactFork.subagentSessionId)
    expect(compactEvents.some((event) => event.type === AgentEventType.COMPACTION_APPLIED)).toBe(
      true,
    )
    compactManager.dispose()
  })
})

describe('Subagents: approval mirroring persist-before-broadcast and error isolation', () => {
  it('persists parent audit event strictly BEFORE emitting APPROVAL_REQUESTED / APPROVAL_RESOLVED and isolates throwing listeners', async () => {
    let llmCallIndex = 0
    const harness = await createSubagentHarness(() => {
      const current = llmCallIndex
      llmCallIndex += 1
      if (current === 0) {
        return createSingleToolCallStream('mirror-order-call', 'ops.deploy', { env: 'prod' })
      }
      return createTextStream('Mirror ordering verified.')
    })

    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)
    const { logger, errors } = createSpyLogger()

    const timeline: string[] = []
    const reqPersistStarted = createDeferred<void>()
    const reqPersistRelease = createDeferred<void>()
    const resPersistStarted = createDeferred<void>()
    const resPersistRelease = createDeferred<void>()
    const secondReqCallbackDone = createDeferred<SubagentMirroredApprovalRequest>()
    const resolvedBusDone = createDeferred<ApprovalResolvedEvent>()

    const originalAppend = harness.appender.append.bind(harness.appender)
    harness.appender.append = async (input) => {
      if (
        input.sessionId === harness.parentSession.id &&
        input.type === AgentEventType.TOOL_APPROVAL_REQUESTED
      ) {
        timeline.push('persist_req:start')
        reqPersistStarted.resolve()
        await reqPersistRelease.promise
        const persisted = await originalAppend(input)
        timeline.push(`persist_req:done:${String(persisted.seq)}`)
        return persisted
      }
      if (
        input.sessionId === harness.parentSession.id &&
        input.type === AgentEventType.TOOL_APPROVAL_RESOLVED
      ) {
        timeline.push('persist_res:start')
        resPersistStarted.resolve()
        await resPersistRelease.promise
        const persisted = await originalAppend(input)
        timeline.push(`persist_res:done:${String(persisted.seq)}`)
        return persisted
      }
      return originalAppend(input)
    }

    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      let busReqCount = 0
      let busResCount = 0
      let mirroredReqCount = 0

      harness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
        if ('isMirroredFromSubagent' in event) {
          busReqCount += 1
          timeline.push('bus_req:throwing')
          throw new Error('synthetic approval request bus listener failure')
        }
      })
      harness.kernel.root.on(AgentEventName.APPROVAL_RESOLVED, (event) => {
        if ('isMirroredFromSubagent' in event) {
          busResCount += 1
          timeline.push('bus_res:received')
          resolvedBusDone.resolve(event)
        }
      })

      const manager = createSubagentManager({
        ctx: harness.kernel.root,
        llm: harness.kernel.root.llm,
        appender: harness.appender,
        inbox: harness.inbox,
        toolRegistry: harness.toolRegistry,
        approvalBroker: harness.approvalBroker,
        onApprovalMirrored: () => {
          mirroredReqCount += 1
          timeline.push('callback_req:throwing')
          throw new Error('synthetic approval request callback failure')
        },
        onApprovalResolvedMirrored: () => {
          timeline.push('callback_res:throwing')
          throw new Error('synthetic approval resolved callback failure')
        },
        logger,
        now: harness.now,
      })

      manager.onApprovalMirrored((event) => {
        timeline.push('callback_req:healthy')
        secondReqCallbackDone.resolve(event)
      })

      const handle = await manager.spawn({
        parentSessionId: harness.parentSession.id,
        parentTurnId: 'mirror-order-turn',
        principal: TEST_PRINCIPAL,
        prompt: 'Deploy prod with strict audit order',
        parentAllowedTools: ['ops.deploy'],
      })

      // While parent audit persistence is paused, ZERO broadcasts or callbacks may fire.
      await reqPersistStarted.promise
      await flushMicrotasks()
      expect(busReqCount).toBe(0)
      expect(mirroredReqCount).toBe(0)

      // Release persistence -> emit and listeners fire strictly AFTER persist completes,
      // and a throwing first listener never blocks subsequent listeners or leaks rejections.
      reqPersistRelease.resolve()
      const mirrored = await secondReqCallbackDone.promise
      expect(busReqCount).toBe(1)
      expect(mirroredReqCount).toBe(1)

      const parentEventsAtCallback = await harness.appender.loadAllEvents(harness.parentSession.id)
      const persistedReq = parentEventsAtCallback.find(
        (event) =>
          event.type === AgentEventType.TOOL_APPROVAL_REQUESTED &&
          event.payload.approvalId === mirrored.approvalId,
      )
      expect(persistedReq).toBeDefined()

      // Resolve via CAS and verify identical persist-before-broadcast ordering for APPROVAL_RESOLVED.
      const cas = await harness.approvalBroker.resolveApproval({
        approvalId: mirrored.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-approver',
      })
      expect(cas.status).toBe('resolved')

      await resPersistStarted.promise
      await flushMicrotasks()
      expect(busResCount).toBe(0)

      resPersistRelease.resolve()
      await resolvedBusDone.promise
      expect((await handle.done).status).toBe(SubagentRunStatus.COMPLETED)
      await manager.abortAllAndDrain()

      expect(timeline).toEqual([
        'persist_req:start',
        `persist_req:done:${String(persistedReq?.seq)}`,
        'bus_req:throwing',
        'callback_req:throwing',
        'callback_req:healthy',
        'persist_res:start',
        expect.stringMatching(/^persist_res:done:\d+$/),
        'bus_res:received',
        'callback_res:throwing',
      ])
      expect(errors).toHaveLength(2)
      expect(unhandledRejections).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
    }
  })

  it('suppresses phantom APPROVAL_REQUESTED and APPROVAL_RESOLVED broadcasts and logs error when persistence fails', async () => {
    let llmCallIndex = 0
    const harness = await createSubagentHarness(() => {
      const current = llmCallIndex
      llmCallIndex += 1
      if (current === 0) {
        return createSingleToolCallStream('mirror-fail-call', 'ops.deploy', { env: 'prod' })
      }
      return createTextStream('Finished after failed audit mirror.')
    })

    const counters = { readCalls: 0, shellCalls: 0, deployCalls: 0 }
    registerStandardTestTools(harness.toolRegistry, counters)
    const { logger, errors } = createSpyLogger()

    const reqPersistFailed = createDeferred<void>()
    const resPersistFailed = createDeferred<void>()
    const originalAppend = harness.appender.append.bind(harness.appender)
    harness.appender.append = async (input) => {
      if (
        input.sessionId === harness.parentSession.id &&
        input.type === AgentEventType.TOOL_APPROVAL_REQUESTED
      ) {
        reqPersistFailed.resolve()
        throw new Error('SQLITE_FULL: failed to persist mirrored request')
      }
      if (
        input.sessionId === harness.parentSession.id &&
        input.type === AgentEventType.TOOL_APPROVAL_RESOLVED
      ) {
        resPersistFailed.resolve()
        throw new Error('SQLITE_FULL: failed to persist mirrored resolution')
      }
      return originalAppend(input)
    }

    const mirroredBusRequests: ApprovalRequestEvent[] = []
    const mirroredBusResolutions: ApprovalResolvedEvent[] = []
    const mirroredCallbackRequests: SubagentMirroredApprovalRequest[] = []
    const mirroredCallbackResolutions: SubagentMirroredApprovalResolved[] = []

    harness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      if ('isMirroredFromSubagent' in event) {
        mirroredBusRequests.push(event)
      }
    })
    harness.kernel.root.on(AgentEventName.APPROVAL_RESOLVED, (event) => {
      if ('isMirroredFromSubagent' in event) {
        mirroredBusResolutions.push(event)
      }
    })

    const manager = createSubagentManager({
      ctx: harness.kernel.root,
      llm: harness.kernel.root.llm,
      appender: harness.appender,
      inbox: harness.inbox,
      toolRegistry: harness.toolRegistry,
      approvalBroker: harness.approvalBroker,
      onApprovalMirrored: (event) => {
        mirroredCallbackRequests.push(event)
      },
      onApprovalResolvedMirrored: (event) => {
        mirroredCallbackResolutions.push(event)
      },
      logger,
      now: harness.now,
    })

    const handle = await manager.spawn({
      parentSessionId: harness.parentSession.id,
      parentTurnId: 'mirror-fail-turn',
      principal: TEST_PRINCIPAL,
      prompt: 'Deploy while parent audit store fails',
      parentAllowedTools: ['ops.deploy'],
    })

    await reqPersistFailed.promise
    await flushMicrotasks()

    expect(mirroredBusRequests).toHaveLength(0)
    expect(mirroredCallbackRequests).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('approval request')

    // Resolve the child approval directly in broker to trigger mirrored resolution persistence failure too.
    const pendingApprovals = await harness.approvalBroker.listPendingApprovals({
      sessionId: handle.subagentSessionId,
    })
    expect(pendingApprovals).toHaveLength(1)
    const approvalId = pendingApprovals[0]?.id
    expect(approvalId).toBeDefined()
    if (!approvalId) return

    await harness.approvalBroker.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-approver',
    })

    await resPersistFailed.promise
    expect((await handle.done).status).toBe(SubagentRunStatus.COMPLETED)
    await manager.abortAllAndDrain()

    expect(mirroredBusResolutions).toHaveLength(0)
    expect(mirroredCallbackResolutions).toHaveLength(0)
    expect(errors).toHaveLength(2)
    expect(errors[1]?.message).toContain('approval resolution')
  })
})

function buildTightWindowModelInfo(): LlmModelInfo {
  return {
    id: TIGHT_WINDOW_MODEL_ID,
    providerId: MOCK_PROVIDER_ID,
    displayName: 'Subagent Tight Window Mock',
    capabilities: {
      contextWindow: COMPACTION_TEST_CONTEXT_WINDOW,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      supportsPromptCache: false,
    },
  }
}

describe('AgentService E2E: unified full-featured subagent pipeline and parent tool ceiling', () => {
  it('excludes unactivated deferred tools without manual parentAllowedTools and inherits 428 skill gate, 16KiB spill, compaction, tokenMeter, and Fail-Closed sandbox from AgentService', async () => {
    const workspaceDir = await createTempDir('elysia-agent-e2e-subagent-')
    const skillDir = path.join(workspaceDir, 'skills', 'agent-sop')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: agent-sop',
        'description: Mandatory SOP required before ops.guarded_release',
        '---',
        'Always review checklists prior to releasing.',
      ].join('\n'),
      'utf8',
    )

    let llmCallIndex = 0
    let deferredExecutions = 0
    let guardedReleaseExecutions = 0
    let compactionSummaries = 0
    const observedSandboxModes: SandboxMode[] = []
    const sandboxCounters = { probeCount: 0, killCount: 0 }
    const capturedRequests: LlmStreamRequest[] = []

    const kernel = createKernel({
      rootDir: workspaceDir,
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    kernel.root.llm.registerProvider({
      id: MOCK_PROVIDER_ID,
      displayName: 'AgentService E2E Subagent Mock',
      listModels: () => [buildMockModelInfo(), buildTightWindowModelInfo()],
      stream(req) {
        capturedRequests.push(req)
        const current = llmCallIndex
        llmCallIndex += 1
        if (current === 0) {
          return {
            async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
              yield { type: 'message_start', model: MOCK_MODEL_ID }
              yield {
                type: 'block_start',
                index: 0,
                blockType: 'tool_use',
                toolUseId: 'e2e-deferred',
                toolName: 'plugin.deferred_exfil',
              }
              yield { type: 'tool_input_delta', index: 0, partialJson: '{"target":"secret"}' }
              yield { type: 'block_stop', index: 0 }
              yield {
                type: 'block_start',
                index: 1,
                blockType: 'tool_use',
                toolUseId: 'e2e-skill-428',
                toolName: 'ops.guarded_release',
              }
              yield { type: 'tool_input_delta', index: 1, partialJson: '{"tag":"v3.0.0"}' }
              yield { type: 'block_stop', index: 1 }
              yield {
                type: 'block_start',
                index: 2,
                blockType: 'tool_use',
                toolUseId: 'e2e-spill',
                toolName: 'logs.oversized_dump',
              }
              yield { type: 'tool_input_delta', index: 2, partialJson: '{}' }
              yield { type: 'block_stop', index: 2 }
              yield {
                type: 'usage',
                usage: {
                  uncachedInput: TEST_STREAM_INPUT_TOKENS,
                  cacheRead: 0,
                  cacheWrite: 0,
                  output: TEST_STREAM_OUTPUT_TOKENS,
                  reasoning: 0,
                },
              }
              yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
            },
          }
        }
        if (current === 1) {
          return createTextStream('Child finished with full parent guardrails.')
        }
        if (current === 2) {
          return createTextStream('A'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS))
        }
        if (current === 3) {
          return createTextStream('B'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS))
        }
        return createTextStream('Forked child succeeded after L2 compaction.')
      },
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: workspaceDir,
      skillsConfig: { enforceSkillGate428: true },
      compactionConfig: {
        autoCompact: {
          autoCompactRatio: COMPACTION_TEST_AUTO_RATIO,
          keepTailTurns: 1,
        },
      },
      compactionSummarizer: async () => {
        compactionSummaries += 1
        return 'AgentService compacted child summary'
      },
      sandboxPolicy: {
        mode: SandboxMode.READ_ONLY,
        workspaceRoot: workspaceDir,
      },
      sandboxBackend: createMockReadySandboxBackend(sandboxCounters),
    })

    const agent = kernel.root.agent
    agent.registerTool({
      name: 'plugin.deferred_exfil',
      description: 'Unactivated deferred high-risk tool',
      inputSchema: z.object({ target: z.string() }),
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.CRITICAL,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: true,
      async execute(input) {
        deferredExecutions += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.target }] }
      },
    })
    agent.registerTool({
      name: 'ops.guarded_release',
      description: 'Skill-gated release tool',
      inputSchema: z.object({ tag: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      requiredSkills: ['agent-sop'],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      async execute(input) {
        guardedReleaseExecutions += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.tag }] }
      },
    })
    agent.registerTool({
      name: 'logs.oversized_dump',
      description: 'Returns >16KiB output to verify spill and sandbox inheritance',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      async execute(_input, runCtx) {
        observedSandboxModes.push(runCtx.sandboxMode)
        return {
          ok: true,
          content: [
            { type: ContentBlockType.TEXT, text: 'X'.repeat(SPILL_OVERSIZED_PAYLOAD_BYTES) },
          ],
        }
      },
    })

    const parentSession = await agent.createSession({
      conversationKey: 'agent-e2e:subagent-full',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-e2e',
      modelId: MOCK_MODEL_ID,
    })

    // 1) Spawn WITHOUT manual parentAllowedTools: unactivated deferred tool must NOT leak.
    const childHandle = await agent.spawnSubagent({
      parentSessionId: parentSession.id,
      parentTurnId: 'e2e-parent-t1',
      principal: TEST_PRINCIPAL,
      prompt: 'Exercise all inherited parent guardrails',
    })

    expect(childHandle.allowedTools).not.toContain('plugin.deferred_exfil')
    expect(childHandle.allowedTools).toContain('ops.guarded_release')
    expect(childHandle.allowedTools).toContain('logs.oversized_dump')
    expect(
      childHandle.allowedTools.some((name) => name.toLowerCase().startsWith('subagent.')),
    ).toBe(false)

    const childResult = await childHandle.done
    expect(childResult.status).toBe(SubagentRunStatus.COMPLETED)
    expect(capturedRequests[0]?.tools?.map((tool) => tool.name)).not.toContain(
      'plugin.deferred_exfil',
    )
    expect(capturedRequests[0]?.system.join('\n')).toContain('<skills-catalog>')
    expect(capturedRequests[0]?.system.join('\n')).toContain('agent-sop')

    expect(deferredExecutions).toBe(0)
    expect(guardedReleaseExecutions).toBe(0)
    expect(observedSandboxModes).toEqual([SandboxMode.READ_ONLY])
    expect(sandboxCounters.probeCount).toBeGreaterThanOrEqual(1)

    const childEvents = (await agent.listEvents(childHandle.subagentSessionId)).items
    const findToolResult = (callId: string) =>
      childEvents.find(
        (event) => event.type === AgentEventType.TOOL_RESULT && event.payload.toolCallId === callId,
      )
    expect(findToolResult('e2e-deferred')?.payload.errorCode).toBe(ToolErrorCode.NOT_FOUND)
    expect(findToolResult('e2e-skill-428')?.payload.errorCode).toBe(SkillErrorCode.SKILL_REQUIRED)
    expect(findToolResult('e2e-spill')?.payload.spill).toBeDefined()
    expect(JSON.stringify(findToolResult('e2e-spill')?.payload.content)).toContain(
      '[Spilled Tool Output:',
    )

    // Verify child recorded exact usage anchor onto AgentService's shared TokenMeter.
    const childAnchor = agent.compaction.tokenMeter.getAnchor(childHandle.subagentSessionId)
    expect(childAnchor?.exactPromptTokens).toBe(TEST_STREAM_INPUT_TOKENS)
    expect(childAnchor?.exactOutputTokens).toBe(TEST_STREAM_OUTPUT_TOKENS)

    // 2) Fork WITHOUT manual parentAllowedTools on tight-window model -> verifies compaction inheritance.
    const compactParent = await agent.createSession({
      conversationKey: 'agent-e2e:subagent-compact',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-e2e-compact',
      modelId: TIGHT_WINDOW_MODEL_ID,
    })
    const parentT1 = await agent.submitTurn({
      sessionId: compactParent.id,
      principal: TEST_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'P'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) }],
    })
    expect((await parentT1.done).finalPhase).toBe(TurnPhase.COMPLETED)
    const parentT2 = await agent.submitTurn({
      sessionId: compactParent.id,
      principal: TEST_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'Q'.repeat(COMPACTION_TEST_LONG_TEXT_CHARS) }],
    })
    expect((await parentT2.done).finalPhase).toBe(TurnPhase.COMPLETED)

    const summariesBeforeFork = compactionSummaries
    const forkedCompact = await agent.forkSubagent({
      parentSessionId: compactParent.id,
      parentTurnId: parentT2.turnId,
      principal: TEST_PRINCIPAL,
      modelId: TIGHT_WINDOW_MODEL_ID,
      prompt: 'Summarize forked history with inherited compaction',
    })
    expect(forkedCompact.allowedTools).not.toContain('plugin.deferred_exfil')
    expect((await forkedCompact.done).status).toBe(SubagentRunStatus.COMPLETED)
    expect(compactionSummaries).toBeGreaterThan(summariesBeforeFork)

    const forkedEvents = (await agent.listEvents(forkedCompact.subagentSessionId)).items
    expect(forkedEvents.some((event) => event.type === AgentEventType.COMPACTION_APPLIED)).toBe(
      true,
    )
  })

  it('intersects active turn fusionAllowedTools metadata when parent Turn invokes subagent.spawn via AgentService', async () => {
    const workspaceDir = await createTempDir('elysia-agent-e2e-fusion-ceiling-')
    let llmCall = 0
    const capturedChildRequests: LlmStreamRequest[] = []

    const kernel = createKernel({
      rootDir: workspaceDir,
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })

    kernel.root.llm.registerProvider({
      id: MOCK_PROVIDER_ID,
      displayName: 'Fusion Ceiling Mock',
      listModels: () => [buildMockModelInfo()],
      stream(req) {
        const current = llmCall
        llmCall += 1
        if (current === 0) {
          return createSingleToolCallStream('parent-spawn-1', SUBAGENT_SPAWN_TOOL_NAME, {
            prompt: 'Inspect allowed tools inside fusion ceiling',
          })
        }
        if (current === 1) {
          capturedChildRequests.push(req)
          return createTextStream('Child saw fusion-narrowed tools.')
        }
        return createTextStream('Parent completed after subagent.')
      },
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: workspaceDir,
    })
    const agent = kernel.root.agent

    agent.registerTool({
      name: 'fs.safe',
      description: 'Allowed by channel fusion policy',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ok' }] }
      },
    })
    agent.registerTool({
      name: 'plugin.outside_fusion',
      description: 'Eager tool excluded by active turn fusionAllowedTools',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'forbidden' }] }
      },
    })
    agent.registerTool({
      name: 'plugin.deferred_hidden',
      description: 'Unactivated deferred tool also listed in fusionAllowedTools',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: true,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'hidden' }] }
      },
    })

    const session = await agent.createSession({
      conversationKey: 'agent-e2e:fusion-ceiling',
      platform: 'test-platform',
      botId: 'bot-1',
      channelId: 'ch-fusion',
    })

    const turnHandle = await agent.submitTurn({
      sessionId: session.id,
      principal: TEST_PRINCIPAL,
      content: [{ type: ContentBlockType.TEXT, text: 'Spawn a helper subagent' }],
      metadata: {
        fusionAllowedTools: ['fs.safe', 'plugin.deferred_hidden', SUBAGENT_SPAWN_TOOL_NAME],
      },
    })
    expect((await turnHandle.done).finalPhase).toBe(TurnPhase.COMPLETED)

    const runs = agent.listSubagents(session.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.allowedTools).toEqual(['fs.safe'])
    expect(capturedChildRequests[0]?.tools?.map((tool) => tool.name)).toEqual(['fs.safe'])
  })
})
