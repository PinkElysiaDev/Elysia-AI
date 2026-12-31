import { LF, normalizeToLf } from '../tool-helpers.ts'

const SMART_SINGLE_QUOTES_PATTERN = /[\u2018\u2019\u201A\u201B]/g
const SMART_DOUBLE_QUOTES_PATTERN = /[\u201C\u201D\u201E\u201F]/g
const SMART_DASHES_PATTERN = /[\u2013\u2014]/g
const LEADING_WHITESPACE_PATTERN = /^[ \t]*/

/** Strategy tier that matched `oldString` during an `edit` operation. */
export type EditMatchStrategy =
  | 'exact'
  | 'line_trimmed'
  | 'quote_normalized'
  | 'indentation_flexible'

/** Outcome of running the cascading edit matcher against file text. */
export type EditMatchResult =
  | {
      readonly ok: true
      readonly updatedText: string
      readonly strategy: EditMatchStrategy
      readonly replacements: number
    }
  | {
      readonly ok: false
      readonly reason: 'not_found' | 'ambiguous'
      readonly matchCount: number
    }

interface LineSpan {
  readonly line: string
  readonly startOffset: number
  readonly endOffset: number
}

function splitLineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = []
  let offset = 0
  while (offset <= text.length) {
    const nextNewline = text.indexOf(LF, offset)
    if (nextNewline === -1) {
      spans.push({ line: text.slice(offset), startOffset: offset, endOffset: text.length })
      break
    }
    spans.push({
      line: text.slice(offset, nextNewline),
      startOffset: offset,
      endOffset: nextNewline,
    })
    offset = nextNewline + 1
  }
  return spans
}

function splitPatternLines(pattern: string): string[] {
  const lines = pattern.split(LF)
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

function countNonOverlappingOccurrences(haystack: string, needle: string): number {
  let count = 0
  let cursor = 0
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor)
    if (index === -1) break
    count += 1
    cursor = index + needle.length
  }
  return count
}

function normalizeSmartQuotes(text: string): string {
  return text
    .replace(SMART_SINGLE_QUOTES_PATTERN, "'")
    .replace(SMART_DOUBLE_QUOTES_PATTERN, '"')
    .replace(SMART_DASHES_PATTERN, '-')
}

function findLineWindowMatches(
  spans: readonly LineSpan[],
  patternLines: readonly string[],
  predicate: (fileLine: string, patternLine: string) => boolean,
): number[] {
  const matches: number[] = []
  if (patternLines.length === 0 || patternLines.length > spans.length) return matches

  for (let start = 0; start <= spans.length - patternLines.length; start += 1) {
    let isAllMatch = true
    for (let offset = 0; offset < patternLines.length; offset += 1) {
      const fileSpan = spans[start + offset]
      const patLine = patternLines[offset]
      if (fileSpan === undefined || patLine === undefined || !predicate(fileSpan.line, patLine)) {
        isAllMatch = false
        break
      }
    }
    if (isAllMatch) {
      matches.push(start)
    }
  }
  return matches
}

function replaceSpanRange(
  sourceText: string,
  spans: readonly LineSpan[],
  matchIndices: readonly number[],
  patternLineCount: number,
  replacementLines: readonly string[],
): string {
  let updated = sourceText
  for (let i = matchIndices.length - 1; i >= 0; i -= 1) {
    const startIdx = matchIndices[i]
    if (startIdx === undefined) continue
    const firstSpan = spans[startIdx]
    const lastSpan = spans[startIdx + patternLineCount - 1]
    if (firstSpan === undefined || lastSpan === undefined) continue
    updated =
      updated.slice(0, firstSpan.startOffset) +
      replacementLines.join(LF) +
      updated.slice(lastSpan.endOffset)
  }
  return updated
}

function getLeadingWhitespace(line: string): string {
  const match = line.match(LEADING_WHITESPACE_PATTERN)
  return match?.[0] ?? ''
}

function getMinNonEmptyIndent(lines: readonly string[]): number {
  let minIndent = Number.POSITIVE_INFINITY
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const indentLen = getLeadingWhitespace(line).length
    if (indentLen < minIndent) minIndent = indentLen
  }
  return minIndent === Number.POSITIVE_INFINITY ? 0 : minIndent
}

function stripIndentLines(lines: readonly string[]): string[] {
  const baseIndent = getMinNonEmptyIndent(lines)
  return lines.map((line) => (line.trim().length === 0 ? '' : line.slice(baseIndent)))
}

function reindentReplacementLines(newLines: readonly string[], targetBaseIndent: string): string[] {
  return stripIndentLines(newLines).map((line) =>
    line.length === 0 ? '' : `${targetBaseIndent}${line}`,
  )
}

function tryExactMatch(
  lfContent: string,
  lfOld: string,
  lfNew: string,
  replaceAll: boolean,
): EditMatchResult | null {
  const matchCount = countNonOverlappingOccurrences(lfContent, lfOld)
  if (matchCount === 0) return null
  if (!replaceAll && matchCount > 1) {
    return { ok: false, reason: 'ambiguous', matchCount }
  }
  const updatedText = replaceAll
    ? lfContent.split(lfOld).join(lfNew)
    : lfContent.replace(lfOld, () => lfNew)
  return {
    ok: true,
    updatedText,
    strategy: 'exact',
    replacements: replaceAll ? matchCount : 1,
  }
}

function tryLineBasedMatch(
  lfContent: string,
  lfOld: string,
  lfNew: string,
  replaceAll: boolean,
  strategy: 'line_trimmed' | 'quote_normalized',
  predicate: (fileLine: string, patternLine: string) => boolean,
): EditMatchResult | null {
  const spans = splitLineSpans(lfContent)
  const patternLines = splitPatternLines(lfOld)
  const matchIndices = findLineWindowMatches(spans, patternLines, predicate)
  if (matchIndices.length === 0) return null
  if (!replaceAll && matchIndices.length > 1) {
    return { ok: false, reason: 'ambiguous', matchCount: matchIndices.length }
  }

  const rawNewLines = splitPatternLines(lfNew)
  const updatedText = replaceSpanRange(
    lfContent,
    spans,
    matchIndices,
    patternLines.length,
    rawNewLines,
  )

  return {
    ok: true,
    updatedText,
    strategy,
    replacements: replaceAll ? matchIndices.length : 1,
  }
}

function tryIndentationFlexibleMatch(
  lfContent: string,
  lfOld: string,
  lfNew: string,
): EditMatchResult | null {
  const patternLines = splitPatternLines(lfOld)
  const patternStripped = stripIndentLines(patternLines)
  const spans = splitLineSpans(lfContent)
  if (patternStripped.length === 0 || patternStripped.length > spans.length) {
    return null
  }

  const matchIndices: number[] = []
  for (let start = 0; start <= spans.length - patternStripped.length; start += 1) {
    const candidateLines = spans
      .slice(start, start + patternStripped.length)
      .map((span) => span.line)
    const candidateStripped = stripIndentLines(candidateLines)
    const isEqual = patternStripped.every((patLine, idx) => candidateStripped[idx] === patLine)
    if (isEqual) matchIndices.push(start)
  }

  if (matchIndices.length === 0) return null
  if (matchIndices.length > 1) {
    return { ok: false, reason: 'ambiguous', matchCount: matchIndices.length }
  }

  const startIdx = matchIndices[0]
  if (startIdx === undefined) return null

  const matchedFileLines = spans
    .slice(startIdx, startIdx + patternLines.length)
    .map((span) => span.line)
  const firstNonEmpty = matchedFileLines.find((line) => line.trim().length > 0) ?? ''
  const reindented = reindentReplacementLines(
    splitPatternLines(lfNew),
    getLeadingWhitespace(firstNonEmpty),
  )

  return {
    ok: true,
    updatedText: replaceSpanRange(lfContent, spans, [startIdx], patternLines.length, reindented),
    strategy: 'indentation_flexible',
    replacements: 1,
  }
}

/**
 * Apply a cascading multi-tier string replacement on LF-normalized text:
 * `exact` -> `line_trimmed` -> `quote_normalized` -> `indentation_flexible`.
 *
 * When `replaceAll` is `true`, only `exact` and `line_trimmed` tiers are permitted.
 */
export function applyCascadingEditMatch(
  sourceText: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): EditMatchResult {
  const lfContent = normalizeToLf(sourceText)
  const lfOld = normalizeToLf(oldString)
  const lfNew = normalizeToLf(newString)

  const exact = tryExactMatch(lfContent, lfOld, lfNew, replaceAll)
  if (exact !== null) return exact

  const trimmed = tryLineBasedMatch(
    lfContent,
    lfOld,
    lfNew,
    replaceAll,
    'line_trimmed',
    (fileLine, patLine) => fileLine.trimEnd() === patLine.trimEnd(),
  )
  if (trimmed !== null) return trimmed

  if (replaceAll) {
    return { ok: false, reason: 'not_found', matchCount: 0 }
  }

  const quoteNormalized = tryLineBasedMatch(
    lfContent,
    lfOld,
    lfNew,
    false,
    'quote_normalized',
    (fileLine, patLine) =>
      normalizeSmartQuotes(fileLine.trimEnd()) === normalizeSmartQuotes(patLine.trimEnd()),
  )
  if (quoteNormalized !== null) return quoteNormalized

  const indentationFlexible = tryIndentationFlexibleMatch(lfContent, lfOld, lfNew)
  if (indentationFlexible !== null) return indentationFlexible

  return { ok: false, reason: 'not_found', matchCount: 0 }
}
