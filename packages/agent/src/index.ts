/**
 * Public entrypoint for `@elysia-ai/agent`: L3 platform-agnostic Agent kernel,
 * LLM streaming gateway (`ctx.llm`), event-sourced session store & projection,
 * conservative crash recovery, Durable Inbox, 8-phase TurnMachine, minimal tool
 * pipeline, and `AgentService` (`ctx.agent`).
 */

import type { LlmService } from './llm/service.ts'
import type { AgentService } from './loop/service.ts'
import type { AgentEventMap } from './loop/types.ts'

export {
  computeRetryDelayMs,
  isRetryableLlmError,
  LlmService,
  type LlmServiceOptions,
  type ParsedModelId,
  parseCanonicalModelId,
  parseRetryAfterMs,
  type RetryBackoffOptions,
} from './llm/service.ts'
export {
  addTokenUsageBuckets,
  type ContextTokenEstimate,
  estimateContentBlockTokens,
  estimateEventTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  getPromptInputTokens,
  getTotalOutputTokens,
  getTotalTokens,
  mergeSessionTokenUsageTotals,
  normalizeProviderTokenUsage,
  normalizeTokenUsageBuckets,
  type ProviderRawTokenUsage,
  TokenMeter,
  type TokenUsageAnchor,
  toSessionTokenUsageTotals,
} from './llm/token-meter.ts'
export {
  type ContentBlock,
  ContentBlockSchema,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  type FileContentBlock,
  FinishReason,
  type ImageContentBlock,
  LLM_STREAM_EVENT,
  type LlmCompleteResult,
  LlmErrorCode,
  type LlmMessage,
  LlmMessageRole,
  type LlmModelCapabilities,
  type LlmModelInfo,
  type LlmProvider,
  type LlmReasoningEffort,
  type LlmRequestMetadata,
  type LlmServiceApi,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type LlmToolDefinition,
  type TextContentBlock,
  type ThinkingContentBlock,
  type TokenUsageBreakdown,
  type TokenUsageBuckets,
  TokenUsageBucketsSchema,
  type ToolResultContentBlock,
  type ToolUseContentBlock,
} from './llm/types.ts'
export {
  canPrincipalSteerTurn,
  createDurableInbox,
  DurableInbox,
  type DurableInboxOptions,
  type EnqueueInboxInput,
  type EnqueueInboxResult,
  type InboxConsumerRef,
  type InboxLogger,
  KeyedSerialLock,
  type ReconstructedInboxQueues,
  reconstructPendingInbox,
  resolveEffectiveInboxMode,
} from './loop/inbox.ts'
export { AgentService, type AgentServiceOptions } from './loop/service.ts'
export { TurnMachine, type TurnMachineOptions } from './loop/turn-machine.ts'
export {
  type ActiveTurnSnapshot,
  AgentErrorCode,
  type AgentEventMap,
  AgentEventName,
  type AgentLoopConfig,
  AgentLoopConfigSchema,
  type AgentServiceApi,
  type AgentStepContext,
  type AgentThreadView,
  type AgentTurnEndEvent,
  type AgentTurnStartEvent,
  type AgentTurnStoppingContext,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  type CreateAgentSessionInput,
  type InboxDequeuedPayload,
  type InboxEnqueuedPayload,
  InboxMode,
  type ListSessionEventsQuery,
  type PendingInboxItem,
  type StepResult,
  type SubmitTurnInput,
  type TerminalTurnPhase,
  type TurnHandle,
  type TurnOutcome,
  TurnPhase,
  type TurnStopDecision,
} from './loop/types.ts'
export {
  type ComposedPrompt,
  composeSystemPrompt,
  formatMemoryContextSection,
  formatSkillsCatalogSection,
  type MemoryPromptSlotItem,
  PROMPT_SLOT_ORDER,
  type PromptComposeInput,
  PromptComposer,
  type PromptSection,
  PromptSectionSlot,
  type PromptSlotContributor,
  type SkillCatalogSlotItem,
} from './prompt/composer.ts'
export {
  deriveMessages,
  formatSpillLocatorSummary,
  MAX_SPILL_PREVIEW_CHARS,
} from './session/projection.ts'
export {
  buildToolOutcomeUnknownMessage,
  CRASH_RECOVERY_ABORT_REASON,
  type RecoverCrashedSessionsOptions,
  type RecoveryLogger,
  recoverCrashedSessions,
} from './session/recovery.ts'
export {
  type AgentKysely,
  type AppendBatchOptions,
  createSessionDbHandle,
  DEFAULT_EXPORT_BATCH_SIZE,
  DEFAULT_LIST_EVENTS_LIMIT,
  DEFAULT_MAX_EVENT_PAYLOAD_BYTES,
  deepFreeze,
  EventAppender,
  type EventAppenderOptions,
  generateUuidV7,
  MAX_LIST_EVENTS_LIMIT,
  type ParsedSessionJsonlArchive,
  readSessionJsonl,
  type SessionDbHandle,
} from './session/store.ts'
export {
  AGENT_EVENT_APPENDED_EVENT,
  type AgentEventRecord,
  AgentEventType,
  type AgentSessionRecord,
  type AppendEventInput,
  type AssistantMessagePayload,
  type CompactionPayload,
  type CrashRecoveryReport,
  type CreateSessionInput,
  createDeliveryRoute,
  type DeliveryRoute,
  type DeliveryRouteInput,
  type DeriveMessagesFn,
  type DeriveMessagesOptions,
  EMPTY_SESSION_TOKEN_USAGE,
  type PrincipalRef,
  type RecoveredSessionItem,
  SessionErrorCode,
  type SessionExportOptions,
  type SessionExportResult,
  type SessionJsonlMetaHeader,
  type SessionTokenUsageTotals,
  type SpillLocator,
  type ToolCallPayload,
  type ToolResultPayload,
  type TurnAbortedPayload,
  type UserMessagePayload,
} from './session/types.ts'
export {
  assertMonotonicGuardDecision,
  BasicToolPipeline,
  type BasicToolPipelineOptions,
  type CanonicalFrozenValue,
  canonicalizeAndFreezeValue,
  createBasicToolPipeline,
  DEFAULT_MAX_PARALLEL_TOOLS,
  DEFAULT_TOOL_TIMEOUT_MS,
  evaluateBaselineGuardDecision,
  raceWithAbortSignal,
  type ToolStepExecutionOptions,
} from './tools/pipeline-basic.ts'
export {
  createToolRegistry,
  projectZodInputSchema,
  ToolRegistry,
} from './tools/registry.ts'
export {
  type PendingApprovalView,
  type ResolveApprovalInput,
  type ResolveApprovalOutcome,
  SandboxMode,
  TOOL_GUARD_ACTION_RANK,
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolExecutionResult,
  ToolGuardAction,
  type ToolListFilter,
  type ToolLogger,
  type ToolPostExecuteContext,
  type ToolPreExecuteDecision,
  type ToolRegistryApi,
  type ToolResolveContext,
  ToolRiskLevel,
  type ToolRunContext,
} from './tools/types.ts'

/** Canonical workspace package identifier for `@elysia-ai/agent`. */
export const AGENT_PACKAGE_NAME = '@elysia-ai/agent' as const

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Provider-neutral LLM streaming gateway service (`ctx.llm`). */
    llm: LlmService
    /** Platform-agnostic Agent TurnMachine, Durable Inbox, and tool service (`ctx.agent`). */
    agent: AgentService
  }

  interface Events extends AgentEventMap {}
}
