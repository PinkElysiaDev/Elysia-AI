import {
  assertSandboxProbeAvailable,
  buildSanitizedSandboxEnv,
  createBinaryProbeFromSpawn,
  createSandboxError,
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
  SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxProbeResult,
  type SandboxSpawnFn,
} from './types.ts'

/** Default macOS Seatbelt wrapper binary path. */
export const DEFAULT_SEATBELT_BINARY = '/usr/bin/sandbox-exec'

const DARWIN_PLATFORM: NodeJS.Platform = 'darwin'
const SEATBELT_PROFILE_FLAG = '-p'
const SEATBELT_COMMAND_SEPARATOR = '--'
const SEATBELT_PROBE_PROFILE = '(version 1)(allow default)'
const SEATBELT_PROBE_TARGET = '/usr/bin/true'

const NUL_CHAR = '\0'
const ASCII_PRINTABLE_MIN = 0x20
const ASCII_DEL_CODE = 0x7f
const HEX_RADIX = 16
const HEX_PAD_LENGTH = 2

const SEATBELT_READ_SYSTEM_PATHS: readonly string[] = Object.freeze([
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library/Frameworks',
  '/dev',
  '/private/var/db',
])

const SEATBELT_WRITABLE_TEMP_PATHS: readonly string[] = Object.freeze(['/private/tmp', '/tmp'])

const SUPPORTED_DARWIN_MODES: readonly SandboxMode[] = Object.freeze([
  SandboxMode.OFF,
  SandboxMode.READ_ONLY,
  SandboxMode.WORKSPACE_WRITE,
])

const EMPTY_LIMITATIONS: readonly string[] = Object.freeze([])

/**
 * Input options accepted by {@link buildSeatbeltProfile}.
 */
export interface SeatbeltProfileOptions {
  /** Isolation tier (`read-only` or `workspace-write`). */
  readonly mode: Exclude<SandboxMode, typeof SandboxMode.OFF>
  /** Canonical `realpath`-verified workspace root directory. */
  readonly workspaceRoot: string
  /** Whether network access is permitted (`allow network*` vs `deny network*`). */
  readonly isNetworkAllowed: boolean
  /** Canonical denied host paths explicitly blocked for both read and write. */
  readonly deniedPaths: readonly string[]
}

/**
 * Construction options for {@link MacosSeatbeltSandboxBackend}.
 */
export interface MacosSeatbeltSandboxOptions {
  /** Path to `sandbox-exec` binary (defaults to `'/usr/bin/sandbox-exec'`). */
  readonly seatbeltBinary?: string
  /** Default workspace root directory when omitted on individual requests. */
  readonly workspaceRoot?: string
  /** Default network access policy (defaults to `false`). */
  readonly isNetworkAllowed?: boolean
  /** Default denied host paths blocked in generated `.sb` profiles. */
  readonly deniedPaths?: readonly string[]
  /** Custom allowlist of environment variable names preserved for child processes. */
  readonly envAllowlist?: readonly string[]
  /** Injectable platform override for deterministic cross-platform tests. */
  readonly platform?: NodeJS.Platform
  /** Injectable binary availability probe replacing default `sandbox-exec` check. */
  readonly probeBinary?: SandboxBinaryProbeFn
  /** Injectable process spawn factory enforcing `shell: false`. */
  readonly spawnFn?: SandboxSpawnFn
  /** Injectable filesystem adapter for deterministic POSIX `realpath` tests. */
  readonly fsAdapter?: SandboxFsAdapter
}

function escapeSingleSeatbeltChar(char: string): string {
  if (char === '\\') return '\\\\'
  if (char === '"') return '\\"'
  if (char === '\n') return '\\n'
  if (char === '\r') return '\\r'
  if (char === '\t') return '\\t'
  const code = char.charCodeAt(0)
  if (code < ASCII_PRINTABLE_MIN || code === ASCII_DEL_CODE) {
    return `\\x${code.toString(HEX_RADIX).padStart(HEX_PAD_LENGTH, '0')}`
  }
  return char
}

/**
 * Strictly escape an arbitrary path or string for safe inclusion inside a Seatbelt
 * S-Expression double-quoted string literal.
 *
 * Rejects NUL bytes and escapes backslashes, double quotes, newlines, carriage returns,
 * tabs, and ASCII control characters so untrusted paths containing quotes, newlines, or
 * parentheses can never break out of the literal or inject Seatbelt rules.
 *
 * @param rawValue - Untrusted path string to embed inside `"..."`.
 * @returns Escaped string safe to place inside a Seatbelt Scheme string literal.
 * @throws {ElysiaError} With `TOOL_SANDBOX_PATH_VIOLATION` if `rawValue` contains NUL bytes.
 */
export function escapeSeatbeltString(rawValue: string): string {
  if (rawValue.includes(NUL_CHAR)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      'Seatbelt profile path must not contain NUL bytes',
    )
  }
  let escaped = ''
  for (const char of rawValue) {
    escaped += escapeSingleSeatbeltChar(char)
  }
  return escaped
}

function formatSubpathClause(targetPath: string): string {
  return `(subpath "${escapeSeatbeltString(targetPath)}")`
}

function formatDeniedPathRules(deniedPaths: readonly string[]): readonly string[] {
  return deniedPaths.map((deniedPath) => {
    const escaped = escapeSeatbeltString(deniedPath)
    return `(deny file-read* file-write* (subpath "${escaped}") (literal "${escaped}"))`
  })
}

/**
 * Generate a strictly escaped macOS Seatbelt (`.sb`) profile starting from `(version 1)`
 * and `(deny default)`, allowing read-only system & workspace access, optional workspace
 * write access, network denial by default, and trailing denied-path overrides.
 *
 * @param options - Isolation mode, canonical workspace root, network flag, and denied paths.
 * @returns Complete Seatbelt S-Expression profile string passed to `sandbox-exec -p`.
 */
export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const readablePaths = [...SEATBELT_READ_SYSTEM_PATHS, options.workspaceRoot]
    .map(formatSubpathClause)
    .join(' ')

  const writeRule =
    options.mode === SandboxMode.WORKSPACE_WRITE
      ? `(allow file-write* ${[options.workspaceRoot, ...SEATBELT_WRITABLE_TEMP_PATHS].map(formatSubpathClause).join(' ')})`
      : '(deny file-write*)'

  const networkRule = options.isNetworkAllowed
    ? '(allow network-outbound)\n(allow network-inbound)'
    : '(deny network*)'

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read-metadata)',
    `(allow file-read* ${readablePaths})`,
    writeRule,
    networkRule,
    ...formatDeniedPathRules(options.deniedPaths),
  ]
  return lines.join('\n')
}

/**
 * macOS OS sandbox backend powered by `sandbox-exec -p` (Seatbelt).
 *
 * Generates S-Expression injection-proof `.sb` profiles with `(deny default)`,
 * realpath-verified workspace confinement, denied-path overlays, and sanitized env.
 */
export class MacosSeatbeltSandboxBackend implements SandboxBackend {
  /** Stable backend identifier (`'macos-seatbelt'`). */
  readonly id = SandboxBackendId.MACOS_SEATBELT

  readonly #binary: string
  readonly #workspaceRoot: string | undefined
  readonly #isNetworkAllowed: boolean
  readonly #deniedPaths: readonly string[]
  readonly #envAllowlist: readonly string[]
  readonly #platform: NodeJS.Platform
  readonly #probeBinary: SandboxBinaryProbeFn
  readonly #fsAdapter: SandboxFsAdapter
  readonly #tracker: SandboxProcessTracker

  /**
   * Construct a {@link MacosSeatbeltSandboxBackend}.
   *
   * @param options - Optional binary path, workspace defaults, and injectable test seams.
   */
  constructor(options?: MacosSeatbeltSandboxOptions) {
    const spawnFn = options?.spawnFn ?? defaultSandboxSpawn
    this.#binary = options?.seatbeltBinary ?? DEFAULT_SEATBELT_BINARY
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
   * Return `true` when running on macOS (`darwin`) and `sandbox-exec` passes probing.
   */
  async isAvailable(): Promise<boolean> {
    const result = await this.probe()
    return result.isAvailable
  }

  /**
   * Probe host macOS platform compatibility and `sandbox-exec` availability.
   *
   * @returns Detailed {@link SandboxProbeResult}.
   */
  async probe(): Promise<SandboxProbeResult> {
    if (this.#platform !== DARWIN_PLATFORM) {
      return Object.freeze({
        backendId: this.id,
        platform: this.#platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: Object.freeze([]),
        limitations: EMPTY_LIMITATIONS,
        reason: `macOS Seatbelt (${this.#binary}) requires darwin; host platform is "${this.#platform}"`,
      })
    }

    const binaryProbe = await this.#probeBinary(this.#binary, [
      SEATBELT_PROFILE_FLAG,
      SEATBELT_PROBE_PROFILE,
      SEATBELT_COMMAND_SEPARATOR,
      SEATBELT_PROBE_TARGET,
    ])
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
          `macOS Seatbelt binary (${this.#binary}) is unavailable on this host`,
      })
    }

    return Object.freeze({
      backendId: this.id,
      platform: this.#platform,
      isAvailable: true,
      hasKernelIsolation: true,
      supportedModes: SUPPORTED_DARWIN_MODES,
      limitations: EMPTY_LIMITATIONS,
      binaryPath: binaryProbe.binaryPath ?? this.#binary,
    })
  }

  /**
   * Execute a command inside a generated Seatbelt profile or directly when `mode === 'off'`.
   *
   * Fails closed with `TOOL_SANDBOX_UNAVAILABLE` whenever `read-only` or `workspace-write`
   * is requested on a host lacking `sandbox-exec`.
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
      platform: DARWIN_PLATFORM,
    })

    const profile = buildSeatbeltProfile({
      mode,
      workspaceRoot: validatedPaths.resolvedWorkspaceRoot,
      isNetworkAllowed: request.isNetworkAllowed ?? this.#isNetworkAllowed,
      deniedPaths: validatedPaths.resolvedDeniedPaths,
    })

    return this.#tracker.runProcess({
      command: probeResult.binaryPath ?? this.#binary,
      args: [
        SEATBELT_PROFILE_FLAG,
        profile,
        SEATBELT_COMMAND_SEPARATOR,
        request.command,
        ...request.args,
      ],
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
