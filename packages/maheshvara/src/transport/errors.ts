/**
 * 8-class gateway error taxonomy, HTTP retry classification, `Retry-After`
 * header parsing, upstream failure decoding, and transport error URL scrubbing
 * matching Go `protocol/builtin/{error_protocol,gateway_error}.go` and
 * `relay/protocol_transport.go#sanitizeTransportError`.
 */

import type { CompiledProtocol } from '../package/index.ts'
import {
  decodeStringValue,
  encodeIntegerValue,
  isObjectValue,
  isStringValue,
  type JsonValue,
  parseRawJsonValue,
  readJsonObject,
} from '../value/index.ts'

const MS_PER_SECOND = 1000
const RETRY_AFTER_HEADER = 'retry-after'
const URL_IN_ERROR_PATTERN = /https?:\/\/[^\s"'<>)]+/gi
const SIGNED_NUMERIC_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/
const HTTP_STATUS_OK = 200
const HTTP_STATUS_MULTIPLE_CHOICES = 300
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONTENT_TOO_LARGE = 413
const HTTP_STATUS_UNPROCESSABLE_ENTITY = 422
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_INTERNAL_SERVER_ERROR = 500
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const HTTP_STATUS_OVERLOADED = 529
const GATEWAY_ERROR_NAME = 'GatewayError'
const HTTP_STATUS_VALUE_KEY = 'httpStatus'
const ERROR_FIELD_CLASS = 'class'
const ERROR_FIELD_MESSAGE = 'message'
const ERROR_FIELD_CODE = 'code'
const ERROR_FIELD_PARAM = 'param'
const EMPTY_JSON_OBJECT = '{}'
const REDACTED_URL_PLACEHOLDER = '<redacted url>'

/** Return `true` when `status` is a 2xx HTTP success status code. */
export function isSuccessHttpStatus(status: number): boolean {
  return status >= HTTP_STATUS_OK && status < HTTP_STATUS_MULTIPLE_CHOICES
}

/** Extract a human-readable message from an unknown thrown value. */
export function formatUnknownErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stable gateway failure categories independent of provider wire formats. */
export const ErrorClass = {
  INVALID_REQUEST: 'invalid_request',
  AUTHENTICATION: 'authentication',
  PERMISSION: 'permission',
  MODEL_NOT_FOUND: 'model_not_found',
  RATE_LIMIT: 'rate_limit',
  OVERLOADED: 'overloaded',
  UPSTREAM: 'upstream',
  SERVER: 'server',
} as const

/** Union of all 8 canonical gateway error classes. */
export type ErrorClass = (typeof ErrorClass)[keyof typeof ErrorClass]

const VALID_ERROR_CLASSES: ReadonlySet<string> = new Set(Object.values(ErrorClass))

const NON_RETRYABLE_CLASSES: ReadonlySet<ErrorClass> = new Set([
  ErrorClass.AUTHENTICATION,
  ErrorClass.PERMISSION,
  ErrorClass.MODEL_NOT_FOUND,
  ErrorClass.INVALID_REQUEST,
])

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS_TOO_MANY_REQUESTS,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_BAD_GATEWAY,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  HTTP_STATUS_GATEWAY_TIMEOUT,
  HTTP_STATUS_OVERLOADED,
])

/** Return the canonical HTTP status associated with an {@link ErrorClass}. */
export function getErrorClassHttpStatus(errorClass: ErrorClass): number {
  switch (errorClass) {
    case ErrorClass.INVALID_REQUEST:
      return HTTP_STATUS_BAD_REQUEST
    case ErrorClass.AUTHENTICATION:
      return HTTP_STATUS_UNAUTHORIZED
    case ErrorClass.PERMISSION:
      return HTTP_STATUS_FORBIDDEN
    case ErrorClass.MODEL_NOT_FOUND:
      return HTTP_STATUS_NOT_FOUND
    case ErrorClass.RATE_LIMIT:
      return HTTP_STATUS_TOO_MANY_REQUESTS
    case ErrorClass.OVERLOADED:
      return HTTP_STATUS_SERVICE_UNAVAILABLE
    case ErrorClass.UPSTREAM:
      return HTTP_STATUS_BAD_GATEWAY
    default:
      return HTTP_STATUS_INTERNAL_SERVER_ERROR
  }
}

/** Classify an observed HTTP status code without inspecting a wire body. */
export function classifyHttpStatus(status: number): ErrorClass {
  if (
    status === HTTP_STATUS_BAD_REQUEST ||
    status === HTTP_STATUS_CONTENT_TOO_LARGE ||
    status === HTTP_STATUS_UNPROCESSABLE_ENTITY
  ) {
    return ErrorClass.INVALID_REQUEST
  }
  if (status === HTTP_STATUS_UNAUTHORIZED) return ErrorClass.AUTHENTICATION
  if (status === HTTP_STATUS_FORBIDDEN) return ErrorClass.PERMISSION
  if (status === HTTP_STATUS_NOT_FOUND) return ErrorClass.MODEL_NOT_FOUND
  if (status === HTTP_STATUS_TOO_MANY_REQUESTS) return ErrorClass.RATE_LIMIT
  if (status === HTTP_STATUS_SERVICE_UNAVAILABLE || status === HTTP_STATUS_OVERLOADED) {
    return ErrorClass.OVERLOADED
  }
  if (status >= HTTP_STATUS_INTERNAL_SERVER_ERROR) return ErrorClass.UPSTREAM
  return ErrorClass.INVALID_REQUEST
}

/**
 * Determine whether a failed upstream call may be retried.
 * HTTP 429/500/502/503/504/529 are retryable unless classified as
 * `authentication`, `permission`, `model_not_found`, or `invalid_request`.
 */
export function isRetryableErrorClass(status: number, errorClass: ErrorClass): boolean {
  if (NON_RETRYABLE_CLASSES.has(errorClass)) {
    return false
  }
  return RETRYABLE_HTTP_STATUSES.has(status)
}

/** Parse an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterHeaderMs(
  retryAfterHeader: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const trimmed = retryAfterHeader?.trim()
  if (!trimmed) return undefined
  if (SIGNED_NUMERIC_PATTERN.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds) || seconds < 0) return undefined
    return Math.ceil(seconds * MS_PER_SECOND)
  }
  const parsedDate = Date.parse(trimmed)
  if (!Number.isFinite(parsedDate)) return undefined
  return Math.max(0, parsedDate - nowMs)
}

/** Options used when constructing a {@link GatewayError}. */
export interface GatewayErrorInit {
  readonly message: string
  readonly errorClass?: ErrorClass
  readonly status?: number
  readonly code?: string
  readonly param?: string
  readonly retryAfterMs?: number
  readonly isRetryable?: boolean
  readonly decodedError?: JsonValue
}

/** Structured gateway failure independent of provider wire error formats. */
export class GatewayError extends Error {
  readonly errorClass: ErrorClass
  readonly status: number
  readonly code?: string
  readonly param?: string
  readonly retryAfterMs?: number
  readonly isRetryable: boolean
  readonly decodedError?: JsonValue

  constructor(init: GatewayErrorInit) {
    super(init.message)
    this.name = GATEWAY_ERROR_NAME
    this.errorClass = init.errorClass ?? ErrorClass.SERVER
    this.status = init.status ?? 0
    this.code = init.code
    this.param = init.param
    this.retryAfterMs = init.retryAfterMs
    this.isRetryable = init.isRetryable ?? isRetryableErrorClass(this.status, this.errorClass)
    this.decodedError = init.decodedError
  }

  /** Return the explicit HTTP status if positive, otherwise the class default. */
  effectiveStatus(): number {
    return this.status > 0 ? this.status : getErrorClassHttpStatus(this.errorClass)
  }
}

function readRetryAfterHeader(
  headers?: Headers | Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (headers === undefined) return undefined
  if (headers instanceof Headers) {
    return headers.get(RETRY_AFTER_HEADER) ?? undefined
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === RETRY_AFTER_HEADER && value !== undefined) {
      return value
    }
  }
  return undefined
}

function readOptionalStringField(
  fields: Readonly<Record<string, JsonValue>>,
  key: string,
): string | undefined {
  const value = fields[key]
  if (value === undefined || !isStringValue(value)) return undefined
  const decoded = decodeStringValue(value)
  return decoded.length > 0 ? decoded : undefined
}

function isErrorClass(value: string): value is ErrorClass {
  return VALID_ERROR_CLASSES.has(value)
}

function parseFailureBodyValue(rawBody: string): JsonValue {
  try {
    return parseRawJsonValue(rawBody.trim() === '' ? EMPTY_JSON_OBJECT : rawBody)
  } catch {
    return parseRawJsonValue(JSON.stringify({ [ERROR_FIELD_MESSAGE]: rawBody }))
  }
}

/**
 * Decode a non-2xx upstream HTTP failure through `compiled.decodeHttpFailure`,
 * returning a structured {@link GatewayError} with retry metadata.
 */
export function decodeUpstreamHttpFailure(
  compiled: CompiledProtocol,
  status: number,
  rawBody: string,
  headers?: Headers | Readonly<Record<string, string | undefined>>,
): GatewayError {
  if (isSuccessHttpStatus(status)) {
    throw new Error('HTTP failure decoding requires a non-success status')
  }
  const retryAfterMs = parseRetryAfterHeaderMs(readRetryAfterHeader(headers))
  const bodyValue = parseFailureBodyValue(rawBody)
  let decodedError: JsonValue | undefined
  try {
    const response = compiled.decodeHttpFailure(status, bodyValue, {
      values: { [HTTP_STATUS_VALUE_KEY]: encodeIntegerValue(BigInt(status)) },
    })
    decodedError = response.error
  } catch {
    decodedError = isObjectValue(bodyValue) ? bodyValue : undefined
  }

  let errorClass: ErrorClass = classifyHttpStatus(status)
  let message = `upstream request failed with HTTP ${status}`
  let code: string | undefined
  let param: string | undefined

  if (decodedError !== undefined && isObjectValue(decodedError)) {
    const fields = readJsonObject(decodedError)
    const rawClass = readOptionalStringField(fields, ERROR_FIELD_CLASS)
    if (rawClass !== undefined && isErrorClass(rawClass)) {
      errorClass = rawClass
    }
    message = readOptionalStringField(fields, ERROR_FIELD_MESSAGE) ?? message
    code = readOptionalStringField(fields, ERROR_FIELD_CODE)
    param = readOptionalStringField(fields, ERROR_FIELD_PARAM)
  }

  return new GatewayError({
    message,
    errorClass,
    status,
    code,
    param,
    retryAfterMs,
    decodedError,
  })
}

function scrubUrlSecrets(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.search = ''
    parsed.hash = ''
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return REDACTED_URL_PLACEHOLDER
  }
}

/**
 * Strip URL query strings, fragments, and userinfo from network/transport
 * error messages so credentials such as `?key=` never leak into logs.
 */
export function sanitizeTransportError(error: unknown): Error {
  if (!(error instanceof Error)) {
    const sanitized = String(error).replace(URL_IN_ERROR_PATTERN, scrubUrlSecrets)
    return new Error(sanitized)
  }
  const sanitizedMessage = error.message.replace(URL_IN_ERROR_PATTERN, scrubUrlSecrets)
  const sanitizedCause = error.cause !== undefined ? sanitizeTransportError(error.cause) : undefined
  if (sanitizedMessage === error.message && sanitizedCause === error.cause) {
    return error
  }
  const wrapped = new Error(
    sanitizedMessage,
    sanitizedCause !== undefined ? { cause: sanitizedCause } : undefined,
  )
  wrapped.name = error.name
  return wrapped
}
