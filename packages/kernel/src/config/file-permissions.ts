/**
 * Cross-platform owner-only file permission enforcement and auditing (`R2-N2`, `R3-N2`, `R3-N3`).
 *
 * - On POSIX platforms: enforces and verifies mode `0o600` (no group/other permission bits).
 * - On Windows (`win32`): resolves absolute `%SystemRoot%\System32\{whoami,icacls}.exe` paths
 *   (immune to Git Bash/MSYS `PATH` shadowing), strips inherited ACEs via SID-based `icacls`,
 *   and audits live NTFS ACLs via UTF-16LE SDDL (`icacls <file> /save <tmp>`) so Chinese/Unicode
 *   paths, spaces, and localized Windows editions never trigger GBK/OEM decoding false positives.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, readFile, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCallback)

/** Owner read/write-only POSIX file mode (`0600`). */
export const OWNER_ONLY_POSIX_MODE = 0o600

const POSIX_GROUP_OTHER_MASK = 0o077
const POSIX_MODE_BITS_MASK = 0o777
const OCTAL_RADIX = 8
const OCTAL_MODE_PAD_LENGTH = 4
const WIN32_PLATFORM = 'win32'
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows'
const WINDOWS_SYSTEM32_DIR = 'System32'
const WHOAMI_BINARY = 'whoami.exe'
const ICACLS_BINARY = 'icacls.exe'
const ENOENT_ERRNO = 'ENOENT'
const SYSTEM_WELL_KNOWN_SID = 'S-1-5-18'
const WINDOWS_BROAD_REMOVE_SIDS: readonly string[] = Object.freeze([
  'S-1-5-32-544', // BUILTIN\Administrators (explicit ACE added on elevated Windows Server runners)
  'S-1-5-32-545', // BUILTIN\Users
  'S-1-5-11', // NT AUTHORITY\Authenticated Users
  'S-1-1-0', // Everyone
])
const ACL_COMMAND_TIMEOUT_MS = 10_000
const SDDL_TEMP_BYTES = 6
const SDDL_ENCODING = 'utf16le'
const UTF16_BOM = '\uFEFF'
const SID_PATTERN = /S-\d-\d+(?:-\d+)+/i
const STRICT_SID_PATTERN = /^S-\d-\d+(?:-\d+)+$/i
const INHERITED_ACE_MARKER = '(I)'
const SDDL_DACL_PREFIX = 'D:'
const SDDL_PROTECTED_FLAG = 'P'
const SDDL_INHERITED_ACE_FLAG = 'ID'
const SDDL_ACE_TUPLE_PATTERN = /\(([^()]*)\)/g
const SDDL_ACE_FIELD_COUNT = 6

const ALLOWED_WINDOWS_SYSTEM_PRINCIPALS: ReadonlySet<string> = new Set([
  'nt authority\\system',
  'system',
  's-1-5-18',
  '*s-1-5-18',
])

const ALLOWED_SDDL_SYSTEM_TRUSTEES: ReadonlySet<string> = new Set(['SY', 'S-1-5-18', 'OW', 'CO'])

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

/**
 * Resolve the absolute `%SystemRoot%\System32\<binary>` executable path so Git Bash / MSYS2
 * `PATH` entries (such as `/usr/bin/whoami.exe`) never shadow native Windows ACL utilities.
 */
export function resolveWindowsSystemBinary(
  binaryName: typeof WHOAMI_BINARY | typeof ICACLS_BINARY,
): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? DEFAULT_WINDOWS_ROOT
  return path.win32.join(systemRoot, WINDOWS_SYSTEM32_DIR, binaryName)
}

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
    throw new Error('whoami.exe /user /fo csv /nh returned empty output')
  }
  const fields = [...firstLine.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '')
  const account = fields[0]?.trim() ?? ''
  const candidateSid = fields[1]?.trim() ?? firstLine.match(SID_PATTERN)?.[0] ?? ''
  if (!STRICT_SID_PATTERN.test(candidateSid)) {
    throw new Error(`Unable to parse Windows user SID from whoami output: ${firstLine}`)
  }
  return Object.freeze({ account: account.length > 0 ? account : candidateSid, sid: candidateSid })
}

async function resolveCurrentWindowsIdentity(
  execFn: FilePermissionExecFn,
  isDefaultExecutor: boolean,
): Promise<WindowsUserIdentity> {
  if (isDefaultExecutor && cachedWindowsIdentityPromise !== null) {
    return cachedWindowsIdentityPromise
  }
  const whoamiBinary = resolveWindowsSystemBinary(WHOAMI_BINARY)
  const lookupPromise = execFn(whoamiBinary, ['/user', '/fo', 'csv', '/nh'], {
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

const SDDL_LINE_START_PATTERN = /^(?:O:|G:|D:|S:)/i
const SDDL_SACL_PREFIX = 'S:'
const BUILTIN_ADMIN_RID_SUFFIX = '-500'
const SDDL_LOCAL_ADMIN_ALIAS = 'LA'

function extractSddlDaclLine(rawSddl: string): string | null {
  const normalized = rawSddl.startsWith(UTF16_BOM) ? rawSddl.slice(1) : rawSddl
  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!SDDL_LINE_START_PATTERN.test(trimmed)) continue
    const daclIdx = trimmed.indexOf(SDDL_DACL_PREFIX)
    if (daclIdx < 0) continue
    const saclIdx = trimmed.indexOf(SDDL_SACL_PREFIX, daclIdx + SDDL_DACL_PREFIX.length)
    return saclIdx >= 0 ? trimmed.slice(daclIdx, saclIdx) : trimmed.slice(daclIdx)
  }
  return null
}

function isAllowedSddlTrustee(trusteeUpper: string, ownerSidUpper: string): boolean {
  if (trusteeUpper === ownerSidUpper || ALLOWED_SDDL_SYSTEM_TRUSTEES.has(trusteeUpper)) {
    return true
  }
  return ownerSidUpper.endsWith(BUILTIN_ADMIN_RID_SUFFIX) && trusteeUpper === SDDL_LOCAL_ADMIN_ALIAS
}

/**
 * Inspect a locale- and codepage-independent Windows SDDL DACL string (as written by
 * `icacls.exe <file> /save <sddlFile>`) to verify owner + SYSTEM exclusivity.
 */
export function inspectWindowsSddl(rawSddl: string, ownerSid: string): FilePermissionInspection {
  const daclLine = extractSddlDaclLine(rawSddl)
  if (daclLine === null) {
    return { status: 'loose', detail: 'unable to parse Windows SDDL DACL' }
  }

  const firstParenIdx = daclLine.indexOf('(')
  const daclFlags = (
    firstParenIdx >= 0
      ? daclLine.slice(SDDL_DACL_PREFIX.length, firstParenIdx)
      : daclLine.slice(SDDL_DACL_PREFIX.length)
  ).toUpperCase()
  const isProtectedDacl = daclFlags.includes(SDDL_PROTECTED_FLAG)

  const ownerSidUpper = ownerSid.toUpperCase()
  const issues: string[] = []
  let aceCount = 0

  for (const match of daclLine.matchAll(SDDL_ACE_TUPLE_PATTERN)) {
    const body = match[1]
    if (body === undefined) continue
    const parts = body.split(';')
    if (parts.length < SDDL_ACE_FIELD_COUNT) continue
    aceCount += 1

    const aceType = (parts[0] ?? '').trim().toUpperCase()
    const aceFlags = (parts[1] ?? '').trim().toUpperCase()
    const rights = (parts[2] ?? '').trim().toUpperCase()
    const trustee = (parts[5] ?? '').trim().toUpperCase()

    const isInherited = aceFlags.includes(SDDL_INHERITED_ACE_FLAG)
    const isAllowedTrustee = isAllowedSddlTrustee(trustee, ownerSidUpper)
    if (isInherited || !isAllowedTrustee) {
      issues.push(`${trustee}:${aceType}${isInherited ? '(ID)' : ''}(${rights})`)
    }
  }

  if (aceCount === 0) {
    return { status: 'loose', detail: 'Windows SDDL DACL contains no ACE entries' }
  }
  if (!isProtectedDacl && issues.length === 0) {
    return { status: 'loose', detail: 'Windows SDDL DACL does not disable inheritance (missing P)' }
  }
  if (issues.length === 0) {
    return { status: 'ok', detail: 'Windows NTFS ACL restricted to owner + SYSTEM' }
  }
  return { status: 'loose', detail: `Windows ACL (${issues.join('; ')})` }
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

async function inspectWindowsViaSddlFile(
  filePath: string,
  icaclsBinary: string,
  identity: WindowsUserIdentity,
): Promise<FilePermissionInspection> {
  const tempSddlPath = path.join(
    os.tmpdir(),
    `elysia-acl-${String(process.pid)}-${randomBytes(SDDL_TEMP_BYTES).toString('hex')}.sddl`,
  )
  try {
    await defaultExecFile(icaclsBinary, [filePath, '/save', tempSddlPath], {
      timeout: ACL_COMMAND_TIMEOUT_MS,
      windowsHide: true,
    })
    const rawSddl = await readFile(tempSddlPath, SDDL_ENCODING)
    return inspectWindowsSddl(rawSddl, identity.sid)
  } finally {
    await unlink(tempSddlPath).catch(() => {})
  }
}

/**
 * Tighten a sensitive file so only the current owner (plus `NT AUTHORITY\SYSTEM` on Windows)
 * retains access: `chmod 0600` on POSIX, SID-based `icacls.exe /inheritance:r /grant:r` on Windows.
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
  const icaclsBinary = resolveWindowsSystemBinary(ICACLS_BINARY)
  const ownerSidUpper = identity.sid.toUpperCase()
  const icaclsArgs: string[] = [filePath, '/inheritance:r']
  for (const broadSid of WINDOWS_BROAD_REMOVE_SIDS) {
    if (broadSid !== ownerSidUpper) {
      icaclsArgs.push('/remove', `*${broadSid}`)
    }
  }
  icaclsArgs.push('/grant:r', `*${identity.sid}:(F)`, '/grant:r', `*${SYSTEM_WELL_KNOWN_SID}:(F)`)
  await execFn(icaclsBinary, icaclsArgs, { timeout: ACL_COMMAND_TIMEOUT_MS, windowsHide: true })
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

  const isDefaultExecutor = options?.execFileFn === undefined
  const execFn = options?.execFileFn ?? defaultExecFile
  const identity = await resolveCurrentWindowsIdentity(execFn, isDefaultExecutor)
  const icaclsBinary = resolveWindowsSystemBinary(ICACLS_BINARY)

  if (isDefaultExecutor) {
    return inspectWindowsViaSddlFile(filePath, icaclsBinary, identity)
  }

  const { stdout } = await execFn(icaclsBinary, [filePath], {
    timeout: ACL_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  })
  if (extractSddlDaclLine(stdout) !== null) {
    return inspectWindowsSddl(stdout, identity.sid)
  }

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
