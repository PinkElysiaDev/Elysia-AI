import { randomUUID } from 'node:crypto'
import {
  CacheInvalidationEntity,
  type DatabaseService,
  hasBitFlag,
  type PermissionPoliciesTable,
  PolicyEffect,
  PolicySubjectType,
  ScopeType,
  UserFlag,
} from '@elysia-ai/database'
import {
  type Awaitable,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type IdentityUsersMergedEvent,
  type PermissionLevelConfig,
  type PermissionTierAlias,
  Service,
} from '@elysia-ai/kernel'
import { validateScopedTarget } from '../shared/scope-id.ts'
import { expandCapabilitiesSafely } from './cycle.ts'

const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const IDENTITY_SERVICE_KEY = 'identity' as const
const PERMISSIONS_LOGGER_SCOPE = 'permissions'
const PERMISSIONS_EFFECT_LABEL = 'permissions:lifecycle'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const WILDCARD_KEY = '*'
const DEFAULT_POLICY_PRIORITY = 100
const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 200
const DEFAULT_CACHE_SHARD_COUNT = 16
const DEFAULT_CACHE_MAX_SIZE = 4096
const DEFAULT_CACHE_TTL_MS = 30_000
const FNV_OFFSET_BASIS = 2166136261
const FNV_PRIME = 16777619
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500

/** Re-exported subject types targeted by `permission_policies` rows. */
export { PolicyEffect, PolicySubjectType }

/** Four hierarchical scope types supported by `permission_policies`. */
export const PolicyScopeType = ScopeType

/** Union of valid {@link PolicyScopeType} values (`global`, `platform`, `guild`, `channel`). */
export type PolicyScopeType = ScopeType

/** Canonical error codes emitted by `@elysia-ai/runtime` permissions engine. */
export const PermissionErrorCode = {
  DENIED: 'PERM_DENIED',
  CAPABILITY_UNKNOWN: 'PERM_CAPABILITY_UNKNOWN',
  CAPABILITY_CYCLE: 'PERM_CAPABILITY_CYCLE',
} as const

/** Union of all canonical {@link PermissionErrorCode} string values. */
export type PermissionErrorCode = (typeof PermissionErrorCode)[keyof typeof PermissionErrorCode]

/** Semantic default role tiers declared by plugins (zero magic level numbers). */
export const DefaultTier = {
  GUEST: 'guest',
  MEMBER: 'member',
  MODERATOR: 'moderator',
  ADMIN: 'admin',
  OWNER: 'owner',
  DENY: 'deny',
} as const

/** Union of all valid {@link DefaultTier} string values. */
export type DefaultTier = (typeof DefaultTier)[keyof typeof DefaultTier]

const SEMANTIC_TIER_ORDER: readonly PermissionTierAlias[] = [
  DefaultTier.GUEST,
  DefaultTier.MEMBER,
  DefaultTier.MODERATOR,
  DefaultTier.ADMIN,
  DefaultTier.OWNER,
]

const SCOPE_SPECIFICITY_RANK: Readonly<Record<PolicyScopeType, number>> = {
  [PolicyScopeType.GLOBAL]: 1,
  [PolicyScopeType.PLATFORM]: 2,
  [PolicyScopeType.GUILD]: 3,
  [PolicyScopeType.CHANNEL]: 4,
}

/** Definition of a single sparse level in `runtime.permissionLevels`. */
export type PermissionLevelDef = PermissionLevelConfig

/** Capability metadata registered by plugins via {@link PermissionService.registerCapability}. */
export interface CapabilitySpec {
  readonly id: string
  readonly description: string
  readonly defaultTier: DefaultTier
  /** Parent capability group IDs whose policies also govern this capability. */
  readonly inherits?: readonly string[]
}

/** Hierarchical evaluation scope passed to `check`, `checkAll`, and `explain`. */
export interface PermissionScope {
  readonly platform?: string
  readonly guildId?: string | null
  readonly channelId?: string | null
}

/** Structural principal projection accepted by {@link PermissionService} (satisfied by `Principal`). */
export interface PermissionPrincipal {
  readonly userId: string | null
  readonly level: number
  readonly levelId: string
  readonly flags: number
  readonly roles: readonly string[]
}

/** Materialized policy row stored in `permission_policies`. */
export interface PermissionPolicyRecord {
  readonly id: string
  readonly subjectType: PolicySubjectType
  readonly subjectId: string
  readonly scopeType: PolicyScopeType
  readonly scopeId: string
  readonly capability: string
  readonly effect: PolicyEffect
  readonly priority: number
  readonly reason: string
  readonly createdAt: number
}

/** Machine-readable authorization verdict code emitted by {@link PermissionService.explain}. */
export type PermissionDecisionCode =
  | 'EXPLICIT_DENY'
  | 'EXPLICIT_ALLOW'
  | 'LEVEL_DEFAULT_ALLOW'
  | 'LEVEL_INSUFFICIENT'
  | 'DEFAULT_TIER_DENY'
  | 'USER_BLOCKED'
  | 'UNKNOWN_CAPABILITY'
  | 'CYCLE_DETECTED_FAIL_CLOSED'

/** Detailed, human-readable authorization decision chain returned by {@link PermissionService.explain}. */
export interface PermissionExplainResult {
  readonly allowed: boolean
  readonly code: PermissionDecisionCode
  readonly capability: string
  readonly evaluatedClosure: readonly string[]
  readonly principalSummary: {
    readonly userId: string | null
    readonly level: number
    readonly levelId: string
  }
  readonly matchedPolicies: readonly PermissionPolicyRecord[]
  readonly winningPolicy: PermissionPolicyRecord | null
  readonly summary: string
}

/** Input payload for {@link PermissionService.grant} and {@link PermissionService.deny}. */
export interface PolicyMutationInput {
  readonly subjectType: PolicySubjectType
  readonly subjectId: string
  readonly scopeType: PolicyScopeType
  readonly scopeId: string
  readonly capability: string
  readonly priority?: number
  readonly reason?: string
}

/** Cursor-paginated query accepted by {@link PermissionService.listPolicies}. */
export interface ListPoliciesQuery {
  readonly subjectType?: PolicySubjectType
  readonly subjectId?: string
  readonly capability?: string
  readonly cursor?: string
  readonly limit?: number
}

/** Paginated result returned by {@link PermissionService.listPolicies}. */
export interface PermissionPolicyPage {
  readonly items: readonly PermissionPolicyRecord[]
  readonly nextCursor: string | null
}

/** Configuration overrides accepted by {@link PermissionServiceImpl}. */
export interface PermissionServiceOptions {
  /** Number of independent LRU cache shards (defaults to `16`). */
  readonly cacheShardCount?: number
  /** Total LRU cache entry capacity across all shards (defaults to `4096`). */
  readonly cacheMaxSize?: number
  /** Cache entry TTL in milliseconds (defaults to `30000`). */
  readonly cacheTtlMs?: number
  /** Optional custom capability parent resolver (for specialized graph integrations/tests). */
  readonly getCapabilityParents?: (capability: string) => readonly string[]
}

/** Authoritative contract for the `ctx.permissions` two-layer dynamic authorization service. */
export interface PermissionService extends Service {
  /** Register a semantic capability point (validates acyclicity; unregisters on dispose). */
  registerCapability(spec: CapabilitySpec): Disposable
  /** Return a readonly snapshot of all currently registered capability specifications. */
  listCapabilities(): readonly CapabilitySpec[]
  /** Evaluate whether `principal` is authorized for `capability` under `scope`. */
  check(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<boolean>
  /** Evaluate whether `principal` holds every capability in `capabilities`. */
  checkAll(
    principal: PermissionPrincipal,
    capabilities: readonly string[],
    scope?: PermissionScope,
  ): Promise<boolean>
  /** Return the complete deterministic decision chain for diagnostics and Dry-Run views. */
  explain(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<PermissionExplainResult>
  /** Persist an explicit `allow` policy in `permission_policies` and invalidate cache. */
  grant(input: PolicyMutationInput): Promise<PermissionPolicyRecord>
  /** Persist an explicit `deny` policy in `permission_policies` and invalidate cache. */
  deny(input: PolicyMutationInput): Promise<PermissionPolicyRecord>
  /** Revoke a single policy by ID and invalidate cache. */
  revoke(policyId: string): Promise<boolean>
  /** Revoke every user-subject policy belonging to `userId` and invalidate cache. */
  revokeAllForUser(userId: string): Promise<number>
  /**
   * Rebind every user-subject policy owned by `fromUserId` to `toUserId` and invalidate cache.
   *
   * Optionally accepts an ambient database transaction executor (`trx`) so identity merge
   * transactions remain atomic while honoring `permission_policies` single-writer ownership.
   */
  rebindUserPolicies(
    fromUserId: string,
    toUserId: string,
    trx?: DatabaseService['kysely'],
  ): Promise<number>
  /** Query `permission_policies` with optional subject/capability filters and cursor pagination. */
  listPolicies(query?: ListPoliciesQuery): Promise<PermissionPolicyPage>
  /** Return a readonly snapshot of the active L0 `runtime.permissionLevels` table. */
  listLevels(): readonly PermissionLevelDef[]
}

interface IdentityLifecycleHooks {
  onUserRemoved?(listener: (userId: string) => Awaitable<void>): Disposable
  onUsersMerged?(
    listener: (event: IdentityUsersMergedEvent) => Awaitable<void>,
    listenerName?: string,
  ): Disposable
}

interface CachedDecisionEntry {
  readonly result: PermissionExplainResult
  readonly expiresAt: number
}

interface ScopeCandidate {
  readonly scopeType: PolicyScopeType
  readonly scopeId: string
}

interface SubjectCandidate {
  readonly subjectType: PolicySubjectType
  readonly subjectId: string
}

type PermissionPolicyDbRow = {
  readonly id: string
  readonly subject_type: PermissionPoliciesTable['subject_type']
  readonly subject_id: string
  readonly scope_type: PermissionPoliciesTable['scope_type']
  readonly scope_id: string
  readonly capability: string
  readonly effect: PermissionPoliciesTable['effect']
  readonly priority: number
  readonly reason: string
  readonly created_at: number
}

function resolvePositiveFiniteInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

class ShardedLruCache<TValue> {
  readonly #shards: readonly Map<string, { readonly value: TValue; readonly expiresAt: number }>[]
  readonly #maxPerShard: number
  readonly #ttlMs: number

  constructor(shardCount: number, maxTotalEntries: number, ttlMs: number) {
    const safeShards = resolvePositiveFiniteInt(shardCount, DEFAULT_CACHE_SHARD_COUNT)
    const safeMaxTotal = resolvePositiveFiniteInt(maxTotalEntries, DEFAULT_CACHE_MAX_SIZE)
    this.#shards = Array.from({ length: safeShards }, () => new Map())
    this.#maxPerShard = Math.max(1, Math.ceil(safeMaxTotal / safeShards))
    this.#ttlMs = resolvePositiveFiniteInt(ttlMs, DEFAULT_CACHE_TTL_MS)
  }

  get(key: string, now: number): TValue | undefined {
    const shard = this.#selectShard(key)
    const entry = shard.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now) {
      shard.delete(key)
      return undefined
    }
    // Refresh recency in Map iteration order for true LRU eviction.
    shard.delete(key)
    shard.set(key, entry)
    return entry.value
  }

  set(key: string, value: TValue, now: number): void {
    const shard = this.#selectShard(key)
    if (shard.has(key)) {
      shard.delete(key)
    } else if (shard.size >= this.#maxPerShard) {
      const oldestKey = shard.keys().next().value
      if (oldestKey !== undefined) shard.delete(oldestKey)
    }
    shard.set(key, { value, expiresAt: now + this.#ttlMs })
  }

  clear(): void {
    for (const shard of this.#shards) {
      shard.clear()
    }
  }

  #selectShard(key: string): Map<string, { readonly value: TValue; readonly expiresAt: number }> {
    let hash = FNV_OFFSET_BASIS
    for (let i = 0; i < key.length; i += 1) {
      hash ^= key.charCodeAt(i)
      hash = Math.imul(hash, FNV_PRIME)
    }
    const index = (hash >>> 0) % this.#shards.length
    return this.#shards[index] as Map<
      string,
      { readonly value: TValue; readonly expiresAt: number }
    >
  }
}

/**
 * Resolve the minimum numeric rank required for a semantic {@link DefaultTier} against
 * the sparse L0 `runtime.permissionLevels` table using Fail-Closed upward rounding.
 *
 * When a tier (e.g. `moderator`) is absent from `levels`, resolves upward to the nearest
 * higher defined tier (e.g. `admin`) rather than relaxing permissions downward.
 *
 * @param defaultTier - Semantic default tier declared by a capability.
 * @param levels - Active sparse `runtime.permissionLevels` definitions.
 * @returns Minimum required numeric rank, or `null` when Fail-Closed denial applies.
 */
export function resolveDefaultTierRank(
  defaultTier: DefaultTier,
  levels: readonly PermissionLevelDef[],
): number | null {
  if (defaultTier === DefaultTier.DENY) return null
  const activeLevels = levels.filter((lvl) => lvl.rank > 0).sort((a, b) => a.rank - b.rank)
  const startTierIdx = SEMANTIC_TIER_ORDER.indexOf(defaultTier)
  if (startTierIdx < 0) return null

  for (let idx = startTierIdx; idx < SEMANTIC_TIER_ORDER.length; idx += 1) {
    const candidateTier = SEMANTIC_TIER_ORDER[idx]
    const matched = activeLevels.find(
      (lvl) => lvl.tierAlias === candidateTier || lvl.id === candidateTier,
    )
    if (matched !== undefined) return matched.rank
  }
  return null
}

function buildScopeCandidates(scope?: PermissionScope): readonly ScopeCandidate[] {
  const candidates: ScopeCandidate[] = [
    { scopeType: PolicyScopeType.GLOBAL, scopeId: WILDCARD_KEY },
  ]
  const platform = scope?.platform
  if (typeof platform !== 'string' || platform.length === 0) return candidates

  candidates.push({ scopeType: PolicyScopeType.PLATFORM, scopeId: platform })
  if (typeof scope?.guildId === 'string' && scope.guildId.length > 0) {
    candidates.push({ scopeType: PolicyScopeType.GUILD, scopeId: `${platform}:${scope.guildId}` })
  }
  if (typeof scope?.channelId === 'string' && scope.channelId.length > 0) {
    candidates.push({
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: `${platform}:${scope.channelId}`,
    })
  }
  return candidates
}

function buildSubjectCandidates(principal: PermissionPrincipal): readonly SubjectCandidate[] {
  const candidates: SubjectCandidate[] = [
    { subjectType: PolicySubjectType.EVERYONE, subjectId: WILDCARD_KEY },
  ]
  if (principal.userId !== null && principal.userId.length > 0) {
    candidates.push({ subjectType: PolicySubjectType.USER, subjectId: principal.userId })
  }
  if (principal.levelId.length > 0) {
    candidates.push({ subjectType: PolicySubjectType.LEVEL, subjectId: principal.levelId })
  }
  for (const role of principal.roles) {
    if (role.length > 0) {
      candidates.push({ subjectType: PolicySubjectType.ROLE, subjectId: role })
    }
  }
  return candidates
}

function mapPolicyRow(row: PermissionPolicyDbRow): PermissionPolicyRecord {
  return Object.freeze({
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    capability: row.capability,
    effect: row.effect,
    priority: row.priority,
    reason: row.reason,
    createdAt: row.created_at,
  })
}

function comparePolicyPrecedence(
  left: PermissionPolicyRecord,
  right: PermissionPolicyRecord,
): number {
  const scopeDiff = SCOPE_SPECIFICITY_RANK[right.scopeType] - SCOPE_SPECIFICITY_RANK[left.scopeType]
  if (scopeDiff !== 0) return scopeDiff
  const priorityDiff = right.priority - left.priority
  if (priorityDiff !== 0) return priorityDiff
  return right.createdAt - left.createdAt
}

function buildExplainPayload(
  principal: PermissionPrincipal,
  capability: string,
  closure: readonly string[],
  matchedPolicies: readonly PermissionPolicyRecord[],
  winningPolicy: PermissionPolicyRecord | null,
  allowed: boolean,
  code: PermissionDecisionCode,
  summary: string,
): PermissionExplainResult {
  return Object.freeze({
    allowed,
    code,
    capability,
    evaluatedClosure: Object.freeze([...closure]),
    principalSummary: Object.freeze({
      userId: principal.userId,
      level: principal.level,
      levelId: principal.levelId,
    }),
    matchedPolicies: Object.freeze([...matchedPolicies]),
    winningPolicy,
    summary,
  })
}

function isPrincipalBlocked(principal: PermissionPrincipal): boolean {
  return (
    !Number.isSafeInteger(principal.flags) ||
    hasBitFlag(principal.flags, UserFlag.BANNED) ||
    !Number.isFinite(principal.level) ||
    principal.level <= 0
  )
}

function assertValidPolicyInput(input: PolicyMutationInput): void {
  const scopeError = validateScopedTarget(input.scopeType, input.scopeId)
  if (scopeError !== null) {
    throw new ElysiaError({
      code: PermissionErrorCode.CAPABILITY_UNKNOWN,
      domain: ErrorDomain.PERM,
      message: scopeError,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { scopeType: input.scopeType, scopeId: input.scopeId },
    })
  }
  if (input.subjectType === PolicySubjectType.EVERYONE && input.subjectId !== WILDCARD_KEY) {
    throw new ElysiaError({
      code: PermissionErrorCode.CAPABILITY_UNKNOWN,
      domain: ErrorDomain.PERM,
      message: 'Everyone permission policies must use subjectId "*"',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  if (input.capability.trim().length === 0) {
    throw new ElysiaError({
      code: PermissionErrorCode.CAPABILITY_UNKNOWN,
      domain: ErrorDomain.PERM,
      message: 'Permission policy capability must be non-empty',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  if (input.priority !== undefined && !Number.isInteger(input.priority)) {
    throw new ElysiaError({
      code: PermissionErrorCode.CAPABILITY_UNKNOWN,
      domain: ErrorDomain.PERM,
      message: `Permission policy priority must be a finite integer, received ${String(input.priority)}`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
}

function isSameCapabilityDefinition(existing: CapabilitySpec, incoming: CapabilitySpec): boolean {
  if (existing.defaultTier !== incoming.defaultTier) return false
  const existingParents = existing.inherits ?? []
  const incomingParents = incoming.inherits ?? []
  if (existingParents.length !== incomingParents.length) return false
  return existingParents.every((parent, index) => parent === incomingParents[index])
}

/**
 * Core L2 two-layer dynamic permission service (`ctx.permissions`), sole writer of
 * `permission_policies`.
 *
 * Layer 1 hot-reads sparse `runtime.permissionLevels` with Fail-Closed upward rounding.
 * Layer 2 evaluates `permission_policies` where **explicit `deny` unconditionally vetoes
 * `allow` regardless of `priority`**, capability cycles strictly Fail-Closed (`false`),
 * and evaluations are cached in a sharded LRU invalidated in O(1) via `policyVersion`.
 */
export class PermissionServiceImpl extends Service implements PermissionService {
  /** Authoritative Cordis service key registered on `ctx.permissions`. */
  static readonly provide = PERMISSIONS_SERVICE_KEY
  /** Strong dependencies ensuring `ctx.config` and `ctx.db` are active before init. */
  static readonly inject = ['config', 'db'] as const

  private readonly capabilities = new Map<string, CapabilitySpec>()
  private readonly decisionCache: ShardedLruCache<CachedDecisionEntry['result']>
  private readonly customParentsResolver: ((capability: string) => readonly string[]) | undefined
  private policyVersion = 1
  private unsubscribeIdentityRemoval: Disposable | null = null
  private unsubscribeIdentityMerge: Disposable | null = null

  /**
   * Construct a {@link PermissionServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context providing `config` and `db`.
   * @param options - Optional cache sizing and custom parent graph resolver.
   */
  constructor(ctx: Context, options?: PermissionServiceOptions) {
    super(ctx, PermissionServiceImpl.provide)
    this.decisionCache = new ShardedLruCache(
      options?.cacheShardCount ?? DEFAULT_CACHE_SHARD_COUNT,
      options?.cacheMaxSize ?? DEFAULT_CACHE_MAX_SIZE,
      options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    )
    this.customParentsResolver = options?.getCapabilityParents
  }

  /**
   * Wire L0 config invalidation, DB invalidation bus, and `ctx.identity.onUserRemoved` cleanup.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(() => {
      const unsubConfig = this.ctx.on(CONFIG_RECONCILED_EVENT, () => {
        this.invalidateCache()
      })
      const unsubBus = this.ctx.db.invalidation.subscribe((message) => {
        if (
          message.entity === CacheInvalidationEntity.PERMISSION_POLICIES ||
          message.entity === CacheInvalidationEntity.CONFIG
        ) {
          this.invalidateCache()
        }
      })
      this.tryAttachIdentityHook()
      const unsubService = this.ctx.on(INTERNAL_SERVICE_EVENT, (name) => {
        if (name === IDENTITY_SERVICE_KEY) {
          this.tryAttachIdentityHook()
        }
      })

      return () => {
        unsubConfig()
        unsubBus()
        unsubService()
        this.unsubscribeIdentityRemoval?.()
        this.unsubscribeIdentityRemoval = null
        this.unsubscribeIdentityMerge?.()
        this.unsubscribeIdentityMerge = null
        this.decisionCache.clear()
        this.capabilities.clear()
      }
    }, PERMISSIONS_EFFECT_LABEL)
    await this.warnOnLegacyUnqualifiedPolicies()
  }

  /** @inheritdoc */
  registerCapability(spec: CapabilitySpec): Disposable {
    const normalized: CapabilitySpec = Object.freeze({
      id: spec.id,
      description: spec.description,
      defaultTier: spec.defaultTier,
      inherits: spec.inherits !== undefined ? Object.freeze([...spec.inherits]) : undefined,
    })

    const disposeEffect = this.ctx.effect(() => {
      const previous = this.capabilities.get(normalized.id)
      if (previous !== undefined && !isSameCapabilityDefinition(previous, normalized)) {
        this.ctx.logger(PERMISSIONS_LOGGER_SCOPE).warn(
          {
            capabilityId: normalized.id,
            previousTier: previous.defaultTier,
            nextTier: normalized.defaultTier,
            previousInherits: previous.inherits ?? [],
            nextInherits: normalized.inherits ?? [],
          },
          `capability "${normalized.id}" overwritten with conflicting tier or inheritance`,
        )
      }
      this.capabilities.set(normalized.id, normalized)

      const expansion = expandCapabilitiesSafely(normalized.id, (cap) => this.resolveParents(cap))
      if (!expansion.ok) {
        if (previous !== undefined) this.capabilities.set(normalized.id, previous)
        else this.capabilities.delete(normalized.id)
        throw new ElysiaError({
          code: PermissionErrorCode.CAPABILITY_CYCLE,
          domain: ErrorDomain.PERM,
          message: `Capability inheritance cycle detected at "${expansion.cycleAt}": ${expansion.cyclePath.join(' -> ')}`,
          httpStatus: HTTP_STATUS_INTERNAL_ERROR,
          details: { cycleAt: expansion.cycleAt, cyclePath: expansion.cyclePath },
        })
      }

      this.invalidateCache()
      return () => {
        if (this.capabilities.get(normalized.id) === normalized) {
          this.capabilities.delete(normalized.id)
          this.invalidateCache()
        }
      }
    }, `permissions:capability:${normalized.id}`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  listCapabilities(): readonly CapabilitySpec[] {
    return Object.freeze([...this.capabilities.values()])
  }

  /** @inheritdoc */
  async check(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<boolean> {
    const verdict = await this.explain(principal, capability, scope)
    return verdict.allowed
  }

  /** @inheritdoc */
  async checkAll(
    principal: PermissionPrincipal,
    capabilities: readonly string[],
    scope?: PermissionScope,
  ): Promise<boolean> {
    for (const capability of capabilities) {
      if (!(await this.check(principal, capability, scope))) {
        return false
      }
    }
    return true
  }

  /** @inheritdoc */
  async explain(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<PermissionExplainResult> {
    const cacheKey = this.buildCacheKey(principal, capability, scope)
    const now = Date.now()
    const cached = this.decisionCache.get(cacheKey, now)
    if (cached !== undefined) return cached

    const evaluated = await this.evaluateFresh(principal, capability, scope)
    this.decisionCache.set(cacheKey, evaluated, now)
    return evaluated
  }

  /** @inheritdoc */
  async grant(input: PolicyMutationInput): Promise<PermissionPolicyRecord> {
    return this.insertPolicy(input, PolicyEffect.ALLOW)
  }

  /** @inheritdoc */
  async deny(input: PolicyMutationInput): Promise<PermissionPolicyRecord> {
    return this.insertPolicy(input, PolicyEffect.DENY)
  }

  /** @inheritdoc */
  async revoke(policyId: string): Promise<boolean> {
    const deleted = await this.ctx.db.transaction(async (trx) => {
      return trx.deleteFrom('permission_policies').where('id', '=', policyId).executeTakeFirst()
    })
    if (Number(deleted.numDeletedRows) === 0) return false
    this.invalidateCache()
    await this.publishPolicyInvalidation(policyId)
    return true
  }

  /** @inheritdoc */
  async revokeAllForUser(userId: string): Promise<number> {
    const deleted = await this.ctx.db.transaction(async (trx) => {
      return trx
        .deleteFrom('permission_policies')
        .where('subject_type', '=', PolicySubjectType.USER)
        .where('subject_id', '=', userId)
        .executeTakeFirst()
    })
    const removedCount = Number(deleted.numDeletedRows)
    if (removedCount > 0) {
      this.invalidateCache()
      await this.publishPolicyInvalidation(userId)
    }
    return removedCount
  }

  /** @inheritdoc */
  async rebindUserPolicies(
    fromUserId: string,
    toUserId: string,
    trx?: DatabaseService['kysely'],
  ): Promise<number> {
    if (fromUserId === toUserId) return 0
    const now = Date.now()
    const runUpdate = async (executor: DatabaseService['kysely']) =>
      executor
        .updateTable('permission_policies')
        .set({ subject_id: toUserId, updated_at: now })
        .where('subject_type', '=', PolicySubjectType.USER)
        .where('subject_id', '=', fromUserId)
        .executeTakeFirst()

    const updated =
      trx !== undefined
        ? await runUpdate(trx)
        : await this.ctx.db.transaction(async (tx) => runUpdate(tx))
    const reboundCount = Number(updated.numUpdatedRows)
    if (reboundCount > 0) {
      this.invalidateCache()
      if (trx === undefined) {
        await this.publishPolicyInvalidation(toUserId)
      }
    }
    return reboundCount
  }

  /** @inheritdoc */
  async listPolicies(query?: ListPoliciesQuery): Promise<PermissionPolicyPage> {
    const rawLimit = resolvePositiveFiniteInt(query?.limit, DEFAULT_PAGE_LIMIT)
    const limit = Math.min(rawLimit, MAX_PAGE_LIMIT)
    let builder = this.ctx.db.kysely.selectFrom('permission_policies').selectAll()
    if (query?.subjectType !== undefined) {
      builder = builder.where('subject_type', '=', query.subjectType)
    }
    if (query?.subjectId !== undefined) {
      builder = builder.where('subject_id', '=', query.subjectId)
    }
    if (query?.capability !== undefined) {
      builder = builder.where('capability', '=', query.capability)
    }
    if (query?.cursor !== undefined) {
      builder = builder.where('id', '>', query.cursor)
    }
    const rows = await builder
      .orderBy('id', 'asc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    const lastRow = slice[slice.length - 1]
    return Object.freeze({
      items: Object.freeze(slice.map(mapPolicyRow)),
      nextCursor: hasMore && lastRow !== undefined ? lastRow.id : null,
    })
  }

  /** @inheritdoc */
  listLevels(): readonly PermissionLevelDef[] {
    const configured = this.ctx.config.getSnapshot().data.runtime.permissionLevels
    return Object.freeze([...configured].sort((a, b) => a.rank - b.rank))
  }

  private async evaluateFresh(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<PermissionExplainResult> {
    if (isPrincipalBlocked(principal)) {
      return buildExplainPayload(
        principal,
        capability,
        [],
        [],
        null,
        false,
        'USER_BLOCKED',
        'Principal is banned or has an invalid/non-positive level',
      )
    }

    const expansion = expandCapabilitiesSafely(capability, (cap) => this.resolveParents(cap))
    if (!expansion.ok) {
      this.ctx
        .logger(PERMISSIONS_LOGGER_SCOPE)
        .error(
          { capability, cycleAt: expansion.cycleAt, cyclePath: expansion.cyclePath },
          'capability inheritance cycle detected during authorization; failing closed',
        )
      return buildExplainPayload(
        principal,
        capability,
        [],
        [],
        null,
        false,
        'CYCLE_DETECTED_FAIL_CLOSED',
        `Capability inheritance cycle detected at "${expansion.cycleAt}"; access denied fail-closed`,
      )
    }

    const closureList = [...expansion.closure]
    const matchedPolicies = await this.queryMatchingPolicies(principal, closureList, scope)
    const explicitVerdict = this.decideExplicitPolicies(
      principal,
      capability,
      closureList,
      matchedPolicies,
    )
    if (explicitVerdict !== null) return explicitVerdict

    return this.decideFallbackLevel(principal, capability, closureList)
  }

  private decideExplicitPolicies(
    principal: PermissionPrincipal,
    capability: string,
    closureList: readonly string[],
    matchedPolicies: readonly PermissionPolicyRecord[],
  ): PermissionExplainResult | null {
    const topPolicy = matchedPolicies[0]
    if (topPolicy === undefined) return null

    // Security iron rule: any explicit deny unconditionally vetoes allow regardless of priority.
    const denyPolicy = matchedPolicies.find((policy) => policy.effect === PolicyEffect.DENY)
    if (denyPolicy !== undefined) {
      return buildExplainPayload(
        principal,
        capability,
        closureList,
        matchedPolicies,
        denyPolicy,
        false,
        'EXPLICIT_DENY',
        `Denied by explicit policy "${denyPolicy.id}" (${denyPolicy.scopeType}:${denyPolicy.scopeId})`,
      )
    }

    return buildExplainPayload(
      principal,
      capability,
      closureList,
      matchedPolicies,
      topPolicy,
      true,
      'EXPLICIT_ALLOW',
      `Allowed by explicit policy "${topPolicy.id}" (${topPolicy.scopeType}:${topPolicy.scopeId})`,
    )
  }

  private decideFallbackLevel(
    principal: PermissionPrincipal,
    capability: string,
    closureList: readonly string[],
  ): PermissionExplainResult {
    const finish = (
      allowed: boolean,
      code: PermissionDecisionCode,
      summary: string,
    ): PermissionExplainResult =>
      buildExplainPayload(principal, capability, closureList, [], null, allowed, code, summary)

    const spec = this.capabilities.get(capability)
    if (spec === undefined) {
      return finish(
        false,
        'UNKNOWN_CAPABILITY',
        `Capability "${capability}" is unregistered and has no matching policy (fail-closed)`,
      )
    }
    if (spec.defaultTier === DefaultTier.DENY) {
      return finish(
        false,
        'DEFAULT_TIER_DENY',
        `Capability "${capability}" requires explicit grant (defaultTier = "deny")`,
      )
    }

    const requiredRank = resolveDefaultTierRank(spec.defaultTier, this.listLevels())
    if (requiredRank === null || principal.level < requiredRank) {
      return finish(
        false,
        'LEVEL_INSUFFICIENT',
        `Principal level ${String(principal.level)} does not meet tier "${spec.defaultTier}" (required rank: ${String(requiredRank ?? 'none')})`,
      )
    }
    return finish(
      true,
      'LEVEL_DEFAULT_ALLOW',
      `Principal level ${String(principal.level)} meets tier "${spec.defaultTier}" (rank >= ${String(requiredRank)})`,
    )
  }

  private async queryMatchingPolicies(
    principal: PermissionPrincipal,
    closureList: readonly string[],
    scope?: PermissionScope,
  ): Promise<readonly PermissionPolicyRecord[]> {
    const capabilityTargets = [...closureList, WILDCARD_KEY]
    const subjectCandidates = buildSubjectCandidates(principal)
    const scopeCandidates = buildScopeCandidates(scope)
    const subjectKeySet = new Set(
      subjectCandidates.map((item) => `${item.subjectType}:${item.subjectId}`),
    )
    const scopeKeySet = new Set(scopeCandidates.map((item) => `${item.scopeType}:${item.scopeId}`))

    const rows = await this.ctx.db.kysely
      .selectFrom('permission_policies')
      .selectAll()
      .where('capability', 'in', capabilityTargets)
      .execute()

    const matched: PermissionPolicyRecord[] = []
    for (const row of rows) {
      if (
        subjectKeySet.has(`${row.subject_type}:${row.subject_id}`) &&
        scopeKeySet.has(`${row.scope_type}:${row.scope_id}`)
      ) {
        matched.push(mapPolicyRow(row))
      }
    }
    matched.sort(comparePolicyPrecedence)
    return matched
  }

  private async insertPolicy(
    input: PolicyMutationInput,
    effect: PolicyEffect,
  ): Promise<PermissionPolicyRecord> {
    assertValidPolicyInput(input)
    const record: PermissionPolicyRecord = Object.freeze({
      id: randomUUID(),
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      capability: input.capability,
      effect,
      priority: input.priority ?? DEFAULT_POLICY_PRIORITY,
      reason: input.reason ?? '',
      createdAt: Date.now(),
    })

    await this.ctx.db.transaction(async (trx) => {
      await trx
        .insertInto('permission_policies')
        .values({
          id: record.id,
          subject_type: record.subjectType,
          subject_id: record.subjectId,
          scope_type: record.scopeType,
          scope_id: record.scopeId,
          capability: record.capability,
          effect: record.effect,
          priority: record.priority,
          reason: record.reason,
          created_at: record.createdAt,
          updated_at: record.createdAt,
        })
        .execute()
    })

    this.invalidateCache()
    await this.publishPolicyInvalidation(record.capability)
    return record
  }

  private resolveParents(capability: string): readonly string[] {
    if (this.customParentsResolver !== undefined) {
      return this.customParentsResolver(capability)
    }
    return this.capabilities.get(capability)?.inherits ?? []
  }

  private buildCacheKey(
    principal: PermissionPrincipal,
    capability: string,
    scope?: PermissionScope,
  ): string {
    const encodedRoles = principal.roles.map(encodeURIComponent).join(',')
    const parts = [
      String(this.policyVersion),
      encodeURIComponent(principal.userId ?? ''),
      String(principal.level),
      encodeURIComponent(principal.levelId),
      String(principal.flags),
      encodedRoles,
      encodeURIComponent(scope?.platform ?? ''),
      encodeURIComponent(scope?.guildId ?? ''),
      encodeURIComponent(scope?.channelId ?? ''),
      encodeURIComponent(capability),
    ]
    return parts.join('|')
  }

  private invalidateCache(): void {
    this.policyVersion += 1
    this.decisionCache.clear()
  }

  private tryAttachIdentityHook(): void {
    const identity = this.ctx.get(IDENTITY_SERVICE_KEY, true) as IdentityLifecycleHooks | undefined
    if (identity === undefined) return
    if (typeof identity.onUserRemoved === 'function') {
      this.unsubscribeIdentityRemoval?.()
      this.unsubscribeIdentityRemoval = identity.onUserRemoved(async (userId) => {
        await this.revokeAllForUser(userId)
      })
    }
    if (typeof identity.onUsersMerged === 'function') {
      this.unsubscribeIdentityMerge?.()
      this.unsubscribeIdentityMerge = identity.onUsersMerged(async (event) => {
        for (const pair of event.mergedPairs) {
          await this.rebindUserPolicies(pair.fromUserId, pair.toUserId)
        }
      }, PERMISSIONS_SERVICE_KEY)
    }
  }

  private async publishPolicyInvalidation(key: string): Promise<void> {
    await this.ctx.db.invalidation.publish({
      entity: CacheInvalidationEntity.PERMISSION_POLICIES,
      key,
      originId: this.ctx.db.invalidation.originId,
      timestamp: Date.now(),
    })
  }

  private async warnOnLegacyUnqualifiedPolicies(): Promise<void> {
    try {
      const rows = await this.ctx.db.kysely
        .selectFrom('permission_policies')
        .select(['id', 'scope_type', 'scope_id', 'capability'])
        .execute()
      for (const row of rows) {
        const scopeError = validateScopedTarget(row.scope_type, row.scope_id)
        if (scopeError !== null) {
          this.ctx.logger(PERMISSIONS_LOGGER_SCOPE).warn(
            {
              policyId: row.id,
              capability: row.capability,
              scopeType: row.scope_type,
              scopeId: row.scope_id,
              reason: scopeError,
            },
            'legacy permission_policies row uses non-conforming scope_id and will not match live events; update scope_id to <platform>:<id>',
          )
        }
      }
    } catch {
      // Non-fatal startup diagnostic scan; DB errors are surfaced by main queries.
    }
  }
}
