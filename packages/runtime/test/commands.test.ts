import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type DynamicModuleImporter,
  definePlugin,
  type ElysiaRootConfig,
  type KernelHandle,
  LoaderServiceImpl,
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
  InteractionKind,
  LoginStatus,
  MessageEncoder,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  ChannelRoutingMode,
  CommandErrorCode,
  type CommandRegistryChangeEvent,
  CommandServiceImpl,
  type CommandServiceOptions,
  cmdArgs,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  InvocationSource,
  MiddlewareOrder,
  type NativeSlashDescriptor,
  PermissionErrorCode,
  PermissionServiceImpl,
  PolicyScopeType,
  PolicySubjectType,
  RuleScopeType,
  RuntimeServiceImpl,
  ToolRiskLevel,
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
const LONG_DM_REPEAT_COUNT = 12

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

class CaptureEncoder extends MessageEncoder {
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

class CommandTestBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = DEFAULT_BOT_CAPS
  readonly sent: string[] = []
  syncedSlash: readonly NativeSlashDescriptor[] = []
  private seq = 1

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new CaptureEncoder(this, target, options, (text) => {
      this.sent.push(text)
      return `cmd-msg-${String(this.seq++)}`
    })
  }

  async syncSlashCommands(commands: readonly NativeSlashDescriptor[]): Promise<void> {
    this.syncedSlash = commands
  }
}

class StubCommandsConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubCommandsConfigService.provide)
    const config: ElysiaRootConfig = {
      schemaVersion: 1,
      runtime: {
        prefixes: ['/', '.'],
        nicknames: ['Elysia'],
        defaultLocale: 'zh-CN',
        selfMessagePolicy: 'observe-only',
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
      webui: {
        enabled: false,
        host: '127.0.0.1',
        port: DEFAULT_WEBUI_PORT,
        auth: { mode: 'token' },
      },
      agent: {
        defaultModel: 'anthropic/claude-sonnet-4-5',
        maxStepsPerTurn: DEFAULT_MAX_STEPS,
        maxConcurrentTurns: DEFAULT_MAX_TURNS,
        defaultTemperature: DEFAULT_TEMPERATURE,
        toolsSecurity: { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
      },
      entries: [],
    }
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'commands-test',
      loadedAt: Date.now(),
      data: config,
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'commands-test', rawJsonc: '{}', data: {} }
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

function makeCommandEvent(input: {
  readonly userId?: string
  readonly channelId?: string
  readonly guildId?: string
  readonly isDirect?: boolean
  readonly elements?: readonly Element[]
  readonly text?: string
}): InboundMessageEvent {
  const isDirect = input.isDirect ?? false
  const elements = input.elements ?? [h.text(input.text ?? '')]
  const text = input.text ?? h.toPlainText(elements)
  const userId = input.userId ?? 'u-member'
  const channelId = input.channelId ?? 'ch-1'

  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    type: 'message',
    platform: 'onebot',
    botId: 'bot-1',
    timestamp: Date.now(),
    target: {
      platform: 'onebot',
      botId: 'bot-1',
      channelId,
      guildId: isDirect ? undefined : (input.guildId ?? 'g-1'),
      isDirect,
    },
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      elements,
      text,
      channel: {
        id: channelId,
        type: isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
        name: 'General',
        guildId: isDirect ? undefined : (input.guildId ?? 'g-1'),
      },
      author: {
        user: { id: userId, name: userId, isBot: false },
        isSelf: false,
      },
      createdAt: Date.now(),
    },
    author: {
      user: { id: userId, name: userId, isBot: false },
      isSelf: false,
    },
  }
}

const activeHandles: KernelHandle[] = []

async function createCommandsHarness(commandOptions: CommandServiceOptions = {}) {
  const handle = createKernel({
    rootDir: '/virtual/commands-test',
    logLevel: LogLevel.DEBUG,
    ringBufferSize: DEFAULT_LOG_RING_SIZE,
    logDestination: { write() {} },
  })
  activeHandles.push(handle)
  await handle.mountRootChild(RootChildGroup.CONTROL_PLANE, StubCommandsConfigService)
  await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl, commandOptions)

  const ctx = handle.root
  const bot = new CommandTestBot(ctx, 'onebot', 'bot-1')
  bot.setStatus(LoginStatus.ONLINE)
  ctx.protocol.registerBot(bot)

  return { handle, ctx, bot }
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined) {
      await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
})

describe('CommandService (ctx.commands)', () => {
  it('T-422-01 & Trie: preserves atomic <at> elements with Chinese/English quotes, longest-prefix subcommands, and rejects conflicts', async () => {
    const { ctx, bot } = await createCommandsHarness()
    let capturedKick: { readonly user: string; readonly reason: string } | null = null
    const matchedSubcommands: string[] = []

    ctx.commands.register({
      name: 'kick',
      description: 'Kick a member',
      args: z.object({
        user: cmdArgs.user().meta({ positional: 0 }),
        reason: z.string().min(1).meta({ positional: 1 }),
      }),
      handler: ({ args }) => {
        capturedKick = args
        return `kicked ${args.user}: ${args.reason}`
      },
    })

    ctx.commands.register({
      name: 'group',
      description: 'Group info',
      handler: () => {
        matchedSubcommands.push('group')
        return 'group-root'
      },
    })
    ctx.commands.register({
      name: 'group ban',
      aliases: ['禁言'],
      description: 'Ban a member in group',
      args: z.object({
        target: cmdArgs.user().meta({ positional: 0 }),
      }),
      handler: ({ args }) => {
        matchedSubcommands.push(`group ban:${args.target}`)
        return `banned ${args.target}`
      },
    })

    // Conflict rejection on duplicate path or alias
    expect(() =>
      ctx.commands.register({
        name: 'kick',
        description: 'Duplicate',
        handler: () => 'dup',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.CONFLICT }))

    expect(() =>
      ctx.commands.register({
        name: 'other',
        aliases: ['禁言'],
        description: 'Duplicate alias',
        handler: () => 'dup',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.CONFLICT }))

    // Element-aware Chinese quotes + atomic <at> with space in display name
    await ctx.runtime.dispatchInbound(
      makeCommandEvent({
        elements: [h.text('/kick '), h.at('u_42', '张 三'), h.text(' “多次 刷屏”')],
      }),
    )
    expect(capturedKick).toEqual({ user: 'u_42', reason: '多次 刷屏' })

    // Longest-prefix subcommand Trie match
    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/group ban u_77' }))
    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/group' }))
    expect(matchedSubcommands).toEqual(['group ban:u_77', 'group'])
    expect(bot.sent).toEqual(['kicked u_42: 多次 刷屏', 'banned u_77', 'group-root'])
  })

  it('T-422-02: validates Zod args into SessionUserError (zero ERROR logs) and generates /help <cmd>', async () => {
    const { ctx, bot, handle } = await createCommandsHarness()

    ctx.commands.register({
      name: 'roll',
      description: 'Roll a dice',
      args: z.object({
        sides: z.number().int().min(2).describe('Number of sides').meta({ positional: 0 }),
        secret: z.boolean().default(false).describe('Hide roll').meta({ short: 's' }),
      }),
      handler: ({ args }) => `rolled d${String(args.sides)} (secret=${String(args.secret)})`,
    })

    // 1. Invalid numeric argument produces user-facing error with ZERO error-level logs
    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/roll abc' }))
    expect(bot.sent[0]).toContain('参数错误')
    expect(bot.sent[0]).toContain('/roll <sides>')
    expect(
      handle.logBuffer.queryAfter(0).items.filter((entry) => entry.level === LogLevel.ERROR),
    ).toHaveLength(0)

    // 2. /help roll shows auto-generated usage with arguments and options
    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/help roll' }))
    expect(bot.sent[1]).toContain('/roll - Roll a dice')
    expect(bot.sent[1]).toContain('Usage: /roll <sides> [options]')
    expect(bot.sent[1]).toContain('-s, --secret')
  })

  it('T-422-03: enforces exposeAsTool Fail-Fast validation, registry events on unload, and permission parity in invokeProgrammatic', async () => {
    const { ctx } = await createCommandsHarness()
    const registryEvents: CommandRegistryChangeEvent[] = []
    ctx.commands.onRegistryChange((event) => {
      registryEvents.push(event)
    })

    // Fail-Fast: missing toolDescription
    expect(() =>
      ctx.commands.register({
        name: 'bad-tool',
        description: 'Missing description',
        exposeAsTool: true,
        handler: () => 'never',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.INVALID_SPEC }))

    // Fail-Fast: non-JSON-Schema-convertible Zod type (z.date())
    expect(() =>
      ctx.commands.register({
        name: 'bad-schema-tool',
        description: 'Uses z.date',
        exposeAsTool: true,
        toolDescription: 'Has unsupported date schema',
        args: z.object({ when: z.date() }),
        handler: () => 'never',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.INVALID_SPEC }))

    let observedSource: InvocationSource | null = null
    let observedSession: unknown = 'not-invoked'

    const fiber = ctx.plugin({
      name: 'ops-plugin',
      inject: ['commands'] as const,
      apply(pluginCtx) {
        pluginCtx.commands.register({
          name: 'ops restart',
          description: 'Restart service',
          requiredCapabilities: ['ops.restart'],
          defaultTier: 'admin',
          exposeAsTool: true,
          toolDescription: 'Restart the runtime service safely',
          riskLevel: ToolRiskLevel.HIGH,
          args: z.object({
            reason: z.string().min(1).describe('Restart reason'),
          }),
          handler: (inv) => {
            observedSource = inv.source
            observedSession = inv.session
            return { restarted: true, reason: inv.args.reason }
          },
        })
      },
    })
    await fiber

    // 1. Registry change emitted & listExposedTools exposes valid JSON-Schema-convertible Zod schema
    expect(registryEvents).toHaveLength(1)
    expect(registryEvents[0]?.kind).toBe('registered')
    expect(registryEvents[0]?.exposedTool?.toolName).toBe('cmd__ops_restart')
    expect(registryEvents[0]?.exposedTool?.riskLevel).toBe(ToolRiskLevel.HIGH)

    const exposed = ctx.commands.listExposedTools()
    expect(exposed).toHaveLength(1)
    const exportedJsonSchema = z.toJSONSchema(exposed[0]?.argsSchema ?? z.object({}))
    expect(exportedJsonSchema).toMatchObject({ type: 'object' })

    const target: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      guildId: 'g-1',
      isDirect: false,
    }

    // 2. Low-privilege member rejected with PERM_DENIED via same PermissionService
    const denied = await ctx.commands.invokeProgrammatic({
      commandName: 'ops restart',
      rawArgs: { reason: 'deploy' },
      target,
      principal: {
        userId: null,
        platform: 'onebot',
        platformUid: 'u-low',
        displayName: 'Member',
        level: MEMBER_RANK,
        levelId: 'member',
        flags: 0,
        locale: 'en-US',
        isBound: false,
        isSelf: false,
        isBot: false,
        roles: [],
      },
      source: InvocationSource.TOOL,
    })
    expect(denied.ok).toBe(false)
    expect(denied.errorCode).toBe(PermissionErrorCode.DENIED)

    // 3. Admin succeeds with source === 'tool' and session === null
    const allowed = await ctx.commands.invokeProgrammatic({
      commandName: 'ops restart',
      rawArgs: { reason: 'deploy' },
      target,
      principal: {
        userId: null,
        platform: 'onebot',
        platformUid: 'u-admin',
        displayName: 'Admin',
        level: ADMIN_RANK,
        levelId: 'admin',
        flags: 0,
        locale: 'en-US',
        isBound: false,
        isSelf: false,
        isBot: false,
        roles: [],
      },
      source: InvocationSource.TOOL,
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.output).toEqual({ restarted: true, reason: 'deploy' })
    expect(observedSource).toBe(InvocationSource.TOOL)
    expect(observedSession).toBeNull()

    // 4. Unloading plugin emits 'unregistered' and clears exposed tool
    await fiber.dispose()
    expect(registryEvents).toHaveLength(2)
    expect(registryEvents[1]?.kind).toBe('unregistered')
    expect(ctx.commands.listExposedTools()).toHaveLength(0)
  })

  it('T-422-04: supports interactive missing-arg prompt completion, explicit cancellation, and timeout cleanup', async () => {
    const { ctx, bot } = await createCommandsHarness({ promptTimeoutMs: 80 })
    ctx.i18n.define('zh-CN', { announce: { askBody: '请输入公告正文：' } })

    const published: string[] = []
    ctx.commands.register({
      name: 'announce',
      description: 'Publish announcement',
      args: z.object({
        body: z.string().min(1).meta({ positional: 0, rest: true, promptKey: 'announce.askBody' }),
      }),
      handler: ({ args }) => {
        published.push(args.body)
        return `published:${args.body}`
      },
    })

    // 1. User supplies missing argument in reply
    const p1 = ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-1', text: '/announce' }))
    await new Promise((resolve) => setTimeout(resolve, 15))
    await ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-1', text: '明天 9 点维护' }))
    await p1
    expect(published).toEqual(['明天 9 点维护'])
    expect(bot.sent).toEqual(['请输入公告正文：', 'published:明天 9 点维护'])

    // 2. User cancels with "取消": handler is NOT invoked
    bot.sent.length = 0
    const p2 = ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-2', text: '/announce' }))
    await new Promise((resolve) => setTimeout(resolve, 15))
    await ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-2', text: '取消' }))
    await p2
    expect(published).toEqual(['明天 9 点维护'])
    expect(bot.sent).toEqual(['请输入公告正文：', '已取消本次指令操作。'])

    // 3. Timeout exits cleanly without calling handler
    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-3', text: '/announce' }))
    expect(published).toEqual(['明天 9 点维护'])
    expect(bot.sent).toEqual(['请输入公告正文：', '已取消本次指令操作。'])
  })

  it('T-422-05: fuzzy suggestion suggests authorized commands and never leaks admin-only or hidden commands', async () => {
    const { ctx, bot } = await createCommandsHarness()

    ctx.commands.register({
      name: 'halt',
      description: 'Admin emergency stop',
      requiredCapabilities: ['system.halt'],
      defaultTier: 'admin',
      handler: () => 'halted',
    })
    ctx.commands.register({
      name: 'halp-secret',
      description: 'Hidden debug command',
      hidden: true,
      handler: () => 'secret',
    })

    // Member sends '/halp' -> suggests '/help', NEVER leaks '/halt' or '/halp-secret'
    await ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-normal', text: '/halp' }))
    expect(bot.sent).toHaveLength(1)
    expect(bot.sent[0]).toContain('/help')
    expect(bot.sent[0]).not.toContain('/halt')
    expect(bot.sent[0]).not.toContain('/halp-secret')
  })

  it('supports built-in /status, /claim, /unclaim, and syncNativeCommands', async () => {
    const { ctx, bot } = await createCommandsHarness()

    ctx.commands.register({
      name: 'ping',
      description: 'Ping command',
      nativeSlash: true,
      handler: () => 'pong',
    })

    const syncResult = await ctx.commands.syncNativeCommands()
    expect(syncResult).toEqual({ syncedBots: 1, skippedBots: 0 })
    expect(bot.syncedSlash.map((item) => item.name)).toEqual(['ping'])

    // Promote an admin user to run /claim and /unclaim
    const adminAcc = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-admin',
      displayName: 'Admin',
    })
    await ctx.identity.setUserLevel(adminAcc.id, ADMIN_RANK)

    await ctx.runtime.dispatchInbound(makeCommandEvent({ userId: 'u-admin', text: '/status' }))
    expect(bot.sent[0]).toContain('1/1')

    await ctx.runtime.dispatchInbound(
      makeCommandEvent({ userId: 'u-admin', channelId: 'ch-claim', text: '/claim' }),
    )
    const claimedChannel = await ctx.runtime.getChannel('onebot', 'ch-claim')
    expect(claimedChannel?.routingMode).toBe(ChannelRoutingMode.PRIMARY_BOT)
    expect(claimedChannel?.primaryBotId).toBe('bot-1')

    await ctx.runtime.dispatchInbound(
      makeCommandEvent({ userId: 'u-admin', channelId: 'ch-claim', text: '/unclaim' }),
    )
    const unclaimedChannel = await ctx.runtime.getChannel('onebot', 'ch-claim')
    expect(unclaimedChannel?.routingMode).toBe(ChannelRoutingMode.INHERIT)
    expect(unclaimedChannel?.primaryBotId).toBeNull()

    // Built-in /claim [botId] supports claiming a specific registered bot
    const bot2 = new CommandTestBot(ctx, 'onebot', 'bot-2')
    bot2.setStatus(LoginStatus.ONLINE)
    ctx.protocol.registerBot(bot2)
    await ctx.runtime.dispatchInbound(
      makeCommandEvent({ userId: 'u-admin', channelId: 'ch-claim', text: '/claim bot-2' }),
    )
    const claimedForBot2 = await ctx.runtime.getChannel('onebot', 'ch-claim')
    expect(claimedForBot2?.routingMode).toBe(ChannelRoutingMode.PRIMARY_BOT)
    expect(claimedForBot2?.primaryBotId).toBe('bot-2')
  })

  it('regressions: terminates pipeline on void-returning commands and enforces dynamic levelId + filters on slash interactions', async () => {
    const { ctx, bot } = await createCommandsHarness()
    let pingCount = 0
    let downstreamCount = 0

    ctx.commands.register({
      name: 'ping',
      description: 'Send direct reply and return void',
      handler: async ({ session }) => {
        pingCount += 1
        await session?.send('PONG_DIRECT')
      },
    })
    ctx.commands.register({
      name: 'pong',
      description: 'Neighbor command to ensure fuzzy fallback does not trigger',
      handler: () => 'PONG',
    })
    ctx.runtime.middleware(
      async (_session, next) => {
        downstreamCount += 1
        return next()
      },
      { order: MiddlewareOrder.BUSINESS },
    )

    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/ping' }))
    expect(pingCount).toBe(1)
    expect(downstreamCount).toBe(0)
    expect(bot.sent).toEqual(['PONG_DIRECT'])

    // Slash interaction: dynamic levelId resolution honors level:admin deny & ctx.filters scope
    bot.sent.length = 0
    let secretRuns = 0
    let scopedRuns = 0
    ctx.commands.register({
      name: 'secret',
      description: 'Admin-only secret',
      requiredCapabilities: ['ops.secret'],
      defaultTier: 'admin',
      handler: () => {
        secretRuns += 1
        return 'SECRET_EXECUTED'
      },
    })
    const scopedCtx = ctx.filters.scope(ctx, "guildId == 'g-allowed'", 'scoped-slash-plugin')
    scopedCtx.commands.register({
      name: 'scoped',
      description: 'Guild-scoped command',
      handler: () => {
        scopedRuns += 1
        return 'SCOPED_OK'
      },
    })

    const adminAcc = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'admin-slash-1',
      displayName: 'SlashAdmin',
    })
    await ctx.identity.setUserLevel(adminAcc.id, ADMIN_RANK)
    await ctx.permissions.deny({
      subjectType: PolicySubjectType.LEVEL,
      subjectId: 'admin',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'ops.secret',
      reason: 'explicit level deny',
    })

    ctx.emit('protocol/interaction', {
      eventId: 'int-1',
      type: 'interaction',
      kind: InteractionKind.COMMAND,
      interactionId: 'i-1',
      platform: 'onebot',
      botId: 'bot-1',
      timestamp: Date.now(),
      target: {
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        guildId: 'g-1',
        isDirect: false,
      },
      author: { user: { id: 'admin-slash-1', name: 'SlashAdmin', isBot: false }, isSelf: false },
      actionId: 'secret',
    })
    ctx.emit('protocol/interaction', {
      eventId: 'int-2',
      type: 'interaction',
      kind: InteractionKind.COMMAND,
      interactionId: 'i-2',
      platform: 'onebot',
      botId: 'bot-1',
      timestamp: Date.now(),
      target: {
        platform: 'onebot',
        botId: 'bot-1',
        channelId: 'ch-1',
        guildId: 'g-other',
        isDirect: false,
      },
      author: { user: { id: 'u-unbound', name: 'Guest', isBot: false }, isSelf: false },
      actionId: 'scoped',
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(secretRuns).toBe(0)
    expect(scopedRuns).toBe(0)
    expect(bot.sent.some((text) => text.includes('SECRET_EXECUTED'))).toBe(false)
    expect(bot.sent.some((text) => text.includes(PermissionErrorCode.DENIED))).toBe(true)
  })

  it('C28: attributes dynamic channel_rules to loader entry.id and enforces /plugin disable|enable', async () => {
    const { handle, ctx, bot } = await createCommandsHarness()
    const hits: string[] = []

    // Mount two distinct entries from the SAME plugin export (different from entry.id!) without static filter
    const moduleImporter: DynamicModuleImporter = async () => ({
      default: definePlugin<{ readonly tag: string }>({
        name: 'shared-export-fn',
        inject: ['runtime'] as const,
        apply(pluginCtx, pluginConfig) {
          pluginCtx.runtime.middleware(async (session, next) => {
            if (session.text === 'ping-entry') {
              hits.push(`${pluginConfig.tag}:${session.channelId}`)
            }
            return next()
          })
        },
      }),
    })
    await handle.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
      rootDir: '/virtual/commands-test',
      moduleImporter,
      statusDebounceMs: 0,
    })
    const loader = ctx.get('loader', true) as LoaderServiceImpl
    const reconcileSummary = await loader.reconcile([
      {
        id: 'welcome-entry-a',
        plugin: 'virtual:shared',
        enabled: true,
        required: false,
        config: { tag: 'A' },
      },
      {
        id: 'welcome-entry-b',
        plugin: 'virtual:shared',
        enabled: true,
        required: false,
        config: { tag: 'B' },
      },
    ])
    expect(reconcileSummary.failed).toEqual([])

    // Baseline: both entries run in ch-1
    await ctx.runtime.dispatchInbound(makeCommandEvent({ channelId: 'ch-1', text: 'ping-entry' }))
    expect(hits).toEqual(['A:ch-1', 'B:ch-1'])

    // Non-admin member cannot run /plugin disable
    await ctx.runtime.dispatchInbound(
      makeCommandEvent({
        userId: 'u-normal',
        channelId: 'ch-1',
        text: '/plugin disable welcome-entry-a',
      }),
    )
    expect(bot.sent[bot.sent.length - 1]).toContain('权限不足')

    // Admin disables welcome-entry-a in ch-1 only
    const adminAcc = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-admin-rule',
      displayName: 'RuleAdmin',
    })
    await ctx.identity.setUserLevel(adminAcc.id, ADMIN_RANK)

    await ctx.runtime.dispatchInbound(
      makeCommandEvent({
        userId: 'u-admin-rule',
        channelId: 'ch-1',
        text: '/plugin disable welcome-entry-a',
      }),
    )
    expect(bot.sent[bot.sent.length - 1]).toContain('welcome-entry-a')

    const rules = await ctx.filters.listChannelRules({ pluginId: 'welcome-entry-a' })
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'onebot:ch-1',
      pluginId: 'welcome-entry-a',
      enabled: false,
    })

    // In ch-1: welcome-entry-a is disabled, welcome-entry-b still runs! In ch-2: both still run!
    hits.length = 0
    await ctx.runtime.dispatchInbound(makeCommandEvent({ channelId: 'ch-1', text: 'ping-entry' }))
    await ctx.runtime.dispatchInbound(makeCommandEvent({ channelId: 'ch-2', text: 'ping-entry' }))
    expect(hits).toEqual(['B:ch-1', 'A:ch-2', 'B:ch-2'])

    // Admin re-enables welcome-entry-a in ch-1
    await ctx.runtime.dispatchInbound(
      makeCommandEvent({
        userId: 'u-admin-rule',
        channelId: 'ch-1',
        text: '/plugin enable welcome-entry-a',
      }),
    )
    hits.length = 0
    await ctx.runtime.dispatchInbound(makeCommandEvent({ channelId: 'ch-1', text: 'ping-entry' }))
    expect(hits).toEqual(['A:ch-1', 'B:ch-1'])
  })

  it('C28: ignores unclosed quotes in non-command chat while reporting syntax errors for matched/fuzzy commands', async () => {
    const { ctx, bot } = await createCommandsHarness()
    const fallbackTexts: string[] = []

    ctx.commands.register({
      name: 'kick',
      description: 'Kick a user',
      args: z.object({
        reason: z.string().meta({ positional: 0 }),
      }),
      handler: ({ args }) => `kicked:${args.reason}`,
    })
    ctx.runtime.middleware(
      async (session, next) => {
        fallbackTexts.push(session.text)
        return next()
      },
      { order: MiddlewareOrder.BUSINESS },
    )

    // Non-command messages starting with '/' or '.' containing unclosed quotes must pass through silently
    const chatMessages = [
      "/etc/hosts don't edit manually",
      '...wait "that is wild',
      '/notacmd "unterminated quote',
      '/"leading-quote-unclosed',
    ]
    for (const msg of chatMessages) {
      expect(ctx.commands.resolve([h.text(msg)])).toBeNull()
      await ctx.runtime.dispatchInbound(makeCommandEvent({ text: msg }))
    }
    expect(fallbackTexts).toEqual(chatMessages)
    expect(bot.sent).toEqual([])

    // Matched command with unclosed quote STILL reports localized syntax error (never raw i18n key)
    expect(() => ctx.commands.resolve([h.text('/kick "unterminated')])).toThrowError(
      expect.objectContaining({ code: CommandErrorCode.INVALID_ARGS }),
    )
    await ctx.runtime.dispatchInbound(makeCommandEvent({ text: '/kick "unterminated' }))
    expect(bot.sent).toHaveLength(1)
    expect(bot.sent[0]).not.toContain('runtime.command.unclosedQuote')
    expect(bot.sent[0]).toContain('未闭合的引号')
    expect(ctx.i18n.t('runtime.command.unclosedQuote', { quote: '"', offset: 6 }, 'en')).toContain(
      'Unclosed quote',
    )

    // Fuzzy typo candidate for 'help' ('halp') with unclosed quote ALSO reports syntax error
    expect(() => ctx.commands.resolve([h.text('/halp "unterminated')])).toThrowError(
      expect.objectContaining({ code: CommandErrorCode.INVALID_ARGS }),
    )
  })

  it('R09: skips fuzzy catalog scan on prefixless DMs while keeping exact DM commands and prefixed typo suggestions', async () => {
    const { ctx, bot } = await createCommandsHarness({ directNeedsPrefix: false })
    const fallbackTexts: string[] = []
    let pingCount = 0

    ctx.commands.register({
      name: 'ping',
      description: 'Health check',
      handler: () => {
        pingCount += 1
        return 'pong'
      },
    })
    ctx.runtime.middleware(
      async (session, next) => {
        fallbackTexts.push(session.text)
        return next()
      },
      { order: MiddlewareOrder.BUSINESS },
    )

    const fuzzySpy = vi.spyOn(
      ctx.commands as unknown as {
        computeBestTriggerDistance: (
          attemptedLower: string,
          entry: unknown,
          maxDistance: number,
        ) => number | null
      },
      'computeBestTriggerDistance',
    )

    try {
      const longParagraph =
        '今天天气真不错，我想和你聊聊关于人工智能、系统架构以及日常生活的各种话题。'.repeat(
          LONG_DM_REPEAT_COUNT,
        )
      expect(ctx.commands.resolve([h.text(longParagraph)], { isDirect: true })).toBeNull()
      await ctx.runtime.dispatchInbound(makeCommandEvent({ isDirect: true, text: longParagraph }))
      expect(fuzzySpy).not.toHaveBeenCalled()
      expect(fallbackTexts).toEqual([longParagraph])

      // Exact prefixless DM commands execute normally without entering fuzzy scanning.
      await ctx.runtime.dispatchInbound(makeCommandEvent({ isDirect: true, text: 'ping' }))
      await ctx.runtime.dispatchInbound(makeCommandEvent({ isDirect: true, text: 'help' }))
      expect(pingCount).toBe(1)
      expect(bot.sent[0]).toBe('pong')
      expect(bot.sent[1]).toContain('ping')
      expect(fuzzySpy).not.toHaveBeenCalled()

      // Explicit-prefix typos still trigger fuzzy suggestions.
      await ctx.runtime.dispatchInbound(makeCommandEvent({ isDirect: true, text: '/hlep' }))
      expect(fuzzySpy).toHaveBeenCalled()
      expect(bot.sent[2]).toContain('/help')
    } finally {
      fuzzySpy.mockRestore()
    }
  })
})
