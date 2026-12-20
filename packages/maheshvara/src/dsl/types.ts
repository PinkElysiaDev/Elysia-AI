/**
 * Runtime value representation, execution budgets, compiler scope types,
 * regional-proof metadata, native capture state, and stream transaction state
 * contracts shared across the DSL 3 compiler, VM, and op modules.
 */

import {
  createProtocolIssue,
  type Direction,
  type Identity,
  IssueCode,
  type Limits,
  ProtocolError,
  type Provenance,
} from '../core/index.ts'
import type { RejectDiagnosticSpec, TextTracker, ValueSchema } from '../spec/index.ts'
import {
  ABSENT_VALUE,
  createJsonLeaf,
  isAbsentOutputNode,
  type JsonOutputNode,
  type JsonSchemaType,
  type JsonValue,
} from '../value/index.ts'
import type { DslFieldDiagnostic, DslRegionKind } from './ast.ts'

/** Maximum fixed tracker channels permitted per stream item (Go `streamTrackersPerItem`). */
export const MAX_STREAM_TRACKERS_PER_ITEM = 16

/** Default maximum item alias count per stream transaction. */
export const DEFAULT_STREAM_ALIAS_LIMIT = 4096

/** Default diagnostic stage for DSL compilation and evaluation failures. */
export const DSL_EVAL_STAGE = 'evaluate'

const DEFAULT_EVAL_PATH = '/evaluation'
const DEFAULT_BUFFER_PATH = '/buffer'
const DEFAULT_STATE_PATH = '/state'

/** Sentinel representing an omitted / absent DSL output node. */
export const OMITTED_OUTPUT: JsonOutputNode = createJsonLeaf(ABSENT_VALUE)

/** Return true when `node` represents an absent/omitted DSL value. */
export function isOmittedOutput(node: JsonOutputNode): boolean {
  return isAbsentOutputNode(node)
}

/** Static origin metadata tracking where a compiled expression value came from. */
export interface RegionOrigin {
  readonly kind: DslRegionKind | ''
  readonly walk: number
  readonly path: string
  readonly isWhole: boolean
  readonly isEntry: boolean
}

/** Empty region origin sentinel. */
export const EMPTY_REGION_ORIGIN: RegionOrigin = Object.freeze({
  kind: '',
  walk: 0,
  path: '',
  isWhole: false,
  isEntry: false,
})

/** Regional read footprint used to verify local-only node rejection guards. */
export interface RegionalReads {
  walk: number
  isWhole: boolean
}

/** Compiled region proof attached to `walk`, `visit`, `recur`, `capture_*`, and node `reject`. */
export interface CompiledRegionProof {
  readonly kind: DslRegionKind
  readonly walk: number
  readonly depth: number
  readonly nodes: number
  readonly hasRetainedWire: boolean
}

/** Static region scope carried down through AST compilation. */
export interface RegionScope {
  input: RegionOrigin
  root: RegionOrigin
  item: RegionOrigin
  inputReads: RegionalReads
  itemReads: RegionalReads
  active: number
  kind: DslRegionKind | ''
  isRebased: boolean
  hasNonlocalGuard: boolean
}

/** Binding metadata stored in lexical compile scope. */
export interface ExpressionBindingMeta {
  readonly slot: number
  readonly result: JsonSchemaType
  readonly schema: ValueSchema | undefined
  readonly coreType: string | undefined
  readonly origin: RegionOrigin
  readonly reads: RegionalReads
}

/** Mutable compile-time scope passed while validating and typing DSL 3 trees. */
export interface CompilerScope {
  regions: RegionScope
  permissions: number
  isWireContract: boolean
  hasInputScope: boolean
  isIteration: boolean
  isSingleVisit: boolean
  isWalk: boolean
  input: ValueSchema | undefined
  root: ValueSchema | undefined
  item: ValueSchema | undefined
  coreInput: string | undefined
  coreRoot: string | undefined
  coreItem: string | undefined
  walkCoreItem: string | undefined
  bindings: ReadonlyMap<string, ExpressionBindingMeta>
  stateSlots: ReadonlyMap<string, ExpressionBindingMeta>
  indexes: ReadonlyMap<string, number>
  streamIndexes: ReadonlyMap<string, number>
  outputNamespaces: ReadonlyMap<string, number>
  trackerChannels: Set<string>
  streamPrimitiveState: { hasUsedStreamPrimitive: boolean }
  bindingDepth: number
  indexDepth: number
}

/** Precompiled `check_fields` specification attached to a compiled node. */
export interface CompiledObjectFieldCheck {
  readonly keys: ReadonlySet<string>
  readonly prefixes: readonly string[]
  readonly isLeaf: boolean
  readonly diagnostic: DslFieldDiagnostic
}

/** Precompiled `native_matches` path pattern. */
export interface NativeLocationPattern {
  readonly prefix: string
  readonly suffix: string
}

/** Precompiled `reject` payload. */
export interface CompiledRejection {
  readonly diagnostic: RejectDiagnosticSpec
  readonly reason: string
}

/** Validated, typed intermediate expression node consumed by `vm-lower.ts`. */
export interface CompiledExprNode {
  op: string
  path: string
  rawPath: string
  pointer: readonly string[]
  from: string
  bindingName: string
  storageSlot: number
  isStreamIndex: boolean
  isRequired: boolean
  value: JsonValue | undefined
  literalText: string
  keys: readonly string[]
  values: ReadonlyMap<string, JsonValue> | undefined
  to: JsonSchemaType | undefined
  policy: string
  operation: string
  trackerName: string
  streamNamespace: string
  onConflict: DslFieldDiagnostic | undefined
  fieldCheck: CompiledObjectFieldCheck | undefined
  nativeLocation: NativeLocationPattern | undefined
  rejection: CompiledRejection | undefined
  result: JsonSchemaType
  schema: ValueSchema | undefined
  coreType: string | undefined
  origin: RegionOrigin
  regionReads: RegionalReads
  region: CompiledRegionProof | undefined
  source: CompiledExprNode | undefined
  body: CompiledExprNode | undefined
  when: CompiledExprNode | undefined
  thenBranch: CompiledExprNode | undefined
  otherwise: CompiledExprNode | undefined
  fields: ReadonlyMap<string, CompiledExprNode> | undefined
  fieldKeys: readonly string[]
  items: readonly CompiledExprNode[] | undefined
  cases: ReadonlyMap<string, CompiledExprNode> | undefined
}

/** Mutable runtime resource budget enforced on every VM instruction/loop/buffer op. */
export interface EvaluationBudget {
  readonly limits: Limits
  steps: number
  depth: number
  bufferBytes: number
  stateItems: number
}

/** Create a fresh {@link EvaluationBudget} initialized from `limits`. */
export function createEvaluationBudget(limits: Limits): EvaluationBudget {
  return { limits, steps: 0, depth: 0, bufferBytes: 0, stateItems: 0 }
}

/** Charge one execution step and throw `LIMIT_EXCEEDED` when `limits.nodes` is exceeded. */
export function chargeStep(budget: EvaluationBudget, path = DEFAULT_EVAL_PATH): void {
  budget.steps++
  if (budget.steps > budget.limits.nodes) {
    throw createDslError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `evaluation exceeded node limit (${budget.limits.nodes})`,
    )
  }
}

/** Charge nesting depth and throw `LIMIT_EXCEEDED` when `limits.depth` is exceeded. */
export function chargeDepth(
  budget: EvaluationBudget,
  depth: number,
  path = DEFAULT_EVAL_PATH,
): void {
  if (depth > budget.limits.depth) {
    throw createDslError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `evaluation exceeded depth limit (${budget.limits.depth})`,
    )
  }
}

/** Charge retained buffer bytes and throw `LIMIT_EXCEEDED` on overflow. */
export function chargeBufferBytes(
  budget: EvaluationBudget,
  delta: number,
  path = DEFAULT_BUFFER_PATH,
): void {
  const next = budget.bufferBytes + delta
  if (next > budget.limits.bufferBytes) {
    throw createDslError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `evaluation exceeded buffer byte limit (${budget.limits.bufferBytes})`,
    )
  }
  budget.bufferBytes = next
}

/** Charge retained state item count and throw `LIMIT_EXCEEDED` on overflow. */
export function chargeStateItems(
  budget: EvaluationBudget,
  delta: number,
  path = DEFAULT_STATE_PATH,
): void {
  const next = budget.stateItems + delta
  if (next > budget.limits.stateItems) {
    throw createDslError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `evaluation exceeded state item limit (${budget.limits.stateItems})`,
    )
  }
  budget.stateItems = next
}

/** Wire location tracked during `capture_native` / `capture_source`. */
export interface NativeLocation {
  readonly path: string
  readonly isWire: boolean
}

/** Empty native location sentinel. */
export const EMPTY_NATIVE_LOCATION: NativeLocation = Object.freeze({ path: '', isWire: false })

/** Native capture provenance state attached to wire decode executions. */
export interface NativeCaptureState {
  readonly source: Provenance
  readonly isNativeDisabled: boolean
  item: NativeLocation
  input: NativeLocation
  hasInputScope: boolean
  readonly bindings: NativeLocation[]
}

/** Delivered entity summary readable by `read_delivered_item` / `resume_text` / `resume_tool`. */
export interface DeliveredEntityInfo {
  readonly entity: string
  readonly payload: 'none' | 'text' | 'json'
  readonly isArray: boolean
  readonly isFinished: boolean
  readonly isPlaceholder?: boolean
  readonly index?: number
  readonly parent?: { readonly namespace: string; readonly key: string }
  readonly ordinal?: number
  readonly properties?: JsonValue
  readonly identities?: Readonly<Record<string, string>>
  readonly textTracker?: TextTracker
  readonly jsonPrefix?: string
}

/** Delivered output stream snapshot consulted by stream continuation ops. */
export interface DeliveredOutputStreamView {
  readonly hasRejectedFrame: boolean
  readonly frameNumber: number
  readonly deliveredFrameNumber: number
  readonly responseId?: string
  readonly sequence?: number
  readonly isStarted?: boolean
  readonly isTerminal?: boolean
  readonly emissionOffset?: number
  readonly maxItemIndex?: number
  lookup(namespace: string, id: string): DeliveredEntityInfo | undefined
}

/** Runtime context metadata accessible via `$runtime/...`. */
export interface RuntimeMetadataView {
  readonly isInterleavedThinking?: boolean
  readonly model?: string
  readonly operationId?: string
  readonly operationStartedAt?: number
  readonly emissionOffset?: number
  readonly hasRendered?: boolean
  readonly continuationTokens?: readonly JsonValue[]
  readonly frameUsage?: JsonValue
  readonly clientOutput?: JsonValue
  readonly nativeFrame?: JsonValue
  readonly outputStream?: DeliveredOutputStreamView
  readonly carrierPaths?: ReadonlySet<string>
}

/** Mutable persistent/lexical index map storing raw JSON values keyed by canonical JSON string. */
export interface DslIndexStore {
  readonly policy: 'last' | 'first' | 'reject'
  readonly entries: Map<string, JsonOutputNode>
  bytes: number
}

/** Coalesced position interval recorded by `track_position`. */
export interface PositionSpan {
  local: number
  output: number
  length: number
}

/** Position tracker state per `(channel, item)`. */
export interface PositionTrackerState {
  length: number
  readonly spans: PositionSpan[]
}

/** Array delta/snapshot tracker state per `(channel, item)`. */
export interface ArrayTrackerState {
  count: number
  readonly digests: string[]
}

/** Tool argument tracker state per `(channel, item)`. */
export interface ToolTrackerState {
  kind: 'json' | 'text' | ''
  callId: string
  buffer: string
  text: TextTracker
  emitted: number
  isDone: boolean
  isPlaceholder: boolean
}

/** Text or array buffer state per `(channel, item)`. */
export interface StreamBufferState {
  readonly isText: boolean
  textChunks: string[]
  arrayItems: JsonOutputNode[]
  length: number
  bytes: number
}

/** Mutable per-transaction stream primitive state backing the 12 stream ops. */
export interface StreamTransactionState {
  readonly aliases: Map<string, string>
  readonly texts: Map<string, TextTracker>
  readonly arrays: Map<string, ArrayTrackerState>
  readonly tools: Map<string, ToolTrackerState>
  readonly toolCalls: Map<string, string>
  readonly positions: Map<string, PositionTrackerState>
  readonly positionEnds: Map<string, number>
  readonly buffers: Map<string, StreamBufferState>
  readonly dispositions: Set<string>
  readonly trackChannelsByItem: Map<string, number>
  readonly aliasLimit: number
}

/** Create a fresh empty {@link StreamTransactionState}. */
export function createStreamTransactionState(
  aliasLimit = DEFAULT_STREAM_ALIAS_LIMIT,
): StreamTransactionState {
  return {
    aliases: new Map(),
    texts: new Map(),
    arrays: new Map(),
    tools: new Map(),
    toolCalls: new Map(),
    positions: new Map(),
    positionEnds: new Map(),
    buffers: new Map(),
    dispositions: new Set(),
    trackChannelsByItem: new Map(),
    aliasLimit,
  }
}

/** Optional metadata passed to {@link createDslError}. */
export interface DslErrorOptions {
  readonly stage?: string
  readonly direction?: Direction
  readonly protocol?: Identity
  readonly suggestion?: string
  readonly cause?: unknown
}

/** Construct a structured {@link ProtocolError} for DSL compilation or runtime faults. */
export function createDslError(
  code: IssueCode,
  path: string,
  reason: string,
  options: DslErrorOptions = {},
): ProtocolError {
  const issue = createProtocolIssue(code, path, reason, {
    stage: options.stage ?? DSL_EVAL_STAGE,
    direction: options.direction,
    protocol: options.protocol,
    suggestion: options.suggestion,
  })
  return new ProtocolError([issue], options.cause)
}
