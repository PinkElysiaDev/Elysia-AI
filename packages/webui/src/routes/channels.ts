/**
 * Built-in multi-bot channels and routing diagnostic RPC methods (`channels.*`).
 *
 * Soft-probes optional `ctx.protocol`, `ctx.db` (read-only), and `ctx.runtime` without
 * introducing any hard dependency on database or business-layer packages (Redline 3).
 */

import type { Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import type {
  ControlPlaneBotDetail,
  ControlPlaneChannelRoutingMode,
  ControlPlaneChannelSummary,
  ControlPlaneChannelType,
  ControlPlaneRoutingDiagnostic,
} from '../contracts/types.ts'
import { createServiceUnavailableError, requireOptionalService } from '../webui-errors.ts'
import {
  type BuiltinRpcRegistrationDeps,
  ChannelRoutingModeSchema,
  MIN_NON_EMPTY_LENGTH,
  parseOffsetCursor,
  runWithDbUnavailableTranslation,
} from './shared.ts'

const DEFAULT_CHANNELS_LIMIT = 50
const MAX_CHANNELS_LIMIT = 200
const DEFAULT_ROUTING_DIAGNOSTICS_LIMIT = 50
const MAX_ROUTING_DIAGNOSTICS_LIMIT = 200

const ChannelTypeSchema = z.enum(['direct', 'group', 'channel', 'thread'])
const EffectiveRoutingModeSchema = z.enum([
  'shared',
  'mention-only',
  'primary-bot',
  'exclusive-auto',
  'disabled',
])
const RoutingReasonCodeSchema = z.enum([
  'DIRECT_MESSAGE',
  'SHARED_ALLOW',
  'MENTION_ALLOW',
  'PRIMARY_BOT_ALLOW',
  'EXCLUSIVE_CLAIMED',
  'ROUTING_SKIPPED_NOT_MENTIONED',
  'ROUTING_SKIPPED_NOT_PRIMARY',
  'ROUTING_UNCLAIMED_SILENT',
  'ROUTING_CHANNEL_DISABLED',
])

const VALID_CHANNEL_TYPES: ReadonlySet<string> = new Set(['direct', 'group', 'channel', 'thread'])
const VALID_ROUTING_MODES: ReadonlySet<string> = new Set([
  'inherit',
  'shared',
  'mention-only',
  'primary-bot',
  'exclusive-auto',
  'disabled',
])

const ChannelsListBotsInputSchema = z
  .object({
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    status: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const BotDetailOutputSchema = z
  .object({
    platform: z.string(),
    botId: z.string(),
    status: z.string(),
    selfName: z.string().optional(),
    avatarUrl: z.string().optional(),
    features: z.array(z.string()),
  })
  .strict()

const ChannelsListBotsOutputSchema = z
  .object({
    items: z.array(BotDetailOutputSchema),
  })
  .strict()

const ChannelsListChannelsInputSchema = z
  .object({
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    routingMode: ChannelRoutingModeSchema.optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_CHANNELS_LIMIT).default(DEFAULT_CHANNELS_LIMIT),
  })
  .strict()
  .prefault({})

const ChannelSummaryOutputSchema = z
  .object({
    platform: z.string(),
    channelId: z.string(),
    guildId: z.string().nullable(),
    type: ChannelTypeSchema,
    name: z.string(),
    locale: z.string().nullable(),
    routingMode: ChannelRoutingModeSchema,
    primaryBotId: z.string().nullable(),
    flags: z.number().int(),
    updatedAt: z.number(),
  })
  .strict()

const ChannelsListChannelsOutputSchema = z
  .object({
    items: z.array(ChannelSummaryOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const ChannelsUpdateRoutingInputSchema = z
  .object({
    platform: z.string().min(MIN_NON_EMPTY_LENGTH),
    channelId: z.string().min(MIN_NON_EMPTY_LENGTH),
    routingMode: ChannelRoutingModeSchema,
    primaryBotId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
  })
  .strict()

const ChannelsUpdateRoutingOutputSchema = z
  .object({
    platform: z.string(),
    channelId: z.string(),
    routingMode: ChannelRoutingModeSchema,
    primaryBotId: z.string().nullable(),
    updatedAt: z.number(),
  })
  .strict()

const ChannelsGetRoutingDiagnosticsInputSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ROUTING_DIAGNOSTICS_LIMIT)
      .default(DEFAULT_ROUTING_DIAGNOSTICS_LIMIT),
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    channelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    reasonCode: RoutingReasonCodeSchema.optional(),
  })
  .strict()
  .prefault({})

const RoutingDiagnosticOutputSchema = z
  .object({
    timestamp: z.number(),
    traceId: z.string(),
    platform: z.string(),
    botId: z.string(),
    channelId: z.string(),
    guildId: z.string().nullable(),
    messageId: z.string(),
    reasonCode: RoutingReasonCodeSchema,
    effectiveMode: EffectiveRoutingModeSchema,
    primaryBotId: z.string().nullable(),
  })
  .strict()

const ChannelsGetRoutingDiagnosticsOutputSchema = z
  .object({
    items: z.array(RoutingDiagnosticOutputSchema),
  })
  .strict()

interface OptionalProtocolBotLike {
  readonly platform: string
  readonly botId: string
  readonly status: string
  readonly user?: { readonly name?: string; readonly avatar?: string }
  readonly features?: readonly string[]
}

interface OptionalProtocolServiceLike {
  listBots(filter?: {
    readonly platform?: string
    readonly status?: string
  }): readonly OptionalProtocolBotLike[]
}

interface ChannelsQueryBuilderLike {
  selectAll(): ChannelsQueryBuilderLike
  where(column: string, op: '=', value: string): ChannelsQueryBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): ChannelsQueryBuilderLike
  limit(limit: number): ChannelsQueryBuilderLike
  offset(offset: number): ChannelsQueryBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
}

interface OptionalChannelsDbLike {
  readonly kysely: {
    selectFrom(tableName: string): ChannelsQueryBuilderLike
  }
}

interface OptionalRuntimeServiceLike {
  readonly routing?: {
    setMode(
      platform: string,
      channelId: string,
      mode: ControlPlaneChannelRoutingMode,
      primaryBotId?: string | null,
    ): Promise<void>
  }
  getChannel?(
    platform: string,
    channelId: string,
  ): Promise<{
    readonly routingMode: ControlPlaneChannelRoutingMode
    readonly primaryBotId: string | null
    readonly updatedAt: number
  } | null>
  getRecentRoutingDiagnostics?(limit?: number): readonly ControlPlaneRoutingDiagnostic[]
}

function mapProtocolBotToDetail(bot: OptionalProtocolBotLike): ControlPlaneBotDetail {
  return {
    platform: bot.platform,
    botId: bot.botId,
    status: bot.status,
    ...(typeof bot.user?.name === 'string' ? { selfName: bot.user.name } : {}),
    ...(typeof bot.user?.avatar === 'string' ? { avatarUrl: bot.user.avatar } : {}),
    features: Array.isArray(bot.features) ? [...bot.features] : [],
  }
}

function coerceChannelType(raw: unknown): ControlPlaneChannelType {
  return typeof raw === 'string' && VALID_CHANNEL_TYPES.has(raw)
    ? (raw as ControlPlaneChannelType)
    : 'group'
}

function coerceRoutingMode(raw: unknown): ControlPlaneChannelRoutingMode {
  return typeof raw === 'string' && VALID_ROUTING_MODES.has(raw)
    ? (raw as ControlPlaneChannelRoutingMode)
    : 'inherit'
}

function mapChannelDbRow(row: Readonly<Record<string, unknown>>): ControlPlaneChannelSummary {
  return {
    platform: String(row.platform ?? ''),
    channelId: String(row.channel_id ?? ''),
    guildId: typeof row.guild_id === 'string' ? row.guild_id : null,
    type: coerceChannelType(row.type),
    name: String(row.name ?? ''),
    locale: typeof row.locale === 'string' ? row.locale : null,
    routingMode: coerceRoutingMode(row.routing_mode),
    primaryBotId: typeof row.primary_bot_id === 'string' ? row.primary_bot_id : null,
    flags: typeof row.flags === 'number' ? Math.trunc(row.flags) : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
  }
}

function registerChannelsListBotsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'channels',
    method: 'listBots',
    summary: 'List registered platform bot accounts via optional ctx.protocol probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['protocol'],
    input: ChannelsListBotsInputSchema,
    output: ChannelsListBotsOutputSchema,
    handler: (input) => {
      const protocol = requireOptionalService<OptionalProtocolServiceLike>(deps.ctx, 'protocol')
      const bots = protocol.listBots({
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      })
      return { items: bots.map(mapProtocolBotToDetail) }
    },
  })
}

function registerChannelsListChannelsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'channels',
    method: 'listChannels',
    summary: 'Paginate persisted channels table rows via optional read-only ctx.db probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['db'],
    input: ChannelsListChannelsInputSchema,
    output: ChannelsListChannelsOutputSchema,
    handler: (input) => {
      const db = requireOptionalService<OptionalChannelsDbLike>(deps.ctx, 'db')
      return runWithDbUnavailableTranslation(async () => {
        const offset = parseOffsetCursor(input.cursor)
        let builder = db.kysely.selectFrom('channels').selectAll()
        if (input.platform !== undefined) {
          builder = builder.where('platform', '=', input.platform)
        }
        if (input.routingMode !== undefined) {
          builder = builder.where('routing_mode', '=', input.routingMode)
        }
        const rows = await builder
          .orderBy('updated_at', 'desc')
          .limit(input.limit + 1)
          .offset(offset)
          .execute()
        const hasMore = rows.length > input.limit
        const pageRows = hasMore ? rows.slice(0, input.limit) : rows
        return {
          items: pageRows.map(mapChannelDbRow),
          nextCursor: hasMore ? String(offset + pageRows.length) : null,
        }
      }, 'Channels table query unavailable')
    },
  })
}

function registerChannelsRoutingRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'channels',
      method: 'updateRouting',
      summary: 'Update multi-bot channel routing mode via optional ctx.runtime.routing probe',
      access: RpcAccessLevel.OWNER,
      requiresServices: ['runtime'],
      input: ChannelsUpdateRoutingInputSchema,
      output: ChannelsUpdateRoutingOutputSchema,
      handler: async (input) => {
        const runtime = requireOptionalService<OptionalRuntimeServiceLike>(deps.ctx, 'runtime')
        if (typeof runtime.routing?.setMode !== 'function') {
          throw createServiceUnavailableError(
            'runtime',
            'Runtime channel routing engine is not active',
          )
        }
        const primaryBotId = input.primaryBotId ?? null
        await runtime.routing.setMode(
          input.platform,
          input.channelId,
          input.routingMode,
          primaryBotId,
        )
        const updated =
          typeof runtime.getChannel === 'function'
            ? await runtime.getChannel(input.platform, input.channelId)
            : null
        return {
          platform: input.platform,
          channelId: input.channelId,
          routingMode: updated?.routingMode ?? input.routingMode,
          primaryBotId: updated?.primaryBotId ?? primaryBotId,
          updatedAt: updated?.updatedAt ?? Date.now(),
        }
      },
    }),
    deps.registerRpc({
      namespace: 'channels',
      method: 'getRoutingDiagnostics',
      summary: 'Read recent multi-bot routing skip diagnostics via optional ctx.runtime probe',
      access: RpcAccessLevel.OBSERVER,
      requiresServices: ['runtime'],
      input: ChannelsGetRoutingDiagnosticsInputSchema,
      output: ChannelsGetRoutingDiagnosticsOutputSchema,
      handler: (input) => {
        const runtime = requireOptionalService<OptionalRuntimeServiceLike>(deps.ctx, 'runtime')
        if (typeof runtime.getRecentRoutingDiagnostics !== 'function') {
          throw createServiceUnavailableError(
            'runtime',
            'Runtime routing diagnostics ring is not active',
          )
        }
        const hasFilters =
          input.platform !== undefined ||
          input.channelId !== undefined ||
          input.reasonCode !== undefined
        const rawItems = hasFilters
          ? runtime.getRecentRoutingDiagnostics()
          : runtime.getRecentRoutingDiagnostics(input.limit)
        const filtered = rawItems.filter((entry) => {
          if (input.platform !== undefined && entry.platform !== input.platform) return false
          if (input.channelId !== undefined && entry.channelId !== input.channelId) return false
          if (input.reasonCode !== undefined && entry.reasonCode !== input.reasonCode) return false
          return true
        })
        return {
          items: filtered.slice(-input.limit).map((entry) => ({ ...entry })),
        }
      },
    }),
  ]
}

/**
 * Register built-in channels and routing diagnostic RPC routes (`channels/listBots`,
 * `channels/listChannels`, `channels/updateRouting`, `channels/getRoutingDiagnostics`).
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerChannelsRpcRoutes(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    registerChannelsListBotsRpc(deps),
    registerChannelsListChannelsRpc(deps),
    ...registerChannelsRoutingRpcs(deps),
  ]
}
