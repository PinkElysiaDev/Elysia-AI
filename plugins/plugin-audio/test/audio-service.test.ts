import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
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
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  AUDIO_VOLATILE_LEVELS_TOPIC,
  AudioChannel,
  type AudioDeviceInfo,
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  AudioExecutorMode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  type AudioLevelsFrame,
  type AudioProgressEvent,
  AudioRpcClient,
  AudioService,
  computeBackoffDelayMs,
  createAudioPlugin,
  DEFAULT_EXECUTOR_HOST,
  DEFAULT_EXECUTOR_PORT,
  EXPECTED_EXECUTOR_ROLE,
  EXPECTED_PROTOCOL_VERSION,
  ExecutorNotificationMethod,
  ExecutorProcessManager,
  ExecutorRpcMethod,
  isTcpPortListening,
  JSONRPC_METHOD_NOT_FOUND_CODE,
  JSONRPC_VERSION,
  type ManagedChildProcess,
  validateAudioSourceUrl,
  type WebuiAudioSeam,
  type WebuiRpcMethodSpecLike,
} from '../src/index.ts'

const SECRET_TOKEN_VALUE = 'secret-managed-executor-token-42'
const HTTP_STATUS_UNAUTHORIZED = 401
const TEST_MUSIC_VOLUME = 70
const TEST_VOICE_VOLUME = 100
const TEST_UPDATED_MUSIC_VOLUME = 50
const TEST_RPC_UPDATED_VOLUME = 65
const TEST_DUCKED_INITIAL_VOLUME = 21
const TEST_DUCKED_UPDATED_VOLUME = 15
const TEST_RELEASE_DELAY_MS = 60
const TEST_SEEK_POSITION_MS = 12_500
const TEST_PROGRESS_DELTA_MS = 1_000
const TEST_DURATION_MS = 180_000
const TEST_LEVEL_TS_FIRST = 123_456
const TEST_LEVEL_TS_SECOND = 123_489
const TEST_LEVEL_TS_MANUAL_FIRST = 200_000
const TEST_LEVEL_TS_MANUAL_SECOND = 200_033
const FAST_PROBE_INTERVAL_MS = 15
const FAST_STARTUP_TIMEOUT_MS = 400
const FAST_STALLED_TIMEOUT_MS = 45
const FAST_SHUTDOWN_TIMEOUT_MS = 80
const FAST_RECONNECT_BASE_MS = 40
const FAST_RECONNECT_MAX_MS = 120
const WAIT_POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_TIMEOUT_MS = 1_500

const MOCK_DEVICES: readonly AudioDeviceInfo[] = [
  { id: 'dev-default', name: 'WASAPI Speakers', isDefault: true },
  { id: 'dev-obs', name: 'VB-Cable Input', isDefault: false },
]

interface RecordedExecutorCall {
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

interface IncomingRpcFrame {
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface MockAudioExecutor {
  readonly port: number
  readonly calls: RecordedExecutorCall[]
  readonly getShutdownCount: () => number
  readonly getConnectionCount: () => number
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  dropConnections(): void
  close(): Promise<void>
}

interface MockAudioExecutorOptions {
  readonly token: string
  readonly shouldSupportPlayerDevice?: boolean
  readonly shouldWrapDevicesObject?: boolean
  readonly shouldIgnoreShutdown?: boolean
}

function attachBearerUpgradeGuard(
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

function sendMockRpcReply(ws: WebSocket, id: number, result: unknown): void {
  ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
}

function handleMockExecutorRpc(
  ws: WebSocket,
  frame: IncomingRpcFrame,
  options: MockAudioExecutorOptions,
  onShutdown: () => void,
): void {
  if (frame.method === ExecutorRpcMethod.SYSTEM_HELLO) {
    sendMockRpcReply(ws, frame.id, {
      protocolVersion: EXPECTED_PROTOCOL_VERSION,
      role: EXPECTED_EXECUTOR_ROLE,
      platform: process.platform,
      backend: 'mock-wasapi',
    })
    return
  }

  if (frame.method === ExecutorRpcMethod.SYSTEM_SHUTDOWN) {
    onShutdown()
    if (options.shouldIgnoreShutdown) return
    sendMockRpcReply(ws, frame.id, { ok: true })
    ws.close()
    return
  }

  if (frame.method === ExecutorRpcMethod.PLAYER_DEVICES) {
    const result = options.shouldWrapDevicesObject ? { devices: MOCK_DEVICES } : [...MOCK_DEVICES]
    sendMockRpcReply(ws, frame.id, result)
    return
  }

  if (
    frame.method === ExecutorRpcMethod.PLAYER_DEVICE &&
    options.shouldSupportPlayerDevice === false
  ) {
    ws.send(
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: frame.id,
        error: { code: JSONRPC_METHOD_NOT_FOUND_CODE, message: 'Method not found' },
      }),
    )
    return
  }

  sendMockRpcReply(ws, frame.id, { ok: true })
}

async function startMockAudioExecutor(
  options: MockAudioExecutorOptions,
): Promise<MockAudioExecutor> {
  const httpServer = createServer()
  const wsServer = new WebSocketServer({ noServer: true })
  const calls: RecordedExecutorCall[] = []
  let shutdownCount = 0
  let connectionCount = 0

  attachBearerUpgradeGuard(httpServer, wsServer, options.token)
  wsServer.on('connection', (ws: WebSocket) => {
    connectionCount += 1
    ws.on('message', (rawData: RawData) => {
      const frame = JSON.parse(rawData.toString()) as IncomingRpcFrame
      calls.push({ method: frame.method, params: frame.params })
      handleMockExecutorRpc(ws, frame, options, () => {
        shutdownCount += 1
      })
    })
  })

  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
  })
  const address = httpServer.address() as AddressInfo

  return {
    port: address.port,
    calls,
    getShutdownCount: () => shutdownCount,
    getConnectionCount: () => connectionCount,
    emitNotification(method, params) {
      const payload = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params })
      for (const client of wsServer.clients) client.send(payload)
    },
    dropConnections() {
      for (const client of wsServer.clients) client.terminate()
    },
    async close(): Promise<void> {
      for (const client of wsServer.clients) client.terminate()
      await new Promise<void>((resolveWs) => wsServer.close(() => resolveWs()))
      await new Promise<void>((resolveHttp) => httpServer.close(() => resolveHttp()))
    },
  }
}

class FakeManagedChild extends EventEmitter implements ManagedChildProcess {
  readonly pid = 42_424
  exitCode: number | null = null
  killed = false
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    this.killSignals.push(signal)
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, typeof signal === 'string' ? signal : null)
    }
    return true
  }

  simulateCrash(code: number): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

class MockWebuiControlPlaneService extends Service implements WebuiAudioSeam {
  static readonly provide = 'webui' as const
  static readonly inject = [] as const

  readonly reliableBroadcasts: Array<{ readonly topic: string; readonly payload: unknown }> = []
  readonly volatileBroadcasts: Array<{ readonly topic: string; readonly payload: unknown }> = []
  readonly registeredRpcs = new Map<string, WebuiRpcMethodSpecLike>()

  constructor(ctx: Context) {
    super(ctx, MockWebuiControlPlaneService.provide)
  }

  broadcast(topic: string, payload: unknown): number {
    this.reliableBroadcasts.push({ topic, payload })
    return this.reliableBroadcasts.length
  }

  broadcastVolatile(topic: string, payload: unknown): void {
    this.volatileBroadcasts.push({ topic, payload })
  }

  registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable {
    const key = `${spec.namespace}.${spec.method}`
    this.registeredRpcs.set(key, spec as WebuiRpcMethodSpecLike)
    return () => {
      this.registeredRpcs.delete(key)
    }
  }
}

async function createTestWorkspaceWithConfig(
  secrets: Readonly<Record<string, string>> = {},
): Promise<{ readonly dir: string; readonly kernel: KernelHandle }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-plugin-audio-'))
  const configPath = path.join(dir, 'elysia.config.json')
  const secretsPath = path.join(dir, 'data', 'secrets.json')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      runtime: {},
      database: { dialect: 'sqlite', url: ':memory:' },
      webui: { enabled: false },
      agent: {},
      entries: [],
    }),
    'utf8',
  )
  await writeFile(secretsPath, JSON.stringify({ version: 1, secrets }), 'utf8')

  const kernel = createKernel({ rootDir: dir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    secretsPath,
    redactor: kernel.redactor,
  })
  return { dir, kernel }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Condition did not become true within ${String(timeoutMs)}ms`)
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, WAIT_POLL_INTERVAL_MS))
  }
}

describe('AudioService (ctx.audio) full-chain integration, security, and process management', () => {
  const tempDirs: string[] = []
  const kernels: KernelHandle[] = []
  const executors: MockAudioExecutor[] = []

  afterEach(async () => {
    for (const kernel of kernels.splice(0)) await kernel.shutdown()
    for (const executor of executors.splice(0)) await executor.close()
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('mounts with inject:[config] (0 tables), isolates music/voice buses, and runs full Auto-Ducking with live volume update', async () => {
    expect(AudioService.provide).toBe('audio')
    expect(AudioService.inject).toEqual(['config'])

    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldSupportPlayerDevice: false,
      shouldWrapDevicesObject: true,
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig({
      'audio.executor_token': SECRET_TOKEN_VALUE,
    })
    tempDirs.push(dir)
    kernels.push(kernel)

    const endedEvents: AudioEndedEvent[] = []
    const progressEvents: AudioProgressEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))
    kernel.root.on(AUDIO_EVENT_PROGRESS, (event) => progressEvents.push(event))

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        musicVolume: TEST_MUSIC_VOLUME,
        voiceVolume: TEST_VOICE_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: TEST_RELEASE_DELAY_MS },
      },
    )

    const audio = kernel.root.audio
    expect(audio.connected).toBe(true)

    // Calling pause while idle must never leave a contradictory { playing: false, paused: true } state.
    await audio.pause(AudioChannel.MUSIC)
    expect(audio.getState().music).toMatchObject({ playing: false, paused: false })

    // Initial volumes synchronized on connect.
    expect(executor.calls).toContainEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.MUSIC, volume: TEST_MUSIC_VOLUME },
    })
    expect(executor.calls).toContainEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.VOICE, volume: TEST_VOICE_VOLUME },
    })

    // Device enumeration & fallback setDevice when executor returns -32601.
    expect(await audio.listDevices()).toEqual(MOCK_DEVICES)
    await audio.setDevice('dev-obs')

    // Start music bus.
    await audio.play({
      channel: AudioChannel.MUSIC,
      url: 'https://cdn.example.com/song.mp3',
      title: 'Starlight',
    })
    expect(executor.calls.at(-1)).toEqual({
      method: ExecutorRpcMethod.PLAYER_PLAY,
      params: {
        channel: AudioChannel.MUSIC,
        url: 'https://cdn.example.com/song.mp3',
        title: 'Starlight',
        volume: TEST_MUSIC_VOLUME,
        device: 'dev-obs',
      },
    })
    expect(audio.getState().music.playing).toBe(true)
    expect(audio.getState().voice.playing).toBe(false)

    // Start voice using legacy 'tts' alias -> normalizes to 'voice' and ducks music to 21.
    await audio.play({
      channel: 'tts',
      audioBase64: Buffer.from('RIFFmockwav').toString('base64'),
      format: 'wav',
      title: 'Greeting',
    })
    await waitUntil(() =>
      executor.calls.some(
        (call) =>
          call.method === ExecutorRpcMethod.PLAYER_VOLUME &&
          call.params?.channel === AudioChannel.MUSIC &&
          call.params?.volume === TEST_DUCKED_INITIAL_VOLUME,
      ),
    )

    // Manual music volume change during active ducking recalculates immediately to 50 * 0.3 = 15.
    await audio.setVolume(AudioChannel.MUSIC, TEST_UPDATED_MUSIC_VOLUME)
    expect(executor.calls.at(-1)).toEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.MUSIC, volume: TEST_DUCKED_UPDATED_VOLUME },
    })
    expect(audio.getState().music.volume).toBe(TEST_UPDATED_MUSIC_VOLUME)

    // Stopping voice must NOT stop music; music restores to updated user volume (50).
    await audio.stop(AudioChannel.VOICE)
    expect(audio.getState().voice.playing).toBe(false)
    expect(audio.getState().music.playing).toBe(true)

    await waitUntil(() =>
      executor.calls.some(
        (call) =>
          call.method === ExecutorRpcMethod.PLAYER_VOLUME &&
          call.params?.channel === AudioChannel.MUSIC &&
          call.params?.volume === TEST_UPDATED_MUSIC_VOLUME,
      ),
    )

    // Pause, resume, seek, progress, and ended events stay bus-isolated.
    await audio.pause(AudioChannel.MUSIC)
    expect(audio.getState().music.paused).toBe(true)
    await audio.resume(AudioChannel.MUSIC)
    expect(audio.getState().music.paused).toBe(false)
    await audio.seek(AudioChannel.MUSIC, TEST_SEEK_POSITION_MS)
    expect(audio.getState().music.positionMs).toBe(TEST_SEEK_POSITION_MS)

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_PROGRESS, {
      channel: AudioChannel.MUSIC,
      positionMs: TEST_SEEK_POSITION_MS + TEST_PROGRESS_DELTA_MS,
      durationMs: TEST_DURATION_MS,
    })
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.MUSIC,
      url: 'https://cdn.example.com/song.mp3',
      reason: AudioEndedReason.COMPLETED,
    })
    await waitUntil(() => endedEvents.length === 1 && progressEvents.length === 1)
    expect(audio.getState().music.playing).toBe(false)
    expect(audio.getState().music.durationMs).toBe(TEST_DURATION_MS)
  })

  it('blocks file:// traversal, uncreated root case variants, sibling prefix, UNC host, symlink escape, and unsafe schemes', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    // Verify uncreated allowed root directory is rejected even under Windows case-variant URLs.
    const uncreatedTtsRoot = path.join(dir, 'data', 'cache', 'tts')
    const uncreatedUpperUrl = pathToFileURL(path.join(dir, 'DATA', 'CACHE', 'TTS')).href
    await expect(
      validateAudioSourceUrl(uncreatedUpperUrl, [uncreatedTtsRoot]),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })

    const siblingDir = path.join(dir, 'data', 'cache', 'tts-evil')
    const outsideDir = path.join(dir, 'outside-secret')
    await mkdir(uncreatedTtsRoot, { recursive: true })
    await mkdir(siblingDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const allowedFile = path.join(uncreatedTtsRoot, 'hello.wav')
    const siblingFile = path.join(siblingDir, 'escape.wav')
    const secretFile = path.join(outsideDir, 'secret.wav')
    await writeFile(allowedFile, 'allowed-audio', 'utf8')
    await writeFile(siblingFile, 'sibling-audio', 'utf8')
    await writeFile(secretFile, 'secret-audio', 'utf8')

    // Create a directory junction (Windows) or symlink (POSIX) inside ttsCacheDir escaping to outsideDir.
    const symlinkDir = path.join(uncreatedTtsRoot, 'linked-outside')
    await symlink(outsideDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir')

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )

    const audio = kernel.root.audio
    const callCountBeforeSecurityTests = executor.calls.length

    await expect(audio.play({ channel: AudioChannel.VOICE })).rejects.toMatchObject({
      code: AudioErrorCode.INVALID_SOURCE,
    })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'javascript:alert(1)' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'ftp://example.com/a.mp3' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: `${pathToFileURL(allowedFile).href}%00.wav` }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'file://evil.example/share/a.wav' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: `${pathToFileURL(uncreatedTtsRoot).href}/../../../outside-secret/secret.wav`,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: `${pathToFileURL(uncreatedTtsRoot).href}/%2e%2e/%2e%2e/outside-secret/secret.wav`,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(siblingFile).href }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(uncreatedTtsRoot).href }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(path.join(dir, 'DATA', 'JUKEBOX')).href,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(path.join(symlinkDir, 'secret.wav')).href,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })

    expect(executor.calls.length).toBe(callCountBeforeSecurityTests)

    await audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(allowedFile).href })
    expect(executor.calls.at(-1)?.method).toBe(ExecutorRpcMethod.PLAYER_PLAY)
  })

  it('fans out 30Hz levels in memory with caller auto-cleanup and uses webui.broadcastVolatile without touching ring buffer', async () => {
    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldSupportPlayerDevice: true,
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const webuiFiber = kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MockWebuiControlPlaneService,
    )
    await webuiFiber
    const mockWebui = kernel.root.get('webui', true) as MockWebuiControlPlaneService

    await kernel.mountRootChild(RootChildGroup.BUSINESS, createAudioPlugin({ rootDir: dir }), {
      mode: AudioExecutorMode.ATTACH,
      port: executor.port,
      token: SECRET_TOKEN_VALUE,
    })

    expect([...mockWebui.registeredRpcs.keys()].sort()).toEqual([
      'audio.getState',
      'audio.listDevices',
      'audio.setDevice',
      'audio.setVolume',
    ])
    const rpcSetVolume = mockWebui.registeredRpcs.get('audio.setVolume')
    await rpcSetVolume?.handler({ channel: AudioChannel.MUSIC, volume: TEST_RPC_UPDATED_VOLUME })
    expect(kernel.root.audio.getState().music.volume).toBe(TEST_RPC_UPDATED_VOLUME)

    const consumerFrames: AudioLevelsFrame[] = []
    const consumerFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, {
      name: 'mock-live2d-consumer',
      inject: ['audio'] as const,
      apply(ctx: Context) {
        ctx.audio.subscribeLevels(() => {
          throw new Error('faulty subscriber isolated')
        })
        ctx.audio.subscribeLevels((frame) => {
          consumerFrames.push(frame)
        })
      },
    })
    await consumerFiber

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.2, peak: 0.4 },
      voice: { rms: 0.6, peak: 0.9 },
      ts: TEST_LEVEL_TS_FIRST,
    })
    await waitUntil(() => consumerFrames.length === 1)

    expect(consumerFrames[0]).toEqual({
      music: { rms: 0.2, peak: 0.4 },
      voice: { rms: 0.6, peak: 0.9 },
      ts: TEST_LEVEL_TS_FIRST,
    })
    expect(mockWebui.volatileBroadcasts).toEqual([
      { topic: AUDIO_VOLATILE_LEVELS_TOPIC, payload: consumerFrames[0] },
    ])
    expect(mockWebui.reliableBroadcasts).toEqual([])

    await consumerFiber.dispose()
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.1, peak: 0.2 },
      voice: { rms: 0.3, peak: 0.5 },
      ts: TEST_LEVEL_TS_SECOND,
    })
    await waitUntil(() => mockWebui.volatileBroadcasts.length === 2)
    expect(consumerFrames.length).toBe(1)
    expect(mockWebui.reliableBroadcasts).toEqual([])
  })

  it('handles managed spawn, exponential crash recovery, bus state reset, and 2s shutdown force-kill', async () => {
    expect(computeBackoffDelayMs(0)).toBe(5_000)
    expect(computeBackoffDelayMs(1)).toBe(10_000)
    expect(computeBackoffDelayMs(2)).toBe(20_000)
    expect(computeBackoffDelayMs(3)).toBe(40_000)
    expect(computeBackoffDelayMs(4)).toBe(60_000)
    expect(computeBackoffDelayMs(8)).toBe(60_000)

    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldIgnoreShutdown: true,
    })
    executors.push(executor)

    const spawnedChildren: FakeManagedChild[] = []
    const spawnedArgsList: Array<readonly string[]> = []
    let probeCounter = 0

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const stateEvents: AudioExecutorStateEvent[] = []
    kernel.root.on(AUDIO_EVENT_EXECUTOR_STATE, (event) => stateEvents.push(event))

    const audioFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        probeIntervalMs: FAST_PROBE_INTERVAL_MS,
        startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
        probePort: async () => {
          probeCounter += 1
          return probeCounter % 2 === 0
        },
        spawnProcess: (_binaryPath, args) => {
          spawnedArgsList.push(args)
          const child = new FakeManagedChild()
          spawnedChildren.push(child)
          return child
        },
      }),
      {
        mode: AudioExecutorMode.MANAGED,
        executablePath: '/mock/elysia-audio-executor',
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )
    await audioFiber

    expect(spawnedChildren.length).toBe(1)
    expect(spawnedArgsList[0]).toEqual([
      '--port',
      String(executor.port),
      '--token',
      SECRET_TOKEN_VALUE,
    ])
    expect(kernel.root.audio.connected).toBe(true)

    await kernel.root.audio.play({
      channel: AudioChannel.MUSIC,
      url: 'https://cdn.example.com/track.mp3',
    })
    expect(kernel.root.audio.getState().music.playing).toBe(true)

    spawnedChildren[0]?.simulateCrash(1)
    await waitUntil(
      () =>
        stateEvents.some((event) => event.state === AudioExecutorState.RECONNECTING) &&
        spawnedChildren.length === 2 &&
        kernel.root.audio.connected,
    )
    expect(kernel.root.audio.getState().music.playing).toBe(false)

    await audioFiber.dispose()
    expect(executor.getShutdownCount()).toBeGreaterThanOrEqual(1)
    expect(spawnedChildren[1]?.killed).toBe(true)
    expect(spawnedChildren[1]?.killSignals).toEqual(['SIGKILL'])
  })

  it('rejects managed startup cleanly when executablePath is missing or port never opens', async () => {
    const rpcClient = new AudioRpcClient({ port: DEFAULT_EXECUTOR_PORT, token: SECRET_TOKEN_VALUE })
    const missingBinaryManager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '',
      port: DEFAULT_EXECUTOR_PORT,
      token: SECRET_TOKEN_VALUE,
      rpcClient,
      probePort: async () => false,
    })

    await expect(missingBinaryManager.start()).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_START_FAILED,
    })

    const stalledChild = new FakeManagedChild()
    const timeoutManager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '/mock/stalled-executor',
      port: DEFAULT_EXECUTOR_PORT,
      token: SECRET_TOKEN_VALUE,
      rpcClient,
      probeIntervalMs: FAST_PROBE_INTERVAL_MS,
      startupTimeoutMs: FAST_STALLED_TIMEOUT_MS,
      probePort: async () => false,
      spawnProcess: () => stalledChild,
    })

    await expect(timeoutManager.start()).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_START_FAILED,
    })
    expect(stalledChild.killed).toBe(true)
    expect(stalledChild.killSignals).toEqual(['SIGKILL'])
  })

  it('supports direct AudioService default mount, attach reconnect without shutdown, manual subscribeLevels dispose, and TCP port probing', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    expect(await isTcpPortListening(DEFAULT_EXECUTOR_HOST, executor.port)).toBe(true)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const directFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, AudioService, {
      mode: AudioExecutorMode.ATTACH,
      port: executor.port,
      token: SECRET_TOKEN_VALUE,
    })
    await directFiber

    const manualFrames: AudioLevelsFrame[] = []
    const sentinelFrames: AudioLevelsFrame[] = []
    const disposeManual = kernel.root.audio.subscribeLevels((frame) => {
      manualFrames.push(frame)
    })
    const disposeSentinel = kernel.root.audio.subscribeLevels((frame) => {
      sentinelFrames.push(frame)
    })

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.3, peak: 0.5 },
      voice: { rms: 0.4, peak: 0.7 },
      ts: TEST_LEVEL_TS_MANUAL_FIRST,
    })
    await waitUntil(() => manualFrames.length === 1 && sentinelFrames.length === 1)

    // Idempotent manual dispose stops further delivery while sentinel verifies frame arrival.
    disposeManual()
    disposeManual()
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.3, peak: 0.5 },
      voice: { rms: 0.4, peak: 0.7 },
      ts: TEST_LEVEL_TS_MANUAL_SECOND,
    })
    await waitUntil(() => sentinelFrames.length === 2)
    expect(manualFrames.length).toBe(1)
    disposeSentinel()

    await directFiber.dispose()
    expect(executor.getShutdownCount()).toBe(0)

    const reconnectFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )
    await reconnectFiber
    const initialConnections = executor.getConnectionCount()
    executor.dropConnections()
    await waitUntil(
      () => executor.getConnectionCount() > initialConnections && kernel.root.audio.connected,
    )
    await reconnectFiber.dispose()
    expect(executor.getShutdownCount()).toBe(0)

    const closedPort = executor.port
    await executor.close()
    executors.pop()
    expect(await isTcpPortListening(DEFAULT_EXECUTOR_HOST, closedPort)).toBe(false)
  })
})
