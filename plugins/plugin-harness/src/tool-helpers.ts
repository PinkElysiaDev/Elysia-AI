import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ContentBlockType,
  ToolErrorCode,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from '@elysia-ai/agent'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { SessionFileStateStore } from './fs/file-state.ts'
import type { HarnessPathGuard, ResolvedPathCheck } from './fs/path-guard.ts'

const DEFAULT_DIFF_CONTEXT_LINES = 3
const MAX_DIFF_LINES = 200
const TEMP_FILE_RANDOM_BYTES = 6
const DEFAULT_HARNESS_ERROR_HTTP_STATUS = 400
const SHA256_ALGORITHM = 'sha256' as const
const CRLF_GLOBAL_PATTERN = /\r\n/g
const LF_GLOBAL_PATTERN = /\n/g

/** Whether the current host runtime is Windows (`win32`). */
export const IS_WINDOWS = process.platform === 'win32'

/** Canonical Node.js errno code for missing files or directories. */
export const ERRNO_ENOENT = 'ENOENT' as const

/** Canonical UTF-8 encoding identifier shared across harness filesystem helpers. */
export const UTF8_ENCODING = 'utf8' as const

/** Canonical hexadecimal encoding identifier shared across digest and temp-name helpers. */
export const HEX_ENCODING = 'hex' as const

/** Regular expression splitting CRLF or LF line breaks. */
export const LINE_SPLIT_PATTERN = /\r?\n/

/** Canonical LF line ending string. */
export const LF = '\n' as const

/** Canonical CRLF line ending string. */
export const CRLF = '\r\n' as const

/** Detected line-ending style of a text file. */
export type LineEndingStyle = typeof CRLF | typeof LF

/** Resolved per-call session working directory and optional extra authorized root. */
export interface SessionPathScope {
  /** Active persistent session working directory. */
  readonly sessionCwd: string
  /** Optional Turn-level working directory authorized alongside configured workspace roots. */
  readonly extraAuthorizedRoot: string | undefined
}

/** Dependencies required to resolve and guard session-scoped paths. */
export interface SessionPathDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
}

/** Summary returned by {@link generateUnifiedDiff}. */
export interface UnifiedDiffSummary {
  /** Compact unified diff text (truncated cleanly if exceeding max lines). */
  readonly diff: string
  /** Number of added lines (`+`). */
  readonly linesAdded: number
  /** Number of removed lines (`-`). */
  readonly linesRemoved: number
}

/** Build a successful plain-text {@link ToolExecutionResult}. */
export function createTextResult(
  text: string,
  metadata?: Readonly<Record<string, unknown>>,
): ToolExecutionResult {
  return {
    ok: true,
    content: [{ type: ContentBlockType.TEXT, text }],
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

/** Build a failed {@link ToolExecutionResult} with a stable error code. */
export function createErrorResult(
  errorCode: string,
  message: string,
  options?: {
    readonly isRetryable?: boolean
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): ToolExecutionResult {
  return {
    ok: false,
    errorCode,
    content: [{ type: ContentBlockType.TEXT, text: message }],
    ...(options?.isRetryable !== undefined ? { isRetryable: options.isRetryable } : {}),
    ...(options?.metadata !== undefined ? { metadata: options.metadata } : {}),
  }
}

/** Convert an unknown caught error into a failed {@link ToolExecutionResult}. */
export function errorToToolResult(error: unknown, fallbackCode?: string): ToolExecutionResult {
  if (ElysiaError.is(error)) {
    return createErrorResult(error.code, error.message, { isRetryable: error.retryable })
  }
  const message = error instanceof Error ? error.message : String(error)
  return createErrorResult(fallbackCode ?? ToolErrorCode.EXECUTION_FAILED, message, {
    isRetryable: false,
  })
}

/** Create a tool-domain {@link ElysiaError} for harness guard or execution failures. */
export function createHarnessError(
  code: string,
  message: string,
  httpStatus = DEFAULT_HARNESS_ERROR_HTTP_STATUS,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.TOOL,
    message,
    httpStatus,
    retryable: false,
    details,
  })
}

/** Read a Node.js errno code from an unknown caught value, if present. */
export function readErrnoCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Compute SHA-256 hex digest of a buffer or UTF-8 string. */
export function computeSha256Hex(content: Buffer | string): string {
  return crypto.createHash(SHA256_ALGORITHM).update(content).digest(HEX_ENCODING)
}

/** Resolve an optional session `workingDirectory` against `defaultRoot`. */
export function resolveWorkingRoot(
  defaultRoot: string,
  workingDirectory?: string,
): string | undefined {
  const trimmed = workingDirectory?.trim()
  if (trimmed === undefined || trimmed.length === 0) return undefined
  return path.resolve(defaultRoot, trimmed)
}

/**
 * Resolve the effective session `cwd` and optional extra authorized root
 * from the active {@link ToolExecutionContext}.
 */
export function resolveSessionPathScope(
  deps: SessionPathDeps,
  ctx: Pick<ToolExecutionContext, 'sessionId' | 'workingDirectory'>,
): SessionPathScope {
  return {
    sessionCwd: deps.fileState.resolveEffectiveCwd(ctx.sessionId, ctx.workingDirectory),
    extraAuthorizedRoot: resolveWorkingRoot(deps.pathGuard.getPrimaryRoot(), ctx.workingDirectory),
  }
}

/**
 * Resolve session path scope and verify that `targetPath` (or the active session `cwd`
 * when omitted) passes all {@link HarnessPathGuard} checks.
 */
export function assertSessionAllowedPath(
  deps: SessionPathDeps,
  ctx: Pick<ToolExecutionContext, 'sessionId' | 'workingDirectory'>,
  targetPath?: string,
): Promise<ResolvedPathCheck> {
  const { sessionCwd, extraAuthorizedRoot } = resolveSessionPathScope(deps, ctx)
  return deps.pathGuard.assertAllowedPath(targetPath ?? sessionCwd, sessionCwd, extraAuthorizedRoot)
}

/** Detect dominant line ending style (`\r\n` vs `\n`) from existing text. */
export function detectLineEnding(text: string): LineEndingStyle {
  return text.includes(CRLF) ? CRLF : LF
}

/** Normalize line endings in `text` to LF (`\n`). */
export function normalizeToLf(text: string): string {
  return text.replace(CRLF_GLOBAL_PATTERN, LF)
}

/** Apply a target {@link LineEndingStyle} to LF-normalized text. */
export function applyLineEnding(lfText: string, style: LineEndingStyle): string {
  if (style === LF) return lfText
  return lfText.replace(LF_GLOBAL_PATTERN, CRLF)
}

/**
 * Atomically write `content` to `filePath` via a sibling temporary file + `rename`.
 * Automatically creates missing parent directories.
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const parentDir = path.dirname(filePath)
  await fs.mkdir(parentDir, { recursive: true })
  const tempName = `.${path.basename(filePath)}.elysia-${crypto.randomBytes(TEMP_FILE_RANDOM_BYTES).toString(HEX_ENCODING)}.tmp`
  const tempPath = path.join(parentDir, tempName)

  try {
    await fs.writeFile(tempPath, content, UTF8_ENCODING)
    await fs.rename(tempPath, filePath)
  } catch (error: unknown) {
    await fs.unlink(tempPath).catch(() => undefined)
    throw error
  }
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = normalizeToLf(text)
  const lines = normalized.split(LF)
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

function formatHunkHeader(
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
): string {
  return `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`
}

/**
 * Generate a compact unified diff between `beforeText` and `afterText` with
 * line-change counts, trimming common prefix/suffix lines to keep output concise.
 */
export function generateUnifiedDiff(
  fileLabel: string,
  beforeText: string,
  afterText: string,
  contextLines = DEFAULT_DIFF_CONTEXT_LINES,
): UnifiedDiffSummary {
  const oldLines = splitDiffLines(beforeText)
  const newLines = splitDiffLines(afterText)

  let prefixLen = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1
  }

  let suffixLen = 0
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }

  const oldMidEnd = oldLines.length - suffixLen
  const newMidEnd = newLines.length - suffixLen
  const linesRemoved = oldMidEnd - prefixLen
  const linesAdded = newMidEnd - prefixLen

  if (linesAdded === 0 && linesRemoved === 0) {
    return { diff: '', linesAdded: 0, linesRemoved: 0 }
  }

  const ctxStart = Math.max(0, prefixLen - contextLines)
  const oldCtxEnd = Math.min(oldLines.length, oldMidEnd + contextLines)
  const newCtxEnd = Math.min(newLines.length, newMidEnd + contextLines)

  const diffLines: string[] = [
    `--- a/${fileLabel}`,
    `+++ b/${fileLabel}`,
    formatHunkHeader(ctxStart + 1, oldCtxEnd - ctxStart, ctxStart + 1, newCtxEnd - ctxStart),
  ]

  for (let i = ctxStart; i < prefixLen; i += 1) {
    diffLines.push(` ${oldLines[i] ?? ''}`)
  }
  for (let i = prefixLen; i < oldMidEnd; i += 1) {
    diffLines.push(`-${oldLines[i] ?? ''}`)
  }
  for (let i = prefixLen; i < newMidEnd; i += 1) {
    diffLines.push(`+${newLines[i] ?? ''}`)
  }
  for (let i = oldMidEnd; i < oldCtxEnd; i += 1) {
    diffLines.push(` ${oldLines[i] ?? ''}`)
  }

  const diffText =
    diffLines.length > MAX_DIFF_LINES
      ? `${diffLines.slice(0, MAX_DIFF_LINES).join(LF)}${LF}... (${String(diffLines.length - MAX_DIFF_LINES)} more diff lines truncated)`
      : diffLines.join(LF)

  return { diff: diffText, linesAdded, linesRemoved }
}
