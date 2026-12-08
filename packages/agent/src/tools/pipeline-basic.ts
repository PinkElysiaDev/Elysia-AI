import { type Context, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { PrincipalRef } from '../session/types.ts'
import type { ToolRegistry } from './registry.ts'
import {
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
  type ToolLogger,
  type ToolPostExecuteContext,
  type ToolPreExecuteDecision,
  type ToolResolveContext,
  ToolRiskLevel,
  type ToolRunContext,
} from './types.ts'

/** Default per-tool G4 execution timeout in milliseconds. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000

/** Default upper bound for consecutive parallel read-only tool calls per batch. */
export const DEFAULT_MAX_PARALLEL_TOOLS = 6

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

const TOOL_PRE_EXECUTE_EVENT = 'tools/pre-execute' as const
const TOOL_EXECUTE_EVENT = 'tools/execute' as const
const TOOL_POST_EXECUTE_EVENT = 'tools/post-execute' as const
const ABORT_EVENT_NAME = 'abort' as const
const TOOLS_LOGGER_SCOPE = 'agent:tools'

const FORBIDDEN_PROTO_KEY = '__proto__'
const MIN_POSITIVE_LIMIT = 1

function assertPositiveFiniteNumber(value: number, fieldName: string): number {
  if (!Number.isFinite(value) || value < MIN_POSITIVE_LIMIT) {
    throw createInvalidInputError(`${fieldName} must be a positive finite number`)
  }
  return Math.trunc(value)
}

function isStrictlyPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Configuration options for {@link BasicToolPipeline}.
 */
export interface BasicToolPipelineOptions {
  /** Default G4 execution timeout in milliseconds when a tool omits `timeoutMs`. */
  readonly defaultToolTimeoutMs?: number
  /** Maximum number of consecutive parallel read-only tools executed concurrently. */
  readonly maxParallelToolsPerStep?: number
  /** Default sandbox mode reported in tool execution contexts (defaults to `'off'`). */
  readonly sandboxMode?: SandboxMode
  /** Optional workspace root forwarded to `resolveInput`. */
  readonly workspaceRoot?: string
}

/**
 * Per-step execution context passed to {@link BasicToolPipeline.executeCall} and `executeBatch`.
 */
export interface ToolStepExecutionOptions {
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
  /** Active Step identifier within the Turn. */
  readonly stepId: string
  /** Immutable authenticated principal that triggered the Turn. */
  readonly principal: PrincipalRef
  /** Turn-level cancellation signal propagated through every gate. */
  readonly signal: AbortSignal
  /** Loaded skill identifiers currently active in the model-visible history. */
  readonly loadedSkills?: ReadonlySet<string>
  /** Optional opaque Turn metadata forwarded to waterfall hooks. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional callback invoked immediately when an individual item settles (used for partial abort recovery). */
  readonly onItemSettled?: (index: number, item: ToolBatchExecutionItem) => void
}

/**
 * Frozen canonical input value paired with its byte-exact deterministic JSON string.
 */
export interface CanonicalFrozenValue<T = unknown> {
  /** Deeply frozen clone whose key order matches `canonicalJson`. */
  readonly frozen: Readonly<T>
  /** Deterministic key-sorted UTF-8 JSON representation of `frozen`. */
  readonly canonicalJson: string
}

type PreExecuteHookCallback = (
  toolCtx: ToolExecutionContext,
  next: () => Promise<ToolPreExecuteDecision>,
) => Promise<ToolPreExecuteDecision> | ToolPreExecuteDecision

interface IndexedToolCall {
  readonly index: number
  readonly request: ToolCallRequest
}

interface ToolExecutionGroup {
  readonly isParallel: boolean
  readonly calls: readonly IndexedToolCall[]
}

const EMPTY_LOADED_SKILLS: ReadonlySet<string> = new Set<string>()

function createTextErrorResult(
  errorCode: string,
  message: string,
  isRetryable = false,
): ToolExecutionResult {
  return Object.freeze({
    ok: false,
    errorCode,
    isRetryable,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text: message })]),
  })
}

function formatUnknownErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createInvalidInputError(message: string): ElysiaError {
  return new ElysiaError({
    code: ToolErrorCode.INVALID_INPUT,
    domain: ErrorDomain.TOOL,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    retryable: false,
  })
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

function createMonotonicityViolationError(
  toolName: string,
  previousRank: number,
  attemptedAction: unknown,
): ElysiaError {
  return new ElysiaError({
    code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION,
    domain: ErrorDomain.TOOL,
    message: `Security violation: tools/pre-execute attempted to downgrade guard decision for "${toolName}" (rank ${String(previousRank)} -> ${String(attemptedAction)})`,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    retryable: false,
    details: { toolName, previousRank, attemptedAction },
  })
}

const NEXT_CALLED_TWICE_MESSAGE = 'next() called multiple times'

function normalizeAndFreezeNode(value: unknown, activeAncestors: WeakSet<object>): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw createInvalidInputError(`Tool input contains non-finite number: ${String(value)}`)
    }
    return value
  }
  if (typeof value !== 'object') {
    throw createInvalidInputError(`Tool input contains non-JSON value of type "${typeof value}"`)
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw createInvalidInputError('Tool input contains an invalid Date value')
    }
    return value.toISOString()
  }
  if (!Array.isArray(value) && !isStrictlyPlainObject(value)) {
    throw createInvalidInputError(
      'Tool input must contain only plain objects, arrays, and JSON primitives',
    )
  }
  if (activeAncestors.has(value)) {
    throw createInvalidInputError('Tool input contains a circular object reference')
  }

  activeAncestors.add(value)
  try {
    return Array.isArray(value)
      ? freezeCanonicalArray(value, activeAncestors)
      : freezeCanonicalObject(value as Record<string, unknown>, activeAncestors)
  } finally {
    activeAncestors.delete(value)
  }
}

function freezeCanonicalArray(
  items: readonly unknown[],
  activeAncestors: WeakSet<object>,
): readonly unknown[] {
  const normalized = items.map((item) =>
    item === undefined ? null : normalizeAndFreezeNode(item, activeAncestors),
  )
  return Object.freeze(normalized)
}

function freezeCanonicalObject(
  source: Record<string, unknown>,
  activeAncestors: WeakSet<object>,
): Readonly<Record<string, unknown>> {
  const sortedKeys = Object.keys(source).sort()
  const normalized: Record<string, unknown> = {}
  for (const key of sortedKeys) {
    if (key === FORBIDDEN_PROTO_KEY) {
      throw createInvalidInputError('Tool input must not contain forbidden "__proto__" property')
    }
    const fieldValue = source[key]
    if (fieldValue === undefined) continue
    normalized[key] = normalizeAndFreezeNode(fieldValue, activeAncestors)
  }
  return Object.freeze(normalized)
}

/**
 * Produce a recursively deep-frozen, key-sorted clone and its byte-exact JSON string.
 *
 * Guarantees that G2 guards, G3 approvals, and G4 `execute()` observe identical bytes
 * and that any in-place mutation attempt throws `TypeError` in strict mode.
 *
 * @param value - Resolved tool input returned by G1 validation / `resolveInput`.
 * @returns Frozen canonical clone and deterministic JSON serialization.
 */
export function canonicalizeAndFreezeValue<T>(value: T): CanonicalFrozenValue<T> {
  const frozen = normalizeAndFreezeNode(value, new WeakSet<object>()) as Readonly<T>
  return {
    frozen,
    canonicalJson: JSON.stringify(frozen),
  }
}

/**
 * Evaluate the static G2 baseline guard decision from a tool's declarative policy.
 *
 * @param entry - Registered tool entry.
 * @returns Baseline {@link ToolPreExecuteDecision} before outer `tools/pre-execute` hooks run.
 */
export function evaluateBaselineGuardDecision(entry: ToolEntry): ToolPreExecuteDecision {
  if (entry.needsApproval === ToolApprovalPolicy.ALWAYS) {
    return {
      action: ToolGuardAction.REQUIRE_APPROVAL,
      reason: `Tool "${entry.name}" requires explicit approval`,
    }
  }
  if (entry.needsApproval === ToolApprovalPolicy.NEVER) {
    return { action: ToolGuardAction.ALLOW }
  }
  const isHighImpact =
    entry.destructive ||
    entry.riskLevel === ToolRiskLevel.HIGH ||
    entry.riskLevel === ToolRiskLevel.CRITICAL
  if (isHighImpact) {
    return {
      action: ToolGuardAction.REQUIRE_APPROVAL,
      reason: `Tool "${entry.name}" is classified as high-impact (${entry.riskLevel})`,
    }
  }
  return { action: ToolGuardAction.ALLOW }
}

/**
 * Assert that a G2 guard decision never weakens a stricter prior decision.
 *
 * @param strictestPriorRank - Highest strictness rank observed so far (`0` allow, `1` approval, `2` deny).
 * @param candidate - Decision returned by the current `tools/pre-execute` layer.
 * @param toolName - Tool identifier for audit error context.
 * @returns Updated strictest rank after validating monotonicity.
 * @throws {ElysiaError} With `TOOL_GUARD_MONOTONICITY_VIOLATION` (500) on any downgrade attempt.
 */
export function assertMonotonicGuardDecision(
  strictestPriorRank: number,
  candidate: ToolPreExecuteDecision | undefined,
  toolName: string,
): number {
  const attemptedAction = candidate?.action
  const nextRank =
    attemptedAction !== undefined
      ? TOOL_GUARD_ACTION_RANK[attemptedAction as ToolGuardAction]
      : undefined
  if (nextRank === undefined || nextRank < strictestPriorRank) {
    throw createMonotonicityViolationError(toolName, strictestPriorRank, attemptedAction)
  }
  return nextRank
}

function isParallelSafeTool(entry: ToolEntry | undefined): boolean {
  return entry?.readOnly === true && entry.concurrencySafe
}

function partitionToolCalls(
  calls: readonly ToolCallRequest[],
  registry: ToolRegistry,
  maxParallel: number,
): readonly ToolExecutionGroup[] {
  const groups: ToolExecutionGroup[] = []
  let parallelChunk: IndexedToolCall[] = []

  const flushParallelChunk = (): void => {
    if (parallelChunk.length === 0) return
    groups.push({ isParallel: true, calls: parallelChunk })
    parallelChunk = []
  }

  for (const [index, request] of calls.entries()) {
    const entry = registry.get(request.toolName)
    if (!isParallelSafeTool(entry)) {
      flushParallelChunk()
      groups.push({ isParallel: false, calls: [{ index, request }] })
      continue
    }
    parallelChunk.push({ index, request })
    if (parallelChunk.length >= maxParallel) {
      flushParallelChunk()
    }
  }
  flushParallelChunk()
  return groups
}

/**
 * Race an arbitrary asynchronous operation against an {@link AbortSignal}, rejecting
 * immediately with `signal.reason` on abort while suppressing late rejections from the loser.
 *
 * @param task - Underlying asynchronous task promise.
 * @param signal - Cancellation or timeout signal.
 * @returns Value resolved by `task` when it settles before `signal` aborts.
 */
export function raceWithAbortSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    task.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      task.catch(() => {})
      reject(signal.reason)
    }
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        reject(error)
      },
    )
  })
}

function isMonotonicityViolationError(error: unknown): boolean {
  return ElysiaError.is(error) && error.code === ToolErrorCode.GUARD_MONOTONICITY_VIOLATION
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

function buildToolRunContext(ctx: Context, execution: ToolExecutionContext): ToolRunContext {
  return Object.freeze({
    sessionId: execution.sessionId,
    turnId: execution.turnId,
    stepId: execution.stepId,
    toolCallId: execution.toolCallId,
    principal: execution.principal,
    signal: execution.signal,
    sandboxMode: execution.sandboxMode,
    escalated: execution.isEscalated,
    logger: buildToolLogger(ctx, execution),
  })
}

function buildZodValidationFailure(
  toolName: string,
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): ToolExecutionResult {
  const issueSummary = issues
    .map((issue) => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`)
    .join('; ')
  return createTextErrorResult(
    ToolErrorCode.INVALID_INPUT,
    `Invalid arguments for tool "${toolName}": ${issueSummary}`,
    true,
  )
}

function buildTimeoutResult(toolName: string, timeoutMs: number): ToolExecutionResult {
  return createTextErrorResult(
    ToolErrorCode.EXECUTION_TIMEOUT,
    `Tool "${toolName}" timed out after ${String(timeoutMs)}ms`,
    true,
  )
}

function buildShortCircuitedItem(
  call: ToolCallRequest,
  result: ToolExecutionResult,
): ToolBatchExecutionItem {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    result,
    shouldStopTurn: false,
  }
}

function buildExecutionFailureResult(toolName: string, error: unknown): ToolExecutionResult {
  const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.EXECUTION_FAILED
  const isRetryable = ElysiaError.is(error) ? error.retryable : false
  return createTextErrorResult(
    errorCode,
    `Tool "${toolName}" failed: ${formatUnknownErrorMessage(error)}`,
    isRetryable,
  )
}

/**
 * M2 minimal tool execution pipeline implementing:
 * - G1: Zod validation + `resolveInput` canonicalization + recursive `Object.freeze`
 * - G2: `tools/pre-execute` waterfall with strict per-layer monotonic veto enforcement
 * - G4: `tools/execute` waterfall with combined timeout + `AbortSignal` unswallowable fuse
 * - G5: `tools/post-execute` waterfall + exclusive-by-default / parallel-read-only batching in strict model order
 */
export class BasicToolPipeline {
  private readonly ctx: Context
  private readonly registry: ToolRegistry
  private readonly defaultToolTimeoutMs: number
  private readonly maxParallelToolsPerStep: number
  private readonly sandboxMode: SandboxMode
  private readonly workspaceRoot: string | undefined

  /**
   * Construct a {@link BasicToolPipeline} bound to a Cordis context and tool registry.
   *
   * @param ctx - Active Cordis context hosting `tools/*` waterfall events and logger.
   * @param registry - Tool registry resolving tool entries by exact name.
   * @param options - Optional timeout, concurrency, sandbox, and workspace overrides.
   */
  constructor(ctx: Context, registry: ToolRegistry, options?: BasicToolPipelineOptions) {
    this.ctx = ctx
    this.registry = registry
    this.defaultToolTimeoutMs =
      options?.defaultToolTimeoutMs !== undefined
        ? assertPositiveFiniteNumber(options.defaultToolTimeoutMs, 'defaultToolTimeoutMs')
        : DEFAULT_TOOL_TIMEOUT_MS
    this.maxParallelToolsPerStep =
      options?.maxParallelToolsPerStep !== undefined
        ? assertPositiveFiniteNumber(options.maxParallelToolsPerStep, 'maxParallelToolsPerStep')
        : DEFAULT_MAX_PARALLEL_TOOLS
    this.sandboxMode = options?.sandboxMode ?? SandboxMode.OFF
    this.workspaceRoot = options?.workspaceRoot
  }

  /**
   * Execute a single tool call through G1, G2, G4, and G5.
   *
   * @param call - Model-issued tool call payload.
   * @param stepOptions - Step correlation metadata and cancellation signal.
   * @returns Settled {@link ToolBatchExecutionItem}.
   * @throws {ElysiaError} With `TOOL_GUARD_MONOTONICITY_VIOLATION` on security downgrade violations.
   */
  async executeCall(
    call: ToolCallRequest,
    stepOptions: ToolStepExecutionOptions,
  ): Promise<ToolBatchExecutionItem> {
    stepOptions.signal.throwIfAborted()

    const entry = this.registry.get(call.toolName)
    if (!entry) {
      return buildShortCircuitedItem(
        call,
        createTextErrorResult(ToolErrorCode.NOT_FOUND, `Tool "${call.toolName}" is not registered`),
      )
    }

    const preparation = await this.runGate1Prepare(entry, call, stepOptions)
    if (!preparation.isOk) {
      return buildShortCircuitedItem(call, preparation.errorResult)
    }

    const guardDecision = await this.runGate2PreExecute(entry, preparation.execution)
    if (guardDecision.action !== ToolGuardAction.ALLOW) {
      return buildShortCircuitedItem(call, this.buildNonAllowResult(entry.name, guardDecision))
    }

    return this.executeApprovedCall(entry, call, preparation.execution, stepOptions.signal)
  }

  private async executeApprovedCall(
    entry: ToolEntry,
    call: ToolCallRequest,
    execution: ToolExecutionContext,
    turnSignal: AbortSignal,
  ): Promise<ToolBatchExecutionItem> {
    const startedAt = performance.now()
    const rawResult = await this.runGate4Execute(entry, execution, turnSignal)
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const finalResult = await this.runGate5PostExecute(execution, rawResult, durationMs, turnSignal)
    return {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      result: finalResult,
      shouldStopTurn: finalResult.ok && entry.stopTurnOnSuccess === true,
    }
  }

  /**
   * Execute a batch of tool calls using exclusive-by-default scheduling with parallel
   * read-only sub-batches, returning results strictly in the model's original call order.
   *
   * @param calls - Ordered list of model-issued tool calls for the current step.
   * @param stepOptions - Step correlation metadata, cancellation signal, and optional settle hook.
   * @returns Ordered array of settled {@link ToolBatchExecutionItem} values.
   */
  async executeBatch(
    calls: readonly ToolCallRequest[],
    stepOptions: ToolStepExecutionOptions,
  ): Promise<readonly ToolBatchExecutionItem[]> {
    if (calls.length === 0) return []
    const groups = partitionToolCalls(calls, this.registry, this.maxParallelToolsPerStep)
    const orderedResults: Array<ToolBatchExecutionItem | undefined> = new Array(calls.length)

    for (const group of groups) {
      stepOptions.signal.throwIfAborted()
      await this.executeGroup(group, stepOptions, orderedResults)
      stepOptions.signal.throwIfAborted()
    }

    return orderedResults as readonly ToolBatchExecutionItem[]
  }

  private async executeGroup(
    group: ToolExecutionGroup,
    stepOptions: ToolStepExecutionOptions,
    orderedResults: Array<ToolBatchExecutionItem | undefined>,
  ): Promise<void> {
    if (!group.isParallel) {
      const single = group.calls[0]
      if (!single) return
      const settled = await this.executeCall(single.request, stepOptions)
      orderedResults[single.index] = settled
      stepOptions.onItemSettled?.(single.index, settled)
      return
    }

    const outcomes = await Promise.allSettled(
      group.calls.map(async (item) => {
        const settled = await this.executeCall(item.request, stepOptions)
        orderedResults[item.index] = settled
        stepOptions.onItemSettled?.(item.index, settled)
      }),
    )

    this.rethrowFatalGroupRejections(outcomes, stepOptions.signal)
  }

  private rethrowFatalGroupRejections(
    outcomes: readonly PromiseSettledResult<void>[],
    turnSignal: AbortSignal,
  ): void {
    let firstRejection: unknown
    for (const outcome of outcomes) {
      if (outcome.status !== 'rejected') continue
      if (isMonotonicityViolationError(outcome.reason)) {
        throw outcome.reason
      }
      firstRejection ??= outcome.reason
    }
    turnSignal.throwIfAborted()
    if (firstRejection !== undefined) {
      throw firstRejection
    }
  }

  private async runGate1Prepare(
    entry: ToolEntry,
    call: ToolCallRequest,
    stepOptions: ToolStepExecutionOptions,
  ): Promise<
    | { readonly isOk: true; readonly execution: ToolExecutionContext }
    | { readonly isOk: false; readonly errorResult: ToolExecutionResult }
  > {
    const parsed = entry.inputSchema.safeParse(call.rawInput)
    if (!parsed.success) {
      return {
        isOk: false,
        errorResult: buildZodValidationFailure(entry.name, parsed.error.issues),
      }
    }

    const resolveCtx: ToolResolveContext = Object.freeze({
      sessionId: stepOptions.sessionId,
      turnId: stepOptions.turnId,
      principal: stepOptions.principal,
      loadedSkills: stepOptions.loadedSkills ?? EMPTY_LOADED_SKILLS,
      workspaceRoot: this.workspaceRoot,
    })

    try {
      const resolved = entry.resolveInput
        ? await entry.resolveInput(parsed.data, resolveCtx)
        : parsed.data
      stepOptions.signal.throwIfAborted()
      const canonical = canonicalizeAndFreezeValue(resolved)
      return {
        isOk: true,
        execution: this.buildToolExecutionContext(entry, call, stepOptions, canonical),
      }
    } catch (error: unknown) {
      stepOptions.signal.throwIfAborted()
      const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.INVALID_INPUT
      return {
        isOk: false,
        errorResult: createTextErrorResult(
          errorCode,
          `Failed to normalize arguments for tool "${entry.name}": ${formatUnknownErrorMessage(error)}`,
          false,
        ),
      }
    }
  }

  private buildToolExecutionContext(
    entry: ToolEntry,
    call: ToolCallRequest,
    stepOptions: ToolStepExecutionOptions,
    canonical: CanonicalFrozenValue,
  ): ToolExecutionContext {
    const metadata = this.registry.getMetadata(entry.name) as ToolEntryMetadata
    const timeoutMs =
      entry.timeoutMs !== undefined
        ? assertPositiveFiniteNumber(entry.timeoutMs, `Tool "${entry.name}" timeoutMs`)
        : this.defaultToolTimeoutMs
    return Object.freeze({
      sessionId: stepOptions.sessionId,
      turnId: stepOptions.turnId,
      stepId: stepOptions.stepId,
      toolCallId: call.toolCallId,
      toolName: entry.name,
      entry: metadata,
      principal: Object.freeze({ ...stepOptions.principal }),
      resolvedInput: canonical.frozen,
      normalizedArgsJson: canonical.canonicalJson,
      signal: stepOptions.signal,
      sandboxMode: this.sandboxMode,
      isEscalated: false,
      timeoutMs,
      metadata: stepOptions.metadata,
    })
  }

  private async runGate2PreExecute(
    entry: ToolEntry,
    execution: ToolExecutionContext,
  ): Promise<ToolPreExecuteDecision> {
    const baseline = evaluateBaselineGuardDecision(entry)
    const hooks = this.ctx.events._hooks[TOOL_PRE_EXECUTE_EVENT] ?? []
    const callbacks = hooks.map((hook) => hook.callback as PreExecuteHookCallback)
    let strictestRank = TOOL_GUARD_ACTION_RANK[baseline.action]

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

      const decision = await callback(execution, next)
      execution.signal.throwIfAborted()

      // Only top-of-lattice `deny` may short-circuit downstream guards; otherwise
      // evaluate all inner guards so omitting `next()` cannot bypass a stricter rule.
      if (!hasCalledNext && decision?.action !== ToolGuardAction.DENY) {
        await dispatchLayer(layerIndex + 1)
      }

      strictestRank = this.assertAndLogGuardMonotonicity(
        strictestRank,
        decision,
        entry.name,
        execution.toolCallId,
      )
      return decision
    }

    return dispatchLayer(0)
  }

  private assertAndLogGuardMonotonicity(
    strictestRank: number,
    decision: ToolPreExecuteDecision | undefined,
    toolName: string,
    toolCallId: string,
  ): number {
    try {
      return assertMonotonicGuardDecision(strictestRank, decision, toolName)
    } catch (error: unknown) {
      this.ctx
        .logger(TOOLS_LOGGER_SCOPE)
        .error({ err: error, toolName, toolCallId }, 'tool guard monotonicity violation blocked')
      throw error
    }
  }

  private buildNonAllowResult(
    toolName: string,
    decision: ToolPreExecuteDecision,
  ): ToolExecutionResult {
    if (decision.action === ToolGuardAction.REQUIRE_APPROVAL) {
      const code = decision.errorCode ?? ToolErrorCode.APPROVAL_REQUIRED
      const reason =
        decision.reason ?? `Tool "${toolName}" requires human approval before execution`
      return createTextErrorResult(code, reason, false)
    }
    const code = decision.errorCode ?? ToolErrorCode.GUARD_DENIED
    const reason = decision.reason ?? `Tool "${toolName}" was denied by security guard`
    return createTextErrorResult(code, reason, false)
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
    const runContext = buildToolRunContext(this.ctx, gatedContext)

    try {
      const result = await raceWithAbortSignal(
        Promise.resolve(
          this.ctx.waterfall(TOOL_EXECUTE_EVENT, gatedContext, () => {
            combinedSignal.throwIfAborted()
            return raceWithAbortSignal(
              entry.execute(gatedContext.resolvedInput, runContext),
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
    const finalResult = await this.ctx.waterfall(TOOL_POST_EXECUTE_EVENT, postContext, async () => {
      turnSignal.throwIfAborted()
      return rawResult
    })
    turnSignal.throwIfAborted()
    return finalResult
  }
}

/**
 * Create a {@link BasicToolPipeline} instance for M2 tool execution.
 *
 * @param ctx - Active Cordis context hosting `tools/*` waterfalls.
 * @param registry - Registry providing Zod-validated tools.
 * @param options - Optional timeout, concurrency, sandbox, and workspace settings.
 * @returns Configured {@link BasicToolPipeline}.
 */
export function createBasicToolPipeline(
  ctx: Context,
  registry: ToolRegistry,
  options?: BasicToolPipelineOptions,
): BasicToolPipeline {
  return new BasicToolPipeline(ctx, registry, options)
}
