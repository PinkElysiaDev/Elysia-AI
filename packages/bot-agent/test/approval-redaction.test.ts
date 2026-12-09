import {
  AgentEventName,
  type AgentSessionRecord,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { ApprovalStatus } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  createRootContext,
  type Fiber,
  type KernelHandle,
  LogLevel,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { type ChannelTarget, type Element, ElementType } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ApprovalNotifyMode,
  BotAgentFusionService,
  createApprovalRouter,
  createChannelRateLimiter,
} from '../src/index.ts'

const BASE_TIME_MS = 1_765_200_000_000
const APPROVAL_TTL_MS = 60_000
const CLEAN_EXIT_CODE = 0
const RATE_INTERVAL_MS = 10
const RATE_BURST_SIZE = 10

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
  readonly originTarget: ChannelTarget
  readonly adminDmTarget: ChannelTarget
  readonly sessionId: string
  readonly disposeAll: () => Promise<void>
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
      return false
    }
    async checkAll() {
      return false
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
    async resolveApproval() {
      return { approvalId: 'noop', status: 'already_resolved_or_expired' as const }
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
  return { ctx, sentMessages, originTarget, adminDmTarget, sessionId, disposeAll }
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
})
