import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  ElysiaError,
  type ElysiaRootConfig,
  type KernelHandle,
  RootChildGroup,
  Service,
  SessionUserError,
  ShutdownReason,
  type UserId,
} from '@elysia-ai/kernel'
import { ChannelType, h, type InboundMessageEvent } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IdentityErrorCode,
  IdentityServiceImpl,
  type IdentityServiceOptions,
  UserFlag,
} from '../src/identity/service.ts'
import {
  PermissionServiceImpl,
  PolicyScopeType,
  PolicySubjectType,
} from '../src/permissions/service.ts'

const MEMBER_RANK = 10
const ADMIN_RANK = 100
const CONCURRENT_FLAG_WRITERS = 20
const MAX_FAILED_ATTEMPTS = 5
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const PROFILE_CACHE_TTL_MS = 60_000
const PROFILE_REFRESH_INTERVAL_MS = 3_600_000
const BASE_PROFILE_EPOCH_MS = 1_700_000_000_000
const PROFILE_POLL_TIMEOUT_MS = 2_000
const PROFILE_POLL_INTERVAL_MS = 10
const SHORT_ASYNC_SETTLE_MS = 20
const ONE_SECOND_MS = 1_000

interface IdentityProfileRow {
  readonly username: string
  readonly avatar_url: string | null
  readonly updated_at: number
}

async function readIdentityProfileRow(
  kernel: KernelHandle,
  platform: string,
  platformUid: string,
): Promise<IdentityProfileRow> {
  return kernel.root.db.kysely
    .selectFrom('identities')
    .select(['username', 'avatar_url', 'updated_at'])
    .where('platform', '=', platform)
    .where('platform_uid', '=', platformUid)
    .executeTakeFirstOrThrow()
}

async function waitForIdentityProfileRow(
  kernel: KernelHandle,
  platform: string,
  platformUid: string,
  predicate: (row: IdentityProfileRow) => boolean,
): Promise<IdentityProfileRow> {
  const deadline = Date.now() + PROFILE_POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    const row = await readIdentityProfileRow(kernel, platform, platformUid)
    if (predicate(row)) return row
    await new Promise((resolve) => setTimeout(resolve, PROFILE_POLL_INTERVAL_MS))
  }
  return readIdentityProfileRow(kernel, platform, platformUid)
}

function createTestRootConfig(): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [
        { id: 'blocked', label: 'Blocked', rank: 0 },
        { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
        { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
      ],
      defaultChannelRouting: {
        mode: 'shared',
        fallback: 'claim',
        allowMentionOverride: true,
        failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
      },
      log: { level: 'error', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
      shutdown: { drainTimeoutMs: DEFAULT_DRAIN_MS, hardTimeoutMs: DEFAULT_HARD_MS },
    },
    database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
    webui: { enabled: false, host: '127.0.0.1', port: DEFAULT_WEBUI_PORT, auth: { mode: 'token' } },
    agent: {
      defaultModel: 'anthropic/claude-sonnet-4-5',
      maxStepsPerTurn: DEFAULT_MAX_STEPS,
      maxConcurrentTurns: DEFAULT_MAX_TURNS,
      defaultTemperature: DEFAULT_TEMPERATURE,
      toolsSecurity: { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
    },
    entries: [],
  }
}

class StubIdentityConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context, config: ElysiaRootConfig) {
    super(ctx, StubIdentityConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'identity-test',
      loadedAt: Date.now(),
      data: config,
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'identity-test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

function createInboundMessageEvent(overrides: {
  readonly platform: string
  readonly userId: string
  readonly name?: string
  readonly isBot?: boolean
  readonly isSelf?: boolean
  readonly isAnonymous?: boolean
  readonly roles?: readonly string[]
}): InboundMessageEvent {
  const user = {
    id: overrides.userId,
    name: overrides.name ?? `user-${overrides.userId}`,
    isBot: overrides.isBot ?? false,
  }
  const author = {
    user,
    member: overrides.roles !== undefined ? { user, roles: overrides.roles } : undefined,
    isSelf: overrides.isSelf ?? false,
  }
  const channel = { id: 'ch_1', type: ChannelType.TEXT, guildId: 'g_1' }
  return {
    type: 'message',
    eventId: `evt-${overrides.platform}-${overrides.userId}`,
    platform: overrides.platform,
    botId: 'bot_1',
    timestamp: Date.now(),
    target: {
      platform: overrides.platform,
      botId: 'bot_1',
      channelId: 'ch_1',
      guildId: 'g_1',
      isDirect: false,
    },
    message: {
      id: 'msg_1',
      elements: [h.text('hello')],
      text: 'hello',
      channel,
      author,
      createdAt: Date.now(),
    },
    author,
    isAnonymous: overrides.isAnonymous,
  }
}

describe('IdentityService single-flight provisioning, golden removal, atomic flags, and anti-hijack bind', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const kernel = kernels.pop()
      if (kernel !== undefined) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    }
  })

  async function setupIdentityStack(options?: IdentityServiceOptions) {
    const kernel = createKernel({
      rootDir: '/virtual/identity-test',
      logDestination: { write() {} },
    })
    kernels.push(kernel)
    await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      StubIdentityConfigService,
      createTestRootConfig(),
    )
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl, options)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    const identity = kernel.root.get('identity', true) as IdentityServiceImpl
    const permissions = kernel.root.get('permissions', true) as PermissionServiceImpl
    return { kernel, identity, permissions }
  }

  it('coalesces concurrent resolveOrCreateAccount and resolvePrincipal calls with zero orphan rows', async () => {
    const { kernel, identity } = await setupIdentityStack()
    const event = createInboundMessageEvent({
      platform: 'bililive-open',
      userId: 'open_999',
      name: '观众小蓝',
    })

    const concurrentResults = await Promise.all([
      identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'open_999',
        displayName: '观众小蓝',
      }),
      identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'open_999',
        displayName: '观众小蓝',
      }),
      identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'open_999',
        displayName: '观众小蓝',
      }),
      identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'open_999',
        displayName: '观众小蓝',
      }),
      identity.resolvePrincipal(event),
      identity.resolvePrincipal(event),
      identity.resolvePrincipal(event),
      identity.resolvePrincipal(event),
    ])

    const accountIds = concurrentResults.slice(0, 4).map((record) => (record as { id: string }).id)
    const principalIds = concurrentResults
      .slice(4)
      .map((principal) => (principal as { userId: string | null }).userId)
    const uniqueIds = new Set([...accountIds, ...principalIds])
    expect(uniqueIds.size).toBe(1)

    const userRows = await kernel.root.db.kysely.selectFrom('users').selectAll().execute()
    const identityRows = await kernel.root.db.kysely.selectFrom('identities').selectAll().execute()
    expect(userRows.length).toBe(1)
    expect(identityRows.length).toBe(1)

    // Updating level immediately invalidates cache
    const userId = accountIds[0] as UserId
    await identity.setUserLevel(userId, ADMIN_RANK)
    const upgraded = await identity.resolvePrincipal(event)
    expect(upgraded.level).toBe(ADMIN_RANK)
    expect(upgraded.levelId).toBe('admin')
  })

  it('physically deletes identities, soft-deletes users, triggers onUserRemoved, and prevents ghost resurrection', async () => {
    const { kernel, identity, permissions } = await setupIdentityStack()
    const qqEvent = createInboundMessageEvent({ platform: 'onebot', userId: 'qq_10001' })
    const principalA = await identity.resolvePrincipal(qqEvent)
    expect(principalA.userId).not.toBeNull()
    const userAId = principalA.userId as UserId

    await identity.linkPlatform({
      userId: userAId,
      platform: 'telegram',
      platformUid: 'tg_20002',
      username: 'alice_tg',
    })
    await identity.setUserLevel(userAId, ADMIN_RANK)

    await permissions.grant({
      subjectType: PolicySubjectType.USER,
      subjectId: userAId,
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'ops.deploy',
    })

    const observedRemovals: UserId[] = []
    identity.onUserRemoved(() => {
      throw new Error('simulated downstream plugin failure')
    })
    identity.onUserRemoved((removedId) => {
      observedRemovals.push(removedId)
    })

    await identity.removeUser(userAId)

    // identities physically deleted; users soft-deleted; permission_policies cleaned via hook
    const remainingIdentities = await kernel.root.db.kysely
      .selectFrom('identities')
      .selectAll()
      .where('user_id', '=', userAId)
      .execute()
    expect(remainingIdentities.length).toBe(0)

    const softDeletedRow = await kernel.root.db.kysely
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userAId)
      .executeTakeFirst()
    expect(softDeletedRow).toBeDefined()
    expect(softDeletedRow?.deleted_at).not.toBeNull()
    expect(await identity.getUser(userAId)).toBeNull()
    expect(observedRemovals).toEqual([userAId])

    const remainingPolicies = await permissions.listPolicies({
      subjectType: PolicySubjectType.USER,
      subjectId: userAId,
    })
    expect(remainingPolicies.items.length).toBe(0)

    // Original QQ ID re-appearing provisions a fresh member without PK collision or privilege resurrection
    const freshPrincipal = await identity.resolvePrincipal(qqEvent)
    expect(freshPrincipal.userId).not.toBeNull()
    expect(freshPrincipal.userId).not.toBe(userAId)
    expect(freshPrincipal.level).toBe(MEMBER_RANK)
  })

  it('performs 20-way concurrent SQL atomic bitwise flag updates with zero lost updates', async () => {
    const { identity } = await setupIdentityStack()
    const user = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq_flags',
    })

    const tasks: Promise<void>[] = []
    for (let i = 0; i < CONCURRENT_FLAG_WRITERS; i += 1) {
      const bitMask = i % 2 === 0 ? UserFlag.BANNED : UserFlag.BETA_TESTER
      tasks.push(identity.setUserFlag(user.id, bitMask, true))
    }
    await Promise.all(tasks)

    const updated = await identity.getUser(user.id)
    expect(updated?.flags).toBe(UserFlag.BANNED | UserFlag.BETA_TESTER)

    // Clear BANNED bit while concurrently setting BYPASS_RATE_LIMIT
    await Promise.all([
      identity.setUserFlag(user.id, UserFlag.BANNED, false),
      identity.setUserFlag(user.id, UserFlag.BYPASS_RATE_LIMIT, true),
    ])
    const finalUser = await identity.getUser(user.id)
    expect(finalUser?.flags).toBe(UserFlag.BETA_TESTER | UserFlag.BYPASS_RATE_LIMIT)
  })

  it('enforces anti-hijack bind flow, replay rejection, brute-force lockout, merge guard, and safe unlink', async () => {
    const { identity } = await setupIdentityStack()
    const tgUser = await identity.resolveOrCreateAccount({
      platform: 'telegram',
      platformUid: 'tg_admin',
      displayName: 'Admin Alice',
    })
    await identity.setUserLevel(tgUser.id, ADMIN_RANK)

    // Unlinking an admin's last remaining platform identity is forbidden
    let unlinkErr: unknown
    try {
      await identity.unlinkPlatform('telegram', 'tg_admin')
    } catch (error: unknown) {
      unlinkErr = error
    }
    expect(unlinkErr).toBeInstanceOf(ElysiaError)
    expect((unlinkErr as ElysiaError).code).toBe(IdentityErrorCode.UNLINK_LAST_PRIVILEGED)

    // Issue single-use bind code and redeem from QQ
    const ticket = await identity.createBindCode(tgUser.id, 'telegram')
    expect(ticket.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)

    const redeemed = await identity.redeemBindCode({
      code: ticket.code.toLowerCase(),
      platform: 'onebot',
      platformUid: 'qq_secondary',
      username: 'AliceQQ',
    })
    expect(redeemed.userId).toBe(tgUser.id)
    expect(redeemed.mergedShadowUserId).toBeNull()

    const qqPrincipal = await identity.resolvePrincipal(
      createInboundMessageEvent({ platform: 'onebot', userId: 'qq_secondary' }),
    )
    expect(qqPrincipal.userId).toBe(tgUser.id)
    expect(qqPrincipal.level).toBe(ADMIN_RANK)

    // Replay of the same code fails immediately
    let replayErr: unknown
    try {
      await identity.redeemBindCode({
        code: ticket.code,
        platform: 'discord',
        platformUid: 'attacker_1',
      })
    } catch (error: unknown) {
      replayErr = error
    }
    expect(replayErr).toBeInstanceOf(SessionUserError)
    expect((replayErr as SessionUserError).code).toBe(IdentityErrorCode.BIND_CODE_INVALID)

    // 5 consecutive invalid guesses lock out the attacker
    for (let attempt = 1; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) {
      await expect(
        identity.redeemBindCode({
          code: 'XXXX-YYYY',
          platform: 'discord',
          platformUid: 'attacker_1',
        }),
      ).rejects.toThrow(SessionUserError)
    }
    let lockedErr: unknown
    try {
      await identity.redeemBindCode({
        code: 'XXXX-YYYY',
        platform: 'discord',
        platformUid: 'attacker_1',
      })
    } catch (error: unknown) {
      lockedErr = error
    }
    expect(lockedErr).toBeInstanceOf(SessionUserError)
    expect((lockedErr as SessionUserError).code).toBe(IdentityErrorCode.BIND_RATE_LIMITED)

    // Privileged target cannot be silently absorbed by a bind code
    const otherAdmin = await identity.resolveOrCreateAccount({
      platform: 'discord',
      platformUid: 'dc_admin',
    })
    await identity.setUserLevel(otherAdmin.id, ADMIN_RANK)
    const secondTicket = await identity.createBindCode(tgUser.id, 'telegram')

    let mergeErr: unknown
    try {
      await identity.redeemBindCode({
        code: secondTicket.code,
        platform: 'discord',
        platformUid: 'dc_admin',
      })
    } catch (error: unknown) {
      mergeErr = error
    }
    expect(mergeErr).toBeInstanceOf(SessionUserError)
    expect((mergeErr as SessionUserError).code).toBe(IdentityErrorCode.MERGE_CONFLICT)

    // Now that tgUser has 2 links, unlinking one succeeds cleanly
    expect(await identity.unlinkPlatform('onebot', 'qq_secondary')).toBe(true)
    expect((await identity.listIdentities(tgUser.id)).length).toBe(1)

    // Redeeming a bind code from a pre-existing shadow member merges and soft-deletes the shadow user
    const shadowMember = await identity.resolveOrCreateAccount({
      platform: 'lark',
      platformUid: 'lark_shadow_1',
    })
    const thirdTicket = await identity.createBindCode(tgUser.id, 'telegram')
    const mergedResult = await identity.redeemBindCode({
      code: thirdTicket.code,
      platform: 'lark',
      platformUid: 'lark_shadow_1',
    })
    expect(mergedResult.userId).toBe(tgUser.id)
    expect(mergedResult.mergedShadowUserId).toBe(shadowMember.id)
    expect(await identity.getUser(shadowMember.id)).toBeNull()

    await identity.setUserLocale(tgUser.id, 'ja-JP')
    expect((await identity.getUser(tgUser.id))?.locale).toBe('ja-JP')

    // Removing an initiator invalidates pending bind codes and never bricks target platform accounts
    const doomedUser = await identity.resolveOrCreateAccount({
      platform: 'telegram',
      platformUid: 'tg_doomed',
    })
    const staleTicket = await identity.createBindCode(doomedUser.id, 'telegram')
    await identity.removeUser(doomedUser.id)

    await expect(
      identity.redeemBindCode({
        code: staleTicket.code,
        platform: 'onebot',
        platformUid: 'qq_victim',
      }),
    ).rejects.toThrow(SessionUserError)

    const victimAccount = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq_victim',
    })
    expect(victimAccount.id).not.toBe(doomedUser.id)

    // Colon delimiter inside platform / platformUid must not collide in LRU cache keys
    const accountColonA = await identity.resolveOrCreateAccount({
      platform: 'a:b',
      platformUid: 'c',
    })
    const accountColonB = await identity.resolveOrCreateAccount({
      platform: 'a',
      platformUid: 'b:c',
    })
    expect(accountColonA.id).not.toBe(accountColonB.id)
  })

  it('skips DB provisioning for anonymous events and when autoProvisionUser is false', async () => {
    const { kernel, identity } = await setupIdentityStack({ autoProvisionUser: false })
    const normalEvent = createInboundMessageEvent({ platform: 'onebot', userId: 'qq_guest' })
    const guestPrincipal = await identity.resolvePrincipal(normalEvent)
    expect(guestPrincipal.userId).toBeNull()
    expect(guestPrincipal.isBound).toBe(false)

    const anonEvent = createInboundMessageEvent({
      platform: 'onebot',
      userId: 'qq_anon',
      isAnonymous: true,
    })
    const anonPrincipal = await identity.resolvePrincipal(anonEvent)
    expect(anonPrincipal.userId).toBeNull()
    expect(anonPrincipal.isBound).toBe(false)

    const usersCount = await kernel.root.db.kysely.selectFrom('users').selectAll().execute()
    expect(usersCount.length).toBe(0)
  })

  it('lists active non-banned privileged identities via listAdminIdentities(minRank)', async () => {
    const { kernel, identity } = await setupIdentityStack()
    const member = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-member',
      displayName: 'Member',
    })
    const admin = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-admin',
      displayName: 'Admin',
    })
    const owner = await identity.resolveOrCreateAccount({
      platform: 'discord',
      platformUid: 'dc-owner',
      displayName: 'Owner',
    })
    const bannedAdmin = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-banned',
      displayName: 'BannedAdmin',
    })
    const deletedAdmin = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-deleted',
      displayName: 'DeletedAdmin',
    })

    await identity.setUserLevel(member.id, MEMBER_RANK)
    await identity.setUserLevel(admin.id, ADMIN_RANK)
    await identity.setUserLevel(owner.id, ADMIN_RANK + 100)
    await identity.setUserLevel(bannedAdmin.id, ADMIN_RANK)
    await identity.setUserFlag(bannedAdmin.id, UserFlag.BANNED, true)
    await identity.setUserLevel(deletedAdmin.id, ADMIN_RANK)
    await kernel.root.db.kysely
      .updateTable('users')
      .set({ deleted_at: Date.now() })
      .where('id', '=', deletedAdmin.id)
      .execute()

    const admins = await identity.listAdminIdentities(ADMIN_RANK)
    expect(
      admins.map((admin) => ({ userId: admin.userId, platformUid: admin.platformUid })),
    ).toEqual([
      { userId: owner.id, platformUid: 'dc-owner' },
      { userId: admin.id, platformUid: 'qq-admin' },
    ])
  })

  it('supports dryRun, conflict merging, idempotency, and identity/users-merged event emission in migratePlatformDomain (R3-N12)', async () => {
    const { kernel, identity } = await setupIdentityStack()

    const webUser = await identity.resolveOrCreateAccount({
      platform: 'bililive',
      platformUid: '998877',
      displayName: 'WebUidUser',
    })
    const cleanLegacy = await identity.resolveOrCreateAccount({
      platform: 'bililive',
      platformUid: 'open_clean_1',
      displayName: 'CleanLegacy',
    })
    const splitLegacy = await identity.resolveOrCreateAccount({
      platform: 'bililive',
      platformUid: 'open_conflict_2',
      displayName: 'SplitLegacy',
    })
    await identity.setUserLevel(splitLegacy.id, ADMIN_RANK)
    await identity.setUserFlag(splitLegacy.id, UserFlag.BYPASS_RATE_LIMIT, true)
    await identity.setUserLocale(splitLegacy.id, 'ja-JP')

    const splitTarget = await identity.resolveOrCreateAccount({
      platform: 'bililive-open',
      platformUid: 'open_conflict_2',
      displayName: 'SplitTarget',
    })
    await identity.setUserFlag(splitTarget.id, UserFlag.BETA_TESTER, true)

    const emittedEvents: unknown[] = []
    kernel.root.on('identity/users-merged', (event) => {
      emittedEvents.push(event)
    })

    const isOpenId = (uid: string) => !/^\d+$/.test(uid)
    const preview = await identity.migratePlatformDomain({
      fromPlatform: 'bililive',
      toPlatform: 'bililive-open',
      shouldMigrateUid: isOpenId,
      dryRun: true,
    })
    expect(preview).toEqual({
      dryRun: true,
      migratedCount: 1,
      mergedCount: 1,
      migratedUids: ['open_clean_1'],
      mergedPairs: [
        { fromUserId: splitLegacy.id, toUserId: splitTarget.id, platformUid: 'open_conflict_2' },
      ],
      rebindFailures: [],
    })
    expect(emittedEvents).toHaveLength(0)

    // Verify dryRun left DB untouched
    expect((await identity.resolveAccount('bililive', 'open_clean_1'))?.id).toBe(cleanLegacy.id)

    const applied = await identity.migratePlatformDomain({
      fromPlatform: 'bililive',
      toPlatform: 'bililive-open',
      shouldMigrateUid: isOpenId,
      nowMs: 1_700_000_500_000,
    })
    expect(applied.dryRun).toBe(false)
    expect(applied.migratedCount).toBe(1)
    expect(applied.mergedCount).toBe(1)
    expect(applied.mergedPairs).toEqual([
      { fromUserId: splitLegacy.id, toUserId: splitTarget.id, platformUid: 'open_conflict_2' },
    ])
    expect(emittedEvents).toEqual([
      {
        fromPlatform: 'bililive',
        toPlatform: 'bililive-open',
        mergedPairs: [
          { fromUserId: splitLegacy.id, toUserId: splitTarget.id, platformUid: 'open_conflict_2' },
        ],
        timestamp: 1_700_000_500_000,
      },
    ])

    // Surviving user gets max level, OR flags, preserved locale; legacy split user is soft-deleted
    const surviving = await identity.getUser(splitTarget.id)
    expect(surviving?.level).toBe(ADMIN_RANK)
    expect(surviving?.flags).toBe(UserFlag.BYPASS_RATE_LIMIT | UserFlag.BETA_TESTER)
    expect(surviving?.locale).toBe('ja-JP')
    expect(await identity.getUser(splitLegacy.id)).toBeNull()
    expect((await identity.resolveAccount('bililive', '998877'))?.id).toBe(webUser.id)

    // Second live run is strictly idempotent and emits no duplicate events
    const second = await identity.migratePlatformDomain({
      fromPlatform: 'bililive',
      toPlatform: 'bililive-open',
      shouldMigrateUid: isOpenId,
    })
    expect(second.migratedCount).toBe(0)
    expect(second.mergedCount).toBe(0)
    expect(emittedEvents).toHaveLength(1)
  })

  it('refreshes identities.username and identities.avatar_url after cache TTL and refresh interval elapse', async () => {
    let currentNow = BASE_PROFILE_EPOCH_MS

    const { kernel, identity } = await setupIdentityStack({
      cacheTtlMs: PROFILE_CACHE_TTL_MS,
      profileRefreshIntervalMs: PROFILE_REFRESH_INTERVAL_MS,
      now: () => currentNow,
    })

    // Initial provisioning sets username, avatar_url, and updated_at at t0.
    const initialUser = await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'r05_user',
      displayName: 'OldNick',
      avatarUrl: 'https://cdn.example/old.png',
    })
    expect(await readIdentityProfileRow(kernel, 'onebot', 'r05_user')).toEqual({
      username: 'OldNick',
      avatar_url: 'https://cdn.example/old.png',
      updated_at: currentNow,
    })

    // Cache TTL expires at t0 + 61s; reading existing row must NOT reset the 1h throttle window.
    currentNow += PROFILE_CACHE_TTL_MS + ONE_SECOND_MS
    await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'r05_user',
      displayName: 'InterimNick',
      avatarUrl: 'https://cdn.example/old.png',
    })
    await new Promise((resolve) => setTimeout(resolve, SHORT_ASYNC_SETTLE_MS))
    expect((await readIdentityProfileRow(kernel, 'onebot', 'r05_user')).username).toBe('OldNick')

    // Once 1h passes from t0 (even though cache expired again), updated nickname persists.
    const nickRefreshAt = BASE_PROFILE_EPOCH_MS + PROFILE_REFRESH_INTERVAL_MS + ONE_SECOND_MS
    currentNow = nickRefreshAt
    await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'r05_user',
      displayName: 'NewNick',
      avatarUrl: 'https://cdn.example/old.png',
    })
    expect(
      await waitForIdentityProfileRow(
        kernel,
        'onebot',
        'r05_user',
        (row) => row.username === 'NewNick',
      ),
    ).toEqual({
      username: 'NewNick',
      avatar_url: 'https://cdn.example/old.png',
      updated_at: nickRefreshAt,
    })

    // Avatar-only change after another TTL + 1h window updates identities.avatar_url even when displayName is unchanged.
    const avatarRefreshAt = nickRefreshAt + PROFILE_REFRESH_INTERVAL_MS + ONE_SECOND_MS
    currentNow = avatarRefreshAt
    await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'r05_user',
      displayName: 'NewNick',
      avatarUrl: 'https://cdn.example/new.png',
    })
    expect(
      await waitForIdentityProfileRow(
        kernel,
        'onebot',
        'r05_user',
        (row) => row.avatar_url === 'https://cdn.example/new.png',
      ),
    ).toEqual({
      username: 'NewNick',
      avatar_url: 'https://cdn.example/new.png',
      updated_at: avatarRefreshAt,
    })

    // Even when users.display_name already matches input.displayName, drifted identities.username still refreshes.
    await kernel.root.db.kysely
      .updateTable('users')
      .set({ display_name: 'DriftedNick' })
      .where('id', '=', initialUser.id)
      .execute()
    const driftRefreshAt = avatarRefreshAt + PROFILE_REFRESH_INTERVAL_MS + ONE_SECOND_MS
    currentNow = driftRefreshAt
    await identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'r05_user',
      displayName: 'DriftedNick',
      avatarUrl: 'https://cdn.example/new.png',
    })
    expect(
      await waitForIdentityProfileRow(
        kernel,
        'onebot',
        'r05_user',
        (row) => row.username === 'DriftedNick',
      ),
    ).toEqual({
      username: 'DriftedNick',
      avatar_url: 'https://cdn.example/new.png',
      updated_at: driftRefreshAt,
    })
  })
})
