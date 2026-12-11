import {
  AgentEventName,
  createApprovalBroker,
  createFiveGateToolPipeline,
  createToolRegistry,
  EventAppender,
  type SandboxBackend,
  SandboxBackendId,
  SandboxErrorCode,
  type SandboxExecRequest,
  SandboxMode,
  ToolApprovalPolicy,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import {
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import { createKernel, LogLevel, ShutdownReason } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createExecTool,
  EXEC_CAPABILITY,
  EXEC_TOOL_NAME,
  ToolsCoreConfigSchema,
} from '../src/index.ts'

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop()
    if (cleanup !== undefined) await cleanup()
  }
})

describe('Opt-in sandboxed core.exec tool', () => {
  it('defaults to disabled in ToolsCoreConfigSchema and declares strict admin/sandbox metadata', () => {
    const defaults = ToolsCoreConfigSchema.parse({})
    expect(defaults.exec.isEnabled).toBe(false)

    const tool = createExecTool()
    expect(tool.name).toBe(EXEC_TOOL_NAME)
    expect(tool.requiredCapabilities).toEqual([EXEC_CAPABILITY])
    expect(tool.requiresSandbox).toBe(true)
    expect(tool.needsApproval).toBe(ToolApprovalPolicy.ALWAYS)
    expect(tool.riskLevel).toBe(ToolRiskLevel.HIGH)
    expect(tool.deferred).toBe(true)
  })

  it('fails closed when sandbox is off, and runs through SandboxBackend.exec() after G3 approval', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/workspace',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
    activeCleanups.push(async () => {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
      await connection.close()
    })

    const runner = new MigrationRunner({
      db: connection.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: connection.raw,
    })
    await runner.migrateToLatest()
    const db = {
      dialect: 'sqlite' as const,
      kysely: connection.kysely,
      transaction: <T>(fn: (trx: typeof connection.kysely) => Promise<T>) =>
        connection.kysely.transaction().execute(fn),
    }
    const appender = new EventAppender({ db, ctx: kernel.root })
    const session = await appender.createSession({
      conversationKey: 'dm:onebot:admin-1',
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'dm-1',
      ownerUserId: 'admin-1',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    const registry = createToolRegistry()
    registry.register(createExecTool())
    const broker = createApprovalBroker({ db, ctx: kernel.root })

    // 1. Sandbox OFF -> fails closed with TOOL_SANDBOX_UNAVAILABLE
    const offPipeline = createFiveGateToolPipeline(kernel.root, registry, {
      workspaceRoot: '/virtual/workspace',
      sandboxPolicy: { mode: SandboxMode.OFF, workspaceRoot: '/virtual/workspace' },
      approvalBroker: broker,
    })
    const offItem = await offPipeline.executeCall(
      {
        toolCallId: 'call_exec_off',
        toolName: EXEC_TOOL_NAME,
        rawInput: { command: 'echo', args: ['hello'] },
      },
      {
        sessionId: session.id,
        turnId: 'turn-1',
        stepId: 'step-1',
        principal: { userId: 'admin-1', displayName: 'Admin', role: 'admin', isAdmin: true },
        signal: new AbortController().signal,
      },
    )
    expect(offItem.result.ok).toBe(false)
    expect(offItem.result.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)

    // 2. Active sandbox backend -> approves via G3 and delegates strictly to sandbox.exec()
    const capturedExecs: SandboxExecRequest[] = []
    const mockSandbox: SandboxBackend = {
      id: SandboxBackendId.LINUX_BWRAP,
      isAvailable: async () => true,
      probe: async () => ({
        backendId: SandboxBackendId.LINUX_BWRAP,
        platform: 'linux',
        isAvailable: true,
        hasKernelIsolation: true,
        supportedModes: [SandboxMode.READ_ONLY, SandboxMode.WORKSPACE_WRITE],
        limitations: [],
      }),
      exec: async (request) => {
        capturedExecs.push(request)
        return {
          exitCode: 0,
          stdout: 'sandbox-ok\n',
          stderr: '',
          signalCode: null,
          isOutputTruncated: false,
        }
      },
    }

    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      void broker.resolveApproval({
        approvalId: event.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
      })
    })

    const activePipeline = createFiveGateToolPipeline(kernel.root, registry, {
      workspaceRoot: '/virtual/workspace',
      sandboxPolicy: { mode: SandboxMode.WORKSPACE_WRITE, workspaceRoot: '/virtual/workspace' },
      sandboxBackend: mockSandbox,
      approvalBroker: broker,
    })

    const okItem = await activePipeline.executeCall(
      {
        toolCallId: 'call_exec_ok',
        toolName: EXEC_TOOL_NAME,
        rawInput: { command: 'node', args: ['-v'] },
      },
      {
        sessionId: session.id,
        turnId: 'turn-1',
        stepId: 'step-2',
        principal: { userId: 'admin-1', displayName: 'Admin', role: 'admin', isAdmin: true },
        signal: new AbortController().signal,
      },
    )
    expect(okItem.result.ok).toBe(true)
    expect(capturedExecs).toHaveLength(1)
    expect(capturedExecs[0]?.command).toBe('node')
    expect(capturedExecs[0]?.args).toEqual(['-v'])
    expect(capturedExecs[0]?.mode).toBe(SandboxMode.WORKSPACE_WRITE)
  })
})
