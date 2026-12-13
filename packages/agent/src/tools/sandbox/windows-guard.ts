import path from 'node:path'
import {
  assertSandboxProbeAvailable,
  buildSanitizedSandboxEnv,
  createSandboxError,
  DEFAULT_SANDBOX_DENIED_PATHS,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  DEFAULT_SANDBOX_FS_ADAPTER,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  defaultSandboxSpawn,
  hasWindowsAlternateDataStream,
  hasWindowsUncOrDevicePrefix,
  isPathInsideDeniedPaths,
  isPathWithinRoot,
  normalizeWindowsComparablePath,
  resolvePathThroughDeepestAncestor,
  resolveValidatedSandboxPaths,
  SandboxProcessTracker,
  type ValidatedSandboxPaths,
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

const WINDOWS_PLATFORM: NodeJS.Platform = 'win32'
const OPTION_ASSIGNMENT_CHAR = '='
const OPTION_PREFIX_CHAR = '-'
const COLON_CHAR = ':'
const BACKSLASH_CHAR = '\\'
const DOUBLE_DASH_SEPARATOR = '--'
const VALUE_OPTION_SKIP_STEP = 2
const SHORT_OPTION_PREFIX_LENGTH = 2
const RG_COMMAND = 'rg'
const RG_PREPROCESSOR_FLAG = '--pre'
const RG_PREPROCESSOR_PREFIX = '--pre='

const TRAILING_DOTS_AND_SPACE_PATTERN = /[.\s]+$/
const SHORT_DRIVE_OPTION_PATTERN = /^-[A-Za-z]([A-Za-z]:[\\/].*)$/
const FLAG_DELIMITER_VALUE_PATTERN = /^--?[A-Za-z][A-Za-z0-9_-]*[:=](.+)$/
const SLASH_OPTION_VALUE_PATTERN = /^\/[A-Za-z][A-Za-z0-9_-]*[:=](.+)$/
const SHORT_ATTACHED_OPTION_PATTERN = /^-[A-Za-z](.+)$/
const WINDOWS_SLASH_SWITCH_PATTERN = /^\/[a-zA-Z?][a-zA-Z0-9_-]*$/
const WINDOWS_UNEXPANDED_ENV_PATTERN = /(?:\$\{?env:|%[A-Za-z_][A-Za-z0-9_()-]*%)/i
const WINDOWS_TILDE_PATH_PATTERN = /^~(?:$|[\\/]|[A-Za-z0-9._-]+[\\/])/

/** Explicit capability limitations reported by {@link WindowsGuardSandboxBackend.probe}. */
export const WINDOWS_GUARD_LIMITATIONS: readonly string[] = Object.freeze([
  'No OS kernel mount or network namespace isolation on Windows without AppContainer/Job Object driver',
  'Enforces realpath/NTFS junction workspace containment, env allowlist stripping, shell:false direct argv, and static read-only command blocking',
])

const SUPPORTED_WINDOWS_MODES: readonly SandboxMode[] = Object.freeze([
  SandboxMode.OFF,
  SandboxMode.READ_ONLY,
  SandboxMode.WORKSPACE_WRITE,
])

const WINDOWS_EXECUTABLE_EXTENSIONS: readonly string[] = Object.freeze([
  '.exe',
  '.cmd',
  '.bat',
  '.com',
  '.ps1',
  '.vbs',
  '.js',
  '.msc',
  '.pif',
])

const SHELL_INJECTION_COMMAND_PATTERN = /[&|;><`\r\n\0]/
const SHELL_OPERATOR_ARG_PATTERN = /(?:&&|\|\||>>|>|<|\||\$\(|`)/
const WINDOWS_PATH_LIKE_PATTERN = /(?:[\\/]|^[A-Za-z]:|\.\.)/
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i
const WINDOWS_ARG_ADS_PATTERN = /(?:^|[\\/])[^\\/:\s"'{}[\]()]+(?::[^\\/:\s"'{}[\]()]+)+$/

const WINDOWS_PRIVILEGED_COMMANDS = new Set<string>([
  'runas',
  'gsudo',
  'sudo',
  'icacls',
  'takeown',
  'cacls',
  'reg',
  'regedit',
  'regsvr32',
  'bcdedit',
  'diskpart',
  'format',
  'netsh',
  'sc',
  'schtasks',
  'wmic',
  'certutil',
  'bitsadmin',
  'mshta',
  'cscript',
  'wscript',
  'rundll32',
])

const POWERSHELL_COMMANDS = new Set<string>(['powershell', 'pwsh'])

const WINDOWS_SHELL_INTERPRETERS = new Set<string>([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'wsl',
])

const WINDOWS_SCRIPT_RUNTIMES = new Set<string>([
  'node',
  'python',
  'python3',
  'py',
  'perl',
  'ruby',
  'php',
  'lua',
  'deno',
  'bun',
  'npx',
  'bunx',
  'tsx',
  'ts-node',
])

const WINDOWS_READONLY_ALLOWED_COMMANDS = new Set<string>([
  'rg',
  'findstr',
  'grep',
  'type',
  'cat',
  'head',
  'tail',
  'wc',
  'dir',
  'ls',
  'tree',
  'where',
  'which',
  'fc',
  'comp',
  'diff',
  'pwd',
  'echo',
  'stat',
  'whoami',
  'hostname',
  'ver',
])

const WINDOWS_READONLY_WRITE_COMMANDS = new Set<string>([
  'del',
  'erase',
  'rm',
  'rmdir',
  'rd',
  'mkdir',
  'md',
  'move',
  'mv',
  'ren',
  'rename',
  'copy',
  'cp',
  'xcopy',
  'robocopy',
  'attrib',
  'mklink',
  'fsutil',
  'touch',
  'tee',
  'truncate',
  'dd',
  'chmod',
  'chown',
  'setx',
])

const WINDOWS_NETWORK_COMMANDS = new Set<string>([
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'ftp',
  'tftp',
  'nc',
  'ncat',
  'netcat',
  'telnet',
  'invoke-webrequest',
  'invoke-restmethod',
])

const GIT_COMMAND = 'git'
const GIT_READONLY_FORBIDDEN_FLAGS = new Set<string>([
  '-c',
  '--config-env',
  '--exec-path',
  '--upload-pack',
  '--receive-pack',
])
const GIT_OPTIONS_WITH_VALUE = new Set<string>([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--list-cmds',
])
const GIT_READONLY_SUBCOMMANDS = new Set<string>([
  'blame',
  'cat-file',
  'check-ignore',
  'describe',
  'diff',
  'grep',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'status',
  'version',
])

const PACKAGE_MANAGER_COMMANDS = new Set<string>(['npm', 'pnpm', 'yarn', 'npx', 'bunx'])
const PACKAGE_RUNNER_COMMANDS = new Set<string>(['npx', 'bunx'])
const PACKAGE_MANAGER_OPTIONS_WITH_VALUE = new Set<string>([
  '-C',
  '-p',
  '-w',
  '--cache',
  '--cwd',
  '--dir',
  '--filter',
  '--package',
  '--prefix',
  '--registry',
  '--userconfig',
  '--workspace',
])
const PACKAGE_MANAGER_NETWORK_SUBCOMMANDS = new Set<string>([
  'install',
  'i',
  'ci',
  'add',
  'update',
  'up',
  'upgrade',
  'dlx',
  'exec',
  'create',
  'publish',
  'login',
])
const PACKAGE_MANAGER_READONLY_SUBCOMMANDS = new Set<string>([
  'audit',
  'bin',
  'explain',
  'info',
  'licenses',
  'list',
  'ls',
  'outdated',
  'ping',
  'prefix',
  'root',
  'show',
  'version',
  'view',
  'whoami',
  'why',
])

const SAFE_INFO_ONLY_FLAGS = new Set<string>(['-v', '-V', '--version', '-h', '--help'])

const POWERSHELL_ENCODED_FLAGS = new Set<string>(['-encodedcommand', '-enc', '-ec', '-e'])

/**
 * Construction options for {@link WindowsGuardSandboxBackend}.
 */
export interface WindowsGuardSandboxOptions {
  /** Default workspace root directory when omitted on individual requests. */
  readonly workspaceRoot?: string
  /** Default network access policy (defaults to `false`). */
  readonly isNetworkAllowed?: boolean
  /**
   * When `true`, fail closed with `TOOL_SANDBOX_UNAVAILABLE` because Windows Guard
   * does not provide OS kernel namespace isolation (`hasKernelIsolation: false`).
   */
  readonly isStrictKernelIsolationRequired?: boolean
  /** Default denied host paths blocked for working directories and command arguments. */
  readonly deniedPaths?: readonly string[]
  /** Custom allowlist of environment variable names preserved for child processes. */
  readonly envAllowlist?: readonly string[]
  /** Injectable platform override for deterministic cross-platform tests. */
  readonly platform?: NodeJS.Platform
  /** Injectable process spawn factory enforcing `shell: false`. */
  readonly spawnFn?: SandboxSpawnFn
  /** Injectable filesystem adapter supporting realpath/junction resolution tests. */
  readonly fsAdapter?: SandboxFsAdapter
}

function stripSingleExecutableExtension(stem: string): string | null {
  for (const ext of WINDOWS_EXECUTABLE_EXTENSIONS) {
    if (stem.endsWith(ext)) {
      return stem.slice(0, -ext.length)
    }
  }
  return null
}

/**
 * Normalize a Windows executable name or path to its lowercase stem while iteratively
 * stripping trailing dots, whitespace, and executable extensions (`.exe`, `.cmd`, `.bat`,
 * `.com`, `.ps1`, `.vbs`, `.js`, `.msc`, `.pif`) to defeat trailing-dot Win32 bypasses.
 *
 * @param command - Raw command token or absolute Windows executable path.
 * @returns Lowercase normalized command stem (e.g. `'C:\\Windows\\System32\\CMD.EXE.'` → `'cmd'`).
 */
export function normalizeWindowsCommandName(command: string): string {
  let stem = path.win32
    .basename(command.trim())
    .toLowerCase()
    .replace(TRAILING_DOTS_AND_SPACE_PATTERN, '')
  while (stem.length > 0) {
    const stripped = stripSingleExecutableExtension(stem)
    if (stripped === null) break
    stem = stripped.replace(TRAILING_DOTS_AND_SPACE_PATTERN, '')
  }
  return stem
}

function isOptionWithValue(arg: string, optionsWithValue: ReadonlySet<string>): boolean {
  if (optionsWithValue.has(arg)) return true
  return arg.startsWith(DOUBLE_DASH_SEPARATOR) && optionsWithValue.has(arg.toLowerCase())
}

function extractSubcommandAfterGlobalOptions(
  args: readonly string[],
  optionsWithValue: ReadonlySet<string>,
): string | undefined {
  let index = 0
  while (index < args.length) {
    const raw = args[index]?.trim() ?? ''
    if (raw === DOUBLE_DASH_SEPARATOR) {
      return args[index + 1]?.trim().toLowerCase()
    }
    if (isOptionWithValue(raw, optionsWithValue)) {
      index += VALUE_OPTION_SKIP_STEP
      continue
    }
    if (raw.startsWith(OPTION_PREFIX_CHAR)) {
      index += 1
      continue
    }
    return raw.toLowerCase()
  }
  return undefined
}

function hasForbiddenGitReadOnlyFlag(args: readonly string[]): boolean {
  for (const rawArg of args) {
    const trimmed = rawArg.trim()
    if (trimmed === DOUBLE_DASH_SEPARATOR) return false
    const eqIndex = trimmed.indexOf(OPTION_ASSIGNMENT_CHAR)
    const flagPart = eqIndex >= 0 ? trimmed.slice(0, eqIndex) : trimmed
    if (
      GIT_READONLY_FORBIDDEN_FLAGS.has(flagPart) ||
      (flagPart.startsWith(DOUBLE_DASH_SEPARATOR) &&
        GIT_READONLY_FORBIDDEN_FLAGS.has(flagPart.toLowerCase())) ||
      (flagPart.startsWith('-c') && flagPart.length > SHORT_OPTION_PREFIX_LENGTH)
    ) {
      return true
    }
  }
  return false
}

function isInfoOnlyInvocation(args: readonly string[]): boolean {
  return args.length > 0 && args.every((arg) => SAFE_INFO_ONLY_FLAGS.has(arg.trim()))
}

function assertReadOnlySubcommandAllowlisted(
  normalizedCommand: string,
  args: readonly string[],
  optionsWithValue: ReadonlySet<string>,
  allowedSubcommands: ReadonlySet<string>,
): void {
  if (isInfoOnlyInvocation(args)) return
  const subcommand = extractSubcommandAfterGlobalOptions(args, optionsWithValue)
  if (subcommand === undefined || !allowedSubcommands.has(subcommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows read-only sandbox blocked non-readonly subcommand "${normalizedCommand} ${subcommand ?? '<none>'}"`,
      { details: { command: normalizedCommand, subcommand, mode: SandboxMode.READ_ONLY } },
    )
  }
}

function assertNoShellOperatorsInArgs(normalizedCommand: string, args: readonly string[]): void {
  for (const arg of args) {
    if (SHELL_OPERATOR_ARG_PATTERN.test(arg)) {
      throw createSandboxError(
        SandboxErrorCode.POLICY_VIOLATION,
        `Windows read-only sandbox blocked shell redirection or chaining operator in argument "${arg}"`,
        { details: { command: normalizedCommand, arg } },
      )
    }
  }
}

function assertSafeRipgrepReadOnlyArgs(args: readonly string[]): void {
  for (const rawArg of args) {
    const trimmed = rawArg.trim().toLowerCase()
    if (trimmed === DOUBLE_DASH_SEPARATOR) return
    if (trimmed === RG_PREPROCESSOR_FLAG || trimmed.startsWith(RG_PREPROCESSOR_PREFIX)) {
      throw createSandboxError(
        SandboxErrorCode.POLICY_VIOLATION,
        'Windows read-only sandbox blocked ripgrep --pre command execution flag',
        { details: { command: RG_COMMAND, arg: rawArg, mode: SandboxMode.READ_ONLY } },
      )
    }
  }
}

function assertReadOnlyGitCommand(args: readonly string[]): void {
  if (hasForbiddenGitReadOnlyFlag(args)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      'Windows read-only sandbox blocked git config/exec-path override flags',
      { details: { command: GIT_COMMAND, mode: SandboxMode.READ_ONLY } },
    )
  }
  assertReadOnlySubcommandAllowlisted(
    GIT_COMMAND,
    args,
    GIT_OPTIONS_WITH_VALUE,
    GIT_READONLY_SUBCOMMANDS,
  )
}

function assertReadOnlyWindowsPolicy(normalizedCommand: string, args: readonly string[]): void {
  if (WINDOWS_SCRIPT_RUNTIMES.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows read-only sandbox blocked script runtime "${normalizedCommand}"`,
      { details: { command: normalizedCommand, mode: SandboxMode.READ_ONLY } },
    )
  }
  if (WINDOWS_READONLY_WRITE_COMMANDS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows read-only sandbox blocked write command "${normalizedCommand}"`,
      { details: { command: normalizedCommand, mode: SandboxMode.READ_ONLY } },
    )
  }

  assertNoShellOperatorsInArgs(normalizedCommand, args)

  if (normalizedCommand === GIT_COMMAND) {
    assertReadOnlyGitCommand(args)
    return
  }

  if (PACKAGE_MANAGER_COMMANDS.has(normalizedCommand)) {
    assertReadOnlySubcommandAllowlisted(
      normalizedCommand,
      args,
      PACKAGE_MANAGER_OPTIONS_WITH_VALUE,
      PACKAGE_MANAGER_READONLY_SUBCOMMANDS,
    )
    return
  }

  if (normalizedCommand === RG_COMMAND) {
    assertSafeRipgrepReadOnlyArgs(args)
    return
  }

  if (!WINDOWS_READONLY_ALLOWED_COMMANDS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows read-only sandbox blocked non-allowlisted command "${normalizedCommand}"`,
      { details: { command: normalizedCommand, mode: SandboxMode.READ_ONLY } },
    )
  }
}

function assertWorkspaceWritePackageManagerPolicy(
  normalizedCommand: string,
  args: readonly string[],
  isNetworkAllowed: boolean,
): void {
  if (isNetworkAllowed || !PACKAGE_MANAGER_COMMANDS.has(normalizedCommand)) return
  if (PACKAGE_RUNNER_COMMANDS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox blocked package runner "${normalizedCommand}" while network is disabled`,
      { details: { command: normalizedCommand, mode: SandboxMode.WORKSPACE_WRITE } },
    )
  }
  const subcommand = extractSubcommandAfterGlobalOptions(args, PACKAGE_MANAGER_OPTIONS_WITH_VALUE)
  if (subcommand !== undefined && PACKAGE_MANAGER_NETWORK_SUBCOMMANDS.has(subcommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox blocked network package manager subcommand "${normalizedCommand} ${subcommand}" while network is disabled`,
      { details: { command: normalizedCommand, subcommand, mode: SandboxMode.WORKSPACE_WRITE } },
    )
  }
}

function assertNoPowerShellEncodedFlags(normalizedCommand: string, args: readonly string[]): void {
  if (!POWERSHELL_COMMANDS.has(normalizedCommand)) return
  for (const arg of args) {
    if (POWERSHELL_ENCODED_FLAGS.has(arg.trim().toLowerCase())) {
      throw createSandboxError(
        SandboxErrorCode.POLICY_VIOLATION,
        `Windows sandbox blocked obfuscated PowerShell encoded command flag "${arg}"`,
        { details: { command: normalizedCommand, arg } },
      )
    }
  }
}

/**
 * Statically verify that a Windows command and argument vector comply with `read-only` or
 * `workspace-write` guard rules (blocking shell injection, shell interpreters, privilege
 * escalation, encoded PowerShell payloads, unauthorized network binaries/package runners,
 * and non-allowlisted read-only commands).
 *
 * @param params - Command, argument array, active mode, and network flag.
 * @throws {ElysiaError} With `TOOL_SANDBOX_POLICY_VIOLATION` on any policy breach.
 */
export function assertWindowsCommandAllowed(params: {
  readonly command: string
  readonly args: readonly string[]
  readonly mode: Exclude<SandboxMode, typeof SandboxMode.OFF>
  readonly isNetworkAllowed: boolean
}): void {
  if (SHELL_INJECTION_COMMAND_PATTERN.test(params.command)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox rejected command containing shell metacharacters: "${params.command}"`,
      { details: { command: params.command } },
    )
  }

  const normalizedCommand = normalizeWindowsCommandName(params.command)
  assertNoPowerShellEncodedFlags(normalizedCommand, params.args)

  if (WINDOWS_PRIVILEGED_COMMANDS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox blocked privileged system command "${normalizedCommand}"`,
      { details: { command: normalizedCommand } },
    )
  }
  if (WINDOWS_SHELL_INTERPRETERS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox blocked shell interpreter "${normalizedCommand}"`,
      { details: { command: normalizedCommand, mode: params.mode } },
    )
  }
  if (!params.isNetworkAllowed && WINDOWS_NETWORK_COMMANDS.has(normalizedCommand)) {
    throw createSandboxError(
      SandboxErrorCode.POLICY_VIOLATION,
      `Windows sandbox blocked network command "${normalizedCommand}" while network is disabled`,
      { details: { command: normalizedCommand } },
    )
  }

  if (params.mode === SandboxMode.READ_ONLY) {
    assertReadOnlyWindowsPolicy(normalizedCommand, params.args)
    return
  }
  assertWorkspaceWritePackageManagerPolicy(normalizedCommand, params.args, params.isNetworkAllowed)
}

function isWindowsSlashSwitch(arg: string): boolean {
  return (
    WINDOWS_SLASH_SWITCH_PATTERN.test(arg) &&
    !arg.includes(COLON_CHAR) &&
    !arg.includes(BACKSLASH_CHAR)
  )
}

function assertNoUnexpandedEnvOrTilde(value: string, label: string): void {
  if (WINDOWS_UNEXPANDED_ENV_PATTERN.test(value) || WINDOWS_TILDE_PATH_PATTERN.test(value)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Windows sandbox rejected unexpanded environment variable or tilde path in ${label} "${value}"`,
      { details: { label, value } },
    )
  }
}

function extractPathCandidateFromArg(rawArg: string): string | null {
  const trimmed = rawArg.trim()
  if (trimmed.length === 0) return null
  if (!trimmed.startsWith(OPTION_PREFIX_CHAR)) {
    const slashMatch = SLASH_OPTION_VALUE_PATTERN.exec(trimmed)
    if (slashMatch?.[1]) {
      const value = slashMatch[1].trim()
      return value.length > 0 ? value : null
    }
    return isWindowsSlashSwitch(trimmed) ? null : trimmed
  }

  const shortDriveMatch = SHORT_DRIVE_OPTION_PATTERN.exec(trimmed)
  if (shortDriveMatch?.[1]) {
    return shortDriveMatch[1].trim()
  }
  const delimitedMatch = FLAG_DELIMITER_VALUE_PATTERN.exec(trimmed)
  if (delimitedMatch?.[1]) {
    const value = delimitedMatch[1].trim()
    return value.length > 0 ? value : null
  }
  if (!trimmed.startsWith(DOUBLE_DASH_SEPARATOR)) {
    const shortMatch = SHORT_ATTACHED_OPTION_PATTERN.exec(trimmed)
    if (shortMatch?.[1]) {
      const value = shortMatch[1].trim()
      return value.length > 0 ? value : null
    }
  }
  return null
}

function hasWindowsArgAlternateDataStream(candidate: string): boolean {
  if (URL_SCHEME_PATTERN.test(candidate)) return false
  return hasWindowsAlternateDataStream(candidate) && WINDOWS_ARG_ADS_PATTERN.test(candidate)
}

function assertCanonicalWindowsPathSafe(
  candidate: string,
  canonicalPath: string,
  validatedPaths: ValidatedSandboxPaths,
): void {
  if (!isPathWithinRoot(canonicalPath, validatedPaths.resolvedWorkspaceRoot, WINDOWS_PLATFORM)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Windows sandbox argument "${candidate}" resolves outside workspaceRoot "${validatedPaths.resolvedWorkspaceRoot}"`,
      {
        details: {
          candidate,
          canonicalPath,
          workspaceRoot: validatedPaths.resolvedWorkspaceRoot,
        },
      },
    )
  }
  if (
    isPathInsideDeniedPaths(canonicalPath, validatedPaths.resolvedDeniedPaths, WINDOWS_PLATFORM)
  ) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Windows sandbox argument "${candidate}" targets a denied host path`,
      { details: { candidate, canonicalPath } },
    )
  }
}

async function validateSingleWindowsArgPath(
  candidate: string,
  validatedPaths: ValidatedSandboxPaths,
  fsAdapter: SandboxFsAdapter,
  label = 'argument',
): Promise<void> {
  assertNoUnexpandedEnvOrTilde(candidate, label)
  if (hasWindowsUncOrDevicePrefix(candidate) || hasWindowsArgAlternateDataStream(candidate)) {
    throw createSandboxError(
      SandboxErrorCode.PATH_VIOLATION,
      `Windows sandbox rejected UNC/device prefix or NTFS alternate data stream ${label} "${candidate}"`,
      { details: { label, candidate } },
    )
  }

  const isPosixHostPath =
    process.platform !== WINDOWS_PLATFORM && validatedPaths.resolvedCwd.startsWith('/')
  const effectivePlatform: NodeJS.Platform = isPosixHostPath ? process.platform : WINDOWS_PLATFORM
  const resolveCandidateLogical = (raw: string): string => {
    if (isPosixHostPath) {
      const posixRaw = raw.replaceAll(BACKSLASH_CHAR, '/')
      return path.posix.isAbsolute(posixRaw)
        ? path.posix.normalize(posixRaw)
        : path.posix.resolve(validatedPaths.resolvedCwd, posixRaw)
    }
    return path.win32.isAbsolute(raw)
      ? path.win32.normalize(raw)
      : path.win32.resolve(validatedPaths.resolvedCwd, raw)
  }

  if (WINDOWS_PATH_LIKE_PATTERN.test(candidate)) {
    const logicalPath = resolveCandidateLogical(candidate)
    // Check both raw logical path and Win32-canonicalized path (stripping trailing dots/spaces per segment)
    // so directory tricks like `data.\webui-auth.json.` resolve through the real `data` ancestor.
    const canonicalPath = await resolvePathThroughDeepestAncestor(
      logicalPath,
      fsAdapter,
      effectivePlatform,
    )
    assertCanonicalWindowsPathSafe(candidate, canonicalPath, validatedPaths)

    if (!isPosixHostPath) {
      const winCanonicalLogical = normalizeWindowsComparablePath(logicalPath)
      if (winCanonicalLogical !== logicalPath.toLowerCase()) {
        const strippedCanonical = await resolvePathThroughDeepestAncestor(
          winCanonicalLogical,
          fsAdapter,
          WINDOWS_PLATFORM,
        )
        assertCanonicalWindowsPathSafe(candidate, strippedCanonical, validatedPaths)
      }
    }
    return
  }

  // Probe bare tokens (and their Win32 trailing-dot/space stripped form) inside cwd so bare filenames
  // like `webui-auth.json.` or junctions cannot escape workspaceRoot or touch denied files.
  const bareLogical = resolveCandidateLogical(candidate)
  const bareStripped = isPosixHostPath ? bareLogical : normalizeWindowsComparablePath(bareLogical)
  assertCanonicalWindowsPathSafe(candidate, bareStripped, validatedPaths)
  let bareCanonical: string
  try {
    bareCanonical = await fsAdapter.realpath(bareLogical)
  } catch {
    try {
      bareCanonical = await fsAdapter.realpath(bareStripped)
    } catch {
      return
    }
  }
  assertCanonicalWindowsPathSafe(candidate, bareCanonical, validatedPaths)
}

async function validateWindowsCommandPath(
  command: string,
  validatedPaths: ValidatedSandboxPaths,
  fsAdapter: SandboxFsAdapter,
): Promise<void> {
  const trimmed = command.trim()
  await validateSingleWindowsArgPath(trimmed, validatedPaths, fsAdapter, 'command')
}

/**
 * Inspect path-like command arguments to block relative traversal (`..`), cross-drive paths,
 * unexpanded env/tilde paths, NTFS symbolic links / junctions escaping `workspaceRoot`, ADS
 * streams, and denied paths.
 *
 * @param args - Positional arguments passed to the target executable.
 * @param validatedPaths - Canonical workspace root, cwd, and denied paths.
 * @param fsAdapter - Filesystem adapter used to expand symlinks and NTFS junctions.
 */
export async function validateWindowsArgumentPaths(
  args: readonly string[],
  validatedPaths: ValidatedSandboxPaths,
  fsAdapter: SandboxFsAdapter,
): Promise<void> {
  for (const rawArg of args) {
    assertNoUnexpandedEnvOrTilde(rawArg.trim(), 'argument')
    const candidate = extractPathCandidateFromArg(rawArg)
    if (candidate === null) continue
    await validateSingleWindowsArgPath(candidate, validatedPaths, fsAdapter)
  }
}

/**
 * Windows guarded sandbox backend providing realpath/NTFS junction containment, strict
 * environment allowlist stripping, `shell: false` direct argv invocation, and static
 * command/read-only analysis while explicitly reporting its non-kernel capability boundary.
 */
export class WindowsGuardSandboxBackend implements SandboxBackend {
  /** Stable backend identifier (`'windows-guard'`). */
  readonly id = SandboxBackendId.WINDOWS_GUARD

  readonly #workspaceRoot: string | undefined
  readonly #isNetworkAllowed: boolean
  readonly #isStrictKernelIsolationRequired: boolean
  readonly #deniedPaths: readonly string[]
  readonly #envAllowlist: readonly string[]
  readonly #platform: NodeJS.Platform
  readonly #fsAdapter: SandboxFsAdapter
  readonly #tracker: SandboxProcessTracker

  /**
   * Construct a {@link WindowsGuardSandboxBackend}.
   *
   * @param options - Optional workspace root, strict kernel-isolation policy, and test seams.
   */
  constructor(options?: WindowsGuardSandboxOptions) {
    const spawnFn = options?.spawnFn ?? defaultSandboxSpawn
    this.#workspaceRoot = options?.workspaceRoot
    this.#isNetworkAllowed = options?.isNetworkAllowed ?? false
    this.#isStrictKernelIsolationRequired = options?.isStrictKernelIsolationRequired ?? false
    this.#deniedPaths = options?.deniedPaths ?? DEFAULT_SANDBOX_DENIED_PATHS
    this.#envAllowlist = options?.envAllowlist ?? DEFAULT_SANDBOX_ENV_ALLOWLIST
    this.#platform = options?.platform ?? process.platform
    this.#fsAdapter = options?.fsAdapter ?? DEFAULT_SANDBOX_FS_ADAPTER
    this.#tracker = new SandboxProcessTracker(spawnFn)
  }

  /**
   * Return `true` when running on Windows and strict kernel-only isolation is not demanded.
   */
  async isAvailable(): Promise<boolean> {
    const result = await this.probe()
    return result.isAvailable
  }

  /**
   * Report host Windows guard readiness and explicit non-kernel capability limitations.
   *
   * @returns Detailed {@link SandboxProbeResult} with `hasKernelIsolation: false`.
   */
  async probe(): Promise<SandboxProbeResult> {
    if (this.#platform !== WINDOWS_PLATFORM) {
      return Object.freeze({
        backendId: this.id,
        platform: this.#platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: Object.freeze([]),
        limitations: WINDOWS_GUARD_LIMITATIONS,
        reason: `Windows guard sandbox requires win32; host platform is "${this.#platform}"`,
      })
    }

    if (this.#isStrictKernelIsolationRequired) {
      return Object.freeze({
        backendId: this.id,
        platform: this.#platform,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: Object.freeze([]),
        limitations: WINDOWS_GUARD_LIMITATIONS,
        reason:
          'Windows host lacks full OS kernel sandbox isolation and strict kernel isolation is required',
      })
    }

    return Object.freeze({
      backendId: this.id,
      platform: this.#platform,
      isAvailable: true,
      hasKernelIsolation: false,
      supportedModes: SUPPORTED_WINDOWS_MODES,
      limitations: WINDOWS_GUARD_LIMITATIONS,
    })
  }

  /**
   * Execute a command with `shell: false`, sanitized env, realpath/junction containment,
   * and static read-only / privilege-escalation command checks.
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
      platform: WINDOWS_PLATFORM,
    })

    assertWindowsCommandAllowed({
      command: request.command,
      args: request.args,
      mode,
      isNetworkAllowed: request.isNetworkAllowed ?? this.#isNetworkAllowed,
    })
    await validateWindowsCommandPath(request.command, validatedPaths, this.#fsAdapter)
    await validateWindowsArgumentPaths(request.args, validatedPaths, this.#fsAdapter)

    return this.#tracker.runProcess({
      command: request.command,
      args: request.args,
      cwd: validatedPaths.resolvedCwd,
      env: sanitizedEnv,
      signal: request.signal,
      maxOutputBytes,
    })
  }

  /**
   * Terminate all active child processes tracked by this backend.
   *
   * @param graceMs - Graceful `SIGTERM` wait window before `SIGKILL` escalation.
   */
  killAllActiveProcesses(graceMs?: number): Promise<void> {
    return this.#tracker.killAllActiveProcesses(graceMs)
  }
}
