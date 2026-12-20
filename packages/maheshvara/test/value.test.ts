import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ABSENT_VALUE,
  ABSENT_VALUE_OMISSION_ERROR,
  areJsonToolTokensEqual,
  areValuesSemanticallyEqual,
  classifyJsonKind,
  classifyValueType,
  compactJsonValue,
  compareExactNumbers,
  compareUtf8Bytes,
  computeJsonToolSnapshotSuffix,
  createJsonArrayOutput,
  createJsonLeaf,
  createJsonObjectOutput,
  decodeBooleanValue,
  decodeInt64Value,
  decodeStringValue,
  deleteValueAtPointer,
  encodeBooleanValue,
  encodeCanonicalArray,
  encodeCanonicalObject,
  encodeGoCanonicalString,
  encodeIntegerValue,
  encodeStringValue,
  escapeJsonPointerToken,
  FALSE_VALUE,
  hashRawValueBytes,
  hashSemanticJsonDigest,
  INT64_MAX,
  INT64_MIN,
  isAbsentValue,
  isArrayValue,
  isEmptyStringValue,
  isIntegralJsonNumber,
  isJsonTypeAssignable,
  isLosslessInt64JsonNumber,
  isNullValue,
  isObjectValue,
  isStringValue,
  joinJsonPointers,
  MAX_NUMERIC_CONVERSION_DIGITS,
  NULL_VALUE,
  normalizeStreamNumber,
  parseExactRational,
  parseJsonPointer,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
  readJsonObjectEntriesPreservingOrder,
  readValueAtPointer,
  renderJsonOutput,
  scanArrayMember,
  setValueAtPointer,
  TOOL_SNAPSHOT_DIVERGED_ERROR,
  TRUE_VALUE,
  unescapeJsonPointerToken,
} from '../src/index.ts'

describe('raw-value distinctions and RFC 8259 validation', () => {
  it('distinguishes absent, null, empty string, zero, and false cleanly', () => {
    const emptyString = encodeStringValue('')
    const zero = encodeIntegerValue(0)
    const negativeZero = encodeIntegerValue(-0)

    expect(isAbsentValue(ABSENT_VALUE)).toBe(true)
    expect(isAbsentValue(NULL_VALUE)).toBe(false)
    expect(isAbsentValue(emptyString)).toBe(false)
    expect(isAbsentValue(zero)).toBe(false)
    expect(isAbsentValue(FALSE_VALUE)).toBe(false)

    expect(isNullValue(NULL_VALUE)).toBe(true)
    expect(isNullValue(parseRawJsonValue('  \n null \t '))).toBe(true)
    expect(isNullValue(ABSENT_VALUE)).toBe(false)
    expect(isNullValue(emptyString)).toBe(false)

    expect(isEmptyStringValue(emptyString)).toBe(true)
    expect(isEmptyStringValue(parseRawJsonValue(' "" '))).toBe(true)
    expect(isEmptyStringValue(ABSENT_VALUE)).toBe(false)
    expect(isEmptyStringValue(NULL_VALUE)).toBe(false)
    expect(isEmptyStringValue(encodeStringValue(' '))).toBe(false)

    expect(zero.raw).toBe('0')
    expect(negativeZero.raw).toBe('0')
    expect(classifyJsonKind(ABSENT_VALUE)).toBe('missing')
    expect(classifyJsonKind(NULL_VALUE)).toBe('null')
    expect(classifyJsonKind(emptyString)).toBe('string')
    expect(classifyJsonKind(zero)).toBe('number')
    expect(classifyJsonKind(FALSE_VALUE)).toBe('boolean')
    expect(classifyJsonKind(parseRawJsonValue('[]'))).toBe('array')
    expect(classifyJsonKind(parseRawJsonValue('{}'))).toBe('object')
  })

  it('checks container predicates without decoding', () => {
    const objectValue = parseRawJsonValue(' \t {"a":1}')
    const arrayValue = parseRawJsonValue('\n[1,2]')
    const stringValue = parseRawJsonValue('\r"hello"')

    expect(isObjectValue(objectValue)).toBe(true)
    expect(isArrayValue(objectValue)).toBe(false)
    expect(isArrayValue(arrayValue)).toBe(true)
    expect(isStringValue(stringValue)).toBe(true)
    expect(isStringValue(ABSENT_VALUE)).toBe(false)
  })

  it('preserves >53-bit integers and extreme exponents without float64 coercion', () => {
    const largeIntegerRaw = '9007199254740993'
    const largeIntegerValue = parseRawJsonValue(largeIntegerRaw)
    expect(largeIntegerValue.raw).toBe(largeIntegerRaw)
    expect(decodeInt64Value(largeIntegerValue)).toBe(9007199254740993n)

    const tinyExponentValue = parseRawJsonValue('1e-400')
    expect(tinyExponentValue.raw).toBe('1e-400')
    expect(classifyValueType(tinyExponentValue)).toBe('number')
    expect(classifyValueType(parseRawJsonValue('1.000'))).toBe('integer')
    expect(classifyValueType(parseRawJsonValue('1e2'))).toBe('integer')
    expect(classifyValueType(parseRawJsonValue('-0.0'))).toBe('integer')
    expect(classifyValueType(ABSENT_VALUE)).toBe('any')
    expect(isJsonTypeAssignable('integer', 'number')).toBe(true)
    expect(isJsonTypeAssignable('number', 'integer')).toBe(false)
  })

  it('rejects invalid RFC 8259 syntax', () => {
    const invalidInputs = [
      '',
      '   ',
      '{a:1}',
      '{"a":1,}',
      '[1,2,]',
      '01',
      '+1',
      '.5',
      '1.',
      '1e',
      'NaN',
      'Infinity',
      '"raw\nnewline"',
      '"bad\\x20"',
      '"bad\\u123"',
      'true false',
      '\u00a0null',
    ]
    for (const input of invalidInputs) {
      expect(() => parseRawJsonValue(input)).toThrow('invalid JSON value')
    }
  })

  it('encodes and decodes scalars strictly', () => {
    expect(decodeBooleanValue(encodeBooleanValue(true))).toBe(true)
    expect(decodeBooleanValue(encodeBooleanValue(false))).toBe(false)
    expect(() => decodeBooleanValue(NULL_VALUE)).toThrow()
    expect(() => decodeBooleanValue(ABSENT_VALUE)).toThrow()

    expect(decodeStringValue(encodeStringValue('plain-ascii'))).toBe('plain-ascii')
    expect(decodeStringValue(encodeStringValue('a<b&c>d\u2028\u2029😀'))).toBe(
      'a<b&c>d\u2028\u2029😀',
    )
    expect(() => decodeStringValue(NULL_VALUE)).toThrow()
    expect(() => decodeStringValue(ABSENT_VALUE)).toThrow()

    expect(encodeIntegerValue(INT64_MAX).raw).toBe('9223372036854775807')
    expect(encodeIntegerValue(INT64_MIN).raw).toBe('-9223372036854775808')
    expect(decodeInt64Value(encodeIntegerValue(INT64_MAX))).toBe(INT64_MAX)
    expect(decodeInt64Value(encodeIntegerValue(INT64_MIN))).toBe(INT64_MIN)
    expect(() => decodeInt64Value(parseRawJsonValue('9223372036854775808'))).toThrow(RangeError)
    expect(() => decodeInt64Value(parseRawJsonValue('-9223372036854775809'))).toThrow(RangeError)
    expect(() => decodeInt64Value(parseRawJsonValue('1.0'))).toThrow(RangeError)
    expect(() => decodeInt64Value(parseRawJsonValue('1e2'))).toThrow(RangeError)
    expect(() => decodeInt64Value(encodeStringValue('1'))).toThrow(RangeError)
    expect(() => encodeIntegerValue(1.5)).toThrow(RangeError)
    expect(() => encodeIntegerValue(Number.NaN)).toThrow(RangeError)
  })
})

describe('rational arithmetic and DoS bounds', () => {
  it('parses exact decimals, compares without float64 loss, and enforces 4096-digit guard', () => {
    expect(parseExactRational('1.000')).toEqual({ sign: 1, numerator: 1n, denominator: 1n })
    expect(parseExactRational('-0.0e5')).toEqual({ sign: 0, numerator: 0n, denominator: 1n })
    expect(parseExactRational('0.25')).toEqual({ sign: 1, numerator: 1n, denominator: 4n })
    expect(parseExactRational('1e-400')?.denominator).toBe(10n ** 400n)

    expect(isIntegralJsonNumber('1.000')).toBe(true)
    expect(isIntegralJsonNumber('1e2')).toBe(true)
    expect(isIntegralJsonNumber('1.5')).toBe(false)
    expect(isIntegralJsonNumber('1e-400')).toBe(false)
    expect(isLosslessInt64JsonNumber('9007199254740993')).toBe(true)
    expect(isLosslessInt64JsonNumber('1.0')).toBe(false)
    expect(isLosslessInt64JsonNumber('1e2')).toBe(false)
    expect(isLosslessInt64JsonNumber('9223372036854775808')).toBe(false)

    expect(compareExactNumbers('9007199254740992', '9007199254740993')).toBe(-1)
    expect(compareExactNumbers('1', '1.0')).toBe(0)
    expect(compareExactNumbers('1e0', '-0')).toBe(1)
    expect(compareExactNumbers('-0', '0.00')).toBe(0)
    expect(compareExactNumbers('-2', '-1.5')).toBe(-1)

    const tooLong = '9'.repeat(MAX_NUMERIC_CONVERSION_DIGITS + 1)
    expect(parseExactRational(tooLong)).toBeNull()
    expect(isIntegralJsonNumber(tooLong)).toBe(false)
    expect(compareExactNumbers(tooLong, '1')).toBeNull()
    expect(parseExactRational(`1e${MAX_NUMERIC_CONVERSION_DIGITS + 1}`)).toBeNull()
    expect(parseExactRational(`1e-${MAX_NUMERIC_CONVERSION_DIGITS + 1}`)).toBeNull()
    expect(parseExactRational(`0e${MAX_NUMERIC_CONVERSION_DIGITS + 1}`)).toBeNull()
  })

  it('normalizes stream numbers without expanding large exponents', () => {
    expect(normalizeStreamNumber('0.000')).toEqual({ coefficient: '0', exponent: '0' })
    expect(normalizeStreamNumber('-0e999999999999999999')).toEqual({
      coefficient: '0',
      exponent: '0',
    })
    expect(normalizeStreamNumber('1.2300e5')).toEqual({ coefficient: '123', exponent: '3' })
    expect(normalizeStreamNumber('0.00120')).toEqual({ coefficient: '12', exponent: '-4' })
    expect(normalizeStreamNumber('100.00')).toEqual({ coefficient: '1', exponent: '2' })
    expect(normalizeStreamNumber('1e-99999999999999999999999999')).toEqual({
      coefficient: '1',
      exponent: '-99999999999999999999999999',
    })
    expect(normalizeStreamNumber('-2.5e-10')).toEqual({ coefficient: '-25', exponent: '-11' })
    expect(normalizeStreamNumber('3.0e+2')).toEqual({ coefficient: '3', exponent: '2' })
  })
})

describe('scanner, duplicate keys, and semantic equality', () => {
  it('resolves duplicate keys last-key-wins in readJsonObject and preserves order in entries', () => {
    const value = parseRawJsonValue('{"b":1,"a":2,"b":3,"\\u0061":4}')
    const decodedObject = readJsonObject(value)
    expect(decodedObject).toEqual({
      b: { raw: '3' },
      a: { raw: '4' },
    })

    const entries = readJsonObjectEntriesPreservingOrder(value)
    expect(entries).toEqual([
      { key: 'b', rawKey: '"b"', value: { raw: '1' } },
      { key: 'a', rawKey: '"a"', value: { raw: '2' } },
      { key: 'b', rawKey: '"b"', value: { raw: '3' } },
      { key: 'a', rawKey: '"\\u0061"', value: { raw: '4' } },
    ])

    const protoObject = readJsonObject(parseRawJsonValue('{"__proto__":1}'))
    expect(Object.hasOwn(protoObject, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(protoObject, '__proto__')?.value).toEqual({ raw: '1' })
  })

  it('reads arrays preserving raw lexemes and rejects non-arrays', () => {
    const arrayValue = parseRawJsonValue('[1.00, 9007199254740993, "x"]')
    const items = readJsonArray(arrayValue)
    expect(items).toEqual([{ raw: '1.00' }, { raw: '9007199254740993' }, { raw: '"x"' }])
    expect(scanArrayMember(arrayValue, -1)).toBe(ABSENT_VALUE)
    expect(() => readJsonArray(NULL_VALUE)).toThrow('expected JSON array')
    expect(() => readJsonArray(ABSENT_VALUE)).toThrow('expected JSON array')
  })

  it('compares values semantically with exact numbers and order-independent objects', () => {
    expect(areValuesSemanticallyEqual(parseRawJsonValue('1'), parseRawJsonValue('1.0'))).toBe(true)
    expect(areValuesSemanticallyEqual(parseRawJsonValue('1e0'), parseRawJsonValue('1.000'))).toBe(
      true,
    )
    expect(areValuesSemanticallyEqual(parseRawJsonValue('-0'), parseRawJsonValue('0.0'))).toBe(true)
    expect(
      areValuesSemanticallyEqual(
        parseRawJsonValue('9007199254740992'),
        parseRawJsonValue('9007199254740993'),
      ),
    ).toBe(false)
    expect(
      areValuesSemanticallyEqual(
        parseRawJsonValue('{"b":1.0,"a":"\\u0041","b":2}'),
        parseRawJsonValue('{"a":"A","b":2e0}'),
      ),
    ).toBe(true)
    expect(areValuesSemanticallyEqual(parseRawJsonValue('[1,2]'), parseRawJsonValue('[2,1]'))).toBe(
      false,
    )
    expect(areValuesSemanticallyEqual(ABSENT_VALUE, NULL_VALUE)).toBe(false)
    expect(areValuesSemanticallyEqual(ABSENT_VALUE, ABSENT_VALUE)).toBe(true)
  })

  it('computes JSON tool snapshot suffix with byte prefix and token-level equality', () => {
    expect(computeJsonToolSnapshotSuffix('{"a":', '{"a":1}')).toBe('1}')
    expect(computeJsonToolSnapshotSuffix('{"a": 1, "a": 2}', '{"a":1,"a":2.0}')).toBe('')
    expect(areJsonToolTokensEqual('{"a":1,"b":2}', '{"b":2,"a":1}')).toBe(false)
    expect(areJsonToolTokensEqual('{"a":1,"a":2}', '{"a":2}')).toBe(false)
    expect(() => computeJsonToolSnapshotSuffix('{"a":1,"b":2}', '{"b":2,"a":1}')).toThrow(
      TOOL_SNAPSHOT_DIVERGED_ERROR,
    )
    expect(() => computeJsonToolSnapshotSuffix('{"a":1}', '{"a":2}')).toThrow(
      TOOL_SNAPSHOT_DIVERGED_ERROR,
    )
  })
})

describe('canonical JSON, UTF-8 sorting, and digests', () => {
  it('escapes HTML, control chars, and line separators like Go encoding/json', () => {
    expect(encodeGoCanonicalString('<tag>&\u2028\u2029')).toBe(
      '"\\u003ctag\\u003e\\u0026\\u2028\\u2029"',
    )
    expect(encodeGoCanonicalString('\b\f\n\r\t\u0001')).toBe('"\\b\\f\\n\\r\\t\\u0001"')
    expect(encodeGoCanonicalString('lone-\ud800-surrogate')).toBe('"lone-\\ufffd-surrogate"')
    expect(encodeGoCanonicalString('emoji-😀')).toBe('"emoji-😀"')

    const spaced = parseRawJsonValue(' { "x" : "<a&b>\u2028\u2029" , "y" : 1.000 } ')
    expect(compactJsonValue(spaced)).toBe('{"x":"\\u003ca\\u0026b\\u003e\\u2028\\u2029","y":1.000}')
    expect(() => compactJsonValue(ABSENT_VALUE)).toThrow(ABSENT_VALUE_OMISSION_ERROR)
  })

  it('sorts object keys by UTF-8 byte order (matching Go over UTF-16)', () => {
    // U+FFFD UTF-8 = EF BF BD; U+1F600 (😀) UTF-8 = F0 9F 98 80 (UTF-16 = D83D DE00).
    // UTF-16 would wrongly put 😀 before \uFFFD; UTF-8 puts \uFFFD before 😀.
    expect(compareUtf8Bytes('\uFFFD', '😀')).toBeLessThan(0)
    const encoded = encodeCanonicalObject({
      '😀': parseRawJsonValue('1'),
      '\uFFFD': parseRawJsonValue('2'),
      b: parseRawJsonValue('3'),
      a: parseRawJsonValue('4'),
    })
    expect(encoded.raw).toBe('{"a":4,"b":3,"\uFFFD":2,"😀":1}')
    expect(() => encodeCanonicalObject({ a: ABSENT_VALUE })).toThrow(ABSENT_VALUE_OMISSION_ERROR)
    expect(() => encodeCanonicalArray([TRUE_VALUE, ABSENT_VALUE])).toThrow(
      ABSENT_VALUE_OMISSION_ERROR,
    )
  })

  it('computes raw byte hash and semantic Go-framed json_digest', () => {
    const spacedDocument = parseRawJsonValue(' { "b" : 1.0 , "a" : "hi" } ')
    const equivalentDocument = parseRawJsonValue('{"a":"\\u0068i","b":1e0}')
    const differentDocument = parseRawJsonValue('{"a":"hi","b":1.0001}')

    const expectedRawHash = createHash('sha256').update(spacedDocument.raw, 'utf8').digest('hex')
    expect(hashRawValueBytes(spacedDocument)).toBe(expectedRawHash)
    expect(hashRawValueBytes(spacedDocument)).not.toBe(hashRawValueBytes(equivalentDocument))

    expect(hashSemanticJsonDigest(spacedDocument)).toBe(hashSemanticJsonDigest(equivalentDocument))
    expect(hashSemanticJsonDigest(spacedDocument)).not.toBe(
      hashSemanticJsonDigest(differentDocument),
    )
    expect(hashSemanticJsonDigest(NULL_VALUE)).not.toBe(
      hashSemanticJsonDigest(encodeStringValue('null')),
    )
    expect(hashSemanticJsonDigest(encodeIntegerValue(0))).not.toBe(
      hashSemanticJsonDigest(FALSE_VALUE),
    )
    expect(() => hashSemanticJsonDigest(ABSENT_VALUE)).toThrow(ABSENT_VALUE_OMISSION_ERROR)
  })
})

describe('RFC 6901 JSON Pointer', () => {
  it('escapes, unescapes, parses, and joins pointer tokens', () => {
    expect(escapeJsonPointerToken('a/b~c')).toBe('a~1b~0c')
    expect(unescapeJsonPointerToken('a~1b~0c')).toBe('a/b~c')
    expect(() => unescapeJsonPointerToken('bad~2')).toThrow()
    expect(parseJsonPointer('')).toEqual([])
    expect(parseJsonPointer('/a~1b/c~0d/0')).toEqual(['a/b', 'c~d', '0'])
    expect(() => parseJsonPointer('relative')).toThrow()
    expect(joinJsonPointers('/root', ['a/b', 'c~d'])).toBe('/root/a~1b/c~0d')
  })

  it('reads, sets, and deletes values immutably with strict array index checks', () => {
    const document = parseRawJsonValue('{"a/b":{"c~d":[10,20,30]},"x":1}')

    expect(readValueAtPointer(document, '')).toBe(document)
    expect(readValueAtPointer(document, '/a~1b/c~0d/1')).toEqual({ raw: '20' })
    expect(readValueAtPointer(document, '/missing/deep/path')).toBe(ABSENT_VALUE)
    expect(readValueAtPointer(document, '/a~1b/c~0d/99')).toBe(ABSENT_VALUE)
    expect(() => readValueAtPointer(document, '/a~1b/c~0d/01')).toThrow(
      'invalid array index in JSON pointer',
    )
    expect(() => readValueAtPointer(document, '/a~1b/c~0d/-')).toThrow(
      'invalid array index in JSON pointer',
    )
    expect(() => readValueAtPointer(document, '/x/y')).toThrow('JSON pointer traverses a scalar')

    const updated = setValueAtPointer(document, '/a~1b/c~0d/1', parseRawJsonValue('200.0'))
    expect(readValueAtPointer(updated, '/a~1b/c~0d/1')).toEqual({ raw: '200.0' })
    expect(readValueAtPointer(document, '/a~1b/c~0d/1')).toEqual({ raw: '20' })
    expect(() => setValueAtPointer(document, '/x', ABSENT_VALUE)).toThrow(
      ABSENT_VALUE_OMISSION_ERROR,
    )
    expect(() => setValueAtPointer(document, '/missing/child', TRUE_VALUE)).toThrow()

    const deleted = deleteValueAtPointer(document, '/a~1b/c~0d/1')
    expect(readValueAtPointer(deleted, '/a~1b/c~0d')).toEqual({ raw: '[10,30]' })
    expect(deleteValueAtPointer(document, '/missing/path')).toBe(document)
    expect(deleteValueAtPointer(document, '')).toBe(ABSENT_VALUE)
  })
})

describe('JsonOutputNode deferred builder', () => {
  it('omits absent fields/items and preserves direct root leaf spelling unless embedded', () => {
    const spacedLeaf = parseRawJsonValue('  "<x>"  ')
    expect(renderJsonOutput(createJsonLeaf(spacedLeaf)).raw).toBe('  "<x>"  ')
    expect(renderJsonOutput(createJsonLeaf(spacedLeaf, true)).raw).toBe('"\\u003cx\\u003e"')
    expect(() => renderJsonOutput(createJsonLeaf(ABSENT_VALUE))).toThrow(
      ABSENT_VALUE_OMISSION_ERROR,
    )

    const output = createJsonObjectOutput({
      z: createJsonLeaf(ABSENT_VALUE),
      b: createJsonArrayOutput([
        createJsonLeaf(ABSENT_VALUE),
        createJsonLeaf(parseRawJsonValue(' 1.00 ')),
        createJsonLeaf(spacedLeaf),
      ]),
      a: createJsonLeaf(NULL_VALUE),
    })
    expect(renderJsonOutput(output).raw).toBe('{"a":null,"b":[1.00,"\\u003cx\\u003e"]}')

    const entryOutput = createJsonObjectOutput([
      { key: 'a', value: createJsonLeaf(TRUE_VALUE) },
      { key: 'a', value: createJsonLeaf(ABSENT_VALUE) },
      { key: 'b', value: createJsonLeaf(FALSE_VALUE) },
    ])
    expect(renderJsonOutput(entryOutput).raw).toBe('{"b":false}')
  })
})
