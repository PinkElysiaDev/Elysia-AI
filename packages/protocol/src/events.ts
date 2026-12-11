/**
 * Authoritative protocol-layer event payload contracts (7 inbound/lifecycle events),
 * outbound send DTOs, and `@elysia-ai/kernel` `Events` interface augmentations.
 */

import type { CancellableOptions, Context } from '@elysia-ai/kernel'
import type { Bot } from './adapter.ts'
import type { DegradedButtonAction, Element } from './elements.ts'
import type { ChannelTarget } from './target.ts'
import type {
  Guild,
  GuildMember,
  Login,
  LoginStatus,
  Message,
  MessageAuthor,
  User,
} from './universal.ts'

/**
 * Exact string names of all 7 authoritative protocol-layer events.
 *
 * Cordis v4 forbids wildcard subscriptions; infrastructure listeners iterating over
 * all protocol events should iterate this tuple and subscribe explicitly.
 */
export const PROTOCOL_EVENT_NAMES = [
  'protocol/message',
  'protocol/message-updated',
  'protocol/message-deleted',
  'protocol/interaction',
  'protocol/bot-status',
  'protocol/guild-member-changed',
  'protocol/request',
] as const

/** Union of all 7 authoritative protocol-layer event name literals. */
export type ProtocolEventName = (typeof PROTOCOL_EVENT_NAMES)[number]

/**
 * Common metadata header shared by all 7 protocol-layer event payloads.
 */
export interface ProtocolEventBase {
  /** Monotonic or UUID event identifier supporting idempotency and Satori replay. */
  readonly eventId: string
  /** Originating platform identifier. */
  readonly platform: string
  /** Receiving bot account identifier. */
  readonly botId: string
  /** UTC epoch milliseconds when the event was produced. */
  readonly timestamp: number
  /** Optional raw platform payload snapshot for diagnostics only. */
  readonly raw?: unknown
}

/**
 * Payload for `protocol/message` emitted on every inbound chat message.
 *
 * Pure immutable DTO without `[Context.filter]`; consumed by `@elysia-ai/runtime`,
 * protocol auditors, and Satori federation servers.
 */
export interface InboundMessageEvent extends ProtocolEventBase {
  readonly type: 'message'
  readonly target: ChannelTarget
  readonly message: Message
  readonly author: MessageAuthor
  /** When `true`, downstream identity and memory modules skip persistent user creation. */
  readonly isAnonymous?: boolean
}

/**
 * Payload for `protocol/message-updated` emitted when an existing message is edited.
 */
export interface MessageUpdatedEvent extends ProtocolEventBase {
  readonly type: 'message-updated'
  readonly target: ChannelTarget
  readonly message: Message
}

/**
 * Payload for `protocol/message-deleted` emitted when a message is recalled or deleted.
 */
export interface MessageDeletedEvent extends ProtocolEventBase {
  readonly type: 'message-deleted'
  readonly target: ChannelTarget
  readonly messageId: string
  readonly operatorId?: string
}

/**
 * Supported interactive callback categories in {@link InteractionEvent}.
 */
export const InteractionKind = {
  BUTTON: 'button',
  COMMAND: 'command',
  FORM: 'form',
} as const

/** Union of all valid {@link InteractionKind} string values. */
export type InteractionKind = (typeof InteractionKind)[keyof typeof InteractionKind]

/**
 * Payload for `protocol/interaction` emitted on button clicks, slash commands, or form submits.
 */
export interface InteractionEvent extends ProtocolEventBase {
  readonly type: 'interaction'
  readonly kind: InteractionKind
  /** Platform-issued interaction correlation identifier. */
  readonly interactionId: string
  /** Optional one-time platform token required by `interaction.reply`. */
  readonly interactionToken?: string
  readonly target: ChannelTarget
  readonly author: MessageAuthor
  /** Button action ID, slash command name, or form identifier. */
  readonly actionId: string
  readonly messageId?: string
  readonly values?: Readonly<Record<string, unknown>>
}

/**
 * Payload for `protocol/bot-status` emitted whenever a registered bot changes {@link LoginStatus}.
 */
export interface BotStatusEvent extends ProtocolEventBase {
  readonly type: 'bot-status'
  readonly previousStatus: LoginStatus
  readonly status: LoginStatus
  readonly login: Login
  readonly reason?: string
}

/**
 * Membership transition actions reported in {@link GuildMemberChangedEvent}.
 */
export const GuildMemberChangeAction = {
  ADDED: 'added',
  REMOVED: 'removed',
  UPDATED: 'updated',
} as const

/** Union of all valid {@link GuildMemberChangeAction} values. */
export type GuildMemberChangeAction =
  (typeof GuildMemberChangeAction)[keyof typeof GuildMemberChangeAction]

/**
 * Payload for `protocol/guild-member-changed` emitted when guild membership changes.
 */
export interface GuildMemberChangedEvent extends ProtocolEventBase {
  readonly type: 'guild-member-changed'
  readonly action: GuildMemberChangeAction
  readonly guild: Guild
  readonly member: GuildMember
  readonly user: User
  readonly operatorId?: string
  readonly reason?: string
}

/**
 * Categories of incoming approval requests reported in {@link RequestEvent}.
 */
export const ProtocolRequestKind = {
  FRIEND: 'friend',
  GUILD_INVITE: 'guild-invite',
  GUILD_MEMBER_JOIN: 'guild-member-join',
} as const

/** Union of all valid {@link ProtocolRequestKind} values. */
export type ProtocolRequestKind = (typeof ProtocolRequestKind)[keyof typeof ProtocolRequestKind]

/**
 * Payload for `protocol/request` emitted on friend requests, guild invites, or join requests.
 */
export interface RequestEvent extends ProtocolEventBase {
  readonly type: 'request'
  readonly kind: ProtocolRequestKind
  /** Platform request identifier passed to approval methods. */
  readonly requestId: string
  readonly user: User
  readonly guild?: Guild
  readonly comment?: string
}

/**
 * Optional outbound scope-filter `thisArg` passed into `runtime/before-send` and
 * `runtime/after-send` dispatches.
 *
 * When invoked via `@elysia-ai/runtime`, L2 passes an object implementing
 * `[Context.filter]` so scoped plugins receive outbound hooks only for matching targets.
 */
export interface OutboundFilterContext {
  readonly [Context.filter]?: (ctx: Context) => boolean
}

/**
 * Outbound delivery options accepted by `ctx.protocol.send()` and `Bot.sendMessage()`.
 */
export interface SendOptions extends CancellableOptions {
  /** Optional distributed trace correlation ID. */
  readonly traceId?: string
  /** Optional originating inbound session ID. */
  readonly sessionId?: string
  /** Anti-echo hop counter (defaults to `1` for direct replies). */
  readonly echoHop?: number
  /** Optional message ID to quote / reply to when sending. */
  readonly quoteMessageId?: string
  /** When `true`, skips capability-based markdown/button degradation (debug use only). */
  readonly skipDegrade?: boolean
  /**
   * Optional scope-filter context forwarded as `thisArg` to `runtime/before-send`
   * and `runtime/after-send` inside {@link MessageEncoder.send}.
   */
  readonly filterContext?: OutboundFilterContext
}

/**
 * Mutable outbound payload context threaded through `runtime/before-send` waterfall interceptors.
 */
export interface OutboundSendContext {
  /** Validated delivery target. */
  readonly target: ChannelTarget
  /** Target platform bot instance executing the delivery. */
  readonly bot: Bot
  /** Mutable element list that `runtime/before-send` interceptors may rewrite before encoding. */
  elements: Element[]
  /** Outbound options supplied by the caller. */
  readonly options: SendOptions
  /** Optional trace correlation identifier copied from `options.traceId`. */
  readonly traceId?: string
  /** Effective anti-echo hop counter for this outbound dispatch. */
  readonly echoHop: number
}

/**
 * Outcome returned by the `runtime/before-send` waterfall chain.
 */
export interface SendOutcome {
  /** `true` when sending was short-circuited by empty content or an interceptor. */
  readonly cancelled: boolean
  /** Optional human- or machine-readable cancellation reason. */
  readonly reason?: string
  /** Platform message IDs sent across all flushed chunks (may be omitted on cancellation). */
  readonly messageIds?: readonly string[]
}

/**
 * Immutable delivery receipt broadcast via `runtime/after-send` once at least one chunk succeeds.
 */
export interface OutboundSentRecord {
  /** Validated delivery target. */
  readonly target: ChannelTarget
  /** Platform message IDs emitted for this send operation. */
  readonly messageIds: readonly string[]
  /** Final element list sent after `runtime/before-send` rewrites. */
  readonly elements: readonly Element[]
  /** Effective anti-echo hop counter registered by Runtime anti-echo guards. */
  readonly echoHop: number
  /** Optional distributed trace ID. */
  readonly traceId?: string
  /** Optional originating inbound session ID. */
  readonly sessionId?: string
  /** Optional degraded `/act <index>` button action mappings emitted on non-button platforms. */
  readonly degradedActions?: readonly DegradedButtonAction[]
  /** UTC epoch milliseconds when delivery completed. */
  readonly timestamp: number
}

/**
 * Final delivery summary returned by `MessageEncoder.send()`, `Bot.sendMessage()`,
 * and `ProtocolService.send()`.
 */
export interface SendResult {
  /** Platform message IDs produced across all successfully flushed chunks. */
  readonly messageIds: readonly string[]
  /** Whether delivery was cancelled prior to flushing. */
  readonly cancelled: boolean
  /** Optional cancellation reason when `cancelled` is `true`. */
  readonly cancelReason?: string
  /** Number of outbound message chunks sent (`messageIds.length`). */
  readonly chunksSent: number
}

declare module '@elysia-ai/kernel' {
  interface Events {
    /** Raw inbound chat message event emitted by platform adapters (unfiltered). */
    'protocol/message'(event: InboundMessageEvent): void
    /** Message edit notification emitted by platform adapters. */
    'protocol/message-updated'(event: MessageUpdatedEvent): void
    /** Message recall or deletion notification emitted by platform adapters. */
    'protocol/message-deleted'(event: MessageDeletedEvent): void
    /** Interactive button, slash command, or form submission callback event. */
    'protocol/interaction'(event: InteractionEvent): void
    /** Bot lifecycle connection status change notification. */
    'protocol/bot-status'(event: BotStatusEvent): void
    /** Guild member join, leave, or profile update notification. */
    'protocol/guild-member-changed'(event: GuildMemberChangedEvent): void
    /** Friend request, guild invite, or guild join approval request event. */
    'protocol/request'(event: RequestEvent): void
    /**
     * Outbound waterfall hook dispatched solely by `MessageEncoder.send()`.
     *
     * Interceptors may rewrite `sendCtx.elements`, wrap `await next()`, or short-circuit
     * by returning `{ cancelled: true, reason }` without invoking `next()`.
     */
    'runtime/before-send'(
      this: OutboundFilterContext,
      sendCtx: OutboundSendContext,
      next: () => Promise<SendOutcome>,
    ): Promise<SendOutcome>
    /**
     * Outbound completion event broadcast solely by `MessageEncoder.send()` once at least
     * one message chunk has been delivered.
     */
    'runtime/after-send'(this: OutboundFilterContext, record: OutboundSentRecord): void
  }
}
