import {
  type FilterEvalInput,
  type FilterExplainNode,
  FilterField,
  type FilterNode,
  FilterScene,
} from './filter-model.ts'

const PLATFORM_WEBUI = 'webui'
const PLATFORM_BILILIVE = 'bililive'
const MAX_LOCAL_REGEX_INPUT_LENGTH = 4096
const MAX_LOCAL_REGEX_PATTERN_LENGTH = 256
const MAX_LOCAL_REGEX_QUANTIFIER_BOUND = 1000
const MAX_LOCAL_REGEX_GROUP_DEPTH = 16
const MAX_LOCAL_REGEX_AMBIGUITY_FACTOR = 16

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

/** Result of pure browser-side linear-time ReDoS safety pre-checking for a `regex` pattern. */
export type LocalRegexSafetyResult =
  | { readonly isSafe: true }
  | { readonly isSafe: false; readonly reason: string }

interface CharDomain {
  readonly ascii: [number, number, number, number]
  hasNonAscii: boolean
}

interface RegexExprAnalysis {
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

interface RegexQuantifierSpec {
  readonly min: number
  readonly max: number
  readonly isUnbounded: boolean
  readonly isVariable: boolean
}

class LocalUnsafeRegexError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalUnsafeRegexError'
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
    throw new LocalUnsafeRegexError('Invalid character range in regex character class')
  }
  const clampedAsciiEnd = Math.min(endCode, ASCII_CODE_LIMIT - 1)
  for (let code = startCode; code <= clampedAsciiEnd; code += 1) {
    addCodeToDomain(domain, code, isIgnoreCase)
  }
  if (endCode >= ASCII_CODE_LIMIT) domain.hasNonAscii = true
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
  for (const code of whitespaceCodes) addCodeToDomain(domain, code, false)
  domain.hasNonAscii = true
  return shorthand === 'S' ? invertDomain(domain) : domain
}

function isDigitChar(char: string | undefined): boolean {
  if (char === undefined) return false
  const code = char.charCodeAt(0)
  return code >= DIGIT_ZERO_CODE && code <= DIGIT_NINE_CODE
}

function hasOverlappingBranches(branches: readonly RegexExprAnalysis[]): boolean {
  for (const [leftIndex, left] of branches.entries()) {
    for (const right of branches.slice(leftIndex + 1)) {
      if (hasDomainOverlap(left.firstSet, right.firstSet)) return true
    }
  }
  return false
}

function computeCombinedAmbiguity(
  branches: readonly RegexExprAnalysis[],
  isNullable: boolean,
): number {
  const isAmbiguous = branches.length > 1 && (isNullable || hasOverlappingBranches(branches))
  if (!isAmbiguous) {
    let maxFactor = 1
    for (const branch of branches) {
      if (branch.ambiguityFactor > maxFactor) maxFactor = branch.ambiguityFactor
    }
    return maxFactor
  }
  let totalFactor = 0
  for (const branch of branches) {
    totalFactor += branch.ambiguityFactor
    if (totalFactor > MAX_LOCAL_REGEX_AMBIGUITY_FACTOR) {
      throw new LocalUnsafeRegexError(
        `Alternation ambiguity factor exceeds maximum ${String(MAX_LOCAL_REGEX_AMBIGUITY_FACTOR)}`,
      )
    }
  }
  return Math.max(totalFactor, branches.length)
}

class LocalLinearRegexAnalyzer {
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
      throw new LocalUnsafeRegexError(
        `Unexpected token "${this.#pattern[this.#pos]}" at offset ${String(this.#pos)}`,
      )
    }
  }

  #parseDisjunction(): {
    readonly analysis: RegexExprAnalysis
    readonly branches: readonly RegexExprAnalysis[]
  } {
    const branches: RegexExprAnalysis[] = [this.#parseSequence()]
    while (this.#pattern[this.#pos] === '|') {
      this.#pos += 1
      branches.push(this.#parseSequence())
    }
    return { analysis: this.#combineBranches(branches), branches }
  }

  #combineBranches(branches: readonly RegexExprAnalysis[]): RegexExprAnalysis {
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

    const ambiguityFactor = computeCombinedAmbiguity(branches, isNullable)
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

  #parseSequence(): RegexExprAnalysis {
    const items: RegexExprAnalysis[] = []
    while (this.#pos < this.#pattern.length) {
      const ch = this.#pattern[this.#pos]
      if (ch === '|' || ch === ')') break
      items.push(this.#parseTerm())
    }
    this.#assertNoOverlappingSequentialQuantifiers(items)
    return this.#combineSequence(items)
  }

  #assertNoOverlappingSequentialQuantifiers(items: readonly RegexExprAnalysis[]): void {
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
          // Mirror backend `regex-guard.ts`: permit a single top-level start-anchored `A+ S B+`
          // chain when fixed separator `S` is strictly disjoint from non-nullable `B` (e.g. email).
          const isLinearDisjointSeparatorPair =
            isTopLevelStartAnchored &&
            !hasUsedSeparatorBypass &&
            !item.isNullable &&
            interveningFixedSeparator !== null &&
            !hasDomainOverlap(interveningFixedSeparator, item.fullSet)
          if (!isLinearDisjointSeparatorPair) {
            throw new LocalUnsafeRegexError(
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

  #combineSequence(items: readonly RegexExprAnalysis[]): RegexExprAnalysis {
    if (items.length === 0) return this.#createAssertionAnalysis()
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
      maxExpansion = Math.min(
        MAX_LOCAL_REGEX_QUANTIFIER_BOUND + 1,
        maxExpansion + item.maxExpansion,
      )
      ambiguityFactor *= item.ambiguityFactor
      if (ambiguityFactor > MAX_LOCAL_REGEX_AMBIGUITY_FACTOR) {
        throw new LocalUnsafeRegexError(
          `Chained alternation ambiguity factor exceeds maximum ${String(MAX_LOCAL_REGEX_AMBIGUITY_FACTOR)}`,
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

  #parseTerm(): RegexExprAnalysis {
    const { atom, branches } = this.#parseAtom()
    const quantifier = this.#tryParseQuantifier()
    if (quantifier === null) return atom
    return this.#applyQuantifier(atom, branches, quantifier)
  }

  #applyQuantifier(
    atom: RegexExprAnalysis,
    branches: readonly RegexExprAnalysis[] | null,
    quantifier: RegexQuantifierSpec,
  ): RegexExprAnalysis {
    if (atom.isAssertionOnly) {
      throw new LocalUnsafeRegexError('Quantifier applied to zero-width assertion')
    }
    const isRepeating = quantifier.isUnbounded || quantifier.max > 1
    if (isRepeating) this.#assertSafeRepeatingBody(atom, branches)

    const effectiveMax = quantifier.isUnbounded
      ? atom.maxExpansion
      : atom.maxExpansion * quantifier.max
    if (!quantifier.isUnbounded && effectiveMax > MAX_LOCAL_REGEX_QUANTIFIER_BOUND) {
      throw new LocalUnsafeRegexError(
        `Bounded quantifier expansion ${String(effectiveMax)} exceeds limit ${String(MAX_LOCAL_REGEX_QUANTIFIER_BOUND)}`,
      )
    }
    return {
      isNullable: atom.isNullable || quantifier.min === 0,
      hasVariableQuantifier: atom.hasVariableQuantifier || quantifier.isVariable,
      hasAnyQuantifier: true,
      isAssertionOnly: false,
      isStartAnchor: false,
      maxExpansion: Math.min(MAX_LOCAL_REGEX_QUANTIFIER_BOUND + 1, effectiveMax),
      ambiguityFactor: atom.ambiguityFactor,
      firstSet: atom.firstSet,
      fullSet: atom.fullSet,
    }
  }

  #assertSafeRepeatingBody(
    atom: RegexExprAnalysis,
    branches: readonly RegexExprAnalysis[] | null,
  ): void {
    if (atom.isNullable) {
      throw new LocalUnsafeRegexError(
        'Quantifier over nullable sub-expression can cause catastrophic backtracking',
      )
    }
    if (atom.hasAnyQuantifier) {
      throw new LocalUnsafeRegexError('Nested quantifier detected inside repetition (ReDoS risk)')
    }
    if (
      atom.ambiguityFactor > 1 ||
      (branches !== null && branches.length > 1 && hasOverlappingBranches(branches))
    ) {
      throw new LocalUnsafeRegexError(
        'Overlapping alternation inside repetition can cause exponential backtracking',
      )
    }
  }

  #parseAtom(): {
    readonly atom: RegexExprAnalysis
    readonly branches: readonly RegexExprAnalysis[] | null
  } {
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
      throw new LocalUnsafeRegexError(`Nothing to repeat at offset ${String(this.#pos)}`)
    }
    this.#pos += 1
    const domain = createEmptyDomain()
    if (ch !== undefined) addCodeToDomain(domain, ch.charCodeAt(0), this.#isIgnoreCase)
    return { atom: this.#createSingleCharAnalysis(domain), branches: null }
  }

  #parseGroup(): {
    readonly atom: RegexExprAnalysis
    readonly branches: readonly RegexExprAnalysis[]
  } {
    this.#pos += 1
    this.#groupDepth += 1
    if (this.#groupDepth > MAX_LOCAL_REGEX_GROUP_DEPTH) {
      throw new LocalUnsafeRegexError(
        `Group nesting depth exceeds limit ${String(MAX_LOCAL_REGEX_GROUP_DEPTH)}`,
      )
    }
    this.#consumeGroupHeader()
    const result = this.#parseDisjunction()
    if (this.#pattern[this.#pos] !== ')') {
      throw new LocalUnsafeRegexError('Unclosed group in regular expression')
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
      throw new LocalUnsafeRegexError('Lookahead assertions are forbidden in linear regex mode')
    }
    if (next === '<') {
      const third = this.#pattern[this.#pos + 2]
      if (third === '=' || third === '!') {
        throw new LocalUnsafeRegexError('Lookbehind assertions are forbidden in linear regex mode')
      }
      const closeIdx = this.#pattern.indexOf('>', this.#pos + 2)
      if (closeIdx < 0) throw new LocalUnsafeRegexError('Unterminated named capture group')
      this.#pos = closeIdx + 1
      return
    }
    throw new LocalUnsafeRegexError(`Unsupported group construct "(?${next ?? ''}"`)
  }

  #parseEscapeAtom(): RegexExprAnalysis {
    this.#pos += 1
    const escaped = this.#pattern[this.#pos]
    if (escaped === undefined) {
      throw new LocalUnsafeRegexError('Trailing backslash in regular expression')
    }
    if (escaped >= '1' && escaped <= '9') {
      throw new LocalUnsafeRegexError(
        `Backreference "\\${escaped}" is forbidden in linear regex mode`,
      )
    }
    if (escaped === 'k') {
      throw new LocalUnsafeRegexError('Named backreference "\\k" is forbidden in linear regex mode')
    }
    if (escaped === 'b' || escaped === 'B') {
      this.#pos += 1
      return this.#createAssertionAnalysis()
    }
    if ('dDwWsS'.includes(escaped)) {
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
      throw new LocalUnsafeRegexError(`Invalid hex escape "\\x${slice}"`)
    }
    this.#pos += digitCount
    return Number.parseInt(slice, HEX_RADIX)
  }

  #parseUnicodeEscape(): number {
    if (this.#pattern[this.#pos] === '{') {
      const closeIdx = this.#pattern.indexOf('}', this.#pos + 1)
      if (closeIdx < 0) throw new LocalUnsafeRegexError('Unterminated unicode escape')
      const hex = this.#pattern.slice(this.#pos + 1, closeIdx)
      if (!HEX_DIGITS_PATTERN.test(hex)) {
        throw new LocalUnsafeRegexError(`Invalid unicode escape "\\u{${hex}}"`)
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
      if (ch === ']') {
        this.#pos += 1
        return isNegated ? invertDomain(domain) : domain
      }
      this.#consumeCharClassEntry(domain)
    }
    throw new LocalUnsafeRegexError('Unclosed character class in regular expression')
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
        throw new LocalUnsafeRegexError('Cannot use shorthand class as range endpoint')
      }
      addRangeToDomain(domain, startItem.code, endItem.code, this.#isIgnoreCase)
      return
    }
    addCodeToDomain(domain, startItem.code, this.#isIgnoreCase)
  }

  #readCharClassUnit(): { readonly code: number; readonly shorthand: CharDomain | null } {
    const ch = this.#pattern[this.#pos]
    if (ch === undefined) {
      throw new LocalUnsafeRegexError('Unclosed character class in regular expression')
    }
    if (ch !== '\\') {
      this.#pos += 1
      return { code: ch.charCodeAt(0), shorthand: null }
    }
    this.#pos += 1
    const escaped = this.#pattern[this.#pos]
    if (escaped === undefined) {
      throw new LocalUnsafeRegexError('Trailing backslash inside character class')
    }
    if ('dDwWsS'.includes(escaped)) {
      this.#pos += 1
      return { code: -1, shorthand: createShorthandDomain(escaped) }
    }
    return { code: this.#consumeEscapedCharCode(escaped), shorthand: null }
  }

  #tryParseQuantifier(): RegexQuantifierSpec | null {
    const ch = this.#pattern[this.#pos]
    let spec: RegexQuantifierSpec | null = null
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
    if (this.#pattern[this.#pos] === '?') this.#pos += 1
    return spec
  }

  #parseBraceQuantifier(): RegexQuantifierSpec {
    const startPos = this.#pos
    this.#pos += 1
    const minDigits = this.#readDigits()
    if (minDigits.length === 0) {
      throw new LocalUnsafeRegexError(`Malformed brace quantifier at offset ${String(startPos)}`)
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
      throw new LocalUnsafeRegexError(`Unclosed brace quantifier at offset ${String(startPos)}`)
    }
    this.#pos += 1
    if (max < min) {
      throw new LocalUnsafeRegexError(`Invalid quantifier range {${String(min)},${String(max)}}`)
    }
    if (
      min > MAX_LOCAL_REGEX_QUANTIFIER_BOUND ||
      (Number.isFinite(max) && max > MAX_LOCAL_REGEX_QUANTIFIER_BOUND)
    ) {
      throw new LocalUnsafeRegexError(
        `Quantifier bound exceeds maximum ${String(MAX_LOCAL_REGEX_QUANTIFIER_BOUND)}`,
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
    while (isDigitChar(this.#pattern[this.#pos])) this.#pos += 1
    return this.#pattern.slice(start, this.#pos)
  }

  #createSingleCharAnalysis(domain: CharDomain): RegexExprAnalysis {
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

  #createAssertionAnalysis(isStartAnchor = false): RegexExprAnalysis {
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
 * Pure browser-side linear-time safety pre-check blocking catastrophic backtracking patterns
 * (nested quantifiers, overlapping alternations, backreferences, lookarounds, and >256-char patterns)
 * strictly before `new RegExp()` is ever constructed.
 *
 * @param pattern - Candidate regular expression source string.
 * @param flags - Optional regex flags (only `''` or `'i'` are permitted).
 * @returns Safety verdict with diagnostic rejection reason when unsafe.
 */
export function validateLocalRegexSafety(pattern: string, flags = ''): LocalRegexSafetyResult {
  if (pattern.length === 0 || pattern.length > MAX_LOCAL_REGEX_PATTERN_LENGTH) {
    return {
      isSafe: false,
      reason: `Regex pattern length must be between 1 and ${String(MAX_LOCAL_REGEX_PATTERN_LENGTH)}`,
    }
  }
  if (flags !== '' && flags !== 'i') {
    return {
      isSafe: false,
      reason: `Unsupported regex flags "${flags}" (only "" or "i" permitted)`,
    }
  }
  try {
    new LocalLinearRegexAnalyzer(pattern, flags === 'i').analyze()
    return { isSafe: true }
  } catch (error: unknown) {
    return {
      isSafe: false,
      reason: error instanceof Error ? error.message : 'Unsafe regular expression',
    }
  }
}

function deriveLocalFilterScene(evalInput: FilterEvalInput): string {
  if (typeof evalInput.scene === 'string' && evalInput.scene.length > 0) return evalInput.scene
  if (evalInput.platform === PLATFORM_WEBUI) return FilterScene.WEBUI
  if (evalInput.platform === PLATFORM_BILILIVE) return FilterScene.LIVE
  if (evalInput.isDirect === true) return FilterScene.DIRECT
  if (typeof evalInput.threadId === 'string' && evalInput.threadId.length > 0) {
    return FilterScene.THREAD
  }
  if (
    typeof evalInput.guildId === 'string' &&
    evalInput.guildId.length > 0 &&
    typeof evalInput.channelId === 'string' &&
    evalInput.channelId.length > 0 &&
    evalInput.guildId !== evalInput.channelId
  ) {
    return FilterScene.CHANNEL
  }
  return FilterScene.GROUP
}

function readEvalField(evalInput: FilterEvalInput, field: FilterField): unknown {
  if (field === FilterField.SCENE) return deriveLocalFilterScene(evalInput)
  if (field === FilterField.USER_LEVEL) return evalInput.principal?.level
  if (field === FilterField.USER_LEVEL_ID) return evalInput.principal?.levelId
  return evalInput[field]
}

function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined
}

function isGlobMatchedLinear(text: string, pattern: string): boolean {
  let textIdx = 0
  let patternIdx = 0
  let starIdx = -1
  let matchIdx = 0

  while (textIdx < text.length) {
    const patternChar = pattern[patternIdx]
    if (patternChar === '?' || patternChar === text[textIdx]) {
      textIdx += 1
      patternIdx += 1
      continue
    }
    if (patternChar === '*') {
      starIdx = patternIdx
      matchIdx = textIdx
      patternIdx += 1
      continue
    }
    if (starIdx === -1) return false
    patternIdx = starIdx + 1
    matchIdx += 1
    textIdx = matchIdx
  }

  while (pattern[patternIdx] === '*') {
    patternIdx += 1
  }
  return patternIdx === pattern.length
}

function buildShortCircuitedNode(node: FilterNode, parentOp: 'and' | 'or'): FilterExplainNode {
  const reason =
    parentOp === 'and' ? '已被前序未命中分支短路跳过 (AND)' : '已被前序命中分支短路跳过 (OR)'
  return 'field' in node
    ? { op: node.op, field: node.field, matched: false, isShortCircuited: true, reason }
    : { op: node.op, matched: false, isShortCircuited: true, reason }
}

function explainLogicalGroup(
  op: 'and' | 'or',
  children: readonly FilterNode[],
  evalInput: FilterEvalInput,
): FilterExplainNode {
  const explainedChildren: FilterExplainNode[] = []
  let isShortCircuited = false
  let isGroupMatched = op === 'and'

  for (const child of children) {
    if (isShortCircuited) {
      explainedChildren.push(buildShortCircuitedNode(child, op))
      continue
    }
    const childExplain = explainFilterAstLocal(child, evalInput)
    explainedChildren.push(childExplain)
    if (op === 'and' && !childExplain.matched) {
      isGroupMatched = false
      isShortCircuited = true
    } else if (op === 'or' && childExplain.matched) {
      isGroupMatched = true
      isShortCircuited = true
    }
  }

  return {
    op,
    matched: isGroupMatched,
    reason:
      op === 'and'
        ? isGroupMatched
          ? '全部子条件均已命中'
          : '存在未命中的子条件'
        : isGroupMatched
          ? '至少一个子条件命中'
          : '所有子条件均未命中',
    children: explainedChildren,
  }
}

function explainMissingField(
  op: FilterNode['op'],
  field: FilterField,
  expected: unknown,
): FilterExplainNode {
  return {
    op,
    field,
    matched: false,
    actualValue: undefined,
    expected,
    reason: `缺失字段 ${field}，严格返回 false（零私聊穿透）`,
  }
}

function explainRegexLeaf(
  node: Extract<FilterNode, { op: 'regex' }>,
  actualValue: unknown,
): FilterExplainNode {
  const safety = validateLocalRegexSafety(node.pattern, node.flags ?? '')
  if (!safety.isSafe) {
    return {
      op: 'regex',
      field: node.field,
      matched: false,
      actualValue,
      expected: node.pattern,
      reason: `FILTER_UNSAFE_REGEX: 拒绝不安全正则模式 (${safety.reason})`,
    }
  }
  if (isNullish(actualValue)) return explainMissingField('regex', node.field, node.pattern)
  if (typeof actualValue !== 'string') {
    return {
      op: 'regex',
      field: node.field,
      matched: false,
      actualValue,
      expected: node.pattern,
      reason: `字段 ${node.field} 类型非字符串`,
    }
  }
  const clipped = actualValue.slice(0, MAX_LOCAL_REGEX_INPUT_LENGTH)
  try {
    const isMatched = new RegExp(node.pattern, node.flags ?? '').test(clipped)
    return {
      op: 'regex',
      field: node.field,
      matched: isMatched,
      actualValue,
      expected: node.pattern,
      reason: isMatched ? `字段 ${node.field} 匹配成功` : `字段 ${node.field} 未匹配期望模式`,
    }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'Invalid regular expression'
    return {
      op: 'regex',
      field: node.field,
      matched: false,
      actualValue,
      expected: node.pattern,
      reason: `FILTER_SYNTAX_ERROR: 正则语法无效 (${detail})`,
    }
  }
}

function isNonRegexStringMatched(
  node: Extract<FilterNode, { op: 'starts_with' | 'contains' | 'glob' }>,
  text: string,
): boolean {
  const rawExpected = node.op === 'glob' ? node.pattern : node.value
  const left = node.ignoreCase ? text.toLowerCase() : text
  const right = node.ignoreCase ? rawExpected.toLowerCase() : rawExpected
  if (node.op === 'starts_with') return left.startsWith(right)
  if (node.op === 'contains') return left.includes(right)
  return isGlobMatchedLinear(left, right)
}

function explainStringMatchLeaf(
  node: Extract<FilterNode, { op: 'starts_with' | 'contains' | 'glob' | 'regex' }>,
  actualValue: unknown,
): FilterExplainNode {
  if (node.op === 'regex') return explainRegexLeaf(node, actualValue)
  const expected = node.op === 'glob' ? node.pattern : node.value
  if (isNullish(actualValue)) return explainMissingField(node.op, node.field, expected)
  if (typeof actualValue !== 'string') {
    return {
      op: node.op,
      field: node.field,
      matched: false,
      actualValue,
      expected,
      reason: `字段 ${node.field} 类型非字符串`,
    }
  }
  const clipped = actualValue.slice(0, MAX_LOCAL_REGEX_INPUT_LENGTH)
  const isMatched = isNonRegexStringMatched(node, clipped)
  return {
    op: node.op,
    field: node.field,
    matched: isMatched,
    actualValue,
    expected,
    reason: isMatched ? `字段 ${node.field} 匹配成功` : `字段 ${node.field} 未匹配期望模式`,
  }
}

function explainLeafNode(
  node: Exclude<FilterNode, { op: 'and' | 'or' | 'not' }>,
  evalInput: FilterEvalInput,
): FilterExplainNode {
  const actualValue = readEvalField(evalInput, node.field)
  if (node.op === 'is_null' || node.op === 'not_null') {
    const isMissing = isNullish(actualValue)
    const isMatched = node.op === 'is_null' ? isMissing : !isMissing
    return {
      op: node.op,
      field: node.field,
      matched: isMatched,
      actualValue,
      reason: isMissing ? `字段 ${node.field} 缺失` : `字段 ${node.field} 存在`,
    }
  }
  if (
    node.op === 'starts_with' ||
    node.op === 'contains' ||
    node.op === 'glob' ||
    node.op === 'regex'
  ) {
    return explainStringMatchLeaf(node, actualValue)
  }
  if (node.op === 'in' || node.op === 'nin') {
    if (isNullish(actualValue)) return explainMissingField(node.op, node.field, node.values)
    const isMember = node.values.includes(actualValue as string | number)
    const isMatched = node.op === 'in' ? isMember : !isMember
    return {
      op: node.op,
      field: node.field,
      matched: isMatched,
      actualValue,
      expected: node.values,
      reason: isMatched
        ? `集合判定命中 (${String(actualValue)})`
        : `值 ${String(actualValue)} 未通过集合判定`,
    }
  }
  if (isNullish(actualValue)) return explainMissingField(node.op, node.field, node.value)
  return explainScalarComparison(node, actualValue)
}

function isScalarPredicateMatched(
  node: Extract<FilterNode, { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' }>,
  actualValue: unknown,
): boolean {
  if (node.op === 'eq') return actualValue === node.value
  if (node.op === 'neq') return actualValue !== node.value
  if (typeof actualValue !== 'number') return false
  if (node.op === 'gt') return actualValue > node.value
  if (node.op === 'gte') return actualValue >= node.value
  if (node.op === 'lt') return actualValue < node.value
  return actualValue <= node.value
}

function explainScalarComparison(
  node: Extract<FilterNode, { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' }>,
  actualValue: unknown,
): FilterExplainNode {
  const isMatched = isScalarPredicateMatched(node, actualValue)
  return {
    op: node.op,
    field: node.field,
    matched: isMatched,
    actualValue,
    expected: node.value,
    reason: isMatched
      ? `${node.field} (${String(actualValue)}) 满足 ${node.op} ${String(node.value)}`
      : `${node.field} (${String(actualValue)}) 不满足 ${node.op} ${String(node.value)}`,
  }
}

/**
 * Pure browser-side Filter AST explain evaluator mirroring `424-filter-engine` strict null
 * semantics, linear-time ReDoS regex guard, and short-circuit tracing for offline or
 * 503/network fallback Dry-Run previews.
 *
 * @param ast - Validated Filter AST node.
 * @param evalInput - Simulated session/message context.
 * @returns Per-node explain tree with green/red/short-circuited annotations.
 */
export function explainFilterAstLocal(
  ast: FilterNode,
  evalInput: FilterEvalInput,
): FilterExplainNode {
  if (ast.op === 'and' || ast.op === 'or') {
    return explainLogicalGroup(ast.op, ast.children, evalInput)
  }
  if (ast.op === 'not') {
    const childExplain = explainFilterAstLocal(ast.child, evalInput)
    const isMatched = !childExplain.matched
    return {
      op: 'not',
      matched: isMatched,
      reason: isMatched ? '取反命中（子条件未命中）' : '取反未命中（子条件已命中）',
      children: [childExplain],
    }
  }
  return explainLeafNode(ast, evalInput)
}
