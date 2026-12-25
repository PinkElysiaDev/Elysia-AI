import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  Context,
  createKernel,
  createSecretRedactor,
  ElysiaError,
  type ElysiaRootConfig,
  ErrorDomain,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  SessionUserError,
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
  LoginStatus,
  MessageEncoder,
  type OutboundFilterContext,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AntiEchoGuard,
  ChannelFlag,
  computeNextCronRunAt,
  FilterServiceImpl,
  handled,
  I18nServiceImpl,
  IdentityServiceImpl,
  type InboundSession,
  isEchoHopExceeded,
  JobStatus,
  MAX_MIDDLEWARE_DEPTH,
  MiddlewareOrder,
  parseCronExpression,
  RUNTIME_SESSION_DISPOSED_CODE,
  RuntimeErrorCode,
  RuntimeServiceImpl,
  type RuntimeServiceOptions,
  SchedulerErrorCode,
  SchedulerServiceImpl,
  type SchedulerServiceOptions,
  ScheduleType,
  SELF_PASSTHROUGH_BURST_HEADROOM,
  SelfMessagePolicy,
} from '../src/index.ts'

const MEMBER_RANK = 10
const ADMIN_RANK = 100
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000

interface SentCapture {
  readonly target: ChannelTarget
  readonly text: string
  readonly messageId: string
  readonly echoHop: number
}

const DEFAULT_BOT_CAPS: BotCapabilities = Object.freeze({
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

class RecordingEncoder extends MessageEncoder {
  private readonly onFlush: (text: string) => string
  private readonly buffer: string[] = []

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
    this.buffer.push(h.toPlainText(element))
  }

  async flush(): Promise<void> {
    const text = this.buffer.join('')
    this.buffer.length = 0
    if (text.length === 0) return
    const id = this.onFlush(text)
    this.results.push(id)
  }
}

class MemoryBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = DEFAULT_BOT_CAPS
  readonly sent: SentCapture[] = []
  private nextId = 1

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new RecordingEncoder(this, target, options, (text) => {
      const messageId = `sent-${String(this.nextId++)}`
      this.sent.push({
        target,
        text,
        messageId,
        echoHop: options.echoHop ?? 1,
      })
      return messageId
    })
  }
}

class MutableTestConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot

  constructor(ctx: Context, initial: ElysiaRootConfig) {
    super(ctx, MutableTestConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'runtime-pipeline-test',
      loadedAt: Date.now(),
      data: initial,
    })
  }

  setSelfMessagePolicy(policy: SelfMessagePolicy): void {
    this.setRuntimeConfig({ selfMessagePolicy: policy })
  }

  setRuntimeConfig(patch: Partial<ElysiaRootConfig['runtime']>): void {
    this.snapshot = Object.freeze({
      ...this.snapshot,
      rev: this.snapshot.rev + 1,
      data: {
        ...this.snapshot.data,
        runtime: { ...this.snapshot.data.runtime, ...patch },
      },
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: this.snapshot.rev, snapshotHash: 'test', rawJsonc: '{}', data: {} }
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

function createBaseConfig(
  policy: SelfMessagePolicy = SelfMessagePolicy.OBSERVE_ONLY,
): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: policy,
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
        { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
      ],
      defaultChannelRouting: {
        mode: 'shared',
        fallback: 'claim',
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      log: { level: 'debug', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
      shutdown: { drainTimeoutMs: DEFAULT_DRAIN_MS, hardTimeoutMs: DEFAULT_HARD_MS },
    },
    database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
    webui: { enabled: false, host: '127.0.0.1', port: DEFAULT_WEBUI_PORT, auth: { mode: 'token' } },
    agent: {
      defaultModel: 'anthropic/claude-sonnet-4-5',
      maxStepsPerTurn: DEFAULT_MAX_STEPS,
      maxConcurrentTurns: DEFAULT_MAX_TURNS,
      defaultTemperature: DEFAULT_TEMPERATURE,
      toolsSecurity: { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
    },
    entries: [],
  }
}

function makeInboundEvent(overrides: {
  readonly eventId?: string
  readonly platform?: string
  readonly botId?: string
  readonly channelId?: string
  readonly guildId?: string
  readonly isDirect?: boolean
  readonly messageId?: string
  readonly text?: string
  readonly elements?: readonly Element[]
  readonly userId?: string
  readonly isSelf?: boolean
  readonly isBot?: boolean
  readonly identityPlatform?: string
}): InboundMessageEvent {
  const platform = overrides.platform ?? 'onebot'
  const botId = overrides.botId ?? 'bot-1'
  const channelId = overrides.channelId ?? 'ch-1'
  const isDirect = overrides.isDirect ?? false
  const text = overrides.text ?? 'hello'
  const elements = overrides.elements ?? [h.text(text)]
  const userId = overrides.userId ?? (overrides.isSelf ? botId : 'u-100')
  const author = {
    user: { id: userId, name: 'Tester', isBot: overrides.isBot ?? false },
    isSelf: overrides.isSelf ?? false,
    ...(overrides.identityPlatform !== undefined
      ? { identityPlatform: overrides.identityPlatform }
      : {}),
  }

  return {
    eventId: overrides.eventId ?? `evt-${Math.random().toString(36).slice(2)}`,
    type: 'message',
    platform,
    botId,
    timestamp: Date.now(),
    target: {
      platform,
      botId,
      channelId,
      guildId: isDirect ? undefined : (overrides.guildId ?? 'g-1'),
      isDirect,
    },
    message: {
      id: overrides.messageId ?? `msg-${Math.random().toString(36).slice(2)}`,
      elements,
      text,
      channel: {
        id: channelId,
        type: isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
        name: 'General',
        guildId: isDirect ? undefined : (overrides.guildId ?? 'g-1'),
      },
      author,
      createdAt: Date.now(),
    },
    author,
  }
}

interface Harness {
  readonly handle: KernelHandle
  readonly ctx: Context
  readonly configSvc: MutableTestConfigService
  readonly bot: MemoryBot
}

const activeHandles: KernelHandle[] = []

async function createRuntimeHarness(options?: {
  readonly policy?: SelfMessagePolicy
  readonly runtimeOptions?: RuntimeServiceOptions
  readonly schedulerOptions?: SchedulerServiceOptions
}): Promise<Harness> {
  const handle = createKernel({
    rootDir: '/virtual/runtime-pipeline-test',
    logLevel: LogLevel.DEBUG,
    ringBufferSize: DEFAULT_LOG_RING_SIZE,
    logDestination: { write() {} },
  })
  activeHandles.push(handle)
  await handle.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    MutableTestConfigService,
    createBaseConfig(options?.policy),
  )
  await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await handle.mountRootChild(
    RootChildGroup.BUSINESS,
    RuntimeServiceImpl,
    options?.runtimeOptions ?? {},
  )
  await handle.mountRootChild(
    RootChildGroup.BUSINESS,
    SchedulerServiceImpl,
    options?.schedulerOptions ?? {},
  )

  const ctx = handle.root
  const configSvc = ctx.get('config', true) as unknown as MutableTestConfigService
  const bot = new MemoryBot(ctx, 'onebot', 'bot-1')
  bot.setStatus(LoginStatus.ONLINE)
  ctx.protocol.registerBot(bot)

  return { handle, ctx, configSvc, bot }
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) {
      await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
})

describe('RuntimeService inbound pipeline & self-message governance', () => {
  it('T-421-01: enforces three-state selfMessagePolicy isolation and ALLOW_SELF_MESSAGE override', async () => {
    const { ctx, configSvc } = await createRuntimeHarness({ policy: SelfMessagePolicy.IGNORE })
    const normalHits: boolean[] = []
    const observeHits: boolean[] = []

    ctx.runtime.middleware(
      async (session, next) => {
        normalHits.push(session.observeOnly)
        return next()
      },
      { name: 'normal-a' },
    )
    ctx.runtime.middleware(
      async (session, next) => {
        observeHits.push(session.observeOnly)
        return next()
      },
      { includeSelf: true, name: 'observer-b' },
    )

    const selfEvent = makeInboundEvent({ isSelf: true, isBot: true, text: 'self ping' })

    // 1. ignore: neither A nor B triggers
    await ctx.runtime.dispatchInbound(selfEvent)
    expect(normalHits).toEqual([])
    expect(observeHits).toEqual([])

    // 2. observe-only: only B triggers with observeOnly === true
    configSvc.setSelfMessagePolicy(SelfMessagePolicy.OBSERVE_ONLY)
    await ctx.runtime.dispatchInbound(selfEvent)
    expect(normalHits).toEqual([])
    expect(observeHits).toEqual([true])

    // 3. passthrough: both A and B trigger with observeOnly === false
    configSvc.setSelfMessagePolicy(SelfMessagePolicy.PASSTHROUGH)
    await ctx.runtime.dispatchInbound(selfEvent)
    expect(normalHits).toEqual([false])
    expect(observeHits).toEqual([true, false])

    // 4. ChannelFlag.ALLOW_SELF_MESSAGE overrides global 'ignore' to passthrough
    configSvc.setSelfMessagePolicy(SelfMessagePolicy.IGNORE)
    await ctx.runtime.setChannelFlag('onebot', 'ch-1', ChannelFlag.ALLOW_SELF_MESSAGE, true)
    await ctx.runtime.dispatchInbound(selfEvent)
    expect(normalHits).toEqual([false, false])
    expect(observeHits).toEqual([true, false, false])
  })

  it('T-421-02: never falsely blocks third-party bots under selfMessagePolicy=ignore', async () => {
    const { ctx } = await createRuntimeHarness({ policy: SelfMessagePolicy.IGNORE })
    const seen: { isSelf: boolean; isBot: boolean; text: string }[] = []

    ctx.runtime.middleware(async (session) => {
      seen.push({ isSelf: session.isSelf, isBot: session.isBot, text: session.text })
      return handled()
    })

    await ctx.runtime.dispatchInbound(
      makeInboundEvent({
        userId: 'third-party-bot-99',
        isSelf: false,
        isBot: true,
        text: 'weather report',
      }),
    )

    expect(seen).toEqual([{ isSelf: false, isBot: true, text: 'weather report' }])
  })

  it('T-421-03: circuit-breaks self-echo loops after maxSelfEchoHops with WARN log', async () => {
    const { ctx, bot, handle } = await createRuntimeHarness({
      policy: SelfMessagePolicy.PASSTHROUGH,
      runtimeOptions: { maxSelfEchoHops: 2 },
    })

    expect(isEchoHopExceeded(Number.NaN, 2)).toBe(true)
    expect(isEchoHopExceeded(Number.POSITIVE_INFINITY, 2)).toBe(true)

    const observedHops: number[] = []
    ctx.runtime.middleware(async (session) => {
      observedHops.push(session.echoHop)
      return `echo:${session.text}`
    })

    // Simulate platform echoing every outbound message back as author.isSelf = true
    const echoQueue: InboundMessageEvent[] = []
    ctx.on('runtime/after-send', (record) => {
      echoQueue.push(
        makeInboundEvent({
          channelId: record.target.channelId,
          guildId: record.target.guildId,
          messageId: record.messageIds[0],
          text: h.toPlainText(record.elements),
          isSelf: true,
          isBot: true,
        }),
      )
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'ping', isSelf: false }))
    while (echoQueue.length > 0) {
      const nextEcho = echoQueue.shift()
      if (nextEcho !== undefined) {
        await ctx.runtime.dispatchInbound(nextEcho)
      }
    }

    // Hop 0 (user) -> sends M1 (hop 1) -> Hop 1 -> sends M2 (hop 2) -> Hop 2 -> sends M3 (hop 3) -> Hop 3 DROPPED!
    expect(observedHops).toEqual([0, 1, 2])
    expect(bot.sent).toHaveLength(3)
    const warnLogs = handle.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.level === LogLevel.WARN)
    expect(warnLogs.some((entry) => entry.message.includes('anti-echo circuit breaker'))).toBe(true)

    // Verify AntiEchoGuard content-hash fallback when messageId is rewritten by platform
    const guard = new AntiEchoGuard({ capacity: 16, ttlMs: 5_000 })
    guard.recordOutbound({
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      messageIds: ['orig-1'],
      text: '  same content  ',
      echoHop: 3,
      now: 1_000,
    })
    expect(
      guard.resolveEchoHop({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        messageId: 'rewritten-id',
        text: 'same content',
        now: 2_000,
      }),
    ).toBe(3)
  })

  it('T-421-04: respects layered MiddlewareOrder, Fragment/handled() termination, and session.disposed lifecycle', async () => {
    const { ctx, bot } = await createRuntimeHarness({
      runtimeOptions: { isStrictDisposedGuard: true },
    })
    const trace: number[] = []
    const captured: { session: InboundSession | null; target: ChannelTarget | null } = {
      session: null,
      target: null,
    }

    ctx.runtime.middleware(
      async (_session, next) => {
        trace.push(MiddlewareOrder.SECURITY)
        return next()
      },
      { order: MiddlewareOrder.SECURITY },
    )
    ctx.runtime.middleware(
      async (session, next) => {
        trace.push(MiddlewareOrder.COMMANDS)
        if (session.text === '/ping') return 'ok'
        return next()
      },
      { order: MiddlewareOrder.COMMANDS },
    )
    ctx.runtime.middleware(
      async (_session, next) => {
        trace.push(MiddlewareOrder.BUSINESS)
        return next()
      },
      { order: MiddlewareOrder.BUSINESS },
    )
    ctx.runtime.middleware(
      async (session, next) => {
        trace.push(MiddlewareOrder.FUSION)
        if (session.text === 'ask ai') {
          captured.session = session
          captured.target = session.target
          return handled()
        }
        return next()
      },
      { order: MiddlewareOrder.FUSION },
    )
    ctx.runtime.middleware(
      async () => {
        trace.push(MiddlewareOrder.FALLBACK)
        return 'fallback'
      },
      { order: MiddlewareOrder.FALLBACK },
    )

    // Case 1: COMMANDS returns Fragment 'ok', skipping 200/500/900
    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: '/ping' }))
    expect(trace).toEqual([-100, 100])
    expect(bot.sent.map((item) => item.text)).toEqual(['ok'])

    // Case 2: FUSION captures target and returns handled(), skipping 900; session becomes disposed
    trace.length = 0
    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'ask ai' }))
    expect(trace).toEqual([-100, 100, 200, 500])
    expect(bot.sent).toHaveLength(1)
    expect(captured.session).not.toBeNull()
    expect(captured.session?.disposed).toBe(true)

    await expect(captured.session?.send('late reply')).rejects.toMatchObject({
      code: RUNTIME_SESSION_DISPOSED_CODE,
    })

    // Async delivery via persistent ChannelTarget still succeeds cleanly
    expect(captured.target).not.toBeNull()
    if (captured.target !== null) {
      const outcome = await ctx.runtime.send(captured.target, 'async ai answer')
      expect(outcome.cancelled).toBe(false)
      expect(outcome.messageIds).toHaveLength(1)
      expect(bot.sent[1]?.text).toBe('async ai answer')
    }
  })

  it('T-421-05: throws RUNTIME_MIDDLEWARE_MAX_DEPTH at 65th nested layer and on recursive dispatchInbound', async () => {
    const { ctx } = await createRuntimeHarness()
    const disposers: (() => void)[] = []

    for (let i = 0; i < MAX_MIDDLEWARE_DEPTH + 1; i += 1) {
      disposers.push(
        ctx.runtime.middleware(async (_session, next) => next(), {
          order: i,
          name: `layer-${String(i)}`,
        }),
      )
    }

    await expect(
      ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'deep' })),
    ).rejects.toMatchObject({ code: RuntimeErrorCode.MIDDLEWARE_MAX_DEPTH })

    for (const dispose of disposers) dispose()

    // Recursive re-entrant dispatchInbound also trips MAX_DEPTH without Node RangeError
    ctx.runtime.middleware(async (session) => {
      await ctx.runtime.dispatchInbound(session.rawEvent)
      return handled()
    })

    await expect(
      ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'recurse' })),
    ).rejects.toMatchObject({
      code: RuntimeErrorCode.MIDDLEWARE_MAX_DEPTH,
    })
  })

  it('T-421-06: enforces Context.filter isolation on session-created, middlewares, and single-dispatch outbound hooks', async () => {
    const { ctx } = await createRuntimeHarness()
    const pluginASessionEvents: string[] = []
    const pluginAMiddlewareHits: string[] = []
    const pluginBSessionEvents: string[] = []
    const pluginBMiddlewareHits: string[] = []
    let beforeSendCalls = 0
    let afterSendCalls = 0
    let scopedBeforeSendHits = 0

    const scopedA = ctx.filters.scope(ctx, "guildId == 'g_1'", 'plugin-a')
    scopedA.on('runtime/session-created', (session) => {
      pluginASessionEvents.push(session.messageId)
    })
    scopedA.runtime.middleware(async (session, next) => {
      pluginAMiddlewareHits.push(session.messageId)
      return next()
    })
    scopedA.on('runtime/before-send', async (_sendCtx, next) => {
      scopedBeforeSendHits += 1
      return next()
    })

    ctx.on('runtime/session-created', (session) => {
      pluginBSessionEvents.push(session.messageId)
    })
    ctx.runtime.middleware(async (session, next) => {
      pluginBMiddlewareHits.push(session.messageId)
      return next()
    })
    ctx.on('runtime/before-send', async (_sendCtx, next) => {
      beforeSendCalls += 1
      return next()
    })
    ctx.on('runtime/after-send', () => {
      afterSendCalls += 1
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ guildId: 'g_2', messageId: 'm-g2' }))
    await ctx.runtime.dispatchInbound(makeInboundEvent({ isDirect: true, messageId: 'm-dm' }))
    await ctx.runtime.dispatchInbound(makeInboundEvent({ guildId: 'g_1', messageId: 'm-g1' }))

    expect(pluginASessionEvents).toEqual(['m-g1'])
    expect(pluginAMiddlewareHits).toEqual(['m-g1'])
    expect(pluginBSessionEvents).toEqual(['m-g2', 'm-dm', 'm-g1'])
    expect(pluginBMiddlewareHits).toEqual(['m-g2', 'm-dm', 'm-g1'])

    // Verify single-dispatch outbound hook + OutboundFilterContext filtering
    await ctx.runtime.send(
      { platform: 'onebot', botId: 'bot-1', channelId: 'ch-2', guildId: 'g_2', isDirect: false },
      'out-g2',
    )
    await ctx.runtime.send(
      { platform: 'onebot', botId: 'bot-1', channelId: 'ch-1', guildId: 'g_1', isDirect: false },
      'out-g1',
    )

    expect(beforeSendCalls).toBe(2)
    expect(afterSendCalls).toBe(2)
    expect(scopedBeforeSendHits).toBe(1)
  })

  it('drops inbound messages from an adapter mounted under a failing ctx.filters.scope before entering the pipeline', async () => {
    const { ctx, handle } = await createRuntimeHarness()
    const scopedAdapterCtx = ctx.filters.scope(ctx, "guildId == 'g_allowed'", 'adapter-onebot')
    const scopedBot = new MemoryBot(scopedAdapterCtx, 'onebot', 'bot-scoped')
    scopedBot.setStatus(LoginStatus.ONLINE)
    scopedAdapterCtx.protocol.registerBot(scopedBot)

    const seenMessageIds: string[] = []
    ctx.runtime.middleware(async (session) => {
      seenMessageIds.push(session.messageId)
      return handled()
    })

    await ctx.runtime.dispatchInbound(
      makeInboundEvent({ botId: 'bot-scoped', guildId: 'g_blocked', messageId: 'm-blocked' }),
    )
    await ctx.runtime.dispatchInbound(
      makeInboundEvent({ botId: 'bot-scoped', isDirect: true, messageId: 'm-direct-blocked' }),
    )
    await ctx.runtime.dispatchInbound(
      makeInboundEvent({ botId: 'bot-scoped', guildId: 'g_allowed', messageId: 'm-allowed' }),
    )

    expect(seenMessageIds).toEqual(['m-allowed'])
    const dropLogs = handle.logBuffer
      .queryAfter(0)
      .items.filter((entry) =>
        entry.message.includes('inbound message dropped by adapter filter scope'),
      )
    expect(dropLogs).toHaveLength(2)
  })

  it('T-421-07: translates SessionUserError in user locale and logs only debug (zero error logs)', async () => {
    const { ctx, bot, handle } = await createRuntimeHarness()
    ctx.i18n.define('en', { perm: { denied: 'Access denied for this action.' } })
    ctx.i18n.define('zh-CN', { perm: { denied: '权限不足。' } })

    const account = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-en-user',
      displayName: 'Alice',
    })
    await ctx.identity.setUserLocale(account.id, 'en-US')

    ctx.runtime.middleware(async () => {
      throw new SessionUserError({
        code: 'PERM_DENIED',
        domain: ErrorDomain.PERM,
        message: 'not permitted',
        userMessageKey: 'perm.denied',
        httpStatus: 403,
      })
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ userId: 'u-en-user', text: 'secret' }))

    expect(bot.sent.map((item) => item.text)).toEqual(['Access denied for this action.'])
    const errorLogs = handle.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.level === LogLevel.ERROR)
    expect(errorLogs).toHaveLength(0)
  })

  it('T-421-08: removes middleware and cancels pending session.prompt() with null on plugin unload', async () => {
    const { ctx } = await createRuntimeHarness()
    let promptPromise: Promise<string | null> | null = null
    let triggerCount = 0

    const fiber = ctx.plugin({
      name: 'ephemeral-prompt-plugin',
      inject: ['runtime'] as const,
      apply(pluginCtx) {
        pluginCtx.runtime.middleware(async (session) => {
          triggerCount += 1
          promptPromise = session.prompt({ timeoutMs: 30_000 })
          await promptPromise
          return handled()
        })
      },
    })
    await fiber

    const dispatchPromise = ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'start flow' }))
    // Yield a macrotask so dispatch reaches session.prompt()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(promptPromise).not.toBeNull()

    // Unload plugin fiber while prompt() is suspended
    await fiber.dispose()
    expect(await promptPromise).toBeNull()
    await dispatchPromise

    // Subsequent inbound messages no longer hit the unloaded plugin's middleware
    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'after unload' }))
    expect(triggerCount).toBe(1)
  })

  it('R04: skips middleware disposed while an inbound pipeline is already in flight', async () => {
    const { ctx } = await createRuntimeHarness()
    const executionOrder: string[] = []
    let disposeTargetMiddleware: (() => void) | null = null

    ctx.runtime.middleware(
      async (_session, next) => {
        executionOrder.push('before-dispose')
        disposeTargetMiddleware?.()
        return next()
      },
      { order: MiddlewareOrder.PREPROCESS, name: 'disposer-mw' },
    )
    disposeTargetMiddleware = ctx.runtime.middleware(
      async (_session, next) => {
        executionOrder.push('disposed-mw')
        return next()
      },
      { order: MiddlewareOrder.BUSINESS, name: 'victim-mw' },
    )
    ctx.runtime.middleware(
      async () => {
        executionOrder.push('after-mw')
        return handled()
      },
      { order: MiddlewareOrder.FALLBACK, name: 'tail-mw' },
    )

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'in-flight-dispose' }))
    expect(executionOrder).toEqual(['before-dispose', 'after-mw'])

    executionOrder.length = 0
    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'subsequent-dispatch' }))
    expect(executionOrder).toEqual(['before-dispose', 'after-mw'])
  })

  it('C28: resolves principal via author.identityPlatform without splitting cross-domain accounts', async () => {
    const { ctx } = await createRuntimeHarness()
    const bililiveBot = new MemoryBot(ctx, 'bililive', 'bili-room-1')
    bililiveBot.setStatus(LoginStatus.ONLINE)
    ctx.protocol.registerBot(bililiveBot)

    const adapterProvisioned = await ctx.identity.resolveOrCreateAccount({
      platform: 'bililive-open',
      platformUid: 'open-id-9001',
      displayName: 'OpenViewer',
    })

    let observedSessionPlatform = ''
    let observedPrincipalPlatform = ''
    let observedUserId: string | null = null
    ctx.runtime.middleware(async (session) => {
      observedSessionPlatform = session.platform
      observedPrincipalPlatform = session.principal.platform
      observedUserId = session.userId
      return handled()
    })

    await ctx.runtime.dispatchInbound(
      makeInboundEvent({
        platform: 'bililive',
        botId: 'bili-room-1',
        channelId: 'room-100',
        userId: 'open-id-9001',
        identityPlatform: 'bililive-open',
        text: 'hello stream',
      }),
    )

    expect(observedSessionPlatform).toBe('bililive')
    expect(observedPrincipalPlatform).toBe('bililive-open')
    expect(observedUserId).toBe(adapterProvisioned.id)

    // Ensure no split account was provisioned under raw 'bililive'
    expect(await ctx.identity.resolveAccount('bililive', 'open-id-9001')).toBeNull()
  })

  it('C28: circuit-breaks passthrough self-echo bursts even when platform rewrites both messageId and text', async () => {
    let nowMs = 10_000
    const maxSelfEchoHops = 2
    const echoWindowMs = 5_000
    const expectedBurstLimit = maxSelfEchoHops + SELF_PASSTHROUGH_BURST_HEADROOM

    // 1. Unit test sliding window admission, channel isolation, expiry, and NaN fail-closed
    const guard = new AntiEchoGuard({ capacity: 32, ttlMs: echoWindowMs })
    for (let idx = 1; idx <= expectedBurstLimit; idx += 1) {
      const verdict = guard.tryConsumePassthroughSlot({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-a',
        maxSelfEchoHops,
        windowMs: echoWindowMs,
        now: nowMs + idx * 100,
      })
      expect(verdict.isAllowed).toBe(true)
      expect(verdict.currentCount).toBe(idx)
    }
    const overflow = guard.tryConsumePassthroughSlot({
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-a',
      maxSelfEchoHops,
      windowMs: echoWindowMs,
      now: nowMs + 1_000,
    })
    expect(overflow.isAllowed).toBe(false)
    expect(overflow.limit).toBe(expectedBurstLimit)

    // Different channel stays unaffected
    expect(
      guard.tryConsumePassthroughSlot({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-b',
        maxSelfEchoHops,
        windowMs: echoWindowMs,
        now: nowMs + 1_000,
      }).isAllowed,
    ).toBe(true)

    // After sliding window expires, ch-a recovers
    expect(
      guard.tryConsumePassthroughSlot({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-a',
        maxSelfEchoHops,
        windowMs: echoWindowMs,
        now: nowMs + echoWindowMs + 500,
      }).isAllowed,
    ).toBe(true)

    // Non-finite maxSelfEchoHops fails closed
    expect(
      guard.tryConsumePassthroughSlot({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-c',
        maxSelfEchoHops: Number.NaN,
        now: nowMs,
      }).isAllowed,
    ).toBe(false)

    // 2. Full pipeline adversarial loop: platform mutates BOTH messageId AND text on every echo
    const { ctx, bot, handle } = await createRuntimeHarness({
      policy: SelfMessagePolicy.PASSTHROUGH,
      runtimeOptions: { maxSelfEchoHops, echoWindowMs, now: () => nowMs },
    })

    let rewriteCounter = 0
    const echoQueue: InboundMessageEvent[] = []
    ctx.on('runtime/after-send', (record) => {
      rewriteCounter += 1
      echoQueue.push(
        makeInboundEvent({
          channelId: record.target.channelId,
          guildId: record.target.guildId,
          messageId: `rewritten-platform-id-${String(rewriteCounter)}`,
          text: `[platform-rewritten-${String(rewriteCounter)}] ${h.toPlainText(record.elements)}!`,
          isSelf: true,
          isBot: true,
        }),
      )
    })

    const admittedTexts: string[] = []
    ctx.runtime.middleware(async (session) => {
      admittedTexts.push(session.text)
      return `reply-${String(admittedTexts.length)}`
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'trigger', isSelf: false }))
    while (echoQueue.length > 0 && rewriteCounter < 20) {
      const nextEcho = echoQueue.shift()
      if (nextEcho !== undefined) {
        nowMs += 100
        await ctx.runtime.dispatchInbound(nextEcho)
      }
    }

    // 1 user message + 4 self passthrough admissions (= maxSelfEchoHops + 2); 5th self echo circuit-broken!
    expect(admittedTexts).toHaveLength(1 + expectedBurstLimit)
    expect(bot.sent).toHaveLength(1 + expectedBurstLimit)
    const burstWarnLogs = handle.logBuffer
      .queryAfter(0)
      .items.filter(
        (entry) =>
          entry.level === LogLevel.WARN &&
          entry.message.includes('passthrough burst circuit breaker'),
      )
    expect(burstWarnLogs.length).toBeGreaterThanOrEqual(1)
  })

  it('C28: fails closed on Context.filter when targetCtx has FILTER_SCOPE_SYMBOL or ctx.filters is unavailable', async () => {
    const { ctx } = await createRuntimeHarness()
    let capturedSession: InboundSession | null = null
    let capturedOutboundFilterCtx: OutboundFilterContext | null = null

    ctx.on('runtime/session-created', (session) => {
      capturedSession = session
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'probe' }))
    expect(capturedSession).not.toBeNull()

    // Create a detached kernel context WITHOUT ctx.filters, plus a scoped derivative carrying FILTER_SCOPE_SYMBOL
    const detachedKernel = createKernel({
      rootDir: '/virtual/detached-fail-closed',
      logDestination: { write() {} },
    })
    activeHandles.push(detachedKernel)
    const scopedOnLive = ctx.filters.scope(ctx, "guildId == 'g-1'", 'entry-guarded')
    const fakeScopedDetached = detachedKernel.root.extend({
      [Symbol.for('elysia.runtime.filterScope')]: (
        scopedOnLive as unknown as Record<symbol, unknown>
      )[Symbol.for('elysia.runtime.filterScope')],
    }) as unknown as Context

    const sessionRef = capturedSession as unknown as InboundSession
    expect(sessionRef[Context.filter](scopedOnLive)).toBe(true)
    expect(sessionRef[Context.filter](fakeScopedDetached)).toBe(false)
    expect(sessionRef[Context.filter](detachedKernel.root)).toBe(false)

    // Verify OutboundFilterContext also fails closed on detached / offline-filters context
    const originalSend = ctx.protocol.send.bind(ctx.protocol)
    ctx.protocol.send = async (target, content, sendOptions) => {
      capturedOutboundFilterCtx = sendOptions?.filterContext ?? null
      return originalSend(target, content, sendOptions)
    }
    await ctx.runtime.send(
      { platform: 'onebot', botId: 'bot-1', channelId: 'ch-1', guildId: 'g-1', isDirect: false },
      'outbound-probe',
    )
    expect(capturedOutboundFilterCtx).not.toBeNull()
    const outboundFilterFn = (capturedOutboundFilterCtx as OutboundFilterContext | null)?.[
      Context.filter
    ]
    expect(outboundFilterFn).toBeTypeOf('function')
    expect(outboundFilterFn?.(scopedOnLive)).toBe(true)
    expect(outboundFilterFn?.(fakeScopedDetached)).toBe(false)
    expect(outboundFilterFn?.(detachedKernel.root)).toBe(false)
  })

  it('R2-D6: aborts each session.signal on pipeline exit without affecting other sessions', async () => {
    const { ctx } = await createRuntimeHarness()
    const capturedSignals: AbortSignal[] = []
    let observedActiveDuringPipeline = false

    ctx.runtime.middleware(async (session) => {
      capturedSignals.push(session.signal)
      observedActiveDuringPipeline = !session.signal.aborted
      return handled()
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ messageId: 'sig-1', text: 'first' }))
    expect(observedActiveDuringPipeline).toBe(true)
    expect(capturedSignals[0]?.aborted).toBe(true)

    observedActiveDuringPipeline = false
    await ctx.runtime.dispatchInbound(makeInboundEvent({ messageId: 'sig-2', text: 'second' }))
    expect(observedActiveDuringPipeline).toBe(true)
    expect(capturedSignals[1]?.aborted).toBe(true)
    expect(capturedSignals[0]).not.toBe(capturedSignals[1])
  })

  it('R2-N3: applies hot-reloaded runtime.echoWindowMs dynamically to anti-echo fingerprint TTL', async () => {
    let dynamicTtlMs = 15_000
    const guard = new AntiEchoGuard({
      capacity: 16,
      getTtlMs: () => dynamicTtlMs,
    })

    guard.recordOutbound({
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-ttl',
      messageIds: ['msg-ttl-1'],
      text: 'hello dynamic ttl',
      echoHop: 1,
      now: 1_000,
    })

    // Still live at t=5_000 under 15s window
    expect(
      guard.resolveEchoHop({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-ttl',
        messageId: 'msg-ttl-1',
        text: 'hello dynamic ttl',
        now: 5_000,
      }),
    ).toBe(1)

    // Shrinking window to 2_000 expires the tracked entry immediately at t=5_000
    dynamicTtlMs = 2_000
    expect(
      guard.resolveEchoHop({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-ttl',
        messageId: 'msg-ttl-1',
        text: 'hello dynamic ttl',
        now: 5_000,
      }),
    ).toBe(0)

    // Expanding window to 30_000 retains newly recorded entry past legacy 15s default
    dynamicTtlMs = 30_000
    guard.recordOutbound({
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-ttl',
      messageIds: ['msg-ttl-2'],
      text: 'long window entry',
      echoHop: 2,
      now: 10_000,
    })
    expect(
      guard.resolveEchoHop({
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-ttl',
        messageId: 'msg-ttl-2',
        text: 'long window entry',
        now: 30_000,
      }),
    ).toBe(2)
  })
})

describe('SchedulerService (M2 baseline)', () => {
  it('parses 5-field cron expressions, computes next run, and cleans up timers on plugin unload', async () => {
    const { ctx } = await createRuntimeHarness()

    const parsed = parseCronExpression('*/15 9-17 * * 1-5')
    expect(parsed.minutes.has(0)).toBe(true)
    expect(parsed.minutes.has(45)).toBe(true)
    expect(parsed.daysOfWeek.has(1)).toBe(true)
    expect(parsed.daysOfWeek.has(0)).toBe(false)

    // 2026-01-05 is Monday; 09:05 UTC -> next tick at 09:15 UTC
    const baseMs = Date.UTC(2026, 0, 5, 9, 5, 0)
    expect(computeNextCronRunAt('*/15 9-17 * * 1-5', baseMs, 'UTC')).toBe(
      Date.UTC(2026, 0, 5, 9, 15, 0),
    )

    expect(() => parseCronExpression('invalid cron')).toThrow(ElysiaError)
    expect(() => ctx.scheduler.after(Number.NaN, () => {})).toThrow(ElysiaError)
    const impossibleStart = performance.now()
    expect(() => computeNextCronRunAt('0 0 31 2 *', baseMs, 'Asia/Shanghai')).toThrow(ElysiaError)
    expect(performance.now() - impossibleStart).toBeLessThan(200)

    let fired = false
    let activeFired = false
    const fiber = ctx.plugin({
      name: 'temp-timer-plugin',
      inject: ['scheduler'] as const,
      apply(pluginCtx) {
        pluginCtx.scheduler.after(40, () => {
          fired = true
        })
      },
    })
    await fiber
    await fiber.dispose()

    const activeTimerDispose = ctx.scheduler.after(10, () => {
      activeFired = true
    })
    await new Promise((resolve) => setTimeout(resolve, 70))
    activeTimerDispose()
    expect(fired).toBe(false)
    expect(activeFired).toBe(true)
  })

  it('persists, pauses, resumes, cancels, and cursor-paginates scheduled_jobs', async () => {
    const { ctx } = await createRuntimeHarness()
    const target: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      guildId: 'g-1',
      isDirect: false,
    }

    const jobA = await ctx.scheduler.schedulePersistent({
      name: 'morning-brief',
      scheduleType: ScheduleType.CRON,
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      target,
      handlerKey: 'brief.send',
      payload: { topic: 'news' },
    })
    expect(jobA.status).toBe(JobStatus.ACTIVE)
    expect(jobA.target).toEqual(target)

    const jobB = await ctx.scheduler.schedulePersistent({
      name: 'one-shot-reminder',
      scheduleType: ScheduleType.ONCE,
      runAt: Date.now() + 60_000,
      handlerKey: 'remind.fire',
    })

    expect(await ctx.scheduler.pause(jobA.id)).toBe(true)
    expect(await ctx.scheduler.resume(jobA.id)).toBe(true)
    expect(await ctx.scheduler.cancel(jobB.id)).toBe(true)

    const page1 = await ctx.scheduler.listJobs({ limit: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).not.toBeNull()

    const page2 = await ctx.scheduler.listJobs({ limit: 1, cursor: page1.nextCursor ?? undefined })
    expect(page2.items).toHaveLength(1)
    expect(page2.items[0]?.id).not.toBe(page1.items[0]?.id)

    await expect(
      ctx.scheduler.schedulePersistent({
        name: 'bad-cron',
        scheduleType: ScheduleType.CRON,
        cronExpr: '99 * * * *',
        handlerKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: SchedulerErrorCode.INVALID_CRON })
  })

  it('regressions: isolates sync throws in after/cron, supports 7/2 Sunday step, and prevents early-wakeup double firing', async () => {
    // 1. 7/2 Sunday step normalizes Sunday (7 -> 0) and yields {0, 2, 4, 6}
    const sundayStep = parseCronExpression('0 0 * * 7/2')
    expect([...sundayStep.daysOfWeek].sort()).toEqual([0, 2, 4, 6])

    // 2. Sync throw in after() is caught internally without escaping as uncaughtException
    let fakeNow = Date.UTC(2026, 0, 5, 0, 0, 59, 990) // 10ms before 00:01:00.000
    const { ctx, handle } = await createRuntimeHarness({
      schedulerOptions: { now: () => fakeNow },
    })

    let uncaughtCount = 0
    const onUncaught = (): void => {
      uncaughtCount += 1
    }
    process.on('uncaughtException', onUncaught)
    try {
      ctx.scheduler.after(5, () => {
        throw new Error('SYNC_THROW_IN_AFTER')
      })

      // 3. Cron early-wakeup jitter (now is 00:00:59.999 when target 00:01:00.000 fires) does NOT double-fire
      let cronFireCount = 0
      const disposeCron = ctx.scheduler.cron(
        '* * * * *',
        () => {
          cronFireCount += 1
          fakeNow = Date.UTC(2026, 0, 5, 0, 0, 59, 999)
          if (cronFireCount === 1) {
            throw new Error('SYNC_THROW_IN_CRON')
          }
        },
        { timezone: 'UTC' },
      )

      await new Promise((resolve) => setTimeout(resolve, 60))
      disposeCron()

      expect(uncaughtCount).toBe(0)
      expect(cronFireCount).toBe(1)
      const errLogs = handle.logBuffer
        .queryAfter(0)
        .items.filter((entry) => entry.level === LogLevel.ERROR)
      expect(errLogs.some((entry) => entry.message.includes('after() timer callback failed'))).toBe(
        true,
      )
      expect(errLogs.some((entry) => entry.message.includes('cron callback failed'))).toBe(true)
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })
})

describe('RuntimeService built-in runtime/before-send outbound guard', () => {
  it('scrubs registered secrets and enforces runtime.outbound redact/block rules on session.send', async () => {
    const redactor = createSecretRedactor()
    const secret = 'ELYSIA-LIVE-OUTBOUND-SECRET-404'
    redactor.register(secret)

    const { ctx, configSvc, bot } = await createRuntimeHarness({
      runtimeOptions: { redactor },
    })

    let capturedBlockReason: string | undefined
    ctx.runtime.middleware(async (session) => {
      if (session.text === 'leak') {
        await session.send([h.text(`token=${secret} and forbidden-phrase`)])
        return handled()
      }
      if (session.text === 'block-me') {
        const outcome = await session.send([h.text('forbidden-phrase')])
        capturedBlockReason = outcome.cancelled ? outcome.reason : undefined
        return handled()
      }
      return undefined
    })

    configSvc.setRuntimeConfig({
      outbound: {
        redactSecrets: true,
        blockedKeywords: ['forbidden-phrase'],
        moderationAction: 'redact',
        replacementText: '[MASKED]',
      },
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'leak' }))
    expect(bot.sent).toHaveLength(1)
    expect(bot.sent[0]?.text).not.toContain(secret)
    expect(bot.sent[0]?.text).not.toContain('forbidden-phrase')
    expect(bot.sent[0]?.text).toContain('[MASKED]')

    configSvc.setRuntimeConfig({
      outbound: {
        redactSecrets: true,
        blockedKeywords: ['forbidden-phrase'],
        moderationAction: 'block',
      },
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'block-me' }))
    expect(bot.sent).toHaveLength(1)
    expect(capturedBlockReason).toBe('outbound_moderation_blocked')
  })

  it('reads runtime.strictSessionDisposedGuard dynamically from L0 config snapshot', async () => {
    const { ctx, configSvc } = await createRuntimeHarness()
    configSvc.setRuntimeConfig({ strictSessionDisposedGuard: true })

    let capturedSession: InboundSession | undefined
    ctx.runtime.middleware(async (session) => {
      capturedSession = session
      return handled()
    })

    await ctx.runtime.dispatchInbound(makeInboundEvent({ text: 'capture-session' }))
    expect(capturedSession).toBeDefined()
    await expect(capturedSession?.send([h.text('late write')])).rejects.toMatchObject({
      code: RUNTIME_SESSION_DISPOSED_CODE,
    })
  })
})
