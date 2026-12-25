import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import { Check, ChevronDown, ChevronRight, Copy, GitFork, RotateCcw, Sparkles } from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import type { LiveAgentStreamEvent, StreamingAgentDraft } from '../../lib/store.ts'
import { LunarDiamondDot, type LunarTone, StudioButton, StudioCollapse } from '../ui/index.ts'
import { AgentMarkdownContent, useClipboardCopyFeedback } from './AgentMarkdownContent.tsx'
import { isPlainRecord } from './agent-session-tuning.ts'

const JSON_INDENT_SPACES = 2
const SNIPPET_MAX_CHARS = 28
const ELLIPSIS_SUFFIX = '…'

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

const PERSISTED_KEY_PREFIX = 'persisted-'
const LIVE_KEY_PREFIX = 'live-'
const STREAMING_KEY_PREFIX = 'streaming-'
const LIVE_EVENT_TEST_ID_PREFIX = 'agent-live-event-'
const STREAMING_DRAFT_TEST_ID_PREFIX = 'agent-streaming-draft-'
const LOAD_EARLIER_BTN_TEST_ID = 'agent-load-earlier-btn'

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
])

const STARTER_PROMPTS: readonly string[] = [
  '查看当前运行状态与可用工具',
  '帮我规划一套多平台机器人能力',
  '测试时间查询与基础工具调用',
]

interface ExtractedEventDetails {
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly toolCallId?: string
  readonly toolInput?: unknown
  readonly toolResult?: unknown
  readonly isToolError: boolean
  readonly errorMessage?: string
}

interface PairedToolOutcome {
  readonly toolName?: string
  readonly resultContent?: unknown
  readonly isError: boolean
}

interface TimelineEntry {
  readonly key: string
  readonly eventType: string
  readonly details: ExtractedEventDetails
  readonly testId?: string
  readonly seq?: number
  readonly precedingUserText?: string
}

function readOptionalText(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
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

function extractBlocksFromContent(content: unknown): {
  readonly text?: string
  readonly thinking?: string
} {
  if (!Array.isArray(content)) return {}
  const textParts: string[] = []
  const thinkingParts: string[] = []
  for (const block of content) {
    if (!isPlainRecord(block)) continue
    if (block.type === CONTENT_BLOCK_TYPE_TEXT && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === CONTENT_BLOCK_TYPE_THINKING && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking)
    }
  }
  return {
    ...(textParts.length > 0 ? { text: textParts.join('') } : {}),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join('') } : {}),
  }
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
  const payload = isPlainRecord(rawPayload.payload) ? rawPayload.payload : rawPayload
  const blocks = extractBlocksFromContent(payload.content)
  const isToolResult = eventType === TOOL_RESULT_EVENT_TYPE
  const text =
    liveOverrides?.text ??
    (isToolResult ? undefined : (readOptionalText(payload, TEXT_PAYLOAD_KEYS) ?? blocks.text))
  const thinking =
    liveOverrides?.thinking ?? readOptionalText(payload, THINKING_PAYLOAD_KEYS) ?? blocks.thinking
  const toolName = liveOverrides?.toolName ?? readOptionalText(payload, TOOL_NAME_PAYLOAD_KEYS)
  const toolCallId = readOptionalText(payload, TOOL_CALL_ID_PAYLOAD_KEYS)
  const toolInput = readFirstDefined(payload, TOOL_INPUT_PAYLOAD_KEYS)
  const toolResult = readFirstDefined(payload, TOOL_RESULT_PAYLOAD_KEYS)
  const isToolError = payload.isError === true || payload.ok === false
  const errorMessage = readOptionalText(payload, ERROR_MESSAGE_PAYLOAD_KEYS)

  return {
    ...(text !== undefined ? { text } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(toolInput !== undefined ? { toolInput } : {}),
    ...(isToolResult && toolResult !== undefined ? { toolResult } : {}),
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
      return blockTexts.join('\n')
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
  return `${turnId}:${stepId}`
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
        isError: entry.details.isToolError,
      })
    }
  }
  return { resultsByCallId, pairedCallIds }
}

function buildTimelineEntries(
  persistedEvents: readonly ControlPlaneAgentEventItem[],
  liveEvents: readonly LiveAgentStreamEvent[],
): readonly TimelineEntry[] {
  const rawEntries: TimelineEntry[] = [
    ...persistedEvents.map((persistedEvent) => ({
      key: `${PERSISTED_KEY_PREFIX}${String(persistedEvent.seq)}`,
      eventType: persistedEvent.type,
      details: extractDetailsFromRecord(persistedEvent.type, persistedEvent.payload),
      seq: persistedEvent.seq,
    })),
    ...liveEvents.map((event) => ({
      key: `${LIVE_KEY_PREFIX}${String(event.seq)}-${String(event.timestamp)}`,
      eventType: event.type,
      details: extractDetailsFromRecord(event.type, event.payload ?? {}, {
        text: event.text,
        thinking: event.thinking,
        toolName: event.toolName,
      }),
      testId: `${LIVE_EVENT_TEST_ID_PREFIX}${String(event.seq)}`,
      ...(event.seq > 0 ? { seq: event.seq } : {}),
    })),
  ]

  let lastUserText: string | undefined
  return rawEntries.map((entry) => {
    if (entry.eventType === USER_MESSAGE_EVENT_TYPE && entry.details.text) {
      lastUserText = entry.details.text
      return entry
    }
    return lastUserText ? { ...entry, precedingUserText: lastUserText } : entry
  })
}

/**
 * Normalize whitespace and truncate a message snippet for display inside the session rail.
 *
 * @param text - Raw user message text.
 * @returns Single-line snippet capped at {@link SNIPPET_MAX_CHARS} characters.
 */
export function truncateSessionSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > SNIPPET_MAX_CHARS
    ? `${normalized.slice(0, SNIPPET_MAX_CHARS)}${ELLIPSIS_SUFFIX}`
    : normalized
}

/**
 * Extract a concise friendly snippet from the first user message in a thread for display
 * inside the session history rail.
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
    if (!details.text) continue
    const snippet = truncateSessionSnippet(details.text)
    if (snippet.length > 0) return snippet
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
  readonly text: string
  readonly testId?: string
}): JSX.Element {
  return (
    <div data-testid={props.testId} className="flex justify-end">
      <div className="max-w-[82%] rounded-[var(--studio-radius-md)] border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] px-4 py-2.5 text-sm leading-relaxed text-[var(--studio-ink-primary)] whitespace-pre-wrap break-words">
        {props.text}
      </div>
    </div>
  )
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
  const handleRetry =
    !props.isReadOnly && !props.isSubmitting && precedingUserText && onRetryPrompt
      ? () => onRetryPrompt(precedingUserText)
      : undefined
  const handleFork =
    !props.isReadOnly && onForkFromSeq && seq !== undefined && seq > 0
      ? () => onForkFromSeq(seq)
      : undefined

  if (!handleCopy && !handleRetry && !handleFork) return null

  return (
    <div className="flex items-center gap-1 pt-0.5">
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
  const shouldRenderText = Boolean(props.text) || Boolean(props.shouldShowCaret)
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
        {props.toolName && (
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

function renderToolCallEntry(
  entry: TimelineEntry,
  resultsByCallId: ReadonlyMap<string, PairedToolOutcome>,
): JSX.Element {
  const outcome = entry.details.toolCallId
    ? resultsByCallId.get(entry.details.toolCallId)
    : undefined
  return (
    <div key={entry.key} data-testid={entry.testId} className={ASSISTANT_INDENT_CLASS}>
      <ToolCallRow
        toolName={entry.details.toolName ?? outcome?.toolName ?? UNKNOWN_TOOL_LABEL}
        tone={resolveToolCallTone(outcome)}
        isBreathing={outcome === undefined}
        args={entry.details.toolInput}
        result={outcome?.resultContent}
      />
    </div>
  )
}

function renderToolResultEntry(
  entry: TimelineEntry,
  pairedCallIds: ReadonlySet<string>,
): JSX.Element | null {
  if (entry.details.toolCallId && pairedCallIds.has(entry.details.toolCallId)) return null
  return (
    <div key={entry.key} data-testid={entry.testId} className={ASSISTANT_INDENT_CLASS}>
      <ToolCallRow
        toolName={entry.details.toolName ?? TOOL_RESULT_FALLBACK_LABEL}
        tone={entry.details.isToolError ? 'danger' : 'ok'}
        result={entry.details.toolResult}
      />
    </div>
  )
}

function renderTurnStatusEntry(
  entry: TimelineEntry,
  isReadOnly: boolean,
  isSubmitting: boolean,
  onRetryPrompt?: (prompt: string) => void,
): JSX.Element {
  const isError = entry.eventType === TURN_ERROR_EVENT_TYPE
  const fallbackMessage = isError ? TURN_ERROR_FALLBACK : TURN_ABORTED_LABEL
  const { precedingUserText } = entry
  const retryHandler =
    !isReadOnly && !isSubmitting && precedingUserText && onRetryPrompt
      ? () => onRetryPrompt(precedingUserText)
      : undefined
  return (
    <div key={entry.key} className={ASSISTANT_INDENT_CLASS}>
      <TurnStatusNotice
        testId={entry.testId}
        tone={isError ? 'danger' : 'idle'}
        message={entry.details.errorMessage ?? fallbackMessage}
        onRetry={retryHandler}
      />
    </div>
  )
}

function renderExtractedEvent(params: {
  readonly entry: TimelineEntry
  readonly resultsByCallId: ReadonlyMap<string, PairedToolOutcome>
  readonly pairedCallIds: ReadonlySet<string>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
}): JSX.Element | null {
  const {
    entry,
    resultsByCallId,
    pairedCallIds,
    isReadOnly,
    isSubmitting,
    onRetryPrompt,
    onForkFromSeq,
  } = params
  const { eventType, details } = entry
  if (SILENT_EVENT_TYPES.has(eventType)) return null

  if (eventType === USER_MESSAGE_EVENT_TYPE) {
    if (!details.text) return null
    return <UserMessageBubble key={entry.key} testId={entry.testId} text={details.text} />
  }

  if (eventType === TOOL_CALL_EVENT_TYPE) {
    return renderToolCallEntry(entry, resultsByCallId)
  }

  if (eventType === TOOL_RESULT_EVENT_TYPE) {
    return renderToolResultEntry(entry, pairedCallIds)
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
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt: (prompt: string) => void
}): JSX.Element {
  return (
    <div className="min-h-full flex flex-col items-center justify-center text-center py-12 px-4">
      <div className="flex flex-col items-center space-y-6 max-w-2xl">
        <h1 className="studio-display-title text-2xl text-[var(--studio-ink-primary)]">
          {WELCOME_HEADING}
        </h1>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {STARTER_PROMPTS.map((prompt) => (
            <StudioButton
              key={prompt}
              variant="secondary"
              size="sm"
              disabled={props.isReadOnly || props.isSubmitting}
              onClick={() => props.onSendPrompt(prompt)}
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
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly hasEarlierMessages?: boolean
  readonly isLoadingEarlier?: boolean
  readonly onLoadEarlier?: () => void
  readonly onSendPrompt: (prompt: string) => void
  readonly onRetryPrompt?: (prompt: string) => void
  readonly onForkFromSeq?: (seq: number) => void
}

/**
 * Clean conversational timeline rendering user bubbles, Markdown assistant turns with code copy,
 * collapsible thinking traces, paired tool calls, retry/fork actions, and live streaming drafts.
 *
 * @param props - Persisted events, live WS events, streaming drafts, and action callbacks.
 * @returns Conversational timeline or empty welcome state.
 */
export function AgentMessageTimeline(props: AgentMessageTimelineProps): JSX.Element {
  const { dedupedLiveEvents, visibleDrafts } = useMemo(
    () =>
      deduplicateTimelineStreams(props.persistedEvents, props.liveEvents, props.streamingDrafts),
    [props.liveEvents, props.persistedEvents, props.streamingDrafts],
  )

  const renderedEntries = useMemo(() => {
    const allEntries = buildTimelineEntries(props.persistedEvents, dedupedLiveEvents)
    const { resultsByCallId, pairedCallIds } = pairToolOutcomes(allEntries)
    return allEntries
      .map((entry) =>
        renderExtractedEvent({
          entry,
          resultsByCallId,
          pairedCallIds,
          isReadOnly: props.isReadOnly,
          isSubmitting: props.isSubmitting,
          onRetryPrompt: props.onRetryPrompt ?? props.onSendPrompt,
          onForkFromSeq: props.onForkFromSeq,
        }),
      )
      .filter((renderedElement): renderedElement is JSX.Element => renderedElement !== null)
  }, [
    dedupedLiveEvents,
    props.isReadOnly,
    props.isSubmitting,
    props.onForkFromSeq,
    props.onRetryPrompt,
    props.onSendPrompt,
    props.persistedEvents,
  ])

  if (renderedEntries.length === 0 && visibleDrafts.length === 0 && !props.hasEarlierMessages) {
    return (
      <EmptyWelcomeState
        isReadOnly={props.isReadOnly}
        isSubmitting={props.isSubmitting}
        onSendPrompt={props.onSendPrompt}
      />
    )
  }

  return (
    <div className="max-w-3xl mx-auto space-y-5">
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
    </div>
  )
}
