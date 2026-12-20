/**
 * Public entrypoint for `@elysia-ai/plugin-llm` — unified multi-source,
 * multi-protocol LLM gateway plugin.
 */

import type { LlmServiceApi } from '@elysia-ai/agent'
import {
  type ConfigService,
  type Context,
  type Disposable,
  definePlugin,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import { createProtocolRegistry, type LlmGatewayConfig, LlmGatewayConfigSchema } from './config.ts'
import { registerLlmSourceWebuiRpcs } from './rpc.ts'
import { LlmSourceProvider } from './source-provider.ts'

/** Canonical workspace package identifier for `@elysia-ai/plugin-llm`. */
export const PLUGIN_LLM_PACKAGE_NAME = '@elysia-ai/plugin-llm' as const

const PLUGIN_NAME = 'plugin-llm' as const
const CONFIG_SERVICE_KEY = 'config' as const
const LLM_SERVICE_KEY = 'llm' as const

/** Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-llm`. */
export const Config = LlmGatewayConfigSchema

function disposeAll(disposers: Disposable[]): void {
  for (const dispose of disposers.splice(0).reverse()) {
    dispose()
  }
}

/**
 * Unified `@elysia-ai/plugin-llm` gateway plugin mounting one {@link LlmSourceProvider}
 * per enabled source on `ctx.llm` with a shared custom protocol registry, and
 * soft-probing `ctx.webui` to register `llmSource/*` control-plane RPCs once.
 */
export const llmSourcePlugin: PluginDefinition<LlmGatewayConfig> = definePlugin({
  name: PLUGIN_NAME,
  inject: [LLM_SERVICE_KEY, CONFIG_SERVICE_KEY] as const,
  Config: LlmGatewayConfigSchema,
  apply(ctx: Context, config: LlmGatewayConfig): void {
    const llmService = ctx.get(LLM_SERVICE_KEY) as LlmServiceApi
    const registry = createProtocolRegistry(config.customProtocols)
    const disposers: Disposable[] = []

    try {
      for (const source of config.sources) {
        if (!source.enabled) continue
        const provider = new LlmSourceProvider({
          config: source,
          registry,
          getConfigService: () => ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined,
        })
        disposers.push(llmService.registerProvider(provider))
      }
      disposers.push(registerLlmSourceWebuiRpcs(ctx, () => registry))
    } catch (error: unknown) {
      disposeAll(disposers)
      throw error
    }

    ctx.effect(() => {
      return () => {
        disposeAll(disposers)
      }
    }, PLUGIN_NAME)
  },
})

export {
  type BridgeTargetContext,
  buildCoreRequestFromLlmRequest,
  CoreEventToLlmChunkAdapter,
  createBridgeContinuationCodec,
  emitChunksFromCoreResponse,
  mapCoreUsageToTokenBuckets,
  type PreparedWireRequest,
  prepareWireRequest,
  resolveGenerationOperation,
} from './bridge.ts'
export {
  CustomProtocolsRecordSchema,
  createProtocolRegistry,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODEL_ID,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SOURCE_BASE_URL,
  DEFAULT_SOURCE_DISPLAY_NAME,
  DEFAULT_SOURCE_ID,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  HttpUrlSchema,
  KeyStrategy,
  type LlmGatewayConfig,
  LlmGatewayConfigSchema,
  type LlmSourceApiKeyEntry,
  LlmSourceApiKeyEntrySchema,
  type LlmSourceFetchEndpoint,
  LlmSourceFetchEndpointSchema,
  type LlmSourceItemConfig,
  LlmSourceItemConfigSchema,
  type LlmSourceModelEntry,
  LlmSourceModelEntrySchema,
  LlmSourceModelObjectSchema,
  type LlmSourceProtocolConfig,
  LlmSourceProtocolConfigSchema,
  mergeWireOverrideSpecs,
  type NormalizedModelSpec,
  normalizeLegacyLlmConfig,
  normalizeModelSpec,
  ProtocolIdSchema,
  ProtocolStrategy,
  WireOverrideSchema,
} from './config.ts'
export {
  type BuiltinProtocolSummary,
  BuiltinProtocolSummarySchema,
  type GetBuiltinProtocolPackageInput,
  GetBuiltinProtocolPackageInputSchema,
  type GetBuiltinProtocolPackageOutput,
  GetBuiltinProtocolPackageOutputSchema,
  type ListBuiltinProtocolsInput,
  ListBuiltinProtocolsInputSchema,
  type ListBuiltinProtocolsOutput,
  ListBuiltinProtocolsOutputSchema,
  type PreviewWireInput,
  PreviewWireInputSchema,
  type PreviewWireOutput,
  PreviewWireOutputSchema,
  registerLlmSourceWebuiRpcs,
  type VerifyCustomProtocolInput,
  VerifyCustomProtocolInputSchema,
  type VerifyCustomProtocolOutput,
  VerifyCustomProtocolOutputSchema,
  type WebuiRpcHostLike,
} from './rpc.ts'
export {
  LlmSourceProvider,
  type LlmSourceProviderOptions,
  resolveDynamicCredential,
} from './source-provider.ts'

export default llmSourcePlugin
