/**
 * Zod v4 configuration schema, normalization helpers, and Chinese WebUI metadata
 * for `@elysia-ai/plugin-llm` (protocol-centric multi-key model source).
 */

import {
  BUILTIN_PROTOCOL_IDS,
  normalizeProtocolIdentifier,
  ProtocolRegistry,
  type SimpleCustomProtocolSpec,
  type WireOverrideSpec,
} from '@elysia-ai/protocol-custom'
import { z } from 'zod'

/** Default canonical `sourceId` when omitted. */
export const DEFAULT_SOURCE_ID = 'openai'
/** Default Chinese display name for a newly created model source. */
export const DEFAULT_SOURCE_DISPLAY_NAME = 'OpenAI / 兼容模型源'
/** Default upstream API base URL. */
export const DEFAULT_SOURCE_BASE_URL = 'https://api.openai.com'
/** Default model identifier when omitted. */
export const DEFAULT_MODEL_ID = 'gpt-4.1'
/** Default output token ceiling per generation call. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192
/** Default non-streaming HTTP request timeout in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
/** Default streaming idle timeout in milliseconds. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 600_000
/** Default model context window capability when unspecified. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000

const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const HTTP_URL_PATTERN = /^https?:\/\/.+/i
const HTTP_URL_ERROR_MESSAGE = '必须为合法的 http:// 或 https:// 地址'
const MIN_NON_EMPTY_LENGTH = 1
const MIN_COLLECTION_SIZE = 1
const MIN_POSITIVE_INT = 1
const MAX_TIMEOUT_MS = 3_600_000
const MODEL_PATH_PARAM_KEY = 'model'
const MODEL_PATH_PARAM_TOKEN = `{${MODEL_PATH_PARAM_KEY}}`

const NonEmptyStringSchema = z.string().min(MIN_NON_EMPTY_LENGTH)
const NonEmptyTrimmedStringSchema = z.string().trim().min(MIN_NON_EMPTY_LENGTH)

/** Reusable validated `http://` or `https://` URL schema. */
export const HttpUrlSchema = z.string().trim().regex(HTTP_URL_PATTERN, HTTP_URL_ERROR_MESSAGE)

/** Reusable normalized protocol identifier schema (`openai-chat` -> `openai-chat-completions`). */
export const ProtocolIdSchema = NonEmptyTrimmedStringSchema.transform(normalizeProtocolIdentifier)

/** Reusable map schema for inline custom EAPI v5 packages or `SimpleCustomProtocolSpec` entries. */
export const CustomProtocolsRecordSchema = z.record(
  NonEmptyStringSchema,
  z.record(z.string(), z.unknown()),
)

const LLM_SOURCE_UI_GROUPS = [
  {
    id: 'basic',
    title: '基础接入与协议路由',
    fields: ['sourceId', 'displayName', 'baseUrl', 'protocols', 'protocolStrategy'],
  },
  {
    id: 'auth',
    title: '密钥与多 Key 调度',
    fields: ['apiKey', 'apiKeys', 'keyStrategy'],
  },
  {
    id: 'models',
    title: '模型与自定义协议',
    fields: ['models', 'fetchEndpoints', 'customProtocols'],
  },
  {
    id: 'transport',
    title: '超时与网络边界',
    fields: [
      'defaultMaxOutputTokens',
      'requestTimeoutMs',
      'streamIdleTimeoutMs',
      'canAllowLoopback',
      'canAllowPrivateNetwork',
    ],
  },
]

const LLM_SOURCE_UI_PRESETS = [
  {
    id: 'openai-chat',
    title: 'OpenAI Chat Completions',
    description: '通用 /v1/chat/completions 兼容协议',
    patch: {
      sourceId: 'openai',
      displayName: 'OpenAI Chat',
      baseUrl: 'https://api.openai.com',
      protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true }],
      models: ['gpt-4.1', 'gpt-4.1-mini'],
    },
  },
  {
    id: 'openai-responses',
    title: 'OpenAI Responses',
    description: '原生 /v1/responses（加密推理与状态续传）',
    patch: {
      sourceId: 'openai-responses',
      displayName: 'OpenAI Responses',
      baseUrl: 'https://api.openai.com',
      protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES, enabled: true }],
      models: ['gpt-5', 'gpt-4.1'],
    },
  },
  {
    id: 'anthropic-messages',
    title: 'Anthropic Messages',
    description: '原生 /v1/messages（自动 4 槽提示词缓存断点）',
    patch: {
      sourceId: 'anthropic',
      displayName: 'Anthropic Claude',
      baseUrl: 'https://api.anthropic.com',
      protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES, enabled: true }],
      models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
    },
  },
  {
    id: 'google-gemini',
    title: 'Google Gemini',
    description: '原生 generateContent（thoughtSignature 无损回传）',
    patch: {
      sourceId: 'gemini',
      displayName: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI, enabled: true }],
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    },
  },
  {
    id: 'local-ollama',
    title: '本地 Ollama',
    description: 'http://127.0.0.1:11434 · 免密开箱即用',
    patch: {
      sourceId: 'ollama',
      displayName: 'Ollama (本地)',
      baseUrl: 'http://127.0.0.1:11434',
      protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true }],
      models: ['qwen2.5:14b', 'llama3.1:8b'],
      canAllowLoopback: true,
    },
  },
]

/** Protocol routing priority strategies. */
export const ProtocolStrategy = {
  PRIORITY: 'priority',
  NATIVE_FIRST: 'native-first',
} as const

/** Union of valid {@link ProtocolStrategy} values. */
export type ProtocolStrategy = (typeof ProtocolStrategy)[keyof typeof ProtocolStrategy]

/** Multi-key scheduling strategies isolated per protocol endpoint. */
export const KeyStrategy = {
  PRIORITY: 'priority',
  ROUND_ROBIN: 'round-robin',
  RANDOM: 'random',
} as const

/** Union of valid {@link KeyStrategy} values. */
export type KeyStrategy = (typeof KeyStrategy)[keyof typeof KeyStrategy]

/** Declarative request-body (`ConversionWire`) and static header/query overrides. */
export const WireOverrideSchema: z.ZodType<WireOverrideSpec> = z
  .object({
    setBody: z
      .record(NonEmptyStringSchema, z.unknown())
      .optional()
      .meta({ title: '注入请求体字段 (JSON Pointer)' }),
    removeBody: z
      .array(NonEmptyStringSchema)
      .optional()
      .meta({ title: '移除请求体字段 (JSON Pointer)' }),
    transformExpr: z.unknown().optional().meta({ title: 'DSL 3 请求体变换表达式' }),
    headers: z
      .record(NonEmptyStringSchema, z.string())
      .optional()
      .meta({ title: '附加静态请求头' }),
    query: z
      .record(NonEmptyStringSchema, z.string())
      .optional()
      .meta({ title: '附加静态查询参数' }),
    allowUnmodeledWireFields: z.boolean().optional().meta({ title: '允许未建模厂商扩展字段' }),
  })
  .strict()

/** Per-protocol endpoint declaration inside `LlmSourceConfig.protocols`. */
export const LlmSourceProtocolConfigSchema = z
  .object({
    protocolId: ProtocolIdSchema.meta({ title: '协议 ID' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
    baseUrl: HttpUrlSchema.optional().meta({ title: '协议专属 Base URL（可选）' }),
    wireOverrides: WireOverrideSchema.optional().meta({ title: '请求体与请求头覆写' }),
  })
  .strict()

/** Validated per-protocol endpoint configuration. */
export type LlmSourceProtocolConfig = z.infer<typeof LlmSourceProtocolConfigSchema>

/** Single API key entry supporting protocol scoping and dynamic secret references. */
export const LlmSourceApiKeyEntrySchema = z
  .object({
    key: NonEmptyTrimmedStringSchema.meta({
      title: 'API Key',
      secret: true,
      secretKeyHint: 'llm_api_key',
    }),
    note: z.string().trim().optional().meta({ title: '备注' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
    protocols: z.array(ProtocolIdSchema).optional().meta({ title: '适用协议白名单（空表示全部）' }),
  })
  .strict()

/** Validated multi-key entry. */
export type LlmSourceApiKeyEntry = z.infer<typeof LlmSourceApiKeyEntrySchema>

/** Detailed model definition with optional protocol affinity, capability hints, and overrides. */
export const LlmSourceModelObjectSchema = z
  .object({
    id: NonEmptyTrimmedStringSchema.meta({ title: '模型 ID' }),
    displayName: NonEmptyTrimmedStringSchema.optional().meta({ title: '显示名称' }),
    protocolId: ProtocolIdSchema.optional().meta({ title: '原生协议 ID' }),
    contextWindow: z.number().int().min(MIN_POSITIVE_INT).optional().meta({ title: '上下文窗口' }),
    maxOutputTokens: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .optional()
      .meta({ title: '最大输出 Token' }),
    supportsVision: z.boolean().optional().meta({ title: '支持视觉' }),
    supportsTools: z.boolean().optional().meta({ title: '支持工具调用' }),
    supportsThinking: z.boolean().optional().meta({ title: '支持深度思考' }),
    supportsPromptCache: z.boolean().optional().meta({ title: '支持提示词缓存' }),
    wireOverrides: WireOverrideSchema.optional().meta({ title: '模型级请求覆写' }),
  })
  .strict()

type LlmSourceModelObject = z.infer<typeof LlmSourceModelObjectSchema>

/** Accepted model entry (bare string ID or rich capability object). */
export const LlmSourceModelEntrySchema = z.union([
  NonEmptyTrimmedStringSchema,
  LlmSourceModelObjectSchema,
])

/** Validated model entry union. */
export type LlmSourceModelEntry = z.infer<typeof LlmSourceModelEntrySchema>

/** Normalized model specification consumed internally by `LlmSourceProvider`. */
export interface NormalizedModelSpec {
  readonly id: string
  readonly displayName: string
  readonly protocolId?: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly supportsVision: boolean
  readonly supportsTools: boolean
  readonly supportsThinking: boolean
  readonly supportsPromptCache: boolean
  readonly wireOverrides?: WireOverrideSpec
}

/** Custom model-discovery endpoint configuration. */
export const LlmSourceFetchEndpointSchema = z
  .object({
    id: NonEmptyTrimmedStringSchema.optional().meta({ title: '端点标识' }),
    protocolId: ProtocolIdSchema.meta({ title: '协议 ID' }),
    url: HttpUrlSchema.meta({ title: '模型列表地址' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
  })
  .strict()

/** Validated model-discovery endpoint declaration. */
export type LlmSourceFetchEndpoint = z.infer<typeof LlmSourceFetchEndpointSchema>

/** Full Zod v4 configuration schema for `@elysia-ai/plugin-llm`. */
export const LlmSourceConfigSchema = z
  .object({
    sourceId: z
      .string()
      .trim()
      .regex(SOURCE_ID_PATTERN, '模型源 ID 仅允许小写字母、数字、点、下划线与连字符')
      .default(DEFAULT_SOURCE_ID)
      .meta({ title: '模型源 ID', description: '用于拼接规范模型名 <sourceId>/<model>' }),
    displayName: NonEmptyTrimmedStringSchema.default(DEFAULT_SOURCE_DISPLAY_NAME).meta({
      title: '显示名称',
    }),
    baseUrl: HttpUrlSchema.default(DEFAULT_SOURCE_BASE_URL).meta({
      title: '基础地址 (Base URL)',
      description: '以 "/" 结尾时启用原样地址模式，不再自动拼接协议路径',
    }),
    protocols: z
      .array(LlmSourceProtocolConfigSchema)
      .min(MIN_COLLECTION_SIZE, '至少需要配置一个启用协议')
      .prefault([{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true }])
      .meta({ title: '协议列表', description: '支持多协议容灾与按原生协议优先路由' }),
    protocolStrategy: z
      .enum([ProtocolStrategy.PRIORITY, ProtocolStrategy.NATIVE_FIRST])
      .default(ProtocolStrategy.PRIORITY)
      .meta({ title: '协议调度策略' }),
    apiKey: NonEmptyTrimmedStringSchema.optional().meta({
      title: 'API Key（单密钥）',
      description: `支持 \${secret:...} 或 \${env:...} 引用；本地免密 Ollama 可留空`,
      secret: true,
      secretKeyHint: 'llm_api_key',
    }),
    apiKeys: z
      .array(LlmSourceApiKeyEntrySchema)
      .prefault([])
      .meta({ title: 'API Key 池（多密钥）', description: '支持备注、启停与按协议隔离调度' }),
    keyStrategy: z
      .enum([KeyStrategy.PRIORITY, KeyStrategy.ROUND_ROBIN, KeyStrategy.RANDOM])
      .default(KeyStrategy.PRIORITY)
      .meta({ title: '密钥调度策略' }),
    models: z
      .array(LlmSourceModelEntrySchema)
      .min(MIN_COLLECTION_SIZE, '至少需要配置一个可用模型')
      .prefault([DEFAULT_MODEL_ID])
      .meta({ title: '可用模型列表' }),
    fetchEndpoints: z
      .array(LlmSourceFetchEndpointSchema)
      .prefault([])
      .meta({ title: '自定义模型探测端点' }),
    customProtocols: CustomProtocolsRecordSchema.prefault({}).meta({
      title: '自定义协议包 (custom:<id>)',
      description: '可填入原始 EAPI v5 ProtocolPackage 对象或简洁 SimpleCustomProtocolSpec',
    }),
    defaultMaxOutputTokens: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .default(DEFAULT_MAX_OUTPUT_TOKENS)
      .meta({ title: '默认最大输出 Token' }),
    requestTimeoutMs: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_TIMEOUT_MS)
      .default(DEFAULT_REQUEST_TIMEOUT_MS)
      .meta({ title: '请求超时 (ms)' }),
    streamIdleTimeoutMs: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_TIMEOUT_MS)
      .default(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
      .meta({ title: '流式空闲超时 (ms)' }),
    canAllowLoopback: z
      .boolean()
      .default(true)
      .meta({ title: '允许回环地址 (localhost/127.0.0.1)' }),
    canAllowPrivateNetwork: z.boolean().default(false).meta({ title: '允许私网地址 (RFC1918)' }),
  })
  .strict()
  .meta({
    uiGroups: LLM_SOURCE_UI_GROUPS,
    uiPresets: LLM_SOURCE_UI_PRESETS,
  })

/** Validated configuration object for `@elysia-ai/plugin-llm`. */
export type LlmSourceConfig = z.infer<typeof LlmSourceConfigSchema>

function isRawProtocolPackageObject(entry: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof entry.spec === 'object' &&
    entry.spec !== null &&
    typeof entry.mapping === 'object' &&
    entry.mapping !== null
  )
}

/**
 * Instantiate a {@link ProtocolRegistry} preloaded with all configured inline
 * raw EAPI v5 packages and {@link SimpleCustomProtocolSpec} entries.
 */
export function createProtocolRegistry(
  customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ProtocolRegistry {
  const registry = new ProtocolRegistry()
  if (!customProtocols) return registry
  for (const [entryKey, rawEntry] of Object.entries(customProtocols)) {
    if (isRawProtocolPackageObject(rawEntry)) {
      registry.registerCustomPackageRaw(JSON.stringify(rawEntry))
      continue
    }
    const candidateSpec: SimpleCustomProtocolSpec = {
      ...(rawEntry as unknown as SimpleCustomProtocolSpec),
      id:
        typeof rawEntry.id === 'string' && rawEntry.id.trim().length > 0
          ? rawEntry.id.trim()
          : entryKey,
    }
    registry.registerSimpleCustomSpec(candidateSpec)
  }
  return registry
}

/**
 * Build path-parameter substitutions when an operation path template embeds `{model}`.
 */
export function buildModelPathParameters(
  modelName: string,
  operationPath: string,
): Readonly<Record<string, string>> | undefined {
  if (!operationPath.includes(MODEL_PATH_PARAM_TOKEN)) return undefined
  return { [MODEL_PATH_PARAM_KEY]: modelName }
}

/**
 * Normalize a configured model entry (string ID or object) into a complete
 * {@link NormalizedModelSpec} with sensible capability defaults.
 */
export function normalizeModelSpec(
  entry: LlmSourceModelEntry,
  defaultMaxOutputTokens: number,
): NormalizedModelSpec {
  const spec: Partial<LlmSourceModelObject> & { readonly id: string } =
    typeof entry === 'string' ? { id: entry } : entry
  return Object.freeze({
    id: spec.id,
    displayName: spec.displayName ?? spec.id,
    ...(spec.protocolId !== undefined ? { protocolId: spec.protocolId } : {}),
    contextWindow: spec.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    maxOutputTokens: spec.maxOutputTokens ?? defaultMaxOutputTokens,
    supportsVision: spec.supportsVision ?? true,
    supportsTools: spec.supportsTools ?? true,
    supportsThinking: spec.supportsThinking ?? false,
    supportsPromptCache: spec.supportsPromptCache ?? false,
    ...(spec.wireOverrides !== undefined ? { wireOverrides: spec.wireOverrides } : {}),
  })
}

function mergeOptionalRecord<TValue>(
  base: Readonly<Record<string, TValue>> | undefined,
  override: Readonly<Record<string, TValue>> | undefined,
): Record<string, TValue> | undefined {
  if (!base && !override) return undefined
  return { ...(base ?? {}), ...(override ?? {}) }
}

/**
 * Merge optional protocol-level and model-level {@link WireOverrideSpec} objects.
 * Model-level entries override protocol-level keys when both are present.
 */
export function mergeWireOverrideSpecs(
  protocolOverrides?: WireOverrideSpec,
  modelOverrides?: WireOverrideSpec,
): WireOverrideSpec | undefined {
  if (!protocolOverrides && !modelOverrides) return undefined
  if (!protocolOverrides) return modelOverrides
  if (!modelOverrides) return protocolOverrides
  const setBody = mergeOptionalRecord(protocolOverrides.setBody, modelOverrides.setBody)
  const removeBody =
    protocolOverrides.removeBody || modelOverrides.removeBody
      ? [
          ...new Set([
            ...(protocolOverrides.removeBody ?? []),
            ...(modelOverrides.removeBody ?? []),
          ]),
        ]
      : undefined
  const headers = mergeOptionalRecord(protocolOverrides.headers, modelOverrides.headers)
  const query = mergeOptionalRecord(protocolOverrides.query, modelOverrides.query)
  const transformExpr =
    modelOverrides.transformExpr !== undefined
      ? modelOverrides.transformExpr
      : protocolOverrides.transformExpr
  const allowUnmodeledWireFields =
    modelOverrides.allowUnmodeledWireFields ?? protocolOverrides.allowUnmodeledWireFields
  return {
    ...(setBody ? { setBody } : {}),
    ...(removeBody ? { removeBody } : {}),
    ...(transformExpr !== undefined ? { transformExpr } : {}),
    ...(headers ? { headers } : {}),
    ...(query ? { query } : {}),
    ...(allowUnmodeledWireFields !== undefined ? { allowUnmodeledWireFields } : {}),
  }
}
