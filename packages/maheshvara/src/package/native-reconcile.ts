/**
 * Three-way native document reconciliation matching Go `native_codec.go`
 * (`reconcileNativeObserved`, `nativeReconciler.merge*`, `matchNativeItems`).
 *
 * When a request or response carries a same-family, same-wireVersion native
 * snapshot, we re-decode `original` to a semantic baseline, re-encode that
 * baseline to `before`, and merge `(original, before, after)` while preserving
 * exact raw JSON tokens (zero IEEE-754 precision loss).
 */

import {
  canPreserveNative,
  IssueCode,
  isScopeCompatible,
  type Limits,
  type Native,
  type ProtocolTarget,
} from '../core/index.ts'
import {
  areValuesSemanticallyEqual,
  encodeCanonicalObject,
  escapeJsonPointerToken,
  isArrayValue,
  isObjectValue,
  type JsonObject,
  type JsonValue,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
} from '../value/index.ts'
import { makePackageError } from './compile-helpers.ts'

const ROOT_PATH = ''
const FALLBACK_ROOT_PATH = '/'
const INITIAL_MERGE_DEPTH = 1
const ARRAY_IDENTITY_FALLBACK_KEY = ''
const UNMATCHED_INDEX = -1

/** Return whether a document-level `native` snapshot is eligible for 3-way reconciliation. */
export function canReconcileNativeDocument(
  isNativePreserveEnabled: boolean,
  native: Native | undefined,
  target: ProtocolTarget,
): native is Native {
  if (!isNativePreserveEnabled || native === undefined || native.source.path !== ROOT_PATH) {
    return false
  }
  const hasCompatibleScope =
    native.source.scope === undefined || isScopeCompatible(native.source.scope, target.scope)
  return canPreserveNative(native.source, target) && hasCompatibleScope
}

/**
 * Reconcile an encoded wire document (`after`) against the original native wire
 * snapshot (`original`) and its re-encoded baseline (`before`).
 */
export function reconcileNativeWire(
  original: JsonValue,
  before: JsonValue,
  after: JsonValue,
  limits: Limits,
  arrayKeys: Readonly<Record<string, string>> = {},
): JsonValue {
  const state: ReconcileState = {
    limits,
    arrayKeys,
    nodesVisited: 0,
  }
  return mergeValues(state, original, before, after, ROOT_PATH, INITIAL_MERGE_DEPTH)
}

interface ReconcileState {
  readonly limits: Limits
  readonly arrayKeys: Readonly<Record<string, string>>
  nodesVisited: number
}

function mergeValues(
  state: ReconcileState,
  original: JsonValue,
  before: JsonValue,
  after: JsonValue,
  path: string,
  depth: number,
): JsonValue {
  state.nodesVisited += 1
  if (depth > state.limits.depth) {
    throw makePackageError(
      IssueCode.LIMIT_EXCEEDED,
      path || FALLBACK_ROOT_PATH,
      `native reconciliation exceeded max depth ${state.limits.depth}`,
    )
  }
  if (state.nodesVisited > state.limits.nodes) {
    throw makePackageError(
      IssueCode.LIMIT_EXCEEDED,
      path || FALLBACK_ROOT_PATH,
      `native reconciliation exceeded max nodes ${state.limits.nodes}`,
    )
  }
  if (areValuesSemanticallyEqual(before, after)) {
    return original
  }
  if (areValuesSemanticallyEqual(original, before)) {
    return after
  }
  if (isObjectValue(original) && isObjectValue(before) && isObjectValue(after)) {
    return mergeObjects(state, original, before, after, path, depth)
  }
  if (isArrayValue(original) && isArrayValue(before) && isArrayValue(after)) {
    return mergeArrays(state, original, before, after, path, depth)
  }
  return after
}

function mergeObjects(
  state: ReconcileState,
  original: JsonValue,
  before: JsonValue,
  after: JsonValue,
  path: string,
  depth: number,
): JsonValue {
  const mergedFields: JsonObject = { ...readJsonObject(original) }
  const oldFields = readJsonObject(before)
  const newFields = readJsonObject(after)

  for (const key of Object.keys(oldFields)) {
    if (!(key in newFields)) {
      delete mergedFields[key]
    }
  }
  for (const key of Object.keys(newFields).sort()) {
    const newValue = newFields[key]
    if (newValue === undefined) continue
    const oldValue = oldFields[key]
    const originalValue = mergedFields[key]
    if (oldValue === undefined || originalValue === undefined) {
      mergedFields[key] = newValue
      continue
    }
    const childPath = `${path}/${escapeJsonPointerToken(key)}`
    mergedFields[key] = mergeValues(state, originalValue, oldValue, newValue, childPath, depth + 1)
  }

  return encodeCanonicalObject(mergedFields)
}

function mergeArrays(
  state: ReconcileState,
  original: JsonValue,
  before: JsonValue,
  after: JsonValue,
  path: string,
  depth: number,
): JsonValue {
  const originalItems = readJsonArray(original)
  const oldItems = readJsonArray(before)
  const newItems = readJsonArray(after)
  if (newItems.length === 0) {
    return after
  }
  if (originalItems.length !== oldItems.length) {
    throw makePackageError(
      IssueCode.UNSUPPORTED_NATIVE,
      path || FALLBACK_ROOT_PATH,
      'decoder/encoder changed native array cardinality; an explicit mapping is required',
    )
  }
  const key = state.arrayKeys[path] ?? ARRAY_IDENTITY_FALLBACK_KEY
  const matchedIndices = matchNativeItems(oldItems, newItems, key, path)
  const mergedRawItems: string[] = []
  for (let index = 0; index < newItems.length; index++) {
    const newItem = newItems[index]
    if (newItem === undefined) continue
    const previousIndex = matchedIndices[index] ?? UNMATCHED_INDEX
    if (previousIndex < 0) {
      mergedRawItems.push(newItem.raw)
      continue
    }
    const originalItem = originalItems[previousIndex]
    const oldItem = oldItems[previousIndex]
    if (originalItem === undefined || oldItem === undefined) {
      mergedRawItems.push(newItem.raw)
      continue
    }
    const merged = mergeValues(state, originalItem, oldItem, newItem, `${path}/${index}`, depth + 1)
    mergedRawItems.push(merged.raw)
  }
  return parseRawJsonValue(`[${mergedRawItems.join(',')}]`)
}

function buildBeforeIdentityLookup(
  before: readonly JsonValue[],
  key: string,
  path: string,
): Map<string, number[]> {
  const lookup = new Map<string, number[]>()
  for (let index = 0; index < before.length; index++) {
    const item = before[index]
    if (item === undefined) continue
    const identity = computeItemIdentity(item, key, path)
    const bucket = lookup.get(identity)
    if (bucket !== undefined) {
      if (key !== ARRAY_IDENTITY_FALLBACK_KEY) {
        throw makePackageError(
          IssueCode.UNSUPPORTED_NATIVE,
          path || FALLBACK_ROOT_PATH,
          'duplicate native array identity',
        )
      }
      bucket.push(index)
    } else {
      lookup.set(identity, [index])
    }
  }
  return lookup
}

function pairUnmatchedItemsInOrder(
  indices: number[],
  unmatched: readonly number[],
  used: ReadonlySet<number>,
  itemCount: number,
): void {
  const unusedBefore: number[] = []
  for (let index = 0; index < itemCount; index++) {
    if (!used.has(index)) {
      unusedBefore.push(index)
    }
  }
  if (unusedBefore.length !== unmatched.length) {
    return
  }
  for (let unmatchedIndex = 0; unmatchedIndex < unmatched.length; unmatchedIndex++) {
    const afterIndex = unmatched[unmatchedIndex]
    const beforeIndex = unusedBefore[unmatchedIndex]
    if (afterIndex !== undefined && beforeIndex !== undefined) {
      indices[afterIndex] = beforeIndex
    }
  }
}

function matchNativeItems(
  before: readonly JsonValue[],
  after: readonly JsonValue[],
  key: string,
  path: string,
): number[] {
  const lookup = buildBeforeIdentityLookup(before, key, path)
  const indices: number[] = Array.from({ length: after.length }, () => UNMATCHED_INDEX)
  const used = new Set<number>()
  const seen = new Set<string>()
  const unmatched: number[] = []

  for (let index = 0; index < after.length; index++) {
    const item = after[index]
    if (item === undefined) continue
    const identity = computeItemIdentity(item, key, path)
    if (key !== ARRAY_IDENTITY_FALLBACK_KEY && seen.has(identity)) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_NATIVE,
        path || FALLBACK_ROOT_PATH,
        'duplicate updated array identity',
      )
    }
    seen.add(identity)
    const matches = lookup.get(identity)
    const previous = matches?.[0]
    if (matches === undefined || previous === undefined) {
      unmatched.push(index)
      continue
    }
    indices[index] = previous
    used.add(previous)
    if (key === ARRAY_IDENTITY_FALLBACK_KEY) {
      matches.shift()
    }
  }

  if (
    key === ARRAY_IDENTITY_FALLBACK_KEY &&
    unmatched.length > 0 &&
    before.length === after.length
  ) {
    pairUnmatchedItemsInOrder(indices, unmatched, used, before.length)
  }

  return indices
}

function computeItemIdentity(item: JsonValue, key: string, path: string): string {
  if (key === ARRAY_IDENTITY_FALLBACK_KEY) {
    return item.raw
  }
  if (!isObjectValue(item)) {
    throw makePackageError(
      IssueCode.UNSUPPORTED_NATIVE,
      path || FALLBACK_ROOT_PATH,
      `native array item must be an object for key "${key}"`,
    )
  }
  const fields = readJsonObject(item)
  const keyValue = fields[key]
  if (keyValue === undefined) {
    throw makePackageError(
      IssueCode.UNSUPPORTED_NATIVE,
      path || FALLBACK_ROOT_PATH,
      `native array item is missing identity key "${key}"`,
    )
  }
  return keyValue.raw
}
