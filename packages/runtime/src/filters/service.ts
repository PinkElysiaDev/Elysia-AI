import { randomUUID } from 'node:crypto'
import {
  CacheInvalidationEntity,
  type ChannelRulesTable,
  type IntBool,
  ScopeType,
} from '@elysia-ai/database'
import {
  type Context,
  ElysiaError,
  ErrorDomain,
  type FilterScopeProvider,
  Service,
} from '@elysia-ai/kernel'
import { validateScopedTarget } from '../shared/scope-id.ts'
import {
  type CompiledFilter,
  type CompileFilterOptions,
  compileFilterAst,
  evaluateFilter,
  explainFilter,
  type FilterAst,
  FilterErrorCode,
  type FilterEvalInput,
  type FilterExplainNode,
  type FilterValidationResult,
  parseFilterExpression,
  validateFilterAst,
} from './ast.ts'

const FILTERS_SERVICE_KEY = 'filters' as const
const FILTERS_LOGGER_SCOPE = 'filters'
const FILTERS_EFFECT_LABEL = 'filters:channel-rules-cache'
const WILDCARD_KEY = '*'
const DEFAULT_EMPTY_FILTER_SENTINEL = '{"op":"and","children":[]}'
const LEGACY_ALL_FILTER_SENTINEL = '{"op":"all","children":[]}'
const HTTP_STATUS_BAD_REQUEST = 400
/** Symbol storing compiled static filter scopes and `entry.id` attribution on a Cordis Context. */
export const FILTER_SCOPE_SYMBOL: symbol = Symbol.for('elysia.runtime.filterScope')

/** Four hierarchical scope tiers supported by `channel_rules` (ordered broadest to narrowest). */
export const RuleScopeType = ScopeType

/** Union of valid {@link RuleScopeType} values (`global`, `platform`, `guild`, `channel`). */
export type RuleScopeType = ScopeType

/** Materialized dynamic rule row owned by `ctx.filters` in `channel_rules`. */
export interface ChannelRuleRecord {
  readonly id: string
  readonly scopeType: RuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  /** `null` when the rule toggles plugin activation without an extra Filter AST predicate. */
  readonly filter: FilterAst | null
  readonly updatedBy: string
  readonly updatedAt: number
}

/** Input payload accepted by {@link FilterService.setChannelRule}. */
export interface SetChannelRuleInput {
  readonly scopeType: RuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  readonly filter?: FilterAst | null
  readonly updatedBy: string
}

/** Optional query filters accepted by {@link FilterService.listChannelRules}. */
export interface ListChannelRulesQuery {
  readonly scopeType?: RuleScopeType
  readonly scopeId?: string
  readonly pluginId?: string
}

/** Full combined static + dynamic dry-run verdict returned by {@link FilterService.dryRunPlugin}. */
export interface PluginDryRunResult {
  readonly matched: boolean
  readonly staticExplain: FilterExplainNode | null
  readonly matchedDynamicRule: ChannelRuleRecord | null
  readonly dynamicExplain: FilterExplainNode | null
  readonly reason: string
}

/** Optional guardrail overrides passed when mounting {@link FilterServiceImpl}. */
export interface FilterServiceOptions extends CompileFilterOptions {}

/** Authoritative contract for the `ctx.filters` L2 runtime filtering service. */
export interface FilterService extends Service, FilterScopeProvider {
  /** Parse a compact DSL expression into a {@link FilterAst}. */
  parse(expr: string): FilterAst
  /** Validate and precompile a {@link FilterAst} into an O(1) evaluator. */
  compile(ast: FilterAst): CompiledFilter
  /** Execute a {@link CompiledFilter} against a runtime input snapshot. */
  evaluate(compiled: CompiledFilter, input: FilterEvalInput): boolean
  /** Produce a node-by-node explain tree with short-circuit annotations. */
  explain(astOrCompiled: FilterAst | CompiledFilter, input: FilterEvalInput): FilterExplainNode
  /** Validate untrusted AST input without throwing. */
  validate(raw: unknown): FilterValidationResult
  /** Bind a static Filter AST or DSL expression to a derived child Cordis {@link Context}. */
  scope(parentCtx: Context, astOrExpr: unknown, pluginId?: string): Context
  /** Synchronously evaluate static `entry.filter` + four-tier dynamic `channel_rules`. */
  matchesContext(targetCtx: Context, input: FilterEvalInput): boolean
  /** Upsert a dynamic rule in `channel_rules` and atomically refresh the in-memory cache. */
  setChannelRule(input: SetChannelRuleInput): Promise<ChannelRuleRecord>
  /** Delete a dynamic rule from `channel_rules` and evict it from the in-memory cache. */
  deleteChannelRule(scopeType: RuleScopeType, scopeId: string, pluginId: string): Promise<boolean>
  /** Query persisted `channel_rules` rows with optional scope/plugin filters. */
  listChannelRules(query?: ListChannelRulesQuery): Promise<readonly ChannelRuleRecord[]>
  /** Simulate static + dynamic rule evaluation for a plugin and return full explain diagnostics. */
  dryRunPlugin(
    pluginId: string,
    staticAst: FilterAst | null,
    input: FilterEvalInput,
  ): Promise<PluginDryRunResult>
}

interface ContextFilterScope {
  readonly filters: readonly CompiledFilter[]
  readonly pluginId?: string
}

interface CompiledDynamicRule {
  readonly record: ChannelRuleRecord
  readonly compiled: CompiledFilter | null
}

interface DynamicEvaluationOutcome {
  readonly isMatched: boolean
  readonly matchedRule: ChannelRuleRecord | null
  readonly explain: FilterExplainNode | null
  readonly reason: string
}

interface RuntimeFiltersConfigExtension {
  readonly filters?: CompileFilterOptions
}

type ChannelRuleDbRow = {
  readonly id: string
  readonly scope_type: ChannelRulesTable['scope_type']
  readonly scope_id: string
  readonly plugin_id: string
  readonly enabled: IntBool
  readonly filter_json: string
  readonly updated_by: string
  readonly updated_at: number
}

function buildScopeCacheKey(scopeType: RuleScopeType, scopeId: string): string {
  return `${scopeType}:${scopeId}`
}

function isSentinelNoOpFilterJson(filterJson: string): boolean {
  const normalized = filterJson.replace(/\s+/g, '')
  return normalized === DEFAULT_EMPTY_FILTER_SENTINEL || normalized === LEGACY_ALL_FILTER_SENTINEL
}

function readContextFilterScope(targetCtx: Context): ContextFilterScope | undefined {
  return (targetCtx as unknown as Record<symbol, unknown>)[FILTER_SCOPE_SYMBOL] as
    | ContextFilterScope
    | undefined
}

/**
 * Return `true` when `targetCtx` (or any prototype ancestor) carries filter scope metadata.
 *
 * @param targetCtx - Candidate Cordis {@link Context}.
 * @returns `true` if `FILTER_SCOPE_SYMBOL` metadata is attached.
 */
export function hasContextFilterScope(targetCtx: Context): boolean {
  return readContextFilterScope(targetCtx) !== undefined
}

/**
 * Return the `entry.id` / `pluginId` explicitly attributed onto `targetCtx` via `ctx.filters.scope`.
 *
 * @param targetCtx - Candidate Cordis {@link Context}.
 * @returns Attributed plugin/entry ID, or `undefined` if unscoped.
 */
export function getScopedPluginId(targetCtx: Context): string | undefined {
  return readContextFilterScope(targetCtx)?.pluginId
}

/**
 * Evaluate `ctx.filters.matchesContext(targetCtx, input)` with strict Fail-Closed semantics.
 *
 * Returns `false` whenever `ctx.filters` is offline or unavailable on `targetCtx` instead of
 * silently failing open.
 *
 * @param targetCtx - Target listener or middleware owner {@link Context}.
 * @param input - Runtime filter evaluation snapshot.
 * @returns `true` only when `ctx.filters` is active and permits the context.
 */
export function matchesContextFailClosed(targetCtx: Context, input: FilterEvalInput): boolean {
  const filters = targetCtx.get(FILTERS_SERVICE_KEY, true) as FilterService | undefined
  if (filters === undefined) return false
  return filters.matchesContext(targetCtx, input)
}

function buildCandidateScopeKeys(input: FilterEvalInput): readonly string[] {
  const keys: string[] = []
  const platform = input.platform
  if (typeof platform === 'string' && platform.length > 0) {
    if (typeof input.channelId === 'string' && input.channelId.length > 0) {
      keys.push(buildScopeCacheKey(RuleScopeType.CHANNEL, `${platform}:${input.channelId}`))
    }
    if (typeof input.guildId === 'string' && input.guildId.length > 0) {
      keys.push(buildScopeCacheKey(RuleScopeType.GUILD, `${platform}:${input.guildId}`))
    }
    keys.push(buildScopeCacheKey(RuleScopeType.PLATFORM, platform))
  }
  keys.push(buildScopeCacheKey(RuleScopeType.GLOBAL, WILDCARD_KEY))
  return keys
}

function createDryRunResult(
  matched: boolean,
  staticExplain: FilterExplainNode | null,
  matchedDynamicRule: ChannelRuleRecord | null,
  dynamicExplain: FilterExplainNode | null,
  reason: string,
): PluginDryRunResult {
  return { matched, staticExplain, matchedDynamicRule, dynamicExplain, reason }
}

function createDryRunFromDynamic(
  staticExplain: FilterExplainNode | null,
  outcome: DynamicEvaluationOutcome,
): PluginDryRunResult {
  return createDryRunResult(
    outcome.isMatched,
    staticExplain,
    outcome.matchedRule,
    outcome.explain,
    outcome.reason,
  )
}

function assertValidRuleScope(scopeType: RuleScopeType, scopeId: string, pluginId: string): void {
  const scopeError = validateScopedTarget(scopeType, scopeId)
  if (scopeError !== null) {
    throw new ElysiaError({
      code: FilterErrorCode.SYNTAX_ERROR,
      domain: ErrorDomain.FILTER,
      message: scopeError,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { scopeType, scopeId },
    })
  }
  if (pluginId.trim().length === 0) {
    throw new ElysiaError({
      code: FilterErrorCode.SYNTAX_ERROR,
      domain: ErrorDomain.FILTER,
      message: 'channel_rules pluginId must be a non-empty string',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { scopeType, scopeId, pluginId },
    })
  }
}

/**
 * Core L2 Filter Engine service (`ctx.filters`), sole writer of `channel_rules`.
 *
 * Combines compile-time validated static `entry.filter` scopes with four-tier dynamic
 * `channel_rules` (`channel > guild > platform > global`) cached in memory so
 * {@link matchesContext} executes synchronously with zero database I/O.
 */
export class FilterServiceImpl extends Service implements FilterService {
  /** Authoritative Cordis service key registered on `ctx.filters`. */
  static readonly provide = FILTERS_SERVICE_KEY
  /** Strong dependencies ensuring `ctx.config` and `ctx.db` are active before initialization. */
  static readonly inject = ['config', 'db'] as const

  private readonly options: FilterServiceOptions
  private readonly rulesByPlugin = new Map<string, Map<string, CompiledDynamicRule>>()

  /**
   * Construct a {@link FilterServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context providing `config` and `db`.
   * @param options - Optional compile guardrail defaults.
   */
  constructor(ctx: Context, options?: FilterServiceOptions) {
    super(ctx, FilterServiceImpl.provide)
    this.options = options ?? {}
  }

  /**
   * Warm the in-memory `channel_rules` cache and subscribe to cross-instance invalidations.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(async () => {
      await this.reloadRulesCache()

      const unsubscribe = this.ctx.db.invalidation.subscribe((message) => {
        this.handleChannelRulesInvalidation(message)
      })

      return () => {
        unsubscribe()
        this.rulesByPlugin.clear()
      }
    }, FILTERS_EFFECT_LABEL)
  }

  private handleChannelRulesInvalidation(message: {
    readonly entity: string
    readonly originId: string
  }): void {
    if (
      message.entity !== CacheInvalidationEntity.CHANNEL_RULES ||
      message.originId === this.ctx.db.invalidation.originId
    ) {
      return
    }
    void this.reloadRulesCache().catch((error: unknown) => {
      this.ctx
        .logger(FILTERS_LOGGER_SCOPE)
        .error({ err: error }, 'failed to reload channel_rules cache after invalidation')
    })
  }

  /** @inheritdoc */
  parse(expr: string): FilterAst {
    return parseFilterExpression(expr)
  }

  /** @inheritdoc */
  compile(ast: FilterAst): CompiledFilter {
    return compileFilterAst(ast, this.resolveCompileOptions())
  }

  /** @inheritdoc */
  evaluate(compiled: CompiledFilter, input: FilterEvalInput): boolean {
    return evaluateFilter(compiled, input)
  }

  /** @inheritdoc */
  explain(astOrCompiled: FilterAst | CompiledFilter, input: FilterEvalInput): FilterExplainNode {
    return explainFilter(astOrCompiled, input, this.resolveCompileOptions())
  }

  /** @inheritdoc */
  validate(raw: unknown): FilterValidationResult {
    return validateFilterAst(raw, this.resolveCompileOptions())
  }

  /** @inheritdoc */
  scope(parentCtx: Context, astOrExpr: unknown, pluginId?: string): Context {
    const inherited = readContextFilterScope(parentCtx)
    const inheritedFilters = inherited?.filters ?? []
    const nextFilters =
      astOrExpr === undefined || astOrExpr === null
        ? inheritedFilters
        : Object.freeze([
            ...inheritedFilters,
            compileFilterAst(
              typeof astOrExpr === 'string' ? this.parse(astOrExpr) : astOrExpr,
              this.resolveCompileOptions(),
            ),
          ])
    const normalizedPluginId =
      typeof pluginId === 'string' && pluginId.trim().length > 0 ? pluginId.trim() : undefined
    const nextScope: ContextFilterScope = Object.freeze({
      filters: nextFilters,
      pluginId: normalizedPluginId ?? inherited?.pluginId,
    })
    return parentCtx.extend({ [FILTER_SCOPE_SYMBOL]: nextScope }) as unknown as Context
  }

  /** @inheritdoc */
  matchesContext(targetCtx: Context, input: FilterEvalInput): boolean {
    const scopeMeta = readContextFilterScope(targetCtx)
    if (scopeMeta !== undefined) {
      for (const staticFilter of scopeMeta.filters) {
        if (!staticFilter.evaluate(input)) return false
      }
    }

    const scopeKeys = buildCandidateScopeKeys(input)
    if (!this.matchesDynamicPlugin(WILDCARD_KEY, scopeKeys, input)) {
      return false
    }

    const pluginId = scopeMeta?.pluginId ?? targetCtx.fiber.name
    if (typeof pluginId === 'string' && pluginId.length > 0 && pluginId !== WILDCARD_KEY) {
      return this.matchesDynamicPlugin(pluginId, scopeKeys, input)
    }

    return true
  }

  /** @inheritdoc */
  async setChannelRule(input: SetChannelRuleInput): Promise<ChannelRuleRecord> {
    assertValidRuleScope(input.scopeType, input.scopeId, input.pluginId)
    const compiled =
      input.filter !== undefined && input.filter !== null
        ? compileFilterAst(input.filter, this.resolveCompileOptions())
        : null
    const filterAst = compiled?.ast ?? null
    const filterJson =
      filterAst !== null ? JSON.stringify(filterAst) : DEFAULT_EMPTY_FILTER_SENTINEL
    const updatedAt = Date.now()
    const ruleId = await this.upsertChannelRuleRow(input, filterJson, updatedAt)

    const record: ChannelRuleRecord = Object.freeze({
      id: ruleId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      pluginId: input.pluginId,
      enabled: input.enabled,
      filter: filterAst,
      updatedBy: input.updatedBy,
      updatedAt,
    })
    this.storeCompiledRule({ record, compiled })
    await this.publishRulesInvalidation(input.pluginId, updatedAt)
    return record
  }

  /** @inheritdoc */
  async deleteChannelRule(
    scopeType: RuleScopeType,
    scopeId: string,
    pluginId: string,
  ): Promise<boolean> {
    const deleteResult = await this.ctx.db.transaction(async (trx) => {
      return trx
        .deleteFrom('channel_rules')
        .where('scope_type', '=', scopeType)
        .where('scope_id', '=', scopeId)
        .where('plugin_id', '=', pluginId)
        .executeTakeFirst()
    })
    const isDeleted = Number(deleteResult.numDeletedRows) > 0
    if (!isDeleted) return false

    const pluginBucket = this.rulesByPlugin.get(pluginId)
    if (pluginBucket !== undefined) {
      pluginBucket.delete(buildScopeCacheKey(scopeType, scopeId))
      if (pluginBucket.size === 0) this.rulesByPlugin.delete(pluginId)
    }
    await this.publishRulesInvalidation(pluginId, Date.now())
    return true
  }

  /** @inheritdoc */
  async listChannelRules(query?: ListChannelRulesQuery): Promise<readonly ChannelRuleRecord[]> {
    let builder = this.ctx.db.kysely.selectFrom('channel_rules').selectAll()
    if (query?.scopeType !== undefined) {
      builder = builder.where('scope_type', '=', query.scopeType)
    }
    if (query?.scopeId !== undefined) {
      builder = builder.where('scope_id', '=', query.scopeId)
    }
    if (query?.pluginId !== undefined) {
      builder = builder.where('plugin_id', '=', query.pluginId)
    }
    const rows = await builder.orderBy('updated_at', 'desc').execute()
    return rows.map((row) => this.compileRuleRow(row).record)
  }

  /** @inheritdoc */
  async dryRunPlugin(
    pluginId: string,
    staticAst: FilterAst | null,
    input: FilterEvalInput,
  ): Promise<PluginDryRunResult> {
    const staticExplain = staticAst !== null ? this.explain(staticAst, input) : null
    if (staticExplain !== null && !staticExplain.matched) {
      return createDryRunResult(false, staticExplain, null, null, 'Blocked by static entry.filter')
    }

    const scopeKeys = buildCandidateScopeKeys(input)
    const globalOutcome = this.explainDynamicPlugin(WILDCARD_KEY, scopeKeys, input)
    if (!globalOutcome.isMatched) {
      return createDryRunFromDynamic(staticExplain, globalOutcome)
    }

    if (pluginId !== WILDCARD_KEY) {
      const pluginOutcome = this.explainDynamicPlugin(pluginId, scopeKeys, input)
      if (!pluginOutcome.isMatched || pluginOutcome.matchedRule !== null) {
        return createDryRunFromDynamic(staticExplain, pluginOutcome)
      }
    }

    return createDryRunResult(
      true,
      staticExplain,
      globalOutcome.matchedRule,
      globalOutcome.explain,
      globalOutcome.matchedRule !== null ? globalOutcome.reason : 'Allowed (no blocking rules)',
    )
  }

  private async upsertChannelRuleRow(
    input: SetChannelRuleInput,
    filterJson: string,
    updatedAt: number,
  ): Promise<string> {
    const enabledInt: IntBool = input.enabled ? 1 : 0
    return this.ctx.db.transaction(async (trx) => {
      const existing = await trx
        .selectFrom('channel_rules')
        .select('id')
        .where('scope_type', '=', input.scopeType)
        .where('scope_id', '=', input.scopeId)
        .where('plugin_id', '=', input.pluginId)
        .executeTakeFirst()

      if (existing !== undefined) {
        await trx
          .updateTable('channel_rules')
          .set({
            enabled: enabledInt,
            filter_json: filterJson,
            updated_by: input.updatedBy,
            updated_at: updatedAt,
          })
          .where('id', '=', existing.id)
          .execute()
        return existing.id
      }

      const generatedId = randomUUID()
      await trx
        .insertInto('channel_rules')
        .values({
          id: generatedId,
          scope_type: input.scopeType,
          scope_id: input.scopeId,
          plugin_id: input.pluginId,
          enabled: enabledInt,
          filter_json: filterJson,
          updated_by: input.updatedBy,
          updated_at: updatedAt,
        })
        .execute()
      return generatedId
    })
  }

  private resolveCompileOptions(): CompileFilterOptions {
    const runtimeConfig = this.ctx.config.getSnapshot().data
      .runtime as unknown as RuntimeFiltersConfigExtension
    const configured = runtimeConfig.filters
    return {
      allowRegex: configured?.allowRegex ?? this.options.allowRegex,
      maxDepth: configured?.maxDepth ?? this.options.maxDepth,
      maxNodes: configured?.maxNodes ?? this.options.maxNodes,
      maxSetSize: configured?.maxSetSize ?? this.options.maxSetSize,
      maxRegexInputLength: configured?.maxRegexInputLength ?? this.options.maxRegexInputLength,
    }
  }

  private lookupMostSpecificRule(
    pluginId: string,
    scopeKeys: readonly string[],
  ): CompiledDynamicRule | null {
    const pluginBucket = this.rulesByPlugin.get(pluginId)
    if (pluginBucket === undefined) return null
    for (const scopeKey of scopeKeys) {
      const matched = pluginBucket.get(scopeKey)
      if (matched !== undefined) return matched
    }
    return null
  }

  private matchesDynamicPlugin(
    pluginId: string,
    scopeKeys: readonly string[],
    input: FilterEvalInput,
  ): boolean {
    const rule = this.lookupMostSpecificRule(pluginId, scopeKeys)
    if (rule === null) return true
    if (!rule.record.enabled) return false
    if (rule.compiled === null) return true
    return rule.compiled.evaluate(input)
  }

  private explainDynamicPlugin(
    pluginId: string,
    scopeKeys: readonly string[],
    input: FilterEvalInput,
  ): DynamicEvaluationOutcome {
    const rule = this.lookupMostSpecificRule(pluginId, scopeKeys)
    if (rule === null) {
      return {
        isMatched: true,
        matchedRule: null,
        explain: null,
        reason: 'No dynamic rule matched',
      }
    }
    if (!rule.record.enabled) {
      return {
        isMatched: false,
        matchedRule: rule.record,
        explain: null,
        reason: `Blocked by disabled dynamic rule "${rule.record.id}" (${rule.record.scopeType}:${rule.record.scopeId})`,
      }
    }
    if (rule.compiled === null) {
      return {
        isMatched: true,
        matchedRule: rule.record,
        explain: null,
        reason: `Allowed by dynamic rule "${rule.record.id}" (${rule.record.scopeType}:${rule.record.scopeId})`,
      }
    }
    const explained = rule.compiled.explain(input)
    return {
      isMatched: explained.matched,
      matchedRule: rule.record,
      explain: explained,
      reason: explained.matched
        ? `Allowed by dynamic rule "${rule.record.id}" predicate`
        : `Blocked by dynamic rule "${rule.record.id}" predicate`,
    }
  }

  private storeCompiledRule(entry: CompiledDynamicRule): void {
    let bucket = this.rulesByPlugin.get(entry.record.pluginId)
    if (bucket === undefined) {
      bucket = new Map<string, CompiledDynamicRule>()
      this.rulesByPlugin.set(entry.record.pluginId, bucket)
    }
    bucket.set(buildScopeCacheKey(entry.record.scopeType, entry.record.scopeId), entry)
  }

  private async reloadRulesCache(): Promise<void> {
    const rows = await this.ctx.db.kysely.selectFrom('channel_rules').selectAll().execute()
    const nextCache = new Map<string, Map<string, CompiledDynamicRule>>()
    for (const row of rows) {
      const scopeError = validateScopedTarget(row.scope_type, row.scope_id)
      if (scopeError !== null) {
        this.ctx.logger(FILTERS_LOGGER_SCOPE).warn(
          {
            ruleId: row.id,
            pluginId: row.plugin_id,
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            reason: scopeError,
          },
          'legacy channel_rules row uses non-conforming scope_id and will not match live events; update scope_id to <platform>:<id>',
        )
      }
      const compiledEntry = this.compileRuleRow(row)
      let bucket = nextCache.get(compiledEntry.record.pluginId)
      if (bucket === undefined) {
        bucket = new Map<string, CompiledDynamicRule>()
        nextCache.set(compiledEntry.record.pluginId, bucket)
      }
      bucket.set(
        buildScopeCacheKey(compiledEntry.record.scopeType, compiledEntry.record.scopeId),
        compiledEntry,
      )
    }
    this.rulesByPlugin.clear()
    for (const [pluginId, bucket] of nextCache) {
      this.rulesByPlugin.set(pluginId, bucket)
    }
  }

  private compileRuleRow(row: ChannelRuleDbRow): CompiledDynamicRule {
    const baseRecord = {
      id: row.id,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      pluginId: row.plugin_id,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    }
    if (isSentinelNoOpFilterJson(row.filter_json)) {
      return {
        record: Object.freeze({ ...baseRecord, enabled: row.enabled === 1, filter: null }),
        compiled: null,
      }
    }

    try {
      const parsedJson: unknown = JSON.parse(row.filter_json)
      const compiled = compileFilterAst(parsedJson, this.resolveCompileOptions())
      return {
        record: Object.freeze({ ...baseRecord, enabled: row.enabled === 1, filter: compiled.ast }),
        compiled,
      }
    } catch (error: unknown) {
      // Fail-Closed: corrupt persisted filter_json disables only this scoped rule.
      this.ctx
        .logger(FILTERS_LOGGER_SCOPE)
        .error(
          { err: error, ruleId: row.id, pluginId: row.plugin_id, scopeId: row.scope_id },
          'corrupt channel_rules filter_json downgraded to fail-closed disabled state',
        )
      return {
        record: Object.freeze({ ...baseRecord, enabled: false, filter: null }),
        compiled: null,
      }
    }
  }

  private async publishRulesInvalidation(pluginId: string, timestamp: number): Promise<void> {
    await this.ctx.db.invalidation.publish({
      entity: CacheInvalidationEntity.CHANNEL_RULES,
      key: pluginId,
      originId: this.ctx.db.invalidation.originId,
      timestamp,
    })
  }
}
