import type { ChildProcess } from 'node:child_process'
import { SandboxMode } from '../types.ts'

export { SandboxMode }

/**
 * Canonical error codes emitted by the OS sandbox subsystem and G3/G4 escalation flow.
 */
export const SandboxErrorCode = {
  /** Required OS sandbox backend is unavailable on the host (Fail-Closed). */
  UNAVAILABLE: 'TOOL_SANDBOX_UNAVAILABLE',
  /** Target working directory or argument path escaped workspace or touched a denied path. */
  PATH_VIOLATION: 'TOOL_SANDBOX_PATH_VIOLATION',
  /** Command or invocation violated active sandbox mode security policy. */
  POLICY_VIOLATION: 'TOOL_SANDBOX_POLICY_VIOLATION',
  /** Sandbox configuration or execution request contained malformed parameters. */
  INVALID_CONFIG: 'TOOL_SANDBOX_INVALID_CONFIG',
  /** Sandboxed child process failed to spawn or terminated abnormally. */
  EXECUTION_FAILED: 'TOOL_SANDBOX_EXECUTION_FAILED',
  /** Single-use sandbox escalation request was denied by policy or G3 approver. */
  APPROVAL_DENIED: 'TOOL_APPROVAL_DENIED',
  /** Single-use sandbox escalation G3 approval expired before human resolution. */
  APPROVAL_TIMEOUT: 'TOOL_APPROVAL_TIMEOUT',
} as const

/** Union of valid {@link SandboxErrorCode} string values. */
export type SandboxErrorCode = (typeof SandboxErrorCode)[keyof typeof SandboxErrorCode]

/**
 * Stable identifiers for built-in {@link SandboxBackend} implementations.
 */
export const SandboxBackendId = {
  OFF: 'off',
  LINUX_BWRAP: 'linux-bwrap',
  MACOS_SEATBELT: 'macos-seatbelt',
  WINDOWS_GUARD: 'windows-guard',
  UNSUPPORTED: 'unsupported',
} as const

/** Union of valid {@link SandboxBackendId} string values. */
export type SandboxBackendId = (typeof SandboxBackendId)[keyof typeof SandboxBackendId]

/**
 * Single-use escalation justification submitted when a tool asks to bypass sandbox restrictions.
 *
 * Always forces G3 human approval via `ApprovalBroker`; never grants permanent bypass.
 */
export interface SandboxEscalationJustification {
  /** Non-empty human-auditable rationale displayed on the G3 approval request. */
  readonly justification: string
}

/**
 * Declarative OS sandbox policy enforced across G3 and G4 of {@link FiveGateToolPipeline}.
 */
export interface SandboxPolicy {
  /** Isolation tier enforced for tool execution (`off`, `read-only`, or `workspace-write`). */
  readonly mode: SandboxMode
  /** Authorized workspace root directory for filesystem containment. */
  readonly workspaceRoot?: string
  /** Whether outbound network access is allowed inside the sandbox (default `false`). */
  readonly isNetworkAllowed?: boolean
  /** Whether single-use escalation requests may enter G3 human approval (default `true`). */
  readonly isEscalationApprovalAllowed?: boolean
  /** Relative or absolute host paths explicitly blocked even inside `workspaceRoot`. */
  readonly deniedPaths?: readonly string[]
}

/**
 * Parameters describing a single command invocation executed through a {@link SandboxBackend}.
 */
export interface SandboxExecRequest {
  /** Executable name or path invoked directly without a shell wrapper. */
  readonly command: string
  /** Positional argument vector passed verbatim to the child process. */
  readonly args: readonly string[]
  /** Working directory for the child process (must reside inside `workspaceRoot`). */
  readonly cwd: string
  /** Sandbox isolation tier applied to this execution. */
  readonly mode: SandboxMode
  /** Candidate environment map filtered strictly through the backend allowlist. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Unswallowable cancellation / timeout signal bound to the child process lifecycle. */
  readonly signal: AbortSignal
  /** Optional workspace root override (defaults to backend `workspaceRoot` or `cwd`). */
  readonly workspaceRoot?: string
  /** Whether outbound network access is enabled for this call (defaults to backend setting). */
  readonly isNetworkAllowed?: boolean
  /** Optional additional host paths masked or rejected for this call. */
  readonly deniedPaths?: readonly string[]
  /** Maximum UTF-8 byte length buffered for each of `stdout` and `stderr`. */
  readonly maxOutputBytes?: number
}

/**
 * Captured outcome from executing a process inside a {@link SandboxBackend}.
 */
export interface SandboxExecResult {
  /** Numeric process exit code (`0` indicates success). */
  readonly exitCode: number
  /** Captured UTF-8 standard output (possibly truncated to `maxOutputBytes`). */
  readonly stdout: string
  /** Captured UTF-8 standard error (possibly truncated to `maxOutputBytes`). */
  readonly stderr: string
  /** Termination signal when the process exited due to a signal, otherwise `null`. */
  readonly signalCode: NodeJS.Signals | null
  /** Whether either `stdout` or `stderr` exceeded the output capture cap. */
  readonly isOutputTruncated: boolean
}

/**
 * Structured host capability probe report produced by a {@link SandboxBackend}.
 */
export interface SandboxProbeResult {
  /** Identifier of the probed sandbox backend. */
  readonly backendId: string
  /** Target OS platform evaluated by the probe. */
  readonly platform: NodeJS.Platform
  /** Whether this backend can enforce sandboxed execution on the current host. */
  readonly isAvailable: boolean
  /** Whether isolation is enforced at the OS kernel level (namespaces / Seatbelt). */
  readonly hasKernelIsolation: boolean
  /** Sandbox modes supported by this backend when available. */
  readonly supportedModes: readonly SandboxMode[]
  /** Explicit capability limitations reported for operator transparency. */
  readonly limitations: readonly string[]
  /** Human-readable diagnostic explaining unavailability when `isAvailable` is `false`. */
  readonly reason?: string
  /** Resolved sandbox wrapper binary path when backed by an external OS tool. */
  readonly binaryPath?: string
}

/**
 * Strictly typed spawn options enforcing `shell: false` across all sandbox backends.
 */
export interface SandboxSpawnOptions {
  /** Validated working directory passed to `child_process.spawn`. */
  readonly cwd: string
  /** Allowlist-sanitized environment variables passed to the child process. */
  readonly env: NodeJS.ProcessEnv
  /** Standard I/O configuration with closed stdin and piped stdout/stderr. */
  readonly stdio: ['ignore', 'pipe', 'pipe']
  /** Always `false` to prevent shell metacharacter injection. */
  readonly shell: false
  /** Always `true` to hide console windows on Windows hosts. */
  readonly windowsHide: true
  /** Spawns child into its own POSIX process group so `-pgid` kills entire process trees. */
  readonly detached?: boolean
}

/** Injectable child process spawn factory enabling deterministic cross-platform tests. */
export type SandboxSpawnFn = (
  command: string,
  args: readonly string[],
  options: SandboxSpawnOptions,
) => ChildProcess

/**
 * Outcome returned by a {@link SandboxBinaryProbeFn} checking for an OS sandbox binary.
 */
export interface SandboxBinaryProbeResult {
  /** Whether the sandbox binary was found and responded cleanly. */
  readonly isFound: boolean
  /** Executable path or binary name verified by the probe. */
  readonly binaryPath?: string
  /** Optional version or probe stdout captured during verification. */
  readonly versionOutput?: string
  /** Human-readable diagnostic when `isFound` is `false`. */
  readonly reason?: string
}

/** Injectable binary availability probe used by `bwrap` and `sandbox-exec` backends. */
export type SandboxBinaryProbeFn = (
  binary: string,
  args: readonly string[],
) => Promise<SandboxBinaryProbeResult>

/** Injectable filesystem adapter enabling deterministic POSIX/Windows path containment tests. */
export interface SandboxFsAdapter {
  /** Resolve canonical absolute path following all symlinks and NTFS junctions. */
  realpath(targetPath: string): Promise<string>
}

/**
 * Platform-abstract OS sandbox execution contract (doc 433 §4).
 */
export interface SandboxBackend {
  /** Stable backend identifier (e.g. `linux-bwrap`, `macos-seatbelt`, `windows-guard`). */
  readonly id: string
  /** Report whether this backend is ready to enforce isolation on the current host. */
  isAvailable(): Promise<boolean>
  /** Optional detailed capability and limitation report for diagnostics and startup checks. */
  probe?(): Promise<SandboxProbeResult>
  /** Execute a command inside the configured sandbox tier. */
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>
  /** Terminate all active child processes tracked by this backend (`SIGTERM` → `SIGKILL`). */
  killAllActiveProcesses?(graceMs?: number): Promise<void>
}
