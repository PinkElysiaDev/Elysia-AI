/**
 * Runtime helpers for DSL 3 semantic verification & usage ops:
 * `check_usage`, `merge_usage`, and `check_links` (`key`, `unique_group`, `fifo_group`).
 */

import {
  type CoreUsage,
  encodeCoreUsageRaw,
  IssueCode,
  mergeUsage,
  type ProtocolError,
  parseCoreUsageFromValue,
  validateUsageArithmetic,
} from '../../core/index.ts'
import {
  createJsonLeaf,
  isAbsentOutputNode,
  type JsonOutputNode,
  parseJsonPointer,
  parseRawJsonValue,
} from '../../value/index.ts'
import {
  chargeBufferBytes,
  chargeStateItems,
  chargeStep,
  createDslError,
  type EvaluationBudget,
} from '../types.ts'
import {
  booleanOutput,
  findObjectFieldValue,
  isNullOutputNode,
  outputToValue,
  readOutputArrayItems,
  readOutputObjectFields,
  readOutputString,
} from './helpers.ts'

const WIRE_STAGE = 'wire'
const USAGE_STAGE = 'core.usage'
const USAGE_ROOT_PATH = '/usage'
const USAGE_SUGGESTION = 'Correct the usage counters or the mapping that produced them.'
const LINK_KIND_DEFINE = 'define'
const LINK_KIND_RESOLVE = 'resolve'
const LINK_KIND_BARRIER = 'barrier'
const LINK_POLICY_KEY = 'key'
const LINK_POLICY_FIFO_GROUP = 'fifo_group'

interface LinkRecord {
  readonly kind: typeof LINK_KIND_DEFINE | typeof LINK_KIND_RESOLVE | typeof LINK_KIND_BARRIER
  readonly key: string
  readonly group: string
  readonly path: string
}

interface LinkDefinition {
  readonly group: string
  readonly path: string
  isConsumed: boolean
}

interface LinkCheckState {
  readonly byKey: Map<string, LinkDefinition>
  readonly byGroup: Map<string, LinkDefinition[]>
  readonly definitions: LinkDefinition[]
  retainedBytes: number
  pendingCount: number
}

function createLinkError(path: string, reason: string, cause?: unknown): ProtocolError {
  return createDslError(IssueCode.INVALID_ASSOCIATION, path, reason, {
    stage: WIRE_STAGE,
    cause,
  })
}

/** Execute `check_usage` validating all 9 Core 2 usage arithmetic invariants. */
export function executeCheckUsage(operand: JsonOutputNode, path: string): JsonOutputNode {
  if (isAbsentOutputNode(operand) || isNullOutputNode(operand)) {
    return operand
  }
  const usage = parseCoreUsageFromValue(outputToValue(operand), USAGE_ROOT_PATH)
  try {
    validateUsageArithmetic(usage)
  } catch (error) {
    throw createDslError(
      IssueCode.INVALID_INPUT,
      path,
      error instanceof Error ? error.message : 'invalid usage arithmetic',
      {
        stage: USAGE_STAGE,
        suggestion: USAGE_SUGGESTION,
        cause: error,
      },
    )
  }
  return operand
}

/** Execute `merge_usage` merging ordered Core 2 usage snapshots. */
export function executeMergeUsage(operands: readonly JsonOutputNode[]): JsonOutputNode | undefined {
  let merged: CoreUsage | undefined
  for (const operand of operands) {
    if (isAbsentOutputNode(operand) || isNullOutputNode(operand)) {
      continue
    }
    const update = parseCoreUsageFromValue(outputToValue(operand), USAGE_ROOT_PATH)
    merged = mergeUsage(merged, update)
  }
  if (merged === undefined) {
    return undefined
  }
  const encoded = encodeCoreUsageRaw(merged)
  return encoded === undefined ? undefined : createJsonLeaf(parseRawJsonValue(encoded))
}

/**
 * Execute `check_links` validating ordered `define`/`resolve`/`barrier` records under
 * `key`, `unique_group`, or Gemini parallel idless `fifo_group` policy.
 */
export function executeCheckLinks(
  operand: JsonOutputNode,
  policy: string,
  isRequired: boolean,
  budget: EvaluationBudget,
  evalPath: string,
): JsonOutputNode {
  const items = readOutputArrayItems(operand, evalPath)
  const state: LinkCheckState = {
    byKey: new Map(),
    byGroup: new Map(),
    definitions: [],
    retainedBytes: 0,
    pendingCount: 0,
  }

  for (const item of items) {
    chargeStep(budget, evalPath)
    const record = parseLinkRecord(item, policy)
    if (record.kind === LINK_KIND_BARRIER) {
      if (state.pendingCount !== 0) {
        throw createLinkError(record.path, 'pending links must resolve before this boundary')
      }
      continue
    }
    if (record.kind === LINK_KIND_DEFINE) {
      recordLinkDefinition(state, record, budget)
      continue
    }
    resolveLinkRecord(state, record, policy)
  }

  if (isRequired && state.pendingCount !== 0) {
    for (const definition of state.definitions) {
      chargeStep(budget, evalPath)
      if (!definition.isConsumed) {
        throw createLinkError(definition.path, 'link definition has no result')
      }
    }
  }
  return booleanOutput(true)
}

function recordLinkDefinition(
  state: LinkCheckState,
  record: LinkRecord,
  budget: EvaluationBudget,
): void {
  if (record.key.length > 0 && state.byKey.has(record.key)) {
    throw createLinkError(record.path, 'link identity is already defined')
  }
  if (state.definitions.length >= budget.limits.stateItems) {
    chargeStateItems(budget, budget.limits.stateItems + 1, record.path)
  }
  state.retainedBytes += record.key.length + record.group.length + record.path.length
  if (state.retainedBytes > budget.limits.bufferBytes) {
    chargeBufferBytes(budget, budget.limits.bufferBytes + 1, record.path)
  }
  const definition: LinkDefinition = {
    group: record.group,
    path: record.path,
    isConsumed: false,
  }
  state.definitions.push(definition)
  state.pendingCount++
  if (record.key.length > 0) {
    state.byKey.set(record.key, definition)
  }
  if (record.group.length > 0) {
    const groupDefinitions = state.byGroup.get(record.group)
    if (groupDefinitions !== undefined) {
      groupDefinitions.push(definition)
    } else {
      state.byGroup.set(record.group, [definition])
    }
  }
}

function resolveLinkRecord(state: LinkCheckState, record: LinkRecord, policy: string): void {
  let definition = record.key.length > 0 ? state.byKey.get(record.key) : undefined
  if (record.key.length === 0) {
    const pending = state.byGroup.get(record.group) ?? []
    if (policy === LINK_POLICY_FIFO_GROUP) {
      definition = pending[0]
    } else {
      if (pending.length !== 1) {
        throw createLinkError(
          record.path,
          'link group must identify exactly one pending definition',
        )
      }
      definition = pending[0]
    }
  }
  if (definition === undefined) {
    throw createLinkError(record.path, 'link has no preceding definition')
  }
  if (definition.isConsumed) {
    throw createLinkError(record.path, 'link definition is already consumed')
  }
  definition.isConsumed = true
  state.pendingCount--
  if (definition.group.length > 0) {
    const groupDefinitions = state.byGroup.get(definition.group)
    if (groupDefinitions !== undefined) {
      const matchIndex = groupDefinitions.indexOf(definition)
      if (matchIndex >= 0) {
        groupDefinitions.splice(matchIndex, 1)
      }
    }
  }
}

function parseLinkRecord(node: JsonOutputNode, policy: string): LinkRecord {
  const fields = readOutputObjectFields(node)
  const kindNode = findObjectFieldValue(fields, 'kind')
  const keyNode = findObjectFieldValue(fields, 'key')
  const groupNode = findObjectFieldValue(fields, 'group')
  const pathNode = findObjectFieldValue(fields, 'path')

  if (pathNode === undefined || isAbsentOutputNode(pathNode)) {
    throw createLinkError('', 'link record requires its wire pointer')
  }
  const path = readOutputString(pathNode, '')
  try {
    parseJsonPointer(path)
  } catch (error) {
    throw createLinkError('', 'link record requires a valid wire pointer', error)
  }
  if (kindNode === undefined || isAbsentOutputNode(kindNode)) {
    throw createLinkError(path, 'link action must be define, resolve or barrier')
  }
  const kind = readOutputString(kindNode, path)
  if (kind !== LINK_KIND_DEFINE && kind !== LINK_KIND_RESOLVE && kind !== LINK_KIND_BARRIER) {
    throw createLinkError(path, 'link action must be define, resolve or barrier')
  }
  if (kind === LINK_KIND_BARRIER) {
    return { kind, key: '', group: '', path }
  }
  const hasKeyField = keyNode !== undefined && !isAbsentOutputNode(keyNode)
  const hasGroupField = groupNode !== undefined && !isAbsentOutputNode(groupNode)
  const key = hasKeyField ? readOutputString(keyNode, path) : ''
  const group = hasGroupField ? readOutputString(groupNode, path) : ''
  if (hasKeyField && key.length === 0) {
    throw createLinkError(path, 'link key must be a nonempty string')
  }
  if (hasGroupField && group.length === 0) {
    throw createLinkError(path, 'link group must be a nonempty string')
  }
  if (key.length === 0 && (policy === LINK_POLICY_KEY || group.length === 0)) {
    throw createLinkError(path, 'link requires a key or an explicitly enabled group')
  }
  return { kind, key, group, path }
}
