import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  createSqliteConnection,
  DbDialect,
  describePreMigrationBackupStrategy,
  extractDatabaseUrlSecrets,
  redactDatabaseUrl,
  resolveConfiguredDialect,
  resolveSqliteFilename,
  SQLITE_MEMORY_PATH,
  sanitizeDatabaseErrorMessage,
} from '@elysia-ai/database'
import {
  atomicWriteFile,
  type ElysiaRootConfig,
  formatValidationIssues,
  readErrnoCode,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  tightenOwnerOnlyFilePermissions,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

const UTF8_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'
const POSIX_OWNER_ONLY_MODE = 0o600
const DEFAULT_BACKUP_SUBDIR_SEGMENTS: readonly string[] = ['data', 'backups']
const BACKUP_DIR_PREFIX = 'backup-'
const BACKUP_RANDOM_BYTES = 2
const SECRETS_BACKUP_FILENAME = 'secrets.json'
const MANIFEST_FILENAME = 'backup-manifest.json'
const PG_DUMP_SUGGESTED_FILENAME = 'elysia.pg.dump'
const JSON_INDENT_SPACES = 2

/** Options accepted by {@link runBackupCommand}. */
export interface BackupCommandOptions extends CliOutputOptions {
  /** Path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Base output directory where the timestamped backup folder is created (`--output`). */
  readonly outputDir?: string
  /** Copy `data/secrets.json` into the backup folder with `0600` mode when `true` (`--include-secrets`). */
  readonly isIncludeSecrets?: boolean
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional environment map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional OS platform override for deterministic POSIX `0600` permission handling. */
  readonly platform?: NodeJS.Platform
  /** Optional wall-clock override for deterministic timestamped folder naming. */
  readonly now?: () => Date
}

/** Structured summary returned by {@link runBackupCommand}. */
export interface BackupCommandResult {
  /** Deterministic CLI exit code (`0` on success, `1` on config or SQLite snapshot failure). */
  readonly exitCode: ExitCode
  /** Absolute path to the newly created timestamped backup directory, or `null` on failure. */
  readonly backupDir: string | null
  /** Absolute path to the copied `elysia.config.json` inside `backupDir`, or `null`. */
  readonly configBackupPath: string | null
  /** Resolved database dialect (`sqlite` or `postgres`), or `null` on early failure. */
  readonly dialect: DbDialect | null
  /** Absolute path to the SQLite `VACUUM INTO` snapshot file, or `null` when skipped/PG. */
  readonly databaseBackupPath: string | null
  /** Operator-facing `pg_dump` hint emitted when backing up a PostgreSQL deployment. */
  readonly pgDumpHint: string | null
  /** Absolute path to the copied `secrets.json` (only when `--include-secrets` and file exists). */
  readonly secretsBackupPath: string | null
  /** `true` when `data/secrets.json` was copied into `backupDir`. */
  readonly secretsIncluded: boolean
}

interface ResolvedBackupConfig {
  readonly config: ElysiaRootConfig
  readonly resolvedDbUrl: string
  readonly urlSecrets: readonly string[]
  readonly dialect: DbDialect
}

interface DatabaseSnapshotOutcome {
  readonly ok: boolean
  readonly databaseBackupPath: string | null
  readonly pgDumpHint: string | null
  readonly note: string
}

/**
 * Parse CLI arguments accepted by `elysia backup [--output <dir>] [--include-secrets]`.
 *
 * @param argv - Raw arguments following `backup`.
 * @returns Parsed options subset for {@link runBackupCommand}.
 */
export function parseBackupArgs(
  argv: readonly string[],
): Omit<BackupCommandOptions, 'cwd' | 'env' | 'platform' | 'now' | 'writeStdout' | 'writeStderr'> {
  let configPath: string | undefined
  let secretsPath: string | undefined
  let outputDir: string | undefined
  let isIncludeSecrets = false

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
      case '--output':
      case '-o':
        outputDir = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--include-secrets':
        isIncludeSecrets = true
        break
      default:
        throw new Error(`未知 backup 选项："${token}"`)
    }
  }

  return { configPath, secretsPath, outputDir, isIncludeSecrets }
}

function formatBackupFolderName(timestamp: Date): string {
  const compactIso = timestamp
    .toISOString()
    .replaceAll('-', '')
    .replaceAll(':', '')
    .replace('.', '')
  const randomSuffix = randomBytes(BACKUP_RANDOM_BYTES).toString('hex')
  return `${BACKUP_DIR_PREFIX}${compactIso}-${randomSuffix}`
}

function buildBackupFailureResult(): BackupCommandResult {
  return Object.freeze({
    exitCode: ExitCode.FATAL_STARTUP,
    backupDir: null,
    configBackupPath: null,
    dialect: null,
    databaseBackupPath: null,
    pgDumpHint: null,
    secretsBackupPath: null,
    secretsIncluded: false,
  })
}

async function loadAndResolveBackupConfig(
  configPath: string,
  secretsPath: string,
  env: Readonly<Record<string, string | undefined>>,
  writeStderr: (line: string) => void,
): Promise<ResolvedBackupConfig | null> {
  let rawText: string
  try {
    rawText = await fs.readFile(configPath, UTF8_ENCODING)
  } catch (error: unknown) {
    writeStderr(`读取配置文件失败（${configPath}）：${formatCliError(error)}`)
    return null
  }
  const parsed = validateConfigDocument(rawText, { filePath: configPath })
  if (!parsed.ok) {
    writeStderr(formatValidationIssues(parsed.issues))
    return null
  }

  const store = new SecretStore({
    filePath: secretsPath,
    onPermissionWarning: (message) => {
      writeStderr(`[security] ${message}`)
    },
  })
  await store.load().catch(() => undefined)
  const resolved = resolveConfigSecrets(parsed.config, {
    getSecret: (key) => store.get(key),
    env,
    isStrictSecrets: false,
    filePath: configPath,
  })
  const resolvedDbUrl = resolved.resolvedConfig.database.url
  const urlSecrets = extractDatabaseUrlSecrets(resolvedDbUrl)
  try {
    const dialect = resolveConfiguredDialect(resolvedDbUrl, parsed.config.database.dialect)
    return { config: parsed.config, resolvedDbUrl, urlSecrets, dialect }
  } catch (error: unknown) {
    writeStderr(`解析数据库方言失败：${sanitizeDatabaseErrorMessage(error, urlSecrets)}`)
    return null
  }
}

async function executeSqliteVacuumSnapshot(
  sourceDbPath: string,
  backupDir: string,
  urlSecrets: readonly string[],
  writeStderr: (line: string) => void,
): Promise<DatabaseSnapshotOutcome> {
  const snapshotPath = path.join(backupDir, path.basename(sourceDbPath))
  const escapedTarget = snapshotPath.replaceAll("'", "''")
  let connection: ReturnType<typeof createSqliteConnection> | undefined
  try {
    connection = createSqliteConnection({ filename: sourceDbPath })
    connection.raw.exec(`VACUUM INTO '${escapedTarget}'`)
    const stats = await fs.stat(snapshotPath)
    if (stats.size <= 0) {
      throw new Error('生成的 SQLite 快照文件为空')
    }
    return {
      ok: true,
      databaseBackupPath: snapshotPath,
      pgDumpHint: null,
      note: `SQLite 一致性快照已生成（VACUUM INTO）：${snapshotPath}`,
    }
  } catch (error: unknown) {
    await fs.rm(snapshotPath, { force: true }).catch(() => undefined)
    writeStderr(`SQLite VACUUM INTO 快照失败：${sanitizeDatabaseErrorMessage(error, urlSecrets)}`)
    return { ok: false, databaseBackupPath: null, pgDumpHint: null, note: 'SQLite 快照失败' }
  } finally {
    await connection?.close()
  }
}

async function snapshotDatabaseForBackup(
  resolved: ResolvedBackupConfig,
  rootDir: string,
  backupDir: string,
  writeStderr: (line: string) => void,
): Promise<DatabaseSnapshotOutcome> {
  if (resolved.dialect === DbDialect.POSTGRES) {
    const safeUrl = redactDatabaseUrl(resolved.resolvedDbUrl)
    const guidance = describePreMigrationBackupStrategy(DbDialect.POSTGRES, 'cli-backup')
    const dumpTarget = path.join(backupDir, PG_DUMP_SUGGESTED_FILENAME)
    const pgDumpHint = `检测到 PostgreSQL 数据库（${safeUrl}）；${guidance.notice} 推荐命令：pg_dump --format=custom --file="${dumpTarget}" "<DATABASE_URL>"`
    return { ok: true, databaseBackupPath: null, pgDumpHint, note: pgDumpHint }
  }

  const sqliteFilename = resolveSqliteFilename(resolved.resolvedDbUrl, rootDir)
  if (sqliteFilename === SQLITE_MEMORY_PATH) {
    return {
      ok: true,
      databaseBackupPath: null,
      pgDumpHint: null,
      note: 'SQLite 内存数据库 (:memory:) 无需文件快照，已跳过。',
    }
  }

  try {
    await fs.access(sqliteFilename)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) {
      return {
        ok: true,
        databaseBackupPath: null,
        pgDumpHint: null,
        note: `SQLite 数据库文件尚未创建（${sqliteFilename}），已跳过数据库快照。`,
      }
    }
    writeStderr(`无法访问 SQLite 数据库（${sqliteFilename}）：${formatCliError(error)}`)
    return { ok: false, databaseBackupPath: null, pgDumpHint: null, note: '数据库访问失败' }
  }

  return executeSqliteVacuumSnapshot(sqliteFilename, backupDir, resolved.urlSecrets, writeStderr)
}

async function handleSecretsBackup(params: {
  readonly secretsPath: string
  readonly backupDir: string
  readonly isIncludeSecrets: boolean
  readonly platform: NodeJS.Platform
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}): Promise<string | null> {
  if (!params.isIncludeSecrets) {
    params.writeStdout(
      '默认已排除密钥库（data/secrets.json）；如需包含请显式传入 --include-secrets 并加密保管。',
    )
    return null
  }

  let rawSecrets: string
  try {
    rawSecrets = await fs.readFile(params.secretsPath, UTF8_ENCODING)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) {
      params.writeStdout(`未找到密钥库文件（${params.secretsPath}），已跳过密钥备份。`)
      return null
    }
    throw error
  }

  const targetPath = path.join(params.backupDir, SECRETS_BACKUP_FILENAME)
  await atomicWriteFile(targetPath, rawSecrets, {
    fileMode: POSIX_OWNER_ONLY_MODE,
    beforeRename: (tempPath) =>
      tightenOwnerOnlyFilePermissions(tempPath, { platform: params.platform }),
  })
  params.writeStderr(
    `[WARN] 安全警示：备份已包含明文密钥库 ${targetPath}（权限 0600），请务必离线加密保存且严禁提交至 Git！`,
  )
  return targetPath
}

async function writeBackupManifest(params: {
  readonly backupDir: string
  readonly createdAt: string
  readonly dialect: DbDialect
  readonly databaseBackupPath: string | null
  readonly pgDumpHint: string | null
  readonly secretsBackupPath: string | null
}): Promise<void> {
  const manifest = {
    createdAt: params.createdAt,
    configFile: DEFAULT_CONFIG_FILENAME,
    database: {
      dialect: params.dialect,
      snapshotFile:
        params.databaseBackupPath !== null ? path.basename(params.databaseBackupPath) : null,
      pgDumpHint: params.pgDumpHint,
    },
    secretsIncluded: params.secretsBackupPath !== null,
    secretsFile: params.secretsBackupPath !== null ? path.basename(params.secretsBackupPath) : null,
  }
  await atomicWriteFile(
    path.join(params.backupDir, MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, JSON_INDENT_SPACES)}\n`,
  )
}

interface BackupExecutionParams {
  readonly resolved: ResolvedBackupConfig
  readonly configPath: string
  readonly rootDir: string
  readonly secretsPath: string
  readonly backupDir: string
  readonly nowDate: Date
  readonly isIncludeSecrets: boolean
  readonly platform: NodeJS.Platform
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}

async function executeBackupSnapshot(params: BackupExecutionParams): Promise<BackupCommandResult> {
  await fs.mkdir(params.backupDir, { recursive: true })
  const configBackupPath = path.join(params.backupDir, DEFAULT_CONFIG_FILENAME)
  const rawConfig = await fs.readFile(params.configPath, 'utf8')
  await atomicWriteFile(configBackupPath, rawConfig, {
    fileMode: POSIX_OWNER_ONLY_MODE,
    beforeRename: (tempPath) =>
      tightenOwnerOnlyFilePermissions(tempPath, { platform: params.platform }),
  })

  const dbOutcome = await snapshotDatabaseForBackup(
    params.resolved,
    params.rootDir,
    params.backupDir,
    params.writeStderr,
  )
  if (!dbOutcome.ok) return buildBackupFailureResult()
  params.writeStdout(dbOutcome.note)

  const secretsBackupPath = await handleSecretsBackup(params)
  await writeBackupManifest({
    backupDir: params.backupDir,
    createdAt: params.nowDate.toISOString(),
    dialect: params.resolved.dialect,
    databaseBackupPath: dbOutcome.databaseBackupPath,
    pgDumpHint: dbOutcome.pgDumpHint,
    secretsBackupPath,
  })
  params.writeStdout(`备份已完成：${params.backupDir}`)

  return Object.freeze({
    exitCode: ExitCode.OK,
    backupDir: params.backupDir,
    configBackupPath,
    dialect: params.resolved.dialect,
    databaseBackupPath: dbOutcome.databaseBackupPath,
    pgDumpHint: dbOutcome.pgDumpHint,
    secretsBackupPath,
    secretsIncluded: secretsBackupPath !== null,
  })
}

/**
 * Create a timestamped deployment backup directory containing:
 * 1. Verbatim `elysia.config.json`;
 * 2. Consistent SQLite `VACUUM INTO` snapshot (or an operator `pg_dump` notice for PostgreSQL);
 * 3. Optional `secrets.json` (excluded by default; copied with `0600` mode and a security warning
 *    only when `--include-secrets` is explicitly set).
 *
 * @param options - Config/secrets paths, `--output`, `--include-secrets`, and injectable hooks.
 * @returns Frozen {@link BackupCommandResult}.
 */
export async function runBackupCommand(
  options?: BackupCommandOptions,
): Promise<BackupCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const rootDir = path.dirname(configPath)
  const secretsPath =
    options?.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const outputBaseDir =
    options?.outputDir !== undefined
      ? path.resolve(cwd, options.outputDir)
      : path.join(rootDir, ...DEFAULT_BACKUP_SUBDIR_SEGMENTS)
  const nowDate = (options?.now ?? (() => new Date()))()
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  const resolved = await loadAndResolveBackupConfig(
    configPath,
    secretsPath,
    options?.env ?? process.env,
    writeStderr,
  )
  if (resolved === null) return buildBackupFailureResult()

  const backupDir = path.join(outputBaseDir, formatBackupFolderName(nowDate))
  return executeBackupSnapshot({
    resolved,
    configPath,
    rootDir,
    secretsPath,
    backupDir,
    nowDate,
    isIncludeSecrets: options?.isIncludeSecrets === true,
    platform: options?.platform ?? process.platform,
    writeStdout,
    writeStderr,
  })
}
