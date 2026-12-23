/**
 * Core L1 protocol registry and outbound router (`ProtocolService` / `ctx.protocol`).
 *
 * Automatically binds adapter, bot, and temporary media lifecycles to the caller
 * plugin's `ctx.effect` so hot-reloading or disabling any plugin leaves zero orphan
 * connections, bots, or retained media buffers.
 */

import { type CancellableOptions, type Context, type Disposable, Service } from '@elysia-ai/kernel'
import type { Adapter, Bot } from './adapter.ts'
import type { Element, Fragment } from './elements.ts'
import type { SendOptions, SendResult } from './events.ts'
import { type ChannelTarget, validateChannelTarget } from './target.ts'
import {
  type ResolvedMedia,
  type TempMediaHandle,
  type TempMediaMeta,
  type TempMediaSource,
  TempMediaStore,
  type TempMediaStoreOptions,
} from './temp-media.ts'
import { createProtocolError, LoginStatus, ProtocolErrorCode } from './universal.ts'

const PROTOCOL_SERVICE_KEY = 'protocol' as const
const PROTOCOL_LOGGER_SCOPE = 'protocol'
const PROTOCOL_SERVICE_EFFECT_LABEL = 'protocol:service'
const BOT_REGISTRY_KEY_DELIMITER = ':'
const BOT_UNREGISTERED_REASON = 'bot unregistered'
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

/**
 * Optional settings configuring {@link ProtocolService}.
 */
export interface ProtocolServiceOptions {
  /** Optional configuration forwarded to the internal {@link TempMediaStore}. */
  readonly media?: TempMediaStoreOptions
}

/**
 * Filter criteria accepted by {@link ProtocolService.listBots}.
 */
export interface ListBotsFilter {
  /** Restrict returned bots to a single platform identifier. */
  readonly platform?: string
  /** Restrict returned bots to a single connection {@link LoginStatus}. */
  readonly status?: LoginStatus
}

/**
 * Read-only occupancy snapshot of the protocol temporary media store.
 */
export interface TempMediaStats {
  /** Total bytes currently held by active temporary media entries. */
  readonly totalBytes: number
  /** Number of active temporary media entries. */
  readonly entryCount: number
}

function formatBotRegistryKey(platform: string, botId: string): string {
  return `${encodeURIComponent(platform)}${BOT_REGISTRY_KEY_DELIMITER}${encodeURIComponent(botId)}`
}

/**
 * Authoritative L1 protocol service (`ctx.protocol`) managing registered platform
 * adapters, bot accounts, unified outbound encoding/delivery, and temporary media.
 */
export class ProtocolService extends Service {
  /** Authoritative Cordis service key mounted at `ctx.protocol`. */
  static readonly provide = PROTOCOL_SERVICE_KEY
  /** Protocol service has zero mandatory peer service dependencies. */
  static readonly inject = [] as const

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly adapters = new Set<Adapter>()
  private readonly adapterContexts = new Map<Adapter, Context>()
  private readonly bots = new Map<string, Bot>()
  private readonly botContexts = new Map<string, Context>()
  private readonly mediaStore: TempMediaStore

  /**
   * Construct a new {@link ProtocolService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context.
   * @param options - Optional temporary media store overrides.
   */
  constructor(ctx: Context, options?: ProtocolServiceOptions) {
    super(ctx, ProtocolService.provide)
    this.serviceCtx = ctx
    this.mediaStore = new TempMediaStore(options?.media)
  }

  /**
   * Bind service-level teardown on `serviceCtx.effect` to release any remaining
   * adapters, bots, and temporary media buffers when `ProtocolService` unloads.
   */
  async [Service.init](): Promise<void> {
    this.serviceCtx.effect(() => {
      return async () => {
        await this.disposeAllResources()
      }
    }, PROTOCOL_SERVICE_EFFECT_LABEL)
  }

  /**
   * Register a platform {@link Adapter} bound to the caller's `ctx.effect`.
   *
   * Disposing the returned handle or unloading the caller plugin removes the adapter
   * and invokes `adapter.stop()` cleanly.
   *
   * @param adapter - Platform adapter instance to track.
   * @returns Synchronous idempotent {@link Disposable}.
   */
  registerAdapter(adapter: Adapter): Disposable {
    const callerCtx = this.ctx
    let isDisposed = false
    const disposeEffect = callerCtx.effect(() => {
      this.adapters.add(adapter)
      this.adapterContexts.set(adapter, callerCtx)
      return async () => {
        if (isDisposed) return
        isDisposed = true
        this.adapters.delete(adapter)
        this.adapterContexts.delete(adapter)
        await adapter.stop()
      }
    }, `protocol.registerAdapter(${adapter.platform})`)

    return this.wrapDisposeEffect(disposeEffect, 'failed to stop adapter during dispose', {
      platform: adapter.platform,
    })
  }

  /**
   * Register a platform {@link Bot} bound to the caller's `ctx.effect`.
   *
   * Rejects duplicate active `(platform, botId)` registrations with `PROTO_BOT_CONFLICT`.
   * On caller unload or disposal, transitions the bot `disconnecting -> offline` and
   * removes it from the registry so subsequent sends fail fast with `PROTO_BOT_OFFLINE`.
   *
   * @param bot - Platform bot account instance to register.
   * @returns Synchronous idempotent {@link Disposable}.
   * @throws {ElysiaError} With code `PROTO_BOT_CONFLICT` (HTTP 409) if already registered.
   */
  registerBot(bot: Bot): Disposable {
    const botKey = formatBotRegistryKey(bot.platform, bot.botId)
    if (this.bots.has(botKey)) {
      throw createProtocolError({
        code: ProtocolErrorCode.BOT_CONFLICT,
        message: `Bot ${bot.platform}:${bot.botId} is already registered`,
        httpStatus: HTTP_STATUS_CONFLICT,
        details: { platform: bot.platform, botId: bot.botId },
      })
    }

    const callerCtx = this.ctx
    let isDisposed = false
    const disposeEffect = callerCtx.effect(() => {
      this.bots.set(botKey, bot)
      this.botContexts.set(botKey, callerCtx)
      return () => {
        if (isDisposed) return
        isDisposed = true
        this.unregisterBotRecord(botKey, bot)
      }
    }, `protocol.registerBot(${bot.platform}:${bot.botId})`)

    return this.wrapDisposeEffect(disposeEffect, 'failed to unregister bot during dispose', {
      platform: bot.platform,
      botId: bot.botId,
    })
  }

  /**
   * Look up a registered {@link Bot} by exact `(platform, botId)`.
   *
   * @param platform - Platform identifier.
   * @param botId - Bot account identifier.
   * @returns Registered {@link Bot}, or `undefined` if absent.
   */
  getBot(platform: string, botId: string): Bot | undefined {
    return this.bots.get(formatBotRegistryKey(platform, botId))
  }

  /**
   * Look up the Cordis owner {@link Context} captured when the bot or platform adapter registered.
   *
   * @param platform - Platform identifier.
   * @param botId - Bot account identifier.
   * @returns Captured owner {@link Context}, or `undefined` when unavailable.
   */
  getAdapterContext(platform: string, botId: string): Context | undefined {
    const botCtx = this.botContexts.get(formatBotRegistryKey(platform, botId))
    if (botCtx !== undefined) return botCtx
    for (const [adapter, adapterCtx] of this.adapterContexts) {
      if (adapter.platform === platform) return adapterCtx
    }
    return undefined
  }

  /**
   * Return a frozen read-only snapshot of registered bots matching optional filters.
   *
   * @param filter - Optional platform or status filter criteria.
   * @returns Frozen snapshot array of matching {@link Bot} instances.
   */
  listBots(filter?: ListBotsFilter): readonly Bot[] {
    const matched: Bot[] = []
    for (const bot of this.bots.values()) {
      if (filter?.platform !== undefined && bot.platform !== filter.platform) continue
      if (filter?.status !== undefined && bot.status !== filter.status) continue
      matched.push(bot)
    }
    return Object.freeze(matched)
  }

  /**
   * Return a frozen read-only snapshot of currently registered platform adapters.
   *
   * @returns Frozen array of {@link Adapter} instances.
   */
  listAdapters(): readonly Adapter[] {
    return Object.freeze([...this.adapters])
  }

  /**
   * Validate `target`, locate its registered {@link Bot}, and execute the unified
   * 6-stage outbound {@link MessageEncoder} pipeline.
   *
   * @param target - Persistent delivery {@link ChannelTarget}.
   * @param content - Rich-message {@link Fragment} to send.
   * @param options - Optional delivery, tracing, cancellation, and filter context options.
   * @returns Structured {@link SendResult}.
   * @throws {ElysiaError} `PROTO_INVALID_TARGET` (400) or `PROTO_BOT_OFFLINE` (503).
   */
  async send(target: ChannelTarget, content: Fragment, options?: SendOptions): Promise<SendResult> {
    const { bot, validatedTarget } = this.resolveTargetBot(target)
    return bot.sendMessage(validatedTarget, content, options)
  }

  /**
   * Validate `target`, locate its registered {@link Bot}, and run Stage 2 normalization
   * and capability-based degradation without performing network transmission.
   *
   * @param target - Persistent delivery {@link ChannelTarget}.
   * @param content - Rich-message {@link Fragment} to transform.
   * @param options - Optional quote and skip-degrade options.
   * @returns Frozen capability-degraded {@link Element} list.
   */
  async encode(
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ): Promise<readonly Element[]> {
    const { bot, validatedTarget } = this.resolveTargetBot(target)
    return bot.createEncoder(validatedTarget, options).encode(content)
  }

  /**
   * Register temporary binary media (`internal:media/<opaqueToken>`) tied to both its
   * TTL and the caller plugin's `ctx.effect` lifecycle.
   *
   * @param source - Binary bytes, `Blob`, or `ReadableStream<Uint8Array>`.
   * @param meta - Filename, MIME type, optional TTL, and per-asset byte limit.
   * @returns Frozen {@link TempMediaHandle} whose `dispose()` immediately frees quota.
   */
  async registerMedia(source: TempMediaSource, meta: TempMediaMeta): Promise<TempMediaHandle> {
    // Capture caller context synchronously before awaiting async stream materialization.
    const callerCtx = this.ctx
    const rawHandle = await this.mediaStore.register(source, meta)

    let disposeEffect: () => unknown
    try {
      disposeEffect = callerCtx.effect(() => {
        return () => {
          rawHandle.dispose()
        }
      }, `protocol.registerMedia(${meta.filename})`)
    } catch (error: unknown) {
      rawHandle.dispose()
      throw error
    }

    return Object.freeze({
      uri: rawHandle.uri,
      token: rawHandle.token,
      mime: rawHandle.mime,
      filename: rawHandle.filename,
      size: rawHandle.size,
      expiresAt: rawHandle.expiresAt,
      dispose: () => {
        rawHandle.dispose()
        void Promise.resolve(disposeEffect()).catch(() => undefined)
      },
    })
  }

  /**
   * Resolve an `internal:media/<token>`, `data:` URI, or `http(s):` URL into binary bytes.
   *
   * @param uri - Media URI to load.
   * @param options - Optional cancellation signal and timeout.
   * @returns Decoded {@link ResolvedMedia}.
   */
  async resolveMedia(uri: string, options?: CancellableOptions): Promise<ResolvedMedia> {
    return this.mediaStore.resolve(uri, options)
  }

  /**
   * Inspect current occupancy of the internal temporary media store.
   *
   * @returns Frozen {@link TempMediaStats} snapshot.
   */
  getMediaStats(): TempMediaStats {
    return Object.freeze({
      totalBytes: this.mediaStore.totalBytes,
      entryCount: this.mediaStore.entryCount,
    })
  }

  private wrapDisposeEffect(
    disposeEffect: () => unknown,
    errorMessage: string,
    logFields: Readonly<Record<string, unknown>>,
  ): Disposable {
    return () => {
      void Promise.resolve(disposeEffect()).catch((error: unknown) => {
        this.serviceCtx
          .logger(PROTOCOL_LOGGER_SCOPE)
          .error({ err: error, ...logFields }, errorMessage)
      })
    }
  }

  private resolveTargetBot(target: ChannelTarget): {
    readonly bot: Bot
    readonly validatedTarget: ChannelTarget
  } {
    const validatedTarget = validateChannelTarget(target)
    const bot = this.getBot(validatedTarget.platform, validatedTarget.botId)
    if (bot === undefined) {
      throw createProtocolError({
        code: ProtocolErrorCode.BOT_OFFLINE,
        message: `Bot ${validatedTarget.platform}:${validatedTarget.botId} is not registered or offline`,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
        details: {
          platform: validatedTarget.platform,
          botId: validatedTarget.botId,
        },
      })
    }
    return { bot, validatedTarget }
  }

  private unregisterBotRecord(botKey: string, bot: Bot): void {
    const isActiveStatus = bot.status !== LoginStatus.OFFLINE
    if (isActiveStatus) {
      bot.setStatus(LoginStatus.DISCONNECTING, BOT_UNREGISTERED_REASON)
    }
    if (this.bots.get(botKey) === bot) {
      this.bots.delete(botKey)
      this.botContexts.delete(botKey)
    }
    if (isActiveStatus) {
      bot.setStatus(LoginStatus.OFFLINE, BOT_UNREGISTERED_REASON)
    }
  }

  private async disposeAllResources(): Promise<void> {
    for (const [botKey, bot] of [...this.bots.entries()]) {
      this.unregisterBotRecord(botKey, bot)
    }
    const adaptersSnapshot = [...this.adapters]
    this.adapters.clear()
    this.adapterContexts.clear()
    await Promise.allSettled(adaptersSnapshot.map((adapter) => adapter.stop()))
    this.mediaStore.disposeAll()
  }
}
