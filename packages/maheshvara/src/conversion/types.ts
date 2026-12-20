/**
 * Types, constants, action catalog, and rule validator for the `ConversionPolicy` v2
 * engine and `CoreControls` layouts matching Go `conversion_policy.go`,
 * `conversion_actions.go`, and `core_controls.go`.
 */

import {
  type CapabilitySet,
  type CoreEvent,
  type CoreRequest,
  type CoreResponse,
  type DiagnosticSink,
  Direction,
  EMPTY_IDENTITY,
  encodeCoreEventToValue,
  encodeCoreRequestToValue,
  encodeCoreResponseToValue,
  type Identity,
  IssueCode,
  type Limits,
  type NodeKind,
  ProtocolError,
  type ProtocolIssue,
  parseCoreEventFromValue,
  parseCoreRequestFromValue,
  parseCoreResponseFromValue,
  type ResponseMetadata,
  type Scope,
  Severity,
} from '../core/index.ts'
import type { DslExpression } from '../dsl/index.ts'
import { DEFINITION_IDENTIFIER_PATTERN, type RejectDiagnosticSpec } from '../spec/index.ts'
import {
  encodeCanonicalObject,
  encodeStringValue,
  type JsonObject,
  type JsonValue,
} from '../value/index.ts'

/** Identifies executable conversion policies (Go `ConversionPolicySchemaVersion`). */
export const CONVERSION_POLICY_SCHEMA_VERSION = 2

/** Root JSON pointer used as fallback diagnostic path in conversion rules. */
export const ROOT_JSON_POINTER = '/'

/** Base stage identifier for conversion diagnostics. */
export const CONVERSION_STAGE_DEFAULT = 'conversion'

/** Default maximum continuation retention seconds (365 days). */
export const MAX_CONTINUATION_RETENTION_SECONDS = 365 * 24 * 3600

/** Default continuation retention window in seconds (7 days). */
export const DEFAULT_CONTINUATION_RETENTION_SECONDS = 7 * 24 * 3600
/** Default maximum continuation turns retained per session. */
export const DEFAULT_CONTINUATION_TURNS_PER_SESSION = 64
/** Default maximum total continuation store size in bytes (512 MiB). */
export const DEFAULT_CONTINUATION_MAX_BYTES = 512 * 1024 * 1024
/** Default maximum single continuation record size in bytes (8 MiB). */
export const DEFAULT_CONTINUATION_RECORD_BYTES = 8 * 1024 * 1024

/** Canonical fidelity labels attached to conversion diagnostics. */
export const ConversionFidelity = {
  PRESERVED: 'preserved',
  LOSSY_COMPATIBLE: 'lossy_compatible',
  REJECTED: 'rejected',
} as const

/** Union of canonical conversion fidelity labels. */
export type ConversionFidelity = (typeof ConversionFidelity)[keyof typeof ConversionFidelity]

/** All 6 conversion execution phases. */
export const ConversionPhase = {
  INGRESS: 'ingress',
  REQUEST: 'request',
  RESPONSE: 'response',
  EVENT: 'event',
  SOURCE_EVENT: 'source_event',
  WIRE: 'wire',
} as const

/** Union of all valid conversion phases. */
export type ConversionPhase = (typeof ConversionPhase)[keyof typeof ConversionPhase]

/** Phases that transform values or semantic core documents. */
export const VALUE_CONVERSION_PHASES: readonly ConversionPhase[] = Object.freeze([
  ConversionPhase.INGRESS,
  ConversionPhase.REQUEST,
  ConversionPhase.RESPONSE,
  ConversionPhase.EVENT,
  ConversionPhase.WIRE,
])

/** All 6 valid conversion phases in canonical order. */
export const ALL_CONVERSION_PHASES: readonly ConversionPhase[] = Object.freeze([
  ...VALUE_CONVERSION_PHASES,
  ConversionPhase.SOURCE_EVENT,
])

/** Conversion strictness modes. */
export const ConversionMode = {
  COMPATIBLE: 'compatible',
  STRICT: 'strict',
} as const

/** Union of valid conversion modes. */
export type ConversionMode = (typeof ConversionMode)[keyof typeof ConversionMode]

/** All 16 ConversionPolicy v2 actions. */
export const ConversionAction = {
  SOURCE_PRELUDE: 'source_prelude',
  EVENT_PRELUDE: 'event_prelude',
  STREAM_DISPOSITION: 'stream_disposition',
  CONTINUATION_RECOVERY: 'continuation_recovery',
  CONTROL_EVENT: 'control_event',
  AUXILIARY_EVENT: 'auxiliary_event',
  CORE_CONTROLS: 'core_controls',
  SET: 'set',
  REMOVE: 'remove',
  TRANSFORM: 'transform',
  MODEL_CONTROLS: 'model_controls',
  WARN: 'warn',
  REJECT: 'reject',
  REQUEST_PROJECTION: 'request_projection',
  BUFFER_NODE: 'buffer_node',
  PROVIDER_SIGNATURE: 'provider_signature',
} as const

/** Union of all 16 ConversionPolicy v2 action names. */
export type ConversionAction = (typeof ConversionAction)[keyof typeof ConversionAction]

/** All 7 CoreControls content layout operations. */
export const ContentLayoutOperation = {
  STABLE_PARTITION: 'stable_partition',
  COMBINE_CHILDREN: 'combine_children',
  GROUP_RUNS: 'group_runs',
  MERGE_TEXT: 'merge_text',
  UNFOLD_CHILDREN: 'unfold_children',
  DETACH_CHILDREN: 'detach_children',
  WRAP_NODES: 'wrap_nodes',
} as const

/** Union of all 7 layout operation names. */
export type ContentLayoutOperation =
  (typeof ContentLayoutOperation)[keyof typeof ContentLayoutOperation]

/** All 6 `each` selector targets in CoreControls. */
export const ControlEachSelect = {
  NODE: 'node',
  TOOL: 'tool',
  TOOL_RESULT: 'tool_result',
  METADATA: 'metadata',
  USAGE: 'usage',
  ERROR: 'error',
} as const

/** Union of all valid `each` selector targets. */
export type ControlEachSelect = (typeof ControlEachSelect)[keyof typeof ControlEachSelect]

/** Protected object keys guarded by `protectConversionProvenance`. */
export const PROTECTED_PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  'source',
  'native',
  'scope',
  'resources',
  'thoughtSignature',
  'signature',
  'encrypted_content',
  'elysia_continuation',
])

/** Metadata describing one registered ConversionPolicy v2 action. */
export interface ConversionActionSpec {
  readonly name: ConversionAction
  readonly phases: readonly ConversionPhase[]
  readonly isWholeValue: boolean
  readonly description?: string
}

/** Canonical catalog of all 16 ConversionPolicy v2 actions. */
export const CONVERSION_ACTION_CATALOG: readonly ConversionActionSpec[] = Object.freeze([
  {
    name: ConversionAction.SOURCE_PRELUDE,
    phases: [ConversionPhase.SOURCE_EVENT],
    isWholeValue: true,
    description:
      'Normalize one declared source opening frame against the next frame before source lifecycle validation.',
  },
  {
    name: ConversionAction.EVENT_PRELUDE,
    phases: [ConversionPhase.EVENT],
    isWholeValue: true,
    description:
      'Generate the pinned target declared response header once when a source stream omits its opening event.',
  },
  {
    name: ConversionAction.STREAM_DISPOSITION,
    phases: [ConversionPhase.EVENT],
    isWholeValue: true,
    description:
      'Authorize a loss explicitly requested by the pinned target event program; strict mode rejects degradation.',
  },
  {
    name: ConversionAction.CONTINUATION_RECOVERY,
    phases: [ConversionPhase.REQUEST, ConversionPhase.RESPONSE, ConversionPhase.EVENT],
    isWholeValue: true,
    description: 'Project declared protected resources using host-authenticated recovery evidence.',
  },
  {
    name: ConversionAction.CONTROL_EVENT,
    phases: [ConversionPhase.EVENT],
    isWholeValue: true,
    description:
      'Apply a declared target disposition only to explicitly named, source-validated control kinds.',
  },
  {
    name: ConversionAction.AUXILIARY_EVENT,
    phases: [ConversionPhase.EVENT],
    isWholeValue: true,
    description:
      'Apply the target declared disposition to a privately validated auxiliary source frame.',
  },
  {
    name: ConversionAction.CORE_CONTROLS,
    phases: [ConversionPhase.REQUEST, ConversionPhase.RESPONSE, ConversionPhase.EVENT],
    isWholeValue: true,
    description:
      'Apply typed field updates, diagnostics, layouts, and dispositions to core documents.',
  },
  { name: ConversionAction.SET, phases: VALUE_CONVERSION_PHASES, isWholeValue: false },
  { name: ConversionAction.REMOVE, phases: VALUE_CONVERSION_PHASES, isWholeValue: false },
  { name: ConversionAction.TRANSFORM, phases: VALUE_CONVERSION_PHASES, isWholeValue: false },
  {
    name: ConversionAction.MODEL_CONTROLS,
    phases: [ConversionPhase.REQUEST],
    isWholeValue: true,
    description: 'Apply declared model controls to typed request fields.',
  },
  { name: ConversionAction.WARN, phases: VALUE_CONVERSION_PHASES, isWholeValue: false },
  { name: ConversionAction.REJECT, phases: VALUE_CONVERSION_PHASES, isWholeValue: false },
  {
    name: ConversionAction.REQUEST_PROJECTION,
    phases: [ConversionPhase.REQUEST],
    isWholeValue: true,
    description: 'Apply declared request-field and cache-intent dispositions.',
  },
  { name: ConversionAction.BUFFER_NODE, phases: [ConversionPhase.EVENT], isWholeValue: false },
  {
    name: ConversionAction.PROVIDER_SIGNATURE,
    phases: [ConversionPhase.REQUEST],
    isWholeValue: false,
  },
])

const ACTION_SPEC_MAP: ReadonlyMap<string, ConversionActionSpec> = new Map(
  CONVERSION_ACTION_CATALOG.map((spec) => [spec.name, spec]),
)

/** Look up an action spec by name. */
export function getConversionActionSpec(name: string): ConversionActionSpec | undefined {
  return ACTION_SPEC_MAP.get(name)
}

/** Continuation retention settings attached to a conversion policy. */
export interface ContinuationSettings {
  readonly clientCarrier: boolean
  readonly persist: boolean
  readonly retentionSeconds: number
  readonly turnsPerSession: number
  readonly maxBytes: number
  readonly recordBytes: number
}

/** Usage collection settings attached to a conversion policy. */
export interface ConversionUsageSettings {
  readonly defaultIncludeUsage?: boolean
  readonly collectUpstreamUsage?: boolean
}

/** Match predicate selecting when a {@link ConversionRule} applies. */
export interface ConversionMatch {
  readonly sourceId?: string
  readonly targetId?: string
  readonly sourceFamily?: string
  readonly targetFamily?: string
  readonly sourceWire?: string
  readonly targetWire?: string
  readonly model?: string
  readonly operation?: string
  readonly transport?: string
  readonly nodeKind?: NodeKind | ''
  readonly path?: string
  readonly present?: boolean
}

/** Authored rule inside a {@link ConversionPolicy}. */
export interface ConversionRule {
  readonly id: string
  readonly order: number
  readonly enabled: boolean
  readonly phase: ConversionPhase
  readonly match: ConversionMatch
  readonly action: ConversionAction
  readonly path?: string
  readonly value?: JsonValue
  readonly expression?: DslExpression
  readonly reason?: string
}

/** Version 2 declarative conversion policy document. */
export interface ConversionPolicy {
  readonly schemaVersion: number
  readonly id: string
  readonly name: string
  readonly mode?: ConversionMode
  readonly limits?: Limits
  readonly rules: readonly ConversionRule[]
  readonly continuation?: ContinuationSettings
  readonly usage?: ConversionUsageSettings
}

/** Runtime context passed while applying a compiled conversion policy. */
export interface ConversionContext {
  readonly source: Identity
  readonly target: Identity
  readonly model?: string
  readonly operation?: string
  readonly transport?: string
  readonly scope?: Scope
  readonly responseWire?: boolean
  readonly interleavedThinking?: boolean
  readonly fieldObservations?: Readonly<Record<string, boolean>>
  readonly frameUsage?: JsonValue
  readonly continuationAuthorized?: boolean
  readonly sink?: DiagnosticSink
  readonly targetCapabilities?: CapabilitySet
}

/** Control diagnostic emitted inside a {@link ProtocolControlStep}. */
export interface ProtocolControlDiagnostic {
  readonly kind: 'normalize' | 'degrade' | 'reject' | 'invalid'
  readonly path?: string
  readonly source?: DslExpression
  readonly reason: DslExpression
  readonly attribution?: 'source' | 'target'
  readonly code?: string
  readonly stage?: string
  readonly suggestion?: string
}

/** Auxiliary event disposition inside a control step or conversion default. */
export interface ProtocolAuxiliaryDisposition {
  readonly disposition: 'omit' | 'reject'
  readonly path: string
  readonly reason: string
}

/** Control event disposition matching explicitly named control kinds. */
export interface ProtocolControlDisposition {
  readonly kinds: readonly string[]
  readonly disposition: 'omit' | 'reject'
  readonly path: string
  readonly reason: string
}

/** Recovery disposition for protected continuation resources. */
export interface ProtocolRecoveryDisposition {
  readonly kind?: string
  readonly disposition: 'preserve' | 'omit' | 'reject' | 'recover'
  readonly path?: string
  readonly reason?: string
  readonly when?: DslExpression
}

/** Stream disposition authorizing explicit target event loss. */
export interface ProtocolStreamDisposition {
  readonly id?: string
  readonly kind?: string
  readonly path?: string
  readonly reason: string
  readonly when?: DslExpression
}

/** Target opening event prelude generator configuration. */
export interface ProtocolEventPrelude {
  readonly when?: DslExpression
  readonly event?: DslExpression
  readonly events?: readonly DslExpression[]
  readonly triggerTypes?: readonly string[]
}

/** Source opening frame 1-frame lookahead rewrite configuration. */
export interface ProtocolSourcePrelude {
  readonly firstMatch?: DslExpression
  readonly secondMatch?: DslExpression
  readonly rewrite?: DslExpression
  readonly reason?: string
  readonly path?: string
}

/** Text metadata aggregation program for `merge_text` layout. */
export interface ProtocolTextMetadata {
  readonly value: DslExpression
  readonly references?: DslExpression
}

/** Options specific to the `merge_text` layout operation. */
export interface ProtocolTextLayout {
  readonly across?: boolean
  readonly measure: DslExpression
  readonly messageWhen?: DslExpression
  readonly offsetBinding?: string
  readonly lengthBinding?: string
  readonly metadata?: Readonly<Record<string, ProtocolTextMetadata>>
}

/** Wrapper identity/status expressions for the `wrap_nodes` layout operation. */
export interface ProtocolNodeWrapper {
  readonly id: DslExpression
  readonly status: DslExpression
}

/** Content layout declaration supporting all 7 CoreControls layout ops. */
export interface ProtocolContentLayout {
  readonly operation: ContentLayoutOperation
  readonly path: '/content' | '/content/*/children'
  readonly role?: string
  readonly when: DslExpression
  readonly pathBinding?: string
  readonly movedBinding?: string
  readonly steps?: readonly ProtocolControlStep[]
  readonly text?: ProtocolTextLayout
  readonly childWhen?: DslExpression
  readonly wrapper?: ProtocolNodeWrapper
}

/** Scoped iteration block inside a {@link ProtocolControlStep}. */
export interface ProtocolControlEach {
  readonly select: ControlEachSelect
  readonly pathBinding?: string
  readonly steps: readonly ProtocolControlStep[]
}

/** One declarative step inside `core_controls` or `modelPolicy`. */
export interface ProtocolControlStep {
  readonly when?: DslExpression
  readonly diagnostic?: ProtocolControlDiagnostic
  readonly omit?: boolean
  readonly auxiliary?: ProtocolAuxiliaryDisposition
  readonly set?: Readonly<Record<string, DslExpression>>
  readonly each?: ProtocolControlEach
  readonly stop?: boolean
  readonly layout?: ProtocolContentLayout
}

/** Authored core-controls payload embedded in a `core_controls` rule. */
export interface CoreControlsOptions {
  readonly coreVersion: number
  readonly target: Identity
  readonly mappingHash: string
  readonly decoderHash?: string
  readonly preserveNative?: boolean
  readonly frameUsage?: boolean
  readonly limits: Limits
  readonly explicitLimits?: boolean
  readonly phase: ConversionPhase
  readonly steps: readonly ProtocolControlStep[]
  readonly expressions?: Readonly<Record<string, DslExpression>>
  readonly collection?: boolean
}

/** Authored model policy declaration on `mapping.modelPolicy`. */
export interface ProtocolModelPolicy {
  readonly reasoning?: JsonValue
  readonly steps?: readonly ProtocolControlStep[]
  readonly checks?: readonly ProtocolControlStep[]
  readonly renderChecks?: readonly ProtocolControlStep[]
  readonly normalize?: readonly ProtocolControlStep[]
}

/** Request field projection entry used by `request_projection`. */
export interface RequestFieldProjectionEntry {
  readonly id?: string
  readonly path: string
  readonly disposition: 'emit' | 'omit' | 'reject' | 'degrade' | 'default'
  readonly reason?: string
  readonly when?: DslExpression
  readonly defaultValue?: JsonValue
  readonly diagnostic?: RejectDiagnosticSpec
}

/** Cache intent projection configuration used by `request_projection`. */
export interface CacheProjectionConfig {
  readonly maxBreakpoints?: number
  readonly supportedKinds?: readonly string[]
  readonly unsupportedDisposition?: 'omit' | 'reject' | 'degrade'
  readonly reason?: string
}

/** Payload for the `request_projection` action. */
export interface RequestProjectionOptions {
  readonly core?: {
    readonly fields?: readonly RequestFieldProjectionEntry[]
    readonly cache?: CacheProjectionConfig
  }
}

/** Supported core document union mutated by `core_controls`. */
export type CoreDocument = CoreRequest | CoreResponse | CoreEvent

/** Common runtime options for emitting conversion disposition diagnostics. */
export interface ConversionDispositionOptions {
  readonly mode: ConversionMode
  readonly ruleId: string
  readonly policyHash: string
  readonly policyRevision?: string
  readonly evidence?: string
  readonly route: ConversionContext
  readonly sink?: DiagnosticSink
}

/** Create a typed conversion rejection/degradation error. */
export function createConversionError(
  code: IssueCode,
  path: string,
  reason: string,
  extra?: Partial<ProtocolIssue>,
): ProtocolError {
  return new ProtocolError([
    {
      code,
      severity: Severity.ERROR,
      protocol: EMPTY_IDENTITY,
      direction: Direction.ENCODE_REQUEST,
      stage: CONVERSION_STAGE_DEFAULT,
      path,
      reason,
      suggestion: '',
      ...extra,
    },
  ])
}

/** Reject in strict/reject disposition or emit a compatible degradation warning to `options.sink`. */
export function reportConversionDisposition(params: {
  readonly isRejected: boolean
  readonly code?: IssueCode
  readonly path: string
  readonly reason: string
  readonly direction: Direction
  readonly phase: ConversionPhase
  readonly options: ConversionDispositionOptions
}): void {
  const stage = `${CONVERSION_STAGE_DEFAULT}.${params.phase}`
  if (params.isRejected) {
    throw createConversionError(
      params.code ?? IssueCode.CONVERSION_REJECTED,
      params.path,
      params.reason,
      {
        direction: params.direction,
        stage,
        ruleId: params.options.ruleId,
        policyHash: params.options.policyHash,
        fidelity: ConversionFidelity.REJECTED,
      },
    )
  }
  params.options.sink?.add({
    code: IssueCode.CONVERSION_DEGRADED,
    severity: Severity.WARNING,
    fidelity: ConversionFidelity.LOSSY_COMPATIBLE,
    protocol: params.options.route.target,
    direction: params.direction,
    stage,
    path: params.path,
    reason: params.reason,
    suggestion: '',
    ruleId: params.options.ruleId,
    policyHash: params.options.policyHash,
    policyRevision: params.options.policyRevision,
    evidence: params.options.evidence,
  })
}

/** Resolve the protocol {@link Direction} corresponding to a conversion phase and attribution side. */
export function resolveConversionDirection(phase: ConversionPhase, isSource = false): Direction {
  switch (phase) {
    case ConversionPhase.SOURCE_EVENT:
      return Direction.DECODE_EVENT
    case ConversionPhase.REQUEST:
      return isSource ? Direction.DECODE_REQUEST : Direction.ENCODE_REQUEST
    case ConversionPhase.RESPONSE:
      return isSource ? Direction.DECODE_RESPONSE : Direction.ENCODE_RESPONSE
    case ConversionPhase.EVENT:
      return isSource ? Direction.DECODE_EVENT : Direction.ENCODE_EVENT
    default:
      return Direction.ENCODE_REQUEST
  }
}

/** Encode a {@link CoreDocument} into its raw JSON value representation for `phase`. */
export function encodeCoreDocumentToValue(
  document: CoreDocument,
  phase: ConversionPhase,
): JsonValue {
  switch (phase) {
    case ConversionPhase.REQUEST:
      return encodeCoreRequestToValue(document as CoreRequest)
    case ConversionPhase.RESPONSE:
      return encodeCoreResponseToValue(document as CoreResponse)
    case ConversionPhase.EVENT:
      return encodeCoreEventToValue(document as CoreEvent)
    default:
      return encodeCoreRequestToValue(document as CoreRequest)
  }
}

/** Parse a raw JSON value back into a typed {@link CoreDocument} for `phase`. */
export function parseCoreDocumentFromValue(value: JsonValue, phase: ConversionPhase): CoreDocument {
  switch (phase) {
    case ConversionPhase.REQUEST:
      return parseCoreRequestFromValue(value)
    case ConversionPhase.RESPONSE:
      return parseCoreResponseFromValue(value)
    case ConversionPhase.EVENT:
      return parseCoreEventFromValue(value)
    default:
      return parseCoreRequestFromValue(value)
  }
}

/** Encode a {@link ResponseMetadata} entry into a canonical {@link JsonValue}. */
export function encodeResponseMetadataToValue(metadata: ResponseMetadata): JsonValue {
  const fields: JsonObject = {
    name: encodeStringValue(metadata.name),
    location: encodeStringValue(metadata.location),
    codec: encodeStringValue(metadata.codec),
    sourceCodec: encodeStringValue(metadata.sourceCodec),
    path: encodeStringValue(metadata.path),
    value: metadata.value,
  }
  if (metadata.meaning) {
    fields.meaning = encodeStringValue(metadata.meaning)
  }
  if (metadata.update) {
    fields.update = encodeStringValue(metadata.update)
  }
  if (metadata.references !== undefined) {
    fields.references = metadata.references
  }
  return encodeCanonicalObject(fields)
}

/** Validate a single conversion rule's action, phase, and structural invariants. */
export function validateConversionRule(rule: ConversionRule): void {
  if (!DEFINITION_IDENTIFIER_PATTERN.test(rule.id)) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/rules',
      `invalid conversion rule id "${rule.id}"`,
    )
  }
  const spec = ACTION_SPEC_MAP.get(rule.action)
  if (spec === undefined) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      `/rules/${rule.id}/action`,
      `unknown conversion action "${rule.action}"`,
    )
  }
  if (!spec.phases.includes(rule.phase)) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      `/rules/${rule.id}/phase`,
      `${rule.action} requires ${spec.phases.join(' or ')} phase`,
    )
  }
  if (spec.isWholeValue && rule.match.nodeKind) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      `/rules/${rule.id}/match/nodeKind`,
      `${rule.action} matches the complete semantic value, not an individual node`,
    )
  }
  if (
    rule.action === ConversionAction.PROVIDER_SIGNATURE &&
    (rule.match.nodeKind !== 'tool_call' || !rule.match.targetFamily)
  ) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      `/rules/${rule.id}`,
      'provider_signature requires a request tool_call rule with an explicit target family',
    )
  }
}
