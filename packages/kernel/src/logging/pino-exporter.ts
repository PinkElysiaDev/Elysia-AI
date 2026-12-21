import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'
import { type Logger as PinoLogger, type LoggerOptions as PinoLoggerOptions, pino } from 'pino'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../errors.ts'
import { createOtelBridge, type OtelBridge } from './otel-bridge.ts'
import { KEY_REDACTED_MARKER, PINO_REDACT_PATHS } from './redactor.ts'
import {
  LOG_LEVEL_VALUES,
  type LogContext,
  type LogDestinationStream,
  type LogEntry,
  LogLevel,
  type LogRingBuffer,
  type SecretRedactor,
  type StructuredLogger,
} from './types.ts'

/** Cordis `LoggerLevel.DEBUG` numeric threshold so all native Cordis levels reach our bridge. */
const CORDIS_FORWARD_ALL_LEVEL = 3

/** Default minimum log level applied when callers omit `level`. */
const DEFAULT_LOG_LEVEL: LogLevel = LogLevel.INFO

/** Maximum character length retained per formatted log message before truncation. */
const MAX_FORMATTED_MESSAGE_LENGTH = 10_240

/** Ellipsis appended when a log message exceeds {@link MAX_FORMATTED_MESSAGE_LENGTH}. */
const TRUNCATION_SUFFIX = '...'

/** Printf-style placeholders supported for Cordis-compatible log calls. */
const PRINTF_SPECIFIER_PATTERN = /%([sdifoO%])/g

/** Default relative directory under `rootDir` for daily NDJSON log files. */
const DEFAULT_LOG_FILE_DIR = 'data/logs'

/** Prefix and extension used for daily NDJSON log filenames (`elysia-YYYY-MM-DD.ndjson`). */
const LOG_FILE_PREFIX = 'elysia-'
const LOG_FILE_EXTENSION = '.ndjson'
const LOG_FILE_NAME_PATTERN = /^elysia-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.ndjson$/
const BYTES_PER_MEBIBYTE = 1_048_576
const DEFAULT_MAX_LOG_FILE_SIZE_MB = 50
const DEFAULT_MAX_LOG_DAYS = 14
const MS_PER_DAY = 86_400_000
const ISO_DATE_PREFIX_LENGTH = 10
const FILE_APPEND_FLAG = 'a'
const UTF8_ENCODING = 'utf8'
const PARENT_TRAVERSAL_SEGMENT = '..'
const NULL_BYTE_CHAR = '\0'
const PATH_SEGMENT_SPLIT_PATTERN = /[\\/]/
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:/
const HTTP_STATUS_BAD_REQUEST = 400
const NEWLINE_CHAR = '\n'
const DEFAULT_PRETTY_LEVEL_LABEL = 'INFO'
const TIMESTAMP_TWO_DIGIT_WIDTH = 2
const TIMESTAMP_MS_DIGIT_WIDTH = 3
const MONTH_DISPLAY_OFFSET = 1
const TIMESTAMP_PAD_CHAR = '0'

/** Human-readable severity labels mapped from Pino numeric log levels. */
const PINO_NUMERIC_LEVEL_LABELS: Readonly<Record<number, string>> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
}

/** Standard Pino envelope keys formatted into the pretty log header rather than trailing JSON. */
const PRETTY_HEADER_KEYS = new Set(['level', 'time', 'scope', 'msg', 'seq'])

/** Ordered correlation keys copied between {@link LogEntry} and Pino payloads. */
const TOP_LEVEL_CONTEXT_KEY_LIST = [
  'fiberId',
  'plugin',
  'traceId',
  'spanId',
  'sessionId',
  'turnId',
] as const

type TopLevelContextKey = (typeof TOP_LEVEL_CONTEXT_KEY_LIST)[number]

/** Structural correlation keys elevated to top-level properties on {@link LogEntry}. */
const TOP_LEVEL_CONTEXT_KEYS = new Set<string>(TOP_LEVEL_CONTEXT_KEY_LIST)

/**
 * Minimal Cordis fiber attribution shape read from `WeakRef` without importing `'cordis'`.
 */
export interface FiberAttribution {
  /** Unique numeric fiber identifier, or `null` when disposed. */
  readonly uid: number | null
  /** Resolved plugin or fiber display name. */
  readonly name: string
}

/**
 * Structural subset of Cordis `LoggerService` message payloads forwarded to exporters.
 */
export interface CordisLogMessage {
  /** Monotonic Cordis logger message number. */
  readonly sn: number
  /** Timestamp in epoch milliseconds. */
  readonly ts: number
  /** Scoped logger name. */
  readonly name: string
  /** Native Cordis severity label (`error` | `warn` | `info` | `debug`). */
  readonly type: 'error' | 'warn' | 'info' | 'debug'
  /** Cordis numeric level ordinal. */
  readonly level: number
  /** Raw arguments passed to the logger method. */
  readonly args: readonly unknown[]
  /** Optional weak reference to the originating Cordis Fiber. */
  readonly fiber?: WeakRef<FiberAttribution>
}

/**
 * Structural Cordis exporter interface accepted by `ctx.logger.exporter(...)`.
 */
export interface CordisLogExporter {
  /** Per-scope Cordis numeric level thresholds (`default: 3` forwards all native levels). */
  readonly levels: Readonly<Record<string, number>>
  /** Receive and route a single Cordis log message. */
  export(message: CordisLogMessage): void
}

/**
 * Configuration enabling, retargeting, or disabling daily NDJSON log file output.
 */
export interface LogFileSinkOptions {
  /** Workspace or deployment root directory bounding relative log directory paths. */
  readonly rootDir: string
  /** Whether daily NDJSON log files should be written (`true` to enable, `false` to disable). */
  readonly enabled: boolean
  /** Optional relative directory inside `rootDir` (defaults to `'data/logs'`). */
  readonly dir?: string
  /** Maximum file size in MiB before rolling to `elysia-YYYY-MM-DD.<seq>.ndjson` (defaults to `50`). */
  readonly maxFileSizeMb?: number
  /** Maximum retention window in UTC days before pruning older daily log files (defaults to `14`). */
  readonly maxDays?: number
  /** Optional exact byte limit override for deterministic rotation tests. */
  readonly maxFileBytes?: number
}

/**
 * Construction options for {@link PinoLogBridge}.
 */
export interface PinoLogBridgeOptions {
  /** Initial minimum output level (defaults to `info`). */
  readonly level?: LogLevel
  /** Two-layer secret redactor applied before writing to ring buffer and Pino. */
  readonly redactor: SecretRedactor
  /** In-memory circular buffer populated alongside Pino output. */
  readonly ringBuffer: LogRingBuffer
  /** Optional OpenTelemetry bridge providing active `traceId` / `spanId` correlation. */
  readonly otelBridge?: OtelBridge
  /** Optional writable destination stream for Pino NDJSON output. */
  readonly destination?: LogDestinationStream
  /** Whether human-readable development formatting is enabled on the primary output stream. */
  readonly prettyLogs?: boolean
  /** Optional initial daily NDJSON log file sink configuration (`runtime.log.file`). */
  readonly fileSink?: LogFileSinkOptions
  /** Optional clock supplier used to derive UTC `YYYY-MM-DD` daily log filenames. */
  readonly now?: () => Date
  /** Optional callback notified when the underlying Pino or file sink throws during export. */
  readonly onExportError?: (error: unknown) => void
}

/**
 * Normalized structured log emission input accepted by {@link PinoLogBridge.emit}.
 */
export interface StructuredLogInput {
  /** Target six-level severity. */
  readonly level: LogLevel
  /** Logical module or plugin scope name. */
  readonly scope: string
  /** Raw logger invocation arguments. */
  readonly args: readonly unknown[]
  /** Optional timestamp override in epoch milliseconds. */
  readonly timestamp?: number
  /** Optional weak reference to the originating Cordis Fiber. */
  readonly fiberRef?: WeakRef<FiberAttribution>
  /** Optional fixed child-logger bindings merged into the record. */
  readonly bindings?: LogContext & Readonly<Record<string, unknown>>
}

interface ParsedLogArguments {
  readonly message: string
  readonly rawFields?: Readonly<Record<string, unknown>>
}

function isPlainFieldObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function stringifyLooseArg(value: unknown, redactor: SecretRedactor): string {
  if (typeof value === 'string') return redactor.redactString(value)
  if (typeof value === 'bigint') return `${value.toString()}n`
  if (value instanceof Error) return redactor.redactString(value.message)
  if (typeof value === 'object' && value !== null) {
    const sanitized = redactor.redactValue(value)
    return typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized)
  }
  return String(value)
}

function formatPrintf(
  template: string,
  rawValues: readonly unknown[],
  redactor: SecretRedactor,
): {
  readonly formatted: string
  readonly remaining: readonly unknown[]
} {
  let cursor = 0
  const formatted = template.replace(PRINTF_SPECIFIER_PATTERN, (token, specifier: string) => {
    if (token === '%%') return '%'
    if (cursor >= rawValues.length) return token
    const arg = rawValues[cursor]
    cursor += 1
    if (specifier === 'd' || specifier === 'i') return String(Math.trunc(Number(arg)))
    if (specifier === 'f') return String(Number(arg))
    return stringifyLooseArg(arg, redactor)
  })
  return { formatted, remaining: rawValues.slice(cursor) }
}

function appendTrailingArgs(
  initialMessage: string,
  remaining: readonly unknown[],
  redactor: SecretRedactor,
  baseFields?: Readonly<Record<string, unknown>>,
): ParsedLogArguments {
  const fields: Record<string, unknown> = baseFields ? { ...baseFields } : {}
  const trailingParts: string[] = []
  for (const item of remaining) {
    if (item instanceof Error && fields.err === undefined) {
      fields.err = item
      continue
    }
    trailingParts.push(stringifyLooseArg(item, redactor))
  }
  const message =
    trailingParts.length === 0
      ? initialMessage
      : initialMessage.length > 0
        ? `${initialMessage} ${trailingParts.join(' ')}`
        : trailingParts.join(' ')
  return Object.keys(fields).length > 0 ? { message, rawFields: fields } : { message }
}

function parseLogArguments(args: readonly unknown[], redactor: SecretRedactor): ParsedLogArguments {
  if (args.length === 0) return { message: '' }

  const [first, second, ...rest] = args
  if (first instanceof Error) {
    if (typeof second === 'string') {
      const formatted = formatPrintf(second, rest, redactor)
      return appendTrailingArgs(formatted.formatted, formatted.remaining, redactor, { err: first })
    }
    return appendTrailingArgs(first.message, args.slice(1), redactor, { err: first })
  }

  if (isPlainFieldObject(first)) {
    if (typeof second === 'string') {
      const formatted = formatPrintf(second, rest, redactor)
      return appendTrailingArgs(formatted.formatted, formatted.remaining, redactor, first)
    }
    if (second instanceof Error) {
      return appendTrailingArgs(second.message, rest, redactor, { ...first, err: second })
    }
    return appendTrailingArgs('', args.slice(1), redactor, first)
  }

  if (typeof first === 'string') {
    const formatted = formatPrintf(first, args.slice(1), redactor)
    return appendTrailingArgs(formatted.formatted, formatted.remaining, redactor)
  }

  return appendTrailingArgs(stringifyLooseArg(first, redactor), args.slice(1), redactor)
}

function truncateMessage(message: string): string {
  if (message.length <= MAX_FORMATTED_MESSAGE_LENGTH) return message
  return `${message.slice(0, MAX_FORMATTED_MESSAGE_LENGTH)}${TRUNCATION_SUFFIX}`
}

function readOptionalString(
  source: Readonly<Record<string, unknown>>,
  key: string,
  redactor: SecretRedactor,
): string | undefined {
  const raw = source[key]
  return typeof raw === 'string' && raw.length > 0 ? redactor.redactString(raw) : undefined
}

function assignDefinedContextFields(
  target: Record<string, unknown>,
  source: Partial<Record<TopLevelContextKey, string | undefined>>,
): void {
  for (const key of TOP_LEVEL_CONTEXT_KEY_LIST) {
    const value = source[key]
    if (value !== undefined) {
      target[key] = value
    }
  }
}

function formatUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, ISO_DATE_PREFIX_LENGTH)
}

function createInvalidLogDirError(dir: string, message: string): ElysiaError {
  return new ElysiaError({
    code: KernelErrorCode.RECONCILE_FAILED,
    domain: ErrorDomain.KERNEL,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { dir },
  })
}

function resolveSafeLogDirectory(rootDir: string, configuredDir?: string): string {
  const rawDir =
    configuredDir !== undefined && configuredDir.trim().length > 0
      ? configuredDir.trim()
      : DEFAULT_LOG_FILE_DIR
  const resolvedRoot = path.resolve(rootDir)
  const resolvedDir = path.resolve(resolvedRoot, rawDir)
  const relative = path.relative(resolvedRoot, resolvedDir)
  const isUnsafePath =
    rawDir.includes(NULL_BYTE_CHAR) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(rawDir) ||
    path.isAbsolute(rawDir) ||
    path.win32.isAbsolute(rawDir) ||
    rawDir.split(PATH_SEGMENT_SPLIT_PATTERN).includes(PARENT_TRAVERSAL_SEGMENT) ||
    relative === PARENT_TRAVERSAL_SEGMENT ||
    relative.startsWith(`${PARENT_TRAVERSAL_SEGMENT}${path.sep}`) ||
    path.isAbsolute(relative)

  if (isUnsafePath) {
    throw createInvalidLogDirError(
      rawDir,
      `Log file directory "${rawDir}" must stay within workspace root "${resolvedRoot}"`,
    )
  }
  return resolvedDir
}

function collectPrettyExtraFields(
  record: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {}
  let hasExtra = false
  for (const [key, value] of Object.entries(record)) {
    if (PRETTY_HEADER_KEYS.has(key) || value === undefined) continue
    extra[key] = value
    hasExtra = true
  }
  return hasExtra ? extra : undefined
}

function padDigits(value: number, width: number = TIMESTAMP_TWO_DIGIT_WIDTH): string {
  return String(value).padStart(width, TIMESTAMP_PAD_CHAR)
}

function formatLocalTimestamp(epochMs: number): string {
  const date = new Date(epochMs)
  const datePart = `${String(date.getFullYear())}-${padDigits(date.getMonth() + MONTH_DISPLAY_OFFSET)}-${padDigits(date.getDate())}`
  const timePart = `${padDigits(date.getHours())}:${padDigits(date.getMinutes())}:${padDigits(date.getSeconds())}.${padDigits(date.getMilliseconds(), TIMESTAMP_MS_DIGIT_WIDTH)}`
  return `${datePart} ${timePart}`
}

function formatPrettyLogLine(ndjsonChunk: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(ndjsonChunk)
  } catch {
    return ndjsonChunk
  }
  if (!isPlainFieldObject(parsed)) return ndjsonChunk

  const timestamp = formatLocalTimestamp(typeof parsed.time === 'number' ? parsed.time : Date.now())
  const levelLabel =
    typeof parsed.level === 'number'
      ? (PINO_NUMERIC_LEVEL_LABELS[parsed.level] ?? String(parsed.level))
      : DEFAULT_PRETTY_LEVEL_LABEL
  const scopeTag =
    typeof parsed.scope === 'string' && parsed.scope.length > 0 ? `[${parsed.scope}]` : ''
  const message = typeof parsed.msg === 'string' ? parsed.msg : ''
  const extra = collectPrettyExtraFields(parsed)
  const parts = [timestamp, levelLabel, scopeTag, message].filter((part) => part.length > 0)
  if (extra !== undefined) {
    parts.push(JSON.stringify(extra))
  }
  return `${parts.join(' ')}${NEWLINE_CHAR}`
}

function parseUtcDateKeyEpochMs(dateKey: string): number | null {
  const epochMs = Date.parse(`${dateKey}T00:00:00.000Z`)
  return Number.isFinite(epochMs) ? epochMs : null
}

function buildDailyLogFileName(dateKey: string, seq: number): string {
  return seq === 0
    ? `${LOG_FILE_PREFIX}${dateKey}${LOG_FILE_EXTENSION}`
    : `${LOG_FILE_PREFIX}${dateKey}.${String(seq)}${LOG_FILE_EXTENSION}`
}

function resolveMaxLogFileBytes(options: LogFileSinkOptions): number {
  if (
    options.maxFileBytes !== undefined &&
    Number.isFinite(options.maxFileBytes) &&
    options.maxFileBytes >= 1
  ) {
    return Math.trunc(options.maxFileBytes)
  }
  const sizeMb =
    options.maxFileSizeMb !== undefined &&
    Number.isFinite(options.maxFileSizeMb) &&
    options.maxFileSizeMb >= 1
      ? Math.trunc(options.maxFileSizeMb)
      : DEFAULT_MAX_LOG_FILE_SIZE_MB
  return sizeMb * BYTES_PER_MEBIBYTE
}

function resolveMaxLogDays(options: LogFileSinkOptions): number {
  return options.maxDays !== undefined && Number.isFinite(options.maxDays) && options.maxDays >= 1
    ? Math.trunc(options.maxDays)
    : DEFAULT_MAX_LOG_DAYS
}

function pruneExpiredDailyLogFiles(
  targetDir: string,
  currentDateKey: string,
  maxDays: number,
): void {
  const currentDayMs = parseUtcDateKeyEpochMs(currentDateKey)
  if (currentDayMs === null) return
  const cutoffMs = currentDayMs - (maxDays - 1) * MS_PER_DAY

  let entries: string[]
  try {
    entries = readdirSync(targetDir)
  } catch {
    return
  }

  for (const name of entries) {
    const match = LOG_FILE_NAME_PATTERN.exec(name)
    const fileDateKey = match?.[1]
    if (fileDateKey === undefined) continue
    const fileDayMs = parseUtcDateKeyEpochMs(fileDateKey)
    if (fileDayMs === null || fileDayMs >= cutoffMs) continue
    try {
      unlinkSync(path.join(targetDir, name))
    } catch {
      // File may already have been pruned or locked concurrently.
    }
  }
}

function findHighestDailySequence(targetDir: string, dateKey: string): number {
  let highestSeq = 0
  try {
    for (const name of readdirSync(targetDir)) {
      const match = LOG_FILE_NAME_PATTERN.exec(name)
      if (match?.[1] !== dateKey) continue
      const seq = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0
      if (Number.isSafeInteger(seq) && seq > highestSeq) {
        highestSeq = seq
      }
    }
  } catch {
    return 0
  }
  return highestSeq
}

const DEFAULT_FILE_SINK_BREAKER_COOLDOWN_MS = 60_000

function openAndStatAppendFd(filePath: string): {
  readonly fd: number
  readonly size: number
} {
  const openedFd = openSync(filePath, FILE_APPEND_FLAG)
  try {
    return { fd: openedFd, size: fstatSync(openedFd).size }
  } catch (error: unknown) {
    try {
      closeSync(openedFd)
    } catch {
      // Preserve original fstat error after closing descriptor.
    }
    throw error
  }
}

class DailyNdjsonFileSink {
  readonly #now: () => Date
  #dir: string | null = null
  #fd: number | null = null
  #activeDateKey: string | null = null
  #activeSeq = 0
  #currentFileBytes = 0
  #maxFileBytes = DEFAULT_MAX_LOG_FILE_SIZE_MB * BYTES_PER_MEBIBYTE
  #maxDays = DEFAULT_MAX_LOG_DAYS
  #isTripped = false
  #trippedAtMs: number | null = null
  #droppedCount = 0
  #breakerCooldownMs = DEFAULT_FILE_SINK_BREAKER_COOLDOWN_MS
  #activeFilePath: string | undefined = undefined

  constructor(now: () => Date) {
    this.#now = now
  }

  isConfigured(): boolean {
    return this.#dir !== null
  }

  isEnabled(): boolean {
    return this.#dir !== null && !this.#isTripped
  }

  isCircuitTripped(): boolean {
    return this.#isTripped
  }

  getDroppedCount(): number {
    return this.#droppedCount
  }

  tripCircuitBreaker(): void {
    this.#isTripped = true
    this.#trippedAtMs = this.#now().getTime()
    this.#droppedCount += 1
    this.#closeHandle()
  }

  getActiveFilePath(): string | undefined {
    return this.#activeFilePath
  }

  configure(options: LogFileSinkOptions | null): void {
    this.#isTripped = false
    this.#trippedAtMs = null
    this.#droppedCount = 0
    if (options === null || !options.enabled) {
      this.#dir = null
      this.#closeHandle()
      return
    }

    const resolvedDir = resolveSafeLogDirectory(options.rootDir, options.dir)
    mkdirSync(resolvedDir, { recursive: true })
    this.#maxFileBytes = resolveMaxLogFileBytes(options)
    this.#maxDays = resolveMaxLogDays(options)
    if (this.#dir !== resolvedDir) {
      this.#closeHandle()
      this.#dir = resolvedDir
    }
  }

  write(chunk: string): void {
    if (this.#dir === null) return
    const nowDate = this.#now()
    if (this.#isTripped) {
      const elapsedMs = nowDate.getTime() - (this.#trippedAtMs ?? 0)
      if (elapsedMs < this.#breakerCooldownMs) {
        this.#droppedCount += 1
        return
      }
    }
    const dateKey = formatUtcDateKey(nowDate)
    const chunkBytes = Buffer.byteLength(chunk, UTF8_ENCODING)
    const fd = this.#ensureWritableHandle(this.#dir, dateKey, chunkBytes)
    writeSync(fd, chunk, null, UTF8_ENCODING)
    this.#currentFileBytes += chunkBytes
    if (this.#isTripped) {
      this.#isTripped = false
      this.#trippedAtMs = null
    }
  }

  dispose(): void {
    this.#dir = null
    this.#closeHandle()
  }

  #ensureWritableHandle(targetDir: string, dateKey: string, nextChunkBytes: number): number {
    if (this.#fd === null || this.#activeDateKey !== dateKey) {
      pruneExpiredDailyLogFiles(targetDir, dateKey, this.#maxDays)
      const initialSeq = findHighestDailySequence(targetDir, dateKey)
      return this.#openSequenceFile(targetDir, dateKey, initialSeq, nextChunkBytes)
    }
    if (
      this.#currentFileBytes > 0 &&
      this.#currentFileBytes + nextChunkBytes > this.#maxFileBytes
    ) {
      return this.#openSequenceFile(targetDir, dateKey, this.#activeSeq + 1, 0)
    }
    return this.#fd
  }

  #openSequenceFile(
    targetDir: string,
    dateKey: string,
    initialSeq: number,
    nextChunkBytes: number,
  ): number {
    this.#closeHandle()
    let seq = initialSeq
    let filePath = path.join(targetDir, buildDailyLogFileName(dateKey, seq))
    let opened = openAndStatAppendFd(filePath)

    if (opened.size > 0 && opened.size + nextChunkBytes > this.#maxFileBytes) {
      try {
        closeSync(opened.fd)
      } catch {
        // Ignore close error before advancing sequence.
      }
      seq += 1
      filePath = path.join(targetDir, buildDailyLogFileName(dateKey, seq))
      opened = openAndStatAppendFd(filePath)
    }

    this.#fd = opened.fd
    this.#activeDateKey = dateKey
    this.#activeSeq = seq
    this.#currentFileBytes = opened.size
    this.#activeFilePath = filePath
    return opened.fd
  }

  #closeHandle(): void {
    if (this.#fd === null) return
    const fdToClose = this.#fd
    this.#fd = null
    this.#activeDateKey = null
    this.#activeSeq = 0
    this.#currentFileBytes = 0
    this.#activeFilePath = undefined
    try {
      closeSync(fdToClose)
    } catch {
      // Ignore already-closed descriptor during teardown or breaker trip.
    }
  }
}

function createMultiplexDestination(
  primary: LogDestinationStream | undefined,
  fileSink: DailyNdjsonFileSink,
  isPrettyEnabled: () => boolean,
  onFileSinkError: ((error: unknown) => void) | undefined,
): LogDestinationStream {
  return {
    write(chunk: string): void {
      if (fileSink.isConfigured()) {
        try {
          fileSink.write(chunk)
        } catch (error: unknown) {
          fileSink.tripCircuitBreaker()
          onFileSinkError?.(error)
        }
      }
      const primaryChunk = isPrettyEnabled() ? formatPrettyLogLine(chunk) : chunk
      if (primary !== undefined) {
        primary.write(primaryChunk)
        return
      }
      process.stdout.write(primaryChunk)
    },
    flush(callback?: (error?: Error) => void): void {
      if (primary?.flush !== undefined) {
        primary.flush(callback)
        return
      }
      callback?.()
    },
  }
}

function createPinoInstance(level: LogLevel, destination: LogDestinationStream): PinoLogger {
  const pinoOptions: PinoLoggerOptions = {
    level,
    base: null,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: KEY_REDACTED_MARKER,
    },
  }
  return pino(pinoOptions, destination)
}

/**
 * Dual-sink structured log bridge connecting Cordis `ctx.logger` to Pino NDJSON
 * output, optional daily NDJSON log files, and the database-free {@link LogRingBuffer}
 * through {@link SecretRedactor}.
 */
export class PinoLogBridge {
  readonly #redactor: SecretRedactor
  readonly #ringBuffer: LogRingBuffer
  readonly #otelBridge: OtelBridge
  readonly #fileSink: DailyNdjsonFileSink
  readonly #pino: PinoLogger
  readonly #onExportError: ((error: unknown) => void) | undefined
  #level: LogLevel
  #isPrettyLogs: boolean
  #isShuttingDown: (() => boolean) | undefined

  /**
   * Construct a {@link PinoLogBridge} backed by Pino, an optional daily NDJSON file sink,
   * and a circular ring buffer.
   *
   * @param options - Redactor, ring buffer, level, and optional sink configuration.
   */
  constructor(options: PinoLogBridgeOptions) {
    this.#level = options.level ?? DEFAULT_LOG_LEVEL
    this.#isPrettyLogs = options.prettyLogs ?? false
    this.#redactor = options.redactor
    this.#ringBuffer = options.ringBuffer
    this.#otelBridge = options.otelBridge ?? createOtelBridge()
    this.#onExportError = options.onExportError
    this.#fileSink = new DailyNdjsonFileSink(options.now ?? (() => new Date()))
    if (options.fileSink !== undefined) {
      this.#fileSink.configure(options.fileSink)
    }
    const destination = createMultiplexDestination(
      options.destination,
      this.#fileSink,
      () => this.#isPrettyLogs,
      this.#onExportError,
    )
    this.#pino = createPinoInstance(this.#level, destination)
  }

  /**
   * Return the active minimum {@link LogLevel} threshold.
   *
   * @returns Currently configured minimum log level.
   */
  getLevel(): LogLevel {
    return this.#level
  }

  /**
   * Update the active minimum {@link LogLevel} dynamically (L0 hot reload).
   *
   * @param nextLevel - New minimum severity level.
   */
  setLevel(nextLevel: LogLevel): void {
    this.#level = nextLevel
    this.#pino.level = nextLevel
  }

  /**
   * Return whether human-readable formatting is active on the primary output stream.
   *
   * @returns `true` when pretty formatting is enabled.
   */
  isPrettyLogs(): boolean {
    return this.#isPrettyLogs
  }

  /**
   * Enable or disable human-readable formatting on the primary output stream while
   * keeping daily NDJSON log files strictly machine-readable.
   *
   * @param isEnabled - Whether to format primary output lines for development terminals.
   */
  setPrettyLogs(isEnabled: boolean): void {
    this.#isPrettyLogs = isEnabled
  }

  /**
   * Hot-configure the optional daily NDJSON log file sink (`runtime.log.file`, L1 reload).
   *
   * Enabling validates `dir` against path traversal inside `rootDir` and creates the directory;
   * disabling or changing directories synchronously closes any active file handle.
   *
   * @param options - Target file sink settings, or `null` to disable file output.
   * @throws {ElysiaError} When `options.dir` attempts absolute-path or `..` traversal outside `rootDir`.
   */
  configureFileSink(options: LogFileSinkOptions | null): void {
    this.#fileSink.configure(options)
  }

  /**
   * Return whether daily NDJSON log file persistence is currently enabled.
   *
   * @returns `true` when file output is active.
   */
  isFileSinkEnabled(): boolean {
    return this.#fileSink.isEnabled()
  }

  /**
   * Return whether the daily NDJSON file sink circuit breaker has tripped due to a write error.
   */
  isFileSinkCircuitTripped(): boolean {
    return this.#fileSink.isCircuitTripped()
  }

  /**
   * Return the count of log records dropped while the file sink circuit breaker was tripped.
   */
  getFileSinkDroppedCount(): number {
    return this.#fileSink.getDroppedCount()
  }

  /**
   * Return the currently open daily NDJSON log file path, if a record has been written.
   *
   * @returns Active NDJSON file path, or `undefined` when no file handle is open.
   */
  getActiveLogFilePath(): string | undefined {
    return this.#fileSink.getActiveFilePath()
  }

  /**
   * Bind a kernel shutdown predicate so {@link flush} automatically closes open log file
   * handles during graceful shutdown to prevent lingering Windows file locks.
   *
   * @param isShuttingDown - Predicate returning `true` once kernel shutdown has started.
   */
  bindShutdownCheck(isShuttingDown: () => boolean): void {
    this.#isShuttingDown = isShuttingDown
  }

  /**
   * Create a Cordis-compatible exporter forwarding native `error`/`warn`/`info`/`debug`
   * log records through this bridge's redaction and dual-sink pipeline.
   *
   * @returns {@link CordisLogExporter} ready for `ctx.logger.exporter(...)`.
   */
  createCordisExporter(): CordisLogExporter {
    return {
      levels: { default: CORDIS_FORWARD_ALL_LEVEL },
      export: (message: CordisLogMessage): void => {
        this.emit({
          level: message.type,
          scope: message.name,
          args: message.args,
          timestamp: message.ts,
          fiberRef: message.fiber,
        })
      },
    }
  }

  /**
   * Emit a single structured log record through level filtering, secret redaction,
   * ring-buffer recording, and Pino export.
   *
   * @param input - Structured log emission parameters.
   * @returns Pushed {@link LogEntry}, or `undefined` when suppressed by the active log level.
   */
  emit(input: StructuredLogInput): LogEntry | undefined {
    if (LOG_LEVEL_VALUES[input.level] < LOG_LEVEL_VALUES[this.#level]) {
      return undefined
    }

    const entryDraft = this.#buildRedactedEntry(input)
    const entry = this.#ringBuffer.push(entryDraft)
    this.#writeToPino(entry)
    return entry
  }

  /**
   * Create a 6-level {@link StructuredLogger} bound to a scope, optional Cordis Fiber,
   * and optional fixed correlation fields.
   *
   * @param scope - Logical logger scope name.
   * @param fiberRef - Optional weak reference to the owning Cordis Fiber.
   * @param baseBindings - Optional fixed context fields attached to every emitted record.
   * @returns Scoped {@link StructuredLogger} with `.trace()`, `.fatal()`, and `.child()`.
   */
  createScopedLogger(
    scope: string,
    fiberRef?: WeakRef<FiberAttribution>,
    baseBindings?: LogContext & Readonly<Record<string, unknown>>,
  ): StructuredLogger {
    const emitLevel =
      (level: LogLevel) =>
      (...args: readonly unknown[]): void => {
        this.emit({ level, scope, args, fiberRef, bindings: baseBindings })
      }

    return Object.freeze({
      scope,
      trace: emitLevel(LogLevel.TRACE),
      debug: emitLevel(LogLevel.DEBUG),
      info: emitLevel(LogLevel.INFO),
      warn: emitLevel(LogLevel.WARN),
      error: emitLevel(LogLevel.ERROR),
      fatal: emitLevel(LogLevel.FATAL),
      child: (extraBindings: LogContext & Readonly<Record<string, unknown>>): StructuredLogger => {
        const mergedBindings = baseBindings
          ? { ...baseBindings, ...extraBindings }
          : { ...extraBindings }
        return this.createScopedLogger(scope, fiberRef, mergedBindings)
      },
    })
  }

  /**
   * Flush buffered Pino output and OpenTelemetry telemetry spans.
   *
   * When invoked during kernel shutdown, also closes any open daily NDJSON file handle
   * so Windows file locks are fully released before process exit or cleanup.
   */
  async flush(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#pino.flush(() => resolve())
    })
    if (this.#isShuttingDown?.()) {
      this.#fileSink.dispose()
    }
    await this.#otelBridge.flush()
  }

  /**
   * Flush all buffered output and permanently close any open daily NDJSON log file handle.
   */
  async dispose(): Promise<void> {
    await this.flush()
    this.#fileSink.dispose()
  }

  #buildRedactedEntry(input: StructuredLogInput): Omit<LogEntry, 'seq'> {
    const parsed = parseLogArguments(input.args, this.#redactor)
    const fiber = input.fiberRef?.deref()
    const activeSpan = this.#otelBridge.getActiveSpanContext()
    const mergedRaw: Record<string, unknown> = {
      ...(input.bindings ?? {}),
      ...(parsed.rawFields ?? {}),
    }

    const fiberId =
      readOptionalString(mergedRaw, 'fiberId', this.#redactor) ??
      (fiber !== undefined && fiber.uid !== null ? String(fiber.uid) : undefined)
    const plugin =
      readOptionalString(mergedRaw, 'plugin', this.#redactor) ??
      (fiber !== undefined ? this.#redactor.redactString(fiber.name) : undefined)
    const traceId = readOptionalString(mergedRaw, 'traceId', this.#redactor) ?? activeSpan?.traceId
    const spanId = readOptionalString(mergedRaw, 'spanId', this.#redactor) ?? activeSpan?.spanId
    const sessionId = readOptionalString(mergedRaw, 'sessionId', this.#redactor)
    const turnId = readOptionalString(mergedRaw, 'turnId', this.#redactor)

    const redactedFields = this.#extractExtraFields(mergedRaw)
    const message = truncateMessage(this.#redactor.redactString(parsed.message))

    const entry: Record<string, unknown> = {
      timestamp: input.timestamp ?? Date.now(),
      level: input.level,
      scope: this.#redactor.redactString(input.scope),
      message,
    }
    assignDefinedContextFields(entry, {
      fiberId,
      plugin,
      traceId,
      spanId,
      sessionId,
      turnId,
    })
    if (redactedFields !== undefined) {
      entry.fields = redactedFields
    }
    return entry as unknown as Omit<LogEntry, 'seq'>
  }

  #extractExtraFields(
    mergedRaw: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>> | undefined {
    const extraRaw: Record<string, unknown> = {}
    let hasExtra = false
    for (const [key, value] of Object.entries(mergedRaw)) {
      if (TOP_LEVEL_CONTEXT_KEYS.has(key) || value === undefined) continue
      extraRaw[key] = value
      hasExtra = true
    }
    if (!hasExtra) return undefined
    const redacted = this.#redactor.redactValue(extraRaw) as Record<string, unknown>
    return Object.freeze(redacted)
  }

  #writeToPino(entry: LogEntry): void {
    const payload: Record<string, unknown> = {
      ...(entry.fields ?? {}),
      seq: entry.seq,
      scope: entry.scope,
    }
    assignDefinedContextFields(payload, entry)

    try {
      this.#pino[entry.level](payload, entry.message)
    } catch (error) {
      // Degrade gracefully to ring buffer + stderr instead of crashing the main loop on sink errors.
      this.#onExportError?.(error)
    }
  }
}

/**
 * Create a {@link PinoLogBridge} connecting Cordis logging to Pino and {@link LogRingBuffer}.
 *
 * @param options - Bridge configuration including redactor and ring buffer.
 * @returns Configured {@link PinoLogBridge}.
 */
export function createPinoLogBridge(options: PinoLogBridgeOptions): PinoLogBridge {
  return new PinoLogBridge(options)
}
