/**
 * Unified 6-stage outbound message pipeline (`MessageEncoder`):
 * `prepare -> transform -> waterfall('runtime/before-send') -> visit -> flush -> emit('runtime/after-send')`.
 *
 * Serves as the sole dispatch point in the repository for `runtime/before-send` and
 * `runtime/after-send`, preserving partial message IDs on chunk failures via `AggregateError`.
 */

import type { Bot } from './adapter.ts'
import {
  type DegradedButtonAction,
  degradeElementsForCapabilities,
  type Element,
  ElementType,
  type Fragment,
  h,
} from './elements.ts'
import type {
  OutboundFilterContext,
  OutboundSendContext,
  OutboundSentRecord,
  SendOptions,
  SendOutcome,
  SendResult,
} from './events.ts'
import type { ChannelTarget } from './target.ts'
import { createProtocolError, LoginStatus, ProtocolErrorCode } from './universal.ts'

const BEFORE_SEND_EVENT_NAME = 'runtime/before-send' as const
const AFTER_SEND_EVENT_NAME = 'runtime/after-send' as const
const EMPTY_CONTENT_CANCEL_REASON = 'empty-content'
const DEFAULT_ECHO_HOP = 1
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

function buildEffectiveAbortSignal(options: SendOptions): AbortSignal | undefined {
  const signals: AbortSignal[] = []
  if (options.signal !== undefined) signals.push(options.signal)
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) {
      throw new RangeError(
        `SendOptions.timeoutMs must be a non-negative finite number (received ${String(options.timeoutMs)})`,
      )
    }
    signals.push(AbortSignal.timeout(Math.round(options.timeoutMs)))
  }
  if (signals.length === 0) return undefined
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

function isValidSendOutcome(value: unknown): value is SendOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.cancelled !== 'boolean') return false
  if (candidate.reason !== undefined && typeof candidate.reason !== 'string') return false
  if (candidate.messageIds === undefined) return true
  return (
    Array.isArray(candidate.messageIds) &&
    candidate.messageIds.every((messageId) => typeof messageId === 'string')
  )
}

/**
 * `AggregateError` thrown by {@link MessageEncoder.send} when one or more outbound
 * message chunks fail while earlier chunks may have already succeeded.
 */
export interface PartialSendAggregateError extends AggregateError {
  /** Platform message IDs emitted by chunks that succeeded prior to failure. */
  readonly partialMessageIds: readonly string[]
}

/**
 * Abstract 6-stage outbound message encoder subclassed by each platform adapter.
 */
export abstract class MessageEncoder {
  protected readonly bot: Bot
  protected readonly target: ChannelTarget
  protected readonly options: SendOptions
  protected readonly effectiveSignal: AbortSignal | undefined
  protected readonly results: string[] = []
  protected readonly errors: unknown[] = []
  private degradedActions: DegradedButtonAction[] = []
  private hasEmittedAfterSend = false

  /**
   * Construct a {@link MessageEncoder} bound to a target bot, destination, and send options.
   *
   * @param bot - Target platform {@link Bot}.
   * @param target - Validated destination {@link ChannelTarget}.
   * @param options - Optional cancellation, timeout, quote, tracing, and scope-filter options.
   */
  constructor(bot: Bot, target: ChannelTarget, options: SendOptions = {}) {
    this.bot = bot
    this.target = target
    this.effectiveSignal = buildEffectiveAbortSignal(options)
    this.options =
      this.effectiveSignal !== undefined && this.effectiveSignal !== options.signal
        ? { ...options, signal: this.effectiveSignal }
        : options
  }

  /**
   * Run only Stage 2 normalization and capability-based degradation without sending.
   *
   * @param fragment - Rich-message {@link Fragment} to transform.
   * @returns Frozen capability-safe {@link Element} list.
   */
  async encode(fragment: Fragment): Promise<readonly Element[]> {
    const transformed = await this.transform(fragment)
    return Object.freeze(transformed)
  }

  /**
   * Execute the complete 6-stage outbound delivery pipeline.
   *
   * @param fragment - Rich-message {@link Fragment} to send.
   * @returns Structured {@link SendResult} detailing sent message IDs or cancellation.
   * @throws {PartialSendAggregateError} When one or more chunk visits/flushes fail or abort mid-send.
   */
  async send(fragment: Fragment): Promise<SendResult> {
    await this.prepare()
    const elements = await this.transform(fragment)
    const echoHop = this.options.echoHop ?? DEFAULT_ECHO_HOP
    const sendContext: OutboundSendContext = {
      target: this.target,
      bot: this.bot,
      elements,
      options: this.options,
      traceId: this.options.traceId,
      echoHop,
    }

    const filterContext = this.options.filterContext
    const rawOutcome = await this.dispatchBeforeSend(filterContext, sendContext, () =>
      this.executeEncodeAndFlush(sendContext, filterContext, echoHop),
    )
    const outcome = this.assertValidBeforeSendOutcome(
      rawOutcome,
      sendContext,
      filterContext,
      echoHop,
    )

    const messageIds = outcome.messageIds ?? []
    if (!outcome.cancelled && messageIds.length > 0) {
      this.emitAfterSendOnce(filterContext, sendContext, messageIds, echoHop)
    }

    return Object.freeze({
      messageIds,
      cancelled: outcome.cancelled,
      cancelReason: outcome.reason,
      chunksSent: messageIds.length,
    })
  }

  /**
   * Stage 1: verify cancellation state and bot online readiness before encoding.
   */
  protected async prepare(): Promise<void> {
    this.effectiveSignal?.throwIfAborted()
    if (this.bot.status !== LoginStatus.ONLINE) {
      throw createProtocolError({
        code: ProtocolErrorCode.BOT_OFFLINE,
        message: `Bot ${this.bot.platform}:${this.bot.botId} is ${this.bot.status}`,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
        details: {
          platform: this.bot.platform,
          botId: this.bot.botId,
          status: this.bot.status,
        },
      })
    }
  }

  /**
   * Stage 2: normalize input fragments, apply explicit `quoteMessageId`, and degrade
   * unsupported elements deterministically against `bot.capabilities`.
   *
   * @param fragment - Raw outbound {@link Fragment}.
   * @returns Mutable transformed {@link Element} array.
   */
  protected async transform(fragment: Fragment): Promise<Element[]> {
    const normalized = [...h.normalize(fragment)]
    const hasExistingQuote = normalized.some((element) => element.type === ElementType.QUOTE)
    if (this.options.quoteMessageId !== undefined && !hasExistingQuote) {
      normalized.unshift(h.quote(this.options.quoteMessageId))
    }
    this.degradedActions = []
    if (this.options.skipDegrade) return normalized
    return degradeElementsForCapabilities(normalized, this.bot.capabilities, {
      platform: this.bot.platform,
      degradedActions: this.degradedActions,
    })
  }

  /** Stage 4: platform subclass translates one AST element into its outbound buffer. */
  protected abstract visit(element: Element): Promise<void>

  /** Stage 5: platform subclass dispatches the current buffer and pushes message IDs into `results`. */
  protected abstract flush(): Promise<void>

  /**
   * Fault-isolating flush wrapper used for intermediate and final chunks so one chunk
   * failure is collected into `errors` without discarding previously sent `results`.
   */
  protected async safeFlush(): Promise<void> {
    try {
      await this.flush()
    } catch (error: unknown) {
      this.errors.push(error)
    }
  }

  private async executeEncodeAndFlush(
    sendContext: OutboundSendContext,
    filterContext: OutboundFilterContext | undefined,
    echoHop: number,
  ): Promise<SendOutcome> {
    if (sendContext.elements.length === 0) {
      return { cancelled: true, reason: EMPTY_CONTENT_CANCEL_REASON, messageIds: [] }
    }
    const visitCompleted = await this.visitElementsSafely(sendContext.elements)
    if (visitCompleted) {
      await this.safeFlush()
    }

    if (this.errors.length > 0) {
      const partialMessageIds = Object.freeze([...this.results])
      if (partialMessageIds.length > 0) {
        this.emitAfterSendOnce(filterContext, sendContext, partialMessageIds, echoHop)
      }
      throw this.createPartialSendAggregateError(partialMessageIds)
    }

    return { cancelled: false, messageIds: Object.freeze([...this.results]) }
  }

  private async visitElementsSafely(elements: readonly Element[]): Promise<boolean> {
    try {
      for (const element of elements) {
        this.effectiveSignal?.throwIfAborted()
        await this.visit(element)
      }
      this.effectiveSignal?.throwIfAborted()
      return true
    } catch (error: unknown) {
      this.errors.push(error)
      return false
    }
  }

  private createPartialSendAggregateError(
    partialMessageIds: readonly string[],
  ): PartialSendAggregateError {
    const aggregate = new AggregateError(
      this.errors,
      `MessageEncoder failed with ${this.errors.length} chunk error(s); partialMessageIds=${partialMessageIds.join(',')}`,
    ) as PartialSendAggregateError
    Object.defineProperty(aggregate, 'partialMessageIds', {
      value: partialMessageIds,
      enumerable: true,
      writable: false,
    })
    return aggregate
  }

  private assertValidBeforeSendOutcome(
    rawOutcome: unknown,
    sendContext: OutboundSendContext,
    filterContext: OutboundFilterContext | undefined,
    echoHop: number,
  ): SendOutcome {
    if (isValidSendOutcome(rawOutcome)) return rawOutcome
    const partialMessageIds = Object.freeze([...this.results])
    if (partialMessageIds.length > 0) {
      this.emitAfterSendOnce(filterContext, sendContext, partialMessageIds, echoHop)
    }
    throw createProtocolError({
      code: ProtocolErrorCode.UPSTREAM_FAILED,
      message:
        'Invalid SendOutcome returned by runtime/before-send interceptor; ensure listeners return await next() or { cancelled: true, reason }',
      httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      retryable: false,
      details: {
        receivedType: rawOutcome === null ? 'null' : typeof rawOutcome,
        partialMessageIds,
      },
    })
  }

  private dispatchBeforeSend(
    filterContext: OutboundFilterContext | undefined,
    sendContext: OutboundSendContext,
    innerSend: () => Promise<SendOutcome>,
  ): Promise<SendOutcome> {
    if (filterContext !== undefined) {
      return this.bot.ctx.waterfall(filterContext, BEFORE_SEND_EVENT_NAME, sendContext, innerSend)
    }
    return this.bot.ctx.waterfall(BEFORE_SEND_EVENT_NAME, sendContext, innerSend)
  }

  private emitAfterSendOnce(
    filterContext: OutboundFilterContext | undefined,
    sendContext: OutboundSendContext,
    messageIds: readonly string[],
    echoHop: number,
  ): void {
    if (this.hasEmittedAfterSend || messageIds.length === 0) return
    this.hasEmittedAfterSend = true
    const record: OutboundSentRecord = {
      target: this.target,
      messageIds,
      elements: sendContext.elements,
      echoHop,
      traceId: this.options.traceId,
      sessionId: this.options.sessionId,
      ...(this.degradedActions.length > 0
        ? { degradedActions: Object.freeze([...this.degradedActions]) }
        : {}),
      timestamp: Date.now(),
    }
    if (filterContext !== undefined) {
      this.bot.ctx.emit(filterContext, AFTER_SEND_EVENT_NAME, record)
      return
    }
    this.bot.ctx.emit(AFTER_SEND_EVENT_NAME, record)
  }
}
