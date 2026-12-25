/**
 * Immutable compiled EAPI v5 protocol runtime (`CompiledProtocol`) implementing
 * all 8 directions, streaming session execution (`state`/`indexes`/`finalize`/
 * `observe`/`failureObservation`/`eventBatch`/`frameBatch`/`deferEvents`/
 * `nativeWhen`), `decodeModelPage`/`encodeModelPage`, `countTokens`,
 * `buildAgentRequest`/`buildAgentParameters`, `parseHeaderControls`, and
 * optional hash-pinned `NativeProtocolCodec` hooks.
 */

import type {
  ConversionPhase,
  ConversionPolicyProtocolSource,
  ConversionRule,
  ProtocolModelPolicy,
} from '../conversion/index.ts'
import {
  AGENT_IDENTITY,
  type AgentPreferences,
  areIdentitiesEqual,
  type CacheIntent,
  type CapabilitySet,
  type CoreEvent,
  type CoreRequest,
  type CoreResource,
  type CoreResponse,
  Direction,
  type DiscoveredModel,
  EMPTY_IDENTITY,
  encodeCoreEventToValue,
  encodeCoreRequestToValue,
  encodeCoreResponseToValue,
  type Identity,
  IssueCode,
  type Limits,
  type ModelPage,
  type Native,
  type ProtocolTarget,
  parseCoreEventFromValue,
  parseCoreRequestFromValue,
  parseCoreResponseFromValue,
  type TokenCount,
  validateReasoningIntent,
} from '../core/index.ts'
import {
  createStreamTransactionState,
  type DeliveredOutputStreamView,
  type DslIndexStore,
  EMPTY_NATIVE_LOCATION,
  type NativeCaptureState,
  type RuntimeMetadataView,
  VmRuntime,
} from '../dsl/index.ts'
import {
  type CompiledWireContract,
  type ProtocolOperationSpec,
  type ProtocolSpec,
  validateWireDocument,
  WireStreamValidator,
} from '../spec/index.ts'
import {
  ABSENT_VALUE,
  decodeBooleanValue,
  decodeInt64Value,
  decodeStringValue,
  encodeCanonicalObject,
  encodeIntegerValue,
  encodeStringValue,
  isAbsentOutputNode,
  isAbsentValue,
  isArrayValue,
  isNullValue,
  isObjectValue,
  type JsonObject,
  type JsonOutputNode,
  type JsonValue,
  NULL_VALUE,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
  renderJsonOutput,
} from '../value/index.ts'
import {
  type CompiledAgentBundle,
  type CompiledContinuationBundle,
  type CompiledDirection,
  type CompiledHeaderControls,
  type CompiledModelPrograms,
  type CompiledTokenCountBundle,
  isDecodeDirection,
  makePackageError,
  prepareAgentToolResults,
} from './compile-helpers.ts'
import { canReconcileNativeDocument, reconcileNativeWire } from './native-reconcile.ts'
import type {
  AgentPreparation,
  CompiledStreamSession,
  EvaluationOptions,
  NativeProtocolCodec,
  ProtocolPackage,
  RequestHeaderControls,
} from './types.ts'

const FAILED_STATUS_VALUE = encodeStringValue('failed')
const DEFAULT_EMISSION_OFFSET = 0
const JOB_CONTROL_OPERATION_KINDS: ReadonlySet<string> = new Set(['status', 'result', 'cancel'])
const STREAMING_TRANSPORTS: ReadonlySet<string> = new Set(['sse', 'ndjson'])
const WEBSOCKET_TRANSPORT = 'websocket'
const SESSION_OPERATION_KIND = 'session'
const GENERATE_OPERATION_KIND = 'generate'
const PATH_PARAM_OPEN_BRACE = '{'
const REQUEST_CONVERSION_PHASE: ConversionPhase = 'request'
const HEADER_TOKEN_SEPARATOR = ','
const ZERO_BIGINT = 0n

/** Immutable initialization payload constructed by `compileProtocolPackage`. */
export interface CompiledProtocolInit {
  readonly identity: Identity
  readonly hash: string
  readonly samplesHash: string
  readonly specName: string
  readonly limits: Limits
  readonly capabilities: CapabilitySet
  readonly isNativePreserveEnabled: boolean
  readonly spec: ProtocolSpec
  readonly pkg: ProtocolPackage
  readonly directions: ReadonlyMap<Direction, CompiledDirection>
  readonly wireContracts: ReadonlyMap<Direction, CompiledWireContract>
  readonly operations: Readonly<Record<string, ProtocolOperationSpec>>
  readonly modelPrograms: Readonly<Record<string, CompiledModelPrograms>>
  readonly tokenCounts: Readonly<Record<string, CompiledTokenCountBundle>>
  readonly headerControls: CompiledHeaderControls | undefined
  readonly agent: CompiledAgentBundle | undefined
  readonly modelPolicy: ProtocolModelPolicy | undefined
  readonly continuation: CompiledContinuationBundle | undefined
  readonly conversionDefaults: readonly ConversionRule[]
  readonly nativeCodec: NativeProtocolCodec | undefined
}

/** Immutable compiled protocol revision safe to share across concurrent requests. */
export class CompiledProtocol implements ConversionPolicyProtocolSource {
  private readonly init: CompiledProtocolInit

  constructor(init: CompiledProtocolInit) {
    this.init = init
  }

  /** Return semantic wire identity (`family`, `wireVersion`, `definitionId`, `revision`). */
  getIdentity(): Identity {
    return { ...this.init.identity }
  }

  /** Return the SHA-256 package revision hash. */
  getHash(): string {
    return this.init.hash
  }

  /** Return the SHA-256 offline verification samples digest. */
  getSamplesHash(): string {
    return this.init.samplesHash
  }

  /** Return the authored display name of the protocol specification. */
  getSpecName(): string {
    return this.init.specName
  }

  /** Return the immutable bounded resource limits. */
  getLimits(): Limits {
    return { ...this.init.limits }
  }

  /** Return whether `native.preserve` is enabled. */
  getNativePreserve(): boolean {
    return this.init.isNativePreserveEnabled
  }

  /** Return the original parsed `ProtocolPackage`. */
  getPackage(): ProtocolPackage {
    return this.init.pkg
  }

  /** Return the declared `ProtocolSpec`. */
  getSpec(): ProtocolSpec {
    return this.init.spec
  }

  /** Return whether this revision implements `direction`. */
  supports(direction: Direction): boolean {
    return this.init.directions.has(direction)
  }

  /** Return capabilities declared for a specific direction (or the whole package). */
  getCapabilities(direction?: Direction): CapabilitySet {
    if (direction === undefined) {
      return { ...this.init.capabilities }
    }
    const compiledDirection = this.init.directions.get(direction)
    return compiledDirection ? { ...compiledDirection.capabilities } : {}
  }

  /** Return all compiled operation specs. */
  getOperations(): Record<string, ProtocolOperationSpec> {
    return { ...this.init.operations }
  }

  /** Return a single compiled operation spec by name. */
  getOperation(name: string): ProtocolOperationSpec | undefined {
    return this.init.operations[name]
  }

  /** Report whether any operation path uses `{param}` templates. */
  hasPathParams(): boolean {
    return Object.values(this.init.operations).some((operation) =>
      operation.path.includes(PATH_PARAM_OPEN_BRACE),
    )
  }

  /** Report whether any operation handles async job control. */
  hasJobControlOperations(): boolean {
    return Object.values(this.init.operations).some((operation) =>
      JOB_CONTROL_OPERATION_KINDS.has(operation.kind),
    )
  }

  /** Report whether any operation handles WebSocket sessions. */
  hasSessionOperations(): boolean {
    return Object.values(this.init.operations).some(
      (operation) =>
        operation.kind === SESSION_OPERATION_KIND && operation.transport === WEBSOCKET_TRANSPORT,
    )
  }

  /** Return default request conversion rules owned by this protocol. */
  getDefaultRequestConversionRules(
    _ingress?: ConversionPolicyProtocolSource,
  ): readonly ConversionRule[] {
    return this.init.conversionDefaults.filter((rule) => rule.phase === REQUEST_CONVERSION_PHASE)
  }

  /** Return default conversion rules for `phase`. */
  getDefaultConversionRules(phase: ConversionPhase): readonly ConversionRule[] {
    return this.init.conversionDefaults.filter((rule) => rule.phase === phase)
  }

  /** Return the declared `modelPolicy`, if any. */
  getModelPolicy(): ProtocolModelPolicy | undefined {
    return this.init.modelPolicy
  }

  /** Return compiled `headerControls` if declared. */
  getHeaderControls(): CompiledHeaderControls | undefined {
    return this.init.headerControls
  }

  /** Return whether this revision declares a continuation carrier for `direction`. */
  hasContinuationCarrier(direction: Direction): boolean {
    if (!this.init.continuation) return false
    if (direction === Direction.ENCODE_RESPONSE) {
      return this.init.continuation.encodeResponseProgram !== undefined
    }
    if (direction === Direction.ENCODE_EVENT || direction === Direction.ENCODE_UPSTREAM_EVENT) {
      return this.init.continuation.encodeEventProgram !== undefined
    }
    return this.init.continuation.extractProgram !== undefined
  }

  /** Return whether this revision has an Agent parameter policy. */
  hasAgentPolicy(): boolean {
    return this.init.agent !== undefined
  }

  /** Return a clone with any hash-pinned `NativeProtocolCodec` stripped. */
  cloneWithoutNativeCodec(): CompiledProtocol {
    return new CompiledProtocol({ ...this.init, nativeCodec: undefined })
  }

  /** Decode a raw wire request JSON document into a {@link CoreRequest}. */
  decodeRequest(wire: JsonValue, options: EvaluationOptions = {}): CoreRequest {
    const compiledDirection = this.requireDirection(Direction.DECODE_REQUEST)
    if (!options.skipOutputValidation) {
      this.validateInputContract(
        compiledDirection.contract,
        wire,
        Direction.DECODE_REQUEST,
        options,
      )
    }
    if (this.init.nativeCodec?.decodeRequest) {
      return this.init.nativeCodec.decodeRequest(wire, options)
    }
    const output = this.runDirectionProgram(compiledDirection, wire, options)
    const request = parseCoreRequestFromValue(output)
    return stampRequestProvenance(request, this.getIdentity(), options.scope)
  }

  /** Encode a {@link CoreRequest} into a raw wire JSON document. */
  encodeRequest(request: CoreRequest, options: EvaluationOptions = {}): JsonValue {
    const compiledDirection = this.requireDirection(Direction.ENCODE_REQUEST)
    if (this.init.nativeCodec?.encodeRequest) {
      return this.init.nativeCodec.encodeRequest(request, options)
    }
    const input = encodeCoreRequestToValue(request)
    let output = this.runDirectionProgram(compiledDirection, input, options)
    output = this.reconcileRequestNative(request, output, options)
    if (!options.skipOutputValidation) {
      this.validateOutputContract(compiledDirection, output, options)
    }
    return output
  }

  /** Validate an encoded wire request against the direction's contract and optional finalDocument. */
  validateRequestOutput(wire: JsonValue, options: EvaluationOptions = {}): void {
    this.validateOutputContract(this.requireDirection(Direction.ENCODE_REQUEST), wire, options)
  }

  /** Decode a raw wire response JSON document into a {@link CoreResponse}. */
  decodeResponse(wire: JsonValue, options: EvaluationOptions = {}): CoreResponse {
    const compiledDirection = this.requireDirection(Direction.DECODE_RESPONSE)
    if (!options.skipOutputValidation) {
      this.validateInputContract(
        compiledDirection.contract,
        wire,
        Direction.DECODE_RESPONSE,
        options,
      )
    }
    if (this.init.nativeCodec?.decodeResponse) {
      return this.init.nativeCodec.decodeResponse(wire, options)
    }
    const output = this.runDirectionProgram(compiledDirection, wire, options)
    const response = parseCoreResponseFromValue(output)
    return stampResponseProvenance(response, this.getIdentity(), options.scope)
  }

  /** Decode a non-2xx HTTP failure body into a {@link CoreResponse} with an error payload. */
  decodeHttpFailure(
    statusCode: number,
    body: JsonValue,
    options: EvaluationOptions = {},
  ): CoreResponse {
    if (this.init.directions.has(Direction.DECODE_RESPONSE)) {
      try {
        return this.decodeResponse(body, { ...options, skipOutputValidation: true })
      } catch {
        // Fall through to structured HTTP failure response when body is not a generation envelope.
      }
    }
    const errorObject = isObjectValue(body)
      ? body
      : parseRawJsonValue(JSON.stringify({ message: body.raw, status: statusCode }))
    return {
      schemaVersion: this.init.pkg.mapping.coreVersion,
      source: this.getIdentity(),
      status: FAILED_STATUS_VALUE,
      content: [],
      error: errorObject,
    }
  }

  /** Encode a {@link CoreResponse} into a raw wire JSON document. */
  encodeResponse(response: CoreResponse, options: EvaluationOptions = {}): JsonValue {
    const compiledDirection = this.requireDirection(Direction.ENCODE_RESPONSE)
    if (this.init.nativeCodec?.encodeResponse) {
      return this.init.nativeCodec.encodeResponse(response, options)
    }
    const input = encodeCoreResponseToValue(response)
    let output = this.runDirectionProgram(compiledDirection, input, options)
    output = this.reconcileResponseNative(response, output, options)
    if (!options.skipOutputValidation) {
      this.validateOutputContract(compiledDirection, output, options)
    }
    return output
  }

  /** Validate an encoded wire response against the direction's contract and optional finalDocument. */
  validateResponseOutput(wire: JsonValue, options: EvaluationOptions = {}): void {
    this.validateOutputContract(this.requireDirection(Direction.ENCODE_RESPONSE), wire, options)
  }

  /** Create a stateful streaming decode/encode session for one event direction. */
  createStreamSession(
    direction: Direction,
    options: EvaluationOptions = {},
  ): CompiledStreamSession {
    const compiledDirection = this.requireDirection(direction)
    const stateSlots: JsonValue[] = compiledDirection.stateSlots.map((slot) => slot.initial)
    const streamIndexes: DslIndexStore[] = compiledDirection.indexes.map((indexSpec) => ({
      policy: indexSpec.policy,
      entries: new Map(),
      bytes: 0,
    }))
    const streamTransaction = createStreamTransactionState()
    const isDecoder = isDecodeDirection(direction)
    const protocolIdentity = this.getIdentity()
    const wireValidator =
      compiledDirection.contract.stream !== null
        ? new WireStreamValidator(compiledDirection.contract.stream, {
            direction,
            protocol: protocolIdentity,
            limits: this.init.limits,
          })
        : undefined
    const pendingEvents: CoreEvent[] = []
    const emittedFrames: JsonValue[] = []
    const limits = this.init.limits
    const encodedContext = encodeContextObject(options.values)

    const makeRuntimeMeta = (emissionOffset = DEFAULT_EMISSION_OFFSET): RuntimeMetadataView => ({
      model: options.scope?.model,
      isInterleavedThinking: options.interleavedThinking,
      emissionOffset,
      outputStream: createStreamOutputView(wireValidator, emittedFrames.length, emissionOffset),
    })

    const runSessionProgram = (
      program: CompiledDirection['program'],
      input: JsonValue,
      nativeCapture?: NativeCaptureState,
    ): JsonValue => {
      const vm = new VmRuntime(program, {
        input,
        root: input,
        context: encodedContext,
        stateSlots,
        streamIndexes,
        streamTransaction,
        nativeCapture,
        runtime: makeRuntimeMeta(),
        limits,
      })
      return renderOptionalOutput(vm.run())
    }

    const updateStateSlots = (input: JsonValue): void => {
      for (const slot of compiledDirection.stateSlots) {
        const nextValue = runSessionProgram(slot.updateProgram, input)
        if (!isAbsentValue(nextValue)) {
          stateSlots[slot.slot] = nextValue
        }
      }
    }

    const validateWireFrames = (frames: readonly JsonValue[]): void => {
      if (wireValidator === undefined || options.skipOutputValidation) return
      for (const frame of frames) {
        wireValidator.consumeFrame(frame, options.values)
      }
    }

    const shouldDeferEvents = options.deferEvents ?? compiledDirection.shouldDeferEvents

    return {
      direction,
      decodeFrame: (frame: JsonValue): CoreEvent[] => {
        if (!isDecoder) {
          throw makePackageError(
            IssueCode.INVALID_INPUT,
            '/',
            `direction "${direction}" is not a decoder`,
            direction,
            protocolIdentity,
          )
        }
        if (wireValidator !== undefined && !options.skipOutputValidation) {
          wireValidator.consumeFrame(frame, options.values)
        }
        const rawOutput = runSessionProgram(
          compiledDirection.program,
          frame,
          this.createNativeCaptureState(direction, options.scope),
        )
        updateStateSlots(frame)
        const decodedItems = extractStreamOutputItems(rawOutput, compiledDirection.isEventBatch)
        const decodedEvents = decodedItems.map((decodedItem) =>
          stampEventProvenance(
            parseCoreEventFromValue(decodedItem),
            protocolIdentity,
            options.scope,
          ),
        )
        if (shouldDeferEvents) {
          pendingEvents.push(...decodedEvents)
          return []
        }
        return decodedEvents
      },
      encodeFrame: (event: CoreEvent): JsonValue[] => {
        if (isDecoder) {
          throw makePackageError(
            IssueCode.INVALID_INPUT,
            '/',
            `direction "${direction}" is not an encoder`,
            direction,
            protocolIdentity,
          )
        }
        const input = encodeCoreEventToValue(event)
        const rawOutput = runSessionProgram(compiledDirection.program, input)
        updateStateSlots(input)
        const frames = extractStreamOutputItems(rawOutput, compiledDirection.isFrameBatch)
        validateWireFrames(frames)
        emittedFrames.push(...frames)
        return frames
      },
      finish: (): { readonly events: CoreEvent[]; readonly frames: JsonValue[] } => {
        const finalEvents = [...pendingEvents]
        pendingEvents.length = 0
        const finalFrames: JsonValue[] = []
        if (compiledDirection.finalizeProgram !== undefined) {
          const finalizedOutput = runSessionProgram(compiledDirection.finalizeProgram, NULL_VALUE)
          const finalizedItems = extractStreamOutputItems(
            finalizedOutput,
            isDecoder ? compiledDirection.isEventBatch : compiledDirection.isFrameBatch,
          )
          if (isDecoder) {
            for (const finalizedItem of finalizedItems) {
              finalEvents.push(parseCoreEventFromValue(finalizedItem))
            }
          } else {
            finalFrames.push(...finalizedItems)
            validateWireFrames(finalizedItems)
          }
        }
        if (wireValidator !== undefined && !options.skipOutputValidation) {
          wireValidator.finishStream()
        }
        return { events: finalEvents, frames: finalFrames }
      },
      getStateSnapshot: (): readonly JsonValue[] => [...stateSlots],
    }
  }

  /** Decode a provider model-discovery page into a {@link ModelPage}. */
  decodeModelPage(operation: string, wire: JsonValue): ModelPage {
    const bundle = this.init.modelPrograms[operation]
    if (!bundle?.decodeProgram) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        `/operations/${operation}`,
        'operation has no decodeModels program',
      )
    }
    if (bundle.providerContract) {
      validateWireDocument(bundle.providerContract, wire, {
        direction: Direction.DECODE_RESPONSE,
        limits: this.init.limits,
        protocol: this.getIdentity(),
      })
    }
    const vm = new VmRuntime(bundle.decodeProgram, {
      input: wire,
      root: wire,
      limits: this.init.limits,
    })
    const output = renderJsonOutput(vm.run())
    return parseModelPage(output)
  }

  /** Encode a {@link ModelPage} into the target client wire format. */
  encodeModelPage(operation: string, page: ModelPage): JsonValue {
    const bundle = this.init.modelPrograms[operation]
    if (!bundle?.encodeProgram) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        `/operations/${operation}`,
        'operation has no encodeModels program',
      )
    }
    const input = encodeModelPageToValue(page)
    const vm = new VmRuntime(bundle.encodeProgram, {
      input,
      root: input,
      limits: this.init.limits,
    })
    return renderJsonOutput(vm.run())
  }

  /** Return compiled request directions for a `count_tokens` operation. */
  getTokenCountRequestProtocol(
    operation: string,
  ): Readonly<Partial<Record<Direction, CompiledDirection>>> | undefined {
    return this.init.tokenCounts[operation]?.requestDirections
  }

  /** Decode a `count_tokens` wire request using its operation-scoped program. */
  decodeTokenCountRequest(
    operation: string,
    wire: JsonValue,
    options: EvaluationOptions = {},
  ): CoreRequest {
    const compiledDirection = this.requireTokenCountDirection(operation, Direction.DECODE_REQUEST)
    const output = this.runDirectionProgram(compiledDirection, wire, options)
    return stampRequestProvenance(
      parseCoreRequestFromValue(output),
      this.getIdentity(),
      options.scope,
    )
  }

  /** Encode a `count_tokens` request using its operation-scoped program. */
  encodeTokenCountRequest(
    operation: string,
    request: CoreRequest,
    options: EvaluationOptions = {},
  ): JsonValue {
    const compiledDirection = this.requireTokenCountDirection(operation, Direction.ENCODE_REQUEST)
    const input = encodeCoreRequestToValue(request)
    const output = this.runDirectionProgram(compiledDirection, input, options)
    if (!options.skipOutputValidation) {
      this.validateOutputContract(compiledDirection, output, options)
    }
    return output
  }

  /** Decode a provider `count_tokens` response into a {@link TokenCount}. */
  decodeTokenCount(operation: string, wire: JsonValue): TokenCount {
    const bundle = this.requireTokenCount(operation)
    validateWireDocument(bundle.responseContract, wire, {
      direction: Direction.DECODE_RESPONSE,
      limits: this.init.limits,
      protocol: this.getIdentity(),
    })
    const vm = new VmRuntime(bundle.decodeProgram, {
      input: wire,
      root: wire,
      limits: this.init.limits,
    })
    const output = renderJsonOutput(vm.run())
    const fields = readJsonObject(output)
    const rawCount = fields.inputTokens
    if (!rawCount) {
      throw makePackageError(
        IssueCode.INVALID_INPUT,
        '/tokenCount/inputTokens',
        'missing inputTokens',
      )
    }
    const inputTokens = decodeInt64Value(rawCount)
    assertNonNegativeTokenCount(inputTokens)
    return { inputTokens }
  }

  /** Encode a {@link TokenCount} into the target client response wire format. */
  encodeTokenCount(operation: string, result: TokenCount): JsonValue {
    const bundle = this.requireTokenCount(operation)
    assertNonNegativeTokenCount(result.inputTokens)
    const input = parseRawJsonValue(`{"inputTokens":${result.inputTokens.toString()}}`)
    const vm = new VmRuntime(bundle.encodeProgram, {
      input,
      root: input,
      limits: this.init.limits,
    })
    return renderJsonOutput(vm.run())
  }

  /** Parse declared request header tokens into {@link RequestHeaderControls}. */
  parseHeaderControls(
    getHeader: (lowercaseName: string) => string | undefined,
  ): RequestHeaderControls {
    const controls = this.init.headerControls
    if (!controls) {
      return { isInterleavedThinking: false }
    }
    const inputParts: string[] = []
    for (const headerName of controls.headers) {
      const rawHeader = getHeader(headerName) ?? ''
      const tokens = rawHeader
        .split(HEADER_TOKEN_SEPARATOR)
        .map((token) => token.trim())
        .filter((token) => token.length > 0)
      inputParts.push(`${JSON.stringify(headerName)}:${JSON.stringify(tokens)}`)
    }
    const input = parseRawJsonValue(`{${inputParts.join(',')}}`)
    const vm = new VmRuntime(controls.program, {
      input,
      root: input,
      limits: this.init.limits,
    })
    const output = renderJsonOutput(vm.run())
    if (!isObjectValue(output)) {
      return { isInterleavedThinking: false }
    }
    const fields = readJsonObject(output)
    const interleaved = fields.interleavedThinking
    return {
      isInterleavedThinking:
        interleaved !== undefined && !isAbsentValue(interleaved) && decodeBooleanValue(interleaved),
    }
  }

  /** Execute the verified Agent parameter policy without referencing a preset name. */
  buildAgentParameters(preferences: AgentPreferences): JsonObject {
    const { agent, encodedPreferences } = this.validateAgentPreferences(preferences)
    return this.executeAgentParametersProgram(agent, encodedPreferences)
  }

  /** Prepare both Agent parameters and client output metadata for verification or execution. */
  prepareAgentSettings(
    preferences: AgentPreferences,
    current?: CoreRequest['clientOutput'],
  ): AgentPreparation {
    const { agent, encodedPreferences } = this.validateAgentPreferences(preferences)
    const parameters = this.executeAgentParametersProgram(agent, encodedPreferences)
    const output: Record<string, unknown> = current
      ? { ...(current as unknown as Record<string, unknown>) }
      : {}
    for (const entry of agent.clientOutputPrograms) {
      const vm = new VmRuntime(entry.program, {
        input: encodedPreferences,
        root: encodedPreferences,
        limits: this.init.limits,
      })
      const renderedOutput = renderJsonOutput(vm.run())
      if (!isAbsentValue(renderedOutput)) {
        output[entry.field] = JSON.parse(renderedOutput.raw) as unknown
      }
    }
    if (preferences.stream) {
      output.collectUsage = true
    } else {
      delete output.collectUsage
    }
    return {
      parameters,
      clientOutput: output as NonNullable<CoreRequest['clientOutput']>,
    }
  }

  /** Prepare a locally authored Agent {@link CoreRequest} preserving provider node snapshots. */
  buildAgentRequest(request: CoreRequest, preferences: AgentPreferences): CoreRequest {
    if (!areIdentitiesEqual(request.source, AGENT_IDENTITY)) {
      throw makePackageError(
        IssueCode.INVALID_INPUT,
        '/source',
        'Agent request requires the local author identity',
      )
    }
    const agent = this.init.agent
    if (!agent) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        '/agent',
        'protocol has no verified native Agent parameter policy',
      )
    }
    const prepared = this.prepareAgentSettings(preferences, request.clientOutput)
    const nextParameters: JsonObject = { ...prepared.parameters }
    let nextReasoning = request.reasoning
    const rawReasoning = nextParameters.reasoning
    if (rawReasoning !== undefined) {
      nextReasoning = JSON.parse(rawReasoning.raw) as CoreRequest['reasoning']
      delete nextParameters.reasoning
      if (nextReasoning !== undefined) {
        validateReasoningIntent(nextReasoning)
      }
    }
    const nextContent = prepareAgentToolResults(request.content, request.source, agent.toolResults)
    return {
      ...request,
      parameters: nextParameters,
      reasoning: nextReasoning,
      clientOutput: prepared.clientOutput,
      content: nextContent,
    }
  }

  private executeAgentParametersProgram(
    agent: CompiledAgentBundle,
    encodedPreferences: JsonValue,
  ): JsonObject {
    const vm = new VmRuntime(agent.parametersProgram, {
      input: encodedPreferences,
      root: encodedPreferences,
      limits: this.init.limits,
    })
    return readJsonObject(renderJsonOutput(vm.run()))
  }

  private validateAgentPreferences(preferences: AgentPreferences): {
    readonly agent: CompiledAgentBundle
    readonly encodedPreferences: JsonValue
  } {
    const agent = this.init.agent
    if (!agent) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        '/agent',
        'protocol has no verified native Agent parameter policy',
      )
    }
    if (preferences.maxOutputTokens <= 0) {
      throw makePackageError(
        IssueCode.INVALID_INPUT,
        '/agent/maxOutputTokens',
        'Agent requires a positive output budget',
      )
    }
    if (
      preferences.thinkingEnabled === true &&
      !agent.thinkingEfforts.includes(preferences.thinkingEffort)
    ) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        '/agent/thinkingEffort',
        'protocol does not declare the selected Agent thinking effort',
      )
    }
    const hasTransport = Object.values(this.init.operations).some((operation) => {
      const isStream = STREAMING_TRANSPORTS.has(operation.transport)
      return (
        operation.kind === GENERATE_OPERATION_KIND &&
        operation.transport !== WEBSOCKET_TRANSPORT &&
        isStream === preferences.stream
      )
    })
    if (!hasTransport) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        '/agent/stream',
        'protocol does not declare the selected Agent generation transport',
      )
    }
    return { agent, encodedPreferences: parseRawJsonValue(JSON.stringify(preferences)) }
  }

  private requireTokenCountDirection(operation: string, direction: Direction): CompiledDirection {
    const bundle = this.requireTokenCount(operation)
    const compiledDirection = bundle.requestDirections[direction]
    if (!compiledDirection) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        `/operations/${operation}/countTokens/request/${direction}`,
        `missing ${direction}`,
      )
    }
    return compiledDirection
  }

  private requireDirection(direction: Direction): CompiledDirection {
    const compiledDirection = this.init.directions.get(direction)
    if (!compiledDirection) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        `/mapping/directions/${direction}`,
        `direction "${direction}" is not implemented`,
        direction,
      )
    }
    return compiledDirection
  }

  private requireTokenCount(operation: string): CompiledTokenCountBundle {
    const bundle = this.init.tokenCounts[operation]
    if (!bundle) {
      throw makePackageError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        `/operations/${operation}`,
        'operation has no declared token counter',
      )
    }
    return bundle
  }

  private createNativeCaptureState(
    direction: Direction,
    scope: EvaluationOptions['scope'],
  ): NativeCaptureState | undefined {
    if (!isDecodeDirection(direction)) {
      return undefined
    }
    return {
      source: {
        protocol: this.getIdentity(),
        direction,
        path: '',
        scope,
      },
      input: { path: '', isWire: true },
      item: EMPTY_NATIVE_LOCATION,
      bindings: [],
      hasInputScope: true,
      isNativeDisabled: !this.init.isNativePreserveEnabled,
    }
  }

  private runDirectionProgram(
    compiledDirection: CompiledDirection,
    input: JsonValue,
    options: EvaluationOptions,
  ): JsonValue {
    const runtime: RuntimeMetadataView = {
      model: options.scope?.model,
      isInterleavedThinking: options.interleavedThinking,
    }
    const vm = new VmRuntime(compiledDirection.program, {
      input,
      root: input,
      context: encodeContextObject(options.values),
      nativeCapture: this.createNativeCaptureState(compiledDirection.direction, options.scope),
      runtime,
      limits: this.init.limits,
    })
    return renderJsonOutput(vm.run())
  }

  private reconcileRequestNative(
    request: CoreRequest,
    after: JsonValue,
    options: EvaluationOptions,
  ): JsonValue {
    const baselineOptions: EvaluationOptions = request.native?.requestContext
      ? {
          scope: request.native.requestContext.scope,
          values: request.native.requestContext.values,
          interleavedThinking: request.native.requestContext.interleavedThinking,
          skipOutputValidation: true,
        }
      : { ...options, skipOutputValidation: true }
    return this.reconcileDocumentNative({
      native: request.native,
      after,
      options,
      baselineOptions,
      decodeDirection: Direction.DECODE_REQUEST,
      encodeDirection: Direction.ENCODE_REQUEST,
      reencodeBaseline: (decodedOutput, scope) =>
        encodeCoreRequestToValue(
          stampRequestProvenance(
            parseCoreRequestFromValue(decodedOutput),
            this.getIdentity(),
            scope,
          ),
        ),
    })
  }

  private reconcileResponseNative(
    response: CoreResponse,
    after: JsonValue,
    options: EvaluationOptions,
  ): JsonValue {
    const baselineOptions: EvaluationOptions = {
      scope: options.scope,
      values: options.values,
      interleavedThinking: options.interleavedThinking,
      skipOutputValidation: true,
    }
    return this.reconcileDocumentNative({
      native: response.native,
      after,
      options,
      baselineOptions,
      decodeDirection: Direction.DECODE_RESPONSE,
      encodeDirection: Direction.ENCODE_RESPONSE,
      reencodeBaseline: (decodedOutput, scope) =>
        encodeCoreResponseToValue(
          stampResponseProvenance(
            parseCoreResponseFromValue(decodedOutput),
            this.getIdentity(),
            scope,
          ),
        ),
    })
  }

  private reconcileDocumentNative(params: {
    readonly native: Native | undefined
    readonly after: JsonValue
    readonly options: EvaluationOptions
    readonly baselineOptions: EvaluationOptions
    readonly decodeDirection: Direction
    readonly encodeDirection: Direction
    readonly reencodeBaseline: (
      decodedOutput: JsonValue,
      scope: EvaluationOptions['scope'],
    ) => JsonValue
  }): JsonValue {
    const target = this.buildProtocolTarget(params.encodeDirection, params.options.scope)
    if (!canReconcileNativeDocument(this.init.isNativePreserveEnabled, params.native, target)) {
      return params.after
    }
    const decodeDirection = this.init.directions.get(params.decodeDirection)
    const encodeDirection = this.init.directions.get(params.encodeDirection)
    if (!decodeDirection || !encodeDirection) {
      return params.after
    }
    const decodedOutput = this.runDirectionProgram(
      decodeDirection,
      params.native.value,
      params.baselineOptions,
    )
    const baselineInput = params.reencodeBaseline(decodedOutput, params.baselineOptions.scope)
    const before = this.runDirectionProgram(encodeDirection, baselineInput, params.baselineOptions)
    return reconcileNativeWire(
      params.native.value,
      before,
      params.after,
      this.init.limits,
      this.init.pkg.mapping.native.arrayKeys,
    )
  }

  private buildProtocolTarget(
    direction: Direction,
    scope: EvaluationOptions['scope'],
  ): ProtocolTarget {
    return {
      protocol: this.getIdentity(),
      direction,
      capabilities: this.getCapabilities(direction),
      scope: scope ?? {},
    }
  }

  private validateInputContract(
    contract: CompiledWireContract,
    wire: JsonValue,
    direction: Direction,
    options: EvaluationOptions,
  ): void {
    validateWireDocument(contract, wire, {
      direction,
      limits: this.init.limits,
      protocol: this.getIdentity(),
      context: options.values,
    })
  }

  private validateOutputContract(
    compiledDirection: CompiledDirection,
    wire: JsonValue,
    options: EvaluationOptions,
  ): void {
    const validationOptions = {
      direction: compiledDirection.direction,
      limits: this.init.limits,
      protocol: this.getIdentity(),
      context: options.values,
    }
    validateWireDocument(compiledDirection.contract, wire, validationOptions)
    if (compiledDirection.finalContract !== undefined) {
      validateWireDocument(compiledDirection.finalContract, wire, validationOptions)
    }
  }
}

function assertNonNegativeTokenCount(inputTokens: bigint): void {
  if (inputTokens < ZERO_BIGINT) {
    throw makePackageError(
      IssueCode.INVALID_INPUT,
      '/tokenCount/inputTokens',
      'token count must be nonnegative',
    )
  }
}

function createStreamOutputView(
  wireValidator: WireStreamValidator | undefined,
  frameCount: number,
  emissionOffset: number,
): DeliveredOutputStreamView | undefined {
  if (wireValidator === undefined) {
    return undefined
  }
  const lastSequence = wireValidator.lastSequence
  return {
    hasRejectedFrame: wireValidator.hasRejectedFrame,
    frameNumber: frameCount,
    deliveredFrameNumber: frameCount,
    responseId: wireValidator.responseId || undefined,
    sequence: lastSequence !== null ? Number(lastSequence) : undefined,
    isStarted: wireValidator.hasStarted,
    isTerminal: wireValidator.isTerminal,
    emissionOffset,
    lookup: () => undefined,
  }
}

function extractStreamOutputItems(raw: JsonValue, isBatch: boolean): JsonValue[] {
  if (isAbsentValue(raw) || isNullValue(raw)) {
    return []
  }
  if (isBatch && isArrayValue(raw)) {
    return readJsonArray(raw).filter((item) => !isAbsentValue(item) && !isNullValue(item))
  }
  return [raw]
}

function stampScopeOnResource(
  resource: { scope: NonNullable<EvaluationOptions['scope']> },
  scope: EvaluationOptions['scope'],
): void {
  if (!scope) return
  if (!resource.scope.provider && scope.provider) resource.scope.provider = scope.provider
  if (!resource.scope.account && scope.account) resource.scope.account = scope.account
  if (!resource.scope.model && scope.model) resource.scope.model = scope.model
  if (!resource.scope.session && scope.session) resource.scope.session = scope.session
}

function stampResourcesScope(
  resources: readonly CoreResource[] | undefined,
  scope: EvaluationOptions['scope'],
): void {
  if (!resources) return
  for (const resource of resources) {
    stampScopeOnResource(resource, scope)
  }
}

function stampCacheIntentsScope(
  intents: readonly CacheIntent[] | undefined,
  scope: EvaluationOptions['scope'],
): void {
  if (!intents) return
  for (const intent of intents) {
    if (intent.resource) {
      stampScopeOnResource(intent.resource, scope)
    }
  }
}

function stampNodesProvenance(
  nodes: CoreRequest['content'] | undefined,
  scope: EvaluationOptions['scope'],
): void {
  if (!nodes || !scope) return
  for (const node of nodes) {
    stampResourcesScope(node.resources, scope)
    stampCacheIntentsScope(node.cache, scope)
    stampNodesProvenance(node.children, scope)
    stampNodesProvenance(node.reasoningContent, scope)
  }
}

function stampRequestProvenance(
  request: CoreRequest,
  identity: Identity,
  scope: EvaluationOptions['scope'],
): CoreRequest {
  if (areIdentitiesEqual(request.source, EMPTY_IDENTITY)) {
    request.source = identity
  }
  if (scope) {
    stampResourcesScope(request.resources, scope)
    stampCacheIntentsScope(request.cache, scope)
    if (request.tools) {
      for (const tool of request.tools) {
        stampCacheIntentsScope(tool.cache, scope)
      }
    }
    stampNodesProvenance(request.content, scope)
  }
  return request
}

function stampResponseProvenance(
  response: CoreResponse,
  identity: Identity,
  scope: EvaluationOptions['scope'],
): CoreResponse {
  if (areIdentitiesEqual(response.source, EMPTY_IDENTITY)) {
    response.source = identity
  }
  stampNodesProvenance(response.content, scope)
  return response
}

function stampEventProvenance(
  event: CoreEvent,
  identity: Identity,
  scope: EvaluationOptions['scope'],
): CoreEvent {
  if (areIdentitiesEqual(event.source, EMPTY_IDENTITY)) {
    event.source = identity
  }
  if (event.item) {
    stampNodesProvenance([event.item], scope)
  }
  if (event.response) {
    stampResponseProvenance(event.response, identity, scope)
  }
  if (event.request) {
    stampRequestProvenance(event.request, identity, scope)
  }
  return event
}

function renderOptionalOutput(node: JsonOutputNode): JsonValue {
  return isAbsentOutputNode(node) ? ABSENT_VALUE : renderJsonOutput(node)
}

function encodeContextObject(values: JsonObject | undefined): JsonValue | undefined {
  if (!values || Object.keys(values).length === 0) {
    return undefined
  }
  return encodeCanonicalObject(values)
}

function parseModelPage(value: JsonValue): ModelPage {
  const fields = readJsonObject(value)
  const models: DiscoveredModel[] = []
  if (fields.models && isArrayValue(fields.models)) {
    for (const item of readJsonArray(fields.models)) {
      const entry = readJsonObject(item)
      const model: DiscoveredModel = {
        id: isPresentModelValue(entry.id) ? decodeStringValue(entry.id) : '',
      }
      if (isPresentModelValue(entry.name)) {
        model.name = decodeStringValue(entry.name)
      }
      if (isPresentModelValue(entry.maxTokens)) {
        model.maxTokens = Number(decodeInt64Value(entry.maxTokens))
      }
      models.push(model)
    }
  }
  const page: ModelPage = { models }
  if (isPresentModelValue(fields.next)) {
    page.next = decodeStringValue(fields.next)
  }
  if (isPresentModelValue(fields.hasMore) && decodeBooleanValue(fields.hasMore)) {
    page.hasMore = true
  }
  return page
}

function isPresentModelValue(value: JsonValue | undefined): value is JsonValue {
  return value !== undefined && !isAbsentValue(value) && !isNullValue(value)
}

function encodeModelPageToValue(page: ModelPage): JsonValue {
  const modelParts = page.models.map((model) => {
    const props: string[] = [`"id":${encodeStringValue(model.id).raw}`]
    if (model.name !== undefined) {
      props.push(`"name":${encodeStringValue(model.name).raw}`)
    }
    if (model.maxTokens !== undefined) {
      props.push(`"maxTokens":${encodeIntegerValue(BigInt(model.maxTokens)).raw}`)
    }
    return `{${props.join(',')}}`
  })
  const parts: string[] = [`"models":[${modelParts.join(',')}]`]
  if (page.next !== undefined) {
    parts.push(`"next":${encodeStringValue(page.next).raw}`)
  }
  if (page.hasMore !== undefined) {
    parts.push(`"hasMore":${page.hasMore ? 'true' : 'false'}`)
  }
  return parseRawJsonValue(`{${parts.join(',')}}`)
}
