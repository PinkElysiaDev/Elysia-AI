import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { PrincipalRef } from '../session/types.ts'
import {
  TOOL_GUARD_ACTION_RANK,
  type ToolApprovalMode,
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  ToolRiskLevel,
  type TurnExecutionMode,
} from './types.ts'

/** Default per-tool G4 execution timeout in milliseconds. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000

/** Default upper bound for consecutive parallel read-only tool calls per batch. */
export const DEFAULT_MAX_PARALLEL_TOOLS = 6

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const ABORT_EVENT_NAME = 'abort' as const
const FORBIDDEN_PROTO_KEY = '__proto__'

/**
 * Per-step execution context passed to tool pipeline `executeCall` and `executeBatch` methods.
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
  /** Optional per-turn tool approval mode overriding G2 baseline confirmation behavior. */
  readonly approvalMode?: ToolApprovalMode
  /** Optional per-turn execution mode restricting mutations in `plan` mode. */
  readonly executionMode?: TurnExecutionMode
  /** Optional session-scoped working directory forwarded to tool contexts. */
  readonly workingDirectory?: string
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

function isStrictlyPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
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
 * Determine whether a tool entry or metadata snapshot is strictly read-only and non-destructive.
 *
 * Shared by Plan mode tool visibility filtering and G2 mutation guards so both gates agree.
 *
 * @param entry - Tool entry or metadata snapshot to inspect.
 * @returns `true` only when `readOnly` is `true` and `destructive` is `false`.
 */
export function isReadOnlyToolEntry(
  entry: Pick<ToolEntryMetadata, 'readOnly' | 'destructive'> | undefined,
): boolean {
  return entry?.readOnly === true && !entry.destructive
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

/**
 * Format an unknown thrown value into a concise diagnostic message string.
 *
 * @param error - Unknown error value caught from async execution.
 * @returns `error.message` when `error` is an `Error`, otherwise `String(error)`.
 */
export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Normalize an optional unknown input into a trimmed non-empty string, or `undefined`.
 *
 * @param value - Candidate string or untrusted payload value.
 * @returns Trimmed non-empty string, or `undefined` when blank or non-string.
 */
export function normalizeOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Extract a concise non-empty cancellation reason from an {@link AbortSignal} or caught error.
 *
 * @param signal - Cancellation signal inspected first when aborted.
 * @param fallbackReason - Default reason returned when neither signal nor error carries text.
 * @param fallbackError - Optional caught error inspected when `signal` is not aborted.
 * @returns Normalized non-empty reason text.
 */
export function extractAbortReason(
  signal: AbortSignal,
  fallbackReason: string,
  fallbackError?: unknown,
): string {
  const candidate = signal.aborted ? signal.reason : fallbackError
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim()
  }
  if (candidate instanceof Error && candidate.message.trim().length > 0) {
    return candidate.message.trim()
  }
  return fallbackReason
}

/**
 * Wait for all provided promises to settle up to `graceMs` without keeping the event loop alive.
 *
 * @param promises - In-flight promises to drain.
 * @param graceMs - Maximum milliseconds to wait before resolving.
 */
export function waitWithGraceTimeout(
  promises: readonly Promise<unknown>[],
  graceMs: number,
): Promise<void> {
  if (promises.length === 0) return Promise.resolve()
  let timerId: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<void>((resolve) => {
    timerId = setTimeout(resolve, graceMs)
    timerId.unref?.()
  })
  return Promise.race([Promise.allSettled(promises).then(() => undefined), timeoutPromise]).finally(
    () => {
      if (timerId !== undefined) clearTimeout(timerId)
    },
  )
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
