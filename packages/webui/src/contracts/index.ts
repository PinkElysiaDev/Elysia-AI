/**
 * Pure type-safe control plane contracts shared between `@elysia-ai/webui` (Node)
 * and `@elysia-ai/webui-client` (browser SPA via `import type` only).
 *
 * This subpath must never import Node built-ins or server-only modules.
 */

import type { WEBUI_CONTRACTS_VERSION } from './types.ts'
import type { WsTopic } from './ws.ts'

export {
  type AgentGetThreadInput,
  type AgentGetThreadOutput,
  type AgentSubmitMessageInput,
  type AgentSubmitMessageOutput,
  type ApprovalsListInput,
  type ApprovalsListOutput,
  type ApprovalsResolveInput,
  type ApprovalsResolveOutput,
  type AuthLoginRequest,
  type AuthLoginResponse,
  type AuthStatusResponse,
  type BuiltinRpcContractMap,
  type BuiltinRpcKey,
  type ConfigPatchInput,
  type ConfigRevisionsInput,
  type ConfigRevisionsOutput,
  type ConfigValidateInput,
  type ConfigValidateOutput,
  type DiagnosticsLogsInput,
  type DiagnosticsLogsOutput,
  type DiagnosticsPluginsInput,
  type DiagnosticsPluginsOutput,
  type EmptyRpcInput,
  type ExplorerSessionsInput,
  type ExplorerSessionsOutput,
  type ExplorerTablesOutput,
  type FiltersExplainInput,
  type PluginsReloadInput,
  type PluginsReloadOutput,
  type PluginsToggleInput,
  type PluginsToggleOutput,
  RpcAccessLevel,
  type RpcErrorResponse,
  type RpcManifest,
  type RpcManifestEntry,
  type RpcMethodSpec,
  type RpcRequestContext,
  type RpcResponse,
  type RpcSafeParseResult,
  type RpcSchemaIssueLike,
  type RpcSchemaLike,
  type RpcSuccessResponse,
  type SecretsDeleteKeyInput,
  type SecretsDeleteKeyOutput,
  type SecretsListKeysOutput,
  type SecretsSetKeyInput,
  type SecretsSetKeyOutput,
} from './rpc.ts'
export {
  type BulkChipParseResult,
  type ControlPlaneAgentSessionSummary,
  type ControlPlaneApprovalItem,
  type ControlPlaneBotSummary,
  type ControlPlaneConfigPatchResult,
  type ControlPlaneConfigRevision,
  type ControlPlaneConfigValidationIssue,
  type ControlPlaneEntryDiagnostic,
  type ControlPlaneEntryRecord,
  type ControlPlaneExplorerTableSummary,
  type ControlPlaneFiberStatus,
  type ControlPlaneHealthSnapshot,
  type ControlPlaneHotReloadLevel,
  type ControlPlaneJsoncPatchOp,
  type ControlPlaneLogEntry,
  type ControlPlaneLogLevel,
  type ControlPlaneMaskedConfigSnapshot,
  type ControlPlaneRedactedPatchItem,
  type ControlPlaneServiceStatus,
  type FilterAst,
  type FilterEditorNode,
  type FilterEvalInput,
  type FilterExplainNode,
  type FilterExplainResponse,
  FilterField,
  type FilterNode,
  type McpAppBundleMode,
  type McpAppManifestEntry,
  type McpAppRegistration,
  type PublicAppOptions,
  type PublicAppUpgradeRequestLike,
  type PublicAppUpgradeSocketLike,
  type PublicAppWsUpgradeContext,
  WEBUI_CONTRACTS_VERSION,
  WebuiAuthMode,
  WebuiErrorCode,
  type WebuiErrorPayload,
  type WebuiPrincipal,
  WebuiRole,
  type WebuiSlotRegistration,
} from './types.ts'
export {
  ALL_WS_TOPICS,
  type WsBaselinePayload,
  type WsBaselineRequiredReason,
  type WsClientFrame,
  type WsServerFrame,
  WsTopic,
} from './ws.ts'

/** Metadata contract describing the control plane protocol revision and active topics. */
export interface WebuiContractsMeta {
  /** Numeric contract schema revision shared by server and SPA client. */
  readonly version: typeof WEBUI_CONTRACTS_VERSION
  /** Supported WebSocket topics available for incremental subscription. */
  readonly topics: readonly WsTopic[]
}
