/**
 * Pure long-term memory SPI contracts, Zod v4 configuration schemas, 4D namespace validators,
 * visibility codecs, relevance scoring helpers, and generic context-contributor interfaces
 * retained by `@elysia-ai/agent` Core.
 *
 * Concrete database persistence (`MemoryService`, `MemoryExtractor`, `DreamConsolidator`)
 * is provided by `@elysia-ai/plugin-memory` and attached via `ctx.agent.attachMemoryProvider()`.
 */

import { MemoryNamespaceType } from '@elysia-ai/database'
import { type Awaitable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import { estimateTextTokens } from '../llm/token-meter.ts'
import type { AgentStepContext } from '../loop/types.ts'
import type { MemoryPromptSlotItem } from '../prompt/composer.ts'
import type { AgentEventRecord } from '../session/types.ts'

/** Canonical `namespace_id` required whenever `namespace_type === 'global'`. */
export const GLOBAL_NAMESPACE_ID = '*' as const

/** Default confidence assigned to newly stored memories when unspecified. */
export const DEFAULT_MEMORY_CONFIDENCE = 0.8

/** Default maximum number of recalled memories returned by {@link MemoryServiceApi.recall}. */
export const DEFAULT_RECALL_MAX_ITEMS = 12

/** Default token budget governing {@link MemoryServiceApi.recall} context injection. */
export const DEFAULT_RECALL_TOKEN_BUDGET = 1_500

/** Default page size returned by {@link MemoryServiceApi.list}. */
export const DEFAULT_LIST_MEMORIES_LIMIT = 100

/** Hard ceiling for {@link MemoryServiceApi.list} page size. */
export const MAX_LIST_MEMORIES_LIMIT = 500

/** Ephemeral event type historically used to record per-session extraction cursors. */
export const MEMORY_EXTRACTION_CURSOR_EVENT_TYPE = 'memory.extraction_cursor' as const

/** Default debounce coalescing window merging rapid consecutive turns (5 seconds). */
export const DEFAULT_EXTRACTION_COALESCE_MS = 5_000

/** Minimum confidence required to persist an extracted candidate memory. */
export const DEFAULT_EXTRACTION_MIN_CONFIDENCE = 0.4

/** Maximum confidence permitted for memories extracted from low-trust group/channel chatter. */
export const DEFAULT_MAX_GROUP_CHATTER_CONFIDENCE = 0.65

/** Default maximum number of memories persisted from a single extraction batch. */
export const DEFAULT_MAX_CANDIDATES_PER_BATCH = 8

/** Default per-namespace memory count threshold triggering Dream consolidation. */
export const DEFAULT_DREAM_TRIGGER_COUNT = 100

/** Default hard capacity ceiling enforced per namespace by Dream consolidation. */
export const DEFAULT_MAX_ENTRIES_PER_NAMESPACE = 100

/** Default Jaccard token similarity threshold used to cluster duplicate memories. */
export const DEFAULT_DEDUPE_SIMILARITY_THRESHOLD = 0.65

/** Default confidence threshold below which stale `episode` memories are cold-pruned. */
export const DEFAULT_COLD_PRUNE_CONFIDENCE = 0.3

/** Default inactivity age (30 days) after which low-confidence episodes are cold-pruned. */
export const DEFAULT_COLD_PRUNE_AGE_MS = 30 * 24 * 60 * 60 * 1_000

const HTTP_STATUS_BAD_REQUEST = 400
const MIN_CONFIDENCE = 0
const MAX_CONFIDENCE = 1
const MIN_RECALL_ITEMS = 1
const MAX_RECALL_ITEMS_LIMIT = 50
const MIN_RECALL_TOKENS = 200
const MAX_RECALL_TOKENS_LIMIT = 8_000
const MIN_COALESCE_MS = 50
const MAX_COALESCE_MS = 60_000
const MIN_BATCH_CANDIDATES = 1
const MAX_BATCH_CANDIDATES = 32
const MIN_TRIGGER_COUNT = 1
const MAX_TRIGGER_COUNT = 1_000
const MIN_MAX_ENTRIES = 1
const MAX_MAX_ENTRIES = 2_000
const MIN_SIMILARITY = 0.3
const MAX_SIMILARITY = 1.0
const MILLISECONDS_PER_DAY = 86_400_000
const RECENCY_HALF_LIFE_DAYS = 30
const SCORE_WEIGHT_RELEVANCE = 0.5
const SCORE_WEIGHT_CONFIDENCE = 0.25
const SCORE_WEIGHT_RECENCY = 0.15
const SCORE_WEIGHT_SPECIFICITY = 0.1
const MIN_ASCII_TOKEN_LENGTH = 2
const CJK_BIGRAM_LENGTH = 2
const MEMORY_WRAPPER_OVERHEAD_TOKENS = 12
const MEMORY_LINE_NEWLINE_TOKENS = 1
const MIN_COLD_PRUNE_AGE_MS = 0
const DEFAULT_UTC_OFFSET_MINUTES = 0

const SCOPED_NAMESPACE_ID_PATTERN = /^[^\s:]+:[^\s].*$/
const USER_NAMESPACE_ID_PATTERN = /^[^\s]+$/
const WHITESPACE_PATTERN = /\s/
const ASCII_TOKEN_PATTERN = /[a-z0-9_]+/g
const CJK_SEQUENCE_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]+/g
const NORMALIZE_PUNCTUATION_PATTERN = /[^\p{L}\p{N}]+/gu

/**
 * Authoritative categories stored in long-term memory entries.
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
 * Authoritative `AGENT_MEMORY_*` error codes shared across the long-term memory SPI.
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
 * Zod v4 configuration schema governing memory recall budgets.
 */
export const MemoryServiceConfigSchema = z
  .object({
    recallMaxItems: z
      .number()
      .int()
      .min(MIN_RECALL_ITEMS)
      .max(MAX_RECALL_ITEMS_LIMIT)
      .default(DEFAULT_RECALL_MAX_ITEMS)
      .meta({
        title: '单次召回条数上限',
        description: '每次对话注入上下文的长期记忆最大条目数',
      }),
    recallTokenBudget: z
      .number()
      .int()
      .min(MIN_RECALL_TOKENS)
      .max(MAX_RECALL_TOKENS_LIMIT)
      .default(DEFAULT_RECALL_TOKEN_BUDGET)
      .meta({
        title: '召回 Token 预算',
        description: '长期记忆注入 Prompt 时占用的最大 Token 预算',
        unit: 'tokens',
      }),
  })
  .strict()
  .meta({
    title: '记忆召回参数',
    description: '控制每轮对话召回长期记忆的条数与 Token 预算',
  })

/** Parsed configuration inferred from {@link MemoryServiceConfigSchema}. */
export type MemoryServiceConfig = z.infer<typeof MemoryServiceConfigSchema>

/**
 * Zod v4 configuration schema governing background extraction debouncing and trust boundaries.
 */
export const ExtractionConfigSchema = z
  .object({
    coalesceMs: z
      .number()
      .int()
      .min(MIN_COALESCE_MS)
      .max(MAX_COALESCE_MS)
      .default(DEFAULT_EXTRACTION_COALESCE_MS)
      .meta({
        title: '连续回合防抖窗口',
        description: '合并相邻回合再异步提取记忆的等待时长',
        unit: 'ms',
      }),
    minConfidence: z
      .number()
      .min(MIN_CONFIDENCE)
      .max(MAX_CONFIDENCE)
      .default(DEFAULT_EXTRACTION_MIN_CONFIDENCE)
      .meta({
        title: '最低入库置信度',
        description: '低于该置信度的候选记忆将被丢弃',
      }),
    maxGroupChatterConfidence: z
      .number()
      .min(MIN_CONFIDENCE)
      .max(MAX_CONFIDENCE)
      .default(DEFAULT_MAX_GROUP_CHATTER_CONFIDENCE)
      .meta({
        title: '群聊记忆置信度封顶',
        description: '防止低信任群聊发言覆盖高置信度私聊/管理员记忆',
      }),
    maxCandidatesPerBatch: z
      .number()
      .int()
      .min(MIN_BATCH_CANDIDATES)
      .max(MAX_BATCH_CANDIDATES)
      .default(DEFAULT_MAX_CANDIDATES_PER_BATCH)
      .meta({
        title: '单批提取上限',
        description: '单次后台提取任务最多写入的新记忆条数',
      }),
  })
  .strict()
  .meta({
    title: '回合后自动提取策略',
    description: '控制对话结束后异步提取候选长期记忆的防抖与信任阈值',
  })

/** Parsed extraction configuration inferred from {@link ExtractionConfigSchema}. */
export type ExtractionConfig = z.infer<typeof ExtractionConfigSchema>

/**
 * Zod v4 configuration schema governing Dream deduplication, date anchoring, and cold pruning.
 */
export const DreamConfigSchema = z
  .object({
    dreamTriggerCount: z
      .number()
      .int()
      .min(MIN_TRIGGER_COUNT)
      .max(MAX_TRIGGER_COUNT)
      .default(DEFAULT_DREAM_TRIGGER_COUNT)
      .meta({
        title: '触发归并条数阈值',
        description: '单个命名空间记忆数达到该阈值时触发 Dream 整理',
      }),
    maxEntriesPerNamespace: z
      .number()
      .int()
      .min(MIN_MAX_ENTRIES)
      .max(MAX_MAX_ENTRIES)
      .default(DEFAULT_MAX_ENTRIES_PER_NAMESPACE)
      .meta({
        title: '单命名空间容量上限',
        description: 'Dream 归并后每个隔离命名空间保留的记忆条数上限',
      }),
    similarityThreshold: z
      .number()
      .min(MIN_SIMILARITY)
      .max(MAX_SIMILARITY)
      .default(DEFAULT_DEDUPE_SIMILARITY_THRESHOLD)
      .meta({
        title: '去重相似度阈值',
        description: 'Jaccard 词元相似度高于该值时自动合并重复记忆',
      }),
    coldPruneConfidenceThreshold: z
      .number()
      .min(MIN_CONFIDENCE)
      .max(MAX_CONFIDENCE)
      .default(DEFAULT_COLD_PRUNE_CONFIDENCE)
      .meta({
        title: '冷修剪置信度阈值',
        description: '长期未命中且置信度低于该值的 episode 记忆将被冷清理',
      }),
    coldPruneMaxAgeMs: z
      .number()
      .int()
      .min(MIN_COLD_PRUNE_AGE_MS)
      .default(DEFAULT_COLD_PRUNE_AGE_MS)
      .meta({
        title: '冷修剪不活跃时长',
        description: 'episode 记忆超过该时长未命中时允许被冷清理（默认 30 天）',
        unit: 'ms',
        advanced: true,
      }),
    utcOffsetMinutes: z.number().int().default(DEFAULT_UTC_OFFSET_MINUTES).meta({
      title: '日期锚定 UTC 偏移（分钟）',
      description: '用于将相对时间锚定为绝对日期的时区偏移（东八区为 480）',
      unit: 'min',
      advanced: true,
    }),
  })
  .strict()
  .meta({
    title: 'Dream 定期归并剪枝策略',
    description: '控制重复记忆合并、容量封顶与陈旧记忆冷清理参数',
  })

/** Parsed Dream configuration inferred from {@link DreamConfigSchema}. */
export type DreamConfig = z.infer<typeof DreamConfigSchema>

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
   * {@link MemoryServiceApi.recall} physically forces this to `false` for `user` namespaces.
   */
  readonly allowPrivate: boolean
}

/**
 * Structured multi-namespace recall query accepted by {@link MemoryServiceApi.recall}.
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
 * Immutable domain projection of one persisted memory row.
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
 * Input accepted by {@link MemoryServiceApi.upsert}.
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
 * Query filter accepted by {@link MemoryServiceApi.list}.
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

/** Selected database row shape used by `memory__entries` rows in `@elysia-ai/plugin-memory`. */
export interface AgentMemoryRow {
  readonly id: string
  readonly namespace_type: MemoryNamespaceType
  readonly namespace_id: string
  readonly category: string
  readonly title: string
  readonly content: string
  readonly visibility: string
  readonly confidence: number
  readonly source_session_id: string | null
  readonly last_recalled_at: number | null
  readonly created_at: number
  readonly updated_at: number
}

/**
 * Explicit session provenance attached to every extraction trigger for namespace routing.
 */
export interface ExtractionSessionContext {
  readonly sessionId: string
  readonly scene: MemoryScene
  readonly platform: string
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly userId?: string | null
  /** Originating turn ID when scheduled from a turn-end boundary. */
  readonly turnId?: string
  /** Only privileged/admin sessions may promote memories into the `global` namespace. */
  readonly isAdminSession?: boolean
  /** Allow explicit `visibility: 'public'` user memories when extracted from a DM (`false` default). */
  readonly shouldAllowPublicUserMemoryFromDirect?: boolean
}

/**
 * Candidate memory emitted by a {@link MemoryCandidateExtractorFn} prior to guardrail enforcement.
 */
export interface ExtractedMemoryCandidate {
  readonly namespaceType: MemoryNamespaceType
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly confidence: number
  readonly visibility?: MemoryVisibility
}

/**
 * Input passed to a {@link MemoryCandidateExtractorFn} containing only unextracted dialogue events.
 */
export interface MemoryCandidateExtractorInput {
  readonly context: ExtractionSessionContext
  readonly events: readonly AgentEventRecord[]
  readonly signal: AbortSignal
}

/** Callback extracting structured candidate memories from new dialogue events. */
export type MemoryCandidateExtractorFn = (
  input: MemoryCandidateExtractorInput,
) => Promise<readonly ExtractedMemoryCandidate[]>

/**
 * Public SPI contract implemented by `@elysia-ai/plugin-memory` and exposed via `ctx.agent.memory`.
 */
export interface MemoryServiceApi {
  /** Recall scene-safe, ranked memories within item and token budgets. */
  recall(query: MemoryScopeQuery): Promise<readonly AgentMemoryEntry[]>
  /** Insert or update a validated memory entry. */
  upsert(input: UpsertMemoryInput): Promise<AgentMemoryEntry>
  /** Retrieve a single memory entry by primary ID, or `null` if absent. */
  get(memoryId: string): Promise<AgentMemoryEntry | null>
  /** Permanently delete a memory entry by primary ID. */
  delete(memoryId: string): Promise<boolean>
  /** Alias for {@link delete} supporting semantic forgetting ergonomics. */
  forget(memoryId: string): Promise<boolean>
  /** List persisted memories with fail-closed private filtering. */
  list(query?: ListMemoriesQuery): Promise<readonly AgentMemoryEntry[]>
}

/** Canonical alias for {@link MemoryServiceApi} used across Agent Core SPI signatures. */
export type MemoryProvider = MemoryServiceApi

/**
 * Minimal SPI contract for a background post-turn memory extractor attached to `ctx.agent`.
 */
export interface MemoryExtractorApi {
  readonly isClosed: boolean
  schedule(context: ExtractionSessionContext): void
  extractNow(context: ExtractionSessionContext, signal?: AbortSignal): Promise<unknown>
  flush(sessionId?: string): Promise<readonly unknown[]>
  getCursor(sessionId: string): Promise<number>
  abortAndDrain(timeoutMs?: number): Promise<void>
}

/**
 * Minimal SPI contract for a periodic Dream memory consolidator attached to `ctx.agent`.
 */
export interface DreamConsolidatorApi {
  shouldTriggerForNamespace(namespace: MemoryNamespaceCoordinate): Promise<boolean>
  runForNamespace(namespace: MemoryNamespaceCoordinate): Promise<unknown>
  runDream(namespace?: MemoryNamespaceCoordinate): Promise<unknown>
}

/**
 * Composite bundle passed to `ctx.agent.attachMemoryProvider(...)` by `@elysia-ai/plugin-memory`.
 */
export interface MemoryProviderBundle {
  readonly memory: MemoryServiceApi
  readonly extractor?: MemoryExtractorApi
  readonly dream?: DreamConsolidatorApi
}

/**
 * Generic pluggable context contributor executed during `agent/pre-step` before each LLM call.
 *
 * Designed for long-term memory recall (`@elysia-ai/plugin-memory`), knowledge-base RAG
 * (`plugin-knowledge`), and custom domain context plugins without modifying `@elysia-ai/agent`.
 */
export interface AgentContextContributor {
  /** Stable contributor identifier used for structured diagnostics. */
  readonly id: string
  /** Optional relative priority (lower values execute earlier; default `100`). */
  readonly priority?: number
  /**
   * Produce zero or more system prompt sections to append to `stepCtx.systemSections`.
   *
   * Implementations must respect `stepCtx.signal` and avoid throwing on non-critical failures.
   */
  contribute(stepCtx: AgentStepContext): Awaitable<readonly string[] | string | null | undefined>
}

/**
 * Construct a structured {@link ElysiaError} in {@link ErrorDomain.AGENT} for memory validation errors.
 */
export function createMemoryError(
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
 */
export function formatScopedNamespaceId(platform: string, scopeId: string): string {
  const trimmedPlatform = platform.trim()
  const trimmedScopeId = scopeId.trim()
  if (
    trimmedPlatform.length === 0 ||
    trimmedScopeId.length === 0 ||
    trimmedPlatform.includes(':') ||
    WHITESPACE_PATTERN.test(trimmedPlatform)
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
 * Map a persisted memory database row into a frozen {@link AgentMemoryEntry}.
 */
export function mapMemoryRow(row: AgentMemoryRow): AgentMemoryEntry {
  const category = VALID_MEMORY_CATEGORIES.has(row.category)
    ? (row.category as MemoryCategory)
    : MemoryCategory.FACT
  const visibility: MemoryVisibility =
    row.visibility === MemoryVisibility.PUBLIC
      ? MemoryVisibility.PUBLIC
      : row.visibility === MemoryVisibility.PRIVATE
        ? MemoryVisibility.PRIVATE
        : resolveDefaultMemoryVisibility(row.namespace_type)
  return Object.freeze({
    id: row.id,
    namespaceType: row.namespace_type,
    namespaceId: row.namespace_id,
    category,
    title: row.title,
    content: row.content,
    visibility,
    confidence: row.confidence,
    sourceSessionId: row.source_session_id,
    lastRecalledAt: row.last_recalled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

/**
 * Normalize text for deterministic title/key comparison across languages and punctuation styles.
 */
export function normalizeMemoryKeyText(rawText: string): string {
  return rawText.toLowerCase().replace(NORMALIZE_PUNCTUATION_PATTERN, ' ').trim()
}

/**
 * Extract multilingual search tokens (ASCII words + CJK character bigrams) for relevance scoring.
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
  const trimmedGuildId = input.guildId?.trim() ?? ''
  if (platform.length > 0 && trimmedGuildId.length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.GUILD,
      id: formatScopedNamespaceId(platform, trimmedGuildId),
      allowPrivate: false,
    })
  }
  const trimmedChannelId = input.channelId?.trim() ?? ''
  if (platform.length > 0 && trimmedChannelId.length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.CHANNEL,
      id: formatScopedNamespaceId(platform, trimmedChannelId),
      allowPrivate: false,
    })
  }
  const trimmedUserId = input.userId?.trim() ?? ''
  if (input.shouldIncludePublicUserMemories !== false && trimmedUserId.length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.USER,
      id: trimmedUserId,
      allowPrivate: false,
    })
  }
}

/**
 * Build a scene-safe {@link MemoryScopeQuery} enforcing Elysia-AI's privacy isolation contract.
 */
export function buildMemoryScopeQuery(input: BuildMemoryScopeQueryInput): MemoryScopeQuery {
  const namespaces: MemoryNamespaceSelector[] = [
    { type: MemoryNamespaceType.GLOBAL, id: GLOBAL_NAMESPACE_ID, allowPrivate: false },
  ]

  if (input.scene === MemoryScene.DIRECT) {
    const trimmedUserId = input.userId?.trim() ?? ''
    if (trimmedUserId.length > 0) {
      namespaces.push({
        type: MemoryNamespaceType.USER,
        id: trimmedUserId,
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
 * Convert recalled {@link AgentMemoryEntry} items into {@link MemoryPromptSlotItem} records.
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

/** Validate a {@link MemoryCategory} literal at runtime. */
export function validateMemoryCategory(rawCategory: MemoryCategory): MemoryCategory {
  if (!VALID_MEMORY_CATEGORIES.has(rawCategory)) {
    throw createMemoryError(
      MemoryErrorCode.INVALID_INPUT,
      `Invalid memory category "${String(rawCategory)}"`,
      { category: rawCategory },
    )
  }
  return rawCategory
}

/** Validate a confidence score within `[0, 1]`. */
export function validateMemoryConfidence(rawConfidence: number | undefined): number {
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

/** Validate a required non-empty memory text field (`title` or `content`). */
export function validateMemoryRequiredText(fieldName: string, rawText: string): string {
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

/** Compute weighted recall ranking score combining relevance, confidence, recency, and specificity. */
export function computeMemoryRecallScore(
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

/** Select ranked memories greedily within `maxItems` and `maxTokens` recall budgets. */
export function selectMemoriesWithinBudgets(
  rankedEntries: readonly AgentMemoryEntry[],
  maxItems: number,
  maxTokens: number,
): readonly AgentMemoryEntry[] {
  const selected: AgentMemoryEntry[] = []
  let usedTokens = MEMORY_WRAPPER_OVERHEAD_TOKENS

  for (const entry of rankedEntries) {
    if (selected.length >= maxItems) break
    const line = `- [${entry.namespaceType}/${entry.category}] ${entry.title}: ${entry.content}`
    const lineTokens = estimateTextTokens(line) + MEMORY_LINE_NEWLINE_TOKENS
    if (usedTokens + lineTokens > maxTokens) continue
    selected.push(entry)
    usedTokens += lineTokens
  }
  return selected
}

/** Return `true` when `scene` is a multi-party group or channel conversation. */
export function isGroupLikeMemoryScene(scene: MemoryScene | undefined): boolean {
  return scene === MemoryScene.GROUP || scene === MemoryScene.CHANNEL
}

/** Physically enforce `allowPrivate = false` for `user` namespaces inside group/channel scenes. */
export function resolveEffectiveMemoryAllowPrivate(
  selector: MemoryNamespaceSelector,
  scene: MemoryScene | undefined,
): boolean {
  if (selector.type === MemoryNamespaceType.USER && isGroupLikeMemoryScene(scene)) {
    return false
  }
  return selector.allowPrivate
}
