/**
 * Public entrypoint for `@elysia-ai/plugin-llm` — unified protocol-centric
 * multi-key LLM access plugin powered by `@elysia-ai/maheshvara` Core 2 and
 * EAPI v5 protocol packages.
 */

import type { LlmServiceApi } from '@elysia-ai/agent'
import {
  type ConfigService,
  type Context,
  definePlugin,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import { type LlmSourceConfig, LlmSourceConfigSchema } from './config.ts'
import { registerLlmSourceWebuiRpcs } from './rpc.ts'
import { LlmSourceProvider } from './source-provider.ts'

/** Canonical workspace package identifier for `@elysia-ai/plugin-llm`. */
export const PLUGIN_LLM_PACKAGE_NAME = '@elysia-ai/plugin-llm' as const

const PLUGIN_NAME = 'plugin-llm' as const
const CONFIG_SERVICE_KEY = 'config' as const
const LLM_SERVICE_KEY = 'llm' as const

/** Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-llm`. */
export const Config = LlmSourceConfigSchema

/**
 * Reusable `@elysia-ai/plugin-llm` provider plugin mounting a protocol-centric
 * {@link LlmSourceProvider} on `ctx.llm` and soft-probing `ctx.webui` for
 * `llmSource/previewWire` and `llmSource/verifyCustomProtocol` RPCs.
 */
export const llmSourcePlugin: PluginDefinition<LlmSourceConfig> = definePlugin({
  name: PLUGIN_NAME,
  inject: [LLM_SERVICE_KEY, CONFIG_SERVICE_KEY] as const,
  Config: LlmSourceConfigSchema,
  apply(ctx: Context, config: LlmSourceConfig): void {
    const llmService = ctx.get(LLM_SERVICE_KEY) as LlmServiceApi
    const provider = new LlmSourceProvider({
      config,
      getConfigService: () => ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined,
    })
    const disposeProvider = llmService.registerProvider(provider)
    const disposeRpcs = registerLlmSourceWebuiRpcs(ctx, () => provider.getRegistry())

    ctx.effect(() => {
      return () => {
        disposeRpcs()
        disposeProvider()
      }
    }, `${PLUGIN_NAME}:${config.sourceId}`)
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
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODEL_ID,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SOURCE_BASE_URL,
  DEFAULT_SOURCE_DISPLAY_NAME,
  DEFAULT_SOURCE_ID,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  KeyStrategy,
  type LlmSourceApiKeyEntry,
  LlmSourceApiKeyEntrySchema,
  type LlmSourceConfig,
  LlmSourceConfigSchema,
  type LlmSourceFetchEndpoint,
  LlmSourceFetchEndpointSchema,
  type LlmSourceModelEntry,
  LlmSourceModelEntrySchema,
  LlmSourceModelObjectSchema,
  type LlmSourceProtocolConfig,
  LlmSourceProtocolConfigSchema,
  mergeWireOverrideSpecs,
  type NormalizedModelSpec,
  normalizeModelSpec,
  ProtocolStrategy,
  WireOverrideSchema,
} from './config.ts'
export {
  PreviewWireInputSchema,
  PreviewWireOutputSchema,
  registerLlmSourceWebuiRpcs,
  VerifyCustomProtocolInputSchema,
  VerifyCustomProtocolOutputSchema,
  type WebuiRpcHostLike,
} from './rpc.ts'
export {
  LlmSourceProvider,
  type LlmSourceProviderOptions,
  resolveDynamicCredential,
} from './source-provider.ts'

export default llmSourcePlugin
