/**
 * `ConversionPolicy` v2 compiler, layer resolver, provenance guard, and runtime
 * execution engine matching Go `conversion_policy.go`, `conversion_evaluate.go`,
 * `conversion_projection.go`, and `protectConversionProvenance`.
 */

import {
  type CoreEvent,
  type CoreRequest,
  type CoreResponse,
  DEFAULT_LIMITS,
  type DiagnosticSink,
  Direction,
  EventType,
  encodeCoreEventToValue,
  IssueCode,
  type Limits,
} from '../core/index.ts'
import {
  DslCompiler,
  type DslExpression,
  lowerCompiledExprToVmProgram,
  VmRuntime,
} from '../dsl/index.ts'
import { DEFINITION_IDENTIFIER_PATTERN } from '../spec/index.ts'
import {
  deleteValueAtPointer,
  encodeCanonicalObject,
  hashRawValueBytes,
  isArrayValue,
  isObjectValue,
  type JsonObject,
  type JsonValue,
  readJsonArray,
  readJsonObject,
  readValueAtPointer,
  renderJsonOutput,
  setValueAtPointer,
} from '../value/index.ts'
import {
  type CompiledControlStep,
  compileControlSteps,
  executeControlSteps,
} from './core-controls.ts'
import {
  applyContinuationRecovery,
  applyModelPolicy,
  applyProviderSignature,
  applyRequestProjection,
  type CompiledModelPolicy,
  compileModelPolicy,
} from './projection.ts'
import {
  applyAuxiliaryEventDisposition,
  applyControlEventDisposition,
  applyStreamDisposition,
  SourcePreludeState,
} from './stream-prelude.ts'
import {
  ALL_CONVERSION_PHASES,
  CONVERSION_POLICY_SCHEMA_VERSION,
  ConversionAction,
  type ConversionContext,
  type ConversionMatch,
  ConversionMode,
  ConversionPhase,
  type ConversionPolicy,
  type ConversionRule,
  type CoreControlsOptions,
  type CoreDocument,
  createConversionError,
  DEFAULT_CONTINUATION_MAX_BYTES,
  DEFAULT_CONTINUATION_RECORD_BYTES,
  DEFAULT_CONTINUATION_RETENTION_SECONDS,
  DEFAULT_CONTINUATION_TURNS_PER_SESSION,
  encodeCoreDocumentToValue,
  MAX_CONTINUATION_RETENTION_SECONDS,
  PROTECTED_PROVENANCE_KEYS,
  type ProtocolAuxiliaryDisposition,
  type ProtocolControlDisposition,
  type ProtocolEventPrelude,
  type ProtocolModelPolicy,
  type ProtocolRecoveryDisposition,
  type ProtocolSourcePrelude,
  type ProtocolStreamDisposition,
  parseCoreDocumentFromValue,
  type RequestProjectionOptions,
  ROOT_JSON_POINTER,
  reportConversionDisposition,
  resolveConversionDirection,
  validateConversionRule,
} from './types.ts'

const ENGINE_DEFAULT_POLICY_ID = 'engine-default'
const ENGINE_DEFAULT_POLICY_NAME = 'Engine Default'
const RESOLVED_POLICY_ID = 'resolved'
const RESOLVED_POLICY_NAME = 'Resolved'
const PROTECTED_RESOURCES_KEY = 'resources'
const RESOURCE_OWNER_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
  'source',
  'native',
  'resources',
  'children',
])
const INITIAL_TRANSFORM_DEPTH = 1

/** Minimal protocol surface consumed by `buildDefaultConversionPolicy` (avoids circular imports). */
export interface ConversionPolicyProtocolSource {
  getDefaultRequestConversionRules(
    ingress?: ConversionPolicyProtocolSource,
  ): readonly ConversionRule[]
  getDefaultConversionRules(phase: ConversionPhase): readonly ConversionRule[]
  getModelPolicy?(): ProtocolModelPolicy | undefined
  getPackageExpressions?(): Readonly<Record<string, JsonValue>> | undefined
}

/** Pair fast-path indicators computed during conversion compilation. */
export interface SameProtocolFastPaths {
  readonly request: boolean
  readonly response: boolean
  readonly event: boolean
}

/** Block authored `set`/`remove`/`transform` rules from creating, removing, or altering protected provenance. */
export function protectConversionProvenance(before: JsonValue, after: JsonValue): void {
  if (before.raw === after.raw) {
    return
  }
  const allowed = new Map<string, number>()
  collectProtectedDigests(before, false, allowed)
  collectProtectedDigests(after, true, allowed)
}

function collectProtectedDigests(
  value: JsonValue,
  isChecking: boolean,
  allowed: Map<string, number>,
): void {
  if (isObjectValue(value)) {
    const fields = readJsonObject(value)
    for (const key of Object.keys(fields).sort()) {
      const child = fields[key]
      if (child === undefined) {
        continue
      }
      if (PROTECTED_PROVENANCE_KEYS.has(key)) {
        let digestId = `${key}:${hashRawValueBytes(child)}`
        if (key === PROTECTED_RESOURCES_KEY) {
          const ownerFields: JsonObject = {}
          for (const field of Object.keys(fields)) {
            const fieldValue = fields[field]
            if (fieldValue !== undefined && !RESOURCE_OWNER_EXCLUDED_KEYS.has(field)) {
              ownerFields[field] = fieldValue
            }
          }
          digestId += `:${hashRawValueBytes(encodeCanonicalObject(ownerFields))}`
        }
        const count = allowed.get(digestId) ?? 0
        if (isChecking && count === 0) {
          throw createConversionError(
            IssueCode.CONVERSION_REJECTED,
            ROOT_JSON_POINTER,
            `conversion cannot create or alter protected ${key}`,
          )
        }
        allowed.set(digestId, isChecking ? count - 1 : count + 1)
        continue
      }
      collectProtectedDigests(child, isChecking, allowed)
    }
    return
  }
  if (isArrayValue(value)) {
    for (const item of readJsonArray(value)) {
      collectProtectedDigests(item, isChecking, allowed)
    }
  }
}

/** Check whether a {@link ConversionMatch} predicate matches the given context and value. */
export function matchesConversionRule(
  match: ConversionMatch,
  route: ConversionContext,
  value?: JsonValue,
): boolean {
  if (match.sourceId && match.sourceId !== route.source.definitionId) return false
  if (match.targetId && match.targetId !== route.target.definitionId) return false
  if (match.sourceFamily && match.sourceFamily !== route.source.family) return false
  if (match.targetFamily && match.targetFamily !== route.target.family) return false
  if (match.sourceWire && match.sourceWire !== route.source.wireVersion) return false
  if (match.targetWire && match.targetWire !== route.target.wireVersion) return false
  if (match.model && match.model !== route.model) return false
  if (match.operation && match.operation !== route.operation) return false
  if (match.transport && match.transport !== route.transport) return false
  if (match.path !== undefined && value !== undefined) {
    const found = readValueAtPointer(value, match.path)
    if ((found !== undefined) !== (match.present ?? true)) {
      return false
    }
  }
  return true
}

/**
 * Construct the default {@link ConversionPolicy} v2 combining upstream request /
 * source_event rules and ingress response / event rules.
 */
export function buildDefaultConversionPolicy(
  ingress?: ConversionPolicyProtocolSource,
  upstream?: ConversionPolicyProtocolSource,
): ConversionPolicy {
  const rules: ConversionRule[] = []
  if (upstream !== undefined) {
    rules.push(...upstream.getDefaultRequestConversionRules(ingress))
    rules.push(...upstream.getDefaultConversionRules(ConversionPhase.SOURCE_EVENT))
  }
  if (ingress !== undefined) {
    rules.push(...ingress.getDefaultConversionRules(ConversionPhase.RESPONSE))
    rules.push(...ingress.getDefaultConversionRules(ConversionPhase.EVENT))
  }
  return {
    schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
    id: ENGINE_DEFAULT_POLICY_ID,
    name: ENGINE_DEFAULT_POLICY_NAME,
    mode: ConversionMode.COMPATIBLE,
    rules,
    continuation: {
      clientCarrier: true,
      persist: true,
      retentionSeconds: DEFAULT_CONTINUATION_RETENTION_SECONDS,
      turnsPerSession: DEFAULT_CONTINUATION_TURNS_PER_SESSION,
      maxBytes: DEFAULT_CONTINUATION_MAX_BYTES,
      recordBytes: DEFAULT_CONTINUATION_RECORD_BYTES,
    },
    usage: upstream !== undefined ? { collectUpstreamUsage: true } : undefined,
  }
}

/** Merge ordered policy layers by `rule.id`, sort by `(order, id)`, and compile for a pair. */
export function resolveConversionForPair(
  ingress: ConversionPolicyProtocolSource | undefined,
  upstream: ConversionPolicyProtocolSource | undefined,
  ...layers: readonly ConversionPolicy[]
): CompiledConversion {
  let effectiveMode: ConversionMode = ConversionMode.COMPATIBLE
  let effectiveLimits: Limits | undefined
  let effectiveContinuation: ConversionPolicy['continuation']
  let effectiveUsage: ConversionPolicy['usage']
  const ruleMap = new Map<string, ConversionRule>()
  const origins = new Map<string, string>()
  const revisions = new Map<string, string>()

  for (const layer of layers) {
    if (layer.schemaVersion !== CONVERSION_POLICY_SCHEMA_VERSION) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        '/schemaVersion',
        `conversion schemaVersion must be ${CONVERSION_POLICY_SCHEMA_VERSION}`,
      )
    }
    if (layer.mode !== undefined) {
      effectiveMode = layer.mode
    }
    if (layer.limits !== undefined) {
      effectiveLimits = layer.limits
    }
    if (layer.continuation !== undefined) {
      effectiveContinuation = layer.continuation
    }
    if (layer.usage !== undefined) {
      effectiveUsage = layer.usage
    }
    const layerHash = hashRawValueBytes({ raw: JSON.stringify(layer) })
    const seenInLayer = new Set<string>()
    for (const rule of layer.rules) {
      if (seenInLayer.has(rule.id)) {
        throw createConversionError(
          IssueCode.INVALID_INPUT,
          '/rules',
          `duplicate conversion rule "${rule.id}"`,
        )
      }
      seenInLayer.add(rule.id)
      ruleMap.set(rule.id, rule)
      origins.set(rule.id, layer.id)
      revisions.set(rule.id, layerHash)
    }
  }

  const sortedRules = [...ruleMap.values()].sort((left, right) => {
    if (left.order !== right.order) {
      return left.order - right.order
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })

  const effectivePolicy: ConversionPolicy = {
    schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
    id: RESOLVED_POLICY_ID,
    name: RESOLVED_POLICY_NAME,
    mode: effectiveMode,
    limits: effectiveLimits,
    rules: sortedRules,
    continuation: effectiveContinuation,
    usage: effectiveUsage,
  }

  return compileConversion(effectivePolicy, ingress, upstream, origins, revisions)
}

interface CompiledRuleEntry {
  readonly rule: ConversionRule
  readonly controlSteps?: readonly CompiledControlStep[]
  readonly modelPolicy?: CompiledModelPolicy
  readonly compiler: DslCompiler
  readonly sourcePrelude?: ProtocolSourcePrelude
  readonly eventPrelude?: ProtocolEventPrelude
  readonly streamDisposition?: ProtocolStreamDisposition
  readonly controlDisposition?: ProtocolControlDisposition
  readonly auxiliaryDisposition?: ProtocolAuxiliaryDisposition
  readonly recoveryDisposition?: ProtocolRecoveryDisposition
  readonly requestProjection?: RequestProjectionOptions
}

/** Stateful event conversion session managing event preludes and buffered nodes. */
export class ConversionEventState {
  private readonly conversion: CompiledConversion
  private readonly route: ConversionContext
  private hasSeenStart = false
  private readonly bufferedNodes: JsonValue[] = []

  constructor(conversion: CompiledConversion, route: ConversionContext) {
    this.conversion = conversion
    this.route = route
  }

  /** Apply all enabled `event`-phase rules to one {@link CoreEvent}. */
  apply(event: CoreEvent, sink?: DiagnosticSink): CoreEvent[] {
    const result = this.conversion.applyEventWithState(event, this.route, this, sink)
    if (event.type === EventType.RESPONSE_STARTED) {
      this.hasSeenStart = true
    }
    return result
  }

  /** Report whether a response start event has already been observed. */
  getHasSeenStart(): boolean {
    return this.hasSeenStart
  }

  /** Mark that a response start event has been emitted. */
  markStarted(): void {
    this.hasSeenStart = true
  }

  /** Buffer an event payload for `buffer_node` rules. */
  buffer(value: JsonValue): void {
    this.bufferedNodes.push(value)
  }

  /** Return and clear buffered nodes on stream completion. */
  flushBuffered(): JsonValue[] {
    const flushedNodes = [...this.bufferedNodes]
    this.bufferedNodes.length = 0
    return flushedNodes
  }
}

/** Compiled, immutable `ConversionPolicy` v2 executor. */
export class CompiledConversion {
  readonly policy: ConversionPolicy
  readonly hash: string
  readonly mode: ConversionMode
  readonly limits: Limits
  readonly origins: ReadonlyMap<string, string>
  readonly ruleRevisions: ReadonlyMap<string, string>
  private readonly phases: ReadonlyMap<ConversionPhase, readonly CompiledRuleEntry[]>
  private readonly fastPaths: SameProtocolFastPaths

  constructor(
    policy: ConversionPolicy,
    hash: string,
    mode: ConversionMode,
    limits: Limits,
    origins: ReadonlyMap<string, string>,
    ruleRevisions: ReadonlyMap<string, string>,
    phases: ReadonlyMap<ConversionPhase, readonly CompiledRuleEntry[]>,
    fastPaths: SameProtocolFastPaths,
  ) {
    this.policy = policy
    this.hash = hash
    this.mode = mode
    this.limits = limits
    this.origins = origins
    this.ruleRevisions = ruleRevisions
    this.phases = phases
    this.fastPaths = fastPaths
  }

  /** Report whether any enabled rule targets `phase`. */
  hasPhase(phase: ConversionPhase): boolean {
    const rules = this.phases.get(phase)
    return rules !== undefined && rules.length > 0
  }

  /** Report which phases can skip conversion for same-protocol native replay. */
  sameProtocolFastPaths(): SameProtocolFastPaths {
    return this.fastPaths
  }

  /** Return a fresh execution handle sharing immutable compiled policy data. */
  forExecution(): CompiledConversion {
    return this
  }

  /** Apply all enabled `request`-phase rules to a {@link CoreRequest}. */
  applyRequest(request: CoreRequest, route: ConversionContext, sink?: DiagnosticSink): CoreRequest {
    return this.applyPhaseDocument(ConversionPhase.REQUEST, request, route, sink)
  }

  /** Apply all enabled `response`-phase rules to a {@link CoreResponse}. */
  applyResponse(
    response: CoreResponse,
    route: ConversionContext,
    sink?: DiagnosticSink,
  ): CoreResponse {
    return this.applyPhaseDocument(ConversionPhase.RESPONSE, response, route, sink)
  }

  private applyPhaseDocument<T extends CoreRequest | CoreResponse>(
    phase: typeof ConversionPhase.REQUEST | typeof ConversionPhase.RESPONSE,
    document: T,
    route: ConversionContext,
    sink?: DiagnosticSink,
  ): T {
    const entries = this.phases.get(phase)
    if (!entries || entries.length === 0) {
      return document
    }
    let current: T = structuredClone(document)
    for (const entry of entries) {
      const rule = entry.rule
      if (!rule.enabled) {
        continue
      }
      const value = encodeCoreDocumentToValue(current, phase)
      if (!matchesConversionRule(rule.match, route, value)) {
        continue
      }
      current = this.applySemanticRule(entry, current, phase, route, sink) as T
    }
    return current
  }

  /** Create a stateful `source_event` lookahead session. */
  createSourceEventState(): SourcePreludeState {
    const entries = this.phases.get(ConversionPhase.SOURCE_EVENT) ?? []
    const preludes = entries
      .filter((entry) => entry.rule.enabled && entry.sourcePrelude !== undefined)
      .map((entry) => ({
        id: entry.rule.id,
        spec: entry.sourcePrelude as ProtocolSourcePrelude,
      }))
    return new SourcePreludeState(this.mode, preludes, this.hash)
  }

  /** Create a stateful `event` conversion session. */
  createEventState(route: ConversionContext): ConversionEventState {
    return new ConversionEventState(this, route)
  }

  /** Transform a raw wire JSON document under `wire`-phase rules with provenance protection. */
  transformWire(input: JsonValue, route: ConversionContext, sink?: DiagnosticSink): JsonValue {
    const entries = this.phases.get(ConversionPhase.WIRE)
    if (!entries || entries.length === 0) {
      return input
    }
    let current = input
    for (const entry of entries) {
      const rule = entry.rule
      if (!rule.enabled || !matchesConversionRule(rule.match, route, current)) {
        continue
      }
      const before = current
      current = this.applyValueAction(
        entry,
        current,
        route,
        route.responseWire ? Direction.ENCODE_RESPONSE : Direction.ENCODE_REQUEST,
        ConversionPhase.WIRE,
        sink,
      )
      protectConversionProvenance(before, current)
    }
    return current
  }

  /** Internal helper executing event-phase rules for {@link ConversionEventState}. */
  applyEventWithState(
    event: CoreEvent,
    route: ConversionContext,
    state: ConversionEventState,
    sink?: DiagnosticSink,
  ): CoreEvent[] {
    const entries = this.phases.get(ConversionPhase.EVENT)
    if (!entries || entries.length === 0) {
      return [event]
    }
    let current: CoreEvent | undefined = structuredClone(event)
    const emitted: CoreEvent[] = []
    for (const entry of entries) {
      if (current === undefined) {
        break
      }
      const rule = entry.rule
      if (!rule.enabled) {
        continue
      }
      const value = encodeCoreEventToValue(current)
      if (!matchesConversionRule(rule.match, route, value)) {
        continue
      }
      if (rule.action === ConversionAction.CONTROL_EVENT && entry.controlDisposition) {
        const isOmitted = applyControlEventDisposition(entry.controlDisposition, current, {
          mode: this.mode,
          ruleId: rule.id,
          policyHash: this.hash,
          route,
          sink,
        })
        if (isOmitted) {
          current = undefined
        }
        continue
      }
      if (rule.action === ConversionAction.AUXILIARY_EVENT && entry.auxiliaryDisposition) {
        const isOmitted = applyAuxiliaryEventDisposition(entry.auxiliaryDisposition, current, {
          mode: this.mode,
          ruleId: rule.id,
          policyHash: this.hash,
          route,
          sink,
        })
        if (isOmitted) {
          current = undefined
        }
        continue
      }
      if (rule.action === ConversionAction.STREAM_DISPOSITION && entry.streamDisposition) {
        applyStreamDisposition(entry.streamDisposition, {
          mode: this.mode,
          ruleId: rule.id,
          policyHash: this.hash,
          route,
          sink,
        })
        continue
      }
      if (rule.action === ConversionAction.BUFFER_NODE) {
        state.buffer(value)
        current = undefined
        continue
      }
      if (rule.action === ConversionAction.EVENT_PRELUDE && entry.eventPrelude) {
        if (!state.getHasSeenStart() && current.type !== EventType.RESPONSE_STARTED) {
          state.markStarted()
          emitted.push({
            schemaVersion: current.schemaVersion,
            source: current.source,
            type: EventType.RESPONSE_STARTED,
            responseId: current.responseId,
          })
        }
        continue
      }
      current = this.applySemanticRule(
        entry,
        current,
        ConversionPhase.EVENT,
        route,
        sink,
      ) as CoreEvent
    }
    if (current !== undefined) {
      emitted.push(current)
    }
    return emitted
  }

  private applySemanticRule(
    entry: CompiledRuleEntry,
    document: CoreDocument,
    phase: ConversionPhase,
    route: ConversionContext,
    sink?: DiagnosticSink,
  ): CoreDocument {
    const rule = entry.rule
    if (rule.action === ConversionAction.CORE_CONTROLS && entry.controlSteps) {
      executeControlSteps(entry.controlSteps, document, {
        phase,
        mode: this.mode,
        ruleId: rule.id,
        policyHash: this.hash,
        policyRevision: this.ruleRevisions.get(rule.id),
        evidence: this.origins.get(rule.id),
        route,
        compiler: entry.compiler,
        limits: this.limits,
        sink,
      })
      return document
    }
    if (rule.action === ConversionAction.MODEL_CONTROLS && entry.modelPolicy) {
      applyModelPolicy(entry.modelPolicy, document as CoreRequest, {
        mode: this.mode,
        ruleId: rule.id,
        policyHash: this.hash,
        route,
        compiler: entry.compiler,
        limits: this.limits,
        sink,
      })
      return document
    }
    if (rule.action === ConversionAction.REQUEST_PROJECTION && entry.requestProjection) {
      applyRequestProjection(entry.requestProjection, document as CoreRequest, {
        mode: this.mode,
        ruleId: rule.id,
        policyHash: this.hash,
        route,
        sink,
      })
      return document
    }
    if (rule.action === ConversionAction.CONTINUATION_RECOVERY && entry.recoveryDisposition) {
      applyContinuationRecovery(entry.recoveryDisposition, document, phase, {
        mode: this.mode,
        ruleId: rule.id,
        policyHash: this.hash,
        route,
        sink,
      })
      return document
    }
    if (
      rule.action === ConversionAction.PROVIDER_SIGNATURE &&
      rule.value &&
      rule.match.targetFamily
    ) {
      applyProviderSignature(document as CoreRequest, rule.value, rule.match.targetFamily, route)
      return document
    }

    const before = encodeCoreDocumentToValue(document, phase)
    const after = this.applyValueAction(
      entry,
      before,
      route,
      resolveConversionDirection(phase),
      phase,
      sink,
    )
    if (before.raw === after.raw) {
      return document
    }
    protectConversionProvenance(before, after)
    return parseCoreDocumentFromValue(after, phase)
  }

  private applyValueAction(
    entry: CompiledRuleEntry,
    input: JsonValue,
    route: ConversionContext,
    direction: Direction,
    phase: ConversionPhase,
    sink?: DiagnosticSink,
  ): JsonValue {
    const rule = entry.rule
    const rulePath = rule.path ?? ROOT_JSON_POINTER
    const reason = rule.reason ?? `rule "${rule.id}" applied`
    switch (rule.action) {
      case ConversionAction.WARN:
      case ConversionAction.REJECT:
        reportConversionDisposition({
          isRejected:
            rule.action === ConversionAction.REJECT || this.mode === ConversionMode.STRICT,
          path: rulePath,
          reason,
          direction,
          phase,
          options: {
            mode: this.mode,
            ruleId: rule.id,
            policyHash: this.hash,
            policyRevision: this.ruleRevisions.get(rule.id),
            evidence: this.origins.get(rule.id),
            route,
            sink,
          },
        })
        return input
      case ConversionAction.SET:
        if (!rule.path || rule.value === undefined) {
          throw createConversionError(
            IssueCode.INVALID_INPUT,
            rulePath,
            'set rule requires path and value',
          )
        }
        return setValueAtPointer(input, rule.path, rule.value)
      case ConversionAction.REMOVE:
        if (!rule.path) {
          throw createConversionError(
            IssueCode.INVALID_INPUT,
            rulePath,
            'remove rule requires path',
          )
        }
        return deleteValueAtPointer(input, rule.path)
      case ConversionAction.TRANSFORM: {
        if (!rule.expression) {
          throw createConversionError(
            IssueCode.INVALID_INPUT,
            rulePath,
            'transform rule requires expression',
          )
        }
        const compiled = entry.compiler.compile(
          rule.expression,
          rulePath,
          undefined,
          INITIAL_TRANSFORM_DEPTH,
        )
        const program = lowerCompiledExprToVmProgram(compiled)
        const vm = new VmRuntime(program, { input, root: input, limits: this.limits })
        const nextValue = renderJsonOutput(vm.run())
        return rule.path ? setValueAtPointer(input, rule.path, nextValue) : nextValue
      }
      default:
        return input
    }
  }
}

/** Compile a single {@link ConversionPolicy} v2 document. */
export function compileConversion(
  policy: ConversionPolicy,
  _ingress?: ConversionPolicyProtocolSource,
  _upstream?: ConversionPolicyProtocolSource,
  origins: ReadonlyMap<string, string> = new Map(),
  ruleRevisions: ReadonlyMap<string, string> = new Map(),
): CompiledConversion {
  if (
    policy.schemaVersion !== CONVERSION_POLICY_SCHEMA_VERSION ||
    !DEFINITION_IDENTIFIER_PATTERN.test(policy.id)
  ) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/policy',
      'invalid conversion policy schema or id',
    )
  }
  const mode: ConversionMode = policy.mode ?? ConversionMode.COMPATIBLE
  if (mode !== ConversionMode.COMPATIBLE && mode !== ConversionMode.STRICT) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/mode',
      'conversion mode must be compatible or strict',
    )
  }
  const limits = policy.limits ?? DEFAULT_LIMITS
  if (policy.rules.length > limits.mutations) {
    throw createConversionError(
      IssueCode.LIMIT_EXCEEDED,
      '/rules',
      'conversion rule limit exceeded',
    )
  }
  const continuation = policy.continuation
  if (
    continuation !== undefined &&
    (continuation.retentionSeconds <= 0 ||
      continuation.retentionSeconds > MAX_CONTINUATION_RETENTION_SECONDS ||
      continuation.turnsPerSession <= 0 ||
      continuation.maxBytes <= 0 ||
      continuation.recordBytes <= 0 ||
      continuation.recordBytes > limits.bufferBytes)
  ) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/continuation',
      'invalid continuation retention or limits',
    )
  }

  const seenIds = new Set<string>()
  const ordersByPhase = new Map<string, string>()
  const phaseBuckets = new Map<ConversionPhase, CompiledRuleEntry[]>()
  for (const phase of ALL_CONVERSION_PHASES) {
    phaseBuckets.set(phase, [])
  }

  for (const rule of policy.rules) {
    if (seenIds.has(rule.id)) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        '/rules',
        `invalid or duplicate rule id "${rule.id}"`,
      )
    }
    seenIds.add(rule.id)
    validateConversionRule(rule)

    if (rule.enabled) {
      const orderKey = `${rule.phase}:${rule.order}`
      const conflicting = ordersByPhase.get(orderKey)
      if (conflicting !== undefined) {
        throw createConversionError(
          IssueCode.INVALID_INPUT,
          '/rules',
          `ambiguous conversion rule order ${orderKey}: "${conflicting}" and "${rule.id}"`,
        )
      }
      ordersByPhase.set(orderKey, rule.id)
    }

    const entry = compileRuleEntry(rule, limits)
    phaseBuckets.get(rule.phase)?.push(entry)
  }

  const policyHash = hashRawValueBytes({ raw: JSON.stringify(policy) })
  return new CompiledConversion(
    { ...policy, mode },
    policyHash,
    mode,
    limits,
    origins,
    ruleRevisions,
    phaseBuckets,
    { request: false, response: false, event: false },
  )
}

function compileRuleEntry(rule: ConversionRule, limits: Limits): CompiledRuleEntry {
  const compiler = new DslCompiler({ limits })
  if (rule.value === undefined) {
    return { rule, compiler }
  }
  switch (rule.action) {
    case ConversionAction.CORE_CONTROLS: {
      const parsed = JSON.parse(rule.value.raw) as CoreControlsOptions
      const refCompiler = new DslCompiler({
        limits,
        references: parsed.expressions as Readonly<Record<string, DslExpression>> | undefined,
      })
      const controlSteps = compileControlSteps(parsed.steps, {
        phase: rule.phase,
        compiler: refCompiler,
        allowFrameUsage: parsed.frameUsage,
      })
      return { rule, controlSteps, compiler: refCompiler }
    }
    case ConversionAction.MODEL_CONTROLS: {
      const parsed = JSON.parse(rule.value.raw) as { policy: ProtocolModelPolicy }
      return { rule, modelPolicy: compileModelPolicy(parsed.policy, compiler), compiler }
    }
    case ConversionAction.REQUEST_PROJECTION:
      return {
        rule,
        requestProjection: JSON.parse(rule.value.raw) as RequestProjectionOptions,
        compiler,
      }
    case ConversionAction.SOURCE_PRELUDE:
      return { rule, sourcePrelude: JSON.parse(rule.value.raw) as ProtocolSourcePrelude, compiler }
    case ConversionAction.EVENT_PRELUDE:
      return { rule, eventPrelude: JSON.parse(rule.value.raw) as ProtocolEventPrelude, compiler }
    case ConversionAction.STREAM_DISPOSITION:
      return {
        rule,
        streamDisposition: JSON.parse(rule.value.raw) as ProtocolStreamDisposition,
        compiler,
      }
    case ConversionAction.CONTROL_EVENT:
      return {
        rule,
        controlDisposition: JSON.parse(rule.value.raw) as ProtocolControlDisposition,
        compiler,
      }
    case ConversionAction.AUXILIARY_EVENT:
      return {
        rule,
        auxiliaryDisposition: JSON.parse(rule.value.raw) as ProtocolAuxiliaryDisposition,
        compiler,
      }
    case ConversionAction.CONTINUATION_RECOVERY:
      return {
        rule,
        recoveryDisposition: JSON.parse(rule.value.raw) as ProtocolRecoveryDisposition,
        compiler,
      }
    default:
      return { rule, compiler }
  }
}
