import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import type { LiveAgentStreamEvent, StreamingAgentDraft } from '../../lib/store.ts'
import { LunarDiamondDot, type LunarTone, StudioButton, StudioCollapse } from '../ui/index.ts'

const JSON_INDENT_SPACES = 2
const SNIPPET_MAX_CHARS = 28

const USER_MESSAGE_EVENT_TYPE = 'user.message'
const ASSISTANT_MESSAGE_EVENT_TYPE = 'assistant.message'
const TOOL_CALL_EVENT_TYPE = 'tool.call'
const TOOL_RESULT_EVENT_TYPE = 'tool.result'
const TURN_ABORTED_EVENT_TYPE = 'turn.aborted'
const TURN_ERROR_EVENT_TYPE = 'turn.error'
const CONTENT_BLOCK_TYPE_TEXT = 'text'
const CONTENT_BLOCK_TYPE_THINKING = 'thinking'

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

const ASSISTANT_INDENT_CLASS = 'pl-9'
const CREST_AVATAR_CLASS =
  'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rotate-45 rounded-[var(--studio-radius-xs)] border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)]'
const TURN_NOTICE_BASE_CLASS =
  'inline-flex items-center gap-2 rounded-[var(--studio-radius-sm)] border px-3 py-1.5 text-xs'
const TURN_NOTICE_DANGER_CLASS =
  'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
const TURN_NOTICE_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]'

const SETTLED_TURN_EVENT_TYPES: ReadonlySet<string> = new Set([
  ASSISTANT_MESSAGE_EVENT_TYPE,
  'turn.end',
  'turn.completed',
  TURN_ERROR_EVENT_TYPE,
  TURN_ABORTED_EVENT_TYPE,
])

const SILENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn.started',
  'turn.completed',
  'turn.end',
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
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
  return {
    dedupedLiveEvents: liveEvents.filter(
      (event) => event.seq <= 0 || !persistedSeqs.has(event.seq),
    ),
    visibleDrafts: streamingDrafts.filter((draft) => !settledTurnIds.has(draft.turnId)),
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
  const persistedEntries: TimelineEntry[] = persistedEvents.map((persistedEvent) => ({
    key: `persisted-${String(persistedEvent.seq)}`,
    eventType: persistedEvent.type,
    details: extractDetailsFromRecord(persistedEvent.type, persistedEvent.payload),
  }))
  const liveEntries: TimelineEntry[] = liveEvents.map((event) => ({
    key: `live-${String(event.seq)}-${String(event.timestamp)}`,
    eventType: event.type,
    details: extractDetailsFromRecord(event.type, event.payload ?? {}, {
      text: event.text,
      thinking: event.thinking,
      toolName: event.toolName,
    }),
    testId: `agent-live-event-${String(event.seq)}`,
  }))
  return [...persistedEntries, ...liveEntries]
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
    ? `${normalized.slice(0, SNIPPET_MAX_CHARS)}…`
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

function AssistantMessageBlock(props: {
  readonly testId?: string
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly isStreaming?: boolean
  readonly shouldShowCaret?: boolean
}): JSX.Element {
  const shouldRenderText = Boolean(props.text) || Boolean(props.shouldShowCaret)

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
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--studio-ink-primary)]">
            {props.text}
            {props.shouldShowCaret && (
              <span
                aria-hidden
                className="inline-block w-[2px] h-[14px] align-middle bg-[var(--studio-pulse)] studio-breathing ml-1"
              />
            )}
          </p>
        )}
      </div>
    </div>
  )
}

function TurnStatusNotice(props: {
  readonly tone: 'idle' | 'danger'
  readonly message: string
  readonly testId?: string
}): JSX.Element {
  const toneClass = props.tone === 'danger' ? TURN_NOTICE_DANGER_CLASS : TURN_NOTICE_IDLE_CLASS
  return (
    <div data-testid={props.testId} className={`${TURN_NOTICE_BASE_CLASS} ${toneClass}`}>
      <LunarDiamondDot tone={props.tone} />
      <span>{props.message}</span>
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

function renderTurnStatusEntry(entry: TimelineEntry): JSX.Element {
  const isError = entry.eventType === TURN_ERROR_EVENT_TYPE
  const fallbackMessage = isError ? TURN_ERROR_FALLBACK : TURN_ABORTED_LABEL
  return (
    <div key={entry.key} className={ASSISTANT_INDENT_CLASS}>
      <TurnStatusNotice
        testId={entry.testId}
        tone={isError ? 'danger' : 'idle'}
        message={entry.details.errorMessage ?? fallbackMessage}
      />
    </div>
  )
}

function renderExtractedEvent(params: {
  readonly entry: TimelineEntry
  readonly resultsByCallId: ReadonlyMap<string, PairedToolOutcome>
  readonly pairedCallIds: ReadonlySet<string>
}): JSX.Element | null {
  const { entry, resultsByCallId, pairedCallIds } = params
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
    return renderTurnStatusEntry(entry)
  }

  if (!details.text && !details.thinking && !details.toolName) return null
  return (
    <AssistantMessageBlock
      key={entry.key}
      testId={entry.testId}
      text={details.text}
      thinking={details.thinking}
      toolName={details.toolName}
    />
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
  readonly onSendPrompt: (prompt: string) => void
}

/**
 * Clean conversational timeline rendering user bubbles, assistant canvas turns,
 * collapsible thinking traces, paired tool calls, and live streaming drafts.
 *
 * @param props - Persisted events, live WS events, streaming drafts, and starter prompt handler.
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
      .map((entry) => renderExtractedEvent({ entry, resultsByCallId, pairedCallIds }))
      .filter((renderedElement): renderedElement is JSX.Element => renderedElement !== null)
  }, [dedupedLiveEvents, props.persistedEvents])

  if (renderedEntries.length === 0 && visibleDrafts.length === 0) {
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
      {renderedEntries}
      {visibleDrafts.map((draft) => (
        <AssistantMessageBlock
          key={`streaming-${draft.turnId}`}
          testId={`agent-streaming-draft-${draft.turnId}`}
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
