import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { createKernel, ElysiaError, type KernelHandle, RootChildGroup } from '@elysia-ai/kernel'
import {
  type BotStatusEvent,
  type ChannelTarget,
  type Element,
  ElementType,
  type GuildMemberChangedEvent,
  h,
  INTERNAL_MEDIA_URI_PREFIX,
  type InboundMessageEvent,
  LoginStatus,
  type MessageDeletedEvent,
  ProtocolErrorCode,
  ProtocolService,
  type RequestEvent,
} from '@elysia-ai/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  MediaCachePolicy,
  ONEBOT_RISK_RETCODE,
  OneBotBot,
  OneBotConfigSchema,
  OneBotForwardWsAdapter,
  OneBotHttpAdapter,
  OneBotMode,
  OneBotReverseWsAdapter,
  type OneBotSegment,
  oneBotAdapterPlugin,
  type WebuiWsHostSeam,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const CONDITION_POLL_INTERVAL_MS = 10
const CONDITION_TIMEOUT_MS = 2_000
const SHORT_RECONNECT_MS = 200
const DEFAULT_RISK_COOLDOWN_MS = 10_000
const ONEBOT_SAFE_CHUNK_LEN = 1_500

interface RecordedOneBotCall {
  readonly action: string
  readonly params: Record<string, unknown>
  readonly echo: string
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = CONDITION_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = (): void => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition not satisfied within ${timeoutMs}ms`))
        return
      }
      setTimeout(poll, CONDITION_POLL_INTERVAL_MS)
    }
    poll()
  })
}

async function startMockOneBotServer(
  onAction: (call: RecordedOneBotCall, socket: WebSocket) => void,
): Promise<{
  readonly server: WebSocketServer
  readonly port: number
  readonly headersList: Array<Record<string, string | string[] | undefined>>
  readonly sockets: WebSocket[]
  readonly close: () => Promise<void>
}> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const port = (server.address() as AddressInfo).port
  const headersList: Array<Record<string, string | string[] | undefined>> = []
  const sockets: WebSocket[] = []

  server.on('connection', (socket, request) => {
    headersList.push({ ...request.headers })
    sockets.push(socket)
    socket.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as RecordedOneBotCall
      onAction(parsed, socket)
    })
  })

  return {
    server,
    port,
    headersList,
    sockets,
    close: async () => {
      for (const socket of sockets) {
        if (socket.readyState <= WebSocket.OPEN) socket.terminate()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('OneBot 11 Forward WS, Reverse WS, HTTP modes, and media caching', () => {
  let kernel: KernelHandle

  beforeEach(async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  })

  afterEach(async () => {
    await kernel.shutdown()
  })

  it('handles Forward WS auth headers, isSelf cross-type check, anonymous skip, solo audio, internal media, and retcode 1200', async () => {
    const receivedActions: RecordedOneBotCall[] = []
    let nextMessageId = 100
    let shouldTriggerRiskControl = false

    const mockServer = await startMockOneBotServer((call, socket) => {
      receivedActions.push(call)
      if (call.action === 'get_login_info') {
        socket.send(
          JSON.stringify({
            status: 'ok',
            retcode: 0,
            data: { user_id: 10001, nickname: 'ElysiaQQ' },
            echo: call.echo,
          }),
        )
        return
      }
      if (shouldTriggerRiskControl && call.action === 'send_group_msg') {
        socket.send(
          JSON.stringify({
            status: 'failed',
            retcode: ONEBOT_RISK_RETCODE,
            data: null,
            wording: '风控限制',
            echo: call.echo,
          }),
        )
        return
      }
      nextMessageId += 1
      socket.send(
        JSON.stringify({
          status: 'ok',
          retcode: 0,
          data: { message_id: nextMessageId },
          echo: call.echo,
        }),
      )
    })

    const inboundMessages: InboundMessageEvent[] = []
    const deletedEvents: MessageDeletedEvent[] = []
    const memberEvents: GuildMemberChangedEvent[] = []
    const requestEvents: RequestEvent[] = []

    kernel.root.on('protocol/message', (event) => inboundMessages.push(event))
    kernel.root.on('protocol/message-deleted', (event) => deletedEvents.push(event))
    kernel.root.on('protocol/guild-member-changed', (event) => memberEvents.push(event))
    kernel.root.on('protocol/request', (event) => requestEvents.push(event))

    try {
      const pluginFiber = await kernel.mountRootChild(
        RootChildGroup.BUSINESS,
        oneBotAdapterPlugin,
        {
          mode: OneBotMode.WS,
          endpoint: `ws://127.0.0.1:${mockServer.port}`,
          accessToken: 'napcat-secret-token-42',
        },
      )

      await waitForCondition(
        () => kernel.root.protocol.getBot('onebot', '10001')?.status === LoginStatus.ONLINE,
      )
      expect(mockServer.headersList[0]?.authorization).toBe('Bearer napcat-secret-token-42')
      const logsJson = JSON.stringify(kernel.logBuffer.queryAfter(0).items)
      expect(logsJson).not.toContain('napcat-secret-token-42')

      const bot = kernel.root.protocol.getBot('onebot', '10001')
      expect(bot?.features).toContain('message.create')
      expect(bot?.features).toContain('message.delete')

      const serverSocket = mockServer.sockets[0]
      if (serverSocket === undefined) throw new Error('expected connected server socket')

      // 1) Cross-type isSelf (self_id number 10001 === user_id string "10001") vs other bot 20002.
      serverSocket.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          self_id: 10001,
          user_id: '10001',
          group_id: 88888,
          message_id: 501,
          message: 'self echo',
        }),
      )
      serverSocket.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          self_id: 10001,
          user_id: 20002,
          group_id: 88888,
          message_id: 502,
          sub_type: 'anonymous',
          anonymous: { id: 9, name: '匿名成员', flag: 'anon-flag-1' },
          message: 'secret whisper',
        }),
      )
      // 2) Notice and request events.
      serverSocket.send(
        JSON.stringify({
          post_type: 'notice',
          notice_type: 'group_recall',
          self_id: 10001,
          group_id: 88888,
          user_id: 20002,
          operator_id: 10001,
          message_id: 502,
        }),
      )
      serverSocket.send(
        JSON.stringify({
          post_type: 'notice',
          notice_type: 'group_increase',
          self_id: 10001,
          group_id: 88888,
          user_id: 30003,
        }),
      )
      serverSocket.send(
        JSON.stringify({
          post_type: 'request',
          request_type: 'friend',
          self_id: 10001,
          user_id: 40004,
          flag: 'req-flag-9',
          comment: 'hello',
        }),
      )

      await waitForCondition(
        () =>
          inboundMessages.length === 2 &&
          deletedEvents.length === 1 &&
          memberEvents.length === 1 &&
          requestEvents.length === 1,
      )

      expect(inboundMessages[0]?.author.isSelf).toBe(true)
      expect(inboundMessages[1]?.author.isSelf).toBe(false)
      expect(inboundMessages[1]?.isAnonymous).toBe(true)
      expect(inboundMessages[1]?.message.metadata?.persistPolicy).toBe('skip')
      expect(deletedEvents[0]?.messageId).toBe('502')
      expect(memberEvents[0]?.action).toBe('added')
      expect(requestEvents[0]?.requestId).toBe('req-flag-9')

      // 3) Outbound quote-first, internal:media -> base64://, and solo audio flush separation.
      const mediaHandle = await kernel.root.protocol.registerMedia(
        new Uint8Array([0x47, 0x49, 0x46]),
        { filename: 'dot.gif', mime: 'image/gif' },
      )
      const target: ChannelTarget = {
        platform: 'onebot',
        botId: '10001',
        channelId: '88888',
        guildId: '88888',
        isDirect: false,
      }
      const sendResult = await kernel.root.protocol.send(
        target,
        [
          h.text('hello '),
          h.image(mediaHandle.uri),
          h.audio('https://gchat.qpic.cn/voice.amr'),
          h.text('after voice'),
        ],
        { quoteMessageId: '501' },
      )
      expect(sendResult.chunksSent).toBe(3)

      const groupSendCalls = receivedActions.filter((call) => call.action === 'send_group_msg')
      expect(groupSendCalls).toHaveLength(3)
      const firstSegments = groupSendCalls[0]?.params.message as OneBotSegment[]
      const secondSegments = groupSendCalls[1]?.params.message as OneBotSegment[]
      const thirdSegments = groupSendCalls[2]?.params.message as OneBotSegment[]

      expect(firstSegments[0]).toEqual({ type: 'reply', data: { id: '501' } })
      expect(firstSegments[2]).toEqual({ type: 'image', data: { file: 'base64://R0lG' } })
      expect(secondSegments).toEqual([
        { type: 'record', data: { file: 'https://gchat.qpic.cn/voice.amr' } },
      ])
      expect(thirdSegments).toEqual([{ type: 'text', data: { text: 'after voice' } }])

      // 3b) Solo audio with quoteMessageId must NOT send an empty bare reply packet.
      const beforeSoloAudioCount = receivedActions.filter(
        (call) => call.action === 'send_group_msg',
      ).length
      await kernel.root.protocol.send(target, [h.audio('https://gchat.qpic.cn/solo.amr')], {
        quoteMessageId: '501',
      })
      const afterSoloAudioCalls = receivedActions
        .filter((call) => call.action === 'send_group_msg')
        .slice(beforeSoloAudioCount)
      expect(afterSoloAudioCalls).toHaveLength(1)
      expect(afterSoloAudioCalls[0]?.params.message).toEqual([
        { type: 'record', data: { file: 'https://gchat.qpic.cn/solo.amr' } },
      ])

      // 3c) Oversized text with newline right at safeChunkLength must not exceed 1500 chars per chunk.
      const beforeChunkCount = receivedActions.filter(
        (call) => call.action === 'send_group_msg',
      ).length
      await kernel.root.protocol.send(target, `${'a'.repeat(ONEBOT_SAFE_CHUNK_LEN)}\nb`)
      const chunkCalls = receivedActions
        .filter((call) => call.action === 'send_group_msg')
        .slice(beforeChunkCount)
      expect(chunkCalls).toHaveLength(2)
      for (const call of chunkCalls) {
        const segs = call.params.message as OneBotSegment[]
        const text = String(segs[0]?.data.text ?? '')
        expect(text.length).toBeLessThanOrEqual(ONEBOT_SAFE_CHUNK_LEN)
      }

      // 4) retcode 1200 triggers PROTO_RATE_LIMITED with retryAfterMs >= 10000 and cools down.
      shouldTriggerRiskControl = true
      let riskError: unknown
      try {
        await kernel.root.protocol.send(target, 'risk test')
      } catch (error: unknown) {
        riskError = error
      }
      expect(riskError).toBeInstanceOf(AggregateError)
      const firstInnerError = (riskError as AggregateError).errors[0]
      expect(ElysiaError.is(firstInnerError)).toBe(true)
      expect((firstInnerError as ElysiaError).code).toBe(ProtocolErrorCode.RATE_LIMITED)
      expect(Number((firstInnerError as ElysiaError).details?.retryAfterMs)).toBeGreaterThanOrEqual(
        DEFAULT_RISK_COOLDOWN_MS,
      )

      // Disposing plugin fiber cleans up adapter and unregisters bot.
      await pluginFiber.dispose()
      expect(kernel.root.protocol.getBot('onebot', '10001')).toBeUndefined()
    } finally {
      await mockServer.close()
    }
  })

  it('prevents Reverse WS connection takeover race from dropping bot offline and supports WebUI soft-mount', async () => {
    const statusHistory: BotStatusEvent[] = []
    kernel.root.on('protocol/bot-status', (event) => statusHistory.push(event))

    const reverseConfig = OneBotConfigSchema.parse({
      mode: OneBotMode.WS_REVERSE,
      accessToken: 'reverse-secret-token',
      listen: { host: '127.0.0.1', port: 0, path: '/onebot/v11/ws', mountOnWebui: false },
    })
    const adapter = new OneBotReverseWsAdapter(kernel.root, reverseConfig)
    const controller = new AbortController()
    await adapter.start(controller.signal)

    const port = adapter.listeningPort
    if (port === null) throw new Error('expected ephemeral reverse ws port')

    const clientOne = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`, {
      headers: {
        authorization: 'Bearer reverse-secret-token',
        'x-self-id': '20001',
      },
    })
    let clientTwo: WebSocket | null = null
    let badAuthClient: WebSocket | null = null

    try {
      await waitForCondition(
        () => kernel.root.protocol.getBot('onebot', '20001')?.status === LoginStatus.ONLINE,
      )

      // Unauthorized client must be closed with 4001.
      badAuthClient = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`, {
        headers: { authorization: 'Bearer wrong-token', 'x-self-id': '20001' },
      })
      const badCloseCode = await new Promise<number>((resolve) => {
        badAuthClient?.once('close', (code) => resolve(code))
      })
      expect(badCloseCode).toBe(4001)

      // Connection #2 takes over X-Self-ID 20001 BEFORE Connection #1 finishes closing.
      const clientTwoFrames: RecordedOneBotCall[] = []
      clientTwo = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`, {
        headers: { authorization: 'Bearer reverse-secret-token', 'x-self-id': '20001' },
      })
      clientTwo.on('message', (raw) => {
        const call = JSON.parse(raw.toString('utf8')) as RecordedOneBotCall
        clientTwoFrames.push(call)
        clientTwo?.send(
          JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 777 }, echo: call.echo }),
        )
      })
      await new Promise<void>((resolve) => clientTwo?.once('open', () => resolve()))
      await new Promise<void>((resolve) => {
        if (clientOne.readyState === WebSocket.CLOSED) {
          resolve()
          return
        }
        clientOne.once('close', () => resolve())
      })

      // Bot must have stayed ONLINE without emitting a spurious offline transition.
      expect(kernel.root.protocol.getBot('onebot', '20001')?.status).toBe(LoginStatus.ONLINE)
      expect(statusHistory.map((event) => event.status)).toEqual([LoginStatus.ONLINE])

      const sent = await kernel.root.protocol.send(
        {
          platform: 'onebot',
          botId: '20001',
          channelId: '555',
          isDirect: true,
        },
        'routed via socket 2',
      )
      expect(sent.messageIds).toEqual(['777'])
      expect(clientTwoFrames).toHaveLength(1)
    } finally {
      clientOne.terminate()
      clientTwo?.terminate()
      badAuthClient?.terminate()
      await adapter.stop()
    }

    // Verify optional soft-probed WebUI mount without hard dependency on @elysia-ai/webui.
    let mountedPath: string | null = null
    let isDetached = false
    const mockWebui: WebuiWsHostSeam = {
      registerWsRoute(routePath) {
        mountedPath = routePath
        return () => {
          isDetached = true
        }
      },
    }
    kernel.root.provide('webui' as never, mockWebui)
    const webuiAdapter = new OneBotReverseWsAdapter(
      kernel.root,
      OneBotConfigSchema.parse({
        mode: OneBotMode.WS_REVERSE,
        listen: { host: '127.0.0.1', port: 0, path: '/onebot/webui-ws', mountOnWebui: true },
      }),
    )
    await webuiAdapter.start(new AbortController().signal)
    expect(mountedPath).toBe('/onebot/webui-ws')
    await webuiAdapter.stop()
    expect(isDetached).toBe(true)
  })

  it('supports HTTP action transport, HMAC-SHA1 webhook verification, and eager-small media preservation', async () => {
    const cdnBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02])
    let isCdnExpired = false
    const outboundRequests: Array<{ readonly url: string; readonly auth: string | null }> = []

    const mockFetch = async (input: URL | string, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('https://gchat.qpic.cn/')) {
        if (isCdnExpired) return new Response('gone', { status: 404 })
        return new Response(cdnBytes, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }
      const headers = new Headers(init?.headers)
      outboundRequests.push({ url, auth: headers.get('authorization') })
      return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 901 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const inboundMessages: InboundMessageEvent[] = []
    kernel.root.on('protocol/message', (event) => inboundMessages.push(event))

    const httpConfig = OneBotConfigSchema.parse({
      mode: OneBotMode.HTTP,
      endpoint: 'http://127.0.0.1:5700',
      selfId: '30001',
      accessToken: 'http-secret-key',
      webhookSecret: 'hmac-secret-key',
      listen: { host: '127.0.0.1', port: 0, path: '/onebot/webhook', mountOnWebui: false },
      mediaCache: { policy: MediaCachePolicy.EAGER_SMALL },
    })

    const adapter = new OneBotHttpAdapter(kernel.root, httpConfig, { fetchFn: mockFetch })
    await adapter.start(new AbortController().signal)

    try {
      const port = adapter.listeningPort
      if (port === null) throw new Error('expected webhook server port')

      // Outbound HTTP action sends Bearer auth header.
      const sent = await kernel.root.protocol.send(
        { platform: 'onebot', botId: '30001', channelId: 'u-99', isDirect: true },
        'hello over http',
      )
      expect(sent.messageIds).toEqual(['901'])
      expect(outboundRequests[0]).toEqual({
        url: 'http://127.0.0.1:5700/send_private_msg',
        auth: 'Bearer http-secret-key',
      })

      // Tampered HMAC-SHA1 webhook signature is rejected with HTTP 401.
      const webhookPayload = JSON.stringify({
        post_type: 'message',
        message_type: 'private',
        self_id: 30001,
        user_id: 77777,
        message_id: 801,
        message: [{ type: 'image', data: { url: 'https://gchat.qpic.cn/expiring.png' } }],
      })
      const badRes = await fetch(`http://127.0.0.1:${port}/onebot/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': 'sha1=deadbeef' },
        body: webhookPayload,
      })
      expect(badRes.status).toBe(401)

      // Valid HMAC-SHA1 signature succeeds and eagerly caches the whitelisted CDN image.
      const validSig = `sha1=${createHmac('sha1', 'hmac-secret-key').update(webhookPayload, 'utf8').digest('hex')}`
      const okRes = await fetch(`http://127.0.0.1:${port}/onebot/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': validSig },
        body: webhookPayload,
      })
      expect(okRes.status).toBe(204)
      expect(inboundMessages).toHaveLength(1)
      expect(inboundMessages[0]?.target.isDirect).toBe(true)
      expect(inboundMessages[0]?.target.guildId).toBeUndefined()

      const cachedImage = inboundMessages[0]?.message.elements[0] as Element<'image'> | undefined
      expect(cachedImage?.type).toBe(ElementType.IMAGE)
      expect(cachedImage?.attrs.src.startsWith(INTERNAL_MEDIA_URI_PREFIX)).toBe(true)

      // Even after the remote QQ CDN returns 404, internal:media/<token> restores lossless bytes.
      isCdnExpired = true
      const restored = await kernel.root.protocol.resolveMedia(cachedImage?.attrs.src ?? '')
      expect(Array.from(restored.data)).toEqual(Array.from(cdnBytes))
      expect(restored.mime).toBe('image/png')

      // Non-whitelisted media host is rejected to prevent SSRF.
      const bot = kernel.root.protocol.getBot('onebot', '30001')
      const forwardCheck = new OneBotForwardWsAdapter(
        kernel.root,
        OneBotConfigSchema.parse({ mode: OneBotMode.WS, endpoint: 'ws://127.0.0.1:3001' }),
        { reconnectPolicy: { baseDelayMs: SHORT_RECONNECT_MS } },
      )
      await forwardCheck.stop()
      expect(bot).toBeInstanceOf(OneBotBot)
      if (bot instanceof OneBotBot) {
        await expect(bot.resolveOneBotMedia('http://127.0.0.1/secret.png')).rejects.toMatchObject({
          code: ProtocolErrorCode.INVALID_MEDIA_URI,
          httpStatus: 400,
        })
        await expect(
          bot.resolveOneBotMedia('https://gchat.qpic.cn/expiring.png', {
            timeoutMs: Number.NaN,
          }),
        ).rejects.toMatchObject({
          code: ProtocolErrorCode.INVALID_MEDIA_URI,
          httpStatus: 400,
        })
        await expect(
          bot.callAction('get_login_info', {}, { timeoutMs: Number.NaN }),
        ).rejects.toMatchObject({
          code: ProtocolErrorCode.UPSTREAM_FAILED,
          httpStatus: 400,
        })
      }
    } finally {
      await adapter.stop()
    }
  })

  it('maps HTTP 429 to PROTO_RATE_LIMITED, prevents ghost bot on aborted HTTP start, and awaits shared stopPromise', async () => {
    // 1) HTTP 429 maps to PROTO_RATE_LIMITED (429, retryable: true).
    const rateLimitedAdapter = new OneBotHttpAdapter(
      kernel.root,
      OneBotConfigSchema.parse({
        mode: OneBotMode.HTTP,
        endpoint: 'http://127.0.0.1:5700',
        selfId: '30002',
      }),
      {
        fetchFn: async () =>
          new Response('too many', { status: 429, headers: { 'retry-after': '12' } }),
      },
    )
    await rateLimitedAdapter.start(new AbortController().signal)
    try {
      let caughtError: unknown
      try {
        await kernel.root.protocol.send(
          {
            platform: 'onebot',
            botId: '30002',
            channelId: 'g-429',
            guildId: 'g-429',
            isDirect: false,
          },
          'trigger 429',
        )
      } catch (error: unknown) {
        caughtError = error
      }
      expect(caughtError).toBeInstanceOf(AggregateError)
      const inner = (caughtError as AggregateError).errors[0]
      expect(ElysiaError.is(inner)).toBe(true)
      expect((inner as ElysiaError).code).toBe(ProtocolErrorCode.RATE_LIMITED)
      expect((inner as ElysiaError).httpStatus).toBe(429)
      expect((inner as ElysiaError).retryable).toBe(true)
    } finally {
      await rateLimitedAdapter.stop()
    }

    // 2) Aborting HTTP start() while get_login_info is in flight leaves ZERO ghost bot.
    const startAbortController = new AbortController()
    const releaseLogin = { resolve: null as (() => void) | null }
    const ghostCheckAdapter = new OneBotHttpAdapter(
      kernel.root,
      OneBotConfigSchema.parse({
        mode: OneBotMode.HTTP,
        endpoint: 'http://127.0.0.1:5700',
      }),
      {
        fetchFn: () =>
          new Promise<Response>((resolve) => {
            releaseLogin.resolve = () =>
              resolve(
                new Response(
                  JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 30003 } }),
                  { status: 200, headers: { 'content-type': 'application/json' } },
                ),
              )
          }),
      },
    )
    const startTask = ghostCheckAdapter.start(startAbortController.signal)
    await waitForCondition(() => releaseLogin.resolve !== null)
    startAbortController.abort()
    releaseLogin.resolve?.()
    await startTask
    expect(kernel.root.protocol.getBot('onebot', '30003')).toBeUndefined()

    // 3) Concurrent stop() calls share stopPromise and wait until listening port is fully released.
    const reverseAdapter = new OneBotReverseWsAdapter(
      kernel.root,
      OneBotConfigSchema.parse({
        mode: OneBotMode.WS_REVERSE,
        listen: { host: '127.0.0.1', port: 0, path: '/onebot/hot-reload', mountOnWebui: false },
      }),
    )
    const reverseAbort = new AbortController()
    await reverseAdapter.start(reverseAbort.signal)
    const boundPort = reverseAdapter.listeningPort
    if (boundPort === null) throw new Error('expected bound port')

    reverseAbort.abort() // triggers void this.stop()
    await reverseAdapter.stop() // MUST await the same stopPromise until server.close completes

    // Rebinding the exact same port immediately must succeed without EADDRINUSE.
    const reboundAdapter = new OneBotReverseWsAdapter(
      kernel.root,
      OneBotConfigSchema.parse({
        mode: OneBotMode.WS_REVERSE,
        listen: {
          host: '127.0.0.1',
          port: boundPort,
          path: '/onebot/hot-reload',
          mountOnWebui: false,
        },
      }),
    )
    try {
      await reboundAdapter.start(new AbortController().signal)
      expect(reboundAdapter.listeningPort).toBe(boundPort)
    } finally {
      await reboundAdapter.stop()
    }
  })
})
