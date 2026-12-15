import {
  CacheInvalidationEntity,
  DatabaseService,
  SQLITE_MEMORY_PATH,
  UserFlag,
} from '@elysia-ai/database'
import {
  type Awaitable,
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type Disposable,
  ElysiaError,
  type ElysiaRootConfig,
  HotReloadLevel,
  type KernelHandle,
  type PermissionLevelConfig,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FilterServiceImpl } from '../src/filters/service.ts'
import { expandCapabilitiesSafely, hasCapabilityCycle } from '../src/permissions/cycle.ts'
import {
  DefaultTier,
  PermissionErrorCode,
  type PermissionPrincipal,
  PermissionServiceImpl,
  PolicyScopeType,
  PolicySubjectType,
  resolveDefaultTierRank,
} from '../src/permissions/service.ts'

const MEMBER_RANK = 10
const MODERATOR_RANK = 50
const ADMIN_RANK = 100
const HIGH_PRIORITY = 200
const LOW_PRIORITY = 50
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const SMALL_CACHE_SHARDS = 1
const SMALL_CACHE_CAPACITY = 2
const SHORT_CACHE_TTL_MS = 50
const PAGE_LIMIT_TWO = 2
const PRIORITY_TIE_BASE = 150
const PRIORITY_TIE_HIGHER = 180
const CLOCK_ADVANCE_MS = 100
const NON_POSITIVE_CACHE_VALUE = 0

function createBaseLevels(): readonly PermissionLevelConfig[] {
  return [
    { id: 'blocked', label: 'Blocked', rank: 0 },
    { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
    { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
  ]
}

function createRootConfig(levels: readonly PermissionLevelConfig[]): ElysiaRootConfig {
  return {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/', '.'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      selfMessagePolicy: 'observe-only',
      strictSecrets: false,
      permissionLevels: [...levels],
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

class MutableStubConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot

  constructor(ctx: Context, config: ElysiaRootConfig) {
    super(ctx, MutableStubConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'perm-test-v1',
      loadedAt: Date.now(),
      data: config,
    })
  }

  updateLevels(levels: readonly PermissionLevelConfig[]): void {
    const nextRev = this.snapshot.rev + 1
    this.snapshot = Object.freeze({
      rev: nextRev,
      snapshotHash: `perm-test-v${String(nextRev)}`,
      loadedAt: Date.now(),
      data: createRootConfig(levels),
    })
    this.ctx.emit('config/reconciled', {
      status: 'applied',
      rev: nextRev,
      actor: 'test:admin',
      summary: 'Update permissionLevels',
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: this.snapshot.snapshotHash,
      redactedPatch: [],
      changedPointers: ['/runtime/permissionLevels'],
      affectedEntryIds: [],
      timestamp: Date.now(),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }

  getMaskedSnapshot() {
    return {
      rev: this.snapshot.rev,
      snapshotHash: this.snapshot.snapshotHash,
      rawJsonc: '{}',
      data: {},
    }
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

function makePrincipal(overrides?: Partial<PermissionPrincipal>): PermissionPrincipal {
  return {
    userId: 'user-1',
    level: MEMBER_RANK,
    levelId: 'member',
    flags: 0,
    roles: [],
    ...overrides,
  }
}

describe('expandCapabilitiesSafely three-color DFS cycle detection', () => {
  it('expands valid diamond DAGs without false cycle positives', () => {
    const graph: Readonly<Record<string, readonly string[]>> = {
      'cmd:ban': ['group.ops', 'group.safety'],
      'group.ops': ['group.all'],
      'group.safety': ['group.all'],
      'group.all': [],
    }
    const result = expandCapabilitiesSafely('cmd:ban', (cap) => graph[cap] ?? [])
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect([...result.closure].sort()).toEqual([
        'cmd:ban',
        'group.all',
        'group.ops',
        'group.safety',
      ])
    }
    expect(hasCapabilityCycle('cmd:ban', (cap) => graph[cap] ?? [])).toBe(false)
  })

  it('detects direct and indirect cycles fail-closed on hitting visiting set', () => {
    const cyclicGraph: Readonly<Record<string, readonly string[]>> = {
      'cap.a': ['cap.b'],
      'cap.b': ['cap.c'],
      'cap.c': ['cap.a'],
    }
    const result = expandCapabilitiesSafely('cap.a', (cap) => cyclicGraph[cap] ?? [])
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.cycleAt).toBe('cap.a')
      expect(result.cyclePath).toEqual(['cap.a', 'cap.b', 'cap.c', 'cap.a'])
    }
    expect(hasCapabilityCycle('cap.a', (cap) => cyclicGraph[cap] ?? [])).toBe(true)
  })
})

describe('PermissionService two-layer engine, explicit deny veto, and fail-closed cycles', () => {
  const kernels: KernelHandle[] = []

  afterEach(async () => {
    while (kernels.length > 0) {
      const kernel = kernels.pop()
      if (kernel !== undefined) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    }
  })

  async function setupPermissionStack(options?: {
    readonly levels?: readonly PermissionLevelConfig[]
    readonly getCapabilityParents?: (capability: string) => readonly string[]
    readonly cacheShardCount?: number
    readonly cacheMaxSize?: number
    readonly cacheTtlMs?: number
  }) {
    const capturedLogs: string[] = []
    const kernel = createKernel({
      rootDir: '/virtual/perm-test',
      logDestination: {
        write(chunk: string): void {
          capturedLogs.push(chunk)
        },
      },
    })
    kernels.push(kernel)
    await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MutableStubConfigService,
      createRootConfig(options?.levels ?? createBaseLevels()),
    )
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl, {
      getCapabilityParents: options?.getCapabilityParents,
      cacheShardCount: options?.cacheShardCount,
      cacheMaxSize: options?.cacheMaxSize,
      cacheTtlMs: options?.cacheTtlMs,
    })
    const config = kernel.root.get('config', true) as MutableStubConfigService
    const permissions = kernel.root.get('permissions', true) as PermissionServiceImpl
    return { kernel, config, permissions, capturedLogs }
  }

  it('rounds missing semantic tiers upward fail-closed and hot-reloads L0 level insertions', async () => {
    const baseLevels = createBaseLevels()
    expect(resolveDefaultTierRank(DefaultTier.GUEST, baseLevels)).toBe(MEMBER_RANK)
    expect(resolveDefaultTierRank(DefaultTier.MODERATOR, baseLevels)).toBe(ADMIN_RANK)
    expect(resolveDefaultTierRank(DefaultTier.OWNER, baseLevels)).toBeNull()
    expect(resolveDefaultTierRank(DefaultTier.DENY, baseLevels)).toBeNull()

    const { config, permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'group.announce',
      description: 'Publish announcement',
      defaultTier: DefaultTier.MODERATOR,
    })

    const memberPrincipal = makePrincipal({
      userId: 'u_member',
      level: MEMBER_RANK,
      levelId: 'member',
    })
    const modPrincipal = makePrincipal({
      userId: 'u_mod',
      level: MODERATOR_RANK,
      levelId: 'moderator',
    })
    const adminPrincipal = makePrincipal({ userId: 'u_admin', level: ADMIN_RANK, levelId: 'admin' })

    // Before inserting moderator(50), moderator tier rounds UP to admin(100)
    expect(await permissions.check(modPrincipal, 'group.announce')).toBe(false)
    expect(await permissions.check(adminPrincipal, 'group.announce')).toBe(true)

    // L0 hot insertion of moderator(50) immediately invalidates cache and authorizes modPrincipal
    config.updateLevels([
      ...baseLevels,
      { id: 'moderator', label: 'Moderator', rank: MODERATOR_RANK, tierAlias: 'moderator' },
    ])
    expect(await permissions.check(modPrincipal, 'group.announce')).toBe(true)
    expect(await permissions.check(memberPrincipal, 'group.announce')).toBe(false)
  })

  it('enforces explicit deny veto unconditionally regardless of priority', async () => {
    const { permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'tool:shell.exec',
      description: 'Execute shell command',
      defaultTier: DefaultTier.ADMIN,
    })

    await permissions.grant({
      subjectType: PolicySubjectType.LEVEL,
      subjectId: 'admin',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'tool:shell.exec',
      priority: HIGH_PRIORITY,
      reason: 'Allow admins globally',
    })
    const denyRecord = await permissions.deny({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_admin_b',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'tool:shell.exec',
      priority: LOW_PRIORITY,
      reason: 'Revoke shell access for safety',
    })

    const adminB = makePrincipal({ userId: 'u_admin_b', level: ADMIN_RANK, levelId: 'admin' })
    expect(await permissions.check(adminB, 'tool:shell.exec')).toBe(false)

    const verdict = await permissions.explain(adminB, 'tool:shell.exec')
    expect(verdict.allowed).toBe(false)
    expect(verdict.code).toBe('EXPLICIT_DENY')
    expect(verdict.winningPolicy?.id).toBe(denyRecord.id)
    expect(verdict.matchedPolicies.length).toBe(2)

    // Even a higher-priority channel allow cannot override a global explicit deny
    await permissions.grant({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_admin_b',
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: 'onebot:c_1',
      capability: 'tool:shell.exec',
      priority: HIGH_PRIORITY * 2,
    })
    expect(
      await permissions.check(adminB, 'tool:shell.exec', { platform: 'onebot', channelId: 'c_1' }),
    ).toBe(false)

    // Revoking the deny policy immediately restores access via cache invalidation
    expect(await permissions.revoke(denyRecord.id)).toBe(true)
    expect(await permissions.check(adminB, 'tool:shell.exec')).toBe(true)
  })

  it('applies hierarchical scope specificity channel > guild > platform > global and parent inheritance', async () => {
    const { permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'group.ops.all',
      description: 'All group operations',
      defaultTier: DefaultTier.DENY,
    })
    permissions.registerCapability({
      id: 'cmd:group.mute',
      description: 'Mute group member',
      defaultTier: DefaultTier.DENY,
      inherits: ['group.ops.all'],
    })

    const globalGrant = await permissions.grant({
      subjectType: PolicySubjectType.ROLE,
      subjectId: 'helper',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'group.ops.all',
      priority: HIGH_PRIORITY,
    })
    const platformGrant = await permissions.grant({
      subjectType: PolicySubjectType.ROLE,
      subjectId: 'helper',
      scopeType: PolicyScopeType.PLATFORM,
      scopeId: 'onebot',
      capability: 'cmd:group.mute',
      priority: LOW_PRIORITY,
    })
    const guildGrant = await permissions.grant({
      subjectType: PolicySubjectType.ROLE,
      subjectId: 'helper',
      scopeType: PolicyScopeType.GUILD,
      scopeId: 'onebot:g_1',
      capability: 'cmd:group.mute',
      priority: LOW_PRIORITY,
    })
    const channelGrant = await permissions.grant({
      subjectType: PolicySubjectType.ROLE,
      subjectId: 'helper',
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: 'onebot:c_1',
      capability: 'cmd:group.mute',
      priority: LOW_PRIORITY,
    })

    const helper = makePrincipal({ userId: 'u_helper', roles: ['helper'] })

    const chExplain = await permissions.explain(helper, 'cmd:group.mute', {
      platform: 'onebot',
      guildId: 'g_1',
      channelId: 'c_1',
    })
    expect(chExplain.allowed).toBe(true)
    expect(chExplain.winningPolicy?.id).toBe(channelGrant.id)

    const guildExplain = await permissions.explain(helper, 'cmd:group.mute', {
      platform: 'onebot',
      guildId: 'g_1',
      channelId: 'c_2',
    })
    expect(guildExplain.winningPolicy?.id).toBe(guildGrant.id)

    const platExplain = await permissions.explain(helper, 'cmd:group.mute', {
      platform: 'onebot',
      guildId: 'g_other',
    })
    expect(platExplain.winningPolicy?.id).toBe(platformGrant.id)

    const globalExplain = await permissions.explain(helper, 'cmd:group.mute', {
      platform: 'discord',
    })
    expect(globalExplain.winningPolicy?.id).toBe(globalGrant.id)

    // Channel-scoped deny blocks only c_1 while c_2 remains allowed via guildGrant
    await permissions.deny({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_helper',
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: 'onebot:c_1',
      capability: 'cmd:group.mute',
    })
    expect(
      await permissions.check(helper, 'cmd:group.mute', {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_1',
      }),
    ).toBe(false)
    expect(
      await permissions.check(helper, 'cmd:group.mute', {
        platform: 'onebot',
        guildId: 'g_1',
        channelId: 'c_2',
      }),
    ).toBe(true)
  })

  it('rejects cyclic capability registration and fails closed returning false on runtime cycles', async () => {
    const { permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'cap.a',
      description: 'Cap A',
      defaultTier: DefaultTier.MEMBER,
      inherits: ['cap.b'],
    })

    let caught: unknown
    try {
      permissions.registerCapability({
        id: 'cap.b',
        description: 'Cap B',
        defaultTier: DefaultTier.MEMBER,
        inherits: ['cap.a'],
      })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ElysiaError)
    expect((caught as ElysiaError).code).toBe(PermissionErrorCode.CAPABILITY_CYCLE)

    // Bypass registration validation via injected cyclic graph to verify runtime fail-closed defense
    const cyclicGraph: Readonly<Record<string, readonly string[]>> = {
      'cycle.a': ['cycle.b'],
      'cycle.b': ['cycle.a'],
    }
    const { permissions: cyclicPermissions, capturedLogs } = await setupPermissionStack({
      getCapabilityParents: (cap) => cyclicGraph[cap] ?? [],
    })
    const admin = makePrincipal({ userId: 'u_admin', level: ADMIN_RANK, levelId: 'admin' })
    expect(await cyclicPermissions.check(admin, 'cycle.a')).toBe(false)

    const explain = await cyclicPermissions.explain(admin, 'cycle.a')
    expect(explain.allowed).toBe(false)
    expect(explain.code).toBe('CYCLE_DETECTED_FAIL_CLOSED')
    expect(capturedLogs.some((line) => line.includes('capability inheritance cycle'))).toBe(true)
  })

  it('blocks banned users, denies unknown capabilities fail-closed, and supports checkAll & revokeAllForUser', async () => {
    const { permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'cmd:ping',
      description: 'Ping',
      defaultTier: DefaultTier.MEMBER,
    })

    const bannedAdmin = makePrincipal({
      userId: 'u_banned',
      level: ADMIN_RANK,
      levelId: 'admin',
      flags: UserFlag.BANNED,
    })
    const bannedVerdict = await permissions.explain(bannedAdmin, 'cmd:ping')
    expect(bannedVerdict.allowed).toBe(false)
    expect(bannedVerdict.code).toBe('USER_BLOCKED')

    // NaN / Infinity levels and non-integer flags must fail-closed (never bypass tier checks)
    permissions.registerCapability({
      id: 'ops.admin.danger',
      description: 'High-risk admin operation',
      defaultTier: DefaultTier.ADMIN,
    })
    for (const malformedPrincipal of [
      makePrincipal({ userId: 'u_nan', level: Number.NaN, levelId: 'admin' }),
      makePrincipal({ userId: 'u_inf', level: Number.POSITIVE_INFINITY, levelId: 'admin' }),
      makePrincipal({
        userId: 'u_bad_flags',
        level: ADMIN_RANK,
        levelId: 'admin',
        flags: Number.NaN,
      }),
    ]) {
      const verdict = await permissions.explain(malformedPrincipal, 'ops.admin.danger')
      expect(verdict.allowed).toBe(false)
      expect(verdict.code).toBe('USER_BLOCKED')
    }

    // Delimiter '|' inside scope fields must not collide in the sharded LRU cache
    await permissions.grant({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_pipe',
      scopeType: PolicyScopeType.CHANNEL,
      scopeId: 'onebot:a|b',
      capability: 'ops.admin.danger',
    })
    const pipePrincipal = makePrincipal({ userId: 'u_pipe', level: MEMBER_RANK, levelId: 'member' })
    expect(
      await permissions.check(pipePrincipal, 'ops.admin.danger', {
        platform: 'onebot',
        guildId: '',
        channelId: 'a|b',
      }),
    ).toBe(true)
    expect(
      await permissions.check(pipePrincipal, 'ops.admin.danger', {
        platform: 'onebot',
        guildId: 'a',
        channelId: 'b',
      }),
    ).toBe(false)

    const member = makePrincipal({ userId: 'u_normal', level: MEMBER_RANK, levelId: 'member' })
    const unknownVerdict = await permissions.explain(member, 'cmd:unregistered')
    expect(unknownVerdict.allowed).toBe(false)
    expect(unknownVerdict.code).toBe('UNKNOWN_CAPABILITY')

    expect(await permissions.checkAll(member, ['cmd:ping', 'cmd:unregistered'])).toBe(false)
    expect(await permissions.checkAll(member, ['cmd:ping'])).toBe(true)

    await permissions.grant({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_normal',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'cmd:special',
    })
    const page = await permissions.listPolicies({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_normal',
      limit: Number.NaN,
    })
    expect(page.items.length).toBe(1)
    await expect(
      permissions.grant({
        subjectType: PolicySubjectType.USER,
        subjectId: 'u_normal',
        scopeType: PolicyScopeType.GLOBAL,
        scopeId: '*',
        capability: 'cmd:special',
        priority: Number.NaN,
      }),
    ).rejects.toThrow(ElysiaError)
    expect(await permissions.revokeAllForUser('u_normal')).toBe(1)
    expect(await permissions.check(member, 'cmd:special')).toBe(false)
  })

  it('R1-N1: rejects unqualified guild/channel scopeIds and malformed platform scopeIds on grant/deny', async () => {
    const { permissions } = await setupPermissionStack()

    await expect(
      permissions.grant({
        subjectType: PolicySubjectType.USER,
        subjectId: 'u_bad_scope',
        scopeType: PolicyScopeType.CHANNEL,
        scopeId: 'ch-100',
        capability: 'cmd:ping',
      }),
    ).rejects.toThrow(ElysiaError)

    await expect(
      permissions.deny({
        subjectType: PolicySubjectType.USER,
        subjectId: 'u_bad_scope',
        scopeType: PolicyScopeType.GUILD,
        scopeId: '10086',
        capability: 'cmd:ping',
      }),
    ).rejects.toThrow(ElysiaError)

    await expect(
      permissions.grant({
        subjectType: PolicySubjectType.USER,
        subjectId: 'u_bad_scope',
        scopeType: PolicyScopeType.PLATFORM,
        scopeId: 'onebot:ch-1',
        capability: 'cmd:ping',
      }),
    ).rejects.toThrow(ElysiaError)

    await expect(
      permissions.grant({
        subjectType: PolicySubjectType.EVERYONE,
        subjectId: 'not-wildcard',
        scopeType: PolicyScopeType.GLOBAL,
        scopeId: '*',
        capability: 'cmd:ping',
      }),
    ).rejects.toThrow(ElysiaError)

    await expect(
      permissions.grant({
        subjectType: PolicySubjectType.USER,
        subjectId: 'u_blank_cap',
        scopeType: PolicyScopeType.GLOBAL,
        scopeId: '*',
        capability: '   ',
      }),
    ).rejects.toThrow(ElysiaError)
  })

  it('handles capability overwrite warnings, cycle rollback, disposal, and defaultTier deny/unmapped tiers', async () => {
    const levelsWithoutAlias: readonly PermissionLevelConfig[] = [
      { id: 'blocked', label: 'Blocked', rank: 0 },
      { id: 'member', label: 'Member', rank: MEMBER_RANK },
    ]
    expect(resolveDefaultTierRank(DefaultTier.MEMBER, levelsWithoutAlias)).toBe(MEMBER_RANK)
    expect(resolveDefaultTierRank('unknown-tier' as DefaultTier, levelsWithoutAlias)).toBeNull()

    const { permissions, capturedLogs } = await setupPermissionStack({ levels: levelsWithoutAlias })
    const disposeBase = permissions.registerCapability({
      id: 'cap.base',
      description: 'Base',
      defaultTier: DefaultTier.DENY,
    })
    const disposeOwner = permissions.registerCapability({
      id: 'cap.owner_only',
      description: 'Owner only',
      defaultTier: DefaultTier.OWNER,
    })
    expect(
      permissions
        .listCapabilities()
        .map((item) => item.id)
        .sort(),
    ).toEqual(['cap.base', 'cap.owner_only'])

    const member = makePrincipal({ userId: 'u_m', level: MEMBER_RANK, levelId: 'member' })
    const denyVerdict = await permissions.explain(member, 'cap.base')
    expect(denyVerdict.allowed).toBe(false)
    expect(denyVerdict.code).toBe('DEFAULT_TIER_DENY')

    const missingOwnerVerdict = await permissions.explain(member, 'cap.owner_only')
    expect(missingOwnerVerdict.allowed).toBe(false)
    expect(missingOwnerVerdict.code).toBe('LEVEL_INSUFFICIENT')
    expect(missingOwnerVerdict.summary).toContain('required rank: none')

    // Identical re-registration should not emit conflict warning
    const disposeSame = permissions.registerCapability({
      id: 'cap.base',
      description: 'Base',
      defaultTier: DefaultTier.DENY,
    })
    expect(capturedLogs.some((line) => line.includes('conflicting tier or inheritance'))).toBe(
      false,
    )

    // Conflicting tier or inherits length/members logs warning and supersedes previous registration
    const disposeTierConflict = permissions.registerCapability({
      id: 'cap.base',
      description: 'Base upgraded',
      defaultTier: DefaultTier.MEMBER,
      inherits: ['cap.owner_only'],
    })
    const disposeLenConflict = permissions.registerCapability({
      id: 'cap.base',
      description: 'Base multi-inherit',
      defaultTier: DefaultTier.MEMBER,
      inherits: ['cap.owner_only', 'cap.extra'],
    })
    const disposeElementConflict = permissions.registerCapability({
      id: 'cap.base',
      description: 'Base element-swap',
      defaultTier: DefaultTier.MEMBER,
      inherits: ['cap.owner_only', 'cap.other'],
    })
    expect(capturedLogs.some((line) => line.includes('conflicting tier or inheritance'))).toBe(true)

    // Disposing a superseded registration leaves the active registration intact
    disposeBase()
    disposeSame()
    disposeTierConflict()
    disposeLenConflict()
    expect(permissions.listCapabilities().some((item) => item.id === 'cap.base')).toBe(true)

    // Overwriting an existing capability with a cycle rolls back to the previous definition
    expect(() =>
      permissions.registerCapability({
        id: 'cap.base',
        description: 'Self cycle',
        defaultTier: DefaultTier.MEMBER,
        inherits: ['cap.base'],
      }),
    ).toThrow(ElysiaError)
    expect(permissions.listCapabilities().some((item) => item.id === 'cap.base')).toBe(true)

    // Disposing the active registration removes it cleanly
    disposeElementConflict()
    disposeOwner()
    expect(permissions.listCapabilities()).toEqual([])
  })

  it('supports cursor pagination, capability filters, priority/recency tiebreakers, and anonymous subjects', async () => {
    const { permissions } = await setupPermissionStack()
    permissions.registerCapability({
      id: 'cap.paginated',
      description: 'Paginated capability',
      defaultTier: DefaultTier.DENY,
    })

    const firstAllow = await permissions.grant({
      subjectType: PolicySubjectType.EVERYONE,
      subjectId: '*',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'cap.paginated',
      priority: PRIORITY_TIE_BASE,
    })
    const higherPriorityAllow = await permissions.grant({
      subjectType: PolicySubjectType.EVERYONE,
      subjectId: '*',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'cap.paginated',
      priority: PRIORITY_TIE_HIGHER,
    })
    // Same scope and same priority -> newer createdAt wins tiebreaker
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CLOCK_ADVANCE_MS)
    try {
      const newerSamePriority = await permissions.grant({
        subjectType: PolicySubjectType.EVERYONE,
        subjectId: '*',
        scopeType: PolicyScopeType.GLOBAL,
        scopeId: '*',
        capability: 'cap.paginated',
        priority: PRIORITY_TIE_HIGHER,
      })

      const anonymousPrincipal = makePrincipal({
        userId: null,
        level: MEMBER_RANK,
        levelId: '',
        roles: ['', 'guest-role'],
      })
      const verdict = await permissions.explain(anonymousPrincipal, 'cap.paginated')
      expect(verdict.allowed).toBe(true)
      expect(verdict.winningPolicy?.id).toBe(newerSamePriority.id)

      const page1 = await permissions.listPolicies({
        capability: 'cap.paginated',
        limit: PAGE_LIMIT_TWO,
      })
      expect(page1.items.length).toBe(PAGE_LIMIT_TWO)
      expect(page1.nextCursor).not.toBeNull()

      const page2 = await permissions.listPolicies({
        capability: 'cap.paginated',
        cursor: page1.nextCursor ?? undefined,
        limit: PAGE_LIMIT_TWO,
      })
      expect(page2.items.length).toBe(1)
      expect(page2.nextCursor).toBeNull()

      // Revoking a non-existent policy and non-existent user returns false / 0
      expect(await permissions.revoke('missing-policy-id')).toBe(false)
      expect(await permissions.revokeAllForUser('missing-user-id')).toBe(0)
      expect(await permissions.revoke(firstAllow.id)).toBe(true)
      expect(await permissions.revoke(higherPriorityAllow.id)).toBe(true)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('evicts sharded LRU entries on capacity and TTL expiry, and handles bus/identity invalidation', async () => {
    // Verify non-positive cache constructor inputs fall back safely
    const { permissions: fallbackPermissions } = await setupPermissionStack({
      cacheShardCount: NON_POSITIVE_CACHE_VALUE,
      cacheMaxSize: NON_POSITIVE_CACHE_VALUE,
      cacheTtlMs: NON_POSITIVE_CACHE_VALUE,
    })
    fallbackPermissions.registerCapability({
      id: 'cap.safe',
      description: 'Safe cache fallback',
      defaultTier: DefaultTier.MEMBER,
    })
    expect(await fallbackPermissions.check(makePrincipal(), 'cap.safe')).toBe(true)

    const { kernel, permissions } = await setupPermissionStack({
      cacheShardCount: SMALL_CACHE_SHARDS,
      cacheMaxSize: SMALL_CACHE_CAPACITY,
      cacheTtlMs: SHORT_CACHE_TTL_MS,
    })
    permissions.registerCapability({
      id: 'cap.cached',
      description: 'Cached capability',
      defaultTier: DefaultTier.DENY,
    })

    const baseTime = 1_700_000_000_000
    let currentTime = baseTime
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime)
    try {
      const p1 = makePrincipal({ userId: 'u_cache_1' })
      const p2 = makePrincipal({ userId: 'u_cache_2' })
      const p3 = makePrincipal({ userId: 'u_cache_3' })

      // Fill capacity (2) then insert a 3rd entry to trigger LRU eviction
      expect(await permissions.check(p1, 'cap.cached')).toBe(false)
      expect(await permissions.check(p2, 'cap.cached')).toBe(false)
      // Cache hit refreshes recency of p1
      expect(await permissions.check(p1, 'cap.cached')).toBe(false)
      expect(await permissions.check(p3, 'cap.cached')).toBe(false)

      // Advance time past TTL to hit expired-entry eviction branch
      currentTime = baseTime + SHORT_CACHE_TTL_MS + CLOCK_ADVANCE_MS
      expect(await permissions.check(p1, 'cap.cached')).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }

    // Publish unrelated and relevant cache invalidation events through DB bus
    await kernel.root.db.invalidation.publish({
      entity: CacheInvalidationEntity.IDENTITY,
      key: 'ignored',
      originId: 'remote-node',
      timestamp: Date.now(),
    })
    await kernel.root.db.invalidation.publish({
      entity: CacheInvalidationEntity.CONFIG,
      key: 'runtime.permissionLevels',
      originId: 'remote-node',
      timestamp: Date.now(),
    })

    // Dynamically register an identity service after permissions init to test late internal/service binding
    const removalListeners = new Set<(userId: string) => Awaitable<void>>()
    class StubIdentityService extends Service {
      static readonly provide = 'identity' as const
      constructor(ctx: Context) {
        super(ctx, StubIdentityService.provide)
      }
      onUserRemoved(listener: (userId: string) => Awaitable<void>): Disposable {
        removalListeners.add(listener)
        return () => {
          removalListeners.delete(listener)
        }
      }
    }

    await kernel.mountRootChild(RootChildGroup.BUSINESS, StubIdentityService)
    await permissions.grant({
      subjectType: PolicySubjectType.USER,
      subjectId: 'u_removed',
      scopeType: PolicyScopeType.GLOBAL,
      scopeId: '*',
      capability: 'cap.cached',
    })
    const removedPrincipal = makePrincipal({ userId: 'u_removed' })
    expect(await permissions.check(removedPrincipal, 'cap.cached')).toBe(true)

    for (const listener of removalListeners) {
      await listener('u_removed')
    }
    expect(await permissions.check(removedPrincipal, 'cap.cached')).toBe(false)
  })

  it('logs structured warnings when loading legacy unqualified scope_id rows in channel_rules and permission_policies (R3-N11)', async () => {
    const capturedLogs: string[] = []
    const kernel = createKernel({
      rootDir: '/virtual/legacy-scope-test',
      logLevel: 'warn',
      logDestination: {
        write(chunk: string): void {
          capturedLogs.push(chunk)
        },
      },
    })
    kernels.push(kernel)

    const rootConfig = createRootConfig(createBaseLevels())
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MutableStubConfigService, {
      ...rootConfig,
      runtime: { ...rootConfig.runtime, log: { ...rootConfig.runtime.log, level: 'warn' } },
    })
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)

    const now = Date.now()
    await kernel.root.db.kysely
      .insertInto('channel_rules')
      .values({
        id: 'legacy-rule-1',
        scope_type: PolicyScopeType.GUILD,
        scope_id: '10086',
        plugin_id: 'demo.plugin',
        enabled: 1,
        filter_json: '{"op":"and","children":[]}',
        updated_by: 'legacy',
        updated_at: now,
      })
      .execute()
    await kernel.root.db.kysely
      .insertInto('permission_policies')
      .values({
        id: 'legacy-policy-1',
        subject_type: PolicySubjectType.USER,
        subject_id: 'u_legacy',
        scope_type: PolicyScopeType.CHANNEL,
        scope_id: 'room-99',
        capability: 'cmd:demo',
        effect: 'allow',
        priority: 100,
        reason: 'legacy',
        created_at: now,
      })
      .execute()

    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)

    const joinedLogs = capturedLogs.join('\n')
    expect(joinedLogs).toContain('legacy channel_rules row uses non-conforming scope_id')
    expect(joinedLogs).toContain('legacy-rule-1')
    expect(joinedLogs).toContain('legacy permission_policies row uses non-conforming scope_id')
    expect(joinedLogs).toContain('legacy-policy-1')
  })
})
