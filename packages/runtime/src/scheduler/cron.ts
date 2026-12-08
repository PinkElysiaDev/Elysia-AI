import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'

const CRON_FIELD_COUNT = 5
const MS_PER_MINUTE = 60_000
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
const DAYS_PER_WEEK = 7
const MONTHS_PER_YEAR = 12
const MONTH_END_DAYS_BY_MONTH: Readonly<Record<number, readonly number[]>> = Object.freeze({
  1: Object.freeze([31]),
  2: Object.freeze([28, 29]),
  3: Object.freeze([31]),
  4: Object.freeze([30]),
  5: Object.freeze([31]),
  6: Object.freeze([30]),
  7: Object.freeze([31]),
  8: Object.freeze([31]),
  9: Object.freeze([30]),
  10: Object.freeze([31]),
  11: Object.freeze([30]),
  12: Object.freeze([31]),
})
const MAX_CRON_SEARCH_DAYS = 366
const MAX_CRON_SEARCH_MS = MAX_CRON_SEARCH_DAYS * HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE
const DST_SAFE_DAY_JUMP_HOUR_CUTOFF = 21
const DST_SAFE_HOUR_STEP_MINUTES = 30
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
const DEFAULT_INTERVAL_SAMPLE_TICKS = 24
const MAX_FORMATTER_CACHE_SIZE = 64
const HTTP_STATUS_BAD_REQUEST = 400
const INTEGER_PATTERN = /^\d+$/
const WHITESPACE_PATTERN = /\s+/

const WEEKDAY_NAME_TO_INDEX: Readonly<Record<string, number>> = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
})

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>()

/** Canonical error codes raised by `@elysia-ai/runtime` scheduling components. */
export const SchedulerErrorCode = {
  INVALID_CRON: 'RUNTIME_SCHEDULER_INVALID_CRON',
  INVALID_SCHEDULE: 'RUNTIME_SCHEDULER_INVALID_SCHEDULE',
  HANDLER_CONFLICT: 'RUNTIME_SCHEDULER_HANDLER_CONFLICT',
  QUOTA_EXCEEDED: 'RUNTIME_SCHEDULER_QUOTA_EXCEEDED',
  JOB_TIMEOUT: 'RUNTIME_SCHEDULER_JOB_TIMEOUT',
  RUNTIME_UNAVAILABLE: 'RUNTIME_SCHEDULER_RUNTIME_UNAVAILABLE',
  CRON_INTERVAL_TOO_SHORT: 'RUNTIME_SCHEDULER_CRON_INTERVAL_TOO_SHORT',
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

interface ZonedDateParts {
  readonly minute: number
  readonly hour: number
  readonly dayOfMonth: number
  readonly month: number
  readonly dayOfWeek: number
}

/**
 * Create a structured {@link ElysiaError} in the `runtime` domain for scheduler failures.
 *
 * @param code - Canonical {@link SchedulerErrorCode}.
 * @param message - Diagnostic error message.
 * @param httpStatus - Mapped HTTP status code.
 * @param details - Optional structured diagnostic payload.
 * @param isRetryable - Optional retryable flag (defaults to `false`).
 * @returns Newly constructed {@link ElysiaError}.
 */
export function createSchedulerError(
  code: SchedulerErrorCode,
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
  isRetryable = false,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.RUNTIME,
    message,
    httpStatus,
    retryable: isRetryable,
    details,
  })
}

function getOrCreateZonedFormatter(timezone: string): Intl.DateTimeFormat | null {
  if (timezone === 'UTC') return null
  const cached = zonedFormatterCache.get(timezone)
  if (cached !== undefined) return cached

  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      minute: 'numeric',
      hour: 'numeric',
      day: 'numeric',
      month: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
  } catch {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_SCHEDULE,
      `Invalid IANA timezone "${timezone}"`,
      HTTP_STATUS_BAD_REQUEST,
      { timezone },
    )
  }

  if (zonedFormatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = zonedFormatterCache.keys().next().value
    if (oldestKey !== undefined) zonedFormatterCache.delete(oldestKey)
  }
  zonedFormatterCache.set(timezone, formatter)
  return formatter
}

/**
 * Assert that `timezone` is a valid IANA timezone recognized by `Intl.DateTimeFormat`.
 *
 * @param timezone - Candidate IANA timezone string (e.g. `'Asia/Shanghai'`, `'UTC'`).
 * @throws {ElysiaError} With code `RUNTIME_SCHEDULER_INVALID_SCHEDULE` (400) if invalid.
 */
export function assertValidTimezone(timezone: string): void {
  if (timezone.trim().length === 0) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_SCHEDULE,
      'Timezone must be a non-empty IANA timezone identifier',
      HTTP_STATUS_BAD_REQUEST,
      { timezone },
    )
  }
  getOrCreateZonedFormatter(timezone)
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
  for (let current = start; current <= end; current += step) {
    target.add(isDayOfWeek && current === SUNDAY_ALIAS ? 0 : current)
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
 * Supports Sunday alias normalization (`7 -> 0`), including stepped expressions such as `7/2`.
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
    switch (part.type) {
      case 'minute':
        minute = Number(part.value)
        break
      case 'hour':
        hour = Number(part.value) % HOURS_PER_DAY
        break
      case 'day':
        dayOfMonth = Number(part.value)
        break
      case 'month':
        month = Number(part.value)
        break
      case 'weekday':
        dayOfWeek = WEEKDAY_NAME_TO_INDEX[part.value] ?? 0
        break
      default:
        break
    }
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
 * Uses DST-safe multi-hour jumping so impossible dates (e.g. `0 0 31 2 *`) reject in milliseconds
 * while never skipping valid DST transitions or causing early-wakeup double fires.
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
  const formatter = getOrCreateZonedFormatter(timezone)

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

function hasCalendarMonthBoundaryWrap(parsed: ParsedCronExpression): boolean {
  if (!parsed.daysOfMonth.has(MIN_DAY_OF_MONTH)) return false
  for (const month of parsed.months) {
    const nextMonth = month === MONTHS_PER_YEAR ? MIN_MONTH : month + 1
    if (!parsed.months.has(nextMonth)) continue
    const endDays = MONTH_END_DAYS_BY_MONTH[month] ?? []
    if (endDays.some((endDay) => parsed.daysOfMonth.has(endDay))) {
      return true
    }
  }
  return false
}

function hasConsecutiveMatchingDays(parsed: ParsedCronExpression): boolean {
  let hasAdjacentWeekday = false
  for (const weekday of parsed.daysOfWeek) {
    if (parsed.daysOfWeek.has((weekday + 1) % DAYS_PER_WEEK)) {
      hasAdjacentWeekday = true
      break
    }
  }
  if (!hasAdjacentWeekday) return false

  for (const day of parsed.daysOfMonth) {
    if (parsed.daysOfMonth.has(day + 1)) return true
  }
  return hasCalendarMonthBoundaryWrap(parsed)
}

function computeAnalyticalMinimumCronIntervalMs(parsed: ParsedCronExpression): number {
  const sortedMinutes = [...parsed.minutes].sort((left, right) => left - right)
  const sortedHours = [...parsed.hours].sort((left, right) => left - right)
  const minMinute = sortedMinutes[0]
  const maxMinute = sortedMinutes[sortedMinutes.length - 1]
  const minHour = sortedHours[0]
  const maxHour = sortedHours[sortedHours.length - 1]
  if (
    minMinute === undefined ||
    maxMinute === undefined ||
    minHour === undefined ||
    maxHour === undefined
  ) {
    return MAX_CRON_SEARCH_MS
  }

  let minGapMinutes = Number.POSITIVE_INFINITY
  for (let idx = 0; idx < sortedMinutes.length - 1; idx += 1) {
    const gap = (sortedMinutes[idx + 1] ?? 0) - (sortedMinutes[idx] ?? 0)
    if (gap < minGapMinutes) minGapMinutes = gap
  }
  for (let idx = 0; idx < sortedHours.length - 1; idx += 1) {
    const hourDiff = (sortedHours[idx + 1] ?? 0) - (sortedHours[idx] ?? 0)
    const gap = hourDiff * MINUTES_PER_HOUR - maxMinute + minMinute
    if (gap < minGapMinutes) minGapMinutes = gap
  }
  if (hasConsecutiveMatchingDays(parsed)) {
    const wrapHours = HOURS_PER_DAY - maxHour + minHour
    const wrapGap = wrapHours * MINUTES_PER_HOUR - maxMinute + minMinute
    if (wrapGap < minGapMinutes) minGapMinutes = wrapGap
  }
  return Number.isFinite(minGapMinutes) ? minGapMinutes * MS_PER_MINUTE : MAX_CRON_SEARCH_MS
}

/**
 * Compute the deterministic minimum interval in milliseconds between consecutive firings of a
 * 5-field Cron expression, combining exact analytical minute/hour/midnight-wrap bounds with
 * forward firing samples to eliminate sampling blind spots against sub-5-minute spam schedules.
 *
 * @param cronExpr - Raw 5-field Cron expression or pre-parsed {@link ParsedCronExpression}.
 * @param referenceMs - Starting UTC epoch millisecond reference.
 * @param timezone - IANA timezone identifier (defaults to `'UTC'`).
 * @param sampleTicks - Maximum consecutive occurrences to inspect (defaults to `24`).
 * @returns Minimum possible gap in milliseconds (up to 366 days for sparse schedules).
 */
export function computeMinimumCronIntervalMs(
  cronExpr: string | ParsedCronExpression,
  referenceMs: number,
  timezone = 'UTC',
  sampleTicks = DEFAULT_INTERVAL_SAMPLE_TICKS,
): number {
  const parsed = typeof cronExpr === 'string' ? parseCronExpression(cronExpr) : cronExpr
  let previousMs = computeNextCronRunAt(parsed, referenceMs, timezone)
  let minIntervalMs = Math.min(MAX_CRON_SEARCH_MS, computeAnalyticalMinimumCronIntervalMs(parsed))
  if (minIntervalMs <= MS_PER_MINUTE) return minIntervalMs

  const boundedSamples = Math.max(1, Math.trunc(sampleTicks))
  for (let index = 0; index < boundedSamples; index += 1) {
    let nextMs: number
    try {
      nextMs = computeNextCronRunAt(parsed, previousMs, timezone)
    } catch {
      break
    }
    const gapMs = nextMs - previousMs
    if (gapMs < minIntervalMs) minIntervalMs = gapMs
    if (minIntervalMs <= MS_PER_MINUTE) return minIntervalMs
    previousMs = nextMs
  }
  return minIntervalMs
}
