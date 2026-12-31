import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import {
  atomicWriteFile,
  computeSha256Hex,
  createHarnessError,
  ERRNO_ENOENT,
  readErrnoCode,
  resolveWorkingRoot,
  UTF8_ENCODING,
} from '../tool-helpers.ts'

/** Error code emitted when writing/editing an existing file that was never read in this session. */
export const FS_NOT_OBSERVED_ERROR_CODE = 'FS_NOT_OBSERVED' as const

/** Error code emitted when a file changed on disk since the session last observed it. */
export const FS_STALE_VERSION_ERROR_CODE = 'FS_STALE_VERSION' as const

/** Maximum number of rewind snapshots retained per session. */
export const MAX_REWIND_SNAPSHOTS_PER_SESSION = 30

/** Maximum content byte size stored per rewind snapshot (512 KiB). */
export const MAX_REWIND_SNAPSHOT_BYTES = 512 * 1024

const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_PRECONDITION_REQUIRED = 428
const CACHE_KEY_SEPARATOR = '\0' as const

/** Observed disk version metadata recorded after a read or write in a session. */
export interface FileObservation {
  readonly realPath: string
  readonly mtimeMs: number
  readonly sizeBytes: number
  readonly sha256: string
  readonly observedAt: number
}

/** Cached read-range signature used to deduplicate identical consecutive reads. */
export interface ReadRangeCacheEntry {
  readonly mtimeMs: number
  readonly sizeBytes: number
  readonly totalLines: number
}

/** Bounded pre-mutation snapshot retained for potential session rewind. */
export interface FileRewindSnapshot {
  readonly realPath: string
  readonly content: string | null
  readonly existed: boolean
  readonly capturedAt: number
  readonly operation: 'write' | 'edit' | 'patch_add' | 'patch_update' | 'patch_delete'
}

interface SessionStateBucket {
  cwd: string
  lastConfiguredWorkingDir?: string
  readonly observations: Map<string, FileObservation>
  readonly readRanges: Map<string, ReadRangeCacheEntry>
  readonly rewindHistory: FileRewindSnapshot[]
}

function buildRangeCacheKey(realPath: string, offset: number, limit: number): string {
  return `${realPath}${CACHE_KEY_SEPARATOR}${String(offset)}${CACHE_KEY_SEPARATOR}${String(limit)}`
}

/**
 * In-memory per-session filesystem state tracking observed file versions,
 * read-range deduplication cache, persistent shell `cwd`, and bounded rewind history.
 */
export class SessionFileStateStore {
  private readonly defaultCwd: string
  private readonly buckets = new Map<string, SessionStateBucket>()

  /**
   * Construct a {@link SessionFileStateStore}.
   *
   * @param defaultCwd - Initial working directory assigned to new sessions.
   */
  constructor(defaultCwd: string) {
    this.defaultCwd = defaultCwd
  }

  /** Return the active persistent `cwd` for `sessionId`. */
  getCwd(sessionId: string): string {
    return this.getOrCreateBucket(sessionId).cwd
  }

  /** Update the active persistent `cwd` for `sessionId`. */
  setCwd(sessionId: string, nextCwd: string): void {
    this.getOrCreateBucket(sessionId).cwd = nextCwd
  }

  /**
   * Resolve the effective `cwd` for `sessionId`, syncing to a newly configured
   * `workingDirectory` while preserving explicit in-session `cd` changes when
   * the configured directory has not changed.
   */
  resolveEffectiveCwd(sessionId: string, workingDirectory?: string): string {
    const bucket = this.getOrCreateBucket(sessionId)
    const resolvedWorkingDir = resolveWorkingRoot(this.defaultCwd, workingDirectory)
    if (
      resolvedWorkingDir !== undefined &&
      bucket.lastConfiguredWorkingDir !== resolvedWorkingDir
    ) {
      bucket.lastConfiguredWorkingDir = resolvedWorkingDir
      bucket.cwd = resolvedWorkingDir
    }
    return bucket.cwd
  }

  /** Record a file observation after a successful read or write. */
  recordObservation(sessionId: string, observation: FileObservation): void {
    const bucket = this.getOrCreateBucket(sessionId)
    bucket.observations.set(observation.realPath, observation)
  }

  /** Retrieve the last recorded observation for `(sessionId, realPath)`. */
  getObservation(sessionId: string, realPath: string): FileObservation | undefined {
    return this.buckets.get(sessionId)?.observations.get(realPath)
  }

  /**
   * Atomically write `content` to `realPath`, invalidate cached read ranges,
   * and record the updated disk observation for `sessionId`.
   */
  async commitObservedWrite(sessionId: string, realPath: string, content: string): Promise<void> {
    await atomicWriteFile(realPath, content)
    const newStat = await fs.stat(realPath)
    this.invalidateReadRangesForFile(sessionId, realPath)
    this.recordObservation(sessionId, {
      realPath,
      mtimeMs: newStat.mtimeMs,
      sizeBytes: newStat.size,
      sha256: computeSha256Hex(content),
      observedAt: Date.now(),
    })
  }

  /**
   * Verify that an existing file at `realPath` was previously read in `sessionId`
   * and has not changed on disk since the last read/write in this session.
   *
   * Returns `true` if the file currently exists on disk, `false` if creating a new file.
   */
  async assertObservedAndFresh(
    sessionId: string,
    realPath: string,
    shouldEnforceReadBeforeWrite: boolean,
    displayPath: string,
  ): Promise<boolean> {
    let stat: Stats
    try {
      stat = await fs.stat(realPath)
    } catch (error: unknown) {
      if (readErrnoCode(error) === ERRNO_ENOENT) {
        return false
      }
      throw error
    }

    if (!shouldEnforceReadBeforeWrite) {
      return true
    }

    const observed = this.getObservation(sessionId, realPath)
    if (observed === undefined) {
      throw createHarnessError(
        FS_NOT_OBSERVED_ERROR_CODE,
        `Refusing to modify "${displayPath}" because it has not been read in this session. Call the \`read\` tool on "${displayPath}" first to inspect its current contents.`,
        HTTP_STATUS_PRECONDITION_REQUIRED,
        { realPath },
      )
    }

    if (observed.mtimeMs !== stat.mtimeMs || observed.sizeBytes !== stat.size) {
      throw createHarnessError(
        FS_STALE_VERSION_ERROR_CODE,
        `Refusing to modify "${displayPath}" because it changed on disk since last read/write in this session (observed mtime=${String(observed.mtimeMs)}, size=${String(observed.sizeBytes)}; current mtime=${String(stat.mtimeMs)}, size=${String(stat.size)}). Call the \`read\` tool on "${displayPath}" with forceRefresh=true to reload before retrying.`,
        HTTP_STATUS_CONFLICT,
        { realPath, observedMtimeMs: observed.mtimeMs, currentMtimeMs: stat.mtimeMs },
      )
    }

    return true
  }

  /** Record a read-range cache entry for unchanged-read deduplication. */
  recordReadRange(
    sessionId: string,
    realPath: string,
    offset: number,
    limit: number,
    entry: ReadRangeCacheEntry,
  ): void {
    const bucket = this.getOrCreateBucket(sessionId)
    bucket.readRanges.set(buildRangeCacheKey(realPath, offset, limit), entry)
  }

  /** Retrieve a matching read-range cache entry if file `mtimeMs` and `sizeBytes` are unchanged. */
  getUnchangedReadRange(
    sessionId: string,
    realPath: string,
    offset: number,
    limit: number,
    mtimeMs: number,
    sizeBytes: number,
  ): ReadRangeCacheEntry | undefined {
    const cached = this.buckets
      .get(sessionId)
      ?.readRanges.get(buildRangeCacheKey(realPath, offset, limit))
    if (cached === undefined || cached.mtimeMs !== mtimeMs || cached.sizeBytes !== sizeBytes) {
      return undefined
    }
    return cached
  }

  /** Invalidate cached read ranges for `realPath` after a mutation within the session. */
  invalidateReadRangesForFile(sessionId: string, realPath: string): void {
    const bucket = this.buckets.get(sessionId)
    if (bucket === undefined) return
    const prefix = `${realPath}${CACHE_KEY_SEPARATOR}`
    for (const key of bucket.readRanges.keys()) {
      if (key.startsWith(prefix)) {
        bucket.readRanges.delete(key)
      }
    }
  }

  /** Append a bounded pre-mutation rewind snapshot to the session history. */
  pushRewindSnapshot(sessionId: string, snapshot: FileRewindSnapshot): void {
    if (
      snapshot.content !== null &&
      Buffer.byteLength(snapshot.content, UTF8_ENCODING) > MAX_REWIND_SNAPSHOT_BYTES
    ) {
      return
    }
    const bucket = this.getOrCreateBucket(sessionId)
    bucket.rewindHistory.push(snapshot)
    if (bucket.rewindHistory.length > MAX_REWIND_SNAPSHOTS_PER_SESSION) {
      bucket.rewindHistory.splice(0, bucket.rewindHistory.length - MAX_REWIND_SNAPSHOTS_PER_SESSION)
    }
  }

  /** Return read-only rewind snapshots captured for `sessionId`. */
  getRewindHistory(sessionId: string): readonly FileRewindSnapshot[] {
    return this.buckets.get(sessionId)?.rewindHistory ?? []
  }

  private getOrCreateBucket(sessionId: string): SessionStateBucket {
    let bucket = this.buckets.get(sessionId)
    if (bucket === undefined) {
      bucket = {
        cwd: this.defaultCwd,
        observations: new Map(),
        readRanges: new Map(),
        rewindHistory: [],
      }
      this.buckets.set(sessionId, bucket)
    }
    return bucket
  }
}
