import type { ControlPlaneLogEntry, ControlPlaneLogLevel } from '@elysia-ai/webui/contracts'

/** Sentinel value representing an unfiltered level or module scope. */
export const CONSOLE_ALL_FILTER_VALUE = 'all'
/** Baseline sequence number used before any log entries arrive or after restoring history. */
export const EMPTY_LOG_SEQ = 0
/** Visual gutter prefix displayed beside inline console payload lines. */
export const INLINE_GUTTER_PREFIX = '│ '

const CONSOLE_PAD_TWO = 2
const CONSOLE_PAD_THREE = 3
const CONSOLE_JSON_INDENT = 2
const MONTH_INDEX_OFFSET = 1
const ZERO_PAD_CHAR = '0'
const SERIALIZED_GUTTER_PREFIX = '  │ '

const INLINE_METADATA_KEYS = ['traceId', 'spanId', 'fiberId', 'sessionId', 'turnId'] as const

/** Visual and semantic metadata associated with a single log severity level. */
export interface ConsoleLevelMeta {
  /** Fixed-width uppercase severity token displayed in the console column. */
  readonly token: string
  /** Localized Chinese severity label shown in tooltips and level dropdown options. */
  readonly chineseLabel: string
  /** Tailwind text color class for the severity token. */
  readonly textClass: string
  /** Optional row background highlight class for elevated severities. */
  readonly rowAccentClass: string
}

/** Display metadata keyed by control-plane log level. */
export const CONSOLE_LEVEL_META: Readonly<Record<ControlPlaneLogLevel, ConsoleLevelMeta>> = {
  trace: {
    token: 'TRACE',
    chineseLabel: '追踪',
    textClass: 'text-[var(--studio-ink-faint)]',
    rowAccentClass: '',
  },
  debug: {
    token: 'DEBUG',
    chineseLabel: '调试',
    textClass: 'text-[var(--studio-ink-muted)]',
    rowAccentClass: '',
  },
  info: {
    token: 'INFO ',
    chineseLabel: '信息',
    textClass: 'text-[var(--studio-selenite)]',
    rowAccentClass: '',
  },
  warn: {
    token: 'WARN ',
    chineseLabel: '警告',
    textClass: 'text-[var(--studio-warn)]',
    rowAccentClass: 'bg-[var(--studio-warn-soft)]',
  },
  error: {
    token: 'ERROR',
    chineseLabel: '错误',
    textClass: 'text-[var(--studio-danger)]',
    rowAccentClass: 'bg-[var(--studio-danger-soft)]',
  },
  fatal: {
    token: 'FATAL',
    chineseLabel: '致命',
    textClass: 'text-[var(--studio-danger)] font-semibold',
    rowAccentClass: 'bg-[var(--studio-danger-soft)]',
  },
}

/** Active level filter value, including the sentinel `'all'` option. */
export type LevelFilterValue = typeof CONSOLE_ALL_FILTER_VALUE | ControlPlaneLogLevel

/** Dropdown options for filtering console logs by severity level. */
export const CONSOLE_LEVEL_FILTER_OPTIONS: readonly {
  readonly value: LevelFilterValue
  readonly label: string
}[] = [
  { value: CONSOLE_ALL_FILTER_VALUE, label: '全部级别' },
  ...(Object.entries(CONSOLE_LEVEL_META) as [ControlPlaneLogLevel, ConsoleLevelMeta][]).map(
    ([value, meta]) => ({
      value,
      label: `${meta.chineseLabel} (${meta.token.trim()})`,
    }),
  ),
]

/** Active client-side filter state applied to the merged console log stream. */
export interface ConsoleLogFilters {
  readonly clearedAtSeq: number
  readonly levelFilter: LevelFilterValue
  readonly scopeFilter: string
  readonly normalizedQuery: string
}

interface ErrorLikeRecord {
  readonly name?: unknown
  readonly message?: unknown
  readonly stack: string
}

function formatPaddedNumber(value: number, width: number): string {
  return String(value).padStart(width, ZERO_PAD_CHAR)
}

function isErrorLikeRecord(value: unknown): value is ErrorLikeRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'stack' in value &&
    typeof (value as { stack?: unknown }).stack === 'string'
  )
}

function formatErrorLikeFieldLines(key: string, errorRecord: ErrorLikeRecord): readonly string[] {
  const headerParts = [
    typeof errorRecord.name === 'string' ? errorRecord.name : '',
    typeof errorRecord.message === 'string' ? errorRecord.message : '',
  ].filter((part) => part.length > 0)
  const stackLines = errorRecord.stack.split('\n')
  return headerParts.length > 0
    ? [`${key}=${headerParts.join(': ')}`, ...stackLines]
    : [`${key}:`, ...stackLines]
}

function formatFieldLines(key: string, value: unknown): readonly string[] {
  if (typeof value === 'string') {
    return value.includes('\n') ? [`${key}:`, ...value.split('\n')] : [`${key}=${value}`]
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return [`${key}=${String(value)}`]
  }
  if (isErrorLikeRecord(value)) {
    return formatErrorLikeFieldLines(key, value)
  }
  const [firstLine = '', ...restLines] = JSON.stringify(value, null, CONSOLE_JSON_INDENT).split(
    '\n',
  )
  return [`${key}=${firstLine}`, ...restLines]
}

function isEntryMatchingQuery(entry: ControlPlaneLogEntry, normalizedQuery: string): boolean {
  const searchableTexts: readonly (string | undefined)[] = [
    entry.message,
    entry.scope,
    entry.plugin,
    ...INLINE_METADATA_KEYS.map((key) => entry[key]),
  ]
  if (searchableTexts.some((candidate) => candidate?.toLowerCase().includes(normalizedQuery))) {
    return true
  }
  if (entry.fields === undefined) return false
  try {
    return JSON.stringify(entry.fields).toLowerCase().includes(normalizedQuery)
  } catch {
    return false
  }
}

/**
 * Resolve the primary display scope for a log entry, preferring its plugin identifier.
 *
 * @param entry - Structured log entry.
 * @returns Plugin name when present, otherwise kernel scope.
 */
export function resolveLogScope(entry: ControlPlaneLogEntry): string {
  return entry.plugin ?? entry.scope
}

/**
 * Format an epoch millisecond timestamp into local `MM-DD HH:mm:ss.SSS` console format
 * so multi-hour or overnight log streams always remain unambiguously dated.
 *
 * @param timestamp - Unix epoch timestamp in milliseconds.
 * @returns Fixed-width local date/time string with millisecond precision.
 */
export function formatConsoleTimestamp(timestamp: number): string {
  const date = new Date(timestamp)
  const month = formatPaddedNumber(date.getMonth() + MONTH_INDEX_OFFSET, CONSOLE_PAD_TWO)
  const day = formatPaddedNumber(date.getDate(), CONSOLE_PAD_TWO)
  const hours = formatPaddedNumber(date.getHours(), CONSOLE_PAD_TWO)
  const minutes = formatPaddedNumber(date.getMinutes(), CONSOLE_PAD_TWO)
  const seconds = formatPaddedNumber(date.getSeconds(), CONSOLE_PAD_TWO)
  const millis = formatPaddedNumber(date.getMilliseconds(), CONSOLE_PAD_THREE)
  return `${month}-${day} ${hours}:${minutes}:${seconds}.${millis}`
}

/**
 * Format tracing metadata and structured extra fields (including multiline stack traces and
 * nested JSON objects) into clean terminal detail lines rendered inline without collapsing.
 *
 * @param entry - Structured log entry.
 * @returns Ordered detail lines without the visual gutter prefix.
 */
export function formatInlineLogPayload(entry: ControlPlaneLogEntry): readonly string[] {
  const detailLines: string[] = []
  const metadataPairs: string[] = []

  for (const key of INLINE_METADATA_KEYS) {
    const value = entry[key]
    if (value !== undefined && value.length > 0) {
      metadataPairs.push(`${key}=${value}`)
    }
  }
  if (metadataPairs.length > 0) {
    detailLines.push(metadataPairs.join(' '))
  }

  if (entry.fields !== undefined) {
    for (const [key, value] of Object.entries(entry.fields)) {
      detailLines.push(...formatFieldLines(key, value))
    }
  }

  return detailLines
}

/**
 * Format a single structured log entry as plain-text terminal output including inline details.
 *
 * @param entry - Structured log entry.
 * @returns Plain-text console representation of the log entry.
 */
export function formatLogEntryAsPlainText(entry: ControlPlaneLogEntry): string {
  const levelToken = CONSOLE_LEVEL_META[entry.level].token
  const scopeLabel = resolveLogScope(entry)
  const header = `${formatConsoleTimestamp(entry.timestamp)} ${levelToken} [${scopeLabel}] ${entry.message}`
  const payloadLines = formatInlineLogPayload(entry)
  if (payloadLines.length === 0) return header
  return `${header}\n${payloadLines.map((line) => `${SERIALIZED_GUTTER_PREFIX}${line}`).join('\n')}`
}

/**
 * Serialize a sequence of log entries into plain-text console output preserving inline details.
 *
 * @param entries - Ordered log entries currently visible in the stream.
 * @returns Newline-delimited plain-text console dump.
 */
export function serializeLogsAsPlainText(entries: readonly ControlPlaneLogEntry[]): string {
  return entries.map(formatLogEntryAsPlainText).join('\n')
}

/**
 * Determine whether a log entry satisfies the active cleared-screen cursor, severity, scope,
 * and search query filters.
 *
 * @param entry - Structured log entry to evaluate.
 * @param filters - Active console filter criteria.
 * @returns `true` when the entry should remain visible in the stream.
 */
export function isMatchingConsoleFilters(
  entry: ControlPlaneLogEntry,
  filters: ConsoleLogFilters,
): boolean {
  if (entry.seq <= filters.clearedAtSeq) return false
  if (filters.levelFilter !== CONSOLE_ALL_FILTER_VALUE && entry.level !== filters.levelFilter) {
    return false
  }
  if (
    filters.scopeFilter !== CONSOLE_ALL_FILTER_VALUE &&
    resolveLogScope(entry) !== filters.scopeFilter
  ) {
    return false
  }
  if (filters.normalizedQuery.length === 0) return true
  return isEntryMatchingQuery(entry, filters.normalizedQuery)
}

/**
 * Merge ring-buffer hydration logs and live WebSocket logs deduplicated by sequence number
 * in ascending order.
 *
 * @param initialItems - Historical log entries fetched via RPC.
 * @param liveLogs - Incremental log entries pushed over WebSocket.
 * @returns Deduplicated log stream ordered by ascending `seq`.
 */
export function mergeConsoleLogs(
  initialItems: readonly ControlPlaneLogEntry[],
  liveLogs: readonly ControlPlaneLogEntry[],
): readonly ControlPlaneLogEntry[] {
  const mergedBySeq = new Map<number, ControlPlaneLogEntry>()
  for (const item of initialItems) mergedBySeq.set(item.seq, item)
  for (const item of liveLogs) mergedBySeq.set(item.seq, item)
  return Array.from(mergedBySeq.values()).sort((left, right) => left.seq - right.seq)
}

/**
 * Collect the sorted set of unique module/plugin scopes present in the stream while preserving
 * any currently selected scope filter.
 *
 * @param entries - Merged console log entries.
 * @param activeScope - Currently active scope filter value.
 * @returns Alphabetically sorted unique scope names.
 */
export function discoverLogScopes(
  entries: readonly ControlPlaneLogEntry[],
  activeScope: string,
): readonly string[] {
  const scopes = new Set<string>()
  if (activeScope !== CONSOLE_ALL_FILTER_VALUE) {
    scopes.add(activeScope)
  }
  for (const entry of entries) {
    scopes.add(resolveLogScope(entry))
  }
  return Array.from(scopes).sort((left, right) => left.localeCompare(right))
}

/**
 * Compute the highest known log sequence number across hydrated items, live items, and the
 * server-reported latest sequence watermark.
 *
 * @param initialItems - Historical log entries fetched via RPC.
 * @param liveLogs - Incremental live log entries.
 * @param reportedLatestSeq - Optional latest sequence watermark from the RPC response.
 * @returns Maximum known log sequence number, or {@link EMPTY_LOG_SEQ} when none exist.
 */
export function computeMaxLogSeq(
  initialItems: readonly ControlPlaneLogEntry[],
  liveLogs: readonly ControlPlaneLogEntry[],
  reportedLatestSeq?: number,
): number {
  let maxSeq = reportedLatestSeq ?? EMPTY_LOG_SEQ
  for (const item of initialItems) {
    if (item.seq > maxSeq) maxSeq = item.seq
  }
  for (const item of liveLogs) {
    if (item.seq > maxSeq) maxSeq = item.seq
  }
  return maxSeq
}

/**
 * Return the sequence number of the final entry in an ascending log stream.
 *
 * @param entries - Ascending log entries.
 * @returns Last entry sequence number, or {@link EMPTY_LOG_SEQ} if the list is empty.
 */
export function getLatestLogSeq(entries: readonly ControlPlaneLogEntry[]): number {
  return entries[entries.length - 1]?.seq ?? EMPTY_LOG_SEQ
}
