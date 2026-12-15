import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type ElysiaRootConfig,
  HotReloadLevel,
  type KernelHandle,
  RootChildGroup,
  Service,
  SessionUserError,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { ElementType, h } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  cmdArgs,
  formatCommandUsage,
  parseCommandArgs,
  parseDurationMs,
  resolveCommandArgs,
} from '../src/commands/args.ts'
import {
  isElementCommandToken,
  isOptionCommandToken,
  isTextCommandToken,
  RUNTIME_COMMAND_INVALID_ARGS_CODE,
  tokenizeCommandElements,
} from '../src/commands/tokenizer.ts'
import {
  buildBcp47FallbackChain,
  I18nServiceImpl,
  normalizeBcp47Locale,
} from '../src/i18n/service.ts'

const DEFAULT_MEMBER_RANK = 10
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const THIRTY_MINUTES_MS = 1_800_000
const NINETY_MINUTES_MS = 5_400_000
const OVERFLOW_DURATION_DIGITS = 400

function createRootConfig(
  defaultLocale = 'zh-CN',
  i18nOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale,
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'member', label: 'Member', rank: DEFAULT_MEMBER_RANK, tierAlias: 'member' },
      ],
      defaultChannelRouting: {
        mode: 'shared',
        fallback: 'claim',
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      log: { level: 'error', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
      shutdown: { drainTimeoutMs: DEFAULT_DRAIN_MS, hardTimeoutMs: DEFAULT_HARD_MS },
      i18nOverrides,
    } as ElysiaRootConfig['runtime'],
    database: { dialect: 'sqlite', url: ':memory:', pool: { max: 1 } },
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

class MutableI18nConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot

  constructor(ctx: Context, config: ElysiaRootConfig) {
    super(ctx, MutableI18nConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'i18n-v1',
      loadedAt: Date.now(),
      data: config,
    })
  }

  updateOverrides(
    overrides: Readonly<Record<string, Readonly<Record<string, string>>>>,
    defaultLocale?: string,
  ): void {
    const nextRev = this.snapshot.rev + 1
    this.snapshot = Object.freeze({
      rev: nextRev,
      snapshotHash: `i18n-v${String(nextRev)}`,
      loadedAt: Date.now(),
      data: createRootConfig(defaultLocale ?? this.snapshot.data.runtime.defaultLocale, overrides),
    })
    this.ctx.emit('config/reconciled', {
      status: 'applied',
      rev: nextRev,
      actor: 'test:admin',
      summary: 'Update i18nOverrides',
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: this.snapshot.snapshotHash,
      redactedPatch: [],
      changedPointers: ['/runtime/i18nOverrides'],
      affectedEntryIds: [],
      timestamp: Date.now(),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return {
      rev: this.snapshot.rev,
      snapshotHash: this.snapshot.snapshotHash,
      rawJsonc: '{}',
      data: {},
    }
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

describe('Element-Aware command tokenizer', () => {
  it('preserves <at> and <image> as atomic tokens and supports Chinese/English quotes & escapes', () => {
    const elements = [
      h.text('/kick '),
      h.at('u_42', '张 三'),
      h.text(' “多次 刷屏” ‘含 \\‘转义\\’’ "hello \\"world\\"" '),
      h.image('https://example.com/evidence.png'),
    ]

    const tokens = tokenizeCommandElements(elements)
    expect(tokens.length).toBe(6)
    const [cmdTok, atTok, reasonTok, quoteTok, escapedTok, imgTok] = tokens
    expect(cmdTok !== undefined && isTextCommandToken(cmdTok)).toBe(true)
    expect(cmdTok?.kind === 'text' ? cmdTok.value : '').toBe('/kick')

    expect(atTok !== undefined && isElementCommandToken(atTok)).toBe(true)
    expect(atTok?.kind === 'element' ? atTok.element : null).toEqual(h.at('u_42', '张 三'))

    expect(reasonTok?.kind === 'text' ? reasonTok.value : '').toBe('多次 刷屏')
    expect(quoteTok?.kind === 'text' ? quoteTok.value : '').toBe('含 ‘转义’')
    expect(escapedTok?.kind === 'text' ? escapedTok.value : '').toBe('hello "world"')

    expect(imgTok !== undefined && isElementCommandToken(imgTok)).toBe(true)
    expect(imgTok?.kind === 'element' ? imgTok.element.type : '').toBe(ElementType.IMAGE)
  })

  it('distinguishes negative numbers from short options and enforces the -- terminator', () => {
    const tokens = tokenizeCommandElements([
      h.text('-5 -3.14 -p --silent --no-notify --reason="广告 刷屏" -- -p --literal'),
    ])

    expect(tokens[0]).toMatchObject({ kind: 'text', value: '-5', isAfterTerminator: false })
    expect(tokens[1]).toMatchObject({ kind: 'text', value: '-3.14', isAfterTerminator: false })
    expect(tokens[2]).toMatchObject({ kind: 'option', name: 'p', isShort: true, isNegated: false })
    expect(tokens[3]).toMatchObject({
      kind: 'option',
      name: 'silent',
      isShort: false,
      isNegated: false,
    })
    expect(tokens[4]).toMatchObject({
      kind: 'option',
      name: 'notify',
      isShort: false,
      isNegated: true,
    })
    expect(tokens[5]).toMatchObject({
      kind: 'option',
      name: 'reason',
      isShort: false,
      inlineValue: '广告 刷屏',
    })
    const afterTerminatorTok = tokens[6]
    expect(afterTerminatorTok).toMatchObject({ kind: 'text', value: '-p', isAfterTerminator: true })
    expect(tokens[7]).toMatchObject({ kind: 'text', value: '--literal', isAfterTerminator: true })
    expect(afterTerminatorTok !== undefined && isOptionCommandToken(afterTerminatorTok)).toBe(false)
  })

  it('throws SessionUserError on unclosed English or Chinese quotes', () => {
    for (const badInput of ['say "hello world', 'say “未闭合的中文引号', "say 'unterminated"]) {
      let caught: unknown
      try {
        tokenizeCommandElements([h.text(badInput)])
      } catch (error: unknown) {
        caught = error
      }
      expect(caught).toBeInstanceOf(SessionUserError)
      const userErr = caught as SessionUserError
      expect(userErr.code).toBe(RUNTIME_COMMAND_INVALID_ARGS_CODE)
      expect(userErr.isUserFacing).toBe(true)
    }
  })

  it('C28: treats leading-escaped \\-r / \\-- as text and preserves Windows paths in unquoted segments', () => {
    const tokens = tokenizeCommandElements([
      h.text(
        '\\-r \\-- -p \\--flag C:\\new\\test C:\\Users\\root\\readme.txt foo\\ bar "a\\nb\\tc"',
      ),
    ])

    expect(tokens[0]).toMatchObject({ kind: 'text', value: '-r', isAfterTerminator: false })
    expect(tokens[1]).toMatchObject({ kind: 'text', value: '--', isAfterTerminator: false })
    // Because \-- was escaped, it did NOT activate the option terminator so -p stays an option!
    expect(tokens[2]).toMatchObject({ kind: 'option', name: 'p', isShort: true, isNegated: false })
    expect(tokens[3]).toMatchObject({ kind: 'text', value: '--flag', isAfterTerminator: false })
    expect(tokens[4]).toMatchObject({ kind: 'text', value: 'C:\\new\\test' })
    expect(tokens[5]).toMatchObject({ kind: 'text', value: 'C:\\Users\\root\\readme.txt' })
    expect(tokens[6]).toMatchObject({ kind: 'text', value: 'foo bar' })
    // Quoted segment still decodes \n and \t
    expect(tokens[7]).toMatchObject({ kind: 'text', value: 'a\nb\tc', isQuoted: true })
  })
})

describe('Zod command args mapper, cmdArgs helpers, and usage generator', () => {
  it('parses cmdArgs.user, cmdArgs.duration, cmdArgs.channel, cmdArgs.elements, options, and rest args', () => {
    expect(parseDurationMs('30m')).toBe(THIRTY_MINUTES_MS)
    expect(parseDurationMs('1h30m')).toBe(NINETY_MINUTES_MS)
    expect(parseDurationMs('bad')).toBeNull()
    expect(parseDurationMs('99999999999999999999999d')).toBeNull()
    expect(parseDurationMs(`${'9'.repeat(OVERFLOW_DURATION_DIGITS)}d`)).toBeNull()

    const banSchema = z.object({
      target: cmdArgs.user().describe('Target user').meta({ positional: 0 }),
      duration: cmdArgs.duration().describe('Mute duration').meta({ positional: 1 }),
      channel: cmdArgs.channel().optional().describe('Target channel').meta({ short: 'c' }),
      silent: z.boolean().default(false).describe('Suppress notification').meta({ short: 's' }),
      reason: z.string().min(1).describe('Ban reason').meta({ positional: 2, rest: true }),
    })

    // Ensure schema remains 100% compatible with Zod v4 JSON Schema projection for Agent Tools
    const jsonSchema = z.toJSONSchema(banSchema)
    expect(jsonSchema).toHaveProperty('properties.target')
    expect(jsonSchema).toHaveProperty('properties.duration')

    const tokens = tokenizeCommandElements([
      h.at('u_42', '张 三'),
      h.text(' 30m -s -c '),
      h.sharp('ch_99', 'general'),
      h.text(' 多次 刷屏 广告'),
    ])
    const parsed = parseCommandArgs(banSchema, tokens, { commandName: 'group ban' })
    expect(parsed).toEqual({
      target: 'u_42',
      duration: THIRTY_MINUTES_MS,
      channel: 'ch_99',
      silent: true,
      reason: '多次 刷屏 广告',
    })

    const usage = formatCommandUsage('group ban', banSchema)
    expect(usage).toContain('Usage: /group ban <target> <duration> <reason...> [options]')
    expect(usage).toContain('-s, --silent')
    expect(usage).toContain('-c, --channel')
  })

  it('surfaces missing promptKey fields cleanly and preserves Element[] via cmdArgs.elements()', () => {
    const announceSchema = z.object({
      body: cmdArgs
        .elements()
        .describe('Rich announcement body')
        .meta({ positional: 0, rest: true, promptKey: 'announce.askBody' }),
      pin: z.boolean().default(false).meta({ short: 'p' }),
    })

    const missingResult = resolveCommandArgs(announceSchema, [], { commandName: 'announce' })
    expect(missingResult.ok).toBe(false)
    if (!missingResult.ok) {
      expect(missingResult.missingPromptFields.map((f) => f.name)).toEqual(['body'])
      expect(missingResult.missingPromptFields[0]?.meta.promptKey).toBe('announce.askBody')
    }

    const richTokens = tokenizeCommandElements([
      h.text('-p 通知 '),
      h.at('u_1'),
      h.image('https://example.com/poster.png'),
    ])
    const parsed = parseCommandArgs(announceSchema, richTokens, { commandName: 'announce' })
    expect(parsed.pin).toBe(true)
    expect(parsed.body).toHaveLength(3)
    expect(parsed.body[1]).toEqual(h.at('u_1'))
    expect(parsed.body[2]?.type).toBe(ElementType.IMAGE)
  })

  it('throws SessionUserError with usage text on invalid argument types', () => {
    const rollSchema = z.object({
      sides: z.number().int().positive().describe('Number of dice sides').meta({ positional: 0 }),
    })

    let caught: unknown
    try {
      parseCommandArgs(rollSchema, tokenizeCommandElements([h.text('abc')]), {
        commandName: 'roll',
      })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SessionUserError)
    const userErr = caught as SessionUserError
    expect(userErr.code).toBe(RUNTIME_COMMAND_INVALID_ARGS_CODE)
    expect(userErr.message).toContain('Usage: /roll <sides>')
  })
})

describe('I18nService BCP-47 fallback, Element interpolation, and L0 hot overrides', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const kernel = kernels.pop()
      if (kernel !== undefined) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    }
  })

  async function setupI18nService(
    defaultLocale = 'zh-CN',
    overrides?: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ) {
    const kernel = createKernel({ rootDir: '/virtual/i18n-test', logDestination: { write() {} } })
    kernels.push(kernel)
    await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MutableI18nConfigService,
      createRootConfig(defaultLocale, overrides),
    )
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    const config = kernel.root.get('config', true) as MutableI18nConfigService
    const i18n = kernel.root.get('i18n', true) as I18nServiceImpl
    return { kernel, config, i18n }
  }

  it('resolves three-tier locale priority and builds BCP-47 fallback trees', async () => {
    expect(normalizeBcp47Locale('zh_hans_cn')).toBe('zh-Hans-CN')
    expect(buildBcp47FallbackChain('zh-Hans-CN')).toEqual([
      'zh-Hans-CN',
      'zh-CN',
      'zh-Hans',
      'zh',
      'en',
    ])
    expect(buildBcp47FallbackChain('zh-SG')).toEqual(['zh-SG', 'zh-Hans', 'zh-CN', 'zh', 'en'])
    expect(buildBcp47FallbackChain('zh-TW')).toEqual(['zh-TW', 'zh-Hant', 'zh', 'en'])

    const { i18n } = await setupI18nService('zh-CN')
    expect(i18n.resolveLocale({ userLocale: 'zh-Hans-CN', channelLocale: 'en-US' })).toBe(
      'zh-Hans-CN',
    )
    expect(i18n.resolveLocale({ userLocale: null, channelLocale: 'en-US' })).toBe('en-US')
    expect(i18n.resolveLocale({ userLocale: null, channelLocale: null })).toBe('zh-CN')

    i18n.define('zh', { greeting: '你好！' })
    i18n.define('en', { greeting: 'Hello!', onlyEn: 'English fallback' })

    expect(i18n.t('greeting', undefined, 'zh-Hans-CN')).toBe('你好！')
    expect(i18n.t('onlyEn', undefined, 'zh-Hans-CN')).toBe('English fallback')
    expect(i18n.t('missing.key', undefined, 'zh-CN')).toBe('missing.key')
  })

  it('interpolates rich Element params at the same array level without [object Object] pollution', async () => {
    const { i18n } = await setupI18nService('zh-CN')
    i18n.define('zh-CN', {
      welcome: '欢迎 {who} 加入 {group}',
      inlineAt: '请 <at id="{uid}"/> 查看公告',
    })

    const rendered = i18n.renderElements('welcome', { who: h.at('u_1'), group: '技术群' }, 'zh-CN')
    expect(rendered).toEqual([h.text('欢迎 '), h.at('u_1'), h.text(' 加入 技术群')])

    const renderedInline = i18n.renderElements('inlineAt', { uid: 'u_99' }, 'zh-CN')
    expect(renderedInline).toEqual([h.text('请 '), h.at('u_99'), h.text(' 查看公告')])

    // Plain-text t() also avoids [object Object] when passed an Element
    const plain = i18n.t('welcome', { who: h.at('u_1', 'Alice'), group: '技术群' }, 'zh-CN')
    expect(plain).not.toContain('[object Object]')
    expect(plain).toContain('@Alice')

    // Prototype chain properties (toString, constructor, __proto__) must never be interpolated
    i18n.define('zh-CN', { protoCheck: 'Hello {toString} {nested.constructor}' })
    expect(i18n.t('protoCheck', { nested: {} }, 'zh-CN')).toBe(
      'Hello {toString} {nested.constructor}',
    )
  })

  it('applies L0 i18nOverrides hot reload without restart and restores stacked define() on dispose', async () => {
    const { config, i18n } = await setupI18nService('zh-CN')

    const disposeBase = i18n.define('zh-CN', { perm: { denied: '权限不足' } })
    const disposePlugin = i18n.define('zh-CN', { perm: { denied: '插件自定义：无权访问' } })
    expect(i18n.t('perm.denied', undefined, 'zh-CN')).toBe('插件自定义：无权访问')

    // Disposing plugin restores base dictionary definition cleanly
    disposePlugin()
    expect(i18n.t('perm.denied', undefined, 'zh-CN')).toBe('权限不足')

    // L0 hot override via config/reconciled immediately overrides plugin dictionary
    config.updateOverrides({
      'zh-CN': { 'perm.denied': '不可以碰这里哦~' },
    })
    expect(i18n.t('perm.denied', undefined, 'zh-CN')).toBe('不可以碰这里哦~')

    disposeBase()
  })
})
