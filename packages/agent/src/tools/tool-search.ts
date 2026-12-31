import { EventSurface } from '@elysia-ai/database'
import { type Context, type Disposable, isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import { ContentBlockType, type LlmToolDefinition } from '../llm/types.ts'
import { type AgentEventRecord, AgentEventType } from '../session/types.ts'
import type { ToolRegistry } from './registry.ts'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolEntryMetadata,
  type ToolExecutionResult,
  type ToolFilterContext,
  ToolRiskLevel,
} from './types.ts'

/** Canonical registered name of the built-in deferred-tool discovery meta-tool. */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search' as const

/** Default maximum number of deferred tools returned and unlocked per search call. */
export const DEFAULT_TOOL_SEARCH_LIMIT = 8

/** Maximum allowed `limit` parameter accepted by `tool_search`. */
export const MAX_TOOL_SEARCH_LIMIT = 20

/** Default upper bound on simultaneously activated deferred tools per session. */
export const DEFAULT_MAX_ACTIVATED_PER_SESSION = 50

/** Soft recommended ceiling for eager (always-sent) tool schemas per doc 433. */
export const DEFAULT_EAGER_TOOL_SOFT_LIMIT = 15

/** Default character ceiling for compact deferred tool catalog summaries. */
export const DEFAULT_CATALOG_SUMMARY_MAX_CHARS = 2_000

const MIN_POSITIVE_INT = 1
const MAX_QUERY_LENGTH = 256
const MAX_TAG_FILTER_COUNT = 10
const TOKEN_SPLIT_PATTERN = /[\s_.:/-]+/
const CATALOG_TRUNCATION_SUFFIX = '\n...[catalog truncated; call tool_search to discover more]'
const UNCATEGORIZED_TAG_LABEL = 'general'

const SCORE_EXACT_NAME_MATCH = 100
const SCORE_NAME_PREFIX_MATCH = 60
const SCORE_NAME_SUBSTRING_MATCH = 40
const SCORE_TAG_EXACT_MATCH = 35
const SCORE_TAG_SUBSTRING_MATCH = 20
const SCORE_TOKEN_IN_NAME = 25
const SCORE_TOKEN_IN_TAG = 20
const SCORE_TOKEN_IN_DESCRIPTION = 10
const SCORE_ALL_TOKENS_BONUS = 25

const TOOL_SEARCH_DESCRIPTION =
  'Search deferred tools by keywords or tags and unlock their full JSON Schemas in the current session for subsequent steps.'

const TOOL_SEARCH_TAGS = ['meta', 'discovery'] as const

const ToolSearchLimitsSchema = z.object({
  defaultLimit: z
    .number()
    .int()
    .min(MIN_POSITIVE_INT)
    .max(MAX_TOOL_SEARCH_LIMIT)
    .default(DEFAULT_TOOL_SEARCH_LIMIT),
  maxActivatedPerSession: z
    .number()
    .int()
    .min(MIN_POSITIVE_INT)
    .default(DEFAULT_MAX_ACTIVATED_PER_SESSION),
  eagerToolSoftLimit: z.number().int().min(MIN_POSITIVE_INT).default(DEFAULT_EAGER_TOOL_SOFT_LIMIT),
})

/**
 * Zod v4 input schema validated by the built-in `tool_search` meta-tool.
 */
export const ToolSearchInputSchema = z
  .object({
    query: z.string().trim().min(MIN_POSITIVE_INT).max(MAX_QUERY_LENGTH),
    tags: z.array(z.string().trim().min(MIN_POSITIVE_INT)).max(MAX_TAG_FILTER_COUNT).optional(),
    limit: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_TOOL_SEARCH_LIMIT)
      .default(DEFAULT_TOOL_SEARCH_LIMIT),
  })
  .strict()

/** Parsed input type accepted by `tool_search`. */
export type ToolSearchInput = z.infer<typeof ToolSearchInputSchema>

/**
 * Configuration options for constructing a {@link ToolSearch} deferred loader.
 */
export interface ToolSearchOptions {
  /** Authoritative registry storing eager and deferred tool definitions. */
  readonly registry: ToolRegistry
  /** Default number of matches returned when `limit` is omitted (defaults to `8`). */
  readonly defaultLimit?: number
  /** Maximum number of deferred tools simultaneously active per session (defaults to `50`). */
  readonly maxActivatedPerSession?: number
  /** Soft eager-tool count ceiling used by {@link ToolSearch.hasExceededEagerSoftLimit}. */
  readonly eagerToolSoftLimit?: number
}

/**
 * Scored deferred tool hit returned by {@link ToolSearch.search}.
 */
export interface ToolSearchMatch {
  /** Exact registered tool name. */
  readonly name: string
  /** Tool description shown to the model. */
  readonly description: string
  /** Categorization tags attached to the tool. */
  readonly tags: readonly string[]
  /** Static risk classification of the tool. */
  readonly riskLevel: ToolRiskLevel
  /** Whether the tool performs zero external mutations. */
  readonly isReadOnly: boolean
  /** Deterministic relevance score used for ranking. */
  readonly score: number
}

/**
 * Outcome returned by {@link ToolSearch.searchAndActivate}.
 */
export interface ToolSearchActivationResult {
  /** Normalized search query. */
  readonly query: string
  /** Ranked deferred tool hits matched during this search. */
  readonly matches: readonly ToolSearchMatch[]
  /** Tool names newly unlocked into the session's active schema allowlist. */
  readonly newlyActivated: readonly string[]
  /** Tool names evicted from the session's active set to enforce the context budget cap. */
  readonly evicted: readonly string[]
  /** Total count of currently active deferred tools in the target session. */
  readonly totalActivatedInSession: number
}

function tokenizeSearchText(text: string): readonly string[] {
  const uniqueTokens = new Set<string>()
  for (const token of text.toLowerCase().split(TOKEN_SPLIT_PATTERN)) {
    if (token.length > 0) {
      uniqueTokens.add(token)
    }
  }
  return [...uniqueTokens]
}

function hasMatchingTags(
  toolTagsLower: readonly string[],
  requiredTagsLower: readonly string[],
): boolean {
  if (requiredTagsLower.length === 0) return true
  for (const required of requiredTagsLower) {
    const isMatched = toolTagsLower.some((tag) => tag === required || tag.includes(required))
    if (!isMatched) return false
  }
  return true
}

function scoreTokensAgainstMetadata(
  tokens: readonly string[],
  nameLower: string,
  descriptionLower: string,
  tagsLower: readonly string[],
): number {
  let tokenScore = 0
  let matchedTokenCount = 0

  for (const token of tokens) {
    let isTokenMatched = false
    if (nameLower.includes(token)) {
      tokenScore += SCORE_TOKEN_IN_NAME
      isTokenMatched = true
    }
    if (tagsLower.some((tag) => tag.includes(token))) {
      tokenScore += SCORE_TOKEN_IN_TAG
      isTokenMatched = true
    }
    if (descriptionLower.includes(token)) {
      tokenScore += SCORE_TOKEN_IN_DESCRIPTION
      isTokenMatched = true
    }
    if (isTokenMatched) matchedTokenCount += 1
  }

  if (tokens.length > 1 && matchedTokenCount === tokens.length) {
    tokenScore += SCORE_ALL_TOKENS_BONUS
  }
  return tokenScore
}

function scoreDeferredTool(
  metadata: ToolEntryMetadata,
  normalizedQuery: string,
  queryTokens: readonly string[],
  requiredTagsLower: readonly string[],
): number {
  const nameLower = metadata.name.toLowerCase()
  const descriptionLower = metadata.description.toLowerCase()
  const tagsLower = (metadata.tags ?? []).map((tag) => tag.toLowerCase())

  if (!hasMatchingTags(tagsLower, requiredTagsLower)) {
    return 0
  }

  let score = 0
  if (nameLower === normalizedQuery) {
    score += SCORE_EXACT_NAME_MATCH
  } else if (nameLower.startsWith(normalizedQuery)) {
    score += SCORE_NAME_PREFIX_MATCH
  } else if (nameLower.includes(normalizedQuery)) {
    score += SCORE_NAME_SUBSTRING_MATCH
  }

  for (const tag of tagsLower) {
    if (tag === normalizedQuery) {
      score += SCORE_TAG_EXACT_MATCH
    } else if (tag.includes(normalizedQuery)) {
      score += SCORE_TAG_SUBSTRING_MATCH
    }
  }

  return score + scoreTokensAgainstMetadata(queryTokens, nameLower, descriptionLower, tagsLower)
}

function formatActivationSummaryText(result: ToolSearchActivationResult): string {
  if (result.matches.length === 0) {
    return `No deferred tools matched query "${result.query}". Try broader keywords or different tags.`
  }

  const lines = [
    `Unlocked ${String(result.matches.length)} deferred tool(s) for query "${result.query}" (active deferred schemas in session: ${String(result.totalActivatedInSession)}):`,
  ]
  for (const match of result.matches) {
    const tagSuffix = match.tags.length > 0 ? ` [tags: ${match.tags.join(', ')}]` : ''
    lines.push(`- ${match.name} (${match.riskLevel}): ${match.description}${tagSuffix}`)
  }
  lines.push('Their full JSON Schemas are now available for tool calls in subsequent steps.')
  return lines.join('\n')
}

function ensureAscendingSeqOrder(events: readonly AgentEventRecord[]): readonly AgentEventRecord[] {
  for (let index = 1; index < events.length; index += 1) {
    const prev = events[index - 1]
    const curr = events[index]
    if (prev && curr && curr.seq < prev.seq) {
      return [...events].sort((left, right) => left.seq - right.seq)
    }
  }
  return events
}

function findLatestVisibleReplaceIndex(events: readonly AgentEventRecord[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index]
    if (candidate && candidate.surface === EventSurface.REPLACE) {
      return index
    }
  }
  return -1
}

function extractActivatedToolNamesFromEvent(event: AgentEventRecord): readonly string[] {
  if (
    event.type !== AgentEventType.TOOL_RESULT ||
    event.payload.toolName !== TOOL_SEARCH_TOOL_NAME ||
    event.payload.ok === false ||
    event.payload.isError === true ||
    !isPlainRecord(event.payload.metadata)
  ) {
    return []
  }
  const rawNames = event.payload.metadata.activatedTools
  if (!Array.isArray(rawNames)) return []
  return rawNames.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

/**
 * Deferred tool discovery and per-session schema activation manager (`ToolSearch`).
 *
 * Prevents LLM context window bloat when dozens or hundreds of plugin/MCP tools are registered:
 * only eager core tools (including `tool_search`) are sent on turn 1, and matching `deferred: true`
 * tools are unlocked incrementally per session when the model invokes `tool_search`.
 */
export class ToolSearch {
  private readonly registry: ToolRegistry
  private readonly defaultLimit: number
  private readonly maxActivatedPerSession: number
  private readonly eagerToolSoftLimit: number
  private readonly activatedBySession = new Map<string, Set<string>>()

  /**
   * Construct a {@link ToolSearch} bound to a {@link ToolRegistry}.
   *
   * @param options - Target registry and optional limit / cap configurations.
   */
  constructor(options: ToolSearchOptions) {
    this.registry = options.registry
    const limits = ToolSearchLimitsSchema.parse({
      defaultLimit: options.defaultLimit,
      maxActivatedPerSession: options.maxActivatedPerSession,
      eagerToolSoftLimit: options.eagerToolSoftLimit,
    })
    this.defaultLimit = limits.defaultLimit
    this.maxActivatedPerSession = limits.maxActivatedPerSession
    this.eagerToolSoftLimit = limits.eagerToolSoftLimit
  }

  /**
   * Search currently registered `deferred: true` tools without mutating session state.
   *
   * @param input - Keyword query, optional tag filter, and result limit.
   * @returns Ranked frozen list of {@link ToolSearchMatch} entries.
   */
  search(input: {
    readonly query: string
    readonly tags?: readonly string[]
    readonly limit?: number
  }): readonly ToolSearchMatch[] {
    const normalizedQuery = input.query.trim().toLowerCase()
    if (normalizedQuery.length === 0) return Object.freeze([])

    const queryTokens = tokenizeSearchText(normalizedQuery)
    const requiredTagsLower = (input.tags ?? [])
      .map((tag) => tag.trim().toLowerCase())
      .filter((tag) => tag.length > 0)
    const limit = Math.min(
      MAX_TOOL_SEARCH_LIMIT,
      Math.max(MIN_POSITIVE_INT, Math.trunc(input.limit ?? this.defaultLimit)),
    )

    const scored: ToolSearchMatch[] = []
    for (const metadata of this.registry.list({ includeDeferred: true })) {
      if (!metadata.deferred) continue
      const score = scoreDeferredTool(metadata, normalizedQuery, queryTokens, requiredTagsLower)
      if (score <= 0) continue
      scored.push(
        Object.freeze({
          name: metadata.name,
          description: metadata.description,
          tags: Object.freeze([...(metadata.tags ?? [])]),
          riskLevel: metadata.riskLevel,
          isReadOnly: metadata.readOnly,
          score,
        }),
      )
    }

    scored.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    return Object.freeze(scored.slice(0, limit))
  }

  /**
   * Search `deferred: true` tools and activate all matched tool schemas for `sessionId`.
   *
   * Enforces {@link maxActivatedPerSession} via oldest-first eviction so repeated searches
   * cannot grow the prompt schema payload without bound.
   *
   * @param sessionId - Target Agent session identifier.
   * @param input - Keyword query, optional tags filter, and limit.
   * @returns Frozen {@link ToolSearchActivationResult}.
   */
  searchAndActivate(
    sessionId: string,
    input: {
      readonly query: string
      readonly tags?: readonly string[]
      readonly limit?: number
    },
  ): ToolSearchActivationResult {
    const matches = this.search(input)
    const { newlyActivated, evicted, totalActivated } = this.activateToolsWithStats(
      sessionId,
      matches.map((match) => match.name),
    )
    return Object.freeze({
      query: input.query.trim(),
      matches,
      newlyActivated: Object.freeze(newlyActivated),
      evicted: Object.freeze(evicted),
      totalActivatedInSession: totalActivated,
    })
  }

  /**
   * Explicitly unlock specific registered deferred tools for `sessionId`.
   *
   * @param sessionId - Target Agent session identifier.
   * @param toolNames - Deferred tool names to activate.
   * @returns Frozen list of newly activated valid deferred tool names.
   */
  activateTools(sessionId: string, toolNames: readonly string[]): readonly string[] {
    return Object.freeze(this.activateToolsWithStats(sessionId, toolNames).newlyActivated)
  }

  /**
   * Return the active deferred tool allowlist for `sessionId`, pruned to currently registered tools.
   *
   * @param sessionId - Target Agent session identifier.
   * @returns Read-only set of activated deferred tool names.
   */
  getActivatedTools(sessionId: string): ReadonlySet<string> {
    const sessionSet = this.activatedBySession.get(sessionId)
    if (!sessionSet || sessionSet.size === 0) {
      return new Set<string>()
    }
    const liveNames = new Set<string>()
    for (const toolName of sessionSet) {
      if (this.registry.has(toolName)) {
        liveNames.add(toolName)
      }
    }
    return liveNames
  }

  /**
   * Project all tools visible to the LLM for `sessionId` (eager tools + activated deferred tools).
   *
   * @param sessionId - Target Agent session identifier.
   * @param filterContext - Optional turn scope context evaluated against tool owner filters.
   * @returns Frozen array of {@link LlmToolDefinition} objects with full JSON Schemas.
   */
  getVisibleDefinitions(
    sessionId: string,
    filterContext?: ToolFilterContext,
  ): readonly LlmToolDefinition[] {
    return this.registry.toLlmDefinitions({
      activatedToolNames: this.getActivatedTools(sessionId),
      filterContext,
    })
  }

  /**
   * List metadata for all tools visible to `sessionId` (eager tools + activated deferred tools).
   *
   * @param sessionId - Target Agent session identifier.
   * @param filterContext - Optional turn scope context evaluated against tool owner filters.
   * @returns Frozen array of {@link ToolEntryMetadata}.
   */
  getVisibleTools(
    sessionId: string,
    filterContext?: ToolFilterContext,
  ): readonly ToolEntryMetadata[] {
    return this.registry.list({
      activatedToolNames: this.getActivatedTools(sessionId),
      filterContext,
    })
  }

  /**
   * Replay and reconstruct a session's activated deferred tool set from persisted `agent_events`
   * after the latest visible `surface = 'replace'` compaction anchor (*Model-visible means logged*).
   *
   * @param sessionId - Target Agent session identifier.
   * @param events - Persisted session events.
   * @returns Reconstructed read-only set of activated deferred tool names.
   */
  hydrateFromEvents(sessionId: string, events: readonly AgentEventRecord[]): ReadonlySet<string> {
    this.activatedBySession.delete(sessionId)
    const orderedEvents = ensureAscendingSeqOrder(events)
    const startIndex = Math.max(findLatestVisibleReplaceIndex(orderedEvents), 0)
    for (let index = startIndex; index < orderedEvents.length; index += 1) {
      const event = orderedEvents[index]
      if (!event || event.surface === EventSurface.EPHEMERAL) continue
      const names = extractActivatedToolNamesFromEvent(event)
      if (names.length > 0) {
        this.activateToolsWithStats(sessionId, names)
      }
    }
    return this.getActivatedTools(sessionId)
  }

  /**
   * Clear all activated deferred tool state for a closed or archived session.
   *
   * @param sessionId - Target Agent session identifier.
   */
  clearSession(sessionId: string): void {
    this.activatedBySession.delete(sessionId)
  }

  /**
   * Check whether the count of always-sent eager tools exceeds the configured soft ceiling.
   *
   * @returns `true` when eager tools exceed {@link eagerToolSoftLimit}.
   */
  hasExceededEagerSoftLimit(): boolean {
    const eagerTools = this.registry.list({ includeDeferred: false })
    return eagerTools.length > this.eagerToolSoftLimit
  }

  /**
   * Render a compact, schema-free category catalog of currently registered deferred tools
   * suitable for injection into the system prompt.
   *
   * @param maxChars - Optional maximum character budget (defaults to `2000`).
   * @param shouldIncludeTool - Optional filter predicate restricting listed deferred tools (e.g. read-only in Plan mode).
   * @returns Compact catalog string, or empty string when no deferred tools exist.
   */
  formatDeferredCatalogSummary(
    maxChars: number = DEFAULT_CATALOG_SUMMARY_MAX_CHARS,
    shouldIncludeTool?: (tool: ToolEntryMetadata) => boolean,
  ): string {
    const deferredTools = this.registry
      .list({ includeDeferred: true })
      .filter((tool) => tool.deferred === true && (!shouldIncludeTool || shouldIncludeTool(tool)))
    if (deferredTools.length === 0) return ''

    const grouped = new Map<string, string[]>()
    for (const tool of deferredTools) {
      const primaryTag = tool.tags?.[0] ?? UNCATEGORIZED_TAG_LABEL
      const list = grouped.get(primaryTag)
      if (list) list.push(tool.name)
      else grouped.set(primaryTag, [tool.name])
    }

    const lines = [
      `Deferred tools available via \`${TOOL_SEARCH_TOOL_NAME}\` (${String(deferredTools.length)} total):`,
    ]
    const sortedCategories = [...grouped.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    )
    for (const [category, names] of sortedCategories) {
      lines.push(`- ${category}: ${names.sort().join(', ')}`)
    }

    const fullText = lines.join('\n')
    const safeMax = Math.max(MIN_POSITIVE_INT, Math.trunc(maxChars))
    if (fullText.length <= safeMax) return fullText
    if (safeMax <= CATALOG_TRUNCATION_SUFFIX.length) {
      return fullText.slice(0, safeMax)
    }
    return `${fullText.slice(0, safeMax - CATALOG_TRUNCATION_SUFFIX.length)}${CATALOG_TRUNCATION_SUFFIX}`
  }

  /**
   * Build the built-in read-only `tool_search` {@link ToolEntry} wired to this loader.
   *
   * @returns Eager, read-only, concurrency-safe {@link ToolEntry} named `tool_search`.
   */
  createToolEntry(): ToolEntry<ToolSearchInput> {
    return {
      name: TOOL_SEARCH_TOOL_NAME,
      description: TOOL_SEARCH_DESCRIPTION,
      inputSchema: ToolSearchInputSchema,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      category: ToolCategory.CORE,
      tags: TOOL_SEARCH_TAGS,
      execute: async (input, ctx): Promise<ToolExecutionResult> => {
        ctx.signal.throwIfAborted()
        const activation = this.searchAndActivate(ctx.sessionId, input)
        return Object.freeze({
          ok: true,
          content: Object.freeze([
            Object.freeze({
              type: ContentBlockType.TEXT,
              text: formatActivationSummaryText(activation),
            }),
          ]),
          metadata: Object.freeze({
            query: activation.query,
            matchCount: activation.matches.length,
            activatedTools: Object.freeze(activation.matches.map((match) => match.name)),
            newlyActivated: activation.newlyActivated,
            evictedTools: activation.evicted,
            totalActivatedInSession: activation.totalActivatedInSession,
          }),
        })
      },
    }
  }

  /**
   * Register the built-in `tool_search` meta-tool on the underlying {@link ToolRegistry}.
   *
   * @param ownerCtx - Optional Cordis context binding unregistration to plugin lifecycle.
   * @returns Idempotent {@link Disposable} unregistering `tool_search`.
   */
  registerTool(ownerCtx?: Context): Disposable {
    return this.registry.register(this.createToolEntry(), ownerCtx)
  }

  private activateToolsWithStats(
    sessionId: string,
    toolNames: readonly string[],
  ): {
    readonly newlyActivated: string[]
    readonly evicted: string[]
    readonly totalActivated: number
  } {
    let sessionSet = this.activatedBySession.get(sessionId)
    if (!sessionSet) {
      sessionSet = new Set<string>()
      this.activatedBySession.set(sessionId, sessionSet)
    }

    const newlyActivated: string[] = []
    const evicted: string[] = []
    for (const toolName of toolNames) {
      const entry = this.registry.get(toolName)
      if (!entry?.deferred) continue
      if (sessionSet.has(toolName)) {
        // Refresh insertion order so recently searched tools stay hot under eviction.
        sessionSet.delete(toolName)
        sessionSet.add(toolName)
        continue
      }
      sessionSet.add(toolName)
      newlyActivated.push(toolName)
      this.evictExcessActivations(sessionSet, evicted)
    }

    return { newlyActivated, evicted, totalActivated: sessionSet.size }
  }

  private evictExcessActivations(sessionSet: Set<string>, evicted: string[]): void {
    if (sessionSet.size <= this.maxActivatedPerSession) return
    for (const oldestName of sessionSet) {
      sessionSet.delete(oldestName)
      evicted.push(oldestName)
      if (sessionSet.size <= this.maxActivatedPerSession) break
    }
  }
}

/**
 * Create a {@link ToolSearch} deferred loader bound to a {@link ToolRegistry}.
 *
 * @param options - Registry and optional limit / budget settings.
 * @returns Configured {@link ToolSearch}.
 */
export function createToolSearch(options: ToolSearchOptions): ToolSearch {
  return new ToolSearch(options)
}
