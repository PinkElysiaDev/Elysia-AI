import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  applyEdits,
  type FormattingOptions,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
} from 'jsonc-parser'
import type { z } from 'zod'
import { collectChangedJsonPaths, collectKeyedArrayStructuralPaths } from './diff-tier.ts'
import {
  formatValidationIssues,
  locateOffset,
  parseConfigOrThrow,
  parseJsoncDocument,
  toJsonPointer,
} from './parser.ts'
import {
  ConfigErrorCode,
  ConfigParseError,
  ConfigWriteLockedError,
  type ElysiaRootConfig,
  type JsoncPatchOp,
  type JsonPath,
  StaleWriteError,
} from './types.ts'

/** Default maximum atomic-rename attempts on Windows lock errors. */
export const DEFAULT_RENAME_MAX_ATTEMPTS = 10

/** Default linear backoff unit in milliseconds (`attempt * 25ms`). */
export const DEFAULT_RENAME_BACKOFF_STEP_MS = 25

/** Default maximum number of rolling configuration backups retained on disk. */
export const DEFAULT_MAX_BACKUPS = 20

const HASH_ALGORITHM = 'sha256'
const HASH_ENCODING = 'hex'
const FILE_ENCODING = 'utf8'
const TEMP_FILE_OPEN_FLAGS = 'w'
const TEMP_RANDOM_BYTE_LENGTH = 6
const TEMP_FILE_SUFFIX = '.tmp'
const DEFAULT_INDENT_SIZE = 2
const CRLF_EOL = '\r\n'
const LF_EOL = '\n'
const CR_CHAR = '\r'
const LINE_COMMENT_MARKER = '//'
const BLOCK_COMMENT_MARKER = '/*'
const LEADING_COMMA_PATTERN = /^(\s*),/
const TRAILING_COMMA_PATTERN = /^\s*,/
const TRAILING_LINE_AND_INDENT_PATTERN = /\r?\n[ \t]*$/
const JSONC_ARRAY_NODE_TYPE = 'array'
const JSONC_PROPERTY_NODE_TYPE = 'property'
const MIN_REORDERABLE_ARRAY_LENGTH = 2
const BACKUP_DIR_SEGMENTS: readonly string[] = ['data', 'backups', 'config']
const BACKUP_FILENAME_PREFIX = 'elysia.config.'
const BACKUP_FILENAME_SUFFIX = '.json'
const BACKUP_TIMESTAMP_PAD_WIDTH = 15
const BACKUP_SEQUENCE_PAD_WIDTH = 4
const PAD_ZERO_CHAR = '0'
const ENOENT_ERRNO = 'ENOENT'
const WINDOWS_LOCK_ERRNO_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])

let backupSequenceCounter = 0

/** Injectable atomic rename function signature (defaults to `fs/promises.rename`). */
export type AtomicRenameFn = (sourcePath: string, targetPath: string) => Promise<void>

/** Injectable async delay function signature for deterministic backoff tests. */
export type BackoffDelayFn = (delayMs: number) => Promise<void>

/** Options for {@link mergeAndApplyJsoncEdits}. */
export interface ThreeWayMergeOptions {
  readonly baseText: string
  readonly diskText: string
  readonly expectedRev: number
  readonly currentRev: number
  readonly edits: readonly JsoncPatchOp[]
  readonly filePath?: string
  readonly shouldAllowThreeWayMerge?: boolean
}

/** Result of merging and applying comment-preserving JSONC edits. */
export interface ThreeWayMergeResult {
  readonly nextText: string
  readonly isThreeWayMerged: boolean
  readonly externalChangedPointers: readonly string[]
}

/** Options controlling rolling backup creation in {@link createConfigBackup}. */
export interface ConfigBackupOptions {
  readonly backupDir?: string
  readonly maxBackups?: number
  readonly nowMs?: number
}

/** Options controlling atomic file replacement in {@link atomicWriteFile}. */
export interface AtomicWriteOptions {
  readonly renameFn?: AtomicRenameFn
  readonly delayFn?: BackoffDelayFn
  readonly maxAttempts?: number
  readonly backoffStepMs?: number
  readonly fileMode?: number
  /**
   * Optional staging hook invoked after `fsync`/`close` and strictly **before** `rename`.
   * If this hook throws, the temporary file is removed and `targetPath` remains untouched.
   */
  readonly beforeRename?: (tempFilePath: string) => Promise<void>
}

/** Telemetry returned after a successful {@link atomicWriteFile}. */
export interface AtomicWriteReport {
  readonly targetPath: string
  readonly attempts: number
}

/** Parameters for the full end-to-end {@link writePatchedConfigFile} pipeline. */
export interface WritePatchedConfigOptions extends AtomicWriteOptions, ConfigBackupOptions {
  readonly configPath: string
  readonly baseText: string
  readonly expectedRev: number
  readonly currentRev: number
  readonly edits: readonly JsoncPatchOp[]
  readonly shouldAllowThreeWayMerge?: boolean
  readonly schema?: z.ZodType<ElysiaRootConfig>
}

/** Result returned by {@link writePatchedConfigFile} after validation, backup, and atomic rename. */
export interface WritePatchedConfigResult {
  readonly nextText: string
  readonly nextConfig: ElysiaRootConfig
  readonly nextHash: string
  readonly backupPath: string | undefined
  readonly attempts: number
  readonly isThreeWayMerged: boolean
  readonly externalChangedPointers: readonly string[]
}

function defaultDelay(delayMs: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, delayMs)
  })
}

/**
 * Extract the string errno `code` from an unknown Node.js I/O error, if present.
 *
 * @param error - Caught error value.
 * @returns Errno code string such as `'ENOENT'` or `'EBUSY'`, or `undefined`.
 */
export function readErrnoCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const errnoCandidate = (error as { readonly code?: unknown }).code
  return typeof errnoCandidate === 'string' ? errnoCandidate : undefined
}

function detectFormattingOptions(rawText: string): FormattingOptions {
  return {
    tabSize: DEFAULT_INDENT_SIZE,
    insertSpaces: true,
    eol: rawText.includes(CRLF_EOL) ? CRLF_EOL : LF_EOL,
  }
}

/**
 * Compute a deterministic SHA-256 hex digest for configuration text snapshots.
 *
 * @param content - UTF-8 configuration content.
 * @returns Lowercase hexadecimal SHA-256 hash.
 */
export function computeContentHash(content: string): string {
  return createHash(HASH_ALGORITHM).update(content, FILE_ENCODING).digest(HASH_ENCODING)
}

function resolveSingleLineArrayDeletion(
  rawText: string,
  edit: JsoncPatchOp,
  formattingOptions: FormattingOptions,
): string | undefined {
  if (edit.value !== undefined || edit.path.length === 0) return undefined
  const targetSegment = edit.path[edit.path.length - 1]
  if (typeof targetSegment !== 'number' || !Number.isInteger(targetSegment) || targetSegment < 0) {
    return undefined
  }

  const parentPath = edit.path.slice(0, -1)
  const parsed = parseJsoncDocument(rawText)
  if (parsed.rootNode === undefined) return undefined
  const parentNode = findNodeAtLocation(parsed.rootNode, [...parentPath])
  if (parentNode?.type !== JSONC_ARRAY_NODE_TYPE) return undefined

  const startLine = locateOffset(parsed.lineStartOffsets, parentNode.offset).line
  const endOffset = parentNode.offset + Math.max(0, parentNode.length - 1)
  const endLine = locateOffset(parsed.lineStartOffsets, endOffset).line
  if (startLine !== endLine) return undefined

  // Replace single-line arrays whole because jsonc-parser's index-delete corrupts `]` when no
  // whitespace precedes it, while whole-array replacement preserves outer commas and comments.
  const currentArray: unknown = getNodeValue(parentNode)
  if (!Array.isArray(currentArray)) return undefined
  if (targetSegment >= currentArray.length) return rawText

  const nextArray = currentArray.filter((_, elementIndex) => elementIndex !== targetSegment)
  const textEdits = modify(rawText, [...parentPath], nextArray, { formattingOptions })
  return applyEdits(rawText, textEdits)
}

function containsJsoncComment(snippet: string): boolean {
  return snippet.includes(LINE_COMMENT_MARKER) || snippet.includes(BLOCK_COMMENT_MARKER)
}

function extractPreservedLeadingComment(leadingSlice: string, nextChar: string): string {
  const leadingWithoutComma = leadingSlice.replace(LEADING_COMMA_PATTERN, '$1')
  if (!containsJsoncComment(leadingWithoutComma)) return ''
  if (nextChar === LF_EOL || nextChar === CR_CHAR) {
    return leadingWithoutComma.replace(TRAILING_LINE_AND_INDENT_PATTERN, '')
  }
  return leadingWithoutComma
}

function resolveCommentPreservingPropertyDeletion(
  rawText: string,
  edit: JsoncPatchOp,
): string | undefined {
  if (
    edit.value !== undefined ||
    edit.path.length === 0 ||
    typeof edit.path[edit.path.length - 1] !== 'string'
  ) {
    return undefined
  }
  const unformattedEdits = modify(rawText, [...edit.path], undefined, {})
  if (unformattedEdits.length !== 1) return undefined
  const singleEdit = unformattedEdits[0]
  if (singleEdit === undefined || singleEdit.content.trim().length > 0) return undefined
  const editEnd = singleEdit.offset + singleEdit.length
  const removedSlice = rawText.slice(singleEdit.offset, editEnd)
  if (!containsJsoncComment(removedSlice)) return undefined

  const parsed = parseJsoncDocument(rawText)
  if (parsed.rootNode === undefined) return undefined
  const propertyNode = findNodeAtLocation(parsed.rootNode, [...edit.path])?.parent
  if (propertyNode?.type !== JSONC_PROPERTY_NODE_TYPE) return undefined

  const propertyStart = propertyNode.offset
  const propertyEnd = propertyNode.offset + propertyNode.length
  if (propertyStart < singleEdit.offset || propertyEnd > editEnd) return undefined

  const keptLeading = extractPreservedLeadingComment(
    rawText.slice(singleEdit.offset, propertyStart),
    rawText.slice(editEnd, editEnd + 1),
  )
  const trailingWithoutComma = rawText
    .slice(propertyEnd, editEnd)
    .replace(TRAILING_COMMA_PATTERN, '')
  const keptTrailing = containsJsoncComment(trailingWithoutComma) ? trailingWithoutComma : ''

  return `${rawText.slice(0, singleEdit.offset)}${keptLeading}${keptTrailing}${rawText.slice(editEnd)}`
}

/**
 * Apply an ordered list of {@link JsoncPatchOp} edits incrementally via `jsonc-parser`
 * `modify()` + `applyEdits()`, preserving all comments, blank lines, and trailing commas.
 *
 * @param rawText - Original JSONC document text.
 * @param edits - Ordered JSON Path edit operations.
 * @returns Patched JSONC text retaining original comments and line endings.
 */
export function applyJsoncEdits(rawText: string, edits: readonly JsoncPatchOp[]): string {
  const formattingOptions = detectFormattingOptions(rawText)
  let updatedText = rawText

  for (const edit of edits) {
    const inlineDeletion = resolveSingleLineArrayDeletion(updatedText, edit, formattingOptions)
    if (inlineDeletion !== undefined) {
      updatedText = inlineDeletion
      continue
    }
    const commentPreserved = resolveCommentPreservingPropertyDeletion(updatedText, edit)
    if (commentPreserved !== undefined) {
      updatedText = commentPreserved
      continue
    }
    const textEdits = modify(updatedText, [...edit.path], edit.value, {
      formattingOptions,
      ...(edit.isArrayInsertion !== undefined ? { isArrayInsertion: edit.isArrayInsertion } : {}),
    })
    updatedText = applyEdits(updatedText, textEdits)
  }

  return updatedText
}

function isValidIndexPermutation(orderedIndices: readonly number[], length: number): boolean {
  return (
    orderedIndices.length === length &&
    new Set(orderedIndices).size === length &&
    orderedIndices.every((index) => Number.isInteger(index) && index >= 0 && index < length)
  )
}

function replaceArrayWithFallback(
  rawText: string,
  arrayPath: JsonPath,
  fallbackValue: readonly unknown[],
  formattingOptions: FormattingOptions,
): string {
  return applyEdits(rawText, modify(rawText, [...arrayPath], fallbackValue, { formattingOptions }))
}

/**
 * Reorder elements of a JSONC array at `arrayPath` using raw AST element slices so
 * comments inside each object, indentation, blank lines, and trailing commas remain intact.
 *
 * Falls back to `jsonc-parser` `modify()` only when the target array AST node is absent
 * or `orderedIndices` is not a valid permutation of the array's current element count.
 *
 * @param rawText - Original JSONC document text.
 * @param arrayPath - JSON Path targeting the array node (for example `['entries']`).
 * @param orderedIndices - Permutation of `0 .. length - 1` specifying the desired order.
 * @param fallbackValue - Replacement array value used when surgical AST splicing is unavailable.
 * @returns Updated JSONC text with elements reordered in place.
 */
export function reorderJsoncArrayElements(
  rawText: string,
  arrayPath: JsonPath,
  orderedIndices: readonly number[],
  fallbackValue: readonly unknown[],
): string {
  const formattingOptions = detectFormattingOptions(rawText)
  const rootNode = parseTree(rawText)
  const arrayNode =
    rootNode !== undefined ? findNodeAtLocation(rootNode, [...arrayPath]) : undefined
  const children = arrayNode?.children

  if (arrayNode?.type !== JSONC_ARRAY_NODE_TYPE || children === undefined) {
    return replaceArrayWithFallback(rawText, arrayPath, fallbackValue, formattingOptions)
  }
  if (children.length < MIN_REORDERABLE_ARRAY_LENGTH) {
    return rawText
  }
  if (!isValidIndexPermutation(orderedIndices, children.length)) {
    return replaceArrayWithFallback(rawText, arrayPath, fallbackValue, formattingOptions)
  }

  // Replace each element slot with the reordered raw source slice so surrounding commas,
  // indentation, and comments inside each entry object are preserved verbatim.
  const rawSlices = children.map((child) =>
    rawText.slice(child.offset, child.offset + child.length),
  )
  const spliceEdits = children.map((child, slotIndex) => ({
    offset: child.offset,
    length: child.length,
    content: rawSlices[orderedIndices[slotIndex] ?? slotIndex] ?? '',
  }))
  return applyEdits(rawText, spliceEdits)
}

/**
 * Check whether two JSON Paths intersect (equal, or one is an ancestor prefix of the other).
 *
 * @param firstPath - First JSON Path segment array.
 * @param secondPath - Second JSON Path segment array.
 * @returns `true` if mutating both paths would conflict.
 */
export function hasJsonPathConflict(firstPath: JsonPath, secondPath: JsonPath): boolean {
  const sharedDepth = Math.min(firstPath.length, secondPath.length)
  for (let index = 0; index < sharedDepth; index += 1) {
    if (String(firstPath[index]) !== String(secondPath[index])) {
      return false
    }
  }
  return true
}

/**
 * Find all caller edit pointers that conflict with externally changed paths.
 *
 * @param externalPaths - Paths modified externally between baseline and disk.
 * @param editPaths - Paths targeted by the caller's patch operations.
 * @returns Deduplicated list of conflicting RFC 6901 JSON Pointers.
 */
export function findConflictingPointers(
  externalPaths: readonly JsonPath[],
  editPaths: readonly JsonPath[],
): readonly string[] {
  const conflicts = new Set<string>()

  for (const editPath of editPaths) {
    const hasOverlap = externalPaths.some((externalPath) =>
      hasJsonPathConflict(externalPath, editPath),
    )
    if (hasOverlap) {
      conflicts.add(toJsonPointer(editPath))
    }
  }

  return [...conflicts]
}

function resolveMergeConflictPointers(
  shouldAllowMerge: boolean,
  conflictBasisPaths: readonly JsonPath[],
  editPaths: readonly JsonPath[],
  externalPointers: readonly string[],
): readonly string[] {
  if (shouldAllowMerge) {
    return findConflictingPointers(conflictBasisPaths, editPaths)
  }
  return externalPointers.length > 0 ? externalPointers : [toJsonPointer([])]
}

function resolveThreeWayMerge(
  options: ThreeWayMergeOptions,
  shouldAllowMerge: boolean,
): ThreeWayMergeResult {
  const baseDocument = parseJsoncDocument(options.baseText, options.filePath)
  const diskDocument = parseJsoncDocument(options.diskText, options.filePath)
  if (diskDocument.syntaxIssues.length > 0) {
    throw new ConfigParseError({
      code: ConfigErrorCode.SYNTAX_ERROR,
      message: formatValidationIssues(diskDocument.syntaxIssues),
      issues: diskDocument.syntaxIssues,
    })
  }

  const externalPaths = collectChangedJsonPaths(baseDocument.value, diskDocument.value)
  const structuralKeyedArrayPaths = collectKeyedArrayStructuralPaths(
    baseDocument.value,
    diskDocument.value,
  )
  const externalPointers = externalPaths.map((segments) => toJsonPointer(segments))
  const editPaths = options.edits.map((edit) => edit.path)
  const conflictBasisPaths = [...externalPaths, ...structuralKeyedArrayPaths]

  const conflictPointers = resolveMergeConflictPointers(
    shouldAllowMerge,
    conflictBasisPaths,
    editPaths,
    externalPointers,
  )

  if (conflictPointers.length > 0) {
    throw new StaleWriteError({
      expectedRev: options.expectedRev,
      currentRev: options.currentRev,
      conflictPointers,
    })
  }

  // Replaying caller edits on top of diskText keeps both external human changes and comments.
  return {
    nextText: applyJsoncEdits(options.diskText, options.edits),
    isThreeWayMerged: true,
    externalChangedPointers: externalPointers,
  }
}

/**
 * Perform optimistic revision verification, three-way path conflict detection against
 * external disk edits, and comment-preserving JSONC patch application.
 *
 * @param options - Baseline text, fresh disk text, revision numbers, and edits.
 * @returns Merged JSONC text plus three-way merge metadata.
 * @throws {StaleWriteError} When revision checks fail or external edits overlap caller paths.
 * @throws {ConfigParseError} When external disk text contains invalid JSONC syntax.
 */
export function mergeAndApplyJsoncEdits(options: ThreeWayMergeOptions): ThreeWayMergeResult {
  if (options.expectedRev !== options.currentRev) {
    throw new StaleWriteError({
      expectedRev: options.expectedRev,
      currentRev: options.currentRev,
      conflictPointers: options.edits.map((edit) => toJsonPointer(edit.path)),
    })
  }

  const hasExternalDiskChange =
    computeContentHash(options.diskText) !== computeContentHash(options.baseText)
  if (!hasExternalDiskChange) {
    return {
      nextText: applyJsoncEdits(options.diskText, options.edits),
      isThreeWayMerged: false,
      externalChangedPointers: [],
    }
  }

  const shouldAllowMerge = options.shouldAllowThreeWayMerge ?? true
  return resolveThreeWayMerge(options, shouldAllowMerge)
}

function isManagedBackupFilename(filename: string): boolean {
  return filename.startsWith(BACKUP_FILENAME_PREFIX) && filename.endsWith(BACKUP_FILENAME_SUFFIX)
}

async function pruneExcessBackups(backupDir: string, maxBackups: number): Promise<void> {
  const filenames = (await readdir(backupDir)).filter(isManagedBackupFilename).sort()
  const excessCount = filenames.length - maxBackups
  if (excessCount <= 0) return

  for (const outdatedName of filenames.slice(0, excessCount)) {
    await unlink(path.join(backupDir, outdatedName))
  }
}

/**
 * Snapshot the current on-disk configuration file into `data/backups/config/` and
 * enforce the rolling retention ceiling (default 20 backups).
 *
 * @param configPath - Absolute or relative path to `elysia.config.json`.
 * @param options - Optional backup directory, retention ceiling, and clock override.
 * @returns Path of the created backup file, or `undefined` if `configPath` does not exist yet.
 */
export async function createConfigBackup(
  configPath: string,
  options?: ConfigBackupOptions,
): Promise<string | undefined> {
  let existingContent: string
  try {
    existingContent = await readFile(configPath, FILE_ENCODING)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) return undefined
    throw error
  }

  const backupDir =
    options?.backupDir ?? path.join(path.dirname(configPath), ...BACKUP_DIR_SEGMENTS)
  const maxBackups = options?.maxBackups ?? DEFAULT_MAX_BACKUPS
  const timestampMs = options?.nowMs ?? Date.now()
  backupSequenceCounter += 1

  const paddedTimestamp = String(timestampMs).padStart(BACKUP_TIMESTAMP_PAD_WIDTH, PAD_ZERO_CHAR)
  const paddedSequence = String(backupSequenceCounter).padStart(
    BACKUP_SEQUENCE_PAD_WIDTH,
    PAD_ZERO_CHAR,
  )
  const backupFilename = `${BACKUP_FILENAME_PREFIX}${paddedTimestamp}-${paddedSequence}${BACKUP_FILENAME_SUFFIX}`
  const backupFilePath = path.join(backupDir, backupFilename)

  await mkdir(backupDir, { recursive: true })
  await writeFile(backupFilePath, existingContent, FILE_ENCODING)
  await pruneExcessBackups(backupDir, maxBackups)

  return backupFilePath
}

async function writeTempFileAndSync(
  tempFilePath: string,
  content: string,
  fileMode?: number,
): Promise<void> {
  const tempFile = await open(tempFilePath, TEMP_FILE_OPEN_FLAGS, fileMode)
  try {
    await tempFile.writeFile(content, FILE_ENCODING)
    await tempFile.sync()
  } finally {
    await tempFile.close()
  }
}

async function removeTempFileQuietly(tempFilePath: string): Promise<void> {
  try {
    await unlink(tempFilePath)
  } catch (error: unknown) {
    const errnoCode = readErrnoCode(error)
    if (
      errnoCode === ENOENT_ERRNO ||
      (errnoCode !== undefined && WINDOWS_LOCK_ERRNO_CODES.has(errnoCode))
    ) {
      return
    }
    throw error
  }
}

async function renameWithLockRetry(
  tempFilePath: string,
  targetPath: string,
  options: {
    readonly renameFn: AtomicRenameFn
    readonly delayFn: BackoffDelayFn
    readonly maxAttempts: number
    readonly backoffStepMs: number
  },
): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await options.renameFn(tempFilePath, targetPath)
      return attempt
    } catch (error: unknown) {
      const errnoCode = readErrnoCode(error)
      const isLockError = errnoCode !== undefined && WINDOWS_LOCK_ERRNO_CODES.has(errnoCode)
      if (!isLockError) {
        await removeTempFileQuietly(tempFilePath)
        throw error
      }
      if (attempt >= options.maxAttempts) {
        await removeTempFileQuietly(tempFilePath)
        throw new ConfigWriteLockedError({
          targetPath,
          attempts: options.maxAttempts,
          errnoCode,
          cause: error,
        })
      }
      await options.delayFn(options.backoffStepMs * attempt)
    }
  }
}

/**
 * Atomically replace `targetPath` by writing to a same-directory `.tmp` file,
 * flushing with `fsync`, and executing `rename` with linear backoff retries
 * (`25ms * attempt`, up to 10 attempts) on Windows `EACCES` / `EBUSY` / `EPERM` locks.
 *
 * @param targetPath - Destination file path.
 * @param content - UTF-8 content to persist.
 * @param options - Optional injectable `renameFn`, `delayFn`, retry parameters, and POSIX file mode.
 * @returns Attempt count telemetry once replacement succeeds.
 * @throws {ConfigWriteLockedError} When all lock retries are exhausted (temp file cleaned, original intact).
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<AtomicWriteReport> {
  const targetDir = path.dirname(targetPath)
  const randomSuffix = randomBytes(TEMP_RANDOM_BYTE_LENGTH).toString(HASH_ENCODING)
  const tempFilePath = path.join(
    targetDir,
    `${path.basename(targetPath)}.${String(process.pid)}.${randomSuffix}${TEMP_FILE_SUFFIX}`,
  )

  await mkdir(targetDir, { recursive: true })
  try {
    await writeTempFileAndSync(tempFilePath, content, options?.fileMode)
    if (options?.beforeRename !== undefined) {
      await options.beforeRename(tempFilePath)
    }
  } catch (error: unknown) {
    await removeTempFileQuietly(tempFilePath)
    throw error
  }

  const attempts = await renameWithLockRetry(tempFilePath, targetPath, {
    renameFn: options?.renameFn ?? rename,
    delayFn: options?.delayFn ?? defaultDelay,
    maxAttempts: Math.max(1, options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS),
    backoffStepMs: options?.backoffStepMs ?? DEFAULT_RENAME_BACKOFF_STEP_MS,
  })

  return { targetPath, attempts }
}

/**
 * Execute the full machine-safe configuration write-back pipeline:
 * 1. Read latest on-disk text and perform three-way conflict detection + comment-preserving patching;
 * 2. Run the synchronous JSONC + Zod v4 pre-validation gate before touching disk;
 * 3. Write a rolling backup into `data/backups/config/`;
 * 4. Persist via same-directory `.tmp` → `fsync` → Windows lock-retry atomic `rename`.
 *
 * @param options - Target path, revision metadata, edits, validation schema, and I/O hooks.
 * @returns Validated configuration, patched JSONC text, content hash, and backup/retry metadata.
 * @throws {StaleWriteError} When revision or three-way path conflicts occur.
 * @throws {ConfigParseError} When pre-validation fails (leaves disk and backups untouched).
 * @throws {ConfigWriteLockedError} When atomic rename exhausts all lock retries.
 */
export async function writePatchedConfigFile(
  options: WritePatchedConfigOptions,
): Promise<WritePatchedConfigResult> {
  const diskText = await readFile(options.configPath, FILE_ENCODING)
  const merged = mergeAndApplyJsoncEdits({
    baseText: options.baseText,
    diskText,
    expectedRev: options.expectedRev,
    currentRev: options.currentRev,
    edits: options.edits,
    filePath: options.configPath,
    shouldAllowThreeWayMerge: options.shouldAllowThreeWayMerge,
  })

  // Validate completely in memory before creating backups or touching the target file.
  const nextConfig = parseConfigOrThrow(merged.nextText, {
    filePath: options.configPath,
    schema: options.schema,
  })

  const backupPath = await createConfigBackup(options.configPath, {
    backupDir: options.backupDir,
    maxBackups: options.maxBackups,
    nowMs: options.nowMs,
  })

  const writeReport = await atomicWriteFile(options.configPath, merged.nextText, {
    renameFn: options.renameFn,
    delayFn: options.delayFn,
    maxAttempts: options.maxAttempts,
    backoffStepMs: options.backoffStepMs,
    fileMode: options.fileMode,
  })

  return {
    nextText: merged.nextText,
    nextConfig,
    nextHash: computeContentHash(merged.nextText),
    backupPath,
    attempts: writeReport.attempts,
    isThreeWayMerged: merged.isThreeWayMerged,
    externalChangedPointers: merged.externalChangedPointers,
  }
}
