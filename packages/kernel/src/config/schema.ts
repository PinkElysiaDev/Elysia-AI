import { z } from 'zod'
import { compileWhenExpression } from '../loader/when-evaluator.ts'
import {
  type ConfigEntry,
  type ConfigFieldMeta,
  type ElysiaRootConfig,
  HotReloadLevel,
  type JsonPath,
  type PermissionLevelConfig,
  WhenEvalError,
} from './types.ts'
import {
  CONFIG_SCHEMA_VERSION_CURRENT,
  CONFIG_SCHEMA_VERSION_V1,
  findSystemPluginBridgeSpec,
  LEGACY_V1_ROOT_KEYS,
  SystemPluginPackage,
} from './v2-bridge.ts'

const DEFAULT_PREFIXES: readonly string[] = ['/', '.']
const DEFAULT_NICKNAMES: readonly string[] = ['爱莉希雅', '爱莉', 'Elysia']
const PATH_TRAVERSAL_SEGMENT_PATTERN = /(^|[\\/])\.\.([\\/]|$)/
const MAX_ASCII_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const DEFAULT_LOCALE = 'zh-CN'
const DEFAULT_CHANNEL_ROUTING_MODE = 'shared' as const
const DEFAULT_CHANNEL_ROUTING_FALLBACK = 'claim' as const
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
const DEFAULT_AGENT_MAX_QUEUED_TURNS_PER_SESSION = 16
const MIN_AGENT_MAX_QUEUED_TURNS_PER_SESSION = 1
const MAX_AGENT_MAX_QUEUED_TURNS_PER_SESSION = 256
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

const DEFAULT_SUBAGENT_PROFILE_ROOTS: readonly string[] = ['.elysia/agents', '.agents/agents']
const DEFAULT_SUBAGENT_MAX_CONCURRENT = 8
const MIN_SUBAGENT_MAX_CONCURRENT = 1
const MAX_SUBAGENT_MAX_CONCURRENT = 64
const DEFAULT_SUBAGENT_MAX_DEPTH = 1
const MAX_SUBAGENT_MAX_DEPTH = 5
const DEFAULT_SUBAGENT_DEFAULT_MAX_STEPS = 12
const MIN_SUBAGENT_DEFAULT_MAX_STEPS = 1
const MAX_SUBAGENT_DEFAULT_MAX_STEPS = 50

const DEFAULT_WEBUI_ASSISTANT_SYSTEM_PROMPT =
  '你是 Elysia-AI 控制平面的工程与配置助手，协助管理员诊断系统状态、审阅日志并调整插件配置。回答应准确、直接、可操作。'
const LLM_MODEL_OPTIONS_SOURCE = {
  rpc: 'llm/listModels',
  labelField: 'displayName',
  valueField: 'id',
  groupField: 'providerId',
} as const
const AGENT_TOOL_OPTIONS_SOURCE = {
  rpc: 'agent/listTools',
  labelField: 'name',
  valueField: 'name',
  descriptionField: 'description',
} as const
const DEFAULT_FUSION_PERSONA_SYSTEM_PROMPT = ''
const DEFAULT_FUSION_MODE = 'standard' as const
const DEFAULT_FUSION_ROUTING_MODE = 'channel_shared' as const
const DEFAULT_FUSION_BUSY_POLICY = 'steer_or_followup' as const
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

const WRAPPED_SCHEMA_TYPES: ReadonlySet<string> = new Set([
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
const UNKNOWN_SCHEMA_TYPE = 'unknown'
const ANY_SCHEMA_TYPE = 'any'
const OPEN_VALUE_SCHEMA_TYPES: ReadonlySet<string> = new Set([UNKNOWN_SCHEMA_TYPE, ANY_SCHEMA_TYPE])

const RELOAD_TIER_RANK: Readonly<Record<HotReloadLevel, number>> = {
  [HotReloadLevel.L0_HOT_READ]: 0,
  [HotReloadLevel.L1_SUBTREE_RELOAD]: 1,
  [HotReloadLevel.L2_PROCESS_RESTART]: 2,
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= MAX_ASCII_CONTROL_CODE || code === ASCII_DEL_CODE) {
      return true
    }
  }
  return false
}

/** Zod v4 schema for a single permission level entry under `runtime.permissionLevels`. */
export const PermissionLevelSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH).meta({ title: '等级标识' }),
    label: z.string().min(MIN_NON_EMPTY_LENGTH).meta({ title: '显示名称' }),
    rank: z.number().int().min(MIN_NON_NEGATIVE).meta({ title: '权限权重' }),
    tierAlias: z
      .enum(['guest', 'member', 'moderator', 'admin', 'owner'])
      .optional()
      .meta({ title: '对应内置角色' }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global multi-bot channel routing defaults (`runtime.defaultChannelRouting`). */
export const DefaultChannelRoutingSchema = z
  .object({
    mode: z
      .enum(['shared', 'mention-only', 'primary-bot', 'exclusive-auto'])
      .default(DEFAULT_CHANNEL_ROUTING_MODE)
      .meta({ title: '默认路由模式', reloadTier: HotReloadLevel.L0_HOT_READ }),
    fallback: z
      .enum(['claim', 'silent'])
      .default(DEFAULT_CHANNEL_ROUTING_FALLBACK)
      .meta({ title: '无主机器人时策略', reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowMentionOverride: z
      .boolean()
      .default(true)
      .meta({ title: '允许 @提及 临时接管', reloadTier: HotReloadLevel.L0_HOT_READ }),
    failoverGraceMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .default(DEFAULT_FAILOVER_GRACE_MS)
      .meta({ title: '故障接管等待时间 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for log file output (`runtime.log.file`, L1 reload tier). */
export const LogFileConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用文件日志', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    dir: z
      .string()
      .trim()
      .min(MIN_NON_EMPTY_LENGTH)
      .refine(
        (value) => !hasControlCharacter(value) && !PATH_TRAVERSAL_SEGMENT_PATTERN.test(value),
        { message: '日志目录不能包含控制字符或 ".." 路径跳转' },
      )
      .optional()
      .meta({
        title: '日志目录',
        reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
      }),
    maxFileSizeMb: z
      .number()
      .int()
      .min(MIN_LOG_MAX_FILE_SIZE_MB)
      .max(MAX_LOG_MAX_FILE_SIZE_MB)
      .default(DEFAULT_LOG_MAX_FILE_SIZE_MB)
      .meta({ title: '单文件大小上限 (MB)', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    maxDays: z
      .number()
      .int()
      .min(MIN_LOG_MAX_DAYS)
      .max(MAX_LOG_MAX_DAYS)
      .default(DEFAULT_LOG_MAX_DAYS)
      .meta({ title: '保留天数', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for optional OpenTelemetry OTLP settings (`runtime.otel`, L1 reload tier). */
export const RuntimeOtelConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .meta({ title: '启用 OpenTelemetry', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    serviceName: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_OTEL_SERVICE_NAME)
      .meta({ title: '服务名称', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    otlpEndpoint: z
      .string()
      .url()
      .optional()
      .meta({ title: 'OTLP 上报端点', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    headers: z
      .record(
        z.string().min(MIN_NON_EMPTY_LENGTH),
        z.string().meta({ secret: true, reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
      )
      .optional()
      .meta({ title: '上报请求头', reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for logging settings (`runtime.log`). */
export const RuntimeLogConfigSchema = z
  .object({
    level: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      .default(DEFAULT_LOG_LEVEL)
      .meta({ title: '日志级别', reloadTier: HotReloadLevel.L0_HOT_READ }),
    ringBufferSize: z
      .number()
      .int()
      .min(MIN_LOG_RING_BUFFER_SIZE)
      .max(MAX_LOG_RING_BUFFER_SIZE)
      .default(DEFAULT_LOG_RING_BUFFER_SIZE)
      .meta({ title: '内存环形缓冲条数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    file: LogFileConfigSchema.prefault({}).meta({ title: '日志文件输出' }),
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
      .meta({ title: '排空等待超时 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
    hardTimeoutMs: z
      .number()
      .int()
      .min(MIN_SHUTDOWN_HARD_TIMEOUT_MS)
      .default(DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS)
      .meta({ title: '强制退出超时 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for command typo fuzzy-suggestion settings (`runtime.fuzzySuggest`). */
export const RuntimeFuzzySuggestConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用拼写纠错建议', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxDistance: z
      .number()
      .int()
      .min(MIN_FUZZY_MAX_DISTANCE)
      .max(MAX_FUZZY_MAX_DISTANCE)
      .default(DEFAULT_FUZZY_MAX_DISTANCE)
      .meta({ title: '最大编辑距离', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Filter AST compilation guardrails (`runtime.filters`). */
export const RuntimeFiltersConfigSchema = z
  .object({
    allowRegex: z
      .boolean()
      .default(true)
      .meta({ title: '允许正则匹配', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxDepth: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_DEPTH)
      .max(MAX_FILTER_MAX_DEPTH)
      .default(DEFAULT_FILTER_MAX_DEPTH)
      .meta({ title: '最大嵌套深度', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxNodes: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_NODES)
      .max(MAX_FILTER_MAX_NODES)
      .default(DEFAULT_FILTER_MAX_NODES)
      .meta({ title: '最大节点数', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxSetSize: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_SET_SIZE)
      .max(MAX_FILTER_MAX_SET_SIZE)
      .default(DEFAULT_FILTER_MAX_SET_SIZE)
      .meta({ title: '集合元素上限', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRegexInputLength: z
      .number()
      .int()
      .min(MIN_FILTER_MAX_REGEX_INPUT_LENGTH)
      .max(MAX_FILTER_MAX_REGEX_INPUT_LENGTH)
      .default(DEFAULT_FILTER_MAX_REGEX_INPUT_LENGTH)
      .meta({ title: '正则输入最大长度', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for unified identity cache and provisioning settings (`runtime.identity`). */
export const RuntimeIdentityConfigSchema = z
  .object({
    autoProvisionUser: z
      .boolean()
      .default(true)
      .meta({ title: '自动创建统一用户档案', reloadTier: HotReloadLevel.L0_HOT_READ }),
    cacheMaxSize: z
      .number()
      .int()
      .min(MIN_IDENTITY_CACHE_MAX_SIZE)
      .max(MAX_IDENTITY_CACHE_MAX_SIZE)
      .default(DEFAULT_IDENTITY_CACHE_MAX_SIZE)
      .meta({ title: '身份缓存容量', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    cacheTtlMs: z
      .number()
      .int()
      .min(MIN_IDENTITY_CACHE_TTL_MS)
      .max(MAX_IDENTITY_CACHE_TTL_MS)
      .default(DEFAULT_IDENTITY_CACHE_TTL_MS)
      .meta({ title: '身份缓存有效期 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    bindCodeTtlMs: z
      .number()
      .int()
      .min(MIN_IDENTITY_BIND_CODE_TTL_MS)
      .max(MAX_IDENTITY_BIND_CODE_TTL_MS)
      .default(DEFAULT_IDENTITY_BIND_CODE_TTL_MS)
      .meta({ title: '跨平台绑定码有效期 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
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
      .meta({ title: '调度巡检间隔 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    defaultTimezone: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_SCHEDULER_TIMEZONE)
      .meta({ title: '默认时区', reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultMisfirePolicy: z
      .enum(['skip', 'catch-up-once'])
      .default(DEFAULT_SCHEDULER_MISFIRE_POLICY)
      .meta({ title: '漏触发补偿策略', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SCHEDULER_MAX_RETRIES)
      .default(DEFAULT_SCHEDULER_MAX_RETRIES)
      .meta({ title: '最大重试次数', reloadTier: HotReloadLevel.L0_HOT_READ }),
    jobTimeoutMs: z
      .number()
      .int()
      .min(MIN_SCHEDULER_JOB_TIMEOUT_MS)
      .max(MAX_SCHEDULER_JOB_TIMEOUT_MS)
      .default(DEFAULT_SCHEDULER_JOB_TIMEOUT_MS)
      .meta({ title: '单次任务超时 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxRemindersPerUser: z
      .number()
      .int()
      .min(MIN_SCHEDULER_MAX_REMINDERS_PER_USER)
      .max(MAX_SCHEDULER_MAX_REMINDERS_PER_USER)
      .default(DEFAULT_SCHEDULER_MAX_REMINDERS_PER_USER)
      .meta({ title: '单用户提醒数量上限', reloadTier: HotReloadLevel.L0_HOT_READ }),
    leaseTimeoutMs: z
      .number()
      .int()
      .min(MIN_SCHEDULER_LEASE_TIMEOUT_MS)
      .max(MAX_SCHEDULER_LEASE_TIMEOUT_MS)
      .default(DEFAULT_SCHEDULER_LEASE_TIMEOUT_MS)
      .meta({ title: '任务租约超时 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    batchSize: z
      .number()
      .int()
      .min(MIN_SCHEDULER_BATCH_SIZE)
      .max(MAX_SCHEDULER_BATCH_SIZE)
      .default(DEFAULT_SCHEDULER_BATCH_SIZE)
      .meta({ title: '单批拉取任务数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for built-in outbound redaction and moderation (`runtime.outbound`, L0 hot-read). */
export const RuntimeOutboundConfigSchema = z
  .object({
    redactSecrets: z
      .boolean()
      .default(true)
      .meta({ title: '自动脱敏密钥', reloadTier: HotReloadLevel.L0_HOT_READ }),
    blockedKeywords: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_OUTBOUND_RULE_LENGTH))
      .max(MAX_OUTBOUND_RULES)
      .default(() => [])
      .meta({ title: '敏感词列表', reloadTier: HotReloadLevel.L0_HOT_READ }),
    blockedPatterns: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_OUTBOUND_RULE_LENGTH))
      .max(MAX_OUTBOUND_RULES)
      .default(() => [])
      .meta({ title: '敏感词正则规则', reloadTier: HotReloadLevel.L0_HOT_READ }),
    moderationAction: z
      .enum(['redact', 'block'])
      .default(DEFAULT_OUTBOUND_MODERATION_ACTION)
      .meta({ title: '命中处理方式', reloadTier: HotReloadLevel.L0_HOT_READ }),
    replacementText: z
      .string()
      .max(MAX_OUTBOUND_RULE_LENGTH)
      .default(DEFAULT_OUTBOUND_REPLACEMENT_TEXT)
      .meta({ title: '脱敏替换文本', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global runtime settings (`elysia.config.json#runtime`). */
export const RuntimeConfigSchema = z
  .object({
    prefixes: z
      .array(z.string())
      .default(() => [...DEFAULT_PREFIXES])
      .meta({
        title: '指令前缀',
        description: '触发斜杠/文本指令的前缀列表（例如 / 或 .）',
        group: 'basic',
        widget: 'tags',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    nicknames: z
      .array(z.string())
      .default(() => [...DEFAULT_NICKNAMES])
      .meta({
        title: '机器人昵称',
        description: '群聊中呼唤以下昵称可唤醒机器人或作为指令前缀',
        group: 'basic',
        widget: 'tags',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    defaultLocale: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_LOCALE).meta({
      title: '默认语言区域',
      description: '系统提示与指令文案默认语言（例如 zh-CN、en-US）',
      group: 'basic',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    fallbackLocale: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      title: '回退语言区域',
      description: '默认语言缺失翻译键时的回退语言',
      group: 'basic',
      span: 'half',
      advanced: true,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    i18nOverrides: z.record(z.string(), z.record(z.string(), z.string())).optional().meta({
      title: '文案覆盖表',
      description: '按语言区域覆盖内置文案键值',
      group: 'basic',
      advanced: true,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    selfMessagePolicy: z
      .enum(['ignore', 'observe-only', 'passthrough'])
      .default(DEFAULT_SELF_MESSAGE_POLICY)
      .meta({
        title: '自身消息处理策略',
        description: '收到机器人自己发出的消息时的处理方式',
        group: 'messaging',
        widget: 'segmented',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxSelfEchoHops: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SELF_ECHO_HOPS_LIMIT)
      .default(DEFAULT_MAX_SELF_ECHO_HOPS)
      .meta({
        title: '最大自回声跳数',
        description: '防止机器人互相无限回复的最大循环跳数',
        group: 'messaging',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    echoWindowMs: z
      .number()
      .int()
      .min(MIN_ECHO_WINDOW_MS)
      .max(MAX_ECHO_WINDOW_MS)
      .default(DEFAULT_ECHO_WINDOW_MS)
      .meta({
        title: '回声去重窗口',
        description: '短时间内检测相同自身消息的时间窗',
        group: 'messaging',
        span: 'half',
        unit: 'ms',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    promptDefaultTimeoutMs: z
      .number()
      .int()
      .min(MIN_PROMPT_TIMEOUT_MS)
      .max(MAX_PROMPT_TIMEOUT_MS)
      .default(DEFAULT_PROMPT_TIMEOUT_MS)
      .meta({
        title: '交互等待默认超时',
        description: '多轮指令交互 session.prompt() 的默认等待时长',
        group: 'messaging',
        span: 'half',
        unit: 'ms',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    emitUserErrorFallback: z.boolean().default(true).meta({
      title: '错误兜底提示',
      description: '指令执行出错时向用户发送友好的错误提示',
      group: 'messaging',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    strictSessionDisposedGuard: z.boolean().default(false).meta({
      title: '严格会话销毁守卫',
      description: '在会话已销毁后调用发送 API 时直接抛错（用于调试）',
      group: 'messaging',
      advanced: true,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    directNeedsPrefix: z.boolean().default(false).meta({
      title: '私聊强制需要前缀',
      description: '开启后在私聊窗口也必须带指令前缀才会触发指令',
      group: 'basic',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    fuzzySuggest: RuntimeFuzzySuggestConfigSchema.prefault({}).meta({
      title: '指令拼写纠错建议',
      description: '当用户输入近似指令名时自动给出候选提示',
      group: 'basic',
    }),
    strictSecrets: z.boolean().default(true).meta({
      title: '严格密钥模式',
      description: `禁止配置文件出现明文密钥，统一使用 \${secret:*} 或 \${env:*} 引用`,
      group: 'security',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    permissionLevels: z
      .array(PermissionLevelSchema)
      .default(() => DEFAULT_PERMISSION_LEVELS.map((level) => ({ ...level })))
      .meta({
        title: 'RBAC 权限等级表',
        description: '定义用户权限等级与权重（rank 越大权限越高）',
        group: 'security',
        widget: 'object-list',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    defaultChannelRouting: DefaultChannelRoutingSchema.prefault({}).meta({
      title: '多 Bot 默认频道路由',
      description: '多个机器人同在群聊时的默认响应与主备切换策略',
      group: 'messaging',
    }),
    filters: RuntimeFiltersConfigSchema.prefault({}).meta({
      title: '过滤器 AST 安全限额',
      description: '防止恶意复杂过滤表达式耗尽 CPU 的编译期护栏',
      group: 'security',
      advanced: true,
    }),
    outbound: RuntimeOutboundConfigSchema.prefault({}).meta({
      title: '出站脱敏与敏感词审核',
      description: '对机器人发出的消息自动执行密钥脱敏与违禁词拦截/替换',
      group: 'security',
    }),
    identity: RuntimeIdentityConfigSchema.prefault({}).meta({
      title: '跨平台统一身份',
      description: '控制自动建档、身份缓存与跨平台绑定码有效期',
      group: 'advanced',
      advanced: true,
    }),
    scheduler: RuntimeSchedulerConfigSchema.prefault({}).meta({
      title: '持久化定时任务调度器',
      description: '控制默认时区、漏触发补偿策略、重试次数与巡检间隔',
      group: 'advanced',
    }),
    log: RuntimeLogConfigSchema.prefault({}).meta({
      title: '日志级别与落盘',
      group: 'advanced',
      advanced: true,
    }),
    otel: RuntimeOtelConfigSchema.prefault({}).meta({
      title: 'OpenTelemetry 遥测导出',
      group: 'advanced',
      advanced: true,
    }),
    shutdown: RuntimeShutdownConfigSchema.prefault({}).meta({
      title: '优雅停机排空超时',
      group: 'advanced',
      advanced: true,
    }),
  })
  .strict()
  .meta({
    title: '核心运行时与消息总线',
    reloadTier: HotReloadLevel.L0_HOT_READ,
    uiGroups: [
      { id: 'basic', title: '基础交互与指令', description: '前缀、昵称与默认语言配置', order: 1 },
      {
        id: 'messaging',
        title: '消息路由与回声防护',
        description: '多 Bot 路由、交互超时与自回声策略',
        order: 2,
      },
      {
        id: 'security',
        title: '权限与内容安全',
        description: 'RBAC 等级、出站敏感词与密钥策略',
        order: 3,
      },
      {
        id: 'advanced',
        title: '调度器与底层参数',
        collapsible: true,
        defaultCollapsed: true,
        advanced: true,
        order: 4,
      },
    ],
  })

/** Zod v4 schema for database connection pool sizing (`database.pool`, L1 reload tier). */
export const DatabasePoolConfigSchema = z
  .object({
    max: z
      .number()
      .int()
      .min(MIN_DATABASE_POOL_MAX)
      .max(MAX_DATABASE_POOL_MAX)
      .default(DEFAULT_DATABASE_POOL_MAX)
      .meta({
        title: '最大连接数',
        description: 'PostgreSQL 连接池最大并发连接数量',
        span: 'half',
        reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
      }),
    min: z.number().int().min(MIN_NON_NEGATIVE).optional().meta({
      title: '最小空闲连接数',
      span: 'half',
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    }),
    idleTimeoutMs: z.number().int().min(MIN_NON_NEGATIVE).optional().meta({
      title: '空闲连接回收超时',
      unit: 'ms',
      span: 'half',
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    }),
  })
  .strict()
  .meta({
    title: 'PostgreSQL 连接池',
    description: '仅在使用 PostgreSQL 方言时生效',
    group: 'pool',
    visibleWhen: { field: 'dialect', eq: 'postgres' },
    reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
  })

/** Zod v4 schema for database configuration (`elysia.config.json#database`). */
export const DatabaseConfigSchema = z
  .object({
    dialect: z.enum(['sqlite', 'postgres']).default(DEFAULT_DATABASE_DIALECT).meta({
      title: '数据库引擎方言',
      description: '本地开箱即用推荐 SQLite WAL，高并发集群推荐 PostgreSQL 16',
      group: 'connection',
      widget: 'segmented',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    url: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_DATABASE_URL).meta({
      title: '数据库连接地址',
      description:
        'SQLite 示例：file:./data/elysia.db；PostgreSQL 示例：postgres://user:pass@host:5432/db',
      placeholder: 'file:./data/elysia.db',
      group: 'connection',
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    }),
    pool: DatabasePoolConfigSchema.prefault({}),
  })
  .strict()
  .meta({
    title: '数据库存储引擎',
    reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    uiGroups: [
      {
        id: 'connection',
        title: '存储连接',
        description: '选择 SQLite 或 PostgreSQL 数据源',
        order: 1,
      },
      {
        id: 'pool',
        title: '连接池参数',
        description: 'PostgreSQL 并发连接池上限与回收策略',
        visibleWhen: { field: 'dialect', eq: 'postgres' },
        order: 2,
      },
    ],
  })

/** Zod v4 schema for WebUI authentication settings (`webui.auth`, L0 reload tier). */
export const WebuiAuthConfigSchema = z
  .object({
    mode: z.enum(['token', 'cookie', 'both']).default(DEFAULT_WEBUI_AUTH_MODE).meta({
      title: '鉴权方式',
      description: 'cookie 支持账号密码登录；token 支持管理令牌头认证；both 同时允许两者',
      widget: 'segmented',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    adminToken: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({
        title: '静态管理员令牌',
        description: '供脚本或自动化调用的 Bearer Token，建议存入密钥库',
        secret: true,
        secretKeyHint: 'webui.admin_token',
        visibleWhen: { field: 'mode', in: ['token', 'both'] },
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    sessionTtlMs: z
      .number()
      .int()
      .min(MIN_WEBUI_SESSION_TTL_MS)
      .default(DEFAULT_WEBUI_SESSION_TTL_MS)
      .meta({
        title: '登录会话有效期',
        description: '浏览器 Cookie 会话保持登录的最大时长',
        unit: 'ms',
        span: 'half',
        visibleWhen: { field: 'mode', in: ['cookie', 'both'] },
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    allowObserver: z.boolean().default(true).meta({
      title: '允许只读观察者账号',
      description: '开启后可为只读运维人员签发 observer 权限会话',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
  })
  .strict()
  .meta({
    title: '访问鉴权与会话',
    group: 'security',
    reloadTier: HotReloadLevel.L0_HOT_READ,
  })

/** Zod v4 schema for optional WebUI TLS certificate paths (`webui.tls`, L2 reload tier). */
export const WebuiTlsConfigSchema = z
  .object({
    certPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      title: 'TLS 证书路径',
      description: 'PEM 格式服务器证书文件路径',
      widget: 'path',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    keyPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      title: 'TLS 私钥路径',
      description: 'PEM 格式服务器私钥文件路径',
      widget: 'path',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    caPath: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      title: 'CA 证书链路径（可选）',
      widget: 'path',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
  })
  .strict()
  .meta({
    title: 'HTTPS / TLS 证书',
    description: '配置后 WebUI 将切换为原生 HTTPS 监听',
    group: 'network',
    advanced: true,
    reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
  })

/** Zod v4 schema for WebUI WebSocket gateway settings (`webui.ws`, L0 reload tier). */
export const WebuiWsConfigSchema = z
  .object({
    heartbeatMs: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_HEARTBEAT_MS)
      .default(DEFAULT_WEBUI_WS_HEARTBEAT_MS)
      .meta({
        title: '心跳间隔',
        unit: 'ms',
        span: 'half',
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    replayBufferSize: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .max(MAX_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .default(DEFAULT_WEBUI_WS_REPLAY_BUFFER_SIZE)
      .meta({
        title: '断线补发缓冲区大小',
        unit: '条',
        span: 'half',
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    maxBufferedBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_MAX_BUFFERED_BYTES)
      .default(DEFAULT_WEBUI_WS_MAX_BUFFERED_BYTES)
      .meta({
        title: '单连接发送缓冲上限',
        unit: 'B',
        span: 'half',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    volatileMaxBufferedBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_WS_VOLATILE_BUFFERED_BYTES)
      .default(DEFAULT_WEBUI_WS_VOLATILE_BUFFERED_BYTES)
      .meta({
        title: '高频事件丢弃阈值',
        unit: 'B',
        span: 'half',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
  })
  .strict()
  .meta({
    title: 'WebSocket 实时通道',
    group: 'advanced',
    advanced: true,
    reloadTier: HotReloadLevel.L0_HOT_READ,
  })

/** Zod v4 schema for WebUI control plane Agent assistant defaults (`webui.assistant`, L0). */
export const WebuiAssistantConfigSchema = z
  .object({
    systemPrompt: z.string().default(DEFAULT_WEBUI_ASSISTANT_SYSTEM_PROMPT).meta({
      title: '控制台助手系统提示词',
      widget: 'textarea',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      title: '控制台对话专属模型',
      widget: 'combobox',
      optionsSource: LLM_MODEL_OPTIONS_SOURCE,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    allowedTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({
        title: '允许调用的工具白名单',
        description: '留空允许全部已注册工具；填写后仅向控制台对话暴露所选工具',
        widget: 'tags',
        optionsSource: AGENT_TOOL_OPTIONS_SOURCE,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    disabledTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({
        title: '禁用工具列表',
        widget: 'tags',
        optionsSource: AGENT_TOOL_OPTIONS_SOURCE,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
  })
  .strict()
  .meta({
    title: '控制台 Agent 助手',
    group: 'assistant',
    reloadTier: HotReloadLevel.L0_HOT_READ,
  })

/** Zod v4 schema for the resident WebUI control plane (`elysia.config.json#webui`). */
export const WebuiConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({
      title: '启用 WebUI 控制台',
      description: '启动时自动监听内置 HTTP/WebSocket 管理控制台',
      group: 'network',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    host: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_WEBUI_HOST).meta({
      title: '监听主机地址',
      description: '仅本机访问请保持 127.0.0.1；允许局域网访问可改为 0.0.0.0',
      placeholder: '127.0.0.1',
      group: 'network',
      span: 'half',
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    port: z
      .number()
      .int()
      .min(MIN_PORT_NUMBER)
      .max(MAX_PORT_NUMBER)
      .default(DEFAULT_WEBUI_PORT)
      .meta({
        title: '监听端口',
        description: 'WebUI 浏览器访问端口（默认 5140，修改后需重启生效）',
        group: 'network',
        span: 'half',
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    basePath: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_WEBUI_BASE_PATH).meta({
      title: '挂载基础路径',
      description: '反向代理子路径部署时使用（默认 /）',
      group: 'network',
      span: 'half',
      advanced: true,
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    auth: WebuiAuthConfigSchema.prefault({}),
    tls: WebuiTlsConfigSchema.optional(),
    trustedProxies: z
      .array(z.string())
      .default(() => [])
      .meta({
        title: '受信任反代 IP/CIDR',
        description: '位于 Nginx/Caddy 后方时用于解析客户端真实 IP',
        group: 'security',
        widget: 'tags',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    allowedOrigins: z
      .array(z.string())
      .default(() => [])
      .meta({
        title: '允许的跨域来源 (CORS)',
        description: '额外允许访问 WebUI API 的前端 Origin 白名单',
        group: 'security',
        widget: 'tags',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxUploadBytes: z
      .number()
      .int()
      .min(MIN_WEBUI_UPLOAD_BYTES)
      .default(DEFAULT_WEBUI_MAX_UPLOAD_BYTES)
      .meta({
        title: '单次上传大小上限',
        description: '限制通过 WebUI 上传附件或文件的最大字节数',
        group: 'advanced',
        unit: 'B',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    ws: WebuiWsConfigSchema.prefault({}),
    assistant: WebuiAssistantConfigSchema.prefault({}),
  })
  .strict()
  .meta({
    title: 'WebUI 控制平面',
    reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    uiGroups: [
      {
        id: 'network',
        title: '服务监听与网络',
        description: '配置控制台端口、绑定地址与 TLS 证书',
        order: 1,
      },
      {
        id: 'security',
        title: '鉴权与访问控制',
        description: '登录认证模式、管理令牌与跨域来源',
        order: 2,
      },
      {
        id: 'assistant',
        title: '控制台 Agent 助手',
        description: '配置控制台对话的默认系统提示词、专属模型与工具范围',
        order: 3,
      },
      {
        id: 'advanced',
        title: 'WebSocket 与上传限额',
        collapsible: true,
        defaultCollapsed: true,
        advanced: true,
        order: 4,
      },
    ],
  })

/** Zod v4 schema for Agent L1 micro-compaction settings (`agent.microcompact`). */
export const AgentMicrocompactConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用微压缩', reloadTier: HotReloadLevel.L0_HOT_READ }),
    keepRecentToolResults: z
      .number()
      .int()
      .min(MIN_MICROCOMPACT_KEEP_RECENT)
      .max(MAX_MICROCOMPACT_KEEP_RECENT)
      .default(DEFAULT_MICROCOMPACT_KEEP_RECENT)
      .meta({ title: '保留最近工具结果数', reloadTier: HotReloadLevel.L0_HOT_READ }),
    inlineCharLimit: z
      .number()
      .int()
      .min(MIN_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .max(MAX_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .default(DEFAULT_MICROCOMPACT_INLINE_CHAR_LIMIT)
      .meta({ title: '内联字符上限', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent L2/L3 compaction settings (`agent.compaction`). */
export const AgentCompactionConfigSchema = z
  .object({
    autoCompactRatio: z
      .number()
      .min(MIN_COMPACTION_AUTO_RATIO)
      .max(MAX_COMPACTION_AUTO_RATIO)
      .default(DEFAULT_COMPACTION_AUTO_RATIO)
      .meta({ title: '自动压缩阈值比例', reloadTier: HotReloadLevel.L0_HOT_READ }),
    keepTailTurns: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_COMPACTION_KEEP_TAIL_TURNS)
      .default(DEFAULT_COMPACTION_KEEP_TAIL_TURNS)
      .meta({ title: '保留末尾对话轮数', reloadTier: HotReloadLevel.L0_HOT_READ }),
    summaryModelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      title: '摘要专用模型',
      widget: 'combobox',
      optionsSource: LLM_MODEL_OPTIONS_SOURCE,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    maxReactiveCompactsPerTurn: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_REACTIVE_COMPACTS)
      .default(DEFAULT_AGENT_MAX_REACTIVE_COMPACTS)
      .meta({ title: '单轮被动压缩上限', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    reactiveCompactMinReclaimRatio: z
      .number()
      .min(MIN_AGENT_MIN_RECLAIM_RATIO)
      .max(MAX_AGENT_MIN_RECLAIM_RATIO)
      .default(DEFAULT_AGENT_MIN_RECLAIM_RATIO)
      .meta({ title: '被动压缩最小回收比例', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent OS sandbox containment settings (`agent.toolsSecurity.sandbox`, L2). */
export const AgentSandboxConfigSchema = z
  .object({
    mode: z
      .enum(['off', 'read-only', 'workspace-write'])
      .default(DEFAULT_SANDBOX_MODE)
      .meta({ title: '沙箱隔离模式', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    workspaceRoot: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ title: '沙箱工作目录', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    allowNetwork: z
      .boolean()
      .default(false)
      .meta({ title: '允许访问网络', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    allowEscalationApproval: z
      .boolean()
      .default(true)
      .meta({ title: '越权时允许请求人工审批', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    deniedPaths: z
      .array(z.string())
      .default(() => [...DEFAULT_SANDBOX_DENIED_PATHS])
      .meta({ title: '禁止访问路径', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    envAllowlist: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .optional()
      .meta({ title: '允许透传的环境变量', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    strictKernelIsolation: z
      .boolean()
      .default(false)
      .meta({ title: '严格内核级隔离', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for Agent tools security and sandbox settings (`agent.toolsSecurity`). */
export const AgentToolsSecurityConfigSchema = z
  .object({
    defaultToolTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_TOOL_TIMEOUT_MS)
      .max(MAX_AGENT_TOOL_TIMEOUT_MS)
      .default(DEFAULT_AGENT_TOOL_TIMEOUT_MS)
      .meta({ title: '工具默认超时 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxParallelToolsPerStep: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_PARALLEL_TOOLS)
      .max(MAX_AGENT_MAX_PARALLEL_TOOLS)
      .default(DEFAULT_AGENT_MAX_PARALLEL_TOOLS)
      .meta({ title: '单步最大并行工具数', reloadTier: HotReloadLevel.L0_HOT_READ }),
    eagerToolSoftLimit: z
      .number()
      .int()
      .min(MIN_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .max(MAX_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .default(DEFAULT_AGENT_EAGER_TOOL_SOFT_LIMIT)
      .meta({ title: '常驻工具数量上限', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    approvalTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_TIMEOUT_MS)
      .default(DEFAULT_AGENT_APPROVAL_TIMEOUT_MS)
      .meta({ title: '人工审批超时 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    approvalSweepIntervalMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_SWEEP_MS)
      .max(MAX_AGENT_APPROVAL_SWEEP_MS)
      .default(DEFAULT_AGENT_APPROVAL_SWEEP_MS)
      .meta({ title: '过期审批清理间隔 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    autoApproveLowRiskReadOnly: z
      .boolean()
      .default(true)
      .meta({ title: '自动放行低风险只读工具', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    allowSelfApproval: z
      .boolean()
      .default(true)
      .meta({ title: '允许触发者自行审批', reloadTier: HotReloadLevel.L0_HOT_READ }),
    sandbox: AgentSandboxConfigSchema.prefault({}).meta({ title: '操作系统沙箱' }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Agent `SKILL.md` discovery and 428 gate settings (`agent.skills`). */
export const AgentSkillsConfigSchema = z
  .object({
    roots: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [...DEFAULT_AGENT_SKILL_ROOTS])
      .meta({ title: '技能扫描目录', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    indexTokenBudget: z
      .number()
      .int()
      .min(MIN_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .max(MAX_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .default(DEFAULT_AGENT_SKILL_INDEX_TOKEN_BUDGET)
      .meta({ title: '技能索引 Token 预算', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    enforceSkillGate428: z
      .boolean()
      .default(true)
      .meta({ title: '强制启用 428 技能门禁', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for Agent subagent orchestration guardrails (`agent.subagents`, L2). */
export const AgentSubagentsConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用子代理', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    profileRoots: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [...DEFAULT_SUBAGENT_PROFILE_ROOTS])
      .meta({ title: '子代理配置目录', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    maxConcurrent: z
      .number()
      .int()
      .min(MIN_SUBAGENT_MAX_CONCURRENT)
      .max(MAX_SUBAGENT_MAX_CONCURRENT)
      .default(DEFAULT_SUBAGENT_MAX_CONCURRENT)
      .meta({ title: '最大并发子代理数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    maxDepth: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_SUBAGENT_MAX_DEPTH)
      .default(DEFAULT_SUBAGENT_MAX_DEPTH)
      .meta({ title: '最大嵌套深度', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    defaultMaxSteps: z
      .number()
      .int()
      .min(MIN_SUBAGENT_DEFAULT_MAX_STEPS)
      .max(MAX_SUBAGENT_DEFAULT_MAX_STEPS)
      .default(DEFAULT_SUBAGENT_DEFAULT_MAX_STEPS)
      .meta({ title: '默认最大步数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for global Agent runtime defaults (`elysia.config.json#agent`). */
export const AgentGlobalConfigSchema = z
  .object({
    defaultModel: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_AGENT_MODEL).meta({
      title: '默认对话模型',
      description: '从已注册的大模型 Provider 中选择默认推理模型（也可手动输入 provider/model）',
      group: 'model',
      widget: 'combobox',
      optionsSource: LLM_MODEL_OPTIONS_SOURCE,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    defaultTemperature: z
      .number()
      .min(MIN_AGENT_TEMPERATURE)
      .max(MAX_AGENT_TEMPERATURE)
      .default(DEFAULT_AGENT_TEMPERATURE)
      .meta({
        title: '默认采样温度',
        description: '数值越高回答越有创意，越低越稳定精确（0 ~ 2）',
        group: 'model',
        widget: 'slider',
        span: 'half',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxStepsPerTurn: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_STEPS)
      .max(MAX_AGENT_MAX_STEPS)
      .default(DEFAULT_AGENT_MAX_STEPS)
      .meta({
        title: '单轮最大推理步数',
        description: '单次对话允许连续调用工具的最大轮次',
        group: 'loop',
        span: 'half',
        unit: '步',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxConcurrentTurns: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_CONCURRENT_TURNS)
      .max(MAX_AGENT_MAX_CONCURRENT_TURNS)
      .default(DEFAULT_AGENT_MAX_CONCURRENT_TURNS)
      .meta({
        title: '最大并发对话数',
        group: 'loop',
        span: 'half',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxAutoContinuations: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_AUTO_CONTINUATIONS)
      .default(DEFAULT_AGENT_MAX_AUTO_CONTINUATIONS)
      .meta({
        title: '输出截断自动续写次数',
        group: 'loop',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    enableStreamingToolPrefetch: z.boolean().default(true).meta({
      title: '流式工具预执行',
      description: '在模型流式输出只读工具调用时提前并行准备执行',
      group: 'loop',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    maxStopHookRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_MAX_STOP_HOOK_RETRIES)
      .default(DEFAULT_AGENT_MAX_STOP_HOOK_RETRIES)
      .meta({
        title: '停止钩子最大重试次数',
        group: 'loop',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    llmRequestTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_LLM_TIMEOUT_MS)
      .max(MAX_AGENT_LLM_TIMEOUT_MS)
      .default(DEFAULT_AGENT_LLM_TIMEOUT_MS)
      .meta({
        title: '单次模型请求超时',
        group: 'model',
        span: 'half',
        unit: 'ms',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    llmTransientMaxRetries: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_AGENT_LLM_TRANSIENT_RETRIES)
      .default(DEFAULT_AGENT_LLM_TRANSIENT_RETRIES)
      .meta({
        title: '模型瞬态错误重试次数',
        group: 'model',
        span: 'half',
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    maxQueuedSessions: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_QUEUED_SESSIONS)
      .max(MAX_AGENT_MAX_QUEUED_SESSIONS)
      .default(DEFAULT_AGENT_MAX_QUEUED_SESSIONS)
      .meta({
        title: '最大排队会话数',
        group: 'loop',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    maxQueuedTurnsPerSession: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_QUEUED_TURNS_PER_SESSION)
      .max(MAX_AGENT_MAX_QUEUED_TURNS_PER_SESSION)
      .default(DEFAULT_AGENT_MAX_QUEUED_TURNS_PER_SESSION)
      .meta({
        title: '单会话最大排队轮数',
        group: 'loop',
        span: 'half',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    shutdownGraceMs: z
      .number()
      .int()
      .min(MIN_AGENT_SHUTDOWN_GRACE_MS)
      .max(MAX_AGENT_SHUTDOWN_GRACE_MS)
      .default(DEFAULT_AGENT_SHUTDOWN_GRACE_MS)
      .meta({
        title: '停机优雅等待时长',
        group: 'loop',
        span: 'half',
        unit: 'ms',
        advanced: true,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    spillThresholdBytes: z
      .number()
      .int()
      .min(MIN_AGENT_SPILL_THRESHOLD_BYTES)
      .max(MAX_AGENT_SPILL_THRESHOLD_BYTES)
      .default(DEFAULT_AGENT_SPILL_THRESHOLD_BYTES)
      .meta({
        title: '超长工具结果落盘阈值',
        group: 'context',
        span: 'half',
        unit: 'B',
        advanced: true,
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    spillPreviewChars: z
      .number()
      .int()
      .min(MIN_AGENT_SPILL_PREVIEW_CHARS)
      .max(MAX_AGENT_SPILL_PREVIEW_CHARS)
      .default(DEFAULT_AGENT_SPILL_PREVIEW_CHARS)
      .meta({
        title: '落盘结果预览字符数',
        group: 'context',
        span: 'half',
        unit: '字',
        advanced: true,
        reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
      }),
    microcompact: AgentMicrocompactConfigSchema.prefault({}).meta({
      title: 'L1 微压缩策略',
      description: '保留最近若干条工具原始输出并折叠更早的冗余结果',
      group: 'context',
    }),
    compaction: AgentCompactionConfigSchema.prefault({}).meta({
      title: 'L2/L3 上下文摘要压缩',
      description: '上下文占用接近窗口上限时自动生成对话摘要',
      group: 'context',
    }),
    toolsSecurity: AgentToolsSecurityConfigSchema.prefault({}).meta({
      title: '工具安全、审批与 OS 沙箱',
      description: '控制高风险工具审批策略、执行并发上限与操作系统沙箱隔离',
      group: 'security',
    }),
    skills: AgentSkillsConfigSchema.prefault({}).meta({
      title: 'Skill 技能发现与门禁',
      group: 'extensibility',
    }),
    subagents: AgentSubagentsConfigSchema.prefault({}).meta({
      title: '子代理并发与嵌套限制',
      group: 'extensibility',
    }),
  })
  .strict()
  .meta({
    title: 'Agent 推理引擎与沙箱',
    reloadTier: HotReloadLevel.L0_HOT_READ,
    uiGroups: [
      {
        id: 'model',
        title: '默认模型与请求参数',
        description: '指定默认推理模型、温度与网络超时',
        order: 1,
      },
      {
        id: 'loop',
        title: '推理循环与并发控制',
        description: '控制单轮步数上限与并发队列',
        order: 2,
      },
      {
        id: 'security',
        title: '工具安全与 OS 沙箱',
        order: 3,
      },
      {
        id: 'context',
        title: '上下文压缩与溢写',
        collapsible: true,
        defaultCollapsed: true,
        advanced: true,
        order: 4,
      },
      {
        id: 'extensibility',
        title: 'Skills 与子代理',
        collapsible: true,
        defaultCollapsed: true,
        advanced: true,
        order: 5,
      },
    ],
  })

/** Zod v4 schema for Bot-Agent wake-up trigger rules (`fusion.trigger`). */
export const FusionTriggerConfigSchema = z
  .object({
    directAutoReply: z
      .boolean()
      .default(true)
      .meta({ title: '私聊自动回复', reloadTier: HotReloadLevel.L0_HOT_READ }),
    mention: z
      .boolean()
      .default(true)
      .meta({ title: '@提及 触发', reloadTier: HotReloadLevel.L0_HOT_READ }),
    replyToBot: z
      .boolean()
      .default(true)
      .meta({ title: '回复机器人消息触发', reloadTier: HotReloadLevel.L0_HOT_READ }),
    nicknames: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .optional()
      .meta({ title: '触发昵称', reloadTier: HotReloadLevel.L0_HOT_READ }),
    prefixes: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({ title: '触发前缀', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent ambient chat buffer settings (`fusion.ambient`). */
export const FusionAmbientConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用环境上下文缓冲', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxMessagesPerChannel: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_MESSAGES)
      .max(MAX_FUSION_AMBIENT_MAX_MESSAGES)
      .default(DEFAULT_FUSION_AMBIENT_MAX_MESSAGES)
      .meta({ title: '单频道缓存消息上限', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxAgeMs: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_AGE_MS)
      .max(MAX_FUSION_AMBIENT_MAX_AGE_MS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_AGE_MS)
      .meta({ title: '消息缓存有效期 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    maxCharsPerMessage: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_CHARS)
      .max(MAX_FUSION_AMBIENT_MAX_CHARS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_CHARS)
      .meta({ title: '单条缓存字符上限', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    maxTrackedChannels: z
      .number()
      .int()
      .min(MIN_FUSION_AMBIENT_MAX_CHANNELS)
      .max(MAX_FUSION_AMBIENT_MAX_CHANNELS)
      .default(DEFAULT_FUSION_AMBIENT_MAX_CHANNELS)
      .meta({ title: '最大跟踪频道数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent burst message coalescing (`fusion.coalesce`). */
export const FusionCoalesceConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .meta({ title: '启用连发消息合并', reloadTier: HotReloadLevel.L0_HOT_READ }),
    windowMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .max(MAX_FUSION_COALESCE_WINDOW_MS)
      .default(DEFAULT_FUSION_COALESCE_WINDOW_MS)
      .meta({ title: '防抖等待窗口 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxWaitMs: z
      .number()
      .int()
      .min(MIN_FUSION_COALESCE_MAX_WAIT_MS)
      .max(MAX_FUSION_COALESCE_MAX_WAIT_MS)
      .default(DEFAULT_FUSION_COALESCE_MAX_WAIT_MS)
      .meta({ title: '最长合并等待 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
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
      .meta({ title: '消息编辑节流间隔 (ms)', reloadTier: HotReloadLevel.L0_HOT_READ }),
    chunkMaxChars: z
      .number()
      .int()
      .min(MIN_FUSION_STREAM_CHUNK_MAX_CHARS)
      .max(MAX_FUSION_STREAM_CHUNK_MAX_CHARS)
      .default(DEFAULT_FUSION_STREAM_CHUNK_MAX_CHARS)
      .meta({ title: '单条分片字符上限', reloadTier: HotReloadLevel.L0_HOT_READ }),
    showToolSummary: z
      .boolean()
      .default(true)
      .meta({ title: '显示工具调用摘要', reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for Bot-Agent channel outbound rate limiting (`fusion.rateLimit`, L2). */
export const FusionRateLimitConfigSchema = z
  .object({
    minIntervalMsPerChannel: z
      .number()
      .int()
      .min(MIN_FUSION_RATE_LIMIT_INTERVAL_MS)
      .max(MAX_FUSION_RATE_LIMIT_INTERVAL_MS)
      .default(DEFAULT_FUSION_RATE_LIMIT_INTERVAL_MS)
      .meta({ title: '单频道最小发送间隔 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    burstSize: z
      .number()
      .int()
      .min(MIN_FUSION_RATE_LIMIT_BURST)
      .max(MAX_FUSION_RATE_LIMIT_BURST)
      .default(DEFAULT_FUSION_RATE_LIMIT_BURST)
      .meta({ title: '允许突发发送条数', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for Bot-Agent cross-channel approval relay settings (`fusion.approvalRelay`, L2). */
export const FusionApprovalRelayConfigSchema = z
  .object({
    notifyMode: z
      .enum(['channel_card', 'admin_dm', 'both'])
      .default(DEFAULT_FUSION_APPROVAL_NOTIFY_MODE)
      .meta({ title: '审批通知方式', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    adminDedupWindowMs: z
      .number()
      .int()
      .min(MIN_FUSION_APPROVAL_DEDUP_MS)
      .max(MAX_FUSION_APPROVAL_DEDUP_MS)
      .default(DEFAULT_FUSION_APPROVAL_DEDUP_MS)
      .meta({ title: '管理员通知去重窗口 (ms)', reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for Bot-Agent persona prompt and tool scope (`fusion.persona`, L0). */
export const FusionPersonaConfigSchema = z
  .object({
    systemPrompt: z.string().default(DEFAULT_FUSION_PERSONA_SYSTEM_PROMPT).meta({
      title: '角色扮演系统提示词',
      widget: 'textarea',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      title: '聊天渠道专属模型',
      widget: 'combobox',
      optionsSource: LLM_MODEL_OPTIONS_SOURCE,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    allowedTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({
        title: '允许调用的工具白名单',
        description: '留空允许全部授权工具；填写后仅暴露所选工具',
        widget: 'tags',
        optionsSource: AGENT_TOOL_OPTIONS_SOURCE,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    disabledTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({
        title: '禁用工具列表',
        widget: 'tags',
        optionsSource: AGENT_TOOL_OPTIONS_SOURCE,
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
  })
  .strict()
  .meta({
    title: '角色人设与工具范围',
    group: 'persona',
    reloadTier: HotReloadLevel.L0_HOT_READ,
  })

/** Zod v4 schema for optional root-level Bot-Agent fusion settings (`elysia.config.json#fusion`). */
export const FusionConfigSchema = z
  .object({
    persona: FusionPersonaConfigSchema.prefault({}),
    mode: z.enum(['standard', 'delegated']).default(DEFAULT_FUSION_MODE).meta({
      title: '聊天融合模式',
      description: 'standard 为常规聊天自动回复；delegated 允许特定平台交由直播/导播插件托管',
      group: 'routing',
      widget: 'segmented',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    delegatedPlatforms: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default(() => [])
      .meta({
        title: '托管平台列表',
        description: '交由外部插件（如直播导播台）接管触发决策的平台名称（如 bililive）',
        group: 'routing',
        widget: 'tags',
        visibleWhen: { field: 'mode', eq: 'delegated' },
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    defaultRoutingMode: z
      .enum(['direct', 'channel_shared', 'thread_isolated', 'channel_per_user'])
      .default(DEFAULT_FUSION_ROUTING_MODE)
      .meta({
        title: '默认会话隔离粒度',
        description: '控制群聊上下文是频道共享、按子话题隔离还是按用户隔离',
        group: 'routing',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    autoForkOnQuote: z.boolean().default(true).meta({
      title: '引用消息自动分支',
      description: '回复历史消息时自动从对应对话节点分叉上下文',
      group: 'routing',
      span: 'half',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    busyPolicy: z
      .enum(['followup', 'steer_or_followup', 'busy_notice'])
      .default(DEFAULT_FUSION_BUSY_POLICY)
      .meta({
        title: '忙碌期追问策略',
        description: 'Agent 正在思考时用户继续发消息的处理策略',
        group: 'routing',
        span: 'half',
        reloadTier: HotReloadLevel.L0_HOT_READ,
      }),
    trigger: FusionTriggerConfigSchema.prefault({}).meta({
      title: '唤醒触发条件',
      description: '配置私聊自动回复、@提及、回复机器人与昵称唤醒开关',
      group: 'trigger',
    }),
    ambient: FusionAmbientConfigSchema.prefault({}).meta({
      title: '群聊环境上下文缓冲',
      description: '缓存未被唤醒前的近期群聊消息，唤醒时自动注入背景上下文',
      group: 'context',
    }),
    coalesce: FusionCoalesceConfigSchema.prefault({}).meta({
      title: '突发连发消息合并',
      description: '将用户短时间连续发出的多条短消息合并为一次推理请求',
      group: 'context',
    }),
    streaming: FusionStreamingConfigSchema.prefault({}).meta({
      title: '流式回复与分片输出',
      description: '控制编辑节流间隔、单条消息字符上限与工具调用摘要显示',
      group: 'delivery',
    }),
    rateLimit: FusionRateLimitConfigSchema.prefault({}).meta({
      title: '频道出站限流',
      group: 'delivery',
      advanced: true,
    }),
    approvalRelay: FusionApprovalRelayConfigSchema.prefault({}).meta({
      title: '跨渠道管理员审批中继',
      description: '高风险工具待审批时通过群卡片或私聊通知在线管理员',
      group: 'delivery',
    }),
  })
  .strict()
  .meta({
    title: 'Bot-Agent 聊天融合层',
    reloadTier: HotReloadLevel.L0_HOT_READ,
    uiGroups: [
      {
        id: 'persona',
        title: '角色人设与工具范围',
        description: '配置聊天渠道的角色扮演提示词、专属模型与工具白名单/禁用列表',
        order: 1,
      },
      {
        id: 'routing',
        title: '会话路由与模式',
        description: '融合运行模式、上下文隔离粒度与忙碌处理',
        order: 2,
      },
      {
        id: 'trigger',
        title: '消息唤醒触发器',
        order: 3,
      },
      {
        id: 'context',
        title: '环境缓冲与连发合并',
        description: '提升群聊自然感与连续输入合并',
        order: 4,
      },
      {
        id: 'delivery',
        title: '流式输出与审批中继',
        collapsible: true,
        defaultCollapsed: true,
        order: 5,
      },
    ],
  })

/** Zod v4 schema for a single declarative plugin entry (`elysia.config.json#entries[i]`). */
export const ConfigEntrySchema = z
  .object({
    id: z
      .string()
      .regex(ENTRY_ID_PATTERN, {
        message: '插件实例 ID 仅支持字母、数字、点、下划线、冒号与连字符（1~64 位）',
      })
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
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
              message: `无效的 "when" 条件表达式：${error.reason}`,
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
          message: `插件实例 ID「${entry.id}」重复`,
        })
        continue
      }
      seenIds.add(entry.id)
    }
  })
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

const SYSTEM_PLUGIN_SCHEMA_BY_PACKAGE: Readonly<Record<SystemPluginPackage, z.ZodType>> = {
  [SystemPluginPackage.WEBUI]: WebuiConfigSchema,
  [SystemPluginPackage.DATABASE]: DatabaseConfigSchema,
  [SystemPluginPackage.RUNTIME]: RuntimeConfigSchema,
  [SystemPluginPackage.AGENT]: AgentGlobalConfigSchema,
  [SystemPluginPackage.BOT_AGENT]: FusionConfigSchema,
}

/**
 * Look up the authoritative Zod v4 `Config` schema for a built-in system plugin specifier.
 *
 * @param pluginSpecifier - Package name (e.g. `@elysia-ai/plugin-webui`) or shorthand (`webui`).
 * @returns Built-in system plugin Zod schema, or `undefined`.
 */
export function resolveSystemPluginConfigSchema(pluginSpecifier: string): z.ZodType | undefined {
  const spec = findSystemPluginBridgeSpec(pluginSpecifier)
  return spec !== undefined ? SYSTEM_PLUGIN_SCHEMA_BY_PACKAGE[spec.packageName] : undefined
}

const ElysiaRootConfigInputSchema = z
  .object({
    $schema: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    schemaVersion: z
      .union([z.literal(CONFIG_SCHEMA_VERSION_V1), z.literal(CONFIG_SCHEMA_VERSION_CURRENT)])
      .optional()
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    // Minimal L0 kernel-level fields for schemaVersion: 2 (before any plugin mounts).
    strictSecrets: z.boolean().optional().meta({
      title: '严格密钥模式',
      description: `禁止配置文件出现明文密钥，统一使用 \${secret:*} 或 \${env:*} 引用`,
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    log: RuntimeLogConfigSchema.optional(),
    shutdown: RuntimeShutdownConfigSchema.optional(),
    otel: RuntimeOtelConfigSchema.optional(),
    // Legacy v1 top-level blocks (disallowed when schemaVersion === 2).
    runtime: RuntimeConfigSchema.optional(),
    database: DatabaseConfigSchema.optional(),
    webui: WebuiConfigSchema.optional(),
    agent: AgentGlobalConfigSchema.optional(),
    fusion: FusionConfigSchema.optional(),
    entries: ConfigEntriesSchema,
  })
  .strict()

type ElysiaRootConfigInput = z.infer<typeof ElysiaRootConfigInputSchema>

function hasAnyLegacyV1Block(raw: ElysiaRootConfigInput): boolean {
  return LEGACY_V1_ROOT_KEYS.some((key) => raw[key] !== undefined)
}

function resolveEffectiveSchemaVersion(
  raw: ElysiaRootConfigInput,
): typeof CONFIG_SCHEMA_VERSION_V1 | typeof CONFIG_SCHEMA_VERSION_CURRENT {
  if (raw.schemaVersion !== undefined) return raw.schemaVersion
  return hasAnyLegacyV1Block(raw) ? CONFIG_SCHEMA_VERSION_V1 : CONFIG_SCHEMA_VERSION_CURRENT
}

function validateSystemPluginEntries(
  entries: readonly ConfigEntry[],
  validationCtx: z.RefinementCtx,
): void {
  for (const [index, entry] of entries.entries()) {
    const schema = resolveSystemPluginConfigSchema(entry.plugin)
    if (schema === undefined) continue
    const parsed = schema.safeParse(entry.config)
    if (parsed.success) continue
    for (const issue of parsed.error.issues) {
      validationCtx.addIssue({
        code: 'custom',
        path: ['entries', index, 'config', ...issue.path],
        message: issue.message,
      })
    }
  }
}

function projectV2RootConfig(raw: ElysiaRootConfigInput): ElysiaRootConfig {
  const entries = raw.entries
  const systemConfigs = new Map<SystemPluginPackage, { entry: ConfigEntry; parsed: unknown }>()
  for (const entry of entries) {
    const spec = findSystemPluginBridgeSpec(entry.plugin)
    if (spec === undefined || systemConfigs.has(spec.packageName)) continue
    const schema = SYSTEM_PLUGIN_SCHEMA_BY_PACKAGE[spec.packageName]
    systemConfigs.set(spec.packageName, { entry, parsed: schema.parse(entry.config) })
  }

  const baseRuntime = (systemConfigs.get(SystemPluginPackage.RUNTIME)?.parsed ??
    RuntimeConfigSchema.parse({})) as ElysiaRootConfig['runtime']
  const runtime: ElysiaRootConfig['runtime'] = {
    ...baseRuntime,
    strictSecrets: raw.strictSecrets ?? baseRuntime.strictSecrets,
    log: raw.log ?? baseRuntime.log,
    shutdown: raw.shutdown ?? baseRuntime.shutdown,
    otel: raw.otel ?? baseRuntime.otel,
  }
  const database = (systemConfigs.get(SystemPluginPackage.DATABASE)?.parsed ??
    DatabaseConfigSchema.parse({})) as ElysiaRootConfig['database']
  const webuiRecord = systemConfigs.get(SystemPluginPackage.WEBUI)
  const parsedWebui = (webuiRecord?.parsed ??
    WebuiConfigSchema.parse({})) as ElysiaRootConfig['webui']
  const webui: ElysiaRootConfig['webui'] =
    webuiRecord !== undefined && !webuiRecord.entry.enabled
      ? { ...parsedWebui, enabled: false }
      : parsedWebui
  const agent = (systemConfigs.get(SystemPluginPackage.AGENT)?.parsed ??
    AgentGlobalConfigSchema.parse({})) as ElysiaRootConfig['agent']
  const fusion = (systemConfigs.get(SystemPluginPackage.BOT_AGENT)?.parsed ??
    FusionConfigSchema.parse({})) as ElysiaRootConfig['fusion']

  return {
    ...(raw.$schema !== undefined ? { $schema: raw.$schema } : {}),
    schemaVersion: CONFIG_SCHEMA_VERSION_CURRENT,
    ...(raw.strictSecrets !== undefined ? { strictSecrets: raw.strictSecrets } : {}),
    ...(raw.log !== undefined ? { log: raw.log } : {}),
    ...(raw.shutdown !== undefined ? { shutdown: raw.shutdown } : {}),
    ...(raw.otel !== undefined ? { otel: raw.otel } : {}),
    runtime,
    database,
    webui,
    agent,
    fusion,
    entries,
  }
}

/**
 * Authoritative `.strict()` Zod v4 root schema for `elysia.config.json`.
 *
 * Supports native `schemaVersion: 2` (all core capabilities modeled as `@elysia-ai/plugin-*`
 * entries inside `entries[]` with minimal top-level L0 kernel fields) as well as legacy
 * `schemaVersion: 1` documents (migratable cleanly via `elysia config migrate --apply`).
 */
export const ElysiaRootConfigSchema = ElysiaRootConfigInputSchema.superRefine((raw, ctx) => {
  if (resolveEffectiveSchemaVersion(raw) === CONFIG_SCHEMA_VERSION_CURRENT) {
    for (const legacyKey of LEGACY_V1_ROOT_KEYS) {
      if (raw[legacyKey] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [legacyKey],
          message: `schemaVersion 2 中不支持顶层 "${legacyKey}" 配置块；请改用 "entries[]" 中的 "@elysia-ai/plugin-*" 实例配置（或执行 "elysia config migrate --apply"）`,
        })
      }
    }
  }

  validateSystemPluginEntries(raw.entries, ctx)
}).transform((raw): ElysiaRootConfig => {
  if (resolveEffectiveSchemaVersion(raw) === CONFIG_SCHEMA_VERSION_CURRENT) {
    return projectV2RootConfig(raw)
  }

  return {
    ...(raw.$schema !== undefined ? { $schema: raw.$schema } : {}),
    schemaVersion: CONFIG_SCHEMA_VERSION_V1,
    runtime: raw.runtime ?? RuntimeConfigSchema.parse({}),
    database: raw.database ?? DatabaseConfigSchema.parse({}),
    webui: raw.webui ?? WebuiConfigSchema.parse({}),
    agent: raw.agent ?? AgentGlobalConfigSchema.parse({}),
    fusion: raw.fusion ?? FusionConfigSchema.parse({}),
    entries: raw.entries,
  }
}) satisfies z.ZodType<ElysiaRootConfig>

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
  readonly isMatched: boolean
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

function collectCompositeBranches(
  target: IntrospectableZodNode,
): readonly IntrospectableZodNode[] | undefined {
  if (target.def.type === UNION_SCHEMA_TYPE && target.def.options) {
    return target.def.options
  }
  if (target.def.type === INTERSECTION_SCHEMA_TYPE) {
    return [target.def.left, target.def.right].filter(
      (side): side is IntrospectableZodNode => side !== undefined,
    )
  }
  if (target.def.type === PIPE_SCHEMA_TYPE) {
    return [target.def.in, target.def.out].filter(
      (end): end is IntrospectableZodNode => end !== undefined,
    )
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
    if (!outcome.isMatched) continue
    matchedMeta =
      matchedMeta === undefined ? outcome.meta : mergeBranchFieldMeta(matchedMeta, outcome.meta)
  }
  return matchedMeta !== undefined
    ? { isMatched: true, meta: matchedMeta }
    : { isMatched: false, meta: inheritedMeta }
}

function resolveCompositeAtSegment(
  target: IntrospectableZodNode,
  segments: JsonPath,
  index: number,
  meta: ConfigFieldMeta,
  activeNodes: Set<IntrospectableZodNode>,
): PathMetaResolution | undefined {
  const branches = collectCompositeBranches(target)
  if (branches !== undefined) {
    return resolveBranchCandidates(branches, segments, index, meta, activeNodes)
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
    const tupleIndex = parseTupleIndex(segment)
    const tupleItem = tupleIndex !== undefined ? target.def.items?.[tupleIndex] : undefined
    return tupleItem ?? target.def.rest ?? undefined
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
    return { isMatched: index >= segments.length, meta: step.meta }
  }

  activeNodes.add(target)
  try {
    const composite = resolveCompositeAtSegment(target, segments, index, step.meta, activeNodes)
    if (composite !== undefined) return composite
    const segment = segments[index]
    // Treat open wildcard schemas (z.unknown/z.any) as matching arbitrary nested paths so
    // unannotated plugin config fields inherit their parent reloadTier instead of falling back to L2.
    if (segment === undefined || OPEN_VALUE_SCHEMA_TYPES.has(target.def.type)) {
      return { isMatched: true, meta: step.meta }
    }
    const child = resolveDirectChildNode(target, segment)
    if (!child) {
      return { isMatched: false, meta: step.meta }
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
  if (target.def.type === TUPLE_SCHEMA_TYPE) {
    visitTupleSecretPaths(target, prefix, ctx)
    return
  }
  const compositeBranches = collectCompositeBranches(target)
  if (compositeBranches !== undefined) {
    for (const branchNode of compositeBranches) {
      visitSecretPaths(branchNode, prefix, ctx)
    }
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
