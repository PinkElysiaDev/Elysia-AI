import { Direction, ProtocolCompiler, verifyCompiledPackage } from '@elysia-ai/maheshvara'
import { describe, expect, it } from 'vitest'
import {
  compileGeminiProtocol,
  createGeminiStreamSession,
  GOOGLE_GEMINI_PRESET_HASH,
  GOOGLE_GEMINI_PROTOCOL_FAMILY,
  GOOGLE_GEMINI_PROTOCOL_ID,
  GOOGLE_GEMINI_REVISION,
  GOOGLE_GEMINI_WIRE_VERSION,
  readGeminiPackageParts,
} from '../src/index.ts'

const EXPECTED_CHECK_COUNT = 71
const EXPECTED_VERIFICATION_KIND = 'offline'
const EXPECTED_OPERATIONS = ['generate', 'models', 'stream', 'count_tokens'] as const
const EXPECTED_CAPABILITIES = [
  'text',
  'tools.function',
  'tools.server',
  'cache.resources',
  'reasoning',
  'reasoning.signatures',
  'audio',
  'video',
  'usage',
] as const

describe('@elysia-ai/protocol-gemini', () => {
  it('loads verbatim bundled assets and compiles with the pinned SHA-256 hash', () => {
    const firstParts = readGeminiPackageParts()
    const secondParts = readGeminiPackageParts()
    expect(secondParts).toBe(firstParts)
    expect(firstParts.specRaw.length).toBeGreaterThan(0)
    expect(firstParts.mappingRaw.length).toBeGreaterThan(0)

    const compiler = new ProtocolCompiler()
    const compiled = compileGeminiProtocol(compiler)
    expect(compileGeminiProtocol(compiler)).toBe(compiled)
    expect(compiled.getHash()).toBe(GOOGLE_GEMINI_PRESET_HASH)
    expect(compiled.getIdentity()).toEqual({
      family: GOOGLE_GEMINI_PROTOCOL_FAMILY,
      wireVersion: GOOGLE_GEMINI_WIRE_VERSION,
      definitionId: GOOGLE_GEMINI_PROTOCOL_ID,
      revision: GOOGLE_GEMINI_REVISION,
    })
  })

  it('declares expected operations, capabilities, and stream sessions', () => {
    const compiled = compileGeminiProtocol()
    expect(Object.keys(compiled.getOperations()).sort()).toEqual([...EXPECTED_OPERATIONS].sort())
    const capabilities = compiled.getCapabilities()
    for (const capability of EXPECTED_CAPABILITIES) {
      expect(capabilities[capability], `capability ${capability}`).toBe(true)
    }

    const session = createGeminiStreamSession(Direction.DECODE_EVENT)
    expect(session.direction).toBe(Direction.DECODE_EVENT)
  })

  it('passes all 71 offline EAPI v5 verification checks', () => {
    const compiled = compileGeminiProtocol()
    const report = verifyCompiledPackage(compiled)
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.definitionHash).toBe(GOOGLE_GEMINI_PRESET_HASH)
    expect(report.kind).toBe(EXPECTED_VERIFICATION_KIND)
    expect(report.checks).toHaveLength(EXPECTED_CHECK_COUNT)
    expect(report.checks.every((check) => check.passed)).toBe(true)
  })
})
