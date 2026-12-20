/**
 * Streaming SSE and NDJSON frame readers matching Go `protocol.ReadFrames` and
 * `internal/eventstream/sse.go`, including the 4-byte trailing blank-line EOF
 * guard rejecting truncated SSE streams without a double newline terminator.
 */

import { createStreamError, IssueCode, type Limits, type ProtocolError } from '../core/index.ts'
import type { ProtocolOperationSpec } from '../spec/index.ts'
import { type JsonValue, parseRawJsonValue } from '../value/index.ts'
import { formatUnknownErrorMessage } from './errors.ts'
import { TRANSPORT_NDJSON, TRANSPORT_SSE } from './http-request.ts'

const SSE_TAIL_CAPACITY = 4
const BYTE_CR = 0x0d
const BYTE_LF = 0x0a
const BYTE_BOM_0 = 0xef
const BYTE_BOM_1 = 0xbb
const BYTE_BOM_2 = 0xbf
const SSE_BOM_LENGTH = 3
const SINGLE_TERMINATOR_BYTES = 1
const CRLF_TERMINATOR_BYTES = 2
const SSE_FIELD_DATA = 'data'
const SSE_FIELD_EVENT = 'event'
const SSE_FIELD_ID = 'id'
const SSE_COMMENT_PREFIX = ':'
const SSE_LEADING_SPACE = ' '
const NUL_CHAR = '\0'
const ROOT_ISSUE_PATH = '/'
const INCOMPLETE_SSE_ERROR_NAME = 'IncompleteSseError'
const INCOMPLETE_SSE_MESSAGE = 'upstream ended with an incomplete SSE frame'
const FRAME_STAGE = 'transport.frame'

/** Shared non-fatal UTF-8 decoder for transport bodies and streaming frames. */
export const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })

/** Concatenate a list of byte chunks whose combined size is `totalBytes`. */
export function mergeByteChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) {
    const [only] = chunks
    if (only !== undefined) return only
  }
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/** Cancel and release a stream reader without propagating cleanup errors. */
export async function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // Ignore cancellation errors after terminal frame, EOF, or abort.
  }
  reader.releaseLock()
}

/** Carrier metadata passed alongside each decoded streaming JSON frame. */
export interface ProtocolFrameContext {
  readonly eventName: string
  readonly eventId: string
}

/** Async or synchronous consumer callback invoked for each decoded JSON frame. */
export type ProtocolFrameCallback = (
  frame: JsonValue,
  context: ProtocolFrameContext,
) => Promise<void> | void

/** Error raised when an SSE stream reaches EOF without a final blank-line delimiter. */
export class IncompleteSseError extends Error {
  constructor() {
    super(INCOMPLETE_SSE_MESSAGE)
    this.name = INCOMPLETE_SSE_ERROR_NAME
  }
}

/**
 * Retains only the last four raw wire bytes of an SSE stream to verify at EOF
 * that the final event ended with two consecutive line endings (`\n\n`,
 * `\r\n\r\n`, `\r\r`, `\n\r\n`, etc.) rather than a truncated single newline.
 */
export class CompleteSseGuard {
  private readonly tail = new Uint8Array(SSE_TAIL_CAPACITY)
  private used = 0

  /** Record raw wire bytes received from the upstream reader. */
  push(chunk: Uint8Array): void {
    const length = chunk.byteLength
    if (length === 0) return
    if (length >= SSE_TAIL_CAPACITY) {
      this.tail.set(chunk.subarray(length - SSE_TAIL_CAPACITY))
      this.used = SSE_TAIL_CAPACITY
      return
    }
    const keep = Math.min(this.used, SSE_TAIL_CAPACITY - length)
    if (keep > 0) {
      this.tail.copyWithin(0, this.used - keep, this.used)
    }
    this.tail.set(chunk, keep)
    this.used = keep + length
  }

  /** Return `true` for empty streams or streams ending with a blank-line terminator. */
  hasCompleteEnding(): boolean {
    if (this.used === 0) return true
    let end = this.used
    if (
      end >= CRLF_TERMINATOR_BYTES &&
      this.tail[end - CRLF_TERMINATOR_BYTES] === BYTE_CR &&
      this.tail[end - SINGLE_TERMINATOR_BYTES] === BYTE_LF
    ) {
      end -= CRLF_TERMINATOR_BYTES
    } else if (
      this.tail[end - SINGLE_TERMINATOR_BYTES] === BYTE_LF ||
      this.tail[end - SINGLE_TERMINATOR_BYTES] === BYTE_CR
    ) {
      end -= SINGLE_TERMINATOR_BYTES
    } else {
      return false
    }
    if (end === 0) return false
    const previous = this.tail[end - 1]
    return previous === BYTE_LF || previous === BYTE_CR
  }
}

/** Extract declared `framing.done` marker strings from an operation spec. */
export function extractFramingDoneMarkers(operation: ProtocolOperationSpec): readonly string[] {
  const rawDone = operation.framing?.done
  if (!Array.isArray(rawDone)) return []
  const markers: string[] = []
  for (const item of rawDone) {
    if (typeof item === 'string' && item.length > 0) {
      markers.push(item)
    }
  }
  return markers
}

/** Extract declared `framing.idleMillis` positive override from an operation spec. */
export function extractFramingIdleMs(operation: ProtocolOperationSpec): number | undefined {
  const rawIdle = operation.framing?.idleMillis
  if (typeof rawIdle === 'number' && Number.isFinite(rawIdle) && rawIdle > 0) {
    return rawIdle
  }
  return undefined
}

function createFrameLimitError(limitBytes: number): ProtocolError {
  return createStreamError(
    IssueCode.LIMIT_EXCEEDED,
    ROOT_ISSUE_PATH,
    `response_frame exceeded bytes limit (${limitBytes})`,
    {
      stage: FRAME_STAGE,
      suggestion: 'Increase bufferBytes limit or reduce upstream event payload size.',
    },
  )
}

class ByteLineBuffer {
  private chunks: Uint8Array[] = []
  private totalBytes = 0

  get byteLength(): number {
    return this.totalBytes
  }

  append(slice: Uint8Array): void {
    if (slice.byteLength === 0) return
    this.chunks.push(slice.slice())
    this.totalBytes += slice.byteLength
  }

  drain(): Uint8Array {
    const drained = mergeByteChunks(this.chunks, this.totalBytes)
    this.chunks = []
    this.totalBytes = 0
    return drained
  }
}

interface LineScanCallbacks {
  readonly onChunk?: (chunk: Uint8Array) => void
  readonly onSlice: (slice: Uint8Array) => void
  readonly onLineEnd: (terminatorBytes: number) => Promise<boolean>
}

interface LineScanResult {
  readonly isDone: boolean
  readonly hasPendingCr: boolean
}

function stripUtf8Bom(bytes: Uint8Array): Uint8Array {
  if (
    bytes.byteLength >= SSE_BOM_LENGTH &&
    bytes[0] === BYTE_BOM_0 &&
    bytes[1] === BYTE_BOM_1 &&
    bytes[2] === BYTE_BOM_2
  ) {
    return bytes.subarray(SSE_BOM_LENGTH)
  }
  return bytes
}

function parseSseField(
  line: string,
): { readonly field: string; readonly value: string } | undefined {
  if (line.startsWith(SSE_COMMENT_PREFIX)) return undefined
  const colonIndex = line.indexOf(SSE_COMMENT_PREFIX)
  if (colonIndex === -1) {
    return { field: line, value: '' }
  }
  const field = line.slice(0, colonIndex)
  const rawValue = line.slice(colonIndex + 1)
  const value = rawValue.startsWith(SSE_LEADING_SPACE) ? rawValue.slice(1) : rawValue
  return { field, value }
}

async function emitJsonFrame(
  rawText: string,
  context: ProtocolFrameContext,
  doneMarkers: readonly string[],
  onFrame: ProtocolFrameCallback,
): Promise<boolean> {
  if (doneMarkers.includes(rawText)) {
    return true
  }
  let parsed: JsonValue
  try {
    parsed = parseRawJsonValue(rawText)
  } catch (error) {
    throw new Error(`invalid upstream event JSON: ${formatUnknownErrorMessage(error)}`)
  }
  await onFrame(parsed, context)
  return false
}

async function scanChunkLines(
  chunk: Uint8Array,
  initialStart: number,
  callbacks: LineScanCallbacks,
): Promise<LineScanResult> {
  let sliceStart = initialStart
  for (let index = initialStart; index < chunk.byteLength; index += 1) {
    const byte = chunk[index]
    if (byte !== BYTE_LF && byte !== BYTE_CR) continue

    if (index > sliceStart) {
      callbacks.onSlice(chunk.subarray(sliceStart, index))
    }
    sliceStart = index + 1
    if (byte === BYTE_CR && sliceStart >= chunk.byteLength) {
      return { isDone: false, hasPendingCr: true }
    }
    const hasLfPair = byte === BYTE_CR && chunk[sliceStart] === BYTE_LF
    if (hasLfPair) {
      index += 1
      sliceStart = index + 1
    }
    const terminatorBytes = hasLfPair ? CRLF_TERMINATOR_BYTES : SINGLE_TERMINATOR_BYTES
    if (await callbacks.onLineEnd(terminatorBytes)) {
      return { isDone: true, hasPendingCr: false }
    }
  }
  if (sliceStart < chunk.byteLength) {
    callbacks.onSlice(chunk.subarray(sliceStart))
  }
  return { isDone: false, hasPendingCr: false }
}

async function scanStreamLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  callbacks: LineScanCallbacks,
  signal?: AbortSignal,
): Promise<LineScanResult> {
  let hasPendingCr = false
  while (true) {
    signal?.throwIfAborted()
    const { done, value: chunk } = await reader.read()
    signal?.throwIfAborted()
    if (done) return { isDone: false, hasPendingCr }
    if (!chunk || chunk.byteLength === 0) continue

    callbacks.onChunk?.(chunk)
    let sliceStart = 0
    if (hasPendingCr) {
      hasPendingCr = false
      const hasLfPair = chunk[0] === BYTE_LF
      if (hasLfPair) sliceStart = 1
      const terminatorBytes = hasLfPair ? CRLF_TERMINATOR_BYTES : SINGLE_TERMINATOR_BYTES
      if (await callbacks.onLineEnd(terminatorBytes)) {
        return { isDone: true, hasPendingCr: false }
      }
    }

    const chunkResult = await scanChunkLines(chunk, sliceStart, callbacks)
    if (chunkResult.isDone) return chunkResult
    hasPendingCr = chunkResult.hasPendingCr
  }
}

async function readSseFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limitBytes: number,
  doneMarkers: readonly string[],
  onFrame: ProtocolFrameCallback,
  signal?: AbortSignal,
): Promise<void> {
  const tailGuard = new CompleteSseGuard()
  const lineBuffer = new ByteLineBuffer()
  let eventBytes = 0
  let eventName = ''
  let eventId = ''
  let dataLines: string[] = []
  let hasDataField = false
  let isFirstLine = true

  const chargeEventBytes = (count: number): void => {
    eventBytes += count
    if (eventBytes > limitBytes) {
      throw createFrameLimitError(limitBytes)
    }
  }

  const handleLine = async (rawLine: Uint8Array, terminatorBytes: number): Promise<boolean> => {
    chargeEventBytes(terminatorBytes)
    let lineBytes = rawLine
    if (isFirstLine) {
      isFirstLine = false
      lineBytes = stripUtf8Bom(lineBytes)
    }
    if (lineBytes.byteLength === 0) {
      eventBytes = 0
      const pendingName = eventName
      const pendingId = eventId
      const shouldDispatch = hasDataField
      const payload = shouldDispatch ? dataLines.join('\n') : ''
      eventName = ''
      dataLines = []
      hasDataField = false
      if (shouldDispatch && payload !== '') {
        return emitJsonFrame(
          payload,
          { eventName: pendingName, eventId: pendingId },
          doneMarkers,
          onFrame,
        )
      }
      return false
    }
    const parsed = parseSseField(UTF8_DECODER.decode(lineBytes))
    if (parsed === undefined) return false
    if (parsed.field === SSE_FIELD_DATA) {
      dataLines.push(parsed.value)
      hasDataField = true
    } else if (parsed.field === SSE_FIELD_EVENT) {
      eventName = parsed.value
    } else if (parsed.field === SSE_FIELD_ID && !parsed.value.includes(NUL_CHAR)) {
      eventId = parsed.value
    }
    return false
  }

  const scanResult = await scanStreamLines(
    reader,
    {
      onChunk: (chunk) => tailGuard.push(chunk),
      onSlice: (slice) => {
        chargeEventBytes(slice.byteLength)
        lineBuffer.append(slice)
      },
      onLineEnd: (terminatorBytes) => handleLine(lineBuffer.drain(), terminatorBytes),
    },
    signal,
  )
  if (scanResult.isDone) return
  if (!tailGuard.hasCompleteEnding()) {
    throw new IncompleteSseError()
  }
  if (scanResult.hasPendingCr) {
    await handleLine(lineBuffer.drain(), SINGLE_TERMINATOR_BYTES)
  }
}

async function readNdjsonFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limitBytes: number,
  doneMarkers: readonly string[],
  onFrame: ProtocolFrameCallback,
  signal?: AbortSignal,
): Promise<void> {
  const lineBuffer = new ByteLineBuffer()
  const emptyContext: ProtocolFrameContext = { eventName: '', eventId: '' }

  const flushLine = async (): Promise<boolean> => {
    const rawLine = lineBuffer.drain()
    if (rawLine.byteLength === 0) return false
    const decodedText = UTF8_DECODER.decode(rawLine)
    if (decodedText.trim().length === 0) return false
    return emitJsonFrame(decodedText, emptyContext, doneMarkers, onFrame)
  }

  const scanResult = await scanStreamLines(
    reader,
    {
      onSlice: (slice) => {
        if (lineBuffer.byteLength + slice.byteLength > limitBytes) {
          throw createFrameLimitError(limitBytes)
        }
        lineBuffer.append(slice)
      },
      onLineEnd: () => flushLine(),
    },
    signal,
  )
  if (!scanResult.isDone) {
    await flushLine()
  }
}

/**
 * Consume fragmented SSE or NDJSON frames from `stream`, enforcing
 * `limits.bufferBytes`, draining until an explicit `framing.done` marker (so
 * late usage frames are preserved), and rejecting truncated SSE streams at EOF.
 */
export async function readProtocolFrames(
  stream: ReadableStream<Uint8Array>,
  operation: ProtocolOperationSpec,
  limits: Limits,
  onFrame: ProtocolFrameCallback,
  signal?: AbortSignal,
): Promise<void> {
  if (operation.transport !== TRANSPORT_SSE && operation.transport !== TRANSPORT_NDJSON) {
    throw new Error('operation is not an HTTP event stream')
  }
  if (limits.bufferBytes <= 0) {
    throw new Error('stream frame limit must be positive')
  }
  const doneMarkers = extractFramingDoneMarkers(operation)
  const reader = stream.getReader()
  try {
    if (operation.transport === TRANSPORT_SSE) {
      await readSseFrames(reader, limits.bufferBytes, doneMarkers, onFrame, signal)
    } else {
      await readNdjsonFrames(reader, limits.bufferBytes, doneMarkers, onFrame, signal)
    }
  } finally {
    await cancelReaderSafely(reader)
  }
}
