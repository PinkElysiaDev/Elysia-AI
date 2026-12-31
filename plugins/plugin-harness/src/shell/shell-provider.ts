import fs from 'node:fs'
import path from 'node:path'
import type { WindowsShellPreference } from '../config.ts'

/** Dialect identifier for the resolved shell executable. */
export type ShellDialect = 'pwsh' | 'bash'

/** Resolved shell executable descriptor used to name and invoke the shell tool. */
export interface ResolvedShellSpec {
  /** Model-facing tool name matching actual shell dialect (`'pwsh'` or `'bash'`). */
  readonly toolName: ShellDialect
  /** Concrete executable path or command name to spawn. */
  readonly executable: string
  /** Whether the underlying binary is PowerShell (`pwsh` / `powershell`). */
  readonly isPowerShell: boolean
  /** Human-readable shell label for diagnostics and prompt guidance. */
  readonly label: string
}

const IS_WINDOWS = process.platform === 'win32'
const PATH_LIST_SEPARATOR = IS_WINDOWS ? ';' : ':'
const DEFAULT_SYSTEM_ROOT = 'C:\\Windows'
const POWERSHELL_EXE_FALLBACK = 'powershell.exe'
const POSIX_BASH_PATH = '/bin/bash'
const POSIX_SH_PATH = '/bin/sh'
const BASH_COMMAND_FLAG = '-c'
const LABEL_PWSH_7 = 'PowerShell 7+'
const LABEL_WIN_POWERSHELL = 'Windows PowerShell 5.1'
const LABEL_WIN_POWERSHELL_FALLBACK = 'Windows PowerShell'
const LABEL_GIT_BASH = 'Git Bash'

const WINDOWS_GIT_BASH_CANDIDATES: readonly string[] = Object.freeze([
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
])

const POWERSHELL_BASE_ARGS: readonly string[] = Object.freeze([
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
])

function isExistingFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function createPowerShellSpec(executable: string, label: string): ResolvedShellSpec {
  return { toolName: 'pwsh', executable, isPowerShell: true, label }
}

function createBashSpec(executable: string, label: string): ResolvedShellSpec {
  return { toolName: 'bash', executable, isPowerShell: false, label }
}

function findExecutableInPath(binaryNames: readonly string[]): string | null {
  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(PATH_LIST_SEPARATOR).filter((dir) => dir.length > 0)

  for (const name of binaryNames) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name)
      if (isExistingFileSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

function findGitBashOnWindows(): string | null {
  for (const candidate of WINDOWS_GIT_BASH_CANDIDATES) {
    if (isExistingFileSync(candidate)) {
      return candidate
    }
  }
  return findExecutableInPath(['bash.exe'])
}

function resolveWindowsShell(preference: WindowsShellPreference): ResolvedShellSpec {
  const pwshPath = findExecutableInPath(['pwsh.exe'])
  const winPowerShellPath =
    findExecutableInPath([POWERSHELL_EXE_FALLBACK]) ??
    path.join(
      process.env.SystemRoot ?? DEFAULT_SYSTEM_ROOT,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      POWERSHELL_EXE_FALLBACK,
    )
  const gitBashPath = findGitBashOnWindows()

  if (preference === 'bash' && gitBashPath !== null) {
    return createBashSpec(gitBashPath, LABEL_GIT_BASH)
  }
  if (preference === 'pwsh' && pwshPath !== null) {
    return createPowerShellSpec(pwshPath, LABEL_PWSH_7)
  }
  if (preference === 'powershell') {
    return createPowerShellSpec(winPowerShellPath, LABEL_WIN_POWERSHELL)
  }

  // Auto order: pwsh.exe -> powershell.exe -> Git bash.exe
  if (pwshPath !== null) {
    return createPowerShellSpec(pwshPath, LABEL_PWSH_7)
  }
  if (fs.existsSync(winPowerShellPath)) {
    return createPowerShellSpec(winPowerShellPath, LABEL_WIN_POWERSHELL)
  }
  if (gitBashPath !== null) {
    return createBashSpec(gitBashPath, LABEL_GIT_BASH)
  }
  return createPowerShellSpec(POWERSHELL_EXE_FALLBACK, LABEL_WIN_POWERSHELL_FALLBACK)
}

function resolvePosixShell(): ResolvedShellSpec {
  const envShell = process.env.SHELL ?? ''
  if ((envShell.endsWith('/bash') || envShell.endsWith('/sh')) && fs.existsSync(envShell)) {
    return createBashSpec(envShell, path.basename(envShell))
  }
  if (fs.existsSync(POSIX_BASH_PATH)) {
    return createBashSpec(POSIX_BASH_PATH, 'bash')
  }
  return createBashSpec(POSIX_SH_PATH, 'sh')
}

/**
 * Detect the best available shell executable for the host OS and preference.
 */
export function resolveHostShell(preference: WindowsShellPreference): ResolvedShellSpec {
  return IS_WINDOWS ? resolveWindowsShell(preference) : resolvePosixShell()
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''")
}

function escapeBashSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''")
}

/**
 * Build spawn arguments for executing `command` while optionally capturing the
 * post-command physical `cwd` into `cwdSentinelPath` and preserving exit codes.
 */
export function buildShellInvocationArgs(
  shell: ResolvedShellSpec,
  command: string,
  cwdSentinelPath?: string,
): readonly string[] {
  if (shell.isPowerShell) {
    if (cwdSentinelPath === undefined) {
      return [...POWERSHELL_BASE_ARGS, command]
    }
    const escapedSentinel = escapePowerShellSingleQuoted(cwdSentinelPath)
    const wrapped = [
      '$__elysia_exit = 0',
      'try {',
      `  & { ${command}\n }`,
      '  if ($null -ne $LASTEXITCODE) { $__elysia_exit = [int]$LASTEXITCODE } elseif (-not $?) { $__elysia_exit = 1 }',
      '} catch {',
      '  Write-Error $_',
      '  $__elysia_exit = 1',
      '} finally {',
      `  try { (Get-Location).Path | Set-Content -LiteralPath '${escapedSentinel}' -NoNewline -Encoding UTF8 } catch {}`,
      '}',
      'exit $__elysia_exit',
    ].join('\n')
    return [...POWERSHELL_BASE_ARGS, wrapped]
  }

  if (cwdSentinelPath === undefined) {
    return [BASH_COMMAND_FLAG, command]
  }
  const escapedSentinel = escapeBashSingleQuoted(cwdSentinelPath)
  const wrapped = `trap '__elysia_exit=$?; pwd -P > '''${escapedSentinel}''' 2>/dev/null || true; exit $__elysia_exit' EXIT\n${command}`
  return [BASH_COMMAND_FLAG, wrapped]
}
