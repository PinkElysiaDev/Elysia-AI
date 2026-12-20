/**
 * Runtime helpers for all 12 DSL 3 stream transaction primitives:
 * `resolve_item`, `track_tool`, `track_text`, `track_array`, `track_position`,
 * `project_range`, `buffer_text`, `buffer_array`, `read_delivered_item`,
 * `resume_text`, `resume_tool`, `require_disposition`.
 */

import { IssueCode, type ProtocolError } from '../../core/index.ts'
import { measureUtf8ByteLength, TextTracker } from '../../spec/index.ts'
import {
  computeJsonToolSnapshotSuffix,
  createJsonArrayOutput,
  createJsonObjectOutput,
  hashSemanticJsonDigest,
  isAbsentOutputNode,
  isValidRfc8259Json,
  type JsonOutputNode,
} from '../../value/index.ts'
import {
  chargeBufferBytes,
  chargeStateItems,
  createDslError,
  type DeliveredOutputStreamView,
  type EvaluationBudget,
  MAX_STREAM_TRACKERS_PER_ITEM,
  OMITTED_OUTPUT,
  type PositionTrackerState,
  type StreamBufferState,
  type StreamTransactionState,
  type ToolTrackerState,
} from '../types.ts'
import {
  booleanOutput,
  integerOutput,
  outputToValue,
  readOutputArrayItems,
  readOutputAtPointer,
  readOutputBoolean,
  readOutputInt64,
  readOutputString,
  safeIntOutput,
  stringOutput,
} from './helpers.ts'

const STREAM_STAGE = 'stream'
const CHANNEL_KEY_SEPARATOR = '\u0000'
const ITEM_ALIAS_PREFIX = 'item:'
const CALL_ALIAS_PREFIX = 'call:'
const INDEX_ALIAS_PREFIX = 'index:'
const ITEM_ID_PATH = '/itemId'
const CALL_ID_PATH = '/callId'
const INDEX_PATH = '/index'
const PARENT_ID_PATH = '/parentId'
const LENGTH_PATH = '/length'
const RANGE_PATH = '/range'
const START_PATH = '/start'
const END_PATH = '/end'
const BUFFER_PATH = '/buffer'
const POLICY_SNAPSHOT = 'snapshot'
const BUFFER_OP_APPEND = 'append'
const BUFFER_OP_SNAPSHOT = 'snapshot'
const BUFFER_OP_READ = 'read'
const BUFFER_OP_LENGTH = 'length'
const BUFFER_OP_RELEASE = 'release'
const TOOL_KIND_JSON = 'json'
const TOOL_KIND_TEXT = 'text'

interface ParsedToolObservation {
  readonly isSnapshot: boolean
  readonly isDone: boolean
  readonly shouldEmit: boolean
  readonly kind: string
  readonly callId: string
  readonly hasText: boolean
  readonly text: string
}

function createStreamError(code: IssueCode, path: string, reason: string): ProtocolError {
  return createDslError(code, path, reason, { stage: STREAM_STAGE })
}

function buildChannelMapKey(channel: string, item: string): string {
  return `${channel}${CHANNEL_KEY_SEPARATOR}${item}`
}

function reserveTrackChannel(
  transaction: StreamTransactionState,
  item: string,
  budget: EvaluationBudget,
  path: string,
): void {
  const count = transaction.trackChannelsByItem.get(item) ?? 0
  if (count >= MAX_STREAM_TRACKERS_PER_ITEM) {
    throw createStreamError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `stream item exceeds max tracker channels (${MAX_STREAM_TRACKERS_PER_ITEM})`,
    )
  }
  transaction.trackChannelsByItem.set(item, count + 1)
  chargeStateItems(budget, 1, path)
}

function assertDeliveredStreamComplete(stream: DeliveredOutputStreamView, path: string): void {
  if (stream.hasRejectedFrame || stream.frameNumber !== stream.deliveredFrameNumber) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      path,
      'item continuation requires completely delivered output state',
    )
  }
}

function collectItemAliases(identityNode: JsonOutputNode, path: string): string[] {
  const aliases: string[] = []
  const itemIdNode = readOutputAtPointer(identityNode, ['itemId'])
  const callIdNode = readOutputAtPointer(identityNode, ['callId'])
  const indexNode = readOutputAtPointer(identityNode, ['index'])

  if (!isAbsentOutputNode(itemIdNode)) {
    const id = readOutputString(itemIdNode, path)
    if (id.length === 0) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        ITEM_ID_PATH,
        'item/call identity must be a nonempty string',
      )
    }
    aliases.push(`${ITEM_ALIAS_PREFIX}${id}`)
  }
  if (!isAbsentOutputNode(callIdNode)) {
    const id = readOutputString(callIdNode, path)
    if (id.length === 0) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        CALL_ID_PATH,
        'item/call identity must be a nonempty string',
      )
    }
    aliases.push(`${CALL_ALIAS_PREFIX}${id}`)
  }
  if (!isAbsentOutputNode(indexNode)) {
    const ordinal = readOutputInt64(indexNode, path)
    if (ordinal < 0n) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        INDEX_PATH,
        'item index must be a nonnegative integer',
      )
    }
    aliases.push(`${INDEX_ALIAS_PREFIX}${ordinal.toString()}`)
  }
  return aliases
}

/** Execute `resolve_item` unifying item/call/index aliases and checking parent existence. */
export function executeResolveItem(
  transaction: StreamTransactionState,
  identityNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const aliasesToCheck = collectItemAliases(identityNode, path)
  const [firstAlias] = aliasesToCheck
  if (firstAlias === undefined) {
    throw createStreamError(IssueCode.INVALID_ASSOCIATION, ITEM_ID_PATH, 'item has no identity')
  }

  let resolvedKey = ''
  for (const alias of aliasesToCheck) {
    const existing = transaction.aliases.get(alias)
    if (existing === undefined) {
      continue
    }
    if (resolvedKey !== '' && resolvedKey !== existing) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        ITEM_ID_PATH,
        'event links two distinct items',
      )
    }
    resolvedKey = existing
  }
  if (resolvedKey === '') {
    resolvedKey = firstAlias
    chargeStateItems(budget, 1, ITEM_ID_PATH)
  }
  const newAliases = aliasesToCheck.filter((alias) => !transaction.aliases.has(alias))
  if (transaction.aliases.size + newAliases.length > transaction.aliasLimit) {
    throw createStreamError(IssueCode.LIMIT_EXCEEDED, ITEM_ID_PATH, 'too many item aliases')
  }
  let addedBytes = 0
  for (const alias of newAliases) {
    addedBytes += measureUtf8ByteLength(alias)
    transaction.aliases.set(alias, resolvedKey)
  }
  chargeBufferBytes(budget, addedBytes, ITEM_ID_PATH)

  const resultFields = [{ key: 'key', value: stringOutput(resolvedKey) }]
  const parentIdNode = readOutputAtPointer(identityNode, ['parentId'])
  if (!isAbsentOutputNode(parentIdNode)) {
    const parentId = readOutputString(parentIdNode, path)
    const parentResolved = transaction.aliases.get(`${ITEM_ALIAS_PREFIX}${parentId}`)
    if (parentId.length === 0 || parentResolved === undefined) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        PARENT_ID_PATH,
        'parent must reference an already started item',
      )
    }
    resultFields.push({ key: 'parent', value: stringOutput(parentResolved) })
  }
  return createJsonObjectOutput(resultFields)
}

/** Execute `track_text` tracking delta or append-only snapshot text via SHA-256 `TextTracker`. */
export function executeTrackText(
  transaction: StreamTransactionState,
  channel: string,
  policy: string,
  keyNode: JsonOutputNode,
  textNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  const text = readOutputString(textNode, path)
  const mapKey = buildChannelMapKey(channel, item)
  let tracker = transaction.texts.get(mapKey)
  if (tracker === undefined) {
    reserveTrackChannel(transaction, item, budget, path)
    tracker = new TextTracker()
    transaction.texts.set(mapKey, tracker)
  }
  if (policy === POLICY_SNAPSHOT) {
    return stringOutput(tracker.applySnapshotSuffix(text))
  }
  tracker.appendDelta(text)
  return stringOutput(text)
}

/** Execute `track_array` tracking array deltas/snapshots by semantic JSON digest. */
export function executeTrackArray(
  transaction: StreamTransactionState,
  channel: string,
  policy: string,
  keyNode: JsonOutputNode,
  arrayNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  const items = readOutputArrayItems(arrayNode, path)
  const mapKey = buildChannelMapKey(channel, item)
  let state = transaction.arrays.get(mapKey)
  if (state === undefined) {
    reserveTrackChannel(transaction, item, budget, path)
    state = { count: 0, digests: [] }
    transaction.arrays.set(mapKey, state)
  }
  if (policy === POLICY_SNAPSHOT) {
    if (items.length < state.count) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        path,
        'array snapshot removed previously forwarded members',
      )
    }
    for (let index = 0; index < state.count; index++) {
      const member = items[index]
      if (member === undefined) {
        continue
      }
      const digest = hashSemanticJsonDigest(outputToValue(member))
      if (digest !== state.digests[index]) {
        throw createStreamError(
          IssueCode.UPSTREAM_CONTRACT_VIOLATION,
          path,
          'array snapshot rewrote a previously forwarded member',
        )
      }
    }
    const added = items.slice(state.count)
    for (const member of added) {
      state.digests.push(hashSemanticJsonDigest(outputToValue(member)))
    }
    state.count = items.length
    return createJsonArrayOutput(added)
  }
  for (const member of items) {
    state.digests.push(hashSemanticJsonDigest(outputToValue(member)))
  }
  state.count += items.length
  return createJsonArrayOutput(items)
}

function parseToolObservation(
  observationNode: JsonOutputNode,
  path: string,
): ParsedToolObservation {
  const kindNode = readOutputAtPointer(observationNode, ['kind'])
  const callIdNode = readOutputAtPointer(observationNode, ['callId'])
  const textNode = readOutputAtPointer(observationNode, ['text'])
  const hasText = !isAbsentOutputNode(textNode)
  return {
    isSnapshot: readOutputBoolean(readOutputAtPointer(observationNode, ['snapshot']), path),
    isDone: readOutputBoolean(readOutputAtPointer(observationNode, ['done']), path),
    shouldEmit: readOutputBoolean(readOutputAtPointer(observationNode, ['emit']), path),
    kind: isAbsentOutputNode(kindNode) ? '' : readOutputString(kindNode, path),
    callId: isAbsentOutputNode(callIdNode) ? '' : readOutputString(callIdNode, path),
    hasText,
    text: hasText ? readOutputString(textNode, path) : '',
  }
}

function computeToolDelta(
  tool: ToolTrackerState,
  observation: ParsedToolObservation,
  item: string,
): string {
  if (tool.isDone) {
    if (!observation.isDone || (observation.hasText && !observation.isSnapshot)) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        item,
        'tool input arrived after completion',
      )
    }
    if (observation.hasText && tool.text.applySnapshotSuffix(observation.text) !== '') {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        item,
        'tool input arrived after completion',
      )
    }
    return ''
  }
  if (!observation.hasText) {
    return ''
  }
  if (observation.isSnapshot) {
    return tool.kind === TOOL_KIND_JSON
      ? computeJsonToolSnapshotSuffix(tool.buffer, observation.text)
      : tool.text.applySnapshotSuffix(observation.text)
  }
  tool.text.appendDelta(observation.text)
  return observation.text
}

/** Execute `track_tool` staging JSON/text tool arguments with snapshot, done, and emit flags. */
export function executeTrackTool(
  transaction: StreamTransactionState,
  channel: string,
  keyNode: JsonOutputNode,
  observationNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  const observation = parseToolObservation(observationNode, path)

  const mapKey = buildChannelMapKey(channel, item)
  let tool = transaction.tools.get(mapKey)
  if (tool === undefined) {
    reserveTrackChannel(transaction, item, budget, path)
    tool = {
      kind:
        observation.kind === TOOL_KIND_JSON || observation.kind === TOOL_KIND_TEXT
          ? observation.kind
          : '',
      callId: '',
      buffer: '',
      text: new TextTracker(),
      emitted: 0,
      isDone: false,
      isPlaceholder: false,
    }
    transaction.tools.set(mapKey, tool)
  }
  const hasInvalidKind =
    (tool.kind !== TOOL_KIND_JSON && tool.kind !== TOOL_KIND_TEXT) ||
    (observation.kind !== '' && observation.kind !== tool.kind)
  const hasConflictingCallId =
    tool.callId !== '' && observation.callId !== '' && tool.callId !== observation.callId
  if (hasInvalidKind || hasConflictingCallId) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      item,
      'tool identity or input type changed during a call',
    )
  }
  if (
    !tool.isDone &&
    tool.isPlaceholder &&
    observation.hasText &&
    (observation.text !== '' || observation.isSnapshot)
  ) {
    chargeBufferBytes(budget, -measureUtf8ByteLength(tool.buffer), item)
    tool.buffer = ''
    tool.text = new TextTracker()
    tool.emitted = 0
    tool.isPlaceholder = false
  }
  const nextCallId = observation.callId !== '' ? observation.callId : tool.callId
  if (nextCallId !== '') {
    const callMapKey = buildChannelMapKey(channel, nextCallId)
    const owner = transaction.toolCalls.get(callMapKey)
    if (owner !== undefined && owner !== item) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        item,
        'call ID is associated with multiple tool items',
      )
    }
    if (owner === undefined) {
      transaction.toolCalls.set(callMapKey, item)
    }
  }

  const wasDone = tool.isDone
  const delta = computeToolDelta(tool, observation, item)
  const prevBytes = measureUtf8ByteLength(tool.buffer)
  const nextBuffer = tool.buffer + delta
  const nextBytes = measureUtf8ByteLength(nextBuffer)
  chargeBufferBytes(budget, nextBytes - prevBytes, item)

  if (
    observation.isDone &&
    !wasDone &&
    tool.kind === TOOL_KIND_JSON &&
    !isValidRfc8259Json(nextBuffer)
  ) {
    throw createStreamError(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
      item,
      'completed JSON tool arguments are invalid JSON',
    )
  }

  tool.buffer = nextBuffer
  tool.callId = nextCallId
  tool.isDone = wasDone || observation.isDone
  if (tool.kind === TOOL_KIND_JSON && observation.isSnapshot && observation.hasText && !wasDone) {
    tool.text.appendDelta(delta)
  }

  let outputText = ''
  if (observation.shouldEmit) {
    outputText = tool.buffer.slice(tool.emitted)
    tool.emitted = tool.buffer.length
  }
  return stringOutput(outputText)
}

/** Execute `track_position` appending coalesced intervals for an item in a channel. */
export function executeTrackPosition(
  transaction: StreamTransactionState,
  channel: string,
  keyNode: JsonOutputNode,
  lengthNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  const lengthBigInt = readOutputInt64(lengthNode, path)
  if (lengthBigInt < 0n) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      LENGTH_PATH,
      'position tracking requires a nonnegative integer length',
    )
  }
  const length = Number(lengthBigInt)
  const outputEnd = transaction.positionEnds.get(channel) ?? 0
  const mapKey = buildChannelMapKey(channel, item)
  let tracker = transaction.positions.get(mapKey)
  if (length === 0 && tracker !== undefined) {
    return safeIntOutput(outputEnd)
  }
  if (tracker === undefined) {
    reserveTrackChannel(transaction, item, budget, path)
    tracker = { length: 0, spans: [] }
    transaction.positions.set(mapKey, tracker)
  }
  appendCoalescedSpan(tracker, outputEnd, length)
  const nextEnd = outputEnd + length
  transaction.positionEnds.set(channel, nextEnd)
  return safeIntOutput(nextEnd)
}

function appendCoalescedSpan(
  tracker: PositionTrackerState,
  outputOffset: number,
  length: number,
): void {
  const last = tracker.spans[tracker.spans.length - 1]
  if (last !== undefined && last.output + last.length === outputOffset) {
    last.length += length
  } else {
    tracker.spans.push({ local: tracker.length, output: outputOffset, length })
  }
  tracker.length += length
}

/** Execute `project_range` projecting an item-local `{start, end}` into the output channel. */
export function executeProjectRange(
  transaction: StreamTransactionState,
  channel: string,
  keyNode: JsonOutputNode,
  rangeNode: JsonOutputNode,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  const start = Number(readOutputInt64(readOutputAtPointer(rangeNode, ['start']), START_PATH))
  const end = Number(readOutputInt64(readOutputAtPointer(rangeNode, ['end']), END_PATH))
  if (start < 0 || end < 0) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      RANGE_PATH,
      'range bounds must be nonnegative integers',
    )
  }
  if (start > end) {
    throw createStreamError(IssueCode.INVALID_INPUT, START_PATH, 'range start exceeds its end')
  }
  const tracker = transaction.positions.get(buildChannelMapKey(channel, item))
  if (tracker === undefined) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      RANGE_PATH,
      'range has no observed source positions',
    )
  }
  const span = tracker.spans.find((entry) => entry.local + entry.length >= end)
  if (span === undefined || span.local > start) {
    throw createStreamError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      RANGE_PATH,
      "range exceeds observed text or crosses another item's output",
    )
  }
  const offset = span.output - span.local
  return createJsonObjectOutput([
    { key: 'start', value: safeIntOutput(start + offset) },
    { key: 'end', value: safeIntOutput(end + offset) },
  ])
}

function updateTextBuffer(
  bufferState: StreamBufferState,
  operation: string,
  bodyNode: JsonOutputNode | undefined,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const text = readOutputString(bodyNode ?? OMITTED_OUTPUT, path)
  let delta = text
  if (operation === BUFFER_OP_SNAPSHOT) {
    const retained = bufferState.textChunks.join('')
    if (!text.startsWith(retained)) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        BUFFER_PATH,
        'buffer snapshot rewrote previously retained text',
      )
    }
    delta = text.slice(retained.length)
  }
  const addedBytes = measureUtf8ByteLength(delta)
  chargeBufferBytes(budget, addedBytes, BUFFER_PATH)
  bufferState.textChunks.push(delta)
  bufferState.length += addedBytes
  bufferState.bytes += addedBytes
  return stringOutput(delta)
}

function updateArrayBuffer(
  bufferState: StreamBufferState,
  operation: string,
  bodyNode: JsonOutputNode | undefined,
  path: string,
): JsonOutputNode {
  const items = readOutputArrayItems(bodyNode ?? OMITTED_OUTPUT, path)
  let added = items
  if (operation === BUFFER_OP_SNAPSHOT) {
    if (items.length < bufferState.arrayItems.length) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        BUFFER_PATH,
        'buffer snapshot removed previously retained items',
      )
    }
    added = items.slice(bufferState.arrayItems.length)
  }
  bufferState.arrayItems.push(...added)
  bufferState.length = bufferState.arrayItems.length
  return createJsonArrayOutput(added)
}

/** Execute `buffer_text` / `buffer_array` (`append`, `snapshot`, `read`, `length`, `release`). */
export function executeBufferOp(
  transaction: StreamTransactionState,
  isText: boolean,
  channel: string,
  operation: string,
  keyNode: JsonOutputNode,
  bodyNode: JsonOutputNode | undefined,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const item = readOutputString(keyNode, path)
  if (item.length === 0) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      BUFFER_PATH,
      'buffer requires a nonempty item identity',
    )
  }
  const mapKey = buildChannelMapKey(`${isText ? 'buffer_text' : 'buffer_array'}:${channel}`, item)
  let bufferState = transaction.buffers.get(mapKey)
  if (bufferState === undefined) {
    if (operation !== BUFFER_OP_APPEND && operation !== BUFFER_OP_SNAPSHOT) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        BUFFER_PATH,
        'buffer operation requires an initialized item',
      )
    }
    reserveTrackChannel(transaction, item, budget, path)
    bufferState = { isText, textChunks: [], arrayItems: [], length: 0, bytes: 0 }
    transaction.buffers.set(mapKey, bufferState)
  }

  switch (operation) {
    case BUFFER_OP_LENGTH:
      return safeIntOutput(bufferState.length)
    case BUFFER_OP_RELEASE:
      chargeBufferBytes(budget, -bufferState.bytes, BUFFER_PATH)
      transaction.buffers.delete(mapKey)
      return OMITTED_OUTPUT
    case BUFFER_OP_READ:
      return isText
        ? stringOutput(bufferState.textChunks.join(''))
        : createJsonArrayOutput(bufferState.arrayItems)
    case BUFFER_OP_APPEND:
    case BUFFER_OP_SNAPSHOT:
      return isText
        ? updateTextBuffer(bufferState, operation, bodyNode, budget, path)
        : updateArrayBuffer(bufferState, operation, bodyNode, path)
    default:
      throw createDslError(IssueCode.INVALID_INPUT, path, `unknown buffer operation "${operation}"`)
  }
}

/** Execute `read_delivered_item` reading committed delivered entity state. */
export function executeReadDeliveredItem(
  stream: DeliveredOutputStreamView | undefined,
  namespace: string,
  idNode: JsonOutputNode,
  path: string,
): JsonOutputNode {
  if (stream === undefined) {
    return OMITTED_OUTPUT
  }
  assertDeliveredStreamComplete(stream, path)
  const id = readOutputString(idNode, path)
  const item = stream.lookup(namespace, id)
  if (item === undefined) {
    return OMITTED_OUTPUT
  }
  const fields = [
    { key: 'entity', value: stringOutput(item.entity) },
    { key: 'payload', value: stringOutput(item.payload) },
    { key: 'isFinished', value: booleanOutput(item.isFinished) },
  ]
  if (item.index !== undefined) {
    fields.push({ key: 'index', value: integerOutput(BigInt(item.index)) })
  }
  if (item.parent !== undefined) {
    fields.push({
      key: 'parent',
      value: createJsonObjectOutput([
        { key: 'namespace', value: stringOutput(item.parent.namespace) },
        { key: 'key', value: stringOutput(item.parent.key) },
      ]),
    })
  }
  if (item.ordinal !== undefined) {
    fields.push({ key: 'ordinal', value: integerOutput(BigInt(item.ordinal)) })
  }
  if (item.identities !== undefined) {
    const idFields = Object.entries(item.identities)
      .filter(([, identityValue]) => identityValue !== '')
      .map(([identityKey, identityValue]) => ({
        key: identityKey,
        value: stringOutput(identityValue),
      }))
    if (idFields.length > 0) {
      fields.push({ key: 'identities', value: createJsonObjectOutput(idFields) })
    }
  }
  return createJsonObjectOutput(fields)
}

/** Execute `resume_text` initializing a text tracker from an open delivered entity. */
export function executeResumeText(
  transaction: StreamTransactionState,
  stream: DeliveredOutputStreamView | undefined,
  namespace: string,
  channel: string,
  keyNode: JsonOutputNode,
  idNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  if (stream === undefined) {
    return OMITTED_OUTPUT
  }
  assertDeliveredStreamComplete(stream, path)
  const key = readOutputString(keyNode, path)
  const id = readOutputString(idNode, path)
  const item = stream.lookup(namespace, id)
  if (item === undefined || item.payload !== TOOL_KIND_TEXT) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      path,
      'text continuation requires an open text entity',
    )
  }
  const mapKey = buildChannelMapKey(channel, key)
  if (transaction.texts.has(mapKey)) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      path,
      'text tracker already has a prefix',
    )
  }
  reserveTrackChannel(transaction, key, budget, path)
  transaction.texts.set(mapKey, item.textTracker ? item.textTracker.clone() : new TextTracker())
  return OMITTED_OUTPUT
}

/** Execute `resume_tool` initializing a JSON tool tracker from an open delivered entity. */
export function executeResumeTool(
  transaction: StreamTransactionState,
  stream: DeliveredOutputStreamView | undefined,
  namespace: string,
  channel: string,
  keyNode: JsonOutputNode,
  idNode: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  if (stream === undefined) {
    return OMITTED_OUTPUT
  }
  assertDeliveredStreamComplete(stream, path)
  const key = readOutputString(keyNode, path)
  const id = readOutputString(idNode, path)
  const item = stream.lookup(namespace, id)
  if (item === undefined || item.payload !== TOOL_KIND_JSON || item.isArray) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      path,
      'tool continuation requires a JSON entity',
    )
  }
  const mapKey = buildChannelMapKey(channel, key)
  if (transaction.tools.has(mapKey)) {
    throw createStreamError(
      IssueCode.INVALID_ASSOCIATION,
      path,
      'tool tracker already has a prefix',
    )
  }
  const prefix = item.jsonPrefix ?? ''
  chargeBufferBytes(budget, measureUtf8ByteLength(prefix), path)
  reserveTrackChannel(transaction, key, budget, path)
  const tracker = new TextTracker()
  tracker.appendDelta(prefix)
  transaction.tools.set(mapKey, {
    kind: TOOL_KIND_JSON,
    callId: '',
    buffer: prefix,
    text: tracker,
    emitted: prefix.length,
    isDone: false,
    isPlaceholder: item.isPlaceholder === true,
  })
  return OMITTED_OUTPUT
}

/** Execute `require_disposition` recording authorization for a declared stream loss disposition. */
export function executeRequireDisposition(
  transaction: StreamTransactionState,
  name: string,
  diagPathNode: JsonOutputNode,
  path: string,
): JsonOutputNode {
  readOutputString(diagPathNode, path)
  transaction.dispositions.add(name)
  return booleanOutput(true)
}
