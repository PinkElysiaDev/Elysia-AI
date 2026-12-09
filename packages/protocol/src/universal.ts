/**
 * Universal platform-agnostic protocol entities, limits, and structured error helpers
 * owned by `@elysia-ai/protocol`.
 */

import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { Element } from './elements.ts'
import type { ProtocolMethodName } from './methods.ts'

const KIBIBYTE = 1024
const MEBIBYTE = KIBIBYTE * KIBIBYTE

/**
 * Authoritative machine-readable error codes owned by `@elysia-ai/protocol`.
 */
export const ProtocolErrorCode = {
  INVALID_ELEMENT: 'PROTO_INVALID_ELEMENT',
  INVALID_TARGET: 'PROTO_INVALID_TARGET',
  BOT_OFFLINE: 'PROTO_BOT_OFFLINE',
  BOT_CONFLICT: 'PROTO_BOT_CONFLICT',
  UNSUPPORTED_CAPABILITY: 'PROTO_UNSUPPORTED_CAPABILITY',
  RATE_LIMITED: 'PROTO_RATE_LIMITED',
  UPSTREAM_FAILED: 'PROTO_UPSTREAM_FAILED',
  MEDIA_NOT_FOUND: 'PROTO_MEDIA_NOT_FOUND',
  MEDIA_TOO_LARGE: 'PROTO_MEDIA_TOO_LARGE',
  INVALID_MEDIA_URI: 'PROTO_INVALID_MEDIA_URI',
} as const

/** Union of all canonical {@link ProtocolErrorCode} string values. */
export type ProtocolErrorCode = (typeof ProtocolErrorCode)[keyof typeof ProtocolErrorCode]

/**
 * Safety bounds enforced when normalizing or parsing protocol elements and XML payloads.
 */
export const ProtocolLimits = {
  /** Maximum nesting depth of element trees. */
  MAX_ELEMENT_DEPTH: 32,
  /** Maximum total AST nodes per message or XML document. */
  MAX_ELEMENT_NODES: 2048,
  /** Maximum UTF-8 byte length of a parsed XML string (`1 MiB`). */
  MAX_XML_BYTES: MEBIBYTE,
  /** Maximum UTF-8 character budget for a single plain-text message body (`128 KiB`). */
  MAX_TEXT_LENGTH: 128 * KIBIBYTE,
} as const

/**
 * Standardized cross-platform channel classification (`as const` union replacing TS `enum`).
 */
export const ChannelType = {
  TEXT: 'text',
  DIRECT: 'direct',
  CATEGORY: 'category',
  VOICE: 'voice',
} as const

/** Union of all valid {@link ChannelType} values. */
export type ChannelType = (typeof ChannelType)[keyof typeof ChannelType]

/**
 * Platform-agnostic conversation channel entity.
 */
export interface Channel {
  /** Platform-unique channel identifier. */
  readonly id: string
  /** Standardized channel classification. */
  readonly type: ChannelType
  /** Optional display name of the channel. */
  readonly name?: string
  /** Optional parent category or parent channel ID (e.g. for threads). */
  readonly parentId?: string
  /** Optional owning guild / server ID (`undefined` for direct chats). */
  readonly guildId?: string
  /** Optional channel topic or description. */
  readonly topic?: string
}

/**
 * Platform-agnostic guild / group / server entity.
 */
export interface Guild {
  /** Platform-unique guild identifier. */
  readonly id: string
  /** Optional guild display name. */
  readonly name?: string
  /** Optional guild icon or avatar URL. */
  readonly avatar?: string
  /** Optional approximate member count. */
  readonly memberCount?: number
}

/**
 * Platform-agnostic guild role descriptor.
 */
export interface GuildRole {
  /** Platform-unique role identifier. */
  readonly id: string
  /** Display name of the role. */
  readonly name: string
  /** Optional RGB integer color value. */
  readonly color?: number
  /** Optional hierarchy sort order. */
  readonly position?: number
  /** Optional serialized platform permission bitfield. */
  readonly permissions?: string
  /** Whether members with this role are displayed separately. */
  readonly hoist?: boolean
  /** Whether the role can be mentioned in chat. */
  readonly mentionable?: boolean
}

/**
 * Platform-agnostic chat user profile.
 *
 * `isBot` describes the account type only and must NEVER be confused with
 * {@link MessageAuthor.isSelf}.
 */
export interface User {
  /** Platform-unique user account identifier (always normalized as a string). */
  readonly id: string
  /** Optional username / handle. */
  readonly name?: string
  /** Optional global display nickname. */
  readonly nick?: string
  /** Optional avatar URL. */
  readonly avatar?: string
  /** Whether the account is a bot account (never sufficient alone to detect self-echo). */
  readonly isBot: boolean
}

/**
 * Guild-scoped membership profile augmenting a {@link User}.
 */
export interface GuildMember {
  /** Optional embedded user profile. */
  readonly user?: User
  /** Optional guild-specific nickname override. */
  readonly nick?: string
  /** Optional guild-specific avatar override. */
  readonly avatar?: string
  /** Optional UTC epoch milliseconds when the user joined the guild. */
  readonly joinedAt?: number
  /** Optional list of assigned role IDs. */
  readonly roles?: readonly string[]
}

/**
 * Inbound message sender descriptor strictly separating `user.isBot` from `isSelf`.
 */
export interface MessageAuthor {
  /** Sender user profile carrying `user.isBot`. */
  readonly user: User
  /** Optional guild membership context when the message originates in a guild. */
  readonly member?: GuildMember
  /**
   * Strict invariant: `true` if and only if the sender account equals the receiving
   * bot account (`String(senderId) === String(bot.botId)`).
   *
   * Downstream self-message policies and anti-echo guards MUST inspect `isSelf`
   * and NEVER infer self-authorship from `user.isBot`.
   */
  readonly isSelf: boolean
  /**
   * Optional identity namespace overriding `event.platform` during runtime principal
   * resolution (e.g. `'bililive-open'` vs `'bililive'` while keeping `event.platform`
   * consistent for channel filters and routing).
   */
  readonly identityPlatform?: string
}

/**
 * Lightweight reference to a quoted / replied-to message.
 */
export interface MessageQuoteRef {
  /** Platform identifier of the referenced message. */
  readonly id: string
  /** Optional platform user ID of the referenced message's author. */
  readonly authorId?: string
  /** Optional plain-text excerpt of the referenced message. */
  readonly text?: string
  /** Optional parsed AST elements of the referenced message. */
  readonly elements?: readonly Element[]
}

/**
 * Immutable platform-agnostic chat message entity.
 */
export interface Message {
  /** Platform-unique message identifier. */
  readonly id: string
  /** Normalized immutable rich-message element AST. */
  readonly elements: readonly Element[]
  /** Cached plain-text projection equivalent to `h.toPlainText(elements)`. */
  readonly text: string
  /** Channel in which the message was delivered. */
  readonly channel: Channel
  /** Optional guild context for non-direct messages. */
  readonly guild?: Guild
  /** Normalized message author with strict `isSelf` vs `user.isBot` separation. */
  readonly author: MessageAuthor
  /** Optional quoted message reference. */
  readonly quote?: MessageQuoteRef
  /** UTC epoch milliseconds when the message was created. */
  readonly createdAt: number
  /** Optional UTC epoch milliseconds of the latest edit. */
  readonly updatedAt?: number
  /** JSON-serializable platform extension metadata (e.g. anonymous markers). */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Lifecycle connection states for a registered protocol {@link Bot}.
 */
export const LoginStatus = {
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  DISCONNECTING: 'disconnecting',
} as const

/** Union of all valid {@link LoginStatus} string values. */
export type LoginStatus = (typeof LoginStatus)[keyof typeof LoginStatus]

/**
 * Serializable snapshot of a bot's login identity, connection status, and supported methods.
 */
export interface Login {
  /** Platform identifier (e.g. `'onebot'`, `'telegram'`, `'discord'`). */
  readonly platform: string
  /** Canonical bot account identifier used in `ctx.protocol.getBot(platform, botId)`. */
  readonly botId: string
  /** Satori v1 compatible account alias (matches `botId` by default). */
  readonly selfId: string
  /** Current bot lifecycle connection status. */
  readonly status: LoginStatus
  /** Optional resolved bot user profile. */
  readonly user?: User
  /** Frozen list of protocol methods supported by this bot instance. */
  readonly features: readonly ProtocolMethodName[]
  /** Optional media proxy URL prefixes advertised for Satori federation. */
  readonly proxyUrls?: readonly string[]
  /** UTC epoch milliseconds when this login snapshot was generated. */
  readonly updatedAt: number
}

/**
 * Parameters accepted by {@link createProtocolError}.
 */
export interface CreateProtocolErrorOptions {
  /** Machine-readable `PROTO_*` error code. */
  readonly code: ProtocolErrorCode
  /** Developer-facing diagnostic description. */
  readonly message: string
  /** Mapped HTTP status code. */
  readonly httpStatus: number
  /** Whether automated retry is safe (defaults to `false`). */
  readonly retryable?: boolean
  /** Optional structured diagnostic context. */
  readonly details?: Readonly<Record<string, unknown>>
  /** Optional underlying cause. */
  readonly cause?: unknown
}

/**
 * Construct a structured {@link ElysiaError} in {@link ErrorDomain.PROTOCOL}.
 *
 * @param options - Error code, message, HTTP status, retryability, and diagnostic details.
 * @returns Structured protocol-domain {@link ElysiaError}.
 */
export function createProtocolError(options: CreateProtocolErrorOptions): ElysiaError {
  return new ElysiaError({
    code: options.code,
    domain: ErrorDomain.PROTOCOL,
    message: options.message,
    httpStatus: options.httpStatus,
    retryable: options.retryable ?? false,
    details: options.details,
    cause: options.cause,
  })
}
