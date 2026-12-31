/**
 * Optional OS sandbox backends (`linux-bwrap`, `macos-seatbelt`, `windows-guard`) and
 * Fail-Closed factory for `@elysia-ai/agent` tool execution (doc 433 §3.5).
 */

export {
  type CreateSandboxBackendOptions,
  createSandboxBackend,
  DisabledSandboxBackend,
  probeHostSandbox,
  type SandboxDetectionResult,
} from './factory.ts'
export { HostDirectSandboxBackend, type HostDirectSandboxOptions } from './host-direct.ts'
export {
  buildBwrapArgs,
  DEFAULT_BWRAP_BINARY,
  type LinuxBwrapArgsInput,
  LinuxBwrapSandboxBackend,
  type LinuxBwrapSandboxOptions,
} from './linux-bwrap.ts'
export {
  buildSeatbeltProfile,
  DEFAULT_SEATBELT_BINARY,
  escapeSeatbeltString,
  MacosSeatbeltSandboxBackend,
  type MacosSeatbeltSandboxOptions,
  type SeatbeltProfileOptions,
} from './macos-seatbelt.ts'
export {
  assertSandboxProbeAvailable,
  buildSanitizedSandboxEnv,
  createBinaryProbeFromSpawn,
  createSandboxError,
  DEFAULT_SANDBOX_DENIED_PATHS,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  DEFAULT_SANDBOX_FS_ADAPTER,
  DEFAULT_SANDBOX_KILL_GRACE_MS,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  defaultSandboxSpawn,
  getSandboxPathModule,
  hasWindowsAlternateDataStream,
  hasWindowsUncOrDevicePrefix,
  isPathInsideDeniedPaths,
  isPathWithinRoot,
  probeSandboxBinary,
  resolvePathThroughDeepestAncestor,
  resolveValidatedSandboxPaths,
  type SandboxProcessGroupKillFn,
  SandboxProcessTracker,
  type SandboxProcessTrackerOptions,
  type SandboxTaskkillSpawnFn,
  type ValidatedSandboxPaths,
  validateSandboxExecRequest,
} from './shared.ts'
export {
  type SandboxBackend,
  SandboxBackendId,
  type SandboxBinaryProbeFn,
  type SandboxBinaryProbeResult,
  SandboxErrorCode,
  type SandboxEscalationJustification,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxPolicy,
  type SandboxProbeResult,
  type SandboxSpawnFn,
  type SandboxSpawnOptions,
} from './types.ts'
export {
  assertWindowsCommandAllowed,
  normalizeWindowsCommandName,
  validateWindowsArgumentPaths,
  WINDOWS_GUARD_LIMITATIONS,
  WindowsGuardSandboxBackend,
  type WindowsGuardSandboxOptions,
} from './windows-guard.ts'
