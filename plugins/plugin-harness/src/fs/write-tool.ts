import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { z } from 'zod'
import { HARNESS_FS_WRITE_CAPABILITY } from '../capabilities.ts'
import {
  applyLineEnding,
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

/** Input schema for the `write` tool. */
export const WriteToolInputSchema = z
  .object({
    filePath: z.string().min(1).describe('Absolute or workspace-relative destination file path'),
    content: z.string().describe('Full UTF-8 file contents to write'),
  })
  .strict()

/** Parsed input for the `write` tool. */
export type WriteToolInput = z.infer<typeof WriteToolInputSchema>

/** Dependencies required to construct the `write` tool. */
export interface WriteToolDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly enforceReadBeforeWrite: boolean
}

/**
 * Create the `write` harness tool enforcing path guards, read-before-overwrite,
 * line-ending preservation, atomic temp-file writes, and compact unified diff metadata.
 */
export function createWriteTool(deps: WriteToolDeps): ToolEntry<WriteToolInput> {
  return {
    name: 'write',
    description:
      'Create a new file or atomically overwrite an existing file (must read existing files first).',
    inputSchema: WriteToolInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [HARNESS_FS_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.HARNESS,
    guidance:
      'Prefer `edit` for targeted modifications to existing files. When overwriting an existing file with `write`, call `read` first in this session.',
    tags: ['harness', 'fs', 'write'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const sessionCwd = deps.fileState.getCwd(ctx.sessionId)
        const check = await deps.pathGuard.assertAllowedPath(input.filePath, sessionCwd)
        const hasExistingFile = await deps.fileState.assertObservedAndFresh(
          ctx.sessionId,
          check.realPath,
          deps.enforceReadBeforeWrite,
          input.filePath,
        )

        const previousContent = hasExistingFile
          ? await fs.readFile(check.realPath, UTF8_ENCODING)
          : ''
        const lineEnding = hasExistingFile ? detectLineEnding(previousContent) : LF
        const finalContent = hasExistingFile
          ? applyLineEnding(normalizeToLf(input.content), lineEnding)
          : input.content

        deps.fileState.pushRewindSnapshot(ctx.sessionId, {
          realPath: check.realPath,
          content: hasExistingFile ? previousContent : null,
          existed: hasExistingFile,
          capturedAt: Date.now(),
          operation: 'write',
        })

        await deps.fileState.commitObservedWrite(ctx.sessionId, check.realPath, finalContent)

        const fileLabel = path.basename(check.realPath)
        const diffSummary = generateUnifiedDiff(fileLabel, previousContent, finalContent)
        const verb = hasExistingFile ? 'Updated' : 'Created'
        const header = `${verb} ${check.realPath} (+${String(diffSummary.linesAdded)}/-${String(diffSummary.linesRemoved)} lines)`
        const body = diffSummary.diff.length > 0 ? `${header}\n${diffSummary.diff}` : header

        return createTextResult(body, {
          kind: 'file_mutation',
          operation: 'write',
          filePath: check.realPath,
          diff: diffSummary.diff,
          linesAdded: diffSummary.linesAdded,
          linesRemoved: diffSummary.linesRemoved,
        })
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}
