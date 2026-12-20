/**
 * Request-body (`ConversionWire`) and static HTTP header/query override engine
 * layered on top of `@elysia-ai/maheshvara`'s `ConversionPolicy` v2 runtime.
 *
 * By default (`allowUnmodeledWireFields !== false`), user `setBody`, `removeBody`,
 * and `transformExpr` mutations run after standard `encodeRequest` validation so
 * arbitrary vendor fields (e.g. `/chat_template_kwargs`, `/provider/order`) work
 * on strict `spec.json` presets while `protectConversionProvenance` and RFC 8259
 * validation remain strictly enforced. Passing `allowUnmodeledWireFields: false`
 * re-runs `compiledTarget.validateRequestOutput` after applying overrides.
 */

import {
  CONVERSION_POLICY_SCHEMA_VERSION,
  type CompiledProtocol,
  ConversionAction,
  type ConversionContext,
  ConversionMode,
  ConversionPhase,
  type ConversionPolicy,
  type ConversionRule,
  compileConversion,
  DEFINITION_IDENTIFIER_PATTERN,
  encodeCanonicalObject,
  isAbsentValue,
  isObjectValue,
  isValidRfc8259Json,
  type JsonValue,
  joinJsonPointers,
  PROTECTED_PROVENANCE_KEYS,
  type ProtocolOperationSpec,
  parseDslExpression,
  parseJsonPointer,
  parseRawJsonValue,
  protectConversionProvenance,
  ROOT_JSON_POINTER,
  readJsonObject,
  readValueAtPointer,
  setValueAtPointer,
} from '@elysia-ai/maheshvara'

const DEFAULT_LAYER_ID = 'wire-overrides'
const DEFAULT_OPERATION_NAME = 'generate'
const DEFAULT_TRANSPORT = 'http_json'
const RULE_ORDER_STEP = 10
const AUTH_LOCATION_HEADER = 'header'
const AUTH_LOCATION_QUERY = 'query'
const EMPTY_DOCUMENT_POINTER = ''
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const LINE_BREAK_OR_NUL_PATTERN = /[\r\n\0]/
const EMPTY_OBJECT_VALUE = parseRawJsonValue('{}')

/**
 * Case-insensitive HTTP header names forbidden from user `WireOverrideSpec.headers`
 * overrides to prevent credential replacement or hop-by-hop request smuggling.
 */
export const PROTECTED_OVERRIDE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-connection',
])

/** Declarative request-body and transport overrides applied to an encoded wire request. */
export interface WireOverrideSpec {
  /** RFC 6901 JSON Pointer -> literal JSON value patches applied in wire phase. */
  readonly setBody?: Readonly<Record<string, unknown>>
  /** RFC 6901 JSON Pointers removed from the encoded wire request body. */
  readonly removeBody?: readonly string[]
  /** Optional raw DSL 3 `Expression` JSON evaluated over the encoded wire body. */
  readonly transformExpr?: unknown
  /** Additional static HTTP headers merged onto the operation specification. */
  readonly headers?: Readonly<Record<string, string>>
  /** Additional static URL query parameters merged onto the operation specification. */
  readonly query?: Readonly<Record<string, string>>
  /**
   * When `true` (default), allows vendor-specific unmodeled fields added by
   * `setBody`/`transformExpr` even when the target `spec.json` sets
   * `allowUnknown: false`. Set to `false` to enforce strict contract validation
   * via `compiledTarget.validateRequestOutput` after applying overrides.
   */
  readonly allowUnmodeledWireFields?: boolean
}

function assertSafeHeaderEntry(
  name: string,
  value: string,
  authHeaderLower: string | undefined,
): void {
  if (!HEADER_NAME_PATTERN.test(name)) {
    throw new Error(`invalid override header name "${name}"`)
  }
  const lower = name.toLowerCase()
  if (PROTECTED_OVERRIDE_HEADERS.has(lower) || lower === authHeaderLower) {
    throw new Error(`override header "${name}" is protected and cannot be set`)
  }
  if (LINE_BREAK_OR_NUL_PATTERN.test(value)) {
    throw new Error(`override header "${name}" contains a line break or null byte`)
  }
}

function assertSafeQueryEntry(key: string, value: string, authQueryName: string | undefined): void {
  if (key.length === 0 || LINE_BREAK_OR_NUL_PATTERN.test(key)) {
    throw new Error(`invalid override query parameter name "${key}"`)
  }
  if (authQueryName !== undefined && key === authQueryName) {
    throw new Error(`override query parameter "${key}" is protected and cannot be set`)
  }
  if (LINE_BREAK_OR_NUL_PATTERN.test(value)) {
    throw new Error(`override query parameter "${key}" contains a line break or null byte`)
  }
}

function normalizeLayerId(layerId: string): string {
  const trimmed = layerId.trim()
  if (!DEFINITION_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new Error(`invalid wire override layer id "${layerId}"`)
  }
  return trimmed
}

function encodeLiteralJsonValue(value: unknown, pointer: string): JsonValue {
  if (value === undefined) {
    throw new Error(`wire override value at "${pointer}" cannot be undefined`)
  }
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new Error(`wire override value at "${pointer}" is not JSON-serializable`)
  }
  return parseRawJsonValue(serialized)
}

function hasBodyOverrides(overrides: WireOverrideSpec): boolean {
  const hasSet = overrides.setBody !== undefined && Object.keys(overrides.setBody).length > 0
  const hasRemove = overrides.removeBody !== undefined && overrides.removeBody.length > 0
  return hasSet || hasRemove || overrides.transformExpr !== undefined
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase()
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower && existing !== name) {
      delete headers[existing]
    }
  }
  headers[name] = value
}

function mergeOperationHeaders(
  operation: ProtocolOperationSpec,
  overrideHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const authHeaderName =
    operation.auth.location === AUTH_LOCATION_HEADER ? operation.auth.name : undefined
  validateOverrideHeaders(overrideHeaders, authHeaderName)
  const merged: Record<string, string> = { ...operation.headers }
  for (const [name, value] of Object.entries(overrideHeaders)) {
    setHeaderCaseInsensitive(merged, name, value)
  }
  return merged
}

function buildDefaultRouteContext(compiledTarget: CompiledProtocol): ConversionContext {
  const identity = compiledTarget.getIdentity()
  return {
    source: identity,
    target: identity,
    model: '',
    operation: DEFAULT_OPERATION_NAME,
    transport: compiledTarget.getOperation(DEFAULT_OPERATION_NAME)?.transport ?? DEFAULT_TRANSPORT,
    responseWire: false,
  }
}

function ensureMissingParentContainers(root: JsonValue, pointer: string): JsonValue {
  const segments = parseJsonPointer(pointer)
  if (segments.length <= 1) {
    return root
  }
  let current = root
  let grandparentPointer = EMPTY_DOCUMENT_POINTER
  for (const segment of segments.slice(0, -1)) {
    if (PROTECTED_PROVENANCE_KEYS.has(segment)) {
      throw new Error(`wire override cannot create or alter protected ${segment}`)
    }
    const parentPointer = joinJsonPointers(grandparentPointer, [segment])
    const existing = readValueAtPointer(current, parentPointer)
    if (!isAbsentValue(existing)) {
      grandparentPointer = parentPointer
      continue
    }
    const grandparent =
      grandparentPointer === EMPTY_DOCUMENT_POINTER
        ? current
        : readValueAtPointer(current, grandparentPointer)
    if (!isObjectValue(grandparent)) {
      return current
    }
    current = setValueAtPointer(current, parentPointer, EMPTY_OBJECT_VALUE)
    grandparentPointer = parentPointer
  }
  return current
}

function materializeCanonicalObject(raw: JsonValue): JsonValue {
  if (!isObjectValue(raw)) {
    return raw
  }
  return encodeCanonicalObject(readJsonObject(raw))
}

/**
 * Validate static HTTP headers declared in a {@link WireOverrideSpec} against
 * protected auth/hop-by-hop headers and CRLF/NUL injection.
 */
export function validateOverrideHeaders(
  headers: Readonly<Record<string, string>>,
  authHeaderName?: string,
): void {
  const authHeaderLower = authHeaderName ? authHeaderName.toLowerCase() : undefined
  for (const [name, value] of Object.entries(headers)) {
    assertSafeHeaderEntry(name, value, authHeaderLower)
  }
}

/**
 * Validate static URL query parameters declared in a {@link WireOverrideSpec}
 * against protected auth query parameters and CRLF/NUL injection.
 */
export function validateOverrideQuery(
  query: Readonly<Record<string, string>>,
  authQueryName?: string,
): void {
  for (const [key, value] of Object.entries(query)) {
    assertSafeQueryEntry(key, value, authQueryName)
  }
}

/**
 * Build a valid `ConversionPolicy` v2 document with deterministic `wire`-phase
 * `set`, `remove`, and `transform` rules derived from `overrides`.
 */
export function buildWireOverrideConversionPolicy(
  layerId: string,
  overrides: WireOverrideSpec,
): ConversionPolicy {
  const normalizedId = normalizeLayerId(layerId || DEFAULT_LAYER_ID)
  const rules: ConversionRule[] = []
  let order = RULE_ORDER_STEP

  if (overrides.setBody !== undefined) {
    for (const pointer of Object.keys(overrides.setBody).sort()) {
      parseJsonPointer(pointer)
      const value = encodeLiteralJsonValue(overrides.setBody[pointer], pointer)
      rules.push({
        id: `${normalizedId}.set.${order}`,
        order,
        enabled: true,
        phase: ConversionPhase.WIRE,
        match: {},
        action: ConversionAction.SET,
        path: pointer,
        value,
      })
      order += RULE_ORDER_STEP
    }
  }

  if (overrides.removeBody !== undefined) {
    for (const pointer of overrides.removeBody) {
      parseJsonPointer(pointer)
      rules.push({
        id: `${normalizedId}.remove.${order}`,
        order,
        enabled: true,
        phase: ConversionPhase.WIRE,
        match: {},
        action: ConversionAction.REMOVE,
        path: pointer,
      })
      order += RULE_ORDER_STEP
    }
  }

  if (overrides.transformExpr !== undefined) {
    const rawTransform = encodeLiteralJsonValue(overrides.transformExpr, ROOT_JSON_POINTER)
    rules.push({
      id: `${normalizedId}.transform.${order}`,
      order,
      enabled: true,
      phase: ConversionPhase.WIRE,
      match: {},
      action: ConversionAction.TRANSFORM,
      expression: parseDslExpression(rawTransform),
    })
  }

  return {
    schemaVersion: CONVERSION_POLICY_SCHEMA_VERSION,
    id: normalizedId,
    name: normalizedId,
    mode: ConversionMode.COMPATIBLE,
    rules,
  }
}

/**
 * Apply `ConversionWire` request-body overrides to an encoded wire {@link JsonValue}.
 *
 * Missing intermediate object containers for nested `setBody` pointers (such as
 * `/chat_template_kwargs/enable_thinking`) are created automatically without
 * disturbing sibling keys. Provenance protection (`protectConversionProvenance`)
 * and RFC 8259 validity are always enforced; full `spec.json` contract validation
 * runs when `overrides.allowUnmodeledWireFields === false`.
 */
export function applyWireOverridesToJson(
  compiledTarget: CompiledProtocol,
  wireValue: JsonValue,
  overrides: WireOverrideSpec,
  route?: ConversionContext,
): JsonValue {
  if (!hasBodyOverrides(overrides)) {
    return wireValue
  }
  if (!isValidRfc8259Json(wireValue.raw)) {
    throw new Error('wire override input is not valid RFC 8259 JSON')
  }

  let prepared = wireValue
  if (overrides.setBody !== undefined) {
    for (const pointer of Object.keys(overrides.setBody).sort()) {
      prepared = ensureMissingParentContainers(prepared, pointer)
    }
  }

  const policy = buildWireOverrideConversionPolicy(DEFAULT_LAYER_ID, overrides)
  const compiledConversion = compileConversion(policy)
  const effectiveRoute = route ?? buildDefaultRouteContext(compiledTarget)
  const transformed = compiledConversion.transformWire(prepared, effectiveRoute)
  const normalized = materializeCanonicalObject(transformed)

  if (!isValidRfc8259Json(normalized.raw)) {
    throw new Error('wire override output is not valid RFC 8259 JSON')
  }
  protectConversionProvenance(wireValue, normalized)

  if (overrides.allowUnmodeledWireFields === false) {
    compiledTarget.validateRequestOutput(normalized)
  }

  return normalized
}

/**
 * Return a copy of `operation` with validated static `headers` and `query`
 * parameters merged from `overrides`. Protected auth/hop-by-hop headers,
 * auth query parameters, and CRLF/NUL characters are rejected.
 */
export function mergeOperationTransportOverrides(
  operation: ProtocolOperationSpec,
  overrides: WireOverrideSpec,
): ProtocolOperationSpec {
  const overrideHeaders =
    overrides.headers !== undefined && Object.keys(overrides.headers).length > 0
      ? overrides.headers
      : undefined
  const overrideQuery =
    overrides.query !== undefined && Object.keys(overrides.query).length > 0
      ? overrides.query
      : undefined
  if (overrideHeaders === undefined && overrideQuery === undefined) {
    return operation
  }

  const nextHeaders =
    overrideHeaders !== undefined
      ? mergeOperationHeaders(operation, overrideHeaders)
      : operation.headers

  let nextQuery = operation.query
  if (overrideQuery !== undefined) {
    const authQueryName =
      operation.auth.location === AUTH_LOCATION_QUERY ? operation.auth.name : undefined
    validateOverrideQuery(overrideQuery, authQueryName)
    nextQuery = { ...operation.query, ...overrideQuery }
  }

  return {
    ...operation,
    headers: nextHeaders,
    query: nextQuery,
  }
}
