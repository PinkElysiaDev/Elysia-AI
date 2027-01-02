import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { createGunzip, createGzip } from 'node:zlib'
import {
  AgentSessionStatus,
  type DatabaseService,
  EventSurface,
  runImmediateTransaction,
} from '@elysia-ai/database'
import {
  AsyncSerialMutex,
  type Context,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type PageQuery,
  type PageResult,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { mergeSessionTokenUsageTotals } from '../llm/token-meter.ts'
import type { TokenUsageBuckets } from '../llm/types.ts'
import {
  AGENT_EVENT_APPENDED_EVENT,
  type AgentEventRecord,
  AgentEventType,
  type AgentSessionRecord,
  type AppendEventInput,
  type CreateSessionInput,
  createDeliveryRoute,
  EMPTY_SESSION_TOKEN_USAGE,
  SessionErrorCode,
  type SessionExportOptions,
  type SessionExportResult,
  type SessionJsonlMetaHeader,
  type SessionTokenUsageTotals,
} from './types.ts'

/** Default upper byte limit for a single serialized `agent_events.payload_json` entry (256 KiB). */
export const DEFAULT_MAX_EVENT_PAYLOAD_BYTES = 262_144

/** Default cursor batch size for lossless `.jsonl` session exports. */
export const DEFAULT_EXPORT_BATCH_SIZE = 500

/** Default page size returned by {@link EventAppender.listEvents}. */
export const DEFAULT_LIST_EVENTS_LIMIT = 100

/** Maximum page size allowed by {@link EventAppender.listEvents}. */
export const MAX_LIST_EVENTS_LIMIT = 1_000

const MIN_NON_EMPTY_LENGTH = 1
const MIN_NON_NEGATIVE = 0
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const FORBIDDEN_PAYLOAD_OBJECT_KEY = '__proto__'
const ROOT_PAYLOAD_PATH = 'payload'
const UNKNOWN_CONSTRUCTOR_NAME = 'unknown'
const JSONL_SCHEMA_VERSION = 1 as const
const JSONL_NEWLINE = '\n'
const UTF8_ENCODING = 'utf8'
const HEX_ENCODING = 'hex'
const DRAIN_EVENT_NAME = 'drain'
const FINISH_EVENT_NAME = 'finish'
const ERROR_EVENT_NAME = 'error'
const GZIP_FILE_EXTENSION = '.gz'
const FIRST_EVENT_SEQ = 1
const PAGINATION_LOOKAHEAD = 1
const NO_UPDATED_ROW_COUNT = 0n
const EXPECTED_UPDATED_ROW_COUNT = 1n

const UUID_BYTE_COUNT = 16
const UUID_LOW_16_BITS_MODULUS = 0x1_0000
const UUID_LOW_16_BITS_MASK = 0xffff
const UUID_BYTE_MASK = 0xff
const UUID_VERSION_7_MASK = 0x0f
const UUID_VERSION_7_PREFIX = 0x70
const UUID_VARIANT_MASK = 0x3f
const UUID_VARIANT_PREFIX = 0x80
const UUID_HEX_SLICE_1 = 8
const UUID_HEX_SLICE_2 = 12
const UUID_HEX_SLICE_3 = 16
const UUID_HEX_SLICE_4 = 20
const BIT_SHIFT_8 = 8
const BIT_SHIFT_16 = 16
const BIT_SHIFT_24 = 24
const TIMESTAMP_BYTE_INDEX_0 = 0
const TIMESTAMP_BYTE_INDEX_1 = 1
const TIMESTAMP_BYTE_INDEX_2 = 2
const TIMESTAMP_BYTE_INDEX_3 = 3
const TIMESTAMP_BYTE_INDEX_4 = 4
const TIMESTAMP_BYTE_INDEX_5 = 5
const UUID_VERSION_BYTE_INDEX = 6
const UUID_VARIANT_BYTE_INDEX = 8

/**
 * Optional query parameters accepted by {@link EventAppender.listEvents}.
 */
export interface ListAgentEventsOptions extends PageQuery {
  readonly afterSeq?: number
  /** Exclusive upper sequence bound for backward/tail pagination. */
  readonly beforeSeq?: number
  /** When `true`, return the latest `limit` events ordered ascending by `seq` with `prevCursor`. */
  readonly isTail?: boolean
}

/**
 * Paginated event slice returned by {@link EventAppender.listEvents}.
 */
export interface AgentEventsPage extends PageResult<AgentEventRecord> {
  /** Opaque cursor referencing the oldest event returned when earlier events exist (`null` otherwise). */
  readonly prevCursor?: string | null
}

/** Strongly typed Kysely query builder alias derived from `@elysia-ai/database`. */
export type AgentKysely = DatabaseService['kysely']

/**
 * Minimal database contract required by {@link EventAppender} and crash recovery.
 *
 * Satisfied directly by `DatabaseService` (`ctx.db`) or via {@link createSessionDbHandle}.
 */
export interface SessionDbHandle {
  readonly kysely: AgentKysely
  transaction<TResult>(callback: (trx: AgentKysely) => Promise<TResult>): Promise<TResult>
}

/**
 * Configuration options for constructing an {@link EventAppender}.
 */
export interface EventAppenderOptions {
  /** Database handle providing typed Kysely access and `BEGIN IMMEDIATE` write transactions. */
  readonly db: SessionDbHandle
  /** Optional Cordis context used to emit `agent/event-appended` after each commit. */
  readonly ctx?: Context
  /** Optional synchronous callback invoked after each committed event (useful in headless tests). */
  readonly onEventAppended?: (record: AgentEventRecord) => void
  /** Maximum UTF-8 byte length permitted for `payload_json` (defaults to `262_144`). */
  readonly maxPayloadBytes?: number
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

/**
 * Options for atomic multi-event commits via {@link EventAppender.appendBatchInSession}.
 */
export interface AppendBatchOptions {
  /** Optional new `agent_sessions.status` applied in the same ACID transaction. */
  readonly nextSessionStatus?: AgentSessionStatus
}

/**
 * Result returned by {@link readSessionJsonl} when parsing an exported session archive.
 */
export interface ParsedSessionJsonlArchive {
  readonly meta: SessionJsonlMetaHeader
  readonly events: readonly AgentEventRecord[]
}

interface SessionMutexEntry {
  readonly mutex: AsyncSerialMutex
  pendingCount: number
}

interface ValidatedEventDraft {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string | null
  readonly type: string
  readonly surface: EventSurface
  readonly payload: Readonly<Record<string, unknown>>
  readonly payloadJson: string
  readonly createdAt: number
}

const AppendEventInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    turnId: z.string().min(MIN_NON_EMPTY_LENGTH),
    stepId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
    type: z.string().min(MIN_NON_EMPTY_LENGTH),
    surface: z
      .enum([EventSurface.APPEND, EventSurface.REPLACE, EventSurface.EPHEMERAL])
      .default(EventSurface.APPEND),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.number().int().min(MIN_NON_NEGATIVE).optional(),
  })
  .strict()

const StoredTokenUsageSchema = z
  .object({
    input: z.number().int().min(MIN_NON_NEGATIVE).default(0),
    output: z.number().int().min(MIN_NON_NEGATIVE).default(0),
    cacheRead: z.number().int().min(MIN_NON_NEGATIVE).default(0),
    cacheWrite: z.number().int().min(MIN_NON_NEGATIVE).default(0),
    reasoning: z.number().int().min(MIN_NON_NEGATIVE).default(0),
  })
  .passthrough()

/**
 * Wrap a raw Kysely {@link DatabaseSchema} instance into a {@link SessionDbHandle}
 * backed by SQLite `BEGIN IMMEDIATE` transactions.
 *
 * @param kysely - Strongly typed Kysely instance targeting the 12 core tables.
 * @returns {@link SessionDbHandle} suitable for {@link EventAppender}.
 */
export function createSessionDbHandle(kysely: AgentKysely): SessionDbHandle {
  return {
    kysely,
    transaction<TResult>(callback: (trx: AgentKysely) => Promise<TResult>): Promise<TResult> {
      return runImmediateTransaction(kysely, callback)
    },
  }
}

/**
 * Generate a lowercase RFC 9562 UUIDv7 identifier ordered by millisecond UTC timestamp.
 *
 * @param timestampMs - Optional UTC millisecond timestamp (defaults to `Date.now()`).
 * @returns 36-character canonical lowercase UUIDv7 string.
 */
export function generateUuidV7(timestampMs: number = Date.now()): string {
  const bytes = randomBytes(UUID_BYTE_COUNT)
  const timestamp = Math.max(0, Math.floor(timestampMs))
  const highBits = Math.floor(timestamp / UUID_LOW_16_BITS_MODULUS)
  const lowBits = timestamp & UUID_LOW_16_BITS_MASK

  bytes[TIMESTAMP_BYTE_INDEX_0] = (highBits >>> BIT_SHIFT_24) & UUID_BYTE_MASK
  bytes[TIMESTAMP_BYTE_INDEX_1] = (highBits >>> BIT_SHIFT_16) & UUID_BYTE_MASK
  bytes[TIMESTAMP_BYTE_INDEX_2] = (highBits >>> BIT_SHIFT_8) & UUID_BYTE_MASK
  bytes[TIMESTAMP_BYTE_INDEX_3] = highBits & UUID_BYTE_MASK
  bytes[TIMESTAMP_BYTE_INDEX_4] = (lowBits >>> BIT_SHIFT_8) & UUID_BYTE_MASK
  bytes[TIMESTAMP_BYTE_INDEX_5] = lowBits & UUID_BYTE_MASK
  bytes[UUID_VERSION_BYTE_INDEX] =
    ((bytes[UUID_VERSION_BYTE_INDEX] ?? 0) & UUID_VERSION_7_MASK) | UUID_VERSION_7_PREFIX
  bytes[UUID_VARIANT_BYTE_INDEX] =
    ((bytes[UUID_VARIANT_BYTE_INDEX] ?? 0) & UUID_VARIANT_MASK) | UUID_VARIANT_PREFIX

  const hex = bytes.toString(HEX_ENCODING)
  return [
    hex.slice(0, UUID_HEX_SLICE_1),
    hex.slice(UUID_HEX_SLICE_1, UUID_HEX_SLICE_2),
    hex.slice(UUID_HEX_SLICE_2, UUID_HEX_SLICE_3),
    hex.slice(UUID_HEX_SLICE_3, UUID_HEX_SLICE_4),
    hex.slice(UUID_HEX_SLICE_4),
  ].join('-')
}

/**
 * Recursively freeze an object or array graph in place to prevent downstream mutation.
 *
 * Safe to invoke on primitives, null, and already-frozen graphs.
 *
 * @param value - Value to freeze.
 * @returns The deeply frozen value.
 */
export function deepFreeze<TValue>(value: TValue): Readonly<TValue> {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (const element of value) {
      deepFreeze(element)
    }
    return value
  }
  for (const nested of Object.values(value)) {
    deepFreeze(nested)
  }
  return value
}

function createInvalidEventError(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code: SessionErrorCode.EVENT_INVALID,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    retryable: false,
    details,
  })
}

function isStrictlyPlainObject(value: object): value is Readonly<Record<string, unknown>> {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function validateBoundedFiniteInteger(
  fieldName: string,
  rawValue: number,
  minValue: number,
  description: string,
): number {
  if (!Number.isFinite(rawValue) || rawValue < minValue) {
    throw createInvalidEventError(`${fieldName} must be a ${description} finite number`, {
      field: fieldName,
    })
  }
  return Math.trunc(rawValue)
}

function validatePositiveFiniteInteger(fieldName: string, rawValue: number): number {
  return validateBoundedFiniteInteger(fieldName, rawValue, MIN_NON_EMPTY_LENGTH, 'positive')
}

function validateNonNegativeFiniteInteger(fieldName: string, rawValue: number): number {
  return validateBoundedFiniteInteger(fieldName, rawValue, MIN_NON_NEGATIVE, 'non-negative')
}

function cloneAndValidatePlainRecord(
  value: Readonly<Record<string, unknown>>,
  pathLabel: string,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  const cloned: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    if (key === FORBIDDEN_PAYLOAD_OBJECT_KEY) {
      throw createInvalidEventError(
        `Event payload contains forbidden key "${key}" at "${pathLabel}"`,
        { path: pathLabel, key },
      )
    }
    cloned[key] = cloneAndValidateJsonValue(entryValue, `${pathLabel}.${key}`, ancestors)
  }
  return cloned
}

function cloneAndValidateJsonValue(
  value: unknown,
  pathLabel: string,
  ancestors: WeakSet<object>,
): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw createInvalidEventError(`Event payload contains non-finite number at "${pathLabel}"`, {
        path: pathLabel,
      })
    }
    return value
  }
  if (typeof value !== 'object') {
    throw createInvalidEventError(
      `Event payload contains unsupported "${typeof value}" value at "${pathLabel}"`,
      { path: pathLabel, valueType: typeof value },
    )
  }
  const isArray = Array.isArray(value)
  if (!isArray && !isStrictlyPlainObject(value)) {
    throw createInvalidEventError(
      `Event payload contains non-plain object at "${pathLabel}" (only JSON primitives, arrays, and plain objects are allowed)`,
      { path: pathLabel, constructorName: value.constructor?.name ?? UNKNOWN_CONSTRUCTOR_NAME },
    )
  }
  if (ancestors.has(value)) {
    throw createInvalidEventError(`Event payload contains a circular reference at "${pathLabel}"`, {
      path: pathLabel,
    })
  }

  ancestors.add(value)
  try {
    return isArray
      ? value.map((element, index) =>
          cloneAndValidateJsonValue(element, `${pathLabel}[${index}]`, ancestors),
        )
      : cloneAndValidatePlainRecord(value, pathLabel, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

function validateAndFreezeEventDraft(
  input: AppendEventInput,
  maxPayloadBytes: number,
  nowMs: number,
): ValidatedEventDraft {
  const parsed = AppendEventInputSchema.safeParse(input)
  if (!parsed.success) {
    throw createInvalidEventError('Event record failed schema validation', {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    })
  }

  // Validate raw input.payload directly so forbidden keys (e.g. __proto__) are rejected rather than stripped by z.record.
  const sanitizedPayload = cloneAndValidateJsonValue(
    input.payload,
    ROOT_PAYLOAD_PATH,
    new WeakSet<object>(),
  ) as Record<string, unknown>
  const payloadJson = JSON.stringify(sanitizedPayload)
  const byteSize = Buffer.byteLength(payloadJson, UTF8_ENCODING)
  if (byteSize > maxPayloadBytes) {
    throw new ElysiaError({
      code: SessionErrorCode.EVENT_PAYLOAD_TOO_LARGE,
      domain: ErrorDomain.AGENT,
      message: `Serialized event payload (${byteSize} bytes) exceeds limit (${maxPayloadBytes} bytes)`,
      httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
      retryable: false,
      details: { byteSize, maxPayloadBytes, eventType: parsed.data.type },
    })
  }

  return {
    sessionId: parsed.data.sessionId,
    turnId: parsed.data.turnId,
    stepId: parsed.data.stepId ?? null,
    type: parsed.data.type,
    surface: parsed.data.surface,
    payload: deepFreeze(sanitizedPayload),
    payloadJson,
    createdAt: parsed.data.createdAt ?? nowMs,
  }
}

function parseTokenUsageJson(rawJson: string): SessionTokenUsageTotals {
  const parsed = StoredTokenUsageSchema.safeParse(JSON.parse(rawJson))
  if (!parsed.success) {
    return EMPTY_SESSION_TOKEN_USAGE
  }
  return Object.freeze({
    input: parsed.data.input,
    output: parsed.data.output,
    cacheRead: parsed.data.cacheRead,
    cacheWrite: parsed.data.cacheWrite,
    reasoning: parsed.data.reasoning,
  })
}

function mapSessionRow(row: {
  readonly id: string
  readonly conversation_key: string
  readonly platform: string
  readonly bot_id: string
  readonly channel_id: string
  readonly thread_id: string | null
  readonly owner_user_id: string | null
  readonly parent_session_id: string | null
  readonly model_id: string
  readonly status: AgentSessionStatus
  readonly last_seq: number
  readonly token_usage_json: string
  readonly created_at: number
  readonly updated_at: number
}): AgentSessionRecord {
  const route = createDeliveryRoute({
    platform: row.platform,
    botId: row.bot_id,
    channelId: row.channel_id,
    threadId: row.thread_id,
  })
  return Object.freeze({
    id: row.id,
    conversationKey: row.conversation_key,
    route,
    platform: route.platform,
    botId: route.botId,
    channelId: route.channelId,
    threadId: route.threadId,
    ownerUserId: row.owner_user_id,
    parentSessionId: row.parent_session_id,
    modelId: row.model_id,
    title: null,
    status: row.status,
    lastSeq: row.last_seq,
    tokenUsage: parseTokenUsageJson(row.token_usage_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function normalizeNonEmptyTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function deduplicateNonEmptySessionIds(sessionIds: readonly string[]): string[] {
  const uniqueIds: string[] = []
  const seenIds = new Set<string>()
  for (const rawId of sessionIds) {
    const trimmed = rawId.trim()
    if (trimmed.length === 0 || seenIds.has(trimmed)) continue
    seenIds.add(trimmed)
    uniqueIds.push(trimmed)
  }
  return uniqueIds
}

function extractStoredEventTitle(payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    if (!isPlainRecord(parsed)) return null
    return normalizeNonEmptyTitle(parsed.title)
  } catch {
    return null
  }
}

function mapEventRow(row: {
  readonly session_id: string
  readonly seq: number
  readonly turn_id: string
  readonly step_id: string | null
  readonly type: string
  readonly surface: EventSurface
  readonly payload_json: string
  readonly created_at: number
}): AgentEventRecord {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>
  return deepFreeze({
    sessionId: row.session_id,
    seq: row.seq,
    turnId: row.turn_id,
    stepId: row.step_id,
    type: row.type,
    surface: row.surface,
    payload,
    createdAt: row.created_at,
  })
}

function writeLineWithBackpressure(stream: Writable, line: string): Promise<void> {
  if (stream.write(line, UTF8_ENCODING)) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      stream.off(ERROR_EVENT_NAME, onError)
      resolve()
    }
    const onError = (error: Error): void => {
      stream.off(DRAIN_EVENT_NAME, onDrain)
      reject(error)
    }
    stream.once(DRAIN_EVENT_NAME, onDrain)
    stream.once(ERROR_EVENT_NAME, onError)
  })
}

function openExportSink(
  outputPath: string,
  isGzipped: boolean,
): {
  readonly fileStream: Writable
  readonly writer: Writable
  readonly getSinkError: () => Error | null
  readonly detachErrorListener: () => void
} {
  const fileStream = createWriteStream(outputPath)
  const writer: Writable = isGzipped ? createGzip() : fileStream
  let sinkError: Error | null = null
  const onSinkError = (error: Error): void => {
    sinkError = error
    if (writer !== fileStream) {
      writer.destroy(error)
    }
  }
  fileStream.once(ERROR_EVENT_NAME, onSinkError)
  if (isGzipped) {
    writer.pipe(fileStream)
  }
  return {
    fileStream,
    writer,
    getSinkError: () => sinkError,
    detachErrorListener: () => {
      fileStream.off(ERROR_EVENT_NAME, onSinkError)
    },
  }
}

function finalizeWritableStream(writer: Writable, sink: Writable): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onFinish = (): void => {
      sink.off(ERROR_EVENT_NAME, onError)
      writer.off(ERROR_EVENT_NAME, onError)
      resolve()
    }
    const onError = (error: Error): void => {
      sink.off(FINISH_EVENT_NAME, onFinish)
      reject(error)
    }
    sink.once(FINISH_EVENT_NAME, onFinish)
    sink.once(ERROR_EVENT_NAME, onError)
    if (writer !== sink) {
      writer.once(ERROR_EVENT_NAME, onError)
    }
    writer.end()
  })
}

function buildInitialSessionRecord(
  input: CreateSessionInput,
  sessionId: string,
  createdAt: number,
): AgentSessionRecord {
  const route = createDeliveryRoute({
    platform: input.platform,
    botId: input.botId,
    channelId: input.channelId,
    threadId: input.threadId,
  })
  return Object.freeze({
    id: sessionId,
    conversationKey: input.conversationKey,
    route,
    platform: route.platform,
    botId: route.botId,
    channelId: route.channelId,
    threadId: route.threadId,
    ownerUserId: input.ownerUserId ?? null,
    parentSessionId: input.parentSessionId ?? null,
    modelId: input.modelId,
    title: input.title ?? null,
    status: AgentSessionStatus.IDLE,
    lastSeq: 0,
    tokenUsage: EMPTY_SESSION_TOKEN_USAGE,
    createdAt,
    updatedAt: createdAt,
  })
}

function buildJsonlMetaHeader(
  session: AgentSessionRecord,
  exportedAt: number,
): SessionJsonlMetaHeader {
  return {
    _meta: true,
    schemaVersion: JSONL_SCHEMA_VERSION,
    sessionId: session.id,
    conversationKey: session.conversationKey,
    platform: session.platform,
    botId: session.botId,
    channelId: session.channelId,
    threadId: session.threadId,
    ownerUserId: session.ownerUserId,
    parentSessionId: session.parentSessionId,
    modelId: session.modelId,
    title: session.title,
    status: session.status,
    lastSeq: session.lastSeq,
    tokenUsage: session.tokenUsage,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    exportedAt,
  }
}

/**
 * Append-only event store for `agent_sessions` and `agent_events`.
 *
 * Guarantees per-session serialized writes via {@link AsyncSerialMutex}, single-pass Zod and
 * JSON hygiene validation, deep freezing prior to persistence and dispatch, atomic `last_seq`
 * increment inside `BEGIN IMMEDIATE` transactions, post-commit `agent/event-appended` emission,
 * and constant-memory cursor-streamed `.jsonl` exports.
 */
export class EventAppender {
  readonly #db: SessionDbHandle
  readonly #ctx: Context | undefined
  readonly #onEventAppended: ((record: AgentEventRecord) => void) | undefined
  readonly #maxPayloadBytes: number
  readonly #now: () => number
  readonly #sessionMutexes = new Map<string, SessionMutexEntry>()
  readonly #inFlightWrites = new Set<Promise<unknown>>()
  readonly #resolvedTitleCache = new Map<string, string | null>()
  #isClosed = false

  /**
   * Construct an {@link EventAppender}.
   *
   * @param options - Database handle, optional Cordis context, payload limit, and clock.
   */
  constructor(options: EventAppenderOptions) {
    this.#db = options.db
    this.#ctx = options.ctx
    this.#onEventAppended = options.onEventAppended
    this.#maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_EVENT_PAYLOAD_BYTES
    this.#now = options.now ?? Date.now
  }

  /** Whether {@link flushAndClose} has closed this store to new writes. */
  get isClosed(): boolean {
    return this.#isClosed
  }

  /**
   * Create a new `agent_sessions` header row with validated opaque {@link DeliveryRoute} fields.
   *
   * @param input - Session routing, ownership, and model configuration.
   * @returns Frozen {@link AgentSessionRecord}.
   */
  async createSession(input: CreateSessionInput): Promise<AgentSessionRecord> {
    this.#assertOpen()
    const createdAt = input.createdAt ?? this.#now()
    const sessionId = input.id ?? generateUuidV7(createdAt)
    const record = buildInitialSessionRecord(input, sessionId, createdAt)
    const tokenUsageJson = JSON.stringify(EMPTY_SESSION_TOKEN_USAGE)

    await this.#trackInFlightWrite(
      this.#db.transaction(async (trx) => {
        await trx
          .insertInto('agent_sessions')
          .values({
            id: record.id,
            conversation_key: record.conversationKey,
            platform: record.platform,
            bot_id: record.botId,
            channel_id: record.channelId,
            thread_id: record.threadId,
            owner_user_id: record.ownerUserId,
            parent_session_id: record.parentSessionId,
            model_id: record.modelId,
            status: record.status,
            last_seq: record.lastSeq,
            token_usage_json: tokenUsageJson,
            created_at: record.createdAt,
            updated_at: record.updatedAt,
          })
          .execute()
      }),
    )

    return record
  }

  /**
   * Fetch a persisted session record by primary ID.
   *
   * @param sessionId - Target `agent_sessions.id`.
   * @returns Frozen {@link AgentSessionRecord}, or `null` if absent.
   */
  async getSession(sessionId: string): Promise<AgentSessionRecord | null> {
    const row = await this.#db.kysely
      .selectFrom('agent_sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst()
    return row ? mapSessionRow(row) : null
  }

  /**
   * Look up the most recently updated non-archived session matching a logical `conversationKey`.
   *
   * @param conversationKey - Logical conversation routing key.
   * @returns Latest matching {@link AgentSessionRecord}, or `null` if none exists.
   */
  async findLatestSession(conversationKey: string): Promise<AgentSessionRecord | null> {
    const row = await this.#db.kysely
      .selectFrom('agent_sessions')
      .selectAll()
      .where('conversation_key', '=', conversationKey)
      .where('status', '!=', AgentSessionStatus.ARCHIVED)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    return row ? mapSessionRow(row) : null
  }

  /**
   * Update `agent_sessions.status` inside the per-session write mutex.
   *
   * @param sessionId - Target session identifier.
   * @param status - New lifecycle status.
   * @param updatedAt - Optional UTC millisecond timestamp.
   */
  async updateSessionStatus(
    sessionId: string,
    status: AgentSessionStatus,
    updatedAt: number = this.#now(),
  ): Promise<void> {
    await this.#updateSessionColumns(sessionId, { status, updated_at: updatedAt })
  }

  /**
   * Update `agent_sessions.model_id` inside the per-session write mutex.
   *
   * @param sessionId - Target session identifier.
   * @param modelId - New canonical `<providerId>/<modelName>` model identifier.
   * @param updatedAt - Optional UTC millisecond timestamp.
   */
  async updateSessionModel(
    sessionId: string,
    modelId: string,
    updatedAt: number = this.#now(),
  ): Promise<void> {
    await this.#updateSessionColumns(sessionId, { model_id: modelId, updated_at: updatedAt })
  }

  /**
   * Resolve authoritative session titles from `session.title_updated` events ordered ascending
   * by `seq` (latest wins), with optional legacy fallback derived from the earliest `user.message`.
   *
   * @param sessionIds - Session IDs to resolve (deduplicated; blanks skipped).
   * @param deriveLegacyTitle - Optional pure callback deriving a title for legacy sessions without `session.title_updated`.
   * @returns Map containing every requested session ID with a non-empty resolved title.
   */
  async resolveSessionTitles(
    sessionIds: readonly string[],
    deriveLegacyTitle?: (firstUserEvent: AgentEventRecord) => string | null,
  ): Promise<ReadonlyMap<string, string>> {
    const uniqueIds = deduplicateNonEmptySessionIds(sessionIds)
    if (uniqueIds.length === 0) {
      return new Map()
    }

    const uncachedIds = uniqueIds.filter((id) => !this.#resolvedTitleCache.has(id))
    if (uncachedIds.length > 0) {
      await this.#loadAndCacheSessionTitles(uncachedIds, deriveLegacyTitle)
    }

    const resolved = new Map<string, string>()
    for (const sessionId of uniqueIds) {
      const cached = this.#resolvedTitleCache.get(sessionId)
      if (typeof cached === 'string') {
        resolved.set(sessionId, cached)
      }
    }
    return resolved
  }

  /**
   * Resolve the authoritative title for a single session from `session.title_updated` events,
   * optionally falling back to deriving a legacy title from the earliest `user.message`.
   *
   * @param sessionId - Target session identifier.
   * @param deriveLegacyTitle - Optional pure callback deriving a legacy title.
   * @returns Non-empty title string, or `null` when untitled.
   */
  async resolveSingleSessionTitle(
    sessionId: string,
    deriveLegacyTitle?: (firstUserEvent: AgentEventRecord) => string | null,
  ): Promise<string | null> {
    const titles = await this.resolveSessionTitles([sessionId], deriveLegacyTitle)
    return titles.get(sessionId) ?? null
  }

  /**
   * Mark a session as `archived` without overwriting `updated_at`.
   *
   * @param sessionId - Target session identifier.
   */
  async archiveSession(sessionId: string): Promise<void> {
    await this.#updateSessionColumns(sessionId, { status: AgentSessionStatus.ARCHIVED })
  }

  /**
   * Restore an archived session to `idle` without overwriting `updated_at`.
   *
   * @param sessionId - Target session identifier.
   */
  async unarchiveSession(sessionId: string): Promise<void> {
    await this.#updateSessionColumns(sessionId, { status: AgentSessionStatus.IDLE })
  }

  /**
   * Permanently delete a session and its owned approval/event rows inside an ACID transaction.
   *
   * Clears `parent_session_id` on any child sessions before deleting the parent row.
   *
   * @param sessionId - Target session identifier.
   */
  async deleteSession(sessionId: string): Promise<void> {
    this.#assertOpen()
    await this.#runExclusiveForSession(sessionId, async () => {
      await this.#db.transaction(async (trx) => {
        await trx
          .updateTable('agent_sessions')
          .set({ parent_session_id: null })
          .where('parent_session_id', '=', sessionId)
          .execute()
        await trx.deleteFrom('agent_approvals').where('session_id', '=', sessionId).execute()
        await trx.deleteFrom('agent_events').where('session_id', '=', sessionId).execute()
        const result = await trx
          .deleteFrom('agent_sessions')
          .where('id', '=', sessionId)
          .executeTakeFirst()
        if (result.numDeletedRows === NO_UPDATED_ROW_COUNT) {
          throw this.#createSessionNotFoundError(sessionId)
        }
      })
      this.#resolvedTitleCache.delete(sessionId)
    })
  }

  /**
   * Atomically merge incremental {@link TokenUsageBuckets} into `agent_sessions.token_usage_json`.
   *
   * @param sessionId - Target session identifier.
   * @param delta - Step or turn token usage delta.
   * @param updatedAt - Optional UTC millisecond timestamp.
   * @returns Updated cumulative {@link SessionTokenUsageTotals}.
   */
  async addSessionTokenUsage(
    sessionId: string,
    delta: TokenUsageBuckets,
    updatedAt: number = this.#now(),
  ): Promise<SessionTokenUsageTotals> {
    this.#assertOpen()
    return this.#runExclusiveForSession(sessionId, async () => {
      return this.#db.transaction(async (trx) => {
        const row = await trx
          .selectFrom('agent_sessions')
          .select(['token_usage_json'])
          .where('id', '=', sessionId)
          .executeTakeFirst()
        if (!row) {
          throw this.#createSessionNotFoundError(sessionId)
        }
        const merged = mergeSessionTokenUsageTotals(
          parseTokenUsageJson(row.token_usage_json),
          delta,
        )
        await trx
          .updateTable('agent_sessions')
          .set({ token_usage_json: JSON.stringify(merged), updated_at: updatedAt })
          .where('id', '=', sessionId)
          .execute()
        return merged
      })
    })
  }

  /**
   * Validate, deep-freeze, and atomically append a single event to `agent_events`,
   * incrementing `agent_sessions.last_seq` in the same transaction and emitting
   * `agent/event-appended` after commit.
   *
   * @param input - Structured event payload to commit.
   * @returns Deeply frozen committed {@link AgentEventRecord}.
   */
  async append(input: AppendEventInput): Promise<AgentEventRecord> {
    const records = await this.appendBatchInSession(input.sessionId, [input])
    return records[0] as AgentEventRecord
  }

  /**
   * Validate, deep-freeze, and atomically append an ordered batch of events belonging to one
   * session inside a single per-session mutex and ACID transaction.
   *
   * @param sessionId - Target session identifier shared by all events in `inputs`.
   * @param inputs - Ordered event inputs to append.
   * @param options - Optional atomic session status update committed with the batch.
   * @returns Deeply frozen committed {@link AgentEventRecord} list in ascending `seq` order.
   */
  async appendBatchInSession(
    sessionId: string,
    inputs: readonly AppendEventInput[],
    options?: AppendBatchOptions,
  ): Promise<readonly AgentEventRecord[]> {
    this.#assertOpen()
    const nowMs = this.#now()
    const drafts = inputs.map((eventInput) => {
      if (eventInput.sessionId !== sessionId) {
        throw createInvalidEventError(
          `Batch event sessionId "${eventInput.sessionId}" does not match target "${sessionId}"`,
        )
      }
      return validateAndFreezeEventDraft(eventInput, this.#maxPayloadBytes, nowMs)
    })

    const committedRecords = await this.#runExclusiveForSession(sessionId, async () => {
      return this.#commitDraftBatch(sessionId, drafts, options?.nextSessionStatus, nowMs)
    })

    this.#updateTitleCacheFromCommittedEvents(committedRecords)
    for (const record of committedRecords) {
      this.#emitAppendedEvent(record)
    }
    return committedRecords
  }

  /**
   * Paginate persisted session events using forward cursor pagination (default) or tail/backward
   * pagination when `isTail` is `true` or `beforeSeq` is provided.
   *
   * Returned `items` are always ordered ascending by `seq`.
   *
   * @param sessionId - Target session identifier.
   * @param query - Optional `afterSeq`, `beforeSeq`, `isTail`, `cursor`, and `limit` parameters.
   * @returns Cursor-paginated {@link AgentEventsPage} of frozen {@link AgentEventRecord} rows.
   */
  async listEvents(sessionId: string, query?: ListAgentEventsOptions): Promise<AgentEventsPage> {
    const requestedLimit =
      query?.limit !== undefined
        ? validatePositiveFiniteInteger('limit', query.limit)
        : DEFAULT_LIST_EVENTS_LIMIT
    const safeLimit = Math.min(MAX_LIST_EVENTS_LIMIT, requestedLimit)

    if (query?.isTail === true || query?.beforeSeq !== undefined) {
      return this.#listEventsTail(sessionId, safeLimit, query.beforeSeq)
    }

    const cursorSeq =
      query?.cursor !== undefined
        ? validateNonNegativeFiniteInteger('cursor', Number(query.cursor))
        : 0
    const explicitAfterSeq =
      query?.afterSeq !== undefined
        ? validateNonNegativeFiniteInteger('afterSeq', query.afterSeq)
        : 0
    const afterSeq = Math.max(cursorSeq, explicitAfterSeq)

    const rows = await this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('seq', '>', afterSeq)
      .orderBy('seq', 'asc')
      .limit(safeLimit + PAGINATION_LOOKAHEAD)
      .execute()

    const hasMore = rows.length > safeLimit
    const slice = hasMore ? rows.slice(0, safeLimit) : rows
    const items = slice.map((row) => mapEventRow(row))
    const lastItem = items[items.length - 1]
    return Object.freeze({
      items,
      nextCursor: hasMore && lastItem ? String(lastItem.seq) : null,
    })
  }

  async #listEventsTail(
    sessionId: string,
    safeLimit: number,
    rawBeforeSeq: number | undefined,
  ): Promise<AgentEventsPage> {
    let tailQuery = this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', sessionId)
    if (rawBeforeSeq !== undefined) {
      const beforeSeq = validateNonNegativeFiniteInteger('beforeSeq', rawBeforeSeq)
      tailQuery = tailQuery.where('seq', '<', beforeSeq)
    }
    const rows = await tailQuery
      .orderBy('seq', 'desc')
      .limit(safeLimit + PAGINATION_LOOKAHEAD)
      .execute()
    const hasMoreBefore = rows.length > safeLimit
    const slice = hasMoreBefore ? rows.slice(0, safeLimit) : rows
    const items = slice.reverse().map((row) => mapEventRow(row))
    const firstItem = items[0]
    return Object.freeze({
      items,
      nextCursor: null,
      prevCursor: hasMoreBefore && firstItem ? String(firstItem.seq) : null,
    })
  }

  /**
   * Load persisted events for a session filtered to specific event types in ascending `seq` order.
   *
   * Backed directly by `idx_agent_events_session_type` to avoid scanning full session histories.
   *
   * @param sessionId - Target session identifier.
   * @param types - Event types to include.
   * @returns Frozen ordered event records matching `types`.
   */
  async loadEventsByTypes(
    sessionId: string,
    types: readonly AgentEventType[],
  ): Promise<readonly AgentEventRecord[]> {
    if (types.length === 0) {
      return Object.freeze([])
    }
    const rows = await this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('type', 'in', [...types])
      .orderBy('seq', 'asc')
      .execute()
    return Object.freeze(rows.map((row) => mapEventRow(row)))
  }

  /**
   * Load the active projection slice starting from the latest model-visible `surface = 'replace'`
   * anchor using `idx_agent_events_replace_anchor`, avoiding full-history scans on long sessions.
   *
   * @param sessionId - Target session identifier.
   * @returns Frozen ordered events from the latest replace anchor (or sequence 1) onward.
   */
  async loadEventsFromLatestReplace(sessionId: string): Promise<readonly AgentEventRecord[]> {
    const anchorRow = await this.#db.kysely
      .selectFrom('agent_events')
      .select(['seq'])
      .where('session_id', '=', sessionId)
      .where('surface', '=', EventSurface.REPLACE)
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst()

    const minSeq = anchorRow?.seq ?? FIRST_EVENT_SEQ
    const rows = await this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('seq', '>=', minSeq)
      .orderBy('seq', 'asc')
      .execute()

    return Object.freeze(rows.map((row) => mapEventRow(row)))
  }

  /**
   * Load all persisted events for a session after `afterSeq` in ascending `seq` order.
   *
   * @param sessionId - Target session identifier.
   * @param afterSeq - Optional exclusive lower sequence bound (defaults to `0`).
   * @returns Frozen ordered event records.
   */
  async loadAllEvents(
    sessionId: string,
    afterSeq: number = 0,
  ): Promise<readonly AgentEventRecord[]> {
    const rows = await this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('seq', '>', afterSeq)
      .orderBy('seq', 'asc')
      .execute()
    return Object.freeze(rows.map((row) => mapEventRow(row)))
  }

  /**
   * Stream a lossless `.jsonl` (or `.jsonl.gz`) session archive using constant-memory cursor batches.
   *
   * Line 1 contains the `_meta: true` header; each subsequent line is one event record ordered by `seq`.
   *
   * @param options - Session ID, output file path, optional gzip toggle, and batch size.
   * @returns Summary metadata describing the written archive.
   */
  async exportSessionJsonl(options: SessionExportOptions): Promise<SessionExportResult> {
    const session = await this.getSession(options.sessionId)
    if (!session) {
      throw this.#createSessionNotFoundError(options.sessionId)
    }

    const batchSize =
      options.batchSize !== undefined
        ? validatePositiveFiniteInteger('batchSize', options.batchSize)
        : DEFAULT_EXPORT_BATCH_SIZE
    const isGzipped = options.gzip === true
    const exportedAt = this.#now()

    await mkdir(path.dirname(options.outputPath), { recursive: true })
    const sink = openExportSink(options.outputPath, isGzipped)

    let exportStats: { readonly eventCount: number; readonly lastSeq: number }
    try {
      const metaLine = `${JSON.stringify(buildJsonlMetaHeader(session, exportedAt))}${JSONL_NEWLINE}`
      await writeLineWithBackpressure(sink.writer, metaLine)
      exportStats = await this.#streamSessionEventsToJsonl(session.id, batchSize, sink.writer)
      const pendingSinkError = sink.getSinkError()
      if (pendingSinkError) throw pendingSinkError
      await finalizeWritableStream(sink.writer, sink.fileStream)
    } catch (error: unknown) {
      sink.writer.destroy()
      sink.fileStream.destroy()
      throw sink.getSinkError() ?? error
    } finally {
      sink.detachErrorListener()
    }

    return Object.freeze({
      sessionId: session.id,
      outputPath: options.outputPath,
      isGzipped,
      eventCount: exportStats.eventCount,
      lastSeq: exportStats.lastSeq,
      exportedAt,
    })
  }

  async #streamSessionEventsToJsonl(
    sessionId: string,
    batchSize: number,
    writer: Writable,
  ): Promise<{ readonly eventCount: number; readonly lastSeq: number }> {
    let eventCount = 0
    let lastSeq = 0

    while (true) {
      const batch = await this.#db.kysely
        .selectFrom('agent_events')
        .selectAll()
        .where('session_id', '=', sessionId)
        .where('seq', '>', lastSeq)
        .orderBy('seq', 'asc')
        .limit(batchSize)
        .execute()
      if (batch.length === 0) break

      for (const row of batch) {
        const eventRecord = mapEventRow(row)
        const serializedLine = `${JSON.stringify(formatJsonlEventPayload(eventRecord))}${JSONL_NEWLINE}`
        await writeLineWithBackpressure(writer, serializedLine)
        lastSeq = eventRecord.seq
        eventCount += 1
      }
    }

    return { eventCount, lastSeq }
  }

  /**
   * Reject further writes and wait until all queued per-session writes have settled.
   */
  async flushAndClose(): Promise<void> {
    this.#isClosed = true
    while (this.#inFlightWrites.size > 0) {
      await Promise.allSettled([...this.#inFlightWrites])
    }
  }

  async #loadAndCacheSessionTitles(
    uncachedIds: readonly string[],
    deriveLegacyTitle: ((firstUserEvent: AgentEventRecord) => string | null) | undefined,
  ): Promise<void> {
    const titleRows = await this.#db.kysely
      .selectFrom('agent_events')
      .select(['session_id', 'payload_json'])
      .where('session_id', 'in', [...uncachedIds])
      .where('type', '=', AgentEventType.SESSION_TITLE_UPDATED)
      .orderBy('seq', 'asc')
      .execute()

    const latestTitleBySession = new Map<string, string>()
    for (const row of titleRows) {
      const title = extractStoredEventTitle(row.payload_json)
      if (title !== null) {
        latestTitleBySession.set(row.session_id, title)
      }
    }

    const stillMissingIds: string[] = []
    for (const sessionId of uncachedIds) {
      const foundTitle = latestTitleBySession.get(sessionId)
      if (foundTitle !== undefined) {
        this.#resolvedTitleCache.set(sessionId, foundTitle)
      } else {
        stillMissingIds.push(sessionId)
      }
    }

    if (stillMissingIds.length === 0 || deriveLegacyTitle === undefined) {
      return
    }
    await this.#loadAndCacheLegacySessionTitles(stillMissingIds, deriveLegacyTitle)
  }

  async #loadAndCacheLegacySessionTitles(
    missingIds: readonly string[],
    deriveLegacyTitle: (firstUserEvent: AgentEventRecord) => string | null,
  ): Promise<void> {
    const userRows = await this.#db.kysely
      .selectFrom('agent_events')
      .selectAll()
      .where('session_id', 'in', [...missingIds])
      .where('type', '=', AgentEventType.USER_MESSAGE)
      .orderBy('seq', 'asc')
      .execute()

    const firstUserRowBySession = new Map<string, (typeof userRows)[number]>()
    for (const row of userRows) {
      if (!firstUserRowBySession.has(row.session_id)) {
        firstUserRowBySession.set(row.session_id, row)
      }
    }

    for (const sessionId of missingIds) {
      const firstRow = firstUserRowBySession.get(sessionId)
      const derived = firstRow ? deriveLegacyTitle(mapEventRow(firstRow)) : null
      this.#resolvedTitleCache.set(sessionId, normalizeNonEmptyTitle(derived))
    }
  }

  #updateTitleCacheFromCommittedEvents(events: readonly AgentEventRecord[]): void {
    for (const record of events) {
      if (record.type === AgentEventType.SESSION_TITLE_UPDATED) {
        const title = normalizeNonEmptyTitle(record.payload.title)
        if (title !== null) {
          this.#resolvedTitleCache.set(record.sessionId, title)
        } else {
          this.#resolvedTitleCache.delete(record.sessionId)
        }
      } else if (
        record.type === AgentEventType.USER_MESSAGE &&
        this.#resolvedTitleCache.get(record.sessionId) === null
      ) {
        this.#resolvedTitleCache.delete(record.sessionId)
      }
    }
  }

  async #updateSessionColumns(
    sessionId: string,
    patch: {
      readonly status?: AgentSessionStatus
      readonly model_id?: string
      readonly updated_at?: number
    },
  ): Promise<void> {
    this.#assertOpen()
    await this.#runExclusiveForSession(sessionId, async () => {
      await this.#db.transaction(async (trx) => {
        const result = await trx
          .updateTable('agent_sessions')
          .set(patch)
          .where('id', '=', sessionId)
          .executeTakeFirst()
        if (result.numUpdatedRows === NO_UPDATED_ROW_COUNT) {
          throw this.#createSessionNotFoundError(sessionId)
        }
      })
    })
  }

  #assertOpen(): void {
    if (this.#isClosed) {
      throw new ElysiaError({
        code: SessionErrorCode.STORE_CLOSED,
        domain: ErrorDomain.AGENT,
        message: 'EventAppender has already been flushed and closed',
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: false,
      })
    }
  }

  #createSessionNotFoundError(sessionId: string): ElysiaError {
    return new ElysiaError({
      code: SessionErrorCode.SESSION_NOT_FOUND,
      domain: ErrorDomain.AGENT,
      message: `Agent session "${sessionId}" does not exist`,
      httpStatus: HTTP_STATUS_NOT_FOUND,
      retryable: false,
      details: { sessionId },
    })
  }

  async #trackInFlightWrite<TResult>(promise: Promise<TResult>): Promise<TResult> {
    this.#inFlightWrites.add(promise)
    try {
      return await promise
    } finally {
      this.#inFlightWrites.delete(promise)
    }
  }

  async #runExclusiveForSession<TResult>(
    sessionId: string,
    task: () => Promise<TResult>,
  ): Promise<TResult> {
    let entry = this.#sessionMutexes.get(sessionId)
    if (!entry) {
      entry = { mutex: new AsyncSerialMutex(), pendingCount: 0 }
      this.#sessionMutexes.set(sessionId, entry)
    }
    entry.pendingCount += 1
    try {
      return await this.#trackInFlightWrite(entry.mutex.runExclusive(task))
    } finally {
      entry.pendingCount -= 1
      if (entry.pendingCount === 0 && this.#sessionMutexes.get(sessionId) === entry) {
        this.#sessionMutexes.delete(sessionId)
      }
    }
  }

  async #commitDraftBatch(
    sessionId: string,
    drafts: readonly ValidatedEventDraft[],
    nextSessionStatus: AgentSessionStatus | undefined,
    nowMs: number,
  ): Promise<readonly AgentEventRecord[]> {
    return this.#db.transaction(async (trx) => {
      const sessionRow = await trx
        .selectFrom('agent_sessions')
        .select(['last_seq'])
        .where('id', '=', sessionId)
        .executeTakeFirst()
      if (!sessionRow) {
        throw this.#createSessionNotFoundError(sessionId)
      }

      let currentSeq = sessionRow.last_seq
      const records: AgentEventRecord[] = []
      const lastTimestamp = drafts[drafts.length - 1]?.createdAt ?? nowMs

      for (const draft of drafts) {
        currentSeq += 1
        records.push(await insertEventDraftRow(trx, sessionId, currentSeq, draft))
      }

      if (drafts.length > 0 || nextSessionStatus !== undefined) {
        await updateSessionHeadRow(trx, {
          sessionId,
          previousSeq: sessionRow.last_seq,
          nextSeq: currentSeq,
          updatedAt: lastTimestamp,
          nextStatus: nextSessionStatus,
        })
      }

      return Object.freeze(records)
    })
  }

  #emitAppendedEvent(record: AgentEventRecord): void {
    this.#ctx?.events.emit(AGENT_EVENT_APPENDED_EVENT, record)
    this.#onEventAppended?.(record)
  }
}

function formatJsonlEventPayload(record: AgentEventRecord): Readonly<Record<string, unknown>> {
  return {
    seq: record.seq,
    turnId: record.turnId,
    stepId: record.stepId,
    type: record.type,
    surface: record.surface,
    payload: record.payload,
    createdAt: record.createdAt,
  }
}

async function insertEventDraftRow(
  trx: AgentKysely,
  sessionId: string,
  seq: number,
  draft: ValidatedEventDraft,
): Promise<AgentEventRecord> {
  await trx
    .insertInto('agent_events')
    .values({
      session_id: sessionId,
      seq,
      turn_id: draft.turnId,
      step_id: draft.stepId,
      type: draft.type,
      surface: draft.surface,
      payload_json: draft.payloadJson,
      created_at: draft.createdAt,
    })
    .execute()

  return Object.freeze({
    sessionId,
    seq,
    turnId: draft.turnId,
    stepId: draft.stepId,
    type: draft.type,
    surface: draft.surface,
    payload: draft.payload,
    createdAt: draft.createdAt,
  })
}

async function updateSessionHeadRow(
  trx: AgentKysely,
  params: {
    readonly sessionId: string
    readonly previousSeq: number
    readonly nextSeq: number
    readonly updatedAt: number
    readonly nextStatus: AgentSessionStatus | undefined
  },
): Promise<void> {
  const updateValues: {
    last_seq: number
    updated_at: number
    status?: AgentSessionStatus
  } = {
    last_seq: params.nextSeq,
    updated_at: params.updatedAt,
  }
  if (params.nextStatus !== undefined) {
    updateValues.status = params.nextStatus
  }
  const updateResult = await trx
    .updateTable('agent_sessions')
    .set(updateValues)
    .where('id', '=', params.sessionId)
    .where('last_seq', '=', params.previousSeq)
    .executeTakeFirst()
  if (updateResult.numUpdatedRows !== EXPECTED_UPDATED_ROW_COUNT) {
    throw new ElysiaError({
      code: SessionErrorCode.SESSION_CONFLICT,
      domain: ErrorDomain.AGENT,
      message: `Optimistic last_seq CAS failed for session "${params.sessionId}"`,
      httpStatus: HTTP_STATUS_CONFLICT,
      retryable: true,
      details: { sessionId: params.sessionId, expectedSeq: params.previousSeq },
    })
  }
}

function parseJsonlMetaLine(parsed: Record<string, unknown>): SessionJsonlMetaHeader {
  if (parsed._meta !== true) {
    throw createInvalidEventError('Session JSONL archive is missing initial _meta header line')
  }
  return deepFreeze(parsed as unknown as SessionJsonlMetaHeader)
}

function parseJsonlEventLine(sessionId: string, parsed: Record<string, unknown>): AgentEventRecord {
  return deepFreeze({
    sessionId,
    seq: parsed.seq as number,
    turnId: parsed.turnId as string,
    stepId: (parsed.stepId as string | null) ?? null,
    type: parsed.type as string,
    surface: parsed.surface as EventSurface,
    payload: parsed.payload as Readonly<Record<string, unknown>>,
    createdAt: parsed.createdAt as number,
  })
}

/**
 * Stream-parse a `.jsonl` or `.jsonl.gz` session archive created by {@link EventAppender.exportSessionJsonl}
 * back into its header metadata and deeply frozen {@link AgentEventRecord} sequence.
 *
 * @param inputPath - Path to the exported `.jsonl` or `.jsonl.gz` file.
 * @param options - Optional explicit gzip flag (defaults to `inputPath.endsWith('.gz')`).
 * @returns Parsed header metadata and ordered event records.
 */
export async function readSessionJsonl(
  inputPath: string,
  options?: { readonly isGzipped?: boolean },
): Promise<ParsedSessionJsonlArchive> {
  const isGzipped = options?.isGzipped ?? inputPath.endsWith(GZIP_FILE_EXTENSION)
  const rawStream = createReadStream(inputPath)
  const gunzipStream = isGzipped ? createGunzip() : null
  const sourceStream: Readable = gunzipStream ? rawStream.pipe(gunzipStream) : rawStream
  const lineReader = readline.createInterface({
    input: sourceStream,
    crlfDelay: Number.POSITIVE_INFINITY,
  })

  // Forward file-stream errors through gunzip so missing/unreadable .gz files reject cleanly instead of crashing.
  const onRawStreamError = (error: Error): void => {
    gunzipStream?.destroy(error)
  }
  if (gunzipStream) {
    rawStream.once(ERROR_EVENT_NAME, onRawStreamError)
  }

  let meta: SessionJsonlMetaHeader | null = null
  const events: AgentEventRecord[] = []

  try {
    for await (const rawLine of lineReader) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0) continue
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (meta === null) {
        meta = parseJsonlMetaLine(parsed)
      } else {
        events.push(parseJsonlEventLine(meta.sessionId, parsed))
      }
    }
  } finally {
    rawStream.off(ERROR_EVENT_NAME, onRawStreamError)
    lineReader.close()
    gunzipStream?.destroy()
    rawStream.destroy()
  }

  if (meta === null) {
    throw createInvalidEventError('Session JSONL archive is empty')
  }
  return Object.freeze({ meta, events: Object.freeze(events) })
}
