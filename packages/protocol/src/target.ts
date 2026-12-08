/**
 * Persistent serializable delivery address (`ChannelTarget`) and static platform
 * capability matrix (`BotCapabilities`).
 */

import { z } from 'zod'
import { createProtocolError, ProtocolErrorCode } from './universal.ts'

const MAX_PLATFORM_LENGTH = 64
const MAX_IDENTIFIER_LENGTH = 128
const HTTP_STATUS_BAD_REQUEST = 400
const DIRECT_KEY_SEGMENT = 'dm'
const CHANNEL_KEY_SEGMENT = 'ch'
const TARGET_KEY_DELIMITER = ':'

/**
 * Persistent, JSON-serializable delivery target used for asynchronous replies,
 * scheduled jobs, Agent streaming projection, and approval card callbacks.
 *
 * Unlike transient `InboundSession` instances (owned by `@elysia-ai/runtime`),
 * `ChannelTarget` is safe to persist to disk or hold across long-running turns.
 */
export interface ChannelTarget {
  /** Platform identifier (e.g. `'onebot'`, `'telegram'`, `'discord'`, `'lark'`). */
  readonly platform: string
  /** Bot account identifier responsible for outbound delivery. */
  readonly botId: string
  /** Destination channel, group, or direct conversation identifier. */
  readonly channelId: string
  /** Owning guild / server identifier; MUST be `undefined` when `isDirect` is `true`. */
  readonly guildId?: string
  /** Optional sub-thread or forum topic identifier. */
  readonly threadId?: string
  /** Whether the target represents a direct peer-to-peer conversation. */
  readonly isDirect: boolean
}

/**
 * Synchronous Zod v4 schema validating {@link ChannelTarget} payloads and enforcing
 * that direct targets never carry a `guildId`.
 */
export const ChannelTargetSchema: z.ZodType<ChannelTarget> = z
  .object({
    platform: z.string().min(1).max(MAX_PLATFORM_LENGTH),
    botId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
    channelId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
    guildId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH).optional(),
    threadId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH).optional(),
    isDirect: z.boolean(),
  })
  .refine((value) => !(value.isDirect && value.guildId !== undefined), {
    message: 'Direct ChannelTarget must not carry guildId',
    path: ['guildId'],
  })

/**
 * Validate an untrusted value against {@link ChannelTargetSchema} or throw
 * a structured `PROTO_INVALID_TARGET` {@link ElysiaError}.
 *
 * @param target - Candidate delivery target object.
 * @returns Validated {@link ChannelTarget}.
 * @throws {ElysiaError} With code `PROTO_INVALID_TARGET` (HTTP 400) on schema failure.
 */
export function validateChannelTarget(target: unknown): ChannelTarget {
  const parsed = ChannelTargetSchema.safeParse(target)
  if (!parsed.success) {
    const issueSummary = parsed.error.issues.map((issue) => issue.message).join('; ')
    throw createProtocolError({
      code: ProtocolErrorCode.INVALID_TARGET,
      message: `Invalid ChannelTarget: ${issueSummary}`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { issues: parsed.error.issues },
    })
  }
  return parsed.data
}

/**
 * Encode a {@link ChannelTarget} into a collision-free, human-readable string key
 * suitable for `Map` lookups and deduplication caches.
 *
 * @param target - Delivery target to encode.
 * @returns URL-escaped colon-delimited canonical key.
 */
export function serializeChannelTargetKey(target: ChannelTarget): string {
  const segments = [
    encodeURIComponent(target.platform),
    encodeURIComponent(target.botId),
    target.isDirect ? DIRECT_KEY_SEGMENT : CHANNEL_KEY_SEGMENT,
    encodeURIComponent(target.guildId ?? ''),
    encodeURIComponent(target.channelId),
    encodeURIComponent(target.threadId ?? ''),
  ]
  return segments.join(TARGET_KEY_DELIMITER)
}

/**
 * Static feature and rate-limit profile advertised by each platform {@link Bot}
 * to drive deterministic degradation in `MessageEncoder` and adaptive Agent streaming.
 */
export interface BotCapabilities {
  /** Whether the platform supports in-place message edits for streaming output. */
  readonly streamingEdit: boolean
  /** Minimum recommended interval in milliseconds between streaming edits, or `null` if unsupported. */
  readonly minEditIntervalMs: number | null
  /** Whether native message quote / reply references are supported. */
  readonly nativeQuote: boolean
  /** Whether native sub-threads or forum topics are supported. */
  readonly nativeThread: boolean
  /** Whether native interactive clickable buttons and cards are supported. */
  readonly nativeButtons: boolean
  /** Whether native Markdown rendering is supported. */
  readonly nativeMarkdown: boolean
  /** Hard platform character limit per outbound message. */
  readonly maxTextLength: number
  /** Recommended safe chunk length leaving room for escaping and headers. */
  readonly safeChunkLength: number
  /** Recommended steady-state outbound rate per channel in messages per second. */
  readonly recommendedRatePerSec: number
}
