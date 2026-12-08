import { type Context, definePlugin, type PluginDefinition } from '@elysia-ai/kernel'
import { z } from 'zod'
import { createRuntimeStatusTool, type RuntimeProcessMetrics } from './status.ts'
import { createGetTimeTool, isValidTimeZone, MAX_TIMEZONE_LENGTH } from './time.ts'
import {
  createWebFetchTool,
  DEFAULT_WEB_FETCH_MAX_BYTES,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_FETCH_MAX_REDIRECTS,
  DEFAULT_WEB_FETCH_TIMEOUT_MS,
  type DnsLookupFn,
  MAX_FETCH_TIMEOUT_MS,
  MAX_REDIRECT_HOPS_LIMIT,
  MAX_RESPONSE_BYTES_LIMIT,
  MAX_SUMMARY_CHARS_LIMIT,
  MAX_USER_AGENT_LENGTH,
  MIN_FETCH_TIMEOUT_MS,
  MIN_REDIRECT_HOPS,
  MIN_RESPONSE_BYTES,
  MIN_SUMMARY_CHARS,
  type WebFetchFn,
} from './web-fetch.ts'

/** Canonical workspace package identifier for `@elysia-ai/tools-core`. */
export const TOOLS_CORE_PACKAGE_NAME = '@elysia-ai/tools-core' as const

/** Canonical Cordis plugin name registered by `@elysia-ai/tools-core`. */
export const TOOLS_CORE_PLUGIN_NAME = 'tools-core' as const

const MIN_CONFIG_STRING_LENGTH = 1

/**
 * Zod v4 configuration schema for the `@elysia-ai/tools-core` plugin.
 */
export const ToolsCoreConfigSchema = z
  .object({
    /** Optional default IANA time zone used by `core.get_time` when omitted by callers. */
    defaultTimeZone: z
      .string()
      .trim()
      .min(MIN_CONFIG_STRING_LENGTH)
      .max(MAX_TIMEZONE_LENGTH)
      .refine(isValidTimeZone, 'Invalid IANA time zone identifier')
      .optional(),
    /** Configuration governing the read-only `core.web_fetch` tool. */
    webFetch: z
      .object({
        /** Whether to register `core.web_fetch` on `ctx.agent` (defaults to `true`). */
        isEnabled: z.boolean().default(true),
        /** Hard ceiling on bytes streamed per HTTP response (defaults to 256 KiB). */
        maxBytes: z
          .number()
          .int()
          .min(MIN_RESPONSE_BYTES)
          .max(MAX_RESPONSE_BYTES_LIMIT)
          .default(DEFAULT_WEB_FETCH_MAX_BYTES),
        /** Maximum rendered summary characters returned to the model (defaults to 16,000). */
        maxChars: z
          .number()
          .int()
          .min(MIN_SUMMARY_CHARS)
          .max(MAX_SUMMARY_CHARS_LIMIT)
          .default(DEFAULT_WEB_FETCH_MAX_CHARS),
        /** Default per-request timeout in milliseconds (defaults to 15,000ms). */
        timeoutMs: z
          .number()
          .int()
          .min(MIN_FETCH_TIMEOUT_MS)
          .max(MAX_FETCH_TIMEOUT_MS)
          .default(DEFAULT_WEB_FETCH_TIMEOUT_MS),
        /** Maximum redirect hops followed with per-hop SSRF re-validation (defaults to 5). */
        maxRedirects: z
          .number()
          .int()
          .min(MIN_REDIRECT_HOPS)
          .max(MAX_REDIRECT_HOPS_LIMIT)
          .default(DEFAULT_WEB_FETCH_MAX_REDIRECTS),
        /** Optional custom `User-Agent` header sent on outbound GET requests. */
        userAgent: z
          .string()
          .trim()
          .min(MIN_CONFIG_STRING_LENGTH)
          .max(MAX_USER_AGENT_LENGTH)
          .optional(),
      })
      .prefault({}),
  })
  .prefault({})

/** Validated configuration type inferred from {@link ToolsCoreConfigSchema}. */
export type ToolsCoreConfig = z.infer<typeof ToolsCoreConfigSchema>

/** Standard Cordis config schema export alias for loader introspection. */
export const Config = ToolsCoreConfigSchema

/**
 * Optional runtime dependency overrides accepted by {@link createToolsCorePlugin}
 * for deterministic integration testing or custom network/clock wiring.
 */
export interface ToolsCoreRuntimeOptions {
  /** Injectable wall-clock function for `core.get_time`. */
  readonly now?: () => number
  /** Injectable HTTP fetch function for `core.web_fetch`. */
  readonly fetchFn?: WebFetchFn
  /** Injectable DNS resolver for `core.web_fetch` SSRF checks. */
  readonly dnsLookup?: DnsLookupFn
  /** Injectable anti-injection boundary nonce generator for `core.web_fetch`. */
  readonly createBoundaryNonce?: () => string
  /** Injectable runtime metrics reader for `core.runtime_status`. */
  readonly readProcessMetrics?: () => RuntimeProcessMetrics
}

/**
 * Build the `@elysia-ai/tools-core` Cordis plugin definition declaring `inject: ['agent']`
 * and registering `core.get_time`, `core.web_fetch`, and `core.runtime_status` through
 * `ctx.agent.registerTool` (automatically scoped to the plugin's `ctx.effect` lifecycle).
 *
 * @param runtimeOptions - Optional injectable clock, DNS, fetch, and metrics hooks.
 * @returns Strongly typed {@link PluginDefinition} for `@elysia-ai/tools-core`.
 */
export function createToolsCorePlugin(
  runtimeOptions?: ToolsCoreRuntimeOptions,
): PluginDefinition<ToolsCoreConfig> {
  return definePlugin({
    name: TOOLS_CORE_PLUGIN_NAME,
    inject: ['agent'] as const,
    Config: ToolsCoreConfigSchema,

    apply(ctx: Context, config: ToolsCoreConfig): void {
      ctx.agent.registerTool(
        createGetTimeTool({
          defaultTimeZone: config.defaultTimeZone,
          now: runtimeOptions?.now,
        }),
      )

      if (config.webFetch.isEnabled) {
        ctx.agent.registerTool(
          createWebFetchTool({
            maxBytes: config.webFetch.maxBytes,
            maxChars: config.webFetch.maxChars,
            timeoutMs: config.webFetch.timeoutMs,
            maxRedirects: config.webFetch.maxRedirects,
            userAgent: config.webFetch.userAgent,
            fetchFn: runtimeOptions?.fetchFn,
            dnsLookup: runtimeOptions?.dnsLookup,
            createBoundaryNonce: runtimeOptions?.createBoundaryNonce,
          }),
        )
      }

      ctx.agent.registerTool(
        createRuntimeStatusTool({
          listTools: (filter) => ctx.agent.listTools(filter),
          readProcessMetrics: runtimeOptions?.readProcessMetrics,
        }),
      )
    },
  })
}

/** Default production `@elysia-ai/tools-core` plugin instance. */
export const toolsCorePlugin: PluginDefinition<ToolsCoreConfig> = createToolsCorePlugin()

export default toolsCorePlugin

export {
  buildRuntimeStatusSnapshot,
  createRuntimeStatusTool,
  RUNTIME_STATUS_CAPABILITY,
  RUNTIME_STATUS_TOOL_NAME,
  type RuntimeMemorySummaryMib,
  type RuntimeProcessMetrics,
  type RuntimeStatusInput,
  RuntimeStatusInputSchema,
  type RuntimeStatusSnapshot,
  type RuntimeStatusToolOptions,
  readDefaultProcessMetrics,
} from './status.ts'
export {
  createGetTimeTool,
  type FormattedTimeSnapshot,
  formatTimeSnapshot,
  GET_TIME_CAPABILITY,
  GET_TIME_TOOL_NAME,
  type GetTimeInput,
  GetTimeInputSchema,
  type GetTimeToolOptions,
  isValidTimeZone,
  MAX_TIMEZONE_LENGTH,
} from './time.ts'
export {
  createWebFetchTool,
  DEFAULT_WEB_FETCH_MAX_BYTES,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_FETCH_MAX_REDIRECTS,
  DEFAULT_WEB_FETCH_TIMEOUT_MS,
  type DnsLookupFn,
  isBlockedHostname,
  isPrivateOrReservedIp,
  MAX_FETCH_TIMEOUT_MS,
  MAX_REDIRECT_HOPS_LIMIT,
  MAX_RESPONSE_BYTES_LIMIT,
  MAX_SUMMARY_CHARS_LIMIT,
  MAX_USER_AGENT_LENGTH,
  MIN_FETCH_TIMEOUT_MS,
  MIN_REDIRECT_HOPS,
  MIN_RESPONSE_BYTES,
  MIN_SUMMARY_CHARS,
  type ResolvedAddress,
  type TargetValidationResult,
  type UntrustedWebContentParams,
  validateFetchTargetUrl,
  WEB_FETCH_CAPABILITY,
  WEB_FETCH_TOOL_NAME,
  WebFetchErrorCode,
  type WebFetchFn,
  type WebFetchInput,
  WebFetchInputSchema,
  type WebFetchToolOptions,
  wrapUntrustedWebContent,
} from './web-fetch.ts'
