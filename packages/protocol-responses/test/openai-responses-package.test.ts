import { Direction, ProtocolCompiler, verifyCompiledPackage } from '@elysia-ai/maheshvara'
import { describe, expect, it } from 'vitest'
import {
  compileOpenAiResponsesProtocol,
  createOpenAiResponsesStreamSession,
  OPENAI_RESPONSES_PRESET_HASH,
  OPENAI_RESPONSES_PROTOCOL_FAMILY,
  OPENAI_RESPONSES_PROTOCOL_ID,
  OPENAI_RESPONSES_REVISION,
  OPENAI_RESPONSES_WIRE_VERSION,
  readOpenAiResponsesPackageParts,
} from '../src/index.ts'

const EXPECTED_CHECK_COUNT = 70
const EXPECTED_VERIFICATION_KIND = 'offline'
const EXPECTED_OPERATIONS = ['generate', 'models', 'stream'] as const
const EXPECTED_CAPABILITIES = [
  'text',
  'tools.function',
  'tools.free_text',
  'tools.server',
  'reasoning',
  'reasoning.encrypted',
  'control.state',
  'cache.prewarm',
  'usage',
] as const

describe('@elysia-ai/protocol-responses', () => {
  it('loads verbatim bundled assets and compiles with the pinned SHA-256 hash', () => {
    const firstParts = readOpenAiResponsesPackageParts()
    const secondParts = readOpenAiResponsesPackageParts()
    expect(secondParts).toBe(firstParts)
    expect(firstParts.specRaw.length).toBeGreaterThan(0)
    expect(firstParts.mappingRaw.length).toBeGreaterThan(0)

    const compiler = new ProtocolCompiler()
    const compiled = compileOpenAiResponsesProtocol(compiler)
    expect(compileOpenAiResponsesProtocol(compiler)).toBe(compiled)
    expect(compiled.getHash()).toBe(OPENAI_RESPONSES_PRESET_HASH)
    expect(compiled.getIdentity()).toEqual({
      family: OPENAI_RESPONSES_PROTOCOL_FAMILY,
      wireVersion: OPENAI_RESPONSES_WIRE_VERSION,
      definitionId: OPENAI_RESPONSES_PROTOCOL_ID,
      revision: OPENAI_RESPONSES_REVISION,
    })
  })

  it('declares expected operations, capabilities, and stream sessions', () => {
    const compiled = compileOpenAiResponsesProtocol()
    expect(Object.keys(compiled.getOperations()).sort()).toEqual([...EXPECTED_OPERATIONS].sort())
    const capabilities = compiled.getCapabilities()
    for (const capability of EXPECTED_CAPABILITIES) {
      expect(capabilities[capability], `capability ${capability}`).toBe(true)
    }

    const session = createOpenAiResponsesStreamSession(Direction.DECODE_EVENT)
    expect(session.direction).toBe(Direction.DECODE_EVENT)
  })

  it('passes all 70 offline EAPI v5 verification checks', () => {
    const compiled = compileOpenAiResponsesProtocol()
    const report = verifyCompiledPackage(compiled)
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.definitionHash).toBe(OPENAI_RESPONSES_PRESET_HASH)
    expect(report.kind).toBe(EXPECTED_VERIFICATION_KIND)
    expect(report.checks).toHaveLength(EXPECTED_CHECK_COUNT)
    expect(report.checks.every((check) => check.passed)).toBe(true)
  })
})
