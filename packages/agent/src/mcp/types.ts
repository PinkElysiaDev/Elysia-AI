import {
  type Disposable,
  ElysiaError,
  ErrorDomain,
  HotReloadLevel,
  isPlainRecord,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import type { ToolEntry, ToolLogger } from '../tools/types.ts'

const MIN_NON_EMPTY_LENGTH = 1
const MIN_CALL_TIMEOUT_MS = 1_000
const MAX_CALL_TIMEOUT_MS = 300_000
const MIN_RECONNECT_ATTEMPTS = 0
const MAX_RECONNECT_ATTEMPTS = 20
const HTTP_STATUS_BAD_GATEWAY = 502
const UNKNOWN_JSONRPC_ERROR_CODE = -1

/** JSON-RPC protocol version identifier required by MCP transports. */
export const JSONRPC_VERSION = '2.0' as const

/** MCP protocol version negotiated during `initialize`. */
export const MCP_PROTOCOL_VERSION = '2025-03-26' as const

/** Client identifier sent in MCP `initialize` handshakes. */
export const MCP_CLIENT_NAME = 'elysia-ai-agent' as const

/** Client version sent in MCP `initialize` handshakes. */
export const MCP_CLIENT_VERSION = '0.1.0' as const

/** Canonical MCP JSON-RPC method and notification names. */
export const McpMethod = {
  INITIALIZE: 'initialize',
  INITIALIZED_NOTIFICATION: 'notifications/initialized',
  CANCELLED_NOTIFICATION: 'notifications/cancelled',
  TOOLS_LIST: 'tools/list',
  TOOLS_CALL: 'tools/call',
  TOOLS_LIST_CHANGED: 'notifications/tools/list_changed',
} as const

/** Union of standard {@link McpMethod} strings. */
export type McpMethod = (typeof McpMethod)[keyof typeof McpMethod]

/** Default MCP tool invocation timeout in milliseconds. */
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 45_000

/** Default maximum reconnect attempts before entering `degraded` state. */
export const DEFAULT_MCP_MAX_RECONNECT_ATTEMPTS = 8

/** Default graceful shutdown window for closing MCP transports and child processes. */
export const DEFAULT_MCP_SHUTDOWN_GRACE_MS = 5_000

/** Valid MCP server identifier syntax (must not contain `__`). */
export const MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** Double-underscore separator reserved for `mcp__<serverId>__<toolName>`. */
export const MCP_NAMESPACE_SEPARATOR = '__' as const

/**
 * Supported MCP transport protocols.
 */
export const McpTransportType = {
  STDIO: 'stdio',
  STREAMABLE_HTTP: 'streamable_http',
} as const

/** Union of valid {@link McpTransportType} string values. */
export type McpTransportType = (typeof McpTransportType)[keyof typeof McpTransportType]

/**
 * MCP connection pooling and session isolation mode.
 */
export const McpIsolationMode = {
  /** Single shared long-lived connection reused across all sessions in the workspace (default). */
  WORKSPACE: 'workspace',
  /** Dedicated connection per active session with idle TTL eviction. */
  PER_SESSION: 'per_session',
} as const

/** Union of valid {@link McpIsolationMode} string values. */
export type McpIsolationMode = (typeof McpIsolationMode)[keyof typeof McpIsolationMode]

/**
 * Runtime lifecycle states reported by {@link McpServerStatus}.
 */
export const McpServerState = {
  CONNECTING: 'connecting',
  READY: 'ready',
  RECONNECTING: 'reconnecting',
  DEGRADED: 'degraded',
  STOPPED: 'stopped',
} as const

/** Union of valid {@link McpServerState} string values. */
export type McpServerState = (typeof McpServerState)[keyof typeof McpServerState]

/**
 * Authoritative error codes owned by the MCP client, transports, and atomic swap engine.
 */
export const McpErrorCode = {
  /** MCP server configuration is invalid or missing transport-specific fields. */
  INVALID_CONFIG: 'MCP_INVALID_CONFIG',
  /** Underlying stdio process or HTTP endpoint failed to communicate. */
  TRANSPORT_ERROR: 'MCP_TRANSPORT_ERROR',
  /** Transport closed before an in-flight request completed. */
  TRANSPORT_CLOSED: 'MCP_TRANSPORT_CLOSED',
  /** MCP JSON-RPC request exceeded its configured timeout. */
  REQUEST_TIMEOUT: 'MCP_REQUEST_TIMEOUT',
  /** Peer returned malformed JSON-RPC or invalid MCP payload. */
  PROTOCOL_ERROR: 'MCP_PROTOCOL_ERROR',
  /** Streamable HTTP target URL was blocked by SSRF protections. */
  SSRF_BLOCKED: 'MCP_SSRF_BLOCKED',
  /** Referenced MCP server ID is not registered in the manager. */
  SERVER_NOT_FOUND: 'MCP_SERVER_NOT_FOUND',
  /** Staged MCP generation collided with an existing tool or had duplicate names. */
  SWAP_CONFLICT: 'MCP_SWAP_CONFLICT',
  /** Staged MCP generation contained an invalid tool JSON Schema. */
  SWAP_INVALID_SCHEMA: 'MCP_SWAP_INVALID_SCHEMA',
  /** Remote MCP tool call returned a JSON-RPC error or failed execution. */
  TOOL_CALL_FAILED: 'MCP_TOOL_CALL_FAILED',
} as const

/** Union of valid {@link McpErrorCode} string values. */
export type McpErrorCode = (typeof McpErrorCode)[keyof typeof McpErrorCode]

/**
 * Validation issue classification emitted when a staged MCP generation is rolled back.
 */
export const McpSwapIssueCode = {
  INVALID_NAME: 'INVALID_NAME',
  DUPLICATE_IN_BATCH: 'DUPLICATE_IN_BATCH',
  CONFLICT_WITH_EXISTING: 'CONFLICT_WITH_EXISTING',
  INVALID_SCHEMA: 'INVALID_SCHEMA',
  STALE_GENERATION: 'STALE_GENERATION',
} as const

/** Union of valid {@link McpSwapIssueCode} values. */
export type McpSwapIssueCode = (typeof McpSwapIssueCode)[keyof typeof McpSwapIssueCode]

/**
 * Structured logger interface accepted by MCP transports, swapper, and manager.
 */
export type McpLogger = ToolLogger

/**
 * Declarative configuration for a single MCP server managed by {@link McpManagerApi}.
 */
export interface McpServerConfig {
  /** Stable server identifier used in `mcp__<id>__<tool>` namespacing. */
  readonly id: string
  /** Transport protocol (`stdio` local child process or `streamable_http` remote endpoint). */
  readonly transport: McpTransportType
  /** Executable command for `stdio` servers. */
  readonly command?: string
  /** Command arguments for `stdio` servers. */
  readonly args?: readonly string[]
  /** Explicit per-server environment variables merged over the strict allowlist (`stdio`). */
  readonly env?: Readonly<Record<string, string>>
  /** Optional working directory for `stdio` child processes. */
  readonly cwd?: string
  /** Target HTTP/HTTPS endpoint URL for `streamable_http` servers. */
  readonly url?: string
  /** Static HTTP headers for `streamable_http` servers. */
  readonly headers?: Readonly<Record<string, string>>
  /** Connection sharing mode (`workspace` shared pool by default). */
  readonly isolation: McpIsolationMode
  /** When `true`, registered MCP tools are marked `deferred: true` for `tool_search`. */
  readonly deferredTools: boolean
  /** Whether this server is enabled on startup. */
  readonly enabled: boolean
  /** Optional per-server request timeout override in milliseconds. */
  readonly timeoutMs?: number
  /** Explicit opt-in allowing loopback/private network targets on `streamable_http` (defaults to `false`). */
  readonly allowPrivateNetwork?: boolean
}

/**
 * Top-level MCP subsystem configuration.
 */
export interface McpConfig {
  readonly servers: readonly McpServerConfig[]
  readonly callTimeoutMs: number
  readonly maxReconnectAttempts: number
}

/**
 * Zod v4 schema validating a single {@link McpServerConfig} entry.
 */
export const McpServerConfigSchema = z
  .object({
    id: z
      .string()
      .regex(MCP_SERVER_ID_PATTERN)
      .refine((id) => !id.includes(MCP_NAMESPACE_SEPARATOR), {
        message: `MCP 服务器标识不能包含 "${MCP_NAMESPACE_SEPARATOR}"`,
      })
      .meta({
        title: '服务器标识',
        description:
          '唯一标识，用于生成 mcp__<id>__<tool> 工具前缀（仅允许小写字母、数字、-、_，不可包含 __）',
        placeholder: 'filesystem',
      }),
    transport: z.enum([McpTransportType.STDIO, McpTransportType.STREAMABLE_HTTP]).meta({
      title: '传输方式',
      description: '选择本地子进程 stdio 或远端 Streamable HTTP 接入',
      widget: 'segmented',
    }),
    command: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({
        title: '启动命令',
        description: 'stdio 模式下执行的本地命令（如 npx、uvx、node）',
        placeholder: 'npx',
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STDIO },
      }),
    args: z
      .array(z.string())
      .default([])
      .meta({
        title: '命令参数',
        description: '传递给 stdio 子进程的命令行参数列表',
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STDIO },
      }),
    env: z
      .record(z.string(), z.string())
      .optional()
      .meta({
        title: '环境变量',
        description: `注入给子进程的额外环境变量（敏感值请引用 \${secret:*} 或 \${env:*}）`,
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STDIO },
      }),
    cwd: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({
        title: '工作目录',
        description: '可选的 stdio 子进程启动工作目录',
        advanced: true,
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STDIO },
      }),
    url: z
      .string()
      .url()
      .optional()
      .meta({
        title: '远端端点 URL',
        description: 'Streamable HTTP MCP 服务器完整访问地址',
        placeholder: 'https://mcp.example.com/mcp',
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STREAMABLE_HTTP },
      }),
    headers: z
      .record(z.string(), z.string())
      .optional()
      .meta({
        title: '自定义请求头',
        description: `附加在 Streamable HTTP 请求上的自定义 Header（敏感令牌请引用 \${secret:*}）`,
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STREAMABLE_HTTP },
      }),
    isolation: z
      .enum([McpIsolationMode.WORKSPACE, McpIsolationMode.PER_SESSION])
      .default(McpIsolationMode.WORKSPACE)
      .meta({
        title: '连接隔离模式',
        description: 'workspace 共享长连接池；per_session 按会话独立隔离连接',
        widget: 'segmented',
        advanced: true,
      }),
    deferredTools: z.boolean().default(true).meta({
      title: '延迟发现工具（tool_search）',
      description: '开启后按需通过 tool_search 暴露工具，显著降低 Prompt Token 占用',
    }),
    enabled: z.boolean().default(true).meta({
      title: '启用此服务器',
      description: '关闭后将在启动与重载时跳过该 MCP 服务器',
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
    timeoutMs: z.number().int().min(MIN_CALL_TIMEOUT_MS).max(MAX_CALL_TIMEOUT_MS).optional().meta({
      title: '单次调用超时',
      description: '覆盖全局 MCP 工具调用超时阈值',
      unit: 'ms',
      advanced: true,
    }),
    allowPrivateNetwork: z
      .boolean()
      .optional()
      .meta({
        title: '允许访问回环 / 内网地址',
        description: '仅当 Streamable HTTP 服务器部署在本机或可信局域网时开启',
        advanced: true,
        visibleWhen: { field: 'transport', op: 'eq', value: McpTransportType.STREAMABLE_HTTP },
      }),
  })
  .strict()
  .meta({
    title: 'MCP 服务器配置',
  })

/**
 * Zod v4 schema validating top-level MCP configuration with `.prefault({})`-safe defaults.
 */
export const McpConfigSchema = z
  .object({
    servers: z.array(McpServerConfigSchema).default([]).meta({
      title: 'MCP 服务器列表',
      description: '声明要挂载的外部 stdio 或 Streamable HTTP MCP 工具服务器',
      group: 'servers',
    }),
    callTimeoutMs: z
      .number()
      .int()
      .min(MIN_CALL_TIMEOUT_MS)
      .max(MAX_CALL_TIMEOUT_MS)
      .default(DEFAULT_MCP_CALL_TIMEOUT_MS)
      .meta({
        title: '全局调用超时',
        description: '单个 MCP 工具调用的默认最大等待时长',
        unit: 'ms',
        group: 'reliability',
        advanced: true,
      }),
    maxReconnectAttempts: z
      .number()
      .int()
      .min(MIN_RECONNECT_ATTEMPTS)
      .max(MAX_RECONNECT_ATTEMPTS)
      .default(DEFAULT_MCP_MAX_RECONNECT_ATTEMPTS)
      .meta({
        title: '最大断线重连次数',
        description: '传输断开后指数退避重试上限，超过后进入降级状态',
        group: 'reliability',
        advanced: true,
      }),
  })
  .strict()
  .meta({
    title: 'MCP 外部工具接入配置',
    description: '管理 stdio 与 Streamable HTTP 外部 MCP 工具服务器及断线重连策略',
    uiGroups: [
      { id: 'servers', title: '服务器列表', description: '添加并管理外部 MCP 服务器连接' },
      {
        id: 'reliability',
        title: '超时与重连策略',
        description: '全局工具调用超时与断线重试上限',
        collapsed: true,
      },
    ],
  })

/**
 * Live diagnostic status snapshot for a configured MCP server.
 */
export interface McpServerStatus {
  /** Configured server identifier. */
  readonly id: string
  /** Current connection lifecycle state. */
  readonly state: McpServerState
  /** Currently active committed tool generation (`0` before initial swap). */
  readonly generation: number
  /** Number of tools currently active in `ToolRegistry` for this server. */
  readonly toolCount: number
  /** Most recent diagnostic error message when reconnecting or degraded. */
  readonly lastError?: string
}

/** Valid JSON-RPC 2.0 request identifier types. */
export type JsonRpcId = string | number

/** JSON-RPC 2.0 outbound request frame. */
export interface JsonRpcRequest {
  readonly jsonrpc: typeof JSONRPC_VERSION
  readonly id: JsonRpcId
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

/** JSON-RPC 2.0 notification frame (carries no `id`). */
export interface JsonRpcNotification {
  readonly jsonrpc: typeof JSONRPC_VERSION
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

/** JSON-RPC 2.0 structured error payload. */
export interface JsonRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

/** JSON-RPC 2.0 successful response frame. */
export interface JsonRpcSuccessResponse {
  readonly jsonrpc: typeof JSONRPC_VERSION
  readonly id: JsonRpcId
  readonly result: unknown
}

/** JSON-RPC 2.0 error response frame. */
export interface JsonRpcErrorResponse {
  readonly jsonrpc: typeof JSONRPC_VERSION
  readonly id: JsonRpcId | null
  readonly error: JsonRpcErrorObject
}

/** Union of JSON-RPC 2.0 response frames. */
export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

/**
 * Inbound MCP server notification delivered to transport listeners.
 */
export interface McpNotification {
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

/**
 * Optional safety/behavior hints advertised by an MCP server on a tool descriptor.
 */
export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

/**
 * Tool descriptor returned by an MCP server's `tools/list` response.
 */
export interface McpToolDescriptor {
  /** Raw tool name declared by the remote MCP server (unqualified). */
  readonly name: string
  /** Optional human- and model-readable tool description. */
  readonly description?: string
  /** JSON Schema object describing the tool's input arguments. */
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** Optional MCP tool safety annotations. */
  readonly annotations?: McpToolAnnotations
}

/**
 * Single content block returned by an MCP `tools/call` response.
 */
export interface McpToolCallContentItem {
  readonly type: string
  readonly text?: string
  readonly mimeType?: string
  readonly data?: string
  readonly uri?: string
}

/**
 * Structured result returned by an MCP `tools/call` invocation.
 */
export interface McpToolCallResult {
  readonly content: readonly McpToolCallContentItem[]
  readonly isError?: boolean
}

/**
 * Per-invocation metadata and cancellation context forwarded to {@link McpTransport.callTool}.
 */
export interface McpToolCallMeta {
  /** Calling Agent session ID (for workspace-shared isolation metadata or per-session routing). */
  readonly sessionId?: string
  /** Active Turn ID for correlation. */
  readonly turnId?: string
  /** Active tool call ID for correlation. */
  readonly toolCallId?: string
  /** Cancellation signal propagating turn abort and tool timeout. */
  readonly signal?: AbortSignal
  /** Optional per-call timeout override in milliseconds. */
  readonly timeoutMs?: number
}

/**
 * Transport-agnostic MCP client contract implemented by `stdio` and Streamable HTTP transports.
 */
export interface McpTransport {
  /** Owning MCP server identifier. */
  readonly serverId: string
  /** Whether the transport currently holds an initialized connection. */
  readonly isConnected: boolean
  /** Establish the transport connection and complete MCP `initialize` handshake. */
  connect(signal?: AbortSignal): Promise<void>
  /** Fetch the full list of tool descriptors advertised by the MCP server. */
  listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]>
  /** Invoke a single remote MCP tool by its raw server-local name. */
  callTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    meta?: McpToolCallMeta,
  ): Promise<McpToolCallResult>
  /** Subscribe to asynchronous server notifications (such as `notifications/tools/list_changed`). */
  onNotification(handler: (notification: McpNotification) => void): Disposable
  /** Subscribe to unexpected transport disconnects for automatic reconnect scheduling. */
  onClose(handler: (reason?: Error) => void): Disposable
  /** Gracefully disconnect and release all underlying processes, timers, or HTTP sessions. */
  close(options?: { readonly graceMs?: number }): Promise<void>
}

/**
 * Validated, ready-to-register MCP tool bound inside a staged or committed generation snapshot.
 */
export interface McpStagedTool {
  /** Owning MCP server identifier. */
  readonly serverId: string
  /** Raw tool name advertised by the MCP server. */
  readonly originalName: string
  /** Canonical namespaced tool name formatted as `mcp__<serverId>__<originalName>`. */
  readonly qualifiedName: string
  /** Original descriptor received from `tools/list`. */
  readonly descriptor: McpToolDescriptor
  /** Compiled {@link ToolEntry} ready for atomic installation into `ToolRegistry`. */
  readonly entry: ToolEntry<Record<string, unknown>, Record<string, unknown>>
}

/**
 * Immutable snapshot representing a validated tool generation for one MCP server.
 */
export interface McpGenerationSnapshot {
  /** Owning MCP server identifier. */
  readonly serverId: string
  /** Monotonically increasing generation counter (`1, 2, 3, ...`). */
  readonly generation: number
  /** UTC millisecond timestamp when this snapshot was staged or committed. */
  readonly committedAt: number
  /** Ordered list of validated tools belonging to this generation. */
  readonly tools: readonly McpStagedTool[]
  /** Fast lookup set of canonical qualified tool names in this generation. */
  readonly toolNames: ReadonlySet<string>
}

/**
 * Single pre-check failure recorded during Phase 1 MCP generation staging.
 */
export interface McpSwapValidationIssue {
  /** Raw tool name that failed validation. */
  readonly toolName: string
  /** Qualified `mcp__<server>__<tool>` name if formable. */
  readonly qualifiedName?: string
  /** Machine-readable validation issue category. */
  readonly code: McpSwapIssueCode
  /** Human-readable explanation of the conflict or schema error. */
  readonly reason: string
}

/**
 * Outcome returned by two-phase generational atomic swap operations.
 */
export type McpSwapResult =
  | {
      readonly ok: true
      readonly serverId: string
      readonly generation: number
      readonly previousGeneration: number
      readonly toolCount: number
      readonly snapshot: McpGenerationSnapshot
    }
  | {
      readonly ok: false
      readonly serverId: string
      readonly attemptedGeneration: number
      readonly activeGeneration: number
      readonly rolledBack: true
      readonly issues: readonly McpSwapValidationIssue[]
    }

/**
 * Public MCP server lifecycle and generational refresh contract exposed on `ctx.agent.mcp`.
 */
export interface McpManagerApi {
  /** List diagnostic status snapshots for all configured MCP servers. */
  listServers(): readonly McpServerStatus[]
  /** Return whether `serverId` currently has a staged generation awaiting a turn boundary. */
  hasPendingSwap?(serverId: string): boolean
  /** Re-fetch tools from `serverId` and apply a two-phase generational atomic swap. */
  reloadServer(serverId: string): Promise<McpSwapResult>
  /** Mark entry into an active Agent turn; returns an idempotent release hook flushing staged swaps. */
  beginTurn?(): () => void
  /** Commit any staged `tools/list_changed` generations queued during active turns. */
  notifyTurnBoundary(): Promise<readonly McpSwapResult[]>
  /** Gracefully disconnect all transports, cancel reconnect timers, and unregister all MCP tools. */
  shutdownAll(options?: { readonly graceMs?: number }): Promise<void>
}

/** Canonical SPI alias for {@link McpManagerApi} attached via `ctx.agent.attachMcpProvider()`. */
export type McpProvider = McpManagerApi

/**
 * Construct a structured {@link ElysiaError} in the `tool` domain for MCP subsystem failures.
 *
 * @param code - Canonical {@link McpErrorCode}.
 * @param message - Diagnostic error description.
 * @param options - Optional HTTP status, retryability flag, details, and cause.
 * @returns Newly constructed {@link ElysiaError}.
 */
export function createMcpError(
  code: McpErrorCode,
  message: string,
  options: {
    readonly httpStatus?: number
    readonly retryable?: boolean
    readonly details?: Readonly<Record<string, unknown>>
    readonly cause?: unknown
  } = {},
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.TOOL,
    message,
    httpStatus: options.httpStatus ?? HTTP_STATUS_BAD_GATEWAY,
    retryable: options.retryable ?? false,
    details: options.details,
    cause: options.cause,
  })
}

/**
 * Build the canonical MCP `initialize` JSON-RPC request parameters.
 *
 * @returns Frozen `initialize` parameter payload.
 */
export function buildMcpInitializeParams(): Readonly<Record<string, unknown>> {
  return Object.freeze({
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: Object.freeze({}),
    clientInfo: Object.freeze({
      name: MCP_CLIENT_NAME,
      version: MCP_CLIENT_VERSION,
    }),
  })
}

/**
 * Build normalized MCP `tools/call` JSON-RPC request parameters with optional `_meta` correlation.
 *
 * @param toolName - Raw server-local MCP tool name.
 * @param args - Validated tool input object.
 * @param meta - Optional session/turn/call correlation metadata.
 * @returns Request params object suitable for `tools/call`.
 */
export function buildMcpCallToolParams(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  meta?: McpToolCallMeta,
): Readonly<Record<string, unknown>> {
  const callMeta: Record<string, unknown> = {}
  if (meta?.sessionId !== undefined) callMeta.sessionId = meta.sessionId
  if (meta?.turnId !== undefined) callMeta.turnId = meta.turnId
  if (meta?.toolCallId !== undefined) callMeta.toolCallId = meta.toolCallId

  if (Object.keys(callMeta).length === 0) {
    return { name: toolName, arguments: args }
  }
  return { name: toolName, arguments: args, _meta: callMeta }
}

/**
 * Convert a raw JSON-RPC error object into a structured {@link ElysiaError}.
 *
 * @param serverId - Owning MCP server identifier.
 * @param method - JSON-RPC method that failed.
 * @param rawError - Untyped JSON-RPC `error` object.
 * @returns Structured {@link ElysiaError} with `MCP_TOOL_CALL_FAILED`.
 */
export function createMcpJsonRpcError(
  serverId: string,
  method: string,
  rawError: Readonly<Record<string, unknown>>,
): ElysiaError {
  const rpcError: JsonRpcErrorObject = {
    code: typeof rawError.code === 'number' ? rawError.code : UNKNOWN_JSONRPC_ERROR_CODE,
    message: typeof rawError.message === 'string' ? rawError.message : 'Unknown JSON-RPC error',
    data: rawError.data,
  }
  return createMcpError(
    McpErrorCode.TOOL_CALL_FAILED,
    `MCP server "${serverId}" returned JSON-RPC error ${String(rpcError.code)} for "${method}": ${rpcError.message}`,
    {
      details: { serverId, method, rpcCode: rpcError.code, rpcData: rpcError.data },
    },
  )
}

function parseOptionalAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!isPlainRecord(raw)) return undefined
  return Object.freeze({
    readOnlyHint: typeof raw.readOnlyHint === 'boolean' ? raw.readOnlyHint : undefined,
    destructiveHint: typeof raw.destructiveHint === 'boolean' ? raw.destructiveHint : undefined,
    idempotentHint: typeof raw.idempotentHint === 'boolean' ? raw.idempotentHint : undefined,
    openWorldHint: typeof raw.openWorldHint === 'boolean' ? raw.openWorldHint : undefined,
  })
}

/**
 * Parse a raw MCP `tools/list` result object into normalized {@link McpToolDescriptor} entries
 * and an optional pagination cursor.
 *
 * Intentionally preserves raw `inputSchema` values verbatim so Phase 1 atomic swap staging
 * can detect and reject invalid schemas deterministically rather than masking them.
 *
 * @param rawResult - Untyped JSON-RPC `result` returned by `tools/list`.
 * @param serverId - Server identifier for diagnostic error context.
 * @returns Parsed descriptors and optional `nextCursor`.
 * @throws {ElysiaError} With `MCP_PROTOCOL_ERROR` if `tools` is not an array.
 */
export function parseMcpToolsListPage(
  rawResult: unknown,
  serverId: string,
): { readonly tools: readonly McpToolDescriptor[]; readonly nextCursor?: string } {
  if (!isPlainRecord(rawResult) || !Array.isArray(rawResult.tools)) {
    throw createMcpError(
      McpErrorCode.PROTOCOL_ERROR,
      `MCP server "${serverId}" returned invalid tools/list response: missing "tools" array`,
      { details: { serverId } },
    )
  }

  const tools: McpToolDescriptor[] = []
  for (const rawTool of rawResult.tools) {
    if (!isPlainRecord(rawTool)) {
      throw createMcpError(
        McpErrorCode.PROTOCOL_ERROR,
        `MCP server "${serverId}" returned a non-object tool entry in tools/list`,
        { details: { serverId } },
      )
    }
    tools.push(
      Object.freeze({
        name: typeof rawTool.name === 'string' ? rawTool.name : '',
        description: typeof rawTool.description === 'string' ? rawTool.description : undefined,
        inputSchema: rawTool.inputSchema as Readonly<Record<string, unknown>>,
        annotations: parseOptionalAnnotations(rawTool.annotations),
      }),
    )
  }

  const nextCursor =
    typeof rawResult.nextCursor === 'string' && rawResult.nextCursor.length > 0
      ? rawResult.nextCursor
      : undefined
  return { tools: Object.freeze(tools), nextCursor }
}

/**
 * Parse a raw MCP `tools/call` JSON-RPC result into a normalized {@link McpToolCallResult}.
 *
 * @param rawResult - Untyped JSON-RPC `result` returned by `tools/call`.
 * @param serverId - Owning server identifier for error diagnostics.
 * @param toolName - Invoked tool name for error diagnostics.
 * @returns Normalized {@link McpToolCallResult}.
 */
export function parseMcpToolCallResult(
  rawResult: unknown,
  serverId: string,
  toolName: string,
): McpToolCallResult {
  if (!isPlainRecord(rawResult) || !Array.isArray(rawResult.content)) {
    throw createMcpError(
      McpErrorCode.PROTOCOL_ERROR,
      `MCP server "${serverId}" returned invalid tools/call result for "${toolName}"`,
      { details: { serverId, toolName } },
    )
  }

  const items: McpToolCallContentItem[] = []
  for (const rawItem of rawResult.content) {
    if (!isPlainRecord(rawItem) || typeof rawItem.type !== 'string') continue
    items.push(
      Object.freeze({
        type: rawItem.type,
        text: typeof rawItem.text === 'string' ? rawItem.text : undefined,
        mimeType: typeof rawItem.mimeType === 'string' ? rawItem.mimeType : undefined,
        data: typeof rawItem.data === 'string' ? rawItem.data : undefined,
        uri: typeof rawItem.uri === 'string' ? rawItem.uri : undefined,
      }),
    )
  }

  return Object.freeze({
    content: Object.freeze(items),
    isError: rawResult.isError === true,
  })
}
