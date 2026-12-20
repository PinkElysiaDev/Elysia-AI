/**
 * Immutable raw-JSON `JsonValue` representation, strict RFC 8259 parser/validator,
 * scalar constructors/decoders, and Go-canonical string escaping.
 */

import {
  CODE_AMPERSAND,
  CODE_ASCII_LIMIT,
  CODE_BACKSLASH,
  CODE_BACKSPACE,
  CODE_CLOSE_BRACE,
  CODE_CLOSE_BRACKET,
  CODE_COLON,
  CODE_COMMA,
  CODE_CR,
  CODE_DOT,
  CODE_FORM_FEED,
  CODE_GREATER_THAN,
  CODE_HIGH_SURROGATE_END,
  CODE_HIGH_SURROGATE_START,
  CODE_LESS_THAN,
  CODE_LF,
  CODE_LOW_SURROGATE_END,
  CODE_LOW_SURROGATE_START,
  CODE_LOWER_B,
  CODE_LOWER_E,
  CODE_LOWER_F,
  CODE_LOWER_N,
  CODE_LOWER_R,
  CODE_LOWER_T,
  CODE_LOWER_U,
  CODE_MINUS,
  CODE_NINE,
  CODE_ONE,
  CODE_OPEN_BRACE,
  CODE_OPEN_BRACKET,
  CODE_PLUS,
  CODE_QUOTE,
  CODE_SLASH,
  CODE_SPACE,
  CODE_TAB,
  CODE_UPPER_E,
  CODE_ZERO,
  EMPTY_JSON_STRING,
  ESCAPE_REPLACEMENT,
  getGoHtmlOrLineSeparatorEscape,
  isAsciiDigitCode,
  isHexDigitCode,
  LITERAL_FALSE,
  LITERAL_NULL,
  LITERAL_TRUE,
} from './json-chars.ts'
import {
  INT64_MAX,
  INT64_MIN,
  isIntegralJsonNumber,
  isLosslessInt64JsonNumber,
} from './rational.ts'

/** Maximum UTF-16 length eligible for the plain-ASCII string encoding fast path. */
export const PLAIN_ASCII_FAST_PATH_MAX_LENGTH = 4096

/** Canonical message thrown whenever an absent `JsonValue` is serialized where omission is required. */
export const ABSENT_VALUE_OMISSION_ERROR = 'absent JSON value requires omission'

const INVALID_JSON_VALUE_ERROR = 'invalid JSON value'
const ABSENT_VALUE_DECODE_ERROR = 'cannot decode an absent value'
const EXPECTED_JSON_STRING_ERROR = 'expected JSON string'
const EXPECTED_JSON_BOOLEAN_ERROR = 'expected JSON boolean'
const EXPECTED_FINITE_INTEGER_ERROR = 'expected finite integer value'
const PROTO_PROPERTY_KEY = '__proto__'

const ZERO_LITERAL = '0'
const HEX_PAD_CHAR = '0'
const DECIMAL_RADIX = 10
const HEX_RADIX = 16
const UNICODE_HEX_DIGITS = 4
const UNICODE_ESCAPE_ADVANCE = 1 + UNICODE_HEX_DIGITS
const MIN_JSON_STRING_TOKEN_LENGTH = 2
const SURROGATE_PAIR_LENGTH = 2
const SURROGATE_PAIR_EXTRA_UNITS = 1
const INVALID_SCAN_OFFSET = -1

const CONTAINER_OBJECT = 1
const CONTAINER_ARRAY = 2

/** Wire JSON value kinds matching Go's `jsonValueKind`. */
export const JSON_VALUE_KINDS = {
  MISSING: 'missing',
  NULL: 'null',
  STRING: 'string',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
  NUMBER: 'number',
} as const

/** Schema-level JSON types matching Go's `JSONType`. */
export const JSON_SCHEMA_TYPES = {
  ANY: 'any',
  OBJECT: 'object',
  ARRAY: 'array',
  STRING: 'string',
  NUMBER: 'number',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  NULL: 'null',
} as const

/** Discriminated wire JSON kind. */
export type JsonValueKind = (typeof JSON_VALUE_KINDS)[keyof typeof JSON_VALUE_KINDS]

/** Discriminated schema JSON type. */
export type JsonSchemaType = (typeof JSON_SCHEMA_TYPES)[keyof typeof JSON_SCHEMA_TYPES]

/** Immutable wrapper around a validated RFC 8259 JSON lexeme (or empty string for absence). */
export interface JsonValue {
  readonly raw: string
}

/** Map of decoded object member keys to their preserved raw JSON values. */
export type JsonObject = Record<string, JsonValue>

/** Sentinel representing an omitted/absent JSON member (distinct from explicit `null`). */
export const ABSENT_VALUE: JsonValue = Object.freeze({ raw: '' })

/** Pre-allocated JSON `null` literal. */
export const NULL_VALUE: JsonValue = Object.freeze({ raw: LITERAL_NULL })

/** Pre-allocated JSON `true` literal. */
export const TRUE_VALUE: JsonValue = Object.freeze({ raw: LITERAL_TRUE })

/** Pre-allocated JSON `false` literal. */
export const FALSE_VALUE: JsonValue = Object.freeze({ raw: LITERAL_FALSE })

/** Report whether `code` is RFC 8259 insignificant whitespace (` `, `\t`, `\r`, `\n`). */
export function isJsonWhitespaceCode(code: number): boolean {
  return code === CODE_SPACE || code === CODE_TAB || code === CODE_LF || code === CODE_CR
}

/** Advance `offset` past RFC 8259 JSON whitespace. */
export function skipJsonWhitespace(raw: string, offset: number): number {
  let cursor = offset
  while (cursor < raw.length && isJsonWhitespaceCode(raw.charCodeAt(cursor))) {
    cursor += 1
  }
  return cursor
}

/** Trim leading and trailing RFC 8259 whitespace (never JS `\s` extras such as NBSP). */
export function trimJsonWhitespace(raw: string): string {
  const start = skipJsonWhitespace(raw, 0)
  let end = raw.length
  while (end > start && isJsonWhitespaceCode(raw.charCodeAt(end - 1))) {
    end -= 1
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end)
}

/** Report whether `value` represents absence (empty raw representation). */
export function isAbsentValue(value: JsonValue): boolean {
  return value.raw === ''
}

/** Report whether `value` is an explicit JSON `null`. */
export function isNullValue(value: JsonValue): boolean {
  return isRawLiteralEqual(value.raw, LITERAL_NULL)
}

/**
 * Report whether `value` is the exact empty JSON string `""`.
 * Absent, `null`, and non-string values always return `false`.
 */
export function isEmptyStringValue(value: JsonValue): boolean {
  return isRawLiteralEqual(value.raw, EMPTY_JSON_STRING)
}

/** Report whether `value` holds a JSON object without decoding its fields. */
export function isObjectValue(value: JsonValue): boolean {
  return getFirstNonWhitespaceCode(value.raw) === CODE_OPEN_BRACE
}

/** Report whether `value` holds a JSON array without decoding its items. */
export function isArrayValue(value: JsonValue): boolean {
  return getFirstNonWhitespaceCode(value.raw) === CODE_OPEN_BRACKET
}

/** Report whether `value` holds a JSON string without decoding it. */
export function isStringValue(value: JsonValue): boolean {
  return getFirstNonWhitespaceCode(value.raw) === CODE_QUOTE
}

/**
 * Classify `value` by its first non-whitespace byte in O(1) without decoding
 * containers or expanding numbers.
 */
export function classifyJsonKind(value: JsonValue): JsonValueKind {
  if (value.raw === '') {
    return JSON_VALUE_KINDS.MISSING
  }
  const code = getFirstNonWhitespaceCode(value.raw)
  switch (code) {
    case CODE_LOWER_N:
      return JSON_VALUE_KINDS.NULL
    case CODE_QUOTE:
      return JSON_VALUE_KINDS.STRING
    case CODE_LOWER_T:
    case CODE_LOWER_F:
      return JSON_VALUE_KINDS.BOOLEAN
    case CODE_OPEN_BRACKET:
      return JSON_VALUE_KINDS.ARRAY
    case CODE_OPEN_BRACE:
      return JSON_VALUE_KINDS.OBJECT
    default:
      return JSON_VALUE_KINDS.NUMBER
  }
}

/**
 * Classify `value` into its schema-level {@link JsonSchemaType}, matching Go's `valueType`.
 * Mathematically integral numbers (`1`, `1.0`, `1e2`, `-0.0`) classify as `'integer'`.
 */
export function classifyValueType(value: JsonValue): JsonSchemaType {
  const kind = classifyJsonKind(value)
  if (kind === JSON_VALUE_KINDS.MISSING) {
    return JSON_SCHEMA_TYPES.ANY
  }
  if (kind !== JSON_VALUE_KINDS.NUMBER) {
    return kind
  }
  return isIntegralJsonNumber(trimJsonWhitespace(value.raw))
    ? JSON_SCHEMA_TYPES.INTEGER
    : JSON_SCHEMA_TYPES.NUMBER
}

/** Report whether `actual` is assignable to `expected` under Go's schema rules. */
export function isJsonTypeAssignable(actual: JsonSchemaType, expected: JsonSchemaType): boolean {
  return (
    actual === JSON_SCHEMA_TYPES.ANY ||
    expected === JSON_SCHEMA_TYPES.ANY ||
    actual === expected ||
    (actual === JSON_SCHEMA_TYPES.INTEGER && expected === JSON_SCHEMA_TYPES.NUMBER)
  )
}

/**
 * Validate `rawText` as a single strict RFC 8259 JSON value and wrap it without
 * parsing numbers through IEEE-754 float64.
 */
export function parseRawJsonValue(rawText: string): JsonValue {
  if (!isValidRfc8259Json(rawText)) {
    throw new Error(INVALID_JSON_VALUE_ERROR)
  }
  return Object.freeze({ raw: rawText })
}

/** Report whether `rawText` is a single syntactically valid RFC 8259 JSON value. */
export function isValidRfc8259Json(rawText: string): boolean {
  const length = rawText.length
  let offset = skipJsonWhitespace(rawText, 0)
  if (offset >= length) {
    return false
  }

  const stack: number[] = []
  let isExpectingValue = true

  while (true) {
    offset = skipJsonWhitespace(rawText, offset)
    if (isExpectingValue) {
      const step = scanValidJsonValueStep(rawText, offset, stack)
      if (step === null) {
        return false
      }
      offset = step.nextOffset
      isExpectingValue = step.isExpectingValue
      if (isExpectingValue) {
        continue
      }
    }

    if (stack.length === 0) {
      return skipJsonWhitespace(rawText, offset) === length
    }
    const delimiterStep = stepValidContainerDelimiter(rawText, offset, stack)
    if (delimiterStep === null) {
      return false
    }
    offset = delimiterStep.nextOffset
    isExpectingValue = delimiterStep.isExpectingValue
  }
}

/**
 * Encode a JS string into a Go-canonical JSON string token (`"..."`), escaping
 * control characters, quotes, backslashes, `<`, `>`, `&`, U+2028, U+2029, and
 * replacing unpaired UTF-16 surrogates with `\ufffd`.
 */
export function encodeGoCanonicalString(text: string): string {
  if (text.length <= PLAIN_ASCII_FAST_PATH_MAX_LENGTH && isPlainGoJsonAscii(text)) {
    return `"${text}"`
  }

  let output = '"'
  let segmentStart = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    const replacement = resolveGoStringEscape(text, index, code)
    if (replacement === null) {
      continue
    }
    output += text.slice(segmentStart, index) + replacement.text
    index += replacement.skipExtraUnits
    segmentStart = index + 1
  }
  return `${output}${text.slice(segmentStart)}"`
}

/** Construct a {@link JsonValue} holding a Go-canonical encoded JSON string. */
export function encodeStringValue(text: string): JsonValue {
  return Object.freeze({ raw: encodeGoCanonicalString(text) })
}

/** Construct a {@link JsonValue} holding a JSON boolean literal. */
export function encodeBooleanValue(isTrue: boolean): JsonValue {
  return isTrue ? TRUE_VALUE : FALSE_VALUE
}

/**
 * Construct a {@link JsonValue} holding an exact base-10 integer lexeme.
 * Rejects non-finite or fractional JavaScript numbers; `-0` normalizes to `0`.
 */
export function encodeIntegerValue(integerValue: number | bigint): JsonValue {
  if (typeof integerValue === 'bigint') {
    return Object.freeze({ raw: integerValue.toString(DECIMAL_RADIX) })
  }
  if (!Number.isFinite(integerValue) || !Number.isInteger(integerValue)) {
    throw new RangeError(EXPECTED_FINITE_INTEGER_ERROR)
  }
  if (integerValue === 0) {
    return Object.freeze({ raw: ZERO_LITERAL })
  }
  return Object.freeze({ raw: BigInt(integerValue).toString(DECIMAL_RADIX) })
}

/**
 * Decode a JSON string lexeme without changing its source {@link JsonValue}.
 * Throws on absent or non-string values (including `null`).
 */
export function decodeStringValue(value: JsonValue): string {
  return decodeJsonStringToken(getTrimmedPresentRaw(value))
}

/**
 * Decode a validated JSON string token (`"..."`), using a zero-parse fast path
 * for plain unescaped ASCII.
 */
export function decodeJsonStringToken(rawToken: string): string {
  if (
    rawToken.length < MIN_JSON_STRING_TOKEN_LENGTH ||
    rawToken.charCodeAt(0) !== CODE_QUOTE ||
    rawToken.charCodeAt(rawToken.length - 1) !== CODE_QUOTE
  ) {
    throw new Error(EXPECTED_JSON_STRING_ERROR)
  }
  const body = rawToken.slice(1, -1)
  if (isSimpleUnescapedAscii(body)) {
    return body
  }
  return JSON.parse(rawToken) as string
}

/**
 * Decode a JSON boolean literal (`true` / `false`).
 * Throws on absent or non-boolean values (including `null`).
 */
export function decodeBooleanValue(value: JsonValue): boolean {
  const trimmed = getTrimmedPresentRaw(value)
  if (trimmed === LITERAL_TRUE) {
    return true
  }
  if (trimmed === LITERAL_FALSE) {
    return false
  }
  throw new Error(EXPECTED_JSON_BOOLEAN_ERROR)
}

/**
 * Decode a strict canonical JSON integer lexeme into a `bigint` constrained to
 * signed 64-bit range `[-2^63, 2^63 - 1]`. Rejects floats (`1.0`), exponents (`1e2`),
 * strings, `null`, absent values, and out-of-range integers.
 */
export function decodeInt64Value(value: JsonValue): bigint {
  const trimmed = getTrimmedPresentRaw(value)
  if (!isLosslessInt64JsonNumber(trimmed)) {
    throw new RangeError(`expected int64 JSON integer within [${INT64_MIN}, ${INT64_MAX}]`)
  }
  return BigInt(trimmed)
}

/** Report whether `text` contains only plain ASCII characters safe for unescaped Go JSON strings. */
export function isPlainGoJsonAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (
      code < CODE_SPACE ||
      code >= CODE_ASCII_LIMIT ||
      code === CODE_QUOTE ||
      code === CODE_BACKSLASH ||
      code === CODE_LESS_THAN ||
      code === CODE_GREATER_THAN ||
      code === CODE_AMPERSAND
    ) {
      return false
    }
  }
  return true
}

/**
 * Assign a decoded JSON member onto `target` safely without triggering prototype mutation
 * when `key === '__proto__'`. Internal helper shared by scanner and pointer modules.
 */
export function assignJsonField(target: JsonObject, key: string, value: JsonValue): void {
  if (key === PROTO_PROPERTY_KEY) {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    return
  }
  target[key] = value
}

function getTrimmedPresentRaw(value: JsonValue): string {
  if (isAbsentValue(value)) {
    throw new Error(ABSENT_VALUE_DECODE_ERROR)
  }
  return trimJsonWhitespace(value.raw)
}

function isRawLiteralEqual(raw: string, literal: string): boolean {
  if (raw === literal) {
    return true
  }
  if (raw.length <= literal.length) {
    return false
  }
  const firstCode = raw.charCodeAt(0)
  const lastCode = raw.charCodeAt(raw.length - 1)
  if (!isJsonWhitespaceCode(firstCode) && !isJsonWhitespaceCode(lastCode)) {
    return false
  }
  return trimJsonWhitespace(raw) === literal
}

function getFirstNonWhitespaceCode(raw: string): number {
  const offset = skipJsonWhitespace(raw, 0)
  return offset < raw.length ? raw.charCodeAt(offset) : INVALID_SCAN_OFFSET
}

function isSimpleUnescapedAscii(body: string): boolean {
  for (let index = 0; index < body.length; index += 1) {
    const code = body.charCodeAt(index)
    if (
      code < CODE_SPACE ||
      code >= CODE_ASCII_LIMIT ||
      code === CODE_QUOTE ||
      code === CODE_BACKSLASH
    ) {
      return false
    }
  }
  return true
}

function resolveGoStringEscape(
  text: string,
  index: number,
  code: number,
): { text: string; skipExtraUnits: number } | null {
  const htmlOrSeparatorEscape = getGoHtmlOrLineSeparatorEscape(code)
  if (htmlOrSeparatorEscape !== null) {
    return { text: htmlOrSeparatorEscape, skipExtraUnits: 0 }
  }

  switch (code) {
    case CODE_QUOTE:
      return { text: '\\"', skipExtraUnits: 0 }
    case CODE_BACKSLASH:
      return { text: '\\\\', skipExtraUnits: 0 }
    case CODE_TAB:
      return { text: '\\t', skipExtraUnits: 0 }
    case CODE_LF:
      return { text: '\\n', skipExtraUnits: 0 }
    case CODE_CR:
      return { text: '\\r', skipExtraUnits: 0 }
    case CODE_BACKSPACE:
      return { text: '\\b', skipExtraUnits: 0 }
    case CODE_FORM_FEED:
      return { text: '\\f', skipExtraUnits: 0 }
    default:
      break
  }

  if (code < CODE_SPACE) {
    return {
      text: `\\u${code.toString(HEX_RADIX).padStart(UNICODE_HEX_DIGITS, HEX_PAD_CHAR)}`,
      skipExtraUnits: 0,
    }
  }
  if (code >= CODE_HIGH_SURROGATE_START && code <= CODE_HIGH_SURROGATE_END) {
    const nextCode = index + 1 < text.length ? text.charCodeAt(index + 1) : INVALID_SCAN_OFFSET
    if (nextCode >= CODE_LOW_SURROGATE_START && nextCode <= CODE_LOW_SURROGATE_END) {
      // Valid surrogate pair: emit both units verbatim so UTF-8 stays intact.
      return {
        text: text.slice(index, index + SURROGATE_PAIR_LENGTH),
        skipExtraUnits: SURROGATE_PAIR_EXTRA_UNITS,
      }
    }
    return { text: ESCAPE_REPLACEMENT, skipExtraUnits: 0 }
  }
  if (code >= CODE_LOW_SURROGATE_START && code <= CODE_LOW_SURROGATE_END) {
    return { text: ESCAPE_REPLACEMENT, skipExtraUnits: 0 }
  }
  return null
}

function scanValidJsonValueStep(
  rawText: string,
  offset: number,
  stack: number[],
): { nextOffset: number; isExpectingValue: boolean } | null {
  if (offset >= rawText.length) {
    return null
  }
  const code = rawText.charCodeAt(offset)
  if (code === CODE_OPEN_BRACE) {
    const contentOffset = skipJsonWhitespace(rawText, offset + 1)
    if (contentOffset < rawText.length && rawText.charCodeAt(contentOffset) === CODE_CLOSE_BRACE) {
      return { nextOffset: contentOffset + 1, isExpectingValue: false }
    }
    const valueOffset = scanValidObjectKeyColon(rawText, contentOffset)
    if (valueOffset < 0) {
      return null
    }
    stack.push(CONTAINER_OBJECT)
    return { nextOffset: valueOffset, isExpectingValue: true }
  }
  if (code === CODE_OPEN_BRACKET) {
    const contentOffset = skipJsonWhitespace(rawText, offset + 1)
    if (
      contentOffset < rawText.length &&
      rawText.charCodeAt(contentOffset) === CODE_CLOSE_BRACKET
    ) {
      return { nextOffset: contentOffset + 1, isExpectingValue: false }
    }
    stack.push(CONTAINER_ARRAY)
    return { nextOffset: contentOffset, isExpectingValue: true }
  }
  const scalarEnd = scanValidJsonScalar(rawText, offset)
  if (scalarEnd < 0) {
    return null
  }
  return { nextOffset: scalarEnd, isExpectingValue: false }
}

function stepValidContainerDelimiter(
  rawText: string,
  offset: number,
  stack: number[],
): { nextOffset: number; isExpectingValue: boolean } | null {
  const delimiterOffset = skipJsonWhitespace(rawText, offset)
  if (delimiterOffset >= rawText.length) {
    return null
  }
  const container = stack[stack.length - 1]
  const delimiterCode = rawText.charCodeAt(delimiterOffset)

  if (container === CONTAINER_OBJECT) {
    if (delimiterCode === CODE_CLOSE_BRACE) {
      stack.pop()
      return { nextOffset: delimiterOffset + 1, isExpectingValue: false }
    }
    if (delimiterCode !== CODE_COMMA) {
      return null
    }
    const keyOffset = skipJsonWhitespace(rawText, delimiterOffset + 1)
    const valueOffset = scanValidObjectKeyColon(rawText, keyOffset)
    return valueOffset < 0 ? null : { nextOffset: valueOffset, isExpectingValue: true }
  }

  if (delimiterCode === CODE_CLOSE_BRACKET) {
    stack.pop()
    return { nextOffset: delimiterOffset + 1, isExpectingValue: false }
  }
  if (delimiterCode === CODE_COMMA) {
    return { nextOffset: delimiterOffset + 1, isExpectingValue: true }
  }
  return null
}

function scanValidObjectKeyColon(raw: string, start: number): number {
  const keyEnd = scanValidJsonString(raw, start)
  if (keyEnd < 0) {
    return INVALID_SCAN_OFFSET
  }
  const colonOffset = skipJsonWhitespace(raw, keyEnd)
  if (colonOffset >= raw.length || raw.charCodeAt(colonOffset) !== CODE_COLON) {
    return INVALID_SCAN_OFFSET
  }
  return colonOffset + 1
}

function scanValidJsonScalar(raw: string, start: number): number {
  const code = raw.charCodeAt(start)
  if (code === CODE_QUOTE) {
    return scanValidJsonString(raw, start)
  }
  if (code === CODE_LOWER_T) {
    return raw.startsWith(LITERAL_TRUE, start) ? start + LITERAL_TRUE.length : INVALID_SCAN_OFFSET
  }
  if (code === CODE_LOWER_F) {
    return raw.startsWith(LITERAL_FALSE, start) ? start + LITERAL_FALSE.length : INVALID_SCAN_OFFSET
  }
  if (code === CODE_LOWER_N) {
    return raw.startsWith(LITERAL_NULL, start) ? start + LITERAL_NULL.length : INVALID_SCAN_OFFSET
  }
  return scanValidJsonNumber(raw, start)
}

function scanValidJsonString(raw: string, start: number): number {
  if (start >= raw.length || raw.charCodeAt(start) !== CODE_QUOTE) {
    return INVALID_SCAN_OFFSET
  }
  let offset = start + 1
  while (offset < raw.length) {
    const code = raw.charCodeAt(offset)
    if (code === CODE_QUOTE) {
      return offset + 1
    }
    if (code < CODE_SPACE) {
      return INVALID_SCAN_OFFSET
    }
    if (code === CODE_BACKSLASH) {
      const nextOffset = scanValidStringEscape(raw, offset + 1)
      if (nextOffset < 0) {
        return INVALID_SCAN_OFFSET
      }
      offset = nextOffset
      continue
    }
    offset += 1
  }
  return INVALID_SCAN_OFFSET
}

function scanValidStringEscape(raw: string, escapeOffset: number): number {
  if (escapeOffset >= raw.length) {
    return INVALID_SCAN_OFFSET
  }
  const escapeCode = raw.charCodeAt(escapeOffset)
  if (escapeCode === CODE_LOWER_U) {
    if (
      escapeOffset + UNICODE_HEX_DIGITS >= raw.length ||
      !hasFourHexDigits(raw, escapeOffset + 1)
    ) {
      return INVALID_SCAN_OFFSET
    }
    return escapeOffset + UNICODE_ESCAPE_ADVANCE
  }
  if (
    escapeCode === CODE_QUOTE ||
    escapeCode === CODE_BACKSLASH ||
    escapeCode === CODE_SLASH ||
    escapeCode === CODE_LOWER_B ||
    escapeCode === CODE_LOWER_F ||
    escapeCode === CODE_LOWER_N ||
    escapeCode === CODE_LOWER_R ||
    escapeCode === CODE_LOWER_T
  ) {
    return escapeOffset + 1
  }
  return INVALID_SCAN_OFFSET
}

function hasFourHexDigits(raw: string, start: number): boolean {
  for (let index = start; index < start + UNICODE_HEX_DIGITS; index += 1) {
    if (!isHexDigitCode(raw.charCodeAt(index))) {
      return false
    }
  }
  return true
}

function scanValidJsonNumber(raw: string, start: number): number {
  const length = raw.length
  let offset = raw.charCodeAt(start) === CODE_MINUS ? start + 1 : start
  if (offset >= length) {
    return INVALID_SCAN_OFFSET
  }

  const firstDigit = raw.charCodeAt(offset)
  if (firstDigit === CODE_ZERO) {
    offset += 1
  } else if (firstDigit >= CODE_ONE && firstDigit <= CODE_NINE) {
    offset = skipAsciiDigits(raw, offset + 1)
  } else {
    return INVALID_SCAN_OFFSET
  }

  if (offset < length && raw.charCodeAt(offset) === CODE_DOT) {
    const fractionStart = offset + 1
    offset = skipAsciiDigits(raw, fractionStart)
    if (offset === fractionStart) {
      return INVALID_SCAN_OFFSET
    }
  }

  if (
    offset < length &&
    (raw.charCodeAt(offset) === CODE_LOWER_E || raw.charCodeAt(offset) === CODE_UPPER_E)
  ) {
    offset += 1
    if (
      offset < length &&
      (raw.charCodeAt(offset) === CODE_PLUS || raw.charCodeAt(offset) === CODE_MINUS)
    ) {
      offset += 1
    }
    const exponentStart = offset
    offset = skipAsciiDigits(raw, exponentStart)
    if (offset === exponentStart) {
      return INVALID_SCAN_OFFSET
    }
  }

  return offset
}

function skipAsciiDigits(raw: string, start: number): number {
  let offset = start
  while (offset < raw.length && isAsciiDigitCode(raw.charCodeAt(offset))) {
    offset += 1
  }
  return offset
}
