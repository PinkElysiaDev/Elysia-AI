import { ErrorDomain, SessionUserError } from '@elysia-ai/kernel'
import { type Element, ElementType } from '@elysia-ai/protocol'

/** Canonical user-facing error code for malformed command syntax or arguments. */
export const RUNTIME_COMMAND_INVALID_ARGS_CODE = 'RUNTIME_COMMAND_INVALID_ARGS' as const

const HTTP_STATUS_BAD_REQUEST = 400
const ESCAPE_SEQUENCE_LENGTH = 2
const DOUBLE_DASH = '--'
const SINGLE_DASH = '-'
const NEGATED_OPTION_PREFIX = 'no-'
const BACKSLASH = '\\'
const EQUALS_SIGN = '='
const WHITESPACE_PATTERN = /\s/
const NEGATIVE_NUMBER_PATTERN = /^-(?:\d+(?:\.\d+)?|\.\d+)$/
const LONG_OPTION_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/
const SHORT_OPTION_NAME_PATTERN = /^[A-Za-z]$/

const QUOTE_PAIRS: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '\u201c': '\u201d', // “ ... ”
  '\u2018': '\u2019', // ‘ ... ’
}
const CLOSING_QUOTES: ReadonlySet<string> = new Set(Object.values(QUOTE_PAIRS))

/** Text token produced by {@link tokenizeCommandElements}. */
export interface TextCommandToken {
  readonly kind: 'text'
  readonly value: string
  readonly isQuoted: boolean
  readonly isAfterTerminator: boolean
  readonly rawOffset: number
}

/** Atomic non-text rich-message element token preserved intact by {@link tokenizeCommandElements}. */
export interface ElementCommandToken {
  readonly kind: 'element'
  readonly element: Element
  readonly isAfterTerminator: boolean
}

/** Long (`--flag`, `--no-flag`, `--key=val`) or short (`-f`, `-k=val`) option token. */
export interface OptionCommandToken {
  readonly kind: 'option'
  readonly name: string
  readonly isShort: boolean
  readonly isNegated: boolean
  readonly inlineValue?: string
  readonly rawOffset: number
}

/** Union of all token variants produced by the Element-Aware command tokenizer. */
export type CommandToken = TextCommandToken | ElementCommandToken | OptionCommandToken

interface RawTextSegment {
  readonly value: string
  readonly isQuoted: boolean
  readonly isLeadingQuoted: boolean
  readonly isLeadingEscaped: boolean
  readonly startOffset: number
}

/** Type guard narrowing a {@link CommandToken} to {@link TextCommandToken}. */
export function isTextCommandToken(token: CommandToken): token is TextCommandToken {
  return token.kind === 'text'
}

/** Type guard narrowing a {@link CommandToken} to {@link ElementCommandToken}. */
export function isElementCommandToken(token: CommandToken): token is ElementCommandToken {
  return token.kind === 'element'
}

/** Type guard narrowing a {@link CommandToken} to {@link OptionCommandToken}. */
export function isOptionCommandToken(token: CommandToken): token is OptionCommandToken {
  return token.kind === 'option'
}

function createUnclosedQuoteError(openQuote: string, offset: number): SessionUserError {
  return new SessionUserError({
    code: RUNTIME_COMMAND_INVALID_ARGS_CODE,
    domain: ErrorDomain.RUNTIME,
    message: `Unclosed quote ${openQuote} at offset ${String(offset)}`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    userMessageKey: 'runtime.command.unclosedQuote',
    userMessageParams: { quote: openQuote, offset },
    details: { quote: openQuote, offset },
  })
}

function decodeQuotedEscapeChar(escaped: string): string {
  if (escaped === 'n') return '\n'
  if (escaped === 't') return '\t'
  if (escaped === 'r') return '\r'
  return escaped
}

function isUnquotedEscapableChar(ch: string): boolean {
  if (ch.length === 0) return false
  return (
    WHITESPACE_PATTERN.test(ch) ||
    ch === SINGLE_DASH ||
    ch === BACKSLASH ||
    QUOTE_PAIRS[ch] !== undefined ||
    CLOSING_QUOTES.has(ch)
  )
}

function scanTextElementSegments(content: string, baseOffset: number): readonly RawTextSegment[] {
  const segments: RawTextSegment[] = []
  let index = 0

  while (index < content.length) {
    while (index < content.length && WHITESPACE_PATTERN.test(content[index] ?? '')) {
      index += 1
    }
    if (index >= content.length) break

    const parsed = readSingleTextSegment(content, index, baseOffset)
    segments.push(parsed.segment)
    index = parsed.nextIndex
  }

  return segments
}

function consumeQuotedRun(
  content: string,
  startIndex: number,
  openQuote: string,
  closeQuote: string,
  baseOffset: number,
): { readonly text: string; readonly nextIndex: number } {
  let index = startIndex
  let text = ''
  while (index < content.length) {
    const ch = content[index]
    if (ch === undefined) break
    if (ch === BACKSLASH && index + 1 < content.length) {
      text += decodeQuotedEscapeChar(content[index + 1] ?? '')
      index += ESCAPE_SEQUENCE_LENGTH
      continue
    }
    if (ch === closeQuote) {
      return { text, nextIndex: index + 1 }
    }
    text += ch
    index += 1
  }
  throw createUnclosedQuoteError(openQuote, baseOffset + startIndex - 1)
}

function readSingleTextSegment(
  content: string,
  startIndex: number,
  baseOffset: number,
): { readonly segment: RawTextSegment; readonly nextIndex: number } {
  let index = startIndex
  let buffer = ''
  let isQuoted = false
  let isLeadingEscaped = false
  const isLeadingQuoted = QUOTE_PAIRS[content[startIndex] ?? ''] !== undefined

  while (index < content.length) {
    const ch = content[index]
    if (ch === undefined || WHITESPACE_PATTERN.test(ch)) break
    const nextCh = content[index + 1] ?? ''
    if (ch === BACKSLASH && isUnquotedEscapableChar(nextCh)) {
      isLeadingEscaped = isLeadingEscaped || index === startIndex
      buffer += nextCh
      index += ESCAPE_SEQUENCE_LENGTH
      continue
    }
    const closingQuote = QUOTE_PAIRS[ch]
    if (closingQuote !== undefined) {
      isQuoted = true
      const quoted = consumeQuotedRun(content, index + 1, ch, closingQuote, baseOffset)
      buffer += quoted.text
      index = quoted.nextIndex
      continue
    }
    buffer += ch
    index += 1
  }

  return {
    segment: {
      value: buffer,
      isQuoted,
      isLeadingQuoted,
      isLeadingEscaped,
      startOffset: baseOffset + startIndex,
    },
    nextIndex: index,
  }
}

function tryClassifyLongOption(segment: RawTextSegment): OptionCommandToken | null {
  const body = segment.value.slice(DOUBLE_DASH.length)
  const eqIndex = body.indexOf(EQUALS_SIGN)
  const rawName = eqIndex >= 0 ? body.slice(0, eqIndex) : body
  const inlineValue = eqIndex >= 0 ? body.slice(eqIndex + 1) : undefined

  if (rawName.startsWith(NEGATED_OPTION_PREFIX) && inlineValue === undefined) {
    const positiveName = rawName.slice(NEGATED_OPTION_PREFIX.length)
    if (LONG_OPTION_NAME_PATTERN.test(positiveName)) {
      return {
        kind: 'option',
        name: positiveName,
        isShort: false,
        isNegated: true,
        rawOffset: segment.startOffset,
      }
    }
  }

  if (!LONG_OPTION_NAME_PATTERN.test(rawName)) return null
  return inlineValue !== undefined
    ? {
        kind: 'option',
        name: rawName,
        isShort: false,
        isNegated: false,
        inlineValue,
        rawOffset: segment.startOffset,
      }
    : {
        kind: 'option',
        name: rawName,
        isShort: false,
        isNegated: false,
        rawOffset: segment.startOffset,
      }
}

function tryClassifyShortOption(segment: RawTextSegment): OptionCommandToken | null {
  const body = segment.value.slice(SINGLE_DASH.length)
  if (NEGATIVE_NUMBER_PATTERN.test(segment.value)) return null

  const eqIndex = body.indexOf(EQUALS_SIGN)
  const rawName = eqIndex >= 0 ? body.slice(0, eqIndex) : body
  const inlineValue = eqIndex >= 0 ? body.slice(eqIndex + 1) : undefined
  if (!SHORT_OPTION_NAME_PATTERN.test(rawName)) return null

  return inlineValue !== undefined
    ? {
        kind: 'option',
        name: rawName,
        isShort: true,
        isNegated: false,
        inlineValue,
        rawOffset: segment.startOffset,
      }
    : {
        kind: 'option',
        name: rawName,
        isShort: true,
        isNegated: false,
        rawOffset: segment.startOffset,
      }
}

function classifySegment(segment: RawTextSegment, isAfterTerminator: boolean): CommandToken {
  if (!isAfterTerminator && !segment.isLeadingQuoted && !segment.isLeadingEscaped) {
    if (segment.value.startsWith(DOUBLE_DASH) && segment.value.length > DOUBLE_DASH.length) {
      const longOpt = tryClassifyLongOption(segment)
      if (longOpt !== null) return longOpt
    } else if (segment.value.startsWith(SINGLE_DASH) && segment.value.length > SINGLE_DASH.length) {
      const shortOpt = tryClassifyShortOption(segment)
      if (shortOpt !== null) return shortOpt
    }
  }

  return {
    kind: 'text',
    value: segment.value,
    isQuoted: segment.isQuoted,
    isAfterTerminator,
    rawOffset: segment.startOffset,
  }
}

/**
 * Tokenize a rich-message `Element[]` stream directly without flattening non-text elements.
 *
 * Preserves `<at/>`, `<image/>`, `<sharp/>`, and other rich elements as atomic
 * {@link ElementCommandToken} entries, supports paired English (`"..."`, `'...'`) and
 * Chinese (`“...”`, `‘...’`) quotes with backslash escapes, distinguishes negative numbers
 * (`-5`, `-3.14`) from short flags (`-r`), respects the `--` option terminator, and raises
 * {@link SessionUserError} (`RUNTIME_COMMAND_INVALID_ARGS`) on unclosed quotes.
 *
 * @param elements - Normalized or raw protocol `Element[]` stream.
 * @returns Frozen array of structured {@link CommandToken} items.
 * @throws {SessionUserError} With code `RUNTIME_COMMAND_INVALID_ARGS` on unclosed quotes.
 */
export function tokenizeCommandElements(elements: readonly Element[]): readonly CommandToken[] {
  const tokens: CommandToken[] = []
  let isAfterTerminator = false
  let textOffset = 0

  for (const element of elements) {
    if (element.type !== ElementType.TEXT) {
      tokens.push({ kind: 'element', element, isAfterTerminator })
      continue
    }

    const content = (element.attrs as { readonly content: string }).content
    const segments = scanTextElementSegments(content, textOffset)
    textOffset += content.length

    for (const segment of segments) {
      if (
        !isAfterTerminator &&
        !segment.isQuoted &&
        !segment.isLeadingEscaped &&
        segment.value === DOUBLE_DASH
      ) {
        isAfterTerminator = true
        continue
      }
      tokens.push(classifySegment(segment, isAfterTerminator))
    }
  }

  return Object.freeze(tokens)
}
