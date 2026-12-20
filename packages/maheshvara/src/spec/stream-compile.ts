/**
 * Static compiler for `ProtocolStreamSpec` matching Go
 * `compilePackageStreamContract` in `package_runtime.go`.
 */

import { DEFAULT_LIMITS, IssueCode, type Limits } from '../core/index.ts'
import {
  escapeJsonPointerToken,
  isAbsentValue,
  JSON_SCHEMA_TYPES,
  type JsonSchemaType,
  type JsonValue,
} from '../value/index.ts'
import {
  type CompiledSpecConstraints,
  type CompiledWireAssertion,
  compileWireAssertions,
} from './assertions.ts'
import {
  type CompiledValueSchema,
  compileValueSchema,
  validateValueAgainstSchema,
} from './schema.ts'
import {
  type CompiledSpecExpression,
  createSpecError,
  DEFINITION_IDENTIFIER_PATTERN,
  EntityIdentityRequiredAt,
  IdentityComparisonMode,
  isStreamFrameClass,
  measureUtf8ByteLength,
  type ProtocolStreamActionSpec,
  type ProtocolStreamEntityIdentitySpec,
  type ProtocolStreamEntitySpec,
  type ProtocolStreamIdentitySpec,
  type ProtocolStreamNamespaceSpec,
  type ProtocolStreamSpec,
  type ProtocolStreamValueSpec,
  type ProtocolWireStateSlot,
  parseSpecJsonPointer,
  type RejectDiagnosticSpec,
  type SpecExpressionCompileHook,
  STREAM_ENTITY_ACTIONS,
  STREAM_TERMINAL_ACTIONS,
  StreamActionKind,
  StreamFrameClass,
  StreamOpenEntityPolicy,
  StreamPayloadEncoding,
  StreamPayloadMode,
  sortStrings,
  VALID_ENTITY_REQUIRED_AT,
  VALID_IDENTITY_COMPARISONS,
  VALID_STREAM_EOF_POLICIES,
  VALID_STREAM_OPEN_ENTITY_POLICIES,
  VALID_STREAM_PAYLOAD_MODES,
  validateBoundaryDiagnostic,
  WIRE_STAGE,
} from './types.ts'

const DEFAULT_STREAM_PATH = '/stream'
const INITIAL_ACTION_DEPTH = 1
const UNASSIGNED_SLOT = -1
const FOREACH_ACTION_NAME = 'foreach'

const ALL_LIFECYCLE_ACTIONS: ReadonlySet<string> = new Set([
  StreamActionKind.STREAM_START,
  StreamActionKind.ENTITY_START,
  StreamActionKind.ENTITY_APPEND,
  StreamActionKind.ENTITY_SNAPSHOT,
  StreamActionKind.ENTITY_VERIFY,
  StreamActionKind.ENTITY_FINISH,
  StreamActionKind.STREAM_FINISH,
  StreamActionKind.STREAM_FAIL,
  StreamActionKind.STREAM_CANCEL,
  StreamActionKind.OBSERVE,
  StreamActionKind.CONTROL,
])

const REASON_INVALID_LIFECYCLE = 'requires EOF require_terminal and openEntities reject or finish'
const REASON_REQUIRES_SEQUENCE = 'requires a sequence selector'
const REASON_REQUIRES_SEQUENCE_DIAGNOSTIC = 'requires a sequence diagnostic'
const REASON_INVALID_EVENT_TABLE = 'requires a nonempty bounded event table'
const REASON_EMPTY_EVENT_TAG = 'empty event tag'
const REASON_INVALID_FIELD_POINTER = 'requires a non-root pointer within the depth limit'
const REASON_INVALID_STATE_IDENTIFIER = 'invalid state slot identifier'
const REASON_DECLARATION_NODE_LIMIT = 'declaration count exceeds configuration node limit'
const REASON_INVALID_NAMESPACE = 'requires an identifier and string or integer keys'
const REASON_CONTIGUOUS_REQUIRES_INT = 'contiguousKeys requires integer keys'
const REASON_KEY_PATH_REQUIRES_CONTIGUOUS = 'requires contiguousKeys'
const REASON_INVALID_ENTITY_HEADER = 'requires a name and declared namespace'
const REASON_INVALID_ENTITY_PAYLOAD = 'requires none, text or json'
const REASON_PAYLOAD_SCHEMA_JSON_ONLY = 'only json entities have a completion schema'
const REASON_INVALID_PARENT_NAMESPACE = 'requires a distinct declared namespace'
const REASON_CLOSE_WITH_PARENT_REQUIRES_PARENT = 'requires a parent namespace'
const REASON_INVALID_PARENT_ENTITIES = 'requires distinct entities in its parent namespace'
const REASON_INVALID_ENTITY_IDENTITY = 'invalid identity contract'
const REASON_IDENTITY_NODE_LIMIT = 'identity declarations exceed the configuration node limit'
const REASON_INVALID_STREAM_IDENTITY =
  'identity fields require distinct paths and string or integer types'
const REASON_INVALID_COMPARISON = 'requires raw_json or the default typed equality'
const REASON_IDENTITY_REQUIRES_KEY = 'unique, keyPath and namespace require a key expression'
const REASON_UNKNOWN_NAMESPACE = 'unknown entity namespace'
const REASON_INVALID_ACTIONS = 'requires nonempty bounded actions'
const REASON_NESTED_REQUIRES_FOREACH = 'nested actions require foreach'
const REASON_CHECK_SEPARATE_ACTION = 'assertions and updates require their own actions'
const REASON_FOREACH_ONLY_ITERATION = 'foreach only declares iteration and nested actions'
const REASON_ASSERT_REQUIRES_ASSERTIONS =
  'assert action requires nonempty assertions and no updates'
const REASON_STATE_UPDATE_REQUIRES_UPDATES =
  'state_update action requires nonempty updates and no assertions'
const REASON_UNKNOWN_LIFECYCLE_ACTION = 'unknown external lifecycle action'
const REASON_RESPONSE_INDEPENDENT = 'requires an ordinary observation allowed before start'
const REASON_FRAME_CLASS_OBSERVE_ONLY = 'only observations declare a frame class'
const REASON_FRAME_CLASS_VALUES = 'requires generated, auxiliary, state or control'
const REASON_FRAME_CLASS_STATE = 'state requires an observation'
const REASON_IMPLICIT_START_ONLY = 'requires a start action'
const REASON_ALLOW_BEFORE_START = 'only observation or failure may precede start'
const REASON_AFTER_TERMINAL = 'only observation may follow terminal'
const REASON_STREAM_FAIL_ERROR_ONLY = 'only stream_fail requires an error selector'
const REASON_ENTITY_KEY_TARGET = 'entity actions require key and exactly one entity or namespace'
const REASON_NAMESPACE_FINISH_ONLY = 'namespace-only lookup requires entity_finish'
const REASON_UNKNOWN_ENTITY_OR_NAMESPACE = 'unknown entity or namespace'
const REASON_ENTITY_SELECTORS_ONLY = 'entity selectors require an entity action'
const REASON_NAMESPACE_FINISH_NO_PAYLOAD = 'namespace finish cannot redefine entity payloads'
const REASON_SEAL_REQUIRES_SNAPSHOT = 'sealPayload requires snapshot'
const REASON_SEALED_FINISH_ONLY = 'requireSealedPayload and verifyCompleted require finish'
const REASON_ORDINAL_REQUIRES_PARENT = 'requires parent'
const REASON_PLACEHOLDER_INVALID = 'requires an explicit JSON entity start with a non-array payload'
const REASON_PARENT_AGREEMENT = 'must agree with entity parent namespace'
const REASON_REQUIRE_SEALED_PAYLOAD = 'requires an entity with a payload'
const REASON_INVALID_ACTION_PAYLOAD = 'missing or incompatible entity payload'
const REASON_ARRAY_ENCODING = 'array payloads require value; append also permits item'
const REASON_JSON_ENCODING = 'json snapshots require json_text or value'
const REASON_ENCODING_JSON_ONLY = 'encoding belongs to json payloads'
const REASON_OFFSET_ARRAY_APPEND = 'requires an array append'
const REASON_VERIFY_CHILDREN_ACTION = 'requires entity verification or completion'
const REASON_VERIFY_CHILDREN_DISTINCT = 'requires distinct child namespaces'
const REASON_UNDECLARED_IDENTITY = 'undeclared identity'
const REASON_CHILD_NAMESPACE_REQUIRED = 'requires a child namespace'
const REASON_CHILD_NAMESPACE_AMBIGUOUS = 'required for multiple child namespaces'
const REASON_CHILD_NAMESPACE_REQUIRES_COUNT = 'requires childrenCount'
const REASON_REQUIRE_VERIFIED_FINISH = 'requires stream_finish'
const REASON_REQUIRE_VERIFIED_ENTITIES = 'requires distinct declared entities'
const REASON_REQUIRE_CLOSED_OBSERVE = 'requires an observation'
const REASON_REQUIRE_CLOSED_NAMESPACES = 'requires distinct declared namespaces'
const REASON_INCOMPLETE_STREAM_LIFECYCLE = 'requires a stream start and terminal action'
const REASON_ENTITY_NO_START = 'entity has no start action'

/** Compiled selector reading a value by RFC 6901 pointer or expression. */
export interface CompiledStreamField {
  readonly path: string
  readonly rawPath: string
  readonly pointer: readonly string[]
  readonly value: CompiledSpecExpression | null
  readonly isFromRoot: boolean
}

/** Compiled declared stream state slot. */
export interface CompiledStreamStateSlot {
  readonly name: string
  readonly path: string
  readonly schema: CompiledValueSchema
  readonly initial: JsonValue | undefined
}

/** Compiled entity namespace definition. */
export interface CompiledStreamNamespace {
  readonly name: string
  readonly keyType: JsonSchemaType
  readonly hasContiguousKeys: boolean
  readonly keyPath: string
}

/** Compiled entity-level identity rule. */
export interface CompiledStreamEntityIdentity {
  readonly name: string
  readonly type: JsonSchemaType
  readonly isRequiredAtStart: boolean
  readonly isRaw: boolean
  readonly isUnique: boolean
  readonly isEmptyAllowed: boolean
}

/** Compiled external stream entity definition. */
export interface CompiledStreamEntity {
  readonly index: number
  readonly name: string
  readonly namespace: number
  readonly payload: StreamPayloadMode
  readonly isArray: boolean
  readonly schema: CompiledValueSchema | null
  readonly arrayItems: CompiledValueSchema | null
  readonly parentNamespace: number
  readonly parentEntities: readonly number[]
  readonly childNamespaces: readonly number[]
  readonly shouldCloseWithParent: boolean
  readonly identities: readonly CompiledStreamEntityIdentity[]
  readonly shouldRetainCompletedJson: boolean
}

/** Compiled stream-level identity binding rule. */
export interface CompiledStreamIdentity {
  readonly namespace: number
  readonly field: CompiledStreamField
  readonly type: JsonSchemaType
  readonly when: CompiledSpecExpression | null
  readonly key: CompiledSpecExpression | null
  readonly keyPath: string
  readonly isRaw: boolean
  readonly isUnique: boolean
  readonly diagnostic: RejectDiagnosticSpec | undefined
}

/** Compiled entity identity selector attached to an action. */
export interface CompiledEntityIdentitySelection {
  readonly slot: number
  readonly field: CompiledStreamField
}

/** Compiled `state_update` assignment attached to an action. */
export interface CompiledStreamStateUpdate {
  readonly slotName: string
  readonly slotIndex: number
  readonly expr: CompiledSpecExpression
}

/** Compiled ordered lifecycle or validation action. */
export interface CompiledStreamAction {
  readonly action: string
  readonly isControl: boolean
  readonly isImplicit: boolean
  readonly isResponseIndependent: boolean
  readonly canPrecedeResponse: boolean
  readonly canFollowTerminal: boolean
  readonly isArrayItem: boolean
  readonly isJsonValue: boolean
  readonly isPlaceholder: boolean
  readonly shouldSealPayload: boolean
  readonly shouldRequireSealedPayload: boolean
  readonly shouldVerifyCompleted: boolean
  readonly frameClass: StreamFrameClass
  readonly entity: number
  readonly namespace: number
  readonly childrenNamespace: number
  readonly when: CompiledSpecExpression | null
  readonly foreach: CompiledStreamField | null
  readonly asBinding: string | undefined
  readonly indexAsBinding: string | undefined
  readonly actions: readonly CompiledStreamAction[]
  readonly responseId: CompiledStreamField | null
  readonly key: CompiledStreamField | null
  readonly parent: CompiledStreamField | null
  readonly ordinal: CompiledStreamField | null
  readonly offset: CompiledStreamField | null
  readonly payload: CompiledStreamField | null
  readonly properties: CompiledStreamField | null
  readonly childrenCount: CompiledStreamField | null
  readonly failure: CompiledStreamField | null
  readonly identities: readonly CompiledEntityIdentitySelection[]
  readonly verifiedChildren: readonly number[]
  readonly requiredEntities: readonly number[]
  readonly closedNamespaces: readonly number[]
  readonly assertions: readonly CompiledWireAssertion[]
  readonly updates: readonly CompiledStreamStateUpdate[]
  readonly diagnostic: RejectDiagnosticSpec | undefined
}

/** Fully validated and compiled `ProtocolStreamSpec`. */
export interface CompiledProtocolStreamSpec {
  readonly discriminator: CompiledStreamField
  readonly responseId: CompiledStreamField
  readonly sequence: CompiledStreamField | null
  readonly canInheritResponseId: boolean
  readonly isResponseIdOptional: boolean
  readonly isSequenceOptional: boolean
  readonly sequenceDiagnostic: RejectDiagnosticSpec | undefined
  readonly sequenceReason: string
  readonly shouldFinishOpenEntities: boolean
  readonly stateSlots: readonly CompiledStreamStateSlot[]
  readonly stateSlotIndex: ReadonlyMap<string, number>
  readonly initialSlotBytes: number
  readonly namespaces: readonly CompiledStreamNamespace[]
  readonly namespaceSlots: ReadonlyMap<string, number>
  readonly entities: readonly CompiledStreamEntity[]
  readonly entitySlots: ReadonlyMap<string, number>
  readonly identities: readonly CompiledStreamIdentity[]
  readonly events: ReadonlyMap<string, readonly CompiledStreamAction[]>
}

/** Options for {@link compileProtocolStreamSpec}. */
export interface StreamCompileOptions {
  readonly path?: string
  readonly limits?: Limits
  readonly constraints?: CompiledSpecConstraints
  readonly compileExpr: SpecExpressionCompileHook
}

interface MutableStreamEntity {
  readonly index: number
  readonly name: string
  readonly namespace: number
  readonly payload: StreamPayloadMode
  readonly isArray: boolean
  readonly schema: CompiledValueSchema | null
  readonly arrayItems: CompiledValueSchema | null
  readonly parentNamespace: number
  parentEntities: number[]
  readonly childNamespaces: number[]
  readonly shouldCloseWithParent: boolean
  readonly identities: readonly CompiledStreamEntityIdentity[]
  shouldRetainCompletedJson: boolean
}

interface StreamCompilerState {
  actionCount: number
  readonly limits: Limits
  readonly constraints: CompiledSpecConstraints | undefined
  readonly compileExpr: SpecExpressionCompileHook
  readonly seenActions: Set<string>
  readonly seenEntityActions: Map<number, Set<string>>
  readonly namespaceSlots: Map<string, number>
  readonly namespaces: CompiledStreamNamespace[]
  readonly entitySlots: Map<string, number>
  readonly entities: MutableStreamEntity[]
  readonly stateSlotIndex: Map<string, number>
  readonly stateSlots: CompiledStreamStateSlot[]
  responseIdField: CompiledStreamField
}

interface EntityActionTarget {
  readonly entitySlot: number
  readonly namespaceSlot: number
  readonly entity: MutableStreamEntity | null
}

interface EntityPayloadEncoding {
  readonly isArrayItem: boolean
  readonly isJsonValue: boolean
}

interface EntitySelectorCompileResult {
  readonly entity: number
  readonly namespace: number
  readonly childrenNamespace: number
  readonly isArrayItem: boolean
  readonly isJsonValue: boolean
  readonly key: CompiledStreamField | null
  readonly parent: CompiledStreamField | null
  readonly ordinal: CompiledStreamField | null
  readonly offset: CompiledStreamField | null
  readonly payload: CompiledStreamField | null
  readonly properties: CompiledStreamField | null
  readonly childrenCount: CompiledStreamField | null
  readonly identities: readonly CompiledEntityIdentitySelection[]
  readonly verifiedChildren: readonly number[]
  readonly requiredEntities: readonly number[]
}

/**
 * Compile and statically validate a {@link ProtocolStreamSpec}, checking
 * lifecycle completeness (`stream_start` + terminal, every entity started),
 * entity/namespace relations, state slots, and action selector compatibility.
 */
export function compileProtocolStreamSpec(
  spec: ProtocolStreamSpec,
  options: StreamCompileOptions,
): CompiledProtocolStreamSpec {
  const path = options.path ?? DEFAULT_STREAM_PATH
  const limits = options.limits ?? DEFAULT_LIMITS

  validateStreamSpecHeader(spec, path)

  const discriminatorBase = compileStreamField(spec.discriminator, `${path}/discriminator`, limits)
  const responseIdBase = compileStreamField(spec.responseId, `${path}/responseId`, limits, true)
  const sequence =
    spec.sequence !== undefined && spec.sequence !== ''
      ? compileStreamField(spec.sequence, `${path}/sequence`, limits)
      : null

  const eventTags = sortStrings(Object.keys(spec.events))
  if (eventTags.length === 0 || eventTags.length > limits.nodes) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/events`,
      REASON_INVALID_EVENT_TABLE,
      { stage: WIRE_STAGE },
    )
  }

  const state: StreamCompilerState = {
    actionCount: 0,
    limits,
    constraints: options.constraints,
    compileExpr: options.compileExpr,
    seenActions: new Set(),
    seenEntityActions: new Map(),
    namespaceSlots: new Map(),
    namespaces: [],
    entitySlots: new Map(),
    entities: [],
    stateSlotIndex: new Map(),
    stateSlots: [],
    responseIdField: responseIdBase,
  }

  const initialSlotBytes = compileStateSlots(spec.state, `${path}/state`, state)
  compileNamespacesAndEntities(spec, path, state)

  const discriminator = attachOptionalFieldValue(
    discriminatorBase,
    spec.discriminatorValue,
    `${path}/discriminatorValue`,
    false,
    state,
  )
  const responseId = attachOptionalFieldValue(
    responseIdBase,
    spec.responseIdValue,
    `${path}/responseIdValue`,
    false,
    state,
  )
  state.responseIdField = responseId

  const identities = compileStreamIdentities(spec.identities, `${path}/identities`, state)
  const events = new Map<string, readonly CompiledStreamAction[]>()
  for (const tag of eventTags) {
    const tagPath = `${path}/events/${escapeJsonPointerToken(tag)}`
    if (tag === '') {
      throw createSpecError(IssueCode.INVALID_DEFINITION, tagPath, REASON_EMPTY_EVENT_TAG, {
        stage: WIRE_STAGE,
      })
    }
    const rawActions = spec.events[tag] ?? []
    events.set(tag, compileActions(rawActions, tagPath, INITIAL_ACTION_DEPTH, false, state))
  }

  validateLifecycleCompleteness(path, state)

  return {
    discriminator,
    responseId,
    sequence,
    canInheritResponseId: Boolean(spec.inheritResponseId),
    isResponseIdOptional: Boolean(spec.optionalResponseId),
    isSequenceOptional: Boolean(spec.optionalSequence),
    sequenceDiagnostic: spec.sequenceDiagnostic ? { ...spec.sequenceDiagnostic } : undefined,
    sequenceReason: spec.sequenceReason ?? '',
    shouldFinishOpenEntities: spec.lifecycle.openEntities === StreamOpenEntityPolicy.FINISH,
    stateSlots: state.stateSlots,
    stateSlotIndex: state.stateSlotIndex,
    initialSlotBytes,
    namespaces: state.namespaces,
    namespaceSlots: state.namespaceSlots,
    entities: state.entities,
    entitySlots: state.entitySlots,
    identities,
    events,
  }
}

function validateStreamSpecHeader(spec: ProtocolStreamSpec, path: string): void {
  if (
    !VALID_STREAM_EOF_POLICIES.has(spec.lifecycle.eof) ||
    !VALID_STREAM_OPEN_ENTITY_POLICIES.has(spec.lifecycle.openEntities)
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/lifecycle`,
      REASON_INVALID_LIFECYCLE,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.optionalSequence && !spec.sequence) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/optionalSequence`,
      REASON_REQUIRES_SEQUENCE,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.sequenceReason && spec.sequenceDiagnostic === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/sequenceReason`,
      REASON_REQUIRES_SEQUENCE_DIAGNOSTIC,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.sequenceDiagnostic !== undefined) {
    if (!spec.sequence) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${path}/sequenceDiagnostic`,
        REASON_REQUIRES_SEQUENCE,
        { stage: WIRE_STAGE },
      )
    }
    validateBoundaryDiagnostic(spec.sequenceDiagnostic, `${path}/sequenceDiagnostic`)
  }
}

function compileStreamField(
  pointer: string,
  path: string,
  limits: Limits,
  isFromRoot = false,
): CompiledStreamField {
  const parts = parseSpecJsonPointer(pointer, path, WIRE_STAGE)
  if (parts.length === 0 || parts.length > limits.depth) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_INVALID_FIELD_POINTER, {
      stage: WIRE_STAGE,
    })
  }
  return { path: pointer, rawPath: pointer, pointer: parts, value: null, isFromRoot }
}

function attachOptionalFieldValue(
  baseField: CompiledStreamField,
  expr: JsonValue | undefined,
  valuePath: string,
  hasItem: boolean,
  state: StreamCompilerState,
): CompiledStreamField {
  if (expr === undefined) {
    return baseField
  }
  return {
    ...baseField,
    value: state.compileExpr(expr, {
      path: valuePath,
      canReadState: state.stateSlots.length > 0,
      hasItem,
    }),
  }
}

function compileRequiredSelection(
  spec: ProtocolStreamValueSpec,
  path: string,
  hasItem: boolean,
  state: StreamCompilerState,
): CompiledStreamField {
  const baseField = compileStreamField(spec.path, `${path}/path`, state.limits)
  return attachOptionalFieldValue(baseField, spec.value, `${path}/value`, hasItem, state)
}

function compileOptionalSelection(
  spec: ProtocolStreamValueSpec | undefined,
  path: string,
  hasItem: boolean,
  state: StreamCompilerState,
): CompiledStreamField | null {
  return spec === undefined ? null : compileRequiredSelection(spec, path, hasItem, state)
}

function compileOptionalStreamPredicate(
  expr: JsonValue | undefined,
  path: string,
  hasItem: boolean,
  state: StreamCompilerState,
): CompiledSpecExpression | null {
  if (expr === undefined) {
    return null
  }
  return state.compileExpr(expr, {
    path,
    canReadState: state.stateSlots.length > 0,
    hasItem,
    expectedType: JSON_SCHEMA_TYPES.BOOLEAN,
  })
}

function compileStateSlots(
  declarations: Readonly<Record<string, ProtocolWireStateSlot>> | undefined,
  path: string,
  state: StreamCompilerState,
): number {
  if (declarations === undefined) {
    return 0
  }
  let initialBytes = 0
  for (const name of sortStrings(Object.keys(declarations))) {
    const slotPath = `${path}/${escapeJsonPointerToken(name)}`
    if (!DEFINITION_IDENTIFIER_PATTERN.test(name)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        slotPath,
        REASON_INVALID_STATE_IDENTIFIER,
        { stage: WIRE_STAGE },
      )
    }
    const declaration = declarations[name]
    if (declaration === undefined) {
      continue
    }
    const schema = compileValueSchema(declaration.schema, `${slotPath}/schema`, state.limits)
    if (declaration.initial !== undefined && !isAbsentValue(declaration.initial)) {
      validateValueAgainstSchema(declaration.initial, schema, `${slotPath}/initial`, state.limits)
      initialBytes += measureUtf8ByteLength(declaration.initial.raw)
    }
    if (initialBytes > state.limits.bufferBytes) {
      throw createSpecError(
        IssueCode.LIMIT_EXCEEDED,
        path,
        `initial state bytes (${initialBytes}) exceed buffer limit (${state.limits.bufferBytes})`,
        { stage: WIRE_STAGE },
      )
    }
    state.stateSlotIndex.set(name, state.stateSlots.length)
    state.stateSlots.push({ name, path: slotPath, schema, initial: declaration.initial })
  }
  return initialBytes
}

function compileNamespacesAndEntities(
  spec: ProtocolStreamSpec,
  path: string,
  state: StreamCompilerState,
): void {
  const namespaces = spec.namespaces ?? {}
  const entities = spec.entities ?? {}
  const namespaceNames = sortStrings(Object.keys(namespaces))
  const entityNames = sortStrings(Object.keys(entities))
  if (namespaceNames.length + entityNames.length > state.limits.nodes) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/entities`,
      REASON_DECLARATION_NODE_LIMIT,
      { stage: WIRE_STAGE },
    )
  }

  compileNamespaces(namespaces, namespaceNames, path, state)
  compileEntities(entities, entityNames, path, state)
  linkEntityParentRelations(entities, entityNames, path, state)
}

function compileNamespaces(
  namespaces: Readonly<Record<string, ProtocolStreamNamespaceSpec>>,
  namespaceNames: readonly string[],
  path: string,
  state: StreamCompilerState,
): void {
  for (const name of namespaceNames) {
    const declaration = namespaces[name]
    const namespacePath = `${path}/namespaces/${name}`
    if (
      declaration === undefined ||
      !DEFINITION_IDENTIFIER_PATTERN.test(name) ||
      (declaration.keyType !== JSON_SCHEMA_TYPES.STRING &&
        declaration.keyType !== JSON_SCHEMA_TYPES.INTEGER)
    ) {
      throw createSpecError(IssueCode.INVALID_DEFINITION, namespacePath, REASON_INVALID_NAMESPACE, {
        stage: WIRE_STAGE,
      })
    }
    if (declaration.contiguousKeys) {
      if (declaration.keyType !== JSON_SCHEMA_TYPES.INTEGER) {
        throw createSpecError(
          IssueCode.INVALID_DEFINITION,
          namespacePath,
          REASON_CONTIGUOUS_REQUIRES_INT,
          { stage: WIRE_STAGE },
        )
      }
      parseSpecJsonPointer(declaration.keyPath ?? '', `${namespacePath}/keyPath`, WIRE_STAGE)
    } else if (declaration.keyPath) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${namespacePath}/keyPath`,
        REASON_KEY_PATH_REQUIRES_CONTIGUOUS,
        { stage: WIRE_STAGE },
      )
    }
    state.namespaceSlots.set(name, state.namespaces.length)
    state.namespaces.push({
      name,
      keyType: declaration.keyType,
      hasContiguousKeys: Boolean(declaration.contiguousKeys),
      keyPath: declaration.keyPath ?? '',
    })
  }
}

function compileEntities(
  entities: Readonly<Record<string, ProtocolStreamEntitySpec>>,
  entityNames: readonly string[],
  path: string,
  state: StreamCompilerState,
): void {
  for (const name of entityNames) {
    const declaration = entities[name]
    const entityPath = `${path}/entities/${escapeJsonPointerToken(name)}`
    const namespace = declaration ? state.namespaceSlots.get(declaration.namespace) : undefined
    if (
      declaration === undefined ||
      !DEFINITION_IDENTIFIER_PATTERN.test(name) ||
      namespace === undefined
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        entityPath,
        REASON_INVALID_ENTITY_HEADER,
        { stage: WIRE_STAGE },
      )
    }
    if (!VALID_STREAM_PAYLOAD_MODES.has(declaration.payload)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${entityPath}/payload`,
        REASON_INVALID_ENTITY_PAYLOAD,
        { stage: WIRE_STAGE },
      )
    }
    if (declaration.payloadSchema !== undefined && declaration.payload !== StreamPayloadMode.JSON) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${entityPath}/payloadSchema`,
        REASON_PAYLOAD_SCHEMA_JSON_ONLY,
        { stage: WIRE_STAGE },
      )
    }
    const isArray = declaration.payloadSchema?.type === JSON_SCHEMA_TYPES.ARRAY
    const schema =
      declaration.payloadSchema !== undefined
        ? compileValueSchema(declaration.payloadSchema, `${entityPath}/payloadSchema`, state.limits)
        : null
    const arrayItems =
      isArray && declaration.payloadSchema?.items !== undefined
        ? compileValueSchema(
            declaration.payloadSchema.items,
            `${entityPath}/payloadSchema/items`,
            state.limits,
          )
        : null

    let parentNamespace = UNASSIGNED_SLOT
    if (declaration.parentNamespace !== undefined && declaration.parentNamespace !== '') {
      const slot = state.namespaceSlots.get(declaration.parentNamespace)
      if (slot === undefined || slot === namespace) {
        throw createSpecError(
          IssueCode.INVALID_DEFINITION,
          `${entityPath}/parentNamespace`,
          REASON_INVALID_PARENT_NAMESPACE,
          { stage: WIRE_STAGE },
        )
      }
      parentNamespace = slot
    }
    if (declaration.closeWithParent && parentNamespace < 0) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${entityPath}/closeWithParent`,
        REASON_CLOSE_WITH_PARENT_REQUIRES_PARENT,
        { stage: WIRE_STAGE },
      )
    }

    const compiledIdentities = compileEntityIdentities(declaration.identities, entityPath)
    const entity: MutableStreamEntity = {
      index: state.entities.length,
      name,
      namespace,
      payload: declaration.payload as StreamPayloadMode,
      isArray,
      schema,
      arrayItems,
      parentNamespace,
      parentEntities: [],
      childNamespaces: [],
      shouldCloseWithParent: Boolean(declaration.closeWithParent),
      identities: compiledIdentities,
      shouldRetainCompletedJson: false,
    }
    state.entitySlots.set(name, entity.index)
    state.entities.push(entity)
  }
}

function linkEntityParentRelations(
  entities: Readonly<Record<string, ProtocolStreamEntitySpec>>,
  entityNames: readonly string[],
  path: string,
  state: StreamCompilerState,
): void {
  for (const name of entityNames) {
    const declaration = entities[name]
    const entitySlot = state.entitySlots.get(name)
    const entity = entitySlot !== undefined ? state.entities[entitySlot] : undefined
    if (declaration === undefined || entity === undefined || !declaration.parentEntities) {
      continue
    }
    const parentSlots: number[] = []
    for (const parentName of declaration.parentEntities) {
      const slot = state.entitySlots.get(parentName)
      const parentEntity = slot !== undefined ? state.entities[slot] : undefined
      if (
        slot === undefined ||
        parentEntity === undefined ||
        entity.parentNamespace < 0 ||
        parentEntity.namespace !== entity.parentNamespace ||
        parentSlots.includes(slot)
      ) {
        throw createSpecError(
          IssueCode.INVALID_DEFINITION,
          `${path}/entities/${name}/parentEntities`,
          REASON_INVALID_PARENT_ENTITIES,
          { stage: WIRE_STAGE },
        )
      }
      parentSlots.push(slot)
    }
    entity.parentEntities = parentSlots
  }

  for (const parent of state.entities) {
    for (const child of state.entities) {
      const isAllowedParent =
        child.parentEntities.length === 0 || child.parentEntities.includes(parent.index)
      if (
        child.parentNamespace === parent.namespace &&
        isAllowedParent &&
        !parent.childNamespaces.includes(child.namespace)
      ) {
        parent.childNamespaces.push(child.namespace)
      }
    }
  }
}

function compileEntityIdentities(
  declarations: Readonly<Record<string, ProtocolStreamEntityIdentitySpec>> | undefined,
  entityPath: string,
): readonly CompiledStreamEntityIdentity[] {
  if (declarations === undefined) {
    return []
  }
  const result: CompiledStreamEntityIdentity[] = []
  for (const identityName of sortStrings(Object.keys(declarations))) {
    const identity = declarations[identityName]
    if (
      identity === undefined ||
      !DEFINITION_IDENTIFIER_PATTERN.test(identityName) ||
      (identity.type !== JSON_SCHEMA_TYPES.STRING && identity.type !== JSON_SCHEMA_TYPES.INTEGER) ||
      !VALID_ENTITY_REQUIRED_AT.has(identity.requiredAt) ||
      (identity.comparison !== undefined &&
        identity.comparison !== '' &&
        !VALID_IDENTITY_COMPARISONS.has(identity.comparison)) ||
      (identity.allowEmpty && identity.type !== JSON_SCHEMA_TYPES.STRING)
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${entityPath}/identities/${identityName}`,
        REASON_INVALID_ENTITY_IDENTITY,
        { stage: WIRE_STAGE },
      )
    }
    result.push({
      name: identityName,
      type: identity.type,
      isRequiredAtStart: identity.requiredAt === EntityIdentityRequiredAt.START,
      isRaw: identity.comparison === IdentityComparisonMode.RAW_JSON,
      isUnique: Boolean(identity.unique),
      isEmptyAllowed: Boolean(identity.allowEmpty),
    })
  }
  return result
}

function compileStreamIdentities(
  identities: readonly ProtocolStreamIdentitySpec[] | undefined,
  path: string,
  state: StreamCompilerState,
): readonly CompiledStreamIdentity[] {
  if (identities === undefined || identities.length === 0) {
    return []
  }
  if (identities.length > state.limits.nodes) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_IDENTITY_NODE_LIMIT, {
      stage: WIRE_STAGE,
    })
  }
  const seenPaths = new Set<string>()
  const compiled: CompiledStreamIdentity[] = []

  for (const [index, identity] of identities.entries()) {
    compiled.push(compileSingleStreamIdentity(identity, `${path}/${index}`, seenPaths, state))
    seenPaths.add(identity.path)
  }
  return compiled
}

function compileSingleStreamIdentity(
  identity: ProtocolStreamIdentitySpec,
  identityPath: string,
  seenPaths: ReadonlySet<string>,
  state: StreamCompilerState,
): CompiledStreamIdentity {
  if (
    seenPaths.has(identity.path) ||
    (identity.type !== JSON_SCHEMA_TYPES.STRING && identity.type !== JSON_SCHEMA_TYPES.INTEGER)
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      identityPath,
      REASON_INVALID_STREAM_IDENTITY,
      { stage: WIRE_STAGE },
    )
  }
  if (
    identity.comparison !== undefined &&
    identity.comparison !== '' &&
    !VALID_IDENTITY_COMPARISONS.has(identity.comparison)
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${identityPath}/comparison`,
      REASON_INVALID_COMPARISON,
      { stage: WIRE_STAGE },
    )
  }
  if (identity.key === undefined && (identity.unique || identity.keyPath || identity.namespace)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      identityPath,
      REASON_IDENTITY_REQUIRES_KEY,
      {
        stage: WIRE_STAGE,
      },
    )
  }
  let namespace = UNASSIGNED_SLOT
  if (identity.namespace !== undefined && identity.namespace !== '') {
    const slot = state.namespaceSlots.get(identity.namespace)
    if (slot === undefined) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${identityPath}/namespace`,
        REASON_UNKNOWN_NAMESPACE,
        { stage: WIRE_STAGE },
      )
    }
    namespace = slot
  }
  let keyExpr: CompiledSpecExpression | null = null
  if (identity.key !== undefined) {
    compileStreamField(identity.keyPath ?? '', `${identityPath}/keyPath`, state.limits)
    keyExpr = state.compileExpr(identity.key, {
      path: `${identityPath}/key`,
      canReadState: state.stateSlots.length > 0,
    })
  }
  if (identity.diagnostic !== undefined) {
    validateBoundaryDiagnostic(identity.diagnostic, `${identityPath}/diagnostic`)
  }
  const baseField = compileStreamField(identity.path, `${identityPath}/path`, state.limits, true)
  const field = attachOptionalFieldValue(
    baseField,
    identity.value,
    `${identityPath}/value`,
    false,
    state,
  )
  const when = compileOptionalStreamPredicate(identity.when, `${identityPath}/when`, false, state)

  return {
    namespace,
    field,
    type: identity.type,
    when,
    key: keyExpr,
    keyPath: identity.keyPath ?? '',
    isRaw: identity.comparison === IdentityComparisonMode.RAW_JSON,
    isUnique: Boolean(identity.unique),
    diagnostic: identity.diagnostic ? { ...identity.diagnostic } : undefined,
  }
}

function compileActions(
  entries: readonly ProtocolStreamActionSpec[],
  path: string,
  depth: number,
  hasItem: boolean,
  state: StreamCompilerState,
): readonly CompiledStreamAction[] {
  state.actionCount += entries.length
  if (
    entries.length === 0 ||
    state.actionCount > state.limits.nodes ||
    depth > state.limits.depth
  ) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_INVALID_ACTIONS, {
      stage: WIRE_STAGE,
    })
  }

  const compiled: CompiledStreamAction[] = []
  for (const [index, entry] of entries.entries()) {
    const actionPath = `${path}/${index}`
    const when = compileOptionalStreamPredicate(entry.when, `${actionPath}/when`, hasItem, state)
    if (entry.foreach !== undefined && entry.foreach !== '') {
      compiled.push(compileForEachAction(entry, entry.foreach, actionPath, depth, when, state))
      continue
    }
    if ((entry.actions !== undefined && entry.actions.length > 0) || entry.as || entry.indexAs) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        actionPath,
        REASON_NESTED_REQUIRES_FOREACH,
        { stage: WIRE_STAGE },
      )
    }
    if (
      entry.action === StreamActionKind.ASSERT ||
      entry.action === StreamActionKind.STATE_UPDATE
    ) {
      compiled.push(compileCheckAction(entry, actionPath, hasItem, when, state))
      continue
    }
    if (
      (entry.assertions !== undefined && entry.assertions.length > 0) ||
      entry.updates !== undefined
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        actionPath,
        REASON_CHECK_SEPARATE_ACTION,
        { stage: WIRE_STAGE },
      )
    }
    compiled.push(compileLifecycleAction(entry, actionPath, hasItem, when, state))
  }
  return compiled
}

function hasCoreEntitySelectors(spec: ProtocolStreamActionSpec): boolean {
  return Boolean(
    spec.entity ||
      spec.namespace ||
      spec.key ||
      spec.parent ||
      spec.ordinal ||
      spec.offset ||
      (spec.verifyChildren && spec.verifyChildren.length > 0) ||
      spec.payload ||
      spec.encoding ||
      (spec.identities && Object.keys(spec.identities).length > 0) ||
      spec.properties ||
      spec.childrenCount ||
      spec.sealPayload ||
      spec.requireSealedPayload ||
      spec.placeholder ||
      spec.verifyCompleted,
  )
}

function hasAnyEntitySelectors(spec: ProtocolStreamActionSpec): boolean {
  return Boolean(
    hasCoreEntitySelectors(spec) ||
      spec.childrenNamespace ||
      (spec.requireVerified && spec.requireVerified.length > 0) ||
      (spec.requireClosed && spec.requireClosed.length > 0),
  )
}

function hasNamespaceFinishForbiddenSelectors(spec: ProtocolStreamActionSpec): boolean {
  return Boolean(
    spec.parent ||
      spec.ordinal ||
      spec.offset ||
      (spec.verifyChildren && spec.verifyChildren.length > 0) ||
      spec.payload ||
      spec.properties ||
      spec.childrenCount ||
      (spec.identities && Object.keys(spec.identities).length > 0) ||
      spec.placeholder ||
      spec.requireSealedPayload ||
      spec.verifyCompleted,
  )
}

function compileForEachAction(
  entry: ProtocolStreamActionSpec,
  foreachPointer: string,
  actionPath: string,
  depth: number,
  when: CompiledSpecExpression | null,
  state: StreamCompilerState,
): CompiledStreamAction {
  if (
    entry.action ||
    hasAnyEntitySelectors(entry) ||
    entry.responseId ||
    entry.error ||
    entry.implicit ||
    entry.allowBeforeStart ||
    entry.afterTerminal ||
    entry.responseIndependent ||
    entry.frameClass ||
    (entry.assertions !== undefined && entry.assertions.length > 0) ||
    entry.updates !== undefined
  ) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, actionPath, REASON_FOREACH_ONLY_ITERATION, {
      stage: WIRE_STAGE,
    })
  }
  const foreach = compileStreamField(foreachPointer, `${actionPath}/foreach`, state.limits)
  const actions = compileActions(
    entry.actions ?? [],
    `${actionPath}/actions`,
    depth + 1,
    true,
    state,
  )
  return createEmptyCompiledAction({
    action: FOREACH_ACTION_NAME,
    when,
    foreach,
    asBinding: entry.as,
    indexAsBinding: entry.indexAs,
    actions,
  })
}

function compileCheckAction(
  entry: ProtocolStreamActionSpec,
  actionPath: string,
  hasItem: boolean,
  when: CompiledSpecExpression | null,
  state: StreamCompilerState,
): CompiledStreamAction {
  if (
    hasAnyEntitySelectors(entry) ||
    entry.responseId ||
    entry.error ||
    entry.implicit ||
    entry.allowBeforeStart ||
    entry.responseIndependent ||
    entry.frameClass
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      actionPath,
      `${entry.action} cannot declare lifecycle or entity selectors`,
      { stage: WIRE_STAGE },
    )
  }
  if (entry.action === StreamActionKind.ASSERT) {
    if (
      entry.updates !== undefined ||
      entry.assertions === undefined ||
      entry.assertions.length === 0
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/assertions`,
        REASON_ASSERT_REQUIRES_ASSERTIONS,
        { stage: WIRE_STAGE },
      )
    }
    const assertions = compileWireAssertions(entry.assertions, {
      path: `${actionPath}/assertions`,
      inputSchema: undefined,
      rootSchema: undefined,
      limits: state.limits,
      canReadState: state.stateSlots.length > 0,
      hasItem,
      constraints: state.constraints,
      compileExpr: state.compileExpr,
    })
    return createEmptyCompiledAction({
      action: StreamActionKind.ASSERT,
      when,
      canFollowTerminal: Boolean(entry.afterTerminal),
      assertions,
    })
  }

  if (
    entry.assertions !== undefined ||
    entry.updates === undefined ||
    Object.keys(entry.updates).length === 0
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/updates`,
      REASON_STATE_UPDATE_REQUIRES_UPDATES,
      { stage: WIRE_STAGE },
    )
  }
  const updates: CompiledStreamStateUpdate[] = []
  for (const slotName of sortStrings(Object.keys(entry.updates))) {
    const slotIndex = state.stateSlotIndex.get(slotName)
    const rawExpr = entry.updates[slotName]
    if (slotIndex === undefined || rawExpr === undefined) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/updates/${escapeJsonPointerToken(slotName)}`,
        `undeclared state slot "${slotName}"`,
        { stage: WIRE_STAGE },
      )
    }
    updates.push({
      slotName,
      slotIndex,
      expr: state.compileExpr(rawExpr, {
        path: `${actionPath}/updates/${escapeJsonPointerToken(slotName)}`,
        canReadState: true,
        hasItem,
      }),
    })
  }
  return createEmptyCompiledAction({
    action: StreamActionKind.STATE_UPDATE,
    when,
    canFollowTerminal: Boolean(entry.afterTerminal),
    updates,
  })
}

function compileLifecycleAction(
  spec: ProtocolStreamActionSpec,
  actionPath: string,
  hasItem: boolean,
  when: CompiledSpecExpression | null,
  state: StreamCompilerState,
): CompiledStreamAction {
  const action = spec.action ?? ''
  if (!ALL_LIFECYCLE_ACTIONS.has(action)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/action`,
      REASON_UNKNOWN_LIFECYCLE_ACTION,
      { stage: WIRE_STAGE },
    )
  }
  const isControl = action === StreamActionKind.CONTROL
  const isObserve = action === StreamActionKind.OBSERVE || isControl
  const isEntity = STREAM_ENTITY_ACTIONS.has(action)
  const isResponseIndependent = Boolean(spec.responseIndependent)

  validateLifecycleActionFlags(spec, action, isObserve, isResponseIndependent, actionPath)
  const frameClass = resolveActionFrameClass(spec, action, isObserve, isEntity, actionPath)

  const responseId = spec.responseId
    ? compileStreamField(spec.responseId, `${actionPath}/responseId`, state.limits)
    : state.responseIdField
  const failure = spec.error
    ? compileStreamField(spec.error, `${actionPath}/error`, state.limits)
    : null

  const entityMeta = compileEntitySelectors(spec, action, isEntity, actionPath, hasItem, state)
  const closedNamespaces = compileClosedNamespaces(spec, isObserve, actionPath, state)

  if (spec.diagnostic !== undefined) {
    validateBoundaryDiagnostic(spec.diagnostic, `${actionPath}/diagnostic`)
  }

  recordActionCoverage(action, entityMeta.entity, Boolean(spec.verifyCompleted), state)

  return createEmptyCompiledAction({
    action,
    isControl,
    isImplicit: Boolean(spec.implicit),
    isResponseIndependent,
    canPrecedeResponse: Boolean(spec.allowBeforeStart),
    canFollowTerminal: Boolean(spec.afterTerminal),
    isArrayItem: entityMeta.isArrayItem,
    isJsonValue: entityMeta.isJsonValue,
    isPlaceholder: Boolean(spec.placeholder),
    shouldSealPayload: Boolean(spec.sealPayload),
    shouldRequireSealedPayload: Boolean(spec.requireSealedPayload),
    shouldVerifyCompleted: Boolean(spec.verifyCompleted),
    frameClass,
    entity: entityMeta.entity,
    namespace: entityMeta.namespace,
    childrenNamespace: entityMeta.childrenNamespace,
    when,
    responseId,
    key: entityMeta.key,
    parent: entityMeta.parent,
    ordinal: entityMeta.ordinal,
    offset: entityMeta.offset,
    payload: entityMeta.payload,
    properties: entityMeta.properties,
    childrenCount: entityMeta.childrenCount,
    failure,
    identities: entityMeta.identities,
    verifiedChildren: entityMeta.verifiedChildren,
    requiredEntities: entityMeta.requiredEntities,
    closedNamespaces,
    diagnostic: spec.diagnostic ? { ...spec.diagnostic } : undefined,
  })
}

function validateLifecycleActionFlags(
  spec: ProtocolStreamActionSpec,
  action: string,
  isObserve: boolean,
  isResponseIndependent: boolean,
  actionPath: string,
): void {
  if (
    isResponseIndependent &&
    (action !== StreamActionKind.OBSERVE ||
      !spec.allowBeforeStart ||
      (spec.frameClass !== undefined &&
        spec.frameClass !== '' &&
        spec.frameClass !== StreamFrameClass.STATE))
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/responseIndependent`,
      REASON_RESPONSE_INDEPENDENT,
      { stage: WIRE_STAGE },
    )
  }
  if (
    spec.implicit &&
    action !== StreamActionKind.STREAM_START &&
    action !== StreamActionKind.ENTITY_START
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/implicit`,
      REASON_IMPLICIT_START_ONLY,
      { stage: WIRE_STAGE },
    )
  }
  if (
    spec.allowBeforeStart &&
    !isObserve &&
    action !== StreamActionKind.STREAM_FAIL &&
    action !== StreamActionKind.STREAM_CANCEL
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/allowBeforeStart`,
      REASON_ALLOW_BEFORE_START,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.afterTerminal && !isObserve) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/afterTerminal`,
      REASON_AFTER_TERMINAL,
      { stage: WIRE_STAGE },
    )
  }
  if ((action === StreamActionKind.STREAM_FAIL) !== Boolean(spec.error)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/error`,
      REASON_STREAM_FAIL_ERROR_ONLY,
      { stage: WIRE_STAGE },
    )
  }
}

function resolveActionFrameClass(
  spec: ProtocolStreamActionSpec,
  action: string,
  isObserve: boolean,
  isEntity: boolean,
  actionPath: string,
): StreamFrameClass {
  if (spec.frameClass === undefined || spec.frameClass === '') {
    return isEntity ? StreamFrameClass.GENERATED : StreamFrameClass.ORDINARY
  }
  if (!isObserve) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/frameClass`,
      REASON_FRAME_CLASS_OBSERVE_ONLY,
      { stage: WIRE_STAGE },
    )
  }
  if (!isStreamFrameClass(spec.frameClass)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/frameClass`,
      REASON_FRAME_CLASS_VALUES,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.frameClass === StreamFrameClass.STATE && action !== StreamActionKind.OBSERVE) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/frameClass`,
      REASON_FRAME_CLASS_STATE,
      { stage: WIRE_STAGE },
    )
  }
  return spec.frameClass
}

function recordActionCoverage(
  action: string,
  entitySlot: number,
  shouldVerifyCompleted: boolean,
  state: StreamCompilerState,
): void {
  state.seenActions.add(action)
  if (entitySlot < 0) {
    return
  }
  const entity = state.entities[entitySlot]
  if (
    entity !== undefined &&
    (action === StreamActionKind.ENTITY_VERIFY || shouldVerifyCompleted)
  ) {
    entity.shouldRetainCompletedJson = true
  }
  let actions = state.seenEntityActions.get(entitySlot)
  if (actions === undefined) {
    actions = new Set()
    state.seenEntityActions.set(entitySlot, actions)
  }
  actions.add(action)
}

function compileEntitySelectors(
  spec: ProtocolStreamActionSpec,
  action: string,
  isEntity: boolean,
  actionPath: string,
  hasItem: boolean,
  state: StreamCompilerState,
): EntitySelectorCompileResult {
  const target = resolveEntityActionTarget(spec, action, isEntity, actionPath, state)
  validateCommonEntityActionFlags(spec, action, actionPath)

  let encoding: EntityPayloadEncoding = { isArrayItem: false, isJsonValue: false }
  let childrenNamespace = UNASSIGNED_SLOT
  let verifiedChildren: readonly number[] = []
  let identities: readonly CompiledEntityIdentitySelection[] = []

  if (target.entity !== null) {
    encoding = resolveEntityPayloadEncoding(spec, action, target.entity, actionPath)
    const relations = compileEntityActionChildrenAndIdentities(
      spec,
      action,
      target.entity,
      actionPath,
      hasItem,
      state,
    )
    childrenNamespace = relations.childrenNamespace
    verifiedChildren = relations.verifiedChildren
    identities = relations.identities
  }

  const requiredEntities = compileRequiredVerifiedEntities(spec, action, actionPath, state)

  return {
    entity: target.entitySlot,
    namespace: target.namespaceSlot,
    childrenNamespace,
    isArrayItem: encoding.isArrayItem,
    isJsonValue: encoding.isJsonValue,
    key: compileOptionalSelection(spec.key, `${actionPath}/key`, hasItem, state),
    parent: compileOptionalSelection(spec.parent, `${actionPath}/parent`, hasItem, state),
    ordinal: compileOptionalSelection(spec.ordinal, `${actionPath}/ordinal`, hasItem, state),
    offset: compileOptionalSelection(spec.offset, `${actionPath}/offset`, hasItem, state),
    payload: compileOptionalSelection(spec.payload, `${actionPath}/payload`, hasItem, state),
    properties: compileOptionalSelection(
      spec.properties,
      `${actionPath}/properties`,
      hasItem,
      state,
    ),
    childrenCount: compileOptionalSelection(
      spec.childrenCount,
      `${actionPath}/childrenCount`,
      hasItem,
      state,
    ),
    identities,
    verifiedChildren,
    requiredEntities,
  }
}

function resolveEntityActionTarget(
  spec: ProtocolStreamActionSpec,
  action: string,
  isEntity: boolean,
  actionPath: string,
  state: StreamCompilerState,
): EntityActionTarget {
  if (!isEntity) {
    if (hasCoreEntitySelectors(spec)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        actionPath,
        REASON_ENTITY_SELECTORS_ONLY,
        { stage: WIRE_STAGE },
      )
    }
    return { entitySlot: UNASSIGNED_SLOT, namespaceSlot: UNASSIGNED_SLOT, entity: null }
  }

  const hasEntity = spec.entity !== undefined && spec.entity !== ''
  const hasNamespace = spec.namespace !== undefined && spec.namespace !== ''
  if (spec.key === undefined || hasEntity === hasNamespace) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, actionPath, REASON_ENTITY_KEY_TARGET, {
      stage: WIRE_STAGE,
    })
  }
  if (hasNamespace && action !== StreamActionKind.ENTITY_FINISH) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/namespace`,
      REASON_NAMESPACE_FINISH_ONLY,
      { stage: WIRE_STAGE },
    )
  }

  if (spec.entity !== undefined && spec.entity !== '') {
    const slot = state.entitySlots.get(spec.entity)
    const entity = slot !== undefined ? state.entities[slot] : undefined
    if (slot === undefined || entity === undefined) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        actionPath,
        REASON_UNKNOWN_ENTITY_OR_NAMESPACE,
        { stage: WIRE_STAGE },
      )
    }
    return { entitySlot: slot, namespaceSlot: entity.namespace, entity }
  }

  const namespaceSlot =
    spec.namespace !== undefined ? state.namespaceSlots.get(spec.namespace) : undefined
  if (namespaceSlot === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      actionPath,
      REASON_UNKNOWN_ENTITY_OR_NAMESPACE,
      { stage: WIRE_STAGE },
    )
  }
  if (hasNamespaceFinishForbiddenSelectors(spec)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      actionPath,
      REASON_NAMESPACE_FINISH_NO_PAYLOAD,
      { stage: WIRE_STAGE },
    )
  }
  return { entitySlot: UNASSIGNED_SLOT, namespaceSlot, entity: null }
}

function validateCommonEntityActionFlags(
  spec: ProtocolStreamActionSpec,
  action: string,
  actionPath: string,
): void {
  if (spec.sealPayload && action !== StreamActionKind.ENTITY_SNAPSHOT) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/sealPayload`,
      REASON_SEAL_REQUIRES_SNAPSHOT,
      { stage: WIRE_STAGE },
    )
  }
  if (
    (spec.requireSealedPayload || spec.verifyCompleted) &&
    action !== StreamActionKind.ENTITY_FINISH
  ) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, actionPath, REASON_SEALED_FINISH_ONLY, {
      stage: WIRE_STAGE,
    })
  }
  if (spec.ordinal !== undefined && spec.parent === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/ordinal`,
      REASON_ORDINAL_REQUIRES_PARENT,
      { stage: WIRE_STAGE },
    )
  }
}

function resolveEntityPayloadEncoding(
  spec: ProtocolStreamActionSpec,
  action: string,
  entity: MutableStreamEntity,
  actionPath: string,
): EntityPayloadEncoding {
  if (
    spec.placeholder &&
    (action !== StreamActionKind.ENTITY_START ||
      spec.implicit ||
      entity.payload !== StreamPayloadMode.JSON ||
      entity.isArray ||
      spec.payload === undefined)
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/placeholder`,
      REASON_PLACEHOLDER_INVALID,
      { stage: WIRE_STAGE },
    )
  }
  if ((spec.parent !== undefined) !== entity.parentNamespace >= 0) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/parent`,
      REASON_PARENT_AGREEMENT,
      { stage: WIRE_STAGE },
    )
  }
  if (spec.requireSealedPayload && entity.payload === StreamPayloadMode.NONE) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/requireSealedPayload`,
      REASON_REQUIRE_SEALED_PAYLOAD,
      { stage: WIRE_STAGE },
    )
  }
  if (
    (spec.payload !== undefined && entity.payload === StreamPayloadMode.NONE) ||
    ((action === StreamActionKind.ENTITY_APPEND ||
      (action === StreamActionKind.ENTITY_SNAPSHOT && entity.payload !== StreamPayloadMode.NONE)) &&
      spec.payload === undefined)
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/payload`,
      REASON_INVALID_ACTION_PAYLOAD,
      { stage: WIRE_STAGE },
    )
  }

  let isArrayItem = false
  let isJsonValue = false
  if (entity.isArray && spec.payload !== undefined) {
    const isValidItemEncoding =
      spec.encoding === StreamPayloadEncoding.ITEM && action === StreamActionKind.ENTITY_APPEND
    if (spec.encoding !== StreamPayloadEncoding.VALUE && !isValidItemEncoding) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/encoding`,
        REASON_ARRAY_ENCODING,
        { stage: WIRE_STAGE },
      )
    }
    isJsonValue = true
    isArrayItem = spec.encoding === StreamPayloadEncoding.ITEM
  } else if (
    entity.payload === StreamPayloadMode.JSON &&
    spec.payload !== undefined &&
    action !== StreamActionKind.ENTITY_APPEND
  ) {
    if (
      spec.encoding !== StreamPayloadEncoding.JSON_TEXT &&
      spec.encoding !== StreamPayloadEncoding.VALUE
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/encoding`,
        REASON_JSON_ENCODING,
        { stage: WIRE_STAGE },
      )
    }
    isJsonValue = spec.encoding === StreamPayloadEncoding.VALUE
  } else if (spec.encoding) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/encoding`,
      REASON_ENCODING_JSON_ONLY,
      { stage: WIRE_STAGE },
    )
  }

  if (spec.offset !== undefined && (!entity.isArray || action !== StreamActionKind.ENTITY_APPEND)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/offset`,
      REASON_OFFSET_ARRAY_APPEND,
      { stage: WIRE_STAGE },
    )
  }

  return { isArrayItem, isJsonValue }
}

function compileEntityActionChildrenAndIdentities(
  spec: ProtocolStreamActionSpec,
  action: string,
  entity: MutableStreamEntity,
  actionPath: string,
  hasItem: boolean,
  state: StreamCompilerState,
): {
  childrenNamespace: number
  verifiedChildren: readonly number[]
  identities: readonly CompiledEntityIdentitySelection[]
} {
  if (
    spec.verifyChildren &&
    spec.verifyChildren.length > 0 &&
    action !== StreamActionKind.ENTITY_VERIFY &&
    action !== StreamActionKind.ENTITY_FINISH
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/verifyChildren`,
      REASON_VERIFY_CHILDREN_ACTION,
      { stage: WIRE_STAGE },
    )
  }

  const verifiedChildren: number[] = []
  for (const childNamespaceName of spec.verifyChildren ?? []) {
    const slot = state.namespaceSlots.get(childNamespaceName)
    if (
      slot === undefined ||
      !entity.childNamespaces.includes(slot) ||
      verifiedChildren.includes(slot)
    ) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/verifyChildren`,
        REASON_VERIFY_CHILDREN_DISTINCT,
        { stage: WIRE_STAGE },
      )
    }
    verifiedChildren.push(slot)
  }

  const identities: CompiledEntityIdentitySelection[] = []
  for (const identityName of sortStrings(Object.keys(spec.identities ?? {}))) {
    const identitySlot = entity.identities.findIndex((item) => item.name === identityName)
    const selected = spec.identities?.[identityName]
    if (identitySlot < 0 || selected === undefined) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/identities/${identityName}`,
        REASON_UNDECLARED_IDENTITY,
        { stage: WIRE_STAGE },
      )
    }
    const field = compileRequiredSelection(
      selected,
      `${actionPath}/identities/${escapeJsonPointerToken(identityName)}`,
      hasItem,
      state,
    )
    identities.push({ slot: identitySlot, field })
  }

  const childrenNamespace = resolveActionChildrenNamespace(spec, entity, actionPath, state)
  return { childrenNamespace, verifiedChildren, identities }
}

function resolveActionChildrenNamespace(
  spec: ProtocolStreamActionSpec,
  entity: MutableStreamEntity,
  actionPath: string,
  state: StreamCompilerState,
): number {
  if (spec.childrenCount === undefined) {
    if (spec.childrenNamespace) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/childrenNamespace`,
        REASON_CHILD_NAMESPACE_REQUIRES_COUNT,
        { stage: WIRE_STAGE },
      )
    }
    return UNASSIGNED_SLOT
  }
  if (spec.childrenNamespace) {
    const slot = state.namespaceSlots.get(spec.childrenNamespace)
    if (slot === undefined || !entity.childNamespaces.includes(slot)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/childrenNamespace`,
        REASON_CHILD_NAMESPACE_REQUIRED,
        { stage: WIRE_STAGE },
      )
    }
    return slot
  }
  const [onlyChildNamespace] = entity.childNamespaces
  if (entity.childNamespaces.length !== 1 || onlyChildNamespace === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/childrenNamespace`,
      REASON_CHILD_NAMESPACE_AMBIGUOUS,
      { stage: WIRE_STAGE },
    )
  }
  return onlyChildNamespace
}

function compileRequiredVerifiedEntities(
  spec: ProtocolStreamActionSpec,
  action: string,
  actionPath: string,
  state: StreamCompilerState,
): number[] {
  if (!spec.requireVerified || spec.requireVerified.length === 0) {
    return []
  }
  if (action !== StreamActionKind.STREAM_FINISH) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/requireVerified`,
      REASON_REQUIRE_VERIFIED_FINISH,
      { stage: WIRE_STAGE },
    )
  }
  const requiredEntities: number[] = []
  for (const entityName of spec.requireVerified) {
    const slot = state.entitySlots.get(entityName)
    if (slot === undefined || requiredEntities.includes(slot)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/requireVerified`,
        REASON_REQUIRE_VERIFIED_ENTITIES,
        { stage: WIRE_STAGE },
      )
    }
    requiredEntities.push(slot)
  }
  return requiredEntities
}

function compileClosedNamespaces(
  spec: ProtocolStreamActionSpec,
  isObserve: boolean,
  actionPath: string,
  state: StreamCompilerState,
): number[] {
  if (spec.requireClosed === undefined || spec.requireClosed.length === 0) {
    return []
  }
  if (!isObserve) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${actionPath}/requireClosed`,
      REASON_REQUIRE_CLOSED_OBSERVE,
      { stage: WIRE_STAGE },
    )
  }
  const closed: number[] = []
  for (const name of spec.requireClosed) {
    const slot = state.namespaceSlots.get(name)
    if (slot === undefined || closed.includes(slot)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${actionPath}/requireClosed`,
        REASON_REQUIRE_CLOSED_NAMESPACES,
        { stage: WIRE_STAGE },
      )
    }
    closed.push(slot)
  }
  return closed
}

function validateLifecycleCompleteness(path: string, state: StreamCompilerState): void {
  const hasStart = state.seenActions.has(StreamActionKind.STREAM_START)
  let hasTerminal = false
  for (const terminalAction of STREAM_TERMINAL_ACTIONS) {
    if (state.seenActions.has(terminalAction)) {
      hasTerminal = true
      break
    }
  }
  if (!hasStart || !hasTerminal) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/events`,
      REASON_INCOMPLETE_STREAM_LIFECYCLE,
      { stage: WIRE_STAGE },
    )
  }
  for (const entity of state.entities) {
    const actions = state.seenEntityActions.get(entity.index)
    if (actions === undefined || !actions.has(StreamActionKind.ENTITY_START)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${path}/entities/${entity.name}`,
        REASON_ENTITY_NO_START,
        { stage: WIRE_STAGE },
      )
    }
  }
}

function createEmptyCompiledAction(
  overrides: Partial<CompiledStreamAction> & { action: string },
): CompiledStreamAction {
  return {
    isControl: false,
    isImplicit: false,
    isResponseIndependent: false,
    canPrecedeResponse: false,
    canFollowTerminal: false,
    isArrayItem: false,
    isJsonValue: false,
    isPlaceholder: false,
    shouldSealPayload: false,
    shouldRequireSealedPayload: false,
    shouldVerifyCompleted: false,
    frameClass: StreamFrameClass.ORDINARY,
    entity: UNASSIGNED_SLOT,
    namespace: UNASSIGNED_SLOT,
    childrenNamespace: UNASSIGNED_SLOT,
    when: null,
    foreach: null,
    asBinding: undefined,
    indexAsBinding: undefined,
    actions: [],
    responseId: null,
    key: null,
    parent: null,
    ordinal: null,
    offset: null,
    payload: null,
    properties: null,
    childrenCount: null,
    failure: null,
    identities: [],
    verifiedChildren: [],
    requiredEntities: [],
    closedNamespaces: [],
    assertions: [],
    updates: [],
    diagnostic: undefined,
    ...overrides,
  }
}
