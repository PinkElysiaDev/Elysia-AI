import { ApprovalStatus } from '@elysia-ai/database'
import {
  type Context,
  collectEventCallbacks,
  createSecretRedactor,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { ContentBlockType } from '../llm/types.ts'
import { type PrincipalRef, SessionErrorCode } from '../session/types.ts'
import {
  type ApprovalBroker,
  type ApprovalWaitResult,
  DEFAULT_APPROVAL_SWEEP_INTERVAL_MS,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  type EditedArgsValidationResult,
  type EditedArgsValidator,
} from './approvals.ts'
import {
  assertMonotonicGuardDecision,
  type CanonicalFrozenValue,
  canonicalizeAndFreezeValue,
  DEFAULT_MAX_PARALLEL_TOOLS,
  DEFAULT_TOOL_TIMEOUT_MS,
  evaluateBaselineGuardDecision,
  formatErrorMessage,
  isReadOnlyToolEntry,
  raceWithAbortSignal,
  type ToolStepExecutionOptions,
} from './pipeline-shared.ts'
import type { ToolRegistry } from './registry.ts'
import { DEFAULT_SANDBOX_DENIED_PATHS } from './sandbox/shared.ts'
import {
  type SandboxBackend,
  SandboxBackendId,
  SandboxErrorCode,
  type SandboxEscalationJustification,
  type SandboxPolicy,
} from './sandbox/types.ts'
import { DEFAULT_EAGER_TOOL_SOFT_LIMIT } from './tool-search.ts'
import {
  type PendingApprovalView,
  SandboxMode,
  TOOL_GUARD_ACTION_RANK,
  ToolApprovalMode,
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolExecutionResult,
  ToolGuardAction,
  type ToolLogger,
  type ToolPostExecuteContext,
  type ToolPreExecuteDecision,
  type ToolResolveContext,
  type ToolRunContext,
  TurnExecutionMode,
} from './types.ts'

/** Canonical error code returned when a tool's `requiredSkills` are missing from active context (HTTP 428). */
export const TOOL_SKILL_REQUIRED_ERROR_CODE = 'TOOL_SKILL_REQUIRED' as const

/** Synthetic error code returned when a speculative streaming prefetch defers a dynamic G3 approval. */
export const TOOL_APPROVAL_DEFERRED_ERROR_CODE = 'TOOL_APPROVAL_DEFERRED' as const

/** HTTP 428 Precondition Required status code attached to 428 skill-gate failures. */
export const HTTP_STATUS_PRECONDITION_REQUIRED = 428

const MIN_CONFIG_TOOL_TIMEOUT_MS = 1_000
const MAX_CONFIG_TOOL_TIMEOUT_MS = 300_000
const MIN_RUNTIME_TIMEOUT_MS = 1
const MIN_PARALLEL_TOOLS = 1
const MAX_PARALLEL_TOOLS = 32
const MIN_EAGER_SOFT_LIMIT = 5
const MAX_EAGER_SOFT_LIMIT = 50
const MIN_CONFIG_APPROVAL_TIMEOUT_MS = 10_000
const MAX_CONFIG_APPROVAL_TIMEOUT_MS = 3_600_000
const MIN_CONFIG_SWEEP_INTERVAL_MS = 1_000
const MAX_CONFIG_SWEEP_INTERVAL_MS = 60_000

const MIN_NON_EMPTY_LENGTH = 1
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const TOOL_PRE_EXECUTE_EVENT = 'tools/pre-execute' as const
const TOOL_EXECUTE_EVENT = 'tools/execute' as const
const TOOL_POST_EXECUTE_EVENT = 'tools/post-execute' as const
const TOOLS_LOGGER_SCOPE = 'agent:tools'
const NEXT_CALLED_TWICE_MESSAGE = 'next() called multiple times'
const GUARD_BYPASS_REASON = 'omitted_next'
const ROOT_ISSUE_PATH = '<root>'
const DEFAULT_UNKNOWN_APPROVER = 'unknown'
const DEFAULT_CANCELLED_REASON = 'cancelled'
const DEFAULT_REJECTED_REASON = 'rejected by approver'
const ABORT_ERROR_NAME = 'AbortError'
const STANDALONE_FALLBACK_ROLE = 'member'
const STANDALONE_STEP_ID_PREFIX = 'standalone-approval:'
const EMPTY_LOADED_SKILLS: ReadonlySet<string> = new Set<string>()

/**
 * Zod v4 configuration schema for the Five-Gate tool security and sandbox subsystem (doc 433 §5.2).
 */
export const ToolsSecurityConfigSchema = z
  .object({
    defaultToolTimeoutMs: z
      .number()
      .int()
      .min(MIN_CONFIG_TOOL_TIMEOUT_MS)
      .max(MAX_CONFIG_TOOL_TIMEOUT_MS)
      .default(DEFAULT_TOOL_TIMEOUT_MS),
    maxParallelToolsPerStep: z
      .number()
      .int()
      .min(MIN_PARALLEL_TOOLS)
      .max(MAX_PARALLEL_TOOLS)
      .default(DEFAULT_MAX_PARALLEL_TOOLS),
    eagerToolSoftLimit: z
      .number()
      .int()
      .min(MIN_EAGER_SOFT_LIMIT)
      .max(MAX_EAGER_SOFT_LIMIT)
      .default(DEFAULT_EAGER_TOOL_SOFT_LIMIT),
    approvalTimeoutMs: z
      .number()
      .int()
      .min(MIN_CONFIG_APPROVAL_TIMEOUT_MS)
      .max(MAX_CONFIG_APPROVAL_TIMEOUT_MS)
      .default(DEFAULT_APPROVAL_TIMEOUT_MS),
    approvalSweepIntervalMs: z
      .number()
      .int()
      .min(MIN_CONFIG_SWEEP_INTERVAL_MS)
      .max(MAX_CONFIG_SWEEP_INTERVAL_MS)
      .default(DEFAULT_APPROVAL_SWEEP_INTERVAL_MS),
    autoApproveLowRiskReadOnly: z.boolean().default(true),
    allowSelfApproval: z.boolean().default(true),
    sandbox: z
      .object({
        mode: z
          .enum([SandboxMode.OFF, SandboxMode.READ_ONLY, SandboxMode.WORKSPACE_WRITE])
          .default(SandboxMode.OFF),
        workspaceRoot: z.string().optional(),
        allowNetwork: z.boolean().default(false),
        allowEscalationApproval: z.boolean().default(true),
        deniedPaths: z.array(z.string()).default([...DEFAULT_SANDBOX_DENIED_PATHS]),
        envAllowlist: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).optional(),
        strictKernelIsolation: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
  })
  .strict()

/** Parsed configuration inferred from {@link ToolsSecurityConfigSchema}. */
export type ToolsSecurityConfig = z.infer<typeof ToolsSecurityConfigSchema>

const RuntimePipelineLimitsSchema = z.object({
  defaultToolTimeoutMs: z
    .number()
    .int()
    .min(MIN_RUNTIME_TIMEOUT_MS)
    .default(DEFAULT_TOOL_TIMEOUT_MS),
  maxParallelToolsPerStep: z
    .number()
    .int()
    .min(MIN_PARALLEL_TOOLS)
    .default(DEFAULT_MAX_PARALLEL_TOOLS),
})

/**
 * Input passed to the optional G1 428 skill-gate hook when a tool declares `requiredSkills`.
 */
export interface SkillGateCheckRequest {
  /** Target registered tool name. */
  readonly toolName: string
  /** Prerequisite skill names declared on the {@link ToolEntry}. */
  readonly requiredSkills: readonly string[]
  /** Skill names currently present in the model-visible active window. */
  readonly loadedSkills: ReadonlySet<string>
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
}

/**
 * Outcome returned by a {@link SkillGateValidator} during G1 preparation.
 */
export interface SkillGateCheckResult {
  /** Whether all prerequisite skills are loaded in the active context window. */
  readonly isAllowed: boolean
  /** Missing skill identifiers requiring `skill.read` before re-attempting the tool. */
  readonly missingSkills: readonly string[]
  /** Optional custom error code (defaults to {@link TOOL_SKILL_REQUIRED_ERROR_CODE}). */
  readonly errorCode?: string
  /** Optional model-facing guidance message. */
  readonly message?: string
}

/**
 * Optional G1 428 skill-gate validator hook (integrates with `prompt/skills.ts`).
 */
export type SkillGateValidator = (
  request: SkillGateCheckRequest,
) => Promise<SkillGateCheckResult> | SkillGateCheckResult

/**
 * Context passed to the optional G4 output spill overflow callback.
 */
export interface ToolOutputSpillContext {
  /** Frozen execution context for the completed tool call. */
  readonly execution: ToolExecutionContext
  /** Raw G4 tool execution result subject to spill threshold evaluation. */
  readonly result: ToolExecutionResult
}

/**
 * Optional G4 spill callback storing oversized tool outputs off-band and returning a compact result.
 */
export type ToolOutputSpillHandler = (
  context: ToolOutputSpillContext,
) => Promise<ToolExecutionResult> | ToolExecutionResult

/**
 * Normalized effective sandbox policy resolved by {@link FiveGateToolPipeline}.
 */
export interface ResolvedSandboxPolicy {
  /** Active isolation tier (`off`, `read-only`, or `workspace-write`). */
  readonly mode: SandboxMode
  /** Optional authorized workspace root directory. */
  readonly workspaceRoot: string | undefined
  /** Whether outbound network access is allowed inside the sandbox. */
  readonly isNetworkAllowed: boolean
  /** Whether single-use escalation requests may be routed to G3 human approval. */
  readonly isEscalationApprovalAllowed: boolean
  /** Host paths denied to sandboxed tool executions. */
  readonly deniedPaths: readonly string[]
}

/**
 * Construction options for {@link FiveGateToolPipeline}.
 */
export interface FiveGateToolPipelineOptions {
  /** Default G4 execution timeout in milliseconds when a tool omits `timeoutMs`. */
  readonly defaultToolTimeoutMs?: number
  /** Maximum number of consecutive parallel read-only tools executed concurrently. */
  readonly maxParallelToolsPerStep?: number
  /** Default sandbox mode reported in tool execution contexts (defaults to `'off'`). */
  readonly sandboxMode?: SandboxMode
  /** Optional workspace root forwarded to `resolveInput`. */
  readonly workspaceRoot?: string
  /** Persistent cross-channel {@link ApprovalBroker} driving G3 human approvals. */
  readonly approvalBroker?: ApprovalBroker
  /** Whether `needsApproval: 'auto'` low/medium non-destructive tools auto-approve (default `true`). */
  readonly isAutoApproveLowRiskReadOnly?: boolean
  /** Optional G1 428 skill-gate validator hook invoked when `entry.requiredSkills` is non-empty. */
  readonly checkSkillGate?: SkillGateValidator
  /** Optional G4 output spill handler invoked after execution for oversized results. */
  readonly spillToolOutput?: ToolOutputSpillHandler
  /** Optional declarative OS sandbox policy enforced across G3 and G4. */
  readonly sandboxPolicy?: SandboxPolicy
  /** Optional OS sandbox backend verified fail-closed before G4 when sandbox mode is active. */
  readonly sandboxBackend?: SandboxBackend
  /** Secret redactor applied before spill persistence and after G5 post-execute hooks. */
  readonly redactor?: SecretRedactor
}

/**
 * Per-step execution options accepted by {@link FiveGateToolPipeline.executeCall} and `executeBatch`.
 */
export interface FiveGateStepOptions extends ToolStepExecutionOptions {
  /** Optional callback invoked immediately before suspending at G3 for human approval. */
  readonly onAwaitingApproval?: (details: {
    readonly toolCallId: string
    readonly toolName: string
  }) => void
  /** Optional callback invoked once G3 human approval settles so TurnMachine can restore `EXECUTING_TOOLS`. */
  readonly onApprovalResumed?: (details: {
    readonly toolCallId: string
    readonly toolName: string
    readonly status: ApprovalStatus
  }) => void
  /** Optional callback invoked after a full batch settles, receiving results strictly in model order. */
  readonly onBatchCommit?: (orderedItems: readonly ToolBatchExecutionItem[]) => Promise<void> | void
  /** Optional legacy single-use escalation rationale string forcing G3 approval before execution. */
  readonly escalationJustification?: string
  /**
   * Optional structured single-use sandbox bypass escalation request.
   *
   * Requires a non-empty `justification` and forces G3 `ApprovalBroker` human approval;
   * rejection yields `TOOL_APPROVAL_DENIED` and expiration yields `TOOL_APPROVAL_TIMEOUT`.
   */
  readonly sandboxEscalation?: SandboxEscalationJustification
  /** When `true`, aborting during G3 preserves the pending DB approval for restart recovery. */
  readonly shouldPreservePendingApprovalOnAbort?: boolean
  /** When `true` (streaming prefetch), dynamic G3 approval defers instead of persisting mid-stream. */
  readonly shouldDeferApproval?: boolean
}

/**
 * Optional contextual overrides accepted by {@link FiveGateToolPipeline.revalidateEditedArgsStandalone}
 * when caller-side recovered session history or cancellation controls are available.
 */
export interface StandaloneEditedArgsRevalidationOptions {
  /** Authoritative principal owning the original tool call (defaults to least-privilege fallback). */
  readonly principal?: PrincipalRef
  /** Loaded skills currently present in the active session context window. */
  readonly loadedSkills?: ReadonlySet<string>
  /** Optional recovered step identifier associated with the approval ticket. */
  readonly stepId?: string
  /** Optional cancellation signal bound to service teardown. */
  readonly signal?: AbortSignal
  /** Optional opaque Turn metadata recovered from persisted session events. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

type PreExecuteHookCallback = (
  toolCtx: ToolExecutionContext,
  next: () => Promise<ToolPreExecuteDecision>,
) => Promise<ToolPreExecuteDecision> | ToolPreExecuteDecision

interface IndexedToolCall {
  readonly index: number
  readonly request: ToolCallRequest
}

type ToolExecutionGroup =
  | { readonly isParallel: true; readonly calls: readonly IndexedToolCall[] }
  | { readonly isParallel: false; readonly call: IndexedToolCall }

type ApprovalExecutionAudit =
  | {
      readonly approvalId: string
      readonly approvedBy: string | null
      readonly isEditedArgs: false
    }
  | {
      readonly approvalId: string
      readonly approvedBy: string | null
      readonly isEditedArgs: true
      readonly normalizedEditedArgsJson: string
    }

type Gate1Outcome =
  | { readonly isOk: true; readonly execution: ToolExecutionContext }
  | {
      readonly isOk: false
      readonly errorCode: string
      readonly reason: string
      readonly errorResult: ToolExecutionResult
    }

type Gate3Outcome =
  | {
      readonly isApproved: true
      readonly execution: ToolExecutionContext
      readonly audit: ApprovalExecutionAudit
    }
  | { readonly isApproved: false; readonly errorResult: ToolExecutionResult }

interface ResolvedStepEscalation {
  readonly isSandboxEscalation: boolean
  readonly justification: string | undefined
  readonly isNonKernelSandbox: boolean
}

interface SandboxReadinessOutcome {
  readonly isReady: boolean
  readonly hasKernelIsolation: boolean | undefined
  readonly reason?: string
}

type StepEscalationOutcome =
  | { readonly isOk: true; readonly escalation: ResolvedStepEscalation }
  | { readonly isOk: false; readonly errorResult: ToolExecutionResult }

function buildApprovalExecutionAudit(
  resolution: ApprovalWaitResult,
  normalizedEditedArgsJson: string,
): ApprovalExecutionAudit {
  if (resolution.editedArgs !== undefined) {
    return {
      approvalId: resolution.approvalId,
      approvedBy: resolution.resolvedByUserId,
      isEditedArgs: true,
      normalizedEditedArgsJson,
    }
  }
  return {
    approvalId: resolution.approvalId,
    approvedBy: resolution.resolvedByUserId,
    isEditedArgs: false,
  }
}

function resolveEffectiveSandboxPolicy(
  options?: FiveGateToolPipelineOptions,
): ResolvedSandboxPolicy {
  const policy = options?.sandboxPolicy
  return Object.freeze({
    mode: policy?.mode ?? options?.sandboxMode ?? SandboxMode.OFF,
    workspaceRoot: policy?.workspaceRoot ?? options?.workspaceRoot,
    isNetworkAllowed: policy?.isNetworkAllowed ?? false,
    isEscalationApprovalAllowed: policy?.isEscalationApprovalAllowed ?? true,
    deniedPaths: Object.freeze([...(policy?.deniedPaths ?? DEFAULT_SANDBOX_DENIED_PATHS)]),
  })
}

function resolveStepEscalation(
  stepOptions: FiveGateStepOptions,
  rawInput: unknown,
  policy: ResolvedSandboxPolicy,
): StepEscalationOutcome {
  const inputEscalation = extractInputEscalation(rawInput)
  const effectiveSandboxEscalation = stepOptions.sandboxEscalation ?? inputEscalation
  if (effectiveSandboxEscalation !== undefined) {
    const trimmed = effectiveSandboxEscalation.justification.trim()
    if (trimmed.length === 0) {
      return {
        isOk: false,
        errorResult: createTextErrorResult(
          ToolErrorCode.INVALID_INPUT,
          'Sandbox escalation requires a non-empty justification',
        ),
      }
    }
    if (!policy.isEscalationApprovalAllowed) {
      return {
        isOk: false,
        errorResult: createTextErrorResult(
          SandboxErrorCode.APPROVAL_DENIED,
          'Sandbox escalation approval is disabled by active sandbox policy',
        ),
      }
    }
    return {
      isOk: true,
      escalation: { isSandboxEscalation: true, justification: trimmed, isNonKernelSandbox: false },
    }
  }
  return {
    isOk: true,
    escalation: {
      isSandboxEscalation: false,
      justification: stepOptions.escalationJustification,
      isNonKernelSandbox: false,
    },
  }
}

function createTextErrorResult(
  errorCode: string,
  message: string,
  options?: {
    readonly isRetryable?: boolean
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): ToolExecutionResult {
  return Object.freeze({
    ok: false,
    errorCode,
    isRetryable: options?.isRetryable ?? false,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: message })]),
    metadata: options?.metadata,
  })
}

function isAbortLikeError(error: unknown): boolean {
  if (ElysiaError.is(error) && error.code === ToolErrorCode.ABORTED) {
    return true
  }
  return error instanceof Error && error.name === ABORT_ERROR_NAME
}

function rethrowIfAborted(turnSignal: AbortSignal, error: unknown): void {
  turnSignal.throwIfAborted()
  if (isAbortLikeError(error)) {
    throw error
  }
}

function buildStandaloneStepOptions(
  approval: PendingApprovalView,
  resolvedByUserId: string,
  options?: StandaloneEditedArgsRevalidationOptions,
): FiveGateStepOptions {
  const fallbackUserId = approval.requestedByUserId ?? resolvedByUserId
  const principal: PrincipalRef =
    options?.principal ??
    Object.freeze({
      userId: fallbackUserId,
      displayName: fallbackUserId,
      role: STANDALONE_FALLBACK_ROLE,
      isAdmin: false,
    })
  return {
    sessionId: approval.sessionId,
    turnId: approval.turnId,
    stepId: options?.stepId ?? `${STANDALONE_STEP_ID_PREFIX}${approval.id}`,
    principal,
    signal: options?.signal ?? new AbortController().signal,
    loadedSkills: options?.loadedSkills,
    metadata: options?.metadata,
  }
}

function toNormalizedArgsRecord(resolvedInput: unknown): Readonly<Record<string, unknown>> {
  return isPlainRecord(resolvedInput) ? resolvedInput : Object.freeze({ value: resolvedInput })
}

function resolveDeniedGuardDetails(
  toolName: string,
  decision: ToolPreExecuteDecision,
): { readonly errorCode: string; readonly reason: string } {
  return {
    errorCode: decision.errorCode ?? ToolErrorCode.GUARD_DENIED,
    reason: decision.reason ?? `Tool "${toolName}" was denied by security guard`,
  }
}

function toEditedArgsValidationResult(
  outcome: Gate1Outcome,
  shouldIncludeContext: boolean,
): EditedArgsValidationResult {
  if (!outcome.isOk) {
    return { isValid: false, errorCode: outcome.errorCode, reason: outcome.reason }
  }
  return {
    isValid: true,
    normalizedArgs: toNormalizedArgsRecord(outcome.execution.resolvedInput),
    normalizedArgsJson: outcome.execution.normalizedArgsJson,
    validatedContext: shouldIncludeContext ? outcome.execution : undefined,
  }
}

/**
 * Determine whether an unknown thrown value is a fatal `TOOL_GUARD_MONOTONICITY_VIOLATION` error.
 *
 * @param error - Unknown error caught from a `tools/pre-execute` waterfall or batch settlement.
 * @returns `true` when `error` is an {@link ElysiaError} with code `TOOL_GUARD_MONOTONICITY_VIOLATION`.
 */
export function isMonotonicityViolationError(error: unknown): boolean {
  return ElysiaError.is(error) && error.code === ToolErrorCode.GUARD_MONOTONICITY_VIOLATION
}

function isParallelSafeTool(entry: ToolEntry | undefined): boolean {
  return entry?.readOnly === true && entry.concurrencySafe
}

function partitionBatchCalls(
  calls: readonly ToolCallRequest[],
  registry: ToolRegistry,
  maxParallel: number,
): readonly ToolExecutionGroup[] {
  const groups: ToolExecutionGroup[] = []
  let parallelChunk: IndexedToolCall[] = []

  const flushParallel = (): void => {
    if (parallelChunk.length === 0) return
    groups.push({ isParallel: true, calls: parallelChunk })
    parallelChunk = []
  }

  for (const [index, request] of calls.entries()) {
    const entry = registry.get(request.toolName)
    if (!isParallelSafeTool(entry)) {
      flushParallel()
      groups.push({ isParallel: false, call: { index, request } })
      continue
    }
    parallelChunk.push({ index, request })
    if (parallelChunk.length >= maxParallel) {
      flushParallel()
    }
  }
  flushParallel()
  return groups
}

function createTimeoutError(toolName: string, timeoutMs: number): ElysiaError {
  return new ElysiaError({
    code: ToolErrorCode.EXECUTION_TIMEOUT,
    domain: ErrorDomain.TOOL,
    message: `Tool "${toolName}" exceeded execution timeout of ${String(timeoutMs)}ms`,
    httpStatus: HTTP_STATUS_GATEWAY_TIMEOUT,
    retryable: true,
    details: { toolName, timeoutMs },
  })
}

function createGuardBypassError(toolName: string, attemptedAction: unknown): ElysiaError {
  return new ElysiaError({
    code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION,
    domain: ErrorDomain.TOOL,
    message: `Security violation: tools/pre-execute omitted next() while returning non-deny action "${String(attemptedAction)}" for "${toolName}"`,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    retryable: false,
    details: { toolName, attemptedAction, reason: GUARD_BYPASS_REASON },
  })
}

function resolveEffectiveToolTimeoutMs(
  entryTimeoutMs: number | undefined,
  defaultTimeoutMs: number,
  toolName: string,
): number {
  if (entryTimeoutMs === undefined) return defaultTimeoutMs
  if (!Number.isFinite(entryTimeoutMs) || entryTimeoutMs < MIN_RUNTIME_TIMEOUT_MS) {
    throw new ElysiaError({
      code: ToolErrorCode.INVALID_INPUT,
      domain: ErrorDomain.TOOL,
      message: `Tool "${toolName}" timeoutMs must be a positive finite integer`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { toolName, timeoutMs: entryTimeoutMs },
    })
  }
  return Math.trunc(entryTimeoutMs)
}

function buildToolLogger(ctx: Context, execution: ToolExecutionContext): ToolLogger {
  const baseLogger = ctx.logger(TOOLS_LOGGER_SCOPE)
  const child = baseLogger.child?.({
    sessionId: execution.sessionId,
    turnId: execution.turnId,
    toolCallId: execution.toolCallId,
  })
  return child ?? baseLogger
}

function extractInputEscalation(rawInput: unknown): SandboxEscalationJustification | undefined {
  if (!isPlainRecord(rawInput)) return undefined
  const value = rawInput.escalationJustification
  if (typeof value !== 'string') return undefined
  return { justification: value }
}

function buildToolRunContext(
  ctx: Context,
  execution: ToolExecutionContext,
  sandbox: SandboxBackend | undefined,
  workspaceRoot: string | undefined,
): ToolRunContext {
  return Object.freeze({
    sessionId: execution.sessionId,
    turnId: execution.turnId,
    stepId: execution.stepId,
    toolCallId: execution.toolCallId,
    principal: execution.principal,
    signal: execution.signal,
    sandboxMode: execution.sandboxMode,
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(execution.workingDirectory !== undefined
      ? { workingDirectory: execution.workingDirectory }
      : {}),
    ...(execution.approvalMode !== undefined ? { approvalMode: execution.approvalMode } : {}),
    ...(execution.executionMode !== undefined ? { executionMode: execution.executionMode } : {}),
    escalated: execution.isEscalated,
    logger: buildToolLogger(ctx, execution),
  })
}

function buildZodFailure(
  toolName: string,
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): {
  readonly errorCode: string
  readonly reason: string
  readonly errorResult: ToolExecutionResult
} {
  const summary = issues
    .map((issue) => `${issue.path.map(String).join('.') || ROOT_ISSUE_PATH}: ${issue.message}`)
    .join('; ')
  const reason = `Invalid arguments for tool "${toolName}": ${summary}`
  return {
    errorCode: ToolErrorCode.INVALID_INPUT,
    reason,
    errorResult: createTextErrorResult(ToolErrorCode.INVALID_INPUT, reason, { isRetryable: true }),
  }
}

function buildSkillGateFailure(
  toolName: string,
  check: SkillGateCheckResult,
): {
  readonly errorCode: string
  readonly reason: string
  readonly errorResult: ToolExecutionResult
} {
  const errorCode = check.errorCode ?? TOOL_SKILL_REQUIRED_ERROR_CODE
  const missingList = check.missingSkills.join(', ')
  const reason =
    check.message ??
    `[HTTP ${String(HTTP_STATUS_PRECONDITION_REQUIRED)}] Tool "${toolName}" requires loading skill(s) [${missingList}] via skill.read before execution.`
  return {
    errorCode,
    reason,
    errorResult: createTextErrorResult(errorCode, reason, {
      isRetryable: true,
      metadata: Object.freeze({
        httpStatus: HTTP_STATUS_PRECONDITION_REQUIRED,
        missingSkills: Object.freeze([...check.missingSkills]),
      }),
    }),
  }
}

function buildShortCircuitedItem(
  call: ToolCallRequest,
  result: ToolExecutionResult,
): ToolBatchExecutionItem {
  return Object.freeze({
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    result,
    shouldStopTurn: false,
  })
}

function buildTimeoutResult(toolName: string, timeoutMs: number): ToolExecutionResult {
  return createTextErrorResult(
    ToolErrorCode.EXECUTION_TIMEOUT,
    `Tool "${toolName}" timed out after ${String(timeoutMs)}ms`,
    { isRetryable: true },
  )
}

function buildExecutionFailureResult(toolName: string, error: unknown): ToolExecutionResult {
  const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.EXECUTION_FAILED
  const isRetryable = ElysiaError.is(error) ? error.retryable : false
  return createTextErrorResult(
    errorCode,
    `Tool "${toolName}" failed: ${formatErrorMessage(error)}`,
    { isRetryable },
  )
}

function annotateEditedApprovalResult(
  rawResult: ToolExecutionResult,
  audit: ApprovalExecutionAudit | undefined,
): ToolExecutionResult {
  if (!audit) return rawResult
  const mergedMetadata: Record<string, unknown> = {
    ...(rawResult.metadata ?? {}),
    approvalId: audit.approvalId,
    approvedBy: audit.approvedBy,
    isEditedArgs: audit.isEditedArgs,
  }
  if (!audit.isEditedArgs) {
    return Object.freeze({ ...rawResult, metadata: Object.freeze(mergedMetadata) })
  }

  mergedMetadata.normalizedEditedArgsJson = audit.normalizedEditedArgsJson
  const noticeBlock = Object.freeze({
    type: ContentBlockType.TEXT,
    text: `[Approval Notice] Approver "${audit.approvedBy ?? DEFAULT_UNKNOWN_APPROVER}" adjusted tool arguments to ${audit.normalizedEditedArgsJson} and approved execution.`,
  })
  return Object.freeze({
    ...rawResult,
    content: Object.freeze([...rawResult.content, noticeBlock]),
    metadata: Object.freeze(mergedMetadata),
  })
}

/**
 * Redact known secret values from text content blocks and structured metadata of a
 * {@link ToolExecutionResult} without mutating the original object.
 *
 * @param result - Raw or post-hook tool execution result to scrub.
 * @param redactor - Active secret redactor instance.
 * @returns Frozen redacted {@link ToolExecutionResult}.
 */
export function redactToolExecutionResult(
  result: ToolExecutionResult,
  redactor: SecretRedactor,
): ToolExecutionResult {
  const redactedContent = Object.freeze(
    result.content.map((block) => {
      if (block.type === ContentBlockType.TEXT) {
        const scrubbed = redactor.redactString(block.text)
        return scrubbed === block.text ? block : Object.freeze({ ...block, text: scrubbed })
      }
      return block
    }),
  )
  const rawRedactedMetadata =
    result.metadata !== undefined ? redactor.redactValue(result.metadata) : undefined
  const redactedMetadata = isPlainRecord(rawRedactedMetadata)
    ? Object.freeze({ ...rawRedactedMetadata })
    : undefined
  return Object.freeze({
    ...result,
    content: redactedContent,
    ...(redactedMetadata !== undefined ? { metadata: redactedMetadata } : {}),
  })
}

/**
 * Full M4 Five-Gate Tool Execution Pipeline (G1–G5):
 * - **G1**: Zod validation + optional 428 skill gate + `resolveInput` normalization + deep freeze (TOCTOU immunity)
 * - **G2**: `tools/pre-execute` waterfall with strict per-layer monotonic guard enforcement (`allow < require-approval < deny`)
 * - **G3**: Persistent cross-channel {@link ApprovalBroker} suspension + `editedArgs` G1/G2 re-validation + fail-closed expiration
 * - **G4**: `tools/execute` waterfall + unswallowable `AbortSignal` fuse + per-tool timeout + optional output Spill callback
 * - **G5**: `tools/post-execute` waterfall + strict model-order batch aggregation and commit hook
 */
export class FiveGateToolPipeline {
  private readonly ctx: Context
  private readonly registry: ToolRegistry
  private readonly defaultToolTimeoutMs: number
  private readonly maxParallelToolsPerStep: number
  private readonly sandboxMode: SandboxMode
  private readonly workspaceRoot: string | undefined
  private readonly sandboxPolicy: ResolvedSandboxPolicy
  private readonly sandboxBackend: SandboxBackend | undefined
  private readonly approvalBroker: ApprovalBroker | undefined
  private readonly isAutoApproveLowRiskReadOnly: boolean
  private readonly checkSkillGate: SkillGateValidator | undefined
  private readonly spillToolOutput: ToolOutputSpillHandler | undefined
  private readonly redactor: SecretRedactor

  /**
   * Construct a {@link FiveGateToolPipeline}.
   *
   * @param ctx - Active Cordis context hosting `tools/*` waterfall hooks and structured logging.
   * @param registry - Authoritative tool registry resolving tool entries by exact name.
   * @param options - Optional approval broker, sandbox policy/backend, skill gate, spill handler, and limits.
   */
  constructor(ctx: Context, registry: ToolRegistry, options?: FiveGateToolPipelineOptions) {
    this.ctx = ctx
    this.registry = registry
    const limits = RuntimePipelineLimitsSchema.parse({
      defaultToolTimeoutMs: options?.defaultToolTimeoutMs,
      maxParallelToolsPerStep: options?.maxParallelToolsPerStep,
    })
    this.defaultToolTimeoutMs = limits.defaultToolTimeoutMs
    this.maxParallelToolsPerStep = limits.maxParallelToolsPerStep
    this.sandboxPolicy = resolveEffectiveSandboxPolicy(options)
    this.sandboxMode = this.sandboxPolicy.mode
    this.workspaceRoot = this.sandboxPolicy.workspaceRoot
    this.sandboxBackend = options?.sandboxBackend
    this.approvalBroker = options?.approvalBroker
    this.isAutoApproveLowRiskReadOnly = options?.isAutoApproveLowRiskReadOnly ?? true
    this.checkSkillGate = options?.checkSkillGate
    this.spillToolOutput = options?.spillToolOutput
    this.redactor = options?.redactor ?? createSecretRedactor()
  }

  /** Effective normalized sandbox policy enforced by this pipeline. */
  get activeSandboxPolicy(): ResolvedSandboxPolicy {
    return this.sandboxPolicy
  }

  /** Optional OS sandbox backend attached to this pipeline. */
  get activeSandboxBackend(): SandboxBackend | undefined {
    return this.sandboxBackend
  }

  /**
   * Execute a single tool call through all five gates (G1 → G2 → G3 → G4 → G5).
   *
   * @param call - Model-issued tool call payload.
   * @param stepOptions - Step correlation metadata, cancellation signal, and optional hooks.
   * @returns Settled {@link ToolBatchExecutionItem}.
   * @throws {ElysiaError} With `TOOL_GUARD_MONOTONICITY_VIOLATION` on any guard downgrade violation.
   */
  async executeCall(
    call: ToolCallRequest,
    stepOptions: FiveGateStepOptions,
  ): Promise<ToolBatchExecutionItem> {
    stepOptions.signal.throwIfAborted()
    const entry = this.registry.get(call.toolName)
    const entryMetadata = this.registry.getMetadata(call.toolName)
    if (!entry || !entryMetadata) {
      return buildShortCircuitedItem(
        call,
        createTextErrorResult(ToolErrorCode.NOT_FOUND, `Tool "${call.toolName}" is not registered`),
      )
    }

    const escalationCheck = resolveStepEscalation(stepOptions, call.rawInput, this.sandboxPolicy)
    if (!escalationCheck.isOk) return buildShortCircuitedItem(call, escalationCheck.errorResult)

    const gate1Outcome = await this.runGate1Prepare(entry, entryMetadata, call, stepOptions)
    if (!gate1Outcome.isOk) return buildShortCircuitedItem(call, gate1Outcome.errorResult)

    const { escalation, readiness } = await this.resolveCallSandboxState(
      escalationCheck.escalation,
      stepOptions.signal,
    )
    const gate2Outcome = await this.runGate2WithFailureBoundary(
      entry,
      gate1Outcome.execution,
      escalation,
      stepOptions,
    )
    if (!gate2Outcome.isOk) return buildShortCircuitedItem(call, gate2Outcome.errorResult)
    if (gate2Outcome.decision.action === ToolGuardAction.DENY) {
      return buildShortCircuitedItem(
        call,
        this.buildDeniedResult(entry.name, gate2Outcome.decision),
      )
    }

    return this.continueFromGate2Decision(
      entry,
      entryMetadata,
      call,
      gate1Outcome.execution,
      gate2Outcome.decision,
      stepOptions,
      escalation,
      readiness,
    )
  }

  private async resolveCallSandboxState(
    escalation: ResolvedStepEscalation,
    signal: AbortSignal,
  ): Promise<{
    readonly escalation: ResolvedStepEscalation
    readonly readiness: SandboxReadinessOutcome | undefined
  }> {
    const readiness = await this.resolveCallSandboxReadiness(escalation, signal)
    const isNonKernelSandbox = readiness?.isReady === true && readiness.hasKernelIsolation === false
    return {
      escalation: isNonKernelSandbox ? { ...escalation, isNonKernelSandbox: true } : escalation,
      readiness,
    }
  }

  private async continueFromGate2Decision(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    initialExecution: ToolExecutionContext,
    decision: ToolPreExecuteDecision,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
    sandboxReadiness: SandboxReadinessOutcome | undefined,
  ): Promise<ToolBatchExecutionItem> {
    if (!escalation.isSandboxEscalation) {
      const sandboxFailure = await this.ensureSandboxAvailableForCall(
        entry,
        stepOptions.signal,
        sandboxReadiness,
      )
      if (sandboxFailure !== null) {
        return buildShortCircuitedItem(call, sandboxFailure)
      }
    }

    let execution = initialExecution
    let approvalAudit: ApprovalExecutionAudit | undefined
    if (decision.action === ToolGuardAction.REQUIRE_APPROVAL) {
      const gate3Outcome = await this.runGate3Approval(
        entry,
        entryMetadata,
        call,
        initialExecution,
        decision,
        stepOptions,
        escalation,
      )
      if (!gate3Outcome.isApproved) {
        return buildShortCircuitedItem(call, gate3Outcome.errorResult)
      }
      execution = gate3Outcome.execution
      approvalAudit = gate3Outcome.audit
    }

    return this.executeGate4AndGate5(entry, call, execution, stepOptions.signal, approvalAudit)
  }

  private async resolveCallSandboxReadiness(
    escalation: ResolvedStepEscalation,
    signal: AbortSignal,
  ): Promise<SandboxReadinessOutcome | undefined> {
    if (this.sandboxPolicy.mode === SandboxMode.OFF || escalation.isSandboxEscalation) {
      return undefined
    }
    if (!this.sandboxBackend || this.sandboxBackend.id === SandboxBackendId.OFF) {
      return undefined
    }
    return this.probeSandboxBackendReadiness(this.sandboxBackend, signal)
  }

  private async probeSandboxBackendReadiness(
    backend: SandboxBackend,
    signal: AbortSignal,
  ): Promise<SandboxReadinessOutcome> {
    try {
      const isAvailable = await raceWithAbortSignal(backend.isAvailable(), signal)
      signal.throwIfAborted()
      if (!backend.probe) {
        return { isReady: isAvailable, hasKernelIsolation: undefined }
      }
      const probeResult = await raceWithAbortSignal(backend.probe(), signal)
      signal.throwIfAborted()
      const isModeSupported = probeResult.supportedModes.includes(this.sandboxPolicy.mode)
      if (isAvailable && probeResult.isAvailable && isModeSupported) {
        return { isReady: true, hasKernelIsolation: probeResult.hasKernelIsolation }
      }
      const modeReason = !isModeSupported
        ? `backend "${backend.id}" does not support mode "${this.sandboxPolicy.mode}"`
        : undefined
      return {
        isReady: false,
        hasKernelIsolation: probeResult.hasKernelIsolation,
        reason: probeResult.reason ?? modeReason,
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      return { isReady: false, hasKernelIsolation: undefined, reason: formatErrorMessage(error) }
    }
  }

  private async ensureSandboxAvailableForCall(
    entry: ToolEntry,
    signal: AbortSignal,
    prefetchedReadiness?: SandboxReadinessOutcome,
  ): Promise<ToolExecutionResult | null> {
    const toolName = entry.name
    if (this.sandboxPolicy.mode === SandboxMode.OFF) {
      if (entry.requiresSandbox !== true) return null
      return createTextErrorResult(
        SandboxErrorCode.UNAVAILABLE,
        `Tool "${toolName}" requires an active OS sandbox (current mode is "off"); enable agent.toolsSecurity.sandbox or supply an approved escalationJustification`,
        { metadata: Object.freeze({ sandboxMode: this.sandboxPolicy.mode }) },
      )
    }
    if (!this.sandboxBackend || this.sandboxBackend.id === SandboxBackendId.OFF) {
      return createTextErrorResult(
        SandboxErrorCode.UNAVAILABLE,
        `Tool "${toolName}" blocked fail-closed: sandbox mode "${this.sandboxPolicy.mode}" requires an active isolation SandboxBackend`,
        {
          metadata: Object.freeze({
            sandboxMode: this.sandboxPolicy.mode,
            sandboxBackendId: this.sandboxBackend?.id,
          }),
        },
      )
    }

    const readiness =
      prefetchedReadiness ?? (await this.probeSandboxBackendReadiness(this.sandboxBackend, signal))
    if (readiness.isReady) return null
    const suffix = readiness.reason ? ` (${readiness.reason})` : ''
    return createTextErrorResult(
      SandboxErrorCode.UNAVAILABLE,
      `Tool "${toolName}" blocked fail-closed: sandbox backend "${this.sandboxBackend.id}" is unavailable for mode "${this.sandboxPolicy.mode}"${suffix}`,
      {
        metadata: Object.freeze({
          sandboxMode: this.sandboxPolicy.mode,
          sandboxBackendId: this.sandboxBackend.id,
          reason: readiness.reason,
        }),
      },
    )
  }

  /**
   * Execute an ordered batch of tool calls using exclusive-by-default scheduling with
   * concurrent read-only sub-batches, returning and committing results strictly in model order.
   *
   * @param calls - Ordered list of model-issued tool calls for the current step.
   * @param stepOptions - Step correlation metadata, cancellation signal, and optional commit hooks.
   * @returns Frozen ordered array of settled {@link ToolBatchExecutionItem} values.
   */
  async executeBatch(
    calls: readonly ToolCallRequest[],
    stepOptions: FiveGateStepOptions,
  ): Promise<readonly ToolBatchExecutionItem[]> {
    if (calls.length === 0) return Object.freeze([])
    const groups = partitionBatchCalls(calls, this.registry, this.maxParallelToolsPerStep)
    const orderedResults: Array<ToolBatchExecutionItem | undefined> = new Array(calls.length)

    for (const group of groups) {
      stepOptions.signal.throwIfAborted()
      await this.executeBatchGroup(group, stepOptions, orderedResults)
      stepOptions.signal.throwIfAborted()
    }

    const frozenResults = Object.freeze(orderedResults as ToolBatchExecutionItem[])
    if (stepOptions.onBatchCommit) {
      await raceWithAbortSignal(
        Promise.resolve(stepOptions.onBatchCommit(frozenResults)),
        stepOptions.signal,
      )
      stepOptions.signal.throwIfAborted()
    }
    return frozenResults
  }

  private async executeBatchGroup(
    group: ToolExecutionGroup,
    stepOptions: FiveGateStepOptions,
    orderedResults: Array<ToolBatchExecutionItem | undefined>,
  ): Promise<void> {
    if (!group.isParallel) {
      const settled = await this.executeCall(group.call.request, stepOptions)
      orderedResults[group.call.index] = settled
      stepOptions.onItemSettled?.(group.call.index, settled)
      return
    }

    const settlements = await Promise.allSettled(
      group.calls.map(async (item) => {
        const settled = await this.executeCall(item.request, stepOptions)
        orderedResults[item.index] = settled
        stepOptions.onItemSettled?.(item.index, settled)
      }),
    )
    this.rethrowFatalBatchRejections(settlements, stepOptions.signal)
  }

  private rethrowFatalBatchRejections(
    settlements: readonly PromiseSettledResult<void>[],
    turnSignal: AbortSignal,
  ): void {
    let firstRejection: unknown
    for (const settlement of settlements) {
      if (settlement.status !== 'rejected') continue
      if (isMonotonicityViolationError(settlement.reason)) {
        throw settlement.reason
      }
      firstRejection ??= settlement.reason
    }
    turnSignal.throwIfAborted()
    if (firstRejection !== undefined) {
      throw firstRejection
    }
  }

  private async runGate1Prepare(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    stepOptions: FiveGateStepOptions,
  ): Promise<Gate1Outcome> {
    const parsed = entry.inputSchema.safeParse(call.rawInput)
    if (!parsed.success) {
      return { isOk: false, ...buildZodFailure(entry.name, parsed.error.issues) }
    }

    const loadedSkills = stepOptions.loadedSkills ?? EMPTY_LOADED_SKILLS
    const skillFailure = await this.checkGate1SkillPrecondition(entry, stepOptions, loadedSkills)
    if (skillFailure !== null) {
      return { isOk: false, ...skillFailure }
    }

    return this.resolveAndFreezeGate1Input(
      entry,
      entryMetadata,
      call,
      parsed.data,
      stepOptions,
      loadedSkills,
    )
  }

  private async checkGate1SkillPrecondition(
    entry: ToolEntry,
    stepOptions: FiveGateStepOptions,
    loadedSkills: ReadonlySet<string>,
  ): Promise<{
    readonly errorCode: string
    readonly reason: string
    readonly errorResult: ToolExecutionResult
  } | null> {
    if (!entry.requiredSkills || entry.requiredSkills.length === 0) {
      return null
    }

    let checkResult: SkillGateCheckResult
    if (this.checkSkillGate) {
      checkResult = await raceWithAbortSignal(
        Promise.resolve(
          this.checkSkillGate({
            toolName: entry.name,
            requiredSkills: entry.requiredSkills,
            loadedSkills,
            sessionId: stepOptions.sessionId,
            turnId: stepOptions.turnId,
          }),
        ),
        stepOptions.signal,
      )
      stepOptions.signal.throwIfAborted()
    } else {
      const missingSkills = entry.requiredSkills.filter((skill) => !loadedSkills.has(skill))
      checkResult = { isAllowed: missingSkills.length === 0, missingSkills }
    }

    return checkResult.isAllowed ? null : buildSkillGateFailure(entry.name, checkResult)
  }

  private async resolveAndFreezeGate1Input(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    validatedInput: unknown,
    stepOptions: FiveGateStepOptions,
    loadedSkills: ReadonlySet<string>,
  ): Promise<Gate1Outcome> {
    const resolveCtx: ToolResolveContext = Object.freeze({
      sessionId: stepOptions.sessionId,
      turnId: stepOptions.turnId,
      principal: stepOptions.principal,
      loadedSkills,
      workspaceRoot: this.workspaceRoot,
      ...(stepOptions.workingDirectory !== undefined
        ? { workingDirectory: stepOptions.workingDirectory }
        : {}),
    })

    try {
      const resolved = entry.resolveInput
        ? await raceWithAbortSignal(
            Promise.resolve(entry.resolveInput(validatedInput, resolveCtx)),
            stepOptions.signal,
          )
        : validatedInput
      stepOptions.signal.throwIfAborted()
      const canonical = canonicalizeAndFreezeValue(resolved)
      return {
        isOk: true,
        execution: this.buildToolExecutionContext(
          entry,
          entryMetadata,
          call,
          stepOptions,
          canonical,
        ),
      }
    } catch (error: unknown) {
      stepOptions.signal.throwIfAborted()
      const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.INVALID_INPUT
      const reason = `Failed to normalize arguments for tool "${entry.name}": ${formatErrorMessage(error)}`
      return {
        isOk: false,
        errorCode,
        reason,
        errorResult: createTextErrorResult(errorCode, reason),
      }
    }
  }

  private buildToolExecutionContext(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    stepOptions: FiveGateStepOptions,
    canonical: CanonicalFrozenValue,
  ): ToolExecutionContext {
    const timeoutMs = resolveEffectiveToolTimeoutMs(
      entry.timeoutMs,
      this.defaultToolTimeoutMs,
      entry.name,
    )
    return Object.freeze({
      sessionId: stepOptions.sessionId,
      turnId: stepOptions.turnId,
      stepId: stepOptions.stepId,
      toolCallId: call.toolCallId,
      toolName: entry.name,
      entry: entryMetadata,
      principal: Object.freeze({ ...stepOptions.principal }),
      resolvedInput: canonical.frozen,
      normalizedArgsJson: canonical.canonicalJson,
      signal: stepOptions.signal,
      sandboxMode: this.sandboxMode,
      ...(stepOptions.workingDirectory !== undefined
        ? { workingDirectory: stepOptions.workingDirectory }
        : {}),
      ...(stepOptions.approvalMode !== undefined ? { approvalMode: stepOptions.approvalMode } : {}),
      ...(stepOptions.executionMode !== undefined
        ? { executionMode: stepOptions.executionMode }
        : {}),
      isEscalated: false,
      timeoutMs,
      metadata: stepOptions.metadata,
    })
  }

  private computeGate2Baseline(
    entry: ToolEntry,
    escalation: ResolvedStepEscalation,
    stepOptions: ToolStepExecutionOptions,
  ): ToolPreExecuteDecision {
    const isMutatingTool = !isReadOnlyToolEntry(entry)
    if (stepOptions.executionMode === TurnExecutionMode.PLAN && isMutatingTool) {
      return {
        action: ToolGuardAction.DENY,
        reason: `Tool "${entry.name}" is blocked in Plan mode because it modifies state; complete the plan and switch to execution mode first.`,
      }
    }
    if (stepOptions.approvalMode === ToolApprovalMode.FULL_CONTROL) {
      return { action: ToolGuardAction.ALLOW }
    }

    const baseline = evaluateBaselineGuardDecision(entry)
    if (baseline.action !== ToolGuardAction.ALLOW) {
      return baseline
    }
    if (escalation.isSandboxEscalation || escalation.justification) {
      return {
        action: ToolGuardAction.REQUIRE_APPROVAL,
        reason: `Tool "${entry.name}" requested escalated execution requiring human approval`,
      }
    }
    if (
      this.sandboxMode !== SandboxMode.OFF &&
      escalation.isNonKernelSandbox &&
      entry.requiresSandbox === true
    ) {
      const backendId = this.sandboxBackend?.id ?? SandboxBackendId.UNSUPPORTED
      return {
        action: ToolGuardAction.REQUIRE_APPROVAL,
        reason: `Tool "${entry.name}" requires human approval because sandbox backend "${backendId}" lacks OS kernel isolation`,
      }
    }
    if (!this.isAutoApproveLowRiskReadOnly && entry.needsApproval === ToolApprovalPolicy.AUTO) {
      return {
        action: ToolGuardAction.REQUIRE_APPROVAL,
        reason: `Tool "${entry.name}" requires approval under strict auto-approve policy`,
      }
    }
    if (stepOptions.approvalMode === ToolApprovalMode.ASK_BEFORE_EDITS && isMutatingTool) {
      return {
        action: ToolGuardAction.REQUIRE_APPROVAL,
        reason: `Tool "${entry.name}" modifies state and requires confirmation under ask-before-edits mode`,
      }
    }
    return baseline
  }

  private async runGate2WithFailureBoundary(
    entry: ToolEntry,
    execution: ToolExecutionContext,
    escalation: ResolvedStepEscalation,
    stepOptions: ToolStepExecutionOptions,
  ): Promise<
    | { readonly isOk: true; readonly decision: ToolPreExecuteDecision }
    | {
        readonly isOk: false
        readonly errorCode: string
        readonly reason: string
        readonly errorResult: ToolExecutionResult
      }
  > {
    try {
      const decision = await this.runGate2PreExecute(entry, execution, escalation, stepOptions)
      return { isOk: true, decision }
    } catch (error: unknown) {
      execution.signal.throwIfAborted()
      if (isMonotonicityViolationError(error)) {
        throw error
      }
      const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.GUARD_DENIED
      const reason = `Tool "${entry.name}" blocked fail-closed due to guard error: ${formatErrorMessage(error)}`
      return {
        isOk: false,
        errorCode,
        reason,
        errorResult: createTextErrorResult(errorCode, reason),
      }
    }
  }

  private async runGate2PreExecute(
    entry: ToolEntry,
    execution: ToolExecutionContext,
    escalation: ResolvedStepEscalation,
    stepOptions: ToolStepExecutionOptions,
  ): Promise<ToolPreExecuteDecision> {
    const baseline = this.computeGate2Baseline(entry, escalation, stepOptions)
    const callbacks = collectEventCallbacks(this.ctx, TOOL_PRE_EXECUTE_EVENT)
    const tracker = {
      strictestRank: TOOL_GUARD_ACTION_RANK[baseline.action],
      fatalMonotonicityError: undefined as unknown,
    }

    const dispatchLayer = async (layerIndex: number): Promise<ToolPreExecuteDecision> => {
      execution.signal.throwIfAborted()
      const callback = callbacks[layerIndex]
      if (!callback) return baseline

      let hasCalledNext = false
      const next = (): Promise<ToolPreExecuteDecision> => {
        if (hasCalledNext) throw new Error(NEXT_CALLED_TWICE_MESSAGE)
        hasCalledNext = true
        return dispatchLayer(layerIndex + 1)
      }

      const decision = await this.invokePreExecuteLayer(callback, execution, next, tracker)
      if (tracker.fatalMonotonicityError !== undefined) {
        throw tracker.fatalMonotonicityError
      }
      if (!hasCalledNext && decision?.action !== ToolGuardAction.DENY) {
        this.throwAndLogGuardBypass(entry.name, execution.toolCallId, decision?.action, tracker)
      }
      tracker.strictestRank = this.assertAndLogGuardMonotonicity(
        tracker.strictestRank,
        decision,
        entry.name,
        execution.toolCallId,
        tracker,
      )
      return decision
    }

    return dispatchLayer(0)
  }

  private async invokePreExecuteLayer(
    callback: PreExecuteHookCallback,
    execution: ToolExecutionContext,
    next: () => Promise<ToolPreExecuteDecision>,
    tracker: { strictestRank: number; fatalMonotonicityError: unknown },
  ): Promise<ToolPreExecuteDecision> {
    try {
      const decision = await raceWithAbortSignal(
        Promise.resolve(callback(execution, next)),
        execution.signal,
      )
      execution.signal.throwIfAborted()
      return decision
    } catch (error: unknown) {
      // Any non-abort inner guard exception must immediately latch fail-closed DENY rank
      // so an outer hook catching it cannot downgrade the decision back to allow.
      if (!execution.signal.aborted) {
        tracker.strictestRank = TOOL_GUARD_ACTION_RANK[ToolGuardAction.DENY]
        if (isMonotonicityViolationError(error)) {
          tracker.fatalMonotonicityError ??= error
        }
      }
      throw error
    }
  }

  private throwAndLogGuardBypass(
    toolName: string,
    toolCallId: string,
    attemptedAction: unknown,
    tracker: { fatalMonotonicityError: unknown },
  ): never {
    const error = createGuardBypassError(toolName, attemptedAction)
    tracker.fatalMonotonicityError ??= error
    this.ctx
      .logger(TOOLS_LOGGER_SCOPE)
      .error({ err: error, toolName, toolCallId }, 'tool guard omitted next() for non-deny action')
    throw error
  }

  private assertAndLogGuardMonotonicity(
    strictestRank: number,
    decision: ToolPreExecuteDecision | undefined,
    toolName: string,
    toolCallId: string,
    tracker: { fatalMonotonicityError: unknown },
  ): number {
    try {
      return assertMonotonicGuardDecision(strictestRank, decision, toolName)
    } catch (error: unknown) {
      tracker.fatalMonotonicityError ??= error
      this.ctx
        .logger(TOOLS_LOGGER_SCOPE)
        .error({ err: error, toolName, toolCallId }, 'tool guard monotonicity violation blocked')
      throw error
    }
  }

  private buildDeniedResult(
    toolName: string,
    decision: ToolPreExecuteDecision,
  ): ToolExecutionResult {
    const { errorCode, reason } = resolveDeniedGuardDetails(toolName, decision)
    return createTextErrorResult(errorCode, reason)
  }

  private buildGate3BypassError(
    toolName: string,
    decision: ToolPreExecuteDecision,
    isSandboxEscalation: boolean,
    shouldDeferApproval?: boolean,
  ): ToolExecutionResult | null {
    if (shouldDeferApproval) {
      return createTextErrorResult(
        TOOL_APPROVAL_DEFERRED_ERROR_CODE,
        decision.reason ?? `Tool "${toolName}" requires approval and was deferred`,
        { metadata: Object.freeze({ isApprovalDeferred: true }) },
      )
    }
    if (!this.approvalBroker) {
      const code = isSandboxEscalation
        ? SandboxErrorCode.APPROVAL_DENIED
        : (decision.errorCode ?? ToolErrorCode.APPROVAL_REQUIRED)
      const reason = isSandboxEscalation
        ? `Sandbox escalation for tool "${toolName}" denied: ApprovalBroker is required for G3 human approval`
        : (decision.reason ?? `Tool "${toolName}" requires human approval before execution`)
      return createTextErrorResult(code, reason)
    }
    return null
  }

  private async runGate3Approval(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    execution: ToolExecutionContext,
    decision: ToolPreExecuteDecision,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
  ): Promise<Gate3Outcome> {
    stepOptions.signal.throwIfAborted()
    const bypassError = this.buildGate3BypassError(
      entry.name,
      decision,
      escalation.isSandboxEscalation,
      stepOptions.shouldDeferApproval,
    )
    if (bypassError !== null) {
      return { isApproved: false, errorResult: bypassError }
    }

    stepOptions.onAwaitingApproval?.({ toolCallId: call.toolCallId, toolName: entry.name })
    const mintedEditedContexts = new Set<ToolExecutionContext>()
    const resolution = await this.suspendForBrokerApproval(
      entry,
      entryMetadata,
      call,
      execution,
      decision,
      stepOptions,
      escalation,
      mintedEditedContexts,
    )
    stepOptions.signal.throwIfAborted()
    stepOptions.onApprovalResumed?.({
      toolCallId: call.toolCallId,
      toolName: entry.name,
      status: resolution.status,
    })
    return this.evaluateGate3Resolution(
      entry,
      entryMetadata,
      call,
      execution,
      resolution,
      stepOptions,
      escalation,
      mintedEditedContexts,
    )
  }

  private suspendForBrokerApproval(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    execution: ToolExecutionContext,
    decision: ToolPreExecuteDecision,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
    mintedEditedContexts: Set<ToolExecutionContext>,
  ): Promise<ApprovalWaitResult> {
    const broker = this.approvalBroker as ApprovalBroker
    return broker.requestAndWait({
      sessionId: execution.sessionId,
      turnId: execution.turnId,
      stepId: execution.stepId,
      toolCallId: execution.toolCallId,
      toolName: entry.name,
      normalizedArgs: toNormalizedArgsRecord(execution.resolvedInput),
      normalizedArgsJson: execution.normalizedArgsJson,
      riskLevel: entry.riskLevel,
      requestedByUserId: execution.principal.userId,
      justification: escalation.justification ?? decision.reason,
      signal: stepOptions.signal,
      shouldPreservePendingOnAbort: stepOptions.shouldPreservePendingApprovalOnAbort,
      validateEditedArgs: this.createEditedArgsValidator(
        entry,
        entryMetadata,
        call,
        stepOptions,
        escalation,
        mintedEditedContexts,
      ),
    })
  }

  /**
   * Re-validate approver-supplied `editedArgs` standalone through G1 (Zod + 428 skill gate +
   * `resolveInput` + canonical deep-freeze) and monotonic G2 (`tools/pre-execute` waterfall)
   * without requiring a live in-memory Turn execution context.
   *
   * Designed to be wired as {@link ApprovalBroker.setDefaultEditedArgsValidator} so post-restart
   * and detached approval resolutions enforce the exact same fail-closed security invariants.
   *
   * @param approval - Pending approval ticket view identifying the target tool and session scope.
   * @param editedArgs - Approver-supplied replacement arguments awaiting G1/G2 verification.
   * @param resolvedByUserId - Internal user ID of the actor attempting approval.
   * @param options - Optional recovered principal, loaded skills, step ID, signal, or metadata.
   * @returns Structured {@link EditedArgsValidationResult} accepted by {@link ApprovalBroker}.
   */
  async revalidateEditedArgsStandalone(
    approval: PendingApprovalView,
    editedArgs: Readonly<Record<string, unknown>>,
    resolvedByUserId: string,
    options?: StandaloneEditedArgsRevalidationOptions,
  ): Promise<EditedArgsValidationResult> {
    const entry = this.registry.get(approval.toolName)
    const entryMetadata = this.registry.getMetadata(approval.toolName)
    if (!entry || !entryMetadata) {
      return {
        isValid: false,
        errorCode: ToolErrorCode.NOT_FOUND,
        reason: `Tool "${approval.toolName}" is not registered`,
      }
    }

    const stepOptions = buildStandaloneStepOptions(approval, resolvedByUserId, options)
    const call: ToolCallRequest = {
      toolCallId: approval.toolCallId,
      toolName: entry.name,
      rawInput: editedArgs,
    }
    const escalation: ResolvedStepEscalation = {
      isSandboxEscalation: false,
      justification: approval.justification,
      isNonKernelSandbox: false,
    }
    const recheck = await this.revalidateEditedArgs(
      entry,
      entryMetadata,
      call,
      editedArgs,
      stepOptions,
      escalation,
    )
    return toEditedArgsValidationResult(recheck, false)
  }

  private createEditedArgsValidator(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
    mintedEditedContexts: Set<ToolExecutionContext>,
  ): EditedArgsValidator {
    return async ({ editedArgs }): Promise<EditedArgsValidationResult> => {
      const recheck = await this.revalidateEditedArgs(
        entry,
        entryMetadata,
        call,
        editedArgs,
        stepOptions,
        escalation,
      )
      if (recheck.isOk) {
        mintedEditedContexts.add(recheck.execution)
      }
      return toEditedArgsValidationResult(recheck, true)
    }
  }

  private async revalidateEditedArgs(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    editedArgs: Readonly<Record<string, unknown>>,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
  ): Promise<Gate1Outcome> {
    const gate1Outcome = await this.runGate1Prepare(
      entry,
      entryMetadata,
      { ...call, rawInput: editedArgs },
      stepOptions,
    )
    if (!gate1Outcome.isOk) return gate1Outcome

    const gate2Outcome = await this.runGate2WithFailureBoundary(
      entry,
      gate1Outcome.execution,
      escalation,
      stepOptions,
    )
    if (!gate2Outcome.isOk) return gate2Outcome
    if (gate2Outcome.decision.action === ToolGuardAction.DENY) {
      const { errorCode, reason } = resolveDeniedGuardDetails(entry.name, gate2Outcome.decision)
      return {
        isOk: false,
        errorCode,
        reason,
        errorResult: createTextErrorResult(errorCode, reason),
      }
    }
    return { isOk: true, execution: gate1Outcome.execution }
  }

  private async evaluateGate3Resolution(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    originalExecution: ToolExecutionContext,
    resolution: ApprovalWaitResult,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
    mintedEditedContexts: ReadonlySet<ToolExecutionContext>,
  ): Promise<Gate3Outcome> {
    if (resolution.status !== ApprovalStatus.APPROVED) {
      return {
        isApproved: false,
        errorResult: this.buildNonApprovedGate3Result(
          entry.name,
          resolution,
          escalation.isSandboxEscalation,
        ),
      }
    }

    const resolvedOutcome = await this.resolveApprovedExecutionContext(
      entry,
      entryMetadata,
      call,
      originalExecution,
      resolution,
      stepOptions,
      escalation,
      mintedEditedContexts,
    )
    if (!resolvedOutcome.isOk) {
      return { isApproved: false, errorResult: resolvedOutcome.errorResult }
    }

    const hasEscalationApproval =
      escalation.isSandboxEscalation || Boolean(escalation.justification)
    const finalExecution = hasEscalationApproval
      ? Object.freeze({ ...resolvedOutcome.execution, isEscalated: true })
      : resolvedOutcome.execution
    const audit = buildApprovalExecutionAudit(resolution, finalExecution.normalizedArgsJson)
    return { isApproved: true, execution: finalExecution, audit }
  }

  private async resolveApprovedExecutionContext(
    entry: ToolEntry,
    entryMetadata: ToolEntryMetadata,
    call: ToolCallRequest,
    originalExecution: ToolExecutionContext,
    resolution: ApprovalWaitResult,
    stepOptions: FiveGateStepOptions,
    escalation: ResolvedStepEscalation,
    mintedEditedContexts: ReadonlySet<ToolExecutionContext>,
  ): Promise<Gate1Outcome> {
    if (resolution.editedArgs === undefined) {
      return { isOk: true, execution: originalExecution }
    }
    const candidate = resolution.validatedContext as ToolExecutionContext | undefined
    if (candidate !== undefined && mintedEditedContexts.has(candidate)) {
      return { isOk: true, execution: candidate }
    }
    return this.revalidateEditedArgs(
      entry,
      entryMetadata,
      call,
      resolution.editedArgs,
      stepOptions,
      escalation,
    )
  }

  private buildNonApprovedGate3Result(
    toolName: string,
    resolution: ApprovalWaitResult,
    isSandboxEscalation: boolean,
  ): ToolExecutionResult {
    const metadata = Object.freeze({
      approvalId: resolution.approvalId,
      approvalStatus: resolution.status,
      resolvedByUserId: resolution.resolvedByUserId,
    })
    if (resolution.status === ApprovalStatus.EXPIRED) {
      const code = isSandboxEscalation
        ? SandboxErrorCode.APPROVAL_TIMEOUT
        : SessionErrorCode.APPROVAL_TIMEOUT
      return createTextErrorResult(
        code,
        `Approval for tool "${toolName}" expired without resolution and was denied fail-closed.`,
        { metadata },
      )
    }
    if (resolution.status === ApprovalStatus.CANCELLED) {
      const code = isSandboxEscalation ? SandboxErrorCode.APPROVAL_DENIED : ToolErrorCode.ABORTED
      return createTextErrorResult(
        code,
        `Approval for tool "${toolName}" was cancelled (${resolution.reason ?? DEFAULT_CANCELLED_REASON}).`,
        { metadata },
      )
    }
    const code = isSandboxEscalation ? SandboxErrorCode.APPROVAL_DENIED : ToolErrorCode.GUARD_DENIED
    return createTextErrorResult(
      code,
      `Approval for tool "${toolName}" was rejected (${resolution.reason ?? DEFAULT_REJECTED_REASON}).`,
      { metadata },
    )
  }

  private async executeGate4AndGate5(
    entry: ToolEntry,
    call: ToolCallRequest,
    execution: ToolExecutionContext,
    turnSignal: AbortSignal,
    approvalAudit?: ApprovalExecutionAudit,
  ): Promise<ToolBatchExecutionItem> {
    const startedAt = performance.now()
    const rawResult = await this.runGate4Execute(entry, execution, turnSignal)
    const annotatedResult = annotateEditedApprovalResult(rawResult, approvalAudit)
    // Mandatory redaction BEFORE spill guarantees raw secrets never hit disk under data/spills/.
    const preSpillRedacted = redactToolExecutionResult(annotatedResult, this.redactor)
    const spilledResult = await this.applyOptionalSpill(execution, preSpillRedacted, turnSignal)
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const postHookResult = await this.runGate5PostExecute(
      execution,
      spilledResult,
      durationMs,
      turnSignal,
    )
    const finalResult = redactToolExecutionResult(postHookResult, this.redactor)
    return Object.freeze({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      result: finalResult,
      shouldStopTurn: finalResult.ok && entry.stopTurnOnSuccess === true,
    })
  }

  private async runGate4Execute(
    entry: ToolEntry,
    execution: ToolExecutionContext,
    turnSignal: AbortSignal,
  ): Promise<ToolExecutionResult> {
    turnSignal.throwIfAborted()
    const timeoutController = new AbortController()
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort(createTimeoutError(entry.name, execution.timeoutMs))
    }, execution.timeoutMs)
    timeoutHandle.unref?.()

    const combinedSignal = AbortSignal.any([turnSignal, timeoutController.signal])
    const gatedContext = Object.freeze({ ...execution, signal: combinedSignal })
    const runContext = buildToolRunContext(
      this.ctx,
      gatedContext,
      this.sandboxBackend,
      this.workspaceRoot,
    )

    try {
      const result = await raceWithAbortSignal(
        Promise.resolve(
          this.ctx.waterfall(TOOL_EXECUTE_EVENT, gatedContext, () => {
            combinedSignal.throwIfAborted()
            return raceWithAbortSignal(
              Promise.resolve().then(() => entry.execute(gatedContext.resolvedInput, runContext)),
              combinedSignal,
            )
          }),
        ),
        combinedSignal,
      )
      turnSignal.throwIfAborted()
      return timeoutController.signal.aborted
        ? buildTimeoutResult(entry.name, execution.timeoutMs)
        : result
    } catch (error: unknown) {
      turnSignal.throwIfAborted()
      if (timeoutController.signal.aborted) {
        return buildTimeoutResult(entry.name, execution.timeoutMs)
      }
      return buildExecutionFailureResult(entry.name, error)
    } finally {
      clearTimeout(timeoutHandle)
    }
  }

  private async applyOptionalSpill(
    execution: ToolExecutionContext,
    result: ToolExecutionResult,
    turnSignal: AbortSignal,
  ): Promise<ToolExecutionResult> {
    const spillHandler = this.spillToolOutput
    if (!spillHandler) return result
    turnSignal.throwIfAborted()
    try {
      const spilled = await raceWithAbortSignal(
        Promise.resolve().then(() => spillHandler({ execution, result })),
        turnSignal,
      )
      turnSignal.throwIfAborted()
      return spilled
    } catch (error: unknown) {
      rethrowIfAborted(turnSignal, error)
      this.logPostStageWarning(
        execution,
        'tool output spill failed; falling back to raw result',
        error,
      )
      return result
    }
  }

  private async runGate5PostExecute(
    execution: ToolExecutionContext,
    rawResult: ToolExecutionResult,
    durationMs: number,
    turnSignal: AbortSignal,
  ): Promise<ToolExecutionResult> {
    turnSignal.throwIfAborted()
    const postContext: ToolPostExecuteContext = Object.freeze({
      execution,
      result: rawResult,
      durationMs,
    })
    try {
      const finalResult = await raceWithAbortSignal(
        Promise.resolve().then(() =>
          this.ctx.waterfall(TOOL_POST_EXECUTE_EVENT, postContext, async () => {
            turnSignal.throwIfAborted()
            return rawResult
          }),
        ),
        turnSignal,
      )
      turnSignal.throwIfAborted()
      return finalResult
    } catch (error: unknown) {
      rethrowIfAborted(turnSignal, error)
      this.logPostStageWarning(
        execution,
        'tools/post-execute hook failed; falling back to raw result',
        error,
      )
      return rawResult
    }
  }

  private logPostStageWarning(
    execution: ToolExecutionContext,
    message: string,
    error: unknown,
  ): void {
    this.ctx.logger(TOOLS_LOGGER_SCOPE).warn(
      {
        err: error,
        sessionId: execution.sessionId,
        turnId: execution.turnId,
        toolCallId: execution.toolCallId,
        toolName: execution.toolName,
      },
      message,
    )
  }
}

/**
 * Create a full M4 {@link FiveGateToolPipeline} instance.
 *
 * @param ctx - Active Cordis context hosting `tools/*` waterfall events.
 * @param registry - Tool registry resolving Zod-validated tools.
 * @param options - Optional approval broker, skill gate, spill callback, and runtime limits.
 * @returns Configured {@link FiveGateToolPipeline}.
 */
export function createFiveGateToolPipeline(
  ctx: Context,
  registry: ToolRegistry,
  options?: FiveGateToolPipelineOptions,
): FiveGateToolPipeline {
  return new FiveGateToolPipeline(ctx, registry, options)
}
