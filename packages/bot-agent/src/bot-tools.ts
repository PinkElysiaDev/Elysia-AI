/**
 * Controlled `bot.*` Agent toolset (`@elysia-ai/bot-agent`):
 * - `bot.send_image`, `bot.send_file`, `bot.add_reaction`, `bot.fetch_history`.
 * - Every tool declares explicit `riskLevel` and `requiredCapabilities`, routes all
 *   outbound sends through `ctx.runtime.send` + `ChannelRateLimiter` (triggering
 *   `runtime/before-send`), enforces G2 `require-approval` on cross-channel broadcasts,
 *   and performs zero direct database writes.
 */

import { isIP } from 'node:net'
import {
  AgentEventName,
  ToolApprovalPolicy,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolExecutionResult,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  ToolRiskLevel,
  type ToolRunContext,
} from '@elysia-ai/agent'
import {
  type Context,
  type Disposable,
  isBlockedHostname,
  isPlainRecord,
  isPrivateOrReservedIp,
} from '@elysia-ai/kernel'
import {
  type Bot,
  type ChannelTarget,
  type Element,
  h,
  INTERNAL_MEDIA_URI_PREFIX,
  type Message,
} from '@elysia-ai/protocol'
import { DefaultTier } from '@elysia-ai/runtime'
import { z } from 'zod'
import type { AmbientBuffer } from './ambient-buffer.ts'
import { buildCallMetadataKey, buildTextToolResult, resolveOriginChannelTarget } from './bridge.ts'
import type { ChannelRateLimiter } from './im-chunker.ts'

/** Canonical registered tool name for sending images through `ctx.runtime.send`. */
export const BOT_SEND_IMAGE_TOOL_NAME = 'bot.send_image' as const

/** Canonical registered tool name for sending file attachments through `ctx.runtime.send`. */
export const BOT_SEND_FILE_TOOL_NAME = 'bot.send_file' as const

/** Canonical registered tool name for adding emoji reactions to platform messages. */
export const BOT_ADD_REACTION_TOOL_NAME = 'bot.add_reaction' as const

/** Canonical registered tool name for reading recent messages from the active channel. */
export const BOT_FETCH_HISTORY_TOOL_NAME = 'bot.fetch_history' as const

/** Permission capability required by {@link BOT_SEND_IMAGE_TOOL_NAME}. */
export const BOT_MEDIA_SEND_CAPABILITY = 'bot:media.send' as const

/** Permission capability required by {@link BOT_SEND_FILE_TOOL_NAME}. */
export const BOT_FILE_SEND_CAPABILITY = 'bot:file.send' as const

/** Permission capability required by {@link BOT_ADD_REACTION_TOOL_NAME}. */
export const BOT_REACTION_ADD_CAPABILITY = 'bot:reaction.add' as const

/** Permission capability required by {@link BOT_FETCH_HISTORY_TOOL_NAME}. */
export const BOT_HISTORY_READ_CAPABILITY = 'bot:history.read' as const

/** Default number of historical messages returned by {@link BOT_FETCH_HISTORY_TOOL_NAME}. */
export const DEFAULT_FETCH_HISTORY_LIMIT = 20

/** Hard ceiling on historical messages returned by {@link BOT_FETCH_HISTORY_TOOL_NAME}. */
export const MAX_FETCH_HISTORY_LIMIT = 50

const MIN_NON_EMPTY_LENGTH = 1
const BOT_TOOLS_TAG = 'bot'
const CROSS_CHANNEL_APPROVAL_REASON =
  'Cross-channel outbound bot action requires explicit human approval'

const CROSS_CHANNEL_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  BOT_SEND_IMAGE_TOOL_NAME,
  BOT_SEND_FILE_TOOL_NAME,
  BOT_ADD_REACTION_TOOL_NAME,
])

const ChannelTargetOverrideSchema = z
  .object({
    platform: z.string().min(MIN_NON_EMPTY_LENGTH),
    botId: z.string().min(MIN_NON_EMPTY_LENGTH),
    channelId: z.string().min(MIN_NON_EMPTY_LENGTH),
    isDirect: z.boolean().default(false),
    guildId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    threadId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Zod v4 input schema validated by `bot.send_image`. */
export const BotSendImageInputSchema = z
  .object({
    src: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    alt: z.string().optional(),
    caption: z.string().optional(),
    target: ChannelTargetOverrideSchema.optional(),
  })
  .strict()

/** Zod v4 input schema validated by `bot.send_file`. */
export const BotSendFileInputSchema = z
  .object({
    src: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    filename: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    mime: z.string().optional(),
    caption: z.string().optional(),
    target: ChannelTargetOverrideSchema.optional(),
  })
  .strict()

/** Zod v4 input schema validated by `bot.add_reaction`. */
export const BotAddReactionInputSchema = z
  .object({
    messageId: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    emoji: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    target: ChannelTargetOverrideSchema.optional(),
  })
  .strict()

/** Zod v4 input schema validated by `bot.fetch_history`. */
export const BotFetchHistoryInputSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(MIN_NON_EMPTY_LENGTH)
      .max(MAX_FETCH_HISTORY_LIMIT)
      .default(DEFAULT_FETCH_HISTORY_LIMIT),
    beforeMessageId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Parsed input type for `bot.send_image`. */
export type BotSendImageInput = z.infer<typeof BotSendImageInputSchema>

/** Parsed input type for `bot.send_file`. */
export type BotSendFileInput = z.infer<typeof BotSendFileInputSchema>

/** Parsed input type for `bot.add_reaction`. */
export type BotAddReactionInput = z.infer<typeof BotAddReactionInputSchema>

/** Parsed input type for `bot.fetch_history`. */
export type BotFetchHistoryInput = z.infer<typeof BotFetchHistoryInputSchema>

/**
 * Construction options accepted by {@link registerBotControlTools}.
 */
export interface BotControlToolsOptions {
  /** Owning Cordis context providing `agent`, `runtime`, `protocol`, and `permissions`. */
  readonly ctx: Context
  /** Shared per-channel outbound rate limiter governing all bot tool sends. */
  readonly rateLimiter: ChannelRateLimiter
  /** Bounded in-memory ambient buffer used as fallback for `bot.fetch_history`. */
  readonly ambientBuffer: AmbientBuffer
  /** Whether registered `bot.*` tools are marked `deferred: true` (defaults to `false`). */
  readonly isDeferred?: boolean
}

interface BotWithReaction extends Bot {
  createReaction?(
    target: ChannelTarget,
    messageId: string,
    emoji: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>
}

interface BotWithMessageList extends Bot {
  listMessages?(
    target: ChannelTarget,
    options?: {
      readonly limit?: number
      readonly cursor?: string
      readonly signal?: AbortSignal
    },
  ): Promise<readonly Message[] | { readonly items: readonly Message[] }>
}

/**
 * Determine whether `requestedTarget` crosses outside the Turn's authorized `originTarget`.
 *
 * @param originTarget - Originating session channel target (or `null` if unknown).
 * @param requestedTarget - Optional explicit override target requested by the tool input.
 * @returns `true` if the tool call targets a different platform, bot, or channel.
 */
export function isCrossChannelTarget(
  originTarget: ChannelTarget | null,
  requestedTarget: ChannelTarget | undefined,
): boolean {
  if (requestedTarget === undefined) return false
  if (originTarget === null) return true
  const isDifferentGuild = requestedTarget.guildId !== originTarget.guildId
  return (
    requestedTarget.platform !== originTarget.platform ||
    requestedTarget.botId !== originTarget.botId ||
    requestedTarget.channelId !== originTarget.channelId ||
    requestedTarget.isDirect !== originTarget.isDirect ||
    isDifferentGuild
  )
}

type ActiveCallMetadataMap = Map<string, Readonly<Record<string, unknown>> | undefined>

async function resolveOutboundTarget(
  ctx: Context,
  runCtx: ToolRunContext,
  callMetadata: ActiveCallMetadataMap,
  overrideTarget: ChannelTarget | undefined,
): Promise<ChannelTarget | null> {
  if (overrideTarget !== undefined) {
    return Object.freeze({ ...overrideTarget })
  }
  const metadata = callMetadata.get(buildCallMetadataKey(runCtx.turnId, runCtx.toolCallId))
  return resolveOriginChannelTarget(ctx, runCtx.sessionId, metadata)
}

async function sendMediaThroughRuntime(params: {
  readonly ctx: Context
  readonly rateLimiter: ChannelRateLimiter
  readonly target: ChannelTarget
  readonly elements: readonly Element[]
  readonly runCtx: ToolRunContext
  readonly mediaKind: 'image' | 'file'
}): Promise<ToolExecutionResult> {
  const sendOutcome = await params.rateLimiter.schedule(
    params.target,
    () =>
      params.ctx.runtime.send(params.target, params.elements, {
        sessionId: params.runCtx.sessionId,
        signal: params.runCtx.signal,
      }),
    params.runCtx.signal,
  )
  params.runCtx.signal.throwIfAborted()
  if (sendOutcome.cancelled) {
    return buildTextToolResult(
      false,
      `Outbound ${params.mediaKind} delivery was cancelled by runtime/before-send (${sendOutcome.reason ?? 'cancelled'})`,
      { errorCode: ToolErrorCode.EXECUTION_FAILED },
    )
  }
  return buildTextToolResult(
    true,
    `Sent ${params.mediaKind} to ${params.target.platform}:${params.target.channelId} (${String(sendOutcome.messageIds.length)} message(s)).`,
    {
      metadata: Object.freeze({
        messageIds: sendOutcome.messageIds,
        platform: params.target.platform,
        channelId: params.target.channelId,
      }),
    },
  )
}

const INTERNAL_MEDIA_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/
const ALLOWED_BOT_MEDIA_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])

function validateBotMediaSourceUri(rawSrc: string): string | null {
  const trimmed = rawSrc.trim()
  if (trimmed.startsWith(INTERNAL_MEDIA_URI_PREFIX)) {
    const token = trimmed.slice(INTERNAL_MEDIA_URI_PREFIX.length)
    return INTERNAL_MEDIA_TOKEN_PATTERN.test(token)
      ? null
      : `Invalid internal media URI "${trimmed}"`
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return `Media source "${trimmed}" must be an internal:media/ handle or a valid http(s) URL`
  }
  if (!ALLOWED_BOT_MEDIA_PROTOCOLS.has(parsed.protocol)) {
    return `Disallowed media URI protocol "${parsed.protocol}"; only internal:media/, http:, and https: are permitted`
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return 'Credentials embedded in media source URLs are forbidden'
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(bareHost) !== 0) {
    return isPrivateOrReservedIp(bareHost)
      ? `Blocked private or reserved IP literal "${bareHost}" in media source URL`
      : null
  }
  if (isBlockedHostname(bareHost)) {
    return `Blocked non-public hostname "${bareHost}" in media source URL`
  }
  return null
}

function createSendImageTool(
  options: BotControlToolsOptions,
  callMetadata: ActiveCallMetadataMap,
): ToolEntry<BotSendImageInput> {
  return {
    name: BOT_SEND_IMAGE_TOOL_NAME,
    description:
      'Send an image (with optional caption) to the current authorized channel through runtime outbound moderation and rate limiting. Cross-channel targets require approval.',
    inputSchema: BotSendImageInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: Object.freeze([BOT_MEDIA_SEND_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.AUTO,
    deferred: options.isDeferred === true,
    tags: Object.freeze([BOT_TOOLS_TAG, 'media', 'outbound']),
    async execute(input, runCtx): Promise<ToolExecutionResult> {
      runCtx.signal.throwIfAborted()
      const target = await resolveOutboundTarget(options.ctx, runCtx, callMetadata, input.target)
      if (target === null) {
        return buildTextToolResult(
          false,
          'No destination channel target available for bot.send_image',
          {
            errorCode: ToolErrorCode.EXECUTION_FAILED,
          },
        )
      }
      const uriError = validateBotMediaSourceUri(input.src)
      if (uriError !== null) {
        return buildTextToolResult(false, uriError, { errorCode: ToolErrorCode.GUARD_DENIED })
      }
      const elements: Element[] = [h.image(input.src, { alt: input.alt })]
      if (input.caption && input.caption.trim().length > 0) {
        elements.push(h.text(input.caption.trim()))
      }
      return sendMediaThroughRuntime({
        ctx: options.ctx,
        rateLimiter: options.rateLimiter,
        target,
        elements,
        runCtx,
        mediaKind: 'image',
      })
    },
  }
}

function createSendFileTool(
  options: BotControlToolsOptions,
  callMetadata: ActiveCallMetadataMap,
): ToolEntry<BotSendFileInput> {
  return {
    name: BOT_SEND_FILE_TOOL_NAME,
    description:
      'Send a file attachment (with optional caption) to the current authorized channel through runtime outbound moderation and rate limiting. Cross-channel targets require approval.',
    inputSchema: BotSendFileInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: Object.freeze([BOT_FILE_SEND_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.AUTO,
    deferred: options.isDeferred === true,
    tags: Object.freeze([BOT_TOOLS_TAG, 'file', 'outbound']),
    async execute(input, runCtx): Promise<ToolExecutionResult> {
      runCtx.signal.throwIfAborted()
      const target = await resolveOutboundTarget(options.ctx, runCtx, callMetadata, input.target)
      if (target === null) {
        return buildTextToolResult(
          false,
          'No destination channel target available for bot.send_file',
          {
            errorCode: ToolErrorCode.EXECUTION_FAILED,
          },
        )
      }
      const uriError = validateBotMediaSourceUri(input.src)
      if (uriError !== null) {
        return buildTextToolResult(false, uriError, { errorCode: ToolErrorCode.GUARD_DENIED })
      }
      const elements: Element[] = [h.file(input.src, input.filename, { mime: input.mime })]
      if (input.caption && input.caption.trim().length > 0) {
        elements.push(h.text(input.caption.trim()))
      }
      return sendMediaThroughRuntime({
        ctx: options.ctx,
        rateLimiter: options.rateLimiter,
        target,
        elements,
        runCtx,
        mediaKind: 'file',
      })
    },
  }
}

async function executeAddReaction(
  options: BotControlToolsOptions,
  callMetadata: ActiveCallMetadataMap,
  input: BotAddReactionInput,
  runCtx: ToolRunContext,
): Promise<ToolExecutionResult> {
  runCtx.signal.throwIfAborted()
  const target = await resolveOutboundTarget(options.ctx, runCtx, callMetadata, input.target)
  if (target === null) {
    return buildTextToolResult(false, 'No destination target available for bot.add_reaction', {
      errorCode: ToolErrorCode.EXECUTION_FAILED,
    })
  }
  const bot = options.ctx.protocol.getBot(target.platform, target.botId) as
    | BotWithReaction
    | undefined
  const createReaction = bot?.createReaction
  if (bot === undefined || typeof createReaction !== 'function') {
    return buildTextToolResult(
      false,
      `Platform "${target.platform}" bot "${target.botId}" does not support message reactions`,
      { errorCode: ToolErrorCode.EXECUTION_FAILED },
    )
  }
  await options.rateLimiter.schedule(
    target,
    () => createReaction.call(bot, target, input.messageId, input.emoji, { signal: runCtx.signal }),
    runCtx.signal,
  )
  runCtx.signal.throwIfAborted()
  return buildTextToolResult(true, `Added reaction ${input.emoji} to message ${input.messageId}.`, {
    metadata: Object.freeze({
      messageId: input.messageId,
      emoji: input.emoji,
      channelId: target.channelId,
    }),
  })
}

function createAddReactionTool(
  options: BotControlToolsOptions,
  callMetadata: ActiveCallMetadataMap,
): ToolEntry<BotAddReactionInput> {
  return {
    name: BOT_ADD_REACTION_TOOL_NAME,
    description:
      'Add an emoji reaction to a specific message in the current channel. Cross-channel targets require approval.',
    inputSchema: BotAddReactionInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([BOT_REACTION_ADD_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: options.isDeferred === true,
    tags: Object.freeze([BOT_TOOLS_TAG, 'reaction']),
    execute: (input, runCtx) => executeAddReaction(options, callMetadata, input, runCtx),
  }
}

function formatHistoryRecords(
  items: readonly {
    readonly id: string
    readonly author: string
    readonly text: string
    readonly timestamp: number
  }[],
): string {
  if (items.length === 0) return 'No recent channel messages found.'
  return items
    .map((item) => `[${String(item.timestamp)}] ${item.author} (${item.id}): ${item.text}`)
    .join('\n')
}

async function fetchPlatformOrAmbientHistory(
  options: BotControlToolsOptions,
  target: ChannelTarget,
  input: BotFetchHistoryInput,
  signal: AbortSignal,
): Promise<{
  readonly source: 'platform_history' | 'ambient_buffer'
  readonly items: readonly {
    readonly id: string
    readonly author: string
    readonly text: string
    readonly timestamp: number
  }[]
}> {
  const bot = options.ctx.protocol.getBot(target.platform, target.botId) as
    | BotWithMessageList
    | undefined
  if (bot !== undefined && typeof bot.listMessages === 'function') {
    const raw = await bot.listMessages(target, {
      limit: input.limit,
      cursor: input.beforeMessageId,
      signal,
    })
    const messages: readonly Message[] = Array.isArray(raw)
      ? (raw as readonly Message[])
      : (raw as { readonly items: readonly Message[] }).items
    const items = messages.slice(0, input.limit).map((msg: Message) => ({
      id: msg.id,
      author: msg.author.user.nick ?? msg.author.user.name ?? msg.author.user.id,
      text: msg.text,
      timestamp: msg.createdAt,
    }))
    return { source: 'platform_history', items }
  }

  const snapshot = options.ambientBuffer.getSnapshot(
    target.platform,
    target.channelId,
    undefined,
    target.threadId,
  )
  const items = snapshot.slice(-input.limit).map((entry) => ({
    id: entry.messageId,
    author: entry.displayName,
    text: entry.text,
    timestamp: entry.timestamp,
  }))
  return { source: 'ambient_buffer', items }
}

function createFetchHistoryTool(
  options: BotControlToolsOptions,
  callMetadata: ActiveCallMetadataMap,
): ToolEntry<BotFetchHistoryInput> {
  return {
    name: BOT_FETCH_HISTORY_TOOL_NAME,
    description:
      'Fetch recent messages from the current authorized channel (strictly scoped to the active conversation channel).',
    inputSchema: BotFetchHistoryInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([BOT_HISTORY_READ_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: options.isDeferred === true,
    tags: Object.freeze([BOT_TOOLS_TAG, 'history', 'read-only']),
    async execute(input, runCtx): Promise<ToolExecutionResult> {
      runCtx.signal.throwIfAborted()
      const metadata = callMetadata.get(buildCallMetadataKey(runCtx.turnId, runCtx.toolCallId))
      const target = await resolveOriginChannelTarget(options.ctx, runCtx.sessionId, metadata)
      if (target === null) {
        return buildTextToolResult(
          false,
          'No active channel target available for bot.fetch_history',
          {
            errorCode: ToolErrorCode.EXECUTION_FAILED,
          },
        )
      }
      const fetched = await fetchPlatformOrAmbientHistory(options, target, input, runCtx.signal)
      runCtx.signal.throwIfAborted()
      return buildTextToolResult(true, formatHistoryRecords(fetched.items), {
        metadata: Object.freeze({
          source: fetched.source,
          count: fetched.items.length,
          channelId: target.channelId,
        }),
      })
    },
  }
}

async function guardCrossChannelBotTools(
  ctx: Context,
  toolCtx: ToolExecutionContext,
  next: () => Promise<ToolPreExecuteDecision>,
): Promise<ToolPreExecuteDecision> {
  const innerDecision = await next()
  if (
    innerDecision.action === ToolGuardAction.DENY ||
    !CROSS_CHANNEL_GUARDED_TOOLS.has(toolCtx.toolName)
  ) {
    return innerDecision
  }

  const resolvedRecord = isPlainRecord(toolCtx.resolvedInput) ? toolCtx.resolvedInput : null
  const requestedRaw = resolvedRecord?.target
  if (!isPlainRecord(requestedRaw)) {
    return innerDecision
  }

  const requestedTarget: ChannelTarget = {
    platform: String(requestedRaw.platform ?? ''),
    botId: String(requestedRaw.botId ?? ''),
    channelId: String(requestedRaw.channelId ?? ''),
    isDirect: requestedRaw.isDirect === true,
    guildId: typeof requestedRaw.guildId === 'string' ? requestedRaw.guildId : undefined,
    threadId: typeof requestedRaw.threadId === 'string' ? requestedRaw.threadId : undefined,
  }
  const originTarget = await resolveOriginChannelTarget(ctx, toolCtx.sessionId, toolCtx.metadata)
  if (!isCrossChannelTarget(originTarget, requestedTarget)) {
    return innerDecision
  }
  return {
    action: ToolGuardAction.REQUIRE_APPROVAL,
    reason: CROSS_CHANNEL_APPROVAL_REASON,
  }
}

function registerBotCapabilities(ctx: Context): Disposable[] {
  if (typeof ctx.permissions.registerCapability !== 'function') {
    return []
  }
  return [
    ctx.permissions.registerCapability({
      id: BOT_MEDIA_SEND_CAPABILITY,
      description: 'Send images via controlled bot.send_image tool',
      defaultTier: DefaultTier.MEMBER,
    }),
    ctx.permissions.registerCapability({
      id: BOT_FILE_SEND_CAPABILITY,
      description: 'Send file attachments via controlled bot.send_file tool',
      defaultTier: DefaultTier.ADMIN,
    }),
    ctx.permissions.registerCapability({
      id: BOT_REACTION_ADD_CAPABILITY,
      description: 'Add emoji reactions via controlled bot.add_reaction tool',
      defaultTier: DefaultTier.MEMBER,
    }),
    ctx.permissions.registerCapability({
      id: BOT_HISTORY_READ_CAPABILITY,
      description: 'Read recent channel history via controlled bot.fetch_history tool',
      defaultTier: DefaultTier.MEMBER,
    }),
  ]
}

/**
 * Register the controlled `bot.*` toolset (`bot.send_image`, `bot.send_file`,
 * `bot.add_reaction`, `bot.fetch_history`), their permission capabilities, and the
 * cross-channel broadcast approval escalation guard onto `ctx.agent`.
 *
 * @param options - Context, shared channel rate limiter, ambient buffer, and visibility options.
 * @returns Idempotent {@link Disposable} tearing down tools, guard, and capabilities in reverse order.
 */
export function registerBotControlTools(options: BotControlToolsOptions): Disposable {
  const activeCallMetadata: ActiveCallMetadataMap = new Map()
  const disposers: Disposable[] = [
    ...registerBotCapabilities(options.ctx),
    options.ctx.on(AgentEventName.TOOLS_PRE_EXECUTE, (toolCtx, next) =>
      guardCrossChannelBotTools(options.ctx, toolCtx, next),
    ),
    options.ctx.on(AgentEventName.TOOLS_EXECUTE, async (toolCtx, next) => {
      const key = buildCallMetadataKey(toolCtx.turnId, toolCtx.toolCallId)
      activeCallMetadata.set(key, toolCtx.metadata)
      try {
        return await next()
      } finally {
        activeCallMetadata.delete(key)
      }
    }),
  ]

  if (typeof options.ctx.agent.registerTool === 'function') {
    disposers.push(
      options.ctx.agent.registerTool(createSendImageTool(options, activeCallMetadata)),
      options.ctx.agent.registerTool(createSendFileTool(options, activeCallMetadata)),
      options.ctx.agent.registerTool(createAddReactionTool(options, activeCallMetadata)),
      options.ctx.agent.registerTool(createFetchHistoryTool(options, activeCallMetadata)),
    )
  }

  let isDisposed = false
  return () => {
    if (isDisposed) return
    isDisposed = true
    activeCallMetadata.clear()
    for (const dispose of disposers.splice(0).reverse()) {
      dispose()
    }
  }
}
