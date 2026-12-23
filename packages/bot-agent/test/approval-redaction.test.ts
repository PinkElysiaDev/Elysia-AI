import {
  AgentEventName,
  type AgentSessionRecord,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { ApprovalStatus } from '@elysia-ai/database'
import {
  asUserId,
  Context,
  createKernel,
  createRootContext,
  type Fiber,
  type KernelHandle,
  LogLevel,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { type ChannelTarget, ChannelType, type Element, ElementType, h } from '@elysia-ai/protocol'
import { deriveFilterScene, type InboundSession } from '@elysia-ai/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApprovalNotifyMode,
  type ApprovalRouter,
  BotAgentFusionService,
  createApprovalRouter,
  createChannelRateLimiter,
} from '../src/index.ts'

const BASE_TIME_MS = 1_765_200_000_000
const APPROVAL_TTL_MS = 60_000
const CLEAN_EXIT_CODE = 0
const RATE_INTERVAL_MS = 10
const RATE_BURST_SIZE = 10
const BULK_RATE_BURST_SIZE = 2_000
const ADMIN_RANK = 100
const ADMIN_DEDUP_WINDOW_MS = 30_000
const WINDOW_HALF_STEP_MS = 10_000
const WINDOW_EXPIRED_STEP_MS = 35_000
const MAX_APPROVAL_CAPACITY = 512
const MAX_RESOLVED_CAPACITY = 256
const RESOLVED_OVERFLOW_COUNT = 280
const PENDING_OVERFLOW_COUNT = 540
const WINDOW_OVERFLOW_COUNT = 540
const EVICTED_RESOLVED_INDEX = 1
const RETAINED_RESOLVED_INDEX = RESOLVED_OVERFLOW_COUNT
const EVICTED_PENDING_INDEX = 1
const RETAINED_PENDING_INDEX = PENDING_OVERFLOW_COUNT
const MIXED_RESOLVED_COUNT = 40
const MIXED_EXTRA_PENDING_COUNT = 30
const MIXED_PENDING_COUNT = MAX_APPROVAL_CAPACITY - MIXED_EXTRA_PENDING_COUNT

const SK_KEY_FIELD_SECRET = 'sk-ant-api03-field-secret-111111'
const SK_INLINE_SECRET = 'sk-ant-api03-inline-secret-222222'
const BEARER_SECRET = 'tok-group-card-bearer-333333'
const DB_URL_CREDENTIAL = 'postgres://u:p@db.prod.internal:5432/elysia'
const JUSTIFICATION_SECRET = 'sk-ant-api03-just-secret-444444'
const RESOLVED_REASON_SECRET = 'tok-resolved-reason-secret-555555'
const CUSTOM_PROD_SECRET = 'custom-prod-secret-9999'

interface CapturedOutboundMessage {
  readonly target: ChannelTarget
  readonly content: unknown
}

interface ApprovalHarness {
  readonly ctx: Context
  readonly sentMessages: CapturedOutboundMessage[]
  readonly resolvedCalls: Array<{
    readonly approvalId: string
    readonly decision: 'approved' | 'rejected'
  }>
  readonly originTarget: ChannelTarget
  readonly adminDmTarget: ChannelTarget
  readonly sessionId: string
  readonly setAuthorizePermissions: (isAuthorized: boolean) => void
  readonly disposeAll: () => Promise<void>
}

interface ApprovalRouterInternalCounts {
  readonly trackedApprovals: Set<string>
  readonly dispatchedByApproval: Map<string, readonly unknown[]>
  readonly cardByMessageKey: Map<string, unknown>
  readonly originTargetByApproval: Map<string, unknown>
  readonly syncRecordsByApproval: Map<string, readonly unknown[]>
  readonly resolvedEventsByApproval: Map<string, unknown>
  readonly syncedCardKeys: Map<string, ReadonlySet<string>>
  readonly dispatchedChannelKeys: Map<string, ReadonlySet<string>>
  readonly notifiedAdminApprovalKeys: Map<string, ReadonlySet<string>>
  readonly adminWindowLastSentAt: Map<string, number>
}

function readInternalRouterState(router: ApprovalRouter): ApprovalRouterInternalCounts {
  return router as unknown as ApprovalRouterInternalCounts
}

function createQuotedReplySession(params: {
  readonly target: ChannelTarget
  readonly quoteMessageId: string
  readonly text: string
  readonly messageId: string
}): InboundSession {
  const userId = asUserId('u-admin-1')
  const elements: readonly Element[] = [h.text(params.text)]
  return {
    sessionId: `in-${params.messageId}`,
    traceId: `trace-${params.messageId}`,
    timestamp: BASE_TIME_MS,
    target: params.target,
    principal: {
      userId,
      platform: params.target.platform,
      platformUid: 'qq-admin-1',
      displayName: 'AdminOne',
      level: ADMIN_RANK,
      levelId: 'admin',
      flags: 0,
      locale: 'zh-CN',
      isBound: true,
      isSelf: false,
      isBot: false,
      roles: [],
    },
    platform: params.target.platform,
    botId: params.target.botId,
    scene: deriveFilterScene(params.target),
    channelId: params.target.channelId,
    guildId: params.target.guildId,
    threadId: params.target.threadId,
    isDirect: params.target.isDirect,
    messageId: params.messageId,
    userId,
    platformUid: 'qq-admin-1',
    isSelf: false,
    isBot: false,
    observeOnly: false,
    isMentionedSelf: false,
    echoHop: 0,
    rawEvent: {
      eventId: `evt-${params.messageId}`,
      type: 'message',
      platform: params.target.platform,
      botId: params.target.botId,
      timestamp: BASE_TIME_MS,
      target: params.target,
      author: { user: { id: 'qq-admin-1', name: 'AdminOne', isBot: false }, isSelf: false },
      message: {
        id: params.messageId,
        elements,
        text: params.text,
        channel: {
          id: params.target.channelId,
          type: params.target.isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
          guildId: params.target.guildId,
        },
        author: { user: { id: 'qq-admin-1', name: 'AdminOne', isBot: false }, isSelf: false },
        quote: { id: params.quoteMessageId },
        createdAt: BASE_TIME_MS,
      },
    },
    elements,
    text: params.text,
    strippedText: params.text,
    locale: 'zh-CN',
    signal: new AbortController().signal,
    state: new Map<string, unknown>(),
    disposed: false,
    [Context.filter]() {
      return true
    },
    async send() {
      return { cancelled: false, messageIds: [] }
    },
    async reply() {
      return { cancelled: false, messageIds: [] }
    },
    t() {
      return []
    },
    async prompt() {
      return null
    },
  }
}

function buildResolvedApprovalEvent(
  request: ApprovalRequestEvent,
  resolvedAt = BASE_TIME_MS + 1_000,
): ApprovalResolvedEvent {
  return Object.freeze({
    approvalId: request.approvalId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    status: ApprovalStatus.APPROVED,
    resolvedByUserId: 'admin-1',
    reason: 'approved in test',
    resolvedAt,
  })
}

const activeKernels: KernelHandle[] = []
const activeDisposers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const dispose = activeDisposers.pop()
    await dispose?.()
  }
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
})

function extractRenderedText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content
    .map((item) => {
      const element = item as Element
      if (element.type === ElementType.TEXT) {
        return String((element.attrs as { readonly content?: string }).content ?? '')
      }
      return JSON.stringify(element)
    })
    .join('\n')
}

async function mountApprovalServices(ctx: Context): Promise<ApprovalHarness> {
  const sentMessages: CapturedOutboundMessage[] = []
  const resolvedCalls: Array<{
    readonly approvalId: string
    readonly decision: 'approved' | 'rejected'
  }> = []
  let isPermissionAuthorized = false
  const sessionId = 'sess-approval-redaction-1'
  const originTarget: ChannelTarget = Object.freeze({
    platform: 'onebot',
    botId: 'bot-1',
    channelId: 'group-900',
    guildId: 'group-900',
    isDirect: false,
  })
  const adminDmTarget: ChannelTarget = Object.freeze({
    platform: 'onebot',
    botId: 'bot-1',
    channelId: 'dm-admin-1',
    isDirect: true,
  })
  const sessionRecord: AgentSessionRecord = {
    id: sessionId,
    conversationKey: 'ch:onebot:bot-1:group-900',
    route: {
      platform: originTarget.platform,
      botId: originTarget.botId,
      channelId: originTarget.channelId,
      threadId: null,
    },
    platform: originTarget.platform,
    botId: originTarget.botId,
    channelId: originTarget.channelId,
    threadId: null,
    ownerUserId: 'u-requester',
    parentSessionId: null,
    modelId: 'mock/model',
    status: 'waiting_approval',
    lastSeq: 1,
    tokenUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    createdAt: BASE_TIME_MS,
    updatedAt: BASE_TIME_MS,
  }

  class MockConfigService extends Service {
    static readonly provide = 'config' as const
    constructor(c: Context) {
      super(c, 'config')
    }
  }
  class MockProtocolService extends Service {
    static readonly provide = 'protocol' as const
    constructor(c: Context) {
      super(c, 'protocol')
    }
    getBot() {
      return undefined
    }
  }
  class MockRuntimeService extends Service {
    static readonly provide = 'runtime' as const
    constructor(c: Context) {
      super(c, 'runtime')
    }
    middleware() {
      return () => {}
    }
    async send(target: ChannelTarget, content: unknown) {
      sentMessages.push({ target, content })
      return { cancelled: false, messageIds: [`card-msg-${String(sentMessages.length)}`] }
    }
  }
  class MockIdentityService extends Service {
    static readonly provide = 'identity' as const
    constructor(c: Context) {
      super(c, 'identity')
    }
    async resolveAccount() {
      return null
    }
  }
  class MockPermissionsService extends Service {
    static readonly provide = 'permissions' as const
    constructor(c: Context) {
      super(c, 'permissions')
    }
    registerCapability() {
      return () => {}
    }
    listLevels() {
      return []
    }
    async check() {
      return isPermissionAuthorized
    }
    async checkAll() {
      return isPermissionAuthorized
    }
  }
  class MockAgentService extends Service {
    static readonly provide = 'agent' as const
    constructor(c: Context) {
      super(c, 'agent')
    }
    async getSession(id: string): Promise<AgentSessionRecord | null> {
      return id === sessionId ? sessionRecord : null
    }
    async getApproval() {
      return null
    }
    async resolveApproval(input: {
      readonly approvalId: string
      readonly decision: 'approved' | 'rejected'
    }) {
      resolvedCalls.push({ approvalId: input.approvalId, decision: input.decision })
      return { approvalId: input.approvalId, status: 'already_resolved_or_expired' as const }
    }
  }

  const fibers: Fiber[] = [
    await ctx.plugin(MockConfigService),
    await ctx.plugin(MockProtocolService),
    await ctx.plugin(MockRuntimeService),
    await ctx.plugin(MockIdentityService),
    await ctx.plugin(MockPermissionsService),
    await ctx.plugin(MockAgentService),
  ]

  const disposeAll = async (): Promise<void> => {
    for (const fiber of [...fibers].reverse()) {
      await fiber.dispose()
    }
  }
  activeDisposers.push(disposeAll)
  return {
    ctx,
    sentMessages,
    resolvedCalls,
    originTarget,
    adminDmTarget,
    sessionId,
    setAuthorizePermissions(isAuthorized: boolean) {
      isPermissionAuthorized = isAuthorized
    },
    disposeAll,
  }
}

function buildSensitiveApprovalRequest(
  sessionId: string,
  approvalId: string,
  extraArgs?: Readonly<Record<string, unknown>>,
): ApprovalRequestEvent {
  return Object.freeze({
    approvalId,
    sessionId,
    turnId: 'turn-redact-1',
    toolCallId: `call-${approvalId}`,
    toolName: 'shell.exec',
    normalizedArgs: Object.freeze({
      apiKey: SK_KEY_FIELD_SECRET,
      command: `curl -H "x-key: ${SK_INLINE_SECRET}" -H "Authorization: Bearer ${BEARER_SECRET}" ${DB_URL_CREDENTIAL}`,
      ...extraArgs,
    }),
    riskLevel: ToolRiskLevel.HIGH,
    requestedByUserId: 'u-requester',
    justification: `Execute with ${JUSTIFICATION_SECRET} and Bearer ${BEARER_SECRET}`,
    expiresAt: BASE_TIME_MS + APPROVAL_TTL_MS,
    createdAt: BASE_TIME_MS,
  })
}

describe('ApprovalRouter & BotAgentFusionService approval card redaction', () => {
  it('scrubs API keys, Bearer tokens, and URL passwords from group cards even when no redactor is passed', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)

    // Mount BotAgentFusionService WITHOUT passing options.redactor.
    const fusionFiber = await root.plugin(BotAgentFusionService)
    activeDisposers.push(() => fusionFiber.dispose())

    const router = root.fusion.getApprovalRouter()
    expect(router).not.toBeNull()

    const requestEvent = buildSensitiveApprovalRequest(harness.sessionId, 'appr-no-redactor-1')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, requestEvent)
    await router?.flushPendingTasks()

    expect(harness.sentMessages).toHaveLength(1)
    const groupCardText = extractRenderedText(harness.sentMessages[0]?.content)
    for (const secret of [
      SK_KEY_FIELD_SECRET,
      SK_INLINE_SECRET,
      BEARER_SECRET,
      DB_URL_CREDENTIAL,
      JUSTIFICATION_SECRET,
    ]) {
      expect(groupCardText).not.toContain(secret)
    }
    expect(groupCardText).toContain('[REDACTED]')
    expect(groupCardText).toContain('Bearer ***')
    expect(groupCardText).toContain('postgres://u:***@db.prod.internal:5432/elysia')

    // Terminal card update also redacts sensitive reason text.
    const resolvedEvent: ApprovalResolvedEvent = Object.freeze({
      approvalId: requestEvent.approvalId,
      sessionId: harness.sessionId,
      turnId: requestEvent.turnId,
      toolCallId: requestEvent.toolCallId,
      toolName: requestEvent.toolName,
      status: ApprovalStatus.REJECTED,
      resolvedByUserId: 'admin-1',
      reason: `Rejected leaking Bearer ${RESOLVED_REASON_SECRET}`,
      resolvedAt: BASE_TIME_MS + 1_000,
    })
    root.events.emit(AgentEventName.APPROVAL_RESOLVED, resolvedEvent)
    await router?.flushPendingTasks()

    expect(harness.sentMessages).toHaveLength(2)
    const terminalText = extractRenderedText(harness.sentMessages[1]?.content)
    expect(terminalText).not.toContain(RESOLVED_REASON_SECRET)
    expect(terminalText).toContain('Bearer ***')
  })

  it('scrubs custom secrets registered on kernel.redactor across both group cards and admin DM cards', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/bot-agent-redaction-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)
    const harness = await mountApprovalServices(kernel.root)

    // Inject kernel.redactor into BotAgentFusionService, then register a custom secret dynamically.
    const fusionFiber = await kernel.root.plugin(BotAgentFusionService, {
      redactor: kernel.redactor,
      config: {
        approvalRelay: {
          notifyMode: ApprovalNotifyMode.BOTH,
        },
      },
      resolveAdminTargets: () => [
        Object.freeze({ adminUserId: 'admin-1', target: harness.adminDmTarget }),
      ],
    })
    activeDisposers.push(() => fusionFiber.dispose())

    kernel.redactor.register(CUSTOM_PROD_SECRET)

    const router = kernel.root.fusion.getApprovalRouter()
    expect(router).not.toBeNull()

    const requestEvent = buildSensitiveApprovalRequest(harness.sessionId, 'appr-custom-secret-1', {
      payload: `deploy --secret-arg ${CUSTOM_PROD_SECRET}`,
    })
    kernel.root.events.emit(AgentEventName.APPROVAL_REQUESTED, {
      ...requestEvent,
      justification: `Needs ${CUSTOM_PROD_SECRET} in production`,
    })
    await router?.flushPendingTasks()

    expect(harness.sentMessages).toHaveLength(2)
    const channelMessage = harness.sentMessages.find(
      (msg) => msg.target.channelId === harness.originTarget.channelId,
    )
    const dmMessage = harness.sentMessages.find(
      (msg) => msg.target.channelId === harness.adminDmTarget.channelId,
    )
    expect(channelMessage).toBeDefined()
    expect(dmMessage).toBeDefined()

    for (const rendered of [
      extractRenderedText(channelMessage?.content),
      extractRenderedText(dmMessage?.content),
    ]) {
      expect(rendered).not.toContain(CUSTOM_PROD_SECRET)
      expect(rendered).not.toContain(SK_KEY_FIELD_SECRET)
      expect(rendered).not.toContain(SK_INLINE_SECRET)
      expect(rendered).not.toContain(BEARER_SECRET)
      expect(rendered).not.toContain(DB_URL_CREDENTIAL)
      expect(rendered).toContain('***')
    }
  })

  it('defaults to createSecretRedactor when ApprovalRouter is constructed directly without redactor', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: RATE_BURST_SIZE,
    })
    const router = createApprovalRouter({
      ctx: root,
      rateLimiter,
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      router.dispose()
      rateLimiter.clear()
    })

    const requestEvent = buildSensitiveApprovalRequest(harness.sessionId, 'appr-direct-router-1')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, requestEvent)
    await router.flushPendingTasks()

    expect(harness.sentMessages).toHaveLength(1)
    const cardText = extractRenderedText(harness.sentMessages[0]?.content)
    expect(cardText).not.toContain(SK_KEY_FIELD_SECRET)
    expect(cardText).not.toContain(SK_INLINE_SECRET)
    expect(cardText).not.toContain(BEARER_SECRET)
    expect(cardText).not.toContain(DB_URL_CREDENTIAL)
    expect(cardText).toContain('[REDACTED]')
    expect(cardText).toContain('Bearer ***')
  })

  it('resolves tracked cards via O(1) index across guildId-less fallback and rejects spoofed guilds', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    harness.setAuthorizePermissions(true)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const fallbackRouter = createApprovalRouter({
      ctx: root,
      rateLimiter,
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      fallbackRouter.dispose()
      rateLimiter.clear()
    })

    const fallbackReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-index-fallback')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, fallbackReq)
    await fallbackRouter.flushPendingTasks()
    const fallbackCard = fallbackRouter.getDispatchedCards(fallbackReq.approvalId)[0]
    expect(fallbackCard?.target.guildId).toBeUndefined()

    const isFallbackHandled = await fallbackRouter.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: fallbackCard?.messageId ?? '',
        text: '批准',
        messageId: 'reply-fallback-1',
      }),
    )
    expect(isFallbackHandled).toBe(true)
    expect(harness.resolvedCalls.at(-1)).toEqual({
      approvalId: fallbackReq.approvalId,
      decision: 'approved',
    })
    fallbackRouter.dispose()
  })

  it('matches explicit guild targets in O(1) card index while rejecting cross-guild spoofing', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    harness.setAuthorizePermissions(true)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const guildRouter = createApprovalRouter({
      ctx: root,
      rateLimiter,
      resolveSessionTarget: () => harness.originTarget,
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      guildRouter.dispose()
      rateLimiter.clear()
    })

    const guildReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-index-guild')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, guildReq)
    await guildRouter.flushPendingTasks()
    const guildCard = guildRouter.getDispatchedCards(guildReq.approvalId)[0]
    expect(guildCard?.target.guildId).toBe(harness.originTarget.guildId)

    const isSpoofedHandled = await guildRouter.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: { ...harness.originTarget, guildId: 'group-spoofed' },
        quoteMessageId: guildCard?.messageId ?? '',
        text: '批准',
        messageId: 'reply-spoof-1',
      }),
    )
    expect(isSpoofedHandled).toBe(false)

    const isValidHandled = await guildRouter.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: guildCard?.messageId ?? '',
        text: '拒绝',
        messageId: 'reply-valid-1',
      }),
    )
    expect(isValidHandled).toBe(true)
    expect(harness.resolvedCalls.at(-1)).toEqual({
      approvalId: guildReq.approvalId,
      decision: 'rejected',
    })
  })

  it('cleans terminal dispatch maps immediately and purges card index when resolved history evicts', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    harness.setAuthorizePermissions(true)
    let nowMs = BASE_TIME_MS
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const router = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: { notifyMode: ApprovalNotifyMode.BOTH, adminDedupWindowMs: ADMIN_DEDUP_WINDOW_MS },
      resolveSessionTarget: () => harness.originTarget,
      resolveAdminTargets: () => [
        Object.freeze({ adminUserId: 'admin-1', target: harness.adminDmTarget }),
      ],
      now: () => nowMs,
    })
    activeDisposers.push(async () => {
      router.dispose()
      rateLimiter.clear()
    })

    let firstMsgId = ''
    let lastMsgId = ''
    for (let idx = 1; idx <= RESOLVED_OVERFLOW_COUNT; idx += 1) {
      nowMs += WINDOW_EXPIRED_STEP_MS
      const req = buildSensitiveApprovalRequest(harness.sessionId, `appr-res-${String(idx)}`)
      root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
      await router.flushPendingTasks()
      const channelCard = router
        .getDispatchedCards(req.approvalId)
        .find((c) => c.kind === 'channel')
      if (idx === EVICTED_RESOLVED_INDEX) firstMsgId = channelCard?.messageId ?? ''
      if (idx === RETAINED_RESOLVED_INDEX) lastMsgId = channelCard?.messageId ?? ''
      root.events.emit(AgentEventName.APPROVAL_RESOLVED, buildResolvedApprovalEvent(req, nowMs + 1))
      await router.flushPendingTasks()
    }

    const internal = readInternalRouterState(router)
    expect(internal.originTargetByApproval.size).toBe(0)
    expect(internal.dispatchedChannelKeys.size).toBe(0)
    expect(internal.notifiedAdminApprovalKeys.size).toBe(0)
    expect(internal.resolvedEventsByApproval.size).toBe(MAX_RESOLVED_CAPACITY)
    expect(internal.dispatchedByApproval.size).toBe(MAX_RESOLVED_CAPACITY)
    expect(internal.syncRecordsByApproval.size).toBe(MAX_RESOLVED_CAPACITY)
    expect(internal.syncedCardKeys.size).toBe(MAX_RESOLVED_CAPACITY)
    expect(router.getDispatchedCards(`appr-res-${String(EVICTED_RESOLVED_INDEX)}`)).toHaveLength(0)
    expect(router.getSyncRecords(`appr-res-${String(RETAINED_RESOLVED_INDEX)}`)).toHaveLength(2)

    const isEvictedHandled = await router.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: firstMsgId,
        text: '批准',
        messageId: 'reply-evicted-res',
      }),
    )
    const isRetainedHandled = await router.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: lastMsgId,
        text: '批准',
        messageId: 'reply-retained-res',
      }),
    )
    expect(isEvictedHandled).toBe(false)
    expect(isRetainedHandled).toBe(true)
  })

  it('bounds all pending maps at LRU capacity 512 and deletes evicted cards from O(1) index', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    harness.setAuthorizePermissions(true)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const router = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: { notifyMode: ApprovalNotifyMode.CHANNEL_CARD },
      resolveSessionTarget: () => harness.originTarget,
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      router.dispose()
      rateLimiter.clear()
    })

    let firstPendingMsgId = ''
    let lastPendingMsgId = ''
    for (let idx = 1; idx <= PENDING_OVERFLOW_COUNT; idx += 1) {
      const req = buildSensitiveApprovalRequest(harness.sessionId, `appr-pend-${String(idx)}`)
      root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
      await router.flushPendingTasks()
      const card = router.getDispatchedCards(req.approvalId)[0]
      if (idx === EVICTED_PENDING_INDEX) firstPendingMsgId = card?.messageId ?? ''
      if (idx === RETAINED_PENDING_INDEX) lastPendingMsgId = card?.messageId ?? ''
    }

    const internal = readInternalRouterState(router)
    expect(internal.trackedApprovals.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(internal.dispatchedByApproval.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(internal.originTargetByApproval.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(internal.dispatchedChannelKeys.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(internal.cardByMessageKey.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(router.getDispatchedCards(`appr-pend-${String(EVICTED_PENDING_INDEX)}`)).toHaveLength(0)

    const isEvictedHandled = await router.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: firstPendingMsgId,
        text: '批准',
        messageId: 'reply-evicted-pend',
      }),
    )
    const isRetainedHandled = await router.tryHandleTextReplyApproval(
      createQuotedReplySession({
        target: harness.originTarget,
        quoteMessageId: lastPendingMsgId,
        text: '批准',
        messageId: 'reply-retained-pend',
      }),
    )
    expect(isEvictedHandled).toBe(false)
    expect(isRetainedHandled).toBe(true)
  })

  it('prunes expired adminWindowLastSentAt entries on write and terminal cleanup while bounding bursts', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    let nowMs = BASE_TIME_MS
    let activeChannelNum = 0
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const router = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: {
        notifyMode: ApprovalNotifyMode.BOTH,
        adminDedupWindowMs: ADMIN_DEDUP_WINDOW_MS,
      },
      resolveSessionTarget: () =>
        Object.freeze({
          platform: 'onebot',
          botId: 'bot-1',
          channelId: `group-win-${String(activeChannelNum)}`,
          guildId: `group-win-${String(activeChannelNum)}`,
          isDirect: false,
        }),
      resolveAdminTargets: () => [
        Object.freeze({ adminUserId: 'admin-1', target: harness.adminDmTarget }),
      ],
      now: () => nowMs,
    })
    activeDisposers.push(async () => {
      router.dispose()
      rateLimiter.clear()
    })

    for (let idx = 1; idx <= WINDOW_OVERFLOW_COUNT; idx += 1) {
      activeChannelNum = idx
      root.events.emit(
        AgentEventName.APPROVAL_REQUESTED,
        buildSensitiveApprovalRequest(harness.sessionId, `appr-win-${String(idx)}`),
      )
      await router.flushPendingTasks()
    }
    const internal = readInternalRouterState(router)
    expect(internal.adminWindowLastSentAt.size).toBe(MAX_APPROVAL_CAPACITY)

    const dmSentBeforeDup = harness.sentMessages.filter(
      (msg) => msg.target.channelId === harness.adminDmTarget.channelId,
    ).length
    nowMs += WINDOW_HALF_STEP_MS
    const dupReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-win-dup')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, dupReq)
    await router.flushPendingTasks()
    // In `both` mode, channel card is dispatched while redundant admin DM reminder is deduplicated.
    expect(
      harness.sentMessages.filter(
        (msg) => msg.target.channelId === harness.adminDmTarget.channelId,
      ),
    ).toHaveLength(dmSentBeforeDup)

    nowMs += WINDOW_EXPIRED_STEP_MS
    root.events.emit(AgentEventName.APPROVAL_RESOLVED, buildResolvedApprovalEvent(dupReq, nowMs))
    await router.flushPendingTasks()
    expect(internal.adminWindowLastSentAt.size).toBe(0)
  })

  it('evicts resolved approvals ahead of active pending approvals when total capacity exceeds 512', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const mixedRouter = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: { notifyMode: ApprovalNotifyMode.CHANNEL_CARD },
      resolveSessionTarget: () => harness.originTarget,
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      mixedRouter.dispose()
      rateLimiter.clear()
    })

    for (let idx = 1; idx <= MIXED_RESOLVED_COUNT; idx += 1) {
      const req = buildSensitiveApprovalRequest(harness.sessionId, `mix-res-${String(idx)}`)
      root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
      await mixedRouter.flushPendingTasks()
      root.events.emit(AgentEventName.APPROVAL_RESOLVED, buildResolvedApprovalEvent(req))
      await mixedRouter.flushPendingTasks()
    }
    for (let idx = 1; idx <= MIXED_PENDING_COUNT; idx += 1) {
      const req = buildSensitiveApprovalRequest(harness.sessionId, `mix-pend-${String(idx)}`)
      root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
      await mixedRouter.flushPendingTasks()
    }
    for (let idx = 1; idx <= MIXED_EXTRA_PENDING_COUNT; idx += 1) {
      const req = buildSensitiveApprovalRequest(harness.sessionId, `mix-extra-${String(idx)}`)
      root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
      await mixedRouter.flushPendingTasks()
    }

    const mixedInternal = readInternalRouterState(mixedRouter)
    expect(mixedInternal.trackedApprovals.size).toBe(MAX_APPROVAL_CAPACITY)
    expect(mixedInternal.resolvedEventsByApproval.size).toBe(0)
    expect(mixedRouter.getDispatchedCards('mix-pend-1')).toHaveLength(1)
    expect(mixedRouter.getDispatchedCards('mix-res-1')).toHaveLength(0)
    expect(mixedRouter.getDispatchedCards(`mix-res-${String(MIXED_RESOLVED_COUNT)}`)).toHaveLength(
      0,
    )
  })

  it('logs explicit warn when admin_dm resolves zero targets or has no resolver configured', async () => {
    const warnings: string[] = []
    const root = createRootContext()
    const origLogger = root.logger
    const boundOrigLogger = origLogger.bind(root)
    root.logger = Object.assign((scope?: string) => {
      const base = boundOrigLogger(scope)
      return {
        ...base,
        warn: (_details: unknown, message?: string) => {
          if (typeof message === 'string') warnings.push(message)
        },
      }
    }, origLogger) as typeof root.logger
    const harness = await mountApprovalServices(root)
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })

    const noResolverRouter = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: { notifyMode: ApprovalNotifyMode.ADMIN_DM },
      now: () => BASE_TIME_MS,
    })
    const emptyTargetsRouter = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: { notifyMode: ApprovalNotifyMode.ADMIN_DM },
      resolveAdminTargets: async () => [],
      now: () => BASE_TIME_MS,
    })
    activeDisposers.push(async () => {
      noResolverRouter.dispose()
      emptyTargetsRouter.dispose()
      rateLimiter.clear()
    })

    const req = buildSensitiveApprovalRequest(harness.sessionId, 'appr-admin-dm-warn')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, req)
    await noResolverRouter.flushPendingTasks()
    await emptyTargetsRouter.flushPendingTasks()

    expect(warnings.some((msg) => msg.includes('no resolveAdminTargets resolver'))).toBe(true)
    expect(warnings.some((msg) => msg.includes('zero reachable admin targets'))).toBe(true)
  })

  it('R3-N7: delivers consecutive distinct approvals in admin_dm mode without swallowing and falls back on DM failure', async () => {
    const root = createRootContext()
    const harness = await mountApprovalServices(root)
    let nowMs = BASE_TIME_MS
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: BULK_RATE_BURST_SIZE,
    })
    const router = createApprovalRouter({
      ctx: root,
      rateLimiter,
      config: {
        notifyMode: ApprovalNotifyMode.ADMIN_DM,
        adminDedupWindowMs: ADMIN_DEDUP_WINDOW_MS,
      },
      resolveSessionTarget: () => harness.originTarget,
      resolveAdminTargets: () => [
        Object.freeze({ adminUserId: 'admin-1', target: harness.adminDmTarget }),
      ],
      now: () => nowMs,
    })
    activeDisposers.push(async () => {
      router.dispose()
      rateLimiter.clear()
    })

    // Two distinct approvals from the same channel within 30s must BOTH reach the admin DM.
    const firstReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-dm-seq-1')
    const secondReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-dm-seq-2')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, firstReq)
    await router.flushPendingTasks()
    nowMs += WINDOW_HALF_STEP_MS
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, secondReq)
    await router.flushPendingTasks()

    const dmMessages = harness.sentMessages.filter(
      (msg) => msg.target.channelId === harness.adminDmTarget.channelId,
    )
    expect(dmMessages).toHaveLength(2)

    // Re-emitting the exact same approvalId stays idempotent (still 2 DM cards).
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, secondReq)
    await router.flushPendingTasks()
    expect(
      harness.sentMessages.filter(
        (msg) => msg.target.channelId === harness.adminDmTarget.channelId,
      ),
    ).toHaveLength(2)

    // When all admin DM deliveries fail in admin_dm mode, fall back to origin channel card.
    const originalSend = root.runtime.send.bind(root.runtime)
    root.runtime.send = async (target, content, options) => {
      if (target.channelId === harness.adminDmTarget.channelId) {
        return { cancelled: true, reason: 'dm_blocked', messageIds: [] }
      }
      return originalSend(target, content, options)
    }
    const thirdReq = buildSensitiveApprovalRequest(harness.sessionId, 'appr-dm-fallback-3')
    root.events.emit(AgentEventName.APPROVAL_REQUESTED, thirdReq)
    await router.flushPendingTasks()

    const fallbackChannelMessages = harness.sentMessages.filter(
      (msg) => msg.target.channelId === harness.originTarget.channelId,
    )
    expect(fallbackChannelMessages).toHaveLength(1)
    const internal = readInternalRouterState(router)
    expect(internal.notifiedAdminApprovalKeys.has('appr-dm-fallback-3')).toBe(false)
  })
})
