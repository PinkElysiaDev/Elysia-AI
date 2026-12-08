import { type FSWatcher, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { computeContentHash, readErrnoCode } from './writer.ts'

/** Default debounce window in milliseconds for coalescing rapid editor saves. */
export const DEFAULT_CONFIG_WATCH_DEBOUNCE_MS = 250

const FILE_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'

/** Minimal closeable watcher contract returned by `fs.watch` or injected test doubles. */
export interface CloseableWatcher {
  close(): void
}

/** Injectable directory watcher factory matching Node `fs.watch` semantics. */
export type DirectoryWatchFactory = (
  directoryPath: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => CloseableWatcher

/** Construction options for {@link ConfigFileWatcher}. */
export interface ConfigFileWatcherOptions {
  /** Absolute or relative path to `elysia.config.json`. */
  readonly configPath: string
  /** Callback invoked after debounce when an external (non-self-written) disk edit is detected. */
  readonly onExternalChange: (diskHash: string) => void | Promise<void>
  /** Optional error callback for unexpected I/O or callback failures. */
  readonly onError?: (error: unknown) => void
  /** Debounce window in milliseconds (defaults to `250`). */
  readonly debounceMs?: number
  /** Optional injectable watcher factory for deterministic unit tests. */
  readonly watchFn?: DirectoryWatchFactory
  /** Optional injectable file reader for deterministic unit tests. */
  readonly readFileFn?: (filePath: string) => Promise<string>
}

function defaultDirectoryWatch(
  directoryPath: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
): FSWatcher {
  return watch(directoryPath, { persistent: false }, listener)
}

function defaultReadFileUtf8(filePath: string): Promise<string> {
  return readFile(filePath, FILE_ENCODING)
}

/**
 * Debounced disk watcher for `elysia.config.json` with self-write hash echo suppression.
 *
 * Watches the parent directory rather than the file inode directly so atomic-rename
 * saves from editors (VS Code, Vim) and {@link atomicWriteFile} never detach the watcher.
 */
export class ConfigFileWatcher {
  readonly #configPath: string
  readonly #targetBasename: string
  readonly #targetDir: string
  readonly #debounceMs: number
  readonly #onExternalChange: (diskHash: string) => void | Promise<void>
  readonly #onError: ((error: unknown) => void) | undefined
  readonly #watchFn: DirectoryWatchFactory
  readonly #readFileFn: (filePath: string) => Promise<string>

  #watcher: CloseableWatcher | null = null
  #debounceTimer: ReturnType<typeof setTimeout> | undefined
  #lastSelfWrittenHash: string | undefined
  #isStopped = false

  /**
   * Construct a {@link ConfigFileWatcher} targeting `options.configPath`.
   *
   * @param options - File path, debounce window, callbacks, and optional test hooks.
   */
  constructor(options: ConfigFileWatcherOptions) {
    this.#configPath = options.configPath
    this.#targetBasename = path.basename(options.configPath)
    this.#targetDir = path.dirname(options.configPath)
    this.#debounceMs = options.debounceMs ?? DEFAULT_CONFIG_WATCH_DEBOUNCE_MS
    this.#onExternalChange = options.onExternalChange
    this.#onError = options.onError
    this.#watchFn = options.watchFn ?? defaultDirectoryWatch
    this.#readFileFn = options.readFileFn ?? defaultReadFileUtf8
  }

  /** Return `true` while the directory watcher is actively listening. */
  get isRunning(): boolean {
    return this.#watcher !== null && !this.#isStopped
  }

  /**
   * Record the SHA-256 content hash of a self-initiated write so subsequent OS
   * filesystem notifications for the same content are ignored as echoes.
   *
   * @param contentHash - Hex SHA-256 hash produced by {@link computeContentHash}.
   */
  recordSelfWriteHash(contentHash: string): void {
    this.#lastSelfWrittenHash = contentHash
  }

  /** Start listening to filesystem events in the parent directory of `configPath`. */
  start(): void {
    if (this.#watcher !== null) return
    this.#isStopped = false
    this.#watcher = this.#watchFn(this.#targetDir, (_eventType, rawFilename) => {
      this.#handleDirectoryEvent(rawFilename)
    })
  }

  /** Stop listening and cancel any pending debounce timer cleanly. */
  stop(): void {
    this.#isStopped = true
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer)
      this.#debounceTimer = undefined
    }
    if (this.#watcher !== null) {
      this.#watcher.close()
      this.#watcher = null
    }
  }

  #handleDirectoryEvent(rawFilename: string | Buffer | null): void {
    if (this.#isStopped) return
    if (rawFilename !== null && String(rawFilename) !== this.#targetBasename) {
      return
    }
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer)
    }
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined
      void this.#evaluateDiskContent()
    }, this.#debounceMs)
    this.#debounceTimer.unref?.()
  }

  async #evaluateDiskContent(): Promise<void> {
    if (this.#isStopped) return
    let rawContent: string
    try {
      rawContent = await this.#readFileFn(this.#configPath)
    } catch (error: unknown) {
      if (readErrnoCode(error) === ENOENT_ERRNO) return
      this.#onError?.(error)
      return
    }

    const diskHash = computeContentHash(rawContent)
    if (diskHash === this.#lastSelfWrittenHash) {
      return
    }

    try {
      await this.#onExternalChange(diskHash)
    } catch (error: unknown) {
      this.#onError?.(error)
    }
  }
}
