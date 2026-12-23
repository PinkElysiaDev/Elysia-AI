/**
 * Public entrypoint for `@elysia-ai/runtime` (L2): Filter AST & dynamic rules (`ctx.filters`),
 * two-layer dynamic permissions (`ctx.permissions`), Element-aware tokenizer & Zod args,
 * i18n with Element interpolation (`ctx.i18n`), cross-platform identity (`ctx.identity`),
 * inbound/outbound pipeline & multi-bot channel routing (`ctx.runtime`), unified command &
 * Agent Tool bridge (`ctx.commands`), and M2 scheduler (`ctx.scheduler`).
 */

import type { CommandService } from './commands/service.ts'
import type { FilterService } from './filters/service.ts'
import type { I18nService } from './i18n/service.ts'
import type { IdentityService } from './identity/service.ts'
import type { PermissionService } from './permissions/service.ts'
import type { RuntimeService } from './runtime/service.ts'
import type { InboundSession } from './runtime/session.ts'
import type { SchedulerService } from './scheduler/service.ts'

export type { IdentityUsersMergedEvent, MergedUserPair } from '@elysia-ai/kernel'
export {
  ADMIN_OPS_CAPABILITY,
  ADMIN_OPS_COMMAND_NAME,
  type AdminOpsCapability,
  type AdminOpsCommandDeps,
  type AdminOpsCommandName,
  BindCommandArgsSchema,
  ClaimCommandArgsSchema,
  PluginChannelRuleArgsSchema,
  registerAdminOpsCommands,
  UnbindCommandArgsSchema,
} from './commands/admin-ops.ts'
export {
  type CommandArgFieldDescriptor,
  type CommandArgIssue,
  CommandArgKind,
  type CommandArgMeta,
  cmdArgs,
  formatCommandUsage,
  inspectCommandArgsSchema,
  type ParseCommandArgsOptions,
  parseCommandArgs,
  parseDurationMs,
  type ResolveCommandArgsResult,
  resolveCommandArgs,
} from './commands/args.ts'
export {
  CommandErrorCode,
  type CommandHandlerOutput,
  type CommandInvocationContext,
  type CommandListItem,
  type CommandRegistryChangeEvent,
  type CommandService,
  CommandServiceImpl,
  type CommandServiceOptions,
  type CommandSpec,
  type ExposedCommandToolDescriptor,
  InvocationSource,
  type NativeSlashDescriptor,
  type ProgrammaticInvokeInput,
  type ProgrammaticInvokeResult,
  type ResolvedCommandMatch,
  type SyncNativeCommandsOptions,
  type SyncNativeCommandsResult,
  ToolRiskLevel,
} from './commands/service.ts'
export {
  type CommandToken,
  type ElementCommandToken,
  isElementCommandToken,
  isOptionCommandToken,
  isTextCommandToken,
  type OptionCommandToken,
  RUNTIME_COMMAND_INVALID_ARGS_CODE,
  type TextCommandToken,
  tokenizeCommandElements,
} from './commands/tokenizer.ts'
export {
  type CompiledFilter,
  type CompileFilterOptions,
  compileFilterAst,
  deriveFilterScene,
  evaluateFilter,
  explainFilter,
  type FilterAst,
  FilterAstSchema,
  FilterErrorCode,
  type FilterEvalInput,
  type FilterExplainNode,
  FilterField,
  type FilterNode,
  FilterScene,
  type FilterValidationIssue,
  type FilterValidationResult,
  MAX_FILTER_DEPTH,
  MAX_FILTER_NODES,
  MAX_FILTER_SET_SIZE,
  parseFilterExpression,
  validateFilterAst,
} from './filters/ast.ts'
export {
  type CompileGlobOptions,
  compileGlobMatcher,
  compileSafeRegex,
  DEFAULT_MAX_REGEX_INPUT_LENGTH,
  FILTER_UNSAFE_REGEX_CODE,
  isLinearGlobMatch,
  isSafeRegexMatch,
  MAX_GLOB_PATTERN_LENGTH,
  MAX_REGEX_AMBIGUITY_FACTOR,
  MAX_REGEX_GROUP_DEPTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_REGEX_QUANTIFIER_BOUND,
  type RegexSafetyResult,
  type SafeRegexFlags,
  validateLinearRegex,
} from './filters/regex-guard.ts'
export {
  type ChannelRuleRecord,
  FILTER_SCOPE_SYMBOL,
  type FilterService,
  FilterServiceImpl,
  type FilterServiceOptions,
  getScopedPluginId,
  hasContextFilterScope,
  type ListChannelRulesQuery,
  matchesContextFailClosed,
  type PluginDryRunResult,
  RuleScopeType,
  type SetChannelRuleInput,
} from './filters/service.ts'
export {
  buildBcp47FallbackChain,
  type I18nService,
  I18nServiceImpl,
  type I18nServiceOptions,
  normalizeBcp47Locale,
  type ResolveLocaleInput,
} from './i18n/service.ts'
export {
  BIND_CODE_ALPHABET,
  BIND_CODE_GROUP_SIZE,
  BIND_CODE_RAW_LENGTH,
  BindCodeErrorCode,
  BindCodeStore,
  type BindCodeStoreOptions,
  type BindCodeTicket,
  type BindLockoutEvent,
  type BindLockoutStatus,
  type ConsumeBindCodeInput,
  type ConsumedBindCode,
  DEFAULT_BIND_CODE_TTL_MS,
  DEFAULT_BIND_LOCKOUT_DURATION_MS,
  DEFAULT_MAX_FAILED_BIND_ATTEMPTS,
  generateBindCode,
  type IssueBindCodeInput,
  normalizeBindCode,
} from './identity/bind-code.ts'
export {
  type AdminIdentityRecord,
  IdentityErrorCode,
  type IdentityLinkRecord,
  type IdentityMergeRebindFailure,
  type IdentityService,
  IdentityServiceImpl,
  type IdentityServiceOptions,
  type LinkPlatformInput,
  type MigratePlatformDomainInput,
  type MigratePlatformDomainResult,
  type PersistedIdentityRebindFailure,
  type Principal,
  parsePersistedRebindFailureRow,
  type RawIdentityRebindFailureRow,
  type RebindMergedUsersInput,
  type RebindMergedUsersResult,
  type RedeemBindCodeInput,
  type RedeemBindCodeResult,
  type ResolveOrCreateAccountInput,
  type RetryPendingRebindsOptions,
  type RetryPendingRebindsResult,
  sanitizeRebindErrorMessage,
  type UnlinkPlatformOptions,
  UserFlag,
  type UserRecord,
} from './identity/service.ts'
export {
  type CapabilityExpansionResult,
  expandCapabilitiesSafely,
  hasCapabilityCycle,
} from './permissions/cycle.ts'
export {
  type CapabilitySpec,
  DefaultTier,
  type ListPoliciesQuery,
  type PermissionDecisionCode,
  PermissionErrorCode,
  type PermissionExplainResult,
  type PermissionLevelDef,
  type PermissionPolicyPage,
  type PermissionPolicyRecord,
  type PermissionPrincipal,
  type PermissionScope,
  type PermissionService,
  PermissionServiceImpl,
  type PermissionServiceOptions,
  PolicyEffect,
  type PolicyMutationInput,
  PolicyScopeType,
  PolicySubjectType,
  resolveDefaultTierRank,
} from './permissions/service.ts'
export {
  AntiEchoGuard,
  type AntiEchoGuardOptions,
  type AntiEchoLookupInput,
  type AntiEchoPassthroughBurstInput,
  type AntiEchoPassthroughBurstVerdict,
  type AntiEchoRecordInput,
  computeEchoContentFingerprint,
  DEFAULT_ANTI_ECHO_CAPACITY,
  DEFAULT_ANTI_ECHO_TTL_MS,
  DEFAULT_MAX_SELF_ECHO_HOPS,
  isEchoHopExceeded,
  SELF_PASSTHROUGH_BURST_HEADROOM,
} from './runtime/anti-echo.ts'
export {
  DEFAULT_DEGRADED_ACTIONS_CAPACITY,
  DEFAULT_DEGRADED_ACTIONS_TTL_MS,
  DegradedActionStore,
  type DegradedActionStoreOptions,
  parseDegradedActionIndex,
  type ResolvedDegradedAction,
} from './runtime/degraded-actions.ts'
export {
  applyOutboundModeration,
  applyOutboundTextModeration,
  OUTBOUND_MODERATION_BLOCKED_REASON,
  type OutboundModerationOutcome,
  type OutboundTextModerationOutcome,
} from './runtime/outbound-guard.ts'
export {
  type BroadcastBotSelection,
  type BroadcastOptions,
  type BroadcastResult,
  type ChannelRecord,
  ChannelRouter,
  type ChannelRouterDeps,
  type ChannelRoutingApi,
  type ChannelRoutingDecision,
  ChannelRoutingMode,
  type ChannelRoutingReasonCode,
  isBotMentionedInEvent,
  RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
  UnownedChannelFallback,
} from './runtime/routing.ts'
export {
  ChannelFlag,
  HANDLED,
  type HandledResult,
  handled,
  MAX_MIDDLEWARE_DEPTH,
  type MiddlewareFn,
  type MiddlewareOptions,
  MiddlewareOrder,
  type MiddlewareResult,
  type RoutingDiagnosticEntry,
  type RuntimeEditOutcome,
  RuntimeErrorCode,
  type RuntimeService,
  RuntimeServiceImpl,
  type RuntimeServiceOptions,
  resolveEventIdentityPlatform,
  SelfMessagePolicy,
  type UpsertChannelInput,
} from './runtime/service.ts'
export {
  type CreateInboundSessionInput,
  type InboundSession,
  InboundSessionImpl,
  type PromptOptions,
  RUNTIME_SESSION_DISPOSED_CODE,
  type RuntimeSendOutcome,
} from './runtime/session.ts'
export {
  assertValidTimezone,
  type CancelReminderArgs,
  CancelReminderArgsSchema,
  type CreateReminderArgs,
  CreateReminderArgsSchema,
  computeMinimumCronIntervalMs,
  computeNextCronRunAt,
  computeRetryBackoffMs,
  type InMemoryCronOptions,
  type InsertJobWithQuotaResult,
  JobStatus,
  type ListRemindersArgs,
  ListRemindersArgsSchema,
  type ListScheduledJobsQuery,
  MisfirePolicy,
  type ParsedCronExpression,
  type PersistedJobEnvelope,
  type PersistentJobHandler,
  type PersistentJobInput,
  type PollDueJobsReport,
  parseCronExpression,
  parsePersistedJobEnvelope,
  REMIND_CANCEL_COMMAND_NAME,
  REMIND_COMMAND_NAME,
  REMIND_LIST_COMMAND_NAME,
  REMINDER_CREATE_CAPABILITY,
  REMINDER_HANDLER_KEY,
  REMINDER_MANAGE_CAPABILITY,
  REMINDER_TOOL_NAME,
  type ScheduledJobPage,
  type ScheduledJobRecord,
  ScheduledJobStatus,
  ScheduledJobStore,
  SchedulerErrorCode,
  type SchedulerRecoveryReport,
  type SchedulerService,
  SchedulerServiceImpl,
  type SchedulerServiceOptions,
  ScheduleType,
} from './scheduler/service.ts'

export { isQualifiedScopeId, validateScopedTarget } from './shared/scope-id.ts'

/** Canonical package identifier for `@elysia-ai/runtime`. */
export const RUNTIME_PACKAGE_NAME = '@elysia-ai/runtime' as const

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Authoritative L2 inbound/outbound pipeline and channel routing service. */
    runtime: RuntimeService
    /** Authoritative L2 unified command and Command-to-Agent Tool bridge service. */
    commands: CommandService
    /** Authoritative L2 two-layer dynamic permission authorization service. */
    permissions: PermissionService
    /** Authoritative L2 static Filter AST and dynamic `channel_rules` service. */
    filters: FilterService
    /** Authoritative L2 cross-platform identity resolution and binding service. */
    identity: IdentityService
    /** Authoritative L2 BCP-47 localization and Element-interpolation service. */
    i18n: I18nService
    /** Authoritative L2 lightweight in-memory and persistent job scheduling service. */
    scheduler: SchedulerService
  }

  interface Events {
    /**
     * Scoped inbound session creation event emitted by `ctx.runtime` with
     * `session[Context.filter]` welded as `thisArg` for automatic `ctx.filters` isolation.
     */
    'runtime/session-created'(this: InboundSession, session: InboundSession): void
  }
}
