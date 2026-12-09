/**
 * Deterministic multi-dimensional `ConversationKey` resolver supporting all 4 fusion
 * routing modes (`direct`, `channel_shared`, `thread_isolated`, `channel_per_user`).
 */

import type { ChannelTarget } from '@elysia-ai/protocol'
import type { InboundSession } from '@elysia-ai/runtime'
import { ConversationRouteMode } from './config.ts'

const KEY_DELIMITER = ':'
const DIRECT_PREFIX = 'dm'
const CHANNEL_SHARED_PREFIX = 'ch'
const THREAD_ISOLATED_PREFIX = 'th'
const CHANNEL_PER_USER_PREFIX = 'cu'
const ANONYMOUS_ACTOR_PREFIX = 'anon:'

/**
 * Minimal immutable inbound fields needed to derive a stable `ConversationKey`.
 */
export interface ConversationKeyInput {
  /** Persistent destination channel target. */
  readonly target: ChannelTarget
  /** Unified cross-platform user ID (`users.id`), or `null` for anonymous/unprovisioned actors. */
  readonly userId: string | null
  /** Platform-native user identifier used as collision-free fallback when `userId` is `null`. */
  readonly platformUid: string
  /** Originating platform message ID associated with the inbound event. */
  readonly messageId: string
  /** Optional quoted / replied-to platform message ID for thread derivation and auto-forking. */
  readonly quoteMessageId?: string
}

/**
 * Routing policy options governing {@link resolveConversationKey}.
 */
export interface ResolveConversationKeyOptions {
  /** Configured conversation routing mode for the channel. */
  readonly routingMode: ConversationRouteMode
  /** Whether quoting a message in `thread_isolated` mode emits `shouldForkFromKey`. */
  readonly autoForkOnQuote: boolean
}

/**
 * Deterministic routing output linking an inbound message to a persistent Agent session.
 */
export interface ResolvedConversationKey {
  /** Collision-free canonical logical conversation identifier. */
  readonly conversationKey: string
  /** Effective {@link ConversationRouteMode} applied after direct-chat normalization. */
  readonly routingMode: ConversationRouteMode
  /** Active thread or quote-root identifier when isolated, otherwise `null`. */
  readonly threadId: string | null
  /** Parent channel-shared key to fork from when `autoForkOnQuote` opens a quote branch. */
  readonly shouldForkFromKey?: string
}

function encodeKeySegment(value: string): string {
  return encodeURIComponent(value)
}

function resolveActorSegment(userId: string | null, platformUid: string): string {
  if (userId !== null && userId.length > 0) {
    return encodeKeySegment(userId)
  }
  return encodeKeySegment(`${ANONYMOUS_ACTOR_PREFIX}${platformUid}`)
}

function resolveNonEmptyId(candidate: string | undefined): string | null {
  if (candidate === undefined) return null
  const trimmed = candidate.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Format a `direct` conversation key: `dm:<platform>:<botId>:<actorId>`.
 *
 * @param platform - Platform identifier.
 * @param botId - Bot account identifier.
 * @param userId - Internal `users.id` or `null` when anonymous.
 * @param platformUid - Platform-native user ID fallback.
 * @returns Canonical collision-free direct conversation key.
 */
export function buildDirectConversationKey(
  platform: string,
  botId: string,
  userId: string | null,
  platformUid: string,
): string {
  return [
    DIRECT_PREFIX,
    encodeKeySegment(platform),
    encodeKeySegment(botId),
    resolveActorSegment(userId, platformUid),
  ].join(KEY_DELIMITER)
}

/**
 * Format a `channel_shared` conversation key: `ch:<platform>:<botId>:<channelId>`.
 *
 * @param platform - Platform identifier.
 * @param botId - Bot account identifier.
 * @param channelId - Channel or group identifier.
 * @returns Canonical collision-free shared-channel conversation key.
 */
export function buildChannelSharedConversationKey(
  platform: string,
  botId: string,
  channelId: string,
): string {
  return [
    CHANNEL_SHARED_PREFIX,
    encodeKeySegment(platform),
    encodeKeySegment(botId),
    encodeKeySegment(channelId),
  ].join(KEY_DELIMITER)
}

/**
 * Format a `thread_isolated` conversation key: `th:<platform>:<botId>:<channelId>:<threadOrRootId>`.
 *
 * @param platform - Platform identifier.
 * @param botId - Bot account identifier.
 * @param channelId - Parent channel or group identifier.
 * @param threadOrRootId - Native thread ID or quoted/root message ID.
 * @returns Canonical collision-free thread-isolated conversation key.
 */
export function buildThreadIsolatedConversationKey(
  platform: string,
  botId: string,
  channelId: string,
  threadOrRootId: string,
): string {
  return [
    THREAD_ISOLATED_PREFIX,
    encodeKeySegment(platform),
    encodeKeySegment(botId),
    encodeKeySegment(channelId),
    encodeKeySegment(threadOrRootId),
  ].join(KEY_DELIMITER)
}

/**
 * Format a `channel_per_user` conversation key: `cu:<platform>:<botId>:<channelId>:<actorId>`.
 *
 * @param platform - Platform identifier.
 * @param botId - Bot account identifier.
 * @param channelId - Channel or group identifier.
 * @param userId - Internal `users.id` or `null` when anonymous.
 * @param platformUid - Platform-native user ID fallback.
 * @returns Canonical collision-free per-user channel conversation key.
 */
export function buildChannelPerUserConversationKey(
  platform: string,
  botId: string,
  channelId: string,
  userId: string | null,
  platformUid: string,
): string {
  return [
    CHANNEL_PER_USER_PREFIX,
    encodeKeySegment(platform),
    encodeKeySegment(botId),
    encodeKeySegment(channelId),
    resolveActorSegment(userId, platformUid),
  ].join(KEY_DELIMITER)
}

/**
 * Extract pure {@link ConversationKeyInput} metadata from a transient {@link InboundSession}
 * without retaining any reference to the session object.
 *
 * @param session - Active transient inbound runtime session.
 * @returns Immutable {@link ConversationKeyInput}.
 */
export function extractConversationKeyInput(session: InboundSession): ConversationKeyInput {
  return Object.freeze({
    target: session.target,
    userId: session.userId,
    platformUid: session.platformUid,
    messageId: session.messageId,
    quoteMessageId: session.rawEvent.message.quote?.id,
  })
}

function resolveThreadIsolatedKey(
  input: ConversationKeyInput,
  autoForkOnQuote: boolean,
): ResolvedConversationKey {
  const { platform, botId, channelId } = input.target
  const nativeThreadId = resolveNonEmptyId(input.target.threadId)
  const quoteId = resolveNonEmptyId(input.quoteMessageId)
  const threadOrQuoteId = nativeThreadId ?? quoteId

  if (threadOrQuoteId === null) {
    return Object.freeze({
      conversationKey: buildChannelSharedConversationKey(platform, botId, channelId),
      routingMode: ConversationRouteMode.THREAD_ISOLATED,
      threadId: null,
    })
  }

  const shouldForkFromKey =
    autoForkOnQuote && quoteId !== null
      ? buildChannelSharedConversationKey(platform, botId, channelId)
      : undefined

  return Object.freeze({
    conversationKey: buildThreadIsolatedConversationKey(
      platform,
      botId,
      channelId,
      threadOrQuoteId,
    ),
    routingMode: ConversationRouteMode.THREAD_ISOLATED,
    threadId: threadOrQuoteId,
    ...(shouldForkFromKey !== undefined ? { shouldForkFromKey } : {}),
  })
}

/**
 * Resolve the stable logical `ConversationKey` and optional quote-fork parent key for an
 * inbound chat message across all 4 routing modes.
 *
 * Direct messages (`target.isDirect === true`) always normalize to `direct` routing so
 * private chats can never collide with shared group sessions.
 *
 * @param input - Immutable channel target, actor, and message/quote identifiers.
 * @param options - Channel routing mode and `autoForkOnQuote` toggle.
 * @returns Frozen {@link ResolvedConversationKey}.
 */
export function resolveConversationKey(
  input: ConversationKeyInput,
  options: ResolveConversationKeyOptions,
): ResolvedConversationKey {
  const { platform, botId, channelId, isDirect } = input.target
  const effectiveMode = isDirect ? ConversationRouteMode.DIRECT : options.routingMode

  if (effectiveMode === ConversationRouteMode.DIRECT) {
    return Object.freeze({
      conversationKey: buildDirectConversationKey(platform, botId, input.userId, input.platformUid),
      routingMode: ConversationRouteMode.DIRECT,
      threadId: null,
    })
  }

  if (effectiveMode === ConversationRouteMode.CHANNEL_PER_USER) {
    return Object.freeze({
      conversationKey: buildChannelPerUserConversationKey(
        platform,
        botId,
        channelId,
        input.userId,
        input.platformUid,
      ),
      routingMode: ConversationRouteMode.CHANNEL_PER_USER,
      threadId: null,
    })
  }

  if (effectiveMode === ConversationRouteMode.THREAD_ISOLATED) {
    return resolveThreadIsolatedKey(input, options.autoForkOnQuote)
  }

  return Object.freeze({
    conversationKey: buildChannelSharedConversationKey(platform, botId, channelId),
    routingMode: ConversationRouteMode.CHANNEL_SHARED,
    threadId: null,
  })
}
