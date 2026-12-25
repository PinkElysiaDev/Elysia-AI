/**
 * Types for EAPI v5 `ProtocolPackage`, `ProtocolMapping`, `VerificationReport`,
 * and optional hash-pinned `NativeProtocolCodec` hooks matching Go
 * `package_compile.go`, `agent.go`, `token_count.go`, `verification.go`, and
 * `compiler.go`.
 */

import type {
  ConversionMatch,
  ConversionPhase,
  ProtocolAuxiliaryDisposition,
  ProtocolControlDisposition,
  ProtocolControlStep,
  ProtocolEventPrelude,
  ProtocolModelPolicy,
  ProtocolRecoveryDisposition,
  ProtocolSourcePrelude,
  ProtocolStreamDisposition,
} from '../conversion/index.ts'
import type {
  AgentPreferences,
  CapabilitySet,
  CoreEvent,
  CoreRequest,
  CoreResponse,
  Direction,
  Limits,
  ModelPage,
  ProtocolIssue,
  Scope,
  TokenCount,
} from '../core/index.ts'
import type { DslExpression } from '../dsl/index.ts'
import type { ProtocolSpec, RejectDiagnosticSpec, ValueSchema } from '../spec/index.ts'
import type { JsonObject, JsonValue } from '../value/index.ts'

/** Declared native snapshot preservation settings on `mapping.native`. */
export interface ProtocolNativePolicy {
  readonly preserve: boolean
  readonly arrayKeys?: Readonly<Record<string, string>>
}

/** Semantic effect declaration inside a direction mapping. */
export interface ProtocolSemanticEffect {
  readonly id: string
  readonly kind: string
  readonly path?: string
  readonly target?: string
  readonly reason?: string | DslExpression
  readonly when?: DslExpression
  readonly scope?: string
  readonly defaultValue?: JsonValue
  readonly diagnostic?: RejectDiagnosticSpec
  readonly layout?: JsonValue
  readonly valueMapping?: JsonValue
}

/** Stream state slot declaration inside an event direction mapping. */
export interface ProtocolStateSlotDeclaration {
  readonly schema: ValueSchema
  readonly initial?: unknown
  readonly update: DslExpression
}

/** Stream index declaration inside an event direction mapping. */
export interface ProtocolIndexDeclaration {
  readonly keyMode?: 'string' | 'integer'
  readonly policy?: 'last' | 'first' | 'reject'
  readonly schema: ValueSchema
  readonly retainSource?: boolean
}

/** Delivery/semantic range observer declaration on an encode_event direction. */
export interface ProtocolDeliveryRangeDeclaration {
  readonly id?: string
  readonly path?: string
  readonly mode?: string
  readonly when?: DslExpression
  readonly target?: DslExpression
  readonly range?: DslExpression
}

/** Mapping program for a single protocol direction. */
export interface ProtocolDirectionMapping {
  readonly document: string
  readonly finalDocument?: string
  readonly program: DslExpression
  readonly effects?: readonly ProtocolSemanticEffect[]
  readonly capabilities?: CapabilitySet
  readonly state?: Readonly<Record<string, ProtocolStateSlotDeclaration>>
  readonly indexes?: Readonly<Record<string, ProtocolIndexDeclaration>>
  readonly finalize?: DslExpression
  readonly observe?: DslExpression
  readonly failureObservation?: DslExpression
  readonly nativeReplay?: boolean
  readonly nativeWhen?: DslExpression
  readonly finalCheck?: DslExpression
  readonly eventBatch?: boolean
  readonly deferEvents?: boolean
  readonly frameBatch?: boolean
  readonly deliveryRanges?: readonly ProtocolDeliveryRangeDeclaration[]
  readonly semanticRanges?: readonly ProtocolDeliveryRangeDeclaration[]
}

/** Default conversion rule declaration inside `mapping.conversionDefaults`. */
export interface ProtocolConversionDefault {
  readonly use?: 'request_projection' | 'model_policy'
  readonly id: string
  readonly order: number
  readonly enabled: boolean
  readonly phase: ConversionPhase
  readonly match?: ConversionMatch
  readonly steps?: readonly ProtocolControlStep[]
  readonly auxiliary?: ProtocolAuxiliaryDisposition
  readonly control?: ProtocolControlDisposition
  readonly recovery?: ProtocolRecoveryDisposition
  readonly streamDisposition?: ProtocolStreamDisposition
  readonly prelude?: ProtocolEventPrelude
  readonly sourcePrelude?: ProtocolSourcePrelude
  readonly collection?: boolean
  readonly frameUsage?: boolean
}

/** Token counting operation mapping declaration. */
export interface ProtocolTokenCountMapping {
  readonly request: Readonly<Partial<Record<Direction, ProtocolDirectionMapping>>>
  readonly decodeResponse: DslExpression
  readonly encodeResponse: DslExpression
  readonly conversionDefaults?: readonly ProtocolConversionDefault[]
}

/** Operation-specific mapping declarations (`models`, `count_tokens`, async tasks). */
export interface ProtocolOperationMapping {
  readonly decodeModels?: DslExpression
  readonly encodeModels?: DslExpression
  readonly countTokens?: ProtocolTokenCountMapping
  readonly task?: Readonly<Record<string, DslExpression>>
}

/** Header-based semantic control extractor (`mapping.headerControls`). */
export interface ProtocolHeaderControls {
  readonly headers: readonly string[]
  readonly program: DslExpression
}

/** Semantic intent extracted from HTTP request headers. */
export interface RequestHeaderControls {
  readonly isInterleavedThinking: boolean
}

/** Continuation state extractor/encoder mapping (`mapping.continuation`). */
export interface ProtocolContinuationMapping {
  readonly extract?: DslExpression
  readonly encode_response?: DslExpression
  readonly encode_event?: DslExpression
}

/** Agent fixture asserting prepared parameters, client output, and wire round-trip. */
export interface AgentSample {
  readonly id: string
  readonly model?: string
  readonly preferences: AgentPreferences
  readonly expected: JsonValue
  readonly expectedClientOutput?: JsonValue
}

/** Agent parameter policy and verification evidence (`mapping.agent`). */
export interface ProtocolAgentMapping {
  readonly thinkingEfforts: readonly string[]
  readonly parameters: DslExpression
  readonly toolResults: 'json' | 'text'
  readonly clientOutput?: Readonly<Record<string, DslExpression>>
  readonly samples: readonly AgentSample[]
}

/** Offline verification fixture for a direction or token-count operation. */
export interface ProtocolSample {
  readonly id: string
  readonly direction: Direction
  readonly operation?: string
  readonly capabilities?: readonly string[]
  readonly input: JsonValue
  readonly expected?: JsonValue
  readonly expectedIssue?: string
  readonly context?: JsonObject
  readonly scope?: Scope
  readonly sequence?: boolean
}

/** Offline verification fixture for model discovery operations. */
export interface ModelSample {
  readonly id: string
  readonly operation: string
  readonly input: JsonValue
  readonly expected: JsonValue
  readonly expectedIssue?: string
  readonly direction?: Direction
}

/** Offline verification fixture for async task operations. */
export interface TaskSample {
  readonly id: string
  readonly operation: string
  readonly step?: string
  readonly input: JsonValue
  readonly expected?: JsonValue
  readonly expectedIssue?: string
}

/** Offline verification fixture for WebSocket session operations. */
export interface SessionSample {
  readonly id: string
  readonly operation: string
  readonly steps: readonly {
    readonly direction: Direction
    readonly input: JsonValue
    readonly expected: JsonValue
  }[]
}

/** Field observation hint declared in `mapping.fieldObservations`. */
export interface ProtocolFieldObservation {
  readonly path?: string
  readonly kind?: string
  readonly description?: string
  readonly when?: DslExpression
}

/** Scoped verification assertion declared in `mapping.verificationScopes`. */
export interface ProtocolVerificationScope {
  readonly id: string
  readonly direction: Direction
  readonly capabilities?: readonly string[]
  readonly transports?: readonly string[]
  readonly checks?: readonly JsonValue[]
}

/** Complete EAPI v5 `mapping.json` document. */
export interface ProtocolMapping {
  readonly coreVersion: number
  readonly dslVersion: number
  readonly limits?: Limits
  readonly native: ProtocolNativePolicy
  readonly capabilities: CapabilitySet
  readonly expressions?: Readonly<Record<string, JsonValue | DslExpression>>
  readonly directions: Readonly<Partial<Record<Direction, ProtocolDirectionMapping>>>
  readonly operations?: Readonly<Record<string, ProtocolOperationMapping>>
  readonly samples: readonly ProtocolSample[]
  readonly modelSamples?: readonly ModelSample[]
  readonly tokenCountSamples?: readonly ProtocolSample[]
  readonly taskSamples?: readonly TaskSample[]
  readonly sessionSamples?: readonly SessionSample[]
  readonly agent?: ProtocolAgentMapping
  readonly modelPolicy?: ProtocolModelPolicy
  readonly headerControls?: ProtocolHeaderControls
  readonly continuation?: ProtocolContinuationMapping
  readonly conversionDefaults?: readonly ProtocolConversionDefault[]
  readonly fieldObservations?: Readonly<Record<string, ProtocolFieldObservation>>
  readonly verificationScopes?: readonly ProtocolVerificationScope[]
}

/** Complete EAPI v5 `ProtocolPackage` document (`schemaVersion: 5`). */
export interface ProtocolPackage {
  readonly schemaVersion: 5
  readonly spec: ProtocolSpec
  readonly mapping: ProtocolMapping
}

/** Result of executing one offline verification sample. */
export interface VerificationCheck {
  readonly sampleId: string
  readonly direction: Direction
  readonly passed: boolean
  readonly capabilities?: readonly string[]
}

/** Complete offline verification report produced by `verifyCompiledPackage`. */
export interface VerificationReport {
  readonly definitionHash: string
  readonly compilerVersion: string
  readonly samplesHash: string
  readonly kind: 'offline'
  readonly verifiedAt: string
  readonly passed: boolean
  readonly covered: readonly string[]
  readonly checks: readonly VerificationCheck[]
  readonly issues: readonly ProtocolIssue[]
}

/** Runtime options passed to `CompiledProtocol` decode/encode/stream calls. */
export interface EvaluationOptions {
  readonly scope?: Scope
  readonly values?: JsonObject
  readonly interleavedThinking?: boolean
  readonly clientModel?: JsonValue
  readonly skipOutputValidation?: boolean
  /** Overrides the package's static `deferEvents` flag for live incremental stream decoding. */
  readonly deferEvents?: boolean
}

/** Optional hash-pinned native codec hook bypassing the bytecode VM. */
export interface NativeProtocolCodec {
  readonly packageHash: string
  decodeRequest?(wire: JsonValue, options?: EvaluationOptions): CoreRequest
  encodeRequest?(request: CoreRequest, options?: EvaluationOptions): JsonValue
  decodeResponse?(wire: JsonValue, options?: EvaluationOptions): CoreResponse
  encodeResponse?(response: CoreResponse, options?: EvaluationOptions): JsonValue
}

/** Active streaming decode/encode session bound to one direction. */
export interface CompiledStreamSession {
  readonly direction: Direction
  decodeFrame(frame: JsonValue): CoreEvent[]
  encodeFrame(event: CoreEvent): JsonValue[]
  finish(): { readonly events: CoreEvent[]; readonly frames: JsonValue[] }
  getStateSnapshot(): readonly JsonValue[]
}

/** Prepared Agent parameters and client output metadata. */
export interface AgentPreparation {
  readonly parameters: JsonObject
  readonly clientOutput: NonNullable<CoreRequest['clientOutput']>
}

/** Result returned by `ProtocolCompiler` compilation calls. */
export interface CompilationResult {
  readonly compiled?: import('./compiled-protocol.ts').CompiledProtocol
  readonly issues: readonly ProtocolIssue[]
}

/** Helper decoding a model page result. */
export type DecodedModelPage = ModelPage
/** Helper describing a token count result. */
export type DecodedTokenCount = TokenCount
