/**
 * Soft-probed WebUI control-plane RPC registrations for `@elysia-ai/plugin-llm`.
 *
 * Uses a minimal structural seam so this L6 plugin has zero dependency on
 * `@elysia-ai/webui`. Guards shared RPC names with a `WeakMap` keyed by the
 * live `webui` host so multiple `reusable: true` instances coexist safely.
 */

import type { Context, Disposable } from '@elysia-ai/kernel'
import {
  buildProtocolHttpRequest,
  type CompiledProtocol,
  type CoreRequest,
  encodeStringValue,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  type ProtocolOperationSpec,
} from '@elysia-ai/maheshvara'
import {
  applyWireOverridesToJson,
  CUSTOM_PROTOCOL_PREFIX,
  mergeOperationTransportOverrides,
  normalizeUserOriginBaseUrl,
  type ProtocolRegistry,
  type SimpleCustomProtocolSpec,
  serializeSimpleCustomProtocolSpec,
  validateAndVerifyCustomPackage,
  type WireOverrideSpec,
} from '@elysia-ai/protocol-custom'
import { z } from 'zod'
import { resolveGenerationOperation } from './bridge.ts'
import {
  buildModelPathParameters,
  CustomProtocolsRecordSchema,
  createProtocolRegistry,
  HttpUrlSchema,
  ProtocolIdSchema,
  WireOverrideSchema,
} from './config.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const RPC_NAMESPACE = 'llmSource' as const
const RPC_METHOD_PREVIEW_WIRE = 'previewWire' as const
const RPC_METHOD_VERIFY_CUSTOM_PROTOCOL = 'verifyCustomProtocol' as const
const RPC_ACCESS_OWNER = 'owner' as const
const MIN_NON_EMPTY_LENGTH = 1
const DEFAULT_SAMPLE_PROMPT = 'Hello'
const USER_ROLE = 'user'
const REDACTED_SENTINEL = '[REDACTED]'
const PREVIEW_PLACEHOLDER_CREDENTIAL = '__ELYSIA_PREVIEW_PLACEHOLDER__'
const AUTH_LOCATION_HEADER = 'header'
const AUTH_LOCATION_QUERY = 'query'
const URL_TRAILING_SLASH = '/'
const ROOT_ISSUE_PATH = '/'
const JSON_INDENT_SPACES = 2
const DIAGNOSTIC_VERBATIM_URL = '已启用末尾斜杠原样地址模式，不会追加协议路径'
const DIAGNOSTIC_TRANSFORM_EXPR = '已应用 transformExpr DSL 变换'
const SET_BODY_STRICT_LABEL = '严格契约'
const SET_BODY_EXTENDED_LABEL = '允许扩展字段'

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

/** Input schema for `llmSource/verifyCustomProtocol`. */
export const VerifyCustomProtocolInputSchema = z
  .object({
    rawJson: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    simpleSpec: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((input) => input.rawJson !== undefined || input.simpleSpec !== undefined, {
    message: '必须提供 rawJson 或 simpleSpec',
  })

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
    throw new Error(`protocol "${protocolId}" has no "${explicitOperationName}" operation`)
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
    diagnostics.push(`已应用 setBody 覆写（${modeLabel}）`)
  }
  if (overrides.removeBody && overrides.removeBody.length > 0) {
    diagnostics.push(`已移除 ${String(overrides.removeBody.length)} 个请求体字段`)
  }
  if (overrides.transformExpr !== undefined) {
    diagnostics.push(DIAGNOSTIC_TRANSFORM_EXPR)
  }
  return diagnostics
}

function handlePreviewWire(
  input: z.infer<typeof PreviewWireInputSchema>,
  fallbackRegistry: () => ProtocolRegistry,
): z.infer<typeof PreviewWireOutputSchema> {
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

function handleVerifyCustomProtocol(
  input: z.infer<typeof VerifyCustomProtocolInputSchema>,
): z.infer<typeof VerifyCustomProtocolOutputSchema> {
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
    ...(compiled ? { protocolId: `${CUSTOM_PROTOCOL_PREFIX}${compiled.getSpec().id}` } : {}),
    ...(compiled ? { displayName: compiled.getSpecName() } : {}),
    ...(identity ? { family: identity.family, wireVersion: identity.wireVersion } : {}),
    ...(compiled ? { hash: compiled.getHash() } : {}),
    issues: result.issues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
      ...(issue.code ? { code: issue.code } : {}),
      ...(issue.severity ? { severity: issue.severity } : {}),
    })),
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
      summary: '预览模型源最终出站 URL、脱敏请求头与覆写后的请求体 JSON',
      access: RPC_ACCESS_OWNER,
      input: PreviewWireInputSchema,
      output: PreviewWireOutputSchema,
      handler: (input) => handlePreviewWire(input, getRegistry),
    }),
    host.registerRpc({
      namespace: RPC_NAMESPACE,
      method: RPC_METHOD_VERIFY_CUSTOM_PROTOCOL,
      summary: '离线编译并验证自定义 EAPI v5 ProtocolPackage 或简洁规范',
      access: RPC_ACCESS_OWNER,
      input: VerifyCustomProtocolInputSchema,
      output: VerifyCustomProtocolOutputSchema,
      handler: (input) => handleVerifyCustomProtocol(input),
    }),
  )

  return createHostReleaseDisposer(host, state)
}

/**
 * Soft-probe `ctx.get('webui', true)` and subscribe to `internal/service` hot rebinds
 * so `llmSource/previewWire` and `llmSource/verifyCustomProtocol` remain available
 * regardless of plugin startup order or multiple reusable plugin instances.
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
