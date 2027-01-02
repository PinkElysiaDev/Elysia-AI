import type { ApprovalStatus } from '@elysia-ai/database'
import type { Awaitable, Disposable, PageQuery, PageResult } from '@elysia-ai/kernel'
import { z } from 'zod'
import type {
  ContentBlock,
  FinishReason,
  LlmMessage,
  LlmReasoningEffort,
  LlmStreamChunk,
  LlmStreamRequest,
  LlmToolDefinition,
  TokenUsageBuckets,
} from '../llm/types.ts'
import type { McpProvider } from '../mcp/types.ts'
import type {
  AgentContextContributor,
  DreamConsolidatorApi,
  MemoryExtractorApi,
  MemoryProvider,
  MemoryProviderBundle,
} from '../memory/spi.ts'
import type { SpillStore } from '../memory/spill.ts'
import type { AgentProfileDefinition } from '../prompt/profiles.ts'
import type {
  AgentEventRecord,
  AgentSessionRecord,
  CreateSessionInput,
  DeliveryRoute,
  PrincipalRef,
  SessionModeChangeSource,
} from '../session/types.ts'
import type {
  SubagentForkInput,
  SubagentHandle,
  SubagentRunRecord,
  SubagentSpawnInput,
} from '../subagents/types.ts'
import type {
  ApprovalBrokerResolveResult,
  ApprovalRecordView,
  ListPendingApprovalsFilter,
  ResolveApprovalWithSourceInput,
} from '../tools/approvals.ts'
import type { FiveGateStepOptions } from '../tools/pipeline.ts'
import { normalizeOptionalTrimmedString } from '../tools/pipeline-shared.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type {
  PendingApprovalView,
  ToolApprovalMode,
  ToolBatchExecutionItem,
  ToolCallRequest,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolFilterContext,
  ToolPostExecuteContext,
  ToolPreExecuteDecision,
  ToolRegistryApi,
  ToolRiskLevel,
  TurnExecutionMode,
} from '../tools/types.ts'

const MIN_NON_EMPTY_LENGTH = 1
const MIN_POSITIVE_INT = 1
const MIN_DEFAULT_TEMPERATURE = 0
const MAX_DEFAULT_TEMPERATURE = 2
const MIN_ZERO_INT = 0
const DEFAULT_MODEL_ID = 'anthropic/claude-sonnet-4-5'
const DEFAULT_MAX_STEPS_PER_TURN = 24
const MAX_STEPS_PER_TURN_LIMIT = 200
const DEFAULT_MAX_CONCURRENT_TURNS = 8
const MAX_CONCURRENT_TURNS_LIMIT = 256
const DEFAULT_MAX_AUTO_CONTINUATIONS = 3
const MAX_AUTO_CONTINUATIONS_LIMIT = 10
const DEFAULT_MAX_REACTIVE_COMPACTS = 2
const MAX_REACTIVE_COMPACTS_LIMIT = 5
const DEFAULT_MIN_RECLAIM_RATIO = 0.15
const MIN_RECLAIM_RATIO_LOWER = 0.05
const MIN_RECLAIM_RATIO_UPPER = 0.9
const DEFAULT_MAX_STOP_HOOK_RETRIES = 2
const DEFAULT_MAX_QUEUED_TURNS_PER_SESSION = 16
const MAX_QUEUED_TURNS_PER_SESSION_LIMIT = 256
const MAX_STOP_HOOK_RETRIES_LIMIT = 5
const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 120_000
const MIN_LLM_REQUEST_TIMEOUT_MS = 1_000
const MAX_LLM_REQUEST_TIMEOUT_MS = 600_000
const DEFAULT_LLM_TRANSIENT_RETRIES = 2
const MAX_LLM_TRANSIENT_RETRIES_LIMIT = 5
const DEFAULT_LOOP_TOOL_TIMEOUT_MS = 30_000
const MIN_LOOP_TOOL_TIMEOUT_MS = 50
const MAX_LOOP_TOOL_TIMEOUT_MS = 300_000
const DEFAULT_MAX_PARALLEL_TOOLS_PER_STEP = 6
const MAX_PARALLEL_TOOLS_LIMIT = 32
const DEFAULT_MAX_QUEUED_SESSIONS = 128
const MAX_QUEUED_SESSIONS_LIMIT = 4_096
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000
const MIN_SHUTDOWN_GRACE_MS = 100
const MAX_SHUTDOWN_GRACE_MS = 60_000

/**
 * Authoritative 10-state snake_case phases of the deterministic TurnMachine
 * (7 active execution phases + 3 terminal phases).
 */
export const TurnPhase = {
  PROCESSING_INPUT: 'processing_input',
  AWAITING_MODEL: 'awaiting_model',
  STREAMING: 'streaming',
  SCHEDULING_TOOLS: 'scheduling_tools',
  AWAITING_PERMISSION: 'awaiting_permission',
  EXECUTING_TOOLS: 'executing_tools',
  AGGREGATING_RESULTS: 'aggregating_results',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
  ERROR: 'error',
} as const

/** Union of all 10 valid {@link TurnPhase} snake_case strings. */
export type TurnPhase = (typeof TurnPhase)[keyof typeof TurnPhase]

/** Union of the 3 terminal {@link TurnPhase} states. */
export type TerminalTurnPhase =
  | typeof TurnPhase.COMPLETED
  | typeof TurnPhase.ABORTED
  | typeof TurnPhase.ERROR

/**
 * Durable Inbox delivery semantics when messages arrive while a session Turn is active.
 */
export const InboxMode = {
  /** Queued for execution as the next full Turn after the active Turn finishes. */
  FOLLOWUP: 'followup',
  /** Interleaved before the next model Step of the active Turn (initiator or admin only). */
  STEER: 'steer',
} as const

/** Union of all valid {@link InboxMode} values. */
export type InboxMode = (typeof InboxMode)[keyof typeof InboxMode]

/**
 * Authoritative `AGENT_*` error codes owned by the TurnMachine and `AgentService` loop.
 */
export const AgentErrorCode = {
  TURN_CANCELLED: 'AGENT_TURN_CANCELLED',
  MAX_STEPS_EXCEEDED: 'AGENT_MAX_STEPS_EXCEEDED',
  CONCURRENCY_LIMIT: 'AGENT_CONCURRENCY_LIMIT',
  CONTEXT_OVERFLOW_UNRECOVERABLE: 'AGENT_CONTEXT_OVERFLOW_UNRECOVERABLE',
  SERVICE_STOPPING: 'AGENT_SERVICE_STOPPING',
  SESSION_ARCHIVED: 'AGENT_SESSION_ARCHIVED',
  SESSION_BUSY: 'AGENT_SESSION_BUSY',
  PLAN_NOT_FOUND: 'AGENT_PLAN_NOT_FOUND',
  PLAN_ALREADY_RESOLVED: 'AGENT_PLAN_ALREADY_RESOLVED',
  INBOX_INVALID: 'AGENT_INBOX_INVALID',
} as const

/** Union of valid {@link AgentErrorCode} values. */
export type AgentErrorCode = (typeof AgentErrorCode)[keyof typeof AgentErrorCode]

/**
 * Authoritative exact Cordis event names emitted or dispatched by `@elysia-ai/agent`.
 */
export const AgentEventName = {
  TURN_START: 'agent/turn-start',
  TURN_DELTA: 'agent/turn-delta',
  TURN_END: 'agent/turn-end',
  PRE_STEP: 'agent/pre-step',
  TURN_STOPPING: 'agent/turn-stopping',
  LLM_STREAM: 'llm/stream',
  TOOLS_PRE_EXECUTE: 'tools/pre-execute',
  TOOLS_EXECUTE: 'tools/execute',
  TOOLS_POST_EXECUTE: 'tools/post-execute',
  EVENT_APPENDED: 'agent/event-appended',
  APPROVAL_REQUESTED: 'agent/approval-requested',
  APPROVAL_RESOLVED: 'agent/approval-resolved',
  MODE_CHANGED: 'agent/mode-changed',
} as const

/** Union of all authoritative {@link AgentEventName} keys. */
export type AgentEventName = (typeof AgentEventName)[keyof typeof AgentEventName]

/**
 * Optional per-turn inference and tool execution tuning overrides.
 */
export interface TurnExecutionTuning {
  /** Optional registered {@link AgentProfileDefinition} ID controlling prompt, memory, and tool policy. */
  readonly profileId?: string
  /** Optional sampling temperature override (omitted when thinking is active). */
  readonly temperature?: number
  /** Optional upper bound on generated output tokens for this Turn. */
  readonly maxOutputTokens?: number
  /** Optional reasoning effort hint forwarded to thinking-capable models. */
  readonly reasoningEffort?: LlmReasoningEffort
  /** Optional maximum model inference steps override for this Turn. */
  readonly maxSteps?: number
  /** Optional tool allowlist; empty array `[]` explicitly disables all tools for this Turn. */
  readonly allowedTools?: readonly string[]
  /** Optional tool names excluded from model visibility and rejected if invoked. */
  readonly disabledTools?: readonly string[]
  /** Optional per-turn tool approval mode overriding G2 baseline confirmation behavior. */
  readonly approvalMode?: ToolApprovalMode
  /** Optional per-turn execution mode restricting state modifications when set to `'plan'`. */
  readonly executionMode?: TurnExecutionMode
  /** Optional session-scoped working directory forwarded to tool execution contexts. */
  readonly workingDirectory?: string
}

/**
 * Extract only defined per-turn inference and tool tuning overrides from `source`.
 *
 * Preserves explicit empty `allowedTools: []` (meaning zero tools permitted) while omitting
 * empty `disabledTools` lists so persisted events and TurnMachine options stay minimal.
 *
 * @param source - Turn submission or reconstructed inbox item carrying optional tuning fields.
 * @returns Clean {@link TurnExecutionTuning} subset containing only active overrides.
 */
export function pickTurnExecutionTuning(source: TurnExecutionTuning): TurnExecutionTuning {
  const profileId = normalizeOptionalTrimmedString(source.profileId)
  const workingDirectory = normalizeOptionalTrimmedString(source.workingDirectory)
  return {
    ...(profileId !== undefined ? { profileId } : {}),
    ...(source.temperature !== undefined ? { temperature: source.temperature } : {}),
    ...(source.maxOutputTokens !== undefined ? { maxOutputTokens: source.maxOutputTokens } : {}),
    ...(source.reasoningEffort !== undefined ? { reasoningEffort: source.reasoningEffort } : {}),
    ...(source.maxSteps !== undefined ? { maxSteps: source.maxSteps } : {}),
    ...(source.allowedTools !== undefined ? { allowedTools: [...source.allowedTools] } : {}),
    ...(source.disabledTools !== undefined && source.disabledTools.length > 0
      ? { disabledTools: [...source.disabledTools] }
      : {}),
    ...(source.approvalMode !== undefined ? { approvalMode: source.approvalMode } : {}),
    ...(source.executionMode !== undefined ? { executionMode: source.executionMode } : {}),
    ...(workingDirectory !== undefined ? { workingDirectory } : {}),
  }
}

/**
 * Input submitted to `ctx.agent.submitTurn()`.
 */
export interface SubmitTurnInput extends TurnExecutionTuning {
  /** Target persisted Agent session ID. */
  readonly sessionId: string
  /** Structured provider-neutral content blocks supplied by the caller. */
  readonly content: readonly ContentBlock[]
  /** Immutable authenticated principal authorizing this submission. */
  readonly principal: PrincipalRef
  /** Requested Durable Inbox delivery mode when a Turn is already active (`followup` default). */
  readonly inboxMode?: InboxMode
  /** Optional per-turn model override in `<providerId>/<modelName>` format. */
  readonly modelId?: string
  /** Optional additional system prompt sections appended for this Turn. */
  readonly systemSections?: readonly string[]
  /** When `false`, skips memory context contributors for this Turn. */
  readonly isMemoryEnabled?: boolean
  /** Opaque caller metadata forwarded to events and waterfall hooks. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional cross-platform scope context used to filter tools via `ctx.filters`. */
  readonly filterContext?: ToolFilterContext
  /**
   * Optional cancellation signal bound to the **entire** background turn and queued followup
   * lifetime (callers must never pass an HTTP request-scoped RPC signal).
   */
  readonly signal?: AbortSignal
}

/**
 * Terminal summary resolved by {@link TurnHandle.done} and published in `agent/turn-end`.
 */
export interface TurnOutcome {
  /** Unique Turn identifier. */
  readonly turnId: string
  /** Owning Agent session identifier. */
  readonly sessionId: string
  /** Terminal convergence phase (`completed`, `aborted`, or `error`). */
  readonly finalPhase: TerminalTurnPhase
  /** Number of model inference Steps executed during this Turn. */
  readonly stepCount: number
  /** Concatenated assistant text produced across the Turn. */
  readonly finalText: string
  /** Mutually exclusive accumulated token usage across all Steps in this Turn. */
  readonly usage: TokenUsageBuckets
  /** Machine-readable error code when `finalPhase` is `'error'` or `'aborted'`. */
  readonly errorCode?: string
  /** Diagnostic message accompanying `errorCode`. */
  readonly errorMessage?: string
}

/**
 * Live handle returned immediately by `ctx.agent.submitTurn()`.
 */
export interface TurnHandle {
  /** Unique Turn identifier (or inbox-assigned logical ID when queued). */
  readonly turnId: string
  /** Target Agent session identifier. */
  readonly sessionId: string
  /** `true` when the message was persisted into the Durable Inbox instead of starting immediately. */
  readonly queued: boolean
  /** Effective inbox queue mode after authorization checks (`null` when started immediately). */
  readonly inboxMode: InboxMode | null
  /** Promise settling once the owning Turn reaches a terminal phase. */
  readonly done: Promise<TurnOutcome>
  /** Request deterministic cancellation of this Turn. */
  cancel(reason?: string): Promise<void>
}

/**
 * Point-in-time snapshot of an active Turn running inside `AgentService`.
 */
export interface ActiveTurnSnapshot {
  readonly turnId: string
  readonly sessionId: string
  readonly phase: TurnPhase
  readonly principal: PrincipalRef
  readonly stepCount: number
  readonly startedAt: number
}

/**
 * Payload persisted in `agent_events` for `inbox.enqueued` (`surface='ephemeral'`).
 */
export interface InboxEnqueuedPayload extends TurnExecutionTuning {
  readonly inboxId: string
  readonly requestedMode: InboxMode
  readonly mode: InboxMode
  readonly isDowngraded: boolean
  readonly content: readonly ContentBlock[]
  readonly principal: PrincipalRef
  readonly modelId?: string
  readonly systemSections?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly filterContext?: ToolFilterContext
}

/**
 * Payload persisted in `agent_events` for `inbox.dequeued` (`surface='ephemeral'`).
 */
export interface InboxDequeuedPayload {
  readonly inboxId: string
  readonly mode: InboxMode
  readonly consumedByTurnId: string
  readonly consumedByStepId: string | null
  readonly reason?: string
}

/**
 * Reconstructed pending Durable Inbox item awaiting delivery to a Turn or Step.
 */
export interface PendingInboxItem extends TurnExecutionTuning {
  readonly inboxId: string
  readonly seq: number
  readonly requestedMode: InboxMode
  readonly mode: InboxMode
  readonly isDowngraded: boolean
  readonly content: readonly ContentBlock[]
  readonly principal: PrincipalRef
  readonly modelId?: string
  readonly systemSections?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly filterContext?: ToolFilterContext
  readonly createdAt: number
}

/**
 * Payload delivered via `parallel` event `agent/turn-start`.
 */
export interface AgentTurnStartEvent {
  readonly sessionId: string
  readonly turnId: string
  readonly modelId: string
  readonly principal: PrincipalRef
  readonly startedAt: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Ephemeral token-level streaming delta emitted synchronously via `agent/turn-delta`.
 *
 * Never persisted to `agent_events`; intended strictly for live streaming projections.
 */
export interface AgentTurnDeltaEvent {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly chunk: LlmStreamChunk
}

/**
 * Payload delivered via `parallel` event `agent/turn-end`.
 */
export interface AgentTurnEndEvent {
  readonly sessionId: string
  readonly turnId: string
  readonly outcome: TurnOutcome
  readonly durationMs: number
  readonly endedAt: number
  readonly principal?: PrincipalRef
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Mutable pre-step context passed through the `agent/pre-step` waterfall.
 */
export interface AgentStepContext {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly stepNumber: number
  readonly modelId: string
  readonly principal: PrincipalRef
  readonly signal: AbortSignal
  /** Mutable list of ordered system prompt blocks before calling `ctx.llm.stream()`. */
  readonly systemSections: string[]
  /** Projected model-visible messages derived strictly from `agent_events`. */
  messages: readonly LlmMessage[]
  /** Projected JSON Schema tool definitions visible to the model for this Step. */
  tools: readonly LlmToolDefinition[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Outcome returned by each Step executed inside the `agent/pre-step` waterfall.
 */
export interface StepResult {
  readonly stepId: string
  readonly stepNumber: number
  readonly finishReason: FinishReason
  readonly assistantText: string
  readonly toolCallCount: number
  readonly shouldContinue: boolean
  readonly shouldStopTurn: boolean
  readonly usage: TokenUsageBuckets
}

/**
 * Context passed through the `agent/turn-stopping` waterfall before `completed` convergence.
 */
export interface AgentTurnStoppingContext {
  readonly sessionId: string
  readonly turnId: string
  readonly stepCount: number
  readonly retryCount: number
  readonly maxRetries: number
  readonly finalText: string
  readonly principal: PrincipalRef
  readonly signal: AbortSignal
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Decision returned by `agent/turn-stopping` waterfall interceptors.
 */
export type TurnStopDecision =
  | { readonly action: 'stop' }
  | { readonly action: 'continue'; readonly feedback: string }

/**
 * Payload emitted on `agent/approval-requested` when a tool suspends at G3.
 */
export interface ApprovalRequestEvent {
  readonly approvalId: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: ToolRiskLevel
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

/**
 * Payload emitted on `agent/approval-resolved` after a CAS approval decision wins.
 */
export interface ApprovalResolvedEvent {
  readonly approvalId: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly status: ApprovalStatus
  readonly resolvedByUserId: string | null
  readonly reason?: string
  readonly resolvedAt: number
}

/**
 * Input submitted to `ctx.agent.executePlan()` to atomically approve and execute a submitted plan.
 */
export interface ExecuteApprovedPlanInput {
  readonly sessionId: string
  readonly planId: string
  readonly caller?: PrincipalRef
  readonly deliveryRoute?: DeliveryRoute
  readonly tuning?: TurnExecutionTuning
  readonly modelId?: string
  readonly systemSections?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly filterContext?: ToolFilterContext
  /**
   * Optional cancellation signal bound to the **entire** background turn and queued followup
   * lifetime (callers must never pass an HTTP request-scoped RPC signal).
   */
  readonly signal?: AbortSignal
}

/**
 * Payload emitted on `agent/mode-changed` when execution mode changes live or on plan approval.
 */
export interface AgentModeChangedEvent {
  readonly sessionId: string
  readonly turnId: string
  readonly executionMode: TurnExecutionMode
  readonly source: SessionModeChangeSource
  readonly toolCallId?: string
  readonly planId?: string
  readonly reason?: string
}

/**
 * Complete declaration of all authoritative Cordis events owned by `@elysia-ai/agent`.
 */
export interface AgentEventMap {
  'agent/turn-start'(event: AgentTurnStartEvent): Awaitable<void>
  'agent/turn-delta'(event: AgentTurnDeltaEvent): void
  'agent/turn-end'(event: AgentTurnEndEvent): Awaitable<void>
  'agent/pre-step'(stepCtx: AgentStepContext, next: () => Promise<StepResult>): Promise<StepResult>
  'agent/turn-stopping'(
    stopCtx: AgentTurnStoppingContext,
    next: () => Promise<TurnStopDecision>,
  ): Promise<TurnStopDecision>
  'llm/stream'(
    req: LlmStreamRequest,
    next: () => Promise<AsyncIterable<LlmStreamChunk>>,
  ): Promise<AsyncIterable<LlmStreamChunk>>
  'tools/pre-execute'(
    toolCtx: ToolExecutionContext,
    next: () => Promise<ToolPreExecuteDecision>,
  ): Promise<ToolPreExecuteDecision>
  'tools/execute'(
    toolCtx: ToolExecutionContext,
    next: () => Promise<ToolExecutionResult>,
  ): Promise<ToolExecutionResult>
  'tools/post-execute'(
    postCtx: ToolPostExecuteContext,
    next: () => Promise<ToolExecutionResult>,
  ): Promise<ToolExecutionResult>
  'agent/event-appended'(record: AgentEventRecord): void
  'agent/approval-requested'(event: ApprovalRequestEvent): void
  'agent/approval-resolved'(event: ApprovalResolvedEvent): void
  'agent/mode-changed'(event: AgentModeChangedEvent): void
}

/**
 * Zod v4 configuration schema governing TurnMachine execution limits and retry guardrails.
 */
export const AgentLoopConfigSchema = z
  .object({
    defaultModel: z.string().min(MIN_NON_EMPTY_LENGTH).default(DEFAULT_MODEL_ID),
    defaultTemperature: z
      .number()
      .min(MIN_DEFAULT_TEMPERATURE)
      .max(MAX_DEFAULT_TEMPERATURE)
      .optional(),
    maxStepsPerTurn: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_STEPS_PER_TURN_LIMIT)
      .default(DEFAULT_MAX_STEPS_PER_TURN),
    maxConcurrentTurns: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_CONCURRENT_TURNS_LIMIT)
      .default(DEFAULT_MAX_CONCURRENT_TURNS),
    maxAutoContinuations: z
      .number()
      .int()
      .min(MIN_ZERO_INT)
      .max(MAX_AUTO_CONTINUATIONS_LIMIT)
      .default(DEFAULT_MAX_AUTO_CONTINUATIONS),
    enableStreamingToolPrefetch: z.boolean().default(true),
    enableAutoTitleSummary: z.boolean().default(false),
    maxReactiveCompactsPerTurn: z
      .number()
      .int()
      .min(MIN_ZERO_INT)
      .max(MAX_REACTIVE_COMPACTS_LIMIT)
      .default(DEFAULT_MAX_REACTIVE_COMPACTS),
    reactiveCompactMinReclaimRatio: z
      .number()
      .min(MIN_RECLAIM_RATIO_LOWER)
      .max(MIN_RECLAIM_RATIO_UPPER)
      .default(DEFAULT_MIN_RECLAIM_RATIO),
    maxStopHookRetries: z
      .number()
      .int()
      .min(MIN_ZERO_INT)
      .max(MAX_STOP_HOOK_RETRIES_LIMIT)
      .default(DEFAULT_MAX_STOP_HOOK_RETRIES),
    llmRequestTimeoutMs: z
      .number()
      .int()
      .min(MIN_LLM_REQUEST_TIMEOUT_MS)
      .max(MAX_LLM_REQUEST_TIMEOUT_MS)
      .default(DEFAULT_LLM_REQUEST_TIMEOUT_MS),
    llmTransientMaxRetries: z
      .number()
      .int()
      .min(MIN_ZERO_INT)
      .max(MAX_LLM_TRANSIENT_RETRIES_LIMIT)
      .default(DEFAULT_LLM_TRANSIENT_RETRIES),
    defaultToolTimeoutMs: z
      .number()
      .int()
      .min(MIN_LOOP_TOOL_TIMEOUT_MS)
      .max(MAX_LOOP_TOOL_TIMEOUT_MS)
      .default(DEFAULT_LOOP_TOOL_TIMEOUT_MS),
    maxParallelToolsPerStep: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_PARALLEL_TOOLS_LIMIT)
      .default(DEFAULT_MAX_PARALLEL_TOOLS_PER_STEP),
    maxQueuedSessions: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_QUEUED_SESSIONS_LIMIT)
      .default(DEFAULT_MAX_QUEUED_SESSIONS),
    maxQueuedTurnsPerSession: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_QUEUED_TURNS_PER_SESSION_LIMIT)
      .default(DEFAULT_MAX_QUEUED_TURNS_PER_SESSION),
    shutdownGraceMs: z
      .number()
      .int()
      .min(MIN_SHUTDOWN_GRACE_MS)
      .max(MAX_SHUTDOWN_GRACE_MS)
      .default(DEFAULT_SHUTDOWN_GRACE_MS),
  })
  .strict()

/** Parsed runtime configuration inferred from {@link AgentLoopConfigSchema}. */
export type AgentLoopConfig = z.infer<typeof AgentLoopConfigSchema>

/**
 * Input accepted by `ctx.agent.createSession()`, where `modelId` defaults to the active config model.
 */
export interface CreateAgentSessionInput extends Omit<CreateSessionInput, 'modelId'> {
  readonly modelId?: string
}

/**
 * Input accepted by `ctx.agent.forkSession()`, extending creation metadata with an optional
 * inclusive sequence cutoff.
 */
export interface ForkAgentSessionInput extends CreateAgentSessionInput {
  /** Optional inclusive `agent_events.seq` ceiling restricting copied prefix history. */
  readonly upToSeq?: number
}

/**
 * Composite thread snapshot returned by `ctx.agent.getThread()`.
 */
export interface AgentThreadView {
  readonly session: AgentSessionRecord
  readonly events: readonly AgentEventRecord[]
  readonly messages: readonly LlmMessage[]
  readonly activeTurn: ActiveTurnSnapshot | null
  readonly nextCursor: string | null
  readonly prevCursor?: string | null
}

/**
 * Query options accepted by `ctx.agent.listEvents()` and `ctx.agent.getThread()`.
 */
export interface ListSessionEventsQuery extends PageQuery {
  readonly afterSeq?: number
  /** Exclusive upper sequence bound for backward/tail pagination. */
  readonly beforeSeq?: number
  /** When `true`, return the latest `limit` events ordered ascending by `seq` with `prevCursor`. */
  readonly isTail?: boolean
}

/**
 * Diagnostic report entry identifying a registered tool whose declared capability IDs are missing
 * from the active `ctx.permissions` registry.
 */
export interface UnregisteredToolCapabilityReport {
  readonly toolName: string
  readonly missingCapabilities: readonly string[]
}

/**
 * Complete public service contract exposed on `ctx.agent`.
 */
export interface AgentServiceApi extends ToolRegistryApi {
  /** Create a new persisted Agent session using the configured default model when omitted. */
  createSession(input: CreateAgentSessionInput): Promise<AgentSessionRecord>
  /** Fork a new persisted Agent session seeded from the completed-turn prefix of `sourceSessionId`. */
  forkSession(sourceSessionId: string, input: ForkAgentSessionInput): Promise<AgentSessionRecord>
  /** Fetch a persisted Agent session by primary ID, enriched with its event-sourced title. */
  getSession(sessionId: string): Promise<AgentSessionRecord | null>
  /** Resolve authoritative session titles from `session.title_updated` events (with legacy fallback). */
  resolveSessionTitles(sessionIds: readonly string[]): Promise<ReadonlyMap<string, string>>
  /** Find the most recently updated non-archived session matching `conversationKey`. */
  findLatestSession(conversationKey: string): Promise<AgentSessionRecord | null>
  /** Archive a session after cancelling any active or queued turns on it. */
  archiveSession(sessionId: string): Promise<void>
  /** Restore an archived session back to `idle`. */
  unarchiveSession(sessionId: string): Promise<void>
  /** Cancel active work and permanently delete a session and its owned event/approval rows. */
  deleteSession(sessionId: string): Promise<void>
  /** Atomically approve a submitted plan snapshot and start its execution turn in `default` mode. */
  executePlan(input: ExecuteApprovedPlanInput): Promise<TurnHandle>
  /** Submit a user turn to a session, executing immediately or queuing in its Durable Inbox. */
  submitTurn(input: SubmitTurnInput): Promise<TurnHandle>
  /** Request deterministic cancellation of an active or queued Turn by `turnId`. */
  cancelTurn(turnId: string, reason?: string): Promise<boolean>
  /** Cancel all queued followups, child subagents, and any active Turn on a session. */
  cancelSession(sessionId: string, reason?: string): Promise<boolean>
  /** Inspect the currently active Turn snapshot on a session, or `null` when idle. */
  getActiveTurn(sessionId: string): ActiveTurnSnapshot | null
  /** Paginate persisted session events in ascending `seq` order (forward or tail/backward). */
  listEvents(
    sessionId: string,
    query?: ListSessionEventsQuery,
  ): Promise<PageResult<AgentEventRecord> & { readonly prevCursor?: string | null }>
  /** Load a composite thread snapshot combining session metadata, events, messages, and active Turn. */
  getThread(sessionId: string, query?: ListSessionEventsQuery): Promise<AgentThreadView | null>
  /** Execute a single registered tool through the five-gate pipeline (G1–G5) without an LLM step. */
  executeTool(call: ToolCallRequest, options: FiveGateStepOptions): Promise<ToolBatchExecutionItem>
  /** Resolve a persisted pending human approval atomically via SQL CAS. */
  resolveApproval(input: ResolveApprovalWithSourceInput): Promise<ApprovalBrokerResolveResult>
  /** List unexpired pending human approval tickets ordered by creation timestamp. */
  listPendingApprovals(filter?: ListPendingApprovalsFilter): Promise<readonly PendingApprovalView[]>
  /** Inspect a single persisted approval record by ID. */
  getApproval(approvalId: string): Promise<ApprovalRecordView | null>
  /** Cancel a pending human approval ticket via atomic SQL CAS. */
  cancelApproval(
    approvalId: string,
    resolvedByUserId: string,
    reason?: string,
  ): Promise<ApprovalBrokerResolveResult>
  /** Spawn an isolated child subagent run with monotonically narrowed permissions and tools. */
  spawnSubagent(input: SubagentSpawnInput): Promise<SubagentHandle>
  /** Fork a child subagent seeded from the parent session's completed-turn prefix. */
  forkSubagent(input: SubagentForkInput): Promise<SubagentHandle>
  /** Cancel a running child subagent execution. */
  cancelSubagent(subagentId: string, reason?: string): Promise<boolean>
  /** List tracked subagent runs, optionally filtered by `parentSessionId`. */
  listSubagents(parentSessionId?: string): readonly SubagentRunRecord[]
  /** Oversized tool output spill store backing `core.spill_read`. */
  readonly spills: SpillStore
  /** Attached long-term memory provider (`null` when `@elysia-ai/plugin-memory` is not loaded). */
  readonly memory?: MemoryProvider | null
  /** Attached post-turn memory extractor (`null` when unavailable). */
  readonly memoryExtractor?: MemoryExtractorApi | null
  /** Attached periodic Dream consolidator (`null` when unavailable). */
  readonly dream?: DreamConsolidatorApi | null
  /** Attached MCP lifecycle provider (`null` when `@elysia-ai/plugin-mcp` is not loaded). */
  readonly mcp?: McpProvider | null
  /** Attach a pluggable long-term memory provider bundle (`@elysia-ai/plugin-memory`). */
  attachMemoryProvider?(provider: MemoryProvider | MemoryProviderBundle): Disposable
  /** Attach a pluggable MCP server lifecycle provider (`@elysia-ai/plugin-mcp`). */
  attachMcpProvider?(provider: McpProvider): Disposable
  /** Register a pre-step system-context contributor (memory recall, RAG, domain context). */
  registerContextContributor?(contributor: AgentContextContributor): Disposable
  /** Register a declarative source profile controlling prompt, memory, and tool category policy. */
  registerProfile?(profile: AgentProfileDefinition): Disposable
  /** Look up a registered source profile by exact `profileId`. */
  getProfile?(profileId: string): AgentProfileDefinition | undefined
  /** List all registered source profiles sorted deterministically by `id`. */
  listProfiles?(): readonly AgentProfileDefinition[]
  /** Return whether any Agent turn is currently active (used by MCP turn-boundary swaps). */
  isInActiveTurn?(): boolean
  /** Return the authoritative {@link ToolRegistry} backing `ctx.agent` (for generational MCP swaps). */
  getToolRegistry?(): ToolRegistry
  /** Return the effective default LLM model identifier configured for Agent turns. */
  getDefaultModel?(): string
  /**
   * Audit all registered tools (including deferred tools) against registered permission capabilities.
   *
   * When `registeredCapabilityIds` is omitted, softly probes `ctx.get('permissions', true)`.
   */
  auditToolCapabilities?(
    registeredCapabilityIds?: ReadonlySet<string>,
  ): readonly UnregisteredToolCapabilityReport[]
}
