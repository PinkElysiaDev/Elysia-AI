import {
  createScanner,
  findNodeAtLocation,
  getLocation,
  type Node as JsoncNode,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser'
import type { z } from 'zod'
import { ElysiaRootConfigSchema } from './schema.ts'
import {
  ConfigErrorCode,
  ConfigParseError,
  type ConfigValidationIssue,
  type ElysiaRootConfig,
  type JsonPath,
  type JsonPathSegment,
} from './types.ts'

/** Default logical file path attached to diagnostics when callers omit one. */
export const DEFAULT_CONFIG_FILE_PATH = 'elysia.config.json'

/** Synthetic file path label attached to plugin-scoped config validation issues without a file line. */
export const SYNTHETIC_PLUGIN_CONFIG_FILE = '<plugin-config>'

/** Hard upper bound on container nesting depth for JSONC parsing and secret resolution. */
export const MAX_CONFIG_NESTING_DEPTH = 64

const JSONC_TOKEN_OPEN_BRACE = 1
const JSONC_TOKEN_CLOSE_BRACE = 2
const JSONC_TOKEN_OPEN_BRACKET = 3
const JSONC_TOKEN_CLOSE_BRACKET = 4
const JSONC_TOKEN_EOF = 17

const CHAR_CODE_LF = 10
const ONE_BASED_OFFSET = 1
const BINARY_SEARCH_MID_DIVISOR = 2
const POINTER_ROOT = ''
const POINTER_SEPARATOR = '/'
const ESCAPED_TILDE = '~0'
const ESCAPED_SLASH = '~1'
const PROPERTY_NODE_TYPE = 'property'
const WHEN_ERROR_MARKER = 'when'
const JSONC_PARSE_OPTIONS = {
  allowTrailingComma: true,
  disallowComments: false,
  allowEmptyContent: false,
} as const

interface SyntaxGuidance {
  readonly message: string
  readonly suggestion: string
}

const DEFAULT_SYNTAX_GUIDANCE: SyntaxGuidance = {
  message: 'JSONC 语法错误',
  suggestion: '请检查该位置附近的括号、引号与逗号是否成对闭合。',
}

const SYNTAX_ERROR_GUIDANCE: Readonly<Record<string, SyntaxGuidance>> = {
  CommaExpected: {
    message: '缺少逗号分隔符',
    suggestion: '请在前一个属性或数组元素末尾补上逗号 ","。',
  },
  ColonExpected: {
    message: '属性键名后缺少冒号',
    suggestion: '请在属性键名与属性值之间补上冒号 ":"。',
  },
  CloseBraceExpected: {
    message: '对象缺少闭合花括号 "}"',
    suggestion: '请检查对象层级并在合适位置补上 "}"。',
  },
  CloseBracketExpected: {
    message: '数组缺少闭合方括号 "]"',
    suggestion: '请检查数组元素并在末尾补上 "]"。',
  },
  PropertyNameExpected: {
    message: '期望双引号包裹的属性键名',
    suggestion: '请使用双引号书写属性名，或删除多余的逗号。',
  },
  ValueExpected: {
    message: '此处缺少合法的 JSON 值',
    suggestion: '请填写字符串、数字、布尔值、对象或数组。',
  },
  UnexpectedEndOfString: {
    message: '字符串缺少闭合双引号',
    suggestion: '请补全字符串末尾的双引号 " 并检查换行符转义。',
  },
  UnexpectedEndOfComment: {
    message: '块注释未闭合',
    suggestion: '请在注释结尾补上 "*/"。',
  },
  InvalidNumberFormat: {
    message: '数字字面量格式无效',
    suggestion: '请检查小数点、科学计数法或前导零格式。',
  },
  InvalidSymbol: {
    message: '出现无法识别的语法符号',
    suggestion: 'JSONC 仅支持双引号字符串、true/false/null、数字及合法注释。',
  },
  EndOfFileExpected: {
    message: '根对象结束后存在多余内容',
    suggestion: '请移除根结构之外的多余字符或多余闭合括号。',
  },
  InvalidEscapeCharacter: {
    message: '字符串中存在无效转义序列',
    suggestion: '如需书写 Windows 路径反斜杠，请使用双反斜杠 "\\\\" 或正斜杠 "/"。',
  },
}

/** 1-based line and column coordinate within a JSONC document. */
export interface TextPosition {
  readonly line: number
  readonly column: number
}

/** Result of parsing raw JSONC text into a CST while retaining offset metadata. */
export interface ParsedJsoncDocument {
  readonly filePath: string
  readonly rawText: string
  readonly rootNode: JsoncNode | undefined
  readonly value: unknown
  readonly lineStartOffsets: readonly number[]
  readonly syntaxIssues: readonly ConfigValidationIssue[]
}

/** Context required to enrich Zod v4 issues with exact JSONC positions and suggestions. */
export interface ZodIssueEnrichmentContext {
  readonly filePath: string
  readonly rootNode: JsoncNode | undefined
  readonly lineStartOffsets: readonly number[]
  readonly rawValue: unknown
}

/** Optional inputs accepted by {@link validateConfigDocument} and {@link parseConfigOrThrow}. */
export interface ValidateConfigOptions {
  readonly filePath?: string
  readonly schema?: z.ZodType<ElysiaRootConfig>
}

/** Discriminated outcome returned by {@link validateConfigDocument}. */
export type ConfigParseOutcome =
  | {
      readonly ok: true
      readonly filePath: string
      readonly rawText: string
      readonly rootNode: JsoncNode
      readonly lineStartOffsets: readonly number[]
      readonly config: ElysiaRootConfig
      readonly issues: readonly []
    }
  | {
      readonly ok: false
      readonly filePath: string
      readonly rawText: string
      readonly rootNode: JsoncNode | undefined
      readonly lineStartOffsets: readonly number[]
      readonly issues: readonly ConfigValidationIssue[]
    }

/**
 * Encode a JSON Path segment array as an RFC 6901 JSON Pointer.
 *
 * @param segments - Property names and 0-based array indices.
 * @returns RFC 6901 pointer string (`""` for the document root, `"/a/0/b"` otherwise).
 */
export function toJsonPointer(segments: JsonPath): string {
  if (segments.length === 0) return POINTER_ROOT
  const encodedSegments = segments.map((segment) =>
    String(segment).replaceAll('~', ESCAPED_TILDE).replaceAll('/', ESCAPED_SLASH),
  )
  return `${POINTER_SEPARATOR}${encodedSegments.join(POINTER_SEPARATOR)}`
}

/**
 * Decode an RFC 6901 JSON Pointer into unescaped string segments.
 *
 * @param pointer - RFC 6901 JSON Pointer (`""` or starting with `"/"`).
 * @returns Unescaped segment strings.
 * @throws {RangeError} When a non-empty pointer does not start with `"/"`.
 */
export function fromJsonPointer(pointer: string): readonly string[] {
  if (pointer === POINTER_ROOT) return []
  if (!pointer.startsWith(POINTER_SEPARATOR)) {
    throw new RangeError(`Invalid RFC 6901 JSON Pointer "${pointer}": must start with "/"`)
  }
  return pointer
    .slice(ONE_BASED_OFFSET)
    .split(POINTER_SEPARATOR)
    .map((segment) => segment.replaceAll(ESCAPED_SLASH, '/').replaceAll(ESCAPED_TILDE, '~'))
}

/**
 * Scan raw text once to build a sorted table of 0-based line start character offsets.
 *
 * @param rawText - Raw JSONC source string.
 * @returns Sorted array where index `i` is the starting character offset of line `i + 1`.
 */
export function buildLineStartOffsets(rawText: string): readonly number[] {
  const lineStarts: number[] = [0]
  for (let index = 0; index < rawText.length; index += 1) {
    if (rawText.charCodeAt(index) === CHAR_CODE_LF) {
      lineStarts.push(index + 1)
    }
  }
  return lineStarts
}

/**
 * Convert a 0-based character offset to a 1-based `{ line, column }` position
 * in `O(log L)` time via binary search over {@link buildLineStartOffsets}.
 *
 * @param lineStartOffsets - Line start offset table produced by {@link buildLineStartOffsets}.
 * @param offset - 0-based character offset into the document.
 * @returns 1-based line and column coordinates.
 */
export function locateOffset(lineStartOffsets: readonly number[], offset: number): TextPosition {
  const clampedOffset = Math.max(0, offset)
  let low = 0
  let high = lineStartOffsets.length - 1

  while (low < high) {
    const mid = Math.ceil((low + high) / BINARY_SEARCH_MID_DIVISOR)
    const midStart = lineStartOffsets[mid] ?? 0
    if (midStart <= clampedOffset) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  const lineStart = lineStartOffsets[low] ?? 0
  return {
    line: low + ONE_BASED_OFFSET,
    column: clampedOffset - lineStart + ONE_BASED_OFFSET,
  }
}

function createSyntaxIssue(
  parseError: ParseError,
  rawText: string,
  filePath: string,
  lineStartOffsets: readonly number[],
): ConfigValidationIssue {
  const errorName = printParseErrorCode(parseError.error)
  const guidance = SYNTAX_ERROR_GUIDANCE[errorName] ?? DEFAULT_SYNTAX_GUIDANCE
  const position = locateOffset(lineStartOffsets, parseError.offset)
  const location = getLocation(rawText, parseError.offset)

  return {
    code: ConfigErrorCode.SYNTAX_ERROR,
    filePath,
    line: position.line,
    column: position.column,
    jsonPointer: toJsonPointer(location.path),
    message: `${guidance.message} (${errorName})`,
    suggestion: guidance.suggestion,
  }
}

interface ValueExtractionState {
  overflowOffset: number | undefined
}

/**
 * Iteratively scan raw JSONC text using `jsonc-parser`'s flat lexer to detect
 * object/array nesting deeper than `maxDepth` before recursive CST parsing runs.
 *
 * @param rawText - Raw JSONC source string.
 * @param maxDepth - Maximum allowed container nesting depth (defaults to {@link MAX_CONFIG_NESTING_DEPTH}).
 * @returns 0-based character offset of the first overflowing container token, or `undefined`.
 */
export function findJsoncNestingOverflow(
  rawText: string,
  maxDepth: number = MAX_CONFIG_NESTING_DEPTH,
): number | undefined {
  const scanner = createScanner(rawText, true)
  const containerStack: number[] = []

  while (true) {
    const token: number = scanner.scan()
    if (token === JSONC_TOKEN_EOF) return undefined

    if (token === JSONC_TOKEN_OPEN_BRACE || token === JSONC_TOKEN_OPEN_BRACKET) {
      containerStack.push(token)
      if (containerStack.length > maxDepth) {
        return scanner.getTokenOffset()
      }
      continue
    }

    const expectedOpen =
      token === JSONC_TOKEN_CLOSE_BRACE
        ? JSONC_TOKEN_OPEN_BRACE
        : token === JSONC_TOKEN_CLOSE_BRACKET
          ? JSONC_TOKEN_OPEN_BRACKET
          : undefined
    if (expectedOpen !== undefined && containerStack[containerStack.length - 1] === expectedOpen) {
      containerStack.pop()
    }
  }
}

function createNestingDepthIssue(
  offset: number,
  filePath: string,
  lineStartOffsets: readonly number[],
): ConfigValidationIssue {
  const position = locateOffset(lineStartOffsets, offset)
  return {
    code: ConfigErrorCode.SYNTAX_ERROR,
    filePath,
    line: position.line,
    column: position.column,
    jsonPointer: POINTER_ROOT,
    message: `JSONC 嵌套深度超过最大限制 (${String(MAX_CONFIG_NESTING_DEPTH)})`,
    suggestion: `请简化配置层级结构，确保对象与数组嵌套深度不超过 ${String(MAX_CONFIG_NESTING_DEPTH)} 层。`,
  }
}

function extractObjectNodeValue(
  node: JsoncNode,
  nextDepth: number,
  maxDepth: number,
  state: ValueExtractionState,
): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>
  for (const propertyNode of node.children ?? []) {
    const keyNode = propertyNode.children?.[0]
    const valueNode = propertyNode.children?.[1]
    if (!keyNode || !valueNode || typeof keyNode.value !== 'string') continue
    result[keyNode.value] = extractJsoncNodeValue(valueNode, nextDepth, maxDepth, state)
    if (state.overflowOffset !== undefined) return result
  }
  return result
}

function extractArrayNodeValue(
  node: JsoncNode,
  nextDepth: number,
  maxDepth: number,
  state: ValueExtractionState,
): unknown[] {
  const items: unknown[] = []
  for (const childNode of node.children ?? []) {
    items.push(extractJsoncNodeValue(childNode, nextDepth, maxDepth, state))
    if (state.overflowOffset !== undefined) return items
  }
  return items
}

function extractJsoncNodeValue(
  node: JsoncNode,
  depth: number,
  maxDepth: number,
  state: ValueExtractionState,
): unknown {
  if (node.type === 'array' || node.type === 'object') {
    const nextDepth = depth + 1
    if (nextDepth > maxDepth) {
      state.overflowOffset ??= node.offset
      return undefined
    }
    return node.type === 'array'
      ? extractArrayNodeValue(node, nextDepth, maxDepth, state)
      : extractObjectNodeValue(node, nextDepth, maxDepth, state)
  }
  if (
    node.type === 'null' ||
    node.type === 'string' ||
    node.type === 'number' ||
    node.type === 'boolean'
  ) {
    return node.value
  }
  return undefined
}

/**
 * Parse raw JSONC text with `jsonc-parser`, preserving CST node offsets,
 * enforcing {@link MAX_CONFIG_NESTING_DEPTH}, and translating syntax errors
 * into 1-based `file:line:column` diagnostics.
 *
 * @param rawText - Raw JSONC content.
 * @param filePath - Logical path shown in diagnostic records.
 * @returns Parsed CST, decoded JS value, line offset table, and any syntax issues.
 */
export function parseJsoncDocument(
  rawText: string,
  filePath: string = DEFAULT_CONFIG_FILE_PATH,
): ParsedJsoncDocument {
  const lineStartOffsets = buildLineStartOffsets(rawText)
  const overflowOffset = findJsoncNestingOverflow(rawText, MAX_CONFIG_NESTING_DEPTH)
  if (overflowOffset !== undefined) {
    return {
      filePath,
      rawText,
      rootNode: undefined,
      value: undefined,
      lineStartOffsets,
      syntaxIssues: [createNestingDepthIssue(overflowOffset, filePath, lineStartOffsets)],
    }
  }

  const parseErrors: ParseError[] = []
  const rootNode = parseTree(rawText, parseErrors, JSONC_PARSE_OPTIONS)
  const syntaxIssues = parseErrors.map((parseError) =>
    createSyntaxIssue(parseError, rawText, filePath, lineStartOffsets),
  )

  const extractionState: ValueExtractionState = { overflowOffset: undefined }
  const value = rootNode
    ? extractJsoncNodeValue(rootNode, 0, MAX_CONFIG_NESTING_DEPTH, extractionState)
    : undefined
  if (extractionState.overflowOffset !== undefined) {
    syntaxIssues.push(
      createNestingDepthIssue(extractionState.overflowOffset, filePath, lineStartOffsets),
    )
  }

  return {
    filePath,
    rawText,
    rootNode: extractionState.overflowOffset === undefined ? rootNode : undefined,
    value: extractionState.overflowOffset === undefined ? value : undefined,
    lineStartOffsets,
    syntaxIssues,
  }
}

function normalizeZodPath(rawPath: readonly PropertyKey[]): readonly JsonPathSegment[] {
  return rawPath.map((segment) => (typeof segment === 'number' ? segment : String(segment)))
}

function resolveValueAtPath(rootValue: unknown, segments: JsonPath): unknown {
  let current: unknown = rootValue
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      current = typeof segment === 'number' ? current[segment] : undefined
      continue
    }
    current = (current as Readonly<Record<string, unknown>>)[String(segment)]
  }
  return current
}

function locateNodeOffset(
  rootNode: JsoncNode | undefined,
  segments: JsonPath,
  shouldPreferPropertyKey: boolean,
): number {
  if (!rootNode) return 0

  for (let depth = segments.length; depth > 0; depth -= 1) {
    const foundNode = findNodeAtLocation(rootNode, [...segments.slice(0, depth)])
    if (!foundNode) continue

    const isExactMatch = depth === segments.length
    if (isExactMatch && shouldPreferPropertyKey && foundNode.parent?.type === PROPERTY_NODE_TYPE) {
      return foundNode.parent.offset
    }
    return foundNode.offset
  }

  return rootNode.offset
}

function buildZodIssueSuggestion(issue: z.core.$ZodIssue, actualValue: unknown): string {
  switch (issue.code) {
    case 'invalid_type':
      return buildInvalidTypeSuggestion(issue.expected, actualValue)
    case 'too_small':
      return `请提供不小于 ${String(issue.minimum)} 的值。`
    case 'too_big':
      return `请提供不大于 ${String(issue.maximum)} 的值。`
    case 'invalid_value': {
      const allowedList = issue.values.map((item) => JSON.stringify(item)).join(' | ')
      return `请改为允许的取值之一：${allowedList}。`
    }
    case 'invalid_format':
      return '请检查字符串格式是否符合字段约束规则。'
    case 'custom':
      return issue.message.includes(WHEN_ERROR_MARKER)
        ? '请改用白名单变量（env/platform/arch/nodeMajor/mode/features）与安全比较运算符。'
        : '请修正冲突或不符合业务规则的配置项。'
    default:
      return '请对照 elysia.config.json Schema 规范修正该字段。'
  }
}

function buildInvalidTypeSuggestion(expectedType: string, actualValue: unknown): string {
  if (
    expectedType === 'number' &&
    typeof actualValue === 'string' &&
    actualValue.trim().length > 0 &&
    Number.isFinite(Number(actualValue))
  ) {
    return `去掉引号，改为数字 ${actualValue.trim()}。`
  }
  if (expectedType === 'boolean' && (actualValue === 'true' || actualValue === 'false')) {
    return `去掉引号，改为布尔值 ${actualValue}。`
  }
  if (actualValue === undefined) {
    return `请补充必填的 ${expectedType} 类型字段。`
  }
  return `请将该字段修改为 ${expectedType} 类型。`
}

function expandUnrecognizedKeysIssues(
  issue: Extract<z.core.$ZodIssue, { code: 'unrecognized_keys' }>,
  basePath: readonly JsonPathSegment[],
  context: ZodIssueEnrichmentContext,
): readonly ConfigValidationIssue[] {
  return issue.keys.map((unknownKey) => {
    const keyPath: readonly JsonPathSegment[] = [...basePath, unknownKey]
    const offset = locateNodeOffset(context.rootNode, keyPath, true)
    const position = locateOffset(context.lineStartOffsets, offset)
    return {
      code: ConfigErrorCode.VALIDATION_FAILED,
      filePath: context.filePath,
      line: position.line,
      column: position.column,
      jsonPointer: toJsonPointer(keyPath),
      message: `未登记的配置键 "${unknownKey}"`,
      suggestion: `请删除未识别的键 "${unknownKey}"，或检查是否存在拼写错误。`,
    }
  })
}

/**
 * Enrich raw Zod v4 validation issues with 1-based JSONC line/column coordinates,
 * RFC 6901 JSON Pointers, and actionable remediation suggestions.
 *
 * @param zodIssues - Raw issues produced by `schema.safeParse()`.
 * @param context - CST root, line offset table, raw parsed value, and file path.
 * @returns Enriched structured diagnostics ready for CLI or WebUI display.
 */
export function enrichZodIssues(
  zodIssues: readonly z.core.$ZodIssue[],
  context: ZodIssueEnrichmentContext,
): readonly ConfigValidationIssue[] {
  const enriched: ConfigValidationIssue[] = []

  for (const issue of zodIssues) {
    const normalizedPath = normalizeZodPath(issue.path)
    if (issue.code === 'unrecognized_keys') {
      enriched.push(...expandUnrecognizedKeysIssues(issue, normalizedPath, context))
      continue
    }

    const offset = locateNodeOffset(context.rootNode, normalizedPath, false)
    const position = locateOffset(context.lineStartOffsets, offset)
    const actualValue = resolveValueAtPath(context.rawValue, normalizedPath)

    enriched.push({
      code: ConfigErrorCode.VALIDATION_FAILED,
      filePath: context.filePath,
      line: position.line,
      column: position.column,
      jsonPointer: toJsonPointer(normalizedPath),
      message: issue.message,
      suggestion: buildZodIssueSuggestion(issue, actualValue),
    })
  }

  return enriched
}

function createEmptyDocumentIssue(filePath: string): ConfigValidationIssue {
  return {
    code: ConfigErrorCode.SYNTAX_ERROR,
    filePath,
    line: ONE_BASED_OFFSET,
    column: ONE_BASED_OFFSET,
    jsonPointer: POINTER_ROOT,
    message: '配置文件内容为空或缺少根 JSON 对象',
    suggestion: '请提供一个合法的 JSONC 根对象 "{ ... }"。',
  }
}

function createFailedParseOutcome(
  parsed: ParsedJsoncDocument,
  issues: readonly ConfigValidationIssue[],
): Extract<ConfigParseOutcome, { readonly ok: false }> {
  return {
    ok: false,
    filePath: parsed.filePath,
    rawText: parsed.rawText,
    rootNode: parsed.rootNode,
    lineStartOffsets: parsed.lineStartOffsets,
    issues,
  }
}

/**
 * Parse and synchronously validate a JSONC configuration document against
 * {@link ElysiaRootConfigSchema}, returning either the validated config or
 * precise `file:line:column` + JSON Pointer diagnostics.
 *
 * @param rawText - Raw JSONC configuration text.
 * @param options - Optional file path label and override schema.
 * @returns Discriminated validation outcome with CST and line offset table.
 */
export function validateConfigDocument(
  rawText: string,
  options?: ValidateConfigOptions,
): ConfigParseOutcome {
  const filePath = options?.filePath ?? DEFAULT_CONFIG_FILE_PATH
  const schema = options?.schema ?? ElysiaRootConfigSchema
  const parsed = parseJsoncDocument(rawText, filePath)

  if (parsed.syntaxIssues.length > 0 || !parsed.rootNode) {
    const issues =
      parsed.syntaxIssues.length > 0 ? parsed.syntaxIssues : [createEmptyDocumentIssue(filePath)]
    return createFailedParseOutcome(parsed, issues)
  }

  const schemaResult = schema.safeParse(parsed.value)
  if (!schemaResult.success) {
    const issues = enrichZodIssues(schemaResult.error.issues, {
      filePath,
      rootNode: parsed.rootNode,
      lineStartOffsets: parsed.lineStartOffsets,
      rawValue: parsed.value,
    })
    return createFailedParseOutcome(parsed, issues)
  }

  return {
    ok: true,
    filePath,
    rawText,
    rootNode: parsed.rootNode,
    lineStartOffsets: parsed.lineStartOffsets,
    config: schemaResult.data,
    issues: [],
  }
}

/**
 * Parse and validate a JSONC configuration string, throwing {@link ConfigParseError}
 * with enriched diagnostics on syntax or schema failure.
 *
 * @param rawText - Raw JSONC configuration text.
 * @param options - Optional file path label and override schema.
 * @returns Validated {@link ElysiaRootConfig} object with defaults populated.
 * @throws {ConfigParseError} When JSONC syntax or Zod schema validation fails.
 */
export function parseConfigOrThrow(
  rawText: string,
  options?: ValidateConfigOptions,
): ElysiaRootConfig {
  const outcome = validateConfigDocument(rawText, options)
  if (outcome.ok) return outcome.config

  const hasSyntaxError = outcome.issues.some((issue) => issue.code === ConfigErrorCode.SYNTAX_ERROR)
  throw new ConfigParseError({
    code: hasSyntaxError ? ConfigErrorCode.SYNTAX_ERROR : ConfigErrorCode.VALIDATION_FAILED,
    message: formatValidationIssues(outcome.issues),
    issues: outcome.issues,
  })
}

/**
 * Render structured configuration validation issues into a human-readable
 * multi-line diagnostic report containing `file:line:column`, JSON Pointer,
 * cause, and remediation suggestion.
 *
 * @param issues - Enriched validation issues to format.
 * @returns Formatted diagnostic text suitable for terminal and error messages.
 */
export function formatValidationIssues(issues: readonly ConfigValidationIssue[]): string {
  const headerCode = issues[0]?.code ?? ConfigErrorCode.VALIDATION_FAILED
  const lines = [`[${headerCode}] 配置校验未通过（共 ${String(issues.length)} 处错误）`]

  for (const [index, issue] of issues.entries()) {
    const pointerDisplay = issue.jsonPointer || POINTER_SEPARATOR
    const locationHeader =
      issue.filePath === SYNTHETIC_PLUGIN_CONFIG_FILE
        ? `字段路径：${pointerDisplay}`
        : `${issue.filePath}:${String(issue.line)}:${String(issue.column)}  (pointer: ${pointerDisplay})`
    lines.push(`  ${String(index + ONE_BASED_OFFSET)}) ${locationHeader}`)
    lines.push(`     原因：${issue.message}`)
    if (issue.suggestion) {
      lines.push(`     修复：${issue.suggestion}`)
    }
  }

  return lines.join('\n')
}
