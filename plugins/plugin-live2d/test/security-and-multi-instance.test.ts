import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  createLive2dPlugin,
  DEFAULT_LIVE2D_HOST,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  findLive2dEntryIndex,
  JSONRPC_VERSION,
  LIVE2D_EXPECTED_EXECUTOR_ROLE,
  LIVE2D_EXPECTED_PROTOCOL_VERSION,
  LIVE2D_PACKAGE_NAME,
  LIVE2D_TOKEN_ENV_VAR,
  Live2dConfigWritebackCoordinator,
  Live2dErrorCode,
  Live2dExecutorMode,
  Live2dNotificationMethod,
  type Live2dProcessSpawnOptions,
  Live2dRpcMethod,
  type ManagedLive2dChildProcess,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-super-secret-env-only-token'
const HTTP_STATUS_UNAUTHORIZED = 401
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_MS = 2_000
const FAST_PROBE_INTERVAL_MS = 15
const FAST_STARTUP_TIMEOUT_MS = 400
const FAST_SHUTDOWN_TIMEOUT_MS = 80
const WRITEBACK_DEBOUNCE_MS = 30
const SIGKILL_EXIT_CODE = 137

const PRIMARY_ENTRY_ID = 'live2d-primary'
const SECONDARY_ENTRY_ID = 'live2d-secondary'

const cleanupCallbacks: Array<() => Promise<void>> = []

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

interface MockExecutorHandle {
  readonly port: number
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  close(): Promise<void>
}

async function createMockExecutor(token: string): Promise<MockExecutorHandle> {
  const sockets = new Set<WebSocket>()
  const httpServer: Server = createServer()
  const wsServer = new WebSocketServer({ noServer: true })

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

  wsServer.on('connection', (ws) => {
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    ws.on('message', (raw) => {
      const frame = JSON.parse(decodeRawFrame(raw)) as {
        readonly id?: number
        readonly method: string
      }
      if (frame.id === undefined) return
      let result: unknown = { ok: true }
      if (frame.method === Live2dRpcMethod.SYSTEM_HELLO) {
        result = {
          protocolVersion: LIVE2D_EXPECTED_PROTOCOL_VERSION,
          role: LIVE2D_EXPECTED_EXECUTOR_ROLE,
          platform: process.platform,
          backend: 'stub-headless',
          features: ['headless-stub'],
        }
      } else if (frame.method === Live2dRpcMethod.SYSTEM_PING) {
        result = { pong: true, ts: Date.now() }
      }
      ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: frame.id, result }))
      if (frame.method === Live2dRpcMethod.SYSTEM_SHUTDOWN) ws.close()
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, DEFAULT_LIVE2D_HOST, resolve))
  const port = (httpServer.address() as AddressInfo).port

  return {
    port,
    emitNotification(method, params) {
      const payload = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params })
      for (const ws of sockets) {
        if (ws.readyState === ws.OPEN) ws.send(payload)
      }
    },
    async close() {
      for (const ws of sockets) ws.terminate()
      await new Promise<void>((resolve) => wsServer.close(() => resolve()))
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}

class FakeChildProcess extends EventEmitter implements ManagedLive2dChildProcess {
  readonly pid = 51_510
  exitCode: number | null = null
  killed = false

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    if (signal === 'SIGKILL' && this.exitCode === null) {
      this.exitCode = SIGKILL_EXIT_CODE
      this.emit('exit', this.exitCode, 'SIGKILL')
    }
    return true
  }
}

async function createMultiInstanceWorkspace(
  port1: number,
  port2: number,
): Promise<{
  readonly rootDir: string
  readonly configPath: string
  readonly kernel: KernelHandle
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-multi-'))
  await mkdir(path.join(rootDir, 'data', 'models'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_bg'), { recursive: true })

  const configPath = path.join(rootDir, 'elysia.config.json')
  const configDoc = {
    schemaVersion: 1,
    entries: [
      {
        id: PRIMARY_ENTRY_ID,
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          mode: Live2dExecutorMode.ATTACH,
          port: port1,
          window: {
            x: 10,
            y: 20,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            transparent: true,
            alwaysOnTop: true,
            locked: false,
          },
        },
      },
      {
        id: SECONDARY_ENTRY_ID,
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          mode: Live2dExecutorMode.ATTACH,
          port: port2,
          window: {
            x: 300,
            y: 400,
            width: 800,
            height: 1_000,
            transparent: true,
            alwaysOnTop: true,
            locked: false,
          },
        },
      },
    ],
  }
  await writeFile(configPath, `${JSON.stringify(configDoc, null, 2)}\n`, 'utf8')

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

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()
    if (fn !== undefined) await fn()
  }
})

describe('plugin-live2d security hardening & multi-instance writeback', () => {
  it('passes Bearer token exclusively via ELYSIA_LIVE2D_TOKEN env var with zero --token in CLI argv', async () => {
    const executor = await createMockExecutor(AUTH_TOKEN)
    cleanupCallbacks.push(() => executor.close())
    const workspace = await createMultiInstanceWorkspace(executor.port, executor.port + 1)

    let capturedArgs: readonly string[] = []
    let capturedOptions: Live2dProcessSpawnOptions | undefined
    let probeCalls = 0
    const fakeChild = new FakeChildProcess()

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        entryId: PRIMARY_ENTRY_ID,
        isHeadless: true,
        probeIntervalMs: FAST_PROBE_INTERVAL_MS,
        startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        probePort: async () => {
          probeCalls += 1
          return probeCalls >= 2
        },
        spawnProcess: (_binaryPath, args, options) => {
          capturedArgs = args
          capturedOptions = options
          return fakeChild
        },
      }),
      {
        mode: Live2dExecutorMode.MANAGED,
        executablePath: '/mock/elysia-live2d-executor',
        port: executor.port,
        token: AUTH_TOKEN,
      },
    )

    expect(capturedArgs).not.toContain('--token')
    expect(capturedArgs.some((arg) => arg.includes('--token'))).toBe(false)
    expect(capturedArgs.some((arg) => arg.includes(AUTH_TOKEN))).toBe(false)
    expect(capturedOptions?.env[LIVE2D_TOKEN_ENV_VAR]).toBe(AUTH_TOKEN)
  })

  it('refuses to connect or leak Bearer token in managed mode when an unmanaged listener already occupies the port', async () => {
    // Rogue third-party local listener squatting on the loopback port
    const leakedAuthHeaders: Array<string | undefined> = []
    let rogueUpgradeCount = 0
    const rogueServer = createServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    rogueServer.on('upgrade', (request, socket) => {
      rogueUpgradeCount += 1
      leakedAuthHeaders.push(request.headers.authorization)
      socket.destroy()
    })
    await new Promise<void>((resolve) => rogueServer.listen(0, DEFAULT_LIVE2D_HOST, resolve))
    const hijackedPort = (rogueServer.address() as AddressInfo).port
    cleanupCallbacks.push(() => new Promise<void>((resolve) => rogueServer.close(() => resolve())))

    const workspace = await createMultiInstanceWorkspace(hijackedPort, hijackedPort + 1)
    let spawnCount = 0

    await expect(
      workspace.kernel.mountRootChild(
        RootChildGroup.BUSINESS,
        createLive2dPlugin({
          rootDir: workspace.rootDir,
          entryId: PRIMARY_ENTRY_ID,
          probeIntervalMs: FAST_PROBE_INTERVAL_MS,
          startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
          spawnProcess: () => {
            spawnCount += 1
            return new FakeChildProcess()
          },
        }),
        {
          mode: Live2dExecutorMode.MANAGED,
          executablePath: '/mock/elysia-live2d-executor',
          port: hijackedPort,
          token: AUTH_TOKEN,
        },
      ),
    ).rejects.toMatchObject({
      code: Live2dErrorCode.EXECUTOR_START_FAILED,
    })

    expect(spawnCount).toBe(0)
    expect(rogueUpgradeCount).toBe(0)
    expect(leakedAuthHeaders).toEqual([])
  })

  it('targets exact entries[] index by entryId / loader fiber UID / port disambiguation and refuses ambiguous multi-instance writeback', async () => {
    const executor1 = await createMockExecutor(AUTH_TOKEN)
    const executor2 = await createMockExecutor(AUTH_TOKEN)
    cleanupCallbacks.push(
      () => executor1.close(),
      () => executor2.close(),
    )

    const workspace = await createMultiInstanceWorkspace(executor1.port, executor2.port)
    const entries = workspace.kernel.root.config.getSnapshot().data.entries

    // 1. Direct index resolution rules: explicit entryId > unique port > refuse ambiguous (-1)
    expect(findLive2dEntryIndex(entries, SECONDARY_ENTRY_ID)).toBe(1)
    expect(findLive2dEntryIndex(entries, PRIMARY_ENTRY_ID)).toBe(0)
    expect(findLive2dEntryIndex(entries, undefined, { port: executor2.port })).toBe(1)
    expect(findLive2dEntryIndex(entries, undefined, { port: 60_999 })).toBe(-1)
    expect(findLive2dEntryIndex(entries, undefined)).toBe(-1)

    // 2. Explicit entryId writes ONLY to entries[1] leaving entries[0] untouched
    const coordinator = new Live2dConfigWritebackCoordinator({
      configService: workspace.kernel.root.config,
      entryId: SECONDARY_ENTRY_ID,
      debounceMs: WRITEBACK_DEBOUNCE_MS,
    })
    coordinator.queueWindowMoved({ x: 910, y: 920 })
    const flushRes = await coordinator.flushNow()
    expect(flushRes.isWritten).toBe(true)
    coordinator.dispose()

    const afterDirect = workspace.kernel.root.config.getSnapshot().data.entries
    const firstWin = (afterDirect[0]?.config as { readonly window?: Record<string, unknown> })
      ?.window
    const secondWin = (afterDirect[1]?.config as { readonly window?: Record<string, unknown> })
      ?.window
    expect(firstWin?.x).toBe(10)
    expect(firstWin?.y).toBe(20)
    expect(secondWin?.x).toBe(910)
    expect(secondWin?.y).toBe(920)

    // 3. Auto-resolution via ctx.loader.getEntryFiberUid when runtimeOptions.entryId is omitted
    let secondaryFiberUid: number | null = null
    class StubLoaderService extends Service {
      static readonly provide = 'loader' as const
      constructor(ctx: Context) {
        super(ctx, 'loader')
      }
      getEntryFiberUid(id: string): number | null {
        if (id === PRIMARY_ENTRY_ID) return 999_999
        if (id === SECONDARY_ENTRY_ID && secondaryFiberUid !== null) return secondaryFiberUid
        return null
      }
      async reconcile() {
        return []
      }
    }
    await workspace.kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubLoaderService)

    const secondaryFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        writebackDebounceMs: WRITEBACK_DEBOUNCE_MS,
      }),
      {
        mode: Live2dExecutorMode.ATTACH,
        port: executor2.port,
        token: AUTH_TOKEN,
      },
    )
    secondaryFiberUid = secondaryFiber.uid

    executor2.emitNotification(Live2dNotificationMethod.WINDOW_MOVED, { x: 777, y: 666 })
    await waitForCondition(() => {
      const latest = workspace.kernel.root.config.getSnapshot().data.entries
      const w = (latest[1]?.config as { readonly window?: Record<string, unknown> })?.window
      return w?.x === 777 && w?.y === 666
    })

    const finalEntries = workspace.kernel.root.config.getSnapshot().data.entries
    const finalPrimaryWin = (
      finalEntries[0]?.config as { readonly window?: Record<string, unknown> }
    )?.window
    const finalSecondaryWin = (
      finalEntries[1]?.config as { readonly window?: Record<string, unknown> }
    )?.window
    expect(finalPrimaryWin?.x).toBe(10)
    expect(finalPrimaryWin?.y).toBe(20)
    expect(finalSecondaryWin?.x).toBe(777)
    expect(finalSecondaryWin?.y).toBe(666)
  })
})
