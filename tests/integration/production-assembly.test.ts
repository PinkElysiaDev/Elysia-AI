/**
 * Real-assembly end-to-end production integration suite (`T-F`).
 *
 * Boots full production workers strictly through `@elysia-ai/cli`'s `startWorkerBootstrap`
 * (executing `buildCoreBusinessMountPlan` across all 11 business services, P2 WebUI on
 * dynamic loopback `127.0.0.1:0`, P3 SQLite WAL database, and P4 declarative plugin loader)
 * with zero manual `registerCapability` shims and zero fake `MockAgentService` doubles.
 */

import fs from 'node:fs/promises'
import {
  AgentEventName,
  AgentEventType,
  type AgentService,
  type ApprovalRequestEvent,
  ContentBlockType,
  FinishReason,
  SUBAGENT_CANCEL_CAPABILITY,
  SUBAGENT_FORK_CAPABILITY,
  SUBAGENT_SPAWN_CAPABILITY,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_STATUS_CAPABILITY,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolRiskLevel,
  TurnPhase,
} from '@elysia-ai/agent'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { AgentSessionStatus, ApprovalStatus, MemoryNamespaceType } from '@elysia-ai/database'
import {
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import {
  LiveStudioService,
  OVERLAY_CLIENT_SCRIPT_PATH,
  OverlayViewKind,
  STUDIO_WORKSPACE_DESCRIPTORS,
} from '@elysia-ai/plugin-live-studio'
import {
  createLive2dPermissionsAddon,
  LIVE2D_COMMAND_EXPRESS_CAPABILITY,
  LIVE2D_EXPRESS_CAPABILITY,
  LIVE2D_MANAGE_CAPABILITY,
  LIVE2D_READ_CAPABILITY,
} from '@elysia-ai/plugin-live2d'
import { asMemoryDb, createMemoryPlugin } from '@elysia-ai/plugin-memory'
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  type Element,
  h,
  LoginStatus,
  MessageEncoder,
  type SendOptions,
} from '@elysia-ai/protocol'
import { PolicyScopeType, PolicySubjectType, RuleScopeType } from '@elysia-ai/runtime'
import {
  createMockAdapter,
  createMockLlmProvider,
  createTempWorkspace,
  type MockLlmProvider,
  type TempWorkspace,
  waitForEvent,
} from '@elysia-ai/test-utils'
import {
  GET_TIME_CAPABILITY,
  GET_TIME_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_SAVE_TOOL_NAME,
  RUNTIME_STATUS_TOOL_NAME,
  SPILL_READ_TOOL_NAME,
  toolsCorePlugin,
  WEB_FETCH_TOOL_NAME,
} from '@elysia-ai/tools-core'
import {
  type ApprovalsListOutput,
  type ApprovalsResolveOutput,
  type RpcResponse,
  WEBUI_SESSION_COOKIE_NAME,
  WebuiRole,
} from '@elysia-ai/webui'
import type {
  AgentGetEventsOutput,
  AgentGetThreadOutput,
  FiltersSaveChannelRuleOutput,
  McpAppsListOutput,
} from '@elysia-ai/webui/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

const LOOPBACK_HOST = '127.0.0.1'
const EPHEMERAL_PORT = 0
const DEFAULT_CONFIG_PORT = 5140
const ZERO_AUDIT_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const CONFIG_FILENAME = 'elysia.config.json'
const DEFAULT_DB_RELATIVE_URL = 'file:./data/production-assembly.db'
const RESTART_DB_RELATIVE_URL = 'file:./data/restart-approval.db'
const MOCK_MODEL_ID = 'mock/elysia-v1'
const OWNER_USERNAME = 'prod-owner'
const OWNER_PASSWORD = 'ProdOwnerPassword#2026'
const TEST_ADMIN_TOKEN = 'prod-assembly-owner-token-2026'
const APPROVAL_TIMEOUT_MS = 60_000
const EXTRACTION_COALESCE_MS = 50
const EVENT_WAIT_TIMEOUT_MS = 5_000
const POLL_INTERVAL_MS = 25
const QUIET_WAIT_MS = 120
const HTTP_STATUS_OK = 200
const HTTP_STATUS_CONFLICT = 409
const APPROVAL_CONFLICT_CODE = 'APPROVAL_CONFLICT'
const CUSTOM_DEPLOY_SECRET = 'ELYSIA-CUSTOM-DEPLOY-SECRET-99887766'
const DEPLOY_TOOL_NAME = 'ops.deploy_release'
const RESTART_TOOL_NAME = 'ops.restart_deploy'
const CHANNEL_PROBE_ENTRY_ID = 'entry-channel-probe'
const CHANNEL_PROBE_RELATIVE_PATH = './plugins/channel-probe/index.mjs'
const LIVE_STUDIO_PLUGIN_ID = 'plugin-live-studio'
const EXPECTED_STUDIO_APP_COUNT = 5
const MIN_NON_EMPTY_LEN = 1
const SILENT_LOG_DESTINATION = { write(): void {} }

const EXPECTED_TOOLS_CORE_NAMES: readonly string[] = [
  GET_TIME_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  RUNTIME_STATUS_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_SAVE_TOOL_NAME,
  SPILL_READ_TOOL_NAME,
]

const CHANNEL_PROBE_PLUGIN_SOURCE = [
  'export default {',
  "  name: 'channel-probe-plugin',",
  "  inject: ['runtime'],",
  '  apply(ctx) {',
  '    ctx.runtime.middleware(async (session, next) => {',
  "      if (session.text === 'ping-probe') {",
  '        return "probe-ok:" + session.channelId',
  '      }',
  '      return next()',
  '    })',
  '  },',
  '}',
  '',
].join('\n')

interface ConfigEntrySpec {
  readonly id: string
  readonly plugin: string
  readonly enabled: boolean
  readonly config: Readonly<Record<string, unknown>>
}

interface ProductionWorkspaceOptions {
  readonly databaseUrl?: string
  readonly extractionCoalesceMs?: number
  readonly entries?: readonly ConfigEntrySpec[]
  readonly extraFiles?: Readonly<Record<string, string>>
  readonly fusion?: Readonly<Record<string, unknown>>
}

interface BootProductionOptions {
  readonly mockLlm?: MockLlmProvider
  readonly mountExtraBusiness?: (kernel: KernelHandle) => Promise<void> | void
}

interface ProductionWorkerSession {
  readonly workspace: TempWorkspace
  readonly runtime: WorkerRuntimeHandle
  readonly baseUrl: string
  readonly ownerCookie: string
  shutdown(): Promise<void>
}

interface DeployExecutionRecord {
  readonly release: string
  readonly memo: string
}

interface SessionTurnSpec {
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly userId: string
  readonly displayName: string
  readonly role: string
  readonly isAdmin: boolean
  readonly text: string
}

const activeRuntimes: WorkerRuntimeHandle[] = []
const createdWorkspaces: TempWorkspace[] = []

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const runtime = activeRuntimes.pop()
    if (runtime !== undefined && !runtime.kernel.isShuttingDown()) {
      await runtime.shutdown()
    }
  }
  while (createdWorkspaces.length > 0) {
    const workspace = createdWorkspaces.pop()
    if (workspace !== undefined) {
      await workspace.cleanup()
    }
  }
})

function buildProductionConfigJson(options?: ProductionWorkspaceOptions): string {
  const payload = {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'error', file: { enabled: false } },
    },
    database: {
      dialect: 'sqlite',
      url: options?.databaseUrl ?? DEFAULT_DB_RELATIVE_URL,
    },
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both', adminToken: TEST_ADMIN_TOKEN },
    },
    agent: {
      defaultModel: MOCK_MODEL_ID,
      approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
      memory: {
        enabled: true,
        extractionCoalesceMs: options?.extractionCoalesceMs ?? EXTRACTION_COALESCE_MS,
      },
    },
    entries: options?.entries ?? [],
    ...(options?.fusion !== undefined ? { fusion: options.fusion } : {}),
  }
  return `${JSON.stringify(payload, null, JSON_INDENT_SPACES)}\n`
}

async function createProductionWorkspace(
  options?: ProductionWorkspaceOptions,
): Promise<TempWorkspace> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-prod-assembly-',
    files: {
      [CONFIG_FILENAME]: buildProductionConfigJson(options),
      ...(options?.extraFiles ?? {}),
    },
  })
  createdWorkspaces.push(workspace)
  return workspace
}

function extractSessionCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie')
  if (setCookie === null) {
    throw new Error('Expected Set-Cookie header on WebUI login response')
  }
  const [cookiePair] = setCookie.split(';')
  if (cookiePair === undefined || !cookiePair.startsWith(`${WEBUI_SESSION_COOKIE_NAME}=`)) {
    throw new Error(`Unexpected Set-Cookie header: ${setCookie}`)
  }
  return cookiePair
}

async function loginAsOwner(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ username: OWNER_USERNAME, password: OWNER_PASSWORD }),
  })
  expect(response.status).toBe(HTTP_STATUS_OK)
  return extractSessionCookie(response)
}

async function bootProductionWorker(
  workspace: TempWorkspace,
  options?: BootProductionOptions,
): Promise<ProductionWorkerSession> {
  const runtime = await startWorkerBootstrap({
    configPath: workspace.resolvePath(CONFIG_FILENAME),
    webuiHost: LOOPBACK_HOST,
    webuiPort: EPHEMERAL_PORT,
    auditGraceMs: ZERO_AUDIT_GRACE_MS,
    logLevel: LogLevel.ERROR,
    logDestination: SILENT_LOG_DESTINATION,
    mountBusinessCore: async (kernel) => {
      if (options?.mockLlm !== undefined) {
        kernel.root.llm.registerProvider(options.mockLlm)
      }
      await options?.mountExtraBusiness?.(kernel)
    },
  })
  activeRuntimes.push(runtime)

  const webui = runtime.webui
  if (webui === undefined || webui.baseUrl === null) {
    throw new Error('Expected startWorkerBootstrap to mount WebuiServiceImpl on dynamic port')
  }
  await webui.auth.upsertUser(OWNER_USERNAME, OWNER_PASSWORD, WebuiRole.OWNER)
  const ownerCookie = await loginAsOwner(webui.baseUrl)

  return {
    workspace,
    runtime,
    baseUrl: webui.baseUrl,
    ownerCookie,
    async shutdown(): Promise<void> {
      const idx = activeRuntimes.indexOf(runtime)
      if (idx >= 0) activeRuntimes.splice(idx, 1)
      if (!runtime.kernel.isShuttingDown()) {
        await runtime.shutdown()
      }
    },
  }
}

function assertAllCoreBusinessServicesMounted(runtime: WorkerRuntimeHandle): void {
  expect(runtime.webui).toBeDefined()
  expect(runtime.db).toBeDefined()
  expect(runtime.protocol).toBeDefined()
  expect(runtime.identity).toBeDefined()
  expect(runtime.i18n).toBeDefined()
  expect(runtime.filters).toBeDefined()
  expect(runtime.permissions).toBeDefined()
  expect(runtime.runtime).toBeDefined()
  expect(runtime.commands).toBeDefined()
  expect(runtime.scheduler).toBeDefined()
  expect(runtime.llm).toBeDefined()
  expect(runtime.agent).toBeDefined()
  expect(runtime.fusion).toBeDefined()
}

async function callWebuiRpc<TResult>(
  session: ProductionWorkerSession,
  rpcPath: string,
  body: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly status: number; readonly payload: RpcResponse<TResult> }> {
  const response = await fetch(`${session.baseUrl}/api/rpc/${rpcPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: session.baseUrl,
      Cookie: session.ownerCookie,
    },
    body: JSON.stringify(body),
  })
  const payload = (await response.json()) as RpcResponse<TResult>
  return { status: response.status, payload }
}

function expectRpcOk<TResult>(
  response: { readonly status: number; readonly payload: RpcResponse<TResult> },
  label: string,
): TResult {
  expect(response.status).toBe(HTTP_STATUS_OK)
  expect(response.payload.ok).toBe(true)
  if (!response.payload.ok) {
    throw new Error(`Expected RPC "${label}" to succeed`)
  }
  return response.payload.result
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  description: string,
  timeoutMs: number = EVENT_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Timed out waiting for condition: ${description}`)
}

function registerHighRiskTool(
  kernel: KernelHandle,
  toolName: string,
  executions: DeployExecutionRecord[],
): void {
  kernel.root.agent.registerTool({
    name: toolName,
    description: 'High-risk production deployment tool requiring explicit human approval',
    inputSchema: z
      .object({
        release: z.string().min(MIN_NON_EMPTY_LEN),
        memo: z.string().min(MIN_NON_EMPTY_LEN),
      })
      .strict(),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    execute: async (input) => {
      executions.push({ release: input.release, memo: input.memo })
      return {
        ok: true,
        isRetryable: false,
        content: [{ type: ContentBlockType.TEXT, text: `Deployed ${input.release}` }],
      }
    },
  })
}

async function createMemberIdentity(
  runtime: WorkerRuntimeHandle,
  platformUid: string,
  displayName: string,
) {
  const identity = runtime.identity
  if (identity === undefined) {
    throw new Error('Expected IdentityService mounted by startWorkerBootstrap')
  }
  return identity.resolveOrCreateAccount({ platform: 'mock', platformUid, displayName })
}

function requireAgentService(runtime: WorkerRuntimeHandle): AgentService {
  if (runtime.agent === undefined) {
    throw new Error('Expected AgentService mounted by startWorkerBootstrap')
  }
  return runtime.agent
}

async function runSessionTurn(agent: AgentService, spec: SessionTurnSpec) {
  const session = await agent.createSession({
    conversationKey: spec.conversationKey,
    platform: spec.platform,
    botId: spec.botId,
    channelId: spec.channelId,
    ownerUserId: spec.userId,
  })
  const turnHandle = await agent.submitTurn({
    sessionId: session.id,
    content: [{ type: ContentBlockType.TEXT, text: spec.text }],
    principal: {
      userId: spec.userId,
      displayName: spec.displayName,
      role: spec.role,
      isAdmin: spec.isAdmin,
    },
  })
  return { sessionId: session.id, turnHandle }
}

async function triggerPendingApproval(worker: ProductionWorkerSession, spec: SessionTurnSpec) {
  const agent = requireAgentService(worker.runtime)
  const approvalPromise = waitForEvent(
    worker.runtime.kernel.root,
    AgentEventName.APPROVAL_REQUESTED,
    { timeoutMs: EVENT_WAIT_TIMEOUT_MS },
  )
  const { sessionId, turnHandle } = await runSessionTurn(agent, spec)
  const [approvalEvent] = (await approvalPromise) as [ApprovalRequestEvent]
  return { sessionId, approvalEvent, turnHandle }
}

async function waitForNoNewMessages(readCount: () => number, baselineCount: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, QUIET_WAIT_MS))
  expect(readCount()).toBe(baselineCount)
}

async function saveChannelRuleAndAssert(
  worker: ProductionWorkerSession,
  channelScopeId: string,
  enabled: boolean,
): Promise<void> {
  const saved = expectRpcOk(
    await callWebuiRpc<FiltersSaveChannelRuleOutput>(worker, 'filters/saveChannelRule', {
      scopeType: RuleScopeType.CHANNEL,
      scopeId: channelScopeId,
      pluginId: CHANNEL_PROBE_ENTRY_ID,
      enabled,
    }),
    `filters/saveChannelRule(${String(enabled)})`,
  )
  expect(saved.rule).toMatchObject({
    scopeType: RuleScopeType.CHANNEL,
    scopeId: channelScopeId,
    pluginId: CHANNEL_PROBE_ENTRY_ID,
    enabled,
  })
}

async function assertModeBStudioAppAssets(baseUrl: string, entryHtml: string): Promise<void> {
  const appScriptPath = entryHtml.replace(/index\.html$/, 'app.js')
  const assetUrls = [
    `${baseUrl}/apps/${LIVE_STUDIO_PLUGIN_ID}/${entryHtml}`,
    `${baseUrl}/apps/${LIVE_STUDIO_PLUGIN_ID}/${appScriptPath}`,
  ]
  for (const url of assetUrls) {
    const response = await fetch(url)
    expect(response.status).toBe(HTTP_STATUS_OK)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    const csp = response.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).not.toContain("'unsafe-inline'")
    expect((await response.text()).length).toBeGreaterThan(0)
  }
}

function buildToolsCoreScenarioLlm(): MockLlmProvider {
  return createMockLlmProvider({
    scriptedTurns: [
      {
        toolCalls: [
          { id: 'tc-time-ok', name: GET_TIME_TOOL_NAME, input: { timeZone: 'UTC' } },
          { id: 'tc-status-ok', name: RUNTIME_STATUS_TOOL_NAME, input: {} },
        ],
      },
      { text: 'Time and runtime status inspected.', finishReason: FinishReason.STOP },
      {
        toolCalls: [{ id: 'tc-time-denied', name: GET_TIME_TOOL_NAME, input: { timeZone: 'UTC' } }],
      },
      { text: 'Access to core.get_time was denied.', finishReason: FinishReason.STOP },
    ],
  })
}

function buildMemberTurnSpec(
  conversationKey: string,
  userId: string,
  displayName: string,
  text: string,
): SessionTurnSpec {
  return {
    conversationKey,
    platform: 'mock',
    botId: 'bot-1',
    channelId: 'ch-tools',
    userId,
    displayName,
    role: 'member',
    isAdmin: false,
    text,
  }
}

function buildOwnerConsoleTurnSpec(
  conversationKey: string,
  userId: string,
  displayName: string,
  text: string,
): SessionTurnSpec {
  return {
    conversationKey,
    platform: 'webui',
    botId: 'control-plane',
    channelId: 'console',
    userId,
    displayName,
    role: 'owner',
    isAdmin: true,
    text,
  }
}

async function expectToolResultsInSession(
  agent: AgentService,
  sessionId: string,
  expectedCount: number,
) {
  const results = (await agent.listEvents(sessionId)).items.filter(
    (evt) => evt.type === AgentEventType.TOOL_RESULT,
  )
  expect(results).toHaveLength(expectedCount)
  return results
}

function buildDeployScriptedLlm(
  toolCallId: string,
  toolName: string,
  release: string,
  memo: string,
  finalReply?: string,
): MockLlmProvider {
  const turns = [
    { toolCalls: [{ id: toolCallId, name: toolName, input: { release, memo } }] },
    ...(finalReply !== undefined ? [{ text: finalReply, finishReason: FinishReason.STOP }] : []),
  ]
  return createMockLlmProvider({ scriptedTurns: turns })
}

async function assertDualEndRedactedApproval(
  worker: ProductionWorkerSession,
  sessionId: string,
  secret: string,
): Promise<void> {
  const listResult = expectRpcOk(
    await callWebuiRpc<ApprovalsListOutput>(worker, 'approvals/list', { sessionId }),
    'approvals/list',
  )
  expect(listResult.items).toHaveLength(1)
  expect(JSON.stringify(listResult.items[0])).not.toContain(secret)
  expect(String(listResult.items[0]?.normalizedArgs.memo ?? '')).toContain(VALUE_REDACTED_MARKER)

  const webuiEvents = expectRpcOk(
    await callWebuiRpc<AgentGetEventsOutput>(worker, 'agent/getEvents', { sessionId }),
    'agent/getEvents',
  )
  expect(JSON.stringify(webuiEvents.items)).not.toContain(secret)
}

async function assertApprovalConflict409(
  worker: ProductionWorkerSession,
  approvalId: string,
): Promise<void> {
  const conflict = await callWebuiRpc<ApprovalsResolveOutput>(worker, 'approvals/resolve', {
    approvalId,
    decision: 'rejected',
  })
  expect(conflict.status).toBe(HTTP_STATUS_CONFLICT)
  expect(conflict.payload.ok).toBe(false)
  if (!conflict.payload.ok) {
    expect(conflict.payload.error.code).toBe(APPROVAL_CONFLICT_CODE)
  }
}

async function injectProbeAndAwaitReply(
  adapter: ReturnType<typeof createMockAdapter>,
  channelId: string,
  fromIndex?: number,
): Promise<string> {
  await adapter.bot.injectMessage({
    guildId: 'g-rules',
    channelId,
    userId: 'u-rules-1',
    content: 'ping-probe',
  })
  return (await adapter.bot.waitForSentMessage({ fromIndex })).text
}

async function seedPendingRestartApproval(workspace: TempWorkspace) {
  const preRestartExecutions: DeployExecutionRecord[] = []
  const worker1 = await bootProductionWorker(workspace, {
    mockLlm: buildDeployScriptedLlm(
      'tc-restart-approval',
      RESTART_TOOL_NAME,
      'v4.0.0',
      'restart resume check',
    ),
    mountExtraBusiness: (kernel) =>
      registerHighRiskTool(kernel, RESTART_TOOL_NAME, preRestartExecutions),
  })
  const operator = await createMemberIdentity(worker1.runtime, 'u-restart-op', 'Restart Operator')
  const pending = await triggerPendingApproval(
    worker1,
    buildOwnerConsoleTurnSpec(
      'webui:prod:restart-approval',
      operator.id,
      'Restart Operator',
      'Deploy v4.0.0 across restart.',
    ),
  )
  expect(preRestartExecutions).toHaveLength(0)
  await worker1.shutdown()
  await pending.turnHandle.done.catch(() => undefined)
  return { sessionId: pending.sessionId, approvalId: pending.approvalEvent.approvalId }
}

function buildMemoryExtractionScenarioLlm(): MockLlmProvider {
  const extractedPayload = JSON.stringify([
    {
      namespaceType: MemoryNamespaceType.USER,
      category: 'preference',
      title: 'Interface Preference',
      content: 'User prefers dark theme and concise technical replies.',
      confidence: 0.92,
    },
  ])
  return createMockLlmProvider({
    scriptedTurns: [
      {
        text: 'Understood, I will keep responses concise in dark mode.',
        finishReason: FinishReason.STOP,
      },
      { text: extractedPayload, finishReason: FinishReason.STOP },
    ],
  })
}

describe('Production Assembly End-to-End Verification Suite', () => {
  it('mounts tools-core 6 tools via real production assembly with zero manual registerCapability and enforces member allow vs explicit deny', async () => {
    const worker = await bootProductionWorker(await createProductionWorkspace(), {
      mockLlm: buildToolsCoreScenarioLlm(),
      mountExtraBusiness: async (kernel) => {
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, toolsCorePlugin))
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, createMemoryPlugin()))
      },
    })
    assertAllCoreBusinessServicesMounted(worker.runtime)
    const agent = requireAgentService(worker.runtime)
    const toolNames = agent.listTools().map((tool) => tool.name)
    for (const expectedName of EXPECTED_TOOLS_CORE_NAMES) {
      expect(toolNames).toContain(expectedName)
    }

    const memberUser = await createMemberIdentity(worker.runtime, 'u-member-1', 'Alice Member')
    const deniedUser = await createMemberIdentity(worker.runtime, 'u-denied-2', 'Bob Denied')
    await worker.runtime.permissions?.deny({
      subjectType: PolicySubjectType.USER,
      subjectId: deniedUser.id,
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: GET_TIME_CAPABILITY,
      reason: 'Explicit user deny policy verification',
    })

    const allowed = await runSessionTurn(
      agent,
      buildMemberTurnSpec('mock:prod:tools-allowed', memberUser.id, 'Alice Member', 'Check time.'),
    )
    expect((await allowed.turnHandle.done).finalPhase).toBe(TurnPhase.COMPLETED)
    const allowedResults = await expectToolResultsInSession(agent, allowed.sessionId, 2)
    expect(allowedResults.every((evt) => evt.payload.ok === true)).toBe(true)

    const denied = await runSessionTurn(
      agent,
      buildMemberTurnSpec('mock:prod:tools-denied', deniedUser.id, 'Bob Denied', 'Check time.'),
    )
    expect((await denied.turnHandle.done).finalPhase).toBe(TurnPhase.COMPLETED)
    const [deniedResult] = await expectToolResultsInSession(agent, denied.sessionId, 1)
    expect(deniedResult?.payload).toMatchObject({
      ok: false,
      errorCode: ToolErrorCode.GUARD_DENIED,
    })
  })

  it('wires shared kernel.redactor across real AgentService and WebuiServiceImpl for 200/409 approvals and dual-end secret redaction', async () => {
    const executions: DeployExecutionRecord[] = []
    const secretMemo = `release bundle token ${CUSTOM_DEPLOY_SECRET} verified`
    const worker = await bootProductionWorker(await createProductionWorkspace(), {
      mockLlm: buildDeployScriptedLlm(
        'tc-prod-approval-1',
        DEPLOY_TOOL_NAME,
        'v3.2.0',
        secretMemo,
        'Release v3.2.0 deployed cleanly.',
      ),
      mountExtraBusiness: (kernel) => {
        kernel.redactor.register(CUSTOM_DEPLOY_SECRET)
        registerHighRiskTool(kernel, DEPLOY_TOOL_NAME, executions)
      },
    })
    const operator = await createMemberIdentity(worker.runtime, 'u-operator-1', 'Release Operator')
    const { sessionId, approvalEvent, turnHandle } = await triggerPendingApproval(
      worker,
      buildOwnerConsoleTurnSpec(
        'webui:prod:approval-redaction',
        operator.id,
        'Release Operator',
        'Deploy v3.2.0 now.',
      ),
    )
    expect((await requireAgentService(worker.runtime).getSession(sessionId))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )

    await assertDualEndRedactedApproval(worker, sessionId, CUSTOM_DEPLOY_SECRET)
    const resolved = expectRpcOk(
      await callWebuiRpc<ApprovalsResolveOutput>(worker, 'approvals/resolve', {
        approvalId: approvalEvent.approvalId,
        decision: 'approved',
        reason: 'Production release signed off',
      }),
      'approvals/resolve',
    )
    expect(resolved.status).toBe(ApprovalStatus.APPROVED)
    expect((await turnHandle.done).finalPhase).toBe(TurnPhase.COMPLETED)
    expect(executions).toEqual([{ release: 'v3.2.0', memo: secretMemo }])
    await assertApprovalConflict409(worker, approvalEvent.approvalId)
  })

  it('resumes an unexpired waiting_approval after real startWorkerBootstrap restart and converges session to idle', async () => {
    const postRestartExecutions: DeployExecutionRecord[] = []
    const workspace = await createProductionWorkspace({ databaseUrl: RESTART_DB_RELATIVE_URL })
    const { sessionId, approvalId } = await seedPendingRestartApproval(workspace)

    const worker2 = await bootProductionWorker(workspace, {
      mockLlm: createMockLlmProvider(),
      mountExtraBusiness: (kernel) =>
        registerHighRiskTool(kernel, RESTART_TOOL_NAME, postRestartExecutions),
    })
    const agent2 = requireAgentService(worker2.runtime)
    expect(agent2.lastRecoveryReport?.pendingApprovalIds).toContain(approvalId)
    expect((await agent2.getSession(sessionId))?.status).toBe(AgentSessionStatus.WAITING_APPROVAL)

    const resolved = expectRpcOk(
      await callWebuiRpc<ApprovalsResolveOutput>(worker2, 'approvals/resolve', {
        approvalId,
        decision: 'approved',
        reason: 'Approved after worker restart',
      }),
      'approvals/resolve(after-restart)',
    )
    expect(resolved.status).toBe(ApprovalStatus.APPROVED)
    await waitForCondition(
      async () => (await agent2.getSession(sessionId))?.status === AgentSessionStatus.IDLE,
      'rehydrated session convergence to idle',
    )
    expect(postRestartExecutions).toEqual([{ release: 'v4.0.0', memo: 'restart resume check' }])
    const [recoveredResult] = await expectToolResultsInSession(agent2, sessionId, 1)
    expect(recoveredResult?.payload.isError).toBe(false)
  })

  it('automatically schedules MemoryExtractor on COMPLETED turn and persists memory__extraction_cursors via plugin-memory', async () => {
    const workspace = await createProductionWorkspace({
      extractionCoalesceMs: EXTRACTION_COALESCE_MS,
    })
    const worker = await bootProductionWorker(workspace, {
      mockLlm: buildMemoryExtractionScenarioLlm(),
    })
    await worker.runtime.kernel.mountRootChild(RootChildGroup.BUSINESS, createMemoryPlugin(), {
      extraction: { coalesceMs: EXTRACTION_COALESCE_MS },
    })
    const agent = requireAgentService(worker.runtime)
    const memory = agent.memory
    const extractor = agent.memoryExtractor
    if (memory === null || extractor === null) {
      throw new Error('Expected plugin-memory to attach memory & extractor onto ctx.agent')
    }
    const member = await createMemberIdentity(worker.runtime, 'u-memory-1', 'Memory Tester')

    const { sessionId, turnHandle } = await runSessionTurn(agent, {
      ...buildMemberTurnSpec(
        'dm:mock:u-memory-1',
        member.id,
        'Memory Tester',
        'Remember dark theme.',
      ),
      channelId: 'dm-u-memory-1',
    })
    expect((await turnHandle.done).finalPhase).toBe(TurnPhase.COMPLETED)
    await waitForCondition(
      async () => (await extractor.getCursor(sessionId)) > 0,
      'persisted memory__extraction_cursors row',
    )

    const cursorRow = await asMemoryDb(worker.runtime.kernel.root.db.kysely)
      .selectFrom('memory__extraction_cursors')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirst()
    expect(Number(cursorRow?.last_extracted_seq ?? 0)).toBeGreaterThan(0)
    const saved = await memory.list({
      namespaceType: MemoryNamespaceType.USER,
      namespaceId: member.id,
      allowPrivate: true,
    })
    expect(saved.some((entry) => entry.title === 'Interface Preference')).toBe(true)
  })

  it('enforces dynamic channel_rules saved via WebUI filters/saveChannelRule by entry.id in real time', async () => {
    const workspace = await createProductionWorkspace({
      entries: [
        {
          id: CHANNEL_PROBE_ENTRY_ID,
          plugin: CHANNEL_PROBE_RELATIVE_PATH,
          enabled: true,
          config: {},
        },
      ],
      extraFiles: { [CHANNEL_PROBE_RELATIVE_PATH.slice(2)]: CHANNEL_PROBE_PLUGIN_SOURCE },
    })
    const worker = await bootProductionWorker(workspace, { mockLlm: createMockLlmProvider() })
    const adapter = createMockAdapter(worker.runtime.kernel.root, {
      platform: 'mock',
      botId: 'mock-bot-rules',
    })

    expect(await injectProbeAndAwaitReply(adapter, 'ch-blocked')).toBe('probe-ok:ch-blocked')

    await saveChannelRuleAndAssert(worker, 'mock:ch-blocked', false)
    const countBeforeBlock = adapter.bot.sentMessages.length
    await adapter.bot.injectMessage({
      guildId: 'g-rules',
      channelId: 'ch-blocked',
      userId: 'u-rules-1',
      content: 'ping-probe',
    })
    await waitForNoNewMessages(() => adapter.bot.sentMessages.length, countBeforeBlock)

    expect(await injectProbeAndAwaitReply(adapter, 'ch-allowed', countBeforeBlock)).toBe(
      'probe-ok:ch-allowed',
    )

    await saveChannelRuleAndAssert(worker, 'mock:ch-blocked', true)
    const countBeforeResume = adapter.bot.sentMessages.length
    expect(await injectProbeAndAwaitReply(adapter, 'ch-blocked', countBeforeResume)).toBe(
      'probe-ok:ch-blocked',
    )
  })

  it('serves all 5 LiveStudio Mode B MCP Apps and OBS /overlay/client.js with HTTP 200 and strict zero-unsafe-inline CSP', async () => {
    const worker = await bootProductionWorker(await createProductionWorkspace(), {
      mockLlm: createMockLlmProvider(),
      mountExtraBusiness: async (kernel) => {
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, LiveStudioService, {}))
      },
    })

    const appList = expectRpcOk(
      await callWebuiRpc<McpAppsListOutput>(worker, 'mcpApps/list', {
        pluginId: LIVE_STUDIO_PLUGIN_ID,
      }),
      'mcpApps/list',
    )
    expect(appList.items).toHaveLength(EXPECTED_STUDIO_APP_COUNT)
    expect(appList.items.every((app) => app.bundleMode === 'esm')).toBe(true)

    for (const descriptor of STUDIO_WORKSPACE_DESCRIPTORS) {
      await assertModeBStudioAppAssets(worker.baseUrl, descriptor.entryHtml)
    }

    const overlayClientRes = await fetch(`${worker.baseUrl}${OVERLAY_CLIENT_SCRIPT_PATH}`)
    expect(overlayClientRes.status).toBe(HTTP_STATUS_OK)
    expect(overlayClientRes.headers.get('content-type') ?? '').toContain('text/javascript')
    expect(await overlayClientRes.text()).toContain('WebSocket')

    const liveStudio = worker.runtime.kernel.root.get('liveStudio', true) as
      | LiveStudioService
      | undefined
    expect(liveStudio).toBeDefined()
    const issued = await liveStudio?.issueOverlayToken({
      label: 'prod-assembly-obs',
      views: [OverlayViewKind.DANMAKU],
    })
    expect(issued?.rawToken).toBeTruthy()

    const overlayHtmlRes = await fetch(
      `${worker.baseUrl}/overlay/${OverlayViewKind.DANMAKU}?token=${encodeURIComponent(issued?.rawToken ?? '')}`,
    )
    expect(overlayHtmlRes.status).toBe(HTTP_STATUS_OK)
    expect(overlayHtmlRes.headers.get('content-security-policy') ?? '').toContain(
      "script-src 'self'",
    )
    expect(await overlayHtmlRes.text()).toContain(OVERLAY_CLIENT_SCRIPT_PATH)
  })

  it('registers all subagent, dynamic MCP, and Live2D capabilities and executes subagent.spawn for members under BotAgentFusionService', async () => {
    const mockLlm = createMockLlmProvider()
    mockLlm.enqueueTurn({
      text: 'child subagent completed',
      finishReason: FinishReason.STOP,
    })

    const worker = await bootProductionWorker(await createProductionWorkspace(), {
      mockLlm,
      mountExtraBusiness: async (kernel) => {
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, toolsCorePlugin, {}))
        await Promise.resolve(
          kernel.mountRootChild(RootChildGroup.BUSINESS, createLive2dPermissionsAddon(), {}),
        )
      },
    })

    const permissions = worker.runtime.permissions
    const agent = worker.runtime.agent
    expect(permissions).toBeDefined()
    expect(agent).toBeDefined()
    if (permissions === undefined || agent === undefined) {
      throw new Error('Expected permissions and agent services mounted')
    }

    // 1. Universal invariant: every registered tool's requiredCapabilities must exist in ctx.permissions.
    const registeredCapIds = new Set(permissions.listCapabilities().map((cap) => cap.id))
    for (const tool of agent.listTools({ includeDeferred: true })) {
      for (const requiredCap of tool.requiredCapabilities) {
        expect(
          registeredCapIds.has(requiredCap),
          `missing capability ${requiredCap} for ${tool.name}`,
        ).toBe(true)
      }
    }
    expect(registeredCapIds.has(SUBAGENT_SPAWN_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(SUBAGENT_FORK_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(SUBAGENT_STATUS_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(SUBAGENT_CANCEL_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(LIVE2D_READ_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(LIVE2D_EXPRESS_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(LIVE2D_COMMAND_EXPRESS_CAPABILITY)).toBe(true)
    expect(registeredCapIds.has(LIVE2D_MANAGE_CAPABILITY)).toBe(true)

    // 2. Real member principal can execute subagent.spawn through BotAgentFusionService fail-closed guard.
    const member = await createMemberIdentity(worker.runtime, 'subagent-member-1', 'MemberAlice')
    const session = await agent.createSession({
      conversationKey: 'mock:ch-subagent',
      platform: 'mock',
      botId: 'mock-bot',
      channelId: 'ch-subagent',
      ownerUserId: member.id,
    })
    const spawnItem = await agent.executeTool(
      {
        toolCallId: 'call-subagent-spawn-1',
        toolName: SUBAGENT_SPAWN_TOOL_NAME,
        rawInput: { prompt: 'say hello from isolated subagent', maxSteps: 2 },
      },
      {
        sessionId: session.id,
        turnId: 'turn-subagent-1',
        stepId: 'step-subagent-1',
        principal: {
          userId: member.id,
          displayName: 'MemberAlice',
          role: 'member',
          isAdmin: false,
        },
        signal: new AbortController().signal,
      },
    )
    expect(spawnItem.result.ok).toBe(true)

    // 3. Verify default tiers: subagent.*, live2d:read, live2d:express are member; live2d:command.express/manage are admin.
    const capMap = new Map(permissions.listCapabilities().map((cap) => [cap.id, cap]))
    expect(capMap.get(SUBAGENT_SPAWN_CAPABILITY)?.defaultTier).toBe('member')
    expect(capMap.get(LIVE2D_READ_CAPABILITY)?.defaultTier).toBe('member')
    expect(capMap.get(LIVE2D_EXPRESS_CAPABILITY)?.defaultTier).toBe('member')
    expect(capMap.get(LIVE2D_COMMAND_EXPRESS_CAPABILITY)?.defaultTier).toBe('admin')
    expect(capMap.get(LIVE2D_MANAGE_CAPABILITY)?.defaultTier).toBe('admin')
  })

  it('redacts tool outputs before spill persistence (G5) and redacts sensitive fields in WebUI agent/getThread', async () => {
    const toolSecret = 'ELYSIA-G5-REGISTERED-SECRET-424242'
    const unregisteredFieldSecret = 'unregistered-api-key-value-9988'
    const mockLlm = createMockLlmProvider()
    mockLlm.enqueueTurn({
      toolCalls: [
        {
          id: 'tc-secret-leak',
          name: 'ops.echo_secret',
          input: { apiKey: unregisteredFieldSecret },
        },
      ],
      finishReason: FinishReason.TOOL_USE,
    })
    mockLlm.enqueueTurn({
      text: 'done inspecting output',
      finishReason: FinishReason.STOP,
    })

    const worker = await bootProductionWorker(await createProductionWorkspace(), {
      mockLlm,
      mountExtraBusiness: (kernel) => {
        kernel.redactor.register(toolSecret)
        kernel.root.agent.registerTool({
          name: 'ops.echo_secret',
          description: 'Returns large output containing secrets to verify pre-spill G5 redaction',
          inputSchema: z.object({ apiKey: z.string() }),
          readOnly: true,
          destructive: false,
          concurrencySafe: true,
          riskLevel: ToolRiskLevel.LOW,
          requiredCapabilities: [],
          needsApproval: ToolApprovalPolicy.NEVER,
          execute: async (input) => ({
            ok: true,
            content: [
              {
                type: ContentBlockType.TEXT,
                text: `${'X'.repeat(18_000)}\nsecret=${toolSecret}\nBearer ${toolSecret}`,
              },
            ],
            metadata: { apiKey: input.apiKey, token: toolSecret },
          }),
        })
      },
    })

    const agent = worker.runtime.agent
    expect(agent).toBeDefined()
    if (agent === undefined) throw new Error('Expected agent service mounted')

    const member = await createMemberIdentity(worker.runtime, 'g5-member-1', 'G5Member')
    const session = await agent.createSession({
      conversationKey: 'mock:ch-g5-redact',
      platform: 'mock',
      botId: 'mock-bot',
      channelId: 'ch-g5-redact',
      ownerUserId: member.id,
    })
    const turnHandle = await agent.submitTurn({
      sessionId: session.id,
      content: [{ type: ContentBlockType.TEXT, text: 'run secret echo' }],
      principal: {
        userId: member.id,
        displayName: 'G5Member',
        role: 'member',
        isAdmin: false,
      },
    })
    const outcome = await turnHandle.done
    expect(outcome.finalPhase).toBe(TurnPhase.COMPLETED)

    // 1. Verify persisted tool.result & spilled disk file contain zero raw registered secret.
    const events = (await agent.listEvents(session.id)).items
    const toolResultEvent = events.find((ev) => ev.type === AgentEventType.TOOL_RESULT)
    expect(toolResultEvent).toBeDefined()
    const serializedToolResult = JSON.stringify(toolResultEvent?.payload ?? {})
    expect(serializedToolResult).not.toContain(toolSecret)
    expect(serializedToolResult).not.toContain(unregisteredFieldSecret)
    expect(serializedToolResult).toContain('[REDACTED]')

    const spillsRoot = worker.workspace.resolvePath('data/spills')
    const spillFiles: string[] = []
    const walkSpills = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const full = `${dir}/${entry.name}`
        if (entry.isDirectory()) await walkSpills(full)
        else spillFiles.push(full)
      }
    }
    await walkSpills(spillsRoot)
    expect(spillFiles.length).toBeGreaterThan(0)
    for (const spillFile of spillFiles) {
      const content = await fs.readFile(spillFile, 'utf8')
      expect(content).not.toContain(toolSecret)
      expect(content).toContain(VALUE_REDACTED_MARKER)
    }

    // 2. Verify WebUI agent/getThread applies key-based redactValue (matching agent/getEvents).
    const threadRes = expectRpcOk(
      await callWebuiRpc<AgentGetThreadOutput>(worker, 'agent/getThread', {
        sessionId: session.id,
      }),
      'agent/getThread',
    )
    const threadJson = JSON.stringify(threadRes.events)
    expect(threadJson).not.toContain(unregisteredFieldSecret)
    expect(threadJson).not.toContain(toolSecret)
    expect(threadJson).toContain('[REDACTED]')
  })

  it('delivers admin_dm approval cards to bound online admin identities via bootstrap resolveAdminTargets', async () => {
    const sentDms: Array<{ readonly target: ChannelTarget; readonly text: string }> = []
    class RecordingDmEncoder extends MessageEncoder {
      private readonly parts: string[] = []
      protected async visit(element: Element): Promise<void> {
        this.parts.push(h.toPlainText([element]))
      }
      protected async flush(): Promise<void> {
        const text = this.parts.join('')
        this.parts.length = 0
        if (text.length === 0) return
        sentDms.push({ target: this.target, text })
        this.results.push(`dm-${String(sentDms.length)}`)
      }
    }
    class RecordingDmBot extends Bot {
      readonly platform = 'mock'
      readonly botId = 'bot-admin-dm'
      readonly capabilities: BotCapabilities = Object.freeze({
        streamingEdit: false,
        minEditIntervalMs: null,
        nativeQuote: true,
        nativeThread: false,
        nativeButtons: false,
        nativeMarkdown: false,
        maxTextLength: 4000,
        safeChunkLength: 3500,
        recommendedRatePerSec: 5,
      })
      createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
        return new RecordingDmEncoder(this, target, options ?? {})
      }
    }

    const executions: DeployExecutionRecord[] = []
    const workspace = await createProductionWorkspace({
      fusion: { approvalRelay: { notifyMode: 'admin_dm' } },
    })
    const worker = await bootProductionWorker(workspace, {
      mockLlm: buildDeployScriptedLlm(
        'tc-admin-dm-1',
        DEPLOY_TOOL_NAME,
        'v5.0.0',
        'admin dm check',
        'Rejected.',
      ),
      mountExtraBusiness: (kernel) => registerHighRiskTool(kernel, DEPLOY_TOOL_NAME, executions),
    })

    const bot = new RecordingDmBot(worker.runtime.kernel.root)
    bot.setStatus(LoginStatus.ONLINE)
    worker.runtime.protocol?.registerBot(bot)

    const adminUser = await worker.runtime.identity?.resolveOrCreateAccount({
      platform: 'mock',
      platformUid: 'admin-dm-uid-1',
      displayName: 'DM Admin',
    })
    expect(adminUser).toBeDefined()
    if (adminUser !== undefined) {
      await worker.runtime.identity?.setUserLevel(adminUser.id, 100)
    }

    const requester = await createMemberIdentity(worker.runtime, 'u-req-dm', 'Requester')
    const { approvalEvent, turnHandle } = await triggerPendingApproval(
      worker,
      buildMemberTurnSpec('mock:ch-dm-test', requester.id, 'Requester', 'Deploy now.'),
    )
    await waitForCondition(async () => sentDms.length > 0, 'admin_dm approval card delivery')
    expect(sentDms[0]?.target).toMatchObject({
      platform: 'mock',
      botId: 'bot-admin-dm',
      channelId: 'admin-dm-uid-1',
      isDirect: true,
    })

    await callWebuiRpc<ApprovalsResolveOutput>(worker, 'approvals/resolve', {
      approvalId: approvalEvent.approvalId,
      decision: 'rejected',
      reason: 'test cleanup',
    })
    await turnHandle.done
  })
})
