/**
 * Core protocol version constants, direction taxonomy, structured diagnostics,
 * and resource-limit helpers matching Go `protocol/diagnostic` and `native.go`.
 */

import { INT64_MAX } from '../value/index.ts'

/** Compiler version identifying the emitted DSL 3 & package schema v5 contract. */
export const COMPILER_VERSION = '3.0.0'

/** Schema version for independent wire spec + core mapping protocol packages. */
export const PROTOCOL_PACKAGE_SCHEMA_VERSION = 5

/** Schema version for the Core 2 (`大自在天` v2) semantic IR contract. */
export const PROTOCOL_CORE_VERSION = 2

/** Version identifier for the declarative expression and effect DSL. */
export const PROTOCOL_DSL_VERSION = 3

/** Node budget applied when parsing or compiling authored package definitions. */
export const PACKAGE_SOURCE_MAX_NODES = 250_000

const DEFAULT_LIMIT_DEPTH = 64
const DEFAULT_LIMIT_NODES = 100_000
const DEFAULT_LIMIT_MUTATIONS = 1024
const DEFAULT_LIMIT_STATE_ITEMS = 4096
const DEFAULT_LIMIT_BUFFER_BYTES = 8 * 1024 * 1024
const MIN_LIMIT_VALUE = 1

const SEMANTIC_BYTE_MULTIPLIER = 4n
const SEMANTIC_NODE_MULTIPLIER = 4n
const SEMANTIC_DEPTH_MULTIPLIER = 4n

const PROTOCOL_ERROR_NAME = 'ProtocolError'
const DEFAULT_PROTOCOL_ERROR_MESSAGE = 'protocol conversion failed'
const DEFAULT_DIAGNOSTIC_STAGE = 'stream'
const DEFAULT_DIAGNOSTIC_SUGGESTION = 'Check protocol contract or input data.'

/** Independently implemented wire operation directions. */
export const Direction = {
  DECODE_REQUEST: 'decode_request',
  ENCODE_REQUEST: 'encode_request',
  DECODE_RESPONSE: 'decode_response',
  ENCODE_RESPONSE: 'encode_response',
  DECODE_EVENT: 'decode_event',
  ENCODE_EVENT: 'encode_event',
  DECODE_CLIENT_EVENT: 'decode_client_event',
  ENCODE_UPSTREAM_EVENT: 'encode_upstream_event',
} as const

/** Union of all valid protocol directions. */
export type Direction = (typeof Direction)[keyof typeof Direction]

const PAIRED_DIRECTIONS: Readonly<Record<Direction, Direction>> = {
  [Direction.DECODE_REQUEST]: Direction.ENCODE_REQUEST,
  [Direction.ENCODE_REQUEST]: Direction.DECODE_REQUEST,
  [Direction.DECODE_RESPONSE]: Direction.ENCODE_RESPONSE,
  [Direction.ENCODE_RESPONSE]: Direction.DECODE_RESPONSE,
  [Direction.DECODE_EVENT]: Direction.ENCODE_EVENT,
  [Direction.ENCODE_EVENT]: Direction.DECODE_EVENT,
  [Direction.DECODE_CLIENT_EVENT]: Direction.ENCODE_UPSTREAM_EVENT,
  [Direction.ENCODE_UPSTREAM_EVENT]: Direction.DECODE_CLIENT_EVENT,
}

/** Diagnostic severities controlling whether an issue blocks execution. */
export const Severity = {
  ERROR: 'error',
  WARNING: 'warning',
  INFO: 'info',
} as const

/** Union of all valid diagnostic severities. */
export type Severity = (typeof Severity)[keyof typeof Severity]

/** Stable machine-readable diagnostic codes matching Go `diagnostic.IssueCode`. */
export const IssueCode = {
  INVALID_DEFINITION: 'invalid_definition',
  INVALID_INPUT: 'invalid_input',
  UNSUPPORTED_CAPABILITY: 'unsupported_capability',
  UNSUPPORTED_NATIVE: 'unsupported_native',
  RESOURCE_SCOPE_MISMATCH: 'resource_scope_mismatch',
  INVALID_ASSOCIATION: 'invalid_association',
  INVALID_MUTATION: 'invalid_mutation',
  LIMIT_EXCEEDED: 'limit_exceeded',
  VERIFICATION_REQUIRED: 'verification_required',
  VERIFICATION_MISMATCH: 'verification_mismatch',
  INCOMPLETE_COVERAGE: 'incomplete_coverage',
  UPSTREAM_CONTRACT_VIOLATION: 'upstream_contract_violation',
  CONVERSION_DEGRADED: 'conversion_degraded',
  CONVERSION_NORMALIZED: 'conversion_normalized',
  CONVERSION_REJECTED: 'conversion_rejected',
  CONTINUATION_UNAVAILABLE: 'continuation_unavailable',
  EXECUTION_CANCELLED: 'operation_cancelled',
  EXECUTION_TIMEOUT: 'operation_timeout',
} as const

/** Union of all valid diagnostic issue codes. */
export type IssueCode = (typeof IssueCode)[keyof typeof IssueCode]

/** Wire compatibility identity separating wire family/version from definition ID. */
export interface Identity {
  family: string
  wireVersion: string
  definitionId: string
  revision: string
}

/** Provider/account/model/session restriction scope for reusable resources. */
export interface Scope {
  provider?: string
  account?: string
  model?: string
  session?: string
}

/** Independently verifiable semantic capability identifier. */
export const Capability = {
  TEXT: 'text',
  OUTPUT_CONSTRAINTS: 'output.constraints',
  FUNCTION_TOOLS: 'tools.function',
  FREE_TEXT_TOOLS: 'tools.free_text',
  SERVER_TOOLS: 'tools.server',
  NATIVE_EXTENSIONS: 'native_extensions',
  CONTROL_STATE: 'control.state',
  IMAGES: 'images',
  AUDIO: 'audio',
  VIDEO: 'video',
  DOCUMENTS: 'documents',
  REASONING: 'reasoning',
  REASONING_HISTORY_RETENTION: 'reasoning.history_retention',
  SIGNATURES: 'reasoning.signatures',
  ENCRYPTED_REASONING: 'reasoning.encrypted',
  CACHE_BREAKPOINTS: 'cache.breakpoints',
  CACHE_KEYS: 'cache.keys',
  CACHE_RETENTION: 'cache.retention',
  CACHE_RESOURCES: 'cache.resources',
  CACHE_OPTIONS: 'cache.options',
  CACHE_PREWARM: 'cache.prewarm',
  SESSIONS: 'sessions',
  REALTIME_MEDIA: 'media.realtime',
  ASYNC_JOBS: 'tasks.async',
  USAGE: 'usage',
} as const

/** Union of all 25 verifiable capability identifiers. */
export type Capability = (typeof Capability)[keyof typeof Capability]

/** Capability map containing only features supported in the checked direction. */
export type CapabilitySet = Readonly<Partial<Record<Capability, boolean>>>

/** Empty protocol identity used when a diagnostic has no wire identity. */
export const EMPTY_IDENTITY: Readonly<Identity> = Object.freeze({
  family: '',
  wireVersion: '',
  definitionId: '',
  revision: '',
})

/** Resource budgets bounding depth, node count, mutations, state items, and bytes. */
export interface Limits {
  depth: number
  nodes: number
  mutations: number
  stateItems: number
  bufferBytes: number
}

/** Default runtime protocol resource limits matching Go `DefaultLimits()`. */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  depth: DEFAULT_LIMIT_DEPTH,
  nodes: DEFAULT_LIMIT_NODES,
  mutations: DEFAULT_LIMIT_MUTATIONS,
  stateItems: DEFAULT_LIMIT_STATE_ITEMS,
  bufferBytes: DEFAULT_LIMIT_BUFFER_BYTES,
})

/** Structured diagnostic record matching Go `diagnostic.ConversionIssue`. */
export interface ProtocolIssue {
  policyRevision?: string
  fidelity?: string
  ruleId?: string
  policyHash?: string
  code: IssueCode
  severity: Severity
  protocol: Identity
  direction: Direction
  stage: string
  path: string
  capability?: Capability
  reason: string
  suggestion: string
  evidence?: string
}

/** Optional metadata overrides when constructing a {@link ProtocolIssue}. */
export interface ProtocolIssueOptions {
  severity?: Severity
  protocol?: Identity
  direction?: Direction
  stage?: string
  capability?: Capability
  suggestion?: string
  evidence?: string
}

/** Error carrying structured protocol diagnostics without exposing raw payloads. */
export class ProtocolError extends Error {
  readonly issues: readonly ProtocolIssue[]
  readonly isCandidateOnly: boolean

  constructor(issues: readonly ProtocolIssue[], cause?: unknown, isCandidateOnly = false) {
    const first = issues[0]
    const message = first
      ? `${first.code} at ${first.path}: ${first.reason}`
      : DEFAULT_PROTOCOL_ERROR_MESSAGE
    super(message, cause === undefined ? undefined : { cause })
    this.name = PROTOCOL_ERROR_NAME
    this.issues = issues
    this.isCandidateOnly = isCandidateOnly
  }
}

/** Return an independent mutable copy of {@link DEFAULT_LIMITS}. */
export function createDefaultLimits(): Limits {
  return { ...DEFAULT_LIMITS }
}

/** Report whether two {@link Limits} values match across every budget field. */
export function areLimitsEqual(left: Limits, right: Limits): boolean {
  return (
    left.depth === right.depth &&
    left.nodes === right.nodes &&
    left.mutations === right.mutations &&
    left.stateItems === right.stateItems &&
    left.bufferBytes === right.bufferBytes
  )
}

/**
 * Widen the node budget for parsing and compiling authored definitions when the
 * caller supplied {@link DEFAULT_LIMITS}; custom test limits are preserved verbatim.
 */
export function createDefinitionLimits(limits: Limits): Limits {
  if (areLimitsEqual(limits, DEFAULT_LIMITS)) {
    return { ...limits, nodes: PACKAGE_SOURCE_MAX_NODES }
  }
  return { ...limits }
}

/** Clamp each limit field to at most the corresponding cap (and at least 1). */
export function clampLimits(limits: Limits, ceiling: Limits): Limits {
  return {
    depth: Math.max(MIN_LIMIT_VALUE, Math.min(limits.depth, ceiling.depth)),
    nodes: Math.max(MIN_LIMIT_VALUE, Math.min(limits.nodes, ceiling.nodes)),
    mutations: Math.max(MIN_LIMIT_VALUE, Math.min(limits.mutations, ceiling.mutations)),
    stateItems: Math.max(MIN_LIMIT_VALUE, Math.min(limits.stateItems, ceiling.stateItems)),
    bufferBytes: Math.max(MIN_LIMIT_VALUE, Math.min(limits.bufferBytes, ceiling.bufferBytes)),
  }
}

/** Validate that every limit field is a positive safe integer within budget arithmetic bounds. */
export function validateLimits(limits: Limits): string | null {
  const fields = [
    limits.depth,
    limits.nodes,
    limits.mutations,
    limits.stateItems,
    limits.bufferBytes,
  ]
  if (fields.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    return 'all protocol resource limits must be positive'
  }
  if (
    BigInt(limits.bufferBytes) > INT64_MAX / SEMANTIC_BYTE_MULTIPLIER ||
    BigInt(limits.nodes) > INT64_MAX / SEMANTIC_NODE_MULTIPLIER ||
    BigInt(limits.depth) > INT64_MAX / SEMANTIC_DEPTH_MULTIPLIER
  ) {
    return 'protocol limits exceed safe budget arithmetic'
  }
  return null
}

/** Report whether a direction belongs to streaming event decoding or encoding. */
export function isEventDirection(direction: Direction): boolean {
  return (
    direction === Direction.DECODE_EVENT ||
    direction === Direction.ENCODE_EVENT ||
    direction === Direction.DECODE_CLIENT_EVENT ||
    direction === Direction.ENCODE_UPSTREAM_EVENT
  )
}

/** Report whether a direction decodes streaming events. */
export function isEventDecoderDirection(direction: Direction): boolean {
  return direction === Direction.DECODE_EVENT || direction === Direction.DECODE_CLIENT_EVENT
}

function isClientEventDirection(direction: Direction): boolean {
  return (
    direction === Direction.DECODE_CLIENT_EVENT || direction === Direction.ENCODE_UPSTREAM_EVENT
  )
}

/** Return the matching encoder direction for a server or client event stream. */
export function getEventEncoderDirection(direction: Direction): Direction {
  return isClientEventDirection(direction)
    ? Direction.ENCODE_UPSTREAM_EVENT
    : Direction.ENCODE_EVENT
}

/** Return the matching decoder direction for a server or client event stream. */
export function getEventDecoderDirection(direction: Direction): Direction {
  return isClientEventDirection(direction) ? Direction.DECODE_CLIENT_EVENT : Direction.DECODE_EVENT
}

/** Return the paired decode/encode direction matching a source direction. */
export function getPairedDirection(direction: Direction): Direction {
  return PAIRED_DIRECTIONS[direction]
}

/** Construct a blocking {@link ProtocolIssue} with default protocol/direction metadata. */
export function createProtocolIssue(
  code: IssueCode,
  path: string,
  reason: string,
  options: ProtocolIssueOptions = {},
): ProtocolIssue {
  const issue: ProtocolIssue = {
    code,
    severity: options.severity ?? Severity.ERROR,
    protocol: options.protocol ?? EMPTY_IDENTITY,
    direction: options.direction ?? Direction.DECODE_EVENT,
    stage: options.stage ?? DEFAULT_DIAGNOSTIC_STAGE,
    path,
    reason,
    suggestion: options.suggestion ?? DEFAULT_DIAGNOSTIC_SUGGESTION,
  }
  if (options.capability !== undefined) {
    issue.capability = options.capability
  }
  if (options.evidence !== undefined) {
    issue.evidence = options.evidence
  }
  return issue
}

/** Build a {@link ProtocolError} holding one stream/validation issue. */
export function createStreamError(
  code: IssueCode,
  path: string,
  reason: string,
  options: ProtocolIssueOptions = {},
): ProtocolError {
  return new ProtocolError([createProtocolIssue(code, path, reason, options)])
}

/** Append issues in emission order while deduplicating exact structural repeats. */
export function appendDiagnostics(
  existing: ProtocolIssue[],
  ...incoming: ProtocolIssue[]
): ProtocolIssue[] {
  const seen = new Set(existing.map(computeIssueFingerprint))
  for (const issue of incoming) {
    const fingerprint = computeIssueFingerprint(issue)
    if (!seen.has(fingerprint)) {
      seen.add(fingerprint)
      existing.push(issue)
    }
  }
  return existing
}

/** Convert any blocking (`severity === 'error'`) issues into a {@link ProtocolError}. */
export function issuesToError(issues: readonly ProtocolIssue[]): ProtocolError | null {
  const blocking = issues.filter((issue) => issue.severity === Severity.ERROR)
  return blocking.length > 0 ? new ProtocolError(blocking) : null
}

/** Accumulator for non-blocking diagnostics produced during one request or conversion. */
export class DiagnosticSink {
  private readonly items: ProtocolIssue[] = []
  private readonly seen = new Set<string>()

  /** Record one issue, folding exact duplicates. */
  add(issue: ProtocolIssue): void {
    const fingerprint = computeIssueFingerprint(issue)
    if (!this.seen.has(fingerprint)) {
      this.seen.add(fingerprint)
      this.items.push(issue)
    }
  }

  /** Return accumulated issues in emission order. */
  issues(): readonly ProtocolIssue[] {
    return this.items
  }
}

function computeIssueFingerprint(issue: ProtocolIssue): string {
  return JSON.stringify([
    issue.policyRevision ?? '',
    issue.fidelity ?? '',
    issue.ruleId ?? '',
    issue.policyHash ?? '',
    issue.code,
    issue.severity,
    issue.protocol.family,
    issue.protocol.wireVersion,
    issue.protocol.definitionId,
    issue.protocol.revision,
    issue.direction,
    issue.stage,
    issue.path,
    issue.capability ?? '',
    issue.reason,
    issue.suggestion,
    issue.evidence ?? '',
  ])
}
