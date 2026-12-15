import type { DatabaseService } from '@elysia-ai/database'
import { ChannelRoutingMode, ChannelType as DbChannelType } from '@elysia-ai/database'
import { type DefaultChannelRoutingConfig, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import {
  type ChannelTarget,
  ElementType,
  type Fragment,
  type InboundMessageEvent,
  LoginStatus,
  type ProtocolService,
  type SendOptions,
  type SendOutcome,
} from '@elysia-ai/protocol'

const HTTP_STATUS_CONFLICT = 409
const DEFAULT_BROADCAST_CONCURRENCY = 4
const MAX_BROADCAST_CONCURRENCY = 64
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const BOT_KEY_DELIMITER = ':'

/** Canonical error code emitted when a channel routing mutation or primary-bot selection conflicts. */
export const RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE = 'RUNTIME_CHANNEL_ROUTING_CONFLICT' as const

/** Six-state multi-bot routing modes persisted in `channels.routing_mode`. */
export { ChannelRoutingMode }

/** Fallback strategies when `exclusive-auto` has no online primary bot. */
export const UnownedChannelFallback = {
  CLAIM: 'claim',
  SILENT: 'silent',
} as const

/** Union of valid {@link UnownedChannelFallback} values (`claim`, `silent`). */
export type UnownedChannelFallback =
  (typeof UnownedChannelFallback)[keyof typeof UnownedChannelFallback]

/** Machine-readable diagnostic reason returned by {@link ChannelRouter.evaluate}. */
export type ChannelRoutingReasonCode =
  | 'DIRECT_MESSAGE'
  | 'SHARED_ALLOW'
  | 'MENTION_ALLOW'
  | 'PRIMARY_BOT_ALLOW'
  | 'EXCLUSIVE_CLAIMED'
  | 'ROUTING_SKIPPED_NOT_MENTIONED'
  | 'ROUTING_SKIPPED_NOT_PRIMARY'
  | 'ROUTING_UNCLAIMED_SILENT'
  | 'ROUTING_CHANNEL_DISABLED'

/** Structured evaluation result emitted by the multi-bot channel routing engine. */
export interface ChannelRoutingDecision {
  readonly shouldRespond: boolean
  readonly effectiveMode: Exclude<ChannelRoutingMode, 'inherit'>
  readonly reasonCode: ChannelRoutingReasonCode
  readonly primaryBotId: string | null
}

/** Outbound bot-selection strategy for decoupled {@link ChannelRoutingApi.broadcast} calls. */
export type BroadcastBotSelection = 'explicit' | 'primary-if-set' | 'any-online'

/** Options governing outbound {@link ChannelRoutingApi.broadcast} execution. */
export interface BroadcastOptions {
  readonly botSelection: BroadcastBotSelection
  readonly concurrency?: number
  readonly signal?: AbortSignal
}

/** Summary returned by {@link ChannelRoutingApi.broadcast}. */
export interface BroadcastResult {
  readonly sent: number
  readonly failed: number
}

/** Materialized channel metadata row owned by `ctx.runtime` in `channels`. */
export interface ChannelRecord {
  readonly platform: string
  readonly channelId: string
  readonly guildId: string | null
  readonly type: DbChannelType
  readonly name: string
  readonly locale: string | null
  readonly routingMode: ChannelRoutingMode
  readonly primaryBotId: string | null
  readonly flags: number
  readonly updatedAt: number
}

/** Public multi-bot routing API exposed at `ctx.runtime.routing`. */
export interface ChannelRoutingApi {
  /** Evaluate whether the receiving bot should respond to an inbound message event. */
  evaluate(event: InboundMessageEvent): Promise<ChannelRoutingDecision>
  /** Claim a channel for `botId` in `primary-bot` mode. */
  claim(platform: string, channelId: string, botId: string): Promise<void>
  /** Release exclusive ownership of a channel and reset `routing_mode` to `'inherit'`. */
  unclaim(platform: string, channelId: string): Promise<void>
  /** Override a channel's routing mode and optional `primaryBotId`. */
  setMode(
    platform: string,
    channelId: string,
    mode: ChannelRoutingMode,
    primaryBotId?: string | null,
  ): Promise<void>
  /** Broadcast a message across persistent targets with explicit outbound bot selection. */
  broadcast(
    targets: readonly ChannelTarget[],
    content: Fragment,
    options: BroadcastOptions,
  ): Promise<BroadcastResult>
}

/** Collaborators injected into {@link ChannelRouter} by `RuntimeServiceImpl`. */
export interface ChannelRouterDeps {
  readonly db: DatabaseService
  readonly protocol: ProtocolService
  readonly getRoutingDefaults: () => DefaultChannelRoutingConfig
  readonly sendOutbound: (
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ) => Promise<SendOutcome>
  readonly onChannelMutated?: (platform: string, channelId: string) => void
  readonly now?: () => number
}

interface StoredRoutingRow {
  readonly routing_mode: ChannelRoutingMode
  readonly primary_bot_id: string | null
}

function buildBotStatusKey(platform: string, botId: string): string {
  return `${encodeURIComponent(platform)}${BOT_KEY_DELIMITER}${encodeURIComponent(botId)}`
}

function createRoutingConflictError(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code: RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
    domain: ErrorDomain.RUNTIME,
    message,
    httpStatus: HTTP_STATUS_CONFLICT,
    details,
  })
}

function resolveBroadcastConcurrency(rawConcurrency: number | undefined): number {
  if (rawConcurrency === undefined || !Number.isFinite(rawConcurrency)) {
    return DEFAULT_BROADCAST_CONCURRENCY
  }
  const truncated = Math.trunc(rawConcurrency)
  return Math.min(Math.max(1, truncated), MAX_BROADCAST_CONCURRENCY)
}

function mapProtocolChannelType(event: InboundMessageEvent): DbChannelType {
  if (event.target.isDirect) return DbChannelType.DIRECT
  if (event.target.threadId !== undefined) return DbChannelType.THREAD
  return event.target.guildId !== undefined ? DbChannelType.GROUP : DbChannelType.CHANNEL
}

function buildInitialChannelInsert(event: InboundMessageEvent, now: number) {
  return {
    platform: event.platform,
    channel_id: event.target.channelId,
    guild_id: event.target.guildId ?? null,
    type: mapProtocolChannelType(event),
    name: event.message.channel.name ?? '',
    locale: null,
    routing_mode: ChannelRoutingMode.INHERIT,
    primary_bot_id: null,
    flags: 0,
    created_at: now,
    updated_at: now,
  }
}

/**
 * Determine whether an inbound message explicitly mentions or quotes the receiving bot.
 *
 * Shared by both {@link ChannelRouter} and `RuntimeServiceImpl` so mention detection
 * stays 100% consistent across routing and `InboundSession.isMentionedSelf`.
 *
 * @param event - Normalized inbound protocol message event.
 * @returns `true` if the message contains `<at id="botId"/>` or quotes the receiving bot.
 */
export function isBotMentionedInEvent(event: InboundMessageEvent): boolean {
  if (event.message.quote?.authorId === event.botId) return true
  for (const element of event.message.elements) {
    if (element.type !== ElementType.AT) continue
    const attrs = element.attrs as { readonly id?: string; readonly type?: string }
    if (attrs.id === event.botId && (attrs.type === undefined || attrs.type === 'user')) {
      return true
    }
  }
  return false
}

/**
 * Six-state multi-bot channel routing engine backing `ctx.runtime.routing`.
 *
 * Enforces deterministic single-winner atomic SQL CAS claiming under `exclusive-auto`,
 * tracks primary-bot offline grace windows, and keeps outbound `broadcast` decoupled
 * from inbound channel routing.
 */
export class ChannelRouter implements ChannelRoutingApi {
  readonly #deps: ChannelRouterDeps
  readonly #botOfflineSince = new Map<string, number>()

  /**
   * Construct a {@link ChannelRouter} bound to runtime database and protocol services.
   *
   * @param deps - Database, protocol, config default reader, and outbound sender.
   */
  constructor(deps: ChannelRouterDeps) {
    this.#deps = deps
  }

  /**
   * Update tracked bot online/offline state from `protocol/bot-status` notifications.
   *
   * @param platform - Platform identifier.
   * @param botId - Bot account identifier.
   * @param status - Latest {@link LoginStatus}.
   * @param timestamp - Optional event timestamp in milliseconds.
   */
  recordBotStatus(platform: string, botId: string, status: LoginStatus, timestamp?: number): void {
    const key = buildBotStatusKey(platform, botId)
    if (status === LoginStatus.ONLINE) {
      this.#botOfflineSince.delete(key)
      return
    }
    if (!this.#botOfflineSince.has(key)) {
      this.#botOfflineSince.set(key, timestamp ?? this.#now())
    }
  }

  /** Clear in-memory offline tracking timestamps on teardown. */
  clear(): void {
    this.#botOfflineSince.clear()
  }

  /** @inheritdoc */
  async evaluate(event: InboundMessageEvent): Promise<ChannelRoutingDecision> {
    if (event.target.isDirect) {
      return {
        shouldRespond: true,
        effectiveMode: ChannelRoutingMode.SHARED,
        reasonCode: 'DIRECT_MESSAGE',
        primaryBotId: event.botId,
      }
    }

    const row = await this.#readChannelRoutingRow(event.platform, event.target.channelId)
    const defaults = this.#deps.getRoutingDefaults()
    const effectiveMode: Exclude<ChannelRoutingMode, 'inherit'> =
      row !== undefined && row.routing_mode !== ChannelRoutingMode.INHERIT
        ? row.routing_mode
        : defaults.mode
    const primaryBotId = row?.primary_bot_id ?? null
    const isMentioned = isBotMentionedInEvent(event)

    if (effectiveMode === ChannelRoutingMode.DISABLED) {
      return {
        shouldRespond: false,
        effectiveMode,
        reasonCode: 'ROUTING_CHANNEL_DISABLED',
        primaryBotId,
      }
    }
    if (effectiveMode === ChannelRoutingMode.SHARED) {
      return { shouldRespond: true, effectiveMode, reasonCode: 'SHARED_ALLOW', primaryBotId }
    }
    if (effectiveMode === ChannelRoutingMode.MENTION_ONLY) {
      return {
        shouldRespond: isMentioned,
        effectiveMode,
        reasonCode: isMentioned ? 'MENTION_ALLOW' : 'ROUTING_SKIPPED_NOT_MENTIONED',
        primaryBotId,
      }
    }
    if (effectiveMode === ChannelRoutingMode.PRIMARY_BOT) {
      return this.#evaluatePrimaryBot(event.botId, primaryBotId, isMentioned, defaults)
    }
    return this.#evaluateExclusiveAuto(event, primaryBotId, isMentioned, defaults)
  }

  /** @inheritdoc */
  async claim(platform: string, channelId: string, botId: string): Promise<void> {
    this.#assertValidPrimaryBot(platform, botId)
    const now = this.#now()
    await this.#upsertRoutingColumns(
      platform,
      channelId,
      ChannelRoutingMode.PRIMARY_BOT,
      botId,
      now,
    )
    this.#deps.onChannelMutated?.(platform, channelId)
  }

  /** @inheritdoc */
  async unclaim(platform: string, channelId: string): Promise<void> {
    const now = this.#now()
    await this.#upsertRoutingColumns(platform, channelId, ChannelRoutingMode.INHERIT, null, now)
    this.#deps.onChannelMutated?.(platform, channelId)
  }

  /** @inheritdoc */
  async setMode(
    platform: string,
    channelId: string,
    mode: ChannelRoutingMode,
    primaryBotId?: string | null,
  ): Promise<void> {
    const resolvedPrimary = primaryBotId ?? null
    if (mode === ChannelRoutingMode.PRIMARY_BOT) {
      if (resolvedPrimary === null || resolvedPrimary.trim().length === 0) {
        throw createRoutingConflictError(
          'Routing mode "primary-bot" requires a non-empty primaryBotId',
          { platform, channelId, mode },
        )
      }
      this.#assertValidPrimaryBot(platform, resolvedPrimary)
    }

    const now = this.#now()
    await this.#upsertRoutingColumns(platform, channelId, mode, resolvedPrimary, now)
    this.#deps.onChannelMutated?.(platform, channelId)
  }

  /** @inheritdoc */
  async broadcast(
    targets: readonly ChannelTarget[],
    content: Fragment,
    options: BroadcastOptions,
  ): Promise<BroadcastResult> {
    if (targets.length === 0) return { sent: 0, failed: 0 }

    const concurrency = resolveBroadcastConcurrency(options.concurrency)
    let nextIndex = 0
    let sent = 0
    let failed = 0

    const runWorker = async (): Promise<void> => {
      while (nextIndex < targets.length) {
        if (options.signal?.aborted) return
        const currentIdx = nextIndex
        nextIndex += 1
        const target = targets[currentIdx]
        if (target === undefined) return
        const isDelivered = await this.#deliverBroadcastTarget(target, content, options)
        if (isDelivered) sent += 1
        else failed += 1
      }
    }

    const workerCount = Math.min(concurrency, targets.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    return Object.freeze({ sent, failed })
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now()
  }

  #assertValidPrimaryBot(platform: string, botId: string): void {
    if (botId.trim().length === 0) {
      throw createRoutingConflictError('Target botId must be a non-empty string', { platform })
    }
    if (this.#deps.protocol.getBot(platform, botId) === undefined) {
      throw createRoutingConflictError(
        `Target bot "${platform}:${botId}" is not registered in ctx.protocol`,
        { platform, botId },
      )
    }
  }

  #evaluatePrimaryBot(
    botId: string,
    primaryBotId: string | null,
    isMentioned: boolean,
    defaults: DefaultChannelRoutingConfig,
  ): ChannelRoutingDecision {
    if (primaryBotId === botId) {
      return {
        shouldRespond: true,
        effectiveMode: ChannelRoutingMode.PRIMARY_BOT,
        reasonCode: 'PRIMARY_BOT_ALLOW',
        primaryBotId,
      }
    }
    if (isMentioned && defaults.allowMentionOverride) {
      return {
        shouldRespond: true,
        effectiveMode: ChannelRoutingMode.PRIMARY_BOT,
        reasonCode: 'MENTION_ALLOW',
        primaryBotId,
      }
    }
    return {
      shouldRespond: false,
      effectiveMode: ChannelRoutingMode.PRIMARY_BOT,
      reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
      primaryBotId,
    }
  }

  async #evaluateExclusiveAuto(
    event: InboundMessageEvent,
    primaryBotId: string | null,
    isMentioned: boolean,
    defaults: DefaultChannelRoutingConfig,
  ): Promise<ChannelRoutingDecision> {
    if (primaryBotId === event.botId) {
      return {
        shouldRespond: true,
        effectiveMode: ChannelRoutingMode.EXCLUSIVE_AUTO,
        reasonCode: 'PRIMARY_BOT_ALLOW',
        primaryBotId,
      }
    }

    const now = this.#now()
    if (
      primaryBotId !== null &&
      this.#isBotAliveWithinGrace(event.platform, primaryBotId, defaults.failoverGraceMs, now)
    ) {
      return this.#buildMentionOrSkipDecision(
        ChannelRoutingMode.EXCLUSIVE_AUTO,
        primaryBotId,
        isMentioned,
        defaults.allowMentionOverride,
      )
    }

    if (defaults.fallback === UnownedChannelFallback.SILENT) {
      if (isMentioned && defaults.allowMentionOverride) {
        return {
          shouldRespond: true,
          effectiveMode: ChannelRoutingMode.EXCLUSIVE_AUTO,
          reasonCode: 'MENTION_ALLOW',
          primaryBotId,
        }
      }
      return {
        shouldRespond: false,
        effectiveMode: ChannelRoutingMode.EXCLUSIVE_AUTO,
        reasonCode: 'ROUTING_UNCLAIMED_SILENT',
        primaryBotId,
      }
    }

    return this.#attemptAtomicCasClaim(event, primaryBotId, isMentioned, defaults, now)
  }

  async #attemptAtomicCasClaim(
    event: InboundMessageEvent,
    stalePrimaryBotId: string | null,
    isMentioned: boolean,
    defaults: DefaultChannelRoutingConfig,
    now: number,
  ): Promise<ChannelRoutingDecision> {
    const casOutcome = await this.#runCasClaimTransaction(event, stalePrimaryBotId, now)

    if (casOutcome.isClaimed) {
      this.#deps.onChannelMutated?.(event.platform, event.target.channelId)
      return {
        shouldRespond: true,
        effectiveMode: ChannelRoutingMode.EXCLUSIVE_AUTO,
        reasonCode: 'EXCLUSIVE_CLAIMED',
        primaryBotId: event.botId,
      }
    }

    return this.#buildMentionOrSkipDecision(
      ChannelRoutingMode.EXCLUSIVE_AUTO,
      casOutcome.winnerBotId,
      isMentioned,
      defaults.allowMentionOverride,
    )
  }

  async #runCasClaimTransaction(
    event: InboundMessageEvent,
    stalePrimaryBotId: string | null,
    now: number,
  ): Promise<{ readonly isClaimed: boolean; readonly winnerBotId: string | null }> {
    return this.#deps.db.transaction(async (trx) => {
      await trx
        .insertInto('channels')
        .values(buildInitialChannelInsert(event, now))
        .onConflict((oc) => oc.columns(['platform', 'channel_id']).doNothing())
        .execute()

      const updated = await trx
        .updateTable('channels')
        .set({ primary_bot_id: event.botId, updated_at: now })
        .where('platform', '=', event.platform)
        .where('channel_id', '=', event.target.channelId)
        .where((eb) =>
          stalePrimaryBotId === null
            ? eb('primary_bot_id', 'is', null)
            : eb.or([
                eb('primary_bot_id', 'is', null),
                eb('primary_bot_id', '=', stalePrimaryBotId),
              ]),
        )
        .executeTakeFirst()

      if (Number(updated.numUpdatedRows) === 1) {
        return { isClaimed: true, winnerBotId: event.botId }
      }

      const current = await trx
        .selectFrom('channels')
        .select('primary_bot_id')
        .where('platform', '=', event.platform)
        .where('channel_id', '=', event.target.channelId)
        .executeTakeFirst()
      return { isClaimed: false, winnerBotId: current?.primary_bot_id ?? null }
    })
  }

  #buildMentionOrSkipDecision(
    effectiveMode: Exclude<ChannelRoutingMode, 'inherit'>,
    primaryBotId: string | null,
    isMentioned: boolean,
    isAllowMentionOverride: boolean,
  ): ChannelRoutingDecision {
    if (isMentioned && isAllowMentionOverride) {
      return { shouldRespond: true, effectiveMode, reasonCode: 'MENTION_ALLOW', primaryBotId }
    }
    return {
      shouldRespond: false,
      effectiveMode,
      reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
      primaryBotId,
    }
  }

  #isBotAliveWithinGrace(
    platform: string,
    botId: string,
    failoverGraceMs: number,
    now: number,
  ): boolean {
    const key = buildBotStatusKey(platform, botId)
    const bot = this.#deps.protocol.getBot(platform, botId)
    if (bot !== undefined && bot.status === LoginStatus.ONLINE) {
      this.#botOfflineSince.delete(key)
      return true
    }

    const safeGraceMs = Number.isFinite(failoverGraceMs)
      ? Math.max(0, failoverGraceMs)
      : DEFAULT_FAILOVER_GRACE_MS
    const offlineSince = this.#botOfflineSince.get(key)
    if (offlineSince === undefined) {
      this.#botOfflineSince.set(key, now)
      return safeGraceMs > 0
    }
    return now - offlineSince < safeGraceMs
  }

  async #readChannelRoutingRow(
    platform: string,
    channelId: string,
  ): Promise<StoredRoutingRow | undefined> {
    return this.#deps.db.kysely
      .selectFrom('channels')
      .select(['routing_mode', 'primary_bot_id'])
      .where('platform', '=', platform)
      .where('channel_id', '=', channelId)
      .executeTakeFirst()
  }

  async #upsertRoutingColumns(
    platform: string,
    channelId: string,
    mode: ChannelRoutingMode,
    primaryBotId: string | null,
    now: number,
  ): Promise<void> {
    await this.#deps.db.transaction(async (trx) => {
      await trx
        .insertInto('channels')
        .values({
          platform,
          channel_id: channelId,
          guild_id: null,
          type: DbChannelType.GROUP,
          name: '',
          locale: null,
          routing_mode: mode,
          primary_bot_id: primaryBotId,
          flags: 0,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['platform', 'channel_id']).doUpdateSet({
            routing_mode: mode,
            primary_bot_id: primaryBotId,
            updated_at: now,
          }),
        )
        .execute()
    })
  }

  async #resolveBroadcastTarget(
    target: ChannelTarget,
    selection: BroadcastBotSelection,
  ): Promise<ChannelTarget | null> {
    if (selection === 'explicit') {
      const bot = this.#deps.protocol.getBot(target.platform, target.botId)
      return bot !== undefined && bot.status === LoginStatus.ONLINE ? target : null
    }

    if (selection === 'primary-if-set') {
      const row = await this.#readChannelRoutingRow(target.platform, target.channelId)
      const chosenBotId = row?.primary_bot_id ?? target.botId
      const bot = this.#deps.protocol.getBot(target.platform, chosenBotId)
      return bot !== undefined && bot.status === LoginStatus.ONLINE
        ? { ...target, botId: chosenBotId }
        : null
    }

    const explicitBot = this.#deps.protocol.getBot(target.platform, target.botId)
    if (explicitBot !== undefined && explicitBot.status === LoginStatus.ONLINE) {
      return target
    }
    const onlineBots = this.#deps.protocol.listBots({
      platform: target.platform,
      status: LoginStatus.ONLINE,
    })
    const fallbackBot = onlineBots[0]
    return fallbackBot !== undefined ? { ...target, botId: fallbackBot.botId } : null
  }

  async #deliverBroadcastTarget(
    target: ChannelTarget,
    content: Fragment,
    options: BroadcastOptions,
  ): Promise<boolean> {
    try {
      const resolved = await this.#resolveBroadcastTarget(target, options.botSelection)
      if (resolved === null) return false
      const outcome = await this.#deps.sendOutbound(resolved, content, {
        signal: options.signal,
        echoHop: 0,
      })
      return !outcome.cancelled
    } catch {
      return false
    }
  }
}
