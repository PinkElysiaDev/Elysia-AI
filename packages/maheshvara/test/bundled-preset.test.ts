import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createBundledPresetRuntime,
  Direction,
  encodeStringValue,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  PROTOCOL_DSL_VERSION,
  ProtocolCompiler,
  parseRawJsonValue,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'maheshvara-bundled-preset-'
const TEST_PROTOCOL_ID = 'mini-bundled-preset'
const MISMATCHED_HASH = '0'.repeat(64)
const INVALID_SPEC_JSON = '{"not":"a-valid-spec"}'

const MINIMAL_SPEC = {
  schemaVersion: 5,
  name: 'mini-bundled',
  family: 'mini',
  wireVersion: '1',
  definitionId: TEST_PROTOCOL_ID,
  revision: '1.0.0',
  operations: {
    generate: {
      kind: 'generate',
      method: 'POST',
      path: '/v1/generate',
      transport: 'http_json',
      request: 'req',
      response: 'resp',
    },
    models: {
      kind: 'models',
      method: 'GET',
      path: '/v1/models',
      transport: 'http_json',
      response: 'models-page',
    },
  },
  documents: {
    req: {
      schema: {
        type: 'object',
        required: ['model', 'prompt'],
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
        properties: { text: { type: 'string' } },
      },
    },
    evt: {
      schema: {
        type: 'object',
        required: ['delta'],
        properties: { delta: { type: 'string' } },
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

const MINIMAL_MAPPING = {
  coreVersion: PROTOCOL_CORE_VERSION,
  dslVersion: PROTOCOL_DSL_VERSION,
  native: { preserve: false },
  capabilities: { text: true },
  directions: {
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
              definitionId: TEST_PROTOCOL_ID,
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
    [Direction.DECODE_EVENT]: {
      document: 'evt',
      program: {
        op: 'object',
        fields: {
          kind: { op: 'literal', value: 'content_delta' },
          delta: { op: 'read', path: '/delta' },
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
}

const createdDirs: string[] = []

function createTempPresetFixture(specRaw: string, mappingRaw: string): string {
  const rootDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX))
  createdDirs.push(rootDir)
  const srcDir = join(rootDir, 'src')
  const schemasDir = join(rootDir, 'schemas')
  mkdirSync(srcDir)
  mkdirSync(schemasDir)
  writeFileSync(join(schemasDir, 'spec.json'), specRaw, 'utf8')
  writeFileSync(join(schemasDir, 'mapping.json'), mappingRaw, 'utf8')
  return pathToFileURL(join(srcDir, 'index.ts')).href
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('createBundledPresetRuntime', () => {
  it('memoizes assets, verifies the pinned hash, and delegates protocol helpers', () => {
    const specRaw = JSON.stringify(MINIMAL_SPEC)
    const mappingRaw = JSON.stringify(MINIMAL_MAPPING)
    const moduleUrl = createTempPresetFixture(specRaw, mappingRaw)
    const expectedHash = new ProtocolCompiler()
      .compilePresetFromParts(specRaw, mappingRaw)
      .compiled?.getHash()
    expect(expectedHash).toBeDefined()

    const runtime = createBundledPresetRuntime({
      protocolId: TEST_PROTOCOL_ID,
      expectedHash: expectedHash ?? '',
      moduleUrl,
    })

    const firstParts = runtime.readPackageParts()
    expect(runtime.readPackageParts()).toBe(firstParts)

    const compiler = new ProtocolCompiler()
    const compiled = runtime.compileProtocol(compiler)
    expect(runtime.compileProtocol(compiler)).toBe(compiled)

    const encoded = runtime.encodeRequest({
      schemaVersion: PROTOCOL_CORE_VERSION,
      source: {
        family: 'mini',
        wireVersion: '1',
        definitionId: TEST_PROTOCOL_ID,
        revision: '1.0.0',
      },
      model: encodeStringValue('mini-1'),
      content: [
        {
          kind: NodeKind.MESSAGE,
          role: encodeStringValue('user'),
          children: [{ kind: NodeKind.TEXT, payload: encodeStringValue('hello') }],
        },
      ],
    })
    expect(JSON.parse(encoded.raw)).toEqual({ model: 'mini-1', prompt: 'hello' })

    const decoded = runtime.decodeResponse(parseRawJsonValue('{"text":"world"}'))
    expect(decoded.content[0]?.children?.[0]?.payload?.raw).toBe('"world"')

    const session = runtime.createStreamSession(Direction.DECODE_EVENT)
    expect(session.direction).toBe(Direction.DECODE_EVENT)

    const modelPage = runtime.decodeModelPage(parseRawJsonValue('{"data":[{"id":"mini-1"}]}'))
    expect(modelPage.models[0]?.id).toBe('mini-1')
  })

  it('throws on pinned SHA-256 hash mismatch', () => {
    const moduleUrl = createTempPresetFixture(
      JSON.stringify(MINIMAL_SPEC),
      JSON.stringify(MINIMAL_MAPPING),
    )
    const runtime = createBundledPresetRuntime({
      protocolId: TEST_PROTOCOL_ID,
      expectedHash: MISMATCHED_HASH,
      moduleUrl,
    })
    expect(() => runtime.compileProtocol()).toThrow(
      new RegExp(`Preset hash mismatch for ${TEST_PROTOCOL_ID}: expected ${MISMATCHED_HASH}`),
    )
  })

  it('throws a diagnostic error when bundled assets fail compilation', () => {
    const moduleUrl = createTempPresetFixture(INVALID_SPEC_JSON, JSON.stringify(MINIMAL_MAPPING))
    const runtime = createBundledPresetRuntime({
      protocolId: TEST_PROTOCOL_ID,
      expectedHash: MISMATCHED_HASH,
      moduleUrl,
    })
    expect(() => runtime.compileProtocol()).toThrow(
      new RegExp(`Failed to compile ${TEST_PROTOCOL_ID}:`),
    )
  })
})
