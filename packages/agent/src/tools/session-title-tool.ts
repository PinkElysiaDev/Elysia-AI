import { z } from 'zod'
import { type ContentBlock, ContentBlockType } from '../llm/types.ts'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionResult,
  ToolRiskLevel,
} from './types.ts'

/** Canonical registered name of the built-in tool updating the current session title. */
export const SESSION_SET_TITLE_TOOL_NAME = 'session_set_title' as const

/** Maximum character length permitted for an LLM/tool-supplied session title. */
export const MAX_SESSION_TITLE_CHARS = 48

/** Maximum character length used when deriving an immediate deterministic seed title. */
export const MAX_SEED_TITLE_CHARS = 36

/** Metadata discriminator emitted by `session_set_title` tool results. */
export const SESSION_TITLE_UPDATED_METADATA_KIND = 'session_title_updated' as const

const MAX_TOOL_INPUT_TITLE_CHARS = 60
const MIN_TITLE_CHARS = 1
const SINGLE_SPACE = ' '
const TRUNCATION_ELLIPSIS = '…'
const IMAGE_FALLBACK_TITLE = '[图片]'
const FILE_FALLBACK_TITLE = '[附件]'
const SESSION_TITLE_INPUT_DESCRIPTION =
  '简明准确的会话标题（6~22字，使用与用户一致的语言，不带引号）'
const SESSION_TITLE_TOOL_DESCRIPTION =
  'Set or update the concise topic title of the current conversation session as the task evolves.'
const SESSION_TITLE_GUIDANCE =
  'Use `session_set_title` to set or update a concise conversation title (6–22 chars, matching the user language, no quotes) whenever the user intent becomes clear or shifts to a new topic/objective during your work. Do not mention updating the title in your reply.'

const LEADING_CONTEXT_BLOCK_PATTERN =
  /^\s*(?:<(?:context|workspace-context)\b[^>]*>[\s\S]*?<\/(?:context|workspace-context)>\s*)+/i
const LEADING_CONTEXT_LINE_PATTERN = /^\s*(?:@当前页面:|\[Context:[^\]]*\])[^\r\n]*(?:\r?\n\s*)*/i
const MARKDOWN_HEADING_PREFIX_PATTERN = /^#+\s+/
const COLLAPSE_WHITESPACE_PATTERN = /\s+/g
const SURROUNDING_QUOTES_PATTERN = /^["'「《“‘]+|["'」》”’]+$/g
const TITLE_LABEL_PREFIX_PATTERN = /^(?:标题|title)\s*[:：]\s*/i

/**
 * Optional truncation behavior for {@link sanitizeSessionTitle}.
 */
export interface SanitizeSessionTitleOptions {
  /** Append `…` when text exceeds `maxChars` (defaults to `true` for seed/max limits). */
  readonly shouldAppendEllipsis?: boolean
}

/**
 * Dependencies injected into {@link createSessionSetTitleTool}.
 */
export interface SessionSetTitleDeps {
  /** Callback persisting the sanitized session title and returning the applied title string. */
  readonly onSetTitle: (params: {
    readonly sessionId: string
    readonly turnId: string
    readonly stepId: string
    readonly rawTitle: string
  }) => Promise<string>
}

/**
 * Zod v4 input schema for {@link createSessionSetTitleTool}.
 */
export const SessionSetTitleInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(MIN_TITLE_CHARS)
    .max(MAX_TOOL_INPUT_TITLE_CHARS)
    .describe(SESSION_TITLE_INPUT_DESCRIPTION),
})

/** Validated argument type for `session_set_title`. */
export type SessionSetTitleInput = z.infer<typeof SessionSetTitleInputSchema>

function stripLeadingContextAnnotations(rawText: string): string {
  let cleaned = rawText
  let previous = ''
  while (cleaned !== previous) {
    previous = cleaned
    cleaned = cleaned.replace(LEADING_CONTEXT_BLOCK_PATTERN, '')
    cleaned = cleaned.replace(LEADING_CONTEXT_LINE_PATTERN, '')
  }
  return cleaned
}

function stripTitleAffixes(text: string): string {
  let cleaned = text.replace(COLLAPSE_WHITESPACE_PATTERN, SINGLE_SPACE).trim()
  cleaned = cleaned.replace(TITLE_LABEL_PREFIX_PATTERN, '').trim()
  cleaned = cleaned.replace(MARKDOWN_HEADING_PREFIX_PATTERN, '').trim()
  cleaned = cleaned.replace(SURROUNDING_QUOTES_PATTERN, '').trim()
  return cleaned
}

/**
 * Normalize raw user prompt or LLM/tool output into a clean single-line session title.
 *
 * Strips leading `<context>` / `<workspace-context>` blocks, `@当前页面:` / `[Context:...]`
 * lines, markdown heading prefixes, surrounding quotes, and collapsed newlines.
 *
 * @param rawText - Untrusted raw title or user message text.
 * @param maxChars - Maximum permitted output length (defaults to {@link MAX_SESSION_TITLE_CHARS}).
 * @param options - Optional ellipsis control when truncating text.
 * @returns Sanitized title string, or `null` when empty after cleanup.
 */
export function sanitizeSessionTitle(
  rawText: string,
  maxChars: number = MAX_SESSION_TITLE_CHARS,
  options?: SanitizeSessionTitleOptions,
): string | null {
  if (maxChars <= 0) return null
  const withoutContext = stripLeadingContextAnnotations(rawText)
  const cleaned = stripTitleAffixes(withoutContext)
  if (cleaned.length === 0) return null
  if (cleaned.length <= maxChars) return cleaned

  const shouldAppendEllipsis =
    options?.shouldAppendEllipsis ??
    (maxChars === MAX_SEED_TITLE_CHARS || maxChars === MAX_SESSION_TITLE_CHARS)
  if (shouldAppendEllipsis && maxChars > TRUNCATION_ELLIPSIS.length) {
    return `${cleaned.slice(0, maxChars - TRUNCATION_ELLIPSIS.length).trimEnd()}${TRUNCATION_ELLIPSIS}`
  }
  return cleaned.slice(0, maxChars).trimEnd()
}

/**
 * Extract the best human-readable user snippet from turn {@link ContentBlock} entries for title
 * generation, skipping context-only blocks and falling back to attachment labels when needed.
 *
 * @param content - User turn content blocks.
 * @returns Non-empty candidate text for title derivation, or `null` if none exists.
 */
export function extractUserTextForTitle(content: readonly ContentBlock[]): string | null {
  let attachmentFallback: string | null = null
  for (const block of content) {
    if (block.type === ContentBlockType.TEXT) {
      const stripped = stripLeadingContextAnnotations(block.text).trim()
      if (stripped.length > 0) return stripped
      continue
    }
    if (attachmentFallback !== null) continue
    if (block.type === ContentBlockType.IMAGE) {
      attachmentFallback = IMAGE_FALLBACK_TITLE
    } else if (block.type === ContentBlockType.FILE) {
      const trimmedName = block.name.trim()
      attachmentFallback = trimmedName.length > 0 ? trimmedName : FILE_FALLBACK_TITLE
    }
  }
  return attachmentFallback
}

/**
 * Construct the built-in `session_set_title` tool allowing the agent to keep the session topic
 * title concise and accurate as conversation goals evolve.
 *
 * @param deps - Callback persisting the validated title and emitting `session.title_updated`.
 * @returns Registered {@link ToolEntry} instance.
 */
export function createSessionSetTitleTool(
  deps: SessionSetTitleDeps,
): ToolEntry<SessionSetTitleInput> {
  return {
    name: SESSION_SET_TITLE_TOOL_NAME,
    description: SESSION_TITLE_TOOL_DESCRIPTION,
    inputSchema: SessionSetTitleInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: false,
    category: ToolCategory.CORE,
    guidance: SESSION_TITLE_GUIDANCE,
    async execute(input, ctx): Promise<ToolExecutionResult> {
      const appliedTitle = await deps.onSetTitle({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        stepId: ctx.stepId,
        rawTitle: input.title,
      })
      return Object.freeze({
        ok: true,
        content: Object.freeze([
          Object.freeze({
            type: ContentBlockType.TEXT,
            text: `Session title updated to "${appliedTitle}".`,
          }),
        ]),
        metadata: Object.freeze({
          kind: SESSION_TITLE_UPDATED_METADATA_KIND,
          title: appliedTitle,
        }),
      })
    },
  }
}
