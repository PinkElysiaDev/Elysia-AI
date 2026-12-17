import fs from 'node:fs/promises'
import path from 'node:path'
import {
  applyJsoncEdits,
  atomicWriteFile,
  buildV1ToV2MigrationActions,
  CONFIG_SCHEMA_VERSION_CURRENT,
  CONFIG_SCHEMA_VERSION_V1,
  type ConfigDiffResult,
  computeConfigDiff,
  createConfigBackup,
  createSecretRedactor,
  type ElysiaRootConfig,
  formatValidationIssues,
  isPlainRecord,
  type JsoncPatchOp,
  parseJsoncDocument,
  type RedactedPatchItem,
  readErrnoCode,
  resolveDefaultSecretsPath,
  SecretStore,
  validateConfigDocument,
  writePatchedConfigFile,
} from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

/** Current supported `schemaVersion` for `elysia.config.json`. */
export const CURRENT_CONFIG_SCHEMA_VERSION = CONFIG_SCHEMA_VERSION_CURRENT

/** Canonical status vocabulary returned by {@link runConfigMigrateCommand}. */
export const ConfigMigrateStatus = {
  UP_TO_DATE: 'up-to-date',
  NEEDS_MIGRATION: 'needs-migration',
  MIGRATED: 'migrated',
  UNSUPPORTED_FUTURE_VERSION: 'unsupported-future-version',
  INVALID_VERSION: 'invalid-version',
  ERROR: 'error',
} as const

/** Union of valid {@link ConfigMigrateStatus} values. */
export type ConfigMigrateStatus = (typeof ConfigMigrateStatus)[keyof typeof ConfigMigrateStatus]

const UTF8_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'
const JSON_INDENT_SPACES = 2
const INITIAL_REVISION = 1
const BACKUP_DIR_SEGMENTS: readonly string[] = ['data', 'backups', 'config']
const MANAGED_BACKUP_PREFIX = 'elysia.config.'
const MANAGED_BACKUP_SUFFIX = '.json'
const LEGACY_BACKUP_SUFFIX = '.bak'
const ONE_BASED_OFFSET = 1

/** Metadata describing a discovered backup snapshot under `data/backups/config/`. */
export interface ConfigBackupEntry {
  /** Backup filename (without directory prefix). */
  readonly filename: string
  /** Absolute path to the backup file. */
  readonly filePath: string
  /** Last modified timestamp in UTC milliseconds. */
  readonly mtimeMs: number
  /** File size in bytes. */
  readonly sizeBytes: number
}

/** Options accepted by {@link runConfigDiffCommand}. */
export interface ConfigDiffCommandOptions extends CliOutputOptions {
  /** Target `elysia.config.json` path (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory for resolving relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Explicit baseline config file path to diff against (`--against`). */
  readonly againstPath?: string
  /** Compare against the latest backup in `data/backups/config/` (`--latest-backup`). */
  readonly isLatestBackup?: boolean
  /** Optional override backup directory (defaults to `<configDir>/data/backups/config`). */
  readonly backupDir?: string
  /** Optional override path to `data/secrets.json` for extra redactor protection. */
  readonly secretsPath?: string
  /** Emit structured JSON diff output when `true`. */
  readonly isJsonOutput?: boolean
}

/** Structured outcome returned by {@link runConfigDiffCommand}. */
export interface ConfigDiffCommandResult {
  /** Deterministic CLI exit code (`0` on success, `1` on read/validation/missing-backup error). */
  readonly exitCode: ExitCode
  /** Absolute path to the current configuration file. */
  readonly configPath: string
  /** Absolute path to the baseline file compared against (or `null` when unavailable). */
  readonly againstPath: string | null
  /** Whether any differences were detected. */
  readonly hasChanges: boolean
  /** Redacted {@link ConfigDiffResult} when diffing succeeded. */
  readonly diff: ConfigDiffResult | null
}

/** Options accepted by {@link runConfigRollbackCommand}. */
export interface ConfigRollbackCommandOptions extends CliOutputOptions {
  /** Target `elysia.config.json` path (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory for resolving relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Explicit backup file path or filename inside `data/backups/config/` (`--to`). */
  readonly toFile?: string
  /** List available backups in reverse chronological order without modifying disk (`--list`). */
  readonly isList?: boolean
  /** Confirm rollback without prompting (`--yes`). */
  readonly isYes?: boolean
  /** Optional override backup directory (defaults to `<configDir>/data/backups/config`). */
  readonly backupDir?: string
  /** Optional confirmation callback invoked when `isYes` is `false`. */
  readonly confirm?: (prompt: string) => Promise<boolean> | boolean
}

/** Structured outcome returned by {@link runConfigRollbackCommand}. */
export interface ConfigRollbackCommandResult {
  /** Deterministic CLI exit code (`0` on success/listing, `1` on error or refusal). */
  readonly exitCode: ExitCode
  /** Absolute path to the target configuration file. */
  readonly configPath: string
  /** Selected backup file path that was restored or evaluated, if any. */
  readonly restoredFrom: string | null
  /** Safety backup of the previous configuration taken before rollback, if any. */
  readonly preRollbackBackupPath: string | null
  /** Available backups discovered in descending chronological order. */
  readonly backups: readonly ConfigBackupEntry[]
  /** `true` when rollback atomically updated `configPath`. */
  readonly rolledBack: boolean
}

/** Planned comment-preserving migration action reported by {@link runConfigMigrateCommand}. */
export interface ConfigMigrationAction {
  /** Human-readable explanation of the planned migration step. */
  readonly description: string
  /** JSONC edit applied during migration. */
  readonly edit: JsoncPatchOp
}

/** Options accepted by {@link runConfigMigrateCommand}. */
export interface ConfigMigrateCommandOptions extends CliOutputOptions {
  /** Target `elysia.config.json` path (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory for resolving relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Preview planned migrations without writing to disk (`--dry-run`, default). */
  readonly isDryRun?: boolean
  /** Apply planned migrations atomically while preserving JSONC comments (`--apply`). */
  readonly isApply?: boolean
  /** Optional override backup directory used when `--apply` backs up the previous file. */
  readonly backupDir?: string
}

/** Structured outcome returned by {@link runConfigMigrateCommand}. */
export interface ConfigMigrateCommandResult {
  /** Deterministic CLI exit code (`0` on up-to-date/preview/applied, `1` on error or future version). */
  readonly exitCode: ExitCode
  /** Absolute path to the inspected configuration file. */
  readonly configPath: string
  /** Machine-readable migration status. */
  readonly status: ConfigMigrateStatus
  /** Raw `schemaVersion` observed prior to migration (`null` when missing). */
  readonly detectedVersion: number | null
  /** Target schema version (`1`). */
  readonly targetVersion: number
  /** Planned or applied comment-preserving migration actions. */
  readonly actions: readonly ConfigMigrationAction[]
  /** `true` when changes were atomically persisted to disk. */
  readonly applied: boolean
  /** Rolling backup path created before applying changes, if any. */
  readonly backupPath: string | null
}

/**
 * Determine whether a filename in `data/backups/config/` is a recognized config backup
 * (either `elysia.config.*.json` or `*.bak`).
 *
 * @param filename - Base filename to inspect.
 * @returns `true` when the file is eligible for diffing and rollback.
 */
export function isConfigBackupFilename(filename: string): boolean {
  const isManagedJson =
    filename.startsWith(MANAGED_BACKUP_PREFIX) && filename.endsWith(MANAGED_BACKUP_SUFFIX)
  return isManagedJson || filename.endsWith(LEGACY_BACKUP_SUFFIX)
}

function resolveBackupDir(configPath: string, overrideDir?: string, cwd?: string): string {
  if (overrideDir !== undefined) {
    return path.resolve(cwd ?? path.dirname(configPath), overrideDir)
  }
  return path.join(path.dirname(configPath), ...BACKUP_DIR_SEGMENTS)
}

/**
 * List recognized configuration backup files in `backupDir` sorted newest-first
 * (descending `mtimeMs`, breaking ties by descending filename).
 *
 * @param backupDir - Absolute path to the configuration backup directory.
 * @returns Frozen list of {@link ConfigBackupEntry} records ordered newest-first.
 */
export async function listConfigBackups(backupDir: string): Promise<readonly ConfigBackupEntry[]> {
  let names: string[]
  try {
    names = await fs.readdir(backupDir)
  } catch (error: unknown) {
    if (readErrnoCode(error) === ENOENT_ERRNO) return Object.freeze([])
    throw error
  }

  const entries: ConfigBackupEntry[] = []
  for (const filename of names) {
    if (!isConfigBackupFilename(filename)) continue
    const filePath = path.join(backupDir, filename)
    const stats = await fs.stat(filePath).catch(() => null)
    if (stats === null || !stats.isFile()) continue
    entries.push({ filename, filePath, mtimeMs: stats.mtimeMs, sizeBytes: stats.size })
  }

  entries.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs
    return right.filename.localeCompare(left.filename)
  })
  return Object.freeze(entries)
}

/**
 * Parse CLI arguments accepted by `elysia config diff [--against <file> | --latest-backup]`.
 *
 * @param argv - Raw arguments following `config diff`.
 * @returns Parsed options subset for {@link runConfigDiffCommand}.
 */
export function parseConfigDiffArgs(
  argv: readonly string[],
): Omit<ConfigDiffCommandOptions, 'cwd' | 'writeStdout' | 'writeStderr'> {
  let configPath: string | undefined
  let againstPath: string | undefined
  let isLatestBackup = false
  let backupDir: string | undefined
  let secretsPath: string | undefined
  let isJsonOutput = false

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--against':
        againstPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--latest-backup':
        isLatestBackup = true
        break
      case '--backup-dir':
        backupDir = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--secrets':
        secretsPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--json':
        isJsonOutput = true
        break
      default:
        throw new Error(`未知 config diff 选项："${token}"`)
    }
  }

  if (againstPath !== undefined && isLatestBackup) {
    throw new Error('--against 与 --latest-backup 互斥，请仅指定其中一项')
  }
  return { configPath, againstPath, isLatestBackup, backupDir, secretsPath, isJsonOutput }
}

/**
 * Parse CLI arguments accepted by `elysia config rollback [--to <file>] [--list] [--yes]`.
 *
 * @param argv - Raw arguments following `config rollback`.
 * @returns Parsed options subset for {@link runConfigRollbackCommand}.
 */
export function parseConfigRollbackArgs(
  argv: readonly string[],
): Omit<ConfigRollbackCommandOptions, 'cwd' | 'confirm' | 'writeStdout' | 'writeStderr'> {
  let configPath: string | undefined
  let toFile: string | undefined
  let isList = false
  let isYes = false
  let backupDir: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--to':
        toFile = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--list':
        isList = true
        break
      case '--yes':
      case '-y':
        isYes = true
        break
      case '--backup-dir':
        backupDir = readNextFlagValue(argv, index, token)
        index += 1
        break
      default:
        throw new Error(`未知 config rollback 选项："${token}"`)
    }
  }

  return { configPath, toFile, isList, isYes, backupDir }
}

/**
 * Parse CLI arguments accepted by `elysia config migrate [--dry-run | --apply]`.
 *
 * @param argv - Raw arguments following `config migrate`.
 * @returns Parsed options subset for {@link runConfigMigrateCommand}.
 */
export function parseConfigMigrateArgs(
  argv: readonly string[],
): Omit<ConfigMigrateCommandOptions, 'cwd' | 'writeStdout' | 'writeStderr'> {
  let configPath: string | undefined
  let isDryRun = false
  let isApply = false
  let backupDir: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--dry-run':
        isDryRun = true
        break
      case '--apply':
        isApply = true
        break
      case '--backup-dir':
        backupDir = readNextFlagValue(argv, index, token)
        index += 1
        break
      default:
        throw new Error(`未知 config migrate 选项："${token}"`)
    }
  }

  if (isDryRun && isApply) {
    throw new Error('--dry-run 与 --apply 互斥，请仅指定其中一项')
  }
  return { configPath, isDryRun, isApply, backupDir }
}

async function readValidatedConfigFile(
  filePath: string,
  writeStderr: (line: string) => void,
): Promise<ElysiaRootConfig | null> {
  let rawText: string
  try {
    rawText = await fs.readFile(filePath, UTF8_ENCODING)
  } catch (error: unknown) {
    writeStderr(`读取配置文件失败（${filePath}）：${formatCliError(error)}`)
    return null
  }
  const outcome = validateConfigDocument(rawText, { filePath })
  if (!outcome.ok) {
    writeStderr(formatValidationIssues(outcome.issues))
    return null
  }
  return outcome.config
}

async function scrubPatchWithSecretStore(
  patch: readonly RedactedPatchItem[],
  secretsPath: string,
  writeStderr: (line: string) => void,
): Promise<readonly RedactedPatchItem[]> {
  const store = new SecretStore({
    filePath: secretsPath,
    onPermissionWarning: (message) => {
      writeStderr(`[security] ${message}`)
    },
  })
  await store.load().catch(() => undefined)
  const redactor = createSecretRedactor(store.listValues())
  return patch.map((item) => {
    if (item.op === 'remove') return item
    return {
      ...item,
      value: redactor.redactValue(item.value),
    }
  })
}

async function resolveDiffBaselinePath(
  cwd: string,
  backupDir: string,
  againstPath: string | undefined,
  writeStderr: (line: string) => void,
): Promise<string | null> {
  if (againstPath !== undefined) {
    return path.resolve(cwd, againstPath)
  }
  const backups = await listConfigBackups(backupDir)
  const latest = backups[0]
  if (latest === undefined) {
    writeStderr(`未在 ${backupDir} 找到可用配置备份（可使用 --against <file> 指定对比文件）`)
    return null
  }
  return latest.filePath
}

function emitConfigDiffOutput(
  configPath: string,
  againstPath: string,
  diff: ConfigDiffResult,
  isJsonOutput: boolean,
  writeStdout: (line: string) => void,
): void {
  if (isJsonOutput) {
    const payload = {
      configPath,
      againstPath,
      level: diff.level,
      restartRequired: diff.restartRequired,
      changedPointers: diff.changedPointers,
      affectedEntryIds: diff.affectedEntryIds,
      patch: diff.redactedPatch,
    }
    writeStdout(JSON.stringify(payload, null, JSON_INDENT_SPACES))
    return
  }

  writeStdout(`配置差异对比：${againstPath} -> ${configPath}`)
  if (diff.redactedPatch.length === 0) {
    writeStdout('无配置差异（两份配置等效）。')
    return
  }
  const restartNote = diff.restartRequired ? '（需要受控重启）' : ''
  writeStdout(`热更级别：${diff.level}${restartNote}，变更项：${String(diff.redactedPatch.length)}`)
  writeStdout(JSON.stringify(diff.redactedPatch, null, JSON_INDENT_SPACES))
}

function buildDiffFailure(configPath: string, againstPath: string | null): ConfigDiffCommandResult {
  return Object.freeze({
    exitCode: ExitCode.FATAL_STARTUP,
    configPath,
    againstPath,
    hasChanges: false,
    diff: null,
  })
}

/**
 * Diff the current `elysia.config.json` against either an explicit `--against <file>` or
 * the newest backup in `data/backups/config/`, emitting secret-redacted RFC 6902 patch items.
 *
 * @param options - Paths, backup selection flags, JSON format flag, and output sinks.
 * @returns Frozen {@link ConfigDiffCommandResult}.
 */
export async function runConfigDiffCommand(
  options?: ConfigDiffCommandOptions,
): Promise<ConfigDiffCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const backupDir = resolveBackupDir(configPath, options?.backupDir, cwd)
  const secretsPath =
    options?.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  const againstPath = await resolveDiffBaselinePath(
    cwd,
    backupDir,
    options?.againstPath,
    writeStderr,
  )
  if (againstPath === null) return buildDiffFailure(configPath, null)

  const baselineConfig = await readValidatedConfigFile(againstPath, writeStderr)
  const currentConfig = await readValidatedConfigFile(configPath, writeStderr)
  if (baselineConfig === null || currentConfig === null) {
    return buildDiffFailure(configPath, againstPath)
  }

  const rawDiff = computeConfigDiff(baselineConfig, currentConfig)
  const scrubbedPatch = await scrubPatchWithSecretStore(
    rawDiff.redactedPatch,
    secretsPath,
    writeStderr,
  )
  const finalDiff: ConfigDiffResult = { ...rawDiff, redactedPatch: scrubbedPatch }
  emitConfigDiffOutput(
    configPath,
    againstPath,
    finalDiff,
    options?.isJsonOutput ?? false,
    writeStdout,
  )
  return Object.freeze({
    exitCode: ExitCode.OK,
    configPath,
    againstPath,
    hasChanges: finalDiff.redactedPatch.length > 0,
    diff: finalDiff,
  })
}

async function resolveRollbackTargetPath(
  cwd: string,
  backupDir: string,
  toFile: string | undefined,
  backups: readonly ConfigBackupEntry[],
  writeStderr: (line: string) => void,
): Promise<string | null> {
  if (toFile === undefined) {
    const latest = backups[0]
    if (latest === undefined) {
      writeStderr(`未在 ${backupDir} 找到可回滚的配置备份`)
      return null
    }
    return latest.filePath
  }

  const directPath = path.resolve(cwd, toFile)
  try {
    await fs.access(directPath)
    return directPath
  } catch {
    const insideBackupDir = path.resolve(backupDir, toFile)
    try {
      await fs.access(insideBackupDir)
      return insideBackupDir
    } catch {
      writeStderr(`找不到指定的备份文件："${toFile}"（已检查 ${directPath} 与 ${insideBackupDir}）`)
      return null
    }
  }
}

function printBackupListing(
  backupDir: string,
  backups: readonly ConfigBackupEntry[],
  writeStdout: (line: string) => void,
): void {
  if (backups.length === 0) {
    writeStdout(`备份目录为空：${backupDir}`)
    return
  }
  writeStdout(`可用配置备份（${backupDir}，按时间倒序）：`)
  for (const [index, entry] of backups.entries()) {
    const timestamp = new Date(entry.mtimeMs).toISOString()
    writeStdout(
      `  ${String(index + ONE_BASED_OFFSET)}) ${entry.filename}  (${timestamp}, ${String(entry.sizeBytes)} bytes)`,
    )
  }
}

async function confirmRollbackExecution(
  targetPath: string,
  configPath: string,
  options: ConfigRollbackCommandOptions | undefined,
  writeStderr: (line: string) => void,
): Promise<boolean> {
  if (options?.isYes === true) return true
  if (options?.confirm !== undefined) {
    const accepted = await options.confirm(`确认将 ${targetPath} 回滚写回至 ${configPath}？`)
    if (!accepted) {
      writeStderr('已取消配置回滚操作。')
    }
    return accepted
  }
  writeStderr(
    `预检通过：${targetPath}。为防止误覆盖当前配置，请显式附加 --yes 确认回滚至 ${configPath}。`,
  )
  return false
}

function buildRollbackResult(params: {
  readonly exitCode: ExitCode
  readonly configPath: string
  readonly restoredFrom: string | null
  readonly preRollbackBackupPath: string | null
  readonly backups: readonly ConfigBackupEntry[]
  readonly rolledBack: boolean
}): ConfigRollbackCommandResult {
  return Object.freeze(params)
}

async function readAndPrecheckBackup(
  targetPath: string,
  writeStderr: (line: string) => void,
): Promise<string | null> {
  let backupRawText: string
  try {
    backupRawText = await fs.readFile(targetPath, UTF8_ENCODING)
  } catch (error: unknown) {
    writeStderr(`读取备份文件失败（${targetPath}）：${formatCliError(error)}`)
    return null
  }
  const validation = validateConfigDocument(backupRawText, { filePath: targetPath })
  if (!validation.ok) {
    writeStderr(`备份文件离线预检未通过，已拒绝回滚：${targetPath}`)
    writeStderr(formatValidationIssues(validation.issues))
    return null
  }
  return backupRawText
}

function buildRollbackFailure(
  configPath: string,
  restoredFrom: string | null,
  backups: readonly ConfigBackupEntry[],
): ConfigRollbackCommandResult {
  return buildRollbackResult({
    exitCode: ExitCode.FATAL_STARTUP,
    configPath,
    restoredFrom,
    preRollbackBackupPath: null,
    backups,
    rolledBack: false,
  })
}

async function executeValidatedRollback(params: {
  readonly targetPath: string
  readonly configPath: string
  readonly backupDir: string
  readonly backups: readonly ConfigBackupEntry[]
  readonly options: ConfigRollbackCommandOptions | undefined
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}): Promise<ConfigRollbackCommandResult> {
  const backupRawText = await readAndPrecheckBackup(params.targetPath, params.writeStderr)
  if (backupRawText === null) {
    return buildRollbackFailure(params.configPath, params.targetPath, params.backups)
  }
  const confirmed = await confirmRollbackExecution(
    params.targetPath,
    params.configPath,
    params.options,
    params.writeStderr,
  )
  if (!confirmed) {
    return buildRollbackFailure(params.configPath, params.targetPath, params.backups)
  }

  const preRollbackBackupPath =
    (await createConfigBackup(params.configPath, { backupDir: params.backupDir })) ?? null
  await atomicWriteFile(params.configPath, backupRawText)
  params.writeStdout(`已原子回滚配置：${params.targetPath} -> ${params.configPath}`)
  if (preRollbackBackupPath !== null) {
    params.writeStdout(`回滚前已备份原配置至：${preRollbackBackupPath}`)
  }
  return buildRollbackResult({
    exitCode: ExitCode.OK,
    configPath: params.configPath,
    restoredFrom: params.targetPath,
    preRollbackBackupPath,
    backups: params.backups,
    rolledBack: true,
  })
}

/**
 * List available configuration backups or atomically roll back `elysia.config.json` to a
 * pre-validated backup after snapping a safety backup of the current configuration.
 *
 * @param options - Config path, `--to`, `--list`, `--yes`, and confirmation/output hooks.
 * @returns Frozen {@link ConfigRollbackCommandResult}.
 */
export async function runConfigRollbackCommand(
  options?: ConfigRollbackCommandOptions,
): Promise<ConfigRollbackCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const backupDir = resolveBackupDir(configPath, options?.backupDir, cwd)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  const backups = await listConfigBackups(backupDir)

  if (options?.isList === true) {
    printBackupListing(backupDir, backups, writeStdout)
    return buildRollbackResult({
      exitCode: ExitCode.OK,
      configPath,
      restoredFrom: null,
      preRollbackBackupPath: null,
      backups,
      rolledBack: false,
    })
  }

  const targetPath = await resolveRollbackTargetPath(
    cwd,
    backupDir,
    options?.toFile,
    backups,
    writeStderr,
  )
  if (targetPath === null) return buildRollbackFailure(configPath, null, backups)
  if (path.resolve(targetPath) === path.resolve(configPath)) {
    writeStderr(`拒绝回滚：目标备份文件与当前配置文件路径相同（${configPath}）`)
    return buildRollbackFailure(configPath, targetPath, backups)
  }
  return executeValidatedRollback({
    targetPath,
    configPath,
    backupDir,
    backups,
    options,
    writeStdout,
    writeStderr,
  })
}

function buildMigrateResult(params: {
  readonly exitCode: ExitCode
  readonly configPath: string
  readonly status: ConfigMigrateStatus
  readonly detectedVersion: number | null
  readonly actions: readonly ConfigMigrationAction[]
  readonly applied: boolean
  readonly backupPath: string | null
}): ConfigMigrateCommandResult {
  return Object.freeze({
    ...params,
    targetVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  })
}

function planSchemaVersionMigration(rawObject: Readonly<Record<string, unknown>>):
  | {
      readonly kind: 'up-to-date'
      readonly detectedVersion: number
    }
  | {
      readonly kind: 'migrate'
      readonly detectedVersion: number | null
      readonly actions: readonly ConfigMigrationAction[]
    }
  | {
      readonly kind: 'future'
      readonly detectedVersion: number
    }
  | {
      readonly kind: 'invalid'
      readonly rawValue: unknown
    } {
  const rawVersion = rawObject.schemaVersion
  if (rawVersion === CURRENT_CONFIG_SCHEMA_VERSION) {
    return { kind: 'up-to-date', detectedVersion: CURRENT_CONFIG_SCHEMA_VERSION }
  }
  if (rawVersion === undefined || rawVersion === CONFIG_SCHEMA_VERSION_V1) {
    return {
      kind: 'migrate',
      detectedVersion: rawVersion === CONFIG_SCHEMA_VERSION_V1 ? CONFIG_SCHEMA_VERSION_V1 : null,
      actions: buildV1ToV2MigrationActions(rawObject),
    }
  }
  if (
    typeof rawVersion === 'number' &&
    Number.isInteger(rawVersion) &&
    rawVersion > CURRENT_CONFIG_SCHEMA_VERSION
  ) {
    return { kind: 'future', detectedVersion: rawVersion }
  }
  return { kind: 'invalid', rawValue: rawVersion }
}

async function persistConfigMigrationEdits(params: {
  readonly configPath: string
  readonly rawText: string
  readonly detectedVersion: number | null
  readonly actions: readonly ConfigMigrationAction[]
  readonly edits: readonly JsoncPatchOp[]
  readonly backupDir: string
  readonly writeStdout: (line: string) => void
}): Promise<ConfigMigrateCommandResult> {
  const writeResult = await writePatchedConfigFile({
    configPath: params.configPath,
    baseText: params.rawText,
    expectedRev: INITIAL_REVISION,
    currentRev: INITIAL_REVISION,
    edits: params.edits,
    backupDir: params.backupDir,
  })
  params.writeStdout(
    `配置迁移已完成（schemaVersion=${String(CURRENT_CONFIG_SCHEMA_VERSION)}，保留原始注释）：${params.configPath}`,
  )
  if (writeResult.backupPath !== undefined) {
    params.writeStdout(`迁移前已备份原配置至：${writeResult.backupPath}`)
  }
  return buildMigrateResult({
    exitCode: ExitCode.OK,
    configPath: params.configPath,
    status: ConfigMigrateStatus.MIGRATED,
    detectedVersion: params.detectedVersion,
    actions: params.actions,
    applied: true,
    backupPath: writeResult.backupPath ?? null,
  })
}

async function applyOrPreviewConfigMigration(params: {
  readonly configPath: string
  readonly rawText: string
  readonly detectedVersion: number | null
  readonly actions: readonly ConfigMigrationAction[]
  readonly isApply: boolean
  readonly backupDir: string
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}): Promise<ConfigMigrateCommandResult> {
  const edits = params.actions.map((action) => action.edit)
  const previewText = applyJsoncEdits(params.rawText, edits)
  const previewValidation = validateConfigDocument(previewText, { filePath: params.configPath })
  if (!previewValidation.ok) {
    params.writeStderr('迁移后的配置预检未通过，已中止操作：')
    params.writeStderr(formatValidationIssues(previewValidation.issues))
    return buildMigrateResult({
      exitCode: ExitCode.FATAL_STARTUP,
      configPath: params.configPath,
      status: ConfigMigrateStatus.ERROR,
      detectedVersion: params.detectedVersion,
      actions: params.actions,
      applied: false,
      backupPath: null,
    })
  }

  if (!params.isApply) {
    params.writeStdout(
      `配置迁移预览（--dry-run，目标 schemaVersion=${String(CURRENT_CONFIG_SCHEMA_VERSION)}）：`,
    )
    for (const action of params.actions) {
      params.writeStdout(`  - ${action.description}`)
    }
    params.writeStdout('未修改文件；如需执行原子迁移，请附加 --apply 参数。')
    return buildMigrateResult({
      exitCode: ExitCode.OK,
      configPath: params.configPath,
      status: ConfigMigrateStatus.NEEDS_MIGRATION,
      detectedVersion: params.detectedVersion,
      actions: params.actions,
      applied: false,
      backupPath: null,
    })
  }

  return persistConfigMigrationEdits({ ...params, edits })
}

async function readParsedRootConfigObject(
  configPath: string,
  writeStderr: (line: string) => void,
): Promise<{
  readonly rawText: string
  readonly rootObject: Readonly<Record<string, unknown>>
} | null> {
  let rawText: string
  try {
    rawText = await fs.readFile(configPath, UTF8_ENCODING)
  } catch (error: unknown) {
    writeStderr(`读取配置文件失败（${configPath}）：${formatCliError(error)}`)
    return null
  }
  const parsed = parseJsoncDocument(rawText, configPath)
  if (parsed.syntaxIssues.length > 0 || !isPlainRecord(parsed.value)) {
    if (parsed.syntaxIssues.length > 0) {
      writeStderr(formatValidationIssues(parsed.syntaxIssues))
    } else {
      writeStderr(`配置文件根节点必须为 JSON 对象：${configPath}`)
    }
    return null
  }
  return { rawText, rootObject: parsed.value }
}

function handleUpToDateMigrationCheck(
  configPath: string,
  rawText: string,
  detectedVersion: number,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): ConfigMigrateCommandResult {
  const validation = validateConfigDocument(rawText, { filePath: configPath })
  if (!validation.ok) {
    writeStderr(formatValidationIssues(validation.issues))
    return buildMigrateResult({
      exitCode: ExitCode.FATAL_STARTUP,
      configPath,
      status: ConfigMigrateStatus.ERROR,
      detectedVersion,
      actions: Object.freeze([]),
      applied: false,
      backupPath: null,
    })
  }
  writeStdout(`当前配置已是最新 schemaVersion=${String(detectedVersion)}，无需迁移：${configPath}`)
  return buildMigrateResult({
    exitCode: ExitCode.OK,
    configPath,
    status: ConfigMigrateStatus.UP_TO_DATE,
    detectedVersion,
    actions: Object.freeze([]),
    applied: false,
    backupPath: null,
  })
}

function buildRejectedVersionResult(
  configPath: string,
  plan:
    | { readonly kind: 'future'; readonly detectedVersion: number }
    | { readonly kind: 'invalid'; readonly rawValue: unknown },
  writeStderr: (line: string) => void,
): ConfigMigrateCommandResult {
  if (plan.kind === 'future') {
    writeStderr(
      `检测到更高配置版本 schemaVersion=${String(plan.detectedVersion)}（当前 CLI 最高支持 v${String(CURRENT_CONFIG_SCHEMA_VERSION)}），请升级 @elysia-ai/cli 后重试。`,
    )
    return buildMigrateResult({
      exitCode: ExitCode.FATAL_STARTUP,
      configPath,
      status: ConfigMigrateStatus.UNSUPPORTED_FUTURE_VERSION,
      detectedVersion: plan.detectedVersion,
      actions: Object.freeze([]),
      applied: false,
      backupPath: null,
    })
  }
  writeStderr(
    `配置字段 schemaVersion 无效（实际值：${JSON.stringify(plan.rawValue)}），仅支持整数版本号 ${String(CURRENT_CONFIG_SCHEMA_VERSION)}。`,
  )
  return buildMigrateResult({
    exitCode: ExitCode.FATAL_STARTUP,
    configPath,
    status: ConfigMigrateStatus.INVALID_VERSION,
    detectedVersion: null,
    actions: Object.freeze([]),
    applied: false,
    backupPath: null,
  })
}

/**
 * Inspect `schemaVersion` in `elysia.config.json`, report up-to-date status for v1,
 * reject unsupported future versions, or preview (`--dry-run`) / atomically apply (`--apply`)
 * comment-preserving migrations (such as backfilling a missing `schemaVersion`).
 *
 * @param options - Config path, `--dry-run` / `--apply` mode, backup dir, and output sinks.
 * @returns Frozen {@link ConfigMigrateCommandResult}.
 */
export async function runConfigMigrateCommand(
  options?: ConfigMigrateCommandOptions,
): Promise<ConfigMigrateCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const backupDir = resolveBackupDir(configPath, options?.backupDir, cwd)
  const isApply = options?.isApply === true
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  const loaded = await readParsedRootConfigObject(configPath, writeStderr)
  if (loaded === null) {
    return buildMigrateResult({
      exitCode: ExitCode.FATAL_STARTUP,
      configPath,
      status: ConfigMigrateStatus.ERROR,
      detectedVersion: null,
      actions: Object.freeze([]),
      applied: false,
      backupPath: null,
    })
  }

  const plan = planSchemaVersionMigration(loaded.rootObject)
  if (plan.kind === 'up-to-date') {
    return handleUpToDateMigrationCheck(
      configPath,
      loaded.rawText,
      plan.detectedVersion,
      writeStdout,
      writeStderr,
    )
  }
  if (plan.kind === 'future' || plan.kind === 'invalid') {
    return buildRejectedVersionResult(configPath, plan, writeStderr)
  }

  return applyOrPreviewConfigMigration({
    configPath,
    rawText: loaded.rawText,
    detectedVersion: plan.detectedVersion,
    actions: plan.actions,
    isApply,
    backupDir,
    writeStdout,
    writeStderr,
  })
}
