import type {
  AuthLoginRequest,
  AuthLoginResponse,
  AuthStatusResponse,
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  RpcManifest,
  RpcResponse,
} from '@elysia-ai/webui/contracts'
import type { QueryClient } from '@tanstack/react-query'

const HTTP_STATUS_NETWORK_FAILURE = 0
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

const ERROR_CODE_UNAUTHORIZED = 'WEBUI_UNAUTHORIZED'
const ERROR_CODE_FORBIDDEN = 'WEBUI_FORBIDDEN'
const ERROR_CODE_CONFIG_CONFLICT = 'CONFIG_CONFLICT'
const ERROR_CODE_SERVICE_UNAVAILABLE = 'KERNEL_SERVICE_UNAVAILABLE'
const ERROR_CODE_NETWORK_FAILURE = 'WEBUI_NETWORK_ERROR'

const STATUS_TO_ERROR_CODE: Readonly<Record<number, string>> = {
  [HTTP_STATUS_UNAUTHORIZED]: ERROR_CODE_UNAUTHORIZED,
  [HTTP_STATUS_FORBIDDEN]: ERROR_CODE_FORBIDDEN,
  [HTTP_STATUS_CONFLICT]: ERROR_CODE_CONFIG_CONFLICT,
  [HTTP_STATUS_SERVICE_UNAVAILABLE]: ERROR_CODE_SERVICE_UNAVAILABLE,
}

const ERROR_CODE_TO_STATUS: Readonly<Record<string, number>> = {
  [ERROR_CODE_UNAUTHORIZED]: HTTP_STATUS_UNAUTHORIZED,
  [ERROR_CODE_FORBIDDEN]: HTTP_STATUS_FORBIDDEN,
  [ERROR_CODE_CONFIG_CONFLICT]: HTTP_STATUS_CONFLICT,
  [ERROR_CODE_SERVICE_UNAVAILABLE]: HTTP_STATUS_SERVICE_UNAVAILABLE,
}

const DEFAULT_AUTH_MODE = 'both' as const
const DEFAULT_NETWORK_ERROR_MESSAGE = 'Network request failed'
const DEFAULT_RPC_ERROR_MESSAGE = 'RPC request failed'
const FILTER_ALL_PLUGINS = 'all'
const HTTP_ERROR_CODE_PREFIX = 'HTTP_'

const RPC_BASE_SEGMENT = '/api/rpc/'
const AUTH_STATUS_PATH = '/api/auth/status'
const AUTH_LOGIN_PATH = '/api/auth/login'
const AUTH_LOGOUT_PATH = '/api/auth/logout'
const MANIFEST_PATH = '/api/manifest'
const JSON_CONTENT_TYPE = 'application/json'
const PLUGIN_DETAILS_QUERY_KEY = ['webui', 'plugins', 'detail'] as const
const AGENT_THREADS_QUERY_KEY = ['webui', 'agent', 'thread'] as const
const DYNAMIC_OPTIONS_QUERY_KEY = ['webui', 'dynamic-options'] as const

/** Canonical TanStack Query keys shared across pages and WS incremental invalidation. */
export const STUDIO_QUERY_KEYS = {
  authStatus: ['webui', 'auth', 'status'] as const,
  manifest: ['webui', 'system', 'manifest'] as const,
  systemHealth: ['webui', 'system', 'health'] as const,
  diagnosticsPlugins: ['webui', 'diagnostics', 'plugins'] as const,
  diagnosticsLogs: ['webui', 'diagnostics', 'logs'] as const,
  configMasked: ['webui', 'config', 'masked'] as const,
  configRevisions: ['webui', 'config', 'revisions'] as const,
  secretsKeys: ['webui', 'secrets', 'keys'] as const,
  approvals: ['webui', 'approvals', 'list'] as const,
  explorerTables: ['webui', 'explorer', 'tables'] as const,
  agentSessions: ['webui', 'agent', 'sessions'] as const,
  agentThreadsAll: AGENT_THREADS_QUERY_KEY,
  agentThread: (sessionId: string) => [...AGENT_THREADS_QUERY_KEY, sessionId] as const,
  agentMemories: ['webui', 'agent', 'memories'] as const,
  agentTools: ['webui', 'agent', 'tools'] as const,
  agentSkills: ['webui', 'agent', 'skills'] as const,
  agentOnboardingStatus: ['webui', 'agent', 'onboardingStatus'] as const,
  llmModels: ['webui', 'llm', 'models'] as const,
  dynamicOptionsAll: DYNAMIC_OPTIONS_QUERY_KEY,
  dynamicOptions: (rpc: string, paramsKey: string) =>
    [...DYNAMIC_OPTIONS_QUERY_KEY, rpc, paramsKey] as const,
  mcpInspectedServers: ['webui', 'mcp', 'inspectServers'] as const,
  filterChannelRules: (pluginId?: string) =>
    ['webui', 'filters', 'channelRules', pluginId ?? FILTER_ALL_PLUGINS] as const,
  pluginsCatalog: ['webui', 'plugins', 'catalog'] as const,
  pluginDetailsAll: PLUGIN_DETAILS_QUERY_KEY,
  pluginDetail: (pluginOrEntryId: string) =>
    [...PLUGIN_DETAILS_QUERY_KEY, pluginOrEntryId] as const,
  pluginsMarketSearch: (query: string, category: string) =>
    ['webui', 'plugins', 'market', 'search', query, category] as const,
  pluginsMarketDetail: (packageName: string) =>
    ['webui', 'plugins', 'market', 'detail', packageName] as const,
  permissionsLevels: ['webui', 'permissions', 'levels'] as const,
  permissionsPolicies: ['webui', 'permissions', 'policies'] as const,
  channelsBots: ['webui', 'channels', 'bots'] as const,
  channelsList: ['webui', 'channels', 'list'] as const,
  channelsRoutingDiagnostics: ['webui', 'channels', 'routingDiagnostics'] as const,
  mcpAppsList: ['webui', 'mcpApps', 'list'] as const,
  mcpAppSessionToken: (pluginId: string, appId: string, assetHash: string, nonce: number) =>
    ['webui', 'mcpApps', 'sessionToken', pluginId, appId, assetHash, nonce] as const,
} as const

/**
 * Invalidate a batch of TanStack Query keys safely when a {@link QueryClient} is available.
 *
 * @param queryClient - Optional TanStack QueryClient instance.
 * @param queryKeys - Query key tuples to mark stale and refetch if active.
 */
export function invalidateStudioQueryKeys(
  queryClient: QueryClient | null | undefined,
  queryKeys: readonly (readonly unknown[])[],
): void {
  if (!queryClient) return
  for (const queryKey of queryKeys) {
    void queryClient.invalidateQueries({ queryKey })
  }
}

const MODEL_AND_AGENT_CONFIG_QUERY_KEYS = [
  STUDIO_QUERY_KEYS.llmModels,
  STUDIO_QUERY_KEYS.dynamicOptionsAll,
  STUDIO_QUERY_KEYS.agentOnboardingStatus,
  STUDIO_QUERY_KEYS.pluginDetailsAll,
  STUDIO_QUERY_KEYS.pluginsCatalog,
  STUDIO_QUERY_KEYS.configMasked,
] as const

/**
 * Invalidate LLM model inventory, dynamic schema options, agent onboarding status,
 * plugin details/catalog, and masked config caches in parallel after model or provider mutations.
 *
 * @param queryClient - Active TanStack QueryClient instance.
 */
export async function invalidateModelAndAgentConfigQueries(
  queryClient: QueryClient,
): Promise<void> {
  await Promise.all(
    MODEL_AND_AGENT_CONFIG_QUERY_KEYS.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  )
}

/** Options accepted when constructing a {@link ControlPlaneRpcClient}. */
export interface RpcClientOptions {
  /** Optional deployment sub-path prefix (e.g. `'/admin'`); defaults to `''`. */
  readonly basePath?: string
  /** Optional fetch implementation override for deterministic testing. */
  readonly fetchFn?: typeof fetch
}

/** Structured error thrown by {@link ControlPlaneRpcClient} on non-OK HTTP or RPC envelopes. */
export class RpcClientError extends Error {
  readonly status: number
  readonly code: string
  readonly isRetryable: boolean
  readonly requestId?: string
  readonly details?: Readonly<Record<string, unknown>>

  /**
   * Construct a typed RPC client error capturing HTTP status, canonical error code,
   * retryability, and redacted server diagnostics.
   *
   * @param options - Structured error fields parsed from an HTTP or RPC failure envelope.
   */
  constructor(options: {
    readonly status: number
    readonly code: string
    readonly message: string
    readonly isRetryable: boolean
    readonly requestId?: string
    readonly details?: Readonly<Record<string, unknown>>
  }) {
    super(options.message)
    this.name = 'RpcClientError'
    this.status = options.status
    this.code = options.code
    this.isRetryable = options.isRetryable
    this.requestId = options.requestId
    this.details = options.details
  }
}

function matchesRpcError(error: unknown, status: number, code: string): error is RpcClientError {
  return error instanceof RpcClientError && (error.status === status || error.code === code)
}

/**
 * Check whether an error represents an optimistic concurrency conflict (`409 CONFIG_CONFLICT`).
 *
 * @param error - Unknown thrown error.
 * @returns `true` if the server rejected a stale `expectedRev`.
 */
export function isConfigConflictError(error: unknown): error is RpcClientError {
  return matchesRpcError(error, HTTP_STATUS_CONFLICT, ERROR_CODE_CONFIG_CONFLICT)
}

/**
 * Check whether an error represents an unavailable optional kernel service (`503`).
 *
 * @param error - Unknown thrown error.
 * @returns `true` if the target service (e.g. `db` or `filters`) is offline or reloading.
 */
export function isServiceUnavailableError(error: unknown): error is RpcClientError {
  return matchesRpcError(error, HTTP_STATUS_SERVICE_UNAVAILABLE, ERROR_CODE_SERVICE_UNAVAILABLE)
}

/**
 * Check whether an error represents missing or expired authentication (`401`).
 *
 * @param error - Unknown thrown error.
 * @returns `true` when the operator must sign in.
 */
export function isUnauthorizedError(error: unknown): error is RpcClientError {
  return matchesRpcError(error, HTTP_STATUS_UNAUTHORIZED, ERROR_CODE_UNAUTHORIZED)
}

/**
 * Check whether an error represents an RBAC permission refusal (`403 WEBUI_FORBIDDEN`).
 *
 * @param error - Unknown thrown error.
 * @returns `true` when an `observer` attempts an `owner`-only mutation.
 */
export function isForbiddenError(error: unknown): error is RpcClientError {
  return matchesRpcError(error, HTTP_STATUS_FORBIDDEN, ERROR_CODE_FORBIDDEN)
}

/**
 * Build an unauthenticated {@link AuthStatusResponse} preserving known server auth metadata
 * when recovering from a `401` session expiration without reloading the page.
 *
 * @param previous - Previously cached auth status snapshot, if any.
 * @returns Unauthenticated status snapshot triggering the inline login overlay.
 */
export function createUnauthenticatedStatus(previous?: AuthStatusResponse): AuthStatusResponse {
  return {
    authMode: previous?.authMode ?? DEFAULT_AUTH_MODE,
    isBootstrapPending: previous?.isBootstrapPending ?? false,
    isAuthenticated: false,
    principal: null,
  }
}

/**
 * Resolve the normalized deployment sub-path injected by `@elysia-ai/webui` (`window.__ELYSIA_BASE_PATH__`).
 *
 * @returns Normalized base path prefix (e.g. `'/admin'`) or `''` for root deployments.
 */
export function resolveRuntimeBasePath(): string {
  const injected = (globalThis as { readonly __ELYSIA_BASE_PATH__?: unknown }).__ELYSIA_BASE_PATH__
  return typeof injected === 'string' ? normalizeBasePath(injected) : ''
}

function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath || basePath === '/') return ''
  return basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
}

function buildFallbackErrorCode(status: number): string {
  return STATUS_TO_ERROR_CODE[status] ?? `${HTTP_ERROR_CODE_PREFIX}${String(status)}`
}

async function parseJsonSafely(response: Response): Promise<unknown> {
  const responseText = await response.text()
  if (responseText.trim().length === 0) return null
  try {
    return JSON.parse(responseText)
  } catch {
    return null
  }
}

interface StructuredRpcErrorEnvelope {
  readonly requestId?: string
  readonly error?: {
    readonly code?: string
    readonly message?: string
    readonly retryable?: boolean
    readonly details?: Readonly<Record<string, unknown>>
  }
}

function extractRpcError(status: number, body: unknown, fallbackMessage: string): RpcClientError {
  const envelope =
    body !== null && typeof body === 'object' && 'error' in body
      ? (body as StructuredRpcErrorEnvelope)
      : null
  const errorPayload = envelope?.error
  if (
    errorPayload &&
    typeof errorPayload.code === 'string' &&
    typeof errorPayload.message === 'string'
  ) {
    return new RpcClientError({
      status,
      code: errorPayload.code,
      message: errorPayload.message,
      isRetryable: Boolean(errorPayload.retryable) || status === HTTP_STATUS_SERVICE_UNAVAILABLE,
      requestId: envelope.requestId,
      details: errorPayload.details,
    })
  }
  return new RpcClientError({
    status,
    code: buildFallbackErrorCode(status),
    message: fallbackMessage,
    isRetryable: status === HTTP_STATUS_SERVICE_UNAVAILABLE,
  })
}

/** Strongly typed HTTP RPC & auth client targeting the `@elysia-ai/webui` control plane. */
export interface ControlPlaneRpcClient {
  /** Invoke any built-in strongly typed `POST /api/rpc/:namespace/:method` endpoint. */
  call<TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
    signal?: AbortSignal,
  ): Promise<BuiltinRpcContractMap[TKey]['output']>
  /**
   * Invoke an arbitrary `<namespace>/<method>` control plane RPC (including plugin-registered
   * endpoints referenced by declarative `<SchemaForm />` actions/optionsSource or custom plugin UIs).
   */
  callRaw?(
    rpcKey: string,
    input: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown>
  /** Query current authentication status (`GET /api/auth/status`). */
  getAuthStatus(signal?: AbortSignal): Promise<AuthStatusResponse>
  /** Sign in with password or bootstrap/API token (`POST /api/auth/login`). */
  login(payload: AuthLoginRequest): Promise<AuthLoginResponse>
  /** Sign out and clear the HttpOnly session cookie (`POST /api/auth/logout`). */
  logout(): Promise<void>
  /** Fetch the capability self-awareness manifest (`GET /api/manifest`). */
  getManifest(signal?: AbortSignal): Promise<RpcManifest>
}

async function executeJsonRequest<TResult>(
  fetchImpl: typeof fetch,
  url: string,
  method: 'GET' | 'POST',
  body?: unknown,
  signal?: AbortSignal,
): Promise<TResult> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': JSON_CONTENT_TYPE } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    })
  } catch (error) {
    throw new RpcClientError({
      status: HTTP_STATUS_NETWORK_FAILURE,
      code: ERROR_CODE_NETWORK_FAILURE,
      message: error instanceof Error ? error.message : DEFAULT_NETWORK_ERROR_MESSAGE,
      isRetryable: true,
    })
  }

  const parsedBody = await parseJsonSafely(response)
  if (!response.ok) {
    throw extractRpcError(
      response.status,
      parsedBody,
      response.statusText || DEFAULT_RPC_ERROR_MESSAGE,
    )
  }
  return parsedBody as TResult
}

function resolveStatusFromEnvelopeCode(code: string): number {
  return ERROR_CODE_TO_STATUS[code] ?? HTTP_STATUS_BAD_REQUEST
}

async function invokeRpcRequest<TOutput>(
  fetchImpl: typeof fetch,
  prefix: string,
  rpcKey: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<TOutput> {
  const envelope = await executeJsonRequest<RpcResponse<TOutput>>(
    fetchImpl,
    `${prefix}${RPC_BASE_SEGMENT}${rpcKey}`,
    'POST',
    input,
    signal,
  )
  if (!envelope.ok) {
    const inferredStatus = resolveStatusFromEnvelopeCode(envelope.error.code)
    throw extractRpcError(inferredStatus, envelope, envelope.error.message)
  }
  return envelope.result
}

/**
 * Create a strongly typed HTTP RPC client carrying `credentials: 'same-origin'` on every call.
 *
 * @param options - Optional base path and custom `fetch` implementation.
 * @returns Configured {@link ControlPlaneRpcClient}.
 */
export function createRpcClient(options: RpcClientOptions = {}): ControlPlaneRpcClient {
  const prefix =
    options.basePath !== undefined ? normalizeBasePath(options.basePath) : resolveRuntimeBasePath()
  const fetchImpl = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init))

  return {
    call: (rpcKey, input, signal) => invokeRpcRequest(fetchImpl, prefix, rpcKey, input, signal),
    callRaw: (rpcKey, input, signal) =>
      invokeRpcRequest<unknown>(fetchImpl, prefix, rpcKey, input, signal),
    getAuthStatus: (signal) =>
      executeJsonRequest<AuthStatusResponse>(
        fetchImpl,
        `${prefix}${AUTH_STATUS_PATH}`,
        'GET',
        undefined,
        signal,
      ),
    login: (payload) =>
      executeJsonRequest<AuthLoginResponse>(
        fetchImpl,
        `${prefix}${AUTH_LOGIN_PATH}`,
        'POST',
        payload,
      ),
    logout: async () => {
      await executeJsonRequest<unknown>(fetchImpl, `${prefix}${AUTH_LOGOUT_PATH}`, 'POST', {})
    },
    getManifest: (signal) =>
      executeJsonRequest<RpcManifest>(
        fetchImpl,
        `${prefix}${MANIFEST_PATH}`,
        'GET',
        undefined,
        signal,
      ),
  }
}

/**
 * Invoke a dynamic `<namespace>/<method>` RPC through a {@link ControlPlaneRpcClient},
 * falling back to `client.call` when a test mock omits `callRaw`.
 *
 * @param client - Active control plane RPC client.
 * @param rpcKey - `<namespace>/<method>` endpoint identifier.
 * @param input - JSON-serializable input payload.
 * @param signal - Optional cancellation signal.
 * @returns Resolved RPC result payload.
 */
export function invokeClientRawRpc(
  client: ControlPlaneRpcClient,
  rpcKey: string,
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (typeof client.callRaw === 'function') {
    return signal !== undefined
      ? client.callRaw(rpcKey, input, signal)
      : client.callRaw(rpcKey, input)
  }
  return signal !== undefined
    ? client.call(
        rpcKey as BuiltinRpcKey,
        input as BuiltinRpcContractMap[BuiltinRpcKey]['input'],
        signal,
      )
    : client.call(rpcKey as BuiltinRpcKey, input as BuiltinRpcContractMap[BuiltinRpcKey]['input'])
}

/** Shared default HTTP RPC client targeting the current browser origin. */
export const defaultRpcClient: ControlPlaneRpcClient = createRpcClient()
