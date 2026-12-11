import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'

/** Canonical error code thrown when a regular expression fails linear-time safety validation. */
export const FILTER_UNSAFE_REGEX_CODE = 'FILTER_UNSAFE_REGEX' as const

/** Maximum permitted character length for a `regex` pattern. */
export const MAX_REGEX_PATTERN_LENGTH = 256

/** Maximum permitted character length for a `glob` pattern. */
export const MAX_GLOB_PATTERN_LENGTH = 256

/** Default maximum input string length evaluated by `regex` and `glob` matchers. */
export const DEFAULT_MAX_REGEX_INPUT_LENGTH = 4096

/** Maximum permitted numeric bound in a `{m,n}` quantifier to prevent huge state expansion. */
export const MAX_REGEX_QUANTIFIER_BOUND = 1000

/** Maximum permitted group nesting depth inside a `regex` pattern. */
export const MAX_REGEX_GROUP_DEPTH = 16

/** Maximum cumulative multiplicative ambiguity factor permitted across chained overlapping alternations. */
export const MAX_REGEX_AMBIGUITY_FACTOR = 16

const HTTP_STATUS_BAD_REQUEST = 400
const ASCII_CODE_LIMIT = 128
const BITS_PER_WORD = 32
const BITMASK_ALL_32 = 0xffffffff
const UPPER_A_CODE = 65
const UPPER_Z_CODE = 90
const LOWER_A_CODE = 97
const LOWER_Z_CODE = 122
const CASE_OFFSET = LOWER_A_CODE - UPPER_A_CODE
const DIGIT_ZERO_CODE = 48
const DIGIT_NINE_CODE = 57
const UNDERSCORE_CODE = 95
const LINE_FEED_CODE = 10
const CARRIAGE_RETURN_CODE = 13
const TAB_CODE = 9
const VERTICAL_TAB_CODE = 11
const FORM_FEED_CODE = 12
const SPACE_CODE = 32
const HEX_RADIX = 16
const DECIMAL_RADIX = 10
const HEX_TWO_DIGITS = 2
const HEX_FOUR_DIGITS = 4
const HEX_DIGITS_PATTERN = /^[0-9a-fA-F]+$/
const GLOB_STAR = '*'
const GLOB_QUESTION = '?'

/** Permitted flags for Filter AST `regex` nodes (`g` and `y` are forbidden to avoid stateful `lastIndex`). */
export type SafeRegexFlags = '' | 'i'

/** Result of static linear-time safety validation on a regular expression pattern. */
export type RegexSafetyResult =
  | { readonly isSafe: true }
  | { readonly isSafe: false; readonly reason: string }

/** Options controlling compiled linear `glob` matching behavior. */
export interface CompileGlobOptions {
  /** Whether matching is ASCII/Unicode case-insensitive (defaults to `false`). */
  readonly isIgnoreCase?: boolean
  /** Maximum input length evaluated before truncation (defaults to {@link DEFAULT_MAX_REGEX_INPUT_LENGTH}). */
  readonly maxInputLength?: number
}

interface CharDomain {
  readonly ascii: [number, number, number, number]
  hasNonAscii: boolean
}

interface ExprAnalysis {
  readonly isNullable: boolean
  readonly hasVariableQuantifier: boolean
  readonly hasAnyQuantifier: boolean
  readonly isAssertionOnly: boolean
  readonly isStartAnchor: boolean
  readonly maxExpansion: number
  readonly ambiguityFactor: number
  readonly firstSet: CharDomain
  readonly fullSet: CharDomain
}

interface QuantifierSpec {
  readonly min: number
  readonly max: number
  readonly isUnbounded: boolean
  readonly isVariable: boolean
}

class UnsafeRegexSyntaxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeRegexSyntaxError'
  }
}

function createEmptyDomain(): CharDomain {
  return { ascii: [0, 0, 0, 0], hasNonAscii: false }
}

function cloneDomain(source: CharDomain): CharDomain {
  return {
    ascii: [source.ascii[0], source.ascii[1], source.ascii[2], source.ascii[3]],
    hasNonAscii: source.hasNonAscii,
  }
}

function createFullDomain(): CharDomain {
  return {
    ascii: [BITMASK_ALL_32, BITMASK_ALL_32, BITMASK_ALL_32, BITMASK_ALL_32],
    hasNonAscii: true,
  }
}

function setAsciiBit(ascii: [number, number, number, number], code: number): void {
  const wordIndex = Math.floor(code / BITS_PER_WORD)
  const bit = 1 << (code % BITS_PER_WORD)
  if (wordIndex === 0) ascii[0] |= bit
  else if (wordIndex === 1) ascii[1] |= bit
  else if (wordIndex === 2) ascii[2] |= bit
  else ascii[3] |= bit
}

function clearAsciiBit(ascii: [number, number, number, number], code: number): void {
  const wordIndex = Math.floor(code / BITS_PER_WORD)
  const mask = ~(1 << (code % BITS_PER_WORD))
  if (wordIndex === 0) ascii[0] &= mask
  else if (wordIndex === 1) ascii[1] &= mask
  else if (wordIndex === 2) ascii[2] &= mask
  else ascii[3] &= mask
}

function addCodeToDomain(domain: CharDomain, code: number, isIgnoreCase: boolean): void {
  if (code >= ASCII_CODE_LIMIT) {
    domain.hasNonAscii = true
    return
  }
  setAsciiBit(domain.ascii, code)
  if (!isIgnoreCase) return

  if (code >= UPPER_A_CODE && code <= UPPER_Z_CODE) {
    setAsciiBit(domain.ascii, code + CASE_OFFSET)
  } else if (code >= LOWER_A_CODE && code <= LOWER_Z_CODE) {
    setAsciiBit(domain.ascii, code - CASE_OFFSET)
  }
}

function addRangeToDomain(
  domain: CharDomain,
  startCode: number,
  endCode: number,
  isIgnoreCase: boolean,
): void {
  if (endCode < startCode) {
    throw new UnsafeRegexSyntaxError('Invalid character range in regex character class')
  }
  const clampedAsciiEnd = Math.min(endCode, ASCII_CODE_LIMIT - 1)
  for (let code = startCode; code <= clampedAsciiEnd; code += 1) {
    addCodeToDomain(domain, code, isIgnoreCase)
  }
  if (endCode >= ASCII_CODE_LIMIT) {
    domain.hasNonAscii = true
  }
}

function invertDomain(source: CharDomain): CharDomain {
  return {
    ascii: [~source.ascii[0], ~source.ascii[1], ~source.ascii[2], ~source.ascii[3]],
    hasNonAscii: true,
  }
}

function mergeDomains(left: CharDomain, right: CharDomain): CharDomain {
  return {
    ascii: [
      left.ascii[0] | right.ascii[0],
      left.ascii[1] | right.ascii[1],
      left.ascii[2] | right.ascii[2],
      left.ascii[3] | right.ascii[3],
    ],
    hasNonAscii: left.hasNonAscii || right.hasNonAscii,
  }
}

function hasDomainOverlap(left: CharDomain, right: CharDomain): boolean {
  if (left.hasNonAscii && right.hasNonAscii) return true
  return (
    (left.ascii[0] & right.ascii[0]) !== 0 ||
    (left.ascii[1] & right.ascii[1]) !== 0 ||
    (left.ascii[2] & right.ascii[2]) !== 0 ||
    (left.ascii[3] & right.ascii[3]) !== 0
  )
}

function createDotDomain(): CharDomain {
  const domain = createFullDomain()
  clearAsciiBit(domain.ascii, LINE_FEED_CODE)
  clearAsciiBit(domain.ascii, CARRIAGE_RETURN_CODE)
  return domain
}

function createShorthandDomain(shorthand: string): CharDomain {
  const domain = createEmptyDomain()
  if (shorthand === 'd' || shorthand === 'D') {
    addRangeToDomain(domain, DIGIT_ZERO_CODE, DIGIT_NINE_CODE, false)
    return shorthand === 'D' ? invertDomain(domain) : domain
  }
  if (shorthand === 'w' || shorthand === 'W') {
    addRangeToDomain(domain, DIGIT_ZERO_CODE, DIGIT_NINE_CODE, false)
    addRangeToDomain(domain, UPPER_A_CODE, UPPER_Z_CODE, false)
    addRangeToDomain(domain, LOWER_A_CODE, LOWER_Z_CODE, false)
    addCodeToDomain(domain, UNDERSCORE_CODE, false)
    return shorthand === 'W' ? invertDomain(domain) : domain
  }
  const whitespaceCodes = [
    SPACE_CODE,
    TAB_CODE,
    LINE_FEED_CODE,
    VERTICAL_TAB_CODE,
    FORM_FEED_CODE,
    CARRIAGE_RETURN_CODE,
  ]
  for (const code of whitespaceCodes) {
    addCodeToDomain(domain, code, false)
  }
  domain.hasNonAscii = true
  return shorthand === 'S' ? invertDomain(domain) : domain
}

function isDigitChar(char: string | undefined): boolean {
  if (char === undefined) return false
  const code = char.charCodeAt(0)
  return code >= DIGIT_ZERO_CODE && code <= DIGIT_NINE_CODE
}

function hasOverlappingBranches(branches: readonly ExprAnalysis[]): boolean {
  for (const [leftIndex, left] of branches.entries()) {
    for (const right of branches.slice(leftIndex + 1)) {
      if (hasDomainOverlap(left.firstSet, right.firstSet)) {
        return true
      }
    }
  }
  return false
}

function computeCombinedBranchAmbiguity(
  branches: readonly ExprAnalysis[],
  isNullable: boolean,
): number {
  const isAmbiguousAlternation =
    branches.length > 1 && (isNullable || hasOverlappingBranches(branches))
  if (!isAmbiguousAlternation) {
    let maxFactor = 1
    for (const branch of branches) {
      if (branch.ambiguityFactor > maxFactor) maxFactor = branch.ambiguityFactor
    }
    return maxFactor
  }

  let totalFactor = 0
  for (const branch of branches) {
    totalFactor += branch.ambiguityFactor
    if (totalFactor > MAX_REGEX_AMBIGUITY_FACTOR) {
      throw new UnsafeRegexSyntaxError(
        `Alternation ambiguity factor exceeds maximum ${String(MAX_REGEX_AMBIGUITY_FACTOR)}`,
      )
    }
  }
  return Math.max(totalFactor, branches.length)
}

function createUnsafeRegexError(pattern: string, reason: string): ElysiaError {
  return new ElysiaError({
    code: FILTER_UNSAFE_REGEX_CODE,
    domain: ErrorDomain.FILTER,
    message: `Unsafe regular expression rejected: ${reason}`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { pattern, reason },
  })
}

class LinearRegexAnalyzer {
  readonly #pattern: string
  readonly #isIgnoreCase: boolean
  #pos = 0
  #groupDepth = 0

  constructor(pattern: string, isIgnoreCase: boolean) {
    this.#pattern = pattern
    this.#isIgnoreCase = isIgnoreCase
  }

  analyze(): void {
    this.#parseDisjunction()
    if (this.#pos < this.#pattern.length) {
      throw new UnsafeRegexSyntaxError(
        `Unexpected token "${this.#pattern[this.#pos]}" at offset ${String(this.#pos)}`,
      )
    }
  }

  #parseDisjunction(): {
    readonly analysis: ExprAnalysis
    readonly branches: readonly ExprAnalysis[]
  } {
    const branches: ExprAnalysis[] = [this.#parseSequence()]
    while (this.#pattern[this.#pos] === '|') {
      this.#pos += 1
      branches.push(this.#parseSequence())
    }
    return { analysis: this.#combineBranches(branches), branches }
  }

  #combineBranches(branches: readonly ExprAnalysis[]): ExprAnalysis {
    let isNullable = false
    let hasVariableQuantifier = false
    let hasAnyQuantifier = false
    let isAssertionOnly = true
    let maxExpansion = 0
    let firstSet = createEmptyDomain()
    let fullSet = createEmptyDomain()

    for (const branch of branches) {
      isNullable = isNullable || branch.isNullable
      hasVariableQuantifier = hasVariableQuantifier || branch.hasVariableQuantifier
      hasAnyQuantifier = hasAnyQuantifier || branch.hasAnyQuantifier
      isAssertionOnly = isAssertionOnly && branch.isAssertionOnly
      if (branch.maxExpansion > maxExpansion) maxExpansion = branch.maxExpansion
      firstSet = mergeDomains(firstSet, branch.firstSet)
      fullSet = mergeDomains(fullSet, branch.fullSet)
    }

    const ambiguityFactor = computeCombinedBranchAmbiguity(branches, isNullable)
    // Nullable alternation like `(?:|a)` behaves equivalently to an optional `?` quantifier.
    const isNullableAlternation = branches.length > 1 && isNullable
    return {
      isNullable,
      hasVariableQuantifier: hasVariableQuantifier || isNullableAlternation,
      hasAnyQuantifier,
      isAssertionOnly,
      isStartAnchor: false,
      maxExpansion,
      ambiguityFactor,
      firstSet,
      fullSet,
    }
  }

  #parseSequence(): ExprAnalysis {
    const items: ExprAnalysis[] = []
    while (this.#pos < this.#pattern.length) {
      const ch = this.#pattern[this.#pos]
      if (ch === '|' || ch === ')') break
      items.push(this.#parseTerm())
    }
    this.#assertNoOverlappingSequentialQuantifiers(items)
    return this.#combineSequence(items)
  }

  #assertNoOverlappingSequentialQuantifiers(items: readonly ExprAnalysis[]): void {
    const isTopLevelStartAnchored = this.#groupDepth === 0 && items[0]?.isStartAnchor === true
    let activeVariableDomain: CharDomain | null = null
    let interveningFixedSeparator: CharDomain | null = null
    let hasUsedSeparatorBypass = false

    for (const item of items) {
      if (item.hasVariableQuantifier) {
        if (
          activeVariableDomain !== null &&
          hasDomainOverlap(activeVariableDomain, item.firstSet)
        ) {
          // A start-anchored `A+ S B+` chain stays O(N) when fixed separator `S` is strictly
          // disjoint from non-nullable `B` (e.g. email `^[\w.-]+@[\w.-]+\.\w+$`), because `B`
          // cannot cross another `S`. Allow at most one such pair per active variable chain.
          const isLinearDisjointSeparatorPair =
            isTopLevelStartAnchored &&
            !hasUsedSeparatorBypass &&
            !item.isNullable &&
            interveningFixedSeparator !== null &&
            !hasDomainOverlap(interveningFixedSeparator, item.fullSet)
          if (!isLinearDisjointSeparatorPair) {
            throw new UnsafeRegexSyntaxError(
              'Sequential overlapping variable quantifiers can cause superlinear backtracking',
            )
          }
          hasUsedSeparatorBypass = true
          interveningFixedSeparator = null
          activeVariableDomain = mergeDomains(activeVariableDomain, item.fullSet)
          continue
        }

        interveningFixedSeparator = null
        activeVariableDomain =
          activeVariableDomain !== null &&
          (item.isNullable || hasDomainOverlap(activeVariableDomain, item.fullSet))
            ? mergeDomains(activeVariableDomain, item.fullSet)
            : item.fullSet
        continue
      }

      if (activeVariableDomain === null || item.isAssertionOnly) continue

      if (!item.isNullable && !hasDomainOverlap(activeVariableDomain, item.fullSet)) {
        // A strictly disjoint non-nullable separator fully resets the backtracking chain.
        activeVariableDomain = null
        interveningFixedSeparator = null
        hasUsedSeparatorBypass = false
      } else if (!item.isNullable && item.maxExpansion === 1) {
        interveningFixedSeparator =
          interveningFixedSeparator === null
            ? item.fullSet
            : mergeDomains(interveningFixedSeparator, item.fullSet)
      } else {
        interveningFixedSeparator = null
      }
    }
  }

  #combineSequence(items: readonly ExprAnalysis[]): ExprAnalysis {
    if (items.length === 0) {
      return this.#createAssertionAnalysis()
    }

    let isNullable = true
    let hasVariableQuantifier = false
    let hasAnyQuantifier = false
    let isAssertionOnly = true
    let maxExpansion = 0
    let ambiguityFactor = 1
    let firstSet = createEmptyDomain()
    let fullSet = createEmptyDomain()

    for (const item of items) {
      if (isNullable) firstSet = mergeDomains(firstSet, item.firstSet)
      fullSet = mergeDomains(fullSet, item.fullSet)
      isNullable = isNullable && item.isNullable
      hasVariableQuantifier = hasVariableQuantifier || item.hasVariableQuantifier
      hasAnyQuantifier = hasAnyQuantifier || item.hasAnyQuantifier
      isAssertionOnly = isAssertionOnly && item.isAssertionOnly
      maxExpansion = Math.min(MAX_REGEX_QUANTIFIER_BOUND + 1, maxExpansion + item.maxExpansion)
      ambiguityFactor *= item.ambiguityFactor
      if (ambiguityFactor > MAX_REGEX_AMBIGUITY_FACTOR) {
        throw new UnsafeRegexSyntaxError(
          `Chained alternation ambiguity factor exceeds maximum ${String(MAX_REGEX_AMBIGUITY_FACTOR)}`,
        )
      }
    }

    return {
      isNullable,
      hasVariableQuantifier,
      hasAnyQuantifier,
      isAssertionOnly,
      isStartAnchor: false,
      maxExpansion,
      ambiguityFactor,
      firstSet,
      fullSet,
    }
  }

  #parseTerm(): ExprAnalysis {
    const { atom, branches } = this.#parseAtom()
    const quantifier = this.#tryParseQuantifier()
    if (quantifier === null) return atom
    return this.#applyQuantifier(atom, branches, quantifier)
  }

  #applyQuantifier(
    atom: ExprAnalysis,
    branches: readonly ExprAnalysis[] | null,
    quantifier: QuantifierSpec,
  ): ExprAnalysis {
    if (atom.isAssertionOnly) {
      throw new UnsafeRegexSyntaxError('Quantifier applied to zero-width assertion')
    }

    const isRepeating = quantifier.isUnbounded || quantifier.max > 1
    if (isRepeating) {
      this.#assertSafeRepeatingBody(atom, branches)
    }

    const effectiveMax = quantifier.isUnbounded
      ? atom.maxExpansion
      : atom.maxExpansion * quantifier.max
    if (!quantifier.isUnbounded && effectiveMax > MAX_REGEX_QUANTIFIER_BOUND) {
      throw new UnsafeRegexSyntaxError(
        `Bounded quantifier expansion ${String(effectiveMax)} exceeds limit ${String(MAX_REGEX_QUANTIFIER_BOUND)}`,
      )
    }

    return {
      isNullable: atom.isNullable || quantifier.min === 0,
      hasVariableQuantifier: atom.hasVariableQuantifier || quantifier.isVariable,
      hasAnyQuantifier: true,
      isAssertionOnly: false,
      isStartAnchor: false,
      maxExpansion: Math.min(MAX_REGEX_QUANTIFIER_BOUND + 1, effectiveMax),
      ambiguityFactor: atom.ambiguityFactor,
      firstSet: atom.firstSet,
      fullSet: atom.fullSet,
    }
  }

  #assertSafeRepeatingBody(atom: ExprAnalysis, branches: readonly ExprAnalysis[] | null): void {
    if (atom.isNullable) {
      throw new UnsafeRegexSyntaxError(
        'Quantifier over a nullable sub-expression can cause catastrophic backtracking',
      )
    }
    if (atom.hasAnyQuantifier) {
      throw new UnsafeRegexSyntaxError(
        'Nested quantifier detected inside repetition (exponential/polynomial backtracking risk)',
      )
    }
    if (
      atom.ambiguityFactor > 1 ||
      (branches !== null && branches.length > 1 && hasOverlappingBranches(branches))
    ) {
      throw new UnsafeRegexSyntaxError(
        'Overlapping alternation inside quantifier can cause exponential backtracking',
      )
    }
  }

  #parseAtom(): { readonly atom: ExprAnalysis; readonly branches: readonly ExprAnalysis[] | null } {
    const ch = this.#pattern[this.#pos]
    if (ch === '^' || ch === '$') {
      this.#pos += 1
      return { atom: this.#createAssertionAnalysis(ch === '^'), branches: null }
    }
    if (ch === '.') {
      this.#pos += 1
      return { atom: this.#createSingleCharAnalysis(createDotDomain()), branches: null }
    }
    if (ch === '(') return this.#parseGroup()
    if (ch === '[') {
      return { atom: this.#createSingleCharAnalysis(this.#parseCharClass()), branches: null }
    }
    if (ch === '\\') return { atom: this.#parseEscapeAtom(), branches: null }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      throw new UnsafeRegexSyntaxError(`Nothing to repeat at offset ${String(this.#pos)}`)
    }

    this.#pos += 1
    const domain = createEmptyDomain()
    if (ch !== undefined) addCodeToDomain(domain, ch.charCodeAt(0), this.#isIgnoreCase)
    return { atom: this.#createSingleCharAnalysis(domain), branches: null }
  }

  #parseGroup(): { readonly atom: ExprAnalysis; readonly branches: readonly ExprAnalysis[] } {
    this.#pos += 1
    this.#groupDepth += 1
    if (this.#groupDepth > MAX_REGEX_GROUP_DEPTH) {
      throw new UnsafeRegexSyntaxError(
        `Group nesting depth exceeds limit ${String(MAX_REGEX_GROUP_DEPTH)}`,
      )
    }
    this.#consumeGroupHeader()
    const result = this.#parseDisjunction()
    if (this.#pattern[this.#pos] !== ')') {
      throw new UnsafeRegexSyntaxError('Unclosed group in regular expression')
    }
    this.#pos += 1
    this.#groupDepth -= 1
    return { atom: result.analysis, branches: result.branches }
  }

  #consumeGroupHeader(): void {
    if (this.#pattern[this.#pos] !== '?') return
    const next = this.#pattern[this.#pos + 1]
    if (next === ':') {
      this.#pos += 2
      return
    }
    if (next === '=' || next === '!') {
      throw new UnsafeRegexSyntaxError('Lookahead assertions are forbidden in linear regex mode')
    }
    if (next === '<') {
      const third = this.#pattern[this.#pos + 2]
      if (third === '=' || third === '!') {
        throw new UnsafeRegexSyntaxError('Lookbehind assertions are forbidden in linear regex mode')
      }
      const closeIdx = this.#pattern.indexOf('>', this.#pos + 2)
      if (closeIdx < 0) {
        throw new UnsafeRegexSyntaxError('Unterminated named capture group')
      }
      this.#pos = closeIdx + 1
      return
    }
    throw new UnsafeRegexSyntaxError(`Unsupported group construct "(?${next ?? ''}"`)
  }

  #parseEscapeAtom(): ExprAnalysis {
    this.#pos += 1
    const escaped = this.#pattern[this.#pos]
    if (escaped === undefined) {
      throw new UnsafeRegexSyntaxError('Trailing backslash in regular expression')
    }
    if (escaped >= '1' && escaped <= '9') {
      throw new UnsafeRegexSyntaxError(
        `Backreference "\\${escaped}" is forbidden in linear regex mode`,
      )
    }
    if (escaped === 'k') {
      throw new UnsafeRegexSyntaxError(
        'Named backreference "\\k" is forbidden in linear regex mode',
      )
    }
    if (escaped === 'b' || escaped === 'B') {
      this.#pos += 1
      return this.#createAssertionAnalysis()
    }
    if (
      escaped === 'd' ||
      escaped === 'D' ||
      escaped === 'w' ||
      escaped === 'W' ||
      escaped === 's' ||
      escaped === 'S'
    ) {
      this.#pos += 1
      return this.#createSingleCharAnalysis(createShorthandDomain(escaped))
    }
    const code = this.#consumeEscapedCharCode(escaped)
    const domain = createEmptyDomain()
    addCodeToDomain(domain, code, this.#isIgnoreCase)
    return this.#createSingleCharAnalysis(domain)
  }

  #consumeEscapedCharCode(escaped: string): number {
    this.#pos += 1
    if (escaped === 'n') return LINE_FEED_CODE
    if (escaped === 'r') return CARRIAGE_RETURN_CODE
    if (escaped === 't') return TAB_CODE
    if (escaped === 'f') return FORM_FEED_CODE
    if (escaped === 'v') return VERTICAL_TAB_CODE
    if (escaped === '0') return 0
    if (escaped === 'x') return this.#parseHexEscape(HEX_TWO_DIGITS)
    if (escaped === 'u') return this.#parseUnicodeEscape()
    return escaped.charCodeAt(0)
  }

  #parseHexEscape(digitCount: number): number {
    const slice = this.#pattern.slice(this.#pos, this.#pos + digitCount)
    if (slice.length < digitCount || !HEX_DIGITS_PATTERN.test(slice)) {
      throw new UnsafeRegexSyntaxError(`Invalid hex escape "\\x${slice}"`)
    }
    this.#pos += digitCount
    return Number.parseInt(slice, HEX_RADIX)
  }

  #parseUnicodeEscape(): number {
    if (this.#pattern[this.#pos] === '{') {
      const closeIdx = this.#pattern.indexOf('}', this.#pos + 1)
      if (closeIdx < 0) throw new UnsafeRegexSyntaxError('Unterminated unicode escape')
      const hex = this.#pattern.slice(this.#pos + 1, closeIdx)
      if (!HEX_DIGITS_PATTERN.test(hex)) {
        throw new UnsafeRegexSyntaxError(`Invalid unicode escape "\\u{${hex}}"`)
      }
      this.#pos = closeIdx + 1
      return Number.parseInt(hex, HEX_RADIX)
    }
    return this.#parseHexEscape(HEX_FOUR_DIGITS)
  }

  #parseCharClass(): CharDomain {
    this.#pos += 1
    const isNegated = this.#pattern[this.#pos] === '^'
    if (isNegated) this.#pos += 1

    const domain = createEmptyDomain()
    while (this.#pos < this.#pattern.length) {
      const ch = this.#pattern[this.#pos]
      // In JS RegExp (non-v mode), `]` immediately closes the class even at index 0 (`[]`, `[^]`).
      if (ch === ']') {
        this.#pos += 1
        return isNegated ? invertDomain(domain) : domain
      }
      this.#consumeCharClassEntry(domain)
    }
    throw new UnsafeRegexSyntaxError('Unclosed character class in regular expression')
  }

  #consumeCharClassEntry(domain: CharDomain): void {
    const startItem = this.#readCharClassUnit()
    if (startItem.shorthand !== null) {
      const merged = mergeDomains(domain, startItem.shorthand)
      domain.ascii[0] = merged.ascii[0]
      domain.ascii[1] = merged.ascii[1]
      domain.ascii[2] = merged.ascii[2]
      domain.ascii[3] = merged.ascii[3]
      domain.hasNonAscii = merged.hasNonAscii
      return
    }
    if (this.#pattern[this.#pos] === '-' && this.#pattern[this.#pos + 1] !== ']') {
      this.#pos += 1
      const endItem = this.#readCharClassUnit()
      if (endItem.shorthand !== null) {
        throw new UnsafeRegexSyntaxError('Cannot use shorthand class as range endpoint')
      }
      addRangeToDomain(domain, startItem.code, endItem.code, this.#isIgnoreCase)
      return
    }
    addCodeToDomain(domain, startItem.code, this.#isIgnoreCase)
  }

  #readCharClassUnit(): { readonly code: number; readonly shorthand: CharDomain | null } {
    const ch = this.#pattern[this.#pos]
    if (ch === undefined) {
      throw new UnsafeRegexSyntaxError('Unclosed character class in regular expression')
    }
    if (ch !== '\\') {
      this.#pos += 1
      return { code: ch.charCodeAt(0), shorthand: null }
    }
    this.#pos += 1
    const escaped = this.#pattern[this.#pos]
    if (escaped === undefined) {
      throw new UnsafeRegexSyntaxError('Trailing backslash inside character class')
    }
    if (
      escaped === 'd' ||
      escaped === 'D' ||
      escaped === 'w' ||
      escaped === 'W' ||
      escaped === 's' ||
      escaped === 'S'
    ) {
      this.#pos += 1
      return { code: -1, shorthand: createShorthandDomain(escaped) }
    }
    return { code: this.#consumeEscapedCharCode(escaped), shorthand: null }
  }

  #tryParseQuantifier(): QuantifierSpec | null {
    const ch = this.#pattern[this.#pos]
    let spec: QuantifierSpec | null = null
    if (ch === '*') {
      this.#pos += 1
      spec = { min: 0, max: Number.POSITIVE_INFINITY, isUnbounded: true, isVariable: true }
    } else if (ch === '+') {
      this.#pos += 1
      spec = { min: 1, max: Number.POSITIVE_INFINITY, isUnbounded: true, isVariable: true }
    } else if (ch === '?') {
      this.#pos += 1
      spec = { min: 0, max: 1, isUnbounded: false, isVariable: true }
    } else if (ch === '{') {
      spec = this.#parseBraceQuantifier()
    }
    if (spec === null) return null

    // Optional lazy modifier (`*?`, `+?`, `??`, `{m,n}?`) does not make backtracking linear.
    if (this.#pattern[this.#pos] === '?') {
      this.#pos += 1
    }
    return spec
  }

  #parseBraceQuantifier(): QuantifierSpec {
    const startPos = this.#pos
    this.#pos += 1
    const minDigits = this.#readDigits()
    if (minDigits.length === 0) {
      throw new UnsafeRegexSyntaxError(`Malformed brace quantifier at offset ${String(startPos)}`)
    }
    const min = Number.parseInt(minDigits, DECIMAL_RADIX)
    let max = min
    if (this.#pattern[this.#pos] === ',') {
      this.#pos += 1
      const maxDigits = this.#readDigits()
      max =
        maxDigits.length === 0
          ? Number.POSITIVE_INFINITY
          : Number.parseInt(maxDigits, DECIMAL_RADIX)
    }
    if (this.#pattern[this.#pos] !== '}') {
      throw new UnsafeRegexSyntaxError(`Unclosed brace quantifier at offset ${String(startPos)}`)
    }
    this.#pos += 1
    if (max < min) {
      throw new UnsafeRegexSyntaxError(`Invalid quantifier range {${String(min)},${String(max)}}`)
    }
    if (
      min > MAX_REGEX_QUANTIFIER_BOUND ||
      (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND)
    ) {
      throw new UnsafeRegexSyntaxError(
        `Quantifier bound exceeds maximum ${String(MAX_REGEX_QUANTIFIER_BOUND)}`,
      )
    }
    return {
      min,
      max,
      isUnbounded: !Number.isFinite(max),
      isVariable: min !== max,
    }
  }

  #readDigits(): string {
    const start = this.#pos
    while (isDigitChar(this.#pattern[this.#pos])) {
      this.#pos += 1
    }
    return this.#pattern.slice(start, this.#pos)
  }

  #createSingleCharAnalysis(domain: CharDomain): ExprAnalysis {
    return {
      isNullable: false,
      hasVariableQuantifier: false,
      hasAnyQuantifier: false,
      isAssertionOnly: false,
      isStartAnchor: false,
      maxExpansion: 1,
      ambiguityFactor: 1,
      firstSet: domain,
      fullSet: cloneDomain(domain),
    }
  }

  #createAssertionAnalysis(isStartAnchor = false): ExprAnalysis {
    return {
      isNullable: true,
      hasVariableQuantifier: false,
      hasAnyQuantifier: false,
      isAssertionOnly: true,
      isStartAnchor,
      maxExpansion: 0,
      ambiguityFactor: 1,
      firstSet: createEmptyDomain(),
      fullSet: createEmptyDomain(),
    }
  }
}

/**
 * Statically validate that a regular expression belongs to a linear-time safe subset.
 *
 * Rejects patterns longer than {@link MAX_REGEX_PATTERN_LENGTH}, nested quantifiers,
 * overlapping alternations under quantifiers, adjacent overlapping unbounded quantifiers,
 * backreferences, lookarounds, and malformed syntax — preventing ReDoS at compile time
 * without relying on impossible synchronous main-thread timeouts.
 *
 * @param pattern - Raw regular expression pattern source.
 * @param flags - Optional safe regex flags (`''` or `'i'`).
 * @returns `{ isSafe: true }` when safe, or `{ isSafe: false, reason }` describing the violation.
 */
export function validateLinearRegex(
  pattern: string,
  flags: SafeRegexFlags = '',
): RegexSafetyResult {
  if (pattern.length === 0) {
    return { isSafe: false, reason: 'Regular expression pattern must not be empty' }
  }
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      isSafe: false,
      reason: `Regular expression length ${String(pattern.length)} exceeds limit ${String(MAX_REGEX_PATTERN_LENGTH)}`,
    }
  }
  if (flags !== '' && flags !== 'i') {
    return {
      isSafe: false,
      reason: `Unsupported regex flags "${String(flags)}"; only "" or "i" allowed`,
    }
  }

  try {
    const analyzer = new LinearRegexAnalyzer(pattern, flags === 'i')
    analyzer.analyze()
    // Final native V8 syntax check guarantees runtime RegExp construction cannot fail.
    new RegExp(pattern, flags)
    return { isSafe: true }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    return { isSafe: false, reason }
  }
}

/**
 * Compile a regular expression after passing compile-time linear-safety validation.
 *
 * @param pattern - Raw regular expression pattern source.
 * @param flags - Optional safe flags (`''` or `'i'`).
 * @returns Compiled native `RegExp` guaranteed to satisfy linear-safety guardrails.
 * @throws {ElysiaError} With code `FILTER_UNSAFE_REGEX` (400) if validation fails.
 */
export function compileSafeRegex(pattern: string, flags: SafeRegexFlags = ''): RegExp {
  const verdict = validateLinearRegex(pattern, flags)
  if (!verdict.isSafe) {
    throw createUnsafeRegexError(pattern, verdict.reason)
  }
  return new RegExp(pattern, flags)
}

function resolveBoundedInputLength(maxInputLength: number | undefined): number {
  if (maxInputLength === undefined) return DEFAULT_MAX_REGEX_INPUT_LENGTH
  if (!Number.isFinite(maxInputLength) || maxInputLength < 1) {
    throw createUnsafeRegexError(
      '',
      `maxInputLength must be a positive finite number, received ${String(maxInputLength)}`,
    )
  }
  return Math.trunc(maxInputLength)
}

/**
 * Execute a pre-validated {@link RegExp} against an input string bounded to `maxInputLength`.
 *
 * @param regex - Pre-validated regular expression produced by {@link compileSafeRegex}.
 * @param input - Candidate field value to test.
 * @param maxInputLength - Maximum evaluated length before truncation (defaults to `4096`).
 * @returns `true` if the bounded input matches `regex`.
 */
export function isSafeRegexMatch(
  regex: RegExp,
  input: string,
  maxInputLength: number = DEFAULT_MAX_REGEX_INPUT_LENGTH,
): boolean {
  const safeLimit = resolveBoundedInputLength(maxInputLength)
  const boundedInput = input.length > safeLimit ? input.slice(0, safeLimit) : input
  return regex.test(boundedInput)
}

function isSegmentMatchAt(text: string, segment: string, offset: number): boolean {
  if (offset < 0 || offset + segment.length > text.length) return false
  for (let i = 0; i < segment.length; i += 1) {
    const patChar = segment[i]
    if (patChar !== GLOB_QUESTION && patChar !== text[offset + i]) {
      return false
    }
  }
  return true
}

function findSegmentIndex(
  text: string,
  segment: string,
  startOffset: number,
  endOffset: number,
  hasQuestionMark: boolean,
): number {
  const maxStart = endOffset - segment.length
  if (maxStart < startOffset) return -1
  if (!hasQuestionMark) {
    const idx = text.indexOf(segment, startOffset)
    return idx >= 0 && idx <= maxStart ? idx : -1
  }
  for (let pos = startOffset; pos <= maxStart; pos += 1) {
    if (isSegmentMatchAt(text, segment, pos)) return pos
  }
  return -1
}

interface CompiledGlobSegment {
  readonly text: string
  readonly hasQuestionMark: boolean
}

function compileGlobSegments(pattern: string): {
  readonly hasLeadingWildcard: boolean
  readonly hasTrailingWildcard: boolean
  readonly segments: readonly CompiledGlobSegment[]
} {
  const hasLeadingWildcard = pattern.startsWith(GLOB_STAR)
  const hasTrailingWildcard = pattern.endsWith(GLOB_STAR)
  const rawParts = pattern.split(GLOB_STAR)
  const segments: CompiledGlobSegment[] = []
  for (const part of rawParts) {
    if (part.length === 0) continue
    segments.push({ text: part, hasQuestionMark: part.includes(GLOB_QUESTION) })
  }
  return { hasLeadingWildcard, hasTrailingWildcard, segments }
}

/**
 * Compile a backtracking-free linear-time `glob` matcher supporting `*` and `?` wildcards.
 *
 * Splits the pattern on `*` at compile time and performs anchored prefix/suffix checks plus
 * greedy earliest-match scanning for middle segments, eliminating exponential backtracking.
 *
 * @param pattern - Non-empty glob pattern (length `<= 256`).
 * @param options - Case sensitivity and input truncation length overrides.
 * @returns Reusable pure predicate returning `true` when input matches `pattern`.
 * @throws {ElysiaError} With code `FILTER_UNSAFE_REGEX` (400) when pattern is empty or oversized.
 */
export function compileGlobMatcher(
  pattern: string,
  options?: CompileGlobOptions,
): (input: string) => boolean {
  if (pattern.length === 0 || pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw createUnsafeRegexError(
      pattern,
      `Glob pattern length must be between 1 and ${String(MAX_GLOB_PATTERN_LENGTH)}`,
    )
  }

  const isIgnoreCase = options?.isIgnoreCase ?? false
  const maxInputLength = resolveBoundedInputLength(options?.maxInputLength)
  const normalizedPattern = isIgnoreCase ? pattern.toLowerCase() : pattern

  if (!normalizedPattern.includes(GLOB_STAR)) {
    return (input) => {
      const candidate = prepareGlobInput(input, maxInputLength, isIgnoreCase)
      return (
        candidate.length === normalizedPattern.length &&
        isSegmentMatchAt(candidate, normalizedPattern, 0)
      )
    }
  }

  const compiled = compileGlobSegments(normalizedPattern)
  if (compiled.segments.length === 0) {
    return () => true
  }

  return (input) => {
    const candidate = prepareGlobInput(input, maxInputLength, isIgnoreCase)
    return isCompiledGlobMatch(candidate, compiled)
  }
}

function prepareGlobInput(input: string, maxInputLength: number, isIgnoreCase: boolean): string {
  const bounded = input.length > maxInputLength ? input.slice(0, maxInputLength) : input
  return isIgnoreCase ? bounded.toLowerCase() : bounded
}

function isCompiledGlobMatch(
  candidate: string,
  compiled: {
    readonly hasLeadingWildcard: boolean
    readonly hasTrailingWildcard: boolean
    readonly segments: readonly CompiledGlobSegment[]
  },
): boolean {
  let cursor = 0
  let limit = candidate.length
  let middleStart = 0
  let middleEnd = compiled.segments.length

  if (!compiled.hasLeadingWildcard) {
    const first = compiled.segments[0]
    if (!first || !isSegmentMatchAt(candidate, first.text, 0)) return false
    cursor = first.text.length
    middleStart = 1
  }

  if (!compiled.hasTrailingWildcard && middleEnd > middleStart) {
    const last = compiled.segments[middleEnd - 1]
    if (!last) return false
    const suffixStart = limit - last.text.length
    if (suffixStart < cursor || !isSegmentMatchAt(candidate, last.text, suffixStart)) return false
    limit = suffixStart
    middleEnd -= 1
  }

  for (const segment of compiled.segments.slice(middleStart, middleEnd)) {
    const foundAt = findSegmentIndex(
      candidate,
      segment.text,
      cursor,
      limit,
      segment.hasQuestionMark,
    )
    if (foundAt < 0) return false
    cursor = foundAt + segment.text.length
  }

  return true
}

/**
 * Evaluate a single `glob` pattern match directly without retaining a compiled closure.
 *
 * @param pattern - Glob pattern supporting `*` and `?`.
 * @param input - Candidate string to test.
 * @param options - Case sensitivity and input truncation length overrides.
 * @returns `true` if `input` matches `pattern`.
 */
export function isLinearGlobMatch(
  pattern: string,
  input: string,
  options?: CompileGlobOptions,
): boolean {
  return compileGlobMatcher(pattern, options)(input)
}
