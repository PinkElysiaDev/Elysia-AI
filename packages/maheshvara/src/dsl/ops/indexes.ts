/**
 * Runtime helpers for DSL 3 lexical and persistent index ops:
 * `with_index`, `remember`, `recall`, `forget`, `index_size`, `index_values`.
 */

import { IssueCode } from '../../core/index.ts'
import { measureUtf8ByteLength } from '../../spec/index.ts'
import {
  compactJsonValue,
  createJsonArrayOutput,
  isAbsentOutputNode,
  type JsonOutputNode,
} from '../../value/index.ts'
import {
  chargeBufferBytes,
  chargeStateItems,
  createDslError,
  type DslIndexStore,
  type EvaluationBudget,
  OMITTED_OUTPUT,
} from '../types.ts'
import { booleanOutput, outputToValue, safeIntOutput } from './helpers.ts'

const INDEX_POLICY_FIRST = 'first'
const INDEX_POLICY_REJECT = 'reject'

/** Canonicalize a key node into a `raw_json` lookup string. */
export function encodeRawJsonIndexKey(keyNode: JsonOutputNode, path: string): string {
  if (isAbsentOutputNode(keyNode)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'index key must be present')
  }
  return compactJsonValue(outputToValue(keyNode))
}

/** Execute `remember` storing `value` under `key` obeying the store's collision policy. */
export function executeRemember(
  store: DslIndexStore,
  keyNode: JsonOutputNode,
  valueNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const rawKey = encodeRawJsonIndexKey(keyNode, path)
  const existing = store.entries.get(rawKey)
  if (existing !== undefined) {
    if (store.policy === INDEX_POLICY_FIRST) {
      return valueNode
    }
    if (store.policy === INDEX_POLICY_REJECT) {
      throw createDslError(IssueCode.INVALID_INPUT, path, `duplicate index key ${rawKey}`)
    }
    store.entries.set(rawKey, valueNode)
    return valueNode
  }
  const keyBytes = measureUtf8ByteLength(rawKey)
  chargeStateItems(budget, 1, path)
  chargeBufferBytes(budget, keyBytes, path)
  store.bytes += keyBytes
  store.entries.set(rawKey, valueNode)
  return valueNode
}

/** Execute `recall` reading `key` from `store` obeying `omit` or `reject` missing policy. */
export function executeRecall(
  store: DslIndexStore,
  keyNode: JsonOutputNode,
  policy: string,
  path: string,
): JsonOutputNode {
  const rawKey = encodeRawJsonIndexKey(keyNode, path)
  const entry = store.entries.get(rawKey)
  if (entry !== undefined) {
    return entry
  }
  if (policy === INDEX_POLICY_REJECT) {
    throw createDslError(IssueCode.INVALID_INPUT, path, `missing index key ${rawKey}`)
  }
  return OMITTED_OUTPUT
}

/** Execute `forget` deleting `key` from a lexical index and releasing its budget. */
export function executeForget(
  store: DslIndexStore,
  keyNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const rawKey = encodeRawJsonIndexKey(keyNode, path)
  if (!store.entries.delete(rawKey)) {
    return booleanOutput(false)
  }
  const keyBytes = measureUtf8ByteLength(rawKey)
  store.bytes = Math.max(0, store.bytes - keyBytes)
  budget.stateItems = Math.max(0, budget.stateItems - 1)
  budget.bufferBytes = Math.max(0, budget.bufferBytes - keyBytes)
  return booleanOutput(true)
}

/** Execute `index_size` returning the number of live entries in `store`. */
export function executeIndexSize(store: DslIndexStore): JsonOutputNode {
  return safeIntOutput(store.entries.size)
}

/** Execute `index_values` enumerating values of a persistent index. */
export function executeIndexValues(store: DslIndexStore): JsonOutputNode {
  return createJsonArrayOutput(Array.from(store.entries.values()))
}
