import { createHash, randomUUID } from 'node:crypto'
import {
  CacheInvalidationEntity,
  createBitwiseToggleExpression,
  decodeJsonbColumn,
  encodeJsonbParameter,
  hasBitFlag,
  IdentityRebindFailureStatus,
  sql,
  UserFlag,
} from '@elysia-ai/database'
import {
  AsyncSerialMutex,
  type Awaitable,
  asUserId,
  type Context,
  collectEventCallbacks,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type IdentityUsersMergedEvent,
  isPlainRecord,
  type MergedUserPair,
  type PermissionLevelConfig,
  Service,
  SessionUserError,
  scrubInlineCredentials,
  type UserId,
} from '@elysia-ai/kernel'
import type { InboundMessageEvent } from '@elysia-ai/protocol'
import type { PermissionService } from '../permissions/service.ts'
import {
  type AcquiredBindCode,
  BindCodeErrorCode,
  BindCodeStore,
  type BindCodeTicket,
  type BindLockoutStatus,
  type ConsumedBindCode,
  DEFAULT_BIND_CODE_TTL_MS,
  resolvePositiveInteger,
} from './bind-code.ts'

const IDENTITY_SERVICE_KEY = 'identity' as const
const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const IDENTITY_LOGGER_SCOPE = 'identity'
const IDENTITY_EFFECT_LABEL = 'identity:lifecycle'
const IDENTITY_USERS_MERGED_EVENT = 'identity/users-merged' as const
const REBIND_FAILURE_ID_PREFIX = 'rebind:'
const MAX_REBIND_ERROR_LENGTH = 1_000
const PAIRS_FINGERPRINT_ALGORITHM = 'sha256'
const DIGEST_ENCODING_HEX = 'hex'
const PAIRS_FINGERPRINT_SEPARATOR = '\0'
const ACCOUNT_KEY_DELIMITER = ':'
const WILDCARD_INVALIDATION_KEY = '*'
const UNKNOWN_LISTENER_NAME = 'unknown'
const DEFAULT_LISTENER_NAME = 'anonymous'
const REPAIR_PLATFORM_NAME = 'repair'
const LEVEL_ID_BLOCKED = 'blocked'
const LEVEL_ID_MEMBER = 'member'
const LEVEL_ID_GUEST = 'guest'
const DEFAULT_MEMBER_RANK = 10
const DEFAULT_GUEST_RANK = 0
const DEFAULT_CACHE_MAX_SIZE = 10_000
const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_PROFILE_REFRESH_INTERVAL_MS = 3_600_000
const IDENTITY_SWEEP_INTERVAL_MS = 60_000
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409

/** Re-exported bind verification ticket and lockout status types. */
export type { BindCodeTicket, BindLockoutStatus }
/** Re-exported user bitmask flags stored in `users.flags`. */
export { UserFlag }

/** Canonical error codes raised by {@link IdentityServiceImpl}. */
export const IdentityErrorCode = {
  MERGE_CONFLICT: 'PERM_IDENTITY_MERGE_CONFLICT',
  BIND_CODE_INVALID: BindCodeErrorCode.INVALID,
  BIND_RATE_LIMITED: BindCodeErrorCode.RATE_LIMITED,
  BIND_DIRECT_ONLY: 'PERM_IDENTITY_BIND_DIRECT_ONLY',
  SELF_BIND: 'PERM_IDENTITY_SELF_BIND',
  DUPLICATE_PLATFORM: 'PERM_IDENTITY_DUPLICATE_PLATFORM',
  UNLINK_LAST_PRIVILEGED: 'PERM_IDENTITY_UNLINK_LAST_PRIVILEGED',
  UNLINK_LAST_IDENTITY: 'PERM_IDENTITY_UNLINK_LAST_IDENTITY',
  UNLINK_FORBIDDEN: 'PERM_IDENTITY_UNLINK_FORBIDDEN',
  IDENTITY_NOT_FOUND: 'RUNTIME_IDENTITY_NOT_FOUND',
  USER_NOT_FOUND: 'RUNTIME_USER_NOT_FOUND',
} as const

/** Union of all canonical {@link IdentityErrorCode} string values. */
export type IdentityErrorCode = (typeof IdentityErrorCode)[keyof typeof IdentityErrorCode]

/** Unified cross-platform actor recognized by permissions, commands, and Agent pipelines. */
export interface Principal {
  readonly userId: UserId | null
  readonly platform: string
  readonly platformUid: string
  readonly displayName: string
  readonly level: number
  readonly levelId: string
  readonly flags: number
  readonly locale: string | null
  readonly isBound: boolean
  /** Strictly derived from `event.author.isSelf`; never conflated with `isBot`. */
  readonly isSelf: boolean
  readonly isBot: boolean
  readonly roles: readonly string[]
}

/** Materialized logical person row owned by `ctx.identity` in `users`. */
export interface UserRecord {
  readonly id: UserId
  readonly displayName: string
  readonly level: number
  readonly flags: number
  readonly locale: string | null
  readonly deletedAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** Materialized platform identity mapping owned by `ctx.identity` in `identities`. */
export interface IdentityLinkRecord {
  readonly platform: string
  readonly platformUid: string
  readonly userId: UserId
  readonly username: string
  readonly avatarUrl: string | null
  readonly boundAt: number
}

/** Active (non-deleted, non-banned) privileged user joined with a bound platform identity. */
export interface AdminIdentityRecord {
  readonly userId: UserId
  readonly displayName: string
  readonly level: number
  readonly platform: string
  readonly platformUid: string
}

/** Input payload for non-message platform account resolution or lazy provisioning. */
export interface ResolveOrCreateAccountInput {
  readonly platform: string
  readonly platformUid: string
  readonly displayName?: string
  readonly avatarUrl?: string | null
  readonly isBot?: boolean
}

/** Input payload for redeeming a one-time bind verification code on a secondary platform. */
export interface RedeemBindCodeInput {
  readonly code: string
  readonly platform: string
  readonly platformUid: string
  readonly username?: string
  readonly avatarUrl?: string | null
}

/** Downstream rebind listener failure surfaced after an identity merge (`R4-N12`). */
export interface IdentityMergeRebindFailure {
  readonly listenerName: string
  readonly errorMessage: string
  readonly mergedPairs: readonly MergedUserPair[]
}

/** Input accepted by {@link IdentityService.rebindMergedUsers} for idempotent repair retries. */
export interface RebindMergedUsersInput {
  readonly mergedPairs: readonly MergedUserPair[]
  readonly fromPlatform?: string
  readonly toPlatform?: string
  readonly timestamp?: number
}

/** Structured outcome returned by {@link IdentityService.rebindMergedUsers}. */
export interface RebindMergedUsersResult {
  readonly attemptedPairs: readonly MergedUserPair[]
  readonly rebindFailures: readonly IdentityMergeRebindFailure[]
}

/** Result returned after a successful cross-platform bind code redemption. */
export interface RedeemBindCodeResult {
  readonly userId: UserId
  readonly mergedShadowUserId: UserId | null
  readonly rebindFailures: readonly IdentityMergeRebindFailure[]
}

/** Input payload for administratively linking a platform identity to an existing user. */
export interface LinkPlatformInput {
  readonly userId: UserId
  readonly platform: string
  readonly platformUid: string
  readonly username?: string
  readonly avatarUrl?: string | null
}

/** Optional operator ownership constraint accepted by {@link IdentityService.unlinkPlatform}. */
export interface UnlinkPlatformOptions {
  /** When supplied, rejects unlinking unless the target identity belongs to `expectedUserId`. */
  readonly expectedUserId?: UserId
}

/** Optional configuration overrides passed when mounting {@link IdentityServiceImpl}. */
export interface IdentityServiceOptions {
  readonly autoProvisionUser?: boolean
  readonly cacheMaxSize?: number
  readonly cacheTtlMs?: number
  readonly bindCodeTtlMs?: number
  readonly maxFailedBindAttempts?: number
  readonly bindLockoutDurationMs?: number
  readonly profileRefreshIntervalMs?: number
  readonly now?: () => number
}

/** Input payload for {@link IdentityService.migratePlatformDomain}. */
export interface MigratePlatformDomainInput {
  /** Legacy source platform key (e.g. `'bililive'`). */
  readonly fromPlatform: string
  /** Target platform domain key (e.g. `'bililive-open'`). */
  readonly toPlatform: string
  /** Predicate selecting which `platform_uid` values under `fromPlatform` belong to `toPlatform`. */
  readonly shouldMigrateUid: (platformUid: string) => boolean
  /** Optional UTC epoch milliseconds override for `updated_at` / `deleted_at`. */
  readonly nowMs?: number
  /** When `true`, compute migration/merge counts and pairs without mutating any DB rows or emitting events. */
  readonly dryRun?: boolean
}

/** Persisted unresolved merge rebind failure record stored across restarts (`R4-N12`). */
export interface PersistedIdentityRebindFailure {
  /** Stable identifier of the persisted failure record (`rebind:<uuid>`). */
  readonly id: string
  /** Name of the failing direct hook or event-bus listener. */
  readonly listenerName: string
  /** Most recent error message captured from the failing listener. */
  readonly errorMessage: string
  /** Source platform recorded on the merge event. */
  readonly fromPlatform: string
  /** Target platform recorded on the merge event. */
  readonly toPlatform: string
  /** Exact `(fromUserId -> toUserId)` pairs requiring idempotent replay. */
  readonly mergedPairs: readonly MergedUserPair[]
  /** Number of retry attempts performed so far. */
  readonly retryCount: number
  /** UTC epoch milliseconds when the failure was first recorded. */
  readonly createdAt: number
  /** UTC epoch milliseconds when the record was last updated. */
  readonly updatedAt: number
}

/** Optional filter accepted by {@link IdentityService.retryPendingRebinds}. */
export interface RetryPendingRebindsOptions {
  /** When provided, retry only the specified persisted failure record ID. */
  readonly failureId?: string
}

/** Outcome returned by {@link IdentityService.retryPendingRebinds}. */
export interface RetryPendingRebindsResult {
  /** Total persisted failure records attempted during this repair pass. */
  readonly attemptedCount: number
  /** Record IDs whose targeted listener replay succeeded and were marked resolved. */
  readonly resolvedIds: readonly string[]
  /** Record IDs skipped fail-closed because their target listener is not registered in this process. */
  readonly skippedMissingListenerIds: readonly string[]
  /** Remaining unresolved persisted failures after the retry pass. */
  readonly remainingFailures: readonly PersistedIdentityRebindFailure[]
}

/** Summary returned by {@link IdentityService.migratePlatformDomain}. */
export interface MigratePlatformDomainResult {
  /** Whether the call ran in read-only dry-run mode. */
  readonly dryRun: boolean
  /** Legacy rows re-pointed in place from `fromPlatform` to `toPlatform`. */
  readonly migratedCount: number
  /** Legacy rows merged into an existing `toPlatform` account on split-brain conflict. */
  readonly mergedCount: number
  /** Platform UIDs re-pointed in place from `fromPlatform` to `toPlatform`. */
  readonly migratedUids: readonly string[]
  /** Split-brain `(fromUserId -> toUserId)` pairs merged during conflict resolution. */
  readonly mergedPairs: readonly MergedUserPair[]
  /** Any downstream rebind listener failures that require retry via {@link IdentityService.rebindMergedUsers}. */
  readonly rebindFailures: readonly IdentityMergeRebindFailure[]
}

/** Authoritative contract for the `ctx.identity` cross-platform unified identity service. */
export interface IdentityService extends Service {
  /** Hot-path principal resolution with LRU caching and single-flight provisioning. */
  resolvePrincipal(event: InboundMessageEvent): Promise<Principal>
  /** Resolve an active (non-soft-deleted) user record by `(platform, platformUid)`. */
  resolveAccount(platform: string, platformUid: string): Promise<UserRecord | null>
  /** Atomically resolve or lazily provision a user for non-message platform events (shared single-flight). */
  resolveOrCreateAccount(input: ResolveOrCreateAccountInput): Promise<UserRecord>
  /** Fetch a single active user record by unified `userId`. */
  getUser(userId: UserId): Promise<UserRecord | null>
  /** List all platform identity cards bound to `userId`. */
  listIdentities(userId: UserId): Promise<readonly IdentityLinkRecord[]>
  /**
   * List all active (non-deleted, non-banned) users whose permission rank is `>= minRank`
   * joined with their bound platform identities, ordered highest rank first.
   */
  listAdminIdentities(minRank: number): Promise<readonly AdminIdentityRecord[]>
  /** Issue a high-entropy single-use cross-platform bind verification code. */
  createBindCode(initiatorUserId: UserId, initiatorPlatform: string): Promise<BindCodeTicket>
  /** Redeem a bind verification code with brute-force lockout and privilege-merge protection. */
  redeemBindCode(input: RedeemBindCodeInput): Promise<RedeemBindCodeResult>
  /** Inspect brute-force lockout status for a platform account without mutating active codes. */
  getBindLockoutStatus(platform: string, platformUid: string): BindLockoutStatus
  /** Administratively link a platform identity to `userId`. */
  linkPlatform(input: LinkPlatformInput): Promise<IdentityLinkRecord>
  /** Physically unlink a platform identity (blocks unlinking any user's final remaining card). */
  unlinkPlatform(
    platform: string,
    platformUid: string,
    options?: UnlinkPlatformOptions,
  ): Promise<boolean>
  /** Update a user's sparse numeric permission level and invalidate caches. */
  setUserLevel(userId: UserId, level: number): Promise<void>
  /** Update a user's preferred BCP-47 locale and invalidate caches. */
  setUserLocale(userId: UserId, locale: string | null): Promise<void>
  /** Atomically set or clear bits in `users.flags` using SQL bitwise operations. */
  setUserFlag(userId: UserId, mask: number, enabled: boolean): Promise<void>
  /** Physically delete `identities`, soft-delete `users`, and emit `onUserRemoved` hooks. */
  removeUser(userId: UserId): Promise<void>
  /**
   * Idempotently migrate selected `identities` rows from `fromPlatform` to `toPlatform`,
   * merging higher permission level, unioned flags, locale, secondary identities, and
   * user-scoped permission policies when a split-brain target identity already exists.
   */
  migratePlatformDomain(input: MigratePlatformDomainInput): Promise<MigratePlatformDomainResult>
  /** Subscribe to post-commit user removal notifications for owning-service cleanup. */
  onUserRemoved(listener: (userId: UserId) => Awaitable<void>): Disposable
  /**
   * Subscribe to post-commit user merge notifications with structured failure propagation
   * (errors are captured into `rebindFailures` instead of being swallowed by event broadcast).
   */
  onUsersMerged(
    listener: (event: IdentityUsersMergedEvent) => Awaitable<void>,
    listenerName?: string,
  ): Disposable
  /**
   * Idempotently replay downstream rebind handlers (`agent_sessions`, `memory__entries`, etc.)
   * for previously merged `(fromUserId -> toUserId)` pairs after transient failures (`R4-N12`).
   */
  rebindMergedUsers(input: RebindMergedUsersInput): Promise<RebindMergedUsersResult>
  /**
   * List unresolved persisted identity merge rebind failures surviving restarts (`R4-N12`).
   */
  listPendingRebindFailures(): Promise<readonly PersistedIdentityRebindFailure[]>
  /**
   * Idempotently retry unresolved persisted merge rebind failures and mark resolved records complete.
   */
  retryPendingRebinds(options?: RetryPendingRebindsOptions): Promise<RetryPendingRebindsResult>
}

interface RuntimeIdentityConfigExtension {
  readonly identity?: {
    readonly autoProvisionUser?: boolean
    readonly cacheMaxSize?: number
    readonly cacheTtlMs?: number
    readonly bindCodeTtlMs?: number
  }
}

interface CachedAccountEntry {
  readonly user: UserRecord
  identityUsername: string
  identityAvatarUrl: string | null
  identityUpdatedAt: number
  readonly expiresAt: number
}

interface ProfileRefreshSnapshot {
  readonly previousRefreshAt: number | undefined
  readonly previousUsername: string
  readonly previousAvatarUrl: string | null
  readonly previousUpdatedAt: number
}

interface RawUserRow {
  readonly id: string
  readonly display_name: string
  readonly level: number
  readonly flags: number
  readonly locale: string | null
  readonly deleted_at: number | null
  readonly created_at: number
  readonly updated_at: number
}

interface RawAccountRow extends RawUserRow {
  readonly identity_username: string
  readonly identity_avatar_url: string | null
  readonly identity_updated_at: number
}

/** Raw database row shape read from `identity_rebind_failures`. */
export interface RawIdentityRebindFailureRow {
  readonly id: string
  readonly listener_name: string
  readonly from_platform: string
  readonly to_platform: string
  readonly merged_pairs_json: unknown
  readonly last_error: string
  readonly retry_count: number
  readonly created_at: number
  readonly updated_at: number
}

/**
 * Scrub inline credentials and enforce bounded length on persisted or displayed rebind error text.
 *
 * @param raw - Unsanitized error string from a downstream rebind listener.
 * @returns Credential-scrubbed message bounded to {@link MAX_REBIND_ERROR_LENGTH} characters.
 */
export function sanitizeRebindErrorMessage(raw: string): string {
  return scrubInlineCredentials(raw).slice(0, MAX_REBIND_ERROR_LENGTH)
}

function computeMergedPairsFingerprint(pairs: readonly MergedUserPair[]): string {
  const canonicalLines = [...pairs]
    .map(
      (pair) =>
        `${pair.fromUserId}${PAIRS_FINGERPRINT_SEPARATOR}${pair.toUserId}${PAIRS_FINGERPRINT_SEPARATOR}${pair.platformUid}`,
    )
    .sort()
    .join('\n')
  return createHash(PAIRS_FINGERPRINT_ALGORITHM).update(canonicalLines).digest(DIGEST_ENCODING_HEX)
}

/**
 * Decode a raw `identity_rebind_failures` row into an immutable {@link PersistedIdentityRebindFailure}.
 *
 * Shared by {@link IdentityServiceImpl} and read-only CLI inspection commands.
 *
 * @param row - Database row from `identity_rebind_failures`.
 * @returns Frozen domain record with scrubbed error text.
 */
export function parsePersistedRebindFailureRow(
  row: RawIdentityRebindFailureRow,
): PersistedIdentityRebindFailure {
  const decoded = decodeJsonbColumn(row.merged_pairs_json)
  const rawPairs = Array.isArray(decoded) ? decoded : []
  const mergedPairs: MergedUserPair[] = []
  for (const rawPair of rawPairs) {
    if (
      isPlainRecord(rawPair) &&
      typeof rawPair.fromUserId === 'string' &&
      typeof rawPair.toUserId === 'string'
    ) {
      mergedPairs.push(
        Object.freeze({
          fromUserId: asUserId(rawPair.fromUserId),
          toUserId: asUserId(rawPair.toUserId),
          platformUid: typeof rawPair.platformUid === 'string' ? rawPair.platformUid : '',
        }),
      )
    }
  }
  return Object.freeze({
    id: row.id,
    listenerName: row.listener_name.length > 0 ? row.listener_name : UNKNOWN_LISTENER_NAME,
    errorMessage: sanitizeRebindErrorMessage(row.last_error),
    fromPlatform: row.from_platform.length > 0 ? row.from_platform : REPAIR_PLATFORM_NAME,
    toPlatform: row.to_platform.length > 0 ? row.to_platform : REPAIR_PLATFORM_NAME,
    mergedPairs: Object.freeze(mergedPairs),
    retryCount: Number(row.retry_count),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function buildAccountCacheKey(platform: string, platformUid: string): string {
  return `${encodeURIComponent(platform)}${ACCOUNT_KEY_DELIMITER}${encodeURIComponent(platformUid)}`
}

function mapUserRow(row: RawUserRow): UserRecord {
  return Object.freeze({
    id: asUserId(row.id),
    displayName: row.display_name,
    level: row.level,
    flags: row.flags,
    locale: row.locale,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function mapCachedAccountEntry(row: RawAccountRow, expiresAt: number): CachedAccountEntry {
  return {
    user: mapUserRow(row),
    identityUsername: row.identity_username,
    identityAvatarUrl: row.identity_avatar_url,
    identityUpdatedAt: row.identity_updated_at,
    expiresAt,
  }
}

function isRestrictedAccount(user: { readonly flags: number; readonly level: number }): boolean {
  return hasBitFlag(user.flags, UserFlag.BANNED) || user.level <= 0
}

function assertInitiatorCanBind(user: {
  readonly id: string
  readonly flags: number
  readonly level: number
}): void {
  if (!isRestrictedAccount(user)) return
  throw new SessionUserError({
    code: IdentityErrorCode.MERGE_CONFLICT,
    domain: ErrorDomain.PERM,
    message: 'Restricted or banned account cannot perform cross-platform binding',
    httpStatus: HTTP_STATUS_FORBIDDEN,
    userMessageKey: 'runtime.identity.bindBlocked',
    details: { initiatorUserId: user.id },
  })
}

function resolveLevelIdForRank(rank: number, levels: readonly PermissionLevelConfig[]): string {
  const sorted = [...levels].sort((left, right) => left.rank - right.rank)
  const exact = sorted.find((lvl) => lvl.rank === rank)
  if (exact !== undefined) return exact.id

  let matchedId = rank <= 0 ? LEVEL_ID_BLOCKED : LEVEL_ID_MEMBER
  for (const lvl of sorted) {
    if (lvl.rank <= rank) matchedId = lvl.id
  }
  return matchedId
}

function resolveDefaultMemberRank(levels: readonly PermissionLevelConfig[]): number {
  const member = levels.find(
    (lvl) => lvl.tierAlias === LEVEL_ID_MEMBER || lvl.id === LEVEL_ID_MEMBER,
  )
  return member?.rank ?? DEFAULT_MEMBER_RANK
}

function resolveDefaultGuestRank(levels: readonly PermissionLevelConfig[]): number {
  const guest = levels.find((lvl) => lvl.tierAlias === LEVEL_ID_GUEST || lvl.id === LEVEL_ID_GUEST)
  return guest?.rank ?? DEFAULT_GUEST_RANK
}

function extractDisplayNameFromEvent(event: InboundMessageEvent): string {
  return (
    event.author.member?.nick ??
    event.author.user.nick ??
    event.author.user.name ??
    event.author.user.id
  )
}

function extractAvatarFromEvent(event: InboundMessageEvent): string | null {
  return event.author.member?.avatar ?? event.author.user.avatar ?? null
}

/**
 * Core L2 cross-platform unified identity service (`ctx.identity`), sole writer of
 * `users` and `identities`.
 *
 * Shares a single same-key in-flight coalescing table, idempotent `ON CONFLICT DO NOTHING`
 * transaction kernel, and bounded LRU cache across {@link resolvePrincipal} and
 * {@link resolveOrCreateAccount}; performs SQL atomic bitwise updates for `users.flags`;
 * and enforces Redline 6 during {@link removeUser} by mutating only `identities` + `users`
 * before notifying downstream owners via {@link onUserRemoved}.
 */
export class IdentityServiceImpl extends Service implements IdentityService {
  /** Authoritative Cordis service key registered on `ctx.identity`. */
  static readonly provide = IDENTITY_SERVICE_KEY
  /** Strong dependencies ensuring `ctx.config` and `ctx.db` are active before init. */
  static readonly inject = ['config', 'db'] as const

  private readonly options: IdentityServiceOptions
  private readonly accountCache = new Map<string, CachedAccountEntry>()
  private readonly userCacheKeys = new Map<UserId, Set<string>>()
  private readonly inFlightAccounts = new Map<string, Promise<UserRecord>>()
  private readonly lastProfileRefreshAt = new Map<string, number>()
  private readonly bindCodeStore: BindCodeStore
  private readonly userRemovedListeners = new Set<(userId: UserId) => Awaitable<void>>()
  private readonly usersMergedListeners = new Set<{
    readonly name: string
    readonly listener: (event: IdentityUsersMergedEvent) => Awaitable<void>
  }>()
  private readonly rebindRetryMutex = new AsyncSerialMutex()

  /**
   * Construct an {@link IdentityServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context providing `config` and `db`.
   * @param options - Optional provisioning, cache, bind-code TTL, and clock overrides.
   */
  constructor(ctx: Context, options?: IdentityServiceOptions) {
    super(ctx, IdentityServiceImpl.provide)
    this.options = options ?? {}
    this.bindCodeStore = new BindCodeStore({
      ttlMs: this.options.bindCodeTtlMs,
      maxFailedAttempts: this.options.maxFailedBindAttempts,
      lockoutDurationMs: this.options.bindLockoutDurationMs,
      now: () => this.now(),
      onLockout: (event) => {
        this.ctx
          .logger(IDENTITY_LOGGER_SCOPE)
          .warn(event, 'bind code brute-force lockout triggered')
      },
    })
  }

  /**
   * Start periodic expired-bind-code and profile-refresh cleanup and subscribe to
   * cross-instance cache invalidation.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(() => {
      const sweepTimer = setInterval(() => {
        const now = this.now()
        this.bindCodeStore.sweepExpired(now)
        this.sweepExpiredProfileRefreshEntries(now)
      }, IDENTITY_SWEEP_INTERVAL_MS)
      sweepTimer.unref?.()

      const unsubBus = this.ctx.db.invalidation.subscribe((message) => {
        if (
          message.entity === CacheInvalidationEntity.IDENTITY &&
          message.originId !== this.ctx.db.invalidation.originId
        ) {
          this.evictByInvalidationKey(message.key)
        }
      })

      return () => {
        clearInterval(sweepTimer)
        unsubBus()
        this.accountCache.clear()
        this.userCacheKeys.clear()
        this.inFlightAccounts.clear()
        this.lastProfileRefreshAt.clear()
        this.bindCodeStore.clear()
        this.userRemovedListeners.clear()
        this.usersMergedListeners.clear()
      }
    }, IDENTITY_EFFECT_LABEL)
  }

  /** @inheritdoc */
  async resolvePrincipal(event: InboundMessageEvent): Promise<Principal> {
    const platform = event.platform
    const platformUid = event.author.user.id
    const displayName = extractDisplayNameFromEvent(event)
    const avatarUrl = extractAvatarFromEvent(event)
    const roles = event.author.member?.roles ?? []
    const levels = this.ctx.config.getSnapshot().data.runtime.permissionLevels

    if (event.isAnonymous === true) {
      return this.buildUnboundPrincipal(platform, platformUid, displayName, event, roles, levels)
    }

    const user = this.isAutoProvisionEnabled()
      ? await this.resolveOrCreateAccount({
          platform,
          platformUid,
          displayName,
          avatarUrl,
          isBot: event.author.user.isBot,
        })
      : await this.resolveAccount(platform, platformUid)

    if (user === null) {
      return this.buildUnboundPrincipal(platform, platformUid, displayName, event, roles, levels)
    }

    return Object.freeze({
      userId: user.id,
      platform,
      platformUid,
      displayName: user.displayName.length > 0 ? user.displayName : displayName,
      level: user.level,
      levelId: resolveLevelIdForRank(user.level, levels),
      flags: user.flags,
      locale: user.locale,
      isBound: true,
      isSelf: event.author.isSelf,
      isBot: event.author.user.isBot,
      roles: Object.freeze([...roles]),
    })
  }

  /** @inheritdoc */
  async resolveAccount(platform: string, platformUid: string): Promise<UserRecord | null> {
    const cacheKey = buildAccountCacheKey(platform, platformUid)
    const cached = this.getCachedAccount(cacheKey, this.now())
    if (cached !== null) return cached.user

    const row = await this.queryActiveAccountRow(platform, platformUid)
    if (row === null) return null
    const entry = mapCachedAccountEntry(row, this.now() + this.resolveCacheTtlMs())
    this.setCachedAccount(cacheKey, entry)
    return entry.user
  }

  /** @inheritdoc */
  async resolveOrCreateAccount(input: ResolveOrCreateAccountInput): Promise<UserRecord> {
    const cacheKey = buildAccountCacheKey(input.platform, input.platformUid)
    const now = this.now()
    const cached = this.getCachedAccount(cacheKey, now)
    if (cached !== null) {
      this.scheduleThrottledProfileRefresh(cacheKey, cached, input, now)
      return cached.user
    }

    const existingFlight = this.inFlightAccounts.get(cacheKey)
    if (existingFlight !== undefined) {
      return existingFlight
    }

    const flightPromise = this.provisionOrFetchAccountInTx(cacheKey, input)
    this.inFlightAccounts.set(cacheKey, flightPromise)
    try {
      return await flightPromise
    } finally {
      this.inFlightAccounts.delete(cacheKey)
    }
  }

  /** @inheritdoc */
  async getUser(userId: UserId): Promise<UserRecord | null> {
    const row = await this.ctx.db.kysely
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return row !== undefined ? mapUserRow(row) : null
  }

  /** @inheritdoc */
  async listIdentities(userId: UserId): Promise<readonly IdentityLinkRecord[]> {
    const rows = await this.ctx.db.kysely
      .selectFrom('identities')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('bound_at', 'asc')
      .execute()
    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          platform: row.platform,
          platformUid: row.platform_uid,
          userId: asUserId(row.user_id),
          username: row.username,
          avatarUrl: row.avatar_url,
          boundAt: row.bound_at,
        }),
      ),
    )
  }

  /** @inheritdoc */
  async listAdminIdentities(minRank: number): Promise<readonly AdminIdentityRecord[]> {
    const safeMinRank = Number.isFinite(minRank) ? Math.trunc(minRank) : 0
    const rows = await this.ctx.db.kysely
      .selectFrom('users')
      .innerJoin('identities', 'identities.user_id', 'users.id')
      .select([
        'users.id as user_id',
        'users.display_name as display_name',
        'users.level as level',
        'users.flags as flags',
        'identities.platform as platform',
        'identities.platform_uid as platform_uid',
      ])
      .where('users.deleted_at', 'is', null)
      .where('users.level', '>=', safeMinRank)
      .orderBy('users.level', 'desc')
      .orderBy('identities.bound_at', 'asc')
      .execute()

    const activeAdmins: AdminIdentityRecord[] = []
    for (const row of rows) {
      if (hasBitFlag(row.flags, UserFlag.BANNED)) continue
      activeAdmins.push(
        Object.freeze({
          userId: asUserId(row.user_id),
          displayName: row.display_name,
          level: row.level,
          platform: row.platform,
          platformUid: row.platform_uid,
        }),
      )
    }
    return Object.freeze(activeAdmins)
  }

  /** @inheritdoc */
  async createBindCode(
    initiatorUserId: UserId,
    initiatorPlatform: string,
  ): Promise<BindCodeTicket> {
    const initiator = await this.getUser(initiatorUserId)
    if (initiator === null) {
      throw new ElysiaError({
        code: IdentityErrorCode.USER_NOT_FOUND,
        domain: ErrorDomain.RUNTIME,
        message: `Cannot issue bind code for unknown or deleted user "${initiatorUserId}"`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
      })
    }
    assertInitiatorCanBind(initiator)

    return this.bindCodeStore.issue({
      initiatorUserId,
      initiatorPlatform,
      ttlMs: this.resolveBindCodeTtlMs(),
    })
  }

  /** @inheritdoc */
  async redeemBindCode(input: RedeemBindCodeInput): Promise<RedeemBindCodeResult> {
    const attemptKey = buildAccountCacheKey(input.platform, input.platformUid)
    // Reserve synchronously before any await so concurrent callers cannot double-spend.
    const acquired = this.bindCodeStore.acquirePending({ code: input.code, attemptKey })
    const now = this.now()

    let mergedShadowUserId: UserId | null
    try {
      mergedShadowUserId = await this.applyBindRedemptionInTx(acquired, input, now)
    } catch (error: unknown) {
      this.handleFailedBindRedemption(acquired, error)
      throw error
    }

    this.bindCodeStore.commitPending(acquired.digest)
    this.evictAccountKey(attemptKey, true)
    this.evictUserCache(acquired.initiatorUserId)
    let rebindFailures: readonly IdentityMergeRebindFailure[] = Object.freeze([])
    if (mergedShadowUserId !== null) {
      this.bindCodeStore.revokeForUser(mergedShadowUserId)
      this.evictUserCache(mergedShadowUserId)
      const mergeEvent: IdentityUsersMergedEvent = Object.freeze({
        fromPlatform: input.platform,
        toPlatform: input.platform,
        mergedPairs: Object.freeze([
          Object.freeze({
            fromUserId: mergedShadowUserId,
            toUserId: acquired.initiatorUserId,
            platformUid: input.platformUid,
          }),
        ]),
        timestamp: now,
      })
      rebindFailures = await this.dispatchUsersMergedListeners(mergeEvent)
    }
    await this.publishIdentityInvalidation(attemptKey, now)
    return Object.freeze({
      userId: acquired.initiatorUserId,
      mergedShadowUserId,
      rebindFailures,
    })
  }

  /** @inheritdoc */
  getBindLockoutStatus(platform: string, platformUid: string): BindLockoutStatus {
    return this.bindCodeStore.getLockoutStatus(buildAccountCacheKey(platform, platformUid))
  }

  /** @inheritdoc */
  async linkPlatform(input: LinkPlatformInput): Promise<IdentityLinkRecord> {
    const user = await this.getUser(input.userId)
    if (user === null) {
      throw new ElysiaError({
        code: IdentityErrorCode.USER_NOT_FOUND,
        domain: ErrorDomain.RUNTIME,
        message: `Target user "${input.userId}" does not exist or is deleted`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
      })
    }

    const record: IdentityLinkRecord = Object.freeze({
      platform: input.platform,
      platformUid: input.platformUid,
      userId: input.userId,
      username: input.username ?? '',
      avatarUrl: input.avatarUrl ?? null,
      boundAt: this.now(),
    })
    await this.upsertIdentityLinkRow(record)

    const cacheKey = buildAccountCacheKey(record.platform, record.platformUid)
    this.evictAccountKey(cacheKey, true)
    this.evictUserCache(record.userId)
    await this.publishIdentityInvalidation(cacheKey, record.boundAt)
    return record
  }

  /** @inheritdoc */
  async unlinkPlatform(
    platform: string,
    platformUid: string,
    options?: UnlinkPlatformOptions,
  ): Promise<boolean> {
    const memberRank = resolveDefaultMemberRank(
      this.ctx.config.getSnapshot().data.runtime.permissionLevels,
    )
    const unlinkedUserId = await this.unlinkPlatformInTx(platform, platformUid, memberRank, options)
    if (unlinkedUserId === null) return false

    const cacheKey = buildAccountCacheKey(platform, platformUid)
    this.evictAccountKey(cacheKey, true)
    this.evictUserCache(unlinkedUserId)
    await this.publishIdentityInvalidation(cacheKey, this.now())
    return true
  }

  /** @inheritdoc */
  async setUserLevel(userId: UserId, level: number): Promise<void> {
    if (!Number.isInteger(level) || level < 0) {
      throw new ElysiaError({
        code: IdentityErrorCode.USER_NOT_FOUND,
        domain: ErrorDomain.RUNTIME,
        message: `User level must be a non-negative integer, received ${String(level)}`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    const now = this.now()
    await this.ctx.db.transaction(async (trx) => {
      await trx
        .updateTable('users')
        .set({ level, updated_at: now })
        .where('id', '=', userId)
        .where('deleted_at', 'is', null)
        .execute()
    })
    this.evictUserCache(userId)
    await this.publishIdentityInvalidation(userId, now)
  }

  /** @inheritdoc */
  async setUserLocale(userId: UserId, locale: string | null): Promise<void> {
    const now = this.now()
    await this.ctx.db.transaction(async (trx) => {
      await trx
        .updateTable('users')
        .set({ locale, updated_at: now })
        .where('id', '=', userId)
        .where('deleted_at', 'is', null)
        .execute()
    })
    this.evictUserCache(userId)
    await this.publishIdentityInvalidation(userId, now)
  }

  /** @inheritdoc */
  async setUserFlag(userId: UserId, mask: number, enabled: boolean): Promise<void> {
    const bitwiseExpr = createBitwiseToggleExpression('flags', mask, enabled)
    const now = this.now()
    await this.ctx.db.transaction(async (trx) => {
      await trx
        .updateTable('users')
        .set({ flags: bitwiseExpr, updated_at: now })
        .where('id', '=', userId)
        .where('deleted_at', 'is', null)
        .execute()
    })
    this.evictUserCache(userId)
    await this.publishIdentityInvalidation(userId, now)
  }

  /** @inheritdoc */
  async removeUser(userId: UserId): Promise<void> {
    const now = this.now()
    // Single-Writer Redline 6: mutate ONLY identities (physical delete) + users (soft delete).
    const releasedKeys = await this.ctx.db.transaction(async (trx) => {
      const links = await trx
        .selectFrom('identities')
        .select(['platform', 'platform_uid'])
        .where('user_id', '=', userId)
        .execute()

      await trx.deleteFrom('identities').where('user_id', '=', userId).execute()
      await trx
        .updateTable('users')
        .set({ deleted_at: now, updated_at: now })
        .where('id', '=', userId)
        .where('deleted_at', 'is', null)
        .execute()

      return links.map((link) => buildAccountCacheKey(link.platform, link.platform_uid))
    })

    this.bindCodeStore.revokeForUser(userId)
    for (const key of releasedKeys) {
      this.evictAccountKey(key, true)
    }
    this.evictUserCache(userId)
    await this.publishIdentityInvalidation(userId, now)
    await this.dispatchUserRemovedListeners(userId)
  }

  /** @inheritdoc */
  onUserRemoved(listener: (userId: UserId) => Awaitable<void>): Disposable {
    const disposeEffect = this.ctx.effect(() => {
      this.userRemovedListeners.add(listener)
      return () => {
        this.userRemovedListeners.delete(listener)
      }
    }, 'identity:onUserRemoved')

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  onUsersMerged(
    listener: (event: IdentityUsersMergedEvent) => Awaitable<void>,
    listenerName = DEFAULT_LISTENER_NAME,
  ): Disposable {
    const entry = Object.freeze({ name: listenerName, listener })
    const disposeEffect = this.ctx.effect(() => {
      this.usersMergedListeners.add(entry)
      return () => {
        this.usersMergedListeners.delete(entry)
      }
    }, `identity:onUsersMerged:${listenerName}`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  async rebindMergedUsers(input: RebindMergedUsersInput): Promise<RebindMergedUsersResult> {
    const normalizedPairs = Object.freeze(
      input.mergedPairs
        .filter((pair) => pair.fromUserId !== pair.toUserId)
        .map((pair) => Object.freeze({ ...pair })),
    )
    if (normalizedPairs.length === 0) {
      return Object.freeze({
        attemptedPairs: normalizedPairs,
        rebindFailures: Object.freeze([]),
      })
    }
    const event: IdentityUsersMergedEvent = Object.freeze({
      fromPlatform: input.fromPlatform ?? REPAIR_PLATFORM_NAME,
      toPlatform: input.toPlatform ?? REPAIR_PLATFORM_NAME,
      mergedPairs: normalizedPairs,
      timestamp: input.timestamp ?? this.now(),
    })
    const rebindFailures = await this.dispatchUsersMergedListeners(event, true)
    return Object.freeze({ attemptedPairs: normalizedPairs, rebindFailures })
  }

  /** @inheritdoc */
  async listPendingRebindFailures(): Promise<readonly PersistedIdentityRebindFailure[]> {
    const rows = await this.ctx.db.kysely
      .selectFrom('identity_rebind_failures')
      .select([
        'id',
        'listener_name',
        'from_platform',
        'to_platform',
        'merged_pairs_json',
        'last_error',
        'retry_count',
        'created_at',
        'updated_at',
      ])
      .where('status', '=', IdentityRebindFailureStatus.PENDING)
      .orderBy('created_at', 'asc')
      .execute()
    return Object.freeze(rows.map(parsePersistedRebindFailureRow))
  }

  /** @inheritdoc */
  async retryPendingRebinds(
    options?: RetryPendingRebindsOptions,
  ): Promise<RetryPendingRebindsResult> {
    return this.rebindRetryMutex.runExclusive(async () => {
      const pending = await this.listPendingRebindFailures()
      const targets =
        options?.failureId !== undefined
          ? pending.filter((failure) => failure.id === options.failureId)
          : pending
      const registeredEntries = this.collectUsersMergedListenerEntries()
      const resolvedIds: string[] = []
      const skippedMissingListenerIds: string[] = []
      const remainingFailures: PersistedIdentityRebindFailure[] = []

      for (const record of targets) {
        await this.retrySinglePendingRebind(
          record,
          registeredEntries,
          resolvedIds,
          skippedMissingListenerIds,
          remainingFailures,
        )
      }

      return Object.freeze({
        attemptedCount: targets.length,
        resolvedIds: Object.freeze(resolvedIds),
        skippedMissingListenerIds: Object.freeze(skippedMissingListenerIds),
        remainingFailures: Object.freeze(remainingFailures),
      })
    })
  }

  private async retrySinglePendingRebind(
    record: PersistedIdentityRebindFailure,
    registeredEntries: readonly {
      readonly name: string
      readonly invoke: (event: IdentityUsersMergedEvent) => Promise<void>
    }[],
    resolvedIds: string[],
    skippedMissingListenerIds: string[],
    remainingFailures: PersistedIdentityRebindFailure[],
  ): Promise<void> {
    const matchingEntries = registeredEntries.filter((entry) => entry.name === record.listenerName)
    if (matchingEntries.length === 0) {
      this.ctx
        .logger(IDENTITY_LOGGER_SCOPE)
        .warn(
          { failureId: record.id, listenerName: record.listenerName },
          'skipping pending identity rebind failure fail-closed: target listener is not registered in this process',
        )
      skippedMissingListenerIds.push(record.id)
      remainingFailures.push(record)
      return
    }

    const now = this.now()
    const event: IdentityUsersMergedEvent = Object.freeze({
      fromPlatform: record.fromPlatform,
      toPlatform: record.toPlatform,
      mergedPairs: record.mergedPairs,
      timestamp: now,
    })
    const failures = await this.invokeRebindListenerEntries(matchingEntries, event)
    const nextRetryCount = record.retryCount + 1

    if (failures.length === 0) {
      const updated = await this.ctx.db.kysely
        .updateTable('identity_rebind_failures')
        .set({
          status: IdentityRebindFailureStatus.RESOLVED,
          retry_count: nextRetryCount,
          last_error: '',
          resolved_at: now,
          updated_at: now,
        })
        .where('id', '=', record.id)
        .where('status', '=', IdentityRebindFailureStatus.PENDING)
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows) > 0) {
        resolvedIds.push(record.id)
      }
      return
    }

    const combinedError = sanitizeRebindErrorMessage(
      failures.map((failure) => `${failure.listenerName}: ${failure.errorMessage}`).join('; '),
    )
    await this.ctx.db.kysely
      .updateTable('identity_rebind_failures')
      .set({
        retry_count: nextRetryCount,
        last_error: combinedError,
        updated_at: now,
      })
      .where('id', '=', record.id)
      .where('status', '=', IdentityRebindFailureStatus.PENDING)
      .execute()
    remainingFailures.push(
      Object.freeze({
        ...record,
        errorMessage: combinedError,
        retryCount: nextRetryCount,
        updatedAt: now,
      }),
    )
  }

  private collectUsersMergedListenerEntries(): readonly {
    readonly name: string
    readonly invoke: (event: IdentityUsersMergedEvent) => Promise<void>
  }[] {
    const directEntries = [...this.usersMergedListeners].map((entry) => ({
      name: entry.name,
      invoke: async (event: IdentityUsersMergedEvent) => {
        await entry.listener(event)
      },
    }))

    // Invoke event-bus subscribers directly via collectEventCallbacks so rejections are captured
    // in rebindFailures rather than being swallowed by Cordis parallel error isolation (R5-N5).
    const eventCallbacks = collectEventCallbacks(this.ctx, IDENTITY_USERS_MERGED_EVENT)
    const eventEntries = eventCallbacks.map((callback, index) => ({
      name:
        typeof callback.name === 'string' && callback.name.length > 0
          ? `event:${IDENTITY_USERS_MERGED_EVENT}:${callback.name}`
          : `event:${IDENTITY_USERS_MERGED_EVENT}#${String(index)}`,
      invoke: async (event: IdentityUsersMergedEvent) => {
        await callback(event)
      },
    }))

    return [...directEntries, ...eventEntries]
  }

  private async invokeRebindListenerEntries(
    entries: readonly {
      readonly name: string
      readonly invoke: (event: IdentityUsersMergedEvent) => Promise<void>
    }[],
    event: IdentityUsersMergedEvent,
  ): Promise<readonly IdentityMergeRebindFailure[]> {
    if (entries.length === 0) return Object.freeze([])
    const failures: IdentityMergeRebindFailure[] = []
    const logger = this.ctx.logger(IDENTITY_LOGGER_SCOPE)
    const outcomes = await Promise.allSettled(entries.map((entry) => entry.invoke(event)))
    for (let i = 0; i < outcomes.length; i += 1) {
      const outcome = outcomes[i]
      const entry = entries[i]
      if (outcome?.status === 'rejected' && entry !== undefined) {
        const rawMessage =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        const errorMessage = sanitizeRebindErrorMessage(rawMessage)
        logger.error(
          {
            err: outcome.reason,
            listenerName: entry.name,
            pairCount: event.mergedPairs.length,
            mergedPairs: event.mergedPairs,
          },
          'identity merge downstream rebind listener failed (persisted for retry via identity.retryPendingRebinds)',
        )
        failures.push(
          Object.freeze({
            listenerName: entry.name,
            errorMessage,
            mergedPairs: event.mergedPairs,
          }),
        )
      }
    }
    return Object.freeze(failures)
  }

  private async dispatchUsersMergedListeners(
    event: IdentityUsersMergedEvent,
    shouldPersistFailures = true,
  ): Promise<readonly IdentityMergeRebindFailure[]> {
    const allEntries = this.collectUsersMergedListenerEntries()
    const failures = await this.invokeRebindListenerEntries(allEntries, event)
    if (shouldPersistFailures && failures.length > 0) {
      await this.persistRebindFailures(event, failures)
    }
    return failures
  }

  private async persistRebindFailures(
    event: IdentityUsersMergedEvent,
    failures: readonly IdentityMergeRebindFailure[],
  ): Promise<void> {
    const now = this.now()
    const logger = this.ctx.logger(IDENTITY_LOGGER_SCOPE)
    for (const failure of failures) {
      const fingerprint = computeMergedPairsFingerprint(failure.mergedPairs)
      const encodedPairs = encodeJsonbParameter(failure.mergedPairs)
      const sanitizedError = sanitizeRebindErrorMessage(failure.errorMessage)
      try {
        await this.ctx.db.kysely
          .insertInto('identity_rebind_failures')
          .values({
            id: `${REBIND_FAILURE_ID_PREFIX}${randomUUID()}`,
            listener_name: failure.listenerName,
            from_platform: event.fromPlatform,
            to_platform: event.toPlatform,
            merged_pairs_json: encodedPairs,
            pairs_fingerprint: fingerprint,
            status: IdentityRebindFailureStatus.PENDING,
            retry_count: 0,
            last_error: sanitizedError,
            created_at: now,
            updated_at: now,
            resolved_at: null,
          })
          .onConflict((oc) =>
            oc
              .columns(['listener_name', 'pairs_fingerprint'])
              .where('status', '=', sql.lit(IdentityRebindFailureStatus.PENDING))
              .doUpdateSet({
                from_platform: event.fromPlatform,
                to_platform: event.toPlatform,
                merged_pairs_json: encodedPairs,
                last_error: sanitizedError,
                updated_at: now,
              }),
          )
          .execute()
      } catch (persistError: unknown) {
        logger.error(
          {
            err: persistError,
            listenerName: failure.listenerName,
            mergedPairs: failure.mergedPairs,
          },
          'failed to persist identity merge rebind failure record',
        )
      }
    }
  }

  private async upsertIdentityLinkRow(record: IdentityLinkRecord): Promise<void> {
    await this.ctx.db.transaction(async (trx) => {
      await trx
        .insertInto('identities')
        .values({
          platform: record.platform,
          platform_uid: record.platformUid,
          user_id: record.userId,
          username: record.username,
          avatar_url: record.avatarUrl,
          bound_at: record.boundAt,
          updated_at: record.boundAt,
        })
        .onConflict((oc) =>
          oc.columns(['platform', 'platform_uid']).doUpdateSet({
            user_id: record.userId,
            username: record.username,
            avatar_url: record.avatarUrl,
            bound_at: record.boundAt,
            updated_at: record.boundAt,
          }),
        )
        .execute()
    })
  }

  private async provisionOrFetchAccountInTx(
    cacheKey: string,
    input: ResolveOrCreateAccountInput,
  ): Promise<UserRecord> {
    const defaultRank = resolveDefaultMemberRank(
      this.ctx.config.getSnapshot().data.runtime.permissionLevels,
    )
    const now = this.now()

    const outcome = await this.ctx.db.transaction(async (trx) => {
      const existing = await this.selectActiveAccountWithExecutor(
        trx,
        input.platform,
        input.platformUid,
      )
      if (existing !== null) {
        return { row: existing, isCreated: false }
      }
      return this.insertProvisionedAccountInTx(trx, input, defaultRank, now)
    })

    const entry = mapCachedAccountEntry(outcome.row, now + this.resolveCacheTtlMs())
    this.setCachedAccount(cacheKey, entry)
    if (outcome.isCreated) {
      this.recordProfileRefresh(cacheKey, now)
    } else {
      this.scheduleThrottledProfileRefresh(cacheKey, entry, input, now)
    }
    return entry.user
  }

  private async insertCandidateAccountRows(
    trx: typeof this.ctx.db.kysely,
    candidateUserId: string,
    input: ResolveOrCreateAccountInput,
    defaultRank: number,
    now: number,
  ): Promise<void> {
    const displayName = input.displayName ?? input.platformUid
    await trx
      .insertInto('users')
      .values({
        id: candidateUserId,
        display_name: displayName,
        level: defaultRank,
        flags: 0,
        locale: null,
        deleted_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await trx
      .insertInto('identities')
      .values({
        platform: input.platform,
        platform_uid: input.platformUid,
        user_id: candidateUserId,
        username: displayName,
        avatar_url: input.avatarUrl ?? null,
        bound_at: now,
        updated_at: now,
      })
      .onConflict((oc) => oc.columns(['platform', 'platform_uid']).doNothing())
      .execute()
  }

  private async insertProvisionedAccountInTx(
    trx: typeof this.ctx.db.kysely,
    input: ResolveOrCreateAccountInput,
    defaultRank: number,
    now: number,
  ): Promise<{ readonly row: RawAccountRow; readonly isCreated: boolean }> {
    const candidateUserId = randomUUID()
    await this.insertCandidateAccountRows(trx, candidateUserId, input, defaultRank, now)
    const winner = await this.selectActiveAccountWithExecutor(
      trx,
      input.platform,
      input.platformUid,
    )
    if (winner === null) {
      throw new ElysiaError({
        code: IdentityErrorCode.USER_NOT_FOUND,
        domain: ErrorDomain.RUNTIME,
        message: `Failed to resolve provisioned identity "${input.platform}:${input.platformUid}"`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
      })
    }
    const isCreated = winner.id === candidateUserId
    if (!isCreated) {
      await trx.deleteFrom('users').where('id', '=', candidateUserId).execute()
    }
    return { row: winner, isCreated }
  }

  private async assertCanUnlinkIdentityInTx(
    trx: typeof this.ctx.db.kysely,
    existing: { readonly user_id: string; readonly level: number },
    platform: string,
    platformUid: string,
    memberRank: number,
    options?: UnlinkPlatformOptions,
  ): Promise<void> {
    if (options?.expectedUserId !== undefined && existing.user_id !== options.expectedUserId) {
      throw new SessionUserError({
        code: IdentityErrorCode.UNLINK_FORBIDDEN,
        domain: ErrorDomain.PERM,
        message: 'Operator cannot unlink a platform identity owned by another user',
        httpStatus: HTTP_STATUS_FORBIDDEN,
        userMessageKey: 'runtime.identity.unlinkForbidden',
        details: { platform, expectedUserId: options.expectedUserId },
      })
    }

    const linkedRows = await trx
      .selectFrom('identities')
      .select('platform')
      .where('user_id', '=', existing.user_id)
      .execute()
    if (linkedRows.length > 1) return

    const isPrivileged = existing.level > memberRank
    throw new SessionUserError({
      code: isPrivileged
        ? IdentityErrorCode.UNLINK_LAST_PRIVILEGED
        : IdentityErrorCode.UNLINK_LAST_IDENTITY,
      domain: ErrorDomain.PERM,
      message: 'Refusing to unlink the final remaining platform identity of a user',
      httpStatus: HTTP_STATUS_CONFLICT,
      userMessageKey: 'runtime.identity.unlinkLastIdentity',
      details: { userId: existing.user_id, platform, platformUid },
    })
  }

  private async unlinkPlatformInTx(
    platform: string,
    platformUid: string,
    memberRank: number,
    options?: UnlinkPlatformOptions,
  ): Promise<UserId | null> {
    return this.ctx.db.transaction(async (trx) => {
      const existing = await trx
        .selectFrom('identities')
        .innerJoin('users', 'identities.user_id', 'users.id')
        .select(['identities.user_id', 'users.level'])
        .where('identities.platform', '=', platform)
        .where('identities.platform_uid', '=', platformUid)
        .where('users.deleted_at', 'is', null)
        .executeTakeFirst()
      if (existing === undefined) return null

      await this.assertCanUnlinkIdentityInTx(
        trx,
        existing,
        platform,
        platformUid,
        memberRank,
        options,
      )
      await trx
        .deleteFrom('identities')
        .where('platform', '=', platform)
        .where('platform_uid', '=', platformUid)
        .execute()
      return asUserId(existing.user_id)
    })
  }

  private handleFailedBindRedemption(acquired: AcquiredBindCode, error: unknown): void {
    const isInitiatorDeleted =
      error instanceof SessionUserError && error.code === IdentityErrorCode.BIND_CODE_INVALID
    if (isInitiatorDeleted) {
      this.bindCodeStore.revokeForUser(acquired.initiatorUserId)
      return
    }
    this.bindCodeStore.releasePending(acquired.digest)
  }

  private async selectActiveInitiatorInTx(
    trx: typeof this.ctx.db.kysely,
    initiatorUserId: UserId,
  ): Promise<RawUserRow> {
    const activeInitiator = await trx
      .selectFrom('users')
      .selectAll()
      .where('id', '=', initiatorUserId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (activeInitiator === undefined) {
      throw new SessionUserError({
        code: IdentityErrorCode.BIND_CODE_INVALID,
        domain: ErrorDomain.PERM,
        message: 'Bind code initiator account no longer exists',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        userMessageKey: 'runtime.identity.bindCodeInvalid',
      })
    }
    return activeInitiator
  }

  private async assertNoDuplicatePlatformBindInTx(
    trx: typeof this.ctx.db.kysely,
    initiatorUserId: UserId,
    initiatorPlatform: string,
    targetPlatform: string,
  ): Promise<void> {
    const existingPlatformRow =
      targetPlatform === initiatorPlatform
        ? { platform: initiatorPlatform }
        : await trx
            .selectFrom('identities')
            .select('platform')
            .where('user_id', '=', initiatorUserId)
            .where('platform', '=', targetPlatform)
            .executeTakeFirst()
    if (existingPlatformRow === undefined) return
    throw new SessionUserError({
      code: IdentityErrorCode.DUPLICATE_PLATFORM,
      domain: ErrorDomain.PERM,
      message: `Initiator user already has an identity bound on platform "${targetPlatform}"`,
      httpStatus: HTTP_STATUS_CONFLICT,
      userMessageKey: 'runtime.identity.duplicatePlatform',
      userMessageParams: { platform: targetPlatform },
      details: { initiatorUserId, platform: targetPlatform },
    })
  }

  private async applyBindRedemptionInTx(
    consumed: ConsumedBindCode,
    input: RedeemBindCodeInput,
    now: number,
  ): Promise<UserId | null> {
    const memberRank = resolveDefaultMemberRank(
      this.ctx.config.getSnapshot().data.runtime.permissionLevels,
    )

    return this.ctx.db.transaction(async (trx) => {
      const initiator = await this.selectActiveInitiatorInTx(trx, consumed.initiatorUserId)
      assertInitiatorCanBind(initiator)

      const existing = await this.selectActiveAccountWithExecutor(
        trx,
        input.platform,
        input.platformUid,
      )
      if (existing !== null && existing.id === initiator.id) {
        throw new SessionUserError({
          code: IdentityErrorCode.SELF_BIND,
          domain: ErrorDomain.PERM,
          message: 'Cannot bind an identity to the same unified user account',
          httpStatus: HTTP_STATUS_CONFLICT,
          userMessageKey: 'runtime.identity.selfBind',
          details: { userId: initiator.id, platform: input.platform },
        })
      }

      await this.assertNoDuplicatePlatformBindInTx(
        trx,
        consumed.initiatorUserId,
        consumed.initiatorPlatform,
        input.platform,
      )
      if (existing === null) {
        await this.insertBoundIdentityInTx(trx, consumed.initiatorUserId, input, now)
        return null
      }
      return this.absorbShadowAccountInTx(trx, initiator, existing, input, memberRank, now)
    })
  }

  private async insertBoundIdentityInTx(
    trx: typeof this.ctx.db.kysely,
    userId: UserId,
    input: RedeemBindCodeInput,
    now: number,
  ): Promise<void> {
    await trx
      .insertInto('identities')
      .values({
        platform: input.platform,
        platform_uid: input.platformUid,
        user_id: userId,
        username: input.username ?? input.platformUid,
        avatar_url: input.avatarUrl ?? null,
        bound_at: now,
        updated_at: now,
      })
      .execute()
  }

  private async assertCanAbsorbShadowInTx(
    trx: typeof this.ctx.db.kysely,
    initiator: RawUserRow,
    existing: RawUserRow,
    memberRank: number,
  ): Promise<void> {
    const siblingLinks = await trx
      .selectFrom('identities')
      .select('platform')
      .where('user_id', '=', existing.id)
      .execute()

    const isPrivilegeEscalation = existing.level > initiator.level || existing.level > memberRank
    const isMultiPlatform = siblingLinks.length > 1
    const isRestrictedConsumer = isRestrictedAccount(existing)
    if (!isPrivilegeEscalation && !isMultiPlatform && !isRestrictedConsumer) return

    throw new SessionUserError({
      code: IdentityErrorCode.MERGE_CONFLICT,
      domain: ErrorDomain.PERM,
      message: 'Cannot silently merge a higher-privilege, multi-platform, or restricted account',
      httpStatus: HTTP_STATUS_CONFLICT,
      userMessageKey: 'runtime.identity.mergeConflict',
      details: {
        existingUserId: existing.id,
        existingLevel: existing.level,
        initiatorUserId: initiator.id,
        initiatorLevel: initiator.level,
      },
    })
  }

  private async absorbShadowAccountInTx(
    trx: typeof this.ctx.db.kysely,
    initiator: RawUserRow,
    existing: RawUserRow,
    input: RedeemBindCodeInput,
    memberRank: number,
    now: number,
  ): Promise<UserId> {
    await this.assertCanAbsorbShadowInTx(trx, initiator, existing, memberRank)

    await trx
      .updateTable('identities')
      .set({
        user_id: initiator.id,
        username: input.username ?? input.platformUid,
        avatar_url: input.avatarUrl ?? null,
        bound_at: now,
        updated_at: now,
      })
      .where('platform', '=', input.platform)
      .where('platform_uid', '=', input.platformUid)
      .execute()

    await trx
      .updateTable('users')
      .set({ deleted_at: now, updated_at: now })
      .where('id', '=', existing.id)
      .where('deleted_at', 'is', null)
      .execute()

    return asUserId(existing.id)
  }

  private async dispatchUserRemovedListeners(userId: UserId): Promise<void> {
    const snapshots = [...this.userRemovedListeners]
    if (snapshots.length === 0) return
    const outcomes = await Promise.allSettled(
      snapshots.map(async (listener) => {
        await listener(userId)
      }),
    )
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        this.ctx
          .logger(IDENTITY_LOGGER_SCOPE)
          .error({ err: outcome.reason, userId }, 'onUserRemoved downstream listener failed')
      }
    }
  }

  private async queryActiveAccountRow(
    platform: string,
    platformUid: string,
  ): Promise<RawAccountRow | null> {
    return this.selectActiveAccountWithExecutor(this.ctx.db.kysely, platform, platformUid)
  }

  private async selectActiveAccountWithExecutor(
    executor: typeof this.ctx.db.kysely,
    platform: string,
    platformUid: string,
  ): Promise<RawAccountRow | null> {
    const row = await executor
      .selectFrom('identities')
      .innerJoin('users', 'identities.user_id', 'users.id')
      .select([
        'users.id',
        'users.display_name',
        'users.level',
        'users.flags',
        'users.locale',
        'users.deleted_at',
        'users.created_at',
        'users.updated_at',
        'identities.username as identity_username',
        'identities.avatar_url as identity_avatar_url',
        'identities.updated_at as identity_updated_at',
      ])
      .where('identities.platform', '=', platform)
      .where('identities.platform_uid', '=', platformUid)
      .where('users.deleted_at', 'is', null)
      .executeTakeFirst()
    return row ?? null
  }

  private buildUnboundPrincipal(
    platform: string,
    platformUid: string,
    displayName: string,
    event: InboundMessageEvent,
    roles: readonly string[],
    levels: readonly PermissionLevelConfig[],
  ): Principal {
    const guestRank = resolveDefaultGuestRank(levels)
    return Object.freeze({
      userId: null,
      platform,
      platformUid,
      displayName,
      level: guestRank,
      levelId: resolveLevelIdForRank(guestRank, levels),
      flags: 0,
      locale: null,
      isBound: false,
      isSelf: event.author.isSelf,
      isBot: event.author.user.isBot,
      roles: Object.freeze([...roles]),
    })
  }

  private scheduleThrottledProfileRefresh(
    cacheKey: string,
    account: CachedAccountEntry,
    input: ResolveOrCreateAccountInput,
    now: number,
  ): void {
    const hasUsernameChange =
      input.displayName !== undefined && input.displayName !== account.identityUsername
    const hasAvatarChange =
      input.avatarUrl !== undefined && input.avatarUrl !== account.identityAvatarUrl
    if (!hasUsernameChange && !hasAvatarChange) return

    const minInterval = this.resolveProfileRefreshIntervalMs()
    const lastRefreshedAt = this.lastProfileRefreshAt.get(cacheKey) ?? account.identityUpdatedAt
    if (now - lastRefreshedAt < minInterval) {
      if (this.lastProfileRefreshAt.has(cacheKey)) {
        this.lastProfileRefreshAt.delete(cacheKey)
        this.lastProfileRefreshAt.set(cacheKey, lastRefreshedAt)
      }
      return
    }

    const snapshot: ProfileRefreshSnapshot = {
      previousRefreshAt: this.lastProfileRefreshAt.get(cacheKey),
      previousUsername: account.identityUsername,
      previousAvatarUrl: account.identityAvatarUrl,
      previousUpdatedAt: account.identityUpdatedAt,
    }
    const updateValues: {
      username?: string
      avatar_url?: string | null
      updated_at: number
    } = { updated_at: now }
    if (hasUsernameChange && input.displayName !== undefined) {
      updateValues.username = input.displayName
      account.identityUsername = input.displayName
    }
    if (hasAvatarChange) {
      const nextAvatarUrl = input.avatarUrl ?? null
      updateValues.avatar_url = nextAvatarUrl
      account.identityAvatarUrl = nextAvatarUrl
    }
    account.identityUpdatedAt = now
    this.recordProfileRefresh(cacheKey, now)

    this.persistProfileRefreshAsync(cacheKey, account, input, updateValues, now, snapshot)
  }

  private persistProfileRefreshAsync(
    cacheKey: string,
    account: CachedAccountEntry,
    input: ResolveOrCreateAccountInput,
    updateValues: { username?: string; avatar_url?: string | null; updated_at: number },
    refreshTimestamp: number,
    snapshot: ProfileRefreshSnapshot,
  ): void {
    void this.ctx.db
      .transaction(async (trx) => {
        await trx
          .updateTable('identities')
          .set(updateValues)
          .where('platform', '=', input.platform)
          .where('platform_uid', '=', input.platformUid)
          .execute()
      })
      .catch((error: unknown) => {
        this.restoreProfileRefreshSnapshot(cacheKey, account, refreshTimestamp, snapshot)
        this.ctx
          .logger(IDENTITY_LOGGER_SCOPE)
          .debug({ err: error, cacheKey }, 'throttled identity profile refresh failed')
      })
  }

  private restoreProfileRefreshSnapshot(
    cacheKey: string,
    account: CachedAccountEntry,
    refreshTimestamp: number,
    snapshot: ProfileRefreshSnapshot,
  ): void {
    if (this.lastProfileRefreshAt.get(cacheKey) === refreshTimestamp) {
      if (snapshot.previousRefreshAt === undefined) {
        this.lastProfileRefreshAt.delete(cacheKey)
      } else {
        this.lastProfileRefreshAt.set(cacheKey, snapshot.previousRefreshAt)
      }
    }
    if (account.identityUpdatedAt === refreshTimestamp) {
      account.identityUsername = snapshot.previousUsername
      account.identityAvatarUrl = snapshot.previousAvatarUrl
      account.identityUpdatedAt = snapshot.previousUpdatedAt
    }
  }

  private recordProfileRefresh(cacheKey: string, now: number): void {
    const maxSize = this.resolveCacheMaxSize()
    this.lastProfileRefreshAt.delete(cacheKey)
    if (this.lastProfileRefreshAt.size >= maxSize) {
      this.sweepExpiredProfileRefreshEntries(now)
    }
    while (this.lastProfileRefreshAt.size >= maxSize) {
      const oldestKey = this.lastProfileRefreshAt.keys().next().value
      if (oldestKey === undefined) break
      this.lastProfileRefreshAt.delete(oldestKey)
    }
    this.lastProfileRefreshAt.set(cacheKey, now)
  }

  private sweepExpiredProfileRefreshEntries(now: number): void {
    const minInterval = this.resolveProfileRefreshIntervalMs()
    for (const [cacheKey, refreshedAt] of this.lastProfileRefreshAt) {
      if (now - refreshedAt >= minInterval) {
        this.lastProfileRefreshAt.delete(cacheKey)
      }
    }
  }

  private getCachedAccount(cacheKey: string, now: number): CachedAccountEntry | null {
    const entry = this.accountCache.get(cacheKey)
    if (entry === undefined) return null
    if (entry.expiresAt <= now) {
      this.evictAccountKey(cacheKey)
      return null
    }
    // Refresh recency for LRU ordering.
    this.accountCache.delete(cacheKey)
    this.accountCache.set(cacheKey, entry)
    return entry
  }

  private setCachedAccount(cacheKey: string, entry: CachedAccountEntry): void {
    const maxSize = this.resolveCacheMaxSize()
    if (this.accountCache.has(cacheKey)) {
      this.accountCache.delete(cacheKey)
    } else if (this.accountCache.size >= maxSize) {
      const oldestKey = this.accountCache.keys().next().value
      if (oldestKey !== undefined) this.evictAccountKey(oldestKey)
    }

    this.accountCache.set(cacheKey, entry)
    let keysForUser = this.userCacheKeys.get(entry.user.id)
    if (keysForUser === undefined) {
      keysForUser = new Set<string>()
      this.userCacheKeys.set(entry.user.id, keysForUser)
    }
    keysForUser.add(cacheKey)
  }

  private evictAccountKey(cacheKey: string, shouldClearProfileRefresh = false): void {
    // Retain lastProfileRefreshAt on routine TTL/LRU eviction so refresh throttling survives cache churn.
    if (shouldClearProfileRefresh) {
      this.lastProfileRefreshAt.delete(cacheKey)
    }
    const existing = this.accountCache.get(cacheKey)
    if (existing === undefined) return
    this.accountCache.delete(cacheKey)
    const userKeys = this.userCacheKeys.get(existing.user.id)
    if (userKeys !== undefined) {
      userKeys.delete(cacheKey)
      if (userKeys.size === 0) this.userCacheKeys.delete(existing.user.id)
    }
  }

  private evictUserCache(userId: UserId): void {
    const keys = this.userCacheKeys.get(userId)
    if (keys === undefined) return
    for (const cacheKey of [...keys]) {
      this.accountCache.delete(cacheKey)
      this.lastProfileRefreshAt.delete(cacheKey)
    }
    this.userCacheKeys.delete(userId)
  }

  private evictByInvalidationKey(key: string): void {
    if (key === WILDCARD_INVALIDATION_KEY) {
      this.accountCache.clear()
      this.userCacheKeys.clear()
      this.lastProfileRefreshAt.clear()
      return
    }
    if (key.trim().length === 0) return
    if (this.accountCache.has(key) || this.lastProfileRefreshAt.has(key)) {
      this.evictAccountKey(key, true)
      return
    }
    this.evictUserCache(asUserId(key))
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private readRuntimeIdentityConfig(): RuntimeIdentityConfigExtension['identity'] {
    const runtime = this.ctx.config.getSnapshot().data
      .runtime as unknown as RuntimeIdentityConfigExtension
    return runtime.identity
  }

  private isAutoProvisionEnabled(): boolean {
    return (
      this.readRuntimeIdentityConfig()?.autoProvisionUser ?? this.options.autoProvisionUser ?? true
    )
  }

  private resolveCacheMaxSize(): number {
    return resolvePositiveInteger(
      this.readRuntimeIdentityConfig()?.cacheMaxSize ?? this.options.cacheMaxSize,
      DEFAULT_CACHE_MAX_SIZE,
    )
  }

  private resolveCacheTtlMs(): number {
    return resolvePositiveInteger(
      this.readRuntimeIdentityConfig()?.cacheTtlMs ?? this.options.cacheTtlMs,
      DEFAULT_CACHE_TTL_MS,
    )
  }

  private resolveBindCodeTtlMs(): number {
    return resolvePositiveInteger(
      this.readRuntimeIdentityConfig()?.bindCodeTtlMs ?? this.options.bindCodeTtlMs,
      DEFAULT_BIND_CODE_TTL_MS,
    )
  }

  private resolveProfileRefreshIntervalMs(): number {
    return resolvePositiveInteger(
      this.options.profileRefreshIntervalMs,
      DEFAULT_PROFILE_REFRESH_INTERVAL_MS,
    )
  }

  private async publishIdentityInvalidation(key: string, timestamp: number): Promise<void> {
    await this.ctx.db.invalidation.publish({
      entity: CacheInvalidationEntity.IDENTITY,
      key,
      originId: this.ctx.db.invalidation.originId,
      timestamp,
    })
  }

  /** @inheritdoc */
  async migratePlatformDomain(
    input: MigratePlatformDomainInput,
  ): Promise<MigratePlatformDomainResult> {
    const fromPlatform = input.fromPlatform.trim()
    const toPlatform = input.toPlatform.trim()
    const isDryRun = input.dryRun === true
    if (fromPlatform.length === 0 || toPlatform.length === 0 || fromPlatform === toPlatform) {
      return Object.freeze({
        dryRun: isDryRun,
        migratedCount: 0,
        mergedCount: 0,
        migratedUids: Object.freeze([]),
        mergedPairs: Object.freeze([]),
        rebindFailures: Object.freeze([]),
      })
    }

    const nowMs = input.nowMs ?? this.now()
    if (isDryRun) {
      return this.previewPlatformDomainMigration(fromPlatform, toPlatform, input.shouldMigrateUid)
    }

    const { migratedUids, mergedPairs, mergedCount } = await this.applyPlatformDomainMigration(
      fromPlatform,
      toPlatform,
      input.shouldMigrateUid,
      nowMs,
    )
    const migratedCount = migratedUids.length

    let rebindFailures: readonly IdentityMergeRebindFailure[] = Object.freeze([])
    if (migratedCount > 0 || mergedCount > 0) {
      this.evictByInvalidationKey(WILDCARD_INVALIDATION_KEY)
      await this.publishIdentityInvalidation(WILDCARD_INVALIDATION_KEY, nowMs)
      if (mergedCount > 0) {
        await this.ctx.db.invalidation.publish({
          entity: CacheInvalidationEntity.PERMISSION_POLICIES,
          key: WILDCARD_INVALIDATION_KEY,
          originId: this.ctx.db.invalidation.originId,
          timestamp: nowMs,
        })
      }
      this.ctx.logger(IDENTITY_LOGGER_SCOPE).info(
        {
          fromPlatform,
          toPlatform,
          migratedCount,
          mergedCount,
          migratedUids,
          mergedPairs,
        },
        'platform identity domain migration applied',
      )
      if (mergedPairs.length > 0) {
        const event: IdentityUsersMergedEvent = Object.freeze({
          fromPlatform,
          toPlatform,
          mergedPairs: Object.freeze([...mergedPairs]),
          timestamp: nowMs,
        })
        rebindFailures = await this.dispatchUsersMergedListeners(event)
      }
    }

    return Object.freeze({
      dryRun: false,
      migratedCount,
      mergedCount,
      migratedUids: Object.freeze(migratedUids),
      mergedPairs: Object.freeze(mergedPairs),
      rebindFailures,
    })
  }

  private async previewPlatformDomainMigration(
    fromPlatform: string,
    toPlatform: string,
    shouldMigrateUid: (platformUid: string) => boolean,
  ): Promise<MigratePlatformDomainResult> {
    const legacyRows = await this.ctx.db.kysely
      .selectFrom('identities')
      .select(['platform', 'platform_uid', 'user_id'])
      .where('platform', '=', fromPlatform)
      .execute()

    const migratedUids: string[] = []
    const mergedPairs: MergedUserPair[] = []
    let mergedCount = 0

    for (const legacy of legacyRows) {
      if (!shouldMigrateUid(legacy.platform_uid)) continue
      const existingTarget = await this.ctx.db.kysely
        .selectFrom('identities')
        .select(['user_id'])
        .where('platform', '=', toPlatform)
        .where('platform_uid', '=', legacy.platform_uid)
        .executeTakeFirst()

      if (existingTarget === undefined) {
        migratedUids.push(legacy.platform_uid)
        continue
      }
      if (existingTarget.user_id !== legacy.user_id) {
        mergedPairs.push(
          Object.freeze({
            fromUserId: asUserId(legacy.user_id),
            toUserId: asUserId(existingTarget.user_id),
            platformUid: legacy.platform_uid,
          }),
        )
      }
      mergedCount += 1
    }

    return Object.freeze({
      dryRun: true,
      migratedCount: migratedUids.length,
      mergedCount,
      migratedUids: Object.freeze(migratedUids),
      mergedPairs: Object.freeze(mergedPairs),
      rebindFailures: Object.freeze([]),
    })
  }

  private async applyPlatformDomainMigration(
    fromPlatform: string,
    toPlatform: string,
    shouldMigrateUid: (platformUid: string) => boolean,
    nowMs: number,
  ): Promise<{
    readonly migratedUids: string[]
    readonly mergedPairs: MergedUserPair[]
    readonly mergedCount: number
  }> {
    const migratedUids: string[] = []
    const mergedPairs: MergedUserPair[] = []
    let mergedCount = 0

    await this.ctx.db.transaction(async (trx) => {
      const legacyRows = await trx
        .selectFrom('identities')
        .select(['platform', 'platform_uid', 'user_id'])
        .where('platform', '=', fromPlatform)
        .execute()

      const candidates = legacyRows.filter((row) => shouldMigrateUid(row.platform_uid))
      for (const legacy of candidates) {
        const isMerged = await this.migrateOrMergeLegacyIdentityInTrx(
          trx,
          legacy,
          fromPlatform,
          toPlatform,
          nowMs,
          migratedUids,
          mergedPairs,
        )
        if (isMerged) mergedCount += 1
      }
    })

    return { migratedUids, mergedPairs, mergedCount }
  }

  private async migrateOrMergeLegacyIdentityInTrx(
    trx: Parameters<Parameters<typeof this.ctx.db.transaction>[0]>[0],
    legacy: { readonly platform_uid: string; readonly user_id: string },
    fromPlatform: string,
    toPlatform: string,
    nowMs: number,
    migratedUids: string[],
    mergedPairs: MergedUserPair[],
  ): Promise<boolean> {
    const existingTarget = await trx
      .selectFrom('identities')
      .select(['user_id'])
      .where('platform', '=', toPlatform)
      .where('platform_uid', '=', legacy.platform_uid)
      .executeTakeFirst()

    if (existingTarget === undefined) {
      await trx
        .updateTable('identities')
        .set({ platform: toPlatform, updated_at: nowMs })
        .where('platform', '=', fromPlatform)
        .where('platform_uid', '=', legacy.platform_uid)
        .execute()
      migratedUids.push(legacy.platform_uid)
      return false
    }

    const isSplitUser = existingTarget.user_id !== legacy.user_id
    if (isSplitUser) {
      await this.mergeSplitUserRowInTrx(
        trx,
        legacy.user_id,
        existingTarget.user_id,
        fromPlatform,
        nowMs,
      )
      mergedPairs.push(
        Object.freeze({
          fromUserId: asUserId(legacy.user_id),
          toUserId: asUserId(existingTarget.user_id),
          platformUid: legacy.platform_uid,
        }),
      )
    }

    await trx
      .deleteFrom('identities')
      .where('platform', '=', fromPlatform)
      .where('platform_uid', '=', legacy.platform_uid)
      .execute()

    if (isSplitUser) {
      await this.softDeleteOrphanedLegacyUserInTrx(trx, legacy.user_id, nowMs)
    }
    return true
  }

  private async softDeleteOrphanedLegacyUserInTrx(
    trx: Parameters<Parameters<typeof this.ctx.db.transaction>[0]>[0],
    legacyUserId: string,
    nowMs: number,
  ): Promise<void> {
    const remaining = await trx
      .selectFrom('identities')
      .select('platform_uid')
      .where('user_id', '=', legacyUserId)
      .executeTakeFirst()
    if (remaining !== undefined) return
    await trx
      .updateTable('users')
      .set({ deleted_at: nowMs, updated_at: nowMs })
      .where('id', '=', legacyUserId)
      .where('deleted_at', 'is', null)
      .execute()
  }

  private async mergeSplitUserRowInTrx(
    trx: Parameters<Parameters<typeof this.ctx.db.transaction>[0]>[0],
    legacyUserId: string,
    targetUserId: string,
    fromPlatform: string,
    nowMs: number,
  ): Promise<void> {
    const [legacyUser, targetUser] = await Promise.all([
      trx
        .selectFrom('users')
        .select(['id', 'level', 'flags', 'locale'])
        .where('id', '=', legacyUserId)
        .executeTakeFirst(),
      trx
        .selectFrom('users')
        .select(['id', 'level', 'flags', 'locale'])
        .where('id', '=', targetUserId)
        .executeTakeFirst(),
    ])

    if (legacyUser !== undefined && targetUser !== undefined) {
      await trx
        .updateTable('users')
        .set({
          level: Math.max(Number(legacyUser.level), Number(targetUser.level)),
          flags: Number(legacyUser.flags) | Number(targetUser.flags),
          locale: targetUser.locale ?? legacyUser.locale,
          updated_at: nowMs,
        })
        .where('id', '=', targetUserId)
        .execute()
    }

    await trx
      .updateTable('identities')
      .set({ user_id: targetUserId, updated_at: nowMs })
      .where('user_id', '=', legacyUserId)
      .where('platform', '!=', fromPlatform)
      .execute()

    const permissions = this.ctx.get(PERMISSIONS_SERVICE_KEY, true) as PermissionService | undefined
    if (permissions !== undefined && typeof permissions.rebindUserPolicies === 'function') {
      await permissions.rebindUserPolicies(legacyUserId, targetUserId, trx)
    }
  }
}
