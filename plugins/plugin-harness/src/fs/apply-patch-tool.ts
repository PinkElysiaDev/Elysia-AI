import fs from 'node:fs/promises'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { z } from 'zod'
import { HARNESS_FS_WRITE_CAPABILITY } from '../capabilities.ts'
import {
  applyLineEnding,
  createErrorResult,
  createTextResult,
  detectLineEnding,
  errorToToolResult,
  generateUnifiedDiff,
  LF,
  normalizeToLf,
  UTF8_ENCODING,
} from '../tool-helpers.ts'
import type { SessionFileStateStore } from './file-state.ts'
import type { HarnessPathGuard } from './path-guard.ts'

const BEGIN_PATCH_MARKER = '*** Begin Patch'
const END_PATCH_MARKER = '*** End Patch'
const DIRECTIVE_PREFIX = '*** '
const ADD_FILE_PREFIX = '*** Add File: '
const UPDATE_FILE_PREFIX = '*** Update File: '
const DELETE_FILE_PREFIX = '*** Delete File: '
const HUNK_HEADER_PREFIX = '@@'
const HUNK_CONTEXT_PREFIX = ' '
const HUNK_REMOVE_PREFIX = '-'
const HUNK_ADD_PREFIX = '+'

/** Input schema for the transactional `apply_patch` tool. */
export const ApplyPatchToolInputSchema = z
  .object({
    patch: z
      .string()
      .min(1)
      .describe('Patch envelope starting with `*** Begin Patch` and ending with `*** End Patch`'),
  })
  .strict()

/** Parsed input for the `apply_patch` tool. */
export type ApplyPatchToolInput = z.infer<typeof ApplyPatchToolInputSchema>

interface PatchHunkLine {
  readonly kind: 'context' | 'remove' | 'add'
  readonly text: string
}

interface PatchHunk {
  readonly lines: readonly PatchHunkLine[]
}

type PatchOperation =
  | { readonly kind: 'add'; readonly filePath: string; readonly lines: readonly string[] }
  | { readonly kind: 'delete'; readonly filePath: string }
  | { readonly kind: 'update'; readonly filePath: string; readonly hunks: readonly PatchHunk[] }

interface PlannedPatchAction {
  readonly kind: 'add' | 'update' | 'delete'
  readonly displayPath: string
  readonly realPath: string
  readonly hasExistingFile: boolean
  readonly previousContent: string
  readonly nextContent: string | null
  readonly linesAdded: number
  readonly linesRemoved: number
}

interface PatchFileSummary {
  readonly filePath: string
  readonly operation: 'add' | 'update' | 'delete'
  readonly linesAdded: number
  readonly linesRemoved: number
}

type ParseOperationStep =
  | { readonly ok: true; readonly operation: PatchOperation; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string }

function parseAddFileOperation(
  bodyLines: readonly string[],
  startIndex: number,
  filePath: string,
): ParseOperationStep {
  if (filePath.length === 0) {
    return { ok: false, error: 'Add File directive requires a path.' }
  }
  let idx = startIndex
  const addLines: string[] = []
  while (idx < bodyLines.length && !(bodyLines[idx] ?? '').startsWith(DIRECTIVE_PREFIX)) {
    const entry = bodyLines[idx] ?? ''
    if (!entry.startsWith(HUNK_ADD_PREFIX)) {
      return {
        ok: false,
        error: `Invalid Add File line in "${filePath}": expected leading "+"`,
      }
    }
    addLines.push(entry.slice(1))
    idx += 1
  }
  return { ok: true, operation: { kind: 'add', filePath, lines: addLines }, nextIndex: idx }
}

function parseUpdateFileOperation(
  bodyLines: readonly string[],
  startIndex: number,
  filePath: string,
): ParseOperationStep {
  if (filePath.length === 0) {
    return { ok: false, error: 'Update File directive requires a path.' }
  }
  let idx = startIndex
  const hunks: PatchHunk[] = []
  let currentLines: PatchHunkLine[] | null = null

  while (idx < bodyLines.length && !(bodyLines[idx] ?? '').startsWith(DIRECTIVE_PREFIX)) {
    const entry = bodyLines[idx] ?? ''
    if (entry.startsWith(HUNK_HEADER_PREFIX)) {
      if (currentLines !== null && currentLines.length > 0) {
        hunks.push({ lines: currentLines })
      }
      currentLines = []
      idx += 1
      continue
    }
    if (currentLines === null) {
      currentLines = []
    }
    if (entry.startsWith(HUNK_CONTEXT_PREFIX)) {
      currentLines.push({ kind: 'context', text: entry.slice(1) })
    } else if (entry.startsWith(HUNK_REMOVE_PREFIX)) {
      currentLines.push({ kind: 'remove', text: entry.slice(1) })
    } else if (entry.startsWith(HUNK_ADD_PREFIX)) {
      currentLines.push({ kind: 'add', text: entry.slice(1) })
    } else if (entry.length === 0) {
      currentLines.push({ kind: 'context', text: '' })
    } else {
      return {
        ok: false,
        error: `Invalid hunk line in "${filePath}": "${entry}". Expected leading " ", "-", "+", or "@@".`,
      }
    }
    idx += 1
  }

  if (currentLines !== null && currentLines.length > 0) {
    hunks.push({ lines: currentLines })
  }
  if (hunks.length === 0) {
    return { ok: false, error: `Update File "${filePath}" contains no hunks.` }
  }
  return { ok: true, operation: { kind: 'update', filePath, hunks }, nextIndex: idx }
}

function parsePatchDocument(rawPatch: string):
  | {
      readonly ok: true
      readonly operations: readonly PatchOperation[]
    }
  | {
      readonly ok: false
      readonly error: string
    } {
  const lines = normalizeToLf(rawPatch).split(LF)
  const beginIndex = lines.findIndex((line) => line.trim() === BEGIN_PATCH_MARKER)
  const endIndex = lines.findIndex((line) => line.trim() === END_PATCH_MARKER)
  if (beginIndex === -1 || endIndex === -1 || endIndex <= beginIndex) {
    return {
      ok: false,
      error:
        'Invalid patch envelope: must start with `*** Begin Patch` and end with `*** End Patch`.',
    }
  }

  const bodyLines = lines.slice(beginIndex + 1, endIndex)
  const operations: PatchOperation[] = []
  let idx = 0

  while (idx < bodyLines.length) {
    const line = bodyLines[idx] ?? ''
    if (line.trim().length === 0) {
      idx += 1
      continue
    }

    if (line.startsWith(ADD_FILE_PREFIX)) {
      const parsed = parseAddFileOperation(
        bodyLines,
        idx + 1,
        line.slice(ADD_FILE_PREFIX.length).trim(),
      )
      if (!parsed.ok) return parsed
      operations.push(parsed.operation)
      idx = parsed.nextIndex
      continue
    }

    if (line.startsWith(DELETE_FILE_PREFIX)) {
      const filePath = line.slice(DELETE_FILE_PREFIX.length).trim()
      if (filePath.length === 0) {
        return { ok: false, error: 'Delete File directive requires a path.' }
      }
      operations.push({ kind: 'delete', filePath })
      idx += 1
      continue
    }

    if (line.startsWith(UPDATE_FILE_PREFIX)) {
      const parsed = parseUpdateFileOperation(
        bodyLines,
        idx + 1,
        line.slice(UPDATE_FILE_PREFIX.length).trim(),
      )
      if (!parsed.ok) return parsed
      operations.push(parsed.operation)
      idx = parsed.nextIndex
      continue
    }

    return { ok: false, error: `Unexpected patch directive: "${line}"` }
  }

  if (operations.length === 0) {
    return { ok: false, error: 'Patch contains zero file operations.' }
  }
  return { ok: true, operations }
}

function findSubsequenceIndex(
  haystack: readonly string[],
  needle: readonly string[],
  startIndex: number,
): number {
  if (needle.length === 0) return startIndex
  for (let i = startIndex; i <= haystack.length - needle.length; i += 1) {
    let isMatched = true
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        isMatched = false
        break
      }
    }
    if (isMatched) return i
  }
  return -1
}

function applyHunksToContent(
  filePath: string,
  lfSource: string,
  hunks: readonly PatchHunk[],
): { readonly ok: true; readonly result: string } | { readonly ok: false; readonly error: string } {
  const hasTrailingNewline = lfSource.endsWith(LF)
  const fileLines = lfSource.split(LF)
  if (hasTrailingNewline) fileLines.pop()

  let searchCursor = 0
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]
    if (hunk === undefined) continue
    const expectedOld = hunk.lines
      .filter((line) => line.kind === 'context' || line.kind === 'remove')
      .map((line) => line.text)
    const replacementNew = hunk.lines
      .filter((line) => line.kind === 'context' || line.kind === 'add')
      .map((line) => line.text)

    let matchPos = findSubsequenceIndex(fileLines, expectedOld, searchCursor)
    if (matchPos === -1 && searchCursor > 0) {
      matchPos = findSubsequenceIndex(fileLines, expectedOld, 0)
    }
    if (matchPos === -1) {
      return {
        ok: false,
        error: `Hunk #${String(hunkIndex + 1)} failed to match in "${filePath}". Verify context lines with \`read\`.`,
      }
    }
    fileLines.splice(matchPos, expectedOld.length, ...replacementNew)
    searchCursor = matchPos + replacementNew.length
  }

  const joined = fileLines.join(LF)
  return { ok: true, result: hasTrailingNewline ? `${joined}${LF}` : joined }
}

async function planPatchOperation(
  deps: ApplyPatchToolDeps,
  sessionId: string,
  sessionCwd: string,
  op: PatchOperation,
): Promise<
  | { readonly ok: true; readonly action: PlannedPatchAction }
  | { readonly ok: false; readonly result: ToolExecutionResult }
> {
  const check = await deps.pathGuard.assertAllowedPath(op.filePath, sessionCwd)
  const hasExistingFile = await deps.fileState.assertObservedAndFresh(
    sessionId,
    check.realPath,
    op.kind === 'add' ? false : deps.enforceReadBeforeWrite,
    op.filePath,
  )

  if (op.kind === 'add') {
    if (hasExistingFile) {
      return {
        ok: false,
        result: createErrorResult(
          ToolErrorCode.EXECUTION_FAILED,
          `Patch pre-flight failed: cannot Add File "${op.filePath}" because it already exists.`,
        ),
      }
    }
    const nextContent = op.lines.length > 0 ? `${op.lines.join(LF)}${LF}` : ''
    return {
      ok: true,
      action: {
        kind: 'add',
        displayPath: op.filePath,
        realPath: check.realPath,
        hasExistingFile: false,
        previousContent: '',
        nextContent,
        linesAdded: op.lines.length,
        linesRemoved: 0,
      },
    }
  }

  if (!hasExistingFile) {
    return {
      ok: false,
      result: createErrorResult(
        ToolErrorCode.EXECUTION_FAILED,
        `Patch pre-flight failed: target file "${op.filePath}" does not exist.`,
      ),
    }
  }

  const previousContent = await fs.readFile(check.realPath, UTF8_ENCODING)
  if (op.kind === 'delete') {
    const removedLines =
      previousContent.length === 0 ? 0 : normalizeToLf(previousContent).split(LF).length
    return {
      ok: true,
      action: {
        kind: 'delete',
        displayPath: op.filePath,
        realPath: check.realPath,
        hasExistingFile: true,
        previousContent,
        nextContent: null,
        linesAdded: 0,
        linesRemoved: removedLines,
      },
    }
  }

  const lineEnding = detectLineEnding(previousContent)
  const applied = applyHunksToContent(op.filePath, normalizeToLf(previousContent), op.hunks)
  if (!applied.ok) {
    return { ok: false, result: createErrorResult(ToolErrorCode.EXECUTION_FAILED, applied.error) }
  }
  const nextContent = applyLineEnding(applied.result, lineEnding)
  const diff = generateUnifiedDiff(op.filePath, previousContent, nextContent)
  return {
    ok: true,
    action: {
      kind: 'update',
      displayPath: op.filePath,
      realPath: check.realPath,
      hasExistingFile: true,
      previousContent,
      nextContent,
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
    },
  }
}

async function commitPlannedPatchActions(
  deps: ApplyPatchToolDeps,
  sessionId: string,
  plannedActions: readonly PlannedPatchAction[],
): Promise<readonly PatchFileSummary[]> {
  const fileSummaries: PatchFileSummary[] = []

  for (const action of plannedActions) {
    deps.fileState.pushRewindSnapshot(sessionId, {
      realPath: action.realPath,
      content: action.hasExistingFile ? action.previousContent : null,
      existed: action.hasExistingFile,
      capturedAt: Date.now(),
      operation:
        action.kind === 'add'
          ? 'patch_add'
          : action.kind === 'delete'
            ? 'patch_delete'
            : 'patch_update',
    })

    if (action.kind === 'delete') {
      await fs.unlink(action.realPath)
      deps.fileState.invalidateReadRangesForFile(sessionId, action.realPath)
    } else if (action.nextContent !== null) {
      await deps.fileState.commitObservedWrite(sessionId, action.realPath, action.nextContent)
    }

    fileSummaries.push({
      filePath: action.realPath,
      operation: action.kind,
      linesAdded: action.linesAdded,
      linesRemoved: action.linesRemoved,
    })
  }

  return fileSummaries
}

/** Dependencies required to construct the `apply_patch` tool. */
export interface ApplyPatchToolDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly enforceReadBeforeWrite: boolean
}

/**
 * Create the transactional `apply_patch` tool validating all paths and hunks
 * in memory before mutating any file on disk.
 */
export function createApplyPatchTool(deps: ApplyPatchToolDeps): ToolEntry<ApplyPatchToolInput> {
  return {
    name: 'apply_patch',
    description:
      'Atomically apply a multi-file patch (Add/Update/Delete) with full pre-flight validation before writing.',
    inputSchema: ApplyPatchToolInputSchema,
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [HARNESS_FS_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `apply_patch` for coordinated multi-file changes or deletions. All target paths and hunks are validated in memory first; if any hunk fails, zero files are modified.',
    tags: ['harness', 'fs', 'patch'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const parsed = parsePatchDocument(input.patch)
        if (!parsed.ok) {
          return createErrorResult(ToolErrorCode.INVALID_INPUT, parsed.error)
        }

        const sessionCwd = deps.fileState.getCwd(ctx.sessionId)
        const plannedActions: PlannedPatchAction[] = []

        // Phase 1: pre-flight validate every path, freshness, and hunk in memory.
        for (const op of parsed.operations) {
          const planned = await planPatchOperation(deps, ctx.sessionId, sessionCwd, op)
          if (!planned.ok) {
            return planned.result
          }
          plannedActions.push(planned.action)
        }

        // Phase 2: commit all validated operations.
        const fileSummaries = await commitPlannedPatchActions(deps, ctx.sessionId, plannedActions)
        const lines = fileSummaries.map(
          (item) =>
            `- [${item.operation}] ${item.filePath} (+${String(item.linesAdded)}/-${String(item.linesRemoved)})`,
        )
        return createTextResult(
          `Applied patch across ${String(fileSummaries.length)} file(s):\n${lines.join(LF)}`,
          {
            kind: 'patch_mutation',
            files: fileSummaries,
          },
        )
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}
