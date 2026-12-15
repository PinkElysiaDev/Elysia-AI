import {
  DatabaseService,
  IdentityRebindFailureStatus,
  PolicySubjectType,
  ScopeType,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { describe, expect, it } from 'vitest'
import { IdentityServiceImpl } from '../src/identity/service.ts'
import { PermissionServiceImpl } from '../src/permissions/service.ts'

describe('IdentityService merge rebind failure surfacing and idempotent retry (R4-N12)', () => {
  it('surfaces downstream rebind listener errors in rebindFailures and repairs cleanly via rebindMergedUsers()', async () => {
    class InlineConfigService extends Service {
      static readonly provide = 'config' as const
      private readonly snapshot = Object.freeze({
        rev: 1,
        path: 'inline',
        data: ElysiaRootConfigSchema.parse({
          database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
        }),
      })
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'config')
      }
      getSnapshot() {
        return this.snapshot
      }
    }

    const kernel = await createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, InlineConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)

      const identity = kernel.root.identity

      const legacyUser = await identity.resolveOrCreateAccount({
        platform: 'bililive',
        platformUid: 'open-uid-100',
        displayName: 'Legacy Viewer',
      })
      const targetUser = await identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'open-uid-100',
        displayName: 'Target Viewer',
      })

      let shouldFailNext = true
      const reboundPairs: Array<{ readonly fromUserId: string; readonly toUserId: string }> = []
      const disposeListener = identity.onUsersMerged(async (event) => {
        if (shouldFailNext) {
          shouldFailNext = false
          throw new Error('simulated transient downstream DB lock')
        }
        for (const pair of event.mergedPairs) {
          reboundPairs.push({ fromUserId: pair.fromUserId, toUserId: pair.toUserId })
        }
      }, 'test-flaky-owner')

      const migrationResult = await identity.migratePlatformDomain({
        fromPlatform: 'bililive',
        toPlatform: 'bililive-open',
        shouldMigrateUid: () => true,
      })

      expect(migrationResult.mergedCount).toBe(1)
      expect(migrationResult.mergedPairs).toEqual([
        {
          fromUserId: legacyUser.id,
          toUserId: targetUser.id,
          platformUid: 'open-uid-100',
        },
      ])
      expect(migrationResult.rebindFailures).toHaveLength(1)
      expect(migrationResult.rebindFailures[0]).toMatchObject({
        listenerName: 'test-flaky-owner',
        errorMessage: 'simulated transient downstream DB lock',
      })
      expect(reboundPairs).toHaveLength(0)

      // Retry idempotently via rebindMergedUsers() using the surfaced failed pairs.
      const repairResult = await identity.rebindMergedUsers({
        mergedPairs: migrationResult.rebindFailures[0]?.mergedPairs ?? [],
        fromPlatform: 'bililive',
        toPlatform: 'bililive-open',
      })
      expect(repairResult.rebindFailures).toEqual([])
      expect(reboundPairs).toEqual([{ fromUserId: legacyUser.id, toUserId: targetUser.id }])

      // Shadow-account absorption during redeemBindCode also dispatches onUsersMerged listeners.
      const initiator = await identity.resolveOrCreateAccount({
        platform: 'telegram',
        platformUid: 'tg-1',
        displayName: 'Initiator',
      })
      const shadow = await identity.resolveOrCreateAccount({
        platform: 'discord',
        platformUid: 'dc-1',
        displayName: 'Shadow',
      })
      const ticket = await identity.createBindCode(initiator.id, 'telegram')
      const redeemResult = await identity.redeemBindCode({
        code: ticket.code,
        platform: 'discord',
        platformUid: 'dc-1',
      })
      expect(redeemResult.mergedShadowUserId).toBe(shadow.id)
      expect(redeemResult.rebindFailures).toEqual([])
      expect(reboundPairs).toContainEqual({ fromUserId: shadow.id, toUserId: initiator.id })

      disposeListener()
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })

  it('captures event-bus ctx.on("identity/users-merged") errors, persists across restart, and converges via retryPendingRebinds() (R5-N5 / R4-N12)', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-rebind-persist-'))
    const dbPath = path.join(tempDir, 'rebind.db')

    const makeConfigPlugin = () =>
      class FileConfigService extends Service {
        static readonly provide = 'config' as const
        private readonly snapshot = Object.freeze({
          rev: 1,
          path: 'inline',
          data: ElysiaRootConfigSchema.parse({
            database: { dialect: 'sqlite', url: `file:${dbPath}` },
          }),
        })
        constructor(ownerCtx: Context) {
          super(ownerCtx, 'config')
        }
        getSnapshot() {
          return this.snapshot
        }
      }

    try {
      // Boot #1: event-bus subscriber (NOT direct onUsersMerged hook) throws during merge.
      const kernel1 = await createKernel({
        rootDir: tempDir,
        logLevel: LogLevel.ERROR,
        logDestination: { write() {} },
      })
      let legacyId!: string
      let targetId!: string
      try {
        await kernel1.mountRootChild(RootChildGroup.CONTROL_PLANE, makeConfigPlugin())
        await kernel1.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
        await kernel1.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)

        const legacy = await kernel1.root.identity.resolveOrCreateAccount({
          platform: 'bililive',
          platformUid: 'evt-uid-1',
          displayName: 'EventLegacy',
        })
        const target = await kernel1.root.identity.resolveOrCreateAccount({
          platform: 'bililive-open',
          platformUid: 'evt-uid-1',
          displayName: 'EventTarget',
        })
        legacyId = legacy.id
        targetId = target.id

        kernel1.root.on('identity/users-merged', async function failingBusSubscriber() {
          throw new Error('event bus subscriber transient failure')
        })

        const report = await kernel1.root.identity.migratePlatformDomain({
          fromPlatform: 'bililive',
          toPlatform: 'bililive-open',
          shouldMigrateUid: () => true,
        })
        expect(report.rebindFailures).toHaveLength(1)
        expect(report.rebindFailures[0]).toMatchObject({
          listenerName: 'event:identity/users-merged:failingBusSubscriber',
          errorMessage: 'event bus subscriber transient failure',
        })
      } finally {
        await kernel1.shutdown({ reason: ShutdownReason.MANUAL })
      }

      // Boot #2 (fresh process/kernel after restart): persisted failure survives and replays cleanly.
      const kernel2 = await createKernel({
        rootDir: tempDir,
        logLevel: LogLevel.ERROR,
        logDestination: { write() {} },
      })
      try {
        await kernel2.mountRootChild(RootChildGroup.CONTROL_PLANE, makeConfigPlugin())
        await kernel2.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
        await kernel2.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)

        const pendingBefore = await kernel2.root.identity.listPendingRebindFailures()
        expect(pendingBefore).toHaveLength(1)
        expect(pendingBefore[0]?.mergedPairs).toEqual([
          { fromUserId: legacyId, toUserId: targetId, platformUid: 'evt-uid-1' },
        ])

        const replayed: Array<{ readonly fromUserId: string; readonly toUserId: string }> = []
        kernel2.root.on('identity/users-merged', async function failingBusSubscriber(event) {
          for (const pair of event.mergedPairs) {
            replayed.push({ fromUserId: pair.fromUserId, toUserId: pair.toUserId })
          }
        })

        const retryReport = await kernel2.root.identity.retryPendingRebinds()
        expect(retryReport.attemptedCount).toBe(1)
        expect(retryReport.resolvedIds).toEqual([pendingBefore[0]?.id])
        expect(retryReport.skippedMissingListenerIds).toEqual([])
        expect(retryReport.remainingFailures).toEqual([])
        expect(replayed).toEqual([{ fromUserId: legacyId, toUserId: targetId }])

        const pendingAfter = await kernel2.root.identity.listPendingRebindFailures()
        expect(pendingAfter).toEqual([])
      } finally {
        await kernel2.shutdown({ reason: ShutdownReason.MANUAL })
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it('enforces fail-closed missing-listener guard, targeted dispatch, ON CONFLICT dedup, credential scrubbing, CAS serialization, and single-writer policy rebind (R6-N2)', async () => {
    class InlineConfigService extends Service {
      static readonly provide = 'config' as const
      private readonly snapshot = Object.freeze({
        rev: 1,
        path: 'inline',
        data: ElysiaRootConfigSchema.parse({
          database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
        }),
      })
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'config')
      }
      getSnapshot() {
        return this.snapshot
      }
    }

    const kernel = await createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, InlineConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)

      const identity = kernel.root.identity
      const permissions = kernel.root.permissions
      const db = kernel.root.db

      const legacyUser = await identity.resolveOrCreateAccount({
        platform: 'bililive',
        platformUid: 'r6-uid-1',
        displayName: 'LegacyR6',
      })
      const targetUser = await identity.resolveOrCreateAccount({
        platform: 'bililive-open',
        platformUid: 'r6-uid-1',
        displayName: 'TargetR6',
      })

      // Seed a user-scoped permission policy on legacyUser to verify single-writer rebinding.
      await permissions.grant({
        subjectType: PolicySubjectType.USER,
        subjectId: legacyUser.id,
        scopeType: ScopeType.GLOBAL,
        scopeId: '*',
        capability: 'tool:test_rebind',
        reason: 'pre-merge grant',
      })

      const disposeFlaky = identity.onUsersMerged(async () => {
        throw new Error(`DB rejected Bearer superSecretToken1234567890 ${'x'.repeat(1_200)}`)
      }, 'plugin-memory')

      const migrationResult = await identity.migratePlatformDomain({
        fromPlatform: 'bililive',
        toPlatform: 'bililive-open',
        shouldMigrateUid: () => true,
      })
      expect(migrationResult.mergedCount).toBe(1)
      expect(migrationResult.rebindFailures).toHaveLength(1)

      // Permission policy was rebound atomically via ctx.permissions.rebindUserPolicies.
      const reboundPolicies = await permissions.listPolicies({
        subjectType: PolicySubjectType.USER,
        subjectId: targetUser.id,
      })
      expect(reboundPolicies.items).toHaveLength(1)
      expect(reboundPolicies.items[0]?.capability).toBe('tool:test_rebind')

      // Re-triggering the exact same failure deduplicates in place via partial unique index.
      await identity.rebindMergedUsers({
        mergedPairs: migrationResult.mergedPairs,
        fromPlatform: 'bililive',
        toPlatform: 'bililive-open',
      })
      const pendingRows = await identity.listPendingRebindFailures()
      expect(pendingRows).toHaveLength(1)
      expect(pendingRows[0]?.errorMessage).not.toContain('superSecretToken1234567890')
      expect(pendingRows[0]?.errorMessage).toContain('Bearer ***')
      expect((pendingRows[0]?.errorMessage ?? '').length).toBeLessThanOrEqual(1_000)

      // Detach plugin-memory and register an unrelated healthy listener -> MUST FAIL CLOSED.
      disposeFlaky()
      let unrelatedCalls = 0
      const disposeUnrelated = identity.onUsersMerged(async () => {
        unrelatedCalls += 1
      }, 'unrelated-listener')

      const missingRetry = await identity.retryPendingRebinds()
      expect(missingRetry.attemptedCount).toBe(1)
      expect(missingRetry.resolvedIds).toEqual([])
      expect(missingRetry.skippedMissingListenerIds).toEqual([pendingRows[0]?.id])
      expect(missingRetry.remainingFailures).toHaveLength(1)
      expect(unrelatedCalls).toBe(0)

      // Re-attach plugin-memory and trigger two concurrent retryPendingRebinds calls ->
      // single-flight mutex + DB CAS ensures exactly one execution & one resolution, zero unrelated calls.
      let memoryExecutions = 0
      const disposeRecovered = identity.onUsersMerged(async () => {
        memoryExecutions += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
      }, 'plugin-memory')

      const [firstRace, secondRace] = await Promise.all([
        identity.retryPendingRebinds(),
        identity.retryPendingRebinds(),
      ])
      expect(memoryExecutions).toBe(1)
      expect(unrelatedCalls).toBe(0)
      const firstPendingId = pendingRows[0]?.id ?? ''
      expect(firstPendingId.length).toBeGreaterThan(0)
      expect([...firstRace.resolvedIds, ...secondRace.resolvedIds]).toEqual([firstPendingId])

      const dbRow = await db.kysely
        .selectFrom('identity_rebind_failures')
        .select(['status', 'resolved_at'])
        .where('id', '=', firstPendingId)
        .executeTakeFirstOrThrow()
      expect(dbRow.status).toBe(IdentityRebindFailureStatus.RESOLVED)
      expect(dbRow.resolved_at).not.toBeNull()

      disposeUnrelated()
      disposeRecovered()
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })
})
