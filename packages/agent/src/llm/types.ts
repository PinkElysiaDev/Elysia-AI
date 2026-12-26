import type { Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'

const MIN_NON_EMPTY_STRING_LENGTH = 1
const MIN_NON_NEGATIVE_TOKENS = 0

/**
 * Cordis waterfall event name wrapping all outbound LLM streaming calls.
 */
export const LLM_STREAM_EVENT = 'llm/stream' as const

/**
 * Authoritative error codes emitted by the `@elysia-ai/agent` LLM gateway layer.
 */
export const LlmErrorCode = {
  /** Upstream provider returned 5xx, dropped the stream, or no provider is available. */
  UPSTREAM_ERROR: 'AGENT_LLM_UPSTREAM_ERROR',
  /** Upstream provider returned HTTP 429 rate limit with optional `Retry-After` guidance. */
  RATE_LIMITED: 'AGENT_LLM_RATE_LIMITED',
  /** Request exceeded the target model's context window (triggers Reactive Compact). */
  CONTEXT_OVERFLOW: 'AGENT_LLM_CONTEXT_OVERFLOW',
  /** Model identifier does not follow the `<providerId>/<modelName>` convention. */
  INVALID_MODEL_ID: 'AGENT_LLM_INVALID_MODEL_ID',
  /** A provider with the same `id` is already registered on `ctx.llm`. */
  DUPLICATE_PROVIDER: 'AGENT_LLM_DUPLICATE_PROVIDER',
  /** Streaming request was canceled via `AbortSignal` or provider unload. */
  ABORTED: 'AGENT_LLM_ABORTED',
  /** Provider emitted malformed JSON in a `tool_use` input delta stream. */
  INVALID_TOOL_JSON: 'AGENT_LLM_INVALID_TOOL_JSON',
} as const

/** Union of all valid {@link LlmErrorCode} string values. */
export type LlmErrorCode = (typeof LlmErrorCode)[keyof typeof LlmErrorCode]

/**
 * Supported multimodal and tool-calling block discriminants in provider-neutral LLM messages.
 */
export const ContentBlockType = {
  TEXT: 'text',
  THINKING: 'thinking',
  IMAGE: 'image',
  FILE: 'file',
  TOOL_USE: 'tool_use',
  TOOL_RESULT: 'tool_result',
} as const

/** Union of all valid {@link ContentBlockType} discriminant strings. */
export type ContentBlockType = (typeof ContentBlockType)[keyof typeof ContentBlockType]

/** Plain UTF-8 text content block. */
export interface TextContentBlock {
  readonly type: 'text'
  readonly text: string
}

/** Model reasoning / chain-of-thought block with optional vendor signature or redacted payload. */
export interface ThinkingContentBlock {
  readonly type: 'thinking'
  readonly thinking: string
  readonly signature?: string
  readonly redactedData?: string
}

/** Image block referencing either a URL or inline base64 payload. */
export interface ImageContentBlock {
  readonly type: 'image'
  readonly mimeType: string
  readonly url?: string
  readonly dataBase64?: string
}

/** File attachment block pointing to an opaque file reference, optional inline text, or inline base64 payload. */
export interface FileContentBlock {
  readonly type: 'file'
  readonly mimeType: string
  readonly name: string
  readonly ref: string
  /** Optional decoded UTF-8 text payload injected inline for text-based attachments. */
  readonly textContent?: string
  /** Optional raw base64 payload for binary document attachments (such as PDF). */
  readonly dataBase64?: string
}

/** Structured tool invocation emitted by the model. */
export interface ToolUseContentBlock {
  readonly type: 'tool_use'
  readonly id: string
  readonly name: string
  readonly input: Readonly<Record<string, unknown>>
  /** Opaque sealed continuation envelope attached to this tool call (e.g. Gemini `thoughtSignature`). */
  readonly continuationToken?: string
}

/** Tool execution outcome returned to the model for a prior `tool_use` block. */
export interface ToolResultContentBlock {
  readonly type: 'tool_result'
  readonly toolUseId: string
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
}

/**
 * Provider-neutral content block vocabulary shared across `ctx.llm`, `agent_events`,
 * and `deriveMessages`.
 */
export type ContentBlock =
  | TextContentBlock
  | ThinkingContentBlock
  | ImageContentBlock
  | FileContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock

/**
 * Permitted roles for provider-neutral {@link LlmMessage} items.
 */
export const LlmMessageRole = {
  SYSTEM: 'system',
  USER: 'user',
  ASSISTANT: 'assistant',
} as const

/** Union of all valid {@link LlmMessageRole} values. */
export type LlmMessageRole = (typeof LlmMessageRole)[keyof typeof LlmMessageRole]

/**
 * Provider-neutral conversation message composed of ordered {@link ContentBlock} entries.
 */
export interface LlmMessage {
  readonly role: LlmMessageRole
  readonly content: readonly ContentBlock[]
}

/**
 * Mutually exclusive token usage buckets preventing cross-vendor double counting.
 *
 * - `uncachedInput`: newly processed input tokens excluding `cacheRead` and `cacheWrite`
 * - `cacheRead`: prompt-cache hit input tokens
 * - `cacheWrite`: prompt-cache creation input tokens
 * - `output`: standard completion output tokens excluding separately billed `reasoning`
 * - `reasoning`: reasoning/thinking output tokens reported separately from `output`
 */
export interface TokenUsageBuckets {
  readonly uncachedInput: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

/** Alias preserving the doc 431 `TokenUsageBreakdown` type name. */
export type TokenUsageBreakdown = TokenUsageBuckets

/** Frozen zero-initialized {@link TokenUsageBuckets} baseline. */
export const EMPTY_TOKEN_USAGE_BUCKETS: TokenUsageBuckets = Object.freeze({
  uncachedInput: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
})

/**
 * Standardized stream completion reasons normalized across LLM providers.
 */
export const FinishReason = {
  STOP: 'stop',
  TOOL_USE: 'tool_use',
  LENGTH: 'length',
  CONTENT_FILTER: 'content_filter',
  ERROR: 'error',
} as const

/** Union of all valid {@link FinishReason} values. */
export type FinishReason = (typeof FinishReason)[keyof typeof FinishReason]

/**
 * Supported reasoning effort hints forwarded to providers that expose thinking budgets.
 */
export const LlmReasoningEffort = {
  OFF: 'off',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
} as const

/** Union of all valid {@link LlmReasoningEffort} values. */
export type LlmReasoningEffort = (typeof LlmReasoningEffort)[keyof typeof LlmReasoningEffort]

/**
 * Block-structured streaming event emitted by {@link LlmProvider.stream}.
 */
export type LlmStreamChunk =
  | { readonly type: 'message_start'; readonly model: string; readonly requestId?: string }
  | {
      readonly type: 'block_start'
      readonly index: number
      readonly blockType: 'text' | 'thinking' | 'tool_use'
      readonly toolUseId?: string
      readonly toolName?: string
      readonly redactedData?: string
      readonly continuationToken?: string
    }
  | { readonly type: 'text_delta'; readonly index: number; readonly text: string }
  | { readonly type: 'thinking_delta'; readonly index: number; readonly thinking: string }
  | {
      readonly type: 'thinking_signature_delta'
      readonly index: number
      readonly signature: string
    }
  | { readonly type: 'tool_input_delta'; readonly index: number; readonly partialJson: string }
  | { readonly type: 'block_stop'; readonly index: number }
  | { readonly type: 'usage'; readonly usage: TokenUsageBuckets }
  | { readonly type: 'message_stop'; readonly finishReason: FinishReason }

/**
 * JSON-Schema tool specification projected to LLM providers.
 */
export interface LlmToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/**
 * Optional correlation metadata attached to an {@link LlmStreamRequest} for structured logging.
 *
 * Must never carry API keys, authorization headers, or other secret material.
 */
export interface LlmRequestMetadata {
  readonly sessionId?: string
  readonly turnId?: string
  readonly stepId?: string
}

/**
 * Provider-neutral streaming inference request accepted by `ctx.llm.stream()` and `llm/stream`.
 */
export interface LlmStreamRequest {
  /** Canonical `<providerId>/<modelName>` model identifier. */
  readonly modelId: string
  /** Ordered system prompt blocks assembled by `PromptComposer`. */
  readonly system: readonly string[]
  /** Model-visible conversation history projected by `deriveMessages`. */
  readonly messages: readonly LlmMessage[]
  /** Optional tool definitions exposed for this inference step. */
  readonly tools?: readonly LlmToolDefinition[]
  /** Optional upper bound on generated output tokens. */
  readonly maxOutputTokens?: number
  /** Optional sampling temperature. */
  readonly temperature?: number
  /** Optional reasoning effort level for thinking-capable models. */
  readonly reasoningEffort?: LlmReasoningEffort
  /** Optional ordered fallback model identifiers tried when the primary model fails. */
  readonly fallbackModels?: readonly string[]
  /** Cancellation signal propagated from the owning TurnMachine or caller. */
  readonly signal: AbortSignal
  /** Optional non-secret correlation identifiers for observability. */
  readonly metadata?: Readonly<LlmRequestMetadata>
}

/**
 * Capability matrix advertised by an {@link LlmModelInfo} entry.
 */
export interface LlmModelCapabilities {
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly supportsVision: boolean
  readonly supportsTools: boolean
  readonly supportsThinking: boolean
  readonly supportsPromptCache: boolean
}

/**
 * Descriptive metadata for a model exposed by a registered {@link LlmProvider}.
 */
export interface LlmModelInfo {
  /** Canonical identifier formatted as `<providerId>/<modelName>`. */
  readonly id: string
  readonly providerId: string
  readonly displayName: string
  readonly capabilities: LlmModelCapabilities
  /** Optional display name of the owning model source. */
  readonly sourceDisplayName?: string
  /** Optional effective wire protocol identifier used when requesting this model. */
  readonly protocolId?: string
}

/**
 * Minimal adapter interface required to integrate any LLM vendor into `ctx.llm`.
 */
export interface LlmProvider {
  readonly id: string
  readonly displayName: string
  listModels(): readonly LlmModelInfo[]
  stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk>
}

/**
 * Aggregated non-streaming response returned by {@link LlmServiceApi.complete}.
 */
export interface LlmCompleteResult {
  readonly content: readonly ContentBlock[]
  readonly finishReason: FinishReason
  readonly usage: TokenUsageBuckets
}

/**
 * Public service contract exposed on `ctx.llm`.
 */
export interface LlmServiceApi {
  /** Register an {@link LlmProvider}, automatically unbinding it on disposal or fiber unload. */
  registerProvider(provider: LlmProvider): Disposable
  /** List all models across currently registered providers. */
  listModels(): readonly LlmModelInfo[]
  /** Look up capability metadata for a canonical `<providerId>/<modelName>` identifier. */
  getModelInfo(modelId: string): LlmModelInfo | undefined
  /** Dispatch a streaming inference call through `llm/stream`, retry, and fallback pipelines. */
  stream(req: LlmStreamRequest): Promise<AsyncIterable<LlmStreamChunk>>
  /** Consume `stream()` into a complete aggregated response with accumulated usage buckets. */
  complete(req: LlmStreamRequest): Promise<LlmCompleteResult>
}

const nonEmptyStringSchema = z.string().min(MIN_NON_EMPTY_STRING_LENGTH)
const nonNegativeTokenCountSchema = z.number().int().min(MIN_NON_NEGATIVE_TOKENS)

/**
 * Zod v4 schema validating mutually exclusive {@link TokenUsageBuckets}.
 */
export const TokenUsageBucketsSchema: z.ZodType<TokenUsageBuckets> = z
  .object({
    uncachedInput: nonNegativeTokenCountSchema,
    cacheRead: nonNegativeTokenCountSchema,
    cacheWrite: nonNegativeTokenCountSchema,
    output: nonNegativeTokenCountSchema,
    reasoning: nonNegativeTokenCountSchema,
  })
  .strict()

/**
 * Recursive Zod v4 schema validating provider-neutral {@link ContentBlock} payloads.
 */
export const ContentBlockSchema: z.ZodType<ContentBlock> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal(ContentBlockType.TEXT), text: z.string() }).strict(),
    z
      .object({
        type: z.literal(ContentBlockType.THINKING),
        thinking: z.string(),
        signature: z.string().optional(),
        redactedData: z.string().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal(ContentBlockType.IMAGE),
        mimeType: nonEmptyStringSchema,
        url: z.string().optional(),
        dataBase64: z.string().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal(ContentBlockType.FILE),
        mimeType: nonEmptyStringSchema,
        name: nonEmptyStringSchema,
        ref: nonEmptyStringSchema,
        textContent: z.string().optional(),
        dataBase64: z.string().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal(ContentBlockType.TOOL_USE),
        id: nonEmptyStringSchema,
        name: nonEmptyStringSchema,
        input: z.record(z.string(), z.unknown()),
        continuationToken: nonEmptyStringSchema.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal(ContentBlockType.TOOL_RESULT),
        toolUseId: nonEmptyStringSchema,
        content: z.array(ContentBlockSchema),
        isError: z.boolean(),
      })
      .strict(),
  ]),
)
