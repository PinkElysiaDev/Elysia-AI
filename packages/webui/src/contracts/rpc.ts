/**
 * Pure browser-safe HTTP RPC contracts, capability manifest types, and built-in
 * endpoint input/output definitions shared between `@elysia-ai/webui` and `@elysia-ai/webui-client`.
 */

import type {
  AgentOnboardingStatusOutput,
  ControlPlaneAgentEventItem,
  ControlPlaneAgentMemoryItem,
  ControlPlaneAgentProfileItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneApprovalItem,
  ControlPlaneApprovalMode,
  ControlPlaneBotDetail,
  ControlPlaneChannelRoutingMode,
  ControlPlaneChannelRule,
  ControlPlaneChannelSummary,
  ControlPlaneChatAttachment,
  ControlPlaneConfigPatchResult,
  ControlPlaneConfigRevision,
  ControlPlaneConfigValidationIssue,
  ControlPlaneDiscoveredModelItem,
  ControlPlaneEntryRecord,
  ControlPlaneExecutionMode,
  ControlPlaneExplorerTableName,
  ControlPlaneExplorerTableSummary,
  ControlPlaneFiberStatus,
  ControlPlaneFilterValidationIssue,
  ControlPlaneHealthSnapshot,
  ControlPlaneInboxMode,
  ControlPlaneInstalledPluginSummary,
  ControlPlaneJsoncPatchOp,
  ControlPlaneLlmModelItem,
  ControlPlaneLlmProtocolInput,
  ControlPlaneLogEntry,
  ControlPlaneLogLevel,
  ControlPlaneMarketPackageDetail,
  ControlPlaneMarketSearchItem,
  ControlPlaneMaskedConfigSnapshot,
  ControlPlaneMemoryCategory,
  ControlPlaneMemoryNamespaceType,
  ControlPlaneMemoryVisibility,
  ControlPlanePermissionLevel,
  ControlPlanePermissionPolicy,
  ControlPlanePluginCategory,
  ControlPlanePluginDryRunResult,
  ControlPlanePluginEntryView,
  ControlPlanePluginManifest,
  ControlPlanePolicyEffect,
  ControlPlanePolicySubjectType,
  ControlPlaneProjectedConfigSchema,
  ControlPlaneReasoningEffort,
  ControlPlaneRoutingDiagnostic,
  ControlPlaneRoutingReasonCode,
  ControlPlaneRuleScopeType,
  FilterAst,
  FilterEvalInput,
  FilterExplainResponse,
  LlmDiscoverFetchEndpointInput,
  LlmDiscoverKeyInput,
  LlmDiscoverProtocolTarget,
  LlmDiscoverWarningItem,
  LlmMatrixDiscoveredModel,
  LlmQuickSetupInput,
  LlmQuickSetupOutput,
  McpAppDescriptor,
  McpAppManifestEntry,
  WebuiAuthMode,
  WebuiErrorPayload,
  WebuiNavPageRegistration,
  WebuiPrincipal,
  WebuiRole,
  WebuiSlotRegistration,
} from './types.ts'

/** Access levels enforced fail-closed by the WebUI HTTP RPC router. */
export const RpcAccessLevel = {
  /** Admin Owner only (default level for all write operations). */
  OWNER: 'owner',
  /** Admin Owner and Read-Only Observer (side-effect-free queries only). */
  OBSERVER: 'observer',
  /** Public bootstrap endpoints such as `/api/auth/login` and `/healthz`. */
  PUBLIC: 'public',
} as const

/** Union of control plane RPC access levels. */
export type RpcAccessLevel = (typeof RpcAccessLevel)[keyof typeof RpcAccessLevel]

/** Structural validation issue shape compatible with Zod v4 without importing `zod`. */
export interface RpcSchemaIssueLike {
  readonly path: readonly PropertyKey[]
  readonly message: string
  readonly code?: string
}

/** Structural safe-parse result compatible with Zod v4 `safeParse`. */
export type RpcSafeParseResult<TOutput> =
  | { readonly success: true; readonly data: TOutput }
  | {
      readonly success: false
      readonly error: { readonly issues: readonly RpcSchemaIssueLike[] }
    }

/** Browser-safe structural schema interface satisfied by any Zod v4 `z.ZodType<TOutput>`. */
export interface RpcSchemaLike<TOutput = unknown> {
  /** Parse and return a validated value or throw on validation failure. */
  parse(input: unknown): TOutput
  /** Validate input without throwing, returning structured issues on failure. */
  safeParse(input: unknown): RpcSafeParseResult<TOutput>
}

/** Per-request security and cancellation context passed to every RPC handler. */
export interface RpcRequestContext {
  /** Authenticated control plane principal (`owner` or `observer`). */
  readonly principal: WebuiPrincipal
  /** Correlation identifier attached to server logs and RPC response envelopes. */
  readonly requestId: string
  /** Combined client-disconnect and server-timeout cancellation signal. */
  readonly signal: AbortSignal
  /** Resolved client IP honoring `webui.trustedProxies`. */
  readonly remoteIp: string
}

/** Registration specification for a strongly typed control plane HTTP RPC method. */
export interface RpcMethodSpec<TInput = unknown, TOutput = unknown> {
  /** Logical RPC namespace segment (`POST /api/rpc/:namespace/:method`). */
  readonly namespace: string
  /** Method name within `namespace`. */
  readonly method: string
  /** Concise human-readable description exported in {@link RpcManifest}. */
  readonly summary: string
  /** Required RBAC access level (defaults to `'owner'`, fail-closed). */
  readonly access?: RpcAccessLevel
  /** Optional underlying kernel service keys probed to compute manifest availability. */
  readonly requiresServices?: readonly string[]
  /** Synchronous input validator (Zod v4 schema on the server). */
  readonly input: RpcSchemaLike<TInput>
  /** Synchronous output validator (Zod v4 schema on the server). */
  readonly output: RpcSchemaLike<TOutput>
  /** Request handler receiving validated input and authenticated request context. */
  readonly handler: (input: TInput, rpcCtx: RpcRequestContext) => Promise<TOutput> | TOutput
}

/** Single method availability record inside {@link RpcManifest}. */
export interface RpcManifestEntry {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access: RpcAccessLevel
  readonly available: boolean
  readonly missingServices: readonly string[]
}

/** Dynamic capability availability flags surfaced inside {@link RpcManifest}. */
export interface RpcManifestCapabilities {
  /** Whether a long-term memory provider (`@elysia-ai/plugin-memory`) is active. */
  readonly hasMemory: boolean
  /** Whether an MCP server provider (`@elysia-ai/plugin-mcp`) is active. */
  readonly hasMcp: boolean
}

/** Capability self-awareness manifest exposed by `GET /api/manifest`. */
export interface RpcManifest {
  readonly apiVersion: 1
  readonly serverEpoch: string
  readonly clientBuildHash: string
  readonly principalRole: WebuiRole
  readonly methods: readonly RpcManifestEntry[]
  readonly slots: readonly WebuiSlotRegistration[]
  readonly navPages?: readonly WebuiNavPageRegistration[]
  readonly mcpApps: readonly McpAppManifestEntry[]
  readonly capabilities?: RpcManifestCapabilities
}

/** Successful HTTP RPC JSON envelope. */
export interface RpcSuccessResponse<TResult = unknown> {
  readonly ok: true
  readonly requestId: string
  readonly result: TResult
}

/** Failed HTTP RPC JSON envelope. */
export interface RpcErrorResponse {
  readonly ok: false
  readonly requestId: string
  readonly error: WebuiErrorPayload
}

/** Discriminated HTTP RPC JSON response union. */
export type RpcResponse<TResult = unknown> = RpcSuccessResponse<TResult> | RpcErrorResponse

/** Public authentication probe returned by `GET /api/auth/status`. */
export interface AuthStatusResponse {
  readonly authMode: WebuiAuthMode
  readonly isBootstrapPending: boolean
  readonly isAuthenticated: boolean
  readonly principal: WebuiPrincipal | null
}

/** Login request payload accepted by `POST /api/auth/login`. */
export type AuthLoginRequest =
  | { readonly username: string; readonly password: string }
  | { readonly token: string }

/** Login success response returned by `POST /api/auth/login`. */
export interface AuthLoginResponse {
  readonly principal: WebuiPrincipal
}

/** Empty input object accepted by zero-argument RPC methods. */
export type EmptyRpcInput = Readonly<Record<string, never>>

/** Input payload for `diagnostics.logs`. */
export interface DiagnosticsLogsInput {
  readonly afterSeq?: number
  readonly limit?: number
  readonly level?: ControlPlaneLogLevel
  readonly plugin?: string
  readonly traceId?: string
  readonly keyword?: string
}

/** Output payload for `diagnostics.logs`. */
export interface DiagnosticsLogsOutput {
  readonly items: readonly ControlPlaneLogEntry[]
  readonly latestSeq: number
  readonly expired: boolean
}

/** Input payload for `diagnostics.plugins`. */
export interface DiagnosticsPluginsInput {
  readonly group?: string
  readonly status?: ControlPlaneFiberStatus
  readonly cursor?: string
  readonly limit?: number
}

/** Lifecycle status breakdown counters returned by `diagnostics/plugins`. */
export interface DiagnosticsFiberCounts {
  readonly total: number
  readonly active: number
  readonly pending: number
  readonly loading: number
  readonly failed: number
  readonly unloading: number
  readonly disposed: number
}

/** Output payload for `diagnostics/plugins`. */
export interface DiagnosticsPluginsOutput {
  readonly items: readonly ControlPlaneEntryRecord[]
  readonly nextCursor: string | null
  readonly counts: DiagnosticsFiberCounts
}

/** Single entry missing-dependency or startup failure record returned by `diagnostics/missingDeps`. */
export interface DiagnosticsMissingDepItem {
  readonly entryId: string
  readonly plugin: string
  readonly group?: string
  readonly status: ControlPlaneFiberStatus
  readonly missingServices: readonly string[]
  readonly code?: string
  readonly message?: string
  readonly occurredAt?: number
}

/** Output payload for `diagnostics/missingDeps`. */
export interface DiagnosticsMissingDepsOutput {
  readonly items: readonly DiagnosticsMissingDepItem[]
  readonly missingServiceNames: readonly string[]
}

/** Input payload for `diagnostics/exportBundle`. */
export interface DiagnosticsExportBundleInput {
  readonly logLimit?: number
}

/** Secret-redacted diagnostics bundle exported by `diagnostics/exportBundle`. */
export interface DiagnosticsExportBundleOutput {
  readonly generatedAt: number
  readonly health: ControlPlaneHealthSnapshot
  readonly config: ControlPlaneMaskedConfigSnapshot
  readonly plugins: readonly ControlPlaneEntryRecord[]
  readonly missingDeps: readonly DiagnosticsMissingDepItem[]
  readonly recentLogs: readonly ControlPlaneLogEntry[]
}

/** Output payload for `config/getSchemas`. */
export interface ConfigGetSchemasOutput {
  readonly rootSchema: Readonly<Record<string, unknown>>
  readonly schemaVersion: string
}

/** Input payload for `config/previewPatch` (always executed with `dryRun: true`). */
export type ConfigPreviewPatchInput = ConfigPatchInput

/** Input payload for `config/rollback` targeting a local backup filename, snapshot hash, or revision number. */
export interface ConfigRollbackInput {
  readonly expectedRev: number
  readonly backupFilename?: string
  readonly targetRev?: number
  readonly targetSnapshotHash?: string
  readonly summary?: string
}

/** Output payload for `config/rollback`. */
export interface ConfigRollbackOutput extends ControlPlaneConfigPatchResult {
  readonly restoredFrom: string
}

/** Input payload for `plugins/retryFailed`. */
export interface PluginsRetryFailedInput {
  readonly id?: string
}

/** Single failure outcome inside `plugins/retryFailed`. */
export interface PluginsRetryFailedFailure {
  readonly id: string
  readonly message: string
}

/** Output payload for `plugins/retryFailed`. */
export interface PluginsRetryFailedOutput {
  readonly attempted: readonly string[]
  readonly succeeded: readonly ControlPlaneEntryRecord[]
  readonly failed: readonly PluginsRetryFailedFailure[]
}

/** Input payload for `config.validate`. */
export interface ConfigValidateInput {
  readonly rawJsonc: string
}

/** Output payload for `config.validate`. */
export interface ConfigValidateOutput {
  readonly ok: boolean
  readonly issues: readonly ControlPlaneConfigValidationIssue[]
}

/** Input payload for `config/patch` supporting either structured JSONC edits or raw JSONC source. */
export type ConfigPatchInput =
  | {
      readonly expectedRev: number
      readonly summary: string
      readonly edits: readonly ControlPlaneJsoncPatchOp[]
      readonly rawJsonc?: undefined
      readonly allowThreeWayMerge?: boolean
    }
  | {
      readonly expectedRev: number
      readonly summary: string
      readonly rawJsonc: string
      readonly edits?: undefined
      readonly allowThreeWayMerge?: boolean
    }

/** Input payload for `config.revisions`. */
export interface ConfigRevisionsInput {
  readonly limit?: number
}

/** Output payload for `config.revisions`. */
export interface ConfigRevisionsOutput {
  readonly items: readonly ControlPlaneConfigRevision[]
  readonly source: 'db' | 'backup'
  readonly isDbAvailable: boolean
}

/** Output payload for `secrets.listKeys`. */
export interface SecretsListKeysOutput {
  readonly keys: readonly string[]
}

/** Input payload for `secrets.setKey`. */
export interface SecretsSetKeyInput {
  readonly key: string
  readonly value: string
}

/** Output payload for `secrets.setKey`. */
export interface SecretsSetKeyOutput {
  readonly ok: true
  readonly key: string
}

/** Input payload for `secrets.deleteKey`. */
export interface SecretsDeleteKeyInput {
  readonly key: string
}

/** Output payload for `secrets.deleteKey`. */
export interface SecretsDeleteKeyOutput {
  readonly isDeleted: boolean
  readonly key: string
}

/** Input payload for `plugins.toggle`. */
export interface PluginsToggleInput {
  readonly id: string
  readonly enabled: boolean
}

/** Output payload for `plugins.toggle`. */
export interface PluginsToggleOutput {
  readonly id: string
  readonly enabled: boolean
  readonly record: ControlPlaneEntryRecord | null
}

/** Input payload for `plugins.reload`. */
export interface PluginsReloadInput {
  readonly id: string
}

/** Output payload for `plugins.reload`. */
export interface PluginsReloadOutput {
  readonly record: ControlPlaneEntryRecord
}

/** Input payload for `filters.explain`. */
export interface FiltersExplainInput {
  readonly ast: FilterAst
  readonly input: FilterEvalInput
}

/** Input payload for `filters/validate` (offline AST + ReDoS validation). */
export interface FiltersValidateInput {
  readonly ast: unknown
}

/** Output payload for `filters/validate`. */
export interface FiltersValidateOutput {
  readonly valid: boolean
  readonly nodeCount?: number
  readonly ast?: FilterAst
  readonly issues: readonly ControlPlaneFilterValidationIssue[]
}

/** Input payload for `filters/listChannelRules`. */
export interface FiltersListChannelRulesInput {
  readonly scopeType?: ControlPlaneRuleScopeType
  readonly scopeId?: string
  readonly pluginId?: string
}

/** Output payload for `filters/listChannelRules`. */
export interface FiltersListChannelRulesOutput {
  readonly items: readonly ControlPlaneChannelRule[]
}

/** Input payload for `filters/saveChannelRule`. */
export interface FiltersSaveChannelRuleInput {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  readonly filter?: FilterAst | null
}

/** Output payload for `filters/saveChannelRule`. */
export interface FiltersSaveChannelRuleOutput {
  readonly rule: ControlPlaneChannelRule
}

/** Input payload for `filters/deleteChannelRule`. */
export interface FiltersDeleteChannelRuleInput {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
}

/** Output payload for `filters/deleteChannelRule`. */
export interface FiltersDeleteChannelRuleOutput {
  readonly isDeleted: boolean
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
}

/** Input payload for `filters/dryRunPlugin`. */
export interface FiltersDryRunPluginInput {
  readonly pluginId: string
  readonly staticAst?: FilterAst | null
  readonly input?: FilterEvalInput
}

/** Output payload for `filters/dryRunPlugin`. */
export type FiltersDryRunPluginOutput = ControlPlanePluginDryRunResult

/** Output payload for `permissions/getLevels`. */
export interface PermissionsGetLevelsOutput {
  readonly rev: number
  readonly levels: readonly ControlPlanePermissionLevel[]
}

/** Input payload for `permissions/saveLevels`. */
export interface PermissionsSaveLevelsInput {
  readonly expectedRev?: number
  readonly summary?: string
  readonly levels: readonly ControlPlanePermissionLevel[]
}

/** Output payload for `permissions/saveLevels`. */
export interface PermissionsSaveLevelsOutput {
  readonly rev: number
  readonly snapshotHash: string
  readonly levels: readonly ControlPlanePermissionLevel[]
}

/** Input payload for `permissions/listPolicies`. */
export interface PermissionsListPoliciesInput {
  readonly subjectType?: ControlPlanePolicySubjectType
  readonly subjectId?: string
  readonly capability?: string
  readonly cursor?: string
  readonly limit?: number
}

/** Output payload for `permissions/listPolicies`. */
export interface PermissionsListPoliciesOutput {
  readonly items: readonly ControlPlanePermissionPolicy[]
  readonly nextCursor: string | null
}

/** Input payload for `permissions/upsertPolicy`. */
export interface PermissionsUpsertPolicyInput {
  readonly subjectType: ControlPlanePolicySubjectType
  readonly subjectId: string
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly capability: string
  readonly effect: ControlPlanePolicyEffect
  readonly priority?: number
  readonly reason?: string
}

/** Output payload for `permissions/upsertPolicy`. */
export interface PermissionsUpsertPolicyOutput {
  readonly policy: ControlPlanePermissionPolicy
}

/** Input payload for `permissions/deletePolicy`. */
export interface PermissionsDeletePolicyInput {
  readonly policyId: string
}

/** Output payload for `permissions/deletePolicy`. */
export interface PermissionsDeletePolicyOutput {
  readonly isDeleted: boolean
  readonly policyId: string
}

/** Input payload for `channels/listBots`. */
export interface ChannelsListBotsInput {
  readonly platform?: string
  readonly status?: string
}

/** Output payload for `channels/listBots`. */
export interface ChannelsListBotsOutput {
  readonly items: readonly ControlPlaneBotDetail[]
}

/** Input payload for `channels/listChannels`. */
export interface ChannelsListChannelsInput {
  readonly platform?: string
  readonly routingMode?: ControlPlaneChannelRoutingMode
  readonly cursor?: string
  readonly limit?: number
}

/** Output payload for `channels/listChannels`. */
export interface ChannelsListChannelsOutput {
  readonly items: readonly ControlPlaneChannelSummary[]
  readonly nextCursor: string | null
}

/** Input payload for `channels/updateRouting`. */
export interface ChannelsUpdateRoutingInput {
  readonly platform: string
  readonly channelId: string
  readonly routingMode: ControlPlaneChannelRoutingMode
  readonly primaryBotId?: string | null
}

/** Output payload for `channels/updateRouting`. */
export interface ChannelsUpdateRoutingOutput {
  readonly platform: string
  readonly channelId: string
  readonly routingMode: ControlPlaneChannelRoutingMode
  readonly primaryBotId: string | null
  readonly updatedAt: number
}

/** Input payload for `channels/getRoutingDiagnostics`. */
export interface ChannelsGetRoutingDiagnosticsInput {
  readonly limit?: number
  readonly platform?: string
  readonly channelId?: string
  readonly reasonCode?: ControlPlaneRoutingReasonCode
}

/** Output payload for `channels/getRoutingDiagnostics`. */
export interface ChannelsGetRoutingDiagnosticsOutput {
  readonly items: readonly ControlPlaneRoutingDiagnostic[]
}

/** Input payload for `system/requestL2Restart`. */
export interface SystemRequestL2RestartInput {
  readonly reason: string
}

/** Output payload for `system/requestL2Restart`. */
export interface SystemRequestL2RestartOutput {
  readonly accepted: true
  readonly reason: string
  readonly requestedBy: string
  readonly requestedAt: number
}

/** Input payload for `approvals.list`. */
export interface ApprovalsListInput {
  readonly status?: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
  readonly sessionId?: string
  readonly limit?: number
}

/** Output payload for `approvals.list`. */
export interface ApprovalsListOutput {
  readonly items: readonly ControlPlaneApprovalItem[]
}

/** Input payload for `approvals.resolve`. */
export interface ApprovalsResolveInput {
  readonly approvalId: string
  readonly decision: 'approved' | 'rejected'
  readonly reason?: string
  readonly editedArgs?: Readonly<Record<string, unknown>>
}

/** Output payload for `approvals.resolve`. */
export interface ApprovalsResolveOutput {
  readonly approvalId: string
  readonly status: 'approved' | 'rejected'
  readonly resolvedBy: string
  readonly resolvedAt: number
}

/** Output payload for `explorer.tables`. */
export interface ExplorerTablesOutput {
  readonly dialect: string
  readonly tables: readonly ControlPlaneExplorerTableSummary[]
}

/** Input payload for `explorer/queryTable` (strictly whitelisted core tables, zero raw SQL). */
export interface ExplorerQueryTableInput {
  readonly table: ControlPlaneExplorerTableName
  readonly cursor?: string
  readonly offset?: number
  readonly limit?: number
  readonly sortDirection?: 'asc' | 'desc'
}

/** Output payload for `explorer/queryTable` with redacted row records. */
export interface ExplorerQueryTableOutput {
  readonly table: ControlPlaneExplorerTableName
  readonly rows: readonly Readonly<Record<string, unknown>>[]
  readonly totalCount: number
  readonly offset: number
  readonly nextCursor: string | null
}

/** Input payload for `agent/listSessions`. */
export interface AgentListSessionsInput {
  readonly cursor?: string
  readonly limit?: number
  readonly status?: string
  readonly includeArchived?: boolean
  readonly platform?: string
  readonly channelId?: string
}

/** Output payload for `agent/listSessions`. */
export interface AgentListSessionsOutput {
  readonly items: readonly ControlPlaneAgentSessionSummary[]
  readonly nextCursor: string | null
}

/** Input payload for `agent/cancelTurn`. */
export interface AgentCancelTurnInput {
  readonly turnId: string
  readonly reason?: string
}

/** Output payload for `agent/cancelTurn`. */
export interface AgentCancelTurnOutput {
  readonly turnId: string
  readonly isCancelled: boolean
}

/** Input payload for `agent/cancelSession`. */
export interface AgentCancelSessionInput {
  readonly sessionId: string
  readonly reason?: string
}

/** Output payload for `agent/cancelSession`. */
export interface AgentCancelSessionOutput {
  readonly sessionId: string
  readonly isCancelled: boolean
}

/** Input payload for `agent/archiveSession`. */
export interface AgentArchiveSessionInput {
  readonly sessionId: string
}

/** Output payload for `agent/archiveSession`. */
export interface AgentArchiveSessionOutput {
  readonly sessionId: string
  readonly isArchived: boolean
}

/** Input payload for `agent/unarchiveSession`. */
export interface AgentUnarchiveSessionInput {
  readonly sessionId: string
}

/** Output payload for `agent/unarchiveSession`. */
export interface AgentUnarchiveSessionOutput {
  readonly sessionId: string
  readonly isUnarchived: boolean
}

/** Input payload for `agent/deleteSession`. */
export interface AgentDeleteSessionInput {
  readonly sessionId: string
}

/** Output payload for `agent/deleteSession`. */
export interface AgentDeleteSessionOutput {
  readonly sessionId: string
  readonly isDeleted: boolean
}

/** Input payload for `agent/executePlan`. */
export interface AgentExecutePlanInput {
  readonly sessionId: string
  readonly planId: string
  readonly modelId?: string
  readonly approvalMode?: ControlPlaneApprovalMode
  readonly workingDirectory?: string
  readonly systemPrompt?: string
  readonly temperature?: number
  readonly maxOutputTokens?: number
  readonly reasoningEffort?: ControlPlaneReasoningEffort
  readonly maxSteps?: number
  readonly disabledTools?: readonly string[]
  readonly isMemoryEnabled?: boolean
}

/** Output payload for `agent/executePlan`. */
export interface AgentExecutePlanOutput {
  readonly sessionId: string
  readonly planId: string
  readonly turnId: string
  readonly isQueued: boolean
}

/** Input payload for `agent/forkSession`. */
export interface AgentForkSessionInput {
  readonly sessionId: string
  readonly upToSeq?: number
  readonly modelId?: string
}

/** Output payload for `agent/forkSession`. */
export interface AgentForkSessionOutput {
  readonly session: ControlPlaneAgentSessionSummary
}

/** Input payload for `agent/listMemories`. */
export interface AgentListMemoriesInput {
  readonly namespaceType?: ControlPlaneMemoryNamespaceType
  readonly namespaceId?: string
  readonly category?: ControlPlaneMemoryCategory
  readonly allowPrivate?: boolean
  readonly limit?: number
  readonly offset?: number
}

/** Output payload for `agent/listMemories`. */
export interface AgentListMemoriesOutput {
  readonly items: readonly ControlPlaneAgentMemoryItem[]
}

/** Input payload for `agent/updateMemory` (create, partial/full update, or delete by ID). */
export type AgentUpdateMemoryInput =
  | {
      readonly id: string
      readonly delete: true
    }
  | {
      readonly id?: string
      readonly delete?: false
      readonly namespaceType: ControlPlaneMemoryNamespaceType
      readonly namespaceId: string
      readonly category: ControlPlaneMemoryCategory
      readonly title: string
      readonly content: string
      readonly visibility?: ControlPlaneMemoryVisibility
      readonly confidence?: number
      readonly sourceSessionId?: string | null
    }
  | {
      readonly id: string
      readonly delete?: false
      readonly namespaceType?: ControlPlaneMemoryNamespaceType
      readonly namespaceId?: string
      readonly category?: ControlPlaneMemoryCategory
      readonly title?: string
      readonly content?: string
      readonly visibility?: ControlPlaneMemoryVisibility
      readonly confidence?: number
      readonly sourceSessionId?: string | null
    }

/** Output payload for `agent/updateMemory`. */
export interface AgentUpdateMemoryOutput {
  readonly memory: ControlPlaneAgentMemoryItem | null
  readonly isDeleted: boolean
}

/** Input payload for `agent.submitMessage`. */
export interface AgentSubmitMessageInput {
  readonly sessionId?: string
  readonly profileId?: string
  readonly text: string
  readonly attachments?: readonly ControlPlaneChatAttachment[]
  readonly contextBlocks?: readonly string[]
  readonly modelId?: string
  readonly systemPrompt?: string
  readonly temperature?: number
  readonly maxOutputTokens?: number
  readonly reasoningEffort?: ControlPlaneReasoningEffort
  readonly maxSteps?: number
  readonly allowedTools?: readonly string[]
  readonly disabledTools?: readonly string[]
  readonly isMemoryEnabled?: boolean
  readonly inboxMode?: ControlPlaneInboxMode
  readonly approvalMode?: ControlPlaneApprovalMode
  readonly executionMode?: ControlPlaneExecutionMode
  readonly workingDirectory?: string
}

/** Output payload for `agent.submitMessage`. */
export interface AgentSubmitMessageOutput {
  readonly sessionId: string
  readonly turnId: string
  readonly isQueued: boolean
}

/** Input payload for `agent/getThread`. */
export interface AgentGetThreadInput {
  readonly sessionId: string
  readonly afterSeq?: number
  readonly beforeSeq?: number
  readonly tail?: boolean
  readonly cursor?: string
  readonly limit?: number
}

/** Output payload for `agent/getThread`. */
export interface AgentGetThreadOutput {
  readonly session: ControlPlaneAgentSessionSummary
  readonly events: readonly ControlPlaneAgentEventItem[]
  readonly nextCursor: string | null
  readonly prevCursor?: string | null
}

/** Merged user-ID pair recorded in a persisted identity rebind failure. */
export interface IdentityMergedPair {
  readonly fromUserId: string
  readonly toUserId: string
  readonly platformUid?: string
}

/** Persisted unresolved identity merge rebind failure record returned by `identity/*` RPCs. */
export interface PersistedIdentityRebindFailure {
  readonly id: string
  readonly listenerName: string
  readonly errorMessage: string
  readonly fromPlatform: string
  readonly toPlatform: string
  readonly mergedPairs: readonly IdentityMergedPair[]
  readonly retryCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Output payload for `identity/listRebindFailures`. */
export interface IdentityListRebindFailuresOutput {
  readonly items: readonly PersistedIdentityRebindFailure[]
}

/** Input payload for `identity/retryRebindFailures`. */
export interface IdentityRetryRebindFailuresInput {
  readonly failureId?: string
}

/** Output payload for `identity/retryRebindFailures`. */
export interface IdentityRetryRebindFailuresOutput {
  readonly attemptedCount: number
  readonly resolvedIds: readonly string[]
  readonly skippedMissingListenerIds: readonly string[]
  readonly remainingFailures: readonly PersistedIdentityRebindFailure[]
}

/** Input payload for `mcpApps/list`. */
export interface McpAppsListInput {
  readonly pluginId?: string
}

/** Output payload for `mcpApps/list`. */
export interface McpAppsListOutput {
  readonly items: readonly McpAppDescriptor[]
}

/** Input payload for `mcpApps/issueSessionToken`. */
export interface McpAppsIssueSessionTokenInput {
  readonly pluginId: string
  readonly appId: string
  readonly ttlMs?: number
}

/** Short-lived, single-app-scoped one-time bridge token issued by `mcpApps/issueSessionToken`. */
export interface McpAppsIssueSessionTokenOutput {
  readonly appSessionToken: string
  readonly pluginId: string
  readonly appId: string
  readonly allowedRpcs: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number
  readonly isOneTime: true
}

/** Input payload for `mcpApps/verifySessionToken` (atomically consumes a one-time token). */
export interface McpAppsVerifySessionTokenInput {
  readonly pluginId: string
  readonly appId: string
  readonly appSessionToken: string
}

/** Output payload returned after atomically consuming a valid one-time `appSessionToken`. */
export interface McpAppsVerifySessionTokenOutput {
  readonly isValid: true
  readonly pluginId: string
  readonly appId: string
  readonly allowedRpcs: readonly string[]
  readonly expiresAt: number
}

/** Input payload for `plugins/catalog`. */
export interface PluginsCatalogInput {
  readonly category?: ControlPlanePluginCategory
  readonly keyword?: string
  readonly onlyConfigured?: boolean
}

/** Output payload for `plugins/catalog`. */
export interface PluginsCatalogOutput {
  readonly rev: number
  readonly schemaVersion: 1 | 2
  readonly items: readonly ControlPlaneInstalledPluginSummary[]
}

/** Input payload for `plugins/getDetail`. */
export interface PluginsGetDetailInput {
  /** Canonical package name (e.g. `@elysia-ai/plugin-webui`) or entry ID (e.g. `webui`). */
  readonly pluginOrEntryId: string
}

/** Output payload for `plugins/getDetail`. */
export interface PluginsGetDetailOutput {
  readonly rev: number
  readonly packageName: string
  readonly version: string
  readonly description: string
  readonly isInstalled: boolean
  readonly isOfficial: boolean
  readonly isProtected: boolean
  readonly manifest: ControlPlanePluginManifest
  readonly iconDataUrl?: string
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly selectedEntryId?: string
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null
  readonly customConfigEntryUrl?: string
}

/** Input payload for `plugins/createEntry`. */
export interface PluginsCreateEntryInput {
  readonly expectedRev: number
  readonly summary?: string
  readonly dryRun?: boolean
  readonly entry: {
    readonly id: string
    readonly plugin: string
    readonly enabled?: boolean
    readonly required?: boolean
    readonly group?: string
    readonly when?: string
    readonly filter?: string | Readonly<Record<string, unknown>>
    readonly config?: Readonly<Record<string, unknown>>
  }
}

/** Input payload for `plugins/updateEntry`. */
export interface PluginsUpdateEntryInput {
  readonly expectedRev: number
  readonly entryId: string
  readonly summary?: string
  readonly dryRun?: boolean
  readonly patch: {
    readonly enabled?: boolean
    readonly required?: boolean
    readonly group?: string | null
    readonly when?: string | null
    readonly filter?: string | Readonly<Record<string, unknown>> | null
    readonly config?: Readonly<Record<string, unknown>>
  }
}

/** Input payload for `plugins/deleteEntry`. */
export interface PluginsDeleteEntryInput {
  readonly expectedRev: number
  readonly entryId: string
  readonly summary?: string
  readonly dryRun?: boolean
}

/** Input payload for `plugins/cloneEntry`. */
export interface PluginsCloneEntryInput {
  readonly expectedRev: number
  readonly sourceEntryId: string
  readonly newEntryId: string
  readonly enabled?: boolean
  readonly summary?: string
}

/** Input payload for `plugins/reorderEntries`. */
export interface PluginsReorderEntriesInput {
  readonly expectedRev: number
  readonly orderedEntryIds: readonly string[]
  readonly summary?: string
}

/** Input payload for `plugins/inspect`. */
export interface PluginsInspectInput {
  readonly plugin: string
}

/** Output payload for `plugins/inspect`. */
export interface PluginsInspectOutput {
  readonly plugin: string
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null
}

/** Input payload for `plugins/marketSearch`. */
export interface PluginsMarketSearchInput {
  readonly query?: string
  readonly category?: ControlPlanePluginCategory
  readonly size?: number
}

/** Output payload for `plugins/marketSearch`. */
export interface PluginsMarketSearchOutput {
  readonly registry: string
  readonly items: readonly ControlPlaneMarketSearchItem[]
  readonly total: number
}

/** Input payload for `plugins/marketDetail`. */
export interface PluginsMarketDetailInput {
  readonly packageName: string
}

/** Output payload for `plugins/marketDetail`. */
export interface PluginsMarketDetailOutput {
  readonly registry: string
  readonly detail: ControlPlaneMarketPackageDetail
}

/** Input payload for `plugins/install`. */
export interface PluginsInstallInput {
  readonly packageSpec: string
  readonly autoAddEntry?: boolean
  readonly entryId?: string
  readonly enableEntry?: boolean
}

/** Output payload for `plugins/install`. */
export interface PluginsInstallOutput {
  readonly jobId: string
  readonly packageName: string
  readonly installedVersion?: string
  readonly registry: string
  readonly addedEntryId?: string
  readonly durationMs: number
}

/** Input payload for `plugins/uninstall`. */
export interface PluginsUninstallInput {
  readonly packageName: string
  readonly removeEntries?: boolean
}

/** Output payload for `plugins/uninstall`. */
export interface PluginsUninstallOutput {
  readonly jobId: string
  readonly packageName: string
  readonly removedEntryIds: readonly string[]
  readonly durationMs: number
}

/** Input payload for `llm/listModels`. */
export interface LlmListModelsInput {
  readonly providerId?: string
}

/** Output payload for `llm/listModels`. */
export interface LlmListModelsOutput {
  readonly defaultModel: string
  readonly configuredDefaultModel?: string
  readonly isConfiguredDefaultOnline?: boolean
  readonly items: readonly ControlPlaneLlmModelItem[]
}

/** Input payload for `llm/discoverModels` (single-protocol or multi-protocol matrix). */
export interface LlmDiscoverModelsInput {
  readonly protocol?: ControlPlaneLlmProtocolInput
  readonly baseUrl?: string
  /** Literal API key or `${secret:key}` / `${env:key}` reference resolved server-side. */
  readonly apiKey?: string
  readonly organization?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly customProtocol?: Readonly<Record<string, unknown>>
  readonly customProtocols?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly protocols?: readonly LlmDiscoverProtocolTarget[]
  readonly keys?: readonly LlmDiscoverKeyInput[]
  readonly fetchEndpoints?: readonly LlmDiscoverFetchEndpointInput[]
}

/** Output payload for `llm/discoverModels`. */
export interface LlmDiscoverModelsOutput {
  readonly endpoint: string
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
  readonly ok?: boolean
  readonly endpointUrl?: string
  readonly models?: readonly LlmMatrixDiscoveredModel[]
  readonly warnings?: readonly LlmDiscoverWarningItem[]
}

/** Input payload for `llm/setDefaultModel`. */
export interface LlmSetDefaultModelInput {
  readonly modelId: string
}

/** Output payload for `llm/setDefaultModel`. */
export interface LlmSetDefaultModelOutput {
  readonly defaultModel: string
  readonly rev: number
}

/** Output payload for `agent/listTools`. */
export interface AgentListToolsOutput {
  readonly items: readonly ControlPlaneAgentToolItem[]
}

/** Output payload for `agent/listSkills`. */
export interface AgentListSkillsOutput {
  readonly items: readonly ControlPlaneAgentSkillItem[]
}

/** Output payload for `agent/listProfiles`. */
export interface AgentListProfilesOutput {
  readonly items: readonly ControlPlaneAgentProfileItem[]
}

/** Complete typed map of built-in control plane RPC endpoints (`<namespace>/<method>`). */
export interface BuiltinRpcContractMap {
  readonly 'system/health': {
    readonly input: EmptyRpcInput
    readonly output: ControlPlaneHealthSnapshot
  }
  readonly 'system/requestL2Restart': {
    readonly input: SystemRequestL2RestartInput
    readonly output: SystemRequestL2RestartOutput
  }
  readonly 'diagnostics/logs': {
    readonly input: DiagnosticsLogsInput
    readonly output: DiagnosticsLogsOutput
  }
  readonly 'diagnostics/plugins': {
    readonly input: DiagnosticsPluginsInput
    readonly output: DiagnosticsPluginsOutput
  }
  readonly 'diagnostics/missingDeps': {
    readonly input: EmptyRpcInput
    readonly output: DiagnosticsMissingDepsOutput
  }
  readonly 'diagnostics/exportBundle': {
    readonly input: DiagnosticsExportBundleInput
    readonly output: DiagnosticsExportBundleOutput
  }
  readonly 'config/getMasked': {
    readonly input: EmptyRpcInput
    readonly output: ControlPlaneMaskedConfigSnapshot
  }
  readonly 'config/getSchemas': {
    readonly input: EmptyRpcInput
    readonly output: ConfigGetSchemasOutput
  }
  readonly 'config/validate': {
    readonly input: ConfigValidateInput
    readonly output: ConfigValidateOutput
  }
  readonly 'config/previewPatch': {
    readonly input: ConfigPreviewPatchInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'config/patch': {
    readonly input: ConfigPatchInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'config/revisions': {
    readonly input: ConfigRevisionsInput
    readonly output: ConfigRevisionsOutput
  }
  readonly 'config/rollback': {
    readonly input: ConfigRollbackInput
    readonly output: ConfigRollbackOutput
  }
  readonly 'secrets/listKeys': {
    readonly input: EmptyRpcInput
    readonly output: SecretsListKeysOutput
  }
  readonly 'secrets/setKey': {
    readonly input: SecretsSetKeyInput
    readonly output: SecretsSetKeyOutput
  }
  readonly 'secrets/deleteKey': {
    readonly input: SecretsDeleteKeyInput
    readonly output: SecretsDeleteKeyOutput
  }
  readonly 'plugins/toggle': {
    readonly input: PluginsToggleInput
    readonly output: PluginsToggleOutput
  }
  readonly 'plugins/reload': {
    readonly input: PluginsReloadInput
    readonly output: PluginsReloadOutput
  }
  readonly 'plugins/retryFailed': {
    readonly input: PluginsRetryFailedInput
    readonly output: PluginsRetryFailedOutput
  }
  readonly 'plugins/catalog': {
    readonly input: PluginsCatalogInput
    readonly output: PluginsCatalogOutput
  }
  readonly 'plugins/getDetail': {
    readonly input: PluginsGetDetailInput
    readonly output: PluginsGetDetailOutput
  }
  readonly 'plugins/createEntry': {
    readonly input: PluginsCreateEntryInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'plugins/updateEntry': {
    readonly input: PluginsUpdateEntryInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'plugins/deleteEntry': {
    readonly input: PluginsDeleteEntryInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'plugins/cloneEntry': {
    readonly input: PluginsCloneEntryInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'plugins/reorderEntries': {
    readonly input: PluginsReorderEntriesInput
    readonly output: ControlPlaneConfigPatchResult
  }
  readonly 'plugins/inspect': {
    readonly input: PluginsInspectInput
    readonly output: PluginsInspectOutput
  }
  readonly 'plugins/marketSearch': {
    readonly input: PluginsMarketSearchInput
    readonly output: PluginsMarketSearchOutput
  }
  readonly 'plugins/marketDetail': {
    readonly input: PluginsMarketDetailInput
    readonly output: PluginsMarketDetailOutput
  }
  readonly 'plugins/install': {
    readonly input: PluginsInstallInput
    readonly output: PluginsInstallOutput
  }
  readonly 'plugins/uninstall': {
    readonly input: PluginsUninstallInput
    readonly output: PluginsUninstallOutput
  }
  readonly 'llm/listModels': {
    readonly input: LlmListModelsInput
    readonly output: LlmListModelsOutput
  }
  readonly 'llm/discoverModels': {
    readonly input: LlmDiscoverModelsInput
    readonly output: LlmDiscoverModelsOutput
  }
  readonly 'llm/quickSetup': {
    readonly input: LlmQuickSetupInput
    readonly output: LlmQuickSetupOutput
  }
  readonly 'llm/setDefaultModel': {
    readonly input: LlmSetDefaultModelInput
    readonly output: LlmSetDefaultModelOutput
  }
  readonly 'agent/onboardingStatus': {
    readonly input: EmptyRpcInput
    readonly output: AgentOnboardingStatusOutput
  }
  readonly 'agent/listTools': {
    readonly input: EmptyRpcInput
    readonly output: AgentListToolsOutput
  }
  readonly 'agent/listSkills': {
    readonly input: EmptyRpcInput
    readonly output: AgentListSkillsOutput
  }
  readonly 'agent/listProfiles': {
    readonly input: EmptyRpcInput
    readonly output: AgentListProfilesOutput
  }
  readonly 'filters/explain': {
    readonly input: FiltersExplainInput
    readonly output: FilterExplainResponse
  }
  readonly 'filters/validate': {
    readonly input: FiltersValidateInput
    readonly output: FiltersValidateOutput
  }
  readonly 'filters/listChannelRules': {
    readonly input: FiltersListChannelRulesInput
    readonly output: FiltersListChannelRulesOutput
  }
  readonly 'filters/saveChannelRule': {
    readonly input: FiltersSaveChannelRuleInput
    readonly output: FiltersSaveChannelRuleOutput
  }
  readonly 'filters/deleteChannelRule': {
    readonly input: FiltersDeleteChannelRuleInput
    readonly output: FiltersDeleteChannelRuleOutput
  }
  readonly 'filters/dryRunPlugin': {
    readonly input: FiltersDryRunPluginInput
    readonly output: FiltersDryRunPluginOutput
  }
  readonly 'permissions/getLevels': {
    readonly input: EmptyRpcInput
    readonly output: PermissionsGetLevelsOutput
  }
  readonly 'permissions/saveLevels': {
    readonly input: PermissionsSaveLevelsInput
    readonly output: PermissionsSaveLevelsOutput
  }
  readonly 'permissions/listPolicies': {
    readonly input: PermissionsListPoliciesInput
    readonly output: PermissionsListPoliciesOutput
  }
  readonly 'permissions/upsertPolicy': {
    readonly input: PermissionsUpsertPolicyInput
    readonly output: PermissionsUpsertPolicyOutput
  }
  readonly 'permissions/deletePolicy': {
    readonly input: PermissionsDeletePolicyInput
    readonly output: PermissionsDeletePolicyOutput
  }
  readonly 'channels/listBots': {
    readonly input: ChannelsListBotsInput
    readonly output: ChannelsListBotsOutput
  }
  readonly 'channels/listChannels': {
    readonly input: ChannelsListChannelsInput
    readonly output: ChannelsListChannelsOutput
  }
  readonly 'channels/updateRouting': {
    readonly input: ChannelsUpdateRoutingInput
    readonly output: ChannelsUpdateRoutingOutput
  }
  readonly 'channels/getRoutingDiagnostics': {
    readonly input: ChannelsGetRoutingDiagnosticsInput
    readonly output: ChannelsGetRoutingDiagnosticsOutput
  }
  readonly 'approvals/list': {
    readonly input: ApprovalsListInput
    readonly output: ApprovalsListOutput
  }
  readonly 'approvals/resolve': {
    readonly input: ApprovalsResolveInput
    readonly output: ApprovalsResolveOutput
  }
  readonly 'explorer/tables': {
    readonly input: EmptyRpcInput
    readonly output: ExplorerTablesOutput
  }
  readonly 'explorer/queryTable': {
    readonly input: ExplorerQueryTableInput
    readonly output: ExplorerQueryTableOutput
  }
  readonly 'agent/listSessions': {
    readonly input: AgentListSessionsInput
    readonly output: AgentListSessionsOutput
  }
  readonly 'agent/cancelTurn': {
    readonly input: AgentCancelTurnInput
    readonly output: AgentCancelTurnOutput
  }
  readonly 'agent/cancelSession': {
    readonly input: AgentCancelSessionInput
    readonly output: AgentCancelSessionOutput
  }
  readonly 'agent/archiveSession': {
    readonly input: AgentArchiveSessionInput
    readonly output: AgentArchiveSessionOutput
  }
  readonly 'agent/unarchiveSession': {
    readonly input: AgentUnarchiveSessionInput
    readonly output: AgentUnarchiveSessionOutput
  }
  readonly 'agent/deleteSession': {
    readonly input: AgentDeleteSessionInput
    readonly output: AgentDeleteSessionOutput
  }
  readonly 'agent/executePlan': {
    readonly input: AgentExecutePlanInput
    readonly output: AgentExecutePlanOutput
  }
  readonly 'agent/forkSession': {
    readonly input: AgentForkSessionInput
    readonly output: AgentForkSessionOutput
  }
  readonly 'agent/listMemories': {
    readonly input: AgentListMemoriesInput
    readonly output: AgentListMemoriesOutput
  }
  readonly 'agent/updateMemory': {
    readonly input: AgentUpdateMemoryInput
    readonly output: AgentUpdateMemoryOutput
  }
  readonly 'agent/submitMessage': {
    readonly input: AgentSubmitMessageInput
    readonly output: AgentSubmitMessageOutput
  }
  readonly 'agent/getThread': {
    readonly input: AgentGetThreadInput
    readonly output: AgentGetThreadOutput
  }
  readonly 'identity/listRebindFailures': {
    readonly input: EmptyRpcInput
    readonly output: IdentityListRebindFailuresOutput
  }
  readonly 'identity/retryRebindFailures': {
    readonly input: IdentityRetryRebindFailuresInput
    readonly output: IdentityRetryRebindFailuresOutput
  }
  readonly 'mcpApps/list': {
    readonly input: McpAppsListInput
    readonly output: McpAppsListOutput
  }
  readonly 'mcpApps/issueSessionToken': {
    readonly input: McpAppsIssueSessionTokenInput
    readonly output: McpAppsIssueSessionTokenOutput
  }
  readonly 'mcpApps/verifySessionToken': {
    readonly input: McpAppsVerifySessionTokenInput
    readonly output: McpAppsVerifySessionTokenOutput
  }
}

/** Union of all built-in `<namespace>/<method>` RPC route identifiers. */
export type BuiltinRpcKey = keyof BuiltinRpcContractMap
