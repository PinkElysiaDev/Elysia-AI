import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {
  AgentService,
  LlmService,
  probeHostSandbox,
  type SandboxDetectionResult,
  SandboxMode,
  type UnregisteredToolCapabilityReport,
} from '@elysia-ai/agent'
import { BotAgentFusionService } from '@elysia-ai/bot-agent'
import {
  CORE_MIGRATION_SCOPE,
  CORE_MIGRATIONS,
  computeMigrationChecksum,
  createSqliteConnection,
  DatabaseService,
  DbDialect,
  extractDatabaseUrlSecrets,
  redactDatabaseUrl,
  resolveConfiguredDialect,
  resolveSqliteFilename,
  type ScopeType,
  SQLITE_MEMORY_PATH,
  sanitizeDatabaseErrorMessage,
} from '@elysia-ai/database'
import {
  createKernel,
  type ElysiaRootConfig,
  ElysiaRootConfigSchema,
  formatValidationIssues,
  inspectOwnerOnlyFilePermissions,
  isStrictSecretModeEnabled,
  LogLevel,
  RootChildGroup,
  readErrnoCode,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  ShutdownReason,
  tightenOwnerOnlyFilePermissions,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  CommandServiceImpl,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
  validateScopedTarget,
} from '@elysia-ai/runtime'
import { DEFAULT_WEBUI_AUTH_RELATIVE_PATH } from '@elysia-ai/webui'
import {
  type CliOutputOptions,
  createCliUsageError,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

/** Diagnostic check severity vocabulary returned by `elysia doctor`. */
export const DoctorSeverity = {
  PASS: 'pass',
  WARN: 'warn',
  FAIL: 'fail',
} as const

/** Union of valid {@link DoctorSeverity} values. */
export type DoctorSeverity = (typeof DoctorSeverity)[keyof typeof DoctorSeverity]

/** Single diagnostic item emitted by {@link runDoctorCommand}. */
export interface DoctorCheckItem {
  /** Stable machine-readable check identifier. */
  readonly id: string
  /** Concise human-readable check title. */
  readonly title: string
  /** Result severity (`pass` | `warn` | `fail`). */
  readonly severity: DoctorSeverity
  /** Diagnostic explanation or measurement summary. */
  readonly detail: string
  /** Optional actionable remediation instruction when not `pass`. */
  readonly suggestion?: string
}

/** Structured report produced by `elysia doctor` and serialized for `--json`. */
export interface DoctorReport {
  /** ISO-8601 UTC timestamp when the check executed. */
  readonly checkedAt: string
  /** Evaluated Node.js runtime version string. */
  readonly nodeVersion: string
  /** `true` when zero checks reported `fail` severity. */
  readonly ok: boolean
  /** Ordered list of diagnostic check items. */
  readonly items: readonly DoctorCheckItem[]
}

/** Options accepted by {@link runDoctorCommand}. */
export interface DoctorCommandOptions extends CliOutputOptions {
  /** Explicit path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Emit machine-readable JSON to stdout instead of formatted text. */
  readonly isJsonOutput?: boolean
  /** Automatically tighten loose POSIX permissions on secret/auth files to `0600`. */
  readonly shouldFixPerms?: boolean
  /** Optional environment map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional Node version string override for deterministic testing. */
  readonly nodeVersion?: string
  /** Optional OS platform override for deterministic POSIX permission and sandbox testing. */
  readonly platform?: NodeJS.Platform
  /** Optional custom host sandbox probe overriding {@link probeHostSandbox} for testing. */
  readonly probeSandbox?: () => Promise<SandboxDetectionResult>
  /** Optional runtime capability consistency probe returning tools with unregistered capabilities. */
  readonly auditToolCapabilities?: () =>
    | Promise<readonly UnregisteredToolCapabilityReport[]>
    | readonly UnregisteredToolCapabilityReport[]
}

/** Outcome returned by {@link runDoctorCommand}. */
export interface DoctorCommandResult {
  /** Deterministic CLI exit code (`0` when `report.ok`, `1` otherwise). */
  readonly exitCode: ExitCode
  /** Full frozen diagnostic {@link DoctorReport}. */
  readonly report: DoctorReport
}

const MIN_NODE_MAJOR = 24
const MIN_NODE_MINOR = 9
const DECIMAL_RADIX = 10
const UTF8_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'
const EISDIR_ERRNO = 'EISDIR'
const WINDOWS_PLATFORM = 'win32'
const DATA_DIR_NAME = 'data'
const SPILLS_DIR_NAME = 'spills'
const BYTES_PER_MEBIBYTE = 1_048_576
const MIN_FREE_DISK_FAIL_MIB = 256
const MIN_FREE_DISK_WARN_MIB = 1_024
const MAX_SPILLS_WARN_MIB = 512
const MAX_SPILL_SCAN_ENTRIES = 10_000
const PROBE_RANDOM_BYTES = 6
const JSON_INDENT_SPACES = 2
const SQLITE_INTEGRITY_OK = 'ok'
const POSTGRES_SCHEMES: ReadonlySet<string> = new Set(['postgres:', 'postgresql:'])
const CHECK_ID_NODE = 'node-runtime'
const CHECK_ID_CONFIG = 'config-validation'
const CHECK_ID_PERMS = 'secret-permissions'
const CHECK_ID_DATA_DIR = 'data-dir-access'
const CHECK_ID_DISK_SPILLS = 'disk-and-spills'
const CHECK_ID_WEBUI_PORT = 'webui-port'
const CHECK_ID_DATABASE = 'database-health'
const CHECK_ID_SANDBOX = 'host-sandbox'
const CHECK_ID_CAPABILITIES = 'capability-consistency'
const CHECK_ID_IDENTITY_REBIND = 'identity-rebind-failures'
const SANDBOX_CHECK_TITLE = '宿主机 OS 沙箱能力'
const CAPABILITIES_CHECK_TITLE = '工具与权限能力点一致性'
const IDENTITY_REBIND_CHECK_TITLE = '身份合并重绑状态'

function parseNodeVersionTuple(rawVersion: string): {
  readonly major: number
  readonly minor: number
} | null {
  const cleaned = rawVersion.trim().replace(/^v/, '')
  const parts = cleaned.split('.')
  const major = Number.parseInt(parts[0] ?? '', DECIMAL_RADIX)
  const minor = Number.parseInt(parts[1] ?? '', DECIMAL_RADIX)
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null
  return { major, minor }
}

function checkNodeRuntime(nodeVersion: string): DoctorCheckItem {
  const parsed = parseNodeVersionTuple(nodeVersion)
  const isSupported =
    parsed !== null &&
    (parsed.major > MIN_NODE_MAJOR ||
      (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR))
  if (isSupported) {
    return {
      id: CHECK_ID_NODE,
      title: 'Node.js 运行时版本',
      severity: DoctorSeverity.PASS,
      detail: `Node.js v${nodeVersion.replace(/^v/, '')} 满足 >= ${String(MIN_NODE_MAJOR)}.${String(MIN_NODE_MINOR)}.0 要求`,
    }
  }
  return {
    id: CHECK_ID_NODE,
    title: 'Node.js 运行时版本',
    severity: DoctorSeverity.FAIL,
    detail: `当前 Node.js 版本 "${nodeVersion}" 低于最低要求 ${String(MIN_NODE_MAJOR)}.${String(MIN_NODE_MINOR)}.0`,
    suggestion: `请升级 Node.js 至 >= ${String(MIN_NODE_MAJOR)}.${String(MIN_NODE_MINOR)}.0。`,
  }
}

async function readRawConfigOrIssue(
  configPath: string,
): Promise<
  | { readonly ok: true; readonly rawJsonc: string }
  | { readonly ok: false; readonly item: DoctorCheckItem }
> {
  try {
    return { ok: true, rawJsonc: await fs.readFile(configPath, UTF8_ENCODING) }
  } catch (error: unknown) {
    const errnoCode = readErrnoCode(error)
    if (errnoCode === EISDIR_ERRNO) {
      return {
        ok: false,
        item: {
          id: CHECK_ID_CONFIG,
          title: '配置文件与密钥引用',
          severity: DoctorSeverity.FAIL,
          detail: `指定路径是一个目录而非配置文件：${configPath}`,
          suggestion: `请传入具体配置文件路径（例如 ${path.join(configPath, DEFAULT_CONFIG_FILENAME)}）。`,
        },
      }
    }
    const isMissing = errnoCode === ENOENT_ERRNO
    return {
      ok: false,
      item: {
        id: CHECK_ID_CONFIG,
        title: '配置文件与密钥引用',
        severity: DoctorSeverity.FAIL,
        detail: isMissing
          ? `找不到配置文件：${configPath}`
          : `读取配置文件失败：${formatCliError(error)}`,
        suggestion: isMissing
          ? '请先执行 `elysia init` 或通过 `--config` 指定正确的配置文件路径。'
          : '请检查配置文件权限与磁盘状态。',
      },
    }
  }
}

function buildConfigItem(
  severity: DoctorSeverity,
  detail: string,
  suggestion?: string,
): DoctorCheckItem {
  return {
    id: CHECK_ID_CONFIG,
    title: '配置文件与密钥引用',
    severity,
    detail,
    ...(suggestion !== undefined ? { suggestion } : {}),
  }
}

function buildSecretResolutionOutcome(
  configPath: string,
  config: ElysiaRootConfig,
  resolution: ReturnType<typeof resolveConfigSecrets>,
  permissionWarnings: readonly string[],
): { readonly item: DoctorCheckItem; readonly config: ElysiaRootConfig } {
  if (resolution.issues.length > 0) {
    return {
      config,
      item: buildConfigItem(
        DoctorSeverity.FAIL,
        formatValidationIssues(resolution.issues),
        `请将明文密钥迁移至 \`\${secret:*}\` / \`\${env:*}\` 并补齐缺失密钥。`,
      ),
    }
  }
  if (resolution.warnings.length > 0 || permissionWarnings.length > 0) {
    const details = [
      ...(resolution.warnings.length > 0 ? [formatValidationIssues(resolution.warnings)] : []),
      ...permissionWarnings,
    ].join('\n')
    return {
      config,
      item: buildConfigItem(
        DoctorSeverity.WARN,
        details,
        permissionWarnings.length > 0
          ? '请检查密钥文件权限（建议执行 `elysia doctor --fix-perms`）并规范敏感配置引用。'
          : `建议改用 \`\${secret:*}\` 或 \`\${env:*}\` 引用并开启 \`runtime.strictSecrets\`。`,
      ),
    }
  }
  return {
    config,
    item: buildConfigItem(
      DoctorSeverity.PASS,
      `JSONC、Zod Schema 与密钥引用校验通过（${configPath}）`,
    ),
  }
}

async function resolveSecretsCheckItem(
  configPath: string,
  secretsPath: string,
  env: Readonly<Record<string, string | undefined>>,
  parsedOutcome: Extract<ReturnType<typeof validateConfigDocument>, { readonly ok: true }>,
): Promise<{ readonly item: DoctorCheckItem; readonly config: ElysiaRootConfig | null }> {
  const permissionWarnings: string[] = []
  const secretStore = new SecretStore({
    filePath: secretsPath,
    onPermissionWarning: (message) => {
      permissionWarnings.push(message)
    },
  })
  try {
    await secretStore.load()
  } catch (error: unknown) {
    return {
      config: null,
      item: buildConfigItem(
        DoctorSeverity.FAIL,
        `密钥库加载失败（${secretsPath}）：${formatCliError(error)}`,
        '请检查 `data/secrets.json` JSON 格式是否正确。',
      ),
    }
  }

  const resolution = resolveConfigSecrets(parsedOutcome.config, {
    getSecret: (key) => secretStore.get(key),
    env,
    isStrictSecrets: isStrictSecretModeEnabled(parsedOutcome.config.runtime.strictSecrets, env),
    filePath: configPath,
    rootNode: parsedOutcome.rootNode,
    lineStartOffsets: parsedOutcome.lineStartOffsets,
  })
  return buildSecretResolutionOutcome(
    configPath,
    resolution.resolvedConfig,
    resolution,
    permissionWarnings,
  )
}

async function checkConfigAndSecrets(
  configPath: string,
  secretsPath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{
  readonly item: DoctorCheckItem
  readonly config: ElysiaRootConfig | null
}> {
  const fileOutcome = await readRawConfigOrIssue(configPath)
  if (!fileOutcome.ok) {
    return { config: null, item: fileOutcome.item }
  }
  const parsedOutcome = validateConfigDocument(fileOutcome.rawJsonc, { filePath: configPath })
  if (!parsedOutcome.ok) {
    return {
      config: null,
      item: {
        id: CHECK_ID_CONFIG,
        title: '配置文件与密钥引用',
        severity: DoctorSeverity.FAIL,
        detail: formatValidationIssues(parsedOutcome.issues),
        suggestion: '请根据上方 `file:line:column` 定位修复配置后重试。',
      },
    }
  }
  return resolveSecretsCheckItem(configPath, secretsPath, env, parsedOutcome)
}

async function inspectSingleSecretFileMode(
  filePath: string,
  platform: NodeJS.Platform,
  shouldFixPerms: boolean,
): Promise<{
  readonly status: 'missing' | 'ok' | 'fixed' | 'loose' | 'error'
  readonly detail?: string
}> {
  try {
    const inspection = await inspectOwnerOnlyFilePermissions(filePath, { platform })
    if (inspection.status !== 'loose') {
      return { status: inspection.status, detail: inspection.detail }
    }
    if (shouldFixPerms) {
      await tightenOwnerOnlyFilePermissions(filePath, { platform })
      const verified = await inspectOwnerOnlyFilePermissions(filePath, { platform })
      if (verified.status === 'loose') {
        return { status: 'loose', detail: `收紧后仍过宽：${verified.detail}` }
      }
      return { status: 'fixed', detail: inspection.detail }
    }
    return { status: 'loose', detail: inspection.detail }
  } catch (error: unknown) {
    return { status: 'error', detail: formatCliError(error) }
  }
}

async function checkSecretFilePermissions(
  secretsPath: string,
  rootDir: string,
  platform: NodeJS.Platform,
  shouldFixPerms: boolean,
): Promise<DoctorCheckItem> {
  const targets = [secretsPath, path.join(rootDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH)]
  const looseFiles: string[] = []
  const fixedFiles: string[] = []
  const errorFiles: string[] = []

  for (const targetPath of targets) {
    const inspection = await inspectSingleSecretFileMode(targetPath, platform, shouldFixPerms)
    if (inspection.status === 'loose') {
      looseFiles.push(`${targetPath} (${inspection.detail ?? 'overly broad'})`)
    } else if (inspection.status === 'fixed') {
      fixedFiles.push(targetPath)
    } else if (inspection.status === 'error') {
      errorFiles.push(`${targetPath} (${inspection.detail ?? 'permission audit failed'})`)
    }
  }

  if (looseFiles.length > 0 || errorFiles.length > 0) {
    const parts: string[] = []
    if (looseFiles.length > 0) parts.push(`敏感文件权限过宽：${looseFiles.join(', ')}`)
    if (errorFiles.length > 0) parts.push(`权限审计执行异常：${errorFiles.join(', ')}`)
    return {
      id: CHECK_ID_PERMS,
      title: '密钥与鉴权文件权限',
      severity: DoctorSeverity.WARN,
      detail: parts.join('；'),
      suggestion:
        platform === WINDOWS_PLATFORM
          ? '请执行 `elysia doctor --fix-perms` 或使用 `icacls /inheritance:r` 手动清理多余显式 ACE，收紧为仅当前用户与 SYSTEM 可访问。'
          : '请执行 `elysia doctor --fix-perms` 或 `chmod 600` 收紧文件权限。',
    }
  }

  const baselineLabel =
    platform === WINDOWS_PLATFORM ? '仅当前用户与 SYSTEM 可访问（NTFS ACL）' : '0600 安全基线'
  const fixedNote = fixedFiles.length > 0 ? `（已自动收紧：${fixedFiles.join(', ')}）` : ''
  return {
    id: CHECK_ID_PERMS,
    title: '密钥与鉴权文件权限',
    severity: DoctorSeverity.PASS,
    detail: `密钥与鉴权文件权限符合${baselineLabel}${fixedNote}`,
  }
}

async function findDeepestExistingDirectory(targetDir: string): Promise<string | null> {
  let cursor = path.resolve(targetDir)
  while (true) {
    try {
      const stat = await fs.stat(cursor)
      if (stat.isDirectory()) return cursor
      return null
    } catch (error: unknown) {
      if (readErrnoCode(error) !== ENOENT_ERRNO) return null
      const parent = path.dirname(cursor)
      if (parent === cursor) return null
      cursor = parent
    }
  }
}

async function checkDataDirectoryAccess(rootDir: string): Promise<DoctorCheckItem> {
  const dataDir = path.join(rootDir, DATA_DIR_NAME)
  try {
    const stat = await fs.stat(dataDir)
    if (!stat.isDirectory()) {
      return {
        id: CHECK_ID_DATA_DIR,
        title: '数据目录读写权限',
        severity: DoctorSeverity.FAIL,
        detail: `数据目录路径被非目录文件占用：${dataDir}`,
        suggestion: '请移走或重命名冲突文件，确保 `data/` 为可读写目录。',
      }
    }
  } catch (error: unknown) {
    if (readErrnoCode(error) !== ENOENT_ERRNO) {
      return {
        id: CHECK_ID_DATA_DIR,
        title: '数据目录读写权限',
        severity: DoctorSeverity.FAIL,
        detail: `无法检查数据目录（${dataDir}）：${formatCliError(error)}`,
        suggestion: '请检查运行用户对部署目录的访问权限。',
      }
    }
    const existingAncestor = await findDeepestExistingDirectory(rootDir)
    if (existingAncestor === null) {
      return {
        id: CHECK_ID_DATA_DIR,
        title: '数据目录读写权限',
        severity: DoctorSeverity.FAIL,
        detail: `部署根目录不可访问：${rootDir}`,
        suggestion: '请确认部署目录存在且运行用户具备创建 `data/` 目录的权限。',
      }
    }
    try {
      await fs.access(existingAncestor, fsConstants.R_OK | fsConstants.W_OK)
      return {
        id: CHECK_ID_DATA_DIR,
        title: '数据目录读写权限',
        severity: DoctorSeverity.PASS,
        detail: `数据目录尚未创建（只读探测未写入），父目录可读写：${existingAncestor}`,
      }
    } catch (accessError: unknown) {
      return {
        id: CHECK_ID_DATA_DIR,
        title: '数据目录读写权限',
        severity: DoctorSeverity.FAIL,
        detail: `父目录不可读写（${existingAncestor}）：${formatCliError(accessError)}`,
        suggestion: '请检查运行用户对部署目录的读写权限。',
      }
    }
  }

  const probeName = `.doctor-probe-${String(process.pid)}-${randomBytes(PROBE_RANDOM_BYTES).toString('hex')}`
  const probePath = path.join(dataDir, probeName)
  try {
    await fs.writeFile(probePath, 'ok', UTF8_ENCODING)
    await fs.readFile(probePath, UTF8_ENCODING)
    await fs.unlink(probePath)
    return {
      id: CHECK_ID_DATA_DIR,
      title: '数据目录读写权限',
      severity: DoctorSeverity.PASS,
      detail: `数据目录可正常读写：${dataDir}`,
    }
  } catch (error: unknown) {
    await fs.unlink(probePath).catch(() => undefined)
    return {
      id: CHECK_ID_DATA_DIR,
      title: '数据目录读写权限',
      severity: DoctorSeverity.FAIL,
      detail: `数据目录不可读写（${dataDir}）：${formatCliError(error)}`,
      suggestion: '请检查运行用户对 `data/` 目录的读写与创建文件权限。',
    }
  }
}

async function computeDirectoryBytesSafely(dirPath: string): Promise<number> {
  let totalBytes = 0
  let scannedEntries = 0
  const stack: string[] = [dirPath]

  while (stack.length > 0 && scannedEntries < MAX_SPILL_SCAN_ENTRIES) {
    const currentDir = stack.pop()
    if (currentDir === undefined) break
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => null)
    if (entries === null) continue
    for (const entry of entries) {
      scannedEntries += 1
      if (scannedEntries > MAX_SPILL_SCAN_ENTRIES) break
      const fullPath = path.join(currentDir, String(entry.name))
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath).catch(() => null)
        if (stat !== null) totalBytes += stat.size
      }
    }
  }
  return totalBytes
}

async function checkDiskAndSpills(rootDir: string): Promise<DoctorCheckItem> {
  const existingDir = await findDeepestExistingDirectory(rootDir)
  if (existingDir === null) {
    return {
      id: CHECK_ID_DISK_SPILLS,
      title: '磁盘剩余空间与溢写占用',
      severity: DoctorSeverity.WARN,
      detail: `跳过磁盘检查：找不到可探测目录（${rootDir}）`,
    }
  }

  let freeMiB: number | null = null
  try {
    const stats = await fs.statfs(existingDir)
    freeMiB = Math.floor((Number(stats.bavail) * Number(stats.bsize)) / BYTES_PER_MEBIBYTE)
  } catch (error: unknown) {
    return {
      id: CHECK_ID_DISK_SPILLS,
      title: '磁盘剩余空间与溢写占用',
      severity: DoctorSeverity.WARN,
      detail: `无法读取磁盘空间（${existingDir}）：${formatCliError(error)}`,
    }
  }

  const spillsDir = path.join(rootDir, DATA_DIR_NAME, SPILLS_DIR_NAME)
  const spillBytes = await computeDirectoryBytesSafely(spillsDir)
  const spillMiB = Math.round((spillBytes / BYTES_PER_MEBIBYTE) * 10) / 10
  const summary = `磁盘可用约 ${String(freeMiB)} MiB；data/spills 占用 ${String(spillMiB)} MiB`

  if (freeMiB < MIN_FREE_DISK_FAIL_MIB) {
    return {
      id: CHECK_ID_DISK_SPILLS,
      title: '磁盘剩余空间与溢写占用',
      severity: DoctorSeverity.FAIL,
      detail: `${summary}（低于 ${String(MIN_FREE_DISK_FAIL_MIB)} MiB 危险阈值）`,
      suggestion: '请尽快释放宿主机磁盘空间并清理过期的日志、备份或 `data/spills/` 文件。',
    }
  }
  if (freeMiB < MIN_FREE_DISK_WARN_MIB || spillMiB > MAX_SPILLS_WARN_MIB) {
    return {
      id: CHECK_ID_DISK_SPILLS,
      title: '磁盘剩余空间与溢写占用',
      severity: DoctorSeverity.WARN,
      detail: summary,
      suggestion: '建议留意磁盘剩余空间，必要时清理旧日志或 `data/spills/` 溢写缓存。',
    }
  }
  return {
    id: CHECK_ID_DISK_SPILLS,
    title: '磁盘剩余空间与溢写占用',
    severity: DoctorSeverity.PASS,
    detail: summary,
  }
}

function probePortAvailability(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', (error: Error) => {
      resolve(error.message)
    })
    server.once('listening', () => {
      server.close(() => resolve(null))
    })
    server.listen(port, host)
  })
}

async function checkWebuiPort(config: ElysiaRootConfig | null): Promise<DoctorCheckItem> {
  if (config === null) {
    return {
      id: CHECK_ID_WEBUI_PORT,
      title: 'WebUI 监听端口可用性',
      severity: DoctorSeverity.WARN,
      detail: '跳过端口检测：配置文件未通过校验',
    }
  }
  if (!config.webui.enabled || config.webui.port === 0) {
    return {
      id: CHECK_ID_WEBUI_PORT,
      title: 'WebUI 监听端口可用性',
      severity: DoctorSeverity.PASS,
      detail: config.webui.enabled ? 'WebUI 使用随机空闲端口 (port=0)' : 'WebUI 已禁用',
    }
  }

  const bindError = await probePortAvailability(config.webui.host, config.webui.port)
  if (bindError !== null) {
    return {
      id: CHECK_ID_WEBUI_PORT,
      title: 'WebUI 监听端口可用性',
      severity: DoctorSeverity.FAIL,
      detail: `端口 ${config.webui.host}:${String(config.webui.port)} 无法监听：${bindError}`,
      suggestion: '请释放占用该端口的进程，或在 `elysia.config.json` 中调整 `webui.port`。',
    }
  }
  return {
    id: CHECK_ID_WEBUI_PORT,
    title: 'WebUI 监听端口可用性',
    severity: DoctorSeverity.PASS,
    detail: `端口 ${config.webui.host}:${String(config.webui.port)} 可正常绑定`,
  }
}

function validateSqliteMigrations(
  appliedRows: readonly { readonly version: string; readonly checksum: string }[],
): string | null {
  const appliedByVersion = new Map(appliedRows.map((row) => [row.version, row.checksum]))
  for (const migration of CORE_MIGRATIONS) {
    const recordedChecksum = appliedByVersion.get(migration.version)
    if (recordedChecksum === undefined) {
      return `核心迁移 "${migration.version}" 尚未应用`
    }
    const expectedChecksum = computeMigrationChecksum(migration.checksumSource)
    if (recordedChecksum !== expectedChecksum) {
      return `核心迁移 "${migration.version}" 校验和不匹配（疑似迁移被篡改）`
    }
  }
  return null
}

function countLegacyScopedRows(
  raw: ReturnType<typeof createSqliteConnection>['raw'],
  tableName: 'channel_rules' | 'permission_policies',
): number {
  const rows = raw.prepare(`SELECT scope_type, scope_id FROM ${tableName}`).all() as readonly {
    readonly scope_type: ScopeType
    readonly scope_id: string
  }[]
  let legacyCount = 0
  for (const row of rows) {
    if (validateScopedTarget(row.scope_type, row.scope_id) !== null) {
      legacyCount += 1
    }
  }
  return legacyCount
}

async function inspectSqliteFileIntegrity(filename: string): Promise<DoctorCheckItem> {
  let connection: ReturnType<typeof createSqliteConnection> | undefined
  try {
    connection = createSqliteConnection({ filename, isReadonly: true })
    connection.raw.prepare('SELECT 1 AS probe').get()
    const integrityRow = connection.raw.prepare('PRAGMA integrity_check').get() as
      | { readonly integrity_check?: string }
      | undefined
    if (integrityRow?.integrity_check !== SQLITE_INTEGRITY_OK) {
      return {
        id: CHECK_ID_DATABASE,
        title: '数据库连通性与完整性',
        severity: DoctorSeverity.FAIL,
        detail: `SQLite 完整性校验异常：${String(integrityRow?.integrity_check ?? 'unknown')}`,
        suggestion: '请立即从最近 `.db.bak` 快照恢复数据库并排查磁盘故障。',
      }
    }

    const appliedRows = connection.raw
      .prepare('SELECT version, checksum FROM schema_migrations WHERE scope = ?')
      .all(CORE_MIGRATION_SCOPE) as { readonly version: string; readonly checksum: string }[]
    const migrationProblem = validateSqliteMigrations(appliedRows)
    if (migrationProblem !== null) {
      return {
        id: CHECK_ID_DATABASE,
        title: '数据库连通性与完整性',
        severity: DoctorSeverity.FAIL,
        detail: migrationProblem,
        suggestion: '请运行 `elysia start` 执行未应用迁移，或核对数据库版本一致性。',
      }
    }

    const legacyRuleCount = countLegacyScopedRows(connection.raw, 'channel_rules')
    const legacyPolicyCount = countLegacyScopedRows(connection.raw, 'permission_policies')
    if (legacyRuleCount > 0 || legacyPolicyCount > 0) {
      return {
        id: CHECK_ID_DATABASE,
        title: '数据库连通性与完整性',
        severity: DoctorSeverity.WARN,
        detail: `SQLite 校验通过，但检测到不合规旧 scope_id 记录（channel_rules: ${String(legacyRuleCount)} 条，permission_policies: ${String(legacyPolicyCount)} 条），这些旧规则将无法命中实时事件`,
        suggestion:
          '请通过 WebUI 过滤器/权限管理页重新保存，或将 guild/channel 的 scope_id 迁移为 `<platform>:<id>` 格式。',
      }
    }

    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.PASS,
      detail: `SQLite 连通性、integrity_check 与 ${String(CORE_MIGRATIONS.length)} 项核心迁移校验通过（${filename}）`,
    }
  } catch (error: unknown) {
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.FAIL,
      detail: `SQLite 检查失败（${filename}）：${formatCliError(error)}`,
      suggestion: '请确认文件为合法 Elysia-AI SQLite 数据库且已完成初始化迁移。',
    }
  } finally {
    await connection?.close()
  }
}

async function checkSqliteDatabase(url: string, rootDir: string): Promise<DoctorCheckItem> {
  const filename = resolveSqliteFilename(url, rootDir)
  if (filename === SQLITE_MEMORY_PATH) {
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.PASS,
      detail: 'SQLite 内存数据库 (:memory:) 配置有效',
    }
  }

  try {
    await fs.access(filename)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) {
      return {
        id: CHECK_ID_DATABASE,
        title: '数据库连通性与完整性',
        severity: DoctorSeverity.WARN,
        detail: `SQLite 数据库文件尚未创建：${filename}`,
        suggestion: '首次运行 `elysia start` 时将自动创建数据库并执行全部 11 张核心表迁移。',
      }
    }
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.FAIL,
      detail: `无法访问 SQLite 数据库文件（${filename}）：${formatCliError(error)}`,
      suggestion: '请检查数据库文件路径与访问权限。',
    }
  }

  return inspectSqliteFileIntegrity(filename)
}

function checkPostgresDatabaseUrl(rawUrl: string, urlSecrets: readonly string[]): DoctorCheckItem {
  const safeUrl = redactDatabaseUrl(rawUrl)
  try {
    const parsedUrl = new URL(rawUrl)
    if (!POSTGRES_SCHEMES.has(parsedUrl.protocol)) {
      throw new Error(`unsupported protocol "${parsedUrl.protocol}"`)
    }
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.PASS,
      detail: `PostgreSQL 连接字符串格式有效（${safeUrl}）`,
    }
  } catch (error: unknown) {
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.FAIL,
      detail: `PostgreSQL 连接地址无效（${safeUrl}）：${sanitizeDatabaseErrorMessage(error, urlSecrets)}`,
      suggestion: '请使用合法的 `postgres://` 或 `postgresql://` 连接字符串。',
    }
  }
}

async function checkDatabaseHealth(
  config: ElysiaRootConfig | null,
  rootDir: string,
): Promise<DoctorCheckItem> {
  if (config === null) {
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.WARN,
      detail: '跳过数据库体检：配置文件未通过校验',
    }
  }
  const urlSecrets = extractDatabaseUrlSecrets(config.database.url)
  let resolvedDialect: DbDialect
  try {
    resolvedDialect = resolveConfiguredDialect(config.database.url, config.database.dialect)
  } catch (error: unknown) {
    return {
      id: CHECK_ID_DATABASE,
      title: '数据库连通性与完整性',
      severity: DoctorSeverity.FAIL,
      detail: `数据库地址协议或方言配置无效：${sanitizeDatabaseErrorMessage(error, urlSecrets)}`,
      suggestion:
        '请检查 `database.dialect` 与 `database.url` 协议是否匹配（sqlite/file 或 postgres://）。',
    }
  }
  if (resolvedDialect === DbDialect.SQLITE) {
    return checkSqliteDatabase(config.database.url, rootDir)
  }
  return checkPostgresDatabaseUrl(config.database.url, urlSecrets)
}

function isSandboxIsolationConfigured(config: ElysiaRootConfig | null): boolean {
  const mode = config?.agent.toolsSecurity?.sandbox?.mode
  return mode !== undefined && mode !== SandboxMode.OFF
}

function buildHostSandboxCheckItem(
  detection: SandboxDetectionResult,
  isSandboxRequired: boolean,
): DoctorCheckItem {
  const { probe } = detection
  const modesText = probe.supportedModes.length > 0 ? probe.supportedModes.join('/') : 'none'
  if (probe.isAvailable && probe.hasKernelIsolation) {
    return {
      id: CHECK_ID_SANDBOX,
      title: SANDBOX_CHECK_TITLE,
      severity: DoctorSeverity.PASS,
      detail: `宿主机沙箱可用（backend=${probe.backendId}，隔离等级：内核级隔离，支持模式：${modesText}）`,
    }
  }
  if (probe.isAvailable) {
    return {
      id: CHECK_ID_SANDBOX,
      title: SANDBOX_CHECK_TITLE,
      severity: DoctorSeverity.WARN,
      detail: `宿主机沙箱仅提供非内核级守卫（backend=${probe.backendId}，隔离等级：应用层守卫/无内核隔离，支持模式：${modesText}）`,
      suggestion:
        '启用沙箱模式时将在 G2/G3 自动升级为人工审批；如需完整内核级隔离，请运行于支持 Bubblewrap 的 Linux 或 Seatbelt 的 macOS。',
    }
  }
  const reasonSuffix = probe.reason ? `，原因：${probe.reason}` : ''
  return {
    id: CHECK_ID_SANDBOX,
    title: SANDBOX_CHECK_TITLE,
    severity: isSandboxRequired ? DoctorSeverity.FAIL : DoctorSeverity.WARN,
    detail: `宿主机沙箱不可用（backend=${probe.backendId}，隔离等级：无隔离${reasonSuffix}）`,
    suggestion:
      'Linux 请安装 bubblewrap 并启用非特权 user namespace；macOS 请确认 /usr/bin/sandbox-exec 可用。',
  }
}

async function checkHostSandbox(
  config: ElysiaRootConfig | null,
  platform: NodeJS.Platform,
  probeSandbox?: () => Promise<SandboxDetectionResult>,
): Promise<DoctorCheckItem> {
  const isSandboxRequired = isSandboxIsolationConfigured(config)
  try {
    const detection = probeSandbox ? await probeSandbox() : await probeHostSandbox({ platform })
    return buildHostSandboxCheckItem(detection, isSandboxRequired)
  } catch (error: unknown) {
    return {
      id: CHECK_ID_SANDBOX,
      title: SANDBOX_CHECK_TITLE,
      severity: isSandboxRequired ? DoctorSeverity.FAIL : DoctorSeverity.WARN,
      detail: `宿主机沙箱探测异常：${formatCliError(error)}`,
      suggestion: '请检查宿主机沙箱运行时权限与二进制路径配置。',
    }
  }
}

async function runDefaultCoreCapabilityAudit(
  rootDir: string,
): Promise<readonly UnregisteredToolCapabilityReport[]> {
  const kernel = createKernel({
    rootDir,
    logLevel: LogLevel.ERROR,
    logDestination: { write(): void {} },
  })
  const auditConfig = ElysiaRootConfigSchema.parse({
    database: { dialect: DbDialect.SQLITE, url: SQLITE_MEMORY_PATH },
  })
  kernel.root.provide('config', {
    getSnapshot: () => Object.freeze({ revision: 1, data: auditConfig, hash: 'doctor-audit' }),
  } as never)
  try {
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, { baseDir: rootDir })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: rootDir,
      sandboxMode: SandboxMode.OFF,
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, BotAgentFusionService)
    const agent = kernel.root.get('agent', true) as AgentService | undefined
    return agent ? agent.auditToolCapabilities() : Object.freeze([])
  } finally {
    await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: ExitCode.OK })
  }
}

function checkPendingIdentityRebinds(
  config: ElysiaRootConfig | null,
  rootDir: string,
): DoctorCheckItem | null {
  if (config === null) return null
  try {
    const dialect = resolveConfiguredDialect(config.database.url, config.database.dialect)
    if (dialect !== DbDialect.SQLITE) return null
    const filename = resolveSqliteFilename(config.database.url, rootDir)
    if (filename === SQLITE_MEMORY_PATH) return null
    const connection = createSqliteConnection({ filename, isReadonly: true })
    try {
      const tableExists = connection.raw
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identity_rebind_failures'",
        )
        .get()
      if (!tableExists) return null
      const row = connection.raw
        .prepare("SELECT COUNT(*) AS cnt FROM identity_rebind_failures WHERE status = 'pending'")
        .get() as { readonly cnt?: number } | undefined
      const count = Number(row?.cnt ?? 0)
      if (count === 0) return null
      return {
        id: CHECK_ID_IDENTITY_REBIND,
        title: IDENTITY_REBIND_CHECK_TITLE,
        severity: DoctorSeverity.WARN,
        detail: `检测到 ${String(count)} 条未收敛的身份合并重绑失败记录`,
        suggestion:
          '涉及插件监听（如 plugin-memory / adapter-bililive）的记录请通过运行中守护进程的 WebUI Owner RPC `identity/retryRebindFailures` 触发重放；核心内置监听也可执行 `elysia identity rebind-failures --retry`。',
      }
    } finally {
      void connection.close()
    }
  } catch {
    return null
  }
}

async function checkToolCapabilities(
  rootDir: string,
  auditToolCapabilities?: DoctorCommandOptions['auditToolCapabilities'],
): Promise<DoctorCheckItem> {
  try {
    const findings = auditToolCapabilities
      ? await auditToolCapabilities()
      : await runDefaultCoreCapabilityAudit(rootDir)
    if (findings.length === 0) {
      return {
        id: CHECK_ID_CAPABILITIES,
        title: CAPABILITIES_CHECK_TITLE,
        severity: DoctorSeverity.PASS,
        detail:
          '所有核心内置工具声明的 requiredCapabilities 均已在权限目录登记（离线诊断不含外部动态插件）',
      }
    }
    const summary = findings
      .map((item) => `${item.toolName}[${item.missingCapabilities.join(', ')}]`)
      .join('; ')
    return {
      id: CHECK_ID_CAPABILITIES,
      title: CAPABILITIES_CHECK_TITLE,
      severity: DoctorSeverity.WARN,
      detail: `发现 ${String(findings.length)} 个工具引用了未登记的权限能力点：${summary}`,
      suggestion:
        '请在对应插件初始化阶段通过 ctx.permissions.registerCapability() 登记上述能力点，避免执行期触发 Fail-Closed 拒绝。',
    }
  } catch (error: unknown) {
    return {
      id: CHECK_ID_CAPABILITIES,
      title: CAPABILITIES_CHECK_TITLE,
      severity: DoctorSeverity.WARN,
      detail: `工具权限能力一致性自检执行异常：${formatCliError(error)}`,
      suggestion: '请检查核心服务与插件依赖装配后重试 `elysia doctor`。',
    }
  }
}

function formatDoctorHumanReport(report: DoctorReport): string {
  const lines = [
    `Elysia-AI Doctor 体检报告（Node v${report.nodeVersion}，状态：${report.ok ? 'OK' : 'FAILED'}）`,
  ]
  for (const item of report.items) {
    const badge = item.severity.toUpperCase()
    lines.push(`[${badge}] ${item.title} (${item.id}): ${item.detail}`)
    if (item.suggestion !== undefined) {
      lines.push(`       建议：${item.suggestion}`)
    }
  }
  return lines.join('\n')
}

/**
 * Parse CLI arguments accepted by `elysia doctor`.
 *
 * @param argv - Raw arguments following `doctor`.
 * @returns Parsed {@link DoctorCommandOptions} subset.
 */
export function parseDoctorArgs(
  argv: readonly string[],
): Omit<DoctorCommandOptions, 'cwd' | 'env'> {
  let configPath: string | undefined
  let secretsPath: string | undefined
  let isJsonOutput = false
  let shouldFixPerms = false

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--secrets':
        secretsPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--json':
        isJsonOutput = true
        break
      case '--fix-perms':
        shouldFixPerms = true
        break
      default:
        throw createCliUsageError(`未知 doctor 选项："${token}"`)
    }
  }

  return { configPath, secretsPath, isJsonOutput, shouldFixPerms }
}

async function collectDoctorCheckItems(params: {
  readonly configPath: string
  readonly rootDir: string
  readonly secretsPath: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly nodeVersion: string
  readonly platform: NodeJS.Platform
  readonly shouldFixPerms: boolean
  readonly probeSandbox?: () => Promise<SandboxDetectionResult>
  readonly auditToolCapabilities?: DoctorCommandOptions['auditToolCapabilities']
}): Promise<readonly DoctorCheckItem[]> {
  const nodeItem = checkNodeRuntime(params.nodeVersion)
  // Audit secret file permissions BEFORE checkConfigAndSecrets() runs SecretStore.load(),
  // so read-only `elysia doctor` reports loose permissions instead of silently auto-tightening them.
  const permsItem = await checkSecretFilePermissions(
    params.secretsPath,
    params.rootDir,
    process.platform,
    params.shouldFixPerms,
  )
  const configOutcome = await checkConfigAndSecrets(
    params.configPath,
    params.secretsPath,
    params.env,
  )
  const dataDirItem = await checkDataDirectoryAccess(params.rootDir)
  const diskSpillsItem = await checkDiskAndSpills(params.rootDir)
  const portItem = await checkWebuiPort(configOutcome.config)
  const dbItem = await checkDatabaseHealth(configOutcome.config, params.rootDir)
  const sandboxItem = await checkHostSandbox(
    configOutcome.config,
    params.platform,
    params.probeSandbox,
  )
  const capabilityItem = await checkToolCapabilities(params.rootDir, params.auditToolCapabilities)
  const pendingRebindItem = checkPendingIdentityRebinds(configOutcome.config, params.rootDir)
  const items: DoctorCheckItem[] = [
    nodeItem,
    configOutcome.item,
    permsItem,
    dataDirItem,
    diskSpillsItem,
    portItem,
    dbItem,
    sandboxItem,
    capabilityItem,
  ]
  if (pendingRebindItem !== null) items.push(pendingRebindItem)
  return Object.freeze(items)
}

/**
 * Execute `elysia doctor` full-stack offline & online diagnostics:
 * Node >= 24.9 version, JSONC/Zod/secret validation, secret file `0600` permissions,
 * `data/` read-write probe, WebUI port availability, SQLite connectivity/integrity/migrations,
 * and host OS sandbox capability & kernel isolation level.
 *
 * @param options - Configuration path, `--json`, `--fix-perms`, and injectable overrides.
 * @returns Frozen {@link DoctorCommandResult} with exit code `0` (healthy) or `1` (any `fail`).
 */
export async function runDoctorCommand(
  options?: DoctorCommandOptions,
): Promise<DoctorCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const rootDir = path.dirname(configPath)
  const secretsPath =
    options?.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const nodeVersion = options?.nodeVersion ?? process.versions.node
  const { writeStdout } = resolveCliOutputWriters(options)

  const items = await collectDoctorCheckItems({
    configPath,
    rootDir,
    secretsPath,
    env: options?.env ?? process.env,
    nodeVersion,
    platform: options?.platform ?? process.platform,
    shouldFixPerms: options?.shouldFixPerms ?? false,
    probeSandbox: options?.probeSandbox,
    auditToolCapabilities: options?.auditToolCapabilities,
  })
  const ok = items.every((item) => item.severity !== DoctorSeverity.FAIL)
  const report: DoctorReport = Object.freeze({
    checkedAt: new Date().toISOString(),
    nodeVersion: nodeVersion.replace(/^v/, ''),
    ok,
    items,
  })

  writeStdout(
    options?.isJsonOutput
      ? JSON.stringify(report, null, JSON_INDENT_SPACES)
      : formatDoctorHumanReport(report),
  )
  return Object.freeze({
    exitCode: ok ? ExitCode.OK : ExitCode.FATAL_STARTUP,
    report,
  })
}
