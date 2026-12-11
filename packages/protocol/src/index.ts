/**
 * Public entrypoint for `@elysia-ai/protocol`: universal chat entities, persistent
 * `ChannelTarget`, 12-element AST (`Element` / `h`), 7 protocol events + outbound DTOs,
 * `ProtocolMethods` capability metadata, temporary media store, `Adapter`/`WsClientAdapter`,
 * `Bot`, `MessageEncoder`, and `ProtocolService` (`ctx.protocol`).
 */

import type { ProtocolService } from './service.ts'

export {
  Adapter,
  Bot,
  DefaultWsReconnectPolicy,
  type PreparedSocket,
  redactUrlCredentials,
  WsClientAdapter,
  type WsReconnectPolicy,
} from './adapter.ts'
export {
  type DegradeButtonsOptions,
  type DegradedButtonAction,
  type DegradeElementsOptions,
  degradeElementsForCapabilities,
  type Element,
  type ElementAttrsMap,
  type ElementFactory,
  ElementType,
  type Fragment,
  h,
  isValidElementType,
  type ParseElementOptions,
  type PlainTextOptions,
} from './elements.ts'
export {
  MessageEncoder,
  type PartialSendAggregateError,
} from './encoder.ts'
export {
  type BotStatusEvent,
  GuildMemberChangeAction,
  type GuildMemberChangedEvent,
  type InboundMessageEvent,
  type InteractionEvent,
  InteractionKind,
  type MessageDeletedEvent,
  type MessageUpdatedEvent,
  type OutboundFilterContext,
  type OutboundSendContext,
  type OutboundSentRecord,
  PROTOCOL_EVENT_NAMES,
  type ProtocolEventBase,
  type ProtocolEventName,
  ProtocolRequestKind,
  type RequestEvent,
  type SendOptions,
  type SendOutcome,
  type SendResult,
} from './events.ts'
export {
  detectBotFeatures,
  isProtocolMethodName,
  MethodCategory,
  type ProtocolMethodName,
  type ProtocolMethodSpec,
  ProtocolMethods,
} from './methods.ts'
export {
  type ListBotsFilter,
  ProtocolService,
  type ProtocolServiceOptions,
  type TempMediaStats,
} from './service.ts'
export {
  type BotCapabilities,
  type ChannelTarget,
  ChannelTargetSchema,
  serializeChannelTargetKey,
  validateChannelTarget,
} from './target.ts'
export {
  type BinaryPart,
  DEFAULT_TEMP_MEDIA_MAX_BYTES,
  DEFAULT_TEMP_MEDIA_TOTAL_QUOTA_BYTES,
  DEFAULT_TEMP_MEDIA_TTL_MS,
  type EncodedJsonForm,
  encodeJsonForm,
  INTERNAL_MEDIA_URI_PREFIX,
  isBinaryPart,
  MAX_TEMP_MEDIA_TTL_MS,
  type ResolvedMedia,
  type TempMediaHandle,
  type TempMediaMeta,
  type TempMediaSource,
  TempMediaStore,
  type TempMediaStoreOptions,
} from './temp-media.ts'
export {
  type Channel,
  ChannelType,
  type CreateProtocolErrorOptions,
  createProtocolError,
  type Guild,
  type GuildMember,
  type GuildRole,
  type Login,
  LoginStatus,
  type Message,
  type MessageAuthor,
  type MessageQuoteRef,
  ProtocolErrorCode,
  ProtocolLimits,
  type User,
} from './universal.ts'

/** Canonical workspace package identifier for `@elysia-ai/protocol`. */
export const PROTOCOL_PACKAGE_NAME = '@elysia-ai/protocol' as const

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Authoritative L1 protocol registry, outbound delivery router, and temporary media service. */
    protocol: ProtocolService
  }
}
