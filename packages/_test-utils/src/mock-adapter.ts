/**
 * Deterministic in-memory {@link Adapter} and {@link Bot} test double (`MockAdapter` /
 * `MockBot`) supporting inbound message/interaction injection, full outbound capture,
 * customizable {@link BotCapabilities}, and send delay / failure simulation.
 */

import { randomUUID } from 'node:crypto'
import type { Awaitable, Context, Disposable } from '@elysia-ai/kernel'
import {
  Adapter,
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  ChannelType,
  type Element,
  type Fragment,
  h,
  type InboundMessageEvent,
  type InteractionEvent,
  InteractionKind,
  LoginStatus,
  MessageEncoder,
  type MessageQuoteRef,
  type ProtocolService,
  type SendOptions,
  type User,
} from '@elysia-ai/protocol'

const DEFAULT_MOCK_PLATFORM = 'mock'
const DEFAULT_MOCK_BOT_ID = 'mock-bot-1'
const DEFAULT_MOCK_BOT_NAME = 'ElysiaMockBot'
const PROTOCOL_SERVICE_KEY = 'protocol' as const
const PROTOCOL_MESSAGE_EVENT = 'protocol/message' as const
const PROTOCOL_INTERACTION_EVENT = 'protocol/interaction' as const
const ABORT_EVENT_NAME = 'abort' as const
const DEFAULT_ECHO_HOP = 1
const DEFAULT_MAX_TEXT_LENGTH = 4_000
const DEFAULT_SAFE_CHUNK_LENGTH = 3_500
const DEFAULT_RECOMMENDED_RATE_PER_SEC = 5
const DEFAULT_WAIT_SENT_TIMEOUT_MS = 5_000
const SENT_MESSAGE_ID_PREFIX = 'mock-sent-'
const INJECTED_MESSAGE_ID_PREFIX = 'mock-in-'
const INJECTED_INTERACTION_ID_PREFIX = 'mock-int-'
const DEFAULT_FAILURE_COUNT = 1

/**
 * Default {@link BotCapabilities} advertised by {@link MockBot} (non-editable IM profile
 * matching OneBot-style platforms; override any field via {@link MockBotOptions.capabilities}).
 */
export const DEFAULT_MOCK_BOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: DEFAULT_MAX_TEXT_LENGTH,
  safeChunkLength: DEFAULT_SAFE_CHUNK_LENGTH,
  recommendedRatePerSec: DEFAULT_RECOMMENDED_RATE_PER_SEC,
})

/**
 * Captured outbound message flushed through {@link MockBot}'s 6-stage {@link MessageEncoder}.
 */
export interface MockSentMessage {
  /** Synthetic platform message identifier assigned on flush. */
  readonly messageId: string
  /** Destination {@link ChannelTarget}. */
  readonly target: ChannelTarget
  /** Final degraded and `runtime/before-send`-rewritten AST elements. */
  readonly elements: readonly Element[]
  /** Plain-text projection (`h.toPlainText(elements)`). */
  readonly text: string
  /** Effective anti-echo hop counter recorded for this send. */
  readonly echoHop: number
  /** Optional distributed trace ID copied from {@link SendOptions.traceId}. */
  readonly traceId?: string
  /** Optional originating inbound session ID copied from {@link SendOptions.sessionId}. */
  readonly sessionId?: string
  /** Optional quoted message ID copied from {@link SendOptions.quoteMessageId}. */
  readonly quoteMessageId?: string
  /** UTC epoch milliseconds when the chunk was captured. */
  readonly timestamp: number
}

/**
 * Captured in-place message edit performed via {@link MockBot.editMessage}.
 */
export interface MockEditedMessage {
  /** Platform message identifier that was edited. */
  readonly messageId: string
  /** Target channel of the edited message. */
  readonly target: ChannelTarget
  /** Normalized replacement AST elements. */
  readonly elements: readonly Element[]
  /** Plain-text projection of the edited message. */
  readonly text: string
  /** UTC epoch milliseconds when the edit completed. */
  readonly timestamp: number
}

/**
 * Captured message deletion performed via {@link MockBot.deleteMessage}.
 */
export interface MockDeletedMessage {
  /** Platform message identifier that was deleted. */
  readonly messageId: string
  /** Target channel of the deleted message. */
  readonly target: ChannelTarget
  /** UTC epoch milliseconds when the deletion completed. */
  readonly timestamp: number
}

/**
 * Custom interceptor invoked before each {@link MockBot} chunk flush, allowing tests to
 * inject dynamic errors, delays, or synchronization barriers.
 */
export type MockSendInterceptor = (
  target: ChannelTarget,
  elements: readonly Element[],
  options: SendOptions,
) => Awaitable<void>

/**
 * Input payload for {@link MockBot.injectMessage} and {@link MockBot.buildMessageEvent}.
 */
export interface InjectMessageInput {
  /** Destination channel or DM conversation ID. */
  readonly channelId: string
  /** Optional guild / group identifier (`undefined` implies a direct message unless overridden). */
  readonly guildId?: string
  /** Optional sub-thread or topic identifier. */
  readonly threadId?: string
  /** Explicit direct-chat flag; defaults to `guildId === undefined`. */
  readonly isDirect?: boolean
  /** Rich-message {@link Fragment} normalized into `elements` and plain `text`. */
  readonly content: Fragment
  /** Sender platform user identifier. */
  readonly userId: string
  /** Optional sender username / handle. */
  readonly userName?: string
  /** Optional sender display nickname. */
  readonly userNick?: string
  /** Whether the sender account is a bot (`user.isBot`); defaults to `false`. */
  readonly isBot?: boolean
  /**
   * Explicit self-authorship override (`author.isSelf`).
   * Defaults strictly to `String(userId) === String(bot.botId)`.
   */
  readonly isSelf?: boolean
  /** Optional guild role IDs assigned to the sender. */
  readonly roles?: readonly string[]
  /** Optional explicit platform message ID (auto-generated when omitted). */
  readonly messageId?: string
  /** Optional explicit protocol event ID (auto-generated UUID when omitted). */
  readonly eventId?: string
  /** Optional quoted message reference. */
  readonly quote?: MessageQuoteRef
  /** Optional anonymous sender flag (skips persistent identity creation downstream). */
  readonly isAnonymous?: boolean
  /** Optional UTC epoch timestamp in milliseconds (defaults to `Date.now()`). */
  readonly timestamp?: number
  /** Optional platform metadata dictionary attached to `Message.metadata`. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional raw platform event snapshot for diagnostics. */
  readonly raw?: unknown
}

/**
 * Input payload for {@link MockBot.injectInteraction}.
 */
export interface InjectInteractionInput {
  /** Interaction category (`button`, `command`, or `form`); defaults to `'button'`. */
  readonly kind?: InteractionKind
  /** Button action ID, slash command name, or form identifier. */
  readonly actionId: string
  /** Target channel or DM conversation ID. */
  readonly channelId: string
  /** Optional guild identifier. */
  readonly guildId?: string
  /** Optional sub-thread identifier. */
  readonly threadId?: string
  /** Explicit direct-chat flag; defaults to `guildId === undefined`. */
  readonly isDirect?: boolean
  /** Triggering platform user identifier. */
  readonly userId: string
  /** Optional triggering username. */
  readonly userName?: string
  /** Whether the triggering account is a bot; defaults to `false`. */
  readonly isBot?: boolean
  /** Explicit self-authorship flag; defaults to `String(userId) === String(bot.botId)`. */
  readonly isSelf?: boolean
  /** Optional guild role IDs for the triggering member. */
  readonly roles?: readonly string[]
  /** Optional platform interaction correlation ID. */
  readonly interactionId?: string
  /** Optional one-time interaction reply token. */
  readonly interactionToken?: string
  /** Optional source message ID hosting the interactive component. */
  readonly messageId?: string
  /** Optional explicit protocol event ID. */
  readonly eventId?: string
  /** Optional interactive payload key-value map. */
  readonly values?: Readonly<Record<string, unknown>>
  /** Optional UTC epoch timestamp in milliseconds. */
  readonly timestamp?: number
  /** Optional raw platform payload snapshot. */
  readonly raw?: unknown
}

/**
 * Options controlling {@link MockBot.waitForSentMessage}.
 */
export interface WaitForSentMessageOptions {
  /** Only inspect messages captured at or after this 0-based index (defaults to `0`). */
  readonly fromIndex?: number
  /** Optional filter predicate; resolves on the first matching sent message. */
  readonly predicate?: (message: MockSentMessage) => boolean
  /** Maximum wait timeout in milliseconds (defaults to `5000`). */
  readonly timeoutMs?: number
  /** Optional cancellation signal aborting the wait early. */
  readonly signal?: AbortSignal
}

/**
 * Configuration options accepted by {@link MockBot} and {@link MockAdapter}.
 */
export interface MockBotOptions {
  /** Platform identifier (defaults to `'mock'`). */
  readonly platform?: string
  /** Bot account identifier (defaults to `'mock-bot-1'`). */
  readonly botId?: string
  /** Bot profile display name (defaults to `'ElysiaMockBot'`). */
  readonly botName?: string
  /** Partial {@link BotCapabilities} overrides merged onto {@link DEFAULT_MOCK_BOT_CAPABILITIES}. */
  readonly capabilities?: Partial<BotCapabilities>
  /** Optional artificial send latency in milliseconds (defaults to `0`). */
  readonly sendDelayMs?: number
  /** Optional custom interceptor invoked before every outbound flush. */
  readonly sendInterceptor?: MockSendInterceptor
}

/**
 * Options accepted by {@link createMockAdapter}.
 */
export interface CreateMockAdapterOptions extends MockBotOptions {
  /** Automatically register the adapter and bot on `ctx.protocol` when available (defaults to `true`). */
  readonly shouldAutoRegister?: boolean
  /** Transition the mock bot to `ONLINE` immediately on creation (defaults to `true`). */
  readonly shouldStartOnline?: boolean
}

/**
 * Ready-to-use {@link MockAdapter} + {@link MockBot} test fixture supporting `await using`.
 */
export interface MockAdapterFixture extends AsyncDisposable {
  /** Underlying {@link MockAdapter} registered on `ctx.protocol`. */
  readonly adapter: MockAdapter
  /** Underlying {@link MockBot} registered on `ctx.protocol`. */
  readonly bot: MockBot
  /** Live read-only view of all captured outbound messages. */
  readonly sentMessages: readonly MockSentMessage[]
  /** Live read-only view of all captured in-place message edits. */
  readonly editedMessages: readonly MockEditedMessage[]
  /** Live read-only view of all captured message deletions. */
  readonly deletedMessages: readonly MockDeletedMessage[]
  /** Build an immutable {@link InboundMessageEvent} without emitting it. */
  buildMessageEvent(input: InjectMessageInput): InboundMessageEvent
  /** Inject an inbound message event onto `ctx` via `protocol/message`. */
  injectMessage(input: InjectMessageInput): InboundMessageEvent
  /** Inject an interactive callback event onto `ctx` via `protocol/interaction`. */
  injectInteraction(input: InjectInteractionInput): InteractionEvent
  /** Configure artificial send latency in milliseconds. */
  setSendDelayMs(delayMs: number): void
  /** Queue one or more deterministic outbound flush failures. */
  queueSendFailure(error: Error, count?: number): void
  /** Install or clear a custom per-flush interceptor. */
  setSendInterceptor(interceptor: MockSendInterceptor | null): void
  /** Clear all captured outbound, edited, and deleted message records. */
  clearCapturedMessages(): void
  /** Deterministically await a matching outbound sent message without polling. */
  waitForSentMessage(options?: WaitForSentMessageOptions): Promise<MockSentMessage>
  /** Unregister the adapter/bot and transition the bot offline (idempotent). */
  dispose(): Promise<void>
}

interface SentMessageWaiter {
  readonly predicate?: (message: MockSentMessage) => boolean
  readonly resolve: (message: MockSentMessage) => void
}

/**
 * Wait for `delayMs` milliseconds while honoring `signal` cancellation and fake timers.
 *
 * Shared across test doubles inside `@elysia-ai/test-utils` to guarantee zero timer leaks.
 *
 * @param delayMs - Delay duration in milliseconds (`<= 0` resolves immediately).
 * @param signal - Optional cancellation signal aborting the delay immediately.
 */
export function waitAbortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(buildAbortReason(signal, 'Delay aborted'))
  }
  if (delayMs <= 0) return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timerId)
      reject(buildAbortReason(signal, 'Delay aborted'))
    }
    const timerId = setTimeout(() => {
      signal?.removeEventListener(ABORT_EVENT_NAME, onAbort)
      resolve()
    }, delayMs)
    timerId.unref?.()
    signal?.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
  })
}

function buildAbortReason(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error(typeof signal?.reason === 'string' ? signal.reason : fallbackMessage)
  error.name = 'AbortError'
  return error
}

function buildChannelTarget(
  platform: string,
  botId: string,
  input: {
    readonly channelId: string
    readonly guildId?: string
    readonly threadId?: string
    readonly isDirect?: boolean
  },
): ChannelTarget {
  const isDirect = input.isDirect ?? input.guildId === undefined
  const target: {
    platform: string
    botId: string
    channelId: string
    guildId?: string
    threadId?: string
    isDirect: boolean
  } = {
    platform,
    botId,
    channelId: input.channelId,
    isDirect,
  }
  if (!isDirect && input.guildId !== undefined) target.guildId = input.guildId
  if (input.threadId !== undefined) target.threadId = input.threadId
  return Object.freeze(target)
}

function buildAuthorPayload(
  botId: string,
  input: {
    readonly userId: string
    readonly userName?: string
    readonly userNick?: string
    readonly isBot?: boolean
    readonly isSelf?: boolean
    readonly roles?: readonly string[]
    readonly isDirect: boolean
  },
) {
  const user: User = Object.freeze({
    id: input.userId,
    name: input.userName ?? input.userId,
    nick: input.userNick,
    isBot: input.isBot ?? false,
  })
  const isSelf = input.isSelf ?? String(input.userId) === String(botId)
  const member =
    !input.isDirect || input.roles !== undefined
      ? Object.freeze({ user, nick: input.userNick, roles: input.roles })
      : undefined
  return Object.freeze({ user, member, isSelf })
}

class MockMessageEncoder extends MessageEncoder {
  private readonly mockBot: MockBot
  private readonly bufferedElements: Element[] = []

  constructor(bot: MockBot, target: ChannelTarget, options: SendOptions) {
    super(bot, target, options)
    this.mockBot = bot
  }

  protected override async visit(element: Element): Promise<void> {
    this.bufferedElements.push(element)
  }

  protected override async flush(): Promise<void> {
    const flushedElements = Object.freeze([...this.bufferedElements])
    this.bufferedElements.length = 0
    if (flushedElements.length === 0) return
    const messageId = await this.mockBot.recordOutboundFlush(
      this.target,
      flushedElements,
      this.options,
    )
    this.results.push(messageId)
  }
}

/**
 * Controllable in-memory {@link Bot} implementation for L2 integration tests.
 *
 * Captures every flushed chunk after the full 6-stage {@link MessageEncoder} pipeline,
 * simulates configurable latency and transient/permanent send faults, and injects
 * typed `protocol/message` and `protocol/interaction` events.
 */
export class MockBot extends Bot {
  /** Platform identifier matching `ChannelTarget.platform`. */
  readonly platform: string
  /** Bot account identifier matching `ChannelTarget.botId`. */
  readonly botId: string
  /** Frozen capability matrix driving degradation and adaptive streaming. */
  readonly capabilities: BotCapabilities

  private readonly recordedSent: MockSentMessage[] = []
  private readonly recordedEdits: MockEditedMessage[] = []
  private readonly recordedDeletes: MockDeletedMessage[] = []
  private readonly queuedFailures: Error[] = []
  private readonly sentWaiters = new Set<SentMessageWaiter>()
  private sendDelayMs: number
  private sendInterceptor: MockSendInterceptor | null
  private nextSentSeq = 1
  private nextInboundSeq = 1
  private nextInteractionSeq = 1

  /**
   * Construct a {@link MockBot} attached to a Cordis {@link Context}.
   *
   * @param ctx - Owning Cordis context.
   * @param options - Platform ID, bot ID, capability overrides, and fault settings.
   */
  constructor(ctx: Context, options?: MockBotOptions) {
    super(ctx)
    this.platform = options?.platform ?? DEFAULT_MOCK_PLATFORM
    this.botId = options?.botId ?? DEFAULT_MOCK_BOT_ID
    this.capabilities = Object.freeze({
      ...DEFAULT_MOCK_BOT_CAPABILITIES,
      ...options?.capabilities,
    })
    this.sendDelayMs = options?.sendDelayMs ?? 0
    this.sendInterceptor = options?.sendInterceptor ?? null
    this.setUser(
      Object.freeze({
        id: this.botId,
        name: options?.botName ?? DEFAULT_MOCK_BOT_NAME,
        isBot: true,
      }),
    )
  }

  /** Live read-only array of outbound messages captured after encoder flush. */
  get sentMessages(): readonly MockSentMessage[] {
    return this.recordedSent
  }

  /** Live read-only array of in-place message edits captured via {@link editMessage}. */
  get editedMessages(): readonly MockEditedMessage[] {
    return this.recordedEdits
  }

  /** Live read-only array of message deletions captured via {@link deleteMessage}. */
  get deletedMessages(): readonly MockDeletedMessage[] {
    return this.recordedDeletes
  }

  /**
   * Instantiate a {@link MockMessageEncoder} recording flushed chunks on this bot.
   *
   * @param target - Validated destination {@link ChannelTarget}.
   * @param options - Optional delivery, tracing, quote, and filter context options.
   * @returns Concrete {@link MessageEncoder} bound to this mock bot.
   */
  override createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new MockMessageEncoder(this, target, options)
  }

  /**
   * Simulate in-place message editing when `capabilities.streamingEdit` is enabled;
   * otherwise throws `PROTO_UNSUPPORTED_CAPABILITY` (501).
   *
   * @param target - Target channel containing the message.
   * @param messageId - Platform message identifier to update.
   * @param content - Replacement {@link Fragment}.
   * @param options - Optional cancellation signal.
   */
  override async editMessage(
    target: ChannelTarget,
    messageId: string,
    content: Fragment,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    if (!this.capabilities.streamingEdit) {
      throw this.unsupported('message.update')
    }
    await waitAbortableDelay(this.sendDelayMs, options?.signal)
    const elements = Object.freeze([...h.normalize(content)])
    this.recordedEdits.push(
      Object.freeze({
        messageId,
        target,
        elements,
        text: h.toPlainText(elements),
        timestamp: Date.now(),
      }),
    )
  }

  /**
   * Simulate deleting a previously sent message and capture the deletion receipt.
   *
   * @param target - Target channel containing the message.
   * @param messageId - Platform message identifier to delete.
   * @param options - Optional cancellation signal.
   */
  override async deleteMessage(
    target: ChannelTarget,
    messageId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    await waitAbortableDelay(this.sendDelayMs, options?.signal)
    this.recordedDeletes.push(
      Object.freeze({
        messageId,
        target,
        timestamp: Date.now(),
      }),
    )
  }

  /**
   * Configure artificial outbound send delay in milliseconds for latency/abort testing.
   *
   * @param delayMs - Non-negative delay in milliseconds (`0` disables artificial delay).
   */
  setSendDelayMs(delayMs: number): void {
    this.sendDelayMs = Math.max(0, delayMs)
  }

  /**
   * Enqueue `count` deterministic outbound send failures thrown by subsequent flushes.
   *
   * @param error - Error instance thrown during flush.
   * @param count - Number of consecutive flushes that will throw `error` (defaults to `1`).
   */
  queueSendFailure(error: Error, count: number = DEFAULT_FAILURE_COUNT): void {
    for (let idx = 0; idx < count; idx += 1) {
      this.queuedFailures.push(error)
    }
  }

  /**
   * Set or clear a custom interceptor invoked right before each outbound flush.
   *
   * @param interceptor - Interceptor callback, or `null` to remove it.
   */
  setSendInterceptor(interceptor: MockSendInterceptor | null): void {
    this.sendInterceptor = interceptor
  }

  /** Clear all captured sent, edited, and deleted message histories. */
  clearCapturedMessages(): void {
    this.recordedSent.length = 0
    this.recordedEdits.length = 0
    this.recordedDeletes.length = 0
  }

  /**
   * Construct an immutable {@link InboundMessageEvent} without emitting it on `ctx`.
   *
   * @param input - Sender, target channel, and rich-message fragment details.
   * @returns Normalized immutable {@link InboundMessageEvent}.
   */
  buildMessageEvent(input: InjectMessageInput): InboundMessageEvent {
    const target = buildChannelTarget(this.platform, this.botId, input)
    const elements = Object.freeze([...h.normalize(input.content)])
    const text = h.toPlainText(elements)
    const timestamp = input.timestamp ?? Date.now()
    const messageId =
      input.messageId ?? `${INJECTED_MESSAGE_ID_PREFIX}${String(this.nextInboundSeq++)}`
    const author = buildAuthorPayload(this.botId, {
      userId: input.userId,
      userName: input.userName,
      userNick: input.userNick,
      isBot: input.isBot,
      isSelf: input.isSelf,
      roles: input.roles,
      isDirect: target.isDirect,
    })

    return Object.freeze({
      eventId: input.eventId ?? randomUUID(),
      type: 'message' as const,
      platform: this.platform,
      botId: this.botId,
      timestamp,
      target,
      author,
      isAnonymous: input.isAnonymous,
      raw: input.raw,
      message: Object.freeze({
        id: messageId,
        elements,
        text,
        channel: Object.freeze({
          id: target.channelId,
          type: target.isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
          guildId: target.guildId,
        }),
        guild: target.guildId !== undefined ? Object.freeze({ id: target.guildId }) : undefined,
        author,
        quote: input.quote,
        createdAt: timestamp,
        metadata: input.metadata,
      }),
    })
  }

  /**
   * Build and emit a normalized `protocol/message` event on the owning {@link Context}.
   *
   * @param input - Sender, channel, and content specification.
   * @returns The emitted {@link InboundMessageEvent}.
   */
  injectMessage(input: InjectMessageInput): InboundMessageEvent {
    const event = this.buildMessageEvent(input)
    this.ctx.emit(PROTOCOL_MESSAGE_EVENT, event)
    return event
  }

  /**
   * Build and emit a normalized `protocol/interaction` event on the owning {@link Context}.
   *
   * @param input - Interaction kind, action ID, channel, sender, and optional form values.
   * @returns The emitted {@link InteractionEvent}.
   */
  injectInteraction(input: InjectInteractionInput): InteractionEvent {
    const target = buildChannelTarget(this.platform, this.botId, input)
    const author = buildAuthorPayload(this.botId, {
      userId: input.userId,
      userName: input.userName,
      isBot: input.isBot,
      isSelf: input.isSelf,
      roles: input.roles,
      isDirect: target.isDirect,
    })
    const event: InteractionEvent = Object.freeze({
      eventId: input.eventId ?? randomUUID(),
      type: 'interaction' as const,
      kind: input.kind ?? InteractionKind.BUTTON,
      platform: this.platform,
      botId: this.botId,
      timestamp: input.timestamp ?? Date.now(),
      interactionId:
        input.interactionId ??
        `${INJECTED_INTERACTION_ID_PREFIX}${String(this.nextInteractionSeq++)}`,
      interactionToken: input.interactionToken,
      target,
      author,
      actionId: input.actionId,
      messageId: input.messageId,
      values: input.values,
      raw: input.raw,
    })
    this.ctx.emit(PROTOCOL_INTERACTION_EVENT, event)
    return event
  }

  /**
   * Deterministically wait for a captured outbound message matching `options.predicate`
   * without polling or bare `setTimeout` sleeps.
   *
   * @param options - Optional starting index, filter predicate, timeout, and abort signal.
   * @returns Promise resolving with the first matching {@link MockSentMessage}.
   */
  waitForSentMessage(options?: WaitForSentMessageOptions): Promise<MockSentMessage> {
    const fromIndex = options?.fromIndex ?? 0
    for (const existing of this.recordedSent.slice(fromIndex)) {
      if (options?.predicate === undefined || options.predicate(existing)) {
        return Promise.resolve(existing)
      }
    }

    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(buildAbortReason(signal, 'Aborted waiting for sent message'))
    }
    return this.awaitNextSentMessage(options)
  }

  private awaitNextSentMessage(options?: WaitForSentMessageOptions): Promise<MockSentMessage> {
    const signal = options?.signal
    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_SENT_TIMEOUT_MS
    return new Promise<MockSentMessage>((resolve, reject) => {
      let isSettled = false
      let timerId: ReturnType<typeof setTimeout> | undefined

      const settle = (finish: () => void): void => {
        if (isSettled) return
        isSettled = true
        if (timerId !== undefined) clearTimeout(timerId)
        signal?.removeEventListener(ABORT_EVENT_NAME, onAbort)
        this.sentWaiters.delete(waiter)
        finish()
      }

      const waiter: SentMessageWaiter = {
        predicate: options?.predicate,
        resolve: (message) => settle(() => resolve(message)),
      }
      const onAbort = (): void => {
        settle(() => reject(buildAbortReason(signal, 'Aborted waiting for sent message')))
      }

      this.sentWaiters.add(waiter)
      signal?.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
      timerId = setTimeout(() => {
        settle(() =>
          reject(new Error(`Timed out after ${String(timeoutMs)}ms waiting for mock sent message`)),
        )
      }, timeoutMs)
      timerId.unref?.()
    })
  }

  /**
   * Internal flush hook invoked by {@link MockMessageEncoder} to apply delay, fault
   * injection, capture, and waiter notification.
   */
  async recordOutboundFlush(
    target: ChannelTarget,
    elements: readonly Element[],
    options: SendOptions,
  ): Promise<string> {
    options.signal?.throwIfAborted()
    await waitAbortableDelay(this.sendDelayMs, options.signal)
    if (this.sendInterceptor !== null) {
      await this.sendInterceptor(target, elements, options)
    }
    const queuedError = this.queuedFailures.shift()
    if (queuedError !== undefined) {
      throw queuedError
    }

    const messageId = `${SENT_MESSAGE_ID_PREFIX}${String(this.nextSentSeq++)}`
    const captured: MockSentMessage = Object.freeze({
      messageId,
      target,
      elements,
      text: h.toPlainText(elements),
      echoHop: options.echoHop ?? DEFAULT_ECHO_HOP,
      traceId: options.traceId,
      sessionId: options.sessionId,
      quoteMessageId: options.quoteMessageId,
      timestamp: Date.now(),
    })
    this.recordedSent.push(captured)
    this.notifySentWaiters(captured)
    return messageId
  }

  private notifySentWaiters(message: MockSentMessage): void {
    for (const waiter of [...this.sentWaiters]) {
      if (waiter.predicate === undefined || waiter.predicate(message)) {
        waiter.resolve(message)
      }
    }
  }
}

/**
 * Controllable in-memory {@link Adapter} wrapping a {@link MockBot} for L2 integration tests.
 */
export class MockAdapter extends Adapter {
  /** Platform identifier matching {@link MockBot.platform}. */
  readonly platform: string
  /** Managed {@link MockBot} account instance. */
  readonly bot: MockBot

  private detachAbortListener: (() => void) | null = null

  /**
   * Construct a {@link MockAdapter} owning a single {@link MockBot}.
   *
   * @param ctx - Owning Cordis context.
   * @param options - Optional bot identity, capabilities, and fault overrides.
   */
  constructor(ctx: Context, options?: MockBotOptions) {
    super(ctx)
    this.bot = new MockBot(ctx, options)
    this.platform = this.bot.platform
    this.bots.add(this.bot)
  }

  /** Transition the managed {@link MockBot} to `ONLINE` until `signal` aborts or `stop()` runs. */
  override async start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    this.unbindAbortListener()
    const onAbort = (): void => {
      void this.stop()
    }
    signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
    this.detachAbortListener = () => {
      signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
    }
    this.bot.setStatus(LoginStatus.ONLINE)
  }

  /** Cleanly detach abort listeners and transition the managed {@link MockBot} to `OFFLINE`. */
  override async stop(): Promise<void> {
    this.unbindAbortListener()
    this.bot.setStatus(LoginStatus.OFFLINE)
  }

  private unbindAbortListener(): void {
    this.detachAbortListener?.()
    this.detachAbortListener = null
  }
}

function buildMockAdapterFixture(
  adapter: MockAdapter,
  dispose: () => Promise<void>,
): MockAdapterFixture {
  const { bot } = adapter
  return Object.freeze<MockAdapterFixture>({
    adapter,
    bot,
    get sentMessages(): readonly MockSentMessage[] {
      return bot.sentMessages
    },
    get editedMessages(): readonly MockEditedMessage[] {
      return bot.editedMessages
    },
    get deletedMessages(): readonly MockDeletedMessage[] {
      return bot.deletedMessages
    },
    buildMessageEvent: (input) => bot.buildMessageEvent(input),
    injectMessage: (input) => bot.injectMessage(input),
    injectInteraction: (input) => bot.injectInteraction(input),
    setSendDelayMs: (delayMs) => bot.setSendDelayMs(delayMs),
    queueSendFailure: (error, count) => bot.queueSendFailure(error, count),
    setSendInterceptor: (interceptor) => bot.setSendInterceptor(interceptor),
    clearCapturedMessages: () => bot.clearCapturedMessages(),
    waitForSentMessage: (waitOptions) => bot.waitForSentMessage(waitOptions),
    dispose,
    async [Symbol.asyncDispose](): Promise<void> {
      await dispose()
    },
  })
}

/**
 * Create a controllable {@link MockAdapterFixture}, optionally auto-registering both
 * adapter and bot on `ctx.protocol` and bringing the bot immediately `ONLINE`.
 *
 * @param ctx - Active Cordis {@link Context} (with `ctx.protocol` mounted for auto-registration).
 * @param options - Optional platform, bot ID, capability overrides, and lifecycle flags.
 * @returns Frozen {@link MockAdapterFixture} supporting `await using`.
 */
export function createMockAdapter(
  ctx: Context,
  options?: CreateMockAdapterOptions,
): MockAdapterFixture {
  const adapter = new MockAdapter(ctx, options)
  const { bot } = adapter
  const disposers: Disposable[] = []

  if (options?.shouldAutoRegister !== false) {
    const protocol = ctx.get(PROTOCOL_SERVICE_KEY, true) as ProtocolService | undefined
    if (protocol !== undefined) {
      disposers.push(protocol.registerAdapter(adapter))
      disposers.push(protocol.registerBot(bot))
    }
  }
  if (options?.shouldStartOnline !== false) {
    bot.setStatus(LoginStatus.ONLINE)
  }

  let isDisposed = false
  const dispose = async (): Promise<void> => {
    if (isDisposed) return
    isDisposed = true
    for (const release of disposers.splice(0).reverse()) {
      release()
    }
    await adapter.stop()
  }

  return buildMockAdapterFixture(adapter, dispose)
}
