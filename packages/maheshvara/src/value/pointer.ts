/**
 * RFC 6901 JSON Pointer parsing, escaping, immutable read/set/delete operations
 * directly over raw {@link JsonValue} trees.
 */

import { encodeCanonicalArray, encodeCanonicalObject } from './canonical-json.ts'
import {
  ABSENT_VALUE,
  ABSENT_VALUE_OMISSION_ERROR,
  assignJsonField,
  isAbsentValue,
  isArrayValue,
  isObjectValue,
  type JsonObject,
  type JsonValue,
} from './raw-value.ts'
import { readJsonArray, readJsonObject, scanArrayMember, scanObjectMember } from './scanner.ts'

const CANONICAL_ARRAY_INDEX_PATTERN = /^(?:0|[1-9][0-9]*)$/

const POINTER_SEPARATOR = '/'
const POINTER_ESCAPE_CHAR = '~'
const POINTER_ESCAPED_TILDE = '~0'
const POINTER_ESCAPED_SLASH = '~1'
const POINTER_ESCAPE_TILDE_CODE = '0'
const POINTER_ESCAPE_SLASH_CODE = '1'

const SCALAR_TRAVERSAL_ERROR = 'JSON pointer traverses a scalar'
const INVALID_ARRAY_INDEX_ERROR = 'invalid array index in JSON pointer'
const INVALID_POINTER_PREFIX_ERROR = 'invalid JSON pointer: must be empty or start with "/"'
const INVALID_POINTER_BASE_ERROR = 'invalid JSON pointer: base must be empty or start with "/"'
const MISSING_PARENT_CONTAINER_ERROR = 'cannot set value at pointer: missing parent container'
const ARRAY_INDEX_OUT_OF_BOUNDS_ERROR = 'JSON pointer array index out of bounds'

/** Escape a single RFC 6901 reference token (`~` -> `~0`, `/` -> `~1`). */
export function escapeJsonPointerToken(token: string): string {
  return token
    .replaceAll(POINTER_ESCAPE_CHAR, POINTER_ESCAPED_TILDE)
    .replaceAll(POINTER_SEPARATOR, POINTER_ESCAPED_SLASH)
}

/** Unescape a single RFC 6901 reference token (`~1` -> `/`, `~0` -> `~`). */
export function unescapeJsonPointerToken(token: string): string {
  let output = ''
  for (let index = 0; index < token.length; index += 1) {
    const character = token.charAt(index)
    if (character !== POINTER_ESCAPE_CHAR) {
      output += character
      continue
    }
    const next = token.charAt(index + 1)
    if (next === POINTER_ESCAPE_TILDE_CODE) {
      output += POINTER_ESCAPE_CHAR
      index += 1
    } else if (next === POINTER_ESCAPE_SLASH_CODE) {
      output += POINTER_SEPARATOR
      index += 1
    } else {
      throw new Error(`invalid JSON pointer escape in token "${token}"`)
    }
  }
  return output
}

/**
 * Parse an RFC 6901 JSON Pointer string into unescaped reference tokens.
 * `""` returns an empty segment list referencing the root document.
 */
export function parseJsonPointer(pointer: string): readonly string[] {
  if (pointer === '') {
    return []
  }
  if (!pointer.startsWith(POINTER_SEPARATOR)) {
    throw new Error(INVALID_POINTER_PREFIX_ERROR)
  }
  return pointer.slice(1).split(POINTER_SEPARATOR).map(unescapeJsonPointerToken)
}

/** Append unescaped reference segments onto an RFC 6901 base pointer string. */
export function joinJsonPointers(basePointer: string, segments: readonly string[]): string {
  if (basePointer !== '' && !basePointer.startsWith(POINTER_SEPARATOR)) {
    throw new Error(INVALID_POINTER_BASE_ERROR)
  }
  if (segments.length === 0) {
    return basePointer
  }
  const suffix = segments
    .map((segment) => `${POINTER_SEPARATOR}${escapeJsonPointerToken(segment)}`)
    .join('')
  return `${basePointer}${suffix}`
}

/**
 * Read the {@link JsonValue} at an RFC 6901 pointer.
 * Missing object keys, out-of-bounds array indices, and paths beneath absent values
 * return {@link ABSENT_VALUE}; traversing through a scalar throws.
 */
export function readValueAtPointer(root: JsonValue, pointer: string): JsonValue {
  const segments = parseJsonPointer(pointer)
  let current = root
  for (const segment of segments) {
    if (isAbsentValue(current)) {
      return ABSENT_VALUE
    }
    if (isObjectValue(current)) {
      current = scanObjectMember(current, segment)
      continue
    }
    if (!isArrayValue(current)) {
      throw new Error(SCALAR_TRAVERSAL_ERROR)
    }
    const index = parseCanonicalArrayIndex(segment)
    current = scanArrayMember(current, index)
  }
  return current
}

/**
 * Immutably set `newValue` at an RFC 6901 pointer, returning a new canonical {@link JsonValue}.
 * Rejects absent `newValue`, scalar traversal, missing parent containers, and invalid array indices.
 */
export function setValueAtPointer(
  root: JsonValue,
  pointer: string,
  newValue: JsonValue,
): JsonValue {
  if (isAbsentValue(newValue)) {
    throw new Error(ABSENT_VALUE_OMISSION_ERROR)
  }
  const segments = parseJsonPointer(pointer)
  if (segments.length === 0) {
    return newValue
  }
  return setAtSegments(root, segments, 0, newValue)
}

/**
 * Immutably delete the value at an RFC 6901 pointer.
 * Missing keys, out-of-bounds indices, and absent paths return `root` unchanged.
 * Deleting the root pointer `""` returns {@link ABSENT_VALUE}.
 */
export function deleteValueAtPointer(root: JsonValue, pointer: string): JsonValue {
  const segments = parseJsonPointer(pointer)
  if (segments.length === 0) {
    return ABSENT_VALUE
  }
  return deleteAtSegments(root, segments, 0)
}

function parseCanonicalArrayIndex(token: string): number {
  if (!CANONICAL_ARRAY_INDEX_PATTERN.test(token)) {
    throw new Error(INVALID_ARRAY_INDEX_ERROR)
  }
  const index = Number(token)
  if (!Number.isSafeInteger(index)) {
    throw new Error(INVALID_ARRAY_INDEX_ERROR)
  }
  return index
}

function getOwnJsonField(object: JsonObject, key: string): JsonValue | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined
}

function setAtSegments(
  current: JsonValue,
  segments: readonly string[],
  depth: number,
  newValue: JsonValue,
): JsonValue {
  const segment = segments[depth]
  if (segment === undefined) {
    return newValue
  }
  if (isAbsentValue(current)) {
    throw new Error(MISSING_PARENT_CONTAINER_ERROR)
  }
  const isLeaf = depth === segments.length - 1

  if (isObjectValue(current)) {
    const object = readJsonObject(current)
    const nextValue = isLeaf
      ? newValue
      : setAtSegments(
          getOwnJsonField(object, segment) ?? ABSENT_VALUE,
          segments,
          depth + 1,
          newValue,
        )
    assignJsonField(object, segment, nextValue)
    return encodeCanonicalObject(object)
  }

  if (!isArrayValue(current)) {
    throw new Error(SCALAR_TRAVERSAL_ERROR)
  }
  const index = parseCanonicalArrayIndex(segment)
  const items = [...readJsonArray(current)]
  if (index >= items.length) {
    throw new RangeError(ARRAY_INDEX_OUT_OF_BOUNDS_ERROR)
  }
  if (isLeaf) {
    items[index] = newValue
    return encodeCanonicalArray(items)
  }
  const existing = items[index]
  if (existing === undefined) {
    throw new RangeError(ARRAY_INDEX_OUT_OF_BOUNDS_ERROR)
  }
  items[index] = setAtSegments(existing, segments, depth + 1, newValue)
  return encodeCanonicalArray(items)
}

function deleteAtSegments(
  current: JsonValue,
  segments: readonly string[],
  depth: number,
): JsonValue {
  const segment = segments[depth]
  if (segment === undefined || isAbsentValue(current)) {
    return current
  }
  const isLeaf = depth === segments.length - 1

  if (isObjectValue(current)) {
    const object = readJsonObject(current)
    const child = getOwnJsonField(object, segment)
    if (child === undefined) {
      return current
    }
    if (isLeaf) {
      delete object[segment]
      return encodeCanonicalObject(object)
    }
    const updated = deleteAtSegments(child, segments, depth + 1)
    if (updated === child) {
      return current
    }
    assignJsonField(object, segment, updated)
    return encodeCanonicalObject(object)
  }

  if (!isArrayValue(current)) {
    throw new Error(SCALAR_TRAVERSAL_ERROR)
  }
  const index = parseCanonicalArrayIndex(segment)
  const items = [...readJsonArray(current)]
  if (index >= items.length) {
    return current
  }
  if (isLeaf) {
    items.splice(index, 1)
    return encodeCanonicalArray(items)
  }
  const child = items[index]
  if (child === undefined) {
    return current
  }
  const updated = deleteAtSegments(child, segments, depth + 1)
  if (updated === child) {
    return current
  }
  items[index] = updated
  return encodeCanonicalArray(items)
}
