/**
 * Bounded Core 2 streaming `ResponseCollector` accumulating streamed `CoreEvent`s
 * into a finalized `CoreResponse` or interruption-safe `partial()` snapshot.
 */

import {
  computeJsonToolSnapshotSuffix,
  encodeStringValue,
  type JsonObject,
  type JsonValue,
  parseRawJsonValue,
} from '../value/index.ts'
import {
  createStreamError,
  DEFAULT_LIMITS,
  IssueCode,
  type Limits,
  PROTOCOL_CORE_VERSION,
  validateLimits,
} from './diagnostics.ts'
import { ItemIdentityTracker, SequenceTracker } from './item-identities.ts'
import {
  canonicalizeReasoningNode,
  cloneCacheIntent,
  cloneCoreNode,
  cloneCoreResource,
  encodeCoreEventRaw,
  encodeCoreResponseRaw,
} from './node.ts'
import {
  type CoreEvent,
  type CoreNode,
  type CoreResponse,
  type CoreUsage,
  EventType,
  NodeKind,
  type ProtocolTarget,
  type ResponseMetadata,
  ToolInputKind,
} from './types.ts'
import { cloneUsage, mergeUsage, validateUsageArithmetic } from './usage.ts'
import { isPresentJsonValue, readStrictInt64, tryDecodeString } from './value-codec.ts'

const STATUS_INCOMPLETE = 'incomplete'
const REASONING_CONTENT_COLLECTION = 'reasoning_content'
const WIRE_STREAM_ATTRIBUTE = 'wire:stream'
const UTF8_ENCODING = 'utf8'

const STATE_PATH = '/state'
const TYPE_PATH = '/type'
const ITEM_ID_PATH = '/itemId'
const ITEM_PATH = '/item'
const PARENT_ID_PATH = '/parentId'
const ITEMS_PATH = '/items'
const DELTA_PATH = '/delta'
const ITEM_PAYLOAD_PATH = '/item/payload'
const BUFFER_BYTES_PATH = '/bufferBytes'
const SEQUENCE_PATH = '/sequence'

const ACCEPTED_NOOP_DELTA: Readonly<CollectedDelta> = Object.freeze({
  kind: '',
  delta: '',
  isAccepted: true,
})
const REJECTED_DELTA: Readonly<CollectedDelta> = Object.freeze({
  kind: '',
  delta: '',
  isAccepted: false,
})

/** Callback invoked whenever a stream event produces newly appended visible delta text. */
export type ResponseDeltaCallback = (kind: NodeKind, delta: string, event: CoreEvent) => void

/** Configuration options for {@link ResponseCollector}. */
export interface ResponseCollectorOptions {
  target: ProtocolTarget
  limits?: Limits
  onDelta?: ResponseDeltaCallback
}

/** Result returned by {@link ResponseCollector.consume}. */
export interface CollectedDelta {
  kind: NodeKind | ''
  delta: string
  isAccepted: boolean
}

interface ItemPosition {
  parentKey: string
  collection: string
  index: number
}

interface ItemState {
  kind: NodeKind
  isFinished: boolean
  isDirty: boolean
  buffer: string
  position: ItemPosition
}

/**
 * Replays ordered Core 2 streaming events into a single {@link CoreResponse}.
 * Enforces sequence deduplication, item alias consistency, snapshot prefix
 * checks, tool call JSON/text accumulation, and usage arithmetic invariants.
 */
export class ResponseCollector {
  private readonly target: ProtocolTarget
  private readonly limits: Limits
  private readonly onDelta?: ResponseDeltaCallback
  private readonly identities: ItemIdentityTracker
  private readonly sequences: SequenceTracker
  private readonly items = new Map<string, ItemState>()
  private readonly unmapped: JsonValue[] = []
  private response: CoreResponse
  private usage: CoreUsage | undefined
  private hasStartedResponse = false
  private hasFinishedResponse = false
  private isReleased = false
  private failure: Error | null = null
  private retainedBytes = 0

  constructor(options: ResponseCollectorOptions) {
    const limits = options.limits ?? DEFAULT_LIMITS
    const limitError = validateLimits(limits)
    if (limitError !== null) {
      throw createStreamError(IssueCode.INVALID_DEFINITION, '', limitError)
    }
    this.target = options.target
    this.limits = limits
    this.onDelta = options.onDelta
    this.identities = new ItemIdentityTracker(limits.stateItems)
    this.sequences = new SequenceTracker(limits.stateItems)
    this.response = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: { ...options.target.protocol },
      content: [],
    }
  }

  /**
   * Consume one Core 2 streaming event and return any newly appended visible text.
   * Duplicate `(sequence, payload)` frames return `{ kind: '', delta: '', isAccepted: false }`.
   */
  consume(event: CoreEvent): CollectedDelta {
    this.assertNotReleased('resume')
    if (this.failure !== null) {
      throw this.failure
    }
    try {
      return this.consumeInternal(event)
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error))
      this.materializeAllTexts()
      throw this.failure
    }
  }

  /**
   * Require a real `response.finished` terminal event, materialize accumulated
   * text/tool inputs, canonicalize reasoning nodes, validate usage arithmetic,
   * and return the final {@link CoreResponse}.
   */
  finish(): CoreResponse {
    this.assertNotReleased('finish')
    if (this.failure !== null) {
      throw this.failure
    }
    if (!this.hasFinishedResponse) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        TYPE_PATH,
        'stream ended before response.finished',
      )
    }
    this.materializeAllTexts()
    this.finishOpenTools()
    validateUsageArithmetic(this.usage)
    if (this.usage !== undefined) {
      this.response.usage = cloneUsage(this.usage)
    }
    this.response.content = this.response.content.map(canonicalizeReasoningNode)
    this.attachUnmapped(this.response)
    return this.response
  }

  /**
   * Produce an independent diagnostic snapshot marked `status: "incomplete"`.
   * Safe after failure or interruption; never authorizes incomplete tool execution.
   */
  partial(): CoreResponse {
    this.assertNotReleased('produce a snapshot')
    this.materializeAllTexts()
    const snapshot: CoreResponse = {
      schemaVersion: this.response.schemaVersion,
      source: { ...this.response.source },
      content: this.response.content.map(cloneCoreNode),
      status: encodeStringValue(STATUS_INCOMPLETE),
    }
    if (this.response.id !== undefined) snapshot.id = this.response.id
    if (this.response.model !== undefined) snapshot.model = this.response.model
    if (this.response.error !== undefined) snapshot.error = this.response.error
    if (this.response.metadata !== undefined) {
      snapshot.metadata = this.response.metadata.map((entry) => ({ ...entry }))
    }
    if (this.response.attributes !== undefined) {
      snapshot.attributes = { ...this.response.attributes }
    }
    if (this.usage !== undefined) {
      snapshot.usage = cloneUsage(this.usage)
    }
    this.attachUnmapped(snapshot)
    const encodedSize = Buffer.byteLength(encodeCoreResponseRaw(snapshot), UTF8_ENCODING)
    this.checkByteBudget(encodedSize)
    return snapshot
  }

  /** Release internal accumulation and tracking state after consumer settlement. */
  release(): void {
    this.items.clear()
    this.identities.clear()
    this.sequences.clear()
    this.unmapped.length = 0
    this.retainedBytes = 0
    this.isReleased = true
  }

  /** Return the target configured on this collector. */
  getTarget(): ProtocolTarget {
    return this.target
  }

  private assertNotReleased(action: string): void {
    if (this.isReleased) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        STATE_PATH,
        `released response collector cannot ${action}`,
      )
    }
  }

  private consumeInternal(event: CoreEvent): CollectedDelta {
    if (isPresentJsonValue(event.sequence)) {
      const sequenceNumber = readStrictInt64(event.sequence, SEQUENCE_PATH)
      const isFresh = this.sequences.accept(sequenceNumber, encodeCoreEventRaw(event))
      if (!isFresh) {
        return { ...REJECTED_DELTA }
      }
    }
    if (event.unmapped !== undefined) {
      this.collectUnmapped(event.unmapped.value)
    }
    if (
      this.hasFinishedResponse &&
      event.type !== EventType.USAGE_UPDATED &&
      event.type !== EventType.METADATA_UPDATED
    ) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        TYPE_PATH,
        'event arrived after response.finished',
      )
    }
    if (isPresentJsonValue(event.responseId)) {
      this.response.id = event.responseId
    }
    if (event.metadata !== undefined && event.metadata.length > 0 && !isItemEvent(event.type)) {
      this.response.metadata = mergeMetadataEntries(this.response.metadata, event.metadata)
    }
    if (event.usage !== undefined) {
      this.usage = mergeUsage(this.usage, event.usage)
    }

    switch (event.type) {
      case EventType.RESPONSE_STARTED:
        return this.handleResponseStarted(event)
      case EventType.ITEM_STARTED:
      case EventType.ITEM_DELTA:
      case EventType.ITEM_SNAPSHOT:
      case EventType.ITEM_FINISHED:
        return this.handleItemEvent(event)
      case EventType.USAGE_UPDATED:
      case EventType.METADATA_UPDATED:
        return { ...ACCEPTED_NOOP_DELTA }
      case EventType.RESPONSE_FINISHED:
        return this.handleResponseFinished(event)
      case EventType.OPERATION_FAILED:
      case EventType.OPERATION_CANCELLED:
        if (isPresentJsonValue(event.error)) {
          this.response.error = event.error
        }
        throw createStreamError(
          IssueCode.UPSTREAM_CONTRACT_VIOLATION,
          TYPE_PATH,
          `generation ended with ${event.type}`,
        )
      case EventType.NATIVE:
      case EventType.MEDIA_RECEIVED:
        throw createStreamError(
          IssueCode.UNSUPPORTED_CAPABILITY,
          TYPE_PATH,
          'bounded response collection cannot represent native or realtime media events',
        )
      default:
        return { ...ACCEPTED_NOOP_DELTA }
    }
  }

  private handleResponseStarted(event: CoreEvent): CollectedDelta {
    if (this.hasStartedResponse) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        TYPE_PATH,
        'duplicate response.started event',
      )
    }
    this.hasStartedResponse = true
    if (event.response !== undefined) {
      this.mergeResponseEnvelope(event.response, false)
    }
    return { ...ACCEPTED_NOOP_DELTA }
  }

  private handleResponseFinished(event: CoreEvent): CollectedDelta {
    this.hasFinishedResponse = true
    this.materializeAllTexts()
    this.finishOpenTools()
    if (event.response !== undefined) {
      this.mergeResponseEnvelope(event.response, true)
    }
    return { ...ACCEPTED_NOOP_DELTA }
  }

  private mergeResponseEnvelope(incoming: CoreResponse, shouldPreservePriorOnEmpty: boolean): void {
    const prior = this.response
    const mergedAttributes: JsonObject = shouldPreservePriorOnEmpty
      ? { ...prior.attributes, ...incoming.attributes }
      : { ...incoming.attributes }
    this.response = {
      schemaVersion: incoming.schemaVersion,
      source: { ...incoming.source },
      content:
        shouldPreservePriorOnEmpty && incoming.content.length === 0
          ? prior.content
          : incoming.content.map(cloneCoreNode),
    }
    this.response.id = isPresentJsonValue(incoming.id) ? incoming.id : prior.id
    this.response.model = isPresentJsonValue(incoming.model)
      ? incoming.model
      : shouldPreservePriorOnEmpty
        ? prior.model
        : undefined
    if (incoming.status !== undefined) this.response.status = incoming.status
    if (incoming.error !== undefined) this.response.error = incoming.error
    if (incoming.native !== undefined) this.response.native = incoming.native
    if (Object.keys(mergedAttributes).length > 0) {
      this.response.attributes = mergedAttributes
    }
    this.response.metadata = mergeMetadataEntries(prior.metadata, incoming.metadata)
    if (incoming.usage !== undefined) {
      this.usage = mergeUsage(this.usage, incoming.usage)
    }
  }

  private handleItemEvent(event: CoreEvent): CollectedDelta {
    const key = this.identities.resolve(event.itemId, event.callId, event.index)
    const state = this.resolveOrStartItemState(key, event)
    const node = this.getItemNode(state.position)
    if (event.item !== undefined && event.type !== EventType.ITEM_STARTED) {
      applyItemSnapshotFields(node, event.item)
    }
    if (event.metadata !== undefined && event.metadata.length > 0) {
      node.metadata = mergeMetadataEntries(node.metadata, event.metadata)
    }
    if (isPresentJsonValue(event.callId)) {
      node.callId = event.callId
    }

    const isSnapshot =
      event.type === EventType.ITEM_SNAPSHOT || event.type === EventType.ITEM_FINISHED
    const delta = this.accumulateItemDelta(state, node, event, isSnapshot)

    if (event.type === EventType.ITEM_FINISHED) {
      state.isFinished = true
      this.materializeItemText(state, node)
    }

    if (delta !== '' && node.kind !== NodeKind.TOOL_CALL && isPlainTextAccumulableNode(node)) {
      const emittedKind =
        event.collection !== undefined && event.collection !== '' ? NodeKind.REASONING : node.kind
      this.onDelta?.(emittedKind, delta, event)
      return { kind: emittedKind, delta, isAccepted: true }
    }
    return { kind: node.kind, delta: '', isAccepted: true }
  }

  private resolveOrStartItemState(key: string, event: CoreEvent): ItemState {
    const existing = this.items.get(key)
    if (event.type !== EventType.ITEM_STARTED) {
      if (existing === undefined) {
        throw createStreamError(
          IssueCode.INVALID_ASSOCIATION,
          ITEM_ID_PATH,
          'item event arrived before item.started',
        )
      }
      return existing
    }
    if (existing !== undefined) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        ITEM_ID_PATH,
        'item was already started',
      )
    }
    if (event.item === undefined) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        ITEM_PATH,
        'item.started requires an item node',
      )
    }
    return this.registerItem(key, event, cloneCoreNode(event.item))
  }

  private registerItem(key: string, event: CoreEvent, node: CoreNode): ItemState {
    if (this.items.size >= this.limits.stateItems) {
      throw createStreamError(IssueCode.LIMIT_EXCEEDED, ITEMS_PATH, 'too many streamed items')
    }
    const parentKey = this.identities.resolveParent(event.parentId)
    const collection = event.collection ?? ''
    const position = this.attachItemNode(parentKey, collection, node)
    const state: ItemState = {
      kind: node.kind,
      isFinished: false,
      isDirty: false,
      buffer: '',
      position,
    }
    this.items.set(key, state)
    return state
  }

  private attachItemNode(parentKey: string, collection: string, node: CoreNode): ItemPosition {
    if (parentKey === '') {
      const index = this.response.content.length
      this.response.content.push(node)
      return { parentKey: '', collection: '', index }
    }
    const parentState = this.items.get(parentKey)
    if (parentState === undefined) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        PARENT_ID_PATH,
        'parent item is not active',
      )
    }
    const parentNode = this.getItemNode(parentState.position)
    if (collection === REASONING_CONTENT_COLLECTION) {
      if (parentNode.reasoningContent === undefined) {
        parentNode.reasoningContent = []
      }
      const index = parentNode.reasoningContent.length
      parentNode.reasoningContent.push(node)
      return { parentKey, collection, index }
    }
    if (parentNode.children === undefined) {
      parentNode.children = []
    }
    const index = parentNode.children.length
    parentNode.children.push(node)
    return { parentKey, collection, index }
  }

  private getItemNode(position: ItemPosition): CoreNode {
    if (position.parentKey === '') {
      const node = this.response.content[position.index]
      if (node === undefined) {
        throw createStreamError(
          IssueCode.INVALID_ASSOCIATION,
          ITEM_ID_PATH,
          'missing collected item',
        )
      }
      return node
    }
    const parentState = this.items.get(position.parentKey)
    if (parentState === undefined) {
      throw createStreamError(IssueCode.INVALID_ASSOCIATION, PARENT_ID_PATH, 'missing parent item')
    }
    const parentNode = this.getItemNode(parentState.position)
    const list =
      position.collection === REASONING_CONTENT_COLLECTION
        ? parentNode.reasoningContent
        : parentNode.children
    const node = list?.[position.index]
    if (node === undefined) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        ITEM_ID_PATH,
        'missing collected child',
      )
    }
    return node
  }

  private accumulateItemDelta(
    state: ItemState,
    node: CoreNode,
    event: CoreEvent,
    isSnapshot: boolean,
  ): string {
    const rawValue =
      isSnapshot && event.item !== undefined
        ? (event.item.input?.value ?? event.item.payload)
        : event.delta
    if (!isPresentJsonValue(rawValue)) {
      return ''
    }
    const isJsonToolSnapshot =
      isSnapshot && node.kind === NodeKind.TOOL_CALL && node.input?.kind === ToolInputKind.JSON
    let chunk: string
    if (isJsonToolSnapshot) {
      chunk = rawValue.raw
    } else {
      const decoded = tryDecodeString(rawValue)
      if (decoded === null) {
        throw createStreamError(
          IssueCode.INVALID_INPUT,
          DELTA_PATH,
          'expected string delta or payload',
        )
      }
      chunk = decoded
    }

    let suffix: string
    if (isJsonToolSnapshot) {
      suffix = computeJsonToolSnapshotSuffix(state.buffer, chunk)
    } else if (isSnapshot) {
      if (!chunk.startsWith(state.buffer)) {
        throw createStreamError(
          IssueCode.UPSTREAM_CONTRACT_VIOLATION,
          ITEM_PAYLOAD_PATH,
          'snapshot diverged from previously streamed prefix',
        )
      }
      suffix = chunk.slice(state.buffer.length)
    } else {
      suffix = chunk
    }
    const addedBytes = Buffer.byteLength(suffix, UTF8_ENCODING)
    this.checkByteBudget(this.retainedBytes + addedBytes)
    state.buffer += suffix
    state.isDirty = true
    this.retainedBytes += addedBytes
    return suffix
  }

  private materializeItemText(state: ItemState, node: CoreNode): void {
    if (!state.isDirty) {
      return
    }
    if (node.kind === NodeKind.TOOL_CALL) {
      const inputKind = node.input?.kind ?? ToolInputKind.JSON
      const value =
        inputKind === ToolInputKind.JSON
          ? parseRawJsonValue(state.buffer)
          : encodeStringValue(state.buffer)
      node.input = { kind: inputKind, value }
    } else if (isPlainTextAccumulableNode(node)) {
      node.payload = encodeStringValue(state.buffer)
    }
  }

  private materializeAllTexts(): void {
    for (const state of this.items.values()) {
      const node = this.getItemNode(state.position)
      this.materializeItemText(state, node)
    }
  }

  private finishOpenTools(): void {
    for (const state of this.items.values()) {
      if (state.kind !== NodeKind.TOOL_CALL || state.isFinished) {
        continue
      }
      const node = this.getItemNode(state.position)
      this.materializeItemText(state, node)
      state.isFinished = true
    }
  }

  private collectUnmapped(value: JsonValue): void {
    const addedBytes = Buffer.byteLength(value.raw, UTF8_ENCODING)
    this.checkByteBudget(this.retainedBytes + addedBytes)
    this.unmapped.push(value)
    this.retainedBytes += addedBytes
  }

  private attachUnmapped(response: CoreResponse): void {
    if (this.unmapped.length === 0) {
      return
    }
    const encoded = parseRawJsonValue(`[${this.unmapped.map((item) => item.raw).join(',')}]`)
    response.attributes = {
      ...response.attributes,
      [WIRE_STREAM_ATTRIBUTE]: encoded,
    }
  }

  private checkByteBudget(nextBytes: number): void {
    if (nextBytes > this.limits.bufferBytes) {
      throw createStreamError(
        IssueCode.LIMIT_EXCEEDED,
        BUFFER_BYTES_PATH,
        'response collection exceeded bufferBytes limit',
      )
    }
  }
}

function isPlainTextAccumulableNode(node: CoreNode): boolean {
  return (
    node.kind !== NodeKind.MESSAGE &&
    (node.reasoningForm === undefined || node.reasoningForm === '')
  )
}

function isItemEvent(type: EventType): boolean {
  return (
    type === EventType.ITEM_STARTED ||
    type === EventType.ITEM_DELTA ||
    type === EventType.ITEM_SNAPSHOT ||
    type === EventType.ITEM_FINISHED
  )
}

function applyItemSnapshotFields(target: CoreNode, update: CoreNode): void {
  if (isPresentJsonValue(update.name)) target.name = update.name
  if (isPresentJsonValue(update.callId)) target.callId = update.callId
  if (isPresentJsonValue(update.status)) target.status = update.status
  if (isPresentJsonValue(update.id)) target.id = update.id
  if (update.resources !== undefined) {
    target.resources = update.resources.map(cloneCoreResource)
  }
  if (update.cache !== undefined) {
    target.cache = update.cache.map(cloneCacheIntent)
  }
  if (update.attributes !== undefined) {
    target.attributes = { ...update.attributes }
  }
  if (update.children !== undefined && target.kind !== NodeKind.MESSAGE) {
    target.children = update.children.map(cloneCoreNode)
  }
  if (update.reasoningContent !== undefined) {
    target.reasoningContent = update.reasoningContent.map(cloneCoreNode)
  }
}

function mergeMetadataEntries(
  current: ResponseMetadata[] | undefined,
  incoming: ResponseMetadata[] | undefined,
): ResponseMetadata[] | undefined {
  if (incoming === undefined || incoming.length === 0) {
    return current
  }
  const merged = current !== undefined ? current.map((entry) => ({ ...entry })) : []
  for (const entry of incoming) {
    const existingIndex = merged.findIndex(
      (candidate) =>
        candidate.location === entry.location &&
        candidate.name === entry.name &&
        candidate.path === entry.path,
    )
    if (existingIndex >= 0) {
      merged[existingIndex] = { ...entry }
    } else {
      merged.push({ ...entry })
    }
  }
  return merged
}
