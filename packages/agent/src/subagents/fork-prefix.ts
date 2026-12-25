import { EventSurface } from '@elysia-ai/database'
import type { EventAppender } from '../session/store.ts'
import { type AgentEventRecord, AgentEventType, type AppendEventInput } from '../session/types.ts'

const TURN_TOOL_KEY_SEPARATOR = '\0'
const NOT_FOUND_INDEX = -1
const FORKED_SEED_MARKER_PAYLOAD: Readonly<Record<string, unknown>> = Object.freeze({
  forkedSeed: true,
})

interface OpenToolCallBucket {
  readonly turnId: string
  readonly firstIndex: number
  openCount: number
}

interface UnclosedToolCallLocation {
  readonly index: number
  readonly turnId: string
}

/**
 * Safe completed-turn prefix extracted from a parent session for {@link SubagentMode.FORK}.
 */
export interface CompletedTurnPrefixResult {
  /** Ordered model-visible events ready to seed the forked child session. */
  readonly events: readonly AgentEventRecord[]
  /** Highest parent `seq` included in the forked snapshot (`0` when empty). */
  readonly throughSeq: number
  /** Ordered identifiers of completed turns included in `events`. */
  readonly completedTurnIds: readonly string[]
  /** Number of trailing uncompleted or dangling-tool-call events excluded from the fork. */
  readonly excludedEventCount: number
}

function ensureAscendingSeq(events: readonly AgentEventRecord[]): readonly AgentEventRecord[] {
  for (let index = 1; index < events.length; index += 1) {
    const prev = events[index - 1]
    const curr = events[index]
    if (prev && curr && curr.seq < prev.seq) {
      return [...events].sort((left, right) => left.seq - right.seq)
    }
  }
  return events
}

function findLatestVisibleReplaceIndex(events: readonly AgentEventRecord[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index]
    if (candidate && candidate.surface === EventSurface.REPLACE) {
      return index
    }
  }
  return NOT_FOUND_INDEX
}

function collectCompletedTurnIds(events: readonly AgentEventRecord[]): ReadonlySet<string> {
  const completed = new Set<string>()
  for (const event of events) {
    if (event.type === AgentEventType.TURN_COMPLETED) {
      completed.add(event.turnId)
    }
  }
  return completed
}

function isModelVisibleEvent(event: AgentEventRecord): boolean {
  return event.surface !== EventSurface.EPHEMERAL
}

function extractToolCallId(event: AgentEventRecord): string | null {
  const raw = event.payload.toolCallId
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function recordOpenToolCall(
  openCallsByKey: Map<string, OpenToolCallBucket>,
  turnId: string,
  toolCallId: string,
  eventIndex: number,
): void {
  const key = `${turnId}${TURN_TOOL_KEY_SEPARATOR}${toolCallId}`
  const existing = openCallsByKey.get(key)
  if (existing) {
    existing.openCount += 1
    return
  }
  openCallsByKey.set(key, { turnId, firstIndex: eventIndex, openCount: 1 })
}

function closeOpenToolCall(
  openCallsByKey: Map<string, OpenToolCallBucket>,
  turnId: string,
  toolCallId: string,
): void {
  const key = `${turnId}${TURN_TOOL_KEY_SEPARATOR}${toolCallId}`
  const existing = openCallsByKey.get(key)
  if (!existing) return
  existing.openCount -= 1
  if (existing.openCount === 0) {
    openCallsByKey.delete(key)
  }
}

function findFirstUnclosedToolCall(
  events: readonly AgentEventRecord[],
): UnclosedToolCallLocation | null {
  const openCallsByKey = new Map<string, OpenToolCallBucket>()
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event) continue
    if (event.type === AgentEventType.TOOL_CALL) {
      const toolCallId = extractToolCallId(event)
      if (toolCallId === null) {
        const earliestOpen = openCallsByKey.values().next().value
        return earliestOpen
          ? { index: earliestOpen.firstIndex, turnId: earliestOpen.turnId }
          : { index, turnId: event.turnId }
      }
      recordOpenToolCall(openCallsByKey, event.turnId, toolCallId, index)
      continue
    }
    if (event.type === AgentEventType.TOOL_RESULT) {
      const toolCallId = extractToolCallId(event)
      if (toolCallId !== null) {
        closeOpenToolCall(openCallsByKey, event.turnId, toolCallId)
      }
    }
  }

  const firstUnclosed = openCallsByKey.values().next().value
  return firstUnclosed ? { index: firstUnclosed.firstIndex, turnId: firstUnclosed.turnId } : null
}

function truncateUnsafeToolPrefix(
  candidates: readonly AgentEventRecord[],
  shouldCutAtEventIndex: boolean,
): readonly AgentEventRecord[] {
  const unclosed = findFirstUnclosedToolCall(candidates)
  if (unclosed === null) {
    return candidates
  }
  if (shouldCutAtEventIndex) {
    return candidates.slice(0, unclosed.index)
  }
  const cutIndex = candidates.findIndex(
    (event) => event.surface !== EventSurface.REPLACE && event.turnId === unclosed.turnId,
  )
  return cutIndex < 0 ? candidates : candidates.slice(0, cutIndex)
}

function collectOrderedTurnIds(events: readonly AgentEventRecord[]): readonly string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const event of events) {
    if (event.surface === EventSurface.REPLACE || seen.has(event.turnId)) continue
    seen.add(event.turnId)
    ordered.push(event.turnId)
  }
  return Object.freeze(ordered)
}

/**
 * Extract the longest safe completed-turn model-visible prefix from a parent session's event log.
 *
 * Enforces two strict protocol invariants for `fork` subagents and reply-seq session forks:
 * 1. Begins at the latest visible `surface = 'replace'` compaction anchor (matching `deriveMessages`).
 * 2. Determines completed turns across the full active slice before applying an optional `upToSeq`
 *    cutoff, so targeting an `assistant.message` seq before its trailing `turn.completed` event still
 *    preserves that turn cleanly. Unpaired `tool.call` events without a matching `tool.result`
 *    inside the prefix are excluded.
 *
 * @param parentEvents - Persisted parent session events (any order; normalized ascending by `seq`).
 * @param upToSeq - Optional inclusive upper `seq` ceiling (e.g. a reply's `assistant.message.seq`).
 * @returns Frozen {@link CompletedTurnPrefixResult} with guaranteed closed tool-call pairing.
 */
export function extractCompletedTurnPrefix(
  parentEvents: readonly AgentEventRecord[],
  upToSeq?: number,
): CompletedTurnPrefixResult {
  if (parentEvents.length === 0) {
    return Object.freeze({
      events: Object.freeze([]),
      throughSeq: 0,
      completedTurnIds: Object.freeze([]),
      excludedEventCount: 0,
    })
  }

  const ordered = ensureAscendingSeq(parentEvents)
  const sliceStart = Math.max(findLatestVisibleReplaceIndex(ordered), 0)
  const activeSlice = ordered.slice(sliceStart)
  const completedTurnIds = collectCompletedTurnIds(activeSlice)

  const candidates: AgentEventRecord[] = []
  for (const event of activeSlice) {
    const isEligible =
      isModelVisibleEvent(event) &&
      (upToSeq === undefined || event.seq <= upToSeq) &&
      (event.surface === EventSurface.REPLACE || completedTurnIds.has(event.turnId))
    if (!isEligible) continue
    candidates.push(event)
  }

  const safeEvents = truncateUnsafeToolPrefix(candidates, upToSeq !== undefined)
  const lastEvent = safeEvents[safeEvents.length - 1]
  const totalVisibleCount = activeSlice.filter(isModelVisibleEvent).length

  return Object.freeze({
    events: Object.freeze(safeEvents),
    throughSeq: lastEvent?.seq ?? 0,
    completedTurnIds: collectOrderedTurnIds(safeEvents),
    excludedEventCount: Math.max(0, totalVisibleCount - safeEvents.length),
  })
}

/**
 * Persist a validated completed-turn prefix into a newly created forked child session.
 *
 * Preserves `surface`, `turnId`, `stepId`, `type`, `payload`, and `createdAt` so `deriveMessages()`
 * projects identical history for the child session without mutating the parent session. Appends an
 * ephemeral `turn.completed` marker (`{ forkedSeed: true }`) after each seeded turn so subsequent
 * chained forks recognize all seeded turns as completed.
 *
 * @param appender - Append-only session event store.
 * @param childSessionId - Newly created forked child `agent_sessions.id`.
 * @param prefixEvents - Validated model-visible events from {@link extractCompletedTurnPrefix}.
 * @returns Frozen list of committed seed event records written into `childSessionId`.
 */
export async function seedForkedSessionEvents(
  appender: EventAppender,
  childSessionId: string,
  prefixEvents: readonly AgentEventRecord[],
): Promise<readonly AgentEventRecord[]> {
  if (prefixEvents.length === 0) {
    return Object.freeze([])
  }

  const lastIndexByTurnId = new Map<string, number>()
  for (let index = 0; index < prefixEvents.length; index += 1) {
    const source = prefixEvents[index]
    if (!source || source.surface === EventSurface.REPLACE) continue
    lastIndexByTurnId.set(source.turnId, index)
  }

  const inputs: AppendEventInput[] = []
  for (let index = 0; index < prefixEvents.length; index += 1) {
    const source = prefixEvents[index]
    if (!source) continue
    inputs.push({
      sessionId: childSessionId,
      turnId: source.turnId,
      stepId: source.stepId,
      type: source.type,
      surface: source.surface,
      payload: source.payload,
      createdAt: source.createdAt,
    })
    if (source.surface !== EventSurface.REPLACE && lastIndexByTurnId.get(source.turnId) === index) {
      inputs.push({
        sessionId: childSessionId,
        turnId: source.turnId,
        stepId: null,
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        payload: FORKED_SEED_MARKER_PAYLOAD,
        createdAt: source.createdAt,
      })
    }
  }

  return appender.appendBatchInSession(childSessionId, inputs)
}
