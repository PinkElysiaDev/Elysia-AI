import {
  ElysiaError,
  ErrorDomain,
  MAX_REGEX_AMBIGUITY_FACTOR,
  MAX_REGEX_GROUP_DEPTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_REGEX_QUANTIFIER_BOUND,
  type RegexSafetyResult,
  type SafeRegexFlags,
  validateLinearRegex,
} from '@elysia-ai/kernel'

/** Canonical error code thrown when a regular expression fails linear-time safety validation. */
export const FILTER_UNSAFE_REGEX_CODE = 'FILTER_UNSAFE_REGEX' as const

/** Maximum permitted character length for a `glob` pattern. */
export const MAX_GLOB_PATTERN_LENGTH = 256

/** Default maximum input string length evaluated by `regex` and `glob` matchers. */
export const DEFAULT_MAX_REGEX_INPUT_LENGTH = 4096

export {
  MAX_REGEX_AMBIGUITY_FACTOR,
  MAX_REGEX_GROUP_DEPTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_REGEX_QUANTIFIER_BOUND,
  type RegexSafetyResult,
  type SafeRegexFlags,
  validateLinearRegex,
}

const HTTP_STATUS_BAD_REQUEST = 400
const GLOB_STAR = '*'
const GLOB_QUESTION = '?'

/** Options controlling compiled linear `glob` matching behavior. */
export interface CompileGlobOptions {
  /** Whether matching is ASCII/Unicode case-insensitive (defaults to `false`). */
  readonly isIgnoreCase?: boolean
  /** Maximum input length evaluated before truncation (defaults to {@link DEFAULT_MAX_REGEX_INPUT_LENGTH}). */
  readonly maxInputLength?: number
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
