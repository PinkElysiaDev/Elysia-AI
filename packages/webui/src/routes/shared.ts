/**
 * Shared Zod v4 input/output schemas, constants, and dependency contracts used across
 * built-in control plane RPC route modules (eliminating duplicate definitions per R1).
 */

import {
  ConfigDomainError,
  ConfigErrorCode,
  type Context,
  type Disposable,
  FiberStatus,
  HotReloadLevel,
  isPlainRecord,
  LogLevel,
  type LogRingBuffer,
  type SecretRedactor,
  type StaleWriteError,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel, type RpcManifest, type RpcMethodSpec } from '../contracts/rpc.ts'
import {
  type ControlPlaneAgentSessionSummary,
  type ControlPlaneHealthSnapshot,
  type ControlPlaneTokenUsage,
  type FilterAst,
  type FilterExplainNode,
  type WebuiExplorerTableRegistration,
  WebuiRole,
} from '../contracts/types.ts'
import type { WsTopic } from '../contracts/ws.ts'
import { createServiceUnavailableError } from '../webui-errors.ts'

/** Minimum string length enforced on non-empty identifier and text inputs. */
export const MIN_NON_EMPTY_LENGTH = 1

const DECIMAL_RADIX = 10
const MAX_FILTER_PATTERN_LENGTH = 256
const SCOPE_WILDCARD_ID = '*'
const SCOPE_COLON = ':'
const WHITESPACE_PATTERN = /\s/
const DEFAULT_SESSION_STATUS = 'idle'
const DEFAULT_DB_UNAVAILABLE_CONTEXT = 'Database explorer unavailable'

/**
 * Validate a `(scopeType, scopeId)` pair for dynamic `channel_rules` and `permission_policies`.
 *
 * - `global`: must equal `"*"`
 * - `platform`: bare platform name without whitespace, `"*"`, or `":"`
 * - `guild` / `channel`: qualified `"<platform>:<id>"` format matching runtime lookup keys
 *
 * @param scopeType - Hierarchical scope tier.
 * @param scopeId - Candidate scope identifier.
 * @returns Validation error message, or `null` when valid.
 */
export function validateControlPlaneScopeId(
  scopeType: 'global' | 'platform' | 'guild' | 'channel',
  scopeId: string,
): string | null {
  if (scopeType === 'global') {
    return scopeId === SCOPE_WILDCARD_ID
      ? null
      : `Global scope must use scopeId "${SCOPE_WILDCARD_ID}"`
  }
  if (scopeId.trim().length === 0) {
    return `Scope "${scopeType}" requires a non-empty scopeId`
  }
  if (scopeType === 'platform') {
    if (
      scopeId !== scopeId.trim() ||
      WHITESPACE_PATTERN.test(scopeId) ||
      scopeId === SCOPE_WILDCARD_ID ||
      scopeId.includes(SCOPE_COLON)
    ) {
      return `Platform scopeId must be a bare platform name (e.g. "onebot"), received "${scopeId}"`
    }
    return null
  }
  const colonIdx = scopeId.indexOf(SCOPE_COLON)
  if (colonIdx <= 0) {
    return `Scope "${scopeType}" requires "<platform>:<id>" format (e.g. "onebot:10086"), received "${scopeId}"`
  }
  const platformPart = scopeId.slice(0, colonIdx)
  const entityPart = scopeId.slice(colonIdx + 1)
  if (
    platformPart !== platformPart.trim() ||
    WHITESPACE_PATTERN.test(platformPart) ||
    entityPart.length === 0 ||
    entityPart !== entityPart.trim()
  ) {
    return `Scope "${scopeType}" requires "<platform>:<id>" format (e.g. "onebot:10086"), received "${scopeId}"`
  }
  return null
}

/** Attach a Zod custom validation issue on `scopeId` when `(scopeType, scopeId)` is malformed. */
export function addScopedTargetValidationIssue(
  value: {
    readonly scopeType: 'global' | 'platform' | 'guild' | 'channel'
    readonly scopeId: string
  },
  issueCtx: z.RefinementCtx,
): void {
  const errorMessage = validateControlPlaneScopeId(value.scopeType, value.scopeId)
  if (errorMessage !== null) {
    issueCtx.addIssue({
      code: 'custom',
      path: ['scopeId'],
      message: errorMessage,
    })
  }
}

/** Shared strict empty-object input schema accepted by zero-argument RPC methods. */
export const EmptyInputSchema = z.object({}).strict().prefault({})

/** Shared Zod v4 schema for structured kernel log severity levels. */
export const LogLevelSchema = z.enum([
  LogLevel.TRACE,
  LogLevel.DEBUG,
  LogLevel.INFO,
  LogLevel.WARN,
  LogLevel.ERROR,
  LogLevel.FATAL,
])

/** Shared Zod v4 schema for pure string plugin fiber lifecycle states. */
export const FiberStatusSchema = z.enum([
  FiberStatus.PENDING,
  FiberStatus.LOADING,
  FiberStatus.ACTIVE,
  FiberStatus.FAILED,
  FiberStatus.UNLOADING,
  FiberStatus.DISPOSED,
])

/** Shared Zod v4 output schema for a single redacted log entry. */
export const LogEntryOutputSchema = z
  .object({
    seq: z.number().int().min(0),
    timestamp: z.number(),
    level: LogLevelSchema,
    scope: z.string(),
    message: z.string(),
    fiberId: z.string().optional(),
    plugin: z.string().optional(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
    sessionId: z.string().optional(),
    turnId: z.string().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

/** Shared Zod v4 output schema for a plugin entry diagnostic object. */
const EntryDiagnosticOutputSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    stack: z.string().optional(),
    missingServices: z.array(z.string()).optional(),
    occurredAt: z.number(),
  })
  .strict()

/** Shared Zod v4 output schema for a single declarative plugin runtime record. */
export const EntryRecordOutputSchema = z
  .object({
    id: z.string(),
    plugin: z.string(),
    group: z.string().optional(),
    enabled: z.boolean(),
    required: z.boolean(),
    whenMatched: z.boolean(),
    status: FiberStatusSchema,
    epoch: z.number().int().min(0),
    reloadCount: z.number().int().min(0),
    diagnostic: EntryDiagnosticOutputSchema.optional(),
    updatedAt: z.number(),
  })
  .strict()

/** Shared Zod v4 output schema for {@link ControlPlaneHealthSnapshot}. */
export const ControlPlaneHealthOutputSchema = z
  .object({
    status: z.enum(['ok', 'degraded', 'shutting_down']),
    serverEpoch: z.string(),
    uptimeMs: z.number().min(0),
    services: z.record(z.string(), z.enum(['active', 'loading', 'unavailable'])),
    fibers: z
      .object({
        active: z.number().int().min(0),
        pending: z.number().int().min(0),
        failed: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()

const RpcManifestEntryOutputSchema = z
  .object({
    namespace: z.string(),
    method: z.string(),
    summary: z.string(),
    access: z.enum([RpcAccessLevel.OWNER, RpcAccessLevel.OBSERVER, RpcAccessLevel.PUBLIC]),
    available: z.boolean(),
    missingServices: z.array(z.string()),
  })
  .strict()

const WebuiSlotOutputSchema = z
  .object({
    pluginId: z.string(),
    slotId: z.string(),
    targetSlot: z.string(),
    title: z.string(),
    order: z.number().optional(),
    assetHash: z.string(),
    kind: z.enum(['schema-widget', 'mcp-app']),
    mcpAppId: z.string().optional(),
  })
  .strict()

const McpAppManifestEntryOutputSchema = z
  .object({
    pluginId: z.string(),
    appId: z.string(),
    title: z.string(),
    entryUrl: z.string(),
    allowedRpcs: z.array(z.string()),
    assetHash: z.string(),
  })
  .strict()

const WebuiNavPageOutputSchema = z
  .object({
    id: z.string(),
    pluginId: z.string(),
    title: z.string(),
    icon: z.string().optional(),
    order: z.number().optional(),
    section: z.enum(['workspace', 'plugins', 'system', 'extensions']).optional(),
    builtinRoute: z.string().optional(),
    targetPlugin: z.string().optional(),
    targetTab: z.string().optional(),
    entryUrl: z.string().optional(),
    sandbox: z.enum(['inline-esm', 'iframe-mcp']).optional(),
  })
  .strict()

/** Shared Zod v4 output schema for {@link RpcManifest}. */
export const RpcManifestOutputSchema = z
  .object({
    apiVersion: z.literal(1),
    serverEpoch: z.string(),
    clientBuildHash: z.string(),
    principalRole: z.enum([WebuiRole.OWNER, WebuiRole.OBSERVER]),
    methods: z.array(RpcManifestEntryOutputSchema),
    slots: z.array(WebuiSlotOutputSchema),
    navPages: z.array(WebuiNavPageOutputSchema).optional(),
    mcpApps: z.array(McpAppManifestEntryOutputSchema),
    capabilities: z
      .object({
        hasMemory: z.boolean(),
        hasMcp: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()

/** Shared Zod v4 output schema for redacted RFC 6902 config patch entries. */
export const RedactedPatchItemOutputSchema = z
  .object({
    op: z.enum(['add', 'remove', 'replace']),
    path: z.string(),
    value: z.unknown().optional(),
  })
  .strict()

/** Shared Zod v4 output schema for enriched JSONC config validation issues. */
export const ConfigValidationIssueOutputSchema = z
  .object({
    code: z.string(),
    filePath: z.string(),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    jsonPointer: z.string(),
    message: z.string(),
    suggestion: z.string().optional(),
  })
  .strict()

/** Shared Zod v4 output schema for a secret-masked configuration snapshot. */
export const ConfigMaskedOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    rawJsonc: z.string(),
    data: z.record(z.string(), z.unknown()),
    secretKeys: z.array(z.string()),
  })
  .strict()

/** Shared Zod v4 output schema for hot-reload classification tiers. */
export const HotReloadLevelOutputSchema = z.enum([
  HotReloadLevel.L0_HOT_READ,
  HotReloadLevel.L1_SUBTREE_RELOAD,
  HotReloadLevel.L2_PROCESS_RESTART,
])

/** Shared Zod v4 schema for whitelisted Filter AST field identifiers. */
export const FilterFieldSchema = z.enum([
  'platform',
  'botId',
  'scene',
  'guildId',
  'channelId',
  'threadId',
  'userId',
  'platformUid',
  'isDirect',
  'isSelf',
  'isBot',
  'isMentionedSelf',
  'locale',
  'text',
  'principal.level',
  'principal.levelId',
])

const FilterPrimitiveValueSchema = z.union([z.string(), z.number().finite(), z.boolean()])

/** Shared Zod v4 discriminated union schema validating {@link FilterAst} nodes. */
export const FilterAstSchema: z.ZodType<FilterAst> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z
      .object({
        op: z.literal('and'),
        children: z.array(FilterAstSchema).min(MIN_NON_EMPTY_LENGTH),
      })
      .strict(),
    z
      .object({
        op: z.literal('or'),
        children: z.array(FilterAstSchema).min(MIN_NON_EMPTY_LENGTH),
      })
      .strict(),
    z.object({ op: z.literal('not'), child: FilterAstSchema }).strict(),
    z
      .object({
        op: z.literal('eq'),
        field: FilterFieldSchema,
        value: FilterPrimitiveValueSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('neq'),
        field: FilterFieldSchema,
        value: FilterPrimitiveValueSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('in'),
        field: FilterFieldSchema,
        values: z.array(z.union([z.string(), z.number().finite()])).min(MIN_NON_EMPTY_LENGTH),
      })
      .strict(),
    z
      .object({
        op: z.literal('nin'),
        field: FilterFieldSchema,
        values: z.array(z.union([z.string(), z.number().finite()])).min(MIN_NON_EMPTY_LENGTH),
      })
      .strict(),
    z
      .object({ op: z.literal('gt'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('gte'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('lt'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('lte'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({
        op: z.literal('starts_with'),
        field: FilterFieldSchema,
        value: z.string(),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('contains'),
        field: FilterFieldSchema,
        value: z.string(),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('glob'),
        field: FilterFieldSchema,
        pattern: z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_FILTER_PATTERN_LENGTH),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z.object({ op: z.literal('is_null'), field: FilterFieldSchema }).strict(),
    z.object({ op: z.literal('not_null'), field: FilterFieldSchema }).strict(),
    z
      .object({
        op: z.literal('regex'),
        field: FilterFieldSchema,
        pattern: z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_FILTER_PATTERN_LENGTH),
        flags: z.enum(['', 'i']).optional(),
      })
      .strict(),
  ]),
)

/** Shared Zod v4 schema for hierarchical scope tiers (`global`, `platform`, `guild`, `channel`). */
export const RuleScopeTypeSchema = z.enum(['global', 'platform', 'guild', 'channel'])

/** Shared Zod v4 schema for six-state multi-bot channel routing modes. */
export const ChannelRoutingModeSchema = z.enum([
  'inherit',
  'shared',
  'mention-only',
  'primary-bot',
  'exclusive-auto',
  'disabled',
])

/** Shared Zod v4 output schema for a persisted dynamic filter rule row (`channel_rules`). */
export const ChannelRuleOutputSchema = z
  .object({
    id: z.string(),
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string(),
    pluginId: z.string(),
    enabled: z.boolean(),
    filter: FilterAstSchema.nullable(),
    updatedBy: z.string(),
    updatedAt: z.number(),
  })
  .strict()

/** Shared Zod v4 output schema for a recursive {@link FilterExplainNode} tree. */
export const FilterExplainNodeOutputSchema: z.ZodType<FilterExplainNode> = z.lazy(() =>
  z
    .object({
      op: z.enum([
        'and',
        'or',
        'not',
        'eq',
        'neq',
        'in',
        'nin',
        'gt',
        'gte',
        'lt',
        'lte',
        'starts_with',
        'contains',
        'glob',
        'is_null',
        'not_null',
        'regex',
      ]),
      matched: z.boolean(),
      field: FilterFieldSchema.optional(),
      actualValue: z.unknown().optional(),
      expected: z.unknown().optional(),
      isShortCircuited: z.boolean().optional(),
      reason: z.string(),
      children: z.array(FilterExplainNodeOutputSchema).optional(),
    })
    .strict(),
)

/** Shared Zod v4 output schema for an Agent approval item. */
export const ApprovalItemOutputSchema = z
  .object({
    id: z.string(),
    sessionId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    normalizedArgs: z.record(z.string(), z.unknown()),
    riskLevel: z.string(),
    requestedByUserId: z.string().nullable(),
    justification: z.string().optional(),
    status: z.string(),
    resolvedByUserId: z.string().nullable(),
    expiresAt: z.number(),
    createdAt: z.number(),
    resolvedAt: z.number().nullable(),
  })
  .strict()

/** Shared Zod v4 output schema for mutually exclusive Agent session token usage totals. */
export const TokenUsageOutputSchema = z
  .object({
    uncachedInput: z.number().int().min(0),
    cacheRead: z.number().int().min(0),
    cacheWrite: z.number().int().min(0),
    output: z.number().int().min(0),
    reasoning: z.number().int().min(0),
  })
  .strict()

/** Shared Zod v4 output schema for a read-only Agent session summary row. */
export const AgentSessionSummaryOutputSchema = z
  .object({
    id: z.string(),
    conversationKey: z.string(),
    platform: z.string(),
    botId: z.string(),
    channelId: z.string(),
    threadId: z.string().nullable(),
    ownerUserId: z.string().nullable(),
    modelId: z.string(),
    title: z.string().nullable().optional(),
    status: z.string(),
    lastSeq: z.number().int().min(0),
    tokenUsage: TokenUsageOutputSchema.optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict()

/** Optional control-plane host hooks exposed on `ctx.webui` (such as controlled L2 restart). */
export interface OptionalWebuiControlTargetLike {
  /** Trigger controlled L2 restart via attached CLI supervisor; returns `false` if unavailable. */
  readonly requestL2Restart?: (reason: string) => Promise<boolean>
}

/** Shared dependencies injected into built-in RPC registration modules. */
export interface BuiltinRpcRegistrationDeps {
  readonly ctx: Context
  readonly rootDir?: string
  readonly registerRpc: <TInput, TOutput>(spec: RpcMethodSpec<TInput, TOutput>) => Disposable
  readonly broadcast?: (topic: WsTopic, payload: unknown) => number
  readonly getHealthSnapshot: () => ControlPlaneHealthSnapshot
  readonly getManifest: (role: WebuiRole) => RpcManifest
  readonly logBuffer: LogRingBuffer | undefined
  readonly redactor: SecretRedactor
  readonly backupDir: string | undefined
  readonly webui?: OptionalWebuiControlTargetLike
  readonly listExtraExplorerTables?: () => readonly WebuiExplorerTableRegistration[]
}

/**
 * Parse a non-negative decimal integer offset cursor string, falling back to `0`.
 *
 * @param cursor - Optional pagination cursor representing a row offset.
 * @returns Non-negative integer offset.
 */
export function parseOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const parsed = Number.parseInt(cursor, DECIMAL_RADIX)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function readNonNegativeTokenInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}

function readNullableString(primary: unknown, fallback?: unknown): string | null {
  if (typeof primary === 'string') return primary
  return typeof fallback === 'string' ? fallback : null
}

function readFiniteNumberOrZero(primary: unknown, fallback?: unknown): number {
  if (typeof primary === 'number' && Number.isFinite(primary)) return primary
  return typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 0
}

/**
 * Parse a persisted `token_usage_json` string or in-memory `SessionTokenUsageTotals` /
 * `TokenUsageBuckets` object into a normalized {@link ControlPlaneTokenUsage} summary.
 *
 * Accepts either `uncachedInput` or `input` as the uncached input token field.
 *
 * @param raw - Raw JSON string or object from `agent_sessions` or `AgentSessionRecord`.
 * @returns Normalized token usage object, or `undefined` when absent or invalid.
 */
export function parseSessionTokenUsage(raw: unknown): ControlPlaneTokenUsage | undefined {
  let candidate: unknown = raw
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    if (trimmed.length === 0) return undefined
    try {
      candidate = JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }
  if (!isPlainRecord(candidate)) {
    return undefined
  }
  return {
    uncachedInput: readNonNegativeTokenInt(candidate.uncachedInput ?? candidate.input),
    cacheRead: readNonNegativeTokenInt(candidate.cacheRead),
    cacheWrite: readNonNegativeTokenInt(candidate.cacheWrite),
    output: readNonNegativeTokenInt(candidate.output),
    reasoning: readNonNegativeTokenInt(candidate.reasoning),
  }
}

/**
 * Map either an in-memory camelCase `AgentSessionRecord` or a snake_case `agent_sessions`
 * database row into a normalized {@link ControlPlaneAgentSessionSummary}.
 *
 * @param record - Session record from `ctx.agent` or Kysely `selectFrom('agent_sessions')`.
 * @returns Normalized read-only session summary.
 */
export function mapAgentSessionSummary(
  record: Readonly<Record<string, unknown>>,
): ControlPlaneAgentSessionSummary {
  const tokenUsage = parseSessionTokenUsage(record.tokenUsage ?? record.token_usage_json)
  return {
    id: String(record.id ?? ''),
    conversationKey: String(record.conversationKey ?? record.conversation_key ?? ''),
    platform: String(record.platform ?? ''),
    botId: String(record.botId ?? record.bot_id ?? ''),
    channelId: String(record.channelId ?? record.channel_id ?? ''),
    threadId: readNullableString(record.threadId, record.thread_id),
    ownerUserId: readNullableString(record.ownerUserId, record.owner_user_id),
    modelId: String(record.modelId ?? record.model_id ?? ''),
    title: readNullableString(record.title),
    status: String(record.status ?? DEFAULT_SESSION_STATUS),
    lastSeq: readFiniteNumberOrZero(record.lastSeq, record.last_seq),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    createdAt: readFiniteNumberOrZero(record.createdAt, record.created_at),
    updatedAt: readFiniteNumberOrZero(record.updatedAt, record.updated_at),
  }
}

/**
 * Map a raw `agent_sessions` database row into a {@link ControlPlaneAgentSessionSummary}.
 *
 * @param row - Raw database row returned by optional Kysely `selectFrom('agent_sessions')`.
 * @returns Normalized read-only session summary.
 */
export function mapAgentSessionDbRow(
  row: Readonly<Record<string, unknown>>,
): ControlPlaneAgentSessionSummary {
  return mapAgentSessionSummary(row)
}

/**
 * Wrap an optional read-only database query so connection closures or reload failures
 * translate cleanly into HTTP `503 KERNEL_SERVICE_UNAVAILABLE (retryable: true)`.
 *
 * @param task - Asynchronous database query closure.
 * @param errorContext - Human-readable subsystem label for diagnostics.
 * @returns Resolved query outcome.
 */
export async function runWithDbUnavailableTranslation<TResult>(
  task: () => Promise<TResult>,
  errorContext: string = DEFAULT_DB_UNAVAILABLE_CONTEXT,
): Promise<TResult> {
  try {
    return await task()
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'Database query failed'
    throw createServiceUnavailableError('db', `${errorContext}: ${reason}`)
  }
}

/**
 * Enrich a kernel {@link StaleWriteError} (409) with the latest masked config snapshot
 * so control-plane clients can render three-way conflict recovery UI.
 *
 * @param error - Thrown optimistic-concurrency conflict error.
 * @param deps - Shared control-plane route dependencies.
 * @returns Structured {@link ConfigDomainError} preserving HTTP 409 and `CONFIG_CONFLICT`.
 */
export function enrichStaleWriteError(
  error: StaleWriteError,
  deps: BuiltinRpcRegistrationDeps,
): ConfigDomainError {
  const latestSnapshot = deps.ctx.config.getMaskedSnapshot()
  return new ConfigDomainError({
    name: 'StaleWriteError',
    code: ConfigErrorCode.CONFLICT,
    message: error.message,
    httpStatus: error.httpStatus,
    retryable: true,
    details: {
      expectedRev: error.expectedRev,
      currentRev: error.currentRev,
      conflictPointers: error.conflictPointers,
      latestSnapshot,
    },
    cause: error,
  })
}
