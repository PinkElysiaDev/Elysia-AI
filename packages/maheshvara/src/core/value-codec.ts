/**
 * Shared low-level strict JSON encoding/decoding helpers for Core 2 structures,
 * preserving raw {@link JsonValue} lexemes and Go struct field ordering.
 */

import {
  compactJsonValue,
  decodeBooleanValue,
  decodeInt64Value,
  decodeStringValue,
  encodeGoCanonicalString,
  escapeJsonPointerToken,
  isAbsentValue,
  isArrayValue,
  isNullValue,
  isObjectValue,
  isStringValue,
  type JsonObject,
  type JsonValue,
  readJsonArray,
  readJsonObject,
  readJsonObjectEntriesPreservingOrder,
  sortObjectKeysUtf8,
} from '../value/index.ts'
import { createStreamError, IssueCode } from './diagnostics.ts'

const JSON_TRUE_LITERAL = 'true'
const JSON_FALSE_LITERAL = 'false'
const JSON_NULL_LITERAL = 'null'
const DEFAULT_NEGATIVE_INT64_REASON = 'value must be a nonnegative int64'

/** Pair of a JSON object key and its encoded raw JSON text. */
export interface RawJsonField {
  readonly key: string
  readonly raw: string
}

/** Return true when a {@link JsonValue} is defined and non-absent (`raw !== ''`). */
export function isPresentJsonValue(value: JsonValue | undefined): value is JsonValue {
  return value !== undefined && !isAbsentValue(value)
}

/** Return true when a {@link JsonValue} is present and non-null. */
export function isNonNullJsonValue(value: JsonValue | undefined): value is JsonValue {
  return isPresentJsonValue(value) && !isNullValue(value)
}

/** Encode a boolean as a raw JSON literal (`"true"` or `"false"`). */
export function encodeBooleanRaw(isTrue: boolean): string {
  return isTrue ? JSON_TRUE_LITERAL : JSON_FALSE_LITERAL
}

/** Encode a {@link JsonValue} compactly, falling back to `"null"` when absent. */
export function encodeValueOrNull(value: JsonValue | undefined): string {
  return isPresentJsonValue(value) ? compactJsonValue(value) : JSON_NULL_LITERAL
}

/** Encode an array of items into a compact raw JSON array literal. */
export function encodeRawArray<T>(items: readonly T[], encodeItem: (item: T) => string): string {
  return `[${items.map(encodeItem).join(',')}]`
}

/** Encode an array of key/raw-value fields into a compact JSON object literal. */
export function joinJsonFields(fields: readonly RawJsonField[]): string {
  const parts: string[] = []
  for (const field of fields) {
    parts.push(`${encodeGoCanonicalString(field.key)}:${field.raw}`)
  }
  return `{${parts.join(',')}}`
}

/** Push a string field if non-empty (matching Go `json:"...,omitempty"`). */
export function pushOptionalString(
  fields: RawJsonField[],
  key: string,
  value: string | undefined,
): void {
  if (value !== undefined && value !== '') {
    fields.push({ key, raw: encodeGoCanonicalString(value) })
  }
}

/** Push a boolean field if `true` (matching Go `json:"...,omitempty"`). */
export function pushOptionalTrue(
  fields: RawJsonField[],
  key: string,
  isTrue: boolean | undefined,
): void {
  if (isTrue === true) {
    fields.push({ key, raw: JSON_TRUE_LITERAL })
  }
}

/** Push a {@link JsonValue} field when present (matching Go `json:"...,omitzero"`). */
export function pushOptionalValue(
  fields: RawJsonField[],
  key: string,
  value: JsonValue | undefined,
): void {
  if (isPresentJsonValue(value)) {
    fields.push({ key, raw: compactJsonValue(value) })
  }
}

/** Push a raw bigint integer field if non-zero (matching Go `int64,omitempty`). */
export function pushOptionalBigInt(
  fields: RawJsonField[],
  key: string,
  value: bigint | undefined,
): void {
  if (value !== undefined && value !== 0n) {
    fields.push({ key, raw: value.toString() })
  }
}

/** Push an encoded sub-value field when defined. */
export function pushOptionalEncoded<T>(
  fields: RawJsonField[],
  key: string,
  value: T | undefined,
  encode: (value: T) => string,
): void {
  if (value !== undefined) {
    fields.push({ key, raw: encode(value) })
  }
}

/** Push an encoded JSON array field when defined and non-empty (Go `slice,omitempty`). */
export function pushOptionalArray<T>(
  fields: RawJsonField[],
  key: string,
  items: readonly T[] | undefined,
  encodeItem: (item: T) => string,
): void {
  if (items !== undefined && items.length > 0) {
    fields.push({ key, raw: encodeRawArray(items, encodeItem) })
  }
}

/** Push an encoded {@link JsonObject} field when defined and non-empty (Go `map,omitempty`). */
export function pushOptionalJsonObject(
  fields: RawJsonField[],
  key: string,
  object: JsonObject | undefined,
): void {
  if (object !== undefined && Object.keys(object).length > 0) {
    fields.push({ key, raw: encodeJsonObjectRaw(object) })
  }
}

/** Encode a {@link JsonObject} map in UTF-8 byte key order matching Go `encoding/json`. */
export function encodeJsonObjectRaw(object: JsonObject): string {
  const keys = sortObjectKeysUtf8(object)
  const parts: string[] = []
  for (const key of keys) {
    const member = object[key]
    if (!isPresentJsonValue(member)) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        '',
        'absent JSON value cannot be encoded inside object',
      )
    }
    parts.push(`${encodeGoCanonicalString(key)}:${compactJsonValue(member)}`)
  }
  return `{${parts.join(',')}}`
}

/** Strictly read an object value into a null-prototype key-to-`JsonValue` map, rejecting non-objects. */
export function readStrictObject(value: JsonValue, path: string): Record<string, JsonValue> {
  if (!isObjectValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, path, 'expected a JSON object')
  }
  const entries = readJsonObjectEntriesPreservingOrder(value)
  const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  for (const entry of entries) {
    result[entry.key] = entry.value
  }
  return result
}

/** Ensure every key in `object` belongs to `allowedKeys` (Go `DisallowUnknownFields`). */
export function assertAllowedKeys(
  object: Record<string, JsonValue>,
  allowedKeys: ReadonlySet<string>,
  path: string,
  unknownFieldReason?: string,
): void {
  for (const key of Object.keys(object)) {
    if (!allowedKeys.has(key)) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/${escapeJsonPointerToken(key)}`,
        unknownFieldReason ?? `unknown field ${key}`,
      )
    }
  }
}

/** Decode a required string field or throw a structured `invalid_input` error. */
export function requireStringField(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
): string {
  const decoded = tryDecodeString(object[key])
  if (decoded === null) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/${key}`, 'expected a JSON string')
  }
  return decoded
}

/** Decode an optional string field (absent or null returns `undefined`). */
export function readOptionalStringField(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
): string | undefined {
  const value = object[key]
  if (!isNonNullJsonValue(value)) {
    return undefined
  }
  if (!isStringValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/${key}`, 'expected a JSON string')
  }
  return decodeStringValue(value)
}

/** Decode an optional boolean field (absent or null returns `undefined`). */
export function readOptionalBooleanField(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
): boolean | undefined {
  const value = object[key]
  if (!isNonNullJsonValue(value)) {
    return undefined
  }
  try {
    return decodeBooleanValue(value)
  } catch {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/${key}`, 'expected a JSON boolean')
  }
}

/** Decode a lossless signed 64-bit integer from a {@link JsonValue}. */
export function readStrictInt64(value: JsonValue | undefined, path: string): bigint {
  if (!isNonNullJsonValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, path, 'expected a signed int64 integer')
  }
  try {
    return decodeInt64Value(value)
  } catch {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      path,
      'value must be an integer within signed int64 bounds',
    )
  }
}

/** Decode a lossless nonnegative signed 64-bit integer from a {@link JsonValue}. */
export function readNonNegativeInt64(
  value: JsonValue | undefined,
  path: string,
  negativeReason: string = DEFAULT_NEGATIVE_INT64_REASON,
): bigint {
  const parsed = readStrictInt64(value, path)
  if (parsed < 0n) {
    throw createStreamError(IssueCode.INVALID_INPUT, path, negativeReason)
  }
  return parsed
}

/** Read a JSON array field when present and non-null, returning `undefined` otherwise. */
export function readOptionalArrayField(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
): readonly JsonValue[] | undefined {
  const value = object[key]
  if (!isNonNullJsonValue(value)) {
    return undefined
  }
  if (!isArrayValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/${key}`, 'expected a JSON array')
  }
  return readJsonArray(value)
}

/** Read and map an optional JSON array field, passing each element's RFC 6901 pointer. */
export function parseOptionalMappedArray<T>(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
  parseItem: (item: JsonValue, itemPath: string) => T,
): T[] | undefined {
  const items = readOptionalArrayField(object, key, path)
  if (items === undefined) {
    return undefined
  }
  return items.map((item, index) => parseItem(item, `${path}/${key}/${index}`))
}

/** Read an optional JSON object field as a `JsonObject` map. */
export function readOptionalJsonObjectField(
  object: Record<string, JsonValue>,
  key: string,
  path: string,
): JsonObject | undefined {
  const value = object[key]
  if (!isNonNullJsonValue(value)) {
    return undefined
  }
  if (!isObjectValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/${key}`, 'expected a JSON object')
  }
  return readJsonObject(value)
}

/** Safe wrapper to read a plain string from a {@link JsonValue}, returning `null` if non-string. */
export function tryDecodeString(value: JsonValue | undefined): string | null {
  if (!isPresentJsonValue(value) || !isStringValue(value)) {
    return null
  }
  return decodeStringValue(value)
}

/** Safe wrapper to check whether a {@link JsonValue} equals the given plain string. */
export function isJsonStringEqual(value: JsonValue | undefined, expected: string): boolean {
  return tryDecodeString(value) === expected
}
