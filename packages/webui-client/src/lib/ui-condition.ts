import type { ControlPlaneUiConditionExpr } from '@elysia-ai/webui/contracts'

const MAX_CONDITION_REGEX_LENGTH = 256
const MAX_CONDITION_DEPTH = 12
const PARENT_SEGMENT = '..'
const PATH_DOT_SEPARATOR = '.'
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveRelativeFieldSegments(
  fieldPath: string,
  parentPath: readonly string[],
): readonly string[] {
  if (!fieldPath.startsWith(`${PARENT_SEGMENT}/`) && fieldPath !== PARENT_SEGMENT) {
    const dotted = fieldPath.split(PATH_DOT_SEPARATOR).filter((seg) => seg.length > 0)
    return parentPath.length > 0 && !fieldPath.startsWith('/') ? [...parentPath, ...dotted] : dotted
  }
  const base = [...parentPath]
  const rawParts = fieldPath.split('/')
  for (const part of rawParts) {
    if (part === PARENT_SEGMENT) {
      base.pop()
    } else if (part.length > 0) {
      base.push(...part.split(PATH_DOT_SEPARATOR).filter((seg) => seg.length > 0))
    }
  }
  return base
}

function walkPath(
  rootValues: Readonly<Record<string, unknown>>,
  segments: readonly string[],
): unknown {
  let cursor: unknown = rootValues
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Readonly<Record<string, unknown>>)[seg]
  }
  return cursor
}

/**
 * Read a nested value from a live form draft record using relative (`../enabled`),
 * sibling (`mode`), or root dotted (`auth.mode`) paths, mirroring `@elysia-ai/kernel`.
 *
 * @param rootValues - Root configuration object currently being edited.
 * @param fieldPath - Target dotted or `../` relative field path.
 * @param parentPath - Current nested object path segments.
 * @returns Resolved field value or `undefined`.
 */
export function readUiFieldValue(
  rootValues: Readonly<Record<string, unknown>>,
  fieldPath: string,
  parentPath: readonly string[] = [],
): unknown {
  const relativeSegments = resolveRelativeFieldSegments(fieldPath, parentPath)
  const relativeValue = walkPath(rootValues, relativeSegments)
  if (
    relativeValue !== undefined ||
    parentPath.length === 0 ||
    fieldPath.startsWith(PARENT_SEGMENT)
  ) {
    return relativeValue
  }
  return walkPath(
    rootValues,
    fieldPath.split(PATH_DOT_SEPARATOR).filter((seg) => seg.length > 0),
  )
}

/**
 * Read a value at an exact segment path inside a nested plain object.
 *
 * @param rootValues - Root object to traverse.
 * @param pathSegments - Exact ordered property segments.
 * @returns Value at `pathSegments` or `undefined`.
 */
export function getNestedPathValue(
  rootValues: Readonly<Record<string, unknown>>,
  pathSegments: readonly string[],
): unknown {
  return walkPath(rootValues, pathSegments)
}

/**
 * Immutably write or delete (`value === undefined`) a nested property inside a form draft record.
 * Deleting a leaf recursively prunes any intermediate plain-object parents that become empty so
 * reverting a nested optional field never leaves orphan `{}` shells behind.
 *
 * @param rootValues - Current immutable form draft object.
 * @param pathSegments - Non-empty property path segments.
 * @param value - New property value (`undefined` deletes the leaf key).
 * @returns New shallow-cloned root object reflecting the update.
 */
export function setNestedPathValue(
  rootValues: Readonly<Record<string, unknown>>,
  pathSegments: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = pathSegments
  if (head === undefined) return { ...rootValues }
  const next: Record<string, unknown> = { ...rootValues }
  if (rest.length === 0) {
    if (value === undefined) {
      delete next[head]
    } else {
      next[head] = value
    }
    return next
  }
  const existingValue = rootValues[head]
  if (value === undefined && !isPlainRecord(existingValue)) {
    return next
  }
  const existingChild = isPlainRecord(existingValue) ? existingValue : {}
  const nextChild = setNestedPathValue(existingChild, rest, value)
  if (value === undefined && Object.keys(nextChild).length === 0) {
    delete next[head]
  } else {
    next[head] = nextChild
  }
  return next
}

/**
 * Immutably merge a flat or dotted-key preset map into a form draft object.
 *
 * @param rootValues - Current form draft object.
 * @param presetValues - Preset key/value map (dotted keys like `'auth.mode'` write nested paths).
 * @returns New root object with preset values applied.
 */
export function applyPresetValues(
  rootValues: Readonly<Record<string, unknown>>,
  presetValues: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  let next: Record<string, unknown> = { ...rootValues }
  for (const [key, presetValue] of Object.entries(presetValues)) {
    const segments = key.split(PATH_DOT_SEPARATOR).filter((seg) => seg.length > 0)
    if (segments.length === 0) continue
    next = setNestedPathValue(next, segments, presetValue)
  }
  return next
}

function isEmptyUiValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0
  return false
}

function isSafeConditionRegex(pattern: string): boolean {
  return pattern.length <= MAX_CONDITION_REGEX_LENGTH && !NESTED_QUANTIFIER_PATTERN.test(pattern)
}

function evaluateScalarOperators(expr: ControlPlaneUiConditionExpr, actual: unknown): boolean {
  if (expr.exists !== undefined && (actual !== undefined && actual !== null) !== expr.exists) {
    return false
  }
  if (expr.empty !== undefined && isEmptyUiValue(actual) !== expr.empty) {
    return false
  }
  if (expr.eq !== undefined && actual !== expr.eq) return false
  if (expr.neq !== undefined && actual === expr.neq) return false
  if (expr.in !== undefined && !expr.in.includes(actual)) return false
  if (expr.notIn?.includes(actual)) return false
  if (expr.gt !== undefined && !(typeof actual === 'number' && actual > expr.gt)) return false
  if (expr.gte !== undefined && !(typeof actual === 'number' && actual >= expr.gte)) return false
  if (expr.lt !== undefined && !(typeof actual === 'number' && actual < expr.lt)) return false
  if (expr.lte !== undefined && !(typeof actual === 'number' && actual <= expr.lte)) return false
  if (expr.matches !== undefined) {
    if (typeof actual !== 'string' || !isSafeConditionRegex(expr.matches)) return false
    try {
      return new RegExp(expr.matches).test(actual)
    } catch {
      return false
    }
  }
  return true
}

/**
 * Evaluate a declarative {@link ControlPlaneUiConditionExpr} (`visibleWhen`, `disabledWhen`,
 * `requiredWhen`) in the browser with exact parity to `@elysia-ai/kernel`.
 *
 * Fails closed (`false`) if condition nesting exceeds {@link MAX_CONDITION_DEPTH} or regex is unsafe.
 *
 * @param expr - Declarative condition expression.
 * @param rootValues - Current root configuration object.
 * @param parentPath - Optional nested object path segments for relative lookups.
 * @param depth - Internal recursion depth guard.
 * @returns `true` when the condition holds.
 */
export function evaluateUiCondition(
  expr: ControlPlaneUiConditionExpr,
  rootValues: Readonly<Record<string, unknown>>,
  parentPath: readonly string[] = [],
  depth: number = 0,
): boolean {
  if (depth > MAX_CONDITION_DEPTH) return false
  if (expr.all !== undefined) {
    for (const child of expr.all) {
      if (!evaluateUiCondition(child, rootValues, parentPath, depth + 1)) return false
    }
  }
  if (expr.any !== undefined && expr.any.length > 0) {
    const hasMatchedBranch = expr.any.some((child) =>
      evaluateUiCondition(child, rootValues, parentPath, depth + 1),
    )
    if (!hasMatchedBranch) return false
  }
  if (expr.not !== undefined && evaluateUiCondition(expr.not, rootValues, parentPath, depth + 1)) {
    return false
  }
  if (expr.field !== undefined) {
    const actual = readUiFieldValue(rootValues, expr.field, parentPath)
    return evaluateScalarOperators(expr, actual)
  }
  return true
}
