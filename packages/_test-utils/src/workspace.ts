import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Default prefix applied to temporary test workspace directories under `os.tmpdir()`. */
const DEFAULT_TEMP_DIR_PREFIX = 'elysia-test-'

/** Character encoding used by all workspace text read/write helpers. */
const UTF8_ENCODING = 'utf8'

/** Indentation spaces used when serializing JSON fixture files. */
const JSON_INDENT_SPACES = 2

/** Retry bounds for Windows transient EBUSY/ENOTEMPTY directory removal. */
const CLEANUP_MAX_RETRIES = 5
const CLEANUP_RETRY_DELAY_MS = 50

/**
 * Options accepted by {@link createTempWorkspace}.
 */
export interface CreateTempWorkspaceOptions {
  /** Custom directory prefix created under `os.tmpdir()` (defaults to `elysia-test-`). */
  readonly prefix?: string
  /** Optional initial files keyed by workspace-relative path. */
  readonly files?: Readonly<Record<string, string>>
}

/**
 * Isolated temporary directory fixture supporting deterministic cleanup and `await using`.
 */
export interface TempWorkspace extends AsyncDisposable {
  /** Absolute path to the temporary workspace root directory. */
  readonly rootDir: string
  /**
   * Resolve a relative path inside this workspace, rejecting path-traversal escapes.
   *
   * @param segments - Relative path segments within the workspace.
   * @returns Absolute normalized path guaranteed to stay inside `rootDir`.
   * @throws {RangeError} When the resolved path escapes `rootDir`.
   */
  resolvePath(...segments: readonly string[]): string
  /**
   * Write UTF-8 text to a workspace-relative path, creating parent directories automatically.
   *
   * @param relativePath - Target path relative to `rootDir`.
   * @param content - UTF-8 file contents to write.
   * @param mode - Optional POSIX file mode applied on creation.
   * @returns Absolute path to the written file.
   */
  writeTextFile(relativePath: string, content: string, mode?: number): Promise<string>
  /**
   * Serialize a value as formatted JSON into a workspace-relative path.
   *
   * @param relativePath - Target path relative to `rootDir`.
   * @param value - JSON-serializable payload.
   * @param mode - Optional POSIX file mode applied on creation.
   * @returns Absolute path to the written JSON file.
   */
  writeJsonFile(relativePath: string, value: unknown, mode?: number): Promise<string>
  /**
   * Read UTF-8 text from a workspace-relative file.
   *
   * @param relativePath - File path relative to `rootDir`.
   * @returns Raw UTF-8 text contents.
   */
  readTextFile(relativePath: string): Promise<string>
  /** Recursively remove the temporary workspace directory (idempotent). */
  cleanup(): Promise<void>
}

function assertInsideWorkspace(rootDir: string, candidatePath: string): string {
  const relative = path.relative(rootDir, candidatePath)
  const isEscaping =
    relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  if (isEscaping) {
    throw new RangeError(`Path "${candidatePath}" escapes temp workspace "${rootDir}"`)
  }
  return candidatePath
}

function buildTempWorkspaceHandle(rootDir: string): TempWorkspace {
  const resolvePath = (...segments: readonly string[]): string =>
    assertInsideWorkspace(rootDir, path.resolve(rootDir, ...segments))

  const writeTextFile = async (
    relativePath: string,
    content: string,
    mode?: number,
  ): Promise<string> => {
    const absolutePath = resolvePath(relativePath)
    await fs.mkdir(path.dirname(absolutePath), { recursive: true })
    await fs.writeFile(absolutePath, content, { encoding: UTF8_ENCODING, mode })
    return absolutePath
  }

  const writeJsonFile = (relativePath: string, value: unknown, mode?: number): Promise<string> =>
    writeTextFile(relativePath, `${JSON.stringify(value, null, JSON_INDENT_SPACES)}\n`, mode)

  const readTextFile = (relativePath: string): Promise<string> =>
    fs.readFile(resolvePath(relativePath), UTF8_ENCODING)

  const cleanup = async (): Promise<void> => {
    await fs.rm(rootDir, {
      recursive: true,
      force: true,
      maxRetries: CLEANUP_MAX_RETRIES,
      retryDelay: CLEANUP_RETRY_DELAY_MS,
    })
  }

  return Object.freeze({
    rootDir,
    resolvePath,
    writeTextFile,
    writeJsonFile,
    readTextFile,
    cleanup,
    async [Symbol.asyncDispose](): Promise<void> {
      await cleanup()
    },
  })
}

/**
 * Create an isolated temporary workspace directory with optional seed files and
 * automatic `AsyncDisposable` (`await using`) cleanup.
 *
 * Cleans up the created directory automatically if writing initial `options.files` fails.
 *
 * @param options - Optional directory name prefix and initial seed files.
 * @returns Frozen {@link TempWorkspace} handle.
 */
export async function createTempWorkspace(
  options?: CreateTempWorkspaceOptions,
): Promise<TempWorkspace> {
  const prefix = options?.prefix ?? DEFAULT_TEMP_DIR_PREFIX
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const workspace = buildTempWorkspaceHandle(rootDir)

  if (options?.files !== undefined) {
    try {
      for (const [relativePath, content] of Object.entries(options.files)) {
        await workspace.writeTextFile(relativePath, content)
      }
    } catch (error: unknown) {
      await workspace.cleanup()
      throw error
    }
  }

  return workspace
}
