/**
 * Six-level structured logging vocabulary shared across `@elysia-ai/kernel` and
 * all upper layers (`trace` through `fatal`), aligned with Pino numeric levels.
 */
export const LogLevel = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  FATAL: 'fatal',
} as const

/** Union of all valid {@link LogLevel} names. */
export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel]

/**
 * Pino-aligned numeric severity table for {@link LogLevel} comparisons.
 */
export const LOG_LEVEL_VALUES: Readonly<Record<LogLevel, number>> = {
  [LogLevel.TRACE]: 10,
  [LogLevel.DEBUG]: 20,
  [LogLevel.INFO]: 30,
  [LogLevel.WARN]: 40,
  [LogLevel.ERROR]: 50,
  [LogLevel.FATAL]: 60,
}

/**
 * Structured correlation metadata attached to child loggers and log records.
 */
export interface LogContext {
  /** Cordis Fiber identifier attributed automatically by `ctx.logger`. */
  readonly fiberId?: string
  /** Plugin or module name attributed automatically by `ctx.logger('scope')`. */
  readonly plugin?: string
  /** End-to-end distributed trace identifier. */
  readonly traceId?: string
  /** Active OpenTelemetry span identifier when tracing is enabled. */
  readonly spanId?: string
  /** Transient inbound or persistent Agent session identifier. */
  readonly sessionId?: string
  /** Agent turn identifier. */
  readonly turnId?: string
  /** Optional platform name (for example `onebot`, `telegram`, `discord`). */
  readonly platform?: string
  /** Optional bot self identifier. */
  readonly selfId?: string
  /** Optional channel identifier. */
  readonly channelId?: string
  /** Optional tool call identifier. */
  readonly toolCallId?: string
}

/**
 * Immutable redacted log entry stored in {@link LogRingBuffer} and fanned out to WebUI.
 */
export interface LogEntry {
  /** Globally monotonic sequence number for gapless WebUI cursor replay. */
  readonly seq: number
  /** Epoch millisecond timestamp when the record was emitted. */
  readonly timestamp: number
  /** Structured severity level. */
  readonly level: LogLevel
  /** Logger scope name (for example `kernel`, `agent`, `database`). */
  readonly scope: string
  /** Redacted human-readable log message. */
  readonly message: string
  /** Optional Cordis Fiber identifier. */
  readonly fiberId?: string
  /** Optional plugin name. */
  readonly plugin?: string
  /** Optional distributed trace identifier. */
  readonly traceId?: string
  /** Optional active span identifier. */
  readonly spanId?: string
  /** Optional session identifier. */
  readonly sessionId?: string
  /** Optional Agent turn identifier. */
  readonly turnId?: string
  /** Optional redacted structured metadata fields. */
  readonly fields?: Readonly<Record<string, unknown>>
}

/**
 * Result returned by {@link LogRingBuffer.queryAfter} for incremental replay.
 */
export interface LogQueryResult {
  /** Ordered log entries with `seq > afterSeq`. */
  readonly items: readonly LogEntry[]
  /** Highest sequence number currently emitted by the ring buffer (`0` when empty). */
  readonly latestSeq: number
  /** `true` when `afterSeq` fell behind the oldest retained entry in the ring buffer. */
  readonly expired: boolean
}

/**
 * Defense-in-depth secret redactor invoked before any log leaves the process.
 */
export interface SecretRedactor {
  /**
   * Register a plaintext secret value to erase from subsequent logs.
   *
   * Values shorter than 6 characters are ignored to prevent redacting common words.
   *
   * @param secretValue - Plaintext credential value resolved from config or secrets store.
   */
  register(secretValue: string): void
  /**
   * Atomically replace all registered plaintext secrets (for example after config reload).
   *
   * @param secretValues - Complete iterable of currently active plaintext secrets.
   */
  replaceAll(secretValues: Iterable<string>): void
  /**
   * Redact registered plaintext secrets and high-entropy credential patterns in text.
   *
   * @param input - Arbitrary log message, error text, or stack trace.
   * @returns Sanitized text containing zero registered secrets or inline credentials.
   */
  redactString(input: string): string
  /**
   * Deep-copy and sanitize any value, redacting sensitive keys and embedded secrets.
   *
   * Safely handles circular references, `Error` instances, `Buffer`, `BigInt`, `Map`, and `Set`.
   *
   * @param value - Arbitrary structured log payload or error object.
   * @returns Redacted deep copy safe for JSON serialization and external sinks.
   */
  redactValue(value: unknown): unknown
}

/**
 * Fixed-capacity, database-independent in-memory circular log buffer.
 */
export interface LogRingBuffer {
  /** Maximum number of log entries retained simultaneously in memory. */
  readonly capacity: number
  /**
   * Append a redacted log entry and assign the next monotonic sequence number.
   *
   * @param entry - Redacted log entry fields without `seq`.
   * @returns Frozen {@link LogEntry} including its assigned `seq`.
   */
  push(entry: Omit<LogEntry, 'seq'>): LogEntry
  /**
   * Query entries strictly newer than `afterSeq`.
   *
   * @param afterSeq - Last sequence number seen by the consumer (`0` for initial fetch).
   * @param limit - Optional maximum number of entries to return.
   * @returns Incremental entries, latest sequence number, and expiration indicator.
   */
  queryAfter(afterSeq: number, limit?: number): LogQueryResult
  /**
   * Subscribe to newly appended log entries in real time.
   *
   * @param listener - Callback invoked synchronously on each push (exceptions are isolated).
   * @returns Idempotent unsubscribe callback.
   */
  subscribe(listener: (entry: LogEntry) => void): () => void
  /**
   * Resize the retained circular buffer capacity dynamically (L0 hot reload),
   * preserving the most recent entries and maintaining strictly monotonic `seq`.
   *
   * @param nextCapacity - New maximum number of retained entries (`1..20000`).
   */
  resize?(nextCapacity: number): void
}

/** Callable log method accepting message strings, printf arguments, structured objects, or errors. */
export type LogMethod = (...args: readonly unknown[]) => void

/**
 * Scoped structured logger exposing all 6 severity levels and context-bound child derivation.
 */
export interface StructuredLogger {
  /** Logical scope name bound to this logger. */
  readonly scope: string
  /** Emit a `trace`-level log record. */
  readonly trace: LogMethod
  /** Emit a `debug`-level log record. */
  readonly debug: LogMethod
  /** Emit an `info`-level log record. */
  readonly info: LogMethod
  /** Emit a `warn`-level log record. */
  readonly warn: LogMethod
  /** Emit an `error`-level log record. */
  readonly error: LogMethod
  /** Emit a `fatal`-level log record. */
  readonly fatal: LogMethod
  /**
   * Derive a child logger that attaches fixed correlation fields to every emitted record.
   *
   * @param bindings - Fixed structured fields merged into subsequent log records.
   * @returns New {@link StructuredLogger} inheriting this logger's scope and fiber attribution.
   */
  child(bindings: LogContext & Readonly<Record<string, unknown>>): StructuredLogger
}

/**
 * Minimal writable destination stream contract accepted by the Pino exporter.
 */
export interface LogDestinationStream {
  /** Write a single formatted NDJSON log line. */
  write(chunk: string): void
  /** Optional flush callback supported by buffered streams such as `SonicBoom`. */
  flush?(callback?: (error?: Error) => void): void
}
