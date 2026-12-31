import fs from 'node:fs/promises'
import path from 'node:path'
import { ToolErrorCode } from '@elysia-ai/agent'
import { createHarnessError, ERRNO_ENOENT, IS_WINDOWS, readErrnoCode } from '../tool-helpers.ts'

const HTTP_STATUS_FORBIDDEN = 403
const ERRNO_ENOTDIR = 'ENOTDIR' as const
const NUL_CHAR = '\0' as const
const POSIX_SEP = '/' as const
const BACKSLASH_PATTERN = /\\/g
const EDGE_SLASHES_PATTERN = /^\/+|\/+$/g

/** Result of resolving and checking a filesystem path against harness policies. */
export interface ResolvedPathCheck {
  /** Canonical path after walking up existing ancestors and running `realpath`. */
  readonly realPath: string
  /** Absolute logical path before symlink resolution. */
  readonly logicalPath: string
  /** `true` when the path matches any hard-denied pattern in `deniedPaths`. */
  readonly isDenied: boolean
  /** The denied pattern that matched, if {@link isDenied} is `true`. */
  readonly matchedDeniedPattern?: string
  /** `true` when the canonical path lies outside every configured workspace root. */
  readonly isOutsideWorkspace: boolean
}

/** Configuration accepted by {@link HarnessPathGuard}. */
export interface HarnessPathGuardOptions {
  /** Configured workspace roots; defaults to `[fallbackRoot]` when empty. */
  readonly workspaceRoots: readonly string[]
  /** Fallback primary workspace root (e.g. `HostRuntimeContext.rootDir` or `process.cwd()`). */
  readonly fallbackRoot: string
  /** Denied path basenames or relative subpaths blocked across all approval modes. */
  readonly deniedPaths: readonly string[]
  /** When `true`, outside-workspace access requires approval; otherwise hard-denied. */
  readonly allowOutsideWorkspaceWithApproval: boolean
}

function normalizeForComparison(filePath: string): string {
  const posix = path.resolve(filePath).replace(BACKSLASH_PATTERN, POSIX_SEP)
  return IS_WINDOWS ? posix.toLowerCase() : posix
}

function normalizePattern(pattern: string): string {
  const trimmed = pattern
    .trim()
    .replace(BACKSLASH_PATTERN, POSIX_SEP)
    .replace(EDGE_SLASHES_PATTERN, '')
  return IS_WINDOWS ? trimmed.toLowerCase() : trimmed
}

function matchesDeniedPattern(
  candidatePath: string,
  normalizedPatterns: readonly string[],
): string | undefined {
  const normalized = normalizeForComparison(candidatePath)
  const segments = normalized.split(POSIX_SEP).filter((segment) => segment.length > 0)

  for (const pattern of normalizedPatterns) {
    if (pattern.length === 0) continue
    if (pattern.includes(POSIX_SEP)) {
      if (
        normalized === pattern ||
        normalized.endsWith(`${POSIX_SEP}${pattern}`) ||
        normalized.includes(`${POSIX_SEP}${pattern}${POSIX_SEP}`)
      ) {
        return pattern
      }
      continue
    }
    if (segments.includes(pattern)) {
      return pattern
    }
  }
  return undefined
}

async function resolveRealPathThroughAncestors(absolutePath: string): Promise<string> {
  const pendingSegments: string[] = []
  let cursor = path.resolve(absolutePath)

  while (true) {
    try {
      const resolvedAncestor = await fs.realpath(cursor)
      if (pendingSegments.length === 0) return resolvedAncestor
      return path.join(resolvedAncestor, ...pendingSegments.reverse())
    } catch (error: unknown) {
      const code = readErrnoCode(error)
      if (code !== ERRNO_ENOENT && code !== ERRNO_ENOTDIR) {
        throw error
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) {
        return path.resolve(absolutePath)
      }
      pendingSegments.push(path.basename(cursor))
      cursor = parent
    }
  }
}

function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const candidateNorm = normalizeForComparison(candidatePath)
  const rootNorm = normalizeForComparison(rootPath)
  if (candidateNorm === rootNorm) return true
  const rootWithSep = rootNorm.endsWith(POSIX_SEP) ? rootNorm : `${rootNorm}${POSIX_SEP}`
  return candidateNorm.startsWith(rootWithSep)
}

/**
 * Guards workspace path resolution, symlink escape detection, hard-denied sensitive paths,
 * and outside-workspace boundary checks for all harness filesystem and shell tools.
 */
export class HarnessPathGuard {
  private readonly primaryRoot: string
  private readonly rawWorkspaceRoots: readonly string[]
  private readonly normalizedDeniedPatterns: readonly string[]
  private readonly isOutsideApprovalAllowed: boolean
  private cachedRealRoots: readonly string[] | null = null

  /**
   * Construct a {@link HarnessPathGuard}.
   *
   * @param options - Configured workspace roots, denied paths, and approval policy.
   */
  constructor(options: HarnessPathGuardOptions) {
    const roots =
      options.workspaceRoots.length > 0 ? options.workspaceRoots : [options.fallbackRoot]
    this.rawWorkspaceRoots = roots.map((root) => path.resolve(root))
    this.primaryRoot = path.resolve(options.workspaceRoots[0] ?? options.fallbackRoot)
    this.normalizedDeniedPatterns = options.deniedPaths.map(normalizePattern)
    this.isOutsideApprovalAllowed = options.allowOutsideWorkspaceWithApproval
  }

  /** Primary resolved workspace root used as default session `cwd`. */
  getPrimaryRoot(): string {
    return this.primaryRoot
  }

  /** Whether paths outside configured workspace roots may proceed with human approval. */
  canApproveOutsideWorkspace(): boolean {
    return this.isOutsideApprovalAllowed
  }

  /** Resolve and cache canonical `realpath` values for configured workspace roots. */
  async getCanonicalRoots(): Promise<readonly string[]> {
    if (this.cachedRealRoots !== null) {
      return this.cachedRealRoots
    }
    const resolved = await Promise.all(
      this.rawWorkspaceRoots.map((root) => resolveRealPathThroughAncestors(root)),
    )
    this.cachedRealRoots = Object.freeze(resolved)
    return this.cachedRealRoots
  }

  /**
   * Resolve `inputPath` relative to `baseCwd` (or primary root) and return canonical
   * path plus denied/outside-workspace flags without throwing on policy violations.
   */
  async inspectPath(
    inputPath: string,
    baseCwd?: string,
    extraAuthorizedRoot?: string,
  ): Promise<ResolvedPathCheck> {
    if (inputPath.includes(NUL_CHAR)) {
      throw createHarnessError(
        ToolErrorCode.GUARD_DENIED,
        'Path contains forbidden NUL byte',
        HTTP_STATUS_FORBIDDEN,
        { inputPath },
      )
    }

    const base = baseCwd ?? this.primaryRoot
    const logicalPath = path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(base, inputPath)
    const realPath = await resolveRealPathThroughAncestors(logicalPath)

    const matchedDeniedPattern =
      matchesDeniedPattern(realPath, this.normalizedDeniedPatterns) ??
      matchesDeniedPattern(logicalPath, this.normalizedDeniedPatterns)
    const isOutsideWorkspace = await this.isOutsideWorkspace(realPath, extraAuthorizedRoot)

    return {
      realPath,
      logicalPath,
      isDenied: matchedDeniedPattern !== undefined,
      ...(matchedDeniedPattern !== undefined ? { matchedDeniedPattern } : {}),
      isOutsideWorkspace,
    }
  }

  /** Check whether a canonical `realPath` lies outside every authorized workspace root. */
  async isOutsideWorkspace(realPath: string, extraAuthorizedRoot?: string): Promise<boolean> {
    const roots = await this.getCanonicalRoots()
    if (roots.some((root) => isPathWithinRoot(realPath, root))) {
      return false
    }
    const trimmedExtra = extraAuthorizedRoot?.trim()
    if (trimmedExtra === undefined || trimmedExtra.length === 0) {
      return true
    }
    const resolvedExtra = await resolveRealPathThroughAncestors(path.resolve(trimmedExtra))
    return !isPathWithinRoot(realPath, resolvedExtra)
  }

  /**
   * Resolve `inputPath` and hard-throw `ToolErrorCode.GUARD_DENIED` if it matches
   * `deniedPaths` (or lies outside workspace when approval fallback is disabled).
   */
  async assertAllowedPath(
    inputPath: string,
    baseCwd?: string,
    extraAuthorizedRoot?: string,
  ): Promise<ResolvedPathCheck> {
    const check = await this.inspectPath(inputPath, baseCwd, extraAuthorizedRoot)
    if (check.matchedDeniedPattern !== undefined) {
      throw createHarnessError(
        ToolErrorCode.GUARD_DENIED,
        `Access to sensitive path "${inputPath}" is permanently denied (matched "${check.matchedDeniedPattern}")`,
        HTTP_STATUS_FORBIDDEN,
        { realPath: check.realPath, pattern: check.matchedDeniedPattern },
      )
    }
    if (check.isOutsideWorkspace && !this.isOutsideApprovalAllowed) {
      throw createHarnessError(
        ToolErrorCode.GUARD_DENIED,
        `Path "${inputPath}" is outside configured workspace roots and outside access is disabled`,
        HTTP_STATUS_FORBIDDEN,
        { realPath: check.realPath },
      )
    }
    return check
  }
}
