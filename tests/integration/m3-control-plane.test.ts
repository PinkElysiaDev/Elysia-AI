import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ExitCode,
  formatCliHelp,
  parseWorkerArgs,
  runCli,
  runConfigValidateCommand,
  startWorkerBootstrap,
  type WorkerRuntimeHandle,
} from '@elysia-ai/cli'
import { createSqliteConnection } from '@elysia-ai/database'
import { KernelErrorCode, LogLevel, type ShutdownReport } from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import {
  type ControlPlaneConfigPatchResult,
  type ControlPlaneHealthSnapshot,
  type ControlPlaneMaskedConfigSnapshot,
  type DiagnosticsLogsOutput,
  type ExplorerTablesOutput,
  type FilterExplainResponse,
  type RpcResponse,
  WEBUI_SESSION_COOKIE_NAME,
  WebuiErrorCode,
  WebuiRole,
  type WebuiService,
  type WsClientFrame,
  type WsServerFrame,
  WsTopic,
} from '@elysia-ai/webui'
import { afterEach, describe, expect, it } from 'vitest'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '../..')
const STARTER_DIR = path.join(REPO_ROOT, 'apps', 'starter')
const STARTER_CONFIG_PATH = path.join(STARTER_DIR, 'elysia.config.json')
const STARTER_README_PATH = path.join(STARTER_DIR, 'README.md')
const STARTER_GITIGNORE_PATH = path.join(STARTER_DIR, '.gitignore')
const STARTER_GREETING_SKILL_PATH = path.join(STARTER_DIR, 'skills', 'greeting', 'SKILL.md')

const CONFIG_FILENAME = 'elysia.config.json'
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const DEFAULT_CONFIG_PORT = 5140
const CUSTOM_CLI_PORT = 5141
const OUT_OF_RANGE_PORT_ARG = '99999'
const EVENT_WAIT_TIMEOUT_MS = 5_000
const WS_CLOSE_TIMEOUT_MS = 3_000
const JSON_INDENT_SPACES = 2
const EXPECTED_CORE_TABLE_COUNT = 12
const HTTP_STATUS_OK = 200
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const MASKED_SECRET_PLACEHOLDER = '***'
const TEST_ADMIN_TOKEN = 'm3-e2e-owner-secret-token-2026'
const TEST_OBSERVER_TOKEN_NAME = 'readonly-observer-token'
const BLOCKED_PARENT_FILE_NAME = 'blocked-db-parent'
const SWITCHED_SQLITE_REL_URL = 'file:./data/switched-v2.db'
const RECOVERED_SQLITE_REL_URL = 'file:./data/recovered.db'
const DEFAULT_SQLITE_REL_URL = 'file:./data/initial.db'
const OVERLAY_PUBLIC_PATH = '/overlay'
const OVERLAY_PLUGIN_ID = 'live-studio'
const OVERLAY_CUSTOM_HEADER = 'x-overlay-token'
const OVERLAY_CUSTOM_TOKEN = 'overlay-readonly-view-token'
const OVERLAY_BENIGN_COOKIE = 'viewer_pref=compact'
const LIST_USER_TABLES_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
const DEFAULT_SUBSCRIBED_TOPICS: readonly WsTopic[] = [
  WsTopic.CONFIG_PATCH,
  WsTopic.PLUGIN_DELTA,
  WsTopic.LOG_TAIL,
]
const CORE_TABLE_NAMES: readonly string[] = [
  'schema_migrations',
  'users',
  'identities',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'agent_memories',
  'config_revisions',
]
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface NodeWebSocketInit {
  readonly headers: Readonly<Record<string, string>>
}

type NodeWebSocketConstructor = new (url: string, init: NodeWebSocketInit) => WebSocket

interface WsFrameWaiter {
  readonly predicate: (frame: WsServerFrame) => boolean
  readonly resolve: (frame: WsServerFrame) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface LiveWsClient {
  readonly frames: readonly WsServerFrame[]
  readonly closeCount: number
  waitForFrame<TFrame extends WsServerFrame = WsServerFrame>(
    predicate: (frame: WsServerFrame) => boolean,
    timeoutMs?: number,
  ): Promise<TFrame>
  close(): Promise<void>
}

interface ManagedRuntimeEntry {
  readonly runtime: WorkerRuntimeHandle
  shutdown(): Promise<ShutdownReport | undefined>
}

const activeWsClients: LiveWsClient[] = []
const activeRuntimes: ManagedRuntimeEntry[] = []
const createdWorkspaces: TempWorkspace[] = []

afterEach(async () => {
  while (activeWsClients.length > 0) {
    const client = activeWsClients.pop()
    if (client !== undefined) await client.close()
  }
  while (activeRuntimes.length > 0) {
    const entry = activeRuntimes.pop()
    if (entry !== undefined) await entry.shutdown()
  }
  while (createdWorkspaces.length > 0) {
    const workspace = createdWorkspaces.pop()
    if (workspace !== undefined) await workspace.cleanup()
  }
})

function buildConfigJson(options?: {
  readonly databaseUrl?: string
  readonly isWebuiEnabled?: boolean
}): string {
  const payload = {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia', '爱莉'],
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'info', file: { enabled: false } },
    },
    database: {
      dialect: 'sqlite',
      url: options?.databaseUrl ?? DEFAULT_SQLITE_REL_URL,
    },
    webui: {
      enabled: options?.isWebuiEnabled ?? true,
      host: '127.0.0.1',
      port: DEFAULT_CONFIG_PORT,
      auth: {
        mode: 'token',
        adminToken: TEST_ADMIN_TOKEN,
      },
    },
    entries: [],
  }
  return `${JSON.stringify(payload, null, JSON_INDENT_SPACES)}\n`
}

async function createManagedWorkspace(options?: {
  readonly databaseUrl?: string
  readonly isWebuiEnabled?: boolean
  readonly extraFiles?: Readonly<Record<string, string>>
}): Promise<TempWorkspace> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-m3-control-plane-',
    files: {
      [CONFIG_FILENAME]: buildConfigJson({
        databaseUrl: options?.databaseUrl,
        isWebuiEnabled: options?.isWebuiEnabled,
      }),
      ...(options?.extraFiles ?? {}),
    },
  })
  createdWorkspaces.push(workspace)
  return workspace
}

async function bootManagedWorker(
  workspace: TempWorkspace,
  options?: { readonly isSafeMode?: boolean; readonly isWebuiEnabled?: boolean },
): Promise<WorkerRuntimeHandle> {
  const runtime = await startWorkerBootstrap({
    configPath: workspace.resolvePath(CONFIG_FILENAME),
    webuiPort: EPHEMERAL_PORT,
    isWebuiEnabled: options?.isWebuiEnabled,
    isSafeMode: options?.isSafeMode ?? false,
    auditGraceMs: ZERO_GRACE_MS,
    logLevel: LogLevel.INFO,
    logDestination: SILENT_LOG_DESTINATION,
  })
  activeRuntimes.push({
    runtime,
    async shutdown() {
      if (runtime.kernel.isShuttingDown()) return undefined
      return runtime.shutdown()
    },
  })
  return runtime
}

function extractSessionCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie')
  if (setCookie === null) {
    throw new Error('Expected Set-Cookie header on successful login response')
  }
  const [cookiePair] = setCookie.split(';')
  if (cookiePair === undefined || !cookiePair.startsWith(`${WEBUI_SESSION_COOKIE_NAME}=`)) {
    throw new Error(`Unexpected Set-Cookie header: ${setCookie}`)
  }
  return cookiePair
}

async function loginForSessionCookie(
  baseUrl: string,
  credentials:
    | { readonly token: string }
    | { readonly username: string; readonly password: string },
): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify(credentials),
  })
  expect(response.status).toBe(HTTP_STATUS_OK)
  return extractSessionCookie(response)
}

async function callRpc<TResult>(
  baseUrl: string,
  cookieHeader: string,
  namespace: string,
  method: string,
  body: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly payload: RpcResponse<TResult> }> {
  const response = await fetch(`${baseUrl}/api/rpc/${namespace}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
      Origin: baseUrl,
    },
    body: JSON.stringify(body),
  })
  const payload = (await response.json()) as RpcResponse<TResult>
  return { status: response.status, payload }
}

function requireRpcResult<TResult>(response: {
  readonly status: number
  readonly payload: RpcResponse<TResult>
}): TResult {
  expect(response.status).toBe(HTTP_STATUS_OK)
  expect(response.payload.ok).toBe(true)
  if (!response.payload.ok) {
    throw new Error(`Expected successful RPC response, received ${response.payload.error.code}`)
  }
  return response.payload.result
}

function requireActiveWebuiUrl(runtime: WorkerRuntimeHandle): string {
  const baseUrl = runtime.webui?.baseUrl
  if (baseUrl === null || baseUrl === undefined) {
    throw new Error('Expected P2 WebuiServiceImpl to be mounted and listening')
  }
  return baseUrl
}

function settleWaitersWithFrame(waiters: WsFrameWaiter[], frame: WsServerFrame): void {
  for (let index = waiters.length - 1; index >= 0; index -= 1) {
    const waiter = waiters[index]
    if (waiter === undefined || !waiter.predicate(frame)) continue
    waiters.splice(index, 1)
    clearTimeout(waiter.timer)
    waiter.resolve(frame)
  }
}

function rejectAllWaiters(waiters: WsFrameWaiter[], reason: Error): void {
  while (waiters.length > 0) {
    const waiter = waiters.pop()
    if (waiter === undefined) continue
    clearTimeout(waiter.timer)
    waiter.reject(reason)
  }
}

function openAuthenticatedWebSocket(baseUrl: string, cookieHeader: string): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/ws`
  const WsCtor = globalThis.WebSocket as unknown as NodeWebSocketConstructor
  const socket = new WsCtor(wsUrl, {
    headers: { Cookie: cookieHeader, Origin: baseUrl },
  })
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error(`Timed out opening WebSocket to ${wsUrl}`))
    }, EVENT_WAIT_TIMEOUT_MS)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`WebSocket connection failed for ${wsUrl}`))
    })
  })
}

function waitForSocketClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), WS_CLOSE_TIMEOUT_MS)
    socket.addEventListener(
      'close',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    socket.close()
  })
}

function createFrameWaiter<TFrame extends WsServerFrame>(
  receivedFrames: readonly WsServerFrame[],
  waiters: WsFrameWaiter[],
  predicate: (frame: WsServerFrame) => boolean,
  timeoutMs: number,
): Promise<TFrame> {
  const existing = receivedFrames.find(predicate)
  if (existing !== undefined) return Promise.resolve(existing as TFrame)
  return new Promise<TFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waiters.findIndex((item) => item.timer === timer)
      if (idx >= 0) waiters.splice(idx, 1)
      reject(new Error(`Timed out after ${String(timeoutMs)}ms waiting for WS frame`))
    }, timeoutMs)
    waiters.push({
      predicate,
      resolve: (frame) => resolve(frame as TFrame),
      reject,
      timer,
    })
  })
}

async function connectControlPlaneWs(
  baseUrl: string,
  cookieHeader: string,
  options?: {
    readonly lastSeq?: number | null
    readonly serverEpoch?: string
    readonly topics?: readonly WsTopic[]
  },
): Promise<LiveWsClient> {
  const socket = await openAuthenticatedWebSocket(baseUrl, cookieHeader)
  const receivedFrames: WsServerFrame[] = []
  const waiters: WsFrameWaiter[] = []
  let closeCount = 0

  socket.addEventListener('message', (event) => {
    const parsed = JSON.parse(String(event.data)) as WsServerFrame
    receivedFrames.push(parsed)
    settleWaitersWithFrame(waiters, parsed)
  })
  socket.addEventListener('close', () => {
    closeCount += 1
    rejectAllWaiters(waiters, new Error('WebSocket closed before matching frame arrived'))
  })

  const helloFrame: WsClientFrame = {
    type: 'hello',
    lastSeq: options?.lastSeq ?? null,
    ...(options?.serverEpoch !== undefined ? { serverEpoch: options.serverEpoch } : {}),
    topics: options?.topics ?? DEFAULT_SUBSCRIBED_TOPICS,
  }
  socket.send(JSON.stringify(helloFrame))

  const client: LiveWsClient = {
    get frames() {
      return receivedFrames
    },
    get closeCount() {
      return closeCount
    },
    waitForFrame<TFrame extends WsServerFrame = WsServerFrame>(
      predicate: (frame: WsServerFrame) => boolean,
      timeoutMs: number = EVENT_WAIT_TIMEOUT_MS,
    ): Promise<TFrame> {
      return createFrameWaiter<TFrame>(receivedFrames, waiters, predicate, timeoutMs)
    },
    close: () => waitForSocketClose(socket),
  }
  activeWsClients.push(client)
  return client
}

async function listSqliteUserTables(dbFilePath: string): Promise<readonly string[]> {
  const handle = createSqliteConnection({
    filename: dbFilePath,
    isReadonly: true,
    shouldCreateParentDir: false,
  })
  try {
    const rows = handle.raw.prepare(LIST_USER_TABLES_SQL).all() as readonly {
      readonly name: string
    }[]
    return rows.map((row) => row.name)
  } finally {
    await handle.close()
  }
}

function isConfigPatchEventForRev(frame: WsServerFrame, expectedRev: number): boolean {
  if (frame.type !== 'event' || frame.topic !== WsTopic.CONFIG_PATCH) return false
  return (
    typeof frame.payload === 'object' &&
    frame.payload !== null &&
    Reflect.get(frame.payload, 'rev') === expectedRev
  )
}

function requireEventSeq(frame: WsServerFrame): number {
  if (frame.type !== 'event') {
    throw new Error(`Expected event frame, received ${frame.type}`)
  }
  return frame.seq
}

async function patchConfigAndAwaitWsSeq(
  baseUrl: string,
  cookieHeader: string,
  wsClient: LiveWsClient,
  input: {
    readonly expectedRev: number
    readonly summary: string
    readonly edits: readonly {
      readonly path: readonly (string | number)[]
      readonly value: unknown
    }[]
  },
): Promise<{ readonly patchData: ControlPlaneConfigPatchResult; readonly eventSeq: number }> {
  const response = await callRpc<ControlPlaneConfigPatchResult>(
    baseUrl,
    cookieHeader,
    'config',
    'patch',
    input,
  )
  const patchData = requireRpcResult(response)
  const eventFrame = await wsClient.waitForFrame((frame) =>
    isConfigPatchEventForRev(frame, patchData.rev),
  )
  return { patchData, eventSeq: requireEventSeq(eventFrame) }
}

async function assertSqliteCoreTablesMigrated(dbFilePath: string): Promise<void> {
  const migratedTables = await listSqliteUserTables(dbFilePath)
  expect(migratedTables).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
  for (const tableName of CORE_TABLE_NAMES) {
    expect(migratedTables).toContain(tableName)
  }
}

async function assertDegradedSafeModeEndpoints(
  baseUrl: string,
  ownerCookie: string,
): Promise<void> {
  const healthzResp = await fetch(`${baseUrl}/healthz`)
  expect(healthzResp.status).toBe(HTTP_STATUS_OK)
  const healthzJson = (await healthzResp.json()) as Readonly<Record<string, unknown>>
  expect(healthzJson).toEqual({ status: 'ok' })

  const anonReadyzResp = await fetch(`${baseUrl}/readyz`)
  expect(anonReadyzResp.status).toBe(HTTP_STATUS_OK)
  const anonReadyzJson = (await anonReadyzResp.json()) as Readonly<Record<string, unknown>>
  expect(anonReadyzJson.status).toBe('degraded')
  expect(anonReadyzJson).not.toHaveProperty('services')

  const strictReadyzResp = await fetch(`${baseUrl}/readyz?strict=1`)
  expect(strictReadyzResp.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)

  const authedReadyzResp = await fetch(`${baseUrl}/readyz`, {
    headers: { Cookie: ownerCookie },
  })
  expect(authedReadyzResp.status).toBe(HTTP_STATUS_OK)
  const authedReadyzJson = (await authedReadyzResp.json()) as ControlPlaneHealthSnapshot
  expect(authedReadyzJson.status).toBe('degraded')
  expect(authedReadyzJson.services.webui).toBe('active')
  expect(authedReadyzJson.services.db).toBe('unavailable')

  const logsResult = requireRpcResult(
    await callRpc<DiagnosticsLogsOutput>(baseUrl, ownerCookie, 'diagnostics', 'logs'),
  )
  expect(logsResult.items.length > 0).toBe(true)

  const configResult = requireRpcResult(
    await callRpc<ControlPlaneMaskedConfigSnapshot>(baseUrl, ownerCookie, 'config', 'getMasked'),
  )
  const maskedWebui = configResult.data.webui as {
    readonly auth?: {
      readonly adminToken?: { readonly masked: boolean; readonly value: string }
    }
  }
  expect(maskedWebui.auth?.adminToken?.masked).toBe(true)
  expect(maskedWebui.auth?.adminToken?.value).toBe(MASKED_SECRET_PLACEHOLDER)
  expect(JSON.stringify(configResult)).not.toContain(TEST_ADMIN_TOKEN)

  const tablesResp = await callRpc(baseUrl, ownerCookie, 'explorer', 'tables')
  expect(tablesResp.status).toBe(HTTP_STATUS_SERVICE_UNAVAILABLE)
  expect(tablesResp.payload.ok).toBe(false)
  if (!tablesResp.payload.ok) {
    expect(tablesResp.payload.error.code).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)
    expect(tablesResp.payload.error.retryable).toBe(true)
  }
}

async function assertHostedViteSpaServed(baseUrl: string): Promise<void> {
  const spaResp = await fetch(`${baseUrl}/`)
  expect(spaResp.status).toBe(HTTP_STATUS_OK)
  expect(spaResp.headers.get('content-type')).toContain('text/html')
  const spaHtml = await spaResp.text()
  expect(spaHtml).toContain('id="root"')
  expect(spaHtml).toContain('<script type="module"')
}

async function assertFiltersExplainZeroPenetration(
  baseUrl: string,
  ownerCookie: string,
): Promise<void> {
  const guildFilterAst = { op: 'eq', field: 'guildId', value: '10086' }
  const directResult = requireRpcResult(
    await callRpc<FilterExplainResponse>(baseUrl, ownerCookie, 'filters', 'explain', {
      ast: guildFilterAst,
      input: { platform: 'onebot', channelId: 'dm-1', userId: 'u-1', isDirect: true },
    }),
  )
  expect(directResult.matched).toBe(false)
  expect(directResult.tree.matched).toBe(false)

  const groupResult = requireRpcResult(
    await callRpc<FilterExplainResponse>(baseUrl, ownerCookie, 'filters', 'explain', {
      ast: guildFilterAst,
      input: {
        platform: 'onebot',
        channelId: 'g-10086',
        guildId: '10086',
        userId: 'u-1',
        isDirect: false,
      },
    }),
  )
  expect(groupResult.matched).toBe(true)
}

async function assertObserverRbacForbidden(
  runtime: WorkerRuntimeHandle,
  baseUrl: string,
): Promise<void> {
  const webui = runtime.webui
  if (webui === undefined) throw new Error('Expected WebuiServiceImpl to be active')

  const { plaintextToken } = await webui.auth.createApiToken(
    TEST_OBSERVER_TOKEN_NAME,
    WebuiRole.OBSERVER,
  )
  const observerCookie = await loginForSessionCookie(baseUrl, { token: plaintextToken })

  const observerLogsResp = await callRpc<DiagnosticsLogsOutput>(
    baseUrl,
    observerCookie,
    'diagnostics',
    'logs',
  )
  expect(observerLogsResp.status).toBe(HTTP_STATUS_OK)

  const observerPatchResp = await callRpc(baseUrl, observerCookie, 'config', 'patch', {
    expectedRev: runtime.config.getSnapshot().rev,
    summary: 'observer mutation attempt must be rejected',
    edits: [{ path: ['runtime', 'prefixes'], value: ['!'] }],
  })
  expect(observerPatchResp.status).toBe(HTTP_STATUS_FORBIDDEN)
  expect(observerPatchResp.payload.ok).toBe(false)
  if (!observerPatchResp.payload.ok) {
    expect(observerPatchResp.payload.error.code).toBe(WebuiErrorCode.FORBIDDEN)
  }
}

async function assertWsReconnectGaplessReplay(
  runtime: WorkerRuntimeHandle,
  baseUrl: string,
  ownerCookie: string,
): Promise<void> {
  const webui = runtime.webui
  if (webui === undefined) throw new Error('Expected WebuiServiceImpl to be active')

  const firstWs = await connectControlPlaneWs(baseUrl, ownerCookie)
  const firstBaseline = await firstWs.waitForFrame((frame) => frame.type === 'baseline')
  if (firstBaseline.type !== 'baseline') {
    throw new Error('Expected baseline frame on initial WS handshake')
  }
  const cursorBeforeDisconnect = firstBaseline.currentSeq
  await firstWs.close()

  const rev0 = runtime.config.getSnapshot().rev
  const patch1 = requireRpcResult(
    await callRpc<ControlPlaneConfigPatchResult>(baseUrl, ownerCookie, 'config', 'patch', {
      expectedRev: rev0,
      summary: 'offline patch 1 for replay',
      edits: [{ path: ['runtime', 'prefixes'], value: ['/', '?'] }],
    }),
  )
  const rev1 = patch1.rev

  const patch2 = requireRpcResult(
    await callRpc<ControlPlaneConfigPatchResult>(baseUrl, ownerCookie, 'config', 'patch', {
      expectedRev: rev1,
      summary: 'offline patch 2 for replay',
      edits: [{ path: ['runtime', 'prefixes'], value: ['/', '?', '~'] }],
    }),
  )
  const rev2 = patch2.rev

  const reconnectedWs = await connectControlPlaneWs(baseUrl, ownerCookie, {
    lastSeq: cursorBeforeDisconnect,
    serverEpoch: webui.serverEpoch,
    topics: [WsTopic.CONFIG_PATCH],
  })
  const replayEnd = await reconnectedWs.waitForFrame((frame) => frame.type === 'replay_end')
  expect(replayEnd.type).toBe('replay_end')

  const replayedEvents = reconnectedWs.frames.filter(
    (frame) => frame.type === 'event' && frame.topic === WsTopic.CONFIG_PATCH,
  )
  expect(replayedEvents.some((frame) => isConfigPatchEventForRev(frame, rev1))).toBe(true)
  expect(replayedEvents.some((frame) => isConfigPatchEventForRev(frame, rev2))).toBe(true)
  expect(reconnectedWs.frames.some((frame) => frame.type === 'baseline')).toBe(false)
}

async function assertOverlayCookieStripping(
  webui: WebuiService,
  baseUrl: string,
  ownerCookie: string,
): Promise<void> {
  const overlaySubApp = {
    fetch(request: Request): Response {
      return new Response(
        JSON.stringify({
          cookie: request.headers.get('cookie'),
          authorization: request.headers.get('authorization'),
          overlayToken: request.headers.get(OVERLAY_CUSTOM_HEADER),
        }),
        { status: HTTP_STATUS_OK, headers: { 'Content-Type': 'application/json' } },
      )
    },
  } as Parameters<WebuiService['registerPublicApp']>[1]

  const disposeOverlay = webui.registerPublicApp(OVERLAY_PUBLIC_PATH, overlaySubApp, {
    pluginId: OVERLAY_PLUGIN_ID,
  })
  try {
    const overlayResp = await fetch(`${baseUrl}${OVERLAY_PUBLIC_PATH}/status`, {
      headers: {
        Cookie: `${ownerCookie}; ${OVERLAY_BENIGN_COOKIE}`,
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        [OVERLAY_CUSTOM_HEADER]: OVERLAY_CUSTOM_TOKEN,
      },
    })
    expect(overlayResp.status).toBe(HTTP_STATUS_OK)
    const echoedHeaders = (await overlayResp.json()) as {
      readonly cookie: string | null
      readonly authorization: string | null
      readonly overlayToken: string | null
    }
    expect(echoedHeaders.cookie ?? '').not.toContain(WEBUI_SESSION_COOKIE_NAME)
    expect(echoedHeaders.cookie).toContain(OVERLAY_BENIGN_COOKIE)
    expect(echoedHeaders.authorization).toBeNull()
    expect(echoedHeaders.overlayToken).toBe(OVERLAY_CUSTOM_TOKEN)
  } finally {
    disposeOverlay()
  }
}

async function assertSwitchedDatabaseMigratedAndAudited(
  runtime: WorkerRuntimeHandle,
  baseUrl: string,
  ownerCookie: string,
  expectedRev: number,
  dbFilePath: string,
): Promise<void> {
  await runtime.db?.flushAuditWrites()
  const revisions = await runtime.db?.kysely.selectFrom('config_revisions').selectAll().execute()
  expect(revisions?.some((row) => row.rev === expectedRev)).toBe(true)

  const explorerResult = requireRpcResult(
    await callRpc<ExplorerTablesOutput>(baseUrl, ownerCookie, 'explorer', 'tables'),
  )
  expect(explorerResult.tables).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
  await assertSqliteCoreTablesMigrated(dbFilePath)
}

async function runIt04HotReloadSteps(
  baseUrl: string,
  ownerCookie: string,
  wsClient: LiveWsClient,
  initialRev: number,
): Promise<{ readonly finalRev: number }> {
  const l0Step = await patchConfigAndAwaitWsSeq(baseUrl, ownerCookie, wsClient, {
    expectedRev: initialRev,
    summary: 'IT-04 L0 runtime prefixes and log level',
    edits: [
      { path: ['runtime', 'prefixes'], value: ['/', '!', '#'] },
      { path: ['runtime', 'log', 'level'], value: 'debug' },
    ],
  })
  expect(l0Step.patchData.level).toBe('L0')

  const l1EntriesStep = await patchConfigAndAwaitWsSeq(baseUrl, ownerCookie, wsClient, {
    expectedRev: l0Step.patchData.rev,
    summary: 'IT-04 L1 add disabled sample entry',
    edits: [
      {
        path: ['entries'],
        value: [
          { id: 'sample-tools', plugin: '@elysia-ai/tools-core', enabled: false, config: {} },
        ],
      },
    ],
  })
  expect(l1EntriesStep.patchData.level).toBe('L1')

  const l1DbStep = await patchConfigAndAwaitWsSeq(baseUrl, ownerCookie, wsClient, {
    expectedRev: l1EntriesStep.patchData.rev,
    summary: 'IT-04 L1 switch database.url to new sqlite file',
    edits: [{ path: ['database', 'url'], value: SWITCHED_SQLITE_REL_URL }],
  })
  expect(l1DbStep.patchData.level).toBe('L1')
  expect(l1DbStep.patchData.restartRequired).toBe(false)
  expect(l0Step.eventSeq).toBeLessThan(l1EntriesStep.eventSeq)
  expect(l1EntriesStep.eventSeq).toBeLessThan(l1DbStep.eventSeq)
  return { finalRev: l1DbStep.patchData.rev }
}

describe('Step 3 [M3] Control Plane Integration Tests (IT-04, IT-05, Security & Starter)', () => {
  it('IT-04: keeps WebSocket zero-disconnect across L0 runtime patch, L1 entries patch, and L1 database.url switch', async () => {
    const workspace = await createManagedWorkspace()
    const runtime = await bootManagedWorker(workspace)
    const baseUrl = requireActiveWebuiUrl(runtime)
    const initialEpoch = runtime.webui?.serverEpoch
    const initialDb = runtime.db

    const ownerCookie = await loginForSessionCookie(baseUrl, { token: TEST_ADMIN_TOKEN })
    const wsClient = await connectControlPlaneWs(baseUrl, ownerCookie)
    await wsClient.waitForFrame((frame) => frame.type === 'baseline')

    const { finalRev } = await runIt04HotReloadSteps(
      baseUrl,
      ownerCookie,
      wsClient,
      runtime.config.getSnapshot().rev,
    )

    expect(wsClient.closeCount).toBe(0)
    expect(runtime.webui?.serverEpoch).toBe(initialEpoch)
    expect(runtime.db).not.toBe(initialDb)

    await assertSwitchedDatabaseMigratedAndAudited(
      runtime,
      baseUrl,
      ownerCookie,
      finalRev,
      workspace.resolvePath('data', 'switched-v2.db'),
    )
  })

  it('IT-05: stays ACTIVE in --safe-mode when DB fails to open, serves diagnostics/config, and self-heals online via config/patch', async () => {
    const workspace = await createManagedWorkspace({
      databaseUrl: `file:./${BLOCKED_PARENT_FILE_NAME}/elysia.db`,
      extraFiles: { [BLOCKED_PARENT_FILE_NAME]: 'blocking regular file for IT-05' },
    })
    const runtime = await bootManagedWorker(workspace, { isSafeMode: true })
    const baseUrl = requireActiveWebuiUrl(runtime)
    const initialEpoch = runtime.webui?.serverEpoch

    expect(runtime.db).toBeUndefined()
    expect(runtime.bootstrap.auditReport.degraded).toBe(true)

    const ownerCookie = await loginForSessionCookie(baseUrl, { token: TEST_ADMIN_TOKEN })
    await assertDegradedSafeModeEndpoints(baseUrl, ownerCookie)

    const wsClient = await connectControlPlaneWs(baseUrl, ownerCookie)
    await wsClient.waitForFrame((frame) => frame.type === 'baseline')

    const healStep = await patchConfigAndAwaitWsSeq(baseUrl, ownerCookie, wsClient, {
      expectedRev: runtime.config.getSnapshot().rev,
      summary: 'IT-05 repair broken sqlite url online',
      edits: [{ path: ['database', 'url'], value: RECOVERED_SQLITE_REL_URL }],
    })
    expect(healStep.patchData.level).toBe('L1')
    expect(wsClient.closeCount).toBe(0)
    expect(runtime.webui?.serverEpoch).toBe(initialEpoch)
    expect(runtime.db).toBeDefined()
    expect(runtime.filters).toBeDefined()

    const readyzAfterResp = await fetch(`${baseUrl}/readyz?strict=1`, {
      headers: { Cookie: ownerCookie },
    })
    expect(readyzAfterResp.status).toBe(HTTP_STATUS_OK)
    const readyzAfterJson = (await readyzAfterResp.json()) as ControlPlaneHealthSnapshot
    expect(readyzAfterJson.status).toBe('ok')
    expect(readyzAfterJson.services.db).toBe('active')

    const tablesAfterResult = requireRpcResult(
      await callRpc<ExplorerTablesOutput>(baseUrl, ownerCookie, 'explorer', 'tables'),
    )
    expect(tablesAfterResult.tables).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    await assertSqliteCoreTablesMigrated(workspace.resolvePath('data', 'recovered.db'))
  })

  it('verifies full-stack filters/explain zero-penetration, observer RBAC 403, hosted Vite SPA, WS lastSeq replay, and /overlay cookie stripping', async () => {
    const workspace = await createManagedWorkspace()
    const runtime = await bootManagedWorker(workspace)
    const baseUrl = requireActiveWebuiUrl(runtime)
    const webui = runtime.webui
    if (webui === undefined) throw new Error('Expected WebuiServiceImpl to be active')

    const ownerCookie = await loginForSessionCookie(baseUrl, { token: TEST_ADMIN_TOKEN })
    await assertHostedViteSpaServed(baseUrl)
    await assertFiltersExplainZeroPenetration(baseUrl, ownerCookie)
    await assertObserverRbacForbidden(runtime, baseUrl)
    await assertWsReconnectGaplessReplay(runtime, baseUrl, ownerCookie)
    await assertOverlayCookieStripping(webui, baseUrl, ownerCookie)
  })

  it('validates apps/starter zero-code template with 0 errors and verifies elysia web CLI flags', async () => {
    const validateResult = await runConfigValidateCommand({
      configPath: STARTER_CONFIG_PATH,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(validateResult.exitCode).toBe(ExitCode.OK)
    expect(validateResult.isValid).toBe(true)
    expect(validateResult.issues).toEqual([])

    const [readmeText, gitignoreText, skillText] = await Promise.all([
      fs.readFile(STARTER_README_PATH, 'utf8'),
      fs.readFile(STARTER_GITIGNORE_PATH, 'utf8'),
      fs.readFile(STARTER_GREETING_SKILL_PATH, 'utf8'),
    ])
    expect(readmeText).toContain('elysia web')
    expect(gitignoreText).toContain('data/')
    expect(skillText).toContain('name: greeting')

    expect(formatCliHelp()).toContain('web [--config <path>] [--host <host>] [--port <port>]')
    expect(
      parseWorkerArgs([
        '--config',
        'elysia.config.json',
        '--host',
        '0.0.0.0',
        '--port',
        String(CUSTOM_CLI_PORT),
        '--safe-mode',
      ]),
    ).toEqual({
      configPath: 'elysia.config.json',
      isSafeMode: true,
      isStrictRequired: false,
      auditGraceMs: undefined,
      webuiHost: '0.0.0.0',
      webuiPort: CUSTOM_CLI_PORT,
    })
    expect(() => parseWorkerArgs(['--port', OUT_OF_RANGE_PORT_ARG])).toThrow(/超出合法端口范围/)

    const webErrors: string[] = []
    const invalidWebExit = await runCli(['web', '--port', OUT_OF_RANGE_PORT_ARG], {
      writeStdout: () => {},
      writeStderr: (line) => {
        webErrors.push(line)
      },
    })
    expect(invalidWebExit).toBe(ExitCode.FATAL_STARTUP)
    expect(webErrors.join('\n')).toContain('超出合法端口范围')
  })

  it('forces P2 WebUI HTTP listener active when isWebuiEnabled=true overrides config webui.enabled=false (elysia web)', async () => {
    const workspace = await createManagedWorkspace({ isWebuiEnabled: false })
    const runtime = await bootManagedWorker(workspace, { isWebuiEnabled: true })
    const baseUrl = requireActiveWebuiUrl(runtime)

    await assertHostedViteSpaServed(baseUrl)
    const healthzResp = await fetch(`${baseUrl}/healthz`)
    expect(healthzResp.status).toBe(HTTP_STATUS_OK)
  })
})
