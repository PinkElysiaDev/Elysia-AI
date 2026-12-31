import { AgentSessionStatus, EventSurface } from '@elysia-ai/database'
import { type Context, ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import {
  addTokenUsageBuckets,
  estimateTextTokens,
  getTotalTokens,
  type TokenMeter,
} from '../llm/token-meter.ts'
import {
  type ContentBlock,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  FinishReason,
  LlmErrorCode,
  type LlmMessage,
  LlmMessageRole,
  LlmReasoningEffort,
  type LlmServiceApi,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type LlmToolDefinition,
  type ThinkingContentBlock,
  type TokenUsageBuckets,
} from '../llm/types.ts'
import type { McpProvider } from '../mcp/types.ts'
import { type CompactionEngine, isContextOverflowError } from '../memory/compaction.ts'
import {
  buildMemoryScopeQuery,
  MemoryScene,
  type MemoryServiceApi,
  toMemoryPromptSlotItems,
} from '../memory/spi.ts'
import {
  formatMemoryContextSection,
  type PromptComposeInput,
  type PromptComposer,
  type PromptSection,
  PromptSectionSlot,
} from '../prompt/composer.ts'
import {
  type AgentProfileDefinition,
  type AgentProfileRegistry,
  type AgentProfileResolveContext,
  type AgentProfileToolPolicy,
  isToolAllowedByProfilePolicy,
} from '../prompt/profiles.ts'
import { extractLoadedSkillsFromMessages, type SkillRegistry } from '../prompt/skills.ts'
import { deriveMessages } from '../session/projection.ts'
import { type EventAppender, generateUuidV7 } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AppendEventInput,
  type PlanSubmittedPayload,
  type PrincipalRef,
  type SessionModeChangedPayload,
  SessionModeChangeSource,
  type SpillLocator,
  type ToolResultPayload,
} from '../session/types.ts'
import type { FiveGateStepOptions } from '../tools/pipeline.ts'
import {
  extractAbortReason,
  formatErrorMessage,
  isReadOnlyToolEntry,
  normalizeOptionalTrimmedString,
  raceWithAbortSignal,
} from '../tools/pipeline-shared.ts'
import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PLAN_SUBMITTED_METADATA_KIND,
  supersedePendingSessionPlans,
} from '../tools/plan-tools.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { ToolSearch } from '../tools/tool-search.ts'
import {
  ToolApprovalMode,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolExecutionResult,
  type ToolFilterContext,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  TurnExecutionMode,
} from '../tools/types.ts'
import type { DurableInbox } from './inbox.ts'
import {
  createStreamingToolCoordinator,
  type StreamingToolCoordinator,
  type StreamingToolPipelineExecutor,
} from './streaming-tools.ts'
import {
  AgentErrorCode,
  AgentEventName,
  type AgentLoopConfig,
  type AgentModeChangedEvent,
  type AgentStepContext,
  type AgentTurnDeltaEvent,
  type AgentTurnEndEvent,
  type AgentTurnStartEvent,
  type AgentTurnStoppingContext,
  type StepResult,
  type TerminalTurnPhase,
  type TurnExecutionTuning,
  type TurnOutcome,
  TurnPhase,
  type TurnStopDecision,
} from './types.ts'

const LOOP_LOGGER_SCOPE = 'agent:loop'
const HTTP_STATUS_UNPROCESSABLE = 422
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const DEFAULT_CANCEL_REASON = 'turn_cancelled'
const ABORT_ERROR_NAME = 'AbortError'
const CUSTOM_PROMPT_SECTION_ID_PREFIX = 'turn:custom:'
const PLAN_MODE_SECTION_ID = 'turn:plan-mode'
const PLAN_MODE_DIRECTIVE = [
  '<plan-mode-directive>',
  'Current turn is in **Plan Mode (read-only research & planning)**.',
  '1. 使用只读工具（如 `read`、`glob`、`grep`）深入调研相关代码与上下文，严禁猜测未读文件；',
  '2. 若存在关键需求歧义且可用 `ask_user_question`，先向用户提问澄清；',
  '3. 整理包含问题根因、涉及文件清单、分步实施细节与验证方案的完整 Markdown 计划书；',
  '4. **必须调用 `exit_plan_mode({ title, plan })`** 提交完整 Markdown 计划书并暂停等待用户确认（严禁在规划模式下修改任何文件或执行写操作，也不要仅在普通回复里口头输出计划而不调用 `exit_plan_mode`）。',
  '</plan-mode-directive>',
].join('\n')
const SYNTHETIC_TOOL_CALL_ID_PREFIX = 'call_'
const COMPACTION_STATUS_COMPACTED = 'compacted'
const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000
const DEFERRED_TOOL_CATALOG_SECTION_ID = 'm4:deferred-tools-catalog'
const DEFERRED_TOOL_CATALOG_TITLE = 'Deferred Tools'
const TOOL_GUIDANCE_SECTION_ID = 'core:tool-guidance'
const TOOL_GUIDANCE_TITLE = 'Tool Guidance'
const MEMORY_CONTEXT_OPEN_TAG = '<memory-context>'
const ENABLE_MEMORY_METADATA_KEY = 'enableMemory'
const TOOL_SORT_LOCALE = 'en-US'
const FILTER_SCENE_DIRECT = 'direct'
const FILTER_SCENE_WEBUI = 'webui'
const FILTER_SCENE_CHANNEL = 'channel'
const FILTER_SCENE_GROUP = 'group'
const DIRECT_FILTER_SCENES: ReadonlySet<string> = new Set([FILTER_SCENE_DIRECT, FILTER_SCENE_WEBUI])
const STREAM_DISCARD_REASON_ERROR = 'stream_failed'
const STREAM_DISCARD_REASON_MALFORMED = 'malformed_tool_json'
const STREAM_DISCARD_REASON_NO_TOOLS = 'no_tool_calls'
const INCOMPLETE_STREAM_REASON_EMPTY = 'empty_stream'
const INCOMPLETE_STREAM_REASON_NO_STOP = 'missing_message_stop'
const INCOMPLETE_STREAM_REASON_ERROR = 'error_finish_reason'

const AUTO_CONTINUATION_PROMPT =
  'Continue directly from where your previous response was cut off without repeating earlier text.'
const TRUNCATED_TOOL_RETRY_PROMPT =
  'Your previous tool call arguments were truncated due to output length limit and discarded. Please shorten the arguments and retry.'
const SOURCE_AUTO_CONTINUATION = 'auto_continuation'
const SOURCE_TRUNCATED_TOOL_RETRY = 'truncated_tool_retry'
const SOURCE_TURN_STOPPING_HOOK = 'turn_stopping_hook'
const SOURCE_STEER = 'steer'

/**
 * Construction dependencies and per-turn parameters for {@link TurnMachine}.
 */
export interface TurnMachineOptions extends TurnExecutionTuning {
  /** Owning service Cordis context for `agent/*` events and logging. */
  readonly ctx: Context
  /** Model-neutral LLM streaming service (`ctx.llm`). */
  readonly llm: LlmServiceApi
  /** Append-only event store backing `agent_sessions` and `agent_events`. */
  readonly appender: EventAppender
  /** Durable Inbox delivering `steer` directives between steps. */
  readonly inbox: DurableInbox
  /** Registered Zod tool definitions projected to the model. */
  readonly registry: ToolRegistry
  /** Tool execution pipeline (satisfied by `FiveGateToolPipeline` and custom pipeline adapters). */
  readonly pipeline: StreamingToolPipelineExecutor
  /** Segmented system prompt composer. */
  readonly promptComposer: PromptComposer
  /** Effective loop configuration governing step, continuation, and timeout budgets. */
  readonly config: AgentLoopConfig
  /** Optional M4 deferred tool loader projecting active schemas and compact catalog summaries. */
  readonly toolSearch?: ToolSearch
  /** Optional M4 three-tier progressive compaction engine (L1/L2/L3 reactive compact). */
  readonly compaction?: CompactionEngine
  /** Optional replay-aware token meter recording exact per-session API usage anchors. */
  readonly tokenMeter?: TokenMeter
  /** Optional M4 `SKILL.md` registry contributing `<skills-catalog>` prompt index items. */
  readonly skillRegistry?: SkillRegistry
  /** Optional M4 MCP lifecycle manager deferring generational swaps until safe turn boundaries. */
  readonly mcpManager?: McpProvider
  /** Optional declarative source profile registry governing prompt, memory, and tool policy. */
  readonly profileRegistry?: AgentProfileRegistry
  /** Optional lazy accessor returning the attached long-term memory service for auto-recall. */
  readonly getMemoryService?: () => MemoryServiceApi | null
  /** When `false`, skips automatic memory recall for this Turn. */
  readonly isMemoryEnabled?: boolean
  /** Optional fallback context window token ceiling when `llm.getModelInfo` omits metadata. */
  readonly defaultContextWindow?: number
  /** Target Agent session identifier. */
  readonly sessionId: string
  /** Unique Turn identifier. */
  readonly turnId: string
  /** Canonical `<providerId>/<modelName>` model identifier for this Turn. */
  readonly modelId: string
  /** Initial user content blocks starting this Turn. */
  readonly initialContent: readonly ContentBlock[]
  /** Immutable authenticated principal authorizing this Turn. */
  readonly principal: PrincipalRef
  /** Combined Turn cancellation signal (caller signal + service shutdown signal). */
  readonly signal: AbortSignal
  /** Optional additional system prompt blocks appended in the `custom` slot. */
  readonly systemSections?: readonly string[]
  /** Optional opaque Turn metadata forwarded to events and hooks. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional cross-platform scope context used to filter tools via `ctx.filters`. */
  readonly filterContext?: ToolFilterContext
  /** Optional callback invoked whenever the Turn transitions to a new {@link TurnPhase}. */
  readonly onPhaseChange?: (phase: TurnPhase) => void
  /** Optional injectable wall-clock returning UTC milliseconds. */
  readonly now?: () => number
}

interface StreamBlockDraft {
  readonly blockType: 'text' | 'thinking' | 'tool_use'
  readonly toolUseId?: string
  readonly toolName?: string
  readonly redactedData?: string
  readonly continuationToken?: string
  readonly parts: string[]
  readonly signatureParts: string[]
}

interface StreamCollectionState {
  readonly blocks: Map<number, StreamBlockDraft>
  finishReason: FinishReason
  usage: TokenUsageBuckets
  hasReceivedChunk: boolean
  hasReceivedMessageStop: boolean
}

interface ParsedStreamBlocks {
  readonly assistantBlocks: readonly ContentBlock[]
  readonly assistantText: string
  readonly toolCalls: readonly ToolCallRequest[]
  readonly invalidToolName: string | null
  readonly invalidToolReason: string | null
}

interface PendingInjectedPrompt {
  readonly text: string
  readonly source: string
}

function resolveLlmErrorCode(error: unknown): string {
  return ElysiaError.is(error) ? error.code : LlmErrorCode.UPSTREAM_ERROR
}

function isNonEmptyString(value: string | undefined): value is string {
  return value !== undefined && value.length > 0
}

function getOrderedStreamBlockEntries(
  blocks: ReadonlyMap<number, StreamBlockDraft>,
): [number, StreamBlockDraft][] {
  return [...blocks.entries()].sort(([left], [right]) => left - right)
}

function isAbortSignalError(signal: AbortSignal, error: unknown): boolean {
  if (signal.aborted) return true
  if (ElysiaError.is(error)) {
    return error.code === AgentErrorCode.TURN_CANCELLED || error.code === LlmErrorCode.ABORTED
  }
  return error instanceof Error && error.name === ABORT_ERROR_NAME
}

function extractAbortReasonText(signal: AbortSignal, error: unknown): string {
  return extractAbortReason(signal, DEFAULT_CANCEL_REASON, error)
}

function createIncompleteStreamError(
  modelId: string,
  reason: string,
  details: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code: LlmErrorCode.UPSTREAM_ERROR,
    domain: ErrorDomain.AGENT,
    message: `LLM stream for "${modelId}" terminated abnormally: ${reason}`,
    httpStatus: HTTP_STATUS_BAD_GATEWAY,
    retryable: true,
    details: { modelId, reason, ...details },
  })
}

function assertValidStreamCompletion(state: StreamCollectionState, modelId: string): void {
  if (!state.hasReceivedChunk) {
    throw createIncompleteStreamError(modelId, INCOMPLETE_STREAM_REASON_EMPTY, {
      hasReceivedChunk: false,
    })
  }
  if (!state.hasReceivedMessageStop) {
    throw createIncompleteStreamError(modelId, INCOMPLETE_STREAM_REASON_NO_STOP, {
      hasReceivedMessageStop: false,
    })
  }
  if (state.finishReason === FinishReason.ERROR) {
    throw createIncompleteStreamError(modelId, INCOMPLETE_STREAM_REASON_ERROR, {
      finishReason: state.finishReason,
    })
  }
}

function createLlmTimeoutError(modelId: string, timeoutMs: number): ElysiaError {
  return new ElysiaError({
    code: LlmErrorCode.UPSTREAM_ERROR,
    domain: ErrorDomain.AGENT,
    message: `LLM stream request for "${modelId}" timed out after ${String(timeoutMs)}ms`,
    httpStatus: HTTP_STATUS_GATEWAY_TIMEOUT,
    retryable: true,
    details: { modelId, timeoutMs },
  })
}

function buildExtraPromptSections(rawSections: readonly string[] | undefined): PromptSection[] {
  if (!rawSections || rawSections.length === 0) return []
  return rawSections.map((content, index) => ({
    id: `${CUSTOM_PROMPT_SECTION_ID_PREFIX}${String(index)}`,
    slot: PromptSectionSlot.CUSTOM,
    content,
  }))
}

function buildProfileResolveContext(options: TurnMachineOptions): AgentProfileResolveContext {
  return {
    sessionId: options.sessionId,
    turnId: options.turnId,
    principal: options.principal,
    ...(options.filterContext !== undefined ? { filterContext: options.filterContext } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  }
}

function resolveSuppressedSlots(
  activeProfile: AgentProfileDefinition | undefined,
): readonly PromptSectionSlot[] {
  if (activeProfile === undefined) return []
  const suppressed: PromptSectionSlot[] = []
  const isExclusive = activeProfile.isExclusivePersona === true
  if (isExclusive) {
    suppressed.push(PromptSectionSlot.IDENTITY)
  }
  const shouldIncludeRuntime = activeProfile.shouldIncludeRuntimeContext ?? !isExclusive
  if (!shouldIncludeRuntime) {
    suppressed.push(PromptSectionSlot.RUNTIME_CONTEXT)
  }
  return suppressed
}

function buildActiveToolGuidanceSection(
  registry: ToolRegistry,
  visibleTools: readonly LlmToolDefinition[],
): PromptSection | null {
  const lines: string[] = []
  for (const toolDef of visibleTools) {
    const guidance = registry.getMetadata(toolDef.name)?.guidance?.trim()
    if (guidance !== undefined && guidance.length > 0) {
      lines.push(`- **${toolDef.name}**: ${guidance}`)
    }
  }
  if (lines.length === 0) return null
  return {
    id: TOOL_GUIDANCE_SECTION_ID,
    slot: PromptSectionSlot.TOOLS,
    title: TOOL_GUIDANCE_TITLE,
    content: lines.join('\n'),
    isCacheable: true,
  }
}

function extractLatestUserMessageText(messages: readonly LlmMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== LlmMessageRole.USER) continue
    const textParts: string[] = []
    for (const block of message.content) {
      if (block.type === ContentBlockType.TEXT && block.text.trim().length > 0) {
        textParts.push(block.text.trim())
      }
    }
    if (textParts.length > 0) {
      return textParts.join('\n')
    }
  }
  return ''
}

function resolveMemorySceneForFilterContext(
  filterContext: ToolFilterContext | undefined,
): MemoryScene {
  if (
    filterContext?.isDirect === true ||
    (typeof filterContext?.scene === 'string' && DIRECT_FILTER_SCENES.has(filterContext.scene))
  ) {
    return MemoryScene.DIRECT
  }
  if (filterContext?.scene === FILTER_SCENE_CHANNEL) {
    return MemoryScene.CHANNEL
  }
  if (typeof filterContext?.guildId === 'string' && filterContext.guildId.trim().length > 0) {
    return MemoryScene.GROUP
  }
  return filterContext?.scene === FILTER_SCENE_GROUP ? MemoryScene.GROUP : MemoryScene.CHANNEL
}

function buildTurnPromptComposeInput(
  options: TurnMachineOptions,
  params: {
    readonly executionMode: TurnExecutionMode
    readonly activeProfile: AgentProfileDefinition | undefined
    readonly resolveCtx: AgentProfileResolveContext
    readonly visibleTools: readonly LlmToolDefinition[]
    readonly shouldIncludeDeferredTool: (tool: ToolEntryMetadata) => boolean
  },
): PromptComposeInput {
  const isPlanMode = params.executionMode === TurnExecutionMode.PLAN
  const profileSections = params.activeProfile?.resolveSystemSections?.(params.resolveCtx) ?? []
  const extraSections: PromptSection[] = [
    ...profileSections,
    ...buildExtraPromptSections(options.systemSections),
  ]
  const toolGuidance = buildActiveToolGuidanceSection(options.registry, params.visibleTools)
  if (toolGuidance !== null) {
    extraSections.push(toolGuidance)
  }
  if (isPlanMode) {
    extraSections.push({
      id: PLAN_MODE_SECTION_ID,
      slot: PromptSectionSlot.CUSTOM,
      content: PLAN_MODE_DIRECTIVE,
    })
  }
  const deferredCatalog =
    options.toolSearch?.formatDeferredCatalogSummary(undefined, params.shouldIncludeDeferredTool) ??
    ''
  if (deferredCatalog.length > 0) {
    extraSections.push({
      id: DEFERRED_TOOL_CATALOG_SECTION_ID,
      slot: PromptSectionSlot.TOOLS,
      title: DEFERRED_TOOL_CATALOG_TITLE,
      content: deferredCatalog,
      isCacheable: true,
    })
  }
  const skillsCatalog = options.skillRegistry?.toCatalogSlotItems()
  const suppressedSlots = resolveSuppressedSlots(params.activeProfile)
  return {
    skillsCatalog: skillsCatalog && skillsCatalog.length > 0 ? skillsCatalog : undefined,
    extraSections,
    ...(suppressedSlots.length > 0 ? { suppressedSlots } : {}),
  }
}

function estimateSystemPromptTokens(sections: readonly string[]): number {
  let total = 0
  for (const section of sections) {
    total += estimateTextTokens(section)
  }
  return total
}

function resolveStepContextWindow(options: TurnMachineOptions, modelId: string): number {
  const contextWindow = options.llm.getModelInfo(modelId)?.capabilities.contextWindow
  if (contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0) {
    return contextWindow
  }
  return options.defaultContextWindow ?? DEFAULT_FALLBACK_CONTEXT_WINDOW
}

function isSpillLocatorRecord(value: unknown): value is SpillLocator {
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

function applyChunkToCollection(chunk: LlmStreamChunk, state: StreamCollectionState): void {
  switch (chunk.type) {
    case 'block_start':
      state.blocks.set(chunk.index, {
        blockType: chunk.blockType,
        toolUseId: chunk.toolUseId,
        toolName: chunk.toolName,
        redactedData: chunk.redactedData,
        continuationToken: chunk.continuationToken,
        parts: [],
        signatureParts: [],
      })
      return
    case 'text_delta':
      state.blocks.get(chunk.index)?.parts.push(chunk.text)
      return
    case 'thinking_delta':
      state.blocks.get(chunk.index)?.parts.push(chunk.thinking)
      return
    case 'thinking_signature_delta':
      state.blocks.get(chunk.index)?.signatureParts.push(chunk.signature)
      return
    case 'tool_input_delta':
      state.blocks.get(chunk.index)?.parts.push(chunk.partialJson)
      return
    case 'usage':
      state.usage = addTokenUsageBuckets(state.usage, chunk.usage)
      return
    case 'message_stop':
      state.hasReceivedMessageStop = true
      state.finishReason = chunk.finishReason
      return
    default:
      return
  }
}

function parseSingleToolDraftInput(
  rawJson: string,
  toolName: string,
):
  | { readonly isOk: true; readonly input: Readonly<Record<string, unknown>> }
  | {
      readonly isOk: false
      readonly reason: string
    } {
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) {
    return { isOk: true, input: Object.freeze({}) }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainRecord(parsed)) {
      return { isOk: false, reason: `Tool "${toolName}" arguments must be a JSON object` }
    }
    return { isOk: true, input: parsed }
  } catch (error: unknown) {
    return {
      isOk: false,
      reason: `Tool "${toolName}" produced malformed JSON: ${formatErrorMessage(error)}`,
    }
  }
}

function buildThinkingContentBlock(draft: StreamBlockDraft): ThinkingContentBlock | null {
  const thinking = draft.parts.join('')
  const signature = draft.signatureParts.join('')
  const hasSignature = signature.length > 0
  const hasRedactedData = isNonEmptyString(draft.redactedData)
  if (thinking.length === 0 && !hasSignature && !hasRedactedData) {
    return null
  }
  return {
    type: ContentBlockType.THINKING,
    thinking,
    ...(hasSignature ? { signature } : {}),
    ...(hasRedactedData ? { redactedData: draft.redactedData } : {}),
  }
}

function parseCollectedStreamBlocks(blocks: Map<number, StreamBlockDraft>): ParsedStreamBlocks {
  const assistantBlocks: ContentBlock[] = []
  const textParts: string[] = []
  const toolCalls: ToolCallRequest[] = []
  const ordered = getOrderedStreamBlockEntries(blocks)

  for (const [index, draft] of ordered) {
    const joined = draft.parts.join('')
    if (draft.blockType === 'text') {
      if (joined.length > 0) {
        assistantBlocks.push({ type: ContentBlockType.TEXT, text: joined })
        textParts.push(joined)
      }
      continue
    }
    if (draft.blockType === 'thinking') {
      const thinkingBlock = buildThinkingContentBlock(draft)
      if (thinkingBlock !== null) {
        assistantBlocks.push(thinkingBlock)
      }
      continue
    }

    const toolName = draft.toolName ?? ''
    const toolCallId = draft.toolUseId ?? `${SYNTHETIC_TOOL_CALL_ID_PREFIX}${String(index)}`
    const parsedInput = parseSingleToolDraftInput(joined, toolName)
    if (!parsedInput.isOk) {
      return {
        assistantBlocks,
        assistantText: textParts.join(''),
        toolCalls,
        invalidToolName: toolName,
        invalidToolReason: parsedInput.reason,
      }
    }
    const hasContinuationToken = isNonEmptyString(draft.continuationToken)
    toolCalls.push({
      toolCallId,
      toolName,
      rawInput: parsedInput.input,
      ...(hasContinuationToken ? { continuationToken: draft.continuationToken } : {}),
    })
  }

  return {
    assistantBlocks,
    assistantText: textParts.join(''),
    toolCalls,
    invalidToolName: null,
    invalidToolReason: null,
  }
}

function buildAttemptAuditPayload(
  state: StreamCollectionState,
  errorCode: string,
  errorMessage: string,
): Record<string, unknown> {
  const partialTextParts: string[] = []
  const partialThinkingParts: string[] = []
  const partialTools: Array<Record<string, string>> = []

  const ordered = getOrderedStreamBlockEntries(state.blocks)
  for (const [, draft] of ordered) {
    const joined = draft.parts.join('')
    if (draft.blockType === 'text') partialTextParts.push(joined)
    else if (draft.blockType === 'thinking') partialThinkingParts.push(joined)
    else {
      partialTools.push({
        toolCallId: draft.toolUseId ?? '',
        toolName: draft.toolName ?? '',
        partialJson: joined,
      })
    }
  }

  return {
    partialText: partialTextParts.join(''),
    partialThinking: partialThinkingParts.join(''),
    partialTools,
    finishReason: state.finishReason,
    errorCode,
    errorMessage,
  }
}

function buildToolResultEventInput(params: {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly result: ToolExecutionResult
  readonly createdAt: number
}): AppendEventInput {
  const payload: Record<string, unknown> = {
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    content: params.result.content,
    isError: !params.result.ok,
    ok: params.result.ok,
  }
  if (params.result.errorCode !== undefined) {
    payload.errorCode = params.result.errorCode
  }
  if (params.result.metadata !== undefined) {
    payload.metadata = params.result.metadata
    if (isSpillLocatorRecord(params.result.metadata.spill)) {
      payload.spill = params.result.metadata.spill
    }
    if (typeof params.result.metadata.spillPreview === 'string') {
      payload.preview = params.result.metadata.spillPreview
    }
  }
  return {
    sessionId: params.sessionId,
    turnId: params.turnId,
    stepId: params.stepId,
    type: AgentEventType.TOOL_RESULT,
    surface: EventSurface.APPEND,
    payload: payload satisfies Partial<ToolResultPayload> & Record<string, unknown>,
    createdAt: params.createdAt,
  }
}

function buildStepResult(
  stepCtx: AgentStepContext,
  streamState: StreamCollectionState,
  assistantText: string,
  toolCallCount: number,
  flags: { readonly shouldContinue: boolean; readonly shouldStopTurn: boolean },
): StepResult {
  return Object.freeze({
    stepId: stepCtx.stepId,
    stepNumber: stepCtx.stepNumber,
    finishReason: streamState.finishReason,
    assistantText,
    toolCallCount,
    shouldContinue: flags.shouldContinue,
    shouldStopTurn: flags.shouldStopTurn,
    usage: streamState.usage,
  })
}

function createSyntheticInterruptedToolResult(
  toolName: string,
  errorCode: string,
  reason: string,
): ToolExecutionResult {
  return Object.freeze({
    ok: false,
    errorCode,
    isRetryable: false,
    content: Object.freeze([
      Object.freeze({
        type: ContentBlockType.TEXT,
        text: `[${errorCode}] Tool "${toolName}" did not complete because the turn was interrupted (${reason}).`,
      }),
    ]),
  })
}

function createRestrictedToolResult(
  toolName: string,
  isOutsideAllowedList: boolean,
): ToolExecutionResult {
  const reason = isOutsideAllowedList
    ? `is not permitted by the allowedTools whitelist for this turn`
    : `is disabled for this turn`
  return Object.freeze({
    ok: false,
    errorCode: ToolErrorCode.GUARD_DENIED,
    isRetryable: false,
    content: Object.freeze([
      Object.freeze({
        type: ContentBlockType.TEXT,
        text: `[${ToolErrorCode.GUARD_DENIED}] Tool "${toolName}" ${reason}.`,
      }),
    ]),
  })
}

/**
 * Deterministic 10-state Agent TurnMachine driving input persistence, `agent/pre-step`,
 * LLM streaming, `finishReason === 'length'` auto-continuation, `assistant.attempt` audit trails,
 * ordered tool execution, `agent/turn-stopping`, and abort convergence with paired synthetic tool results.
 */
export class TurnMachine {
  private readonly options: TurnMachineOptions
  private readonly now: () => number
  private readonly allowedToolSet: ReadonlySet<string> | null
  private readonly disabledToolSet: ReadonlySet<string>

  private currentPhase: TurnPhase = TurnPhase.PROCESSING_INPUT
  private currentExecutionMode: TurnExecutionMode
  private stepCount = 0
  private continuationCount = 0
  private stopHookRetryCount = 0
  private turnUsage: TokenUsageBuckets = EMPTY_TOKEN_USAGE_BUCKETS
  private finalText = ''
  private isContinuingFromLength = false
  private pendingInjectedPrompt: PendingInjectedPrompt | null = null
  private activeStepId: string | null = null
  private pendingCommittedToolCalls: readonly ToolCallRequest[] = []
  private readonly settledToolsByIndex = new Map<number, ToolBatchExecutionItem>()

  /**
   * Construct a {@link TurnMachine} for a single Turn execution.
   *
   * @param options - Runtime services, session/turn identifiers, budgets, and cancellation signal.
   */
  constructor(options: TurnMachineOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.currentExecutionMode = options.executionMode ?? TurnExecutionMode.DEFAULT
    this.allowedToolSet = options.allowedTools !== undefined ? new Set(options.allowedTools) : null
    this.disabledToolSet = new Set(options.disabledTools ?? [])
  }

  /** Current {@link TurnPhase} of this TurnMachine. */
  get phase(): TurnPhase {
    return this.currentPhase
  }

  /** Number of model inference Steps executed so far. */
  get executedSteps(): number {
    return this.stepCount
  }

  /**
   * Execute the Turn from `processing_input` through deterministic terminal convergence
   * (`completed`, `aborted`, or `error`).
   *
   * Never rejects on normal cancellation or model/tool failures; always resolves to a frozen {@link TurnOutcome}.
   *
   * @returns Frozen terminal {@link TurnOutcome}.
   */
  async run(): Promise<TurnOutcome> {
    const startedAt = this.now()
    const releaseMcpTurn = this.options.mcpManager?.beginTurn?.()
    const offProfileGuard = this.options.ctx.on(AgentEventName.TOOLS_PRE_EXECUTE, (toolCtx, next) =>
      this.guardProfileToolPreExecute(toolCtx, next),
    )
    try {
      this.options.signal.throwIfAborted()
      await this.initializeTurn(startedAt)
      return await this.runStepLoop(startedAt)
    } catch (error: unknown) {
      if (isAbortSignalError(this.options.signal, error)) {
        const reason = extractAbortReasonText(this.options.signal, error)
        return this.convergeTerminal({
          phase: TurnPhase.ABORTED,
          startedAt,
          errorCode: AgentErrorCode.TURN_CANCELLED,
          errorMessage: reason,
        })
      }
      const errorCode = resolveLlmErrorCode(error)
      return this.convergeTerminal({
        phase: TurnPhase.ERROR,
        startedAt,
        errorCode,
        errorMessage: formatErrorMessage(error),
      })
    } finally {
      offProfileGuard()
      releaseMcpTurn?.()
    }
  }

  private setPhase(phase: TurnPhase): void {
    this.currentPhase = phase
    this.options.onPhaseChange?.(phase)
  }

  private async initializeTurn(startedAt: number): Promise<void> {
    this.setPhase(TurnPhase.PROCESSING_INPUT)

    const startedPayload: Record<string, unknown> = {
      modelId: this.options.modelId,
      principal: this.options.principal,
    }
    const userPayload: Record<string, unknown> = {
      content: this.options.initialContent,
      principal: this.options.principal,
    }
    if (this.options.metadata !== undefined) {
      startedPayload.metadata = this.options.metadata
      userPayload.metadata = this.options.metadata
    }
    if (this.currentExecutionMode !== TurnExecutionMode.DEFAULT) {
      userPayload.executionMode = this.currentExecutionMode
    }
    if (
      this.options.approvalMode !== undefined &&
      this.options.approvalMode !== ToolApprovalMode.AUTO_APPROVE
    ) {
      userPayload.approvalMode = this.options.approvalMode
    }

    await this.options.appender.appendBatchInSession(
      this.options.sessionId,
      [
        {
          sessionId: this.options.sessionId,
          turnId: this.options.turnId,
          stepId: null,
          type: AgentEventType.TURN_STARTED,
          surface: EventSurface.EPHEMERAL,
          payload: startedPayload,
          createdAt: startedAt,
        },
        {
          sessionId: this.options.sessionId,
          turnId: this.options.turnId,
          stepId: null,
          type: AgentEventType.USER_MESSAGE,
          surface: EventSurface.APPEND,
          payload: userPayload,
          createdAt: startedAt,
        },
      ],
      { nextSessionStatus: AgentSessionStatus.RUNNING },
    )

    await this.emitTurnStart(startedAt)
  }

  private async runStepLoop(startedAt: number): Promise<TurnOutcome> {
    const maxSteps = this.options.maxSteps ?? this.options.config.maxStepsPerTurn
    while (true) {
      this.options.signal.throwIfAborted()
      if (this.stepCount >= maxSteps) {
        throw new ElysiaError({
          code: AgentErrorCode.MAX_STEPS_EXCEEDED,
          domain: ErrorDomain.AGENT,
          message: `Turn "${this.options.turnId}" exceeded maxStepsPerTurn (${String(maxSteps)})`,
          httpStatus: HTTP_STATUS_UNPROCESSABLE,
          retryable: false,
          details: {
            turnId: this.options.turnId,
            maxStepsPerTurn: maxSteps,
          },
        })
      }

      const stepResult = await this.executeNextStep()
      if (stepResult.shouldStopTurn) {
        return this.convergeTerminal({ phase: TurnPhase.COMPLETED, startedAt })
      }
      if (stepResult.shouldContinue || (await this.hasPendingSteer())) {
        continue
      }

      const shouldContinueAfterStopHook = await this.evaluateTurnStopping()
      if (shouldContinueAfterStopHook || (await this.hasPendingSteer())) {
        continue
      }
      return this.convergeTerminal({ phase: TurnPhase.COMPLETED, startedAt })
    }
  }

  private async hasPendingSteer(): Promise<boolean> {
    this.options.signal.throwIfAborted()
    const pending = await this.options.inbox.listPending(this.options.sessionId)
    return pending.steer.length > 0
  }

  private async executeNextStep(): Promise<StepResult> {
    this.stepCount += 1
    const stepId = generateUuidV7(this.now())
    this.activeStepId = stepId
    this.setPhase(TurnPhase.PROCESSING_INPUT)
    this.options.signal.throwIfAborted()

    if (this.stepCount > 1) {
      await this.appendPendingStepInputs(stepId)
    }

    const activeProfile = this.resolveActiveProfile()
    const resolveCtx = buildProfileResolveContext(this.options)
    const profilePolicy = activeProfile?.resolveToolPolicy?.(resolveCtx)

    // Stage A: load active window and resolve deterministic visible tool snapshot first.
    let activeEvents = await this.options.appender.loadEventsFromLatestReplace(
      this.options.sessionId,
    )
    let tools = this.resolveVisibleStepTools(activeEvents, profilePolicy)

    // Stage B: compose prompt with tool-owned guidance strictly from active visible tools.
    const composedPrompt = this.options.promptComposer.compose(
      buildTurnPromptComposeInput(this.options, {
        executionMode: this.currentExecutionMode,
        activeProfile,
        resolveCtx,
        visibleTools: tools,
        shouldIncludeDeferredTool: (tool) => this.isStepToolAllowed(tool.name, tool, profilePolicy),
      }),
    )

    const prepared = await this.prepareStepMessages(activeEvents, composedPrompt.estimatedTokens)
    const messages = prepared.messages
    if (prepared.hasCompacted) {
      activeEvents = prepared.activeEvents
      tools = this.resolveVisibleStepTools(activeEvents, profilePolicy)
    }

    const systemSections = [...composedPrompt.blocks]
    await this.maybeRecallMemorySection(activeProfile, messages, systemSections)

    const stepCtx: AgentStepContext = {
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      stepNumber: this.stepCount,
      modelId: this.options.modelId,
      principal: this.options.principal,
      signal: this.options.signal,
      systemSections,
      messages,
      tools,
      metadata: this.options.metadata,
    }

    const stepResult = await this.options.ctx.waterfall(AgentEventName.PRE_STEP, stepCtx, () =>
      this.runStepInferenceAndTools(stepCtx),
    )
    this.options.signal.throwIfAborted()
    return stepResult
  }

  private resolveActiveProfile(): AgentProfileDefinition | undefined {
    const profileId = this.options.profileId
    if (profileId === undefined || profileId.length === 0) return undefined
    return this.options.profileRegistry?.get(profileId)
  }

  private resolveCurrentProfilePolicy(): AgentProfileToolPolicy | undefined {
    const activeProfile = this.resolveActiveProfile()
    if (activeProfile?.resolveToolPolicy === undefined) return undefined
    return activeProfile.resolveToolPolicy(buildProfileResolveContext(this.options))
  }

  private async guardProfileToolPreExecute(
    toolCtx: ToolExecutionContext,
    next: () => Promise<ToolPreExecuteDecision>,
  ): Promise<ToolPreExecuteDecision> {
    const innerDecision = await next()
    if (innerDecision.action === ToolGuardAction.DENY || toolCtx.turnId !== this.options.turnId) {
      return innerDecision
    }
    const activeProfile = this.resolveActiveProfile()
    const profilePolicy = activeProfile?.resolveToolPolicy?.(
      buildProfileResolveContext(this.options),
    )
    if (
      activeProfile === undefined ||
      isToolAllowedByProfilePolicy(toolCtx.toolName, toolCtx.entry, profilePolicy)
    ) {
      return innerDecision
    }
    return {
      action: ToolGuardAction.DENY,
      errorCode: ToolErrorCode.GUARD_DENIED,
      reason: `Tool "${toolCtx.toolName}" is not permitted by profile "${activeProfile.id}"`,
    }
  }

  private async maybeRecallMemorySection(
    activeProfile: AgentProfileDefinition | undefined,
    messages: readonly LlmMessage[],
    systemSections: string[],
  ): Promise<void> {
    if (
      this.options.isMemoryEnabled === false ||
      this.options.metadata?.[ENABLE_MEMORY_METADATA_KEY] === false ||
      activeProfile?.shouldAutoRecallMemory === false ||
      systemSections.some((block) => block.includes(MEMORY_CONTEXT_OPEN_TAG))
    ) {
      return
    }
    const memoryService = this.options.getMemoryService?.() ?? null
    if (memoryService === null || typeof memoryService.recall !== 'function') {
      return
    }

    const filterContext = this.options.filterContext
    const scene = resolveMemorySceneForFilterContext(filterContext)
    try {
      const scopeQuery = buildMemoryScopeQuery({
        scene,
        queryText: extractLatestUserMessageText(messages),
        platform: filterContext?.platform ?? undefined,
        guildId: filterContext?.guildId ?? undefined,
        channelId: filterContext?.channelId ?? undefined,
        userId: filterContext?.userId ?? this.options.principal.userId,
      })
      const recalled = await memoryService.recall(scopeQuery)
      if (recalled.length === 0) return
      const formatted = formatMemoryContextSection(toMemoryPromptSlotItems(recalled))
      if (formatted.length > 0) {
        systemSections.push(formatted)
      }
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn(
          { err: error, sessionId: this.options.sessionId, turnId: this.options.turnId },
          'automatic scene-scoped memory recall failed',
        )
    }
  }

  private async prepareStepMessages(
    initialEvents: readonly AgentEventRecord[],
    systemPromptTokens: number,
  ): Promise<{
    readonly messages: readonly LlmMessage[]
    readonly activeEvents: readonly AgentEventRecord[]
    readonly hasCompacted: boolean
  }> {
    if (!this.options.compaction) {
      return {
        messages: deriveMessages(initialEvents),
        activeEvents: initialEvents,
        hasCompacted: false,
      }
    }
    const autoResult = await this.options.compaction.autoCompact({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      contextWindow: resolveStepContextWindow(this.options, this.options.modelId),
      systemPromptTokens,
      signal: this.options.signal,
    })
    if (autoResult.status === COMPACTION_STATUS_COMPACTED) {
      const refreshedEvents = await this.options.appender.loadEventsFromLatestReplace(
        this.options.sessionId,
      )
      return { messages: autoResult.messages, activeEvents: refreshedEvents, hasCompacted: true }
    }
    return { messages: autoResult.messages, activeEvents: initialEvents, hasCompacted: false }
  }

  private isToolPermitted(toolName: string): boolean {
    if (this.allowedToolSet !== null && !this.allowedToolSet.has(toolName)) {
      return false
    }
    return !this.disabledToolSet.has(toolName)
  }

  private hasActiveToolRestriction(): boolean {
    return (
      this.allowedToolSet !== null ||
      this.disabledToolSet.size > 0 ||
      this.resolveCurrentProfilePolicy() !== undefined
    )
  }

  private isStepToolAllowed(
    toolName: string,
    metadata: ToolEntryMetadata | undefined,
    profilePolicy: AgentProfileToolPolicy | undefined,
  ): boolean {
    if (this.currentExecutionMode === TurnExecutionMode.PLAN && !isReadOnlyToolEntry(metadata)) {
      return false
    }
    if (!isToolAllowedByProfilePolicy(toolName, metadata, profilePolicy)) {
      return false
    }
    return this.isToolPermitted(toolName)
  }

  private resolveVisibleStepTools(
    activeEvents: readonly AgentEventRecord[],
    profilePolicy: AgentProfileToolPolicy | undefined,
  ): readonly LlmToolDefinition[] {
    let visibleTools: readonly LlmToolDefinition[]
    if (this.options.toolSearch) {
      this.options.toolSearch.hydrateFromEvents(this.options.sessionId, activeEvents)
      visibleTools = this.options.toolSearch.getVisibleDefinitions(
        this.options.sessionId,
        this.options.filterContext,
      )
    } else {
      visibleTools = this.options.registry.toLlmDefinitions({
        filterContext: this.options.filterContext,
      })
    }

    const filteredTools = visibleTools.filter((tool) =>
      this.isStepToolAllowed(
        tool.name,
        this.options.registry.getMetadata(tool.name),
        profilePolicy,
      ),
    )

    return Object.freeze(
      [...filteredTools].sort((left, right) =>
        left.name.localeCompare(right.name, TOOL_SORT_LOCALE),
      ),
    )
  }

  private async appendPendingStepInputs(stepId: string): Promise<void> {
    const timestamp = this.now()
    const steerItems = await this.options.inbox.dequeueAllSteer(this.options.sessionId, {
      turnId: this.options.turnId,
      stepId,
    })
    const stepEvents = steerItems.map((steerItem) =>
      this.buildSteerUserMessageEvent(stepId, steerItem, timestamp),
    )

    if (this.pendingInjectedPrompt !== null) {
      const injected = this.pendingInjectedPrompt
      this.pendingInjectedPrompt = null
      stepEvents.push(this.buildInjectedUserMessageEvent(stepId, injected, timestamp))
    }

    if (stepEvents.length > 0) {
      await this.options.appender.appendBatchInSession(this.options.sessionId, stepEvents)
    }
  }

  private buildSteerUserMessageEvent(
    stepId: string,
    steerItem: {
      readonly inboxId: string
      readonly content: readonly ContentBlock[]
      readonly principal: PrincipalRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    createdAt: number,
  ): AppendEventInput {
    return {
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      type: AgentEventType.USER_MESSAGE,
      surface: EventSurface.APPEND,
      payload: {
        content: steerItem.content,
        principal: steerItem.principal,
        metadata: {
          ...(steerItem.metadata ?? {}),
          source: SOURCE_STEER,
          inboxId: steerItem.inboxId,
        },
      },
      createdAt,
    }
  }

  private buildInjectedUserMessageEvent(
    stepId: string,
    injected: PendingInjectedPrompt,
    createdAt: number,
  ): AppendEventInput {
    return {
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      type: AgentEventType.USER_MESSAGE,
      surface: EventSurface.APPEND,
      payload: {
        content: [{ type: ContentBlockType.TEXT, text: injected.text }],
        metadata: { source: injected.source },
      },
      createdAt,
    }
  }

  private async runStepInferenceAndTools(stepCtx: AgentStepContext): Promise<StepResult> {
    this.options.signal.throwIfAborted()
    const { streamState, coordinator, loadedSkills } =
      await this.streamWithReactiveCompaction(stepCtx)
    const parsed = parseCollectedStreamBlocks(streamState.blocks)
    if (parsed.invalidToolReason !== null) {
      await coordinator?.discard(STREAM_DISCARD_REASON_MALFORMED)
      return this.handleMalformedToolOutput(stepCtx, streamState, parsed.invalidToolReason)
    }

    this.turnUsage = addTokenUsageBuckets(this.turnUsage, streamState.usage)
    const committedSeq = await this.commitAssistantMessage(
      stepCtx,
      parsed.assistantBlocks,
      streamState,
    )
    this.recordStepUsageAnchor(committedSeq, streamState.usage)
    this.updateFinalText(parsed.assistantText, parsed.toolCalls.length)

    if (parsed.toolCalls.length > 0) {
      const shouldStopTurn = await this.executeAndCommitTools(
        stepCtx.stepId,
        parsed.toolCalls,
        loadedSkills,
        coordinator,
        committedSeq === null ? streamState.usage : null,
      )
      return buildStepResult(stepCtx, streamState, parsed.assistantText, parsed.toolCalls.length, {
        shouldContinue: !shouldStopTurn,
        shouldStopTurn,
      })
    }

    await coordinator?.discard(STREAM_DISCARD_REASON_NO_TOOLS)
    const shouldAutoContinue = this.tryScheduleLengthContinuation(streamState.finishReason)
    return buildStepResult(stepCtx, streamState, parsed.assistantText, 0, {
      shouldContinue: shouldAutoContinue,
      shouldStopTurn: false,
    })
  }

  private async streamWithReactiveCompaction(stepCtx: AgentStepContext): Promise<{
    readonly streamState: StreamCollectionState
    readonly coordinator: StreamingToolCoordinator | null
    readonly loadedSkills: ReadonlySet<string>
  }> {
    let hasReactiveCompactedInStep = false
    while (true) {
      this.options.signal.throwIfAborted()
      this.setPhase(TurnPhase.AWAITING_MODEL)
      const loadedSkills = extractLoadedSkillsFromMessages(stepCtx.messages)
      const coordinator = this.createStepStreamingCoordinator(stepCtx.stepId, loadedSkills)

      try {
        const streamState = await this.consumeModelStream(stepCtx, coordinator)
        if (!hasReactiveCompactedInStep) {
          this.options.compaction?.circuitBreaker.recordHealthyStep(this.options.turnId)
        }
        return { streamState, coordinator, loadedSkills }
      } catch (error: unknown) {
        await coordinator?.discard(STREAM_DISCARD_REASON_ERROR)
        const compaction = this.options.compaction
        const canReactiveCompact =
          compaction !== undefined && isContextOverflowError(error) && !this.options.signal.aborted
        if (!canReactiveCompact) {
          throw error
        }
        hasReactiveCompactedInStep = true
        await this.applyReactiveCompaction(stepCtx, compaction)
      }
    }
  }

  private async applyReactiveCompaction(
    stepCtx: AgentStepContext,
    compaction: CompactionEngine,
  ): Promise<void> {
    const compacted = await compaction.reactiveCompact({
      sessionId: stepCtx.sessionId,
      turnId: stepCtx.turnId,
      systemPromptTokens: estimateSystemPromptTokens(stepCtx.systemSections),
      stepNumber: stepCtx.stepNumber,
      signal: this.options.signal,
    })
    stepCtx.messages = compacted.messages
    if (this.options.toolSearch) {
      const refreshedEvents = await this.options.appender.loadEventsFromLatestReplace(
        stepCtx.sessionId,
      )
      stepCtx.tools = this.resolveVisibleStepTools(
        refreshedEvents,
        this.resolveCurrentProfilePolicy(),
      )
    }
  }

  private buildFiveGateStepOptions(
    stepId: string,
    loadedSkills: ReadonlySet<string>,
    resolveSettledIndex?: (batchIndex: number) => number,
  ): FiveGateStepOptions {
    return {
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      principal: this.options.principal,
      signal: this.options.signal,
      loadedSkills,
      metadata: this.options.metadata,
      ...(this.options.approvalMode !== undefined
        ? { approvalMode: this.options.approvalMode }
        : {}),
      executionMode: this.currentExecutionMode,
      ...(this.options.workingDirectory !== undefined
        ? { workingDirectory: this.options.workingDirectory }
        : {}),
      onAwaitingApproval: () => {
        this.setPhase(TurnPhase.AWAITING_PERMISSION)
      },
      onApprovalResumed: () => {
        if (!this.options.signal.aborted) {
          this.setPhase(TurnPhase.EXECUTING_TOOLS)
        }
      },
      onItemSettled: (index, settledItem) => {
        const targetIndex = resolveSettledIndex ? resolveSettledIndex(index) : index
        this.settledToolsByIndex.set(targetIndex, settledItem)
      },
    }
  }

  private createStepStreamingCoordinator(
    stepId: string,
    loadedSkills: ReadonlySet<string>,
  ): StreamingToolCoordinator | null {
    // Disable speculative prefetch when per-turn allowedTools or disabledTools is active so a
    // hallucinated restricted call can never begin executing before the turn-level guard rejects it.
    if (!this.options.config.enableStreamingToolPrefetch || this.hasActiveToolRestriction()) {
      return null
    }
    return createStreamingToolCoordinator({
      registry: this.options.registry,
      pipeline: this.options.pipeline,
      stepOptions: this.buildFiveGateStepOptions(stepId, loadedSkills),
      isEnabled: true,
      maxParallelPrefetches: this.options.config.maxParallelToolsPerStep,
    })
  }

  private tryScheduleLengthContinuation(finishReason: FinishReason): boolean {
    if (
      finishReason !== FinishReason.LENGTH ||
      this.continuationCount >= this.options.config.maxAutoContinuations
    ) {
      return false
    }
    this.continuationCount += 1
    this.isContinuingFromLength = true
    this.pendingInjectedPrompt = {
      text: AUTO_CONTINUATION_PROMPT,
      source: SOURCE_AUTO_CONTINUATION,
    }
    return true
  }

  private async consumeModelStream(
    stepCtx: AgentStepContext,
    coordinator: StreamingToolCoordinator | null,
  ): Promise<StreamCollectionState> {
    const state: StreamCollectionState = {
      blocks: new Map<number, StreamBlockDraft>(),
      finishReason: FinishReason.STOP,
      usage: EMPTY_TOKEN_USAGE_BUCKETS,
      hasReceivedChunk: false,
      hasReceivedMessageStop: false,
    }
    const timeoutController = new AbortController()
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort(
        createLlmTimeoutError(stepCtx.modelId, this.options.config.llmRequestTimeoutMs),
      )
    }, this.options.config.llmRequestTimeoutMs)
    timeoutHandle.unref?.()

    const combinedSignal = AbortSignal.any([this.options.signal, timeoutController.signal])
    const request = this.buildStepStreamRequest(stepCtx, combinedSignal)

    try {
      const iterable = await raceWithAbortSignal(this.options.llm.stream(request), combinedSignal)
      await this.drainModelChunks(iterable, state, combinedSignal, coordinator, stepCtx.stepId)
      combinedSignal.throwIfAborted()
      assertValidStreamCompletion(state, stepCtx.modelId)
      return state
    } catch (error: unknown) {
      await this.recordFailedAttemptAudit(stepCtx.stepId, state, error)
      throw error
    } finally {
      clearTimeout(timeoutHandle)
    }
  }

  private buildStepStreamRequest(stepCtx: AgentStepContext, signal: AbortSignal): LlmStreamRequest {
    const configuredTemperature = this.options.temperature ?? this.options.config.defaultTemperature
    const effectiveReasoningEffort = this.options.reasoningEffort
    const modelInfo = this.options.llm.getModelInfo(stepCtx.modelId)
    const shouldSendTemperature =
      configuredTemperature !== undefined &&
      (!modelInfo?.capabilities.supportsThinking ||
        effectiveReasoningEffort === LlmReasoningEffort.OFF)
    return {
      modelId: stepCtx.modelId,
      system: stepCtx.systemSections,
      messages: stepCtx.messages,
      tools: stepCtx.tools.length > 0 ? stepCtx.tools : undefined,
      ...(shouldSendTemperature ? { temperature: configuredTemperature } : {}),
      ...(this.options.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.options.maxOutputTokens }
        : {}),
      ...(effectiveReasoningEffort !== undefined
        ? { reasoningEffort: effectiveReasoningEffort }
        : {}),
      signal,
      metadata: {
        sessionId: stepCtx.sessionId,
        turnId: stepCtx.turnId,
        stepId: stepCtx.stepId,
      },
    }
  }

  private async drainModelChunks(
    iterable: AsyncIterable<LlmStreamChunk>,
    state: StreamCollectionState,
    signal: AbortSignal,
    coordinator: StreamingToolCoordinator | null,
    stepId: string,
  ): Promise<void> {
    const iterator = iterable[Symbol.asyncIterator]()
    try {
      while (true) {
        const nextChunk = await raceWithAbortSignal(iterator.next(), signal)
        if (nextChunk.done) break
        signal.throwIfAborted()
        if (!state.hasReceivedChunk) {
          state.hasReceivedChunk = true
          this.setPhase(TurnPhase.STREAMING)
        }
        const chunk = nextChunk.value
        applyChunkToCollection(chunk, state)
        if (
          (chunk.type === 'text_delta' && chunk.text.length > 0) ||
          (chunk.type === 'thinking_delta' && chunk.thinking.length > 0)
        ) {
          this.emitTurnDelta(stepId, chunk)
        }
        coordinator?.onChunk(chunk)
      }
    } finally {
      if (signal.aborted) {
        void Promise.resolve(iterator.return?.()).catch(() => {})
      } else {
        await iterator.return?.()
      }
    }
  }

  private async recordFailedAttemptAudit(
    stepId: string,
    state: StreamCollectionState,
    error: unknown,
  ): Promise<void> {
    if (this.options.appender.isClosed) return
    const isAborted = isAbortSignalError(this.options.signal, error)
    if (isAborted && !state.hasReceivedChunk) return

    const errorCode = isAborted ? AgentErrorCode.TURN_CANCELLED : resolveLlmErrorCode(error)
    try {
      await this.options.appender.append({
        sessionId: this.options.sessionId,
        turnId: this.options.turnId,
        stepId,
        type: AgentEventType.ASSISTANT_ATTEMPT,
        surface: EventSurface.EPHEMERAL,
        payload: buildAttemptAuditPayload(state, errorCode, formatErrorMessage(error)),
        createdAt: this.now(),
      })
    } catch (auditError: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn(
          { err: auditError, turnId: this.options.turnId },
          'failed to record assistant.attempt',
        )
    }
  }

  private async handleMalformedToolOutput(
    stepCtx: AgentStepContext,
    streamState: StreamCollectionState,
    reason: string,
  ): Promise<StepResult> {
    await this.options.appender.append({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId: stepCtx.stepId,
      type: AgentEventType.ASSISTANT_ATTEMPT,
      surface: EventSurface.EPHEMERAL,
      payload: buildAttemptAuditPayload(streamState, LlmErrorCode.INVALID_TOOL_JSON, reason),
      createdAt: this.now(),
    })

    if (
      streamState.finishReason === FinishReason.LENGTH &&
      this.continuationCount < this.options.config.maxAutoContinuations
    ) {
      this.continuationCount += 1
      this.pendingInjectedPrompt = {
        text: TRUNCATED_TOOL_RETRY_PROMPT,
        source: SOURCE_TRUNCATED_TOOL_RETRY,
      }
      return buildStepResult(stepCtx, streamState, '', 0, {
        shouldContinue: true,
        shouldStopTurn: false,
      })
    }

    throw new ElysiaError({
      code: LlmErrorCode.INVALID_TOOL_JSON,
      domain: ErrorDomain.AGENT,
      message: reason,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: false,
    })
  }

  private async commitAssistantMessage(
    stepCtx: AgentStepContext,
    blocks: readonly ContentBlock[],
    streamState: StreamCollectionState,
  ): Promise<AgentEventRecord['seq'] | null> {
    if (blocks.length === 0) return null
    const committed = await this.options.appender.append({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId: stepCtx.stepId,
      type: AgentEventType.ASSISTANT_MESSAGE,
      surface: EventSurface.APPEND,
      payload: {
        content: blocks,
        model: stepCtx.modelId,
        finishReason: streamState.finishReason,
      },
      createdAt: this.now(),
    })
    return committed.seq
  }

  private recordStepUsageAnchor(
    anchorSeq: AgentEventRecord['seq'] | null,
    usage: TokenUsageBuckets,
  ): void {
    if (anchorSeq === null || getTotalTokens(usage) === 0) return
    const meter = this.options.tokenMeter ?? this.options.compaction?.tokenMeter
    meter?.recordUsage(anchorSeq, usage, this.now(), this.options.sessionId)
  }

  private updateFinalText(stepText: string, toolCallCount: number): void {
    if (this.isContinuingFromLength) {
      this.finalText = `${this.finalText}${stepText}`
      this.isContinuingFromLength = false
      return
    }
    if (stepText.length > 0 || toolCallCount === 0) {
      this.finalText = stepText
    }
  }

  private async executeAndCommitTools(
    stepId: string,
    toolCalls: readonly ToolCallRequest[],
    loadedSkills: ReadonlySet<string>,
    coordinator: StreamingToolCoordinator | null,
    unanchoredUsage: TokenUsageBuckets | null,
  ): Promise<boolean> {
    this.setPhase(TurnPhase.SCHEDULING_TOOLS)
    this.options.signal.throwIfAborted()

    let batchItems: readonly ToolBatchExecutionItem[]
    try {
      const lastToolCallSeq = await this.commitToolCallEvents(stepId, toolCalls)
      if (unanchoredUsage !== null) {
        this.recordStepUsageAnchor(lastToolCallSeq, unanchoredUsage)
      }
      this.setPhase(TurnPhase.EXECUTING_TOOLS)
      batchItems = await this.executeBatchRespectingToolRestrictions(
        stepId,
        toolCalls,
        loadedSkills,
        coordinator,
      )
    } catch (error: unknown) {
      await coordinator?.discard(STREAM_DISCARD_REASON_ERROR)
      throw error
    }

    this.setPhase(TurnPhase.AGGREGATING_RESULTS)
    await this.commitToolResultEvents(stepId, batchItems)
    await this.handlePlanToolTransitions(stepId, batchItems)
    return batchItems.some((batchItem) => batchItem.shouldStopTurn)
  }

  private async handlePlanToolTransitions(
    stepId: string,
    batchItems: readonly ToolBatchExecutionItem[],
  ): Promise<void> {
    for (const batchItem of batchItems) {
      if (!batchItem.result.ok) continue
      if (
        batchItem.toolName === ENTER_PLAN_MODE_TOOL_NAME &&
        this.currentExecutionMode !== TurnExecutionMode.PLAN
      ) {
        await this.transitionIntoPlanMode(stepId, batchItem)
        continue
      }
      if (batchItem.toolName === EXIT_PLAN_MODE_TOOL_NAME) {
        await this.recordSubmittedPlan(stepId, batchItem)
      }
    }
  }

  private async transitionIntoPlanMode(
    stepId: string,
    batchItem: ToolBatchExecutionItem,
  ): Promise<void> {
    this.currentExecutionMode = TurnExecutionMode.PLAN
    const reason = normalizeOptionalTrimmedString(batchItem.result.metadata?.reason)
    const modeChange: SessionModeChangedPayload = {
      executionMode: TurnExecutionMode.PLAN,
      source: SessionModeChangeSource.TOOL,
      toolCallId: batchItem.toolCallId,
      ...(reason !== undefined ? { reason } : {}),
    }
    await this.options.appender.append({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      type: AgentEventType.SESSION_MODE_CHANGED,
      surface: EventSurface.APPEND,
      payload: modeChange as unknown as Readonly<Record<string, unknown>>,
      createdAt: this.now(),
    })
    this.emitModeChanged({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      ...modeChange,
    })
  }

  private async recordSubmittedPlan(
    stepId: string,
    batchItem: ToolBatchExecutionItem,
  ): Promise<void> {
    const metadata = batchItem.result.metadata
    if (!isPlainRecord(metadata) || metadata.kind !== PLAN_SUBMITTED_METADATA_KIND) return
    const title = typeof metadata.title === 'string' ? metadata.title.trim() : ''
    const plan = typeof metadata.plan === 'string' ? metadata.plan.trim() : ''
    if (title.length === 0 || plan.length === 0) return

    const planId =
      typeof metadata.planId === 'string' && metadata.planId.length > 0
        ? metadata.planId
        : batchItem.toolCallId
    const nowMs = this.now()
    await supersedePendingSessionPlans(
      this.options.appender,
      this.options.sessionId,
      this.options.turnId,
      nowMs,
      stepId,
    )
    const payload: PlanSubmittedPayload = { planId, title, plan }
    await this.options.appender.append({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      type: AgentEventType.PLAN_SUBMITTED,
      surface: EventSurface.APPEND,
      payload: payload as unknown as Readonly<Record<string, unknown>>,
      createdAt: nowMs,
    })
  }

  private async executeBatchRespectingToolRestrictions(
    stepId: string,
    toolCalls: readonly ToolCallRequest[],
    loadedSkills: ReadonlySet<string>,
    coordinator: StreamingToolCoordinator | null,
  ): Promise<readonly ToolBatchExecutionItem[]> {
    const hasRestrictedCall =
      this.hasActiveToolRestriction() &&
      toolCalls.some((call) => !this.isToolPermitted(call.toolName))
    if (!hasRestrictedCall) {
      return coordinator
        ? coordinator.finalizeBatch(toolCalls)
        : this.options.pipeline.executeBatch(
            toolCalls,
            this.buildFiveGateStepOptions(stepId, loadedSkills),
          )
    }

    const results: ToolBatchExecutionItem[] = new Array<ToolBatchExecutionItem>(toolCalls.length)
    const { enabledCalls, enabledIndices } = this.partitionToolCallsByRestriction(
      toolCalls,
      results,
    )
    if (enabledCalls.length === 0) {
      return results
    }

    const executed = await this.options.pipeline.executeBatch(
      enabledCalls,
      this.buildFiveGateStepOptions(
        stepId,
        loadedSkills,
        (batchIndex) => enabledIndices[batchIndex] ?? batchIndex,
      ),
    )
    for (const [offset, settledItem] of executed.entries()) {
      const originalIndex = enabledIndices[offset]
      if (originalIndex === undefined) continue
      results[originalIndex] = settledItem
      this.settledToolsByIndex.set(originalIndex, settledItem)
    }
    return results
  }

  private partitionToolCallsByRestriction(
    toolCalls: readonly ToolCallRequest[],
    results: ToolBatchExecutionItem[],
  ): { readonly enabledCalls: ToolCallRequest[]; readonly enabledIndices: number[] } {
    const enabledCalls: ToolCallRequest[] = []
    const enabledIndices: number[] = []
    for (const [index, call] of toolCalls.entries()) {
      if (this.isToolPermitted(call.toolName)) {
        enabledCalls.push(call)
        enabledIndices.push(index)
        continue
      }
      const isOutsideAllowedList =
        this.allowedToolSet !== null && !this.allowedToolSet.has(call.toolName)
      const deniedItem: ToolBatchExecutionItem = Object.freeze({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        result: createRestrictedToolResult(call.toolName, isOutsideAllowedList),
        shouldStopTurn: false,
      })
      results[index] = deniedItem
      this.settledToolsByIndex.set(index, deniedItem)
    }
    return { enabledCalls, enabledIndices }
  }

  private async commitToolCallEvents(
    stepId: string,
    toolCalls: readonly ToolCallRequest[],
  ): Promise<AgentEventRecord['seq'] | null> {
    const timestamp = this.now()
    const inputs: AppendEventInput[] = toolCalls.map((call) => ({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      type: AgentEventType.TOOL_CALL,
      surface: EventSurface.APPEND,
      payload: {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.rawInput,
        ...(isNonEmptyString(call.continuationToken)
          ? { continuationToken: call.continuationToken }
          : {}),
      },
      createdAt: timestamp,
    }))
    const committed = await this.options.appender.appendBatchInSession(
      this.options.sessionId,
      inputs,
    )
    this.pendingCommittedToolCalls = toolCalls
    this.settledToolsByIndex.clear()
    return committed[committed.length - 1]?.seq ?? null
  }

  private async commitToolResultEvents(
    stepId: string,
    batchItems: readonly ToolBatchExecutionItem[],
  ): Promise<void> {
    const timestamp = this.now()
    const inputs = batchItems.map((batchItem) =>
      buildToolResultEventInput({
        sessionId: this.options.sessionId,
        turnId: this.options.turnId,
        stepId,
        toolCallId: batchItem.toolCallId,
        toolName: batchItem.toolName,
        result: batchItem.result,
        createdAt: timestamp,
      }),
    )
    await this.options.appender.appendBatchInSession(this.options.sessionId, inputs)
    this.pendingCommittedToolCalls = []
    this.settledToolsByIndex.clear()
  }

  private async evaluateTurnStopping(): Promise<boolean> {
    this.options.signal.throwIfAborted()
    if (this.stopHookRetryCount >= this.options.config.maxStopHookRetries) {
      return false
    }

    const stopCtx: AgentTurnStoppingContext = Object.freeze({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepCount: this.stepCount,
      retryCount: this.stopHookRetryCount,
      maxRetries: this.options.config.maxStopHookRetries,
      finalText: this.finalText,
      principal: this.options.principal,
      signal: this.options.signal,
      metadata: this.options.metadata,
    })

    const decision = await this.options.ctx.waterfall(
      AgentEventName.TURN_STOPPING,
      stopCtx,
      async (): Promise<TurnStopDecision> => ({ action: 'stop' }),
    )

    // Cancellation iron law: turn-stopping hooks may never override an aborted signal.
    this.options.signal.throwIfAborted()

    if (decision.action === 'continue' && decision.feedback.trim().length > 0) {
      this.stopHookRetryCount += 1
      this.pendingInjectedPrompt = {
        text: decision.feedback,
        source: SOURCE_TURN_STOPPING_HOOK,
      }
      return true
    }
    return false
  }

  private async convergeTerminal(params: {
    readonly phase: TerminalTurnPhase
    readonly startedAt: number
    readonly errorCode?: string
    readonly errorMessage?: string
  }): Promise<TurnOutcome> {
    this.setPhase(params.phase)
    this.options.compaction?.clearTurnState(this.options.turnId)
    const endedAt = this.now()
    const durationMs = Math.max(0, endedAt - params.startedAt)

    await this.persistTerminalEvents(params, endedAt, durationMs)

    const outcome: TurnOutcome = Object.freeze({
      turnId: this.options.turnId,
      sessionId: this.options.sessionId,
      finalPhase: params.phase,
      stepCount: this.stepCount,
      finalText: this.finalText,
      usage: this.turnUsage,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
    })

    await this.emitTurnEnd({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      outcome,
      durationMs,
      endedAt,
      principal: this.options.principal,
      metadata: this.options.metadata,
    })
    return outcome
  }

  private async persistTerminalEvents(
    params: {
      readonly phase: TerminalTurnPhase
      readonly errorCode?: string
      readonly errorMessage?: string
    },
    endedAt: number,
    durationMs: number,
  ): Promise<void> {
    if (this.options.appender.isClosed) return
    const batch: AppendEventInput[] = this.buildPendingSyntheticToolResults(params, endedAt)
    batch.push(this.buildTerminalSummaryEvent(params, endedAt, durationMs))

    const nextSessionStatus =
      params.phase === TurnPhase.ERROR ? AgentSessionStatus.ERROR : AgentSessionStatus.IDLE

    try {
      await this.options.appender.appendBatchInSession(this.options.sessionId, batch, {
        nextSessionStatus,
      })
      if (getTotalTokens(this.turnUsage) > 0) {
        await this.options.appender.addSessionTokenUsage(
          this.options.sessionId,
          this.turnUsage,
          endedAt,
        )
      }
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .error(
          { err: error, sessionId: this.options.sessionId, turnId: this.options.turnId },
          'failed to persist terminal turn state',
        )
    }
  }

  private buildPendingSyntheticToolResults(
    params: {
      readonly phase: TerminalTurnPhase
      readonly errorCode?: string
      readonly errorMessage?: string
    },
    endedAt: number,
  ): AppendEventInput[] {
    if (this.pendingCommittedToolCalls.length === 0) return []
    const stepId = this.activeStepId ?? generateUuidV7(endedAt)
    const fallbackCode =
      params.phase === TurnPhase.ABORTED
        ? ToolErrorCode.ABORTED
        : (params.errorCode ?? ToolErrorCode.EXECUTION_FAILED)
    const reason = params.errorMessage ?? params.phase

    const results = this.pendingCommittedToolCalls.map((call, index) => {
      const settled = this.settledToolsByIndex.get(index)
      const result =
        settled?.result ?? createSyntheticInterruptedToolResult(call.toolName, fallbackCode, reason)
      return buildToolResultEventInput({
        sessionId: this.options.sessionId,
        turnId: this.options.turnId,
        stepId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        result,
        createdAt: endedAt,
      })
    })
    this.pendingCommittedToolCalls = []
    this.settledToolsByIndex.clear()
    return results
  }

  private buildTerminalSummaryEvent(
    params: {
      readonly phase: TerminalTurnPhase
      readonly errorCode?: string
      readonly errorMessage?: string
    },
    endedAt: number,
    durationMs: number,
  ): AppendEventInput {
    const eventType =
      params.phase === TurnPhase.COMPLETED
        ? AgentEventType.TURN_COMPLETED
        : params.phase === TurnPhase.ABORTED
          ? AgentEventType.TURN_ABORTED
          : AgentEventType.TURN_ERROR

    const payload: Record<string, unknown> = {
      stepCount: this.stepCount,
      durationMs,
      usage: this.turnUsage,
    }
    if (params.phase === TurnPhase.ABORTED) {
      payload.reason = params.errorMessage ?? DEFAULT_CANCEL_REASON
    }
    if (params.errorCode !== undefined) {
      payload.errorCode = params.errorCode
    }
    if (params.errorMessage !== undefined) {
      payload.errorMessage = params.errorMessage
    }
    return {
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId: null,
      type: eventType,
      surface: EventSurface.EPHEMERAL,
      payload,
      createdAt: endedAt,
    }
  }

  private async emitTurnStart(startedAt: number): Promise<void> {
    const event: AgentTurnStartEvent = Object.freeze({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      modelId: this.options.modelId,
      principal: this.options.principal,
      startedAt,
      metadata: this.options.metadata,
    })
    try {
      await this.options.ctx.parallel(AgentEventName.TURN_START, event)
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn({ err: error, turnId: this.options.turnId }, 'agent/turn-start observer failed')
    }
  }

  private emitTurnDelta(stepId: string, chunk: LlmStreamChunk): void {
    const event: AgentTurnDeltaEvent = Object.freeze({
      sessionId: this.options.sessionId,
      turnId: this.options.turnId,
      stepId,
      chunk,
    })
    try {
      this.options.ctx.emit(AgentEventName.TURN_DELTA, event)
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn(
          { err: error, turnId: this.options.turnId, stepId },
          'agent/turn-delta observer failed',
        )
    }
  }

  private emitModeChanged(event: AgentModeChangedEvent): void {
    try {
      this.options.ctx.emit(AgentEventName.MODE_CHANGED, Object.freeze(event))
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn(
          { err: error, turnId: this.options.turnId, sessionId: this.options.sessionId },
          'agent/mode-changed observer failed',
        )
    }
  }

  private async emitTurnEnd(event: AgentTurnEndEvent): Promise<void> {
    try {
      await this.options.ctx.parallel(AgentEventName.TURN_END, Object.freeze(event))
    } catch (error: unknown) {
      this.options.ctx
        .logger(LOOP_LOGGER_SCOPE)
        .warn({ err: error, turnId: this.options.turnId }, 'agent/turn-end observer failed')
    }
  }
}
