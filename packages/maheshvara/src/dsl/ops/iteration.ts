/**
 * Runtime helpers for DSL 3 iteration, regional traversal, and native capture ops:
 * `map`, `flatmap`, `filter`, `group_runs`, `walk`, `visit`, `recur`,
 * `capture_native`, `capture_source`, `is_carrier`, `replay_native`, `native_matches`.
 */

import { IssueCode } from '../../core/index.ts'
import {
  createJsonArrayOutput,
  createJsonLeaf,
  createJsonObjectOutput,
  decodeStringValue,
  escapeJsonPointerToken,
  isAbsentOutputNode,
  isStringValue,
  type JsonOutputNode,
} from '../../value/index.ts'
import {
  createDslError,
  EMPTY_NATIVE_LOCATION,
  type NativeCaptureState,
  type NativeLocation,
  type NativeLocationPattern,
  OMITTED_OUTPUT,
  type RuntimeMetadataView,
} from '../types.ts'
import {
  booleanOutput,
  findObjectFieldValue,
  NON_NEGATIVE_INTEGER_PATTERN,
  readOutputAtPointer,
  readOutputObjectFields,
  readOutputString,
  stringOutput,
} from './helpers.ts'

const ROOT_WIRE_LOCATION: NativeLocation = Object.freeze({ path: '', isWire: true })

/** Compute the wire location for a `read` node under `capture`. */
export function resolveNativeReadLocation(
  capture: NativeCaptureState,
  from: string,
  pointer: readonly string[],
  bindingSlot: number,
): NativeLocation {
  let location: NativeLocation = ROOT_WIRE_LOCATION
  switch (from) {
    case 'input':
      if (capture.hasInputScope) {
        location = capture.input
      }
      break
    case 'root':
      break
    case 'item':
      location = capture.item
      break
    case 'binding':
      location = capture.bindings[bindingSlot] ?? EMPTY_NATIVE_LOCATION
      break
    default:
      return EMPTY_NATIVE_LOCATION
  }
  if (!location.isWire) {
    return EMPTY_NATIVE_LOCATION
  }
  let wirePath = location.path
  for (const part of pointer) {
    wirePath += `/${escapeJsonPointerToken(part)}`
  }
  return { path: wirePath, isWire: true }
}

/** Execute `capture_native` returning an immutable native capture object (or omitted if disabled). */
export function executeCaptureNative(
  value: JsonOutputNode,
  location: NativeLocation,
  capture: NativeCaptureState | undefined,
): JsonOutputNode {
  if (
    capture === undefined ||
    capture.isNativeDisabled ||
    !location.isWire ||
    isAbsentOutputNode(value)
  ) {
    return OMITTED_OUTPUT
  }
  return createJsonObjectOutput([
    { key: 'source', value: buildProvenanceOutput(capture, location.path) },
    { key: 'value', value },
  ])
}

/** Execute `capture_source` capturing provenance location without retaining wire contents. */
export function executeCaptureSource(
  location: NativeLocation,
  capture: NativeCaptureState | undefined,
): JsonOutputNode {
  if (capture === undefined || !location.isWire) {
    return OMITTED_OUTPUT
  }
  return buildProvenanceOutput(capture, location.path)
}

function buildProvenanceOutput(capture: NativeCaptureState, wirePath: string): JsonOutputNode {
  const provenance = capture.source
  const protocolFields = [
    { key: 'family', value: stringOutput(provenance.protocol.family) },
    { key: 'wireVersion', value: stringOutput(provenance.protocol.wireVersion) },
    { key: 'definitionId', value: stringOutput(provenance.protocol.definitionId) },
    { key: 'revision', value: stringOutput(provenance.protocol.revision) },
  ]
  const fields = [
    { key: 'protocol', value: createJsonObjectOutput(protocolFields) },
    { key: 'direction', value: stringOutput(provenance.direction) },
    { key: 'path', value: stringOutput(wirePath) },
  ]
  if (provenance.scope !== undefined) {
    const scopeFields = []
    if (provenance.scope.provider) {
      scopeFields.push({ key: 'provider', value: stringOutput(provenance.scope.provider) })
    }
    if (provenance.scope.account) {
      scopeFields.push({ key: 'account', value: stringOutput(provenance.scope.account) })
    }
    if (provenance.scope.model) {
      scopeFields.push({ key: 'model', value: stringOutput(provenance.scope.model) })
    }
    if (provenance.scope.session) {
      scopeFields.push({ key: 'session', value: stringOutput(provenance.scope.session) })
    }
    if (scopeFields.length > 0) {
      fields.push({ key: 'scope', value: createJsonObjectOutput(scopeFields) })
    }
  }
  return createJsonObjectOutput(fields)
}

/** Execute `is_carrier` testing whether `location.path` was chosen as a continuation carrier. */
export function executeIsCarrier(
  location: NativeLocation,
  runtime: RuntimeMetadataView | undefined,
): JsonOutputNode {
  if (!location.isWire || runtime?.carrierPaths === undefined) {
    return booleanOutput(false)
  }
  return booleanOutput(runtime.carrierPaths.has(location.path))
}

/** Execute `native_matches` classifying provenance as `array_item` or `array_item_field`. */
export function executeNativeMatches(
  provenanceNode: JsonOutputNode,
  pattern: NativeLocationPattern,
  path: string,
): JsonOutputNode {
  if (isAbsentOutputNode(provenanceNode)) {
    return booleanOutput(false)
  }
  const fields = readOutputObjectFields(provenanceNode, path)
  const pathNode = findObjectFieldValue(fields, 'path')
  if (pathNode === undefined || isAbsentOutputNode(pathNode)) {
    return booleanOutput(false)
  }
  const rawPath = readOutputString(pathNode, path)
  if (!rawPath.startsWith(pattern.prefix)) {
    return booleanOutput(false)
  }
  if (pattern.suffix.length > 0) {
    if (!rawPath.endsWith(pattern.suffix)) {
      return booleanOutput(false)
    }
    const indexPart = rawPath.slice(pattern.prefix.length, rawPath.length - pattern.suffix.length)
    return booleanOutput(NON_NEGATIVE_INTEGER_PATTERN.test(indexPart))
  }
  const indexPart = rawPath.slice(pattern.prefix.length)
  return booleanOutput(NON_NEGATIVE_INTEGER_PATTERN.test(indexPart))
}

/** Execute `replay_native` returning the captured raw JSON payload or rejecting when invalid. */
export function executeReplayNative(nativeNode: JsonOutputNode, path: string): JsonOutputNode {
  if (isAbsentOutputNode(nativeNode)) {
    return OMITTED_OUTPUT
  }
  const rawNode = readOutputAtPointer(nativeNode, ['raw'])
  if (!isAbsentOutputNode(rawNode) && rawNode.kind === 'leaf' && isStringValue(rawNode.value)) {
    return createJsonLeaf({ raw: decodeStringValue(rawNode.value) })
  }
  const valueNode = readOutputAtPointer(nativeNode, ['value'])
  if (!isAbsentOutputNode(valueNode)) {
    return valueNode
  }
  throw createDslError(IssueCode.UNSUPPORTED_NATIVE, path, 'native payload is missing raw JSON')
}

/** Helper to finalize `group_runs` partitions into an array of arrays. */
export function buildGroupRunsOutput(
  items: readonly JsonOutputNode[],
  predicates: readonly boolean[],
): JsonOutputNode {
  const firstItem = items[0]
  const firstPredicate = predicates[0]
  if (firstItem === undefined || firstPredicate === undefined) {
    return createJsonArrayOutput([])
  }
  const runs: JsonOutputNode[] = []
  let currentRun: JsonOutputNode[] = [firstItem]
  let isCurrentMatching = firstPredicate
  for (let index = 1; index < items.length; index++) {
    const item = items[index]
    const isItemMatching = predicates[index]
    if (item === undefined || isItemMatching === undefined) {
      continue
    }
    if (isItemMatching === isCurrentMatching) {
      currentRun.push(item)
    } else {
      runs.push(createJsonArrayOutput(currentRun))
      currentRun = [item]
      isCurrentMatching = isItemMatching
    }
  }
  runs.push(createJsonArrayOutput(currentRun))
  return createJsonArrayOutput(runs)
}
