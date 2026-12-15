import { type Kysely, sql } from 'kysely'
import {
  AgentSessionStatus,
  ApprovalRiskLevel,
  ApprovalStatus,
  ChannelRoutingMode,
  ChannelType,
  EventSurface,
  IdentityRebindFailureStatus,
  PolicyEffect,
  PolicySubjectType,
  ScheduledJobStatus,
  ScheduleType,
  ScopeType,
} from '../schema.ts'
import {
  type DialectColumnTypes,
  formatJsonColumnDefault,
  getDialectColumnTypes,
} from './pg-compat.ts'
import { DbDialect, type MigrationDefinition } from './types.ts'

const CORE_INIT_VERSION = '0001_init_core'
const CORE_INIT_NAME = 'Initialize 12 core tables'

const DEFAULT_MIGRATION_SCOPE = 'core'
const DEFAULT_USER_LEVEL = 10
const DEFAULT_FILTER_JSON = '{"op":"and","children":[]}'
const DEFAULT_UPDATED_BY = 'system'
const DEFAULT_POLICY_PRIORITY = 100
const DEFAULT_TIMEZONE = 'UTC'
const DEFAULT_EMPTY_JSON_OBJECT = '{}'
const DEFAULT_TOKEN_USAGE_JSON = '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}'

function formatSqlStringList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ')
}

const CHANNEL_TYPE_CHECK_VALUES = formatSqlStringList(Object.values(ChannelType))
const CHANNEL_ROUTING_MODE_CHECK_VALUES = formatSqlStringList(Object.values(ChannelRoutingMode))
const SCOPE_TYPE_CHECK_VALUES = formatSqlStringList(Object.values(ScopeType))
const POLICY_SUBJECT_TYPE_CHECK_VALUES = formatSqlStringList(Object.values(PolicySubjectType))
const POLICY_EFFECT_CHECK_VALUES = formatSqlStringList(Object.values(PolicyEffect))
const IDENTITY_REBIND_STATUS_CHECK_VALUES = formatSqlStringList(
  Object.values(IdentityRebindFailureStatus),
)
const SCHEDULE_TYPE_CHECK_VALUES = formatSqlStringList(Object.values(ScheduleType))
const SCHEDULED_JOB_STATUS_CHECK_VALUES = formatSqlStringList(Object.values(ScheduledJobStatus))
const AGENT_SESSION_STATUS_CHECK_VALUES = formatSqlStringList(Object.values(AgentSessionStatus))
const EVENT_SURFACE_CHECK_VALUES = formatSqlStringList(Object.values(EventSurface))
const APPROVAL_RISK_LEVEL_CHECK_VALUES = formatSqlStringList(Object.values(ApprovalRiskLevel))
const APPROVAL_STATUS_CHECK_VALUES = formatSqlStringList(Object.values(ApprovalStatus))

/**
 * Build idempotent bootstrap DDL statements for the `schema_migrations` tracking table and index.
 *
 * Shared by both the migration runner bootstrap step and {@link CORE_INIT_MIGRATION} so table
 * definitions never drift across SQLite and PostgreSQL.
 *
 * @param dialect - Target SQL dialect.
 * @returns Ordered DDL statements creating `schema_migrations` and its index if absent.
 */
export function buildSchemaMigrationsBootstrapStatements(dialect: DbDialect): readonly string[] {
  const types = getDialectColumnTypes(dialect)
  return [
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      scope        TEXT    NOT NULL DEFAULT '${DEFAULT_MIGRATION_SCOPE}',
      version      TEXT    NOT NULL,
      name         TEXT    NOT NULL,
      checksum     TEXT    NOT NULL,
      applied_at   ${types.bigInt} NOT NULL,
      execution_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope, version)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_schema_migrations_applied
      ON schema_migrations (scope, applied_at DESC)`,
  ]
}

function buildUserAndIdentityStatements(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE users (
      id           TEXT    NOT NULL PRIMARY KEY,
      display_name TEXT    NOT NULL DEFAULT '',
      level        INTEGER NOT NULL DEFAULT ${DEFAULT_USER_LEVEL} CHECK (level >= 0),
      flags        ${types.bigInt} NOT NULL DEFAULT 0,
      locale       TEXT,
      deleted_at   ${types.bigInt},
      created_at   ${types.bigInt} NOT NULL,
      updated_at   ${types.bigInt} NOT NULL
    )`,
    `CREATE INDEX idx_users_active_level
      ON users (level DESC, updated_at DESC)
      WHERE deleted_at IS NULL`,
    `CREATE INDEX idx_users_deleted_at
      ON users (deleted_at)
      WHERE deleted_at IS NOT NULL`,
    `CREATE TABLE identities (
      platform     TEXT    NOT NULL,
      platform_uid TEXT    NOT NULL,
      user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
      username     TEXT    NOT NULL DEFAULT '',
      avatar_url   TEXT,
      bound_at     ${types.bigInt} NOT NULL,
      updated_at   ${types.bigInt} NOT NULL DEFAULT 0,
      PRIMARY KEY (platform, platform_uid)
    )`,
    `CREATE INDEX idx_identities_user_id
      ON identities (user_id, platform)`,
    `CREATE TABLE identity_rebind_failures (
      id                TEXT    NOT NULL PRIMARY KEY,
      listener_name     TEXT    NOT NULL,
      from_platform     TEXT    NOT NULL,
      to_platform       TEXT    NOT NULL,
      merged_pairs_json ${types.json} NOT NULL,
      pairs_fingerprint TEXT    NOT NULL,
      status            TEXT    NOT NULL DEFAULT '${IdentityRebindFailureStatus.PENDING}'
                        CHECK (status IN (${IDENTITY_REBIND_STATUS_CHECK_VALUES})),
      retry_count       INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
      last_error        TEXT    NOT NULL DEFAULT '',
      created_at        ${types.bigInt} NOT NULL,
      updated_at        ${types.bigInt} NOT NULL,
      resolved_at       ${types.bigInt}
    )`,
    `CREATE UNIQUE INDEX idx_identity_rebind_pending_unique
      ON identity_rebind_failures (listener_name, pairs_fingerprint)
      WHERE status = '${IdentityRebindFailureStatus.PENDING}'`,
    `CREATE INDEX idx_identity_rebind_status_updated
      ON identity_rebind_failures (status, updated_at DESC)`,
  ]
}

function buildChannelAndRuleStatements(
  dialect: DbDialect,
  types: DialectColumnTypes,
): readonly string[] {
  const filterDefault = formatJsonColumnDefault(dialect, DEFAULT_FILTER_JSON)
  return [
    `CREATE TABLE channels (
      platform       TEXT    NOT NULL,
      channel_id     TEXT    NOT NULL,
      guild_id       TEXT,
      type           TEXT    NOT NULL DEFAULT '${ChannelType.GROUP}'
                     CHECK (type IN (${CHANNEL_TYPE_CHECK_VALUES})),
      name           TEXT    NOT NULL DEFAULT '',
      locale         TEXT,
      routing_mode   TEXT    NOT NULL DEFAULT '${ChannelRoutingMode.INHERIT}'
                     CHECK (routing_mode IN (${CHANNEL_ROUTING_MODE_CHECK_VALUES})),
      primary_bot_id TEXT,
      flags          ${types.bigInt} NOT NULL DEFAULT 0,
      created_at     ${types.bigInt} NOT NULL DEFAULT 0,
      updated_at     ${types.bigInt} NOT NULL,
      PRIMARY KEY (platform, channel_id)
    )`,
    `CREATE INDEX idx_channels_guild
      ON channels (platform, guild_id)
      WHERE guild_id IS NOT NULL`,
    `CREATE INDEX idx_channels_primary_bot
      ON channels (primary_bot_id)
      WHERE primary_bot_id IS NOT NULL`,
    `CREATE INDEX idx_channels_routing_updated
      ON channels (routing_mode, updated_at DESC)`,
    `CREATE TABLE channel_rules (
      id          TEXT    NOT NULL PRIMARY KEY,
      scope_type  TEXT    NOT NULL CHECK (scope_type IN (${SCOPE_TYPE_CHECK_VALUES})),
      scope_id    TEXT    NOT NULL,
      plugin_id   TEXT    NOT NULL,
      enabled     ${types.intBool} NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      filter_json ${types.json} NOT NULL DEFAULT ${filterDefault},
      updated_by  TEXT    NOT NULL DEFAULT '${DEFAULT_UPDATED_BY}',
      created_at  ${types.bigInt} NOT NULL DEFAULT 0,
      updated_at  ${types.bigInt} NOT NULL,
      UNIQUE (scope_type, scope_id, plugin_id)
    )`,
  ]
}

function buildPermissionPolicyStatements(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE permission_policies (
      id           TEXT    NOT NULL PRIMARY KEY,
      subject_type TEXT    NOT NULL CHECK (subject_type IN (${POLICY_SUBJECT_TYPE_CHECK_VALUES})),
      subject_id   TEXT    NOT NULL,
      scope_type   TEXT    NOT NULL CHECK (scope_type IN (${SCOPE_TYPE_CHECK_VALUES})),
      scope_id     TEXT    NOT NULL,
      capability   TEXT    NOT NULL,
      effect       TEXT    NOT NULL CHECK (effect IN (${POLICY_EFFECT_CHECK_VALUES})),
      priority     INTEGER NOT NULL DEFAULT ${DEFAULT_POLICY_PRIORITY},
      reason       TEXT    NOT NULL DEFAULT '',
      created_at   ${types.bigInt} NOT NULL,
      updated_at   ${types.bigInt} NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX idx_perm_subject_scope
      ON permission_policies (subject_type, subject_id, scope_type, scope_id, priority DESC)`,
    `CREATE INDEX idx_perm_capability_priority
      ON permission_policies (capability, priority DESC)`,
  ]
}

function buildScheduledJobStatements(
  dialect: DbDialect,
  types: DialectColumnTypes,
): readonly string[] {
  const emptyJsonDefault = formatJsonColumnDefault(dialect, DEFAULT_EMPTY_JSON_OBJECT)
  return [
    `CREATE TABLE scheduled_jobs (
      id            TEXT    NOT NULL PRIMARY KEY,
      name          TEXT    NOT NULL,
      plugin_id     TEXT    NOT NULL,
      schedule_type TEXT    NOT NULL CHECK (schedule_type IN (${SCHEDULE_TYPE_CHECK_VALUES})),
      cron_expr     TEXT,
      run_at        ${types.bigInt},
      timezone      TEXT    NOT NULL DEFAULT '${DEFAULT_TIMEZONE}',
      target_json   ${types.json} NOT NULL DEFAULT ${emptyJsonDefault},
      payload_json  ${types.json} NOT NULL DEFAULT ${emptyJsonDefault},
      status        TEXT    NOT NULL DEFAULT '${ScheduledJobStatus.ACTIVE}'
                    CHECK (status IN (${SCHEDULED_JOB_STATUS_CHECK_VALUES})),
      next_run_at   ${types.bigInt},
      last_run_at   ${types.bigInt},
      last_error    TEXT,
      retry_count   INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
      created_at    ${types.bigInt} NOT NULL,
      updated_at    ${types.bigInt} NOT NULL,
      CHECK (
        (schedule_type = '${ScheduleType.CRON}' AND cron_expr IS NOT NULL)
        OR
        (schedule_type = '${ScheduleType.ONCE}' AND run_at IS NOT NULL)
      )
    )`,
    `CREATE INDEX idx_scheduled_jobs_due
      ON scheduled_jobs (status, next_run_at ASC)
      WHERE status = '${ScheduledJobStatus.ACTIVE}' AND next_run_at IS NOT NULL`,
    `CREATE INDEX idx_scheduled_jobs_plugin
      ON scheduled_jobs (plugin_id, status)`,
    `CREATE INDEX idx_scheduled_jobs_running_lease
      ON scheduled_jobs (updated_at ASC)
      WHERE status = '${ScheduledJobStatus.RUNNING}'`,
  ]
}

function buildAgentSessionStatements(
  dialect: DbDialect,
  types: DialectColumnTypes,
): readonly string[] {
  const tokenUsageDefault = formatJsonColumnDefault(dialect, DEFAULT_TOKEN_USAGE_JSON)
  return [
    `CREATE TABLE agent_sessions (
      id                TEXT    NOT NULL PRIMARY KEY,
      conversation_key  TEXT    NOT NULL,
      platform          TEXT    NOT NULL,
      bot_id            TEXT    NOT NULL,
      channel_id        TEXT    NOT NULL,
      thread_id         TEXT,
      owner_user_id     TEXT,
      parent_session_id TEXT    REFERENCES agent_sessions (id) ON DELETE SET NULL,
      model_id          TEXT    NOT NULL,
      status            TEXT    NOT NULL DEFAULT '${AgentSessionStatus.IDLE}'
                        CHECK (status IN (${AGENT_SESSION_STATUS_CHECK_VALUES})),
      last_seq          ${types.bigInt} NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
      token_usage_json  ${types.json} NOT NULL DEFAULT ${tokenUsageDefault},
      created_at        ${types.bigInt} NOT NULL,
      updated_at        ${types.bigInt} NOT NULL
    )`,
    `CREATE INDEX idx_agent_sessions_conv_updated
      ON agent_sessions (conversation_key, updated_at DESC)`,
    `CREATE INDEX idx_agent_sessions_owner
      ON agent_sessions (owner_user_id, updated_at DESC)
      WHERE owner_user_id IS NOT NULL`,
    `CREATE INDEX idx_agent_sessions_parent
      ON agent_sessions (parent_session_id)
      WHERE parent_session_id IS NOT NULL`,
    `CREATE INDEX idx_agent_sessions_status_updated
      ON agent_sessions (status, updated_at DESC)`,
    `CREATE INDEX idx_agent_sessions_platform_updated
      ON agent_sessions (platform, updated_at DESC)`,
  ]
}

function buildAgentEventStatements(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE agent_events (
      session_id   TEXT    NOT NULL REFERENCES agent_sessions (id) ON DELETE CASCADE,
      seq          ${types.bigInt} NOT NULL CHECK (seq >= 1),
      turn_id      TEXT    NOT NULL,
      step_id      TEXT,
      type         TEXT    NOT NULL,
      surface      TEXT    NOT NULL DEFAULT '${EventSurface.APPEND}'
                   CHECK (surface IN (${EVENT_SURFACE_CHECK_VALUES})),
      payload_json ${types.json} NOT NULL,
      created_at   ${types.bigInt} NOT NULL,
      PRIMARY KEY (session_id, seq)
    )`,
    `CREATE INDEX idx_agent_events_turn
      ON agent_events (session_id, turn_id, seq ASC)`,
    `CREATE INDEX idx_agent_events_replace_anchor
      ON agent_events (session_id, surface, seq DESC)
      WHERE surface = '${EventSurface.REPLACE}'`,
    `CREATE INDEX idx_agent_events_session_type
      ON agent_events (session_id, type, seq ASC)`,
  ]
}

function buildAgentApprovalStatements(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE agent_approvals (
      id                   TEXT    NOT NULL PRIMARY KEY,
      session_id           TEXT    NOT NULL REFERENCES agent_sessions (id) ON DELETE CASCADE,
      turn_id              TEXT    NOT NULL,
      tool_call_id         TEXT    NOT NULL,
      tool_name            TEXT    NOT NULL,
      normalized_args_json ${types.json} NOT NULL,
      risk_level           TEXT    NOT NULL CHECK (risk_level IN (${APPROVAL_RISK_LEVEL_CHECK_VALUES})),
      justification        TEXT,
      requested_by_user_id TEXT,
      status               TEXT    NOT NULL DEFAULT '${ApprovalStatus.PENDING}'
                           CHECK (status IN (${APPROVAL_STATUS_CHECK_VALUES})),
      resolved_by_user_id  TEXT,
      resolution_json      ${types.json},
      expires_at           ${types.bigInt} NOT NULL,
      created_at           ${types.bigInt} NOT NULL,
      resolved_at          ${types.bigInt},
      UNIQUE (session_id, turn_id, tool_call_id)
    )`,
    `CREATE INDEX idx_agent_approvals_status_expires
      ON agent_approvals (status, expires_at ASC)`,
    `CREATE INDEX idx_agent_approvals_session
      ON agent_approvals (session_id, created_at DESC)`,
    `CREATE INDEX idx_agent_approvals_session_pending
      ON agent_approvals (session_id, created_at DESC)
      WHERE status = '${ApprovalStatus.PENDING}'`,
  ]
}

function buildConfigAuditStatements(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE config_revisions (
      rev           ${types.bigInt} NOT NULL PRIMARY KEY,
      actor         TEXT    NOT NULL,
      summary       TEXT    NOT NULL DEFAULT '',
      patch_json    ${types.json} NOT NULL,
      snapshot_hash TEXT    NOT NULL,
      created_at    ${types.bigInt} NOT NULL
    )`,
  ]
}

/**
 * Build the complete ordered DDL statement list for all 12 core tables and 25 core indexes.
 *
 * @param dialect - Target SQL dialect (`sqlite` or `postgres`).
 * @returns Ordered DDL statements ready for sequential execution inside a transaction.
 */
export function buildCoreDdlStatements(dialect: DbDialect): readonly string[] {
  const types = getDialectColumnTypes(dialect)
  return [
    ...buildSchemaMigrationsBootstrapStatements(dialect),
    ...buildUserAndIdentityStatements(types),
    ...buildChannelAndRuleStatements(dialect, types),
    ...buildPermissionPolicyStatements(types),
    ...buildScheduledJobStatements(dialect, types),
    ...buildAgentSessionStatements(dialect, types),
    ...buildAgentEventStatements(types),
    ...buildAgentApprovalStatements(types),
    ...buildConfigAuditStatements(types),
  ]
}

const CANONICAL_CORE_INIT_CHECKSUM_SOURCE = buildCoreDdlStatements(DbDialect.SQLITE).join(';\n')

/**
 * Initial core migration (`0001_init_core`) creating all 12 core tables, foreign keys,
 * `CHECK` constraints, unique constraints, and composite/partial indexes.
 */
export const CORE_INIT_MIGRATION: MigrationDefinition = {
  version: CORE_INIT_VERSION,
  name: CORE_INIT_NAME,
  checksumSource: CANONICAL_CORE_INIT_CHECKSUM_SOURCE,
  async up(db: Kysely<unknown>, dialect: DbDialect): Promise<void> {
    const statements = buildCoreDdlStatements(dialect)
    for (const statement of statements) {
      await sql.raw(statement).execute(db)
    }
  },
}

/**
 * Authoritative ordered list of built-in core migrations managed under `scope = 'core'`.
 */
export const CORE_MIGRATIONS: readonly MigrationDefinition[] = [CORE_INIT_MIGRATION]
