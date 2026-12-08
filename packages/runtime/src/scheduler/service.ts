import { randomUUID } from 'node:crypto'
import { type DatabaseService, ScheduledJobStatus, ScheduleType } from '@elysia-ai/database'
import {
  type Awaitable,
  type ConfigService,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  Service,
} from '@elysia-ai/kernel'
import type { ChannelTarget } from '@elysia-ai/protocol'

const SCHEDULER_SERVICE_KEY = 'scheduler' as const
const SCHEDULER_LOGGER_SCOPE = 'scheduler'
const SCHEDULER_EFFECT_LABEL = 'scheduler:lifecycle'
const DEFAULT_TIMEZONE = 'Asia/Shanghai'
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGE_LIMIT = 200
const CRON_FIELD_COUNT = 5
const MS_PER_MINUTE = 60_000
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
const MAX_CRON_SEARCH_DAYS = 366
const MAX_CRON_SEARCH_MS = MAX_CRON_SEARCH_DAYS * HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE
const DST_SAFE_DAY_JUMP_HOUR_CUTOFF = 21
const DST_SAFE_HOUR_STEP_MINUTES = 30
const MAX_NODE_TIMEOUT_MS = 2_147_483_647
const MIN_MINUTE = 0
const MAX_MINUTE = 59
const MIN_HOUR = 0
const MAX_HOUR = 23
const MIN_DAY_OF_MONTH = 1
const MAX_DAY_OF_MONTH = 31
const MIN_MONTH = 1
const MAX_MONTH = 12
const MIN_DAY_OF_WEEK = 0
const MAX_DAY_OF_WEEK = 7
const SUNDAY_ALIAS = 7
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_CONFLICT = 409
const INTEGER_PATTERN = /^\d+$/
const WHITESPACE_PATTERN = /\s+/

const WEEKDAY_NAME_TO_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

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

/** Canonical error codes raised by {@link SchedulerServiceImpl}. */
export const SchedulerErrorCode = {
  INVALID_CRON: 'RUNTIME_SCHEDULER_INVALID_CRON',
  INVALID_SCHEDULE: 'RUNTIME_SCHEDULER_INVALID_SCHEDULE',
  HANDLER_CONFLICT: 'RUNTIME_SCHEDULER_HANDLER_CONFLICT',
} as const

/** Union of canonical {@link SchedulerErrorCode} string values. */
export type SchedulerErrorCode = (typeof SchedulerErrorCode)[keyof typeof SchedulerErrorCode]

/** Parsed 5-field cron schedule representation (`min hour dom month dow`). */
export interface ParsedCronExpression {
  readonly source: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
}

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

/** Input payload for persisting a Cron or one-shot delayed job via {@link SchedulerService.schedulePersistent}. */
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
}

/** Handler invoked when a persistent job executes. */
export type PersistentJobHandler = (context: {
  readonly job: ScheduledJobRecord
  readonly signal: AbortSignal
}) => Awaitable<void>

/** Options accepted by {@link SchedulerService.cron}. */
export interface InMemoryCronOptions {
  readonly timezone?: string
  readonly name?: string
}

/** Query parameters accepted by {@link SchedulerService.listJobs}. */
export interface ListScheduledJobsQuery {
  readonly pluginId?: string
  readonly status?: JobStatus
  readonly cursor?: string
  readonly limit?: number
}

/** Cursor-paginated list response returned by {@link SchedulerService.listJobs}. */
export interface ScheduledJobPage {
  readonly items: readonly ScheduledJobRecord[]
  readonly nextCursor: string | null
}

/** Optional overrides accepted by {@link SchedulerServiceImpl}. */
export interface SchedulerServiceOptions {
  readonly defaultTimezone?: string
  readonly now?: () => number
}

/** Authoritative contract for the `ctx.scheduler` M2 scheduling service. */
export interface SchedulerService extends Service {
  /** Schedule a lightweight in-memory one-shot timer bound to caller `ctx.effect`. */
  after(delayMs: number, fn: (signal: AbortSignal) => Awaitable<void>): Disposable
  /** Schedule a lightweight in-memory 5-field Cron job bound to caller `ctx.effect`. */
  cron(
    cronExpr: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    options?: InMemoryCronOptions,
  ): Disposable
  /** Register a persistent job execution handler bound to caller `ctx.effect`. */
  registerHandler(handlerKey: string, handler: PersistentJobHandler): Disposable
  /** Persist a durable Cron or one-shot job in `scheduled_jobs` (sole writer). */
  schedulePersistent(input: PersistentJobInput): Promise<ScheduledJobRecord>
  /** Cancel a persisted job by ID. */
  cancel(jobId: string): Promise<boolean>
  /** Pause an active persisted job by ID. */
  pause(jobId: string): Promise<boolean>
  /** Resume a paused persisted job by ID and refresh its `nextRunAt`. */
  resume(jobId: string): Promise<boolean>
  /** Query persisted jobs with optional filtering and cursor pagination. */
  listJobs(query?: ListScheduledJobsQuery): Promise<ScheduledJobPage>
}

interface SchedulerDependencyServices {
  readonly config: ConfigService
  readonly db: DatabaseService
}

interface ZonedDateParts {
  readonly minute: number
  readonly hour: number
  readonly dayOfMonth: number
  readonly month: number
  readonly dayOfWeek: number
}

function createSchedulerError(
  code: SchedulerErrorCode,
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.RUNTIME,
    message,
    httpStatus,
    details,
  })
}

function assertValidTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
  } catch {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_SCHEDULE,
      `Invalid IANA timezone "${timezone}"`,
      HTTP_STATUS_BAD_REQUEST,
      { timezone },
    )
  }
}

function parseStrictCronInt(raw: string, min: number, max: number, fieldName: string): number {
  if (!INTEGER_PATTERN.test(raw)) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Invalid integer "${raw}" in cron ${fieldName} field`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Value ${raw} out of bounds [${String(min)}, ${String(max)}] in cron ${fieldName} field`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  return value
}

function resolveCronRangeBounds(
  rangeExpr: string,
  hasStep: boolean,
  min: number,
  max: number,
  fieldName: string,
  isDayOfWeek: boolean,
): { readonly start: number; readonly end: number } {
  const upperDefault = isDayOfWeek ? MAX_DAY_OF_WEEK - 1 : max
  if (rangeExpr === '*') return { start: min, end: upperDefault }

  const dashParts = rangeExpr.split('-')
  if (dashParts.length === 1) {
    let start = parseStrictCronInt(dashParts[0] ?? '', min, max, fieldName)
    if (isDayOfWeek && start === SUNDAY_ALIAS && hasStep) {
      start = MIN_DAY_OF_WEEK
    }
    return { start, end: hasStep ? upperDefault : start }
  }
  if (dashParts.length === 2) {
    return {
      start: parseStrictCronInt(dashParts[0] ?? '', min, max, fieldName),
      end: parseStrictCronInt(dashParts[1] ?? '', min, max, fieldName),
    }
  }
  throw createSchedulerError(
    SchedulerErrorCode.INVALID_CRON,
    `Malformed range syntax "${rangeExpr}" in cron ${fieldName} field`,
    HTTP_STATUS_BAD_REQUEST,
  )
}

function addCronSegmentValues(
  segment: string,
  min: number,
  max: number,
  fieldName: string,
  isDayOfWeek: boolean,
  target: Set<number>,
): void {
  const slashParts = segment.split('/')
  if (slashParts.length > 2) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Malformed step syntax "${segment}" in cron ${fieldName} field`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  const rangeExpr = slashParts[0] ?? ''
  const stepRaw = slashParts[1]
  const step = stepRaw !== undefined ? parseStrictCronInt(stepRaw, 1, max - min + 1, fieldName) : 1
  const { start, end } = resolveCronRangeBounds(
    rangeExpr,
    stepRaw !== undefined,
    min,
    max,
    fieldName,
    isDayOfWeek,
  )

  if (start > end) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Cron range start (${String(start)}) exceeds end (${String(end)}) in ${fieldName} field`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  for (let val = start; val <= end; val += step) {
    target.add(isDayOfWeek && val === SUNDAY_ALIAS ? 0 : val)
  }
}

function parseCronField(
  rawField: string,
  min: number,
  max: number,
  fieldName: string,
  isDayOfWeek = false,
): ReadonlySet<number> {
  const values = new Set<number>()
  for (const segment of rawField.split(',')) {
    if (segment.length === 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_CRON,
        `Empty token in cron ${fieldName} field`,
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    addCronSegmentValues(segment, min, max, fieldName, isDayOfWeek, values)
  }
  return values
}

/**
 * Parse and validate a standard 5-field Cron expression (`minute hour dayOfMonth month dayOfWeek`).
 *
 * @param cronExpr - Raw 5-field Cron expression string.
 * @returns Precomputed {@link ParsedCronExpression} lookup sets.
 * @throws {ElysiaError} With code `RUNTIME_SCHEDULER_INVALID_CRON` (400) if invalid.
 */
export function parseCronExpression(cronExpr: string): ParsedCronExpression {
  const fields = cronExpr
    .trim()
    .split(WHITESPACE_PATTERN)
    .filter((part) => part.length > 0)
  if (fields.length !== CRON_FIELD_COUNT) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Cron expression must contain exactly 5 fields, received ${String(fields.length)}`,
      HTTP_STATUS_BAD_REQUEST,
      { cronExpr },
    )
  }

  return Object.freeze({
    source: cronExpr.trim(),
    minutes: parseCronField(fields[0] ?? '', MIN_MINUTE, MAX_MINUTE, 'minute'),
    hours: parseCronField(fields[1] ?? '', MIN_HOUR, MAX_HOUR, 'hour'),
    daysOfMonth: parseCronField(fields[2] ?? '', MIN_DAY_OF_MONTH, MAX_DAY_OF_MONTH, 'dayOfMonth'),
    months: parseCronField(fields[3] ?? '', MIN_MONTH, MAX_MONTH, 'month'),
    daysOfWeek: parseCronField(
      fields[4] ?? '',
      MIN_DAY_OF_WEEK,
      MAX_DAY_OF_WEEK,
      'dayOfWeek',
      true,
    ),
  })
}

function extractZonedDateParts(
  epochMs: number,
  formatter: Intl.DateTimeFormat | null,
): ZonedDateParts {
  if (formatter === null) {
    const date = new Date(epochMs)
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dayOfMonth: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dayOfWeek: date.getUTCDay(),
    }
  }

  let minute = 0
  let hour = 0
  let dayOfMonth = 1
  let month = 1
  let dayOfWeek = 0
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type === 'minute') minute = Number(part.value)
    else if (part.type === 'hour') hour = Number(part.value) % HOURS_PER_DAY
    else if (part.type === 'day') dayOfMonth = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'weekday') dayOfWeek = WEEKDAY_NAME_TO_INDEX[part.value] ?? 0
  }
  return { minute, hour, dayOfMonth, month, dayOfWeek }
}

function matchesCronParts(parsed: ParsedCronExpression, parts: ZonedDateParts): boolean {
  return (
    parsed.minutes.has(parts.minute) &&
    parsed.hours.has(parts.hour) &&
    parsed.daysOfMonth.has(parts.dayOfMonth) &&
    parsed.months.has(parts.month) &&
    parsed.daysOfWeek.has(parts.dayOfWeek)
  )
}

function computeDstSafeCronAdvanceMinutes(
  parsed: ParsedCronExpression,
  parts: ZonedDateParts,
): number {
  const isDayMatched =
    parsed.months.has(parts.month) &&
    parsed.daysOfMonth.has(parts.dayOfMonth) &&
    parsed.daysOfWeek.has(parts.dayOfWeek)
  if (!isDayMatched) {
    if (parts.hour < DST_SAFE_DAY_JUMP_HOUR_CUTOFF) {
      return (DST_SAFE_DAY_JUMP_HOUR_CUTOFF - parts.hour) * MINUTES_PER_HOUR
    }
    return Math.max(1, DST_SAFE_HOUR_STEP_MINUTES - (parts.minute % DST_SAFE_HOUR_STEP_MINUTES))
  }
  if (!parsed.hours.has(parts.hour)) {
    return Math.max(1, DST_SAFE_HOUR_STEP_MINUTES - (parts.minute % DST_SAFE_HOUR_STEP_MINUTES))
  }
  return 1
}

/**
 * Compute the next UTC epoch millisecond strictly after `afterMs` matching a 5-field Cron expression.
 *
 * Uses DST-safe multi-hour jumping so even impossible dates (e.g. `0 0 31 2 *`) reject in milliseconds.
 *
 * @param cronExpr - Raw 5-field Cron expression or pre-parsed {@link ParsedCronExpression}.
 * @param afterMs - Reference UTC epoch milliseconds.
 * @param timezone - IANA timezone identifier (defaults to `'UTC'`).
 * @returns Next firing UTC epoch milliseconds.
 * @throws {ElysiaError} If the expression/timezone is invalid or no occurrence exists within 366 days.
 */
export function computeNextCronRunAt(
  cronExpr: string | ParsedCronExpression,
  afterMs: number,
  timezone = 'UTC',
): number {
  if (!Number.isFinite(afterMs)) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_SCHEDULE,
      `Invalid reference timestamp: ${String(afterMs)}`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  const parsed = typeof cronExpr === 'string' ? parseCronExpression(cronExpr) : cronExpr
  assertValidTimezone(timezone)
  const formatter =
    timezone === 'UTC'
      ? null
      : new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          minute: 'numeric',
          hour: 'numeric',
          day: 'numeric',
          month: 'numeric',
          weekday: 'short',
          hourCycle: 'h23',
        })

  const startMs = Math.floor(afterMs / MS_PER_MINUTE) * MS_PER_MINUTE + MS_PER_MINUTE
  const limitMs = startMs + MAX_CRON_SEARCH_MS
  let candidateMs = startMs
  while (candidateMs < limitMs) {
    const parts = extractZonedDateParts(candidateMs, formatter)
    if (matchesCronParts(parsed, parts)) return candidateMs
    candidateMs += computeDstSafeCronAdvanceMinutes(parsed, parts) * MS_PER_MINUTE
  }

  throw createSchedulerError(
    SchedulerErrorCode.INVALID_CRON,
    `Cron expression "${parsed.source}" has no firing time within the next 366 days`,
    HTTP_STATUS_BAD_REQUEST,
    { cronExpr: parsed.source, timezone },
  )
}

const CURSOR_DELIMITER = ':'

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

function mapJobRowToRecord(row: {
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
}): ScheduledJobRecord {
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

function derivePluginIdFromContext(ctx: Context): string {
  const fiberName = ctx.fiber?.name
  return typeof fiberName === 'string' && fiberName.trim().length > 0 ? fiberName : 'unknown'
}

/**
 * Authoritative L2 scheduling service (`ctx.scheduler`, M2 baseline) providing
 * `ctx.effect`-bound in-memory timers (`after` / `cron`) and sole-writer CRUD over
 * `scheduled_jobs`.
 */
export class SchedulerServiceImpl extends Service implements SchedulerService {
  /** Authoritative Cordis service key mounted at `ctx.scheduler`. */
  static readonly provide = SCHEDULER_SERVICE_KEY
  /** Required peer services injected before `SchedulerServiceImpl` initializes. */
  static readonly inject = ['config', 'db'] as const

  private readonly serviceCtx: Context
  private readonly options: SchedulerServiceOptions
  private readonly handlers = new Map<string, PersistentJobHandler>()
  private readonly serviceAbortController = new AbortController()

  /**
   * Construct a {@link SchedulerServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context.
   * @param options - Optional default timezone and clock overrides.
   */
  constructor(ctx: Context, options: SchedulerServiceOptions = {}) {
    super(ctx, SchedulerServiceImpl.provide)
    this.serviceCtx = ctx
    this.options = options
  }

  /**
   * Bind teardown cleanup on `serviceCtx.effect` to abort active timers and clear handlers.
   */
  async [Service.init](): Promise<void> {
    this.serviceCtx.effect(() => {
      return () => {
        this.serviceAbortController.abort()
        this.handlers.clear()
      }
    }, SCHEDULER_EFFECT_LABEL)
  }

  /** @inheritdoc */
  after(delayMs: number, fn: (signal: AbortSignal) => Awaitable<void>): Disposable {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        `Invalid delayMs: ${String(delayMs)}; must be a finite non-negative number`,
        HTTP_STATUS_BAD_REQUEST,
        { delayMs },
      )
    }
    const callerCtx = this.ctx
    const clampedDelay = Math.min(Math.trunc(delayMs), MAX_NODE_TIMEOUT_MS)

    const disposeEffect = callerCtx.effect(() => {
      const controller = new AbortController()
      const combinedSignal = AbortSignal.any([
        controller.signal,
        this.serviceAbortController.signal,
      ])
      let timer: ReturnType<typeof setTimeout> | null = null
      const onServiceAbort = (): void => {
        if (timer !== null) clearTimeout(timer)
      }
      this.serviceAbortController.signal.addEventListener('abort', onServiceAbort, { once: true })

      if (!combinedSignal.aborted) {
        timer = setTimeout(() => {
          timer = null
          if (combinedSignal.aborted) return
          void Promise.resolve()
            .then(() => fn(combinedSignal))
            .catch((error: unknown) => {
              this.serviceCtx
                .logger(SCHEDULER_LOGGER_SCOPE)
                .error({ err: error }, 'in-memory after() timer callback failed')
            })
        }, clampedDelay)
        timer.unref?.()
      }

      return () => {
        this.serviceAbortController.signal.removeEventListener('abort', onServiceAbort)
        if (timer !== null) clearTimeout(timer)
        controller.abort()
      }
    }, 'scheduler.after')

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  cron(
    cronExpr: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    options: InMemoryCronOptions = {},
  ): Disposable {
    const parsed = parseCronExpression(cronExpr)
    const timezone = options.timezone ?? this.options.defaultTimezone ?? DEFAULT_TIMEZONE
    assertValidTimezone(timezone)
    const callerCtx = this.ctx
    const label = options.name ?? parsed.source

    const disposeEffect = callerCtx.effect(() => {
      const controller = new AbortController()
      const combinedSignal = AbortSignal.any([
        controller.signal,
        this.serviceAbortController.signal,
      ])
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
      const onServiceAbort = (): void => {
        if (timerRef.current !== null) clearTimeout(timerRef.current)
      }
      this.serviceAbortController.signal.addEventListener('abort', onServiceAbort, { once: true })
      this.scheduleNextCronTick(parsed, timezone, label, fn, combinedSignal, timerRef, this.now())

      return () => {
        this.serviceAbortController.signal.removeEventListener('abort', onServiceAbort)
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        controller.abort()
      }
    }, `scheduler.cron(${label})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  registerHandler(handlerKey: string, handler: PersistentJobHandler): Disposable {
    const normalizedKey = handlerKey.trim()
    if (normalizedKey.length === 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'Scheduler handlerKey must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    const callerCtx = this.ctx
    const disposeEffect = callerCtx.effect(() => {
      if (this.handlers.has(normalizedKey)) {
        throw createSchedulerError(
          SchedulerErrorCode.HANDLER_CONFLICT,
          `Persistent job handler "${normalizedKey}" is already registered`,
          HTTP_STATUS_CONFLICT,
          { handlerKey: normalizedKey },
        )
      }
      this.handlers.set(normalizedKey, handler)
      return () => {
        if (this.handlers.get(normalizedKey) === handler) {
          this.handlers.delete(normalizedKey)
        }
      }
    }, `scheduler.registerHandler(${normalizedKey})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  async schedulePersistent(input: PersistentJobInput): Promise<ScheduledJobRecord> {
    const callerCtx = this.ctx
    const now = this.now()
    const timezone = input.timezone ?? this.options.defaultTimezone ?? DEFAULT_TIMEZONE
    const { cronExpr, runAt, nextRunAt } = this.validatePersistentSchedule(input, timezone, now)
    const id = randomUUID()
    const pluginId = derivePluginIdFromContext(callerCtx)
    const targetJson = input.target != null ? JSON.stringify(input.target) : '{}'
    const payloadJson = JSON.stringify({
      handlerKey: input.handlerKey.trim(),
      misfirePolicy: input.misfirePolicy ?? MisfirePolicy.CATCH_UP_ONCE,
      maxRetries:
        input.maxRetries !== undefined && Number.isFinite(input.maxRetries)
          ? Math.max(0, Math.trunc(input.maxRetries))
          : DEFAULT_MAX_RETRIES,
      data: input.payload ?? {},
    })

    await this.getDeps().db.transaction(async (trx) => {
      await trx
        .insertInto('scheduled_jobs')
        .values({
          id,
          name: input.name.trim(),
          plugin_id: pluginId,
          schedule_type: input.scheduleType,
          cron_expr: cronExpr,
          run_at: runAt,
          timezone,
          target_json: targetJson,
          payload_json: payloadJson,
          status: ScheduledJobStatus.ACTIVE,
          next_run_at: nextRunAt,
          last_run_at: null,
          last_error: null,
          retry_count: 0,
          created_at: now,
          updated_at: now,
        })
        .execute()
    })

    const saved = await this.getDeps()
      .db.kysely.selectFrom('scheduled_jobs')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return mapJobRowToRecord(saved)
  }

  /** @inheritdoc */
  async cancel(jobId: string): Promise<boolean> {
    const now = this.now()
    const updated = await this.getDeps()
      .db.kysely.updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.CANCELLED,
        next_run_at: null,
        updated_at: now,
      })
      .where('id', '=', jobId)
      .where('status', '!=', ScheduledJobStatus.CANCELLED)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /** @inheritdoc */
  async pause(jobId: string): Promise<boolean> {
    const now = this.now()
    const updated = await this.getDeps()
      .db.kysely.updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.PAUSED,
        updated_at: now,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.ACTIVE)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /** @inheritdoc */
  async resume(jobId: string): Promise<boolean> {
    const now = this.now()
    const row = await this.getDeps()
      .db.kysely.selectFrom('scheduled_jobs')
      .selectAll()
      .where('id', '=', jobId)
      .executeTakeFirst()
    if (row === undefined || row.status !== ScheduledJobStatus.PAUSED) return false

    const nextRunAt =
      row.schedule_type === ScheduleType.CRON && row.cron_expr !== null
        ? computeNextCronRunAt(row.cron_expr, now, row.timezone)
        : row.run_at

    const updated = await this.getDeps()
      .db.kysely.updateTable('scheduled_jobs')
      .set({
        status: ScheduledJobStatus.ACTIVE,
        next_run_at: nextRunAt,
        updated_at: now,
      })
      .where('id', '=', jobId)
      .where('status', '=', ScheduledJobStatus.PAUSED)
      .executeTakeFirst()
    return Number(updated.numUpdatedRows) > 0
  }

  /** @inheritdoc */
  async listJobs(query: ListScheduledJobsQuery = {}): Promise<ScheduledJobPage> {
    const limit = resolvePageLimit(query.limit)
    let builder = this.getDeps().db.kysely.selectFrom('scheduled_jobs').selectAll()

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

  private getDeps(): SchedulerDependencyServices {
    return this.serviceCtx as unknown as SchedulerDependencyServices
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private scheduleNextCronTick(
    parsed: ParsedCronExpression,
    timezone: string,
    label: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    signal: AbortSignal,
    timerRef: { current: ReturnType<typeof setTimeout> | null },
    afterMs: number,
  ): void {
    if (signal.aborted) return
    const targetMs = computeNextCronRunAt(parsed, afterMs, timezone)
    this.armCronTimerUntil(targetMs, parsed, timezone, label, fn, signal, timerRef)
  }

  private armCronTimerUntil(
    targetMs: number,
    parsed: ParsedCronExpression,
    timezone: string,
    label: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    signal: AbortSignal,
    timerRef: { current: ReturnType<typeof setTimeout> | null },
  ): void {
    if (signal.aborted) return
    const remainingMs = Math.max(1, targetMs - this.now())
    if (remainingMs > MAX_NODE_TIMEOUT_MS) {
      timerRef.current = setTimeout(
        () => this.armCronTimerUntil(targetMs, parsed, timezone, label, fn, signal, timerRef),
        MAX_NODE_TIMEOUT_MS,
      )
      timerRef.current.unref?.()
      return
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (signal.aborted) return
      void Promise.resolve()
        .then(() => fn(signal))
        .catch((error: unknown) => {
          this.serviceCtx
            .logger(SCHEDULER_LOGGER_SCOPE)
            .error({ err: error, cron: label }, 'cron callback failed')
        })
        .finally(() => {
          this.scheduleNextCronTick(
            parsed,
            timezone,
            label,
            fn,
            signal,
            timerRef,
            Math.max(this.now(), targetMs),
          )
        })
    }, remainingMs)
    timerRef.current.unref?.()
  }

  private validatePersistentSchedule(
    input: PersistentJobInput,
    timezone: string,
    now: number,
  ): {
    readonly cronExpr: string | null
    readonly runAt: number | null
    readonly nextRunAt: number
  } {
    if (input.name.trim().length === 0 || input.handlerKey.trim().length === 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'Persistent job name and handlerKey must be non-empty strings',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    assertValidTimezone(timezone)

    if (input.scheduleType === ScheduleType.CRON) {
      if (input.cronExpr === undefined || input.cronExpr.trim().length === 0) {
        throw createSchedulerError(
          SchedulerErrorCode.INVALID_CRON,
          'Cron job requires a non-empty cronExpr',
          HTTP_STATUS_BAD_REQUEST,
        )
      }
      const nextRunAt = computeNextCronRunAt(input.cronExpr, now, timezone)
      return { cronExpr: input.cronExpr.trim(), runAt: null, nextRunAt }
    }

    if (input.runAt === undefined || !Number.isFinite(input.runAt) || input.runAt <= 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'One-shot job requires a positive finite runAt epoch timestamp',
        HTTP_STATUS_BAD_REQUEST,
        { runAt: input.runAt },
      )
    }
    const normalizedRunAt = Math.trunc(input.runAt)
    return { cronExpr: null, runAt: normalizedRunAt, nextRunAt: normalizedRunAt }
  }
}
