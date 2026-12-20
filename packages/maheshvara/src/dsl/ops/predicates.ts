/**
 * Runtime helpers for DSL 3 predicate, comparison, numeric, cast, and digest ops:
 * `exists`, `present`, `type`, `is_integer`, `is_integral`, `integer`, `equal`,
 * `equal_text`, `all`, `any`, `not`, `cast`, `json_digest`.
 */

import { IssueCode } from '../../core/index.ts'
import {
  classifyValueType,
  createJsonLeaf,
  decodeStringValue,
  encodeStringValue,
  hashSemanticJsonDigest,
  INT64_MAX,
  INT64_MIN,
  isAbsentOutputNode,
  isIntegralJsonNumber,
  isLosslessInt64JsonNumber,
  isStringValue,
  type JsonOutputNode,
  type JsonSchemaType,
  type JsonValue,
  parseRawJsonValue,
} from '../../value/index.ts'
import { createDslError, OMITTED_OUTPUT } from '../types.ts'
import {
  areOutputsSemanticallyEqual,
  booleanOutput,
  classifyOutputKind,
  integerOutput,
  isNullOutputNode,
  outputToValue,
  readOutputArrayItems,
  readOutputBoolean,
  readOutputInt64,
  readOutputString,
  stringOutput,
} from './helpers.ts'

const INT_OP_ADD = 'add'
const INT_OP_SUBTRACT = 'subtract'
const INT_OP_MULTIPLY = 'multiply'
const INT_OP_DIVIDE = 'divide'
const INT_OP_REMAINDER = 'remainder'
const INT_OP_LT = 'lt'
const INT_OP_LTE = 'lte'
const INT_OP_GT = 'gt'
const INT_OP_GTE = 'gte'
const ZERO_INT64 = 0n
const NEG_ONE_INT64 = -1n

/** Evaluate `exists` (explicit null, false, zero count as present). */
export function executeExists(operand: JsonOutputNode): JsonOutputNode {
  return booleanOutput(!isAbsentOutputNode(operand))
}

/** Evaluate `present` (absent and explicit null both return false). */
export function executePresent(operand: JsonOutputNode): JsonOutputNode {
  return booleanOutput(!isAbsentOutputNode(operand) && !isNullOutputNode(operand))
}

/** Evaluate `type` returning one of missing/null/string/array/object/boolean/number. */
export function executeType(operand: JsonOutputNode): JsonOutputNode {
  const kind = classifyOutputKind(operand)
  return stringOutput(kind === 'integer' ? 'number' : kind)
}

/** Evaluate `is_integer` (exact int64 JSON number check). */
export function executeIsInteger(operand: JsonOutputNode): JsonOutputNode {
  const kind = classifyOutputKind(operand)
  if ((kind !== 'number' && kind !== 'integer') || operand.kind !== 'leaf') {
    return booleanOutput(false)
  }
  return booleanOutput(isLosslessInt64JsonNumber(operand.value.raw))
}

/** Evaluate `is_integral` (mathematically integral JSON number including arbitrary precision). */
export function executeIsIntegral(operand: JsonOutputNode): JsonOutputNode {
  const kind = classifyOutputKind(operand)
  if ((kind !== 'number' && kind !== 'integer') || operand.kind !== 'leaf') {
    return booleanOutput(false)
  }
  return booleanOutput(isIntegralJsonNumber(operand.value.raw))
}

/** Evaluate checked int64 `integer` arithmetic/comparison operations. */
export function executeInteger(
  operation: string,
  operands: readonly JsonOutputNode[],
  path: string,
): JsonOutputNode {
  const values = operands.map((operand) => readOutputInt64(operand, path))
  if (operation === INT_OP_ADD) {
    let sum = ZERO_INT64
    for (const operandValue of values) {
      sum += operandValue
      assertInt64Range(sum, path)
    }
    return integerOutput(sum)
  }
  const [left, right] = values
  if (left === undefined || right === undefined) {
    throw createDslError(
      IssueCode.INVALID_INPUT,
      path,
      `integer ${operation} requires exactly two operands`,
    )
  }
  switch (operation) {
    case INT_OP_SUBTRACT: {
      const result = left - right
      assertInt64Range(result, path)
      return integerOutput(result)
    }
    case INT_OP_MULTIPLY: {
      const result = left * right
      assertInt64Range(result, path)
      return integerOutput(result)
    }
    case INT_OP_DIVIDE: {
      if (right === ZERO_INT64) {
        throw createDslError(IssueCode.INVALID_INPUT, path, 'integer division by zero')
      }
      if (left === INT64_MIN && right === NEG_ONE_INT64) {
        throw createDslError(IssueCode.INVALID_INPUT, path, 'integer overflow')
      }
      return integerOutput(left / right)
    }
    case INT_OP_REMAINDER: {
      if (right === ZERO_INT64) {
        throw createDslError(IssueCode.INVALID_INPUT, path, 'integer remainder by zero')
      }
      if (left === INT64_MIN && right === NEG_ONE_INT64) {
        throw createDslError(IssueCode.INVALID_INPUT, path, 'integer overflow')
      }
      return integerOutput(left % right)
    }
    case INT_OP_LT:
      return booleanOutput(left < right)
    case INT_OP_LTE:
      return booleanOutput(left <= right)
    case INT_OP_GT:
      return booleanOutput(left > right)
    case INT_OP_GTE:
      return booleanOutput(left >= right)
    default:
      throw createDslError(
        IssueCode.INVALID_INPUT,
        path,
        `unsupported integer operation "${operation}"`,
      )
  }
}

function assertInt64Range(value: bigint, path: string): void {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'integer overflow')
  }
}

/** Evaluate `equal` using exact semantic JSON equality. */
export function executeEqual(left: JsonOutputNode, right: JsonOutputNode): JsonOutputNode {
  return booleanOutput(areOutputsSemanticallyEqual(left, right))
}

/**
 * Evaluate `equal_text` comparing strings or string arrays as streaming text
 * sequences without allocating a concatenated buffer (matching Go `equalTextParts`).
 */
export function executeEqualText(
  left: JsonOutputNode,
  right: JsonOutputNode,
  path: string,
): JsonOutputNode {
  const leftParts = readTextParts(left, path)
  const rightParts = readTextParts(right, path)
  return booleanOutput(areTextPartStreamsEqual(leftParts, rightParts))
}

function areTextPartStreamsEqual(
  leftParts: readonly string[],
  rightParts: readonly string[],
): boolean {
  let leftIndex = 0
  let rightIndex = 0
  let leftChunk = ''
  let rightChunk = ''
  while (true) {
    while (leftChunk.length === 0 && leftIndex < leftParts.length) {
      leftChunk = leftParts[leftIndex] ?? ''
      leftIndex++
    }
    while (rightChunk.length === 0 && rightIndex < rightParts.length) {
      rightChunk = rightParts[rightIndex] ?? ''
      rightIndex++
    }
    if (leftChunk.length === 0 || rightChunk.length === 0) {
      return leftChunk === rightChunk
    }
    const compareLength = Math.min(leftChunk.length, rightChunk.length)
    if (leftChunk.slice(0, compareLength) !== rightChunk.slice(0, compareLength)) {
      return false
    }
    leftChunk = leftChunk.slice(compareLength)
    rightChunk = rightChunk.slice(compareLength)
  }
}

function readTextParts(node: JsonOutputNode, path: string): string[] {
  const kind = classifyOutputKind(node)
  if (kind === 'string') {
    return [readOutputString(node, path)]
  }
  if (kind === 'array') {
    return readOutputArrayItems(node, path).map((item) => readOutputString(item, path))
  }
  throw createDslError(
    IssueCode.INVALID_INPUT,
    path,
    'equal_text operands must be strings or arrays of strings',
  )
}

/** Evaluate `all` (strict boolean conjunction). */
export function executeAll(operands: readonly JsonOutputNode[], path: string): JsonOutputNode {
  for (const operand of operands) {
    if (!readOutputBoolean(operand, path)) {
      return booleanOutput(false)
    }
  }
  return booleanOutput(true)
}

/** Evaluate `any` (strict boolean disjunction). */
export function executeAny(operands: readonly JsonOutputNode[], path: string): JsonOutputNode {
  for (const operand of operands) {
    if (readOutputBoolean(operand, path)) {
      return booleanOutput(true)
    }
  }
  return booleanOutput(false)
}

/** Evaluate `not` (strict boolean negation). */
export function executeNot(operand: JsonOutputNode, path: string): JsonOutputNode {
  return booleanOutput(!readOutputBoolean(operand, path))
}

/** Evaluate `cast` enforcing lossless scalar conversion rules matching Go `castValue`. */
export function executeCast(
  operand: JsonOutputNode,
  target: JsonSchemaType,
  path: string,
): JsonOutputNode {
  if (isAbsentOutputNode(operand) || isNullOutputNode(operand)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'cannot cast absent or null scalar')
  }
  if (operand.kind !== 'leaf') {
    throw createDslError(
      IssueCode.INVALID_INPUT,
      path,
      `unsupported or lossy scalar conversion to ${target}`,
    )
  }
  const value = operand.value
  const kind = classifyValueType(value)
  const isNumeric = kind === 'number' || kind === 'integer'
  const isInt64 = isNumeric && isLosslessInt64JsonNumber(value.raw)
  if (
    (target === 'string' && kind === 'string') ||
    (target === 'boolean' && kind === 'boolean') ||
    (target === 'number' && isNumeric) ||
    (target === 'integer' && isInt64)
  ) {
    return operand
  }
  if (target === 'string' && (isNumeric || kind === 'boolean')) {
    return createJsonLeaf(encodeStringValue(value.raw.trim()))
  }
  if (kind === 'string' && isStringValue(value)) {
    const converted = castStringScalar(decodeStringValue(value), target, path)
    if (converted !== undefined) {
      return converted
    }
  }
  throw createDslError(
    IssueCode.INVALID_INPUT,
    path,
    `unsupported or lossy scalar conversion to ${target}`,
  )
}

function castStringScalar(
  text: string,
  target: JsonSchemaType,
  path: string,
): JsonOutputNode | undefined {
  if (target === 'boolean') {
    if (text === 'true') {
      return booleanOutput(true)
    }
    if (text === 'false') {
      return booleanOutput(false)
    }
    throw createDslError(IssueCode.INVALID_INPUT, path, 'boolean strings must be true or false')
  }
  let parsed: JsonValue
  try {
    parsed = parseRawJsonValue(text)
  } catch (error) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'invalid numeric string', {
      cause: error,
    })
  }
  const parsedKind = classifyValueType(parsed)
  const isParsedNumeric = parsedKind === 'number' || parsedKind === 'integer'
  const isParsedInt64 = isParsedNumeric && isLosslessInt64JsonNumber(parsed.raw)
  if ((target === 'integer' && isParsedInt64) || (target === 'number' && isParsedNumeric)) {
    return createJsonLeaf(parsed)
  }
  return undefined
}

/** Evaluate `json_digest` hashing a present JSON value by exact semantic content. */
export function executeJsonDigest(operand: JsonOutputNode): JsonOutputNode {
  if (isAbsentOutputNode(operand)) {
    return OMITTED_OUTPUT
  }
  return stringOutput(hashSemanticJsonDigest(outputToValue(operand)))
}
