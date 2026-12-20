/**
 * Standalone built-in EAPI v5 Anthropic Messages protocol package.
 */

import {
  type BundledPresetParts,
  type CompiledProtocol,
  type CompiledStreamSession,
  type CoreRequest,
  type CoreResponse,
  createBundledPresetRuntime,
  type Direction,
  type EvaluationOptions,
  type JsonValue,
  type ModelPage,
  type ProtocolCompiler,
} from '@elysia-ai/maheshvara'

/** Canonical definition ID for Anthropic Messages. */
export const ANTHROPIC_MESSAGES_PROTOCOL_ID = 'anthropic-messages'

/** Canonical wire family name for Anthropic Messages. */
export const ANTHROPIC_MESSAGES_PROTOCOL_FAMILY = 'claude'

/** Expected wire version declared by the bundled Anthropic Messages spec. */
export const ANTHROPIC_MESSAGES_WIRE_VERSION = 'v2'

/** Expected revision declared by the bundled Anthropic Messages spec. */
export const ANTHROPIC_MESSAGES_REVISION = '2.1.7'

/** Pinned SHA-256 preset hash of the bundled Anthropic Messages package. */
export const ANTHROPIC_MESSAGES_PRESET_HASH =
  'e38e643e813cc75c9a254bd4ffd991b7b0ff10a70a765af2843bbe24cfd2b8d4'

/** Verbatim UTF-8 JSON parts for the bundled Anthropic Messages package. */
export type AnthropicPackageParts = BundledPresetParts

const presetRuntime = createBundledPresetRuntime({
  protocolId: ANTHROPIC_MESSAGES_PROTOCOL_ID,
  expectedHash: ANTHROPIC_MESSAGES_PRESET_HASH,
  moduleUrl: import.meta.url,
})

/** Read and memoize the verbatim bundled `spec.json` and `mapping.json` assets. */
export function readAnthropicPackageParts(): AnthropicPackageParts {
  return presetRuntime.readPackageParts()
}

/** Compile the bundled Anthropic Messages protocol and verify its pinned SHA-256 hash. */
export function compileAnthropicProtocol(compiler?: ProtocolCompiler): CompiledProtocol {
  return presetRuntime.compileProtocol(compiler)
}

/** Encode a Core 2 request into Anthropic Messages wire JSON. */
export function encodeAnthropicRequest(
  request: CoreRequest,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): JsonValue {
  return presetRuntime.encodeRequest(request, options, compiler)
}

/** Decode an Anthropic Messages wire JSON response into Core 2 IR. */
export function decodeAnthropicResponse(
  wire: JsonValue,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CoreResponse {
  return presetRuntime.decodeResponse(wire, options, compiler)
}

/** Create a stateful Anthropic Messages streaming decode/encode session. */
export function createAnthropicStreamSession(
  direction: Direction,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CompiledStreamSession {
  return presetRuntime.createStreamSession(direction, options, compiler)
}

/** Decode an Anthropic Messages model-discovery page into a normalized `ModelPage`. */
export function decodeAnthropicModelPage(
  wire: JsonValue,
  operation?: string,
  compiler?: ProtocolCompiler,
): ModelPage {
  return presetRuntime.decodeModelPage(wire, operation, compiler)
}
