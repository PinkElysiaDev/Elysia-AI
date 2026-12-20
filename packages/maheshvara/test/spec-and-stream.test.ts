import { describe, expect, it, vi } from 'vitest'
import {
  createDefaultLimits,
  createStreamError,
  Direction,
  IssueCode,
  ProtocolError,
  type ProtocolIssue,
  SequenceTracker,
} from '../src/core/index.ts'
import {
  type CompiledProtocolStreamSpec,
  type CompiledSpecExpression,
  compileProtocolSpecDocuments,
  compileProtocolStreamSpec,
  compileValueSchema,
  compileWireAssertions,
  DeliveryRangeTracker,
  evaluateWireAssertions,
  findUnchangedTextEdges,
  getWireBoundaryCode,
  type ProtocolSpec,
  type ProtocolStreamSpec,
  type SpecExpressionCompileHook,
  StreamBudget,
  StreamFrameClass,
  TextTracker,
  validateValueAgainstSchema,
  validateWireDocument,
  verifyArrayPrefix,
  WireStreamValidator,
} from '../src/spec/index.ts'
import {
  ABSENT_VALUE,
  decodeStringValue,
  encodeBooleanValue,
  encodeStringValue,
  isAbsentValue,
  type JsonValue,
  parseRawJsonValue,
  readValueAtPointer,
} from '../src/value/index.ts'

function toJsonValue(value: unknown): JsonValue {
  return parseRawJsonValue(JSON.stringify(value))
}

function captureProtocolIssue(action: () => void): ProtocolIssue | null {
  try {
    action()
    return null
  } catch (error) {
    if (error instanceof ProtocolError) {
      return error.issues[0] ?? null
    }
    throw error
  }
}

function getErrorCode(action: () => void): IssueCode | null {
  return captureProtocolIssue(action)?.code ?? null
}

function getErrorPath(action: () => void): string | null {
  return captureProtocolIssue(action)?.path ?? null
}

/**
 * Minimal expression compiler stub for testing `src/spec/` independently of `src/dsl/`.
 * Supports:
 * - literal booleans/strings/numbers
 * - `{ op: "eq", path, value, from?: "input" | "root" }`
 * - `{ op: "exists", path, from?: "input" | "root" }`
 * - `{ op: "read", path, from?: "input" | "root" | "state" }`
 * - `{ op: "not_empty", path }`
 * - `{ op: "reject", code, path, reason }`
 * - `{ op: "dynamic_reason", text }` (tracked via optional spy)
 */
function createTestCompileExpr(
  reasonSpy?: (...args: unknown[]) => void,
): SpecExpressionCompileHook {
  return (rawExpr): CompiledSpecExpression => {
    const parsed = JSON.parse(rawExpr.raw) as Record<string, unknown> | boolean | string | number
    if (typeof parsed !== 'object' || parsed === null) {
      return () => rawExpr
    }
    const operator = parsed.op
    if (operator === 'exists') {
      const pointer = String(parsed.path ?? '')
      const isFromRoot = parsed.from === 'root'
      return (ctx) => {
        const target = isFromRoot ? ctx.root : ctx.input
        return encodeBooleanValue(!isAbsentValue(readValueAtPointer(target, pointer)))
      }
    }
    if (operator === 'read') {
      const pointer = String(parsed.path ?? '')
      if (parsed.from === 'state') {
        const slot = pointer.replace(/^\//, '')
        return (ctx) => ctx.state?.[slot] ?? ABSENT_VALUE
      }
      return (ctx) => readValueAtPointer(parsed.from === 'root' ? ctx.root : ctx.input, pointer)
    }
    if (operator === 'eq') {
      const pointer = String(parsed.path ?? '')
      const isFromRoot = parsed.from === 'root'
      const expected = JSON.stringify(parsed.value)
      return (ctx) => {
        const target = isFromRoot ? ctx.root : ctx.input
        const actual = readValueAtPointer(target, pointer)
        return encodeBooleanValue(!isAbsentValue(actual) && actual.raw === expected)
      }
    }
    if (operator === 'not_empty') {
      const pointer = String(parsed.path ?? '')
      return (ctx) => {
        const actual = readValueAtPointer(ctx.input, pointer)
        if (isAbsentValue(actual)) {
          return encodeBooleanValue(false)
        }
        return encodeBooleanValue(decodeStringValue(actual).length > 0)
      }
    }
    if (operator === 'reject') {
      const code = String(parsed.code ?? IssueCode.INVALID_ASSOCIATION) as IssueCode
      const path = String(parsed.path ?? '/rejected')
      const reason = String(parsed.reason ?? 'rejected by expression')
      return () => {
        throw createStreamError(code, path, reason, { stage: 'wire' })
      }
    }
    if (operator === 'dynamic_reason') {
      const text = String(parsed.text ?? 'lazy failure')
      return (ctx) => {
        reasonSpy?.(ctx)
        return encodeStringValue(text)
      }
    }
    if (operator === 'state_eq') {
      const slot = String(parsed.slot ?? '')
      const expected = JSON.stringify(parsed.value)
      return (ctx) => {
        const value = ctx.state?.[slot]
        return encodeBooleanValue(value !== undefined && value.raw === expected)
      }
    }
    throw new Error(`unsupported test expression op: ${String(operator)}`)
  }
}

function createStartedToolValidator(
  compiled: CompiledProtocolStreamSpec,
  responseId = 'r1',
  callId = 'c1',
): WireStreamValidator {
  const validator = new WireStreamValidator(compiled)
  validator.consumeFrame(toJsonValue({ type: 'start', response_id: responseId, sequence: 0 }))
  validator.consumeFrame(
    toJsonValue({
      type: 'tool_start',
      response_id: responseId,
      sequence: 1,
      item_index: 0,
      call_id: callId,
      arguments: '{}',
    }),
  )
  return validator
}

function makeBaseSpec(
  documents: ProtocolSpec['documents'],
  constraints?: ProtocolSpec['constraints'],
): ProtocolSpec {
  return {
    id: 'test-spec',
    name: 'Test Spec',
    version: '1.0.0',
    family: 'test',
    wireVersion: 'v1',
    documents,
    constraints,
    operations: {},
  }
}

function makeToolStreamSpec(overrides: Partial<ProtocolStreamSpec> = {}): ProtocolStreamSpec {
  return {
    discriminator: '/type',
    responseId: '/response_id',
    sequence: '/sequence',
    lifecycle: { eof: 'require_terminal', openEntities: 'finish' },
    state: {
      phase: { schema: { type: 'string' }, initial: toJsonValue('init') },
    },
    namespaces: {
      items: { keyType: 'integer', contiguousKeys: true, keyPath: '/item_index' },
      parts: { keyType: 'integer' },
    },
    entities: {
      tool_call: {
        namespace: 'items',
        payload: 'json',
        payloadSchema: { type: 'object', allowUnknown: true },
        identities: {
          call_id: { type: 'string', requiredAt: 'start', unique: true },
        },
      },
      text_block: {
        namespace: 'parts',
        parentNamespace: 'items',
        parentEntities: ['tool_call'],
        closeWithParent: true,
        payload: 'text',
      },
    },
    events: {
      start: [
        { action: 'stream_start' },
        { action: 'state_update', updates: { phase: toJsonValue('started') } },
      ],
      state_and_fail_assert: [
        { action: 'state_update', updates: { phase: toJsonValue('mutated') } },
        {
          action: 'assert',
          assertions: [
            {
              path: '/must_be_ok',
              check: toJsonValue({ op: 'eq', path: '', value: true }),
              reason: 'frame must be ok',
            },
          ],
        },
      ],
      tool_start: [
        {
          action: 'entity_start',
          entity: 'tool_call',
          key: { path: '/item_index' },
          placeholder: true,
          payload: { path: '/arguments' },
          encoding: 'json_text',
          identities: { call_id: { path: '/call_id' } },
        },
      ],
      tool_append: [
        {
          action: 'entity_append',
          entity: 'tool_call',
          key: { path: '/item_index' },
          payload: { path: '/delta' },
        },
      ],
      tool_snapshot: [
        {
          action: 'entity_snapshot',
          entity: 'tool_call',
          key: { path: '/item_index' },
          payload: { path: '/arguments' },
          encoding: 'json_text',
          sealPayload: true,
        },
      ],
      tool_finish: [
        {
          action: 'entity_finish',
          entity: 'tool_call',
          key: { path: '/item_index' },
          requireSealedPayload: true,
        },
      ],
      part_start: [
        {
          action: 'entity_start',
          entity: 'text_block',
          key: { path: '/part_index' },
          parent: { path: '/item_index' },
          ordinal: { path: '/part_ordinal' },
        },
      ],
      part_append: [
        {
          action: 'entity_append',
          entity: 'text_block',
          key: { path: '/part_index' },
          parent: { path: '/item_index' },
          payload: { path: '/delta' },
        },
      ],
      part_snapshot: [
        {
          action: 'entity_snapshot',
          entity: 'text_block',
          key: { path: '/part_index' },
          parent: { path: '/item_index' },
          payload: { path: '/text' },
          sealPayload: true,
        },
      ],
      batch_parts: [
        {
          foreach: '/parts',
          as: 'part',
          indexAs: 'idx',
          actions: [
            {
              action: 'entity_start',
              entity: 'text_block',
              key: { path: '/part_index' },
              parent: { path: '/item_index' },
              ordinal: { path: '/part_ordinal' },
            },
          ],
        },
      ],
      done: [{ action: 'stream_finish' }],
      cancel: [{ action: 'stream_cancel' }],
    },
    ...overrides,
  }
}

describe('ValueSchema & WireContractSpec inheritance', () => {
  it('validates all 8 JSON types, accepts 1.0 as integer, rejects unknown keys by default, and supports nullable + semantic enum', () => {
    const schema = compileValueSchema({
      type: 'object',
      required: ['count', 'ratio', 'label', 'flag', 'empty', 'meta', 'tags', 'anyVal'],
      properties: {
        count: { type: 'integer' },
        ratio: { type: 'number' },
        label: {
          type: 'string',
          nullable: true,
          enum: [toJsonValue('alpha'), toJsonValue('beta')],
        },
        flag: { type: 'boolean' },
        empty: { type: 'null' },
        meta: {
          type: 'object',
          properties: { a: { type: 'integer' } },
          enum: [toJsonValue({ a: 1 })],
        },
        tags: { type: 'array', items: { type: 'string' } },
        anyVal: { type: 'any' },
      },
    })

    const valid = parseRawJsonValue(
      '{"count":1.0,"ratio":2.5,"label":null,"flag":true,"empty":null,"meta":{"a":1.0},"tags":["x"],"anyVal":{"k":1}}',
    )
    expect(() => validateValueAgainstSchema(valid, schema)).not.toThrow()

    const badUnknown = parseRawJsonValue(
      '{"count":1,"ratio":2,"label":"alpha","flag":true,"empty":null,"meta":{"a":1},"tags":[],"anyVal":0,"extra":1}',
    )
    expect(getErrorCode(() => validateValueAgainstSchema(badUnknown, schema))).toBe(
      IssueCode.INVALID_INPUT,
    )

    const badEnum = parseRawJsonValue(
      '{"count":1,"ratio":2,"label":"gamma","flag":true,"empty":null,"meta":{"a":1},"tags":[],"anyVal":0}',
    )
    expect(getErrorCode(() => validateValueAgainstSchema(badEnum, schema))).toBe(
      IssueCode.INVALID_INPUT,
    )

    const badInteger = parseRawJsonValue(
      '{"count":1.5,"ratio":2,"label":"alpha","flag":true,"empty":null,"meta":{"a":1},"tags":[],"anyVal":0}',
    )
    expect(getErrorCode(() => validateValueAgainstSchema(badInteger, schema))).toBe(
      IssueCode.INVALID_INPUT,
    )

    const nestedOverflow = parseRawJsonValue(
      '{"count":1,"ratio":2,"label":"alpha","flag":true,"empty":null,"meta":{"a":1},"tags":[],"anyVal":{"deep":[1e999999]}}',
    )
    expect(getErrorCode(() => validateValueAgainstSchema(nestedOverflow, schema))).toBe(
      IssueCode.INVALID_INPUT,
    )
  })

  it('enforces schema depth, node, and bufferBytes limits', () => {
    const limits = { ...createDefaultLimits(), depth: 2, nodes: 3, bufferBytes: 32 }
    const anySchema = compileValueSchema({ type: 'any' }, '/schema', limits)
    expect(
      getErrorCode(() =>
        validateValueAgainstSchema(toJsonValue({ a: { b: { c: 1 } } }), anySchema, '', limits),
      ),
    ).toBe(IssueCode.LIMIT_EXCEEDED)
    expect(
      getErrorCode(() =>
        validateValueAgainstSchema(toJsonValue([1, 2, 3, 4]), anySchema, '', limits),
      ),
    ).toBe(IssueCode.LIMIT_EXCEEDED)
    expect(
      getErrorCode(() =>
        validateValueAgainstSchema(toJsonValue('x'.repeat(40)), anySchema, '', limits),
      ),
    ).toBe(IssueCode.LIMIT_EXCEEDED)
  })

  it('resolves WireContractSpec.base inheritance and rejects cycles or schema/stream redeclaration', () => {
    const compileExpr = createTestCompileExpr()
    const inheritedSpec = makeBaseSpec({
      base: {
        schema: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            extra: { type: 'integer' },
          },
          required: ['kind'],
        },
        assertions: [
          {
            path: '/kind',
            check: toJsonValue({ op: 'not_empty', path: '' }),
            reason: 'kind required',
          },
        ],
      },
      child: {
        base: 'base',
        assertions: [
          {
            path: '/extra',
            when: toJsonValue({ op: 'exists', path: '/extra' }),
            schema: { type: 'integer' },
            reason: 'extra must be integer',
          },
        ],
      },
    })

    const docs = compileProtocolSpecDocuments(inheritedSpec, { compileExpr })
    const child = docs.child
    expect(child).toBeDefined()
    expect(child?.assertions).toHaveLength(2)
    if (child) {
      expect(() =>
        validateWireDocument(child, toJsonValue({ kind: 'ok', extra: 2 }), {
          direction: Direction.DECODE_REQUEST,
        }),
      ).not.toThrow()
      expect(
        getErrorCode(() =>
          validateWireDocument(child, toJsonValue({ kind: '', extra: 2 }), {
            direction: Direction.DECODE_REQUEST,
          }),
        ),
      ).toBe(IssueCode.INVALID_INPUT)
    }

    const cycleSpec = makeBaseSpec({
      a: { base: 'b' },
      b: { base: 'a' },
    })
    expect(() => compileProtocolSpecDocuments(cycleSpec, { compileExpr })).toThrow(/cycle/)

    const redeclareSchemaSpec = makeBaseSpec({
      base: { schema: { type: 'object' } },
      child: { base: 'base', schema: { type: 'string' } },
    })
    expect(() => compileProtocolSpecDocuments(redeclareSchemaSpec, { compileExpr })).toThrow(
      /may only append assertions/,
    )
  })
})

describe('WireAssertion & spec.constraints', () => {
  it('supports ref with path & when preserving root, each path qualification, boundary codes, and lazy reasonExpression', () => {
    const reasonSpy = vi.fn()
    const compileExpr = createTestCompileExpr(reasonSpy)
    const spec = makeBaseSpec(
      {
        doc: {
          schema: {
            type: 'object',
            allowUnknown: true,
            properties: {
              mode: { type: 'string' },
              header: { type: 'object', allowUnknown: true },
              items: { type: 'array', items: { type: 'object', allowUnknown: true } },
            },
          },
          assertions: [
            {
              ref: 'header-check',
              path: '/header',
              when: toJsonValue({ op: 'eq', path: '/mode', value: 'strict' }),
            },
            {
              path: '/items',
              schema: { type: 'array', items: { type: 'object', allowUnknown: true } },
              reason: 'items must be array',
              each: [
                {
                  path: '/name',
                  check: toJsonValue({ op: 'not_empty', path: '' }),
                  reasonExpression: toJsonValue({ op: 'dynamic_reason', text: 'item name empty' }),
                },
              ],
            },
          ],
        },
      },
      {
        'header-check': [
          {
            path: '/token',
            check: toJsonValue({ op: 'eq', from: 'root', path: '/mode', value: 'strict' }),
            reason: 'token mismatch',
          },
        ],
      },
    )

    const compiled = compileProtocolSpecDocuments(spec, { compileExpr }).doc
    expect(compiled).toBeDefined()
    if (!compiled) {
      return
    }

    validateWireDocument(
      compiled,
      toJsonValue({ mode: 'strict', header: { token: 'abc' }, items: [{ name: 'ok' }] }),
      { direction: Direction.DECODE_RESPONSE },
    )
    expect(reasonSpy).not.toHaveBeenCalled()

    const errPath = getErrorPath(() =>
      validateWireDocument(
        compiled,
        toJsonValue({
          mode: 'strict',
          header: { token: 'abc' },
          items: [{ name: 'ok' }, { name: '' }],
        }),
        { direction: Direction.DECODE_RESPONSE },
      ),
    )
    expect(errPath).toBe('/items/1/name')
    expect(reasonSpy).toHaveBeenCalledTimes(1)

    expect(getWireBoundaryCode(Direction.DECODE_RESPONSE)).toBe(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
    )
    expect(getWireBoundaryCode(Direction.DECODE_EVENT)).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)
    expect(getWireBoundaryCode(Direction.ENCODE_EVENT)).toBe(IssueCode.CONVERSION_REJECTED)
    expect(getWireBoundaryCode(Direction.DECODE_REQUEST)).toBe(IssueCode.INVALID_INPUT)
    expect(getWireBoundaryCode(Direction.DECODE_CLIENT_EVENT)).toBe(IssueCode.INVALID_INPUT)
  })

  it('rejects unreachable constraints, recursive constraints, and propagates reject ProtocolError', () => {
    const compileExpr = createTestCompileExpr()
    const unused = makeBaseSpec(
      { doc: { schema: { type: 'object' } } },
      { orphan: [{ reason: 'never called', check: toJsonValue(true) }] },
    )
    expect(() => compileProtocolSpecDocuments(unused, { compileExpr })).toThrow(/never referenced/)

    const recursive = makeBaseSpec(
      { doc: { schema: { type: 'object' }, assertions: [{ ref: 'loop' }] } },
      { loop: [{ ref: 'loop' }] },
    )
    expect(() => compileProtocolSpecDocuments(recursive, { compileExpr })).toThrow(/recursive/)

    const compiled = compileWireAssertions(
      [
        {
          path: '',
          check: toJsonValue({
            op: 'reject',
            code: IssueCode.INVALID_ASSOCIATION,
            path: '/custom',
            reason: 'custom reject',
          }),
          reason: 'fallback',
        },
      ],
      {
        path: '/assertions',
        inputSchema: { type: 'object' },
        rootSchema: { type: 'object' },
        compileExpr,
      },
    )
    expect(() =>
      evaluateWireAssertions(compiled, toJsonValue({}), toJsonValue({}), {
        direction: Direction.DECODE_EVENT,
      }),
    ).toThrow(
      expect.objectContaining({
        issues: [expect.objectContaining({ code: IssueCode.INVALID_ASSOCIATION, path: '/custom' })],
      }),
    )
  })
})

describe('StreamBudget, TextTracker, verifyArrayPrefix & DeliveryRangeTracker', () => {
  it('tracks transactional budget staging, commit, rollback, constrain, sticky failure, and sequence trimming', () => {
    const budget = new StreamBudget({ ...createDefaultLimits(), stateItems: 4, bufferBytes: 200 })
    budget.constrain({ ...createDefaultLimits(), stateItems: 3, bufferBytes: 180 })
    const seq = new SequenceTracker(10)
    budget.bindSequence(seq)
    seq.accept(1n, 'a')
    seq.accept(2n, 'b')
    seq.accept(3n, 'c')

    budget.stageItems(2)
    budget.stageBytes(20)
    budget.commit()
    expect(budget.getSnapshot().committedItems).toBe(2)
    expect(seq.size()).toBeLessThanOrEqual(2)

    budget.stageBytes(500)
    budget.rollback()
    expect(budget.getSnapshot().isFailed).toBe(false)

    budget.stageItems(5)
    expect(getErrorCode(() => budget.check())).toBe(IssueCode.LIMIT_EXCEEDED)
    expect(budget.getSnapshot().isFailed).toBe(true)
    budget.release()
    expect(getErrorCode(() => budget.check())).toBe(IssueCode.LIMIT_EXCEEDED)
  })

  it('verifies append-only text prefixes via streaming SHA-256 and detects array prefix changes', () => {
    const tracker = new TextTracker()
    tracker.appendDelta('Hello, ')
    expect(tracker.applySnapshotSuffix('Hello, world!')).toBe('world!')
    const copy = tracker.clone()
    expect(copy.byteLength).toBe(tracker.byteLength)
    expect(getErrorCode(() => tracker.applySnapshotSuffix('Hello'))).toBe(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
    )
    expect(getErrorCode(() => tracker.applySnapshotSuffix('Jello, world!'))).toBe(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
    )

    expect(
      verifyArrayPrefix(
        [toJsonValue(1), toJsonValue({ a: 2 })],
        [toJsonValue(1.0), toJsonValue({ a: 2.0 }), toJsonValue('x')],
      ),
    ).toBe(2)
    expect(
      getErrorCode(() => verifyArrayPrefix([toJsonValue(1), toJsonValue(2)], [toJsonValue(1)])),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)
    expect(
      getErrorCode(() =>
        verifyArrayPrefix([toJsonValue(1), toJsonValue(2)], [toJsonValue(1), toJsonValue(3)]),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)
  })

  it('projects delivery coordinate ranges across edits and preserves surrogate-pair boundaries', () => {
    expect(findUnchangedTextEdges('😀abc', '😀xyz')).toEqual({ prefix: 2, suffix: 0 })
    expect(findUnchangedTextEdges('abc😀', 'xyz😀')).toEqual({ prefix: 0, suffix: 2 })

    const ranges = new DeliveryRangeTracker()
    ranges.observeFrame(
      [{ key: 'k', text: 'hello world', mode: 'snapshot', path: '/t' }],
      [{ key: 'k', text: 'hi world', mode: 'snapshot', path: '/t' }],
      [{ key: 'k', id: 'r1', start: 6, end: 11, path: '/r' }],
      [{ key: 'k', id: 'r1', start: 3, end: 8, path: '/r' }],
    )
    ranges.commit()
    expect(ranges.projectRange('k', 6, 11)).toEqual({ start: 3, end: 8 })
    expect(getErrorCode(() => ranges.projectRange('k', 1, 5))).toBe(IssueCode.CONVERSION_REJECTED)
    expect(getErrorCode(() => ranges.projectRange('k', 0, 99))).toBe(IssueCode.INVALID_ASSOCIATION)

    ranges.observeText(
      'k',
      { key: 'k', text: 'hello world!', mode: 'snapshot', path: '/t' },
      { key: 'k', text: 'hi world!', mode: 'snapshot', path: '/t' },
    )
    ranges.abort()
    expect(getErrorCode(() => ranges.projectRange('k', 11, 12))).toBe(IssueCode.INVALID_ASSOCIATION)
  })
})

describe('WireStreamValidator lifecycle', () => {
  it('runs placeholder replacement, sealing, requireSealedPayload, contiguousKeys, and child-before-parent auto-finish', () => {
    const compiled = compileProtocolStreamSpec(makeToolStreamSpec(), {
      compileExpr: createTestCompileExpr(),
    })
    const validator = new WireStreamValidator(compiled, { direction: Direction.DECODE_EVENT })

    validator.consumeFrame(toJsonValue({ type: 'start', response_id: 'resp_1', sequence: 0 }))
    expect(validator.getStateSlots().phase?.raw).toBe('"started"')

    validator.consumeFrame(
      toJsonValue({
        type: 'tool_start',
        response_id: 'resp_1',
        sequence: 1,
        item_index: 0,
        call_id: 'call_1',
        arguments: '{}',
      }),
    )
    validator.consumeFrame(
      toJsonValue({
        type: 'tool_append',
        response_id: 'resp_1',
        sequence: 2,
        item_index: 0,
        delta: '{"city":"Tokyo"}',
      }),
    )
    validator.consumeFrame(
      toJsonValue({
        type: 'tool_snapshot',
        response_id: 'resp_1',
        sequence: 3,
        item_index: 0,
        arguments: '{"city":"Tokyo"}',
      }),
    )
    validator.consumeFrame(
      toJsonValue({
        type: 'part_start',
        response_id: 'resp_1',
        sequence: 4,
        item_index: 0,
        part_index: 0,
        part_ordinal: 0,
      }),
    )
    expect(validator.frameClass).toBe(StreamFrameClass.GENERATED)
    validator.consumeFrame(
      toJsonValue({
        type: 'part_append',
        response_id: 'resp_1',
        sequence: 5,
        item_index: 0,
        part_index: 0,
        delta: 'Hi ',
      }),
    )
    validator.consumeFrame(
      toJsonValue({
        type: 'part_snapshot',
        response_id: 'resp_1',
        sequence: 6,
        item_index: 0,
        part_index: 0,
        text: 'Hi there',
      }),
    )
    validator.consumeFrame(
      toJsonValue({
        type: 'batch_parts',
        response_id: 'resp_1',
        sequence: 7,
        parts: [{ item_index: 0, part_index: 1, part_ordinal: 1 }],
      }),
    )
    validator.consumeFrame(
      toJsonValue({ type: 'tool_finish', response_id: 'resp_1', sequence: 8, item_index: 0 }),
    )
    validator.consumeFrame(toJsonValue({ type: 'done', response_id: 'resp_1', sequence: 9 }))
    expect(() => validator.finishStream()).not.toThrow()
    validator.release()

    const badBatch = createStartedToolValidator(compiled, 'resp_b', 'call_b')
    expect(
      getErrorPath(() =>
        badBatch.consumeFrame(
          toJsonValue({
            type: 'batch_parts',
            response_id: 'resp_b',
            sequence: 2,
            parts: [{ item_index: 0, part_index: 0, part_ordinal: 5 }],
          }),
        ),
      ),
    ).toBe('/parts/0/part_ordinal')
  })

  it('rejects truncated EOF, bad sequence, mutated responseId, unsealed finish, post-seal mutation, shortening snapshot, state rollback, and budget overflow', () => {
    const compiled = compileProtocolStreamSpec(makeToolStreamSpec(), {
      compileExpr: createTestCompileExpr(),
    })

    // 1. Truncated EOF before terminal
    const truncated = new WireStreamValidator(compiled)
    truncated.consumeFrame(toJsonValue({ type: 'start', response_id: 'r1', sequence: 0 }))
    expect(getErrorCode(() => truncated.finishStream())).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 2. Out-of-order sequence
    const badSeq = new WireStreamValidator(compiled)
    badSeq.consumeFrame(toJsonValue({ type: 'start', response_id: 'r1', sequence: 2 }))
    expect(
      getErrorCode(() =>
        badSeq.consumeFrame(toJsonValue({ type: 'done', response_id: 'r1', sequence: 2 })),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 3. Mutated responseId
    const badResp = new WireStreamValidator(compiled)
    badResp.consumeFrame(toJsonValue({ type: 'start', response_id: 'r1', sequence: 0 }))
    expect(
      getErrorCode(() =>
        badResp.consumeFrame(toJsonValue({ type: 'done', response_id: 'r2', sequence: 1 })),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 4. Unsealed requireSealedPayload
    const unsealed = createStartedToolValidator(compiled)
    expect(
      getErrorCode(() =>
        unsealed.consumeFrame(
          toJsonValue({ type: 'tool_finish', response_id: 'r1', sequence: 2, item_index: 0 }),
        ),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 5. Post-seal mutation
    const postSeal = createStartedToolValidator(compiled)
    postSeal.consumeFrame(
      toJsonValue({
        type: 'tool_snapshot',
        response_id: 'r1',
        sequence: 2,
        item_index: 0,
        arguments: '{"ok":true}',
      }),
    )
    expect(
      getErrorCode(() =>
        postSeal.consumeFrame(
          toJsonValue({
            type: 'tool_append',
            response_id: 'r1',
            sequence: 3,
            item_index: 0,
            delta: ' ',
          }),
        ),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 6. Shortening text snapshot
    const shortenText = createStartedToolValidator(compiled)
    shortenText.consumeFrame(
      toJsonValue({
        type: 'part_start',
        response_id: 'r1',
        sequence: 2,
        item_index: 0,
        part_index: 0,
        part_ordinal: 0,
      }),
    )
    shortenText.consumeFrame(
      toJsonValue({
        type: 'part_append',
        response_id: 'r1',
        sequence: 3,
        item_index: 0,
        part_index: 0,
        delta: 'abcdef',
      }),
    )
    expect(
      getErrorCode(() =>
        shortenText.consumeFrame(
          toJsonValue({
            type: 'part_snapshot',
            response_id: 'r1',
            sequence: 4,
            item_index: 0,
            part_index: 0,
            text: 'abc',
          }),
        ),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    // 7. Uncommitted state_update rollback on mid-frame assertion failure
    const rollback = new WireStreamValidator(compiled)
    rollback.consumeFrame(toJsonValue({ type: 'start', response_id: 'r1', sequence: 0 }))
    expect(rollback.getStateSlots().phase?.raw).toBe('"started"')
    expect(
      getErrorCode(() =>
        rollback.consumeFrame(
          toJsonValue({
            type: 'state_and_fail_assert',
            response_id: 'r1',
            sequence: 1,
            must_be_ok: false,
          }),
        ),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)
    expect(rollback.getStateSlots().phase?.raw).toBe('"started"')

    // 8. StreamBudget overflow
    const tightBudget = new StreamBudget({ ...createDefaultLimits(), bufferBytes: 12 })
    const budgeted = new WireStreamValidator(compiled, { budget: tightBudget })
    expect(
      getErrorCode(() =>
        budgeted.consumeFrame(
          toJsonValue({ type: 'start', response_id: 'response_overflow', sequence: 0 }),
        ),
      ),
    ).toBe(IssueCode.LIMIT_EXCEEDED)
    expect(tightBudget.getSnapshot().isFailed).toBe(true)
  })

  it('rejects shortening array snapshot and non-contiguous keys on stream_finish', () => {
    const arrayStream: ProtocolStreamSpec = {
      discriminator: '/type',
      responseId: '/id',
      lifecycle: { eof: 'require_terminal', openEntities: 'finish' },
      namespaces: { items: { keyType: 'integer', contiguousKeys: true, keyPath: '/idx' } },
      entities: {
        list_item: {
          namespace: 'items',
          payload: 'json',
          payloadSchema: { type: 'array', items: { type: 'string' } },
        },
      },
      events: {
        start: [{ action: 'stream_start' }],
        item_start: [{ action: 'entity_start', entity: 'list_item', key: { path: '/idx' } }],
        item_snap: [
          {
            action: 'entity_snapshot',
            entity: 'list_item',
            key: { path: '/idx' },
            payload: { path: '/values' },
            encoding: 'value',
          },
        ],
        done: [{ action: 'stream_finish' }],
      },
    }
    const compiled = compileProtocolStreamSpec(arrayStream, {
      compileExpr: createTestCompileExpr(),
    })

    const shortArrayValidator = new WireStreamValidator(compiled)
    shortArrayValidator.consumeFrame(toJsonValue({ type: 'start', id: 'r1' }))
    shortArrayValidator.consumeFrame(toJsonValue({ type: 'item_start', id: 'r1', idx: 0 }))
    shortArrayValidator.consumeFrame(
      toJsonValue({ type: 'item_snap', id: 'r1', idx: 0, values: ['a', 'b'] }),
    )
    expect(
      getErrorCode(() =>
        shortArrayValidator.consumeFrame(
          toJsonValue({ type: 'item_snap', id: 'r1', idx: 0, values: ['a'] }),
        ),
      ),
    ).toBe(IssueCode.UPSTREAM_CONTRACT_VIOLATION)

    const gapKeys = new WireStreamValidator(compiled)
    gapKeys.consumeFrame(toJsonValue({ type: 'start', id: 'r1' }))
    gapKeys.consumeFrame(toJsonValue({ type: 'item_start', id: 'r1', idx: 1 }))
    gapKeys.consumeFrame(toJsonValue({ type: 'item_snap', id: 'r1', idx: 1, values: [] }))
    expect(getErrorCode(() => gapKeys.consumeFrame(toJsonValue({ type: 'done', id: 'r1' })))).toBe(
      IssueCode.UPSTREAM_CONTRACT_VIOLATION,
    )
  })
})
