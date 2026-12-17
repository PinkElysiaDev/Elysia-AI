import { z } from 'zod'
import type { HotReloadLevel } from '../config/types.ts'

const MIN_NON_EMPTY_LENGTH = 1
const MAX_CONDITION_REGEX_LENGTH = 256
const MAX_CONDITION_DEPTH = 12
const PARENT_SEGMENT = '..'
const PATH_DOT_SEPARATOR = '.'
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/

/** Built-in visual widget kinds recognized by the Elysia declarative `<SchemaForm />` engine. */
export const UiWidgetKind = {
  AUTO: 'auto',
  SWITCH: 'switch',
  INPUT: 'input',
  TEXTAREA: 'textarea',
  NUMBER: 'number',
  SLIDER: 'slider',
  SELECT: 'select',
  SEGMENTED: 'segmented',
  RADIO: 'radio',
  MULTI_SELECT: 'multi-select',
  TAGS: 'tags',
  COMBOBOX: 'combobox',
  SECRET: 'secret',
  KV_TABLE: 'kv-table',
  OBJECT_LIST: 'object-list',
  CODE: 'code',
  COLOR: 'color',
  PATH: 'path',
} as const

/** Union of valid {@link UiWidgetKind} strings. */
export type UiWidgetKind = (typeof UiWidgetKind)[keyof typeof UiWidgetKind]

/** Visual badge annotations attached to a field or group. */
export const UiFieldBadge = {
  EXPERIMENTAL: 'experimental',
  DEPRECATED: 'deprecated',
  RECOMMENDED: 'recommended',
} as const

/** Union of valid {@link UiFieldBadge} strings. */
export type UiFieldBadge = (typeof UiFieldBadge)[keyof typeof UiFieldBadge]

/** Responsive grid column span for form fields. */
export const UiFieldSpan = {
  FULL: 'full',
  HALF: 'half',
} as const

/** Union of valid {@link UiFieldSpan} strings. */
export type UiFieldSpan = (typeof UiFieldSpan)[keyof typeof UiFieldSpan]

/** Pure JSON-serializable conditional expression for `visibleWhen` / `disabledWhen` / `requiredWhen`. */
export interface UiConditionExpr {
  /** Target field path (relative like `"mode"`, nested `"auth.mode"`, or parent `"../enabled"`). */
  readonly field?: string
  readonly eq?: unknown
  readonly neq?: unknown
  readonly in?: readonly unknown[]
  readonly notIn?: readonly unknown[]
  readonly gt?: number
  readonly gte?: number
  readonly lt?: number
  readonly lte?: number
  readonly exists?: boolean
  readonly empty?: boolean
  readonly matches?: string
  readonly all?: readonly UiConditionExpr[]
  readonly any?: readonly UiConditionExpr[]
  readonly not?: UiConditionExpr
}

/** Dynamic live dropdown/combobox source backed by a WebUI RPC method. */
export interface UiOptionsSource {
  /** Target RPC key in `<namespace>/<method>` form (for example `"llm/listModels"`). */
  readonly rpc: string
  /** Optional sibling/root field paths forwarded as RPC input properties. */
  readonly paramsFromFields?: readonly string[]
  /** Dotted path inside RPC response holding the option array (defaults to `"items"`). */
  readonly itemsPath?: string
  /** Property name on each item used as human-readable label. */
  readonly labelField: string
  /** Property name on each item used as option value. */
  readonly valueField: string
  /** Optional secondary description property on each item. */
  readonly descriptionField?: string
  /** Optional grouping property on each item. */
  readonly groupField?: string
}

/** Declarative in-form action button invoking a backend RPC without custom frontend code. */
export interface UiFormAction {
  readonly id: string
  readonly label: string
  readonly icon?: string
  readonly rpc: string
  readonly paramsFromFields?: readonly string[]
  readonly applyResultToField?: string
  readonly variant?: 'primary' | 'secondary' | 'ghost'
  readonly group?: string
  readonly visibleWhen?: UiConditionExpr
}

/** Declarative visual group metadata attached to a root plugin config schema. */
export interface UiGroupSpec {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly icon?: string
  readonly order?: number
  readonly collapsible?: boolean
  readonly defaultCollapsed?: boolean
  readonly advanced?: boolean
  readonly visibleWhen?: UiConditionExpr
}

/** Declarative one-click preset template filling multiple config fields at once. */
export interface UiPresetSpec {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly icon?: string
  readonly values: Readonly<Record<string, unknown>>
}

/** Declarative UI metadata accepted inside Zod v4 `.meta({ ... })` on any config field. */
export interface ElysiaFieldUiMeta {
  readonly title?: string
  readonly description?: string
  readonly placeholder?: string
  readonly group?: string
  readonly order?: number
  readonly span?: UiFieldSpan
  readonly advanced?: boolean
  readonly unit?: string
  readonly helpUrl?: string
  readonly badge?: UiFieldBadge
  readonly widget?: UiWidgetKind
  readonly secret?: boolean
  readonly secretKeyHint?: string
  readonly reloadTier?: HotReloadLevel
  readonly visibleWhen?: UiConditionExpr
  readonly disabledWhen?: UiConditionExpr
  readonly requiredWhen?: UiConditionExpr
  readonly optionsSource?: UiOptionsSource
}

/** Root-level UI layout metadata attached via `.meta({ ... })` on a plugin's top-level `Config` schema. */
export interface ElysiaRootUiMeta {
  readonly title?: string
  readonly description?: string
  readonly uiGroups?: readonly UiGroupSpec[]
  readonly uiActions?: readonly UiFormAction[]
  readonly uiPresets?: readonly UiPresetSpec[]
}

/** Serialized JSON Schema Draft 2020-12 projection plus extracted security & reload metadata. */
export interface ProjectedConfigSchema {
  readonly jsonSchema: Readonly<Record<string, unknown>>
  readonly secretPaths: readonly string[]
  readonly reloadTiers: Readonly<Record<string, HotReloadLevel>>
  readonly uiGroups: readonly UiGroupSpec[]
  readonly uiActions: readonly UiFormAction[]
  readonly uiPresets: readonly UiPresetSpec[]
}

const UiConditionExprSchema: z.ZodType<UiConditionExpr> = z.lazy(() =>
  z
    .object({
      field: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
      eq: z.unknown().optional(),
      neq: z.unknown().optional(),
      in: z.array(z.unknown()).optional(),
      notIn: z.array(z.unknown()).optional(),
      gt: z.number().optional(),
      gte: z.number().optional(),
      lt: z.number().optional(),
      lte: z.number().optional(),
      exists: z.boolean().optional(),
      empty: z.boolean().optional(),
      matches: z.string().min(MIN_NON_EMPTY_LENGTH).max(MAX_CONDITION_REGEX_LENGTH).optional(),
      all: z.array(UiConditionExprSchema).optional(),
      any: z.array(UiConditionExprSchema).optional(),
      not: UiConditionExprSchema.optional(),
    })
    .strict(),
)

/** Zod v4 schema validating {@link UiOptionsSource}. */
export const UiOptionsSourceSchema = z
  .object({
    rpc: z.string().min(MIN_NON_EMPTY_LENGTH),
    paramsFromFields: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).optional(),
    itemsPath: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    labelField: z.string().min(MIN_NON_EMPTY_LENGTH),
    valueField: z.string().min(MIN_NON_EMPTY_LENGTH),
    descriptionField: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    groupField: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Zod v4 schema validating {@link UiFormAction}. */
export const UiFormActionSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    label: z.string().min(MIN_NON_EMPTY_LENGTH),
    icon: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    rpc: z.string().min(MIN_NON_EMPTY_LENGTH),
    paramsFromFields: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).optional(),
    applyResultToField: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    variant: z.enum(['primary', 'secondary', 'ghost']).optional(),
    group: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    visibleWhen: UiConditionExprSchema.optional(),
  })
  .strict()

/** Zod v4 schema validating {@link UiGroupSpec}. */
export const UiGroupSpecSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    title: z.string().min(MIN_NON_EMPTY_LENGTH),
    description: z.string().optional(),
    icon: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    order: z.number().optional(),
    collapsible: z.boolean().optional(),
    defaultCollapsed: z.boolean().optional(),
    advanced: z.boolean().optional(),
    visibleWhen: UiConditionExprSchema.optional(),
  })
  .strict()

/** Zod v4 schema validating {@link UiPresetSpec}. */
export const UiPresetSpecSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    label: z.string().min(MIN_NON_EMPTY_LENGTH),
    description: z.string().optional(),
    icon: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    values: z.record(z.string(), z.unknown()),
  })
  .strict()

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

/**
 * Read a nested value from a form draft record using relative or dotted field paths.
 *
 * When a relative path does not match inside `parentPath`, falls back to resolving from root
 * so authors can write `{ field: 'mode', eq: 'webhook' }` from nested objects effortlessly.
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
  const walk = (segments: readonly string[]): unknown => {
    let cursor: unknown = rootValues
    for (const seg of segments) {
      if (cursor === null || typeof cursor !== 'object') return undefined
      cursor = (cursor as Readonly<Record<string, unknown>>)[seg]
    }
    return cursor
  }

  const relativeSegments = resolveRelativeFieldSegments(fieldPath, parentPath)
  const relativeVal = walk(relativeSegments)
  if (
    relativeVal !== undefined ||
    parentPath.length === 0 ||
    fieldPath.startsWith(PARENT_SEGMENT)
  ) {
    return relativeVal
  }
  return walk(fieldPath.split(PATH_DOT_SEPARATOR).filter((seg) => seg.length > 0))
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

function evaluateScalarOperators(expr: UiConditionExpr, actual: unknown): boolean {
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
 * Evaluate a pure JSON-serializable {@link UiConditionExpr} against a live config form draft.
 *
 * Fails closed (`false`) if condition nesting exceeds {@link MAX_CONDITION_DEPTH} or regex is invalid.
 *
 * @param expr - Conditional expression (`visibleWhen` / `disabledWhen` / `requiredWhen`).
 * @param rootValues - Current root configuration object.
 * @param parentPath - Optional nested object path segments for relative lookups.
 * @param depth - Internal recursion depth guard.
 * @returns `true` when the condition holds.
 */
export function evaluateUiCondition(
  expr: UiConditionExpr,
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
    const anyMatched = expr.any.some((child) =>
      evaluateUiCondition(child, rootValues, parentPath, depth + 1),
    )
    if (!anyMatched) return false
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
