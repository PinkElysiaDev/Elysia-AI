/**
 * Runtime helpers for DSL 3 string & encoding ops:
 * `join`, `utf16_length`, `parse_json`, `stringify_json`, `split_data_uri`,
 * `strip_prefix`, `trim_prefix`, `lower`, `has_control`, `quote_string`,
 * `has_prefix`, `contains`, `matches_charset`.
 */

import { IssueCode } from '../../core/index.ts'
import { measureUtf8ByteLength, measureUtf16Length } from '../../spec/index.ts'
import {
  createJsonLeaf,
  createJsonObjectOutput,
  isAbsentOutputNode,
  type JsonOutputNode,
  parseRawJsonValue,
  renderJsonOutput,
} from '../../value/index.ts'
import { createDslError, type EvaluationBudget } from '../types.ts'
import {
  booleanOutput,
  readOutputArrayItems,
  readOutputString,
  safeIntOutput,
  stringOutput,
} from './helpers.ts'

const DATA_URI_PREFIX = 'data:'
const DATA_URI_BASE64_SUFFIX = ';base64'
const UNICODE_CONTROL_PATTERN = /\p{Cc}/u
const ASCII_PRINTABLE_MIN = 0x20
const ASCII_DEL = 0x7f
const C1_CONTROL_MIN = 0x80
const C1_CONTROL_MAX = 0x9f
const HEX_RADIX = 16
const HEX_BYTE_WIDTH = 2
const HEX_UNICODE_WIDTH = 4

/** Evaluate `join` concatenating string operands under the buffer byte budget. */
export function executeJoin(
  operands: readonly JsonOutputNode[],
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  const parts: string[] = []
  let totalBytes = 0
  for (const operand of operands) {
    if (isAbsentOutputNode(operand)) {
      continue
    }
    const text = readOutputString(operand, path)
    totalBytes += measureUtf8ByteLength(text)
    if (totalBytes > budget.limits.bufferBytes) {
      throw createDslError(
        IssueCode.LIMIT_EXCEEDED,
        path,
        `joined string exceeded buffer byte limit (${budget.limits.bufferBytes})`,
      )
    }
    parts.push(text)
  }
  return stringOutput(parts.join(''))
}

/** Evaluate `join` on a source array expression. */
export function executeJoinArray(
  source: JsonOutputNode,
  budget: EvaluationBudget,
  path: string,
): JsonOutputNode {
  return executeJoin(readOutputArrayItems(source, path), budget, path)
}

/** Evaluate `utf16_length` counting UTF-16 code units. */
export function executeUtf16Length(operand: JsonOutputNode, path: string): JsonOutputNode {
  return safeIntOutput(measureUtf16Length(readOutputString(operand, path)))
}

/** Evaluate `parse_json` decoding a strict RFC 8259 JSON string. */
export function executeParseJson(operand: JsonOutputNode, path: string): JsonOutputNode {
  const text = readOutputString(operand, path)
  try {
    return createJsonLeaf(parseRawJsonValue(text))
  } catch (error) {
    throw createDslError(
      IssueCode.INVALID_INPUT,
      path,
      error instanceof Error ? error.message : 'invalid JSON value',
      { cause: error },
    )
  }
}

/** Evaluate `stringify_json` encoding a present JSON value as a JSON string. */
export function executeStringifyJson(operand: JsonOutputNode, path: string): JsonOutputNode {
  if (isAbsentOutputNode(operand)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'cannot stringify missing JSON')
  }
  const rawJson = operand.kind === 'leaf' ? operand.value.raw : renderJsonOutput(operand).raw
  return stringOutput(rawJson)
}

/** Evaluate `split_data_uri` splitting an exact `data:<mime>;base64,<data>` URI. */
export function executeSplitDataUri(operand: JsonOutputNode, path: string): JsonOutputNode {
  const uri = readOutputString(operand, path)
  if (!uri.startsWith(DATA_URI_PREFIX)) {
    return createJsonObjectOutput([{ key: 'kind', value: stringOutput('other') }])
  }
  const content = uri.slice(DATA_URI_PREFIX.length)
  const commaIndex = content.indexOf(',')
  const metadata = commaIndex === -1 ? '' : content.slice(0, commaIndex)
  if (commaIndex === -1 || !metadata.endsWith(DATA_URI_BASE64_SUFFIX)) {
    return createJsonObjectOutput([{ key: 'kind', value: stringOutput('data') }])
  }
  const payload = content.slice(commaIndex + 1)
  const mime = metadata.slice(0, metadata.length - DATA_URI_BASE64_SUFFIX.length)
  return createJsonObjectOutput([
    { key: 'kind', value: stringOutput('base64') },
    { key: 'mime', value: stringOutput(mime) },
    { key: 'data', value: stringOutput(payload) },
  ])
}

/** Evaluate `strip_prefix` requiring the declared prefix to match. */
export function executeStripPrefix(
  operand: JsonOutputNode,
  prefix: string,
  path: string,
): JsonOutputNode {
  const text = readOutputString(operand, path)
  if (!text.startsWith(prefix)) {
    throw createDslError(IssueCode.INVALID_INPUT, path, 'string does not have the declared prefix')
  }
  return stringOutput(text.slice(prefix.length))
}

/** Evaluate `trim_prefix` stripping the prefix when present. */
export function executeTrimPrefix(
  operand: JsonOutputNode,
  prefix: string,
  path: string,
): JsonOutputNode {
  const text = readOutputString(operand, path)
  return stringOutput(text.startsWith(prefix) ? text.slice(prefix.length) : text)
}

/** Evaluate `lower` applying Unicode lowercase conversion. */
export function executeLower(operand: JsonOutputNode, path: string): JsonOutputNode {
  return stringOutput(readOutputString(operand, path).toLowerCase())
}

/** Evaluate `has_control` detecting Unicode category `Cc` control characters. */
export function executeHasControl(operand: JsonOutputNode, path: string): JsonOutputNode {
  return booleanOutput(UNICODE_CONTROL_PATTERN.test(readOutputString(operand, path)))
}

/**
 * Quote a string matching Go `strconv.Quote` for exact diagnostic text
 * (no JSON HTML escaping of `<`, `>`, `&`).
 */
export function quoteGoString(text: string): string {
  let quoted = '"'
  for (const character of text) {
    const code = character.codePointAt(0)
    if (code === undefined) {
      continue
    }
    switch (character) {
      case '\\':
        quoted += '\\\\'
        break
      case '"':
        quoted += '\\"'
        break
      case '\x07':
        quoted += '\\a'
        break
      case '\b':
        quoted += '\\b'
        break
      case '\f':
        quoted += '\\f'
        break
      case '\n':
        quoted += '\\n'
        break
      case '\r':
        quoted += '\\r'
        break
      case '\t':
        quoted += '\\t'
        break
      case '\v':
        quoted += '\\v'
        break
      default:
        if (code < ASCII_PRINTABLE_MIN || code === ASCII_DEL) {
          quoted += `\\x${code.toString(HEX_RADIX).padStart(HEX_BYTE_WIDTH, '0')}`
        } else if (code >= C1_CONTROL_MIN && code <= C1_CONTROL_MAX) {
          quoted += `\\u${code.toString(HEX_RADIX).padStart(HEX_UNICODE_WIDTH, '0')}`
        } else {
          quoted += character
        }
    }
  }
  return `${quoted}"`
}

/** Evaluate `quote_string` returning a Go-compatible quoted string literal. */
export function executeQuoteString(operand: JsonOutputNode, path: string): JsonOutputNode {
  return stringOutput(quoteGoString(readOutputString(operand, path)))
}

/** Evaluate `has_prefix` (case-sensitive prefix test). */
export function executeHasPrefix(
  operand: JsonOutputNode,
  prefix: string,
  path: string,
): JsonOutputNode {
  return booleanOutput(readOutputString(operand, path).startsWith(prefix))
}

/** Evaluate `contains` (case-sensitive substring test). */
export function executeContains(
  operand: JsonOutputNode,
  needle: string,
  path: string,
): JsonOutputNode {
  return booleanOutput(readOutputString(operand, path).includes(needle))
}

/** Evaluate `matches_charset` ensuring every Unicode code point is in `sortedChars`. */
export function executeMatchesCharset(
  operand: JsonOutputNode,
  sortedChars: readonly string[],
  path: string,
): JsonOutputNode {
  const text = readOutputString(operand, path)
  const allowed = new Set(sortedChars)
  for (const character of text) {
    if (!allowed.has(character)) {
      return booleanOutput(false)
    }
  }
  return booleanOutput(true)
}
