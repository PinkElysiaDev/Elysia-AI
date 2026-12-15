import {
  AgentErrorCode,
  AgentEventName,
  type AgentSessionRecord,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  EMPTY_TOKEN_USAGE_BUCKETS,
  ToolRiskLevel,
  toSessionTokenUsageTotals,
} from '@elysia-ai/agent'
import {
  AgentSessionStatus,
  ApprovalStatus,
  DatabaseService,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  createSecretRedactor,
  ElysiaError,
  ElysiaRootConfigSchema,
  ErrorDomain,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { type ChannelTarget, ChannelType, type Element, ProtocolService } from '@elysia-ai/protocol'
import {
  CommandServiceImpl,
  DefaultTier,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
} from '@elysia-ai/runtime'
import { describe, expect, it, vi } from 'vitest'
import {
  ApprovalNotifyMode,
  BotAgentFusionService,
  createApprovalRouter,
  createChannelRateLimiter,
} from '../src/index.ts'

const FIXED_TIME_MS = 1_765_300_000_000
const APPROVAL_TTL_MS = 60_000
const SECRET_LEAK = 'sk-terminal-card-secret-99887766'
const BLOCKED_WORD = 'FORBIDDEN_TERMINAL_KEYWORD'

function extractAllTextFromElements(elements: readonly Element[] | string): string {
  if (typeof elements === 'string') return elements
  const parts: string[] = []
  const visit = (el: Element | string): void => {
    if (typeof el === 'string') {
      parts.push(el)
      return
    }
    const attrs = el?.attrs
    if (attrs && typeof attrs === 'object') {
      for (const val of Object.values(attrs)) {
        if (typeof val === 'string') parts.push(val)
      }
    }
    for (const child of el?.children ?? []) visit(child)
  }
  for (const el of elements) visit(el)
  return parts.join(' ')
}

describe('bot-agent regression guards: approval terminal card outbound guard, /stop initiator auth, and busy notice (R5-N4 / RT5-N2)', () => {
  it('routes approval terminal card in-place edits through ctx.runtime.editMessage outbound guard (mutation-sensitive)', async () => {
    const redactor = createSecretRedactor()
    const configData = ElysiaRootConfigSchema.parse({
      database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
      runtime: {
        outbound: {
          redactSecrets: true,
          blockedKeywords: [BLOCKED_WORD],
          moderationAction: 'redact',
          replacementText: '[MODERATED]',
        },
      },
    })

    class InlineConfigService extends Service {
      static readonly provide = 'config' as const
      private readonly snapshot = Object.freeze({ rev: 1, path: 'inline', data: configData })
      constructor(ctx: Context) {
        super(ctx, 'config')
      }
      getSnapshot() {
        return this.snapshot
      }
    }

    const kernel = createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, InlineConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl, { redactor })

      const editedPayloads: string[] = []
      const sentPayloads: string[] = []
      let msgCounter = 0

      const mockBot = {
        platform: 'mock',
        botId: 'bot-approval-guard',
        selfId: 'self-bot',
        loginStatus: 'online' as const,
        features: ['message.update'],
        capabilities: {
          streamingEdit: true,
          editMessage: true,
          deleteMessage: true,
          buttons: false,
          media: false,
          reactions: false,
          maxTextLength: 4000,
        },
        async sendMessage(_target: ChannelTarget, content: readonly Element[]) {
          msgCounter += 1
          sentPayloads.push(extractAllTextFromElements(content))
          return { messageIds: [`msg-${String(msgCounter)}`], cancelled: false }
        },
        async editMessage(
          _target: ChannelTarget,
          _messageId: string,
          content: readonly Element[] | string,
        ): Promise<void> {
          editedPayloads.push(extractAllTextFromElements(content))
        },
      }
      kernel.root.protocol.registerBot(mockBot as never)

      const originTarget: ChannelTarget = {
        platform: 'mock',
        botId: 'bot-approval-guard',
        channelId: 'ch-approval-1',
        isDirect: false,
      }

      const runtimeEditSpy = vi.spyOn(RuntimeServiceImpl.prototype, 'editMessage')

      kernel.root.provide('agent', {
        getSession: async () => ({
          id: 'sess-guard-1',
          conversationKey: 'group:mock:ch-approval-1',
          route: {
            platform: 'mock',
            botId: 'bot-approval-guard',
            channelId: 'ch-approval-1',
          },
          ownerUserId: null,
          parentSessionId: null,
          status: AgentSessionStatus.IDLE,
          modelId: 'mock/test',
          metadata: {},
          createdAt: FIXED_TIME_MS,
          updatedAt: FIXED_TIME_MS,
        }),
      } as never)

      const router = createApprovalRouter({
        ctx: kernel.root,
        config: { notifyMode: ApprovalNotifyMode.CHANNEL_CARD },
        rateLimiter: createChannelRateLimiter(),
        redactor,
        resolveSessionTarget: () => originTarget,
        resolveAdminTargets: async () => [],
        now: () => FIXED_TIME_MS,
      })

      try {
        const requestEvent: ApprovalRequestEvent = {
          approvalId: 'appr-guard-1',
          sessionId: 'sess-guard-1',
          turnId: 'turn-guard-1',
          toolCallId: 'call-guard-1',
          toolName: 'core.exec',
          normalizedArgs: { command: 'node', args: ['-v'] },
          riskLevel: ToolRiskLevel.HIGH,
          requestedByUserId: 'user-1',
          createdAt: FIXED_TIME_MS,
          expiresAt: FIXED_TIME_MS + APPROVAL_TTL_MS,
        }
        kernel.root.emit(AgentEventName.APPROVAL_REQUESTED, requestEvent)
        await router.flushPendingTasks()
        expect(sentPayloads).toHaveLength(1)

        const resolvedEvent: ApprovalResolvedEvent = {
          approvalId: 'appr-guard-1',
          sessionId: 'sess-guard-1',
          turnId: 'turn-guard-1',
          toolCallId: 'call-guard-1',
          toolName: 'core.exec',
          status: ApprovalStatus.REJECTED,
          resolvedByUserId: `admin-${BLOCKED_WORD}`,
          reason: `Rejected with ${SECRET_LEAK} and ${BLOCKED_WORD}`,
          resolvedAt: FIXED_TIME_MS + 100,
        }
        kernel.root.emit(AgentEventName.APPROVAL_RESOLVED, resolvedEvent)
        await router.flushPendingTasks()

        // Must route through ctx.runtime.editMessage (NOT raw bot.editMessage bypassing outbound guard).
        expect(runtimeEditSpy).toHaveBeenCalledTimes(1)
        expect(editedPayloads).toHaveLength(1)
        expect(editedPayloads[0]).not.toContain(SECRET_LEAK)
        expect(editedPayloads[0]).not.toContain(BLOCKED_WORD)
        expect(editedPayloads[0]).toContain('[MODERATED]')
      } finally {
        runtimeEditSpy.mockRestore()
        router.dispose()
      }
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })

  it('enforces /stop last-initiator authorization in ownerless shared sessions and sends busy notice on CONCURRENCY_LIMIT', async () => {
    const configData = ElysiaRootConfigSchema.parse({
      database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
    })

    class InlineConfigService extends Service {
      static readonly provide = 'config' as const
      private readonly snapshot = Object.freeze({ rev: 1, path: 'inline', data: configData })
      constructor(ctx: Context) {
        super(ctx, 'config')
      }
      getSnapshot() {
        return this.snapshot
      }
    }

    const kernel = createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, InlineConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)

      const sharedSession: AgentSessionRecord = {
        id: 'sess-shared-stop-1',
        conversationKey: 'group:mock:ch-shared',
        route: {
          platform: 'mock',
          botId: 'bot-stop',
          channelId: 'ch-shared',
          threadId: null,
        },
        platform: 'mock',
        botId: 'bot-stop',
        channelId: 'ch-shared',
        threadId: null,
        ownerUserId: null,
        parentSessionId: null,
        status: AgentSessionStatus.IDLE,
        modelId: 'mock/test',
        lastSeq: 0,
        tokenUsage: toSessionTokenUsageTotals(EMPTY_TOKEN_USAGE_BUCKETS),
        createdAt: FIXED_TIME_MS,
        updatedAt: FIXED_TIME_MS,
      }

      let cancelCount = 0
      let shouldThrowConcurrencyLimit = false
      let currentActiveTurn: {
        readonly turnId: string
        readonly sessionId: string
        readonly principal: {
          readonly userId: string | null
          readonly displayName: string
          readonly role: string
          readonly isAdmin: boolean
        }
      } | null = null
      const sentNotices: string[] = []

      kernel.root.protocol.registerBot({
        platform: 'mock',
        botId: 'bot-stop',
        selfId: 'self-stop',
        loginStatus: 'online',
        capabilities: {
          canEditMessage: false,
          canDeleteMessage: false,
          canSendButtons: false,
          canSendMedia: false,
          canReact: false,
          maxTextLength: 4000,
        },
        async sendMessage(_target: ChannelTarget, content: readonly Element[]) {
          sentNotices.push(extractAllTextFromElements(content))
          return { messageId: `notice-${String(sentNotices.length)}`, timestamp: FIXED_TIME_MS }
        },
      } as never)

      const fakeAgent = {
        listTools: () => [],
        registerTool: () => () => {},
        findLatestSession: async () => sharedSession,
        createSession: async () => sharedSession,
        getActiveTurn: () => currentActiveTurn,
        cancelSession: async () => {
          cancelCount += 1
          return true
        },
        submitTurn: async () => {
          if (shouldThrowConcurrencyLimit) {
            throw new ElysiaError({
              code: AgentErrorCode.CONCURRENCY_LIMIT,
              domain: ErrorDomain.AGENT,
              message: 'Session queue full',
              httpStatus: 429,
            })
          }
          return { turnId: 'turn-1', sessionId: sharedSession.id }
        },
        resolveApproval: async () => {},
        on: () => () => {},
      }
      kernel.root.provide('agent', fakeAgent as never)

      await kernel.mountRootChild(RootChildGroup.BUSINESS, BotAgentFusionService, {
        config: {
          coalesce: { enabled: false },
          streaming: { enabled: false },
        },
      })

      const fusion = kernel.root.get('fusion', true) as unknown as {
        submitPendingMessages(conversationKey: string, items: readonly unknown[]): Promise<void>
      }

      const initiatorUser = await kernel.root.identity.resolveOrCreateAccount({
        platform: 'mock',
        platformUid: 'u-initiator',
        displayName: 'Initiator',
      })
      await kernel.root.identity.resolveOrCreateAccount({
        platform: 'mock',
        platformUid: 'u-bystander',
        displayName: 'Bystander',
      })
      const adminUser = await kernel.root.identity.resolveOrCreateAccount({
        platform: 'mock',
        platformUid: 'u-admin',
        displayName: 'Admin',
      })
      const adminRank =
        kernel.root.permissions.listLevels().find((lvl) => lvl.tierAlias === DefaultTier.ADMIN)
          ?.rank ?? 100
      await kernel.root.identity.setUserLevel(adminUser.id, adminRank)

      const target: ChannelTarget = {
        platform: 'mock',
        botId: 'bot-stop',
        channelId: 'ch-shared',
        isDirect: false,
      }

      const resolveFor = (platformUid: string, displayName: string) =>
        kernel.root.identity.resolvePrincipal({
          id: `evt-${platformUid}`,
          type: 'message',
          platform: 'mock',
          botId: 'bot-stop',
          selfId: 'self-stop',
          timestamp: FIXED_TIME_MS,
          channel: { id: 'ch-shared', type: ChannelType.TEXT },
          author: { user: { id: platformUid, name: displayName } },
          message: { id: `m-${platformUid}`, elements: [], text: '/stop' },
        } as never)

      const bystanderPrincipal = await resolveFor('u-bystander', 'Bystander')
      const initiatorPrincipal = await resolveFor('u-initiator', 'Initiator')
      const adminPrincipal = await resolveFor('u-admin', 'Admin')
      const unboundGuestMemberPrincipal = {
        ...bystanderPrincipal,
        userId: null,
        platformUid: 'u-unbound-guest',
        displayName: 'UnboundGuest',
      }

      // R6-N10b: Populate sessionLastInitiatorUserId through real submitPendingMessages() (no private map poke).
      await fusion.submitPendingMessages(sharedSession.conversationKey, [
        {
          target,
          locale: 'en-US',
          resolvedKey: {
            conversationKey: sharedSession.conversationKey,
            threadId: null,
          },
          principalRef: {
            userId: initiatorUser.id,
            displayName: 'Initiator',
            role: 'member',
            isAdmin: false,
          },
          roles: [],
          message: {
            messageId: 'msg-init-1',
            timestamp: FIXED_TIME_MS,
            text: 'start queued turn',
          },
          hasMedia: false,
          mediaElements: [],
          profile: {
            modelId: 'mock/test',
            routingMode: 'shared',
            busyPolicy: 'followup',
            autoForkOnQuote: false,
            ambientBufferEnabled: false,
            ambientMaxMessages: 0,
          },
        },
      ])

      // 1) Idle/queued branch (activeTurn === null): Bystander member cannot cancel someone else's queued turn.
      const bystanderResult = await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: bystanderPrincipal,
      })
      expect(cancelCount).toBe(0)
      expect(bystanderResult.output).toBeDefined()

      // 2) Idle/queued branch (activeTurn === null): Original initiator recorded by submitPendingMessages CAN cancel.
      await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: initiatorPrincipal,
      })
      expect(cancelCount).toBe(1)

      // 3) Idle/queued branch (activeTurn === null): Admin CAN always cancel.
      await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: adminPrincipal,
      })
      expect(cancelCount).toBe(2)

      // 4) R6-N10a: Active-turn branch (activeTurn !== null) with bound initiator userId.
      currentActiveTurn = {
        turnId: 'turn-active-bound',
        sessionId: sharedSession.id,
        principal: {
          userId: initiatorUser.id,
          displayName: 'Initiator',
          role: 'member',
          isAdmin: false,
        },
      }

      const activeBystanderResult = await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: bystanderPrincipal,
      })
      expect(cancelCount).toBe(2)
      expect(activeBystanderResult.output).toBeDefined()

      await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: initiatorPrincipal,
      })
      expect(cancelCount).toBe(3)

      await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: adminPrincipal,
      })
      expect(cancelCount).toBe(4)

      // 5) R6-N10a: Active-turn branch where activeTurn.principal.userId === null (unbound guest).
      // Another unbound principal (callerUserId === null) MUST be denied (null !== null match guard),
      // while an admin can still stop the session.
      currentActiveTurn = {
        turnId: 'turn-active-unbound',
        sessionId: sharedSession.id,
        principal: {
          userId: null,
          displayName: 'AnonymousGuest',
          role: 'guest',
          isAdmin: false,
        },
      }

      const unboundCallerResult = await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: unboundGuestMemberPrincipal,
      })
      expect(cancelCount).toBe(4)
      expect(String(unboundCallerResult.output ?? '')).toMatch(/发起人|initiator/i)

      await kernel.root.commands.invokeProgrammatic({
        commandName: 'stop',
        rawArgs: {},
        target,
        principal: adminPrincipal,
      })
      expect(cancelCount).toBe(5)

      currentActiveTurn = null

      // 6) CONCURRENCY_LIMIT sends a polite busy notice to the user instead of silently dropping.
      shouldThrowConcurrencyLimit = true
      await fusion.submitPendingMessages(sharedSession.conversationKey, [
        {
          target,
          locale: 'en-US',
          resolvedKey: {
            conversationKey: sharedSession.conversationKey,
            threadId: null,
          },
          principalRef: {
            userId: initiatorUser.id,
            displayName: 'Initiator',
            role: 'member',
            isAdmin: false,
          },
          roles: [],
          message: {
            messageId: 'msg-busy-1',
            timestamp: FIXED_TIME_MS,
            text: 'hello while busy',
          },
          hasMedia: false,
          mediaElements: [],
          profile: {
            modelId: 'mock/test',
            routingMode: 'shared',
            busyPolicy: 'followup',
            autoForkOnQuote: false,
            ambientBufferEnabled: false,
            ambientMaxMessages: 0,
          },
        },
      ])
      expect(sentNotices.length).toBeGreaterThanOrEqual(1)
      expect(sentNotices[0]?.length ?? 0).toBeGreaterThan(0)
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })
})
