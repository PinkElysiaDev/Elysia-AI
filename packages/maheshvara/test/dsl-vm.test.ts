import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  compileProtocolSpecDocuments,
  compileToVmProgram,
  createCompilerScope,
  createDslSpecExpressionCompileHook,
  createEmptyRegionScope,
  createStreamTransactionState,
  DEFAULT_LIMITS,
  Direction,
  DSL_OPERATION_CATALOG,
  DSL_REGION,
  DslCompiler,
  DslOp,
  DslPermission,
  evaluateVmProgram,
  formatCompactRead,
  IssueCode,
  ProtocolError,
  type ProtocolSpec,
  parseCompactRead,
  parseDslExpression,
  parseRawJsonValue,
  VmOpcode,
  VmRuntime,
  validateOwnerRegions,
} from '../src/index.ts'

const EAPI_PACKAGES_DIR = 'D:/DevProjects/Elysia-API/Elysia-Api/backend/protocol/builtin/packages'
const EAPI_PACKAGE_NAMES = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'google-generate-content',
] as const

const RAW_VALUE_SPEC_KEYS: ReadonlySet<string> = new Set([
  'when',
  'check',
  'reasonExpression',
  'discriminatorValue',
  'responseIdValue',
  'value',
  'initial',
  'key',
])

const DSL_IF_THEN_KEY = 'then'

function toJsonValue(value: unknown) {
  return parseRawJsonValue(JSON.stringify(value))
}

function buildDslIf(when: unknown, consequent: unknown, otherwise?: unknown) {
  const entries: [string, unknown][] = [
    ['op', 'if'],
    ['when', when],
    [DSL_IF_THEN_KEY, consequent],
  ]
  if (otherwise !== undefined) {
    entries.push(['otherwise', otherwise])
  }
  return Object.fromEntries(entries)
}

function evaluateDslJson(
  expr: unknown,
  input: unknown,
  options: Parameters<typeof compileToVmProgram>[2] & {
    context?: unknown
    stateSlots?: unknown[]
    streamTransaction?: ReturnType<typeof createStreamTransactionState>
    runtime?: Parameters<typeof evaluateVmProgram>[1]['runtime']
    nativeCapture?: Parameters<typeof evaluateVmProgram>[1]['nativeCapture']
    limits?: typeof DEFAULT_LIMITS
  } = {},
): unknown {
  const program = compileToVmProgram(toJsonValue(expr), '/expr', options)
  const raw = evaluateVmProgram(program, {
    input: toJsonValue(input),
    context: options.context !== undefined ? toJsonValue(options.context) : undefined,
    stateSlots: options.stateSlots?.map(toJsonValue),
    streamTransaction: options.streamTransaction,
    runtime: options.runtime,
    nativeCapture: options.nativeCapture,
    limits: options.limits,
  })
  return raw.raw === '' ? undefined : JSON.parse(raw.raw)
}

function decodeSpecJson(rawText: string): ProtocolSpec {
  const parsed = JSON.parse(rawText) as Record<string, unknown>
  const convertRawValues = (node: unknown, isInProperties = false): unknown => {
    if (node === null || typeof node !== 'object') {
      return node
    }
    if (Array.isArray(node)) {
      return node.map((item) => convertRawValues(item, false))
    }
    const record = node as Record<string, unknown>
    const converted: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(record)) {
      if (isInProperties) {
        converted[entryKey] = convertRawValues(entryValue, false)
        continue
      }
      if (
        entryKey === 'properties' &&
        'type' in record &&
        entryValue !== null &&
        typeof entryValue === 'object' &&
        !Array.isArray(entryValue)
      ) {
        converted[entryKey] = convertRawValues(entryValue, true)
        continue
      }
      if (RAW_VALUE_SPEC_KEYS.has(entryKey)) {
        const isStructuredKey =
          entryKey === 'key' &&
          (typeof entryValue === 'string' ||
            (entryValue !== null &&
              typeof entryValue === 'object' &&
              'path' in (entryValue as Record<string, unknown>)))
        converted[entryKey] = isStructuredKey
          ? convertRawValues(entryValue, false)
          : entryValue === undefined
            ? undefined
            : toJsonValue(entryValue)
      } else if (entryKey === 'enum' && Array.isArray(entryValue)) {
        converted[entryKey] = entryValue.map(toJsonValue)
      } else if (
        (entryKey === 'expressions' || entryKey === 'updates') &&
        entryValue !== null &&
        typeof entryValue === 'object'
      ) {
        const mapped: Record<string, unknown> = {}
        for (const [subKey, subValue] of Object.entries(entryValue as Record<string, unknown>)) {
          mapped[subKey] = toJsonValue(subValue)
        }
        converted[entryKey] = mapped
      } else {
        converted[entryKey] = convertRawValues(entryValue, false)
      }
    }
    return converted
  }
  return convertRawValues(parsed) as ProtocolSpec
}

describe('DSL 3 catalog, parser, and compact shorthands', () => {
  it('registers all 84 authoritative DSL 3 operations', () => {
    expect(DSL_OPERATION_CATALOG).toHaveLength(84)
    const names = new Set(DSL_OPERATION_CATALOG.map((info) => info.name))
    expect(names.has(DslOp.READ)).toBe(true)
    expect(names.has(DslOp.REF)).toBe(true)
    expect(names.has(DslOp.CHECK_LINKS)).toBe(true)
    expect(names.has(DslOp.GROUP_RUNS)).toBe(true)
    expect(names.has(DslOp.TRACK_TOOL)).toBe(true)
    expect(names.has(DslOp.REQUIRE_DISPOSITION)).toBe(true)
  })

  it('parses and formats compact read shorthands across all 7 scopes', () => {
    const cases = [
      '$input/messages/0/content',
      '$root',
      '$item/text',
      '$context/requestId',
      '$runtime/scope/model',
      '$state/seen/0',
      '$binding/foo~1bar~0baz/value',
    ]
    for (const shorthand of cases) {
      const parsed = parseCompactRead(shorthand)
      expect(parsed.op).toBe('read')
      expect(parsed.isCompactRead).toBe(true)
      expect(formatCompactRead(parsed)).toBe(shorthand)
    }
    expect(() => parseCompactRead('$binding')).toThrow(ProtocolError)
    expect(() => parseCompactRead('$unknown/a')).toThrow(ProtocolError)
    expect(() => parseCompactRead('$input/bad~2escape')).toThrow(ProtocolError)
  })

  it('rejects unknown JSON keys, disallowed fields per op, and missing required fields', () => {
    expect(() => parseDslExpression(toJsonValue({ op: 'omit', extra: true }))).toThrow(
      ProtocolError,
    )
    expect(() =>
      parseDslExpression(toJsonValue({ op: 'not', source: '$input', policy: 'bad' })),
    ).toThrow(ProtocolError)
    expect(() =>
      parseDslExpression(toJsonValue({ op: 'let', name: 'x', source: '$input' })),
    ).toThrow(ProtocolError)
    expect(() =>
      parseDslExpression(toJsonValue({ op: 'read', from: 'input', name: 'bad', path: '' })),
    ).toThrow(ProtocolError)
  })
})

describe('DSL 3 compiler: refs, exhaustiveness, runtime allowlist, and regional proofs', () => {
  it('enforces acyclic memoized refs and 100% reachability', () => {
    const cyclic = new DslCompiler({
      references: {
        a: toJsonValue({ op: 'ref', ref: 'b' }),
        b: toJsonValue({ op: 'ref', ref: 'a' }),
      },
    })
    expect(() => cyclic.compile(toJsonValue({ op: 'ref', ref: 'a' }), '/expr')).toThrow(
      /recursive/i,
    )

    const unused = new DslCompiler({
      references: {
        used: toJsonValue('$input/a'),
        dead: toJsonValue('$input/b'),
      },
    })
    unused.compile(toJsonValue({ op: 'ref', ref: 'used' }), '/expr')
    expect(() => unused.assertAllExpressionsReachable()).toThrow(/unused/i)
  })

  it('checks enum exhaustiveness when otherwise is omitted', () => {
    const compiler = new DslCompiler()
    const scope = createCompilerScope({
      input: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: [toJsonValue('a'), toJsonValue('b')] },
        },
      },
    })
    expect(() =>
      compiler.compile(
        toJsonValue({
          op: 'choose',
          source: '$input/mode',
          cases: { a: { op: 'literal', value: 1 } },
        }),
        '/expr',
        scope,
      ),
    ).toThrow(/no branch: b/i)

    expect(() =>
      compiler.compile(
        toJsonValue({
          op: 'enum',
          source: '$input/mode',
          values: { a: 1 },
        }),
        '/expr',
        scope,
      ),
    ).toThrow(/no branch: b/i)
  })

  it('enforces $runtime/... allowlist and permissions', () => {
    const compiler = new DslCompiler()
    expect(() => compiler.compile(toJsonValue('$runtime/scope/model'), '/expr')).toThrow(
      ProtocolError,
    )

    const permScope = createCompilerScope({ permissions: DslPermission.CAN_READ_RUNTIME })
    expect(() =>
      compiler.compile(toJsonValue('$runtime/scope/model'), '/expr', permScope),
    ).not.toThrow()
    expect(() => compiler.compile(toJsonValue('$runtime/secret/key'), '/expr', permScope)).toThrow(
      /unknown runtime metadata/i,
    )
  })

  it('proves walk/visit/recur/with_input/capture_native/reject regional contracts', () => {
    const compiler = new DslCompiler({ isPackageRegions: true })
    const coreScope = createCompilerScope({
      coreInput: 'Request',
      regions: createEmptyRegionScope(),
    })

    const validCoreWalk = compiler.compile(
      toJsonValue({
        op: 'walk',
        region: DSL_REGION.CORE,
        source: '$input/content',
        body: buildDslIf(
          { op: 'equal', items: ['$item/kind', { op: 'literal', value: 'bad' }] },
          {
            op: 'reject',
            scope: 'node',
            region: 'core',
            path: '/content',
            reason: 'disallowed node',
            diagnostic: { code: IssueCode.CONVERSION_REJECTED, stage: 'evaluate' },
          },
          {
            op: 'recur',
            region: DSL_REGION.CORE,
            source: '$item/children',
          },
        ),
      }),
      '/expr',
      coreScope,
    )
    expect(validCoreWalk.region?.kind).toBe('core')

    expect(() =>
      compiler.compile(
        toJsonValue({
          op: 'walk',
          region: DSL_REGION.CORE,
          source: '$input/content',
          body: {
            op: 'with_input',
            source: '$item',
            body: { op: 'recur', region: DSL_REGION.CORE, source: '$input/children' },
          },
        }),
        '/expr',
        coreScope,
      ),
    ).toThrow(/rebound input/i)

    expect(() =>
      compiler.compile(
        toJsonValue({
          op: 'walk',
          region: DSL_REGION.CORE,
          source: '$input/content',
          body: buildDslIf(
            { op: 'exists', source: '$root/metadata' },
            {
              op: 'reject',
              scope: 'node',
              region: 'core',
              path: '/content',
              reason: 'bad',
              diagnostic: { code: IssueCode.CONVERSION_REJECTED, stage: 'evaluate' },
            },
            { op: 'literal', value: [] },
          ),
        }),
        '/expr',
        coreScope,
      ),
    ).toThrow(/outside its Core2 node region/i)

    const wireScope = createCompilerScope({
      isWireContract: true,
      permissions: DslPermission.CAN_CAPTURE_WIRE,
    })
    const captured = compiler.compile(
      toJsonValue({ op: 'capture_native', region: DSL_REGION.WIRE, source: '$input/extra' }),
      '/expr',
      wireScope,
    )
    expect(captured.region?.hasRetainedWire).toBe(true)

    expect(
      validateOwnerRegions(Direction.ENCODE_RESPONSE, 'metadata', ['/metadata', '/content'], '/e'),
    ).toEqual(['/metadata', '/content'])
    expect(() =>
      validateOwnerRegions(Direction.ENCODE_RESPONSE, 'metadata', ['/content', '/metadata'], '/e'),
    ).toThrow(ProtocolError)
  })
})

describe('DSL 3 runtime operations & bytecode VM', () => {
  it('fuses leaf-read predicates and equality into peephole VM opcodes', () => {
    const program = compileToVmProgram(
      toJsonValue(
        buildDslIf(
          { op: 'equal', items: ['$input/role', { op: 'literal', value: 'user' }] },
          '$input/text',
          { op: 'literal', value: 'other' },
        ),
      ),
      '/expr',
    )
    expect(program.code.some((instr) => instr.op === VmOpcode.EQUAL_LEAVES_BRANCH)).toBe(true)
    const raw = evaluateVmProgram(program, { input: toJsonValue({ role: 'user', text: 'hi' }) })
    expect(JSON.parse(raw.raw)).toBe('hi')
  })

  it('handles checked int64 integer arithmetic, overflow, div-by-zero, and lossless cast', () => {
    expect(
      evaluateDslJson(
        {
          op: 'integer',
          operation: 'add',
          items: ['$input/a', '$input/b', 3].map((item) =>
            typeof item === 'number' ? { op: 'literal', value: item } : item,
          ),
        },
        { a: 10, b: -4 },
      ),
    ).toBe(9)
    expect(
      evaluateDslJson(
        {
          op: 'integer',
          operation: 'divide',
          items: [
            { op: 'literal', value: -7 },
            { op: 'literal', value: 2 },
          ],
        },
        {},
      ),
    ).toBe(-3)
    expect(() =>
      evaluateDslJson(
        {
          op: 'integer',
          operation: 'divide',
          items: [
            { op: 'literal', value: 1 },
            { op: 'literal', value: 0 },
          ],
        },
        {},
      ),
    ).toThrow(/zero/i)
    expect(() => {
      const program = compileToVmProgram(
        parseRawJsonValue(
          '{"op":"integer","operation":"add","items":[{"op":"literal","value":9223372036854775807},{"op":"literal","value":1}]}',
        ),
        '/expr',
      )
      evaluateVmProgram(program, { input: toJsonValue({}) })
    }).toThrow(/overflow/i)

    expect(
      evaluateDslJson({ op: 'cast', source: { op: 'literal', value: '42' }, to: 'integer' }, {}),
    ).toBe(42)
    expect(
      evaluateDslJson({ op: 'cast', source: { op: 'literal', value: true }, to: 'string' }, {}),
    ).toBe('true')
    expect(() =>
      evaluateDslJson({ op: 'cast', source: { op: 'literal', value: '3.5' }, to: 'integer' }, {}),
    ).toThrow(/lossy/i)
    expect(() =>
      evaluateDslJson({ op: 'cast', source: { op: 'literal', value: null }, to: 'string' }, {}),
    ).toThrow(/null/i)
  })

  it('supports merge, merge_deep conflicts, entries preserve, from_entries, check_fields, group_runs', () => {
    expect(() =>
      evaluateDslJson(
        {
          op: 'merge_deep',
          items: [
            { op: 'literal', value: { a: { x: 1 } } },
            { op: 'literal', value: { a: { x: 1 } } },
          ],
        },
        {},
      ),
    ).toThrow(/conflict/i)
    expect(
      evaluateDslJson(
        {
          op: 'merge_deep',
          items: [
            { op: 'literal', value: { a: { x: 1 } } },
            { op: 'literal', value: { a: { y: 2 } } },
          ],
        },
        {},
      ),
    ).toEqual({ a: { x: 1, y: 2 } })

    const preserved = evaluateDslJson(
      { op: 'entries', policy: 'preserve', source: '$input' },
      { b: 1, a: 2 },
    )
    expect(preserved).toEqual([
      { key: 'b', value: 1 },
      { key: 'a', value: 2 },
    ])

    expect(
      evaluateDslJson(
        {
          op: 'from_entries',
          policy: 'identical',
          source: {
            op: 'literal',
            value: [
              { key: 'k', value: 1 },
              { key: 'k', value: 1 },
            ],
          },
        },
        {},
      ),
    ).toEqual({ k: 1 })
    expect(() =>
      evaluateDslJson(
        {
          op: 'from_entries',
          policy: 'reject',
          source: {
            op: 'literal',
            value: [
              { key: 'k', value: 1 },
              { key: 'k', value: 2 },
            ],
          },
        },
        {},
      ),
    ).toThrow(/duplicate/i)

    expect(() =>
      evaluateDslJson(
        {
          op: 'check_fields',
          source: '$input',
          keys: ['ok'],
          prefixes: ['x_'],
          policy: 'leaf',
          onUnknown: {
            code: IssueCode.UNSUPPORTED_CAPABILITY,
            stage: 'wire',
            pathPrefix: '/body',
            reason: 'unknown field',
          },
        },
        { ok: true, x_custom: 1, nested: { bad: 1 } },
      ),
    ).toThrow(/\/body\/nested\/bad/)

    expect(
      evaluateDslJson(
        {
          op: 'group_runs',
          source: '$input',
          when: { op: 'equal', items: ['$item/kind', { op: 'literal', value: 'text' }] },
        },
        [
          { kind: 'text', v: 1 },
          { kind: 'text', v: 2 },
          { kind: 'tool', v: 3 },
          { kind: 'text', v: 4 },
        ],
      ),
    ).toEqual([
      [
        { kind: 'text', v: 1 },
        { kind: 'text', v: 2 },
      ],
      [{ kind: 'tool', v: 3 }],
      [{ kind: 'text', v: 4 }],
    ])
  })

  it('supports string ops: equal_text streaming chunks, split_data_uri, quote_string, matches_charset, has_control, utf16_length', () => {
    expect(
      evaluateDslJson(
        {
          op: 'equal_text',
          items: [
            { op: 'literal', value: ['he', '', 'llo'] },
            { op: 'literal', value: 'hello' },
          ],
        },
        {},
      ),
    ).toBe(true)
    expect(
      evaluateDslJson(
        {
          op: 'equal_text',
          items: [
            { op: 'literal', value: ['he', 'll'] },
            { op: 'literal', value: 'hello' },
          ],
        },
        {},
      ),
    ).toBe(false)
    expect(
      evaluateDslJson({ op: 'split_data_uri', source: '$input' }, 'data:image/png;base64,AAAA'),
    ).toEqual({ data: 'AAAA', kind: 'base64', mime: 'image/png' })
    expect(evaluateDslJson({ op: 'quote_string', source: '$input' }, 'a<b>\n\t"')).toBe(
      '"a<b>\\n\\t\\""',
    )
    expect(
      evaluateDslJson({ op: 'matches_charset', source: '$input', value: 'abc012' }, 'cab1'),
    ).toBe(true)
    expect(evaluateDslJson({ op: 'matches_charset', source: '$input', value: 'abc' }, 'abd')).toBe(
      false,
    )
    expect(evaluateDslJson({ op: 'has_control', source: '$input' }, 'hi\u0000there')).toBe(true)
    expect(evaluateDslJson({ op: 'utf16_length', source: '$input' }, '😀')).toBe(2)
  })

  it('supports check_links with key, unique_group, and Gemini parallel idless fifo_group', () => {
    expect(
      evaluateDslJson({ op: 'check_links', policy: 'key', required: true, source: '$input' }, [
        { kind: 'define', key: 'c1', path: '/0' },
        { kind: 'resolve', key: 'c1', path: '/1' },
      ]),
    ).toBe(true)

    expect(() =>
      evaluateDslJson(
        { op: 'check_links', policy: 'unique_group', required: true, source: '$input' },
        [
          { kind: 'define', group: 'search', path: '/0' },
          { kind: 'define', group: 'search', path: '/1' },
          { kind: 'resolve', group: 'search', path: '/2' },
        ],
      ),
    ).toThrow(/exactly one/i)

    expect(
      evaluateDslJson(
        { op: 'check_links', policy: 'fifo_group', required: true, source: '$input' },
        [
          { kind: 'define', group: 'search', path: '/0' },
          { kind: 'define', group: 'search', path: '/1' },
          { kind: 'resolve', group: 'search', path: '/2' },
          { kind: 'resolve', group: 'search', path: '/3' },
          { kind: 'barrier', path: '/4' },
        ],
      ),
    ).toBe(true)

    expect(() =>
      evaluateDslJson(
        { op: 'check_links', policy: 'fifo_group', required: false, source: '$input' },
        [
          { kind: 'define', group: 'search', path: '/0' },
          { kind: 'barrier', path: '/1' },
        ],
      ),
    ).toThrow(/pending links/i)
  })

  it('supports check_usage, merge_usage, and lexical indexes', () => {
    const merged = evaluateDslJson(
      {
        op: 'merge_usage',
        items: [
          {
            op: 'literal',
            value: {
              input: { count: 10, origin: 'observed' },
              output: { count: 5, origin: 'observed' },
            },
          },
          {
            op: 'literal',
            value: { output: { count: 8, origin: 'observed' } },
          },
        ],
      },
      {},
    ) as Record<string, { count: number }>
    expect(merged.input?.count).toBe(10)
    expect(merged.output?.count).toBe(8)
    expect(merged.total?.count).toBe(18)

    expect(
      evaluateDslJson(
        {
          op: 'with_index',
          name: 'seen',
          keyMode: 'raw_json',
          policy: 'reject',
          body: {
            op: 'array',
            items: [
              {
                op: 'remember',
                name: 'seen',
                source: { op: 'literal', value: 'a' },
                body: { op: 'literal', value: 1 },
              },
              {
                op: 'recall',
                name: 'seen',
                source: { op: 'literal', value: 'a' },
                policy: 'reject',
              },
              { op: 'index_size', name: 'seen' },
              { op: 'forget', name: 'seen', source: { op: 'literal', value: 'a' } },
              { op: 'index_size', name: 'seen' },
            ],
          },
        },
        {},
      ),
    ).toEqual([1, 1, 1, true, 0])
  })

  it('supports stream transaction primitives on shared StreamTransactionState', () => {
    const tx = createStreamTransactionState()
    const scope = createCompilerScope({
      permissions:
        DslPermission.CAN_USE_STREAM_PRIMITIVES |
        DslPermission.CAN_WRITE_STREAM_INDEXES |
        DslPermission.CAN_READ_OUTPUT_STREAM,
    })

    expect(
      evaluateDslJson(
        {
          op: 'resolve_item',
          source: { op: 'literal', value: { itemId: 'i1', callId: 'c1', index: 0 } },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toEqual({ key: 'item:i1' })

    expect(
      evaluateDslJson(
        {
          op: 'track_text',
          name: 't',
          policy: 'snapshot',
          source: { op: 'literal', value: 'item:i1' },
          body: { op: 'literal', value: 'hel' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('hel')
    expect(
      evaluateDslJson(
        {
          op: 'track_text',
          name: 't',
          policy: 'snapshot',
          source: { op: 'literal', value: 'item:i1' },
          body: { op: 'literal', value: 'hello' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('lo')

    expect(
      evaluateDslJson(
        {
          op: 'track_tool',
          name: 'args',
          source: { op: 'literal', value: 'item:i1' },
          body: {
            op: 'literal',
            value: {
              kind: 'json',
              callId: 'c1',
              text: '{"a":',
              snapshot: false,
              done: false,
              emit: false,
            },
          },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('')
    expect(
      evaluateDslJson(
        {
          op: 'track_tool',
          name: 'args',
          source: { op: 'literal', value: 'item:i1' },
          body: {
            op: 'literal',
            value: {
              kind: 'json',
              callId: 'c1',
              text: '1}',
              snapshot: false,
              done: true,
              emit: true,
            },
          },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('{"a":1}')

    expect(
      evaluateDslJson(
        {
          op: 'track_tool',
          name: 'snapArgs',
          source: { op: 'literal', value: 'item:i1' },
          body: {
            op: 'literal',
            value: {
              kind: 'json',
              callId: 'c2',
              text: '{"x":2}',
              snapshot: true,
              done: true,
              emit: true,
            },
          },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('{"x":2}')
    expect(
      evaluateDslJson(
        {
          op: 'track_tool',
          name: 'snapArgs',
          source: { op: 'literal', value: 'item:i1' },
          body: {
            op: 'literal',
            value: {
              kind: 'json',
              callId: 'c2',
              text: '{"x":2}',
              snapshot: true,
              done: true,
              emit: true,
            },
          },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('')

    expect(
      evaluateDslJson(
        {
          op: 'track_array',
          name: 'arr',
          policy: 'snapshot',
          source: { op: 'literal', value: 'item:i1' },
          body: { op: 'literal', value: [1, 2] },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toEqual([1, 2])
    expect(
      evaluateDslJson(
        {
          op: 'track_array',
          name: 'arr',
          policy: 'snapshot',
          source: { op: 'literal', value: 'item:i1' },
          body: { op: 'literal', value: [1, 2, 3] },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toEqual([3])

    expect(
      evaluateDslJson(
        {
          op: 'buffer_text',
          name: 'buf',
          operation: 'append',
          source: { op: 'literal', value: 'item:i1' },
          body: { op: 'literal', value: 'abc' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('abc')
    expect(
      evaluateDslJson(
        {
          op: 'buffer_text',
          name: 'buf',
          operation: 'read',
          source: { op: 'literal', value: 'item:i1' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe('abc')
    expect(
      evaluateDslJson(
        {
          op: 'buffer_text',
          name: 'buf',
          operation: 'length',
          source: { op: 'literal', value: 'item:i1' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBe(3)
    expect(
      evaluateDslJson(
        {
          op: 'buffer_text',
          name: 'buf',
          operation: 'release',
          source: { op: 'literal', value: 'item:i1' },
        },
        {},
        { scope, streamTransaction: tx },
      ),
    ).toBeUndefined()
  })

  it('enforces EvaluationBudget step limit', () => {
    const program = compileToVmProgram(
      toJsonValue({ op: 'map', source: '$input', body: '$item' }),
      '/expr',
    )
    const runtime = new VmRuntime(program, {
      input: toJsonValue([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      limits: { ...DEFAULT_LIMITS, nodes: 5 },
    })
    expect(() => runtime.run()).toThrow(ProtocolError)
  })
})

describe('Real-world EAPI v5 spec.json parity', () => {
  const hasEapiSpecs = existsSync(EAPI_PACKAGES_DIR)

  it.skipIf(!hasEapiSpecs)(
    'compiles all 4 shipped EAPI spec.json documents, constraints, streams, and named expressions with 0 errors',
    () => {
      for (const pkgName of EAPI_PACKAGE_NAMES) {
        const specPath = join(EAPI_PACKAGES_DIR, pkgName, 'spec.json')
        const rawText = readFileSync(specPath, 'utf8')
        const spec = decodeSpecJson(rawText)
        const bridge = createDslSpecExpressionCompileHook({
          spec,
        })
        const compiledDocs = compileProtocolSpecDocuments(spec, {
          compileExpr: bridge.compileExpr,
        })
        expect(Object.keys(compiledDocs).length).toBeGreaterThan(0)
        bridge.assertAllExpressionsReachable('/spec/expressions')
      }
    },
  )
})
