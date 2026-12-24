/**
 * Zod v4 configuration schema, normalization helpers, and Chinese WebUI metadata
 * for `@elysia-ai/plugin-llm` (unified multi-source LLM gateway).
 */

import { isPlainRecord } from '@elysia-ai/kernel'
import {
  BUILTIN_PROTOCOL_IDS,
  normalizeProtocolIdentifier,
  ProtocolRegistry,
  registerInlineCustomProtocol,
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
const MAX_NOTE_LENGTH = 200
const MODEL_PATH_PARAM_KEY = 'model'
const MODEL_PATH_PARAM_TOKEN = `{${MODEL_PATH_PARAM_KEY}}`
const SOURCES_KEY = 'sources'
const CUSTOM_PROTOCOLS_KEY = 'customProtocols'

const LEGACY_SOURCE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'sourceId',
  'displayName',
  'enabled',
  'baseUrl',
  'protocols',
  'protocolStrategy',
  'apiKey',
  'apiKeys',
  'keyStrategy',
  'models',
  'fetchEndpoints',
  'defaultMaxOutputTokens',
  'requestTimeoutMs',
  'streamIdleTimeoutMs',
  'canAllowLoopback',
  'canAllowPrivateNetwork',
])

const NonEmptyStringSchema = z.string().min(MIN_NON_EMPTY_LENGTH)
const NonEmptyTrimmedStringSchema = z.string().trim().min(MIN_NON_EMPTY_LENGTH)

/** Reusable validated `http://` or `https://` URL schema. */
export const HttpUrlSchema = z.string().trim().regex(HTTP_URL_PATTERN, HTTP_URL_ERROR_MESSAGE)

/** Reusable normalized protocol identifier schema (`openai-chat` -> `openai-chat-completions`). */
export const ProtocolIdSchema = NonEmptyTrimmedStringSchema.transform(normalizeProtocolIdentifier)

/** Reusable map schema for user-defined API protocol entries. */
export const CustomProtocolsRecordSchema = z.record(
  NonEmptyStringSchema,
  z.record(z.string(), z.unknown()),
)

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

/** Declarative request-body and static header/query overrides. */
export const WireOverrideSchema: z.ZodType<WireOverrideSpec> = z
  .object({
    setBody: z
      .record(NonEmptyStringSchema, z.unknown())
      .optional()
      .meta({ title: '覆盖请求体字段' }),
    removeBody: z.array(NonEmptyStringSchema).optional().meta({ title: '删除请求体字段' }),
    transformExpr: z.unknown().optional().meta({ title: '高级请求体变换' }),
    headers: z.record(NonEmptyStringSchema, z.string()).optional().meta({ title: '附加请求头' }),
    query: z.record(NonEmptyStringSchema, z.string()).optional().meta({ title: '附加查询参数' }),
    allowUnmodeledWireFields: z.boolean().optional().meta({ title: '允许发送协议未定义的字段' }),
  })
  .strict()

/** Per-protocol endpoint declaration inside {@link LlmSourceItemConfig.protocols}. */
export const LlmSourceProtocolConfigSchema = z
  .object({
    protocolId: ProtocolIdSchema.meta({ title: '协议标识' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
    baseUrl: HttpUrlSchema.optional().meta({ title: '协议专属地址（可选）' }),
    wireOverrides: WireOverrideSchema.optional().meta({ title: '请求微调' }),
  })
  .strict()

/** Validated per-protocol endpoint configuration. */
export type LlmSourceProtocolConfig = z.infer<typeof LlmSourceProtocolConfigSchema>

/** Single API key entry supporting protocol scoping and dynamic secret references. */
export const LlmSourceApiKeyEntrySchema = z
  .object({
    key: NonEmptyTrimmedStringSchema.meta({
      title: 'API 密钥',
      secret: true,
      secretKeyHint: 'llm_api_key',
    }),
    note: z.string().trim().optional().meta({ title: '备注' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
    protocols: z.array(ProtocolIdSchema).optional().meta({ title: '适用协议（留空表示全部）' }),
  })
  .strict()

/** Validated multi-key entry. */
export type LlmSourceApiKeyEntry = z.infer<typeof LlmSourceApiKeyEntrySchema>

/** Detailed model definition with optional protocol affinity, capability hints, and overrides. */
export const LlmSourceModelObjectSchema = z
  .object({
    id: NonEmptyTrimmedStringSchema.meta({ title: '模型标识' }),
    displayName: NonEmptyTrimmedStringSchema.optional().meta({ title: '显示名称' }),
    protocolId: ProtocolIdSchema.optional().meta({ title: '原生协议标识' }),
    contextWindow: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .optional()
      .meta({ title: '上下文窗口大小' }),
    maxOutputTokens: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .optional()
      .meta({ title: '最大输出长度' }),
    supportsVision: z.boolean().optional().meta({ title: '支持视觉理解' }),
    supportsTools: z.boolean().optional().meta({ title: '支持工具调用' }),
    supportsThinking: z.boolean().optional().meta({ title: '支持深度思考' }),
    supportsPromptCache: z.boolean().optional().meta({ title: '支持提示词缓存' }),
    wireOverrides: WireOverrideSchema.optional().meta({ title: '模型级请求微调' }),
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
    protocolId: ProtocolIdSchema.meta({ title: '协议标识' }),
    url: HttpUrlSchema.meta({ title: '模型列表地址' }),
    note: z.string().trim().max(MAX_NOTE_LENGTH).optional().meta({ title: '备注' }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
  })
  .strict()

/** Validated model-discovery endpoint declaration. */
export type LlmSourceFetchEndpoint = z.infer<typeof LlmSourceFetchEndpointSchema>

/** Zod v4 configuration schema for a single model source entry in `sources[]`. */
export const LlmSourceItemConfigSchema = z
  .object({
    sourceId: z
      .string()
      .trim()
      .regex(SOURCE_ID_PATTERN, '模型源标识仅允许小写字母、数字、点、下划线与连字符')
      .default(DEFAULT_SOURCE_ID)
      .meta({
        title: '模型源标识',
        description: '用于区分不同渠道，模型完整标识为 <模型源标识>/<模型名>',
      }),
    displayName: NonEmptyTrimmedStringSchema.default(DEFAULT_SOURCE_DISPLAY_NAME).meta({
      title: '显示名称',
    }),
    enabled: z.boolean().default(true).meta({ title: '启用' }),
    baseUrl: HttpUrlSchema.default(DEFAULT_SOURCE_BASE_URL).meta({
      title: '接口地址',
      description: '以 "/" 结尾时按完整地址请求，不再自动追加协议路径',
    }),
    protocols: z
      .array(LlmSourceProtocolConfigSchema)
      .min(MIN_COLLECTION_SIZE, '至少需要配置一个启用协议')
      .prefault([{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true }])
      .meta({
        title: '启用协议列表',
        description: '支持为同一渠道配置多个协议与故障切换',
      }),
    protocolStrategy: z
      .enum([ProtocolStrategy.PRIORITY, ProtocolStrategy.NATIVE_FIRST])
      .default(ProtocolStrategy.PRIORITY)
      .meta({ title: '协议选择策略' }),
    apiKey: NonEmptyTrimmedStringSchema.optional().meta({
      title: 'API 密钥',
      description: `支持 \${secret:...} 或 \${env:...} 引用；本地服务可留空`,
      secret: true,
      secretKeyHint: 'llm_api_key',
    }),
    apiKeys: z
      .array(LlmSourceApiKeyEntrySchema)
      .prefault([])
      .meta({ title: '多密钥池', description: '支持多条密钥轮询调度与按协议隔离' }),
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
      .meta({ title: '自定义模型拉取地址' }),
    defaultMaxOutputTokens: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .default(DEFAULT_MAX_OUTPUT_TOKENS)
      .meta({ title: '默认最大输出长度' }),
    requestTimeoutMs: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_TIMEOUT_MS)
      .default(DEFAULT_REQUEST_TIMEOUT_MS)
      .meta({ title: '请求超时（毫秒）' }),
    streamIdleTimeoutMs: z
      .number()
      .int()
      .min(MIN_POSITIVE_INT)
      .max(MAX_TIMEOUT_MS)
      .default(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
      .meta({ title: '流式空闲超时（毫秒）' }),
    canAllowLoopback: z.boolean().default(true).meta({ title: '允许访问本机地址' }),
    canAllowPrivateNetwork: z.boolean().default(false).meta({ title: '允许访问局域网地址' }),
  })
  .strict()

/** Validated configuration object for a single model source. */
export type LlmSourceItemConfig = z.infer<typeof LlmSourceItemConfigSchema>

/**
 * Normalize legacy single-source `@elysia-ai/plugin-llm` config objects and empty `{}`
 * configs into the multi-source `{ sources, customProtocols }` gateway structure.
 */
export function normalizeLegacyLlmConfig(raw: unknown): unknown {
  if (raw === undefined) {
    return { [SOURCES_KEY]: [], [CUSTOM_PROTOCOLS_KEY]: {} }
  }
  if (!isPlainRecord(raw) || Object.hasOwn(raw, SOURCES_KEY)) {
    return raw
  }

  const keys = Object.keys(raw)
  if (keys.length === 0) {
    return { [SOURCES_KEY]: [], [CUSTOM_PROTOCOLS_KEY]: {} }
  }

  if (keys.some((key) => LEGACY_SOURCE_CONFIG_KEYS.has(key))) {
    const { [CUSTOM_PROTOCOLS_KEY]: customProtocols, ...legacySource } = raw
    return {
      [SOURCES_KEY]: [legacySource],
      ...(customProtocols !== undefined ? { [CUSTOM_PROTOCOLS_KEY]: customProtocols } : {}),
    }
  }

  if (keys.length === 1 && keys[0] === CUSTOM_PROTOCOLS_KEY) {
    return {
      [SOURCES_KEY]: [],
      [CUSTOM_PROTOCOLS_KEY]: raw[CUSTOM_PROTOCOLS_KEY],
    }
  }

  return raw
}

const LlmGatewayConfigObjectSchema = z
  .object({
    sources: z.array(LlmSourceItemConfigSchema).prefault([]).meta({
      title: '模型源列表',
      description: '统一管理已接入的大模型渠道及其可用模型',
    }),
    customProtocols: CustomProtocolsRecordSchema.prefault({}).meta({
      title: '自定义协议库',
      description: '保存经过校验的自定义 API 协议，供模型源选用',
    }),
  })
  .strict()
  .superRefine((gateway, refinementCtx) => {
    const seenSourceIds = new Set<string>()
    for (const [index, source] of gateway.sources.entries()) {
      if (seenSourceIds.has(source.sourceId)) {
        refinementCtx.addIssue({
          code: 'custom',
          path: [SOURCES_KEY, index, 'sourceId'],
          message: `模型源标识「${source.sourceId}」重复`,
        })
        continue
      }
      seenSourceIds.add(source.sourceId)
    }
  })

/** Authoritative Zod v4 gateway configuration schema for `@elysia-ai/plugin-llm`. */
export const LlmGatewayConfigSchema = z.preprocess(
  normalizeLegacyLlmConfig,
  LlmGatewayConfigObjectSchema,
)

/** Validated gateway configuration object for `@elysia-ai/plugin-llm`. */
export type LlmGatewayConfig = z.infer<typeof LlmGatewayConfigSchema>

/**
 * Instantiate a {@link ProtocolRegistry} preloaded with all configured custom protocol definitions.
 */
export function createProtocolRegistry(
  customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ProtocolRegistry {
  const registry = new ProtocolRegistry()
  if (!customProtocols) return registry
  for (const [entryKey, rawEntry] of Object.entries(customProtocols)) {
    registerInlineCustomProtocol(registry, rawEntry, entryKey)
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
  return { ...base, ...override }
}

/**
 * Merge optional protocol-level and model-level {@link WireOverrideSpec} objects.
 * Model-level entries override protocol-level keys when both are present.
 */
export function mergeWireOverrideSpecs(
  protocolOverrides?: WireOverrideSpec,
  modelOverrides?: WireOverrideSpec,
): WireOverrideSpec | undefined {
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
