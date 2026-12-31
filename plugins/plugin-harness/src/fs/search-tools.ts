import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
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
  createErrorResult,
  createTextResult,
  errorToToolResult,
  UTF8_ENCODING,
} from '../tool-helpers.ts'
import type { SessionFileStateStore } from './file-state.ts'
import type { HarnessPathGuard } from './path-guard.ts'

const IS_WINDOWS = process.platform === 'win32'
const DEFAULT_MAX_SEARCH_RESULTS = 100
const MAX_ALLOWED_SEARCH_RESULTS = 500
const DEFAULT_GREP_CONTEXT_LINES = 0
const MAX_CONTEXT_LINES = 5
const DEFAULT_GREP_OUTPUT_MODE = 'content' as const
const BINARY_PROBE_BYTES = 8192
const MAX_SCANNABLE_FILE_BYTES = 5 * 1024 * 1024
const LINE_SPLIT_PATTERN = /\r?\n/
const REGEX_META_CHAR_PATTERN = /[\\^$+?.()|[\]{}]/
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
])

/** Input schema for the `glob` tool. */
export const GlobToolInputSchema = z
  .object({
    pattern: z.string().min(1).describe('Glob pattern supporting **, *, ?, and {a,b}'),
    path: z.string().optional().describe('Root directory to search (defaults to session cwd)'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(MAX_ALLOWED_SEARCH_RESULTS)
      .optional()
      .describe('Maximum number of matching paths to return (default 100)'),
  })
  .strict()

/** Parsed input for the `glob` tool. */
export type GlobToolInput = z.infer<typeof GlobToolInputSchema>

/** Input schema for the `grep` tool. */
export const GrepToolInputSchema = z
  .object({
    pattern: z.string().min(1).describe('Regular expression or literal string to search for'),
    path: z.string().optional().describe('Directory or file to search (defaults to session cwd)'),
    glob: z.string().optional().describe('Optional glob filter applied to relative file paths'),
    isLiteral: z.boolean().optional().describe('Treat pattern as literal text instead of RegExp'),
    isCaseInsensitive: z.boolean().optional().describe('Perform case-insensitive matching'),
    contextLines: z
      .number()
      .int()
      .min(0)
      .max(MAX_CONTEXT_LINES)
      .optional()
      .describe('Surrounding context lines per match in content mode (0-5)'),
    outputMode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe('Output format mode (default content)'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(MAX_ALLOWED_SEARCH_RESULTS)
      .optional()
      .describe('Maximum number of matches/files returned (default 100)'),
  })
  .strict()

/** Parsed input for the `grep` tool. */
export type GrepToolInput = z.infer<typeof GrepToolInputSchema>

function escapeRegexChar(ch: string): string {
  return REGEX_META_CHAR_PATTERN.test(ch) ? `\\${ch}` : ch
}

/**
 * Compile a glob pattern (`**`, `*`, `?`, `{a,b}`) into an anchored RegExp matching
 * forward-slash-normalized relative paths.
 */
export function compileGlobToRegExp(rawPattern: string): RegExp {
  const normalized = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let regexSource = '^'
  let i = 0

  while (i < normalized.length) {
    const ch = normalized[i] ?? ''
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexSource += '(?:.*/)?'
          i += 3
        } else {
          regexSource += '.*'
          i += 2
        }
      } else {
        regexSource += '[^/]*'
        i += 1
      }
      continue
    }
    if (ch === '?') {
      regexSource += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const closeIndex = normalized.indexOf('}', i + 1)
      if (closeIndex !== -1) {
        const alternatives = normalized
          .slice(i + 1, closeIndex)
          .split(',')
          .map((alt) => alt.split('').map(escapeRegexChar).join(''))
        regexSource += `(?:${alternatives.join('|')})`
        i = closeIndex + 1
        continue
      }
    }
    regexSource += escapeRegexChar(ch)
    i += 1
  }

  regexSource += '$'
  return new RegExp(regexSource, IS_WINDOWS ? 'i' : '')
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const probeEnd = Math.min(buffer.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < probeEnd; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

interface DiscoveredFile {
  readonly realPath: string
  readonly relPath: string
  readonly mtimeMs: number
  readonly sizeBytes: number
}

async function walkWorkspaceFiles(
  rootRealPath: string,
  pathGuard: HarnessPathGuard,
  signal: AbortSignal,
): Promise<DiscoveredFile[]> {
  const results: DiscoveredFile[] = []
  const stack: string[] = [rootRealPath]

  while (stack.length > 0) {
    signal.throwIfAborted()
    const currentDir = stack.pop()
    if (currentDir === undefined) continue

    let entries: Dirent[]
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue
      const fullPath = path.join(currentDir, entry.name)
      const check = await pathGuard.inspectPath(fullPath, rootRealPath).catch(() => null)
      if (check === null || check.isDenied) continue

      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath)
          const relPath = path.relative(rootRealPath, fullPath).replace(/\\/g, '/')
          results.push({
            realPath: check.realPath,
            relPath,
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.size,
          })
        } catch {
          // Ignore transient files deleted mid-walk.
        }
      }
    }
  }

  return results
}

function buildSearchMatcher(
  pattern: string,
  isLiteral: boolean,
  isCaseInsensitive: boolean,
):
  | { readonly ok: true; readonly matcher: (line: string) => boolean }
  | {
      readonly ok: false
      readonly error: string
    } {
  if (isLiteral) {
    const needle = isCaseInsensitive ? pattern.toLowerCase() : pattern
    return {
      ok: true,
      matcher: (line: string) => (isCaseInsensitive ? line.toLowerCase() : line).includes(needle),
    }
  }
  try {
    const regex = new RegExp(pattern, isCaseInsensitive ? 'i' : '')
    return { ok: true, matcher: (line: string) => regex.test(line) }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `Invalid regular expression "${pattern}": ${msg}` }
  }
}

/** Dependencies required to construct `glob` and `grep` tools. */
export interface SearchToolsDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
}

/**
 * Create the `glob` harness tool matching files recursively and sorting by `mtimeMs` descending.
 */
export function createGlobTool(deps: SearchToolsDeps): ToolEntry<GlobToolInput> {
  return {
    name: 'glob',
    description:
      'Find files matching a glob pattern (supports **, *, ?, {a,b}), sorted by most recently modified.',
    inputSchema: GlobToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_FS_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `glob` to locate files by name/path pattern instead of running shell `find`/`dir`. `.git`, `node_modules`, `dist`, and `coverage` are skipped automatically.',
    tags: ['harness', 'fs', 'search', 'glob'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const sessionCwd = deps.fileState.getCwd(ctx.sessionId)
        const targetDir = input.path ?? sessionCwd
        const check = await deps.pathGuard.assertAllowedPath(targetDir, sessionCwd)
        const maxResults = input.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS

        const patternRegex = compileGlobToRegExp(input.pattern)
        const files = await walkWorkspaceFiles(check.realPath, deps.pathGuard, ctx.signal)
        const matched = files
          .filter((file) => patternRegex.test(file.relPath))
          .sort((a, b) => b.mtimeMs - a.mtimeMs)

        const visible = matched.slice(0, maxResults)
        if (visible.length === 0) {
          return createTextResult(
            `No files matched pattern "${input.pattern}" under ${check.realPath}.`,
            {
              kind: 'glob_results',
              count: 0,
              matches: [],
            },
          )
        }

        const lines = visible.map((file) => file.relPath)
        const suffix =
          matched.length > maxResults
            ? `\n... (${String(matched.length - maxResults)} more matches omitted)`
            : ''
        return createTextResult(`${lines.join('\n')}${suffix}`, {
          kind: 'glob_results',
          count: matched.length,
          matches: lines,
        })
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}

async function collectGrepCandidateFiles(
  targetRealPath: string,
  pathGuard: HarnessPathGuard,
  globFilter: RegExp | null,
  signal: AbortSignal,
): Promise<readonly DiscoveredFile[]> {
  const targetStat = await fs.stat(targetRealPath)
  if (targetStat.isFile()) {
    return [
      {
        realPath: targetRealPath,
        relPath: path.basename(targetRealPath),
        mtimeMs: targetStat.mtimeMs,
        sizeBytes: targetStat.size,
      },
    ]
  }
  const walked = await walkWorkspaceFiles(targetRealPath, pathGuard, signal)
  return globFilter === null ? walked : walked.filter((file) => globFilter.test(file.relPath))
}

function findMatchingLineIndices(
  lines: readonly string[],
  matcher: (line: string) => boolean,
): number[] {
  const indices: number[] = []
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx] ?? ''
    if (matcher(line)) {
      indices.push(lineIdx)
    }
  }
  return indices
}

function appendGrepContentMatches(
  relPath: string,
  lines: readonly string[],
  matchLineIndices: readonly number[],
  contextLines: number,
  remainingCapacity: number,
  outputChunks: string[],
): number {
  const emittedLines = new Set<number>()
  let matchesConsumed = 0

  for (const matchIdx of matchLineIndices) {
    if (matchesConsumed >= remainingCapacity) break
    matchesConsumed += 1
    const start = Math.max(0, matchIdx - contextLines)
    const end = Math.min(lines.length - 1, matchIdx + contextLines)
    for (let i = start; i <= end; i += 1) {
      if (emittedLines.has(i)) continue
      emittedLines.add(i)
      const separator = i === matchIdx ? ':' : '-'
      outputChunks.push(`${relPath}${separator}${String(i + 1)}${separator} ${lines[i] ?? ''}`)
    }
  }

  return matchesConsumed
}

/**
 * Create the `grep` harness tool scanning UTF-8 text files while skipping binary files and ignored dirs.
 */
export function createGrepTool(deps: SearchToolsDeps): ToolEntry<GrepToolInput> {
  return {
    name: 'grep',
    description:
      'Search UTF-8 file contents by regex or literal text, skipping binary files and build artifacts.',
    inputSchema: GrepToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_FS_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `grep` to find symbols, errors, or patterns across the workspace. Set `outputMode: "files_with_matches"` for fast file discovery or `isLiteral: true` when searching raw punctuation.',
    tags: ['harness', 'fs', 'search', 'grep'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const sessionCwd = deps.fileState.getCwd(ctx.sessionId)
        const targetPath = input.path ?? sessionCwd
        const check = await deps.pathGuard.assertAllowedPath(targetPath, sessionCwd)
        const maxResults = input.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS
        const contextLines = input.contextLines ?? DEFAULT_GREP_CONTEXT_LINES
        const outputMode = input.outputMode ?? DEFAULT_GREP_OUTPUT_MODE

        const matcherOutcome = buildSearchMatcher(
          input.pattern,
          input.isLiteral === true,
          input.isCaseInsensitive === true,
        )
        if (!matcherOutcome.ok) {
          return createErrorResult(ToolErrorCode.INVALID_INPUT, matcherOutcome.error)
        }

        const globFilter = input.glob !== undefined ? compileGlobToRegExp(input.glob) : null
        const candidateFiles = await collectGrepCandidateFiles(
          check.realPath,
          deps.pathGuard,
          globFilter,
          ctx.signal,
        )

        const outputChunks: string[] = []
        let totalMatchedCount = 0

        for (const file of candidateFiles) {
          ctx.signal.throwIfAborted()
          if (file.sizeBytes > MAX_SCANNABLE_FILE_BYTES) continue
          if (totalMatchedCount >= maxResults) break

          let buffer: Buffer
          try {
            buffer = await fs.readFile(file.realPath)
          } catch {
            continue
          }
          if (isBinaryBuffer(buffer)) continue

          const lines = buffer.toString(UTF8_ENCODING).split(LINE_SPLIT_PATTERN)
          const matchLineIndices = findMatchingLineIndices(lines, matcherOutcome.matcher)
          if (matchLineIndices.length === 0) continue

          if (outputMode === 'files_with_matches') {
            outputChunks.push(file.relPath)
            totalMatchedCount += 1
            continue
          }
          if (outputMode === 'count') {
            outputChunks.push(`${file.relPath}: ${String(matchLineIndices.length)}`)
            totalMatchedCount += 1
            continue
          }

          totalMatchedCount += appendGrepContentMatches(
            file.relPath,
            lines,
            matchLineIndices,
            contextLines,
            maxResults - totalMatchedCount,
            outputChunks,
          )
        }

        if (outputChunks.length === 0) {
          return createTextResult(
            `No matches found for "${input.pattern}" under ${check.realPath}.`,
            {
              kind: 'grep_results',
              outputMode,
              matchCount: 0,
            },
          )
        }

        return createTextResult(outputChunks.join('\n'), {
          kind: 'grep_results',
          outputMode,
          matchCount: totalMatchedCount,
          isTruncated: totalMatchedCount >= maxResults,
        })
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}
