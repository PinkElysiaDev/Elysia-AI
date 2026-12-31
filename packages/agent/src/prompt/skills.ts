import fs from 'node:fs/promises'
import path from 'node:path'
import {
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPathInsideRoot,
  isPlainRecord,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { estimateTextTokens } from '../llm/token-meter.ts'
import {
  type ContentBlock,
  ContentBlockType,
  type LlmMessage,
  LlmMessageRole,
  type ToolResultContentBlock,
  type ToolUseContentBlock,
} from '../llm/types.ts'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionResult,
  type ToolLogger,
  ToolRiskLevel,
} from '../tools/types.ts'
import { formatSkillsCatalogSection, type SkillCatalogSlotItem } from './composer.ts'

/** Canonical registered name of the built-in read-only skill loading tool. */
export const SKILL_READ_TOOL_NAME = 'skill.read' as const

/** Permission capability key required to invoke {@link SKILL_READ_TOOL_NAME}. */
export const SKILL_READ_CAPABILITY = 'tool:skill.read' as const

/** HTTP 428 Precondition Required status used by the dynamic skill gate. */
export const SKILL_GATE_HTTP_STATUS = 428

/** Default skill scan roots ordered from highest to lowest priority (first discovered wins). */
export const DEFAULT_SKILL_ROOTS: readonly string[] = Object.freeze([
  'skills',
  '.elysia/skills',
  '.agents/skills',
])

/** Default token ceiling for rendering the `<skills-catalog>` system prompt index. */
export const DEFAULT_SKILL_INDEX_TOKEN_BUDGET = 800

const MIN_SKILL_INDEX_TOKEN_BUDGET = 200
const MAX_SKILL_INDEX_TOKEN_BUDGET = 4_000
const MIN_NON_EMPTY_LENGTH = 1
const MAX_SKILL_NAME_LENGTH = 64
const MAX_SKILL_FILE_BYTES = 262_144
const MIN_QUOTED_STRING_LENGTH = 2
const DECIMAL_RADIX = 10
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413

const SKILL_FILENAME = 'SKILL.md'
/** Placeholder token expanded safely to the owning skill's canonical directory path. */
export const SKILL_DIR_PLACEHOLDER = '$' + '{SKILL_DIR}'
const FRONTMATTER_DELIMITER = '---'
const FRONTMATTER_ALT_END_DELIMITER = '...'
const UTF8_BOM = '\uFEFF'
const PARENT_SEGMENT = '..'
const CURRENT_SEGMENT = '.'
const NUL_CHAR = '\0'
const MAX_PERCENT_DECODE_PASSES = 2
const HEX_RADIX = 16
const CATALOG_OPEN_TAG = '<skills-catalog>'
const CATALOG_CLOSE_TAG = '</skills-catalog>'

const SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
const SKILL_DIR_REFERENCE_PATTERN =
  /\$\{SKILL_DIR\}(?:([\\/][^\s'"`<>()[\]{},;]*)|((?:\.\.|\.%[0-9a-fA-F]{2}|%[0-9a-fA-F]{2})[^\s'"`<>()[\]{},;]*))?/g
const ENCODED_FORBIDDEN_RAW_PATTERN = /%00|%2f|%5c/i
const PERCENT_HEX_PAIR_PATTERN = /%([0-9a-fA-F]{2})/g
const FOLDED_TOOL_OUTPUT_LINE_PATTERN = /^\[Folded historical tool output: [^\]]+, \d+ chars\]$/
const SPILLED_LOCATOR_TAIL_LINE_PATTERN =
  /^\[Spilled Tool Output: tool=[^,\]]+, id=[^,\]]+, relPath=[^,\]]+, byteSize=\d+, sha256=[^\]]+\]$/
const FORBIDDEN_YAML_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const PATH_SEPARATOR_SPLIT_PATTERN = /[\\/]+/
const NEWLINE_SPLIT_PATTERN = /\r?\n/
const MULTILINE_WHITESPACE_PATTERN = /\s+/g
const FRONTMATTER_KEY_VALUE_PATTERN = /^([A-Za-z0-9_.-]+)\s*:(.*)$/
const BLOCK_SCALAR_HEADER_PATTERN = /^([|>])(?:[+-]|\d+)?\s*$/
const INTEGER_VALUE_PATTERN = /^-?\d+$/
const FLOAT_VALUE_PATTERN = /^-?\d+\.\d+$/
const SKILL_TOOL_TAGS: readonly string[] = Object.freeze(['skills', 'read-only'])

/**
 * Origin classification of a discovered `SKILL.md` entry.
 */
export const SkillSource = {
  ELYSIA: 'elysia',
  AGENTS: 'agents',
  PLUGIN: 'plugin',
} as const

/** Union of valid {@link SkillSource} string values. */
export type SkillSource = (typeof SkillSource)[keyof typeof SkillSource]

/**
 * Authoritative error codes owned by the `SKILL.md` engine and 428 skill gate.
 */
export const SkillErrorCode = {
  /** Required prerequisite skill has not been read or was evicted by compaction (HTTP 428). */
  SKILL_REQUIRED: 'TOOL_SKILL_REQUIRED',
  /** Requested skill identifier was not found in the active skill registry. */
  NOT_FOUND: 'SKILL_NOT_FOUND',
  /** `${SKILL_DIR}` reference or resource path attempted traversal or symlink escape. */
  PATH_TRAVERSAL: 'SKILL_PATH_TRAVERSAL',
  /** `SKILL.md` YAML frontmatter is missing or invalid. */
  INVALID_FRONTMATTER: 'SKILL_INVALID_FRONTMATTER',
  /** `SKILL.md` file exceeded the maximum allowed byte size. */
  FILE_TOO_LARGE: 'SKILL_FILE_TOO_LARGE',
} as const

/** Union of valid {@link SkillErrorCode} string values. */
export type SkillErrorCode = (typeof SkillErrorCode)[keyof typeof SkillErrorCode]

/**
 * Zod v4 configuration schema governing `SKILL.md` discovery, index budget, and 428 gate.
 */
export const SkillsConfigSchema = z
  .object({
    roots: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default([...DEFAULT_SKILL_ROOTS]),
    indexTokenBudget: z
      .number()
      .int()
      .min(MIN_SKILL_INDEX_TOKEN_BUDGET)
      .max(MAX_SKILL_INDEX_TOKEN_BUDGET)
      .default(DEFAULT_SKILL_INDEX_TOKEN_BUDGET),
    enforceSkillGate428: z.boolean().default(true),
  })
  .strict()

/** Parsed configuration inferred from {@link SkillsConfigSchema}. */
export type SkillsConfig = z.infer<typeof SkillsConfigSchema>

/**
 * Metadata extracted from a validated `SKILL.md` frontmatter header.
 */
export interface SkillMetadata {
  /** Unique skill identifier declared in frontmatter `name`. */
  readonly name: string
  /** Concise trigger/purpose description declared in frontmatter `description`. */
  readonly description: string
  /** Canonical real filesystem path to the `SKILL.md` file. */
  readonly filePath: string
  /** Canonical real filesystem path to the enclosing skill directory. */
  readonly skillDir: string
  /** Discovery origin classifying native Elysia, `.agents`, or plugin skills. */
  readonly source: SkillSource
  /** Preserved unknown/community YAML frontmatter extension fields. */
  readonly extraFrontmatter: Readonly<Record<string, unknown>>
}

/**
 * Summary counts returned after scanning skill roots via {@link SkillRegistryApi.reload}.
 */
export interface SkillReloadSummary {
  /** Number of valid skills loaded into the registry. */
  readonly loaded: number
  /** Number of candidate skill entries skipped due to errors, escapes, or duplicates. */
  readonly skipped: number
}

/**
 * Rendered `<skills-catalog>` index block bounded by a token budget.
 */
export interface SkillCatalogRenderResult {
  /** Formatted `<skills-catalog>` prompt block (empty string when no skills fit). */
  readonly text: string
  /** Ordered catalog items included within the configured budget. */
  readonly items: readonly SkillCatalogSlotItem[]
  /** Number of skills rendered into the catalog index. */
  readonly includedCount: number
  /** Number of skills omitted due to the token budget ceiling. */
  readonly omittedCount: number
  /** Estimated token count of `text`. */
  readonly estimatedTokens: number
}

/**
 * Explicit skill root declaration pairing a directory path with an optional source tag.
 */
export interface SkillRootDescriptor {
  /** Relative (resolved against `workspaceRoot`) or absolute skill root directory path. */
  readonly path: string
  /** Optional explicit {@link SkillSource} override for entries discovered under `path`. */
  readonly source?: SkillSource
}

/**
 * Construction options accepted by {@link SkillRegistry} and {@link createSkillRegistry}.
 */
export interface SkillRegistryOptions {
  /** Workspace base directory used to resolve relative skill root paths. */
  readonly workspaceRoot?: string
  /** Ordered scan roots from highest to lowest priority (defaults to {@link DEFAULT_SKILL_ROOTS}). */
  readonly roots?: readonly (string | SkillRootDescriptor)[]
  /** Default token budget used by {@link SkillRegistry.renderCatalog}. */
  readonly indexTokenBudget?: number
  /** Optional structured logger for skipped/invalid skill warnings. */
  readonly logger?: ToolLogger
}

/**
 * Public `SKILL.md` registry contract exposed on `ctx.agent.skills`.
 */
export interface SkillRegistryApi {
  /** Return all loaded skill metadata entries in deterministic priority order. */
  listSkills(): readonly SkillMetadata[]
  /** Look up a loaded skill by its exact `name`. */
  getSkill(name: string): SkillMetadata | undefined
  /** Read a skill's markdown body and perform safe `${SKILL_DIR}` placeholder substitution. */
  readSkillBody(name: string): Promise<string>
  /** Rescan all configured skill roots atomically and return loaded/skipped counts. */
  reload(): Promise<SkillReloadSummary>
}

/**
 * Result returned by {@link checkSkillGate428} evaluating prerequisite skills against
 * the current `deriveMessages()` model-visible message window.
 */
export type SkillGate428Result =
  | {
      readonly isAllowed: true
      readonly loadedSkills: ReadonlySet<string>
      readonly missingSkills: readonly string[]
    }
  | {
      readonly isAllowed: false
      readonly httpStatus: typeof SKILL_GATE_HTTP_STATUS
      readonly errorCode: typeof SkillErrorCode.SKILL_REQUIRED
      readonly loadedSkills: ReadonlySet<string>
      readonly missingSkills: readonly string[]
      readonly message: string
      readonly errorResult: ToolExecutionResult
    }

/**
 * Structured audit callback payload emitted when {@link SKILL_READ_TOOL_NAME} loads a skill.
 */
export interface SkillLoadedAuditInfo {
  readonly skillName: string
  readonly filePath: string
  readonly skillDir: string
  readonly source: SkillSource
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly toolCallId: string
}

/**
 * Options accepted by {@link createSkillReadTool}.
 */
export interface CreateSkillReadToolOptions {
  /** Optional hook invoked after a skill body is successfully loaded (e.g. to log `skill.loaded`). */
  readonly onSkillLoaded?: (info: SkillLoadedAuditInfo) => Promise<void> | void
}

/**
 * Parsed frontmatter and markdown body extracted from a raw `SKILL.md` document.
 */
export interface ParsedSkillDocument {
  readonly name: string
  readonly description: string
  readonly extraFrontmatter: Readonly<Record<string, unknown>>
  readonly body: string
}

interface FrontmatterSplitResult {
  readonly frontmatterLines: readonly string[]
  readonly body: string
}

interface ParsedNestedBlock {
  readonly value: unknown
  readonly nextIndex: number
}

interface NormalizedRootEntry {
  readonly rawPath: string
  readonly source: SkillSource
}

function createSkillError(
  code: SkillErrorCode,
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.TOOL,
    message,
    httpStatus,
    retryable: code === SkillErrorCode.SKILL_REQUIRED,
    details,
  })
}

function getLineIndent(line: string): number {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') {
    indent += 1
  }
  return indent
}

function stripOptionalQuotes(rawValue: string): string | null {
  if (rawValue.length < MIN_QUOTED_STRING_LENGTH) return null
  const first = rawValue[0]
  const last = rawValue[rawValue.length - 1]
  if (first === "'" && last === "'") {
    return rawValue.slice(1, -1).replaceAll("''", "'")
  }
  if (first === '"' && last === '"') {
    try {
      return JSON.parse(rawValue) as string
    } catch {
      return rawValue.slice(1, -1)
    }
  }
  return null
}

function parseInlineYamlArray(rawValue: string): readonly unknown[] {
  const inner = rawValue.slice(1, -1).trim()
  if (inner.length === 0) return Object.freeze([])
  const items: unknown[] = []
  let current = ''
  let quoteChar: string | null = null

  for (let index = 0; index < inner.length; index += 1) {
    const ch = inner[index] ?? ''
    if (quoteChar !== null) {
      current += ch
      if (ch === quoteChar && inner[index - 1] !== '\\') {
        quoteChar = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch
      current += ch
      continue
    }
    if (ch === ',') {
      items.push(parseYamlScalar(current.trim()))
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) {
    items.push(parseYamlScalar(current.trim()))
  }
  return Object.freeze(items)
}

function parseYamlScalar(rawValue: string): unknown {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0 || trimmed === 'null' || trimmed === '~') return null
  const unquoted = stripOptionalQuotes(trimmed)
  if (unquoted !== null) return unquoted
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (INTEGER_VALUE_PATTERN.test(trimmed)) return Number.parseInt(trimmed, DECIMAL_RADIX)
  if (FLOAT_VALUE_PATTERN.test(trimmed)) return Number.parseFloat(trimmed)
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return parseInlineYamlArray(trimmed)
  }
  return trimmed
}

function parseBlockScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  style: '|' | '>',
): ParsedNestedBlock {
  const collected: string[] = []
  let blockIndent: number | null = null
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim().length === 0) {
      collected.push('')
      index += 1
      continue
    }
    const indent = getLineIndent(line)
    if (indent <= parentIndent) break
    blockIndent ??= indent
    collected.push(line.slice(Math.min(blockIndent, indent)))
    index += 1
  }

  const text =
    style === '|'
      ? collected.join('\n').trim()
      : collected
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .join(' ')
  return { value: text, nextIndex: index }
}

function parseYamlSequenceBlock(
  lines: readonly string[],
  startIndex: number,
  blockIndent: number,
): ParsedNestedBlock {
  const items: unknown[] = []
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    const indent = getLineIndent(line)
    if (indent < blockIndent) break
    if (indent !== blockIndent || !trimmed.startsWith('-')) break
    const rawItem = trimmed.slice(1).trim()
    items.push(parseYamlScalar(rawItem))
    index += 1
  }

  return { value: Object.freeze(items), nextIndex: index }
}

function parseYamlMappingBlock(
  lines: readonly string[],
  startIndex: number,
  minIndent: number,
): { readonly record: Record<string, unknown>; readonly nextIndex: number } {
  const record: Record<string, unknown> = {}
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    const indent = getLineIndent(line)
    if (indent < minIndent) break
    if (indent > minIndent) {
      index += 1
      continue
    }
    const match = FRONTMATTER_KEY_VALUE_PATTERN.exec(trimmed)
    if (!match) {
      index += 1
      continue
    }
    const key = match[1] ?? ''
    const rawRest = (match[2] ?? '').trim()
    const parsedField = parseYamlFieldValue(lines, index, indent, rawRest)
    if (!FORBIDDEN_YAML_KEYS.has(key)) {
      record[key] = parsedField.value
    }
    index = parsedField.nextIndex
  }

  return { record, nextIndex: index }
}

function findNextContentLineIndex(lines: readonly string[], startIndex: number): number {
  let index = startIndex
  while (index < lines.length) {
    const trimmed = (lines[index] ?? '').trim()
    if (trimmed.length > 0 && !trimmed.startsWith('#')) {
      return index
    }
    index += 1
  }
  return lines.length
}

function parseYamlFieldValue(
  lines: readonly string[],
  currentIndex: number,
  fieldIndent: number,
  rawRest: string,
): ParsedNestedBlock {
  const scalarMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(rawRest)
  if (scalarMatch) {
    const style = scalarMatch[1] === '>' ? '>' : '|'
    return parseBlockScalar(lines, currentIndex + 1, fieldIndent, style)
  }
  if (rawRest.length > 0) {
    return { value: parseYamlScalar(rawRest), nextIndex: currentIndex + 1 }
  }

  const nextLineIndex = findNextContentLineIndex(lines, currentIndex + 1)
  const nextLine = lines[nextLineIndex]
  if (!nextLine) {
    return { value: null, nextIndex: nextLineIndex }
  }
  const nextIndent = getLineIndent(nextLine)
  if (nextIndent <= fieldIndent) {
    return { value: null, nextIndex: nextLineIndex }
  }
  if (nextLine.trim().startsWith('-')) {
    return parseYamlSequenceBlock(lines, nextLineIndex, nextIndent)
  }
  const nested = parseYamlMappingBlock(lines, nextLineIndex, nextIndent)
  return { value: Object.freeze(nested.record), nextIndex: nested.nextIndex }
}

function splitFrontmatterDocument(rawContent: string): FrontmatterSplitResult {
  const normalized = rawContent.startsWith(UTF8_BOM) ? rawContent.slice(1) : rawContent
  const lines = normalized.split(NEWLINE_SPLIT_PATTERN)
  if ((lines[0] ?? '').trim() !== FRONTMATTER_DELIMITER) {
    throw createSkillError(
      SkillErrorCode.INVALID_FRONTMATTER,
      'SKILL.md must begin with a YAML frontmatter "---" delimiter',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  let closingIndex = -1
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim()
    if (trimmed === FRONTMATTER_DELIMITER || trimmed === FRONTMATTER_ALT_END_DELIMITER) {
      closingIndex = index
      break
    }
  }
  if (closingIndex < 0) {
    throw createSkillError(
      SkillErrorCode.INVALID_FRONTMATTER,
      'SKILL.md YAML frontmatter is missing a closing "---" delimiter',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  return {
    frontmatterLines: lines.slice(1, closingIndex),
    body: lines
      .slice(closingIndex + 1)
      .join('\n')
      .trim(),
  }
}

/**
 * Parse a `SKILL.md` document into validated `name`, `description`, preserved unknown
 * extension frontmatter fields, and raw markdown body.
 *
 * Unknown frontmatter keys (such as `allowed-tools`, `license`, `metadata`) are retained
 * without failing validation to stay compatible with community skill ecosystems.
 *
 * @param rawContent - Raw UTF-8 contents of a `SKILL.md` file.
 * @returns Parsed {@link ParsedSkillDocument}.
 * @throws {ElysiaError} With `SKILL_INVALID_FRONTMATTER` when required frontmatter fields are invalid.
 */
export function parseSkillDocument(rawContent: string): ParsedSkillDocument {
  const { frontmatterLines, body } = splitFrontmatterDocument(rawContent)
  const { record } = parseYamlMappingBlock(frontmatterLines, 0, 0)

  const rawName = record.name
  const rawDescription = record.description
  if (typeof rawName !== 'string' || !SKILL_NAME_PATTERN.test(rawName.trim())) {
    throw createSkillError(
      SkillErrorCode.INVALID_FRONTMATTER,
      'SKILL.md frontmatter requires a valid "name" string matching /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/',
      HTTP_STATUS_BAD_REQUEST,
      { rawName },
    )
  }
  if (typeof rawDescription !== 'string' || rawDescription.trim().length === 0) {
    throw createSkillError(
      SkillErrorCode.INVALID_FRONTMATTER,
      'SKILL.md frontmatter requires a non-empty "description" string',
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  const extraFrontmatter: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'name' || key === 'description') continue
    extraFrontmatter[key] = value
  }

  return Object.freeze({
    name: rawName.trim(),
    description: rawDescription.trim(),
    extraFrontmatter: Object.freeze(extraFrontmatter),
    body,
  })
}

async function assertNoSymlinkEscapeAlongPath(
  canonicalSkillDir: string,
  segments: readonly string[],
  rawReference: string,
): Promise<void> {
  let cursor = canonicalSkillDir
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    let realCursor: string
    try {
      realCursor = await fs.realpath(cursor)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break
      }
      throw error
    }
    if (!isPathInsideRoot(realCursor, canonicalSkillDir)) {
      throw createSkillError(
        SkillErrorCode.PATH_TRAVERSAL,
        `Skill resource reference "${rawReference}" escapes skill directory via symlink`,
        HTTP_STATUS_FORBIDDEN,
        { rawReference, skillDir: canonicalSkillDir },
      )
    }
  }
}

function decodePercentHexSegment(segment: string): string {
  let decoded = segment
  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass += 1) {
    const next = decoded.replace(PERCENT_HEX_PAIR_PATTERN, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, HEX_RADIX)),
    )
    if (next === decoded) break
    decoded = next
  }
  return decoded
}

function isUnsafePathSegment(segment: string): boolean {
  if (segment === PARENT_SEGMENT) return true
  const decoded = decodePercentHexSegment(segment)
  return (
    decoded === PARENT_SEGMENT ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes(NUL_CHAR)
  )
}

function extractSafeRelativeSegments(rawRelativePath: string, skillDir: string): readonly string[] {
  if (rawRelativePath.includes(NUL_CHAR) || ENCODED_FORBIDDEN_RAW_PATTERN.test(rawRelativePath)) {
    throw createSkillError(
      SkillErrorCode.PATH_TRAVERSAL,
      `Blocked forbidden encoded or NUL path sequence in "${rawRelativePath}"`,
      HTTP_STATUS_FORBIDDEN,
      { rawRelativePath, skillDir },
    )
  }
  const normalized = rawRelativePath.replaceAll('\\', '/')
  const trimmedLeading = normalized.replace(/^\/+/, '')
  const segments = trimmedLeading
    .split(PATH_SEPARATOR_SPLIT_PATTERN)
    .filter((segment) => segment.length > 0 && segment !== CURRENT_SEGMENT)

  for (const segment of segments) {
    if (isUnsafePathSegment(segment)) {
      throw createSkillError(
        SkillErrorCode.PATH_TRAVERSAL,
        `Blocked parent directory traversal or encoded escape in skill path "${rawRelativePath}"`,
        HTTP_STATUS_FORBIDDEN,
        { rawRelativePath, skillDir },
      )
    }
  }
  return segments
}

/**
 * Safely resolve a relative resource path inside `skillDir`, blocking `..` traversal,
 * encoded separators, absolute overrides, and symlink escapes outside `skillDir`.
 *
 * @param skillDir - Enclosing skill directory boundary.
 * @param relativePath - Relative path to resolve inside `skillDir`.
 * @returns Resolved canonical path strictly inside `skillDir`.
 * @throws {ElysiaError} With `SKILL_PATH_TRAVERSAL` (403) on any escape attempt.
 */
export async function resolveSkillResourcePath(
  skillDir: string,
  relativePath: string,
): Promise<string> {
  const canonicalSkillDir = await fs.realpath(skillDir)
  if (path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    throw createSkillError(
      SkillErrorCode.PATH_TRAVERSAL,
      `Skill resource path "${relativePath}" must be relative to the skill directory`,
      HTTP_STATUS_FORBIDDEN,
      { relativePath, skillDir: canonicalSkillDir },
    )
  }

  const segments = extractSafeRelativeSegments(relativePath, canonicalSkillDir)
  const resolved = path.resolve(canonicalSkillDir, ...segments)
  if (!isPathInsideRoot(resolved, canonicalSkillDir)) {
    throw createSkillError(
      SkillErrorCode.PATH_TRAVERSAL,
      `Skill resource path "${relativePath}" escapes skill directory`,
      HTTP_STATUS_FORBIDDEN,
      { relativePath, skillDir: canonicalSkillDir },
    )
  }

  await assertNoSymlinkEscapeAlongPath(canonicalSkillDir, segments, relativePath)
  return resolved
}

/**
 * Replace all `${SKILL_DIR}` placeholders in a `SKILL.md` body with the canonical
 * `skillDir` path while blocking any path traversal (`..`, encoded traversal) or
 * symlink escape outside `skillDir`.
 *
 * @param body - Raw markdown body after stripping YAML frontmatter.
 * @param skillDir - Canonical directory path of the owning skill.
 * @returns Body with validated `${SKILL_DIR}` placeholders expanded.
 * @throws {ElysiaError} With `SKILL_PATH_TRAVERSAL` (403) when any placeholder escapes `skillDir`.
 */
export async function substituteSkillDirPlaceholders(
  body: string,
  skillDir: string,
): Promise<string> {
  if (!body.includes(SKILL_DIR_PLACEHOLDER)) {
    return body
  }
  const canonicalSkillDir = await fs.realpath(skillDir)
  const matches = [...body.matchAll(SKILL_DIR_REFERENCE_PATTERN)]

  for (const match of matches) {
    const slashSuffix = match[1]
    const dotDotSuffix = match[2]
    if (dotDotSuffix !== undefined) {
      throw createSkillError(
        SkillErrorCode.PATH_TRAVERSAL,
        `Blocked traversal reference "${match[0]}" outside skill directory`,
        HTTP_STATUS_FORBIDDEN,
        { reference: match[0], skillDir: canonicalSkillDir },
      )
    }
    if (slashSuffix === undefined) continue
    const segments = extractSafeRelativeSegments(slashSuffix, canonicalSkillDir)
    const candidate = path.resolve(canonicalSkillDir, ...segments)
    if (!isPathInsideRoot(candidate, canonicalSkillDir)) {
      throw createSkillError(
        SkillErrorCode.PATH_TRAVERSAL,
        `Blocked traversal reference "${match[0]}" outside skill directory`,
        HTTP_STATUS_FORBIDDEN,
        { reference: match[0], skillDir: canonicalSkillDir },
      )
    }
    await assertNoSymlinkEscapeAlongPath(canonicalSkillDir, segments, match[0])
  }

  return body.replaceAll(SKILL_DIR_PLACEHOLDER, canonicalSkillDir)
}

function inferSkillSource(rootPath: string): SkillSource {
  const normalized = rootPath.replaceAll('\\', '/').toLowerCase()
  if (normalized.includes('.agents/')) {
    return SkillSource.AGENTS
  }
  if (
    normalized === 'skills' ||
    normalized.endsWith('/skills') ||
    normalized.includes('.elysia/')
  ) {
    return SkillSource.ELYSIA
  }
  return SkillSource.PLUGIN
}

function normalizeRootDescriptor(entry: string | SkillRootDescriptor): NormalizedRootEntry {
  if (typeof entry === 'string') {
    return { rawPath: entry, source: inferSkillSource(entry) }
  }
  return { rawPath: entry.path, source: entry.source ?? inferSkillSource(entry.path) }
}

function normalizeSingleLineText(text: string): string {
  return text.trim().replace(MULTILINE_WHITESPACE_PATTERN, ' ')
}

function formatCatalogText(items: readonly SkillCatalogSlotItem[], omittedCount: number): string {
  if (items.length === 0) return ''
  if (omittedCount === 0) {
    return formatSkillsCatalogSection(items)
  }
  const lines = items.map((item) => `- ${item.name}: ${item.description}`)
  lines.push(`- ... (${String(omittedCount)} more skills omitted due to token budget)`)
  return `${CATALOG_OPEN_TAG}\n${lines.join('\n')}\n${CATALOG_CLOSE_TAG}`
}

/**
 * Render a compact `<skills-catalog>` system prompt index strictly bounded by `tokenBudget`.
 *
 * Includes only `name` and single-line `description` per skill so full `SKILL.md` bodies
 * are never eagerly injected into the system prompt.
 *
 * @param skills - Ordered list of discovered {@link SkillMetadata} entries.
 * @param tokenBudget - Maximum estimated tokens permitted (defaults to `800`).
 * @returns Frozen {@link SkillCatalogRenderResult}.
 */
export function renderSkillsCatalog(
  skills: readonly SkillMetadata[],
  tokenBudget: number = DEFAULT_SKILL_INDEX_TOKEN_BUDGET,
): SkillCatalogRenderResult {
  if (skills.length === 0 || tokenBudget <= 0) {
    return Object.freeze({
      text: '',
      items: Object.freeze([]),
      includedCount: 0,
      omittedCount: skills.length,
      estimatedTokens: 0,
    })
  }

  const included: SkillCatalogSlotItem[] = []
  for (let index = 0; index < skills.length; index += 1) {
    const skill = skills[index]
    if (!skill) continue
    const candidateItem: SkillCatalogSlotItem = Object.freeze({
      name: skill.name,
      description: normalizeSingleLineText(skill.description),
    })
    const remainingAfter = skills.length - (index + 1)
    const candidateItems = [...included, candidateItem]
    const candidateText = formatCatalogText(candidateItems, remainingAfter)
    if (estimateTextTokens(candidateText) > tokenBudget) {
      break
    }
    included.push(candidateItem)
  }

  const omittedCount = skills.length - included.length
  const finalText = formatCatalogText(included, omittedCount)
  return Object.freeze({
    text: finalText,
    items: Object.freeze(included),
    includedCount: included.length,
    omittedCount,
    estimatedTokens: estimateTextTokens(finalText),
  })
}

async function resolveExistingRealDir(dirPath: string): Promise<string | null> {
  try {
    const realDir = await fs.realpath(dirPath)
    const stat = await fs.stat(realDir)
    return stat.isDirectory() ? realDir : null
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null
    }
    throw error
  }
}

async function resolveValidatedSkillFile(realSkillDir: string): Promise<string | null> {
  const candidateSkillFile = path.join(realSkillDir, SKILL_FILENAME)
  let realSkillFile: string
  try {
    realSkillFile = await fs.realpath(candidateSkillFile)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }

  if (!isPathInsideRoot(realSkillFile, realSkillDir)) {
    throw createSkillError(
      SkillErrorCode.PATH_TRAVERSAL,
      `Skill file "${candidateSkillFile}" escapes its enclosing skill directory`,
      HTTP_STATUS_FORBIDDEN,
    )
  }

  const fileStat = await fs.stat(realSkillFile)
  if (!fileStat.isFile()) return null
  if (fileStat.size > MAX_SKILL_FILE_BYTES) {
    throw createSkillError(
      SkillErrorCode.FILE_TOO_LARGE,
      `Skill file "${realSkillFile}" exceeds maximum size of ${String(MAX_SKILL_FILE_BYTES)} bytes`,
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
    )
  }
  return realSkillFile
}

async function loadValidatedSkillFromDir(
  candidateSkillDir: string,
  realRootDir: string,
  source: SkillSource,
): Promise<SkillMetadata | null> {
  const realSkillDir = await fs.realpath(candidateSkillDir)
  if (!isPathInsideRoot(realSkillDir, realRootDir)) {
    throw createSkillError(
      SkillErrorCode.PATH_TRAVERSAL,
      `Skill directory "${candidateSkillDir}" escapes scan root "${realRootDir}"`,
      HTTP_STATUS_FORBIDDEN,
    )
  }

  const realSkillFile = await resolveValidatedSkillFile(realSkillDir)
  if (realSkillFile === null) return null

  const rawContent = await fs.readFile(realSkillFile, 'utf8')
  const parsed = parseSkillDocument(rawContent)
  return Object.freeze({
    name: parsed.name,
    description: parsed.description,
    filePath: realSkillFile,
    skillDir: realSkillDir,
    source,
    extraFrontmatter: parsed.extraFrontmatter,
  })
}

/**
 * Multi-root `SKILL.md` discovery registry and safe body loader implementing
 * first-discovered-wins precedence, symlink/traversal containment, and budgeted catalog indexing.
 */
export class SkillRegistry implements SkillRegistryApi {
  readonly #workspaceRoot: string
  readonly #baseRoots: readonly NormalizedRootEntry[]
  readonly #extraRoots = new Set<NormalizedRootEntry>()
  readonly #indexTokenBudget: number
  readonly #logger: ToolLogger | undefined
  #skillsByName = new Map<string, SkillMetadata>()

  /**
   * Create a new {@link SkillRegistry} instance. Call {@link reload} to populate from disk.
   *
   * @param options - Workspace root, priority-ordered skill roots, budget, and optional logger.
   */
  constructor(options: SkillRegistryOptions = {}) {
    this.#workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd())
    const rawRoots = options.roots ?? DEFAULT_SKILL_ROOTS
    this.#baseRoots = Object.freeze(rawRoots.map(normalizeRootDescriptor))
    this.#indexTokenBudget = options.indexTokenBudget ?? DEFAULT_SKILL_INDEX_TOKEN_BUDGET
    this.#logger = options.logger
  }

  /**
   * Dynamically register an additional skill root directory (for example from a `skill-pack`
   * plugin) appended after the workspace roots.
   *
   * @param rootPath - Directory path containing `<skill-dir>/SKILL.md` subdirectories.
   * @param source - Optional origin tag (defaults to {@link SkillSource.PLUGIN}).
   * @returns Synchronous {@link Disposable} unregistering the extra root.
   */
  registerRoot(rootPath: string, source: SkillSource = SkillSource.PLUGIN): Disposable {
    const entry: NormalizedRootEntry = Object.freeze({ rawPath: rootPath, source })
    this.#extraRoots.add(entry)
    return () => {
      this.#extraRoots.delete(entry)
    }
  }

  /**
   * Return all loaded {@link SkillMetadata} entries in deterministic priority order.
   */
  listSkills(): readonly SkillMetadata[] {
    return Object.freeze([...this.#skillsByName.values()])
  }

  /**
   * Look up a loaded skill by its exact frontmatter `name`.
   *
   * @param name - Exact skill identifier.
   * @returns Frozen {@link SkillMetadata} or `undefined` when not loaded.
   */
  getSkill(name: string): SkillMetadata | undefined {
    return this.#skillsByName.get(name)
  }

  /**
   * Read a loaded skill's markdown body from disk, re-verifying symlink containment and
   * expanding `${SKILL_DIR}` placeholders safely.
   *
   * @param name - Exact skill identifier.
   * @returns Validated markdown body with `${SKILL_DIR}` expanded.
   * @throws {ElysiaError} With `SKILL_NOT_FOUND` (404) or `SKILL_PATH_TRAVERSAL` (403).
   */
  async readSkillBody(name: string): Promise<string> {
    const metadata = this.#skillsByName.get(name)
    if (!metadata) {
      throw createSkillError(
        SkillErrorCode.NOT_FOUND,
        `Skill "${name}" is not loaded in the skill registry`,
        HTTP_STATUS_NOT_FOUND,
        { skillName: name },
      )
    }

    const realSkillDir = await fs.realpath(metadata.skillDir)
    const realSkillFile = await fs.realpath(metadata.filePath)
    if (!isPathInsideRoot(realSkillFile, realSkillDir)) {
      throw createSkillError(
        SkillErrorCode.PATH_TRAVERSAL,
        `Skill file for "${name}" escaped its skill directory after scan`,
        HTTP_STATUS_FORBIDDEN,
        { skillName: name },
      )
    }

    const fileStat = await fs.stat(realSkillFile)
    if (fileStat.size > MAX_SKILL_FILE_BYTES) {
      throw createSkillError(
        SkillErrorCode.FILE_TOO_LARGE,
        `Skill file for "${name}" exceeds maximum allowed size`,
        HTTP_STATUS_PAYLOAD_TOO_LARGE,
        { skillName: name, byteSize: fileStat.size },
      )
    }

    const rawContent = await fs.readFile(realSkillFile, 'utf8')
    const parsed = parseSkillDocument(rawContent)
    return substituteSkillDirPlaceholders(parsed.body, realSkillDir)
  }

  /**
   * Scan all configured skill roots in priority order (first discovered wins) and replace
   * the in-memory skill index atomically.
   *
   * Malformed or path-escaping skill files are skipped with warnings without aborting valid skills.
   *
   * @returns Counts of loaded and skipped skill entries.
   */
  async reload(): Promise<SkillReloadSummary> {
    const nextMap = new Map<string, SkillMetadata>()
    let skipped = 0

    const orderedRoots = [...this.#baseRoots, ...this.#extraRoots]
    for (const rootEntry of orderedRoots) {
      const resolvedRoot = path.isAbsolute(rootEntry.rawPath)
        ? rootEntry.rawPath
        : path.resolve(this.#workspaceRoot, rootEntry.rawPath)
      const rootSkipped = await this.#scanSingleRoot(resolvedRoot, rootEntry.source, nextMap)
      skipped += rootSkipped
    }

    this.#skillsByName = nextMap
    return Object.freeze({ loaded: nextMap.size, skipped })
  }

  /**
   * Render the compact `<skills-catalog>` index constrained to `tokenBudget`.
   *
   * @param tokenBudget - Optional override for the configured index token ceiling.
   * @returns Frozen {@link SkillCatalogRenderResult}.
   */
  renderCatalog(tokenBudget: number = this.#indexTokenBudget): SkillCatalogRenderResult {
    return renderSkillsCatalog(this.listSkills(), tokenBudget)
  }

  /**
   * Return budgeted {@link SkillCatalogSlotItem} entries ready for `PromptComposer`.
   *
   * @param tokenBudget - Optional override for the configured index token ceiling.
   * @returns Frozen list of catalog slot items.
   */
  toCatalogSlotItems(
    tokenBudget: number = this.#indexTokenBudget,
  ): readonly SkillCatalogSlotItem[] {
    return this.renderCatalog(tokenBudget).items
  }

  /**
   * Clear all loaded skill metadata during service shutdown.
   */
  clear(): void {
    this.#skillsByName.clear()
  }

  async #scanSingleRoot(
    resolvedRoot: string,
    source: SkillSource,
    targetMap: Map<string, SkillMetadata>,
  ): Promise<number> {
    const realRootDir = await resolveExistingRealDir(resolvedRoot)
    if (realRootDir === null) return 0

    const entries = await fs.readdir(realRootDir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))

    let skipped = 0
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const candidateSkillDir = path.join(realRootDir, entry.name)
      const isAdded = await this.#tryLoadSkillEntry(
        candidateSkillDir,
        realRootDir,
        source,
        targetMap,
      )
      if (!isAdded) skipped += 1
    }
    return skipped
  }

  async #tryLoadSkillEntry(
    candidateSkillDir: string,
    realRootDir: string,
    source: SkillSource,
    targetMap: Map<string, SkillMetadata>,
  ): Promise<boolean> {
    try {
      const metadata = await loadValidatedSkillFromDir(candidateSkillDir, realRootDir, source)
      if (metadata === null) return true
      if (targetMap.has(metadata.name)) {
        this.#logger?.debug(
          { skillName: metadata.name, filePath: metadata.filePath },
          'skipping lower-priority duplicate skill',
        )
        return false
      }
      targetMap.set(metadata.name, metadata)
      return true
    } catch (error: unknown) {
      this.#logger?.warn(
        { err: error, candidateSkillDir },
        'skipping invalid or unsafe SKILL.md entry',
      )
      return false
    }
  }
}

/**
 * Create and immediately populate a {@link SkillRegistry} from disk.
 *
 * @param options - Discovery roots, workspace root, token budget, and optional logger.
 * @returns Initialized {@link SkillRegistry} with initial scan completed.
 */
export async function createSkillRegistry(
  options: SkillRegistryOptions = {},
): Promise<SkillRegistry> {
  const registry = new SkillRegistry(options)
  await registry.reload()
  return registry
}

function isToolUseBlock(block: ContentBlock): block is ToolUseContentBlock {
  return block.type === ContentBlockType.TOOL_USE
}

function isToolResultBlock(block: ContentBlock): block is ToolResultContentBlock {
  return block.type === ContentBlockType.TOOL_RESULT
}

function extractTextFromResultBlock(block: ToolResultContentBlock): string {
  const parts: string[] = []
  for (const child of block.content) {
    if (child.type === ContentBlockType.TEXT) {
      parts.push(child.text)
    }
  }
  return parts.join('\n').trim()
}

function isVisibleUnfoldedSkillBody(text: string): boolean {
  if (text.length === 0) return false
  if (FOLDED_TOOL_OUTPUT_LINE_PATTERN.test(text)) return false
  const lastLine = text.slice(text.lastIndexOf('\n') + 1).trim()
  return !SPILLED_LOCATOR_TAIL_LINE_PATTERN.test(lastLine)
}

function recordSkillReadCall(block: ContentBlock, skillCallById: Map<string, string>): void {
  if (!isToolUseBlock(block) || block.name !== SKILL_READ_TOOL_NAME) return
  const rawName = isPlainRecord(block.input) ? block.input.name : undefined
  if (typeof rawName === 'string' && rawName.trim().length > 0) {
    skillCallById.set(block.id, rawName.trim())
  }
}

function recordSkillReadResult(
  block: ContentBlock,
  skillCallById: ReadonlyMap<string, string>,
  loadedSkills: Set<string>,
): void {
  if (!isToolResultBlock(block) || block.isError) return
  const skillName = skillCallById.get(block.toolUseId)
  if (!skillName) return
  if (isVisibleUnfoldedSkillBody(extractTextFromResultBlock(block))) {
    loadedSkills.add(skillName)
  }
}

/**
 * Extract the set of skill names whose full bodies are currently present in the active
 * `deriveMessages()` model-visible message window.
 *
 * Requires a verified `assistant` `tool_use(skill.read)` + `user` non-error, unfolded,
 * unspilled `tool_result` pair within `activeMessages`, ensuring user chat text cannot spoof
 * skill loading and that compaction (`surface = 'replace'`) or microcompact folding
 * automatically revokes visibility.
 *
 * @param activeMessages - Projected model-visible messages from `deriveMessages(events)`.
 * @returns Set of skill names currently visible to the model.
 */
export function extractLoadedSkillsFromMessages(
  activeMessages: readonly LlmMessage[],
): ReadonlySet<string> {
  const skillCallById = new Map<string, string>()
  const loadedSkills = new Set<string>()

  for (const message of activeMessages) {
    if (message.role === LlmMessageRole.ASSISTANT) {
      for (const block of message.content) {
        recordSkillReadCall(block, skillCallById)
      }
      continue
    }
    if (message.role === LlmMessageRole.USER) {
      for (const block of message.content) {
        recordSkillReadResult(block, skillCallById, loadedSkills)
      }
    }
  }

  return loadedSkills
}

function buildSkillGateBlockedResult(
  loadedSkills: ReadonlySet<string>,
  missingSkills: readonly string[],
): Extract<SkillGate428Result, { readonly isAllowed: false }> {
  const callList = missingSkills.map((name) => `${SKILL_READ_TOOL_NAME}({ name: "${name}" })`)
  const message =
    `HTTP 428 Precondition Required: required skill(s) [${missingSkills.join(', ')}] ` +
    `must be present in the active context window before calling this tool. ` +
    `Invoke ${callList.join(', ')} first and then retry.`

  const errorResult: ToolExecutionResult = Object.freeze({
    ok: false,
    errorCode: SkillErrorCode.SKILL_REQUIRED,
    isRetryable: true,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: message })]),
    metadata: Object.freeze({
      httpStatus: SKILL_GATE_HTTP_STATUS,
      missingSkills,
    }),
  })

  return Object.freeze({
    isAllowed: false,
    httpStatus: SKILL_GATE_HTTP_STATUS,
    errorCode: SkillErrorCode.SKILL_REQUIRED,
    loadedSkills,
    missingSkills,
    message,
    errorResult,
  })
}

/**
 * Enforce the dynamic HTTP 428 skill precondition gate against the current `deriveMessages()`
 * active message window.
 *
 * When any required skill has never been read or has been evicted by context compaction or
 * microcompaction, returns `{ isAllowed: false, httpStatus: 428, errorCode: 'TOOL_SKILL_REQUIRED' }`
 * with actionable guidance instructing the model to invoke `skill.read` first.
 *
 * @param requiredSkills - Prerequisite skill names declared on a {@link ToolEntry}.
 * @param activeMessages - Model-visible messages projected by `deriveMessages()`.
 * @returns {@link SkillGate428Result} allowing execution or blocking with HTTP 428 guidance.
 */
export function checkSkillGate428(
  requiredSkills: readonly string[] | undefined,
  activeMessages: readonly LlmMessage[],
): SkillGate428Result {
  const loadedSkills = extractLoadedSkillsFromMessages(activeMessages)
  if (!requiredSkills || requiredSkills.length === 0) {
    return Object.freeze({
      isAllowed: true,
      loadedSkills,
      missingSkills: Object.freeze([]),
    })
  }

  const missingSet = new Set<string>()
  for (const rawSkill of requiredSkills) {
    const skillName = rawSkill.trim()
    if (skillName.length > 0 && !loadedSkills.has(skillName)) {
      missingSet.add(skillName)
    }
  }

  if (missingSet.size === 0) {
    return Object.freeze({
      isAllowed: true,
      loadedSkills,
      missingSkills: Object.freeze([]),
    })
  }

  return buildSkillGateBlockedResult(loadedSkills, Object.freeze([...missingSet]))
}

/**
 * Assert that all `requiredSkills` are loaded in `activeMessages`, throwing a structured
 * HTTP 428 {@link ElysiaError} (`TOOL_SKILL_REQUIRED`) when the gate is closed.
 *
 * @param requiredSkills - Prerequisite skill names declared on a tool.
 * @param activeMessages - Model-visible messages projected by `deriveMessages()`.
 * @throws {ElysiaError} With code `TOOL_SKILL_REQUIRED` and `httpStatus: 428`.
 */
export function assertSkillGate428(
  requiredSkills: readonly string[] | undefined,
  activeMessages: readonly LlmMessage[],
): void {
  const result = checkSkillGate428(requiredSkills, activeMessages)
  if (!result.isAllowed) {
    throw createSkillError(SkillErrorCode.SKILL_REQUIRED, result.message, SKILL_GATE_HTTP_STATUS, {
      missingSkills: result.missingSkills,
    })
  }
}

const SkillReadInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(MIN_NON_EMPTY_LENGTH)
      .max(MAX_SKILL_NAME_LENGTH)
      .describe('Exact skill name from <skills-catalog> to load into active context.'),
  })
  .strict()

/** Validated argument shape accepted by {@link SKILL_READ_TOOL_NAME}. */
export type SkillReadInput = z.infer<typeof SkillReadInputSchema>

function createSkillToolErrorResult(errorCode: string, message: string): ToolExecutionResult {
  return Object.freeze({
    ok: false,
    errorCode,
    isRetryable: false,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: message })]),
  })
}

async function executeSkillRead(
  skillRegistry: SkillRegistryApi,
  options: CreateSkillReadToolOptions,
  resolvedInput: Readonly<SkillReadInput>,
  runCtx: Parameters<ToolEntry<SkillReadInput, SkillReadInput>['execute']>[1],
): Promise<ToolExecutionResult> {
  runCtx.signal.throwIfAborted()
  const metadata = skillRegistry.getSkill(resolvedInput.name)
  if (!metadata) {
    return createSkillToolErrorResult(
      SkillErrorCode.NOT_FOUND,
      `Skill "${resolvedInput.name}" was not found. Check <skills-catalog> for available skill names.`,
    )
  }

  try {
    const body = await skillRegistry.readSkillBody(resolvedInput.name)
    runCtx.signal.throwIfAborted()
    await options.onSkillLoaded?.({
      skillName: metadata.name,
      filePath: metadata.filePath,
      skillDir: metadata.skillDir,
      source: metadata.source,
      sessionId: runCtx.sessionId,
      turnId: runCtx.turnId,
      stepId: runCtx.stepId,
      toolCallId: runCtx.toolCallId,
    })

    const formatted = `<skill name="${metadata.name}" dir="${metadata.skillDir}">\n${body}\n</skill>`
    return Object.freeze({
      ok: true,
      content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: formatted })]),
      metadata: Object.freeze({
        skillName: metadata.name,
        skillDir: metadata.skillDir,
        source: metadata.source,
      }),
    })
  } catch (error: unknown) {
    runCtx.signal.throwIfAborted()
    const errorCode = ElysiaError.is(error) ? error.code : SkillErrorCode.INVALID_FRONTMATTER
    const message = error instanceof Error ? error.message : String(error)
    return createSkillToolErrorResult(errorCode, message)
  }
}

/**
 * Create the built-in eager read-only `skill.read` {@link ToolEntry} backed by `skillRegistry`.
 *
 * Loads the full `SKILL.md` body on demand with safe `${SKILL_DIR}` substitution so it enters
 * `agent_events` as a standard `tool.result` and unlocks matching 428 skill gates.
 *
 * @param skillRegistry - Active {@link SkillRegistryApi} backing skill discovery and loading.
 * @param options - Optional audit hook invoked when a skill is successfully loaded.
 * @returns Ready-to-register {@link ToolEntry} named `skill.read`.
 */
export function createSkillReadTool(
  skillRegistry: SkillRegistryApi,
  options: CreateSkillReadToolOptions = {},
): ToolEntry<SkillReadInput, SkillReadInput> {
  return {
    name: SKILL_READ_TOOL_NAME,
    description:
      'Read the full SKILL.md operating manual for a skill listed in <skills-catalog>. ' +
      'Call this before using tools that require a prerequisite skill.',
    inputSchema: SkillReadInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([SKILL_READ_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: false,
    category: ToolCategory.CORE,
    tags: SKILL_TOOL_TAGS,
    execute(resolvedInput, runCtx): Promise<ToolExecutionResult> {
      return executeSkillRead(skillRegistry, options, resolvedInput, runCtx)
    },
  }
}
