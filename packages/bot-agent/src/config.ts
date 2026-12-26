/**
 * Configuration schemas, orchestration modes, conversation routing modes,
 * status ranks, and channel fusion profile resolution for `@elysia-ai/bot-agent`.
 */

import type { ChannelTarget } from '@elysia-ai/protocol'
import { z } from 'zod'

const MIN_NON_EMPTY_LENGTH = 1
const DEFAULT_PERSONA_SYSTEM_PROMPT = ''
const DISABLED_COALESCE_WINDOW_MS = 0

const DEFAULT_TRIGGER_NICKNAMES: readonly string[] = Object.freeze(['爱莉希雅', '爱莉', 'Elysia'])

const MIN_AMBIENT_MAX_MESSAGES = 1
const MAX_AMBIENT_MAX_MESSAGES = 100
/** Default maximum number of ambient messages retained per channel ring buffer. */
export const DEFAULT_AMBIENT_MAX_MESSAGES = 20

const MIN_AMBIENT_MAX_AGE_MS = 30_000
const MAX_AMBIENT_MAX_AGE_MS = 3_600_000
/** Default retention TTL (15 minutes) for ambient chat entries. */
export const DEFAULT_AMBIENT_MAX_AGE_MS = 900_000

const MIN_AMBIENT_MAX_CHARS = 50
const MAX_AMBIENT_MAX_CHARS = 2_000
/** Default per-message character truncation limit for ambient chat entries. */
export const DEFAULT_AMBIENT_MAX_CHARS = 300

const MIN_AMBIENT_MAX_CHANNELS = 10
const MAX_AMBIENT_MAX_CHANNELS = 10_000
/** Default maximum number of channels tracked in the ambient LRU map. */
export const DEFAULT_AMBIENT_MAX_CHANNELS = 1_000

const MIN_COALESCE_WINDOW_MS = 0
const MAX_COALESCE_WINDOW_MS = 5_000
/** Default sliding debounce window in milliseconds for coalescing burst messages. */
export const DEFAULT_COALESCE_WINDOW_MS = 1_000

const MIN_COALESCE_MAX_WAIT_MS = 500
const MAX_COALESCE_MAX_WAIT_MS = 10_000
/** Default upper bound in milliseconds before a coalesced batch is forcefully flushed. */
export const DEFAULT_COALESCE_MAX_WAIT_MS = 3_000

const MIN_STREAM_EDIT_THROTTLE_MS = 200
const MAX_STREAM_EDIT_THROTTLE_MS = 5_000
/** Default minimum interval in milliseconds between in-place streaming edits. */
export const DEFAULT_STREAM_EDIT_THROTTLE_MS = 700

const MIN_STREAM_CHUNK_MAX_CHARS = 400
const MAX_STREAM_CHUNK_MAX_CHARS = 4_000
/** Default maximum character budget per outbound chunk on non-editable IM platforms. */
export const DEFAULT_STREAM_CHUNK_MAX_CHARS = 1_800

const MIN_RATE_LIMIT_INTERVAL_MS = 100
const MAX_RATE_LIMIT_INTERVAL_MS = 10_000
/** Default minimum steady-state send interval per channel in milliseconds. */
export const DEFAULT_RATE_LIMIT_INTERVAL_MS = 1_000

const MIN_RATE_LIMIT_BURST = 1
const MAX_RATE_LIMIT_BURST = 10
/** Default burst token capacity per channel in the shared outbound rate limiter. */
export const DEFAULT_RATE_LIMIT_BURST = 3

const MIN_APPROVAL_DEDUP_WINDOW_MS = 5_000
const MAX_APPROVAL_DEDUP_WINDOW_MS = 300_000
/** Default deduplication window in milliseconds for admin approval notifications. */
export const DEFAULT_APPROVAL_DEDUP_WINDOW_MS = 30_000

/**
 * Orchestration ownership modes governing whether `ctx.fusion` initiates Agent turns.
 *
 * - `standard`: `ctx.fusion` handles triggering, coalescing, and `ctx.agent.submitTurn()`.
 * - `delegated`: `ctx.fusion` yields turn orchestration to a dedicated upstream plugin
 *   (for example a live-streaming orchestrator at `MiddlewareOrder.FUSION - 10`), never
 *   calling `submitTurn()` even during plugin reload gaps.
 */
export const FusionOrchestrationMode = {
  STANDARD: 'standard',
  DELEGATED: 'delegated',
} as const

/** Union of valid {@link FusionOrchestrationMode} string values. */
export type FusionOrchestrationMode =
  (typeof FusionOrchestrationMode)[keyof typeof FusionOrchestrationMode]

/**
 * Four-state logical conversation routing modes determining how inbound chat messages
 * map onto persistent Agent session `conversationKey` values.
 */
export const ConversationRouteMode = {
  DIRECT: 'direct',
  CHANNEL_SHARED: 'channel_shared',
  THREAD_ISOLATED: 'thread_isolated',
  CHANNEL_PER_USER: 'channel_per_user',
} as const

/** Union of valid {@link ConversationRouteMode} string values. */
export type ConversationRouteMode =
  (typeof ConversationRouteMode)[keyof typeof ConversationRouteMode]

/** Alias matching `docs/40-modules/agent/435-bot-agent-fusion.md` naming (`ConversationRoutingMode`). */
export const ConversationRoutingMode = ConversationRouteMode

/** Type alias matching {@link ConversationRouteMode}. */
export type ConversationRoutingMode = ConversationRouteMode

/**
 * Policy governing inbound messages that arrive while a session already has an active Turn.
 */
export const BusyTurnPolicy = {
  FOLLOWUP: 'followup',
  STEER_OR_FOLLOWUP: 'steer_or_followup',
  BUSY_NOTICE: 'busy_notice',
} as const

/** Union of valid {@link BusyTurnPolicy} string values. */
export type BusyTurnPolicy = (typeof BusyTurnPolicy)[keyof typeof BusyTurnPolicy]

/**
 * Monotonic status progression rank for streaming reply anchors (`waiting < working < done`).
 *
 * Strictly prevents delayed out-of-order network updates from regressing a terminal reply
 * back into an earlier thinking/waiting state.
 */
export const StatusRank = {
  WAITING: 0,
  WORKING: 1,
  DONE: 2,
} as const

/** Union of valid numeric {@link StatusRank} values (`0 | 1 | 2`). */
export type StatusRank = (typeof StatusRank)[keyof typeof StatusRank]

/**
 * Delivery channel modes for cross-platform approval relay notifications.
 */
export const ApprovalNotifyMode = {
  CHANNEL_CARD: 'channel_card',
  ADMIN_DM: 'admin_dm',
  BOTH: 'both',
} as const

/** Union of valid {@link ApprovalNotifyMode} string values. */
export type ApprovalNotifyMode = (typeof ApprovalNotifyMode)[keyof typeof ApprovalNotifyMode]

/**
 * Machine-readable error codes emitted by `@elysia-ai/bot-agent`.
 */
export const FusionErrorCode = {
  INVALID_CONFIG: 'FUSION_INVALID_CONFIG',
  STREAM_HUB_CLOSED: 'FUSION_STREAM_HUB_CLOSED',
  RATE_LIMITER_CLOSED: 'FUSION_RATE_LIMITER_CLOSED',
} as const

/** Union of valid {@link FusionErrorCode} string values. */
export type FusionErrorCode = (typeof FusionErrorCode)[keyof typeof FusionErrorCode]

/**
 * Zod v4 schema for wake-up trigger rules (`trigger` section of fusion config).
 */
export const TriggerConfigSchema = z.object({
  directAutoReply: z.boolean().default(true),
  mention: z.boolean().default(true),
  replyToBot: z.boolean().default(true),
  nicknames: z
    .array(z.string().min(MIN_NON_EMPTY_LENGTH))
    .default(() => [...DEFAULT_TRIGGER_NICKNAMES]),
  prefixes: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default(() => []),
})

/**
 * Zod v4 schema for the bounded in-memory ambient chat buffer (`ambient` section).
 */
export const AmbientConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxMessagesPerChannel: z
    .number()
    .int()
    .min(MIN_AMBIENT_MAX_MESSAGES)
    .max(MAX_AMBIENT_MAX_MESSAGES)
    .default(DEFAULT_AMBIENT_MAX_MESSAGES),
  maxAgeMs: z
    .number()
    .int()
    .min(MIN_AMBIENT_MAX_AGE_MS)
    .max(MAX_AMBIENT_MAX_AGE_MS)
    .default(DEFAULT_AMBIENT_MAX_AGE_MS),
  maxCharsPerMessage: z
    .number()
    .int()
    .min(MIN_AMBIENT_MAX_CHARS)
    .max(MAX_AMBIENT_MAX_CHARS)
    .default(DEFAULT_AMBIENT_MAX_CHARS),
  maxTrackedChannels: z
    .number()
    .int()
    .min(MIN_AMBIENT_MAX_CHANNELS)
    .max(MAX_AMBIENT_MAX_CHANNELS)
    .default(DEFAULT_AMBIENT_MAX_CHANNELS),
})

/**
 * Zod v4 schema for per-`(conversationKey, userId)` burst message coalescing (`coalesce` section).
 */
export const CoalesceConfigSchema = z.object({
  enabled: z.boolean().default(true),
  windowMs: z
    .number()
    .int()
    .min(MIN_COALESCE_WINDOW_MS)
    .max(MAX_COALESCE_WINDOW_MS)
    .default(DEFAULT_COALESCE_WINDOW_MS),
  maxWaitMs: z
    .number()
    .int()
    .min(MIN_COALESCE_MAX_WAIT_MS)
    .max(MAX_COALESCE_MAX_WAIT_MS)
    .default(DEFAULT_COALESCE_MAX_WAIT_MS),
})

/**
 * Zod v4 schema for platform-adaptive streaming and chunking (`streaming` section).
 */
export const StreamingConfigSchema = z.object({
  editThrottleMs: z
    .number()
    .int()
    .min(MIN_STREAM_EDIT_THROTTLE_MS)
    .max(MAX_STREAM_EDIT_THROTTLE_MS)
    .default(DEFAULT_STREAM_EDIT_THROTTLE_MS),
  chunkMaxChars: z
    .number()
    .int()
    .min(MIN_STREAM_CHUNK_MAX_CHARS)
    .max(MAX_STREAM_CHUNK_MAX_CHARS)
    .default(DEFAULT_STREAM_CHUNK_MAX_CHARS),
  showToolSummary: z.boolean().default(true),
})

/**
 * Zod v4 schema for channel-shared outbound rate limiting (`rateLimit` section).
 */
export const RateLimitConfigSchema = z.object({
  minIntervalMsPerChannel: z
    .number()
    .int()
    .min(MIN_RATE_LIMIT_INTERVAL_MS)
    .max(MAX_RATE_LIMIT_INTERVAL_MS)
    .default(DEFAULT_RATE_LIMIT_INTERVAL_MS),
  burstSize: z
    .number()
    .int()
    .min(MIN_RATE_LIMIT_BURST)
    .max(MAX_RATE_LIMIT_BURST)
    .default(DEFAULT_RATE_LIMIT_BURST),
})

/**
 * Zod v4 schema for cross-channel approval notification relay settings (`approvalRelay` section).
 */
export const ApprovalRelayConfigSchema = z.object({
  notifyMode: z
    .enum([ApprovalNotifyMode.CHANNEL_CARD, ApprovalNotifyMode.ADMIN_DM, ApprovalNotifyMode.BOTH])
    .default(ApprovalNotifyMode.CHANNEL_CARD),
  adminDedupWindowMs: z
    .number()
    .int()
    .min(MIN_APPROVAL_DEDUP_WINDOW_MS)
    .max(MAX_APPROVAL_DEDUP_WINDOW_MS)
    .default(DEFAULT_APPROVAL_DEDUP_WINDOW_MS),
})

/**
 * Zod v4 schema for role persona prompt, model override, and tool restrictions (`persona` section).
 */
export const PersonaConfigSchema = z.object({
  systemPrompt: z.string().default(DEFAULT_PERSONA_SYSTEM_PROMPT),
  modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  allowedTools: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default(() => []),
  disabledTools: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default(() => []),
})

/**
 * Authoritative Zod v4 schema for `@elysia-ai/bot-agent` fusion configuration.
 *
 * All nested object schemas use `.prefault({})` per Zod v4 conventions so partial
 * overrides and empty configs populate every nested default cleanly.
 */
export const BotAgentFusionConfigSchema = z.object({
  persona: PersonaConfigSchema.prefault({}),
  mode: z
    .enum([FusionOrchestrationMode.STANDARD, FusionOrchestrationMode.DELEGATED])
    .default(FusionOrchestrationMode.STANDARD),
  delegatedPlatforms: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default(() => []),
  defaultRoutingMode: z
    .enum([
      ConversationRouteMode.DIRECT,
      ConversationRouteMode.CHANNEL_SHARED,
      ConversationRouteMode.THREAD_ISOLATED,
      ConversationRouteMode.CHANNEL_PER_USER,
    ])
    .default(ConversationRouteMode.CHANNEL_SHARED),
  autoForkOnQuote: z.boolean().default(true),
  trigger: TriggerConfigSchema.prefault({}),
  ambient: AmbientConfigSchema.prefault({}),
  coalesce: CoalesceConfigSchema.prefault({}),
  busyPolicy: z
    .enum([BusyTurnPolicy.FOLLOWUP, BusyTurnPolicy.STEER_OR_FOLLOWUP, BusyTurnPolicy.BUSY_NOTICE])
    .default(BusyTurnPolicy.STEER_OR_FOLLOWUP),
  streaming: StreamingConfigSchema.prefault({}),
  rateLimit: RateLimitConfigSchema.prefault({}),
  approvalRelay: ApprovalRelayConfigSchema.prefault({}),
})

/** Parsed and defaulted fusion configuration inferred from {@link BotAgentFusionConfigSchema}. */
export type BotAgentFusionConfig = z.infer<typeof BotAgentFusionConfigSchema>

/** Partial caller input accepted by {@link BotAgentFusionConfigSchema}. */
export type BotAgentFusionConfigInput = z.input<typeof BotAgentFusionConfigSchema>

/**
 * Effective per-channel fusion policy profile governing routing, triggering,
 * ambient sampling, coalescing, and optional model/tool narrowing.
 */
export interface ChannelFusionProfile {
  /** Persistent channel target that this profile governs. */
  readonly target: ChannelTarget
  /** Orchestration ownership mode (`'standard'` vs `'delegated'`). */
  readonly mode: FusionOrchestrationMode
  /** Logical conversation key routing mode for this channel. */
  readonly routingMode: ConversationRouteMode
  /** Whether quoting a message in `thread_isolated` mode records a fork parent key. */
  readonly autoForkOnQuote: boolean
  /** Whether explicit `@Bot` mentions wake the Agent in this channel. */
  readonly triggerOnMention: boolean
  /** Whether replying to one of the Bot's messages wakes the Agent. */
  readonly triggerOnReplyToBot: boolean
  /** Case-insensitive leading nickname prefixes that wake the Agent. */
  readonly triggerNicknames: readonly string[]
  /** Whether inbound group chatter is sampled into the in-memory ambient ring buffer. */
  readonly ambientBufferEnabled: boolean
  /** Maximum unread ambient messages injected per Agent turn in this channel. */
  readonly ambientMaxMessages: number
  /** Sliding debounce coalescing window in milliseconds (`0` disables coalescing). */
  readonly coalesceWindowMs: number
  /** Strategy applied when a new trigger arrives while a Turn is already running. */
  readonly busyPolicy: BusyTurnPolicy
  /** Optional role-playing system prompt injected into turns for this channel. */
  readonly systemPrompt?: string
  /** Optional channel-specific canonical `<providerId>/<modelName>` override. */
  readonly modelId?: string
  /** Optional L3 channel allowlist monotonically narrowing permitted tool names. */
  readonly allowedTools?: readonly string[]
  /** Optional tool names excluded from model visibility and rejected if invoked. */
  readonly disabledTools?: readonly string[]
}

/**
 * Partial override payload accepted by `ctx.fusion.attachChannel()` where omitted
 * fields inherit from the active {@link BotAgentFusionConfig}.
 */
export type ChannelFusionProfileInput = {
  readonly target: ChannelTarget
} & Partial<Omit<ChannelFusionProfile, 'target'>>

/**
 * Validate and normalize raw configuration input against {@link BotAgentFusionConfigSchema}.
 *
 * @param raw - Optional partial configuration object (defaults to `{}`).
 * @returns Fully defaulted {@link BotAgentFusionConfig}.
 */
export function parseBotAgentFusionConfig(raw?: unknown): BotAgentFusionConfig {
  return BotAgentFusionConfigSchema.parse(raw ?? {})
}

/**
 * Determine whether a target channel is in `delegated` orchestration mode under
 * global config, platform-level `delegatedPlatforms`, or channel profile overrides.
 *
 * Platform-level delegation acts as a fail-safe ceiling so dedicated orchestrators
 * (such as live-streaming plugins) never suffer duplicate turn triggers during reloads.
 *
 * @param target - Persistent inbound channel target.
 * @param config - Active parsed {@link BotAgentFusionConfig}.
 * @param override - Optional per-channel profile override.
 * @returns `true` when `ctx.fusion` MUST skip initiating `submitTurn()`.
 */
export function isChannelDelegated(
  target: ChannelTarget,
  config: BotAgentFusionConfig,
  override?: ChannelFusionProfileInput,
): boolean {
  if (config.delegatedPlatforms.includes(target.platform)) return true
  if (override?.mode !== undefined) {
    return override.mode === FusionOrchestrationMode.DELEGATED
  }
  return config.mode === FusionOrchestrationMode.DELEGATED
}

function resolveProfileAllowedTools(
  overrideAllowedTools: readonly string[] | undefined,
  globalAllowedTools: readonly string[],
): readonly string[] | undefined {
  if (overrideAllowedTools !== undefined) {
    return Object.freeze([...overrideAllowedTools])
  }
  return globalAllowedTools.length > 0 ? Object.freeze([...globalAllowedTools]) : undefined
}

/**
 * Resolve the complete, frozen {@link ChannelFusionProfile} for `target` by merging
 * optional channel overrides over global {@link BotAgentFusionConfig} defaults.
 *
 * Native thread targets (`target.threadId` non-empty) default to `thread_isolated`
 * unless an explicit `override.routingMode` is configured.
 *
 * @param target - Persistent target channel.
 * @param config - Active parsed global fusion configuration.
 * @param override - Optional channel-specific override attached via `attachChannel()`.
 * @returns Frozen effective {@link ChannelFusionProfile}.
 */
export function resolveChannelFusionProfile(
  target: ChannelTarget,
  config: BotAgentFusionConfig,
  override?: ChannelFusionProfileInput,
): ChannelFusionProfile {
  const mode = isChannelDelegated(target, config, override)
    ? FusionOrchestrationMode.DELEGATED
    : FusionOrchestrationMode.STANDARD
  const hasNativeThread = target.threadId !== undefined && target.threadId.length > 0
  const fallbackRoutingMode = hasNativeThread
    ? ConversationRouteMode.THREAD_ISOLATED
    : config.defaultRoutingMode
  const routingMode = target.isDirect
    ? ConversationRouteMode.DIRECT
    : (override?.routingMode ?? fallbackRoutingMode)

  const mergedDisabledTools = [
    ...new Set([...config.persona.disabledTools, ...(override?.disabledTools ?? [])]),
  ]
  const resolvedAllowedTools = resolveProfileAllowedTools(
    override?.allowedTools,
    config.persona.allowedTools,
  )
  const resolvedSystemPrompt = override?.systemPrompt ?? config.persona.systemPrompt

  return Object.freeze({
    target: Object.freeze({ ...target }),
    mode,
    routingMode,
    autoForkOnQuote: override?.autoForkOnQuote ?? config.autoForkOnQuote,
    triggerOnMention: override?.triggerOnMention ?? config.trigger.mention,
    triggerOnReplyToBot: override?.triggerOnReplyToBot ?? config.trigger.replyToBot,
    triggerNicknames: Object.freeze([...(override?.triggerNicknames ?? config.trigger.nicknames)]),
    ambientBufferEnabled: override?.ambientBufferEnabled ?? config.ambient.enabled,
    ambientMaxMessages: override?.ambientMaxMessages ?? config.ambient.maxMessagesPerChannel,
    coalesceWindowMs:
      override?.coalesceWindowMs ??
      (config.coalesce.enabled ? config.coalesce.windowMs : DISABLED_COALESCE_WINDOW_MS),
    busyPolicy: override?.busyPolicy ?? config.busyPolicy,
    ...(resolvedSystemPrompt.length > 0 ? { systemPrompt: resolvedSystemPrompt } : {}),
    modelId: override?.modelId ?? config.persona.modelId,
    allowedTools: resolvedAllowedTools,
    ...(mergedDisabledTools.length > 0
      ? { disabledTools: Object.freeze(mergedDisabledTools) }
      : {}),
  })
}
