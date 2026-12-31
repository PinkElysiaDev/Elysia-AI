import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ContentBlockType,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { z } from 'zod'
import { HARNESS_FS_READ_CAPABILITY } from '../capabilities.ts'
import {
  assertSessionAllowedPath,
  computeSha256Hex,
  createErrorResult,
  createTextResult,
  ERRNO_ENOENT,
  errorToToolResult,
  LF,
  LINE_SPLIT_PATTERN,
  readErrnoCode,
  UTF8_ENCODING,
} from '../tool-helpers.ts'
import type { SessionFileStateStore } from './file-state.ts'
import type { HarnessPathGuard } from './path-guard.ts'

const DEFAULT_READ_OFFSET = 1
const DEFAULT_READ_LIMIT = 2000
const MAX_READ_LIMIT = 4000
const MAX_LINE_CHARS = 2000
const MAX_READ_BYTES = 64 * 1024
const LINE_NUMBER_WIDTH = 6
const MAX_ENOENT_SUGGESTIONS = 3
const MAX_EDIT_DISTANCE_THRESHOLD = 4
const SUGGESTION_NAME_RATIO_DIVISOR = 2
const MAX_DIRECTORY_ENTRIES = 200
const BASE64_ENCODING = 'base64' as const
const TAB_CHAR = '\t' as const

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const PDF_EXTENSION = '.pdf'
const PDF_MIME_TYPE = 'application/pdf'

/** Input schema for the `read` tool. */
export const ReadToolInputSchema = z
  .object({
    filePath: z.string().min(1).describe('Absolute or workspace-relative path to read'),
    offset: z.number().int().min(1).optional().describe('1-based starting line number (default 1)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_READ_LIMIT)
      .optional()
      .describe('Maximum number of lines to return (default 2000, max 4000)'),
    forceRefresh: z
      .boolean()
      .optional()
      .describe('Bypass unchanged-read deduplication cache and return full contents'),
  })
  .strict()

/** Parsed input for the `read` tool. */
export type ReadToolInput = z.infer<typeof ReadToolInputSchema>

function computeLevenshteinDistance(source: string, target: string): number {
  const sourceLen = source.length
  const targetLen = target.length
  const prevRow = new Array<number>(targetLen + 1)
  const currRow = new Array<number>(targetLen + 1)
  for (let col = 0; col <= targetLen; col += 1) prevRow[col] = col

  for (let row = 1; row <= sourceLen; row += 1) {
    currRow[0] = row
    for (let col = 1; col <= targetLen; col += 1) {
      const cost = source[row - 1] === target[col - 1] ? 0 : 1
      const deleteCost = (prevRow[col] ?? 0) + 1
      const insertCost = (currRow[col - 1] ?? 0) + 1
      const substituteCost = (prevRow[col - 1] ?? 0) + cost
      currRow[col] = Math.min(deleteCost, insertCost, substituteCost)
    }
    for (let col = 0; col <= targetLen; col += 1) prevRow[col] = currRow[col] ?? 0
  }
  return prevRow[targetLen] ?? sourceLen
}

async function suggestSimilarFilenames(targetPath: string): Promise<readonly string[]> {
  const parentDir = path.dirname(targetPath)
  const targetName = path.basename(targetPath).toLowerCase()
  try {
    const entries = await fs.readdir(parentDir)
    const ranked = entries
      .map((name) => ({
        name,
        distance: computeLevenshteinDistance(targetName, name.toLowerCase()),
      }))
      .filter(
        (item) =>
          item.distance <=
          Math.max(
            MAX_EDIT_DISTANCE_THRESHOLD,
            Math.floor(targetName.length / SUGGESTION_NAME_RATIO_DIVISOR),
          ),
      )
      .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    return ranked.slice(0, MAX_ENOENT_SUGGESTIONS).map((item) => item.name)
  } catch {
    return []
  }
}

async function formatDirectoryListing(dirPath: string): Promise<ToolExecutionResult> {
  const dirents = await fs.readdir(dirPath, { withFileTypes: true })
  const sorted = dirents
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b))
  const isTruncated = sorted.length > MAX_DIRECTORY_ENTRIES
  const visible = isTruncated ? sorted.slice(0, MAX_DIRECTORY_ENTRIES) : sorted
  const footer = isTruncated
    ? `${LF}... (${String(sorted.length - MAX_DIRECTORY_ENTRIES)} more entries omitted)`
    : ''
  return createTextResult(`Directory listing for ${dirPath}:${LF}${visible.join(LF)}${footer}`, {
    kind: 'directory_listing',
    filePath: dirPath,
    entryCount: sorted.length,
  })
}

function formatNumberedTextWindow(
  rawText: string,
  offset: number,
  limit: number,
): {
  readonly formatted: string
  readonly totalLines: number
  readonly endLine: number
  readonly isTruncatedByBytes: boolean
} {
  const allLines = rawText.split(LINE_SPLIT_PATTERN)
  const totalLines = allLines.length
  const startIndex = Math.max(0, offset - 1)
  if (startIndex >= totalLines) {
    return {
      formatted: `[Offset ${String(offset)} exceeds file length of ${String(totalLines)} lines]`,
      totalLines,
      endLine: totalLines,
      isTruncatedByBytes: false,
    }
  }

  const endIndexExclusive = Math.min(totalLines, startIndex + limit)
  const outputLines: string[] = []
  let byteCount = 0
  let lastLineShown = startIndex
  let isTruncatedByBytes = false

  for (let i = startIndex; i < endIndexExclusive; i += 1) {
    const rawLine = allLines[i] ?? ''
    const displayLine =
      rawLine.length > MAX_LINE_CHARS
        ? `${rawLine.slice(0, MAX_LINE_CHARS)} ... [line truncated at ${String(MAX_LINE_CHARS)} chars]`
        : rawLine
    const formattedLine = `${String(i + 1).padStart(LINE_NUMBER_WIDTH, ' ')}${TAB_CHAR}${displayLine}`
    const lineBytes = Buffer.byteLength(formattedLine, UTF8_ENCODING) + 1

    if (outputLines.length > 0 && byteCount + lineBytes > MAX_READ_BYTES) {
      isTruncatedByBytes = true
      break
    }

    outputLines.push(formattedLine)
    byteCount += lineBytes
    lastLineShown = i + 1
  }

  const hasMore = lastLineShown < totalLines
  let body = outputLines.join(LF)
  if (isTruncatedByBytes) {
    body += `${LF}[Output capped at ${String(MAX_READ_BYTES)} bytes; continue with offset=${String(lastLineShown + 1)}]`
  } else if (hasMore) {
    body += `${LF}[Showing lines ${String(offset)}-${String(lastLineShown)} of ${String(totalLines)}; continue with offset=${String(lastLineShown + 1)}]`
  }

  return { formatted: body, totalLines, endLine: lastLineShown, isTruncatedByBytes }
}

async function tryReadBinaryAttachment(
  realPath: string,
  sizeBytes: number,
): Promise<ToolExecutionResult | null> {
  const ext = path.extname(realPath).toLowerCase()
  const imageMime = IMAGE_MIME_BY_EXT[ext]
  if (imageMime !== undefined) {
    const buffer = await fs.readFile(realPath)
    return {
      ok: true,
      content: [
        {
          type: ContentBlockType.IMAGE,
          mimeType: imageMime,
          dataBase64: buffer.toString(BASE64_ENCODING),
        },
      ],
      metadata: { kind: 'file_read_image', filePath: realPath, sizeBytes },
    }
  }

  if (ext === PDF_EXTENSION) {
    const buffer = await fs.readFile(realPath)
    return {
      ok: true,
      content: [
        {
          type: ContentBlockType.FILE,
          name: path.basename(realPath),
          mimeType: PDF_MIME_TYPE,
          ref: realPath,
          dataBase64: buffer.toString(BASE64_ENCODING),
        },
      ],
      metadata: { kind: 'file_read_pdf', filePath: realPath, sizeBytes },
    }
  }

  return null
}

async function readTextFileWithCache(
  deps: ReadToolDeps,
  sessionId: string,
  realPath: string,
  stat: Stats,
  offset: number,
  limit: number,
  isForceRefresh: boolean,
): Promise<ToolExecutionResult> {
  if (!isForceRefresh) {
    const cached = deps.fileState.getUnchangedReadRange(
      sessionId,
      realPath,
      offset,
      limit,
      stat.mtimeMs,
      stat.size,
    )
    if (cached !== undefined) {
      return createTextResult(
        `[File unchanged since last read in this session: ${realPath} (${String(cached.totalLines)} lines)]`,
        {
          kind: 'file_read_unchanged',
          filePath: realPath,
          totalLines: cached.totalLines,
        },
      )
    }
  }

  const buffer = await fs.readFile(realPath)
  const rawText = buffer.toString(UTF8_ENCODING)
  const sha256 = computeSha256Hex(buffer)
  const formatted = formatNumberedTextWindow(rawText, offset, limit)

  deps.fileState.recordObservation(sessionId, {
    realPath,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    sha256,
    observedAt: Date.now(),
  })
  deps.fileState.recordReadRange(sessionId, realPath, offset, limit, {
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    totalLines: formatted.totalLines,
  })

  return createTextResult(formatted.formatted, {
    kind: 'file_read',
    filePath: realPath,
    offset,
    endLine: formatted.endLine,
    totalLines: formatted.totalLines,
    isTruncatedByBytes: formatted.isTruncatedByBytes,
  })
}

async function statFileOrNotFoundResult(
  realPath: string,
  displayPath: string,
): Promise<
  | { readonly ok: true; readonly stat: Stats }
  | { readonly ok: false; readonly result: ToolExecutionResult }
> {
  try {
    return { ok: true, stat: await fs.stat(realPath) }
  } catch (error: unknown) {
    if (readErrnoCode(error) !== ERRNO_ENOENT) {
      throw error
    }
    const suggestions = await suggestSimilarFilenames(realPath)
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : ''
    return {
      ok: false,
      result: createErrorResult(
        ToolErrorCode.EXECUTION_FAILED,
        `File not found: ${displayPath}.${hint}`,
      ),
    }
  }
}

/** Dependencies required to construct the `read` tool. */
export interface ReadToolDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
}

/**
 * Create the `read` harness tool with line numbering, unchanged-read deduplication,
 * multimodal image/PDF support, ENOENT filename suggestions, and directory listing fallback.
 */
export function createReadTool(deps: ReadToolDeps): ToolEntry<ReadToolInput> {
  return {
    name: 'read',
    description:
      'Read a text file with line numbers, inspect an image/PDF attachment, or list a directory.',
    inputSchema: ReadToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_FS_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `read` before modifying any existing file with `write` or `edit`. Pass `offset`/`limit` for large files and `forceRefresh: true` only when you need to bypass the unchanged-file stub.',
    tags: ['harness', 'fs', 'read'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const check = await assertSessionAllowedPath(deps, ctx, input.filePath)
        const statOutcome = await statFileOrNotFoundResult(check.realPath, input.filePath)
        if (!statOutcome.ok) {
          return statOutcome.result
        }

        if (statOutcome.stat.isDirectory()) {
          return await formatDirectoryListing(check.realPath)
        }

        const binaryResult = await tryReadBinaryAttachment(check.realPath, statOutcome.stat.size)
        if (binaryResult !== null) {
          return binaryResult
        }

        return await readTextFileWithCache(
          deps,
          ctx.sessionId,
          check.realPath,
          statOutcome.stat,
          input.offset ?? DEFAULT_READ_OFFSET,
          input.limit ?? DEFAULT_READ_LIMIT,
          input.forceRefresh === true,
        )
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}
