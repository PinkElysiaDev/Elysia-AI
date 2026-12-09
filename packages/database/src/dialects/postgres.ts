import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient, sql } from 'kysely'
import { type CustomTypesConfig, Pool, type PoolConfig, TypeOverrides, types } from 'pg'
import {
  extractDatabaseUrlSecrets,
  isPostgresUrl,
  redactDatabaseUrl,
  sanitizeDatabaseErrorMessage,
} from '../migrations/pg-compat.ts'
import type { DatabaseSchema } from '../schema.ts'

/** PostgreSQL OID for 64-bit signed integers (`BIGINT` / `INT8`). */
export const PG_OID_INT8: number = types.builtins.INT8

/** PostgreSQL OID for textual `JSON` columns. */
export const PG_OID_JSON: number = types.builtins.JSON

/** PostgreSQL OID for binary-decomposed `JSONB` columns. */
export const PG_OID_JSONB: number = types.builtins.JSONB

/** Default maximum number of pooled PostgreSQL clients. */
export const DEFAULT_PG_POOL_MAX = 10

/** Default minimum number of idle PostgreSQL clients retained in the pool. */
export const DEFAULT_PG_POOL_MIN = 0

/** Default idle timeout in milliseconds before closing an unused PostgreSQL client. */
export const DEFAULT_PG_IDLE_TIMEOUT_MS = 30_000

/** Default timeout in milliseconds when acquiring a new PostgreSQL TCP connection. */
export const DEFAULT_PG_CONNECTION_TIMEOUT_MS = 10_000

/** Default PostgreSQL `application_name` reported in `pg_stat_activity`. */
export const DEFAULT_PG_APPLICATION_NAME = 'elysia-ai'

const PG_HEALTH_PROBE_SQL = 'SELECT 1 AS probe'
const PG_CLOSED_HEALTH_MESSAGE = 'PostgreSQL connection pool is closed'
const PG_INT8_INTEGER_PATTERN = /^-?\d+$/
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const MIN_POOL_MAX_SIZE = 1

/**
 * Structured error codes emitted by the PostgreSQL 16+ dialect driver and type codecs.
 */
export const PostgresErrorCode = {
  INT8_OUT_OF_SAFE_RANGE: 'DB_PG_INT8_OUT_OF_SAFE_RANGE',
  INT8_INVALID_FORMAT: 'DB_PG_INT8_INVALID_FORMAT',
  JSONB_INVALID_PAYLOAD: 'DB_PG_JSONB_INVALID_PAYLOAD',
  INVALID_CONNECTION_URL: 'DB_PG_INVALID_CONNECTION_URL',
  CONNECTION_FAILED: 'DB_PG_CONNECTION_FAILED',
} as const

/** Union of all PostgreSQL dialect error codes. */
export type PostgresErrorCode = (typeof PostgresErrorCode)[keyof typeof PostgresErrorCode]

/**
 * Policy governing how `INT8` (`BIGINT`) values outside JavaScript's safe integer bounds
 * (`±Number.MAX_SAFE_INTEGER`) are handled so precision is never silently truncated.
 */
export const Int8OverflowStrategy = {
  THROW: 'throw',
  BIGINT: 'bigint',
  STRING: 'string',
} as const

/** Union of valid `INT8` overflow handling policies. */
export type Int8OverflowStrategy = (typeof Int8OverflowStrategy)[keyof typeof Int8OverflowStrategy]

/**
 * Output mode for decoding PostgreSQL `JSON` / `JSONB` wire payloads.
 *
 * `compact-string` (default) produces canonical compact JSON strings identical to SQLite `TEXT`,
 * keeping all `*_json` Kysely columns 100% consistent across both dialects.
 */
export const JsonbReadMode = {
  COMPACT_STRING: 'compact-string',
  PARSED_VALUE: 'parsed',
} as const

/** Union of supported PostgreSQL `JSONB` read modes. */
export type JsonbReadMode = (typeof JsonbReadMode)[keyof typeof JsonbReadMode]

/**
 * Options controlling per-pool PostgreSQL `INT8` and `JSONB` type parsers.
 */
export interface PgTypeParserOptions {
  /** Overflow policy for `INT8` values beyond `±Number.MAX_SAFE_INTEGER` (default `'throw'`). */
  readonly int8Overflow?: Int8OverflowStrategy
  /** Decode mode for `JSON` / `JSONB` columns (default `'compact-string'`). */
  readonly jsonbReadMode?: JsonbReadMode
}

/**
 * Live connection pool saturation metrics reported by {@link PostgresConnectionHandle.healthCheck}.
 */
export interface PostgresPoolMetrics {
  /** Total number of clients currently created by the pool. */
  readonly totalCount: number
  /** Number of idle clients available for immediate checkout. */
  readonly idleCount: number
  /** Number of queued callers waiting for an available client. */
  readonly waitingCount: number
}

/**
 * Structural subset of `pg.Pool` required by Kysely and Elysia-AI diagnostics.
 *
 * Matches real `pg.Pool` instances while allowing deterministic mock pools in unit tests.
 */
export interface PostgresPoolLike extends PostgresPool {
  readonly totalCount: number
  readonly idleCount: number
  readonly waitingCount: number
  readonly ended?: boolean
  on?(event: 'error', listener: (error: Error) => void): unknown
}

/**
 * Injectable factory producing a {@link PostgresPoolLike} from validated `pg` {@link PoolConfig}.
 */
export type PostgresPoolFactory = (config: PoolConfig) => PostgresPoolLike

/**
 * Options for opening a managed PostgreSQL 16+ connection pool wrapped in Kysely.
 */
export interface PostgresConnectionOptions extends PgTypeParserOptions {
  /** `postgres://` or `postgresql://` connection URI. */
  readonly connectionString: string
  /** Maximum number of clients in the pool (default `10`). */
  readonly max?: number
  /** Minimum number of idle clients retained in the pool (default `0`). */
  readonly min?: number
  /** Idle client eviction timeout in milliseconds (default `30_000`). */
  readonly idleTimeoutMillis?: number
  /** Connection establishment timeout in milliseconds (default `10_000`). */
  readonly connectionTimeoutMillis?: number
  /** PostgreSQL `application_name` tag (default `'elysia-ai'`). */
  readonly applicationName?: string
  /** Optional TLS/SSL settings forwarded to `pg.Pool`. */
  readonly ssl?: PoolConfig['ssl']
  /** Optional pool factory override enabling deterministic offline testing. */
  readonly poolFactory?: PostgresPoolFactory
  /** Optional callback invoked with a credential-redacted error when an idle pool client fails. */
  readonly onPoolError?: (sanitizedError: ElysiaError) => void
}

/**
 * Structured probe outcome returned by {@link PostgresConnectionHandle.healthCheck}.
 */
export interface PostgresHealthCheckResult {
  /** Whether `SELECT 1` succeeded on the active PostgreSQL pool. */
  readonly isHealthy: boolean
  /** Probe round-trip latency in milliseconds (`0` when already closed). */
  readonly latencyMs: number
  /** Point-in-time pool counts (`totalCount`, `idleCount`, `waitingCount`). */
  readonly pool: PostgresPoolMetrics
  /** Credential-redacted diagnostic message on failure, or `null` when healthy. */
  readonly error: string | null
}

/**
 * Managed PostgreSQL 16+ handle exposing Kysely, pool metrics, health checks, and graceful drain.
 */
export interface PostgresConnectionHandle {
  /** Strongly typed Kysely query builder covering all 12 core Elysia-AI tables. */
  readonly kysely: Kysely<DatabaseSchema>
  /** Underlying `pg.Pool` (or injected test double). */
  readonly pool: PostgresPoolLike
  /** Credential-redacted connection URL safe for logs and diagnostics. */
  readonly redactedUrl: string
  /** Whether {@link destroy} has completed or been initiated on this handle. */
  readonly isClosed: boolean
  /** Read current connection pool counts (`totalCount`, `idleCount`, `waitingCount`). */
  getPoolMetrics(): PostgresPoolMetrics
  /** Execute `SELECT 1` against the pool and report latency plus pool saturation metrics. */
  healthCheck(): Promise<PostgresHealthCheckResult>
  /** Gracefully drain active queries and end the PostgreSQL pool (idempotent). */
  destroy(): Promise<void>
}

/**
 * Redact passwords from a PostgreSQL connection URL before logging or attaching to errors.
 *
 * @param connectionUrl - Raw `postgres://` or `postgresql://` URL.
 * @returns Redacted URL with credentials masked as `***`.
 */
export function redactPostgresUrl(connectionUrl: string): string {
  return redactDatabaseUrl(connectionUrl)
}

/**
 * Parse a PostgreSQL `INT8` (OID 20) decimal text representation into a safe JS `number`.
 *
 * Values within `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]` convert cleanly to `number`
 * (covering UTC millisecond timestamps through year 287,396 CE). Values outside the safe range
 * never silently lose precision: by default an {@link ElysiaError} is thrown, or callers may
 * explicitly opt into `'bigint'` or `'string'`.
 *
 * @param rawValue - Raw decimal integer string received over the PostgreSQL wire protocol.
 * @param overflowStrategy - Behavior when the integer exceeds JS safe bounds (default `'throw'`).
 * @returns Safe JS `number`, or `bigint`/`string` when explicitly configured for overflow values.
 */
export function parsePgInt8(
  rawValue: string,
  overflowStrategy: Int8OverflowStrategy = Int8OverflowStrategy.THROW,
): number | bigint | string {
  const trimmed = rawValue.trim()
  if (!PG_INT8_INTEGER_PATTERN.test(trimmed)) {
    throw new ElysiaError({
      code: PostgresErrorCode.INT8_INVALID_FORMAT,
      domain: ErrorDomain.KERNEL,
      message: `Invalid PostgreSQL INT8 value: "${trimmed}"`,
      httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      retryable: false,
      details: { rawValue: trimmed },
    })
  }

  const parsedBigInt = BigInt(trimmed)
  if (parsedBigInt >= MIN_SAFE_BIGINT && parsedBigInt <= MAX_SAFE_BIGINT) {
    return Number(parsedBigInt)
  }

  if (overflowStrategy === Int8OverflowStrategy.BIGINT) {
    return parsedBigInt
  }
  if (overflowStrategy === Int8OverflowStrategy.STRING) {
    return trimmed
  }

  throw new ElysiaError({
    code: PostgresErrorCode.INT8_OUT_OF_SAFE_RANGE,
    domain: ErrorDomain.KERNEL,
    message: `PostgreSQL INT8 value "${trimmed}" exceeds JavaScript safe integer precision`,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    retryable: false,
    details: {
      rawValue: trimmed,
      minSafeInteger: Number.MIN_SAFE_INTEGER,
      maxSafeInteger: Number.MAX_SAFE_INTEGER,
    },
  })
}

/**
 * Create a `pg` type parser function for OID 20 (`INT8` / `BIGINT`).
 *
 * @param overflowStrategy - Overflow handling policy (defaults to `'throw'`).
 * @returns Type parser function suitable for `TypeOverrides.setTypeParser(PG_OID_INT8, ...)`.
 */
export function createPgInt8Parser(
  overflowStrategy: Int8OverflowStrategy = Int8OverflowStrategy.THROW,
): (rawValue: string) => number | bigint | string {
  return (rawValue: string) => parsePgInt8(rawValue, overflowStrategy)
}

/**
 * Decode a PostgreSQL `JSON` (OID 114) or `JSONB` (OID 3802) wire string.
 *
 * Validates well-formed JSON and either normalizes it into a compact JSON string matching SQLite
 * `TEXT` (`'compact-string'`) or returns the parsed JS value (`'parsed'`).
 *
 * @param rawValue - Raw JSON text returned by PostgreSQL.
 * @param readMode - Output representation (defaults to `'compact-string'`).
 * @returns Canonical compact JSON string or decoded JS value.
 */
export function parsePgJsonb(
  rawValue: string,
  readMode: JsonbReadMode = JsonbReadMode.COMPACT_STRING,
): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawValue)
  } catch {
    throw new ElysiaError({
      code: PostgresErrorCode.JSONB_INVALID_PAYLOAD,
      domain: ErrorDomain.KERNEL,
      message: 'Failed to decode PostgreSQL JSON/JSONB payload: malformed JSON text',
      httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      retryable: false,
    })
  }
  return readMode === JsonbReadMode.PARSED_VALUE ? parsed : JSON.stringify(parsed)
}

/**
 * Create a `pg` type parser function for OID 3802 (`JSONB`) and OID 114 (`JSON`).
 *
 * @param readMode - Output representation (defaults to `'compact-string'`).
 * @returns Type parser function suitable for `TypeOverrides.setTypeParser`.
 */
export function createPgJsonbParser(
  readMode: JsonbReadMode = JsonbReadMode.COMPACT_STRING,
): (rawValue: string) => unknown {
  return (rawValue: string) => parsePgJsonb(rawValue, readMode)
}

/**
 * Serialize a JS value or JSON string into a validated compact JSON string accepted identically by
 * SQLite `TEXT` and PostgreSQL `JSONB` columns.
 *
 * @param value - Serializable JS value or pre-serialized JSON string.
 * @returns Canonical compact JSON string.
 * @throws {ElysiaError} With `DB_PG_JSONB_INVALID_PAYLOAD` (400) if `value` is not valid JSON.
 */
export function encodeJsonbParameter(value: unknown): string {
  try {
    if (typeof value === 'string') {
      return JSON.stringify(JSON.parse(value))
    }
    const serialized = JSON.stringify(value)
    if (serialized !== undefined) {
      return serialized
    }
  } catch {
    // Fall through to structured 400 validation error below.
  }
  throw new ElysiaError({
    code: PostgresErrorCode.JSONB_INVALID_PAYLOAD,
    domain: ErrorDomain.KERNEL,
    message: 'Invalid JSON/JSONB parameter: expected valid JSON text or JSON-serializable value',
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    retryable: false,
  })
}

/**
 * Decode a JSON column value uniformly whether returned as a compact string (SQLite `TEXT` or
 * PostgreSQL `compact-string` mode) or as an already-parsed object (PostgreSQL `parsed` mode).
 *
 * @param rawValue - Column value returned by Kysely.
 * @returns Decoded value typed as `TValue`.
 */
export function decodeJsonbColumn<TValue = unknown>(rawValue: string | TValue): TValue {
  if (typeof rawValue === 'string') {
    return parsePgJsonb(rawValue, JsonbReadMode.PARSED_VALUE) as TValue
  }
  return rawValue
}

/**
 * Build an isolated per-pool `pg` {@link TypeOverrides} instance registering the safe `INT8`
 * parser (OID 20) and `JSON` / `JSONB` parsers (OIDs 114 and 3802) without mutating global `pg.types`.
 *
 * @param options - Optional `INT8` overflow and `JSONB` read-mode settings.
 * @returns Per-pool {@link CustomTypesConfig} passed into `pg.Pool`.
 */
export function createPgTypeOverrides(options?: PgTypeParserOptions): CustomTypesConfig {
  const overrides = new TypeOverrides(types)
  const int8Parser = createPgInt8Parser(options?.int8Overflow ?? Int8OverflowStrategy.THROW)
  const jsonbParser = createPgJsonbParser(options?.jsonbReadMode ?? JsonbReadMode.COMPACT_STRING)

  overrides.setTypeParser(PG_OID_INT8, int8Parser)
  overrides.setTypeParser(PG_OID_JSONB, jsonbParser)
  overrides.setTypeParser(PG_OID_JSON, jsonbParser)
  return overrides
}

function assertValidPostgresUrl(connectionString: string): string {
  const trimmed = connectionString.trim()
  const redactedUrl = redactPostgresUrl(trimmed)
  if (!isPostgresUrl(trimmed)) {
    throw new ElysiaError({
      code: PostgresErrorCode.INVALID_CONNECTION_URL,
      domain: ErrorDomain.KERNEL,
      message: `Invalid PostgreSQL connection URL "${redactedUrl}": must use postgres:// or postgresql://`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { url: redactedUrl },
    })
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ElysiaError({
      code: PostgresErrorCode.INVALID_CONNECTION_URL,
      domain: ErrorDomain.KERNEL,
      message: `Malformed PostgreSQL connection URL "${redactedUrl}"`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { url: redactedUrl },
    })
  }

  if (parsed.hostname.length === 0) {
    throw new ElysiaError({
      code: PostgresErrorCode.INVALID_CONNECTION_URL,
      domain: ErrorDomain.KERNEL,
      message: `PostgreSQL connection URL "${redactedUrl}" must include a host`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { url: redactedUrl },
    })
  }

  return trimmed
}

function assertValidPoolInteger(value: number, label: string, minValue: number): number {
  if (!Number.isInteger(value) || value < minValue) {
    throw new RangeError(`PostgreSQL pool ${label} must be an integer >= ${minValue}, got ${value}`)
  }
  return value
}

/**
 * Validate options and construct a production-ready `pg` {@link PoolConfig} with safe `INT8` and
 * `JSONB` per-pool type overrides.
 *
 * @param options - Connection URI, pool limits, timeouts, and codec options.
 * @returns Validated `pg.PoolConfig`.
 */
export function buildPostgresPoolConfig(options: PostgresConnectionOptions): PoolConfig {
  const connectionString = assertValidPostgresUrl(options.connectionString)
  const max = assertValidPoolInteger(options.max ?? DEFAULT_PG_POOL_MAX, 'max', MIN_POOL_MAX_SIZE)
  const min = assertValidPoolInteger(options.min ?? DEFAULT_PG_POOL_MIN, 'min', 0)
  if (min > max) {
    throw new RangeError(`PostgreSQL pool min (${min}) cannot exceed max (${max})`)
  }
  const idleTimeoutMillis = assertValidPoolInteger(
    options.idleTimeoutMillis ?? DEFAULT_PG_IDLE_TIMEOUT_MS,
    'idleTimeoutMillis',
    0,
  )
  const connectionTimeoutMillis = assertValidPoolInteger(
    options.connectionTimeoutMillis ?? DEFAULT_PG_CONNECTION_TIMEOUT_MS,
    'connectionTimeoutMillis',
    0,
  )

  return {
    connectionString,
    max,
    min,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    application_name: options.applicationName ?? DEFAULT_PG_APPLICATION_NAME,
    ssl: options.ssl,
    types: createPgTypeOverrides({
      int8Overflow: options.int8Overflow,
      jsonbReadMode: options.jsonbReadMode,
    }),
  }
}

function sanitizePgDriverError(error: unknown, secretTokens: readonly string[]): Error {
  if (ElysiaError.is(error)) {
    return error
  }
  const sanitizedMessage = sanitizeDatabaseErrorMessage(error, secretTokens)
  const sanitizedError = new Error(sanitizedMessage)
  if (error instanceof Error) {
    sanitizedError.name = error.name
    const pgCode = (error as { readonly code?: unknown }).code
    if (typeof pgCode === 'string') {
      Object.assign(sanitizedError, { code: pgCode })
    }
  }
  return sanitizedError
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

function wrapSanitizingClient(
  client: PostgresPoolClient,
  secretTokens: readonly string[],
): PostgresPoolClient {
  const rawQuery = client.query.bind(client)
  const sanitizedQuery: PostgresPoolClient['query'] = ((
    sqlOrCursor: unknown,
    parameters?: readonly unknown[],
  ) => {
    const result: unknown =
      typeof sqlOrCursor === 'string'
        ? rawQuery(sqlOrCursor, parameters ?? [])
        : rawQuery(sqlOrCursor as never)
    if (isPromiseLike(result)) {
      return Promise.resolve(result).catch((error: unknown) => {
        throw sanitizePgDriverError(error, secretTokens)
      })
    }
    return result
  }) as PostgresPoolClient['query']

  return {
    processID: client.processID,
    query: sanitizedQuery,
    release: (shouldDestroy?: boolean) => client.release(shouldDestroy),
  }
}

function createSanitizingPoolProxy(
  pool: PostgresPoolLike,
  secretTokens: readonly string[],
  markEnded: () => void,
): PostgresPoolLike {
  return {
    Client: pool.Client,
    options: pool.options,
    get totalCount(): number {
      return pool.totalCount
    },
    get idleCount(): number {
      return pool.idleCount
    },
    get waitingCount(): number {
      return pool.waitingCount
    },
    get ended(): boolean | undefined {
      return pool.ended
    },
    on: pool.on ? (event, listener) => pool.on?.(event, listener) : undefined,
    async connect(): Promise<PostgresPoolClient> {
      try {
        const client = await pool.connect()
        return wrapSanitizingClient(client, secretTokens)
      } catch (error) {
        throw sanitizePgDriverError(error, secretTokens)
      }
    },
    async end(): Promise<void> {
      markEnded()
      try {
        await pool.end()
      } catch (error) {
        throw sanitizePgDriverError(error, secretTokens)
      }
    },
  }
}

function readPoolMetrics(pool: PostgresPoolLike): PostgresPoolMetrics {
  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
  }
}

function attachPoolErrorHandler(
  pool: PostgresPoolLike,
  redactedUrl: string,
  secretTokens: readonly string[],
  onPoolError?: (sanitizedError: ElysiaError) => void,
): void {
  pool.on?.('error', (poolError: Error) => {
    const sanitizedError = new ElysiaError({
      code: PostgresErrorCode.CONNECTION_FAILED,
      domain: ErrorDomain.KERNEL,
      message: sanitizeDatabaseErrorMessage(poolError, secretTokens),
      httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
      retryable: true,
      details: { url: redactedUrl },
    })
    onPoolError?.(sanitizedError)
  })
}

async function probePostgresHealth(
  kysely: Kysely<DatabaseSchema>,
  pool: PostgresPoolLike,
  secretTokens: readonly string[],
): Promise<PostgresHealthCheckResult> {
  const startedAt = performance.now()
  try {
    await sql.raw(PG_HEALTH_PROBE_SQL).execute(kysely)
    return {
      isHealthy: true,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      pool: readPoolMetrics(pool),
      error: null,
    }
  } catch (error) {
    return {
      isHealthy: false,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      pool: readPoolMetrics(pool),
      error: sanitizeDatabaseErrorMessage(error, secretTokens),
    }
  }
}

function createDestroyDrainFn(
  kysely: Kysely<DatabaseSchema>,
  pool: PostgresPoolLike,
  secretTokens: readonly string[],
  isPoolEndedRef: { isEnded: boolean },
  markClosed: () => void,
): () => Promise<void> {
  let pendingDestroy: Promise<void> | null = null
  const runDestroyOnce = async (): Promise<void> => {
    markClosed()
    await kysely.destroy()
    // Kysely skips driver.destroy() if no query ever initialized the pool driver.
    if (isPoolEndedRef.isEnded || pool.ended) return
    isPoolEndedRef.isEnded = true
    try {
      await pool.end()
    } catch (error) {
      throw sanitizePgDriverError(error, secretTokens)
    }
  }
  return () => {
    pendingDestroy ??= runDestroyOnce()
    return pendingDestroy
  }
}

/**
 * Open a managed PostgreSQL 16+ connection pool backed by `pg` and Kysely `PostgresDialect`,
 * configured with safe `INT8` parsing, `JSONB` codecs, credential redaction, health probing,
 * and idempotent graceful shutdown (`destroy()`).
 *
 * @param options - Connection URI, pool limits, timeouts, codecs, and optional test pool factory.
 * @returns Managed {@link PostgresConnectionHandle}.
 */
export function createPostgresConnection(
  options: PostgresConnectionOptions,
): PostgresConnectionHandle {
  const poolConfig = buildPostgresPoolConfig(options)
  const redactedUrl = redactPostgresUrl(options.connectionString)
  const secretTokens = extractDatabaseUrlSecrets(options.connectionString)
  const pool = options.poolFactory ? options.poolFactory(poolConfig) : new Pool(poolConfig)
  attachPoolErrorHandler(pool, redactedUrl, secretTokens, options.onPoolError)

  let isClosedState = false
  const isPoolEndedRef = { isEnded: false }
  const sanitizingPool = createSanitizingPoolProxy(pool, secretTokens, () => {
    isPoolEndedRef.isEnded = true
  })
  const kysely = new Kysely<DatabaseSchema>({
    dialect: new PostgresDialect({
      pool: sanitizingPool,
    }),
  })
  const destroy = createDestroyDrainFn(kysely, pool, secretTokens, isPoolEndedRef, () => {
    isClosedState = true
  })

  return {
    kysely,
    pool: sanitizingPool,
    redactedUrl,
    get isClosed(): boolean {
      return isClosedState || pool.ended === true
    },
    getPoolMetrics: () => readPoolMetrics(pool),
    healthCheck(): Promise<PostgresHealthCheckResult> {
      if (isClosedState || pool.ended === true) {
        return Promise.resolve({
          isHealthy: false,
          latencyMs: 0,
          pool: readPoolMetrics(pool),
          error: PG_CLOSED_HEALTH_MESSAGE,
        })
      }
      return probePostgresHealth(kysely, pool, secretTokens)
    },
    destroy,
  }
}
