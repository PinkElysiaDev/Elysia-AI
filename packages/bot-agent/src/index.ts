/**
 * Public entrypoint for `@elysia-ai/bot-agent` (L4 Bot x Agent native fusion layer):
 * configuration schemas & delegation modes, 4-mode `ConversationKey` resolution,
 * bounded redacted in-memory `AmbientBuffer`, sliding `MessageCoalescer`, authenticated
 * prompt envelope builder, fault-isolated `StreamHub` with monotonic status rank guards,
 * Markdown code-fence-aware IM chunker + `ChannelRateLimiter`, and `BotAgentFusionService`
 * (`ctx.fusion`).
 */

import type { BotAgentFusionService } from './service.ts'

export {
  AmbientBuffer,
  type AmbientBufferOptions,
  type AmbientConsumeOptions,
  type AmbientMessageEntry,
  createAmbientBuffer,
} from './ambient-buffer.ts'
export {
  AmbientConfigSchema,
  ApprovalNotifyMode,
  ApprovalRelayConfigSchema,
  type BotAgentFusionConfig,
  type BotAgentFusionConfigInput,
  BotAgentFusionConfigSchema,
  BusyTurnPolicy,
  type ChannelFusionProfile,
  type ChannelFusionProfileInput,
  CoalesceConfigSchema,
  ConversationRouteMode,
  ConversationRoutingMode,
  DEFAULT_AMBIENT_MAX_AGE_MS,
  DEFAULT_AMBIENT_MAX_CHANNELS,
  DEFAULT_AMBIENT_MAX_CHARS,
  DEFAULT_AMBIENT_MAX_MESSAGES,
  DEFAULT_APPROVAL_DEDUP_WINDOW_MS,
  DEFAULT_COALESCE_MAX_WAIT_MS,
  DEFAULT_COALESCE_WINDOW_MS,
  DEFAULT_RATE_LIMIT_BURST,
  DEFAULT_RATE_LIMIT_INTERVAL_MS,
  DEFAULT_STREAM_CHUNK_MAX_CHARS,
  DEFAULT_STREAM_EDIT_THROTTLE_MS,
  FusionErrorCode,
  FusionOrchestrationMode,
  isChannelDelegated,
  parseBotAgentFusionConfig,
  RateLimitConfigSchema,
  resolveChannelFusionProfile,
  StatusRank,
  StreamingConfigSchema,
  TriggerConfigSchema,
} from './config.ts'
export {
  buildChannelPerUserConversationKey,
  buildChannelSharedConversationKey,
  buildDirectConversationKey,
  buildThreadIsolatedConversationKey,
  type ConversationKeyInput,
  extractConversationKeyInput,
  type ResolveConversationKeyOptions,
  type ResolvedConversationKey,
  resolveConversationKey,
} from './conversation-key.ts'
export {
  type CoalescedBatch,
  type CoalesceEnqueueInput,
  CoalesceFlushReason,
  createDefaultTimerScheduler,
  createMessageCoalescer,
  MessageCoalescer,
  type MessageCoalescerOptions,
  type TimerScheduler,
} from './debounce.ts'
export {
  type AuthenticatedEnvelope,
  type BuildAuthenticatedEnvelopeInput,
  buildAuthenticatedEnvelope,
  type EnvelopeMessage,
  type EnvelopeSpeaker,
  escapeProtocolAttribute,
  escapeProtocolText,
  generateEnvelopeNonce,
} from './envelope.ts'
export {
  ChannelRateLimiter,
  type ChannelRateLimiterOptions,
  ChannelStreamProjector,
  type ChannelStreamProjectorOptions,
  chunkMarkdownForIm,
  createChannelRateLimiter,
  createChannelStreamProjector,
  type ImChunkOptions,
  type ProjectorSendOutcome,
} from './im-chunker.ts'
export {
  type BotAgentFusionApi,
  BotAgentFusionService,
  type BotAgentFusionServiceOptions,
} from './service.ts'
export {
  createStreamHub,
  deriveEventStatusRank,
  type StatusUpdateOutcome,
  StatusUpdateOutcomeStatus,
  type StatusUpdateTask,
  type StreamFanoutReport,
  StreamHub,
  type StreamHubLogger,
  type StreamHubOptions,
  type StreamSubscriber,
} from './stream-hub.ts'

/** Canonical workspace package identifier for `@elysia-ai/bot-agent`. */
export const BOT_AGENT_PACKAGE_NAME = '@elysia-ai/bot-agent' as const

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Authoritative L4 Bot x Agent native fusion orchestration service (`ctx.fusion`). */
    fusion: BotAgentFusionService
  }
}
