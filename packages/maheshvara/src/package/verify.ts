/**
 * Offline verification engine (`verifyCompiledPackage`) matching Go
 * `verification.go`, `agent.go`, and `token_count.go` with zero network I/O.
 */

import {
  COMPILER_VERSION,
  type CoreEvent,
  type CoreRequest,
  type CoreResponse,
  Direction,
  encodeCoreEventToValue,
  encodeCoreRequestToValue,
  encodeCoreResponseToValue,
  IssueCode,
  isEventDirection,
  NodeKind,
  ProtocolError,
  type ProtocolIssue,
  parseCoreEventFromValue,
  parseCoreRequestFromValue,
  parseCoreResponseFromValue,
  ReasoningForm,
  Severity,
  type TokenCount,
} from '../core/index.ts'
import {
  areValuesSemanticallyEqual,
  decodeStringValue,
  encodeCanonicalObject,
  encodeStringValue,
  isArrayValue,
  isObjectValue,
  isStringValue,
  type JsonObject,
  type JsonValue,
  NULL_VALUE,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
} from '../value/index.ts'
import { isDecodeDirection, makePackageError } from './compile-helpers.ts'
import type { CompiledProtocol } from './compiled-protocol.ts'
import type { ModelSample, ProtocolSample, VerificationCheck, VerificationReport } from './types.ts'

const VERIFY_STAGE = 'verify'
const OFFLINE_VERIFICATION_KIND = 'offline'
const URL_REFERENCES_MEANING = 'url-references'
const AGENT_SAMPLES_PATH = '/mapping/agent/samples'
const EMPTY_ARRAY_VALUE = parseRawJsonValue('[]')
const SUMMARY_REASONING_VALUE = encodeStringValue(ReasoningForm.SUMMARY)
const STREAMING_TRANSPORTS: ReadonlySet<string> = new Set(['sse', 'ndjson'])

/** Execute all offline samples declared inside `compiled`'s package with zero network I/O. */
export function verifyCompiledPackage(compiled: CompiledProtocol): VerificationReport {
  const protocolPackage = compiled.getPackage()
  const checks: VerificationCheck[] = []
  const issues: ProtocolIssue[] = []
  const coveredSet = new Set<string>()

  verifyDirectionSamples(compiled, protocolPackage.mapping.samples, checks, issues, coveredSet)
  verifyModelSamples(compiled, protocolPackage.mapping.modelSamples ?? [], checks, issues)
  verifyTokenCountSamples(compiled, protocolPackage.mapping.tokenCountSamples ?? [], checks, issues)
  verifyAgentSamples(compiled, checks, issues)

  const hasErrors = issues.some((issue) => issue.severity === Severity.ERROR)
  return {
    definitionHash: compiled.getHash(),
    compilerVersion: COMPILER_VERSION,
    samplesHash: compiled.getSamplesHash(),
    kind: OFFLINE_VERIFICATION_KIND,
    verifiedAt: new Date().toISOString(),
    passed: !hasErrors,
    covered: [...coveredSet].sort(),
    checks,
    issues,
  }
}

function recordSampleExecutionError(params: {
  readonly compiled: CompiledProtocol
  readonly direction: Direction
  readonly path: string
  readonly sampleId: string
  readonly expectedIssue: string | undefined
  readonly error: unknown
  readonly checks: VerificationCheck[]
  readonly issues: ProtocolIssue[]
}): void {
  const { compiled, direction, path, sampleId, expectedIssue, error, checks, issues } = params
  if (expectedIssue) {
    const isMatched = hasExpectedIssueCode(error, expectedIssue)
    checks.push({ sampleId, direction, passed: isMatched })
    if (!isMatched) {
      const reason = error instanceof Error ? error.message : String(error)
      issues.push(
        makeVerificationIssue(
          compiled,
          direction,
          path,
          IssueCode.VERIFICATION_MISMATCH,
          `expected issue "${expectedIssue}" but got: ${reason}`,
          sampleId,
        ),
      )
    }
    return
  }
  checks.push({ sampleId, direction, passed: false })
  issues.push(...toVerificationIssues(compiled, direction, path, sampleId, error))
}

function verifyDirectionSamples(
  compiled: CompiledProtocol,
  samples: readonly ProtocolSample[],
  checks: VerificationCheck[],
  issues: ProtocolIssue[],
  coveredSet: Set<string>,
): void {
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]
    if (!sample) continue
    const path = `/mapping/samples/${index}`
    try {
      const actual = executeDirectionSample(compiled, sample)
      if (sample.expectedIssue) {
        checks.push({ sampleId: sample.id, direction: sample.direction, passed: false })
        issues.push(
          makeVerificationIssue(
            compiled,
            sample.direction,
            path,
            IssueCode.VERIFICATION_MISMATCH,
            `sample did not produce expected diagnostic "${sample.expectedIssue}"`,
            sample.id,
          ),
        )
        continue
      }
      if (sample.expected === undefined) {
        checks.push({ sampleId: sample.id, direction: sample.direction, passed: false })
        issues.push(
          makeVerificationIssue(
            compiled,
            sample.direction,
            `${path}/expected`,
            IssueCode.INVALID_INPUT,
            'positive sample requires expected output',
            sample.id,
          ),
        )
        continue
      }
      const normalizedExpected = normalizeComparableSemantic(sample.direction, sample.expected)
      if (!areValuesSemanticallyEqual(actual, normalizedExpected)) {
        const diffPath = findDifferencePath(normalizedExpected, actual)
        checks.push({ sampleId: sample.id, direction: sample.direction, passed: false })
        issues.push(
          makeVerificationIssue(
            compiled,
            sample.direction,
            `${path}/expected${diffPath}`,
            IssueCode.VERIFICATION_MISMATCH,
            `actual output differs from expected fixture at ${diffPath || '/'}`,
            sample.id,
          ),
        )
        continue
      }
      for (const capability of sample.capabilities ?? []) {
        coveredSet.add(capability)
      }
      checks.push({
        sampleId: sample.id,
        direction: sample.direction,
        passed: true,
        capabilities: sample.capabilities,
      })
    } catch (error) {
      recordSampleExecutionError({
        compiled,
        direction: sample.direction,
        path,
        sampleId: sample.id,
        expectedIssue: sample.expectedIssue,
        error,
        checks,
        issues,
      })
    }
  }
}

function executeDirectionSample(compiled: CompiledProtocol, sample: ProtocolSample): JsonValue {
  const options = {
    scope: sample.scope,
    values: sample.context,
    interleavedThinking: false,
  }
  if (isEventDirection(sample.direction)) {
    return executeEventSample(compiled, sample, options)
  }
  switch (sample.direction) {
    case Direction.DECODE_REQUEST: {
      const request: CoreRequest = compiled.decodeRequest(sample.input, options)
      return normalizeComparableSemantic(sample.direction, encodeCoreRequestToValue(request))
    }
    case Direction.ENCODE_REQUEST: {
      const request = parseCoreRequestFromValue(sample.input)
      return compiled.encodeRequest(request, options)
    }
    case Direction.DECODE_RESPONSE: {
      const response: CoreResponse = compiled.decodeResponse(sample.input, options)
      return normalizeComparableSemantic(sample.direction, encodeCoreResponseToValue(response))
    }
    case Direction.ENCODE_RESPONSE: {
      const response = parseCoreResponseFromValue(sample.input)
      return compiled.encodeResponse(response, options)
    }
    default:
      throw makePackageError(
        IssueCode.INVALID_INPUT,
        '/',
        `unsupported sample direction "${sample.direction}"`,
        sample.direction,
      )
  }
}

function executeEventSample(
  compiled: CompiledProtocol,
  sample: ProtocolSample,
  options: { scope?: ProtocolSample['scope']; values?: ProtocolSample['context'] },
): JsonValue {
  const inputs =
    sample.sequence && isArrayValue(sample.input) ? readJsonArray(sample.input) : [sample.input]
  const session = compiled.createStreamSession(sample.direction, options)
  if (isDecodeDirection(sample.direction)) {
    const events: CoreEvent[] = []
    for (const frame of inputs) {
      events.push(...session.decodeFrame(frame))
    }
    events.push(...session.finish().events)
    if (sample.sequence) {
      const parts = events.map((event) => encodeCoreEventToValue(event).raw)
      return normalizeComparableSemantic(
        sample.direction,
        parseRawJsonValue(`[${parts.join(',')}]`),
      )
    }
    return events[0] !== undefined
      ? normalizeComparableSemantic(sample.direction, encodeCoreEventToValue(events[0]))
      : NULL_VALUE
  }
  const frames: JsonValue[] = []
  for (const rawEvent of inputs) {
    frames.push(...session.encodeFrame(parseCoreEventFromValue(rawEvent)))
  }
  frames.push(...session.finish().frames)
  if (sample.sequence) {
    return parseRawJsonValue(`[${frames.map((frame) => frame.raw).join(',')}]`)
  }
  return frames[0] ?? NULL_VALUE
}

function verifyModelSamples(
  compiled: CompiledProtocol,
  samples: readonly ModelSample[],
  checks: VerificationCheck[],
  issues: ProtocolIssue[],
): void {
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]
    if (!sample) continue
    const direction = sample.direction ?? Direction.DECODE_RESPONSE
    const path = `/mapping/modelSamples/${index}`
    try {
      const actual =
        direction === Direction.ENCODE_RESPONSE
          ? compiled.encodeModelPage(sample.operation, JSON.parse(sample.input.raw))
          : parseRawJsonValue(
              JSON.stringify(compiled.decodeModelPage(sample.operation, sample.input)),
            )
      if (sample.expectedIssue) {
        checks.push({ sampleId: sample.id, direction, passed: false })
        issues.push(
          makeVerificationIssue(
            compiled,
            direction,
            path,
            IssueCode.VERIFICATION_MISMATCH,
            `model sample did not emit expected issue "${sample.expectedIssue}"`,
            sample.id,
          ),
        )
        continue
      }
      const isMatch = areValuesSemanticallyEqual(actual, sample.expected)
      checks.push({ sampleId: sample.id, direction, passed: isMatch })
      if (!isMatch) {
        issues.push(
          makeVerificationIssue(
            compiled,
            direction,
            `${path}/expected${findDifferencePath(sample.expected, actual)}`,
            IssueCode.VERIFICATION_MISMATCH,
            'model page differs from expected fixture',
            sample.id,
          ),
        )
      }
    } catch (error) {
      recordSampleExecutionError({
        compiled,
        direction,
        path,
        sampleId: sample.id,
        expectedIssue: sample.expectedIssue,
        error,
        checks,
        issues,
      })
    }
  }
}

function executeTokenCountSample(
  compiled: CompiledProtocol,
  sample: ProtocolSample,
  operation: string,
  path: string,
): JsonValue {
  const options = { scope: sample.scope, values: sample.context }
  switch (sample.direction) {
    case Direction.DECODE_REQUEST: {
      const request = compiled.decodeTokenCountRequest(operation, sample.input, options)
      return normalizeComparableSemantic(sample.direction, encodeCoreRequestToValue(request))
    }
    case Direction.ENCODE_REQUEST:
      return compiled.encodeTokenCountRequest(
        operation,
        parseCoreRequestFromValue(sample.input),
        options,
      )
    case Direction.DECODE_RESPONSE: {
      const count: TokenCount = compiled.decodeTokenCount(operation, sample.input)
      return parseRawJsonValue(`{"inputTokens":${count.inputTokens.toString()}}`)
    }
    case Direction.ENCODE_RESPONSE: {
      const parsed = JSON.parse(sample.input.raw) as { inputTokens: number | string }
      return compiled.encodeTokenCount(operation, { inputTokens: BigInt(parsed.inputTokens) })
    }
    default:
      throw makePackageError(
        IssueCode.INVALID_INPUT,
        path,
        'invalid token counting direction',
        sample.direction,
      )
  }
}

function verifyTokenCountSamples(
  compiled: CompiledProtocol,
  samples: readonly ProtocolSample[],
  checks: VerificationCheck[],
  issues: ProtocolIssue[],
): void {
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]
    if (!sample?.operation) continue
    const path = `/mapping/tokenCountSamples/${index}`
    try {
      const actual = executeTokenCountSample(compiled, sample, sample.operation, path)
      if (sample.expectedIssue) {
        checks.push({ sampleId: sample.id, direction: sample.direction, passed: false })
        issues.push(
          makeVerificationIssue(
            compiled,
            sample.direction,
            path,
            IssueCode.VERIFICATION_MISMATCH,
            `token count sample did not emit expected issue "${sample.expectedIssue}"`,
            sample.id,
          ),
        )
        continue
      }
      const normalizedExpected =
        sample.expected !== undefined
          ? normalizeComparableSemantic(sample.direction, sample.expected)
          : undefined
      const isMatch =
        normalizedExpected !== undefined && areValuesSemanticallyEqual(actual, normalizedExpected)
      checks.push({ sampleId: sample.id, direction: sample.direction, passed: isMatch })
      if (!isMatch) {
        issues.push(
          makeVerificationIssue(
            compiled,
            sample.direction,
            `${path}/expected`,
            IssueCode.VERIFICATION_MISMATCH,
            'token counting differs from the declared assertion',
            sample.id,
          ),
        )
      }
    } catch (error) {
      recordSampleExecutionError({
        compiled,
        direction: sample.direction,
        path,
        sampleId: sample.id,
        expectedIssue: sample.expectedIssue,
        error,
        checks,
        issues,
      })
    }
  }
}

function verifyAgentSamples(
  compiled: CompiledProtocol,
  checks: VerificationCheck[],
  issues: ProtocolIssue[],
): void {
  const agent = compiled.getPackage().mapping.agent
  if (!agent) {
    return
  }
  let hasDisabledThinking = false
  let hasStreamSample = false
  const coveredEfforts = new Set<string>()

  for (const sample of agent.samples) {
    try {
      const prepared = compiled.prepareAgentSettings(sample.preferences)
      const encodedParams = encodeCanonicalObject(prepared.parameters)
      if (!areValuesSemanticallyEqual(encodedParams, sample.expected)) {
        throw new Error('agent parameters differ from the declared expectation')
      }
      if (sample.expectedClientOutput !== undefined) {
        const encodedClientOutput = parseRawJsonValue(JSON.stringify(prepared.clientOutput))
        if (!areValuesSemanticallyEqual(encodedClientOutput, sample.expectedClientOutput)) {
          throw new Error('agent client output differs from the declared expectation')
        }
      }
      checks.push({ sampleId: sample.id, direction: Direction.ENCODE_REQUEST, passed: true })
      if (sample.preferences.thinkingEnabled === true) {
        coveredEfforts.add(sample.preferences.thinkingEffort)
      } else {
        hasDisabledThinking = true
      }
      hasStreamSample = hasStreamSample || sample.preferences.stream
    } catch (error) {
      checks.push({ sampleId: sample.id, direction: Direction.ENCODE_REQUEST, passed: false })
      issues.push(
        makeVerificationIssue(
          compiled,
          Direction.ENCODE_REQUEST,
          `${AGENT_SAMPLES_PATH}/${sample.id}`,
          IssueCode.VERIFICATION_MISMATCH,
          error instanceof Error ? error.message : String(error),
          sample.id,
        ),
      )
    }
  }

  checkAgentCoverage(
    compiled,
    agent.thinkingEfforts,
    coveredEfforts,
    hasDisabledThinking,
    hasStreamSample,
    issues,
  )
}

function checkAgentCoverage(
  compiled: CompiledProtocol,
  declaredEfforts: readonly string[],
  coveredEfforts: ReadonlySet<string>,
  hasDisabledThinking: boolean,
  hasStreamSample: boolean,
  issues: ProtocolIssue[],
): void {
  const pushCoverageIssue = (reason: string): void => {
    issues.push(
      makeVerificationIssue(
        compiled,
        Direction.ENCODE_REQUEST,
        AGENT_SAMPLES_PATH,
        IssueCode.INCOMPLETE_COVERAGE,
        reason,
        '',
      ),
    )
  }
  if (!hasDisabledThinking) {
    pushCoverageIssue('Agent requires a passing fixture with thinking disabled')
  }
  for (const effort of declaredEfforts) {
    if (!coveredEfforts.has(effort)) {
      pushCoverageIssue(`Agent lacks passing evidence for thinking effort: ${effort}`)
    }
  }
  const hasStreamingOp = Object.values(compiled.getOperations()).some(
    (op) => op.kind === 'generate' && STREAMING_TRANSPORTS.has(op.transport),
  )
  if (hasStreamingOp && !hasStreamSample) {
    pushCoverageIssue('streaming Agent use requires a passing streaming preferences fixture')
  }
}

/**
 * Strip non-semantic provenance, schemaVersion, native snapshots, and empty
 * canonical url-references metadata to match Go `semantic.go` `comparableSemantic`.
 * Operates directly on raw `JsonValue` tokens so int64 values > 2^53 stay exact.
 */
function normalizeComparableSemantic(direction: Direction, value: JsonValue): JsonValue {
  if (direction === Direction.DECODE_REQUEST) {
    return normalizeComparableRequest(value)
  }
  if (direction === Direction.DECODE_RESPONSE) {
    return normalizeComparableResponse(value)
  }
  if (isEventDirection(direction) && isDecodeDirection(direction)) {
    if (isArrayValue(value)) {
      const items = readJsonArray(value).map((item) => normalizeComparableEvent(item).raw)
      return parseRawJsonValue(`[${items.join(',')}]`)
    }
    return normalizeComparableEvent(value)
  }
  return value
}

function normalizeComparableRequest(value: JsonValue): JsonValue {
  if (!isObjectValue(value)) return value
  const fields: JsonObject = { ...readJsonObject(value) }
  delete fields.source
  delete fields.schemaVersion
  delete fields.native
  if (fields.content !== undefined && isArrayValue(fields.content)) {
    fields.content = normalizeComparableNodes(fields.content)
  }
  if (fields.tools !== undefined && isArrayValue(fields.tools)) {
    const tools = readJsonArray(fields.tools).map((tool) => {
      if (!isObjectValue(tool)) return tool.raw
      const toolFields: JsonObject = { ...readJsonObject(tool) }
      delete toolFields.native
      return encodeCanonicalObject(toolFields).raw
    })
    fields.tools = parseRawJsonValue(`[${tools.join(',')}]`)
  }
  return encodeCanonicalObject(fields)
}

function normalizeComparableResponse(value: JsonValue): JsonValue {
  if (!isObjectValue(value)) return value
  const fields: JsonObject = { ...readJsonObject(value) }
  delete fields.source
  delete fields.schemaVersion
  delete fields.native
  applyComparableMetadataField(fields)
  if (fields.content !== undefined) {
    if (fields.content.raw === NULL_VALUE.raw) {
      fields.content = EMPTY_ARRAY_VALUE
    } else if (isArrayValue(fields.content)) {
      fields.content = normalizeComparableNodes(fields.content)
    }
  }
  return encodeCanonicalObject(fields)
}

function normalizeComparableEvent(value: JsonValue): JsonValue {
  if (!isObjectValue(value)) return value
  const fields: JsonObject = { ...readJsonObject(value) }
  delete fields.source
  delete fields.schemaVersion
  delete fields.native
  applyComparableMetadataField(fields)
  if (fields.control !== undefined && isObjectValue(fields.control)) {
    const controlFields: JsonObject = { ...readJsonObject(fields.control) }
    delete controlFields.source
    delete controlFields.frameNumber
    fields.control = encodeCanonicalObject(controlFields)
  }
  if (fields.unmapped !== undefined && isObjectValue(fields.unmapped)) {
    const unmappedFields: JsonObject = { ...readJsonObject(fields.unmapped) }
    delete unmappedFields.source
    fields.unmapped = encodeCanonicalObject(unmappedFields)
  }
  if (fields.item !== undefined && isObjectValue(fields.item)) {
    fields.item = normalizeComparableNode(fields.item)
  }
  if (fields.response !== undefined && isObjectValue(fields.response)) {
    fields.response = normalizeComparableResponse(fields.response)
  }
  if (fields.request !== undefined && isObjectValue(fields.request)) {
    fields.request = normalizeComparableRequest(fields.request)
  }
  return encodeCanonicalObject(fields)
}

function normalizeComparableNodes(arrayValue: JsonValue): JsonValue {
  const items = readJsonArray(arrayValue).map((node) => normalizeComparableNode(node).raw)
  return parseRawJsonValue(`[${items.join(',')}]`)
}

function normalizeComparableNode(value: JsonValue): JsonValue {
  if (!isObjectValue(value)) return value
  const fields = applyCanonicalReasoning({ ...readJsonObject(value) })
  applyComparableMetadataField(fields)
  delete fields.native
  delete fields.source
  if (fields.children !== undefined && isArrayValue(fields.children)) {
    fields.children = normalizeComparableNodes(fields.children)
  }
  if (fields.reasoningContent !== undefined && isArrayValue(fields.reasoningContent)) {
    fields.reasoningContent = normalizeComparableNodes(fields.reasoningContent)
  }
  return encodeCanonicalObject(fields)
}

function applyCanonicalReasoning(fields: JsonObject): JsonObject {
  const kind = fields.kind && isStringValue(fields.kind) ? decodeStringValue(fields.kind) : ''
  const form =
    fields.reasoningForm && isStringValue(fields.reasoningForm)
      ? decodeStringValue(fields.reasoningForm)
      : ''
  if (
    kind !== NodeKind.REASONING ||
    form !== ReasoningForm.STRUCTURED ||
    fields.payload !== undefined
  ) {
    return fields
  }
  if (fields.reasoningContent === undefined || fields.reasoningContent.raw === NULL_VALUE.raw) {
    fields.reasoningForm = SUMMARY_REASONING_VALUE
    return fields
  }
  if (!isArrayValue(fields.reasoningContent)) {
    return fields
  }
  const hasChildren =
    fields.children !== undefined &&
    isArrayValue(fields.children) &&
    readJsonArray(fields.children).length > 0
  const parts = readJsonArray(fields.reasoningContent)
  if (hasChildren || parts.length > 1) {
    return fields
  }
  if (parts.length === 1) {
    const part = parts[0]
    if (!part || !isPlainReasoningTextPartValue(part)) {
      return fields
    }
    const partFields = readJsonObject(part)
    if (partFields.payload !== undefined) {
      fields.payload = partFields.payload
    }
  }
  delete fields.reasoningForm
  delete fields.reasoningContent
  return fields
}

function isPlainReasoningTextPartValue(value: JsonValue): boolean {
  if (!isObjectValue(value)) return false
  const fields = readJsonObject(value)
  const kind = fields.kind && isStringValue(fields.kind) ? decodeStringValue(fields.kind) : ''
  if (
    kind !== NodeKind.TEXT ||
    fields.payload === undefined ||
    fields.payload.raw === NULL_VALUE.raw
  ) {
    return false
  }
  for (const key of Object.keys(fields)) {
    if (key !== 'kind' && key !== 'payload') {
      return false
    }
  }
  return true
}

function applyComparableMetadataField(fields: JsonObject): void {
  const metaValue = fields.metadata
  if (metaValue === undefined || !isArrayValue(metaValue)) {
    return
  }
  const kept: string[] = []
  for (const entry of readJsonArray(metaValue)) {
    if (!isObjectValue(entry)) {
      kept.push(entry.raw)
      continue
    }
    const entryFields: JsonObject = { ...readJsonObject(entry) }
    const meaning =
      entryFields.meaning && isStringValue(entryFields.meaning)
        ? decodeStringValue(entryFields.meaning)
        : ''
    const isEmptyUrlRefs =
      meaning === URL_REFERENCES_MEANING &&
      entryFields.references !== undefined &&
      isArrayValue(entryFields.references) &&
      readJsonArray(entryFields.references).length === 0
    if (isEmptyUrlRefs) {
      continue
    }
    delete entryFields.path
    delete entryFields.sourceCodec
    kept.push(encodeCanonicalObject(entryFields).raw)
  }
  if (kept.length === 0) {
    delete fields.metadata
  } else {
    fields.metadata = parseRawJsonValue(`[${kept.join(',')}]`)
  }
}

function hasExpectedIssueCode(error: unknown, expectedCode: string): boolean {
  if (error instanceof ProtocolError) {
    return error.issues.some((issue) => issue.code === expectedCode)
  }
  return false
}

function toVerificationIssues(
  compiled: CompiledProtocol,
  direction: Direction,
  path: string,
  sampleId: string,
  error: unknown,
): ProtocolIssue[] {
  if (error instanceof ProtocolError && error.issues.length > 0) {
    return error.issues.map((issue) => ({
      ...issue,
      protocol: compiled.getIdentity(),
      direction,
      evidence: sampleId || issue.evidence,
    }))
  }
  return [
    makeVerificationIssue(
      compiled,
      direction,
      path,
      IssueCode.INVALID_INPUT,
      error instanceof Error ? error.message : String(error),
      sampleId,
    ),
  ]
}

function makeVerificationIssue(
  compiled: CompiledProtocol,
  direction: Direction,
  path: string,
  code: IssueCode,
  reason: string,
  sampleId: string,
): ProtocolIssue {
  return {
    code,
    severity: Severity.ERROR,
    protocol: compiled.getIdentity(),
    direction,
    stage: VERIFY_STAGE,
    path,
    reason,
    suggestion: '',
    evidence: sampleId || undefined,
  }
}

function findDifferencePath(expected: JsonValue, actual: JsonValue): string {
  if (areValuesSemanticallyEqual(expected, actual)) {
    return ''
  }
  try {
    const expectedValue = JSON.parse(expected.raw) as unknown
    const actualValue = JSON.parse(actual.raw) as unknown
    return walkDiff(expectedValue, actualValue, '')
  } catch {
    return ''
  }
}

function walkDiff(expected: unknown, actual: unknown, path: string): string {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const maxLength = Math.max(expected.length, actual.length)
    for (let index = 0; index < maxLength; index++) {
      const subPath = walkDiff(expected[index], actual[index], `${path}/${index}`)
      if (subPath !== '') return subPath
    }
    return path
  }
  if (
    expected !== null &&
    actual !== null &&
    typeof expected === 'object' &&
    typeof actual === 'object' &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    const expectedRecord = expected as Record<string, unknown>
    const actualRecord = actual as Record<string, unknown>
    const keys = new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)])
    for (const key of [...keys].sort()) {
      const subPath = walkDiff(expectedRecord[key], actualRecord[key], `${path}/${key}`)
      if (subPath !== '') return subPath
    }
    return path
  }
  return Object.is(expected, actual) ? '' : path || '/'
}
