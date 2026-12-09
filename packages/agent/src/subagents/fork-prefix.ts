import { EventSurface } from '@elysia-ai/database'
import type { EventAppender } from '../session/store.ts'
import { type AgentEventRecord, AgentEventType, type AppendEventInput } from '../session/types.ts'

const TURN_TOOL_KEY_SEPARATOR = '\0'

interface OpenToolCallBucket {
  readonly turnId: string
  openCount: number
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
    if (candidate && candidate.surface === EventSurface.REPLACE && candidate.ignorable === 0) {
      return index
    }
  }
  return -1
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
  return event.ignorable === 0 && event.surface !== EventSurface.EPHEMERAL
}

function extractToolCallId(event: AgentEventRecord): string | null {
  const raw = event.payload.toolCallId
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function recordOpenToolCall(
  openCallsByKey: Map<string, OpenToolCallBucket>,
  turnId: string,
  toolCallId: string,
): void {
  const key = `${turnId}${TURN_TOOL_KEY_SEPARATOR}${toolCallId}`
  const existing = openCallsByKey.get(key)
  if (existing) {
    existing.openCount += 1
    return
  }
  openCallsByKey.set(key, { turnId, openCount: 1 })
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

function findFirstUnclosedToolCallTurnId(events: readonly AgentEventRecord[]): string | null {
  const openCallsByKey = new Map<string, OpenToolCallBucket>()
  for (const event of events) {
    if (event.type === AgentEventType.TOOL_CALL) {
      const toolCallId = extractToolCallId(event)
      if (toolCallId === null) return event.turnId
      recordOpenToolCall(openCallsByKey, event.turnId, toolCallId)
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
  return firstUnclosed?.turnId ?? null
}

function truncateAtUnclosedToolTurn(
  candidates: readonly AgentEventRecord[],
): readonly AgentEventRecord[] {
  const unsafeTurnId = findFirstUnclosedToolCallTurnId(candidates)
  if (unsafeTurnId === null) {
    return candidates
  }
  const cutIndex = candidates.findIndex(
    (event) => event.surface !== EventSurface.REPLACE && event.turnId === unsafeTurnId,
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
 * Enforces two strict protocol invariants for `fork` subagents:
 * 1. Begins at the latest visible `surface = 'replace'` compaction anchor (matching `deriveMessages`).
 * 2. Retains ONLY visible events belonging to turns closed by `turn.completed` (plus any leading
 *    `replace` compaction anchor), and truncates before any turn containing an unclosed `tool.call`
 *    without a paired `tool.result`.
 *
 * @param parentEvents - Persisted parent session events (any order; normalized ascending by `seq`).
 * @returns Frozen {@link CompletedTurnPrefixResult} with guaranteed closed tool-call pairing.
 */
export function extractCompletedTurnPrefix(
  parentEvents: readonly AgentEventRecord[],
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
    if (!isModelVisibleEvent(event)) continue
    const isIncluded = event.surface === EventSurface.REPLACE || completedTurnIds.has(event.turnId)
    if (!isIncluded) continue
    candidates.push(event)
  }

  const safeEvents = truncateAtUnclosedToolTurn(candidates)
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
 * projects identical history for the child session without mutating the parent session.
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

  const inputs: AppendEventInput[] = prefixEvents.map((source) => ({
    sessionId: childSessionId,
    turnId: source.turnId,
    stepId: source.stepId,
    type: source.type,
    surface: source.surface,
    ignorable: 0,
    payload: source.payload,
    createdAt: source.createdAt,
  }))

  return appender.appendBatchInSession(childSessionId, inputs)
}
