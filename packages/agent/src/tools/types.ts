import type { ApprovalStatus } from '@elysia-ai/database'
import type { Disposable } from '@elysia-ai/kernel'
import type { z } from 'zod'
import type { ContentBlock, LlmToolDefinition } from '../llm/types.ts'
import type { PrincipalRef } from '../session/types.ts'
import type { SandboxBackend } from './sandbox/types.ts'

/**
 * High-level semantic category classifying registered Agent tools for profile filtering.
 */
export const ToolCategory = {
  CORE: 'core',
  HARNESS: 'harness',
  IM: 'im',
  SUPER_AGENT: 'super-agent',
  MCP: 'mcp',
  MEDIA: 'media',
  SUBAGENT: 'subagent',
  CUSTOM: 'custom',
} as const

/** Union of valid {@link ToolCategory} string values. */
export type ToolCategory = (typeof ToolCategory)[keyof typeof ToolCategory]

/**
 * Static risk classification for a registered Agent tool.
 */
export const ToolRiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const

/** Union of valid {@link ToolRiskLevel} string values. */
export type ToolRiskLevel = (typeof ToolRiskLevel)[keyof typeof ToolRiskLevel]

/**
 * Declarative approval policy hint on a {@link ToolEntry}.
 */
export const ToolApprovalPolicy = {
  NEVER: 'never',
  AUTO: 'auto',
  ALWAYS: 'always',
} as const

/** Union of valid {@link ToolApprovalPolicy} string values. */
export type ToolApprovalPolicy = (typeof ToolApprovalPolicy)[keyof typeof ToolApprovalPolicy]

/**
 * Per-turn operator tool approval mode controlling G2 baseline confirmation behavior.
 */
export const ToolApprovalMode = {
  ASK_BEFORE_EDITS: 'ask-before-edits',
  AUTO_APPROVE: 'auto-approve',
  FULL_CONTROL: 'full-control',
} as const

/** Union of valid {@link ToolApprovalMode} string values. */
export type ToolApprovalMode = (typeof ToolApprovalMode)[keyof typeof ToolApprovalMode]

/**
 * Per-turn execution mode determining whether state-mutating tools are permitted.
 */
export const TurnExecutionMode = {
  DEFAULT: 'default',
  PLAN: 'plan',
} as const

/** Union of valid {@link TurnExecutionMode} string values. */
export type TurnExecutionMode = (typeof TurnExecutionMode)[keyof typeof TurnExecutionMode]

/**
 * Monotonically ordered security guard actions produced by the `tools/pre-execute` waterfall.
 *
 * Strict severity order: `allow (0) < require-approval (1) < deny (2)`.
 */
export const ToolGuardAction = {
  ALLOW: 'allow',
  REQUIRE_APPROVAL: 'require-approval',
  DENY: 'deny',
} as const

/** Union of valid {@link ToolGuardAction} string values. */
export type ToolGuardAction = (typeof ToolGuardAction)[keyof typeof ToolGuardAction]

/**
 * Numeric strictness rank for {@link ToolGuardAction} used to enforce monotonic guard tightening.
 */
export const TOOL_GUARD_ACTION_RANK: Readonly<Record<ToolGuardAction, number>> = {
  [ToolGuardAction.ALLOW]: 0,
  [ToolGuardAction.REQUIRE_APPROVAL]: 1,
  [ToolGuardAction.DENY]: 2,
}

/**
 * OS sandbox isolation mode applied to tool execution.
 */
export const SandboxMode = {
  OFF: 'off',
  READ_ONLY: 'read-only',
  WORKSPACE_WRITE: 'workspace-write',
} as const

/** Union of valid {@link SandboxMode} string values. */
export type SandboxMode = (typeof SandboxMode)[keyof typeof SandboxMode]

/**
 * Canonical `TOOL_*` error codes owned by the Agent tool registry and pipeline.
 */
export const ToolErrorCode = {
  NOT_FOUND: 'TOOL_NOT_FOUND',
  INVALID_INPUT: 'TOOL_INVALID_INPUT',
  DUPLICATE_NAME: 'TOOL_DUPLICATE_NAME',
  GUARD_DENIED: 'TOOL_GUARD_DENIED',
  GUARD_MONOTONICITY_VIOLATION: 'TOOL_GUARD_MONOTONICITY_VIOLATION',
  APPROVAL_REQUIRED: 'TOOL_APPROVAL_REQUIRED',
  EXECUTION_TIMEOUT: 'TOOL_EXECUTION_TIMEOUT',
  EXECUTION_FAILED: 'TOOL_EXECUTION_FAILED',
  OUTCOME_UNKNOWN: 'TOOL_OUTCOME_UNKNOWN',
  ABORTED: 'TOOL_ABORTED',
} as const

/** Union of valid {@link ToolErrorCode} string values. */
export type ToolErrorCode = (typeof ToolErrorCode)[keyof typeof ToolErrorCode]

/**
 * Structured logger surface passed to tool `execute` handlers.
 */
export interface ToolLogger {
  debug(details: unknown, message?: string): void
  info(details: unknown, message?: string): void
  warn(details: unknown, message?: string): void
  error(details: unknown, message?: string): void
}

/**
 * Context supplied to {@link ToolEntry.resolveInput} during G1 parameter normalization.
 */
export interface ToolResolveContext {
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
  /** Immutable authenticated principal that triggered the Turn. */
  readonly principal: PrincipalRef
  /** Skill names currently loaded in the model-visible window (for 428 skill gates). */
  readonly loadedSkills: ReadonlySet<string>
  /** Optional workspace root used to resolve relative paths safely. */
  readonly workspaceRoot?: string
  /** Optional session-scoped working directory overriding the default workspace root. */
  readonly workingDirectory?: string
}

/**
 * Runtime execution context passed to {@link ToolEntry.execute} during G4.
 */
export interface ToolRunContext {
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
  /** Active Step identifier within the Turn. */
  readonly stepId: string
  /** Model-issued tool call identifier. */
  readonly toolCallId: string
  /** Immutable authenticated principal that triggered the Turn. */
  readonly principal: PrincipalRef
  /** Combined turn cancellation and per-tool timeout signal. */
  readonly signal: AbortSignal
  /** Active sandbox mode for this execution. */
  readonly sandboxMode: SandboxMode
  /** Optional active OS sandbox backend configured on the Agent tool pipeline. */
  readonly sandbox?: SandboxBackend
  /** Optional canonical workspace root bound to the Agent tool pipeline. */
  readonly workspaceRoot?: string
  /** Optional session-scoped working directory forwarded from Turn execution tuning. */
  readonly workingDirectory?: string
  /** Effective tool approval mode active when this tool invocation executes. */
  readonly approvalMode?: ToolApprovalMode
  /** Effective execution mode active when this tool invocation executes. */
  readonly executionMode?: TurnExecutionMode
  /** Whether this invocation is running under a one-shot approved escalation. */
  readonly escalated: boolean
  /** Scoped structured logger for tool diagnostics. */
  readonly logger: ToolLogger
}

/**
 * Structured outcome returned by a tool execution or synthetic gate failure.
 */
export interface ToolExecutionResult {
  /** Whether the tool completed its intended operation without error. */
  readonly ok: boolean
  /** Model-visible content blocks describing the output or error. */
  readonly content: readonly ContentBlock[]
  /** Stable machine-readable error code when `ok` is `false`. */
  readonly errorCode?: string
  /** Hint indicating whether the model or caller may safely retry the call. */
  readonly isRetryable?: boolean
  /** Optional structured audit or projection metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Declarative tool registration contract for `ctx.agent.registerTool`.
 *
 * @typeParam TInput - Schema-validated raw input type parsed from LLM arguments.
 * @typeParam TResolved - Canonical normalized input type produced by `resolveInput`.
 */
export interface ToolEntry<TInput = unknown, TResolved = TInput> {
  /** Globally unique tool name (e.g. `core.get_time` or `mcp__github__list_prs`). */
  readonly name: string
  /** Human- and model-readable description of the tool's purpose and constraints. */
  readonly description: string
  /** Synchronous Zod v4 schema validating raw model arguments during G1. */
  readonly inputSchema: z.ZodType<TInput>
  /** Whether the tool performs zero external state mutations. */
  readonly readOnly: boolean
  /** Whether the tool performs irreversible, destructive, or high-impact side effects. */
  readonly destructive: boolean
  /** Whether the tool may safely run in parallel with other concurrency-safe read-only tools. */
  readonly concurrencySafe: boolean
  /** Static risk classification driving default approval policy and UI indicators. */
  readonly riskLevel: ToolRiskLevel
  /** Permission capabilities checked by `tools/pre-execute` authorization guards. */
  readonly requiredCapabilities: readonly string[]
  /** Optional prerequisite skill identifiers validated before execution (428 skill gate). */
  readonly requiredSkills?: readonly string[]
  /** Static approval policy hint evaluated as the G2 baseline. */
  readonly needsApproval: ToolApprovalPolicy
  /**
   * When `true`, this tool executes local OS processes/commands and must run inside an active
   * OS sandbox backend (failing closed when sandbox is disabled, and enforcing human approval
   * under non-kernel sandboxes such as `windows-guard`).
   */
  readonly requiresSandbox?: boolean
  /** When `true` and execution succeeds, TurnMachine converges directly to `completed`. */
  readonly stopTurnOnSuccess?: boolean
  /** When `true`, tool schema is deferred and activated on demand via `tool_search`. */
  readonly deferred?: boolean
  /** Optional semantic category used by {@link AgentProfileToolPolicy} allow/deny rules. */
  readonly category?: ToolCategory
  /**
   * Optional tool-owned prompt guidance injected into `PromptSectionSlot.TOOLS` ONLY when
   * this tool is active in the current step's visible tool snapshot.
   */
  readonly guidance?: string
  /** Optional categorization tags for search and filtering. */
  readonly tags?: readonly string[]
  /** Optional per-tool G4 execution timeout override in milliseconds. */
  readonly timeoutMs?: number
  /**
   * Optional G1 normalizer expanding aliases or relative paths before deep-freeze.
   *
   * @param input - Zod-validated raw input object.
   * @param ctx - Normalization context containing principal and loaded skills.
   * @returns Canonical input object frozen identically for G2, G3, and G4.
   */
  resolveInput?(input: TInput, ctx: ToolResolveContext): Promise<TResolved> | TResolved
  /**
   * G4 execution handler receiving the deep-frozen canonical input snapshot.
   *
   * @param resolvedInput - Byte-identical frozen snapshot verified by G1/G2/G3.
   * @param ctx - Execution context including combined abort/timeout signal.
   * @returns Structured tool execution result.
   */
  execute(resolvedInput: Readonly<TResolved>, ctx: ToolRunContext): Promise<ToolExecutionResult>
}

/**
 * Public read-only metadata view of a {@link ToolEntry} excluding executable callbacks.
 */
export type ToolEntryMetadata = Omit<ToolEntry, 'execute' | 'resolveInput'>

/**
 * Decision produced by the G2 `tools/pre-execute` waterfall.
 */
export interface ToolPreExecuteDecision {
  /** Monotonic guard action (`allow` < `require-approval` < `deny`). */
  readonly action: ToolGuardAction
  /** Optional human- and model-readable explanation for non-allow decisions. */
  readonly reason?: string
  /** Optional explicit error code overriding the default guard denial code. */
  readonly errorCode?: string
}

/**
 * Frozen context object passed through `tools/pre-execute` and `tools/execute` waterfalls.
 */
export interface ToolExecutionContext {
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
  /** Active Step identifier within the Turn. */
  readonly stepId: string
  /** Model-issued tool call identifier. */
  readonly toolCallId: string
  /** Registered tool name being invoked. */
  readonly toolName: string
  /** Read-only static metadata of the target tool. */
  readonly entry: ToolEntryMetadata
  /** Immutable authenticated principal that triggered the Turn. */
  readonly principal: PrincipalRef
  /** Deep-frozen canonical input produced by G1 (`resolveInput`). */
  readonly resolvedInput: Readonly<unknown>
  /** Deterministic key-sorted JSON serialization of `resolvedInput`. */
  readonly normalizedArgsJson: string
  /** Active cancellation/timeout signal (middleware must never swallow aborts). */
  readonly signal: AbortSignal
  /** Active sandbox mode for this execution. */
  readonly sandboxMode: SandboxMode
  /** Optional session-scoped working directory forwarded from Turn execution tuning. */
  readonly workingDirectory?: string
  /** Effective tool approval mode active when this tool invocation executes. */
  readonly approvalMode?: ToolApprovalMode
  /** Effective execution mode active when this tool invocation executes. */
  readonly executionMode?: TurnExecutionMode
  /** Whether this call is running under an escalated approval. */
  readonly isEscalated: boolean
  /** Effective G4 execution timeout in milliseconds. */
  readonly timeoutMs: number
  /** Optional opaque metadata forwarded from Turn submission. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Context passed through the G5 `tools/post-execute` waterfall.
 */
export interface ToolPostExecuteContext {
  /** Frozen G1–G4 execution context for this tool invocation. */
  readonly execution: ToolExecutionContext
  /** Raw result produced by G4 execution. */
  readonly result: ToolExecutionResult
  /** Wall-clock execution duration in milliseconds. */
  readonly durationMs: number
}

/**
 * Single model-requested tool call submitted to the tool pipeline.
 */
export interface ToolCallRequest {
  /** Unique call identifier returned by the LLM. */
  readonly toolCallId: string
  /** Target tool name requested by the LLM. */
  readonly toolName: string
  /** Raw JSON object arguments produced by the LLM. */
  readonly rawInput: Readonly<Record<string, unknown>>
  /** Optional opaque continuation envelope bound to this tool call. */
  readonly continuationToken?: string
}

/**
 * Settled outcome for one tool call within a batch execution step.
 */
export interface ToolBatchExecutionItem {
  /** Unique call identifier matching the LLM request. */
  readonly toolCallId: string
  /** Target tool name matching the LLM request. */
  readonly toolName: string
  /** Final post-G5 structured execution result. */
  readonly result: ToolExecutionResult
  /** Whether this tool completed successfully and declared `stopTurnOnSuccess: true`. */
  readonly shouldStopTurn: boolean
}

/**
 * Structural runtime scope snapshot evaluated against `ctx.filters.matchesContext` when
 * resolving active Agent tools for a turn. Mirrors `FilterEvalInput` without importing `@elysia-ai/runtime`.
 */
export interface ToolFilterContext {
  readonly platform?: string | null
  readonly botId?: string | null
  readonly scene?: string | null
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly threadId?: string | null
  readonly userId?: string | null
  readonly platformUid?: string | null
  readonly isDirect?: boolean | null
  readonly isSelf?: boolean | null
  readonly isBot?: boolean | null
  readonly isMentionedSelf?: boolean | null
  readonly locale?: string | null
  readonly text?: string | null
  readonly principal?: {
    readonly level?: number | null
    readonly levelId?: string | null
  } | null
}

/**
 * Filter options accepted by {@link ToolRegistryApi.listTools} and LLM projection helpers.
 */
export interface ToolListFilter {
  /** Whether to include tools declared with `deferred: true` (defaults to `false`). */
  readonly includeDeferred?: boolean
  /** Optional allowlist of deferred tool names activated for the current session. */
  readonly activatedToolNames?: ReadonlySet<string>
  /** Optional session/turn scope snapshot evaluated against each tool owner's `ctx.filters`. */
  readonly filterContext?: ToolFilterContext
}

/**
 * Input contract for resolving a persisted human approval record (M4 cross-channel CAS).
 */
export interface ResolveApprovalInput {
  /** Unique approval record identifier. */
  readonly approvalId: string
  /** Terminal decision applied atomically via CAS. */
  readonly decision: 'approved' | 'rejected' | 'cancelled'
  /** Internal user ID of the actor resolving the approval. */
  readonly resolvedByUserId: string
  /** Optional resolution note or rejection rationale. */
  readonly reason?: string
  /** Optional edited arguments re-validated through G1/G2 when approved. */
  readonly editedArgs?: Readonly<Record<string, unknown>>
}

/**
 * Read-only view of a pending tool approval request.
 */
export interface PendingApprovalView {
  readonly id: string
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
 * Approval resolution outcome returned by M4 approval brokers.
 */
export interface ResolveApprovalOutcome {
  readonly status: 'resolved' | 'already_resolved_or_expired'
  readonly finalStatus?: ApprovalStatus
}

/**
 * Notification emitted by {@link ToolRegistry} when a tool is added or removed.
 */
export interface ToolRegistryChangeEvent {
  /** Lifecycle mutation kind (`'added'` or `'removed'`). */
  readonly kind: 'added' | 'removed'
  /** Frozen static metadata snapshot of the affected tool. */
  readonly metadata: ToolEntryMetadata
}

/**
 * Subscriber callback invoked on tool registry mutations.
 */
export type ToolRegistryChangeListener = (event: ToolRegistryChangeEvent) => void

/**
 * Public tool registration and inspection contract exposed on `ctx.agent`.
 */
export interface ToolRegistryApi {
  /** Register a tool scoped to the caller context's lifecycle via `ctx.effect`. */
  registerTool<TInput, TResolved = TInput>(entry: ToolEntry<TInput, TResolved>): Disposable
  /** List read-only metadata for currently registered tools. */
  listTools(filter?: ToolListFilter): readonly ToolEntryMetadata[]
  /** Project registered tools into provider-neutral JSON Schema definitions for `ctx.llm`. */
  listToolDefinitions(filter?: ToolListFilter): readonly LlmToolDefinition[]
  /** Subscribe to dynamic tool additions and removals (such as MCP atomic swaps). */
  onToolsChanged?(listener: ToolRegistryChangeListener): Disposable
}
