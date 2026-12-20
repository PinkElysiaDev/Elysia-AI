/**
 * Stateful external stream lifecycle validator (`WireStreamValidator`) matching
 * Go `packageStreamValidation` and `WireStreamValidation` semantics.
 */

import {
  DEFAULT_LIMITS,
  Direction,
  type Identity,
  IssueCode,
  type Limits,
  ProtocolError,
} from '../core/index.ts'
import {
  ABSENT_VALUE,
  areValuesSemanticallyEqual,
  computeJsonToolSnapshotSuffix,
  decodeBooleanValue,
  decodeStringValue,
  encodeCanonicalArray,
  encodeCanonicalObject,
  encodeIntegerValue,
  isAbsentValue,
  isArrayValue,
  isEmptyStringValue,
  isNullValue,
  isObjectValue,
  JSON_SCHEMA_TYPES,
  type JsonObject,
  type JsonValue,
  NULL_VALUE,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
  readValueAtPointer,
} from '../value/index.ts'
import { evaluateWireAssertions } from './assertions.ts'
import {
  type StreamBudget,
  type StreamBudgetReservation,
  TextTracker,
  verifyArrayPrefix,
} from './budget.ts'
import type { DeliveryRangeTracker } from './delivery-range.ts'
import { measureJsonValueLimits, validateValueAgainstSchema } from './schema.ts'
import type {
  CompiledProtocolStreamSpec,
  CompiledStreamAction,
  CompiledStreamEntity,
  CompiledStreamEntityIdentity,
  CompiledStreamField,
  CompiledStreamIdentity,
} from './stream-compile.ts'
import {
  type CompiledSpecExpression,
  createBoundarySpecError,
  createSpecError,
  getWireBoundaryCode,
  measureUtf8ByteLength,
  parseNonNegativeInt64,
  type RejectDiagnosticSpec,
  type SpecEvalContext,
  STREAM_ENTITY_ACTIONS,
  STREAM_TERMINAL_ACTIONS,
  StreamActionKind,
  StreamFrameClass,
  StreamPayloadMode,
  WIRE_STREAM_STAGE,
} from './types.ts'

const ROOT_PATH = '/'
const STATE_PATH = '/state'
const DELIVERY_PATH = '/delivery'
const ARRAY_ELEMENT_INITIAL_DEPTH = 1

const REASON_RELEASED_VALIDATOR = 'released stream validator cannot accept another frame'
const REASON_ABORTED_FRAME = 'aborted output cannot accept another frame'
const REASON_REJECTED_FRAME = 'rejected stream state cannot accept another frame'
const REASON_UNMATCHED_ACTION = 'stream event does not match a declared action'
const REASON_ABORTED_FINISH = 'aborted output cannot finish successfully'
const REASON_REJECTED_FINISH = 'rejected stream state cannot finish'
const REASON_PREMATURE_EOF = 'stream ended before its declared terminal'
const REASON_RETAINED_ITEMS_LIMIT = 'stream retained state exceeds the item limit'
const REASON_RETAINED_BYTES_LIMIT = 'stream retained state exceeds the buffer limit'
const REASON_FIELD_EXPR_FAILED = 'stream field expression failed'
const REASON_IDENTITY_NONEMPTY_STRING = 'stream identity must be a nonempty string'
const REASON_COUNTER_NONNEGATIVE_INT = 'stream counter must be a nonnegative integer'
const REASON_IDENTITY_NONNEGATIVE_INT = 'stream identity must be a nonnegative integer'
const REASON_WHEN_FAILED = 'stream action condition failed'
const REASON_WHEN_BOOLEAN = 'stream action condition must produce a boolean'
const REASON_STREAM_IDENTITY_CHANGED = 'stream identity changed after it was established'
const REASON_KEY_EXPR_FAILED = 'stream identity key expression failed'
const REASON_KEY_NONEMPTY_STRING = 'stream identity key must be a nonempty string'
const REASON_KEYED_IDENTITY_CHANGED = 'stream identity changed at its established key'
const REASON_KEYED_IDENTITY_REUSED = 'stream identity was reused at another key'
const REASON_ACTION_NODE_LIMIT = 'stream action evaluation exceeds node limit'
const REASON_VALIDATION_AFTER_TERMINAL = 'validation action arrived after the declared terminal'
const REASON_FOREACH_REQUIRES_ARRAY = 'stream iteration requires an array'
const REASON_STATE_UPDATE_FAILED = 'state update expression failed'
const REASON_SEQUENCE_NONNEGATIVE_INT = 'stream sequence must be a nonnegative integer'
const REASON_SEQUENCE_STRICTLY_INCREASING = 'stream sequence must increase strictly'
const REASON_EVENT_AFTER_TERMINAL = 'event arrived after the declared terminal'
const REASON_DUPLICATE_START = 'stream started more than once'
const REASON_REQUIRES_START = 'event requires a preceding stream start'
const REASON_CONTROL_CHANGED_RESPONSE_ID = 'control frame changed the response identity'
const REASON_RESPONSE_ID_CHANGED = 'response identity changed'
const REASON_CONFLICTING_FRAME_CLASS = 'frame declares conflicting classes'
const REASON_FAILURE_REQUIRES_ERROR = 'failure event requires an error'
const REASON_ENTITY_START_CONFLICT = 'entity start conflicts with its registered key'
const REASON_UNKNOWN_ENTITY_DEF = 'unknown entity definition'
const REASON_ENTITY_REQUIRES_START = 'entity action requires a preceding start'
const REASON_ENTITY_TYPE_MISMATCH = 'entity action does not match its registered type'
const REASON_VERIFY_REQUIRES_COMPLETED = 'verification requires a completed entity'
const REASON_ENTITY_AFTER_COMPLETION = 'entity received an action after completion'
const REASON_REQUIRES_SEALED_PAYLOAD = 'entity completion requires a sealed payload'
const REASON_ENTITY_IDENTITY_CHANGED = 'entity identity changed'
const REASON_COMPLETED_ENTITY_NEW_IDENTITY = 'completed entity acquired a new identity'
const REASON_ENTITY_IDENTITY_REUSED = 'entity identity was reused at another key'
const REASON_START_REQUIRES_IDENTITY = 'entity start requires its declared identity'
const REASON_REQUIRES_PARENT = 'entity requires a registered parent'
const REASON_PARENT_RELATION_MISMATCH = 'parent entity does not satisfy its declared relation'
const REASON_START_UNDER_COMPLETED_PARENT = 'entity cannot start beneath a completed parent'
const REASON_PARENT_CHANGED = 'entity parent changed'
const REASON_ORDINAL_APPEND = 'child must append at its namespace ordinal'
const REASON_ORDINAL_CHANGED = 'child snapshot changed its position'
const REASON_PROPERTIES_OBJECT = 'entity properties require an object'
const REASON_COMPLETED_PROPERTIES_CHANGED = 'completed entity properties changed'
const REASON_PAYLOAD_AFTER_SEAL = 'payload arrived after it was sealed'
const REASON_JSON_SNAPSHOT_MISSING = 'JSON snapshot is missing'
const REASON_PAYLOAD_STRING = 'entity payload requires a string'
const REASON_TEXT_SNAPSHOT_CHANGED = 'entity snapshot changed its established content'
const REASON_JSON_SNAPSHOT_INVALID = 'entity snapshot contains invalid JSON'
const REASON_PLACEHOLDER_ARRAY = 'JSON placeholder cannot be an array'
const REASON_SNAPSHOT_SCHEMA_VIOLATION = 'entity snapshot violates its payload schema'
const REASON_JSON_SNAPSHOT_CHANGED = 'JSON snapshot changed established content'
const REASON_JSON_CHANGED_AFTER_SEAL = 'JSON payload changed after it was sealed'
const REASON_ARRAY_AFTER_SEAL = 'array arrived after its completion'
const REASON_ARRAY_OFFSET_MISMATCH = 'array position must append after its existing elements'
const REASON_ARRAY_NON_NULLABLE = 'array payload cannot be null'
const REASON_NULL_CHANGED_ARRAY = 'null snapshot changed an established array'
const REASON_ARRAY_ITEM_MISSING = 'array element is missing'
const REASON_ARRAY_REQUIRED = 'array payload requires an array'
const REASON_NULL_CHANGED_TO_ARRAY = 'completed null payload changed to an array'
const REASON_ARRAY_PREFIX_CHANGED = 'array snapshot changed its established prefix'
const REASON_COMPLETED_ARRAY_GREW = 'completed array acquired additional elements'
const REASON_ARRAY_ELEMENT_SCHEMA = 'array element violates its declared schema'
const REASON_CHILDREN_COUNT_MISMATCH = 'container snapshot does not match its registered children'
const REASON_CHILDREN_OMITTED = 'container snapshot omitted a completed child'
const REASON_CHILD_COLLECTION_OMITTED = 'entity snapshot omitted a registered child collection'
const REASON_FINISH_REQUIRES_IDENTITY = 'entity completion requires its declared identity'
const REASON_COMPLETED_ARRAY_UNOBSERVED = 'completed array requires an observed value'
const REASON_COMPLETED_ARRAY_SCHEMA = 'completed array violates its payload schema'
const REASON_COMPLETED_JSON_INVALID = 'completed entity requires valid JSON'
const REASON_COMPLETED_JSON_SCHEMA = 'completed entity violates its payload schema'
const REASON_CONTAINER_BEFORE_CHILDREN = 'container finished before its children'
const REASON_TERMINAL_OMITTED_ENTITY = 'terminal snapshot omitted a registered entity'
const REASON_STREAM_BEFORE_ENTITIES = 'stream finished before its entities'
const REASON_CONTIGUOUS_KEYS = 'completed namespace requires contiguous integer keys from zero'
const REASON_OBSERVE_REQUIRES_CLOSED = 'observation requires completed entities'

/** Options configuring a {@link WireStreamValidator} instance. */
export interface WireStreamValidatorOptions {
  readonly direction?: Direction
  readonly limits?: Limits
  readonly protocol?: Identity
  readonly budget?: StreamBudget
  readonly deliveryRanges?: DeliveryRangeTracker
}

interface EntityState {
  readonly definition: number
  readonly key: string
  readonly identities: string[]
  readonly identityPaths: string[]
  parent: EntityState | null
  ordinal: number
  hasOrdinal: boolean
  readonly children: Map<number, EntityState[]>
  properties: JsonValue
  readonly text: TextTracker
  array: JsonValue[] | null
  arrayBytes: number
  hasArrayValue: boolean
  isArrayNull: boolean
  jsonBuffer: string
  payloadPath: string
  isFinished: boolean
  isSealed: boolean
  isPlaceholder: boolean
  verifiedFrame: number
}

interface KeyedIdentityTable {
  readonly values: Map<string, string>
  readonly keys: Map<string, string> | null
}

interface FrameExecutionState {
  readonly rootCtx: SpecEvalContext
  sequence: bigint
  hasSequence: boolean
  hasCheckedSequence: boolean
  hasAction: boolean
  slots: JsonValue[]
  slotBytes: number
  hasStagedSlots: boolean
  steps: number
}

/**
 * Validates external wire stream frames independently of mapping execution.
 * Enforces responseId locking, strict monotonic int64 sequence numbers,
 * stream/entity identities, transactional `$state/<slot>` updates, placeholder
 * replacement, payload sealing, parent/child close ordering, EOF terminals,
 * and shared {@link StreamBudget} limits.
 */
export class WireStreamValidator {
  private readonly contract: CompiledProtocolStreamSpec
  private readonly direction: Direction
  private readonly limits: Limits
  private readonly protocol: Identity | undefined
  private readonly budget: StreamBudget | undefined
  private readonly deliveryRanges: DeliveryRangeTracker | undefined
  private reservation: StreamBudgetReservation | null = null

  private readonly entities: Array<Map<string, EntityState>>
  private readonly entityOrder: EntityState[] = []
  private readonly identityKeys: Array<Set<string>>
  private readonly identities: string[]
  private readonly identityBindings: Array<KeyedIdentityTable | null>
  private readonly entityIdentityKeys = new Map<string, Map<string, EntityState>>()

  private slots: JsonValue[]
  private slotBytes: number
  private entityCount = 0
  private openItems = 0
  private identityItems = 0
  private identityBytes = 0
  private snapshotBytes = 0
  private bufferedBytes = 0

  private responseIdValue = ''
  private hasStartedValue = false
  private isTerminalValue = false
  private sequenceValue = 0n
  private hasSequenceValue = false
  private frameNumber = 0
  private frameClassValue: StreamFrameClass = StreamFrameClass.ORDINARY
  private hasRejectedFrameValue = false
  private hasPendingDelivery = false
  private isDeliveryAbortedValue = false
  private isReleased = false

  constructor(contract: CompiledProtocolStreamSpec, options: WireStreamValidatorOptions = {}) {
    this.contract = contract
    this.direction = options.direction ?? Direction.DECODE_EVENT
    this.limits = options.limits ?? DEFAULT_LIMITS
    this.protocol = options.protocol
    this.budget = options.budget
    this.deliveryRanges = options.deliveryRanges

    this.entities = contract.namespaces.map(() => new Map<string, EntityState>())
    this.identityKeys = contract.namespaces.map(() => new Set<string>())
    this.identities = contract.identities.map(() => '')
    this.identityBindings = contract.identities.map(() => null)
    this.slots = contract.stateSlots.map((slot) => slot.initial ?? ABSENT_VALUE)
    this.slotBytes = contract.initialSlotBytes

    if (this.budget !== undefined) {
      this.budget.constrain(this.limits)
      this.reservation = this.budget.createReservation(
        this.countRetainedItems(),
        this.countRetainedBytes(),
      )
    }
  }

  /** Whether a `stream_start` action has been accepted. */
  get hasStarted(): boolean {
    return this.hasStartedValue
  }

  /** Whether a terminal action (`stream_finish`, `stream_fail`, `stream_cancel`) completed. */
  get isTerminal(): boolean {
    return this.isTerminalValue
  }

  /** Locked stream response ID, or empty string if not yet established. */
  get responseId(): string {
    return this.responseIdValue
  }

  /** Most recently accepted sequence counter, or `null` if none observed. */
  get lastSequence(): bigint | null {
    return this.hasSequenceValue ? this.sequenceValue : null
  }

  /** Frame class assigned during the most recently consumed frame. */
  get frameClass(): StreamFrameClass {
    return this.frameClassValue
  }

  /** Whether any frame failed validation, permanently closing this validator. */
  get hasRejectedFrame(): boolean {
    return this.hasRejectedFrameValue
  }

  /** Whether delivery was aborted via {@link abortDelivery}. */
  get isDeliveryAborted(): boolean {
    return this.isDeliveryAbortedValue
  }

  /** Return a snapshot of committed state slot values keyed by slot name. */
  getStateSlots(): Record<string, JsonValue> {
    return this.buildStateMap(this.slots)
  }

  /** Validate and advance the stream lifecycle for a single immutable frame. */
  consumeFrame(frame: JsonValue, context?: JsonObject): void {
    if (this.isReleased) {
      throw this.createStreamIssue(ROOT_PATH, REASON_RELEASED_VALIDATOR)
    }
    if (this.isDeliveryAbortedValue) {
      throw this.createStreamIssue(DELIVERY_PATH, REASON_ABORTED_FRAME)
    }
    if (this.hasRejectedFrameValue) {
      throw this.createStreamIssue(ROOT_PATH, REASON_REJECTED_FRAME)
    }
    this.hasPendingDelivery = false
    this.frameNumber += 1
    this.frameClassValue = StreamFrameClass.ORDINARY

    const rootCtx: SpecEvalContext = {
      input: frame,
      root: frame,
      context,
      state: this.buildStateMap(this.slots),
    }
    const frameState: FrameExecutionState = {
      rootCtx,
      sequence: this.sequenceValue,
      hasSequence: false,
      hasCheckedSequence: false,
      hasAction: false,
      slots: this.slots,
      slotBytes: this.slotBytes,
      hasStagedSlots: false,
      steps: 0,
    }

    try {
      const tag = this.readIdentityField(this.contract.discriminator, rootCtx)
      const actions = this.contract.events.get(tag)
      if (actions === undefined) {
        throw this.createStreamIssue(
          this.contract.discriminator.path,
          `undeclared stream event tag "${tag}"`,
        )
      }
      this.bindStreamIdentities(rootCtx, frameState)
      this.consumeActions(actions, rootCtx, frameState, '')
      if (!frameState.hasAction) {
        throw this.createStreamIssue(this.contract.discriminator.path, REASON_UNMATCHED_ACTION)
      }
      this.commitReservation(frameState.slotBytes)
      this.sequenceValue = frameState.sequence
      this.hasSequenceValue = this.hasSequenceValue || frameState.hasSequence
      if (frameState.hasStagedSlots) {
        this.slots = frameState.slots
        this.slotBytes = frameState.slotBytes
      }
      this.hasPendingDelivery = this.direction === Direction.ENCODE_EVENT
    } catch (error) {
      this.hasRejectedFrameValue = true
      throw error
    }
  }

  /** Confirm that the previously consumed frame (and any delivery ranges) was delivered. */
  commitDelivery(): void {
    if (this.isReleased || this.isDeliveryAbortedValue || !this.hasPendingDelivery) {
      return
    }
    this.deliveryRanges?.commit()
    this.hasPendingDelivery = false
    this.commitReservation(this.slotBytes)
  }

  /** Abort pending delivery and prevent any subsequent frame or successful finish. */
  abortDelivery(): void {
    this.isDeliveryAbortedValue = true
    this.hasPendingDelivery = false
    this.deliveryRanges?.abort()
  }

  /** Verify terminal completion (`lifecycle.eof === 'require_terminal'`) at stream EOF. */
  finishStream(): void {
    if (this.isDeliveryAbortedValue) {
      throw this.createStreamIssue(DELIVERY_PATH, REASON_ABORTED_FINISH)
    }
    if (this.hasRejectedFrameValue) {
      throw this.createStreamIssue(ROOT_PATH, REASON_REJECTED_FINISH)
    }
    if (!this.isTerminalValue) {
      throw this.createStreamIssue(this.contract.discriminator.path, REASON_PREMATURE_EOF)
    }
  }

  /** Release retained buffers and detach from any shared {@link StreamBudget}. */
  release(): void {
    if (this.isReleased) {
      return
    }
    this.isReleased = true
    this.hasPendingDelivery = false
    this.clearEntityBuffers()
    for (const table of this.entities) {
      table.clear()
    }
    this.entityOrder.length = 0
    for (const table of this.identityKeys) {
      table.clear()
    }
    this.entityIdentityKeys.clear()
    this.reservation?.release()
    this.reservation = null
  }

  private countRetainedItems(): number {
    const rangeItems = this.deliveryRanges?.retainedItems ?? 0
    return this.entityCount + this.identityItems + rangeItems
  }

  private countRetainedBytes(slotBytes = this.slotBytes): number {
    const rangeBytes = this.deliveryRanges?.retainedBytes ?? 0
    return this.identityBytes + this.snapshotBytes + slotBytes + this.bufferedBytes + rangeBytes
  }

  private commitReservation(slotBytes: number): void {
    this.reservation?.commit(this.countRetainedItems(), this.countRetainedBytes(slotBytes))
  }

  private checkRetainedItems(additional: number, path: string): void {
    const nextItems = this.countRetainedItems() + additional
    if (nextItems > this.limits.stateItems) {
      throw this.createStreamIssue(path, REASON_RETAINED_ITEMS_LIMIT, {
        code: IssueCode.LIMIT_EXCEEDED,
      })
    }
    this.reservation?.check(nextItems, this.countRetainedBytes())
  }

  private checkAdditionalRetainedBytes(
    additionalBytes: number,
    slotBytes: number,
    path: string,
  ): void {
    this.checkRetainedBytesTotal(this.countRetainedBytes(slotBytes) + additionalBytes, path)
  }

  private checkRetainedBytesTotal(totalBytes: number, path: string): void {
    if (totalBytes > this.limits.bufferBytes) {
      throw this.createStreamIssue(path, REASON_RETAINED_BYTES_LIMIT, {
        code: IssueCode.LIMIT_EXCEEDED,
      })
    }
    this.reservation?.check(this.countRetainedItems(), totalBytes)
  }

  private buildStateMap(slots: readonly JsonValue[]): Record<string, JsonValue> {
    const map: Record<string, JsonValue> = {}
    for (const [index, slot] of this.contract.stateSlots.entries()) {
      const value = slots[index]
      if (value !== undefined && !isAbsentValue(value)) {
        map[slot.name] = value
      }
    }
    return map
  }

  private readField(field: CompiledStreamField, ctx: SpecEvalContext): JsonValue {
    const selectedCtx = field.isFromRoot ? { ...ctx, input: ctx.root } : ctx
    if (field.value !== null) {
      try {
        return field.value(selectedCtx)
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error
        }
        throw this.createStreamIssue(field.path, REASON_FIELD_EXPR_FAILED, { cause: error })
      }
    }
    return readValueAtPointer(selectedCtx.input, field.rawPath)
  }

  private readIdentityValue(value: JsonValue, path: string): string {
    if (isAbsentValue(value)) {
      throw this.createStreamIssue(path, REASON_IDENTITY_NONEMPTY_STRING)
    }
    let text: string
    try {
      text = decodeStringValue(value)
    } catch (error) {
      throw this.createStreamIssue(path, REASON_IDENTITY_NONEMPTY_STRING, { cause: error })
    }
    if (text === '') {
      throw this.createStreamIssue(path, REASON_IDENTITY_NONEMPTY_STRING)
    }
    return text
  }

  private readIdentityField(field: CompiledStreamField, ctx: SpecEvalContext): string {
    return this.readIdentityValue(this.readField(field, ctx), field.path)
  }

  private readCounter(value: JsonValue, path: string): bigint {
    if (isAbsentValue(value)) {
      throw this.createStreamIssue(path, REASON_COUNTER_NONNEGATIVE_INT)
    }
    const parsed = parseNonNegativeInt64(value.raw)
    if (parsed === null) {
      throw this.createStreamIssue(path, REASON_COUNTER_NONNEGATIVE_INT)
    }
    return parsed
  }

  private isWhenSatisfied(
    when: CompiledStreamAction['when'],
    ctx: SpecEvalContext,
    path: string,
  ): boolean {
    if (when === null) {
      return true
    }
    let result: JsonValue
    try {
      result = when(ctx)
    } catch (error) {
      if (error instanceof ProtocolError) {
        throw error
      }
      throw this.createStreamIssue(path, REASON_WHEN_FAILED, { cause: error })
    }
    if (isAbsentValue(result)) {
      throw this.createStreamIssue(path, REASON_WHEN_BOOLEAN)
    }
    try {
      return decodeBooleanValue(result)
    } catch (error) {
      throw this.createStreamIssue(path, REASON_WHEN_BOOLEAN, { cause: error })
    }
  }

  private bindStreamIdentities(ctx: SpecEvalContext, frameState: FrameExecutionState): void {
    for (const [index, identity] of this.contract.identities.entries()) {
      if (!this.isWhenSatisfied(identity.when, ctx, identity.field.path)) {
        continue
      }
      const value = this.readField(identity.field, ctx)
      if (isAbsentValue(value)) {
        continue
      }
      const normalized = this.normalizeIdentity(
        identity.type,
        identity.isRaw,
        value,
        identity.field.path,
        identity.diagnostic,
      )
      if (identity.key !== null) {
        this.bindKeyedIdentity(index, identity, identity.key, normalized, ctx, frameState)
        continue
      }
      const previous = this.identities[index] ?? ''
      if (previous !== '') {
        if (previous !== normalized) {
          throw this.createBoundaryIssue(
            identity.diagnostic,
            identity.field.path,
            REASON_STREAM_IDENTITY_CHANGED,
          )
        }
        continue
      }
      const addedBytes = measureUtf8ByteLength(normalized)
      this.checkAdditionalRetainedBytes(addedBytes, frameState.slotBytes, identity.field.path)
      this.identities[index] = normalized
      this.identityBytes += addedBytes
    }
  }

  private bindKeyedIdentity(
    index: number,
    identity: CompiledStreamIdentity,
    keyExpr: CompiledSpecExpression,
    normalized: string,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    let keyValue: JsonValue
    try {
      keyValue = keyExpr(ctx)
    } catch (error) {
      throw this.createBoundaryIssue(
        identity.diagnostic,
        identity.keyPath,
        REASON_KEY_EXPR_FAILED,
        error,
      )
    }
    let key: string
    try {
      key = this.readIdentityValue(keyValue, identity.keyPath)
    } catch (error) {
      throw this.createBoundaryIssue(
        identity.diagnostic,
        identity.keyPath,
        REASON_KEY_NONEMPTY_STRING,
        error,
      )
    }

    let table = this.identityBindings[index] ?? null
    const previous = table?.values.get(key)
    if (previous !== undefined) {
      if (previous !== normalized) {
        throw this.createBoundaryIssue(
          identity.diagnostic,
          identity.field.path,
          REASON_KEYED_IDENTITY_CHANGED,
        )
      }
      return
    }
    if (identity.isUnique && table?.keys?.has(normalized)) {
      throw this.createBoundaryIssue(
        identity.diagnostic,
        identity.keyPath,
        REASON_KEYED_IDENTITY_REUSED,
      )
    }
    const hasSharedEntitySlot =
      identity.namespace >= 0 &&
      (Boolean(this.identityKeys[identity.namespace]?.has(key)) ||
        Boolean(this.entities[identity.namespace]?.has(key)))
    const additionalItems = hasSharedEntitySlot ? 0 : 1
    this.checkRetainedItems(additionalItems, identity.field.path)
    const addedBytes = measureUtf8ByteLength(key) + measureUtf8ByteLength(normalized)
    this.checkAdditionalRetainedBytes(addedBytes, frameState.slotBytes, identity.field.path)

    if (table === null) {
      table = {
        values: new Map(),
        keys: identity.isUnique ? new Map() : null,
      }
      this.identityBindings[index] = table
    }
    if (identity.namespace >= 0) {
      this.identityKeys[identity.namespace]?.add(key)
    }
    table.values.set(key, normalized)
    table.keys?.set(normalized, key)
    this.identityItems += additionalItems
    this.identityBytes += addedBytes
  }

  private normalizeIdentity(
    type: string,
    isRaw: boolean,
    value: JsonValue,
    path: string,
    diagnostic: RejectDiagnosticSpec | undefined,
  ): string {
    let normalized: string
    if (type === JSON_SCHEMA_TYPES.INTEGER) {
      try {
        normalized = this.readCounter(value, path).toString()
      } catch (error) {
        if (diagnostic === undefined) {
          throw error
        }
        throw this.createBoundaryIssue(diagnostic, path, REASON_IDENTITY_NONNEGATIVE_INT, error)
      }
    } else {
      try {
        normalized = this.readIdentityValue(value, path)
      } catch (error) {
        if (diagnostic === undefined) {
          throw error
        }
        throw this.createBoundaryIssue(diagnostic, path, REASON_IDENTITY_NONEMPTY_STRING, error)
      }
    }
    return isRaw ? value.raw : normalized
  }

  private consumeActions(
    actions: readonly CompiledStreamAction[],
    baseCtx: SpecEvalContext,
    frameState: FrameExecutionState,
    pathPrefix: string,
  ): void {
    for (const rawAction of actions) {
      frameState.steps += 1
      if (frameState.steps > this.limits.nodes) {
        throw this.createStreamIssue(pathPrefix || ROOT_PATH, REASON_ACTION_NODE_LIMIT, {
          code: IssueCode.LIMIT_EXCEEDED,
        })
      }
      const ctx: SpecEvalContext = {
        ...baseCtx,
        state: this.buildStateMap(frameState.slots),
      }
      const isCheckAction =
        rawAction.action === StreamActionKind.ASSERT ||
        rawAction.action === StreamActionKind.STATE_UPDATE
      if (isCheckAction) {
        this.checkSequence(frameState)
      }
      if (
        !this.isWhenSatisfied(
          rawAction.when,
          ctx,
          `${pathPrefix}${this.contract.discriminator.path}`,
        )
      ) {
        continue
      }
      const action = qualifyAction(rawAction, pathPrefix)
      if (isCheckAction) {
        this.executeCheckAction(action, ctx, frameState, pathPrefix)
        frameState.hasAction = true
        continue
      }
      if (action.foreach !== null) {
        this.consumeForEach(action, action.foreach, ctx, frameState)
        frameState.hasAction = true
        continue
      }
      this.checkActionPosition(action)
      const responseId = this.resolveActionResponseId(action, ctx)
      this.checkSequence(frameState)
      this.executeLifecycleAction(action, responseId, ctx, frameState)
      frameState.hasAction = true
    }
  }

  private executeCheckAction(
    action: CompiledStreamAction,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
    pathPrefix: string,
  ): void {
    if (this.isTerminalValue && !action.canFollowTerminal) {
      throw this.createStreamIssue(
        this.contract.discriminator.path,
        REASON_VALIDATION_AFTER_TERMINAL,
      )
    }
    if (action.action === StreamActionKind.ASSERT) {
      evaluateWireAssertions(action.assertions, ctx.input, ctx.root, {
        direction: this.direction,
        limits: this.limits,
        protocol: this.protocol,
        context: ctx.context,
        state: ctx.state,
        bindings: ctx.bindings,
        pathPrefix,
      })
      return
    }
    this.stageStateUpdates(action, ctx, frameState)
  }

  private consumeForEach(
    action: CompiledStreamAction,
    field: CompiledStreamField,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const collection = this.readField(field, ctx)
    if (isAbsentValue(collection)) {
      this.checkSequence(frameState)
      return
    }
    if (isNullValue(collection) || !isArrayValue(collection)) {
      throw this.createStreamIssue(field.path, REASON_FOREACH_REQUIRES_ARRAY)
    }
    const items = readJsonArray(collection)
    for (const [index, item] of items.entries()) {
      const bindings: Record<string, JsonValue> = ctx.bindings ? { ...ctx.bindings } : {}
      if (action.asBinding) {
        bindings[action.asBinding] = item
      }
      if (action.indexAsBinding) {
        bindings[action.indexAsBinding] = encodeIntegerValue(index)
      }
      const childCtx: SpecEvalContext = {
        ...ctx,
        input: item,
        item,
        index,
        bindings,
      }
      this.consumeActions(action.actions, childCtx, frameState, `${field.path}/${index}`)
    }
    this.checkSequence(frameState)
  }

  private stageStateUpdates(
    action: CompiledStreamAction,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const nextSlots = frameState.hasStagedSlots ? frameState.slots : [...frameState.slots]
    let nextBytes = frameState.slotBytes
    for (const update of action.updates) {
      const slot = this.contract.stateSlots[update.slotIndex]
      if (slot === undefined) {
        continue
      }
      let result: JsonValue
      try {
        result = update.expr(ctx)
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error
        }
        throw this.createStreamIssue(slot.path, REASON_STATE_UPDATE_FAILED, { cause: error })
      }
      const previous = nextSlots[update.slotIndex]
      const previousBytes =
        previous !== undefined && !isAbsentValue(previous) ? measureUtf8ByteLength(previous.raw) : 0
      if (isAbsentValue(result)) {
        nextBytes -= previousBytes
        nextSlots[update.slotIndex] = ABSENT_VALUE
        continue
      }
      validateValueAgainstSchema(result, slot.schema, slot.path, this.limits)
      nextBytes += measureUtf8ByteLength(result.raw) - previousBytes
      nextSlots[update.slotIndex] = result
    }
    this.checkRetainedBytesTotal(this.countRetainedBytes(nextBytes), STATE_PATH)
    frameState.slots = nextSlots
    frameState.slotBytes = nextBytes
    frameState.hasStagedSlots = true
  }

  private checkSequence(frameState: FrameExecutionState): void {
    const field = this.contract.sequence
    if (frameState.hasCheckedSequence || field === null) {
      return
    }
    const value = this.readField(field, frameState.rootCtx)
    if (isAbsentValue(value) && this.contract.isSequenceOptional) {
      frameState.hasCheckedSequence = true
      return
    }
    let sequence: bigint
    try {
      sequence = this.readCounter(value, field.path)
    } catch (error) {
      if (this.contract.sequenceDiagnostic === undefined) {
        throw error
      }
      throw this.createSequenceIssue(REASON_SEQUENCE_NONNEGATIVE_INT, error)
    }
    if (this.hasSequenceValue && sequence <= this.sequenceValue) {
      throw this.createSequenceIssue(REASON_SEQUENCE_STRICTLY_INCREASING)
    }
    frameState.sequence = sequence
    frameState.hasSequence = true
    frameState.hasCheckedSequence = true
  }

  private createSequenceIssue(reason: string, cause?: unknown): ProtocolError {
    const effectiveReason = this.contract.sequenceReason || reason
    const path = this.contract.sequence?.path ?? ''
    return this.createBoundaryIssue(this.contract.sequenceDiagnostic, path, effectiveReason, cause)
  }

  private checkActionPosition(action: CompiledStreamAction): void {
    if (this.isTerminalValue && !action.canFollowTerminal) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        this.contract.discriminator.path,
        REASON_EVENT_AFTER_TERMINAL,
      )
    }
    if (
      action.action === StreamActionKind.STREAM_START &&
      this.hasStartedValue &&
      !action.isImplicit
    ) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        this.contract.discriminator.path,
        REASON_DUPLICATE_START,
      )
    }
    if (
      action.action !== StreamActionKind.STREAM_START &&
      !action.canPrecedeResponse &&
      !this.hasStartedValue
    ) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        this.contract.discriminator.path,
        REASON_REQUIRES_START,
      )
    }
  }

  private resolveActionResponseId(action: CompiledStreamAction, ctx: SpecEvalContext): string {
    if (action.isResponseIndependent) {
      return ''
    }
    if (
      action.canPrecedeResponse &&
      (action.action === StreamActionKind.STREAM_FAIL ||
        action.action === StreamActionKind.STREAM_CANCEL)
    ) {
      return this.responseIdValue
    }
    const field = action.responseId
    if (field === null) {
      return ''
    }
    const value = this.readField(field, ctx)
    if (action.isControl) {
      if (isAbsentValue(value)) {
        return ''
      }
      const id = this.readIdentityValue(value, field.path)
      if (this.responseIdValue !== '' && this.responseIdValue !== id) {
        throw this.createStreamIssue(field.path, REASON_CONTROL_CHANGED_RESPONSE_ID)
      }
      return id
    }
    if (isAbsentValue(value) && this.contract.canInheritResponseId && this.hasStartedValue) {
      return this.responseIdValue
    }
    if (
      this.contract.isResponseIdOptional &&
      (isAbsentValue(value) || isNullValue(value) || isEmptyStringValue(value))
    ) {
      return this.responseIdValue
    }
    const id = this.readIdentityValue(value, field.path)
    if (this.hasStartedValue && this.responseIdValue !== '' && id !== this.responseIdValue) {
      throw this.createStreamIssue(field.path, REASON_RESPONSE_ID_CHANGED)
    }
    return id
  }

  private executeLifecycleAction(
    action: CompiledStreamAction,
    responseId: string,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    this.checkClosedNamespaces(action)
    if (action.frameClass !== StreamFrameClass.ORDINARY) {
      if (
        this.frameClassValue !== StreamFrameClass.ORDINARY &&
        this.frameClassValue !== action.frameClass
      ) {
        throw this.createStreamIssue(
          this.contract.discriminator.path,
          REASON_CONFLICTING_FRAME_CLASS,
        )
      }
      this.frameClassValue = action.frameClass
    }

    if (STREAM_ENTITY_ACTIONS.has(action.action)) {
      this.consumeEntity(action, ctx, frameState)
    } else if (action.action === StreamActionKind.STREAM_FINISH) {
      this.finishAllEntities(action)
    } else if (action.action === StreamActionKind.STREAM_FAIL) {
      const failureField = action.failure
      const failureValue = failureField ? this.readField(failureField, ctx) : ABSENT_VALUE
      if (isAbsentValue(failureValue) || isNullValue(failureValue)) {
        throw this.createStreamIssue(failureField?.path ?? '', REASON_FAILURE_REQUIRES_ERROR)
      }
    }

    if (
      !action.isControl &&
      !action.isResponseIndependent &&
      this.responseIdValue === '' &&
      responseId !== ''
    ) {
      const addedBytes = measureUtf8ByteLength(responseId)
      this.checkAdditionalRetainedBytes(
        addedBytes,
        frameState.slotBytes,
        action.responseId?.path ?? '',
      )
      this.responseIdValue = responseId
      this.identityBytes += addedBytes
    }
    if (action.action === StreamActionKind.STREAM_START) {
      this.hasStartedValue = true
    }
    if (STREAM_TERMINAL_ACTIONS.has(action.action)) {
      this.isTerminalValue = true
      this.clearEntityBuffers()
    }
  }

  private resolveEntityKey(
    namespaceSlot: number,
    field: CompiledStreamField,
    ctx: SpecEvalContext,
  ): string {
    const namespace = this.contract.namespaces[namespaceSlot]
    if (namespace?.keyType === JSON_SCHEMA_TYPES.STRING) {
      return this.readIdentityField(field, ctx)
    }
    return this.readCounter(this.readField(field, ctx), field.path).toString()
  }

  private consumeEntity(
    action: CompiledStreamAction,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const keyField = action.key
    if (keyField === null) {
      return
    }
    const key = this.resolveEntityKey(action.namespace, keyField, ctx)
    const table = this.entities[action.namespace]
    const { item, isNew } = this.resolveOrCreateEntityState(
      action,
      keyField,
      key,
      table,
      frameState,
    )

    this.validateEntityActionState(item, action, keyField.path)
    this.bindEntityIdentities(item, action, isNew, ctx, frameState)
    this.updateEntityRelations(item, action, isNew, ctx)
    this.updateEntityProperties(item, action, ctx, frameState)
    if (action.payload !== null) {
      this.consumeEntityPayload(item, action, action.payload, ctx, frameState)
    }
    if (action.childrenCount !== null) {
      this.checkEntityChildrenCount(item, action, action.childrenCount, ctx)
    }
    this.verifyEntityChildren(item, action)

    if (isNew) {
      this.registerNewEntityState(item, key, action.namespace, table)
    }
    if (action.action === StreamActionKind.ENTITY_FINISH && !item.isFinished) {
      this.finishEntity(item, action)
    }
    if (
      action.action === StreamActionKind.ENTITY_FINISH ||
      action.action === StreamActionKind.ENTITY_VERIFY
    ) {
      item.verifiedFrame = this.frameNumber
    }
    if (action.shouldSealPayload) {
      item.isSealed = true
    }
  }

  private resolveOrCreateEntityState(
    action: CompiledStreamAction,
    keyField: CompiledStreamField,
    key: string,
    table: Map<string, EntityState> | undefined,
    frameState: FrameExecutionState,
  ): { item: EntityState; isNew: boolean } {
    const existing = table?.get(key)
    if (action.action !== StreamActionKind.ENTITY_START) {
      if (existing === undefined) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          keyField.path,
          REASON_ENTITY_REQUIRES_START,
        )
      }
      return { item: existing, isNew: false }
    }
    if (existing !== undefined) {
      if (!action.isImplicit || existing.isFinished || existing.definition !== action.entity) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          keyField.path,
          REASON_ENTITY_START_CONFLICT,
        )
      }
      return { item: existing, isNew: false }
    }

    const entityDefinition = this.contract.entities[action.entity]
    if (entityDefinition === undefined) {
      throw this.createStreamIssue(keyField.path, REASON_UNKNOWN_ENTITY_DEF)
    }
    const hasSharedIdentity = Boolean(this.identityKeys[action.namespace]?.has(key))
    this.checkRetainedItems(hasSharedIdentity ? 0 : 1, keyField.path)
    this.checkAdditionalRetainedBytes(
      measureUtf8ByteLength(key),
      frameState.slotBytes,
      keyField.path,
    )

    return {
      isNew: true,
      item: {
        definition: action.entity,
        key,
        identities: entityDefinition.identities.map(() => ''),
        identityPaths: entityDefinition.identities.map(() => ''),
        parent: null,
        ordinal: 0,
        hasOrdinal: false,
        children: new Map(),
        properties: ABSENT_VALUE,
        text: new TextTracker(),
        array: null,
        arrayBytes: 0,
        hasArrayValue: false,
        isArrayNull: false,
        jsonBuffer: '',
        payloadPath: '',
        isFinished: false,
        isSealed: false,
        isPlaceholder: action.isPlaceholder,
        verifiedFrame: 0,
      },
    }
  }

  private validateEntityActionState(
    item: EntityState,
    action: CompiledStreamAction,
    keyPath: string,
  ): void {
    if (action.entity >= 0 && item.definition !== action.entity) {
      throw this.createBoundaryIssue(action.diagnostic, keyPath, REASON_ENTITY_TYPE_MISMATCH)
    }
    if (action.action === StreamActionKind.ENTITY_VERIFY && !item.isFinished) {
      throw this.createBoundaryIssue(action.diagnostic, keyPath, REASON_VERIFY_REQUIRES_COMPLETED)
    }
    const canVerify =
      action.action === StreamActionKind.ENTITY_VERIFY ||
      (action.action === StreamActionKind.ENTITY_FINISH && action.shouldVerifyCompleted)
    if (item.isFinished && !canVerify) {
      throw this.createBoundaryIssue(action.diagnostic, keyPath, REASON_ENTITY_AFTER_COMPLETION)
    }
    if (action.shouldRequireSealedPayload && !item.isSealed) {
      throw this.createBoundaryIssue(action.diagnostic, keyPath, REASON_REQUIRES_SEALED_PAYLOAD)
    }
  }

  private registerNewEntityState(
    item: EntityState,
    key: string,
    namespaceSlot: number,
    table: Map<string, EntityState> | undefined,
  ): void {
    if (this.identityKeys[namespaceSlot]?.has(key)) {
      this.identityItems -= 1
    }
    table?.set(key, item)
    this.entityOrder.push(item)
    this.entityCount += 1
    this.openItems += 1
    this.identityBytes += measureUtf8ByteLength(key)
    if (item.parent !== null) {
      let siblingList = item.parent.children.get(namespaceSlot)
      if (siblingList === undefined) {
        siblingList = []
        item.parent.children.set(namespaceSlot, siblingList)
      }
      siblingList.push(item)
    }
  }

  private bindEntityIdentities(
    item: EntityState,
    action: CompiledStreamAction,
    isNew: boolean,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const definition = this.contract.entities[item.definition]
    if (definition === undefined) {
      return
    }
    for (const selection of action.identities) {
      const identity = definition.identities[selection.slot]
      if (identity !== undefined) {
        this.bindSingleEntityIdentity(
          item,
          definition,
          action,
          selection.slot,
          selection.field,
          identity,
          ctx,
          frameState,
        )
      }
    }
    if (isNew) {
      this.verifyRequiredStartIdentities(item, definition, action)
    }
  }

  private bindSingleEntityIdentity(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    slot: number,
    field: CompiledStreamField,
    identity: CompiledStreamEntityIdentity,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    if ((item.identityPaths[slot] ?? '') === '') {
      const pathBytes = measureUtf8ByteLength(field.path)
      this.checkAdditionalRetainedBytes(pathBytes, frameState.slotBytes, field.path)
      item.identityPaths[slot] = field.path
      this.identityBytes += pathBytes
    }
    const value = this.readField(field, ctx)
    if (isAbsentValue(value) || (identity.isEmptyAllowed && isEmptyStringValue(value))) {
      return
    }
    const normalized = this.normalizeIdentity(
      identity.type,
      identity.isRaw,
      value,
      field.path,
      action.diagnostic,
    )
    const previous = item.identities[slot] ?? ''
    if (previous !== '') {
      if (previous !== normalized) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          field.path,
          REASON_ENTITY_IDENTITY_CHANGED,
        )
      }
      return
    }
    if (item.isFinished) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        field.path,
        REASON_COMPLETED_ENTITY_NEW_IDENTITY,
      )
    }
    const addedBytes = measureUtf8ByteLength(normalized)
    this.checkAdditionalRetainedBytes(addedBytes, frameState.slotBytes, field.path)
    if (identity.isUnique) {
      const tableKey = `${definition.namespace}:${identity.name}`
      let uniqueTable = this.entityIdentityKeys.get(tableKey)
      const existingOwner = uniqueTable?.get(normalized)
      if (existingOwner !== undefined && existingOwner !== item) {
        throw this.createBoundaryIssue(action.diagnostic, field.path, REASON_ENTITY_IDENTITY_REUSED)
      }
      if (uniqueTable === undefined) {
        uniqueTable = new Map()
        this.entityIdentityKeys.set(tableKey, uniqueTable)
      }
      uniqueTable.set(normalized, item)
    }
    item.identities[slot] = normalized
    this.identityBytes += addedBytes
  }

  private verifyRequiredStartIdentities(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
  ): void {
    for (const [slot, identity] of definition.identities.entries()) {
      if (identity.isRequiredAtStart && (item.identities[slot] ?? '') === '') {
        const matched = action.identities.find((entry) => entry.slot === slot)
        throw this.createBoundaryIssue(
          action.diagnostic,
          matched?.field.path ?? action.key?.path ?? '',
          REASON_START_REQUIRES_IDENTITY,
        )
      }
    }
  }

  private updateEntityRelations(
    item: EntityState,
    action: CompiledStreamAction,
    isNew: boolean,
    ctx: SpecEvalContext,
  ): void {
    const parentField = action.parent
    if (parentField === null) {
      return
    }
    const definition = this.contract.entities[item.definition]
    if (definition === undefined) {
      return
    }
    const parentKey = this.resolveEntityKey(definition.parentNamespace, parentField, ctx)
    const parent = this.entities[definition.parentNamespace]?.get(parentKey)
    if (parent === undefined) {
      throw this.createBoundaryIssue(action.diagnostic, parentField.path, REASON_REQUIRES_PARENT)
    }
    if (
      definition.parentEntities.length > 0 &&
      !definition.parentEntities.includes(parent.definition)
    ) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        parentField.path,
        REASON_PARENT_RELATION_MISMATCH,
      )
    }
    if (isNew) {
      if (parent.isFinished) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          parentField.path,
          REASON_START_UNDER_COMPLETED_PARENT,
        )
      }
      item.parent = parent
    } else if (item.parent !== parent) {
      throw this.createBoundaryIssue(action.diagnostic, parentField.path, REASON_PARENT_CHANGED)
    }

    const ordinalField = action.ordinal
    if (ordinalField === null) {
      return
    }
    const ordinalCounter = this.readCounter(this.readField(ordinalField, ctx), ordinalField.path)
    const siblings = parent.children.get(definition.namespace) ?? []
    if (isNew) {
      if (ordinalCounter !== BigInt(siblings.length)) {
        throw this.createBoundaryIssue(action.diagnostic, ordinalField.path, REASON_ORDINAL_APPEND)
      }
      item.ordinal = siblings.length
      item.hasOrdinal = true
      return
    }
    if (
      !item.hasOrdinal ||
      ordinalCounter !== BigInt(item.ordinal) ||
      siblings[item.ordinal] !== item
    ) {
      throw this.createBoundaryIssue(action.diagnostic, ordinalField.path, REASON_ORDINAL_CHANGED)
    }
  }

  private updateEntityProperties(
    item: EntityState,
    action: CompiledStreamAction,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const field = action.properties
    if (field === null) {
      return
    }
    const update = this.readField(field, ctx)
    if (isAbsentValue(update)) {
      return
    }
    if (!isObjectValue(update)) {
      throw this.createBoundaryIssue(action.diagnostic, field.path, REASON_PROPERTIES_OBJECT)
    }
    const mergedFields: Record<string, JsonValue> =
      action.action !== StreamActionKind.ENTITY_VERIFY && !isAbsentValue(item.properties)
        ? { ...readJsonObject(item.properties), ...readJsonObject(update) }
        : { ...readJsonObject(update) }
    const merged = encodeCanonicalObject(mergedFields)
    if (item.isFinished && !areValuesSemanticallyEqual(merged, item.properties)) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        field.path,
        REASON_COMPLETED_PROPERTIES_CHANGED,
      )
    }
    const previousBytes = isAbsentValue(item.properties)
      ? 0
      : measureUtf8ByteLength(item.properties.raw)
    const addedBytes = measureUtf8ByteLength(merged.raw) - previousBytes
    this.checkAdditionalRetainedBytes(addedBytes, frameState.slotBytes, field.path)
    item.properties = merged
    this.snapshotBytes += addedBytes
  }

  private consumeEntityPayload(
    item: EntityState,
    action: CompiledStreamAction,
    payloadField: CompiledStreamField,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    const definition = this.contract.entities[item.definition]
    if (definition === undefined) {
      return
    }
    const value = this.readField(payloadField, ctx)
    if (definition.isArray) {
      this.consumeEntityArray(item, definition, action, payloadField, value, ctx, frameState)
      return
    }
    if (
      item.isSealed &&
      (action.action === StreamActionKind.ENTITY_APPEND || action.shouldSealPayload)
    ) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        payloadField.path,
        REASON_PAYLOAD_AFTER_SEAL,
      )
    }
    const text = this.readNonArrayPayloadText(definition, action, payloadField.path, value)
    if (definition.payload === StreamPayloadMode.TEXT) {
      this.consumeEntityTextPayload(item, action, payloadField.path, text)
    } else {
      this.consumeEntityJson(item, definition, action, payloadField.path, text, frameState)
    }
    this.retainPayloadPath(item, payloadField.path, frameState)
  }

  private readNonArrayPayloadText(
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    path: string,
    value: JsonValue,
  ): string {
    if (definition.payload === StreamPayloadMode.JSON && action.isJsonValue) {
      if (isAbsentValue(value)) {
        throw this.createBoundaryIssue(action.diagnostic, path, REASON_JSON_SNAPSHOT_MISSING)
      }
      return value.raw
    }
    if (isAbsentValue(value)) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_PAYLOAD_STRING)
    }
    try {
      return decodeStringValue(value)
    } catch (error) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_PAYLOAD_STRING, error)
    }
  }

  private consumeEntityTextPayload(
    item: EntityState,
    action: CompiledStreamAction,
    path: string,
    text: string,
  ): void {
    if (action.action === StreamActionKind.ENTITY_APPEND) {
      item.text.appendDelta(text)
      return
    }
    let suffix: string
    try {
      suffix = item.text.computeSnapshotSuffix(text)
    } catch (error) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_TEXT_SNAPSHOT_CHANGED, error)
    }
    if ((item.isFinished || item.isSealed) && suffix !== '') {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_TEXT_SNAPSHOT_CHANGED)
    }
    item.text.appendDelta(suffix)
  }

  private consumeEntityJson(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    path: string,
    text: string,
    frameState: FrameExecutionState,
  ): void {
    let suffix = text
    // Placeholder seed (e.g. "{}") satisfies an idle entity start without constraining real chunks.
    const isReplacingPlaceholder =
      item.isPlaceholder &&
      action.action !== StreamActionKind.ENTITY_START &&
      (action.action !== StreamActionKind.ENTITY_APPEND || text !== '')
    const previous = isReplacingPlaceholder ? '' : item.jsonBuffer

    if (action.action !== StreamActionKind.ENTITY_APPEND) {
      let parsed: JsonValue
      try {
        parsed = parseRawJsonValue(text)
      } catch (error) {
        throw this.createBoundaryIssue(action.diagnostic, path, REASON_JSON_SNAPSHOT_INVALID, error)
      }
      if (action.isPlaceholder && isArrayValue(parsed)) {
        throw this.createBoundaryIssue(action.diagnostic, path, REASON_PLACEHOLDER_ARRAY)
      }
      if (definition.schema !== null) {
        try {
          validateValueAgainstSchema(parsed, definition.schema, path, this.limits)
        } catch (error) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            path,
            REASON_SNAPSHOT_SCHEMA_VIOLATION,
            error,
          )
        }
      }
      try {
        suffix = computeJsonToolSnapshotSuffix(previous, text)
      } catch (error) {
        throw this.createBoundaryIssue(action.diagnostic, path, REASON_JSON_SNAPSHOT_CHANGED, error)
      }
    }

    if ((item.isSealed || item.isFinished) && suffix !== '') {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_JSON_CHANGED_AFTER_SEAL)
    }
    const previousBytes = isReplacingPlaceholder ? measureUtf8ByteLength(item.jsonBuffer) : 0
    const suffixBytes = measureUtf8ByteLength(suffix)
    this.checkAdditionalRetainedBytes(suffixBytes - previousBytes, frameState.slotBytes, path)
    if (isReplacingPlaceholder) {
      this.bufferedBytes -= previousBytes
      item.jsonBuffer = ''
      item.isPlaceholder = false
    }
    item.jsonBuffer += suffix
    this.bufferedBytes += suffixBytes
  }

  private consumeEntityArray(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    payloadField: CompiledStreamField,
    value: JsonValue,
    ctx: SpecEvalContext,
    frameState: FrameExecutionState,
  ): void {
    if (
      item.isSealed &&
      (action.action === StreamActionKind.ENTITY_APPEND || action.shouldSealPayload)
    ) {
      throw this.createBoundaryIssue(action.diagnostic, payloadField.path, REASON_ARRAY_AFTER_SEAL)
    }
    const currentItems = item.array ?? []
    if (action.offset !== null) {
      const offset = this.readCounter(this.readField(action.offset, ctx), action.offset.path)
      if (offset !== BigInt(currentItems.length)) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          action.offset.path,
          REASON_ARRAY_OFFSET_MISMATCH,
        )
      }
    }
    if (isNullValue(value) && !action.isArrayItem) {
      this.consumeNullArrayPayload(
        item,
        definition,
        action,
        payloadField.path,
        currentItems,
        frameState,
      )
      return
    }

    const values = this.readArrayPayloadValues(action, payloadField.path, value)
    let offset = 0
    if (action.action !== StreamActionKind.ENTITY_APPEND) {
      if (item.isFinished && item.isArrayNull) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          payloadField.path,
          REASON_NULL_CHANGED_TO_ARRAY,
        )
      }
      try {
        offset = verifyArrayPrefix(currentItems, values, 0)
      } catch (error) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          payloadField.path,
          REASON_ARRAY_PREFIX_CHANGED,
          error,
        )
      }
    }
    if ((item.isFinished || item.isSealed) && offset !== values.length) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        payloadField.path,
        REASON_COMPLETED_ARRAY_GREW,
      )
    }

    this.appendValidatedArrayElements(
      item,
      definition,
      action,
      payloadField.path,
      values,
      offset,
      frameState,
    )
    if (
      action.action !== StreamActionKind.ENTITY_APPEND ||
      values.length !== 0 ||
      !item.hasArrayValue
    ) {
      item.hasArrayValue = true
      item.isArrayNull = false
    }
    this.retainPayloadPath(item, payloadField.path, frameState)
  }

  private consumeNullArrayPayload(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    path: string,
    currentItems: readonly JsonValue[],
    frameState: FrameExecutionState,
  ): void {
    if (!definition.schema?.isNullable) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_ARRAY_NON_NULLABLE)
    }
    if (
      action.action !== StreamActionKind.ENTITY_APPEND &&
      (currentItems.length !== 0 || (item.isFinished && !item.isArrayNull))
    ) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_NULL_CHANGED_ARRAY)
    }
    if (!item.hasArrayValue || action.action !== StreamActionKind.ENTITY_APPEND) {
      item.isArrayNull = true
    }
    item.hasArrayValue = true
    this.retainPayloadPath(item, path, frameState)
  }

  private readArrayPayloadValues(
    action: CompiledStreamAction,
    path: string,
    value: JsonValue,
  ): readonly JsonValue[] {
    if (action.isArrayItem) {
      if (isAbsentValue(value)) {
        throw this.createBoundaryIssue(action.diagnostic, path, REASON_ARRAY_ITEM_MISSING)
      }
      return [value]
    }
    if (!isArrayValue(value)) {
      throw this.createBoundaryIssue(action.diagnostic, path, REASON_ARRAY_REQUIRED)
    }
    return readJsonArray(value)
  }

  private appendValidatedArrayElements(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
    payloadPath: string,
    values: readonly JsonValue[],
    offset: number,
    frameState: FrameExecutionState,
  ): void {
    const targetArray = item.array ?? []
    for (let index = offset; index < values.length; index += 1) {
      const element = values[index]
      if (element === undefined) {
        continue
      }
      const elementPath = action.isArrayItem ? payloadPath : `${payloadPath}/${index}`
      const metrics = measureJsonValueLimits(
        element,
        this.limits,
        elementPath,
        ARRAY_ELEMENT_INITIAL_DEPTH,
      )
      if (definition.arrayItems !== null) {
        try {
          validateValueAgainstSchema(element, definition.arrayItems, elementPath, this.limits)
        } catch (error) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            elementPath,
            REASON_ARRAY_ELEMENT_SCHEMA,
            error,
          )
        }
      }
      this.checkAdditionalRetainedBytes(metrics.bytes, frameState.slotBytes, payloadPath)
      targetArray.push(element)
      item.arrayBytes += metrics.bytes
      this.bufferedBytes += metrics.bytes
    }
    item.array = targetArray
  }

  private retainPayloadPath(
    item: EntityState,
    path: string,
    frameState: FrameExecutionState,
  ): void {
    const delta = measureUtf8ByteLength(path) - measureUtf8ByteLength(item.payloadPath)
    if (delta > 0) {
      this.checkAdditionalRetainedBytes(delta, frameState.slotBytes, path)
    }
    item.payloadPath = path
    this.identityBytes += delta
  }

  private checkEntityChildrenCount(
    item: EntityState,
    action: CompiledStreamAction,
    field: CompiledStreamField,
    ctx: SpecEvalContext,
  ): void {
    const value = this.readField(field, ctx)
    if (isAbsentValue(value)) {
      return
    }
    const count = this.readCounter(value, field.path)
    const children = item.children.get(action.childrenNamespace) ?? []
    if (count !== BigInt(children.length)) {
      throw this.createBoundaryIssue(action.diagnostic, field.path, REASON_CHILDREN_COUNT_MISMATCH)
    }
    if (action.action !== StreamActionKind.ENTITY_START) {
      for (const child of children) {
        if (child.verifiedFrame !== this.frameNumber) {
          throw this.createBoundaryIssue(action.diagnostic, field.path, REASON_CHILDREN_OMITTED)
        }
      }
    }
  }

  private verifyEntityChildren(item: EntityState, action: CompiledStreamAction): void {
    for (const namespaceSlot of action.verifiedChildren) {
      const children = item.children.get(namespaceSlot) ?? []
      for (const child of children) {
        if (child.verifiedFrame !== this.frameNumber) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            action.key?.path ?? '',
            REASON_CHILD_COLLECTION_OMITTED,
          )
        }
      }
    }
  }

  private finishEntity(item: EntityState, action: CompiledStreamAction): void {
    const definition = this.contract.entities[item.definition]
    if (definition === undefined) {
      return
    }
    this.verifyCompletedEntityIdentities(item, definition, action)
    this.finalizeEntityPayload(item, definition, action)
    this.finishChildEntities(item, definition, action)
    item.isFinished = true
    this.openItems -= 1
  }

  private verifyCompletedEntityIdentities(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
  ): void {
    for (let slot = 0; slot < definition.identities.length; slot += 1) {
      if ((item.identities[slot] ?? '') === '') {
        const matched = action.identities.find((entry) => entry.slot === slot)
        throw this.createBoundaryIssue(
          action.diagnostic,
          item.identityPaths[slot] || matched?.field.path || action.key?.path || '',
          REASON_FINISH_REQUIRES_IDENTITY,
        )
      }
    }
  }

  private finalizeEntityPayload(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
  ): void {
    const payloadPath = item.payloadPath || action.key?.path || ''
    if (definition.isArray) {
      if (!item.hasArrayValue) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          payloadPath,
          REASON_COMPLETED_ARRAY_UNOBSERVED,
        )
      }
      if (definition.schema !== null && definition.schema.enumValues.length > 0) {
        const arrayValue = item.isArrayNull ? NULL_VALUE : encodeCanonicalArray(item.array ?? [])
        try {
          validateValueAgainstSchema(arrayValue, definition.schema, payloadPath, this.limits)
        } catch (error) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            payloadPath,
            REASON_COMPLETED_ARRAY_SCHEMA,
            error,
          )
        }
      }
      if (!definition.shouldRetainCompletedJson) {
        this.bufferedBytes -= item.arrayBytes
        item.array = null
        item.arrayBytes = 0
      }
      return
    }

    if (definition.payload !== StreamPayloadMode.JSON) {
      return
    }
    let parsed: JsonValue
    try {
      parsed = parseRawJsonValue(item.jsonBuffer)
    } catch (error) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        payloadPath,
        REASON_COMPLETED_JSON_INVALID,
        error,
      )
    }
    if (definition.schema !== null) {
      try {
        validateValueAgainstSchema(parsed, definition.schema, payloadPath, this.limits)
      } catch (error) {
        throw this.createBoundaryIssue(
          action.diagnostic,
          payloadPath,
          REASON_COMPLETED_JSON_SCHEMA,
          error,
        )
      }
    }
    if (!definition.shouldRetainCompletedJson) {
      this.bufferedBytes -= measureUtf8ByteLength(item.jsonBuffer)
      item.jsonBuffer = ''
    }
  }

  private finishChildEntities(
    item: EntityState,
    definition: CompiledStreamEntity,
    action: CompiledStreamAction,
  ): void {
    for (const namespaceSlot of definition.childNamespaces) {
      const children = item.children.get(namespaceSlot) ?? []
      for (const child of children) {
        if (child.isFinished) {
          continue
        }
        const childDefinition = this.contract.entities[child.definition]
        if (!childDefinition?.shouldCloseWithParent) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            action.key?.path ?? '',
            REASON_CONTAINER_BEFORE_CHILDREN,
          )
        }
        this.finishEntity(child, action)
      }
    }
  }

  private finishAllEntities(action: CompiledStreamAction): void {
    this.checkContiguousNamespaces(action)
    for (const item of this.entityOrder) {
      for (const requiredSlot of action.requiredEntities) {
        if (item.definition === requiredSlot && item.verifiedFrame !== this.frameNumber) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            this.contract.discriminator.path,
            REASON_TERMINAL_OMITTED_ENTITY,
          )
        }
      }
    }
    if (this.openItems !== 0 && !this.contract.shouldFinishOpenEntities) {
      throw this.createBoundaryIssue(
        action.diagnostic,
        this.contract.discriminator.path,
        REASON_STREAM_BEFORE_ENTITIES,
      )
    }
    // Parents are registered before children; iterate in reverse so children finish first.
    for (let index = this.entityOrder.length - 1; index >= 0; index -= 1) {
      const item = this.entityOrder[index]
      if (item !== undefined && !item.isFinished) {
        this.finishEntity(item, action)
      }
    }
  }

  private checkContiguousNamespaces(action: CompiledStreamAction): void {
    for (const [slot, namespace] of this.contract.namespaces.entries()) {
      const table = this.entities[slot]
      if (!namespace.hasContiguousKeys || table === undefined) {
        continue
      }
      for (let index = 0; index < table.size; index += 1) {
        if (!table.has(String(index))) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            namespace.keyPath,
            REASON_CONTIGUOUS_KEYS,
          )
        }
      }
    }
  }

  private checkClosedNamespaces(action: CompiledStreamAction): void {
    for (const slot of action.closedNamespaces) {
      const table = this.entities[slot]
      if (table === undefined) {
        continue
      }
      for (const entity of table.values()) {
        if (!entity.isFinished) {
          throw this.createBoundaryIssue(
            action.diagnostic,
            this.contract.discriminator.path,
            REASON_OBSERVE_REQUIRES_CLOSED,
          )
        }
      }
    }
  }

  private clearEntityBuffers(): void {
    for (const entity of this.entityOrder) {
      entity.jsonBuffer = ''
      entity.array = null
      entity.arrayBytes = 0
    }
    this.bufferedBytes = 0
  }

  private createBoundaryIssue(
    diagnostic: RejectDiagnosticSpec | undefined,
    path: string,
    reason: string,
    cause?: unknown,
  ): ProtocolError {
    return createBoundarySpecError(diagnostic, path, reason, {
      direction: this.direction,
      fallbackStage: WIRE_STREAM_STAGE,
      protocol: this.protocol,
      cause,
    })
  }

  private createStreamIssue(
    path: string,
    reason: string,
    options: { code?: IssueCode; cause?: unknown } = {},
  ): ProtocolError {
    const code = options.code ?? getWireBoundaryCode(this.direction)
    return createSpecError(code, path, reason, {
      direction: this.direction,
      stage: WIRE_STREAM_STAGE,
      protocol: this.protocol,
      cause: options.cause,
    })
  }
}

function qualifyNonNullField(field: CompiledStreamField, pathPrefix: string): CompiledStreamField {
  if (field.path === '' || field.isFromRoot) {
    return field
  }
  return { ...field, path: `${pathPrefix}${field.path}` }
}

function qualifyOptionalField(
  field: CompiledStreamField | null,
  pathPrefix: string,
): CompiledStreamField | null {
  return field === null ? null : qualifyNonNullField(field, pathPrefix)
}

function qualifyAction(action: CompiledStreamAction, pathPrefix: string): CompiledStreamAction {
  if (pathPrefix === '') {
    return action
  }
  return {
    ...action,
    foreach: qualifyOptionalField(action.foreach, pathPrefix),
    responseId: qualifyOptionalField(action.responseId, pathPrefix),
    key: qualifyOptionalField(action.key, pathPrefix),
    parent: qualifyOptionalField(action.parent, pathPrefix),
    ordinal: qualifyOptionalField(action.ordinal, pathPrefix),
    offset: qualifyOptionalField(action.offset, pathPrefix),
    payload: qualifyOptionalField(action.payload, pathPrefix),
    properties: qualifyOptionalField(action.properties, pathPrefix),
    childrenCount: qualifyOptionalField(action.childrenCount, pathPrefix),
    failure: qualifyOptionalField(action.failure, pathPrefix),
    identities: action.identities.map((selection) => ({
      ...selection,
      field: qualifyNonNullField(selection.field, pathPrefix),
    })),
  }
}
