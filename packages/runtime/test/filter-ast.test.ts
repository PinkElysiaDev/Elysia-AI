import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  ElysiaError,
  type ElysiaRootConfig,
  type KernelHandle,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compileFilterAst,
  deriveFilterScene,
  evaluateFilter,
  explainFilter,
  type FilterAst,
  FilterErrorCode,
  FilterField,
  FilterScene,
  MAX_FILTER_DEPTH,
  MAX_FILTER_NODES,
  MAX_FILTER_SET_SIZE,
  parseFilterExpression,
  validateFilterAst,
} from '../src/filters/ast.ts'
import {
  compileGlobMatcher,
  compileSafeRegex,
  DEFAULT_MAX_REGEX_INPUT_LENGTH,
  isLinearGlobMatch,
  isSafeRegexMatch,
  MAX_REGEX_PATTERN_LENGTH,
  validateLinearRegex,
} from '../src/filters/regex-guard.ts'
import {
  FILTER_SCOPE_SYMBOL,
  FilterServiceImpl,
  getScopedPluginId,
  hasContextFilterScope,
  matchesContextFailClosed,
  RuleScopeType,
} from '../src/filters/service.ts'

const LARGE_WHITELIST_COUNT = 10_000
const BENCH_EVAL_ITERATIONS = 1_500
const MAX_AVG_EVAL_MS = 0.1
const OVERSIZED_INPUT_EXTRA = 500
const PATHOLOGICAL_GLOB_REPEAT = 2_000
const MAX_PATHOLOGICAL_GLOB_MS = 20
const CHAINED_ALTERNATION_REPEAT = 30
const CHAINED_PREFIX_ALT_REPEAT = 20
const DEFAULT_MEMBER_RANK = 10
const DEFAULT_ADMIN_RANK = 100
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000

function createTestRootConfig(extraRuntime?: Record<string, unknown>): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'member', label: 'Member', rank: DEFAULT_MEMBER_RANK, tierAlias: 'member' },
        { id: 'admin', label: 'Admin', rank: DEFAULT_ADMIN_RANK, tierAlias: 'admin' },
      ],
      defaultChannelRouting: {
        mode: 'shared',
        fallback: 'claim',
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      log: { level: 'error', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
      shutdown: { drainTimeoutMs: DEFAULT_DRAIN_MS, hardTimeoutMs: DEFAULT_HARD_MS },
      ...extraRuntime,
    } as ElysiaRootConfig['runtime'],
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

class StubConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot

  constructor(ctx: Context, config: ElysiaRootConfig) {
    super(ctx, StubConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'test-hash',
      loadedAt: Date.now(),
      data: config,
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
    throw new Error('StubConfigService.patch is not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('StubConfigService.reloadFromDisk is not implemented')
  }
  watch() {
    return () => {}
  }
}

function captureElysiaError(fn: () => unknown): ElysiaError {
  try {
    fn()
  } catch (error: unknown) {
    if (error instanceof ElysiaError) return error
    throw error
  }
  throw new Error('Expected function to throw ElysiaError')
}

describe('regex-guard linear safety and glob matcher', () => {
  it('rejects catastrophic backtracking, overlapping alternation, backreferences, and lookarounds', () => {
    const unsafePatterns = [
      '(a+)+$',
      '([a-z]+)*b',
      '(a|aa)+',
      '(a|ab)+',
      '(\\w|\\d)+',
      '(a)\\1+',
      '(?<g>a)\\k<g>',
      '(?=foo)bar',
      '(?!foo)bar',
      '(?<=foo)bar',
      '(?<!foo)bar',
      'a+a+',
      '.*.*',
      '[^](a+)+$]',
      '.*a.*a.*a.*a.*b',
      'a+b*a+',
      'a{1,1000}a{1,1000}a{1,1000}b',
      '(a{1000}){1000}',
      `${'(a|a)'.repeat(CHAINED_ALTERNATION_REPEAT)}b`,
      `${'(?:|a)'.repeat(CHAINED_ALTERNATION_REPEAT)}b`,
      `${'(a|ab)'.repeat(CHAINED_PREFIX_ALT_REPEAT)}c`,
      '((a|a))+',
      '(a?)+',
      'a{1,5000}',
      'a'.repeat(MAX_REGEX_PATTERN_LENGTH + 1),
      '',
    ]

    for (const pattern of unsafePatterns) {
      const verdict = validateLinearRegex(pattern)
      expect(verdict.isSafe, `expected unsafe pattern to fail: ${pattern}`).toBe(false)
      const err = captureElysiaError(() => compileSafeRegex(pattern))
      expect(err.code).toBe(FilterErrorCode.UNSAFE_REGEX)
    }
  })

  it('compiles linear safe regexes and bounds input length to 4096 chars', () => {
    const regex = compileSafeRegex('^order-[0-9]{4}$')
    expect(isSafeRegexMatch(regex, 'order-2026')).toBe(true)
    expect(isSafeRegexMatch(regex, 'order-20269')).toBe(false)
    expect(validateLinearRegex('^v\\d+\\.\\d+\\.\\d+$').isSafe).toBe(true)
    expect(validateLinearRegex('^https?://[a-z0-9.-]+/[a-z0-9_-]+$').isSafe).toBe(true)
    expect(validateLinearRegex('^(admin|anonymous)$').isSafe).toBe(true)
    expect(validateLinearRegex('^(cat|car)-(dog|dot)$').isSafe).toBe(true)
    expect(validateLinearRegex('^(foo|bar)+$').isSafe).toBe(true)

    const tailRegex = compileSafeRegex('END_MARKER$')
    const oversized = `${'x'.repeat(DEFAULT_MAX_REGEX_INPUT_LENGTH + OVERSIZED_INPUT_EXTRA)}END_MARKER`
    expect(isSafeRegexMatch(tailRegex, oversized)).toBe(false)
  })

  it('evaluates linear backtracking-free glob patterns accurately', () => {
    expect(isLinearGlobMatch('*告警*prod*', '【严重告警】集群 prod-east 延迟升高')).toBe(true)
    expect(isLinearGlobMatch('*告警*prod*', '【严重告警】staging 延迟升高')).toBe(false)
    expect(isLinearGlobMatch('cmd-???', 'cmd-123')).toBe(true)
    expect(isLinearGlobMatch('cmd-???', 'cmd-1234')).toBe(false)
    expect(isLinearGlobMatch('HELLO*', 'hello world', { isIgnoreCase: true })).toBe(true)

    // Pathological wildcard input that causes exponential blowup in naive recursive matchers
    const matcher = compileGlobMatcher('*a*a*a*a*a*a*a*a*b')
    const pathological = `${'a'.repeat(PATHOLOGICAL_GLOB_REPEAT)}c`
    const startedAt = performance.now()
    expect(matcher(pathological)).toBe(false)
    expect(performance.now() - startedAt).toBeLessThan(MAX_PATHOLOGICAL_GLOB_MS)
  })
})

describe('Filter AST validation, strict null semantics, O(1) sets, and explain', () => {
  it('enforces strict null semantics (all predicates return false on undefined/null except is_null)', () => {
    const directMessage = {
      isDirect: true,
      guildId: undefined,
      text: null,
      principal: { level: null },
    }

    const predicates: readonly FilterAst[] = [
      { op: 'eq', field: FilterField.GUILD_ID, value: 'g_10086' },
      { op: 'neq', field: FilterField.GUILD_ID, value: 'g_test' },
      { op: 'in', field: FilterField.GUILD_ID, values: ['g_10086'] },
      { op: 'nin', field: FilterField.GUILD_ID, values: ['g_bad'] },
      { op: 'starts_with', field: FilterField.TEXT, value: '/' },
      { op: 'contains', field: FilterField.TEXT, value: 'hi' },
      { op: 'glob', field: FilterField.TEXT, pattern: '*' },
      { op: 'regex', field: FilterField.TEXT, pattern: '.*' },
      { op: 'gt', field: FilterField.USER_LEVEL, value: 0 },
      { op: 'gte', field: FilterField.USER_LEVEL, value: 0 },
      { op: 'lt', field: FilterField.USER_LEVEL, value: 100 },
      { op: 'lte', field: FilterField.USER_LEVEL, value: 100 },
      { op: 'not_null', field: FilterField.GUILD_ID },
    ]

    for (const ast of predicates) {
      const compiled = compileFilterAst(ast)
      expect(evaluateFilter(compiled, directMessage), `expected false for op ${ast.op}`).toBe(false)
    }

    expect(
      evaluateFilter(
        compileFilterAst({ op: 'is_null', field: FilterField.GUILD_ID }),
        directMessage,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'eq', field: FilterField.IS_DIRECT, value: true }),
        directMessage,
      ),
    ).toBe(true)
  })

  it('rejects empty objects {}, empty children arrays, unknown fields, and field type mismatches', () => {
    const emptyErr = captureElysiaError(() => compileFilterAst({}))
    expect(emptyErr.code).toBe(FilterErrorCode.SYNTAX_ERROR)

    const emptyAnd = validateFilterAst({ op: 'and', children: [] })
    expect(emptyAnd.valid).toBe(false)
    if (!emptyAnd.valid) {
      expect(emptyAnd.issues[0]?.code).toBe(FilterErrorCode.SYNTAX_ERROR)
    }

    const partialOr = validateFilterAst({
      op: 'or',
      children: [{ op: 'eq', field: 'guildId', value: '1' }, {}],
    })
    expect(partialOr.valid).toBe(false)
    if (!partialOr.valid) {
      expect(partialOr.issues[0]?.code).toBe(FilterErrorCode.SYNTAX_ERROR)
      expect(partialOr.issues[0]?.path).toContain('children[1]')
    }

    const unknownFieldErr = captureElysiaError(() =>
      compileFilterAst({ op: 'eq', field: 'guild_id', value: '123' }),
    )
    expect(unknownFieldErr.code).toBe(FilterErrorCode.UNKNOWN_FIELD)
    expect(unknownFieldErr.message).toContain('guildId')

    const typeMismatchErr = captureElysiaError(() =>
      compileFilterAst({ op: 'eq', field: 'guildId', value: 123456789 }),
    )
    expect(typeMismatchErr.code).toBe(FilterErrorCode.TYPE_MISMATCH)

    const botIdCompiled = compileFilterAst({ op: 'eq', field: FilterField.BOT_ID, value: 'bot-1' })
    expect(evaluateFilter(botIdCompiled, { botId: 'bot-1' })).toBe(true)
    expect(evaluateFilter(botIdCompiled, { botId: 'bot-2' })).toBe(false)
  })

  it('enforces exact max depth (16 allowed, 17 rejected), max nodes (1024), max set size (50000), and rejects NaN options', () => {
    let maxValidDepthAst: FilterAst = { op: 'eq', field: FilterField.PLATFORM, value: 'onebot' }
    for (let i = 1; i < MAX_FILTER_DEPTH; i += 1) {
      maxValidDepthAst = { op: 'not', child: maxValidDepthAst }
    }
    expect(compileFilterAst(maxValidDepthAst).nodeCount).toBe(MAX_FILTER_DEPTH)

    const overDepthAst: FilterAst = { op: 'not', child: maxValidDepthAst }
    const depthErr = captureElysiaError(() => compileFilterAst(overDepthAst))
    expect(depthErr.code).toBe(FilterErrorCode.COMPLEXITY_EXCEEDED)

    const nanOptionErr = captureElysiaError(() =>
      compileFilterAst(
        { op: 'eq', field: FilterField.PLATFORM, value: 'onebot' },
        { maxDepth: Number.NaN },
      ),
    )
    expect(nanOptionErr.code).toBe(FilterErrorCode.COMPLEXITY_EXCEEDED)

    const tooManyChildren = Array.from({ length: MAX_FILTER_NODES }, (_, idx) => ({
      op: 'eq' as const,
      field: FilterField.GUILD_ID,
      value: `g_${String(idx)}`,
    }))
    const nodesErr = captureElysiaError(() =>
      compileFilterAst({ op: 'or', children: tooManyChildren }),
    )
    expect(nodesErr.code).toBe(FilterErrorCode.COMPLEXITY_EXCEEDED)

    const tooBigSet = Array.from(
      { length: MAX_FILTER_SET_SIZE + 1 },
      (_, idx) => `g_${String(idx)}`,
    )
    const setErr = captureElysiaError(() =>
      compileFilterAst({ op: 'in', field: FilterField.GUILD_ID, values: tooBigSet }),
    )
    expect(setErr.code).toBe(FilterErrorCode.COMPLEXITY_EXCEEDED)
  })

  it('precompiles large in/nin sets into O(1) Set lookups (< 0.1ms per evaluation)', () => {
    const groupIds = Array.from({ length: LARGE_WHITELIST_COUNT }, (_, idx) => `g_${String(idx)}`)
    const compiled = compileFilterAst({
      op: 'and',
      children: [
        { op: 'eq', field: FilterField.PLATFORM, value: 'onebot' },
        { op: 'in', field: FilterField.GUILD_ID, values: groupIds },
      ],
    })

    const hitInput = { platform: 'onebot', guildId: `g_${String(LARGE_WHITELIST_COUNT - 1)}` }
    const missInput = { platform: 'onebot', guildId: 'g_missing' }
    expect(evaluateFilter(compiled, hitInput)).toBe(true)
    expect(evaluateFilter(compiled, missInput)).toBe(false)

    const startedAt = performance.now()
    for (let i = 0; i < BENCH_EVAL_ITERATIONS; i += 1) {
      evaluateFilter(compiled, i % 2 === 0 ? hitInput : missInput)
    }
    const avgMs = (performance.now() - startedAt) / BENCH_EVAL_ITERATIONS
    expect(avgMs).toBeLessThan(MAX_AVG_EVAL_MS)
  })

  it('produces per-node explain trees and marks short-circuited branches accurately', () => {
    const ast: FilterAst = {
      op: 'and',
      children: [
        { op: 'eq', field: FilterField.PLATFORM, value: 'onebot' },
        {
          op: 'or',
          children: [
            { op: 'eq', field: FilterField.GUILD_ID, value: 'g_1' },
            { op: 'eq', field: FilterField.GUILD_ID, value: 'g_2' },
          ],
        },
      ],
    }

    const fullExplain = explainFilter(ast, { platform: 'onebot', guildId: 'g_9' })
    expect(fullExplain.matched).toBe(false)
    expect(fullExplain.children?.[0]?.matched).toBe(true)
    expect(fullExplain.children?.[0]?.actualValue).toBe('onebot')
    expect(fullExplain.children?.[1]?.matched).toBe(false)
    expect(fullExplain.children?.[1]?.children?.[0]?.actualValue).toBe('g_9')
    expect(fullExplain.children?.[1]?.children?.[1]?.actualValue).toBe('g_9')

    const andShortCircuit = explainFilter(ast, { platform: 'discord', guildId: 'g_1' })
    expect(andShortCircuit.matched).toBe(false)
    expect(andShortCircuit.children?.[0]?.matched).toBe(false)
    expect(andShortCircuit.children?.[1]?.isShortCircuited).toBe(true)

    const orShortCircuit = explainFilter(ast, { platform: 'onebot', guildId: 'g_1' })
    expect(orShortCircuit.matched).toBe(true)
    expect(orShortCircuit.children?.[1]?.children?.[0]?.matched).toBe(true)
    expect(orShortCircuit.children?.[1]?.children?.[1]?.isShortCircuited).toBe(true)
  })

  it('parses shorthand DSL filter expressions cleanly', () => {
    const ast = parseFilterExpression(
      "platform == 'onebot' && (guildId in ['g_1', 'g_2'] || !isDirect) && principal.level >= 10",
    )
    const compiled = compileFilterAst(ast)
    expect(
      evaluateFilter(compiled, {
        platform: 'onebot',
        guildId: 'g_2',
        isDirect: true,
        principal: { level: 10 },
      }),
    ).toBe(true)
    expect(
      evaluateFilter(compiled, {
        platform: 'onebot',
        guildId: 'g_9',
        isDirect: true,
        principal: { level: 10 },
      }),
    ).toBe(false)
  })
})

describe('FilterService static + four-tier dynamic channel_rules', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const kernel = kernels.pop()
      if (kernel !== undefined) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    }
  })

  async function setupFilterService(extraRuntime?: Record<string, unknown>) {
    const kernel = createKernel({ rootDir: '/virtual/filter-test', logDestination: { write() {} } })
    kernels.push(kernel)
    await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      StubConfigService,
      createTestRootConfig(extraRuntime),
    )
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    const filterFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    const filters = kernel.root.get('filters', true) as FilterServiceImpl
    return { kernel, filters, filterFiber }
  }

  it('combines static scope with channel > guild > platform > global dynamic rules without bypassing static bounds', async () => {
    const { kernel, filters } = await setupFilterService()
    const scopedCtx = filters.scope(kernel.root, "platform == 'onebot'", 'plugin-welcome')

    await filters.setChannelRule({
      scopeType: RuleScopeType.GLOBAL,
      scopeId: '*',
      pluginId: 'plugin-welcome',
      enabled: true,
      updatedBy: 'admin',
    })
    await filters.setChannelRule({
      scopeType: RuleScopeType.GUILD,
      scopeId: 'onebot:g_1',
      pluginId: 'plugin-welcome',
      enabled: false,
      updatedBy: 'admin',
    })
    await filters.setChannelRule({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'onebot:c_vip',
      pluginId: 'plugin-welcome',
      enabled: true,
      filter: { op: 'gte', field: FilterField.USER_LEVEL, value: 10 },
      updatedBy: 'admin',
    })

    // Channel rule overrides guild disable when its extra AST matches
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_vip',
        principal: { level: 10 },
      }),
    ).toBe(true)
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_vip',
        principal: { level: 5 },
      }),
    ).toBe(false)

    // Guild rule blocks other channels in g_1
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_other',
      }),
    ).toBe(false)

    // Other guild falls back to global allow
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'onebot',
        guildId: 'g_2',
        channelId: 'c_2',
      }),
    ).toBe(true)

    // Static filter boundary cannot be bypassed even by an explicit channel allow rule
    await filters.setChannelRule({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'telegram:c_1',
      pluginId: 'plugin-welcome',
      enabled: true,
      updatedBy: 'admin',
    })
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'telegram',
        channelId: 'c_1',
      }),
    ).toBe(false)

    // Dry-run explains exact blocking cause
    const dryRunBlocked = await filters.dryRunPlugin(
      'plugin-welcome',
      { op: 'eq', field: FilterField.PLATFORM, value: 'onebot' },
      { platform: 'onebot', guildId: 'g_1', channelId: 'c_other' },
    )
    expect(dryRunBlocked.matched).toBe(false)
    expect(dryRunBlocked.matchedDynamicRule?.scopeType).toBe(RuleScopeType.GUILD)

    // Delete guild rule restores access immediately
    expect(
      await filters.deleteChannelRule(RuleScopeType.GUILD, 'onebot:g_1', 'plugin-welcome'),
    ).toBe(true)
    expect(
      filters.matchesContext(scopedCtx, {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_other',
      }),
    ).toBe(true)

    const listed = await filters.listChannelRules({ pluginId: 'plugin-welcome' })
    expect(listed.length).toBe(3)
  })

  it('degrades corrupt persisted channel_rules rows to fail-closed on cold boot', async () => {
    const { kernel, filterFiber } = await setupFilterService()
    const db = kernel.root.db

    await db.kysely
      .insertInto('channel_rules')
      .values({
        id: 'corrupt-rule-1',
        scope_type: RuleScopeType.CHANNEL,
        scope_id: 'onebot:c_bad',
        plugin_id: 'plugin-corrupt',
        enabled: 1,
        filter_json: '{"op":"invalid_op"}',
        updated_by: 'legacy',
        updated_at: Date.now(),
      })
      .execute()

    await filterFiber.dispose()
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    const reloadedFilters = kernel.root.get('filters', true) as FilterServiceImpl
    const scopedCtx = reloadedFilters.scope(kernel.root, "platform == 'onebot'", 'plugin-corrupt')

    expect(
      reloadedFilters.matchesContext(scopedCtx, {
        platform: 'onebot',
        channelId: 'c_bad',
      }),
    ).toBe(false)
  })

  it('attributes pluginId via scope(ctx, undefined|null, entryId) without static filter and fails closed when ctx.filters is offline', async () => {
    const { kernel, filters, filterFiber } = await setupFilterService()

    const scopedUndef = filters.scope(kernel.root, undefined, 'entry-alpha')
    const scopedNull = filters.scope(kernel.root, null, 'entry-beta')

    expect(hasContextFilterScope(scopedUndef)).toBe(true)
    expect(hasContextFilterScope(scopedNull)).toBe(true)
    expect(getScopedPluginId(scopedUndef)).toBe('entry-alpha')
    expect(getScopedPluginId(scopedNull)).toBe('entry-beta')
    expect((scopedUndef as unknown as Record<symbol, unknown>)[FILTER_SCOPE_SYMBOL]).toBeDefined()

    // Channel disable targeting entry-alpha blocks entry-alpha while keeping entry-beta active
    await filters.setChannelRule({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'onebot:ch-target',
      pluginId: 'entry-alpha',
      enabled: false,
      updatedBy: 'admin-1',
    })

    expect(
      filters.matchesContext(scopedUndef, { platform: 'onebot', channelId: 'ch-target' }),
    ).toBe(false)
    expect(filters.matchesContext(scopedUndef, { platform: 'onebot', channelId: 'ch-other' })).toBe(
      true,
    )
    expect(filters.matchesContext(scopedNull, { platform: 'onebot', channelId: 'ch-target' })).toBe(
      true,
    )

    // Dispose ctx.filters -> Fail-Closed returns false for both scoped and unscoped contexts
    await filterFiber.dispose()
    expect(
      matchesContextFailClosed(scopedUndef, { platform: 'onebot', channelId: 'ch-other' }),
    ).toBe(false)
    expect(
      matchesContextFailClosed(kernel.root, { platform: 'onebot', channelId: 'ch-other' }),
    ).toBe(false)
  })

  it('R1-N1: rejects unqualified guild/channel scopeIds and invalid platform scopeIds on setChannelRule', async () => {
    const { filters } = await setupFilterService()

    for (const badChannelScope of ['ch-1', '10086', ':10086', 'onebot:', ' onebot:1', '*']) {
      await expect(
        filters.setChannelRule({
          scopeType: RuleScopeType.CHANNEL,
          scopeId: badChannelScope,
          pluginId: 'demo-plugin',
          enabled: false,
          updatedBy: 'admin-1',
        }),
      ).rejects.toThrow(ElysiaError)
    }

    await expect(
      filters.setChannelRule({
        scopeType: RuleScopeType.GUILD,
        scopeId: '10086',
        pluginId: 'demo-plugin',
        enabled: false,
        updatedBy: 'admin-1',
      }),
    ).rejects.toThrow(ElysiaError)

    await expect(
      filters.setChannelRule({
        scopeType: RuleScopeType.PLATFORM,
        scopeId: 'onebot:10086',
        pluginId: 'demo-plugin',
        enabled: false,
        updatedBy: 'admin-1',
      }),
    ).rejects.toThrow(ElysiaError)

    // Qualified scopeIds (including internal colons like Matrix room IDs) succeed
    const saved = await filters.setChannelRule({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'matrix:!room:example.org',
      pluginId: 'demo-plugin',
      enabled: false,
      updatedBy: 'admin-1',
    })
    expect(saved.scopeId).toBe('matrix:!room:example.org')
  })

  it('R1-N5: permits anchored disjoint-separator email patterns while keeping ReDoS patterns blocked', () => {
    expect(validateLinearRegex('^[\\w.-]+@[\\w.-]+\\.\\w+$')).toEqual({ isSafe: true })
    expect(validateLinearRegex('^[\\w.-]+@[\\w.-]+\\.[a-z]{2,10}$', 'i')).toEqual({ isSafe: true })
    expect(validateLinearRegex('^v?\\d+\\.\\d+$')).toEqual({ isSafe: true })

    const stillBlocked = [
      '(a+)+$',
      '(a|aa)+$',
      '(a*)*b',
      '(.*a){20}',
      '(\\w+\\s?)*$',
      '^(\\w+\\s?)*\\w+$',
      '^(([a-z])+.)+[A-Z]([a-z])+$',
      '^[\\w.-]+\\.[\\w.-]+$',
      '^[\\w.-]+\\.\\w+\\.[\\w.-]+$',
      '[\\w.-]+\\.\\w+!',
    ]
    for (const pattern of stillBlocked) {
      expect(validateLinearRegex(pattern).isSafe, `expected blocked: ${pattern}`).toBe(false)
    }
  })

  it('covers Filter AST type-mismatch diagnostics, allowRegex=false, strict-null explain, and all DSL operators/errors', () => {
    // Numeric ops on string field, string ops on number field, set ops on boolean/mixed types, allowRegex=false
    const semanticInvalidAsts: readonly {
      readonly ast: unknown
      readonly expectedCode: FilterErrorCode
    }[] = [
      {
        ast: { op: 'gt', field: FilterField.PLATFORM, value: 1 },
        expectedCode: FilterErrorCode.TYPE_MISMATCH,
      },
      {
        ast: { op: 'contains', field: FilterField.USER_LEVEL, value: '10' },
        expectedCode: FilterErrorCode.TYPE_MISMATCH,
      },
      {
        ast: { op: 'in', field: FilterField.IS_DIRECT, values: ['true'] },
        expectedCode: FilterErrorCode.TYPE_MISMATCH,
      },
      {
        ast: { op: 'in', field: FilterField.GUILD_ID, values: ['g1', 42] },
        expectedCode: FilterErrorCode.TYPE_MISMATCH,
      },
      {
        ast: { op: 'regex', field: FilterField.TEXT, pattern: '(a+)+$' },
        expectedCode: FilterErrorCode.UNSAFE_REGEX,
      },
    ]
    for (const entry of semanticInvalidAsts) {
      const verdict = validateFilterAst(entry.ast)
      expect(verdict.valid).toBe(false)
      if (!verdict.valid) {
        expect(verdict.issues.some((issue) => issue.code === entry.expectedCode)).toBe(true)
      }
    }

    const regexDisabled = validateFilterAst(
      { op: 'regex', field: FilterField.TEXT, pattern: '^ok$' },
      { allowRegex: false },
    )
    expect(regexDisabled.valid).toBe(false)
    if (!regexDisabled.valid) {
      expect(regexDisabled.issues[0]?.code).toBe(FilterErrorCode.UNSAFE_REGEX)
    }

    // Explain coverage for not, is_null, not_null, strict nullish predicate, and non-null evaluation of all leaf ops
    const notExplain = explainFilter(
      { op: 'not', child: { op: 'eq', field: FilterField.PLATFORM, value: 'discord' } },
      { platform: 'onebot' },
    )
    expect(notExplain.matched).toBe(true)
    expect(notExplain.children?.[0]?.matched).toBe(false)

    expect(
      explainFilter({ op: 'is_null', field: FilterField.GUILD_ID }, { guildId: 'g1' }).matched,
    ).toBe(false)
    expect(explainFilter({ op: 'is_null', field: FilterField.GUILD_ID }, {}).matched).toBe(true)
    expect(
      explainFilter({ op: 'not_null', field: FilterField.GUILD_ID }, { guildId: 'g1' }).matched,
    ).toBe(true)
    expect(explainFilter({ op: 'not_null', field: FilterField.GUILD_ID }, {}).matched).toBe(false)
    expect(explainFilter({ op: 'eq', field: FilterField.GUILD_ID, value: 'g1' }, {}).matched).toBe(
      false,
    )

    const sampleInput = {
      platform: 'onebot',
      guildId: 'g_1',
      text: 'Hello World',
      isDirect: false,
      principal: { level: 25 },
    }
    expect(
      evaluateFilter(
        compileFilterAst({
          op: 'starts_with',
          field: FilterField.TEXT,
          value: 'hello',
          ignoreCase: true,
        }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'contains', field: FilterField.TEXT, value: 'World' }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({
          op: 'glob',
          field: FilterField.TEXT,
          pattern: '*world',
          ignoreCase: true,
        }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({
          op: 'regex',
          field: FilterField.TEXT,
          pattern: '^hello\\s+world$',
          flags: 'i',
        }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'lt', field: FilterField.USER_LEVEL, value: 30 }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'lte', field: FilterField.USER_LEVEL, value: 25 }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'gt', field: FilterField.USER_LEVEL, value: 20 }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'neq', field: FilterField.PLATFORM, value: 'discord' }),
        sampleInput,
      ),
    ).toBe(true)
    expect(
      evaluateFilter(
        compileFilterAst({ op: 'nin', field: FilterField.GUILD_ID, values: ['g_9'] }),
        sampleInput,
      ),
    ).toBe(true)

    // DSL parser full operator coverage (escapes, is null, is not null, not in, <, <=, >, starts_with, contains, glob, regex, numbers/booleans)
    expect(parseFilterExpression("text contains 'line1\\n\\tline2'")).toEqual({
      op: 'contains',
      field: FilterField.TEXT,
      value: 'line1\n\tline2',
    })
    expect(parseFilterExpression('guildId is null')).toEqual({
      op: 'is_null',
      field: FilterField.GUILD_ID,
    })
    expect(parseFilterExpression('guildId is not null')).toEqual({
      op: 'not_null',
      field: FilterField.GUILD_ID,
    })
    expect(parseFilterExpression("guildId not in ['g1', 'g2']")).toEqual({
      op: 'nin',
      field: FilterField.GUILD_ID,
      values: ['g1', 'g2'],
    })
    expect(parseFilterExpression('principal.level in [10, 20]')).toEqual({
      op: 'in',
      field: FilterField.USER_LEVEL,
      values: [10, 20],
    })
    expect(
      parseFilterExpression("text starts_with '/' && text glob '*ok*' && text regex '^/ok$'"),
    ).toMatchObject({
      op: 'and',
    })
    expect(
      parseFilterExpression(
        'principal.level > 1 && principal.level < 99 && principal.level <= 50 && isDirect == false && isDirect != true',
      ),
    ).toMatchObject({
      op: 'and',
    })
    expect(parseFilterExpression('principal.level == 10')).toEqual({
      op: 'eq',
      field: FilterField.USER_LEVEL,
      value: 10,
    })

    // DSL parser syntax & unknown-field error paths
    const badDslInputs = [
      '',
      "platform == 'unterminated",
      "platform == 'onebot' extra",
      'platform ==',
      "(platform == 'onebot'",
      '123 == 1',
      "guild_id == '1'",
      'platform 123',
      'principal.level ! 10',
      'guildId is bad',
      'guildId not bad',
      'text contains 123',
      "text bogusop 'abc'",
      'platform == [',
      "principal.level > 'abc'",
      'guildId in 123',
      'guildId in []',
      'guildId in [true]',
      "guildId in ['a' 'b']",
    ]
    for (const badExpr of badDslInputs) {
      expect(
        () => parseFilterExpression(badExpr),
        `expected syntax/field error for: ${badExpr}`,
      ).toThrow(ElysiaError)
    }
  })

  it('covers regex-guard escapes, character classes, quantifiers, and invalid syntax rejections', () => {
    // Valid escapes, word boundaries, char-class escapes, lazy quantifiers
    expect(validateLinearRegex('^\\b[\\n\\r\\t\\f\\v\\0\\x41\\u0042\\u{43}]+?\\B$').isSafe).toBe(
      true,
    )
    expect(validateLinearRegex('^[\\w\\d\\s-]+$').isSafe).toBe(true)
    expect(validateLinearRegex('^(?<name>[a-z]{2,4})$').isSafe).toBe(true)

    // Invalid regex syntax & safety errors
    const invalidPatterns = [
      '*abc',
      '+abc',
      '?abc',
      '{1,2}abc',
      `${'('.repeat(20)}a${')'.repeat(20)}`,
      '(abc',
      '(?<unclosed',
      '(?P<py>a)',
      'abc\\',
      '\\xZZ',
      '\\u{123',
      '\\u{ZZZZ}',
      '[abc',
      '[a-\\d]',
      '[a\\',
      'a{}',
      'a{1,2',
      'a{5,2}',
    ]
    for (const pattern of invalidPatterns) {
      expect(validateLinearRegex(pattern).isSafe, `expected rejected: ${pattern}`).toBe(false)
    }
    expect(validateLinearRegex('^ok$', 'g' as never).isSafe).toBe(false)
  })

  it('covers FilterService compile/evaluate/validate, query filters, wildcard rules, and dryRunPlugin paths', async () => {
    const { kernel, filters } = await setupFilterService()

    const compiled = filters.compile({ op: 'eq', field: FilterField.PLATFORM, value: 'onebot' })
    expect(filters.evaluate(compiled, { platform: 'onebot' })).toBe(true)
    expect(filters.validate({ op: 'eq', field: FilterField.PLATFORM, value: 'onebot' }).valid).toBe(
      true,
    )

    // Wildcard plugin ('*') deny blocks every plugin and surfaces in dryRunPlugin
    await filters.setChannelRule({
      scopeType: RuleScopeType.PLATFORM,
      scopeId: 'discord',
      pluginId: '*',
      enabled: false,
      updatedBy: 'admin',
    })
    expect(filters.matchesContext(kernel.root, { platform: 'discord' })).toBe(false)

    const dryGlobalDeny = await filters.dryRunPlugin('plugin-x', null, { platform: 'discord' })
    expect(dryGlobalDeny.matched).toBe(false)
    expect(dryGlobalDeny.matchedDynamicRule?.pluginId).toBe('*')

    // Static filter mismatch short-circuits dryRunPlugin
    const dryStaticBlock = await filters.dryRunPlugin(
      'plugin-x',
      { op: 'eq', field: FilterField.PLATFORM, value: 'telegram' },
      { platform: 'onebot' },
    )
    expect(dryStaticBlock.matched).toBe(false)
    expect(dryStaticBlock.reason).toContain('static')

    // Allowed default path (no blocking rules) and predicate-based dynamic rule in dryRunPlugin
    const dryDefaultAllow = await filters.dryRunPlugin('plugin-x', null, { platform: 'onebot' })
    expect(dryDefaultAllow.matched).toBe(true)

    await filters.setChannelRule({
      scopeType: RuleScopeType.GLOBAL,
      scopeId: '*',
      pluginId: 'plugin-x',
      enabled: true,
      updatedBy: 'admin',
    })
    const dryRuleAllow = await filters.dryRunPlugin('plugin-x', null, { platform: 'onebot' })
    expect(dryRuleAllow.matched).toBe(true)
    expect(dryRuleAllow.matchedDynamicRule?.scopeType).toBe(RuleScopeType.GLOBAL)

    await filters.setChannelRule({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'onebot:ch_pred',
      pluginId: 'plugin-x',
      enabled: true,
      filter: { op: 'gte', field: FilterField.USER_LEVEL, value: 50 },
      updatedBy: 'admin',
    })
    expect(
      (
        await filters.dryRunPlugin('plugin-x', null, {
          platform: 'onebot',
          channelId: 'ch_pred',
          principal: { level: 10 },
        })
      ).matched,
    ).toBe(false)
    expect(
      (
        await filters.dryRunPlugin('plugin-x', null, {
          platform: 'onebot',
          channelId: 'ch_pred',
          principal: { level: 50 },
        })
      ).matched,
    ).toBe(true)

    // listChannelRules query filtering by scopeType and scopeId
    const byScope = await filters.listChannelRules({
      scopeType: RuleScopeType.CHANNEL,
      scopeId: 'onebot:ch_pred',
    })
    expect(byScope).toHaveLength(1)
    expect(byScope[0]?.pluginId).toBe('plugin-x')
  })

  it('derives cross-platform FilterScene values and evaluates scene predicates automatically', () => {
    expect(deriveFilterScene({ scene: 'custom-room', platform: 'discord' })).toBe('custom-room')
    expect(deriveFilterScene({ platform: 'webui', isDirect: true })).toBe(FilterScene.WEBUI)
    expect(deriveFilterScene({ platform: 'bililive', channelId: '21452505' })).toBe(
      FilterScene.LIVE,
    )
    expect(deriveFilterScene({ platform: 'telegram', isDirect: true })).toBe(FilterScene.DIRECT)
    expect(
      deriveFilterScene({
        platform: 'discord',
        guildId: '90001',
        channelId: '90002',
        threadId: '90003',
      }),
    ).toBe(FilterScene.THREAD)
    expect(deriveFilterScene({ platform: 'discord', guildId: '90001', channelId: '90002' })).toBe(
      FilterScene.CHANNEL,
    )
    expect(deriveFilterScene({ platform: 'onebot', guildId: '10086', channelId: '10086' })).toBe(
      FilterScene.GROUP,
    )

    const compiled = compileFilterAst({
      op: 'in',
      field: FilterField.SCENE,
      values: [FilterScene.CHANNEL, FilterScene.LIVE],
    })
    expect(
      evaluateFilter(compiled, { platform: 'discord', guildId: '90001', channelId: '90002' }),
    ).toBe(true)
    expect(evaluateFilter(compiled, { platform: 'bililive', channelId: '21452505' })).toBe(true)
    expect(
      evaluateFilter(compiled, { platform: 'onebot', guildId: '10086', channelId: '10086' }),
    ).toBe(false)
    expect(evaluateFilter(compiled, { platform: 'webui', isDirect: true })).toBe(false)
    const explained = explainFilter(compiled, { platform: 'telegram', isDirect: true })
    expect(explained.matched).toBe(false)
    expect(explained.actualValue).toBe(FilterScene.DIRECT)
  })
})
