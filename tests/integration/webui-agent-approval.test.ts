import {
  AgentEventName,
  AgentEventType,
  AgentService,
  type AgentServiceApi,
  type ApprovalRequestEvent,
  ContentBlockType,
  FinishReason,
  LlmService,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
  TurnPhase,
} from '@elysia-ai/agent'
import { AgentSessionStatus, ApprovalStatus, DatabaseService } from '@elysia-ai/database'
import {
  bootstrapKernel,
  type FiberHandle,
  KernelErrorCode,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import {
  createMockLlmProvider,
  createTempWorkspace,
  type MockLlmProvider,
  type TempWorkspace,
  waitForEvent,
} from '@elysia-ai/test-utils'
import {
  type ApprovalsListOutput,
  type ApprovalsResolveOutput,
  type RpcResponse,
  WEBUI_SESSION_COOKIE_NAME,
  WebuiErrorCode,
  WebuiRole,
  WebuiServiceImpl,
} from '@elysia-ai/webui'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_AUDIT_GRACE_MS = 0
const CLEAN_SHUTDOWN_EXIT_CODE = 0
const JSON_INDENT_SPACES = 2
const EVENT_WAIT_TIMEOUT_MS = 5_000
const MOCK_MODEL_ID = 'mock/elysia-v1'
const CONFIG_FILENAME = 'elysia.config.json'
const DEFAULT_DB_RELATIVE_URL = 'file:./data/elysia-approval.db'
const OWNER_USERNAME = 'owner-admin'
const OWNER_PASSWORD = 'OwnerPassword#2026'
const OBSERVER_USERNAME = 'readonly-viewer'
const OBSERVER_PASSWORD = 'ObserverPassword#2026'
const OWNER_USER_ID = 'usr_owner_1'
const DEPLOY_TOOL_NAME = 'ops.deploy_prod'
const DEPLOY_JUSTIFICATION = 'Production release requires change-ticket approval'
const APPROVAL_CONFLICT_ERROR_CODE = 'APPROVAL_CONFLICT'
const MIN_TEXT_LEN = 1
const HTTP_STATUS_OK = 200
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const SILENT_LOG_DESTINATION = { write(): void {} }

interface ApprovalIntegrationStack {
  readonly workspace: TempWorkspace
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly agent: AgentServiceApi
  readonly agentFiber: FiberHandle
  readonly baseUrl: string
  readonly ownerCookie: string
  shutdown(): Promise<void>
}

interface DeployToolTracker {
  readonly executions: Array<{ readonly release: string }>
}

const activeStacks: ApprovalIntegrationStack[] = []
const activeWorkspaces: TempWorkspace[] = []

afterEach(async () => {
  while (activeStacks.length > 0) {
    const stack = activeStacks.pop()
    try {
      await stack?.shutdown()
    } catch {
      // Ensure remaining stacks and workspaces still tear down cleanly.
    }
  }
  while (activeWorkspaces.length > 0) {
    const workspace = activeWorkspaces.pop()
    try {
      await workspace?.cleanup()
    } catch {
      // Best-effort temp directory removal.
    }
  }
})

function buildIntegrationConfigJson(): string {
  const payload = {
    schemaVersion: 1,
    runtime: {
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'error', file: { enabled: false } },
    },
    database: { dialect: 'sqlite', url: DEFAULT_DB_RELATIVE_URL },
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both' },
    },
    agent: { defaultModel: MOCK_MODEL_ID },
    entries: [],
  }
  return `${JSON.stringify(payload, null, JSON_INDENT_SPACES)}\n`
}

function createDeployMockLlm(
  toolCallId: string,
  release: string,
  finalReply: string,
): MockLlmProvider {
  return createMockLlmProvider({
    scriptedTurns: [
      { toolCalls: [{ id: toolCallId, name: DEPLOY_TOOL_NAME, input: { release } }] },
      { text: finalReply, finishReason: FinishReason.STOP },
    ],
  })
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

async function loginWithPassword(
  baseUrl: string,
  username: string,
  password: string,
): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ username, password }),
  })
  expect(response.status).toBe(HTTP_STATUS_OK)
  return extractSessionCookie(response)
}

async function callWebuiRpc<TResult>(
  baseUrl: string,
  authHeaders: Readonly<Record<string, string>>,
  rpcPath: string,
  body: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly status: number; readonly payload: RpcResponse<TResult> }> {
  const response = await fetch(`${baseUrl}/api/rpc/${rpcPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...authHeaders,
    },
    body: JSON.stringify(body),
  })
  const payload = (await response.json()) as RpcResponse<TResult>
  return { status: response.status, payload }
}

async function mountIntegrationServices(
  workspace: TempWorkspace,
  configPath: string,
  mockLlm: MockLlmProvider,
): Promise<{ readonly kernel: KernelHandle; readonly agentFiber: FiberHandle }> {
  let agentFiberRef: FiberHandle | null = null
  const bootstrap = await bootstrapKernel({
    kernelOptions: {
      rootDir: workspace.rootDir,
      configPath,
      logLevel: LogLevel.ERROR,
      logDestination: SILENT_LOG_DESTINATION,
    },
    configOptions: { configPath, shouldWatchDisk: false },
    mountControlPlane: async (kernel) => {
      await Promise.resolve(
        kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
          rootDir: workspace.rootDir,
          host: LOOPBACK_HOST,
          port: EPHEMERAL_PORT,
          logBuffer: kernel.logBuffer,
          redactor: kernel.redactor,
        }),
      )
    },
    mountDatabase: async (kernel) => {
      await Promise.resolve(
        kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
          baseDir: workspace.rootDir,
        }),
      )
    },
    mountBusinessCore: async (kernel) => {
      await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService))
      kernel.root.llm.registerProvider(mockLlm)
      agentFiberRef = kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
        workspaceRoot: workspace.rootDir,
        redactor: kernel.redactor,
      })
      await Promise.resolve(agentFiberRef)
    },
    auditGraceMs: ZERO_AUDIT_GRACE_MS,
  })
  if (agentFiberRef === null) {
    throw new Error('Expected AgentService fiber to be mounted')
  }
  return { kernel: bootstrap.kernel, agentFiber: agentFiberRef }
}

async function bootRealApprovalStack(mockLlm: MockLlmProvider): Promise<ApprovalIntegrationStack> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-webui-agent-approval-',
    files: { [CONFIG_FILENAME]: buildIntegrationConfigJson() },
  })
  activeWorkspaces.push(workspace)
  const configPath = workspace.resolvePath(CONFIG_FILENAME)
  const { kernel, agentFiber } = await mountIntegrationServices(workspace, configPath, mockLlm)
  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const baseUrl = webui.baseUrl
  if (baseUrl === null) {
    throw new Error('Expected WebuiServiceImpl to bind an ephemeral HTTP URL')
  }
  await webui.auth.upsertUser(OWNER_USERNAME, OWNER_PASSWORD, WebuiRole.OWNER)
  const ownerCookie = await loginWithPassword(baseUrl, OWNER_USERNAME, OWNER_PASSWORD)

  const stack: ApprovalIntegrationStack = {
    workspace,
    kernel,
    webui,
    agent: kernel.root.agent,
    agentFiber,
    baseUrl,
    ownerCookie,
    async shutdown(): Promise<void> {
      if (!kernel.isShuttingDown()) {
        await kernel.shutdown({
          reason: ShutdownReason.MANUAL,
          exitCode: CLEAN_SHUTDOWN_EXIT_CODE,
        })
      }
      await workspace.cleanup()
    },
  }
  activeStacks.push(stack)
  return stack
}

function registerHighRiskDeployTool(
  stack: ApprovalIntegrationStack,
  customJustification?: string,
): DeployToolTracker {
  const executions: Array<{ readonly release: string }> = []
  stack.agent.registerTool({
    name: DEPLOY_TOOL_NAME,
    description: 'Deploy a production release build (requires human approval)',
    inputSchema: z.object({ release: z.string().min(MIN_TEXT_LEN) }).strict(),
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    execute: async (input) => {
      executions.push({ release: input.release })
      return {
        ok: true,
        isRetryable: false,
        content: [{ type: ContentBlockType.TEXT, text: `Deployed ${input.release}` }],
      }
    },
  })

  if (customJustification !== undefined) {
    stack.kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      const decision = await next()
      if (toolCtx.toolName === DEPLOY_TOOL_NAME) {
        return { action: ToolGuardAction.REQUIRE_APPROVAL, reason: customJustification }
      }
      return decision
    })
  }
  return { executions }
}

async function startHighRiskTurnAndWaitApproval(
  stack: ApprovalIntegrationStack,
  conversationKey: string,
  promptText: string,
) {
  const session = await stack.agent.createSession({
    conversationKey,
    platform: 'webui',
    botId: 'control-plane',
    channelId: 'console',
    ownerUserId: OWNER_USER_ID,
    modelId: MOCK_MODEL_ID,
  })
  const approvalRequestedP = waitForEvent(stack.kernel.root, AgentEventName.APPROVAL_REQUESTED, {
    timeoutMs: EVENT_WAIT_TIMEOUT_MS,
  })
  const turnHandle = await stack.agent.submitTurn({
    sessionId: session.id,
    content: [{ type: ContentBlockType.TEXT, text: promptText }],
    principal: {
      userId: OWNER_USER_ID,
      displayName: OWNER_USERNAME,
      role: 'owner',
      isAdmin: true,
    },
  })
  const [approvalEvent] = (await approvalRequestedP) as [ApprovalRequestEvent]
  return { sessionId: session.id, approvalEvent, turnDone: turnHandle.done }
}

function expectRpcOk<TResult>(
  response: { readonly status: number; readonly payload: RpcResponse<TResult> },
  label: string,
): TResult {
  expect(response.status).toBe(HTTP_STATUS_OK)
  expect(response.payload.ok).toBe(true)
  if (!response.payload.ok) {
    throw new Error(`Expected ${label} to succeed`)
  }
  return response.payload.result
}

function expectApprovalConflict(
  response: { readonly status: number; readonly payload: RpcResponse<ApprovalsResolveOutput> },
  expectedApprovalId: string,
  expectedFinalStatus?: string,
): void {
  expect(response.status).toBe(HTTP_STATUS_CONFLICT)
  expect(response.payload.ok).toBe(false)
  if (response.payload.ok) {
    throw new Error('Expected duplicate or unknown approvals/resolve to return 409')
  }
  expect(response.payload.error.code).toBe(APPROVAL_CONFLICT_ERROR_CODE)
  expect(response.payload.error.details).toMatchObject({
    approvalId: expectedApprovalId,
    ...(expectedFinalStatus !== undefined ? { finalStatus: expectedFinalStatus } : {}),
  })
}

async function resolveApprovalViaRpc(
  baseUrl: string,
  headers: Readonly<Record<string, string>>,
  input: Readonly<Record<string, unknown>>,
): Promise<{ readonly status: number; readonly payload: RpcResponse<ApprovalsResolveOutput> }> {
  return callWebuiRpc<ApprovalsResolveOutput>(baseUrl, headers, 'approvals/resolve', input)
}

async function listApprovalsViaRpc(
  baseUrl: string,
  headers: Readonly<Record<string, string>>,
  query: Readonly<Record<string, unknown>>,
): Promise<ApprovalsListOutput> {
  return expectRpcOk(
    await callWebuiRpc<ApprovalsListOutput>(baseUrl, headers, 'approvals/list', query),
    'approvals/list',
  )
}

describe('WebUI x Real AgentService Approval RPC Integration', () => {
  it('lists real pending approvals with justification, approves via HTTP RPC, returns 409 on repeat, and queries historical DB rows', async () => {
    const stack = await bootRealApprovalStack(
      createDeployMockLlm('tc-deploy-approve', 'v2.4.0', 'Production release v2.4.0 deployed.'),
    )
    const tracker = registerHighRiskDeployTool(stack, DEPLOY_JUSTIFICATION)
    const ownerHeaders = { Cookie: stack.ownerCookie }
    const { sessionId, approvalEvent, turnDone } = await startHighRiskTurnAndWaitApproval(
      stack,
      'webui:approval-approve-case',
      'Deploy release v2.4.0 to production',
    )
    expect((await stack.agent.getSession(sessionId))?.status).toBe(
      AgentSessionStatus.WAITING_APPROVAL,
    )

    const listResult = await listApprovalsViaRpc(stack.baseUrl, ownerHeaders, { sessionId })
    expect(listResult.items).toHaveLength(1)
    expect(listResult.items[0]).toMatchObject({
      id: approvalEvent.approvalId,
      sessionId,
      toolCallId: 'tc-deploy-approve',
      toolName: DEPLOY_TOOL_NAME,
      normalizedArgs: { release: 'v2.4.0' },
      riskLevel: ToolRiskLevel.HIGH,
      requestedByUserId: OWNER_USER_ID,
      justification: DEPLOY_JUSTIFICATION,
      status: ApprovalStatus.PENDING,
      resolvedByUserId: null,
      resolvedAt: null,
    })

    const resolveResult = expectRpcOk(
      await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
        approvalId: approvalEvent.approvalId,
        decision: 'approved',
        reason: 'Approved by release operator in WebUI',
      }),
      'approvals/resolve(approved)',
    )
    expect(resolveResult).toMatchObject({
      approvalId: approvalEvent.approvalId,
      status: 'approved',
      resolvedBy: `webui:${OWNER_USERNAME}`,
    })
    expect(resolveResult.resolvedAt).toBeGreaterThan(0)
    expect((await turnDone).finalPhase).toBe(TurnPhase.COMPLETED)
    expect(tracker.executions).toEqual([{ release: 'v2.4.0' }])

    const conflictRes = await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
      approvalId: approvalEvent.approvalId,
      decision: 'rejected',
    })
    expectApprovalConflict(conflictRes, approvalEvent.approvalId, ApprovalStatus.APPROVED)

    const history = await listApprovalsViaRpc(stack.baseUrl, ownerHeaders, {
      status: 'approved',
      sessionId,
    })
    expect(history.items).toHaveLength(1)
    expect(history.items[0]).toMatchObject({
      id: approvalEvent.approvalId,
      status: ApprovalStatus.APPROVED,
      resolvedByUserId: `webui:${OWNER_USERNAME}`,
    })
  })

  it('rejects a pending tool via HTTP RPC without executing it and returns 409 on repeat or unknown IDs', async () => {
    const stack = await bootRealApprovalStack(
      createDeployMockLlm('tc-deploy-reject', 'v2.5.0', 'Deployment cancelled after rejection.'),
    )
    const tracker = registerHighRiskDeployTool(stack)
    const ownerHeaders = { Cookie: stack.ownerCookie }
    const { sessionId, approvalEvent, turnDone } = await startHighRiskTurnAndWaitApproval(
      stack,
      'webui:approval-reject-case',
      'Deploy release v2.5.0',
    )

    const rejectResult = expectRpcOk(
      await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
        approvalId: approvalEvent.approvalId,
        decision: 'rejected',
        reason: 'Outside change freeze window',
      }),
      'approvals/resolve(rejected)',
    )
    expect(rejectResult.status).toBe('rejected')
    expect((await turnDone).finalPhase).toBe(TurnPhase.COMPLETED)
    expect(tracker.executions).toHaveLength(0)

    const events = (await stack.agent.listEvents(sessionId)).items
    const toolResult = events.find(
      (evt) =>
        evt.type === AgentEventType.TOOL_RESULT &&
        (evt.payload as { readonly toolCallId?: string }).toolCallId === 'tc-deploy-reject',
    )
    expect(toolResult?.payload).toMatchObject({ ok: false, errorCode: ToolErrorCode.GUARD_DENIED })

    expectApprovalConflict(
      await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
        approvalId: approvalEvent.approvalId,
        decision: 'approved',
      }),
      approvalEvent.approvalId,
      ApprovalStatus.REJECTED,
    )
    expectApprovalConflict(
      await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
        approvalId: 'apr_does_not_exist',
        decision: 'approved',
      }),
      'apr_does_not_exist',
    )
  })

  it('permits observer to list pending approvals (200) while denying approvals/resolve with 403', async () => {
    const stack = await bootRealApprovalStack(
      createDeployMockLlm('tc-deploy-rbac', 'v2.6.0', 'Deployment v2.6.0 finished after sign-off.'),
    )
    const tracker = registerHighRiskDeployTool(stack, DEPLOY_JUSTIFICATION)
    await stack.webui.auth.upsertUser(OBSERVER_USERNAME, OBSERVER_PASSWORD, WebuiRole.OBSERVER)
    const observerHeaders = {
      Cookie: await loginWithPassword(stack.baseUrl, OBSERVER_USERNAME, OBSERVER_PASSWORD),
    }
    const { sessionId, approvalEvent, turnDone } = await startHighRiskTurnAndWaitApproval(
      stack,
      'webui:approval-observer-rbac',
      'Deploy release v2.6.0',
    )

    const observerList = await listApprovalsViaRpc(stack.baseUrl, observerHeaders, {
      status: 'pending',
      sessionId,
    })
    expect(observerList.items).toHaveLength(1)

    const forbiddenRes = await resolveApprovalViaRpc(stack.baseUrl, observerHeaders, {
      approvalId: approvalEvent.approvalId,
      decision: 'approved',
    })
    expect(forbiddenRes.status).toBe(HTTP_STATUS_FORBIDDEN)
    expect(forbiddenRes.payload.ok).toBe(false)
    if (forbiddenRes.payload.ok) throw new Error('Expected observer resolve to fail with 403')
    expect(forbiddenRes.payload.error.code).toBe(WebuiErrorCode.FORBIDDEN)
    expect(tracker.executions).toHaveLength(0)
    expect((await stack.agent.getApproval(approvalEvent.approvalId))?.status).toBe(
      ApprovalStatus.PENDING,
    )

    expectRpcOk(
      await resolveApprovalViaRpc(
        stack.baseUrl,
        { Cookie: stack.ownerCookie },
        { approvalId: approvalEvent.approvalId, decision: 'approved' },
      ),
      'owner approvals/resolve',
    )
    expect((await turnDone).finalPhase).toBe(TurnPhase.COMPLETED)
    expect(tracker.executions).toEqual([{ release: 'v2.6.0' }])
  })

  it('serves read-only historical approvals via optional ctx.db even after ctx.agent is unloaded', async () => {
    const stack = await bootRealApprovalStack(
      createDeployMockLlm('tc-deploy-db-only', 'v2.7.0', 'Deployment v2.7.0 finished.'),
    )
    registerHighRiskDeployTool(stack)
    const ownerHeaders = { Cookie: stack.ownerCookie }
    const { sessionId, approvalEvent, turnDone } = await startHighRiskTurnAndWaitApproval(
      stack,
      'webui:approval-db-fallback',
      'Deploy release v2.7.0',
    )

    expectRpcOk(
      await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
        approvalId: approvalEvent.approvalId,
        decision: 'approved',
      }),
      'approvals/resolve before agent unload',
    )
    await turnDone
    await stack.agentFiber.dispose()

    const fallbackList = await listApprovalsViaRpc(stack.baseUrl, ownerHeaders, {
      status: 'approved',
      sessionId,
    })
    expect(fallbackList.items).toHaveLength(1)
    expect(fallbackList.items[0]).toMatchObject({
      id: approvalEvent.approvalId,
      status: ApprovalStatus.APPROVED,
    })

    const resolveOfflineRes = await resolveApprovalViaRpc(stack.baseUrl, ownerHeaders, {
      approvalId: approvalEvent.approvalId,
      decision: 'rejected',
    })
    expect(resolveOfflineRes.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    if (resolveOfflineRes.payload.ok) throw new Error('Expected offline resolve to return 503')
    expect(resolveOfflineRes.payload.error.code).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)
  })
})
