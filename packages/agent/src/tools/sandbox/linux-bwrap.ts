import fs from 'node:fs/promises'
import path from 'node:path'
import {
  assertSandboxProbeAvailable,
  buildSanitizedSandboxEnv,
  createBinaryProbeFromSpawn,
  DEFAULT_SANDBOX_DENIED_PATHS,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  DEFAULT_SANDBOX_FS_ADAPTER,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  defaultSandboxSpawn,
  resolveValidatedSandboxPaths,
  SandboxProcessTracker,
  validateSandboxExecRequest,
} from './shared.ts'
import {
  type SandboxBackend,
  SandboxBackendId,
  type SandboxBinaryProbeFn,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxProbeResult,
  type SandboxSpawnFn,
} from './types.ts'

/** Default Bubblewrap executable name probed on Linux hosts. */
export const DEFAULT_BWRAP_BINARY = 'bwrap'

const LINUX_PLATFORM: NodeJS.Platform = 'linux'
const BWRAP_UNSHARE_ALL_FLAG = '--unshare-all'
const BWRAP_UNSHARE_USER_FLAG = '--unshare-user'
const BWRAP_UNSHARE_NET_FLAG = '--unshare-net'
const BWRAP_SHARE_NET_FLAG = '--share-net'
const BWRAP_DIE_WITH_PARENT_FLAG = '--die-with-parent'
const BWRAP_NEW_SESSION_FLAG = '--new-session'
const BWRAP_RO_BIND_FLAG = '--ro-bind'
const BWRAP_RO_BIND_TRY_FLAG = '--ro-bind-try'
const BWRAP_BIND_FLAG = '--bind'
const BWRAP_DEV_FLAG = '--dev'
const BWRAP_PROC_FLAG = '--proc'
const BWRAP_TMPFS_FLAG = '--tmpfs'
const BWRAP_CLEARENV_FLAG = '--clearenv'
const BWRAP_SETENV_FLAG = '--setenv'
const BWRAP_CHDIR_FLAG = '--chdir'
const BWRAP_COMMAND_SEPARATOR = '--'

const POSIX_SLASH = '/'
const POSIX_DEV_PATH = '/dev'
const POSIX_DEV_NULL_PATH = '/dev/null'
const POSIX_PROC_PATH = '/proc'
const POSIX_TMP_PATH = '/tmp'
const POSIX_HOME_PATH = '/home'
const POSIX_TRUE_BINARY = '/bin/true'

const BWRAP_SYSTEM_RO_MOUNT_PATHS: readonly string[] = Object.freeze([
  '/usr',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
  '/etc/resolv.conf',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
])

const BWRAP_USERNS_PROBE_ARGS: readonly string[] = Object.freeze([
  BWRAP_UNSHARE_USER_FLAG,
  BWRAP_RO_BIND_TRY_FLAG,
  '/usr',
  '/usr',
  BWRAP_RO_BIND_TRY_FLAG,
  '/bin',
  '/bin',
  BWRAP_RO_BIND_TRY_FLAG,
  '/lib',
  '/lib',
  BWRAP_RO_BIND_TRY_FLAG,
  '/lib64',
  '/lib64',
  BWRAP_DEV_FLAG,
  POSIX_DEV_PATH,
  BWRAP_PROC_FLAG,
  POSIX_PROC_PATH,
  BWRAP_COMMAND_SEPARATOR,
  POSIX_TRUE_BINARY,
])

const KNOWN_DENIED_DIRECTORY_BASENAMES: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
])

const SUPPORTED_LINUX_MODES: readonly SandboxMode[] = Object.freeze([
  SandboxMode.OFF,
  SandboxMode.READ_ONLY,
  SandboxMode.WORKSPACE_WRITE,
])

const EMPTY_LIMITATIONS: readonly string[] = Object.freeze([])

/**
 * Input parameters used by {@link buildBwrapArgs} to construct a deterministic `bwrap` argv.
 */
export interface LinuxBwrapArgsInput {
  /** Active sandbox isolation mode (`read-only` or `workspace-write`). */
  readonly mode: Exclude<SandboxMode, typeof SandboxMode.OFF>
  /** Canonical `realpath`-verified workspace root directory. */
  readonly workspaceRoot: string
  /** Canonical `realpath`-verified working directory inside `workspaceRoot`. */
  readonly cwd: string
  /** Target executable invoked inside the sandbox namespace. */
  readonly command: string
  /** Positional arguments forwarded to `command`. */
  readonly args: readonly string[]
  /** Allowlist-sanitized environment variables injected via `--clearenv` + `--setenv`. */
  readonly sanitizedEnv: NodeJS.ProcessEnv
  /** Whether outbound network access is enabled (`--share-net` vs `--unshare-net`). */
  readonly isNetworkAllowed: boolean
  /** Canonical denied host paths masked over the mount namespace (`--tmpfs` for dirs, `/dev/null` for files). */
  readonly deniedPaths: readonly string[]
  /** Optional subset of `deniedPaths` verified as directories on the host so they mask via `--tmpfs`. */
  readonly deniedDirectories?: readonly string[]
  /** Optional extra canonical executable paths (e.g. symlink targets outside `/usr`) mounted read-only. */
  readonly executableMountPaths?: readonly string[]
}

/**
 * Construction options for {@link LinuxBwrapSandboxBackend}.
 */
export interface LinuxBwrapSandboxOptions {
  /** Path or binary name of Bubblewrap (defaults to `'bwrap'`). */
  readonly bwrapBinary?: string
  /** Default workspace root directory when omitted on individual requests. */
  readonly workspaceRoot?: string
  /** Default network access policy (defaults to `false`). */
  readonly isNetworkAllowed?: boolean
  /** Default denied host paths masked inside the sandbox. */
  readonly deniedPaths?: readonly string[]
  /** Custom allowlist of environment variable names preserved for child processes. */
  readonly envAllowlist?: readonly string[]
  /** Injectable platform override for deterministic cross-platform tests. */
  readonly platform?: NodeJS.Platform
  /** Injectable binary availability probe replacing default `bwrap --version` check. */
  readonly probeBinary?: SandboxBinaryProbeFn
  /** Injectable process spawn factory enforcing `shell: false`. */
  readonly spawnFn?: SandboxSpawnFn
  /** Injectable filesystem adapter for deterministic POSIX `realpath` tests. */
  readonly fsAdapter?: SandboxFsAdapter
}

function stripTrailingPosixSlashes(rawPath: string): string {
  let end = rawPath.length
  while (end > 1 && rawPath[end - 1] === POSIX_SLASH) {
    end -= 1
  }
  return end === rawPath.length ? rawPath : rawPath.slice(0, end)
}

function isPosixPathWithin(candidate: string, parent: string): boolean {
  const normCandidate = stripTrailingPosixSlashes(path.posix.normalize(candidate))
  const normParent = stripTrailingPosixSlashes(path.posix.normalize(parent))
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}${POSIX_SLASH}`)
}

function isDeniedDirectoryPath(
  rawPath: string,
  normalizedTarget: string,
  explicitDirectories: ReadonlySet<string>,
): boolean {
  if (rawPath.length > 1 && rawPath.endsWith(POSIX_SLASH)) return true
  if (explicitDirectories.has(rawPath) || explicitDirectories.has(normalizedTarget)) return true
  return KNOWN_DENIED_DIRECTORY_BASENAMES.has(path.posix.basename(normalizedTarget))
}

function appendExecutableRoMounts(
  argv: string[],
  command: string,
  workspaceRoot: string,
  deniedPaths: readonly string[],
  extraMountPaths?: readonly string[],
): void {
  const seen = new Set<string>()
  const candidates = extraMountPaths ? [command, ...extraMountPaths] : [command]

  for (const rawCandidate of candidates) {
    if (!rawCandidate.startsWith(POSIX_SLASH)) continue
    const normalized = stripTrailingPosixSlashes(path.posix.normalize(rawCandidate))
    if (normalized === POSIX_SLASH || seen.has(normalized)) continue
    seen.add(normalized)

    const isAlreadyMounted =
      isPosixPathWithin(normalized, workspaceRoot) ||
      BWRAP_SYSTEM_RO_MOUNT_PATHS.some((sysPath) => isPosixPathWithin(normalized, sysPath))
    if (isAlreadyMounted) continue

    const overlapsDeniedPath = deniedPaths.some((denied) => {
      const target = stripTrailingPosixSlashes(denied)
      if (target.length === 0 || target === POSIX_SLASH) return false
      return isPosixPathWithin(normalized, target) || isPosixPathWithin(target, normalized)
    })
    if (overlapsDeniedPath) continue

    argv.push(BWRAP_RO_BIND_TRY_FLAG, normalized, normalized)
  }
}

function appendDeniedPathMounts(
  argv: string[],
  deniedPaths: readonly string[],
  deniedDirectories?: readonly string[],
): void {
  const explicitDirectories = new Set(
    (deniedDirectories ?? []).map((entry) => stripTrailingPosixSlashes(entry)),
  )
  const seenTargets = new Set<string>()

  for (const rawDenied of deniedPaths) {
    const target = stripTrailingPosixSlashes(rawDenied)
    if (target.length === 0 || target === POSIX_SLASH || seenTargets.has(target)) continue
    seenTargets.add(target)
    if (isDeniedDirectoryPath(rawDenied, target, explicitDirectories)) {
      argv.push(BWRAP_TMPFS_FLAG, target)
    } else {
      argv.push(BWRAP_RO_BIND_FLAG, POSIX_DEV_NULL_PATH, target)
    }
  }
}

async function inspectDeniedHostPaths(
  deniedPaths: readonly string[],
  workspaceRoot: string,
  fsAdapter: SandboxFsAdapter,
): Promise<{
  readonly effectiveDeniedPaths: readonly string[]
  readonly deniedDirectories: readonly string[]
}> {
  if (fsAdapter !== DEFAULT_SANDBOX_FS_ADAPTER) {
    return { effectiveDeniedPaths: deniedPaths, deniedDirectories: Object.freeze([]) }
  }
  const effectiveDeniedPaths: string[] = []
  const directories: string[] = []
  for (const deniedPath of deniedPaths) {
    try {
      const stats = await fs.stat(deniedPath)
      effectiveDeniedPaths.push(deniedPath)
      if (stats.isDirectory()) {
        directories.push(deniedPath)
      }
    } catch {
      // Skip non-existent workspace paths so read-only mounts never fail with EROFS
      // and workspace-write never creates empty placeholder files on host disk.
      if (!isPosixPathWithin(deniedPath, workspaceRoot)) {
        effectiveDeniedPaths.push(deniedPath)
      }
    }
  }
  return {
    effectiveDeniedPaths: Object.freeze(effectiveDeniedPaths),
    deniedDirectories: Object.freeze(directories),
  }
}

async function resolveExecutableMountPaths(
  command: string,
  fsAdapter: SandboxFsAdapter,
): Promise<readonly string[] | undefined> {
  if (!command.startsWith(POSIX_SLASH)) return undefined
  try {
    const resolved = await fsAdapter.realpath(command)
    if (resolved !== command && resolved.startsWith(POSIX_SLASH)) {
      return Object.freeze([resolved])
    }
  } catch {
    // Non-existent or virtual command path falls back to the caller-provided absolute path.
  }
  return undefined
}

/**
 * Build a complete Bubblewrap (`bwrap`) isolation argument vector with namespace isolation,
 * minimal read-only system whitelist mounts, ephemeral `/home` & `/tmp`, workspace-only
 * binding, directory/file-aware denied-path masking, and sanitized env.
 *
 * @param input - Validated paths, isolation tier, network policy, env, and command vector.
 * @returns Frozen argument array suitable for `spawn('bwrap', args, { shell: false })`.
 */
export function buildBwrapArgs(input: LinuxBwrapArgsInput): readonly string[] {
  const argv: string[] = [
    BWRAP_UNSHARE_ALL_FLAG,
    input.isNetworkAllowed ? BWRAP_SHARE_NET_FLAG : BWRAP_UNSHARE_NET_FLAG,
    BWRAP_DIE_WITH_PARENT_FLAG,
    BWRAP_NEW_SESSION_FLAG,
  ]

  for (const systemPath of BWRAP_SYSTEM_RO_MOUNT_PATHS) {
    argv.push(BWRAP_RO_BIND_TRY_FLAG, systemPath, systemPath)
  }

  argv.push(
    BWRAP_DEV_FLAG,
    POSIX_DEV_PATH,
    BWRAP_PROC_FLAG,
    POSIX_PROC_PATH,
    BWRAP_TMPFS_FLAG,
    POSIX_TMP_PATH,
    BWRAP_TMPFS_FLAG,
    POSIX_HOME_PATH,
    input.mode === SandboxMode.WORKSPACE_WRITE ? BWRAP_BIND_FLAG : BWRAP_RO_BIND_FLAG,
    input.workspaceRoot,
    input.workspaceRoot,
  )

  appendExecutableRoMounts(
    argv,
    input.command,
    input.workspaceRoot,
    input.deniedPaths,
    input.executableMountPaths,
  )
  appendDeniedPathMounts(argv, input.deniedPaths, input.deniedDirectories)

  argv.push(BWRAP_CLEARENV_FLAG)
  for (const key of Object.keys(input.sanitizedEnv).sort()) {
    const value = input.sanitizedEnv[key]
    if (value !== undefined) {
      argv.push(BWRAP_SETENV_FLAG, key, value)
    }
  }

  argv.push(BWRAP_CHDIR_FLAG, input.cwd, BWRAP_COMMAND_SEPARATOR, input.command, ...input.args)
  return Object.freeze(argv)
}

/**
 * Linux OS sandbox backend backed by `bubblewrap` (`bwrap`).
 *
 * Enforces user/PID/IPC/UTS/network namespace isolation (`--unshare-all`), parent-death
 * cleanup (`--die-with-parent`), read-only root mount, realpath-verified workspace binding,
 * denied-path `/dev/null` overlays, and `--clearenv` environment allowlisting.
 */
export class LinuxBwrapSandboxBackend implements SandboxBackend {
  /** Stable backend identifier (`'linux-bwrap'`). */
  readonly id = SandboxBackendId.LINUX_BWRAP

  readonly #binary: string
  readonly #workspaceRoot: string | undefined
  readonly #isNetworkAllowed: boolean
  readonly #deniedPaths: readonly string[]
  readonly #envAllowlist: readonly string[]
  readonly #platform: NodeJS.Platform
  readonly #probeBinary: SandboxBinaryProbeFn
  readonly #fsAdapter: SandboxFsAdapter
  readonly #tracker: SandboxProcessTracker
  #cachedProbePromise: Promise<SandboxProbeResult> | null = null

  /**
   * Construct a {@link LinuxBwrapSandboxBackend}.
   *
   * @param options - Optional binary path, workspace defaults, and injectable test seams.
   */
  constructor(options?: LinuxBwrapSandboxOptions) {
    const spawnFn = options?.spawnFn ?? defaultSandboxSpawn
    this.#binary = options?.bwrapBinary ?? DEFAULT_BWRAP_BINARY
    this.#workspaceRoot = options?.workspaceRoot
    this.#isNetworkAllowed = options?.isNetworkAllowed ?? false
    this.#deniedPaths = options?.deniedPaths ?? DEFAULT_SANDBOX_DENIED_PATHS
    this.#envAllowlist = options?.envAllowlist ?? DEFAULT_SANDBOX_ENV_ALLOWLIST
    this.#platform = options?.platform ?? process.platform
    this.#probeBinary = options?.probeBinary ?? createBinaryProbeFromSpawn(spawnFn)
    this.#fsAdapter = options?.fsAdapter ?? DEFAULT_SANDBOX_FS_ADAPTER
    this.#tracker = new SandboxProcessTracker(spawnFn)
  }

  /**
   * Return `true` when running on Linux and `bwrap` passes capability probing.
   */
  async isAvailable(): Promise<boolean> {
    const result = await this.probe()
    return result.isAvailable
  }

  /**
   * Probe host Linux platform compatibility and real `bwrap --unshare-user` user namespace
   * availability, caching the resulting {@link SandboxProbeResult} for this backend instance.
   *
   * @returns Detailed {@link SandboxProbeResult}.
   */
  async probe(): Promise<SandboxProbeResult> {
    if (this.#cachedProbePromise !== null) {
      return this.#cachedProbePromise
    }
    const pending = this.#executeProbe().catch((error: unknown) => {
      this.#cachedProbePromise = null
      throw error
    })
    this.#cachedProbePromise = pending
    return pending
  }

  async #executeProbe(): Promise<SandboxProbeResult> {
    if (this.#platform !== LINUX_PLATFORM) {
      return Object.freeze({
        backendId: this.id,
        platform: this.#platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: Object.freeze([]),
        limitations: EMPTY_LIMITATIONS,
        reason: `bubblewrap (${this.#binary}) requires Linux; host platform is "${this.#platform}"`,
      })
    }

    const binaryProbe = await this.#probeBinary(this.#binary, BWRAP_USERNS_PROBE_ARGS)
    if (!binaryProbe.isFound) {
      return Object.freeze({
        backendId: this.id,
        platform: this.#platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: Object.freeze([]),
        limitations: EMPTY_LIMITATIONS,
        binaryPath: binaryProbe.binaryPath,
        reason:
          binaryProbe.reason ??
          `bubblewrap (${this.#binary}) user namespace probe failed or binary is not executable`,
      })
    }

    return Object.freeze({
      backendId: this.id,
      platform: this.#platform,
      isAvailable: true,
      hasKernelIsolation: true,
      supportedModes: SUPPORTED_LINUX_MODES,
      limitations: EMPTY_LIMITATIONS,
      binaryPath: binaryProbe.binaryPath ?? this.#binary,
    })
  }

  /**
   * Execute a command inside a Bubblewrap namespace or directly when `mode === 'off'`.
   *
   * Fails closed with `TOOL_SANDBOX_UNAVAILABLE` whenever `read-only` or `workspace-write`
   * is requested on a host lacking a working `bwrap` binary.
   *
   * @param request - Command, args, cwd, sandbox mode, env, and cancellation signal.
   * @returns Captured {@link SandboxExecResult}.
   */
  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    validateSandboxExecRequest(request)
    request.signal.throwIfAborted()

    const sanitizedEnv = buildSanitizedSandboxEnv(request.env ?? process.env, this.#envAllowlist)
    const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES

    if (request.mode === SandboxMode.OFF) {
      return this.#tracker.runProcess({
        command: request.command,
        args: request.args,
        cwd: request.cwd,
        env: sanitizedEnv,
        signal: request.signal,
        maxOutputBytes,
      })
    }
    return this.#execIsolated(request, request.mode, sanitizedEnv, maxOutputBytes)
  }

  async #execIsolated(
    request: SandboxExecRequest,
    mode: Exclude<SandboxMode, typeof SandboxMode.OFF>,
    sanitizedEnv: NodeJS.ProcessEnv,
    maxOutputBytes: number,
  ): Promise<SandboxExecResult> {
    const probeResult = await this.probe()
    assertSandboxProbeAvailable(probeResult, mode)

    const validatedPaths = await resolveValidatedSandboxPaths({
      workspaceRoot: request.workspaceRoot ?? this.#workspaceRoot ?? request.cwd,
      cwd: request.cwd,
      deniedPaths: [...this.#deniedPaths, ...(request.deniedPaths ?? [])],
      fsAdapter: this.#fsAdapter,
      platform: LINUX_PLATFORM,
    })

    const [{ effectiveDeniedPaths, deniedDirectories }, executableMountPaths] = await Promise.all([
      inspectDeniedHostPaths(
        validatedPaths.resolvedDeniedPaths,
        validatedPaths.resolvedWorkspaceRoot,
        this.#fsAdapter,
      ),
      resolveExecutableMountPaths(request.command, this.#fsAdapter),
    ])
    const bwrapArgs = buildBwrapArgs({
      mode,
      workspaceRoot: validatedPaths.resolvedWorkspaceRoot,
      cwd: validatedPaths.resolvedCwd,
      command: request.command,
      args: request.args,
      sanitizedEnv,
      isNetworkAllowed: request.isNetworkAllowed ?? this.#isNetworkAllowed,
      deniedPaths: effectiveDeniedPaths,
      deniedDirectories,
      executableMountPaths,
    })

    return this.#tracker.runProcess({
      command: probeResult.binaryPath ?? this.#binary,
      args: bwrapArgs,
      cwd: validatedPaths.resolvedCwd,
      env: sanitizedEnv,
      signal: request.signal,
      maxOutputBytes,
    })
  }

  /**
   * Terminate all active sandboxed child processes tracked by this backend.
   *
   * @param graceMs - Graceful `SIGTERM` wait window before `SIGKILL` escalation.
   */
  killAllActiveProcesses(graceMs?: number): Promise<void> {
    return this.#tracker.killAllActiveProcesses(graceMs)
  }
}
