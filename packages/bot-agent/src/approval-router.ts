/**
 * Cross-channel async approval router (`@elysia-ai/bot-agent`):
 * - Listens to `agent/approval-requested` and dispatches interactive approval cards to the
 *   originating channel and/or admin DMs via `ChannelRateLimiter` + `ctx.runtime.send`.
 * - Enforces per-`(approvalId, adminUserId)` and cooldown-window admin notification dedup.
 * - Verifies live actor permissions (`agent:approval.resolve`) on `protocol/interaction`
 *   button clicks and quoted text replies before invoking `ctx.agent.resolveApproval()`.
 * - Synchronizes terminal status (removing/withdrawing buttons) across ALL dispatched
 *   cards upon `agent/approval-resolved` with zero direct database writes.
 */

import {
  AgentEventName,
  type ApprovalRequestEvent,
  ApprovalResolutionSource,
  type ApprovalResolvedEvent,
  type ToolRiskLevel,
} from '@elysia-ai/agent'
import {
  type Context,
  createSecretRedactor,
  type Disposable,
  isPlainRecord,
  type SecretRedactor,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import {
  type Bot,
  type ChannelTarget,
  type Element,
  h,
  type InteractionEvent,
  InteractionKind,
  serializeChannelTargetKey,
} from '@elysia-ai/protocol'
import {
  DefaultTier,
  type InboundSession,
  type PermissionPrincipal,
  type PermissionScope,
} from '@elysia-ai/runtime'
import { isPrincipalBlocked, resolveGuestRank, resolveLevelIdForRank } from './bridge.ts'
import {
  ApprovalNotifyMode,
  type BotAgentFusionConfig,
  DEFAULT_APPROVAL_DEDUP_WINDOW_MS,
} from './config.ts'
import type { ChannelRateLimiter } from './im-chunker.ts'

/** Authoritative permission capability required to approve or reject pending Agent tools. */
export const APPROVAL_RESOLVE_CAPABILITY = 'agent:approval.resolve' as const

/** Canonical prefix identifying interactive approval button action IDs. */
export const APPROVAL_BUTTON_ACTION_PREFIX = 'fusion:approval:' as const

const APPROVAL_ROUTER_LOGGER_SCOPE = 'bot-agent:approval-router'
const PROTOCOL_INTERACTION_EVENT = 'protocol/interaction' as const
const MESSAGE_UPDATE_FEATURE = 'message.update' as const
const APPROVE_VERB = 'approve' as const
const REJECT_VERB = 'reject' as const
const APPROVAL_STATUS_APPROVED = 'approved' as const
const APPROVAL_STATUS_REJECTED = 'rejected' as const
const APPROVAL_STATUS_EXPIRED = 'expired' as const
const DIRECT_CONVERSATION_PREFIX = 'dm:'
const MAX_ARGS_PREVIEW_CHARS = 300
const ARGS_TRUNCATION_SUFFIX = '...'
const MAX_TRACKED_APPROVALS = 512
const MAX_TRACKED_RESOLVED_HISTORY = 256
const MAX_TRACKED_ADMIN_WINDOWS = 512
const CHANNEL_KEY_DELIMITER = ':'
const APPROVAL_DENIED_NOTICE = '权限不足：仅授权管理员可审批此工具请求。'
const APPROVAL_ALREADY_RESOLVED_NOTICE = '该审批请求已由其他终端处理或已过期。'

// Linear single-pass patterns (zero nested quantifiers) supplementing kernel SecretRedactor.
const INLINE_KEY_VALUE_SECRET_PATTERN =
  /\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"<>]+)/gi
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g

const APPROVE_TEXT_KEYWORDS: ReadonlySet<string> = new Set([
  '批准',
  '同意',
  '通过',
  'approve',
  'approved',
  'yes',
  '/act 1',
])
const REJECT_TEXT_KEYWORDS: ReadonlySet<string> = new Set([
  '拒绝',
  '不同意',
  '驳回',
  'reject',
  'rejected',
  'no',
  '/act 2',
])

/**
 * Target destination describing one administrator's DM channel for approval notifications.
 */
export interface AdminApprovalTarget {
  /** Unified internal administrator user ID (`users.id`). */
  readonly adminUserId: string
  /** Persistent DM channel target used to notify this administrator. */
  readonly target: ChannelTarget
}

/**
 * Callback resolving admin DM targets when `notifyMode` is `'admin_dm'` or `'both'`.
 */
export type AdminApprovalTargetResolver = (
  event: ApprovalRequestEvent,
  originTarget: ChannelTarget | null,
) => Promise<readonly AdminApprovalTarget[]> | readonly AdminApprovalTarget[]

/**
 * Record of a single approval card message dispatched to a channel or admin DM.
 */
export interface DispatchedApprovalCard {
  readonly approvalId: string
  readonly target: ChannelTarget
  readonly messageId: string
  readonly kind: 'channel' | 'dm'
  readonly toolName: string
  readonly riskLevel: ToolRiskLevel
  readonly adminUserId?: string
}

/** Terminal approval status string mirrored from `ApprovalResolvedEvent['status']`. */
export type ResolvedApprovalStatus = ApprovalResolvedEvent['status']

/**
 * Outcome recorded when a dispatched approval card is synchronized upon terminal resolution.
 */
export interface ApprovalCardSyncRecord {
  readonly approvalId: string
  readonly target: ChannelTarget
  readonly messageId: string
  readonly kind: 'channel' | 'dm'
  readonly method: 'edit' | 'fallback_send'
  readonly status: ResolvedApprovalStatus
  readonly terminalText: string
}

/**
 * Construction dependencies accepted by {@link ApprovalRouter} and {@link createApprovalRouter}.
 */
export interface ApprovalRouterOptions {
  /** Owning Cordis context providing `agent`, `runtime`, `protocol`, `identity`, `permissions`. */
  readonly ctx: Context
  /** Shared channel outbound rate limiter governing all card sends and edits. */
  readonly rateLimiter: ChannelRateLimiter
  /** Approval relay configuration (`notifyMode` and `adminDedupWindowMs`). */
  readonly config?: Partial<BotAgentFusionConfig['approvalRelay']>
  /** Optional resolver returning admin DM targets for `admin_dm` / `both` modes. */
  readonly resolveAdminTargets?: AdminApprovalTargetResolver
  /** Optional resolver returning the live {@link ChannelTarget} (preserving `guildId`) for an active session. */
  readonly resolveSessionTarget?: (sessionId: string) => ChannelTarget | null
  /** Optional {@link SecretRedactor} scrubbing secrets from argument previews on cards (defaults to `createSecretRedactor()`). */
  readonly redactor?: SecretRedactor
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

interface ParsedButtonAction {
  readonly decision: 'approved' | 'rejected'
  readonly approvalId: string
}

interface BotWithInteractionReply extends Bot {
  replyInteraction?(
    interactionId: string,
    content: string,
    options?: { readonly interactionToken?: string },
  ): Promise<void>
}

/**
 * Format the canonical interactive button `actionId` for an approval decision.
 *
 * @param decision - Target approval outcome (`'approved'` or `'rejected'`).
 * @param approvalId - Persisted `agent_approvals.id`.
 * @returns Canonical `fusion:approval:<verb>:<approvalId>` identifier.
 */
export function formatApprovalButtonActionId(
  decision: 'approved' | 'rejected',
  approvalId: string,
): string {
  const verb = decision === 'approved' ? APPROVE_VERB : REJECT_VERB
  return `${APPROVAL_BUTTON_ACTION_PREFIX}${verb}:${approvalId}`
}

/**
 * Parse a `protocol/interaction` button `actionId` emitted by {@link ApprovalRouter}.
 *
 * @param actionId - Raw button action identifier from {@link InteractionEvent}.
 * @returns Parsed `{ decision, approvalId }`, or `null` if unrelated to approvals.
 */
export function parseApprovalButtonActionId(actionId: string): ParsedButtonAction | null {
  if (!actionId.startsWith(APPROVAL_BUTTON_ACTION_PREFIX)) return null
  const remainder = actionId.slice(APPROVAL_BUTTON_ACTION_PREFIX.length)
  const sepIndex = remainder.indexOf(CHANNEL_KEY_DELIMITER)
  if (sepIndex <= 0) return null

  const verb = remainder.slice(0, sepIndex)
  const approvalId = remainder.slice(sepIndex + 1).trim()
  if (approvalId.length === 0) return null

  if (verb === APPROVE_VERB) {
    return Object.freeze({ decision: 'approved', approvalId })
  }
  if (verb === REJECT_VERB) {
    return Object.freeze({ decision: 'rejected', approvalId })
  }
  return null
}

function buildChannelDedupeKey(target: ChannelTarget): string {
  return [
    encodeURIComponent(target.platform),
    encodeURIComponent(target.botId),
    encodeURIComponent(target.channelId),
  ].join(CHANNEL_KEY_DELIMITER)
}

function buildCardMessageIndexKey(target: ChannelTarget, messageId: string): string {
  return `${buildChannelDedupeKey(target)}${CHANNEL_KEY_DELIMITER}${encodeURIComponent(messageId)}`
}

function isMatchingCardTarget(cardTarget: ChannelTarget, inboundTarget: ChannelTarget): boolean {
  if (serializeChannelTargetKey(cardTarget) === serializeChannelTargetKey(inboundTarget)) {
    return true
  }
  return (
    cardTarget.guildId === undefined &&
    cardTarget.isDirect === inboundTarget.isDirect &&
    (cardTarget.threadId ?? '') === (inboundTarget.threadId ?? '')
  )
}

function refreshMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
}

function hasKeyInApprovalSet(
  buckets: ReadonlyMap<string, ReadonlySet<string>>,
  approvalId: string,
  entryKey: string,
): boolean {
  return buckets.get(approvalId)?.has(entryKey) === true
}

function addKeyToApprovalSet(
  buckets: Map<string, Set<string>>,
  approvalId: string,
  entryKey: string,
): void {
  const bucket = buckets.get(approvalId) ?? new Set<string>()
  bucket.add(entryKey)
  refreshMapEntry(buckets, approvalId, bucket)
}

function scrubInlineSecretString(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(INLINE_KEY_VALUE_SECRET_PATTERN, `$1${VALUE_REDACTED_MARKER}`)
    .replace(SK_TOKEN_PATTERN, VALUE_REDACTED_MARKER)
}

function scrubInlineSecretTree(value: unknown): unknown {
  if (typeof value === 'string') return scrubInlineSecretString(value)
  if (Array.isArray(value)) return value.map((item) => scrubInlineSecretTree(item))
  if (!isPlainRecord(value)) return value
  const output: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    output[key] = scrubInlineSecretTree(entryValue)
  }
  return output
}

function redactCardText(text: string, redactor: SecretRedactor): string {
  return scrubInlineSecretString(redactor.redactString(text))
}

function formatArgsPreview(
  normalizedArgs: Readonly<Record<string, unknown>>,
  redactor: SecretRedactor,
): string {
  const safeArgs = scrubInlineSecretTree(redactor.redactValue(normalizedArgs))
  const serialized = JSON.stringify(safeArgs)
  if (serialized.length <= MAX_ARGS_PREVIEW_CHARS) return serialized
  return `${serialized.slice(0, MAX_ARGS_PREVIEW_CHARS)}${ARGS_TRUNCATION_SUFFIX}`
}

function buildApprovalCardElements(
  event: ApprovalRequestEvent,
  redactor: SecretRedactor,
): readonly Element[] {
  const riskBadge = event.riskLevel.toUpperCase()
  const argsPreview = formatArgsPreview(event.normalizedArgs, redactor)
  const justificationLine =
    event.justification && event.justification.trim().length > 0
      ? `\n说明: ${redactCardText(event.justification.trim(), redactor)}`
      : ''
  const headerText =
    `[需要审批][${riskBadge}] 工具 ${event.toolName}\n` +
    `审批单号: ${event.approvalId}\n` +
    `参数: ${argsPreview}${justificationLine}`

  return Object.freeze([
    h.text(headerText),
    h.button({
      id: formatApprovalButtonActionId('approved', event.approvalId),
      type: 'action',
      label: '批准 / Approve',
      style: 'primary',
    }),
    h.button({
      id: formatApprovalButtonActionId('rejected', event.approvalId),
      type: 'action',
      label: '拒绝 / Reject',
      style: 'danger',
    }),
  ])
}

function formatTerminalApprovalText(
  event: ApprovalResolvedEvent,
  redactor: SecretRedactor,
): string {
  const actor = event.resolvedByUserId ?? 'system'
  const reasonSuffix =
    event.reason && event.reason.trim().length > 0
      ? ` (${redactCardText(event.reason.trim(), redactor)})`
      : ''

  if (event.status === APPROVAL_STATUS_APPROVED) {
    return `✅ 审批已通过 [${event.toolName}] (操作人: ${actor}${reasonSuffix})`
  }
  if (event.status === APPROVAL_STATUS_REJECTED) {
    return `❌ 审批已拒绝 [${event.toolName}] (操作人: ${actor}${reasonSuffix})`
  }
  if (event.status === APPROVAL_STATUS_EXPIRED) {
    return `⏱️ 审批已超时失效 [${event.toolName}]`
  }
  return `🚫 审批已取消 [${event.toolName}]${reasonSuffix}`
}

function parseReplyApprovalDecision(rawText: string): 'approved' | 'rejected' | null {
  const normalized = rawText.trim().replace(/\s+/g, ' ').toLowerCase()
  if (APPROVE_TEXT_KEYWORDS.has(normalized)) return 'approved'
  if (REJECT_TEXT_KEYWORDS.has(normalized)) return 'rejected'
  return null
}

function canBotEditInPlace(bot: Bot | undefined): bot is Bot {
  if (bot === undefined) return false
  return bot.capabilities.streamingEdit || bot.features.includes(MESSAGE_UPDATE_FEATURE)
}

/**
 * Cross-channel asynchronous approval router coordinating approval card dispatch,
 * administrator reminder deduplication, permission-guarded callbacks, and CAS winner
 * card synchronization across channels and DMs.
 */
export class ApprovalRouter {
  private readonly ctx: Context
  private readonly rateLimiter: ChannelRateLimiter
  private readonly notifyMode: ApprovalNotifyMode
  private readonly adminDedupWindowMs: number
  private readonly resolveAdminTargets: AdminApprovalTargetResolver | undefined
  private readonly resolveSessionTarget: ((sessionId: string) => ChannelTarget | null) | undefined
  private readonly redactor: SecretRedactor
  private readonly now: () => number

  private readonly trackedApprovals = new Set<string>()
  private readonly dispatchedByApproval = new Map<string, DispatchedApprovalCard[]>()
  private readonly cardByMessageKey = new Map<string, DispatchedApprovalCard>()
  private readonly originTargetByApproval = new Map<string, ChannelTarget>()
  private readonly syncRecordsByApproval = new Map<string, ApprovalCardSyncRecord[]>()
  private readonly resolvedEventsByApproval = new Map<string, ApprovalResolvedEvent>()
  private readonly syncedCardKeys = new Map<string, Set<string>>()
  private readonly dispatchedChannelKeys = new Map<string, Set<string>>()
  private readonly notifiedAdminApprovalKeys = new Map<string, Set<string>>()
  private readonly inFlightAdminApprovalKeys = new Set<string>()
  private readonly adminWindowLastSentAt = new Map<string, number>()
  private readonly pendingTasks = new Set<Promise<void>>()
  private readonly disposers: Disposable[] = []
  private isDisposed = false

  /**
   * Construct and immediately attach an {@link ApprovalRouter}.
   *
   * @param options - Context, rate limiter, relay config, admin resolver, redactor, and clock.
   */
  constructor(options: ApprovalRouterOptions) {
    this.ctx = options.ctx
    this.rateLimiter = options.rateLimiter
    this.notifyMode = options.config?.notifyMode ?? ApprovalNotifyMode.CHANNEL_CARD
    this.adminDedupWindowMs = options.config?.adminDedupWindowMs ?? DEFAULT_APPROVAL_DEDUP_WINDOW_MS
    this.resolveAdminTargets = options.resolveAdminTargets
    this.resolveSessionTarget = options.resolveSessionTarget
    this.redactor = options.redactor ?? createSecretRedactor()
    this.now = options.now ?? Date.now
    this.attach()
  }

  /**
   * Inspect all approval cards currently tracked for `approvalId`.
   *
   * @param approvalId - Persisted approval identifier.
   * @returns Frozen list of dispatched {@link DispatchedApprovalCard} entries.
   */
  getDispatchedCards(approvalId: string): readonly DispatchedApprovalCard[] {
    return Object.freeze([...(this.dispatchedByApproval.get(approvalId) ?? [])])
  }

  /**
   * Inspect all terminal card synchronization receipts recorded for `approvalId`.
   *
   * @param approvalId - Persisted approval identifier.
   * @returns Frozen list of {@link ApprovalCardSyncRecord} entries.
   */
  getSyncRecords(approvalId: string): readonly ApprovalCardSyncRecord[] {
    return Object.freeze([...(this.syncRecordsByApproval.get(approvalId) ?? [])])
  }

  /**
   * Wait until all currently in-flight approval dispatch, interaction, and card-sync tasks settle.
   */
  async flushPendingTasks(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled([...this.pendingTasks])
    }
  }

  /**
   * Attempt to resolve a pending approval when a user replies directly to a tracked
   * approval card message with an approve/reject keyword on non-button IM platforms.
   *
   * @param session - Inbound runtime chat session.
   * @returns `true` if the message targeted a tracked approval card and was handled.
   */
  async tryHandleTextReplyApproval(session: InboundSession): Promise<boolean> {
    if (this.isDisposed || session.isSelf || session.isBot) return false
    const quotedId = session.rawEvent.message.quote?.id
    if (!quotedId) return false

    const matchedCard = this.findTrackedCardByMessageId(session.target, quotedId)
    if (matchedCard === null) return false

    const decision =
      parseReplyApprovalDecision(h.toPlainText(session.elements, { includeAt: false })) ??
      parseReplyApprovalDecision(
        session.strippedText.length > 0 ? session.strippedText : session.text,
      )
    if (decision === null) return false

    const scope = await this.resolveApprovalPermissionScope(matchedCard.approvalId, session.target)
    const isAuthorized =
      !isPrincipalBlocked(session.principal) &&
      (await this.ctx.permissions.check(session.principal, APPROVAL_RESOLVE_CAPABILITY, scope))

    if (!isAuthorized) {
      await this.sendRateLimitedNotice(session.target, APPROVAL_DENIED_NOTICE, session.messageId)
      return true
    }

    const outcome = await this.ctx.agent.resolveApproval({
      approvalId: matchedCard.approvalId,
      decision,
      resolvedByUserId: session.principal.userId ?? session.platformUid,
      source: ApprovalResolutionSource.CHAT,
    })
    if (outcome.status === 'already_resolved_or_expired') {
      await this.sendRateLimitedNotice(
        session.target,
        APPROVAL_ALREADY_RESOLVED_NOTICE,
        session.messageId,
      )
    }
    return true
  }

  /**
   * Detach all event listeners, unregister the approval capability, and clear in-memory maps.
   */
  dispose(): void {
    if (this.isDisposed) return
    this.isDisposed = true
    for (const off of this.disposers.splice(0).reverse()) {
      off()
    }
    this.trackedApprovals.clear()
    this.dispatchedByApproval.clear()
    this.cardByMessageKey.clear()
    this.originTargetByApproval.clear()
    this.syncRecordsByApproval.clear()
    this.resolvedEventsByApproval.clear()
    this.syncedCardKeys.clear()
    this.dispatchedChannelKeys.clear()
    this.notifiedAdminApprovalKeys.clear()
    this.inFlightAdminApprovalKeys.clear()
    this.adminWindowLastSentAt.clear()
  }

  private attach(): void {
    if (typeof this.ctx.permissions.registerCapability === 'function') {
      this.disposers.push(
        this.ctx.permissions.registerCapability({
          id: APPROVAL_RESOLVE_CAPABILITY,
          description: 'Approve or reject pending Agent tool execution approvals',
          defaultTier: DefaultTier.ADMIN,
        }),
      )
    }
    this.disposers.push(
      this.ctx.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
        this.trackTask(this.handleApprovalRequested(event))
      }),
      this.ctx.on(PROTOCOL_INTERACTION_EVENT, (event) => {
        this.trackTask(this.handleInteractionEvent(event))
      }),
      this.ctx.on(AgentEventName.APPROVAL_RESOLVED, (event) => {
        this.trackTask(this.handleApprovalResolved(event))
      }),
    )
  }

  private trackTask(promise: Promise<void>): void {
    const guarded = promise
      .catch((error: unknown) => {
        this.ctx
          .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
          .warn({ err: error }, 'approval router async handler failed')
      })
      .finally(() => {
        this.pendingTasks.delete(guarded)
      })
    this.pendingTasks.add(guarded)
  }

  private async handleApprovalRequested(event: ApprovalRequestEvent): Promise<void> {
    if (this.isDisposed || this.resolvedEventsByApproval.has(event.approvalId)) return
    const originTarget = await this.resolveOriginTarget(event.sessionId)
    if (this.isDisposed || this.resolvedEventsByApproval.has(event.approvalId)) return
    this.touchTrackedApproval(event.approvalId)
    if (originTarget !== null) {
      refreshMapEntry(this.originTargetByApproval, event.approvalId, originTarget)
    }
    const elements = buildApprovalCardElements(event, this.redactor)
    const tasks: Promise<void>[] = []

    const shouldSendChannelCard =
      originTarget !== null &&
      (this.notifyMode === ApprovalNotifyMode.CHANNEL_CARD ||
        this.notifyMode === ApprovalNotifyMode.BOTH)
    if (shouldSendChannelCard) {
      tasks.push(this.dispatchChannelCard(event, originTarget, elements))
    }

    const shouldSendAdminDm =
      this.notifyMode === ApprovalNotifyMode.ADMIN_DM || this.notifyMode === ApprovalNotifyMode.BOTH
    if (shouldSendAdminDm) {
      if (this.resolveAdminTargets !== undefined) {
        tasks.push(this.dispatchAdminDmCards(event, originTarget, elements))
      } else {
        this.ctx
          .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
          .warn(
            { approvalId: event.approvalId, notifyMode: this.notifyMode, toolName: event.toolName },
            'admin_dm approval notification skipped: no resolveAdminTargets resolver configured',
          )
      }
    }

    await Promise.allSettled(tasks)
  }

  private async resolveOriginTarget(sessionId: string): Promise<ChannelTarget | null> {
    const liveTarget = this.resolveSessionTarget?.(sessionId) ?? null
    if (liveTarget !== null) return liveTarget

    const session = await this.ctx.agent.getSession(sessionId)
    if (session === null) return null
    return Object.freeze({
      platform: session.route.platform,
      botId: session.route.botId,
      channelId: session.route.channelId,
      isDirect: session.conversationKey.startsWith(DIRECT_CONVERSATION_PREFIX),
      threadId: session.route.threadId ?? undefined,
    })
  }

  private async dispatchChannelCard(
    event: ApprovalRequestEvent,
    target: ChannelTarget,
    elements: readonly Element[],
  ): Promise<void> {
    if (this.resolvedEventsByApproval.has(event.approvalId)) return
    const channelKey = buildChannelDedupeKey(target)
    if (hasKeyInApprovalSet(this.dispatchedChannelKeys, event.approvalId, channelKey)) return
    this.touchTrackedApproval(event.approvalId)
    addKeyToApprovalSet(this.dispatchedChannelKeys, event.approvalId, channelKey)

    const result = await this.rateLimiter.schedule(target, () =>
      this.ctx.runtime.send(target, elements, { sessionId: event.sessionId }),
    )
    if (result.cancelled || result.messageIds.length === 0) return

    for (const messageId of result.messageIds) {
      const card: DispatchedApprovalCard = Object.freeze({
        approvalId: event.approvalId,
        target,
        messageId,
        kind: 'channel',
        toolName: event.toolName,
        riskLevel: event.riskLevel,
      })
      await this.registerCardOrSyncIfResolved(card)
    }
  }

  private async dispatchAdminDmCards(
    event: ApprovalRequestEvent,
    originTarget: ChannelTarget | null,
    elements: readonly Element[],
  ): Promise<void> {
    if (this.resolveAdminTargets === undefined) return
    const adminTargets = await this.resolveAdminTargets(event, originTarget)
    if (adminTargets.length === 0) {
      this.ctx
        .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
        .warn(
          { approvalId: event.approvalId, notifyMode: this.notifyMode, toolName: event.toolName },
          'admin_dm approval notification resolved zero reachable admin targets',
        )
      if (this.notifyMode === ApprovalNotifyMode.ADMIN_DM && originTarget !== null) {
        await this.dispatchChannelCard(event, originTarget, elements)
      }
      return
    }
    const originKey = originTarget ? buildChannelDedupeKey(originTarget) : event.sessionId
    const nowMs = this.now()
    let deliveredCount = 0
    let attemptedCount = 0

    await Promise.allSettled(
      adminTargets.map(async (adminTarget) => {
        if (!this.canNotifyAdminNow(event.approvalId, originKey, adminTarget.adminUserId, nowMs)) {
          return
        }
        const inFlightKey = `${event.approvalId}:${adminTarget.adminUserId}`
        this.inFlightAdminApprovalKeys.add(inFlightKey)
        attemptedCount += 1
        try {
          const result = await this.rateLimiter.schedule(adminTarget.target, () =>
            this.ctx.runtime.send(adminTarget.target, elements, { sessionId: event.sessionId }),
          )
          if (result.cancelled || result.messageIds.length === 0) {
            this.ctx.logger(APPROVAL_ROUTER_LOGGER_SCOPE).warn(
              {
                approvalId: event.approvalId,
                adminUserId: adminTarget.adminUserId,
                cancelled: result.cancelled,
                reason: result.reason,
              },
              'admin DM approval card delivery returned cancelled or empty messageIds',
            )
            return
          }
          deliveredCount += 1
          this.touchTrackedApproval(event.approvalId)
          addKeyToApprovalSet(
            this.notifiedAdminApprovalKeys,
            event.approvalId,
            adminTarget.adminUserId,
          )
          const windowKey = `${originKey}:${adminTarget.adminUserId}`
          this.recordAdminWindow(windowKey, this.now())
          for (const messageId of result.messageIds) {
            const card: DispatchedApprovalCard = Object.freeze({
              approvalId: event.approvalId,
              target: adminTarget.target,
              messageId,
              kind: 'dm',
              toolName: event.toolName,
              riskLevel: event.riskLevel,
              adminUserId: adminTarget.adminUserId,
            })
            await this.registerCardOrSyncIfResolved(card)
          }
        } catch (error: unknown) {
          this.ctx
            .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
            .warn(
              { err: error, approvalId: event.approvalId, adminUserId: adminTarget.adminUserId },
              'admin DM approval card delivery failed',
            )
        } finally {
          this.inFlightAdminApprovalKeys.delete(inFlightKey)
        }
      }),
    )

    if (
      this.notifyMode === ApprovalNotifyMode.ADMIN_DM &&
      attemptedCount > 0 &&
      deliveredCount === 0 &&
      originTarget !== null
    ) {
      this.ctx
        .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
        .warn(
          { approvalId: event.approvalId, toolName: event.toolName },
          'all admin_dm deliveries failed; falling back to origin channel approval card',
        )
      await this.dispatchChannelCard(event, originTarget, elements)
    }
  }

  private canNotifyAdminNow(
    approvalId: string,
    originKey: string,
    adminUserId: string,
    nowMs: number,
  ): boolean {
    this.pruneExpiredAdminWindows(nowMs)
    const inFlightKey = `${approvalId}:${adminUserId}`
    if (
      this.resolvedEventsByApproval.has(approvalId) ||
      this.inFlightAdminApprovalKeys.has(inFlightKey) ||
      hasKeyInApprovalSet(this.notifiedAdminApprovalKeys, approvalId, adminUserId)
    ) {
      return false
    }
    // R3-N7: In `admin_dm` mode there is no channel card, so never suppress distinct approvals
    // within `adminDedupWindowMs` (window throttling applies only to redundant `both` reminders).
    if (this.notifyMode === ApprovalNotifyMode.BOTH) {
      const windowKey = `${originKey}:${adminUserId}`
      if (this.adminWindowLastSentAt.has(windowKey)) {
        return false
      }
    }
    return true
  }

  private async registerCardOrSyncIfResolved(card: DispatchedApprovalCard): Promise<void> {
    if (this.isDisposed) return
    this.touchTrackedApproval(card.approvalId)
    const list = this.dispatchedByApproval.get(card.approvalId) ?? []
    list.push(card)
    refreshMapEntry(this.dispatchedByApproval, card.approvalId, list)
    refreshMapEntry(
      this.cardByMessageKey,
      buildCardMessageIndexKey(card.target, card.messageId),
      card,
    )

    const resolvedEvent = this.resolvedEventsByApproval.get(card.approvalId)
    if (resolvedEvent !== undefined) {
      await this.syncSingleCardToTerminal(card, resolvedEvent)
    }
  }

  private async resolveApprovalPermissionScope(
    approvalId: string,
    fallbackTarget: ChannelTarget,
  ): Promise<PermissionScope> {
    const cached = this.originTargetByApproval.get(approvalId)
    if (cached !== undefined) {
      return {
        platform: cached.platform,
        guildId: cached.guildId ?? null,
        channelId: cached.channelId,
      }
    }
    const record = await this.ctx.agent.getApproval(approvalId)
    const resolved = record !== null ? await this.resolveOriginTarget(record.sessionId) : null
    const scopeTarget = resolved ?? fallbackTarget
    return {
      platform: scopeTarget.platform,
      guildId: scopeTarget.guildId ?? null,
      channelId: scopeTarget.channelId,
    }
  }

  private async handleInteractionEvent(event: InteractionEvent): Promise<void> {
    if (
      this.isDisposed ||
      event.kind !== InteractionKind.BUTTON ||
      event.author.isSelf ||
      event.author.user.isBot
    ) {
      return
    }
    const parsed = parseApprovalButtonActionId(event.actionId)
    if (parsed === null) return

    const principal = await this.resolveInteractionPrincipal(event)
    const scope = await this.resolveApprovalPermissionScope(parsed.approvalId, event.target)
    const isAuthorized =
      !isPrincipalBlocked(principal) &&
      (await this.ctx.permissions.check(principal, APPROVAL_RESOLVE_CAPABILITY, scope))

    if (!isAuthorized) {
      await this.sendInteractionFeedback(event, APPROVAL_DENIED_NOTICE)
      return
    }

    const outcome = await this.ctx.agent.resolveApproval({
      approvalId: parsed.approvalId,
      decision: parsed.decision,
      resolvedByUserId: principal.userId ?? event.author.user.id,
      source: ApprovalResolutionSource.CHAT,
    })
    if (outcome.status === 'already_resolved_or_expired') {
      await this.sendInteractionFeedback(event, APPROVAL_ALREADY_RESOLVED_NOTICE)
    }
  }

  private async resolveInteractionPrincipal(event: InteractionEvent): Promise<PermissionPrincipal> {
    const account = await this.ctx.identity.resolveAccount(event.platform, event.author.user.id)
    const levels = this.ctx.permissions.listLevels()
    const roles = Object.freeze([...(event.author.member?.roles ?? [])])

    if (account !== null) {
      return Object.freeze({
        userId: account.id,
        level: account.level,
        levelId: resolveLevelIdForRank(account.level, levels),
        flags: account.flags,
        roles,
      })
    }

    const guestRank = resolveGuestRank(levels)
    return Object.freeze({
      userId: null,
      level: guestRank,
      levelId: resolveLevelIdForRank(guestRank, levels),
      flags: 0,
      roles,
    })
  }

  private async sendInteractionFeedback(event: InteractionEvent, message: string): Promise<void> {
    const bot = this.ctx.protocol.getBot(event.target.platform, event.target.botId) as
      | BotWithInteractionReply
      | undefined
    if (bot !== undefined && typeof bot.replyInteraction === 'function') {
      await bot.replyInteraction(event.interactionId, message, {
        interactionToken: event.interactionToken,
      })
      return
    }
    await this.sendRateLimitedNotice(event.target, message, event.messageId)
  }

  private async sendRateLimitedNotice(
    target: ChannelTarget,
    text: string,
    quoteMessageId?: string,
  ): Promise<void> {
    await this.rateLimiter.schedule(target, () =>
      this.ctx.runtime.send(target, text, { quoteMessageId }),
    )
  }

  private async handleApprovalResolved(event: ApprovalResolvedEvent): Promise<void> {
    if (this.isDisposed) return
    this.recordResolvedEvent(event)

    const cards = this.dispatchedByApproval.get(event.approvalId)
    if (cards && cards.length > 0) {
      await Promise.allSettled([...cards].map((card) => this.syncSingleCardToTerminal(card, event)))
    }
    this.cleanupTerminalDispatchState(event.approvalId)
  }

  private recordResolvedEvent(event: ApprovalResolvedEvent): void {
    this.touchTrackedApproval(event.approvalId)
    refreshMapEntry(this.resolvedEventsByApproval, event.approvalId, event)
    while (this.resolvedEventsByApproval.size > MAX_TRACKED_RESOLVED_HISTORY) {
      const oldestResolvedId = this.resolvedEventsByApproval.keys().next().value
      if (oldestResolvedId === undefined) break
      this.evictApprovalState(oldestResolvedId)
    }
  }

  private async syncSingleCardToTerminal(
    card: DispatchedApprovalCard,
    event: ApprovalResolvedEvent,
  ): Promise<void> {
    const cardSyncKey = `${serializeChannelTargetKey(card.target)}${CHANNEL_KEY_DELIMITER}${card.messageId}`
    if (hasKeyInApprovalSet(this.syncedCardKeys, card.approvalId, cardSyncKey)) return
    this.touchTrackedApproval(card.approvalId)
    addKeyToApprovalSet(this.syncedCardKeys, card.approvalId, cardSyncKey)

    const terminalText = formatTerminalApprovalText(event, this.redactor)
    const bot = this.ctx.protocol.getBot(card.target.platform, card.target.botId)

    if (canBotEditInPlace(bot)) {
      try {
        await this.rateLimiter.schedule(card.target, async () => {
          if (typeof this.ctx.runtime.editMessage === 'function') {
            await this.ctx.runtime.editMessage(card.target, card.messageId, terminalText)
          } else {
            await bot.editMessage(card.target, card.messageId, terminalText)
          }
        })
        this.recordSyncReceipt(card, event.status, 'edit', terminalText)
        return
      } catch (error: unknown) {
        this.ctx
          .logger(APPROVAL_ROUTER_LOGGER_SCOPE)
          .warn(
            { err: error, approvalId: card.approvalId, messageId: card.messageId },
            'failed to edit approval card in place; falling back to terminal notice',
          )
      }
    }

    await this.rateLimiter.schedule(card.target, () =>
      this.ctx.runtime.send(card.target, terminalText, { quoteMessageId: card.messageId }),
    )
    this.recordSyncReceipt(card, event.status, 'fallback_send', terminalText)
  }

  private recordSyncReceipt(
    card: DispatchedApprovalCard,
    status: ResolvedApprovalStatus,
    method: 'edit' | 'fallback_send',
    terminalText: string,
  ): void {
    if (this.isDisposed || !this.resolvedEventsByApproval.has(card.approvalId)) return
    this.touchTrackedApproval(card.approvalId)
    const list = this.syncRecordsByApproval.get(card.approvalId) ?? []
    list.push(
      Object.freeze({
        approvalId: card.approvalId,
        target: card.target,
        messageId: card.messageId,
        kind: card.kind,
        method,
        status,
        terminalText,
      }),
    )
    refreshMapEntry(this.syncRecordsByApproval, card.approvalId, list)
  }

  private findTrackedCardByMessageId(
    target: ChannelTarget,
    messageId: string,
  ): DispatchedApprovalCard | null {
    const card = this.cardByMessageKey.get(buildCardMessageIndexKey(target, messageId))
    if (card === undefined || !isMatchingCardTarget(card.target, target)) {
      return null
    }
    this.touchTrackedApproval(card.approvalId)
    return card
  }

  private touchTrackedApproval(approvalId: string): void {
    this.trackedApprovals.delete(approvalId)
    this.trackedApprovals.add(approvalId)
    while (this.trackedApprovals.size > MAX_TRACKED_APPROVALS) {
      const victimId = this.selectEvictionVictimId()
      if (victimId === undefined) break
      this.evictApprovalState(victimId)
    }
  }

  private selectEvictionVictimId(): string | undefined {
    const oldestResolvedId = this.resolvedEventsByApproval.keys().next().value
    if (oldestResolvedId !== undefined) return oldestResolvedId
    return this.trackedApprovals.values().next().value
  }

  private cleanupTerminalDispatchState(approvalId: string): void {
    this.originTargetByApproval.delete(approvalId)
    this.dispatchedChannelKeys.delete(approvalId)
    this.notifiedAdminApprovalKeys.delete(approvalId)
    this.pruneExpiredAdminWindows(this.now())
  }

  private evictApprovalState(approvalId: string): void {
    this.removeIndexedCardsForApproval(approvalId)
    this.trackedApprovals.delete(approvalId)
    this.dispatchedByApproval.delete(approvalId)
    this.originTargetByApproval.delete(approvalId)
    this.syncRecordsByApproval.delete(approvalId)
    this.resolvedEventsByApproval.delete(approvalId)
    this.syncedCardKeys.delete(approvalId)
    this.dispatchedChannelKeys.delete(approvalId)
    this.notifiedAdminApprovalKeys.delete(approvalId)
  }

  private removeIndexedCardsForApproval(approvalId: string): void {
    const cards = this.dispatchedByApproval.get(approvalId)
    if (cards === undefined) return
    for (const card of cards) {
      const indexKey = buildCardMessageIndexKey(card.target, card.messageId)
      if (this.cardByMessageKey.get(indexKey) === card) {
        this.cardByMessageKey.delete(indexKey)
      }
    }
  }

  private pruneExpiredAdminWindows(nowMs: number): void {
    for (const [windowKey, lastSentAt] of this.adminWindowLastSentAt) {
      if (nowMs - lastSentAt >= this.adminDedupWindowMs) {
        this.adminWindowLastSentAt.delete(windowKey)
      }
    }
  }

  private recordAdminWindow(windowKey: string, nowMs: number): void {
    refreshMapEntry(this.adminWindowLastSentAt, windowKey, nowMs)
    while (this.adminWindowLastSentAt.size > MAX_TRACKED_ADMIN_WINDOWS) {
      const oldestWindowKey = this.adminWindowLastSentAt.keys().next().value
      if (oldestWindowKey === undefined) break
      this.adminWindowLastSentAt.delete(oldestWindowKey)
    }
  }
}

/**
 * Factory constructing and attaching a cross-channel {@link ApprovalRouter}.
 *
 * @param options - Context, channel rate limiter, relay settings, admin resolver, and clock.
 * @returns Active {@link ApprovalRouter}.
 */
export function createApprovalRouter(options: ApprovalRouterOptions): ApprovalRouter {
  return new ApprovalRouter(options)
}
