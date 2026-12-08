import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type Disposable,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  type AudioLevelsFrameLike,
  type AudioLevelsSeam,
  computeReconnectBackoffMs,
  createLive2dPlugin,
  DEFAULT_LIVE2D_HOST,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  JSONRPC_VERSION,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_WINDOW_MOVED,
  LIVE2D_EXPECTED_EXECUTOR_ROLE,
  LIVE2D_EXPECTED_PROTOCOL_VERSION,
  LIVE2D_EXPRESS_TOOL_NAME,
  LIVE2D_PACKAGE_NAME,
  LIVE2D_STATUS_TOOL_NAME,
  LIVE2D_WEBUI_SLOT_ID,
  LipSyncProcessor,
  Live2dErrorCode,
  Live2dExecutorMode,
  Live2dNotificationMethod,
  Live2dRpcClient,
  Live2dRpcMethod,
  type ManagedLive2dChildProcess,
  type WebuiLive2dRpcSpecLike,
  type WebuiLive2dSeam,
  type WebuiLive2dSlotLike,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-test-bearer-token-99'
const HTTP_STATUS_UNAUTHORIZED = 401
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_IHDR_BYTES = 29
const PNG_IHDR_LENGTH = 13
const PNG_OFFSET_IHDR_LEN = 8
const PNG_OFFSET_IHDR_TAG = 12
const PNG_OFFSET_WIDTH = 16
const PNG_OFFSET_HEIGHT = 20
const PNG_OFFSET_DEPTH = 24
const PNG_OFFSET_COLOR = 25
const PNG_BIT_DEPTH = 8
const PNG_COLOR_RGBA = 6
const SAMPLE_PNG_EDGE = 256

const FRAME_INTERVAL_MS = 33
const SUB_DEBOUNCE_DELTA_MS = 10
const SILENCE_WATCHDOG_MS = 45
const WRITEBACK_DEBOUNCE_MS = 40
const LONG_DEBOUNCE_MS = 200
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_MS = 1_500
const FAST_RECONNECT_BASE_MS = 35
const FAST_RECONNECT_MAX_MS = 120
const FAST_PROBE_INTERVAL_MS = 15
const FAST_STARTUP_TIMEOUT_MS = 400
const FAST_SHUTDOWN_TIMEOUT_MS = 80
const LIVE2D_ENTRY_ID = 'live2d-main'
const UNRELATED_ENTRY_ID = 'unrelated-plugin'

const FIRST_DRAG_X = 120
const FIRST_DRAG_Y = 140
const SECOND_DRAG_X = 220
const SECOND_DRAG_Y = 260
const FINAL_DRAG_X = 340
const FINAL_DRAG_Y = 410
const RACE_DRAG_X = 555
const RACE_DRAG_Y = 666
const UPDATED_LIP_SYNC_GAIN = 2.4
const EXTERNAL_WINDOW_X = 88
const EXTERNAL_WINDOW_Y = 96
const STAGE_WIND_X = 0.75
const BACKOFF_EXPECTED_FIRST_MS = 5_000
const BACKOFF_EXPECTED_SECOND_MS = 10_000
const BACKOFF_EXPECTED_CAPPED_MS = 60_000
const BACKOFF_CAP_ATTEMPT = 10
const MOCK_EXECUTOR_FPS = 60
const MODEL3_VERSION = 3
const JSON_INDENT_SPACES = 2
const SIGKILL_EXIT_CODE = 137

interface RecordedCall {
  readonly method: string
  readonly id: number | undefined
  readonly params: Readonly<Record<string, unknown>> | undefined
}

interface MockLive2dExecutor {
  readonly port: number
  readonly calls: RecordedCall[]
  readonly getShutdownCount: () => number
  readonly getConnectionCount: () => number
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  dropConnections(): void
  close(): Promise<void>
}

interface MockLive2dExecutorOptions {
  readonly token: string
  readonly wrongRole?: string
  readonly shouldIgnoreShutdown?: boolean
}

function buildMinimalPng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(PNG_IHDR_BYTES)
  Buffer.from(PNG_SIGNATURE_BYTES).copy(buffer, 0)
  buffer.writeUInt32BE(PNG_IHDR_LENGTH, PNG_OFFSET_IHDR_LEN)
  buffer.write('IHDR', PNG_OFFSET_IHDR_TAG, 'ascii')
  buffer.writeUInt32BE(width, PNG_OFFSET_WIDTH)
  buffer.writeUInt32BE(height, PNG_OFFSET_HEIGHT)
  buffer[PNG_OFFSET_DEPTH] = PNG_BIT_DEPTH
  buffer[PNG_OFFSET_COLOR] = PNG_COLOR_RGBA
  return buffer
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number = DEFAULT_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Condition not met within ${String(timeoutMs)}ms`)
}

function decodeRawFrame(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

function replyMockRpc(ws: WebSocket, id: number | undefined, result: unknown): void {
  if (id === undefined) return
  ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
}

function buildMockRpcResult(
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  options: MockLive2dExecutorOptions,
): unknown {
  if (method === Live2dRpcMethod.SYSTEM_HELLO) {
    return {
      protocolVersion: LIVE2D_EXPECTED_PROTOCOL_VERSION,
      role: options.wrongRole ?? LIVE2D_EXPECTED_EXECUTOR_ROLE,
      platform: process.platform,
      backend: 'stub-headless',
      features: ['lip-sync', 'click-through'],
    }
  }
  if (method === Live2dRpcMethod.SYSTEM_PING) return { pong: true, ts: Date.now() }
  if (method === Live2dRpcMethod.LIVE2D_LIST) return { models: ['haru/haru.model3.json'] }
  if (method === Live2dRpcMethod.LIVE2D_LOAD) {
    return {
      ok: true,
      diagnostics: [],
      live2d: {
        loaded: true,
        path: String(params?.path ?? ''),
        expressions: ['happy', 'winter_coat'],
        motions: ['wave', 'Tap/0'],
        currentExpression: null,
        fps: MOCK_EXECUTOR_FPS,
        features: ['lip-sync', 'click-through'],
        diagnostics: [],
      },
    }
  }
  if (method === Live2dRpcMethod.LIVE2D_LOAD_EXTRA) {
    return {
      ok: true,
      name: String(params?.name ?? 'extra'),
      expressions: ['happy', 'blush'],
      motions: ['wave'],
    }
  }
  if (method === Live2dRpcMethod.LIVE2D_MOTION) {
    return { ok: true, motion: String(params?.name ?? params?.group ?? 'wave') }
  }
  return { ok: true }
}

function attachBearerUpgradeHandler(
  httpServer: Server,
  wsServer: WebSocketServer,
  token: string,
): void {
  httpServer.on('upgrade', (request: IncomingMessage, socket, head) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      socket.write(
        `HTTP/1.1 ${String(HTTP_STATUS_UNAUTHORIZED)} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      )
      socket.destroy()
      return
    }
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      wsServer.emit('connection', ws, request)
    })
  })
}

function attachMockWsMessageHandler(
  ws: WebSocket,
  calls: RecordedCall[],
  options: MockLive2dExecutorOptions,
  onShutdown: () => void,
): void {
  ws.on('message', (raw) => {
    const frame = JSON.parse(decodeRawFrame(raw)) as {
      readonly id?: number
      readonly method: string
      readonly params?: Record<string, unknown>
    }
    calls.push({ method: frame.method, id: frame.id, params: frame.params })
    if (frame.method === Live2dRpcMethod.SYSTEM_SHUTDOWN) {
      onShutdown()
      if (options.shouldIgnoreShutdown) return
      replyMockRpc(ws, frame.id, { ok: true })
      ws.close()
      return
    }
    replyMockRpc(ws, frame.id, buildMockRpcResult(frame.method, frame.params, options))
  })
}

async function createMockLive2dExecutor(
  options: MockLive2dExecutorOptions,
): Promise<MockLive2dExecutor> {
  const calls: RecordedCall[] = []
  const sockets = new Set<WebSocket>()
  let shutdownCount = 0
  let connectionCount = 0

  const httpServer: Server = createServer()
  const wsServer = new WebSocketServer({ noServer: true })
  attachBearerUpgradeHandler(httpServer, wsServer, options.token)

  wsServer.on('connection', (ws) => {
    connectionCount += 1
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    attachMockWsMessageHandler(ws, calls, options, () => {
      shutdownCount += 1
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, DEFAULT_LIVE2D_HOST, resolve))
  const port = (httpServer.address() as AddressInfo).port

  return {
    port,
    calls,
    getShutdownCount: () => shutdownCount,
    getConnectionCount: () => connectionCount,
    emitNotification(method, params) {
      const payload = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params })
      for (const ws of sockets) {
        if (ws.readyState === ws.OPEN) ws.send(payload)
      }
    },
    dropConnections() {
      for (const ws of sockets) ws.terminate()
    },
    async close() {
      for (const ws of sockets) ws.terminate()
      await new Promise<void>((resolve) => wsServer.close(() => resolve()))
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}

interface WorkspaceFixture {
  readonly rootDir: string
  readonly configPath: string
  readonly kernel: KernelHandle
}

const cleanupCallbacks: Array<() => Promise<void>> = []

async function writeSampleModelFixture(rootDir: string): Promise<void> {
  const haruDir = path.join(rootDir, 'data', 'models', 'haru')
  await mkdir(path.join(haruDir, 'textures'), { recursive: true })
  await mkdir(path.join(haruDir, 'expressions'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_bg'), { recursive: true })
  await writeFile(path.join(haruDir, 'haru.moc3'), 'MOC3_DATA')
  await writeFile(
    path.join(haruDir, 'textures', 'body.png'),
    buildMinimalPng(SAMPLE_PNG_EDGE, SAMPLE_PNG_EDGE),
  )
  await writeFile(
    path.join(haruDir, 'expressions', 'happy.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  await writeFile(
    path.join(haruDir, 'expressions', 'blush.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  await writeFile(
    path.join(haruDir, 'haru.model3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: [{ Name: 'happy', File: 'expressions/happy.exp3.json' }],
      },
    }),
  )
}

function buildTestEntriesJson(
  port: number,
  options?: { readonly includeConfigEntry?: boolean; readonly activeModelPath?: string },
): string {
  if (options?.includeConfigEntry === false) return '[]'
  return JSON.stringify(
    [
      {
        id: LIVE2D_ENTRY_ID,
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          mode: Live2dExecutorMode.ATTACH,
          port,
          activeModelPath: options?.activeModelPath ?? '',
          window: {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            transparent: true,
            alwaysOnTop: true,
            locked: false,
          },
        },
      },
      {
        id: UNRELATED_ENTRY_ID,
        plugin: '@elysia-ai/tools-core',
        enabled: true,
        config: { sampleFlag: 'initial' },
      },
    ],
    null,
    JSON_INDENT_SPACES,
  )
}

async function createLive2dTestWorkspace(
  port: number,
  options?: { readonly includeConfigEntry?: boolean; readonly activeModelPath?: string },
): Promise<WorkspaceFixture> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-service-'))
  await writeSampleModelFixture(rootDir)

  const configPath = path.join(rootDir, 'elysia.config.json')
  const entriesBlock = buildTestEntriesJson(port, options)
  const rawJsonc = `// Preserve this live2d test comment\n{\n  "schemaVersion": 1,\n  "entries": ${entriesBlock}\n}\n`
  await writeFile(configPath, rawJsonc, 'utf8')

  const kernel = createKernel({ rootDir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    shouldWatchDisk: false,
  })

  cleanupCallbacks.push(async () => {
    await kernel.shutdown()
    await rm(rootDir, { recursive: true, force: true })
  })

  return { rootDir, configPath, kernel }
}

class FakeChildProcess extends EventEmitter implements ManagedLive2dChildProcess {
  readonly pid = 42_420
  exitCode: number | null = null
  killed = false
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    this.killSignals.push(signal)
    if (signal === 'SIGKILL' && this.exitCode === null) {
      this.exitCode = SIGKILL_EXIT_CODE
      this.emit('exit', this.exitCode, 'SIGKILL')
    }
    return true
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()
    if (fn !== undefined) await fn()
  }
})

describe('LipSyncProcessor: 30Hz smoothing, voice-bus priority & silence zeroing', () => {
  it('prioritizes voice bus over loud music, smooths attack/release, filters jitter, and zeroes on silence', () => {
    const emitted: number[] = []
    const processor = new LipSyncProcessor({
      gain: 1.8,
      minIntervalMs: FRAME_INTERVAL_MS,
      deltaThreshold: 0.02,
      silenceHoldMs: 0,
      onMouthOpenY: (value) => emitted.push(value),
    })

    // Loud background music with silent voice must keep mouth strictly closed at 0.
    const musicOnlyVal = processor.processFrame({
      music: { rms: 0.95, peak: 1 },
      voice: { rms: 0, peak: 0 },
      ts: 1_000,
    })
    expect(musicOnlyVal).toBe(0)
    expect(emitted).toEqual([])

    // Speaking voice opens mouth smoothly and enforces minIntervalMs debounce.
    const openFirst = processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.4, peak: 0.5 },
      ts: 1_000,
    })
    expect(openFirst).toBeGreaterThan(0.3)
    expect(emitted).toHaveLength(1)

    // Sub-33ms frame is debounced away.
    processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.6, peak: 0.7 },
      ts: 1_000 + SUB_DEBOUNCE_DELTA_MS,
    })
    expect(emitted).toHaveLength(1)

    // Next 33ms frame emits updated mouth value.
    processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.6, peak: 0.7 },
      ts: 1_000 + FRAME_INTERVAL_MS,
    })
    expect(emitted).toHaveLength(2)

    // Subsequent silent frames decay smoothly and guarantee final exact 0 with no duplicate zeros.
    let ts = 1_000 + FRAME_INTERVAL_MS * 2
    for (let step = 0; step < 20; step += 1) {
      processor.processFrame({ music: { rms: 0.9, peak: 1 }, voice: { rms: 0, peak: 0 }, ts })
      ts += FRAME_INTERVAL_MS
    }
    expect(processor.currentMouthOpenY).toBe(0)
    expect(emitted.at(-1)).toBe(0)
    expect(emitted.filter((val) => val === 0)).toHaveLength(1)
  })

  it('auto-zeroes an open mouth after silenceHoldMs when frames pause', async () => {
    const emitted: number[] = []
    const processor = new LipSyncProcessor({
      silenceHoldMs: SILENCE_WATCHDOG_MS,
      onMouthOpenY: (value) => emitted.push(value),
    })

    processor.processFrame({
      music: { rms: 0, peak: 0 },
      voice: { rms: 0.5, peak: 0.6 },
      ts: 2_000,
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toBeGreaterThan(0)

    await waitForCondition(() => emitted.at(-1) === 0)
    expect(processor.currentMouthOpenY).toBe(0)
    processor.dispose()
  })
})

describe('Live2dService: window drag L0 silent writeback & zero echo suppression', () => {
  it('coalesces rapid window.moved drags into one L0 config patch with zero window.apply echo, while forwarding external edits', async () => {
    const executor = await createMockLive2dExecutor({ token: AUTH_TOKEN })
    cleanupCallbacks.push(() => executor.close())
    const workspace = await createLive2dTestWorkspace(executor.port, { includeConfigEntry: true })

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        entryId: LIVE2D_ENTRY_ID,
        writebackDebounceMs: WRITEBACK_DEBOUNCE_MS,
      }),
      {
        mode: Live2dExecutorMode.ATTACH,
        port: executor.port,
        token: AUTH_TOKEN,
      },
    )

    const movedEvents: Array<{ readonly x?: number; readonly y?: number }> = []
    workspace.kernel.root.on(LIVE2D_EVENT_WINDOW_MOVED, (event) => movedEvents.push(event))

    // Clear initial resync calls so we measure post-drag RPC traffic cleanly.
    const initialWindowApplyCount = executor.calls.filter(
      (call) => call.method === Live2dRpcMethod.WINDOW_APPLY,
    ).length
    expect(initialWindowApplyCount).toBe(1)
    executor.calls.length = 0

    let reconciledCount = 0
    workspace.kernel.root.on('config/reconciled', () => {
      reconciledCount += 1
    })

    // Emit rapid burst of drag notifications + stage change from executor.
    executor.emitNotification(Live2dNotificationMethod.WINDOW_MOVED, {
      x: FIRST_DRAG_X,
      y: FIRST_DRAG_Y,
    })
    executor.emitNotification(Live2dNotificationMethod.WINDOW_MOVED, {
      x: SECOND_DRAG_X,
      y: SECOND_DRAG_Y,
    })
    executor.emitNotification(Live2dNotificationMethod.WINDOW_MOVED, {
      x: FINAL_DRAG_X,
      y: FINAL_DRAG_Y,
    })
    executor.emitNotification(Live2dNotificationMethod.STAGE_CHANGED, { windX: STAGE_WIND_X })

    await waitForCondition(() => reconciledCount === 1)
    expect(movedEvents).toHaveLength(3)

    // Verify merged latest coordinates persisted with comments preserved.
    const entry = workspace.kernel.root.config
      .getSnapshot()
      .data.entries.find((item) => item.id === LIVE2D_ENTRY_ID)
    const entryWindow = (entry?.config as { readonly window?: Record<string, unknown> })?.window
    const entryStage = (entry?.config as { readonly stage?: Record<string, unknown> })?.stage
    expect(entryWindow?.x).toBe(FINAL_DRAG_X)
    expect(entryWindow?.y).toBe(FINAL_DRAG_Y)
    expect(entryStage?.windX).toBe(STAGE_WIND_X)

    const persistedText = await readFile(workspace.configPath, 'utf8')
    expect(persistedText).toContain('// Preserve this live2d test comment')

    // CRITICAL ECHO CHECK: zero window.apply or live2d.setStage sent back to executor!
    const echoedCalls = executor.calls.filter(
      (call) =>
        call.method === Live2dRpcMethod.WINDOW_APPLY ||
        call.method === Live2dRpcMethod.LIVE2D_SET_STAGE,
    )
    expect(echoedCalls).toHaveLength(0)

    // Contrast: an external WebUI admin edit MUST still push window.apply to executor.
    const snapshot = workspace.kernel.root.config.getSnapshot()
    await workspace.kernel.root.config.patch({
      expectedRev: snapshot.rev,
      actor: 'webui:admin',
      summary: 'Admin repositioned Live2D window',
      edits: [
        { path: ['entries', 0, 'config', 'window', 'x'], value: EXTERNAL_WINDOW_X },
        { path: ['entries', 0, 'config', 'window', 'y'], value: EXTERNAL_WINDOW_Y },
      ],
    })

    await waitForCondition(() =>
      executor.calls.some(
        (call) =>
          call.method === Live2dRpcMethod.WINDOW_APPLY &&
          call.params?.x === EXTERNAL_WINDOW_X &&
          call.params?.y === EXTERNAL_WINDOW_Y,
      ),
    )
  })

  it('prevents echo snap-back when unrelated entries or non-window fields patch during the drag debounce window, and blocks bgImage traversal under transparent mode', async () => {
    const executor = await createMockLive2dExecutor({ token: AUTH_TOKEN })
    cleanupCallbacks.push(() => executor.close())
    const workspace = await createLive2dTestWorkspace(executor.port, { includeConfigEntry: true })

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        entryId: LIVE2D_ENTRY_ID,
        writebackDebounceMs: LONG_DEBOUNCE_MS,
      }),
      {
        mode: Live2dExecutorMode.ATTACH,
        port: executor.port,
        token: AUTH_TOKEN,
      },
    )

    const live2d = workspace.kernel.root.live2d
    executor.calls.length = 0

    // Start a drag that stays buffered inside the 200ms debounce window.
    executor.emitNotification(Live2dNotificationMethod.WINDOW_MOVED, {
      x: RACE_DRAG_X,
      y: RACE_DRAG_Y,
    })
    await waitForCondition(() => live2d.getParametersSnapshot().window.x === RACE_DRAG_X)

    // 1. Patching an unrelated plugin entry during debounce must NOT bounce window.apply back.
    const revBeforeUnrelated = workspace.kernel.root.config.getSnapshot().rev
    await workspace.kernel.root.config.patch({
      expectedRev: revBeforeUnrelated,
      actor: 'webui:admin',
      summary: 'Update unrelated plugin config',
      edits: [{ path: ['entries', 1, 'config', 'sampleFlag'], value: 'changed' }],
    })

    // 2. Patching a sibling field (lipSyncGain) on plugin-live2d during debounce must NOT bounce window.apply back.
    const revBeforeSibling = workspace.kernel.root.config.getSnapshot().rev
    await workspace.kernel.root.config.patch({
      expectedRev: revBeforeSibling,
      actor: 'webui:admin',
      summary: 'Adjust lipSyncGain while dragging window',
      edits: [{ path: ['entries', 0, 'config', 'lipSyncGain'], value: UPDATED_LIP_SYNC_GAIN }],
    })

    expect(
      executor.calls.filter((call) => call.method === Live2dRpcMethod.WINDOW_APPLY),
    ).toHaveLength(0)
    expect(live2d.getParametersSnapshot().window.x).toBe(RACE_DRAG_X)
    expect(live2d.getParametersSnapshot().window.y).toBe(RACE_DRAG_Y)

    // Wait for debounced silent writeback to commit and confirm zero window.apply echoes.
    await waitForCondition(() => {
      const entry = workspace.kernel.root.config
        .getSnapshot()
        .data.entries.find((item) => item.id === LIVE2D_ENTRY_ID)
      const persistedWindow = (entry?.config as { readonly window?: Record<string, unknown> })
        ?.window
      return persistedWindow?.x === RACE_DRAG_X && persistedWindow?.y === RACE_DRAG_Y
    })
    expect(
      executor.calls.filter((call) => call.method === Live2dRpcMethod.WINDOW_APPLY),
    ).toHaveLength(0)

    // 3. Explicit bgImage path traversal must be blocked locally even while bgMode is 'transparent'.
    await expect(live2d.applyStage({ bgImage: '../../etc/passwd' })).rejects.toMatchObject({
      code: Live2dErrorCode.PATH_ESCAPE,
    })
    expect(
      executor.calls.filter((call) => call.method === Live2dRpcMethod.LIVE2D_SET_STAGE),
    ).toHaveLength(0)
  })
})

describe('Live2dService: isolated optional addons, protocol & reconnect resync', () => {
  it('runs standalone without optional services, dynamically activates/disposes audio/commands/agent/webui addons, and blocks bad paths locally', async () => {
    const executor = await createMockLive2dExecutor({ token: AUTH_TOKEN })
    cleanupCallbacks.push(() => executor.close())
    const workspace = await createLive2dTestWorkspace(executor.port, { includeConfigEntry: false })

    // Mount Live2dService with ZERO optional services present (no audio, commands, agent, webui, db).
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        lipSyncMinIntervalMs: 0,
        lipSyncDeltaThreshold: 0.01,
        lipSyncSilenceHoldMs: 0,
      }),
      {
        mode: Live2dExecutorMode.ATTACH,
        port: executor.port,
        token: AUTH_TOKEN,
        emotionMap: { joy: { expression: 'happy', motion: 'wave' } },
      },
    )

    const live2d = workspace.kernel.root.live2d
    expect(live2d.connected).toBe(true)

    // Path traversal must be rejected locally BEFORE dispatching live2d.load to executor.
    executor.calls.length = 0
    const badLoad = await live2d.loadModel('../outside-secret/evil.model3.json')
    expect(badLoad.ok).toBe(false)
    expect(executor.calls.some((call) => call.method === Live2dRpcMethod.LIVE2D_LOAD)).toBe(false)

    // Valid load succeeds and emits live2d/model-loaded.
    let loadedModelPath = ''
    workspace.kernel.root.on(LIVE2D_EVENT_MODEL_LOADED, (event) => {
      loadedModelPath = event.path
    })
    const okLoad = await live2d.loadModel('haru/haru.model3.json')
    expect(okLoad.ok).toBe(true)
    expect(loadedModelPath).toBe('haru/haru.model3.json')

    // Dynamically mount mock audio service -> lip-sync activates -> unload resets mouth to 0.
    const listeners = new Set<(frame: AudioLevelsFrameLike) => void>()
    class MockAudioService extends Service implements AudioLevelsSeam {
      static readonly provide = 'audio' as const
      constructor(ctx: Context) {
        super(ctx, 'audio')
      }
      subscribeLevels(listener: (frame: AudioLevelsFrameLike) => void): Disposable {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    }

    const audioFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      MockAudioService,
      undefined,
    )
    await waitForCondition(() => listeners.size === 1)

    executor.calls.length = 0
    for (const listener of listeners) {
      listener({ music: { rms: 0.1, peak: 0.2 }, voice: { rms: 0.6, peak: 0.7 }, ts: 5_000 })
    }
    await waitForCondition(() =>
      executor.calls.some((call) => call.method === Live2dRpcMethod.LIVE2D_LIP_SYNC),
    )
    const lipSyncCall = executor.calls.find(
      (call) => call.method === Live2dRpcMethod.LIVE2D_LIP_SYNC,
    )
    expect(lipSyncCall?.id).toBeUndefined()
    expect(Number(lipSyncCall?.params?.mouthOpenY)).toBeGreaterThan(0)

    // Unloading audio cleans up subscription and sends final mouthOpenY=0 without hurting Live2dService.
    await audioFiber.dispose()
    expect(listeners.size).toBe(0)
    await waitForCondition(
      () =>
        executor.calls.filter((call) => call.method === Live2dRpcMethod.LIVE2D_LIP_SYNC).at(-1)
          ?.params?.mouthOpenY === 0,
    )
    expect(live2d.connected).toBe(true)

    // Dynamically mount mock commands, agent, and webui services to verify all 3 remaining addons.
    const registeredCommands = new Map<
      string,
      (args: Record<string, unknown>) => Promise<unknown>
    >()
    const registeredTools = new Map<
      string,
      {
        execute: (args: Record<string, unknown>, ctx: unknown) => Promise<{ readonly ok: boolean }>
      }
    >()
    const registeredRpcs = new Map<string, WebuiLive2dRpcSpecLike>()
    const registeredSlots: WebuiLive2dSlotLike[] = []

    class MockCommandsService extends Service {
      static readonly provide = 'commands' as const
      constructor(ctx: Context) {
        super(ctx, 'commands')
      }
      register(spec: {
        readonly name: string
        readonly handler: (inv: { readonly args: Record<string, unknown> }) => Promise<unknown>
      }): Disposable {
        registeredCommands.set(spec.name, (args) => spec.handler({ args }))
        return () => registeredCommands.delete(spec.name)
      }
    }

    class MockAgentService extends Service {
      static readonly provide = 'agent' as const
      constructor(ctx: Context) {
        super(ctx, 'agent')
      }
      registerTool(entry: {
        readonly name: string
        readonly execute: (
          args: Record<string, unknown>,
          ctx: unknown,
        ) => Promise<{ readonly ok: boolean }>
      }): Disposable {
        registeredTools.set(entry.name, entry)
        return () => registeredTools.delete(entry.name)
      }
    }

    class MockWebuiService extends Service implements WebuiLive2dSeam {
      static readonly provide = 'webui' as const
      constructor(ctx: Context) {
        super(ctx, 'webui')
      }
      registerRpc<TInput, TOutput>(spec: WebuiLive2dRpcSpecLike<TInput, TOutput>): Disposable {
        const key = `${spec.namespace}/${spec.method}`
        registeredRpcs.set(key, spec as WebuiLive2dRpcSpecLike)
        return () => registeredRpcs.delete(key)
      }
      registerSlot(slot: WebuiLive2dSlotLike): Disposable {
        registeredSlots.push(slot)
        return () => {
          const idx = registeredSlots.indexOf(slot)
          if (idx >= 0) registeredSlots.splice(idx, 1)
        }
      }
    }

    const cmdFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      MockCommandsService,
      undefined,
    )
    const agentFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      MockAgentService,
      undefined,
    )
    const webuiFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      MockWebuiService,
      undefined,
    )

    await waitForCondition(
      () =>
        registeredCommands.size === 4 &&
        registeredTools.has(LIVE2D_EXPRESS_TOOL_NAME) &&
        registeredTools.has(LIVE2D_STATUS_TOOL_NAME) &&
        registeredSlots.some((slot) => slot.slotId === LIVE2D_WEBUI_SLOT_ID),
    )

    // Exercise command, agent tools, and webui RPCs.
    const exprTool = registeredTools.get(LIVE2D_EXPRESS_TOOL_NAME)
    const statusTool = registeredTools.get(LIVE2D_STATUS_TOOL_NAME)
    expect((await exprTool?.execute({ emotion: 'joy' }, {}))?.ok).toBe(true)
    expect((await statusTool?.execute({}, {}))?.ok).toBe(true)
    expect(await registeredCommands.get('live2d costume')?.({ name: 'winter_coat' })).toContain(
      'winter_coat',
    )
    expect(registeredRpcs.has('live2d/status')).toBe(true)
    expect(registeredRpcs.has('live2d/applyStage')).toBe(true)

    await cmdFiber.dispose()
    await agentFiber.dispose()
    await webuiFiber.dispose()
    expect(registeredCommands.size).toBe(0)
    expect(registeredTools.size).toBe(0)
    expect(registeredRpcs.size).toBe(0)
    expect(registeredSlots).toHaveLength(0)
  })

  it('enforces Bearer auth, system.hello role check, reconnect resync order, and managed spawn/shutdown', async () => {
    expect(computeReconnectBackoffMs(0)).toBe(BACKOFF_EXPECTED_FIRST_MS)
    expect(computeReconnectBackoffMs(1)).toBe(BACKOFF_EXPECTED_SECOND_MS)
    expect(computeReconnectBackoffMs(BACKOFF_CAP_ATTEMPT)).toBe(BACKOFF_EXPECTED_CAPPED_MS)

    const executor = await createMockLive2dExecutor({ token: AUTH_TOKEN })
    cleanupCallbacks.push(() => executor.close())

    // Wrong Bearer token must be rejected with HANDSHAKE_FAILED.
    const unauthorizedClient = new Live2dRpcClient({ port: executor.port, token: 'wrong-secret' })
    await expect(unauthorizedClient.connect()).rejects.toMatchObject({
      code: Live2dErrorCode.HANDSHAKE_FAILED,
    })

    // Wrong executor role must be rejected with HANDSHAKE_FAILED.
    const wrongRoleExecutor = await createMockLive2dExecutor({
      token: AUTH_TOKEN,
      wrongRole: 'audio-executor',
    })
    cleanupCallbacks.push(() => wrongRoleExecutor.close())
    const wrongRoleClient = new Live2dRpcClient({ port: wrongRoleExecutor.port, token: AUTH_TOKEN })
    await expect(wrongRoleClient.connect()).rejects.toMatchObject({
      code: Live2dErrorCode.HANDSHAKE_FAILED,
    })

    // Managed spawn passes pinned CLI flags and replays fixed resync order after disconnect.
    const workspace = await createLive2dTestWorkspace(executor.port, {
      includeConfigEntry: false,
      activeModelPath: 'haru/haru.model3.json',
    })
    let spawnedArgs: readonly string[] = []
    let probeCount = 0
    const fakeChild = new FakeChildProcess()

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        isHeadless: true,
        probeIntervalMs: FAST_PROBE_INTERVAL_MS,
        startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
        probePort: async () => {
          probeCount += 1
          return probeCount >= 2
        },
        spawnProcess: (_binaryPath, args) => {
          spawnedArgs = args
          return fakeChild
        },
      }),
      {
        mode: Live2dExecutorMode.MANAGED,
        executablePath: '/mock/elysia-live2d-executor',
        port: executor.port,
        token: AUTH_TOKEN,
        activeModelPath: 'haru/haru.model3.json',
        extraAssets: [{ type: 'expression', name: 'blush', file: 'expressions/blush.exp3.json' }],
      },
    )

    expect(spawnedArgs).toContain('--port')
    expect(spawnedArgs).toContain('--models-dir')
    expect(spawnedArgs).toContain('--bg-dir')
    expect(spawnedArgs).toContain('--headless')

    // Force transport drop and verify automatic reconnect + fixed resync order.
    executor.calls.length = 0
    executor.dropConnections()

    await waitForCondition(
      () =>
        executor.getConnectionCount() >= 2 &&
        executor.calls.some((call) => call.method === Live2dRpcMethod.WINDOW_APPLY),
    )

    const resyncMethods = executor.calls.map((call) => call.method)
    const setEnvIdx = resyncMethods.indexOf(Live2dRpcMethod.LIVE2D_SET_ENV)
    const loadIdx = resyncMethods.indexOf(Live2dRpcMethod.LIVE2D_LOAD)
    const loadExtraIdx = resyncMethods.indexOf(Live2dRpcMethod.LIVE2D_LOAD_EXTRA)
    const transformIdx = resyncMethods.indexOf(Live2dRpcMethod.LIVE2D_TRANSFORM)
    const setStageIdx = resyncMethods.indexOf(Live2dRpcMethod.LIVE2D_SET_STAGE)
    const windowApplyIdx = resyncMethods.indexOf(Live2dRpcMethod.WINDOW_APPLY)
    expect(setEnvIdx).toBeGreaterThan(-1)
    expect(loadIdx).toBeGreaterThan(setEnvIdx)
    expect(loadExtraIdx).toBeGreaterThan(loadIdx)
    expect(transformIdx).toBeGreaterThan(loadExtraIdx)
    expect(setStageIdx).toBeGreaterThan(transformIdx)
    expect(windowApplyIdx).toBeGreaterThan(setStageIdx)
  })
})
