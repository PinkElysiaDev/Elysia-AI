/**
 * Runtime helpers for DSL 3 read/scope/rejection ops:
 * `read`, `let`, `with_input`, `literal`, `omit`, `index`, `reject`, `ref`.
 */

import { IssueCode } from '../../core/index.ts'
import type { RejectDiagnosticSpec } from '../../spec/index.ts'
import {
  createJsonArrayOutput,
  createJsonLeaf,
  isAbsentOutputNode,
  type JsonOutputNode,
  type JsonValue,
} from '../../value/index.ts'
import { createDslError, OMITTED_OUTPUT, type RuntimeMetadataView } from '../types.ts'
import {
  booleanOutput,
  readOutputAtPointer,
  safeIntOutput,
  stringOutput,
  valueToOutput,
} from './helpers.ts'

const RUNTIME_PATH_HAS_RENDERED = '/encoding/hasRendered'
const RUNTIME_PATH_CONTINUATION_TOKENS = '/continuation/tokens'
const RUNTIME_PATH_INTERLEAVED_THINKING = '/interleavedThinking'
const RUNTIME_PATH_SCOPE_MODEL = '/scope/model'
const RUNTIME_PATH_OPERATION_ID = '/operation/id'
const RUNTIME_PATH_OPERATION_STARTED_AT = '/operation/startedAt'
const RUNTIME_PATH_EMISSION_OFFSET = '/emission/offset'
const RUNTIME_PATH_DELIVERED_MAX_ITEM_INDEX = '/delivered/maxItemIndex'
const RUNTIME_PATH_STREAM_RESPONSE_ID = '/stream/responseId'
const RUNTIME_PATH_STREAM_SEQUENCE = '/stream/sequence'
const RUNTIME_PATH_STREAM_STARTED = '/stream/started'
const RUNTIME_PATH_STREAM_TERMINAL = '/stream/terminal'
const RUNTIME_PREFIX_FRAME_USAGE = '/frame/usage'
const RUNTIME_PREFIX_CLIENT_OUTPUT = '/clientOutput'
const RUNTIME_PREFIX_NATIVE_FRAME = '/nativeFrame'
const FALLBACK_REJECT_PATH = '/'
const DEFAULT_EMISSION_OFFSET = 0

function optionalBooleanOutput(value: boolean | undefined): JsonOutputNode {
  return value === undefined ? OMITTED_OUTPUT : booleanOutput(value)
}

function optionalStringOutput(value: string | undefined): JsonOutputNode {
  return value === undefined ? OMITTED_OUTPUT : stringOutput(value)
}

function optionalIntOutput(value: number | undefined): JsonOutputNode {
  return value === undefined ? OMITTED_OUTPUT : safeIntOutput(value)
}

function optionalPointerOutput(
  value: JsonValue | undefined,
  pointer: readonly string[],
): JsonOutputNode {
  return value === undefined ? OMITTED_OUTPUT : readOutputAtPointer(valueToOutput(value), pointer)
}

/** Read an allowlisted `$runtime/...` metadata path from `runtime`. */
export function readRuntimeMetadata(
  runtime: RuntimeMetadataView | undefined,
  pointer: readonly string[],
  rawPath: string,
): JsonOutputNode {
  if (runtime === undefined) {
    return OMITTED_OUTPUT
  }
  switch (rawPath) {
    case RUNTIME_PATH_HAS_RENDERED:
      return optionalBooleanOutput(runtime.hasRendered)
    case RUNTIME_PATH_CONTINUATION_TOKENS:
      return runtime.continuationTokens === undefined
        ? OMITTED_OUTPUT
        : createJsonArrayOutput(runtime.continuationTokens.map((token) => createJsonLeaf(token)))
    case RUNTIME_PATH_INTERLEAVED_THINKING:
      return optionalBooleanOutput(runtime.isInterleavedThinking)
    case RUNTIME_PATH_SCOPE_MODEL:
      return optionalStringOutput(runtime.model)
    case RUNTIME_PATH_OPERATION_ID:
      return optionalStringOutput(runtime.operationId)
    case RUNTIME_PATH_OPERATION_STARTED_AT:
      return optionalIntOutput(runtime.operationStartedAt)
    case RUNTIME_PATH_EMISSION_OFFSET:
      return safeIntOutput(
        runtime.emissionOffset ?? runtime.outputStream?.emissionOffset ?? DEFAULT_EMISSION_OFFSET,
      )
    case RUNTIME_PATH_DELIVERED_MAX_ITEM_INDEX:
      return optionalIntOutput(runtime.outputStream?.maxItemIndex)
    case RUNTIME_PATH_STREAM_RESPONSE_ID:
      return optionalStringOutput(runtime.outputStream?.responseId)
    case RUNTIME_PATH_STREAM_SEQUENCE:
      return optionalIntOutput(runtime.outputStream?.sequence)
    case RUNTIME_PATH_STREAM_STARTED:
      return optionalBooleanOutput(runtime.outputStream?.isStarted)
    case RUNTIME_PATH_STREAM_TERMINAL:
      return optionalBooleanOutput(runtime.outputStream?.isTerminal)
  }
  if (rawPath.startsWith(RUNTIME_PREFIX_FRAME_USAGE)) {
    return optionalPointerOutput(runtime.frameUsage, pointer)
  }
  if (rawPath.startsWith(RUNTIME_PREFIX_CLIENT_OUTPUT)) {
    return optionalPointerOutput(runtime.clientOutput, pointer.slice(1))
  }
  if (rawPath.startsWith(RUNTIME_PREFIX_NATIVE_FRAME)) {
    return optionalPointerOutput(runtime.nativeFrame, pointer.slice(1))
  }
  return OMITTED_OUTPUT
}

/** Execute a declared `reject` operation throwing a structured {@link ProtocolError}. */
export function executeReject(
  diagnostic: RejectDiagnosticSpec,
  reason: string,
  targetPath: string,
): never {
  throw createDslError(
    diagnostic.code,
    targetPath || diagnostic.path || FALLBACK_REJECT_PATH,
    reason,
    {
      stage: diagnostic.stage,
      direction: diagnostic.direction,
      suggestion: diagnostic.suggestion,
    },
  )
}

/** Enforce `required: true` on a `read` result. */
export function requireReadResult(
  result: JsonOutputNode,
  isRequired: boolean,
  path: string,
): JsonOutputNode {
  if (isRequired && isAbsentOutputNode(result)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'required field is absent')
  }
  return result
}
