/**
 * Standalone built-in EAPI v5 OpenAI Responses protocol package.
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

/** Canonical definition ID for OpenAI Responses. */
export const OPENAI_RESPONSES_PROTOCOL_ID = 'openai-responses'

/** Canonical wire family name for OpenAI Responses. */
export const OPENAI_RESPONSES_PROTOCOL_FAMILY = 'openai_responses'

/** Expected wire version declared by the bundled OpenAI Responses spec. */
export const OPENAI_RESPONSES_WIRE_VERSION = 'v2'

/** Expected revision declared by the bundled OpenAI Responses spec. */
export const OPENAI_RESPONSES_REVISION = '2.2.8'

/** Pinned SHA-256 preset hash of the bundled OpenAI Responses package. */
export const OPENAI_RESPONSES_PRESET_HASH =
  'bc9bae11cfa122057bc7402a8ae041d142870e48c57ca68ca055103bfb866363'

/** Verbatim UTF-8 JSON parts for the bundled OpenAI Responses package. */
export type OpenAiResponsesPackageParts = BundledPresetParts

const presetRuntime = createBundledPresetRuntime({
  protocolId: OPENAI_RESPONSES_PROTOCOL_ID,
  expectedHash: OPENAI_RESPONSES_PRESET_HASH,
  moduleUrl: import.meta.url,
})

/** Read and memoize the verbatim bundled `spec.json` and `mapping.json` assets. */
export function readOpenAiResponsesPackageParts(): OpenAiResponsesPackageParts {
  return presetRuntime.readPackageParts()
}

/** Compile the bundled OpenAI Responses protocol and verify its pinned SHA-256 hash. */
export function compileOpenAiResponsesProtocol(compiler?: ProtocolCompiler): CompiledProtocol {
  return presetRuntime.compileProtocol(compiler)
}

/** Encode a Core 2 request into OpenAI Responses wire JSON. */
export function encodeOpenAiResponsesRequest(
  request: CoreRequest,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): JsonValue {
  return presetRuntime.encodeRequest(request, options, compiler)
}

/** Decode an OpenAI Responses wire JSON response into Core 2 IR. */
export function decodeOpenAiResponsesResponse(
  wire: JsonValue,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CoreResponse {
  return presetRuntime.decodeResponse(wire, options, compiler)
}

/** Create a stateful OpenAI Responses streaming decode/encode session. */
export function createOpenAiResponsesStreamSession(
  direction: Direction,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CompiledStreamSession {
  return presetRuntime.createStreamSession(direction, options, compiler)
}

/** Decode an OpenAI Responses model-discovery page into a normalized `ModelPage`. */
export function decodeOpenAiResponsesModelPage(
  wire: JsonValue,
  operation?: string,
  compiler?: ProtocolCompiler,
): ModelPage {
  return presetRuntime.decodeModelPage(wire, operation, compiler)
}
