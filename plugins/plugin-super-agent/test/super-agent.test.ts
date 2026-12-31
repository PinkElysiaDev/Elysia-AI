import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AgentEventName,
  type AgentProfileDefinition,
  type AgentServiceApi,
  type AgentSessionRecord,
  ContentBlockType,
  createAgentProfileRegistry,
  createToolRegistry,
  EMPTY_SESSION_TOKEN_USAGE,
  EMPTY_TOKEN_USAGE_BUCKETS,
  type SubmitTurnInput,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionContext,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  type ToolRunContext,
  type TurnHandle,
} from '@elysia-ai/agent'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  createLogRingBuffer,
  createSecretRedactor,
  type Disposable,
  HostRuntimeService,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import type { PermissionService } from '@elysia-ai/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AutonomousScheduler,
  ELYSIA_INSPECT_RUNTIME_TOOL_NAME,
  ELYSIA_PATCH_CONFIG_TOOL_NAME,
  ELYSIA_QUERY_LOGS_TOOL_NAME,
  ELYSIA_READ_PLUGIN_CONFIG_TOOL_NAME,
  GOAL_CREATE_TOOL_NAME,
  GOAL_UPDATE_TOOL_NAME,
  GoalDriver,
  registerScheduleRecursionGuard,
  registerSuperAgentCapabilities,
  SCHEDULE_CREATE_TOOL_NAME,
  SCHEDULE_DELETE_TOOL_NAME,
  SCHEDULE_PAUSE_SELF_TOOL_NAME,
  SCHEDULE_UPDATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_INTERRUPT_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SUPER_AGENT_GOAL_CAPABILITY,
  SUPER_AGENT_HOST_READ_CAPABILITY,
  SUPER_AGENT_HOST_WRITE_CAPABILITY,
  SUPER_AGENT_PROFILE_ID,
  SUPER_AGENT_SCHEDULE_CAPABILITY,
  SUPER_AGENT_SESSION_CAPABILITY,
  SUPER_AGENT_STATE_REL_PATH,
  SUPER_AGENT_SYSTEM_PRINCIPAL,
  SuperAgentConfigSchema,
  SuperAgentStateStore,
  superAgentPlugin,
  type WebuiServiceLike,
} from '../src/index.ts'

const activeKernels: KernelHandle[] = []
const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-super-agent-test-'))
  tempDirs.push(dir)
  return dir
}

function makeSessionRecord(
  id: string,
  overrides?: Partial<AgentSessionRecord>,
): AgentSessionRecord {
  const now = Date.now()
  return {
    id,
    conversationKey: `conv:${id}`,
    route: { platform: 'super-agent', botId: 'bot-1', channelId: id, threadId: null },
    platform: 'super-agent',
    botId: 'bot-1',
    channelId: id,
    threadId: null,
    ownerUserId: 'user-1',
    parentSessionId: null,
    modelId: 'mock/model-1',
    status: 'active' as AgentSessionRecord['status'],
    lastSeq: 1,
    tokenUsage: EMPTY_SESSION_TOKEN_USAGE,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeToolRunCtx(sessionId: string): ToolRunContext {
  return {
    sessionId,
    turnId: 'turn-1',
    stepId: 'step-1',
    toolCallId: 'call-1',
    principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
    signal: new AbortController().signal,
    sandboxMode: 'off',
    escalated: false,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  }
}

function makeToolExecCtx(
  sessionId: string,
  entry: ToolEntry,
  resolvedInput: unknown,
  metadata?: Readonly<Record<string, unknown>>,
): ToolExecutionContext {
  const { execute: _exec, resolveInput: _res, ...meta } = entry
  return {
    sessionId,
    turnId: 'turn-1',
    stepId: 'step-1',
    toolCallId: 'call-1',
    toolName: entry.name,
    entry: meta,
    principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
    resolvedInput: resolvedInput as Readonly<unknown>,
    normalizedArgsJson: JSON.stringify(resolvedInput ?? {}),
    signal: new AbortController().signal,
    sandboxMode: 'off',
    isEscalated: false,
    timeoutMs: 5_000,
    metadata,
  }
}

function parseJsonToolOutput(result: {
  readonly content: readonly { readonly type: string; readonly text?: string }[]
}): Record<string, unknown> {
  const text = result.content[0]?.text ?? '{}'
  return JSON.parse(text) as Record<string, unknown>
}

interface FakeAgentHarness {
  readonly service: AgentServiceApi
  readonly sessions: Map<string, AgentSessionRecord>
  readonly submittedTurns: SubmitTurnInput[]
  readonly cancelledSessions: string[]
  readonly toolEntries: Map<string, ToolEntry>
  setTurnResponder(
    fn: (
      input: SubmitTurnInput,
    ) => Promise<{ finalText: string; finalPhase?: 'completed' | 'aborted' | 'error' }>,
  ): void
  setPendingApprovals(sessionId: string, count: number): void
}

function createFakeAgentHarness(ctx: Context): FakeAgentHarness {
  const toolRegistry = createToolRegistry()
  const profileRegistry = createAgentProfileRegistry()
  const sessions = new Map<string, AgentSessionRecord>()
  const submittedTurns: SubmitTurnInput[] = []
  const cancelledSessions: string[] = []
  const toolEntries = new Map<string, ToolEntry>()
  const pendingApprovalCounts = new Map<string, number>()
  let nextSessionNum = 1
  let nextTurnNum = 1
  let responder: (input: SubmitTurnInput) => Promise<{
    finalText: string
    finalPhase?: 'completed' | 'aborted' | 'error'
  }> = async () => ({ finalText: 'ok', finalPhase: 'completed' })

  const service = {
    registerTool<TInput, TResolved = TInput>(entry: ToolEntry<TInput, TResolved>): Disposable {
      toolEntries.set(entry.name, entry as unknown as ToolEntry)
      const dispose = toolRegistry.register(entry)
      return () => {
        toolEntries.delete(entry.name)
        dispose()
      }
    },
    listTools: (filter?: Parameters<typeof toolRegistry.list>[0]) => toolRegistry.list(filter),
    listToolDefinitions: (filter?: Parameters<typeof toolRegistry.listDefinitions>[0]) =>
      toolRegistry.listDefinitions(filter),
    registerProfile: (profile: AgentProfileDefinition) => profileRegistry.register(profile),
    getProfile: (id: string) => profileRegistry.get(id),
    listProfiles: () => profileRegistry.list(),
    async createSession(input: Parameters<AgentServiceApi['createSession']>[0]) {
      const id = input.id ?? `session-${String(nextSessionNum++)}`
      const record = makeSessionRecord(id, {
        conversationKey: input.conversationKey,
        platform: input.platform,
        botId: input.botId,
        channelId: input.channelId,
        parentSessionId: input.parentSessionId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        modelId: input.modelId ?? 'mock/model-1',
      })
      sessions.set(id, record)
      return record
    },
    async getSession(id: string) {
      return sessions.get(id) ?? null
    },
    async findLatestSession() {
      return null
    },
    async forkSession() {
      throw new Error('not implemented')
    },
    async archiveSession() {
      return undefined
    },
    async submitTurn(input: SubmitTurnInput): Promise<TurnHandle> {
      submittedTurns.push(input)
      const turnId = `turn-${String(nextTurnNum++)}`
      const reply = await responder(input)
      const finalPhase = reply.finalPhase ?? 'completed'
      const outcome = {
        turnId,
        sessionId: input.sessionId,
        finalPhase,
        stepCount: 1,
        finalText: reply.finalText,
        usage: EMPTY_TOKEN_USAGE_BUCKETS,
      }
      await ctx.parallel(AgentEventName.TURN_END, {
        sessionId: input.sessionId,
        turnId,
        outcome,
        durationMs: 5,
        endedAt: Date.now(),
        principal: input.principal,
        metadata: input.metadata,
      })
      return {
        turnId,
        sessionId: input.sessionId,
        queued: false,
        inboxMode: null,
        done: Promise.resolve(outcome),
        cancel: async () => undefined,
      }
    },
    async cancelTurn() {
      return true
    },
    async cancelSession(sessionId: string) {
      cancelledSessions.push(sessionId)
      return true
    },
    getActiveTurn() {
      return null
    },
    async listEvents() {
      return { items: [], nextCursor: null }
    },
    async getThread() {
      return null
    },
    async executeTool() {
      throw new Error('not implemented')
    },
    async resolveApproval() {
      throw new Error('not implemented')
    },
    async listPendingApprovals(filter?: { readonly sessionId?: string }) {
      const count = filter?.sessionId ? (pendingApprovalCounts.get(filter.sessionId) ?? 0) : 0
      return Array.from({ length: count }, (_, idx) => ({
        id: `apr-${String(idx)}`,
        sessionId: filter?.sessionId ?? 's',
        turnId: 't',
        toolCallId: 'c',
        toolName: 'x',
        normalizedArgs: {},
        riskLevel: 'high' as const,
        requestedByUserId: null,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
      }))
    },
    async getApproval() {
      return null
    },
    async cancelApproval() {
      throw new Error('not implemented')
    },
    async spawnSubagent() {
      throw new Error('not implemented')
    },
    async forkSubagent() {
      throw new Error('not implemented')
    },
    async cancelSubagent() {
      return false
    },
    listSubagents() {
      return []
    },
  } as unknown as AgentServiceApi

  return {
    service,
    sessions,
    submittedTurns,
    cancelledSessions,
    toolEntries,
    setTurnResponder(fn) {
      responder = fn
    },
    setPendingApprovals(sessionId, count) {
      pendingApprovalCounts.set(sessionId, count)
    },
  }
}

async function setupPluginTestEnv(options?: {
  readonly mountConfig?: boolean
  readonly configJsonc?: string
  readonly mountWebui?: boolean
  readonly pluginConfig?: Partial<ReturnType<typeof SuperAgentConfigSchema.parse>>
}) {
  const rootDir = await createTempDir()
  const kernel = createKernel({ rootDir, level: LogLevel.INFO })
  activeKernels.push(kernel)

  const harness = createFakeAgentHarness(kernel.root)
  const registeredCapabilities: string[] = []
  const registeredRpcs = new Map<
    string,
    {
      readonly access?: string
      readonly handler: (input: unknown) => Promise<unknown> | unknown
    }
  >()
  const runtimeSendCalls: Array<{ readonly target: unknown; readonly content: unknown }> = []

  const logBuffer = createLogRingBuffer(100)
  logBuffer.push({
    timestamp: Date.now(),
    level: LogLevel.WARN,
    scope: 'plugin-demo',
    plugin: 'demo-plugin',
    message: 'Sample warning for diagnostics',
  })
  const redactor = createSecretRedactor()
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, HostRuntimeService, {
    rootDir,
    logBuffer,
    redactor,
  })

  // Provide `agent` service directly on root context
  kernel.root.provide('agent', harness.service)
  // Provide mock `permissions` service capturing capability registrations
  const fakePermissions = {
    registerCapability(spec: { readonly id: string }) {
      registeredCapabilities.push(spec.id)
      return () => undefined
    },
  } as unknown as PermissionService
  kernel.root.provide('permissions', fakePermissions)

  // Provide mock `runtime` service capturing outbound notifications
  kernel.root.provide('runtime', {
    async send(target: unknown, content: unknown) {
      runtimeSendCalls.push({ target, content })
      return { cancelled: false, messageIds: ['msg-1'] }
    },
  })

  // Optional mock `loader`
  kernel.root.provide('loader', {
    listEntries() {
      return {
        items: [
          {
            id: 'demo-entry',
            plugin: '@elysia-ai/plugin-demo',
            enabled: true,
            required: false,
            whenMatched: true,
            status: 'active',
            epoch: 1,
            reloadCount: 0,
            updatedAt: Date.now(),
          },
        ],
        nextCursor: null,
      }
    },
    async reloadEntry(id: string) {
      return { id, status: 'active' }
    },
  })

  if (options?.mountConfig === true) {
    const configPath = path.join(rootDir, 'elysia.config.json')
    const secretsPath = path.join(rootDir, 'data', 'secrets.json')
    await fs.mkdir(path.dirname(secretsPath), { recursive: true })
    await fs.writeFile(
      secretsPath,
      JSON.stringify({ version: 1, secrets: { DEMO_API_KEY: 'super-secret-value-12345' } }),
      'utf8',
    )
    const defaultConfig = {
      schemaVersion: 2,
      entries: [
        {
          id: 'demo-entry',
          plugin: '@elysia-ai/plugin-demo',
          enabled: true,
          config: {
            timeoutMs: 5000,
            apiKey: { $secret: 'DEMO_API_KEY' },
          },
        },
      ],
    }
    await fs.writeFile(
      configPath,
      options.configJsonc ?? JSON.stringify(defaultConfig, null, 2),
      'utf8',
    )
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor,
    })
  }

  if (options?.mountWebui === true) {
    const fakeWebui: WebuiServiceLike = {
      registerRpc(spec) {
        const key = `${spec.namespace}/${spec.method}`
        registeredRpcs.set(key, {
          access: spec.access,
          handler: spec.handler as (input: unknown) => Promise<unknown> | unknown,
        })
        return () => {
          registeredRpcs.delete(key)
        }
      },
    }
    kernel.root.provide('webui', fakeWebui)
  }

  const config = SuperAgentConfigSchema.parse(options?.pluginConfig ?? {})
  superAgentPlugin.apply(kernel.root, config)

  return {
    rootDir,
    kernel,
    harness,
    registeredCapabilities,
    registeredRpcs,
    runtimeSendCalls,
  }
}

function requireTool(map: Map<string, ToolEntry>, name: string): ToolEntry {
  const entry = map.get(name)
  if (entry === undefined) {
    throw new Error(`Expected tool "${name}" to be registered`)
  }
  return entry
}

function requireRpc(
  map: Map<
    string,
    {
      readonly access?: string
      readonly handler: (input: unknown) => Promise<unknown> | unknown
    }
  >,
  name: string,
) {
  const rpc = map.get(name)
  if (rpc === undefined) {
    throw new Error(`Expected RPC "${name}" to be registered`)
  }
  return rpc
}

async function runPreExecuteGuard(
  ctx: Context,
  toolCtx: ToolExecutionContext,
): Promise<ToolPreExecuteDecision> {
  return ctx.waterfall(
    AgentEventName.TOOLS_PRE_EXECUTE,
    toolCtx,
    async (): Promise<ToolPreExecuteDecision> => ({ action: ToolGuardAction.ALLOW }),
  )
}

afterEach(async () => {
  vi.useRealTimers()
  for (const kernel of activeKernels.splice(0).reverse()) {
    await kernel.shutdown({ reason: ShutdownReason.TEST, exitCode: 0 }).catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('@elysia-ai/plugin-super-agent', () => {
  it('registers super-agent profile, all 5 capabilities, and SUPER_AGENT tools', async () => {
    const env = await setupPluginTestEnv({
      pluginConfig: { disabledTools: ['schedule_delete'] },
    })

    const profile = env.harness.service.getProfile?.(SUPER_AGENT_PROFILE_ID)
    expect(profile).toBeDefined()
    expect(profile?.id).toBe(SUPER_AGENT_PROFILE_ID)
    expect(profile?.isExclusivePersona).toBe(false)
    expect(profile?.shouldIncludeRuntimeContext).toBe(true)
    expect(profile?.shouldAutoRecallMemory).toBe(true)

    const sections = profile?.resolveSystemSections?.({
      sessionId: 's-1',
      turnId: 't-1',
      principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
    })
    expect(sections?.some((s) => s.content.includes('<super-agent-charter>'))).toBe(true)

    const policy = profile?.resolveToolPolicy?.({
      sessionId: 's-1',
      turnId: 't-1',
      principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
    })
    expect(policy?.disabledTools).toEqual(['schedule_delete'])

    expect(env.registeredCapabilities).toEqual(
      expect.arrayContaining([
        SUPER_AGENT_SCHEDULE_CAPABILITY,
        SUPER_AGENT_GOAL_CAPABILITY,
        SUPER_AGENT_SESSION_CAPABILITY,
        SUPER_AGENT_HOST_READ_CAPABILITY,
        SUPER_AGENT_HOST_WRITE_CAPABILITY,
      ]),
    )

    const tools = env.harness.service.listTools({ includeDeferred: true })
    expect(tools.length).toBeGreaterThanOrEqual(20)
    for (const tool of tools) {
      expect(tool.category).toBe(ToolCategory.SUPER_AGENT)
      expect(typeof tool.guidance).toBe('string')
      expect((tool.guidance ?? '').length).toBeGreaterThan(0)
    }
  })

  it('executes scheduled automations on tickNow, persists reports, enforces misfire grace, and blocks recursive mutations', async () => {
    const rootDir = await createTempDir()
    const kernel = createKernel({ rootDir, level: LogLevel.INFO })
    activeKernels.push(kernel)
    const harness = createFakeAgentHarness(kernel.root)
    const runtimeSendCalls: Array<{ target: unknown; content: unknown }> = []
    kernel.root.provide('runtime', {
      async send(target: unknown, content: unknown) {
        runtimeSendCalls.push({ target, content })
        return { cancelled: false, messageIds: ['m-1'] }
      },
    })

    let fakeNow = 1_765_000_000_000
    const stateStore = new SuperAgentStateStore(rootDir)
    const config = SuperAgentConfigSchema.parse({ misfireGraceMs: 300_000 })
    const scheduler = new AutonomousScheduler({
      ctx: kernel.root,
      agent: harness.service,
      stateStore,
      getConfig: () => config,
      now: () => fakeNow,
    })
    const offGuard = registerScheduleRecursionGuard(kernel.root)

    try {
      harness.setTurnResponder(async () => ({
        finalText: 'Daily health check passed.',
        finalPhase: 'completed',
      }))

      const automation = await scheduler.upsertAutomation({
        name: 'Health Monitor',
        prompt: 'Check system health',
        scheduleKind: 'interval',
        intervalMs: 60_000,
        notifyTarget: {
          platform: 'onebot',
          botId: 'bot-main',
          channelId: '10001',
          isDirect: false,
        },
      })

      // Not due yet
      const earlyResults = await scheduler.tickNow()
      expect(earlyResults).toHaveLength(0)

      // Advance to due time and execute
      fakeNow += 60_000
      const dueResults = await scheduler.tickNow()
      expect(dueResults).toHaveLength(1)
      expect(dueResults[0]?.status).toBe('ok')
      expect(dueResults[0]?.summary).toBe('Daily health check passed.')
      expect(runtimeSendCalls).toHaveLength(1)
      expect(harness.submittedTurns[0]?.metadata).toMatchObject({
        isAutomationTurn: true,
        automationId: automation.id,
      })

      // Verify state persisted on disk
      const persistedRaw = await fs.readFile(path.join(rootDir, SUPER_AGENT_STATE_REL_PATH), 'utf8')
      const persisted = JSON.parse(persistedRaw) as {
        reports: Array<{ title: string; summary: string; status: string }>
      }
      expect(persisted.reports).toHaveLength(1)
      expect(persisted.reports[0]?.title).toBe('Health Monitor')
      expect(persisted.reports[0]?.status).toBe('ok')

      // Advance beyond misfireGraceMs (5m) — should skip catch-up run and advance nextRunAtMs
      fakeNow += 600_000
      const misfireResults = await scheduler.tickNow()
      expect(misfireResults).toHaveLength(0)
      const afterMisfire = stateStore.getAutomation(automation.id)
      expect(afterMisfire?.nextRunAtMs).toBeGreaterThan(fakeNow)

      // Anti-self-replication guard during automation turns
      const dummyEntry = (name: string): ToolEntry => ({
        name,
        description: name,
        inputSchema: SuperAgentConfigSchema,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        riskLevel: 'low',
        requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
        needsApproval: ToolApprovalPolicy.NEVER,
        category: ToolCategory.SUPER_AGENT,
        async execute() {
          return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ok' }] }
        },
      })

      const autoMeta = { isAutomationTurn: true, automationId: automation.id }
      for (const blockedName of [
        SCHEDULE_CREATE_TOOL_NAME,
        SCHEDULE_UPDATE_TOOL_NAME,
        SCHEDULE_DELETE_TOOL_NAME,
      ]) {
        const decision = await runPreExecuteGuard(
          kernel.root,
          makeToolExecCtx('auto-s', dummyEntry(blockedName), {}, autoMeta),
        )
        expect(decision.action).toBe(ToolGuardAction.DENY)
      }

      // schedule_pause_self for OTHER ID denied
      const otherPauseDecision = await runPreExecuteGuard(
        kernel.root,
        makeToolExecCtx(
          'auto-s',
          dummyEntry(SCHEDULE_PAUSE_SELF_TOOL_NAME),
          { automationId: 'some-other-id' },
          autoMeta,
        ),
      )
      expect(otherPauseDecision.action).toBe(ToolGuardAction.DENY)

      // schedule_pause_self for SELF allowed
      const selfPauseDecision = await runPreExecuteGuard(
        kernel.root,
        makeToolExecCtx(
          'auto-s',
          dummyEntry(SCHEDULE_PAUSE_SELF_TOOL_NAME),
          { automationId: automation.id },
          autoMeta,
        ),
      )
      expect(selfPauseDecision.action).toBe(ToolGuardAction.ALLOW)
    } finally {
      offGuard()
      scheduler.dispose()
    }
  })

  it('drives multi-round goals on turn-end, converges on completed, and pauses on abort', async () => {
    const rootDir = await createTempDir()
    const kernel = createKernel({ rootDir, level: LogLevel.INFO })
    activeKernels.push(kernel)
    const harness = createFakeAgentHarness(kernel.root)
    const stateStore = new SuperAgentStateStore(rootDir)
    const config = SuperAgentConfigSchema.parse({ enableGoalDriver: true, defaultMaxGoalRounds: 4 })
    const driver = new GoalDriver({
      ctx: kernel.root,
      agent: harness.service,
      stateStore,
      getConfig: () => config,
      continuationDelayMs: 10,
    })
    const offDriver = driver.start()

    try {
      const session = await harness.service.createSession({
        conversationKey: 'goal-test',
        platform: 'super-agent',
        botId: 'b',
        channelId: 'c',
      })
      const goal = await driver.createGoal({
        sessionId: session.id,
        title: 'Migrate Feature',
        objective: 'Implement and verify all tests pass.',
      })

      let roundSeen = 0
      harness.setTurnResponder(async (input) => {
        roundSeen += 1
        if (input.metadata?.isGoalDriverTurn === true && input.metadata?.goalRound === 2) {
          await driver.updateGoal({
            goalId: goal.id,
            status: 'completed',
            progressNote: 'All tests verified green.',
          })
          return { finalText: 'Verified complete.', finalPhase: 'completed' }
        }
        return { finalText: `Working round ${String(roundSeen)}`, finalPhase: 'completed' }
      })

      // Trigger initial turn completion -> should auto-dispatch round 1 then round 2 then stop
      await harness.service.submitTurn({
        sessionId: session.id,
        content: [{ type: ContentBlockType.TEXT, text: 'start' }],
        principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
      })

      await new Promise((resolve) => setTimeout(resolve, 120))
      const finalGoal = stateStore.getGoal(goal.id)
      expect(finalGoal?.status).toBe('completed')
      expect(finalGoal?.currentRound).toBe(2)
      expect(finalGoal?.progressNotes).toContain('All tests verified green.')

      // Verify abort pauses goal immediately without dispatching next round
      const abortedGoal = await driver.createGoal({
        sessionId: session.id,
        title: 'Abortable Goal',
        objective: 'Should pause when user aborts.',
      })
      harness.setTurnResponder(async () => ({ finalText: '', finalPhase: 'aborted' }))
      const turnsBeforeAbort = harness.submittedTurns.length
      await harness.service.submitTurn({
        sessionId: session.id,
        content: [{ type: ContentBlockType.TEXT, text: 'go' }],
        principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(stateStore.getGoal(abortedGoal.id)?.status).toBe('paused')
      expect(harness.submittedTurns.length).toBe(turnsBeforeAbort + 1)

      // Verify goal tools create and update cleanly
      const env = await setupPluginTestEnv()
      const goalCreate = requireTool(env.harness.toolEntries, GOAL_CREATE_TOOL_NAME)
      const goalUpdate = requireTool(env.harness.toolEntries, GOAL_UPDATE_TOOL_NAME)
      const createdRes = await goalCreate.execute(
        { title: 'Tool Goal', objective: 'Check goal tools' },
        makeToolRunCtx('s-goal'),
      )
      const createdId = String(parseJsonToolOutput(createdRes).id)
      const updRes = await goalUpdate.execute(
        { goalId: createdId, status: 'completed', progressNote: 'Done' },
        makeToolRunCtx('s-goal'),
      )
      expect(parseJsonToolOutput(updRes).status).toBe('completed')
    } finally {
      offDriver()
    }
  })

  it('enforces root-session guard on session_* tools while allowing root orchestration', async () => {
    const env = await setupPluginTestEnv()
    const rootSession = await env.harness.service.createSession({
      conversationKey: 'root-conv',
      platform: 'super-agent',
      botId: 'b',
      channelId: 'root',
    })
    const childSession = await env.harness.service.createSession({
      conversationKey: 'child-conv',
      platform: 'super-agent',
      botId: 'b',
      channelId: 'child',
      parentSessionId: rootSession.id,
    })

    for (const toolName of [
      SESSION_LIST_TOOL_NAME,
      SESSION_READ_TOOL_NAME,
      SESSION_CREATE_TOOL_NAME,
      SESSION_SEND_TOOL_NAME,
      SESSION_INTERRUPT_TOOL_NAME,
    ]) {
      const entry = requireTool(env.harness.toolEntries, toolName)
      // Denied by parentSessionId lookup
      const parentDecision = await runPreExecuteGuard(
        env.kernel.root,
        makeToolExecCtx(childSession.id, entry, {}),
      )
      expect(parentDecision.action).toBe(ToolGuardAction.DENY)

      // Denied by subagentRunId metadata
      const metaDecision = await runPreExecuteGuard(
        env.kernel.root,
        makeToolExecCtx(rootSession.id, entry, {}, { subagentRunId: 'run-123' }),
      )
      expect(metaDecision.action).toBe(ToolGuardAction.DENY)

      // Allowed for root session
      const rootDecision = await runPreExecuteGuard(
        env.kernel.root,
        makeToolExecCtx(rootSession.id, entry, {}),
      )
      expect(rootDecision.action).toBe(ToolGuardAction.ALLOW)
    }

    // Root session can create, list, read, send, and interrupt sibling session
    const createEntry = requireTool(env.harness.toolEntries, SESSION_CREATE_TOOL_NAME)
    const createdRes = await createEntry.execute(
      { label: 'worker-a' },
      makeToolRunCtx(rootSession.id),
    )
    const workerId = String(parseJsonToolOutput(createdRes).id)

    const listEntry = requireTool(env.harness.toolEntries, SESSION_LIST_TOOL_NAME)
    const listRes = await listEntry.execute({ limit: 20 }, makeToolRunCtx(rootSession.id))
    const listedIds = (parseJsonToolOutput(listRes).sessions as Array<{ id: string }>).map(
      (s) => s.id,
    )
    expect(listedIds).toContain(workerId)

    const sendEntry = requireTool(env.harness.toolEntries, SESSION_SEND_TOOL_NAME)
    const sendRes = await sendEntry.execute(
      { sessionId: workerId, message: 'hello worker', waitForCompletion: true },
      makeToolRunCtx(rootSession.id),
    )
    expect(parseJsonToolOutput(sendRes).finalPhase).toBe('completed')

    const interruptEntry = requireTool(env.harness.toolEntries, SESSION_INTERRUPT_TOOL_NAME)
    const intRes = await interruptEntry.execute(
      { sessionId: workerId, reason: 'done' },
      makeToolRunCtx(rootSession.id),
    )
    expect(parseJsonToolOutput(intRes).cancelled).toBe(true)
    expect(env.harness.cancelledSessions).toContain(workerId)
  })

  it('inspects runtime/logs/masked configs and applies real ConfigServiceImpl.patch with ALWAYS approval', async () => {
    const env = await setupPluginTestEnv({ mountConfig: true, mountWebui: true })

    // 1. elysia_inspect_runtime
    const inspectEntry = requireTool(env.harness.toolEntries, ELYSIA_INSPECT_RUNTIME_TOOL_NAME)
    expect(inspectEntry.readOnly).toBe(true)
    expect(inspectEntry.needsApproval).toBe(ToolApprovalPolicy.NEVER)
    const inspectData = parseJsonToolOutput(await inspectEntry.execute({}, makeToolRunCtx('s-1')))
    expect(inspectData.entryCount).toBe(1)
    expect(
      (inspectData.profiles as Array<{ id: string }>).some((p) => p.id === 'super-agent'),
    ).toBe(true)

    // 2. elysia_query_logs
    const logsEntry = requireTool(env.harness.toolEntries, ELYSIA_QUERY_LOGS_TOOL_NAME)
    const logsData = parseJsonToolOutput(
      await logsEntry.execute(
        { level: 'warn', scope: 'plugin-demo', limit: 10 },
        makeToolRunCtx('s-1'),
      ),
    )
    expect(logsData.count).toBe(1)

    // 3. elysia_read_plugin_config (secrets masked!)
    const readCfgEntry = requireTool(env.harness.toolEntries, ELYSIA_READ_PLUGIN_CONFIG_TOOL_NAME)
    const readCfgData = parseJsonToolOutput(
      await readCfgEntry.execute({ entryId: 'demo-entry' }, makeToolRunCtx('s-1')),
    )
    expect(JSON.stringify(readCfgData)).not.toContain('super-secret-value-12345')
    expect(JSON.stringify(readCfgData)).toContain('***')

    // 4. elysia_patch_config (ALWAYS approval + rejects masked secret overwrite + real patch)
    const patchEntry = requireTool(env.harness.toolEntries, ELYSIA_PATCH_CONFIG_TOOL_NAME)
    expect(patchEntry.needsApproval).toBe(ToolApprovalPolicy.ALWAYS)
    expect(patchEntry.riskLevel).toBe('high')

    const maskedReject = await patchEntry.execute(
      {
        entryId: 'demo-entry',
        configPatch: { apiKey: '***' },
        summary: 'should fail',
      },
      makeToolRunCtx('s-1'),
    )
    expect(maskedReject.ok).toBe(false)

    const maskedObjReject = await patchEntry.execute(
      {
        entryId: 'demo-entry',
        configPatch: { apiKey: { masked: true, source: 'secret', value: '***' } },
        summary: 'should fail too',
      },
      makeToolRunCtx('s-1'),
    )
    expect(maskedObjReject.ok).toBe(false)

    const patchOk = await patchEntry.execute(
      {
        entryId: 'demo-entry',
        configPatch: { timeoutMs: 12_000 },
        summary: 'increase timeout to 12s',
      },
      makeToolRunCtx('s-1'),
    )
    expect(patchOk.ok).toBe(true)
    const patchData = parseJsonToolOutput(patchOk)
    expect(patchData.rev).toBe(2)

    const configSvc = env.kernel.root.get('config') as ConfigServiceImpl
    expect(configSvc.getSnapshot().data.entries[0]?.config.timeoutMs).toBe(12_000)

    // 5. Verify all 7 WebUI RPCs registered via soft probe
    expect([...env.registeredRpcs.keys()]).toEqual(
      expect.arrayContaining([
        'superAgent/getOverview',
        'superAgent/upsertAutomation',
        'superAgent/toggleAutomation',
        'superAgent/runAutomationNow',
        'superAgent/deleteAutomation',
        'superAgent/updateGoalStatus',
        'superAgent/markReportRead',
      ]),
    )
    expect(env.registeredRpcs.get('superAgent/getOverview')?.access).toBe('observer')
    expect(env.registeredRpcs.get('superAgent/upsertAutomation')?.access).toBe('owner')

    const createdAuto = (await requireRpc(
      env.registeredRpcs,
      'superAgent/upsertAutomation',
    ).handler({
      name: 'WebUI Auto',
      prompt: 'ping',
      scheduleKind: 'interval',
      intervalMs: 60_000,
    })) as { id: string }
    const overview = (await requireRpc(env.registeredRpcs, 'superAgent/getOverview').handler(
      {},
    )) as {
      automations: Array<{ id: string }>
    }
    expect(overview.automations.some((a) => a.id === createdAuto.id)).toBe(true)
    await requireRpc(env.registeredRpcs, 'superAgent/toggleAutomation').handler({
      id: createdAuto.id,
      enabled: false,
    })
    const deleted = (await requireRpc(env.registeredRpcs, 'superAgent/deleteAutomation').handler({
      id: createdAuto.id,
    })) as { deleted: boolean }
    expect(deleted.deleted).toBe(true)

    // Ensure registerSuperAgentCapabilities export stays exercised directly
    const disposeCaps = registerSuperAgentCapabilities(env.kernel.root)
    disposeCaps()
  })
})
