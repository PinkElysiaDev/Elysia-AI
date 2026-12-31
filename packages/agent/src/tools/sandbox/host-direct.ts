import {
  buildSanitizedSandboxEnv,
  createSandboxError,
  DEFAULT_SANDBOX_DENIED_PATHS,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  DEFAULT_SANDBOX_FS_ADAPTER,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  defaultSandboxSpawn,
  getSandboxPathModule,
  isPathInsideDeniedPaths,
  resolvePathThroughDeepestAncestor,
  SandboxProcessTracker,
  validateSandboxExecRequest,
} from './shared.ts'
import {
  type SandboxBackend,
  SandboxBackendId,
  SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxProbeResult,
  type SandboxSpawnFn,
} from './types.ts'

const HOST_DIRECT_SUPPORTED_MODES: readonly SandboxMode[] = Object.freeze([SandboxMode.OFF])
const HOST_DIRECT_LIMITATIONS: readonly string[] = Object.freeze([
  'OS kernel sandbox isolation is disabled (mode=off); host-direct executes with shell=false, windowsHide=true, env allowlist, and deniedPaths checks only',
])
const PATH_LIKE_FLAG_SEPARATOR = '='
const FLAG_PREFIX = '-'
const HOME_PREFIX_POSIX = '~/'
const HOME_PREFIX_WIN32 = '~\\'
const HOME_PREFIX_LENGTH = 2

/**
 * Construction options accepted by {@link HostDirectSandboxBackend}.
 */
export interface HostDirectSandboxOptions {
  /** Target OS platform label (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Default workspace root directory used to resolve relative `deniedPaths`. */
  readonly workspaceRoot?: string
  /** Relative or absolute host paths rejected for cwd and path-like arguments. */
  readonly deniedPaths?: readonly string[]
  /** Allowlist of host environment variables forwarded to child processes. */
  readonly envAllowlist?: readonly string[]
  /** Injectable child process spawn factory enforcing `shell: false`. */
  readonly spawnFn?: SandboxSpawnFn
  /** Injectable filesystem adapter for deterministic `realpath` resolution. */
  readonly fsAdapter?: SandboxFsAdapter
}

function extractCandidatePathArg(rawArg: string): string | null {
  const equalsIndex = rawArg.indexOf(PATH_LIKE_FLAG_SEPARATOR)
  const candidate =
    equalsIndex > 0 && rawArg.startsWith(FLAG_PREFIX) ? rawArg.slice(equalsIndex + 1) : rawArg
  if (candidate.length === 0 || candidate.startsWith(FLAG_PREFIX)) {
    return null
  }
  return candidate
}

function expandHomePrefix(
  rawPath: string,
  workspaceRoot: string,
  pathMod: ReturnType<typeof getSandboxPathModule>,
): string {
  if (!rawPath.startsWith(HOME_PREFIX_POSIX) && !rawPath.startsWith(HOME_PREFIX_WIN32)) {
    return rawPath
  }
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? workspaceRoot
  return pathMod.join(homeDir, rawPath.slice(HOME_PREFIX_LENGTH))
}

async function resolveDeniedPaths(
  deniedPaths: readonly string[],
  workspaceRoot: string,
  platform: NodeJS.Platform,
  fsAdapter: SandboxFsAdapter,
): Promise<readonly string[]> {
  const pathMod = getSandboxPathModule(platform)
  const resolved = new Set<string>()
  for (const rawDenied of deniedPaths) {
    const trimmed = rawDenied.trim()
    if (trimmed.length === 0) continue
    const expanded = expandHomePrefix(trimmed, workspaceRoot, pathMod)
    const absolute = pathMod.isAbsolute(expanded)
      ? expanded
      : pathMod.resolve(workspaceRoot, expanded)
    resolved.add(pathMod.normalize(absolute))
    try {
      resolved.add(await resolvePathThroughDeepestAncestor(absolute, fsAdapter, platform))
    } catch {
      // Keep logical path if ancestor resolution fails.
    }
  }
  return Object.freeze([...resolved])
}

/**
 * Controlled non-kernel host execution backend mounted when `sandbox.mode === 'off'`.
 *
 * Ensures human-approved escalations receive a live `ctx.sandbox` backend that enforces
 * `shell: false`, `windowsHide: true`, timeout/`AbortSignal` process-tree termination,
 * environment allowlist sanitization, and `deniedPaths` validation—while still failing
 * closed (`TOOL_SANDBOX_UNAVAILABLE`) for any isolated mode request.
 */
export class HostDirectSandboxBackend implements SandboxBackend {
  /** Stable backend identifier (`'off'`), matching pipeline fail-closed expectations for `mode=off`. */
  readonly id = SandboxBackendId.OFF

  private readonly platform: NodeJS.Platform
  private readonly workspaceRoot: string | undefined
  private readonly deniedPaths: readonly string[]
  private readonly envAllowlist: readonly string[]
  private readonly fsAdapter: SandboxFsAdapter
  private readonly tracker: SandboxProcessTracker

  /**
   * Construct a {@link HostDirectSandboxBackend}.
   *
   * @param options - Optional platform, workspace root, denied paths, env allowlist, and test seams.
   */
  constructor(options?: HostDirectSandboxOptions) {
    this.platform = options?.platform ?? process.platform
    this.workspaceRoot = options?.workspaceRoot
    this.deniedPaths = Object.freeze([...(options?.deniedPaths ?? DEFAULT_SANDBOX_DENIED_PATHS)])
    this.envAllowlist = Object.freeze([...(options?.envAllowlist ?? DEFAULT_SANDBOX_ENV_ALLOWLIST)])
    this.fsAdapter = options?.fsAdapter ?? DEFAULT_SANDBOX_FS_ADAPTER
    this.tracker = new SandboxProcessTracker(options?.spawnFn ?? defaultSandboxSpawn, {
      platform: this.platform,
    })
  }

  /** Always reports available for `mode === 'off'` host-direct executions. */
  async isAvailable(): Promise<boolean> {
    return true
  }

  /** Report explicit `hasKernelIsolation: false` capability probe metadata. */
  async probe(): Promise<SandboxProbeResult> {
    return Object.freeze({
      backendId: this.id,
      platform: this.platform,
      isAvailable: true,
      hasKernelIsolation: false,
      supportedModes: HOST_DIRECT_SUPPORTED_MODES,
      limitations: HOST_DIRECT_LIMITATIONS,
    })
  }

  /**
   * Execute a command directly on the host with `shell: false`, `windowsHide: true`,
   * allowlist-sanitized environment, and `deniedPaths` validation.
   *
   * Fails closed when `request.mode !== 'off'` so isolated modes can never run bare.
   *
   * @param request - Sandbox execution request (`mode` must be `'off'`).
   * @returns Captured {@link SandboxExecResult}.
   */
  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    validateSandboxExecRequest(request)
    if (request.mode !== SandboxMode.OFF) {
      throw createSandboxError(
        SandboxErrorCode.UNAVAILABLE,
        `Cannot execute sandbox mode "${request.mode}" on host-direct ("off") backend`,
        { details: { backendId: this.id, requestedMode: request.mode } },
      )
    }

    const baseRoot = request.workspaceRoot ?? this.workspaceRoot ?? request.cwd
    const effectiveDenied =
      request.deniedPaths !== undefined && request.deniedPaths.length > 0
        ? [...new Set([...this.deniedPaths, ...request.deniedPaths])]
        : this.deniedPaths
    const resolvedDenied = await resolveDeniedPaths(
      effectiveDenied,
      baseRoot,
      this.platform,
      this.fsAdapter,
    )
    await this.assertPathsAllowed(request.cwd, request.args, resolvedDenied)

    const sanitizedEnv = buildSanitizedSandboxEnv(request.env ?? process.env, this.envAllowlist)
    return this.tracker.runProcess({
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env: sanitizedEnv,
      signal: request.signal,
      maxOutputBytes: request.maxOutputBytes ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
    })
  }

  /** Terminate all active child processes tracked by this backend. */
  killAllActiveProcesses(graceMs?: number): Promise<void> {
    return this.tracker.killAllActiveProcesses(graceMs)
  }

  private async assertPathsAllowed(
    cwd: string,
    args: readonly string[],
    resolvedDenied: readonly string[],
  ): Promise<void> {
    if (resolvedDenied.length === 0) return
    const canonicalCwd = await resolvePathThroughDeepestAncestor(cwd, this.fsAdapter, this.platform)
    if (isPathInsideDeniedPaths(canonicalCwd, resolvedDenied, this.platform)) {
      throw createSandboxError(
        SandboxErrorCode.PATH_VIOLATION,
        `Working directory "${cwd}" touches a denied host path`,
        { details: { cwd } },
      )
    }

    for (const rawArg of args) {
      await this.assertSingleArgPathAllowed(rawArg, canonicalCwd, resolvedDenied)
    }
  }

  private async assertSingleArgPathAllowed(
    rawArg: string,
    canonicalCwd: string,
    resolvedDenied: readonly string[],
  ): Promise<void> {
    const candidate = extractCandidatePathArg(rawArg)
    if (candidate === null) return

    const pathMod = getSandboxPathModule(this.platform)
    const absolute = pathMod.isAbsolute(candidate)
      ? candidate
      : pathMod.resolve(canonicalCwd, candidate)
    if (isPathInsideDeniedPaths(absolute, resolvedDenied, this.platform)) {
      throw createSandboxError(
        SandboxErrorCode.PATH_VIOLATION,
        `Argument path "${candidate}" touches a denied host path`,
        { details: { path: candidate } },
      )
    }

    let resolvedArg: string
    try {
      resolvedArg = await resolvePathThroughDeepestAncestor(absolute, this.fsAdapter, this.platform)
    } catch {
      // Non-path arguments that fail ancestor lookup are ignored.
      return
    }
    if (isPathInsideDeniedPaths(resolvedArg, resolvedDenied, this.platform)) {
      throw createSandboxError(
        SandboxErrorCode.PATH_VIOLATION,
        `Argument path "${candidate}" resolves to a denied host path`,
        { details: { path: candidate } },
      )
    }
  }
}
