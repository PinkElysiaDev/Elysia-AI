import { type Logger as PinoLogger, type LoggerOptions as PinoLoggerOptions, pino } from 'pino'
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
  /** Optional callback notified when the underlying Pino sink throws during export. */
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

function createPinoInstance(
  level: LogLevel,
  destination: LogDestinationStream | undefined,
): PinoLogger {
  const pinoOptions: PinoLoggerOptions = {
    level,
    base: null,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: KEY_REDACTED_MARKER,
    },
  }
  return destination !== undefined ? pino(pinoOptions, destination) : pino(pinoOptions)
}

/**
 * Dual-sink structured log bridge connecting Cordis `ctx.logger` to Pino NDJSON
 * output and the database-free {@link LogRingBuffer} through {@link SecretRedactor}.
 */
export class PinoLogBridge {
  readonly #redactor: SecretRedactor
  readonly #ringBuffer: LogRingBuffer
  readonly #otelBridge: OtelBridge
  readonly #pino: PinoLogger
  readonly #onExportError: ((error: unknown) => void) | undefined
  #level: LogLevel

  /**
   * Construct a {@link PinoLogBridge} backed by Pino and a circular ring buffer.
   *
   * @param options - Redactor, ring buffer, level, and optional sink configuration.
   */
  constructor(options: PinoLogBridgeOptions) {
    this.#level = options.level ?? DEFAULT_LOG_LEVEL
    this.#redactor = options.redactor
    this.#ringBuffer = options.ringBuffer
    this.#otelBridge = options.otelBridge ?? createOtelBridge()
    this.#onExportError = options.onExportError
    this.#pino = createPinoInstance(this.#level, options.destination)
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
   * Flush buffered Pino output and OpenTelemetry telemetry spans prior to shutdown.
   */
  async flush(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#pino.flush(() => resolve())
    })
    await this.#otelBridge.flush()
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
