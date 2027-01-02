/**
 * Pure browser-safe control plane domain types shared between `@elysia-ai/webui`
 * and `@elysia-ai/webui-client`.
 *
 * Strictly zero Node built-ins, Zod runtime imports, or server package imports.
 */

/** Protocol contract schema version for `@elysia-ai/webui/contracts`. */
export const WEBUI_CONTRACTS_VERSION = 1 as const

/** Control plane RBAC principal roles (`owner` has full read/write; `observer` is read-only). */
export const WebuiRole = {
  /** Administrator with full configuration, secret, plugin, and approval write privileges. */
  OWNER: 'owner',
  /** Read-only observer limited to side-effect-free inspection and live streams. */
  OBSERVER: 'observer',
} as const

/** Union of control plane RBAC role identifiers. */
export type WebuiRole = (typeof WebuiRole)[keyof typeof WebuiRole]

/** Authentication modes accepted by the control plane gateway. */
export const WebuiAuthMode = {
  /** Bearer token authentication only. */
  TOKEN: 'token',
  /** HttpOnly signed session cookie authentication only. */
  COOKIE: 'cookie',
  /** Accept both session cookies and bearer API tokens. */
  BOTH: 'both',
} as const

/** Union of control plane authentication modes. */
export type WebuiAuthMode = (typeof WebuiAuthMode)[keyof typeof WebuiAuthMode]

/** Canonical machine-readable error codes emitted by `@elysia-ai/webui`. */
export const WebuiErrorCode = {
  UNAUTHORIZED: 'WEBUI_UNAUTHORIZED',
  FORBIDDEN: 'WEBUI_FORBIDDEN',
  ORIGIN_REJECTED: 'WEBUI_ORIGIN_REJECTED',
  PUBLIC_PATH_FORBIDDEN: 'WEBUI_PUBLIC_PATH_FORBIDDEN',
  ROUTE_PATH_FORBIDDEN: 'WEBUI_ROUTE_PATH_FORBIDDEN',
  RPC_METHOD_NOT_FOUND: 'WEBUI_RPC_METHOD_NOT_FOUND',
  NOT_FOUND: 'WEBUI_NOT_FOUND',
  RPC_INVALID_INPUT: 'WEBUI_RPC_INVALID_INPUT',
  RPC_INVALID_OUTPUT: 'WEBUI_RPC_INVALID_OUTPUT',
  PAYLOAD_TOO_LARGE: 'WEBUI_PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'WEBUI_RATE_LIMITED',
  CONFIG_CONFLICT: 'CONFIG_CONFLICT',
  APPROVAL_CONFLICT: 'APPROVAL_CONFLICT',
  SERVICE_UNAVAILABLE: 'KERNEL_SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'WEBUI_INTERNAL_ERROR',
  CONFLICT: 'WEBUI_CONFLICT',
  NOT_IMPLEMENTED: 'WEBUI_NOT_IMPLEMENTED',
} as const

/** Union of canonical control plane error codes. */
export type WebuiErrorCode = (typeof WebuiErrorCode)[keyof typeof WebuiErrorCode]

/** Authenticated control plane operator identity attached to authorized requests. */
export interface WebuiPrincipal {
  /** Stable operator or API token identifier. */
  readonly id: string
  /** Display username or token label. */
  readonly username: string
  /** Assigned RBAC role governing fail-closed endpoint access. */
  readonly role: WebuiRole
  /** Credential channel used to authenticate the current request. */
  readonly authMode: 'cookie' | 'token'
}

/** Structured error payload returned by HTTP RPC and REST control plane endpoints. */
export interface WebuiErrorPayload {
  /** Stable machine-readable error code. */
  readonly code: string
  /** Redacted human-readable diagnostic message. */
  readonly message: string
  /** Whether automated callers may retry the operation without user intervention. */
  readonly retryable: boolean
  /** Optional correlation identifier for tracing server logs. */
  readonly requestId?: string
  /** Optional redacted structured context details. */
  readonly details?: Readonly<Record<string, unknown>>
}

/** Control plane availability state for a probed optional or required service. */
export type ControlPlaneServiceStatus = 'active' | 'loading' | 'unavailable'

/** Point-in-time health snapshot returned by `/healthz`, `/readyz`, and `system.health`. */
export interface ControlPlaneHealthSnapshot {
  /** Aggregate control plane readiness classification. */
  readonly status: 'ok' | 'degraded' | 'shutting_down'
  /** Unique process boot epoch identifier used to detect L2 restarts. */
  readonly serverEpoch: string
  /** Elapsed uptime in milliseconds since `WebuiService` initialized. */
  readonly uptimeMs: number
  /** Availability status map for core and optional platform services. */
  readonly services: Readonly<Record<string, ControlPlaneServiceStatus>>
  /** Aggregate tracked plugin entry counts by lifecycle state. */
  readonly fibers: {
    readonly active: number
    readonly pending: number
    readonly failed: number
  }
}

/** Declarative control plane UI slot metadata registered by backend plugins. */
export interface WebuiSlotRegistration {
  /** Owning plugin identifier used for deterministic slot keying and cleanup. */
  readonly pluginId: string
  /** Plugin-local unique slot identifier. */
  readonly slotId: string
  /** Target SlotCore anchor name (for example `dashboard.widgets`). */
  readonly targetSlot: string
  /** Human-readable slot heading shown in the workbench UI. */
  readonly title: string
  /** Optional sort order within list/chain slots. */
  readonly order?: number
  /** Content hash of the plugin's UI assets for zero-unmount L1 reloads. */
  readonly assetHash: string
  /** Extension rendering tier (`schema-widget` or sandboxed `mcp-app`). */
  readonly kind: 'schema-widget' | 'mcp-app'
  /** Referenced MCP App identifier when `kind` is `'mcp-app'`. */
  readonly mcpAppId?: string
}

/** Sandboxed MCP App static asset delivery mode governing CSP script directives. */
export type McpAppBundleMode = 'singlefile' | 'esm'

/** Optional explicit CSP source whitelist for Mode B (`esm`) sandboxed MCP Apps. */
export interface McpAppCspWhitelist {
  /** Additional validated HTTPS/HTTP origins allowed in `script-src` (never `'unsafe-inline'`). */
  readonly scriptSrc?: readonly string[]
  /** Additional validated HTTPS/HTTP origins allowed in `style-src` (never `'unsafe-inline'`). */
  readonly styleSrc?: readonly string[]
  /** Additional validated HTTPS/HTTP origins allowed in `img-src`. */
  readonly imgSrc?: readonly string[]
  /** Additional validated HTTPS/HTTP origins allowed in `font-src`. */
  readonly fontSrc?: readonly string[]
}

/** Registration descriptor for a sandboxed MCP App mounted under `/apps/<pluginId>/*`. */
export interface McpAppRegistration {
  /** Owning plugin identifier defining the `/apps/<pluginId>/*` URL namespace. */
  readonly pluginId: string
  /** Unique MCP App identifier within the plugin. */
  readonly appId: string
  /** Human-readable app title displayed by the host iframe container. */
  readonly title: string
  /** Absolute local static directory validated against path traversal and symlink escape. */
  readonly assetDir: string
  /** Entry HTML relative path inside `assetDir` (defaults to `'index.html'`). */
  readonly entryHtml?: string
  /** Explicit whitelist of `<namespace>/<method>` RPC targets callable via postMessage. */
  readonly allowedRpcs: readonly string[]
  /** Deterministic asset content hash for cache busting and stable slot keys. */
  readonly assetHash: string
  /** Asset bundling strategy determining CSP (`singlefile` allows inline scripts; `esm` forbids them). */
  readonly bundleMode?: McpAppBundleMode
  /** Optional explicit origin whitelist appended to Mode B CSP directives (strictly forbids `'unsafe-inline'`). */
  readonly cspWhitelist?: McpAppCspWhitelist
}

/** Browser-safe public summary of a registered MCP App exposed in `RpcManifest`. */
export interface McpAppManifestEntry {
  /** Owning plugin identifier. */
  readonly pluginId: string
  /** Unique app identifier within the plugin. */
  readonly appId: string
  /** Display title. */
  readonly title: string
  /** Public cookie-free entry URL (`/apps/<pluginId>/<entryHtml>`). */
  readonly entryUrl: string
  /** Allowed RPC targets bridged by the host frontend. */
  readonly allowedRpcs: readonly string[]
  /** Deterministic content hash of the app assets. */
  readonly assetHash: string
}

/** Detailed MCP App metadata descriptor returned by authenticated `mcpApps/list` RPC. */
export interface McpAppDescriptor extends McpAppManifestEntry {
  /** Active asset bundling strategy determining CSP (`'singlefile'` or `'esm'`). */
  readonly bundleMode: McpAppBundleMode
}

/** Bot-Aware scope context summary forwarded to a sandboxed MCP App during init handshake. */
export interface McpAppBridgeScope {
  readonly sessionId?: string
  readonly channelId?: string
  readonly platform?: string
}

/** Host-to-iframe initialization handshake frame sent after verifying `elysia:mcp-app:ready`. */
export interface McpAppInitHandshake {
  readonly type: 'elysia:mcp-app:init'
  readonly protocolVersion: '1.0'
  readonly appId: string
  readonly pluginId: string
  readonly theme: {
    readonly mode: 'light' | 'dark'
    readonly tokens: Readonly<Record<string, string>>
  }
  readonly scope: McpAppBridgeScope
  readonly allowedRpcs: readonly string[]
  /** Optional short-lived single-app-scoped bridge token (never an admin session credential). */
  readonly appSessionToken?: string
}

/** Allowed JSON-RPC 2.0 method identifiers accepted by the host `McpAppSandbox` bridge. */
export type McpAppBridgeMethod = 'rpc/call' | 'ui/resize' | 'ui/toast' | 'ui/open-route'

/** Inbound JSON-RPC 2.0 request frame sent by a sandboxed MCP App iframe. */
export interface McpAppJsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id: string | number
  readonly method: McpAppBridgeMethod
  readonly params?: Readonly<Record<string, unknown>>
}

/** Outbound JSON-RPC 2.0 response frame returned by the host `McpAppSandbox` bridge. */
export type McpAppJsonRpcResponse =
  | {
      readonly jsonrpc: '2.0'
      readonly id: string | number
      readonly result: unknown
    }
  | {
      readonly jsonrpc: '2.0'
      readonly id: string | number
      readonly error: {
        readonly code: number
        readonly message: string
        readonly data?: unknown
      }
    }

/** Structural HTTP upgrade request shape kept browser-safe (satisfied by Node `IncomingMessage`). */
export interface PublicAppUpgradeRequestLike {
  /** Raw request URL path and query string. */
  readonly url?: string
  /** HTTP request method (`GET` for WebSocket upgrades). */
  readonly method?: string
  /** Sanitized request headers with admin `cookie` and `authorization` credentials stripped. */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>
}

/** Structural socket handle kept browser-safe (satisfied by Node `Duplex`). */
export interface PublicAppUpgradeSocketLike {
  /** Peer IP address reported by the underlying TCP/TLS socket when available. */
  readonly remoteAddress?: string
  /** Write raw bytes or status response to the underlying stream. */
  write(chunk: string | Uint8Array): boolean
  /** Half-close the underlying stream. */
  end(chunk?: string | Uint8Array): unknown
  /** Forcefully destroy the underlying transport socket. */
  destroy(error?: Error): unknown
}

/** Context forwarded to `PublicAppOptions.onUpgrade` for public read-only WebSockets. */
export interface PublicAppWsUpgradeContext {
  /** Sanitized upgrade request with admin cookies and authorization headers stripped. */
  readonly request: PublicAppUpgradeRequestLike
  /** Underlying duplex stream for the upgrade handshake. */
  readonly socket: PublicAppUpgradeSocketLike
  /** First packet bytes received after HTTP upgrade headers. */
  readonly head: Uint8Array
  /** Normalized request pathname matched against the registered public base path. */
  readonly pathname: string
  /** Peer IP address from the underlying transport socket for multi-client rate limiting. */
  readonly remoteAddress?: string
}

/** Configuration options accepted by `WebuiService.registerPublicApp()`. */
export interface PublicAppOptions {
  /** Owning plugin ID required to enforce `/public/<pluginId>` namespace ownership. */
  readonly pluginId: string
  /** Optional read-only WS upgrade hook auto-detached and closed on plugin dispose. */
  readonly onUpgrade?: (upgradeCtx: PublicAppWsUpgradeContext) => void | Promise<void>
  /** Optional CSP `frame-ancestors` directive sources for embedded public views. */
  readonly frameAncestors?: readonly string[]
}

/** Structured log severity levels mirrored from `@elysia-ai/kernel`. */
export type ControlPlaneLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** Immutable redacted log record served over HTTP diagnostics and WS `log.tail`. */
export interface ControlPlaneLogEntry {
  readonly seq: number
  readonly timestamp: number
  readonly level: ControlPlaneLogLevel
  readonly scope: string
  readonly message: string
  readonly fiberId?: string
  readonly plugin?: string
  readonly traceId?: string
  readonly spanId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly fields?: Readonly<Record<string, unknown>>
}

/** Pure string fiber lifecycle states mirrored from `@elysia-ai/kernel`. */
export type ControlPlaneFiberStatus =
  | 'pending'
  | 'loading'
  | 'active'
  | 'failed'
  | 'unloading'
  | 'disposed'

/** Structured error or missing-dependency diagnostic attached to a plugin entry. */
export interface ControlPlaneEntryDiagnostic {
  readonly code: string
  readonly message: string
  readonly stack?: string
  readonly missingServices?: readonly string[]
  readonly occurredAt: number
}

/** Point-in-time runtime snapshot for a declarative configuration plugin entry. */
export interface ControlPlaneEntryRecord {
  readonly id: string
  readonly plugin: string
  readonly group?: string
  readonly enabled: boolean
  readonly required: boolean
  readonly whenMatched: boolean
  readonly status: ControlPlaneFiberStatus
  readonly epoch: number
  readonly reloadCount: number
  readonly diagnostic?: ControlPlaneEntryDiagnostic
  readonly updatedAt: number
}

/** Three-tier hot-reload classification (`L0` hot read, `L1` subtree reload, `L2` process restart). */
export type ControlPlaneHotReloadLevel = 'L0' | 'L1' | 'L2'

/** Single comment-preserving JSONC edit operation accepted by `config.patch`. */
export interface ControlPlaneJsoncPatchOp {
  readonly path: readonly (string | number)[]
  readonly value: unknown
}

/** Single redacted RFC 6902 patch operation safe for logs, WebUI, and audit history. */
export interface ControlPlaneRedactedPatchItem {
  readonly op: 'add' | 'remove' | 'replace'
  readonly path: string
  readonly value?: unknown
}

/** Enriched JSONC syntax, schema, or secret validation diagnostic with 1-based line/column. */
export interface ControlPlaneConfigValidationIssue {
  readonly code: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly jsonPointer: string
  readonly message: string
  readonly suggestion?: string
}

/** Fully masked configuration snapshot returned by `config.getMasked`. */
export interface ControlPlaneMaskedConfigSnapshot {
  readonly rev: number
  readonly snapshotHash: string
  readonly rawJsonc: string
  readonly data: Readonly<Record<string, unknown>>
  readonly secretKeys: readonly string[]
}

/** Result returned after previewing or applying a `config.patch` operation. */
export interface ControlPlaneConfigPatchResult {
  readonly rev: number
  readonly snapshotHash: string
  readonly level: ControlPlaneHotReloadLevel
  readonly restartRequired: boolean
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly redactedPatch: readonly ControlPlaneRedactedPatchItem[]
  readonly reconciledAt: number
}

/** Redacted configuration revision record loaded from `config_revisions` or local rolling backups. */
export interface ControlPlaneConfigRevision {
  readonly rev: number
  readonly actor: string
  readonly summary: string
  readonly patch: readonly ControlPlaneRedactedPatchItem[]
  readonly snapshotHash: string
  readonly createdAt: number
  readonly source: 'db' | 'backup'
}

/** Pending or resolved Agent tool approval item exposed by `approvals.*`. */
export interface ControlPlaneApprovalItem {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: string
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly status: string
  readonly resolvedByUserId: string | null
  readonly expiresAt: number
  readonly createdAt: number
  readonly resolvedAt: number | null
}

/** Summary of a registered platform bot account exposed in health/baseline snapshots. */
export interface ControlPlaneBotSummary {
  readonly platform: string
  readonly botId: string
  readonly status: string
  readonly selfName?: string
}

/** Whitelisted database table metadata entry returned by `explorer.tables`. */
export interface ControlPlaneExplorerTableSummary {
  readonly name: string
  readonly rowCount: number
}

/** Mutually exclusive token usage totals attached to an Agent session summary. */
export interface ControlPlaneTokenUsage {
  readonly uncachedInput: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

/** Supported per-turn reasoning effort levels forwarded to `agent/submitMessage`. */
export type ControlPlaneReasoningEffort = 'off' | 'low' | 'medium' | 'high'

/** Supported Durable Inbox delivery modes forwarded to `agent/submitMessage`. */
export type ControlPlaneInboxMode = 'followup' | 'steer'

/** Supported per-turn tool approval modes forwarded to `agent/submitMessage`. */
export type ControlPlaneApprovalMode = 'ask-before-edits' | 'auto-approve' | 'full-control'

/** Supported per-turn execution modes forwarded to `agent/submitMessage`. */
export type ControlPlaneExecutionMode = 'default' | 'plan'

/** Supported inline attachment kinds accepted by `agent/submitMessage`. */
export type ControlPlaneChatAttachmentKind = 'image' | 'file'

/** Inline image or file attachment submitted with a WebUI control-plane chat turn. */
export interface ControlPlaneChatAttachment {
  readonly kind: ControlPlaneChatAttachmentKind
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly dataBase64?: string
  readonly textContent?: string
}

/** Read-only Agent session summary row returned by `agent/listSessions` and `agent/getThread`. */
export interface ControlPlaneAgentSessionSummary {
  readonly id: string
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId: string | null
  readonly ownerUserId: string | null
  readonly modelId: string
  readonly title?: string | null
  readonly status: string
  readonly lastSeq: number
  readonly tokenUsage?: ControlPlaneTokenUsage
  readonly createdAt: number
  readonly updatedAt: number
}

/** Canonical cross-platform conversation scene values aligned with `@elysia-ai/runtime`. */
export const FilterScene = {
  DIRECT: 'direct',
  GROUP: 'group',
  CHANNEL: 'channel',
  THREAD: 'thread',
  LIVE: 'live',
  WEBUI: 'webui',
} as const

/** Union of all canonical {@link FilterScene} identifiers. */
export type FilterScene = (typeof FilterScene)[keyof typeof FilterScene]

/** Whitelisted Filter AST fields aligned 100% with `@elysia-ai/runtime` (`424-filter-engine.md`). */
export const FilterField = {
  PLATFORM: 'platform',
  BOT_ID: 'botId',
  SCENE: 'scene',
  GUILD_ID: 'guildId',
  CHANNEL_ID: 'channelId',
  THREAD_ID: 'threadId',
  USER_ID: 'userId',
  PLATFORM_UID: 'platformUid',
  IS_DIRECT: 'isDirect',
  IS_SELF: 'isSelf',
  IS_BOT: 'isBot',
  IS_MENTIONED_SELF: 'isMentionedSelf',
  LOCALE: 'locale',
  TEXT: 'text',
  USER_LEVEL: 'principal.level',
  USER_LEVEL_ID: 'principal.levelId',
} as const

/** Union of all whitelisted {@link FilterField} identifiers. */
export type FilterField = (typeof FilterField)[keyof typeof FilterField]

/** Authoritative Filter AST discriminated union isomorphic with `@elysia-ai/runtime`. */
export type FilterAst =
  | { readonly op: 'and'; readonly children: readonly FilterAst[] }
  | { readonly op: 'or'; readonly children: readonly FilterAst[] }
  | { readonly op: 'not'; readonly child: FilterAst }
  | { readonly op: 'eq'; readonly field: FilterField; readonly value: string | number | boolean }
  | { readonly op: 'neq'; readonly field: FilterField; readonly value: string | number | boolean }
  | {
      readonly op: 'in'
      readonly field: FilterField
      readonly values: readonly (string | number)[]
    }
  | {
      readonly op: 'nin'
      readonly field: FilterField
      readonly values: readonly (string | number)[]
    }
  | { readonly op: 'gt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'gte'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lte'; readonly field: FilterField; readonly value: number }
  | {
      readonly op: 'starts_with'
      readonly field: FilterField
      readonly value: string
      readonly ignoreCase?: boolean
    }
  | {
      readonly op: 'contains'
      readonly field: FilterField
      readonly value: string
      readonly ignoreCase?: boolean
    }
  | {
      readonly op: 'glob'
      readonly field: FilterField
      readonly pattern: string
      readonly ignoreCase?: boolean
    }
  | { readonly op: 'is_null'; readonly field: FilterField }
  | { readonly op: 'not_null'; readonly field: FilterField }
  | {
      readonly op: 'regex'
      readonly field: FilterField
      readonly pattern: string
      readonly flags?: '' | 'i'
    }

/** Canonical alias for {@link FilterAst} consumed by the visual Rule Builder. */
export type FilterNode = FilterAst

/** Flat simulated or runtime context evaluated against a {@link FilterAst}. */
export interface FilterEvalInput {
  readonly platform?: string | null
  readonly botId?: string | null
  readonly scene?: string | null
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly threadId?: string | null
  readonly userId?: string | null
  readonly platformUid?: string | null
  readonly isDirect?: boolean | null
  readonly isSelf?: boolean | null
  readonly isBot?: boolean | null
  readonly isMentionedSelf?: boolean | null
  readonly locale?: string | null
  readonly text?: string | null
  readonly principal?: {
    readonly level?: number | null
    readonly levelId?: string | null
  } | null
}

/** Per-node explain tree entry returned by `filters.explain` for Dry-Run highlighting. */
export interface FilterExplainNode {
  readonly op: FilterNode['op']
  readonly matched: boolean
  readonly field?: FilterField
  readonly actualValue?: unknown
  readonly expected?: unknown
  /** `true` when skipped due to logical short-circuiting in an enclosing `and`/`or`. */
  readonly isShortCircuited?: boolean
  readonly reason: string
  readonly children?: readonly FilterExplainNode[]
}

/** Dry-Run explain response envelope returned by `filters.explain`. */
export interface FilterExplainResponse {
  readonly matched: boolean
  readonly elapsedUs: number
  readonly tree: FilterExplainNode
}

/** Client-side editor wrapper node carrying a stable `_uid` React key and draft flag. */
export type FilterEditorNode =
  | {
      readonly _uid: string
      readonly op: 'and' | 'or'
      readonly negated: boolean
      readonly children: readonly FilterEditorNode[]
    }
  | {
      readonly _uid: string
      readonly op: 'eq' | 'neq'
      readonly field: FilterField | ''
      readonly value: string | number | boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'in' | 'nin'
      readonly field: FilterField | ''
      readonly values: readonly (string | number)[]
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'gt' | 'gte' | 'lt' | 'lte'
      readonly field: FilterField | ''
      readonly value: number
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'starts_with' | 'contains'
      readonly field: FilterField | ''
      readonly value: string
      readonly ignoreCase?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'glob'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly ignoreCase?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'regex'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly flags?: '' | 'i'
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'is_null' | 'not_null'
      readonly field: FilterField | ''
      readonly isDraft?: boolean
    }

/** Outcome returned by bulk Tag Chips parsing in the visual Rule Builder. */
export interface BulkChipParseResult {
  readonly added: readonly string[]
  readonly duplicates: readonly string[]
  readonly total: number
}

/** Hierarchical scope tiers shared by `channel_rules` and `permission_policies`. */
export type ControlPlaneRuleScopeType = 'global' | 'platform' | 'guild' | 'channel'

/** Single structured Filter AST or ReDoS validation issue returned by `filters/validate`. */
export interface ControlPlaneFilterValidationIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

/** Materialized dynamic filter rule stored in `channel_rules` via `ctx.filters`. */
export interface ControlPlaneChannelRule {
  readonly id: string
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  readonly filter: FilterAst | null
  readonly updatedBy: string
  readonly updatedAt: number
}

/** Combined static + dynamic plugin dry-run diagnostic returned by `filters/dryRunPlugin`. */
export interface ControlPlanePluginDryRunResult {
  readonly matched: boolean
  readonly staticExplain: FilterExplainNode | null
  readonly matchedDynamicRule: ControlPlaneChannelRule | null
  readonly dynamicExplain: FilterExplainNode | null
  readonly reason: string
}

/** Semantic default permission tier aliases defined under `runtime.permissionLevels`. */
export type ControlPlanePermissionTierAlias = 'guest' | 'member' | 'moderator' | 'admin' | 'owner'

/** Sparse permission level definition stored in `runtime.permissionLevels`. */
export interface ControlPlanePermissionLevel {
  readonly id: string
  readonly label: string
  readonly rank: number
  readonly tierAlias?: ControlPlanePermissionTierAlias
}

/** Subject kinds targeted by `permission_policies` rows. */
export type ControlPlanePolicySubjectType = 'user' | 'level' | 'role' | 'everyone'

/** Authorization effect stored in `permission_policies`. */
export type ControlPlanePolicyEffect = 'allow' | 'deny'

/** Persisted capability permission policy returned by `permissions/listPolicies`. */
export interface ControlPlanePermissionPolicy {
  readonly id: string
  readonly subjectType: ControlPlanePolicySubjectType
  readonly subjectId: string
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly capability: string
  readonly effect: ControlPlanePolicyEffect
  readonly priority: number
  readonly reason: string
  readonly createdAt: number
}

/** Six-state multi-bot channel routing mode stored in `channels.routing_mode`. */
export type ControlPlaneChannelRoutingMode =
  | 'inherit'
  | 'shared'
  | 'mention-only'
  | 'primary-bot'
  | 'exclusive-auto'
  | 'disabled'

/** Supported conversation channel kinds stored in `channels.type`. */
export type ControlPlaneChannelType = 'direct' | 'group' | 'channel' | 'thread'

/** Detailed registered platform bot descriptor returned by `channels/listBots`. */
export interface ControlPlaneBotDetail extends ControlPlaneBotSummary {
  readonly avatarUrl?: string
  readonly features: readonly string[]
}

/** Materialized channel metadata row returned by `channels/listChannels`. */
export interface ControlPlaneChannelSummary {
  readonly platform: string
  readonly channelId: string
  readonly guildId: string | null
  readonly type: ControlPlaneChannelType
  readonly name: string
  readonly locale: string | null
  readonly routingMode: ControlPlaneChannelRoutingMode
  readonly primaryBotId: string | null
  readonly flags: number
  readonly updatedAt: number
}

/** Machine-readable routing verdict reason codes captured by `ctx.runtime`. */
export type ControlPlaneRoutingReasonCode =
  | 'DIRECT_MESSAGE'
  | 'SHARED_ALLOW'
  | 'MENTION_ALLOW'
  | 'PRIMARY_BOT_ALLOW'
  | 'EXCLUSIVE_CLAIMED'
  | 'ROUTING_SKIPPED_NOT_MENTIONED'
  | 'ROUTING_SKIPPED_NOT_PRIMARY'
  | 'ROUTING_UNCLAIMED_SILENT'
  | 'ROUTING_CHANNEL_DISABLED'

/** Immutable routing-skip diagnostic entry returned by `channels/getRoutingDiagnostics`. */
export interface ControlPlaneRoutingDiagnostic {
  readonly timestamp: number
  readonly traceId: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly guildId: string | null
  readonly messageId: string
  readonly reasonCode: ControlPlaneRoutingReasonCode
  readonly effectiveMode: Exclude<ControlPlaneChannelRoutingMode, 'inherit'>
  readonly primaryBotId: string | null
}

/** Redacted persisted Agent session event returned by `agent/getThread`. */
export interface ControlPlaneAgentEventItem {
  readonly sessionId: string
  readonly seq: number
  readonly turnId: string
  readonly stepId: string | null
  readonly type: string
  readonly surface: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
}

/** Four-dimensional memory isolation namespace types stored in `memory__entries`. */
export type ControlPlaneMemoryNamespaceType = 'global' | 'guild' | 'channel' | 'user'

/** Authoritative memory categories stored in `memory__entries.category`. */
export type ControlPlaneMemoryCategory = 'fact' | 'preference' | 'rule' | 'summary' | 'episode'

/** Privacy classification controlling cross-scene memory recall visibility. */
export type ControlPlaneMemoryVisibility = 'private' | 'public'

/** Persisted long-term Agent memory entry returned by `agent/listMemories` and `agent/updateMemory`. */
export interface ControlPlaneAgentMemoryItem {
  readonly id: string
  readonly namespaceType: ControlPlaneMemoryNamespaceType
  readonly namespaceId: string
  readonly category: ControlPlaneMemoryCategory
  readonly title: string
  readonly content: string
  readonly visibility: ControlPlaneMemoryVisibility
  readonly confidence: number
  readonly sourceSessionId: string | null
  readonly lastRecalledAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** Strict whitelist union of the 12 core database table names accessible to `explorer/queryTable`. */
export type ControlPlaneCoreExplorerTableName =
  | 'schema_migrations'
  | 'users'
  | 'identities'
  | 'identity_rebind_failures'
  | 'channels'
  | 'channel_rules'
  | 'permission_policies'
  | 'scheduled_jobs'
  | 'agent_sessions'
  | 'agent_events'
  | 'agent_approvals'
  | 'config_revisions'

/**
 * Core or plugin-registered read-only database explorer table name accessible to `explorer/queryTable`.
 */
export type ControlPlaneExplorerTableName = ControlPlaneCoreExplorerTableName | (string & {})

/**
 * Registration specification accepted by `ctx.webui.registerExplorerTable()` so plugins can
 * expose their owned `<plugin>__*` tables read-only in the WebUI Data Explorer.
 */
export interface WebuiExplorerTableRegistration {
  /** Exact SQL table identifier (`^[a-z][a-z0-9_]{0,63}$`). */
  readonly table: string
  /** Default ORDER BY column identifier (`^[a-z][a-z0-9_]{0,63}$`). */
  readonly defaultSortColumn: string
  /** Optional default sort direction (`'desc'` default). */
  readonly defaultSortDirection?: 'asc' | 'desc'
}

/** Classification of a plugin's architectural role mirrored from `@elysia-ai/kernel`. */
export type ControlPlanePluginKind =
  | 'system'
  | 'adapter'
  | 'provider'
  | 'tool'
  | 'extension'
  | 'service'

/** WebUI Plugins Hub navigation category tab identifier. */
export type ControlPlanePluginCategory =
  | 'system'
  | 'llm'
  | 'agent'
  | 'tools'
  | 'adapter'
  | 'media'
  | 'streaming'
  | 'other'

/** Cold-start boot stage (`control-plane` | `database` | `business`). */
export type ControlPlanePluginBootStage = 'control-plane' | 'database' | 'business'

/** Plugin configuration UI rendering mode. */
export type ControlPlanePluginUiMode = 'schema' | 'custom' | 'hybrid'

/** Execution sandbox mode for author-owned custom plugin UI bundles. */
export type ControlPlanePluginUiSandbox = 'inline-esm' | 'iframe-mcp'

/** Dynamic navigation page contributed by an active plugin onto the WebUI sidebar. */
export interface WebuiNavPageRegistration {
  /** Unique page identifier (for example `'filters'`, `'memory'`, `'live-studio'`). */
  readonly id: string
  /** Owning plugin ID or canonical package name. */
  readonly pluginId: string
  /** Human-readable sidebar navigation label. */
  readonly title: string
  /** Optional Lucide icon key. */
  readonly icon?: string
  /** Numeric sort order inside `section` (ascending). */
  readonly order?: number
  /** Sidebar grouping (`'workspace'` for daily tools, `'plugins'`/`'system'`/`'extensions'`). */
  readonly section?: 'workspace' | 'plugins' | 'system' | 'extensions'
  /** Built-in Studio route key when backed by a first-party view (e.g. `'filters'`). */
  readonly builtinRoute?: string
  /** Optional target plugin package or entry ID for deep-linking inside a plugin view. */
  readonly targetPlugin?: string
  /** Optional target tab identifier when deep-linking inside a plugin view. */
  readonly targetTab?: string
  /** Static ESM or MCP App entry URL when rendered by a plugin-supplied custom page. */
  readonly entryUrl?: string
  /** Sandbox container mode when `entryUrl` is supplied. */
  readonly sandbox?: ControlPlanePluginUiSandbox
}

/** Browser-safe declarative UI condition expression (`visibleWhen`/`disabledWhen`/`requiredWhen`). */
export interface ControlPlaneUiConditionExpr {
  readonly field?: string
  readonly eq?: unknown
  readonly neq?: unknown
  readonly in?: readonly unknown[]
  readonly notIn?: readonly unknown[]
  readonly gt?: number
  readonly gte?: number
  readonly lt?: number
  readonly lte?: number
  readonly exists?: boolean
  readonly empty?: boolean
  readonly matches?: string
  readonly all?: readonly ControlPlaneUiConditionExpr[]
  readonly any?: readonly ControlPlaneUiConditionExpr[]
  readonly not?: ControlPlaneUiConditionExpr
}

/** Browser-safe live RPC dropdown data source descriptor. */
export interface ControlPlaneUiOptionsSource {
  readonly rpc: string
  readonly paramsFromFields?: readonly string[]
  readonly itemsPath?: string
  readonly labelField: string
  readonly valueField: string
  readonly descriptionField?: string
  readonly groupField?: string
}

/** Browser-safe declarative in-form RPC action button descriptor. */
export interface ControlPlaneUiFormAction {
  readonly id: string
  readonly label: string
  readonly icon?: string
  readonly rpc: string
  readonly paramsFromFields?: readonly string[]
  readonly applyResultToField?: string
  readonly variant?: 'primary' | 'secondary' | 'ghost'
  readonly group?: string
  readonly visibleWhen?: ControlPlaneUiConditionExpr
}

/** Browser-safe declarative form section card descriptor. */
export interface ControlPlaneUiGroupSpec {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly icon?: string
  readonly order?: number
  readonly collapsible?: boolean
  readonly defaultCollapsed?: boolean
  readonly advanced?: boolean
  readonly visibleWhen?: ControlPlaneUiConditionExpr
}

/** Browser-safe one-click configuration preset template descriptor. */
export interface ControlPlaneUiPresetSpec {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly icon?: string
  readonly values: Readonly<Record<string, unknown>>
}

/** Projected JSON Schema Draft 2020-12 payload plus extracted UI & security metadata. */
export interface ControlPlaneProjectedConfigSchema {
  readonly jsonSchema: Readonly<Record<string, unknown>>
  readonly secretPaths: readonly string[]
  readonly reloadTiers: Readonly<Record<string, ControlPlaneHotReloadLevel>>
  readonly uiGroups: readonly ControlPlaneUiGroupSpec[]
  readonly uiActions: readonly ControlPlaneUiFormAction[]
  readonly uiPresets: readonly ControlPlaneUiPresetSpec[]
}

/** Author-declared custom plugin UI specification inside `package.json#elysia.ui`. */
export interface ControlPlanePluginUiManifest {
  readonly mode: ControlPlanePluginUiMode
  readonly entry?: string
  readonly styles?: string
  readonly sandbox: ControlPlanePluginUiSandbox
  readonly surfaces?: {
    readonly configPage?: boolean
    readonly navPages?: readonly {
      readonly id: string
      readonly title: string
      readonly icon: string
      readonly order?: number
      readonly path?: string
    }[]
    readonly dashboardWidgets?: boolean
  }
}

/** Browser-safe plugin manifest parsed from `package.json#elysia`. */
export interface ControlPlanePluginManifest {
  readonly manifestVersion: 1
  readonly name: string
  readonly version: string
  readonly kind: ControlPlanePluginKind
  readonly category: ControlPlanePluginCategory
  readonly displayName: string
  readonly description: string
  readonly icon?: string
  readonly bootStage: ControlPlanePluginBootStage
  readonly protected: boolean
  readonly reusable: boolean
  readonly minEngineVersion?: string
  readonly ownedTables: readonly string[]
  readonly services: {
    readonly provide: readonly string[]
    readonly inject: readonly string[]
    readonly optional: readonly string[]
  }
  readonly ui: ControlPlanePluginUiManifest
}

/** Combined configured entry + live fiber status for a plugin in the Plugins Hub. */
export interface ControlPlanePluginEntryView {
  readonly id: string
  readonly plugin: string
  readonly enabled: boolean
  readonly required: boolean
  readonly group?: string
  readonly when?: string
  readonly filter?: string | Readonly<Record<string, unknown>>
  readonly config: Readonly<Record<string, unknown>>
  readonly status: ControlPlaneFiberStatus
  readonly epoch: number
  readonly reloadCount: number
  readonly diagnostic?: ControlPlaneEntryDiagnostic
  readonly updatedAt: number
}

/** Locally installed or configured plugin summary card returned by `plugins/catalog`. */
export interface ControlPlaneInstalledPluginSummary {
  readonly packageName: string
  readonly version: string
  readonly description: string
  readonly isInstalled: boolean
  readonly isOfficial: boolean
  readonly isProtected: boolean
  readonly manifest: ControlPlanePluginManifest
  readonly iconDataUrl?: string
  readonly entries: readonly ControlPlanePluginEntryView[]
}

/** Single npm plugin search result returned by `plugins/marketSearch`. */
export interface ControlPlaneMarketSearchItem {
  readonly packageName: string
  readonly version: string
  readonly description: string
  readonly author?: string
  readonly date?: string
  readonly keywords: readonly string[]
  readonly homepage?: string
  readonly repositoryUrl?: string
  readonly isOfficial: boolean
  readonly isInstalled: boolean
  readonly installedVersion?: string
  readonly configuredEntryCount: number
  readonly category: ControlPlanePluginCategory
}

/** Detailed npm packument metadata returned by `plugins/marketDetail`. */
export interface ControlPlaneMarketPackageDetail {
  readonly packageName: string
  readonly latestVersion: string
  readonly description: string
  readonly author?: string
  readonly license?: string
  readonly homepage?: string
  readonly repositoryUrl?: string
  readonly keywords: readonly string[]
  readonly versions: readonly string[]
  readonly readmeExcerpt?: string
  readonly isOfficial: boolean
  readonly isInstalled: boolean
  readonly installedVersion?: string
  readonly manifest?: ControlPlanePluginManifest
}

/** Live registered LLM model entry returned by `llm/listModels`. */
export interface ControlPlaneLlmModelItem {
  readonly id: string
  readonly providerId: string
  readonly modelName: string
  readonly displayName: string
  readonly sourceDisplayName?: string
  readonly protocolId?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly supportsTools?: boolean
  readonly supportsVision?: boolean
  readonly supportsReasoning?: boolean
}

/** Discovered remote model metadata returned by `llm/discoverModels`. */
export interface ControlPlaneDiscoveredModelItem {
  readonly id: string
  readonly displayName: string
  readonly ownedBy?: string
  readonly created?: number
  /** Discovered native protocol identifier when returned by matrix discovery. */
  readonly protocol?: string
}

/** Bound protocol target accepted by matrix `llm/discoverModels`. */
export interface LlmDiscoverProtocolTarget {
  readonly id: string
  readonly enabled?: boolean
  readonly baseUrl?: string
}

/** Masked secret descriptor returned by `config.getMasked` and accepted by `llm/discoverModels`. */
export interface LlmDiscoverMaskedSecretDescriptor {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: string
}

/** Per-protocol API key entry accepted by matrix `llm/discoverModels`. */
export interface LlmDiscoverKeyInput {
  readonly key: unknown
  readonly enabled?: boolean
  readonly protocols?: readonly string[]
  readonly note?: string
}

/** Custom fetch endpoint override accepted by matrix `llm/discoverModels`. */
export interface LlmDiscoverFetchEndpointInput {
  readonly id?: string
  readonly protocolId?: string
  readonly url: string
  readonly enabled?: boolean
  readonly note?: string
}

/** Per-protocol or per-endpoint warning emitted by matrix `llm/discoverModels`. */
export interface LlmDiscoverWarningItem {
  readonly endpointUrl: string
  readonly protocolId?: string
  readonly status?: number
  readonly error: string
}

/** Compact model record returned alongside `items` by matrix `llm/discoverModels`. */
export interface LlmMatrixDiscoveredModel {
  readonly id: string
  readonly name?: string
  readonly protocol?: string
}

/** Extended matrix discovery input payload accepted by `llm/discoverModels`. */
export interface LlmMatrixDiscoverModelsInput {
  readonly protocol?: ControlPlaneLlmProtocolInput
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly organization?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly customProtocol?: Readonly<Record<string, unknown>>
  readonly customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly protocols?: readonly LlmDiscoverProtocolTarget[]
  readonly keys?: readonly LlmDiscoverKeyInput[]
  readonly fetchEndpoints?: readonly LlmDiscoverFetchEndpointInput[]
}

/** Extended matrix discovery output payload returned by `llm/discoverModels`. */
export interface LlmMatrixDiscoverModelsOutput {
  readonly endpoint: string
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
  readonly ok: boolean
  readonly endpointUrl: string
  readonly models: readonly LlmMatrixDiscoveredModel[]
  readonly warnings?: readonly LlmDiscoverWarningItem[]
}

/** Registered Agent tool metadata item returned by `agent/listTools`. */
export interface ControlPlaneAgentToolItem {
  readonly name: string
  readonly description: string
  readonly riskLevel: string
  readonly isReadOnly: boolean
  readonly requiredCapabilities: readonly string[]
}

/** Discovered Agent SKILL.md metadata item returned by `agent/listSkills`. */
export interface ControlPlaneAgentSkillItem {
  readonly name: string
  readonly description: string
  readonly sourcePath?: string
}

/** Configured LLM provider entry summary exposed by `agent/onboardingStatus`. */
export interface ControlPlaneConfiguredLlmProviderItem {
  readonly entryId: string
  readonly packageName: string
  readonly providerId: string
  readonly displayName: string
  readonly enabled: boolean
  readonly status: string
  readonly hasApiKey: boolean
}

/** Declarative Agent source profile summary exposed by `agent/listProfiles`. */
export interface ControlPlaneAgentProfileItem {
  readonly id: string
  readonly displayName: string
  readonly description?: string
  readonly isExclusivePersona: boolean
}

/** Onboarding readiness snapshot returned by `agent/onboardingStatus`. */
export interface AgentOnboardingStatusOutput {
  readonly schemaVersion: 1 | 2
  readonly hasDb: boolean
  readonly hasAgent: boolean
  readonly hasLlmService: boolean
  readonly hasConfiguredLlmProvider: boolean
  readonly registeredModelCount: number
  readonly defaultModel: string
  readonly isDefaultModelAvailable: boolean
  readonly needsSetup: boolean
  readonly configuredProviders: readonly ControlPlaneConfiguredLlmProviderItem[]
}

/** Canonical LLM wire protocol identifiers accepted by the control plane. */
export const ControlPlaneLlmProtocolId = {
  OPENAI_CHAT_COMPLETIONS: 'openai-chat-completions',
  OPENAI_RESPONSES: 'openai-responses',
  ANTHROPIC_MESSAGES: 'anthropic-messages',
  GOOGLE_GENERATE_CONTENT: 'google-generate-content',
  CUSTOM: 'custom',
} as const

/** Union of canonical LLM wire protocol identifiers supported by `@elysia-ai/plugin-llm`. */
export type ControlPlaneLlmProtocolId =
  (typeof ControlPlaneLlmProtocolId)[keyof typeof ControlPlaneLlmProtocolId]

/** Input protocol identifier accepting canonical IDs, legacy aliases, or `custom:<id>`. */
export type ControlPlaneLlmProtocolInput =
  | ControlPlaneLlmProtocolId
  | 'openai-compatible'
  | 'anthropic'
  | (string & {})

/** Input payload for `llm/quickSetup`. */
export interface LlmQuickSetupInput {
  readonly protocol: ControlPlaneLlmProtocolInput
  readonly baseUrl: string
  readonly apiKey?: string
  readonly modelId?: string
  readonly models?: readonly string[]
  readonly sourceId?: string
  /** Optional legacy alias for `sourceId`. */
  readonly providerId?: string
  readonly displayName?: string
  readonly wireOverrides?: Readonly<Record<string, unknown>>
  readonly setAsDefault?: boolean
}

/** Output payload for `llm/quickSetup`. */
export interface LlmQuickSetupOutput {
  readonly rev: number
  readonly entryId: string
  readonly packageName: string
  readonly sourceId: string
  readonly providerId: string
  readonly secretKey?: string
  readonly defaultModel: string
  readonly availableModels: readonly string[]
}
