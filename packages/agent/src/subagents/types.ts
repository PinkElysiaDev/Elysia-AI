import { type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import type { LlmMessage, TokenUsageBuckets } from '../llm/types.ts'
import {
  AgentErrorCode,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
} from '../loop/types.ts'
import type { PrincipalRef } from '../session/types.ts'
import { extractAbortReason } from '../tools/pipeline-shared.ts'
import type { ToolLogger } from '../tools/types.ts'

const MIN_NON_EMPTY_LENGTH = 1
const MIN_CONCURRENT_SUBAGENTS = 1
const MAX_CONCURRENT_SUBAGENTS = 64
const MIN_SUBAGENT_DEPTH = 0
const MAX_SUBAGENT_DEPTH = 5
const MIN_SUBAGENT_MAX_STEPS = 1
const MAX_SUBAGENT_MAX_STEPS = 50
const MIN_SHUTDOWN_GRACE_MS = 50
const MAX_SHUTDOWN_GRACE_MS = 60_000
const HTTP_STATUS_CLIENT_CLOSED = 499
const DEFAULT_SUBAGENT_CANCEL_REASON = 'subagent_cancelled'

/** Default maximum number of concurrently active subagents allowed by {@link SubagentManager}. */
export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 8

/** Default maximum subagent nesting depth (`0` = root session, `1` = direct child subagent). */
export const DEFAULT_MAX_SUBAGENT_DEPTH = 1

/** Default per-turn step ceiling applied when launching a subagent without explicit `maxSteps`. */
export const DEFAULT_SUBAGENT_MAX_STEPS = 12

/** Default graceful drain timeout in milliseconds when shutting down active subagents. */
export const DEFAULT_SUBAGENT_SHUTDOWN_GRACE_MS = 8_000

/** Default ordered Markdown profile scan roots (highest priority first). */
export const DEFAULT_SUBAGENT_PROFILE_ROOTS: readonly string[] = Object.freeze([
  '.elysia/agents',
  '.agents/agents',
])

/** Canonical backend identifier for the built-in in-process execution backend. */
export const IN_PROCESS_SUBAGENT_BACKEND_ID = 'in-process' as const

/** Reserved tool name prefix identifying recursive subagent orchestration tools. */
export const SUBAGENT_TOOL_PREFIX = 'subagent.' as const

/** Registered tool name for launching a blank-context subagent (`spawn`). */
export const SUBAGENT_SPAWN_TOOL_NAME = 'subagent.spawn' as const

/** Registered tool name for launching a completed-prefix forked subagent (`fork`). */
export const SUBAGENT_FORK_TOOL_NAME = 'subagent.fork' as const

/** Registered tool name for inspecting subagent execution status. */
export const SUBAGENT_STATUS_TOOL_NAME = 'subagent.status' as const

/** Registered tool name for cancelling a running subagent. */
export const SUBAGENT_CANCEL_TOOL_NAME = 'subagent.cancel' as const

/**
 * Supported subagent launch modes determining initial session context isolation.
 */
export const SubagentMode = {
  /** Fresh isolated session with zero inherited conversation history and narrowed tools. */
  SPAWN: 'spawn',
  /** Forked session seeded exclusively with the parent's completed-turn visible prefix. */
  FORK: 'fork',
} as const

/** Union of valid {@link SubagentMode} string values (`'spawn' | 'fork'`). */
export type SubagentMode = (typeof SubagentMode)[keyof typeof SubagentMode]

/**
 * Lifecycle status values tracked for a subagent run record.
 */
export const SubagentRunStatus = {
  RUNNING: 'running',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
  ERROR: 'error',
} as const

/** Union of valid {@link SubagentRunStatus} values. */
export type SubagentRunStatus = (typeof SubagentRunStatus)[keyof typeof SubagentRunStatus]

/** Terminal subset of {@link SubagentRunStatus} settled on {@link SubagentResult}. */
export type SubagentTerminalStatus = Exclude<SubagentRunStatus, typeof SubagentRunStatus.RUNNING>

/**
 * Origin classification of a discovered or programmatically registered {@link SubagentProfile}.
 */
export const SubagentProfileSource = {
  ELYSIA: 'elysia',
  AGENTS: 'agents',
  CUSTOM: 'custom',
  INLINE: 'inline',
} as const

/** Union of valid {@link SubagentProfileSource} string values. */
export type SubagentProfileSource =
  (typeof SubagentProfileSource)[keyof typeof SubagentProfileSource]

/**
 * Authoritative error codes owned by the `@elysia-ai/agent` subagent subsystem.
 */
export const SubagentErrorCode = {
  /** Subagent execution is disabled by configuration. */
  DISABLED: 'AGENT_SUBAGENT_DISABLED',
  /** Requested nesting depth exceeds `maxSubagentDepth`. */
  DEPTH_EXCEEDED: 'AGENT_SUBAGENT_DEPTH_EXCEEDED',
  /** Active subagent count reached `maxConcurrentSubagents`. */
  CONCURRENCY_LIMIT: 'AGENT_SUBAGENT_CONCURRENCY_LIMIT',
  /** Caller attempted to grant a tool outside the parent's effective allowlist. */
  TOOL_ESCALATION_DENIED: 'AGENT_SUBAGENT_TOOL_ESCALATION_DENIED',
  /** Caller attempted to expose recursive `subagent.*` tools to a child subagent. */
  RECURSIVE_TOOL_FORBIDDEN: 'AGENT_SUBAGENT_RECURSIVE_TOOL_FORBIDDEN',
  /** Requested subagent profile name was not found. */
  PROFILE_NOT_FOUND: 'AGENT_SUBAGENT_PROFILE_NOT_FOUND',
  /** Markdown subagent profile failed frontmatter or Zod validation. */
  PROFILE_INVALID: 'AGENT_SUBAGENT_PROFILE_INVALID',
  /** Profile path or symlink attempted to escape its configured root directory. */
  PROFILE_PATH_TRAVERSAL: 'AGENT_SUBAGENT_PROFILE_PATH_TRAVERSAL',
  /** Profile Markdown file exceeded the maximum allowed byte ceiling. */
  PROFILE_FILE_TOO_LARGE: 'AGENT_SUBAGENT_PROFILE_FILE_TOO_LARGE',
  /** Requested execution backend ID is not registered. */
  BACKEND_NOT_FOUND: 'AGENT_SUBAGENT_BACKEND_NOT_FOUND',
  /** Attempted to register a backend with an ID already in use. */
  BACKEND_DUPLICATE: 'AGENT_SUBAGENT_BACKEND_DUPLICATE',
  /** Target subagent run ID was not found. */
  RUN_NOT_FOUND: 'AGENT_SUBAGENT_RUN_NOT_FOUND',
  /** Referenced parent session does not exist in `agent_sessions`. */
  PARENT_SESSION_NOT_FOUND: 'AGENT_SUBAGENT_PARENT_SESSION_NOT_FOUND',
  /** Subagent manager is shutting down and rejects new launches. */
  MANAGER_STOPPING: 'AGENT_SUBAGENT_MANAGER_STOPPING',
  /** Invalid launch or profile argument supplied by caller. */
  INVALID_INPUT: 'AGENT_SUBAGENT_INVALID_INPUT',
  /** Out-of-process ACP backend failed or was unavailable. */
  ACP_UNAVAILABLE: 'AGENT_SUBAGENT_ACP_UNAVAILABLE',
} as const

/** Union of valid {@link SubagentErrorCode} string values. */
export type SubagentErrorCode = (typeof SubagentErrorCode)[keyof typeof SubagentErrorCode]

/**
 * Zod v4 configuration schema governing subagent guardrails, profile roots, and step budgets.
 */
export const SubagentsConfigSchema = z
  .object({
    isEnabled: z.boolean().default(true),
    profileRoots: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .default([...DEFAULT_SUBAGENT_PROFILE_ROOTS]),
    maxConcurrentSubagents: z
      .number()
      .int()
      .min(MIN_CONCURRENT_SUBAGENTS)
      .max(MAX_CONCURRENT_SUBAGENTS)
      .default(DEFAULT_MAX_CONCURRENT_SUBAGENTS),
    maxSubagentDepth: z
      .number()
      .int()
      .min(MIN_SUBAGENT_DEPTH)
      .max(MAX_SUBAGENT_DEPTH)
      .default(DEFAULT_MAX_SUBAGENT_DEPTH),
    defaultMaxSteps: z
      .number()
      .int()
      .min(MIN_SUBAGENT_MAX_STEPS)
      .max(MAX_SUBAGENT_MAX_STEPS)
      .default(DEFAULT_SUBAGENT_MAX_STEPS),
    shutdownGraceMs: z
      .number()
      .int()
      .min(MIN_SHUTDOWN_GRACE_MS)
      .max(MAX_SHUTDOWN_GRACE_MS)
      .default(DEFAULT_SUBAGENT_SHUTDOWN_GRACE_MS),
  })
  .strict()

/** Parsed configuration inferred from {@link SubagentsConfigSchema}. */
export type SubagentsConfig = z.infer<typeof SubagentsConfigSchema>

/**
 * Structured logger surface accepted by subagent profiles, backends, and manager.
 */
export type SubagentLogger = ToolLogger

/**
 * Declarative subagent profile loaded from Markdown frontmatter or registered programmatically.
 */
export interface SubagentProfile {
  /** Unique profile identifier (e.g. `code-researcher`). */
  readonly name: string
  /** Concise summary explaining when to delegate to this profile. */
  readonly description: string
  /** Default delegation mode (`spawn` or `fork`). */
  readonly mode: SubagentMode
  /** Optional model override in `<providerId>/<modelName>` format. */
  readonly modelId?: string
  /** Static tool allowlist further intersected with the parent session's allowed tools. */
  readonly allowedTools: readonly string[]
  /** Maximum model inference steps permitted for this profile. */
  readonly maxSteps: number
  /** System instructions injected into the child subagent's prompt. */
  readonly systemPrompt: string
  /** Canonical real filesystem path when loaded from disk. */
  readonly filePath?: string
  /** Origin source classification for diagnostics and precedence tracking. */
  readonly source?: SubagentProfileSource
}

/**
 * Shared launch parameters accepted by both {@link SubagentSpawnInput} and {@link SubagentForkInput}.
 */
export interface SubagentLaunchCommonInput {
  /** Persisted parent `agent_sessions.id` delegating work to this subagent. */
  readonly parentSessionId: string
  /** Parent Turn identifier initiating the subagent launch. */
  readonly parentTurnId: string
  /** Authenticated principal inherited from the parent Turn. */
  readonly principal: PrincipalRef
  /** Task prompt delivered as the child subagent's initial user message. */
  readonly prompt: string
  /** Optional profile name resolved from registered or discovered Markdown profiles. */
  readonly profileName?: string
  /** Optional model override (takes precedence over profile model and parent session model). */
  readonly modelId?: string
  /** Optional explicit tool allowlist (must be a subset of parent/profile ceiling; never `subagent.*`). */
  readonly allowedTools?: readonly string[]
  /**
   * Optional explicit parent tool allowlist bounding monotonic narrowing.
   * Intersected with any tracked parent subagent ceiling when launching from a nested context.
   */
  readonly parentAllowedTools?: readonly string[]
  /** Optional maximum inference steps override (clamped to `[1, 50]`). */
  readonly maxSteps?: number
  /** Optional system prompt appended to (or overriding absent) profile system instructions. */
  readonly systemPrompt?: string
  /** When `true`, launches asynchronously and delivers a structured summary back to parent's Durable Inbox. */
  readonly isBackground?: boolean
  /** Optional execution backend ID overriding the default `'in-process'` backend (e.g. an ACP backend). */
  readonly backendId?: string
  /** Optional session-scoped working directory forwarded to child tool contexts. */
  readonly workingDirectory?: string
  /** Optional opaque metadata attached to child session Turn records and ACP envelopes. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional parent cancellation signal cascaded immediately to the child subagent. */
  readonly signal?: AbortSignal
}

/**
 * Launch parameters for blank-context {@link SubagentMode.SPAWN} execution.
 */
export interface SubagentSpawnInput extends SubagentLaunchCommonInput {
  readonly mode?: typeof SubagentMode.SPAWN
}

/**
 * Launch parameters for completed-prefix {@link SubagentMode.FORK} execution.
 */
export interface SubagentForkInput extends SubagentLaunchCommonInput {
  readonly mode?: typeof SubagentMode.FORK
}

/**
 * Discriminated union accepted by {@link SubagentManagerApi.launch}.
 */
export type LaunchSubagentInput =
  | (SubagentLaunchCommonInput & { readonly mode: typeof SubagentMode.SPAWN })
  | (SubagentLaunchCommonInput & { readonly mode: typeof SubagentMode.FORK })

/**
 * Terminal outcome produced when a subagent completes, aborts, or errors.
 */
export interface SubagentResult {
  /** Unique identifier of this subagent run. */
  readonly subagentId: string
  /** Dedicated persisted `agent_sessions.id` created for this subagent. */
  readonly subagentSessionId: string
  /** Direct parent session identifier. */
  readonly parentSessionId: string
  /** Top-level root session identifier at depth 0. */
  readonly rootSessionId: string
  /** Delegation mode (`spawn` or `fork`). */
  readonly mode: SubagentMode
  /** Nesting depth (`1` for direct children of a root session). */
  readonly depth: number
  /** Terminal status (`completed`, `aborted`, or `error`). */
  readonly status: SubagentTerminalStatus
  /** Concise assistant output or diagnostic summary. */
  readonly summary: string
  /** Number of inference steps executed by the subagent. */
  readonly stepCount: number
  /** Mutually exclusive token usage accumulated by this subagent run. */
  readonly usage: TokenUsageBuckets
  /** Machine-readable error code when `status` is `'aborted'` or `'error'`. */
  readonly errorCode?: string
  /** Diagnostic message accompanying `errorCode`. */
  readonly errorMessage?: string
  /** UTC epoch millisecond timestamp when the subagent reached terminal state. */
  readonly completedAt: number
}

/**
 * Point-in-time snapshot of a tracked subagent run (active or terminal).
 */
export interface SubagentRunRecord {
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly rootSessionId: string
  readonly mode: SubagentMode
  readonly backendId: string
  readonly profileName?: string
  readonly modelId: string
  readonly depth: number
  readonly status: SubagentRunStatus
  readonly isBackground: boolean
  readonly allowedTools: readonly string[]
  readonly maxSteps: number
  readonly startedAt: number
  readonly completedAt: number | null
  readonly result: SubagentResult | null
}

/**
 * Live handle returned immediately when a subagent is launched.
 */
export interface SubagentHandle {
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly mode: SubagentMode
  readonly depth: number
  readonly isBackground: boolean
  readonly allowedTools: readonly string[]
  readonly done: Promise<SubagentResult>
  /** Deterministically cancel this subagent and await its terminal convergence. */
  cancel(reason?: string): Promise<void>
}

/**
 * Resolved, guard-verified execution specification passed to an {@link AgentExecutionBackend}.
 */
export interface AgentExecutionRequest {
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly rootSessionId: string
  readonly mode: SubagentMode
  readonly depth: number
  readonly principal: PrincipalRef
  readonly prompt: string
  readonly modelId: string
  readonly profileName?: string
  readonly allowedTools: readonly string[]
  readonly maxSteps: number
  readonly systemPrompt?: string
  readonly isBackground: boolean
  /** Projected model-visible messages seeded from parent (`[]` for `spawn`, completed prefix for `fork`). */
  readonly seededMessages: readonly LlmMessage[]
  /** Combined abort signal cascading parent cancellation, manual cancel, and manager shutdown. */
  readonly signal: AbortSignal
  /** Optional session-scoped working directory inherited from the parent turn or launch input. */
  readonly workingDirectory?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Live execution control object returned by {@link AgentExecutionBackend.launch}.
 */
export interface AgentBackendExecution {
  readonly done: Promise<SubagentResult>
  cancel(reason?: string): Promise<void>
}

/**
 * Pluggable subagent execution backend seam supporting built-in in-process execution
 * as well as out-of-process ACP (Agent Client Protocol) runtimes without altering
 * upper-layer tools, approval mirroring, or Durable Inbox contracts.
 */
export interface AgentExecutionBackend {
  /** Unique backend identifier (e.g. `'in-process'` or `'acp-codex'`). */
  readonly id: string
  /** Optional transport classification (`'in-process'`, `'acp'`, or `'external'`). */
  readonly kind?: 'in-process' | 'acp' | 'external'
  /** Start executing a validated subagent request and return its cancellation/settlement handle. */
  launch(request: AgentExecutionRequest): Promise<AgentBackendExecution>
}

/**
 * Enriched `agent/approval-requested` event mirrored from a subagent to its parent session channel.
 *
 * Retains full traceability (`parentSessionId`, `rootSessionId`, `subagentId`, `subagentSessionId`)
 * while preserving `approvalId` so parent-side CAS resolution wakes the suspended child directly.
 */
export interface SubagentMirroredApprovalRequest extends ApprovalRequestEvent {
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentTurnId: string
  readonly depth: number
  readonly isMirroredFromSubagent: true
}

/**
 * Enriched `agent/approval-resolved` event mirrored from a subagent to its parent session channel.
 */
export interface SubagentMirroredApprovalResolved extends ApprovalResolvedEvent {
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentTurnId: string
  readonly depth: number
  readonly isMirroredFromSubagent: true
}

/**
 * Summary counts returned after scanning Markdown subagent profile roots.
 */
export interface SubagentProfileReloadSummary {
  readonly loaded: number
  readonly skipped: number
}

/**
 * Public subagent orchestration contract exposed by {@link SubagentManager}.
 */
export interface SubagentManagerApi {
  registerProfile(profile: SubagentProfile): Disposable
  registerBackend(backend: AgentExecutionBackend): Disposable
  listProfiles(): readonly SubagentProfile[]
  getProfile(name: string): SubagentProfile | undefined
  spawn(input: SubagentSpawnInput): Promise<SubagentHandle>
  fork(input: SubagentForkInput): Promise<SubagentHandle>
  launch(input: LaunchSubagentInput): Promise<SubagentHandle>
  getRun(subagentId: string): SubagentRunRecord | null
  listRuns(parentSessionId?: string): readonly SubagentRunRecord[]
  listActive(parentSessionId?: string): readonly SubagentRunRecord[]
  cancel(subagentId: string, reason?: string): Promise<boolean>
  cancelByParent(parentSessionId: string, reason?: string): Promise<number>
}

/**
 * Check whether a tool name belongs to the forbidden recursive `subagent.*` namespace
 * (case-insensitive to prevent `SUBAGENT.*` bypasses).
 *
 * @param toolName - Tool identifier to classify.
 * @returns `true` if `toolName` starts with `subagent.` (case-insensitive).
 */
export function isRecursiveSubagentTool(toolName: string): boolean {
  return toolName.trim().toLowerCase().startsWith(SUBAGENT_TOOL_PREFIX)
}

/**
 * Construct a standardized {@link ElysiaError} in the `AGENT` domain for subagent failures.
 *
 * @param code - Canonical {@link SubagentErrorCode}.
 * @param message - Human- and model-readable diagnostic message.
 * @param httpStatus - Semantic HTTP status code.
 * @param isRetryable - Whether the caller may safely retry the operation.
 * @param details - Optional structured diagnostic metadata.
 * @returns Structured {@link ElysiaError} instance.
 */
export function createSubagentError(
  code: SubagentErrorCode,
  message: string,
  httpStatus: number,
  isRetryable = false,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus,
    retryable: isRetryable,
    details,
  })
}

/**
 * Construct a standardized `AGENT_TURN_CANCELLED` {@link ElysiaError} used to abort subagent runs.
 *
 * @param reason - Diagnostic cancellation reason text.
 * @returns Non-retryable cancellation {@link ElysiaError}.
 */
export function createSubagentCancelError(reason: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.TURN_CANCELLED,
    domain: ErrorDomain.AGENT,
    message: reason,
    httpStatus: HTTP_STATUS_CLIENT_CLOSED,
    retryable: false,
  })
}

/**
 * Extract a concise non-empty cancellation reason string from an {@link AbortSignal} or error.
 *
 * @param signal - Cancellation signal inspected first when aborted.
 * @param fallbackError - Optional caught error inspected when `signal` is not aborted.
 * @returns Normalized reason text or `'subagent_cancelled'`.
 */
export function extractSubagentAbortReason(signal: AbortSignal, fallbackError?: unknown): string {
  return extractAbortReason(signal, DEFAULT_SUBAGENT_CANCEL_REASON, fallbackError)
}
