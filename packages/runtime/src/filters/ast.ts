import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  compileGlobMatcher,
  compileSafeRegex,
  DEFAULT_MAX_REGEX_INPUT_LENGTH,
  FILTER_UNSAFE_REGEX_CODE,
  isSafeRegexMatch,
  MAX_GLOB_PATTERN_LENGTH,
  MAX_REGEX_PATTERN_LENGTH,
  validateLinearRegex,
} from './regex-guard.ts'

/** Default maximum nesting depth permitted in a Filter AST. */
export const MAX_FILTER_DEPTH = 16

/** Default maximum total node count permitted in a Filter AST. */
export const MAX_FILTER_NODES = 1024

/** Default maximum element count permitted in a single `in` / `nin` set. */
export const MAX_FILTER_SET_SIZE = 50_000

const HTTP_STATUS_BAD_REQUEST = 400
const MIN_COLLECTION_LENGTH = 1
const MAX_CLOSEST_FIELD_DISTANCE = 4
const NUMBER_TOKEN_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?/
const IDENTIFIER_TOKEN_PATTERN = /^[A-Za-z_][A-Za-z0-9_.]*/
const ROOT_PATH = '$'
const WEBUI_PLATFORM_ID = 'webui'
const BILILIVE_PLATFORM_ID = 'bililive'

/** Canonical error codes emitted by the Filter AST parser, validator, and compiler. */
export const FilterErrorCode = {
  SYNTAX_ERROR: 'FILTER_SYNTAX_ERROR',
  UNKNOWN_FIELD: 'FILTER_UNKNOWN_FIELD',
  TYPE_MISMATCH: 'FILTER_TYPE_MISMATCH',
  COMPLEXITY_EXCEEDED: 'FILTER_COMPLEXITY_EXCEEDED',
  UNSAFE_REGEX: FILTER_UNSAFE_REGEX_CODE,
} as const

/** Union of all canonical {@link FilterErrorCode} string values. */
export type FilterErrorCode = (typeof FilterErrorCode)[keyof typeof FilterErrorCode]

/** Canonical cross-platform conversation scene values addressable by Filter AST predicates. */
export const FilterScene = {
  DIRECT: 'direct',
  GROUP: 'group',
  CHANNEL: 'channel',
  THREAD: 'thread',
  LIVE: 'live',
  WEBUI: 'webui',
} as const

/** Union of all canonical {@link FilterScene} values. */
export type FilterScene = (typeof FilterScene)[keyof typeof FilterScene]

/** Whitelisted runtime fields addressable by Filter AST predicates (uniformly using `botId`). */
export const FilterField = {
  PLATFORM: 'platform',
  BOT_ID: 'botId',
  SCENE: 'scene',
  GUILD_ID: 'guildId',
  CHANNEL_ID: 'channelId',
  THREAD_ID: 'threadId',
  USER_ID: 'userId',
  PLATFORM_UID: 'platformUid',
  IS_DIRECT: 'isDirect',
  IS_SELF: 'isSelf',
  IS_BOT: 'isBot',
  IS_MENTIONED_SELF: 'isMentionedSelf',
  LOCALE: 'locale',
  TEXT: 'text',
  USER_LEVEL: 'principal.level',
  USER_LEVEL_ID: 'principal.levelId',
} as const

/** Union of all whitelisted {@link FilterField} identifiers. */
export type FilterField = (typeof FilterField)[keyof typeof FilterField]

type FilterFieldValueKind = 'string' | 'number' | 'boolean'

const FILTER_FIELD_TYPES: Readonly<Record<FilterField, FilterFieldValueKind>> = {
  [FilterField.PLATFORM]: 'string',
  [FilterField.BOT_ID]: 'string',
  [FilterField.SCENE]: 'string',
  [FilterField.GUILD_ID]: 'string',
  [FilterField.CHANNEL_ID]: 'string',
  [FilterField.THREAD_ID]: 'string',
  [FilterField.USER_ID]: 'string',
  [FilterField.PLATFORM_UID]: 'string',
  [FilterField.IS_DIRECT]: 'boolean',
  [FilterField.IS_SELF]: 'boolean',
  [FilterField.IS_BOT]: 'boolean',
  [FilterField.IS_MENTIONED_SELF]: 'boolean',
  [FilterField.LOCALE]: 'string',
  [FilterField.TEXT]: 'string',
  [FilterField.USER_LEVEL]: 'number',
  [FilterField.USER_LEVEL_ID]: 'string',
}

const VALID_FILTER_FIELDS = Object.values(FilterField) as readonly FilterField[]
const VALID_FILTER_FIELD_SET: ReadonlySet<string> = new Set(VALID_FILTER_FIELDS)

const PREDICATE_OPS_REQUIRING_FIELD: ReadonlySet<string> = new Set([
  'eq',
  'neq',
  'in',
  'nin',
  'gt',
  'gte',
  'lt',
  'lte',
  'starts_with',
  'contains',
  'glob',
  'is_null',
  'not_null',
  'regex',
])

const NUMERIC_COMPARE_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte'])
const STRING_MATCH_OPS: ReadonlySet<string> = new Set(['starts_with', 'contains', 'glob', 'regex'])

const FilterFieldSchema = z.enum([
  'platform',
  'botId',
  'scene',
  'guildId',
  'channelId',
  'threadId',
  'userId',
  'platformUid',
  'isDirect',
  'isSelf',
  'isBot',
  'isMentionedSelf',
  'locale',
  'text',
  'principal.level',
  'principal.levelId',
])

const PrimitiveValueSchema = z.union([z.string(), z.number().finite(), z.boolean()])

/** Authoritative Filter AST discriminated union shared across runtime and WebUI contracts. */
export type FilterAst =
  | { readonly op: 'and'; readonly children: readonly FilterAst[] }
  | { readonly op: 'or'; readonly children: readonly FilterAst[] }
  | { readonly op: 'not'; readonly child: FilterAst }
  | { readonly op: 'eq'; readonly field: FilterField; readonly value: string | number | boolean }
  | { readonly op: 'neq'; readonly field: FilterField; readonly value: string | number | boolean }
  | {
      readonly op: 'in'
      readonly field: FilterField
      readonly values: readonly (string | number)[]
    }
  | {
      readonly op: 'nin'
      readonly field: FilterField
      readonly values: readonly (string | number)[]
    }
  | { readonly op: 'gt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'gte'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lte'; readonly field: FilterField; readonly value: number }
  | {
      readonly op: 'starts_with'
      readonly field: FilterField
      readonly value: string
      readonly ignoreCase?: boolean
    }
  | {
      readonly op: 'contains'
      readonly field: FilterField
      readonly value: string
      readonly ignoreCase?: boolean
    }
  | {
      readonly op: 'glob'
      readonly field: FilterField
      readonly pattern: string
      readonly ignoreCase?: boolean
    }
  | { readonly op: 'is_null'; readonly field: FilterField }
  | { readonly op: 'not_null'; readonly field: FilterField }
  | {
      readonly op: 'regex'
      readonly field: FilterField
      readonly pattern: string
      readonly flags?: 'i' | ''
    }

/** Canonical alias for {@link FilterAst} consumed by WebUI and cross-package contracts. */
export type FilterNode = FilterAst

/** Strict Zod v4 discriminated union schema validating {@link FilterAst} nodes. */
export const FilterAstSchema: z.ZodType<FilterAst> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z
      .object({
        op: z.literal('and'),
        children: z.array(FilterAstSchema).min(MIN_COLLECTION_LENGTH),
      })
      .strict(),
    z
      .object({
        op: z.literal('or'),
        children: z.array(FilterAstSchema).min(MIN_COLLECTION_LENGTH),
      })
      .strict(),
    z.object({ op: z.literal('not'), child: FilterAstSchema }).strict(),
    z
      .object({ op: z.literal('eq'), field: FilterFieldSchema, value: PrimitiveValueSchema })
      .strict(),
    z
      .object({ op: z.literal('neq'), field: FilterFieldSchema, value: PrimitiveValueSchema })
      .strict(),
    z
      .object({
        op: z.literal('in'),
        field: FilterFieldSchema,
        values: z.array(z.union([z.string(), z.number().finite()])).min(MIN_COLLECTION_LENGTH),
      })
      .strict(),
    z
      .object({
        op: z.literal('nin'),
        field: FilterFieldSchema,
        values: z.array(z.union([z.string(), z.number().finite()])).min(MIN_COLLECTION_LENGTH),
      })
      .strict(),
    z
      .object({ op: z.literal('gt'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('gte'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('lt'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({ op: z.literal('lte'), field: FilterFieldSchema, value: z.number().finite() })
      .strict(),
    z
      .object({
        op: z.literal('starts_with'),
        field: FilterFieldSchema,
        value: z.string(),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('contains'),
        field: FilterFieldSchema,
        value: z.string(),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('glob'),
        field: FilterFieldSchema,
        pattern: z.string().min(MIN_COLLECTION_LENGTH).max(MAX_GLOB_PATTERN_LENGTH),
        ignoreCase: z.boolean().optional(),
      })
      .strict(),
    z.object({ op: z.literal('is_null'), field: FilterFieldSchema }).strict(),
    z.object({ op: z.literal('not_null'), field: FilterFieldSchema }).strict(),
    z
      .object({
        op: z.literal('regex'),
        field: FilterFieldSchema,
        pattern: z.string().min(MIN_COLLECTION_LENGTH).max(MAX_REGEX_PATTERN_LENGTH),
        flags: z.enum(['', 'i']).optional(),
      })
      .strict(),
  ]),
)

/** Flat runtime context snapshot evaluated against compiled Filter AST predicates. */
export interface FilterEvalInput {
  readonly platform?: string | null
  readonly botId?: string | null
  readonly scene?: string | null
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly threadId?: string | null
  readonly userId?: string | null
  readonly platformUid?: string | null
  readonly isDirect?: boolean | null
  readonly isSelf?: boolean | null
  readonly isBot?: boolean | null
  readonly isMentionedSelf?: boolean | null
  readonly locale?: string | null
  readonly text?: string | null
  readonly principal?: {
    readonly level?: number | null
    readonly levelId?: string | null
  } | null
}

/**
 * Derive the canonical cross-platform {@link FilterScene} identifier from event or target metadata.
 *
 * Explicit non-empty `input.scene` values always take precedence; otherwise classifies
 * `webui`, `bililive`, direct messages, threads, two-level community sub-channels
 * (e.g. Discord / QQ Guild where `guildId !== channelId`), and flat groups.
 *
 * @param input - Partial platform, hierarchy, and direct-message flags.
 * @returns Canonical scene string (`direct` | `group` | `channel` | `thread` | `live` | `webui`, or explicit `input.scene`).
 */
export function deriveFilterScene(input: {
  readonly scene?: string | null
  readonly platform?: string | null
  readonly isDirect?: boolean | null
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly threadId?: string | null
}): string {
  if (typeof input.scene === 'string' && input.scene.length > 0) return input.scene
  if (input.platform === WEBUI_PLATFORM_ID) return FilterScene.WEBUI
  if (input.platform === BILILIVE_PLATFORM_ID) return FilterScene.LIVE
  if (input.isDirect === true) return FilterScene.DIRECT
  if (typeof input.threadId === 'string' && input.threadId.length > 0) return FilterScene.THREAD
  if (
    typeof input.guildId === 'string' &&
    input.guildId.length > 0 &&
    typeof input.channelId === 'string' &&
    input.channelId.length > 0 &&
    input.guildId !== input.channelId
  ) {
    return FilterScene.CHANNEL
  }
  return FilterScene.GROUP
}

/** Per-node explain tree entry produced by {@link explainFilter} for Dry-Run diagnostics. */
export interface FilterExplainNode {
  readonly op: FilterNode['op']
  readonly matched: boolean
  readonly field?: FilterField
  readonly actualValue?: unknown
  readonly expected?: unknown
  /** `true` when this branch was skipped due to logical short-circuiting in an enclosing `and`/`or`. */
  readonly isShortCircuited?: boolean
  readonly reason: string
  readonly children?: readonly FilterExplainNode[]
}

/** Precompiled, zero-reflection Filter AST ready for O(1) hot-path evaluation. */
export interface CompiledFilter {
  readonly ast: FilterAst
  readonly nodeCount: number
  /** Fast boolean evaluation honoring strict null semantics (`null`/`undefined` => `false`). */
  evaluate(input: FilterEvalInput): boolean
  /** Detailed per-node explain tree with short-circuit annotations. */
  explain(input: FilterEvalInput): FilterExplainNode
}

/** Compilation guardrail overrides for {@link compileFilterAst} and {@link validateFilterAst}. */
export interface CompileFilterOptions {
  /** Whether the `regex` operator is permitted (defaults to `true`, still statically verified). */
  readonly allowRegex?: boolean
  /** Maximum AST nesting depth (defaults to {@link MAX_FILTER_DEPTH}). */
  readonly maxDepth?: number
  /** Maximum total AST nodes (defaults to {@link MAX_FILTER_NODES}). */
  readonly maxNodes?: number
  /** Maximum items inside a single `in`/`nin` array (defaults to {@link MAX_FILTER_SET_SIZE}). */
  readonly maxSetSize?: number
  /** Maximum string length evaluated by `regex` and `glob` (defaults to `4096`). */
  readonly maxRegexInputLength?: number
}

/** Single structured validation diagnostic reported by {@link validateFilterAst}. */
export interface FilterValidationIssue {
  readonly path: string
  readonly code: FilterErrorCode
  readonly message: string
}

/** Result returned by {@link validateFilterAst}. */
export type FilterValidationResult =
  | { readonly valid: true; readonly ast: FilterAst; readonly nodeCount: number }
  | { readonly valid: false; readonly issues: readonly FilterValidationIssue[] }

interface ResolvedCompileLimits {
  readonly isAllowRegex: boolean
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxSetSize: number
  readonly maxRegexInputLength: number
}

interface CompiledNode {
  readonly op: FilterNode['op']
  readonly field?: FilterField
  readonly evaluate: (input: FilterEvalInput) => boolean
  readonly explain: (input: FilterEvalInput) => FilterExplainNode
}

function resolvePositiveIntegerLimit(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw createFilterError(
      FilterErrorCode.COMPLEXITY_EXCEEDED,
      `Filter option "${name}" must be a positive integer, received ${String(value)}`,
      { option: name, value },
    )
  }
  return value
}

function resolveCompileLimits(options?: CompileFilterOptions): ResolvedCompileLimits {
  return {
    isAllowRegex: options?.allowRegex ?? true,
    maxDepth: resolvePositiveIntegerLimit(options?.maxDepth, MAX_FILTER_DEPTH, 'maxDepth'),
    maxNodes: resolvePositiveIntegerLimit(options?.maxNodes, MAX_FILTER_NODES, 'maxNodes'),
    maxSetSize: resolvePositiveIntegerLimit(options?.maxSetSize, MAX_FILTER_SET_SIZE, 'maxSetSize'),
    maxRegexInputLength: resolvePositiveIntegerLimit(
      options?.maxRegexInputLength,
      DEFAULT_MAX_REGEX_INPUT_LENGTH,
      'maxRegexInputLength',
    ),
  }
}

function createFilterError(
  code: FilterErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.FILTER,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details,
  })
}

function computeEditDistance(source: string, target: string): number {
  const prevRow = Array.from({ length: target.length + 1 }, (_, col) => col)
  for (let row = 1; row <= source.length; row += 1) {
    let prevDiag = prevRow[0] ?? 0
    prevRow[0] = row
    for (let col = 1; col <= target.length; col += 1) {
      const savedAbove = prevRow[col] ?? 0
      const cost = source[row - 1] === target[col - 1] ? 0 : 1
      prevRow[col] = Math.min(savedAbove + 1, (prevRow[col - 1] ?? 0) + 1, prevDiag + cost)
      prevDiag = savedAbove
    }
  }
  return prevRow[target.length] ?? target.length
}

function findClosestFilterField(candidate: string): FilterField | null {
  let bestField: FilterField | null = null
  let bestDistance = MAX_CLOSEST_FIELD_DISTANCE + 1
  const lowerCandidate = candidate.toLowerCase()
  for (const field of VALID_FILTER_FIELDS) {
    const distance = computeEditDistance(lowerCandidate, field.toLowerCase())
    if (distance < bestDistance) {
      bestDistance = distance
      bestField = field
    }
  }
  return bestField
}

function formatChildPath(parentPath: string, key: string | number): string {
  if (typeof key === 'number') return `${parentPath}[${String(key)}]`
  return parentPath === ROOT_PATH ? key : `${parentPath}.${key}`
}

function formatZodIssuePath(pathSegments: readonly PropertyKey[]): string {
  if (pathSegments.length === 0) return ROOT_PATH
  let formatted = ROOT_PATH
  for (const segment of pathSegments) {
    formatted = formatChildPath(formatted, typeof segment === 'number' ? segment : String(segment))
  }
  return formatted
}

function inspectRawLeafConstraints(
  op: string,
  raw: Readonly<Record<string, unknown>>,
  path: string,
  limits: ResolvedCompileLimits,
  issues: FilterValidationIssue[],
): void {
  if (PREDICATE_OPS_REQUIRING_FIELD.has(op) && typeof raw.field === 'string') {
    if (!VALID_FILTER_FIELD_SET.has(raw.field)) {
      const suggestion = findClosestFilterField(raw.field)
      const hint = suggestion !== null ? ` (did you mean "${suggestion}"?)` : ''
      issues.push({
        path: formatChildPath(path, 'field'),
        code: FilterErrorCode.UNKNOWN_FIELD,
        message: `Unknown filter field "${raw.field}"${hint}`,
      })
    }
  }
  if (
    (op === 'in' || op === 'nin') &&
    Array.isArray(raw.values) &&
    raw.values.length > limits.maxSetSize
  ) {
    issues.push({
      path: formatChildPath(path, 'values'),
      code: FilterErrorCode.COMPLEXITY_EXCEEDED,
      message: `Filter "${op}" set size ${String(raw.values.length)} exceeds maximum ${String(limits.maxSetSize)}`,
    })
  }
}

interface RawInspectState {
  count: number
  readonly limits: ResolvedCompileLimits
  readonly issues: FilterValidationIssue[]
}

function inspectRawComplexityAndFields(
  raw: unknown,
  path: string,
  depth: number,
  state: RawInspectState,
): void {
  if (depth > state.limits.maxDepth) {
    state.issues.push({
      path,
      code: FilterErrorCode.COMPLEXITY_EXCEEDED,
      message: `Filter AST depth exceeds maximum ${String(state.limits.maxDepth)}`,
    })
    return
  }
  state.count += 1
  if (state.count > state.limits.maxNodes) {
    state.issues.push({
      path,
      code: FilterErrorCode.COMPLEXITY_EXCEEDED,
      message: `Filter AST node count exceeds maximum ${String(state.limits.maxNodes)}`,
    })
    return
  }
  if (!isPlainRecord(raw) || typeof raw.op !== 'string') return

  if (raw.op === 'and' || raw.op === 'or') {
    if (!Array.isArray(raw.children)) return
    for (const [idx, child] of raw.children.entries()) {
      inspectRawComplexityAndFields(
        child,
        formatChildPath(path, `children[${String(idx)}]`),
        depth + 1,
        state,
      )
      if (state.issues.length > 0 && state.count > state.limits.maxNodes) return
    }
    return
  }
  if (raw.op === 'not') {
    if (raw.child !== undefined) {
      inspectRawComplexityAndFields(raw.child, formatChildPath(path, 'child'), depth + 1, state)
    }
    return
  }
  inspectRawLeafConstraints(raw.op, raw, path, state.limits, state.issues)
}

function validateAstSemantics(
  node: FilterAst,
  path: string,
  limits: ResolvedCompileLimits,
  issues: FilterValidationIssue[],
): void {
  if (node.op === 'and' || node.op === 'or') {
    for (const [idx, child] of node.children.entries()) {
      validateAstSemantics(child, formatChildPath(path, `children[${String(idx)}]`), limits, issues)
    }
    return
  }
  if (node.op === 'not') {
    validateAstSemantics(node.child, formatChildPath(path, 'child'), limits, issues)
    return
  }
  validateLeafSemantics(node, path, limits, issues)
}

function validateLeafSemantics(
  node: Exclude<FilterAst, { op: 'and' } | { op: 'or' } | { op: 'not' }>,
  path: string,
  limits: ResolvedCompileLimits,
  issues: FilterValidationIssue[],
): void {
  const expectedKind = FILTER_FIELD_TYPES[node.field]
  if (node.op === 'eq' || node.op === 'neq') {
    if (typeof node.value !== expectedKind) {
      issues.push({
        path: formatChildPath(path, 'value'),
        code: FilterErrorCode.TYPE_MISMATCH,
        message: `Field "${node.field}" requires a ${expectedKind} value, received ${typeof node.value}`,
      })
    }
    return
  }

  if (node.op === 'in' || node.op === 'nin') {
    validateSetSemantics(node.field, expectedKind, node.values, path, issues)
    return
  }

  if (NUMERIC_COMPARE_OPS.has(node.op) && expectedKind !== 'number') {
    issues.push({
      path: formatChildPath(path, 'field'),
      code: FilterErrorCode.TYPE_MISMATCH,
      message: `Numeric operator "${node.op}" cannot be used with ${expectedKind} field "${node.field}"`,
    })
    return
  }

  if (STRING_MATCH_OPS.has(node.op) && expectedKind !== 'string') {
    issues.push({
      path: formatChildPath(path, 'field'),
      code: FilterErrorCode.TYPE_MISMATCH,
      message: `String operator "${node.op}" cannot be used with ${expectedKind} field "${node.field}"`,
    })
    return
  }

  if (node.op === 'regex') {
    validateRegexNodeSemantics(node.pattern, node.flags ?? '', path, limits, issues)
  }
}

function validateSetSemantics(
  field: FilterField,
  expectedKind: FilterFieldValueKind,
  values: readonly (string | number)[],
  path: string,
  issues: FilterValidationIssue[],
): void {
  if (expectedKind === 'boolean') {
    issues.push({
      path: formatChildPath(path, 'field'),
      code: FilterErrorCode.TYPE_MISMATCH,
      message: `Set operator cannot be used with boolean field "${field}"; use "eq" instead`,
    })
    return
  }
  for (const [idx, item] of values.entries()) {
    if (typeof item !== expectedKind) {
      issues.push({
        path: formatChildPath(path, `values[${String(idx)}]`),
        code: FilterErrorCode.TYPE_MISMATCH,
        message: `Field "${field}" requires ${expectedKind} set entries, received ${typeof item}`,
      })
      return
    }
  }
}

function validateRegexNodeSemantics(
  pattern: string,
  flags: '' | 'i',
  path: string,
  limits: ResolvedCompileLimits,
  issues: FilterValidationIssue[],
): void {
  if (!limits.isAllowRegex) {
    issues.push({
      path: formatChildPath(path, 'pattern'),
      code: FilterErrorCode.UNSAFE_REGEX,
      message: 'Regular expression operator is disabled by runtime.filters.allowRegex=false',
    })
    return
  }
  const safety = validateLinearRegex(pattern, flags)
  if (!safety.isSafe) {
    issues.push({
      path: formatChildPath(path, 'pattern'),
      code: FilterErrorCode.UNSAFE_REGEX,
      message: safety.reason,
    })
  }
}

/**
 * Validate an untrusted raw value against {@link FilterAstSchema}, complexity guardrails,
 * field-type compatibility, and compile-time regex linear safety.
 *
 * @param raw - Untrusted candidate Filter AST object.
 * @param options - Optional complexity and regex limits.
 * @returns Structured validation outcome containing either the typed AST or exact issues.
 */
export function validateFilterAst(
  raw: unknown,
  options?: CompileFilterOptions,
): FilterValidationResult {
  const limits = resolveCompileLimits(options)
  const inspectState: RawInspectState = { count: 0, limits, issues: [] }
  inspectRawComplexityAndFields(raw, ROOT_PATH, 1, inspectState)
  if (inspectState.issues.length > 0) {
    return { valid: false, issues: inspectState.issues }
  }

  const parsed = FilterAstSchema.safeParse(raw)
  if (!parsed.success) {
    const schemaIssues: FilterValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: formatZodIssuePath(issue.path),
      code: FilterErrorCode.SYNTAX_ERROR,
      message: issue.message,
    }))
    return { valid: false, issues: schemaIssues }
  }

  const semanticIssues: FilterValidationIssue[] = []
  validateAstSemantics(parsed.data, ROOT_PATH, limits, semanticIssues)
  if (semanticIssues.length > 0) {
    return { valid: false, issues: semanticIssues }
  }

  return { valid: true, ast: parsed.data, nodeCount: inspectState.count }
}

/**
 * Read a whitelisted {@link FilterField} from a {@link FilterEvalInput}.
 *
 * @param input - Runtime filter evaluation input.
 * @param field - Whitelisted filter field key.
 * @returns Raw field value, or `undefined` / `null` when absent.
 */
function readFilterField(input: FilterEvalInput, field: FilterField): unknown {
  if (field === FilterField.SCENE) return deriveFilterScene(input)
  if (field === FilterField.USER_LEVEL) return input.principal?.level
  if (field === FilterField.USER_LEVEL_ID) return input.principal?.levelId
  return input[field]
}

function isNullishValue(value: unknown): value is null | undefined {
  return value === null || value === undefined
}

function buildShortCircuitedExplain(node: CompiledNode, parentOp: 'and' | 'or'): FilterExplainNode {
  const reason =
    parentOp === 'and'
      ? 'Short-circuited by preceding false branch in "and"'
      : 'Short-circuited by preceding true branch in "or"'
  return node.field !== undefined
    ? { op: node.op, field: node.field, matched: false, isShortCircuited: true, reason }
    : { op: node.op, matched: false, isShortCircuited: true, reason }
}

function compileAndNode(children: readonly CompiledNode[]): CompiledNode {
  return {
    op: 'and',
    evaluate: (input) => {
      for (const child of children) {
        if (!child.evaluate(input)) return false
      }
      return true
    },
    explain: (input) => {
      const explainedChildren: FilterExplainNode[] = []
      let isAllMatched = true
      for (const child of children) {
        if (!isAllMatched) {
          explainedChildren.push(buildShortCircuitedExplain(child, 'and'))
          continue
        }
        const childExplain = child.explain(input)
        explainedChildren.push(childExplain)
        if (!childExplain.matched) isAllMatched = false
      }
      return {
        op: 'and',
        matched: isAllMatched,
        reason: isAllMatched
          ? 'All child predicates matched'
          : 'One or more child predicates failed',
        children: explainedChildren,
      }
    },
  }
}

function compileOrNode(children: readonly CompiledNode[]): CompiledNode {
  return {
    op: 'or',
    evaluate: (input) => {
      for (const child of children) {
        if (child.evaluate(input)) return true
      }
      return false
    },
    explain: (input) => {
      const explainedChildren: FilterExplainNode[] = []
      let isAnyMatched = false
      for (const child of children) {
        if (isAnyMatched) {
          explainedChildren.push(buildShortCircuitedExplain(child, 'or'))
          continue
        }
        const childExplain = child.explain(input)
        explainedChildren.push(childExplain)
        if (childExplain.matched) isAnyMatched = true
      }
      return {
        op: 'or',
        matched: isAnyMatched,
        reason: isAnyMatched
          ? 'At least one child predicate matched'
          : 'All child predicates failed',
        children: explainedChildren,
      }
    },
  }
}

function compileNotNode(child: CompiledNode): CompiledNode {
  return {
    op: 'not',
    evaluate: (input) => !child.evaluate(input),
    explain: (input) => {
      const childExplain = child.explain(input)
      const matched = !childExplain.matched
      return {
        op: 'not',
        matched,
        reason: matched ? 'Negated child evaluated to false' : 'Negated child evaluated to true',
        children: [childExplain],
      }
    },
  }
}

function compileNullCheckNode(op: 'is_null' | 'not_null', field: FilterField): CompiledNode {
  const isExpectNull = op === 'is_null'
  const evaluate = (input: FilterEvalInput): boolean => {
    const isMissing = isNullishValue(readFilterField(input, field))
    return isExpectNull ? isMissing : !isMissing
  }
  return {
    op,
    field,
    evaluate,
    explain: (input) => {
      const actualValue = readFilterField(input, field)
      const isMissing = isNullishValue(actualValue)
      const matched = isExpectNull ? isMissing : !isMissing
      const reason = isExpectNull
        ? matched
          ? `Field "${field}" is null/undefined`
          : `Field "${field}" is present (${String(actualValue)})`
        : matched
          ? `Field "${field}" is present`
          : `Field "${field}" is null/undefined`
      return { op, field, matched, actualValue, reason }
    },
  }
}

function makeStrictPredicateNode(
  op: FilterNode['op'],
  field: FilterField,
  expected: unknown,
  matchNonNull: (actual: unknown) => boolean,
): CompiledNode {
  return {
    op,
    field,
    evaluate: (input) => {
      const actual = readFilterField(input, field)
      if (isNullishValue(actual)) return false
      return matchNonNull(actual)
    },
    explain: (input) => {
      const actualValue = readFilterField(input, field)
      if (isNullishValue(actualValue)) {
        return {
          op,
          field,
          matched: false,
          actualValue,
          expected,
          reason: `Field "${field}" is null/undefined; strict null semantics yield false`,
        }
      }
      const matched = matchNonNull(actualValue)
      return {
        op,
        field,
        matched,
        actualValue,
        expected,
        reason: matched
          ? `Predicate "${op}" matched for field "${field}"`
          : `Predicate "${op}" did not match for field "${field}"`,
      }
    },
  }
}

function compileStringOrSetLeaf(
  node: Extract<FilterAst, { op: 'in' | 'nin' | 'starts_with' | 'contains' | 'glob' | 'regex' }>,
  limits: ResolvedCompileLimits,
): CompiledNode {
  if (node.op === 'in' || node.op === 'nin') {
    const compiledSet: ReadonlySet<string | number> = new Set(node.values)
    const isNegated = node.op === 'nin'
    return makeStrictPredicateNode(node.op, node.field, node.values, (actual) => {
      if (typeof actual !== 'string' && typeof actual !== 'number') return false
      const isPresent = compiledSet.has(actual)
      return isNegated ? !isPresent : isPresent
    })
  }
  if (node.op === 'starts_with' || node.op === 'contains') {
    const isIgnoreCase = node.ignoreCase ?? false
    const needle = isIgnoreCase ? node.value.toLowerCase() : node.value
    const isPrefix = node.op === 'starts_with'
    return makeStrictPredicateNode(node.op, node.field, node.value, (actual) => {
      if (typeof actual !== 'string') return false
      const haystack = isIgnoreCase ? actual.toLowerCase() : actual
      return isPrefix ? haystack.startsWith(needle) : haystack.includes(needle)
    })
  }
  if (node.op === 'glob') {
    const matcher = compileGlobMatcher(node.pattern, {
      isIgnoreCase: node.ignoreCase ?? false,
      maxInputLength: limits.maxRegexInputLength,
    })
    return makeStrictPredicateNode(node.op, node.field, node.pattern, (actual) => {
      return typeof actual === 'string' && matcher(actual)
    })
  }
  const compiledRegex = compileSafeRegex(node.pattern, node.flags ?? '')
  return makeStrictPredicateNode(node.op, node.field, node.pattern, (actual) => {
    return (
      typeof actual === 'string' &&
      isSafeRegexMatch(compiledRegex, actual, limits.maxRegexInputLength)
    )
  })
}

function compileNode(node: FilterAst, limits: ResolvedCompileLimits): CompiledNode {
  if (node.op === 'and') {
    return compileAndNode(node.children.map((child) => compileNode(child, limits)))
  }
  if (node.op === 'or') {
    return compileOrNode(node.children.map((child) => compileNode(child, limits)))
  }
  if (node.op === 'not') {
    return compileNotNode(compileNode(node.child, limits))
  }
  if (node.op === 'is_null' || node.op === 'not_null') {
    return compileNullCheckNode(node.op, node.field)
  }
  if (node.op === 'eq' || node.op === 'neq') {
    const isEq = node.op === 'eq'
    return makeStrictPredicateNode(node.op, node.field, node.value, (actual) => {
      return isEq ? actual === node.value : actual !== node.value
    })
  }
  if (node.op === 'gt' || node.op === 'gte' || node.op === 'lt' || node.op === 'lte') {
    return compileNumericCompareLeaf(node)
  }
  return compileStringOrSetLeaf(node, limits)
}

function compileNumericCompareLeaf(
  node: Extract<FilterAst, { op: 'gt' | 'gte' | 'lt' | 'lte' }>,
): CompiledNode {
  return makeStrictPredicateNode(node.op, node.field, node.value, (actual) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual)) return false
    if (node.op === 'gt') return actual > node.value
    if (node.op === 'gte') return actual >= node.value
    if (node.op === 'lt') return actual < node.value
    return actual <= node.value
  })
}

/**
 * Validate and compile a raw {@link FilterAst} into a precompiled O(1) evaluator.
 *
 * Precompiles `in`/`nin` lists into `Set` instances, validates linear regex safety,
 * enforces complexity limits, and locks strict null semantics (`null`/`undefined` => `false`).
 *
 * @param rawAst - Candidate Filter AST object.
 * @param options - Optional complexity and regex safety limits.
 * @returns Frozen {@link CompiledFilter}.
 * @throws {ElysiaError} With a canonical `FILTER_*` error code on validation failure.
 */
export function compileFilterAst(rawAst: unknown, options?: CompileFilterOptions): CompiledFilter {
  const validation = validateFilterAst(rawAst, options)
  if (!validation.valid) {
    const primaryIssue = validation.issues[0]
    if (primaryIssue !== undefined) {
      throw createFilterError(primaryIssue.code, primaryIssue.message, {
        path: primaryIssue.path,
        issues: validation.issues,
      })
    }
    throw createFilterError(FilterErrorCode.SYNTAX_ERROR, 'Invalid Filter AST')
  }

  const limits = resolveCompileLimits(options)
  const compiledRoot = compileNode(validation.ast, limits)
  return Object.freeze({
    ast: validation.ast,
    nodeCount: validation.nodeCount,
    evaluate: compiledRoot.evaluate,
    explain: compiledRoot.explain,
  })
}

/**
 * Evaluate a {@link CompiledFilter} against a {@link FilterEvalInput}.
 *
 * @param compiled - Precompiled filter returned by {@link compileFilterAst}.
 * @param input - Runtime field snapshot to evaluate.
 * @returns `true` if `input` satisfies the compiled filter.
 */
export function evaluateFilter(compiled: CompiledFilter, input: FilterEvalInput): boolean {
  return compiled.evaluate(input)
}

function isCompiledFilter(value: FilterAst | CompiledFilter): value is CompiledFilter {
  return typeof (value as CompiledFilter).evaluate === 'function'
}

/**
 * Produce a node-by-node explain tree with short-circuit annotations for Dry-Run inspection.
 *
 * @param astOrCompiled - Either a raw {@link FilterAst} or an already {@link CompiledFilter}.
 * @param input - Runtime field snapshot to test.
 * @param options - Optional compile guardrails used when `astOrCompiled` is a raw AST.
 * @returns Root {@link FilterExplainNode}.
 */
export function explainFilter(
  astOrCompiled: FilterAst | CompiledFilter,
  input: FilterEvalInput,
  options?: CompileFilterOptions,
): FilterExplainNode {
  const compiled = isCompiledFilter(astOrCompiled)
    ? astOrCompiled
    : compileFilterAst(astOrCompiled, options)
  return compiled.explain(input)
}

// ═══════════════════════════════════════════════════════════════════════════
// Compact Filter DSL expression parser (e.g. "platform == 'onebot' && guildId in ['1001']")
// ═══════════════════════════════════════════════════════════════════════════

interface ExprToken {
  readonly kind: 'ident' | 'string' | 'number' | 'op' | 'punct'
  readonly value: string
  readonly offset: number
}

const MULTI_CHAR_OPERATORS = ['&&', '||', '==', '!=', '>=', '<='] as const
const SINGLE_CHAR_PUNCT = new Set(['(', ')', '[', ']', ',', '!', '>', '<'])

function readNextExprToken(
  source: string,
  pos: number,
  ch: string,
): { readonly token: ExprToken; readonly nextPos: number } {
  const twoChar = source.slice(pos, pos + 2)
  if ((MULTI_CHAR_OPERATORS as readonly string[]).includes(twoChar)) {
    return { token: { kind: 'op', value: twoChar, offset: pos }, nextPos: pos + 2 }
  }
  if (SINGLE_CHAR_PUNCT.has(ch)) {
    const kind = ch === '!' || ch === '>' || ch === '<' ? 'op' : 'punct'
    return { token: { kind, value: ch, offset: pos }, nextPos: pos + 1 }
  }
  if (ch === "'" || ch === '"') {
    const parsed = readQuotedExprString(source, pos, ch)
    return { token: { kind: 'string', value: parsed.value, offset: pos }, nextPos: parsed.nextPos }
  }
  const numMatch = NUMBER_TOKEN_PATTERN.exec(source.slice(pos))
  if (numMatch !== null) {
    return {
      token: { kind: 'number', value: numMatch[0], offset: pos },
      nextPos: pos + numMatch[0].length,
    }
  }
  const idMatch = IDENTIFIER_TOKEN_PATTERN.exec(source.slice(pos))
  if (idMatch !== null) {
    return {
      token: { kind: 'ident', value: idMatch[0], offset: pos },
      nextPos: pos + idMatch[0].length,
    }
  }
  throw createFilterError(
    FilterErrorCode.SYNTAX_ERROR,
    `Unexpected character "${ch}" at offset ${String(pos)}`,
    { offset: pos },
  )
}

function tokenizeFilterExpression(source: string): ExprToken[] {
  const tokens: ExprToken[] = []
  let pos = 0

  while (pos < source.length) {
    const ch = source[pos]
    if (ch === undefined) break
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pos += 1
      continue
    }
    const next = readNextExprToken(source, pos, ch)
    tokens.push(next.token)
    pos = next.nextPos
  }

  return tokens
}

function readQuotedExprString(
  source: string,
  startPos: number,
  quoteChar: string,
): { readonly value: string; readonly nextPos: number } {
  let result = ''
  let pos = startPos + 1
  while (pos < source.length) {
    const ch = source[pos]
    if (ch === '\\') {
      const next = source[pos + 1]
      if (next === undefined) break
      result += next === 'n' ? '\n' : next === 't' ? '\t' : next
      pos += 2
      continue
    }
    if (ch === quoteChar) {
      return { value: result, nextPos: pos + 1 }
    }
    result += ch
    pos += 1
  }
  throw createFilterError(
    FilterErrorCode.SYNTAX_ERROR,
    `Unterminated string literal starting at offset ${String(startPos)}`,
    { offset: startPos },
  )
}

class FilterExprParser {
  readonly #tokens: readonly ExprToken[]
  #cursor = 0

  constructor(tokens: readonly ExprToken[]) {
    this.#tokens = tokens
  }

  parse(): FilterAst {
    if (this.#tokens.length === 0) {
      throw createFilterError(FilterErrorCode.SYNTAX_ERROR, 'Filter expression must not be empty', {
        offset: 0,
      })
    }
    const ast = this.#parseOr()
    const trailing = this.#peek()
    if (trailing !== undefined) {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Unexpected token "${trailing.value}" at offset ${String(trailing.offset)}`,
        { offset: trailing.offset },
      )
    }
    return ast
  }

  #peek(lookahead = 0): ExprToken | undefined {
    return this.#tokens[this.#cursor + lookahead]
  }

  #consume(): ExprToken {
    const token = this.#tokens[this.#cursor]
    if (token === undefined) {
      throw createFilterError(FilterErrorCode.SYNTAX_ERROR, 'Unexpected end of filter expression')
    }
    this.#cursor += 1
    return token
  }

  #parseOr(): FilterAst {
    const children: FilterAst[] = [this.#parseAnd()]
    while (this.#peek()?.kind === 'op' && this.#peek()?.value === '||') {
      this.#consume()
      children.push(this.#parseAnd())
    }
    return children.length === 1 ? (children[0] as FilterAst) : { op: 'or', children }
  }

  #parseAnd(): FilterAst {
    const children: FilterAst[] = [this.#parseUnary()]
    while (this.#peek()?.kind === 'op' && this.#peek()?.value === '&&') {
      this.#consume()
      children.push(this.#parseUnary())
    }
    return children.length === 1 ? (children[0] as FilterAst) : { op: 'and', children }
  }

  #parseUnary(): FilterAst {
    if (this.#peek()?.kind === 'op' && this.#peek()?.value === '!') {
      this.#consume()
      return { op: 'not', child: this.#parseUnary() }
    }
    if (this.#peek()?.kind === 'punct' && this.#peek()?.value === '(') {
      this.#consume()
      const inner = this.#parseOr()
      const close = this.#consume()
      if (close.kind !== 'punct' || close.value !== ')') {
        throw createFilterError(
          FilterErrorCode.SYNTAX_ERROR,
          `Expected ")" at offset ${String(close.offset)}`,
          { offset: close.offset },
        )
      }
      return inner
    }
    return this.#parsePredicate()
  }

  #parsePredicate(): FilterAst {
    const fieldToken = this.#consume()
    if (fieldToken.kind !== 'ident') {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected field identifier at offset ${String(fieldToken.offset)}`,
        { offset: fieldToken.offset },
      )
    }
    if (!VALID_FILTER_FIELD_SET.has(fieldToken.value)) {
      const suggestion = findClosestFilterField(fieldToken.value)
      const hint = suggestion !== null ? ` (did you mean "${suggestion}"?)` : ''
      throw createFilterError(
        FilterErrorCode.UNKNOWN_FIELD,
        `Unknown filter field "${fieldToken.value}"${hint}`,
        { offset: fieldToken.offset, field: fieldToken.value },
      )
    }
    const field = fieldToken.value as FilterField
    const nextToken = this.#peek()
    const isComparisonFollow =
      nextToken !== undefined &&
      (nextToken.kind === 'op' ||
        (nextToken.kind === 'ident' &&
          (nextToken.value === 'is' ||
            nextToken.value === 'in' ||
            nextToken.value === 'not' ||
            nextToken.value === 'starts_with' ||
            nextToken.value === 'contains' ||
            nextToken.value === 'glob' ||
            nextToken.value === 'regex')))
    if (
      FILTER_FIELD_TYPES[field] === 'boolean' &&
      (!isComparisonFollow || nextToken.value === '&&' || nextToken.value === '||')
    ) {
      return { op: 'eq', field, value: true }
    }
    return this.#parsePredicateTail(field)
  }

  #parsePredicateTail(field: FilterField): FilterAst {
    const opToken = this.#consume()
    if (opToken.kind === 'op') {
      return this.#parseSymbolComparison(field, opToken)
    }
    if (opToken.kind === 'ident') {
      return this.#parseKeywordComparison(field, opToken)
    }
    throw createFilterError(
      FilterErrorCode.SYNTAX_ERROR,
      `Expected operator after "${field}" at offset ${String(opToken.offset)}`,
      { offset: opToken.offset },
    )
  }

  #parseSymbolComparison(field: FilterField, opToken: ExprToken): FilterAst {
    if (opToken.value === '==' || opToken.value === '!=') {
      return { op: opToken.value === '==' ? 'eq' : 'neq', field, value: this.#parsePrimitive() }
    }
    const numValue = this.#parseNumberLiteral()
    if (opToken.value === '>') return { op: 'gt', field, value: numValue }
    if (opToken.value === '>=') return { op: 'gte', field, value: numValue }
    if (opToken.value === '<') return { op: 'lt', field, value: numValue }
    if (opToken.value === '<=') return { op: 'lte', field, value: numValue }
    throw createFilterError(
      FilterErrorCode.SYNTAX_ERROR,
      `Unsupported operator "${opToken.value}" at offset ${String(opToken.offset)}`,
      { offset: opToken.offset },
    )
  }

  #parseKeywordComparison(field: FilterField, opToken: ExprToken): FilterAst {
    if (opToken.value === 'is') {
      const next = this.#consume()
      if (next.kind === 'ident' && next.value === 'null') return { op: 'is_null', field }
      if (next.kind === 'ident' && next.value === 'not') {
        const nullTok = this.#consume()
        if (nullTok.kind === 'ident' && nullTok.value === 'null') return { op: 'not_null', field }
      }
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected "null" or "not null" after "is" at offset ${String(next.offset)}`,
        { offset: next.offset },
      )
    }
    if (opToken.value === 'in') return { op: 'in', field, values: this.#parseListLiteral() }
    if (opToken.value === 'not') {
      const inTok = this.#consume()
      if (inTok.kind === 'ident' && inTok.value === 'in') {
        return { op: 'nin', field, values: this.#parseListLiteral() }
      }
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected "in" after "not" at offset ${String(inTok.offset)}`,
        { offset: inTok.offset },
      )
    }
    return this.#parseStringKeywordOp(field, opToken)
  }

  #parseStringKeywordOp(field: FilterField, opToken: ExprToken): FilterAst {
    const strTok = this.#consume()
    if (strTok.kind !== 'string') {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected string literal after "${opToken.value}" at offset ${String(strTok.offset)}`,
        { offset: strTok.offset },
      )
    }
    if (opToken.value === 'starts_with') return { op: 'starts_with', field, value: strTok.value }
    if (opToken.value === 'contains') return { op: 'contains', field, value: strTok.value }
    if (opToken.value === 'glob') return { op: 'glob', field, pattern: strTok.value }
    if (opToken.value === 'regex') return { op: 'regex', field, pattern: strTok.value }
    throw createFilterError(
      FilterErrorCode.SYNTAX_ERROR,
      `Unknown filter operator "${opToken.value}" at offset ${String(opToken.offset)}`,
      { offset: opToken.offset },
    )
  }

  #parsePrimitive(): string | number | boolean {
    const tok = this.#consume()
    if (tok.kind === 'string') return tok.value
    if (tok.kind === 'number') return Number(tok.value)
    if (tok.kind === 'ident' && tok.value === 'true') return true
    if (tok.kind === 'ident' && tok.value === 'false') return false
    throw createFilterError(
      FilterErrorCode.SYNTAX_ERROR,
      `Expected primitive value at offset ${String(tok.offset)}`,
      { offset: tok.offset },
    )
  }

  #parseNumberLiteral(): number {
    const tok = this.#consume()
    if (tok.kind !== 'number') {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected number literal at offset ${String(tok.offset)}`,
        { offset: tok.offset },
      )
    }
    return Number(tok.value)
  }

  #parseListLiteral(): (string | number)[] {
    const open = this.#consume()
    if (open.kind !== 'punct' || open.value !== '[') {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Expected "[" at offset ${String(open.offset)}`,
        { offset: open.offset },
      )
    }
    const items: (string | number)[] = []
    if (this.#peek()?.kind === 'punct' && this.#peek()?.value === ']') {
      throw createFilterError(
        FilterErrorCode.SYNTAX_ERROR,
        `Filter list literal must not be empty at offset ${String(open.offset)}`,
        { offset: open.offset },
      )
    }
    while (true) {
      const itemTok = this.#consume()
      if (itemTok.kind === 'string') items.push(itemTok.value)
      else if (itemTok.kind === 'number') items.push(Number(itemTok.value))
      else {
        throw createFilterError(
          FilterErrorCode.SYNTAX_ERROR,
          `Expected string or number inside list at offset ${String(itemTok.offset)}`,
          { offset: itemTok.offset },
        )
      }
      const sep = this.#consume()
      if (sep.kind === 'punct' && sep.value === ']') return items
      if (sep.kind !== 'punct' || sep.value !== ',') {
        throw createFilterError(
          FilterErrorCode.SYNTAX_ERROR,
          `Expected "," or "]" at offset ${String(sep.offset)}`,
          { offset: sep.offset },
        )
      }
    }
  }
}

/**
 * Parse a compact Filter DSL expression string (e.g. `"platform == 'onebot' && guildId in ['1001']"`)
 * into a validated {@link FilterAst}.
 *
 * @param expr - Filter expression text.
 * @returns Validated {@link FilterAst}.
 * @throws {ElysiaError} With `FILTER_SYNTAX_ERROR` or `FILTER_UNKNOWN_FIELD` on invalid input.
 */
export function parseFilterExpression(expr: string): FilterAst {
  const tokens = tokenizeFilterExpression(expr)
  const parser = new FilterExprParser(tokens)
  return parser.parse()
}
