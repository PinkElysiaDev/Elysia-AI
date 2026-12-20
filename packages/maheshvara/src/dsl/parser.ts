/**
 * Strict DSL 3 JSON expression parser, 31-field presence mask validator,
 * and compact read shorthand parser/formatter matching Go `definition.go`.
 */

import { IssueCode, type ProtocolError } from '../core/index.ts'
import type { RejectDiagnosticSpec } from '../spec/index.ts'
import {
  ABSENT_VALUE,
  classifyValueType,
  decodeBooleanValue,
  decodeStringValue,
  escapeJsonPointerToken,
  isAbsentValue,
  isArrayValue,
  isObjectValue,
  isStringValue,
  JSON_SCHEMA_TYPES,
  type JsonSchemaType,
  type JsonValue,
  parseJsonPointer,
  readJsonArray,
  readJsonObject,
  readJsonObjectEntriesPreservingOrder,
} from '../value/index.ts'
import {
  COMPACT_READ_PATTERN,
  DSL_OPERATION_MAP,
  type DslExpression,
  type DslFieldDiagnostic,
  DslOp,
  type DslOperationInfo,
  EXPRESSION_FIELD_BITS,
  EXPRESSION_FIELD_NAMES,
  type ExpressionFieldName,
  hasExpressionField,
  READ_SCOPE_SET,
} from './ast.ts'
import { createDslError } from './types.ts'

const PARSE_STAGE = 'wire'
const DEFAULT_EXPRESSION_PATH = '/expression'
const READ_SCOPE_BINDING = 'binding'
const BIT_INDEX_MAX = 31
const COMPACT_READ_MASK =
  EXPRESSION_FIELD_BITS.op | EXPRESSION_FIELD_BITS.from | EXPRESSION_FIELD_BITS.path
const VALID_SCHEMA_TYPES: ReadonlySet<string> = new Set(Object.values(JSON_SCHEMA_TYPES))

const FIELD_BIT_LOOKUP: ReadonlyMap<string, number> = new Map(
  EXPRESSION_FIELD_NAMES.map((name) => [name, EXPRESSION_FIELD_BITS[name]]),
)

function createParseError(path: string, reason: string): ProtocolError {
  return createDslError(IssueCode.INVALID_DEFINITION, path, reason, { stage: PARSE_STAGE })
}

/** Parse a compact read shorthand string (`$input/path`, `$binding/escaped/path`, etc.). */
export function parseCompactRead(shorthand: string, path = DEFAULT_EXPRESSION_PATH): DslExpression {
  if (!COMPACT_READ_PATTERN.test(shorthand)) {
    throw createParseError(
      path,
      'compact read requires an explicit input scope and valid RFC 6901 pointer',
    )
  }
  const withoutDollar = shorthand.slice(1)
  const firstSlash = withoutDollar.indexOf('/')
  const from = firstSlash === -1 ? withoutDollar : withoutDollar.slice(0, firstSlash)
  if (!READ_SCOPE_SET.has(from)) {
    throw createParseError(path, `compact read scope "${from}" is not supported`)
  }
  let rest = firstSlash === -1 ? '' : withoutDollar.slice(firstSlash + 1)
  let hasPointer = firstSlash !== -1
  let name: string | undefined
  let presentMask = COMPACT_READ_MASK

  if (from === READ_SCOPE_BINDING) {
    if (!hasPointer) {
      throw createParseError(path, 'compact binding read requires an escaped binding name')
    }
    const nextSlash = rest.indexOf('/')
    const encodedName = nextSlash === -1 ? rest : rest.slice(0, nextSlash)
    if (encodedName.length === 0) {
      throw createParseError(path, 'compact binding read requires a nonempty binding name')
    }
    const [decodedName] = parseJsonPointer(`/${encodedName}`)
    if (decodedName === undefined) {
      throw createParseError(path, 'compact binding read requires a nonempty binding name')
    }
    name = decodedName
    presentMask |= EXPRESSION_FIELD_BITS.name
    hasPointer = nextSlash !== -1
    rest = nextSlash === -1 ? '' : rest.slice(nextSlash + 1)
  }

  const pointerPath = hasPointer ? `/${rest}` : ''
  parseJsonPointer(pointerPath)

  return {
    presentMask,
    unknownKeys: [],
    isCompactRead: true,
    op: DslOp.READ,
    from,
    name,
    path: pointerPath,
  }
}

/** Format a {@link DslExpression} as compact shorthand when eligible. */
export function formatCompactRead(expression: DslExpression): string | undefined {
  if (
    expression.op !== DslOp.READ ||
    expression.required === true ||
    expression.from === undefined ||
    !READ_SCOPE_SET.has(expression.from)
  ) {
    return undefined
  }
  const pointerPath = expression.path ?? ''
  try {
    parseJsonPointer(pointerPath)
  } catch {
    return undefined
  }
  if (expression.from === READ_SCOPE_BINDING) {
    if (!expression.name) {
      return undefined
    }
    return `$binding/${escapeJsonPointerToken(expression.name)}${pointerPath}`
  }
  return `$${expression.from}${pointerPath}`
}

/** Parse a raw {@link JsonValue} into a validated {@link DslExpression} AST node. */
export function parseDslExpression(raw: JsonValue, path = DEFAULT_EXPRESSION_PATH): DslExpression {
  if (isStringValue(raw)) {
    return parseCompactRead(decodeStringValue(raw), path)
  }
  if (!isObjectValue(raw)) {
    throw createParseError(path, 'expression must be a JSON object or compact read string')
  }

  const entries = readJsonObjectEntriesPreservingOrder(raw)
  let presentMask = 0
  const unknownKeys: string[] = []
  const fieldValues = new Map<string, JsonValue>()

  for (const entry of entries) {
    const bit = FIELD_BIT_LOOKUP.get(entry.key)
    if (bit === undefined) {
      unknownKeys.push(entry.key)
      continue
    }
    if ((presentMask & bit) !== 0) {
      throw createParseError(
        `${path}/${escapeJsonPointerToken(entry.key)}`,
        `duplicate expression field "${entry.key}"`,
      )
    }
    presentMask |= bit
    fieldValues.set(entry.key, entry.value)
  }

  const opRaw = fieldValues.get('op')
  const op = opRaw !== undefined ? expectString(opRaw, `${path}/op`) : ''
  const operationInfo = DSL_OPERATION_MAP.get(op)
  if (operationInfo === undefined) {
    throw createParseError(`${path}/op`, `unsupported mapping operation "${op}"`)
  }

  const [firstUnknownKey] = unknownKeys
  if (firstUnknownKey !== undefined) {
    throw createParseError(
      `${path}/${escapeJsonPointerToken(firstUnknownKey)}`,
      `field "${firstUnknownKey}" is not allowed for ${op}`,
    )
  }

  const parsed: DslExpression = {
    presentMask,
    unknownKeys,
    isCompactRead: false,
    op,
    operation: readOptionalString(fieldValues, 'operation', path),
    name: readOptionalString(fieldValues, 'name', path),
    namespace: readOptionalString(fieldValues, 'namespace', path),
    keyMode: readOptionalString(fieldValues, 'keyMode', path),
    from: readOptionalString(fieldValues, 'from', path),
    path: readOptionalString(fieldValues, 'path', path),
    value: fieldValues.get('value'),
    fields: readOptionalExpressionMap(fieldValues, 'fields', path),
    items: readOptionalExpressionArray(fieldValues, 'items', path),
    hasItemsField: fieldValues.has('items'),
    source: readOptionalChild(fieldValues, 'source', path),
    body: readOptionalChild(fieldValues, 'body', path),
    when: readOptionalChild(fieldValues, 'when', path),
    thenBranch: readOptionalChild(fieldValues, 'then', path),
    otherwise: readOptionalChild(fieldValues, 'otherwise', path),
    cases: readOptionalExpressionMap(fieldValues, 'cases', path),
    values: readOptionalValueMap(fieldValues, 'values', path),
    to: readOptionalSchemaType(fieldValues, 'to', path),
    key: readOptionalString(fieldValues, 'key', path),
    keys: readOptionalStringArray(fieldValues, 'keys', path),
    hasKeysField: fieldValues.has('keys'),
    prefixes: readOptionalStringArray(fieldValues, 'prefixes', path),
    hasPrefixesField: fieldValues.has('prefixes'),
    policy: readOptionalString(fieldValues, 'policy', path),
    onConflict: readOptionalFieldDiagnostic(fieldValues, 'onConflict', path),
    onUnknown: readOptionalFieldDiagnostic(fieldValues, 'onUnknown', path),
    diagnostic: readOptionalRejectDiagnostic(fieldValues, 'diagnostic', path),
    reason: readOptionalString(fieldValues, 'reason', path),
    ref: readOptionalString(fieldValues, 'ref', path),
    required: readOptionalBoolean(fieldValues, 'required', path),
    region: readOptionalString(fieldValues, 'region', path),
    scope: readOptionalString(fieldValues, 'scope', path),
    domain: readOptionalString(fieldValues, 'domain', path),
  }

  validateExpressionFieldMask(parsed, operationInfo, path)
  return parsed
}

/** Validate an expression's present/value fields against its operation's 31-field bitmask. */
export function validateExpressionFieldMask(
  expression: DslExpression,
  info: DslOperationInfo,
  path: string,
): void {
  const [firstUnknownKey] = expression.unknownKeys
  if (firstUnknownKey !== undefined) {
    throw createParseError(
      `${path}/${escapeJsonPointerToken(firstUnknownKey)}`,
      `field "${firstUnknownKey}" is not allowed for ${info.name}`,
    )
  }
  const valueMask = computeValueFieldMask(expression)
  for (const mask of [expression.presentMask, valueMask]) {
    const forbidden = mask & ~info.allowedMask
    if (forbidden !== 0) {
      const bitIndex = Math.clz32(forbidden & -forbidden)
      const fieldIndex = BIT_INDEX_MAX - bitIndex
      const key = EXPRESSION_FIELD_NAMES[fieldIndex] ?? 'unknown'
      throw createParseError(`${path}/${key}`, `field "${key}" is not allowed for ${info.name}`)
    }
  }
  const missing =
    info.requiredMask & ~(valueMask | EXPRESSION_FIELD_BITS.region | EXPRESSION_FIELD_BITS.domain)
  if (missing !== 0) {
    for (const key of info.required) {
      if (hasExpressionField(missing, key)) {
        throw createParseError(`${path}/${key}`, `${key} is required for ${info.name}`)
      }
    }
  }
  if (
    expression.op === DslOp.READ &&
    expression.from !== READ_SCOPE_BINDING &&
    (Boolean(expression.name) || hasExpressionField(expression.presentMask, 'name'))
  ) {
    throw createParseError(`${path}/name`, 'name requires the binding scope')
  }
  if (expression.values !== undefined) {
    for (const [key, member] of Object.entries(expression.values)) {
      if (isAbsentValue(member)) {
        throw createParseError(
          `${path}/values/${escapeJsonPointerToken(key)}`,
          'absent JSON value requires omission',
        )
      }
    }
  }
}

function computeValueFieldMask(expression: DslExpression): number {
  let mask = EXPRESSION_FIELD_BITS.op
  const setIf = (isPresent: boolean, field: ExpressionFieldName): void => {
    if (isPresent) {
      mask |= EXPRESSION_FIELD_BITS[field]
    }
  }
  setIf(Boolean(expression.operation), 'operation')
  setIf(Boolean(expression.name), 'name')
  setIf(Boolean(expression.namespace), 'namespace')
  setIf(Boolean(expression.keyMode), 'keyMode')
  setIf(Boolean(expression.from), 'from')
  setIf(Boolean(expression.path), 'path')
  setIf(expression.value !== undefined && !isAbsentValue(expression.value), 'value')
  setIf(expression.fields !== undefined && Object.keys(expression.fields).length > 0, 'fields')
  setIf(expression.items !== undefined && expression.items.length > 0, 'items')
  setIf(expression.source !== undefined, 'source')
  setIf(expression.body !== undefined, 'body')
  setIf(expression.when !== undefined, 'when')
  setIf(expression.thenBranch !== undefined, 'then')
  setIf(expression.otherwise !== undefined, 'otherwise')
  setIf(expression.cases !== undefined && Object.keys(expression.cases).length > 0, 'cases')
  setIf(expression.values !== undefined && Object.keys(expression.values).length > 0, 'values')
  setIf(Boolean(expression.to), 'to')
  setIf(Boolean(expression.key), 'key')
  setIf(expression.keys !== undefined || Boolean(expression.hasKeysField), 'keys')
  setIf(expression.prefixes !== undefined || Boolean(expression.hasPrefixesField), 'prefixes')
  setIf(Boolean(expression.policy), 'policy')
  setIf(expression.onConflict !== undefined, 'onConflict')
  setIf(expression.onUnknown !== undefined, 'onUnknown')
  setIf(expression.diagnostic !== undefined, 'diagnostic')
  setIf(Boolean(expression.reason), 'reason')
  setIf(Boolean(expression.ref), 'ref')
  setIf(expression.required === true, 'required')
  setIf(Boolean(expression.region), 'region')
  setIf(Boolean(expression.scope), 'scope')
  setIf(Boolean(expression.domain), 'domain')
  return mask
}

function expectString(raw: JsonValue, path: string): string {
  if (!isStringValue(raw)) {
    throw createParseError(path, 'expected a string')
  }
  return decodeStringValue(raw)
}

function readOptionalString(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): string | undefined {
  const raw = map.get(key)
  return raw === undefined ? undefined : expectString(raw, `${basePath}/${key}`)
}

function readOptionalBoolean(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): boolean | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  if (classifyValueType(raw) !== 'boolean') {
    throw createParseError(`${basePath}/${key}`, 'expected a boolean')
  }
  return decodeBooleanValue(raw)
}

function readOptionalSchemaType(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): JsonSchemaType | undefined {
  const text = readOptionalString(map, key, basePath)
  if (text === undefined) {
    return undefined
  }
  if (!VALID_SCHEMA_TYPES.has(text)) {
    throw createParseError(`${basePath}/${key}`, `unknown JSON type "${text}"`)
  }
  return text as JsonSchemaType
}

function readOptionalChild(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): DslExpression | undefined {
  const raw = map.get(key)
  return raw === undefined ? undefined : parseDslExpression(raw, `${basePath}/${key}`)
}

function readOptionalExpressionArray(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): readonly DslExpression[] | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  if (!isArrayValue(raw)) {
    throw createParseError(`${basePath}/${key}`, 'expected an array')
  }
  return readJsonArray(raw).map((item, index) =>
    parseDslExpression(item, `${basePath}/${key}/${index}`),
  )
}

function readOptionalStringArray(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): readonly string[] | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  if (!isArrayValue(raw)) {
    throw createParseError(`${basePath}/${key}`, 'expected an array')
  }
  return readJsonArray(raw).map((item, index) => expectString(item, `${basePath}/${key}/${index}`))
}

function readOptionalExpressionMap(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): Readonly<Record<string, DslExpression>> | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  if (!isObjectValue(raw)) {
    throw createParseError(`${basePath}/${key}`, 'expected an object')
  }
  const result: Record<string, DslExpression> = {}
  for (const [entryKey, entryValue] of Object.entries(readJsonObject(raw))) {
    result[entryKey] = parseDslExpression(
      entryValue,
      `${basePath}/${key}/${escapeJsonPointerToken(entryKey)}`,
    )
  }
  return result
}

function readOptionalValueMap(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): Readonly<Record<string, JsonValue>> | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  if (!isObjectValue(raw)) {
    throw createParseError(`${basePath}/${key}`, 'expected an object')
  }
  return readJsonObject(raw)
}

function readDiagnosticFields(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
):
  | { readonly diagnosticPath: string; readonly fields: Readonly<Record<string, JsonValue>> }
  | undefined {
  const raw = map.get(key)
  if (raw === undefined) {
    return undefined
  }
  const diagnosticPath = `${basePath}/${key}`
  if (!isObjectValue(raw)) {
    throw createParseError(diagnosticPath, 'expected a diagnostic object')
  }
  return { diagnosticPath, fields: readJsonObject(raw) }
}

function readOptionalFieldDiagnostic(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): DslFieldDiagnostic | undefined {
  const parsed = readDiagnosticFields(map, key, basePath)
  if (parsed === undefined) {
    return undefined
  }
  const { diagnosticPath, fields } = parsed
  const code = expectString(fields.code ?? ABSENT_VALUE, `${diagnosticPath}/code`)
  const stage = expectString(fields.stage ?? ABSENT_VALUE, `${diagnosticPath}/stage`)
  const pathPrefix =
    fields.pathPrefix !== undefined
      ? expectString(fields.pathPrefix, `${diagnosticPath}/pathPrefix`)
      : ''
  const reason = expectString(fields.reason ?? ABSENT_VALUE, `${diagnosticPath}/reason`)
  const suggestion =
    fields.suggestion !== undefined
      ? expectString(fields.suggestion, `${diagnosticPath}/suggestion`)
      : undefined
  return { code, stage, pathPrefix, reason, suggestion }
}

function readOptionalRejectDiagnostic(
  map: ReadonlyMap<string, JsonValue>,
  key: ExpressionFieldName,
  basePath: string,
): RejectDiagnosticSpec | undefined {
  const parsed = readDiagnosticFields(map, key, basePath)
  if (parsed === undefined) {
    return undefined
  }
  const { diagnosticPath, fields } = parsed
  const code = expectString(
    fields.code ?? ABSENT_VALUE,
    `${diagnosticPath}/code`,
  ) as RejectDiagnosticSpec['code']
  const stage = expectString(fields.stage ?? ABSENT_VALUE, `${diagnosticPath}/stage`)
  const suggestion =
    fields.suggestion !== undefined
      ? expectString(fields.suggestion, `${diagnosticPath}/suggestion`)
      : undefined
  const direction =
    fields.direction !== undefined
      ? (expectString(
          fields.direction,
          `${diagnosticPath}/direction`,
        ) as RejectDiagnosticSpec['direction'])
      : undefined
  const diagFieldPath =
    fields.path !== undefined ? expectString(fields.path, `${diagnosticPath}/path`) : undefined
  return { code, stage, suggestion, direction, path: diagFieldPath }
}
