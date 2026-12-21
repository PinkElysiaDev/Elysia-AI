import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  AGENT_TURN_DELTA_VOLATILE_TOPIC,
  ALL_WS_TOPICS,
  EventSeqRingBuffer,
  WebuiServiceImpl,
  WS_CLOSE_SLOW_CONSUMER,
  type WsClientFrame,
  type WsServerFrame,
  WsTopic,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const SMALL_REPLAY_CAPACITY = 10
const VOLATILE_BURST_COUNT = 25
const LOG_FLOOD_COUNT = 250
const BASELINE_LOGS_LIMIT = 200
const HTTP_STATUS_NOT_FOUND = 404
const DEFAULT_FRAME_WAIT_MS = 3_000

interface WsTestHarness {
  readonly rootDir: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly wsUrl: string
  readonly cookiePair: string
}

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()
    try {
      await fn?.()
    } catch {
      // Ensure remaining temp dirs and kernels still tear down cleanly.
    }
  }
})

class BufferedWsClient {
  readonly socket: WebSocket
  readonly receivedFrames: WsServerFrame[] = []
  private readonly waiters: Array<{
    readonly predicate: (frame: WsServerFrame) => boolean
    readonly resolve: (frame: WsServerFrame) => void
    readonly reject: (error: Error) => void
    readonly timer: ReturnType<typeof setTimeout>
  }> = []

  constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsServerFrame
      this.receivedFrames.push(frame)
      for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
        const waiter = this.waiters[index]
        if (waiter?.predicate(frame)) {
          clearTimeout(waiter.timer)
          this.waiters.splice(index, 1)
          waiter.resolve(frame)
        }
      }
    })
  }

  send(frame: WsClientFrame): void {
    this.socket.send(JSON.stringify(frame))
  }

  waitForFrame(
    predicate: (frame: WsServerFrame) => boolean,
    timeoutMs: number = DEFAULT_FRAME_WAIT_MS,
  ): Promise<WsServerFrame> {
    const existing = this.receivedFrames.find(predicate)
    if (existing !== undefined) return Promise.resolve(existing)

    return new Promise<WsServerFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((item) => item.resolve === resolve)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(
          new Error(
            `Timed out waiting for WS frame after ${String(timeoutMs)}ms (received=${JSON.stringify(this.receivedFrames)})`,
          ),
        )
      }, timeoutMs)
      this.waiters.push({ predicate, resolve, reject, timer })
    })
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return
    await new Promise<void>((resolve) => {
      this.socket.once('close', () => resolve())
      this.socket.close()
    })
  }
}

async function openAuthenticatedWs(
  wsUrl: string,
  headers: Readonly<Record<string, string>>,
): Promise<BufferedWsClient> {
  const socket = new WebSocket(wsUrl, { headers })
  const client = new BufferedWsClient(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return client
}

async function expectUpgradeRejected(
  wsUrl: string,
  headers: Readonly<Record<string, string>>,
  expectedStatus: number,
): Promise<void> {
  const actualStatus = await new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(wsUrl, { headers })
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0)
      socket.terminate()
    })
    socket.once('open', () => {
      socket.terminate()
      reject(new Error('Expected WebSocket upgrade to be rejected'))
    })
    socket.once('error', () => {
      // Expected after unexpected-response closes socket.
    })
  })
  expect(actualStatus).toBe(expectedStatus)
}

async function createWsHarness(options?: {
  readonly replayBufferSize?: number
  readonly maxBufferedBytes?: number
  readonly volatileMaxBufferedBytes?: number
}): Promise<WsTestHarness> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-ws-'))
  activeCleanups.push(() =>
    rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  )
  const configPath = path.join(rootDir, 'elysia.config.json')
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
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
      clientBuildHash: 'sha256-test-build-001',
      ws: {
        replayBufferSize: options?.replayBufferSize ?? SMALL_REPLAY_CAPACITY,
        maxBufferedBytes: options?.maxBufferedBytes,
        volatileMaxBufferedBytes: options?.volatileMaxBufferedBytes,
        heartbeatMs: 60_000,
      },
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const baseUrl = webui.baseUrl
  const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
  if (baseUrl === null || bootstrapToken === null) {
    throw new Error('Expected WebuiServiceImpl baseUrl and bootstrapToken')
  }

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: bootstrapToken }),
  })
  const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const wsUrl = `${baseUrl.replace('http://', 'ws://')}/api/ws`

  return { rootDir, kernel, webui, baseUrl, wsUrl, cookiePair }
}

describe('EventSeqRingBuffer & /api/ws Incremental Sync / Volatile Backpressure', () => {
  it('enforces exact cursor replay bounds and window overflow in EventSeqRingBuffer', () => {
    const ring = new EventSeqRingBuffer(5)
    for (let index = 1; index <= 8; index += 1) {
      ring.push(WsTopic.PLUGIN_DELTA, { index })
    }
    expect(ring.oldestSeq).toBe(4)
    expect(ring.currentSeq).toBe(8)

    const topics = new Set<WsTopic>([WsTopic.PLUGIN_DELTA])
    const exactBoundary = ring.queryReplay(3, topics)
    expect(exactBoundary.ok).toBe(true)
    if (exactBoundary.ok) {
      expect(exactBoundary.frames.map((frame) => frame.seq)).toEqual([4, 5, 6, 7, 8])
    }

    const expired = ring.queryReplay(2, topics)
    expect(expired.ok).toBe(false)
    if (!expired.ok) {
      expect(expired.reason).toBe('cursor_expired')
    }
  })

  it('rejects unauthenticated and CSWSH cross-origin /api/ws upgrades prior to handshake', async () => {
    const harness = await createWsHarness()

    await expectUpgradeRejected(harness.wsUrl, { Origin: harness.baseUrl }, 401)
    await expectUpgradeRejected(
      harness.wsUrl,
      { Cookie: harness.cookiePair, Origin: 'https://evil.example' },
      403,
    )
    await expectUpgradeRejected(harness.wsUrl, { Cookie: harness.cookiePair }, 403)
  })

  it('replays missed seq frames gaplessly on reconnect and emits baseline_required on overflow or epoch change', async () => {
    const harness = await createWsHarness({ replayBufferSize: SMALL_REPLAY_CAPACITY })
    const headers = { Cookie: harness.cookiePair, Origin: harness.baseUrl }

    const client1 = await openAuthenticatedWs(harness.wsUrl, headers)
    client1.send({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS })
    const baselineFrame = await client1.waitForFrame((frame) => frame.type === 'baseline')
    expect(baselineFrame.type).toBe('baseline')
    if (baselineFrame.type === 'baseline') {
      expect(baselineFrame.clientBuildHash).toBe('sha256-test-build-001')
      expect(baselineFrame.serverEpoch).toBe(harness.webui.serverEpoch)
    }

    const seq1 = harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { step: 1 })
    const event1 = await client1.waitForFrame(
      (frame) => frame.type === 'event' && frame.seq === seq1,
    )
    expect(event1.type).toBe('event')
    await client1.close()

    // Emit 4 events while disconnected (still inside capacity = 10).
    const missedSeqs = [
      harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { step: 2 }),
      harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { step: 3 }),
      harness.webui.broadcast(WsTopic.BOT_STATUS, { step: 4 }),
      harness.webui.broadcast(WsTopic.SYSTEM_NOTICE, { kind: 'notice' }),
    ]

    const client2 = await openAuthenticatedWs(harness.wsUrl, headers)
    client2.send({
      type: 'hello',
      lastSeq: seq1,
      serverEpoch: harness.webui.serverEpoch,
      topics: ALL_WS_TOPICS,
    })
    const replayEnd = await client2.waitForFrame((frame) => frame.type === 'replay_end')
    expect(replayEnd.type).toBe('replay_end')
    if (replayEnd.type === 'replay_end') {
      expect(replayEnd.replayedCount).toBe(missedSeqs.length)
      expect(replayEnd.currentSeq).toBe(missedSeqs[missedSeqs.length - 1])
    }
    const replayedSeqs = client2.receivedFrames
      .filter((frame) => frame.type === 'event' || frame.type === 'system.notice')
      .map((frame) => frame.seq)
    expect(replayedSeqs).toEqual(missedSeqs)
    await client2.close()

    // Overflow the 10-frame ring buffer so seq1 falls out of window -> baseline_required.
    for (let index = 0; index < SMALL_REPLAY_CAPACITY + 5; index += 1) {
      harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { overflow: index })
    }
    const client3 = await openAuthenticatedWs(harness.wsUrl, headers)
    client3.send({
      type: 'hello',
      lastSeq: seq1,
      serverEpoch: harness.webui.serverEpoch,
      topics: ALL_WS_TOPICS,
    })
    const expiredFrame = await client3.waitForFrame((frame) => frame.type === 'baseline_required')
    expect(expiredFrame.type).toBe('baseline_required')
    if (expiredFrame.type === 'baseline_required') {
      expect(expiredFrame.reason).toBe('cursor_expired')
    }
    await client3.close()

    // Mismatched serverEpoch (simulating L2 process restart) -> baseline_required (epoch_changed).
    const client4 = await openAuthenticatedWs(harness.wsUrl, headers)
    client4.send({
      type: 'hello',
      lastSeq: harness.webui.wsGateway.getStats().currentSeq,
      serverEpoch: 'previous-l2-epoch',
      topics: ALL_WS_TOPICS,
    })
    const epochFrame = await client4.waitForFrame((frame) => frame.type === 'baseline_required')
    expect(epochFrame.type).toBe('baseline_required')
    if (epochFrame.type === 'baseline_required') {
      expect(epochFrame.reason).toBe('epoch_changed')
    }
    await client4.close()
  })

  it('delivers broadcastVolatile without consuming seq, filters by volatileTopics, and applies Drop-Oldest under backpressure', async () => {
    const harness = await createWsHarness({
      replayBufferSize: 20,
      volatileMaxBufferedBytes: 128,
    })
    const headers = { Cookie: harness.cookiePair, Origin: harness.baseUrl }

    const subscriberA = await openAuthenticatedWs(harness.wsUrl, headers)
    subscriberA.send({
      type: 'hello',
      lastSeq: null,
      topics: [WsTopic.PLUGIN_DELTA],
      volatileTopics: ['audio.levels'],
    })
    await subscriberA.waitForFrame((frame) => frame.type === 'baseline')

    const nonSubscriberB = await openAuthenticatedWs(harness.wsUrl, headers)
    nonSubscriberB.send({
      type: 'hello',
      lastSeq: null,
      topics: [WsTopic.PLUGIN_DELTA],
    })
    await nonSubscriberB.waitForFrame((frame) => frame.type === 'baseline')

    const seqBefore = harness.webui.wsGateway.getStats().currentSeq
    harness.webui.broadcastVolatile('audio.levels', { rms: 0.42, frame: 1 })
    const volatileFrame = await subscriberA.waitForFrame((frame) => frame.type === 'volatile')
    expect(volatileFrame.type).toBe('volatile')
    if (volatileFrame.type === 'volatile') {
      expect(volatileFrame.topic).toBe('audio.levels')
      expect(volatileFrame.payload).toEqual({ rms: 0.42, frame: 1 })
    }

    // Ordered seq must remain untouched by volatile telemetry.
    expect(harness.webui.wsGateway.getStats().currentSeq).toBe(seqBefore)

    // Verify non-subscribed client B received 0 volatile frames while still receiving ordered events.
    const orderedSeq = harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { check: 'after-volatile' })
    await nonSubscriberB.waitForFrame((frame) => frame.type === 'event' && frame.seq === orderedSeq)
    expect(nonSubscriberB.receivedFrames.filter((frame) => frame.type === 'volatile')).toHaveLength(
      0,
    )

    // Simulate send-buffer congestion on server-side socket for subscriberA to deterministically
    // verify Drop-Oldest without disconnecting the control plane client.
    const internalClients = Reflect.get(harness.webui.wsGateway, 'clients') as Set<{
      readonly socket: WebSocket
      readonly volatileTopics: Set<string>
    }>
    const targetSession = [...internalClients].find((session) =>
      session.volatileTopics.has('audio.levels'),
    )
    expect(targetSession).toBeDefined()

    let simulatedBufferedBytes = 1024
    Object.defineProperty(targetSession?.socket, 'bufferedAmount', {
      configurable: true,
      get: () => simulatedBufferedBytes,
    })

    for (let frameIdx = 1; frameIdx <= VOLATILE_BURST_COUNT; frameIdx += 1) {
      harness.webui.broadcastVolatile('audio.levels', { rms: frameIdx / 100, frame: frameIdx })
    }
    expect(harness.webui.wsGateway.getStats().droppedVolatileFrames).toBe(VOLATILE_BURST_COUNT - 1)
    expect(harness.webui.wsGateway.getStats().currentSeq).toBe(orderedSeq)

    // Release congestion and verify subscriberA receives the latest frame (frame: 25) cleanly.
    simulatedBufferedBytes = 0
    const latestVolatile = await subscriberA.waitForFrame(
      (frame) =>
        frame.type === 'volatile' &&
        (frame.payload as { readonly frame?: number }).frame === VOLATILE_BURST_COUNT,
    )
    expect(latestVolatile.type).toBe('volatile')

    // Verify slow-consumer ordered backpressure evicts ONLY the stalled socket with code 4008.
    simulatedBufferedBytes = 10 * 1024 * 1024
    const evictedCloseCode = new Promise<number>((resolve) => {
      subscriberA.socket.once('close', (code) => resolve(code))
    })
    const postEvictSeq = harness.webui.broadcast(WsTopic.PLUGIN_DELTA, { healthyOnly: true })
    expect(await evictedCloseCode).toBe(WS_CLOSE_SLOW_CONSUMER)
    expect(harness.webui.wsGateway.getStats().evictedSlowConsumers).toBe(1)

    // Healthy client B continues receiving ordered frames uninterrupted.
    const healthyReceived = await nonSubscriberB.waitForFrame(
      (frame) => frame.type === 'event' && frame.seq === postEvictSeq,
    )
    expect(healthyReceived.type).toBe('event')

    await nonSubscriberB.close()
  })

  it('forwards all 6 exact authoritative Cordis events and log buffer entries into WS frames', async () => {
    const harness = await createWsHarness({ replayBufferSize: 50 })
    const headers = { Cookie: harness.cookiePair, Origin: harness.baseUrl }
    const client = await openAuthenticatedWs(harness.wsUrl, headers)
    client.send({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS })
    await client.waitForFrame((frame) => frame.type === 'baseline')

    const emitDynamic = harness.kernel.root.emit.bind(harness.kernel.root) as (
      name: string,
      payload: unknown,
    ) => void
    emitDynamic('protocol/bot-status', { platform: 'onebot', botId: '10001', status: 'online' })
    emitDynamic('agent/event-appended', { sessionId: 'ses_1', seq: 1, type: 'text_delta' })
    emitDynamic('agent/approval-requested', { approvalId: 'apr_1', toolName: 'shell.exec' })
    emitDynamic('agent/approval-resolved', { approvalId: 'apr_1', status: 'approved' })
    harness.kernel.root.logger('ws-test').info('live tail log event')

    const botFrame = await client.waitForFrame(
      (frame) => frame.type === 'event' && frame.topic === WsTopic.BOT_STATUS,
    )
    const agentFrame = await client.waitForFrame(
      (frame) => frame.type === 'event' && frame.topic === WsTopic.AGENT_STREAM,
    )
    const approvalReqFrame = await client.waitForFrame(
      (frame) =>
        frame.type === 'event' &&
        frame.topic === WsTopic.APPROVAL_UPDATE &&
        (frame.payload as { readonly kind?: string }).kind === 'requested',
    )
    const approvalResFrame = await client.waitForFrame(
      (frame) =>
        frame.type === 'event' &&
        frame.topic === WsTopic.APPROVAL_UPDATE &&
        (frame.payload as { readonly kind?: string }).kind === 'resolved',
    )
    const logFrame = await client.waitForFrame(
      (frame) =>
        frame.type === 'event' &&
        frame.topic === WsTopic.LOG_TAIL &&
        (frame.payload as { readonly message?: string }).message === 'live tail log event',
    )

    expect(botFrame.type).toBe('event')
    expect(agentFrame.type).toBe('event')
    expect(approvalReqFrame.type).toBe('event')
    expect(approvalResFrame.type).toBe('event')
    expect(logFrame.type).toBe('event')

    await client.close()
  })

  it('buffers broadcasts occurring during async getBaseline() so baseline always arrives before live events', async () => {
    const harness = await createWsHarness({ replayBufferSize: 50 })
    let releaseBaseline!: () => void
    const baselineGate = new Promise<void>((resolve) => {
      releaseBaseline = resolve
    })
    let notifyBaselineEntered!: () => void
    const baselineEntered = new Promise<void>((resolve) => {
      notifyBaselineEntered = resolve
    })

    const gatewayOptions = Reflect.get(harness.webui.wsGateway, 'options') as {
      getBaseline: () => Promise<unknown>
    }
    const originalGetBaseline = gatewayOptions.getBaseline
    Object.defineProperty(gatewayOptions, 'getBaseline', {
      configurable: true,
      value: async () => {
        notifyBaselineEntered()
        await baselineGate
        return originalGetBaseline()
      },
    })

    const client = await openAuthenticatedWs(harness.wsUrl, {
      Cookie: harness.cookiePair,
      Origin: harness.baseUrl,
    })
    client.send({ type: 'hello', lastSeq: null, topics: [WsTopic.PLUGIN_DELTA] })

    await baselineEntered
    const midHandshakeSeq = harness.webui.broadcast(WsTopic.PLUGIN_DELTA, {
      duringBaseline: true,
    })
    releaseBaseline()

    const midEvent = await client.waitForFrame(
      (frame) => frame.type === 'event' && frame.seq === midHandshakeSeq,
    )
    expect(midEvent.type).toBe('event')
    expect(client.receivedFrames[0]?.type).toBe('baseline')
    expect(client.receivedFrames[1]?.type).toBe('event')
    const matchingSeqFrames = client.receivedFrames.filter(
      (frame) => frame.type === 'event' && frame.seq === midHandshakeSeq,
    )
    expect(matchingSeqFrames).toHaveLength(1)

    await client.close()
  })

  it('broadcasts fallback system.notice before closing sockets when WebuiServiceImpl disposes without explicit notifyShutdown', async () => {
    const harness = await createWsHarness({ replayBufferSize: 20 })
    const client = await openAuthenticatedWs(harness.wsUrl, {
      Cookie: harness.cookiePair,
      Origin: harness.baseUrl,
    })
    client.send({ type: 'hello', lastSeq: null, topics: [WsTopic.PLUGIN_DELTA] })
    await client.waitForFrame((frame) => frame.type === 'baseline')

    const noticePromise = client.waitForFrame((frame) => frame.type === 'system.notice')
    const closePromise = new Promise<number>((resolve) => {
      client.socket.once('close', (code) => resolve(code))
    })

    await harness.kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })

    const notice = await noticePromise
    expect(notice.type).toBe('system.notice')
    if (notice.type === 'system.notice') {
      expect(notice.topic).toBe(WsTopic.SYSTEM_NOTICE)
      expect(notice.payload).toMatchObject({ kind: 'shutting_down' })
    }
    expect(await closePromise).toBe(1001)
  })

  it('forwards agent/turn-delta over volatile agent.turnDelta without consuming ordered seq', async () => {
    const harness = await createWsHarness({ replayBufferSize: 20 })
    const headers = { Cookie: harness.cookiePair, Origin: harness.baseUrl }

    const chatSubscriber = await openAuthenticatedWs(harness.wsUrl, headers)
    chatSubscriber.send({
      type: 'hello',
      lastSeq: null,
      topics: ALL_WS_TOPICS,
      volatileTopics: [AGENT_TURN_DELTA_VOLATILE_TOPIC],
    })
    await chatSubscriber.waitForFrame((frame) => frame.type === 'baseline')

    const nonChatSubscriber = await openAuthenticatedWs(harness.wsUrl, headers)
    nonChatSubscriber.send({
      type: 'hello',
      lastSeq: null,
      topics: ALL_WS_TOPICS,
    })
    await nonChatSubscriber.waitForFrame((frame) => frame.type === 'baseline')

    const seqBefore = harness.webui.wsGateway.getStats().currentSeq
    const emitRaw = harness.kernel.root.events.emit.bind(harness.kernel.root.events) as (
      eventName: string,
      payload: unknown,
    ) => void
    emitRaw('agent/turn-delta', {
      sessionId: 'ses-stream-1',
      turnId: 'turn-stream-1',
      stepId: 'step-1',
      chunk: { type: 'text_delta', index: 0, text: 'Hello streaming' },
    })

    const volatileFrame = await chatSubscriber.waitForFrame(
      (frame) => frame.type === 'volatile' && frame.topic === AGENT_TURN_DELTA_VOLATILE_TOPIC,
    )
    expect(volatileFrame.type).toBe('volatile')
    if (volatileFrame.type === 'volatile') {
      expect(volatileFrame.payload).toMatchObject({
        sessionId: 'ses-stream-1',
        turnId: 'turn-stream-1',
        chunk: { type: 'text_delta', text: 'Hello streaming' },
      })
    }

    // Zero seq consumption and non-subscribed client does not receive volatile delta.
    expect(harness.webui.wsGateway.getStats().currentSeq).toBe(seqBefore)
    const nonChatVolatile = nonChatSubscriber.receivedFrames.filter(
      (frame) => frame.type === 'volatile' && frame.topic === AGENT_TURN_DELTA_VOLATILE_TOPIC,
    )
    expect(nonChatVolatile).toHaveLength(0)

    await chatSubscriber.close()
    await nonChatSubscriber.close()
  })

  it('sends the newest 200 logs in ascending seq order on WS baseline and logs failed RPC calls', async () => {
    const harness = await createWsHarness({ replayBufferSize: SMALL_REPLAY_CAPACITY })
    for (let index = 1; index <= LOG_FLOOD_COUNT; index += 1) {
      harness.kernel.logBuffer.push({
        timestamp: Date.now(),
        level: 'info',
        scope: 'test-flood',
        message: `log-item-${String(index)}`,
      })
    }

    const headers = { Cookie: harness.cookiePair, Origin: harness.baseUrl }
    const client = await openAuthenticatedWs(harness.wsUrl, headers)
    client.send({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS })
    const baselineFrame = await client.waitForFrame((frame) => frame.type === 'baseline')
    expect(baselineFrame.type).toBe('baseline')
    if (baselineFrame.type === 'baseline') {
      const recentLogs = baselineFrame.baseline.recentLogs
      expect(recentLogs).toHaveLength(BASELINE_LOGS_LIMIT)
      expect(recentLogs[0]?.message).toBe(
        `log-item-${String(LOG_FLOOD_COUNT - BASELINE_LOGS_LIMIT + 1)}`,
      )
      expect(recentLogs.at(-1)?.message).toBe(`log-item-${String(LOG_FLOOD_COUNT)}`)
      for (let index = 1; index < recentLogs.length; index += 1) {
        expect((recentLogs[index]?.seq ?? 0) > (recentLogs[index - 1]?.seq ?? 0)).toBe(true)
      }
    }
    await client.close()

    // Failed authenticated RPC must be logged to ctx.logger('webui') / logBuffer.
    const rpcRes = await fetch(`${harness.baseUrl}/api/rpc/nonexistent/method`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: harness.cookiePair,
        Origin: harness.baseUrl,
      },
      body: JSON.stringify({}),
    })
    expect(rpcRes.status).toBe(HTTP_STATUS_NOT_FOUND)
    const logged = harness.kernel.logBuffer
      .queryAfter(0)
      .items.find(
        (entry) =>
          entry.scope === 'webui' &&
          entry.level === 'warn' &&
          entry.message.includes('nonexistent/method'),
      )
    expect(logged).toBeDefined()
  })
})
