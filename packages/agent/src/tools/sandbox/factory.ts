import { LinuxBwrapSandboxBackend } from './linux-bwrap.ts'
import { MacosSeatbeltSandboxBackend } from './macos-seatbelt.ts'
import {
  assertSandboxProbeAvailable,
  buildSanitizedSandboxEnv,
  createSandboxError,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  defaultSandboxSpawn,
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
import { WindowsGuardSandboxBackend } from './windows-guard.ts'

const LINUX_PLATFORM: NodeJS.Platform = 'linux'
const DARWIN_PLATFORM: NodeJS.Platform = 'darwin'
const WINDOWS_PLATFORM: NodeJS.Platform = 'win32'

const OFF_SUPPORTED_MODES: readonly SandboxMode[] = Object.freeze([SandboxMode.OFF])
const OFF_LIMITATIONS: readonly string[] = Object.freeze([
  'OS sandbox isolation is disabled (mode=off); commands run without filesystem or network namespaces',
])
const EMPTY_MODES: readonly SandboxMode[] = Object.freeze([])
const EMPTY_LIMITATIONS: readonly string[] = Object.freeze([])

/**
 * Options controlling platform detection, isolation policy, and test seams in {@link createSandboxBackend}.
 */
export interface CreateSandboxBackendOptions {
  /** Requested isolation tier (defaults to `'off'`). */
  readonly mode?: SandboxMode
  /** Injectable host platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Authorized workspace root directory for filesystem containment. */
  readonly workspaceRoot?: string
  /** Whether outbound network access is allowed inside the sandbox (default `false`). */
  readonly isNetworkAllowed?: boolean
  /** Relative or absolute host paths explicitly denied inside the sandbox. */
  readonly deniedPaths?: readonly string[]
  /** Custom allowlist of host environment variables preserved for child processes. */
  readonly envAllowlist?: readonly string[]
  /** When `true` on Windows, fail closed with `TOOL_SANDBOX_UNAVAILABLE` instead of guarded mode. */
  readonly isStrictKernelIsolationRequired?: boolean
  /** Optional custom `bwrap` binary path for Linux hosts. */
  readonly bwrapBinary?: string
  /** Optional custom `sandbox-exec` binary path for macOS hosts. */
  readonly seatbeltBinary?: string
  /** Optional injectable binary availability probe for deterministic cross-platform tests. */
  readonly probeBinary?: SandboxBinaryProbeFn
  /** Optional injectable child process spawn factory enforcing `shell: false`. */
  readonly spawnFn?: SandboxSpawnFn
  /** Optional injectable filesystem adapter for deterministic `realpath` tests. */
  readonly fsAdapter?: SandboxFsAdapter
}

/**
 * Diagnostic result returned by {@link probeHostSandbox}.
 */
export interface SandboxDetectionResult {
  /** Ready {@link SandboxBackend} instance when available, otherwise `null`. */
  readonly backend: SandboxBackend | null
  /** Detailed capability probe describing availability, kernel isolation, and limitations. */
  readonly probe: SandboxProbeResult
}

/**
 * Non-isolating backend returned strictly when `mode === 'off'`.
 *
 * Refuses to execute `read-only` or `workspace-write` requests (Fail-Closed
 * `TOOL_SANDBOX_UNAVAILABLE`) so callers can never accidentally run bare when isolation is requested.
 */
export class DisabledSandboxBackend implements SandboxBackend {
  /** Stable backend identifier (`'off'`). */
  readonly id = SandboxBackendId.OFF

  readonly #platform: NodeJS.Platform
  readonly #envAllowlist: readonly string[]
  readonly #tracker: SandboxProcessTracker

  /**
   * Construct a {@link DisabledSandboxBackend}.
   *
   * @param options - Optional platform label, env allowlist, and injectable spawn function.
   */
  constructor(options?: {
    readonly platform?: NodeJS.Platform
    readonly envAllowlist?: readonly string[]
    readonly spawnFn?: SandboxSpawnFn
  }) {
    this.#platform = options?.platform ?? process.platform
    this.#envAllowlist = options?.envAllowlist ?? DEFAULT_SANDBOX_ENV_ALLOWLIST
    this.#tracker = new SandboxProcessTracker(options?.spawnFn ?? defaultSandboxSpawn)
  }

  /** Always returns `true` for `mode === 'off'`. */
  async isAvailable(): Promise<boolean> {
    return true
  }

  /** Report explicit `off` status and lack of OS isolation. */
  async probe(): Promise<SandboxProbeResult> {
    return Object.freeze({
      backendId: this.id,
      platform: this.#platform,
      isAvailable: true,
      hasKernelIsolation: false,
      supportedModes: OFF_SUPPORTED_MODES,
      limitations: OFF_LIMITATIONS,
    })
  }

  /**
   * Execute a command with `shell: false` and allowlist-sanitized environment strictly when
   * `request.mode === 'off'`. Rejects any isolated mode Fail-Closed with `TOOL_SANDBOX_UNAVAILABLE`.
   *
   * @param request - Sandbox execution request (`mode` must be `'off'`).
   * @returns Captured {@link SandboxExecResult}.
   */
  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    validateSandboxExecRequest(request)
    if (request.mode !== SandboxMode.OFF) {
      throw createSandboxError(
        SandboxErrorCode.UNAVAILABLE,
        `Cannot execute sandbox mode "${request.mode}" on disabled ("off") backend`,
        { details: { backendId: this.id, requestedMode: request.mode } },
      )
    }

    const sanitizedEnv = buildSanitizedSandboxEnv(request.env ?? process.env, this.#envAllowlist)
    return this.#tracker.runProcess({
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
    return this.#tracker.killAllActiveProcesses(graceMs)
  }
}

function instantiatePlatformBackend(
  platform: NodeJS.Platform,
  options?: Omit<CreateSandboxBackendOptions, 'mode'>,
): (SandboxBackend & { probe(): Promise<SandboxProbeResult> }) | null {
  if (platform === LINUX_PLATFORM) {
    return new LinuxBwrapSandboxBackend({
      bwrapBinary: options?.bwrapBinary,
      workspaceRoot: options?.workspaceRoot,
      isNetworkAllowed: options?.isNetworkAllowed,
      deniedPaths: options?.deniedPaths,
      envAllowlist: options?.envAllowlist,
      platform,
      probeBinary: options?.probeBinary,
      spawnFn: options?.spawnFn,
      fsAdapter: options?.fsAdapter,
    })
  }
  if (platform === DARWIN_PLATFORM) {
    return new MacosSeatbeltSandboxBackend({
      seatbeltBinary: options?.seatbeltBinary,
      workspaceRoot: options?.workspaceRoot,
      isNetworkAllowed: options?.isNetworkAllowed,
      deniedPaths: options?.deniedPaths,
      envAllowlist: options?.envAllowlist,
      platform,
      probeBinary: options?.probeBinary,
      spawnFn: options?.spawnFn,
      fsAdapter: options?.fsAdapter,
    })
  }
  if (platform === WINDOWS_PLATFORM) {
    return new WindowsGuardSandboxBackend({
      workspaceRoot: options?.workspaceRoot,
      isNetworkAllowed: options?.isNetworkAllowed,
      isStrictKernelIsolationRequired: options?.isStrictKernelIsolationRequired,
      deniedPaths: options?.deniedPaths,
      envAllowlist: options?.envAllowlist,
      platform,
      spawnFn: options?.spawnFn,
      fsAdapter: options?.fsAdapter,
    })
  }
  return null
}

/**
 * Probe host OS sandbox capability without throwing, returning the ready backend (or `null`)
 * paired with structured diagnostics for startup checks and operator visibility.
 *
 * @param options - Optional platform override, workspace root, and injectable probe seams.
 * @returns {@link SandboxDetectionResult} containing `backend` and `probe`.
 */
export async function probeHostSandbox(
  options?: Omit<CreateSandboxBackendOptions, 'mode'>,
): Promise<SandboxDetectionResult> {
  const platform = options?.platform ?? process.platform
  const candidate = instantiatePlatformBackend(platform, options)
  if (!candidate) {
    return Object.freeze({
      backend: null,
      probe: Object.freeze({
        backendId: SandboxBackendId.UNSUPPORTED,
        platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: EMPTY_MODES,
        limitations: EMPTY_LIMITATIONS,
        reason: `No OS sandbox backend is supported for platform "${platform}"`,
      }),
    })
  }

  const probe = await candidate.probe()
  return Object.freeze({
    backend: probe.isAvailable ? candidate : null,
    probe,
  })
}

/**
 * Create an OS {@link SandboxBackend} matching the requested `mode` and host platform.
 *
 * Strictly enforces **Fail-Closed** semantics: whenever `mode` is `'read-only'` or
 * `'workspace-write'` and no usable host isolation backend is available, throws an
 * {@link ElysiaError} with code `TOOL_SANDBOX_UNAVAILABLE` rather than degrading to `'off'`.
 *
 * @param options - Requested mode, workspace defaults, and optional test seams.
 * @returns Ready {@link SandboxBackend} instance.
 * @throws {ElysiaError} With `TOOL_SANDBOX_UNAVAILABLE` if isolation is required but unavailable.
 */
export async function createSandboxBackend(
  options?: CreateSandboxBackendOptions,
): Promise<SandboxBackend> {
  const mode = options?.mode ?? SandboxMode.OFF
  const platform = options?.platform ?? process.platform

  if (mode === SandboxMode.OFF) {
    return new DisabledSandboxBackend({
      platform,
      envAllowlist: options?.envAllowlist,
      spawnFn: options?.spawnFn,
    })
  }

  const detection = await probeHostSandbox(options)
  assertSandboxProbeAvailable(detection.probe, mode)
  return detection.backend as SandboxBackend
}
