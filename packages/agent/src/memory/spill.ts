import { createHash, randomBytes } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  utimes,
} from 'node:fs/promises'
import path from 'node:path'
import { ElysiaError, ErrorDomain, isPathInsideRoot } from '@elysia-ai/kernel'
import { z } from 'zod'
import { MAX_SPILL_PREVIEW_CHARS } from '../session/projection.ts'
import { generateUuidV7 } from '../session/store.ts'
import type { SpillLocator } from '../session/types.ts'

/** Default UTF-8 byte threshold above which tool outputs spill to disk (16 KiB). */
export const DEFAULT_SPILL_THRESHOLD_BYTES = 16_384

/** Default inline character budget for the truncated preview stored in `agent_events`. */
export const DEFAULT_SPILL_PREVIEW_CHARS = MAX_SPILL_PREVIEW_CHARS

/** Default byte page size returned by {@link SpillStore.readSlice}. */
export const DEFAULT_SPILL_READ_BYTES = 8_192

/** Maximum byte page size permitted by {@link SpillStore.readSlice} (64 KiB). */
export const MAX_SPILL_READ_BYTES = 65_536

/** Default spill retention TTL before housekeeping cleanup (14 days in milliseconds). */
export const DEFAULT_SPILL_TTL_MS = 14 * 24 * 60 * 60 * 1_000

/** Minimum configurable spill threshold in bytes (1 KiB). */
export const MIN_SPILL_THRESHOLD_BYTES = 1_024

/** Maximum configurable spill threshold in bytes (1 MiB). */
export const MAX_SPILL_THRESHOLD_BYTES = 1_048_576

/** Fallback marker appended to degraded inline previews when disk spill writing fails. */
export const SPILL_WRITE_FAILED_MARKER = '[SPILL_WRITE_FAILED]'

const MIN_PREVIEW_CHARS = 200
const MAX_PREVIEW_CHARS = 8_000
const SPILL_FILE_EXTENSION = '.txt'
const SPILL_TEMP_RANDOM_BYTES = 6
const READ_ONLY_FILE_MODE = 0o444
const WRITABLE_FILE_MODE = 0o600
const UTF8_ENCODING = 'utf8'
const SHA256_ALGORITHM = 'sha256'
const HEX_ENCODING = 'hex'
const POSIX_SEPARATOR = '/'
const MONTH_DIR_PAD_WIDTH = 2
const MONTH_OFFSET = 1
const STREAM_HASH_CHUNK_BYTES = 16_384
const UTF8_CONTINUATION_MASK = 0xc0
const UTF8_CONTINUATION_VALUE = 0x80
const UTF8_TWO_BYTE_MASK = 0xe0
const UTF8_TWO_BYTE_VALUE = 0xc0
const UTF8_THREE_BYTE_MASK = 0xf0
const UTF8_THREE_BYTE_VALUE = 0xe0
const UTF8_FOUR_BYTE_MASK = 0xf8
const UTF8_FOUR_BYTE_VALUE = 0xf0
const UTF8_TWO_BYTE_LENGTH = 2
const UTF8_THREE_BYTE_LENGTH = 3
const UTF8_FOUR_BYTE_LENGTH = 4
const UTF8_MAX_SEQUENCE_BYTES = 4
const UUID_V7_TIMESTAMP_HEX_LEN = 12
const HEX_RADIX = 16

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_INTERNAL_ERROR = 500

const SAFE_SPILL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MONTH_DIR_PATTERN = /^\d{4}-\d{2}$/
const SAFE_REL_PATH_PATTERN =
  /^\d{4}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.txt$/i

/**
 * Authoritative `AGENT_SPILL_*` error codes emitted by {@link SpillStore}.
 */
export const SpillErrorCode = {
  /** Target spill path or ID attempted directory traversal, absolute pathing, or symlink escape. */
  PATH_TRAVERSAL: 'AGENT_SPILL_PATH_TRAVERSAL',
  /** Target spill file does not exist under the configured spill root directory. */
  NOT_FOUND: 'AGENT_SPILL_NOT_FOUND',
  /** Stored spill bytes did not match the expected SHA-256 integrity digest. */
  INTEGRITY_MISMATCH: 'AGENT_SPILL_INTEGRITY_MISMATCH',
  /** Underlying filesystem error prevented persisting the immutable spill file. */
  WRITE_FAILED: 'AGENT_SPILL_WRITE_FAILED',
  /** Pagination offset or byte limit was negative, non-finite, or out of bounds. */
  INVALID_RANGE: 'AGENT_SPILL_INVALID_RANGE',
} as const

/** Union of all valid {@link SpillErrorCode} values. */
export type SpillErrorCode = (typeof SpillErrorCode)[keyof typeof SpillErrorCode]

/**
 * Zod v4 configuration schema governing spill thresholds, previews, and TTL cleanup.
 */
export const SpillConfigSchema = z
  .object({
    spillThresholdBytes: z
      .number()
      .int()
      .min(MIN_SPILL_THRESHOLD_BYTES)
      .max(MAX_SPILL_THRESHOLD_BYTES)
      .default(DEFAULT_SPILL_THRESHOLD_BYTES),
    spillPreviewChars: z
      .number()
      .int()
      .min(MIN_PREVIEW_CHARS)
      .max(MAX_PREVIEW_CHARS)
      .default(DEFAULT_SPILL_PREVIEW_CHARS),
    ttlMs: z.number().int().min(1).default(DEFAULT_SPILL_TTL_MS),
  })
  .strict()

/** Parsed spill configuration inferred from {@link SpillConfigSchema}. */
export type SpillConfig = z.infer<typeof SpillConfigSchema>

/**
 * Minimal logger interface accepted by {@link SpillStore} for degraded disk failure alerts.
 */
export interface SpillLogger {
  warn(details: unknown, message?: string): void
  error(details: unknown, message?: string): void
}

/**
 * Construction options for {@link SpillStore}.
 */
export interface SpillStoreOptions {
  /** Absolute or relative root directory corresponding to `data/spills/`. */
  readonly rootDir: string
  /** UTF-8 byte threshold above which outputs spill to disk (defaults to `16_384`). */
  readonly thresholdBytes?: number
  /** Maximum inline preview length in characters (defaults to `2_000`). */
  readonly previewChars?: number
  /** Default TTL in milliseconds used by {@link SpillStore.cleanupExpired} (defaults to 14 days). */
  readonly ttlMs?: number
  /** Optional structured logger reporting disk I/O degradation events. */
  readonly logger?: SpillLogger
  /** Optional injectable wall-clock returning UTC milliseconds. */
  readonly now?: () => number
}

/**
 * Compact immutable handle returned after persisting an oversized output under `data/spills/`.
 */
export interface SpillWriteResult {
  /** Canonical UUIDv7 spill identifier. */
  readonly spillId: string
  /** Exact UTF-8 byte size of the immutable spill file. */
  readonly byteLength: number
  /** Clamped inline preview safe to persist inside `agent_events.payload_json`. */
  readonly preview: string
  /** Relative POSIX path under the spill root (`<yyyy-mm>/<spillId>.txt`). */
  readonly path: string
  /** Lowercase 64-character SHA-256 hex digest of the stored bytes. */
  readonly sha256: string
  /** Standard {@link SpillLocator} aligned with `ToolResultPayload.spill` and `deriveMessages()`. */
  readonly locator: SpillLocator
  /** UTC millisecond timestamp when the spill file was created. */
  readonly createdAt: number
}

/**
 * Outcome returned by {@link SpillStore.captureOutput} deciding inline vs spilled vs degraded output.
 */
export type SpillCaptureResult =
  | {
      readonly isSpilled: false
      readonly isDegraded: false
      readonly content: string
      readonly byteLength: number
    }
  | ({
      readonly isSpilled: true
      readonly isDegraded: false
    } & SpillWriteResult)
  | {
      readonly isSpilled: false
      readonly isDegraded: true
      readonly preview: string
      readonly byteLength: number
      readonly errorMessage: string
    }

/**
 * Target selector accepted by {@link SpillStore.readSlice} and {@link SpillStore.verifyIntegrity}.
 */
export interface SpillReadTarget {
  /** Relative POSIX path (`<yyyy-mm>/<spillId>.txt`) returned by {@link SpillWriteResult.path}. */
  readonly path?: string
  /** Canonical UUIDv7 spill identifier returned by {@link SpillWriteResult.spillId}. */
  readonly spillId?: string
}

/**
 * Pagination and integrity options accepted by {@link SpillStore.readSlice}.
 */
export interface SpillReadOptions {
  /** Starting UTF-8 byte offset within the spill file (defaults to `0`). */
  readonly offsetBytes?: number
  /** Maximum byte budget for this page (defaults to `8_192`, capped at `65_536`). */
  readonly maxBytes?: number
  /** Optional expected SHA-256 hex digest verified against the full spill file before returning. */
  readonly expectedSha256?: string
}

/**
 * Single UTF-8-aligned page returned by {@link SpillStore.readSlice}.
 */
export interface SpillReadResult {
  readonly spillId: string
  readonly path: string
  readonly content: string
  readonly offsetBytes: number
  readonly bytesRead: number
  readonly totalBytes: number
  readonly nextOffsetBytes: number | null
  readonly hasMore: boolean
}

/**
 * Options configuring {@link SpillStore.cleanupExpired}.
 */
export interface SpillCleanupOptions {
  /** Override retention TTL in milliseconds (defaults to the store's configured `ttlMs`). */
  readonly ttlMs?: number
  /** Set of spill IDs currently referenced by active Turns that must never be deleted. */
  readonly activeSpillIds?: ReadonlySet<string>
  /** Override current UTC timestamp in milliseconds for deterministic cleanup evaluation. */
  readonly nowMs?: number
}

/**
 * Summary report returned by {@link SpillStore.cleanupExpired}.
 */
export interface SpillCleanupReport {
  readonly deletedCount: number
  readonly skippedActiveCount: number
  readonly retainedCount: number
  readonly deletedIds: readonly string[]
}

function createSpillError(
  code: SpillErrorCode,
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus,
    retryable: false,
    details,
    cause,
  })
}

function formatYearMonthUtc(timestampMs: number): string {
  const date = new Date(timestampMs)
  const year = String(date.getUTCFullYear())
  const month = String(date.getUTCMonth() + MONTH_OFFSET).padStart(MONTH_DIR_PAD_WIDTH, '0')
  return `${year}-${month}`
}

function extractYearMonthFromUuidV7(spillId: string): string | null {
  if (!UUID_V7_PATTERN.test(spillId)) return null
  const compactHex = spillId.replaceAll('-', '').slice(0, UUID_V7_TIMESTAMP_HEX_LEN)
  const timestampMs = Number.parseInt(compactHex, HEX_RADIX)
  if (!Number.isFinite(timestampMs) || timestampMs < 0) return null
  return formatYearMonthUtc(timestampMs)
}

function computeSha256Hex(buffer: Uint8Array): string {
  return createHash(SHA256_ALGORITHM).update(buffer).digest(HEX_ENCODING)
}

function buildSpillPreview(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content
  return content.slice(0, maxChars)
}

function getUtf8LeadByteLength(leadByte: number): number {
  if ((leadByte & UTF8_TWO_BYTE_MASK) === UTF8_TWO_BYTE_VALUE) return UTF8_TWO_BYTE_LENGTH
  if ((leadByte & UTF8_THREE_BYTE_MASK) === UTF8_THREE_BYTE_VALUE) return UTF8_THREE_BYTE_LENGTH
  if ((leadByte & UTF8_FOUR_BYTE_MASK) === UTF8_FOUR_BYTE_VALUE) return UTF8_FOUR_BYTE_LENGTH
  return 1
}

function computeCleanUtf8SliceEnd(
  buffer: Uint8Array,
  bytesRead: number,
  isEndOfFile: boolean,
): number {
  if (isEndOfFile || bytesRead === 0) {
    return bytesRead
  }
  let leadIndex = bytesRead - 1
  const minScanIndex = Math.max(0, bytesRead - UTF8_MAX_SEQUENCE_BYTES)
  while (
    leadIndex > minScanIndex &&
    ((buffer[leadIndex] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_VALUE
  ) {
    leadIndex -= 1
  }
  const leadByte = buffer[leadIndex] ?? 0
  if ((leadByte & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_VALUE) {
    return bytesRead
  }
  const expectedLength = getUtf8LeadByteLength(leadByte)
  const availableLength = bytesRead - leadIndex
  return availableLength < expectedLength && leadIndex > 0 ? leadIndex : bytesRead
}

function validateSafeRelPath(rawRelPath: string): {
  readonly relPath: string
  readonly spillId: string
} {
  if (
    rawRelPath.includes('\0') ||
    rawRelPath.includes('\\') ||
    path.isAbsolute(rawRelPath) ||
    !SAFE_REL_PATH_PATTERN.test(rawRelPath)
  ) {
    throw createSpillError(
      SpillErrorCode.PATH_TRAVERSAL,
      `Invalid spill relative path "${rawRelPath}"`,
      HTTP_STATUS_BAD_REQUEST,
      { relPath: rawRelPath },
    )
  }
  const fileName = rawRelPath.slice(rawRelPath.indexOf(POSIX_SEPARATOR) + 1)
  const spillId = fileName.slice(0, -SPILL_FILE_EXTENSION.length)
  return { relPath: rawRelPath, spillId }
}

function validateSafeSpillId(rawSpillId: string): string {
  if (rawSpillId.includes('\0') || !SAFE_SPILL_ID_PATTERN.test(rawSpillId)) {
    throw createSpillError(
      SpillErrorCode.PATH_TRAVERSAL,
      `Invalid spill identifier "${rawSpillId}"`,
      HTTP_STATUS_BAD_REQUEST,
      { spillId: rawSpillId },
    )
  }
  return rawSpillId
}

function validateReadRange(
  offsetBytes: number,
  maxBytes: number,
): { readonly offsetBytes: number; readonly maxBytes: number } {
  if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
    throw createSpillError(
      SpillErrorCode.INVALID_RANGE,
      `Spill offsetBytes must be a non-negative integer, received ${String(offsetBytes)}`,
      HTTP_STATUS_BAD_REQUEST,
      { offsetBytes },
    )
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw createSpillError(
      SpillErrorCode.INVALID_RANGE,
      `Spill maxBytes must be a positive integer, received ${String(maxBytes)}`,
      HTTP_STATUS_BAD_REQUEST,
      { maxBytes },
    )
  }
  return { offsetBytes, maxBytes: Math.min(maxBytes, MAX_SPILL_READ_BYTES) }
}

async function readFileChunkAtOffset(
  filePath: string,
  offsetBytes: number,
  maxBytes: number,
): Promise<{ readonly buffer: Buffer; readonly bytesRead: number }> {
  const buffer = Buffer.allocUnsafe(maxBytes)
  const handle = await open(filePath, 'r')
  try {
    const readResult = await handle.read(buffer, 0, maxBytes, offsetBytes)
    return { buffer, bytesRead: readResult.bytesRead }
  } finally {
    await handle.close()
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash(SHA256_ALGORITHM)
  const handle = await open(filePath, 'r')
  try {
    const chunk = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES)
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
    }
    return hash.digest(HEX_ENCODING)
  } finally {
    await handle.close()
  }
}

async function assertPathConfinedNoSymlink(
  rootDir: string,
  candidateAbsolutePath: string,
): Promise<{ readonly realFilePath: string; readonly byteSize: number }> {
  if (!isPathInsideRoot(candidateAbsolutePath, rootDir)) {
    throw createSpillError(
      SpillErrorCode.PATH_TRAVERSAL,
      'Resolved spill path escapes configured spill root directory',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  let linkStats: Awaited<ReturnType<typeof lstat>>
  try {
    linkStats = await lstat(candidateAbsolutePath)
  } catch (error: unknown) {
    throw createSpillError(
      SpillErrorCode.NOT_FOUND,
      'Requested spill file does not exist',
      HTTP_STATUS_NOT_FOUND,
      { candidatePath: path.basename(candidateAbsolutePath) },
      error,
    )
  }

  if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
    throw createSpillError(
      SpillErrorCode.PATH_TRAVERSAL,
      'Spill target must be a regular non-symlink file inside spill root',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  const realRoot = await realpath(rootDir)
  const realFilePath = await realpath(candidateAbsolutePath)
  if (!isPathInsideRoot(realFilePath, realRoot)) {
    throw createSpillError(
      SpillErrorCode.PATH_TRAVERSAL,
      'Real spill path escapes configured spill root directory',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  return { realFilePath, byteSize: linkStats.size }
}

async function persistImmutableFile(
  targetPath: string,
  payloadBytes: Buffer,
  timestampMs: number,
): Promise<void> {
  const dirPath = path.dirname(targetPath)
  await mkdir(dirPath, { recursive: true })
  const tempSuffix = randomBytes(SPILL_TEMP_RANDOM_BYTES).toString(HEX_ENCODING)
  const tempPath = `${targetPath}.${String(process.pid)}.${tempSuffix}.tmp`

  const handle = await open(tempPath, 'wx')
  try {
    await handle.writeFile(payloadBytes)
    await handle.sync()
  } catch (error: unknown) {
    await handle.close()
    await unlink(tempPath).catch(() => {})
    throw error
  }
  await handle.close()

  try {
    const fileTime = new Date(timestampMs)
    await utimes(tempPath, fileTime, fileTime)
    await rename(tempPath, targetPath)
    await chmod(targetPath, READ_ONLY_FILE_MODE)
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function listSafeMonthDirectories(rootDir: string): Promise<readonly string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  const monthDirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!MONTH_DIR_PATTERN.test(entry.name)) continue
    monthDirs.push(entry.name)
  }
  return monthDirs
}

/**
 * Immutable disk-backed spill store (`data/spills/<yyyy-mm>/<spillId>.txt`) for oversized
 * tool outputs exceeding the 16 KiB inline ceiling.
 *
 * Enforces SHA-256 integrity digests, read-only permissions, strict traversal and symlink
 * confinement, UTF-8-aligned paginated reads, and active-turn-safe TTL cleanup.
 */
export class SpillStore {
  readonly #rootDir: string
  readonly #thresholdBytes: number
  readonly #previewChars: number
  readonly #ttlMs: number
  readonly #logger: SpillLogger | undefined
  readonly #now: () => number

  /**
   * Construct a {@link SpillStore}.
   *
   * @param options - Root directory, byte threshold, preview ceiling, TTL, logger, and clock.
   */
  constructor(options: SpillStoreOptions) {
    const parsed = SpillConfigSchema.parse({
      spillThresholdBytes: options.thresholdBytes,
      spillPreviewChars: options.previewChars,
      ttlMs: options.ttlMs,
    })
    this.#rootDir = path.resolve(options.rootDir)
    this.#thresholdBytes = parsed.spillThresholdBytes
    this.#previewChars = parsed.spillPreviewChars
    this.#ttlMs = parsed.ttlMs
    this.#logger = options.logger
    this.#now = options.now ?? Date.now
  }

  /** Resolved absolute root directory where spill files are stored. */
  get rootDir(): string {
    return this.#rootDir
  }

  /** Configured UTF-8 byte threshold above which outputs spill to disk. */
  get thresholdBytes(): number {
    return this.#thresholdBytes
  }

  /**
   * Determine whether `content` exceeds the configured UTF-8 byte spill threshold.
   *
   * @param content - Tool output text to measure.
   * @returns `true` when `Buffer.byteLength(content, 'utf8') > thresholdBytes`.
   */
  shouldSpill(content: string): boolean {
    return Buffer.byteLength(content, UTF8_ENCODING) > this.#thresholdBytes
  }

  /**
   * Persist `content` into an immutable read-only spill file under `data/spills/<yyyy-mm>/`
   * and return its compact locator, SHA-256 checksum, and clamped preview.
   *
   * @param content - Full UTF-8 tool output to spill to disk.
   * @returns Frozen {@link SpillWriteResult}.
   */
  async writeSpill(content: string): Promise<SpillWriteResult> {
    const createdAt = this.#now()
    const spillId = generateUuidV7(createdAt)
    const yearMonth = formatYearMonthUtc(createdAt)
    const relPath = `${yearMonth}${POSIX_SEPARATOR}${spillId}${SPILL_FILE_EXTENSION}`
    const absolutePath = path.resolve(this.#rootDir, yearMonth, `${spillId}${SPILL_FILE_EXTENSION}`)
    const payloadBytes = Buffer.from(content, UTF8_ENCODING)
    const sha256 = computeSha256Hex(payloadBytes)

    try {
      await persistImmutableFile(absolutePath, payloadBytes, createdAt)
    } catch (error: unknown) {
      throw createSpillError(
        SpillErrorCode.WRITE_FAILED,
        `Failed to persist immutable spill file "${relPath}"`,
        HTTP_STATUS_INTERNAL_ERROR,
        { relPath, byteLength: payloadBytes.byteLength },
        error,
      )
    }

    const locator: SpillLocator = Object.freeze({
      id: spillId,
      relPath,
      byteSize: payloadBytes.byteLength,
      sha256,
    })

    return Object.freeze({
      spillId,
      byteLength: payloadBytes.byteLength,
      preview: buildSpillPreview(content, this.#previewChars),
      path: relPath,
      sha256,
      locator,
      createdAt,
    })
  }

  /**
   * Inspect a tool output string: keep inline if within `thresholdBytes`, spill immutably
   * if oversized, or degrade gracefully to a truncated preview with `[SPILL_WRITE_FAILED]`
   * when disk I/O fails so the active Turn does not crash.
   *
   * @param content - Raw tool output text.
   * @returns Inline, spilled, or degraded {@link SpillCaptureResult}.
   */
  async captureOutput(content: string): Promise<SpillCaptureResult> {
    const byteLength = Buffer.byteLength(content, UTF8_ENCODING)
    if (byteLength <= this.#thresholdBytes) {
      return Object.freeze({ isSpilled: false, isDegraded: false, content, byteLength })
    }
    try {
      const spilled = await this.writeSpill(content)
      return Object.freeze({ isSpilled: true, isDegraded: false, ...spilled })
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      this.#logger?.error(
        { err: error, byteLength },
        'spill write failed; degrading to inline preview',
      )
      const preview = `${buildSpillPreview(content, this.#previewChars)}\n${SPILL_WRITE_FAILED_MARKER}`
      return Object.freeze({
        isSpilled: false,
        isDegraded: true,
        preview,
        byteLength,
        errorMessage,
      })
    }
  }

  /**
   * Read a UTF-8-aligned byte page from an immutable spill file by relative path or `spillId`,
   * enforcing strict path-traversal and symlink confinement plus optional SHA-256 verification.
   *
   * @param target - Either `{ path }` (`<yyyy-mm>/<spillId>.txt`) or `{ spillId }`.
   * @param options - Optional byte offset, page size limit, and expected SHA-256 checksum.
   * @returns Frozen {@link SpillReadResult} page with `nextOffsetBytes` and `hasMore`.
   */
  async readSlice(
    target: SpillReadTarget,
    options: SpillReadOptions = {},
  ): Promise<SpillReadResult> {
    const { offsetBytes, maxBytes } = validateReadRange(
      options.offsetBytes ?? 0,
      options.maxBytes ?? DEFAULT_SPILL_READ_BYTES,
    )
    const resolved = await this.#resolveAndVerifyTarget(target)

    if (options.expectedSha256 !== undefined) {
      await this.#assertDigestMatches(
        resolved.realFilePath,
        options.expectedSha256,
        resolved.spillId,
      )
    }

    if (offsetBytes >= resolved.byteSize) {
      return buildReadSliceResult(resolved, '', offsetBytes, 0)
    }

    const toRead = Math.min(maxBytes, resolved.byteSize - offsetBytes)
    const { buffer, bytesRead: rawBytesRead } = await readFileChunkAtOffset(
      resolved.realFilePath,
      offsetBytes,
      toRead,
    )
    const isEndOfFile = offsetBytes + rawBytesRead >= resolved.byteSize
    const cleanByteCount = computeCleanUtf8SliceEnd(buffer, rawBytesRead, isEndOfFile)
    const content = buffer.subarray(0, cleanByteCount).toString(UTF8_ENCODING)
    return buildReadSliceResult(resolved, content, offsetBytes, cleanByteCount)
  }

  /**
   * Recompute the SHA-256 digest of a stored spill file and verify it against `expectedSha256`.
   *
   * @param target - Target spill relative path or UUIDv7 identifier.
   * @param expectedSha256 - Expected 64-character lowercase SHA-256 hex digest.
   * @returns Computed SHA-256 digest when valid (throws `AGENT_SPILL_INTEGRITY_MISMATCH` otherwise).
   */
  async verifyIntegrity(target: SpillReadTarget, expectedSha256: string): Promise<string> {
    const resolved = await this.#resolveAndVerifyTarget(target)
    return this.#assertDigestMatches(resolved.realFilePath, expectedSha256, resolved.spillId)
  }

  /**
   * Sweep expired immutable spill files older than `ttlMs`, skipping any spill currently
   * referenced by active Turns and safely unsetting read-only attributes before unlinking.
   *
   * @param options - Optional TTL override, active spill ID protection set, and clock override.
   * @returns Frozen {@link SpillCleanupReport}.
   */
  async cleanupExpired(options: SpillCleanupOptions = {}): Promise<SpillCleanupReport> {
    const ttlMs = options.ttlMs ?? this.#ttlMs
    const nowMs = options.nowMs ?? this.#now()
    const activeSpillIds = options.activeSpillIds ?? new Set<string>()
    const monthDirs = await listSafeMonthDirectories(this.#rootDir)

    const deletedIds: string[] = []
    let skippedActiveCount = 0
    let retainedCount = 0

    for (const monthDir of monthDirs) {
      const monthStats = await this.#sweepMonthDirectory(
        monthDir,
        ttlMs,
        nowMs,
        activeSpillIds,
        deletedIds,
      )
      skippedActiveCount += monthStats.skippedActiveCount
      retainedCount += monthStats.retainedCount
    }

    return Object.freeze({
      deletedCount: deletedIds.length,
      skippedActiveCount,
      retainedCount,
      deletedIds: Object.freeze(deletedIds),
    })
  }

  async #sweepMonthDirectory(
    monthDir: string,
    ttlMs: number,
    nowMs: number,
    activeSpillIds: ReadonlySet<string>,
    deletedIds: string[],
  ): Promise<{ readonly skippedActiveCount: number; readonly retainedCount: number }> {
    const monthPath = path.resolve(this.#rootDir, monthDir)
    const entries = await readdir(monthPath, { withFileTypes: true })
    let skippedActiveCount = 0
    let retainedCount = 0
    let remainingEntryCount = entries.length

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(SPILL_FILE_EXTENSION)) {
        continue
      }
      const spillId = entry.name.slice(0, -SPILL_FILE_EXTENSION.length)
      if (!SAFE_SPILL_ID_PATTERN.test(spillId)) continue
      if (activeSpillIds.has(spillId)) {
        skippedActiveCount += 1
        continue
      }
      const filePath = path.resolve(monthPath, entry.name)
      const fileStats = await stat(filePath)
      if (nowMs - fileStats.mtimeMs < ttlMs) {
        retainedCount += 1
        continue
      }
      await chmod(filePath, WRITABLE_FILE_MODE)
      await unlink(filePath)
      deletedIds.push(spillId)
      remainingEntryCount -= 1
    }

    if (remainingEntryCount === 0) {
      await rmdir(monthPath).catch(() => {})
    }
    return { skippedActiveCount, retainedCount }
  }

  async #assertDigestMatches(
    realFilePath: string,
    expectedSha256: string,
    spillId: string,
  ): Promise<string> {
    const actualSha256 = await computeFileSha256(realFilePath)
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw createSpillError(
        SpillErrorCode.INTEGRITY_MISMATCH,
        `Spill "${spillId}" SHA-256 digest mismatch`,
        HTTP_STATUS_INTERNAL_ERROR,
        { spillId, expectedSha256, actualSha256 },
      )
    }
    return actualSha256
  }

  async #resolveAndVerifyTarget(target: SpillReadTarget): Promise<{
    readonly spillId: string
    readonly relPath: string
    readonly realFilePath: string
    readonly byteSize: number
  }> {
    const { spillId, relPath } = await this.#resolveSafeTargetRelPath(target)
    const candidateAbsolutePath = path.resolve(this.#rootDir, relPath)
    const verified = await assertPathConfinedNoSymlink(this.#rootDir, candidateAbsolutePath)
    return { spillId, relPath, realFilePath: verified.realFilePath, byteSize: verified.byteSize }
  }

  async #resolveSafeTargetRelPath(
    target: SpillReadTarget,
  ): Promise<{ readonly spillId: string; readonly relPath: string }> {
    if (target.path !== undefined) {
      return validateSafeRelPath(target.path)
    }
    if (target.spillId === undefined) {
      throw createSpillError(
        SpillErrorCode.PATH_TRAVERSAL,
        'Spill lookup requires either "path" or "spillId"',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    const spillId = validateSafeSpillId(target.spillId)
    const inferredMonth = extractYearMonthFromUuidV7(spillId)
    if (inferredMonth !== null) {
      const directRelPath = `${inferredMonth}${POSIX_SEPARATOR}${spillId}${SPILL_FILE_EXTENSION}`
      const directAbsPath = path.resolve(this.#rootDir, directRelPath)
      try {
        await lstat(directAbsPath)
        return { spillId, relPath: directRelPath }
      } catch {
        // Fall through to scan safe YYYY-MM directories if the file was stored under another month.
      }
    }

    const monthDirs = await listSafeMonthDirectories(this.#rootDir)
    for (const monthDir of monthDirs) {
      const relPath = `${monthDir}${POSIX_SEPARATOR}${spillId}${SPILL_FILE_EXTENSION}`
      try {
        await lstat(path.resolve(this.#rootDir, relPath))
        return { spillId, relPath }
      } catch {
        // Continue checking remaining YYYY-MM directories.
      }
    }

    throw createSpillError(
      SpillErrorCode.NOT_FOUND,
      `Spill "${spillId}" was not found`,
      HTTP_STATUS_NOT_FOUND,
      { spillId },
    )
  }
}

function buildReadSliceResult(
  resolved: { readonly spillId: string; readonly relPath: string; readonly byteSize: number },
  content: string,
  offsetBytes: number,
  bytesRead: number,
): SpillReadResult {
  const nextOffset = offsetBytes + bytesRead
  const hasMore = bytesRead > 0 && nextOffset < resolved.byteSize
  return Object.freeze({
    spillId: resolved.spillId,
    path: resolved.relPath,
    content,
    offsetBytes,
    bytesRead,
    totalBytes: resolved.byteSize,
    nextOffsetBytes: hasMore ? nextOffset : null,
    hasMore,
  })
}

/**
 * Factory creating a configured {@link SpillStore} for `data/spills/`.
 *
 * @param options - Root directory, thresholds, TTL, logger, and clock.
 * @returns Configured {@link SpillStore} instance.
 */
export function createSpillStore(options: SpillStoreOptions): SpillStore {
  return new SpillStore(options)
}
