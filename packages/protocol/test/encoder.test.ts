import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context, createKernel, ElysiaError, type KernelHandle } from '@elysia-ai/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  type Element,
  ElementType,
  h,
  LoginStatus,
  type MessageAuthor,
  MessageEncoder,
  type OutboundFilterContext,
  type OutboundSentRecord,
  type PartialSendAggregateError,
  ProtocolErrorCode,
  type SendOptions,
  TempMediaStore,
} from '../src/index.ts'

const ONE_BOT_CAPABILITIES: BotCapabilities = {
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4500,
  safeChunkLength: 3800,
  recommendedRatePerSec: 3,
}

const TEST_TARGET: ChannelTarget = {
  platform: 'mock',
  botId: 'bot-1',
  channelId: 'ch-100',
  guildId: 'g-10',
  isDirect: false,
}

interface EncoderHooks {
  readonly stages?: string[]
  readonly failOnChunkIndexes?: ReadonlySet<number>
  readonly sentPayloads?: Element[][]
  readonly onVisit?: (
    element: Element,
    index: number,
    signal: AbortSignal | undefined,
  ) => Promise<void> | void
  readonly flushDelayMs?: number
}

class MockEncoder extends MessageEncoder {
  private readonly buffer: Element[] = []
  private readonly hooks: EncoderHooks
  private chunkCounter = 0
  private visitCounter = 0

  constructor(
    bot: Bot,
    target: ChannelTarget,
    options: SendOptions = {},
    hooks: EncoderHooks = {},
  ) {
    super(bot, target, options)
    this.hooks = hooks
  }

  protected override async prepare(): Promise<void> {
    this.hooks.stages?.push('prepare')
    await super.prepare()
  }

  protected override async transform(
    fragment: Parameters<MessageEncoder['send']>[0],
  ): Promise<Element[]> {
    this.hooks.stages?.push('transform')
    return super.transform(fragment)
  }

  protected override async visit(element: Element): Promise<void> {
    const visitIndex = this.visitCounter
    this.visitCounter += 1
    this.hooks.stages?.push(`visit:${element.type}`)
    if (element.type === ElementType.IMAGE && this.buffer.length > 0) {
      await this.safeFlush()
    }
    if (this.hooks.onVisit !== undefined) {
      await this.hooks.onVisit(element, visitIndex, this.options.signal)
    }
    this.buffer.push(element)
  }

  protected override async flush(): Promise<void> {
    if (this.buffer.length === 0) return
    const chunkIndex = this.chunkCounter
    this.chunkCounter += 1
    this.hooks.stages?.push(`flush:${chunkIndex}`)

    if (this.hooks.flushDelayMs !== undefined) {
      const delayMs = this.hooks.flushDelayMs
      await new Promise<void>((resolve, reject) => {
        const signal = this.options.signal
        if (signal?.aborted) {
          reject(signal.reason)
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          reject(signal?.reason)
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, delayMs)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const chunk = [...this.buffer]
    this.buffer.length = 0

    if (this.hooks.failOnChunkIndexes?.has(chunkIndex)) {
      throw new Error(`chunk ${chunkIndex} rate limited`)
    }
    this.hooks.sentPayloads?.push(chunk)
    this.results.push(`msg_${chunkIndex + 1}`)
  }
}

class MockBot extends Bot {
  readonly platform = 'mock'
  readonly botId = 'bot-1'
  readonly capabilities = ONE_BOT_CAPABILITIES
  hooks: EncoderHooks = {}

  override createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
    return new MockEncoder(this, target, options, this.hooks)
  }
}

class EditableMockBot extends MockBot {
  override async editMessage(): Promise<void> {}
}

describe('MessageEncoder 6-stage outbound pipeline', () => {
  let kernel: KernelHandle
  let bot: MockBot

  beforeEach(() => {
    kernel = createKernel({ rootDir: process.cwd() })
    bot = new MockBot(kernel.root)
    bot.setStatus(LoginStatus.ONLINE)
  })

  afterEach(async () => {
    await kernel.shutdown()
  })

  it('executes all 6 stages in strict order and emits runtime/after-send exactly once', async () => {
    const stages: string[] = []
    const sentPayloads: Element[][] = []
    const afterSendRecords: OutboundSentRecord[] = []
    bot.hooks = { stages, sentPayloads }

    kernel.root.on('runtime/before-send', async (sendCtx, next) => {
      stages.push('before-send:enter')
      sendCtx.elements.push(h.text(' [signed]'))
      const outcome = await next()
      stages.push('before-send:exit')
      return outcome
    })
    kernel.root.on('runtime/after-send', (record) => {
      stages.push('after-send')
      afterSendRecords.push(record)
    })

    const result = await bot.sendMessage(
      TEST_TARGET,
      [h.markdown('**hello**'), h.button({ id: 'a1', type: 'action', label: 'Run' })],
      { traceId: 'trace-1', sessionId: 'sess-1', echoHop: 2, quoteMessageId: 'q-9' },
    )

    expect(stages).toEqual([
      'prepare',
      'transform',
      'before-send:enter',
      'visit:quote',
      'visit:text',
      'visit:text',
      'visit:text',
      'flush:0',
      'before-send:exit',
      'after-send',
    ])
    expect(result).toEqual({
      messageIds: ['msg_1'],
      cancelled: false,
      cancelReason: undefined,
      chunksSent: 1,
    })
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]?.[0]).toEqual(h.quote('q-9'))
    expect(sentPayloads[0]?.[1]).toEqual(h.text('hello'))
    expect(sentPayloads[0]?.[3]).toEqual(h.text(' [signed]'))

    expect(afterSendRecords).toHaveLength(1)
    expect(afterSendRecords[0]?.traceId).toBe('trace-1')
    expect(afterSendRecords[0]?.sessionId).toBe('sess-1')
    expect(afterSendRecords[0]?.echoHop).toBe(2)
    expect(afterSendRecords[0]?.messageIds).toEqual(['msg_1'])
  })

  it('short-circuits cleanly when runtime/before-send cancels without calling next()', async () => {
    const stages: string[] = []
    const afterSendRecords: OutboundSentRecord[] = []
    bot.hooks = { stages }

    kernel.root.on('runtime/before-send', async () => {
      stages.push('before-send:cancel')
      return { cancelled: true, reason: 'sensitive-word' }
    })
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })

    const result = await bot.sendMessage(TEST_TARGET, 'blocked payload')

    expect(result).toEqual({
      messageIds: [],
      cancelled: true,
      cancelReason: 'sensitive-word',
      chunksSent: 0,
    })
    expect(stages).toEqual(['prepare', 'transform', 'before-send:cancel'])
    expect(afterSendRecords).toHaveLength(0)
  })

  it('returns empty-content cancellation without flushing when normalized content is empty', async () => {
    const stages: string[] = []
    const afterSendRecords: OutboundSentRecord[] = []
    bot.hooks = { stages }
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })

    const result = await bot.sendMessage(TEST_TARGET, [null, false, ''])
    expect(result.cancelled).toBe(true)
    expect(result.cancelReason).toBe('empty-content')
    expect(result.chunksSent).toBe(0)
    expect(stages).toEqual(['prepare', 'transform'])
    expect(afterSendRecords).toHaveLength(0)
  })

  it('propagates options.filterContext as thisArg for Cordis [Context.filter] scoping', async () => {
    const allowedTag = Symbol('allowed')
    const deniedTag = Symbol('denied')
    const allowedCtx = kernel.root.extend({ [allowedTag]: true })
    const deniedCtx = kernel.root.extend({ [deniedTag]: true })

    const seenBefore: string[] = []
    const seenAfter: string[] = []

    allowedCtx.on('runtime/before-send', async (_sendCtx, next) => {
      seenBefore.push('allowed')
      return await next()
    })
    deniedCtx.on('runtime/before-send', async (_sendCtx, next) => {
      seenBefore.push('denied')
      return await next()
    })
    allowedCtx.on('runtime/after-send', () => {
      seenAfter.push('allowed')
    })
    deniedCtx.on('runtime/after-send', () => {
      seenAfter.push('denied')
    })

    const filterContext: OutboundFilterContext = {
      [Context.filter](targetCtx: Context): boolean {
        return Boolean((targetCtx as unknown as Record<symbol, unknown>)[allowedTag])
      },
    }

    await bot.sendMessage(TEST_TARGET, 'scoped ping', { filterContext })

    expect(seenBefore).toEqual(['allowed'])
    expect(seenAfter).toEqual(['allowed'])
  })

  it('aggregates partial chunk failures into AggregateError carrying partialMessageIds', async () => {
    const afterSendRecords: OutboundSentRecord[] = []
    bot.hooks = { failOnChunkIndexes: new Set([1]) }
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })

    const multiChunkFragment = [
      h.text('chunk-1'),
      h.image('https://example.com/2.png'),
      h.image('https://example.com/3.png'),
    ]

    let caughtError: unknown
    try {
      await bot.sendMessage(TEST_TARGET, multiChunkFragment)
    } catch (error: unknown) {
      caughtError = error
    }

    expect(caughtError).toBeInstanceOf(AggregateError)
    const aggregate = caughtError as PartialSendAggregateError
    expect(aggregate.errors).toHaveLength(1)
    expect(aggregate.partialMessageIds).toEqual(['msg_1', 'msg_3'])
    // AntiEchoGuard must receive already-sent chunk IDs even when a later chunk fails.
    expect(afterSendRecords).toHaveLength(1)
    expect(afterSendRecords[0]?.messageIds).toEqual(['msg_1', 'msg_3'])
  })

  it('preserves partialMessageIds, skips final flush, and emits runtime/after-send on mid-loop visit failure or abort', async () => {
    const afterSendRecords: OutboundSentRecord[] = []
    const stages: string[] = []
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })

    // Case 1: chunk 1 flushes ('msg_1'), then chunk 2 visit() throws before final flush.
    bot.hooks = {
      stages,
      onVisit: (_el, index) => {
        if (index === 1) throw new Error('visit boom on chunk 2')
      },
    }
    let visitCaught: unknown
    try {
      await bot.sendMessage(TEST_TARGET, [
        h.text('chunk-1'),
        h.image('https://example.com/2.png'),
        h.text('chunk-3-unreachable'),
      ])
    } catch (error: unknown) {
      visitCaught = error
    }
    expect(visitCaught).toBeInstanceOf(AggregateError)
    const visitAggregate = visitCaught as PartialSendAggregateError
    expect(visitAggregate.partialMessageIds).toEqual(['msg_1'])
    expect(visitAggregate.errors).toHaveLength(1)
    expect(String(visitAggregate.errors[0])).toContain('visit boom on chunk 2')
    expect(stages.filter((stage) => stage.startsWith('flush:'))).toEqual(['flush:0'])
    expect(afterSendRecords).toHaveLength(1)
    expect(afterSendRecords[0]?.messageIds).toEqual(['msg_1'])

    // Case 2: chunk 1 flushes ('msg_1'), then AbortSignal cancels before chunk 3.
    const controller = new AbortController()
    const abortStages: string[] = []
    bot.hooks = {
      stages: abortStages,
      onVisit: (_el, index) => {
        if (index === 1) controller.abort(new Error('mid-send-cancel'))
      },
    }
    let abortCaught: unknown
    try {
      await bot.sendMessage(
        TEST_TARGET,
        [h.text('chunk-1'), h.image('https://example.com/2.png'), h.text('chunk-3')],
        { signal: controller.signal },
      )
    } catch (error: unknown) {
      abortCaught = error
    }
    expect(abortCaught).toBeInstanceOf(AggregateError)
    const abortAggregate = abortCaught as PartialSendAggregateError
    expect(abortAggregate.partialMessageIds).toEqual(['msg_1'])
    expect(String(abortAggregate.errors[0])).toContain('mid-send-cancel')
    expect(abortStages.filter((stage) => stage.startsWith('flush:'))).toEqual(['flush:0'])
    expect(afterSendRecords).toHaveLength(2)
    expect(afterSendRecords[1]?.messageIds).toEqual(['msg_1'])
  })

  it('wires SendOptions.timeoutMs into effective AbortSignal and rejects timed-out deliveries', async () => {
    const afterSendRecords: OutboundSentRecord[] = []
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })

    // Single slow flush exceeding timeoutMs aborts cleanly via synthesized signal.
    bot.hooks = { flushDelayMs: 180 }
    let caught: unknown
    try {
      await bot.sendMessage(TEST_TARGET, 'slow payload', { timeoutMs: 25 })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AggregateError)
    const timeoutAggregate = caught as PartialSendAggregateError
    expect(timeoutAggregate.partialMessageIds).toEqual([])
    expect((timeoutAggregate.errors[0] as Error)?.name).toBe('TimeoutError')
    expect(afterSendRecords).toHaveLength(0)

    // Mid-send timeout after chunk 1 succeeded preserves partialMessageIds & emits after-send.
    bot.hooks = {
      onVisit: async (_el, index) => {
        if (index === 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 60))
        }
      },
    }
    let partialTimeout: unknown
    try {
      await bot.sendMessage(
        TEST_TARGET,
        [h.text('first-chunk'), h.image('https://example.com/slow.png'), h.text('after-timeout')],
        { timeoutMs: 25 },
      )
    } catch (error: unknown) {
      partialTimeout = error
    }
    expect(partialTimeout).toBeInstanceOf(AggregateError)
    const partialAgg = partialTimeout as PartialSendAggregateError
    expect(partialAgg.partialMessageIds).toEqual(['msg_1'])
    expect((partialAgg.errors[0] as Error)?.name).toBe('TimeoutError')
    expect(afterSendRecords).toHaveLength(1)
    expect(afterSendRecords[0]?.messageIds).toEqual(['msg_1'])
  })

  it('validates runtime/before-send outcome instead of throwing TypeError when listener omits return', async () => {
    const afterSendRecords: OutboundSentRecord[] = []
    kernel.root.on('runtime/after-send', (record) => {
      afterSendRecords.push(record)
    })
    kernel.root.on('runtime/before-send', (async (_sendCtx, next) => {
      await next()
      return undefined as unknown as Awaited<ReturnType<typeof next>>
    }) as Parameters<typeof kernel.root.on<'runtime/before-send'>>[1])

    let caught: unknown
    try {
      await bot.sendMessage(TEST_TARGET, 'missing return in interceptor')
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ElysiaError)
    expect(caught).not.toBeInstanceOf(TypeError)
    expect((caught as ElysiaError).httpStatus).toBe(500)
    expect((caught as ElysiaError).message).toContain('return await next()')
    // Already-sent message still triggers runtime/after-send so AntiEchoGuard records it.
    expect(afterSendRecords).toHaveLength(1)
    expect(afterSendRecords[0]?.messageIds).toEqual(['msg_1'])
  })

  it('supports optional MessageAuthor.identityPlatform for cross-identity adapters', () => {
    const author: MessageAuthor = {
      user: { id: 'open-uid-1', name: 'Viewer', isBot: false },
      isSelf: false,
      identityPlatform: 'bililive-open',
    }
    expect(author.identityPlatform).toBe('bililive-open')
  })

  it('fails fast with PROTO_BOT_OFFLINE when bot is offline and honors AbortSignal', async () => {
    bot.setStatus(LoginStatus.OFFLINE)
    let caughtCode: string | undefined
    try {
      await bot.sendMessage(TEST_TARGET, 'ping')
    } catch (error: unknown) {
      caughtCode = ElysiaError.is(error) ? error.code : undefined
    }
    expect(caughtCode).toBe(ProtocolErrorCode.BOT_OFFLINE)

    bot.setStatus(LoginStatus.ONLINE)
    const controller = new AbortController()
    controller.abort(new Error('cancelled by user'))
    await expect(
      bot.sendMessage(TEST_TARGET, 'ping', { signal: controller.signal }),
    ).rejects.toThrowError('cancelled by user')
  })

  it('includes message.create in Bot.features by default and deduplicates overridden methods', () => {
    expect(bot.features).toEqual(['message.create'])
    expect(Object.isFrozen(bot.features)).toBe(true)

    const editableBot = new EditableMockBot(kernel.root)
    expect(editableBot.features).toEqual(['message.create', 'message.update'])
    expect(Object.isFrozen(editableBot.features)).toBe(true)
  })

  it('supports dry-run encode() and throws PROTO_UNSUPPORTED_CAPABILITY for unimplemented methods', async () => {
    const encoded = await bot
      .createEncoder(TEST_TARGET, { skipDegrade: false })
      .encode(h.markdown('**dry-run**'))
    expect(encoded).toEqual([h.text('dry-run')])

    const created = await bot.createMessage(TEST_TARGET, 'hi')
    expect(created).toHaveLength(1)
    expect(created[0]?.id).toBe('msg_1')
    expect(created[0]?.author.isSelf).toBe(true)

    await expect(bot.editMessage(TEST_TARGET, 'msg_1', 'edited')).rejects.toMatchObject({
      code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
      httpStatus: 501,
    })
    await expect(bot.deleteMessage(TEST_TARGET, 'msg_1')).rejects.toMatchObject({
      code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
      httpStatus: 501,
    })
    await expect(
      bot.uploadMedia({ data: new Uint8Array([1, 2]), mime: 'image/png', filename: 'a.png' }),
    ).rejects.toMatchObject({
      code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
      httpStatus: 501,
    })
  })
})

describe('TempMediaStore L0 SSRF + DNS-pinning guard', () => {
  it('blocks loopback, private, and cloud metadata IPs by default and rejects SSRF redirects', async () => {
    const store = new TempMediaStore()
    const blockedUrls = [
      'http://127.0.0.1/secret.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/secret.png',
      'http://10.0.0.1/internal.bin',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]
    for (const blockedUrl of blockedUrls) {
      await expect(
        store.resolve(blockedUrl),
        `expected block for ${blockedUrl}`,
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
        httpStatus: 403,
      })
    }

    // Even when a test injects fetchFn, redirects pivoting to cloud metadata are blocked.
    const redirectStore = new TempMediaStore({
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        }),
    })
    await expect(redirectStore.resolve('https://cdn.example.com/start.png')).rejects.toMatchObject({
      code: ProtocolErrorCode.INVALID_MEDIA_URI,
      httpStatus: 403,
    })
  })

  it('permits loopback only with explicit allowLoopback opt-in while still blocking cloud metadata', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    try {
      const defaultStore = new TempMediaStore()
      await expect(defaultStore.resolve(`http://127.0.0.1:${port}/pic.png`)).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
        httpStatus: 403,
      })

      const loopbackStore = new TempMediaStore({ allowLoopback: true })
      const resolved = await loopbackStore.resolve(`http://127.0.0.1:${port}/pic.png`)
      expect(Array.from(resolved.data)).toEqual([0x89, 0x50, 0x4e, 0x47])
      expect(resolved.mime).toBe('image/png')
      expect(resolved.filename).toBe('pic.png')

      // Cloud metadata stays strictly blocked even with allowLoopback: true.
      await expect(
        loopbackStore.resolve('http://169.254.169.254/latest/meta-data/'),
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.INVALID_MEDIA_URI,
        httpStatus: 403,
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
