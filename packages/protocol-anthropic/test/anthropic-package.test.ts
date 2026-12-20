import { Direction, ProtocolCompiler, verifyCompiledPackage } from '@elysia-ai/maheshvara'
import { describe, expect, it } from 'vitest'
import {
  ANTHROPIC_MESSAGES_PRESET_HASH,
  ANTHROPIC_MESSAGES_PROTOCOL_FAMILY,
  ANTHROPIC_MESSAGES_PROTOCOL_ID,
  ANTHROPIC_MESSAGES_REVISION,
  ANTHROPIC_MESSAGES_WIRE_VERSION,
  compileAnthropicProtocol,
  createAnthropicStreamSession,
  readAnthropicPackageParts,
} from '../src/index.ts'

const EXPECTED_CHECK_COUNT = 72
const EXPECTED_VERIFICATION_KIND = 'offline'
const EXPECTED_OPERATIONS = ['generate', 'models', 'stream', 'count_tokens'] as const
const EXPECTED_CAPABILITIES = [
  'text',
  'tools.function',
  'tools.server',
  'cache.breakpoints',
  'reasoning',
  'reasoning.signatures',
  'reasoning.encrypted',
  'reasoning.history_retention',
  'usage',
] as const

describe('@elysia-ai/protocol-anthropic', () => {
  it('loads verbatim bundled assets and compiles with the pinned SHA-256 hash', () => {
    const firstParts = readAnthropicPackageParts()
    const secondParts = readAnthropicPackageParts()
    expect(secondParts).toBe(firstParts)
    expect(firstParts.specRaw.length).toBeGreaterThan(0)
    expect(firstParts.mappingRaw.length).toBeGreaterThan(0)

    const compiler = new ProtocolCompiler()
    const compiled = compileAnthropicProtocol(compiler)
    expect(compileAnthropicProtocol(compiler)).toBe(compiled)
    expect(compiled.getHash()).toBe(ANTHROPIC_MESSAGES_PRESET_HASH)
    expect(compiled.getIdentity()).toEqual({
      family: ANTHROPIC_MESSAGES_PROTOCOL_FAMILY,
      wireVersion: ANTHROPIC_MESSAGES_WIRE_VERSION,
      definitionId: ANTHROPIC_MESSAGES_PROTOCOL_ID,
      revision: ANTHROPIC_MESSAGES_REVISION,
    })
  })

  it('declares expected operations, capabilities, and stream sessions', () => {
    const compiled = compileAnthropicProtocol()
    expect(Object.keys(compiled.getOperations()).sort()).toEqual([...EXPECTED_OPERATIONS].sort())
    const capabilities = compiled.getCapabilities()
    for (const capability of EXPECTED_CAPABILITIES) {
      expect(capabilities[capability], `capability ${capability}`).toBe(true)
    }

    const session = createAnthropicStreamSession(Direction.DECODE_EVENT)
    expect(session.direction).toBe(Direction.DECODE_EVENT)
  })

  it('passes all 72 offline EAPI v5 verification checks', () => {
    const compiled = compileAnthropicProtocol()
    const report = verifyCompiledPackage(compiled)
    expect(report.issues).toEqual([])
    expect(report.passed).toBe(true)
    expect(report.definitionHash).toBe(ANTHROPIC_MESSAGES_PRESET_HASH)
    expect(report.kind).toBe(EXPECTED_VERIFICATION_KIND)
    expect(report.checks).toHaveLength(EXPECTED_CHECK_COUNT)
    expect(report.checks.every((check) => check.passed)).toBe(true)
  })
})
