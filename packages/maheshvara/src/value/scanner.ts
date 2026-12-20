/**
 * Raw-lexeme RFC 8259 scanners for objects, arrays, semantic equality,
 * and order/duplicate-preserving JSON tool-call snapshot checks.
 */

import {
  CODE_BACKSLASH,
  CODE_CLOSE_BRACE,
  CODE_CLOSE_BRACKET,
  CODE_COMMA,
  CODE_OPEN_BRACE,
  CODE_OPEN_BRACKET,
  CODE_QUOTE,
  QUOTE_CHAR,
} from './json-chars.ts'
import { compareExactNumbers } from './rational.ts'
import {
  ABSENT_VALUE,
  assignJsonField,
  classifyJsonKind,
  decodeJsonStringToken,
  decodeStringValue,
  isAbsentValue,
  isArrayValue,
  isJsonWhitespaceCode,
  isObjectValue,
  isValidRfc8259Json,
  JSON_VALUE_KINDS,
  type JsonObject,
  type JsonValue,
  type JsonValueKind,
  skipJsonWhitespace,
  trimJsonWhitespace,
} from './raw-value.ts'

/** Error message matching Go's `JSONToolSnapshotSuffix` contract violation. */
export const TOOL_SNAPSHOT_DIVERGED_ERROR = 'JSON tool snapshot changed already forwarded arguments'

const EXPECTED_JSON_OBJECT_ERROR = 'expected JSON object'
const EXPECTED_JSON_ARRAY_ERROR = 'expected JSON array'

/** Single object entry retaining decoded key, raw key token, and raw value lexeme. */
export interface JsonObjectEntry {
  readonly key: string
  readonly rawKey: string
  readonly value: JsonValue
}

interface ObjectMemberSpan {
  readonly keyEnd: number
  readonly valueStart: number
  readonly valueEnd: number
  readonly nextOffset: number
}

/**
 * Find the offset immediately after the closing quote of a validated JSON string
 * starting at `raw[start] === '"'`.
 */
export function findJsonStringEnd(raw: string, start: number): number {
  let offset = start + 1
  while (offset < raw.length) {
    const nextQuote = raw.indexOf(QUOTE_CHAR, offset)
    if (nextQuote < 0) {
      return raw.length
    }
    let backCursor = nextQuote - 1
    while (backCursor > start && raw.charCodeAt(backCursor) === CODE_BACKSLASH) {
      backCursor -= 1
    }
    if ((nextQuote - 1 - backCursor) % 2 === 0) {
      return nextQuote + 1
    }
    offset = nextQuote + 1
  }
  return raw.length
}

/**
 * Find the offset immediately after a validated JSON value starting at `raw[start]`.
 */
export function findJsonValueEnd(raw: string, start: number): number {
  if (start >= raw.length) {
    return raw.length
  }
  const firstCode = raw.charCodeAt(start)
  if (firstCode === CODE_QUOTE) {
    return findJsonStringEnd(raw, start)
  }
  if (firstCode !== CODE_OPEN_BRACE && firstCode !== CODE_OPEN_BRACKET) {
    return findJsonScalarEnd(raw, start)
  }
  return findJsonContainerEnd(raw, start)
}

/**
 * Read a JSON object into a key-to-raw-value map.
 * Duplicate keys resolve to last-key-wins, matching Go's `scanObjectMemberObserved`.
 */
export function readJsonObject(value: JsonValue): JsonObject {
  const entries = readJsonObjectEntriesPreservingOrder(value)
  const fields: JsonObject = {}
  for (const entry of entries) {
    assignJsonField(fields, entry.key, entry.value)
  }
  return fields
}

/**
 * Read a JSON object preserving exact wire member order and duplicate keys
 * (used for `entries` with `policy: 'preserve'` and token-level snapshot checks).
 */
export function readJsonObjectEntriesPreservingOrder(value: JsonValue): readonly JsonObjectEntry[] {
  if (!isObjectValue(value)) {
    throw new Error(EXPECTED_JSON_OBJECT_ERROR)
  }
  const raw = trimJsonWhitespace(value.raw)
  const entries: JsonObjectEntry[] = []
  let offset = skipJsonWhitespace(raw, 1)
  while (offset < raw.length && raw.charCodeAt(offset) !== CODE_CLOSE_BRACE) {
    const span = scanObjectMemberSpan(raw, offset)
    const rawKey = raw.slice(offset, span.keyEnd)
    entries.push({
      key: decodeJsonStringToken(rawKey),
      rawKey,
      value: Object.freeze({ raw: raw.slice(span.valueStart, span.valueEnd) }),
    })
    offset = span.nextOffset
  }
  return entries
}

/**
 * Scan a single object member by decoded key without allocating a full map.
 * Duplicate keys resolve to last-key-wins; missing keys return {@link ABSENT_VALUE}.
 */
export function scanObjectMember(value: JsonValue, targetKey: string): JsonValue {
  if (!isObjectValue(value)) {
    throw new Error(EXPECTED_JSON_OBJECT_ERROR)
  }
  const raw = trimJsonWhitespace(value.raw)
  let selected: JsonValue = ABSENT_VALUE
  let offset = skipJsonWhitespace(raw, 1)
  while (offset < raw.length && raw.charCodeAt(offset) !== CODE_CLOSE_BRACE) {
    const span = scanObjectMemberSpan(raw, offset)
    if (decodeJsonStringToken(raw.slice(offset, span.keyEnd)) === targetKey) {
      selected = Object.freeze({ raw: raw.slice(span.valueStart, span.valueEnd) })
    }
    offset = span.nextOffset
  }
  return selected
}

/**
 * Read a JSON array into its ordered element {@link JsonValue} list, preserving
 * every element's raw lexeme. Throws on absent or non-array values (including `null`).
 */
export function readJsonArray(value: JsonValue): readonly JsonValue[] {
  if (!isArrayValue(value)) {
    throw new Error(EXPECTED_JSON_ARRAY_ERROR)
  }
  const raw = trimJsonWhitespace(value.raw)
  const items: JsonValue[] = []
  let offset = skipJsonWhitespace(raw, 1)
  while (offset < raw.length && raw.charCodeAt(offset) !== CODE_CLOSE_BRACKET) {
    const itemEnd = findJsonValueEnd(raw, offset)
    items.push(Object.freeze({ raw: raw.slice(offset, itemEnd) }))
    offset = advancePastOptionalComma(raw, itemEnd)
  }
  return items
}

/**
 * Scan a single array element by non-negative index without allocating the full array.
 * Returns {@link ABSENT_VALUE} when `targetIndex` is negative or out of bounds.
 */
export function scanArrayMember(value: JsonValue, targetIndex: number): JsonValue {
  if (!isArrayValue(value)) {
    throw new Error(EXPECTED_JSON_ARRAY_ERROR)
  }
  if (targetIndex < 0) {
    return ABSENT_VALUE
  }
  const raw = trimJsonWhitespace(value.raw)
  let remaining = targetIndex
  let offset = skipJsonWhitespace(raw, 1)
  while (offset < raw.length && raw.charCodeAt(offset) !== CODE_CLOSE_BRACKET) {
    const itemEnd = findJsonValueEnd(raw, offset)
    if (remaining === 0) {
      return Object.freeze({ raw: raw.slice(offset, itemEnd) })
    }
    remaining -= 1
    offset = advancePastOptionalComma(raw, itemEnd)
  }
  return ABSENT_VALUE
}

/**
 * Compare two {@link JsonValue}s by exact semantic JSON content, matching Go's `equalValues`:
 * - `1`, `1.0`, `1e0`, and `-0` are equal (exact rational comparison)
 * - strings compare decoded UTF-16/Unicode content
 * - objects compare order-independently with duplicate keys folded last-key-wins
 * - arrays compare element-by-element in order
 */
export function areValuesSemanticallyEqual(left: JsonValue, right: JsonValue): boolean {
  if (left.raw === right.raw) {
    return true
  }
  if (isAbsentValue(left) || isAbsentValue(right)) {
    return false
  }
  const leftKind = classifyJsonKind(left)
  if (leftKind !== classifyJsonKind(right)) {
    return false
  }
  if (leftKind === JSON_VALUE_KINDS.ARRAY) {
    return isJsonArrayEqual(left, right, areValuesSemanticallyEqual)
  }
  if (leftKind === JSON_VALUE_KINDS.OBJECT) {
    return isJsonObjectSemanticallyEqual(left, right)
  }
  return isJsonScalarSemanticallyEqual(leftKind, left, right)
}

/**
 * Compute the suffix to forward for a JSON tool-call argument snapshot,
 * matching Go's `JSONToolSnapshotSuffix`:
 * 1. Exact string prefix fast path returns `snapshotRaw.slice(previousRaw.length)`.
 * 2. Otherwise both inputs must parse as valid JSON with identical token streams
 *    (preserving object member order and duplicate keys), returning `''`.
 * 3. Otherwise throws {@link TOOL_SNAPSHOT_DIVERGED_ERROR}.
 */
export function computeJsonToolSnapshotSuffix(previousRaw: string, snapshotRaw: string): string {
  if (snapshotRaw.startsWith(previousRaw)) {
    return snapshotRaw.slice(previousRaw.length)
  }
  if (areJsonToolTokensEqual(previousRaw, snapshotRaw)) {
    return ''
  }
  throw new Error(TOOL_SNAPSHOT_DIVERGED_ERROR)
}

/**
 * Compare two raw JSON documents at token level while preserving object member
 * order and duplicate keys, matching Go's `sameJSONToolTokens`.
 */
export function areJsonToolTokensEqual(leftRaw: string, rightRaw: string): boolean {
  if (!isValidRfc8259Json(leftRaw) || !isValidRfc8259Json(rightRaw)) {
    return false
  }
  return isJsonToolNodeEqual({ raw: leftRaw }, { raw: rightRaw })
}

function findJsonScalarEnd(raw: string, start: number): number {
  for (let offset = start + 1; offset < raw.length; offset += 1) {
    const code = raw.charCodeAt(offset)
    if (
      isJsonWhitespaceCode(code) ||
      code === CODE_COMMA ||
      code === CODE_CLOSE_BRACKET ||
      code === CODE_CLOSE_BRACE
    ) {
      return offset
    }
  }
  return raw.length
}

function findJsonContainerEnd(raw: string, start: number): number {
  let depth = 0
  for (let offset = start; offset < raw.length; offset += 1) {
    const code = raw.charCodeAt(offset)
    if (code === CODE_QUOTE) {
      offset = findJsonStringEnd(raw, offset) - 1
    } else if (code === CODE_OPEN_BRACE || code === CODE_OPEN_BRACKET) {
      depth += 1
    } else if (code === CODE_CLOSE_BRACE || code === CODE_CLOSE_BRACKET) {
      depth -= 1
      if (depth === 0) {
        return offset + 1
      }
    }
  }
  return raw.length
}

function advancePastOptionalComma(raw: string, offset: number): number {
  const nextOffset = skipJsonWhitespace(raw, offset)
  if (nextOffset < raw.length && raw.charCodeAt(nextOffset) === CODE_COMMA) {
    return skipJsonWhitespace(raw, nextOffset + 1)
  }
  return nextOffset
}

function scanObjectMemberSpan(raw: string, keyStart: number): ObjectMemberSpan {
  const keyEnd = findJsonStringEnd(raw, keyStart)
  const colonOffset = skipJsonWhitespace(raw, keyEnd)
  const valueStart = skipJsonWhitespace(raw, colonOffset + 1)
  const valueEnd = findJsonValueEnd(raw, valueStart)
  return {
    keyEnd,
    valueStart,
    valueEnd,
    nextOffset: advancePastOptionalComma(raw, valueEnd),
  }
}

function isJsonScalarSemanticallyEqual(
  kind: JsonValueKind,
  left: JsonValue,
  right: JsonValue,
): boolean {
  switch (kind) {
    case JSON_VALUE_KINDS.NULL:
      return true
    case JSON_VALUE_KINDS.BOOLEAN:
      return trimJsonWhitespace(left.raw) === trimJsonWhitespace(right.raw)
    case JSON_VALUE_KINDS.STRING:
      return decodeStringValue(left) === decodeStringValue(right)
    case JSON_VALUE_KINDS.NUMBER:
      return compareExactNumbers(trimJsonWhitespace(left.raw), trimJsonWhitespace(right.raw)) === 0
    default:
      return false
  }
}

function isJsonArrayEqual(
  left: JsonValue,
  right: JsonValue,
  isElementEqual: (leftItem: JsonValue, rightItem: JsonValue) => boolean,
): boolean {
  const leftItems = readJsonArray(left)
  const rightItems = readJsonArray(right)
  if (leftItems.length !== rightItems.length) {
    return false
  }
  return leftItems.every((leftItem, index) => {
    const rightItem = rightItems[index]
    return rightItem !== undefined && isElementEqual(leftItem, rightItem)
  })
}

function isJsonObjectSemanticallyEqual(left: JsonValue, right: JsonValue): boolean {
  const leftObject = readJsonObject(left)
  const rightObject = readJsonObject(right)
  const leftEntries = Object.entries(leftObject)
  if (leftEntries.length !== Object.keys(rightObject).length) {
    return false
  }
  for (const [key, leftMember] of leftEntries) {
    if (!Object.hasOwn(rightObject, key)) {
      return false
    }
    const rightMember = rightObject[key]
    if (rightMember === undefined || !areValuesSemanticallyEqual(leftMember, rightMember)) {
      return false
    }
  }
  return true
}

function isJsonToolNodeEqual(left: JsonValue, right: JsonValue): boolean {
  const leftKind = classifyJsonKind(left)
  if (leftKind !== classifyJsonKind(right)) {
    return false
  }
  if (leftKind === JSON_VALUE_KINDS.OBJECT) {
    const leftEntries = readJsonObjectEntriesPreservingOrder(left)
    const rightEntries = readJsonObjectEntriesPreservingOrder(right)
    if (leftEntries.length !== rightEntries.length) {
      return false
    }
    return leftEntries.every((leftEntry, index) => {
      const rightEntry = rightEntries[index]
      return (
        rightEntry !== undefined &&
        leftEntry.key === rightEntry.key &&
        isJsonToolNodeEqual(leftEntry.value, rightEntry.value)
      )
    })
  }
  if (leftKind === JSON_VALUE_KINDS.ARRAY) {
    return isJsonArrayEqual(left, right, isJsonToolNodeEqual)
  }
  return isJsonScalarSemanticallyEqual(leftKind, left, right)
}
