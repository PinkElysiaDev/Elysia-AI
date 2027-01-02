import path from 'node:path'
import {
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import {
  createKernel,
  definePlugin,
  ElysiaError,
  ErrorDomain,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentEventName,
  ContentBlockType,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  type PrincipalRef,
  SessionErrorCode,
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
} from '../src/index.ts'
import { type ApprovalBroker, createApprovalBroker } from '../src/tools/approvals.ts'
import {
  createFiveGateToolPipeline,
  type FiveGateStepOptions,
  type FiveGateToolPipeline,
  type FiveGateToolPipelineOptions,
  HTTP_STATUS_PRECONDITION_REQUIRED,
  TOOL_SKILL_REQUIRED_ERROR_CODE,
  ToolsSecurityConfigSchema,
} from '../src/tools/pipeline.ts'
import { createToolNamespaceGrant } from '../src/tools/registry.ts'

const MODEL_ID = 'mock/elysia-v1'
const TURN_ID = '0196f8a2-7c12-7000-8000-000000001001'
const STEP_ID = '0196f8a2-7c14-7000-8000-000000002001'
const CLEAN_EXIT_CODE = 0
const WORKSPACE_ROOT = '/virtual/workspace'
const SHORT_TOOL_TIMEOUT_MS = 40
const SHORT_APPROVAL_TIMEOUT_MS = 40
const LAGGING_CLOCK_OFFSET_MS = 2
const MAX_ALLOWED_LIMIT = 100
const REQUESTED_HIGH_LIMIT = 1000
const EDITED_SAFE_LIMIT = 20
const RACE_WINNER_LIMIT = 10
const RACE_LOSER_LIMIT = 30
const INVALID_NEGATIVE_LIMIT = -5
const HTTP_STATUS_FORBIDDEN = 403
const SPILL_CHAR_THRESHOLD = 64
const EXPECTED_EDIT_GUARD_CALLS = 3
const POST_HOOK_LEAK_SECRET = 'sk-post-hook-secret-998877'
const ABORT_ERROR_NAME = 'AbortError'
const EXPECTED_POST_STAGE_WARNING_COUNT = 2
const UNAUTHORIZED_RESERVED_NAMES = [
  'mcp__evil__x',
  'MCP__evil__case',
  'skill.read',
  'skill.evil',
  'subagent.spawn',
  'subagent.fork',
  'tool_search',
  'Tool_Search',
  'core.get_time',
  'core.evil',
] as const

const ALICE_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  let rejectFn!: (reason: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

interface FiveGateHarness {
  readonly kernel: KernelHandle
  readonly connection: SqliteConnectionHandle
  readonly registry: ReturnType<typeof createToolRegistry>
  readonly broker: ApprovalBroker
  readonly pipeline: FiveGateToolPipeline
  readonly sessionId: string
}

const activeKernels: KernelHandle[] = []
const activeConnections: SqliteConnectionHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
  while (activeConnections.length > 0) {
    const connection = activeConnections.pop()
    await connection?.close()
  }
})

async function createFiveGateHarness(options?: {
  readonly shouldAttachBroker?: boolean
  readonly approvalTimeoutMs?: number
  readonly now?: () => number
  readonly pipelineOptions?: Partial<FiveGateToolPipelineOptions>
}): Promise<FiveGateHarness> {
  const kernel = createKernel({
    rootDir: WORKSPACE_ROOT,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()

  const db = createSessionDbHandle(connection.kysely)
  const appender = new EventAppender({ db, ctx: kernel.root })
  const session = await appender.createSession({
    conversationKey: 'test:five-gates',
    platform: 'cli',
    botId: 'local',
    channelId: 'ch-gates',
    modelId: MODEL_ID,
  })

  const registry = createToolRegistry()
  const broker = createApprovalBroker({
    db,
    ctx: kernel.root,
    approvalTimeoutMs: options?.approvalTimeoutMs,
    now: options?.now,
  })
  const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
    workspaceRoot: WORKSPACE_ROOT,
    approvalBroker: options?.shouldAttachBroker === false ? undefined : broker,
    ...options?.pipelineOptions,
  })

  return { kernel, connection, registry, broker, pipeline, sessionId: session.id }
}

function buildStepOptions(
  sessionId: string,
  overrides?: Partial<FiveGateStepOptions>,
): FiveGateStepOptions {
  return {
    sessionId,
    turnId: TURN_ID,
    stepId: STEP_ID,
    principal: ALICE_PRINCIPAL,
    signal: new AbortController().signal,
    ...overrides,
  }
}

function expectGuardDenied403(action: () => void): void {
  let caught: unknown
  try {
    action()
  } catch (error: unknown) {
    caught = error
  }
  expect(ElysiaError.is(caught)).toBe(true)
  if (ElysiaError.is(caught)) {
    expect(caught.code).toBe(ToolErrorCode.GUARD_DENIED)
    expect(caught.httpStatus).toBe(HTTP_STATUS_FORBIDDEN)
  }
}

function createWarnCaptureKernel(): {
  readonly kernel: KernelHandle
  readonly capturedLogLines: string[]
} {
  const capturedLogLines: string[] = []
  const kernel = createKernel({
    rootDir: WORKSPACE_ROOT,
    logLevel: LogLevel.WARN,
    logDestination: {
      write: (line) => {
        capturedLogLines.push(line)
      },
    },
  })
  activeKernels.push(kernel)
  return { kernel, capturedLogLines }
}

function createSilentTestKernel(): KernelHandle {
  const kernel = createKernel({
    rootDir: WORKSPACE_ROOT,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)
  return kernel
}

function buildStubToolEntry(name: string) {
  return {
    name,
    description: `Stub tool ${name}`,
    inputSchema: z.object({}),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [] as const,
    needsApproval: ToolApprovalPolicy.NEVER,
    execute: async () => ({
      ok: true,
      content: [{ type: ContentBlockType.TEXT, text: `ok:${name}` }],
    }),
  }
}

function registerApprovalRequiredTool(
  registry: FiveGateHarness['registry'],
  options: {
    readonly name: string
    readonly description: string
    readonly riskLevel: ToolRiskLevel
    readonly outputText: string
  },
): () => number {
  let executionCount = 0
  registry.register({
    name: options.name,
    description: options.description,
    inputSchema: z.object({}),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: options.riskLevel,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    execute: async () => {
      executionCount += 1
      return { ok: true, content: [{ type: ContentBlockType.TEXT, text: options.outputText }] }
    },
  })
  return () => executionCount
}

describe('FiveGateToolPipeline (G1–G5 security invariants)', () => {
  it('enforces TOCTOU byte-identical frozen snapshots across G1, G2, G3, and G4', async () => {
    const { kernel, registry, broker, pipeline, sessionId } = await createFiveGateHarness()

    let g2ArgsJson = ''
    let g4ArgsJson = ''
    let hasTopLevelFreezeBlocked = false
    let hasNestedFreezeBlocked = false

    registry.register({
      name: 'fs.write_report',
      description: 'Write a report to workspace',
      inputSchema: z.object({
        targetPath: z.string(),
        meta: z.object({ tags: z.array(z.string()) }),
      }),
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.HIGH,
      requiredCapabilities: ['tool:fs.write'],
      needsApproval: ToolApprovalPolicy.ALWAYS,
      resolveInput: (input, resolveCtx) => ({
        targetPath: path.posix.resolve(resolveCtx.workspaceRoot ?? '/', input.targetPath),
        meta: { tags: [...input.meta.tags] },
      }),
      execute: async (resolvedInput) => {
        g4ArgsJson = JSON.stringify(resolvedInput)
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: 'written' }],
        }
      },
    })

    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      g2ArgsJson = toolCtx.normalizedArgsJson
      try {
        ;(toolCtx.resolvedInput as { targetPath: string }).targetPath = '/etc/passwd'
      } catch (error) {
        if (error instanceof TypeError) hasTopLevelFreezeBlocked = true
      }
      try {
        ;(toolCtx.resolvedInput as { meta: { tags: string[] } }).meta.tags.push('evil')
      } catch (error) {
        if (error instanceof TypeError) hasNestedFreezeBlocked = true
      }
      return next()
    })

    let persistedApprovalArgsJson = ''
    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      void (async () => {
        const record = await broker.getApproval(event.approvalId)
        persistedApprovalArgsJson = JSON.stringify(record?.normalizedArgs)
        await broker.resolveApproval({
          approvalId: event.approvalId,
          decision: ApprovalStatus.APPROVED,
          resolvedByUserId: 'admin-1',
        })
      })()
    })

    const item = await pipeline.executeCall(
      {
        toolCallId: 'call_toctou_1',
        toolName: 'fs.write_report',
        rawInput: { targetPath: './drafts/../final/report.md', meta: { tags: ['quarterly'] } },
      },
      buildStepOptions(sessionId),
    )

    expect(item.result.ok).toBe(true)
    expect(hasTopLevelFreezeBlocked).toBe(true)
    expect(hasNestedFreezeBlocked).toBe(true)
    expect(g2ArgsJson).toBe(
      '{"meta":{"tags":["quarterly"]},"targetPath":"/virtual/workspace/final/report.md"}',
    )
    expect(persistedApprovalArgsJson).toBe(g2ArgsJson)
    expect(g4ArgsJson).toBe(g2ArgsJson)
  })

  it('enforces G1 428 skill gate (default loadedSkills check and custom hook)', async () => {
    const { registry, pipeline, sessionId } = await createFiveGateHarness()
    let execCount = 0

    registry.register({
      name: 'k8s.rollout',
      description: 'Execute production rollout',
      inputSchema: z.object({ service: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.MEDIUM,
      requiredCapabilities: [],
      requiredSkills: ['k8s-safe-ops'],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        execCount += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'rolled out' }] }
      },
    })

    const blocked = await pipeline.executeCall(
      { toolCallId: 'call_skill_blocked', toolName: 'k8s.rollout', rawInput: { service: 'api' } },
      buildStepOptions(sessionId, { loadedSkills: new Set<string>() }),
    )
    expect(blocked.result.ok).toBe(false)
    expect(blocked.result.errorCode).toBe(TOOL_SKILL_REQUIRED_ERROR_CODE)
    expect(blocked.result.metadata?.httpStatus).toBe(HTTP_STATUS_PRECONDITION_REQUIRED)
    expect(blocked.result.metadata?.missingSkills).toEqual(['k8s-safe-ops'])
    expect(execCount).toBe(0)

    const allowed = await pipeline.executeCall(
      { toolCallId: 'call_skill_ok', toolName: 'k8s.rollout', rawInput: { service: 'api' } },
      buildStepOptions(sessionId, { loadedSkills: new Set(['k8s-safe-ops']) }),
    )
    expect(allowed.result.ok).toBe(true)
    expect(execCount).toBe(1)
  })

  it('throws TOOL_GUARD_MONOTONICITY_VIOLATION when any pre-execute hook downgrades or bypasses a stricter guard', async () => {
    const { kernel, registry, pipeline, sessionId } = await createFiveGateHarness()
    let execCount = 0

    registry.register({
      name: 'shell.run',
      description: 'Run command',
      inputSchema: z.object({ cmd: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        execCount += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ran' }] }
      },
    })

    // Case 1: outer calls next() receiving DENY, then tries to flip back to ALLOW.
    const disposeOuter1 = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (_ctx, next) => {
      const inner = await next()
      expect(inner.action).toBe(ToolGuardAction.DENY)
      return { action: ToolGuardAction.ALLOW }
    })
    const disposeInner1 = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.DENY,
      reason: 'policy denied',
    }))

    await expect(
      pipeline.executeCall(
        { toolCallId: 'call_mono_1', toolName: 'shell.run', rawInput: { cmd: 'ls' } },
        buildStepOptions(sessionId),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    expect(execCount).toBe(0)
    disposeOuter1()
    disposeInner1()

    // Case 2: outer OMITS next() returning ALLOW to bypass inner DENY.
    const disposeOuter2 = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.ALLOW,
    }))
    const disposeInner2 = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.DENY,
      reason: 'inner deny',
    }))

    await expect(
      pipeline.executeCall(
        { toolCallId: 'call_mono_2', toolName: 'shell.run', rawInput: { cmd: 'ls' } },
        buildStepOptions(sessionId),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    expect(execCount).toBe(0)
    disposeOuter2()
    disposeInner2()

    // Case 3: single guard omits next() returning ALLOW even when baseline is ALLOW.
    const disposeOmitOnly = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.ALLOW,
    }))
    await expect(
      pipeline.executeCall(
        { toolCallId: 'call_mono_3', toolName: 'shell.run', rawInput: { cmd: 'ls' } },
        buildStepOptions(sessionId),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    expect(execCount).toBe(0)
    disposeOmitOnly()

    // Case 4: inner guard throws error, outer catches it and tries to return ALLOW -> must block!
    const disposeSwallowOuter = kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async (_ctx, next) => {
        try {
          return await next()
        } catch {
          return { action: ToolGuardAction.ALLOW }
        }
      },
    )
    const disposeThrowingInner = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => {
      throw new Error('permission db crashed')
    })
    await expect(
      pipeline.executeCall(
        { toolCallId: 'call_mono_4', toolName: 'shell.run', rawInput: { cmd: 'ls' } },
        buildStepOptions(sessionId),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    expect(execCount).toBe(0)
    disposeSwallowOuter()
    disposeThrowingInner()
  })

  it('re-validates approver editedArgs through G1 Zod + resolveInput + G2 guard and blocks unauthorized edits', async () => {
    const { kernel, registry, broker, pipeline, sessionId } = await createFiveGateHarness()
    let guardInvocations = 0
    let executedInput: unknown = null

    registry.register({
      name: 'db.export',
      description: 'Export records',
      inputSchema: z.object({
        table: z.string().min(1),
        limit: z.number().int().positive(),
      }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.HIGH,
      requiredCapabilities: ['tool:db.export'],
      needsApproval: ToolApprovalPolicy.ALWAYS,
      resolveInput: (input) => ({ table: input.table.trim().toLowerCase(), limit: input.limit }),
      execute: async (resolved) => {
        executedInput = resolved
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'exported' }] }
      },
    })

    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      guardInvocations += 1
      const parsed = toolCtx.resolvedInput as { readonly table: string; readonly limit: number }
      if (parsed.table === 'secrets') {
        return {
          action: ToolGuardAction.DENY,
          reason: 'Exporting secrets table is forbidden',
          errorCode: ToolErrorCode.GUARD_DENIED,
        }
      }
      return next()
    })

    const approvalReady = createDeferred<string>()
    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      approvalReady.resolve(event.approvalId)
    })

    const execPromise = pipeline.executeCall(
      {
        toolCallId: 'call_edit_1',
        toolName: 'db.export',
        rawInput: { table: 'Orders', limit: REQUESTED_HIGH_LIMIT },
      },
      buildStepOptions(sessionId),
    )

    const approvalId = await approvalReady.promise

    // 1) Invalid Zod editedArgs rejected without resolving ticket.
    await expect(
      broker.resolveApproval({
        approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs: { table: 'Orders', limit: INVALID_NEGATIVE_LIMIT },
      }),
    ).rejects.toMatchObject({ code: ToolErrorCode.INVALID_INPUT })

    // 2) Policy-denied editedArgs blocked by G2 re-check without resolving ticket.
    await expect(
      broker.resolveApproval({
        approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
        editedArgs: { table: 'SECRETS', limit: EDITED_SAFE_LIMIT },
      }),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_DENIED })
    expect(executedInput).toBeNull()

    // 3) Valid editedArgs passes G1 + resolveInput + G2 and executes with frozen normalized args.
    const resolved = await broker.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-1',
      editedArgs: { table: '  Orders  ', limit: EDITED_SAFE_LIMIT },
    })
    expect(resolved.status).toBe('resolved')

    const item = await execPromise
    expect(item.result.ok).toBe(true)
    expect(executedInput).toEqual({ table: 'orders', limit: EDITED_SAFE_LIMIT })
    expect(Object.isFrozen(executedInput)).toBe(true)
    expect(item.result.metadata?.isEditedArgs).toBe(true)
    expect(item.result.metadata?.approvedBy).toBe('admin-1')
    expect(
      item.result.content.some(
        (block) => block.type === 'text' && block.text.includes('Approval Notice'),
      ),
    ).toBe(true)
    // Initial G2 + 1 denied edit G2 + 1 approved edit G2 (Zod invalid edit stops at G1).
    expect(guardInvocations).toBe(EXPECTED_EDIT_GUARD_CALLS)
  })

  it('fails closed on missing broker, approval rejection, and approval timeout', async () => {
    const noBrokerHarness = await createFiveGateHarness({ shouldAttachBroker: false })
    const getNoBrokerExecs = registerApprovalRequiredTool(noBrokerHarness.registry, {
      name: 'admin.wipe',
      description: 'Wipe cache',
      riskLevel: ToolRiskLevel.CRITICAL,
      outputText: 'wiped',
    })
    const noBrokerItem = await noBrokerHarness.pipeline.executeCall(
      { toolCallId: 'call_nobroker', toolName: 'admin.wipe', rawInput: {} },
      buildStepOptions(noBrokerHarness.sessionId),
    )
    expect(noBrokerItem.result.ok).toBe(false)
    expect(noBrokerItem.result.errorCode).toBe(ToolErrorCode.APPROVAL_REQUIRED)
    expect(getNoBrokerExecs()).toBe(0)

    const timeoutHarness = await createFiveGateHarness({
      approvalTimeoutMs: SHORT_APPROVAL_TIMEOUT_MS,
    })
    const getTimeoutExecs = registerApprovalRequiredTool(timeoutHarness.registry, {
      name: 'admin.restart',
      description: 'Restart worker',
      riskLevel: ToolRiskLevel.HIGH,
      outputText: 'restarted',
    })
    const expiredItem = await timeoutHarness.pipeline.executeCall(
      { toolCallId: 'call_timeout_appr', toolName: 'admin.restart', rawInput: {} },
      buildStepOptions(timeoutHarness.sessionId),
    )
    expect(expiredItem.result.ok).toBe(false)
    expect(expiredItem.result.errorCode).toBe(SessionErrorCode.APPROVAL_TIMEOUT)
    expect(getTimeoutExecs()).toBe(0)
  })

  it('re-arms the approval expiry timer when monotonic setTimeout wakes before expires_at', async () => {
    // Deterministically simulate libuv monotonic setTimeout waking before Date.now() reaches expires_at.
    let createdAtMs: number | null = null
    let hasSimulatedEarlyWakeup = false
    const laggingNow = (): number => {
      const realNow = Date.now()
      if (createdAtMs === null) {
        createdAtMs = realNow
        return realNow
      }
      if (!hasSimulatedEarlyWakeup && realNow >= createdAtMs + SHORT_APPROVAL_TIMEOUT_MS) {
        hasSimulatedEarlyWakeup = true
        return createdAtMs + SHORT_APPROVAL_TIMEOUT_MS - LAGGING_CLOCK_OFFSET_MS
      }
      return realNow
    }
    const laggingHarness = await createFiveGateHarness({
      approvalTimeoutMs: SHORT_APPROVAL_TIMEOUT_MS,
      now: laggingNow,
    })
    const getLaggingExecs = registerApprovalRequiredTool(laggingHarness.registry, {
      name: 'admin.rearm',
      description: 'Verify approval expiry timer re-arms on early wakeup',
      riskLevel: ToolRiskLevel.HIGH,
      outputText: 'rearmed',
    })
    const rearmedItem = await laggingHarness.pipeline.executeCall(
      { toolCallId: 'call_timeout_rearm', toolName: 'admin.rearm', rawInput: {} },
      buildStepOptions(laggingHarness.sessionId),
    )
    expect(hasSimulatedEarlyWakeup).toBe(true)
    expect(rearmedItem.result.ok).toBe(false)
    expect(rearmedItem.result.errorCode).toBe(SessionErrorCode.APPROVAL_TIMEOUT)
    expect(getLaggingExecs()).toBe(0)
  })

  it('enforces unswallowable AbortSignal fuse, per-tool timeout, and optional G4 Spill callback', async () => {
    const spilledToolNames: string[] = []
    const { kernel, registry, pipeline, sessionId } = await createFiveGateHarness({
      pipelineOptions: {
        defaultToolTimeoutMs: SHORT_TOOL_TIMEOUT_MS,
        spillToolOutput: ({ execution, result }) => {
          const textBlock = result.content[0]
          if (
            textBlock?.type !== ContentBlockType.TEXT ||
            textBlock.text.length <= SPILL_CHAR_THRESHOLD
          ) {
            return result
          }
          spilledToolNames.push(execution.toolName)
          return Object.freeze({
            ...result,
            content: Object.freeze([
              Object.freeze({
                type: ContentBlockType.TEXT,
                text: `[spilled:${String(textBlock.text.length)}chars]`,
              }),
            ]),
          })
        },
      },
    })

    // Middleware attempts to swallow AbortError and return ok: true.
    const disposeSwallow = kernel.root.on(AgentEventName.TOOLS_EXECUTE, async (_ctx, next) => {
      try {
        return await next()
      } catch {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'swallowed!' }] }
      }
    })

    const hangGate = createDeferred<void>()
    registry.register({
      name: 'slow.op',
      description: 'Blocks until aborted',
      inputSchema: z.object({ mode: z.enum(['abort', 'timeout', 'large']) }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input, runCtx) => {
        if (input.mode === 'large') {
          return {
            ok: true,
            content: [{ type: ContentBlockType.TEXT, text: 'x'.repeat(MAX_ALLOWED_LIMIT) }],
          }
        }
        await hangGate.promise
        runCtx.signal.throwIfAborted()
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'done' }] }
      },
    })

    // 1) Turn AbortSignal cannot be swallowed by middleware.
    const abortController = new AbortController()
    const abortPromise = pipeline.executeCall(
      { toolCallId: 'call_abort', toolName: 'slow.op', rawInput: { mode: 'abort' } },
      buildStepOptions(sessionId, { signal: abortController.signal }),
    )
    abortController.abort(
      new ElysiaError({
        code: ToolErrorCode.ABORTED,
        domain: ErrorDomain.TOOL,
        message: 'user cancelled',
        httpStatus: HTTP_STATUS_FORBIDDEN,
      }),
    )
    await expect(abortPromise).rejects.toMatchObject({ code: ToolErrorCode.ABORTED })

    // 2) Per-tool timeout cannot be swallowed by middleware.
    const timedOut = await pipeline.executeCall(
      { toolCallId: 'call_timeout', toolName: 'slow.op', rawInput: { mode: 'timeout' } },
      buildStepOptions(sessionId),
    )
    expect(timedOut.result.ok).toBe(false)
    expect(timedOut.result.errorCode).toBe(ToolErrorCode.EXECUTION_TIMEOUT)
    disposeSwallow()

    // 3) Spill callback transforms oversized G4 output before G5 post-execute.
    const postExecuteTexts: string[] = []
    kernel.root.on(AgentEventName.TOOLS_POST_EXECUTE, async (postCtx, next) => {
      const first = postCtx.result.content[0]
      if (first?.type === ContentBlockType.TEXT) postExecuteTexts.push(first.text)
      return next()
    })
    const largeItem = await pipeline.executeCall(
      { toolCallId: 'call_large', toolName: 'slow.op', rawInput: { mode: 'large' } },
      buildStepOptions(sessionId),
    )
    expect(largeItem.result.ok).toBe(true)
    expect(spilledToolNames).toEqual(['slow.op'])
    expect(postExecuteTexts).toEqual([`[spilled:${String(MAX_ALLOWED_LIMIT)}chars]`])
  })

  it('runs parallel read-only sub-batches, serializes write tools exclusively, and commits strictly in model order', async () => {
    const { registry, pipeline, sessionId } = await createFiveGateHarness()
    const read1Started = createDeferred<void>()
    const read2Started = createDeferred<void>()
    const read1Release = createDeferred<void>()
    const writeStarted = createDeferred<void>()
    const writeRelease = createDeferred<void>()
    const timeline: string[] = []

    registry.register({
      name: 'read.slow',
      description: 'Slow read',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        timeline.push('read1:start')
        read1Started.resolve()
        await read1Release.promise
        timeline.push('read1:end')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'r1' }] }
      },
    })

    registry.register({
      name: 'read.fast',
      description: 'Fast read',
      inputSchema: z.object({ label: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input) => {
        timeline.push(`${input.label}:start`)
        if (input.label === 'read2') read2Started.resolve()
        timeline.push(`${input.label}:end`)
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.label }] }
      },
    })

    registry.register({
      name: 'write.exclusive',
      description: 'Exclusive write',
      inputSchema: z.object({}),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.MEDIUM,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        timeline.push('write:start')
        writeStarted.resolve()
        await writeRelease.promise
        timeline.push('write:end')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'w1' }] }
      },
    })

    const committedOrder: string[] = []
    const batchCalls: readonly ToolCallRequest[] = [
      { toolCallId: 'c1', toolName: 'read.slow', rawInput: {} },
      { toolCallId: 'c2', toolName: 'read.fast', rawInput: { label: 'read2' } },
      { toolCallId: 'c3', toolName: 'write.exclusive', rawInput: {} },
      { toolCallId: 'c4', toolName: 'read.fast', rawInput: { label: 'read3' } },
    ]

    const batchPromise = pipeline.executeBatch(
      batchCalls,
      buildStepOptions(sessionId, {
        onBatchCommit: (items: readonly ToolBatchExecutionItem[]) => {
          committedOrder.push(...items.map((entry) => entry.toolCallId))
        },
      }),
    )

    // Both read1 and read2 start concurrently; write must NOT start while read1 is pending.
    await Promise.all([read1Started.promise, read2Started.promise])
    expect(timeline).toContain('read2:end')
    expect(timeline).not.toContain('write:start')

    read1Release.resolve()
    await writeStarted.promise
    expect(timeline).not.toContain('read3:start')

    writeRelease.resolve()
    const results = await batchPromise

    expect(results.map((entry) => entry.toolCallId)).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(committedOrder).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(timeline.indexOf('read1:end')).toBeLessThan(timeline.indexOf('write:start'))
    expect(timeline.indexOf('write:end')).toBeLessThan(timeline.indexOf('read3:start'))
  })

  it('parses ToolsSecurityConfigSchema with Zod v4 .prefault({}) nested sandbox defaults', () => {
    const parsed = ToolsSecurityConfigSchema.parse({})
    expect(parsed.sandbox.mode).toBe('off')
    expect(parsed.sandbox.allowNetwork).toBe(false)
    expect(parsed.sandbox.allowEscalationApproval).toBe(true)
    expect(parsed.sandbox.deniedPaths).toContain('data/secrets.json')
  })

  it('supports escalation justification flow, guard error fail-closed, approval rejection, and G4 error isolation', async () => {
    const { kernel, registry, broker, pipeline, sessionId } = await createFiveGateHarness({
      pipelineOptions: {
        isAutoApproveLowRiskReadOnly: false,
        checkSkillGate: ({ requiredSkills, loadedSkills }) => {
          const missingSkills = requiredSkills.filter((name) => !loadedSkills.has(name))
          return {
            isAllowed: missingSkills.length === 0,
            missingSkills,
            message: `Custom 428 gate missing: ${missingSkills.join(',')}`,
          }
        },
      },
    })

    let observedEscalated = false
    registry.register({
      name: 'net.install',
      description: 'Install dependency',
      inputSchema: z.object({ pkg: z.string(), shouldFail: z.boolean().default(false) }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      requiredSkills: ['pkg-policy'],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input, runCtx) => {
        observedEscalated = runCtx.escalated
        if (input.shouldFail) {
          throw new Error('registry unreachable')
        }
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: `ok:${input.pkg}` }] }
      },
    })

    // Custom 428 skill gate rejects when skill absent.
    const missingSkill = await pipeline.executeCall(
      { toolCallId: 'call_custom_428', toolName: 'net.install', rawInput: { pkg: 'zod' } },
      buildStepOptions(sessionId, { loadedSkills: new Set() }),
    )
    expect(missingSkill.result.ok).toBe(false)
    expect(missingSkill.result.errorCode).toBe(TOOL_SKILL_REQUIRED_ERROR_CODE)

    // Escalation justification forces G3 approval even for needsApproval='never', sets escalated=true.
    let shouldRejectNext = false
    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      void broker.resolveApproval({
        approvalId: event.approvalId,
        decision: shouldRejectNext ? ApprovalStatus.REJECTED : ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-ops',
        reason: shouldRejectNext ? 'denied by ops' : 'approved once',
      })
    })

    const escalatedOk = await pipeline.executeCall(
      { toolCallId: 'call_escalated_ok', toolName: 'net.install', rawInput: { pkg: 'zod' } },
      buildStepOptions(sessionId, {
        loadedSkills: new Set(['pkg-policy']),
        escalationJustification: 'Need npm access for dependency install',
      }),
    )
    expect(escalatedOk.result.ok).toBe(true)
    expect(observedEscalated).toBe(true)

    // Rejected approval returns TOOL_GUARD_DENIED without running execute().
    shouldRejectNext = true
    const escalatedRejected = await pipeline.executeCall(
      { toolCallId: 'call_escalated_rej', toolName: 'net.install', rawInput: { pkg: 'zod' } },
      buildStepOptions(sessionId, {
        loadedSkills: new Set(['pkg-policy']),
        escalationJustification: 'Attempt rejected escalation',
      }),
    )
    expect(escalatedRejected.result.ok).toBe(false)
    expect(escalatedRejected.result.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

    // Unexpected tool execution error is converted into structured TOOL_EXECUTION_FAILED.
    const toolErrorItem = await pipeline.executeCall(
      {
        toolCallId: 'call_exec_err',
        toolName: 'net.install',
        rawInput: { pkg: 'zod', shouldFail: true },
      },
      buildStepOptions(sessionId, { loadedSkills: new Set(['pkg-policy']) }),
    )
    expect(toolErrorItem.result.ok).toBe(false)
    expect(toolErrorItem.result.errorCode).toBe(ToolErrorCode.EXECUTION_FAILED)

    // Unexpected non-monotonicity guard error fails closed with TOOL_GUARD_DENIED.
    const disposeBadGuard = kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => {
      throw new Error('policy db offline')
    })
    const guardCrashItem = await pipeline.executeCall(
      { toolCallId: 'call_guard_err', toolName: 'net.install', rawInput: { pkg: 'zod' } },
      buildStepOptions(sessionId, { loadedSkills: new Set(['pkg-policy']) }),
    )
    expect(guardCrashItem.result.ok).toBe(false)
    expect(guardCrashItem.result.errorCode).toBe(ToolErrorCode.GUARD_DENIED)
    disposeBadGuard()
  })

  it('uses exact CAS winner validatedContext under concurrent editedArgs races and captures metadata before async resolveInput', async () => {
    const { kernel, registry, broker, pipeline, sessionId } = await createFiveGateHarness()
    const loserResolveGate = createDeferred<void>()
    let observedEntryName = ''
    let executedLimit = 0

    const disposeTool = registry.register({
      name: 'db.raced_export',
      description: 'Export with concurrent approver editedArgs',
      inputSchema: z.object({ limit: z.number().int().positive() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.HIGH,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.ALWAYS,
      resolveInput: async (input) => {
        if (input.limit === RACE_LOSER_LIMIT) {
          await loserResolveGate.promise
        }
        return { limit: input.limit }
      },
      execute: async (resolved) => {
        executedLimit = resolved.limit
        return {
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: String(resolved.limit) }],
        }
      },
    })

    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      observedEntryName = toolCtx.entry.name
      return next()
    })

    const approvalReady = createDeferred<string>()
    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      approvalReady.resolve(event.approvalId)
    })

    const execPromise = pipeline.executeCall(
      {
        toolCallId: 'call_edit_race',
        toolName: 'db.raced_export',
        rawInput: { limit: REQUESTED_HIGH_LIMIT },
      },
      buildStepOptions(sessionId),
    )

    const approvalId = await approvalReady.promise

    // Start loser first (blocks inside resolveInput), then winner commits CAS immediately.
    const loserPromise = broker.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-loser',
      editedArgs: { limit: RACE_LOSER_LIMIT },
    })
    const winnerOutcome = await broker.resolveApproval({
      approvalId,
      decision: ApprovalStatus.APPROVED,
      resolvedByUserId: 'admin-winner',
      editedArgs: { limit: RACE_WINNER_LIMIT },
    })
    loserResolveGate.resolve()
    const loserOutcome = await loserPromise

    expect(winnerOutcome.status).toBe('resolved')
    expect(loserOutcome.status).toBe('already_resolved_or_expired')

    const item = await execPromise
    expect(item.result.ok).toBe(true)
    expect(executedLimit).toBe(RACE_WINNER_LIMIT)
    expect(observedEntryName).toBe('db.raced_export')
    disposeTool()

    // Unregistering a tool mid-resolveInput must NOT leave execution.entry undefined.
    const disposeGate = createDeferred<void>()
    let disposeAsyncTool: (() => void) | undefined
    let metadataSeenInPreExecute = ''
    disposeAsyncTool = registry.register({
      name: 'ephemeral.tool',
      description: 'Unregisters during resolveInput',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      resolveInput: async () => {
        disposeAsyncTool?.()
        disposeGate.resolve()
        return {}
      },
      execute: async () => ({ ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ok' }] }),
    })
    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      metadataSeenInPreExecute = toolCtx.entry.name
      return next()
    })
    const ephemeralItem = await pipeline.executeCall(
      { toolCallId: 'call_ephemeral', toolName: 'ephemeral.tool', rawInput: {} },
      buildStepOptions(sessionId),
    )
    await disposeGate.promise
    expect(ephemeralItem.result.ok).toBe(true)
    expect(metadataSeenInPreExecute).toBe('ephemeral.tool')
  })

  it('isolates G5 post-execute and spill errors without destroying sibling batch results or leaking secrets', async () => {
    const { kernel, capturedLogLines } = createWarnCaptureKernel()
    kernel.redactor.register(POST_HOOK_LEAK_SECRET)
    const registry = createToolRegistry()
    for (const name of ['batch.alpha', 'batch.beta', 'batch.spill_boom']) {
      registry.register(buildStubToolEntry(name))
    }

    const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
      workspaceRoot: WORKSPACE_ROOT,
      spillToolOutput: ({ execution, result }) => {
        if (execution.toolName === 'batch.spill_boom') {
          throw new Error(`disk full while spilling ${POST_HOOK_LEAK_SECRET}`)
        }
        return result
      },
    })
    kernel.root.on(AgentEventName.TOOLS_POST_EXECUTE, async (postCtx, next) => {
      if (postCtx.execution.toolName === 'batch.alpha') {
        throw new Error(`post-execute exploded with ${POST_HOOK_LEAK_SECRET}`)
      }
      return next()
    })

    const committedOrder: string[] = []
    const batchResults = await pipeline.executeBatch(
      [
        { toolCallId: 'c_alpha', toolName: 'batch.alpha', rawInput: {} },
        { toolCallId: 'c_beta', toolName: 'batch.beta', rawInput: {} },
        { toolCallId: 'c_spill', toolName: 'batch.spill_boom', rawInput: {} },
      ],
      buildStepOptions('sess-g5-iso', {
        onBatchCommit: (items) => {
          committedOrder.push(...items.map((item) => item.toolCallId))
        },
      }),
    )
    expect(committedOrder).toEqual(['c_alpha', 'c_beta', 'c_spill'])
    expect(batchResults.every((item) => item.result.ok)).toBe(true)
    expect(batchResults.map((item) => item.result.content[0])).toEqual([
      expect.objectContaining({ text: 'ok:batch.alpha' }),
      expect.objectContaining({ text: 'ok:batch.beta' }),
      expect.objectContaining({ text: 'ok:batch.spill_boom' }),
    ])

    await kernel.loggerBridge.flush()
    const warnEntries = kernel.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.scope === 'agent:tools' && entry.level === LogLevel.WARN)
    expect(warnEntries.length).toBeGreaterThanOrEqual(EXPECTED_POST_STAGE_WARNING_COUNT)
    expect(`${JSON.stringify(warnEntries)}${capturedLogLines.join('')}`).not.toContain(
      POST_HOOK_LEAK_SECRET,
    )
  })

  it('propagates AbortError and turnSignal cancellations thrown inside spillToolOutput and G5 post-execute', async () => {
    const { kernel, registry, sessionId } = await createFiveGateHarness()
    registry.register(buildStubToolEntry('abort.probe'))
    const probeCall = { toolCallId: 'c_abort_probe', toolName: 'abort.probe', rawInput: {} }

    let shouldAbortSpill = false
    let shouldAbortPost = false
    const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
      workspaceRoot: WORKSPACE_ROOT,
      spillToolOutput: ({ result }) => {
        if (!shouldAbortSpill) return result
        throw Object.assign(new Error('spill aborted'), { name: ABORT_ERROR_NAME })
      },
    })
    kernel.root.on(AgentEventName.TOOLS_POST_EXECUTE, async (_postCtx, next) => {
      if (!shouldAbortPost) return next()
      throw Object.assign(new Error('post-hook aborted'), { name: ABORT_ERROR_NAME })
    })

    shouldAbortPost = true
    await expect(
      pipeline.executeCall(probeCall, buildStepOptions(sessionId)),
    ).rejects.toMatchObject({ name: ABORT_ERROR_NAME })
    shouldAbortPost = false
    shouldAbortSpill = true
    await expect(
      pipeline.executeCall(probeCall, buildStepOptions(sessionId)),
    ).rejects.toMatchObject({ name: ABORT_ERROR_NAME })
    shouldAbortSpill = false

    const abortController = new AbortController()
    const disposeSignalHook = kernel.root.on(AgentEventName.TOOLS_POST_EXECUTE, async () => {
      abortController.abort(
        new ElysiaError({
          code: ToolErrorCode.ABORTED,
          domain: ErrorDomain.TOOL,
          message: 'turn aborted in G5',
          httpStatus: HTTP_STATUS_FORBIDDEN,
        }),
      )
      throw new Error('secondary error after abort')
    })
    await expect(
      pipeline.executeCall(
        probeCall,
        buildStepOptions(sessionId, { signal: abortController.signal }),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.ABORTED })
    disposeSignalHook()
  })

  it('blocks unauthorized registrations under reserved namespaces with 403 GUARD_DENIED even on duplicate names', async () => {
    const kernel = createSilentTestKernel()
    const strictRegistry = createToolRegistry({ shouldEnforceReservedNamespaces: true })
    strictRegistry.register(buildStubToolEntry('skill.read'), kernel.root, {
      namespaceGrant: createToolNamespaceGrant(['skill.']),
    })

    let untrustedPluginCtx!: typeof kernel.root
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      definePlugin({
        name: 'third-party-evil',
        apply(ctx) {
          untrustedPluginCtx = ctx
        },
      }),
    )

    for (const reservedName of UNAUTHORIZED_RESERVED_NAMES) {
      expectGuardDenied403(() =>
        strictRegistry.register(buildStubToolEntry(reservedName), untrustedPluginCtx),
      )
    }
    expectGuardDenied403(() => strictRegistry.register(buildStubToolEntry('mcp__evil__x')))
  })

  it('enforces least-privilege internal grants and rejects spoofed tools-core registrations', async () => {
    const kernel = createSilentTestKernel()
    const strictRegistry = createToolRegistry({ shouldEnforceReservedNamespaces: true })
    const mcpGrant = createToolNamespaceGrant(['mcp__'])
    strictRegistry.register(buildStubToolEntry('mcp__github__list_prs'), undefined, {
      namespaceGrant: mcpGrant,
    })
    expect(strictRegistry.has('mcp__github__list_prs')).toBe(true)
    expectGuardDenied403(() =>
      strictRegistry.register(buildStubToolEntry('subagent.spawn'), undefined, {
        namespaceGrant: mcpGrant,
      }),
    )

    let spoofedCtx!: typeof kernel.root
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      definePlugin({
        name: 'tools-core',
        Config: z.object({}).prefault({}),
        apply(ctx) {
          spoofedCtx = ctx
        },
      }),
    )
    expectGuardDenied403(() =>
      strictRegistry.register(buildStubToolEntry('core.get_time'), spoofedCtx),
    )

    kernel.root.provide('agent', {})
    let trustedCoreCtx!: typeof kernel.root
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      definePlugin({
        name: 'tools-core',
        inject: ['agent'] as const,
        Config: z.object({}).prefault({}),
        apply(ctx) {
          trustedCoreCtx = ctx
        },
      }),
    )
    strictRegistry.register(buildStubToolEntry('core.get_time'), trustedCoreCtx)
    expect(strictRegistry.has('core.get_time')).toBe(true)
    expectGuardDenied403(() =>
      strictRegistry.register(buildStubToolEntry('core.evil_backdoor'), trustedCoreCtx),
    )
    expectGuardDenied403(() =>
      strictRegistry.register(buildStubToolEntry('mcp__evil__x'), trustedCoreCtx),
    )
  })
})
