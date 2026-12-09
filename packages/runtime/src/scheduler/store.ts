import { randomBytes } from 'node:crypto'
import { type DatabaseService, ScheduledJobStatus, ScheduleType } from '@elysia-ai/database'
import { isPlainRecord } from '@elysia-ai/kernel'
import type { ChannelTarget } from '@elysia-ai/protocol'
import { computeNextCronRunAt } from './cron.ts'

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 200
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_BASE_DELAY_MS = 5_000
const DEFAULT_RETRY_MAX_BACKOFF_MS = 300_000
const DEFAULT_RETRY_JITTER_RATIO = 0.2
const MAX_ERROR_MESSAGE_LENGTH = 1_000
const CURSOR_DELIMITER = ':'
const UUID_V7_BYTE_LENGTH = 16
const UUID_V7_TIMESTAMP_BYTES = 6
const UUID_V7_VERSION_NIBBLE = 0x70
const UUID_V7_VARIANT_BITS = 0x80
const UUID_V7_LOW_NIBBLE_MASK = 0x0f
const UUID_V7_VARIANT_MASK = 0x3f
const BYTE_MASK = 0xff
const BITS_PER_BYTE = 8
const HEX_RADIX = 16
const HEX_PAD_WIDTH = 2
const HEX_GROUP_BOUNDARIES: readonly number[] = Object.freeze([4, 6, 8, 10])
const MISFIRED_SKIPPED_ERROR = 'MISFIRED_SKIPPED'
const MISSING_HANDLER_ERROR_PREFIX = 'HANDLER_NOT_REGISTERED:'
const MAX_EXPONENT_SHIFT = 30
const NON_TERMINAL_STATUSES: readonly ScheduledJobStatus[] = Object.freeze([
  ScheduledJobStatus.ACTIVE,
  ScheduledJobStatus.RUNNING,
  ScheduledJobStatus.PAUSED,
])

/** Re-exported schedule cadence types (`cron` | `once`). */
export { ScheduledJobStatus, ScheduleType }

/** Alias for {@link ScheduledJobStatus} matching module contract naming. */
export const JobStatus = ScheduledJobStatus

/** Union of valid {@link JobStatus} string values. */
export type JobStatus = ScheduledJobStatus

/** Misfire recovery policies for persistent scheduled jobs. */
export const MisfirePolicy = {
  SKIP: 'skip',
  CATCH_UP_ONCE: 'catch-up-once',
} as const

/** Union of valid {@link MisfirePolicy} string values. */
export type MisfirePolicy = (typeof MisfirePolicy)[keyof typeof MisfirePolicy]

/** Materialized persistent job row owned by `ctx.scheduler` in `scheduled_jobs`. */
export interface ScheduledJobRecord {
  readonly id: string
  readonly name: string
  readonly pluginId: string
  readonly scheduleType: ScheduleType
  readonly cronExpr: string | null
  readonly runAt: number | null
  readonly timezone: string
  readonly target: ChannelTarget | null
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: JobStatus
  readonly nextRunAt: number | null
  readonly lastRunAt: number | null
  readonly lastError: string | null
  readonly retryCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Input payload for persisting a Cron or one-shot delayed job. */
export interface PersistentJobInput {
  readonly name: string
  readonly scheduleType: ScheduleType
  readonly cronExpr?: string
  readonly runAt?: number
  readonly timezone?: string
  readonly target?: ChannelTarget | null
  readonly handlerKey: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly misfirePolicy?: MisfirePolicy
  readonly maxRetries?: number
  readonly createdByUserId?: string | null
}

/** Query parameters accepted by {@link ScheduledJobStore.listJobs}. */
export interface ListScheduledJobsQuery {
  readonly pluginId?: string
  readonly status?: JobStatus
  readonly cursor?: string
  readonly limit?: number
}

/** Cursor-paginated list response returned by {@link ScheduledJobStore.listJobs}. */
export interface ScheduledJobPage {
  readonly items: readonly ScheduledJobRecord[]
  readonly nextCursor: string | null
}

/** Structured envelope persisted in `scheduled_jobs.payload_json`. */
export interface PersistedJobEnvelope {
  readonly handlerKey: string
  readonly misfirePolicy: MisfirePolicy
  readonly maxRetries: number
  readonly createdByUserId: string | null
  readonly data: Readonly<Record<string, unknown>>
}

/** Options controlling exponential retry backoff calculation. */
export interface RetryBackoffOptions {
  readonly baseDelayMs?: number
  readonly maxBackoffMs?: number
  readonly jitterRatio?: number
  readonly random?: () => number
}

/** Summary emitted by {@link ScheduledJobStore.recoverAfterRestart}. */
export interface SchedulerRecoveryReport {
  readonly reclaimedRunningJobIds: readonly string[]
  readonly skippedCronJobIds: readonly string[]
  readonly skippedOnceJobIds: readonly string[]
  readonly catchUpPendingJobIds: readonly string[]
}

/** Outcome returned after recording a persistent job execution failure. */
export interface JobFailureOutcome {
  readonly isUpdated: boolean
  readonly disposition: 'retrying' | 'failed' | 'cron_rolled_over'
  readonly retryCount: number
  readonly nextRunAt: number | null
}

/** Input passed to {@link ScheduledJobStore.insertJob}. */
export interface InsertScheduledJobParams {
  readonly name: string
  readonly pluginId: string
  readonly scheduleType: ScheduleType
  readonly cronExpr: string | null
  readonly runAt: number | null
  readonly timezone: string
  readonly target: ChannelTarget | null
  readonly envelope: PersistedJobEnvelope
  readonly nextRunAt: number
  readonly nowMs: number
}

/** Input passed to {@link ScheduledJobStore.recordJobFailure}. */
export interface RecordJobFailureParams {
  readonly job: ScheduledJobRecord
  readonly errorMessage: string
  readonly failedAtMs: number
  readonly maxRetries: number
  readonly backoffDelayMs: number
}

/** Outcome returned by {@link ScheduledJobStore.insertJobWithCreatorQuota}. */
export type InsertJobWithQuotaResult =
  | { readonly ok: true; readonly job: ScheduledJobRecord }
  | { readonly ok: false; readonly activeCount: number }

interface ScheduledJobRow {
  readonly id: string
  readonly name: string
  readonly plugin_id: string
  readonly schedule_type: ScheduleType
  readonly cron_expr: string | null
  readonly run_at: number | null
  readonly timezone: string
  readonly target_json: string
  readonly payload_json: string
  readonly status: ScheduledJobStatus
  readonly next_run_at: number | null
  readonly last_run_at: number | null
  readonly last_error: string | null
  readonly retry_count: number
  readonly created_at: number
  readonly updated_at: number
}

/**
 * Generate a monotonic RFC 9562 UUIDv7 identifier anchored to `timestampMs`.
 *
 * @param timestampMs - UTC epoch milliseconds (defaults to `Date.now()`).
 * @returns Lowercase 36-character UUIDv7 string.
 */
function generateJobUuidV7(timestampMs = Date.now()): string {
  const bytes = randomBytes(UUID_V7_BYTE_LENGTH)
  let remainingMs = Math.max(0, Math.trunc(timestampMs))
  for (let index = UUID_V7_TIMESTAMP_BYTES - 1; index >= 0; index -= 1) {
    bytes[index] = remainingMs & BYTE_MASK
    remainingMs = Math.floor(remainingMs / (1 << BITS_PER_BYTE))
  }
  bytes[6] = ((bytes[6] ?? 0) & UUID_V7_LOW_NIBBLE_MASK) | UUID_V7_VERSION_NIBBLE
  bytes[8] = ((bytes[8] ?? 0) & UUID_V7_VARIANT_MASK) | UUID_V7_VARIANT_BITS

  const parts: string[] = []
  for (let index = 0; index < UUID_V7_BYTE_LENGTH; index += 1) {
    if (HEX_GROUP_BOUNDARIES.includes(index)) parts.push('-')
    parts.push((bytes[index] ?? 0).toString(HEX_RADIX).padStart(HEX_PAD_WIDTH, '0'))
  }
  return parts.join('')
}

/**
 * Compute capped exponential backoff delay with bounded additive jitter for failed jobs.
 *
 * @param retryAttemptIndex - Zero-based failure index (`job.retryCount` prior to increment).
 * @param options - Optional base delay, cap, jitter ratio, and deterministic PRNG.
 * @returns Delay in whole milliseconds before the next retry attempt.
 */
export function computeRetryBackoffMs(
  retryAttemptIndex: number,
  options: RetryBackoffOptions = {},
): number {
  const baseDelayMs = Math.max(1, Math.trunc(options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS))
  const maxBackoffMs = Math.max(
    baseDelayMs,
    Math.trunc(options.maxBackoffMs ?? DEFAULT_RETRY_MAX_BACKOFF_MS),
  )
  const jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO))
  const exponent = Math.min(MAX_EXPONENT_SHIFT, Math.max(0, Math.trunc(retryAttemptIndex)))
  const cappedBase = Math.min(baseDelayMs * 2 ** exponent, maxBackoffMs)
  const rawRandom = options.random?.() ?? Math.random()
  const clampedRandom = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0
  const jitterMs = Math.floor(cappedBase * jitterRatio * clampedRandom)
  return Math.min(cappedBase + jitterMs, maxBackoffMs)
}

/**
 * Extract typed scheduling metadata from a persisted `scheduled_jobs.payload_json` object.
 *
 * @param payload - Parsed payload record from {@link ScheduledJobRecord.payload}.
 * @param defaultMisfirePolicy - Fallback policy when omitted in persisted JSON.
 * @param defaultMaxRetries - Fallback retry ceiling when omitted in persisted JSON.
 * @returns Frozen normalized {@link PersistedJobEnvelope}.
 */
export function parsePersistedJobEnvelope(
  payload: Readonly<Record<string, unknown>>,
  defaultMisfirePolicy: MisfirePolicy = MisfirePolicy.CATCH_UP_ONCE,
  defaultMaxRetries = DEFAULT_MAX_RETRIES,
): PersistedJobEnvelope {
  const rawHandlerKey = typeof payload.handlerKey === 'string' ? payload.handlerKey.trim() : ''
  const rawPolicy = payload.misfirePolicy
  const misfirePolicy: MisfirePolicy =
    rawPolicy === MisfirePolicy.SKIP || rawPolicy === MisfirePolicy.CATCH_UP_ONCE
      ? rawPolicy
      : defaultMisfirePolicy
  const rawMaxRetries = payload.maxRetries
  const maxRetries =
    typeof rawMaxRetries === 'number' && Number.isFinite(rawMaxRetries) && rawMaxRetries >= 0
      ? Math.trunc(rawMaxRetries)
      : defaultMaxRetries
  const rawCreator = payload.createdByUserId
  const createdByUserId =
    typeof rawCreator === 'string' && rawCreator.trim().length > 0 ? rawCreator.trim() : null
  const rawData = payload.data
  const jobData = isPlainRecord(rawData) ? Object.freeze({ ...rawData }) : Object.freeze({})

  return Object.freeze({
    handlerKey: rawHandlerKey,
    misfirePolicy,
    maxRetries,
    createdByUserId,
    data: jobData,
  })
}

function encodeJobCursor(createdAt: number, id: string): string {
  return `${String(createdAt)}${CURSOR_DELIMITER}${id}`
}

function decodeJobCursor(
  cursor: string,
): { readonly createdAt: number; readonly id: string } | null {
  const splitIndex = cursor.indexOf(CURSOR_DELIMITER)
  if (splitIndex <= 0) return null
  const createdAt = Number(cursor.slice(0, splitIndex))
  const id = cursor.slice(splitIndex + 1)
  if (!Number.isSafeInteger(createdAt) || id.length === 0) return null
  return { createdAt, id }
}

function resolvePageLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_PAGE_LIMIT
  return Math.min(Math.max(1, Math.trunc(raw)), MAX_PAGE_LIMIT)
}

function truncateErrorMessage(rawMessage: string): string {
  const trimmed = rawMessage.trim()
  if (trimmed.length <= MAX_ERROR_MESSAGE_LENGTH) return trimmed
  return trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH)
}

function parseStoredTarget(rawJson: string): ChannelTarget | null {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (
      isPlainRecord(parsed) &&
      typeof parsed.platform === 'string' &&
      typeof parsed.botId === 'string' &&
      typeof parsed.channelId === 'string' &&
      typeof parsed.isDirect === 'boolean'
    ) {
      return parsed as unknown as ChannelTarget
    }
    return null
  } catch {
    return null
  }
}

function parseStoredPayload(rawJson: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return isPlainRecord(parsed) ? Object.freeze(parsed) : Object.freeze({})
  } catch {
    return Object.freeze({})
  }
}

function mapJobRowToRecord(row: ScheduledJobRow): ScheduledJobRecord {
  return Object.freeze({
    id: row.id,
    name: row.name,
    pluginId: row.plugin_id,
    scheduleType: row.schedule_type,
    cronExpr: row.cron_expr,
    runAt: row.run_at !== null ? Number(row.run_at) : null,
    timezone: row.timezone,
    target: parseStoredTarget(row.target_json),
    payload: parseStoredPayload(row.payload_json),
    status: row.status,
    nextRunAt: row.next_run_at !== null ? Number(row.next_run_at) : null,
    lastRunAt: row.last_run_at !== null ? Number(row.last_run_at) : null,
    lastError: row.last_error,
    retryCount: Number(row.retry_count),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function computeNextCronAfterExecution(job: ScheduledJobRecord, referenceMs: number): number {
  const anchorMs = Math.max(referenceMs, job.nextRunAt ?? referenceMs)
  return computeNextCronRunAt(job.cronExpr ?? '', anchorMs, job.timezone)
}

function buildJobInsertValues(id: string, params: InsertScheduledJobParams) {
  const targetJson = params.target !== null ? JSON.stringify(params.target) : '{}'
  const payloadJson = JSON.stringify({
    handlerKey: params.envelope.handlerKey,
    misfirePolicy: params.envelope.misfirePolicy,
    maxRetries: params.envelope.maxRetries,
    ...(params.envelope.createdByUserId !== null
      ? { createdByUserId: params.envelope.createdByUserId }
      : {}),
    data: params.envelope.data,
  })
  return {
    id,
    name: params.name,
    plugin_id: params.pluginId,
    schedule_type: params.scheduleType,
    cron_expr: params.cronExpr,
    run_at: params.runAt,
    timezone: params.timezone,
    target_json: targetJson,
    payload_json: payloadJson,
    status: ScheduledJobStatus.ACTIVE,
    next_run_at: params.nextRunAt,
    last_run_at: null,
    last_error: null,
    retry_count: 0,
    created_at: params.nowMs,
    updated_at: params.nowMs,
  }
}

function countCreatorMatchesInRows(
  rows: readonly { readonly payload_json: string }[],
  createdByUserId: string,
  handlerKey: string,
): number {
  let matchedCount = 0
  for (const row of rows) {
    const envelope = parsePersistedJobEnvelope(parseStoredPayload(row.payload_json))
    if (envelope.handlerKey === handlerKey && envelope.createdByUserId === createdByUserId) {
      matchedCount += 1
    }
  }
  return matchedCount
}

/**
 * Sole Kysely repository over the `scheduled_jobs` core table providing atomic CAS job claiming,
 * exponential retry state transitions, crash/misfire recovery, and cursor-paginated queries.
 */
export class ScheduledJobStore {
  private readonly db: DatabaseService
  private readonly creatorQuotaLocks = new Map<string, Promise<void>>()

  /**
   * Construct a {@link ScheduledJobStore} backed by `ctx.db`.
   *
   * @param db - Active {@link DatabaseService} instance.
   */
  constructor(db: DatabaseService) {
    this.db = db
  }

  /**
   * Persist a new active scheduled job inside a transaction and return the saved record.
   *
   * @param params - Validated schedule fields and serialized envelope.
   * @returns Persisted {@link ScheduledJobRecord}.
   */
  async insertJob(params: InsertScheduledJobParams): Promise<ScheduledJobRecord> {
    const id = generateJobUuidV7(params.nowMs)
    const values = buildJobInsertValues(id, params)
    const saved = await this.db.transaction(async (trx) => {
      await trx.insertInto('scheduled_jobs').values(values).execute()
      return trx
        .selectFrom('scheduled_jobs')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    })
    return mapJobRowToRecord(saved)
  }

  /**
   * Atomically enforce a per-creator active-job quota and insert a new job within a single
   * serialized transaction, eliminating TOCTOU race conditions under concurrent creation bursts.
   *
   * @param params - Validated schedule fields and serialized envelope.
   * @param creatorKey - Normalized creator identifier used to enforce quota.
   * @param maxActiveJobs - Maximum allowed non-terminal jobs for `(creatorKey, handlerKey)`.
   * @returns Discriminated {@link InsertJobWithQuotaResult}.
   */
  async insertJobWithCreatorQuota(
    params: InsertScheduledJobParams,
    creatorKey: string,
    maxActiveJobs: number,
  ): Promise<InsertJobWithQuotaResult> {
    return this.runExclusiveForCreator(creatorKey, async () => {
      const id = generateJobUuidV7(params.nowMs)
      const values = buildJobInsertValues(id, params)
      return this.db.transaction(async (trx) => {
        const rows = await trx
          .selectFrom('scheduled_jobs')
          .select(['payload_json'])
          .where('status', 'in', [...NON_TERMINAL_STATUSES])
          .execute()
        const activeCount = countCreatorMatchesInRows(rows, creatorKey, params.envelope.handlerKey)
        if (activeCount >= maxActiveJobs) {
          return Object.freeze({ ok: false, activeCount })
        }
        await trx.insertInto('scheduled_jobs').values(values).execute()
        const saved = await trx
          .selectFrom('scheduled_jobs')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
        return Object.freeze({ ok: true, job: mapJobRowToRecord(saved) })
      })
    })
  }

  /**
   * Fetch a single persisted job by ID, or `null` if absent.
   *
   * @param jobId - Unique `scheduled_jobs.id`.
   * @returns Materialized {@link ScheduledJobRecord} or `null`.
   */
  async getJobById(jobId: string): Promise<ScheduledJobRecord | null> {
    const row = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('id', '=', jobId)
      .executeTakeFirst()
    return row !== undefined ? mapJobRowToRecord(row) : null
  }

  /**
   * Cancel a non-terminal persisted job by ID.
   *
   * @param jobId - Target job ID.
   * @param nowMs - Current UTC timestamp in milliseconds.
   * @returns `true` if a job transitioned to `'cancelled'`.
   */
  async cancelJob(jobId: string, nowMs: number): Promise<boolean> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.CANCELLED,
        next_run_at: null,
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', 'in', [...NON_TERMINAL_STATUSES])
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Pause an active persisted job by ID.
   *
   * @param jobId - Target job ID.
   * @param nowMs - Current UTC timestamp in milliseconds.
   * @returns `true` if an `'active'` job transitioned to `'paused'`.
   */
  async pauseJob(jobId: string, nowMs: number): Promise<boolean> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.PAUSED,
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Resume a paused persisted job by ID and refresh `next_run_at`.
   *
   * @param jobId - Target job ID.
   * @param nowMs - Current UTC timestamp in milliseconds.
   * @returns `true` if a `'paused'` job transitioned to `'active'`.
   */
  async resumeJob(jobId: string, nowMs: number): Promise<boolean> {
    const row = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('id', '=', jobId)
      .executeTakeFirst()
    if (row === undefined || row.status !== ScheduledJobStatus.PAUSED) return false

    const nextRunAt =
      row.schedule_type === ScheduleType.CRON && row.cron_expr !== null
        ? computeNextCronRunAt(row.cron_expr, nowMs, row.timezone)
        : row.run_at

    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        next_run_at: nextRunAt,
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.PAUSED)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Query persisted jobs in reverse chronological order with optional filters and cursor pagination.
   *
   * @param query - Optional pluginId, status, cursor, and limit filters.
   * @returns Frozen {@link ScheduledJobPage}.
   */
  async listJobs(query: ListScheduledJobsQuery = {}): Promise<ScheduledJobPage> {
    const limit = resolvePageLimit(query.limit)
    let builder = this.db.kysely.selectFrom('scheduled_jobs').selectAll()

    if (query.pluginId !== undefined) {
      builder = builder.where('plugin_id', '=', query.pluginId)
    }
    if (query.status !== undefined) {
      builder = builder.where('status', '=', query.status)
    }
    if (query.cursor !== undefined && query.cursor.length > 0) {
      const decoded = decodeJobCursor(query.cursor)
      if (decoded !== null) {
        builder = builder.where((eb) =>
          eb.or([
            eb('created_at', '<', decoded.createdAt),
            eb.and([eb('created_at', '=', decoded.createdAt), eb('id', '<', decoded.id)]),
          ]),
        )
      }
    }

    const rows = await builder
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .execute()

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const items = pageRows.map((row) => mapJobRowToRecord(row))
    const lastItem = items[items.length - 1]
    return Object.freeze({
      items: Object.freeze(items),
      nextCursor:
        hasMore && lastItem !== undefined ? encodeJobCursor(lastItem.createdAt, lastItem.id) : null,
    })
  }

  /**
   * Count non-terminal jobs created by a given user for a specific handler (e.g. reminder quota).
   *
   * @param createdByUserId - Normalized creator identifier (`users.id` or `<platform>:<uid>`).
   * @param handlerKey - Target handler key to filter against.
   * @returns Number of active/running/paused matching jobs.
   */
  async countActiveJobsByCreator(createdByUserId: string, handlerKey: string): Promise<number> {
    const rows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .select(['payload_json'])
      .where('status', 'in', [...NON_TERMINAL_STATUSES])
      .execute()
    return countCreatorMatchesInRows(rows, createdByUserId, handlerKey)
  }

  /**
   * List all non-terminal (`active`, `running`, `paused`) jobs owned by `handlerKey`,
   * ordered by earliest `next_run_at` ascending then `created_at` ascending.
   *
   * @param handlerKey - Persisted job handler identifier (e.g. `'core:reminder'`).
   * @returns Frozen list of matching non-terminal {@link ScheduledJobRecord} items.
   */
  async listNonTerminalJobsByHandler(handlerKey: string): Promise<readonly ScheduledJobRecord[]> {
    const rows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('status', 'in', [...NON_TERMINAL_STATUSES])
      .orderBy('next_run_at', 'asc')
      .orderBy('created_at', 'asc')
      .execute()
    const matched: ScheduledJobRecord[] = []
    for (const row of rows) {
      const record = mapJobRowToRecord(row)
      if (parsePersistedJobEnvelope(record.payload).handlerKey === handlerKey) {
        matched.push(record)
      }
    }
    return Object.freeze(matched)
  }

  /**
   * Scan up to `batchSize` due `'active'` job IDs ordered by earliest `next_run_at`.
   *
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @param batchSize - Maximum number of candidate IDs returned.
   * @returns Ordered list of due job IDs.
   */
  async findDueJobIds(nowMs: number, batchSize: number): Promise<readonly string[]> {
    const safeBatchSize = Math.max(1, Math.trunc(batchSize))
    const rows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .select(['id'])
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', 'is not', null)
      .where('next_run_at', '<=', nowMs)
      .orderBy('next_run_at', 'asc')
      .orderBy('id', 'asc')
      .limit(safeBatchSize)
      .execute()
    return rows.map((row) => row.id)
  }

  /**
   * Atomically claim a due job via CAS (`WHERE id = ? AND status = 'active' AND next_run_at <= ?`).
   *
   * Guarantees at-most-once execution across concurrent ticks or multiple scheduler instances.
   *
   * @param jobId - Candidate due job ID.
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @returns Claimed {@link ScheduledJobRecord} in `'running'` state, or `null` if lost the race.
   */
  async tryClaimDueJob(jobId: string, nowMs: number): Promise<ScheduledJobRecord | null> {
    const claimed = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.RUNNING,
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', 'is not', null)
      .where('next_run_at', '<=', nowMs)
      .executeTakeFirst()

    if (Number(claimed.numUpdatedRows) !== 1) return null

    const row = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return row !== undefined ? mapJobRowToRecord(row) : null
  }

  /**
   * Finalize a successfully executed `'running'` job: `'once'` transitions to `'completed'`,
   * while `'cron'` resets `retry_count = 0` and advances `next_run_at` to the next future period.
   *
   * @param job - Claimed {@link ScheduledJobRecord}.
   * @param completedAtMs - Completion UTC timestamp in milliseconds.
   * @returns `true` if the job was still `'running'` and updated.
   */
  async completeJobSuccess(job: ScheduledJobRecord, completedAtMs: number): Promise<boolean> {
    const isCron = job.scheduleType === ScheduleType.CRON
    const nextRunAt = isCron ? computeNextCronAfterExecution(job, completedAtMs) : null
    const nextStatus = isCron ? ScheduledJobStatus.ACTIVE : ScheduledJobStatus.COMPLETED

    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: nextStatus,
        last_run_at: completedAtMs,
        next_run_at: nextRunAt,
        last_error: null,
        retry_count: 0,
        updated_at: completedAtMs,
      })
      .where('id', '=', job.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Persist failure state for a `'running'` job: schedules an exponential backoff retry if within
   * `maxRetries`, otherwise fails `'once'` jobs or rolls `'cron'` jobs to the next schedule cycle.
   *
   * @param params - Claimed job, failure summary, retry ceiling, and computed backoff delay.
   * @returns Structured {@link JobFailureOutcome}.
   */
  async recordJobFailure(params: RecordJobFailureParams): Promise<JobFailureOutcome> {
    const { job, failedAtMs, maxRetries, backoffDelayMs } = params
    const truncatedError = truncateErrorMessage(params.errorMessage)
    const nextRetryCount = job.retryCount + 1

    if (nextRetryCount <= maxRetries) {
      return this.scheduleRetryAfterFailure(
        job.id,
        nextRetryCount,
        failedAtMs + Math.max(1, Math.trunc(backoffDelayMs)),
        truncatedError,
        failedAtMs,
      )
    }

    if (job.scheduleType === ScheduleType.CRON) {
      return this.rollOverExhaustedCronJob(job, truncatedError, failedAtMs)
    }

    return this.markExhaustedOnceJobFailed(job, truncatedError, failedAtMs)
  }

  private async scheduleRetryAfterFailure(
    jobId: string,
    nextRetryCount: number,
    nextRunAt: number,
    lastError: string,
    failedAtMs: number,
  ): Promise<JobFailureOutcome> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        retry_count: nextRetryCount,
        next_run_at: nextRunAt,
        last_error: lastError,
        updated_at: failedAtMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Object.freeze({
      isUpdated: Number(updated.numUpdatedRows) > 0,
      disposition: 'retrying',
      retryCount: nextRetryCount,
      nextRunAt,
    })
  }

  private async rollOverExhaustedCronJob(
    job: ScheduledJobRecord,
    lastError: string,
    failedAtMs: number,
  ): Promise<JobFailureOutcome> {
    const nextRunAt = computeNextCronAfterExecution(job, failedAtMs)
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        retry_count: 0,
        next_run_at: nextRunAt,
        last_error: lastError,
        updated_at: failedAtMs,
      })
      .where('id', '=', job.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Object.freeze({
      isUpdated: Number(updated.numUpdatedRows) > 0,
      disposition: 'cron_rolled_over',
      retryCount: 0,
      nextRunAt,
    })
  }

  private async markExhaustedOnceJobFailed(
    job: ScheduledJobRecord,
    lastError: string,
    failedAtMs: number,
  ): Promise<JobFailureOutcome> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.FAILED,
        next_run_at: null,
        last_error: lastError,
        updated_at: failedAtMs,
      })
      .where('id', '=', job.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Object.freeze({
      isUpdated: Number(updated.numUpdatedRows) > 0,
      disposition: 'failed',
      retryCount: job.retryCount,
      nextRunAt: null,
    })
  }

  /**
   * Pause a claimed job whose `handlerKey` is not currently registered so it can resume once
   * its owning plugin comes online.
   *
   * @param jobId - Claimed job ID.
   * @param handlerKey - Missing handler identifier.
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @returns `true` if the job transitioned from `'running'` to `'paused'`.
   */
  async pauseMissingHandlerJob(jobId: string, handlerKey: string, nowMs: number): Promise<boolean> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.PAUSED,
        last_error: truncateErrorMessage(`${MISSING_HANDLER_ERROR_PREFIX}${handlerKey}`),
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Auto-resume `'paused'` jobs whose `last_error` equals `HANDLER_NOT_REGISTERED:<handlerKey>`,
   * recomputing `next_run_at`, clearing `last_error`, and transitioning status to `'active'`.
   *
   * @param handlerKey - Newly registered handler identifier.
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @returns Frozen array of resumed job IDs.
   */
  async resumeJobsPausedForMissingHandler(
    handlerKey: string,
    nowMs: number,
  ): Promise<readonly string[]> {
    const expectedError = truncateErrorMessage(`${MISSING_HANDLER_ERROR_PREFIX}${handlerKey}`)
    const pausedRows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('status', '=', ScheduledJobStatus.PAUSED)
      .where('last_error', '=', expectedError)
      .execute()
    if (pausedRows.length === 0) return Object.freeze([])

    const resumedIds: string[] = []
    for (const row of pausedRows) {
      const isResumed = await this.resumeSingleMissingHandlerRow(row, expectedError, nowMs)
      if (isResumed) resumedIds.push(row.id)
    }
    return Object.freeze(resumedIds)
  }

  private async resumeSingleMissingHandlerRow(
    row: ScheduledJobRow,
    expectedError: string,
    nowMs: number,
  ): Promise<boolean> {
    let nextRunAt: number | null
    try {
      nextRunAt =
        row.schedule_type === ScheduleType.CRON && row.cron_expr !== null
          ? computeNextCronRunAt(row.cron_expr, nowMs, row.timezone)
          : (row.run_at ?? nowMs)
    } catch {
      return false
    }

    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        next_run_at: nextRunAt,
        last_error: null,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.PAUSED)
      .where('last_error', '=', expectedError)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Release a `'running'` lease back to `'active'` during graceful shutdown so a rapid restart
   * resumes the job immediately without overwriting `'cancelled'` or terminal states.
   *
   * @param jobId - In-flight job ID aborted by graceful shutdown.
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @returns `true` if the job transitioned cleanly from `'running'` back to `'active'`.
   */
  async releaseJobLeaseOnShutdown(jobId: string, nowMs: number): Promise<boolean> {
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        updated_at: nowMs,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /**
   * Reclaim expired `'running'` leases during periodic polling and atomically reconcile `'skip'`
   * misfires directly from `'running'` so crashed/restarted nodes never leave jobs deadlocked
   * and competing instances cannot race to claim a skipped misfire.
   *
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @param leaseTimeoutMs - Lease expiration threshold in milliseconds.
   * @param defaultMisfirePolicy - Fallback misfire policy when omitted in `payload_json`.
   * @returns Reclaimed job IDs.
   */
  async reclaimAndReconcileExpiredLeases(
    nowMs: number,
    leaseTimeoutMs: number,
    defaultMisfirePolicy: MisfirePolicy = MisfirePolicy.CATCH_UP_ONCE,
  ): Promise<readonly string[]> {
    const reclaimed = await this.reclaimExpiredRunningRows(
      nowMs,
      leaseTimeoutMs,
      defaultMisfirePolicy,
    )
    return Object.freeze(reclaimed.reclaimedIds)
  }

  /**
   * Perform two-phase crash and misfire recovery on startup:
   * 1. Reclaim stale `'running'` jobs whose lease expired (`updated_at <= nowMs - leaseTimeoutMs`),
   *    atomically skipping `'skip'` jobs directly from `'running'` to prevent multi-node race windows;
   * 2. Reconcile overdue `'active'` jobs according to their `misfirePolicy` (`'skip'` advances
   *    cron / fails once as `MISFIRED_SKIPPED`; `'catch-up-once'` leaves ready for single execution).
   *
   * @param nowMs - Current UTC epoch timestamp in milliseconds.
   * @param leaseTimeoutMs - Lease expiration threshold for zombie `'running'` rows.
   * @param defaultMisfirePolicy - Fallback misfire policy when omitted in `payload_json`.
   * @returns Frozen {@link SchedulerRecoveryReport}.
   */
  async recoverAfterRestart(
    nowMs: number,
    leaseTimeoutMs: number,
    defaultMisfirePolicy: MisfirePolicy = MisfirePolicy.CATCH_UP_ONCE,
  ): Promise<SchedulerRecoveryReport> {
    const reclaimed = await this.reclaimExpiredRunningRows(
      nowMs,
      leaseTimeoutMs,
      defaultMisfirePolicy,
    )
    const reclaimedSet = new Set(reclaimed.reclaimedIds)
    const overdueRows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', 'is not', null)
      .where('next_run_at', '<=', nowMs)
      .execute()

    const skippedCronJobIds: string[] = [...reclaimed.skippedCronIds]
    const skippedOnceJobIds: string[] = [...reclaimed.skippedOnceIds]
    const catchUpPendingJobIds: string[] = []

    for (const row of overdueRows) {
      const isReclaimed = reclaimedSet.has(row.id)
      const isStrictlyPast = row.next_run_at !== null && Number(row.next_run_at) < nowMs
      if (!isStrictlyPast && !isReclaimed) continue

      const envelope = parsePersistedJobEnvelope(
        parseStoredPayload(row.payload_json),
        defaultMisfirePolicy,
      )
      if (envelope.misfirePolicy === MisfirePolicy.SKIP) {
        await this.applySkipMisfire(row, nowMs, skippedCronJobIds, skippedOnceJobIds)
      } else {
        catchUpPendingJobIds.push(row.id)
      }
    }

    return Object.freeze({
      reclaimedRunningJobIds: Object.freeze(reclaimed.reclaimedIds),
      skippedCronJobIds: Object.freeze(skippedCronJobIds),
      skippedOnceJobIds: Object.freeze(skippedOnceJobIds),
      catchUpPendingJobIds: Object.freeze(catchUpPendingJobIds),
    })
  }

  private async runExclusiveForCreator<TResult>(
    creatorKey: string,
    task: () => Promise<TResult>,
  ): Promise<TResult> {
    const previous = this.creatorQuotaLocks.get(creatorKey) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const tail = previous.then(() => currentGate)
    this.creatorQuotaLocks.set(creatorKey, tail)

    await previous
    try {
      return await task()
    } finally {
      releaseCurrent()
      if (this.creatorQuotaLocks.get(creatorKey) === tail) {
        this.creatorQuotaLocks.delete(creatorKey)
      }
    }
  }

  private async reclaimExpiredRunningRows(
    nowMs: number,
    leaseTimeoutMs: number,
    defaultMisfirePolicy: MisfirePolicy,
  ): Promise<{
    readonly reclaimedIds: string[]
    readonly skippedCronIds: string[]
    readonly skippedOnceIds: string[]
  }> {
    const safeLeaseMs = Math.max(0, Math.trunc(leaseTimeoutMs))
    const staleCutoffMs = nowMs - safeLeaseMs
    const staleRows = await this.db.kysely
      .selectFrom('scheduled_jobs')
      .selectAll()
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .where('updated_at', '<=', staleCutoffMs)
      .execute()

    const reclaimedIds: string[] = []
    const skippedCronIds: string[] = []
    const skippedOnceIds: string[] = []

    for (const row of staleRows) {
      const envelope = parsePersistedJobEnvelope(
        parseStoredPayload(row.payload_json),
        defaultMisfirePolicy,
      )
      const outcome = await this.reclaimSingleStaleRunningRow(
        row,
        envelope.misfirePolicy,
        nowMs,
        staleCutoffMs,
      )
      if (outcome === 'not_updated') continue
      reclaimedIds.push(row.id)
      if (outcome === 'skipped_cron') skippedCronIds.push(row.id)
      else if (outcome === 'skipped_once') skippedOnceIds.push(row.id)
    }
    return { reclaimedIds, skippedCronIds, skippedOnceIds }
  }

  private async reclaimSingleStaleRunningRow(
    row: ScheduledJobRow,
    misfirePolicy: MisfirePolicy,
    nowMs: number,
    staleCutoffMs: number,
  ): Promise<'not_updated' | 'reclaimed_active' | 'skipped_cron' | 'skipped_once'> {
    if (misfirePolicy === MisfirePolicy.SKIP) {
      return this.skipStaleRunningRowAtomically(row, nowMs, staleCutoffMs)
    }
    const recoveredNextRunAt =
      row.next_run_at !== null ? Number(row.next_run_at) : (row.run_at ?? nowMs)
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        next_run_at: recoveredNextRunAt,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .where('updated_at', '<=', staleCutoffMs)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0 ? 'reclaimed_active' : 'not_updated'
  }

  private async skipStaleRunningRowAtomically(
    row: ScheduledJobRow,
    nowMs: number,
    staleCutoffMs: number,
  ): Promise<'not_updated' | 'skipped_cron' | 'skipped_once'> {
    if (row.schedule_type === ScheduleType.CRON) {
      return this.skipStaleRunningCronRow(row, nowMs, staleCutoffMs)
    }
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.FAILED,
        next_run_at: null,
        last_error: MISFIRED_SKIPPED_ERROR,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .where('updated_at', '<=', staleCutoffMs)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0 ? 'skipped_once' : 'not_updated'
  }

  private async skipStaleRunningCronRow(
    row: ScheduledJobRow,
    nowMs: number,
    staleCutoffMs: number,
  ): Promise<'not_updated' | 'skipped_cron' | 'skipped_once'> {
    let nextRunAt: number | null = null
    let cronError: string | null = null
    try {
      nextRunAt = computeNextCronRunAt(row.cron_expr ?? '', nowMs, row.timezone)
    } catch (error: unknown) {
      cronError = truncateErrorMessage(error instanceof Error ? error.message : String(error))
    }
    const patch =
      nextRunAt !== null
        ? {
            status: ScheduledJobStatus.ACTIVE,
            next_run_at: nextRunAt,
            retry_count: 0,
            updated_at: nowMs,
          }
        : {
            status: ScheduledJobStatus.FAILED,
            next_run_at: null,
            last_error: cronError,
            updated_at: nowMs,
          }
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set(patch)
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.RUNNING)
      .where('updated_at', '<=', staleCutoffMs)
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0) return 'not_updated'
    return nextRunAt !== null ? 'skipped_cron' : 'skipped_once'
  }

  private async applySkipMisfire(
    row: ScheduledJobRow,
    nowMs: number,
    skippedCronJobIds: string[],
    skippedOnceJobIds: string[],
  ): Promise<void> {
    if (row.schedule_type === ScheduleType.CRON) {
      await this.skipOverdueCronJob(row, nowMs, skippedCronJobIds)
      return
    }
    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.FAILED,
        next_run_at: null,
        last_error: MISFIRED_SKIPPED_ERROR,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', '<=', nowMs)
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) > 0) {
      skippedOnceJobIds.push(row.id)
    }
  }

  private async skipOverdueCronJob(
    row: ScheduledJobRow,
    nowMs: number,
    skippedCronJobIds: string[],
  ): Promise<void> {
    let nextRunAt: number
    try {
      nextRunAt = computeNextCronRunAt(row.cron_expr ?? '', nowMs, row.timezone)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      await this.db.kysely
        .updateTable('scheduled_jobs')
        .set({
          status: ScheduledJobStatus.FAILED,
          next_run_at: null,
          last_error: truncateErrorMessage(message),
          updated_at: nowMs,
        })
        .where('id', '=', row.id)
        .where('status', '=', ScheduledJobStatus.ACTIVE)
        .executeTakeFirst()
      return
    }

    const updated = await this.db.kysely
      .updateTable('scheduled_jobs')
      .set({
        next_run_at: nextRunAt,
        retry_count: 0,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .where('next_run_at', '<=', nowMs)
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) > 0) {
      skippedCronJobIds.push(row.id)
    }
  }
}
