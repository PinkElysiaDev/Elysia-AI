import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type Context,
  createKernel,
  definePlugin,
  ElysiaError,
  type KernelHandle,
  RootChildGroup,
} from '@elysia-ai/kernel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  Adapter,
  Bot,
  type BotCapabilities,
  type BotStatusEvent,
  type ChannelTarget,
  type Element,
  encodeJsonForm,
  h,
  INTERNAL_MEDIA_URI_PREFIX,
  LoginStatus,
  MessageEncoder,
  type PreparedSocket,
  ProtocolErrorCode,
  ProtocolService,
  redactUrlCredentials,
  type SendOptions,
  TempMediaStore,
  WsClientAdapter,
} from '../src/index.ts'

const TEST_CAPABILITIES: BotCapabilities = {
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4000,
  safeChunkLength: 3500,
  recommendedRatePerSec: 3,
}

const SILENT_LOG_DESTINATION = { write: (): void => {} }

const SHORT_RECONNECT_BASE_MS = 200
const FAST_RECONNECT_TEST_DELAY_MS = 50
const HEARTBEAT_TEST_INTERVAL_MS = 40
const HEARTBEAT_TEST_TIMEOUT_MS = 60
const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000
const REQUIRED_ALIVE_PING_COUNT = 3
const LONG_FAKE_TIMER_ADVANCE_MS = 60_000
const SHORT_MEDIA_TTL_MS = 30
const LONG_MEDIA_TTL_MS = 60_000
const SMALL_MEDIA_QUOTA_BYTES = 16
const CONCURRENT_MEDIA_CHUNK_BYTES = 10
const CONCURRENT_MEDIA_REQUESTS = 3
const SPILL_THRESHOLD_BYTES = 4
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_TIMEOUT_MS = 2_000
const FATAL_CLOSE_ADVANCE_MULTIPLIER = 5
const TRANSIENT_CLOSE_CODE = 1011
const FATAL_CLOSE_CODE = 4001

class StubEncoder extends MessageEncoder {
  private readonly items: Element[] = []

  protected override async visit(element: Element): Promise<void> {
    this.items.push(element)
  }

  protected override async flush(): Promise<void> {
    if (this.items.length === 0) return
    this.items.length = 0
    this.results.push('stub-msg-1')
  }
}

class StubBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities = TEST_CAPABILITIES

  constructor(ctx: Context, platform = 'onebot', botId = '10086') {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  override createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
    return new StubEncoder(this, target, options)
  }
}

class StubAdapter extends Adapter {
  readonly platform = 'onebot'
  stopCallCount = 0

  override async start(_signal: AbortSignal): Promise<void> {}

  override async stop(): Promise<void> {
    this.stopCallCount += 1
  }
}

class SyntheticWebSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING
  closeCalls: Array<{ readonly code?: number; readonly reason?: string }> = []
  pingCount = 0

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.on(type, listener)
  }

  ping(): void {
    this.pingCount += 1
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = WebSocket.CLOSED
  }

  triggerOpen(): void {
    this.readyState = WebSocket.OPEN
    this.emit('open', {})
  }

  triggerPong(): void {
    this.emit('pong')
  }

  triggerMessage(data: unknown): void {
    this.emit('message', { data })
  }

  triggerClose(code: number, reason = ''): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close', { code, reason })
  }
}

class SyntheticWsAdapter extends WsClientAdapter {
  readonly platform = 'synthetic'
  readonly sockets: SyntheticWebSocket[] = []
  readonly openedConnectionIds: number[] = []
  readonly receivedMessages: Array<{ readonly data: unknown; readonly connectionId: number }> = []
  readonly closedEvents: Array<{
    readonly code: number
    readonly reason: string
    readonly connectionId: number
  }> = []

  prepareHook?: (signal: AbortSignal) => Promise<PreparedSocket>

  protected override async prepareSocket(signal: AbortSignal): Promise<PreparedSocket> {
    if (this.prepareHook !== undefined) {
      return this.prepareHook(signal)
    }
    return { url: 'ws://127.0.0.1:9999/?access_token=topsecret123' }
  }

  protected override createSocket(_prepared: PreparedSocket): WebSocket {
    const socket = new SyntheticWebSocket()
    this.sockets.push(socket)
    return socket as unknown as WebSocket
  }

  protected override onOpen(_socket: WebSocket, connectionId: number): void {
    this.openedConnectionIds.push(connectionId)
  }

  protected override onMessage(data: unknown, connectionId: number): void {
    this.receivedMessages.push({ data, connectionId })
  }

  protected override onClose(code: number, reason: string, connectionId: number): void {
    this.closedEvents.push({ code, reason, connectionId })
  }
}

class RealLoopbackWsAdapter extends WsClientAdapter {
  readonly platform = 'loopback'
  private readonly targetUrl: string
  private readonly authHeader: string
  private readonly onOpenedCallback: () => void

  constructor(ctx: Context, targetUrl: string, authHeader: string, onOpenedCallback: () => void) {
    super(ctx, { baseDelayMs: SHORT_RECONNECT_BASE_MS, maxDelayMs: SHORT_RECONNECT_BASE_MS })
    this.targetUrl = targetUrl
    this.authHeader = authHeader
    this.onOpenedCallback = onOpenedCallback
  }

  protected override async prepareSocket(): Promise<PreparedSocket> {
    return {
      url: this.targetUrl,
      headers: {
        authorization: this.authHeader,
        'x-elysia-client': 'protocol-test',
      },
    }
  }

  protected override onOpen(): void {
    this.onOpenedCallback()
  }

  protected override onMessage(): void {}
}

class SyncThrowingWsAdapter extends WsClientAdapter {
  readonly platform = 'sync-throw'
  readonly openedConnectionIds: number[] = []
  readonly received: Array<{ readonly text: string; readonly connectionId: number }> = []
  private readonly targetUrl: string

  constructor(ctx: Context, targetUrl: string) {
    super(ctx, {
      baseDelayMs: FAST_RECONNECT_TEST_DELAY_MS,
      maxDelayMs: FAST_RECONNECT_TEST_DELAY_MS,
      jitterRatio: 0,
      heartbeatIntervalMs: 0,
    })
    this.targetUrl = targetUrl
  }

  protected override async prepareSocket(): Promise<PreparedSocket> {
    return { url: this.targetUrl }
  }

  protected override onOpen(_socket: WebSocket, connectionId: number): void {
    this.openedConnectionIds.push(connectionId)
    if (connectionId === 1) throw new Error('sync onOpen boom')
  }

  protected override onMessage(data: unknown, connectionId: number): void {
    const text = String(data)
    if (text === 'boom') throw new Error('sync onMessage boom')
    this.received.push({ text, connectionId })
  }

  protected override onClose(_code: number, _reason: string, connectionId: number): void {
    if (connectionId === 1) throw new Error('sync onClose boom')
  }
}

class HeartbeatLoopbackWsAdapter extends WsClientAdapter {
  readonly platform = 'heartbeat-loopback'
  readonly openedConnectionIds: number[] = []
  readonly closedCodes: number[] = []
  private readonly targetUrl: string

  constructor(ctx: Context, targetUrl: string) {
    super(ctx, {
      baseDelayMs: FAST_RECONNECT_TEST_DELAY_MS,
      maxDelayMs: FAST_RECONNECT_TEST_DELAY_MS,
      jitterRatio: 0,
      heartbeatIntervalMs: HEARTBEAT_TEST_INTERVAL_MS,
      heartbeatTimeoutMs: HEARTBEAT_TEST_TIMEOUT_MS,
    })
    this.targetUrl = targetUrl
  }

  protected override async prepareSocket(): Promise<PreparedSocket> {
    return { url: this.targetUrl }
  }

  protected override onOpen(_socket: WebSocket, connectionId: number): void {
    this.openedConnectionIds.push(connectionId)
  }

  protected override onMessage(): void {}

  protected override onClose(code: number): void {
    this.closedCodes.push(code)
  }
}

interface LoopbackWsFixture {
  readonly server: WebSocketServer
  readonly url: string
  close(): Promise<void>
}

async function startLoopbackWsServer(autoPong = true): Promise<LoopbackWsFixture> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (typeof address === 'string' || address === null) {
    throw new Error('Unexpected WebSocketServer address')
  }
  return {
    server,
    url: `ws://127.0.0.1:${address.port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

interface ProcessErrorTrap {
  readonly uncaught: unknown[]
  readonly unhandled: unknown[]
  dispose(): void
}

function installProcessErrorTrap(): ProcessErrorTrap {
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown): void => {
    uncaught.push(error)
  }
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  return {
    uncaught,
    unhandled,
    dispose: () => {
      process.off('uncaughtException', onUncaught)
      process.off('unhandledRejection', onUnhandled)
    },
  }
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = (): void => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition was not satisfied within ${timeoutMs}ms`))
        return
      }
      setTimeout(poll, POLL_INTERVAL_MS)
    }
    poll()
  })
}

describe('WsClientAdapter connectionId fence, ws headers, and URL redaction', () => {
  let kernel: KernelHandle

  beforeEach(() => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
  })

  afterEach(async () => {
    await kernel.shutdown()
  })

  it('redacts userinfo and sensitive query parameters while preserving safe params', () => {
    const redacted = redactUrlCredentials(
      'wss://alice:s3cr3t@example.com:8443/ws?access_token=topsecret123&apiKey=abc&room=42',
    )
    expect(redacted).not.toContain('s3cr3t')
    expect(redacted).not.toContain('topsecret123')
    expect(redacted).not.toContain('abc')
    expect(redacted).toContain('room=42')
    expect(redactUrlCredentials('not a valid url')).toBe('[INVALID_URL_REDACTED]')
  })

  it('forwards custom HTTP Authorization headers via Node ws library and redacts logged tokens', async () => {
    const capturedHeaders: Array<Record<string, string | string[] | undefined>> = []
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || address === null) {
      throw new Error('Unexpected WebSocketServer address')
    }

    server.on('connection', (ws, request) => {
      capturedHeaders.push({ ...request.headers })
      ws.close(1000, 'verified')
    })

    let isOpened = false
    const controller = new AbortController()
    const adapter = new RealLoopbackWsAdapter(
      kernel.root,
      `ws://127.0.0.1:${address.port}/?access_token=supersecret999`,
      'Bearer ws-header-token-42',
      () => {
        isOpened = true
      },
    )

    try {
      await adapter.start(controller.signal)
      await waitForCondition(() => isOpened && capturedHeaders.length === 1)
      expect(capturedHeaders[0]?.authorization).toBe('Bearer ws-header-token-42')
      expect(capturedHeaders[0]?.['x-elysia-client']).toBe('protocol-test')

      const logText = JSON.stringify(kernel.logBuffer.queryAfter(0).items)
      expect(logText).toContain('connecting websocket')
      expect(logText).not.toContain('supersecret999')
    } finally {
      await adapter.stop()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('ignores stale close and message callbacks from superseded connectionId epochs', async () => {
    const controller = new AbortController()
    const adapter = new SyntheticWsAdapter(kernel.root, {
      baseDelayMs: SHORT_RECONNECT_BASE_MS,
      maxDelayMs: SHORT_RECONNECT_BASE_MS,
      jitterRatio: 0,
    })

    await adapter.start(controller.signal)
    expect(adapter.sockets).toHaveLength(1)
    const firstSocket = adapter.sockets[0]
    if (firstSocket === undefined) throw new Error('expected first socket')
    firstSocket.triggerOpen()
    await Promise.resolve()
    expect(adapter.openedConnectionIds).toEqual([1])

    // Start a fresh dial (simulating reconnect to epoch 2) while socket 1 still holds stale listeners.
    await adapter.start(controller.signal)
    expect(adapter.sockets).toHaveLength(2)
    expect(firstSocket.closeCalls).toHaveLength(1)
    const secondSocket = adapter.sockets[1]
    if (secondSocket === undefined) throw new Error('expected second socket')
    secondSocket.triggerOpen()
    await Promise.resolve()
    expect(adapter.openedConnectionIds).toEqual([1, 2])

    // Delayed events from stale socket 1 must NOT reach handlers or close socket 2.
    firstSocket.triggerMessage('stale-payload')
    firstSocket.triggerClose(1006, 'late close from epoch 1')
    await Promise.resolve()

    expect(adapter.receivedMessages).toEqual([])
    expect(adapter.closedEvents).toEqual([])
    expect(adapter.sockets).toHaveLength(2)
    expect(secondSocket.readyState).toBe(WebSocket.OPEN)

    // Active socket 2 messages still arrive cleanly.
    secondSocket.triggerMessage('fresh-payload')
    await Promise.resolve()
    expect(adapter.receivedMessages).toEqual([{ data: 'fresh-payload', connectionId: 2 }])

    await adapter.stop()
    expect(secondSocket.closeCalls).toHaveLength(1)
  })

  it('halts auto-reconnect on fatal close codes and reconnects on transient closes', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const adapter = new SyntheticWsAdapter(kernel.root, {
      baseDelayMs: SHORT_RECONNECT_BASE_MS,
      maxDelayMs: SHORT_RECONNECT_BASE_MS,
      jitterRatio: 0,
      fatalCloseCodes: [FATAL_CLOSE_CODE],
    })

    try {
      await adapter.start(controller.signal)
      const firstSocket = adapter.sockets[0]
      if (firstSocket === undefined) throw new Error('expected first socket')
      firstSocket.triggerOpen()
      firstSocket.triggerClose(TRANSIENT_CLOSE_CODE, 'transient error')

      await vi.advanceTimersByTimeAsync(SHORT_RECONNECT_BASE_MS)
      expect(adapter.sockets).toHaveLength(2)

      const secondSocket = adapter.sockets[1]
      if (secondSocket === undefined) throw new Error('expected second socket')
      secondSocket.triggerOpen()
      secondSocket.triggerClose(FATAL_CLOSE_CODE, 'invalid token')

      await vi.advanceTimersByTimeAsync(SHORT_RECONNECT_BASE_MS * FATAL_CLOSE_ADVANCE_MULTIPLIER)
      expect(adapter.sockets).toHaveLength(2)
    } finally {
      await adapter.stop()
      vi.useRealTimers()
    }
  })

  it('aborts in-flight prepareSocket cleanly if stop() runs before dial resolves', async () => {
    const controller = new AbortController()
    const adapter = new SyntheticWsAdapter(kernel.root)
    const prepareDeferred = { release: null as (() => void) | null }
    adapter.prepareHook = () =>
      new Promise<PreparedSocket>((resolve) => {
        prepareDeferred.release = () => resolve({ url: 'ws://127.0.0.1:9999' })
      })

    const startPromise = adapter.start(controller.signal)
    await waitForCondition(() => prepareDeferred.release !== null)
    await adapter.stop()
    prepareDeferred.release?.()
    await startPromise

    expect(adapter.sockets).toHaveLength(0)
  })

  it('catches synchronous createSocket errors, redacts logs, and schedules reconnect safely', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let dialCount = 0

    class FailingSocketAdapter extends WsClientAdapter {
      readonly platform = 'bad-url'

      protected override async prepareSocket(): Promise<PreparedSocket> {
        dialCount += 1
        return { url: 'not-a-valid-ws-url?token=secret777' }
      }

      protected override onOpen(): void {}
      protected override onMessage(): void {}
    }

    const adapter = new FailingSocketAdapter(kernel.root, {
      baseDelayMs: SHORT_RECONNECT_BASE_MS,
      maxDelayMs: SHORT_RECONNECT_BASE_MS,
      jitterRatio: 0,
    })

    try {
      await expect(adapter.start(controller.signal)).resolves.toBeUndefined()
      expect(dialCount).toBe(1)

      await vi.advanceTimersByTimeAsync(SHORT_RECONNECT_BASE_MS)
      expect(dialCount).toBe(2)

      const logText = JSON.stringify(kernel.logBuffer.queryAfter(0).items)
      expect(logText).toContain('createSocket failed')
      expect(logText).not.toContain('secret777')
    } finally {
      await adapter.stop()
      vi.useRealTimers()
    }
  })

  it('guards synchronous throws in onOpen, onMessage, and onClose without uncaughtException', async () => {
    const fixture = await startLoopbackWsServer()
    const serverSockets: WebSocket[] = []
    fixture.server.on('connection', (ws) => {
      serverSockets.push(ws)
      if (serverSockets.length === 1) {
        ws.send('boom')
        ws.send('after-boom')
        return
      }
      ws.send('after-reconnect')
    })

    const errorTrap = installProcessErrorTrap()
    const controller = new AbortController()
    const adapter = new SyncThrowingWsAdapter(kernel.root, fixture.url)

    try {
      await adapter.start(controller.signal)
      await waitForCondition(() => adapter.received.some((item) => item.text === 'after-boom'))
      serverSockets[0]?.close(TRANSIENT_CLOSE_CODE, 'trigger sync onClose throw')

      await waitForCondition(() => adapter.received.some((item) => item.text === 'after-reconnect'))
      expect(adapter.openedConnectionIds).toEqual([1, 2])
      expect(errorTrap.uncaught).toEqual([])
      expect(errorTrap.unhandled).toEqual([])

      const logText = JSON.stringify(kernel.logBuffer.queryAfter(0).items)
      expect(logText).toContain('onOpen handler error')
      expect(logText).toContain('onMessage handler error')
      expect(logText).toContain('onClose handler error')
    } finally {
      errorTrap.dispose()
      await adapter.stop()
      await fixture.close()
    }
  })

  it('closes silent zombie sockets via base heartbeat watchdog and stays online when pong arrives', async () => {
    const fixture = await startLoopbackWsServer(false)
    const serverConnections: Array<{
      pingsReceived: number
      closeCode: number | null
      closeReason: string
    }> = []
    fixture.server.on('connection', (ws) => {
      const connIndex = serverConnections.length
      const record = { pingsReceived: 0, closeCode: null as number | null, closeReason: '' }
      serverConnections.push(record)
      ws.on('ping', (payload) => {
        record.pingsReceived += 1
        // Connection #1 stays silent to trigger watchdog timeout; connection #2 answers pong.
        if (connIndex >= 1) ws.pong(payload)
      })
      ws.on('close', (code, reason) => {
        record.closeCode = code
        record.closeReason = reason.toString('utf8')
      })
    })

    const controller = new AbortController()
    const adapter = new HeartbeatLoopbackWsAdapter(kernel.root, fixture.url)

    try {
      await adapter.start(controller.signal)
      await waitForCondition(
        () =>
          adapter.openedConnectionIds.length >= 2 &&
          (serverConnections[1]?.pingsReceived ?? 0) >= REQUIRED_ALIVE_PING_COUNT,
      )

      expect(serverConnections[0]?.pingsReceived).toBeGreaterThanOrEqual(1)
      expect(serverConnections[0]?.closeCode).toBe(HEARTBEAT_TIMEOUT_CLOSE_CODE)
      expect(serverConnections[0]?.closeReason).toBe('heartbeat timeout')
      expect(adapter.closedCodes).toEqual([HEARTBEAT_TIMEOUT_CLOSE_CODE])
      expect(adapter.openedConnectionIds).toEqual([1, 2])
      expect(serverConnections).toHaveLength(2)
      expect(serverConnections[1]?.closeCode).toBeNull()
    } finally {
      await adapter.stop()
      await fixture.close()
    }
  })

  it('disables base heartbeat watchdog when heartbeatIntervalMs is 0 and clears timers on stop', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const disabledAdapter = new SyntheticWsAdapter(kernel.root, {
      heartbeatIntervalMs: 0,
      heartbeatTimeoutMs: HEARTBEAT_TEST_TIMEOUT_MS,
    })
    const activeAdapter = new SyntheticWsAdapter(kernel.root, {
      heartbeatIntervalMs: HEARTBEAT_TEST_INTERVAL_MS,
      heartbeatTimeoutMs: HEARTBEAT_TEST_TIMEOUT_MS,
    })

    try {
      await disabledAdapter.start(controller.signal)
      const disabledSocket = disabledAdapter.sockets[0]
      if (disabledSocket === undefined) throw new Error('expected disabled socket')
      disabledSocket.triggerOpen()
      await vi.advanceTimersByTimeAsync(LONG_FAKE_TIMER_ADVANCE_MS)
      expect(disabledSocket.pingCount).toBe(0)
      expect(disabledSocket.closeCalls).toEqual([])

      await activeAdapter.start(controller.signal)
      const activeSocket = activeAdapter.sockets[0]
      if (activeSocket === undefined) throw new Error('expected active socket')
      activeSocket.triggerOpen()
      await vi.advanceTimersByTimeAsync(HEARTBEAT_TEST_INTERVAL_MS)
      expect(activeSocket.pingCount).toBe(1)
      activeSocket.triggerPong()
      await activeAdapter.stop()

      await vi.advanceTimersByTimeAsync(LONG_FAKE_TIMER_ADVANCE_MS)
      expect(activeSocket.pingCount).toBe(1)
      expect(activeSocket.closeCalls).toHaveLength(1)
    } finally {
      await disabledAdapter.stop()
      await activeAdapter.stop()
      vi.useRealTimers()
    }
  })
})

describe('ProtocolService lifecycle, ctx.effect auto-cleanup, and TempMediaStore', () => {
  let kernel: KernelHandle

  beforeEach(async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  })

  afterEach(async () => {
    await kernel.shutdown()
  })

  it('auto-stops adapters, unregisters bots, emits offline status, and rejects sends on plugin dispose', async () => {
    const statusEvents: BotStatusEvent[] = []
    kernel.root.on('protocol/bot-status', (event) => {
      statusEvents.push(event)
    })

    const state: { adapter: StubAdapter | null; bot: StubBot | null } = {
      adapter: null,
      bot: null,
    }

    const adapterPlugin = definePlugin({
      name: 'test-onebot-adapter',
      inject: ['protocol'] as const,
      apply(ctx) {
        state.adapter = new StubAdapter(ctx)
        state.bot = new StubBot(ctx, 'onebot', '10086')
        ctx.protocol.registerAdapter(state.adapter)
        ctx.protocol.registerBot(state.bot)
        state.bot.setStatus(LoginStatus.ONLINE)
      },
    })

    const childFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, adapterPlugin)
    const target: ChannelTarget = {
      platform: 'onebot',
      botId: '10086',
      channelId: 'group-1',
      guildId: 'group-1',
      isDirect: false,
    }

    expect(kernel.root.protocol.getBot('onebot', '10086')).toBe(state.bot)
    expect(
      kernel.root.protocol.listBots({ platform: 'onebot', status: LoginStatus.ONLINE }),
    ).toHaveLength(1)
    expect(kernel.root.protocol.listAdapters()).toHaveLength(1)

    const sendResult = await kernel.root.protocol.send(target, 'hello world')
    expect(sendResult.messageIds).toEqual(['stub-msg-1'])

    const encoded = await kernel.root.protocol.encode(target, h.markdown('**preview**'))
    expect(encoded).toEqual([h.text('preview')])

    // Duplicate registration of the same (platform, botId) must fail with PROTO_BOT_CONFLICT.
    expect(() =>
      kernel.root.protocol.registerBot(new StubBot(kernel.root, 'onebot', '10086')),
    ).toThrowError(ElysiaError)

    await childFiber.dispose()

    expect(state.adapter?.stopCallCount).toBe(1)
    expect(kernel.root.protocol.getBot('onebot', '10086')).toBeUndefined()
    expect(kernel.root.protocol.listBots()).toHaveLength(0)
    expect(kernel.root.protocol.listAdapters()).toHaveLength(0)
    expect(statusEvents.map((event) => event.status)).toEqual([
      LoginStatus.ONLINE,
      LoginStatus.DISCONNECTING,
      LoginStatus.OFFLINE,
    ])

    let caughtCode: string | undefined
    try {
      await kernel.root.protocol.send(target, 'after-dispose')
    } catch (error: unknown) {
      caughtCode = ElysiaError.is(error) ? error.code : undefined
    }
    expect(caughtCode).toBe(ProtocolErrorCode.BOT_OFFLINE)
  })

  it('registers, resolves, expires, and auto-disposes temporary media on plugin unload', async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    let mediaUri = ''

    const mediaProducer = definePlugin({
      name: 'media-producer',
      inject: ['protocol'] as const,
      async apply(ctx) {
        const handle = await ctx.protocol.registerMedia(payload, {
          filename: 'chart.png',
          mime: 'image/png',
          ttlMs: LONG_MEDIA_TTL_MS,
        })
        mediaUri = handle.uri
      },
    })

    const producerFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, mediaProducer)
    expect(mediaUri.startsWith(INTERNAL_MEDIA_URI_PREFIX)).toBe(true)
    expect(kernel.root.protocol.getMediaStats()).toEqual({
      totalBytes: payload.byteLength,
      entryCount: 1,
    })

    const resolved = await kernel.root.protocol.resolveMedia(mediaUri)
    expect(Array.from(resolved.data)).toEqual(Array.from(payload))
    expect(resolved.mime).toBe('image/png')
    expect(resolved.filename).toBe('chart.png')

    await producerFiber.dispose()
    expect(kernel.root.protocol.getMediaStats()).toEqual({ totalBytes: 0, entryCount: 0 })
    await expect(kernel.root.protocol.resolveMedia(mediaUri)).rejects.toMatchObject({
      code: ProtocolErrorCode.MEDIA_NOT_FOUND,
      httpStatus: 404,
    })
  })

  it('enforces TTL, size quotas, temp-file spill cleanup, data URIs, and encodeJsonForm upgrade', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-protocol-media-'))
    const store = new TempMediaStore({
      totalQuotaBytes: SMALL_MEDIA_QUOTA_BYTES,
      defaultMaxBytes: SMALL_MEDIA_QUOTA_BYTES,
      tempDir,
      spillThresholdBytes: SPILL_THRESHOLD_BYTES,
    })

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.enqueue(new Uint8Array([4, 5, 6]))
          controller.close()
        },
      })

      const spilledHandle = await store.register(stream, {
        filename: 'spill.bin',
        mime: 'application/octet-stream',
        ttlMs: SHORT_MEDIA_TTL_MS,
      })
      expect(await readdir(tempDir)).toHaveLength(1)

      const restored = await store.resolve(spilledHandle.uri)
      expect(Array.from(restored.data)).toEqual([1, 2, 3, 4, 5, 6])

      // Exceeding per-asset or total quota rejects with PROTO_MEDIA_TOO_LARGE (413).
      await expect(
        store.register(new Uint8Array(SMALL_MEDIA_QUOTA_BYTES + 1), {
          filename: 'too-big.bin',
          mime: 'application/octet-stream',
        }),
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.MEDIA_TOO_LARGE,
        httpStatus: 413,
      })

      // Deterministically advance fake clock past TTL to verify memory and disk eviction.
      await vi.advanceTimersByTimeAsync(SHORT_MEDIA_TTL_MS + 1)
      expect(store.totalBytes).toBe(0)
      await expect(store.resolve(spilledHandle.uri)).rejects.toMatchObject({
        code: ProtocolErrorCode.MEDIA_NOT_FOUND,
      })

      // Path traversal and forbidden URI schemes are rejected immediately.
      await expect(store.resolve('internal:media/../../etc/passwd')).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
      })
      await expect(store.resolve('file:///etc/passwd')).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
      })

      // Inline data URI resolution works for base64 payloads.
      const dataResolved = await store.resolve('data:text/plain;base64,SGVsbG8=')
      expect(Buffer.from(dataResolved.data).toString('utf8')).toBe('Hello')
      expect(dataResolved.mime).toBe('text/plain')

      // JsonForm keeps scalar payloads as JSON and upgrades binary payloads to FormData.
      const jsonEncoded = encodeJsonForm({ channel_id: '100', content: 'hi' })
      expect(typeof jsonEncoded.body).toBe('string')
      expect(jsonEncoded.headers['content-type']).toContain('application/json')

      const multipartEncoded = encodeJsonForm({
        channel_id: '100',
        file: { data: new Uint8Array([1, 2, 3]), filename: 'demo.png', mime: 'image/png' },
      })
      expect(multipartEncoded.body).toBeInstanceOf(FormData)
      expect(multipartEncoded.headers).toEqual({})
      const uploadedEntry = (multipartEncoded.body as FormData).get('file') as File
      expect(uploadedEntry.name).toBe('demo.png')
      expect(uploadedEntry.type).toBe('image/png')
    } finally {
      vi.useRealTimers()
      store.disposeAll()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('prevents concurrent quota overshoot, validates maxBytes, handles disposeAll races and ENOENT', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-protocol-race-'))
    const store = new TempMediaStore({
      totalQuotaBytes: SMALL_MEDIA_QUOTA_BYTES,
      defaultMaxBytes: SMALL_MEDIA_QUOTA_BYTES,
      tempDir,
      spillThresholdBytes: SPILL_THRESHOLD_BYTES,
    })

    try {
      // NaN / non-positive maxBytes must be rejected rather than bypassing byte checks.
      await expect(
        store.register(new Uint8Array(CONCURRENT_MEDIA_CHUNK_BYTES), {
          filename: 'nan.bin',
          mime: 'application/octet-stream',
          maxBytes: Number.NaN,
        }),
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
        httpStatus: 400,
      })

      // 3 concurrent 10-byte spilled registrations against a 16-byte quota: only 1 may succeed.
      const outcomes = await Promise.allSettled(
        Array.from({ length: CONCURRENT_MEDIA_REQUESTS }, (_unused, index) =>
          store.register(new Uint8Array(CONCURRENT_MEDIA_CHUNK_BYTES).fill(index + 1), {
            filename: `c-${index}.bin`,
            mime: 'application/octet-stream',
          }),
        ),
      )
      const fulfilled = outcomes.filter((item) => item.status === 'fulfilled')
      const rejected = outcomes.filter((item) => item.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(CONCURRENT_MEDIA_REQUESTS - 1)
      expect(store.totalBytes).toBe(CONCURRENT_MEDIA_CHUNK_BYTES)
      expect(await readdir(tempDir)).toHaveLength(1)

      // External deletion of spilled file converts ENOENT into PROTO_MEDIA_NOT_FOUND (404) & cleans up.
      const activeHandle = fulfilled[0]?.value
      if (activeHandle === undefined) throw new Error('expected active handle')
      await rm(path.join(tempDir, `${activeHandle.token}.bin`), { force: true })
      await expect(store.resolve(activeHandle.uri)).rejects.toMatchObject({
        code: ProtocolErrorCode.MEDIA_NOT_FOUND,
        httpStatus: 404,
      })
      expect(store.totalBytes).toBe(0)
      expect(store.entryCount).toBe(0)

      // disposeAll() racing both before and during in-flight disk spill leaks zero entries/files.
      const pendingBeforeSpill = store.register(new Uint8Array(CONCURRENT_MEDIA_CHUNK_BYTES), {
        filename: 'race-before-spill.bin',
        mime: 'application/octet-stream',
      })
      store.disposeAll()
      await expect(pendingBeforeSpill).rejects.toMatchObject({
        code: ProtocolErrorCode.MEDIA_NOT_FOUND,
        httpStatus: 404,
      })

      const pendingDuringSpill = store.register(new Uint8Array(CONCURRENT_MEDIA_CHUNK_BYTES), {
        filename: 'race-during-spill.bin',
        mime: 'application/octet-stream',
      })
      await Promise.resolve()
      store.disposeAll()
      await expect(pendingDuringSpill).rejects.toMatchObject({
        code: ProtocolErrorCode.MEDIA_NOT_FOUND,
        httpStatus: 404,
      })
      expect(store.totalBytes).toBe(0)
      expect(store.entryCount).toBe(0)
      expect(await readdir(tempDir)).toHaveLength(0)
    } finally {
      store.disposeAll()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
