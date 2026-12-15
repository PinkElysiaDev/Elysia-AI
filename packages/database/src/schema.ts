import type { ColumnType, Generated } from 'kysely'

/**
 * Authoritative list of all 12 core table names owned by the Elysia-AI schema.
 */
export const CORE_TABLE_NAMES = [
  'schema_migrations',
  'users',
  'identities',
  'identity_rebind_failures',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'config_revisions',
] as const

/** Union of all 12 core table names. */
export type CoreTableName = (typeof CORE_TABLE_NAMES)[number]

/** Fast lookup set containing all 12 core table names for runtime migration guardrails. */
export const CORE_TABLE_NAME_SET: ReadonlySet<string> = new Set<string>(CORE_TABLE_NAMES)

/**
 * Supported conversation channel kinds stored in `channels.type`.
 */
export const ChannelType = {
  DIRECT: 'direct',
  GROUP: 'group',
  CHANNEL: 'channel',
  THREAD: 'thread',
} as const

/** Union of valid `channels.type` column values. */
export type ChannelType = (typeof ChannelType)[keyof typeof ChannelType]

/**
 * Six-state multi-bot routing policy stored in `channels.routing_mode`.
 *
 * The authoritative runtime routing engine lives in `@elysia-ai/runtime`;
 * `@elysia-ai/database` defines the matching column constraint values to avoid upward dependencies.
 */
export const ChannelRoutingMode = {
  INHERIT: 'inherit',
  SHARED: 'shared',
  MENTION_ONLY: 'mention-only',
  PRIMARY_BOT: 'primary-bot',
  EXCLUSIVE_AUTO: 'exclusive-auto',
  DISABLED: 'disabled',
} as const

/** Union of valid `channels.routing_mode` column values. */
export type ChannelRoutingMode = (typeof ChannelRoutingMode)[keyof typeof ChannelRoutingMode]

/**
 * Hierarchical scope levels used by `channel_rules.scope_type` and `permission_policies.scope_type`.
 */
export const ScopeType = {
  GLOBAL: 'global',
  PLATFORM: 'platform',
  GUILD: 'guild',
  CHANNEL: 'channel',
} as const

/** Union of valid hierarchical scope types. */
export type ScopeType = (typeof ScopeType)[keyof typeof ScopeType]

/**
 * Subject kinds targeted by rows in `permission_policies.subject_type`.
 */
export const PolicySubjectType = {
  USER: 'user',
  LEVEL: 'level',
  ROLE: 'role',
  EVERYONE: 'everyone',
} as const

/** Union of valid `permission_policies.subject_type` values. */
export type PolicySubjectType = (typeof PolicySubjectType)[keyof typeof PolicySubjectType]

/**
 * Binary authorization decision effect stored in `permission_policies.effect`.
 */
export const PolicyEffect = {
  ALLOW: 'allow',
  DENY: 'deny',
} as const

/** Union of valid `permission_policies.effect` column values. */
export type PolicyEffect = (typeof PolicyEffect)[keyof typeof PolicyEffect]

/**
 * Schedule cadence types stored in `scheduled_jobs.schedule_type`.
 */
export const ScheduleType = {
  CRON: 'cron',
  ONCE: 'once',
} as const

/** Union of valid `scheduled_jobs.schedule_type` values. */
export type ScheduleType = (typeof ScheduleType)[keyof typeof ScheduleType]

/**
 * Lifecycle states stored in `identity_rebind_failures.status`.
 */
export const IdentityRebindFailureStatus = {
  PENDING: 'pending',
  RESOLVED: 'resolved',
} as const

/** Union of valid `identity_rebind_failures.status` column values. */
export type IdentityRebindFailureStatus =
  (typeof IdentityRebindFailureStatus)[keyof typeof IdentityRebindFailureStatus]

/**
 * Lifecycle states stored in `scheduled_jobs.status`.
 */
export const ScheduledJobStatus = {
  ACTIVE: 'active',
  RUNNING: 'running',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const

/** Union of valid `scheduled_jobs.status` column values. */
export type ScheduledJobStatus = (typeof ScheduledJobStatus)[keyof typeof ScheduledJobStatus]

/**
 * Lifecycle states stored in `agent_sessions.status`.
 */
export const AgentSessionStatus = {
  IDLE: 'idle',
  RUNNING: 'running',
  WAITING_APPROVAL: 'waiting_approval',
  ARCHIVED: 'archived',
  ERROR: 'error',
} as const

/** Union of valid `agent_sessions.status` column values. */
export type AgentSessionStatus = (typeof AgentSessionStatus)[keyof typeof AgentSessionStatus]

/**
 * Projection semantics stored in `agent_events.surface`.
 */
export const EventSurface = {
  APPEND: 'append',
  REPLACE: 'replace',
  EPHEMERAL: 'ephemeral',
} as const

/** Union of valid `agent_events.surface` column values. */
export type EventSurface = (typeof EventSurface)[keyof typeof EventSurface]

/**
 * Risk classification levels stored in `agent_approvals.risk_level`.
 */
export const ApprovalRiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const

/** Union of valid `agent_approvals.risk_level` values. */
export type ApprovalRiskLevel = (typeof ApprovalRiskLevel)[keyof typeof ApprovalRiskLevel]

/**
 * Lifecycle states stored in `agent_approvals.status`.
 */
export const ApprovalStatus = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const

/** Union of valid `agent_approvals.status` column values. */
export type ApprovalStatus = (typeof ApprovalStatus)[keyof typeof ApprovalStatus]

/**
 * Four-dimensional memory isolation namespaces shared with `@elysia-ai/plugin-memory` (`memory__entries.namespace_type`).
 */
export const MemoryNamespaceType = {
  GLOBAL: 'global',
  GUILD: 'guild',
  CHANNEL: 'channel',
  USER: 'user',
} as const

/** Union of valid `MemoryNamespaceType` values. */
export type MemoryNamespaceType = (typeof MemoryNamespaceType)[keyof typeof MemoryNamespaceType]

/**
 * Bitmask flags stored in `users.flags`.
 *
 * Updates must use SQL atomic bitwise operations (`flags | mask` / `flags & ~mask`).
 */
export const UserFlag = {
  BANNED: 1 << 0,
  BYPASS_RATE_LIMIT: 1 << 1,
  BETA_TESTER: 1 << 2,
} as const

/** Union of defined `users.flags` bitmask constants. */
export type UserFlag = (typeof UserFlag)[keyof typeof UserFlag]

/**
 * Bitmask flags stored in `channels.flags`.
 *
 * Updates must use SQL atomic bitwise operations (`flags | mask` / `flags & ~mask`).
 */
export const ChannelFlag = {
  ALLOW_SELF_MESSAGE: 1 << 0,
  AMBIENT_BUFFER: 1 << 1,
  MUTED: 1 << 2,
} as const

/** Union of defined `channels.flags` bitmask constants. */
export type ChannelFlag = (typeof ChannelFlag)[keyof typeof ChannelFlag]

/** Cross-dialect integer boolean representation (`0` = false, `1` = true). */
export type IntBool = 0 | 1

/** UTC Unix epoch timestamp in milliseconds. */
export type TimestampMs = number

/**
 * Kysely row definition for `schema_migrations` (sole writer: `@elysia-ai/database`).
 */
export interface SchemaMigrationsTable {
  scope: Generated<string>
  version: string
  name: string
  checksum: string
  applied_at: TimestampMs
  execution_ms: Generated<number>
}

/**
 * Kysely row definition for `users` (sole writer: `@elysia-ai/runtime` / `ctx.identity`).
 */
export interface UsersTable {
  id: string
  display_name: Generated<string>
  level: Generated<number>
  flags: Generated<number>
  locale: string | null
  deleted_at: TimestampMs | null
  created_at: TimestampMs
  updated_at: TimestampMs
}

/**
 * Kysely row definition for `identities` (sole writer: `@elysia-ai/runtime` / `ctx.identity`).
 */
export interface IdentitiesTable {
  platform: string
  platform_uid: string
  user_id: string
  username: Generated<string>
  avatar_url: string | null
  bound_at: TimestampMs
  updated_at: Generated<TimestampMs>
}

/**
 * Kysely row definition for `identity_rebind_failures` (sole writer: `@elysia-ai/runtime` / `ctx.identity`).
 */
export interface IdentityRebindFailuresTable {
  id: string
  listener_name: string
  from_platform: string
  to_platform: string
  merged_pairs_json: string
  pairs_fingerprint: string
  status: Generated<IdentityRebindFailureStatus>
  retry_count: Generated<number>
  last_error: Generated<string>
  created_at: TimestampMs
  updated_at: TimestampMs
  resolved_at: TimestampMs | null
}

/**
 * Kysely row definition for `channels` (sole writer: `@elysia-ai/runtime` / `ctx.runtime`).
 */
export interface ChannelsTable {
  platform: string
  channel_id: string
  guild_id: string | null
  type: Generated<ChannelType>
  name: Generated<string>
  locale: string | null
  routing_mode: Generated<ChannelRoutingMode>
  primary_bot_id: string | null
  flags: Generated<number>
  created_at: Generated<TimestampMs>
  updated_at: TimestampMs
}

/**
 * Kysely row definition for `channel_rules` (sole writer: `@elysia-ai/runtime` / `ctx.filters`).
 */
export interface ChannelRulesTable {
  id: string
  scope_type: ScopeType
  scope_id: string
  plugin_id: string
  enabled: Generated<IntBool>
  filter_json: Generated<string>
  updated_by: Generated<string>
  created_at: Generated<TimestampMs>
  updated_at: TimestampMs
}

/**
 * Kysely row definition for `permission_policies` (sole writer: `@elysia-ai/runtime` / `ctx.permissions`).
 */
export interface PermissionPoliciesTable {
  id: string
  subject_type: PolicySubjectType
  subject_id: string
  scope_type: ScopeType
  scope_id: string
  capability: string
  effect: PolicyEffect
  priority: Generated<number>
  reason: Generated<string>
  created_at: TimestampMs
  updated_at: Generated<TimestampMs>
}

/**
 * Kysely row definition for `scheduled_jobs` (sole writer: `@elysia-ai/runtime` / `ctx.scheduler`).
 */
export interface ScheduledJobsTable {
  id: string
  name: string
  plugin_id: string
  schedule_type: ScheduleType
  cron_expr: string | null
  run_at: TimestampMs | null
  timezone: Generated<string>
  target_json: Generated<string>
  payload_json: Generated<string>
  status: Generated<ScheduledJobStatus>
  next_run_at: TimestampMs | null
  last_run_at: TimestampMs | null
  last_error: string | null
  retry_count: Generated<number>
  created_at: TimestampMs
  updated_at: TimestampMs
}

/**
 * Kysely row definition for `agent_sessions` (sole writer: `@elysia-ai/agent` / `ctx.agent`).
 */
export interface AgentSessionsTable {
  id: string
  conversation_key: string
  platform: string
  bot_id: string
  channel_id: string
  thread_id: string | null
  owner_user_id: string | null
  parent_session_id: string | null
  model_id: string
  status: Generated<AgentSessionStatus>
  last_seq: Generated<number>
  token_usage_json: Generated<string>
  created_at: TimestampMs
  updated_at: TimestampMs
}

/**
 * Kysely row definition for `agent_events` (sole writer: `@elysia-ai/agent`, append-only).
 */
export interface AgentEventsTable {
  session_id: string
  seq: number
  turn_id: string
  step_id: string | null
  type: string
  surface: Generated<EventSurface>
  payload_json: string
  created_at: TimestampMs
}

/**
 * Kysely row definition for `agent_approvals` (sole writer: `@elysia-ai/agent`).
 */
export interface AgentApprovalsTable {
  id: string
  session_id: string
  turn_id: string
  tool_call_id: string
  tool_name: string
  normalized_args_json: string
  risk_level: ApprovalRiskLevel
  justification: string | null
  requested_by_user_id: string | null
  status: Generated<ApprovalStatus>
  resolved_by_user_id: string | null
  resolution_json: string | null
  expires_at: TimestampMs
  created_at: TimestampMs
  resolved_at: TimestampMs | null
}

/**
 * Kysely row definition for `config_revisions` (sole writer: `@elysia-ai/database`).
 */
export interface ConfigRevisionsTable {
  rev: Generated<number>
  actor: string
  summary: Generated<string>
  patch_json: string
  snapshot_hash: string
  created_at: ColumnType<TimestampMs, TimestampMs, never>
}

/**
 * Root Kysely database schema mapping all 12 core Elysia-AI tables.
 */
export interface DatabaseSchema {
  schema_migrations: SchemaMigrationsTable
  users: UsersTable
  identities: IdentitiesTable
  identity_rebind_failures: IdentityRebindFailuresTable
  channels: ChannelsTable
  channel_rules: ChannelRulesTable
  permission_policies: PermissionPoliciesTable
  scheduled_jobs: ScheduledJobsTable
  agent_sessions: AgentSessionsTable
  agent_events: AgentEventsTable
  agent_approvals: AgentApprovalsTable
  config_revisions: ConfigRevisionsTable
}
