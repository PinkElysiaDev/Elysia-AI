import { ElysiaError, ErrorDomain, KernelErrorCode } from './errors.ts'

/** HTTP status code for invalid or monotonically widened scope operations. */
const HTTP_STATUS_BAD_REQUEST = 400

/**
 * Four hierarchical scope tiers in Elysia-AI (`deployment -> bot -> channel -> session`).
 *
 * Policies narrow monotonically downward while audit events bubble upward.
 */
export const ScopeLevel = {
  DEPLOYMENT: 'deployment',
  BOT: 'bot',
  CHANNEL: 'channel',
  SESSION: 'session',
} as const

/** Union of all valid {@link ScopeLevel} values. */
export type ScopeLevel = (typeof ScopeLevel)[keyof typeof ScopeLevel]

/**
 * Four-tier business scope coordinates attached to policies and audit events.
 */
export interface ScopePath {
  /** Level 0 deployment identifier (always required). */
  readonly deploymentId: string
  /** Level 1 bot instance identifier. */
  readonly botId?: string
  /** Level 2 channel, group, or DM conversation identifier. */
  readonly channelId?: string
  /** Level 3 Agent session or thread identifier. */
  readonly sessionId?: string
}

/**
 * Partial child scope coordinates accepted when narrowing an existing {@link ScopePath}.
 */
export type ScopePathExtension = Partial<Omit<ScopePath, 'deploymentId'>>

/**
 * Monotonic policy strictness decision used across the 4-tier scope hierarchy.
 */
export const ScopePolicyDecision = {
  ALLOW: 'allow',
  REQUIRE_APPROVAL: 'require_approval',
  DENY: 'deny',
} as const

/** Union of all valid {@link ScopePolicyDecision} values. */
export type ScopePolicyDecision = (typeof ScopePolicyDecision)[keyof typeof ScopePolicyDecision]

const POLICY_STRICTNESS_RANK: Readonly<Record<ScopePolicyDecision, number>> = {
  [ScopePolicyDecision.ALLOW]: 0,
  [ScopePolicyDecision.REQUIRE_APPROVAL]: 1,
  [ScopePolicyDecision.DENY]: 2,
}

function assertNonBlankSegment(value: string, fieldName: string): void {
  if (value.trim().length > 0) return
  throw new ElysiaError({
    code: KernelErrorCode.INVALID_SCOPE_PATH,
    domain: ErrorDomain.KERNEL,
    message: `ScopePath.${fieldName} must be a non-empty string`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
  })
}

function validateScopeHierarchy(scope: ScopePath): void {
  assertNonBlankSegment(scope.deploymentId, 'deploymentId')
  if (scope.botId !== undefined) assertNonBlankSegment(scope.botId, 'botId')
  if (scope.channelId !== undefined) {
    assertNonBlankSegment(scope.channelId, 'channelId')
    if (scope.botId === undefined) {
      throw new ElysiaError({
        code: KernelErrorCode.INVALID_SCOPE_PATH,
        domain: ErrorDomain.KERNEL,
        message: 'ScopePath.channelId requires botId to be present',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
  }
  if (scope.sessionId !== undefined) {
    assertNonBlankSegment(scope.sessionId, 'sessionId')
    if (scope.channelId === undefined) {
      throw new ElysiaError({
        code: KernelErrorCode.INVALID_SCOPE_PATH,
        domain: ErrorDomain.KERNEL,
        message: 'ScopePath.sessionId requires channelId to be present',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
  }
}

function mergeMonotonicSegment(
  parentValue: string | undefined,
  childValue: string | undefined,
  fieldName: string,
): string | undefined {
  if (childValue === undefined) return parentValue
  if (parentValue !== undefined && parentValue !== childValue) {
    throw new ElysiaError({
      code: KernelErrorCode.SCOPE_WIDENING_VIOLATION,
      domain: ErrorDomain.KERNEL,
      message: `Cannot override fixed ScopePath.${fieldName} ("${parentValue}") with "${childValue}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  return childValue
}

/**
 * Validate and freeze a four-tier {@link ScopePath}.
 *
 * Enforces non-blank segment values and contiguous ancestry (`botId` before
 * `channelId`, `channelId` before `sessionId`).
 *
 * @param scope - Candidate scope coordinates.
 * @returns Frozen, normalized {@link ScopePath}.
 * @throws {ElysiaError} With code `KERNEL_INVALID_SCOPE_PATH` when malformed.
 */
export function createScopePath(scope: ScopePath): ScopePath {
  validateScopeHierarchy(scope)
  const normalized: {
    deploymentId: string
    botId?: string
    channelId?: string
    sessionId?: string
  } = { deploymentId: scope.deploymentId }
  if (scope.botId !== undefined) normalized.botId = scope.botId
  if (scope.channelId !== undefined) normalized.channelId = scope.channelId
  if (scope.sessionId !== undefined) normalized.sessionId = scope.sessionId
  return Object.freeze(normalized)
}

/**
 * Determine the deepest populated tier of a {@link ScopePath}.
 *
 * @param scope - Validated scope coordinates.
 * @returns Deepest {@link ScopeLevel} present on `scope`.
 */
export function getScopeLevel(scope: ScopePath): ScopeLevel {
  if (scope.sessionId !== undefined) return ScopeLevel.SESSION
  if (scope.channelId !== undefined) return ScopeLevel.CHANNEL
  if (scope.botId !== undefined) return ScopeLevel.BOT
  return ScopeLevel.DEPLOYMENT
}

/**
 * Format a {@link ScopePath} as an ordered segment tuple for upward audit bubbling.
 *
 * @param scope - Validated scope coordinates.
 * @returns Ordered non-empty segments from deployment down to the deepest populated tier.
 */
export function formatScopeSegments(scope: ScopePath): readonly string[] {
  const segments: string[] = [scope.deploymentId]
  if (scope.botId !== undefined) segments.push(scope.botId)
  if (scope.channelId !== undefined) segments.push(scope.channelId)
  if (scope.sessionId !== undefined) segments.push(scope.sessionId)
  return Object.freeze(segments)
}

/**
 * Narrow a parent {@link ScopePath} monotonically into a deeper child scope.
 *
 * Existing ancestor segments cannot be overwritten with different IDs and
 * intermediate hierarchy levels cannot be skipped.
 *
 * @param parent - Existing ancestor scope path.
 * @param extension - Additional deeper scope coordinates to bind.
 * @returns Frozen narrowed child {@link ScopePath}.
 * @throws {ElysiaError} When attempting to rewrite a fixed ancestor or skip a tier.
 */
export function narrowScopePath(parent: ScopePath, extension: ScopePathExtension): ScopePath {
  const botId = mergeMonotonicSegment(parent.botId, extension.botId, 'botId')
  const channelId = mergeMonotonicSegment(parent.channelId, extension.channelId, 'channelId')
  const sessionId = mergeMonotonicSegment(parent.sessionId, extension.sessionId, 'sessionId')
  return createScopePath({
    deploymentId: parent.deploymentId,
    botId,
    channelId,
    sessionId,
  })
}

/**
 * Check whether `ancestor` covers `descendant` in the four-tier scope tree.
 *
 * Returns `true` when every segment fixed on `ancestor` matches the same
 * segment on `descendant` (including identical scopes).
 *
 * @param ancestor - Candidate outer scope.
 * @param descendant - Candidate inner or equal scope.
 * @returns `true` if `descendant` resides within `ancestor`.
 */
export function isScopeAncestor(ancestor: ScopePath, descendant: ScopePath): boolean {
  return (
    ancestor.deploymentId === descendant.deploymentId &&
    (ancestor.botId === undefined || ancestor.botId === descendant.botId) &&
    (ancestor.channelId === undefined || ancestor.channelId === descendant.channelId) &&
    (ancestor.sessionId === undefined || ancestor.sessionId === descendant.sessionId)
  )
}

/**
 * Combine parent and child policy decisions monotonically (`deny > require_approval > allow`).
 *
 * Guarantees that a lower tier can tighten a policy but can never relax an
 * ancestor restriction.
 *
 * @param parentDecision - Inherited decision from an outer scope.
 * @param childDecision - Local decision requested by an inner scope.
 * @returns The stricter of the two decisions.
 */
export function narrowPolicyDecision(
  parentDecision: ScopePolicyDecision,
  childDecision: ScopePolicyDecision,
): ScopePolicyDecision {
  return POLICY_STRICTNESS_RANK[childDecision] >= POLICY_STRICTNESS_RANK[parentDecision]
    ? childDecision
    : parentDecision
}

/**
 * Intersect allowed capability or tool sets monotonically across scope tiers.
 *
 * @param parentAllowed - Capabilities permitted by the ancestor scope.
 * @param childAllowed - Capabilities requested by the child scope.
 * @returns New read-only set containing only elements permitted by both tiers.
 */
export function narrowAllowedSet(
  parentAllowed: ReadonlySet<string>,
  childAllowed: ReadonlySet<string>,
): ReadonlySet<string> {
  const narrowed = new Set<string>()
  for (const item of childAllowed) {
    if (parentAllowed.has(item)) {
      narrowed.add(item)
    }
  }
  return narrowed
}

/**
 * Monotonically cap a numeric budget (for example max steps or max tokens) downward.
 *
 * @param parentLimit - Upper bound enforced by the ancestor scope.
 * @param childLimit - Limit configured by the child scope.
 * @returns Minimum of `parentLimit` and `childLimit`.
 */
export function narrowNumericLimit(parentLimit: number, childLimit: number): number {
  return Math.min(parentLimit, childLimit)
}
