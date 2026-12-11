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
  evaluateFilter,
  explainFilter,
  type FilterAst,
  FilterErrorCode,
  FilterField,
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
      approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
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
})
