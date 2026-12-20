import { EventSurface } from '@elysia-ai/database'
import { isPlainRecord } from '@elysia-ai/kernel'
import {
  type ContentBlock,
  ContentBlockType,
  type LlmMessage,
  LlmMessageRole,
  type ToolResultContentBlock,
} from '../llm/types.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type DeriveMessagesOptions,
  type SpillLocator,
} from './types.ts'

/** Maximum preview character length rendered inline for spilled tool outputs. */
export const MAX_SPILL_PREVIEW_CHARS = 2_000

const SPILL_PREVIEW_TRUNCATION_SUFFIX = '...[preview truncated]'
const EMPTY_TOOL_OUTPUT_TEXT = '(empty tool output)'
const RECOVERED_MISSING_TOOL_RESULT_TEXT = '[Recovered missing tool result]'
const SINGLE_MESSAGE_STEP = 1
const PAIRED_MESSAGE_STEP = 2
const ALLOWED_USER_MESSAGE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  ContentBlockType.TEXT,
  ContentBlockType.IMAGE,
  ContentBlockType.FILE,
])

function ensureAscendingSeqOrder(events: readonly AgentEventRecord[]): readonly AgentEventRecord[] {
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
  return -1
}

function isSpillLocator(value: unknown): value is SpillLocator {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.relPath === 'string' &&
    value.relPath.length > 0 &&
    typeof value.byteSize === 'number' &&
    Number.isFinite(value.byteSize) &&
    value.byteSize >= 0 &&
    typeof value.sha256 === 'string' &&
    value.sha256.length > 0
  )
}

function extractInlineContentBlocks(rawContent: unknown): readonly ContentBlock[] {
  if (!Array.isArray(rawContent)) return []
  const blocks: ContentBlock[] = []
  for (const item of rawContent) {
    if (isPlainRecord(item) && typeof item.type === 'string') {
      blocks.push(item as unknown as ContentBlock)
    }
  }
  return blocks
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === ContentBlockType.TEXT) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function clampPreviewText(rawPreview: string, maxChars: number): string {
  if (rawPreview.length <= maxChars) return rawPreview
  return `${rawPreview.slice(0, maxChars)}${SPILL_PREVIEW_TRUNCATION_SUFFIX}`
}

/**
 * Render a compact, deterministic model-facing summary for a spilled tool output without
 * touching the filesystem or re-hydrating the raw spilled payload.
 *
 * @param toolName - Name of the tool that produced the spilled output.
 * @param spill - Immutable {@link SpillLocator} stored in `agent_events.payload_json`.
 * @param preview - Optional truncated preview text captured at spill time.
 * @returns Compact preview text followed by a structured spill locator reference.
 */
export function formatSpillLocatorSummary(
  toolName: string,
  spill: SpillLocator,
  preview?: string,
): string {
  const locatorLine =
    `[Spilled Tool Output: tool=${toolName}, id=${spill.id}, ` +
    `relPath=${spill.relPath}, byteSize=${spill.byteSize}, sha256=${spill.sha256}]`
  const trimmedPreview = preview?.trim() ?? ''
  if (trimmedPreview.length === 0) {
    return locatorLine
  }
  return `${clampPreviewText(trimmedPreview, MAX_SPILL_PREVIEW_CHARS)}\n${locatorLine}`
}

function projectCompactionEvent(event: AgentEventRecord): LlmMessage | null {
  const summary = typeof event.payload.summary === 'string' ? event.payload.summary.trim() : ''
  if (summary.length === 0) return null
  const replacesThroughSeq =
    typeof event.payload.replacesThroughSeq === 'number' ? event.payload.replacesThroughSeq : null
  const heading =
    replacesThroughSeq !== null
      ? `[Conversation Summary (compacted through seq ${replacesThroughSeq})]`
      : '[Conversation Summary]'
  return {
    role: LlmMessageRole.SYSTEM,
    content: [{ type: ContentBlockType.TEXT, text: `${heading}\n${summary}` }],
  }
}

function projectUserMessageEvent(event: AgentEventRecord): LlmMessage | null {
  const blocks = extractInlineContentBlocks(event.payload.content).filter((block) =>
    ALLOWED_USER_MESSAGE_BLOCK_TYPES.has(block.type),
  )
  if (blocks.length > 0) {
    return { role: LlmMessageRole.USER, content: blocks }
  }
  if (typeof event.payload.text === 'string' && event.payload.text.length > 0) {
    return {
      role: LlmMessageRole.USER,
      content: [{ type: ContentBlockType.TEXT, text: event.payload.text }],
    }
  }
  return null
}

function projectAssistantMessageEvent(event: AgentEventRecord): LlmMessage | null {
  const blocks = extractInlineContentBlocks(event.payload.content)
  if (blocks.length === 0) return null
  return { role: LlmMessageRole.ASSISTANT, content: blocks }
}

function projectToolCallEvent(event: AgentEventRecord): LlmMessage | null {
  const toolCallId = typeof event.payload.toolCallId === 'string' ? event.payload.toolCallId : ''
  const toolName = typeof event.payload.toolName === 'string' ? event.payload.toolName : ''
  if (toolCallId.length === 0 || toolName.length === 0) return null
  const rawInput = isPlainRecord(event.payload.input) ? event.payload.input : Object.freeze({})
  const continuationToken =
    typeof event.payload.continuationToken === 'string' &&
    event.payload.continuationToken.length > 0
      ? event.payload.continuationToken
      : undefined
  return {
    role: LlmMessageRole.ASSISTANT,
    content: [
      {
        type: ContentBlockType.TOOL_USE,
        id: toolCallId,
        name: toolName,
        input: rawInput,
        ...(continuationToken !== undefined ? { continuationToken } : {}),
      },
    ],
  }
}

function resolveToolResultErrorFlag(payload: Readonly<Record<string, unknown>>): boolean {
  if (typeof payload.isError === 'boolean') return payload.isError
  if (typeof payload.ok === 'boolean') return !payload.ok
  return false
}

function resolveProjectedToolResultContent(params: {
  readonly toolName: string
  readonly spill: SpillLocator | null
  readonly inlineBlocks: readonly ContentBlock[]
  readonly rawPreview: string
  readonly isEligibleForMicrocompact: boolean
  readonly inlineCharLimit: number
}): readonly ContentBlock[] {
  if (params.spill !== null) {
    return [
      {
        type: ContentBlockType.TEXT,
        text: formatSpillLocatorSummary(params.toolName, params.spill, params.rawPreview),
      },
    ]
  }
  if (params.isEligibleForMicrocompact && params.rawPreview.length > params.inlineCharLimit) {
    return [
      {
        type: ContentBlockType.TEXT,
        text: `[Folded historical tool output: ${params.toolName}, ${params.rawPreview.length} chars]`,
      },
    ]
  }
  const nonEmptyInlineBlocks = params.inlineBlocks.filter(
    (block) => block.type !== ContentBlockType.TEXT || block.text.length > 0,
  )
  if (nonEmptyInlineBlocks.length > 0) {
    return nonEmptyInlineBlocks
  }
  const fallbackText = params.rawPreview.length > 0 ? params.rawPreview : EMPTY_TOOL_OUTPUT_TEXT
  return [{ type: ContentBlockType.TEXT, text: fallbackText }]
}

function projectToolResultEvent(
  event: AgentEventRecord,
  isEligibleForMicrocompact: boolean,
  inlineCharLimit: number,
): LlmMessage | null {
  const toolCallId = typeof event.payload.toolCallId === 'string' ? event.payload.toolCallId : ''
  if (toolCallId.length === 0) return null
  const toolName = typeof event.payload.toolName === 'string' ? event.payload.toolName : 'tool'
  const isError = resolveToolResultErrorFlag(event.payload)
  const spill = isSpillLocator(event.payload.spill) ? event.payload.spill : null
  const inlineBlocks = extractInlineContentBlocks(event.payload.content)
  const rawPreview =
    typeof event.payload.preview === 'string'
      ? event.payload.preview
      : extractTextFromBlocks(inlineBlocks)
  const projectedContent = resolveProjectedToolResultContent({
    toolName,
    spill,
    inlineBlocks,
    rawPreview,
    isEligibleForMicrocompact,
    inlineCharLimit,
  })

  return {
    role: LlmMessageRole.USER,
    content: [
      {
        type: ContentBlockType.TOOL_RESULT,
        toolUseId: toolCallId,
        content: projectedContent,
        isError,
      },
    ],
  }
}

function projectSingleVisibleEvent(
  event: AgentEventRecord,
  isEligibleForMicrocompact: boolean,
  inlineCharLimit: number,
): LlmMessage | null {
  if (event.surface === EventSurface.REPLACE || event.type === AgentEventType.COMPACTION_APPLIED) {
    return projectCompactionEvent(event)
  }
  switch (event.type) {
    case AgentEventType.USER_MESSAGE:
      return projectUserMessageEvent(event)
    case AgentEventType.ASSISTANT_MESSAGE:
      return projectAssistantMessageEvent(event)
    case AgentEventType.TOOL_CALL:
      return projectToolCallEvent(event)
    case AgentEventType.TOOL_RESULT:
      return projectToolResultEvent(event, isEligibleForMicrocompact, inlineCharLimit)
    default:
      return null
  }
}

function collectVisibleWindow(events: readonly AgentEventRecord[]): readonly AgentEventRecord[] {
  const ordered = ensureAscendingSeqOrder(events)
  const sliceStart = Math.max(findLatestVisibleReplaceIndex(ordered), 0)

  const visible: AgentEventRecord[] = []
  for (let index = sliceStart; index < ordered.length; index += 1) {
    const event = ordered[index]
    if (!event || event.surface === EventSurface.EPHEMERAL) continue
    visible.push(event)
  }
  return visible
}

function computeFoldableToolResultSeqs(
  visibleEvents: readonly AgentEventRecord[],
  options?: DeriveMessagesOptions,
): ReadonlySet<number> {
  if (!options?.microcompact?.enabled) {
    return new Set<number>()
  }
  const toolResultSeqs: number[] = []
  for (const event of visibleEvents) {
    if (event.type === AgentEventType.TOOL_RESULT) {
      toolResultSeqs.push(event.seq)
    }
  }
  const keepCount = Math.max(0, options.microcompact.keepRecentToolResults)
  const foldCount = Math.max(0, toolResultSeqs.length - keepCount)
  return new Set<number>(toolResultSeqs.slice(0, foldCount))
}

function appendOrMergeMessage(target: LlmMessage[], nextMessage: LlmMessage): void {
  const previous = target[target.length - 1]
  const shouldMergeConsecutive =
    previous !== undefined &&
    previous.role === nextMessage.role &&
    previous.role !== LlmMessageRole.SYSTEM
  if (shouldMergeConsecutive) {
    target[target.length - 1] = {
      role: previous.role,
      content: [...previous.content, ...nextMessage.content],
    }
    return
  }
  target.push(nextMessage)
}

function createMissingToolResultBlock(toolUseId: string): ToolResultContentBlock {
  return {
    type: ContentBlockType.TOOL_RESULT,
    toolUseId,
    content: [{ type: ContentBlockType.TEXT, text: RECOVERED_MISSING_TOOL_RESULT_TEXT }],
    isError: true,
  }
}

function collectOrderedToolUseIds(blocks: readonly ContentBlock[]): readonly string[] {
  const orderedIds: string[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    if (block.type !== ContentBlockType.TOOL_USE || seen.has(block.id)) continue
    seen.add(block.id)
    orderedIds.push(block.id)
  }
  return orderedIds
}

function repairFollowingToolResultUserMessage(
  expectedToolUseIds: readonly string[],
  followingUserMessage: LlmMessage,
): LlmMessage {
  const expectedSet = new Set(expectedToolUseIds)
  const seenResultIds = new Set<string>()
  const matchedResults: ToolResultContentBlock[] = []
  const trailingUserBlocks: ContentBlock[] = []

  for (const block of followingUserMessage.content) {
    if (block.type !== ContentBlockType.TOOL_RESULT) {
      trailingUserBlocks.push(block)
      continue
    }
    if (!expectedSet.has(block.toolUseId) || seenResultIds.has(block.toolUseId)) {
      continue
    }
    seenResultIds.add(block.toolUseId)
    matchedResults.push(block)
  }

  for (const expectedId of expectedToolUseIds) {
    if (!seenResultIds.has(expectedId)) {
      matchedResults.push(createMissingToolResultBlock(expectedId))
    }
  }

  return {
    role: LlmMessageRole.USER,
    content: [...matchedResults, ...trailingUserBlocks],
  }
}

function stripOrphanedToolResults(userMessage: LlmMessage): LlmMessage | null {
  const remainingBlocks = userMessage.content.filter(
    (block) => block.type !== ContentBlockType.TOOL_RESULT,
  )
  if (remainingBlocks.length === 0) return null
  return { role: LlmMessageRole.USER, content: remainingBlocks }
}

/**
 * Linearly enforce strict `tool_use` / `tool_result` pairing invariants across projected messages:
 * - Every `ASSISTANT` message with `tool_use` IDs `U` is immediately followed by a `USER` message
 *   containing exactly one `tool_result` per `id ∈ U` (deduplicating duplicates, stripping stray
 *   `toolUseId ∉ U` blocks, and synthesizing `[Recovered missing tool result]` errors for gaps).
 * - Any orphaned `tool_result` block not immediately preceded by a matching `ASSISTANT` `tool_use`
 *   (such as stragglers crossing a `surface = 'replace'` compaction boundary) is stripped.
 *
 * @param messages - Merged {@link LlmMessage} sequence produced by event projection.
 * @returns Protocol-compliant {@link LlmMessage} array with 100% closed tool pairings.
 */
export function enforceToolPairingInvariants(messages: readonly LlmMessage[]): LlmMessage[] {
  const normalized: LlmMessage[] = []
  let index = 0

  while (index < messages.length) {
    const current = messages[index]
    if (!current) {
      index += SINGLE_MESSAGE_STEP
      continue
    }
    if (current.role === LlmMessageRole.USER) {
      const cleanedUser = stripOrphanedToolResults(current)
      if (cleanedUser) appendOrMergeMessage(normalized, cleanedUser)
      index += SINGLE_MESSAGE_STEP
      continue
    }
    if (current.role !== LlmMessageRole.ASSISTANT) {
      normalized.push(current)
      index += SINGLE_MESSAGE_STEP
      continue
    }

    const expectedToolUseIds = collectOrderedToolUseIds(current.content)
    appendOrMergeMessage(normalized, current)
    if (expectedToolUseIds.length === 0) {
      index += SINGLE_MESSAGE_STEP
      continue
    }

    const following = messages[index + SINGLE_MESSAGE_STEP]
    if (following?.role === LlmMessageRole.USER) {
      normalized.push(repairFollowingToolResultUserMessage(expectedToolUseIds, following))
      index += PAIRED_MESSAGE_STEP
      continue
    }
    normalized.push({
      role: LlmMessageRole.USER,
      content: expectedToolUseIds.map((id) => createMissingToolResultBlock(id)),
    })
    index += SINGLE_MESSAGE_STEP
  }

  return normalized
}

/**
 * Pure, side-effect-free projection deriving the exact model-visible {@link LlmMessage} sequence
 * from persisted `agent_events` records (enforcing the *Model-visible means logged* invariant).
 *
 * - Locates the latest visible `surface = 'replace'` compaction anchor and ignores replaced history.
 * - Strictly skips all `surface = 'ephemeral'` events (e.g. `assistant.attempt`).
 * - Whitelists `user.message` blocks to `text` / `image` / `file`, rejecting spoofed tool blocks.
 * - Renders `spill` tool outputs as compact previews + immutable locator summaries without disk I/O.
 * - Enforces strict `tool_use` ↔ `tool_result` pairing invariants for provider protocol compliance.
 *
 * @param events - Persisted {@link AgentEventRecord} sequence.
 * @param options - Optional in-memory `microcompact` folding settings.
 * @returns Deterministic read-only list of {@link LlmMessage} entries.
 */
export function deriveMessages(
  events: readonly AgentEventRecord[],
  options?: DeriveMessagesOptions,
): readonly LlmMessage[] {
  if (events.length === 0) return Object.freeze([])

  const visibleEvents = collectVisibleWindow(events)
  const foldableToolResultSeqs = computeFoldableToolResultSeqs(visibleEvents, options)
  const inlineCharLimit = options?.microcompact?.inlineCharLimit ?? MAX_SPILL_PREVIEW_CHARS

  const messages: LlmMessage[] = []
  for (const event of visibleEvents) {
    const projected = projectSingleVisibleEvent(
      event,
      foldableToolResultSeqs.has(event.seq),
      inlineCharLimit,
    )
    if (!projected) continue
    appendOrMergeMessage(messages, projected)
  }

  return Object.freeze(enforceToolPairingInvariants(messages))
}
