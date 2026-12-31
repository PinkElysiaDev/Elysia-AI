import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type FiberHandle,
  KernelErrorCode,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  ALL_WS_TOPICS,
  type ControlPlaneHealthSnapshot,
  type FilterAst,
  type FilterEvalInput,
  type FilterExplainNode,
  type RpcManifest,
  WebuiServiceImpl,
  type WsServerFrame,
  WsTopic,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const CONCURRENT_WS_CLIENT_COUNT = 3
const FRAME_WAIT_TIMEOUT_MS = 3_000
const APPROVAL_TTL_MS = 60_000
const WS_HEARTBEAT_MS = 60_000
const TEMP_DIR_PREFIX = 'elysia-webui-nodb-'
const RM_MAX_RETRIES = 5
const RM_RETRY_DELAY_MS = 50
const APPROVAL_CONFLICT_ERROR_CODE = 'APPROVAL_CONFLICT'
const MOCK_APPROVAL_JUSTIFICATION = 'High-risk shell execution requires operator sign-off'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const SAMPLE_DB_APPROVAL_ROWS: readonly Readonly<Record<string, unknown>>[] = [
  {
    id: 'apr_hist_01',
    session_id: 'ses_hist_01',
    turn_id: 'trn_hist_01',
    tool_call_id: 'call_hist_01',
    tool_name: 'shell.exec',
    normalized_args_json: '{"command":"uptime"}',
    risk_level: 'high',
    requested_by_user_id: 'usr_1',
    status: 'approved',
    resolved_by_user_id: 'webui:owner',
    expires_at: 2_000,
    created_at: 1_000,
    resolved_at: 1_500,
  },
  {
    id: 'apr_pend_01',
    session_id: 'ses_hist_01',
    turn_id: 'trn_hist_02',
    tool_call_id: 'call_hist_02',
    tool_name: 'fs.write',
    normalized_args_json: '{"path":"config.json"}',
    risk_level: 'high',
    requested_by_user_id: null,
    status: 'pending',
    resolved_by_user_id: null,
    expires_at: 3_000,
    created_at: 2_000,
    resolved_at: null,
  },
]

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanupTask = activeCleanups.pop()
    try {
      await cleanupTask?.()
    } catch {
      // Ensure remaining temp dirs and kernels still tear down cleanly.
    }
  }
})

/**
 * Lightweight duck-typed in-memory `db` service used strictly inside tests to verify
 * L1 database unload -> outage -> remount WITHOUT importing `@elysia-ai/database` (Redline 3).
 */
class MockReloadableDbService extends Service {
  static readonly provide = 'db' as const
  static readonly inject = ['config'] as const

  readonly dialect = 'sqlite'
  private readonly sessionRows: readonly Readonly<Record<string, unknown>>[]
  private readonly approvalRows: readonly Readonly<Record<string, unknown>>[]
  private isOpen = true

  constructor(
    ctx: Context,
    options?: {
      readonly sessionRows?: readonly Readonly<Record<string, unknown>>[]
      readonly approvalRows?: readonly Readonly<Record<string, unknown>>[]
    },
  ) {
    super(ctx, MockReloadableDbService.provide)
    this.sessionRows = options?.sessionRows ?? []
    this.approvalRows = options?.approvalRows ?? []
  }

  async [Service.init](): Promise<void> {
    this.ctx.effect(() => {
      this.isOpen = true
      return () => {
        this.isOpen = false
      }
    }, 'test:mock-db')
  }

  get kysely() {
    if (!this.isOpen) {
      throw new Error('Mock DB connection is closed')
    }
    const sessionRows = this.sessionRows
    const approvalRows = this.approvalRows
    return {
      selectFrom(tableName: string) {
        const filters: Array<{
          readonly column: string
          readonly op: string
          readonly value: unknown
        }> = []
        let rowLimit: number | undefined
        const sourceRows =
          tableName === 'agent_sessions'
            ? sessionRows
            : tableName === 'agent_approvals'
              ? approvalRows
              : []
        const makeBuilder = () => ({
          select: () => makeBuilder(),
          selectAll: () => makeBuilder(),
          where: (column: string, op: string, value: unknown) => {
            filters.push({ column, op, value })
            return makeBuilder()
          },
          orderBy: () => makeBuilder(),
          limit: (limitValue: number) => {
            rowLimit = limitValue
            return makeBuilder()
          },
          offset: () => makeBuilder(),
          execute: async () => {
            const matched = sourceRows.filter((row) =>
              filters.every((filter) =>
                filter.op === '!='
                  ? row[filter.column] !== filter.value
                  : row[filter.column] === filter.value,
              ),
            )
            return rowLimit !== undefined ? matched.slice(0, rowLimit) : matched
          },
          executeTakeFirst: async () => ({
            total: sourceRows.length,
          }),
        })
        return makeBuilder()
      },
    }
  }
}

class MockFilterService extends Service {
  static readonly provide = 'filters' as const
  static readonly inject = [] as const

  constructor(ctx: Context) {
    super(ctx, MockFilterService.provide)
  }

  explain(ast: FilterAst, input: FilterEvalInput): FilterExplainNode {
    if (ast.op === 'eq' && ast.field === 'guildId') {
      const actual = input.guildId
      const isMatched = actual !== undefined && actual !== null && actual === ast.value
      return {
        op: 'eq',
        field: 'guildId',
        matched: isMatched,
        actualValue: actual,
        expected: ast.value,
        reason: isMatched
          ? 'guildId matched expected value'
          : 'Missing field guildId evaluates strictly to false',
      }
    }
    return { op: ast.op, matched: false, reason: 'Unhandled mock filter AST' }
  }
}

interface MockPendingApprovalView {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: string
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

/**
 * Contract-accurate duck-typed `agent` mock returning the exact `PendingApprovalView`
 * and `ApprovalBrokerResolveResult` shapes produced by real `@elysia-ai/agent`.
 */
class MockAgentService extends Service {
  static readonly provide = 'agent' as const
  static readonly inject = [] as const

  readonly resolvedApprovals: Array<{
    readonly approvalId: string
    readonly decision: string
    readonly source?: string
  }> = []
  readonly createdSessions: Array<Readonly<Record<string, unknown>>> = []
  readonly submittedTurns: Array<Readonly<Record<string, unknown>>> = []
  private readonly pendingById = new Map<string, MockPendingApprovalView>()
  private readonly terminalStatusById = new Map<string, 'approved' | 'rejected'>()

  constructor(ctx: Context) {
    super(ctx, MockAgentService.provide)
    const createdAt = Date.now()
    this.pendingById.set('apr_001', {
      id: 'apr_001',
      sessionId: 'ses_001',
      turnId: 'trn_001',
      toolCallId: 'call_001',
      toolName: 'shell.exec',
      normalizedArgs: { command: 'ls' },
      riskLevel: 'high',
      requestedByUserId: 'usr_1',
      justification: MOCK_APPROVAL_JUSTIFICATION,
      expiresAt: createdAt + APPROVAL_TTL_MS,
      createdAt,
    })
    this.pendingById.set('apr_002', {
      id: 'apr_002',
      sessionId: 'ses_002',
      turnId: 'trn_002',
      toolCallId: 'call_002',
      toolName: 'fs.write',
      normalizedArgs: { path: 'deploy.env' },
      riskLevel: 'high',
      requestedByUserId: null,
      expiresAt: createdAt + APPROVAL_TTL_MS,
      createdAt: createdAt + 1,
    })
  }

  async createSession(input: Readonly<Record<string, unknown>>) {
    this.createdSessions.push(input)
    return { id: 'ses_console_01' }
  }

  async submitTurn(input: Readonly<Record<string, unknown>>) {
    this.submittedTurns.push(input)
    return { turnId: 'trn_console_01', sessionId: String(input.sessionId), queued: false }
  }

  async getThread(sessionId: string) {
    if (sessionId !== 'ses_console_01') return null
    return {
      session: {
        id: sessionId,
        conversationKey: 'webui:console:01',
        platform: 'webui',
        botId: 'control-plane',
        channelId: 'console',
        threadId: null,
        ownerUserId: 'usr_owner',
        modelId: 'mock/test',
        status: 'idle',
        lastSeq: 1,
        createdAt: 1000,
        updatedAt: 1000,
      },
      events: [
        {
          sessionId,
          seq: 1,
          turnId: 'trn_console_01',
          stepId: null,
          type: 'user.message',
          surface: 'conversation',
          payload: { text: 'Hello' },
          createdAt: 1000,
        },
      ],
      nextCursor: null,
    }
  }

  async listPendingApprovals(filter?: {
    readonly sessionId?: string
    readonly limit?: number
  }): Promise<readonly MockPendingApprovalView[]> {
    const items = [...this.pendingById.values()].filter(
      (item) => filter?.sessionId === undefined || item.sessionId === filter.sessionId,
    )
    return filter?.limit !== undefined ? items.slice(0, filter.limit) : items
  }

  async resolveApproval(input: {
    readonly approvalId: string
    readonly decision: 'approved' | 'rejected'
    readonly resolvedByUserId: string
    readonly reason?: string
    readonly editedArgs?: Readonly<Record<string, unknown>>
    readonly source?: string
  }): Promise<{
    readonly approvalId: string
    readonly status: 'resolved' | 'already_resolved_or_expired'
    readonly finalStatus?: 'approved' | 'rejected'
    readonly resolvedAt?: number
  }> {
    this.resolvedApprovals.push({
      approvalId: input.approvalId,
      decision: input.decision,
      source: input.source,
    })
    if (!this.pendingById.has(input.approvalId)) {
      return {
        approvalId: input.approvalId,
        status: 'already_resolved_or_expired',
        finalStatus: this.terminalStatusById.get(input.approvalId),
      }
    }
    this.pendingById.delete(input.approvalId)
    this.terminalStatusById.set(input.approvalId, input.decision)
    return {
      approvalId: input.approvalId,
      status: 'resolved',
      finalStatus: input.decision,
      resolvedAt: Date.now(),
    }
  }
}

async function createNoDbKernel(options?: {
  readonly onDatabaseReloadRequested?: () => Promise<void>
}): Promise<{
  readonly rootDir: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly cookiePair: string
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  activeCleanups.push(() =>
    rm(rootDir, {
      recursive: true,
      force: true,
      maxRetries: RM_MAX_RETRIES,
      retryDelay: RM_RETRY_DELAY_MS,
    }),
  )
  const configPath = path.join(rootDir, 'elysia.config.json')
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        database: { dialect: 'sqlite', url: 'file:./data/initial.db' },
        webui: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: DEFAULT_CONFIG_PORT,
          auth: { mode: 'both' },
        },
        entries: [],
      },
      null,
      2,
    ),
    'utf8',
  )

  const kernel = createKernel({
    rootDir,
    configPath,
    logDestination: { write: () => undefined },
  })
  activeCleanups.push(async () => {
    if (!kernel.isShuttingDown()) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  })
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      redactor: kernel.redactor,
      onDatabaseReloadRequested: options?.onDatabaseReloadRequested,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
      rootDir,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      logBuffer: kernel.logBuffer,
      redactor: kernel.redactor,
      ws: { heartbeatMs: WS_HEARTBEAT_MS },
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const baseUrl = webui.baseUrl
  const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
  if (baseUrl === null || bootstrapToken === null) {
    throw new Error('Expected WebuiServiceImpl to start cleanly without DB')
  }

  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: bootstrapToken }),
  })
  const cookiePair = (loginResponse.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

  return { rootDir, kernel, webui, baseUrl, cookiePair }
}

async function openAuthenticatedWebSocket(
  baseUrl: string,
  cookiePair: string,
  onClose?: () => void,
): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace('http://', 'ws://')}/api/ws`
  const ws = new WebSocket(wsUrl, { headers: { Cookie: cookiePair, Origin: baseUrl } })
  if (onClose !== undefined) {
    ws.on('close', onClose)
  }
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

async function callRpc(
  baseUrl: string,
  cookiePair: string,
  rpcPath: string,
  body: unknown = {},
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/api/rpc/${rpcPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      Origin: baseUrl,
    },
    body: JSON.stringify(body),
  })
  const json = (await response.json()) as Record<string, unknown>
  return { status: response.status, json }
}

describe('Control Plane Zero-DB Resilience, L1 Reload Stability & Optional Probes', () => {
  it('starts cleanly without ctx.db: diagnostics and config editing work while explorer.* degrades with 503', async () => {
    const { kernel, baseUrl, cookiePair } = await createNoDbKernel()

    // Emit a diagnostic log entry into the DB-free kernel ring buffer.
    kernel.root.logger('bootstrap').warn('P3 database offline; running in control-plane safe mode')

    // 451 spec: anonymous /healthz returns liveness only (zero internal details).
    const healthzResponse = await fetch(`${baseUrl}/healthz`)
    expect(healthzResponse.status).toBe(HTTP_STATUS_OK)
    const healthzBody = (await healthzResponse.json()) as Readonly<Record<string, unknown>>
    expect(healthzBody).toEqual({ status: 'ok' })

    // 451 spec: /readyz returns 200 on degraded by default (avoiding LB eviction of control plane),
    // 503 only on ?strict=1, and full module details only when authenticated (observer+).
    const anonReadyzResponse = await fetch(`${baseUrl}/readyz`)
    expect(anonReadyzResponse.status).toBe(HTTP_STATUS_OK)
    const anonReadyz = (await anonReadyzResponse.json()) as Readonly<Record<string, unknown>>
    expect(anonReadyz.status).toBe('degraded')
    expect(typeof anonReadyz.degradedModulesCount).toBe('number')
    expect(anonReadyz).not.toHaveProperty('services')
    expect(anonReadyz).not.toHaveProperty('fibers')

    const strictReadyzResponse = await fetch(`${baseUrl}/readyz?strict=1`)
    expect(strictReadyzResponse.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)

    const authedReadyzResponse = await fetch(`${baseUrl}/readyz`, {
      headers: { Cookie: cookiePair },
    })
    expect(authedReadyzResponse.status).toBe(HTTP_STATUS_OK)
    const authedReadyz = (await authedReadyzResponse.json()) as ControlPlaneHealthSnapshot
    expect(authedReadyz.status).toBe('degraded')
    expect(authedReadyz.services.webui).toBe('active')
    expect(authedReadyz.services.db).toBe('unavailable')

    // Manifest accurately declares explorer.* unavailable with missingServices: ['db'].
    const manifestResponse = await fetch(`${baseUrl}/api/manifest`, {
      headers: { Cookie: cookiePair },
    })
    expect(manifestResponse.status).toBe(HTTP_STATUS_OK)
    const manifest = (await manifestResponse.json()) as RpcManifest
    const explorerTablesEntry = manifest.methods.find(
      (entry) => entry.namespace === 'explorer' && entry.method === 'tables',
    )
    expect(explorerTablesEntry?.available).toBe(false)
    expect(explorerTablesEntry?.missingServices).toEqual(['db'])

    // explorer.* returns HTTP 503 KERNEL_SERVICE_UNAVAILABLE (retryable: true).
    const tablesResponse = await callRpc(baseUrl, cookiePair, 'explorer/tables')
    expect(tablesResponse.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    expect(
      (tablesResponse.json.error as { readonly code: string; readonly retryable: boolean }).code,
    ).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)
    expect((tablesResponse.json.error as { readonly retryable: boolean }).retryable).toBe(true)

    const sessionsResponse = await callRpc(baseUrl, cookiePair, 'agent/listSessions')
    expect(sessionsResponse.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)

    // Diagnostics logs & plugins work with zero DB.
    const logsResponse = await callRpc(baseUrl, cookiePair, 'diagnostics/logs', {
      keyword: 'control-plane safe mode',
    })
    expect(logsResponse.status).toBe(HTTP_STATUS_OK)
    expect(
      (logsResponse.json.result as { readonly items: readonly unknown[] }).items.length,
    ).toBeGreaterThanOrEqual(1)

    const pluginsResponse = await callRpc(baseUrl, cookiePair, 'diagnostics/plugins')
    expect(pluginsResponse.status).toBe(HTTP_STATUS_OK)

    // Config patch works without DB and enforces optimistic concurrency (409 CONFIG_CONFLICT).
    const patchOk = await callRpc(baseUrl, cookiePair, 'config/patch', {
      expectedRev: 1,
      summary: 'Update default locale while DB is offline',
      edits: [{ path: ['runtime', 'defaultLocale'], value: 'en-US' }],
    })
    expect(patchOk.status).toBe(HTTP_STATUS_OK)

    const patchConflict = await callRpc(baseUrl, cookiePair, 'config/patch', {
      expectedRev: 1,
      summary: 'Stale revision edit',
      edits: [{ path: ['runtime', 'defaultLocale'], value: 'ja-JP' }],
      allowThreeWayMerge: false,
    })
    expect(patchConflict.status).toBe(HTTP_STATUS_CONFLICT)
    expect((patchConflict.json.error as { readonly code: string }).code).toBe('CONFIG_CONFLICT')

    // config.revisions degrades gracefully to local rolling backup files.
    const revisionsResponse = await callRpc(baseUrl, cookiePair, 'config/revisions')
    expect(revisionsResponse.status).toBe(HTTP_STATUS_OK)
    expect(
      (
        revisionsResponse.json.result as {
          readonly source: string
          readonly isDbAvailable: boolean
        }
      ).source,
    ).toBe('backup')
    expect(
      (revisionsResponse.json.result as { readonly isDbAvailable: boolean }).isDbAvailable,
    ).toBe(false)
  })

  it('keeps all active WS connections open with zero disconnects during L1 database.url reload', async () => {
    let currentDbFiber: FiberHandle | null = null
    let kernelRef: KernelHandle | null = null
    let releaseReloadGate!: () => void
    const reloadGate = new Promise<void>((resolve) => {
      releaseReloadGate = resolve
    })
    let notifyDbDisposed!: () => void
    const dbDisposedPromise = new Promise<void>((resolve) => {
      notifyDbDisposed = resolve
    })

    const { kernel, baseUrl, cookiePair } = await createNoDbKernel({
      onDatabaseReloadRequested: async () => {
        if (currentDbFiber !== null) {
          await currentDbFiber.dispose()
          currentDbFiber = null
        }
        notifyDbDisposed()
        await reloadGate
        if (kernelRef !== null && !kernelRef.isShuttingDown()) {
          currentDbFiber = kernelRef.mountRootChild(
            RootChildGroup.DATABASE,
            MockReloadableDbService,
            {
              sessionRows: [
                {
                  id: 'ses_reloaded',
                  conversation_key: 'onebot:group:10086',
                  platform: 'onebot',
                  bot_id: 'bot_1',
                  channel_id: '10086',
                  thread_id: null,
                  owner_user_id: 'usr_1',
                  model_id: 'anthropic/claude-sonnet-4-5',
                  status: 'idle',
                  last_seq: 3,
                  created_at: 100,
                  updated_at: 200,
                },
              ],
            },
          )
          await Promise.resolve(currentDbFiber)
        }
      },
    })
    kernelRef = kernel

    // Mount initial DB fiber.
    currentDbFiber = kernel.mountRootChild(RootChildGroup.DATABASE, MockReloadableDbService, {
      sessionRows: [],
    })
    await Promise.resolve(currentDbFiber)
    expect((await callRpc(baseUrl, cookiePair, 'explorer/tables')).status).toBe(HTTP_STATUS_OK)

    // Connect 3 live WS clients and track close events + config.patch frames.
    const closeCounts = new Array<number>(CONCURRENT_WS_CLIENT_COUNT).fill(0)
    const configPatchPromises: Array<Promise<WsServerFrame>> = []
    const sockets: WebSocket[] = []

    for (let index = 0; index < CONCURRENT_WS_CLIENT_COUNT; index += 1) {
      const ws = await openAuthenticatedWebSocket(baseUrl, cookiePair, () => {
        closeCounts[index] = (closeCounts[index] ?? 0) + 1
      })
      sockets.push(ws)
      ws.send(JSON.stringify({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS }))

      configPatchPromises.push(
        new Promise<WsServerFrame>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Timed out waiting for config.patch')),
            FRAME_WAIT_TIMEOUT_MS,
          )
          ws.on('message', (raw) => {
            const frame = JSON.parse(raw.toString('utf8')) as WsServerFrame
            if (frame.type === 'event' && frame.topic === WsTopic.CONFIG_PATCH) {
              clearTimeout(timer)
              resolve(frame)
            }
          })
        }),
      )
    }

    // Trigger L1 database.url change -> old DB disposes while WebUI stays up.
    const patchPromise = callRpc(baseUrl, cookiePair, 'config/patch', {
      expectedRev: 1,
      summary: 'Switch SQLite database.url (L1 reload)',
      edits: [{ path: ['database', 'url'], value: 'file:./data/switched.db' }],
    })

    await dbDisposedPromise

    // Mid-reload while DB is absent: explorer.tables returns 503, diagnostics stays 200, WS 0 closes!
    const midReloadExplorer = await callRpc(baseUrl, cookiePair, 'explorer/tables')
    expect(midReloadExplorer.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    const midReloadHealth = await fetch(`${baseUrl}/healthz`)
    expect(midReloadHealth.status).toBe(HTTP_STATUS_OK)
    expect(closeCounts).toEqual([0, 0, 0])

    // Complete DB remount and verify patch finishes + all 3 WS clients received config.patch with 0 closes!
    releaseReloadGate()
    const patchOutcome = await patchPromise
    expect(patchOutcome.status).toBe(HTTP_STATUS_OK)
    await Promise.all(configPatchPromises)
    expect(closeCounts).toEqual([0, 0, 0])

    // Post-reload agent/listSessions reads the newly mounted DB cleanly.
    const postReloadSessions = await callRpc(baseUrl, cookiePair, 'agent/listSessions')
    expect(postReloadSessions.status).toBe(HTTP_STATUS_OK)
    const sessionItems = (
      postReloadSessions.json.result as { readonly items: readonly { readonly id: string }[] }
    ).items
    expect(sessionItems.map((item) => item.id)).toEqual(['ses_reloaded'])

    for (const ws of sockets) {
      ws.close()
    }
  })

  it('soft-probes filters.explain and approvals.*, and isolates MCP App static assets with strict CSP', async () => {
    const { rootDir, kernel, webui, baseUrl, cookiePair } = await createNoDbKernel()

    // Before filters/agent mount -> 503 KERNEL_SERVICE_UNAVAILABLE.
    expect(
      (
        await callRpc(baseUrl, cookiePair, 'filters/explain', {
          ast: { op: 'eq', field: 'guildId', value: '10086' },
          input: {},
        })
      ).status,
    ).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
    expect((await callRpc(baseUrl, cookiePair, 'approvals/list')).status).toBe(
      HTTP_STATUS_SERVICE_UNAVAILABLE,
    )

    // Mount optional duck-typed filters and agent services.
    await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockFilterService))
    await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockAgentService))

    const explainResponse = await callRpc(baseUrl, cookiePair, 'filters/explain', {
      ast: { op: 'eq', field: 'guildId', value: '10086' },
      input: { isDirect: true },
    })
    expect(explainResponse.status).toBe(HTTP_STATUS_OK)
    expect((explainResponse.json.result as { readonly matched: boolean }).matched).toBe(false)

    const approvalsResponse = await callRpc(baseUrl, cookiePair, 'approvals/list')
    expect(approvalsResponse.status).toBe(HTTP_STATUS_OK)
    const approvalItems = (
      approvalsResponse.json.result as {
        readonly items: readonly Readonly<Record<string, unknown>>[]
      }
    ).items
    expect(approvalItems).toHaveLength(2)
    expect(approvalItems[0]).toMatchObject({
      id: 'apr_001',
      status: 'pending',
      resolvedByUserId: null,
      resolvedAt: null,
      justification: MOCK_APPROVAL_JUSTIFICATION,
    })
    expect(approvalItems[1]).toMatchObject({
      id: 'apr_002',
      status: 'pending',
      resolvedByUserId: null,
      resolvedAt: null,
    })
    expect(approvalItems[1]).not.toHaveProperty('justification')

    // Requesting historical statuses without DB fails closed with 503 KERNEL_SERVICE_UNAVAILABLE.
    const historicalNoDbResponse = await callRpc(baseUrl, cookiePair, 'approvals/list', {
      status: 'approved',
    })
    expect(historicalNoDbResponse.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)

    const resolveResponse = await callRpc(baseUrl, cookiePair, 'approvals/resolve', {
      approvalId: 'apr_001',
      decision: 'approved',
    })
    expect(resolveResponse.status).toBe(HTTP_STATUS_OK)
    expect(resolveResponse.json.result).toMatchObject({
      approvalId: 'apr_001',
      status: 'approved',
    })

    // Re-resolving an already resolved ticket returns 409 APPROVAL_CONFLICT (never 500).
    const duplicateResolveResponse = await callRpc(baseUrl, cookiePair, 'approvals/resolve', {
      approvalId: 'apr_001',
      decision: 'rejected',
    })
    expect(duplicateResolveResponse.status).toBe(HTTP_STATUS_CONFLICT)
    expect(duplicateResolveResponse.json.error).toMatchObject({
      code: APPROVAL_CONFLICT_ERROR_CODE,
      details: { approvalId: 'apr_001', finalStatus: 'approved' },
    })

    // Verify agent.submitMessage matches real CreateAgentSessionInput & PrincipalRef contracts.
    const submitResponse = await callRpc(baseUrl, cookiePair, 'agent/submitMessage', {
      text: 'Hello from WebUI console',
    })
    expect(submitResponse.status).toBe(HTTP_STATUS_OK)
    const mockAgent = kernel.root.get('agent', true) as MockAgentService
    expect(mockAgent.createdSessions[0]).toMatchObject({
      platform: 'webui',
      botId: 'control-plane',
      channelId: 'console',
    })
    expect(mockAgent.createdSessions[0]).not.toHaveProperty('route')
    expect(mockAgent.submittedTurns[0]).toMatchObject({
      sessionId: 'ses_console_01',
      principal: { role: 'owner', isAdmin: true },
    })
    expect(
      mockAgent.submittedTurns[0]?.principal as Readonly<Record<string, unknown>>,
    ).not.toHaveProperty('level')

    const threadResponse = await callRpc(baseUrl, cookiePair, 'agent/getThread', {
      sessionId: 'ses_console_01',
    })
    expect(threadResponse.status).toBe(HTTP_STATUS_OK)

    // Verify WS baseline populates real pendingApprovals from soft-probed ctx.agent.
    const ws = await openAuthenticatedWebSocket(baseUrl, cookiePair)
    const baselinePromise = new Promise<WsServerFrame>((resolve, reject) => {
      ws.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8')) as WsServerFrame))
      ws.once('error', reject)
    })
    ws.send(JSON.stringify({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS }))
    const baselineMessage = await baselinePromise
    expect(baselineMessage.type).toBe('baseline')
    if (baselineMessage.type === 'baseline') {
      expect(baselineMessage.baseline.pendingApprovals).toHaveLength(1)
      expect(baselineMessage.baseline.pendingApprovals[0]).toMatchObject({
        id: 'apr_002',
        status: 'pending',
        resolvedByUserId: null,
        resolvedAt: null,
      })
    }
    ws.close()

    // Register multiple MCP Apps under the same pluginId and verify unloading one preserves the other.
    const appAssetDir = path.join(rootDir, 'mcp-app-assets')
    const secondAssetDir = path.join(rootDir, 'mcp-app-assets-2')
    await mkdir(appAssetDir, { recursive: true })
    await mkdir(secondAssetDir, { recursive: true })
    await writeFile(
      path.join(appAssetDir, 'index.html'),
      '<html><body>MCP App 1</body></html>',
      'utf8',
    )
    await writeFile(
      path.join(secondAssetDir, 'viewer2.html'),
      '<html><body>MCP App 2</body></html>',
      'utf8',
    )
    await writeFile(path.join(rootDir, 'secret-outside.txt'), 'TOP-SECRET', 'utf8')

    const disposeFirstApp = webui.registerMcpApp({
      pluginId: 'demo-mcp',
      appId: 'viewer-1',
      title: 'Demo Viewer 1',
      assetDir: appAssetDir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'hash-v1',
    })
    webui.registerMcpApp({
      pluginId: 'demo-mcp',
      appId: 'viewer-2',
      title: 'Demo Viewer 2',
      assetDir: secondAssetDir,
      entryHtml: 'viewer2.html',
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'hash-v2',
    })

    const assetResponse = await fetch(`${baseUrl}/apps/demo-mcp/index.html`)
    expect(assetResponse.status).toBe(HTTP_STATUS_OK)
    expect(assetResponse.headers.get('access-control-allow-origin')).toBe('*')
    expect(assetResponse.headers.get('access-control-allow-credentials')).toBeNull()
    expect(assetResponse.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(await assetResponse.text()).toContain('MCP App 1')

    disposeFirstApp()
    const secondAppResponse = await fetch(`${baseUrl}/apps/demo-mcp/viewer2.html`)
    expect(secondAppResponse.status).toBe(HTTP_STATUS_OK)
    expect(await secondAppResponse.text()).toContain('MCP App 2')

    // Encoded directory traversal outside assetDir must be blocked without leaking outside files.
    const dotSegmentEscapeResponse = await fetch(
      `${baseUrl}/apps/demo-mcp/%2e%2e/secret-outside.txt`,
    )
    expect([HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND]).toContain(
      dotSegmentEscapeResponse.status,
    )
    expect(await dotSegmentEscapeResponse.text()).not.toContain('TOP-SECRET')

    const backslashEscapeResponse = await fetch(`${baseUrl}/apps/demo-mcp/..%5csecret-outside.txt`)
    expect(backslashEscapeResponse.status).toBe(HTTP_STATUS_FORBIDDEN)
    expect(await backslashEscapeResponse.text()).not.toContain('TOP-SECRET')

    // Register a deterministic UI slot and verify manifest exposure + cleanup.
    const disposeSlot = webui.registerSlot({
      pluginId: 'demo-mcp',
      slotId: 'panel',
      targetSlot: 'dashboard.widgets',
      title: 'Demo Panel',
      assetHash: 'hash-v1',
      kind: 'mcp-app',
      mcpAppId: 'viewer',
    })
    expect(webui.getManifest('owner').slots).toHaveLength(1)
    disposeSlot()
    expect(webui.getManifest('owner').slots).toHaveLength(0)

    // Verify secrets write/delete and config.validate work without DB.
    const setSecretResponse = await callRpc(baseUrl, cookiePair, 'secrets/setKey', {
      key: 'demo.token',
      value: 'tok-secret-value-999',
    })
    expect(setSecretResponse.status).toBe(HTTP_STATUS_OK)
    expect(JSON.stringify(setSecretResponse.json)).not.toContain('tok-secret-value-999')

    const deleteSecretResponse = await callRpc(baseUrl, cookiePair, 'secrets/deleteKey', {
      key: 'demo.token',
    })
    expect(deleteSecretResponse.status).toBe(HTTP_STATUS_OK)
    expect((deleteSecretResponse.json.result as { readonly isDeleted: boolean }).isDeleted).toBe(
      true,
    )

    const validateResponse = await callRpc(baseUrl, cookiePair, 'config/validate', {
      rawJsonc: '{ "schemaVersion": 1 }',
    })
    expect(validateResponse.status).toBe(HTTP_STATUS_OK)
    expect((validateResponse.json.result as { readonly ok: boolean }).ok).toBe(true)
  })

  it('falls back to read-only optional ctx.db queries for approvals/list when ctx.agent is offline', async () => {
    const { kernel, baseUrl, cookiePair } = await createNoDbKernel()
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.DATABASE, MockReloadableDbService, {
        approvalRows: SAMPLE_DB_APPROVAL_ROWS,
      }),
    )

    const approvedResponse = await callRpc(baseUrl, cookiePair, 'approvals/list', {
      status: 'approved',
    })
    expect(approvedResponse.status).toBe(HTTP_STATUS_OK)
    const approvedItems = (
      approvedResponse.json.result as {
        readonly items: readonly Readonly<Record<string, unknown>>[]
      }
    ).items
    expect(approvedItems).toHaveLength(1)
    expect(approvedItems[0]).toMatchObject({
      id: 'apr_hist_01',
      status: 'approved',
      resolvedByUserId: 'webui:owner',
      resolvedAt: 1_500,
    })

    const pendingResponse = await callRpc(baseUrl, cookiePair, 'approvals/list', {
      status: 'pending',
    })
    expect(pendingResponse.status).toBe(HTTP_STATUS_OK)
    const pendingItems = (
      pendingResponse.json.result as {
        readonly items: readonly Readonly<Record<string, unknown>>[]
      }
    ).items
    expect(pendingItems).toHaveLength(1)
    expect(pendingItems[0]?.id).toBe('apr_pend_01')
  })

  it('R3-N10: uses shared calibrated kernel linear regex analyzer in offline filters/validate', async () => {
    const { baseUrl, cookiePair } = await createNoDbKernel()

    const emailResponse = await callRpc(baseUrl, cookiePair, 'filters/validate', {
      ast: { op: 'regex', field: 'text', pattern: '^[\\w.-]+@[\\w.-]+\\.\\w+$', flags: 'i' },
    })
    expect(emailResponse.status).toBe(HTTP_STATUS_OK)
    expect((emailResponse.json.result as { readonly valid: boolean }).valid).toBe(true)

    const semverResponse = await callRpc(baseUrl, cookiePair, 'filters/validate', {
      ast: { op: 'regex', field: 'text', pattern: '^v?\\d+\\.\\d+\\.\\d+$', flags: '' },
    })
    expect(semverResponse.status).toBe(HTTP_STATUS_OK)
    expect((semverResponse.json.result as { readonly valid: boolean }).valid).toBe(true)

    const redosResponse = await callRpc(baseUrl, cookiePair, 'filters/validate', {
      ast: { op: 'regex', field: 'text', pattern: '(a+)+$', flags: '' },
    })
    expect(redosResponse.status).toBe(HTTP_STATUS_OK)
    expect((redosResponse.json.result as { readonly valid: boolean }).valid).toBe(false)
  })
})
