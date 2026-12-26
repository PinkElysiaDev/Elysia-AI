/**
 * Lossless bidirectional bridge between `@elysia-ai/agent`'s `LlmStreamRequest` /
 * `LlmStreamChunk` contract and `@elysia-ai/maheshvara` Core 2 (`CoreRequest`,
 * `CoreEvent`, `CoreResponse`) with authenticated continuation envelopes and
 * automatic 4-slot prompt-cache breakpoint synthesis.
 */

import { randomBytes } from 'node:crypto'
import {
  type ContentBlock,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  FinishReason,
  type LlmMessage,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type LlmToolDefinition,
  type TokenUsageBuckets,
} from '@elysia-ai/agent'
import {
  AGENT_IDENTITY,
  type AgentPreferences,
  buildDefaultConversionPolicy,
  Capability,
  CONTINUATION_PREFIX,
  type CompiledConversion,
  type CompiledProtocol,
  ContinuationCodec,
  type ContinuationRecord,
  type ConversionContext,
  ConversionMode,
  type CoreEvent,
  type CoreNode,
  type CoreRequest,
  type CoreResource,
  type CoreResponse,
  type CoreTool,
  type CoreUsage,
  compileConversion,
  computeContinuationNodeDigest,
  createContinuationId,
  Direction,
  decodeStringValue,
  EventType,
  encodeBooleanValue,
  encodeIntegerValue,
  encodeStringValue,
  hasContinuationState,
  isAbsentValue,
  isContinuationResource,
  isNullValue,
  isStringValue,
  type JsonObject,
  type JsonValue,
  mergeUsage,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  type ProtocolOperationSpec,
  parseRawJsonValue,
  restoreContinuation,
  restoreEmptyReasoningContinuation,
  type Scope,
  synthesizeCacheBreakpoints,
  ToolInputKind,
  ToolKind,
} from '@elysia-ai/maheshvara'
import { applyWireOverridesToJson, type WireOverrideSpec } from '@elysia-ai/protocol-custom'

const DEFAULT_CONTINUATION_TTL_SECONDS = 7n * 24n * 3_600n
const DEFAULT_CONTINUATION_RECORD_BYTES = 256 * 1024
const CONTINUATION_RECORD_VERSION = 1
const MASTER_KEY_BYTES = 32
const MS_PER_SECOND = 1_000
const DEFAULT_GENERATE_OPERATION = 'generate'
const DEFAULT_STREAM_OPERATION = 'stream'
const DEFAULT_TRANSPORT_JSON = 'http_json'
const EMPTY_JSON_OBJECT = '{}'
const JSON_NULL_LITERAL = 'null'
const AGENT_MESSAGES_SOURCE_PATH = '/messages'
const ROLE_SYSTEM = 'system'
const ROLE_USER = 'user'
const ROLE_ASSISTANT = 'assistant'
const REASONING_SUMMARY_COLLECTION = 'summary'
const RESOURCE_KIND_ENCRYPTED = 'encrypted_content'
const REASONING_EFFORT_OFF = 'off'
const FALLBACK_CALL_ID_PREFIX = 'call_'
const INDEX_ITEM_KEY_PREFIX = 'idx:'
const RESPONSE_PARENT_ID_PREFIX = 'resp:'
const FAILED_RESPONSE_STATUS = 'failed'
const REASONING_OUTPUT_DETAIL_KEY = 'output.reasoning_tokens'
const UNCACHED_INPUT_DETAIL_KEY = 'uncached_input_tokens'
const FAMILY_OPENAI_RESPONSES = 'openai_responses'
const FAMILY_ANTHROPIC = 'claude'
const FAMILY_GEMINI = 'gemini'
const EMPTY_CONVERSION_POLICY_ID = 'plugin-llm-compatible'
const CONVERSION_POLICY_SCHEMA_VERSION = 2
const DATA_URI_BASE64_PATTERN = /^data:(?<mime>[^;,]+)?(?:;base64)?,(?<payload>.*)$/s

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const STREAMING_TRANSPORTS: ReadonlySet<string> = new Set(['sse', 'ndjson'])
const SAFE_CONVERSION_EVENT_ACTIONS: ReadonlySet<string> = new Set([
  'source_prelude',
  'event_prelude',
  'control_event',
  'auxiliary_event',
  'stream_disposition',
])
const LENGTH_FINISH_REASONS: ReadonlySet<string> = new Set(['length', 'max_tokens', 'incomplete'])
const CONTENT_FILTER_FINISH_REASONS: ReadonlySet<string> = new Set([
  'content_filter',
  'safety',
  'recitation',
])
const ERROR_FINISH_REASONS: ReadonlySet<string> = new Set(['failed', 'error'])
const TOOL_USE_FINISH_REASONS: ReadonlySet<string> = new Set(['tool_calls', 'tool_use'])

/** Shared process-stable fallback master key when callers do not inject an explicit key. */
const PROCESS_FALLBACK_MASTER_KEY = randomBytes(MASTER_KEY_BYTES)

type ContinuationTargetScope = Pick<BridgeTargetContext, 'codec' | 'owner' | 'scope' | 'compiled'>

/** Context describing the active upstream target for continuation scoping and conversion. */
export interface BridgeTargetContext {
  readonly compiled: CompiledProtocol
  readonly modelName: string
  readonly owner: string
  readonly scope: Scope
  readonly operationName: string
  readonly isStreaming: boolean
  readonly maxOutputTokens: number
  readonly codec: ContinuationCodec
  readonly wireOverrides?: WireOverrideSpec
}

/** Fully prepared outbound wire request produced by {@link prepareWireRequest}. */
export interface PreparedWireRequest {
  readonly coreRequest: CoreRequest
  readonly wireBody: JsonValue
  readonly wireBodyJson: string
  readonly conversion: CompiledConversion
  readonly route: ConversionContext
}

/**
 * Create a {@link ContinuationCodec} using the supplied master key or a process-local fallback.
 */
export function createBridgeContinuationCodec(masterKey?: Uint8Array): ContinuationCodec {
  return new ContinuationCodec(
    masterKey && masterKey.byteLength > 0 ? masterKey : PROCESS_FALLBACK_MASTER_KEY,
  )
}

function isPresentValue(value: JsonValue | undefined): value is JsonValue {
  return value !== undefined && !isAbsentValue(value) && !isNullValue(value)
}

function toJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value)
  return parseRawJsonValue(serialized === undefined ? JSON_NULL_LITERAL : serialized)
}

function readOptionalString(value: JsonValue | undefined): string | undefined {
  if (value === undefined || !isStringValue(value)) return undefined
  const decoded = decodeStringValue(value)
  return decoded.length > 0 ? decoded : undefined
}

function toSafeNonNegativeInt(count: bigint | undefined): number {
  if (count === undefined || count <= 0n) return 0
  return count > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(count)
}

function sealContinuationToken(
  node: CoreNode,
  target: ContinuationTargetScope,
  parentId: string,
  ordinal: number,
  sessionId?: string,
): string | undefined {
  if (!hasContinuationState(node)) return undefined
  const nowSeconds = BigInt(Math.floor(Date.now() / MS_PER_SECOND))
  const record: ContinuationRecord = {
    version: CONTINUATION_RECORD_VERSION,
    id: createContinuationId(),
    owner: target.owner,
    ...(sessionId ? { session: sessionId } : {}),
    scope: target.scope,
    protocol: target.compiled.getIdentity(),
    parent: parentId,
    ordinal,
    digest: computeContinuationNodeDigest(node),
    node,
    expiresAt: nowSeconds + DEFAULT_CONTINUATION_TTL_SECONDS,
  }
  return target.codec.sealRecord(record, DEFAULT_CONTINUATION_RECORD_BYTES)
}

function tryOpenContinuationToken(
  token: string | undefined,
  codec: ContinuationCodec,
): ContinuationRecord | null {
  if (token === undefined || !token.startsWith(CONTINUATION_PREFIX)) {
    return null
  }
  try {
    return codec.openToken(token, DEFAULT_CONTINUATION_RECORD_BYTES)
  } catch {
    return null
  }
}

function tryRestoreNodeContinuation(
  node: CoreNode,
  token: string | undefined,
  target: ContinuationTargetScope,
): CoreNode {
  const record = tryOpenContinuationToken(token, target.codec)
  if (!record) return node
  try {
    return restoreContinuation(
      node,
      record,
      target.owner,
      target.scope,
      target.compiled.getIdentity(),
    )
  } catch {
    // Cross-protocol or mismatched scope/digest: degrade gracefully to visible content.
    return node
  }
}

function findThinkingContinuationToken(
  block: Extract<ContentBlock, { readonly type: 'thinking' }>,
): string | undefined {
  if (block.signature?.startsWith(CONTINUATION_PREFIX)) return block.signature
  if (block.redactedData?.startsWith(CONTINUATION_PREFIX)) return block.redactedData
  return undefined
}

function buildReasoningNode(
  block: Extract<ContentBlock, { readonly type: 'thinking' }>,
  target: ContinuationTargetScope,
): CoreNode | null {
  const tokenCandidate = findThinkingContinuationToken(block)
  const hasVisibleText = block.thinking.length > 0

  if (!hasVisibleText) {
    const record = tryOpenContinuationToken(tokenCandidate, target.codec)
    if (!record) return null
    try {
      return restoreEmptyReasoningContinuation(
        record,
        target.owner,
        target.scope,
        target.compiled.getIdentity(),
      )
    } catch {
      return null
    }
  }

  const baseNode: CoreNode = {
    kind: NodeKind.REASONING,
    payload: encodeStringValue(block.thinking),
  }
  return tryRestoreNodeContinuation(baseNode, tokenCandidate, target)
}

function parseDataUriPayload(
  uri: string,
  fallbackMime: string,
): { readonly mime: string; readonly data: string } | null {
  const match = DATA_URI_BASE64_PATTERN.exec(uri)
  const payload = match?.groups?.payload ?? ''
  if (payload.length === 0) return null
  const mime = match?.groups?.mime?.trim() || fallbackMime
  return { mime, data: payload }
}

function buildImageNode(block: Extract<ContentBlock, { readonly type: 'image' }>): CoreNode | null {
  if (block.dataBase64 !== undefined && block.dataBase64.length > 0) {
    return {
      kind: NodeKind.IMAGE,
      payload: toJsonValue({
        data: block.dataBase64,
        mime: block.mimeType,
      }),
    }
  }
  if (block.url === undefined || block.url.length === 0) return null
  const parsedDataUri = parseDataUriPayload(block.url, block.mimeType)
  return {
    kind: NodeKind.IMAGE,
    payload: toJsonValue(
      parsedDataUri ?? {
        url: block.url,
        mime: block.mimeType,
      },
    ),
  }
}

function buildFileNode(block: Extract<ContentBlock, { readonly type: 'file' }>): CoreNode {
  if (typeof block.textContent === 'string') {
    return {
      kind: NodeKind.TEXT,
      payload: encodeStringValue(
        `<attached-file name="${block.name}" mime="${block.mimeType}">\n${block.textContent}\n</attached-file>`,
      ),
    }
  }
  if (typeof block.dataBase64 === 'string' && block.dataBase64.length > 0) {
    return {
      kind: NodeKind.DOCUMENT,
      payload: toJsonValue({
        data: block.dataBase64,
        mime: block.mimeType,
        name: block.name,
      }),
    }
  }
  return {
    kind: NodeKind.TEXT,
    payload: encodeStringValue(`[file: ${block.name} (${block.mimeType})]`),
  }
}

function buildToolCallNode(
  block: Extract<ContentBlock, { readonly type: 'tool_use' }>,
  target: ContinuationTargetScope,
): CoreNode {
  const baseNode: CoreNode = {
    kind: NodeKind.TOOL_CALL,
    callId: encodeStringValue(block.id),
    name: encodeStringValue(block.name),
    input: {
      kind: ToolInputKind.JSON,
      value: toJsonValue(block.input),
    },
  }
  return tryRestoreNodeContinuation(baseNode, block.continuationToken, target)
}

function extractToolResultText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === ContentBlockType.TEXT) {
      parts.push(block.text)
    } else if (block.type === ContentBlockType.FILE) {
      parts.push(`[file: ${block.name}]`)
    } else if (block.type === ContentBlockType.IMAGE) {
      parts.push(`[image: ${block.mimeType}]`)
    }
  }
  return parts.join('\n')
}

function buildToolResultNode(
  block: Extract<ContentBlock, { readonly type: 'tool_result' }>,
  toolNameByCallId: ReadonlyMap<string, string>,
): CoreNode {
  const resultText = extractToolResultText(block.content)
  const resolvedName = toolNameByCallId.get(block.toolUseId)
  return {
    kind: NodeKind.TOOL_RESULT,
    callId: encodeStringValue(block.toolUseId),
    ...(resolvedName ? { name: encodeStringValue(resolvedName) } : {}),
    payload: toJsonValue({
      content: resultText,
      isError: block.isError,
    }),
    attributes: {
      isError: encodeBooleanValue(block.isError),
    },
    source: {
      protocol: AGENT_IDENTITY,
      direction: Direction.DECODE_REQUEST,
      path: AGENT_MESSAGES_SOURCE_PATH,
    },
  }
}

function convertMessageToCoreNodes(
  message: LlmMessage,
  toolNameByCallId: Map<string, string>,
  target: ContinuationTargetScope,
): CoreNode[] {
  const nodes: CoreNode[] = []
  const children: CoreNode[] = []

  const flushMessageChildren = (): void => {
    if (children.length === 0) return
    nodes.push({
      kind: NodeKind.MESSAGE,
      role: encodeStringValue(message.role),
      children: [...children],
    })
    children.length = 0
  }

  for (const block of message.content) {
    if (block.type === ContentBlockType.TEXT) {
      children.push({ kind: NodeKind.TEXT, payload: encodeStringValue(block.text) })
    } else if (block.type === ContentBlockType.THINKING) {
      const reasoning = buildReasoningNode(block, target)
      if (reasoning) children.push(reasoning)
    } else if (block.type === ContentBlockType.IMAGE) {
      const image = buildImageNode(block)
      if (image) children.push(image)
    } else if (block.type === ContentBlockType.FILE) {
      children.push(buildFileNode(block))
    } else if (block.type === ContentBlockType.TOOL_USE) {
      toolNameByCallId.set(block.id, block.name)
      children.push(buildToolCallNode(block, target))
    } else if (block.type === ContentBlockType.TOOL_RESULT) {
      flushMessageChildren()
      nodes.push(buildToolResultNode(block, toolNameByCallId))
    }
  }
  flushMessageChildren()
  return nodes
}

function convertToolsToCoreTools(tools: readonly LlmToolDefinition[] | undefined): CoreTool[] {
  if (!tools || tools.length === 0) return []
  return tools.map((tool) => ({
    kind: ToolKind.FUNCTION,
    name: encodeStringValue(tool.name),
    description: encodeStringValue(tool.description),
    inputSchema: toJsonValue(tool.inputSchema),
  }))
}

/**
 * Convert a provider-neutral {@link LlmStreamRequest} into a Core 2 {@link CoreRequest}
 * stamped with {@link AGENT_IDENTITY}, restoring valid continuation envelopes when
 * owner, scope, digest, and target protocol family match.
 */
export function buildCoreRequestFromLlmRequest(
  request: LlmStreamRequest,
  target: ContinuationTargetScope & { readonly modelName: string },
): CoreRequest {
  const content: CoreNode[] = []
  const toolNameByCallId = new Map<string, string>()

  for (const systemText of request.system) {
    if (systemText.length === 0) continue
    content.push({
      kind: NodeKind.MESSAGE,
      role: encodeStringValue(ROLE_SYSTEM),
      children: [{ kind: NodeKind.TEXT, payload: encodeStringValue(systemText) }],
    })
  }

  for (const message of request.messages) {
    content.push(...convertMessageToCoreNodes(message, toolNameByCallId, target))
  }

  const tools = convertToolsToCoreTools(request.tools)
  return {
    schemaVersion: PROTOCOL_CORE_VERSION,
    source: { ...AGENT_IDENTITY },
    model: encodeStringValue(target.modelName),
    content: normalizeContentLayoutForTarget(content, target.compiled),
    ...(tools.length > 0 ? { tools } : {}),
  }
}

function hoistAssistantToolCalls(node: CoreNode): CoreNode[] {
  const remaining: CoreNode[] = []
  const hoisted: CoreNode[] = []
  for (const child of node.children ?? []) {
    if (child.kind === NodeKind.TOOL_CALL) {
      hoisted.push(child)
    } else {
      remaining.push(child)
    }
  }
  return remaining.length > 0 ? [{ ...node, children: remaining }, ...hoisted] : hoisted
}

function normalizeContentLayoutForTarget(
  nodes: readonly CoreNode[],
  compiled: CompiledProtocol,
): CoreNode[] {
  const family = compiled.getIdentity().family
  const shouldWrapToolResults = family === FAMILY_ANTHROPIC || family === FAMILY_GEMINI
  const shouldFlattenToolCalls = family === FAMILY_OPENAI_RESPONSES
  if (!shouldWrapToolResults && !shouldFlattenToolCalls) {
    return [...nodes]
  }

  const normalized: CoreNode[] = []
  let pendingUserToolResults: CoreNode[] = []

  const flushToolResults = (): void => {
    if (pendingUserToolResults.length === 0) return
    normalized.push({
      kind: NodeKind.MESSAGE,
      role: encodeStringValue(ROLE_USER),
      children: pendingUserToolResults,
    })
    pendingUserToolResults = []
  }

  for (const node of nodes) {
    if (shouldWrapToolResults && node.kind === NodeKind.TOOL_RESULT) {
      pendingUserToolResults.push(node)
      continue
    }
    flushToolResults()

    const isAssistantMessageWithChildren =
      shouldFlattenToolCalls &&
      node.kind === NodeKind.MESSAGE &&
      readOptionalString(node.role) === ROLE_ASSISTANT &&
      node.children !== undefined
    if (isAssistantMessageWithChildren) {
      normalized.push(...hoistAssistantToolCalls(node))
      continue
    }
    normalized.push(node)
  }
  flushToolResults()
  return normalized
}

function buildAgentPreferences(
  request: LlmStreamRequest,
  target: BridgeTargetContext,
): AgentPreferences {
  const effort = request.reasoningEffort
  const isThinkingEnabled = effort === undefined ? null : effort !== REASONING_EFFORT_OFF
  return {
    stream: target.isStreaming,
    maxOutputTokens: request.maxOutputTokens ?? target.maxOutputTokens,
    thinkingEnabled: isThinkingEnabled,
    thinkingEffort: effort && effort !== REASONING_EFFORT_OFF ? effort : '',
  }
}

function buildConversionRoute(target: BridgeTargetContext): ConversionContext {
  const identity = target.compiled.getIdentity()
  const operation = target.compiled.getOperation(target.operationName)
  return {
    source: AGENT_IDENTITY,
    target: identity,
    model: target.modelName,
    operation: target.operationName,
    transport: operation?.transport ?? DEFAULT_TRANSPORT_JSON,
    responseWire: false,
  }
}

function applyFallbackParameters(
  coreRequest: CoreRequest,
  request: LlmStreamRequest,
  target: BridgeTargetContext,
): CoreRequest {
  const nextParameters: JsonObject = {
    ...(coreRequest.parameters ?? {}),
    stream: encodeBooleanValue(target.isStreaming),
    maxOutputTokens: encodeIntegerValue(BigInt(request.maxOutputTokens ?? target.maxOutputTokens)),
    ...(request.temperature !== undefined ? { temperature: toJsonValue(request.temperature) } : {}),
  }
  return {
    ...coreRequest,
    parameters: nextParameters,
    clientOutput: {
      ...(coreRequest.clientOutput ?? {}),
      collectUsage: true,
    },
  }
}

function resolvePreparedCoreRequest(
  baseRequest: CoreRequest,
  request: LlmStreamRequest,
  target: BridgeTargetContext,
): CoreRequest {
  if (!target.compiled.hasAgentPolicy()) {
    return applyFallbackParameters(baseRequest, request, target)
  }
  const preferences = buildAgentPreferences(request, target)
  let prepared: CoreRequest
  try {
    prepared = target.compiled.buildAgentRequest(baseRequest, preferences)
  } catch {
    // Custom or partial-agent packages fall back cleanly to direct parameter assignment.
    return applyFallbackParameters(baseRequest, request, target)
  }
  if (request.temperature !== undefined && prepared.parameters?.temperature === undefined) {
    return {
      ...prepared,
      parameters: {
        ...(prepared.parameters ?? {}),
        temperature: toJsonValue(request.temperature),
      },
    }
  }
  return prepared
}

function compileSafeEventConversion(compiled: CompiledProtocol): CompiledConversion {
  const defaultRules = buildDefaultConversionPolicy(compiled, compiled).rules
  const safeEventRules = defaultRules.filter((rule) =>
    SAFE_CONVERSION_EVENT_ACTIONS.has(rule.action),
  )
  return compileConversion(
    {
      schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
      id: EMPTY_CONVERSION_POLICY_ID,
      name: EMPTY_CONVERSION_POLICY_ID,
      mode: ConversionMode.COMPATIBLE,
      rules: safeEventRules,
    },
    compiled,
    compiled,
  )
}

/**
 * Resolve the preferred generation operation (`stream` when available, otherwise `generate`).
 */
export function resolveGenerationOperation(compiled: CompiledProtocol): {
  readonly operationName: string
  readonly operation: ProtocolOperationSpec
  readonly isStreaming: boolean
} {
  const streamOperation = compiled.getOperation(DEFAULT_STREAM_OPERATION)
  if (streamOperation && STREAMING_TRANSPORTS.has(streamOperation.transport)) {
    return {
      operationName: DEFAULT_STREAM_OPERATION,
      operation: streamOperation,
      isStreaming: true,
    }
  }
  const generateOperation = compiled.getOperation(DEFAULT_GENERATE_OPERATION)
  if (generateOperation) {
    return {
      operationName: DEFAULT_GENERATE_OPERATION,
      operation: generateOperation,
      isStreaming: STREAMING_TRANSPORTS.has(generateOperation.transport),
    }
  }
  throw new Error(`protocol "${compiled.getSpec().id}" declares no generate or stream operation`)
}

/**
 * Compile a Core 2 {@link CoreRequest} through `buildAgentRequest` (or graceful fallback),
 * automatic 4-slot prompt-cache breakpoint synthesis, `ConversionPolicy`, `encodeRequest`,
 * and optional `ConversionWire` overrides.
 */
export function prepareWireRequest(
  request: LlmStreamRequest,
  target: BridgeTargetContext,
): PreparedWireRequest {
  const baseRequest = buildCoreRequestFromLlmRequest(request, target)
  const prepared = resolvePreparedCoreRequest(baseRequest, request, target)

  const encodeCapabilities = target.compiled.getCapabilities(Direction.ENCODE_REQUEST)
  const hasCacheBreakpoints = encodeCapabilities[Capability.CACHE_BREAKPOINTS] === true
  synthesizeCacheBreakpoints(prepared, hasCacheBreakpoints, {
    protocol: target.compiled.getIdentity(),
  })

  const conversion = compileSafeEventConversion(target.compiled)
  const route = buildConversionRoute(target)
  const encodedWire = target.compiled.encodeRequest(prepared, { scope: target.scope })
  const finalWire = target.wireOverrides
    ? applyWireOverridesToJson(target.compiled, encodedWire, target.wireOverrides, route)
    : encodedWire

  return {
    coreRequest: prepared,
    wireBody: finalWire,
    wireBodyJson: finalWire.raw,
    conversion,
    route,
  }
}

/**
 * Convert inclusive-input Core 2 {@link CoreUsage} into mutually-exclusive 5-bucket
 * {@link TokenUsageBuckets} preventing double counting across providers.
 */
export function mapCoreUsageToTokenBuckets(usage: CoreUsage | undefined): TokenUsageBuckets {
  if (!usage) return EMPTY_TOKEN_USAGE_BUCKETS
  const cacheReadBig = usage.cacheRead?.count ?? 0n
  const cacheWriteBig = usage.cacheCreation?.count ?? 0n
  const totalInputBig = usage.input?.count ?? 0n
  const uncachedBig =
    usage.details?.[UNCACHED_INPUT_DETAIL_KEY]?.count ??
    (totalInputBig > cacheReadBig + cacheWriteBig
      ? totalInputBig - cacheReadBig - cacheWriteBig
      : 0n)
  const reasoningBig = usage.details?.[REASONING_OUTPUT_DETAIL_KEY]?.count ?? 0n
  const totalOutputBig = usage.output?.count ?? 0n
  const outputBig = totalOutputBig > reasoningBig ? totalOutputBig - reasoningBig : 0n

  return Object.freeze({
    uncachedInput: toSafeNonNegativeInt(uncachedBig),
    cacheRead: toSafeNonNegativeInt(cacheReadBig),
    cacheWrite: toSafeNonNegativeInt(cacheWriteBig),
    output: toSafeNonNegativeInt(outputBig),
    reasoning: toSafeNonNegativeInt(reasoningBig),
  })
}

function resolveFinishReason(
  rawFinishReason: string | undefined,
  rawStatus: string | undefined,
  hasToolUseBlock: boolean,
): FinishReason {
  const normalized = (rawFinishReason ?? rawStatus ?? '').toLowerCase()
  if (LENGTH_FINISH_REASONS.has(normalized)) return FinishReason.LENGTH
  if (CONTENT_FILTER_FINISH_REASONS.has(normalized)) return FinishReason.CONTENT_FILTER
  if (ERROR_FINISH_REASONS.has(normalized)) return FinishReason.ERROR
  if (TOOL_USE_FINISH_REASONS.has(normalized) || hasToolUseBlock) return FinishReason.TOOL_USE
  return FinishReason.STOP
}

interface TrackedStreamBlock {
  readonly blockIndex: number
  readonly blockType: 'text' | 'thinking' | 'tool_use'
  readonly itemId: string
  readonly toolUseId?: string
  readonly toolName?: string
  readonly visibleParts: string[]
  readonly pendingResources: CoreResource[]
  isClosed: boolean
  hasEmittedToolInput: boolean
  hasEmittedContinuation: boolean
  source?: CoreNode['source']
  native?: CoreNode['native']
  reasoningForm?: CoreNode['reasoningForm']
}

/**
 * Stateful per-stream adapter converting Core 2 {@link CoreEvent}s into
 * provider-neutral {@link LlmStreamChunk}s with eager `block_stop`,
 * sealed continuation envelopes, and deduplicated terminal usage emission.
 */
export class CoreEventToLlmChunkAdapter {
  private readonly target: BridgeTargetContext
  private readonly sessionId?: string
  private readonly blocksByItemId = new Map<string, TrackedStreamBlock>()
  private nextBlockIndex = 0
  private hasEmittedMessageStart = false
  private hasEmittedToolUse = false
  private mergedUsage: CoreUsage | undefined
  private finishReasonRaw: string | undefined
  private responseStatusRaw: string | undefined
  private responseId: string | undefined
  private responseModel: string

  constructor(target: BridgeTargetContext, sessionId?: string) {
    this.target = target
    this.sessionId = sessionId
    this.responseModel = target.modelName
  }

  /** Consume a single Core 2 {@link CoreEvent} and return zero or more {@link LlmStreamChunk}s. */
  push(event: CoreEvent): LlmStreamChunk[] {
    const chunks: LlmStreamChunk[] = []
    if (event.usage) {
      this.mergedUsage = mergeUsage(this.mergedUsage, event.usage)
    }
    if (event.response?.usage) {
      this.mergedUsage = mergeUsage(this.mergedUsage, event.response.usage)
    }
    if (event.responseId && !this.responseId) {
      this.responseId = readOptionalString(event.responseId)
    }
    if (event.response?.model) {
      this.responseModel = readOptionalString(event.response.model) ?? this.responseModel
    }

    switch (event.type) {
      case EventType.RESPONSE_STARTED:
        this.ensureMessageStart(chunks)
        break
      case EventType.ITEM_STARTED:
        this.handleItemStarted(event, chunks)
        break
      case EventType.ITEM_DELTA:
        this.handleItemDelta(event, chunks)
        break
      case EventType.ITEM_SNAPSHOT:
        this.handleItemSnapshot(event)
        break
      case EventType.ITEM_FINISHED:
        this.handleItemFinished(event, chunks)
        break
      case EventType.RESPONSE_FINISHED:
        this.handleResponseFinished(event)
        break
      case EventType.OPERATION_FAILED:
        this.responseStatusRaw = FAILED_RESPONSE_STATUS
        break
      default:
        break
    }
    return chunks
  }

  /** Close any open blocks, emit the single reconciled `usage` chunk, and terminate with `message_stop`. */
  finish(): LlmStreamChunk[] {
    const chunks: LlmStreamChunk[] = []
    this.ensureMessageStart(chunks)
    for (const block of this.blocksByItemId.values()) {
      this.closeBlock(block, chunks)
    }
    if (this.mergedUsage) {
      chunks.push({
        type: 'usage',
        usage: mapCoreUsageToTokenBuckets(this.mergedUsage),
      })
    }
    chunks.push({
      type: 'message_stop',
      finishReason: resolveFinishReason(
        this.finishReasonRaw,
        this.responseStatusRaw,
        this.hasEmittedToolUse,
      ),
    })
    return chunks
  }

  private ensureMessageStart(chunks: LlmStreamChunk[]): void {
    if (this.hasEmittedMessageStart) return
    this.hasEmittedMessageStart = true
    chunks.push({
      type: 'message_start',
      model: this.responseModel,
      ...(this.responseId ? { requestId: this.responseId } : {}),
    })
  }

  private resolveItemKey(event: CoreEvent): string | null {
    const rawId = readOptionalString(event.itemId)
    if (rawId) return rawId
    if (event.index !== undefined) return `${INDEX_ITEM_KEY_PREFIX}${String(event.index)}`
    return null
  }

  private handleItemStarted(event: CoreEvent, chunks: LlmStreamChunk[]): void {
    const node = event.item
    const itemKey = this.resolveItemKey(event)
    if (!node || node.kind === NodeKind.MESSAGE || !itemKey) return

    // Responses API emits reasoning summary deltas as nested child text items.
    const parentKey = readOptionalString(event.parentId)
    if (
      node.kind === NodeKind.TEXT &&
      event.collection === REASONING_SUMMARY_COLLECTION &&
      parentKey
    ) {
      const parentBlock = this.blocksByItemId.get(parentKey)
      if (parentBlock && parentBlock.blockType === 'thinking') {
        this.blocksByItemId.set(itemKey, parentBlock)
        return
      }
    }

    if (this.blocksByItemId.has(itemKey)) return
    this.ensureMessageStart(chunks)

    const blockIndex = this.nextBlockIndex
    this.nextBlockIndex += 1

    if (node.kind === NodeKind.TEXT) {
      this.startTextBlock(itemKey, blockIndex, node, chunks)
    } else if (node.kind === NodeKind.REASONING) {
      this.startThinkingBlock(itemKey, blockIndex, node, chunks)
    } else if (node.kind === NodeKind.TOOL_CALL) {
      this.startToolCallBlock(itemKey, blockIndex, node, chunks)
    }
  }

  private startTextBlock(
    itemKey: string,
    blockIndex: number,
    node: CoreNode,
    chunks: LlmStreamChunk[],
  ): void {
    const tracked: TrackedStreamBlock = {
      blockIndex,
      blockType: 'text',
      itemId: itemKey,
      visibleParts: [],
      pendingResources: [],
      isClosed: false,
      hasEmittedToolInput: false,
      hasEmittedContinuation: false,
    }
    this.blocksByItemId.set(itemKey, tracked)
    chunks.push({ type: 'block_start', index: blockIndex, blockType: 'text' })
    const initialText = readOptionalString(node.payload)
    if (initialText) {
      tracked.visibleParts.push(initialText)
      chunks.push({ type: 'text_delta', index: blockIndex, text: initialText })
    }
  }

  private startThinkingBlock(
    itemKey: string,
    blockIndex: number,
    node: CoreNode,
    chunks: LlmStreamChunk[],
  ): void {
    const tracked: TrackedStreamBlock = {
      blockIndex,
      blockType: 'thinking',
      itemId: itemKey,
      visibleParts: [],
      pendingResources: (node.resources ?? []).filter(isContinuationResource),
      isClosed: false,
      hasEmittedToolInput: false,
      hasEmittedContinuation: false,
      source: node.source,
      native: node.native,
      reasoningForm: node.reasoningForm,
    }
    this.blocksByItemId.set(itemKey, tracked)
    const hasEncryptedResource = tracked.pendingResources.some(
      (resource) => resource.kind === RESOURCE_KIND_ENCRYPTED,
    )
    const redactedToken = hasEncryptedResource
      ? this.sealBlockContinuationIfPresent(tracked)
      : undefined
    chunks.push({
      type: 'block_start',
      index: blockIndex,
      blockType: 'thinking',
      ...(redactedToken ? { redactedData: redactedToken } : {}),
    })
    if (redactedToken) {
      tracked.hasEmittedContinuation = true
    }
    const initialThinking = readOptionalString(node.payload)
    if (initialThinking) {
      tracked.visibleParts.push(initialThinking)
      chunks.push({ type: 'thinking_delta', index: blockIndex, thinking: initialThinking })
    }
  }

  private startToolCallBlock(
    itemKey: string,
    blockIndex: number,
    node: CoreNode,
    chunks: LlmStreamChunk[],
  ): void {
    const toolName = readOptionalString(node.name) ?? ''
    const toolUseId =
      readOptionalString(node.callId) ?? `${FALLBACK_CALL_ID_PREFIX}${String(blockIndex)}`
    const initialInputRaw = isPresentValue(node.input?.value) ? node.input.value.raw : undefined
    const continuationResources = (node.resources ?? []).filter(isContinuationResource)
    const continuationToken =
      continuationResources.length > 0
        ? this.sealToolCallContinuation({
            itemId: itemKey,
            blockIndex,
            toolUseId,
            toolName,
            inputRaw: initialInputRaw ?? EMPTY_JSON_OBJECT,
            resources: continuationResources,
            source: node.source,
            native: node.native,
          })
        : undefined

    const tracked: TrackedStreamBlock = {
      blockIndex,
      blockType: 'tool_use',
      itemId: itemKey,
      toolUseId,
      toolName,
      visibleParts: initialInputRaw ? [initialInputRaw] : [],
      pendingResources: continuationResources,
      isClosed: false,
      hasEmittedToolInput: initialInputRaw !== undefined,
      hasEmittedContinuation: continuationToken !== undefined,
      source: node.source,
      native: node.native,
    }
    this.blocksByItemId.set(itemKey, tracked)
    this.hasEmittedToolUse = true
    chunks.push({
      type: 'block_start',
      index: blockIndex,
      blockType: 'tool_use',
      toolUseId,
      toolName,
      ...(continuationToken ? { continuationToken } : {}),
    })
    if (initialInputRaw !== undefined) {
      chunks.push({ type: 'tool_input_delta', index: blockIndex, partialJson: initialInputRaw })
    }
  }

  private handleItemDelta(event: CoreEvent, chunks: LlmStreamChunk[]): void {
    const itemKey = this.resolveItemKey(event)
    const block = itemKey ? this.blocksByItemId.get(itemKey) : undefined
    const deltaText = readOptionalString(event.delta)
    if (!block || block.isClosed || deltaText === undefined) return

    block.visibleParts.push(deltaText)
    if (block.blockType === 'text') {
      chunks.push({ type: 'text_delta', index: block.blockIndex, text: deltaText })
    } else if (block.blockType === 'thinking') {
      chunks.push({ type: 'thinking_delta', index: block.blockIndex, thinking: deltaText })
    } else {
      block.hasEmittedToolInput = true
      chunks.push({ type: 'tool_input_delta', index: block.blockIndex, partialJson: deltaText })
    }
  }

  private handleItemSnapshot(event: CoreEvent): void {
    const node = event.item
    const itemKey = this.resolveItemKey(event)
    const block = itemKey ? this.blocksByItemId.get(itemKey) : undefined
    if (!node || !block) return
    this.absorbItemResources(block, node)
  }

  private handleItemFinished(event: CoreEvent, chunks: LlmStreamChunk[]): void {
    const itemKey = this.resolveItemKey(event)
    const block = itemKey ? this.blocksByItemId.get(itemKey) : undefined
    // Ignore already-closed blocks or nested reasoning summary children (which alias the parent block).
    if (!block || block.isClosed || block.itemId !== itemKey) return

    if (event.item) {
      this.absorbItemResources(block, event.item)
      if (
        block.blockType === 'tool_use' &&
        !block.hasEmittedToolInput &&
        isPresentValue(event.item.input?.value)
      ) {
        const inputRaw = event.item.input.value.raw
        block.visibleParts.push(inputRaw)
        block.hasEmittedToolInput = true
        chunks.push({ type: 'tool_input_delta', index: block.blockIndex, partialJson: inputRaw })
      }
    }
    this.closeBlock(block, chunks)
  }

  private handleResponseFinished(event: CoreEvent): void {
    const attributes = event.response?.attributes
    const attributeFinishReason = attributes
      ? readOptionalString(attributes.finishReason)
      : undefined
    if (attributeFinishReason) {
      this.finishReasonRaw = attributeFinishReason
    }
    const status = readOptionalString(event.response?.status)
    if (status) {
      this.responseStatusRaw = status
    }
  }

  private absorbItemResources(block: TrackedStreamBlock, node: CoreNode): void {
    if (node.resources) {
      for (const resource of node.resources) {
        if (isContinuationResource(resource)) {
          block.pendingResources.push(resource)
        }
      }
    }
    if (node.source) block.source = node.source
    if (node.native) block.native = node.native
    if (node.reasoningForm) block.reasoningForm = node.reasoningForm
  }

  private closeBlock(block: TrackedStreamBlock, chunks: LlmStreamChunk[]): void {
    if (block.isClosed) return
    if (block.blockType === 'thinking' && !block.hasEmittedContinuation) {
      const sealedToken = this.sealBlockContinuationIfPresent(block)
      if (sealedToken) {
        block.hasEmittedContinuation = true
        chunks.push({
          type: 'thinking_signature_delta',
          index: block.blockIndex,
          signature: sealedToken,
        })
      }
    }
    block.isClosed = true
    chunks.push({ type: 'block_stop', index: block.blockIndex })
  }

  private sealBlockContinuationIfPresent(block: TrackedStreamBlock): string | undefined {
    if (block.pendingResources.length === 0) return undefined
    const joinedText = block.visibleParts.join('')
    const node: CoreNode = {
      kind: NodeKind.REASONING,
      ...(joinedText.length > 0 ? { payload: encodeStringValue(joinedText) } : {}),
      ...(block.reasoningForm ? { reasoningForm: block.reasoningForm } : {}),
      resources: block.pendingResources,
      ...(block.source ? { source: block.source } : {}),
      ...(block.native ? { native: block.native } : {}),
    }
    return sealContinuationToken(
      node,
      this.target,
      this.responseId ?? block.itemId,
      block.blockIndex,
      this.sessionId,
    )
  }

  private sealToolCallContinuation(params: {
    readonly itemId: string
    readonly blockIndex: number
    readonly toolUseId: string
    readonly toolName: string
    readonly inputRaw: string
    readonly resources: CoreResource[]
    readonly source?: CoreNode['source']
    readonly native?: CoreNode['native']
  }): string | undefined {
    const node: CoreNode = {
      kind: NodeKind.TOOL_CALL,
      callId: encodeStringValue(params.toolUseId),
      name: encodeStringValue(params.toolName),
      input: {
        kind: ToolInputKind.JSON,
        value: parseRawJsonValue(params.inputRaw),
      },
      resources: params.resources,
      ...(params.source ? { source: params.source } : {}),
      ...(params.native ? { native: params.native } : {}),
    }
    return sealContinuationToken(
      node,
      this.target,
      this.responseId ?? params.itemId,
      params.blockIndex,
      this.sessionId,
    )
  }
}

function flattenResponseNodes(nodes: readonly CoreNode[]): CoreNode[] {
  const flattened: CoreNode[] = []
  for (const node of nodes) {
    if (node.kind === NodeKind.MESSAGE && node.children) {
      flattened.push(...node.children)
    } else {
      flattened.push(node)
    }
  }
  return flattened
}

function appendResponseNodeChunks(
  node: CoreNode,
  blockIndex: number,
  requestId: string | undefined,
  target: BridgeTargetContext,
  sessionId: string | undefined,
  chunks: LlmStreamChunk[],
): { readonly isBlockEmitted: boolean; readonly isToolUse: boolean } {
  if (node.kind === NodeKind.TEXT) {
    const text = readOptionalString(node.payload) ?? ''
    chunks.push({ type: 'block_start', index: blockIndex, blockType: 'text' })
    if (text.length > 0) {
      chunks.push({ type: 'text_delta', index: blockIndex, text })
    }
    chunks.push({ type: 'block_stop', index: blockIndex })
    return { isBlockEmitted: true, isToolUse: false }
  }

  const parentId = requestId ?? `${RESPONSE_PARENT_ID_PREFIX}${String(blockIndex)}`
  if (node.kind === NodeKind.REASONING) {
    const thinking = readOptionalString(node.payload) ?? ''
    const token = sealContinuationToken(node, target, parentId, blockIndex, sessionId)
    chunks.push({ type: 'block_start', index: blockIndex, blockType: 'thinking' })
    if (thinking.length > 0) {
      chunks.push({ type: 'thinking_delta', index: blockIndex, thinking })
    }
    if (token) {
      chunks.push({ type: 'thinking_signature_delta', index: blockIndex, signature: token })
    }
    chunks.push({ type: 'block_stop', index: blockIndex })
    return { isBlockEmitted: true, isToolUse: false }
  }

  if (node.kind === NodeKind.TOOL_CALL) {
    const toolUseId =
      readOptionalString(node.callId) ?? `${FALLBACK_CALL_ID_PREFIX}${String(blockIndex)}`
    const toolName = readOptionalString(node.name) ?? ''
    const token = sealContinuationToken(node, target, parentId, blockIndex, sessionId)
    const rawInput = isPresentValue(node.input?.value) ? node.input.value.raw : EMPTY_JSON_OBJECT
    chunks.push({
      type: 'block_start',
      index: blockIndex,
      blockType: 'tool_use',
      toolUseId,
      toolName,
      ...(token ? { continuationToken: token } : {}),
    })
    chunks.push({ type: 'tool_input_delta', index: blockIndex, partialJson: rawInput })
    chunks.push({ type: 'block_stop', index: blockIndex })
    return { isBlockEmitted: true, isToolUse: true }
  }

  return { isBlockEmitted: false, isToolUse: false }
}

/**
 * Emit deterministic {@link LlmStreamChunk} frames from a non-streaming Core 2 {@link CoreResponse}
 * (used when a custom protocol declares only `http_json` without SSE/NDJSON streaming).
 */
export function emitChunksFromCoreResponse(
  response: CoreResponse,
  target: BridgeTargetContext,
  sessionId?: string,
): LlmStreamChunk[] {
  const chunks: LlmStreamChunk[] = []
  const model = readOptionalString(response.model) ?? target.modelName
  const requestId = readOptionalString(response.id)
  chunks.push({
    type: 'message_start',
    model,
    ...(requestId ? { requestId } : {}),
  })

  let blockIndex = 0
  let hasToolUse = false
  for (const node of flattenResponseNodes(response.content)) {
    const outcome = appendResponseNodeChunks(node, blockIndex, requestId, target, sessionId, chunks)
    if (outcome.isBlockEmitted) {
      blockIndex += 1
    }
    if (outcome.isToolUse) {
      hasToolUse = true
    }
  }

  if (response.usage) {
    chunks.push({ type: 'usage', usage: mapCoreUsageToTokenBuckets(response.usage) })
  }
  const attributeFinishReason = response.attributes
    ? readOptionalString(response.attributes.finishReason)
    : undefined
  chunks.push({
    type: 'message_stop',
    finishReason: resolveFinishReason(
      attributeFinishReason,
      readOptionalString(response.status),
      hasToolUse,
    ),
  })
  return chunks
}
