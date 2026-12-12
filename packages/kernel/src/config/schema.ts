import { z } from 'zod'
import { compileWhenExpression } from '../loader/when-evaluator.ts'
import {
  type ConfigFieldMeta,
  type ElysiaRootConfig,
  HotReloadLevel,
  type JsonPath,
  type PermissionLevelConfig,
  WhenEvalError,
} from './types.ts'

const SCHEMA_VERSION_CURRENT = 1

const DEFAULT_PREFIXES: readonly string[] = ['/', '.']
const DEFAULT_NICKNAMES: readonly string[] = ['爱莉', 'Elysia']
const DEFAULT_LOCALE = 'zh-CN'
const DEFAULT_SELF_MESSAGE_POLICY = 'observe-only' as const
const DEFAULT_FAILOVER_GRACE_MS = 30_000

const DEFAULT_MAX_SELF_ECHO_HOPS = 2
const MAX_SELF_ECHO_HOPS_LIMIT = 16
const DEFAULT_ECHO_WINDOW_MS = 15_000
const MIN_ECHO_WINDOW_MS = 1_000
const MAX_ECHO_WINDOW_MS = 120_000
const DEFAULT_PROMPT_TIMEOUT_MS = 60_000
const MIN_PROMPT_TIMEOUT_MS = 5_000
const MAX_PROMPT_TIMEOUT_MS = 600_000

const DEFAULT_FUZZY_MAX_DISTANCE = 2
const MIN_FUZZY_MAX_DISTANCE = 1
const MAX_FUZZY_MAX_DISTANCE = 3

const DEFAULT_FILTER_MAX_DEPTH = 16
const MIN_FILTER_MAX_DEPTH = 4
const MAX_FILTER_MAX_DEPTH = 32
const DEFAULT_FILTER_MAX_NODES = 1_024
const MIN_FILTER_MAX_NODES = 64
const MAX_FILTER_MAX_NODES = 4_096
const DEFAULT_FILTER_MAX_SET_SIZE = 50_000
const MIN_FILTER_MAX_SET_SIZE = 1
const MAX_FILTER_MAX_SET_SIZE = 500_000
const DEFAULT_FILTER_MAX_REGEX_INPUT_LENGTH = 4_096
const MIN_FILTER_MAX_REGEX_INPUT_LENGTH = 256
const MAX_FILTER_MAX_REGEX_INPUT_LENGTH = 16_384

const DEFAULT_OUTBOUND_MODERATION_ACTION = 'redact' as const
const DEFAULT_OUTBOUND_REPLACEMENT_TEXT = '[已过滤]'
const MAX_OUTBOUND_RULES = 256
const MAX_OUTBOUND_RULE_LENGTH = 512

const DEFAULT_IDENTITY_CACHE_MAX_SIZE = 10_000
const MIN_IDENTITY_CACHE_MAX_SIZE = 256
const MAX_IDENTITY_CACHE_MAX_SIZE = 100_000
const DEFAULT_IDENTITY_CACHE_TTL_MS = 60_000
const MIN_IDENTITY_CACHE_TTL_MS = 5_000
const MAX_IDENTITY_CACHE_TTL_MS = 600_000
const DEFAULT_IDENTITY_BIND_CODE_TTL_MS = 300_000
const MIN_IDENTITY_BIND_CODE_TTL_MS = 30_000
const MAX_IDENTITY_BIND_CODE_TTL_MS = 900_000

const DEFAULT_SCHEDULER_TICK_INTERVAL_MS = 1_000
const MIN_SCHEDULER_TICK_INTERVAL_MS = 500
const MAX_SCHEDULER_TICK_INTERVAL_MS = 10_000
const DEFAULT_SCHEDULER_TIMEZONE = 'Asia/Shanghai'
const DEFAULT_SCHEDULER_MISFIRE_POLICY = 'catch-up-once' as const
const DEFAULT_SCHEDULER_MAX_RETRIES = 3
const MAX_SCHEDULER_MAX_RETRIES = 10
const DEFAULT_SCHEDULER_JOB_TIMEOUT_MS = 60_000
const MIN_SCHEDULER_JOB_TIMEOUT_MS = 1_000
const MAX_SCHEDULER_JOB_TIMEOUT_MS = 600_000
const DEFAULT_SCHEDULER_MAX_REMINDERS_PER_USER = 20
const MIN_SCHEDULER_MAX_REMINDERS_PER_USER = 1
const MAX_SCHEDULER_MAX_REMINDERS_PER_USER = 500
const DEFAULT_SCHEDULER_LEASE_TIMEOUT_MS = 300_000
const MIN_SCHEDULER_LEASE_TIMEOUT_MS = 5_000
const MAX_SCHEDULER_LEASE_TIMEOUT_MS = 3_600_000
const DEFAULT_SCHEDULER_BATCH_SIZE = 20
const MIN_SCHEDULER_BATCH_SIZE = 1
const MAX_SCHEDULER_BATCH_SIZE = 200

const DEFAULT_LOG_LEVEL = 'info' as const
const DEFAULT_LOG_RING_BUFFER_SIZE = 1_000
const MIN_LOG_RING_BUFFER_SIZE = 100
const MAX_LOG_RING_BUFFER_SIZE = 20_000
const DEFAULT_LOG_MAX_FILE_SIZE_MB = 50
const MIN_LOG_MAX_FILE_SIZE_MB = 1
const MAX_LOG_MAX_FILE_SIZE_MB = 1_024
const DEFAULT_LOG_MAX_DAYS = 14
const MIN_LOG_MAX_DAYS = 1
const MAX_LOG_MAX_DAYS = 365
const DEFAULT_OTEL_SERVICE_NAME = 'elysia-ai'

const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 8_000
const DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS = 15_000
const MIN_SHUTDOWN_HARD_TIMEOUT_MS = 1_000

const DEFAULT_DATABASE_DIALECT = 'sqlite' as const
const DEFAULT_DATABASE_URL = 'file:./data/elysia.db'
const DEFAULT_DATABASE_POOL_MAX = 10
const MIN_DATABASE_POOL_MAX = 1
const MAX_DATABASE_POOL_MAX = 200

const DEFAULT_WEBUI_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_WEBUI_BASE_PATH = '/'
const MIN_PORT_NUMBER = 1
const MAX_PORT_NUMBER = 65_535
const DEFAULT_WEBUI_AUTH_MODE = 'token' as const
const MIN_WEBUI_SESSION_TTL_MS = 300_000
const DEFAULT_WEBUI_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000
const MIN_WEBUI_UPLOAD_BYTES = 1_024
const DEFAULT_WEBUI_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const MIN_WEBUI_WS_HEARTBEAT_MS = 5_000
const DEFAULT_WEBUI_WS_HEARTBEAT_MS = 20_000
const MIN_WEBUI_WS_REPLAY_BUFFER_SIZE = 200
const MAX_WEBUI_WS_REPLAY_BUFFER_SIZE = 20_000
const DEFAULT_WEBUI_WS_REPLAY_BUFFER_SIZE = 2_000
const MIN_WEBUI_WS_MAX_BUFFERED_BYTES = 65_536
const DEFAULT_WEBUI_WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024
const MIN_WEBUI_WS_VOLATILE_BUFFERED_BYTES = 16_384
const DEFAULT_WEBUI_WS_VOLATILE_BUFFERED_BYTES = 256 * 1024

const DEFAULT_AGENT_MODEL = 'anthropic/claude-sonnet-4-5'
const DEFAULT_AGENT_MAX_STEPS = 24
const MIN_AGENT_MAX_STEPS = 1
const MAX_AGENT_MAX_STEPS = 200
const DEFAULT_AGENT_MAX_CONCURRENT_TURNS = 8
const MIN_AGENT_MAX_CONCURRENT_TURNS = 1
const MAX_AGENT_MAX_CONCURRENT_TURNS = 256
const DEFAULT_AGENT_TEMPERATURE = 0.7
const MIN_AGENT_TEMPERATURE = 0
const MAX_AGENT_TEMPERATURE = 2
const DEFAULT_AGENT_APPROVAL_TIMEOUT_MS = 300_000
const MIN_AGENT_APPROVAL_TIMEOUT_MS = 1_000

const DEFAULT_AGENT_MAX_AUTO_CONTINUATIONS = 3
const MAX_AGENT_MAX_AUTO_CONTINUATIONS = 10
const DEFAULT_AGENT_MAX_REACTIVE_COMPACTS = 2
const MAX_AGENT_MAX_REACTIVE_COMPACTS = 5
const DEFAULT_AGENT_MIN_RECLAIM_RATIO = 0.15
const MIN_AGENT_MIN_RECLAIM_RATIO = 0.05
const MAX_AGENT_MIN_RECLAIM_RATIO = 0.9
const DEFAULT_AGENT_MAX_STOP_HOOK_RETRIES = 2
const MAX_AGENT_MAX_STOP_HOOK_RETRIES = 5
const DEFAULT_AGENT_LLM_TIMEOUT_MS = 120_000
const MIN_AGENT_LLM_TIMEOUT_MS = 1_000
const MAX_AGENT_LLM_TIMEOUT_MS = 600_000
const DEFAULT_AGENT_LLM_TRANSIENT_RETRIES = 2
const MAX_AGENT_LLM_TRANSIENT_RETRIES = 10
const DEFAULT_AGENT_MAX_QUEUED_SESSIONS = 128
const MIN_AGENT_MAX_QUEUED_SESSIONS = 1
const MAX_AGENT_MAX_QUEUED_SESSIONS = 4_096
const DEFAULT_AGENT_SHUTDOWN_GRACE_MS = 10_000
const MIN_AGENT_SHUTDOWN_GRACE_MS = 100
const MAX_AGENT_SHUTDOWN_GRACE_MS = 60_000

const DEFAULT_AGENT_SPILL_THRESHOLD_BYTES = 16_384
const MIN_AGENT_SPILL_THRESHOLD_BYTES = 1_024
const MAX_AGENT_SPILL_THRESHOLD_BYTES = 1_048_576
const DEFAULT_AGENT_SPILL_PREVIEW_CHARS = 2_000
const MIN_AGENT_SPILL_PREVIEW_CHARS = 200
const MAX_AGENT_SPILL_PREVIEW_CHARS = 8_000

const DEFAULT_MICROCOMPACT_KEEP_RECENT = 4
const MIN_MICROCOMPACT_KEEP_RECENT = 1
const MAX_MICROCOMPACT_KEEP_RECENT = 32
const DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT = 2_048
const MIN_MICROCOMPACT_INLINE_CHAR_LIMIT = 256
const MAX_MICROCOMPACT_INLINE_CHAR_LIMIT = 16_384

const DEFAULT_COMPACTION_AUTO_RATIO = 0.75
const MIN_COMPACTION_AUTO_RATIO = 0.4
const MAX_COMPACTION_AUTO_RATIO = 0.95
const DEFAULT_COMPACTION_KEEP_TAIL_TURNS = 4
const MAX_COMPACTION_KEEP_TAIL_TURNS = 20

const DEFAULT_MEMORY_RECALL_MAX_ITEMS = 12
const MIN_MEMORY_RECALL_MAX_ITEMS = 1
const MAX_MEMORY_RECALL_MAX_ITEMS = 50
const DEFAULT_MEMORY_RECALL_TOKEN_BUDGET = 1_500
const MIN_MEMORY_RECALL_TOKEN_BUDGET = 200
const MAX_MEMORY_RECALL_TOKEN_BUDGET = 8_000
const DEFAULT_MEMORY_EXTRACTION_COALESCE_MS = 5_000
const MIN_MEMORY_EXTRACTION_COALESCE_MS = 50
const MAX_MEMORY_EXTRACTION_COALESCE_MS = 60_000
const DEFAULT_MEMORY_DREAM_TRIGGER_COUNT = 100
const MIN_MEMORY_DREAM_TRIGGER_COUNT = 1
const MAX_MEMORY_DREAM_TRIGGER_COUNT = 1_000

const DEFAULT_AGENT_TOOL_TIMEOUT_MS = 30_000
const MIN_AGENT_TOOL_TIMEOUT_MS = 50
const MAX_AGENT_TOOL_TIMEOUT_MS = 300_000
const DEFAULT_AGENT_MAX_PARALLEL_TOOLS = 6
const MIN_AGENT_MAX_PARALLEL_TOOLS = 1
const MAX_AGENT_MAX_PARALLEL_TOOLS = 32
const DEFAULT_AGENT_EAGER_TOOL_SOFT_LIMIT = 15
const MIN_AGENT_EAGER_TOOL_SOFT_LIMIT = 1
const MAX_AGENT_EAGER_TOOL_SOFT_LIMIT = 50
const DEFAULT_AGENT_APPROVAL_SWEEP_MS = 5_000
const MIN_AGENT_APPROVAL_SWEEP_MS = 1_000
const MAX_AGENT_APPROVAL_SWEEP_MS = 60_000

const DEFAULT_SANDBOX_MODE = 'off' as const
const DEFAULT_SANDBOX_DENIED_PATHS: readonly string[] = [
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/.kube',
  '~/.docker',
  '~/.npmrc',
  '~/.netrc',
  '~/.git-credentials',
  'data/secrets.json',
  'data/webui-auth.json',
]

const DEFAULT_AGENT_SKILL_ROOTS: readonly string[] = ['skills', '.elysia/skills', '.agents/skills']
const DEFAULT_AGENT_SKILL_INDEX_TOKEN_BUDGET = 800
const MIN_AGENT_SKILL_INDEX_TOKEN_BUDGET = 200
const MAX_AGENT_SKILL_INDEX_TOKEN_BUDGET = 4_000

const MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MCP_NAMESPACE_SEPARATOR = '__'
const DEFAULT_MCP_ISOLATION = 'workspace' as const
const DEFAULT_MCP_CALL_TIMEOUT_MS = 45_000
const MIN_MCP_CALL_TIMEOUT_MS = 1_000
const MAX_MCP_CALL_TIMEOUT_MS = 300_000
const DEFAULT_MCP_MAX_RECONNECT_ATTEMPTS = 8
const MAX_MCP_MAX_RECONNECT_ATTEMPTS = 20

const DEFAULT_SUBAGENT_PROFILE_ROOTS: readonly string[] = ['.elysia/agents', '.agents/agents']
const DEFAULT_SUBAGENT_MAX_CONCURRENT = 8
const MIN_SUBAGENT_MAX_CONCURRENT = 1
const MAX_SUBAGENT_MAX_CONCURRENT = 64
const DEFAULT_SUBAGENT_MAX_DEPTH = 1
const MAX_SUBAGENT_MAX_DEPTH = 5
const DEFAULT_SUBAGENT_DEFAULT_MAX_STEPS = 12
const MIN_SUBAGENT_DEFAULT_MAX_STEPS = 1
const MAX_SUBAGENT_DEFAULT_MAX_STEPS = 50

const DEFAULT_FUSION_MODE = 'standard' as const
const DEFAULT_FUSION_ROUTING_MODE = 'channel_shared' as const
const DEFAULT_FUSION_BUSY_POLICY = 'steer_or_followup' as const
const DEFAULT_FUSION_TRIGGER_NICKNAMES: readonly string[] = ['elysia', '爱莉希雅']
const DEFAULT_FUSION_AMBIENT_MAX_MESSAGES = 20
const MIN_FUSION_AMBIENT_MAX_MESSAGES = 1
const MAX_FUSION_AMBIENT_MAX_MESSAGES = 100
const DEFAULT_FUSION_AMBIENT_MAX_AGE_MS = 900_000
const MIN_FUSION_AMBIENT_MAX_AGE_MS = 30_000
const MAX_FUSION_AMBIENT_MAX_AGE_MS = 3_600_000
const DEFAULT_FUSION_AMBIENT_MAX_CHARS = 300
const MIN_FUSION_AMBIENT_MAX_CHARS = 50
const MAX_FUSION_AMBIENT_MAX_CHARS = 2_000
const DEFAULT_FUSION_AMBIENT_MAX_CHANNELS = 1_000
const MIN_FUSION_AMBIENT_MAX_CHANNELS = 10
const MAX_FUSION_AMBIENT_MAX_CHANNELS = 10_000
const DEFAULT_FUSION_COALESCE_WINDOW_MS = 1_000
const MAX_FUSION_COALESCE_WINDOW_MS = 5_000
const DEFAULT_FUSION_COALESCE_MAX_WAIT_MS = 3_000
const MIN_FUSION_COALESCE_MAX_WAIT_MS = 500
const MAX_FUSION_COALESCE_MAX_WAIT_MS = 10_000
const DEFAULT_FUSION_STREAM_EDIT_THROTTLE_MS = 700
const MIN_FUSION_STREAM_EDIT_THROTTLE_MS = 200
const MAX_FUSION_STREAM_EDIT_THROTTLE_MS = 5_000
const DEFAULT_FUSION_STREAM_CHUNK_MAX_CHARS = 1_800
const MIN_FUSION_STREAM_CHUNK_MAX_CHARS = 400
const MAX_FUSION_STREAM_CHUNK_MAX_CHARS = 4_000
const DEFAULT_FUSION_RATE_LIMIT_INTERVAL_MS = 1_000
const MIN_FUSION_RATE_LIMIT_INTERVAL_MS = 100
const MAX_FUSION_RATE_LIMIT_INTERVAL_MS = 10_000
const DEFAULT_FUSION_RATE_LIMIT_BURST = 3
const MIN_FUSION_RATE_LIMIT_BURST = 1
const MAX_FUSION_RATE_LIMIT_BURST = 10
const DEFAULT_FUSION_APPROVAL_NOTIFY_MODE = 'channel_card' as const
const DEFAULT_FUSION_APPROVAL_DEDUP_MS = 30_000
const MIN_FUSION_APPROVAL_DEDUP_MS = 5_000
const MAX_FUSION_APPROVAL_DEDUP_MS = 300_000

const MIN_NON_EMPTY_LENGTH = 1
const MIN_NON_NEGATIVE = 0
const ENTRY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/
const WILDCARD_PATH_SEGMENT = '*'
const NON_NEGATIVE_INDEX_PATTERN = /^\d+$/

const DEFAULT_PERMISSION_LEVELS: readonly PermissionLevelConfig[] = [
  { id: 'blocked', label: '已封禁', rank: 0 },
  { id: 'member', label: '普通成员', rank: 10, tierAlias: 'member' },
  { id: 'admin', label: '管理员', rank: 100, tierAlias: 'admin' },
]

const WRAPPED_SCHEMA_TYPES = new Set([
  'prefault',
  'default',
  'optional',
  'nullable',
  'readonly',
  'catch',
])
const OBJECT_SCHEMA_TYPE = 'object'
const ARRAY_SCHEMA_TYPE = 'array'
const RECORD_SCHEMA_TYPE = 'record'
const UNION_SCHEMA_TYPE = 'union'
const INTERSECTION_SCHEMA_TYPE = 'intersection'
const TUPLE_SCHEMA_TYPE = 'tuple'
const PIPE_SCHEMA_TYPE = 'pipe'
const LAZY_SCHEMA_TYPE = 'lazy'

const RELOAD_TIER_RANK: Readonly<Record<HotReloadLevel, number>> = {
  [HotReloadLevel.L0_HOT_READ]: 0,
  [HotReloadLevel.L1_SUBTREE_RELOAD]: 1,
  [HotReloadLevel.L2_PROCESS_RESTART]: 2,
}

/** Zod v4 schema for a single permission level entry under `runtime.permissionLevels`. */
export const PermissionLevelSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    label: z.string().min(MIN_NON_EMPTY_LENGTH),
    rank: z.number().int().min(MIN_NON_NEGATIVE),
    tierAlias: z.enum(['guest', 'member', 'moderator', 'admin', 'owner']).optional(),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global multi-bot channel routing defaults (`runtime.defaultChannelRouting`). */
export const DefaultChannelRoutingSchema = z
  .object({
    mode: z
      .enum(['shared', 'mention-only', 'primary-bot', 'exclusive-auto'])
      .default('shared')
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    fallback: z
      .enum(['claim', 'silent'])
      .default('claim')
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowMentionOverride: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    failoverGraceMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .default(DEFAULT_FAILOVER_GRACE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for log file output (`runtime.log.file`, L1 reload tier). */
export const LogFileConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    dir: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    }),
    maxFileSizeMb: z
      .number()
      .int()
      .min(MIN_LOG_MAX_FILE_SIZE_MB)
      .max(MAX_LOG_MAX_FILE_SIZE_MB)
      .default(DEFAULT_LOG_MAX_FILE_SIZE_MB)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    maxDays: z
      .number()
      .int()
      .min(MIN_LOG_MAX_DAYS)
      .max(MAX_LOG_MAX_DAYS)
      .default(DEFAULT_LOG_MAX_DAYS)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for optional OpenTelemetry OTLP settings (`runtime.otel`, L1 reload tier). */
export const RuntimeOtelConfigSchema = z
  .object({
    enabled: z.boolean().default(false).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    serviceName: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_OTEL_SERVICE_NAME)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    otlpEndpoint: z
      .string()
      .url()
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    headers: z
      .record(
        z.string().min(MIN_NON_EMPTY_LENGTH),
        z.string().meta({ secret: true, reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
      )
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for logging settings (`runtime.log`). */
export const RuntimeLogConfigSchema = z
  .object({
    level: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      .default(DEFAULT_LOG_LEVEL)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    ringBufferSize: z
      .number()
      .int()
      .min(MIN_LOG_RING_BUFFER_SIZE)
      .max(MAX_LOG_RING_BUFFER_SIZE)
      .default(DEFAULT_LOG_RING_BUFFER_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    file: LogFileConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for graceful shutdown timeouts (`runtime.shutdown`). */
export const RuntimeShutdownConfigSchema = z
  .object({
    drainTimeoutMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .default(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    hardTimeoutMs: z
      .number()
      .int()
      .min(MIN_SHUTDOWN_HARD_TIMEOUT_MS)
      .default(DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for command typo fuzzy-suggestion settings (`runtime.fuzzySuggest`). */
export const RuntimeFuzzySuggestConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxDistance: z
      .number()
      .int()
      .min(MIN_FUZZY_MAX_DISTANCE)
      .max(MAX_FUZZY_MAX_DISTANCE)
      .default(DEFAULT_FUZZY_MAX_DISTANCE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Filter AST compilation guardrails (`runtime.filters`). */
export const RuntimeFiltersConfigSchema = z
  .object({
    allowRegex: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxDepth: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_DEPTH)
      .max(MAX_FILTER_MAX_DEPTH)
      .default(DEFAULT_FILTER_MAX_DEPTH)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxNodes: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_NODES)
      .max(MAX_FILTER_MAX_NODES)
      .default(DEFAULT_FILTER_MAX_NODES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxSetSize: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_SET_SIZE)
      .max(MAX_FILTER_MAX_SET_SIZE)
      .default(DEFAULT_FILTER_MAX_SET_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRegexInputLength: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_REGEX_INPUT_LENGTH)
      .max(MAX_FILTER_MAX_REGEX_INPUT_LENGTH)
      .default(DEFAULT_FILTER_MAX_REGEX_INPUT_LENGTH)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for unified identity cache and provisioning settings (`runtime.identity`). */
export const RuntimeIdentityConfigSchema = z
  .object({
    autoProvisionUser: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    cacheMaxSize: z
      .number()
      .int()
      .min(MIN_IDENTITY_CACHE_MAX_SIZE)
      .max(MAX_IDENTITY_CACHE_MAX_SIZE)
      .default(DEFAULT_IDENTITY_CACHE_MAX_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    cacheTtlMs: z
      .number()
      .int()
      .min(MIN_IDENTITY_CACHE_TTL_MS)
      .max(MAX_IDENTITY_CACHE_TTL_MS)
      .default(DEFAULT_IDENTITY_CACHE_TTL_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    bindCodeTtlMs: z
      .number()
      .int()
      .min(MIN_IDENTITY_BIND_CODE_TTL_MS)
      .max(MAX_IDENTITY_BIND_CODE_TTL_MS)
      .default(DEFAULT_IDENTITY_BIND_CODE_TTL_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for persistent scheduler settings (`runtime.scheduler`). */
export const RuntimeSchedulerConfigSchema = z
  .object({
    tickIntervalMs: z
      .number()
      .int()
      .min(MIN_SCHEDULER_TICK_INTERVAL_MS)
      .max(MAX_SCHEDULER_TICK_INTERVAL_MS)
      .default(DEFAULT_SCHEDULER_TICK_INTERVAL_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultTimezone: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_SCHEDULER_TIMEZONE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultMisfirePolicy: z
      .enum(['skip', 'catch-up-once'])
      .default(DEFAULT_SCHEDULER_MISFIRE_POLICY)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SCHEDULER_MAX_RETRIES)
      .default(DEFAULT_SCHEDULER_MAX_RETRIES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    jobTimeoutMs: z
      .number()
      .int()
      .min(MIN_SCHEDULER_JOB_TIMEOUT_MS)
      .max(MAX_SCHEDULER_JOB_TIMEOUT_MS)
      .default(DEFAULT_SCHEDULER_JOB_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRemindersPerUser: z
      .number()
      .int()
      .min(MIN_SCHEDULER_MAX_REMINDERS_PER_USER)
      .max(MAX_SCHEDULER_MAX_REMINDERS_PER_USER)
      .default(DEFAULT_SCHEDULER_MAX_REMINDERS_PER_USER)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    leaseTimeoutMs: z
      .number()
      .int()
      .min(MIN_SCHEDULER_LEASE_TIMEOUT_MS)
      .max(MAX_SCHEDULER_LEASE_TIMEOUT_MS)
      .default(DEFAULT_SCHEDULER_LEASE_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    batchSize: z
      .number()
      .int()
      .min(MIN_SCHEDULER_BATCH_SIZE)
      .max(MAX_SCHEDULER_BATCH_SIZE)
      .default(DEFAULT_SCHEDULER_BATCH_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for built-in outbound redaction and moderation (`runtime.outbound`, L0 hot-read). */
export const RuntimeOutboundConfigSchema = z
  .object({
    redactSecrets: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    blockedKeywords: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_OUTBOUND_RULE_LENGTH))
      .max(MAX_OUTBOUND_RULES)
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    blockedPatterns: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_OUTBOUND_RULE_LENGTH))
      .max(MAX_OUTBOUND_RULES)
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    moderationAction: z
      .enum(['redact', 'block'])
      .default(DEFAULT_OUTBOUND_MODERATION_ACTION)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    replacementText: z
      .string()
      .max(MAX_OUTBOUND_RULE_LENGTH)
      .default(DEFAULT_OUTBOUND_REPLACEMENT_TEXT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global runtime settings (`elysia.config.json#runtime`). */
export const RuntimeConfigSchema = z
  .object({
    prefixes: z
      .array(z.string())
      .default(() => [...DEFAULT_PREFIXES])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    nicknames: z
      .array(z.string())
      .default(() => [...DEFAULT_NICKNAMES])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultLocale: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_LOCALE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    fallbackLocale: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    i18nOverrides: z
      .record(z.string(), z.record(z.string(), z.string()))
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    selfMessagePolicy: z
      .enum(['ignore', 'observe-only', 'passthrough'])
      .default(DEFAULT_SELF_MESSAGE_POLICY)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxSelfEchoHops: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SELF_ECHO_HOPS_LIMIT)
      .default(DEFAULT_MAX_SELF_ECHO_HOPS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    echoWindowMs: z
      .number()
      .int()
      .min(MIN_ECHO_WINDOW_MS)
      .max(MAX_ECHO_WINDOW_MS)
      .default(DEFAULT_ECHO_WINDOW_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    promptDefaultTimeoutMs: z
      .number()
      .int()
      .min(MIN_PROMPT_TIMEOUT_MS)
      .max(MAX_PROMPT_TIMEOUT_MS)
      .default(DEFAULT_PROMPT_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    emitUserErrorFallback: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    strictSessionDisposedGuard: z
      .boolean()
      .default(false)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    directNeedsPrefix: z.boolean().default(false).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    fuzzySuggest: RuntimeFuzzySuggestConfigSchema.prefault({}),
    strictSecrets: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    permissionLevels: z
      .array(PermissionLevelSchema)
      .default(() => DEFAULT_PERMISSION_LEVELS.map((level) => ({ ...level })))
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultChannelRouting: DefaultChannelRoutingSchema.prefault({}),
    filters: RuntimeFiltersConfigSchema.prefault({}),
    outbound: RuntimeOutboundConfigSchema.prefault({}),
    identity: RuntimeIdentityConfigSchema.prefault({}),
    scheduler: RuntimeSchedulerConfigSchema.prefault({}),
    log: RuntimeLogConfigSchema.prefault({}),
    otel: RuntimeOtelConfigSchema.prefault({}),
    shutdown: RuntimeShutdownConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for database connection pool sizing (`database.pool`, L1 reload tier). */
export const DatabasePoolConfigSchema = z
  .object({
    max: z
      .number()
      .int()
      .min(MIN_DATABASE_POOL_MAX)
      .max(MAX_DATABASE_POOL_MAX)
      .default(DEFAULT_DATABASE_POOL_MAX)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    min: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    idleTimeoutMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for database configuration (`elysia.config.json#database`). */
export const DatabaseConfigSchema = z
  .object({
    dialect: z
      .enum(['sqlite', 'postgres'])
      .default(DEFAULT_DATABASE_DIALECT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    url: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_DATABASE_URL)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    pool: DatabasePoolConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for WebUI authentication settings (`webui.auth`, L0 reload tier). */
export const WebuiAuthConfigSchema = z
  .object({
    mode: z
      .enum(['token', 'cookie', 'both'])
      .default(DEFAULT_WEBUI_AUTH_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    adminToken: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      secret: true,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    sessionTtlMs: z
      .number()
      .int()
      .min(MIN_WEBUI_SESSION_TTL_MS)
      .default(DEFAULT_WEBUI_SESSION_TTL_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowObserver: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for optional WebUI TLS certificate paths (`webui.tls`, L2 reload tier). */
export const WebuiTlsConfigSchema = z
  .object({
    certPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    keyPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    caPath: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for WebUI WebSocket gateway settings (`webui.ws`, L0 reload tier). */
export const WebuiWsConfigSchema = z
  .object({
    heartbeatMs: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_HEARTBEAT_MS)
      .default(DEFAULT_WEBUI_WS_HEARTBEAT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    replayBufferSize: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .max(MAX_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .default(DEFAULT_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxBufferedBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_MAX_BUFFERED_BYTES)
      .default(DEFAULT_WEBUI_WS_MAX_BUFFERED_BYTES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    volatileMaxBufferedBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_VOLATILE_BUFFERED_BYTES)
      .default(DEFAULT_WEBUI_WS_VOLATILE_BUFFERED_BYTES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for the resident WebUI control plane (`elysia.config.json#webui`). */
export const WebuiConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    host: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_WEBUI_HOST)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    port: z
      .number()
      .int()
      .min(MIN_PORT_NUMBER)
      .max(MAX_PORT_NUMBER)
      .default(DEFAULT_WEBUI_PORT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    basePath: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_WEBUI_BASE_PATH)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    auth: WebuiAuthConfigSchema.prefault({}),
    tls: WebuiTlsConfigSchema.optional(),
    trustedProxies: z
      .array(z.string())
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowedOrigins: z
      .array(z.string())
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxUploadBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_UPLOAD_BYTES)
      .default(DEFAULT_WEBUI_MAX_UPLOAD_BYTES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    ws: WebuiWsConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for Agent L1 micro-compaction settings (`agent.microcompact`). */
export const AgentMicrocompactConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    keepRecentToolResults: z
      .number()
      .int()
      .min(MIN_MICROCOMPACT_KEEP_RECENT)
      .max(MAX_MICROCOMPACT_KEEP_RECENT)
      .default(DEFAULT_MICROCOMPACT_KEEP_RECENT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    inlineCharLimit: z
      .number()
      .int()
      .min(MIN_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .max(MAX_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .default(DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent L2 compaction settings (`agent.compaction`). */
export const AgentCompactionConfigSchema = z
  .object({
    autoCompactRatio: z
      .number()
      .min(MIN_COMPACTION_AUTO_RATIO)
      .max(MAX_COMPACTION_AUTO_RATIO)
      .default(DEFAULT_COMPACTION_AUTO_RATIO)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    keepTailTurns: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_COMPACTION_KEEP_TAIL_TURNS)
      .default(DEFAULT_COMPACTION_KEEP_TAIL_TURNS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    summaryModelId: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent long-term memory settings (`agent.memory`). */
export const AgentMemoryConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    recallMaxItems: z
      .number()
      .int()
      .min(MIN_MEMORY_RECALL_MAX_ITEMS)
      .max(MAX_MEMORY_RECALL_MAX_ITEMS)
      .default(DEFAULT_MEMORY_RECALL_MAX_ITEMS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    recallTokenBudget: z
      .number()
      .int()
      .min(MIN_MEMORY_RECALL_TOKEN_BUDGET)
      .max(MAX_MEMORY_RECALL_TOKEN_BUDGET)
      .default(DEFAULT_MEMORY_RECALL_TOKEN_BUDGET)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    extractionCoalesceMs: z
      .number()
      .int()
      .min(MIN_MEMORY_EXTRACTION_COALESCE_MS)
      .max(MAX_MEMORY_EXTRACTION_COALESCE_MS)
      .default(DEFAULT_MEMORY_EXTRACTION_COALESCE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    extractionModelId: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    dreamTriggerCount: z
      .number()
      .int()
      .min(MIN_MEMORY_DREAM_TRIGGER_COUNT)
      .max(MAX_MEMORY_DREAM_TRIGGER_COUNT)
      .default(DEFAULT_MEMORY_DREAM_TRIGGER_COUNT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent OS sandbox containment settings (`agent.toolsSecurity.sandbox`). */
export const AgentSandboxConfigSchema = z
  .object({
    mode: z
      .enum(['off', 'read-only', 'workspace-write'])
      .default(DEFAULT_SANDBOX_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    workspaceRoot: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowNetwork: z.boolean().default(false).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowEscalationApproval: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    deniedPaths: z
      .array(z.string())
      .default(() => [...DEFAULT_SANDBOX_DENIED_PATHS])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    envAllowlist: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    isStrictKernelIsolationRequired: z
      .boolean()
      .default(false)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent tools security and sandbox settings (`agent.toolsSecurity`). */
export const AgentToolsSecurityConfigSchema = z
  .object({
    defaultToolTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_TOOL_TIMEOUT_MS)
      .max(MAX_AGENT_TOOL_TIMEOUT_MS)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxParallelToolsPerStep: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_PARALLEL_TOOLS)
      .max(MAX_AGENT_MAX_PARALLEL_TOOLS)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    eagerToolSoftLimit: z
      .number()
      .int()
      .min(MIN_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .max(MAX_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    approvalTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_TIMEOUT_MS)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    approvalSweepIntervalMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_SWEEP_MS)
      .max(MAX_AGENT_APPROVAL_SWEEP_MS)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    autoApproveLowRiskReadOnly: z
      .boolean()
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowSelfApproval: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    sandbox: AgentSandboxConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent `SKILL.md` discovery and 428 gate settings (`agent.skills`). */
export const AgentSkillsConfigSchema = z
  .object({
    roots: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [...DEFAULT_AGENT_SKILL_ROOTS])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    indexTokenBudget: z
      .number()
      .int()
      .min(MIN_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .max(MAX_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .default(DEFAULT_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    enforceSkillGate428: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for a single declarative MCP server entry (`agent.mcp.servers[i]`). */
export const AgentMcpServerConfigSchema = z
  .object({
    id: z
      .string()
      .regex(MCP_SERVER_ID_PATTERN)
      .refine((id) => !id.includes(MCP_NAMESPACE_SEPARATOR), {
        message: 'MCP server id must not contain "__"',
      })
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    transport: z
      .enum(['stdio', 'streamable_http'])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    command: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    args: z
      .array(z.string())
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    env: z
      .record(z.string(), z.string())
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    cwd: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    url: z.string().url().optional().meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    headers: z
      .record(z.string(), z.string())
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    isolation: z
      .enum(['workspace', 'per_session'])
      .default(DEFAULT_MCP_ISOLATION)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    deferredTools: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_MCP_CALL_TIMEOUT_MS)
      .max(MAX_MCP_CALL_TIMEOUT_MS)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowPrivateNetwork: z.boolean().optional().meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent MCP subsystem settings (`agent.mcp`). */
export const AgentMcpConfigSchema = z
  .object({
    servers: z
      .array(AgentMcpServerConfigSchema)
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    callTimeoutMs: z
      .number()
      .int()
      .min(MIN_MCP_CALL_TIMEOUT_MS)
      .max(MAX_MCP_CALL_TIMEOUT_MS)
      .default(DEFAULT_MCP_CALL_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxReconnectAttempts: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_MCP_MAX_RECONNECT_ATTEMPTS)
      .default(DEFAULT_MCP_MAX_RECONNECT_ATTEMPTS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent subagent orchestration guardrails (`agent.subagents`). */
export const AgentSubagentsConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    profileRoots: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [...DEFAULT_SUBAGENT_PROFILE_ROOTS])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxConcurrent: z
      .number()
      .int()
      .min(MIN_SUBAGENT_MAX_CONCURRENT)
      .max(MAX_SUBAGENT_MAX_CONCURRENT)
      .default(DEFAULT_SUBAGENT_MAX_CONCURRENT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxDepth: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SUBAGENT_MAX_DEPTH)
      .default(DEFAULT_SUBAGENT_MAX_DEPTH)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultMaxSteps: z
      .number()
      .int()
      .min(MIN_SUBAGENT_DEFAULT_MAX_STEPS)
      .max(MAX_SUBAGENT_DEFAULT_MAX_STEPS)
      .default(DEFAULT_SUBAGENT_DEFAULT_MAX_STEPS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global Agent runtime defaults (`elysia.config.json#agent`). */
export const AgentGlobalConfigSchema = z
  .object({
    defaultModel: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_AGENT_MODEL)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxStepsPerTurn: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_STEPS)
      .max(MAX_AGENT_MAX_STEPS)
      .default(DEFAULT_AGENT_MAX_STEPS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxConcurrentTurns: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_CONCURRENT_TURNS)
      .max(MAX_AGENT_MAX_CONCURRENT_TURNS)
      .default(DEFAULT_AGENT_MAX_CONCURRENT_TURNS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultTemperature: z
      .number()
      .min(MIN_AGENT_TEMPERATURE)
      .max(MAX_AGENT_TEMPERATURE)
      .default(DEFAULT_AGENT_TEMPERATURE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    approvalTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_TIMEOUT_MS)
      .default(DEFAULT_AGENT_APPROVAL_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxAutoContinuations: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_AUTO_CONTINUATIONS)
      .default(DEFAULT_AGENT_MAX_AUTO_CONTINUATIONS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    enableStreamingToolPrefetch: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxReactiveCompactsPerTurn: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_REACTIVE_COMPACTS)
      .default(DEFAULT_AGENT_MAX_REACTIVE_COMPACTS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    reactiveCompactMinReclaimRatio: z
      .number()
      .min(MIN_AGENT_MIN_RECLAIM_RATIO)
      .max(MAX_AGENT_MIN_RECLAIM_RATIO)
      .default(DEFAULT_AGENT_MIN_RECLAIM_RATIO)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxStopHookRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_STOP_HOOK_RETRIES)
      .default(DEFAULT_AGENT_MAX_STOP_HOOK_RETRIES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    llmRequestTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_LLM_TIMEOUT_MS)
      .max(MAX_AGENT_LLM_TIMEOUT_MS)
      .default(DEFAULT_AGENT_LLM_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    llmTransientMaxRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_LLM_TRANSIENT_RETRIES)
      .default(DEFAULT_AGENT_LLM_TRANSIENT_RETRIES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxQueuedSessions: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_QUEUED_SESSIONS)
      .max(MAX_AGENT_MAX_QUEUED_SESSIONS)
      .default(DEFAULT_AGENT_MAX_QUEUED_SESSIONS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxQueuedTurnsPerSession: z
      .number()
      .int()
      .min(1)
      .max(256)
      .default(16)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    shutdownGraceMs: z
      .number()
      .int()
      .min(MIN_AGENT_SHUTDOWN_GRACE_MS)
      .max(MAX_AGENT_SHUTDOWN_GRACE_MS)
      .default(DEFAULT_AGENT_SHUTDOWN_GRACE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    spillThresholdBytes: z
      .number()
      .int()
      .min(MIN_AGENT_SPILL_THRESHOLD_BYTES)
      .max(MAX_AGENT_SPILL_THRESHOLD_BYTES)
      .default(DEFAULT_AGENT_SPILL_THRESHOLD_BYTES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    spillPreviewChars: z
      .number()
      .int()
      .min(MIN_AGENT_SPILL_PREVIEW_CHARS)
      .max(MAX_AGENT_SPILL_PREVIEW_CHARS)
      .default(DEFAULT_AGENT_SPILL_PREVIEW_CHARS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    microcompact: AgentMicrocompactConfigSchema.prefault({}),
    compaction: AgentCompactionConfigSchema.prefault({}),
    memory: AgentMemoryConfigSchema.prefault({}),
    defaultToolTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_TOOL_TIMEOUT_MS)
      .max(MAX_AGENT_TOOL_TIMEOUT_MS)
      .default(DEFAULT_AGENT_TOOL_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxParallelToolsPerStep: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_PARALLEL_TOOLS)
      .max(MAX_AGENT_MAX_PARALLEL_TOOLS)
      .default(DEFAULT_AGENT_MAX_PARALLEL_TOOLS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    eagerToolSoftLimit: z
      .number()
      .int()
      .min(MIN_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .max(MAX_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .default(DEFAULT_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    approvalSweepIntervalMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_SWEEP_MS)
      .max(MAX_AGENT_APPROVAL_SWEEP_MS)
      .default(DEFAULT_AGENT_APPROVAL_SWEEP_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    autoApproveLowRiskReadOnly: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    sandbox: AgentSandboxConfigSchema.optional(),
    toolsSecurity: AgentToolsSecurityConfigSchema.prefault({}),
    skills: AgentSkillsConfigSchema.prefault({}),
    mcp: AgentMcpConfigSchema.prefault({}),
    subagents: AgentSubagentsConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent wake-up trigger rules (`fusion.trigger`). */
export const FusionTriggerConfigSchema = z
  .object({
    directAutoReply: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    mention: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    replyToBot: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    nicknames: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [...DEFAULT_FUSION_TRIGGER_NICKNAMES])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    prefixes: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent ambient chat buffer settings (`fusion.ambient`). */
export const FusionAmbientConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxMessagesPerChannel: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_MESSAGES)
      .max(MAX_FUSION_AMBIENT_MAX_MESSAGES)
      .default(DEFAULT_FUSION_AMBIENT_MAX_MESSAGES)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxAgeMs: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_AGE_MS)
      .max(MAX_FUSION_AMBIENT_MAX_AGE_MS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_AGE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxCharsPerMessage: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_CHARS)
      .max(MAX_FUSION_AMBIENT_MAX_CHARS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_CHARS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxTrackedChannels: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_CHANNELS)
      .max(MAX_FUSION_AMBIENT_MAX_CHANNELS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_CHANNELS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent burst message coalescing (`fusion.coalesce`). */
export const FusionCoalesceConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    windowMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_FUSION_COALESCE_WINDOW_MS)
      .default(DEFAULT_FUSION_COALESCE_WINDOW_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxWaitMs: z
      .number()
      .int()
      .min(MIN_FUSION_COALESCE_MAX_WAIT_MS)
      .max(MAX_FUSION_COALESCE_MAX_WAIT_MS)
      .default(DEFAULT_FUSION_COALESCE_MAX_WAIT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent platform-adaptive streaming (`fusion.streaming`). */
export const FusionStreamingConfigSchema = z
  .object({
    editThrottleMs: z
      .number()
      .int()
      .min(MIN_FUSION_STREAM_EDIT_THROTTLE_MS)
      .max(MAX_FUSION_STREAM_EDIT_THROTTLE_MS)
      .default(DEFAULT_FUSION_STREAM_EDIT_THROTTLE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    chunkMaxChars: z
      .number()
      .int()
      .min(MIN_FUSION_STREAM_CHUNK_MAX_CHARS)
      .max(MAX_FUSION_STREAM_CHUNK_MAX_CHARS)
      .default(DEFAULT_FUSION_STREAM_CHUNK_MAX_CHARS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    showToolSummary: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent channel outbound rate limiting (`fusion.rateLimit`). */
export const FusionRateLimitConfigSchema = z
  .object({
    minIntervalMsPerChannel: z
      .number()
      .int()
      .min(MIN_FUSION_RATE_LIMIT_INTERVAL_MS)
      .max(MAX_FUSION_RATE_LIMIT_INTERVAL_MS)
      .default(DEFAULT_FUSION_RATE_LIMIT_INTERVAL_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    burstSize: z
      .number()
      .int()
      .min(MIN_FUSION_RATE_LIMIT_BURST)
      .max(MAX_FUSION_RATE_LIMIT_BURST)
      .default(DEFAULT_FUSION_RATE_LIMIT_BURST)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent cross-channel approval relay settings (`fusion.approvalRelay`). */
export const FusionApprovalRelayConfigSchema = z
  .object({
    notifyMode: z
      .enum(['channel_card', 'admin_dm', 'both'])
      .default(DEFAULT_FUSION_APPROVAL_NOTIFY_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    adminDedupWindowMs: z
      .number()
      .int()
      .min(MIN_FUSION_APPROVAL_DEDUP_MS)
      .max(MAX_FUSION_APPROVAL_DEDUP_MS)
      .default(DEFAULT_FUSION_APPROVAL_DEDUP_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for optional root-level Bot-Agent fusion settings (`elysia.config.json#fusion`). */
export const FusionConfigSchema = z
  .object({
    mode: z
      .enum(['standard', 'delegated'])
      .default(DEFAULT_FUSION_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    delegatedPlatforms: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultRoutingMode: z
      .enum(['direct', 'channel_shared', 'thread_isolated', 'channel_per_user'])
      .default(DEFAULT_FUSION_ROUTING_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    autoForkOnQuote: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    trigger: FusionTriggerConfigSchema.prefault({}),
    ambient: FusionAmbientConfigSchema.prefault({}),
    coalesce: FusionCoalesceConfigSchema.prefault({}),
    busyPolicy: z
      .enum(['followup', 'steer_or_followup', 'busy_notice'])
      .default(DEFAULT_FUSION_BUSY_POLICY)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    streaming: FusionStreamingConfigSchema.prefault({}),
    rateLimit: FusionRateLimitConfigSchema.prefault({}),
    approvalRelay: FusionApprovalRelayConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for a single declarative plugin entry (`elysia.config.json#entries[i]`). */
export const ConfigEntrySchema = z
  .object({
    id: z.string().regex(ENTRY_ID_PATTERN).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    plugin: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    enabled: z.boolean().meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    required: z.boolean().default(false).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    group: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    when: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .superRefine((expression, validationCtx) => {
        try {
          compileWhenExpression(expression)
        } catch (error: unknown) {
          if (error instanceof WhenEvalError) {
            validationCtx.addIssue({
              code: 'custom',
              message: `Invalid "when" expression: ${error.reason}`,
            })
            return
          }
          throw error
        }
      })
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    filter: z
      .union([z.string().min(MIN_NON_EMPTY_LENGTH), z.record(z.string(), z.unknown())])
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    config: z
      .record(z.string(), z.unknown())
      .default(() => ({}))
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

const ConfigEntriesSchema = z
  .array(ConfigEntrySchema)
  .default(() => [])
  .superRefine((entries, validationCtx) => {
    const seenIds = new Set<string>()
    for (const [index, entry] of entries.entries()) {
      if (seenIds.has(entry.id)) {
        validationCtx.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: `Duplicate entry id "${entry.id}"`,
        })
        continue
      }
      seenIds.add(entry.id)
    }
  })
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/**
 * Authoritative `.strict()` Zod v4 root schema for `elysia.config.json`.
 *
 * All nested objects use `.prefault({})` per Zod v4 conventions, sensitive fields
 * carry `.meta({ secret: true })`, and every branch declares its `reloadTier`.
 */
export const ElysiaRootConfigSchema = z
  .object({
    $schema: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    schemaVersion: z
      .literal(SCHEMA_VERSION_CURRENT)
      .default(SCHEMA_VERSION_CURRENT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    runtime: RuntimeConfigSchema.prefault({}),
    database: DatabaseConfigSchema.prefault({}),
    webui: WebuiConfigSchema.prefault({}),
    agent: AgentGlobalConfigSchema.prefault({}),
    fusion: FusionConfigSchema.prefault({}),
    entries: ConfigEntriesSchema,
  })
  .strict() satisfies z.ZodType<ElysiaRootConfig>

interface IntrospectableZodNode {
  readonly def: {
    readonly type: string
    readonly innerType?: IntrospectableZodNode
    readonly element?: IntrospectableZodNode
    readonly shape?: Readonly<Record<string, IntrospectableZodNode>>
    readonly valueType?: IntrospectableZodNode
    readonly options?: readonly IntrospectableZodNode[]
    readonly left?: IntrospectableZodNode
    readonly right?: IntrospectableZodNode
    readonly items?: readonly IntrospectableZodNode[]
    readonly rest?: IntrospectableZodNode | null
    readonly in?: IntrospectableZodNode
    readonly out?: IntrospectableZodNode
    readonly getter?: () => IntrospectableZodNode
  }
  meta?: () => Record<string, unknown> | undefined
}

interface PathMetaResolution {
  readonly matched: boolean
  readonly meta: ConfigFieldMeta
}

interface SecretPathVisitContext {
  readonly collected: (readonly string[])[]
  readonly seenKeys: Set<string>
  readonly activeNodes: Set<IntrospectableZodNode>
}

function readNodeFieldMeta(node: IntrospectableZodNode): ConfigFieldMeta {
  const rawMeta = node.meta?.()
  if (!rawMeta) return {}
  return {
    secret: rawMeta.secret === true ? true : undefined,
    reloadTier: isHotReloadLevel(rawMeta.reloadTier) ? rawMeta.reloadTier : undefined,
    description: typeof rawMeta.description === 'string' ? rawMeta.description : undefined,
  }
}

function isHotReloadLevel(value: unknown): value is HotReloadLevel {
  return (
    value === HotReloadLevel.L0_HOT_READ ||
    value === HotReloadLevel.L1_SUBTREE_RELOAD ||
    value === HotReloadLevel.L2_PROCESS_RESTART
  )
}

function mergeFieldMeta(parentMeta: ConfigFieldMeta, childMeta: ConfigFieldMeta): ConfigFieldMeta {
  return {
    secret: parentMeta.secret || childMeta.secret ? true : undefined,
    reloadTier: childMeta.reloadTier ?? parentMeta.reloadTier,
    description: childMeta.description ?? parentMeta.description,
  }
}

function selectHigherReloadTier(
  left: HotReloadLevel | undefined,
  right: HotReloadLevel | undefined,
): HotReloadLevel | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return RELOAD_TIER_RANK[right] > RELOAD_TIER_RANK[left] ? right : left
}

function mergeBranchFieldMeta(left: ConfigFieldMeta, right: ConfigFieldMeta): ConfigFieldMeta {
  return {
    secret: left.secret || right.secret ? true : undefined,
    reloadTier: selectHigherReloadTier(left.reloadTier, right.reloadTier),
    description: left.description ?? right.description,
  }
}

function unwrapSchemaNode(
  node: IntrospectableZodNode,
  accumulatedMeta: ConfigFieldMeta,
): { readonly node: IntrospectableZodNode; readonly meta: ConfigFieldMeta } {
  let current = node
  let merged = mergeFieldMeta(accumulatedMeta, readNodeFieldMeta(current))

  while (WRAPPED_SCHEMA_TYPES.has(current.def.type) && current.def.innerType) {
    current = current.def.innerType
    merged = mergeFieldMeta(merged, readNodeFieldMeta(current))
  }

  return { node: current, meta: merged }
}

function parseTupleIndex(segment: string | number): number | undefined {
  if (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0) {
    return segment
  }
  if (typeof segment === 'string' && NON_NEGATIVE_INDEX_PATTERN.test(segment)) {
    return Number(segment)
  }
  return undefined
}

function resolveBranchCandidates(
  candidates: readonly IntrospectableZodNode[],
  segments: JsonPath,
  index: number,
  inheritedMeta: ConfigFieldMeta,
  activeNodes: Set<IntrospectableZodNode>,
): PathMetaResolution {
  let matchedMeta: ConfigFieldMeta | undefined
  for (const candidate of candidates) {
    const outcome = resolveNodeMetaAtPath(candidate, segments, index, inheritedMeta, activeNodes)
    if (!outcome.matched) continue
    matchedMeta =
      matchedMeta === undefined ? outcome.meta : mergeBranchFieldMeta(matchedMeta, outcome.meta)
  }
  if (matchedMeta !== undefined) {
    return { matched: true, meta: matchedMeta }
  }
  return { matched: false, meta: inheritedMeta }
}

function resolveCompositeAtSegment(
  target: IntrospectableZodNode,
  segments: JsonPath,
  index: number,
  meta: ConfigFieldMeta,
  activeNodes: Set<IntrospectableZodNode>,
): PathMetaResolution | undefined {
  if (target.def.type === UNION_SCHEMA_TYPE && target.def.options) {
    return resolveBranchCandidates(target.def.options, segments, index, meta, activeNodes)
  }
  if (target.def.type === INTERSECTION_SCHEMA_TYPE) {
    const sides = [target.def.left, target.def.right].filter(
      (side): side is IntrospectableZodNode => side !== undefined,
    )
    return resolveBranchCandidates(sides, segments, index, meta, activeNodes)
  }
  if (target.def.type === PIPE_SCHEMA_TYPE) {
    const ends = [target.def.in, target.def.out].filter(
      (end): end is IntrospectableZodNode => end !== undefined,
    )
    return resolveBranchCandidates(ends, segments, index, meta, activeNodes)
  }
  if (target.def.type === LAZY_SCHEMA_TYPE && target.def.getter) {
    return resolveNodeMetaAtPath(target.def.getter(), segments, index, meta, activeNodes)
  }
  return undefined
}

function resolveDirectChildNode(
  target: IntrospectableZodNode,
  segment: string | number,
): IntrospectableZodNode | undefined {
  if (target.def.type === OBJECT_SCHEMA_TYPE && target.def.shape && typeof segment === 'string') {
    return target.def.shape[segment]
  }
  if (target.def.type === ARRAY_SCHEMA_TYPE) {
    return target.def.element
  }
  if (target.def.type === RECORD_SCHEMA_TYPE && typeof segment === 'string') {
    return target.def.valueType
  }
  if (target.def.type === TUPLE_SCHEMA_TYPE) {
    const tupleIdx = parseTupleIndex(segment)
    const item = tupleIdx !== undefined ? target.def.items?.[tupleIdx] : undefined
    return item ?? target.def.rest ?? undefined
  }
  return undefined
}

function resolveNodeMetaAtPath(
  node: IntrospectableZodNode,
  segments: JsonPath,
  index: number,
  accumulatedMeta: ConfigFieldMeta,
  activeNodes: Set<IntrospectableZodNode>,
): PathMetaResolution {
  const step = unwrapSchemaNode(node, accumulatedMeta)
  const target = step.node
  if (activeNodes.has(target)) {
    return { matched: index >= segments.length, meta: step.meta }
  }

  activeNodes.add(target)
  try {
    const composite = resolveCompositeAtSegment(target, segments, index, step.meta, activeNodes)
    if (composite !== undefined) return composite
    if (index >= segments.length) {
      return { matched: true, meta: step.meta }
    }
    const segment = segments[index]
    if (segment === undefined) {
      return { matched: true, meta: step.meta }
    }
    const child = resolveDirectChildNode(target, segment)
    if (!child) {
      return { matched: false, meta: step.meta }
    }
    return resolveNodeMetaAtPath(
      child,
      segments,
      index + 1,
      step.meta,
      new Set<IntrospectableZodNode>(),
    )
  } finally {
    activeNodes.delete(target)
  }
}

/**
 * Resolve the merged `.meta({ secret, reloadTier, description })` metadata for a JSON Path
 * by walking {@link ElysiaRootConfigSchema} (or a supplied Zod v4 schema).
 *
 * @param segments - Path segments such as `['database', 'url']` or `['webui', 'auth', 'adminToken']`.
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns Merged field metadata with the most specific `reloadTier` and cumulative `secret` flag.
 */
export function resolveConfigFieldMeta(
  segments: JsonPath,
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): ConfigFieldMeta {
  return resolveNodeMetaAtPath(
    rootSchema as unknown as IntrospectableZodNode,
    segments,
    0,
    {},
    new Set<IntrospectableZodNode>(),
  ).meta
}

/**
 * Determine whether a JSON Path targets a field annotated with `.meta({ secret: true })`.
 *
 * @param segments - Path segments within the configuration tree.
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns `true` if the field or an ancestor is marked as secret.
 */
export function isSecretConfigPath(
  segments: JsonPath,
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): boolean {
  return resolveConfigFieldMeta(segments, rootSchema).secret === true
}

function recordSecretPath(prefix: readonly string[], ctx: SecretPathVisitContext): void {
  const dedupKey = JSON.stringify(prefix)
  if (ctx.seenKeys.has(dedupKey)) return
  ctx.seenKeys.add(dedupKey)
  ctx.collected.push(prefix)
}

function visitTupleSecretPaths(
  target: IntrospectableZodNode,
  prefix: readonly string[],
  ctx: SecretPathVisitContext,
): void {
  const items = target.def.items ?? []
  for (const [index, itemNode] of items.entries()) {
    visitSecretPaths(itemNode, [...prefix, String(index)], ctx)
  }
  if (target.def.rest) {
    visitSecretPaths(target.def.rest, [...prefix, WILDCARD_PATH_SEGMENT], ctx)
  }
}

function visitContainerSecretPaths(
  target: IntrospectableZodNode,
  prefix: readonly string[],
  ctx: SecretPathVisitContext,
): void {
  if (target.def.type === OBJECT_SCHEMA_TYPE && target.def.shape) {
    for (const [key, childNode] of Object.entries(target.def.shape)) {
      visitSecretPaths(childNode, [...prefix, key], ctx)
    }
    return
  }
  if (target.def.type === ARRAY_SCHEMA_TYPE && target.def.element) {
    visitSecretPaths(target.def.element, [...prefix, WILDCARD_PATH_SEGMENT], ctx)
    return
  }
  if (target.def.type === RECORD_SCHEMA_TYPE && target.def.valueType) {
    visitSecretPaths(target.def.valueType, [...prefix, WILDCARD_PATH_SEGMENT], ctx)
    return
  }
  if (target.def.type === UNION_SCHEMA_TYPE && target.def.options) {
    for (const optionNode of target.def.options) {
      visitSecretPaths(optionNode, prefix, ctx)
    }
    return
  }
  if (target.def.type === INTERSECTION_SCHEMA_TYPE) {
    if (target.def.left) visitSecretPaths(target.def.left, prefix, ctx)
    if (target.def.right) visitSecretPaths(target.def.right, prefix, ctx)
    return
  }
  if (target.def.type === TUPLE_SCHEMA_TYPE) {
    visitTupleSecretPaths(target, prefix, ctx)
    return
  }
  if (target.def.type === PIPE_SCHEMA_TYPE) {
    if (target.def.in) visitSecretPaths(target.def.in, prefix, ctx)
    if (target.def.out) visitSecretPaths(target.def.out, prefix, ctx)
    return
  }
  if (target.def.type === LAZY_SCHEMA_TYPE && target.def.getter) {
    visitSecretPaths(target.def.getter(), prefix, ctx)
  }
}

function visitSecretPaths(
  node: IntrospectableZodNode,
  prefix: readonly string[],
  ctx: SecretPathVisitContext,
): void {
  const unwrapped = unwrapSchemaNode(node, {})
  if (unwrapped.meta.secret) {
    recordSecretPath(prefix, ctx)
    return
  }
  const target = unwrapped.node
  if (ctx.activeNodes.has(target)) return

  ctx.activeNodes.add(target)
  try {
    visitContainerSecretPaths(target, prefix, ctx)
  } finally {
    ctx.activeNodes.delete(target)
  }
}

/**
 * Discover all field paths marked with `.meta({ secret: true })` inside a Zod v4 schema,
 * recursively traversing objects, arrays, records, unions, discriminated unions, tuples,
 * intersections, pipes, lazy schemas, and wrapper modifiers (`optional`/`default`/`prefault`).
 *
 * Array elements and record values use `'*'` as their wildcard path segment.
 *
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns Array of segment paths for every sensitive field declared in the schema.
 */
export function collectSchemaSecretPaths(
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): readonly (readonly string[])[] {
  const ctx: SecretPathVisitContext = {
    collected: [],
    seenKeys: new Set<string>(),
    activeNodes: new Set<IntrospectableZodNode>(),
  }
  visitSecretPaths(rootSchema as unknown as IntrospectableZodNode, [], ctx)
  return ctx.collected
}
