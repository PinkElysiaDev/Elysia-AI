import { randomBytes, randomUUID } from 'node:crypto'
import {
  CacheInvalidationEntity,
  createBitwiseToggleExpression,
  UserFlag,
} from '@elysia-ai/database'
import {
  type Awaitable,
  asUserId,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type PermissionLevelConfig,
  Service,
  SessionUserError,
  type UserId,
} from '@elysia-ai/kernel'
import type { InboundMessageEvent } from '@elysia-ai/protocol'

const IDENTITY_SERVICE_KEY = 'identity' as const
const IDENTITY_LOGGER_SCOPE = 'identity'
const IDENTITY_EFFECT_LABEL = 'identity:lifecycle'
const DEFAULT_MEMBER_RANK = 10
const DEFAULT_GUEST_RANK = 0
const DEFAULT_CACHE_MAX_SIZE = 10_000
const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_BIND_CODE_TTL_MS = 300_000
const DEFAULT_PROFILE_REFRESH_INTERVAL_MS = 3_600_000
const BIND_SWEEP_INTERVAL_MS = 60_000
const BIND_CODE_RAW_LENGTH = 8
const BIND_CODE_GROUP_SIZE = 4
const BIND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_FAILED_BIND_ATTEMPTS = 5
const BIND_LOCKOUT_DURATION_MS = 600_000
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429

/** Re-exported user bitmask flags stored in `users.flags`. */
export { UserFlag }

/** Canonical error codes raised by {@link IdentityServiceImpl}. */
export const IdentityErrorCode = {
  MERGE_CONFLICT: 'PERM_IDENTITY_MERGE_CONFLICT',
  BIND_CODE_INVALID: 'PERM_IDENTITY_BIND_CODE_INVALID',
  BIND_RATE_LIMITED: 'PERM_IDENTITY_BIND_RATE_LIMITED',
  UNLINK_LAST_PRIVILEGED: 'PERM_IDENTITY_UNLINK_LAST_PRIVILEGED',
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

/** One-time high-entropy cross-platform bind verification ticket. */
export interface BindCodeTicket {
  readonly code: string
  readonly expiresAt: number
  readonly initiatorUserId: UserId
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

/** Result returned after a successful cross-platform bind code redemption. */
export interface RedeemBindCodeResult {
  readonly userId: UserId
  readonly mergedShadowUserId: UserId | null
}

/** Input payload for administratively linking a platform identity to an existing user. */
export interface LinkPlatformInput {
  readonly userId: UserId
  readonly platform: string
  readonly platformUid: string
  readonly username?: string
  readonly avatarUrl?: string | null
}

/** Optional configuration overrides passed when mounting {@link IdentityServiceImpl}. */
export interface IdentityServiceOptions {
  readonly autoProvisionUser?: boolean
  readonly cacheMaxSize?: number
  readonly cacheTtlMs?: number
  readonly bindCodeTtlMs?: number
  readonly profileRefreshIntervalMs?: number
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
  /** Issue a high-entropy single-use cross-platform bind verification code. */
  createBindCode(initiatorUserId: UserId, initiatorPlatform: string): Promise<BindCodeTicket>
  /** Redeem a bind verification code with brute-force lockout and privilege-merge protection. */
  redeemBindCode(input: RedeemBindCodeInput): Promise<RedeemBindCodeResult>
  /** Administratively link a platform identity to `userId`. */
  linkPlatform(input: LinkPlatformInput): Promise<IdentityLinkRecord>
  /** Physically unlink a platform identity (blocks unlinking a privileged user's final card). */
  unlinkPlatform(platform: string, platformUid: string): Promise<boolean>
  /** Update a user's sparse numeric permission level and invalidate caches. */
  setUserLevel(userId: UserId, level: number): Promise<void>
  /** Update a user's preferred BCP-47 locale and invalidate caches. */
  setUserLocale(userId: UserId, locale: string | null): Promise<void>
  /** Atomically set or clear bits in `users.flags` using SQL bitwise operations. */
  setUserFlag(userId: UserId, mask: number, enabled: boolean): Promise<void>
  /** Physically delete `identities`, soft-delete `users`, and emit `onUserRemoved` hooks. */
  removeUser(userId: UserId): Promise<void>
  /** Subscribe to post-commit user removal notifications for owning-service cleanup. */
  onUserRemoved(listener: (userId: UserId) => Awaitable<void>): Disposable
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
  readonly expiresAt: number
}

interface PendingBindCodeEntry {
  readonly ticket: BindCodeTicket
  readonly initiatorPlatform: string
}

interface FailedAttemptState {
  count: number
  lockedUntil: number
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

function buildAccountCacheKey(platform: string, platformUid: string): string {
  return `${encodeURIComponent(platform)}:${encodeURIComponent(platformUid)}`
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

function generateSecureBindCode(): string {
  const bytes = randomBytes(BIND_CODE_RAW_LENGTH)
  const chars: string[] = []
  for (let i = 0; i < BIND_CODE_RAW_LENGTH; i += 1) {
    const byteVal = bytes[i] ?? 0
    chars.push(BIND_CODE_ALPHABET[byteVal % BIND_CODE_ALPHABET.length] ?? 'A')
  }
  return `${chars.slice(0, BIND_CODE_GROUP_SIZE).join('')}-${chars.slice(BIND_CODE_GROUP_SIZE).join('')}`
}

function normalizeBindCodeInput(rawCode: string): string {
  return rawCode.trim().toUpperCase()
}

function resolveLevelIdForRank(rank: number, levels: readonly PermissionLevelConfig[]): string {
  const sorted = [...levels].sort((left, right) => left.rank - right.rank)
  const exact = sorted.find((lvl) => lvl.rank === rank)
  if (exact !== undefined) return exact.id

  let matchedId = rank <= 0 ? 'blocked' : 'member'
  for (const lvl of sorted) {
    if (lvl.rank <= rank) matchedId = lvl.id
  }
  return matchedId
}

function resolveDefaultMemberRank(levels: readonly PermissionLevelConfig[]): number {
  const member = levels.find((lvl) => lvl.tierAlias === 'member' || lvl.id === 'member')
  return member?.rank ?? DEFAULT_MEMBER_RANK
}

function resolveDefaultGuestRank(levels: readonly PermissionLevelConfig[]): number {
  const guest = levels.find((lvl) => lvl.tierAlias === 'guest' || lvl.id === 'guest')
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
  private readonly pendingBindCodes = new Map<string, PendingBindCodeEntry>()
  private readonly failedBindAttempts = new Map<string, FailedAttemptState>()
  private readonly userRemovedListeners = new Set<(userId: UserId) => Awaitable<void>>()

  /**
   * Construct an {@link IdentityServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context providing `config` and `db`.
   * @param options - Optional provisioning, cache, and bind-code TTL overrides.
   */
  constructor(ctx: Context, options?: IdentityServiceOptions) {
    super(ctx, IdentityServiceImpl.provide)
    this.options = options ?? {}
  }

  /**
   * Start periodic expired-bind-code cleanup and subscribe to cross-instance cache invalidation.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(() => {
      const sweepTimer = setInterval(() => {
        this.sweepExpiredBindState(Date.now())
      }, BIND_SWEEP_INTERVAL_MS)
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
        this.pendingBindCodes.clear()
        this.failedBindAttempts.clear()
        this.userRemovedListeners.clear()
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
    const cached = this.getCachedAccount(cacheKey, Date.now())
    if (cached !== null) return cached

    const row = await this.queryActiveAccountRow(platform, platformUid)
    if (row === null) return null
    const user = mapUserRow(row)
    this.setCachedAccount(cacheKey, user, Date.now())
    return user
  }

  /** @inheritdoc */
  async resolveOrCreateAccount(input: ResolveOrCreateAccountInput): Promise<UserRecord> {
    const cacheKey = buildAccountCacheKey(input.platform, input.platformUid)
    const now = Date.now()
    const cached = this.getCachedAccount(cacheKey, now)
    if (cached !== null) {
      this.scheduleThrottledProfileRefresh(cacheKey, cached, input, now)
      return cached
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

    const now = Date.now()
    this.sweepExpiredBindState(now)
    let code = generateSecureBindCode()
    while (this.pendingBindCodes.has(code)) {
      code = generateSecureBindCode()
    }
    const ticket: BindCodeTicket = Object.freeze({
      code,
      expiresAt: now + this.resolveBindCodeTtlMs(),
      initiatorUserId,
    })
    this.pendingBindCodes.set(code, { ticket, initiatorPlatform })
    return ticket
  }

  /** @inheritdoc */
  async redeemBindCode(input: RedeemBindCodeInput): Promise<RedeemBindCodeResult> {
    const now = Date.now()
    const attemptKey = buildAccountCacheKey(input.platform, input.platformUid)
    this.assertNotBindLocked(attemptKey, now)

    const normalizedCode = normalizeBindCodeInput(input.code)
    const entry = this.pendingBindCodes.get(normalizedCode)
    if (entry === undefined || entry.ticket.expiresAt <= now) {
      this.pendingBindCodes.delete(normalizedCode)
      this.recordFailedBindAttempt(attemptKey, now)
      throw new SessionUserError({
        code: IdentityErrorCode.BIND_CODE_INVALID,
        domain: ErrorDomain.PERM,
        message: 'Bind verification code is invalid or expired',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        userMessageKey: 'runtime.identity.bindCodeInvalid',
      })
    }

    // Consume single-use verification ticket immediately before DB transaction.
    this.pendingBindCodes.delete(normalizedCode)
    this.failedBindAttempts.delete(attemptKey)

    const mergedShadowUserId = await this.applyBindRedemptionInTx(
      entry.ticket.initiatorUserId,
      input,
      now,
    )

    this.evictAccountKey(attemptKey)
    this.evictUserCache(entry.ticket.initiatorUserId)
    if (mergedShadowUserId !== null) this.evictUserCache(mergedShadowUserId)
    await this.publishIdentityInvalidation(attemptKey, now)
    return Object.freeze({ userId: entry.ticket.initiatorUserId, mergedShadowUserId })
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
      boundAt: Date.now(),
    })
    await this.upsertIdentityLinkRow(record)

    const cacheKey = buildAccountCacheKey(record.platform, record.platformUid)
    this.evictAccountKey(cacheKey)
    this.evictUserCache(record.userId)
    await this.publishIdentityInvalidation(cacheKey, record.boundAt)
    return record
  }

  /** @inheritdoc */
  async unlinkPlatform(platform: string, platformUid: string): Promise<boolean> {
    const memberRank = resolveDefaultMemberRank(
      this.ctx.config.getSnapshot().data.runtime.permissionLevels,
    )
    const unlinkedUserId = await this.ctx.db.transaction(async (trx) => {
      const existing = await trx
        .selectFrom('identities')
        .innerJoin('users', 'identities.user_id', 'users.id')
        .select(['identities.user_id', 'users.level'])
        .where('identities.platform', '=', platform)
        .where('identities.platform_uid', '=', platformUid)
        .executeTakeFirst()

      if (existing === undefined) return null

      if (existing.level > memberRank) {
        const linkedRows = await trx
          .selectFrom('identities')
          .select('platform')
          .where('user_id', '=', existing.user_id)
          .execute()
        if (linkedRows.length <= 1) {
          throw new ElysiaError({
            code: IdentityErrorCode.UNLINK_LAST_PRIVILEGED,
            domain: ErrorDomain.PERM,
            message: 'Refusing to unlink the final platform identity of a privileged user',
            httpStatus: HTTP_STATUS_CONFLICT,
            details: { userId: existing.user_id, platform, platformUid },
          })
        }
      }

      await trx
        .deleteFrom('identities')
        .where('platform', '=', platform)
        .where('platform_uid', '=', platformUid)
        .execute()
      return asUserId(existing.user_id)
    })

    if (unlinkedUserId === null) return false
    const cacheKey = buildAccountCacheKey(platform, platformUid)
    this.evictAccountKey(cacheKey)
    this.evictUserCache(unlinkedUserId)
    await this.publishIdentityInvalidation(cacheKey, Date.now())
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
    const now = Date.now()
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
    const now = Date.now()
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
    const now = Date.now()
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
    const now = Date.now()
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

    for (const [code, entry] of this.pendingBindCodes) {
      if (entry.ticket.initiatorUserId === userId) {
        this.pendingBindCodes.delete(code)
      }
    }
    for (const key of releasedKeys) {
      this.evictAccountKey(key)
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
        })
        .onConflict((oc) =>
          oc.columns(['platform', 'platform_uid']).doUpdateSet({
            user_id: record.userId,
            username: record.username,
            avatar_url: record.avatarUrl,
            bound_at: record.boundAt,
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
    const now = Date.now()

    const user = await this.ctx.db.transaction(async (trx) => {
      const existing = await this.selectActiveAccountWithExecutor(
        trx,
        input.platform,
        input.platformUid,
      )
      if (existing !== null) return mapUserRow(existing)
      return this.insertProvisionedAccountInTx(trx, input, defaultRank, now)
    })

    this.setCachedAccount(cacheKey, user, now)
    this.lastProfileRefreshAt.set(cacheKey, now)
    return user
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
      })
      .onConflict((oc) => oc.columns(['platform', 'platform_uid']).doNothing())
      .execute()
  }

  private async insertProvisionedAccountInTx(
    trx: typeof this.ctx.db.kysely,
    input: ResolveOrCreateAccountInput,
    defaultRank: number,
    now: number,
  ): Promise<UserRecord> {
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
    if (winner.id !== candidateUserId) {
      await trx.deleteFrom('users').where('id', '=', candidateUserId).execute()
    }
    return mapUserRow(winner)
  }

  private async assertActiveInitiatorInTx(
    trx: typeof this.ctx.db.kysely,
    initiatorUserId: UserId,
  ): Promise<void> {
    const activeInitiator = await trx
      .selectFrom('users')
      .select('id')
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
  }

  private async applyBindRedemptionInTx(
    initiatorUserId: UserId,
    input: RedeemBindCodeInput,
    now: number,
  ): Promise<UserId | null> {
    const memberRank = resolveDefaultMemberRank(
      this.ctx.config.getSnapshot().data.runtime.permissionLevels,
    )
    const username = input.username ?? input.platformUid
    const avatarUrl = input.avatarUrl ?? null

    return this.ctx.db.transaction(async (trx) => {
      await this.assertActiveInitiatorInTx(trx, initiatorUserId)

      const existing = await this.selectActiveAccountWithExecutor(
        trx,
        input.platform,
        input.platformUid,
      )
      if (existing === null) {
        await trx
          .insertInto('identities')
          .values({
            platform: input.platform,
            platform_uid: input.platformUid,
            user_id: initiatorUserId,
            username,
            avatar_url: avatarUrl,
            bound_at: now,
          })
          .execute()
        return null
      }
      if (existing.id === initiatorUserId) return null
      return this.absorbShadowAccountInTx(trx, existing, initiatorUserId, input, memberRank, now)
    })
  }

  private async absorbShadowAccountInTx(
    trx: typeof this.ctx.db.kysely,
    existing: RawUserRow,
    initiatorUserId: UserId,
    input: RedeemBindCodeInput,
    memberRank: number,
    now: number,
  ): Promise<UserId> {
    const siblingLinks = await trx
      .selectFrom('identities')
      .select('platform')
      .where('user_id', '=', existing.id)
      .execute()

    if (existing.level > memberRank || siblingLinks.length > 1) {
      throw new SessionUserError({
        code: IdentityErrorCode.MERGE_CONFLICT,
        domain: ErrorDomain.PERM,
        message: 'Cannot silently merge a privileged or multi-platform account',
        httpStatus: HTTP_STATUS_CONFLICT,
        userMessageKey: 'runtime.identity.mergeConflict',
        details: { existingUserId: existing.id, initiatorUserId },
      })
    }

    await trx
      .updateTable('identities')
      .set({
        user_id: initiatorUserId,
        username: input.username ?? input.platformUid,
        avatar_url: input.avatarUrl ?? null,
        bound_at: now,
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
  ): Promise<RawUserRow | null> {
    return this.selectActiveAccountWithExecutor(this.ctx.db.kysely, platform, platformUid)
  }

  private async selectActiveAccountWithExecutor(
    executor: typeof this.ctx.db.kysely,
    platform: string,
    platformUid: string,
  ): Promise<RawUserRow | null> {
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
    cached: UserRecord,
    input: ResolveOrCreateAccountInput,
    now: number,
  ): void {
    const nextName = input.displayName
    if (nextName === undefined || nextName === cached.displayName) return
    const minInterval = this.options.profileRefreshIntervalMs ?? DEFAULT_PROFILE_REFRESH_INTERVAL_MS
    const lastRefresh = this.lastProfileRefreshAt.get(cacheKey) ?? 0
    if (now - lastRefresh < minInterval) return
    this.lastProfileRefreshAt.set(cacheKey, now)

    void this.ctx.db
      .transaction(async (trx) => {
        await trx
          .updateTable('identities')
          .set({ username: nextName, avatar_url: input.avatarUrl ?? null })
          .where('platform', '=', input.platform)
          .where('platform_uid', '=', input.platformUid)
          .execute()
      })
      .catch((error: unknown) => {
        this.ctx
          .logger(IDENTITY_LOGGER_SCOPE)
          .debug({ err: error, cacheKey }, 'throttled identity profile refresh failed')
      })
  }

  private getCachedAccount(cacheKey: string, now: number): UserRecord | null {
    const entry = this.accountCache.get(cacheKey)
    if (entry === undefined) return null
    if (entry.expiresAt <= now) {
      this.evictAccountKey(cacheKey)
      return null
    }
    // Refresh recency for LRU ordering.
    this.accountCache.delete(cacheKey)
    this.accountCache.set(cacheKey, entry)
    return entry.user
  }

  private setCachedAccount(cacheKey: string, user: UserRecord, now: number): void {
    const maxSize = this.resolveCacheMaxSize()
    if (this.accountCache.has(cacheKey)) {
      this.accountCache.delete(cacheKey)
    } else if (this.accountCache.size >= maxSize) {
      const oldestKey = this.accountCache.keys().next().value
      if (oldestKey !== undefined) this.evictAccountKey(oldestKey)
    }

    this.accountCache.set(cacheKey, { user, expiresAt: now + this.resolveCacheTtlMs() })
    let keysForUser = this.userCacheKeys.get(user.id)
    if (keysForUser === undefined) {
      keysForUser = new Set<string>()
      this.userCacheKeys.set(user.id, keysForUser)
    }
    keysForUser.add(cacheKey)
  }

  private evictAccountKey(cacheKey: string): void {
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
    }
    this.userCacheKeys.delete(userId)
  }

  private evictByInvalidationKey(key: string): void {
    if (key === '*') {
      this.accountCache.clear()
      this.userCacheKeys.clear()
      return
    }
    if (key.trim().length === 0) return
    if (this.accountCache.has(key)) {
      this.evictAccountKey(key)
      return
    }
    this.evictUserCache(asUserId(key))
  }

  private assertNotBindLocked(attemptKey: string, now: number): void {
    const state = this.failedBindAttempts.get(attemptKey)
    if (state === undefined) return
    if (state.lockedUntil > now) {
      throw new SessionUserError({
        code: IdentityErrorCode.BIND_RATE_LIMITED,
        domain: ErrorDomain.PERM,
        message: 'Too many failed bind attempts; temporarily locked',
        httpStatus: HTTP_STATUS_TOO_MANY_REQUESTS,
        userMessageKey: 'runtime.identity.bindRateLimited',
        userMessageParams: { retryAfterMs: state.lockedUntil - now },
        details: { attemptKey, lockedUntil: state.lockedUntil },
      })
    }
    if (state.lockedUntil > 0 && state.lockedUntil <= now) {
      this.failedBindAttempts.delete(attemptKey)
    }
  }

  private recordFailedBindAttempt(attemptKey: string, now: number): void {
    const state = this.failedBindAttempts.get(attemptKey) ?? { count: 0, lockedUntil: 0 }
    state.count += 1
    if (state.count >= MAX_FAILED_BIND_ATTEMPTS) {
      state.lockedUntil = now + BIND_LOCKOUT_DURATION_MS
      this.ctx
        .logger(IDENTITY_LOGGER_SCOPE)
        .warn(
          { attemptKey, failedAttempts: state.count },
          'bind code brute-force lockout triggered',
        )
    }
    this.failedBindAttempts.set(attemptKey, state)
  }

  private sweepExpiredBindState(now: number): void {
    for (const [code, entry] of this.pendingBindCodes) {
      if (entry.ticket.expiresAt <= now) this.pendingBindCodes.delete(code)
    }
    for (const [key, state] of this.failedBindAttempts) {
      if (state.lockedUntil > 0 && state.lockedUntil <= now) {
        this.failedBindAttempts.delete(key)
      }
    }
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

  private resolvePositiveNumber(candidate: number | undefined, fallback: number): number {
    if (candidate === undefined || !Number.isFinite(candidate)) return fallback
    const truncated = Math.trunc(candidate)
    return truncated >= 1 ? truncated : fallback
  }

  private resolveCacheMaxSize(): number {
    return this.resolvePositiveNumber(
      this.readRuntimeIdentityConfig()?.cacheMaxSize ?? this.options.cacheMaxSize,
      DEFAULT_CACHE_MAX_SIZE,
    )
  }

  private resolveCacheTtlMs(): number {
    return this.resolvePositiveNumber(
      this.readRuntimeIdentityConfig()?.cacheTtlMs ?? this.options.cacheTtlMs,
      DEFAULT_CACHE_TTL_MS,
    )
  }

  private resolveBindCodeTtlMs(): number {
    return this.resolvePositiveNumber(
      this.readRuntimeIdentityConfig()?.bindCodeTtlMs ?? this.options.bindCodeTtlMs,
      DEFAULT_BIND_CODE_TTL_MS,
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
}
