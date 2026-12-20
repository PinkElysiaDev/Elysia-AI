/**
 * Runtime helpers for DSL 3 container ops:
 * `object`, `array`, `length`, `project`, `keys`, `entries`, `from_entries`,
 * `merge`, `merge_deep`, `concat`, `sort`, `associate`, `check_fields`, `pointer_join`.
 */

import { IssueCode } from '../../core/index.ts'
import {
  compareExactNumbers,
  compareUtf8Bytes,
  createJsonArrayOutput,
  createJsonObjectOutput,
  decodeBooleanValue,
  escapeJsonPointerToken,
  isAbsentOutputNode,
  type JsonOutputNode,
  type JsonOutputObjectField,
  type JsonValue,
  renderJsonOutput,
} from '../../value/index.ts'
import type { DslFieldDiagnostic } from '../ast.ts'
import {
  type CompiledObjectFieldCheck,
  chargeDepth,
  chargeStep,
  createDslError,
  type EvaluationBudget,
} from '../types.ts'
import {
  areOutputsSemanticallyEqual,
  classifyOutputKind,
  findObjectFieldValue,
  mapToSortedObjectOutput,
  outputToValue,
  readOutputArrayItems,
  readOutputAtPointer,
  readOutputObjectFields,
  readOutputString,
  safeIntOutput,
  stringOutput,
} from './helpers.ts'

const ENTRY_KEY_FIELD = 'key'
const ENTRY_VALUE_FIELD = 'value'
const POLICY_PRESERVE = 'preserve'
const POLICY_FIRST = 'first'
const POLICY_LAST = 'last'
const POLICY_REJECT = 'reject'
const POLICY_IDENTICAL = 'identical'
const POLICY_INCLUDE = 'include'

function buildEntryObject(key: string, value: JsonOutputNode): JsonOutputNode {
  return createJsonObjectOutput([
    { key: ENTRY_KEY_FIELD, value: stringOutput(key) },
    { key: ENTRY_VALUE_FIELD, value },
  ])
}

/** Evaluate `length` counting array members without encoding them. */
export function executeLength(operand: JsonOutputNode, path: string): JsonOutputNode {
  return safeIntOutput(readOutputArrayItems(operand, path).length)
}

/** Evaluate `keys` returning sorted unique decoded key strings. */
export function executeKeys(operand: JsonOutputNode, path: string): JsonOutputNode {
  const seen = new Set<string>()
  for (const field of readOutputObjectFields(operand, path)) {
    seen.add(field.key)
  }
  return createJsonArrayOutput(Array.from(seen).sort(compareUtf8Bytes).map(stringOutput))
}

/** Evaluate `entries` (sorted+folded by default, or original order+dups with `preserve`). */
export function executeEntries(
  operand: JsonOutputNode,
  policy: string,
  path: string,
): JsonOutputNode {
  const fields = readOutputObjectFields(operand, path)
  if (policy === POLICY_PRESERVE) {
    return createJsonArrayOutput(fields.map((field) => buildEntryObject(field.key, field.value)))
  }
  const folded = new Map<string, JsonOutputNode>()
  for (const field of fields) {
    folded.set(field.key, field.value)
  }
  const items: JsonOutputNode[] = []
  for (const key of Array.from(folded.keys()).sort(compareUtf8Bytes)) {
    const entryValue = folded.get(key)
    if (entryValue !== undefined) {
      items.push(buildEntryObject(key, entryValue))
    }
  }
  return createJsonArrayOutput(items)
}

/** Evaluate `from_entries` enforcing `reject`, `identical`, `first`, or `last` duplicate policy. */
export function executeFromEntries(
  operand: JsonOutputNode,
  policy: string,
  onConflict: DslFieldDiagnostic | undefined,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const entries = readOutputArrayItems(operand, path)
  const result = new Map<string, JsonOutputNode>()
  const rawCache = new Map<string, string>()

  for (const entry of entries) {
    chargeStep(budget, path)
    const entryFields = readOutputObjectFields(entry, path)
    const keyNode = findObjectFieldValue(entryFields, ENTRY_KEY_FIELD)
    const valueNode = findObjectFieldValue(entryFields, ENTRY_VALUE_FIELD)
    if (keyNode === undefined) {
      throw createDslError(IssueCode.INVALID_INPUT, path, 'from_entries entry requires a key')
    }
    const key = readOutputString(keyNode, path)
    if (valueNode === undefined || isAbsentOutputNode(valueNode)) {
      throw createDslError(IssueCode.INVALID_INPUT, path, 'from_entries entry requires a value')
    }
    insertFromEntriesValue(result, rawCache, key, valueNode, policy, onConflict, path)
  }
  return mapToSortedObjectOutput(result)
}

function insertFromEntriesValue(
  result: Map<string, JsonOutputNode>,
  rawCache: Map<string, string>,
  key: string,
  valueNode: JsonOutputNode,
  policy: string,
  onConflict: DslFieldDiagnostic | undefined,
  path: string,
): void {
  const existing = result.get(key)
  if (existing !== undefined) {
    if (policy === POLICY_FIRST) {
      return
    }
    if (policy === POLICY_LAST) {
      result.set(key, valueNode)
      return
    }
    if (policy === POLICY_REJECT) {
      throw createConflictError(
        onConflict,
        `/${escapeJsonPointerToken(key)}`,
        'duplicate entry key',
        path,
      )
    }
    if (policy === POLICY_IDENTICAL) {
      const prevRaw = rawCache.get(key) ?? renderJsonOutput(existing).raw
      const nextRaw = renderJsonOutput(valueNode).raw
      if (prevRaw !== nextRaw) {
        throw createConflictError(
          onConflict,
          `/${escapeJsonPointerToken(key)}`,
          'duplicate entry values differ',
          path,
        )
      }
      return
    }
  }
  result.set(key, valueNode)
  if (policy === POLICY_IDENTICAL) {
    rawCache.set(key, renderJsonOutput(valueNode).raw)
  }
}

/** Evaluate `project` keeping or dropping declared object keys while preserving nulls. */
export function executeProject(
  operand: JsonOutputNode,
  sortedKeys: readonly string[],
  policy: string,
  path: string,
): JsonOutputNode {
  const keySet = new Set(sortedKeys)
  const isInclude = policy === POLICY_INCLUDE
  const selectedFields = new Map<string, JsonOutputNode>()
  for (const field of readOutputObjectFields(operand, path)) {
    const isSelected = keySet.has(field.key)
    if (isInclude ? isSelected : !isSelected) {
      selectedFields.set(field.key, field.value)
    }
  }
  return mapToSortedObjectOutput(selectedFields)
}

/** Evaluate `merge` with `reject`, `first`, or `last` collision policy. */
export function executeMerge(
  operands: readonly JsonOutputNode[],
  policy: string,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const merged = new Map<string, JsonOutputNode>()
  for (const operand of operands) {
    for (const field of readOutputObjectFields(operand, path)) {
      chargeStep(budget, path)
      if (merged.has(field.key)) {
        if (policy === POLICY_REJECT) {
          throw createDslError(
            IssueCode.INVALID_INPUT,
            path,
            `duplicate merged object key "${field.key}"`,
          )
        }
        if (policy === POLICY_FIRST) {
          continue
        }
      }
      merged.set(field.key, field.value)
    }
  }
  return mapToSortedObjectOutput(merged)
}

/**
 * Evaluate `merge_deep` recursively unioning objects. Overlapping non-object
 * values always conflict (even when equal), arrays are atomic, and optional
 * `onConflict` classifies the rejection.
 */
export function executeMergeDeep(
  operands: readonly JsonOutputNode[],
  onConflict: DslFieldDiagnostic | undefined,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const merged = mergeDeepFields(operands, '', 1, onConflict, budget, path)
  return mapToSortedObjectOutput(merged)
}

function mergeDeepFields(
  operands: readonly JsonOutputNode[],
  pointerPrefix: string,
  depth: number,
  onConflict: DslFieldDiagnostic | undefined,
  budget: EvaluationBudget,
  evalPath: string,
): Map<string, JsonOutputNode> {
  chargeDepth(budget, depth, evalPath)
  const fields = new Map<string, JsonOutputNode>()
  for (const operand of operands) {
    for (const field of readOutputObjectFields(operand, evalPath)) {
      chargeStep(budget, evalPath)
      const previous = fields.get(field.key)
      if (previous !== undefined) {
        const childPath = `${pointerPrefix}/${escapeJsonPointerToken(field.key)}`
        if (
          classifyOutputKind(previous) !== 'object' ||
          classifyOutputKind(field.value) !== 'object'
        ) {
          throw createConflictError(
            onConflict,
            childPath,
            `deep object merge conflicts at ${childPath}`,
            evalPath,
          )
        }
        const child = mergeDeepFields(
          [previous, field.value],
          childPath,
          depth + 1,
          onConflict,
          budget,
          evalPath,
        )
        fields.set(field.key, mapToSortedObjectOutput(child))
      } else {
        fields.set(field.key, field.value)
      }
    }
  }
  return fields
}

/** Evaluate `concat` concatenating ordered arrays. */
export function executeConcat(
  operands: readonly JsonOutputNode[],
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const items: JsonOutputNode[] = []
  for (const operand of operands) {
    for (const item of readOutputArrayItems(operand, path)) {
      chargeStep(budget, path)
      items.push(item)
    }
  }
  return createJsonArrayOutput(items)
}

/** Evaluate `sort` stably ordering array items by a declared scalar JSON pointer. */
export function executeSort(
  operand: JsonOutputNode,
  pointer: readonly string[],
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const items = readOutputArrayItems(operand, path)
  const keyed = items.map((item, index) => {
    chargeStep(budget, path)
    const keyNode = readOutputAtPointer(item, pointer)
    const rawKind = classifyOutputKind(keyNode)
    const kind = rawKind === 'integer' ? 'number' : rawKind
    if (kind === 'object' || kind === 'array') {
      throw createDslError(IssueCode.INVALID_INPUT, path, 'sort key must be a scalar value')
    }
    return { item, index, keyNode, kind }
  })
  const presentKinds = new Set(
    keyed
      .filter((entry) => entry.kind !== 'missing' && entry.kind !== 'null')
      .map((entry) => entry.kind),
  )
  if (presentKinds.size > 1) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'sort keys must share a single scalar type')
  }
  keyed.sort((left, right) => {
    const comparison = compareSortKeys(left.keyNode, left.kind, right.keyNode, right.kind)
    return comparison !== 0 ? comparison : left.index - right.index
  })
  return createJsonArrayOutput(keyed.map((entry) => entry.item))
}

function compareSortKeys(
  leftNode: JsonOutputNode,
  leftKind: string,
  rightNode: JsonOutputNode,
  rightKind: string,
): number {
  const isLeftAbsent = leftKind === 'missing' || leftKind === 'null'
  const isRightAbsent = rightKind === 'missing' || rightKind === 'null'
  if (isLeftAbsent || isRightAbsent) {
    if (isLeftAbsent && isRightAbsent) {
      return leftKind === rightKind ? 0 : leftKind === 'missing' ? -1 : 1
    }
    return isLeftAbsent ? -1 : 1
  }
  if (leftKind === 'string') {
    return compareUtf8Bytes(readOutputString(leftNode), readOutputString(rightNode))
  }
  if (leftKind === 'number') {
    const leftValue: JsonValue = outputToValue(leftNode)
    const rightValue: JsonValue = outputToValue(rightNode)
    return compareExactNumbers(leftValue.raw, rightValue.raw) ?? 0
  }
  if (leftKind === 'boolean') {
    const isLeftTrue = leftNode.kind === 'leaf' ? decodeBooleanValue(leftNode.value) : false
    const isRightTrue = rightNode.kind === 'leaf' ? decodeBooleanValue(rightNode.value) : false
    return Number(isLeftTrue) - Number(isRightTrue)
  }
  return areOutputsSemanticallyEqual(leftNode, rightNode) ? 0 : -1
}

/** Evaluate `associate` indexing items by a unique string identity at `pointer`. */
export function executeAssociate(
  operand: JsonOutputNode,
  pointer: readonly string[],
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const indexedItems = new Map<string, JsonOutputNode>()
  for (const item of readOutputArrayItems(operand, path)) {
    chargeStep(budget, path)
    const keyNode = readOutputAtPointer(item, pointer)
    const key = readOutputString(keyNode, path)
    if (key.length === 0) {
      throw createDslError(IssueCode.INVALID_INPUT, path, 'associate key must be a nonempty string')
    }
    if (indexedItems.has(key)) {
      throw createDslError(IssueCode.INVALID_INPUT, path, `duplicate associate key "${key}"`)
    }
    indexedItems.set(key, item)
  }
  return mapToSortedObjectOutput(indexedItems)
}

/** Evaluate `check_fields` rejecting the first unknown member or leaf using `onUnknown`. */
export function executeCheckFields(
  operand: JsonOutputNode,
  check: CompiledObjectFieldCheck,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const fields = readOutputObjectFields(operand, path)
  for (const field of fields) {
    chargeStep(budget, path)
    if (isFieldAllowed(check, field.key)) {
      continue
    }
    let rejectPath = `${check.diagnostic.pathPrefix}/${escapeJsonPointerToken(field.key)}`
    if (check.isLeaf) {
      rejectPath = findFirstLeafPath(rejectPath, field.value, budget, path)
    }
    throw createDslError(check.diagnostic.code as IssueCode, rejectPath, check.diagnostic.reason, {
      stage: check.diagnostic.stage,
      suggestion: check.diagnostic.suggestion,
    })
  }
  return operand
}

function isFieldAllowed(check: CompiledObjectFieldCheck, key: string): boolean {
  if (check.keys.has(key)) {
    return true
  }
  for (const prefix of check.prefixes) {
    if (key.startsWith(prefix)) {
      return true
    }
  }
  return false
}

function findFirstLeafPath(
  basePath: string,
  node: JsonOutputNode,
  budget: EvaluationBudget,
  evalPath: string,
): string {
  let currentPath = basePath
  let current = node
  while (classifyOutputKind(current) === 'object') {
    chargeStep(budget, evalPath)
    const [first] = readOutputObjectFields(current, evalPath)
    if (first === undefined) {
      break
    }
    currentPath = `${currentPath}/${escapeJsonPointerToken(first.key)}`
    current = first.value
  }
  return currentPath
}

/** Evaluate `pointer_join` appending RFC 6901-escaped segments onto `prefix`. */
export function executePointerJoin(
  prefixNode: JsonOutputNode,
  segmentNodes: readonly JsonOutputNode[],
  path: string,
): JsonOutputNode {
  let result = readOutputString(prefixNode, path)
  for (const segment of segmentNodes) {
    result += `/${escapeJsonPointerToken(readOutputString(segment, path))}`
  }
  return stringOutput(result)
}

/** Construct an object output omitting only absent (`OMITTED_OUTPUT`) fields. */
export function buildObjectOutput(fields: readonly JsonOutputObjectField[]): JsonOutputNode {
  const present: JsonOutputObjectField[] = []
  for (const field of fields) {
    if (!isAbsentOutputNode(field.value)) {
      present.push(field)
    }
  }
  return createJsonObjectOutput(present)
}

function createConflictError(
  diagnostic: DslFieldDiagnostic | undefined,
  conflictPointer: string,
  fallbackReason: string,
  evalPath: string,
): Error {
  if (diagnostic !== undefined) {
    return createDslError(
      diagnostic.code as IssueCode,
      `${diagnostic.pathPrefix}${conflictPointer}`,
      diagnostic.reason,
      { stage: diagnostic.stage, suggestion: diagnostic.suggestion },
    )
  }
  return createDslError(IssueCode.INVALID_INPUT, evalPath, fallbackReason)
}
