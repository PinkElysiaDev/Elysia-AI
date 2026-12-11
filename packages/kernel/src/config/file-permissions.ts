/**
 * Cross-platform owner-only file permission enforcement and auditing (`R2-N2`).
 *
 * - On POSIX platforms: enforces and verifies mode `0o600` (no group/other permission bits).
 * - On Windows (`win32`): strips inherited ACEs via locale-independent SID-based `icacls`
 *   (`/inheritance:r /grant:r *<userSid>:(F) /grant:r *S-1-5-18:(F)`) and audits live NTFS
 *   ACLs for inherited or non-owner principals (`Everyone`, `Users`, `Authenticated Users`, etc.).
 */

import { execFile as execFileCallback } from 'node:child_process'
import { chmod, stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)

/** Owner read/write-only POSIX file mode (`0600`). */
export const OWNER_ONLY_POSIX_MODE = 0o600

const POSIX_GROUP_OTHER_MASK = 0o077
const POSIX_MODE_BITS_MASK = 0o777
const OCTAL_RADIX = 8
const OCTAL_MODE_PAD_LENGTH = 4
const WIN32_PLATFORM = 'win32'
const ENOENT_ERRNO = 'ENOENT'
const SYSTEM_WELL_KNOWN_SID = 'S-1-5-18'
const ACL_COMMAND_TIMEOUT_MS = 10_000
const SID_PATTERN = /^S-\d-\d+(?:-\d+)+$/i
const INHERITED_ACE_MARKER = '(I)'

const ALLOWED_WINDOWS_SYSTEM_PRINCIPALS: ReadonlySet<string> = new Set([
  'nt authority\\system',
  'system',
  's-1-5-18',
  '*s-1-5-18',
])

/** Injectable subprocess executor matching `node:child_process.execFile` (promisified). */
export type FilePermissionExecFn = (
  file: string,
  args: readonly string[],
  options: { readonly timeout?: number; readonly windowsHide?: boolean },
) => Promise<{ readonly stdout: string; readonly stderr: string }>

/** Optional overrides accepted by owner-only permission helpers. */
export interface FilePermissionOptions {
  /** Target OS platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Optional custom subprocess executor for deterministic Windows ACL tests. */
  readonly execFileFn?: FilePermissionExecFn
}

/** Structured result returned by {@link inspectOwnerOnlyFilePermissions}. */
export interface FilePermissionInspection {
  /** Inspection outcome (`missing`, `ok`, or `loose`). */
  readonly status: 'missing' | 'ok' | 'loose'
  /** Human-readable description of detected mode or loose Windows ACEs. */
  readonly detail: string
}

interface WindowsUserIdentity {
  readonly account: string
  readonly sid: string
}

let cachedWindowsIdentityPromise: Promise<WindowsUserIdentity> | null = null

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { readonly timeout?: number; readonly windowsHide?: boolean },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options.timeout ?? ACL_COMMAND_TIMEOUT_MS,
    windowsHide: options.windowsHide ?? true,
    encoding: 'utf8',
  })
}

function readErrnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { readonly code: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function parseWhoamiCsvIdentity(stdout: string): WindowsUserIdentity {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (firstLine === undefined) {
    throw new Error('whoami /user /fo csv /nh returned empty output')
  }
  const fields = [...firstLine.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '')
  const account = fields[0]?.trim() ?? ''
  const sid = fields[1]?.trim() ?? ''
  if (account.length === 0 || !SID_PATTERN.test(sid)) {
    throw new Error(`Unable to parse Windows user SID from whoami output: ${firstLine}`)
  }
  return Object.freeze({ account, sid })
}

async function resolveCurrentWindowsIdentity(
  execFn: FilePermissionExecFn,
  isDefaultExecutor: boolean,
): Promise<WindowsUserIdentity> {
  if (isDefaultExecutor && cachedWindowsIdentityPromise !== null) {
    return cachedWindowsIdentityPromise
  }
  const lookupPromise = execFn('whoami', ['/user', '/fo', 'csv', '/nh'], {
    timeout: ACL_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  }).then((output) => parseWhoamiCsvIdentity(output.stdout))

  if (isDefaultExecutor) {
    cachedWindowsIdentityPromise = lookupPromise.catch((error) => {
      cachedWindowsIdentityPromise = null
      throw error
    })
    return cachedWindowsIdentityPromise
  }
  return lookupPromise
}

function extractWindowsAceEntries(
  filePath: string,
  icaclsStdout: string,
): readonly { readonly principal: string; readonly flags: string }[] {
  const entries: { readonly principal: string; readonly flags: string }[] = []
  const normalizedTargetLower = filePath.toLowerCase()

  for (const rawLine of icaclsStdout.split(/\r?\n/)) {
    let trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    if (trimmed.toLowerCase().startsWith(normalizedTargetLower)) {
      trimmed = trimmed.slice(filePath.length).trim()
    }
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) continue
    const principal = trimmed.slice(0, colonIdx).trim()
    const flags = trimmed.slice(colonIdx + 1).trim()
    if (principal.length === 0 || !flags.includes('(')) continue
    entries.push({ principal, flags })
  }
  return entries
}

function isAllowedWindowsPrincipal(principal: string, identity: WindowsUserIdentity): boolean {
  const lower = principal.toLowerCase()
  if (ALLOWED_WINDOWS_SYSTEM_PRINCIPALS.has(lower)) return true
  if (lower === identity.account.toLowerCase() || lower === identity.sid.toLowerCase()) return true
  const shortAccount = identity.account.split('\\').pop()?.toLowerCase()
  return shortAccount !== undefined && lower === shortAccount
}

/**
 * Tighten a sensitive file so only the current owner (plus `NT AUTHORITY\SYSTEM` on Windows)
 * retains access: `chmod 0600` on POSIX, SID-based `icacls /inheritance:r /grant:r` on Windows.
 *
 * @param filePath - Absolute path to the secret or auth file.
 * @param options - Optional platform and subprocess executor overrides.
 */
export async function tightenOwnerOnlyFilePermissions(
  filePath: string,
  options?: FilePermissionOptions,
): Promise<void> {
  const platform = options?.platform ?? process.platform
  if (platform !== WIN32_PLATFORM) {
    await chmod(filePath, OWNER_ONLY_POSIX_MODE)
    return
  }

  const execFn = options?.execFileFn ?? defaultExecFile
  const identity = await resolveCurrentWindowsIdentity(execFn, options?.execFileFn === undefined)
  await execFn(
    'icacls',
    [
      filePath,
      '/inheritance:r',
      '/grant:r',
      `*${identity.sid}:(F)`,
      '/grant:r',
      `*${SYSTEM_WELL_KNOWN_SID}:(F)`,
    ],
    { timeout: ACL_COMMAND_TIMEOUT_MS, windowsHide: true },
  )
}

/**
 * Inspect a sensitive file to verify whether its permissions meet the owner-only baseline
 * (`0600` on POSIX, non-inherited owner/SYSTEM-only NTFS ACL on Windows).
 *
 * @param filePath - Absolute path to the secret or auth file.
 * @param options - Optional platform and subprocess executor overrides.
 * @returns Structured {@link FilePermissionInspection} (`missing`, `ok`, or `loose`).
 */
export async function inspectOwnerOnlyFilePermissions(
  filePath: string,
  options?: FilePermissionOptions,
): Promise<FilePermissionInspection> {
  let fileStats: Awaited<ReturnType<typeof stat>>
  try {
    fileStats = await stat(filePath)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) {
      return { status: 'missing', detail: 'file does not exist' }
    }
    throw error
  }

  const platform = options?.platform ?? process.platform
  if (platform !== WIN32_PLATFORM) {
    const modeOctal = (fileStats.mode & POSIX_MODE_BITS_MASK)
      .toString(OCTAL_RADIX)
      .padStart(OCTAL_MODE_PAD_LENGTH, '0')
    if ((fileStats.mode & POSIX_GROUP_OTHER_MASK) === 0) {
      return { status: 'ok', detail: `mode=${modeOctal}` }
    }
    return { status: 'loose', detail: `mode=${modeOctal}` }
  }

  const execFn = options?.execFileFn ?? defaultExecFile
  const identity = await resolveCurrentWindowsIdentity(execFn, options?.execFileFn === undefined)
  const { stdout } = await execFn('icacls', [filePath], {
    timeout: ACL_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  })
  const aceEntries = extractWindowsAceEntries(filePath, stdout)
  if (aceEntries.length === 0) {
    return { status: 'loose', detail: 'unable to verify Windows NTFS ACL entries' }
  }

  const broadAces = aceEntries.filter(
    (entry) =>
      entry.flags.toUpperCase().includes(INHERITED_ACE_MARKER) ||
      !isAllowedWindowsPrincipal(entry.principal, identity),
  )
  if (broadAces.length === 0) {
    return { status: 'ok', detail: 'Windows NTFS ACL restricted to owner + SYSTEM' }
  }
  const summary = broadAces.map((entry) => `${entry.principal}:${entry.flags}`).join('; ')
  return { status: 'loose', detail: `Windows ACL (${summary})` }
}
