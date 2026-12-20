/**
 * JSON AST, compiled metadata, expression compiler seam, and shared diagnostic
 * helpers for EAPI v5 `ProtocolSpec`, `WireContractSpec`, `WireAssertion`, and
 * `ProtocolStreamSpec`.
 */

import {
  createProtocolIssue,
  Direction,
  type Identity,
  IssueCode,
  ProtocolError,
  type SequenceTracker,
} from '../core/index.ts'
import {
  compareUtf8Bytes,
  INT64_MAX,
  type JsonObject,
  type JsonSchemaType,
  type JsonValue,
  parseJsonPointer,
} from '../value/index.ts'

/** Diagnostic stage label for wire schema, contract, and compile-time checks. */
export const WIRE_STAGE = 'wire'

/** Diagnostic stage label for stream budget, text tracker, and buffer checks. */
export const STREAM_STAGE = 'stream'

/** Diagnostic stage label for runtime external wire stream lifecycle validation. */
export const WIRE_STREAM_STAGE = 'wire.stream'

/** Identifier syntax shared by constraints, namespaces, entities, and state slots. */
export const DEFINITION_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/** Diagnostic codes permitted inside wire assertions and boundary overrides. */
export const VALID_BOUNDARY_CODES: ReadonlySet<IssueCode> = new Set([
  IssueCode.INVALID_INPUT,
  IssueCode.UNSUPPORTED_CAPABILITY,
  IssueCode.UPSTREAM_CONTRACT_VIOLATION,
  IssueCode.INVALID_ASSOCIATION,
  IssueCode.CONVERSION_REJECTED,
])

/** Canonical diagnostic stages accepted by boundary classification rules. */
export const VALID_DIAGNOSTIC_STAGES: ReadonlySet<string> = new Set([
  WIRE_STAGE,
  'evaluate',
  'runtime',
])

const WIRE_STAGE_ALIASES: ReadonlySet<string> = new Set([
  '',
  STREAM_STAGE,
  'decode',
  'decode.error',
  'decode.event',
  'wire.output',
  'request.validation',
])

const VALID_DIRECTION_VALUES: ReadonlySet<string> = new Set(Object.values(Direction))

/** Frame classes emitted by `observe` / `control` / entity lifecycle actions. */
export const StreamFrameClass = {
  ORDINARY: 'ordinary',
  GENERATED: 'generated',
  AUXILIARY: 'auxiliary',
  CONTROL: 'control',
  STATE: 'state',
} as const

/** Union of all stream frame classifications. */
export type StreamFrameClass = (typeof StreamFrameClass)[keyof typeof StreamFrameClass]

const DECLARED_STREAM_FRAME_CLASSES: ReadonlySet<string> = new Set([
  StreamFrameClass.GENERATED,
  StreamFrameClass.AUXILIARY,
  StreamFrameClass.CONTROL,
  StreamFrameClass.STATE,
])

/** Supported external stream lifecycle action names. */
export const StreamActionKind = {
  STREAM_START: 'stream_start',
  ENTITY_START: 'entity_start',
  ENTITY_APPEND: 'entity_append',
  ENTITY_SNAPSHOT: 'entity_snapshot',
  ENTITY_VERIFY: 'entity_verify',
  ENTITY_FINISH: 'entity_finish',
  STREAM_FINISH: 'stream_finish',
  STREAM_FAIL: 'stream_fail',
  STREAM_CANCEL: 'stream_cancel',
  OBSERVE: 'observe',
  CONTROL: 'control',
  ASSERT: 'assert',
  STATE_UPDATE: 'state_update',
} as const

/** Union of all external stream lifecycle action names. */
export type StreamActionKind = (typeof StreamActionKind)[keyof typeof StreamActionKind]

/** Set of external stream lifecycle actions operating on entities. */
export const STREAM_ENTITY_ACTIONS: ReadonlySet<string> = new Set([
  StreamActionKind.ENTITY_START,
  StreamActionKind.ENTITY_APPEND,
  StreamActionKind.ENTITY_SNAPSHOT,
  StreamActionKind.ENTITY_VERIFY,
  StreamActionKind.ENTITY_FINISH,
])

/** Set of external stream lifecycle actions terminating a stream. */
export const STREAM_TERMINAL_ACTIONS: ReadonlySet<string> = new Set([
  StreamActionKind.STREAM_FINISH,
  StreamActionKind.STREAM_FAIL,
  StreamActionKind.STREAM_CANCEL,
])

/** Supported EOF policy names for `ProtocolStreamSpec`. */
export const StreamEofPolicy = {
  REQUIRE_TERMINAL: 'require_terminal',
} as const

/** Supported open-entity policy names on `stream_finish`. */
export const StreamOpenEntityPolicy = {
  REJECT: 'reject',
  FINISH: 'finish',
} as const

/** Supported entity payload kind names. */
export const StreamPayloadMode = {
  NONE: 'none',
  TEXT: 'text',
  JSON: 'json',
} as const

/** Union of supported entity payload modes. */
export type StreamPayloadMode = (typeof StreamPayloadMode)[keyof typeof StreamPayloadMode]

/** Supported JSON entity payload encoding names. */
export const StreamPayloadEncoding = {
  JSON_TEXT: 'json_text',
  VALUE: 'value',
  ITEM: 'item',
} as const

/** Supported identity comparison mode names. */
export const IdentityComparisonMode = {
  TYPED: 'typed',
  RAW_JSON: 'raw_json',
} as const

/** Supported entity identity enforcement point names. */
export const EntityIdentityRequiredAt = {
  START: 'start',
  FINISH: 'finish',
} as const

/** Supported EOF lifecycle policies for `ProtocolStreamSpec`. */
export const VALID_STREAM_EOF_POLICIES: ReadonlySet<string> = new Set(
  Object.values(StreamEofPolicy),
)

/** Supported open-entity policies on `stream_finish`. */
export const VALID_STREAM_OPEN_ENTITY_POLICIES: ReadonlySet<string> = new Set(
  Object.values(StreamOpenEntityPolicy),
)

/** Supported entity payload kinds. */
export const VALID_STREAM_PAYLOAD_MODES: ReadonlySet<string> = new Set(
  Object.values(StreamPayloadMode),
)

/** Supported JSON entity payload encodings. */
export const VALID_STREAM_ENCODINGS: ReadonlySet<string> = new Set(
  Object.values(StreamPayloadEncoding),
)

/** Supported identity comparison modes. */
export const VALID_IDENTITY_COMPARISONS: ReadonlySet<string> = new Set(
  Object.values(IdentityComparisonMode),
)

/** Supported entity identity enforcement points. */
export const VALID_ENTITY_REQUIRED_AT: ReadonlySet<string> = new Set(
  Object.values(EntityIdentityRequiredAt),
)

const NON_NEGATIVE_INT_PATTERN = /^(?:0|[1-9][0-9]*)$/
const UTF8_ENCODER = new TextEncoder()
const INVALID_POINTER_FALLBACK_REASON = 'invalid JSON pointer'
const UNSUPPORTED_DIAGNOSTIC_CODE_REASON = 'unsupported diagnostic classification'
const INVALID_DIAGNOSTIC_STAGE_REASON = 'requires wire, evaluate or runtime'
const UNSUPPORTED_DIRECTION_REASON = 'unsupported direction'

/** Supported wire `ValueSchema` subset matching Go `protocol.ValueSchema`. */
export interface ValueSchema {
  type: JsonSchemaType
  required?: readonly string[]
  properties?: Readonly<Record<string, ValueSchema>>
  items?: ValueSchema
  enum?: readonly JsonValue[]
  allowUnknown?: boolean
  nullable?: boolean
}

/** Explicit rejection diagnostic classification matching Go `protocol.RejectDiagnostic`. */
export interface RejectDiagnosticSpec {
  code: IssueCode
  stage: string
  suggestion?: string
  direction?: Direction
  path?: string
}

/** Declarative wire assertion matching Go `protocol.WireAssertion`. */
export interface WireAssertion {
  ref?: string
  path?: string
  when?: JsonValue
  schema?: ValueSchema
  code?: IssueCode
  reason?: string
  check?: JsonValue
  each?: readonly WireAssertion[]
  reasonExpression?: JsonValue
  diagnostic?: RejectDiagnosticSpec
}

/** Independent wire document contract matching Go `protocol.WireContractSpec`. */
export interface WireContractSpec {
  base?: string
  schema?: ValueSchema
  assertions?: readonly WireAssertion[]
  stream?: ProtocolStreamSpec
}

/** Entity namespace definition sharing keys across entity variants. */
export interface ProtocolStreamNamespaceSpec {
  keyType: JsonSchemaType
  contiguousKeys?: boolean
  keyPath?: string
}

/** Entity-scoped identity binding contract. */
export interface ProtocolStreamEntityIdentitySpec {
  type: JsonSchemaType
  requiredAt: 'start' | 'finish' | string
  comparison?: 'typed' | 'raw_json' | string
  unique?: boolean
  allowEmpty?: boolean
}

/** External stream entity payload and parent relation contract. */
export interface ProtocolStreamEntitySpec {
  namespace: string
  payload: 'none' | 'text' | 'json' | string
  closeWithParent?: boolean
  payloadSchema?: ValueSchema
  parentEntities?: readonly string[]
  parentNamespace?: string
  identities?: Readonly<Record<string, ProtocolStreamEntityIdentitySpec>>
}

/** Explicit EOF and unfinished-entity lifecycle policy. */
export interface ProtocolStreamLifecycleSpec {
  eof: string
  openEntities: string
}

/** Selector binding a wire diagnostic path to an optional expression. */
export interface ProtocolStreamValueSpec {
  path: string
  value?: JsonValue
}

/** Stream-level identity constraint matching Go `protocol.ProtocolStreamIdentitySpec`. */
export interface ProtocolStreamIdentitySpec {
  path: string
  type: JsonSchemaType
  when?: JsonValue
  value?: JsonValue
  key?: JsonValue
  keyPath?: string
  namespace?: string
  comparison?: 'typed' | 'raw_json' | string
  unique?: boolean
  diagnostic?: RejectDiagnosticSpec
}

/** Declared retained wire-validation state slot. */
export interface ProtocolWireStateSlot {
  schema: ValueSchema
  initial?: JsonValue
}

/** Single ordered stream lifecycle action matching Go `protocol.ProtocolStreamActionSpec`. */
export interface ProtocolStreamActionSpec {
  action?: string
  foreach?: string
  as?: string
  indexAs?: string
  actions?: readonly ProtocolStreamActionSpec[]
  assertions?: readonly WireAssertion[]
  updates?: Readonly<Record<string, JsonValue>>
  when?: JsonValue
  responseId?: string
  entity?: string
  namespace?: string
  key?: ProtocolStreamValueSpec
  parent?: ProtocolStreamValueSpec
  offset?: ProtocolStreamValueSpec
  ordinal?: ProtocolStreamValueSpec
  payload?: ProtocolStreamValueSpec
  encoding?: string
  identities?: Readonly<Record<string, ProtocolStreamValueSpec>>
  properties?: ProtocolStreamValueSpec
  childrenCount?: ProtocolStreamValueSpec
  childrenNamespace?: string
  sealPayload?: boolean
  requireSealedPayload?: boolean
  placeholder?: boolean
  verifyChildren?: readonly string[]
  verifyCompleted?: boolean
  requireVerified?: readonly string[]
  requireClosed?: readonly string[]
  implicit?: boolean
  allowBeforeStart?: boolean
  responseIndependent?: boolean
  afterTerminal?: boolean
  frameClass?: string
  error?: string
  diagnostic?: RejectDiagnosticSpec
}

/** Independent external stream contract matching Go `protocol.ProtocolStreamSpec`. */
export interface ProtocolStreamSpec {
  discriminator: string
  discriminatorValue?: JsonValue
  responseId: string
  responseIdValue?: JsonValue
  inheritResponseId?: boolean
  optionalResponseId?: boolean
  sequence?: string
  optionalSequence?: boolean
  sequenceDiagnostic?: RejectDiagnosticSpec
  sequenceReason?: string
  namespaces?: Readonly<Record<string, ProtocolStreamNamespaceSpec>>
  entities?: Readonly<Record<string, ProtocolStreamEntitySpec>>
  lifecycle: ProtocolStreamLifecycleSpec
  identities?: readonly ProtocolStreamIdentitySpec[]
  state?: Readonly<Record<string, ProtocolWireStateSlot>>
  events: Readonly<Record<string, readonly ProtocolStreamActionSpec[]>>
}

/** Credential metadata attached to a wire operation specification. */
export interface ProtocolCredentialSpec {
  location?: string
  name?: string
  prefix?: string
  [key: string]: unknown
}

/** Framing metadata attached to a streaming operation specification. */
export interface ProtocolFramingSpec {
  eventNamePath?: string
  [key: string]: unknown
}

/** Model discovery metadata attached to a `models` operation specification. */
export interface ProtocolModelDiscoverySpec {
  cursorParameter?: string
  clientDocument?: string
}

/** Async task operation links attached to a `submit` operation specification. */
export interface ProtocolTaskFlowSpec {
  status: string
  result: string
  cancel?: string
  idempotencyHeader?: string
}

/** Wire operation specification matching Go `protocol.ProtocolOperationSpec`. */
export interface ProtocolOperationSpec {
  kind: string
  method: string
  path: string
  transport: string
  request?: string
  response?: string
  headers?: Readonly<Record<string, string>>
  query?: Readonly<Record<string, string>>
  auth: ProtocolCredentialSpec
  framing?: ProtocolFramingSpec
  input?: ValueSchema
  models?: ProtocolModelDiscoverySpec
  task?: ProtocolTaskFlowSpec
  session?: Readonly<Record<string, unknown>>
}

/** Top-level protocol specification matching Go `protocol.ProtocolSpec`. */
export interface ProtocolSpec {
  id: string
  name: string
  version: string
  family: string
  wireVersion: string
  documents: Readonly<Record<string, WireContractSpec>>
  expressions?: Readonly<Record<string, JsonValue>>
  constraints?: Readonly<Record<string, readonly WireAssertion[]>>
  operations: Readonly<Record<string, ProtocolOperationSpec>>
}

/** Runtime evaluation context passed to compiled spec expressions. */
export interface SpecEvalContext {
  input: JsonValue
  root: JsonValue
  item?: JsonValue
  index?: number
  context?: JsonObject
  state?: Readonly<Record<string, JsonValue>>
  bindings?: Readonly<Record<string, JsonValue>>
}

/** Compiled expression evaluator invoked by wire assertions and stream contracts. */
export type CompiledSpecExpression = (ctx: SpecEvalContext) => JsonValue

/** Static compilation metadata passed to a {@link SpecExpressionCompileHook}. */
export interface SpecExpressionCompileOptions {
  path: string
  canReadState: boolean
  hasItem?: boolean
  expectedType?: JsonSchemaType
}

/** Pluggable compiler seam allowing `src/spec/` to stay cycle-free from `src/dsl/`. */
export type SpecExpressionCompileHook = (
  rawExpr: JsonValue,
  options: SpecExpressionCompileOptions,
) => CompiledSpecExpression

/** Optional stream sequence tracker bound to a {@link StreamBudget} instance. */
export type BoundSequenceTracker = Pick<SequenceTracker, 'size' | 'dropOldest'>

/** Optional diagnostic metadata passed to {@link createSpecError}. */
export interface SpecErrorOptions {
  direction?: Direction
  stage?: string
  suggestion?: string
  protocol?: Identity
  cause?: unknown
}

/** Fallback metadata passed to {@link createBoundarySpecError}. */
export interface BoundarySpecErrorOptions {
  direction: Direction
  fallbackCode?: IssueCode
  fallbackStage: string
  protocol?: Identity
  cause?: unknown
}

/** Compute the UTF-8 encoded byte length of a JS string without allocating a Buffer. */
export function measureUtf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength
}

/** Return a copy of string keys sorted in UTF-8 byte order (matching Go `slices.Sort`). */
export function sortStrings(values: Iterable<string>): string[] {
  return Array.from(values).sort(compareUtf8Bytes)
}

/** Map a protocol direction to its default wire boundary diagnostic code. */
export function getWireBoundaryCode(direction: Direction): IssueCode {
  switch (direction) {
    case Direction.DECODE_RESPONSE:
    case Direction.DECODE_EVENT:
      return IssueCode.UPSTREAM_CONTRACT_VIOLATION
    case Direction.ENCODE_REQUEST:
    case Direction.ENCODE_RESPONSE:
    case Direction.ENCODE_EVENT:
    case Direction.ENCODE_UPSTREAM_EVENT:
      return IssueCode.CONVERSION_REJECTED
    default:
      return IssueCode.INVALID_INPUT
  }
}

/** Parse an RFC 6901 JSON pointer, wrapping syntax failures as `INVALID_DEFINITION`. */
export function parseSpecJsonPointer(
  pointer: string,
  path: string,
  stage = WIRE_STAGE,
): readonly string[] {
  try {
    return parseJsonPointer(pointer)
  } catch (error) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      path,
      error instanceof Error ? error.message : INVALID_POINTER_FALLBACK_REASON,
      { stage, cause: error },
    )
  }
}

/** Validate a {@link RejectDiagnosticSpec} at a wire boundary location. */
export function validateBoundaryDiagnostic(diagnostic: RejectDiagnosticSpec, path: string): void {
  const stage = WIRE_STAGE_ALIASES.has(diagnostic.stage) ? WIRE_STAGE : diagnostic.stage
  if (!VALID_BOUNDARY_CODES.has(diagnostic.code)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/code`,
      UNSUPPORTED_DIAGNOSTIC_CODE_REASON,
      { stage: WIRE_STAGE },
    )
  }
  if (!VALID_DIAGNOSTIC_STAGES.has(stage)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/stage`,
      INVALID_DIAGNOSTIC_STAGE_REASON,
      { stage: WIRE_STAGE },
    )
  }
  if (diagnostic.direction !== undefined && !VALID_DIRECTION_VALUES.has(diagnostic.direction)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/direction`,
      UNSUPPORTED_DIRECTION_REASON,
      { stage: WIRE_STAGE },
    )
  }
  if (diagnostic.path !== undefined) {
    parseSpecJsonPointer(diagnostic.path, `${path}/path`, WIRE_STAGE)
  }
}

/** Construct a structured {@link ProtocolError} for spec compilation or runtime validation. */
export function createSpecError(
  code: IssueCode,
  path: string,
  reason: string,
  options: SpecErrorOptions = {},
): ProtocolError {
  const issue = createProtocolIssue(code, path, reason, {
    direction: options.direction,
    stage: options.stage ?? WIRE_STREAM_STAGE,
    suggestion: options.suggestion,
    protocol: options.protocol,
  })
  return new ProtocolError([issue], options.cause)
}

/** Build a {@link ProtocolError} honoring an optional {@link RejectDiagnosticSpec} override. */
export function createBoundarySpecError(
  diagnostic: RejectDiagnosticSpec | undefined,
  path: string,
  reason: string,
  options: BoundarySpecErrorOptions,
): ProtocolError {
  if (diagnostic !== undefined) {
    return createSpecError(diagnostic.code, diagnostic.path || path, reason, {
      direction: diagnostic.direction ?? options.direction,
      stage: diagnostic.stage,
      suggestion: diagnostic.suggestion,
      protocol: options.protocol,
      cause: options.cause,
    })
  }
  const code = options.fallbackCode ?? getWireBoundaryCode(options.direction)
  return createSpecError(code, path, reason, {
    direction: options.direction,
    stage: options.fallbackStage,
    protocol: options.protocol,
    cause: options.cause,
  })
}

/** Parse a canonical non-negative int64 JSON counter lexeme, returning `null` when invalid. */
export function parseNonNegativeInt64(rawText: string): bigint | null {
  const trimmed = rawText.trim()
  if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
    return null
  }
  const value = BigInt(trimmed)
  return value <= INT64_MAX ? value : null
}

/** Return true when `value` is a declarable non-ordinary stream frame class literal. */
export function isStreamFrameClass(value: string): value is StreamFrameClass {
  return DECLARED_STREAM_FRAME_CLASSES.has(value)
}
