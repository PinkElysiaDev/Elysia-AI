import { Context, ElysiaError, ErrorDomain, type UserId } from '@elysia-ai/kernel'
import type {
  ChannelTarget,
  Element,
  Fragment,
  InboundMessageEvent,
  SendOptions,
  SendOutcome,
} from '@elysia-ai/protocol'
import { deriveFilterScene } from '../filters/ast.ts'
import { matchesContextFailClosed } from '../filters/service.ts'
import type { Principal } from '../identity/service.ts'

const HTTP_STATUS_INTERNAL_ERROR = 500

/** Canonical error code thrown when a disposed transient {@link InboundSession} is misused. */
export const RUNTIME_SESSION_DISPOSED_CODE = 'RUNTIME_SESSION_DISPOSED' as const

/** Structured outbound delivery outcome returned by `ctx.runtime.send()` and `InboundSession.send()`. */
export interface RuntimeSendOutcome extends SendOutcome {
  readonly messageIds: readonly string[]
}

/** Options controlling interactive {@link InboundSession.prompt} waiting. */
export interface PromptOptions {
  /** Wait timeout in milliseconds before returning `null` (defaults to `60000`). */
  readonly timeoutMs?: number
  /** Optional external cancellation signal. */
  readonly signal?: AbortSignal
  /** User replies treated as explicit cancellation (defaults to `['取消', 'cancel']`). */
  readonly cancelKeywords?: readonly string[]
}

/**
 * Transient inbound session alive strictly for a single `dispatchInbound()` execution.
 *
 * Welds `[Context.filter]` onto its prototype for Cordis v4 scoped event dispatch;
 * long-running async tasks (Agent turns, reminders, approvals) MUST capture
 * `session.target` rather than retaining a reference to `InboundSession`.
 */
export interface InboundSession {
  readonly sessionId: string
  readonly traceId: string
  readonly timestamp: number
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly platform: string
  readonly botId: string
  /** Derived cross-platform conversation scene (`direct` | `group` | `channel` | `thread` | `live` | `webui`). */
  readonly scene: string
  readonly channelId: string
  /** Normalized guild/server ID: strictly `undefined` (never `null`) when absent (e.g. DMs). */
  readonly guildId?: string
  /** Normalized thread/topic ID: strictly `undefined` when absent. */
  readonly threadId?: string
  readonly isDirect: boolean
  readonly messageId: string
  readonly userId: UserId | null
  readonly platformUid: string
  /** Strictly derived from `rawEvent.author.isSelf`; never conflated with `isBot`. */
  readonly isSelf: boolean
  readonly isBot: boolean
  readonly observeOnly: boolean
  readonly isMentionedSelf: boolean
  readonly echoHop: number
  readonly rawEvent: InboundMessageEvent
  readonly elements: readonly Element[]
  readonly text: string
  readonly strippedText: string
  readonly locale: string
  readonly signal: AbortSignal
  readonly state: Map<string, unknown>
  /** `true` once the inbound pipeline exits and transient session access is closed. */
  readonly disposed: boolean
  /** Cordis v4 scoped event filter protocol hook delegating to `ctx.filters.matchesContext`. */
  [Context.filter](targetCtx: Context): boolean
  /** Reply to the originating channel via `ctx.runtime.send`. */
  send(content: Fragment, options?: SendOptions): Promise<RuntimeSendOutcome>
  /** Reply quoting the originating inbound message ID. */
  reply(
    content: Fragment,
    options?: Omit<SendOptions, 'quoteMessageId'>,
  ): Promise<RuntimeSendOutcome>
  /** Render a localized rich-message fragment using `session.locale`. */
  t(key: string, params?: Readonly<Record<string, unknown>>): readonly Element[]
  /** Interactively wait for the same user's next message in this channel (`null` on timeout/cancel). */
  prompt(options?: PromptOptions): Promise<string | null>
}

/** Construction input passed by `RuntimeServiceImpl` when creating a transient {@link InboundSessionImpl}. */
export interface CreateInboundSessionInput {
  readonly sessionId: string
  readonly traceId: string
  readonly timestamp: number
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly rawEvent: InboundMessageEvent
  readonly strippedText: string
  readonly locale: string
  readonly isMentionedSelf: boolean
  readonly observeOnly: boolean
  readonly echoHop: number
  readonly signal: AbortSignal
  readonly isStrictDisposedGuard: boolean
  readonly sendViaRuntime: (
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ) => Promise<RuntimeSendOutcome>
  readonly renderLocalized: (
    key: string,
    params: Readonly<Record<string, unknown>> | undefined,
    locale: string,
  ) => readonly Element[]
  readonly waitForPrompt: (
    session: InboundSession,
    options?: PromptOptions,
  ) => Promise<string | null>
  readonly onDisposedAccessWarn: (method: string, sessionId: string) => void
}

function createSessionDisposedError(method: string, sessionId: string): ElysiaError {
  return new ElysiaError({
    code: RUNTIME_SESSION_DISPOSED_CODE,
    domain: ErrorDomain.RUNTIME,
    message: `InboundSession "${sessionId}" is already disposed; cannot call "${method}()". Use ctx.runtime.send(target, content) for async replies.`,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    details: { sessionId, method },
  })
}

/**
 * Concrete transient {@link InboundSession} implementation with prototype-welded
 * `[Context.filter]` and deterministic post-pipeline `disposed` lifecycle guarding.
 */
export class InboundSessionImpl implements InboundSession {
  readonly sessionId: string
  readonly traceId: string
  readonly timestamp: number
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly platform: string
  readonly botId: string
  /** Derived cross-platform conversation scene (`direct` | `group` | `channel` | `thread` | `live` | `webui`). */
  readonly scene: string
  readonly channelId: string
  readonly guildId?: string
  readonly threadId?: string
  readonly isDirect: boolean
  readonly messageId: string
  readonly userId: UserId | null
  readonly platformUid: string
  readonly isSelf: boolean
  readonly isBot: boolean
  readonly observeOnly: boolean
  readonly isMentionedSelf: boolean
  readonly echoHop: number
  readonly rawEvent: InboundMessageEvent
  readonly elements: readonly Element[]
  readonly text: string
  readonly strippedText: string
  readonly locale: string
  readonly signal: AbortSignal
  readonly state = new Map<string, unknown>()

  #isDisposed = false
  readonly #isStrictDisposedGuard: boolean
  readonly #sendViaRuntime: CreateInboundSessionInput['sendViaRuntime']
  readonly #renderLocalized: CreateInboundSessionInput['renderLocalized']
  readonly #waitForPrompt: CreateInboundSessionInput['waitForPrompt']
  readonly #onDisposedAccessWarn: CreateInboundSessionInput['onDisposedAccessWarn']

  /**
   * Construct a transient {@link InboundSessionImpl} for one inbound message dispatch.
   *
   * @param input - Normalized event projection, identity, and runtime delegates.
   */
  constructor(input: CreateInboundSessionInput) {
    this.sessionId = input.sessionId
    this.traceId = input.traceId
    this.timestamp = input.timestamp
    this.target = Object.freeze({ ...input.target })
    this.principal = input.principal
    this.platform = input.target.platform
    this.botId = input.target.botId
    this.channelId = input.target.channelId
    this.guildId = input.target.guildId ?? undefined
    this.threadId = input.target.threadId ?? undefined
    this.isDirect = input.target.isDirect
    this.scene = deriveFilterScene({
      platform: this.platform,
      isDirect: this.isDirect,
      guildId: this.guildId,
      channelId: this.channelId,
      threadId: this.threadId,
    })
    this.messageId = input.rawEvent.message.id
    this.userId = input.principal.userId
    this.platformUid = input.principal.platformUid
    this.isSelf = input.rawEvent.author.isSelf
    this.isBot = input.rawEvent.author.user.isBot
    this.observeOnly = input.observeOnly
    this.isMentionedSelf = input.isMentionedSelf
    this.echoHop = input.echoHop
    this.rawEvent = input.rawEvent
    this.elements = input.rawEvent.message.elements
    this.text = input.rawEvent.message.text
    this.strippedText = input.strippedText
    this.locale = input.locale
    this.signal = input.signal
    this.#isStrictDisposedGuard = input.isStrictDisposedGuard
    this.#sendViaRuntime = input.sendViaRuntime
    this.#renderLocalized = input.renderLocalized
    this.#waitForPrompt = input.waitForPrompt
    this.#onDisposedAccessWarn = input.onDisposedAccessWarn
  }

  /** @inheritdoc */
  get disposed(): boolean {
    return this.#isDisposed
  }

  /**
   * Transition this transient session into its terminal `disposed` state once
   * the inbound middleware pipeline finishes.
   */
  markDisposed(): void {
    this.#isDisposed = true
  }

  /** @inheritdoc */
  [Context.filter](targetCtx: Context): boolean {
    return matchesContextFailClosed(targetCtx, this)
  }

  /** @inheritdoc */
  async send(content: Fragment, options?: SendOptions): Promise<RuntimeSendOutcome> {
    this.#guardDisposedAccess('send', false)
    return this.#dispatchSend(content, options)
  }

  /** @inheritdoc */
  async reply(
    content: Fragment,
    options?: Omit<SendOptions, 'quoteMessageId'>,
  ): Promise<RuntimeSendOutcome> {
    this.#guardDisposedAccess('reply', false)
    return this.#dispatchSend(content, { ...options, quoteMessageId: this.messageId })
  }

  async #dispatchSend(content: Fragment, options?: SendOptions): Promise<RuntimeSendOutcome> {
    const nextEchoHop = options?.echoHop ?? this.echoHop + 1
    return this.#sendViaRuntime(this.target, content, {
      ...options,
      traceId: options?.traceId ?? this.traceId,
      sessionId: options?.sessionId ?? this.sessionId,
      echoHop: nextEchoHop,
      signal: options?.signal ?? this.signal,
    })
  }

  /** @inheritdoc */
  t(key: string, params?: Readonly<Record<string, unknown>>): readonly Element[] {
    return this.#renderLocalized(key, params, this.locale)
  }

  /** @inheritdoc */
  async prompt(options?: PromptOptions): Promise<string | null> {
    this.#guardDisposedAccess('prompt', true)
    return this.#waitForPrompt(this, options)
  }

  #guardDisposedAccess(method: string, isAlwaysFatal: boolean): void {
    if (!this.#isDisposed) return
    if (isAlwaysFatal || this.#isStrictDisposedGuard) {
      throw createSessionDisposedError(method, this.sessionId)
    }
    this.#onDisposedAccessWarn(method, this.sessionId)
  }
}
