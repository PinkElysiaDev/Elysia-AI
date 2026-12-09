/**
 * Opaque temporary binary media manager (`internal:media/<opaqueToken>`) supporting
 * bounded in-memory storage, optional temp-file spilling, TTL eviction, and
 * automatic JSON / `multipart/form-data` payload upgrading (`encodeJsonForm`).
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  type CancellableOptions,
  DEFAULT_SSRF_MAX_REDIRECTS,
  type Disposable,
  ElysiaError,
  fetchWithPinnedSsrfGuard,
  type OutboundDnsLookupFn,
  SsrfErrorCode,
  validateOutboundUrl,
} from '@elysia-ai/kernel'
import { createProtocolError, ProtocolErrorCode } from './universal.ts'

const KIBIBYTE = 1024
const MEBIBYTE = KIBIBYTE * KIBIBYTE

/** Canonical protocol URI prefix for opaque temporary media handles. */
export const INTERNAL_MEDIA_URI_PREFIX = 'internal:media/'

/** Default temporary media lifetime (`5` minutes). */
export const DEFAULT_TEMP_MEDIA_TTL_MS = 300_000

/** Maximum permitted temporary media lifetime (`1` hour). */
export const MAX_TEMP_MEDIA_TTL_MS = 3_600_000

/** Default maximum byte size for a single registered or resolved media asset (`16 MiB`). */
export const DEFAULT_TEMP_MEDIA_MAX_BYTES = 16 * MEBIBYTE

/** Default instance-wide temporary media memory/disk quota (`128 MiB`). */
export const DEFAULT_TEMP_MEDIA_TOTAL_QUOTA_BYTES = 128 * MEBIBYTE

const DEFAULT_REMOTE_FETCH_TIMEOUT_MS = 15_000
const TEMP_MEDIA_TOKEN_BYTES = 32
const OPAQUE_MEDIA_TOKEN_PATTERN = /^[a-f0-9]{64}$/
const DATA_URI_PREFIX = 'data:'
const BASE64_PARAMETER_SUFFIX = ';base64'
const TEMP_FILE_SUFFIX = '.bin'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const DEFAULT_BINARY_MIME = 'application/octet-stream'
const DEFAULT_DATA_URI_MIME = 'text/plain;charset=US-ASCII'
const DEFAULT_DATA_URI_FILENAME = 'inline-data'
const DEFAULT_REMOTE_FILENAME = 'remote-media'
const HTTP_STATUS_OK_MIN = 200
const HTTP_STATUS_REDIRECT_MIN = 300
const HTTP_STATUS_REDIRECT_MAX = 400
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_SERVER_ERROR_MIN = 500
const HTTP_STATUS_BAD_GATEWAY = 502
const ERRNO_ENOENT = 'ENOENT'

const SSRF_BLOCKED_CODES: ReadonlySet<string> = new Set([
  SsrfErrorCode.INVALID_URL,
  SsrfErrorCode.DISALLOWED_PROTOCOL,
  SsrfErrorCode.EMBEDDED_CREDENTIALS,
  SsrfErrorCode.BLOCKED_HOST,
  SsrfErrorCode.BLOCKED_IP,
  SsrfErrorCode.HOST_NOT_ALLOWLISTED,
])

/**
 * Injectable `fetch`-compatible HTTP transport accepted by {@link TempMediaStoreOptions}
 * and {@link ResolveMediaOptions} for deterministic unit tests.
 */
export type TempMediaFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

/**
 * Options controlling {@link TempMediaStore.resolve} including optional SSRF test seams.
 */
export interface ResolveMediaOptions extends CancellableOptions {
  /** Override store-level loopback opt-in (defaults to store setting / `false`). */
  readonly allowLoopback?: boolean
  /** Optional custom DNS lookup forwarded to L0 SSRF validation. */
  readonly lookupFn?: OutboundDnsLookupFn
  /** Optional injectable `fetch` transport for deterministic unit tests. */
  readonly fetchFn?: TempMediaFetchLike
}

/** Accepted binary sources when registering temporary media. */
export type TempMediaSource = Uint8Array | Blob | ReadableStream<Uint8Array>

/**
 * Metadata accompanying a temporary media asset registered via {@link TempMediaStore.register}.
 */
export interface TempMediaMeta {
  /** Logical filename preserved for downstream uploads. */
  readonly filename: string
  /** MIME media type (e.g. `'image/png'`). */
  readonly mime: string
  /** Optional time-to-live in milliseconds (defaults to `300_000`, capped at `3_600_000`). */
  readonly ttlMs?: number
  /** Optional per-asset byte limit (defaults to `16 MiB`). */
  readonly maxBytes?: number
}

/**
 * Opaque handle returned after registering temporary binary media.
 */
export interface TempMediaHandle {
  /** Internal protocol URI formatted as `internal:media/<64-hex-token>`. */
  readonly uri: string
  /** 32-byte random hex token identifying this asset without exposing filesystem paths. */
  readonly token: string
  /** Declared MIME media type. */
  readonly mime: string
  /** Declared filename. */
  readonly filename: string
  /** Exact asset size in bytes. */
  readonly size: number
  /** UTC epoch milliseconds at which the asset automatically expires. */
  readonly expiresAt: number
  /** Idempotent synchronous cleanup releasing the asset and reclaiming quota immediately. */
  readonly dispose: Disposable
}

/**
 * Resolved binary media bytes and metadata consumed by outbound platform encoders.
 */
export interface ResolvedMedia {
  /** Decoded binary bytes. */
  readonly data: Uint8Array
  /** Resolved MIME type. */
  readonly mime: string
  /** Resolved filename. */
  readonly filename: string
}

/**
 * Configuration options for {@link TempMediaStore}.
 */
export interface TempMediaStoreOptions {
  /** Total byte quota across all active entries (defaults to `128 MiB`). */
  readonly totalQuotaBytes?: number
  /** Default per-asset byte limit (defaults to `16 MiB`). */
  readonly defaultMaxBytes?: number
  /** Default entry TTL in milliseconds (defaults to `300_000`). */
  readonly defaultTtlMs?: number
  /** Hard upper bound on per-entry TTL in milliseconds (defaults to `3_600_000`). */
  readonly maxTtlMs?: number
  /** Optional directory where large entries (>= `spillThresholdBytes`) spill to temp files. */
  readonly tempDir?: string
  /** Byte threshold above which entries spill to `tempDir` when configured (defaults to `4 MiB`). */
  readonly spillThresholdBytes?: number
  /** Opt-in permitting loopback (`127.0.0.0/8`, `::1`, `localhost`) remote media URLs (defaults to `false`). */
  readonly allowLoopback?: boolean
  /** Optional custom DNS resolver forwarded to L0 SSRF validation. */
  readonly lookupFn?: OutboundDnsLookupFn
  /** Optional injectable `fetch` transport for deterministic unit tests (still SSRF-validated). */
  readonly fetchFn?: TempMediaFetchLike
}

/**
 * Explicit binary attachment wrapper recognized by {@link encodeJsonForm}.
 */
export interface BinaryPart {
  /** Raw binary payload. */
  readonly data: Uint8Array | Blob
  /** Filename attached to the multipart form part. */
  readonly filename: string
  /** MIME content type for the multipart part. */
  readonly mime: string
}

/**
 * Encoded HTTP request body and headers returned by {@link encodeJsonForm}.
 */
export interface EncodedJsonForm {
  /** JSON string for scalar-only payloads or `FormData` when binary parts are present. */
  readonly body: string | FormData
  /** Content-type header for JSON payloads (empty for `FormData` so `fetch` adds the boundary). */
  readonly headers: Readonly<Record<string, string>>
}

type StoredMediaBacking =
  | { readonly kind: 'memory'; readonly bytes: Uint8Array }
  | { readonly kind: 'file'; readonly filePath: string }

interface StoredMediaEntry {
  readonly token: string
  readonly mime: string
  readonly filename: string
  readonly size: number
  readonly expiresAt: number
  readonly storage: StoredMediaBacking
  readonly timer: ReturnType<typeof setTimeout>
}

const DEFAULT_SPILL_THRESHOLD_BYTES = 4 * MEBIBYTE

function createMediaTooLargeError(actualBytes: number, limitBytes: number, scope: string): Error {
  return createProtocolError({
    code: ProtocolErrorCode.MEDIA_TOO_LARGE,
    message: `Media payload (${actualBytes} bytes) exceeds ${scope} limit (${limitBytes} bytes)`,
    httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
    details: { actualBytes, limitBytes, scope },
  })
}

function createMediaNotFoundError(uri: string): Error {
  return createProtocolError({
    code: ProtocolErrorCode.MEDIA_NOT_FOUND,
    message: `Temporary media "${uri}" was not found or has expired`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
    details: { uri },
  })
}

function createInvalidMediaUriError(uri: string, reason: string): Error {
  return createProtocolError({
    code: ProtocolErrorCode.INVALID_MEDIA_URI,
    message: `Invalid media URI "${uri}": ${reason}`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { reason },
  })
}

function assertPositiveFiniteLimit(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw createProtocolError({
      code: ProtocolErrorCode.INVALID_MEDIA_URI,
      message: `Temp media ${name} must be a positive finite number (received ${String(value)})`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { field: name, value },
    })
  }
  return value
}

function isErrnoCode(error: unknown, expectedCode: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === expectedCode
  )
}

function combineAbortSignals(options?: CancellableOptions): AbortSignal | undefined {
  const signals: AbortSignal[] = []
  if (options?.signal !== undefined) signals.push(options.signal)
  if (options?.timeoutMs !== undefined) signals.push(AbortSignal.timeout(options.timeoutMs))
  if (signals.length === 0) return undefined
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

function concatenateChunks(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  const merged = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel('media byte limit exceeded')
        throw createMediaTooLargeError(totalBytes, maxBytes, 'asset')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  return concatenateChunks(chunks, totalBytes)
}

async function materializeMediaSource(
  source: TempMediaSource,
  maxBytes: number,
): Promise<Uint8Array> {
  if (source instanceof Uint8Array) {
    if (source.byteLength > maxBytes) {
      throw createMediaTooLargeError(source.byteLength, maxBytes, 'asset')
    }
    return new Uint8Array(source)
  }
  if (source instanceof Blob) {
    if (source.size > maxBytes) {
      throw createMediaTooLargeError(source.size, maxBytes, 'asset')
    }
    return new Uint8Array(await source.arrayBuffer())
  }
  return readStreamWithLimit(source, maxBytes)
}

function parseDataUri(uri: string, maxBytes: number): ResolvedMedia {
  const commaIndex = uri.indexOf(',')
  if (commaIndex < DATA_URI_PREFIX.length) {
    throw createInvalidMediaUriError(uri, 'missing data URI payload delimiter')
  }
  const rawHeader = uri.slice(DATA_URI_PREFIX.length, commaIndex)
  const rawPayload = uri.slice(commaIndex + 1)
  const isBase64 = rawHeader.endsWith(BASE64_PARAMETER_SUFFIX)
  const mimeToken = isBase64 ? rawHeader.slice(0, -BASE64_PARAMETER_SUFFIX.length) : rawHeader
  const mime = mimeToken.length > 0 ? mimeToken : DEFAULT_DATA_URI_MIME

  let buffer: Buffer
  if (isBase64) {
    buffer = Buffer.from(rawPayload, 'base64')
  } else {
    try {
      buffer = Buffer.from(decodeURIComponent(rawPayload), 'utf8')
    } catch {
      throw createInvalidMediaUriError(uri, 'malformed percent-encoding in data URI')
    }
  }

  if (buffer.byteLength > maxBytes) {
    throw createMediaTooLargeError(buffer.byteLength, maxBytes, 'data-uri')
  }
  return { data: new Uint8Array(buffer), mime, filename: DEFAULT_DATA_URI_FILENAME }
}

function extractFilenameFromUrl(parsedUrl: URL): string {
  const base = path.posix.basename(parsedUrl.pathname)
  return base.length > 0 && base !== '/' ? base : DEFAULT_REMOTE_FILENAME
}

function assertRemoteResponseValid(response: Response, maxBytes: number): void {
  if (!response.ok) {
    throw createProtocolError({
      code: ProtocolErrorCode.UPSTREAM_FAILED,
      message: `Remote media request failed with HTTP ${response.status}`,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: response.status >= HTTP_STATUS_SERVER_ERROR_MIN,
      details: { status: response.status },
    })
  }
  const contentLength = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw createMediaTooLargeError(contentLength, maxBytes, 'remote-media')
  }
}

async function readRemoteResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (response.body !== null) {
    return readStreamWithLimit(response.body, maxBytes, signal)
  }
  const data = new Uint8Array(await response.arrayBuffer())
  if (data.byteLength > maxBytes) {
    throw createMediaTooLargeError(data.byteLength, maxBytes, 'remote-media')
  }
  return data
}

function mapSsrfErrorToProtocolError(error: unknown, fallbackOrigin: string): Error {
  if (!ElysiaError.is(error)) {
    return createProtocolError({
      code: ProtocolErrorCode.UPSTREAM_FAILED,
      message: `Failed to fetch remote media from ${fallbackOrigin}`,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: true,
      cause: error,
    })
  }
  if (error.code === SsrfErrorCode.RESPONSE_TOO_LARGE) {
    return createProtocolError({
      code: ProtocolErrorCode.MEDIA_TOO_LARGE,
      message: error.message,
      httpStatus: HTTP_STATUS_PAYLOAD_TOO_LARGE,
      retryable: false,
      details: { ssrfCode: error.code, ...error.details },
      cause: error,
    })
  }
  if (SSRF_BLOCKED_CODES.has(error.code)) {
    return createProtocolError({
      code: ProtocolErrorCode.INVALID_MEDIA_URI,
      message: error.message,
      httpStatus: HTTP_STATUS_FORBIDDEN,
      retryable: false,
      details: { ssrfCode: error.code, ...error.details },
      cause: error,
    })
  }
  return createProtocolError({
    code: ProtocolErrorCode.UPSTREAM_FAILED,
    message: error.message,
    httpStatus: error.httpStatus,
    retryable: error.retryable,
    details: { ssrfCode: error.code, ...error.details },
    cause: error,
  })
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === 'opaqueredirect' ||
    (response.status >= HTTP_STATUS_REDIRECT_MIN && response.status < HTTP_STATUS_REDIRECT_MAX)
  )
}

function resolveNextInjectedRedirectUrl(currentUrl: URL, response: Response): URL {
  const location = response.headers.get('location')?.trim()
  if (!location) {
    throw createProtocolError({
      code: ProtocolErrorCode.UPSTREAM_FAILED,
      message: 'Remote media redirect response omitted a Location header',
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: false,
    })
  }
  try {
    return new URL(location, currentUrl)
  } catch {
    throw createInvalidMediaUriError(location, 'malformed redirect Location URL')
  }
}

async function fetchRemoteMediaWithInjectedFetch(
  parsedUrl: URL,
  maxBytes: number,
  fetchFn: TempMediaFetchLike,
  guardOptions: {
    readonly allowLoopback: boolean
    readonly lookupFn: OutboundDnsLookupFn | undefined
    readonly signal: AbortSignal | undefined
    readonly callerSignal: AbortSignal | undefined
  },
): Promise<ResolvedMedia> {
  let currentUrl = parsedUrl
  for (let redirectCount = 0; ; redirectCount += 1) {
    const validated = await validateUrlOrThrowProtocol(currentUrl.href, guardOptions)
    let response: Response
    try {
      response = await fetchFn(validated.url, {
        method: 'GET',
        redirect: 'manual',
        signal: guardOptions.signal,
      })
    } catch (error: unknown) {
      if (guardOptions.callerSignal?.aborted) throw error
      throw mapSsrfErrorToProtocolError(error, validated.url.origin)
    }

    if (!isRedirectResponse(response)) {
      assertRemoteResponseValid(response, maxBytes)
      const data = await readRemoteResponseBytes(response, maxBytes, guardOptions.signal)
      const mime =
        response.headers.get('content-type')?.split(';')[0]?.trim() || DEFAULT_BINARY_MIME
      return { data, mime, filename: extractFilenameFromUrl(validated.url) }
    }

    await response.body?.cancel()
    if (redirectCount >= DEFAULT_SSRF_MAX_REDIRECTS) {
      throw createProtocolError({
        code: ProtocolErrorCode.UPSTREAM_FAILED,
        message: `Remote media request exceeded maxRedirects limit (${DEFAULT_SSRF_MAX_REDIRECTS})`,
        httpStatus: HTTP_STATUS_BAD_GATEWAY,
        retryable: false,
      })
    }
    currentUrl = resolveNextInjectedRedirectUrl(validated.url, response)
  }
}

async function validateUrlOrThrowProtocol(
  rawUrl: string,
  guardOptions: {
    readonly allowLoopback: boolean
    readonly lookupFn: OutboundDnsLookupFn | undefined
    readonly signal: AbortSignal | undefined
    readonly callerSignal: AbortSignal | undefined
  },
): Promise<{ readonly url: URL }> {
  try {
    return await validateOutboundUrl(rawUrl, {
      allowedProtocols: ['http:', 'https:'],
      allowLoopback: guardOptions.allowLoopback,
      lookupFn: guardOptions.lookupFn,
      signal: guardOptions.signal,
    })
  } catch (error: unknown) {
    if (guardOptions.callerSignal?.aborted) throw error
    throw mapSsrfErrorToProtocolError(error, rawUrl)
  }
}

async function fetchRemoteMediaWithPinnedGuard(
  parsedUrl: URL,
  maxBytes: number,
  params: {
    readonly allowLoopback: boolean
    readonly lookupFn: OutboundDnsLookupFn | undefined
    readonly timeoutMs: number
    readonly signal: AbortSignal | undefined
  },
): Promise<ResolvedMedia> {
  let pinnedResponse: Awaited<ReturnType<typeof fetchWithPinnedSsrfGuard>>
  try {
    pinnedResponse = await fetchWithPinnedSsrfGuard(parsedUrl.href, {
      method: 'GET',
      allowedProtocols: ['http:', 'https:'],
      allowLoopback: params.allowLoopback,
      lookupFn: params.lookupFn,
      maxRedirects: DEFAULT_SSRF_MAX_REDIRECTS,
      maxResponseBytes: maxBytes,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    })
  } catch (error: unknown) {
    if (params.signal?.aborted) throw error
    throw mapSsrfErrorToProtocolError(error, parsedUrl.origin)
  }

  if (
    pinnedResponse.status < HTTP_STATUS_OK_MIN ||
    pinnedResponse.status >= HTTP_STATUS_REDIRECT_MIN
  ) {
    throw createProtocolError({
      code: ProtocolErrorCode.UPSTREAM_FAILED,
      message: `Remote media request failed with HTTP ${pinnedResponse.status}`,
      httpStatus: HTTP_STATUS_BAD_GATEWAY,
      retryable: pinnedResponse.status >= HTTP_STATUS_SERVER_ERROR_MIN,
      details: { status: pinnedResponse.status },
    })
  }
  const mime = pinnedResponse.headers['content-type']?.split(';')[0]?.trim() || DEFAULT_BINARY_MIME
  return {
    data: pinnedResponse.body,
    mime,
    filename: extractFilenameFromUrl(pinnedResponse.finalUrl),
  }
}

async function fetchRemoteMedia(
  parsedUrl: URL,
  maxBytes: number,
  options: ResolveMediaOptions | undefined,
  defaults: {
    readonly allowLoopback: boolean
    readonly lookupFn: OutboundDnsLookupFn | undefined
    readonly fetchFn: TempMediaFetchLike | undefined
  },
): Promise<ResolvedMedia> {
  const allowLoopback = options?.allowLoopback ?? defaults.allowLoopback
  const lookupFn = options?.lookupFn ?? defaults.lookupFn
  const injectedFetch = options?.fetchFn ?? defaults.fetchFn
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_FETCH_TIMEOUT_MS

  if (injectedFetch !== undefined) {
    const signal = combineAbortSignals({ signal: options?.signal, timeoutMs })
    return fetchRemoteMediaWithInjectedFetch(parsedUrl, maxBytes, injectedFetch, {
      allowLoopback,
      lookupFn,
      signal,
      callerSignal: options?.signal,
    })
  }
  return fetchRemoteMediaWithPinnedGuard(parsedUrl, maxBytes, {
    allowLoopback,
    lookupFn,
    timeoutMs,
    signal: options?.signal,
  })
}

/**
 * Bounded temporary binary media store issuing opaque `internal:media/<token>` URIs
 * with automatic TTL eviction, optional temp-file spilling, and strict byte quotas.
 */
export class TempMediaStore {
  private readonly totalQuotaBytes: number
  private readonly defaultMaxBytes: number
  private readonly defaultTtlMs: number
  private readonly maxTtlMs: number
  private readonly tempDir: string | undefined
  private readonly spillThresholdBytes: number
  private readonly allowLoopback: boolean
  private readonly lookupFn: OutboundDnsLookupFn | undefined
  private readonly fetchFn: TempMediaFetchLike | undefined
  private readonly entries = new Map<string, StoredMediaEntry>()
  private currentTotalBytes = 0
  private reservedBytes = 0
  private generation = 0

  /**
   * Create a new {@link TempMediaStore}.
   *
   * @param options - Optional quota, TTL, per-asset limit, and temp-file spill settings.
   */
  constructor(options: TempMediaStoreOptions = {}) {
    this.totalQuotaBytes = assertPositiveFiniteLimit(
      'totalQuotaBytes',
      options.totalQuotaBytes ?? DEFAULT_TEMP_MEDIA_TOTAL_QUOTA_BYTES,
    )
    this.defaultMaxBytes = assertPositiveFiniteLimit(
      'defaultMaxBytes',
      options.defaultMaxBytes ?? DEFAULT_TEMP_MEDIA_MAX_BYTES,
    )
    this.defaultTtlMs = assertPositiveFiniteLimit(
      'defaultTtlMs',
      options.defaultTtlMs ?? DEFAULT_TEMP_MEDIA_TTL_MS,
    )
    this.maxTtlMs = assertPositiveFiniteLimit('maxTtlMs', options.maxTtlMs ?? MAX_TEMP_MEDIA_TTL_MS)
    this.tempDir = options.tempDir
    this.spillThresholdBytes = assertPositiveFiniteLimit(
      'spillThresholdBytes',
      options.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES,
    )
    this.allowLoopback = options.allowLoopback === true
    this.lookupFn = options.lookupFn
    this.fetchFn = options.fetchFn
  }

  /** Total byte footprint currently occupied across active temporary media entries. */
  get totalBytes(): number {
    return this.currentTotalBytes
  }

  /** Number of currently active temporary media entries. */
  get entryCount(): number {
    return this.entries.size
  }

  /**
   * Register binary media into the store and return an opaque `internal:media/<token>` handle.
   *
   * @param source - `Uint8Array`, `Blob`, or `ReadableStream<Uint8Array>` payload.
   * @param meta - Filename, MIME type, optional TTL, and optional byte limit.
   * @returns Frozen {@link TempMediaHandle}.
   */
  async register(source: TempMediaSource, meta: TempMediaMeta): Promise<TempMediaHandle> {
    const startGeneration = this.generation
    const requestedMaxBytes =
      meta.maxBytes !== undefined
        ? assertPositiveFiniteLimit('maxBytes', meta.maxBytes)
        : this.defaultMaxBytes
    const assetMaxBytes = Math.min(requestedMaxBytes, this.totalQuotaBytes)
    const effectiveTtlMs = this.resolveTtlMs(meta.ttlMs)
    const bytes = await materializeMediaSource(source, assetMaxBytes)

    const token = randomBytes(TEMP_MEDIA_TOKEN_BYTES).toString('hex')
    this.reserveQuotaSync(token, bytes.byteLength, startGeneration)
    const storage = await this.materializeStorageWithRollback(token, bytes, startGeneration)
    return this.commitRegisteredEntry(token, meta, bytes.byteLength, effectiveTtlMs, storage)
  }

  /**
   * Resolve an `internal:media/<token>`, `data:` URI, or `http(s):` URL into binary bytes.
   *
   * @param uri - Media URI to resolve.
   * @param options - Optional cancellation signal and timeout.
   * @returns Decoded {@link ResolvedMedia}.
   */
  async resolve(uri: string, options?: ResolveMediaOptions): Promise<ResolvedMedia> {
    options?.signal?.throwIfAborted()
    if (uri.startsWith(INTERNAL_MEDIA_URI_PREFIX)) {
      return this.resolveInternalMedia(uri)
    }
    if (uri.startsWith(DATA_URI_PREFIX)) {
      return parseDataUri(uri, this.defaultMaxBytes)
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(uri)
    } catch {
      throw createInvalidMediaUriError(uri, 'unrecognized URI syntax')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw createInvalidMediaUriError(uri, `unsupported protocol "${parsedUrl.protocol}"`)
    }
    return fetchRemoteMedia(parsedUrl, this.defaultMaxBytes, options, {
      allowLoopback: this.allowLoopback,
      lookupFn: this.lookupFn,
      fetchFn: this.fetchFn,
    })
  }

  /**
   * Immediately release all active media entries, cancel timers, remove spilled temp files,
   * and reset memory quota tracking to zero.
   */
  disposeAll(): void {
    this.generation += 1
    for (const token of [...this.entries.keys()]) {
      this.deleteEntry(token)
    }
  }

  private resolveTtlMs(requestedTtlMs?: number): number {
    const rawTtl = assertPositiveFiniteLimit('ttlMs', requestedTtlMs ?? this.defaultTtlMs)
    return Math.min(Math.round(rawTtl), this.maxTtlMs)
  }

  private reserveQuotaSync(token: string, byteLength: number, startGeneration: number): void {
    if (startGeneration !== this.generation) {
      throw createMediaNotFoundError(`${INTERNAL_MEDIA_URI_PREFIX}${token}`)
    }
    this.evictExpiredEntries()
    const projectedBytes = this.currentTotalBytes + this.reservedBytes + byteLength
    if (projectedBytes > this.totalQuotaBytes) {
      throw createMediaTooLargeError(projectedBytes, this.totalQuotaBytes, 'total-quota')
    }
    this.reservedBytes += byteLength
  }

  private async materializeStorageWithRollback(
    token: string,
    bytes: Uint8Array,
    activeGeneration: number,
  ): Promise<StoredMediaBacking> {
    let storage: StoredMediaBacking
    try {
      storage = await this.createMediaStorage(token, bytes)
    } catch (error: unknown) {
      this.reservedBytes = Math.max(0, this.reservedBytes - bytes.byteLength)
      throw error
    }

    this.reservedBytes = Math.max(0, this.reservedBytes - bytes.byteLength)
    if (activeGeneration !== this.generation) {
      if (storage.kind === 'file') {
        await rm(storage.filePath, { force: true }).catch(() => undefined)
      }
      throw createMediaNotFoundError(`${INTERNAL_MEDIA_URI_PREFIX}${token}`)
    }
    return storage
  }

  private commitRegisteredEntry(
    token: string,
    meta: TempMediaMeta,
    size: number,
    ttlMs: number,
    storage: StoredMediaBacking,
  ): TempMediaHandle {
    const expiresAt = Date.now() + ttlMs
    const timer = setTimeout(() => {
      this.deleteEntry(token)
    }, ttlMs)
    timer.unref?.()

    this.entries.set(token, {
      token,
      mime: meta.mime,
      filename: meta.filename,
      size,
      expiresAt,
      storage,
      timer,
    })
    this.currentTotalBytes += size

    return Object.freeze({
      uri: `${INTERNAL_MEDIA_URI_PREFIX}${token}`,
      token,
      mime: meta.mime,
      filename: meta.filename,
      size,
      expiresAt,
      dispose: () => {
        this.deleteEntry(token)
      },
    })
  }

  private async createMediaStorage(token: string, bytes: Uint8Array): Promise<StoredMediaBacking> {
    if (this.tempDir === undefined || bytes.byteLength < this.spillThresholdBytes) {
      return { kind: 'memory', bytes }
    }
    await mkdir(this.tempDir, { recursive: true })
    const filePath = path.join(this.tempDir, `${token}${TEMP_FILE_SUFFIX}`)
    await writeFile(filePath, bytes)
    return { kind: 'file', filePath }
  }

  private async resolveInternalMedia(uri: string): Promise<ResolvedMedia> {
    const token = uri.slice(INTERNAL_MEDIA_URI_PREFIX.length)
    if (!OPAQUE_MEDIA_TOKEN_PATTERN.test(token)) {
      throw createInvalidMediaUriError(uri, 'malformed opaque media token')
    }
    const entry = this.entries.get(token)
    if (entry === undefined || entry.expiresAt <= Date.now()) {
      if (entry !== undefined) this.deleteEntry(token)
      throw createMediaNotFoundError(uri)
    }

    const bytes = await this.readEntryBytes(token, uri, entry.storage)
    return {
      data: bytes,
      mime: entry.mime,
      filename: entry.filename,
    }
  }

  private async readEntryBytes(
    token: string,
    uri: string,
    storage: StoredMediaBacking,
  ): Promise<Uint8Array> {
    if (storage.kind === 'memory') {
      return storage.bytes.slice()
    }
    try {
      return new Uint8Array(await readFile(storage.filePath))
    } catch (error: unknown) {
      if (isErrnoCode(error, ERRNO_ENOENT)) {
        this.deleteEntry(token)
        throw createMediaNotFoundError(uri)
      }
      throw error
    }
  }

  private evictExpiredEntries(): void {
    const now = Date.now()
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(token)
      }
    }
  }

  private deleteEntry(token: string): void {
    const entry = this.entries.get(token)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    this.entries.delete(token)
    this.currentTotalBytes = Math.max(0, this.currentTotalBytes - entry.size)
    if (entry.storage.kind === 'file') {
      void rm(entry.storage.filePath, { force: true }).catch(() => undefined)
    }
  }
}

/**
 * Narrow an unknown value to a structured {@link BinaryPart}.
 *
 * @param value - Candidate payload field value.
 * @returns `true` when `value` carries binary `data`, `filename`, and `mime`.
 */
export function isBinaryPart(value: unknown): value is BinaryPart {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  const hasBinaryData = candidate.data instanceof Uint8Array || candidate.data instanceof Blob
  return (
    hasBinaryData && typeof candidate.filename === 'string' && typeof candidate.mime === 'string'
  )
}

/**
 * Automatically encode a payload as `application/json` when all values are JSON-safe
 * or upgrade to `FormData` (`multipart/form-data`) when any value contains binary data
 * (`Uint8Array`, `Blob`, or {@link BinaryPart}).
 *
 * @param payload - Key-value request fields to serialize.
 * @returns Encoded HTTP body and headers.
 */
export function encodeJsonForm(payload: Readonly<Record<string, unknown>>): EncodedJsonForm {
  const hasBinary = Object.values(payload).some(
    (value) => value instanceof Uint8Array || value instanceof Blob || isBinaryPart(value),
  )
  if (!hasBinary) {
    return {
      body: JSON.stringify(payload),
      headers: { 'content-type': JSON_CONTENT_TYPE },
    }
  }

  const form = new FormData()
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue
    appendFormField(form, key, value)
  }
  return { body: form, headers: {} }
}

function appendFormField(form: FormData, key: string, value: unknown): void {
  if (value instanceof Blob) {
    form.append(key, value)
    return
  }
  if (value instanceof Uint8Array) {
    form.append(key, new Blob([new Uint8Array(value)]), `${key}${TEMP_FILE_SUFFIX}`)
    return
  }
  if (isBinaryPart(value)) {
    const blob =
      value.data instanceof Blob
        ? value.data
        : new Blob([new Uint8Array(value.data)], { type: value.mime })
    form.append(key, blob, value.filename)
    return
  }
  form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
}
