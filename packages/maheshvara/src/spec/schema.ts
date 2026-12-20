/**
 * `ValueSchema` compiler and runtime validator matching Go `validateSchema` and
 * `wireSchemaPlan` semantics across all 8 JSON schema types, exact numeric bounds,
 * `allowUnknown: false` defaults, and resource limits.
 */

import { DEFAULT_LIMITS, IssueCode, type Limits } from '../core/index.ts'
import {
  areValuesSemanticallyEqual,
  classifyJsonKind,
  classifyValueType,
  isAbsentValue,
  isIntegralJsonNumber,
  isJsonTypeAssignable,
  JSON_SCHEMA_TYPES,
  JSON_VALUE_KINDS,
  type JsonSchemaType,
  type JsonValue,
  type JsonValueKind,
  MAX_NUMERIC_CONVERSION_DIGITS,
  readJsonArray,
  readJsonObject,
  trimJsonWhitespace,
} from '../value/index.ts'
import {
  createSpecError,
  measureUtf8ByteLength,
  sortStrings,
  type ValueSchema,
  WIRE_STAGE,
} from './types.ts'

const VALID_SCHEMA_TYPES: ReadonlySet<string> = new Set(Object.values(JSON_SCHEMA_TYPES))
const EXPONENT_PATTERN = /[eE]([-+]?[0-9]+)$/
const COMPILED_SCHEMA_BRAND = Symbol('CompiledValueSchema')

const DEFAULT_SCHEMA_PATH = '/schema'
const ROOT_PATH = '/'
const INITIAL_COMPILE_DEPTH = 1

const REASON_SCHEMA_DEPTH = 'exceeds schema depth limit'
const REASON_OBJECT_RULES_ON_NON_OBJECT = 'declares object rules for a non-object'
const REASON_ITEMS_ON_NON_ARRAY = 'declares items for a non-array'
const REASON_ENUM_ABSENT = 'enum contains an absent value'
const REASON_ENUM_INCOMPATIBLE = 'enum contains an incompatible value'
const REASON_ENUM_NUMERIC_BOUNDS = 'enum numeric literal exceeds conversion bounds'
const REASON_VALUE_MISSING = 'value is missing'
const REASON_NUMERIC_BOUNDS = 'numeric literal exceeds conversion bounds'
const REASON_NOT_IN_ENUM = 'value is not in the declared enum'

/** Resource metrics collected while scanning a single JSON value. */
export interface JsonValueMetrics {
  readonly nodes: number
  readonly maxDepth: number
  readonly bytes: number
}

/** Pre-validated immutable representation of a {@link ValueSchema}. */
export interface CompiledValueSchema {
  readonly [COMPILED_SCHEMA_BRAND]: true
  readonly source: ValueSchema
  readonly type: JsonSchemaType
  readonly isNullable: boolean
  readonly canAllowUnknown: boolean
  readonly required: readonly string[]
  readonly properties: ReadonlyMap<string, CompiledValueSchema>
  readonly items: CompiledValueSchema | null
  readonly enumValues: readonly JsonValue[]
}

/** Return true when `value` is already a compiled schema plan. */
export function isCompiledValueSchema(
  value: CompiledValueSchema | ValueSchema,
): value is CompiledValueSchema {
  return COMPILED_SCHEMA_BRAND in value
}

/**
 * Validate and compile a {@link ValueSchema} within `limits.depth`, rejecting
 * unknown types, misplaced object/array keywords, invalid `required` keys,
 * and incompatible `enum` entries.
 */
export function compileValueSchema(
  schema: ValueSchema,
  path = DEFAULT_SCHEMA_PATH,
  limits: Limits = DEFAULT_LIMITS,
): CompiledValueSchema {
  return compileSchemaNode(schema, path, INITIAL_COMPILE_DEPTH, limits)
}

function compileSchemaNode(
  schema: ValueSchema,
  path: string,
  depth: number,
  limits: Limits,
): CompiledValueSchema {
  validateSchemaKeywords(schema, path, depth, limits)
  const properties = compileSchemaProperties(schema.properties, path, depth, limits)
  const required = compileSchemaRequiredKeys(schema.required, properties, path)
  const items =
    schema.items !== undefined
      ? compileSchemaNode(schema.items, `${path}/items`, depth + 1, limits)
      : null
  const enumValues = validateSchemaEnumValues(schema, path)

  return {
    [COMPILED_SCHEMA_BRAND]: true,
    source: schema,
    type: schema.type,
    isNullable: Boolean(schema.nullable),
    canAllowUnknown: Boolean(schema.allowUnknown),
    required,
    properties,
    items,
    enumValues,
  }
}

function validateSchemaKeywords(
  schema: ValueSchema,
  path: string,
  depth: number,
  limits: Limits,
): void {
  if (depth > limits.depth) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_SCHEMA_DEPTH, {
      stage: WIRE_STAGE,
    })
  }
  if (!VALID_SCHEMA_TYPES.has(schema.type)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      path,
      `has unsupported type "${schema.type}"`,
      { stage: WIRE_STAGE },
    )
  }
  const hasProperties = schema.properties !== undefined && Object.keys(schema.properties).length > 0
  const hasRequired = schema.required !== undefined && schema.required.length > 0
  if (
    schema.type !== JSON_SCHEMA_TYPES.OBJECT &&
    (hasProperties || hasRequired || Boolean(schema.allowUnknown))
  ) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_OBJECT_RULES_ON_NON_OBJECT, {
      stage: WIRE_STAGE,
    })
  }
  if (schema.type !== JSON_SCHEMA_TYPES.ARRAY && schema.items !== undefined) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_ITEMS_ON_NON_ARRAY, {
      stage: WIRE_STAGE,
    })
  }
}

function compileSchemaProperties(
  rawProperties: Readonly<Record<string, ValueSchema>> | undefined,
  path: string,
  depth: number,
  limits: Limits,
): Map<string, CompiledValueSchema> {
  const properties = new Map<string, CompiledValueSchema>()
  if (rawProperties === undefined) {
    return properties
  }
  for (const key of sortStrings(Object.keys(rawProperties))) {
    const child = rawProperties[key]
    if (child !== undefined) {
      properties.set(key, compileSchemaNode(child, `${path}/properties/${key}`, depth + 1, limits))
    }
  }
  return properties
}

function compileSchemaRequiredKeys(
  rawRequired: readonly string[] | undefined,
  properties: ReadonlyMap<string, CompiledValueSchema>,
  path: string,
): string[] {
  if (rawRequired === undefined || rawRequired.length === 0) {
    return []
  }
  const required: string[] = []
  const seenRequired = new Set<string>()
  for (const key of rawRequired) {
    if (!properties.has(key) || seenRequired.has(key)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        path,
        `required key "${key}" is unknown or duplicate`,
        { stage: WIRE_STAGE },
      )
    }
    seenRequired.add(key)
    required.push(key)
  }
  return required
}

function validateSchemaEnumValues(schema: ValueSchema, path: string): readonly JsonValue[] {
  if (schema.enum === undefined || schema.enum.length === 0) {
    return []
  }
  const enumValues = [...schema.enum]
  const enumPath = `${path}/enum`
  for (const entry of enumValues) {
    if (isAbsentValue(entry)) {
      throw createSpecError(IssueCode.INVALID_DEFINITION, enumPath, REASON_ENUM_ABSENT, {
        stage: WIRE_STAGE,
      })
    }
    const entryType = classifyValueType(entry)
    const isNullAllowed = Boolean(schema.nullable) && entryType === JSON_SCHEMA_TYPES.NULL
    if (!isNullAllowed && !isJsonTypeAssignable(entryType, schema.type)) {
      throw createSpecError(IssueCode.INVALID_DEFINITION, enumPath, REASON_ENUM_INCOMPATIBLE, {
        stage: WIRE_STAGE,
      })
    }
    if (isNumericLexemeOutOfBounds(entry, classifyJsonKind(entry))) {
      throw createSpecError(IssueCode.INVALID_DEFINITION, enumPath, REASON_ENUM_NUMERIC_BOUNDS, {
        stage: WIRE_STAGE,
      })
    }
  }
  return enumValues
}

/**
 * Resolve a sub-schema along RFC 6901 pointer tokens. Returns `undefined` when
 * the pointer steps into an open or untyped region.
 */
export function resolveSchemaAtPointer(
  schema: ValueSchema | undefined,
  pointerTokens: readonly string[],
): ValueSchema | undefined {
  let current = schema
  for (const token of pointerTokens) {
    if (current === undefined) {
      return undefined
    }
    if (current.type === JSON_SCHEMA_TYPES.OBJECT) {
      const child = current.properties?.[token]
      if (child !== undefined) {
        current = child
        continue
      }
      if (!current.allowUnknown) {
        throw createSpecError(
          IssueCode.INVALID_DEFINITION,
          `/${token}`,
          `pointer references unknown property "${token}"`,
          { stage: WIRE_STAGE },
        )
      }
      return undefined
    }
    if (current.type === JSON_SCHEMA_TYPES.ARRAY) {
      current = current.items
      continue
    }
    if (current.type === JSON_SCHEMA_TYPES.ANY) {
      return undefined
    }
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `/${token}`,
      `pointer cannot descend into schema type "${current.type}"`,
      { stage: WIRE_STAGE },
    )
  }
  return current
}

/**
 * Measure a JSON value's UTF-8 byte length, node count, and maximum nesting depth,
 * throwing `ProtocolError(limit_exceeded)` when any configured limit is breached.
 */
export function measureJsonValueLimits(
  value: JsonValue,
  limits: Limits = DEFAULT_LIMITS,
  path = ROOT_PATH,
  initialDepth = 0,
): JsonValueMetrics {
  const bytes = measureUtf8ByteLength(value.raw)
  if (bytes > limits.bufferBytes) {
    throw createSpecError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `wire document bytes (${bytes}) exceed limit (${limits.bufferBytes})`,
      { stage: WIRE_STAGE },
    )
  }
  const metricsState = { nodes: 0, maxDepth: initialDepth }
  measureNode(value, initialDepth, path, limits, metricsState)
  return { nodes: metricsState.nodes, maxDepth: metricsState.maxDepth, bytes }
}

function measureNode(
  value: JsonValue,
  depth: number,
  path: string,
  limits: Limits,
  metricsState: { nodes: number; maxDepth: number },
): void {
  metricsState.nodes += 1
  if (metricsState.nodes > limits.nodes) {
    throw createSpecError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `wire document nodes (${metricsState.nodes}) exceed limit (${limits.nodes})`,
      { stage: WIRE_STAGE },
    )
  }
  if (depth > limits.depth) {
    throw createSpecError(
      IssueCode.LIMIT_EXCEEDED,
      path,
      `wire document depth (${depth}) exceeds limit (${limits.depth})`,
      { stage: WIRE_STAGE },
    )
  }
  if (depth > metricsState.maxDepth) {
    metricsState.maxDepth = depth
  }

  const kind = classifyJsonKind(value)
  if (kind === JSON_VALUE_KINDS.OBJECT) {
    const members = readJsonObject(value)
    for (const [key, member] of Object.entries(members)) {
      measureNode(member, depth + 1, appendPointerSegment(path, key), limits, metricsState)
    }
    return
  }
  if (kind === JSON_VALUE_KINDS.ARRAY) {
    const items = readJsonArray(value)
    for (const [index, item] of items.entries()) {
      measureNode(item, depth + 1, appendPointerSegment(path, String(index)), limits, metricsState)
    }
  }
}

/**
 * Validate a raw {@link JsonValue} against a compiled or raw {@link ValueSchema},
 * enforcing resource limits, numeric bounds, exact `integer` parity (`1.0` accepted),
 * `allowUnknown: false` defaults, `nullable`, and semantic `enum` equality.
 */
export function validateValueAgainstSchema(
  value: JsonValue,
  schema: CompiledValueSchema | ValueSchema,
  path = '',
  limits: Limits = DEFAULT_LIMITS,
): void {
  const diagnosticPath = normalizeDiagnosticPath(path)
  if (isAbsentValue(value)) {
    throw createSpecError(IssueCode.INVALID_INPUT, diagnosticPath, REASON_VALUE_MISSING, {
      stage: WIRE_STAGE,
    })
  }
  const compiled = isCompiledValueSchema(schema)
    ? schema
    : compileValueSchema(schema, DEFAULT_SCHEMA_PATH, limits)
  measureJsonValueLimits(value, limits, diagnosticPath)
  validateNode(value, compiled, path)
}

function validateNode(value: JsonValue, schema: CompiledValueSchema | null, path: string): void {
  const diagnosticPath = normalizeDiagnosticPath(path)
  const kind = classifyJsonKind(value)
  if (isNumericLexemeOutOfBounds(value, kind)) {
    throw createSpecError(IssueCode.INVALID_INPUT, diagnosticPath, REASON_NUMERIC_BOUNDS, {
      stage: WIRE_STAGE,
    })
  }
  if (schema !== null) {
    if (schema.isNullable && kind === JSON_VALUE_KINDS.NULL) {
      return
    }
    if (!isMatchingSchemaType(value, kind, schema.type)) {
      throw createSpecError(
        IssueCode.INVALID_INPUT,
        diagnosticPath,
        `expected type "${schema.type}"`,
        { stage: WIRE_STAGE },
      )
    }
  }
  if (kind === JSON_VALUE_KINDS.OBJECT) {
    validateObjectMembers(value, schema, path)
  } else if (kind === JSON_VALUE_KINDS.ARRAY) {
    validateArrayItems(value, schema, path)
  }
  if (
    schema !== null &&
    schema.enumValues.length > 0 &&
    !isInEnumValues(value, schema.enumValues)
  ) {
    throw createSpecError(IssueCode.INVALID_INPUT, diagnosticPath, REASON_NOT_IN_ENUM, {
      stage: WIRE_STAGE,
    })
  }
}

function validateObjectMembers(
  value: JsonValue,
  schema: CompiledValueSchema | null,
  path: string,
): void {
  const members = readJsonObject(value)
  if (schema !== null) {
    for (const requiredKey of schema.required) {
      if (!Object.hasOwn(members, requiredKey)) {
        throw createSpecError(
          IssueCode.INVALID_INPUT,
          `${path}/${requiredKey}`,
          `missing required property "${requiredKey}"`,
          { stage: WIRE_STAGE },
        )
      }
    }
  }
  for (const [key, member] of Object.entries(members)) {
    const childPath = `${path}/${key}`
    const childSchema = schema?.properties.get(key) ?? null
    if (
      schema !== null &&
      childSchema === null &&
      schema.type === JSON_SCHEMA_TYPES.OBJECT &&
      !schema.canAllowUnknown
    ) {
      throw createSpecError(
        IssueCode.INVALID_INPUT,
        childPath,
        `unknown property "${key}" is not allowed`,
        { stage: WIRE_STAGE },
      )
    }
    validateNode(member, childSchema, childPath)
  }
}

function validateArrayItems(
  value: JsonValue,
  schema: CompiledValueSchema | null,
  path: string,
): void {
  const items = readJsonArray(value)
  const itemSchema = schema?.items ?? null
  for (const [index, item] of items.entries()) {
    validateNode(item, itemSchema, `${path}/${index}`)
  }
}

function isMatchingSchemaType(
  value: JsonValue,
  kind: JsonValueKind,
  expectedType: JsonSchemaType,
): boolean {
  if (expectedType === JSON_SCHEMA_TYPES.ANY) {
    return kind !== JSON_VALUE_KINDS.MISSING
  }
  if (expectedType === JSON_SCHEMA_TYPES.INTEGER) {
    return kind === JSON_VALUE_KINDS.NUMBER && isIntegralJsonNumber(trimJsonWhitespace(value.raw))
  }
  return kind === expectedType
}

function isInEnumValues(value: JsonValue, enumValues: readonly JsonValue[]): boolean {
  return enumValues.some((allowed) => areValuesSemanticallyEqual(value, allowed))
}

function isNumericLexemeOutOfBounds(value: JsonValue, kind: JsonValueKind): boolean {
  if (kind !== JSON_VALUE_KINDS.NUMBER) {
    return false
  }
  const text = trimJsonWhitespace(value.raw)
  if (text.length > MAX_NUMERIC_CONVERSION_DIGITS) {
    return true
  }
  const exponentMatch = EXPONENT_PATTERN.exec(text)
  const exponentText = exponentMatch?.[1]
  if (exponentText === undefined) {
    return false
  }
  const exponent = Number(exponentText)
  return (
    !Number.isSafeInteger(exponent) ||
    exponent < -MAX_NUMERIC_CONVERSION_DIGITS ||
    exponent > MAX_NUMERIC_CONVERSION_DIGITS
  )
}

function normalizeDiagnosticPath(path: string): string {
  return path === '' ? ROOT_PATH : path
}

function appendPointerSegment(basePath: string, segment: string): string {
  return `${basePath === ROOT_PATH ? '' : basePath}/${segment}`
}
