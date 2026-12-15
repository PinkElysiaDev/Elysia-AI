import { CacheInvalidationEntity, DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  asUserId,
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
  SessionUserError,
  ShutdownReason,
  type UserId,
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
  ADMIN_OPS_CAPABILITY,
  BIND_CODE_ALPHABET,
  BindCodeErrorCode,
  BindCodeStore,
  type BindLockoutEvent,
  ChannelRoutingMode,
  CommandServiceImpl,
  DEFAULT_BIND_CODE_TTL_MS,
  DEFAULT_BIND_LOCKOUT_DURATION_MS,
  DEFAULT_MAX_FAILED_BIND_ATTEMPTS,
  FilterServiceImpl,
  generateBindCode,
  I18nServiceImpl,
  IdentityErrorCode,
  IdentityServiceImpl,
  type IdentityServiceOptions,
  normalizeBindCode,
  PermissionErrorCode,
  PermissionServiceImpl,
  PolicyScopeType,
  PolicySubjectType,
  type Principal,
  RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
  RuntimeServiceImpl,
  UnownedChannelFallback,
  UserFlag,
} from '../src/index.ts'

const GUEST_RANK = 5
const MEMBER_RANK = 10
const ADMIN_RANK = 100
const INITIAL_CLOCK_MS = 1_700_000_000_000
const GENERATED_SAMPLE_COUNT = 200
const CONCURRENT_RACE_COUNT = 10
const CONFUSABLE_CHAR_PATTERN = /[01ILOUilou]/
const BIND_CODE_FORMAT_PATTERN =
  /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}$/
const EXTRACT_BIND_CODE_PATTERN =
  /[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}/
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const PENDING_OVERFLOW_COUNT = 7
const MAX_PENDING_PER_USER = 5
const SHORT_BIND_TTL_MS = 1_000
const SMALL_CACHE_MAX_SIZE = 3
const LONG_CACHE_TTL_MS = 600_000
const SHORT_PROFILE_REFRESH_MS = 10_000
const HALF_REFRESH_STEP_MS = 5_000
const PROFILE_SWEEP_TICK_MS = 60_000
const PROFILE_REFRESH_POLL_MS = 10
const LRU_OVERFLOW_ACCOUNT_COUNT = 5
const REMOTE_INVALIDATION_ORIGIN = 'remote-instance-peer'

const TEST_BOT_CAPS: BotCapabilities = Object.freeze({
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

const DEFAULT_SHARED_ROUTING: DefaultChannelRoutingConfig = Object.freeze({
  mode: ChannelRoutingMode.SHARED,
  fallback: UnownedChannelFallback.CLAIM,
  allowMentionOverride: true,
  failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
})

const EXCLUSIVE_SILENT_ROUTING: DefaultChannelRoutingConfig = Object.freeze({
  mode: ChannelRoutingMode.EXCLUSIVE_AUTO,
  fallback: UnownedChannelFallback.SILENT,
  allowMentionOverride: true,
  failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
})

function buildTestRootConfig(defaultRouting: DefaultChannelRoutingConfig): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'guest', label: 'Guest', rank: GUEST_RANK, tierAlias: 'guest' },
        { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
        { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
      ],
      defaultChannelRouting: defaultRouting,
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

class CaptureEncoder extends MessageEncoder {
  readonly #onFlush: (text: string) => string
  readonly #parts: string[] = []

  constructor(
    bot: Bot,
    target: ChannelTarget,
    options: SendOptions,
    onFlush: (text: string) => string,
  ) {
    super(bot, target, options)
    this.#onFlush = onFlush
  }

  protected async visit(element: Element): Promise<void> {
    this.#parts.push(h.toPlainText(element))
  }

  async flush(): Promise<void> {
    const text = this.#parts.join('')
    this.#parts.length = 0
    if (text.length === 0) return
    this.results.push(this.#onFlush(text))
  }
}

class OpsTestBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = TEST_BOT_CAPS
  readonly sent: { readonly channelId: string; readonly text: string }[] = []
  #seq = 1

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new CaptureEncoder(this, target, options, (text) => {
      this.sent.push({ channelId: target.channelId, text })
      return `${this.platform}-${this.botId}-${String(this.#seq++)}`
    })
  }
}

class StubOpsConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context, defaultRouting: DefaultChannelRoutingConfig) {
    super(ctx, StubOpsConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'identity-bind-test',
      loadedAt: INITIAL_CLOCK_MS,
      data: buildTestRootConfig(defaultRouting),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'identity-bind-test', rawJsonc: '{}', data: {} }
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

interface InboundTestEventInput {
  readonly platform: string
  readonly botId: string
  readonly userId: string
  readonly channelId?: string
  readonly isDirect?: boolean
  readonly text?: string
  readonly elements?: readonly Element[]
}

function makeInboundEvent(input: InboundTestEventInput): InboundMessageEvent {
  const isDirect = input.isDirect ?? false
  const channelId = input.channelId ?? (isDirect ? `dm-${input.userId}` : 'grp-1')
  const elements = input.elements ?? [h.text(input.text ?? '')]
  const text = input.text ?? h.toPlainText(elements)
  const author = { user: { id: input.userId, name: input.userId, isBot: false }, isSelf: false }
  return {
    eventId: `evt-${input.platform}-${input.botId}-${Math.random().toString(36).slice(2)}`,
    type: 'message',
    platform: input.platform,
    botId: input.botId,
    timestamp: INITIAL_CLOCK_MS,
    target: {
      platform: input.platform,
      botId: input.botId,
      channelId,
      guildId: isDirect ? undefined : 'guild-1',
      isDirect,
    },
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      elements,
      text,
      channel: {
        id: channelId,
        type: isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
        name: 'Ops Room',
        guildId: isDirect ? undefined : 'guild-1',
      },
      author,
      createdAt: INITIAL_CLOCK_MS,
    },
    author,
  }
}

function buildAdminPrincipal(userId: UserId, platform: string, platformUid: string): Principal {
  return {
    userId,
    platform,
    platformUid,
    displayName: 'Admin',
    level: ADMIN_RANK,
    levelId: 'admin',
    flags: 0,
    locale: 'zh-CN',
    isBound: true,
    isSelf: false,
    isBot: false,
    roles: [],
  }
}

async function captureRejectedError(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action()
    return null
  } catch (error: unknown) {
    return error
  }
}

function countErrorLogs(handle: KernelHandle): number {
  return handle.logBuffer.queryAfter(0).items.filter((entry) => entry.level === LogLevel.ERROR)
    .length
}

const activeHandles: KernelHandle[] = []

async function mountRuntimeStack(
  handle: KernelHandle,
  routing: DefaultChannelRoutingConfig,
  getNow: () => number,
  identityOptions?: Omit<IdentityServiceOptions, 'now'>,
): Promise<void> {
  await handle.mountRootChild(RootChildGroup.CONTROL_PLANE, StubOpsConfigService, routing)
  await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl, {
    ...identityOptions,
    now: getNow,
  })
  await handle.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl, { now: getNow })
  await handle.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
}

async function createOpsHarness(
  routing: DefaultChannelRoutingConfig = DEFAULT_SHARED_ROUTING,
  identityOptions?: Omit<IdentityServiceOptions, 'now'>,
) {
  let currentNow = INITIAL_CLOCK_MS
  const rawLogs: string[] = []
  const handle = createKernel({
    rootDir: '/virtual/identity-bind-test',
    logLevel: LogLevel.DEBUG,
    ringBufferSize: DEFAULT_LOG_RING_SIZE,
    logDestination: {
      write(chunk: string) {
        rawLogs.push(chunk)
      },
    },
  })
  activeHandles.push(handle)
  await mountRuntimeStack(handle, routing, () => currentNow, identityOptions)

  const ctx = handle.root
  const tgBot = new OpsTestBot(ctx, 'telegram', 'tg-bot-1')
  const qqBot1 = new OpsTestBot(ctx, 'onebot', 'qq-bot-1')
  const qqBot2 = new OpsTestBot(ctx, 'onebot', 'qq-bot-2')
  for (const bot of [tgBot, qqBot1, qqBot2]) {
    bot.setStatus(LoginStatus.ONLINE)
    ctx.protocol.registerBot(bot)
  }

  return {
    handle,
    ctx,
    tgBot,
    qqBot1,
    qqBot2,
    rawLogs,
    advanceNow(deltaMs: number) {
      currentNow += deltaMs
    },
  }
}

async function createAdminUser(ctx: Context, platform: string, platformUid: string) {
  const account = await ctx.identity.resolveOrCreateAccount({
    platform,
    platformUid,
    displayName: 'Admin',
  })
  await ctx.identity.setUserLevel(account.id, ADMIN_RANK)
  return account
}

async function dispatchDmCommand(
  ctx: Context,
  platform: string,
  botId: string,
  userId: string,
  text: string,
): Promise<void> {
  await ctx.runtime.dispatchInbound(
    makeInboundEvent({ platform, botId, userId, isDirect: true, text }),
  )
}

async function dispatchGroupCommand(
  ctx: Context,
  botId: string,
  userId: string,
  channelId: string,
  text: string,
  isMentioned = false,
): Promise<void> {
  const elements = isMentioned ? [h.at(botId), h.text(` ${text}`)] : [h.text(text)]
  await ctx.runtime.dispatchInbound(
    makeInboundEvent({ platform: 'onebot', botId, userId, channelId, elements }),
  )
}

async function readPersistedChannelRouting(ctx: Context, platform: string, channelId: string) {
  return ctx.db.kysely
    .selectFrom('channels')
    .select(['routing_mode', 'primary_bot_id'])
    .where('platform', '=', platform)
    .where('channel_id', '=', channelId)
    .executeTakeFirst()
}

function readPendingBindCodeCount(ctx: Context): number {
  const internal = ctx.identity as unknown as { readonly bindCodeStore: BindCodeStore }
  return internal.bindCodeStore.pendingCount
}

function readProfileRefreshMap(ctx: Context): Map<string, number> {
  const internal = ctx.identity as unknown as {
    readonly lastProfileRefreshAt: Map<string, number>
  }
  return internal.lastProfileRefreshAt
}

async function waitForIdentityUsername(
  ctx: Context,
  platform: string,
  platformUid: string,
  expectedUsername: string,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < CONCURRENT_RACE_COUNT; attempt += 1) {
    const row = await ctx.db.kysely
      .selectFrom('identities')
      .select('username')
      .where('platform', '=', platform)
      .where('platform_uid', '=', platformUid)
      .executeTakeFirst()
    if (row?.username === expectedUsername) return row.username
    await new Promise((resolve) => setTimeout(resolve, PROFILE_REFRESH_POLL_MS))
  }
  const latest = await ctx.db.kysely
    .selectFrom('identities')
    .select('username')
    .where('platform', '=', platform)
    .where('platform_uid', '=', platformUid)
    .executeTakeFirst()
  return latest?.username
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) {
      await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
})

describe('BindCodeStore generation, expiry, hashed storage, and brute-force lockout', () => {
  it('generates 8-char unambiguous codes without confusable glyphs and normalizes input', () => {
    const generated = new Set<string>()
    for (let idx = 0; idx < GENERATED_SAMPLE_COUNT; idx += 1) {
      const code = generateBindCode()
      expect(code).toMatch(BIND_CODE_FORMAT_PATTERN)
      expect(code).not.toMatch(CONFUSABLE_CHAR_PATTERN)
      generated.add(code)
    }
    expect(generated.size).toBe(GENERATED_SAMPLE_COUNT)
    expect(BIND_CODE_ALPHABET).not.toMatch(CONFUSABLE_CHAR_PATTERN)
    expect(normalizeBindCode(' ab2c - d3ef ')).toBe('AB2CD3EF')
  })

  it('enforces exact 5-min TTL, case-insensitive lookup, and per-user pending eviction', () => {
    let nowMs = INITIAL_CLOCK_MS
    const store = new BindCodeStore({ now: () => nowMs })
    const userId = asUserId('user-ttl-1')

    const validTicket = store.issue({
      initiatorUserId: userId,
      initiatorPlatform: 'telegram',
    })
    expect(validTicket.ttlMs).toBe(DEFAULT_BIND_CODE_TTL_MS)
    expect(validTicket.expiresAt).toBe(INITIAL_CLOCK_MS + DEFAULT_BIND_CODE_TTL_MS)

    nowMs += DEFAULT_BIND_CODE_TTL_MS - 1
    const consumed = store.consume({
      code: validTicket.code.replace('-', '').toLowerCase(),
      attemptKey: 'onebot:u-1',
    })
    expect(consumed.initiatorUserId).toBe(userId)
    expect(store.pendingCount).toBe(0)

    const expiringTicket = store.issue({
      initiatorUserId: userId,
      initiatorPlatform: 'telegram',
    })
    nowMs += DEFAULT_BIND_CODE_TTL_MS
    expect(() =>
      store.consume({ code: expiringTicket.code, attemptKey: 'onebot:u-2' }),
    ).toThrowError(expect.objectContaining({ code: BindCodeErrorCode.INVALID }))

    for (let idx = 0; idx < PENDING_OVERFLOW_COUNT; idx += 1) {
      store.issue({
        initiatorUserId: userId,
        initiatorPlatform: 'telegram',
      })
    }
    expect(store.pendingCount).toBe(MAX_PENDING_PER_USER)
  })

  it('locks attempt subject for 10 minutes after 5 consecutive failures without burning valid codes', () => {
    let nowMs = INITIAL_CLOCK_MS
    const lockouts: BindLockoutEvent[] = []
    const store = new BindCodeStore({
      now: () => nowMs,
      onLockout: (event) => lockouts.push(event),
    })
    const validTicket = store.issue({
      initiatorUserId: asUserId('user-admin-1'),
      initiatorPlatform: 'telegram',
    })

    for (let attempt = 1; attempt <= DEFAULT_MAX_FAILED_BIND_ATTEMPTS; attempt += 1) {
      expect(() =>
        store.consume({ code: 'AAAA-BBBB', attemptKey: 'onebot:attacker' }),
      ).toThrowError(expect.objectContaining({ code: BindCodeErrorCode.INVALID }))
    }

    expect(lockouts).toHaveLength(1)
    expect(store.getLockoutStatus('onebot:attacker')).toMatchObject({
      isLocked: true,
      failedAttempts: DEFAULT_MAX_FAILED_BIND_ATTEMPTS,
      retryAfterMs: DEFAULT_BIND_LOCKOUT_DURATION_MS,
    })

    nowMs += DEFAULT_BIND_LOCKOUT_DURATION_MS - 1
    expect(() =>
      store.consume({ code: validTicket.code, attemptKey: 'onebot:attacker' }),
    ).toThrowError(expect.objectContaining({ code: BindCodeErrorCode.RATE_LIMITED }))
    expect(store.pendingCount).toBe(1)
    expect(store.getLockoutStatus('onebot:innocent').isLocked).toBe(false)

    nowMs += 1
    expect(store.getLockoutStatus('onebot:attacker').isLocked).toBe(false)
    const freshTicket = store.issue({
      initiatorUserId: asUserId('user-admin-1'),
      initiatorPlatform: 'telegram',
    })
    const consumed = store.consume({ code: freshTicket.code, attemptKey: 'onebot:attacker' })
    expect(consumed.initiatorUserId).toBe(asUserId('user-admin-1'))
  })

  it('supports two-stage acquirePending/releasePending/commitPending without double-spend or stale resurrection', () => {
    let nowMs = INITIAL_CLOCK_MS
    const store = new BindCodeStore({ now: () => nowMs, ttlMs: SHORT_BIND_TTL_MS })
    const userId = asUserId('user-two-phase-1')
    const ticket = store.issue({ initiatorUserId: userId, initiatorPlatform: 'telegram' })

    const first = store.acquirePending({ code: ticket.code, attemptKey: 'onebot:u1' })
    expect(store.pendingCount).toBe(1)
    expect(() => store.acquirePending({ code: ticket.code, attemptKey: 'onebot:u2' })).toThrowError(
      expect.objectContaining({ code: BindCodeErrorCode.INVALID }),
    )
    expect(store.pendingCount).toBe(1)

    expect(store.releasePending(first.digest)).toBe(true)
    const retried = store.acquirePending({ code: ticket.code, attemptKey: 'onebot:u3' })
    expect(store.commitPending(retried.digest)).toBe(true)
    expect(store.pendingCount).toBe(0)
    expect(() => store.acquirePending({ code: ticket.code, attemptKey: 'onebot:u4' })).toThrowError(
      expect.objectContaining({ code: BindCodeErrorCode.INVALID }),
    )

    const expiringTicket = store.issue({ initiatorUserId: userId, initiatorPlatform: 'telegram' })
    const expiringHeld = store.acquirePending({ code: expiringTicket.code, attemptKey: 'lark:u1' })
    nowMs += SHORT_BIND_TTL_MS
    store.sweepExpired(nowMs)
    expect(store.pendingCount).toBe(1)
    expect(store.releasePending(expiringHeld.digest)).toBe(false)
    expect(store.pendingCount).toBe(0)

    const revokedTicket = store.issue({ initiatorUserId: userId, initiatorPlatform: 'telegram' })
    const revokedHeld = store.acquirePending({ code: revokedTicket.code, attemptKey: 'lark:u2' })
    expect(store.revokeForUser(userId)).toBe(1)
    expect(store.releasePending(revokedHeld.digest)).toBe(false)
    expect(store.pendingCount).toBe(0)
  })
})

describe('IdentityService anti-hijack bind, double-spend guard, and safe unlink', () => {
  it('prevents concurrent double-spend: exactly 1 of 10 simultaneous redemptions succeeds', async () => {
    const { ctx } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'telegram', 'tg-owner')
    const ticket = await ctx.identity.createBindCode(admin.id, 'telegram')

    const outcomes = await Promise.allSettled(
      Array.from({ length: CONCURRENT_RACE_COUNT }, (_, idx) =>
        ctx.identity.redeemBindCode({
          code: ticket.code,
          platform: `platform-${String(idx)}`,
          platformUid: `uid-${String(idx)}`,
        }),
      ),
    )

    const fulfilled = outcomes.filter((item) => item.status === 'fulfilled')
    const rejected = outcomes.filter((item) => item.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(CONCURRENT_RACE_COUNT - 1)
    for (const item of rejected) {
      expect(item.reason).toBeInstanceOf(SessionUserError)
      expect((item.reason as SessionUserError).code).toBe(IdentityErrorCode.BIND_CODE_INVALID)
    }
    expect(await ctx.identity.listIdentities(admin.id)).toHaveLength(2)
  })

  it('rejects low-privilege accounts attempting to swallow higher-privilege or multi-platform accounts', async () => {
    const { ctx } = await createOpsHarness()
    const member = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-member',
    })
    const admin = await createAdminUser(ctx, 'telegram', 'tg-admin')

    const memberCode = await ctx.identity.createBindCode(member.id, 'onebot')
    const hijackErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: memberCode.code,
        platform: 'telegram',
        platformUid: 'tg-admin',
      }),
    )
    expect((hijackErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)
    expect((await ctx.identity.resolveAccount('telegram', 'tg-admin'))?.id).toBe(admin.id)

    const guest = await ctx.identity.resolveOrCreateAccount({
      platform: 'discord',
      platformUid: 'dc-guest',
    })
    await ctx.identity.setUserLevel(guest.id, GUEST_RANK)
    const guestCode = await ctx.identity.createBindCode(guest.id, 'discord')
    const guestErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: guestCode.code,
        platform: 'onebot',
        platformUid: 'qq-member',
      }),
    )
    expect((guestErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)

    await ctx.identity.linkPlatform({
      userId: member.id,
      platform: 'lark',
      platformUid: 'lark-member-2',
    })
    const multiCode = await ctx.identity.createBindCode(admin.id, 'telegram')
    const multiErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: multiCode.code,
        platform: 'onebot',
        platformUid: 'qq-member',
      }),
    )
    expect((multiErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)
  })

  it('rejects self-binding and same-platform duplicate binding', async () => {
    const { ctx } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'telegram', 'tg-admin')

    const selfCode = await ctx.identity.createBindCode(admin.id, 'telegram')
    const selfErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: selfCode.code,
        platform: 'telegram',
        platformUid: 'tg-admin',
      }),
    )
    expect((selfErr as SessionUserError).code).toBe(IdentityErrorCode.SELF_BIND)

    const dupCode = await ctx.identity.createBindCode(admin.id, 'telegram')
    const dupErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: dupCode.code,
        platform: 'telegram',
        platformUid: 'tg-other-account',
      }),
    )
    expect((dupErr as SessionUserError).code).toBe(IdentityErrorCode.DUPLICATE_PLATFORM)
  })

  it('rejects banned (UserFlag.BANNED) and blocked (level <= 0) accounts from self-unbanning via /bind', async () => {
    const { ctx } = await createOpsHarness()
    const member = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-clean',
    })

    const bannedShadow = await ctx.identity.resolveOrCreateAccount({
      platform: 'lark',
      platformUid: 'lark-banned',
    })
    await ctx.identity.setUserFlag(bannedShadow.id, UserFlag.BANNED, true)
    const cleanCode = await ctx.identity.createBindCode(member.id, 'onebot')
    const banErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: cleanCode.code,
        platform: 'lark',
        platformUid: 'lark-banned',
      }),
    )
    expect((banErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)

    const blockedShadow = await ctx.identity.resolveOrCreateAccount({
      platform: 'discord',
      platformUid: 'dc-blocked',
    })
    await ctx.identity.setUserLevel(blockedShadow.id, 0)
    const unbanCode = await ctx.identity.createBindCode(member.id, 'onebot')
    const blockedErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: unbanCode.code,
        platform: 'discord',
        platformUid: 'dc-blocked',
      }),
    )
    expect((blockedErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)
    const stillBlocked = await ctx.identity.resolveAccount('discord', 'dc-blocked')
    expect(stillBlocked?.id).toBe(blockedShadow.id)
    expect(stillBlocked?.level).toBe(0)
  })

  it('forbids unlinking final identity, verifies operator ownership, and survives concurrent unlink races', async () => {
    const { ctx } = await createOpsHarness()
    const member = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-solo',
    })
    const otherUser = await ctx.identity.resolveOrCreateAccount({
      platform: 'discord',
      platformUid: 'dc-other',
    })

    const lastErr = await captureRejectedError(() =>
      ctx.identity.unlinkPlatform('onebot', 'qq-solo', { expectedUserId: member.id }),
    )
    expect((lastErr as SessionUserError).code).toBe(IdentityErrorCode.UNLINK_LAST_IDENTITY)

    const ownerErr = await captureRejectedError(() =>
      ctx.identity.unlinkPlatform('onebot', 'qq-solo', { expectedUserId: otherUser.id }),
    )
    expect((ownerErr as SessionUserError).code).toBe(IdentityErrorCode.UNLINK_FORBIDDEN)

    await ctx.identity.linkPlatform({
      userId: member.id,
      platform: 'telegram',
      platformUid: 'tg-pair',
    })
    const raceResults = await Promise.allSettled([
      ctx.identity.unlinkPlatform('onebot', 'qq-solo', { expectedUserId: member.id }),
      ctx.identity.unlinkPlatform('telegram', 'tg-pair', { expectedUserId: member.id }),
    ])
    const succeeded = raceResults.filter((item) => item.status === 'fulfilled')
    const refused = raceResults.filter((item) => item.status === 'rejected')
    expect(succeeded).toHaveLength(1)
    expect(refused).toHaveLength(1)
    const refusedReason = refused[0]?.reason
    expect(refusedReason).toBeInstanceOf(SessionUserError)
    expect((refusedReason as SessionUserError).code).toBe(IdentityErrorCode.UNLINK_LAST_IDENTITY)
    expect(await ctx.identity.listIdentities(member.id)).toHaveLength(1)
  })

  it('preserves valid bind codes after SELF_BIND, DUPLICATE_PLATFORM, and MERGE_CONFLICT rejections', async () => {
    const { ctx } = await createOpsHarness()
    const member = await ctx.identity.resolveOrCreateAccount({
      platform: 'telegram',
      platformUid: 'tg-initiator',
    })
    await createAdminUser(ctx, 'discord', 'dc-high-admin')
    const ticket = await ctx.identity.createBindCode(member.id, 'telegram')

    const selfErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: ticket.code,
        platform: 'telegram',
        platformUid: 'tg-initiator',
      }),
    )
    expect((selfErr as SessionUserError).code).toBe(IdentityErrorCode.SELF_BIND)

    const dupErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: ticket.code,
        platform: 'telegram',
        platformUid: 'tg-other',
      }),
    )
    expect((dupErr as SessionUserError).code).toBe(IdentityErrorCode.DUPLICATE_PLATFORM)

    const conflictErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: ticket.code,
        platform: 'discord',
        platformUid: 'dc-high-admin',
      }),
    )
    expect((conflictErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)
    expect(readPendingBindCodeCount(ctx)).toBe(1)

    const redeemed = await ctx.identity.redeemBindCode({
      code: ticket.code,
      platform: 'onebot',
      platformUid: 'qq-valid-target',
    })
    expect(redeemed.userId).toBe(member.id)
    expect(readPendingBindCodeCount(ctx)).toBe(0)
  })

  it('permanently revokes pending bind code when initiator is soft-deleted out-of-band', async () => {
    const { ctx } = await createOpsHarness()
    const doomed = await ctx.identity.resolveOrCreateAccount({
      platform: 'telegram',
      platformUid: 'tg-doomed-initiator',
    })
    const doomedTicket = await ctx.identity.createBindCode(doomed.id, 'telegram')
    await ctx.db.kysely
      .updateTable('users')
      .set({ deleted_at: INITIAL_CLOCK_MS })
      .where('id', '=', doomed.id)
      .execute()

    const deletedErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: doomedTicket.code,
        platform: 'onebot',
        platformUid: 'qq-target-2',
      }),
    )
    expect((deletedErr as SessionUserError).code).toBe(IdentityErrorCode.BIND_CODE_INVALID)
    expect(readPendingBindCodeCount(ctx)).toBe(0)

    await ctx.db.kysely
      .updateTable('users')
      .set({ deleted_at: null })
      .where('id', '=', doomed.id)
      .execute()
    const retryAfterRevokeErr = await captureRejectedError(() =>
      ctx.identity.redeemBindCode({
        code: doomedTicket.code,
        platform: 'onebot',
        platformUid: 'qq-target-2',
      }),
    )
    expect((retryAfterRevokeErr as SessionUserError).code).toBe(IdentityErrorCode.BIND_CODE_INVALID)
  })

  it('bounds lastProfileRefreshAt by cacheMaxSize and clears entries on eviction and invalidation', async () => {
    const { ctx } = await createOpsHarness(DEFAULT_SHARED_ROUTING, {
      cacheMaxSize: SMALL_CACHE_MAX_SIZE,
      cacheTtlMs: LONG_CACHE_TTL_MS,
      profileRefreshIntervalMs: SHORT_PROFILE_REFRESH_MS,
    })
    const refreshMap = readProfileRefreshMap(ctx)
    const users: UserId[] = []
    for (let idx = 0; idx < LRU_OVERFLOW_ACCOUNT_COUNT; idx += 1) {
      const created = await ctx.identity.resolveOrCreateAccount({
        platform: 'onebot',
        platformUid: `qq-lru-${String(idx)}`,
        displayName: `User ${String(idx)}`,
      })
      users.push(created.id)
    }
    expect(refreshMap.size).toBe(SMALL_CACHE_MAX_SIZE)
    expect(refreshMap.has('onebot:qq-lru-0')).toBe(false)
    expect(refreshMap.has('onebot:qq-lru-1')).toBe(false)
    expect(refreshMap.has('onebot:qq-lru-4')).toBe(true)

    await ctx.identity.setUserLevel(users[4] as UserId, ADMIN_RANK)
    expect(refreshMap.has('onebot:qq-lru-4')).toBe(false)

    await ctx.db.invalidation.publish({
      entity: CacheInvalidationEntity.IDENTITY,
      key: 'onebot:qq-lru-3',
      originId: REMOTE_INVALIDATION_ORIGIN,
      timestamp: INITIAL_CLOCK_MS,
    })
    expect(refreshMap.has('onebot:qq-lru-3')).toBe(false)
    expect(refreshMap.size).toBe(1)

    await ctx.db.invalidation.publish({
      entity: CacheInvalidationEntity.IDENTITY,
      key: '*',
      originId: REMOTE_INVALIDATION_ORIGIN,
      timestamp: INITIAL_CLOCK_MS,
    })
    expect(refreshMap.size).toBe(0)
  })

  it('sweeps expired lastProfileRefreshAt timestamps on periodic sweepTimer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const { ctx, advanceNow } = await createOpsHarness(DEFAULT_SHARED_ROUTING, {
        cacheMaxSize: SMALL_CACHE_MAX_SIZE,
        cacheTtlMs: LONG_CACHE_TTL_MS,
        profileRefreshIntervalMs: SHORT_PROFILE_REFRESH_MS,
      })
      const refreshMap = readProfileRefreshMap(ctx)
      await ctx.identity.resolveOrCreateAccount({
        platform: 'onebot',
        platformUid: 'qq-sweep-1',
        displayName: 'Initial Name',
      })
      await ctx.identity.resolveOrCreateAccount({
        platform: 'onebot',
        platformUid: 'qq-sweep-2',
        displayName: 'Second Name',
      })
      expect(refreshMap.size).toBe(2)

      advanceNow(HALF_REFRESH_STEP_MS)
      vi.advanceTimersByTime(PROFILE_SWEEP_TICK_MS)
      expect(refreshMap.size).toBe(2)

      advanceNow(HALF_REFRESH_STEP_MS)
      vi.advanceTimersByTime(PROFILE_SWEEP_TICK_MS)
      expect(refreshMap.size).toBe(0)

      await ctx.identity.resolveOrCreateAccount({
        platform: 'onebot',
        platformUid: 'qq-sweep-1',
        displayName: 'Renamed After Sweep',
      })
      expect(
        await waitForIdentityUsername(ctx, 'onebot', 'qq-sweep-1', 'Renamed After Sweep'),
      ).toBe('Renamed After Sweep')
      expect(refreshMap.size).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Operational commands (/bind, /unbind, /claim, /unclaim) and permission parity', () => {
  it('completes /bind and /unbind over chat with zero plaintext code leakage in logs', async () => {
    const { ctx, handle, tgBot, qqBot1, rawLogs } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'telegram', 'tg-alice')

    await dispatchDmCommand(ctx, 'telegram', 'tg-bot-1', 'tg-alice', '/bind')
    const bindCode = EXTRACT_BIND_CODE_PATTERN.exec(tgBot.sent[0]?.text ?? '')?.[0] ?? ''
    expect(bindCode).toMatch(BIND_CODE_FORMAT_PATTERN)

    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-alice', `/bind ${bindCode}`)
    expect(qqBot1.sent[0]?.text).toContain(admin.id)
    expect((await ctx.identity.resolveAccount('onebot', 'qq-alice'))?.level).toBe(ADMIN_RANK)

    tgBot.sent.length = 0
    await dispatchDmCommand(ctx, 'telegram', 'tg-bot-1', 'tg-alice', '/unbind onebot')
    expect(tgBot.sent[0]?.text).toContain('onebot')

    await dispatchDmCommand(ctx, 'telegram', 'tg-bot-1', 'tg-alice', '/unbind telegram')
    expect(tgBot.sent[1]?.text).toContain('最后一个平台凭据')
    expect(await ctx.identity.listIdentities(admin.id)).toHaveLength(1)

    const combinedLogs = rawLogs.join('\n')
    expect(combinedLogs).not.toContain(bindCode)
    expect(combinedLogs).not.toContain(normalizeBindCode(bindCode))
    expect(countErrorLogs(handle)).toBe(0)
    expect(ctx.commands.listExposedTools()).toHaveLength(0)
  })

  it('rejects brute-force guessing, member-swallowing-admin, and unbound-platform /unbind over chat', async () => {
    const { ctx, handle, tgBot, qqBot1, advanceNow } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'onebot', 'qq-admin')

    for (let idx = 0; idx < DEFAULT_MAX_FAILED_BIND_ATTEMPTS; idx += 1) {
      await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-brute', '/bind WXYZ-2345')
    }
    qqBot1.sent.length = 0
    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-brute', '/bind WXYZ-2345')
    expect(qqBot1.sent[0]?.text).toContain('锁定')
    advanceNow(DEFAULT_BIND_LOCKOUT_DURATION_MS)
    expect(ctx.identity.getBindLockoutStatus('onebot', 'qq-brute').isLocked).toBe(false)

    await dispatchDmCommand(ctx, 'telegram', 'tg-bot-1', 'tg-low', '/bind')
    const lowCode = EXTRACT_BIND_CODE_PATTERN.exec(tgBot.sent[0]?.text ?? '')?.[0] ?? ''
    qqBot1.sent.length = 0
    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-admin', `/bind ${lowCode}`)
    expect(qqBot1.sent[0]?.text).toContain('禁止静默吞并')
    expect((await ctx.identity.resolveAccount('onebot', 'qq-admin'))?.id).toBe(admin.id)

    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-admin', '/unbind discord')
    expect(qqBot1.sent[1]?.text).toContain('discord')
    expect(countErrorLogs(handle)).toBe(0)
  })

  it('rejects /bind and /bind <code> in group channels with zero code generation or burn', async () => {
    const { ctx, handle, tgBot, qqBot1 } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'telegram', 'tg-group-admin')

    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-group-user', 'grp-bind-deny', '/bind')
    expect(qqBot1.sent[0]?.text).toContain('私聊')
    expect(EXTRACT_BIND_CODE_PATTERN.test(qqBot1.sent[0]?.text ?? '')).toBe(false)
    expect(readPendingBindCodeCount(ctx)).toBe(0)

    qqBot1.sent.length = 0
    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-group-user', 'grp-bind-deny', '/绑定')
    expect(qqBot1.sent[0]?.text).toContain('私聊')
    expect(readPendingBindCodeCount(ctx)).toBe(0)

    await dispatchDmCommand(ctx, 'telegram', 'tg-bot-1', 'tg-group-admin', '/bind')
    const validCode = EXTRACT_BIND_CODE_PATTERN.exec(tgBot.sent[0]?.text ?? '')?.[0] ?? ''
    expect(validCode).toMatch(BIND_CODE_FORMAT_PATTERN)

    qqBot1.sent.length = 0
    await dispatchGroupCommand(
      ctx,
      'qq-bot-1',
      'qq-group-snatcher',
      'grp-bind-deny',
      `/bind ${validCode}`,
    )
    expect(qqBot1.sent[0]?.text).toContain('私聊')
    expect(readPendingBindCodeCount(ctx)).toBe(1)
    expect((await ctx.identity.resolveAccount('onebot', 'qq-group-snatcher'))?.id).not.toBe(
      admin.id,
    )
    expect(ctx.identity.getBindLockoutStatus('onebot', 'qq-group-snatcher').failedAttempts).toBe(0)

    qqBot1.sent.length = 0
    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-legit-dm', `/bind ${validCode}`)
    expect(qqBot1.sent[0]?.text).toContain(admin.id)
    expect((await ctx.identity.resolveAccount('onebot', 'qq-legit-dm'))?.id).toBe(admin.id)
    expect(countErrorLogs(handle)).toBe(0)
  })

  it('rejects programmatic non-direct /bind invocations with BIND_DIRECT_ONLY', async () => {
    const { ctx } = await createOpsHarness()
    const admin = await createAdminUser(ctx, 'onebot', 'qq-group-prog')
    const groupTarget = {
      platform: 'onebot',
      botId: 'qq-bot-1',
      channelId: 'grp-bind-deny',
      guildId: 'guild-1',
      isDirect: false,
    }
    const principal = buildAdminPrincipal(admin.id, 'onebot', 'qq-group-prog')

    const issueRes = await ctx.commands.invokeProgrammatic({
      commandName: 'bind',
      rawArgs: {},
      target: groupTarget,
      principal,
    })
    const redeemRes = await ctx.commands.invokeProgrammatic({
      commandName: 'bind',
      rawArgs: { code: 'ABCD-2345' },
      target: groupTarget,
      principal,
    })
    expect(issueRes.ok).toBe(false)
    expect(issueRes.errorCode).toBe(IdentityErrorCode.BIND_DIRECT_ONLY)
    expect(redeemRes.ok).toBe(false)
    expect(redeemRes.errorCode).toBe(IdentityErrorCode.BIND_DIRECT_ONLY)
    expect(readPendingBindCodeCount(ctx)).toBe(0)
  })

  it('rejects /claim and /unclaim for regular members and honors explicit ctx.permissions deny', async () => {
    const { ctx, handle, qqBot1 } = await createOpsHarness(EXCLUSIVE_SILENT_ROUTING)
    const admin = await createAdminUser(ctx, 'onebot', 'qq-admin')

    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-member', 'grp-ops', '/claim', true)
    expect(qqBot1.sent[0]?.text).toContain('权限不足')
    expect((await ctx.runtime.getChannel('onebot', 'grp-ops'))?.primaryBotId ?? null).toBeNull()

    qqBot1.sent.length = 0
    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-member', 'grp-ops', '/unclaim', true)
    expect(qqBot1.sent[0]?.text).toContain('权限不足')

    await ctx.permissions.deny({
      subjectType: PolicySubjectType.USER,
      subjectId: admin.id,
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: 'onebot:grp-ops',
      capability: ADMIN_OPS_CAPABILITY.CHANNEL_CLAIM,
      reason: 'deny claim in ops channel',
    })
    const denied = await ctx.commands.invokeProgrammatic({
      commandName: 'claim',
      rawArgs: {},
      target: {
        platform: 'onebot',
        botId: 'qq-bot-1',
        channelId: 'grp-ops',
        guildId: 'guild-1',
        isDirect: false,
      },
      principal: buildAdminPrincipal(admin.id, 'onebot', 'qq-admin'),
    })
    expect(denied.ok).toBe(false)
    expect(denied.errorCode).toBe(PermissionErrorCode.DENIED)
    expect(countErrorLogs(handle)).toBe(0)
  })

  it('persists admin /claim in channels table, routes exclusively, and switches target bot', async () => {
    const { ctx, handle, qqBot1 } = await createOpsHarness(EXCLUSIVE_SILENT_ROUTING)
    await createAdminUser(ctx, 'onebot', 'qq-admin')

    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-admin', 'grp-ops', '/claim', true)
    expect(qqBot1.sent[0]?.text).toContain('qq-bot-1')
    expect(await readPersistedChannelRouting(ctx, 'onebot', 'grp-ops')).toEqual({
      routing_mode: ChannelRoutingMode.PRIMARY_BOT,
      primary_bot_id: 'qq-bot-1',
    })

    const bot1Dec = await ctx.runtime.routing.evaluate(
      makeInboundEvent({
        platform: 'onebot',
        botId: 'qq-bot-1',
        userId: 'qq-member',
        channelId: 'grp-ops',
        text: 'hello',
      }),
    )
    const bot2Dec = await ctx.runtime.routing.evaluate(
      makeInboundEvent({
        platform: 'onebot',
        botId: 'qq-bot-2',
        userId: 'qq-member',
        channelId: 'grp-ops',
        text: 'hello',
      }),
    )
    expect(bot1Dec.shouldRespond).toBe(true)
    expect(bot2Dec.shouldRespond).toBe(false)

    await dispatchGroupCommand(ctx, 'qq-bot-1', 'qq-admin', 'grp-ops', '/claim qq-bot-2')
    expect((await ctx.runtime.getChannel('onebot', 'grp-ops'))?.primaryBotId).toBe('qq-bot-2')
    expect(countErrorLogs(handle)).toBe(0)
  })

  it('releases channel ownership on /unclaim and handles unknown bot or DM cleanly', async () => {
    const { ctx, handle, qqBot1, qqBot2 } = await createOpsHarness(EXCLUSIVE_SILENT_ROUTING)
    const admin = await createAdminUser(ctx, 'onebot', 'qq-admin')
    await ctx.runtime.routing.claim('onebot', 'grp-ops', 'qq-bot-2')

    const badClaim = await ctx.commands.invokeProgrammatic({
      commandName: 'claim',
      rawArgs: { botId: 'ghost-bot' },
      target: {
        platform: 'onebot',
        botId: 'qq-bot-2',
        channelId: 'grp-ops',
        guildId: 'guild-1',
        isDirect: false,
      },
      principal: buildAdminPrincipal(admin.id, 'onebot', 'qq-admin'),
    })
    expect(badClaim.ok).toBe(false)
    expect(badClaim.errorCode).toBe(RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE)

    await dispatchGroupCommand(ctx, 'qq-bot-2', 'qq-admin', 'grp-ops', '/unclaim')
    expect(qqBot2.sent[0]?.text).toContain('已释放')
    expect(await readPersistedChannelRouting(ctx, 'onebot', 'grp-ops')).toEqual({
      routing_mode: ChannelRoutingMode.INHERIT,
      primary_bot_id: null,
    })

    await dispatchDmCommand(ctx, 'onebot', 'qq-bot-1', 'qq-admin', '/claim')
    expect(qqBot1.sent[0]?.text).toContain('私聊')
    expect(countErrorLogs(handle)).toBe(0)
  })
})
