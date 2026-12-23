import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  ChannelFlag,
  ChannelRoutingMode,
  createBitwiseToggleExpression,
  type DatabaseService,
  ChannelType as DbChannelType,
  hasBitFlag,
  UserFlag,
} from '@elysia-ai/database'
import {
  type Awaitable,
  type ConfigService,
  Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type RuntimeConfig,
  type SecretRedactor,
  Service,
  SessionUserError,
} from '@elysia-ai/kernel'
import {
  type BotStatusEvent,
  type ChannelTarget,
  type Element,
  ElementType,
  type Fragment,
  h,
  type InboundMessageEvent,
  type InteractionEvent,
  InteractionKind,
  type OutboundFilterContext,
  type OutboundSendContext,
  type OutboundSentRecord,
  type ProtocolService,
  type SendOptions,
  type SendOutcome,
} from '@elysia-ai/protocol'
import { deriveFilterScene, type FilterEvalInput } from '../filters/ast.ts'
import { type FilterService, matchesContextFailClosed } from '../filters/service.ts'
import type { I18nService } from '../i18n/service.ts'
import type { IdentityService, Principal } from '../identity/service.ts'
import {
  AntiEchoGuard,
  type AntiEchoPassthroughBurstVerdict,
  DEFAULT_ANTI_ECHO_CAPACITY,
  DEFAULT_ANTI_ECHO_TTL_MS,
  DEFAULT_MAX_SELF_ECHO_HOPS,
  isEchoHopExceeded,
} from './anti-echo.ts'
import { DegradedActionStore, parseDegradedActionIndex } from './degraded-actions.ts'
import {
  applyOutboundModeration,
  applyOutboundTextModeration,
  type OutboundTextModerationOutcome,
} from './outbound-guard.ts'
import {
  type ChannelRecord,
  ChannelRouter,
  type ChannelRoutingApi,
  type ChannelRoutingDecision,
  type ChannelRoutingReasonCode,
  isBotMentionedInEvent,
  RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
} from './routing.ts'
import {
  type InboundSession,
  InboundSessionImpl,
  type PromptOptions,
  RUNTIME_SESSION_DISPOSED_CODE,
  type RuntimeSendOutcome,
} from './session.ts'

const RUNTIME_SERVICE_KEY = 'runtime' as const
const RUNTIME_LOGGER_SCOPE = 'runtime'
const RUNTIME_EFFECT_LABEL = 'runtime:lifecycle'
const PROTOCOL_MESSAGE_EVENT = 'protocol/message' as const
const PROTOCOL_INTERACTION_EVENT = 'protocol/interaction' as const
const PROTOCOL_BOT_STATUS_EVENT = 'protocol/bot-status' as const
const RUNTIME_AFTER_SEND_EVENT = 'runtime/after-send' as const
const RUNTIME_SESSION_CREATED_EVENT = 'runtime/session-created' as const
const DEFAULT_CHANNEL_CACHE_MAX_SIZE = 4096
const DEFAULT_CHANNEL_CACHE_TTL_MS = 300_000
const DEFAULT_ROUTING_DIAGNOSTICS_CAPACITY = 200
const DEFAULT_PROMPT_TIMEOUT_MS = 60_000
const DEFAULT_ANTI_ECHO_SWEEP_INTERVAL_MS = 30_000
const DEFAULT_PROACTIVE_ECHO_HOP = 0
const KEY_DELIMITER = ':'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const MAX_CHANNEL_FLAG_BITMASK = 0x7fffffff
const DEFAULT_PROMPT_CANCEL_KEYWORDS: readonly string[] = Object.freeze(['取消', 'cancel'])
const FALLBACK_USER_ERROR_KEY = 'runtime.internalError'
const NICKNAME_SEPARATOR_PATTERN = /^[\s,，:：]+/

/** Re-exported channel bitmask flags stored in `channels.flags`. */
export { ChannelFlag, ChannelRoutingMode }

/**
 * Three-state handling policy for bot self-authored messages (`author.isSelf === true`).
 *
 * Strictly ignores `author.isBot` so third-party cooperative bots are never falsely blocked.
 */
export const SelfMessagePolicy = {
  IGNORE: 'ignore',
  OBSERVE_ONLY: 'observe-only',
  PASSTHROUGH: 'passthrough',
} as const

/** Union of valid {@link SelfMessagePolicy} string values. */
export type SelfMessagePolicy = (typeof SelfMessagePolicy)[keyof typeof SelfMessagePolicy]

/**
 * Canonical layered middleware ordering constants for the inbound onion pipeline.
 */
export const MiddlewareOrder = {
  SECURITY: -100,
  PREPROCESS: -50,
  COMMANDS: 100,
  BUSINESS: 200,
  FUSION: 500,
  FALLBACK: 900,
} as const

/** Union of canonical {@link MiddlewareOrder} numeric constants. */
export type MiddlewareOrder = (typeof MiddlewareOrder)[keyof typeof MiddlewareOrder]

/** Maximum cumulative middleware execution depth (including re-entrant dispatches). */
export const MAX_MIDDLEWARE_DEPTH = 64

/** Sentinel symbol returned by middleware to terminate the inbound pipeline silently. */
export const HANDLED: unique symbol = Symbol.for('elysia.runtime.handled')

/** Non-widening sentinel return type for {@link handled} in `async` middleware functions. */
export type HandledResult = typeof HANDLED & { readonly __elysiaHandled?: never }

/**
 * Return the canonical {@link HANDLED} sentinel to silently terminate the inbound pipeline.
 *
 * @returns The {@link HANDLED} unique symbol without widening to `symbol` in `async` functions.
 */
export function handled(): HandledResult {
  return HANDLED as HandledResult
}

/** Canonical error codes emitted by `@elysia-ai/runtime` core pipeline and channel services. */
export const RuntimeErrorCode = {
  MIDDLEWARE_MAX_DEPTH: 'RUNTIME_MIDDLEWARE_MAX_DEPTH',
  MIDDLEWARE_NEXT_CALLED_TWICE: 'RUNTIME_MIDDLEWARE_NEXT_CALLED_TWICE',
  SESSION_DISPOSED: RUNTIME_SESSION_DISPOSED_CODE,
  CHANNEL_ROUTING_CONFLICT: RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
  INVALID_CHANNEL_FLAG: 'RUNTIME_INVALID_CHANNEL_FLAG',
} as const

/** Union of all canonical {@link RuntimeErrorCode} string values. */
export type RuntimeErrorCode = (typeof RuntimeErrorCode)[keyof typeof RuntimeErrorCode]

/** Permitted return values from an inbound {@link MiddlewareFn}. */
// biome-ignore lint/suspicious/noConfusingVoidType: matches 421 contract so async middlewares can omit return without widening HANDLED unique symbol
export type MiddlewareResult = void | null | undefined | Fragment | typeof HANDLED

/** Inbound onion middleware handler signature. */
export type MiddlewareFn = (
  session: InboundSession,
  next: () => Promise<MiddlewareResult>,
) => Awaitable<MiddlewareResult>

/** Registration options governing middleware placement and visibility. */
export interface MiddlewareOptions {
  /** Sort priority ascending; defaults to {@link MiddlewareOrder.BUSINESS} (`200`). */
  readonly order?: number
  /** Receive self-authored messages under `'observe-only'` mode (defaults to `false`). */
  readonly includeSelf?: boolean
  /** Receive unrouted multi-bot messages as read-only observers (defaults to `false`). */
  readonly includeUnrouted?: boolean
  /** Insert before existing middlewares sharing the same `order` (defaults to `false`). */
  readonly prepend?: boolean
  /** Human-readable name used in diagnostics and stack traces. */
  readonly name?: string
}

/** Input payload for creating or updating a channel metadata record via {@link RuntimeService.upsertChannel}. */
export type UpsertChannelInput = Omit<ChannelRecord, 'flags' | 'updatedAt'>

/** Immutable diagnostic record captured when multi-bot channel routing skips an inbound message. */
export interface RoutingDiagnosticEntry {
  readonly timestamp: number
  readonly traceId: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly guildId: string | null
  readonly messageId: string
  readonly reasonCode: ChannelRoutingReasonCode
  readonly effectiveMode: Exclude<ChannelRoutingMode, 'inherit'>
  readonly primaryBotId: string | null
}

/** Optional tuning overrides accepted by {@link RuntimeServiceImpl}. */
export interface RuntimeServiceOptions {
  readonly maxSelfEchoHops?: number
  readonly echoWindowMs?: number
  readonly antiEchoCapacity?: number
  readonly routingDiagnosticsCapacity?: number
  readonly channelCacheMaxSize?: number
  readonly channelCacheTtlMs?: number
  readonly promptDefaultTimeoutMs?: number
  readonly isStrictDisposedGuard?: boolean
  readonly emitUserErrorFallback?: boolean
  readonly redactor?: SecretRedactor
  readonly now?: () => number
}

/** Outcome returned by {@link RuntimeService.editMessage}. */
export interface RuntimeEditOutcome {
  readonly edited: boolean
  readonly cancelled: boolean
  readonly reason?: string
}

/** Authoritative contract for the `ctx.runtime` L2 inbound/outbound pipeline service. */
export interface RuntimeService extends Service {
  /** Multi-bot channel routing engine exposed at `ctx.runtime.routing`. */
  readonly routing: ChannelRoutingApi
  /** Register an inbound onion middleware bound to caller `ctx.effect` and `ctx.filters`. */
  middleware(fn: MiddlewareFn, options?: MiddlewareOptions): Disposable
  /**
   * Deliver an outbound message via `ctx.protocol.send()` with a constructed
   * {@link OutboundFilterContext} (`options.filterContext`) and zero duplicate event dispatch.
   */
  send(target: ChannelTarget, content: Fragment, options?: SendOptions): Promise<RuntimeSendOutcome>
  /**
   * Moderate and edit a previously sent outbound message via the owning platform bot,
   * ensuring streaming edits pass the same secret redaction and moderation guard (`R3-N9`).
   */
  editMessage(
    target: ChannelTarget,
    messageId: string,
    content: Fragment,
  ): Promise<RuntimeEditOutcome>
  /**
   * Moderate plain outbound text (e.g. TTS audio or Live2D/OBS overlay subtitles) using the
   * shared secret redactor and L0 `runtime.outbound` moderation rules (`R3-N9`).
   */
  moderateOutboundText(text: string): OutboundTextModerationOutcome
  /** Run a normalized inbound protocol event through the complete 7-stage runtime pipeline. */
  dispatchInbound(event: InboundMessageEvent): Promise<void>
  /**
   * Return a frozen chronological snapshot of recent routing-skip diagnostics retained in memory.
   *
   * @param limit - Optional maximum number of most recent entries to return.
   */
  getRecentRoutingDiagnostics(limit?: number): readonly RoutingDiagnosticEntry[]
  /** Fetch persisted channel metadata from `channels`, or `null` if absent. */
  getChannel(platform: string, channelId: string): Promise<ChannelRecord | null>
  /** Upsert channel metadata into `channels` (sole writer). */
  upsertChannel(input: UpsertChannelInput): Promise<ChannelRecord>
  /** Atomically toggle a bitmask flag on `channels.flags` using SQL bitwise operations. */
  setChannelFlag(platform: string, channelId: string, mask: number, enabled: boolean): Promise<void>
  /** Persist or clear a channel-level BCP-47 locale override in `channels.locale`. */
  setChannelLocale(platform: string, channelId: string, locale: string | null): Promise<void>
}

interface ExtendedRuntimeConfig extends RuntimeConfig {
  readonly maxSelfEchoHops?: number
  readonly echoWindowMs?: number
  readonly promptDefaultTimeoutMs?: number
  readonly emitUserErrorFallback?: boolean
}

interface RegisteredMiddleware {
  readonly id: symbol
  readonly order: number
  readonly sequence: number
  readonly includeSelf: boolean
  readonly includeUnrouted: boolean
  readonly name: string
  readonly ownerCtx: Context
  readonly fn: MiddlewareFn
}

interface PendingPromptWaiter {
  readonly key: string
  readonly cancelKeywords: ReadonlySet<string>
  readonly resolve: (value: string | null) => void
}

interface CachedChannelEntry {
  readonly record: ChannelRecord | null
  readonly expiresAt: number
}

interface RuntimeDependencyServices {
  readonly config: ConfigService
  readonly db: DatabaseService
  readonly protocol: ProtocolService
  readonly identity: IdentityService
  readonly filters: FilterService
  readonly i18n: I18nService
}

class BoundedChannelCache {
  readonly #maxSize: number
  readonly #ttlMs: number
  readonly #entries = new Map<string, CachedChannelEntry>()

  constructor(maxSize: number, ttlMs: number) {
    this.#maxSize = resolvePositiveInt(maxSize, DEFAULT_CHANNEL_CACHE_MAX_SIZE)
    this.#ttlMs = resolvePositiveInt(ttlMs, DEFAULT_CHANNEL_CACHE_TTL_MS)
  }

  get(key: string, now: number): { readonly hit: boolean; readonly value: ChannelRecord | null } {
    const entry = this.#entries.get(key)
    if (entry === undefined) return { hit: false, value: null }
    if (entry.expiresAt <= now) {
      this.#entries.delete(key)
      return { hit: false, value: null }
    }
    this.#entries.delete(key)
    this.#entries.set(key, entry)
    return { hit: true, value: entry.record }
  }

  set(key: string, record: ChannelRecord | null, now: number): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key)
    } else if (this.#entries.size >= this.#maxSize) {
      const oldestKey = this.#entries.keys().next().value
      if (oldestKey !== undefined) this.#entries.delete(oldestKey)
    }
    this.#entries.set(key, { record, expiresAt: now + this.#ttlMs })
  }

  delete(key: string): void {
    this.#entries.delete(key)
  }

  clear(): void {
    this.#entries.clear()
  }
}

class BoundedRoutingDiagnosticRing {
  readonly #capacity: number
  readonly #slots: Array<RoutingDiagnosticEntry | undefined>
  #head = 0
  #count = 0

  constructor(capacity: number) {
    this.#capacity = resolvePositiveInt(capacity, DEFAULT_ROUTING_DIAGNOSTICS_CAPACITY)
    this.#slots = new Array<RoutingDiagnosticEntry | undefined>(this.#capacity)
  }

  push(entry: RoutingDiagnosticEntry): void {
    this.#slots[this.#head] = Object.freeze(entry)
    this.#head = (this.#head + 1) % this.#capacity
    if (this.#count < this.#capacity) {
      this.#count += 1
    }
  }

  getRecent(limit?: number): readonly RoutingDiagnosticEntry[] {
    if (this.#count === 0) return Object.freeze([])
    let takeCount = this.#count
    if (limit !== undefined) {
      if (!Number.isFinite(limit)) return Object.freeze([])
      takeCount = Math.min(this.#count, Math.max(0, Math.trunc(limit)))
    }
    if (takeCount === 0) return Object.freeze([])

    const startSlot = (this.#head - takeCount + this.#capacity) % this.#capacity
    const result: RoutingDiagnosticEntry[] = []
    for (let offset = 0; offset < takeCount; offset += 1) {
      const item = this.#slots[(startSlot + offset) % this.#capacity]
      if (item !== undefined) result.push(item)
    }
    return Object.freeze(result)
  }

  clear(): void {
    this.#slots.fill(undefined)
    this.#head = 0
    this.#count = 0
  }
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function resolveNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const truncated = Math.trunc(value)
  return truncated >= 0 ? truncated : fallback
}

function buildChannelKey(platform: string, channelId: string): string {
  return `${encodeURIComponent(platform)}${KEY_DELIMITER}${encodeURIComponent(channelId)}`
}

function buildPromptWaiterKey(
  platform: string,
  botId: string,
  channelId: string,
  platformUid: string,
): string {
  return [
    encodeURIComponent(platform),
    encodeURIComponent(botId),
    encodeURIComponent(channelId),
    encodeURIComponent(platformUid),
  ].join(KEY_DELIMITER)
}

function mapChannelRowToRecord(row: {
  readonly platform: string
  readonly channel_id: string
  readonly guild_id: string | null
  readonly type: DbChannelType
  readonly name: string
  readonly locale: string | null
  readonly routing_mode: ChannelRoutingMode
  readonly primary_bot_id: string | null
  readonly flags: number
  readonly updated_at: number
}): ChannelRecord {
  return Object.freeze({
    platform: row.platform,
    channelId: row.channel_id,
    guildId: row.guild_id,
    type: row.type,
    name: row.name,
    locale: row.locale,
    routingMode: row.routing_mode,
    primaryBotId: row.primary_bot_id,
    flags: Number(row.flags),
    updatedAt: Number(row.updated_at),
  })
}

function deriveChannelType(event: InboundMessageEvent): DbChannelType {
  if (event.target.isDirect) return DbChannelType.DIRECT
  if (event.target.threadId !== undefined) return DbChannelType.THREAD
  return event.target.guildId !== undefined ? DbChannelType.GROUP : DbChannelType.CHANNEL
}

function isSelfMentionElement(element: Element, botId: string): boolean {
  if (element.type !== ElementType.AT) return false
  const attrs = element.attrs as { readonly id?: string; readonly type?: string }
  return attrs.id === botId && (attrs.type === undefined || attrs.type === 'user')
}

function computeStrippedText(
  elements: readonly Element[],
  botId: string,
  nicknames: readonly string[],
): string {
  let startIndex = 0
  while (startIndex < elements.length) {
    const current = elements[startIndex]
    if (current === undefined) break
    if (isSelfMentionElement(current, botId)) {
      startIndex += 1
      continue
    }
    if (current.type === ElementType.TEXT) {
      const content = String((current.attrs as { readonly content?: string }).content ?? '')
      if (content.trim().length === 0) {
        startIndex += 1
        continue
      }
    }
    break
  }

  let text = h.toPlainText(elements.slice(startIndex)).trim()
  const lowerText = text.toLowerCase()
  const sortedNicknames = nicknames
    .map((nickname) => nickname.trim())
    .filter((nickname) => nickname.length > 0)
    .sort((left, right) => right.length - left.length)
  for (const trimmedNick of sortedNicknames) {
    if (lowerText.startsWith(trimmedNick.toLowerCase())) {
      text = text.slice(trimmedNick.length).replace(NICKNAME_SEPARATOR_PATTERN, '').trim()
      break
    }
  }
  return text
}

function isNonEmptyFragment(value: MiddlewareResult): value is Fragment {
  if (value === undefined || value === null || value === HANDLED) return false
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  return typeof value === 'object'
}

function createMaxDepthError(depth: number, stackNames: readonly string[]): ElysiaError {
  return new ElysiaError({
    code: RuntimeErrorCode.MIDDLEWARE_MAX_DEPTH,
    domain: ErrorDomain.RUNTIME,
    message: `Inbound middleware depth ${String(depth)} exceeded maximum limit ${String(MAX_MIDDLEWARE_DEPTH)}`,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    details: { depth, maxDepth: MAX_MIDDLEWARE_DEPTH, middlewareStack: stackNames },
  })
}

function buildOutboundFilterContext(target: ChannelTarget): OutboundFilterContext {
  const evalInput: FilterEvalInput = {
    platform: target.platform,
    botId: target.botId,
    scene: deriveFilterScene(target),
    channelId: target.channelId,
    guildId: target.guildId ?? undefined,
    threadId: target.threadId ?? undefined,
    isDirect: target.isDirect,
  }
  return {
    [Context.filter](targetCtx: Context): boolean {
      return matchesContextFailClosed(targetCtx, evalInput)
    },
  }
}

function buildInboundAdapterFilterInput(event: InboundMessageEvent): FilterEvalInput {
  return {
    platform: event.platform,
    botId: event.botId,
    scene: deriveFilterScene(event.target),
    channelId: event.target.channelId,
    guildId: event.target.guildId ?? undefined,
    threadId: event.target.threadId ?? undefined,
    isDirect: event.target.isDirect,
    platformUid: event.author.user.id,
    isSelf: event.author.isSelf,
    isBot: event.author.user.isBot,
    text: event.message.text,
  }
}

/**
 * Resolve the effective identity platform domain for an inbound event, honoring
 * `author.identityPlatform` when provided by cross-domain adapters (e.g. `bililive-open`).
 *
 * @param event - Inbound message or interaction event carrying `platform` and `author`.
 * @returns Non-empty identity platform key passed to `ctx.identity`.
 */
export function resolveEventIdentityPlatform(event: {
  readonly platform: string
  readonly author: { readonly identityPlatform?: string }
}): string {
  const override = event.author.identityPlatform?.trim()
  return override !== undefined && override.length > 0 ? override : event.platform
}

/**
 * Authoritative L2 runtime service (`ctx.runtime`) orchestrating the 7-stage inbound
 * message pipeline, self-message/anti-echo governance, multi-bot channel routing,
 * `channels` persistence, and single-dispatch outbound sending.
 */
export class RuntimeServiceImpl extends Service implements RuntimeService {
  /** Authoritative Cordis service key mounted at `ctx.runtime`. */
  static readonly provide = RUNTIME_SERVICE_KEY
  /** Required peer services injected before `RuntimeServiceImpl` initializes. */
  static readonly inject = ['config', 'db', 'protocol', 'identity', 'filters', 'i18n'] as const

  /** Multi-bot channel routing controller exposed at `ctx.runtime.routing`. */
  readonly routing: ChannelRoutingApi

  private readonly serviceCtx: Context
  private readonly options: RuntimeServiceOptions
  private readonly redactor: SecretRedactor
  private readonly antiEcho: AntiEchoGuard
  private readonly degradedActions: DegradedActionStore
  private readonly router: ChannelRouter
  private readonly channelCache: BoundedChannelCache
  private readonly routingDiagnostics: BoundedRoutingDiagnosticRing
  private readonly middlewares: RegisteredMiddleware[] = []
  private readonly promptWaiters = new Map<string, PendingPromptWaiter>()
  private readonly depthAls = new AsyncLocalStorage<number>()
  private readonly activeMiddlewareOwnerAls = new AsyncLocalStorage<Context>()
  private readonly serviceAbortController = new AbortController()
  private nextMiddlewareSeq = 0

  /**
   * Construct a {@link RuntimeServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context.
   * @param options - Optional anti-echo, cache, timeout, and clock overrides.
   */
  constructor(ctx: Context, options: RuntimeServiceOptions = {}) {
    super(ctx, RuntimeServiceImpl.provide)
    this.serviceCtx = ctx
    this.options = options
    this.redactor = options.redactor ?? createSecretRedactor()
    this.antiEcho = new AntiEchoGuard({
      capacity: options.antiEchoCapacity ?? DEFAULT_ANTI_ECHO_CAPACITY,
      ttlMs: options.echoWindowMs ?? DEFAULT_ANTI_ECHO_TTL_MS,
      getTtlMs: () => this.resolveEchoWindowMs(),
    })
    this.degradedActions = new DegradedActionStore()
    this.channelCache = new BoundedChannelCache(
      options.channelCacheMaxSize ?? DEFAULT_CHANNEL_CACHE_MAX_SIZE,
      options.channelCacheTtlMs ?? DEFAULT_CHANNEL_CACHE_TTL_MS,
    )
    this.routingDiagnostics = new BoundedRoutingDiagnosticRing(
      options.routingDiagnosticsCapacity ?? DEFAULT_ROUTING_DIAGNOSTICS_CAPACITY,
    )
    const deps = this.getDeps()
    this.router = new ChannelRouter({
      db: deps.db,
      protocol: deps.protocol,
      getRoutingDefaults: () => this.getRuntimeConfig().defaultChannelRouting,
      sendOutbound: (target, content, sendOptions) => this.send(target, content, sendOptions),
      onChannelMutated: (platform, channelId) => {
        this.channelCache.delete(buildChannelKey(platform, channelId))
      },
      now: options.now,
    })
    this.routing = this.router
  }

  /**
   * Bind inbound protocol listeners, anti-echo recording, and cleanup timers on `serviceCtx.effect`.
   */
  async [Service.init](): Promise<void> {
    this.serviceCtx.effect(() => {
      const disposers = this.bindRuntimeSubscriptions()
      const sweepTimer = setInterval(() => {
        const now = this.now()
        this.antiEcho.sweepExpired(now)
        this.degradedActions.sweepExpired(now)
      }, DEFAULT_ANTI_ECHO_SWEEP_INTERVAL_MS)
      sweepTimer.unref?.()

      return () => {
        clearInterval(sweepTimer)
        for (const dispose of disposers) dispose()
        this.serviceAbortController.abort()
        this.cancelAllPromptWaiters()
        this.middlewares.length = 0
        this.antiEcho.clear()
        this.degradedActions.clear()
        this.channelCache.clear()
        this.routingDiagnostics.clear()
        this.router.clear()
      }
    }, RUNTIME_EFFECT_LABEL)
  }

  /** @inheritdoc */
  middleware(fn: MiddlewareFn, options: MiddlewareOptions = {}): Disposable {
    const callerCtx = this.ctx
    const order =
      options.order !== undefined && Number.isFinite(options.order)
        ? options.order
        : MiddlewareOrder.BUSINESS
    const entry: RegisteredMiddleware = {
      id: Symbol(options.name ?? 'middleware'),
      order,
      sequence: this.nextMiddlewareSeq++,
      includeSelf: options.includeSelf === true,
      includeUnrouted: options.includeUnrouted === true,
      name: options.name ?? (fn.name || 'anonymous-middleware'),
      ownerCtx: callerCtx,
      fn,
    }

    const disposeEffect = callerCtx.effect(() => {
      this.insertMiddleware(entry, options.prepend === true)
      return () => {
        this.removeMiddleware(entry.id)
      }
    }, `runtime.middleware(${entry.name})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  async send(
    target: ChannelTarget,
    content: Fragment,
    options: SendOptions = {},
  ): Promise<RuntimeSendOutcome> {
    const deps = this.getDeps()
    const traceId = options.traceId ?? randomUUID()
    const echoHop = resolveNonNegativeInt(options.echoHop, DEFAULT_PROACTIVE_ECHO_HOP)
    const filterContext = options.filterContext ?? buildOutboundFilterContext(target)
    const result = await deps.protocol.send(target, content, {
      ...options,
      traceId,
      echoHop,
      filterContext,
    })
    return Object.freeze({
      cancelled: result.cancelled,
      reason: result.cancelReason,
      messageIds: result.messageIds,
    })
  }

  /** @inheritdoc */
  async editMessage(
    target: ChannelTarget,
    messageId: string,
    content: Fragment,
  ): Promise<RuntimeEditOutcome> {
    const normalized = h.normalize(content)
    const outcome = applyOutboundModeration(
      normalized,
      this.getRuntimeConfig().outbound,
      this.redactor,
      (pattern, reason) => {
        this.serviceCtx
          .logger(RUNTIME_LOGGER_SCOPE)
          .warn({ pattern, reason }, 'skipping unsafe runtime.outbound blockedPattern regex')
      },
    )
    if (outcome.isBlocked) {
      this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).warn(
        {
          platform: target.platform,
          channelId: target.channelId,
          messageId,
          reason: outcome.reason,
        },
        'outbound streaming edit blocked by runtime.outbound moderation policy',
      )
      return Object.freeze({ edited: false, cancelled: true, reason: outcome.reason })
    }

    const bot = this.getDeps().protocol.getBot(target.platform, target.botId)
    if (bot === undefined) {
      throw new Error(`Bot ${target.platform}:${target.botId} is offline`)
    }
    await bot.editMessage(target, messageId, outcome.elements)
    return Object.freeze({ edited: true, cancelled: false })
  }

  /** @inheritdoc */
  moderateOutboundText(text: string): OutboundTextModerationOutcome {
    const outcome = applyOutboundTextModeration(
      text,
      this.getRuntimeConfig().outbound,
      this.redactor,
      (pattern, reason) => {
        this.serviceCtx
          .logger(RUNTIME_LOGGER_SCOPE)
          .warn({ pattern, reason }, 'skipping unsafe runtime.outbound blockedPattern regex')
      },
    )
    if (outcome.isBlocked) {
      this.serviceCtx
        .logger(RUNTIME_LOGGER_SCOPE)
        .warn(
          { reason: outcome.reason },
          'non-IM outbound text blocked by runtime.outbound moderation policy',
        )
    }
    return outcome
  }

  /** @inheritdoc */
  async dispatchInbound(event: InboundMessageEvent): Promise<void> {
    const currentDepth = this.depthAls.getStore() ?? 0
    if (currentDepth >= MAX_MIDDLEWARE_DEPTH) {
      const error = createMaxDepthError(currentDepth + 1, [])
      this.serviceCtx
        .logger(RUNTIME_LOGGER_SCOPE)
        .error(
          { err: error, platform: event.platform, botId: event.botId },
          'inbound middleware max depth exceeded on re-entry',
        )
      throw error
    }

    const traceId = randomUUID()
    if (this.isBlockedByAdapterScope(event, traceId)) return

    const gate = await this.evaluateSelfMessageGate(event, traceId)
    if (gate.shouldDrop) return

    const sessionAbortController = new AbortController()
    const sessionSignal = AbortSignal.any([
      this.serviceAbortController.signal,
      sessionAbortController.signal,
    ])
    const session = await this.assembleInboundSession(event, traceId, gate, sessionSignal)
    this.serviceCtx.emit(session, RUNTIME_SESSION_CREATED_EVENT, session)

    try {
      await this.executePipeline(session, gate.isSelfObserveOnly, gate.isUnrouted, currentDepth)
    } finally {
      session.markDisposed()
      sessionAbortController.abort()
    }
  }

  /** @inheritdoc */
  getRecentRoutingDiagnostics(limit?: number): readonly RoutingDiagnosticEntry[] {
    return this.routingDiagnostics.getRecent(limit)
  }

  /** @inheritdoc */
  async getChannel(platform: string, channelId: string): Promise<ChannelRecord | null> {
    const key = buildChannelKey(platform, channelId)
    const cached = this.channelCache.get(key, this.now())
    if (cached.hit) return cached.value

    const row = await this.getDeps()
      .db.kysely.selectFrom('channels')
      .selectAll()
      .where('platform', '=', platform)
      .where('channel_id', '=', channelId)
      .executeTakeFirst()
    const record = row !== undefined ? mapChannelRowToRecord(row) : null
    this.channelCache.set(key, record, this.now())
    return record
  }

  /** @inheritdoc */
  async upsertChannel(input: UpsertChannelInput): Promise<ChannelRecord> {
    const now = this.now()
    const db = this.getDeps().db
    await db.transaction(async (trx) => {
      await trx
        .insertInto('channels')
        .values({
          platform: input.platform,
          channel_id: input.channelId,
          guild_id: input.guildId,
          type: input.type,
          name: input.name,
          locale: input.locale,
          routing_mode: input.routingMode,
          primary_bot_id: input.primaryBotId,
          flags: 0,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['platform', 'channel_id']).doUpdateSet({
            guild_id: input.guildId,
            type: input.type,
            name: input.name,
            locale: input.locale,
            routing_mode: input.routingMode,
            primary_bot_id: input.primaryBotId,
            updated_at: now,
          }),
        )
        .execute()
    })

    const key = buildChannelKey(input.platform, input.channelId)
    this.channelCache.delete(key)
    const saved = await this.getChannel(input.platform, input.channelId)
    return saved ?? { ...input, flags: 0, updatedAt: now }
  }

  /** @inheritdoc */
  async setChannelFlag(
    platform: string,
    channelId: string,
    mask: number,
    enabled: boolean,
  ): Promise<void> {
    if (!Number.isSafeInteger(mask) || mask < 0 || mask > MAX_CHANNEL_FLAG_BITMASK) {
      throw new ElysiaError({
        code: RuntimeErrorCode.INVALID_CHANNEL_FLAG,
        domain: ErrorDomain.RUNTIME,
        message: `Invalid channel flag bitmask: ${String(mask)}`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        details: { platform, channelId, mask },
      })
    }

    const now = this.now()
    await this.getDeps().db.transaction(async (trx) => {
      await trx
        .insertInto('channels')
        .values({
          platform,
          channel_id: channelId,
          guild_id: null,
          type: DbChannelType.GROUP,
          name: '',
          locale: null,
          routing_mode: ChannelRoutingMode.INHERIT,
          primary_bot_id: null,
          flags: 0,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) => oc.columns(['platform', 'channel_id']).doNothing())
        .execute()

      await trx
        .updateTable('channels')
        .set({
          flags: createBitwiseToggleExpression('flags', mask, enabled),
          updated_at: now,
        })
        .where('platform', '=', platform)
        .where('channel_id', '=', channelId)
        .execute()
    })
    this.channelCache.delete(buildChannelKey(platform, channelId))
  }

  /** @inheritdoc */
  async setChannelLocale(
    platform: string,
    channelId: string,
    locale: string | null,
  ): Promise<void> {
    const now = this.now()
    await this.getDeps().db.transaction(async (trx) => {
      await trx
        .insertInto('channels')
        .values({
          platform,
          channel_id: channelId,
          guild_id: null,
          type: DbChannelType.GROUP,
          name: '',
          locale,
          routing_mode: ChannelRoutingMode.INHERIT,
          primary_bot_id: null,
          flags: 0,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['platform', 'channel_id']).doUpdateSet({
            locale,
            updated_at: now,
          }),
        )
        .execute()
    })
    this.channelCache.delete(buildChannelKey(platform, channelId))
  }

  private bindRuntimeSubscriptions(): readonly Disposable[] {
    const unsubMessage = this.serviceCtx.on(
      PROTOCOL_MESSAGE_EVENT,
      (event: InboundMessageEvent) => {
        void this.dispatchInbound(event).catch((error: unknown) => {
          this.serviceCtx
            .logger(RUNTIME_LOGGER_SCOPE)
            .error(
              { err: error, platform: event.platform, botId: event.botId },
              'unhandled error in inbound runtime pipeline',
            )
        })
      },
    )
    const unsubBotStatus = this.serviceCtx.on(
      PROTOCOL_BOT_STATUS_EVENT,
      (event: BotStatusEvent) => {
        this.router.recordBotStatus(event.platform, event.botId, event.status)
      },
    )
    const unsubBeforeSend = this.serviceCtx.on(
      'runtime/before-send',
      async (sendCtx: OutboundSendContext, next: () => Promise<SendOutcome>) => {
        const outcome = applyOutboundModeration(
          sendCtx.elements,
          this.getRuntimeConfig().outbound,
          this.redactor,
          (pattern, reason) => {
            this.serviceCtx
              .logger(RUNTIME_LOGGER_SCOPE)
              .warn({ pattern, reason }, 'skipping unsafe runtime.outbound blockedPattern regex')
          },
        )
        if (outcome.isBlocked) {
          this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).warn(
            {
              platform: sendCtx.target.platform,
              channelId: sendCtx.target.channelId,
              reason: outcome.reason,
            },
            'outbound message blocked by runtime.outbound moderation policy',
          )
          return { cancelled: true, reason: outcome.reason }
        }
        if (outcome.didModify) {
          sendCtx.elements = outcome.elements
        }
        return next()
      },
    )
    const unsubAfterSend = this.serviceCtx.on(
      RUNTIME_AFTER_SEND_EVENT,
      (record: OutboundSentRecord) => {
        this.antiEcho.recordOutbound({
          platform: record.target.platform,
          botId: record.target.botId,
          channelId: record.target.channelId,
          messageIds: record.messageIds,
          text: h.toPlainText(record.elements),
          echoHop: record.echoHop,
          now: record.timestamp,
        })
        if (record.degradedActions !== undefined && record.degradedActions.length > 0) {
          this.degradedActions.record(record, record.timestamp)
        }
      },
    )
    return [unsubMessage, unsubBotStatus, unsubBeforeSend, unsubAfterSend]
  }

  private getDeps(): RuntimeDependencyServices {
    return this.serviceCtx as unknown as RuntimeDependencyServices
  }

  private getRuntimeConfig(): ExtendedRuntimeConfig {
    return this.getDeps().config.getSnapshot().data.runtime as ExtendedRuntimeConfig
  }

  private resolveEchoWindowMs(): number {
    return resolvePositiveInt(
      this.options.echoWindowMs ?? this.getRuntimeConfig().echoWindowMs,
      DEFAULT_ANTI_ECHO_TTL_MS,
    )
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private insertMiddleware(entry: RegisteredMiddleware, isPrepend: boolean): void {
    const insertIndex = this.middlewares.findIndex((existing) =>
      isPrepend ? existing.order >= entry.order : existing.order > entry.order,
    )
    if (insertIndex === -1) {
      this.middlewares.push(entry)
      return
    }
    this.middlewares.splice(insertIndex, 0, entry)
  }

  private removeMiddleware(id: symbol): void {
    const idx = this.middlewares.findIndex((item) => item.id === id)
    if (idx !== -1) this.middlewares.splice(idx, 1)
  }

  private isBlockedByAdapterScope(event: InboundMessageEvent, traceId: string): boolean {
    const deps = this.getDeps()
    if (typeof deps.protocol.getAdapterContext !== 'function') return false
    const adapterCtx = deps.protocol.getAdapterContext(event.platform, event.botId)
    if (adapterCtx === undefined) return false
    const evalInput = buildInboundAdapterFilterInput(event)
    if (deps.filters.matchesContext(adapterCtx, evalInput)) return false
    this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).debug(
      {
        platform: event.platform,
        botId: event.botId,
        channelId: event.target.channelId,
        guildId: event.target.guildId,
        traceId,
      },
      'inbound message dropped by adapter filter scope',
    )
    return true
  }

  private async evaluateSelfMessageGate(
    event: InboundMessageEvent,
    traceId: string,
  ): Promise<{
    readonly shouldDrop: boolean
    readonly isSelfObserveOnly: boolean
    readonly isUnrouted: boolean
    readonly echoHop: number
    readonly channel: ChannelRecord | null
  }> {
    if (!event.author.isSelf) {
      const channel = await this.syncInboundChannel(event)
      const decision = await this.evaluateChannelRouting(event, traceId)
      return {
        shouldDrop: false,
        isSelfObserveOnly: false,
        isUnrouted: !decision.shouldRespond,
        echoHop: 0,
        channel,
      }
    }
    return this.evaluateSelfAuthoredEvent(event, traceId)
  }

  private async evaluateChannelRouting(
    event: InboundMessageEvent,
    traceId: string,
  ): Promise<ChannelRoutingDecision> {
    const decision = await this.router.evaluate(event)
    if (!decision.shouldRespond) {
      this.recordRoutingSkipDiagnostic(event, decision, traceId)
    }
    return decision
  }

  private recordRoutingSkipDiagnostic(
    event: InboundMessageEvent,
    decision: ChannelRoutingDecision,
    traceId: string,
  ): void {
    const entry: RoutingDiagnosticEntry = {
      timestamp: this.now(),
      traceId,
      platform: event.platform,
      botId: event.botId,
      channelId: event.target.channelId,
      guildId: event.target.guildId ?? null,
      messageId: event.message.id,
      reasonCode: decision.reasonCode,
      effectiveMode: decision.effectiveMode,
      primaryBotId: decision.primaryBotId,
    }
    this.routingDiagnostics.push(entry)
    this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).debug(
      {
        platform: entry.platform,
        botId: entry.botId,
        channelId: entry.channelId,
        messageId: entry.messageId,
        reasonCode: entry.reasonCode,
        effectiveMode: entry.effectiveMode,
        primaryBotId: entry.primaryBotId,
        traceId,
      },
      'channel routing skipped inbound message',
    )
  }

  private async evaluateSelfAuthoredEvent(
    event: InboundMessageEvent,
    traceId: string,
  ): Promise<{
    readonly shouldDrop: boolean
    readonly isSelfObserveOnly: boolean
    readonly isUnrouted: boolean
    readonly echoHop: number
    readonly channel: ChannelRecord | null
  }> {
    const runtimeCfg = this.getRuntimeConfig()
    const maxSelfEchoHops = resolveNonNegativeInt(
      this.options.maxSelfEchoHops ?? runtimeCfg.maxSelfEchoHops,
      DEFAULT_MAX_SELF_ECHO_HOPS,
    )
    const echoWindowMs = this.resolveEchoWindowMs()
    const echoHop = this.antiEcho.resolveEchoHop({
      platform: event.platform,
      botId: event.botId,
      channelId: event.target.channelId,
      messageId: event.message.id,
      text: event.message.text,
      now: this.now(),
    })

    if (isEchoHopExceeded(echoHop, maxSelfEchoHops)) {
      this.logEchoCircuitBreak(event, echoHop, maxSelfEchoHops, traceId)
      return {
        shouldDrop: true,
        isSelfObserveOnly: false,
        isUnrouted: false,
        echoHop,
        channel: null,
      }
    }

    return this.resolveSelfPolicyDecision(
      event,
      traceId,
      echoHop,
      runtimeCfg.selfMessagePolicy,
      maxSelfEchoHops,
      echoWindowMs,
    )
  }

  private async resolveSelfPolicyDecision(
    event: InboundMessageEvent,
    traceId: string,
    echoHop: number,
    configuredPolicy: SelfMessagePolicy,
    maxSelfEchoHops: number,
    echoWindowMs: number,
  ): Promise<{
    readonly shouldDrop: boolean
    readonly isSelfObserveOnly: boolean
    readonly isUnrouted: boolean
    readonly echoHop: number
    readonly channel: ChannelRecord | null
  }> {
    const channel = await this.syncInboundChannel(event)
    const effectivePolicy = this.resolveEffectiveSelfPolicy(channel, configuredPolicy)
    if (effectivePolicy === SelfMessagePolicy.IGNORE) {
      this.serviceCtx
        .logger(RUNTIME_LOGGER_SCOPE)
        .debug({ platform: event.platform, botId: event.botId, traceId }, 'ignored self message')
      return { shouldDrop: true, isSelfObserveOnly: false, isUnrouted: false, echoHop, channel }
    }

    if (effectivePolicy === SelfMessagePolicy.PASSTHROUGH) {
      const burstVerdict = this.antiEcho.tryConsumePassthroughSlot({
        platform: event.platform,
        botId: event.botId,
        channelId: event.target.channelId,
        maxSelfEchoHops,
        windowMs: echoWindowMs,
        now: this.now(),
      })
      if (!burstVerdict.isAllowed) {
        this.logEchoBurstCircuitBreak(event, burstVerdict, traceId)
        return { shouldDrop: true, isSelfObserveOnly: false, isUnrouted: false, echoHop, channel }
      }
    }

    const decision = await this.evaluateChannelRouting(event, traceId)
    return {
      shouldDrop: false,
      isSelfObserveOnly: effectivePolicy === SelfMessagePolicy.OBSERVE_ONLY,
      isUnrouted: !decision.shouldRespond,
      echoHop,
      channel,
    }
  }

  private resolveEffectiveSelfPolicy(
    channel: ChannelRecord | null,
    configuredPolicy: SelfMessagePolicy,
  ): SelfMessagePolicy {
    if (channel !== null && hasBitFlag(channel.flags, ChannelFlag.ALLOW_SELF_MESSAGE)) {
      return SelfMessagePolicy.PASSTHROUGH
    }
    return configuredPolicy
  }

  private logEchoCircuitBreak(
    event: InboundMessageEvent,
    echoHop: number,
    maxSelfEchoHops: number,
    traceId: string,
  ): void {
    this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).warn(
      {
        platform: event.platform,
        botId: event.botId,
        channelId: event.target.channelId,
        echoHop,
        maxSelfEchoHops,
        traceId,
      },
      'anti-echo circuit breaker dropped self-authored message',
    )
  }

  private logEchoBurstCircuitBreak(
    event: InboundMessageEvent,
    verdict: AntiEchoPassthroughBurstVerdict,
    traceId: string,
  ): void {
    this.serviceCtx.logger(RUNTIME_LOGGER_SCOPE).warn(
      {
        platform: event.platform,
        botId: event.botId,
        channelId: event.target.channelId,
        currentCount: verdict.currentCount,
        limit: verdict.limit,
        windowMs: verdict.windowMs,
        traceId,
      },
      'anti-echo passthrough burst circuit breaker dropped self-authored message',
    )
  }

  private async syncInboundChannel(event: InboundMessageEvent): Promise<ChannelRecord | null> {
    const existing = await this.getChannel(event.platform, event.target.channelId)
    const incomingName = event.message.channel.name ?? ''
    if (existing !== null && (incomingName.length === 0 || existing.name === incomingName)) {
      return existing
    }

    const now = this.now()
    await this.getDeps().db.transaction(async (trx) => {
      if (existing === null) {
        await trx
          .insertInto('channels')
          .values({
            platform: event.platform,
            channel_id: event.target.channelId,
            guild_id: event.target.guildId ?? null,
            type: deriveChannelType(event),
            name: incomingName,
            locale: null,
            routing_mode: ChannelRoutingMode.INHERIT,
            primary_bot_id: null,
            flags: 0,
            created_at: now,
            updated_at: now,
          })
          .onConflict((oc) => oc.columns(['platform', 'channel_id']).doNothing())
          .execute()
        return
      }
      await trx
        .updateTable('channels')
        .set({ name: incomingName, updated_at: now })
        .where('platform', '=', event.platform)
        .where('channel_id', '=', event.target.channelId)
        .execute()
    })

    this.channelCache.delete(buildChannelKey(event.platform, event.target.channelId))
    return this.getChannel(event.platform, event.target.channelId)
  }

  private async assembleInboundSession(
    event: InboundMessageEvent,
    traceId: string,
    gate: {
      readonly isSelfObserveOnly: boolean
      readonly isUnrouted: boolean
      readonly echoHop: number
      readonly channel: ChannelRecord | null
    },
    signal: AbortSignal,
  ): Promise<InboundSessionImpl> {
    const deps = this.getDeps()
    const identityPlatform = resolveEventIdentityPlatform(event)
    const principalEvent =
      identityPlatform !== event.platform ? { ...event, platform: identityPlatform } : event
    const principal: Principal = await deps.identity.resolvePrincipal(principalEvent)
    const locale = deps.i18n.resolveLocale({
      userLocale: principal.locale,
      channelLocale: gate.channel?.locale,
    })
    const strippedText = computeStrippedText(
      event.message.elements,
      event.botId,
      this.getRuntimeConfig().nicknames,
    )

    return new InboundSessionImpl({
      sessionId: randomUUID(),
      traceId,
      timestamp: event.timestamp,
      target: event.target,
      principal,
      rawEvent: event,
      strippedText,
      locale,
      isMentionedSelf: isBotMentionedInEvent(event),
      observeOnly: gate.isSelfObserveOnly || gate.isUnrouted,
      echoHop: gate.echoHop,
      signal,
      isStrictDisposedGuard:
        this.options.isStrictDisposedGuard ??
        this.getRuntimeConfig().strictSessionDisposedGuard === true,
      sendViaRuntime: (target, content, sendOptions) => this.send(target, content, sendOptions),
      renderLocalized: (key, params, loc) => deps.i18n.renderElements(key, params, loc),
      waitForPrompt: (session, promptOptions) => this.registerPromptWaiter(session, promptOptions),
      onDisposedAccessWarn: (method, sessionId) =>
        this.warnDisposedSessionAccess(method, sessionId),
    })
  }

  private warnDisposedSessionAccess(method: string, sessionId: string): void {
    this.serviceCtx
      .logger(RUNTIME_LOGGER_SCOPE)
      .warn(
        { sessionId, method },
        'disposed InboundSession accessed; use ctx.runtime.send(target, content) instead',
      )
  }

  private async executePipeline(
    session: InboundSessionImpl,
    isSelfObserveOnly: boolean,
    isUnrouted: boolean,
    baseDepth: number,
  ): Promise<void> {
    const snapshot = [...this.middlewares]
    const stackNames: string[] = []
    const promptState = { hasAttempted: false }

    try {
      const outcome = await this.dispatchMiddlewareStep(
        snapshot,
        0,
        baseDepth,
        session,
        isSelfObserveOnly,
        isUnrouted,
        stackNames,
        promptState,
      )
      if (!session.observeOnly && isNonEmptyFragment(outcome)) {
        await session.send(outcome)
      }
    } catch (error: unknown) {
      await this.handlePipelineError(session, error)
    }
  }

  private async dispatchMiddlewareStep(
    snapshot: readonly RegisteredMiddleware[],
    index: number,
    depth: number,
    session: InboundSessionImpl,
    isSelfObserveOnly: boolean,
    isUnrouted: boolean,
    stackNames: string[],
    promptState: { hasAttempted: boolean },
  ): Promise<MiddlewareResult> {
    for (let cursor = index; cursor < snapshot.length; cursor += 1) {
      const mw = snapshot[cursor]
      if (mw === undefined) break

      if (!promptState.hasAttempted && mw.order >= MiddlewareOrder.COMMANDS) {
        promptState.hasAttempted = true
        if (this.tryInterceptBeforeCommands(session)) return HANDLED
      }
      if (!this.shouldRunMiddleware(mw, session, isSelfObserveOnly, isUnrouted)) continue

      const nextDepth = depth + 1
      if (nextDepth > MAX_MIDDLEWARE_DEPTH) {
        throw createMaxDepthError(nextDepth, [...stackNames, mw.name])
      }
      return this.invokeMiddlewareLayer(mw, session, nextDepth, stackNames, () =>
        this.dispatchMiddlewareStep(
          snapshot,
          cursor + 1,
          nextDepth,
          session,
          isSelfObserveOnly,
          isUnrouted,
          stackNames,
          promptState,
        ),
      )
    }

    if (!promptState.hasAttempted) {
      promptState.hasAttempted = true
      if (this.tryInterceptBeforeCommands(session)) return HANDLED
    }
    return undefined
  }

  private tryInterceptBeforeCommands(session: InboundSession): boolean {
    if (this.tryConsumePromptWaiter(session)) return true
    return this.tryDispatchDegradedAction(session)
  }

  private tryDispatchDegradedAction(session: InboundSession): boolean {
    if (
      session.observeOnly ||
      session.isSelf ||
      session.isBot ||
      hasBitFlag(session.principal.flags, UserFlag.BANNED) ||
      session.principal.level <= 0
    ) {
      return false
    }
    const textWithoutMentions = h.toPlainText(session.elements, { includeAt: false })
    const actionIndex = parseDegradedActionIndex(textWithoutMentions)
    if (actionIndex === null) return false

    const resolved = this.degradedActions.resolve({
      platform: session.platform,
      botId: session.botId,
      channelId: session.channelId,
      actionIndex,
      nowMs: this.now(),
      quotedMessageId: session.rawEvent.message.quote?.id,
    })
    if (resolved === null) return false

    const interactionEvent: InteractionEvent = {
      eventId: randomUUID(),
      type: 'interaction',
      kind: InteractionKind.BUTTON,
      platform: session.platform,
      botId: session.botId,
      timestamp: this.now(),
      interactionId: `degraded-act:${session.messageId}:${resolved.action.index}`,
      target: session.target,
      author: session.rawEvent.author,
      actionId: resolved.action.id,
      messageId: resolved.messageId,
    }
    this.serviceCtx.emit(PROTOCOL_INTERACTION_EVENT, interactionEvent)
    return true
  }

  private shouldRunMiddleware(
    mw: RegisteredMiddleware,
    session: InboundSession,
    isSelfObserveOnly: boolean,
    isUnrouted: boolean,
  ): boolean {
    if (isSelfObserveOnly && !mw.includeSelf) return false
    if (isUnrouted && !mw.includeUnrouted) return false
    return matchesContextFailClosed(mw.ownerCtx, session)
  }

  private async invokeMiddlewareLayer(
    mw: RegisteredMiddleware,
    session: InboundSession,
    depth: number,
    stackNames: string[],
    runNext: () => Promise<MiddlewareResult>,
  ): Promise<MiddlewareResult> {
    let isNextCalled = false
    const invokeNext = async (): Promise<MiddlewareResult> => {
      if (isNextCalled) {
        throw new ElysiaError({
          code: RuntimeErrorCode.MIDDLEWARE_NEXT_CALLED_TWICE,
          domain: ErrorDomain.RUNTIME,
          message: `Middleware "${mw.name}" invoked next() multiple times`,
          httpStatus: HTTP_STATUS_INTERNAL_ERROR,
          details: { middleware: mw.name },
        })
      }
      isNextCalled = true
      return runNext()
    }

    stackNames.push(mw.name)
    try {
      const raw = await this.depthAls.run(depth, () =>
        this.activeMiddlewareOwnerAls.run(mw.ownerCtx, () => mw.fn(session, invokeNext)),
      )
      const result: MiddlewareResult = raw === undefined ? undefined : raw
      if (result === undefined && !isNextCalled) {
        this.serviceCtx
          .logger(RUNTIME_LOGGER_SCOPE)
          .warn(
            { middleware: mw.name, sessionId: session.sessionId },
            'middleware returned undefined without calling next() or handled()',
          )
      }
      return result
    } finally {
      stackNames.pop()
    }
  }

  private async sendSessionElementsSafely(
    session: InboundSession,
    elements: readonly Element[],
  ): Promise<void> {
    if (session.observeOnly || elements.length === 0) return
    await session.send(elements).catch(() => undefined)
  }

  private async handleSessionUserError(
    session: InboundSession,
    error: SessionUserError,
  ): Promise<void> {
    this.serviceCtx
      .logger(RUNTIME_LOGGER_SCOPE)
      .debug(
        { code: error.code, key: error.userMessageKey, sessionId: session.sessionId },
        error.message,
      )
    if (session.observeOnly) return
    const rendered =
      error.userMessageKey !== undefined
        ? session.t(error.userMessageKey, error.userMessageParams)
        : [h.text(error.message)]
    await this.sendSessionElementsSafely(session, rendered)
  }

  private async handlePipelineError(session: InboundSession, error: unknown): Promise<void> {
    if (error instanceof SessionUserError) {
      await this.handleSessionUserError(session, error)
      return
    }

    this.serviceCtx
      .logger(RUNTIME_LOGGER_SCOPE)
      .error({ err: error, sessionId: session.sessionId }, 'inbound middleware pipeline failed')

    if (error instanceof ElysiaError && error.code === RuntimeErrorCode.MIDDLEWARE_MAX_DEPTH) {
      throw error
    }

    const shouldEmitFallback =
      this.options.emitUserErrorFallback ?? this.getRuntimeConfig().emitUserErrorFallback ?? true
    if (!session.observeOnly && shouldEmitFallback) {
      await this.sendSessionElementsSafely(session, session.t(FALLBACK_USER_ERROR_KEY))
    }
  }

  private tryConsumePromptWaiter(session: InboundSession): boolean {
    if (session.observeOnly || session.isSelf) return false
    const key = buildPromptWaiterKey(
      session.platform,
      session.botId,
      session.channelId,
      session.platformUid,
    )
    const waiter = this.promptWaiters.get(key)
    if (waiter === undefined) return false

    const trimmed = session.text.trim() || h.toPlainText(session.elements).trim()
    const isCancelled = waiter.cancelKeywords.has(trimmed.toLowerCase())
    waiter.resolve(isCancelled ? null : trimmed)
    return true
  }

  private registerPromptWaiter(
    session: InboundSession,
    options: PromptOptions = {},
  ): Promise<string | null> {
    if (options.signal?.aborted || this.serviceAbortController.signal.aborted) {
      return Promise.resolve(null)
    }

    const key = buildPromptWaiterKey(
      session.platform,
      session.botId,
      session.channelId,
      session.platformUid,
    )
    const previous = this.promptWaiters.get(key)
    if (previous !== undefined) previous.resolve(null)

    const defaultTimeout =
      this.options.promptDefaultTimeoutMs ??
      this.getRuntimeConfig().promptDefaultTimeoutMs ??
      DEFAULT_PROMPT_TIMEOUT_MS
    const timeoutMs = resolvePositiveInt(options.timeoutMs, defaultTimeout)
    const rawKeywords = options.cancelKeywords ?? DEFAULT_PROMPT_CANCEL_KEYWORDS
    const cancelKeywords = new Set(rawKeywords.map((kw) => kw.trim().toLowerCase()))

    return this.createManagedPromptPromise(key, timeoutMs, cancelKeywords, options.signal)
  }

  private createManagedPromptPromise(
    key: string,
    timeoutMs: number,
    cancelKeywords: ReadonlySet<string>,
    externalSignal?: AbortSignal,
  ): Promise<string | null> {
    const ownerCtx = this.activeMiddlewareOwnerAls.getStore()
    return new Promise<string | null>((resolvePromise) => {
      let isSettled = false
      let disposeOwnerEffect: (() => void) | null = null

      const onAbort = (): void => {
        settle(null)
      }

      const settle = (value: string | null): void => {
        if (isSettled) return
        isSettled = true
        clearTimeout(timer)
        externalSignal?.removeEventListener('abort', onAbort)
        if (this.promptWaiters.get(key)?.resolve === settle) {
          this.promptWaiters.delete(key)
        }
        const cleanupOwner = disposeOwnerEffect
        disposeOwnerEffect = null
        cleanupOwner?.()
        resolvePromise(value)
      }

      const timer = setTimeout(() => settle(null), timeoutMs)
      timer.unref?.()
      externalSignal?.addEventListener('abort', onAbort, { once: true })

      this.promptWaiters.set(key, { key, cancelKeywords, resolve: settle })
      disposeOwnerEffect = this.bindPromptWaiterToOwner(ownerCtx, () => settle(null))
    })
  }

  private bindPromptWaiterToOwner(
    ownerCtx: Context | undefined,
    onCancel: () => void,
  ): (() => void) | null {
    if (ownerCtx === undefined) return null
    let isOwnerDisposing = false
    try {
      const dispose = ownerCtx.effect(() => {
        return () => {
          isOwnerDisposing = true
          onCancel()
        }
      }, 'runtime:prompt-waiter')
      return () => {
        if (!isOwnerDisposing) dispose()
      }
    } catch {
      onCancel()
      return null
    }
  }

  private cancelAllPromptWaiters(): void {
    for (const waiter of [...this.promptWaiters.values()]) {
      waiter.resolve(null)
    }
    this.promptWaiters.clear()
  }
}
