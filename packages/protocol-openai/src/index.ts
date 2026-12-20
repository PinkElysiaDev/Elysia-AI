/**
 * Standalone built-in EAPI v5 OpenAI Chat Completions protocol package.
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

/** Canonical definition ID for OpenAI Chat Completions. */
export const OPENAI_CHAT_PROTOCOL_ID = 'openai-chat-completions'

/** Canonical wire family name for OpenAI Chat Completions. */
export const OPENAI_CHAT_PROTOCOL_FAMILY = 'openai_chat'

/** Expected wire version declared by the bundled OpenAI Chat Completions spec. */
export const OPENAI_CHAT_WIRE_VERSION = 'v2'

/** Expected revision declared by the bundled OpenAI Chat Completions spec. */
export const OPENAI_CHAT_REVISION = '2.2.7'

/** Pinned SHA-256 preset hash of the bundled OpenAI Chat Completions package. */
export const OPENAI_CHAT_PRESET_HASH =
  'd6340c247670a910d59ce347d7be223609f595ce08410f4432057ca39d4b39b7'

/** Verbatim UTF-8 JSON parts for the bundled OpenAI Chat Completions package. */
export type OpenAiChatPackageParts = BundledPresetParts

const presetRuntime = createBundledPresetRuntime({
  protocolId: OPENAI_CHAT_PROTOCOL_ID,
  expectedHash: OPENAI_CHAT_PRESET_HASH,
  moduleUrl: import.meta.url,
})

/** Read and memoize the verbatim bundled `spec.json` and `mapping.json` assets. */
export function readOpenAiChatPackageParts(): OpenAiChatPackageParts {
  return presetRuntime.readPackageParts()
}

/** Compile the bundled OpenAI Chat Completions protocol and verify its pinned SHA-256 hash. */
export function compileOpenAiChatProtocol(compiler?: ProtocolCompiler): CompiledProtocol {
  return presetRuntime.compileProtocol(compiler)
}

/** Encode a Core 2 request into OpenAI Chat Completions wire JSON. */
export function encodeOpenAiChatRequest(
  request: CoreRequest,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): JsonValue {
  return presetRuntime.encodeRequest(request, options, compiler)
}

/** Decode an OpenAI Chat Completions wire JSON response into Core 2 IR. */
export function decodeOpenAiChatResponse(
  wire: JsonValue,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CoreResponse {
  return presetRuntime.decodeResponse(wire, options, compiler)
}

/** Create a stateful OpenAI Chat Completions streaming decode/encode session. */
export function createOpenAiChatStreamSession(
  direction: Direction,
  options?: EvaluationOptions,
  compiler?: ProtocolCompiler,
): CompiledStreamSession {
  return presetRuntime.createStreamSession(direction, options, compiler)
}

/** Decode an OpenAI Chat Completions model-discovery page into a normalized `ModelPage`. */
export function decodeOpenAiChatModelPage(
  wire: JsonValue,
  operation?: string,
  compiler?: ProtocolCompiler,
): ModelPage {
  return presetRuntime.decodeModelPage(wire, operation, compiler)
}
