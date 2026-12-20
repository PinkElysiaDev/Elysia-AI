/**
 * Go-compatible canonical JSON compaction, UTF-8 byte-order key sorting,
 * canonical container encoding, and SHA-256 raw/semantic digests.
 */

import { createHash, type Hash } from 'node:crypto'
import {
  CODE_BACKSLASH,
  CODE_QUOTE,
  getGoHtmlOrLineSeparatorEscape,
  isPureAscii,
  LITERAL_TRUE,
} from './json-chars.ts'
import { normalizeStreamNumber } from './rational.ts'
import {
  ABSENT_VALUE_OMISSION_ERROR,
  classifyJsonKind,
  decodeStringValue,
  encodeGoCanonicalString,
  isAbsentValue,
  isJsonWhitespaceCode,
  JSON_VALUE_KINDS,
  type JsonObject,
  type JsonValue,
  trimJsonWhitespace,
} from './raw-value.ts'
import { findJsonStringEnd, readJsonArray, readJsonObject } from './scanner.ts'

const UTF8_ENCODER = new TextEncoder()
const SHA256_ALGORITHM = 'sha256'
const HEX_ENCODING = 'hex'

const STREAM_DIGEST_NULL = 0
const STREAM_DIGEST_FALSE = 1
const STREAM_DIGEST_TRUE = 2
const STREAM_DIGEST_STRING = 3
const STREAM_DIGEST_NUMBER = 4
const STREAM_DIGEST_ARRAY = 5
const STREAM_DIGEST_OBJECT = 6

const TAG_BYTE_LENGTH = 1
const UINT64_BYTE_LENGTH = 8
const IS_LITTLE_ENDIAN = true

interface DigestWriter {
  readonly hasher: Hash
  readonly tagScratch: Uint8Array
  readonly lengthScratch: Uint8Array
  readonly lengthView: DataView
}

export { encodeGoCanonicalString }

/**
 * Compare two strings lexicographically by UTF-8 byte order (matching Go's `slices.Sort`
 * on `string`), avoiding UTF-16 code-unit ordering mismatches for astral characters.
 */
export function compareUtf8Bytes(left: string, right: string): number {
  if (left === right) {
    return 0
  }
  if (isPureAscii(left) && isPureAscii(right)) {
    return left < right ? -1 : 1
  }
  return compareUint8Arrays(UTF8_ENCODER.encode(left), UTF8_ENCODER.encode(right))
}

/**
 * Return object keys sorted lexicographically by UTF-8 byte order.
 */
export function sortObjectKeysUtf8(object: JsonObject): string[] {
  return Object.keys(object).sort(compareUtf8Bytes)
}

/**
 * Compact a validated {@link JsonValue} by stripping insignificant RFC 8259 whitespace
 * outside strings and applying Go-canonical string escapes (`<`, `>`, `&`, U+2028, U+2029)
 * without altering raw number spellings or already-escaped sequences.
 */
export function compactJsonValue(value: JsonValue): string {
  if (isAbsentValue(value)) {
    throw new Error(ABSENT_VALUE_OMISSION_ERROR)
  }
  const { raw } = value
  if (!shouldCompactRawJson(raw)) {
    return raw
  }

  let output = ''
  let segmentStart = 0
  for (let offset = 0; offset < raw.length; offset += 1) {
    const code = raw.charCodeAt(offset)
    if (isJsonWhitespaceCode(code)) {
      output += raw.slice(segmentStart, offset)
      while (offset + 1 < raw.length && isJsonWhitespaceCode(raw.charCodeAt(offset + 1))) {
        offset += 1
      }
      segmentStart = offset + 1
      continue
    }
    if (code === CODE_QUOTE) {
      const end = findJsonStringEnd(raw, offset)
      const rewritten = rewriteStringSpanEscapes(raw, offset, end)
      if (rewritten !== null) {
        output += raw.slice(segmentStart, offset) + rewritten
        segmentStart = end
      }
      offset = end - 1
    }
  }
  return `${output}${raw.slice(segmentStart)}`
}

/**
 * Encode a {@link JsonObject} canonically with UTF-8 byte-ordered keys, Go string
 * escaping, and compacted member values. Rejects absent members.
 */
export function encodeCanonicalObject(object: JsonObject): JsonValue {
  const keys = sortObjectKeysUtf8(object)
  const parts: string[] = []
  for (const key of keys) {
    const member = object[key]
    if (member === undefined) {
      throw new Error(ABSENT_VALUE_OMISSION_ERROR)
    }
    parts.push(`${encodeGoCanonicalString(key)}:${compactJsonValue(member)}`)
  }
  return Object.freeze({ raw: `{${parts.join(',')}}` })
}

/**
 * Encode an array of {@link JsonValue}s canonically with compacted element values.
 * Rejects absent elements.
 */
export function encodeCanonicalArray(items: readonly JsonValue[]): JsonValue {
  const parts = items.map((item) => compactJsonValue(item))
  return Object.freeze({ raw: `[${parts.join(',')}]` })
}

/**
 * Compute the lowercase hex SHA-256 digest of the exact raw UTF-8 bytes of `value`.
 */
export function hashRawValueBytes(value: JsonValue): string {
  return createHash(SHA256_ALGORITHM).update(UTF8_ENCODER.encode(value.raw)).digest(HEX_ENCODING)
}

/**
 * Compute the lowercase hex SHA-256 semantic digest matching Go's `streamValueHasher`
 * / DSL 3 `json_digest`: type-tagged, uint64-LE length-prefixed framing with UTF-8
 * sorted object keys and normalized decimal numbers (distinguishing `null`, types, and
 * exact numeric values while ignoring whitespace and key order).
 */
export function hashSemanticJsonDigest(value: JsonValue): string {
  if (isAbsentValue(value)) {
    throw new Error(ABSENT_VALUE_OMISSION_ERROR)
  }
  const lengthScratch = new Uint8Array(UINT64_BYTE_LENGTH)
  const writer: DigestWriter = {
    hasher: createHash(SHA256_ALGORITHM),
    tagScratch: new Uint8Array(TAG_BYTE_LENGTH),
    lengthScratch,
    lengthView: new DataView(lengthScratch.buffer),
  }
  writeSemanticDigestValue(writer, value)
  return writer.hasher.digest(HEX_ENCODING)
}

function compareUint8Arrays(leftBytes: Uint8Array, rightBytes: Uint8Array): number {
  const sharedLength = Math.min(leftBytes.length, rightBytes.length)
  for (let index = 0; index < sharedLength; index += 1) {
    const leftByte = leftBytes[index]
    const rightByte = rightBytes[index]
    if (leftByte !== rightByte && leftByte !== undefined && rightByte !== undefined) {
      return leftByte < rightByte ? -1 : 1
    }
  }
  if (leftBytes.length === rightBytes.length) {
    return 0
  }
  return leftBytes.length < rightBytes.length ? -1 : 1
}

function writeSemanticDigestValue(writer: DigestWriter, value: JsonValue): void {
  const kind = classifyJsonKind(value)
  switch (kind) {
    case JSON_VALUE_KINDS.NULL:
      writeTag(writer, STREAM_DIGEST_NULL)
      return
    case JSON_VALUE_KINDS.BOOLEAN:
      writeTag(
        writer,
        trimJsonWhitespace(value.raw) === LITERAL_TRUE ? STREAM_DIGEST_TRUE : STREAM_DIGEST_FALSE,
      )
      return
    case JSON_VALUE_KINDS.STRING:
      writeTag(writer, STREAM_DIGEST_STRING)
      writeLengthPrefixedString(writer, decodeStringValue(value))
      return
    case JSON_VALUE_KINDS.NUMBER: {
      const normalized = normalizeStreamNumber(trimJsonWhitespace(value.raw))
      writeTag(writer, STREAM_DIGEST_NUMBER)
      writeLengthPrefixedString(writer, normalized.coefficient)
      writeLengthPrefixedString(writer, normalized.exponent)
      return
    }
    case JSON_VALUE_KINDS.ARRAY: {
      const items = readJsonArray(value)
      writeTag(writer, STREAM_DIGEST_ARRAY)
      writeUint64LE(writer, items.length)
      for (const item of items) {
        writeSemanticDigestValue(writer, item)
      }
      return
    }
    case JSON_VALUE_KINDS.OBJECT: {
      const object = readJsonObject(value)
      const keys = sortObjectKeysUtf8(object)
      writeTag(writer, STREAM_DIGEST_OBJECT)
      writeUint64LE(writer, keys.length)
      for (const key of keys) {
        const member = object[key]
        if (member === undefined) {
          throw new Error(ABSENT_VALUE_OMISSION_ERROR)
        }
        writeLengthPrefixedString(writer, key)
        writeSemanticDigestValue(writer, member)
      }
      return
    }
    default:
      throw new Error(ABSENT_VALUE_OMISSION_ERROR)
  }
}

function writeTag(writer: DigestWriter, tag: number): void {
  writer.tagScratch[0] = tag
  writer.hasher.update(writer.tagScratch)
}

function writeUint64LE(writer: DigestWriter, count: number): void {
  writer.lengthView.setBigUint64(0, BigInt(count), IS_LITTLE_ENDIAN)
  writer.hasher.update(writer.lengthScratch)
}

function writeLengthPrefixedString(writer: DigestWriter, text: string): void {
  const bytes = UTF8_ENCODER.encode(text)
  writeUint64LE(writer, bytes.byteLength)
  writer.hasher.update(bytes)
}

function shouldCompactRawJson(raw: string): boolean {
  for (let offset = 0; offset < raw.length; offset += 1) {
    const code = raw.charCodeAt(offset)
    if (isJsonWhitespaceCode(code)) {
      return true
    }
    if (code === CODE_QUOTE) {
      const end = findJsonStringEnd(raw, offset)
      if (hasUnescapedGoCharacter(raw, offset + 1, end - 1)) {
        return true
      }
      offset = end - 1
    }
  }
  return false
}

function hasUnescapedGoCharacter(raw: string, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    const code = raw.charCodeAt(index)
    if (code === CODE_BACKSLASH) {
      index += 1
      continue
    }
    if (getGoHtmlOrLineSeparatorEscape(code) !== null) {
      return true
    }
  }
  return false
}

function rewriteStringSpanEscapes(raw: string, start: number, end: number): string | null {
  const bodyStart = start + 1
  const bodyEnd = end - 1
  if (!hasUnescapedGoCharacter(raw, bodyStart, bodyEnd)) {
    return null
  }
  let output = '"'
  let segmentStart = bodyStart
  for (let index = bodyStart; index < bodyEnd; index += 1) {
    const code = raw.charCodeAt(index)
    if (code === CODE_BACKSLASH) {
      index += 1
      continue
    }
    const escapedText = getGoHtmlOrLineSeparatorEscape(code)
    if (escapedText === null) {
      continue
    }
    output += raw.slice(segmentStart, index) + escapedText
    segmentStart = index + 1
  }
  return `${output}${raw.slice(segmentStart, bodyEnd)}"`
}
