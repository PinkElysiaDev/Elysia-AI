/**
 * Arbitrary-precision decimal and rational arithmetic for RFC 8259 JSON number lexemes.
 * Mirrors Go's `exactNumber`, `isJSONInteger`, and `normalizeStreamNumber` semantics
 * without coercing numbers through IEEE-754 float64.
 */

import { CODE_ZERO } from './json-chars.ts'

/** Maximum allowed input length and absolute decimal exponent magnitude for exact math. */
export const MAX_NUMERIC_CONVERSION_DIGITS = 4096

const INT64_VALUE_BITS = 63n

/** Minimum signed 64-bit two's-complement integer (`-2^63`). */
export const INT64_MIN = -(1n << INT64_VALUE_BITS)

/** Maximum signed 64-bit two's-complement integer (`2^63 - 1`). */
export const INT64_MAX = (1n << INT64_VALUE_BITS) - 1n

const MAX_INT64_TEXT_LENGTH = String(INT64_MIN).length
const MAX_EXPONENT_DIGITS = String(MAX_NUMERIC_CONVERSION_DIGITS).length

const RFC8259_NUMBER_PATTERN = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/
const CANONICAL_INT_PATTERN = /^-?(?:0|[1-9][0-9]*)$/
const LEADING_ZEROS_PATTERN = /^0+/

const DECIMAL_RADIX = 10
const BIGINT_ONE = 1n
const BIGINT_TWO = 2n
const BIGINT_FIVE = 5n
const BIGINT_TEN = 10n
const MINUS_SIGN = '-'
const PLUS_SIGN = '+'
const DECIMAL_POINT = '.'
const ZERO_CHAR = '0'
const LOWER_EXPONENT_CHAR = 'e'
const UPPER_EXPONENT_CHAR = 'E'

/** Canonical reduced non-negative rational paired with an explicit sign. */
export interface ExactRational {
  readonly sign: -1 | 0 | 1
  readonly numerator: bigint
  readonly denominator: bigint
}

/** Canonical scientific decimal representation with zero power-of-ten expansion. */
export interface NormalizedDecimal {
  readonly coefficient: string
  readonly exponent: string
}

const ZERO_RATIONAL: ExactRational = Object.freeze({ sign: 0, numerator: 0n, denominator: 1n })
const ZERO_DECIMAL: NormalizedDecimal = Object.freeze({
  coefficient: ZERO_CHAR,
  exponent: ZERO_CHAR,
})

/**
 * Parse a strict RFC 8259 JSON number lexeme into a reduced {@link ExactRational}.
 * Returns `null` for invalid syntax or when input length or exponent exceeds
 * {@link MAX_NUMERIC_CONVERSION_DIGITS}.
 */
export function parseExactRational(rawNumberText: string): ExactRational | null {
  if (rawNumberText.length === 0 || rawNumberText.length > MAX_NUMERIC_CONVERSION_DIGITS) {
    return null
  }
  const match = RFC8259_NUMBER_PATTERN.exec(rawNumberText)
  if (match === null) {
    return null
  }

  const [, signToken, integerPart, fractionPart = '', exponentPart] = match
  if (integerPart === undefined) {
    return null
  }

  let exponent = 0
  if (exponentPart !== undefined) {
    const parsedExponent = parseBoundedExponent(exponentPart)
    if (parsedExponent === null) {
      return null
    }
    exponent = parsedExponent
  }

  const significantDigits = `${integerPart}${fractionPart}`.replace(LEADING_ZEROS_PATTERN, '')
  if (significantDigits.length === 0) {
    return ZERO_RATIONAL
  }

  return reduceDecimalRational(
    signToken === MINUS_SIGN,
    significantDigits,
    exponent - fractionPart.length,
  )
}

/**
 * Report whether `rawNumberText` represents an exact mathematical integer
 * (including decimal/exponent forms such as `1.0`, `1e2`, `-0.0`, and integers
 * exceeding 64 bits), within {@link MAX_NUMERIC_CONVERSION_DIGITS}.
 */
export function isIntegralJsonNumber(rawNumberText: string): boolean {
  const rational = parseExactRational(rawNumberText)
  return rational !== null && rational.denominator === BIGINT_ONE
}

/**
 * Report whether `rawNumberText` is a canonical integer JSON lexeme
 * (`-?(0|[1-9][0-9]*)`) that fits losslessly within signed 64-bit range
 * `[-2^63, 2^63 - 1]`. Matches Go's `is_integer` semantics (no `1.0` or `1e2`).
 */
export function isLosslessInt64JsonNumber(rawNumberText: string): boolean {
  if (rawNumberText.length > MAX_INT64_TEXT_LENGTH || !CANONICAL_INT_PATTERN.test(rawNumberText)) {
    return false
  }
  const value = BigInt(rawNumberText)
  return value >= INT64_MIN && value <= INT64_MAX
}

/**
 * Compare two strict RFC 8259 JSON number lexemes exactly without float64 coercion.
 * Returns `-1`, `0`, `1`, or `null` if either input is invalid or exceeds DoS bounds.
 */
export function compareExactNumbers(leftRaw: string, rightRaw: string): -1 | 0 | 1 | null {
  const left = parseExactRational(leftRaw)
  const right = parseExactRational(rightRaw)
  if (left === null || right === null) {
    return null
  }
  if (left.sign !== right.sign) {
    return left.sign < right.sign ? -1 : 1
  }
  if (left.sign === 0) {
    return 0
  }
  const leftScaled = left.numerator * right.denominator
  const rightScaled = right.numerator * left.denominator
  if (leftScaled === rightScaled) {
    return 0
  }
  const isLeftSmaller = leftScaled < rightScaled
  if (left.sign > 0) {
    return isLeftSmaller ? -1 : 1
  }
  return isLeftSmaller ? 1 : -1
}

/**
 * Normalize a valid RFC 8259 JSON number lexeme into `{ coefficient, exponent }`
 * without expanding powers of ten. Cost is strictly proportional to input length,
 * even for exponents exceeding machine integer range.
 */
export function normalizeStreamNumber(rawNumberText: string): NormalizedDecimal {
  let mantissa = rawNumberText
  const isNegative = mantissa.startsWith(MINUS_SIGN)
  if (isNegative) {
    mantissa = mantissa.slice(1)
  }

  let exponent = ZERO_CHAR
  const exponentIndex = findExponentSeparator(mantissa)
  if (exponentIndex >= 0) {
    exponent = mantissa.slice(exponentIndex + 1)
    mantissa = mantissa.slice(0, exponentIndex)
  }

  const dotIndex = mantissa.indexOf(DECIMAL_POINT)
  const fractionDigits = dotIndex >= 0 ? mantissa.length - dotIndex - 1 : 0

  let firstNonZero = -1
  let lastNonZero = -1
  for (let index = 0; index < mantissa.length; index += 1) {
    const character = mantissa.charAt(index)
    if (character !== ZERO_CHAR && character !== DECIMAL_POINT) {
      if (firstNonZero < 0) {
        firstNonZero = index
      }
      lastNonZero = index
    }
  }
  if (firstNonZero < 0) {
    return ZERO_DECIMAL
  }

  let trailingZeros = mantissa.length - lastNonZero - 1
  if (mantissa.indexOf(DECIMAL_POINT, lastNonZero + 1) >= 0) {
    trailingZeros -= 1
  }
  const rawCoefficient = mantissa.slice(firstNonZero, lastNonZero + 1).replace(DECIMAL_POINT, '')
  const coefficient = isNegative ? `${MINUS_SIGN}${rawCoefficient}` : rawCoefficient
  return {
    coefficient,
    exponent: shiftDecimalExponent(exponent, trailingZeros - fractionDigits),
  }
}

function reduceDecimalRational(
  isNegative: boolean,
  significantDigits: string,
  effectiveExponent: number,
): ExactRational {
  let numerator = BigInt(significantDigits)
  let denominator = BIGINT_ONE

  if (effectiveExponent >= 0) {
    numerator *= BIGINT_TEN ** BigInt(effectiveExponent)
  } else {
    let remainingTwos = -effectiveExponent
    let remainingFives = -effectiveExponent
    // Decimal denominators are always 10^k = 2^k * 5^k, so factoring out 2 and 5
    // reduces the fraction to lowest terms in O(k) steps without general GCD.
    while (remainingTwos > 0 && (numerator & BIGINT_ONE) === 0n) {
      numerator >>= BIGINT_ONE
      remainingTwos -= 1
    }
    while (remainingFives > 0 && numerator % BIGINT_FIVE === 0n) {
      numerator /= BIGINT_FIVE
      remainingFives -= 1
    }
    if (remainingTwos > 0 || remainingFives > 0) {
      denominator = BIGINT_TWO ** BigInt(remainingTwos) * BIGINT_FIVE ** BigInt(remainingFives)
    }
  }

  return {
    sign: isNegative ? -1 : 1,
    numerator,
    denominator,
  }
}

function parseSignedDecimalDigits(signedText: string): { isNegative: boolean; digits: string } {
  const isNegative = signedText.startsWith(MINUS_SIGN)
  const unsignedText =
    isNegative || signedText.startsWith(PLUS_SIGN) ? signedText.slice(1) : signedText
  return {
    isNegative,
    digits: unsignedText.replace(LEADING_ZEROS_PATTERN, ''),
  }
}

function parseBoundedExponent(exponentText: string): number | null {
  const { isNegative, digits } = parseSignedDecimalDigits(exponentText)
  if (digits.length === 0) {
    return 0
  }
  if (digits.length > MAX_EXPONENT_DIGITS || Number(digits) > MAX_NUMERIC_CONVERSION_DIGITS) {
    return null
  }
  const magnitude = Number(digits)
  return isNegative ? -magnitude : magnitude
}

function findExponentSeparator(text: string): number {
  const lower = text.indexOf(LOWER_EXPONENT_CHAR)
  return lower >= 0 ? lower : text.indexOf(UPPER_EXPONENT_CHAR)
}

function shiftDecimalExponent(exponent: string, shift: number): string {
  const parsed = parseSignedDecimalDigits(exponent)
  let isNegative = parsed.isNegative
  let unsignedExponent = parsed.digits
  if (unsignedExponent.length === 0) {
    return String(shift)
  }
  if (shift === 0) {
    return formatSignedDecimal(unsignedExponent, isNegative)
  }

  const rawShift = String(shift)
  const isShiftNegative = rawShift.startsWith(MINUS_SIGN)
  let unsignedShift = isShiftNegative ? rawShift.slice(1) : rawShift
  if (isNegative === isShiftNegative) {
    return formatSignedDecimal(addDecimalDigits(unsignedExponent, unsignedShift), isNegative)
  }
  if (
    unsignedExponent.length < unsignedShift.length ||
    (unsignedExponent.length === unsignedShift.length && unsignedExponent < unsignedShift)
  ) {
    const previousExponent = unsignedExponent
    unsignedExponent = unsignedShift
    unsignedShift = previousExponent
    isNegative = isShiftNegative
  }
  return formatSignedDecimal(subtractDecimalDigits(unsignedExponent, unsignedShift), isNegative)
}

function formatSignedDecimal(digits: string, isNegative: boolean): string {
  if (digits.length === 0 || digits === ZERO_CHAR) {
    return ZERO_CHAR
  }
  return isNegative ? `${MINUS_SIGN}${digits}` : digits
}

function addDecimalDigits(left: string, right: string): string {
  const length = Math.max(left.length, right.length) + 1
  const output: string[] = new Array(length)
  let carry = 0
  let leftIndex = left.length - 1
  let rightIndex = right.length - 1
  for (let position = length - 1; position >= 0; position -= 1) {
    let sum = carry
    if (leftIndex >= 0) {
      sum += left.charCodeAt(leftIndex) - CODE_ZERO
      leftIndex -= 1
    }
    if (rightIndex >= 0) {
      sum += right.charCodeAt(rightIndex) - CODE_ZERO
      rightIndex -= 1
    }
    output[position] = String(sum % DECIMAL_RADIX)
    carry = Math.floor(sum / DECIMAL_RADIX)
  }
  return output.join('').replace(LEADING_ZEROS_PATTERN, '')
}

function subtractDecimalDigits(left: string, right: string): string {
  const output: string[] = new Array(left.length)
  let borrow = 0
  let rightIndex = right.length - 1
  for (let position = left.length - 1; position >= 0; position -= 1) {
    let difference = left.charCodeAt(position) - CODE_ZERO - borrow
    if (rightIndex >= 0) {
      difference -= right.charCodeAt(rightIndex) - CODE_ZERO
      rightIndex -= 1
    }
    if (difference < 0) {
      difference += DECIMAL_RADIX
      borrow = 1
    } else {
      borrow = 0
    }
    output[position] = String(difference)
  }
  return output.join('').replace(LEADING_ZEROS_PATTERN, '')
}
