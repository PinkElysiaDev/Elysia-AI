import { WhenEvalError } from '../config/types.ts'
import { isSensitiveFieldName } from '../logging/redactor.ts'

/** Maximum number of AST nodes allowed in a single `when` expression. */
export const MAX_WHEN_AST_NODES = 64

/** Maximum nesting depth allowed across parentheses, unary ops, comparisons, and arrays. */
export const MAX_WHEN_NESTING_DEPTH = 8

/** Maximum character length accepted for a `when` expression source string. */
export const MAX_WHEN_SOURCE_LENGTH = 1024

const ESCAPE_SEQUENCE_LENGTH = 2
const TWO_CHAR_OPERATOR_LENGTH = 2
const THREE_CHAR_OPERATOR_LENGTH = 3
const SINGLE_CHAR_STEP = 1

const BOOLEAN_TRUE_LEXEME = 'true'
const BOOLEAN_FALSE_LEXEME = 'false'
const UNARY_NOT_OPERATOR = '!'
const DECIMAL_POINT_CHAR = '.'
const ESCAPE_BACKSLASH_CHAR = '\\'
const SINGLE_QUOTE_CHAR = "'"
const DOUBLE_QUOTE_CHAR = '"'

const ALLOWED_SCALAR_ROOTS = new Set(['platform', 'arch', 'nodeMajor', 'mode'])
const ALLOWED_MAP_ROOTS = new Set(['env', 'features'])
const FORBIDDEN_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:AWS_|OPENAI_|ANTHROPIC_)|(?:^|_)(?:KEY|KEY_ID|SECRET|TOKEN|PASSWORD|PASSWD|DATABASE_URL)$/i

const WHITESPACE_PATTERN = /\s/
const DIGIT_PATTERN = /[0-9]/
const IDENTIFIER_START_PATTERN = /[A-Za-z_$]/
const IDENTIFIER_PART_PATTERN = /[A-Za-z0-9_$]/

const ESCAPE_CHAR_MAP: Readonly<Record<string, string>> = {
  '\\': '\\',
  "'": "'",
  '"': '"',
  n: '\n',
  r: '\r',
  t: '\t',
}

const TokenKind = {
  IDENTIFIER: 'identifier',
  STRING: 'string',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  OPERATOR: 'operator',
  DOT: 'dot',
  COMMA: 'comma',
  LEFT_PAREN: 'left_paren',
  RIGHT_PAREN: 'right_paren',
  LEFT_BRACKET: 'left_bracket',
  RIGHT_BRACKET: 'right_bracket',
  EOF: 'eof',
} as const

type TokenKind = (typeof TokenKind)[keyof typeof TokenKind]

const ComparisonOperator = {
  STRICT_EQ: '===',
  STRICT_NEQ: '!==',
  LOOSE_EQ: '==',
  LOOSE_NEQ: '!=',
  IN: 'in',
  LT: '<',
  LTE: '<=',
  GT: '>',
  GTE: '>=',
} as const

type ComparisonOperator = (typeof ComparisonOperator)[keyof typeof ComparisonOperator]

const LogicalOperator = {
  AND: '&&',
  OR: '||',
} as const

type LogicalOperator = (typeof LogicalOperator)[keyof typeof LogicalOperator]

const COMPARISON_OPERATOR_SET = new Set<string>(Object.values(ComparisonOperator))

const MULTI_CHAR_OPERATORS: readonly string[] = [
  ComparisonOperator.STRICT_EQ,
  ComparisonOperator.STRICT_NEQ,
  LogicalOperator.AND,
  LogicalOperator.OR,
  ComparisonOperator.LOOSE_EQ,
  ComparisonOperator.LOOSE_NEQ,
  ComparisonOperator.LTE,
  ComparisonOperator.GTE,
]

const SINGLE_CHAR_TOKENS: Readonly<Record<string, TokenKind>> = {
  '.': TokenKind.DOT,
  ',': TokenKind.COMMA,
  '(': TokenKind.LEFT_PAREN,
  ')': TokenKind.RIGHT_PAREN,
  '[': TokenKind.LEFT_BRACKET,
  ']': TokenKind.RIGHT_BRACKET,
}

const SINGLE_CHAR_OPERATORS = new Set([
  UNARY_NOT_OPERATOR,
  ComparisonOperator.LT,
  ComparisonOperator.GT,
])

interface WhenToken {
  readonly kind: TokenKind
  readonly value: string | number | boolean
  readonly offset: number
}

type ScalarRootName = 'platform' | 'arch' | 'nodeMajor' | 'mode'
type MapRootName = 'env' | 'features'
type RuntimePrimitive = string | number | boolean | undefined
type RuntimeValue = RuntimePrimitive | readonly RuntimePrimitive[]

type WhenAstNode =
  | { readonly kind: 'literal'; readonly value: string | number | boolean }
  | { readonly kind: 'array'; readonly elements: readonly WhenAstNode[] }
  | { readonly kind: 'scalar_root'; readonly root: ScalarRootName }
  | { readonly kind: 'map_member'; readonly root: MapRootName; readonly property: string }
  | { readonly kind: 'not'; readonly operand: WhenAstNode }
  | {
      readonly kind: 'comparison'
      readonly operator: ComparisonOperator
      readonly left: WhenAstNode
      readonly right: WhenAstNode
    }
  | {
      readonly kind: 'logical'
      readonly operator: LogicalOperator
      readonly operands: readonly WhenAstNode[]
    }

/** Read-only whitelisted runtime context exposed to `when` expressions. */
export interface WhenEvalContext {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
  readonly arch: string
  readonly nodeMajor: number
  readonly mode: 'dev' | 'prod'
  readonly features: Readonly<Record<string, boolean>>
}

/** Pre-validated, immutable `when` expression ready for repeated evaluation. */
export interface CompiledWhenExpression {
  /** Original expression source text. */
  readonly source: string
  /** Evaluate the compiled AST against the provided whitelisted context. */
  evaluate(context: WhenEvalContext): boolean
}

function createWhenError(source: string, offset: number, reason: string): WhenEvalError {
  return new WhenEvalError({ source, offset, reason })
}

function readStringToken(
  source: string,
  startOffset: number,
): { token: WhenToken; nextOffset: number } {
  const quoteChar = source.charAt(startOffset)
  const decodedChars: string[] = []
  let cursor = startOffset + SINGLE_CHAR_STEP

  while (cursor < source.length) {
    const currentChar = source.charAt(cursor)
    if (currentChar === quoteChar) {
      return {
        token: { kind: TokenKind.STRING, value: decodedChars.join(''), offset: startOffset },
        nextOffset: cursor + SINGLE_CHAR_STEP,
      }
    }
    if (currentChar === ESCAPE_BACKSLASH_CHAR) {
      const escapedChar = source.charAt(cursor + SINGLE_CHAR_STEP)
      const replacement = ESCAPE_CHAR_MAP[escapedChar]
      if (replacement === undefined) {
        throw createWhenError(source, cursor, 'Invalid escape sequence in string literal')
      }
      decodedChars.push(replacement)
      cursor += ESCAPE_SEQUENCE_LENGTH
      continue
    }
    decodedChars.push(currentChar)
    cursor += SINGLE_CHAR_STEP
  }

  throw createWhenError(source, startOffset, 'Unterminated string literal')
}

function readNumberToken(
  source: string,
  startOffset: number,
): { token: WhenToken; nextOffset: number } {
  let cursor = startOffset
  let hasDecimalPoint = false

  while (cursor < source.length) {
    const currentChar = source.charAt(cursor)
    if (DIGIT_PATTERN.test(currentChar)) {
      cursor += SINGLE_CHAR_STEP
      continue
    }
    if (currentChar === DECIMAL_POINT_CHAR && !hasDecimalPoint) {
      hasDecimalPoint = true
      cursor += SINGLE_CHAR_STEP
      continue
    }
    break
  }

  const rawSlice = source.slice(startOffset, cursor)
  const numericValue = Number(rawSlice)
  if (
    rawSlice.endsWith(DECIMAL_POINT_CHAR) ||
    source.charAt(cursor) === DECIMAL_POINT_CHAR ||
    !Number.isFinite(numericValue)
  ) {
    throw createWhenError(source, startOffset, `Malformed numeric literal "${rawSlice}"`)
  }
  return {
    token: { kind: TokenKind.NUMBER, value: numericValue, offset: startOffset },
    nextOffset: cursor,
  }
}

function readIdentifierToken(
  source: string,
  startOffset: number,
): { token: WhenToken; nextOffset: number } {
  let cursor = startOffset + SINGLE_CHAR_STEP
  while (cursor < source.length && IDENTIFIER_PART_PATTERN.test(source.charAt(cursor))) {
    cursor += SINGLE_CHAR_STEP
  }
  const lexeme = source.slice(startOffset, cursor)
  if (lexeme === BOOLEAN_TRUE_LEXEME || lexeme === BOOLEAN_FALSE_LEXEME) {
    return {
      token: {
        kind: TokenKind.BOOLEAN,
        value: lexeme === BOOLEAN_TRUE_LEXEME,
        offset: startOffset,
      },
      nextOffset: cursor,
    }
  }
  if (lexeme === ComparisonOperator.IN) {
    return {
      token: { kind: TokenKind.OPERATOR, value: ComparisonOperator.IN, offset: startOffset },
      nextOffset: cursor,
    }
  }
  return {
    token: { kind: TokenKind.IDENTIFIER, value: lexeme, offset: startOffset },
    nextOffset: cursor,
  }
}

function readOperatorOrPunctuation(
  source: string,
  startOffset: number,
): { token: WhenToken; nextOffset: number } {
  const threeCharSlice = source.slice(startOffset, startOffset + THREE_CHAR_OPERATOR_LENGTH)
  const twoCharSlice = source.slice(startOffset, startOffset + TWO_CHAR_OPERATOR_LENGTH)

  for (const operator of MULTI_CHAR_OPERATORS) {
    if (
      (operator.length === THREE_CHAR_OPERATOR_LENGTH && threeCharSlice === operator) ||
      (operator.length === TWO_CHAR_OPERATOR_LENGTH && twoCharSlice === operator)
    ) {
      return {
        token: { kind: TokenKind.OPERATOR, value: operator, offset: startOffset },
        nextOffset: startOffset + operator.length,
      }
    }
  }

  const singleChar = source.charAt(startOffset)
  const punctuationKind = SINGLE_CHAR_TOKENS[singleChar]
  if (punctuationKind !== undefined) {
    return {
      token: { kind: punctuationKind, value: singleChar, offset: startOffset },
      nextOffset: startOffset + SINGLE_CHAR_STEP,
    }
  }
  if (SINGLE_CHAR_OPERATORS.has(singleChar)) {
    return {
      token: { kind: TokenKind.OPERATOR, value: singleChar, offset: startOffset },
      nextOffset: startOffset + SINGLE_CHAR_STEP,
    }
  }

  throw createWhenError(source, startOffset, `Disallowed token starting with "${singleChar}"`)
}

function tokenizeWhenExpression(source: string): readonly WhenToken[] {
  if (source.length > MAX_WHEN_SOURCE_LENGTH) {
    throw createWhenError(
      source,
      MAX_WHEN_SOURCE_LENGTH,
      `Expression exceeds maximum length of ${String(MAX_WHEN_SOURCE_LENGTH)} characters`,
    )
  }

  const tokens: WhenToken[] = []
  let cursor = 0

  while (cursor < source.length) {
    const currentChar = source.charAt(cursor)
    if (WHITESPACE_PATTERN.test(currentChar)) {
      cursor += SINGLE_CHAR_STEP
      continue
    }

    let readResult: { token: WhenToken; nextOffset: number }
    if (currentChar === SINGLE_QUOTE_CHAR || currentChar === DOUBLE_QUOTE_CHAR) {
      readResult = readStringToken(source, cursor)
    } else if (DIGIT_PATTERN.test(currentChar)) {
      readResult = readNumberToken(source, cursor)
    } else if (IDENTIFIER_START_PATTERN.test(currentChar)) {
      readResult = readIdentifierToken(source, cursor)
    } else {
      readResult = readOperatorOrPunctuation(source, cursor)
    }

    tokens.push(readResult.token)
    cursor = readResult.nextOffset
  }

  tokens.push({ kind: TokenKind.EOF, value: '', offset: source.length })
  return tokens
}

class WhenExpressionParser {
  readonly #source: string
  readonly #tokens: readonly WhenToken[]
  readonly #eofToken: WhenToken
  #cursor = 0
  #nodeCount = 0

  constructor(source: string, tokens: readonly WhenToken[]) {
    this.#source = source
    this.#tokens = tokens
    this.#eofToken = { kind: TokenKind.EOF, value: '', offset: source.length }
  }

  parseRoot(): WhenAstNode {
    const current = this.#peek()
    if (current.kind === TokenKind.EOF) {
      throw createWhenError(this.#source, 0, 'Expression must not be empty')
    }
    const rootNode = this.#parseLogicalOr(0)
    const trailing = this.#peek()
    if (trailing.kind !== TokenKind.EOF) {
      throw createWhenError(
        this.#source,
        trailing.offset,
        `Unexpected token "${String(trailing.value)}"`,
      )
    }
    return rootNode
  }

  #peek(): WhenToken {
    return this.#tokens[this.#cursor] ?? this.#eofToken
  }

  #advance(): WhenToken {
    const token = this.#peek()
    if (this.#cursor < this.#tokens.length - SINGLE_CHAR_STEP) {
      this.#cursor += SINGLE_CHAR_STEP
    }
    return token
  }

  #assertNestingDepth(depth: number, offset: number): void {
    if (depth > MAX_WHEN_NESTING_DEPTH) {
      throw createWhenError(
        this.#source,
        offset,
        `Expression nesting depth exceeds maximum of ${String(MAX_WHEN_NESTING_DEPTH)}`,
      )
    }
  }

  #incrementNodeCount(offset: number): void {
    this.#nodeCount += SINGLE_CHAR_STEP
    if (this.#nodeCount > MAX_WHEN_AST_NODES) {
      throw createWhenError(
        this.#source,
        offset,
        `Expression AST node count exceeds maximum of ${String(MAX_WHEN_AST_NODES)}`,
      )
    }
  }

  #allocateNode<TNode extends WhenAstNode>(node: TNode, offset: number): TNode {
    this.#incrementNodeCount(offset)
    return node
  }

  #parseLogicalOr(depth: number): WhenAstNode {
    return this.#parseLogicalChain(depth, LogicalOperator.OR, (nextDepth) =>
      this.#parseLogicalAnd(nextDepth),
    )
  }

  #parseLogicalAnd(depth: number): WhenAstNode {
    return this.#parseLogicalChain(depth, LogicalOperator.AND, (nextDepth) =>
      this.#parseComparison(nextDepth),
    )
  }

  #parseLogicalChain(
    depth: number,
    operator: LogicalOperator,
    parseOperand: (nextDepth: number) => WhenAstNode,
  ): WhenAstNode {
    const first = parseOperand(depth)
    if (this.#peek().kind !== TokenKind.OPERATOR || this.#peek().value !== operator) {
      return first
    }

    const nextDepth = depth + SINGLE_CHAR_STEP
    this.#assertNestingDepth(nextDepth, this.#peek().offset)
    const operands: WhenAstNode[] = [first]

    while (this.#peek().kind === TokenKind.OPERATOR && this.#peek().value === operator) {
      const operatorToken = this.#advance()
      // Account for every binary operator so flat chains still respect MAX_WHEN_AST_NODES.
      this.#incrementNodeCount(operatorToken.offset)
      operands.push(parseOperand(nextDepth))
    }

    return { kind: 'logical', operator, operands } as const satisfies WhenAstNode
  }

  #parseComparison(depth: number): WhenAstNode {
    const left = this.#parseUnary(depth)
    const token = this.#peek()
    if (token.kind !== TokenKind.OPERATOR || !COMPARISON_OPERATOR_SET.has(String(token.value))) {
      return left
    }

    const nextDepth = depth + SINGLE_CHAR_STEP
    this.#assertNestingDepth(nextDepth, token.offset)
    const operator = this.#advance().value as ComparisonOperator
    const right = this.#parseUnary(nextDepth)

    if (operator === ComparisonOperator.IN && right.kind !== 'array') {
      throw createWhenError(
        this.#source,
        token.offset,
        'Right-hand side of "in" operator must be an array literal',
      )
    }

    return this.#allocateNode({ kind: 'comparison', operator, left, right }, token.offset)
  }

  #parseUnary(depth: number): WhenAstNode {
    const token = this.#peek()
    if (token.kind === TokenKind.OPERATOR && token.value === UNARY_NOT_OPERATOR) {
      const nextDepth = depth + SINGLE_CHAR_STEP
      this.#assertNestingDepth(nextDepth, token.offset)
      this.#advance()
      const operand = this.#parseUnary(nextDepth)
      return this.#allocateNode({ kind: 'not', operand }, token.offset)
    }
    return this.#parsePrimary(depth)
  }

  #parsePrimary(depth: number): WhenAstNode {
    const token = this.#peek()
    if (
      token.kind === TokenKind.STRING ||
      token.kind === TokenKind.NUMBER ||
      token.kind === TokenKind.BOOLEAN
    ) {
      this.#advance()
      return this.#allocateNode({ kind: 'literal', value: token.value }, token.offset)
    }
    if (token.kind === TokenKind.LEFT_PAREN) {
      return this.#parseGroupedExpression(depth)
    }
    if (token.kind === TokenKind.LEFT_BRACKET) {
      return this.#parseArrayLiteral(depth)
    }
    if (token.kind === TokenKind.IDENTIFIER) {
      return this.#parseWhitelistedReference()
    }
    throw createWhenError(
      this.#source,
      token.offset,
      `Unexpected token "${String(token.value || token.kind)}"`,
    )
  }

  #parseGroupedExpression(depth: number): WhenAstNode {
    const openToken = this.#advance()
    const nextDepth = depth + SINGLE_CHAR_STEP
    this.#assertNestingDepth(nextDepth, openToken.offset)
    const inner = this.#parseLogicalOr(nextDepth)
    const closing = this.#peek()
    if (closing.kind !== TokenKind.RIGHT_PAREN) {
      throw createWhenError(this.#source, closing.offset, 'Expected closing ")"')
    }
    this.#advance()
    return inner
  }

  #parseArrayLiteral(depth: number): WhenAstNode {
    const openToken = this.#advance()
    const nextDepth = depth + SINGLE_CHAR_STEP
    this.#assertNestingDepth(nextDepth, openToken.offset)
    const elements: WhenAstNode[] = []

    if (this.#peek().kind === TokenKind.RIGHT_BRACKET) {
      this.#advance()
      return this.#allocateNode({ kind: 'array', elements }, openToken.offset)
    }

    while (true) {
      const element = this.#parsePrimary(nextDepth)
      if (element.kind !== 'literal') {
        throw createWhenError(
          this.#source,
          openToken.offset,
          'Array literals may only contain primitive string, number, or boolean literals',
        )
      }
      elements.push(element)

      if (this.#peek().kind === TokenKind.COMMA) {
        this.#advance()
        if (this.#peek().kind !== TokenKind.RIGHT_BRACKET) continue
      }
      if (this.#peek().kind === TokenKind.RIGHT_BRACKET) {
        this.#advance()
        return this.#allocateNode({ kind: 'array', elements }, openToken.offset)
      }
      throw createWhenError(
        this.#source,
        this.#peek().offset,
        'Expected "," or "]" in array literal',
      )
    }
  }

  #parseWhitelistedReference(): WhenAstNode {
    const rootToken = this.#advance()
    const rootName = String(rootToken.value)

    if (FORBIDDEN_PROPERTY_NAMES.has(rootName)) {
      throw createWhenError(
        this.#source,
        rootToken.offset,
        `Access to forbidden property "${rootName}" is not allowed`,
      )
    }
    if (ALLOWED_SCALAR_ROOTS.has(rootName)) {
      this.#rejectTrailingAccessor(rootName)
      return this.#allocateNode(
        { kind: 'scalar_root', root: rootName as ScalarRootName },
        rootToken.offset,
      )
    }
    if (ALLOWED_MAP_ROOTS.has(rootName)) {
      return this.#parseMapMemberAccess(rootName as MapRootName, rootToken.offset)
    }

    throw createWhenError(
      this.#source,
      rootToken.offset,
      `Unknown or disallowed identifier "${rootName}"`,
    )
  }

  #parseMapMemberAccess(root: MapRootName, rootOffset: number): WhenAstNode {
    if (this.#peek().kind !== TokenKind.DOT) {
      throw createWhenError(
        this.#source,
        this.#peek().offset,
        `Root "${root}" requires a ".<key>" property access`,
      )
    }
    this.#advance()
    const keyToken = this.#peek()
    if (keyToken.kind !== TokenKind.IDENTIFIER) {
      throw createWhenError(
        this.#source,
        keyToken.offset,
        `Expected property name after "${root}."`,
      )
    }
    this.#advance()
    const propertyName = String(keyToken.value)
    if (FORBIDDEN_PROPERTY_NAMES.has(propertyName)) {
      throw createWhenError(
        this.#source,
        keyToken.offset,
        `Access to forbidden property "${propertyName}" is not allowed`,
      )
    }
    this.#rejectTrailingAccessor(`${root}.${propertyName}`)
    return this.#allocateNode({ kind: 'map_member', root, property: propertyName }, rootOffset)
  }

  #rejectTrailingAccessor(referenceLabel: string): void {
    const nextToken = this.#peek()
    if (nextToken.kind === TokenKind.LEFT_PAREN) {
      throw createWhenError(
        this.#source,
        nextToken.offset,
        `Function calls are forbidden in "when" expressions ("${referenceLabel}(...)")`,
      )
    }
    if (nextToken.kind === TokenKind.DOT || nextToken.kind === TokenKind.LEFT_BRACKET) {
      throw createWhenError(
        this.#source,
        nextToken.offset,
        `Nested property access on "${referenceLabel}" is not allowed`,
      )
    }
  }
}

function isComparisonSatisfied(
  operator: ComparisonOperator,
  left: RuntimeValue,
  right: RuntimeValue,
): boolean {
  switch (operator) {
    case ComparisonOperator.STRICT_EQ:
    case ComparisonOperator.LOOSE_EQ:
      return left === right
    case ComparisonOperator.STRICT_NEQ:
    case ComparisonOperator.LOOSE_NEQ:
      return left !== right
    case ComparisonOperator.IN:
      return Array.isArray(right) && right.includes(left as RuntimePrimitive)
    case ComparisonOperator.LT:
      return typeof left === 'number' && typeof right === 'number' && left < right
    case ComparisonOperator.LTE:
      return typeof left === 'number' && typeof right === 'number' && left <= right
    case ComparisonOperator.GT:
      return typeof left === 'number' && typeof right === 'number' && left > right
    case ComparisonOperator.GTE:
      return typeof left === 'number' && typeof right === 'number' && left >= right
  }
}

/**
 * Determine whether an environment variable name denotes sensitive credential material
 * that must be hidden (`undefined`) from plugin `when` expressions.
 *
 * @param envKey - Environment variable name accessed via `env.<KEY>`.
 * @returns `true` when the variable must be filtered out of `when` evaluation.
 */
export function isSensitiveWhenEnvKey(envKey: string): boolean {
  return isSensitiveFieldName(envKey) || SENSITIVE_ENV_KEY_PATTERN.test(envKey)
}

function readSafeWhenEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (isSensitiveWhenEnvKey(key) || !Object.hasOwn(env, key)) {
    return undefined
  }
  return env[key]
}

function evaluateAstNode(node: WhenAstNode, context: WhenEvalContext): RuntimeValue {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'array':
      return node.elements.map((element) => evaluateAstNode(element, context) as RuntimePrimitive)
    case 'scalar_root':
      return context[node.root]
    case 'map_member': {
      if (node.root === 'env') {
        return readSafeWhenEnvValue(context.env, node.property)
      }
      return Object.hasOwn(context.features, node.property)
        ? context.features[node.property]
        : false
    }
    case 'not':
      return !evaluateAstNode(node.operand, context)
    case 'comparison':
      return isComparisonSatisfied(
        node.operator,
        evaluateAstNode(node.left, context),
        evaluateAstNode(node.right, context),
      )
    case 'logical':
      return isLogicalChainSatisfied(node.operator, node.operands, context)
  }
}

function isLogicalChainSatisfied(
  operator: LogicalOperator,
  operands: readonly WhenAstNode[],
  context: WhenEvalContext,
): boolean {
  if (operator === LogicalOperator.AND) {
    return operands.every((operand) => Boolean(evaluateAstNode(operand, context)))
  }
  return operands.some((operand) => Boolean(evaluateAstNode(operand, context)))
}

/**
 * Parse and validate a `when` condition expression using a zero-dependency
 * whitelisted recursive-descent parser.
 *
 * Only whitelisted read-only roots (`env.<KEY>`, `platform`, `arch`, `nodeMajor`,
 * `mode`, `features.<flag>`), primitive/array literals, and safe logical/comparison
 * operators are permitted. Function calls, assignments, template literals, prototype
 * chain keys (`__proto__`, `constructor`, `prototype`), and ASTs exceeding 64 nodes
 * or 8 nesting levels are rejected with {@link WhenEvalError}.
 *
 * @param source - Raw `when` expression string from `entries[i].when`.
 * @returns A reusable compiled expression object.
 * @throws {WhenEvalError} When syntax, security whitelist, or complexity limits fail.
 */
export function compileWhenExpression(source: string): CompiledWhenExpression {
  const tokens = tokenizeWhenExpression(source)
  const parser = new WhenExpressionParser(source, tokens)
  const rootNode = parser.parseRoot()

  return {
    source,
    evaluate(context: WhenEvalContext): boolean {
      return Boolean(evaluateAstNode(rootNode, context))
    },
  }
}

/**
 * Compile and immediately test whether a `when` expression evaluates to `true`
 * against a whitelisted runtime context.
 *
 * @param source - Raw `when` expression string.
 * @param context - Read-only environment and feature context.
 * @returns `true` when the expression evaluates truthy under `context`.
 * @throws {WhenEvalError} When the expression violates syntax, security, or AST limits.
 */
export function isWhenExpressionSatisfied(source: string, context: WhenEvalContext): boolean {
  return compileWhenExpression(source).evaluate(context)
}
