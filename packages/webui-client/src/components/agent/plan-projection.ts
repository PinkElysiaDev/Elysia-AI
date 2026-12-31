import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import type { LiveAgentStreamEvent, StreamingAgentDraft } from '../../lib/store.ts'
import {
  type ControlPlaneExecutionMode,
  DEFAULT_EXECUTION_MODE,
  isPlainRecord,
  PLAN_EXECUTION_MODE,
  readNonEmptyString,
  unwrapEventPayload,
} from './agent-session-tuning.ts'

/** Canonical built-in tool name that submits a Markdown implementation plan for user approval. */
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode' as const
/** Persisted/live event type emitted when a plan artifact is submitted. */
export const PLAN_SUBMITTED_EVENT_TYPE = 'plan.submitted' as const
/** Persisted/live event type emitted when a plan artifact is executed or superseded. */
export const PLAN_RESOLVED_EVENT_TYPE = 'plan.resolved' as const
/** Persisted/live event type emitted when session execution mode changes dynamically. */
export const SESSION_MODE_CHANGED_EVENT_TYPE = 'session.mode_changed' as const
/** Tool result metadata discriminator emitted by `exit_plan_mode`. */
export const PLAN_SUBMITTED_METADATA_KIND = 'plan_submitted' as const
/** Canonical RPC error code returned when executing a plan that was already resolved. */
export const PLAN_ALREADY_RESOLVED_ERROR_CODE = 'AGENT_PLAN_ALREADY_RESOLVED' as const
/** Fallback display title for a plan artifact that omits an explicit title. */
export const DEFAULT_PLAN_TITLE = '实施计划'
/** Plan status while `exit_plan_mode` arguments are still streaming in. */
export const PLAN_STATUS_STREAMING = 'streaming' as const
/** Plan status while awaiting user confirmation or feedback. */
export const PLAN_STATUS_PENDING = 'pending' as const
/** Plan status after one-time execution has been triggered. */
export const PLAN_STATUS_EXECUTED = 'executed' as const
/** Plan status after a newer plan superseded an earlier pending plan. */
export const PLAN_STATUS_SUPERSEDED = 'superseded' as const

const TOOL_RESULT_EVENT_TYPE = 'tool.result'
const STREAMING_PLAN_ID_PREFIX = 'streaming:'
const STREAMING_SEQ_BASE = Number.MAX_SAFE_INTEGER
const UNICODE_ESCAPE_CHAR = 'u'
const ESCAPE_PREFIX_LENGTH = 2
const UNICODE_ESCAPE_LENGTH = 4
const HEX_RADIX = 16
const COLON_CHAR = ':'
const QUOTE_CHAR = '"'
const BACKSLASH_CHAR = '\\'
const PLAN_FIELD_ID = 'planId'
const PLAN_FIELD_TITLE = 'title'
const PLAN_FIELD_CONTENT = 'plan'
const TOOL_CALL_ID_FIELD = 'toolCallId'

const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
}

/** Lifecycle status of a projected session plan artifact. */
export type SessionPlanStatus =
  | typeof PLAN_STATUS_STREAMING
  | typeof PLAN_STATUS_PENDING
  | typeof PLAN_STATUS_EXECUTED
  | typeof PLAN_STATUS_SUPERSEDED

type ResolvedPlanStatus = typeof PLAN_STATUS_EXECUTED | typeof PLAN_STATUS_SUPERSEDED

/** Projected implementation plan artifact rendered inline and in the peer detail pane. */
export interface SessionPlanItem {
  readonly planId: string
  readonly title: string
  readonly plan: string
  readonly status: SessionPlanStatus
  readonly seq: number
  readonly isLiveEvent?: boolean
}

/** Latest observed `session.mode_changed` transition in a session stream. */
export interface SessionModeChangeSnapshot {
  readonly seq: number
  readonly executionMode: ControlPlaneExecutionMode
}

/** Result of projecting all plan artifacts for a session timeline. */
export interface ProjectedSessionPlans {
  readonly plans: readonly SessionPlanItem[]
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly latestPlanId: string | null
}

interface RawSubmittedPlan {
  readonly planId: string
  readonly title: string
  readonly plan: string
  readonly seq: number
  readonly isLiveEvent: boolean
  readonly isCanonicalEvent: boolean
}

function isWhitespaceChar(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r'
}

function decodeJsonStringFromIndex(source: string, openQuoteIndex: number): string {
  let cursor = openQuoteIndex + 1
  const output: string[] = []

  while (cursor < source.length) {
    const current = source[cursor] ?? ''
    if (current === QUOTE_CHAR) {
      return output.join('')
    }
    if (current !== BACKSLASH_CHAR) {
      output.push(current)
      cursor += 1
      continue
    }
    const nextChar = source[cursor + 1]
    if (nextChar === undefined) {
      // Truncated trailing backslash while streaming; stop cleanly and wait for next chunk.
      break
    }
    const mapped = JSON_SIMPLE_ESCAPES[nextChar]
    if (mapped !== undefined) {
      output.push(mapped)
      cursor += ESCAPE_PREFIX_LENGTH
      continue
    }
    if (nextChar === UNICODE_ESCAPE_CHAR) {
      const hex = source.slice(
        cursor + ESCAPE_PREFIX_LENGTH,
        cursor + ESCAPE_PREFIX_LENGTH + UNICODE_ESCAPE_LENGTH,
      )
      if (hex.length < UNICODE_ESCAPE_LENGTH) break
      const codePoint = Number.parseInt(hex, HEX_RADIX)
      if (Number.isFinite(codePoint)) {
        output.push(String.fromCharCode(codePoint))
      }
      cursor += ESCAPE_PREFIX_LENGTH + UNICODE_ESCAPE_LENGTH
      continue
    }
    output.push(nextChar)
    cursor += ESCAPE_PREFIX_LENGTH
  }

  return output.join('')
}

function skipWhitespace(source: string, startIndex: number): number {
  let cursor = startIndex
  while (cursor < source.length && isWhitespaceChar(source[cursor] ?? '')) {
    cursor += 1
  }
  return cursor
}

/**
 * Incrementally extract a top-level string field value from a potentially incomplete JSON
 * object string emitted during streaming `exit_plan_mode` tool calls.
 *
 * @param partialJson - Raw accumulated partial JSON argument text.
 * @param fieldName - Object property name to extract (e.g. `'title'` or `'plan'`).
 * @returns Decoded string value (possibly partial if the closing quote has not arrived yet),
 *   or `undefined` when the field value has not started yet.
 */
export function extractPartialJsonStringField(
  partialJson: string,
  fieldName: string,
): string | undefined {
  const escapedKey = `${QUOTE_CHAR}${fieldName}${QUOTE_CHAR}`
  let searchFrom = 0

  while (searchFrom < partialJson.length) {
    const keyIndex = partialJson.indexOf(escapedKey, searchFrom)
    if (keyIndex < 0) return undefined
    const colonIndex = skipWhitespace(partialJson, keyIndex + escapedKey.length)
    if (partialJson[colonIndex] !== COLON_CHAR) {
      searchFrom = keyIndex + escapedKey.length
      continue
    }
    const valueStartIndex = skipWhitespace(partialJson, colonIndex + 1)
    if (partialJson[valueStartIndex] !== QUOTE_CHAR) return undefined
    return decodeJsonStringFromIndex(partialJson, valueStartIndex)
  }

  return undefined
}

/**
 * Decode streaming `exit_plan_mode` partial JSON arguments into displayable `title` and `plan`
 * text before the JSON payload finishes closing.
 *
 * @param partialJson - Raw accumulated partial JSON text for an `exit_plan_mode` tool call.
 * @returns Partial decoded title and Markdown plan content.
 */
export function decodeStreamingExitPlanArgs(partialJson: string): {
  readonly title: string
  readonly plan: string
} {
  const decodedTitle = extractPartialJsonStringField(partialJson, PLAN_FIELD_TITLE)?.trim()
  const decodedPlan = extractPartialJsonStringField(partialJson, PLAN_FIELD_CONTENT) ?? ''
  return {
    title: decodedTitle || DEFAULT_PLAN_TITLE,
    plan: decodedPlan,
  }
}

function recordSubmittedPlan(
  submittedMap: Map<string, RawSubmittedPlan>,
  candidate: RawSubmittedPlan,
): void {
  const existing = submittedMap.get(candidate.planId)
  if (!existing) {
    submittedMap.set(candidate.planId, candidate)
    return
  }
  if (candidate.isCanonicalEvent && !existing.isCanonicalEvent) {
    submittedMap.set(candidate.planId, candidate)
    return
  }
  if (candidate.isCanonicalEvent === existing.isCanonicalEvent && candidate.seq >= existing.seq) {
    submittedMap.set(candidate.planId, {
      ...candidate,
      isLiveEvent: existing.isLiveEvent || candidate.isLiveEvent,
    })
  }
}

function extractPayloadMetadata(
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
  if (isPlainRecord(payload.metadata)) return payload.metadata
  if (isPlainRecord(payload.result) && isPlainRecord(payload.result.metadata)) {
    return payload.result.metadata
  }
  return null
}

function extractSubmittedPlanFromPayload(
  eventType: string,
  rawPayload: Readonly<Record<string, unknown>>,
  seq: number,
  isLiveEvent: boolean,
): RawSubmittedPlan | null {
  const payload = unwrapEventPayload(rawPayload)
  if (eventType === PLAN_SUBMITTED_EVENT_TYPE) {
    const planId = readNonEmptyString(payload, PLAN_FIELD_ID)
    const plan = readNonEmptyString(payload, PLAN_FIELD_CONTENT)
    if (!planId || !plan) return null
    return {
      planId,
      title: readNonEmptyString(payload, PLAN_FIELD_TITLE) ?? DEFAULT_PLAN_TITLE,
      plan,
      seq,
      isLiveEvent,
      isCanonicalEvent: true,
    }
  }
  if (eventType !== TOOL_RESULT_EVENT_TYPE) return null

  const metadata = extractPayloadMetadata(payload)
  if (!metadata || metadata.kind !== PLAN_SUBMITTED_METADATA_KIND) return null
  const planId =
    readNonEmptyString(metadata, PLAN_FIELD_ID) ?? readNonEmptyString(payload, TOOL_CALL_ID_FIELD)
  const plan = readNonEmptyString(metadata, PLAN_FIELD_CONTENT)
  if (!planId || !plan) return null
  return {
    planId,
    title: readNonEmptyString(metadata, PLAN_FIELD_TITLE) ?? DEFAULT_PLAN_TITLE,
    plan,
    seq,
    isLiveEvent,
    isCanonicalEvent: false,
  }
}

function extractResolvedPlanFromPayload(
  eventType: string,
  rawPayload: Readonly<Record<string, unknown>>,
): { readonly planId: string; readonly resolution: ResolvedPlanStatus } | null {
  if (eventType !== PLAN_RESOLVED_EVENT_TYPE) return null
  const payload = unwrapEventPayload(rawPayload)
  const planId = readNonEmptyString(payload, PLAN_FIELD_ID)
  const resolution = payload.resolution
  if (!planId || (resolution !== PLAN_STATUS_EXECUTED && resolution !== PLAN_STATUS_SUPERSEDED)) {
    return null
  }
  return { planId, resolution }
}

function collectPlanLifecycleEvents(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): {
  readonly submittedById: ReadonlyMap<string, RawSubmittedPlan>
  readonly resolvedById: ReadonlyMap<string, ResolvedPlanStatus>
} {
  const persistedSeqs = new Set(persistedEvents.map((event) => event.seq))
  const submittedById = new Map<string, RawSubmittedPlan>()
  const resolvedById = new Map<string, ResolvedPlanStatus>()

  const recordPlanLifecycleEvent = (
    eventType: string,
    payload: Readonly<Record<string, unknown>>,
    seq: number,
    isLiveEvent: boolean,
  ): void => {
    const submitted = extractSubmittedPlanFromPayload(eventType, payload, seq, isLiveEvent)
    if (submitted) {
      recordSubmittedPlan(submittedById, submitted)
      return
    }
    const resolved = extractResolvedPlanFromPayload(eventType, payload)
    if (resolved && resolvedById.get(resolved.planId) !== PLAN_STATUS_EXECUTED) {
      // Once executed, never downgrade back to superseded.
      resolvedById.set(resolved.planId, resolved.resolution)
    }
  }

  for (const event of persistedEvents) {
    recordPlanLifecycleEvent(event.type, event.payload, event.seq, false)
  }
  for (const event of liveEvents) {
    if (event.seq > 0 && persistedSeqs.has(event.seq)) continue
    recordPlanLifecycleEvent(event.type, event.payload ?? {}, event.seq, true)
  }

  return { submittedById, resolvedById }
}

function extractStreamingPlans(
  streamingDrafts: readonly StreamingAgentDraft[],
  submittedById: ReadonlyMap<string, RawSubmittedPlan>,
): readonly SessionPlanItem[] {
  const streamingPlans: SessionPlanItem[] = []
  const seenIds = new Set<string>()

  for (const draft of streamingDrafts) {
    if (draft.isComplete || !draft.toolCalls) continue
    for (const toolCall of draft.toolCalls) {
      if (toolCall.name !== EXIT_PLAN_MODE_TOOL_NAME) continue
      const planId =
        toolCall.id ||
        `${STREAMING_PLAN_ID_PREFIX}${draft.turnId}${COLON_CHAR}${String(toolCall.index)}`
      if (submittedById.has(planId) || seenIds.has(planId)) continue
      seenIds.add(planId)
      const decoded = decodeStreamingExitPlanArgs(toolCall.partialJson)
      streamingPlans.push({
        planId,
        title: decoded.title,
        plan: decoded.plan,
        status: PLAN_STATUS_STREAMING,
        seq: STREAMING_SEQ_BASE,
        isLiveEvent: true,
      })
    }
  }

  return streamingPlans
}

function resolveSubmittedPlanStatus(params: {
  readonly plan: RawSubmittedPlan
  readonly maxSubmittedSeq: number
  readonly resolvedById: ReadonlyMap<string, ResolvedPlanStatus>
  readonly optimisticExecutedPlanIds: ReadonlySet<string>
}): SessionPlanStatus {
  const { plan, maxSubmittedSeq, resolvedById, optimisticExecutedPlanIds } = params
  if (
    optimisticExecutedPlanIds.has(plan.planId) ||
    resolvedById.get(plan.planId) === PLAN_STATUS_EXECUTED
  ) {
    return PLAN_STATUS_EXECUTED
  }
  if (
    resolvedById.get(plan.planId) === PLAN_STATUS_SUPERSEDED ||
    (maxSubmittedSeq > 0 && plan.seq < maxSubmittedSeq)
  ) {
    return PLAN_STATUS_SUPERSEDED
  }
  return PLAN_STATUS_PENDING
}

/**
 * Project persisted `plan.submitted` / `plan.resolved` events, live WS events, streaming
 * `exit_plan_mode` tool call drafts, and optimistic execution locks into ordered plan items.
 *
 * @param params - Session streams and optimistic lock set.
 * @returns Ordered plan items, lookup map by `planId`, and latest plan identifier.
 */
export function projectSessionPlans(params: {
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly optimisticExecutedPlanIds: ReadonlySet<string>
}): ProjectedSessionPlans {
  const { submittedById, resolvedById } = collectPlanLifecycleEvents(
    params.persistedEvents,
    params.liveEvents,
  )
  const sortedSubmitted = Array.from(submittedById.values()).sort(
    (left, right) => left.seq - right.seq,
  )
  const maxSubmittedSeq = sortedSubmitted[sortedSubmitted.length - 1]?.seq ?? 0

  const plans: SessionPlanItem[] = sortedSubmitted.map((plan) => ({
    planId: plan.planId,
    title: plan.title,
    plan: plan.plan,
    status: resolveSubmittedPlanStatus({
      plan,
      maxSubmittedSeq,
      resolvedById,
      optimisticExecutedPlanIds: params.optimisticExecutedPlanIds,
    }),
    seq: plan.seq,
    ...(plan.isLiveEvent ? { isLiveEvent: true } : {}),
  }))

  const streamingPlans = extractStreamingPlans(params.streamingDrafts, submittedById)
  plans.push(...streamingPlans)

  const plansById = new Map<string, SessionPlanItem>()
  for (const item of plans) {
    plansById.set(item.planId, item)
  }

  return {
    plans,
    plansById,
    latestPlanId: plans[plans.length - 1]?.planId ?? null,
  }
}

function parseExecutionModeValue(rawValue: unknown): ControlPlaneExecutionMode | null {
  if (rawValue === PLAN_EXECUTION_MODE) return PLAN_EXECUTION_MODE
  if (rawValue === DEFAULT_EXECUTION_MODE) return DEFAULT_EXECUTION_MODE
  return null
}

/**
 * Find the highest-sequence `session.mode_changed` event across persisted and live events.
 *
 * @param persistedEvents - Persisted thread events from `agent/getThread`.
 * @param liveEvents - Live WS events buffered for the active session.
 * @returns Latest sequence number and execution mode, or `null` if none exists.
 */
export function findLatestSessionModeChange(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): SessionModeChangeSnapshot | null {
  let latest: SessionModeChangeSnapshot | null = null

  const considerModeChangeEvent = (
    eventType: string,
    rawPayload: Readonly<Record<string, unknown>>,
    seq: number,
  ): void => {
    if (eventType !== SESSION_MODE_CHANGED_EVENT_TYPE || seq <= 0) return
    const payload = unwrapEventPayload(rawPayload)
    const executionMode = parseExecutionModeValue(payload.executionMode)
    if (executionMode === null) return
    if (latest === null || seq >= latest.seq) {
      latest = { seq, executionMode }
    }
  }

  for (const event of persistedEvents) {
    considerModeChangeEvent(event.type, event.payload, event.seq)
  }
  for (const event of liveEvents) {
    considerModeChangeEvent(event.type, event.payload ?? {}, event.seq)
  }

  return latest
}
