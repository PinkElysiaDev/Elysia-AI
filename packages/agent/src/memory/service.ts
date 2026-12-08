import { MemoryNamespaceType } from '@elysia-ai/database'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import { estimateTextTokens } from '../llm/token-meter.ts'
import type { MemoryPromptSlotItem } from '../prompt/composer.ts'
import { generateUuidV7, type SessionDbHandle } from '../session/store.ts'

/** Canonical `namespace_id` required whenever `namespace_type === 'global'`. */
export const GLOBAL_NAMESPACE_ID = '*' as const

/** Default confidence assigned to newly stored memories when unspecified. */
export const DEFAULT_MEMORY_CONFIDENCE = 0.8

/** Default maximum number of recalled memories returned by {@link MemoryService.recall}. */
export const DEFAULT_RECALL_MAX_ITEMS = 12

/** Default token budget governing {@link MemoryService.recall} context injection. */
export const DEFAULT_RECALL_TOKEN_BUDGET = 1_500

/** Default page size returned by {@link MemoryService.list}. */
export const DEFAULT_LIST_MEMORIES_LIMIT = 100

/** Hard ceiling for {@link MemoryService.list} page size. */
export const MAX_LIST_MEMORIES_LIMIT = 500

/** Canonical prefix encoding explicit public opt-in inside `agent_memories.content`. */
export const PUBLIC_VISIBILITY_PREFIX = '[visibility:public]\n'

/** Canonical prefix encoding explicit private classification (and anti-spoofing escape). */
export const PRIVATE_VISIBILITY_PREFIX = '[visibility:private]\n'

const VISIBILITY_MARKER_PREFIX = '[visibility:'
const HTTP_STATUS_BAD_REQUEST = 400
const MIN_CONFIDENCE = 0
const MAX_CONFIDENCE = 1
const MIN_RECALL_ITEMS = 1
const MAX_RECALL_ITEMS_LIMIT = 50
const MIN_RECALL_TOKENS = 200
const MAX_RECALL_TOKENS_LIMIT = 8_000
const MILLISECONDS_PER_DAY = 86_400_000
const RECENCY_HALF_LIFE_DAYS = 30
const SCORE_WEIGHT_RELEVANCE = 0.5
const SCORE_WEIGHT_CONFIDENCE = 0.25
const SCORE_WEIGHT_RECENCY = 0.15
const SCORE_WEIGHT_SPECIFICITY = 0.1
const MIN_ASCII_TOKEN_LENGTH = 2
const CJK_BIGRAM_LENGTH = 2
const MEMORY_WRAPPER_OVERHEAD_TOKENS = 12
const SQL_SUBSTR_START_INDEX = 1
const SQL_SUBSTR_FN = 'substr'

const SCOPED_NAMESPACE_ID_PATTERN = /^[^\s:]+:[^\s].*$/
const USER_NAMESPACE_ID_PATTERN = /^[^\s]+$/
const ASCII_TOKEN_PATTERN = /[a-z0-9_]+/g
const CJK_SEQUENCE_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]+/g
const NORMALIZE_PUNCTUATION_PATTERN = /[^\p{L}\p{N}]+/gu

/**
 * Authoritative categories stored in `agent_memories.category`.
 */
export const MemoryCategory = {
  FACT: 'fact',
  PREFERENCE: 'preference',
  RULE: 'rule',
  SUMMARY: 'summary',
  EPISODE: 'episode',
} as const

/** Union of all valid {@link MemoryCategory} values. */
export type MemoryCategory = (typeof MemoryCategory)[keyof typeof MemoryCategory]

const VALID_MEMORY_CATEGORIES: ReadonlySet<string> = new Set(Object.values(MemoryCategory))

/**
 * Privacy classification controlling cross-scene recall eligibility.
 *
 * `user` memories default fail-closed to `'private'` so DM secrets can never leak into group chats.
 */
export const MemoryVisibility = {
  PRIVATE: 'private',
  PUBLIC: 'public',
} as const

/** Union of all valid {@link MemoryVisibility} values. */
export type MemoryVisibility = (typeof MemoryVisibility)[keyof typeof MemoryVisibility]

/**
 * Conversation scene used to enforce physical privacy guardrails during recall.
 */
export const MemoryScene = {
  DIRECT: 'direct',
  GROUP: 'group',
  CHANNEL: 'channel',
} as const

/** Union of all valid {@link MemoryScene} values. */
export type MemoryScene = (typeof MemoryScene)[keyof typeof MemoryScene]

/**
 * Authoritative `AGENT_MEMORY_*` error codes owned by the long-term memory subsystem.
 */
export const MemoryErrorCode = {
  /** Namespace coordinate violated the 4D format contract (`*`, `<platform>:<id>`, or `<userId>`). */
  INVALID_NAMESPACE: 'AGENT_MEMORY_INVALID_NAMESPACE',
  /** Memory payload field (title, content, category, confidence, or pagination) was invalid. */
  INVALID_INPUT: 'AGENT_MEMORY_INVALID_INPUT',
} as const

/** Union of all valid {@link MemoryErrorCode} values. */
export type MemoryErrorCode = (typeof MemoryErrorCode)[keyof typeof MemoryErrorCode]

const NAMESPACE_SPECIFICITY_BONUS: Readonly<Record<MemoryNamespaceType, number>> = {
  [MemoryNamespaceType.GLOBAL]: 0.25,
  [MemoryNamespaceType.GUILD]: 0.6,
  [MemoryNamespaceType.CHANNEL]: 0.9,
  [MemoryNamespaceType.USER]: 1.0,
}

/**
 * Zod v4 configuration schema governing recall budgets for {@link MemoryService}.
 */
export const MemoryServiceConfigSchema = z
  .object({
    recallMaxItems: z
      .number()
      .int()
      .min(MIN_RECALL_ITEMS)
      .max(MAX_RECALL_ITEMS_LIMIT)
      .default(DEFAULT_RECALL_MAX_ITEMS),
    recallTokenBudget: z
      .number()
      .int()
      .min(MIN_RECALL_TOKENS)
      .max(MAX_RECALL_TOKENS_LIMIT)
      .default(DEFAULT_RECALL_TOKEN_BUDGET),
  })
  .strict()

/** Parsed configuration inferred from {@link MemoryServiceConfigSchema}. */
export type MemoryServiceConfig = z.infer<typeof MemoryServiceConfigSchema>

/**
 * Four-dimensional memory namespace coordinate identifying one isolated storage partition.
 */
export interface MemoryNamespaceCoordinate {
  readonly type: MemoryNamespaceType
  readonly id: string
}

/**
 * Single namespace access clause within a {@link MemoryScopeQuery}.
 */
export interface MemoryNamespaceSelector extends MemoryNamespaceCoordinate {
  /**
   * Whether private memories in this namespace may be recalled.
   *
   * Must be `false` for group/channel chats; when `scene` is `'group'` or `'channel'`,
   * {@link MemoryService.recall} physically forces this to `false` for `user` namespaces.
   */
  readonly allowPrivate: boolean
}

/**
 * Structured multi-namespace recall query accepted by {@link MemoryService.recall}.
 */
export interface MemoryScopeQuery {
  readonly namespaces: readonly MemoryNamespaceSelector[]
  readonly queryText: string
  /** Optional scene guardrail; `'group'` / `'channel'` enforces `allowPrivate = false` on `user`. */
  readonly scene?: MemoryScene
  readonly categories?: readonly MemoryCategory[]
  readonly maxItems?: number
  readonly maxTokens?: number
}

/**
 * Ergonomic input accepted by {@link buildMemoryScopeQuery} to construct safe recall queries.
 */
export interface BuildMemoryScopeQueryInput {
  readonly scene: MemoryScene
  readonly queryText: string
  readonly platform?: string
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly userId?: string | null
  /** Include explicitly `visibility = 'public'` user memories in group/channel scenes (`true` default). */
  readonly shouldIncludePublicUserMemories?: boolean
  readonly categories?: readonly MemoryCategory[]
  readonly maxItems?: number
  readonly maxTokens?: number
}

/**
 * Immutable domain projection of one persisted `agent_memories` row.
 */
export interface AgentMemoryEntry {
  readonly id: string
  readonly namespaceType: MemoryNamespaceType
  readonly namespaceId: string
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly visibility: MemoryVisibility
  readonly confidence: number
  readonly sourceSessionId: string | null
  readonly lastRecalledAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * Input accepted by {@link MemoryService.upsert}.
 */
export interface UpsertMemoryInput {
  readonly id?: string
  readonly namespaceType: MemoryNamespaceType
  readonly namespaceId: string
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  /** Defaults fail-closed to `'private'` for `user` namespace and `'public'` for shared namespaces. */
  readonly visibility?: MemoryVisibility
  readonly confidence?: number
  readonly sourceSessionId?: string | null
  readonly createdAt?: number
}

/**
 * Query filter accepted by {@link MemoryService.list}.
 */
export interface ListMemoriesQuery {
  readonly namespaceType?: MemoryNamespaceType
  readonly namespaceId?: string
  readonly category?: MemoryCategory
  /** Defaults to `false` (fail-closed) so private `user` entries require explicit opt-in. */
  readonly allowPrivate?: boolean
  readonly limit?: number
  readonly offset?: number
}

/**
 * Construction options for {@link MemoryService}.
 */
export interface MemoryServiceOptions {
  readonly db: SessionDbHandle
  readonly config?: Partial<MemoryServiceConfig>
  readonly now?: () => number
}

/** Selected database row shape matching the `agent_memories` core table columns. */
export interface AgentMemoryRow {
  readonly id: string
  readonly namespace_type: MemoryNamespaceType
  readonly namespace_id: string
  readonly category: string
  readonly title: string
  readonly content: string
  readonly confidence: number
  readonly source_session_id: string | null
  readonly last_recalled_at: number | null
  readonly created_at: number
  readonly updated_at: number
}

function createMemoryError(
  code: MemoryErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    retryable: false,
    details,
  })
}

/**
 * Resolve the fail-closed default {@link MemoryVisibility} for a given namespace type.
 *
 * `user` memories default strictly to `'private'`; shared namespaces (`global`, `guild`, `channel`)
 * default to `'public'` within their own namespace boundary.
 *
 * @param namespaceType - Four-dimensional memory namespace type.
 * @returns Default {@link MemoryVisibility}.
 */
export function resolveDefaultMemoryVisibility(
  namespaceType: MemoryNamespaceType,
): MemoryVisibility {
  return namespaceType === MemoryNamespaceType.USER
    ? MemoryVisibility.PRIVATE
    : MemoryVisibility.PUBLIC
}

/**
 * Validate and normalize a four-dimensional memory namespace coordinate.
 *
 * Enforces:
 * - `global` → `'*'`
 * - `guild` / `channel` → `'<platform>:<id>'`
 * - `user` → non-empty whitespace-free unified internal `users.id`
 *
 * @param type - Namespace dimension (`global`, `guild`, `channel`, or `user`).
 * @param rawId - Caller-supplied namespace identifier.
 * @returns Frozen validated {@link MemoryNamespaceCoordinate}.
 */
export function validateNamespaceCoordinate(
  type: MemoryNamespaceType,
  rawId: string,
): MemoryNamespaceCoordinate {
  const id = rawId.trim()
  if (type === MemoryNamespaceType.GLOBAL) {
    if (id !== GLOBAL_NAMESPACE_ID) {
      throw createMemoryError(
        MemoryErrorCode.INVALID_NAMESPACE,
        `Global memory namespace must use "${GLOBAL_NAMESPACE_ID}", received "${rawId}"`,
        { namespaceType: type, namespaceId: rawId },
      )
    }
    return Object.freeze({ type, id })
  }

  if (type === MemoryNamespaceType.GUILD || type === MemoryNamespaceType.CHANNEL) {
    if (!SCOPED_NAMESPACE_ID_PATTERN.test(id)) {
      throw createMemoryError(
        MemoryErrorCode.INVALID_NAMESPACE,
        `Namespace "${type}" must follow "<platform>:<id>", received "${rawId}"`,
        { namespaceType: type, namespaceId: rawId },
      )
    }
    return Object.freeze({ type, id })
  }

  if (type === MemoryNamespaceType.USER) {
    if (!USER_NAMESPACE_ID_PATTERN.test(id)) {
      throw createMemoryError(
        MemoryErrorCode.INVALID_NAMESPACE,
        `User memory namespace requires a non-empty internal userId, received "${rawId}"`,
        { namespaceType: type, namespaceId: rawId },
      )
    }
    return Object.freeze({ type, id })
  }

  throw createMemoryError(
    MemoryErrorCode.INVALID_NAMESPACE,
    `Unsupported memory namespace type "${String(type)}"`,
    { namespaceType: type },
  )
}

/**
 * Format a validated `<platform>:<scopeId>` namespace identifier for `guild` or `channel`.
 *
 * @param platform - Opaque platform label (for example `'telegram'`, `'onebot'`).
 * @param scopeId - Platform-scoped guild or channel identifier.
 * @returns Canonical `<platform>:<scopeId>` string.
 */
export function formatScopedNamespaceId(platform: string, scopeId: string): string {
  const trimmedPlatform = platform.trim()
  const trimmedScopeId = scopeId.trim()
  if (
    trimmedPlatform.length === 0 ||
    trimmedScopeId.length === 0 ||
    trimmedPlatform.includes(':') ||
    /\s/.test(trimmedPlatform)
  ) {
    throw createMemoryError(
      MemoryErrorCode.INVALID_NAMESPACE,
      `Invalid scoped namespace parts platform="${platform}", scopeId="${scopeId}"`,
      { platform, scopeId },
    )
  }
  return `${trimmedPlatform}:${trimmedScopeId}`
}

/**
 * Encode `content` and `visibility` for storage in `agent_memories.content` while preventing
 * untrusted text from spoofing `[visibility:public]` markers.
 *
 * @param rawContent - Clean memory body text.
 * @param namespaceType - Owning namespace dimension.
 * @param visibility - Effective privacy visibility.
 * @returns Encoded text persisted in `agent_memories.content`.
 */
export function encodeMemoryContent(
  rawContent: string,
  namespaceType: MemoryNamespaceType,
  visibility: MemoryVisibility,
): string {
  const trimmed = rawContent.trim()
  const hasMarkerPrefix = trimmed.toLowerCase().startsWith(VISIBILITY_MARKER_PREFIX)
  if (visibility === MemoryVisibility.PUBLIC) {
    if (namespaceType === MemoryNamespaceType.USER || hasMarkerPrefix) {
      return `${PUBLIC_VISIBILITY_PREFIX}${trimmed}`
    }
    return trimmed
  }
  if (namespaceType !== MemoryNamespaceType.USER || hasMarkerPrefix) {
    return `${PRIVATE_VISIBILITY_PREFIX}${trimmed}`
  }
  return trimmed
}

/**
 * Decode stored `agent_memories.content` back into clean text and effective {@link MemoryVisibility}.
 *
 * Rows without an explicit visibility prefix default fail-closed to `'private'` when
 * `namespaceType === 'user'` and `'public'` otherwise.
 *
 * @param storedContent - Raw `agent_memories.content` column text.
 * @param namespaceType - Owning namespace dimension.
 * @returns Decoded visibility and clean content text.
 */
export function decodeMemoryContent(
  storedContent: string,
  namespaceType: MemoryNamespaceType,
): { readonly visibility: MemoryVisibility; readonly content: string } {
  if (storedContent.startsWith(PUBLIC_VISIBILITY_PREFIX)) {
    return {
      visibility: MemoryVisibility.PUBLIC,
      content: storedContent.slice(PUBLIC_VISIBILITY_PREFIX.length),
    }
  }
  if (storedContent.startsWith(PRIVATE_VISIBILITY_PREFIX)) {
    return {
      visibility: MemoryVisibility.PRIVATE,
      content: storedContent.slice(PRIVATE_VISIBILITY_PREFIX.length),
    }
  }
  return {
    visibility: resolveDefaultMemoryVisibility(namespaceType),
    content: storedContent,
  }
}

/**
 * Map a persisted `agent_memories` database row into a frozen {@link AgentMemoryEntry}.
 *
 * @param row - Raw Kysely row from `agent_memories`.
 * @returns Frozen domain {@link AgentMemoryEntry}.
 */
export function mapMemoryRow(row: AgentMemoryRow): AgentMemoryEntry {
  const decoded = decodeMemoryContent(row.content, row.namespace_type)
  const category = VALID_MEMORY_CATEGORIES.has(row.category)
    ? (row.category as MemoryCategory)
    : MemoryCategory.FACT
  return Object.freeze({
    id: row.id,
    namespaceType: row.namespace_type,
    namespaceId: row.namespace_id,
    category,
    title: row.title,
    content: decoded.content,
    visibility: decoded.visibility,
    confidence: row.confidence,
    sourceSessionId: row.source_session_id,
    lastRecalledAt: row.last_recalled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

/**
 * Normalize text for deterministic title/key comparison across languages and punctuation styles.
 *
 * @param rawText - Raw string to normalize.
 * @returns Lowercased whitespace-collapsed alphanumeric/Unicode key.
 */
export function normalizeMemoryKeyText(rawText: string): string {
  return rawText.toLowerCase().replace(NORMALIZE_PUNCTUATION_PATTERN, ' ').trim()
}

/**
 * Extract multilingual search tokens (ASCII words + CJK character bigrams) for relevance scoring
 * and semantic similarity matching.
 *
 * @param rawText - Input title, content, or query string.
 * @returns Read-only set of normalized tokens.
 */
export function extractSearchTokens(rawText: string): ReadonlySet<string> {
  const lower = rawText.toLowerCase()
  const tokens = new Set<string>()

  for (const match of lower.matchAll(ASCII_TOKEN_PATTERN)) {
    const word = match[0]
    if (word.length >= MIN_ASCII_TOKEN_LENGTH) {
      tokens.add(word)
    }
  }

  for (const match of lower.matchAll(CJK_SEQUENCE_PATTERN)) {
    const segment = match[0]
    if (segment.length < CJK_BIGRAM_LENGTH) {
      tokens.add(segment)
      continue
    }
    for (let index = 0; index <= segment.length - CJK_BIGRAM_LENGTH; index += 1) {
      tokens.add(segment.slice(index, index + CJK_BIGRAM_LENGTH))
    }
  }
  return tokens
}

/**
 * Compute Jaccard similarity (`|A ∩ B| / |A ∪ B|`) between two token sets.
 *
 * @param left - First token set.
 * @param right - Second token set.
 * @returns Similarity score in `[0, 1]`.
 */
export function computeTokenJaccardSimilarity(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  if (left.size === 0 || right.size === 0) return 0
  let intersectionCount = 0
  for (const token of left) {
    if (right.has(token)) intersectionCount += 1
  }
  const unionCount = left.size + right.size - intersectionCount
  return unionCount > 0 ? intersectionCount / unionCount : 0
}

function appendGroupNamespaces(
  namespaces: MemoryNamespaceSelector[],
  input: BuildMemoryScopeQueryInput,
): void {
  const platform = input.platform?.trim() ?? ''
  if (platform.length > 0 && input.guildId && input.guildId.trim().length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.GUILD,
      id: formatScopedNamespaceId(platform, input.guildId),
      allowPrivate: false,
    })
  }
  if (platform.length > 0 && input.channelId && input.channelId.trim().length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.CHANNEL,
      id: formatScopedNamespaceId(platform, input.channelId),
      allowPrivate: false,
    })
  }
  const shouldIncludePublicUser =
    input.shouldIncludePublicUserMemories !== false &&
    input.userId !== undefined &&
    input.userId !== null &&
    input.userId.trim().length > 0
  if (shouldIncludePublicUser && input.userId) {
    namespaces.push({
      type: MemoryNamespaceType.USER,
      id: input.userId.trim(),
      allowPrivate: false,
    })
  }
}

/**
 * Build a scene-safe {@link MemoryScopeQuery} enforcing Elysia-AI's privacy isolation contract:
 * - Direct messages (`direct`): `global:*` + `user:<userId>` (`allowPrivate: true`)
 * - Group/channel chats (`group` / `channel`): `global:*` + `guild` + `channel` + optional
 *   `user:<userId>` strictly pinned to `allowPrivate: false`
 *
 * @param input - Active conversation scene, coordinates, and recall query text.
 * @returns Frozen {@link MemoryScopeQuery}.
 */
export function buildMemoryScopeQuery(input: BuildMemoryScopeQueryInput): MemoryScopeQuery {
  const namespaces: MemoryNamespaceSelector[] = [
    { type: MemoryNamespaceType.GLOBAL, id: GLOBAL_NAMESPACE_ID, allowPrivate: false },
  ]

  if (input.scene === MemoryScene.DIRECT) {
    if (input.userId && input.userId.trim().length > 0) {
      namespaces.push({
        type: MemoryNamespaceType.USER,
        id: input.userId.trim(),
        allowPrivate: true,
      })
    }
  } else {
    appendGroupNamespaces(namespaces, input)
  }

  return Object.freeze({
    namespaces: Object.freeze(namespaces),
    queryText: input.queryText,
    scene: input.scene,
    categories: input.categories,
    maxItems: input.maxItems,
    maxTokens: input.maxTokens,
  })
}

/**
 * Convert recalled {@link AgentMemoryEntry} items into {@link MemoryPromptSlotItem} records
 * ready for `PromptComposer` / `formatMemoryContextSection`.
 *
 * @param entries - Recalled long-term memory entries.
 * @returns Frozen prompt slot items.
 */
export function toMemoryPromptSlotItems(
  entries: readonly AgentMemoryEntry[],
): readonly MemoryPromptSlotItem[] {
  return Object.freeze(
    entries.map((entry) =>
      Object.freeze({
        namespaceType: entry.namespaceType,
        category: entry.category,
        title: entry.title,
        content: entry.content,
        confidence: entry.confidence,
      }),
    ),
  )
}

function validateCategory(rawCategory: MemoryCategory): MemoryCategory {
  if (!VALID_MEMORY_CATEGORIES.has(rawCategory)) {
    throw createMemoryError(
      MemoryErrorCode.INVALID_INPUT,
      `Invalid memory category "${String(rawCategory)}"`,
      { category: rawCategory },
    )
  }
  return rawCategory
}

function validateConfidence(rawConfidence: number | undefined): number {
  const confidence = rawConfidence ?? DEFAULT_MEMORY_CONFIDENCE
  if (!Number.isFinite(confidence) || confidence < MIN_CONFIDENCE || confidence > MAX_CONFIDENCE) {
    throw createMemoryError(
      MemoryErrorCode.INVALID_INPUT,
      `Memory confidence must be within [0, 1], received ${String(confidence)}`,
      { confidence },
    )
  }
  return confidence
}

function validateRequiredText(fieldName: string, rawText: string): string {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    throw createMemoryError(
      MemoryErrorCode.INVALID_INPUT,
      `Memory "${fieldName}" must be a non-empty string`,
      { field: fieldName },
    )
  }
  return trimmed
}

function computeRecallScore(
  entry: AgentMemoryEntry,
  queryTokens: ReadonlySet<string>,
  nowMs: number,
): number {
  let relevance = 0
  if (queryTokens.size > 0) {
    const entryTokens = extractSearchTokens(`${entry.title} ${entry.content}`)
    let matchedCount = 0
    for (const token of queryTokens) {
      if (entryTokens.has(token)) matchedCount += 1
    }
    relevance = matchedCount / queryTokens.size
  }

  const anchorTime = entry.lastRecalledAt ?? entry.updatedAt
  const ageDays = Math.max(0, (nowMs - anchorTime) / MILLISECONDS_PER_DAY)
  const recency = 1 / (1 + ageDays / RECENCY_HALF_LIFE_DAYS)
  const specificity = NAMESPACE_SPECIFICITY_BONUS[entry.namespaceType]

  return (
    relevance * SCORE_WEIGHT_RELEVANCE +
    entry.confidence * SCORE_WEIGHT_CONFIDENCE +
    recency * SCORE_WEIGHT_RECENCY +
    specificity * SCORE_WEIGHT_SPECIFICITY
  )
}

function estimateFormattedMemoryLineTokens(entry: AgentMemoryEntry): number {
  const line = `- [${entry.namespaceType}/${entry.category}] ${entry.title}: ${entry.content}`
  return estimateTextTokens(line) + 1
}

function selectWithinBudgets(
  rankedEntries: readonly AgentMemoryEntry[],
  maxItems: number,
  maxTokens: number,
): readonly AgentMemoryEntry[] {
  const selected: AgentMemoryEntry[] = []
  let usedTokens = MEMORY_WRAPPER_OVERHEAD_TOKENS

  for (const entry of rankedEntries) {
    if (selected.length >= maxItems) break
    const lineTokens = estimateFormattedMemoryLineTokens(entry)
    if (usedTokens + lineTokens > maxTokens) continue
    selected.push(entry)
    usedTokens += lineTokens
  }
  return selected
}

function isGroupLikeScene(scene: MemoryScene | undefined): boolean {
  return scene === MemoryScene.GROUP || scene === MemoryScene.CHANNEL
}

function resolveEffectiveAllowPrivate(
  selector: MemoryNamespaceSelector,
  scene: MemoryScene | undefined,
): boolean {
  if (selector.type === MemoryNamespaceType.USER && isGroupLikeScene(scene)) {
    return false
  }
  return selector.allowPrivate
}

/**
 * Four-dimensional layered long-term memory service operating exclusively on `agent_memories`.
 *
 * Guarantees strict isolation across `global`, `guild`, `channel`, and cross-platform `user`
 * namespaces, physically blocking private `user` memories from group/channel recall at both
 * SQL query and domain decoding layers while refreshing `last_recalled_at` on hit entries.
 */
export class MemoryService {
  readonly #db: SessionDbHandle
  readonly #config: MemoryServiceConfig
  readonly #now: () => number

  /**
   * Construct a {@link MemoryService}.
   *
   * @param options - Database handle, recall budget configuration, and optional clock.
   */
  constructor(options: MemoryServiceOptions) {
    this.#db = options.db
    this.#config = MemoryServiceConfigSchema.parse(options.config ?? {})
    this.#now = options.now ?? Date.now
  }

  /**
   * Recall ranked memories across allowed namespaces within `maxItems` and `maxTokens` budgets,
   * physically blocking private memories whenever `allowPrivate === false` or in group/channel scenes,
   * and refreshing `last_recalled_at` for all returned entries.
   *
   * @param query - Multi-namespace scope query, search text, scene guardrail, and budgets.
   * @returns Frozen ranked list of recalled {@link AgentMemoryEntry} records.
   */
  async recall(query: MemoryScopeQuery): Promise<readonly AgentMemoryEntry[]> {
    if (query.namespaces.length === 0) return Object.freeze([])

    const nowMs = this.#now()
    const maxItems = Math.max(1, query.maxItems ?? this.#config.recallMaxItems)
    const maxTokens = Math.max(1, query.maxTokens ?? this.#config.recallTokenBudget)
    const allowedCategories = query.categories ? new Set(query.categories) : null

    const candidates = await this.#fetchIsolatedCandidates(query, allowedCategories)
    if (candidates.length === 0) return Object.freeze([])

    const queryTokens = extractSearchTokens(query.queryText)
    const scored = candidates
      .map((entry) => ({ entry, score: computeRecallScore(entry, queryTokens, nowMs) }))
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score
        if (right.entry.updatedAt !== left.entry.updatedAt) {
          return right.entry.updatedAt - left.entry.updatedAt
        }
        return left.entry.id.localeCompare(right.entry.id)
      })
      .map((item) => item.entry)

    const selected = selectWithinBudgets(scored, maxItems, maxTokens)
    if (selected.length === 0) return Object.freeze([])

    await this.#refreshLastRecalledAt(
      selected.map((entry) => entry.id),
      nowMs,
    )
    return Object.freeze(
      selected.map((entry) => Object.freeze({ ...entry, lastRecalledAt: nowMs })),
    )
  }

  /**
   * Insert a new memory entry or update an existing matching entry inside the same
   * `(namespaceType, namespaceId, category, normalizedTitle, visibility)` partition.
   *
   * @param input - Structured memory payload with validated 4D namespace coordinates.
   * @returns Frozen persisted {@link AgentMemoryEntry}.
   */
  async upsert(input: UpsertMemoryInput): Promise<AgentMemoryEntry> {
    const coord = validateNamespaceCoordinate(input.namespaceType, input.namespaceId)
    const category = validateCategory(input.category)
    const title = validateRequiredText('title', input.title)
    const cleanContent = validateRequiredText('content', input.content)
    const confidence = validateConfidence(input.confidence)
    const visibility = input.visibility ?? resolveDefaultMemoryVisibility(coord.type)
    const storedContent = encodeMemoryContent(cleanContent, coord.type, visibility)
    const nowMs = input.createdAt ?? this.#now()
    const sourceSessionId = input.sourceSessionId ?? null

    return this.#db.transaction(async (trx) => {
      const existing = await this.#findUpsertTarget(trx, {
        id: input.id,
        coord,
        category,
        normalizedTitle: normalizeMemoryKeyText(title),
        visibility,
      })

      if (existing) {
        return this.#updateMemoryRow(trx, existing, {
          title,
          cleanContent,
          storedContent,
          visibility,
          confidence,
          sourceSessionId,
          updatedAt: nowMs,
        })
      }

      return this.#insertMemoryRow(trx, {
        id: input.id ?? generateUuidV7(nowMs),
        coord,
        category,
        title,
        cleanContent,
        storedContent,
        visibility,
        confidence,
        sourceSessionId,
        createdAt: nowMs,
      })
    })
  }

  /**
   * Fetch a single persisted memory record by its UUIDv7 identifier.
   *
   * @param memoryId - Target `agent_memories.id`.
   * @returns Frozen {@link AgentMemoryEntry}, or `null` if not found.
   */
  async get(memoryId: string): Promise<AgentMemoryEntry | null> {
    const row = await this.#db.kysely
      .selectFrom('agent_memories')
      .selectAll()
      .where('id', '=', memoryId)
      .executeTakeFirst()
    return row ? mapMemoryRow(row) : null
  }

  /**
   * Permanently remove a memory entry from `agent_memories` by primary ID.
   *
   * @param memoryId - Target `agent_memories.id`.
   * @returns `true` if a row was deleted, `false` if no matching row existed.
   */
  async delete(memoryId: string): Promise<boolean> {
    return this.#db.transaction(async (trx) => {
      const result = await trx
        .deleteFrom('agent_memories')
        .where('id', '=', memoryId)
        .executeTakeFirst()
      return result.numDeletedRows > 0n
    })
  }

  /**
   * Alias for {@link delete} aligned with the `MemoryServiceApi.forget` contract.
   *
   * @param memoryId - Target `agent_memories.id`.
   * @returns `true` if a row was deleted, `false` otherwise.
   */
  async forget(memoryId: string): Promise<boolean> {
    return this.delete(memoryId)
  }

  /**
   * List persisted memories filtered by optional namespace, category, privacy flag, and pagination.
   *
   * Defaults `allowPrivate` fail-closed to `false` so private `user` entries require explicit opt-in.
   *
   * @param query - Optional filter and pagination criteria.
   * @returns Frozen list of matching {@link AgentMemoryEntry} records ordered by `updatedAt DESC`.
   */
  async list(query: ListMemoriesQuery = {}): Promise<readonly AgentMemoryEntry[]> {
    const limit = Math.min(
      MAX_LIST_MEMORIES_LIMIT,
      Math.max(1, query.limit ?? DEFAULT_LIST_MEMORIES_LIMIT),
    )
    const offset = Math.max(0, query.offset ?? 0)
    const rows = await this.#buildListQuery(query)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .limit(limit)
      .offset(offset)
      .execute()
    return Object.freeze(rows.map((row) => mapMemoryRow(row)))
  }

  #buildListQuery(query: ListMemoriesQuery) {
    let builder = this.#db.kysely.selectFrom('agent_memories').selectAll()
    if (query.namespaceType !== undefined && query.namespaceId !== undefined) {
      const coord = validateNamespaceCoordinate(query.namespaceType, query.namespaceId)
      builder = builder
        .where('namespace_type', '=', coord.type)
        .where('namespace_id', '=', coord.id)
    } else if (query.namespaceType !== undefined) {
      builder = builder.where('namespace_type', '=', query.namespaceType)
    }
    if (query.category !== undefined) {
      builder = builder.where('category', '=', validateCategory(query.category))
    }
    if (query.allowPrivate === true) return builder

    return builder.where((eb) =>
      eb.or([
        eb.and([
          eb('namespace_type', '=', MemoryNamespaceType.USER),
          eb(
            eb.fn<string>(SQL_SUBSTR_FN, [
              'content',
              eb.val(SQL_SUBSTR_START_INDEX),
              eb.val(PUBLIC_VISIBILITY_PREFIX.length),
            ]),
            '=',
            PUBLIC_VISIBILITY_PREFIX,
          ),
        ]),
        eb.and([
          eb('namespace_type', '!=', MemoryNamespaceType.USER),
          eb(
            eb.fn<string>(SQL_SUBSTR_FN, [
              'content',
              eb.val(SQL_SUBSTR_START_INDEX),
              eb.val(PRIVATE_VISIBILITY_PREFIX.length),
            ]),
            '!=',
            PRIVATE_VISIBILITY_PREFIX,
          ),
        ]),
      ]),
    )
  }

  async #fetchIsolatedCandidates(
    query: MemoryScopeQuery,
    allowedCategories: ReadonlySet<MemoryCategory> | null,
  ): Promise<readonly AgentMemoryEntry[]> {
    const seenIds = new Set<string>()
    const entries: AgentMemoryEntry[] = []

    for (const selector of query.namespaces) {
      const coord = validateNamespaceCoordinate(selector.type, selector.id)
      const isPrivateAllowed = resolveEffectiveAllowPrivate(selector, query.scene)
      const rows = await this.#querySingleNamespace(coord, isPrivateAllowed)

      for (const row of rows) {
        if (seenIds.has(row.id)) continue
        const entry = mapMemoryRow(row)
        if (!isPrivateAllowed && entry.visibility !== MemoryVisibility.PUBLIC) continue
        if (allowedCategories && !allowedCategories.has(entry.category)) continue
        seenIds.add(entry.id)
        entries.push(entry)
      }
    }
    return entries
  }

  async #querySingleNamespace(
    coord: MemoryNamespaceCoordinate,
    isPrivateAllowed: boolean,
  ): Promise<readonly AgentMemoryRow[]> {
    let builder = this.#db.kysely
      .selectFrom('agent_memories')
      .selectAll()
      .where('namespace_type', '=', coord.type)
      .where('namespace_id', '=', coord.id)

    if (!isPrivateAllowed) {
      builder =
        coord.type === MemoryNamespaceType.USER
          ? builder.where((eb) =>
              eb(
                eb.fn<string>(SQL_SUBSTR_FN, [
                  'content',
                  eb.val(SQL_SUBSTR_START_INDEX),
                  eb.val(PUBLIC_VISIBILITY_PREFIX.length),
                ]),
                '=',
                PUBLIC_VISIBILITY_PREFIX,
              ),
            )
          : builder.where((eb) =>
              eb(
                eb.fn<string>(SQL_SUBSTR_FN, [
                  'content',
                  eb.val(SQL_SUBSTR_START_INDEX),
                  eb.val(PRIVATE_VISIBILITY_PREFIX.length),
                ]),
                '!=',
                PRIVATE_VISIBILITY_PREFIX,
              ),
            )
    }

    return builder.orderBy('updated_at', 'desc').execute()
  }

  async #findUpsertTarget(
    trx: SessionDbHandle['kysely'],
    params: {
      readonly id: string | undefined
      readonly coord: MemoryNamespaceCoordinate
      readonly category: MemoryCategory
      readonly normalizedTitle: string
      readonly visibility: MemoryVisibility
    },
  ): Promise<AgentMemoryEntry | null> {
    if (params.id !== undefined) {
      const byId = await trx
        .selectFrom('agent_memories')
        .selectAll()
        .where('id', '=', params.id)
        .executeTakeFirst()
      if (byId) {
        if (byId.namespace_type !== params.coord.type || byId.namespace_id !== params.coord.id) {
          throw createMemoryError(
            MemoryErrorCode.INVALID_NAMESPACE,
            `Memory "${params.id}" belongs to namespace "${byId.namespace_type}:${byId.namespace_id}", cannot cross-write to "${params.coord.type}:${params.coord.id}"`,
            { memoryId: params.id },
          )
        }
        return mapMemoryRow(byId)
      }
    }

    const sameCategoryRows = await trx
      .selectFrom('agent_memories')
      .selectAll()
      .where('namespace_type', '=', params.coord.type)
      .where('namespace_id', '=', params.coord.id)
      .where('category', '=', params.category)
      .execute()

    for (const row of sameCategoryRows) {
      const mapped = mapMemoryRow(row)
      if (
        mapped.visibility === params.visibility &&
        normalizeMemoryKeyText(mapped.title) === params.normalizedTitle
      ) {
        return mapped
      }
    }
    return null
  }

  async #updateMemoryRow(
    trx: SessionDbHandle['kysely'],
    existing: AgentMemoryEntry,
    update: {
      readonly title: string
      readonly cleanContent: string
      readonly storedContent: string
      readonly visibility: MemoryVisibility
      readonly confidence: number
      readonly sourceSessionId: string | null
      readonly updatedAt: number
    },
  ): Promise<AgentMemoryEntry> {
    const resolvedSessionId = update.sourceSessionId ?? existing.sourceSessionId
    await trx
      .updateTable('agent_memories')
      .set({
        title: update.title,
        content: update.storedContent,
        confidence: update.confidence,
        source_session_id: resolvedSessionId,
        updated_at: update.updatedAt,
      })
      .where('id', '=', existing.id)
      .execute()

    return Object.freeze({
      ...existing,
      title: update.title,
      content: update.cleanContent,
      visibility: update.visibility,
      confidence: update.confidence,
      sourceSessionId: resolvedSessionId,
      updatedAt: update.updatedAt,
    })
  }

  async #insertMemoryRow(
    trx: SessionDbHandle['kysely'],
    record: {
      readonly id: string
      readonly coord: MemoryNamespaceCoordinate
      readonly category: MemoryCategory
      readonly title: string
      readonly cleanContent: string
      readonly storedContent: string
      readonly visibility: MemoryVisibility
      readonly confidence: number
      readonly sourceSessionId: string | null
      readonly createdAt: number
    },
  ): Promise<AgentMemoryEntry> {
    await trx
      .insertInto('agent_memories')
      .values({
        id: record.id,
        namespace_type: record.coord.type,
        namespace_id: record.coord.id,
        category: record.category,
        title: record.title,
        content: record.storedContent,
        confidence: record.confidence,
        source_session_id: record.sourceSessionId,
        last_recalled_at: null,
        created_at: record.createdAt,
        updated_at: record.createdAt,
      })
      .execute()

    return Object.freeze({
      id: record.id,
      namespaceType: record.coord.type,
      namespaceId: record.coord.id,
      category: record.category,
      title: record.title,
      content: record.cleanContent,
      visibility: record.visibility,
      confidence: record.confidence,
      sourceSessionId: record.sourceSessionId,
      lastRecalledAt: null,
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
    })
  }

  async #refreshLastRecalledAt(ids: readonly string[], nowMs: number): Promise<void> {
    await this.#db.transaction(async (trx) => {
      await trx
        .updateTable('agent_memories')
        .set({ last_recalled_at: nowMs })
        .where('id', 'in', [...ids])
        .execute()
    })
  }
}

/**
 * Factory creating a configured {@link MemoryService}.
 *
 * @param options - Database handle, recall budgets, and optional clock.
 * @returns Configured {@link MemoryService}.
 */
export function createMemoryService(options: MemoryServiceOptions): MemoryService {
  return new MemoryService(options)
}
