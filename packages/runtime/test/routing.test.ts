import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type DefaultChannelRoutingConfig,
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
  LoginStatus,
  MessageEncoder,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ChannelRoutingMode,
  FilterServiceImpl,
  handled,
  I18nServiceImpl,
  IdentityServiceImpl,
  RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
  RuntimeServiceImpl,
  UnownedChannelFallback,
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
const INITIAL_TEST_EPOCH_MS = 1_000_000
const WITHIN_GRACE_ADVANCE_MS = 10_000
const AFTER_GRACE_ADVANCE_MS = 21_000
const ONE_SECOND_MS = 1_000
const DIAGNOSTICS_TEST_CAPACITY = 3
const CONCURRENT_SAME_BOT_RACES = 2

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

class StubEncoder extends MessageEncoder {
  private readonly onFlush: (text: string) => string
  private readonly parts: string[] = []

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
    this.parts.push(h.toPlainText(element))
  }

  async flush(): Promise<void> {
    const text = this.parts.join('')
    this.parts.length = 0
    if (text.length === 0) return
    this.results.push(this.onFlush(text))
  }
}

class RoutingTestBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = DEFAULT_BOT_CAPS
  readonly sent: { readonly channelId: string; readonly text: string }[] = []
  private seq = 1

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new StubEncoder(this, target, options, (text) => {
      this.sent.push({ channelId: target.channelId, text })
      return `${this.botId}-msg-${String(this.seq++)}`
    })
  }
}

class MutableRoutingConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot

  constructor(ctx: Context, initialRouting: DefaultChannelRoutingConfig) {
    super(ctx, MutableRoutingConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'routing-test',
      loadedAt: Date.now(),
      data: createRootConfig(initialRouting),
    })
  }

  setRoutingDefaults(next: DefaultChannelRoutingConfig): void {
    this.snapshot = Object.freeze({
      ...this.snapshot,
      rev: this.snapshot.rev + 1,
      data: {
        ...this.snapshot.data,
        runtime: { ...this.snapshot.data.runtime, defaultChannelRouting: next },
      },
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: this.snapshot.rev, snapshotHash: 'routing-test', rawJsonc: '{}', data: {} }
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

function createRootConfig(routing: DefaultChannelRoutingConfig): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      nicknames: [],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
        { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
      ],
      defaultChannelRouting: routing,
      log: { level: 'error', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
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

function makeGroupEvent(input: {
  readonly botId: string
  readonly channelId: string
  readonly guildId?: string
  readonly text?: string
  readonly elements?: readonly Element[]
  readonly isDirect?: boolean
}): InboundMessageEvent {
  const isDirect = input.isDirect ?? false
  const text = input.text ?? 'hello'
  const elements = input.elements ?? [h.text(text)]
  return {
    eventId: `evt-${input.botId}-${Math.random().toString(36).slice(2)}`,
    type: 'message',
    platform: 'onebot',
    botId: input.botId,
    timestamp: Date.now(),
    target: {
      platform: 'onebot',
      botId: input.botId,
      channelId: input.channelId,
      guildId: isDirect ? undefined : (input.guildId ?? 'guild-1'),
      isDirect,
    },
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      elements,
      text,
      channel: {
        id: input.channelId,
        type: isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
        name: 'Lobby',
        guildId: isDirect ? undefined : (input.guildId ?? 'guild-1'),
      },
      author: {
        user: { id: 'u-1', name: 'Member', isBot: false },
        isSelf: false,
      },
      createdAt: Date.now(),
    },
    author: {
      user: { id: 'u-1', name: 'Member', isBot: false },
      isSelf: false,
    },
  }
}

const activeHandles: KernelHandle[] = []

async function createRoutingHarness(
  routing: DefaultChannelRoutingConfig = {
    mode: ChannelRoutingMode.EXCLUSIVE_AUTO,
    fallback: UnownedChannelFallback.CLAIM,
    allowMentionOverride: true,
    failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
  },
  extraRuntimeOptions?: {
    readonly routingDiagnosticsCapacity?: number
    readonly logLevel?: LogLevel
  },
) {
  let currentNow = INITIAL_TEST_EPOCH_MS
  const handle = createKernel({
    rootDir: '/virtual/routing-test',
    logLevel: extraRuntimeOptions?.logLevel ?? LogLevel.ERROR,
    ringBufferSize: DEFAULT_LOG_RING_SIZE,
    logDestination: { write() {} },
  })
  activeHandles.push(handle)
  await handle.mountRootChild(RootChildGroup.CONTROL_PLANE, MutableRoutingConfigService, routing)
  await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl, {
    now: () => currentNow,
    routingDiagnosticsCapacity: extraRuntimeOptions?.routingDiagnosticsCapacity,
  })

  const ctx = handle.root
  const configSvc = ctx.get('config', true) as unknown as MutableRoutingConfigService

  const botA = new RoutingTestBot(ctx, 'onebot', 'bot-a')
  const botB = new RoutingTestBot(ctx, 'onebot', 'bot-b')
  botA.setStatus(LoginStatus.ONLINE)
  botB.setStatus(LoginStatus.ONLINE)
  ctx.protocol.registerBot(botA)
  ctx.protocol.registerBot(botB)

  return {
    handle,
    ctx,
    configSvc,
    botA,
    botB,
    setNow: (ms: number) => {
      currentNow = ms
    },
    advanceNow: (deltaMs: number) => {
      currentNow += deltaMs
    },
  }
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) {
      await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
})

describe('Multi-bot channel routing engine (ctx.runtime.routing)', () => {
  it('T-423-05: guarantees single atomic CAS winner under concurrent exclusive-auto race and honors allowMentionOverride', async () => {
    const { ctx, botA, botB } = await createRoutingHarness()

    const [decisionA, decisionB] = await Promise.all([
      ctx.runtime.routing.evaluate(makeGroupEvent({ botId: 'bot-a', channelId: 'ch-race' })),
      ctx.runtime.routing.evaluate(makeGroupEvent({ botId: 'bot-b', channelId: 'ch-race' })),
    ])

    const winners = [decisionA, decisionB].filter((decision) => decision.shouldRespond)
    const losers = [decisionA, decisionB].filter((decision) => !decision.shouldRespond)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(winners[0]?.reasonCode).toBe('EXCLUSIVE_CLAIMED')
    expect(losers[0]?.reasonCode).toBe('ROUTING_SKIPPED_NOT_PRIMARY')

    const winnerBotId = winners[0]?.primaryBotId ?? ''
    const loserBotId = winnerBotId === 'bot-a' ? 'bot-b' : 'bot-a'
    expect(winnerBotId === 'bot-a' || winnerBotId === 'bot-b').toBe(true)

    // Subsequent ordinary message goes only to primaryBotId
    const secondWinner = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: winnerBotId, channelId: 'ch-race' }),
    )
    const secondLoser = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: loserBotId, channelId: 'ch-race' }),
    )
    expect(secondWinner.shouldRespond).toBe(true)
    expect(secondWinner.reasonCode).toBe('PRIMARY_BOT_ALLOW')
    expect(secondLoser.shouldRespond).toBe(false)

    // Explicit @loserBotId overrides exclusive primary when allowMentionOverride=true
    const mentionedLoser = await ctx.runtime.routing.evaluate(
      makeGroupEvent({
        botId: loserBotId,
        channelId: 'ch-race',
        elements: [h.at(loserBotId), h.text(' help me')],
        text: ' help me',
      }),
    )
    expect(mentionedLoser.shouldRespond).toBe(true)
    expect(mentionedLoser.reasonCode).toBe('MENTION_ALLOW')
    expect(botA.status).toBe(LoginStatus.ONLINE)
    expect(botB.status).toBe(LoginStatus.ONLINE)
  })

  it('T-423-06: respects failoverGraceMs before allowing standby takeover when primary goes offline', async () => {
    const { ctx, botA, advanceNow } = await createRoutingHarness()

    await ctx.runtime.routing.claim('onebot', 'ch-failover', 'bot-a')
    await ctx.runtime.routing.setMode(
      'onebot',
      'ch-failover',
      ChannelRoutingMode.EXCLUSIVE_AUTO,
      'bot-a',
    )

    // Take bot-a offline at t = 1_000_000
    botA.setStatus(LoginStatus.OFFLINE, 'network drop')

    // Within grace window (t + 10s < 30s): bot-b must NOT steal ownership
    advanceNow(WITHIN_GRACE_ADVANCE_MS)
    const duringGrace = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-b', channelId: 'ch-failover' }),
    )
    expect(duringGrace.shouldRespond).toBe(false)
    expect(duringGrace.reasonCode).toBe('ROUTING_SKIPPED_NOT_PRIMARY')

    // After grace window expires (t + 31s >= 30s): bot-b atomically takes over
    advanceNow(AFTER_GRACE_ADVANCE_MS)
    const afterGrace = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-b', channelId: 'ch-failover' }),
    )
    expect(afterGrace.shouldRespond).toBe(true)
    expect(afterGrace.reasonCode).toBe('EXCLUSIVE_CLAIMED')
    expect(afterGrace.primaryBotId).toBe('bot-b')
  })

  it('evaluates all six routing modes (shared, mention-only, primary-bot, exclusive-auto silent, disabled, inherit) and rejects conflicts', async () => {
    const { ctx, configSvc } = await createRoutingHarness({
      mode: ChannelRoutingMode.EXCLUSIVE_AUTO,
      fallback: UnownedChannelFallback.SILENT,
      allowMentionOverride: true,
      failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
    })

    // Unowned exclusive-auto with fallback='silent' drops unmentioned traffic
    const silentDecision = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-a', channelId: 'ch-silent' }),
    )
    expect(silentDecision.shouldRespond).toBe(false)
    expect(silentDecision.reasonCode).toBe('ROUTING_UNCLAIMED_SILENT')

    // Direct messages always respond
    const dmDecision = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-b', channelId: 'dm-1', isDirect: true }),
    )
    expect(dmDecision.shouldRespond).toBe(true)
    expect(dmDecision.reasonCode).toBe('DIRECT_MESSAGE')

    // Disabled channel suppresses all bots (including mentions)
    await ctx.runtime.routing.setMode('onebot', 'ch-off', ChannelRoutingMode.DISABLED)
    const disabledDecision = await ctx.runtime.routing.evaluate(
      makeGroupEvent({
        botId: 'bot-a',
        channelId: 'ch-off',
        elements: [h.at('bot-a'), h.text(' ping')],
      }),
    )
    expect(disabledDecision.shouldRespond).toBe(false)
    expect(disabledDecision.reasonCode).toBe('ROUTING_CHANNEL_DISABLED')

    // Mention-only channel responds strictly when mentioned
    await ctx.runtime.routing.setMode('onebot', 'ch-mention', ChannelRoutingMode.MENTION_ONLY)
    const unmentioned = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-a', channelId: 'ch-mention' }),
    )
    const mentioned = await ctx.runtime.routing.evaluate(
      makeGroupEvent({
        botId: 'bot-a',
        channelId: 'ch-mention',
        elements: [h.at('bot-a'), h.text(' hi')],
      }),
    )
    expect(unmentioned.shouldRespond).toBe(false)
    expect(mentioned.shouldRespond).toBe(true)

    // Primary-bot mode without primaryBotId or with unknown bot throws RUNTIME_CHANNEL_ROUTING_CONFLICT
    await expect(
      ctx.runtime.routing.setMode('onebot', 'ch-bad', ChannelRoutingMode.PRIMARY_BOT, null),
    ).rejects.toMatchObject({ code: RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE })
    await expect(ctx.runtime.routing.claim('onebot', 'ch-bad', 'bot-ghost')).rejects.toMatchObject({
      code: RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
    })

    // Shared mode via inherit after unclaim allows both bots
    configSvc.setRoutingDefaults({
      mode: ChannelRoutingMode.SHARED,
      fallback: UnownedChannelFallback.CLAIM,
      allowMentionOverride: true,
      failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
    })
    await ctx.runtime.routing.claim('onebot', 'ch-shared', 'bot-a')
    await ctx.runtime.routing.unclaim('onebot', 'ch-shared')
    const sharedA = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-a', channelId: 'ch-shared' }),
    )
    const sharedB = await ctx.runtime.routing.evaluate(
      makeGroupEvent({ botId: 'bot-b', channelId: 'ch-shared' }),
    )
    expect(sharedA.shouldRespond).toBe(true)
    expect(sharedB.shouldRespond).toBe(true)

    // Pipeline delivers unrouted events only to includeUnrouted observers
    await ctx.runtime.routing.claim('onebot', 'ch-pipe', 'bot-a')
    const normalHits: string[] = []
    const unroutedObserverHits: { botId: string; observeOnly: boolean }[] = []
    ctx.runtime.middleware(async (session, next) => {
      normalHits.push(session.botId)
      return next()
    })
    ctx.runtime.middleware(
      async (session) => {
        unroutedObserverHits.push({ botId: session.botId, observeOnly: session.observeOnly })
        return handled()
      },
      { includeUnrouted: true },
    )
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-b', channelId: 'ch-pipe' }))
    expect(normalHits).toEqual([])
    expect(unroutedObserverHits).toEqual([{ botId: 'bot-b', observeOnly: true }])
  })

  it('T-423-07: executes decoupled outbound broadcast with explicit, primary-if-set, and any-online selection', async () => {
    const { ctx, botA, botB } = await createRoutingHarness()

    // Claim ch-1 to bot-a; leave ch-2 unclaimed
    await ctx.runtime.routing.claim('onebot', 'ch-1', 'bot-a')

    const targets: readonly ChannelTarget[] = [
      { platform: 'onebot', botId: 'bot-b', channelId: 'ch-1', guildId: 'g-1', isDirect: false },
      { platform: 'onebot', botId: 'bot-b', channelId: 'ch-2', guildId: 'g-1', isDirect: false },
    ]

    // 1. primary-if-set routes ch-1 to primary bot-a and ch-2 to explicit bot-b
    const primaryResult = await ctx.runtime.routing.broadcast(targets, 'announcement', {
      botSelection: 'primary-if-set',
      concurrency: 2,
    })
    expect(primaryResult).toEqual({ sent: 2, failed: 0 })
    expect(botA.sent).toEqual([{ channelId: 'ch-1', text: 'announcement' }])
    expect(botB.sent).toEqual([{ channelId: 'ch-2', text: 'announcement' }])

    // 2. explicit ignores inbound primary-bot and delivers via target.botId directly
    botA.sent.length = 0
    botB.sent.length = 0
    const explicitResult = await ctx.runtime.routing.broadcast(
      [targets[0] as ChannelTarget],
      'direct-b',
      {
        botSelection: 'explicit',
      },
    )
    expect(explicitResult).toEqual({ sent: 1, failed: 0 })
    expect(botB.sent).toEqual([{ channelId: 'ch-1', text: 'direct-b' }])
    expect(botA.sent).toHaveLength(0)

    // 3. any-online falls back to another online bot when target.botId is offline
    botA.sent.length = 0
    botB.sent.length = 0
    botB.setStatus(LoginStatus.OFFLINE)
    const fallbackResult = await ctx.runtime.routing.broadcast(
      [{ platform: 'onebot', botId: 'bot-b', channelId: 'ch-3', guildId: 'g-1', isDirect: false }],
      'failover-broadcast',
      { botSelection: 'any-online' },
    )
    expect(fallbackResult).toEqual({ sent: 1, failed: 0 })
    expect(botA.sent).toEqual([{ channelId: 'ch-3', text: 'failover-broadcast' }])
  })

  it('C28: emits debug logs and bounds getRecentRoutingDiagnostics with reasonCode/effectiveMode/primaryBotId on skipped messages', async () => {
    const { handle, ctx, advanceNow } = await createRoutingHarness(
      {
        mode: ChannelRoutingMode.EXCLUSIVE_AUTO,
        fallback: UnownedChannelFallback.SILENT,
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      { routingDiagnosticsCapacity: DIAGNOSTICS_TEST_CAPACITY, logLevel: LogLevel.DEBUG },
    )

    // 1. Unclaimed silent skip
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-a', channelId: 'ch-silent' }))
    advanceNow(ONE_SECOND_MS)

    // 2. Primary-bot non-primary skip
    await ctx.runtime.routing.claim('onebot', 'ch-primary', 'bot-a')
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-b', channelId: 'ch-primary' }))
    advanceNow(ONE_SECOND_MS)

    // 3. Mention-only unmentioned skip
    await ctx.runtime.routing.setMode('onebot', 'ch-mention', ChannelRoutingMode.MENTION_ONLY)
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-a', channelId: 'ch-mention' }))
    advanceNow(ONE_SECOND_MS)

    // 4. Disabled channel skip (evicts #1 due to capacity=3)
    await ctx.runtime.routing.setMode('onebot', 'ch-disabled', ChannelRoutingMode.DISABLED)
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-b', channelId: 'ch-disabled' }))

    // Routed message does NOT pollute skip diagnostics
    await ctx.runtime.dispatchInbound(makeGroupEvent({ botId: 'bot-a', channelId: 'ch-primary' }))

    const retained = ctx.runtime.getRecentRoutingDiagnostics()
    expect(retained).toHaveLength(DIAGNOSTICS_TEST_CAPACITY)
    expect(retained.map((entry) => entry.reasonCode)).toEqual([
      'ROUTING_SKIPPED_NOT_PRIMARY',
      'ROUTING_SKIPPED_NOT_MENTIONED',
      'ROUTING_CHANNEL_DISABLED',
    ])
    expect(retained[0]).toMatchObject({
      channelId: 'ch-primary',
      botId: 'bot-b',
      effectiveMode: ChannelRoutingMode.PRIMARY_BOT,
      primaryBotId: 'bot-a',
    })
    expect(retained[2]).toMatchObject({
      channelId: 'ch-disabled',
      botId: 'bot-b',
      effectiveMode: ChannelRoutingMode.DISABLED,
    })

    // Limit slices the newest N entries chronologically
    const lastTwo = ctx.runtime.getRecentRoutingDiagnostics(2)
    expect(lastTwo.map((entry) => entry.reasonCode)).toEqual([
      'ROUTING_SKIPPED_NOT_MENTIONED',
      'ROUTING_CHANNEL_DISABLED',
    ])
    expect(ctx.runtime.getRecentRoutingDiagnostics(0)).toEqual([])

    // Structured debug logs include reasonCode, effectiveMode, and primaryBotId
    const debugSkips = handle.logBuffer
      .queryAfter(0)
      .items.filter(
        (entry) =>
          entry.level === LogLevel.DEBUG &&
          entry.message.includes('channel routing skipped inbound message'),
      )
    expect(debugSkips).toHaveLength(4)
    expect(debugSkips[1]?.fields).toMatchObject({
      reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
      effectiveMode: ChannelRoutingMode.PRIMARY_BOT,
      primaryBotId: 'bot-a',
    })
  })

  it('R03: allows both concurrent exclusive-auto CAS requests on the same bot while allowing only the winner across different bots', async () => {
    const { ctx } = await createRoutingHarness()

    // (a) Same botId racing into #attemptAtomicCasClaim simultaneously -> both respond
    const originalTransaction = ctx.db.transaction.bind(ctx.db)
    let enteredSameBotTx = 0
    let releaseSameBotBarrier!: () => void
    const sameBotBarrier = new Promise<void>((resolve) => {
      releaseSameBotBarrier = resolve
    })
    const txSpy = vi.spyOn(ctx.db, 'transaction').mockImplementation(async (callback) => {
      enteredSameBotTx += 1
      if (enteredSameBotTx === CONCURRENT_SAME_BOT_RACES) {
        releaseSameBotBarrier()
      } else if (enteredSameBotTx === 1) {
        await sameBotBarrier
      }
      return originalTransaction(callback)
    })

    try {
      const [firstSameBot, secondSameBot] = await Promise.all([
        ctx.runtime.routing.evaluate(
          makeGroupEvent({ botId: 'bot-a', channelId: 'ch-same-bot-race' }),
        ),
        ctx.runtime.routing.evaluate(
          makeGroupEvent({ botId: 'bot-a', channelId: 'ch-same-bot-race' }),
        ),
      ])
      expect(enteredSameBotTx).toBe(CONCURRENT_SAME_BOT_RACES)
      expect(firstSameBot.shouldRespond).toBe(true)
      expect(secondSameBot.shouldRespond).toBe(true)
      expect(firstSameBot.primaryBotId).toBe('bot-a')
      expect(secondSameBot.primaryBotId).toBe('bot-a')
      expect([firstSameBot.reasonCode, secondSameBot.reasonCode].sort()).toEqual([
        'EXCLUSIVE_CLAIMED',
        'PRIMARY_BOT_ALLOW',
      ])
    } finally {
      txSpy.mockRestore()
    }

    // (b) Different botIds racing on a fresh channel -> only winner responds
    const [crossA, crossB] = await Promise.all([
      ctx.runtime.routing.evaluate(
        makeGroupEvent({ botId: 'bot-a', channelId: 'ch-cross-bot-race' }),
      ),
      ctx.runtime.routing.evaluate(
        makeGroupEvent({ botId: 'bot-b', channelId: 'ch-cross-bot-race' }),
      ),
    ])
    const crossWinners = [crossA, crossB].filter((decision) => decision.shouldRespond)
    const crossLosers = [crossA, crossB].filter((decision) => !decision.shouldRespond)
    expect(crossWinners).toHaveLength(1)
    expect(crossLosers).toHaveLength(1)
    expect(crossWinners[0]?.reasonCode).toBe('EXCLUSIVE_CLAIMED')
    expect(crossLosers[0]?.reasonCode).toBe('ROUTING_SKIPPED_NOT_PRIMARY')
  })
})
