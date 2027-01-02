import type { AgentSessionStatus, EventSurface } from '@elysia-ai/database'
import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import type { ContentBlock, FinishReason, LlmMessage } from '../llm/types.ts'
import type { TurnExecutionMode } from '../tools/types.ts'

const HTTP_STATUS_BAD_REQUEST = 400

/**
 * Cordis event name emitted synchronously after each `agent_events` transaction commits.
 */
export const AGENT_EVENT_APPENDED_EVENT = 'agent/event-appended' as const

/**
 * Authoritative error codes owned by the `@elysia-ai/agent` session store and recovery subsystem.
 */
export const SessionErrorCode = {
  /** Target session ID does not exist in `agent_sessions`. */
  SESSION_NOT_FOUND: 'AGENT_SESSION_NOT_FOUND',
  /** Optimistic `agent_sessions.last_seq` CAS update detected concurrent modification. */
  SESSION_CONFLICT: 'AGENT_SESSION_CONFLICT',
  /** Event record failed Zod structural validation or JSON hygiene checks. */
  EVENT_INVALID: 'AGENT_EVENT_INVALID',
  /** Serialized event payload exceeded the configured byte ceiling. */
  EVENT_PAYLOAD_TOO_LARGE: 'AGENT_EVENT_PAYLOAD_TOO_LARGE',
  /** Event store has already been flushed and closed for teardown. */
  STORE_CLOSED: 'AGENT_STORE_CLOSED',
  /** Delivery route label was blank or invalid. */
  INVALID_DELIVERY_ROUTE: 'AGENT_INVALID_DELIVERY_ROUTE',
  /** Synthetic recovery error code appended for dangling `tool.call` events after a crash. */
  TOOL_OUTCOME_UNKNOWN: 'TOOL_OUTCOME_UNKNOWN',
  /** Synthetic error code appended when a pending approval expired before resolution. */
  APPROVAL_TIMEOUT: 'AGENT_APPROVAL_TIMEOUT',
} as const

/** Union of all valid {@link SessionErrorCode} values. */
export type SessionErrorCode = (typeof SessionErrorCode)[keyof typeof SessionErrorCode]

/**
 * Authoritative dot-separated event types persisted in `agent_events.type`.
 */
export const AgentEventType = {
  INBOX_ENQUEUED: 'inbox.enqueued',
  INBOX_DEQUEUED: 'inbox.dequeued',
  TURN_STARTED: 'turn.started',
  USER_MESSAGE: 'user.message',
  ASSISTANT_ATTEMPT: 'assistant.attempt',
  ASSISTANT_MESSAGE: 'assistant.message',
  TOOL_CALL: 'tool.call',
  TOOL_RESULT: 'tool.result',
  TOOL_APPROVAL_REQUESTED: 'tool.approval_requested',
  TOOL_APPROVAL_RESOLVED: 'tool.approval_resolved',
  COMPACTION_APPLIED: 'compaction.applied',
  SKILL_LOADED: 'skill.loaded',
  RECOVERY_APPLIED: 'recovery.applied',
  SESSION_MODE_CHANGED: 'session.mode_changed',
  SESSION_TITLE_UPDATED: 'session.title_updated',
  PLAN_SUBMITTED: 'plan.submitted',
  PLAN_RESOLVED: 'plan.resolved',
  TURN_COMPLETED: 'turn.completed',
  TURN_ABORTED: 'turn.aborted',
  TURN_ERROR: 'turn.error',
} as const

/** Union of all standard {@link AgentEventType} dot-separated strings. */
export type AgentEventType = (typeof AgentEventType)[keyof typeof AgentEventType]

/**
 * Opaque routing metadata value object decoupled from any external messaging protocol.
 *
 * Higher layers adapt their channel targets to and from {@link DeliveryRoute} without
 * introducing protocol dependencies into `@elysia-ai/agent`.
 */
export interface DeliveryRoute {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId: string | null
}

/**
 * Input accepted by {@link createDeliveryRoute}.
 */
export interface DeliveryRouteInput {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId?: string | null
}

/**
 * Immutable authenticated actor reference associated with a turn or inbox entry.
 */
export interface PrincipalRef {
  readonly userId: string | null
  readonly displayName: string
  readonly role: string
  readonly isAdmin: boolean
}

/**
 * Cumulative session token totals serialized in `agent_sessions.token_usage_json`.
 *
 * Uses `input` for uncached input tokens while keeping `cacheRead`, `cacheWrite`,
 * `output`, and `reasoning` mutually exclusive and compatible with the core DDL default.
 */
export interface SessionTokenUsageTotals {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
}

/** Frozen zero-initialized {@link SessionTokenUsageTotals} baseline. */
export const EMPTY_SESSION_TOKEN_USAGE: SessionTokenUsageTotals = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
})

/**
 * Domain projection of a persisted `agent_sessions` row.
 */
export interface AgentSessionRecord {
  readonly id: string
  readonly conversationKey: string
  readonly route: DeliveryRoute
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId: string | null
  readonly ownerUserId: string | null
  readonly parentSessionId: string | null
  readonly modelId: string
  readonly title?: string | null
  readonly status: AgentSessionStatus
  readonly lastSeq: number
  readonly tokenUsage: SessionTokenUsageTotals
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * Input parameters for creating a new persisted row in `agent_sessions`.
 */
export interface CreateSessionInput {
  readonly id?: string
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId?: string | null
  readonly ownerUserId?: string | null
  readonly parentSessionId?: string | null
  readonly modelId: string
  readonly title?: string | null
  readonly createdAt?: number
}

/**
 * Immutable event-sourced record persisted in `agent_events`.
 */
export interface AgentEventRecord {
  readonly sessionId: string
  readonly seq: number
  readonly turnId: string
  readonly stepId: string | null
  readonly type: AgentEventType | string
  readonly surface: EventSurface
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
}

/**
 * Input parameters accepted by `EventAppender.append()` to commit a new event.
 */
export interface AppendEventInput {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId?: string | null
  readonly type: AgentEventType | string
  readonly surface?: EventSurface
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt?: number
}

/**
 * Immutable locator pointing to an oversized tool output stored under `data/spills/`.
 */
export interface SpillLocator {
  readonly id: string
  readonly relPath: string
  readonly byteSize: number
  readonly sha256: string
}

/**
 * Payload schema for `compaction.applied` (`surface = 'replace'`) events.
 */
export interface CompactionPayload {
  readonly kind: 'auto' | 'reactive' | 'manual'
  readonly replacesThroughSeq: number
  readonly summary: string
  readonly reclaimedEstimatedTokens: number
  readonly compactedEventCount: number
}

/**
 * Payload schema for `user.message` events.
 */
export interface UserMessagePayload {
  readonly content: readonly ContentBlock[]
  readonly principal?: PrincipalRef
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Payload schema for `assistant.message` events.
 */
export interface AssistantMessagePayload {
  readonly content: readonly ContentBlock[]
  readonly model?: string
  readonly finishReason?: FinishReason
}

/**
 * Payload schema for `tool.call` events.
 */
export interface ToolCallPayload {
  readonly toolCallId: string
  readonly toolName: string
  readonly input: Readonly<Record<string, unknown>>
  readonly continuationToken?: string
}

/**
 * Payload schema for `tool.result` events, supporting inline content and/or spill locators.
 */
export interface ToolResultPayload {
  readonly toolCallId: string
  readonly toolName: string
  readonly content?: readonly ContentBlock[]
  readonly preview?: string
  readonly spill?: SpillLocator
  readonly isError?: boolean
  readonly ok?: boolean
  readonly errorCode?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Payload schema for `turn.aborted` events.
 */
export interface TurnAbortedPayload {
  readonly reason: string
  readonly recoveredToolCallIds?: readonly string[]
  readonly expiredApprovalIds?: readonly string[]
}

/**
 * Origin of a persisted `session.mode_changed` transition event.
 */
export const SessionModeChangeSource = {
  USER: 'user',
  TOOL: 'tool',
  PLAN_APPROVAL: 'plan_approval',
} as const

/** Union of valid {@link SessionModeChangeSource} string values. */
export type SessionModeChangeSource =
  (typeof SessionModeChangeSource)[keyof typeof SessionModeChangeSource]

/**
 * Payload schema for `session.mode_changed` events (`surface = 'append'`).
 */
export interface SessionModeChangedPayload {
  readonly executionMode: TurnExecutionMode
  readonly source: SessionModeChangeSource
  readonly toolCallId?: string
  readonly planId?: string
  readonly reason?: string
}

/**
 * Origin of a persisted session title update recorded in `session.title_updated` events.
 */
export const SessionTitleUpdateSource = {
  INITIAL: 'initial',
  AUTO_SUMMARY: 'auto_summary',
  AGENT: 'agent',
  BACKFILL: 'backfill',
} as const

/** Union of valid {@link SessionTitleUpdateSource} string values. */
export type SessionTitleUpdateSource =
  (typeof SessionTitleUpdateSource)[keyof typeof SessionTitleUpdateSource]

/**
 * Payload schema for `session.title_updated` events (`surface = 'ephemeral'`).
 */
export interface SessionTitleUpdatedPayload {
  readonly title: string
  readonly source: SessionTitleUpdateSource
}

/**
 * Payload schema for `plan.submitted` events (`surface = 'append'`).
 */
export interface PlanSubmittedPayload {
  readonly planId: string
  readonly title: string
  readonly plan: string
}

/**
 * Authoritative terminal resolution kinds for a submitted plan snapshot.
 */
export const PlanResolution = {
  EXECUTED: 'executed',
  SUPERSEDED: 'superseded',
} as const

/** Union of valid {@link PlanResolution} string values. */
export type PlanResolutionKind = (typeof PlanResolution)[keyof typeof PlanResolution]

/**
 * Payload schema for `plan.resolved` events (`surface = 'append'`).
 */
export interface PlanResolvedPayload {
  readonly planId: string
  readonly resolution: PlanResolutionKind
  readonly resolvedAt: number
}

/**
 * Options controlling pure message projection in `deriveMessages()`.
 */
export interface DeriveMessagesOptions {
  readonly microcompact?: {
    readonly enabled: boolean
    readonly keepRecentToolResults: number
    readonly inlineCharLimit: number
  }
}

/**
 * Pure deterministic event-to-message projection function signature.
 */
export type DeriveMessagesFn = (
  events: readonly AgentEventRecord[],
  options?: DeriveMessagesOptions,
) => readonly LlmMessage[]

/**
 * Options configuring cursor-streamed lossless `.jsonl` session export.
 */
export interface SessionExportOptions {
  readonly sessionId: string
  readonly outputPath: string
  readonly gzip?: boolean
  readonly batchSize?: number
}

/**
 * Metadata summary returned after exporting a session to `.jsonl` or `.jsonl.gz`.
 */
export interface SessionExportResult {
  readonly sessionId: string
  readonly outputPath: string
  readonly isGzipped: boolean
  readonly eventCount: number
  readonly lastSeq: number
  readonly exportedAt: number
}

/**
 * Header line serialized as line 1 of every lossless session `.jsonl` archive.
 */
export interface SessionJsonlMetaHeader {
  readonly _meta: true
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId: string | null
  readonly ownerUserId: string | null
  readonly parentSessionId: string | null
  readonly modelId: string
  readonly title?: string | null
  readonly status: AgentSessionStatus
  readonly lastSeq: number
  readonly tokenUsage: SessionTokenUsageTotals
  readonly createdAt: number
  readonly updatedAt: number
  readonly exportedAt: number
}

/**
 * Individual crash recovery action summary for a single session.
 */
export interface RecoveredSessionItem {
  readonly sessionId: string
  readonly turnId: string
  readonly previousStatus: AgentSessionStatus
  readonly nextStatus: AgentSessionStatus
  readonly recoveredToolCallIds: readonly string[]
  readonly expiredApprovalIds: readonly string[]
  readonly isTurnAborted: boolean
}

/**
 * Minimal descriptor for a stale approval ticket expired during startup crash recovery.
 */
export interface ExpiredApprovalSummary {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
}

/**
 * Aggregate report returned by `recoverCrashedSessions()`.
 */
export interface CrashRecoveryReport {
  readonly scannedSessions: number
  readonly recoveredSessions: readonly RecoveredSessionItem[]
  readonly expiredApprovalIds: readonly string[]
  readonly expiredApprovals: readonly ExpiredApprovalSummary[]
  readonly pendingApprovalIds: readonly string[]
  readonly recoveredToolCallCount: number
}

function assertNonEmptyRouteLabel(fieldName: string, rawValue: string): string {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) {
    throw new ElysiaError({
      code: SessionErrorCode.INVALID_DELIVERY_ROUTE,
      domain: ErrorDomain.AGENT,
      message: `DeliveryRoute.${fieldName} must be a non-empty string`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { field: fieldName },
    })
  }
  return trimmed
}

/**
 * Validate and extract a frozen {@link PrincipalRef} from an untrusted persisted event payload field.
 *
 * @param rawValue - Untrusted value parsed from an event payload.
 * @returns Frozen {@link PrincipalRef}, or `null` when structurally invalid.
 */
export function parsePrincipalRef(rawValue: unknown): PrincipalRef | null {
  if (!isPlainRecord(rawValue)) return null
  if (
    (rawValue.userId !== null && typeof rawValue.userId !== 'string') ||
    typeof rawValue.displayName !== 'string' ||
    typeof rawValue.role !== 'string' ||
    typeof rawValue.isAdmin !== 'boolean'
  ) {
    return null
  }
  return Object.freeze({
    userId: rawValue.userId,
    displayName: rawValue.displayName,
    role: rawValue.role,
    isAdmin: rawValue.isAdmin,
  })
}

/**
 * Validate and construct a frozen opaque {@link DeliveryRoute} value object.
 *
 * @param input - Opaque routing fields supplied by the caller or persistence row.
 * @returns Frozen {@link DeliveryRoute} instance.
 */
export function createDeliveryRoute(input: DeliveryRouteInput): DeliveryRoute {
  const trimmedThreadId = input.threadId?.trim() ?? ''
  const normalizedThreadId = trimmedThreadId.length > 0 ? trimmedThreadId : null

  return Object.freeze({
    platform: assertNonEmptyRouteLabel('platform', input.platform),
    botId: assertNonEmptyRouteLabel('botId', input.botId),
    channelId: assertNonEmptyRouteLabel('channelId', input.channelId),
    threadId: normalizedThreadId,
  })
}
