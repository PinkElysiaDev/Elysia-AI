import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import {
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  GitFork,
  RotateCcw,
  Sparkles,
} from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import type { LiveAgentStreamEvent, StreamingAgentDraft } from '../../lib/store.ts'
import { SESSION_TITLE_UPDATED_EVENT_TYPE } from '../../lib/ws-client.ts'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  StudioCollapse,
  StudioModal,
} from '../ui/index.ts'
import { AgentMarkdownContent, useClipboardCopyFeedback } from './AgentMarkdownContent.tsx'
import {
  extractHarnessToolMetadata,
  HarnessToolCard,
  PlanArtifactCard,
} from './AgentRichToolCards.tsx'
import { isPlainRecord, readNonEmptyString, unwrapEventPayload } from './agent-session-tuning.ts'
import {
  DEFAULT_PLAN_TITLE,
  EXIT_PLAN_MODE_TOOL_NAME,
  PLAN_RESOLVED_EVENT_TYPE,
  PLAN_STATUS_PENDING,
  PLAN_STATUS_STREAMING,
  PLAN_SUBMITTED_EVENT_TYPE,
  projectSessionPlans,
  SESSION_MODE_CHANGED_EVENT_TYPE,
  type SessionPlanItem,
} from './plan-projection.ts'

const JSON_INDENT_SPACES = 2
const SNIPPET_MAX_CHARS = 28
const CONTEXT_TAG_MAX_CHARS = 32
const IMAGE_KEY_PREFIX_LENGTH = 32
const ELLIPSIS_SUFFIX = '…'
const NEWLINE_CHAR = '\n'
const TURN_STEP_KEY_SEPARATOR = ':'
const SINGLE_SPACE = ' '
const COLLAPSE_WHITESPACE_PATTERN = /\s+/g

const USER_MESSAGE_EVENT_TYPE = 'user.message'
const ASSISTANT_MESSAGE_EVENT_TYPE = 'assistant.message'
const TOOL_CALL_EVENT_TYPE = 'tool.call'
const TOOL_RESULT_EVENT_TYPE = 'tool.result'
const TURN_END_EVENT_TYPE = 'turn.end'
const TURN_COMPLETED_EVENT_TYPE = 'turn.completed'
const TURN_ABORTED_EVENT_TYPE = 'turn.aborted'
const TURN_ERROR_EVENT_TYPE = 'turn.error'
const CONTENT_BLOCK_TYPE_TEXT = 'text'
const CONTENT_BLOCK_TYPE_THINKING = 'thinking'
const CONTENT_BLOCK_TYPE_IMAGE = 'image'
const CONTENT_BLOCK_TYPE_FILE = 'file'
const DEFAULT_IMAGE_MIME = 'image/png'
const DEFAULT_FILE_MIME = 'application/octet-stream'
const DEFAULT_FILE_NAME = '附件文件'
const DATA_URL_PREFIX = 'data:'
const DATA_URL_BASE64_INFIX = ';base64,'
const IMAGE_SNIPPET_FALLBACK = '[图片]'
const FILE_SNIPPET_PREFIX = '[文件: '
const FILE_SNIPPET_SUFFIX = ']'
const WORKSPACE_CONTEXT_PREFIX_PATTERN =
  /^\s*<workspace-context>([\s\S]*?)<\/workspace-context>\s*/i
const CONTEXT_HEADER_LINE_PATTERN = /^\[上下文引用:\s*([^\]]+)\]/

const LEADING_AT_CHAR = '@'
const PERSISTED_KEY_PREFIX = 'persisted-'
const LIVE_KEY_PREFIX = 'live-'
const STREAMING_KEY_PREFIX = 'streaming-'
const STREAMING_PLAN_KEY_PREFIX = 'streaming-plan-'
const INLINE_PLAN_FALLBACK_ID = 'inline-plan'
const LIVE_EVENT_TEST_ID_PREFIX = 'agent-live-event-'
const STREAMING_DRAFT_TEST_ID_PREFIX = 'agent-streaming-draft-'
const LOAD_EARLIER_BTN_TEST_ID = 'agent-load-earlier-btn'
const EMPTY_PLAN_ID_SET: ReadonlySet<string> = new Set()

const TEXT_PAYLOAD_KEYS = ['text', 'preview'] as const
const THINKING_PAYLOAD_KEYS = ['thinking'] as const
const TOOL_NAME_PAYLOAD_KEYS = ['toolName'] as const
const TOOL_CALL_ID_PAYLOAD_KEYS = ['toolCallId'] as const
const TOOL_INPUT_PAYLOAD_KEYS = ['input', 'normalizedArgs'] as const
const TOOL_RESULT_PAYLOAD_KEYS = ['content', 'preview', 'result'] as const
const ERROR_MESSAGE_PAYLOAD_KEYS = ['errorMessage', 'reason'] as const

const THINKING_LABEL = '思考过程'
const WELCOME_HEADING = '今天想做点什么？'
const TURN_ABORTED_LABEL = '已停止生成'
const TURN_ERROR_FALLBACK = '本轮回复未能完成'
const UNKNOWN_TOOL_LABEL = '未知工具'
const TOOL_RESULT_FALLBACK_LABEL = '工具结果'
const TOOL_CALL_LABEL_PREFIX = '调用工具'
const TOOL_ARGS_LABEL = '参数'
const TOOL_RESULT_LABEL = '结果'
const COPY_REPLY_LABEL = '复制'
const COPY_REPLY_ARIA_LABEL = '复制回复'
const COPIED_REPLY_LABEL = '已复制'
const REGENERATE_LABEL = '重新生成'
const FORK_HERE_LABEL = '分叉会话'
const FORK_HERE_ARIA_LABEL = '从此分叉会话'
const RETRY_LABEL = '重试'
const RETRY_TURN_ARIA_LABEL = '重试本轮提问'
const LOAD_EARLIER_LABEL = '加载更早消息'
const LOADING_EARLIER_LABEL = '正在加载…'
const PREVIEW_IMAGE_ARIA_LABEL = '预览图片附件'
const DEFAULT_IMAGE_PREVIEW_TITLE = '图片预览'

const ASSISTANT_INDENT_CLASS = 'pl-9'
const ACTION_BUTTON_CLASS =
  'inline-flex items-center gap-1 rounded-[var(--studio-radius-xs)] px-1.5 py-0.5 text-[11px] text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] transition-colors cursor-pointer'
const CREST_AVATAR_CLASS =
  'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rotate-45 rounded-[var(--studio-radius-xs)] border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)]'
const TURN_NOTICE_BASE_CLASS =
  'inline-flex items-center gap-2 rounded-[var(--studio-radius-sm)] border px-3 py-1.5 text-xs'
const TURN_NOTICE_DANGER_CLASS =
  'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
const TURN_NOTICE_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]'
const LOAD_EARLIER_BUTTON_CLASS =
  'inline-flex items-center gap-1.5 rounded-full border border-[var(--studio-hairline)] bg-[var(--studio-surface)] px-3.5 py-1 text-xs text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] disabled:opacity-60 disabled:cursor-not-allowed transition-colors cursor-pointer'
const TIMELINE_COMPACT_CLASS = 'max-w-full space-y-3.5'
const TIMELINE_REGULAR_CLASS = 'max-w-3xl mx-auto space-y-5'

const COMPACT_WELCOME_LAYOUT = {
  outer: 'min-h-full flex flex-col items-center justify-center text-center py-8 px-3',
  inner: 'flex flex-col items-center space-y-4 w-full',
  heading: 'studio-display-title text-xl text-[var(--studio-ink-primary)]',
  promptList: 'flex flex-col w-full gap-1.5',
  promptButton: 'justify-start text-left',
} as const

const REGULAR_WELCOME_LAYOUT = {
  outer: 'min-h-full flex flex-col items-center justify-center text-center py-12 px-4',
  inner: 'flex flex-col items-center space-y-6 max-w-2xl',
  heading: 'studio-display-title text-2xl text-[var(--studio-ink-primary)]',
  promptList: 'flex flex-wrap items-center justify-center gap-2',
  promptButton: undefined,
} as const

const SETTLED_TURN_EVENT_TYPES: ReadonlySet<string> = new Set([
  TURN_END_EVENT_TYPE,
  TURN_COMPLETED_EVENT_TYPE,
  TURN_ERROR_EVENT_TYPE,
  TURN_ABORTED_EVENT_TYPE,
])

/** Step-level index of committed `assistant.message` events used to retire matching drafts. */
export interface CommittedAssistantSteps {
  readonly turnStepKeys: ReadonlySet<string>
  readonly turnIdsWithAnyAssistant: ReadonlySet<string>
  readonly latestTimestampWithoutStepByTurn: ReadonlyMap<string, number>
}

const SILENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn.started',
  TURN_COMPLETED_EVENT_TYPE,
  TURN_END_EVENT_TYPE,
  'inbox.enqueued',
  'inbox.dequeued',
  'tool.approval_requested',
  'tool.approval_resolved',
  'compaction.applied',
  'skill.loaded',
  'recovery.applied',
  PLAN_RESOLVED_EVENT_TYPE,
  SESSION_MODE_CHANGED_EVENT_TYPE,
  SESSION_TITLE_UPDATED_EVENT_TYPE,
])

const STARTER_PROMPTS: readonly string[] = [
  '查看当前运行状态与可用工具',
  '帮我规划一套多平台机器人能力',
  '测试时间查询与基础工具调用',
]

interface TimelineImageAttachment {
  readonly mimeType: string
  readonly src: string
  readonly name?: string
}

interface TimelineFileAttachment {
  readonly name: string
  readonly mimeType: string
}

interface ExtractedEventDetails {
  readonly text?: string
  readonly thinking?: string
  readonly images: readonly TimelineImageAttachment[]
  readonly files: readonly TimelineFileAttachment[]
  readonly contextTags: readonly string[]
  readonly toolName?: string
  readonly toolCallId?: string
  readonly toolInput?: unknown
  readonly toolResult?: unknown
  readonly toolResultMetadata?: unknown
  readonly isToolError: boolean
  readonly errorMessage?: string
}

interface PairedToolOutcome {
  readonly toolName?: string
  readonly resultContent?: unknown
  readonly metadata?: unknown
  readonly isError: boolean
}

interface TimelineEntry {
  readonly key: string
  readonly eventType: string
  readonly details: ExtractedEventDetails
  readonly planId?: string
  readonly testId?: string
  readonly seq?: number
  readonly precedingUserText?: string
}

function readOptionalText(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = readNonEmptyString(record, key)
    if (candidate !== undefined) return candidate
  }
  return undefined
}

function readFirstDefined(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key]
  }
  return undefined
}

function extractImageFromRecord(
  record: Readonly<Record<string, unknown>>,
): TimelineImageAttachment | null {
  const mimeType = readNonEmptyString(record, 'mimeType') ?? DEFAULT_IMAGE_MIME
  const url = readNonEmptyString(record, 'url')
  const dataBase64 = readNonEmptyString(record, 'dataBase64')
  const src =
    url ??
    (dataBase64 ? `${DATA_URL_PREFIX}${mimeType}${DATA_URL_BASE64_INFIX}${dataBase64}` : undefined)
  if (!src) return null
  const name = readNonEmptyString(record, 'name')
  return { mimeType, src, ...(name ? { name } : {}) }
}

function extractFileFromRecord(record: Readonly<Record<string, unknown>>): TimelineFileAttachment {
  return {
    name: readNonEmptyString(record, 'name') ?? DEFAULT_FILE_NAME,
    mimeType: readNonEmptyString(record, 'mimeType') ?? DEFAULT_FILE_MIME,
  }
}

function extractBlocksFromContent(content: unknown): {
  readonly text?: string
  readonly thinking?: string
  readonly images: readonly TimelineImageAttachment[]
  readonly files: readonly TimelineFileAttachment[]
} {
  if (!Array.isArray(content)) return { images: [], files: [] }
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const images: TimelineImageAttachment[] = []
  const files: TimelineFileAttachment[] = []

  for (const block of content) {
    if (!isPlainRecord(block)) continue
    if (block.type === CONTENT_BLOCK_TYPE_TEXT && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === CONTENT_BLOCK_TYPE_THINKING && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking)
    } else if (block.type === CONTENT_BLOCK_TYPE_IMAGE) {
      const image = extractImageFromRecord(block)
      if (image) images.push(image)
    } else if (block.type === CONTENT_BLOCK_TYPE_FILE) {
      files.push(extractFileFromRecord(block))
    }
  }

  return {
    ...(textParts.length > 0 ? { text: textParts.join('') } : {}),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join('') } : {}),
    images,
    files,
  }
}

function extractAttachmentsFromArray(rawAttachments: unknown): {
  readonly images: readonly TimelineImageAttachment[]
  readonly files: readonly TimelineFileAttachment[]
} {
  if (!Array.isArray(rawAttachments)) return { images: [], files: [] }
  const images: TimelineImageAttachment[] = []
  const files: TimelineFileAttachment[] = []
  for (const rawAttachment of rawAttachments) {
    if (!isPlainRecord(rawAttachment)) continue
    if (rawAttachment.kind === CONTENT_BLOCK_TYPE_IMAGE) {
      const image = extractImageFromRecord(rawAttachment)
      if (image) images.push(image)
    } else if (rawAttachment.kind === CONTENT_BLOCK_TYPE_FILE) {
      files.push(extractFileFromRecord(rawAttachment))
    }
  }
  return { images, files }
}

function extractContextTagsFromBlock(blockBody: string): readonly string[] {
  const lines = blockBody.split(NEWLINE_CHAR)
  const headerTags: string[] = []
  for (const line of lines) {
    const trimmedLine = line.trim()
    if (!trimmedLine) continue
    const headerMatch = CONTEXT_HEADER_LINE_PATTERN.exec(trimmedLine)
    if (headerMatch?.[1]) {
      headerTags.push(headerMatch[1].trim())
    }
  }
  if (headerTags.length > 0) return headerTags

  const firstLine = lines[0]?.trim() ?? ''
  if (firstLine.length === 0) return []
  const truncatedTag =
    firstLine.length > CONTEXT_TAG_MAX_CHARS
      ? `${firstLine.slice(0, CONTEXT_TAG_MAX_CHARS)}${ELLIPSIS_SUFFIX}`
      : firstLine
  return [truncatedTag]
}

function parseWorkspaceContextPrefix(rawText: string | undefined): {
  readonly text?: string
  readonly contextTags: readonly string[]
} {
  if (!rawText) return { contextTags: [] }
  let remaining = rawText
  const contextTags: string[] = []

  while (true) {
    const match = WORKSPACE_CONTEXT_PREFIX_PATTERN.exec(remaining)
    if (!match) break
    const body = (match[1] ?? '').trim()
    if (body.length > 0) {
      contextTags.push(...extractContextTagsFromBlock(body))
    }
    remaining = remaining.slice(match[0].length)
  }

  const cleanedText = remaining.length > 0 ? remaining : undefined
  return { ...(cleanedText !== undefined ? { text: cleanedText } : {}), contextTags }
}

function extractToolResultMetadata(payload: Readonly<Record<string, unknown>>): unknown {
  if (payload.metadata !== undefined && payload.metadata !== null) {
    return payload.metadata
  }
  return isPlainRecord(payload.result) ? payload.result.metadata : undefined
}

function extractDetailsFromRecord(
  eventType: string,
  rawPayload: Readonly<Record<string, unknown>>,
  liveOverrides?: {
    readonly text?: string
    readonly thinking?: string
    readonly toolName?: string
  },
): ExtractedEventDetails {
  const payload = unwrapEventPayload(rawPayload)
  const blocks = extractBlocksFromContent(payload.content)
  const payloadAttachments = extractAttachmentsFromArray(payload.attachments)
  const isToolResult = eventType === TOOL_RESULT_EVENT_TYPE
  const rawText =
    liveOverrides?.text ??
    (isToolResult ? undefined : (readOptionalText(payload, TEXT_PAYLOAD_KEYS) ?? blocks.text))
  const parsedContext =
    eventType === USER_MESSAGE_EVENT_TYPE
      ? parseWorkspaceContextPrefix(rawText)
      : { text: rawText, contextTags: [] }
  const thinking =
    liveOverrides?.thinking ?? readOptionalText(payload, THINKING_PAYLOAD_KEYS) ?? blocks.thinking
  const toolName = liveOverrides?.toolName ?? readOptionalText(payload, TOOL_NAME_PAYLOAD_KEYS)
  const toolCallId = readOptionalText(payload, TOOL_CALL_ID_PAYLOAD_KEYS)
  const toolInput = readFirstDefined(payload, TOOL_INPUT_PAYLOAD_KEYS)
  const toolResult = isToolResult ? readFirstDefined(payload, TOOL_RESULT_PAYLOAD_KEYS) : undefined
  const toolResultMetadata = isToolResult ? extractToolResultMetadata(payload) : undefined
  const isToolError = payload.isError === true || payload.ok === false
  const errorMessage = readOptionalText(payload, ERROR_MESSAGE_PAYLOAD_KEYS)

  return {
    ...(parsedContext.text !== undefined ? { text: parsedContext.text } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    images: [...blocks.images, ...payloadAttachments.images],
    files: [...blocks.files, ...payloadAttachments.files],
    contextTags: parsedContext.contextTags,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(toolInput !== undefined ? { toolInput } : {}),
    ...(toolResult !== undefined ? { toolResult } : {}),
    ...(toolResultMetadata !== undefined ? { toolResultMetadata } : {}),
    isToolError,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  }
}

function formatPrettyValue(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const blockTexts = value
      .map((block) => (isPlainRecord(block) && typeof block.text === 'string' ? block.text : null))
      .filter((blockText): blockText is string => blockText !== null)
    if (blockTexts.length === value.length && blockTexts.length > 0) {
      return blockTexts.join(NEWLINE_CHAR)
    }
  }
  try {
    return JSON.stringify(value, null, JSON_INDENT_SPACES)
  } catch {
    return String(value)
  }
}

function resolveToolCallTone(outcome: PairedToolOutcome | undefined): LunarTone {
  if (outcome === undefined) return 'accent'
  return outcome.isError ? 'danger' : 'ok'
}

/**
 * Collect turn IDs that have reached a terminal persisted or live event state.
 *
 * @param persistedEvents - Events loaded from `agent/getThread`.
 * @param liveEvents - Events received over the WebSocket stream.
 * @returns Set of settled `turnId` strings.
 */
export function collectSettledTurnIds(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): ReadonlySet<string> {
  const settledTurnIds = new Set<string>()
  for (const persistedEvent of persistedEvents) {
    if (SETTLED_TURN_EVENT_TYPES.has(persistedEvent.type)) {
      settledTurnIds.add(persistedEvent.turnId)
    }
  }
  for (const liveEvent of liveEvents) {
    if (liveEvent.turnId !== undefined && SETTLED_TURN_EVENT_TYPES.has(liveEvent.type)) {
      settledTurnIds.add(liveEvent.turnId)
    }
  }
  return settledTurnIds
}

function buildTurnStepKey(turnId: string, stepId: string): string {
  return `${turnId}${TURN_STEP_KEY_SEPARATOR}${stepId}`
}

function buildStreamingDraftKey(draft: StreamingAgentDraft): string {
  return draft.stepId.length > 0 ? buildTurnStepKey(draft.turnId, draft.stepId) : draft.turnId
}

function recordCommittedAssistantEvent(
  target: {
    readonly turnStepKeys: Set<string>
    readonly turnIdsWithAnyAssistant: Set<string>
    readonly latestTimestampWithoutStepByTurn: Map<string, number>
  },
  turnId: string,
  stepId: string | null | undefined,
  timestamp: number,
): void {
  target.turnIdsWithAnyAssistant.add(turnId)
  if (typeof stepId === 'string' && stepId.length > 0) {
    target.turnStepKeys.add(buildTurnStepKey(turnId, stepId))
    return
  }
  const previousTimestamp = target.latestTimestampWithoutStepByTurn.get(turnId)
  if (previousTimestamp === undefined || timestamp > previousTimestamp) {
    target.latestTimestampWithoutStepByTurn.set(turnId, timestamp)
  }
}

/**
 * Collect committed `assistant.message` turn/step pairs across persisted and live events so
 * Step-1 prelude messages never suppress Step-2 streaming drafts.
 *
 * @param persistedEvents - Events loaded from `agent/getThread`.
 * @param liveEvents - Events received over the WebSocket stream.
 * @returns Indexed committed assistant step state.
 */
export function collectCommittedAssistantSteps(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): CommittedAssistantSteps {
  const index = {
    turnStepKeys: new Set<string>(),
    turnIdsWithAnyAssistant: new Set<string>(),
    latestTimestampWithoutStepByTurn: new Map<string, number>(),
  }
  for (const persistedEvent of persistedEvents) {
    if (persistedEvent.type !== ASSISTANT_MESSAGE_EVENT_TYPE) continue
    recordCommittedAssistantEvent(
      index,
      persistedEvent.turnId,
      persistedEvent.stepId,
      persistedEvent.createdAt,
    )
  }
  for (const liveEvent of liveEvents) {
    if (liveEvent.type !== ASSISTANT_MESSAGE_EVENT_TYPE || liveEvent.turnId === undefined) continue
    recordCommittedAssistantEvent(index, liveEvent.turnId, liveEvent.stepId, liveEvent.timestamp)
  }
  return index
}

/**
 * Determine whether a streaming draft has been superseded by a committed `assistant.message`.
 *
 * @param draft - Active or completed streaming draft.
 * @param committedSteps - Index returned by {@link collectCommittedAssistantSteps}.
 * @returns `true` when the draft's exact step (or legacy stepless turn) is already persisted.
 */
export function isDraftCommittedByAssistantMessage(
  draft: StreamingAgentDraft,
  committedSteps: CommittedAssistantSteps,
): boolean {
  if (draft.stepId.length === 0) {
    return committedSteps.turnIdsWithAnyAssistant.has(draft.turnId)
  }
  if (committedSteps.turnStepKeys.has(buildTurnStepKey(draft.turnId, draft.stepId))) {
    return true
  }
  // Legacy stepless mocks match by turnId unless a newer step draft arrived after that message.
  const latestSteplessTimestamp = committedSteps.latestTimestampWithoutStepByTurn.get(draft.turnId)
  return latestSteplessTimestamp !== undefined && draft.updatedAt <= latestSteplessTimestamp
}

function deduplicateTimelineStreams(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
  streamingDrafts: readonly StreamingAgentDraft[],
): {
  readonly dedupedLiveEvents: readonly LiveAgentStreamEvent[]
  readonly visibleDrafts: readonly StreamingAgentDraft[]
} {
  const persistedSeqs = new Set(persistedEvents.map((persistedEvent) => persistedEvent.seq))
  const settledTurnIds = collectSettledTurnIds(persistedEvents, liveEvents)
  const committedSteps = collectCommittedAssistantSteps(persistedEvents, liveEvents)
  return {
    dedupedLiveEvents: liveEvents.filter(
      (event) => event.seq <= 0 || !persistedSeqs.has(event.seq),
    ),
    visibleDrafts: streamingDrafts.filter(
      (draft) =>
        !settledTurnIds.has(draft.turnId) &&
        !isDraftCommittedByAssistantMessage(draft, committedSteps),
    ),
  }
}

function pairToolOutcomes(entries: readonly TimelineEntry[]): {
  readonly resultsByCallId: ReadonlyMap<string, PairedToolOutcome>
  readonly pairedCallIds: ReadonlySet<string>
} {
  const resultsByCallId = new Map<string, PairedToolOutcome>()
  const pairedCallIds = new Set<string>()
  for (const entry of entries) {
    const callId = entry.details.toolCallId
    if (!callId) continue
    if (entry.eventType === TOOL_CALL_EVENT_TYPE) {
      pairedCallIds.add(callId)
    } else if (entry.eventType === TOOL_RESULT_EVENT_TYPE) {
      resultsByCallId.set(callId, {
        toolName: entry.details.toolName,
        resultContent: entry.details.toolResult,
        ...(entry.details.toolResultMetadata !== undefined
          ? { metadata: entry.details.toolResultMetadata }
          : {}),
        isError: entry.details.isToolError,
      })
    }
  }
  return { resultsByCallId, pairedCallIds }
}

function extractPlanIdForEntry(
  eventType: string,
  rawPayload: Readonly<Record<string, unknown>>,
): string | undefined {
  if (eventType !== PLAN_SUBMITTED_EVENT_TYPE) return undefined
  return readNonEmptyString(unwrapEventPayload(rawPayload), 'planId')
}

function buildTimelineEntries(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): readonly TimelineEntry[] {
  const rawEntries: TimelineEntry[] = [
    ...persistedEvents.map((persistedEvent) => {
      const planId = extractPlanIdForEntry(persistedEvent.type, persistedEvent.payload)
      return {
        key: `${PERSISTED_KEY_PREFIX}${String(persistedEvent.seq)}`,
        eventType: persistedEvent.type,
        details: extractDetailsFromRecord(persistedEvent.type, persistedEvent.payload),
        ...(planId !== undefined ? { planId } : {}),
        seq: persistedEvent.seq,
      }
    }),
    ...liveEvents.map((event) => {
      const payload = event.payload ?? {}
      const planId = extractPlanIdForEntry(event.type, payload)
      return {
        key: `${LIVE_KEY_PREFIX}${String(event.seq)}-${String(event.timestamp)}`,
        eventType: event.type,
        details: extractDetailsFromRecord(event.type, payload, {
          text: event.text,
          thinking: event.thinking,
          toolName: event.toolName,
        }),
        ...(planId !== undefined ? { planId } : {}),
        testId: `${LIVE_EVENT_TEST_ID_PREFIX}${String(event.seq)}`,
        ...(event.seq > 0 ? { seq: event.seq } : {}),
      }
    }),
  ]

  let lastUserText: string | undefined
  return rawEntries.map((entry) => {
    if (entry.eventType === USER_MESSAGE_EVENT_TYPE) {
      if (entry.details.text) {
        lastUserText = entry.details.text
      }
      return entry
    }
    if (!lastUserText) return entry
    return {
      ...entry,
      precedingUserText: lastUserText,
    }
  })
}

/**
 * Normalize whitespace and truncate a message snippet for display inside the session rail.
 *
 * @param text - Raw user message text.
 * @returns Single-line snippet capped at {@link SNIPPET_MAX_CHARS} characters.
 */
export function truncateSessionSnippet(text: string): string {
  const normalized = text.replace(COLLAPSE_WHITESPACE_PATTERN, SINGLE_SPACE).trim()
  return normalized.length > SNIPPET_MAX_CHARS
    ? `${normalized.slice(0, SNIPPET_MAX_CHARS)}${ELLIPSIS_SUFFIX}`
    : normalized
}

/**
 * Extract a concise friendly snippet from the first user message in a thread for display
 * inside the session history rail, falling back to image/file labels for attachment-only turns.
 *
 * @param events - Persisted or live session events.
 * @returns Truncated snippet, or `null` when no user message is present.
 */
export function extractFirstUserMessageSnippet(
  events: readonly ControlPlaneAgentEventItem[],
): string | null {
  for (const event of events) {
    if (event.type !== USER_MESSAGE_EVENT_TYPE) continue
    const details = extractDetailsFromRecord(event.type, event.payload)
    if (details.text) {
      const snippet = truncateSessionSnippet(details.text)
      if (snippet.length > 0) return snippet
    }
    if (details.images.length > 0) {
      return IMAGE_SNIPPET_FALLBACK
    }
    const firstFile = details.files[0]
    if (firstFile) {
      return truncateSessionSnippet(`${FILE_SNIPPET_PREFIX}${firstFile.name}${FILE_SNIPPET_SUFFIX}`)
    }
  }
  return null
}

function CrestDiamondAvatar(): JSX.Element {
  return (
    <span aria-hidden className={CREST_AVATAR_CLASS}>
      <Sparkles className="-rotate-45 h-3 w-3" />
    </span>
  )
}

function DisclosureChevron(props: {
  readonly isOpen: boolean
  readonly className: string
}): JSX.Element {
  return props.isOpen ? (
    <ChevronDown className={props.className} />
  ) : (
    <ChevronRight className={props.className} />
  )
}

function ToolDetailBlock(props: { readonly label: string; readonly content: string }): JSX.Element {
  return (
    <div className="space-y-1">
      <div className="studio-overline">{props.label}</div>
      <pre className="studio-mono whitespace-pre-wrap break-words rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] p-2 text-[var(--studio-ink-primary)] overflow-x-auto overflow-y-hidden">
        {props.content}
      </pre>
    </div>
  )
}

function ThinkingSection(props: {
  readonly thinking: string
  readonly isStreaming?: boolean
}): JSX.Element {
  const [isOpen, setIsOpen] = useState(props.isStreaming ?? false)

  return (
    <div className="rounded-[var(--studio-radius-md)] bg-[var(--studio-surface-subtle)]/75 px-3.5 py-2.5">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((isCurrentlyOpen) => !isCurrentlyOpen)}
        className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
      >
        <DisclosureChevron isOpen={isOpen} className="h-3 w-3 shrink-0" />
        <span>{THINKING_LABEL}</span>
      </button>
      <StudioCollapse isOpen={isOpen}>
        <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
          {props.thinking}
        </p>
      </StudioCollapse>
    </div>
  )
}

function ToolCallRow(props: {
  readonly toolName: string
  readonly tone: LunarTone
  readonly isBreathing?: boolean
  readonly args?: unknown
  readonly result?: unknown
}): JSX.Element {
  const [isExpanded, setIsExpanded] = useState(false)
  const formattedArgs = formatPrettyValue(props.args)
  const formattedResult = formatPrettyValue(props.result)
  const hasDetails = formattedArgs !== null || formattedResult !== null

  return (
    <div className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]">
      <button
        type="button"
        aria-expanded={hasDetails ? isExpanded : undefined}
        disabled={!hasDetails}
        onClick={() => setIsExpanded((isCurrentlyExpanded) => !isCurrentlyExpanded)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] disabled:cursor-default disabled:hover:bg-transparent cursor-pointer"
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          <LunarDiamondDot tone={props.tone} isBreathing={props.isBreathing} />
          <span className="truncate">
            {TOOL_CALL_LABEL_PREFIX}{' '}
            <span className="studio-mono text-[var(--studio-ink-primary)]">{props.toolName}</span>
          </span>
        </span>
        {hasDetails && (
          <DisclosureChevron
            isOpen={isExpanded}
            className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ink-muted)]"
          />
        )}
      </button>
      {hasDetails && (
        <StudioCollapse isOpen={isExpanded}>
          <div className="px-3 py-2 studio-hairline-t space-y-2 text-[11px]">
            {formattedArgs !== null && (
              <ToolDetailBlock label={TOOL_ARGS_LABEL} content={formattedArgs} />
            )}
            {formattedResult !== null && (
              <ToolDetailBlock label={TOOL_RESULT_LABEL} content={formattedResult} />
            )}
          </div>
        </StudioCollapse>
      )}
    </div>
  )
}

function UserMessageBubble(props: {
  readonly text?: string
  readonly images: readonly TimelineImageAttachment[]
  readonly files: readonly TimelineFileAttachment[]
  readonly contextTags: readonly string[]
  readonly testId?: string
  readonly onPreviewImage: (image: TimelineImageAttachment) => void
}): JSX.Element {
  return (
    <div data-testid={props.testId} className="flex justify-end">
      <div className="max-w-[82%] space-y-2 rounded-[var(--studio-radius-md)] border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] px-4 py-2.5 text-sm leading-relaxed text-[var(--studio-ink-primary)]">
        {props.contextTags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {props.contextTags.map((tag, index) => (
              <span
                key={`${tag}-${String(index)}`}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--studio-accent-border)] bg-[var(--studio-surface)]/80 px-2 py-0.5 text-[10px] font-medium text-[var(--studio-accent-ink)]"
              >
                {!tag.startsWith(LEADING_AT_CHAR) && <AtSign className="h-2.5 w-2.5 shrink-0" />}
                <span className="truncate max-w-[200px]">{tag}</span>
              </span>
            ))}
          </div>
        )}

        {props.images.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {props.images.map((image, index) => (
              <button
                key={`${image.src.slice(0, IMAGE_KEY_PREFIX_LENGTH)}-${String(index)}`}
                type="button"
                aria-label={image.name ?? PREVIEW_IMAGE_ARIA_LABEL}
                onClick={() => props.onPreviewImage(image)}
                className="relative block h-24 w-24 sm:h-28 sm:w-28 overflow-hidden rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] cursor-pointer hover:border-[var(--studio-accent)] transition-colors"
              >
                <img
                  src={image.src}
                  alt={image.name ?? DEFAULT_IMAGE_PREVIEW_TITLE}
                  className="h-full w-full object-cover"
                />
                {image.name && (
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/55 px-1.5 py-0.5 text-[10px] leading-tight text-white">
                    {image.name}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {props.files.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {props.files.map((file, index) => (
              <span
                key={`${file.name}-${String(index)}`}
                className="inline-flex items-center gap-1.5 max-w-full rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--studio-ink-primary)]"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
                <span className="truncate font-medium">{file.name}</span>
                <span className="shrink-0 text-[10px] text-[var(--studio-ink-muted)] studio-mono">
                  {file.mimeType}
                </span>
              </span>
            ))}
          </div>
        )}

        {props.text && <div className="whitespace-pre-wrap break-words">{props.text}</div>}
      </div>
    </div>
  )
}

function createRetryHandler(
  isReadOnly: boolean,
  isSubmitting: boolean,
  precedingUserText: string | undefined,
  onRetryPrompt: ((prompt: string) => void) | undefined,
): (() => void) | undefined {
  if (isReadOnly || isSubmitting || !precedingUserText || !onRetryPrompt) return undefined
  return () => onRetryPrompt(precedingUserText)
}

function AssistantActionBar(props: {
  readonly text?: string
  readonly seq?: number
  readonly precedingUserText?: string
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
}): JSX.Element | null {
  const { isCopied, copyText } = useClipboardCopyFeedback()
  const { text, seq, precedingUserText, onRetryPrompt, onForkFromSeq } = props

  const handleCopy = text ? () => copyText(text) : undefined
  const handleRetry = createRetryHandler(
    props.isReadOnly,
    props.isSubmitting,
    precedingUserText,
    onRetryPrompt,
  )
  const handleFork =
    !props.isReadOnly && onForkFromSeq && seq !== undefined && seq > 0
      ? () => onForkFromSeq(seq)
      : undefined

  if (!handleCopy && !handleRetry && !handleFork) return null

  return (
    <div className="flex flex-wrap items-center gap-1 pt-0.5">
      {handleCopy && (
        <button
          type="button"
          aria-label={COPY_REPLY_ARIA_LABEL}
          onClick={handleCopy}
          className={ACTION_BUTTON_CLASS}
        >
          {isCopied ? (
            <Check className="h-3 w-3 text-[var(--studio-ok)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          <span>{isCopied ? COPIED_REPLY_LABEL : COPY_REPLY_LABEL}</span>
        </button>
      )}
      {handleRetry && (
        <button
          type="button"
          aria-label={REGENERATE_LABEL}
          onClick={handleRetry}
          className={ACTION_BUTTON_CLASS}
        >
          <RotateCcw className="h-3 w-3" />
          <span>{REGENERATE_LABEL}</span>
        </button>
      )}
      {handleFork && (
        <button
          type="button"
          aria-label={FORK_HERE_ARIA_LABEL}
          onClick={handleFork}
          className={ACTION_BUTTON_CLASS}
        >
          <GitFork className="h-3 w-3" />
          <span>{FORK_HERE_LABEL}</span>
        </button>
      )}
    </div>
  )
}

function AssistantMessageBlock(props: {
  readonly testId?: string
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly isStreaming?: boolean
  readonly shouldShowCaret?: boolean
  readonly seq?: number
  readonly precedingUserText?: string
  readonly isReadOnly?: boolean
  readonly isSubmitting?: boolean
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
}): JSX.Element {
  const shouldRenderText = Boolean(props.text || props.shouldShowCaret)
  const caretElement = props.shouldShowCaret ? (
    <span
      aria-hidden
      className="inline-block w-[2px] h-[14px] align-middle bg-[var(--studio-pulse)] studio-breathing ml-1"
    />
  ) : undefined

  return (
    <div data-testid={props.testId} className="flex items-start gap-3">
      <CrestDiamondAvatar />
      <div className="min-w-0 flex-1 space-y-2 pt-0.5">
        {props.thinking && (
          <ThinkingSection thinking={props.thinking} isStreaming={props.isStreaming} />
        )}
        {props.toolName && props.toolName !== EXIT_PLAN_MODE_TOOL_NAME && (
          <ToolCallRow toolName={props.toolName} tone="accent" isBreathing={props.isStreaming} />
        )}
        {shouldRenderText && (
          <AgentMarkdownContent text={props.text ?? ''} trailing={caretElement} />
        )}
        {!props.isStreaming && !props.shouldShowCaret && (
          <AssistantActionBar
            text={props.text}
            seq={props.seq}
            precedingUserText={props.precedingUserText}
            isReadOnly={props.isReadOnly ?? false}
            isSubmitting={props.isSubmitting ?? false}
            onRetryPrompt={props.onRetryPrompt}
            onForkFromSeq={props.onForkFromSeq}
          />
        )}
      </div>
    </div>
  )
}

function TurnStatusNotice(props: {
  readonly tone: 'idle' | 'danger'
  readonly message: string
  readonly testId?: string
  readonly onRetry?: () => void
}): JSX.Element {
  const toneClass = props.tone === 'danger' ? TURN_NOTICE_DANGER_CLASS : TURN_NOTICE_IDLE_CLASS
  return (
    <div data-testid={props.testId} className={`${TURN_NOTICE_BASE_CLASS} ${toneClass}`}>
      <LunarDiamondDot tone={props.tone} />
      <span>{props.message}</span>
      {props.onRetry && (
        <button
          type="button"
          aria-label={RETRY_TURN_ARIA_LABEL}
          onClick={props.onRetry}
          className="ml-1 inline-flex items-center gap-1 rounded-[var(--studio-radius-xs)] border border-current/25 px-1.5 py-0.5 text-[11px] font-medium hover:bg-black/5 cursor-pointer"
        >
          <RotateCcw className="h-3 w-3" />
          <span>{RETRY_LABEL}</span>
        </button>
      )}
    </div>
  )
}

function resolvePlanForToolCall(
  toolCallId: string | undefined,
  plansById: ReadonlyMap<string, SessionPlanItem>,
  toolInput: unknown,
  rawMetadata?: unknown,
): SessionPlanItem | null {
  const metadataPlanId = isPlainRecord(rawMetadata)
    ? readNonEmptyString(rawMetadata, 'planId')
    : undefined
  const matchedByMetadata = metadataPlanId ? plansById.get(metadataPlanId) : undefined
  if (matchedByMetadata) return matchedByMetadata

  const matchedByCallId = toolCallId ? plansById.get(toolCallId) : undefined
  if (matchedByCallId) return matchedByCallId

  if (isPlainRecord(toolInput) && typeof toolInput.plan === 'string' && toolInput.plan.length > 0) {
    return {
      planId: toolCallId ?? INLINE_PLAN_FALLBACK_ID,
      title: readNonEmptyString(toolInput, 'title') ?? DEFAULT_PLAN_TITLE,
      plan: toolInput.plan,
      status: PLAN_STATUS_PENDING,
      seq: 0,
    }
  }
  return null
}

function renderPlanCardEntry(params: {
  readonly entryKey: string
  readonly testId?: string
  readonly plan: SessionPlanItem
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  if (params.renderedPlanIds.has(params.plan.planId)) return null
  params.renderedPlanIds.add(params.plan.planId)
  return (
    <div key={params.entryKey} data-testid={params.testId} className={ASSISTANT_INDENT_CLASS}>
      <PlanArtifactCard
        plan={params.plan}
        isReadOnly={params.isReadOnly}
        isSubmitting={params.isSubmitting}
        onOpenPlan={params.onOpenPlan}
        onExecutePlan={params.onExecutePlan}
      />
    </div>
  )
}

function renderToolRowWithHarnessCard(params: {
  readonly entryKey: string
  readonly testId?: string
  readonly toolName: string
  readonly toolCallId?: string
  readonly tone: LunarTone
  readonly isBreathing?: boolean
  readonly args?: unknown
  readonly result?: unknown
  readonly rawMetadata?: unknown
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt?: (prompt: string) => void
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  const resolvedPlan =
    params.toolName === EXIT_PLAN_MODE_TOOL_NAME
      ? resolvePlanForToolCall(params.toolCallId, params.plansById, params.args, params.rawMetadata)
      : null
  if (resolvedPlan) {
    return renderPlanCardEntry({
      entryKey: params.entryKey,
      testId: params.testId,
      plan: resolvedPlan,
      renderedPlanIds: params.renderedPlanIds,
      isReadOnly: params.isReadOnly,
      isSubmitting: params.isSubmitting,
      onOpenPlan: params.onOpenPlan,
      onExecutePlan: params.onExecutePlan,
    })
  }

  const harnessMetadata = extractHarnessToolMetadata(params.rawMetadata)
  return (
    <div
      key={params.entryKey}
      data-testid={params.testId}
      className={`${ASSISTANT_INDENT_CLASS} space-y-2`}
    >
      <ToolCallRow
        toolName={params.toolName}
        tone={params.tone}
        isBreathing={params.isBreathing}
        args={params.args}
        result={params.result}
      />
      {harnessMetadata && (
        <HarnessToolCard
          metadata={harnessMetadata}
          isReadOnly={params.isReadOnly}
          isSubmitting={params.isSubmitting}
          onSendPrompt={params.onSendPrompt}
        />
      )}
    </div>
  )
}

function renderToolCallEntry(params: {
  readonly entry: TimelineEntry
  readonly resultsByCallId: ReadonlyMap<string, PairedToolOutcome>
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt?: (prompt: string) => void
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  const { entry, resultsByCallId } = params
  const outcome = entry.details.toolCallId
    ? resultsByCallId.get(entry.details.toolCallId)
    : undefined
  return renderToolRowWithHarnessCard({
    entryKey: entry.key,
    testId: entry.testId,
    toolName: entry.details.toolName ?? outcome?.toolName ?? UNKNOWN_TOOL_LABEL,
    toolCallId: entry.details.toolCallId,
    tone: resolveToolCallTone(outcome),
    isBreathing: outcome === undefined,
    args: entry.details.toolInput,
    result: outcome?.resultContent,
    rawMetadata: outcome?.metadata,
    plansById: params.plansById,
    renderedPlanIds: params.renderedPlanIds,
    isReadOnly: params.isReadOnly,
    isSubmitting: params.isSubmitting,
    onSendPrompt: params.onSendPrompt,
    onOpenPlan: params.onOpenPlan,
    onExecutePlan: params.onExecutePlan,
  })
}

function renderToolResultEntry(params: {
  readonly entry: TimelineEntry
  readonly pairedCallIds: ReadonlySet<string>
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt?: (prompt: string) => void
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  const { entry, pairedCallIds } = params
  if (entry.details.toolCallId && pairedCallIds.has(entry.details.toolCallId)) return null
  return renderToolRowWithHarnessCard({
    entryKey: entry.key,
    testId: entry.testId,
    toolName: entry.details.toolName ?? TOOL_RESULT_FALLBACK_LABEL,
    toolCallId: entry.details.toolCallId,
    tone: entry.details.isToolError ? 'danger' : 'ok',
    result: entry.details.toolResult,
    rawMetadata: entry.details.toolResultMetadata,
    plansById: params.plansById,
    renderedPlanIds: params.renderedPlanIds,
    isReadOnly: params.isReadOnly,
    isSubmitting: params.isSubmitting,
    onSendPrompt: params.onSendPrompt,
    onOpenPlan: params.onOpenPlan,
    onExecutePlan: params.onExecutePlan,
  })
}

function renderTurnStatusEntry(
  entry: TimelineEntry,
  isReadOnly: boolean,
  isSubmitting: boolean,
  onRetryPrompt?: (prompt: string) => void,
): JSX.Element {
  const isError = entry.eventType === TURN_ERROR_EVENT_TYPE
  const fallbackMessage = isError ? TURN_ERROR_FALLBACK : TURN_ABORTED_LABEL
  const handleRetry = createRetryHandler(
    isReadOnly,
    isSubmitting,
    entry.precedingUserText,
    onRetryPrompt,
  )
  return (
    <div key={entry.key} className={ASSISTANT_INDENT_CLASS}>
      <TurnStatusNotice
        testId={entry.testId}
        tone={isError ? 'danger' : 'idle'}
        message={entry.details.errorMessage ?? fallbackMessage}
        onRetry={handleRetry}
      />
    </div>
  )
}

function hasVisibleUserMessageContent(details: ExtractedEventDetails): boolean {
  return Boolean(
    details.text ||
      details.images.length > 0 ||
      details.files.length > 0 ||
      details.contextTags.length > 0,
  )
}

function renderStandaloneSubmittedPlanEntry(params: {
  readonly entry: TimelineEntry
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  const { entry } = params
  if (!entry.planId) return null
  const planItem = params.plansById.get(entry.planId)
  if (!planItem) return null
  return renderPlanCardEntry({
    entryKey: entry.key,
    testId: entry.testId,
    plan: planItem,
    renderedPlanIds: params.renderedPlanIds,
    isReadOnly: params.isReadOnly,
    isSubmitting: params.isSubmitting,
    onOpenPlan: params.onOpenPlan,
    onExecutePlan: params.onExecutePlan,
  })
}

function renderExtractedEvent(params: {
  readonly entry: TimelineEntry
  readonly resultsByCallId: ReadonlyMap<string, PairedToolOutcome>
  readonly pairedCallIds: ReadonlySet<string>
  readonly plansById: ReadonlyMap<string, SessionPlanItem>
  readonly renderedPlanIds: Set<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onPreviewImage: (image: TimelineImageAttachment) => void
  readonly onSendPrompt?: (prompt: string) => void
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  const {
    entry,
    resultsByCallId,
    pairedCallIds,
    plansById,
    renderedPlanIds,
    isReadOnly,
    isSubmitting,
    onPreviewImage,
    onSendPrompt,
    onRetryPrompt,
    onForkFromSeq,
    onOpenPlan,
    onExecutePlan,
  } = params
  const { eventType, details } = entry
  if (SILENT_EVENT_TYPES.has(eventType)) return null

  if (eventType === PLAN_SUBMITTED_EVENT_TYPE) {
    return renderStandaloneSubmittedPlanEntry({
      entry,
      plansById,
      renderedPlanIds,
      isReadOnly,
      isSubmitting,
      onOpenPlan,
      onExecutePlan,
    })
  }

  if (eventType === USER_MESSAGE_EVENT_TYPE) {
    if (!hasVisibleUserMessageContent(details)) return null
    return (
      <UserMessageBubble
        key={entry.key}
        testId={entry.testId}
        text={details.text}
        images={details.images}
        files={details.files}
        contextTags={details.contextTags}
        onPreviewImage={onPreviewImage}
      />
    )
  }

  if (eventType === TOOL_CALL_EVENT_TYPE) {
    return renderToolCallEntry({
      entry,
      resultsByCallId,
      plansById,
      renderedPlanIds,
      isReadOnly,
      isSubmitting,
      onSendPrompt,
      onOpenPlan,
      onExecutePlan,
    })
  }

  if (eventType === TOOL_RESULT_EVENT_TYPE) {
    return renderToolResultEntry({
      entry,
      pairedCallIds,
      plansById,
      renderedPlanIds,
      isReadOnly,
      isSubmitting,
      onSendPrompt,
      onOpenPlan,
      onExecutePlan,
    })
  }

  if (eventType === TURN_ABORTED_EVENT_TYPE || eventType === TURN_ERROR_EVENT_TYPE) {
    return renderTurnStatusEntry(entry, isReadOnly, isSubmitting, onRetryPrompt)
  }

  if (!details.text && !details.thinking && !details.toolName) return null
  return (
    <AssistantMessageBlock
      key={entry.key}
      testId={entry.testId}
      text={details.text}
      thinking={details.thinking}
      toolName={details.toolName}
      seq={entry.seq}
      precedingUserText={entry.precedingUserText}
      isReadOnly={isReadOnly}
      isSubmitting={isSubmitting}
      onRetryPrompt={onRetryPrompt}
      onForkFromSeq={onForkFromSeq}
    />
  )
}

function LoadEarlierButton(props: {
  readonly isLoadingEarlier?: boolean
  readonly onLoadEarlier?: () => void
}): JSX.Element {
  return (
    <div className="flex justify-center pb-1">
      <button
        type="button"
        data-testid={LOAD_EARLIER_BTN_TEST_ID}
        disabled={props.isLoadingEarlier}
        onClick={props.onLoadEarlier}
        className={LOAD_EARLIER_BUTTON_CLASS}
      >
        {props.isLoadingEarlier ? LOADING_EARLIER_LABEL : LOAD_EARLIER_LABEL}
      </button>
    </div>
  )
}

function EmptyWelcomeState(props: {
  readonly isCompact: boolean
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt: (prompt: string) => void
}): JSX.Element {
  const layout = props.isCompact ? COMPACT_WELCOME_LAYOUT : REGULAR_WELCOME_LAYOUT
  return (
    <div className={layout.outer}>
      <div className={layout.inner}>
        <h1 className={layout.heading}>{WELCOME_HEADING}</h1>
        <div className={layout.promptList}>
          {STARTER_PROMPTS.map((prompt) => (
            <StudioButton
              key={prompt}
              variant="secondary"
              size="sm"
              disabled={props.isReadOnly || props.isSubmitting}
              onClick={() => props.onSendPrompt(prompt)}
              className={layout.promptButton}
            >
              {prompt}
            </StudioButton>
          ))}
        </div>
      </div>
    </div>
  )
}

/** Props accepted by {@link AgentMessageTimeline}. */
export interface AgentMessageTimelineProps {
  readonly persistedEvents: readonly ControlPlaneAgentEventItem[]
  readonly liveEvents: readonly LiveAgentStreamEvent[]
  readonly streamingDrafts: readonly StreamingAgentDraft[]
  readonly plansById?: ReadonlyMap<string, SessionPlanItem>
  readonly isCompact?: boolean
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly hasEarlierMessages?: boolean
  readonly isLoadingEarlier?: boolean
  readonly onLoadEarlier?: () => void
  readonly onSendPrompt: (prompt: string) => void
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}

function TimelineImagePreviewModal(props: {
  readonly previewImage: TimelineImageAttachment | null
  readonly onClose: () => void
}): JSX.Element {
  return (
    <StudioModal
      isOpen={props.previewImage !== null}
      onClose={props.onClose}
      size="lg"
      title={props.previewImage?.name ?? DEFAULT_IMAGE_PREVIEW_TITLE}
    >
      {props.previewImage && (
        <div className="flex items-center justify-center">
          <img
            src={props.previewImage.src}
            alt={props.previewImage.name ?? DEFAULT_IMAGE_PREVIEW_TITLE}
            className="max-h-[60vh] w-auto rounded-[var(--studio-radius-sm)] object-contain"
          />
        </div>
      )}
    </StudioModal>
  )
}

/**
 * Clean conversational timeline rendering multimodal user bubbles (images, files, context pills),
 * Markdown assistant turns with code copy, collapsible thinking traces, paired tool calls,
 * ZCode-style plan artifact cards, retry/fork actions, and live streaming drafts.
 *
 * @param props - Persisted events, live WS events, streaming drafts, and action callbacks.
 * @returns Conversational timeline or empty welcome state.
 */
export function AgentMessageTimeline(props: AgentMessageTimelineProps): JSX.Element {
  const [previewImage, setPreviewImage] = useState<TimelineImageAttachment | null>(null)
  const isCompact = props.isCompact ?? false

  const { dedupedLiveEvents, visibleDrafts } = useMemo(
    () =>
      deduplicateTimelineStreams(props.persistedEvents, props.liveEvents, props.streamingDrafts),
    [props.liveEvents, props.persistedEvents, props.streamingDrafts],
  )

  const plansById = useMemo(
    () =>
      props.plansById ??
      projectSessionPlans({
        persistedEvents: props.persistedEvents,
        liveEvents: dedupedLiveEvents,
        streamingDrafts: visibleDrafts,
        optimisticExecutedPlanIds: EMPTY_PLAN_ID_SET,
      }).plansById,
    [dedupedLiveEvents, props.persistedEvents, props.plansById, visibleDrafts],
  )

  const streamingPlans = useMemo(() => {
    const items: SessionPlanItem[] = []
    for (const plan of plansById.values()) {
      if (plan.status === PLAN_STATUS_STREAMING) items.push(plan)
    }
    return items
  }, [plansById])

  const renderedEntries = useMemo(() => {
    const allEntries = buildTimelineEntries(props.persistedEvents, dedupedLiveEvents)
    const { resultsByCallId, pairedCallIds } = pairToolOutcomes(allEntries)
    const renderedPlanIds = new Set<string>()
    return allEntries
      .map((entry) =>
        renderExtractedEvent({
          entry,
          resultsByCallId,
          pairedCallIds,
          plansById,
          renderedPlanIds,
          isReadOnly: props.isReadOnly,
          isSubmitting: props.isSubmitting,
          onPreviewImage: setPreviewImage,
          onSendPrompt: props.onSendPrompt,
          onRetryPrompt: props.onRetryPrompt ?? props.onSendPrompt,
          onForkFromSeq: props.onForkFromSeq,
          onOpenPlan: props.onOpenPlan,
          onExecutePlan: props.onExecutePlan,
        }),
      )
      .filter((renderedElement): renderedElement is JSX.Element => renderedElement !== null)
  }, [
    dedupedLiveEvents,
    plansById,
    props.isReadOnly,
    props.isSubmitting,
    props.onExecutePlan,
    props.onForkFromSeq,
    props.onOpenPlan,
    props.onRetryPrompt,
    props.onSendPrompt,
    props.persistedEvents,
  ])

  if (
    renderedEntries.length === 0 &&
    visibleDrafts.length === 0 &&
    streamingPlans.length === 0 &&
    !props.hasEarlierMessages
  ) {
    return (
      <EmptyWelcomeState
        isCompact={isCompact}
        isReadOnly={props.isReadOnly}
        isSubmitting={props.isSubmitting}
        onSendPrompt={props.onSendPrompt}
      />
    )
  }

  return (
    <div className={isCompact ? TIMELINE_COMPACT_CLASS : TIMELINE_REGULAR_CLASS}>
      {props.hasEarlierMessages && (
        <LoadEarlierButton
          isLoadingEarlier={props.isLoadingEarlier}
          onLoadEarlier={props.onLoadEarlier}
        />
      )}
      {renderedEntries}
      {visibleDrafts.map((draft) => (
        <AssistantMessageBlock
          key={`${STREAMING_KEY_PREFIX}${buildStreamingDraftKey(draft)}`}
          testId={`${STREAMING_DRAFT_TEST_ID_PREFIX}${draft.turnId}`}
          text={draft.text}
          thinking={draft.thinking}
          toolName={draft.toolName}
          isStreaming={!draft.isComplete}
          shouldShowCaret={!draft.isComplete}
        />
      ))}
      {streamingPlans.map((plan) => (
        <div key={`${STREAMING_PLAN_KEY_PREFIX}${plan.planId}`} className={ASSISTANT_INDENT_CLASS}>
          <PlanArtifactCard
            plan={plan}
            isReadOnly={props.isReadOnly}
            isSubmitting={props.isSubmitting}
            onOpenPlan={props.onOpenPlan}
            onExecutePlan={props.onExecutePlan}
          />
        </div>
      ))}

      <TimelineImagePreviewModal
        previewImage={previewImage}
        onClose={() => setPreviewImage(null)}
      />
    </div>
  )
}
