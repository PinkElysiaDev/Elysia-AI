import { Direction, ProtocolCompiler, verifyCompiledPackage } from '@elysia-ai/maheshvara'
import { describe, expect, it } from 'vitest'
import {
  compileOpenAiChatProtocol,
  createOpenAiChatStreamSession,
  OPENAI_CHAT_PRESET_HASH,
  OPENAI_CHAT_PROTOCOL_FAMILY,
  OPENAI_CHAT_PROTOCOL_ID,
  OPENAI_CHAT_REVISION,
  OPENAI_CHAT_WIRE_VERSION,
  readOpenAiChatPackageParts,
} from '../src/index.ts'

const EXPECTED_CHECK_COUNT = 56
const EXPECTED_VERIFICATION_KIND = 'offline'
const EXPECTED_OPERATIONS = ['generate', 'models', 'stream'] as const
const EXPECTED_CAPABILITIES = [
  'text',
  'tools.function',
  'reasoning',
  'usage',
  'images',
  'audio',
  'documents',
] as const

describe('@elysia-ai/protocol-openai', () => {
  it('loads verbatim bundled assets and compiles with the pinned SHA-256 hash', () => {
    const firstParts = readOpenAiChatPackageParts()
    const secondParts = readOpenAiChatPackageParts()
    expect(secondParts).toBe(firstParts)
    expect(firstParts.specRaw.length).toBeGreaterThan(0)
    expect(firstParts.mappingRaw.length).toBeGreaterThan(0)

    const compiler = new ProtocolCompiler()
    const compiled = compileOpenAiChatProtocol(compiler)
    expect(compileOpenAiChatProtocol(compiler)).toBe(compiled)
    expect(compiled.getHash()).toBe(OPENAI_CHAT_PRESET_HASH)
    expect(compiled.getIdentity()).toEqual({
      family: OPENAI_CHAT_PROTOCOL_FAMILY,
      wireVersion: OPENAI_CHAT_WIRE_VERSION,
      definitionId: OPENAI_CHAT_PROTOCOL_ID,
      revision: OPENAI_CHAT_REVISION,
    })
  })

  it('declares expected operations, capabilities, and stream sessions', () => {
    const compiled = compileOpenAiChatProtocol()
    expect(Object.keys(compiled.getOperations()).sort()).toEqual([...EXPECTED_OPERATIONS].sort())
    const capabilities = compiled.getCapabilities()
    for (const capability of EXPECTED_CAPABILITIES) {
      expect(capabilities[capability], `capability ${capability}`).toBe(true)
    }

    const session = createOpenAiChatStreamSession(Direction.DECODE_EVENT)
    expect(session.direction).toBe(Direction.DECODE_EVENT)
  })

  it('passes all 56 offline EAPI v5 verification checks', () => {
    const compiled = compileOpenAiChatProtocol()
    const report = verifyCompiledPackage(compiled)
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.definitionHash).toBe(OPENAI_CHAT_PRESET_HASH)
    expect(report.kind).toBe(EXPECTED_VERIFICATION_KIND)
    expect(report.checks).toHaveLength(EXPECTED_CHECK_COUNT)
    expect(report.checks.every((check) => check.passed)).toBe(true)
  })
})
