/**
 * Shared runtime conversion and inspection helpers for DSL 3 operation modules.
 */

import { IssueCode } from '../../core/index.ts'
import {
  ABSENT_VALUE,
  areValuesSemanticallyEqual,
  classifyValueType,
  compareUtf8Bytes,
  createJsonLeaf,
  createJsonObjectOutput,
  decodeBooleanValue,
  decodeInt64Value,
  decodeStringValue,
  encodeIntegerValue,
  encodeStringValue,
  escapeJsonPointerToken,
  FALSE_VALUE,
  isAbsentOutputNode,
  isAbsentValue,
  isArrayValue,
  isNullValue,
  isObjectValue,
  isStringValue,
  type JsonOutputNode,
  type JsonOutputObjectField,
  type JsonValue,
  readJsonArray,
  readJsonObjectEntriesPreservingOrder,
  readValueAtPointer,
  renderJsonOutput,
  TRUE_VALUE,
} from '../../value/index.ts'
import { createDslError, OMITTED_OUTPUT } from '../types.ts'

const DEFAULT_EVAL_PATH = '/evaluation'

/** Canonical RFC 6901 nonnegative integer array index pattern. */
export const NON_NEGATIVE_INTEGER_PATTERN = /^(?:0|[1-9][0-9]*)$/

/** Convert a {@link JsonValue} into a {@link JsonOutputNode} (absent -> `OMITTED_OUTPUT`). */
export function valueToOutput(value: JsonValue): JsonOutputNode {
  return isAbsentValue(value) ? OMITTED_OUTPUT : createJsonLeaf(value)
}

/** Materialize a {@link JsonOutputNode} into a raw {@link JsonValue}. */
export function outputToValue(node: JsonOutputNode): JsonValue {
  if (isAbsentOutputNode(node)) {
    return ABSENT_VALUE
  }
  return renderJsonOutput(node)
}

/** Return true when `node` is an explicit JSON `null` leaf. */
export function isNullOutputNode(node: JsonOutputNode): boolean {
  return node.kind === 'leaf' && isNullValue(node.value)
}

/** Find the last value bound to `key` inside ordered object fields, preserving duplicate-last semantics. */
export function findObjectFieldValue(
  fields: readonly JsonOutputObjectField[],
  key: string,
): JsonOutputNode | undefined {
  for (let index = fields.length - 1; index >= 0; index--) {
    const field = fields[index]
    if (field !== undefined && field.key === key) {
      return field.value
    }
  }
  return undefined
}

/** Wrap a JS string into a leaf {@link JsonOutputNode}. */
export function stringOutput(text: string): JsonOutputNode {
  return createJsonLeaf(encodeStringValue(text))
}

/** Wrap a JS boolean into a leaf {@link JsonOutputNode}. */
export function booleanOutput(isTrue: boolean): JsonOutputNode {
  return createJsonLeaf(isTrue ? TRUE_VALUE : FALSE_VALUE)
}

/** Wrap a bigint int64 into a leaf {@link JsonOutputNode}. */
export function integerOutput(value: bigint): JsonOutputNode {
  return createJsonLeaf(encodeIntegerValue(value))
}

/** Wrap a JS safe integer into a leaf {@link JsonOutputNode}. */
export function safeIntOutput(value: number): JsonOutputNode {
  return createJsonLeaf(encodeIntegerValue(BigInt(value)))
}

/** Classify a {@link JsonOutputNode}'s JSON kind without full serialization. */
export function classifyOutputKind(node: JsonOutputNode): string {
  if (isAbsentOutputNode(node)) {
    return 'missing'
  }
  if (node.kind === 'object') {
    return 'object'
  }
  if (node.kind === 'array') {
    return 'array'
  }
  return classifyValueType(node.value)
}

/** Extract a decoded string from a {@link JsonOutputNode}, throwing `INVALID_INPUT` otherwise. */
export function readOutputString(node: JsonOutputNode, path = DEFAULT_EVAL_PATH): string {
  if (isAbsentOutputNode(node) || node.kind !== 'leaf' || !isStringValue(node.value)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected a string')
  }
  return decodeStringValue(node.value)
}

/** Extract a decoded boolean from a {@link JsonOutputNode}, throwing `INVALID_INPUT` otherwise. */
export function readOutputBoolean(node: JsonOutputNode, path = DEFAULT_EVAL_PATH): boolean {
  if (isAbsentOutputNode(node) || node.kind !== 'leaf') {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected a boolean')
  }
  if (node.value.raw === 'true') {
    return true
  }
  if (node.value.raw === 'false') {
    return false
  }
  if (classifyValueType(node.value) !== 'boolean') {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected a boolean')
  }
  return decodeBooleanValue(node.value)
}

/** Extract a decoded int64 bigint from a {@link JsonOutputNode}, throwing `INVALID_INPUT` otherwise. */
export function readOutputInt64(node: JsonOutputNode, path = DEFAULT_EVAL_PATH): bigint {
  if (isAbsentOutputNode(node) || node.kind !== 'leaf') {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an integer')
  }
  const parsed = decodeInt64Value(node.value)
  if (parsed === null) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an int64 integer')
  }
  return parsed
}

/** Extract ordered object fields from a {@link JsonOutputNode} without losing duplicates. */
export function readOutputObjectFields(
  node: JsonOutputNode,
  path = DEFAULT_EVAL_PATH,
): readonly JsonOutputObjectField[] {
  if (isAbsentOutputNode(node)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an object')
  }
  if (node.kind === 'object') {
    return node.fields
  }
  if (node.kind === 'leaf' && isObjectValue(node.value)) {
    return readJsonObjectEntriesPreservingOrder(node.value).map((entry) => ({
      key: entry.key,
      value: createJsonLeaf(entry.value),
    }))
  }
  throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an object')
}

/** Extract array items from a {@link JsonOutputNode}. */
export function readOutputArrayItems(
  node: JsonOutputNode,
  path = DEFAULT_EVAL_PATH,
): readonly JsonOutputNode[] {
  if (isAbsentOutputNode(node)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an array')
  }
  if (node.kind === 'array') {
    return node.items
  }
  if (node.kind === 'leaf' && isArrayValue(node.value)) {
    return readJsonArray(node.value).map((item) => createJsonLeaf(item))
  }
  throw createDslError(IssueCode.INVALID_INPUT, path, 'expected an array')
}

/** Navigate an RFC 6901 pointer through a {@link JsonOutputNode}, preserving missing/null. */
export function readOutputAtPointer(
  node: JsonOutputNode,
  pointer: readonly string[],
): JsonOutputNode {
  let current: JsonOutputNode = node
  for (let index = 0; index < pointer.length; index++) {
    const token = pointer[index]
    if (token === undefined || isAbsentOutputNode(current)) {
      return OMITTED_OUTPUT
    }
    if (current.kind === 'object') {
      const found = findObjectFieldValue(current.fields, token)
      if (found === undefined) {
        return OMITTED_OUTPUT
      }
      current = found
      continue
    }
    if (current.kind === 'array') {
      if (!NON_NEGATIVE_INTEGER_PATTERN.test(token)) {
        return OMITTED_OUTPUT
      }
      const nextItem = current.items[Number(token)]
      if (nextItem === undefined) {
        return OMITTED_OUTPUT
      }
      current = nextItem
      continue
    }
    const tailPointer = `/${pointer.slice(index).map(escapeJsonPointerToken).join('/')}`
    try {
      return valueToOutput(readValueAtPointer(current.value, tailPointer))
    } catch {
      return OMITTED_OUTPUT
    }
  }
  return current
}

/** Compare two {@link JsonOutputNode} values semantically with exact JSON numbers. */
export function areOutputsSemanticallyEqual(left: JsonOutputNode, right: JsonOutputNode): boolean {
  const isLeftAbsent = isAbsentOutputNode(left)
  const isRightAbsent = isAbsentOutputNode(right)
  if (isLeftAbsent || isRightAbsent) {
    return isLeftAbsent && isRightAbsent
  }
  return areValuesSemanticallyEqual(outputToValue(left), outputToValue(right))
}

/** Build a sorted unique object output from a key-value map. */
export function mapToSortedObjectOutput(map: ReadonlyMap<string, JsonOutputNode>): JsonOutputNode {
  const sortedKeys = Array.from(map.keys()).sort(compareUtf8Bytes)
  const fields: JsonOutputObjectField[] = []
  for (const key of sortedKeys) {
    const fieldValue = map.get(key)
    if (fieldValue !== undefined && !isAbsentOutputNode(fieldValue)) {
      fields.push({ key, value: fieldValue })
    }
  }
  return createJsonObjectOutput(fields)
}
