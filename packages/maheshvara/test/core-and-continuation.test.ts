import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ABSENT_VALUE,
  AGENT_IDENTITY,
  Capability,
  COMPILER_VERSION,
  CONTINUATION_PREFIX,
  ContinuationCodec,
  type ContinuationRecord,
  type CoreEvent,
  type CoreNode,
  type CoreRequest,
  type CoreResource,
  type CoreResponse,
  type CoreUsage,
  CounterOrigin,
  canonicalizeReasoningNode,
  canPreserveNative,
  checkToolAssociations,
  computeContinuationNodeDigest,
  createContinuationId,
  createDefaultLimits,
  createDefinitionLimits,
  DEFAULT_LIMITS,
  DiagnosticSink,
  Direction,
  doesContinuationRecordMatchDigest,
  EventType,
  encodeCoreEventToValue,
  encodeCoreNodeRaw,
  encodeCoreNodeToValue,
  encodeCoreRequestToValue,
  encodeCoreResponseToValue,
  encodeIntegerValue,
  encodeStringValue,
  getPairedDirection,
  hasContinuationState,
  IssueCode,
  ItemIdentityTracker,
  isContinuationResource,
  isScopeCompatible,
  MAX_CACHE_BREAKPOINTS,
  mergeUsage,
  NodeKind,
  NULL_VALUE,
  PACKAGE_SOURCE_MAX_NODES,
  PROTOCOL_CORE_VERSION,
  PROTOCOL_DSL_VERSION,
  PROTOCOL_PACKAGE_SCHEMA_VERSION,
  ProtocolError,
  type ProtocolTarget,
  parseCoreEventFromValue,
  parseCoreNodeFromValue,
  parseCoreRequestFromValue,
  parseCoreResponseFromValue,
  parseRawJsonValue,
  projectSummaryReasoningNode,
  ReasoningForm,
  ResponseCollector,
  restoreContinuation,
  restoreEmptyReasoningContinuation,
  SequenceTracker,
  Severity,
  synthesizeCacheBreakpoints,
  ToolInputKind,
  ToolKind,
  validateReasoningIntent,
  validateUsageArithmetic,
} from '../src/index.ts'

const TEST_IDENTITY = {
  family: 'anthropic-messages',
  wireVersion: '2023-06-01',
  definitionId: 'anthropic-messages',
  revision: 'rev-1',
}

const TEST_TARGET: ProtocolTarget = {
  protocol: TEST_IDENTITY,
  direction: Direction.ENCODE_RESPONSE,
  scope: { provider: 'anthropic', account: 'acct-1', model: 'claude-test' },
  capabilities: {
    [Capability.TEXT]: true,
    [Capability.REASONING]: true,
    [Capability.FUNCTION_TOOLS]: true,
    [Capability.CACHE_BREAKPOINTS]: true,
  },
}

const CONTINUATION_TEST_BYTE_LIMIT = 64 * 1024
const CONTINUATION_TEST_TTL_SECONDS = 3600n
const TEST_MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
const OTHER_MASTER_KEY = Buffer.from('fedcba9876543210fedcba9876543210', 'utf8')

function makeTextNode(text: string): CoreNode {
  return { kind: NodeKind.TEXT, payload: encodeStringValue(text) }
}

describe('Core 2 constants, scope, and native checks', () => {
  it('exposes exact Go protocol version and limit constants', () => {
    expect(COMPILER_VERSION).toBe('3.0.0')
    expect(PROTOCOL_PACKAGE_SCHEMA_VERSION).toBe(5)
    expect(PROTOCOL_CORE_VERSION).toBe(2)
    expect(PROTOCOL_DSL_VERSION).toBe(3)
    expect(PACKAGE_SOURCE_MAX_NODES).toBe(250_000)
    expect(createDefinitionLimits(createDefaultLimits()).nodes).toBe(250_000)
    const customLimits = { ...DEFAULT_LIMITS, nodes: 123 }
    expect(createDefinitionLimits(customLimits).nodes).toBe(123)
    expect(AGENT_IDENTITY).toEqual({
      family: 'elysia-agent',
      wireVersion: '1',
      definitionId: 'agent',
      revision: '1',
    })
  })

  it('validates scope compatibility and paired native replay directions', () => {
    expect(isScopeCompatible({ provider: 'p1' }, { provider: 'p1', account: 'a1' })).toBe(true)
    expect(
      isScopeCompatible({ provider: 'p1', account: 'a1' }, { provider: 'p1', account: 'a2' }),
    ).toBe(false)
    expect(getPairedDirection(Direction.DECODE_REQUEST)).toBe(Direction.ENCODE_REQUEST)
    expect(getPairedDirection(Direction.DECODE_CLIENT_EVENT)).toBe(Direction.ENCODE_UPSTREAM_EVENT)
    expect(
      canPreserveNative(
        { protocol: TEST_IDENTITY, direction: Direction.DECODE_RESPONSE, path: '' },
        TEST_TARGET,
      ),
    ).toBe(true)
    expect(
      canPreserveNative(
        { protocol: TEST_IDENTITY, direction: Direction.DECODE_REQUEST, path: '' },
        TEST_TARGET,
      ),
    ).toBe(false)
  })
})

describe('Core 2 lossless JSON codecs and reasoning canonicalization', () => {
  it('preserves ABSENT_VALUE vs NULL_VALUE and undefined vs [] reasoningContent', () => {
    const emptyStructured: CoreNode = {
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.STRUCTURED,
      reasoningContent: [],
    }
    const absentStructured: CoreNode = {
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.STRUCTURED,
    }
    const encodedEmpty = encodeCoreNodeToValue(emptyStructured)
    const encodedAbsent = encodeCoreNodeToValue(absentStructured)
    expect(encodedEmpty.raw).toContain('"reasoningContent":[]')
    expect(encodedAbsent.raw).not.toContain('reasoningContent')

    const parsedEmpty = parseCoreNodeFromValue(encodedEmpty)
    const parsedAbsent = parseCoreNodeFromValue(encodedAbsent)
    expect(parsedEmpty.reasoningContent).toEqual([])
    expect(parsedAbsent.reasoningContent).toBeUndefined()

    const withNullRole: CoreNode = {
      kind: NodeKind.MESSAGE,
      role: NULL_VALUE,
      id: ABSENT_VALUE,
      children: [makeTextNode('hi')],
    }
    const parsedNullRole = parseCoreNodeFromValue(encodeCoreNodeToValue(withNullRole))
    expect(parsedNullRole.role).toEqual(NULL_VALUE)
    expect(parsedNullRole.id).toBeUndefined()
  })

  it('canonicalizes reasoning nodes exactly like Go CanonicalReasoning', () => {
    expect(
      canonicalizeReasoningNode({
        kind: NodeKind.REASONING,
        reasoningForm: ReasoningForm.STRUCTURED,
      }),
    ).toEqual({
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.SUMMARY,
    })

    expect(
      canonicalizeReasoningNode({
        kind: NodeKind.REASONING,
        reasoningForm: ReasoningForm.STRUCTURED,
        reasoningContent: [],
      }),
    ).toEqual({
      kind: NodeKind.REASONING,
    })

    expect(
      canonicalizeReasoningNode({
        kind: NodeKind.REASONING,
        reasoningForm: ReasoningForm.STRUCTURED,
        reasoningContent: [makeTextNode('step one')],
      }),
    ).toEqual({
      kind: NodeKind.REASONING,
      payload: encodeStringValue('step one'),
    })

    // Non-plain text child with id must NOT unwrap.
    const annotatedPart: CoreNode = {
      kind: NodeKind.TEXT,
      id: encodeStringValue('t1'),
      payload: encodeStringValue('step one'),
    }
    const uncanonical = {
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.STRUCTURED,
      reasoningContent: [annotatedPart],
    }
    expect(canonicalizeReasoningNode(uncanonical)).toEqual(uncanonical)
  })

  it('round-trips CoreRequest, CoreResponse, and CoreEvent preserving raw int64 numbers', () => {
    const bigIntRaw = parseRawJsonValue('{"value":9007199254740993}')
    const request: CoreRequest = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      model: encodeStringValue('claude-test'),
      content: [
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('user'),
          children: [makeTextNode('hello')],
        },
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('assistant'),
          children: [
            {
              kind: NodeKind.TOOL_CALL,
              name: encodeStringValue('calc'),
              callId: encodeStringValue('c1'),
              input: { kind: ToolInputKind.JSON, value: bigIntRaw },
            },
          ],
        },
        {
          kind: NodeKind.TOOL_RESULT,
          name: encodeStringValue('calc'),
          callId: encodeStringValue('c1'),
          payload: bigIntRaw,
        },
      ],
      tools: [
        {
          kind: ToolKind.FUNCTION,
          name: encodeStringValue('calc'),
          inputSchema: parseRawJsonValue('{"type":"object"}'),
        },
      ],
    }
    const encodedReq = encodeCoreRequestToValue(request)
    expect(encodedReq.raw).toContain('9007199254740993')
    const decodedReq = parseCoreRequestFromValue(encodedReq)
    expect(decodedReq.content[2]?.payload?.raw).toBe('{"value":9007199254740993}')

    const response: CoreResponse = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      id: encodeStringValue('resp_1'),
      model: encodeStringValue('claude-test'),
      status: encodeStringValue('completed'),
      content: [makeTextNode('done')],
      usage: {
        input: { count: 100n, origin: CounterOrigin.OBSERVED },
        output: { count: 25n, origin: CounterOrigin.OBSERVED },
        total: { count: 125n, origin: CounterOrigin.OBSERVED },
      },
    }
    const decodedResp = parseCoreResponseFromValue(encodeCoreResponseToValue(response))
    expect(decodedResp.usage?.input).toEqual({ count: 100n, origin: CounterOrigin.OBSERVED })

    const event: CoreEvent = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_DELTA,
      responseId: encodeStringValue('resp_1'),
      itemId: encodeStringValue('item_1'),
      index: 0,
      sequence: encodeIntegerValue(7n),
      delta: encodeStringValue('hi'),
    }
    const decodedEvent = parseCoreEventFromValue(encodeCoreEventToValue(event))
    expect(decodedEvent.type).toBe(EventType.ITEM_DELTA)
    expect(decodedEvent.index).toBe(0)
    expect(decodedEvent.sequence?.raw).toBe('7')
  })
})

describe('checkToolAssociations', () => {
  it('accepts valid call -> result sequences and server_tool with plain children', () => {
    const nodes: CoreNode[] = [
      {
        kind: NodeKind.TOOL_CALL,
        name: encodeStringValue('lookup'),
        callId: encodeStringValue('c1'),
        input: { kind: ToolInputKind.JSON, value: parseRawJsonValue('{"q":"a"}') },
      },
      {
        kind: NodeKind.TOOL_RESULT,
        callId: encodeStringValue('c1'),
        payload: encodeStringValue('ok'),
      },
      {
        kind: NodeKind.SERVER_TOOL,
        name: encodeStringValue('web_search'),
        children: [makeTextNode('search result summary')],
      },
    ]
    expect(checkToolAssociations(nodes)).toEqual([])
  })

  it('rejects duplicate callId, orphan tool_result, empty result, and nested calls inside server_tool', () => {
    const nodes: CoreNode[] = [
      {
        kind: NodeKind.TOOL_CALL,
        name: encodeStringValue('fn'),
        callId: encodeStringValue('dup'),
        input: { kind: ToolInputKind.JSON, value: parseRawJsonValue('{}') },
      },
      {
        kind: NodeKind.TOOL_CALL,
        name: encodeStringValue('fn'),
        callId: encodeStringValue('dup'),
        input: { kind: ToolInputKind.JSON, value: parseRawJsonValue('{}') },
      },
      {
        kind: NodeKind.TOOL_RESULT,
        callId: encodeStringValue('orphan'),
      },
      {
        kind: NodeKind.SERVER_TOOL,
        name: encodeStringValue('srv'),
        children: [
          {
            kind: NodeKind.TOOL_CALL,
            name: encodeStringValue('nested'),
            callId: encodeStringValue('nested-1'),
            input: { kind: ToolInputKind.JSON, value: parseRawJsonValue('{}') },
          },
        ],
      },
    ]
    const issues = checkToolAssociations(nodes)
    expect(
      issues.some(
        (issue) =>
          issue.code === IssueCode.INVALID_ASSOCIATION && issue.path === '/content/1/callId',
      ),
    ).toBe(true)
    expect(
      issues.some(
        (issue) =>
          issue.code === IssueCode.INVALID_ASSOCIATION && issue.path === '/content/2/callId',
      ),
    ).toBe(true)
    expect(
      issues.some(
        (issue) => issue.code === IssueCode.INVALID_INPUT && issue.path === '/content/2/payload',
      ),
    ).toBe(true)
    expect(
      issues.some(
        (issue) =>
          issue.code === IssueCode.INVALID_INPUT && issue.path === '/content/3/children/0/kind',
      ),
    ).toBe(true)
  })
})

describe('mergeUsage and validateUsageArithmetic (all 9 invariants)', () => {
  it('merges with observed > inferred > placeholder precedence and infers total', () => {
    const merged = mergeUsage(
      {
        input: { count: 100n, origin: CounterOrigin.OBSERVED },
        output: { count: 40n, origin: CounterOrigin.OBSERVED },
        total: { count: 140n, origin: CounterOrigin.OBSERVED },
      },
      {
        input: { count: 999n, origin: CounterOrigin.INFERRED },
        output: { count: 0n, origin: CounterOrigin.PLACEHOLDER },
        total: { count: 999n, origin: CounterOrigin.INFERRED },
      },
    )
    expect(merged?.input).toEqual({ count: 100n, origin: CounterOrigin.OBSERVED })
    expect(merged?.output).toEqual({ count: 40n, origin: CounterOrigin.OBSERVED })
    expect(merged?.total).toEqual({ count: 140n, origin: CounterOrigin.OBSERVED })

    const inferredTotal = mergeUsage(
      { input: { count: 30n, origin: CounterOrigin.OBSERVED } },
      { output: { count: 12n, origin: CounterOrigin.OBSERVED } },
    )
    expect(inferredTotal?.total).toEqual({ count: 42n, origin: CounterOrigin.INFERRED })
  })

  it('accepts valid usage satisfying all 9 invariants', () => {
    const valid: CoreUsage = {
      executionSpeed: encodeStringValue('fast'),
      executions: parseRawJsonValue(
        '[{"purpose":"sampling","model":"m1","topLevelRelation":"included","input":{"count":50,"origin":"observed"},"output":{"count":20,"origin":"observed"},"cacheRead":{"count":10,"origin":"observed"},"cacheCreation":{"count":5,"origin":"observed"},"cacheCreationByRetention":{"5m":{"count":2,"origin":"observed"},"1h":{"count":3,"origin":"observed"}}}]',
      ),
      attribution: parseRawJsonValue(
        '{"items":{"msg0":{"input":80,"cacheRead":20,"cacheCreation":10,"content":[{"input":40,"cacheRead":10}]}}}',
      ),
      cacheBilling: parseRawJsonValue(
        '{"basis":"cache-allocation","billed":30,"observed":30,"policyRevision":1,"ruleId":"r1"}',
      ),
      input: { count: 100n, origin: CounterOrigin.OBSERVED },
      output: { count: 40n, origin: CounterOrigin.OBSERVED },
      total: { count: 140n, origin: CounterOrigin.OBSERVED },
      cacheRead: { count: 20n, origin: CounterOrigin.OBSERVED },
      cacheCreation: { count: 10n, origin: CounterOrigin.OBSERVED },
      details: {
        uncached_input_tokens: { count: 70n, origin: CounterOrigin.OBSERVED },
        'input.text_tokens': { count: 60n, origin: CounterOrigin.OBSERVED },
        'input.image_tokens': { count: 40n, origin: CounterOrigin.OBSERVED },
        'output.reasoning_tokens': { count: 15n, origin: CounterOrigin.OBSERVED },
        'cache_creation.30m_tokens': { count: 4n, origin: CounterOrigin.OBSERVED },
        'cache_creation.12h_tokens': { count: 6n, origin: CounterOrigin.OBSERVED },
        'tools.image_generation.input_tokens': { count: 10n, origin: CounterOrigin.OBSERVED },
        'tools.image_generation.input.image_tokens': { count: 6n, origin: CounterOrigin.OBSERVED },
        'tools.image_generation.input.text_tokens': { count: 4n, origin: CounterOrigin.OBSERVED },
        'tools.image_generation.output_tokens': { count: 5n, origin: CounterOrigin.OBSERVED },
        'tools.image_generation.total_tokens': { count: 15n, origin: CounterOrigin.OBSERVED },
      },
    }
    expect(() => validateUsageArithmetic(valid)).not.toThrow()
  })

  it('rejects violations across all 9 invariants', () => {
    const base: CoreUsage = {
      input: { count: 100n, origin: CounterOrigin.OBSERVED },
      output: { count: 40n, origin: CounterOrigin.OBSERVED },
      cacheRead: { count: 20n, origin: CounterOrigin.OBSERVED },
      cacheCreation: { count: 10n, origin: CounterOrigin.OBSERVED },
    }
    expect(() =>
      validateUsageArithmetic({ ...base, executionSpeed: encodeStringValue('turbo') }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        executions: parseRawJsonValue(
          '[{"purpose":"sampling","topLevelRelation":"included","input":{"count":101,"origin":"observed"},"output":{"count":0,"origin":"observed"},"cacheRead":{"count":0,"origin":"observed"},"cacheCreation":{"count":0,"origin":"observed"}}]',
        ),
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        details: { 'input.text_tokens': { count: 101n, origin: CounterOrigin.OBSERVED } },
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        details: {
          'cache_creation.30m_tokens': { count: 4n, origin: CounterOrigin.OBSERVED },
          'cache_creation.12h_tokens': { count: 5n, origin: CounterOrigin.OBSERVED },
        },
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        attribution: parseRawJsonValue('{"unknownGroup":{}}'),
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        cacheBilling: parseRawJsonValue(
          '{"basis":"other","billed":1,"observed":1,"policyRevision":1,"ruleId":"r1"}',
        ),
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        details: { uncached_input_tokens: { count: 69n, origin: CounterOrigin.OBSERVED } },
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        details: { 'output.reasoning_tokens': { count: 41n, origin: CounterOrigin.OBSERVED } },
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateUsageArithmetic({
        ...base,
        details: {
          'tools.image_generation.total_tokens': { count: 10n, origin: CounterOrigin.OBSERVED },
          'tools.image_generation.input_tokens': { count: 6n, origin: CounterOrigin.OBSERVED },
          'tools.image_generation.output_tokens': { count: 5n, origin: CounterOrigin.OBSERVED },
        },
      }),
    ).toThrow(ProtocolError)
  })
})

describe('validateReasoningIntent and synthesizeCacheBreakpoints', () => {
  it('enforces ReasoningIntent rules', () => {
    expect(() =>
      validateReasoningIntent({
        mode: 'enabled',
        budget: encodeIntegerValue(2048n),
        interleaved: true,
        effort: encodeStringValue('high'),
        effortScope: 'reasoning',
        summary: encodeStringValue('concise'),
        historyRetention: encodeStringValue('all'),
      }),
    ).not.toThrow()

    expect(() =>
      validateReasoningIntent({
        mode: 'enabled',
        effort: encodeStringValue('high'),
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateReasoningIntent({
        mode: 'disabled',
        budget: encodeIntegerValue(100n),
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateReasoningIntent({
        mode: 'auto',
        interleaved: true,
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateReasoningIntent({
        mode: 'disabled',
        effort: encodeStringValue('low'),
        effortScope: 'reasoning',
      }),
    ).toThrow(ProtocolError)
    expect(() =>
      validateReasoningIntent({
        historyRetention: encodeStringValue('none'),
      }),
    ).toThrow(ProtocolError)
  })

  it('synthesizes up to 4 ephemeral breakpoints skipping reasoning blocks and warns when > 4', () => {
    expect(MAX_CACHE_BREAKPOINTS).toBe(4)
    const request: CoreRequest = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      tools: [
        { kind: ToolKind.FUNCTION, name: encodeStringValue('t1') },
        { kind: ToolKind.FUNCTION, name: encodeStringValue('t2') },
      ],
      content: [
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('system'),
          children: [
            makeTextNode('sys'),
            { kind: NodeKind.REASONING, payload: encodeStringValue('r') },
          ],
        },
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('user'),
          children: [
            makeTextNode('hi'),
            { kind: NodeKind.REASONING, payload: encodeStringValue('think') },
          ],
        },
      ],
    }

    expect(synthesizeCacheBreakpoints(request, false)).toBe(0)
    expect(synthesizeCacheBreakpoints(request, true)).toBe(3)
    expect(request.tools?.[1]?.cache?.[0]?.value?.raw).toBe('{"type":"ephemeral"}')
    expect(request.content[0]?.children?.[0]?.cache).toHaveLength(1)
    expect(request.content[0]?.children?.[1]?.cache).toBeUndefined()
    expect(request.content[1]?.children?.[0]?.cache).toHaveLength(1)
    expect(request.content[1]?.children?.[1]?.cache).toBeUndefined()

    const sink = new DiagnosticSink()
    const oversized: CoreRequest = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      cache: Array.from({ length: 5 }, (_, index) => ({
        kind: 'breakpoint',
        location: `loc-${index}`,
        value: parseRawJsonValue('{"type":"ephemeral"}'),
      })),
      content: [makeTextNode('hello')],
    }
    expect(synthesizeCacheBreakpoints(oversized, true, { diagnostics: sink })).toBe(0)
    expect(oversized.cache).toHaveLength(5)
    expect(sink.issues()).toHaveLength(1)
    expect(sink.issues()[0]?.severity).toBe(Severity.WARNING)
    expect(sink.issues()[0]?.code).toBe(IssueCode.UNSUPPORTED_CAPABILITY)
  })
})

describe('ContinuationCodec, Go node digest, and summary projection matching', () => {
  const codec = new ContinuationCodec(TEST_MASTER_KEY)

  it('seals and opens AES-256-GCM envelopes and rejects tampering or expiry', () => {
    const summaryNode: CoreNode = {
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.SUMMARY,
      children: [makeTextNode('first thought'), makeTextNode('second thought')],
      resources: [
        {
          kind: 'signature',
          id: encodeStringValue('sig-123'),
          scope: TEST_TARGET.scope,
        },
      ],
    }
    const digest = computeContinuationNodeDigest(summaryNode)
    const now = 1_700_000_000n
    const record: ContinuationRecord = {
      version: 1,
      id: createContinuationId(),
      owner: codec.computeKeyedDigest('owner-1'),
      scope: TEST_TARGET.scope,
      protocol: TEST_IDENTITY,
      parent: codec.computeHistoryDigest([{ role: 'user', digest: 'abc' }]),
      ordinal: 1,
      digest,
      node: summaryNode,
      expiresAt: now + CONTINUATION_TEST_TTL_SECONDS,
    }

    const token = codec.sealRecord(record, CONTINUATION_TEST_BYTE_LIMIT)
    expect(token.startsWith(CONTINUATION_PREFIX)).toBe(true)

    const opened = codec.openToken(token, CONTINUATION_TEST_BYTE_LIMIT, now)
    expect(opened.digest).toBe(digest)
    expect(opened.expiresAt).toBe(now + CONTINUATION_TEST_TTL_SECONDS)

    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`
    expect(() => codec.openToken(tampered, CONTINUATION_TEST_BYTE_LIMIT, now)).toThrow(
      /authentication failed/i,
    )

    expect(() =>
      codec.openToken(
        token,
        CONTINUATION_TEST_BYTE_LIMIT,
        now + CONTINUATION_TEST_TTL_SECONDS + 1n,
      ),
    ).toThrow(/expired/i)

    const otherCodec = new ContinuationCodec(OTHER_MASTER_KEY)
    expect(() => otherCodec.openToken(token, CONTINUATION_TEST_BYTE_LIMIT, now)).toThrow(
      /authentication failed/i,
    )
  })

  it('computes Go struct-field-ordered digest and matches summary-projected visible text', () => {
    const encryptedResource: CoreResource = {
      kind: 'encrypted_content',
      id: encodeStringValue('enc-blob'),
      scope: TEST_TARGET.scope,
    }
    const rawNode: CoreNode = {
      kind: NodeKind.REASONING,
      id: encodeStringValue('should-be-stripped'),
      status: encodeStringValue('completed'),
      role: encodeStringValue('assistant'),
      reasoningForm: ReasoningForm.SUMMARY,
      children: [makeTextNode('alpha <1>'), makeTextNode('beta & 2')],
      resources: [encryptedResource],
    }
    expect(isContinuationResource(encryptedResource)).toBe(true)
    expect(hasContinuationState(rawNode)).toBe(true)

    const expectedJson =
      '{"kind":"reasoning","reasoningForm":"summary","children":[{"kind":"text","payload":"alpha \\u003c1\\u003e"},{"kind":"text","payload":"beta \\u0026 2"}]}'
    expect(
      encodeCoreNodeRaw({
        kind: NodeKind.REASONING,
        reasoningForm: ReasoningForm.SUMMARY,
        children: [makeTextNode('alpha <1>'), makeTextNode('beta & 2')],
      }),
    ).toBe(expectedJson)
    const expectedDigest = createHash('sha256').update(expectedJson, 'utf8').digest('hex')
    const actualDigest = computeContinuationNodeDigest(rawNode)
    expect(actualDigest).toBe(expectedDigest)

    const projected = projectSummaryReasoningNode(rawNode)
    expect(projected).toEqual({
      kind: NodeKind.REASONING,
      payload: encodeStringValue('alpha <1>\n\nbeta & 2'),
    })
    if (projected === null) {
      throw new Error('expected projected summary reasoning node')
    }
    const projectedDigest = computeContinuationNodeDigest(projected)

    const record: ContinuationRecord = {
      version: 1,
      id: 'id-1',
      owner: 'owner',
      scope: TEST_TARGET.scope,
      protocol: TEST_IDENTITY,
      parent: 'parent',
      ordinal: 0,
      digest: actualDigest,
      node: rawNode,
      expiresAt: 9_999_999_999n,
    }
    expect(doesContinuationRecordMatchDigest(record, actualDigest)).toBe(true)
    expect(doesContinuationRecordMatchDigest(record, projectedDigest)).toBe(true)
    expect(doesContinuationRecordMatchDigest(record, 'deadbeef')).toBe(false)

    const restored = restoreContinuation(
      projected,
      record,
      'owner',
      TEST_TARGET.scope,
      TEST_IDENTITY,
    )
    expect(restored.reasoningForm).toBe(ReasoningForm.SUMMARY)
    expect(restored.resources).toHaveLength(1)
    expect(restored.payload).toBeUndefined()

    // Empty reasoning continuation restoration
    const emptyOpaque: CoreNode = {
      kind: NodeKind.REASONING,
      resources: [
        {
          kind: 'encrypted_content',
          id: encodeStringValue('enc-only'),
          scope: TEST_TARGET.scope,
        },
      ],
    }
    const emptyRecord: ContinuationRecord = {
      ...record,
      digest: computeContinuationNodeDigest(emptyOpaque),
      node: emptyOpaque,
    }
    const restoredEmpty = restoreEmptyReasoningContinuation(
      emptyRecord,
      'owner',
      TEST_TARGET.scope,
      TEST_IDENTITY,
    )
    expect(hasContinuationState(restoredEmpty)).toBe(true)
  })
})

describe('ItemIdentityTracker, SequenceTracker, and ResponseCollector', () => {
  it('binds item/call/index aliases and rejects conflicting links', () => {
    const tracker = new ItemIdentityTracker(16)
    const key = tracker.resolve(encodeStringValue('i1'), encodeStringValue('c1'), 0)
    expect(tracker.resolve(undefined, encodeStringValue('c1'), undefined)).toBe(key)
    expect(tracker.resolve(undefined, undefined, 0)).toBe(key)
    expect(tracker.resolveParent(encodeStringValue('i1'))).toBe(key)

    const other = tracker.resolve(encodeStringValue('i2'), undefined, 1)
    expect(other).not.toBe(key)
    expect(() => tracker.resolve(encodeStringValue('i1'), undefined, 1)).toThrow(ProtocolError)
  })

  it('deduplicates identical sequences and rejects reused mismatched sequences', () => {
    const sequenceTracker = new SequenceTracker(2)
    expect(sequenceTracker.accept(1n, 'a')).toBe(true)
    expect(sequenceTracker.accept(1n, 'a')).toBe(false)
    expect(() => sequenceTracker.accept(1n, 'b')).toThrow(ProtocolError)
    expect(sequenceTracker.accept(2n, 'b')).toBe(true)
    expect(sequenceTracker.accept(3n, 'c')).toBe(true)
    expect(() => sequenceTracker.accept(1n, 'a')).toThrow(ProtocolError)
  })

  it('accumulates a full streaming lifecycle and supports failure partial()', () => {
    const deltas: string[] = []
    const collector = new ResponseCollector({
      target: TEST_TARGET,
      onDelta: (_kind, delta) => deltas.push(delta),
    })

    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.RESPONSE_STARTED,
      responseId: encodeStringValue('resp-1'),
      sequence: encodeIntegerValue(1n),
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_STARTED,
      itemId: encodeStringValue('txt-1'),
      index: 0,
      sequence: encodeIntegerValue(2n),
      item: { kind: NodeKind.TEXT },
    })
    const deltaEvent: CoreEvent = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_DELTA,
      itemId: encodeStringValue('txt-1'),
      sequence: encodeIntegerValue(3n),
      delta: encodeStringValue('Hello '),
    }
    expect(collector.consume(deltaEvent).isAccepted).toBe(true)
    expect(collector.consume(deltaEvent).isAccepted).toBe(false)

    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_SNAPSHOT,
      itemId: encodeStringValue('txt-1'),
      sequence: encodeIntegerValue(4n),
      item: { kind: NodeKind.TEXT, payload: encodeStringValue('Hello world') },
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_FINISHED,
      itemId: encodeStringValue('txt-1'),
      sequence: encodeIntegerValue(5n),
      item: { kind: NodeKind.TEXT, payload: encodeStringValue('Hello world!') },
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_STARTED,
      itemId: encodeStringValue('tool-1'),
      callId: encodeStringValue('call-1'),
      index: 1,
      sequence: encodeIntegerValue(6n),
      item: {
        kind: NodeKind.TOOL_CALL,
        name: encodeStringValue('fn'),
        callId: encodeStringValue('call-1'),
        input: { kind: ToolInputKind.JSON },
      },
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_DELTA,
      callId: encodeStringValue('call-1'),
      sequence: encodeIntegerValue(7n),
      delta: encodeStringValue('{"n":9007199254740993}'),
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_FINISHED,
      callId: encodeStringValue('call-1'),
      sequence: encodeIntegerValue(8n),
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.USAGE_UPDATED,
      sequence: encodeIntegerValue(9n),
      usage: {
        input: { count: 10n, origin: CounterOrigin.OBSERVED },
        output: { count: 5n, origin: CounterOrigin.OBSERVED },
      },
    })
    collector.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.RESPONSE_FINISHED,
      sequence: encodeIntegerValue(10n),
    })

    const finished = collector.finish()
    expect(deltas).toEqual(['Hello ', 'world', '!'])
    expect(finished.id).toEqual(encodeStringValue('resp-1'))
    expect(finished.content[0]?.payload).toEqual(encodeStringValue('Hello world!'))
    expect(finished.content[1]?.input?.value?.raw).toBe('{"n":9007199254740993}')
    expect(finished.usage?.total).toEqual({ count: 15n, origin: CounterOrigin.INFERRED })

    // Failure path yields diagnostic partial() snapshot.
    const failing = new ResponseCollector({ target: TEST_TARGET })
    failing.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_STARTED,
      itemId: encodeStringValue('m1'),
      item: { kind: NodeKind.TEXT },
    })
    failing.consume({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: TEST_IDENTITY,
      type: EventType.ITEM_DELTA,
      itemId: encodeStringValue('m1'),
      delta: encodeStringValue('partial text'),
    })
    expect(() =>
      failing.consume({
        schemaVersion: PROTOCOL_CORE_VERSION,
        source: TEST_IDENTITY,
        type: EventType.OPERATION_FAILED,
        error: parseRawJsonValue('{"code":"boom"}'),
      }),
    ).toThrow(ProtocolError)
    const partial = failing.partial()
    expect(partial.status).toEqual(encodeStringValue('incomplete'))
    expect(partial.content[0]?.payload).toEqual(encodeStringValue('partial text'))
    expect(partial.error?.raw).toBe('{"code":"boom"}')
    failing.release()
  })
})
