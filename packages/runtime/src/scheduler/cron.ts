import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'

const CRON_FIELD_COUNT_STANDARD = 5
const CRON_FIELD_COUNT_WITH_SECONDS = 6
const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
const SECONDS_PER_HOUR = MINUTES_PER_HOUR * SECONDS_PER_MINUTE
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
const LEAP_CYCLE_YEARS = 4
const DAYS_PER_COMMON_YEAR = 365
const LEAP_SEARCH_MARGIN_DAYS = 3
const MAX_CRON_SEARCH_DAYS = LEAP_CYCLE_YEARS * DAYS_PER_COMMON_YEAR + LEAP_SEARCH_MARGIN_DAYS
const MAX_CRON_SEARCH_MS = MAX_CRON_SEARCH_DAYS * HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE
const DST_SAFE_MONTH_JUMP_DAY_CUTOFF = 26
const DST_SAFE_DAY_JUMP_HOUR_CUTOFF = 21
const DST_SAFE_HOUR_STEP_MINUTES = 30
const FIELD_OFFSET_MINUTE = 0
const FIELD_OFFSET_HOUR = 1
const FIELD_OFFSET_DOM = 2
const FIELD_OFFSET_MONTH = 3
const FIELD_OFFSET_DOW = 4
const MAX_DST_FALLBACK_HOURS = 2
const DST_FALLBACK_CHECK_OFFSETS_MS: readonly number[] = Object.freeze([
  MINUTES_PER_HOUR * MS_PER_MINUTE,
  DST_SAFE_HOUR_STEP_MINUTES * MS_PER_MINUTE,
  MAX_DST_FALLBACK_HOURS * MINUTES_PER_HOUR * MS_PER_MINUTE,
])
const MIN_SECOND = 0
const MAX_SECOND = 59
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
const EPOCH_DEFAULT_YEAR = 1970
const HTTP_STATUS_BAD_REQUEST = 400
const INTEGER_PATTERN = /^\d+$/
const WHITESPACE_PATTERN = /\s+/
const CRON_WILDCARD_TOKEN = '*'
const DEFAULT_ZERO_SECONDS: ReadonlySet<number> = new Set([0])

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
  JOB_NOT_FOUND: 'RUNTIME_SCHEDULER_JOB_NOT_FOUND',
} as const

/** Union of canonical {@link SchedulerErrorCode} string values. */
export type SchedulerErrorCode = (typeof SchedulerErrorCode)[keyof typeof SchedulerErrorCode]

/**
 * Parsed 5-field (`min hour dom month dow`) or 6-field (`sec min hour dom month dow`)
 * Vixie-compatible cron schedule representation.
 */
export interface ParsedCronExpression {
  readonly source: string
  /** `true` when parsed from a 6-field second-precision expression. */
  readonly hasSeconds: boolean
  /** Allowed seconds (`0..59`); always `{0}` for 5-field expressions. */
  readonly seconds: ReadonlySet<number>
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
  /** `true` when the raw day-of-month field was `*` (unrestricted wildcard). */
  readonly isDomWildcard: boolean
  /** `true` when the raw day-of-week field was `*` (unrestricted wildcard). */
  readonly isDowWildcard: boolean
}

interface ZonedDateParts {
  readonly second: number
  readonly minute: number
  readonly hour: number
  readonly dayOfMonth: number
  readonly month: number
  readonly year: number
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
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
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
 * Parse and validate a standard 5-field (`minute hour dayOfMonth month dayOfWeek`) or
 * optional 6-field (`second minute hour dayOfMonth month dayOfWeek`) Cron expression.
 *
 * Follows classic Vixie Cron day matching (`isDomWildcard`/`isDowWildcard` OR semantics when
 * both day fields are restricted) and Sunday alias normalization (`7 -> 0`, including `7/2`).
 *
 * @param cronExpr - Raw 5-field or 6-field Cron expression string.
 * @returns Precomputed {@link ParsedCronExpression} lookup sets.
 * @throws {ElysiaError} With code `RUNTIME_SCHEDULER_INVALID_CRON` (400) if invalid.
 */
export function parseCronExpression(cronExpr: string): ParsedCronExpression {
  const fields = cronExpr
    .trim()
    .split(WHITESPACE_PATTERN)
    .filter((part) => part.length > 0)
  const hasSeconds = fields.length === CRON_FIELD_COUNT_WITH_SECONDS
  if (fields.length !== CRON_FIELD_COUNT_STANDARD && !hasSeconds) {
    throw createSchedulerError(
      SchedulerErrorCode.INVALID_CRON,
      `Cron expression must contain 5 or 6 fields, received ${String(fields.length)}`,
      HTTP_STATUS_BAD_REQUEST,
      { cronExpr },
    )
  }

  const offset = hasSeconds ? 1 : 0
  const domRaw = fields[offset + FIELD_OFFSET_DOM] ?? ''
  const dowRaw = fields[offset + FIELD_OFFSET_DOW] ?? ''
  return Object.freeze({
    source: cronExpr.trim(),
    hasSeconds,
    seconds: hasSeconds
      ? parseCronField(fields[0] ?? '', MIN_SECOND, MAX_SECOND, 'second')
      : DEFAULT_ZERO_SECONDS,
    minutes: parseCronField(
      fields[offset + FIELD_OFFSET_MINUTE] ?? '',
      MIN_MINUTE,
      MAX_MINUTE,
      'minute',
    ),
    hours: parseCronField(fields[offset + FIELD_OFFSET_HOUR] ?? '', MIN_HOUR, MAX_HOUR, 'hour'),
    daysOfMonth: parseCronField(domRaw, MIN_DAY_OF_MONTH, MAX_DAY_OF_MONTH, 'dayOfMonth'),
    months: parseCronField(
      fields[offset + FIELD_OFFSET_MONTH] ?? '',
      MIN_MONTH,
      MAX_MONTH,
      'month',
    ),
    daysOfWeek: parseCronField(dowRaw, MIN_DAY_OF_WEEK, MAX_DAY_OF_WEEK, 'dayOfWeek', true),
    isDomWildcard: domRaw === CRON_WILDCARD_TOKEN,
    isDowWildcard: dowRaw === CRON_WILDCARD_TOKEN,
  })
}

function extractFormattedDateParts(
  epochMs: number,
  formatter: Intl.DateTimeFormat,
): ZonedDateParts {
  const values = {
    second: 0,
    minute: 0,
    hour: 0,
    dayOfMonth: 1,
    month: 1,
    year: EPOCH_DEFAULT_YEAR,
    dayOfWeek: 0,
  }
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type === 'second') values.second = Number(part.value)
    else if (part.type === 'minute') values.minute = Number(part.value)
    else if (part.type === 'hour') values.hour = Number(part.value) % HOURS_PER_DAY
    else if (part.type === 'day') values.dayOfMonth = Number(part.value)
    else if (part.type === 'month') values.month = Number(part.value)
    else if (part.type === 'year') values.year = Number(part.value)
    else if (part.type === 'weekday') values.dayOfWeek = WEEKDAY_NAME_TO_INDEX[part.value] ?? 0
  }
  return values
}

function extractZonedDateParts(
  epochMs: number,
  formatter: Intl.DateTimeFormat | null,
): ZonedDateParts {
  if (formatter !== null) return extractFormattedDateParts(epochMs, formatter)
  const date = new Date(epochMs)
  return {
    second: date.getUTCSeconds(),
    minute: date.getUTCMinutes(),
    hour: date.getUTCHours(),
    dayOfMonth: date.getUTCDate(),
    month: date.getUTCMonth() + 1,
    year: date.getUTCFullYear(),
    dayOfWeek: date.getUTCDay(),
  }
}

function matchesCronDay(parsed: ParsedCronExpression, parts: ZonedDateParts): boolean {
  if (!parsed.months.has(parts.month)) return false
  const isDomMatched = parsed.daysOfMonth.has(parts.dayOfMonth)
  const isDowMatched = parsed.daysOfWeek.has(parts.dayOfWeek)
  if (!parsed.isDomWildcard && !parsed.isDowWildcard) {
    return isDomMatched || isDowMatched
  }
  return isDomMatched && isDowMatched
}

function matchesCronParts(parsed: ParsedCronExpression, parts: ZonedDateParts): boolean {
  return (
    parsed.seconds.has(parts.second) &&
    parsed.minutes.has(parts.minute) &&
    parsed.hours.has(parts.hour) &&
    matchesCronDay(parsed, parts)
  )
}

function isSameLocalWallClock(left: ZonedDateParts, right: ZonedDateParts): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.dayOfMonth === right.dayOfMonth &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second
  )
}

function isRepeatedDstWallClock(
  candidateMs: number,
  candidateParts: ZonedDateParts,
  formatter: Intl.DateTimeFormat | null,
): boolean {
  if (formatter === null) return false
  for (const offsetMs of DST_FALLBACK_CHECK_OFFSETS_MS) {
    const earlierParts = extractZonedDateParts(candidateMs - offsetMs, formatter)
    if (isSameLocalWallClock(candidateParts, earlierParts)) return true
  }
  return false
}

function computeDstSafeHourStepMs(minute: number, secondRemainderMs: number): number {
  const stepMins = Math.max(1, DST_SAFE_HOUR_STEP_MINUTES - (minute % DST_SAFE_HOUR_STEP_MINUTES))
  return stepMins * MS_PER_MINUTE - secondRemainderMs
}

function computeDstSafeCronAdvanceMs(parsed: ParsedCronExpression, parts: ZonedDateParts): number {
  const secondRemainderMs = parts.second * MS_PER_SECOND
  if (!parsed.months.has(parts.month) && parts.dayOfMonth < DST_SAFE_MONTH_JUMP_DAY_CUTOFF) {
    const jumpDays = DST_SAFE_MONTH_JUMP_DAY_CUTOFF - parts.dayOfMonth
    return jumpDays * HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE - secondRemainderMs
  }
  if (!matchesCronDay(parsed, parts)) {
    if (parts.hour < DST_SAFE_DAY_JUMP_HOUR_CUTOFF) {
      return (
        (DST_SAFE_DAY_JUMP_HOUR_CUTOFF - parts.hour) * MINUTES_PER_HOUR * MS_PER_MINUTE -
        secondRemainderMs
      )
    }
    return computeDstSafeHourStepMs(parts.minute, secondRemainderMs)
  }
  if (!parsed.hours.has(parts.hour)) {
    return computeDstSafeHourStepMs(parts.minute, secondRemainderMs)
  }
  if (!parsed.minutes.has(parts.minute)) {
    return MS_PER_MINUTE - secondRemainderMs
  }
  return parsed.hasSeconds ? MS_PER_SECOND : MS_PER_MINUTE
}

/**
 * Compute the next UTC epoch millisecond strictly after `afterMs` matching a 5-field or
 * 6-field Cron expression.
 *
 * Uses DST-safe multi-day/hour jumping across a 4-year + 3-day leap-cycle window so leap days
 * (`0 0 29 2 *`) resolve accurately while impossible dates (`0 0 31 2 *`) reject in milliseconds,
 * and deduplicates repeated local wall-clock instants during DST fall-back transitions.
 *
 * @param cronExpr - Raw 5/6-field Cron expression or pre-parsed {@link ParsedCronExpression}.
 * @param afterMs - Reference UTC epoch milliseconds.
 * @param timezone - IANA timezone identifier (defaults to `'UTC'`).
 * @returns Next firing UTC epoch milliseconds.
 * @throws {ElysiaError} If the expression/timezone is invalid or no occurrence exists within the search window.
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

  const unitMs = parsed.hasSeconds ? MS_PER_SECOND : MS_PER_MINUTE
  const startMs = Math.floor(afterMs / unitMs) * unitMs + unitMs
  const limitMs = startMs + MAX_CRON_SEARCH_MS
  let candidateMs = startMs
  while (candidateMs < limitMs) {
    const parts = extractZonedDateParts(candidateMs, formatter)
    if (matchesCronParts(parsed, parts)) {
      if (!isRepeatedDstWallClock(candidateMs, parts, formatter)) return candidateMs
      candidateMs += unitMs
      continue
    }
    candidateMs += computeDstSafeCronAdvanceMs(parsed, parts)
  }

  throw createSchedulerError(
    SchedulerErrorCode.INVALID_CRON,
    `Cron expression "${parsed.source}" has no firing time within the next ${String(MAX_CRON_SEARCH_DAYS)} days`,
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
  if (!parsed.isDomWildcard && !parsed.isDowWildcard) return true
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

function findMinAdjacentDifference(sortedValues: readonly number[]): number {
  let minDiff = Number.POSITIVE_INFINITY
  for (let idx = 0; idx < sortedValues.length - 1; idx += 1) {
    const diff = (sortedValues[idx + 1] ?? 0) - (sortedValues[idx] ?? 0)
    if (diff < minDiff) minDiff = diff
  }
  return minDiff
}

function computeSpanGapSeconds(
  hourDelta: number,
  minMinute: number,
  maxMinute: number,
  minSecond: number,
  maxSecond: number,
): number {
  return (
    hourDelta * SECONDS_PER_HOUR -
    maxMinute * SECONDS_PER_MINUTE -
    maxSecond +
    minMinute * SECONDS_PER_MINUTE +
    minSecond
  )
}

function computeAnalyticalMinimumCronIntervalMs(parsed: ParsedCronExpression): number {
  const sortedSeconds = [...parsed.seconds].sort((left, right) => left - right)
  const sortedMinutes = [...parsed.minutes].sort((left, right) => left - right)
  const sortedHours = [...parsed.hours].sort((left, right) => left - right)
  const minSecond = sortedSeconds[0]
  const maxSecond = sortedSeconds[sortedSeconds.length - 1]
  const minMinute = sortedMinutes[0]
  const maxMinute = sortedMinutes[sortedMinutes.length - 1]
  const minHour = sortedHours[0]
  const maxHour = sortedHours[sortedHours.length - 1]
  if (
    minSecond === undefined ||
    maxSecond === undefined ||
    minMinute === undefined ||
    maxMinute === undefined ||
    minHour === undefined ||
    maxHour === undefined
  ) {
    return MAX_CRON_SEARCH_MS
  }

  let minGapSeconds = findMinAdjacentDifference(sortedSeconds)
  const minMinuteDiff = findMinAdjacentDifference(sortedMinutes)
  if (Number.isFinite(minMinuteDiff)) {
    minGapSeconds = Math.min(
      minGapSeconds,
      minMinuteDiff * SECONDS_PER_MINUTE - maxSecond + minSecond,
    )
  }
  const minHourDiff = findMinAdjacentDifference(sortedHours)
  if (Number.isFinite(minHourDiff)) {
    minGapSeconds = Math.min(
      minGapSeconds,
      computeSpanGapSeconds(minHourDiff, minMinute, maxMinute, minSecond, maxSecond),
    )
  }
  if (hasConsecutiveMatchingDays(parsed)) {
    const wrapHours = HOURS_PER_DAY - maxHour + minHour
    minGapSeconds = Math.min(
      minGapSeconds,
      computeSpanGapSeconds(wrapHours, minMinute, maxMinute, minSecond, maxSecond),
    )
  }
  return Number.isFinite(minGapSeconds) ? minGapSeconds * MS_PER_SECOND : MAX_CRON_SEARCH_MS
}

/**
 * Compute the deterministic minimum interval in milliseconds between consecutive firings of a
 * 5-field or 6-field Cron expression, combining exact analytical second/minute/hour/midnight-wrap
 * bounds with forward firing samples to eliminate sampling blind spots against spam schedules.
 *
 * @param cronExpr - Raw 5/6-field Cron expression or pre-parsed {@link ParsedCronExpression}.
 * @param referenceMs - Starting UTC epoch millisecond reference.
 * @param timezone - IANA timezone identifier (defaults to `'UTC'`).
 * @param sampleTicks - Maximum consecutive occurrences to inspect (defaults to `24`).
 * @returns Minimum possible gap in milliseconds (up to search window for sparse schedules).
 */
export function computeMinimumCronIntervalMs(
  cronExpr: string | ParsedCronExpression,
  referenceMs: number,
  timezone = 'UTC',
  sampleTicks = DEFAULT_INTERVAL_SAMPLE_TICKS,
): number {
  const parsed = typeof cronExpr === 'string' ? parseCronExpression(cronExpr) : cronExpr
  const minUnitMs = parsed.hasSeconds ? MS_PER_SECOND : MS_PER_MINUTE
  let previousMs = computeNextCronRunAt(parsed, referenceMs, timezone)
  let minIntervalMs = Math.min(MAX_CRON_SEARCH_MS, computeAnalyticalMinimumCronIntervalMs(parsed))
  if (minIntervalMs <= minUnitMs) return minIntervalMs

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
    if (minIntervalMs <= minUnitMs) return minIntervalMs
    previousMs = nextMs
  }
  return minIntervalMs
}
