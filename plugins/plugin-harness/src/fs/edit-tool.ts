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
import { HARNESS_FS_WRITE_CAPABILITY } from '../capabilities.ts'
import {
  applyLineEnding,
  createErrorResult,
  createTextResult,
  detectLineEnding,
  errorToToolResult,
  generateUnifiedDiff,
  UTF8_ENCODING,
} from '../tool-helpers.ts'
import { applyCascadingEditMatch } from './edit-matchers.ts'
import type { SessionFileStateStore } from './file-state.ts'
import type { HarnessPathGuard } from './path-guard.ts'

/** Input schema for the `edit` tool. */
export const EditToolInputSchema = z
  .object({
    filePath: z.string().min(1).describe('Absolute or workspace-relative file path to edit'),
    oldString: z.string().min(1).describe('Existing snippet to locate and replace'),
    newString: z.string().describe('Replacement text'),
    replaceAll: z
      .boolean()
      .optional()
      .describe('Replace all exact/line-trimmed occurrences (default false)'),
  })
  .strict()

/** Parsed input for the `edit` tool. */
export type EditToolInput = z.infer<typeof EditToolInputSchema>

/** Dependencies required to construct the `edit` tool. */
export interface EditToolDeps {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly enforceReadBeforeWrite: boolean
}

/**
 * Create the `edit` harness tool with 4-tier cascading matching, read-before-edit
 * enforcement, line-ending preservation, atomic writes, and unified diff output.
 */
export function createEditTool(deps: EditToolDeps): ToolEntry<EditToolInput> {
  return {
    name: 'edit',
    description:
      'Perform a targeted replacement in an existing file using multi-tier tolerant matching.',
    inputSchema: EditToolInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [HARNESS_FS_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.HARNESS,
    guidance:
      'Always call `read` before editing a file. Include enough surrounding context in `oldString` to match uniquely, or set `replaceAll: true` for intentional global renames.',
    tags: ['harness', 'fs', 'edit'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        if (input.oldString === input.newString) {
          return createErrorResult(
            ToolErrorCode.INVALID_INPUT,
            '`oldString` and `newString` are identical; no edit was performed.',
          )
        }

        const sessionCwd = deps.fileState.getCwd(ctx.sessionId)
        const check = await deps.pathGuard.assertAllowedPath(input.filePath, sessionCwd)
        const hasExistingFile = await deps.fileState.assertObservedAndFresh(
          ctx.sessionId,
          check.realPath,
          deps.enforceReadBeforeWrite,
          input.filePath,
        )
        if (!hasExistingFile) {
          return createErrorResult(
            ToolErrorCode.EXECUTION_FAILED,
            `File not found: ${input.filePath}. Use \`write\` to create a new file.`,
          )
        }

        const previousContent = await fs.readFile(check.realPath, UTF8_ENCODING)
        const lineEnding = detectLineEnding(previousContent)
        const matchResult = applyCascadingEditMatch(
          previousContent,
          input.oldString,
          input.newString,
          input.replaceAll === true,
        )

        if (!matchResult.ok) {
          const message =
            matchResult.reason === 'ambiguous'
              ? `Found ${String(matchResult.matchCount)} matching locations for \`oldString\` in "${input.filePath}". Provide more surrounding lines to make the match unique, or pass \`replaceAll: true\`.`
              : `Could not locate \`oldString\` in "${input.filePath}". Call \`read\` to inspect exact current lines and try again.`
          return createErrorResult(ToolErrorCode.EXECUTION_FAILED, message)
        }

        const finalContent = applyLineEnding(matchResult.updatedText, lineEnding)
        deps.fileState.pushRewindSnapshot(ctx.sessionId, {
          realPath: check.realPath,
          content: previousContent,
          existed: true,
          capturedAt: Date.now(),
          operation: 'edit',
        })

        await deps.fileState.commitObservedWrite(ctx.sessionId, check.realPath, finalContent)

        const fileLabel = path.basename(check.realPath)
        const diffSummary = generateUnifiedDiff(fileLabel, previousContent, finalContent)
        const header = `Edited ${check.realPath} using ${matchResult.strategy} match (${String(matchResult.replacements)} replacement(s), +${String(diffSummary.linesAdded)}/-${String(diffSummary.linesRemoved)} lines)`
        const body = diffSummary.diff.length > 0 ? `${header}\n${diffSummary.diff}` : header

        return createTextResult(body, {
          kind: 'file_mutation',
          operation: 'edit',
          filePath: check.realPath,
          diff: diffSummary.diff,
          linesAdded: diffSummary.linesAdded,
          linesRemoved: diffSummary.linesRemoved,
          matchStrategy: matchResult.strategy,
        })
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}
