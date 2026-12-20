/**
 * Internal RFC 8259 / Go-escaping character code constants and pure ASCII/Unicode helpers
 * shared across the raw-JSON value modules.
 */

/** ASCII horizontal tab (`\t`). */
export const CODE_TAB = 0x09

/** ASCII line feed (`\n`). */
export const CODE_LF = 0x0a

/** ASCII carriage return (`\r`). */
export const CODE_CR = 0x0d

/** ASCII backspace (`\b`). */
export const CODE_BACKSPACE = 0x08

/** ASCII form feed (`\f`). */
export const CODE_FORM_FEED = 0x0c

/** ASCII space (` `). */
export const CODE_SPACE = 0x20

/** ASCII double quote (`"`). */
export const CODE_QUOTE = 0x22

/** ASCII ampersand (`&`). */
export const CODE_AMPERSAND = 0x26

/** ASCII plus sign (`+`). */
export const CODE_PLUS = 0x2b

/** ASCII comma (`,`). */
export const CODE_COMMA = 0x2c

/** ASCII hyphen-minus (`-`). */
export const CODE_MINUS = 0x2d

/** ASCII decimal point (`.`). */
export const CODE_DOT = 0x2e

/** ASCII solidus (`/`). */
export const CODE_SLASH = 0x2f

/** ASCII digit zero (`0`). */
export const CODE_ZERO = 0x30

/** ASCII digit one (`1`). */
export const CODE_ONE = 0x31

/** ASCII digit nine (`9`). */
export const CODE_NINE = 0x39

/** ASCII colon (`:`). */
export const CODE_COLON = 0x3a

/** ASCII less-than sign (`<`). */
export const CODE_LESS_THAN = 0x3c

/** ASCII greater-than sign (`>`). */
export const CODE_GREATER_THAN = 0x3e

/** ASCII uppercase letter `A`. */
export const CODE_UPPER_A = 0x41

/** ASCII uppercase letter `E`. */
export const CODE_UPPER_E = 0x45

/** ASCII uppercase letter `F`. */
export const CODE_UPPER_F = 0x46

/** ASCII left square bracket (`[`). */
export const CODE_OPEN_BRACKET = 0x5b

/** ASCII reverse solidus (`\`). */
export const CODE_BACKSLASH = 0x5c

/** ASCII right square bracket (`]`). */
export const CODE_CLOSE_BRACKET = 0x5d

/** ASCII lowercase letter `a`. */
export const CODE_LOWER_A = 0x61

/** ASCII lowercase letter `b`. */
export const CODE_LOWER_B = 0x62

/** ASCII lowercase letter `e`. */
export const CODE_LOWER_E = 0x65

/** ASCII lowercase letter `f`. */
export const CODE_LOWER_F = 0x66

/** ASCII lowercase letter `n`. */
export const CODE_LOWER_N = 0x6e

/** ASCII lowercase letter `r`. */
export const CODE_LOWER_R = 0x72

/** ASCII lowercase letter `t`. */
export const CODE_LOWER_T = 0x74

/** ASCII lowercase letter `u`. */
export const CODE_LOWER_U = 0x75

/** ASCII left curly bracket (`{`). */
export const CODE_OPEN_BRACE = 0x7b

/** ASCII right curly bracket (`}`). */
export const CODE_CLOSE_BRACE = 0x7d

/** Exclusive upper bound for 7-bit ASCII code units. */
export const CODE_ASCII_LIMIT = 0x80

/** Unicode Line Separator (U+2028). */
export const CODE_LINE_SEPARATOR = 0x2028

/** Unicode Paragraph Separator (U+2029). */
export const CODE_PARAGRAPH_SEPARATOR = 0x2029

/** Inclusive start of UTF-16 high-surrogate range. */
export const CODE_HIGH_SURROGATE_START = 0xd800

/** Inclusive end of UTF-16 high-surrogate range. */
export const CODE_HIGH_SURROGATE_END = 0xdbff

/** Inclusive start of UTF-16 low-surrogate range. */
export const CODE_LOW_SURROGATE_START = 0xdc00

/** Inclusive end of UTF-16 low-surrogate range. */
export const CODE_LOW_SURROGATE_END = 0xdfff

/** Raw JSON `true` literal. */
export const LITERAL_TRUE = 'true'

/** Raw JSON `false` literal. */
export const LITERAL_FALSE = 'false'

/** Raw JSON `null` literal. */
export const LITERAL_NULL = 'null'

/** Raw empty JSON string literal `""`. */
export const EMPTY_JSON_STRING = '""'

/** Double-quote delimiter character. */
export const QUOTE_CHAR = '"'

/** Go-canonical escape sequence for unpaired UTF-16 surrogates. */
export const ESCAPE_REPLACEMENT = '\\ufffd'

const ESCAPE_LESS_THAN = '\\u003c'
const ESCAPE_GREATER_THAN = '\\u003e'
const ESCAPE_AMPERSAND = '\\u0026'
const ESCAPE_LINE_SEPARATOR = '\\u2028'
const ESCAPE_PARAGRAPH_SEPARATOR = '\\u2029'

/** Report whether `code` is an ASCII decimal digit (`0`–`9`). */
export function isAsciiDigitCode(code: number): boolean {
  return code >= CODE_ZERO && code <= CODE_NINE
}

/** Report whether `code` is an ASCII hexadecimal digit (`0`–`9`, `a`–`f`, `A`–`F`). */
export function isHexDigitCode(code: number): boolean {
  return (
    isAsciiDigitCode(code) ||
    (code >= CODE_LOWER_A && code <= CODE_LOWER_F) ||
    (code >= CODE_UPPER_A && code <= CODE_UPPER_F)
  )
}

/** Report whether every UTF-16 code unit in `text` is 7-bit ASCII (`< 0x80`). */
export function isPureAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) >= CODE_ASCII_LIMIT) {
      return false
    }
  }
  return true
}

/**
 * Return the Go `encoding/json` escape sequence for HTML-unsafe characters
 * (`<`, `>`, `&`) and JS line terminators (U+2028, U+2029), or `null` otherwise.
 */
export function getGoHtmlOrLineSeparatorEscape(code: number): string | null {
  switch (code) {
    case CODE_LESS_THAN:
      return ESCAPE_LESS_THAN
    case CODE_GREATER_THAN:
      return ESCAPE_GREATER_THAN
    case CODE_AMPERSAND:
      return ESCAPE_AMPERSAND
    case CODE_LINE_SEPARATOR:
      return ESCAPE_LINE_SEPARATOR
    case CODE_PARAGRAPH_SEPARATOR:
      return ESCAPE_PARAGRAPH_SEPARATOR
    default:
      return null
  }
}
