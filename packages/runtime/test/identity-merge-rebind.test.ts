import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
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
})
