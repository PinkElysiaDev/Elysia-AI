import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import {
  type SandboxBinaryProbeFn,
  type SandboxBinaryProbeResult,
  SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxProbeResult,
  type SandboxSpawnFn,
  type SandboxSpawnOptions,
} from './types.ts'

/** Default sensitive host paths blocked inside every sandbox tier. */
export const DEFAULT_SANDBOX_DENIED_PATHS: readonly string[] = Object.freeze([
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/.kube',
  '~/.docker',
  '~/.npmrc',
  '~/.netrc',
  '~/.git-credentials',
  'data/secrets.json',
  'data/webui-auth.json',
  '.env',
  '.env.local',
  '.env.production',
  '.git/config',
])

/**
 * Strict OS environment variable allowlist preserved inside sandboxed processes.
 *
 * Host credentials (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AWS_SECRET_ACCESS_KEY`,
 * `DATABASE_URL`, `ELYSIA_*`, etc.) are stripped by default.
 */
export const DEFAULT_SANDBOX_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'TZ',
  'NODE_ENV',
  'NO_COLOR',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMDRIVE',
])

/** Default per-stream UTF-8 byte ceiling for captured sandbox stdout and stderr (1 MiB). */
export const DEFAULT_SANDBOX_MAX_OUTPUT_BYTES = 1_048_576

/** Default graceful termination wait window before escalating to `SIGKILL` (3 seconds). */
export const DEFAULT_SANDBOX_KILL_GRACE_MS = 3_000

const FORCE_KILL_SETTLE_MS = 1_000
const DEFAULT_PROBE_TIMEOUT_MS = 3_000
const MIN_POSITIVE_INT = 1
const WINDOWS_DRIVE_PREFIX_LENGTH = 2
const FALLBACK_NON_ZERO_EXIT_CODE = 1

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_INTERNAL_ERROR = 500
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

const NUL_CHAR = '\0'
const CARRIAGE_RETURN_CHAR = '\r'
const NEWLINE_CHAR = '\n'
const COLON_CHAR = ':'
const PARENT_SEGMENT = '..'
const TILDE_CHAR = '~'
const TILDE_POSIX_PREFIX = '~/'
const TILDE_WIN32_PREFIX = '~\\'
const FALLBACK_POSIX_HOME_DIR = '/home/user'
const FALLBACK_WINDOWS_HOME_DIR = 'C:\\Users\\default'
const WINDOWS_PLATFORM: NodeJS.Platform = 'win32'
const TASKKILL_BINARY = 'taskkill'
const TASKKILL_PID_FLAG = '/PID'
const TASKKILL_TREE_FLAG = '/T'
const TASKKILL_FORCE_FLAG = '/F'
const CLEAN_EXIT_CODE = 0
const ABORT_EVENT_NAME = 'abort' as const
const SIGTERM_SIGNAL: NodeJS.Signals = 'SIGTERM'
const SIGKILL_SIGNAL: NodeJS.Signals = 'SIGKILL'

const WINDOWS_UNC_OR_DEVICE_PREFIX_PATTERN = /^(?:\\\\|\/\/)/
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/

const FORBIDDEN_SANDBOX_ENV_KEYS = new Set<string>([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PROMPT_COMMAND',
])

const VALID_SANDBOX_MODES = new Set<string>([
  SandboxMode.OFF,
  SandboxMode.READ_ONLY,
  SandboxMode.WORKSPACE_WRITE,
])

const SANDBOX_ERROR_HTTP_STATUS: Readonly<Record<SandboxErrorCode, number>> = {
  [SandboxErrorCode.UNAVAILABLE]: HTTP_STATUS_SERVICE_UNAVAILABLE,
  [SandboxErrorCode.PATH_VIOLATION]: HTTP_STATUS_FORBIDDEN,
  [SandboxErrorCode.POLICY_VIOLATION]: HTTP_STATUS_FORBIDDEN,
  [SandboxErrorCode.INVALID_CONFIG]: HTTP_STATUS_BAD_REQUEST,
  [SandboxErrorCode.EXECUTION_FAILED]: HTTP_STATUS_INTERNAL_ERROR,
  [SandboxErrorCode.APPROVAL_DENIED]: HTTP_STATUS_FORBIDDEN,
  [SandboxErrorCode.APPROVAL_TIMEOUT]: HTTP_STATUS_GATEWAY_TIMEOUT,
}

/** Default Node.js filesystem adapter backed by `node:fs/promises`. */
export const DEFAULT_SANDBOX_FS_ADAPTER: SandboxFsAdapter = Object.freeze({
  realpath: (targetPath: string) => fs.realpath(targetPath),
})

/**
 * Validated canonical paths produced by {@link resolveValidatedSandboxPaths}.
 */
export interface ValidatedSandboxPaths {
  /** Canonical `realpath`-verified workspace root directory. */
  readonly resolvedWorkspaceRoot: string
  /** Canonical `realpath`-verified working directory guaranteed inside `resolvedWorkspaceRoot`. */
  readonly resolvedCwd: string
  /** Deduplicated absolute denied paths (both logical and `realpath`-resolved). */
  readonly resolvedDeniedPaths: readonly string[]
}

/**
 * Construct a structured {@link ElysiaError} in the `tool` domain for sandbox failures.
 *
 * @param code - Canonical {@link SandboxErrorCode}.
 * @param message - Diagnostic error message.
 * @param options - Optional HTTP status override, retryability, structured details, and cause.
 * @returns Configured {@link ElysiaError}.
 */
export function createSandboxError(
  code: SandboxErrorCode,
  message: string,
  options?: {
    readonly httpStatus?: number
    readonly isRetryable?: boolean
    readonly details?: Readonly<Record<string, unknown>>
    readonly cause?: unknown
  },
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.TOOL,
    message,
    httpStatus: options?.httpStatus ?? SANDBOX_ERROR_HTTP_STATUS[code],
    retryable: options?.isRetryable ?? false,
    details: options?.details,
    cause: options?.cause,
  })
}

/**
 * Assert that a host {@link SandboxProbeResult} reports availability, throwing Fail-Closed
 * `TOOL_SANDBOX_UNAVAILABLE` otherwise so callers never silently degrade to bare execution.
 *
 * @param probeResult - Capability probe outcome returned by a sandbox backend.
 * @param mode - Sandbox isolation tier requested by the caller.
 * @throws {ElysiaError} With `TOOL_SANDBOX_UNAVAILABLE` when `probeResult.isAvailable` is `false`.
 */
export function assertSandboxProbeAvailable(
  probeResult: SandboxProbeResult,
  mode: SandboxMode,
): void {
  if (probeResult.isAvailable) return
  const reason =
    probeResult.reason ??
    `Sandbox backend "${probeResult.backendId}" is unavailable for mode "${mode}" on "${probeResult.platform}"`
  throw createSandboxError(SandboxErrorCode.UNAVAILABLE, reason, {
    details: {
      backendId: probeResult.backendId,
      mode,
      platform: probeResult.platform,
      limitations: probeResult.limitations,
    },
  })
}

/**
 * Return the platform-specific `node:path` module (`win32` vs `posix`).
 *
 * @param platform - Target OS platform.
 * @returns `path.win32` for Windows or `path.posix` for POSIX platforms.
 */
export function getSandboxPathModule(platform: NodeJS.Platform): typeof path.posix {
  return platform === WINDOWS_PLATFORM ? path.win32 : path.posix
}

/**
 * Detect whether a Windows path uses a UNC network share (`\\server\share`, `//server/share`)
 * or extended device namespace prefix (`\\.\`, `\\?\`).
 *
 * @param rawPath - Candidate path string.
 * @returns `true` when the path starts with a Windows UNC or device prefix.
 */
export function hasWindowsUncOrDevicePrefix(rawPath: string): boolean {
  return WINDOWS_UNC_OR_DEVICE_PREFIX_PATTERN.test(rawPath)
}

/**
 * Detect whether a Windows path references an NTFS Alternate Data Stream (`file:stream`).
 *
 * @param rawPath - Candidate path string.
 * @returns `true` when a colon appears outside the leading drive letter (`X:`).
 */
export function hasWindowsAlternateDataStream(rawPath: string): boolean {
  const withoutDrive = WINDOWS_DRIVE_PREFIX_PATTERN.test(rawPath)
    ? rawPath.slice(WINDOWS_DRIVE_PREFIX_LENGTH)
    : rawPath
  return withoutDrive.includes(COLON_CHAR)
}

const WINDOWS_TRAILING_DOT_OR_SPACE_PATTERN = /[. ]+$/
const CURRENT_SEGMENT = '.'

/**
 * Normalize a single Windows path segment by stripping NTFS Alternate Data Stream suffixes
 * (`:stream` / `::$DATA`) and Win32-ignored trailing ASCII dots and spaces (preserving `.` / `..`).
 *
 * @param segment - Single path component between separators.
 * @returns Canonical lowercase-ready Windows path segment.
 */
export function normalizeWindowsPathSegment(segment: string): string {
  if (segment === '' || segment === CURRENT_SEGMENT || segment === PARENT_SEGMENT) {
    return segment
  }
  const colonIdx = segment.indexOf(COLON_CHAR)
  const withoutAds = colonIdx > 0 ? segment.slice(0, colonIdx) : segment
  return withoutAds.replace(WINDOWS_TRAILING_DOT_OR_SPACE_PATTERN, '')
}

/**
 * Canonicalize a Windows path for security containment comparisons (`R4-N10`).
 *
 * Strips Win32-ignored trailing dots/spaces and ADS suffixes from EVERY path segment (not just
 * the leaf), resolves relative segments, and lowercases for case-insensitive comparison.
 *
 * @param targetPath - Raw or normalized Windows path.
 * @returns Canonicalized lowercase Windows path string.
 */
export function normalizeWindowsComparablePath(targetPath: string): string {
  const normalized = path.win32.normalize(targetPath)
  const parsed = path.win32.parse(normalized)
  const remainder = normalized.slice(parsed.root.length)
  if (remainder.length === 0) {
    return parsed.root.toLowerCase()
  }
  const cleanedSegments = remainder
    .split(path.win32.sep)
    .map((segment) => normalizeWindowsPathSegment(segment))
    .filter((segment) => segment.length > 0)
  const rebuilt =
    cleanedSegments.length > 0 ? path.win32.join(parsed.root, ...cleanedSegments) : parsed.root
  return path.win32.normalize(rebuilt).toLowerCase()
}

function normalizePathForCompare(targetPath: string, platform: NodeJS.Platform): string {
  if (platform === WINDOWS_PLATFORM) {
    return normalizeWindowsComparablePath(targetPath)
  }
  return getSandboxPathModule(platform).normalize(targetPath)
}

/**
 * Determine whether `candidatePath` is identical to or strictly contained within `rootPath`.
 *
 * @param candidatePath - Normalized or canonical target path.
 * @param rootPath - Normalized or canonical root boundary directory.
 * @param platform - Target OS platform governing case sensitivity and drive semantics.
 * @returns `true` when `candidatePath` stays inside `rootPath`.
 */
export function isPathWithinRoot(
  candidatePath: string,
  rootPath: string,
  platform: NodeJS.Platform,
): boolean {
  const pathMod = getSandboxPathModule(platform)
  const normCandidate = normalizePathForCompare(candidatePath, platform)
  const normRoot = normalizePathForCompare(rootPath, platform)
  const relative = pathMod.relative(normRoot, normCandidate)
  if (relative === '') return true
  return (
    relative !== PARENT_SEGMENT &&
    !relative.startsWith(`${PARENT_SEGMENT}${pathMod.sep}`) &&
    !pathMod.isAbsolute(relative)
  )
}

/**
 * Validate structural integrity of a {@link SandboxExecRequest} before spawning any process.
 *
 * @param request - Sandbox execution request to validate.
 * @throws {ElysiaError} With `TOOL_SANDBOX_INVALID_CONFIG` if any field is malformed.
 */
export function validateSandboxExecRequest(request: SandboxExecRequest): void {
  if (!VALID_SANDBOX_MODES.has(request.mode)) {
    throw createSandboxError(
      SandboxErrorCode.INVALID_CONFIG,
      `Unsupported sandbox mode "${String(request.mode)}"`,
      { details: { mode: request.mode } },
    )
  }
  const hasInvalidCommand =
    request.command.trim().length === 0 ||
    request.command.includes(NUL_CHAR) ||
    request.command.includes(CARRIAGE_RETURN_CHAR) ||
    request.command.includes(NEWLINE_CHAR)
  if (hasInvalidCommand) {
    throw createSandboxError(
      SandboxErrorCode.INVALID_CONFIG,
      'Sandbox command must be a non-empty string without NUL or newline characters',
    )
  }
  if (request.cwd.trim().length === 0 || request.cwd.includes(NUL_CHAR)) {
    throw createSandboxError(
      SandboxErrorCode.INVALID_CONFIG,
      'Sandbox cwd must be a non-empty path without NUL characters',
    )
  }
  for (const arg of request.args) {
    if (arg.includes(NUL_CHAR)) {
      throw createSandboxError(
        SandboxErrorCode.INVALID_CONFIG,
        'Sandbox arguments must not contain NUL bytes',
      )
    }
  }
  if (
    request.maxOutputBytes !== undefined &&
    (!Number.isFinite(request.maxOutputBytes) || request.maxOutputBytes < MIN_POSITIVE_INT)
  ) {
    throw createSandboxError(
      SandboxErrorCode.INVALID_CONFIG,
      'Sandbox maxOutputBytes must be a positive finite integer',
      { details: { maxOutputBytes: request.maxOutputBytes } },
    )
  }
}

/**
 * Filter a candidate environment dictionary through a strict allowlist while stripping
 * host secrets and dangerous dynamic-linker or shell-hook injection variables.
 *
 * @param sourceEnv - Candidate environment variables (typically `request.env ?? process.env`).
 * @param allowlist - Allowed variable names matched case-insensitively.
 * @returns Sanitized `NodeJS.ProcessEnv` sorted by key name.
 */
export function buildSanitizedSandboxEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  allowlist: readonly string[] = DEFAULT_SANDBOX_ENV_ALLOWLIST,
): NodeJS.ProcessEnv {
  const allowedUpperKeys = new Set<string>(allowlist.map((key) => key.toUpperCase()))
  const sanitized: NodeJS.ProcessEnv = {}
  const sortedKeys = Object.keys(sourceEnv).sort()

  for (const key of sortedKeys) {
    const value = sourceEnv[key]
    if (value === undefined) continue
    const upperKey = key.toUpperCase()
    if (FORBIDDEN_SANDBOX_ENV_KEYS.has(upperKey) || !allowedUpperKeys.has(upperKey)) {
      continue
    }
    if (key.includes(NUL_CHAR) || value.includes(NUL_CHAR)) {
      throw createSandboxError(
        SandboxErrorCode.INVALID_CONFIG,
        `Sandbox environment variable "${key}" contains forbidden NUL bytes`,
        { details: { key } },
      )
    }
    sanitized[key] = value
  }
  return sanitized
}

function assertSafeRawPath(rawPath: string, label: string, platform: NodeJS.Platform): void {
  if (rawPath.trim().length === 0 || rawPath.includes(NUL_CHAR)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Sandbox ${label} must be a non-empty path without NUL bytes`,
      { details: { label } },
    )
  }
  if (
    platform === WINDOWS_PLATFORM &&
    (hasWindowsUncOrDevicePrefix(rawPath) || hasWindowsAlternateDataStream(rawPath))
  ) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Sandbox ${label} "${rawPath}" uses a forbidden Windows UNC/device prefix or alternate data stream`,
      { details: { label, rawPath } },
    )
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Resolve a target path through the deepest existing ancestor via `realpath` so symlinks
 * and NTFS junctions cannot be bypassed even when targeting a not-yet-created file.
 *
 * @param candidatePath - Normalized absolute path to resolve.
 * @param fsAdapter - Filesystem adapter supplying `realpath`.
 * @param platform - Target OS platform.
 * @returns Canonical path with all existing symlink/junction prefixes expanded.
 */
export async function resolvePathThroughDeepestAncestor(
  candidatePath: string,
  fsAdapter: SandboxFsAdapter,
  platform: NodeJS.Platform,
): Promise<string> {
  const pathMod = getSandboxPathModule(platform)
  const trailingSegments: string[] = []
  let currentPath = pathMod.normalize(candidatePath)

  while (true) {
    try {
      const canonicalAncestor = await fsAdapter.realpath(currentPath)
      return trailingSegments.length === 0
        ? canonicalAncestor
        : pathMod.join(canonicalAncestor, ...trailingSegments.reverse())
    } catch (error: unknown) {
      const parentPath = pathMod.dirname(currentPath)
      if (!isMissingPathError(error) || parentPath === currentPath) {
        throw createSandboxError(
          SandboxErrorCode.PATH_VIOLATION,
          `Unable to resolve canonical sandbox path "${candidatePath}"`,
          { details: { candidatePath }, cause: error },
        )
      }
      trailingSegments.push(pathMod.basename(currentPath))
      currentPath = parentPath
    }
  }
}

function resolveSandboxHomeDir(platform: NodeJS.Platform): string {
  const pathMod = getSandboxPathModule(platform)
  if (platform === process.platform) {
    const hostHome = os.homedir()
    if (hostHome.length > 0 && pathMod.isAbsolute(hostHome)) {
      return hostHome
    }
  }
  if (platform === WINDOWS_PLATFORM) {
    const envProfile = process.env.USERPROFILE?.trim()
    return envProfile && path.win32.isAbsolute(envProfile) ? envProfile : FALLBACK_WINDOWS_HOME_DIR
  }
  const envHome = process.env.HOME?.trim()
  return envHome && path.posix.isAbsolute(envHome) ? envHome : FALLBACK_POSIX_HOME_DIR
}

function expandDeniedHomePath(trimmed: string, platform: NodeJS.Platform): string {
  if (trimmed === TILDE_CHAR) {
    return resolveSandboxHomeDir(platform)
  }
  if (trimmed.startsWith(TILDE_POSIX_PREFIX) || trimmed.startsWith(TILDE_WIN32_PREFIX)) {
    const pathMod = getSandboxPathModule(platform)
    const relativePart = trimmed.slice(TILDE_POSIX_PREFIX.length)
    return pathMod.join(resolveSandboxHomeDir(platform), relativePart)
  }
  return trimmed
}

function isFilesystemRootPath(targetPath: string, platform: NodeJS.Platform): boolean {
  const pathMod = getSandboxPathModule(platform)
  const normalized = pathMod.normalize(targetPath)
  const parsedRoot = pathMod.parse(normalized).root
  if (parsedRoot.length === 0) return false
  return normalized === pathMod.normalize(parsedRoot)
}

function assertWorkspaceRootNotFilesystemRoot(
  rawWorkspaceRoot: string,
  candidatePath: string,
  platform: NodeJS.Platform,
): void {
  if (!isFilesystemRootPath(candidatePath, platform)) return
  throw createSandboxError(
    SandboxErrorCode.PATH_VIOLATION,
    `Sandbox workspaceRoot must not be filesystem root "${candidatePath}"`,
    { details: { workspaceRoot: rawWorkspaceRoot, resolvedWorkspaceRoot: candidatePath } },
  )
}

async function resolveDeniedPathList(
  deniedPaths: readonly string[],
  resolvedWorkspaceRoot: string,
  fsAdapter: SandboxFsAdapter,
  platform: NodeJS.Platform,
): Promise<readonly string[]> {
  const pathMod = getSandboxPathModule(platform)
  const resolvedSet = new Set<string>()

  for (const rawDenied of deniedPaths) {
    const trimmed = rawDenied.trim()
    if (trimmed.length === 0) continue
    const expanded = expandDeniedHomePath(trimmed, platform)
    assertSafeRawPath(expanded, 'deniedPath', platform)
    const logical = pathMod.isAbsolute(expanded)
      ? pathMod.normalize(expanded)
      : pathMod.resolve(resolvedWorkspaceRoot, expanded)
    resolvedSet.add(logical)
    try {
      const canonical = await resolvePathThroughDeepestAncestor(logical, fsAdapter, platform)
      resolvedSet.add(canonical)
    } catch {
      // Retain logical denied path even when its parent directory does not exist on the host.
    }
  }
  return Object.freeze([...resolvedSet])
}

/**
 * Determine whether `candidatePath` equals or lies inside any configured denied host path.
 *
 * @param candidatePath - Canonical path to inspect.
 * @param resolvedDeniedPaths - Canonical and logical denied path list.
 * @param platform - Target OS platform.
 * @returns `true` when `candidatePath` matches a denied path.
 */
export function isPathInsideDeniedPaths(
  candidatePath: string,
  resolvedDeniedPaths: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  return resolvedDeniedPaths.some((deniedPath) =>
    isPathWithinRoot(candidatePath, deniedPath, platform),
  )
}

async function resolveCanonicalPathOrThrow(
  targetPath: string,
  label: string,
  fsAdapter: SandboxFsAdapter,
): Promise<string> {
  try {
    return await fsAdapter.realpath(targetPath)
  } catch (error: unknown) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Sandbox ${label} "${targetPath}" could not be resolved`,
      { details: { label, targetPath }, cause: error },
    )
  }
}

/**
 * Resolve and enforce canonical `realpath` containment for `workspaceRoot`, `cwd`, and `deniedPaths`.
 *
 * Blocks relative path traversal (`..`), cross-drive escapes, symbolic link escapes,
 * NTFS junction escapes, and working directories nested under denied secret paths.
 *
 * @param params - Workspace root, requested cwd, denied paths, filesystem adapter, and platform.
 * @returns Canonicalized {@link ValidatedSandboxPaths}.
 * @throws {ElysiaError} With `TOOL_SANDBOX_PATH_VIOLATION` on any containment breach.
 */
export async function resolveValidatedSandboxPaths(params: {
  readonly workspaceRoot: string
  readonly cwd: string
  readonly deniedPaths: readonly string[]
  readonly fsAdapter: SandboxFsAdapter
  readonly platform: NodeJS.Platform
}): Promise<ValidatedSandboxPaths> {
  const { workspaceRoot, cwd, deniedPaths, fsAdapter, platform } = params
  assertSafeRawPath(workspaceRoot, 'workspaceRoot', platform)
  assertSafeRawPath(cwd, 'cwd', platform)
  assertWorkspaceRootNotFilesystemRoot(workspaceRoot, workspaceRoot.trim(), platform)

  const resolvedWorkspaceRoot = await resolveCanonicalPathOrThrow(
    workspaceRoot,
    'workspaceRoot',
    fsAdapter,
  )
  assertWorkspaceRootNotFilesystemRoot(workspaceRoot, resolvedWorkspaceRoot, platform)
  const effectivePathPlatform: NodeJS.Platform =
    platform === WINDOWS_PLATFORM &&
    process.platform !== WINDOWS_PLATFORM &&
    resolvedWorkspaceRoot.startsWith('/')
      ? process.platform
      : platform
  const effectivePathMod = getSandboxPathModule(effectivePathPlatform)
  const candidateCwd = effectivePathMod.isAbsolute(cwd)
    ? effectivePathMod.normalize(cwd)
    : effectivePathMod.resolve(resolvedWorkspaceRoot, cwd)
  const resolvedCwd = await resolveCanonicalPathOrThrow(candidateCwd, 'cwd', fsAdapter)

  if (!isPathWithinRoot(resolvedCwd, resolvedWorkspaceRoot, effectivePathPlatform)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Sandbox cwd "${cwd}" resolves outside authorized workspaceRoot "${resolvedWorkspaceRoot}"`,
      { details: { cwd, resolvedCwd, resolvedWorkspaceRoot } },
    )
  }

  const resolvedDeniedPaths = await resolveDeniedPathList(
    deniedPaths,
    resolvedWorkspaceRoot,
    fsAdapter,
    effectivePathPlatform,
  )
  if (isPathInsideDeniedPaths(resolvedCwd, resolvedDeniedPaths, effectivePathPlatform)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Sandbox cwd "${cwd}" targets a denied host path`,
      { details: { cwd, resolvedCwd } },
    )
  }

  return Object.freeze({ resolvedWorkspaceRoot, resolvedCwd, resolvedDeniedPaths })
}

/**
 * Default {@link SandboxSpawnFn} strictly enforcing `shell: false` and `windowsHide: true`.
 *
 * @param command - Executable binary name or absolute path.
 * @param args - Positional arguments passed directly without shell interpolation.
 * @param options - Strict spawn options with `shell: false`.
 * @returns Spawned {@link ChildProcess}.
 */
/** Injectable Windows `taskkill` spawn factory for deterministic process-tree cleanup tests. */
export type SandboxTaskkillSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: 'ignore'
    readonly shell: false
    readonly windowsHide: true
  },
) => ChildProcess

/** Injectable process-group killer (`process.kill(-pgid, signal)`) for POSIX tree cleanup tests. */
export type SandboxProcessGroupKillFn = (pid: number, signal: NodeJS.Signals) => void

/** Optional platform and process-tree cleanup hooks for {@link SandboxProcessTracker}. */
export interface SandboxProcessTrackerOptions {
  readonly platform?: NodeJS.Platform
  readonly taskkillSpawnFn?: SandboxTaskkillSpawnFn
  readonly processGroupKillFn?: SandboxProcessGroupKillFn
}

function defaultTaskkillSpawn(
  command: string,
  args: readonly string[],
  options: Parameters<SandboxTaskkillSpawnFn>[2],
): ChildProcess {
  return spawn(command, [...args], {
    stdio: options.stdio,
    shell: options.shell,
    windowsHide: options.windowsHide,
  })
}

function defaultProcessGroupKill(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal)
}

export function defaultSandboxSpawn(
  command: string,
  args: readonly string[],
  options: SandboxSpawnOptions,
): ChildProcess {
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
    shell: false,
    windowsHide: true,
    detached: options.detached ?? process.platform !== WINDOWS_PLATFORM,
  })
}

function signalDirectChildSafely(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill(signal)
  } catch {
    // Process already terminated concurrently.
  }
}

function killWindowsProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  taskkillSpawnFn: SandboxTaskkillSpawnFn,
): void {
  const pid = child.pid
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    signalDirectChildSafely(child, signal)
    return
  }
  try {
    const killer = taskkillSpawnFn(
      TASKKILL_BINARY,
      [TASKKILL_PID_FLAG, String(pid), TASKKILL_TREE_FLAG, TASKKILL_FORCE_FLAG],
      { stdio: 'ignore', shell: false, windowsHide: true },
    )
    killer.once('error', () => signalDirectChildSafely(child, signal))
    killer.once('exit', (code) => {
      if (code !== CLEAN_EXIT_CODE) signalDirectChildSafely(child, signal)
    })
    killer.unref?.()
  } catch {
    signalDirectChildSafely(child, signal)
  }
}

function signalProcessTreeSafely(
  child: ChildProcess,
  signal: NodeJS.Signals,
  isDetached: boolean,
  platform: NodeJS.Platform,
  taskkillSpawnFn: SandboxTaskkillSpawnFn,
  processGroupKillFn: SandboxProcessGroupKillFn,
): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (platform === WINDOWS_PLATFORM) {
    killWindowsProcessTree(child, signal, taskkillSpawnFn)
    return
  }
  const pid = child.pid
  if (isDetached && pid !== undefined && Number.isInteger(pid) && pid > 0) {
    try {
      processGroupKillFn(-pid, signal)
      return
    } catch {
      // Process group already exited or inaccessible; fall back to direct child signal.
    }
  }
  signalDirectChildSafely(child, signal)
}

function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true)
  }
  return new Promise<boolean>((resolve) => {
    const finish = (hasExited: boolean): void => {
      clearTimeout(timer)
      child.off('exit', onExit)
      child.off('close', onExit)
      resolve(hasExited)
    }
    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    child.once('exit', onExit)
    child.once('close', onExit)
  })
}

/**
 * Default {@link SandboxBinaryProbeFn} verifying a sandbox binary via `shell: false`.
 *
 * @param binary - Executable name or absolute path to probe.
 * @param args - Lightweight non-mutating probe arguments (e.g. `['--version']`).
 * @param spawnFn - Optional injectable spawn factory.
 * @returns Structured {@link SandboxBinaryProbeResult}.
 */
export async function probeSandboxBinary(
  binary: string,
  args: readonly string[],
  spawnFn: SandboxSpawnFn = defaultSandboxSpawn,
): Promise<SandboxBinaryProbeResult> {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('probe timeout')),
    DEFAULT_PROBE_TIMEOUT_MS,
  )
  timer.unref?.()
  const tracker = new SandboxProcessTracker(spawnFn)

  try {
    const outcome = await tracker.runProcess({
      command: binary,
      args,
      cwd: process.cwd(),
      env: buildSanitizedSandboxEnv(process.env),
      signal: controller.signal,
      maxOutputBytes: DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
    })
    if (outcome.exitCode !== 0) {
      return {
        isFound: false,
        binaryPath: binary,
        reason: `Sandbox binary "${binary}" exited with code ${String(outcome.exitCode)}`,
      }
    }
    return { isFound: true, binaryPath: binary, versionOutput: outcome.stdout.trim() }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      isFound: false,
      binaryPath: binary,
      reason: `Sandbox binary "${binary}" is unavailable: ${message}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

interface BoundedStreamCollector {
  readonly append: (chunk: Buffer | string) => void
  readonly getText: () => string
  readonly hasTruncated: () => boolean
}

function createBoundedStreamCollector(maxBytes: number): BoundedStreamCollector {
  const chunks: Buffer[] = []
  let bufferedBytes = 0
  let isTruncated = false

  return {
    append(chunk: Buffer | string): void {
      if (isTruncated) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      const remaining = maxBytes - bufferedBytes
      if (buffer.byteLength <= remaining) {
        chunks.push(buffer)
        bufferedBytes += buffer.byteLength
        return
      }
      if (remaining > 0) {
        chunks.push(buffer.subarray(0, remaining))
        bufferedBytes += remaining
      }
      isTruncated = true
    },
    getText: () => Buffer.concat(chunks).toString('utf8'),
    hasTruncated: () => isTruncated,
  }
}

function createChildExecutionError(command: string, error: Error): ElysiaError {
  return createSandboxError(
    SandboxErrorCode.EXECUTION_FAILED,
    `Failed to execute sandbox command "${command}": ${error.message}`,
    { details: { command }, cause: error },
  )
}

function buildSandboxExecResult(
  code: number | null,
  signalCode: NodeJS.Signals | null,
  stdoutCollector: BoundedStreamCollector,
  stderrCollector: BoundedStreamCollector,
): SandboxExecResult {
  return Object.freeze({
    exitCode: code ?? FALLBACK_NON_ZERO_EXIT_CODE,
    stdout: stdoutCollector.getText(),
    stderr: stderrCollector.getText(),
    signalCode: signalCode ?? null,
    isOutputTruncated: stdoutCollector.hasTruncated() || stderrCollector.hasTruncated(),
  })
}

/**
 * Tracks active sandboxed child processes so abort signals and service teardown terminate
 * them cleanly (`SIGTERM` followed by `SIGKILL` escalation) with zero orphan processes.
 */
export class SandboxProcessTracker {
  readonly #spawnFn: SandboxSpawnFn
  readonly #platform: NodeJS.Platform
  readonly #taskkillSpawnFn: SandboxTaskkillSpawnFn
  readonly #processGroupKillFn: SandboxProcessGroupKillFn
  readonly #activeChildren = new Map<ChildProcess, boolean>()

  /**
   * Construct a {@link SandboxProcessTracker}.
   *
   * @param spawnFn - Child process spawn factory (defaults to {@link defaultSandboxSpawn}).
   * @param options - Optional OS platform and process-tree termination overrides.
   */
  constructor(
    spawnFn: SandboxSpawnFn = defaultSandboxSpawn,
    options: SandboxProcessTrackerOptions = {},
  ) {
    this.#spawnFn = spawnFn
    this.#platform = options.platform ?? process.platform
    this.#taskkillSpawnFn = options.taskkillSpawnFn ?? defaultTaskkillSpawn
    this.#processGroupKillFn = options.processGroupKillFn ?? defaultProcessGroupKill
  }

  /**
   * Spawn and await a single child process with `shell: false`, bounded stdio capture,
   * and unswallowable `AbortSignal` process-tree termination.
   *
   * @param params - Executable, argument vector, cwd, sanitized env, signal, and output cap.
   * @returns Captured {@link SandboxExecResult}.
   */
  runProcess(params: {
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly signal: AbortSignal
    readonly maxOutputBytes: number
  }): Promise<SandboxExecResult> {
    params.signal.throwIfAborted()
    const isDetached = this.#platform !== WINDOWS_PLATFORM
    const child = this.#spawnFn(params.command, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      detached: isDetached,
    })
    this.#activeChildren.set(child, isDetached)
    return this.#awaitChildCompletion(child, params.command, params.signal, params.maxOutputBytes)
  }

  /**
   * Gracefully terminate all active child process trees (`SIGTERM` on POSIX process group,
   * `taskkill /PID /T /F` on Windows), escalating survivors to `SIGKILL` after `graceMs`.
   *
   * @param graceMs - Graceful exit wait window in milliseconds (default `3000`).
   */
  async killAllActiveProcesses(graceMs: number = DEFAULT_SANDBOX_KILL_GRACE_MS): Promise<void> {
    const children = [...this.#activeChildren.entries()]
    await Promise.all(
      children.map(async ([child, isDetached]) => {
        this.#signalChildTree(child, SIGTERM_SIGNAL, isDetached)
        const hasExited = await waitForProcessExit(child, graceMs)
        if (!hasExited) {
          this.#signalChildTree(child, SIGKILL_SIGNAL, isDetached)
          await waitForProcessExit(child, FORCE_KILL_SETTLE_MS)
        }
        this.#activeChildren.delete(child)
      }),
    )
  }

  #signalChildTree(child: ChildProcess, signal: NodeJS.Signals, isDetached: boolean): void {
    signalProcessTreeSafely(
      child,
      signal,
      isDetached,
      this.#platform,
      this.#taskkillSpawnFn,
      this.#processGroupKillFn,
    )
  }

  #scheduleAbortKill(child: ChildProcess): ReturnType<typeof setTimeout> {
    const isDetached = this.#activeChildren.get(child) ?? false
    this.#signalChildTree(child, SIGTERM_SIGNAL, isDetached)
    const timer = setTimeout(() => {
      this.#signalChildTree(child, SIGKILL_SIGNAL, isDetached)
    }, FORCE_KILL_SETTLE_MS)
    timer.unref?.()
    return timer
  }

  #awaitChildCompletion(
    child: ChildProcess,
    command: string,
    signal: AbortSignal,
    maxOutputBytes: number,
  ): Promise<SandboxExecResult> {
    const stdoutCollector = createBoundedStreamCollector(maxOutputBytes)
    const stderrCollector = createBoundedStreamCollector(maxOutputBytes)
    child.stdout?.on('data', (chunk: Buffer | string) => stdoutCollector.append(chunk))
    child.stderr?.on('data', (chunk: Buffer | string) => stderrCollector.append(chunk))

    return new Promise<SandboxExecResult>((resolve, reject) => {
      let isSettled = false
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined
      const releaseChildTracking = (): void => {
        this.#activeChildren.delete(child)
        if (forceKillTimer !== undefined) {
          clearTimeout(forceKillTimer)
          forceKillTimer = undefined
        }
      }
      const onAbort = (): void => {
        if (isSettled) return
        isSettled = true
        forceKillTimer = this.#scheduleAbortKill(child)
        reject(signal.reason)
      }
      signal.addEventListener(ABORT_EVENT_NAME, onAbort, { once: true })
      child.once('exit', releaseChildTracking)

      child.once('error', (error: Error) => {
        releaseChildTracking()
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        if (isSettled) return
        isSettled = true
        reject(createChildExecutionError(command, error))
      })
      child.once('close', (code, signalCode) => {
        releaseChildTracking()
        signal.removeEventListener(ABORT_EVENT_NAME, onAbort)
        if (isSettled) return
        isSettled = true
        resolve(buildSandboxExecResult(code, signalCode, stdoutCollector, stderrCollector))
      })
    })
  }
}

/**
 * Create a default binary probe callback bound to an injectable spawn function.
 *
 * @param spawnFn - Spawn implementation used to run probe commands.
 * @returns {@link SandboxBinaryProbeFn} reusing `spawnFn`.
 */
export function createBinaryProbeFromSpawn(spawnFn?: SandboxSpawnFn): SandboxBinaryProbeFn {
  return (binary: string, args: readonly string[]) => probeSandboxBinary(binary, args, spawnFn)
}
