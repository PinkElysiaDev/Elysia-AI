/**
 * Native L4 Bot x Agent fusion service (`BotAgentFusionService` / `ctx.fusion`).
 *
 * Bridges `ctx.protocol`, `ctx.runtime`, `ctx.permissions`, `ctx.identity`, and `ctx.agent`
 * with zero direct database writes: samples ambient chat at `PREPROCESS (-50)`, handles
 * triggers/coalescing/delegated bypass at `FUSION (500)`, releases transient `InboundSession`
 * immediately via `handled()`, projects streams via persistent `ChannelTarget` through
 * `StreamHub` + `ChannelRateLimiter`, and enforces live `ctx.permissions` checks in
 * `tools/pre-execute`.
 */

import {
  AgentErrorCode,
  AgentEventName,
  type AgentStepContext,
  buildMemoryScopeQuery,
  type ContentBlock,
  ContentBlockType,
  formatMemoryContextSection,
  InboxMode,
  KeyedSerialLock,
  type LlmMessage,
  LlmMessageRole,
  MemoryScene,
  type MemoryServiceApi,
  type PrincipalRef,
  SKILL_READ_CAPABILITY,
  type StepResult,
  SUBAGENT_CANCEL_CAPABILITY,
  SUBAGENT_FORK_CAPABILITY,
  SUBAGENT_SPAWN_CAPABILITY,
  SUBAGENT_STATUS_CAPABILITY,
  ToolCategory,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolFilterContext,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  toMemoryPromptSlotItems,
} from '@elysia-ai/agent'
import {
  asUserId,
  type Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import {
  type BotCapabilities,
  type ChannelTarget,
  type Element,
  ElementType,
  type MessageDeletedEvent,
  type MessageUpdatedEvent,
  serializeChannelTargetKey,
} from '@elysia-ai/protocol'
import {
  type CommandInvocationContext,
  type CommandService,
  DefaultTier,
  deriveFilterScene,
  handled,
  type InboundSession,
  MiddlewareOrder,
  type MiddlewareResult,
  type PermissionPrincipal,
  type PermissionScope,
  type Principal,
  resolveDefaultTierRank,
  UserFlag,
} from '@elysia-ai/runtime'
import {
  type AmbientBuffer,
  type AmbientMessageEntry,
  createAmbientBuffer,
} from './ambient-buffer.ts'
import {
  type AdminApprovalTargetResolver,
  type ApprovalRouter,
  createApprovalRouter,
} from './approval-router.ts'
import { registerBotControlTools } from './bot-tools.ts'
import {
  type BridgeCommandAsToolOptions,
  type CommandToolBridge,
  createCommandToolBridge,
  type ExposeToolAsCommandOptions,
  extractFusionTargetFromMetadata,
  isPrincipalBlocked,
  resolveGuestRank,
  resolveLevelIdForRank,
  resolveOriginChannelTarget,
} from './bridge.ts'
import {
  type BotAgentFusionConfig,
  type BotAgentFusionConfigInput,
  BusyTurnPolicy,
  type ChannelFusionProfile,
  type ChannelFusionProfileInput,
  DEFAULT_STREAM_CHUNK_MAX_CHARS,
  FusionErrorCode,
  FusionOrchestrationMode,
  parseBotAgentFusionConfig,
  resolveChannelFusionProfile,
} from './config.ts'
import {
  extractConversationKeyInput,
  type ResolvedConversationKey,
  resolveConversationKey,
} from './conversation-key.ts'
import {
  type CoalescedBatch,
  createMessageCoalescer,
  type MessageCoalescer,
  type TimerScheduler,
} from './debounce.ts'
import { buildAuthenticatedEnvelope, type EnvelopeMessage } from './envelope.ts'
import {
  type ChannelRateLimiter,
  type ChannelStreamProjector,
  createChannelRateLimiter,
  createChannelStreamProjector,
} from './im-chunker.ts'
import { createStreamHub, type StreamHub, type StreamSubscriber } from './stream-hub.ts'

const FUSION_SERVICE_KEY = 'fusion' as const
const COMMANDS_SERVICE_KEY = 'commands' as const
const CONFIG_SERVICE_KEY = 'config' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const FUSION_LOGGER_SCOPE = 'bot-agent'
const FUSION_LIFECYCLE_EFFECT_LABEL = 'bot-agent:fusion-lifecycle'
const AMBIENT_MIDDLEWARE_NAME = 'bot-agent:ambient'
const FUSION_MIDDLEWARE_NAME = 'bot-agent:fusion'
const MESSAGE_UPDATED_EVENT = 'protocol/message-updated' as const
const MESSAGE_DELETED_EVENT = 'protocol/message-deleted' as const
const CHANNEL_PROFILE_KEY_DELIMITER = ':'
const ANONYMOUS_ACTOR_PREFIX = 'anon:'
const AT_MENTION_USER_TYPE = 'user'
const INTERNAL_MEDIA_URI_PREFIX = 'internal:media/'
const DEFAULT_IMAGE_MIME_TYPE = 'image/png'
const DEFAULT_BINARY_MIME_TYPE = 'application/octet-stream'
const FUSION_ALLOWED_TOOLS_METADATA_KEY = 'fusionAllowedTools'
const FUSION_ROLES_METADATA_KEY = 'fusionRoles'
const IM_PERSONA_PROFILE_ID = 'im:persona'
const IM_PERSONA_PROFILE_DISPLAY_NAME = 'IM 角色对话'
const IM_PERSONA_PROFILE_DESCRIPTION = '面向 IM 私聊与群聊场景的纯净角色对话配置'
const IM_PERSONA_DENIED_CATEGORIES: readonly ToolCategory[] = Object.freeze([
  ToolCategory.HARNESS,
  ToolCategory.SUPER_AGENT,
])
const MEMORY_CONTEXT_OPEN_TAG = '<memory-context>'
const STREAM_DRAIN_TIMEOUT_MS = 3_000
const MAX_TRACKED_SESSIONS = 1_024
const DEFAULT_BUSY_NOTICE_TEXT = '当前会话正在处理上一条请求，请稍后再试。'
const DEFAULT_BUSY_NOTICE_EN_TEXT =
  'This conversation is currently processing your previous request. Please try again shortly.'
const BUSY_NOTICE_I18N_KEY = 'fusion.busyNotice'
const STOP_SUCCEEDED_I18N_KEY = 'fusion.stopSucceeded'
const STOP_NO_ACTIVE_I18N_KEY = 'fusion.stopNoActive'
const STOP_FORBIDDEN_I18N_KEY = 'fusion.stopForbidden'
const FUSION_STOP_COMMAND_NAME = 'stop'
const FUSION_STOP_COMMAND_ALIASES = ['cancel'] as const
const FUSION_STOP_CAPABILITY = 'cmd:agent.stop'
const USER_CANCELLED_REASON = 'user_cancelled'
const FUSION_DISPOSED_ABORT_REASON = 'fusion_disposed'
const I18N_SERVICE_KEY = 'i18n' as const
const FUSION_DEFAULT_I18N_DICTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  Object.freeze({
    zh: Object.freeze({
      fusion: Object.freeze({
        busyNotice: DEFAULT_BUSY_NOTICE_TEXT,
        stopSucceeded: '已停止当前会话正在运行的任务。',
        stopNoActive: '当前会话没有正在运行的任务。',
        stopForbidden: '只有当前任务的发起人或管理员可以停止该会话。',
      }),
    }),
    en: Object.freeze({
      fusion: Object.freeze({
        busyNotice: DEFAULT_BUSY_NOTICE_EN_TEXT,
        stopSucceeded: 'Stopped the active task in this conversation.',
        stopNoActive: 'There is no active task running in this conversation.',
        stopForbidden: 'Only the initiator of the active task or an admin can stop this session.',
      }),
    }),
  })
const BLOCKED_LEVEL_ID = 'blocked'
const BLOCKED_PERMISSION_RANK = 0
const EMPTY_USER_FLAGS = 0
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const NICKNAME_SEPARATOR_PATTERN = /^[\s,，:：]+/

const BUILTIN_AGENT_CAPABILITIES = Object.freeze([
  {
    id: SKILL_READ_CAPABILITY,
    description: 'Read SKILL.md operating manuals via skill.read',
    defaultTier: DefaultTier.GUEST,
  },
  {
    id: SUBAGENT_SPAWN_CAPABILITY,
    description: 'Spawn an isolated child subagent run with monotonically narrowed tools',
    defaultTier: DefaultTier.MEMBER,
  },
  {
    id: SUBAGENT_FORK_CAPABILITY,
    description: 'Fork a child subagent seeded from the parent completed-turn prefix',
    defaultTier: DefaultTier.MEMBER,
  },
  {
    id: SUBAGENT_STATUS_CAPABILITY,
    description: 'Inspect running or completed child subagent execution status',
    defaultTier: DefaultTier.MEMBER,
  },
  {
    id: SUBAGENT_CANCEL_CAPABILITY,
    description: 'Cancel an active child subagent execution',
    defaultTier: DefaultTier.MEMBER,
  },
  {
    id: FUSION_STOP_CAPABILITY,
    description: 'Stop the currently running Agent turn in a chat conversation',
    defaultTier: DefaultTier.MEMBER,
  },
] as const)

const MEDIA_ELEMENT_TYPES: ReadonlySet<ElementType> = new Set([
  ElementType.IMAGE,
  ElementType.AUDIO,
  ElementType.VIDEO,
  ElementType.FILE,
])

const FALLBACK_BOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: false,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: DEFAULT_STREAM_CHUNK_MAX_CHARS,
  safeChunkLength: DEFAULT_STREAM_CHUNK_MAX_CHARS,
  recommendedRatePerSec: 1,
})

/**
 * Optional configuration and deterministic test hook overrides for {@link BotAgentFusionService}.
 */
export interface BotAgentFusionServiceOptions {
  /** Optional partial fusion configuration merged and validated by {@link BotAgentFusionConfigSchema}. */
  readonly config?: BotAgentFusionConfigInput
  /** Optional injectable wall clock returning UTC epoch milliseconds. */
  readonly now?: () => number
  /** Optional injectable timer/clock scheduler for coalescing and channel rate limiting. */
  readonly scheduler?: TimerScheduler
  /** Optional shared {@link SecretRedactor} used by ambient buffers and approval cards (defaults to `createSecretRedactor()`). */
  readonly redactor?: SecretRedactor
  /** Optional resolver returning admin DM targets for `admin_dm` / `both` approval modes. */
  readonly resolveAdminTargets?: AdminApprovalTargetResolver
  /** Whether built-in `bot.*` tools default to `deferred: true` (defaults to `false`). */
  readonly isBotToolsDeferred?: boolean
  /** Whether automatic scene-scoped `agent/pre-step` memory recall is enabled (defaults to `true`). */
  readonly isMemoryRecallEnabled?: boolean
}

/**
 * Authoritative public contract exposed on `ctx.fusion`.
 */
export interface BotAgentFusionApi {
  /** Resolve the stable logical `ConversationKey` for an inbound runtime session. */
  resolveConversationKey(session: InboundSession): Promise<ResolvedConversationKey>
  /** Mount or override a channel-specific fusion profile bound to the caller's `ctx.effect`. */
  attachChannel(profile: ChannelFusionProfileInput): Disposable
  /** Explicitly bridge an exposed `ctx.commands` command into `ctx.agent` with custom options. */
  bridgeCommandAsTool(commandName: string, options?: BridgeCommandAsToolOptions): Disposable
  /** Expose a registered Agent tool as a deterministic Bot command on `ctx.commands`. */
  exposeToolAsCommand(
    toolName: string,
    commandName: string,
    options?: ExposeToolAsCommandOptions,
  ): Disposable
  /** Subscribe to a session's single-source `StreamHub` event stream bound to caller `ctx.effect`. */
  projectStream(sessionId: string, subscriber: StreamSubscriber): Disposable
  /** Read a non-destructive snapshot of buffered ambient messages for a channel or thread. */
  getAmbientSnapshot(
    platform: string,
    channelId: string,
    threadId?: string,
  ): readonly AmbientMessageEntry[]
  /** Clear all buffered ambient messages and consume cursors for a channel or thread. */
  clearAmbientBuffer(platform: string, channelId: string, threadId?: string): void
}

interface PendingFusionMessage {
  readonly target: ChannelTarget
  readonly resolvedKey: ResolvedConversationKey
  readonly profile: ChannelFusionProfile
  readonly principalRef: PrincipalRef
  readonly roles: readonly string[]
  readonly message: EnvelopeMessage
  readonly locale: string
  readonly hasMedia: boolean
  readonly mediaElements: readonly Element[]
}

interface InboundMediaResolverBot {
  resolveInboundMedia?(
    elements: readonly Element[],
    signal?: AbortSignal,
  ): Promise<readonly Element[]>
}

interface I18nOptionalService {
  define?(locale: string, dict: Readonly<Record<string, unknown>>): Disposable
  t(key: string, params?: Readonly<Record<string, unknown>>, locale?: string): string
}

function buildJsonSafeTarget(target: ChannelTarget): ChannelTarget {
  const clean: {
    platform: string
    botId: string
    channelId: string
    isDirect: boolean
    guildId?: string
    threadId?: string
  } = {
    platform: target.platform,
    botId: target.botId,
    channelId: target.channelId,
    isDirect: target.isDirect,
  }
  if (target.guildId !== undefined) clean.guildId = target.guildId
  if (target.threadId !== undefined) clean.threadId = target.threadId
  return Object.freeze(clean)
}

function buildJsonSafeScope(target: ChannelTarget): Readonly<Record<string, string>> {
  const scope: Record<string, string> = {
    platform: target.platform,
    channelId: target.channelId,
  }
  if (target.guildId !== undefined) scope.guildId = target.guildId
  return Object.freeze(scope)
}

function buildTurnFilterContext(latest: PendingFusionMessage): ToolFilterContext {
  return Object.freeze({
    platform: latest.target.platform,
    botId: latest.target.botId,
    scene: deriveFilterScene(latest.target),
    guildId: latest.target.guildId,
    channelId: latest.target.channelId,
    threadId: latest.target.threadId,
    isDirect: latest.target.isDirect,
    userId: latest.principalRef.userId,
    locale: latest.locale,
    principal: Object.freeze({ levelId: latest.principalRef.role }),
  })
}

function buildChannelOverrideKey(platform: string, botId: string, channelId: string): string {
  return [
    encodeURIComponent(platform),
    encodeURIComponent(botId),
    encodeURIComponent(channelId),
  ].join(CHANNEL_PROFILE_KEY_DELIMITER)
}

function resolveActorCoalesceId(session: InboundSession): string {
  return session.userId !== null && session.userId.length > 0
    ? session.userId
    : `${ANONYMOUS_ACTOR_PREFIX}${session.platformUid}`
}

function hasExplicitSelfAtMention(elements: readonly Element[], botId: string): boolean {
  for (const element of elements) {
    if (element.type !== ElementType.AT) continue
    const attrs = element.attrs as { readonly id?: string; readonly type?: string }
    if (attrs.id === botId && (attrs.type === undefined || attrs.type === AT_MENTION_USER_TYPE)) {
      return true
    }
  }
  return false
}

function hasMediaElement(elements: readonly Element[]): boolean {
  return elements.some((element) => MEDIA_ELEMENT_TYPES.has(element.type))
}

function findMatchingLeadingToken(text: string, candidates: readonly string[]): string | null {
  const trimmed = text.trimStart()
  const lower = trimmed.toLowerCase()
  const sortedTokens = candidates
    .map((candidate) => candidate.trim())
    .filter((token) => token.length > 0)
    .sort((left, right) => right.length - left.length)
  for (const token of sortedTokens) {
    if (lower.startsWith(token.toLowerCase())) {
      return token
    }
  }
  return null
}

function stripLeadingTriggerToken(text: string, token: string): string {
  const remainder = text.trimStart().slice(token.length)
  return remainder.replace(NICKNAME_SEPARATOR_PATTERN, '').trim()
}

function extractEffectiveMessageText(
  session: InboundSession,
  profile: ChannelFusionProfile,
  prefixes: readonly string[],
): string {
  const baseText =
    session.strippedText.trim().length > 0 ? session.strippedText.trim() : session.text.trim()
  const matchedToken =
    findMatchingLeadingToken(baseText, profile.triggerNicknames) ??
    findMatchingLeadingToken(baseText, prefixes)
  if (matchedToken !== null) {
    const stripped = stripLeadingTriggerToken(baseText, matchedToken)
    return stripped.length > 0 ? stripped : baseText
  }
  return baseText
}

function extractStringArrayMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly string[] | undefined {
  const rawValue = metadata?.[key]
  if (!Array.isArray(rawValue)) return undefined
  return rawValue.filter((entry): entry is string => typeof entry === 'string')
}

function extractScopeFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): PermissionScope | null {
  const rawScope = metadata?.fusionScope
  if (!isPlainRecord(rawScope)) return null
  const platform = typeof rawScope.platform === 'string' ? rawScope.platform : undefined
  const guildId = typeof rawScope.guildId === 'string' ? rawScope.guildId : undefined
  const channelId = typeof rawScope.channelId === 'string' ? rawScope.channelId : undefined
  if (platform === undefined && guildId === undefined && channelId === undefined) {
    return null
  }
  return { platform, guildId, channelId }
}

function buildTurnContentBlocks(
  envelopeBlocks: readonly ContentBlock[],
  resolvedMediaUris: readonly {
    readonly uri: string
    readonly name: string
    readonly mimeType: string
  }[],
): readonly ContentBlock[] {
  if (resolvedMediaUris.length === 0) return envelopeBlocks
  return Object.freeze([
    ...envelopeBlocks,
    ...resolvedMediaUris.map((entry) =>
      Object.freeze({
        type: ContentBlockType.FILE,
        ref: entry.uri,
        name: entry.name,
        mimeType: entry.mimeType,
      }),
    ),
  ])
}

function canPrincipalStopSession(params: {
  readonly isAdmin: boolean
  readonly callerUserId: string | null
  readonly activeTurnUserId: string | null | undefined
  readonly sessionOwnerUserId: string | null
  readonly lastInitiatorUserId: string | null
}): boolean {
  if (params.isAdmin) return true
  if (params.callerUserId === null) return false
  if (params.activeTurnUserId !== undefined) {
    return params.activeTurnUserId === params.callerUserId
  }
  if (params.sessionOwnerUserId !== null) {
    return params.sessionOwnerUserId === params.callerUserId
  }
  return params.lastInitiatorUserId === params.callerUserId
}

function extractLatestUserQueryText(messages: readonly LlmMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== LlmMessageRole.USER) continue
    const parts: string[] = []
    for (const block of message.content) {
      if (block.type === ContentBlockType.TEXT && block.text.trim().length > 0) {
        parts.push(block.text.trim())
      }
    }
    if (parts.length > 0) {
      return parts.join('\n')
    }
  }
  return ''
}

function createGuardDeniedDecision(reason: string): ToolPreExecuteDecision {
  return {
    action: ToolGuardAction.DENY,
    errorCode: ToolErrorCode.GUARD_DENIED,
    reason,
  }
}

function resolveMemorySceneForTarget(target: ChannelTarget): MemoryScene {
  if (target.isDirect) return MemoryScene.DIRECT
  return target.guildId !== undefined && target.guildId.length > 0
    ? MemoryScene.GROUP
    : MemoryScene.CHANNEL
}

/**
 * Authoritative L4 Bot x Agent native fusion service (`ctx.fusion`).
 *
 * Orchestrates ambient group listening (`PREPROCESS`), wake-up triggering & sliding
 * coalescing (`FUSION`), `delegated` mode fail-safe bypass, immediate `InboundSession`
 * release via `handled()`, persistent `ChannelTarget` streaming through `StreamHub`,
 * and live `ctx.permissions` enforcement in `tools/pre-execute`.
 */
export class BotAgentFusionService extends Service implements BotAgentFusionApi {
  /** Authoritative Cordis service key mounted at `ctx.fusion`. */
  static readonly provide = FUSION_SERVICE_KEY
  /** Required core peer services injected before `BotAgentFusionService` initializes. */
  static readonly inject = [
    'protocol',
    'runtime',
    'agent',
    'permissions',
    'identity',
    'config',
  ] as const

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly staticConfigOverride: BotAgentFusionConfig | null
  private cachedLiveConfigRev: number | null = null
  private cachedLiveConfig: BotAgentFusionConfig
  private readonly now: () => number
  private readonly scheduler: TimerScheduler | undefined
  private readonly redactor: SecretRedactor
  private readonly resolveAdminTargets: AdminApprovalTargetResolver | undefined
  private readonly isBotToolsDeferred: boolean
  private readonly isMemoryRecallEnabled: boolean
  private readonly exactOverrides = new Map<string, ChannelFusionProfileInput>()
  private readonly channelOverrides = new Map<string, ChannelFusionProfileInput>()
  private readonly sessionTargets = new Map<string, ChannelTarget>()
  private readonly sessionLastInitiatorUserId = new Map<string, string | null>()
  private readonly sessionAbortControllers = new Map<string, AbortController>()
  private readonly projectors = new Map<
    string,
    { readonly projector: ChannelStreamProjector; readonly dispose: Disposable }
  >()
  private readonly sessionLocks = new KeyedSerialLock()

  private ambientBuffer: AmbientBuffer
  private rateLimiter: ChannelRateLimiter
  private streamHub: StreamHub
  private coalescer: MessageCoalescer<PendingFusionMessage> | null = null
  private approvalRouter: ApprovalRouter | null = null
  private commandBridge: CommandToolBridge | null = null
  private stopCommandDisposer: Disposable | null = null
  private disposeAbortController = new AbortController()
  private registeredI18nService: I18nOptionalService | null = null
  private readonly i18nDisposers: Disposable[] = []
  private isFusionActive = false

  /**
   * Construct a {@link BotAgentFusionService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context with required peer services injected.
   * @param options - Optional fusion configuration, clock, scheduler, redactor, and relay hooks.
   */
  constructor(ctx: Context, options?: BotAgentFusionServiceOptions) {
    super(ctx, BotAgentFusionService.provide)
    this.serviceCtx = ctx
    this.staticConfigOverride =
      options?.config !== undefined ? parseBotAgentFusionConfig(options.config) : null
    this.cachedLiveConfig = this.staticConfigOverride ?? this.readLiveFusionConfig()
    const initialConfig = this.cachedLiveConfig
    this.scheduler = options?.scheduler
    this.now = options?.now ?? options?.scheduler?.now ?? Date.now
    this.redactor = options?.redactor ?? createSecretRedactor()
    this.resolveAdminTargets = options?.resolveAdminTargets
    this.isBotToolsDeferred = options?.isBotToolsDeferred === true
    this.isMemoryRecallEnabled = options?.isMemoryRecallEnabled !== false

    this.ambientBuffer = createAmbientBuffer({
      maxMessagesPerChannel: initialConfig.ambient.maxMessagesPerChannel,
      maxAgeMs: initialConfig.ambient.maxAgeMs,
      maxCharsPerMessage: initialConfig.ambient.maxCharsPerMessage,
      maxTrackedChannels: initialConfig.ambient.maxTrackedChannels,
      redactor: this.redactor,
      now: this.now,
    })
    this.rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: initialConfig.rateLimit.minIntervalMsPerChannel,
      burstSize: initialConfig.rateLimit.burstSize,
      scheduler: this.scheduler,
    })
    this.streamHub = createStreamHub({
      logger: this.serviceCtx.logger(FUSION_LOGGER_SCOPE),
    })
  }

  /**
   * Mount all fusion subsystems inside a single async generator `ctx.effect` so Cordis v4
   * tears them down in strict LIFO order (doc 435 §6.1):
   * 1) Cut off inbound middleware, message-sync listeners, coalescer, and ambient buffer;
   * 2) Drain and close `StreamHub`, clear session projectors and `ChannelRateLimiter`;
   * 3) Flush and dispose cross-channel `ApprovalRouter`;
   * 4) Tear down `bot.*` tools, `CommandToolBridge`, memory recall hook, and `tools/pre-execute` guard.
   */
  async [Service.init](): Promise<void> {
    const self = this
    await this.serviceCtx.effect(async function* () {
      self.isFusionActive = true
      self.disposeAbortController = new AbortController()
      // Layer 1 (torn down last): guards, group-safe memory recall, bot.* tools, command bridge.
      const offCoreLayer = self.mountGuardToolsAndBridgeLayer()
      yield () => {
        self.isFusionActive = false
        self.abortAllSessionControllers(FUSION_DISPOSED_ABORT_REASON)
        offCoreLayer()
      }

      // Layer 2 (torn down third): cross-channel async approval router & card synchronization.
      const approvalRouter = self.createActiveApprovalRouter()
      self.approvalRouter = approvalRouter
      yield async () => {
        await approvalRouter.flushPendingTasks()
        approvalRouter.dispose()
        self.approvalRouter = null
      }

      // Layer 3 (torn down second): StreamHub event subscription + channel rate limiter.
      const offStreamAttach = self.streamHub.attach(self.serviceCtx)
      yield async () => {
        offStreamAttach()
        await self.streamHub.drainAndClose(STREAM_DRAIN_TIMEOUT_MS)
        self.disposeAllProjectors()
        self.rateLimiter.clear()
      }

      // Layer 4 (torn down first): inbound middlewares, recall/edit sync, coalescer, ambient buffer.
      const coalescer = self.createActiveCoalescer()
      self.coalescer = coalescer
      const offInbound = self.bindInboundHandlers()
      yield async () => {
        self.isFusionActive = false
        offInbound()
        await coalescer.close()
        self.coalescer = null
        self.ambientBuffer.clearAll()
        self.exactOverrides.clear()
        self.channelOverrides.clear()
        self.sessionTargets.clear()
        self.sessionLastInitiatorUserId.clear()
      }
    }, FUSION_LIFECYCLE_EFFECT_LABEL)
  }

  /**
   * Return the active cross-channel {@link ApprovalRouter}, or `null` before initialization.
   */
  getApprovalRouter(): ApprovalRouter | null {
    return this.approvalRouter
  }

  /**
   * Return the active {@link CommandToolBridge}, or `null` when `ctx.commands` is not mounted.
   */
  getCommandBridge(): CommandToolBridge | null {
    return this.commandBridge
  }

  /**
   * Return the active parsed {@link BotAgentFusionConfig}, hot-reading `ctx.config`
   * on L0 revisions unless an explicit constructor override was supplied.
   *
   * @returns Parsed fusion configuration object.
   */
  getConfig(): BotAgentFusionConfig {
    if (this.staticConfigOverride !== null) {
      return this.staticConfigOverride
    }
    return this.readLiveFusionConfig()
  }

  private readLiveFusionConfig(): BotAgentFusionConfig {
    const configService = this.serviceCtx.get(CONFIG_SERVICE_KEY, true) as
      | {
          getSnapshot(): {
            readonly rev?: number
            readonly data?: {
              readonly runtime?: { readonly nicknames?: readonly string[] }
              readonly fusion?: BotAgentFusionConfigInput
            }
          }
        }
      | undefined
    const snapshot =
      typeof configService?.getSnapshot === 'function' ? configService.getSnapshot() : undefined
    if (snapshot === undefined) {
      return this.cachedLiveConfig ?? parseBotAgentFusionConfig()
    }
    if (snapshot.rev !== undefined && this.cachedLiveConfigRev === snapshot.rev) {
      return this.cachedLiveConfig
    }
    const rawFusion = snapshot.data?.fusion
    const runtimeNicknames = snapshot.data?.runtime?.nicknames
    const resolvedNicknames = rawFusion?.trigger?.nicknames ?? runtimeNicknames
    const mergedFusion: BotAgentFusionConfigInput | undefined =
      rawFusion !== undefined || resolvedNicknames !== undefined
        ? {
            ...rawFusion,
            trigger: {
              ...rawFusion?.trigger,
              ...(resolvedNicknames !== undefined ? { nicknames: [...resolvedNicknames] } : {}),
            },
          }
        : undefined
    const parsed = parseBotAgentFusionConfig(mergedFusion)
    this.cachedLiveConfigRev = snapshot.rev ?? null
    this.cachedLiveConfig = parsed
    return parsed
  }

  /**
   * Return the underlying single-source {@link StreamHub} instance.
   *
   * @returns Active {@link StreamHub}.
   */
  getStreamHub(): StreamHub {
    return this.streamHub
  }

  /**
   * Flush all pending coalescer buckets immediately (useful for graceful drain or tests).
   */
  async flushCoalescer(): Promise<void> {
    if (this.coalescer !== null) {
      await this.coalescer.flushAll()
    }
  }

  /** @inheritdoc */
  async resolveConversationKey(session: InboundSession): Promise<ResolvedConversationKey> {
    const profile = this.resolveProfileForTarget(session.target)
    return resolveConversationKey(extractConversationKeyInput(session), {
      routingMode: profile.routingMode,
      autoForkOnQuote: profile.autoForkOnQuote,
    })
  }

  /** @inheritdoc */
  attachChannel(profile: ChannelFusionProfileInput): Disposable {
    const callerCtx = this.ctx
    const frozenTarget = Object.freeze({ ...profile.target })
    const storedProfile: ChannelFusionProfileInput = Object.freeze({
      ...profile,
      target: frozenTarget,
    })
    const exactKey = serializeChannelTargetKey(frozenTarget)
    const channelKey = buildChannelOverrideKey(
      frozenTarget.platform,
      frozenTarget.botId,
      frozenTarget.channelId,
    )
    const isChannelWide = frozenTarget.threadId === undefined

    const disposeEffect = callerCtx.effect(() => {
      this.exactOverrides.set(exactKey, storedProfile)
      if (isChannelWide) {
        this.channelOverrides.set(channelKey, storedProfile)
      }
      return () => {
        if (this.exactOverrides.get(exactKey) === storedProfile) {
          this.exactOverrides.delete(exactKey)
        }
        if (isChannelWide && this.channelOverrides.get(channelKey) === storedProfile) {
          this.channelOverrides.delete(channelKey)
        }
      }
    }, `fusion.attachChannel(${channelKey})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  bridgeCommandAsTool(commandName: string, options?: BridgeCommandAsToolOptions): Disposable {
    const bridge = this.requireCommandBridge()
    return bridge.bridgeCommandAsTool(commandName, options)
  }

  /** @inheritdoc */
  exposeToolAsCommand(
    toolName: string,
    commandName: string,
    options?: ExposeToolAsCommandOptions,
  ): Disposable {
    const bridge = this.requireCommandBridge()
    return bridge.exposeToolAsCommand(toolName, commandName, options)
  }

  /** @inheritdoc */
  projectStream(sessionId: string, subscriber: StreamSubscriber): Disposable {
    const callerCtx = this.ctx
    const disposeEffect = callerCtx.effect(() => {
      return this.streamHub.subscribe(sessionId, subscriber)
    }, `fusion.projectStream(${sessionId}:${subscriber.id})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  getAmbientSnapshot(
    platform: string,
    channelId: string,
    threadId?: string,
  ): readonly AmbientMessageEntry[] {
    return this.ambientBuffer.getSnapshot(platform, channelId, undefined, threadId)
  }

  /** @inheritdoc */
  clearAmbientBuffer(platform: string, channelId: string, threadId?: string): void {
    this.ambientBuffer.clearChannel(platform, channelId, threadId)
  }

  private mountGuardToolsAndBridgeLayer(): Disposable {
    const disposers: Disposable[] = []
    if (typeof this.serviceCtx.permissions.registerCapability === 'function') {
      disposers.push(...this.registerBuiltinAgentCapabilities())
    }
    const disposeImProfile = this.registerImPersonaProfile()
    if (disposeImProfile !== null) {
      disposers.push(disposeImProfile)
    }
    disposers.push(
      this.serviceCtx.on(AgentEventName.TOOLS_PRE_EXECUTE, (toolCtx, next) =>
        this.guardToolPreExecute(toolCtx, next),
      ),
      this.serviceCtx.on(AgentEventName.PRE_STEP, (stepCtx, next) =>
        this.injectSceneScopedMemories(stepCtx, next),
      ),
      registerBotControlTools({
        ctx: this.serviceCtx,
        rateLimiter: this.rateLimiter,
        ambientBuffer: this.ambientBuffer,
        isDeferred: this.isBotToolsDeferred,
      }),
    )

    this.syncCommandBridge()
    this.syncDefaultI18nDictionaries()
    const offServiceWatch = this.serviceCtx.on(INTERNAL_SERVICE_EVENT, (serviceName: unknown) => {
      if (serviceName === COMMANDS_SERVICE_KEY) {
        this.syncCommandBridge()
      } else if (serviceName === I18N_SERVICE_KEY) {
        this.syncDefaultI18nDictionaries()
      }
    })
    disposers.push(
      offServiceWatch,
      () => this.disposeI18nDictionaries(),
      () => this.disposeCommandBridge(),
    )

    return () => {
      for (const dispose of disposers.splice(0).reverse()) {
        dispose()
      }
    }
  }

  private registerImPersonaProfile(): Disposable | null {
    if (typeof this.serviceCtx.agent.registerProfile !== 'function') {
      return null
    }
    return this.serviceCtx.agent.registerProfile({
      id: IM_PERSONA_PROFILE_ID,
      displayName: IM_PERSONA_PROFILE_DISPLAY_NAME,
      description: IM_PERSONA_PROFILE_DESCRIPTION,
      isExclusivePersona: true,
      shouldIncludeRuntimeContext: false,
      shouldAutoRecallMemory: true,
      resolveToolPolicy: (resolveCtx) => {
        const explicitAllowed = extractStringArrayMetadata(
          resolveCtx.metadata,
          FUSION_ALLOWED_TOOLS_METADATA_KEY,
        )
        return explicitAllowed !== undefined
          ? {}
          : { deniedCategories: IM_PERSONA_DENIED_CATEGORIES }
      },
    })
  }

  private registerBuiltinAgentCapabilities(): readonly Disposable[] {
    return BUILTIN_AGENT_CAPABILITIES.map((spec) =>
      this.serviceCtx.permissions.registerCapability(spec),
    )
  }

  private syncCommandBridge(): void {
    const commands = this.serviceCtx.get(COMMANDS_SERVICE_KEY, true) as CommandService | undefined
    if (!this.isFusionActive || commands === undefined) {
      this.disposeCommandBridge()
      return
    }
    if (this.commandBridge === null && typeof this.serviceCtx.agent.registerTool === 'function') {
      this.commandBridge = createCommandToolBridge({
        ctx: this.serviceCtx,
        commands,
        onSessionTargetResolved: (sessionId, target) => {
          this.recordSessionTarget(sessionId, target)
        },
        now: this.now,
      })
    }
    if (this.stopCommandDisposer === null && typeof commands.register === 'function') {
      this.stopCommandDisposer = commands.register({
        name: FUSION_STOP_COMMAND_NAME,
        aliases: FUSION_STOP_COMMAND_ALIASES,
        description: 'Stop the currently running Agent turn in this conversation',
        requiredCapabilities: [FUSION_STOP_CAPABILITY],
        handler: (invocation) => this.handleStopCommand(invocation),
      })
    }
  }

  private disposeCommandBridge(): void {
    this.stopCommandDisposer?.()
    this.stopCommandDisposer = null
    this.commandBridge?.dispose()
    this.commandBridge = null
  }

  private async handleStopCommand(invocation: CommandInvocationContext<unknown>): Promise<string> {
    const resolved =
      invocation.session !== null
        ? await this.resolveConversationKey(invocation.session)
        : resolveConversationKey(
            {
              target: invocation.target,
              userId: invocation.principal.userId,
              platformUid: invocation.principal.platformUid,
              messageId: '',
            },
            {
              routingMode: this.resolveProfileForTarget(invocation.target).routingMode,
              autoForkOnQuote: false,
            },
          )
    const agentSession = await this.serviceCtx.agent.findLatestSession(resolved.conversationKey)
    if (agentSession === null) {
      return invocation.t(STOP_NO_ACTIVE_I18N_KEY)
    }

    const activeTurn = this.serviceCtx.agent.getActiveTurn(agentSession.id)
    const isAuthorized = canPrincipalStopSession({
      isAdmin: this.isAdminPrincipal(invocation.principal),
      callerUserId: invocation.principal.userId,
      activeTurnUserId: activeTurn !== null ? activeTurn.principal.userId : undefined,
      sessionOwnerUserId: agentSession.ownerUserId,
      lastInitiatorUserId: this.sessionLastInitiatorUserId.get(agentSession.id) ?? null,
    })
    if (!isAuthorized) {
      return invocation.t(STOP_FORBIDDEN_I18N_KEY)
    }

    const isCancelled = await this.serviceCtx.agent.cancelSession(
      agentSession.id,
      USER_CANCELLED_REASON,
    )
    this.resetSessionAbortController(agentSession.id, USER_CANCELLED_REASON)
    return invocation.t(isCancelled ? STOP_SUCCEEDED_I18N_KEY : STOP_NO_ACTIVE_I18N_KEY)
  }

  private isAdminPrincipal(principal: Pick<Principal, 'level' | 'flags'>): boolean {
    const levels = this.serviceCtx.permissions.listLevels()
    const adminMinRank = resolveDefaultTierRank(DefaultTier.ADMIN, levels)
    return (
      adminMinRank !== null &&
      principal.level >= adminMinRank &&
      (principal.flags & UserFlag.BANNED) === EMPTY_USER_FLAGS
    )
  }

  private acquireSessionTurnSignal(sessionId: string): AbortSignal {
    let controller = this.sessionAbortControllers.get(sessionId)
    if (controller === undefined || controller.signal.aborted) {
      if (this.sessionAbortControllers.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.sessionAbortControllers.keys().next().value
        if (oldestKey !== undefined && oldestKey !== sessionId) {
          this.sessionAbortControllers.delete(oldestKey)
        }
      }
      controller = new AbortController()
      this.sessionAbortControllers.set(sessionId, controller)
    }
    return AbortSignal.any([controller.signal, this.disposeAbortController.signal])
  }

  private resetSessionAbortController(sessionId: string, reason: string): void {
    const controller = this.sessionAbortControllers.get(sessionId)
    this.sessionAbortControllers.delete(sessionId)
    if (controller !== undefined && !controller.signal.aborted) {
      controller.abort(new Error(reason))
    }
  }

  private abortAllSessionControllers(reason: string): void {
    const abortError = new Error(reason)
    if (!this.disposeAbortController.signal.aborted) {
      this.disposeAbortController.abort(abortError)
    }
    for (const controller of this.sessionAbortControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(abortError)
      }
    }
    this.sessionAbortControllers.clear()
  }

  private syncDefaultI18nDictionaries(): void {
    const i18n = this.serviceCtx.get(I18N_SERVICE_KEY, true) as I18nOptionalService | undefined
    if (!this.isFusionActive || i18n === undefined || typeof i18n.define !== 'function') {
      this.disposeI18nDictionaries()
      return
    }
    if (this.registeredI18nService === i18n) {
      return
    }
    this.disposeI18nDictionaries()
    this.registeredI18nService = i18n
    for (const [locale, dictionary] of Object.entries(FUSION_DEFAULT_I18N_DICTS)) {
      this.i18nDisposers.push(i18n.define(locale, dictionary))
    }
  }

  private disposeI18nDictionaries(): void {
    this.registeredI18nService = null
    for (const dispose of this.i18nDisposers.splice(0).reverse()) {
      dispose()
    }
  }

  private requireCommandBridge(): CommandToolBridge {
    this.syncCommandBridge()
    if (this.commandBridge === null) {
      throw new ElysiaError({
        code: FusionErrorCode.INVALID_CONFIG,
        domain: ErrorDomain.AGENT,
        message: 'CommandToolBridge requires ctx.commands to be active',
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
      })
    }
    return this.commandBridge
  }

  private bindInboundHandlers(): Disposable {
    const offUpdated = this.serviceCtx.on(MESSAGE_UPDATED_EVENT, (event: MessageUpdatedEvent) => {
      this.ambientBuffer.updateMessage(
        event.platform,
        event.target.channelId,
        event.message.id,
        event.message.text,
        event.target.threadId,
      )
    })
    const offDeleted = this.serviceCtx.on(MESSAGE_DELETED_EVENT, (event: MessageDeletedEvent) => {
      this.ambientBuffer.deleteMessage(
        event.platform,
        event.target.channelId,
        event.messageId,
        event.target.threadId,
      )
    })
    const offPre = this.serviceCtx.runtime.middleware(
      (session, next) => this.handleAmbientPreprocess(session, next),
      {
        order: MiddlewareOrder.PREPROCESS,
        name: AMBIENT_MIDDLEWARE_NAME,
        includeUnrouted: true,
        includeSelf: true,
      },
    )
    const offFusion = this.serviceCtx.runtime.middleware(
      (session, next) => this.handleFusionInbound(session, next),
      { order: MiddlewareOrder.FUSION, name: FUSION_MIDDLEWARE_NAME },
    )
    return () => {
      offFusion()
      offPre()
      offDeleted()
      offUpdated()
    }
  }

  private createActiveApprovalRouter(): ApprovalRouter {
    const activeConfig = this.getConfig()
    return createApprovalRouter({
      ctx: this.serviceCtx,
      rateLimiter: this.rateLimiter,
      config: activeConfig.approvalRelay,
      resolveAdminTargets: this.resolveAdminTargets,
      resolveSessionTarget: (sessionId) => this.sessionTargets.get(sessionId) ?? null,
      redactor: this.redactor,
      now: this.now,
    })
  }

  private createActiveCoalescer(): MessageCoalescer<PendingFusionMessage> {
    const activeConfig = this.getConfig()
    return createMessageCoalescer<PendingFusionMessage>({
      isEnabled: activeConfig.coalesce.enabled,
      windowMs: activeConfig.coalesce.windowMs,
      maxCoalesceWaitMs: activeConfig.coalesce.maxWaitMs,
      scheduler: this.scheduler,
      onFlush: (batch) => this.submitCoalescedBatch(batch),
      onError: (error, batch) => {
        this.serviceCtx.logger(FUSION_LOGGER_SCOPE).error(
          {
            err: error,
            conversationKey: batch.conversationKey,
            userId: batch.userId,
            itemCount: batch.items.length,
          },
          'failed to submit coalesced fusion turn',
        )
      },
    })
  }

  private resolveProfileForTarget(target: ChannelTarget): ChannelFusionProfile {
    const exactOverride = this.exactOverrides.get(serializeChannelTargetKey(target))
    const fallbackOverride =
      exactOverride ??
      this.channelOverrides.get(
        buildChannelOverrideKey(target.platform, target.botId, target.channelId),
      )
    return resolveChannelFusionProfile(target, this.getConfig(), fallbackOverride)
  }

  private handleAmbientPreprocess(
    session: InboundSession,
    next: () => Promise<MiddlewareResult>,
  ): Promise<MiddlewareResult> {
    if (session.isDirect) return next()
    const profile = this.resolveProfileForTarget(session.target)
    if (!profile.ambientBufferEnabled) return next()
    this.ambientBuffer.record(
      session.platform,
      session.channelId,
      {
        messageId: session.messageId,
        userId: session.userId,
        displayName: session.principal.displayName,
        role: session.principal.levelId,
        text: session.text,
        timestamp: session.timestamp,
      },
      session.target.threadId,
    )
    return next()
  }

  private async handleFusionInbound(
    session: InboundSession,
    next: () => Promise<MiddlewareResult>,
  ): Promise<MiddlewareResult> {
    if (session.observeOnly) return next()

    if (
      this.approvalRouter !== null &&
      (await this.approvalRouter.tryHandleTextReplyApproval(session))
    ) {
      return handled()
    }

    const profile = this.resolveProfileForTarget(session.target)
    if (profile.mode === FusionOrchestrationMode.DELEGATED) {
      return next()
    }

    const resolvedKey = resolveConversationKey(extractConversationKeyInput(session), {
      routingMode: profile.routingMode,
      autoForkOnQuote: profile.autoForkOnQuote,
    })
    const actorKey = resolveActorCoalesceId(session)
    const isBurstContinuation =
      this.coalescer?.hasPending(resolvedKey.conversationKey, actorKey) === true

    if (!this.shouldTriggerFusion(session, profile) && !isBurstContinuation) {
      return next()
    }

    const pendingMessage = this.snapshotInboundMessage(session, resolvedKey, profile)
    if (this.shouldCoalesceMessage(pendingMessage)) {
      const activeConfig = this.getConfig()
      this.coalescer?.enqueue({
        conversationKey: resolvedKey.conversationKey,
        userId: actorKey,
        item: pendingMessage,
        windowMs: profile.coalesceWindowMs,
        maxCoalesceWaitMs: activeConfig.coalesce.maxWaitMs,
        shouldFlushImmediately: pendingMessage.hasMedia,
      })
      return handled()
    }

    // Immediate path: enqueue into Durable Inbox only (never await Turn completion), then release InboundSession.
    await this.submitPendingMessages(resolvedKey.conversationKey, [pendingMessage])
    return handled()
  }

  private shouldTriggerFusion(session: InboundSession, profile: ChannelFusionProfile): boolean {
    const activeConfig = this.getConfig()
    if (session.isDirect) {
      return activeConfig.trigger.directAutoReply
    }
    if (profile.triggerOnMention && hasExplicitSelfAtMention(session.elements, session.botId)) {
      return true
    }
    if (profile.triggerOnReplyToBot && session.rawEvent.message.quote?.authorId === session.botId) {
      return true
    }
    const candidateText = session.text.trim()
    return (
      findMatchingLeadingToken(candidateText, profile.triggerNicknames) !== null ||
      findMatchingLeadingToken(candidateText, activeConfig.trigger.prefixes) !== null
    )
  }

  private shouldCoalesceMessage(pending: PendingFusionMessage): boolean {
    return (
      this.coalescer !== null &&
      this.getConfig().coalesce.enabled &&
      pending.profile.coalesceWindowMs > 0
    )
  }

  private snapshotInboundMessage(
    session: InboundSession,
    resolvedKey: ResolvedConversationKey,
    profile: ChannelFusionProfile,
  ): PendingFusionMessage {
    const isAdmin = this.isAdminPrincipal(session.principal)
    const activeConfig = this.getConfig()

    return Object.freeze({
      target: buildJsonSafeTarget(session.target),
      resolvedKey,
      profile,
      principalRef: Object.freeze({
        userId: session.userId,
        displayName: session.principal.displayName,
        role: session.principal.levelId,
        isAdmin,
      }),
      roles: Object.freeze([...session.principal.roles]),
      message: Object.freeze({
        messageId: session.messageId,
        text: extractEffectiveMessageText(session, profile, activeConfig.trigger.prefixes),
        timestamp: session.timestamp,
      }),
      locale: session.locale,
      hasMedia: hasMediaElement(session.elements),
      mediaElements: Object.freeze(
        session.elements.filter((element) => MEDIA_ELEMENT_TYPES.has(element.type)),
      ),
    })
  }

  private async submitCoalescedBatch(batch: CoalescedBatch<PendingFusionMessage>): Promise<void> {
    if (batch.items.length === 0) return
    await this.submitPendingMessages(batch.conversationKey, batch.items)
  }

  private async submitPendingMessages(
    conversationKey: string,
    pendingMessages: readonly PendingFusionMessage[],
  ): Promise<void> {
    const latest = pendingMessages[pendingMessages.length - 1]
    if (latest === undefined) return

    const sessionRecord = await this.resolveOrCreateAgentSession(conversationKey, latest)
    const activeTurn = this.serviceCtx.agent.getActiveTurn(sessionRecord.id)
    if (activeTurn !== null && latest.profile.busyPolicy === BusyTurnPolicy.BUSY_NOTICE) {
      await this.sendBusyNotice(latest.target, latest.locale)
      return
    }
    this.recordSessionTarget(sessionRecord.id, latest.target)
    this.ensureSessionProjector(sessionRecord.id, latest.target)

    const inboxMode =
      activeTurn !== null && latest.profile.busyPolicy === BusyTurnPolicy.STEER_OR_FOLLOWUP
        ? InboxMode.STEER
        : InboxMode.FOLLOWUP

    await this.dispatchSessionTurn(
      sessionRecord.id,
      conversationKey,
      pendingMessages,
      latest,
      inboxMode,
    )
  }

  private async dispatchSessionTurn(
    sessionId: string,
    conversationKey: string,
    pendingMessages: readonly PendingFusionMessage[],
    latest: PendingFusionMessage,
    inboxMode: InboxMode,
  ): Promise<void> {
    const ambientMessages = this.consumeAmbientForBatch(conversationKey, pendingMessages, latest)
    const envelope = buildAuthenticatedEnvelope({
      platform: latest.target.platform,
      channelId: latest.target.channelId,
      isDirect: latest.target.isDirect,
      speaker: {
        userId: latest.principalRef.userId,
        displayName: latest.principalRef.displayName,
        role: latest.principalRef.role,
      },
      messages: pendingMessages.map((pendingMessage) => pendingMessage.message),
      ambientMessages,
    })

    const resolvedMediaUris = await this.resolveOnDemandMediaUris(latest.target, pendingMessages)
    const turnMetadata = this.buildTurnMetadata(envelope.metadata, latest, resolvedMediaUris)
    const contentBlocks = buildTurnContentBlocks(envelope.contentBlocks, resolvedMediaUris)

    const trimmedSystemPrompt = latest.profile.systemPrompt?.trim()
    this.sessionLastInitiatorUserId.delete(sessionId)
    this.sessionLastInitiatorUserId.set(sessionId, latest.principalRef.userId)
    try {
      await this.serviceCtx.agent.submitTurn({
        sessionId,
        content: contentBlocks,
        principal: latest.principalRef,
        inboxMode,
        profileId: IM_PERSONA_PROFILE_ID,
        modelId: latest.profile.modelId,
        ...(trimmedSystemPrompt !== undefined && trimmedSystemPrompt.length > 0
          ? { systemSections: [trimmedSystemPrompt] }
          : {}),
        ...(latest.profile.allowedTools !== undefined
          ? { allowedTools: latest.profile.allowedTools }
          : {}),
        ...(latest.profile.disabledTools !== undefined
          ? { disabledTools: latest.profile.disabledTools }
          : {}),
        signal: this.acquireSessionTurnSignal(sessionId),
        metadata: turnMetadata,
        filterContext: buildTurnFilterContext(latest),
      })
    } catch (error: unknown) {
      if (error instanceof ElysiaError && error.code === AgentErrorCode.CONCURRENCY_LIMIT) {
        await this.sendBusyNotice(latest.target, latest.locale)
        return
      }
      throw error
    }
  }

  private async resolveOnDemandMediaUris(
    target: ChannelTarget,
    pendingMessages: readonly PendingFusionMessage[],
  ): Promise<
    readonly { readonly uri: string; readonly name: string; readonly mimeType: string }[]
  > {
    const allMedia = pendingMessages.flatMap((pendingMessage) => pendingMessage.mediaElements)
    if (allMedia.length === 0) return Object.freeze([])

    const bot = this.serviceCtx.protocol.getBot(target.platform, target.botId) as
      | InboundMediaResolverBot
      | undefined
    let resolvedElements: readonly Element[] = allMedia
    if (typeof bot?.resolveInboundMedia === 'function') {
      try {
        resolvedElements = await bot.resolveInboundMedia(allMedia)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(FUSION_LOGGER_SCOPE)
          .debug(
            { err: error, platform: target.platform, botId: target.botId },
            'on-demand inbound media resolution failed; continuing without cached media URI',
          )
      }
    }

    const mediaRefs: { readonly uri: string; readonly name: string; readonly mimeType: string }[] =
      []
    for (const element of resolvedElements) {
      const attrs = element.attrs as {
        readonly src?: string
        readonly filename?: string
        readonly alt?: string
        readonly mime?: string
      }
      if (typeof attrs.src !== 'string' || !attrs.src.startsWith(INTERNAL_MEDIA_URI_PREFIX)) {
        continue
      }
      mediaRefs.push({
        uri: attrs.src,
        name: attrs.filename ?? attrs.alt ?? element.type,
        mimeType:
          attrs.mime ??
          (element.type === ElementType.IMAGE ? DEFAULT_IMAGE_MIME_TYPE : DEFAULT_BINARY_MIME_TYPE),
      })
    }
    return Object.freeze(mediaRefs)
  }

  private buildTurnMetadata(
    envelopeMetadata: Readonly<Record<string, unknown>>,
    latest: PendingFusionMessage,
    resolvedMediaUris: readonly { readonly uri: string }[],
  ): Readonly<Record<string, unknown>> {
    const turnMetadata: Record<string, unknown> = {
      ...envelopeMetadata,
      fusionTarget: buildJsonSafeTarget(latest.target),
      fusionScope: buildJsonSafeScope(latest.target),
      [FUSION_ROLES_METADATA_KEY]: latest.roles,
    }
    if (latest.profile.allowedTools !== undefined) {
      turnMetadata[FUSION_ALLOWED_TOOLS_METADATA_KEY] = latest.profile.allowedTools
    }
    if (resolvedMediaUris.length > 0) {
      turnMetadata.resolvedMediaUris = Object.freeze(resolvedMediaUris.map((entry) => entry.uri))
    }
    return Object.freeze(turnMetadata)
  }

  private async resolveOrCreateAgentSession(conversationKey: string, latest: PendingFusionMessage) {
    return this.sessionLocks.runExclusive(conversationKey, async () => {
      const existing = await this.serviceCtx.agent.findLatestSession(conversationKey)
      if (existing !== null) return existing
      const sessionInput = {
        conversationKey,
        platform: latest.target.platform,
        botId: latest.target.botId,
        channelId: latest.target.channelId,
        threadId: latest.resolvedKey.threadId,
        ownerUserId: latest.principalRef.userId,
        modelId: latest.profile.modelId,
      }
      const forkFromKey = latest.resolvedKey.shouldForkFromKey
      if (forkFromKey !== undefined && latest.profile.autoForkOnQuote) {
        const parentSession = await this.serviceCtx.agent.findLatestSession(forkFromKey)
        if (parentSession !== null) {
          return this.serviceCtx.agent.forkSession(parentSession.id, sessionInput)
        }
      }
      return this.serviceCtx.agent.createSession(sessionInput)
    })
  }

  private consumeAmbientForBatch(
    conversationKey: string,
    pendingMessages: readonly PendingFusionMessage[],
    latest: PendingFusionMessage,
  ): readonly AmbientMessageEntry[] {
    if (!latest.profile.ambientBufferEnabled || latest.target.isDirect) {
      return Object.freeze([])
    }
    const excludedIds = new Set(
      pendingMessages.map((pendingMessage) => pendingMessage.message.messageId),
    )
    return this.ambientBuffer.consume(latest.target.platform, latest.target.channelId, {
      consumerKey: conversationKey,
      threadId: latest.target.threadId,
      excludeMessageIds: excludedIds,
      maxMessages: latest.profile.ambientMaxMessages,
    })
  }

  private ensureSessionProjector(sessionId: string, target: ChannelTarget): void {
    const capabilities = this.resolveCapabilities(target)
    const existing = this.projectors.get(sessionId)
    if (existing !== undefined) {
      this.projectors.delete(sessionId)
      this.projectors.set(sessionId, existing)
      existing.projector.updateRoute(target, capabilities)
      return
    }

    const streamingConfig = this.getConfig().streaming
    const projector = createChannelStreamProjector({
      sessionId,
      target,
      capabilities,
      streamHub: this.streamHub,
      rateLimiter: this.rateLimiter,
      sendOutbound: (dest, content, options) =>
        this.serviceCtx.runtime.send(dest, content, options),
      editOutbound: async (dest, messageId, content) => {
        await this.serviceCtx.runtime.editMessage(dest, messageId, content)
      },
      editThrottleMs: streamingConfig.editThrottleMs,
      chunkMaxChars: streamingConfig.chunkMaxChars,
      isToolSummaryEnabled: streamingConfig.showToolSummary,
      now: this.now,
    })
    const dispose = this.streamHub.subscribe(sessionId, projector)
    this.projectors.set(sessionId, { projector, dispose })
    this.evictIdleProjectors(sessionId)
  }

  private recordSessionTarget(sessionId: string, target: ChannelTarget): void {
    this.sessionTargets.delete(sessionId)
    this.sessionTargets.set(sessionId, target)
    this.evictIdleSessionTargets(sessionId)
  }

  private isSessionActive(sessionId: string): boolean {
    return this.serviceCtx.agent.getActiveTurn(sessionId) !== null
  }

  private evictIdleProjectors(protectedSessionId: string): void {
    if (this.projectors.size <= MAX_TRACKED_SESSIONS) return
    for (const [candidateSessionId, entry] of this.projectors) {
      if (this.projectors.size <= MAX_TRACKED_SESSIONS) break
      if (candidateSessionId === protectedSessionId || this.isSessionActive(candidateSessionId)) {
        continue
      }
      this.projectors.delete(candidateSessionId)
      entry.dispose()
      this.sessionTargets.delete(candidateSessionId)
      this.sessionLastInitiatorUserId.delete(candidateSessionId)
    }
  }

  private evictIdleSessionTargets(protectedSessionId: string): void {
    if (this.sessionTargets.size <= MAX_TRACKED_SESSIONS) return
    for (const candidateSessionId of this.sessionTargets.keys()) {
      if (this.sessionTargets.size <= MAX_TRACKED_SESSIONS) break
      if (candidateSessionId === protectedSessionId || this.isSessionActive(candidateSessionId)) {
        continue
      }
      this.sessionTargets.delete(candidateSessionId)
      this.sessionLastInitiatorUserId.delete(candidateSessionId)
    }
  }

  private resolveCapabilities(target: ChannelTarget): BotCapabilities {
    const bot = this.serviceCtx.protocol.getBot(target.platform, target.botId)
    return bot?.capabilities ?? FALLBACK_BOT_CAPABILITIES
  }

  private async sendBusyNotice(target: ChannelTarget, locale: string): Promise<void> {
    const i18n = this.serviceCtx.get(I18N_SERVICE_KEY, true) as I18nOptionalService | undefined
    const rendered = i18n?.t(BUSY_NOTICE_I18N_KEY, undefined, locale)
    const noticeText =
      rendered !== undefined && rendered !== BUSY_NOTICE_I18N_KEY && rendered.trim().length > 0
        ? rendered
        : DEFAULT_BUSY_NOTICE_TEXT

    await this.rateLimiter.schedule(target, () => this.serviceCtx.runtime.send(target, noticeText))
  }

  private tryGetMemoryService(): MemoryServiceApi | null {
    const agentLike = this.serviceCtx.agent as unknown as {
      readonly memory?: MemoryServiceApi | null
    }
    const memory = agentLike.memory
    return typeof memory?.recall === 'function' ? memory : null
  }

  private async resolveStepTarget(stepCtx: AgentStepContext): Promise<ChannelTarget | null> {
    const fromMeta = extractFusionTargetFromMetadata(stepCtx.metadata)
    if (fromMeta !== null) return fromMeta
    const cachedTarget = this.sessionTargets.get(stepCtx.sessionId)
    if (cachedTarget !== undefined) return cachedTarget
    return resolveOriginChannelTarget(this.serviceCtx, stepCtx.sessionId)
  }

  private async recallMemorySectionForStep(
    stepCtx: AgentStepContext,
    memoryService: MemoryServiceApi,
  ): Promise<string> {
    const target = await this.resolveStepTarget(stepCtx)
    if (target === null) return ''
    const scene = resolveMemorySceneForTarget(target)
    // buildMemoryScopeQuery physically pins allowPrivate: false for all group/channel scenes.
    const scopeQuery = buildMemoryScopeQuery({
      scene,
      queryText: extractLatestUserQueryText(stepCtx.messages),
      platform: target.platform,
      guildId: target.guildId,
      channelId: target.channelId,
      userId: stepCtx.principal.userId,
    })
    const recalled = await memoryService.recall(scopeQuery)
    return recalled.length > 0 ? formatMemoryContextSection(toMemoryPromptSlotItems(recalled)) : ''
  }

  private async injectSceneScopedMemories(
    stepCtx: AgentStepContext,
    next: () => Promise<StepResult>,
  ): Promise<StepResult> {
    const memoryService = this.isMemoryRecallEnabled ? this.tryGetMemoryService() : null
    if (
      memoryService === null ||
      stepCtx.systemSections.some((block) => block.includes(MEMORY_CONTEXT_OPEN_TAG))
    ) {
      return next()
    }

    try {
      const memorySection = await this.recallMemorySectionForStep(stepCtx, memoryService)
      if (memorySection.length > 0) {
        stepCtx.systemSections.push(memorySection)
      }
    } catch (error: unknown) {
      this.serviceCtx
        .logger(FUSION_LOGGER_SCOPE)
        .warn({ err: error, sessionId: stepCtx.sessionId }, 'scene-scoped memory recall failed')
    }
    return next()
  }

  private async guardToolPreExecute(
    toolCtx: ToolExecutionContext,
    next: () => Promise<ToolPreExecuteDecision>,
  ): Promise<ToolPreExecuteDecision> {
    const innerDecision = await next()
    if (innerDecision.action === ToolGuardAction.DENY) {
      return innerDecision
    }

    const allowedTools = extractStringArrayMetadata(
      toolCtx.metadata,
      FUSION_ALLOWED_TOOLS_METADATA_KEY,
    )
    if (allowedTools !== undefined && !allowedTools.includes(toolCtx.toolName)) {
      return createGuardDeniedDecision(
        `Tool "${toolCtx.toolName}" is not permitted by channel policy`,
      )
    }

    const permPrincipal = await this.resolveAuthoritativePermissionPrincipal(toolCtx)
    if (isPrincipalBlocked(permPrincipal)) {
      return createGuardDeniedDecision(
        `Principal "${toolCtx.principal.displayName}" is blocked from executing "${toolCtx.toolName}"`,
      )
    }

    if (toolCtx.entry.requiredCapabilities.length === 0) {
      return innerDecision
    }

    const scope = await this.resolvePermissionScope(toolCtx)
    const isAuthorized = await this.serviceCtx.permissions.checkAll(
      permPrincipal,
      toolCtx.entry.requiredCapabilities,
      scope,
    )
    if (!isAuthorized) {
      return createGuardDeniedDecision(
        `Principal "${toolCtx.principal.displayName}" lacks required capabilities for tool "${toolCtx.toolName}"`,
      )
    }

    return innerDecision
  }

  private async resolveAuthoritativePermissionPrincipal(
    toolCtx: ToolExecutionContext,
  ): Promise<PermissionPrincipal> {
    const levels = this.serviceCtx.permissions.listLevels()
    const roles = extractStringArrayMetadata(toolCtx.metadata, FUSION_ROLES_METADATA_KEY) ?? []
    const userId = toolCtx.principal.userId

    if (userId !== null && userId.length > 0) {
      const userRecord = await this.serviceCtx.identity.getUser(asUserId(userId))
      if (userRecord === null) {
        return Object.freeze({
          userId,
          level: BLOCKED_PERMISSION_RANK,
          levelId: BLOCKED_LEVEL_ID,
          flags: UserFlag.BANNED,
          roles: Object.freeze([]),
        })
      }
      return Object.freeze({
        userId: userRecord.id,
        level: userRecord.level,
        levelId: resolveLevelIdForRank(userRecord.level, levels),
        flags: userRecord.flags,
        roles: Object.freeze([...roles]),
      })
    }

    const guestRank = resolveGuestRank(levels)
    return Object.freeze({
      userId: null,
      level: guestRank,
      levelId: resolveLevelIdForRank(guestRank, levels),
      flags: EMPTY_USER_FLAGS,
      roles: Object.freeze([...roles]),
    })
  }

  private async resolvePermissionScope(
    toolCtx: ToolExecutionContext,
  ): Promise<PermissionScope | undefined> {
    const fromMeta = extractScopeFromMetadata(toolCtx.metadata)
    if (fromMeta !== null) return fromMeta

    const sessionRecord = await this.serviceCtx.agent.getSession(toolCtx.sessionId)
    if (sessionRecord === null) return undefined
    return {
      platform: sessionRecord.platform,
      channelId: sessionRecord.channelId,
    }
  }

  private disposeAllProjectors(): void {
    for (const entry of this.projectors.values()) {
      entry.dispose()
    }
    this.projectors.clear()
  }
}
