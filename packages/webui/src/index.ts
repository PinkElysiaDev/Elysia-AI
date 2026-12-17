/**
 * Public entrypoint for `@elysia-ai/webui` (L5 resident control plane host).
 *
 * Strictly zero hard dependency on `@elysia-ai/database` or upper-layer business
 * packages (Architecture Redline 3). Augments `@elysia-ai/kernel` `Context` with `ctx.webui`.
 */

import type { WebuiService } from './service.ts'

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Resident L5 control plane service (`@elysia-ai/webui`). */
    webui: WebuiService
  }
}

export {
  type AuthenticatedSessionResult,
  type ClientNetworkContext,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_WEBUI_AUTH_RELATIVE_PATH,
  hashApiTokenSha256,
  hashSecretWithScrypt,
  isIpInTrustedProxies,
  isRoleAuthorized,
  isTimingSafeStringEqual,
  type LoginCredentialsInput,
  normalizeIpAddress,
  parseCookieHeader,
  readHeaderValue,
  stripAdminCredentialsFromHeaders,
  verifyScryptHash,
  WEBUI_SESSION_COOKIE_NAME,
  type WebuiApiTokenRecord,
  WebuiAuthManager,
  type WebuiAuthManagerOptions,
  type WebuiAuthStoreFile,
  type WebuiAuthUserRecord,
} from './auth.ts'

export * from './contracts/index.ts'

export {
  type InstallPluginPackageResult,
  installPluginPackage,
  type ParsedPluginPackageSpec,
  type PluginCommandRunner,
  type PluginInstallLogEvent,
  type PluginPackageOperationOptions,
  parseAndValidatePluginPackageSpec,
  type UninstallPluginPackageResult,
  uninstallPluginPackage,
} from './market/installer.ts'

export {
  type FetchNpmPackageDetailOptions,
  type FetchNpmPackageDetailResult,
  fetchNpmPackageDetail,
  type MarketFetchFn,
  NPM_MIRROR_REGISTRY,
  NPM_OFFICIAL_REGISTRY,
  resetNpmMarketCaches,
  resolveFastestRegistry,
  type SearchNpmPluginsOptions,
  type SearchNpmPluginsResult,
  searchNpmPlugins,
} from './market/npm-market.ts'

export {
  buildMcpAppCspHeader,
  buildMcpAppForbiddenResponse,
  type ConsumedMcpAppSessionToken,
  type ConsumeMcpAppSessionTokenParams,
  DEFAULT_APP_SESSION_TTL_MS,
  DEFAULT_MCP_ENTRY_HTML,
  guardRawMcpAppsWireUrl,
  type IssueMcpAppSessionTokenParams,
  MAX_APP_SESSION_TTL_MS,
  type McpAppHttpRequestContext,
  McpAppsRegistry,
  type McpAppsRegistryOptions,
  MIN_APP_SESSION_TTL_MS,
  registerMcpAppsRpcRoutes,
} from './routes/mcp-apps.ts'

export {
  bindAuthoritativeControlPlaneEvents,
  type ClientDistResolutionSource,
  resolveDefaultClientDistDirWithSource,
  type WebuiBoundAddress,
  type WebuiService,
  WebuiServiceImpl,
  type WebuiServiceOptions,
  type WebuiTlsRuntimeOptions,
  type WebuiWsRuntimeOptions,
} from './service.ts'

export {
  type CreateWebuiErrorOptions,
  createServiceUnavailableError,
  createWebuiError,
  isPathInsideDirectory,
  isPrefixMatch,
  isValidPluginId,
  type MappedWebuiError,
  mapErrorToWebuiPayload,
  normalizeMountBasePath,
  probeOptionalService,
  redactSecretStringsDeep,
  requireOptionalService,
  resolveSafeStaticAssetPath,
  type ValidatedExtRoutePath,
  validateExtRouteBasePath,
  validatePublicAppBasePath,
  WebuiHttpStatus,
} from './webui-errors.ts'

export {
  DEFAULT_WS_HEARTBEAT_MS,
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  DEFAULT_WS_REPLAY_BUFFER_SIZE,
  DEFAULT_WS_VOLATILE_MAX_BUFFERED_BYTES,
  EventSeqRingBuffer,
  type ReplayQueryOutcome,
  type SequencedWsEvent,
  WebuiWsGateway,
  type WebuiWsGatewayOptions,
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_SLOW_CONSUMER,
  type WsGatewayStats,
} from './ws-gateway.ts'

/** Canonical workspace package identifier for `@elysia-ai/webui`. */
export const WEBUI_PACKAGE_NAME = '@elysia-ai/webui' as const
