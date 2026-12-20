/**
 * Soft-probed WebUI control-plane RPC registrations for `@elysia-ai/plugin-llm`.
 *
 * Uses a minimal structural seam so this L6 plugin has zero dependency on
 * `@elysia-ai/webui`. Guards shared RPC names with a `WeakMap` keyed by the
 * live `webui` host with reference counting across hot reloads.
 */

import { type Context, type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import {
  type BundledPresetParts,
  buildProtocolHttpRequest,
  type CompiledProtocol,
  type CoreRequest,
  combinePresetPackageRaw,
  encodeStringValue,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  type ProtocolOperationSpec,
} from '@elysia-ai/maheshvara'
import { readAnthropicPackageParts } from '@elysia-ai/protocol-anthropic'
import {
  applyWireOverridesToJson,
  BUILTIN_PROTOCOL_IDS,
  type BuiltinProtocolId,
  CUSTOM_PROTOCOL_PREFIX,
  mergeOperationTransportOverrides,
  normalizeUserOriginBaseUrl,
  type ProtocolRegistry,
  type SimpleCustomProtocolSpec,
  serializeSimpleCustomProtocolSpec,
  validateAndVerifyCustomPackage,
  type WireOverrideSpec,
} from '@elysia-ai/protocol-custom'
import { readGeminiPackageParts } from '@elysia-ai/protocol-gemini'
import { readOpenAiChatPackageParts } from '@elysia-ai/protocol-openai'
import { readOpenAiResponsesPackageParts } from '@elysia-ai/protocol-responses'
import { z } from 'zod'
import { resolveGenerationOperation } from './bridge.ts'
import {
  buildModelPathParameters,
  CustomProtocolsRecordSchema,
  createProtocolRegistry,
  DEFAULT_SOURCE_BASE_URL,
  HttpUrlSchema,
  ProtocolIdSchema,
  WireOverrideSchema,
} from './config.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const RPC_NAMESPACE = 'llmSource' as const
const RPC_METHOD_PREVIEW_WIRE = 'previewWire' as const
const RPC_METHOD_VERIFY_CUSTOM_PROTOCOL = 'verifyCustomProtocol' as const
const RPC_METHOD_LIST_BUILTIN_PROTOCOLS = 'listBuiltinProtocols' as const
const RPC_METHOD_GET_BUILTIN_PROTOCOL_PACKAGE = 'getBuiltinProtocolPackage' as const
const RPC_ACCESS_OWNER = 'owner' as const
const RPC_ACCESS_OBSERVER = 'observer' as const
const MIN_NON_EMPTY_LENGTH = 1
const HTTP_STATUS_BAD_REQUEST = 400
const UNKNOWN_BUILTIN_PROTOCOL_ERROR_CODE = 'PLUGIN_LLM_UNKNOWN_BUILTIN_PROTOCOL' as const
const DEFAULT_SAMPLE_PROMPT = 'Hello'
const USER_ROLE = 'user'
const REDACTED_SENTINEL = '[REDACTED]'
const PREVIEW_PLACEHOLDER_CREDENTIAL = '__ELYSIA_PREVIEW_PLACEHOLDER__'
const AUTH_LOCATION_HEADER = 'header'
const AUTH_LOCATION_QUERY = 'query'
const AUTH_LOCATION_NONE = 'none'
const URL_TRAILING_SLASH = '/'
const ROOT_ISSUE_PATH = '/'
const JSON_INDENT_SPACES = 2

const DEFAULT_OPENAI_BASE_URL = DEFAULT_SOURCE_BASE_URL
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'

const DIAGNOSTIC_VERBATIM_URL = '地址以 / 结尾，按完整地址请求'
const DIAGNOSTIC_TRANSFORM_EXPR = '已应用高级请求体变换'
const SET_BODY_STRICT_LABEL = '仅协议定义字段'
const SET_BODY_EXTENDED_LABEL = '允许扩展字段'

interface BuiltinProtocolMetadata {
  readonly protocolId: BuiltinProtocolId
  readonly defaultBaseUrl: string
  readonly readParts: () => BundledPresetParts
}

const BUILTIN_PROTOCOL_METADATA: readonly BuiltinProtocolMetadata[] = [
  {
    protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
    defaultBaseUrl: DEFAULT_OPENAI_BASE_URL,
    readParts: readOpenAiChatPackageParts,
  },
  {
    protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
    defaultBaseUrl: DEFAULT_OPENAI_BASE_URL,
    readParts: readOpenAiResponsesPackageParts,
  },
  {
    protocolId: BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
    defaultBaseUrl: DEFAULT_ANTHROPIC_BASE_URL,
    readParts: readAnthropicPackageParts,
  },
  {
    protocolId: BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI,
    defaultBaseUrl: DEFAULT_GEMINI_BASE_URL,
    readParts: readGeminiPackageParts,
  },
]

const BUILTIN_PROTOCOL_BY_ID: ReadonlyMap<string, BuiltinProtocolMetadata> = new Map(
  BUILTIN_PROTOCOL_METADATA.map((entry) => [entry.protocolId, entry]),
)

/** Structural subset of `ctx.webui` required for RPC registration. */
export interface WebuiRpcHostLike {
  registerRpc<TInput, TOutput>(spec: {
    readonly namespace: string
    readonly method: string
    readonly summary: string
    readonly access?: 'owner' | 'observer' | 'public'
    readonly input: z.ZodType<TInput>
    readonly output: z.ZodType<TOutput>
    readonly handler: (input: TInput) => Promise<TOutput> | TOutput
  }): Disposable
}

/** Input schema for `llmSource/previewWire`. */
export const PreviewWireInputSchema = z
  .object({
    protocolId: ProtocolIdSchema,
    baseUrl: HttpUrlSchema,
    model: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    samplePrompt: z.string().optional(),
    operationName: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
    wireOverrides: WireOverrideSchema.optional(),
    customProtocols: CustomProtocolsRecordSchema.optional(),
  })
  .strict()

/** Validated input payload for `llmSource/previewWire`. */
export type PreviewWireInput = z.infer<typeof PreviewWireInputSchema>

/** Output schema for `llmSource/previewWire`. */
export const PreviewWireOutputSchema = z
  .object({
    resolvedUrl: z.string(),
    method: z.string(),
    headers: z.record(z.string(), z.string()),
    wireBodyJson: z.string(),
    diagnostics: z.array(z.string()),
  })
  .strict()

/** Output payload returned by `llmSource/previewWire`. */
export type PreviewWireOutput = z.infer<typeof PreviewWireOutputSchema>

/** Input schema for `llmSource/verifyCustomProtocol`. */
export const VerifyCustomProtocolInputSchema = z
  .object({
    rawJson: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    simpleSpec: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((input) => input.rawJson !== undefined || input.simpleSpec !== undefined, {
    message: '必须提供完整协议 JSON 或快速映射配置',
  })

/** Validated input payload for `llmSource/verifyCustomProtocol`. */
export type VerifyCustomProtocolInput = z.infer<typeof VerifyCustomProtocolInputSchema>

/** Output schema for `llmSource/verifyCustomProtocol`. */
export const VerifyCustomProtocolOutputSchema = z
  .object({
    isOk: z.boolean(),
    protocolId: z.string().optional(),
    displayName: z.string().optional(),
    family: z.string().optional(),
    wireVersion: z.string().optional(),
    hash: z.string().optional(),
    issues: z.array(
      z
        .object({
          path: z.string(),
          reason: z.string(),
          code: z.string().optional(),
          severity: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict()

/** Output payload returned by `llmSource/verifyCustomProtocol`. */
export type VerifyCustomProtocolOutput = z.infer<typeof VerifyCustomProtocolOutputSchema>

/** Input schema for `llmSource/listBuiltinProtocols`. */
export const ListBuiltinProtocolsInputSchema = z.object({}).strict().prefault({})

/** Input payload for `llmSource/listBuiltinProtocols`. */
export type ListBuiltinProtocolsInput = z.infer<typeof ListBuiltinProtocolsInputSchema>

/** Summary descriptor schema for a built-in protocol entry. */
export const BuiltinProtocolSummarySchema = z
  .object({
    protocolId: z.string(),
    displayName: z.string(),
    family: z.string(),
    defaultBaseUrl: z.string(),
    generationPath: z.string(),
    requiresApiKey: z.boolean(),
  })
  .strict()

/** Summary descriptor for a single built-in protocol entry. */
export type BuiltinProtocolSummary = z.infer<typeof BuiltinProtocolSummarySchema>

/** Output schema for `llmSource/listBuiltinProtocols`. */
export const ListBuiltinProtocolsOutputSchema = z
  .object({
    items: z.array(BuiltinProtocolSummarySchema),
  })
  .strict()

/** Output payload returned by `llmSource/listBuiltinProtocols`. */
export type ListBuiltinProtocolsOutput = z.infer<typeof ListBuiltinProtocolsOutputSchema>

/** Input schema for `llmSource/getBuiltinProtocolPackage`. */
export const GetBuiltinProtocolPackageInputSchema = z
  .object({
    protocolId: ProtocolIdSchema,
  })
  .strict()

/** Validated input payload for `llmSource/getBuiltinProtocolPackage`. */
export type GetBuiltinProtocolPackageInput = z.infer<typeof GetBuiltinProtocolPackageInputSchema>

/** Output schema for `llmSource/getBuiltinProtocolPackage`. */
export const GetBuiltinProtocolPackageOutputSchema = z
  .object({
    protocolId: z.string(),
    packageJson: z.string(),
  })
  .strict()

/** Output payload returned by `llmSource/getBuiltinProtocolPackage`. */
export type GetBuiltinProtocolPackageOutput = z.infer<typeof GetBuiltinProtocolPackageOutputSchema>

interface HostRegistrationState {
  refCount: number
  disposers: Disposable[]
}

const activeHostStates = new WeakMap<object, HostRegistrationState>()

function redactPreviewHeaders(
  headers: Record<string, string>,
  authLocation: string | undefined,
  authName: string | undefined,
  authPrefix: string | undefined,
): Record<string, string> {
  if (authLocation !== AUTH_LOCATION_HEADER || !authName) return headers
  const lowerTarget = authName.toLowerCase()
  const redacted: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] =
      name.toLowerCase() === lowerTarget ? `${authPrefix ?? ''}${REDACTED_SENTINEL}` : value
  }
  return redacted
}

function redactPreviewUrl(
  rawUrl: string,
  authLocation: string | undefined,
  authName: string | undefined,
): string {
  if (authLocation !== AUTH_LOCATION_QUERY || !authName) return rawUrl
  const parsed = new URL(rawUrl)
  if (parsed.searchParams.has(authName)) {
    parsed.searchParams.set(authName, REDACTED_SENTINEL)
  }
  return parsed.toString()
}

function resolvePreviewOperation(
  compiled: CompiledProtocol,
  protocolId: string,
  explicitOperationName: string | undefined,
): ProtocolOperationSpec {
  if (explicitOperationName === undefined) {
    return resolveGenerationOperation(compiled).operation
  }
  const operation = compiled.getOperation(explicitOperationName)
  if (!operation) {
    throw new Error(`协议「${protocolId}」不包含操作「${explicitOperationName}」`)
  }
  return operation
}

function buildSamplePreviewCoreRequest(
  compiled: CompiledProtocol,
  model: string,
  samplePrompt: string,
): CoreRequest {
  return {
    schemaVersion: PROTOCOL_CORE_VERSION,
    source: compiled.getIdentity(),
    model: encodeStringValue(model),
    content: [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue(USER_ROLE),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue(samplePrompt) }],
      },
    ],
  }
}

function collectPreviewDiagnostics(
  baseUrl: string,
  overrides: WireOverrideSpec | undefined,
): string[] {
  const diagnostics: string[] = []
  if (baseUrl.endsWith(URL_TRAILING_SLASH)) {
    diagnostics.push(DIAGNOSTIC_VERBATIM_URL)
  }
  if (!overrides) return diagnostics
  if (overrides.setBody && Object.keys(overrides.setBody).length > 0) {
    const modeLabel =
      overrides.allowUnmodeledWireFields === false ? SET_BODY_STRICT_LABEL : SET_BODY_EXTENDED_LABEL
    diagnostics.push(`已应用请求体字段覆盖（${modeLabel}）`)
  }
  if (overrides.removeBody && overrides.removeBody.length > 0) {
    diagnostics.push(`已删除 ${String(overrides.removeBody.length)} 个请求体字段`)
  }
  if (overrides.transformExpr !== undefined) {
    diagnostics.push(DIAGNOSTIC_TRANSFORM_EXPR)
  }
  return diagnostics
}

function handlePreviewWire(
  input: PreviewWireInput,
  fallbackRegistry: () => ProtocolRegistry,
): PreviewWireOutput {
  const hasInlineCustomProtocols =
    input.customProtocols !== undefined && Object.keys(input.customProtocols).length > 0
  const registry = hasInlineCustomProtocols
    ? createProtocolRegistry(input.customProtocols)
    : fallbackRegistry()

  const compiled = registry.resolveProtocol(input.protocolId)
  const baseOperation = resolvePreviewOperation(compiled, input.protocolId, input.operationName)
  const overrides = input.wireOverrides
  const mergedOperation = overrides
    ? mergeOperationTransportOverrides(baseOperation, overrides)
    : baseOperation

  const sampleRequest = buildSamplePreviewCoreRequest(
    compiled,
    input.model,
    input.samplePrompt ?? DEFAULT_SAMPLE_PROMPT,
  )
  const encodedWire = compiled.encodeRequest(sampleRequest)
  const finalWire = overrides
    ? applyWireOverridesToJson(compiled, encodedWire, overrides)
    : encodedWire

  const wireBodyJson = JSON.stringify(JSON.parse(finalWire.raw), null, JSON_INDENT_SPACES)
  const builtRequest = buildProtocolHttpRequest({
    baseUrl: normalizeUserOriginBaseUrl(input.baseUrl, mergedOperation.path),
    credential: PREVIEW_PLACEHOLDER_CREDENTIAL,
    operation: mergedOperation,
    body: wireBodyJson,
    parameters: buildModelPathParameters(input.model, mergedOperation.path),
  })

  return {
    resolvedUrl: redactPreviewUrl(
      builtRequest.url,
      mergedOperation.auth.location,
      mergedOperation.auth.name,
    ),
    method: builtRequest.method,
    headers: redactPreviewHeaders(
      builtRequest.headers,
      mergedOperation.auth.location,
      mergedOperation.auth.name,
      mergedOperation.auth.prefix,
    ),
    wireBodyJson,
    diagnostics: collectPreviewDiagnostics(input.baseUrl, overrides),
  }
}

function handleVerifyCustomProtocol(input: VerifyCustomProtocolInput): VerifyCustomProtocolOutput {
  let rawJson: string
  try {
    rawJson =
      input.rawJson !== undefined
        ? input.rawJson
        : serializeSimpleCustomProtocolSpec(input.simpleSpec as unknown as SimpleCustomProtocolSpec)
  } catch (error: unknown) {
    return {
      isOk: false,
      issues: [
        {
          path: ROOT_ISSUE_PATH,
          reason: error instanceof Error ? error.message : String(error),
        },
      ],
    }
  }

  const result = validateAndVerifyCustomPackage(rawJson)
  const compiled = result.compiled
  const identity = compiled?.getIdentity()
  return {
    isOk: result.isOk,
    ...(compiled
      ? {
          protocolId: `${CUSTOM_PROTOCOL_PREFIX}${compiled.getSpec().id}`,
          displayName: compiled.getSpecName(),
          hash: compiled.getHash(),
        }
      : {}),
    ...(identity ? { family: identity.family, wireVersion: identity.wireVersion } : {}),
    issues: result.issues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
      ...(issue.code ? { code: issue.code } : {}),
      ...(issue.severity ? { severity: issue.severity } : {}),
    })),
  }
}

function handleListBuiltinProtocols(
  getRegistry: () => ProtocolRegistry,
): ListBuiltinProtocolsOutput {
  const registry = getRegistry()
  const items: BuiltinProtocolSummary[] = BUILTIN_PROTOCOL_METADATA.map((entry) => {
    const compiled = registry.resolveProtocol(entry.protocolId)
    const identity = compiled.getIdentity()
    const { operation } = resolveGenerationOperation(compiled)
    return {
      protocolId: entry.protocolId,
      displayName: compiled.getSpecName(),
      family: identity.family,
      defaultBaseUrl: entry.defaultBaseUrl,
      generationPath: operation.path,
      requiresApiKey: operation.auth.location !== AUTH_LOCATION_NONE,
    }
  })
  return { items }
}

function handleGetBuiltinProtocolPackage(
  input: GetBuiltinProtocolPackageInput,
): GetBuiltinProtocolPackageOutput {
  const metadata = BUILTIN_PROTOCOL_BY_ID.get(input.protocolId)
  if (metadata === undefined) {
    throw new ElysiaError({
      code: UNKNOWN_BUILTIN_PROTOCOL_ERROR_CODE,
      domain: ErrorDomain.AGENT,
      message: `未知的内置协议「${input.protocolId}」`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { protocolId: input.protocolId },
    })
  }
  const { specRaw, mappingRaw } = metadata.readParts()
  return {
    protocolId: metadata.protocolId,
    packageJson: combinePresetPackageRaw(specRaw, mappingRaw),
  }
}

function createHostReleaseDisposer(host: object, state: HostRegistrationState): Disposable {
  let isReleased = false
  return () => {
    if (isReleased) return
    isReleased = true
    state.refCount -= 1
    if (state.refCount <= 0) {
      activeHostStates.delete(host)
      for (const dispose of state.disposers.splice(0)) {
        dispose()
      }
    }
  }
}

function bindHostRpcs(
  host: WebuiRpcHostLike & object,
  getRegistry: () => ProtocolRegistry,
): Disposable {
  const existing = activeHostStates.get(host)
  if (existing) {
    existing.refCount += 1
    return createHostReleaseDisposer(host, existing)
  }

  const state: HostRegistrationState = { refCount: 1, disposers: [] }
  activeHostStates.set(host, state)
  state.disposers.push(
    host.registerRpc({
      namespace: RPC_NAMESPACE,
      method: RPC_METHOD_PREVIEW_WIRE,
      summary: '预览模型源最终请求地址、脱敏请求头与请求体',
      access: RPC_ACCESS_OWNER,
      input: PreviewWireInputSchema,
      output: PreviewWireOutputSchema,
      handler: (input) => handlePreviewWire(input, getRegistry),
    }),
    host.registerRpc({
      namespace: RPC_NAMESPACE,
      method: RPC_METHOD_VERIFY_CUSTOM_PROTOCOL,
      summary: '离线编译并校验自定义 API 协议配置',
      access: RPC_ACCESS_OWNER,
      input: VerifyCustomProtocolInputSchema,
      output: VerifyCustomProtocolOutputSchema,
      handler: (input) => handleVerifyCustomProtocol(input),
    }),
    host.registerRpc({
      namespace: RPC_NAMESPACE,
      method: RPC_METHOD_LIST_BUILTIN_PROTOCOLS,
      summary: '列出所有内置大模型 API 协议及默认接入路径',
      access: RPC_ACCESS_OBSERVER,
      input: ListBuiltinProtocolsInputSchema,
      output: ListBuiltinProtocolsOutputSchema,
      handler: () => handleListBuiltinProtocols(getRegistry),
    }),
    host.registerRpc({
      namespace: RPC_NAMESPACE,
      method: RPC_METHOD_GET_BUILTIN_PROTOCOL_PACKAGE,
      summary: '读取指定内置协议的完整配置包以便复制创建自定义协议',
      access: RPC_ACCESS_OBSERVER,
      input: GetBuiltinProtocolPackageInputSchema,
      output: GetBuiltinProtocolPackageOutputSchema,
      handler: (input) => handleGetBuiltinProtocolPackage(input),
    }),
  )

  return createHostReleaseDisposer(host, state)
}

/**
 * Soft-probe `ctx.get('webui', true)` and subscribe to `internal/service` hot rebinds
 * so `llmSource/*` control-plane RPCs remain available regardless of plugin startup order.
 */
export function registerLlmSourceWebuiRpcs(
  ctx: Context,
  getRegistry: () => ProtocolRegistry,
): Disposable {
  let activeHost: (WebuiRpcHostLike & object) | undefined
  let releaseCurrent: Disposable | undefined

  const syncWebuiBinding = (): void => {
    const probed = ctx.get(WEBUI_SERVICE_KEY, true) as (WebuiRpcHostLike & object) | undefined
    if (probed === activeHost) return
    releaseCurrent?.()
    releaseCurrent = undefined
    activeHost = probed
    if (probed && typeof probed.registerRpc === 'function') {
      releaseCurrent = bindHostRpcs(probed, getRegistry)
    }
  }

  syncWebuiBinding()
  const detachListener = ctx.on(INTERNAL_SERVICE_EVENT, (...args: unknown[]) => {
    const serviceName = args[0]
    if (serviceName === WEBUI_SERVICE_KEY) {
      syncWebuiBinding()
    }
  })

  return () => {
    detachListener()
    releaseCurrent?.()
    releaseCurrent = undefined
    activeHost = undefined
  }
}
