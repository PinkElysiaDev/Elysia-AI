/**
 * Standalone built-in EAPI v5 Google Gemini `generateContent` protocol package.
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

/** Canonical definition ID for Google Gemini `generateContent`. */
export const GOOGLE_GEMINI_PROTOCOL_ID = 'google-generate-content'

/** Canonical wire family name for Google Gemini `generateContent`. */
export const GOOGLE_GEMINI_PROTOCOL_FAMILY = 'gemini'

/** Expected wire version declared by the bundled Google Gemini spec. */
export const GOOGLE_GEMINI_WIRE_VERSION = 'v2'

/** Expected revision declared by the bundled Google Gemini spec. */
export const GOOGLE_GEMINI_REVISION = '2.1.6'

/** Pinned SHA-256 preset hash of the bundled Google Gemini package. */
export const GOOGLE_GEMINI_PRESET_HASH =
  '69a1c45ff72c36bdda75aaaa4cbaf702a4adadaffe85217939b21c73e3f7965b'

/** Verbatim UTF-8 JSON parts for the bundled Google Gemini package. */
export type GeminiPackageParts = BundledPresetParts

const presetRuntime = createBundledPresetRuntime({
  protocolId: GOOGLE_GEMINI_PROTOCOL_ID,
  expectedHash: GOOGLE_GEMINI_PRESET_HASH,
  moduleUrl: import.meta.url,
})

/** Read and memoize the verbatim bundled `spec.json` and `mapping.json` assets. */
export function readGeminiPackageParts(): GeminiPackageParts {
  return presetRuntime.readPackageParts()
}

/** Compile the bundled Google Gemini protocol and verify its pinned SHA-256 hash. */
export function compileGeminiProtocol(compiler?: ProtocolCompiler): CompiledProtocol {
  return presetRuntime.compileProtocol(compiler)
}

/** Encode a Core 2 request into Google Gemini wire JSON. */
export function encodeGeminiRequest(
  request: CoreRequest,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): JsonValue {
  return presetRuntime.encodeRequest(request, options, compiler)
}

/** Decode a Google Gemini wire JSON response into Core 2 IR. */
export function decodeGeminiResponse(
  wire: JsonValue,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CoreResponse {
  return presetRuntime.decodeResponse(wire, options, compiler)
}

/** Create a stateful Google Gemini streaming decode/encode session. */
export function createGeminiStreamSession(
  direction: Direction,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CompiledStreamSession {
  return presetRuntime.createStreamSession(direction, options, compiler)
}

/** Decode a Google Gemini model-discovery page into a normalized `ModelPage`. */
export function decodeGeminiModelPage(
  wire: JsonValue,
  operation?: string,
  compiler?: ProtocolCompiler,
): ModelPage {
  return presetRuntime.decodeModelPage(wire, operation, compiler)
}
