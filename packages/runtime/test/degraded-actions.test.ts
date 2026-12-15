import { DatabaseService, SQLITE_MEMORY_PATH, UserFlag } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type ElysiaRootConfig,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  ChannelType,
  type Element,
  h,
  type InboundMessageEvent,
  type InteractionEvent,
  InteractionKind,
  LoginStatus,
  MessageEncoder,
  type OutboundSentRecord,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DegradedActionStore,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  MiddlewareOrder,
  parseDegradedActionIndex,
  RuntimeServiceImpl,
  SelfMessagePolicy,
} from '../src/index.ts'

const NON_BUTTON_CAPS: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4000,
  safeChunkLength: 3500,
  recommendedRatePerSec: 5,
})

class TextOnlyEncoder extends MessageEncoder {
  private readonly buffer: string[] = []
  private readonly onFlush: (text: string) => string

  constructor(
    bot: Bot,
    target: ChannelTarget,
    options: SendOptions,
    onFlush: (text: string) => string,
  ) {
    super(bot, target, options)
    this.onFlush = onFlush
  }

  protected async visit(element: Element): Promise<void> {
    this.buffer.push(h.toPlainText([element]))
  }

  protected async flush(): Promise<void> {
    const text = this.buffer.join('').trim()
    this.buffer.length = 0
    if (text.length === 0) return
    this.results.push(this.onFlush(text))
  }
}

class TextOnlyBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = NON_BUTTON_CAPS
  readonly sent: Array<{ readonly messageId: string; readonly text: string }> = []
  private seq = 0

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  override createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
    return new TextOnlyEncoder(this, target, options ?? {}, (text) => {
      this.seq += 1
      const messageId = `sent-${this.seq}`
      this.sent.push({ messageId, text })
      return messageId
    })
  }
}

class StaticConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StaticConfigService.provide)
    const data: ElysiaRootConfig = {
      schemaVersion: 1,
      runtime: {
        prefixes: ['/'],
        nicknames: ['Elysia'],
        defaultLocale: 'zh-CN',
        selfMessagePolicy: SelfMessagePolicy.OBSERVE_ONLY,
        strictSecrets: false,
        permissionLevels: [
          { id: 'member', label: 'Member', rank: 10, tierAlias: 'member' },
          { id: 'admin', label: 'Admin', rank: 100, tierAlias: 'admin' },
        ],
        defaultChannelRouting: {
          mode: 'shared',
          fallback: 'claim',
          allowMentionOverride: true,
          failoverGraceMs: 30_000,
        },
        log: { level: 'warn', ringBufferSize: 100, file: { enabled: false } },
        shutdown: { drainTimeoutMs: 2_000, hardTimeoutMs: 5_000 },
      },
      database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
      webui: { enabled: false, host: '127.0.0.1', port: 5140, auth: { mode: 'token' } },
      agent: {
        defaultModel: 'anthropic/claude-sonnet-4-5',
        maxStepsPerTurn: 8,
        maxConcurrentTurns: 4,
        defaultTemperature: 0.7,
        toolsSecurity: { approvalTimeoutMs: 60_000 },
      },
      entries: [],
    }
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'degraded-act-test',
      loadedAt: Date.now(),
      data,
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

const activeHandles: KernelHandle[] = []

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) await handle.shutdown({ reason: ShutdownReason.MANUAL })
  }
})

describe('Degraded button /act <N> tracking and synthetic protocol/interaction dispatch', () => {
  it('parses /act <N> and enforces TTL and quote-exact targeting in DegradedActionStore', () => {
    expect(parseDegradedActionIndex('/act 1')).toBe(1)
    expect(parseDegradedActionIndex('  /ACT   2  ')).toBe(2)
    expect(parseDegradedActionIndex('/act 0')).toBeNull()
    expect(parseDegradedActionIndex('act 1')).toBeNull()

    const store = new DegradedActionStore({ capacity: 16, ttlMs: 1_000 })
    const target: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      isDirect: false,
    }
    const baseRecord = (messageId: string, actionId: string, ts: number): OutboundSentRecord => ({
      target,
      messageIds: [messageId],
      elements: [],
      echoHop: 1,
      timestamp: ts,
      degradedActions: [{ index: 1, id: actionId, label: 'Run' }],
    })

    store.record(baseRecord('m-old', 'act:old', 100), 100)
    store.record(baseRecord('m-new', 'act:new', 200), 200)

    expect(
      store.resolve({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        actionIndex: 1,
        nowMs: 500,
      })?.action.id,
    ).toBe('act:new')
    expect(
      store.resolve({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        actionIndex: 1,
        quotedMessageId: 'm-old',
        nowMs: 500,
      })?.action.id,
    ).toBe('act:old')
    expect(
      store.resolve({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        actionIndex: 1,
        quotedMessageId: 'm-unrelated',
        nowMs: 500,
      }),
    ).toBeNull()
    expect(
      store.resolve({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        actionIndex: 1,
        nowMs: 1_500,
      }),
    ).toBeNull()
  })

  it('tracks degraded buttons inside cards on non-button bots and emits synthetic protocol/interaction on /act N', async () => {
    const handle = createKernel({
      rootDir: '/virtual/degraded-actions',
      logLevel: LogLevel.WARN,
      ringBufferSize: 100,
      logDestination: { write() {} },
    })
    activeHandles.push(handle)
    await handle.mountRootChild(RootChildGroup.CONTROL_PLANE, StaticConfigService)
    await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await handle.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

    const ctx = handle.root
    const bot = new TextOnlyBot(ctx, 'onebot', 'bot-1')
    bot.setStatus(LoginStatus.ONLINE)
    ctx.protocol.registerBot(bot)

    const interactions: InteractionEvent[] = []
    ctx.on('protocol/interaction', (event) => {
      interactions.push(event)
    })

    let businessMiddlewareInvocations = 0
    ctx.runtime.middleware(
      async (_session, next) => {
        businessMiddlewareInvocations += 1
        return next()
      },
      { order: MiddlewareOrder.BUSINESS },
    )

    const target: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      guildId: 'g-1',
      isDirect: false,
    }
    const cardSend = await ctx.runtime.send(target, [
      h.card({ title: 'Approval Required' }, [
        h.text('Execute dangerous tool?'),
        h.button({ id: 'fusion:approval:approve:apr-1', type: 'action', label: '批准' }),
        h.button({ id: 'fusion:approval:reject:apr-1', type: 'action', label: '拒绝' }),
      ]),
    ])
    expect(cardSend.messageIds).toEqual(['sent-1'])
    expect(bot.sent[0]?.text).toContain('/act 1')
    expect(bot.sent[0]?.text).toContain('/act 2')

    const makeActInbound = (text: string, quoteId?: string): InboundMessageEvent => ({
      eventId: `evt-${Math.random()}`,
      type: 'message',
      platform: 'onebot',
      botId: 'bot-1',
      timestamp: Date.now(),
      target,
      author: { user: { id: 'admin-1', name: 'Admin', isBot: false }, isSelf: false },
      message: {
        id: `in-${Math.random()}`,
        elements: [h.at('bot-1', 'Elysia'), h.text(` ${text}`)],
        text: `@Elysia ${text}`,
        channel: { id: 'ch-1', type: ChannelType.TEXT, guildId: 'g-1' },
        author: { user: { id: 'admin-1', name: 'Admin', isBot: false }, isSelf: false },
        ...(quoteId !== undefined ? { quote: { id: quoteId } } : {}),
        createdAt: Date.now(),
      },
    })

    await ctx.runtime.dispatchInbound(makeActInbound('/act 1'))
    expect(interactions).toHaveLength(1)
    expect(interactions[0]?.kind).toBe(InteractionKind.BUTTON)
    expect(interactions[0]?.actionId).toBe('fusion:approval:approve:apr-1')
    expect(interactions[0]?.messageId).toBe('sent-1')
    expect(businessMiddlewareInvocations).toBe(0)

    await ctx.runtime.dispatchInbound(makeActInbound('/act 2', 'sent-1'))
    expect(interactions).toHaveLength(2)
    expect(interactions[1]?.actionId).toBe('fusion:approval:reject:apr-1')
    expect(businessMiddlewareInvocations).toBe(0)

    // Unknown action index does not swallow the message
    await ctx.runtime.dispatchInbound(makeActInbound('/act 9'))
    expect(interactions).toHaveLength(2)
    expect(businessMiddlewareInvocations).toBe(1)

    // Banned or level <= 0 principals MUST be blocked before emitting protocol/interaction
    const bannedUser = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'banned-1',
      displayName: 'Banned',
    })
    await ctx.identity.setUserFlag(bannedUser.id, UserFlag.BANNED, true)

    const zeroLevelUser = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'blocked-level-1',
      displayName: 'ZeroLevel',
    })
    await ctx.identity.setUserLevel(zeroLevelUser.id, 0)

    const makeActAs = (uid: string): InboundMessageEvent => ({
      ...makeActInbound('/act 1'),
      author: { user: { id: uid, name: uid, isBot: false }, isSelf: false },
      message: {
        ...makeActInbound('/act 1').message,
        author: { user: { id: uid, name: uid, isBot: false }, isSelf: false },
      },
    })
    await ctx.runtime.dispatchInbound(makeActAs('banned-1'))
    await ctx.runtime.dispatchInbound(makeActAs('blocked-level-1'))
    expect(interactions).toHaveLength(2)
  })
})
