import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGENT_IDENTITY,
  applyContentLayout,
  buildDefaultConversionPolicy,
  CONVERSION_POLICY_SCHEMA_VERSION,
  ContentLayoutOperation,
  ConversionAction,
  ConversionPhase,
  type CoreNode,
  type CoreRequest,
  compileConversion,
  DiagnosticSink,
  Direction,
  encodeStringValue,
  type Identity,
  IssueCode,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  PROTOCOL_DSL_VERSION,
  ProtocolCompiler,
  type ProtocolSpec,
  parseDslExpression,
  parseRawJsonValue,
  protectConversionProvenance,
  resolveConversionForPair,
  verifyCompiledPackage,
} from '../src/index.ts'

function parseTestDsl(rawExpression: unknown) {
  return parseDslExpression(parseRawJsonValue(JSON.stringify(rawExpression)), '/test')
}

const TEST_LAYOUT_LIMITS = {
  depth: 32,
  nodes: 1000,
  mutations: 100,
  stateItems: 256,
  bufferBytes: 65536,
} as const
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
// Compiling and offline-verifying all 4 shipped EAPI v5 packages under v8 coverage exceeds the 5s default.
const GOLDEN_PARITY_TEST_TIMEOUT_MS = 30_000

const REAL_PACKAGES_DIR = 'D:/DevProjects/Elysia-API/Elysia-Api/backend/protocol/builtin/packages'
const REAL_PACKAGE_NAMES = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'google-generate-content',
] as const

const TEST_SOURCE_IDENTITY: Identity = {
  family: 'test-client',
  wireVersion: '1',
  definitionId: 'client-v1',
  revision: '1',
}

const TEST_TARGET_IDENTITY: Identity = {
  family: 'test-upstream',
  wireVersion: '1',
  definitionId: 'upstream-v1',
  revision: '1',
}

function makeSimpleLayoutHooks(predicate: (node: { kind: string; role?: string }) => boolean) {
  return {
    limits: TEST_LAYOUT_LIMITS,
    rootValue: { raw: '{}' },
    evaluateBoolean: (_expr: unknown, input: { raw: string }) => {
      const parsed = JSON.parse(input.raw) as { kind: string; role?: string }
      return predicate(parsed)
    },
    evaluateValue: (expr: unknown, input: { raw: string }) => {
      if (expr && typeof expr === 'object' && 'op' in expr && 'value' in expr) {
        const exprValue = (expr as { value: { raw?: string } }).value
        if (exprValue && typeof exprValue === 'object' && typeof exprValue.raw === 'string') {
          return { raw: exprValue.raw }
        }
        return parseRawJsonValue(JSON.stringify(exprValue))
      }
      const parsed = JSON.parse(input.raw) as { payload?: string }
      const text = typeof parsed.payload === 'string' ? parsed.payload : ''
      return parseRawJsonValue(String(text.length))
    },
    runSteps: () => ({ hasChanges: false }),
  }
}

describe('CoreControls 7 content layouts', () => {
  it('stable_partition hoists system messages and clears native', () => {
    const content: CoreNode[] = [
      { kind: NodeKind.MESSAGE, role: encodeStringValue('user'), children: [] },
      { kind: NodeKind.MESSAGE, role: encodeStringValue('system'), children: [] },
      { kind: NodeKind.MESSAGE, role: encodeStringValue('assistant'), children: [] },
      { kind: NodeKind.MESSAGE, role: encodeStringValue('system'), children: [] },
    ]
    const hooks = makeSimpleLayoutHooks((node) => node.role === 'system')
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.STABLE_PARTITION,
        path: '/content',
        when: parseTestDsl({ op: 'literal', value: true }),
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content.map((node) => node.role?.raw)).toEqual([
      '"system"',
      '"system"',
      '"user"',
      '"assistant"',
    ])
  })

  it('group_runs merges adjacent user message and tool_result roots', () => {
    const content: CoreNode[] = [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('hi') }],
      },
      {
        kind: NodeKind.TOOL_RESULT,
        callId: encodeStringValue('call_1'),
        payload: parseRawJsonValue('{"ok":true}'),
      },
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('assistant'),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('done') }],
      },
    ]
    const hooks = makeSimpleLayoutHooks(
      (node) => node.kind === NodeKind.TOOL_RESULT || node.role === 'user',
    )
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.GROUP_RUNS,
        path: '/content',
        role: 'user',
        when: parseTestDsl({ op: 'literal', value: true }),
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content).toHaveLength(2)
    expect(result.content[0]?.kind).toBe(NodeKind.MESSAGE)
    expect(result.content[0]?.role?.raw).toBe('"user"')
    expect(result.content[0]?.children).toHaveLength(2)
    expect(result.content[0]?.children?.[1]?.kind).toBe(NodeKind.TOOL_RESULT)
  })

  it('combine_children merges contiguous plain containers', () => {
    const content: CoreNode[] = [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('a') }],
      },
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('b') }],
      },
    ]
    const hooks = makeSimpleLayoutHooks((node) => node.role === 'user')
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.COMBINE_CHILDREN,
        path: '/content',
        when: parseTestDsl({ op: 'literal', value: true }),
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content).toHaveLength(1)
    expect(result.content[0]?.children).toHaveLength(2)
  })

  it('merge_text concatenates adjacent text leaves inside a message', () => {
    const content: CoreNode[] = [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [
          { kind: NodeKind.TEXT, payload: encodeStringValue('Hello, ') },
          { kind: NodeKind.TEXT, payload: encodeStringValue('world!') },
        ],
      },
    ]
    const hooks = makeSimpleLayoutHooks((node) => node.kind === NodeKind.TEXT)
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.MERGE_TEXT,
        path: '/content/*/children',
        when: parseTestDsl({ op: 'literal', value: true }),
        text: { measure: parseTestDsl({ op: 'literal', value: 1 }) },
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content[0]?.children).toHaveLength(1)
    expect(result.content[0]?.children?.[0]?.payload?.raw).toBe('"Hello, world!"')
  })

  it('unfold_children splits plain message around selected child', () => {
    const content: CoreNode[] = [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('user'),
        children: [
          { kind: NodeKind.TEXT, payload: encodeStringValue('before') },
          { kind: NodeKind.TOOL_RESULT, callId: encodeStringValue('c1') },
          { kind: NodeKind.TEXT, payload: encodeStringValue('after') },
        ],
      },
    ]
    const hooks = makeSimpleLayoutHooks(
      (node) => node.kind === NodeKind.MESSAGE || node.kind === NodeKind.TOOL_RESULT,
    )
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.UNFOLD_CHILDREN,
        path: '/content',
        when: parseTestDsl({ op: 'literal', value: true }),
        childWhen: parseTestDsl({ op: 'literal', value: true }),
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content).toHaveLength(3)
    expect(result.content[1]?.kind).toBe(NodeKind.TOOL_RESULT)
  })

  it('detach_children moves selected child right after container', () => {
    const content: CoreNode[] = [
      {
        kind: NodeKind.MESSAGE,
        role: encodeStringValue('assistant'),
        id: encodeStringValue('msg_1'),
        children: [
          { kind: NodeKind.TEXT, payload: encodeStringValue('hi') },
          { kind: NodeKind.TOOL_CALL, callId: encodeStringValue('c1') },
        ],
      },
    ]
    const hooks = makeSimpleLayoutHooks(
      (node) => node.kind === NodeKind.MESSAGE || node.kind === NodeKind.TOOL_CALL,
    )
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.DETACH_CHILDREN,
        path: '/content',
        when: parseTestDsl({ op: 'literal', value: true }),
        childWhen: parseTestDsl({ op: 'literal', value: true }),
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content).toHaveLength(2)
    expect(result.content[0]?.children).toHaveLength(1)
    expect(result.content[1]?.kind).toBe(NodeKind.TOOL_CALL)
  })

  it('wrap_nodes wraps selected leaf nodes with role, id, and status', () => {
    const content: CoreNode[] = [{ kind: NodeKind.TOOL_RESULT, callId: encodeStringValue('c1') }]
    const hooks = makeSimpleLayoutHooks((node) => node.kind === NodeKind.TOOL_RESULT)
    const result = applyContentLayout(
      {
        operation: ContentLayoutOperation.WRAP_NODES,
        path: '/content',
        role: 'user',
        when: parseTestDsl({ op: 'literal', value: true }),
        wrapper: {
          id: parseTestDsl({ op: 'literal', value: 'wrap_1' }),
          status: parseTestDsl({ op: 'literal', value: 'completed' }),
        },
      },
      content,
      hooks,
    )
    expect(result.hasChanges).toBe(true)
    expect(result.content[0]?.kind).toBe(NodeKind.MESSAGE)
    expect(result.content[0]?.role?.raw).toBe('"user"')
    expect(result.content[0]?.id?.raw).toBe('"wrap_1"')
    expect(result.content[0]?.status?.raw).toBe('"completed"')
    expect(result.content[0]?.children).toHaveLength(1)
  })
})

describe('ConversionPolicy v2 engine', () => {
  it('protects provenance fields from wire set/remove/transform tampering', () => {
    const before = parseRawJsonValue(
      '{"model":"gpt","source":{"family":"openai"},"signature":"abc"}',
    )
    const forgedSource = parseRawJsonValue(
      '{"model":"gpt","source":{"family":"evil"},"signature":"abc"}',
    )
    expect(() => protectConversionProvenance(before, forgedSource)).toThrow(/protected source/)

    const forgedSig = parseRawJsonValue(
      '{"model":"gpt","source":{"family":"openai"},"signature":"xyz"}',
    )
    expect(() => protectConversionProvenance(before, forgedSig)).toThrow(/protected signature/)

    const benignChange = parseRawJsonValue(
      '{"model":"gpt-4","source":{"family":"openai"},"signature":"abc"}',
    )
    expect(() => protectConversionProvenance(before, benignChange)).not.toThrow()
  })

  it('blocks wire rule trying to forge thoughtSignature or elysia_continuation', () => {
    const compiled = compileConversion({
      schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
      id: 'tamper-policy',
      name: 'Tamper Policy',
      mode: 'compatible',
      rules: [
        {
          id: 'forge-sig',
          order: 10,
          enabled: true,
          phase: ConversionPhase.WIRE,
          match: {},
          action: ConversionAction.SET,
          path: '/elysia_continuation',
          value: encodeStringValue('forged'),
        },
      ],
    })
    const input = parseRawJsonValue('{"model":"m"}')
    expect(() =>
      compiled.transformWire(input, {
        source: TEST_SOURCE_IDENTITY,
        target: TEST_TARGET_IDENTITY,
      }),
    ).toThrow(/protected elysia_continuation/)
  })

  it('distinguishes compatible warning vs strict rejection', () => {
    const rule = {
      id: 'warn-temp',
      order: 10,
      enabled: true,
      phase: ConversionPhase.WIRE,
      match: {},
      action: ConversionAction.WARN,
      path: '/temperature',
      reason: 'temperature ignored',
    } as const
    const compatiblePolicy = compileConversion({
      schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
      id: 'compat',
      name: 'Compat',
      mode: 'compatible',
      rules: [rule],
    })
    const strictPolicy = compileConversion({
      schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
      id: 'strict',
      name: 'Strict',
      mode: 'strict',
      rules: [rule],
    })
    const sink = new DiagnosticSink()
    const compatibleOutput = compatiblePolicy.transformWire(
      parseRawJsonValue('{"temperature":0.5}'),
      { source: TEST_SOURCE_IDENTITY, target: TEST_TARGET_IDENTITY },
      sink,
    )
    expect(compatibleOutput.raw).toBe('{"temperature":0.5}')
    expect(sink.issues()).toHaveLength(1)
    expect(sink.issues()[0]?.code).toBe(IssueCode.CONVERSION_DEGRADED)

    expect(() =>
      strictPolicy.transformWire(parseRawJsonValue('{"temperature":0.5}'), {
        source: TEST_SOURCE_IDENTITY,
        target: TEST_TARGET_IDENTITY,
      }),
    ).toThrow(/temperature ignored/)
  })

  it('merges layers by rule.id and rejects ambiguous equal (phase, order)', () => {
    const base = buildDefaultConversionPolicy()
    const layer1 = {
      ...base,
      id: 'layer-1',
      rules: [
        {
          id: 'r1',
          order: 10,
          enabled: true,
          phase: ConversionPhase.WIRE,
          match: {},
          action: ConversionAction.SET,
          path: '/a',
          value: parseRawJsonValue('1'),
        },
      ],
    }
    const layer2 = {
      ...base,
      id: 'layer-2',
      rules: [
        {
          id: 'r1',
          order: 10,
          enabled: true,
          phase: ConversionPhase.WIRE,
          match: {},
          action: ConversionAction.SET,
          path: '/a',
          value: parseRawJsonValue('2'),
        },
      ],
    }
    const resolved = resolveConversionForPair(undefined, undefined, layer1, layer2)
    const transformed = resolved.transformWire(parseRawJsonValue('{}'), {
      source: TEST_SOURCE_IDENTITY,
      target: TEST_TARGET_IDENTITY,
    })
    expect(transformed.raw).toBe('{"a":2}')

    expect(() =>
      resolveConversionForPair(undefined, undefined, {
        ...base,
        id: 'ambiguous-policy',
        rules: [
          {
            id: 'a',
            order: 5,
            enabled: true,
            phase: ConversionPhase.WIRE,
            match: {},
            action: ConversionAction.SET,
            path: '/x',
            value: parseRawJsonValue('1'),
          },
          {
            id: 'b',
            order: 5,
            enabled: true,
            phase: ConversionPhase.WIRE,
            match: {},
            action: ConversionAction.SET,
            path: '/y',
            value: parseRawJsonValue('2'),
          },
        ],
      }),
    ).toThrow(/ambiguous conversion rule order/)
  })
})

describe('Minimal custom schemaVersion 5 ProtocolPackage', () => {
  it('compiles, executes request/response/stream/models/agent/headers, and passes verifyCompiledPackage', () => {
    const miniSpec: ProtocolSpec = {
      id: 'mini-proto',
      name: 'Mini Protocol',
      version: '1.0.0',
      family: 'mini',
      wireVersion: '1',
      operations: {
        generate: {
          kind: 'generate',
          method: 'POST',
          path: '/v1/generate',
          transport: 'http_json',
          request: 'req',
          response: 'resp',
          auth: { location: 'header', name: 'Authorization', prefix: 'Bearer ' },
        },
        models: {
          kind: 'models',
          method: 'GET',
          path: '/v1/models',
          transport: 'http_json',
          response: 'models-page',
          auth: { location: 'header', name: 'Authorization', prefix: 'Bearer ' },
        },
      },
      documents: {
        req: {
          schema: {
            type: 'object',
            required: ['model'],
            properties: {
              model: { type: 'string' },
              prompt: { type: 'string' },
            },
          },
        },
        resp: {
          schema: {
            type: 'object',
            required: ['text'],
            properties: {
              text: { type: 'string' },
            },
          },
        },
        'models-page': {
          schema: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    }

    const compiler = new ProtocolCompiler()
    const rawPackage = {
      schemaVersion: 5,
      spec: miniSpec,
      mapping: {
        coreVersion: PROTOCOL_CORE_VERSION,
        dslVersion: PROTOCOL_DSL_VERSION,
        native: { preserve: false },
        capabilities: { text: true },
        directions: {
          [Direction.DECODE_REQUEST]: {
            document: 'req',
            program: {
              op: 'object',
              fields: {
                schemaVersion: { op: 'literal', value: PROTOCOL_CORE_VERSION },
                source: {
                  op: 'literal',
                  value: {
                    family: 'mini',
                    wireVersion: '1',
                    definitionId: 'mini-proto',
                    revision: '1.0.0',
                  },
                },
                model: { op: 'read', path: '/model' },
                content: {
                  op: 'array',
                  items: [
                    {
                      op: 'object',
                      fields: {
                        kind: { op: 'literal', value: 'message' },
                        role: { op: 'literal', value: 'user' },
                        children: {
                          op: 'array',
                          items: [
                            {
                              op: 'object',
                              fields: {
                                kind: { op: 'literal', value: 'text' },
                                payload: { op: 'read', path: '/prompt' },
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          [Direction.ENCODE_REQUEST]: {
            document: 'req',
            program: {
              op: 'object',
              fields: {
                model: { op: 'read', path: '/model' },
                prompt: { op: 'read', path: '/content/0/children/0/payload' },
              },
            },
          },
          [Direction.DECODE_RESPONSE]: {
            document: 'resp',
            program: {
              op: 'object',
              fields: {
                schemaVersion: { op: 'literal', value: PROTOCOL_CORE_VERSION },
                source: {
                  op: 'literal',
                  value: {
                    family: 'mini',
                    wireVersion: '1',
                    definitionId: 'mini-proto',
                    revision: '1.0.0',
                  },
                },
                content: {
                  op: 'array',
                  items: [
                    {
                      op: 'object',
                      fields: {
                        kind: { op: 'literal', value: 'message' },
                        role: { op: 'literal', value: 'assistant' },
                        children: {
                          op: 'array',
                          items: [
                            {
                              op: 'object',
                              fields: {
                                kind: { op: 'literal', value: 'text' },
                                payload: { op: 'read', path: '/text' },
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          [Direction.ENCODE_RESPONSE]: {
            document: 'resp',
            program: {
              op: 'object',
              fields: {
                text: { op: 'read', path: '/content/0/children/0/payload' },
              },
            },
          },
        },
        operations: {
          models: {
            decodeModels: {
              op: 'object',
              fields: {
                models: {
                  op: 'map',
                  source: { op: 'read', path: '/data', required: true },
                  body: {
                    op: 'object',
                    fields: {
                      id: { op: 'read', from: 'item', path: '/id', required: true },
                    },
                  },
                },
              },
            },
          },
        },
        headerControls: {
          headers: ['x-beta'],
          program: {
            op: 'object',
            fields: {
              interleavedThinking: {
                op: 'integer',
                operation: 'gt',
                items: [
                  {
                    op: 'length',
                    source: {
                      op: 'filter',
                      source: { op: 'read', path: '/x-beta' },
                      when: {
                        op: 'equal',
                        items: [
                          { op: 'read', from: 'item', path: '' },
                          { op: 'literal', value: 'think' },
                        ],
                      },
                    },
                  },
                  { op: 'literal', value: 0 },
                ],
              },
            },
          },
        },
        agent: {
          thinkingEfforts: ['high'],
          toolResults: 'json',
          parameters: {
            op: 'object',
            fields: {
              max_tokens: { op: 'read', path: '/maxOutputTokens' },
            },
          },
          samples: [
            {
              id: 'agent-disabled',
              preferences: {
                stream: false,
                maxOutputTokens: 256,
                thinkingEnabled: false,
                thinkingEffort: '',
              },
              expected: { max_tokens: 256 },
            },
            {
              id: 'agent-high',
              preferences: {
                stream: false,
                maxOutputTokens: 512,
                thinkingEnabled: true,
                thinkingEffort: 'high',
              },
              expected: { max_tokens: 512 },
            },
          ],
        },
        samples: [
          {
            id: 'req-dec',
            direction: Direction.DECODE_REQUEST,
            input: { model: 'm1', prompt: 'hello' },
            expected: {
              schemaVersion: 2,
              source: {
                family: 'mini',
                wireVersion: '1',
                definitionId: 'mini-proto',
                revision: '1.0.0',
              },
              model: 'm1',
              content: [
                { kind: 'message', role: 'user', children: [{ kind: 'text', payload: 'hello' }] },
              ],
            },
          },
          {
            id: 'resp-enc',
            direction: Direction.ENCODE_RESPONSE,
            input: {
              schemaVersion: 2,
              source: {
                family: 'mini',
                wireVersion: '1',
                definitionId: 'mini-proto',
                revision: '1.0.0',
              },
              content: [
                {
                  kind: 'message',
                  role: 'assistant',
                  children: [{ kind: 'text', payload: 'world' }],
                },
              ],
            },
            expected: { text: 'world' },
          },
        ],
        modelSamples: [
          {
            id: 'models-basic',
            operation: 'models',
            input: { data: [{ id: 'm1' }] },
            expected: { models: [{ id: 'm1' }] },
          },
        ],
      },
    }
    const raw = JSON.stringify(rawPackage)
    const result = compiler.compilePackageRaw(raw)
    expect(result.issues).toEqual([])
    expect(result.compiled).toBeDefined()
    const compiled = result.compiled
    if (!compiled) return

    expect(compiler.getCacheSize()).toBe(1)
    expect(compiler.compilePackageRaw(raw).compiled).toBe(compiled)

    const report = verifyCompiledPackage(compiled)
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)

    const headers = compiled.parseHeaderControls((name) =>
      name === 'x-beta' ? 'foo, think' : undefined,
    )
    expect(headers.isInterleavedThinking).toBe(true)

    const agentRequest: CoreRequest = {
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: AGENT_IDENTITY,
      model: encodeStringValue('m1'),
      content: [],
    }
    const preparedRequest = compiled.buildAgentRequest(agentRequest, {
      stream: false,
      maxOutputTokens: 128,
      thinkingEnabled: false,
      thinkingEffort: '',
    })
    expect(preparedRequest.parameters?.max_tokens?.raw).toBe('128')

    const decodedModels = compiled.decodeModelPage(
      'models',
      parseRawJsonValue('{"data":[{"id":"m2"}]}'),
    )
    expect(decodedModels.models).toEqual([{ id: 'm2' }])
  })
})

describe('Real EAPI v5 built-in packages golden parity', () => {
  const hasRealPackages = existsSync(REAL_PACKAGES_DIR)

  it.skipIf(!hasRealPackages)(
    'compiles all 4 shipped EAPI v5 packages and executes offline verification',
    () => {
      const compiler = new ProtocolCompiler()
      for (const name of REAL_PACKAGE_NAMES) {
        const specRaw = readFileSync(join(REAL_PACKAGES_DIR, name, 'spec.json'), 'utf8')
        const mappingRaw = readFileSync(join(REAL_PACKAGES_DIR, name, 'mapping.json'), 'utf8')
        const compiledResult = compiler.compilePresetFromParts(specRaw, mappingRaw)
        expect(compiledResult.issues, `compile issues for ${name}`).toEqual([])
        const compiled = compiledResult.compiled
        expect(compiled, `compiled instance for ${name}`).toBeDefined()
        if (!compiled) continue

        expect(compiler.compilePresetFromParts(specRaw, mappingRaw).compiled).toBe(compiled)
        expect(compiled.getHash()).toMatch(SHA256_HEX_PATTERN)

        const report = verifyCompiledPackage(compiled)
        const passedCount = report.checks.filter((check) => check.passed).length
        expect(report.issues, `verification issues for ${name}`).toEqual([])
        expect(report.passed, `verification passed for ${name}`).toBe(true)
        expect(report.checks.length, `checks executed for ${name}`).toBeGreaterThan(0)
        expect(passedCount, `passing checks for ${name}`).toBe(report.checks.length)
        expect(report.definitionHash).toBe(compiled.getHash())
        expect(report.kind).toBe('offline')
      }
    },
    GOLDEN_PARITY_TEST_TIMEOUT_MS,
  )
})
