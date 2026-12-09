import fs from 'node:fs/promises'
import path from 'node:path'
import { type Disposable, ElysiaError, isPathInsideRoot } from '@elysia-ai/kernel'
import { z } from 'zod'
import { parseSkillDocument, resolveSkillResourcePath, SkillErrorCode } from '../prompt/skills.ts'
import {
  createSubagentError,
  DEFAULT_SUBAGENT_MAX_STEPS,
  DEFAULT_SUBAGENT_PROFILE_ROOTS,
  isRecursiveSubagentTool,
  SubagentErrorCode,
  type SubagentLogger,
  SubagentMode,
  type SubagentProfile,
  type SubagentProfileReloadSummary,
  SubagentProfileSource,
} from './types.ts'

const PROFILE_FILE_EXTENSION = '.md'
const MAX_PROFILE_FILE_BYTES = 131_072
const MIN_NON_EMPTY_LENGTH = 1
const MAX_PROFILE_DESCRIPTION_CHARS = 500
const MAX_PROFILE_MODEL_ID_CHARS = 128
const MAX_PROFILE_SYSTEM_PROMPT_CHARS = 32_768
const MIN_PROFILE_MAX_STEPS = 1
const MAX_PROFILE_MAX_STEPS = 50
const NUL_CHAR = '\0'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413

const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
const PROFILE_TOOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

/**
 * Zod v4 schema validating normalized subagent Markdown profile frontmatter and body.
 */
export const SubagentProfileInputSchema = z
  .object({
    name: z.string().trim().regex(PROFILE_NAME_PATTERN),
    description: z.string().trim().min(MIN_NON_EMPTY_LENGTH).max(MAX_PROFILE_DESCRIPTION_CHARS),
    mode: z.enum([SubagentMode.SPAWN, SubagentMode.FORK]).default(SubagentMode.SPAWN),
    modelId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).max(MAX_PROFILE_MODEL_ID_CHARS).optional(),
    allowedTools: z.array(z.string().trim().regex(PROFILE_TOOL_NAME_PATTERN)).default([]),
    maxSteps: z
      .number()
      .int()
      .min(MIN_PROFILE_MAX_STEPS)
      .max(MAX_PROFILE_MAX_STEPS)
      .default(DEFAULT_SUBAGENT_MAX_STEPS),
    systemPrompt: z
      .string()
      .trim()
      .min(MIN_NON_EMPTY_LENGTH)
      .max(MAX_PROFILE_SYSTEM_PROMPT_CHARS)
      .refine((text) => !text.includes(NUL_CHAR), {
        message: 'systemPrompt must not contain NUL bytes',
      }),
  })
  .strict()

/**
 * Explicit scan root entry pairing a filesystem path with an optional profile source tag.
 */
export interface SubagentProfileRootDescriptor {
  readonly path: string
  readonly source?: SubagentProfileSource
}

/**
 * Options accepted by {@link SubagentProfileRegistry} and {@link createSubagentProfileRegistry}.
 */
export interface SubagentProfileRegistryOptions {
  /** Workspace root used to anchor and confine relative profile scan roots. */
  readonly workspaceRoot?: string
  /** Priority-ordered profile directories (defaults to `.elysia/agents`, `.agents/agents`). */
  readonly roots?: readonly (string | SubagentProfileRootDescriptor)[]
  /** Optional structured logger recording skipped or sanitized profile warnings. */
  readonly logger?: SubagentLogger
}

/**
 * Options accepted by {@link parseSubagentProfileDocument} and {@link loadSubagentProfileFile}.
 */
export interface ParseSubagentProfileOptions {
  readonly filePath?: string
  readonly source?: SubagentProfileSource
  readonly logger?: SubagentLogger
}

interface NormalizedProfileRoot {
  readonly rawPath: string
  readonly source: SubagentProfileSource
}

function mapPathGuardError(error: unknown, targetLabel: string): never {
  if (ElysiaError.is(error) && error.code === SkillErrorCode.PATH_TRAVERSAL) {
    throw createSubagentError(
      SubagentErrorCode.PROFILE_PATH_TRAVERSAL,
      `Subagent profile path "${targetLabel}" escapes its allowed root directory`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { targetLabel },
    )
  }
  throw error
}

function inferProfileSource(rootPath: string): SubagentProfileSource {
  const normalized = rootPath.replaceAll('\\', '/').toLowerCase()
  if (normalized.includes('.agents/')) {
    return SubagentProfileSource.AGENTS
  }
  if (normalized.includes('.elysia/')) {
    return SubagentProfileSource.ELYSIA
  }
  return SubagentProfileSource.CUSTOM
}

function normalizeRootEntry(entry: string | SubagentProfileRootDescriptor): NormalizedProfileRoot {
  if (typeof entry === 'string') {
    return Object.freeze({ rawPath: entry, source: inferProfileSource(entry) })
  }
  return Object.freeze({
    rawPath: entry.path,
    source: entry.source ?? inferProfileSource(entry.path),
  })
}

function filterSafeAllowedTools(
  rawTools: readonly string[],
  profileName: string,
  logger?: SubagentLogger,
): readonly string[] {
  const filtered: string[] = []
  const seen = new Set<string>()
  const strippedRecursive: string[] = []

  for (const toolName of rawTools) {
    if (isRecursiveSubagentTool(toolName)) {
      strippedRecursive.push(toolName)
      continue
    }
    if (seen.has(toolName)) continue
    seen.add(toolName)
    filtered.push(toolName)
  }

  if (strippedRecursive.length > 0) {
    logger?.warn(
      { profileName, strippedRecursive },
      'stripped forbidden recursive subagent.* tools from subagent profile',
    )
  }
  return Object.freeze(filtered)
}

function buildZodCandidateFromFrontmatter(rawContent: string): Record<string, unknown> {
  let parsedDoc: ReturnType<typeof parseSkillDocument>
  try {
    parsedDoc = parseSkillDocument(rawContent)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    throw createSubagentError(
      SubagentErrorCode.PROFILE_INVALID,
      `Subagent profile frontmatter is invalid: ${message}`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  const extra = parsedDoc.extraFrontmatter
  const rawModelId = extra.modelId ?? extra.model
  const rawAllowedTools = extra.allowedTools ?? extra['allowed-tools']
  const rawMaxSteps = extra.maxSteps ?? extra['max-steps']
  const rawSystemPrompt = parsedDoc.body.length > 0 ? parsedDoc.body : extra.systemPrompt

  const candidate: Record<string, unknown> = {
    name: parsedDoc.name,
    description: parsedDoc.description,
    systemPrompt: rawSystemPrompt,
  }
  if (extra.mode !== undefined) candidate.mode = extra.mode
  if (rawModelId !== undefined) candidate.modelId = rawModelId
  if (rawAllowedTools !== undefined) candidate.allowedTools = rawAllowedTools
  if (rawMaxSteps !== undefined) candidate.maxSteps = rawMaxSteps
  return candidate
}

/**
 * Validate and sanitize a programmatic or parsed {@link SubagentProfile} definition using Zod v4.
 *
 * Strips any recursive `subagent.*` tool declarations and freezes the resulting profile object.
 *
 * @param candidate - Unvalidated profile candidate fields.
 * @param options - Optional source, file path, and security warning logger.
 * @returns Frozen, validated {@link SubagentProfile}.
 * @throws {ElysiaError} With `AGENT_SUBAGENT_PROFILE_INVALID` (400) on schema violation.
 */
export function validateSubagentProfile(
  candidate: unknown,
  options: ParseSubagentProfileOptions = {},
): SubagentProfile {
  const parsed = SubagentProfileInputSchema.safeParse(candidate)
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    throw createSubagentError(
      SubagentErrorCode.PROFILE_INVALID,
      `Invalid subagent profile definition: ${summary}`,
      HTTP_STATUS_BAD_REQUEST,
      false,
      { filePath: options.filePath },
    )
  }

  const safeTools = filterSafeAllowedTools(
    parsed.data.allowedTools,
    parsed.data.name,
    options.logger,
  )
  return Object.freeze({
    name: parsed.data.name,
    description: parsed.data.description,
    mode: parsed.data.mode,
    modelId: parsed.data.modelId,
    allowedTools: safeTools,
    maxSteps: parsed.data.maxSteps,
    systemPrompt: parsed.data.systemPrompt,
    filePath: options.filePath,
    source: options.source,
  })
}

/**
 * Parse a Markdown subagent profile document (`---` YAML frontmatter + Markdown system prompt body).
 *
 * Validates `name`, `description`, `mode`, `model`/`modelId`, `allowedTools`/`allowed-tools`,
 * `maxSteps`/`max-steps`, and `systemPrompt` with Zod v4 and strips recursive `subagent.*` tools.
 *
 * @param rawContent - Raw UTF-8 Markdown content.
 * @param options - Optional file path, source tag, and logger.
 * @returns Frozen {@link SubagentProfile}.
 */
export function parseSubagentProfileDocument(
  rawContent: string,
  options: ParseSubagentProfileOptions = {},
): SubagentProfile {
  const candidate = buildZodCandidateFromFrontmatter(rawContent)
  return validateSubagentProfile(candidate, options)
}

async function readContainedMarkdownFile(
  realFilePath: string,
  realRootDir: string,
  label: string,
): Promise<string> {
  if (!isPathInsideRoot(realFilePath, realRootDir)) {
    throw createSubagentError(
      SubagentErrorCode.PROFILE_PATH_TRAVERSAL,
      `Subagent profile "${label}" escapes root directory "${realRootDir}"`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { label, realRootDir },
    )
  }

  const fileStat = await fs.stat(realFilePath)
  if (!fileStat.isFile()) {
    throw createSubagentError(
      SubagentErrorCode.PROFILE_INVALID,
      `Subagent profile "${label}" is not a regular file`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  if (fileStat.size > MAX_PROFILE_FILE_BYTES) {
    throw createSubagentError(
      SubagentErrorCode.PROFILE_FILE_TOO_LARGE,
      `Subagent profile "${label}" exceeds ${String(MAX_PROFILE_FILE_BYTES)} byte limit`,
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
      false,
      { byteSize: fileStat.size, maxBytes: MAX_PROFILE_FILE_BYTES },
    )
  }

  return fs.readFile(realFilePath, 'utf8')
}

/**
 * Safely load and parse a single Markdown subagent profile relative to `rootDir`.
 *
 * Blocks `..` traversal, encoded separators, absolute paths, and symlink escapes via `realpath`.
 *
 * @param rootDir - Enclosing profile root directory boundary.
 * @param relativePath - Relative path to the `.md` profile inside `rootDir`.
 * @param options - Optional source classification and logger.
 * @returns Frozen validated {@link SubagentProfile}.
 * @throws {ElysiaError} With `AGENT_SUBAGENT_PROFILE_PATH_TRAVERSAL` (403) on escape attempts.
 */
export async function loadSubagentProfileFile(
  rootDir: string,
  relativePath: string,
  options: Omit<ParseSubagentProfileOptions, 'filePath'> = {},
): Promise<SubagentProfile> {
  let resolvedCandidate: string
  try {
    resolvedCandidate = await resolveSkillResourcePath(rootDir, relativePath)
  } catch (error: unknown) {
    mapPathGuardError(error, relativePath)
  }

  if (!resolvedCandidate.toLowerCase().endsWith(PROFILE_FILE_EXTENSION)) {
    throw createSubagentError(
      SubagentErrorCode.PROFILE_INVALID,
      `Subagent profile "${relativePath}" must use the "${PROFILE_FILE_EXTENSION}" extension`,
      HTTP_STATUS_BAD_REQUEST,
    )
  }

  const realRootDir = await fs.realpath(rootDir)
  const realFilePath = await fs.realpath(resolvedCandidate)
  const rawContent = await readContainedMarkdownFile(realFilePath, realRootDir, relativePath)
  return parseSubagentProfileDocument(rawContent, {
    filePath: realFilePath,
    source: options.source ?? inferProfileSource(realRootDir),
    logger: options.logger,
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

async function resolveSafeScanRoot(workspaceRoot: string, rawRootPath: string): Promise<string> {
  if (path.isAbsolute(rawRootPath)) {
    return rawRootPath
  }
  try {
    return await resolveSkillResourcePath(workspaceRoot, rawRootPath)
  } catch (error: unknown) {
    mapPathGuardError(error, rawRootPath)
  }
}

/**
 * Multi-root Markdown subagent profile registry supporting priority-ordered directory scans,
 * `realpath` symlink confinement, Zod v4 validation, and programmatic inline registrations.
 */
export class SubagentProfileRegistry {
  readonly #workspaceRoot: string
  readonly #roots: readonly NormalizedProfileRoot[]
  readonly #logger: SubagentLogger | undefined
  readonly #inlineProfiles = new Map<string, SubagentProfile>()
  #diskProfiles = new Map<string, SubagentProfile>()

  /**
   * Construct a {@link SubagentProfileRegistry}. Call {@link reload} to scan disk roots.
   *
   * @param options - Workspace root, priority-ordered profile roots, and optional logger.
   */
  constructor(options: SubagentProfileRegistryOptions = {}) {
    this.#workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd())
    const rawRoots = options.roots ?? DEFAULT_SUBAGENT_PROFILE_ROOTS
    this.#roots = Object.freeze(rawRoots.map(normalizeRootEntry))
    this.#logger = options.logger
  }

  /**
   * Register a validated inline {@link SubagentProfile} programmatically.
   *
   * Inline registrations take precedence over disk profiles sharing the same `name`.
   *
   * @param profile - Subagent profile specification to validate and register.
   * @returns Idempotent {@link Disposable} unregistering the profile.
   */
  registerProfile(profile: SubagentProfile): Disposable {
    const validated = validateSubagentProfile(
      {
        name: profile.name,
        description: profile.description,
        mode: profile.mode,
        modelId: profile.modelId,
        allowedTools: [...profile.allowedTools],
        maxSteps: profile.maxSteps,
        systemPrompt: profile.systemPrompt,
      },
      {
        filePath: profile.filePath,
        source: profile.source ?? SubagentProfileSource.INLINE,
        logger: this.#logger,
      },
    )
    this.#inlineProfiles.set(validated.name, validated)
    return () => {
      if (this.#inlineProfiles.get(validated.name) === validated) {
        this.#inlineProfiles.delete(validated.name)
      }
    }
  }

  /**
   * Look up a subagent profile by exact `name` (inline registrations shadow disk profiles).
   *
   * @param name - Exact profile identifier.
   * @returns Frozen {@link SubagentProfile}, or `undefined` when not found.
   */
  getProfile(name: string): SubagentProfile | undefined {
    return this.#inlineProfiles.get(name) ?? this.#diskProfiles.get(name)
  }

  /**
   * List all available {@link SubagentProfile} entries in deterministic order.
   *
   * @returns Frozen list of loaded and inline subagent profiles.
   */
  listProfiles(): readonly SubagentProfile[] {
    const merged = new Map<string, SubagentProfile>(this.#diskProfiles)
    for (const [name, profile] of this.#inlineProfiles.entries()) {
      merged.set(name, profile)
    }
    return Object.freeze([...merged.values()])
  }

  /**
   * Rescan all configured profile roots in priority order (first-discovered wins) and atomically
   * swap the in-memory disk profile index.
   *
   * Malformed, oversized, or path-escaping `.md` files are skipped with warnings without failing
   * valid profiles in the same directory.
   *
   * @returns Frozen loaded and skipped counts.
   */
  async reload(): Promise<SubagentProfileReloadSummary> {
    const nextDiskProfiles = new Map<string, SubagentProfile>()
    let skipped = 0

    for (const rootEntry of this.#roots) {
      skipped += await this.#scanRootEntry(rootEntry, nextDiskProfiles)
    }

    this.#diskProfiles = nextDiskProfiles
    return Object.freeze({ loaded: nextDiskProfiles.size, skipped })
  }

  /**
   * Clear all discovered disk profiles and inline registrations during shutdown.
   */
  clear(): void {
    this.#diskProfiles.clear()
    this.#inlineProfiles.clear()
  }

  async #scanRootEntry(
    rootEntry: NormalizedProfileRoot,
    targetMap: Map<string, SubagentProfile>,
  ): Promise<number> {
    let resolvedRoot: string
    try {
      resolvedRoot = await resolveSafeScanRoot(this.#workspaceRoot, rootEntry.rawPath)
    } catch (error: unknown) {
      this.#logger?.warn(
        { err: error, rawPath: rootEntry.rawPath },
        'skipping unsafe subagent profile root escaping workspace',
      )
      return 1
    }

    const realRootDir = await resolveExistingRealDir(resolvedRoot)
    if (realRootDir === null) return 0

    const entries = await fs.readdir(realRootDir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))

    let skipped = 0
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if (!entry.name.toLowerCase().endsWith(PROFILE_FILE_EXTENSION)) continue
      const isLoaded = await this.#tryLoadSingleFile(
        realRootDir,
        entry.name,
        rootEntry.source,
        targetMap,
      )
      if (!isLoaded) skipped += 1
    }
    return skipped
  }

  async #tryLoadSingleFile(
    realRootDir: string,
    fileName: string,
    source: SubagentProfileSource,
    targetMap: Map<string, SubagentProfile>,
  ): Promise<boolean> {
    try {
      const profile = await loadSubagentProfileFile(realRootDir, fileName, {
        source,
        logger: this.#logger,
      })
      if (targetMap.has(profile.name)) {
        this.#logger?.debug(
          { profileName: profile.name, filePath: profile.filePath },
          'skipping lower-priority duplicate subagent profile',
        )
        return false
      }
      targetMap.set(profile.name, profile)
      return true
    } catch (error: unknown) {
      this.#logger?.warn(
        { err: error, realRootDir, fileName },
        'skipping invalid or unsafe subagent profile file',
      )
      return false
    }
  }
}

/**
 * Create and immediately populate a {@link SubagentProfileRegistry} from disk.
 *
 * @param options - Workspace root, scan roots, and optional logger.
 * @returns Populated {@link SubagentProfileRegistry}.
 */
export async function createSubagentProfileRegistry(
  options: SubagentProfileRegistryOptions = {},
): Promise<SubagentProfileRegistry> {
  const registry = new SubagentProfileRegistry(options)
  await registry.reload()
  return registry
}
