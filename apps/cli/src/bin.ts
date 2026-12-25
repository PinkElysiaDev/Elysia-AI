#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDirectModuleExecution, parseWorkerArgs, runWorkerProcess } from './bootstrap.ts'
import { parseBackupArgs, runBackupCommand } from './commands/backup.ts'
import {
  parseConfigDiffArgs,
  parseConfigMigrateArgs,
  parseConfigRollbackArgs,
  runConfigDiffCommand,
  runConfigMigrateCommand,
  runConfigRollbackCommand,
} from './commands/config-ops.ts'
import { runConfigValidateCommand } from './commands/config-validate.ts'
import { runDevCommand } from './commands/dev.ts'
import { parseDoctorArgs, runDoctorCommand } from './commands/doctor.ts'
import { parseExportSessionArgs, runExportSessionCommand } from './commands/export-session.ts'
import { parseIdentityRebindArgs, runIdentityRebindCommand } from './commands/identity.ts'
import { runInitCommand } from './commands/init.ts'
import { runPluginSubcommand } from './commands/plugin.ts'
import {
  parseSecretMigrateArgs,
  parseSecretSetArgs,
  runSecretMigrateCommand,
  runSecretSetCommand,
} from './commands/secret.ts'
import { type BrowserOpenFn, runWebCommand } from './commands/web.ts'
import {
  type CliOutputOptions,
  createCliUsageError,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from './exit-codes.ts'
import { ProcessSupervisor } from './supervisor.ts'

/** Canonical workspace package identifier for `@elysia-ai/cli`. */
export const CLI_PACKAGE_NAME = '@elysia-ai/cli' as const

/** Current CLI semantic version string reported by `--version`. */
export const CLI_VERSION = '0.1.0' as const

const CLI_ARG_OFFSET = 2
const CURRENT_CLI_ENTRY_SCRIPT = fileURLToPath(import.meta.url)
const START_SUBCOMMAND_NAME = 'start'
const NO_SUPERVISOR_FLAG = '--no-supervisor'
const PROD_WHEN_MODE = 'prod' as const
const PRODUCTION_SUPERVISOR_MODE = 'production' as const
const HELP_TEXT = `Elysia-AI CLI (${CLI_VERSION})

用法:
  elysia <command> [options]

命令:
  init [dir] [--force]                  初始化部署目录、带注释 JSONC 配置与 0600 密钥库
  start [--config <path>] [--safe-mode] [--no-supervisor]
                                        生产模式启动（默认双进程 Supervisor 守护，可加 --no-supervisor 单进程直跑）
  dev [--config <path>] [--watch <dir>] [--no-supervisor]
                                        开发模式启动，挂载 DevWatcher 热开发循环与受控 L2 重启
  web [--config <path>] [--host <host>] [--port <port>] [--safe-mode] [--no-supervisor]
                                        启动 WebUI 控制平面（支持 --port 0）
  web open [--no-open] | url | auth-reset | token-create
                                        打开/查询 WebUI 地址、离线重置管理员鉴权或签发 API 令牌
  config validate [path]                离线校验 JSONC 语法、Zod Schema 与密钥引用
  config diff [--against <file> | --latest-backup]
                                        对比当前配置与目标文件/最新备份，输出脱敏 RFC 6902 差异
  config rollback [--to <file>] [--list] [--yes]
                                        列出或离线预检并原子回滚至 data/backups/config/ 备份
  config migrate [--dry-run | --apply]  检测 schemaVersion 并保注释预览/原子应用配置迁移
  secret set <key> [value] [--from-env <VAR> | --stdin]
                                        校验密钥名并以 0600 权限原子写入 data/secrets.json（不回显明文）
  secret migrate [--dry-run | --apply]  扫描明文密钥迁移至 SecretStore 并保注释替换为 \${secret:<key>}
  backup [--output <dir>] [--include-secrets]
                                        创建时间戳备份（配置 + SQLite VACUUM INTO 快照，默认排除密钥库）
  doctor [--config <path>] [--json] [--fix-perms]
                                        全链路环境体检（Node 版本、配置/密钥、目录权限、端口与 SQLite 完整性）
  plugin <list|search|install|remove>   查看已装插件、直搜 npm 插件市场并安全安装/卸载 Elysia 插件
  identity rebind-failures [--retry] [--id <id>] [--from <uid> --to <uid>] [--json]
                                        查看或幂等重放持久化的身份合并重绑失败记录
  export-session <sessionId> [--out <path>] [--config <path>]
                                        游标流式导出全脱敏 .jsonl 会话档案（stdout 或原子写文件）

全局选项:
  -h, --help                            显示帮助信息
  -v, --version                         显示版本号`

/**
 * Dependency-injection options for {@link runCli} enabling deterministic testing.
 */
export interface RunCliOptions extends CliOutputOptions {
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional environment map forwarded to offline config validation, secret, backup, and doctor checks. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional OS platform override forwarded to platform-aware commands (`web open`, `secret`, `backup`). */
  readonly platform?: NodeJS.Platform
  /** Optional browser opener hook forwarded to `elysia web open`. */
  readonly openBrowser?: BrowserOpenFn
  /** Optional stdin reader hook forwarded to `elysia secret set`. */
  readonly readStdin?: () => Promise<string>
}

interface CliDispatchContext {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly openBrowser?: BrowserOpenFn
  readonly readStdin?: () => Promise<string>
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}

function parseInitArgs(
  args: readonly string[],
  cwd: string,
): { readonly targetDir: string; readonly isForce: boolean } {
  let targetDir = cwd
  let isForce = false
  let hasTargetDir = false

  for (const token of args) {
    if (token === '--force' || token === '-f') {
      isForce = true
      continue
    }
    if (token.startsWith('-')) {
      throw createCliUsageError(`未知 init 选项："${token}"`)
    }
    if (hasTargetDir) {
      throw createCliUsageError(`多余的位置参数："${token}"`)
    }
    targetDir = path.resolve(cwd, token)
    hasTargetDir = true
  }

  return { targetDir, isForce }
}

function parseConfigValidateArgs(args: readonly string[]): {
  readonly configPath?: string
  readonly secretsPath?: string
} {
  let configPath: string | undefined
  let secretsPath: string | undefined

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === undefined) continue
    if (token === '--secrets') {
      secretsPath = readNextFlagValue(args, index, token)
      index += 1
      continue
    }
    if (token.startsWith('-')) {
      throw createCliUsageError(`未知 config validate 选项："${token}"`)
    }
    if (configPath !== undefined) {
      throw createCliUsageError(`多余的位置参数："${token}"`)
    }
    configPath = token
  }

  return { configPath, secretsPath }
}

async function routeConfigSubcommand(
  subArgs: readonly string[],
  ctx: CliDispatchContext,
): Promise<ExitCode> {
  const [action, ...rest] = subArgs
  const ioOptions = { cwd: ctx.cwd, writeStdout: ctx.writeStdout, writeStderr: ctx.writeStderr }
  if (action === 'validate') {
    const parsed = parseConfigValidateArgs(rest)
    const result = await runConfigValidateCommand({ ...parsed, ...ioOptions, env: ctx.env })
    return result.exitCode
  }
  if (action === 'diff') {
    const result = await runConfigDiffCommand({ ...parseConfigDiffArgs(rest), ...ioOptions })
    return result.exitCode
  }
  if (action === 'rollback') {
    const result = await runConfigRollbackCommand({
      ...parseConfigRollbackArgs(rest),
      ...ioOptions,
    })
    return result.exitCode
  }
  if (action === 'migrate') {
    const result = await runConfigMigrateCommand({ ...parseConfigMigrateArgs(rest), ...ioOptions })
    return result.exitCode
  }
  ctx.writeStderr(
    `未知 config 子命令："${action ?? ''}"（支持：validate | diff | rollback | migrate）`,
  )
  return ExitCode.FATAL_STARTUP
}

async function routeSecretSubcommand(
  subArgs: readonly string[],
  ctx: CliDispatchContext,
): Promise<ExitCode> {
  const [action, ...rest] = subArgs
  const sharedOptions = {
    cwd: ctx.cwd,
    env: ctx.env,
    platform: ctx.platform,
    writeStdout: ctx.writeStdout,
    writeStderr: ctx.writeStderr,
  }
  if (action === 'set') {
    const result = await runSecretSetCommand({
      ...parseSecretSetArgs(rest),
      ...sharedOptions,
      readStdin: ctx.readStdin,
    })
    return result.exitCode
  }
  if (action === 'migrate') {
    const result = await runSecretMigrateCommand({
      ...parseSecretMigrateArgs(rest),
      ...sharedOptions,
    })
    return result.exitCode
  }
  ctx.writeStderr(`未知 secret 子命令："${action ?? ''}"（支持：set | migrate）`)
  return ExitCode.FATAL_STARTUP
}

async function routeStartCommand(
  args: readonly string[],
  ctx: CliDispatchContext,
): Promise<ExitCode> {
  const parsed = parseWorkerArgs(args)
  if (parsed.isSupervisorDisabled) {
    return runWorkerProcess(args, {
      cwd: ctx.cwd,
      mode: PROD_WHEN_MODE,
      writeStdout: ctx.writeStdout,
      writeStderr: ctx.writeStderr,
    })
  }
  const supervisor = new ProcessSupervisor({
    entryScript: CURRENT_CLI_ENTRY_SCRIPT,
    workerArgs: [START_SUBCOMMAND_NAME, NO_SUPERVISOR_FLAG, ...args],
    mode: PRODUCTION_SUPERVISOR_MODE,
    cwd: ctx.cwd,
    writeStdout: ctx.writeStdout,
    writeStderr: ctx.writeStderr,
  })
  return supervisor.run()
}

async function dispatchRuntimeCommand(
  command: string,
  rest: readonly string[],
  ctx: CliDispatchContext,
): Promise<ExitCode | null> {
  const ioOptions = { cwd: ctx.cwd, writeStdout: ctx.writeStdout, writeStderr: ctx.writeStderr }
  if (command === 'init') {
    return (await runInitCommand({ ...parseInitArgs(rest, ctx.cwd), ...ioOptions })).exitCode
  }
  if (command === 'start') return routeStartCommand(rest, ctx)
  if (command === 'dev') {
    return runDevCommand(rest, { ...ioOptions, supervisorEntryScript: CURRENT_CLI_ENTRY_SCRIPT })
  }
  if (command === 'web') {
    return runWebCommand(rest, {
      ...ioOptions,
      supervisorEntryScript: CURRENT_CLI_ENTRY_SCRIPT,
      openBrowser: ctx.openBrowser,
      platform: ctx.platform,
    })
  }
  return null
}

async function dispatchSubcommand(
  command: string,
  rest: readonly string[],
  ctx: CliDispatchContext,
): Promise<ExitCode | null> {
  const runtimeExit = await dispatchRuntimeCommand(command, rest, ctx)
  if (runtimeExit !== null) return runtimeExit
  const sharedOptions = {
    cwd: ctx.cwd,
    env: ctx.env,
    writeStdout: ctx.writeStdout,
    writeStderr: ctx.writeStderr,
  }
  if (command === 'config') return routeConfigSubcommand(rest, ctx)
  if (command === 'secret') return routeSecretSubcommand(rest, ctx)
  if (command === 'backup') {
    return (
      await runBackupCommand({ ...parseBackupArgs(rest), ...sharedOptions, platform: ctx.platform })
    ).exitCode
  }
  if (command === 'doctor') {
    return (await runDoctorCommand({ ...parseDoctorArgs(rest), ...sharedOptions })).exitCode
  }
  if (command === 'plugin') {
    return runPluginSubcommand(rest, {
      cwd: ctx.cwd,
      writeStdout: ctx.writeStdout,
      writeStderr: ctx.writeStderr,
    })
  }
  if (command === 'export-session') {
    return (await runExportSessionCommand({ ...parseExportSessionArgs(rest), ...sharedOptions }))
      .exitCode
  }
  if (command === 'identity') {
    const [subcommand, ...subRest] = rest
    if (subcommand === 'rebind-failures') {
      return (
        await runIdentityRebindCommand({ ...parseIdentityRebindArgs(subRest), ...sharedOptions })
      ).exitCode
    }
    throw createCliUsageError(
      `未知 identity 子命令："${subcommand ?? '<empty>'}"，支持：rebind-failures`,
    )
  }
  return null
}

/**
 * Format the top-level CLI usage banner.
 *
 * @returns Multi-line CLI help string.
 */
export function formatCliHelp(): string {
  return HELP_TEXT
}

/**
 * Dispatch an Elysia-AI CLI invocation (`init`, `start`, `dev`, `web`, `config`, `secret`,
 * `backup`, `doctor`, `export-session`, `--help`, `--version`).
 *
 * @param argv - Raw argument array excluding `node` and script path.
 * @param options - Optional working directory, environment map, platform, and output writers.
 * @returns Deterministic {@link ExitCode}.
 */
export async function runCli(argv: readonly string[], options?: RunCliOptions): Promise<ExitCode> {
  const cwd = options?.cwd ?? process.cwd()
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  const [command, ...rest] = argv

  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    writeStdout(HELP_TEXT)
    return ExitCode.OK
  }
  if (command === '--version' || command === '-v') {
    writeStdout(`${CLI_PACKAGE_NAME} ${CLI_VERSION}`)
    return ExitCode.OK
  }

  try {
    const exitCode = await dispatchSubcommand(command, rest, {
      cwd,
      env: options?.env,
      platform: options?.platform,
      openBrowser: options?.openBrowser,
      readStdin: options?.readStdin,
      writeStdout,
      writeStderr,
    })
    if (exitCode !== null) return exitCode
  } catch (error: unknown) {
    writeStderr(formatCliError(error))
    return ExitCode.FATAL_STARTUP
  }

  writeStderr(`未知命令："${command}"（运行 \`elysia --help\` 查看可用命令）`)
  return ExitCode.FATAL_STARTUP
}

export {
  type ParsedWorkerArgs,
  parseWorkerArgs,
  type RunWorkerProcessOptions,
  runWorkerProcess,
  startWorkerBootstrap,
  type WorkerBootstrapOptions,
  type WorkerRuntimeHandle,
} from './bootstrap.ts'
export {
  type BackupCommandOptions,
  type BackupCommandResult,
  parseBackupArgs,
  runBackupCommand,
} from './commands/backup.ts'
export {
  type ConfigBackupEntry,
  type ConfigDiffCommandOptions,
  type ConfigDiffCommandResult,
  type ConfigMigrateCommandOptions,
  type ConfigMigrateCommandResult,
  ConfigMigrateStatus,
  type ConfigMigrationAction,
  type ConfigRollbackCommandOptions,
  type ConfigRollbackCommandResult,
  CURRENT_CONFIG_SCHEMA_VERSION,
  isConfigBackupFilename,
  listConfigBackups,
  parseConfigDiffArgs,
  parseConfigMigrateArgs,
  parseConfigRollbackArgs,
  runConfigDiffCommand,
  runConfigMigrateCommand,
  runConfigRollbackCommand,
} from './commands/config-ops.ts'
export {
  type ConfigValidateOptions,
  type ConfigValidateResult,
  runConfigValidateCommand,
} from './commands/config-validate.ts'
export {
  attachDevWatcherToWorker,
  DEFAULT_DEV_CORE_RESTART_PREFIXES,
  DEFAULT_DEV_WATCH_SUBDIRS,
  type DevCommandOptions,
  type DevWatcherAttachment,
  type DevWatcherAttachmentOptions,
  type ParsedDevCommandArgs,
  parseDevCommandArgs,
  resolveAffectedEntriesForFiles,
  resolveCoreRestartPrefixes,
  resolveExistingWatchRoots,
  runDevCommand,
  startDevWorker,
} from './commands/dev.ts'
export {
  type DoctorCheckItem,
  type DoctorCommandOptions,
  type DoctorCommandResult,
  type DoctorReport,
  DoctorSeverity,
  parseDoctorArgs,
  runDoctorCommand,
} from './commands/doctor.ts'
export {
  DEFAULT_EXPORT_SESSION_BATCH_SIZE,
  type ExportSessionOptions,
  type ExportSessionResult,
  parseExportSessionArgs,
  runExportSessionCommand,
  type SessionExportEventLine,
  type SessionExportLine,
  type SessionExportMetaLine,
} from './commands/export-session.ts'
export {
  type IdentityRebindCommandOptions,
  type IdentityRebindCommandResult,
  parseIdentityRebindArgs,
  runIdentityRebindCommand,
} from './commands/identity.ts'
export {
  type PluginInstallCommandOptions,
  type PluginListCommandOptions,
  type PluginRemoveCommandOptions,
  type PluginSearchCommandOptions,
  runPluginInstallCommand,
  runPluginListCommand,
  runPluginRemoveCommand,
  runPluginSearchCommand,
  runPluginSubcommand,
} from './commands/plugin.ts'
export {
  isValidSecretKey,
  parseSecretMigrateArgs,
  parseSecretSetArgs,
  runSecretMigrateCommand,
  runSecretSetCommand,
  SECRET_KEY_PATTERN,
  type SecretMigrateCommandOptions,
  type SecretMigrateCommandResult,
  type SecretMigrationEntry,
  type SecretSetCommandOptions,
  type SecretSetCommandResult,
} from './commands/secret.ts'
export {
  assertSafeHttpBrowserUrl,
  type BrowserOpenCommand,
  type BrowserOpenFn,
  openUrlWithSystemBrowser,
  parseWebOpenArgs,
  resolveBrowserOpenCommand,
  runWebCommand,
  runWebOpenCommand,
  type StartWebControlPlaneOptions,
  startWebControlPlane,
  type WebCommandOptions,
  type WebControlPlaneHandle,
  type WebOpenOptions,
  type WebOpenResult,
} from './commands/web.ts'
export { ExitCode } from './exit-codes.ts'
export {
  createWorkerPongMessage,
  type DevChangeTier,
  type IpcChildChannel,
  isSupervisorIpcMessage,
  isWorkerIpcMessage,
  type ShutdownSignalName,
  type SupervisorDevChangeIpcMessage,
  type SupervisorIpcMessage,
  SupervisorIpcMessageType,
  type SupervisorPingIpcMessage,
  type SupervisorShutdownIpcMessage,
  sendIpcMessageToChild,
  sendIpcMessageToParent,
  type WorkerFatalSummaryIpcMessage,
  type WorkerIpcMessage,
  WorkerIpcMessageType,
  type WorkerPongIpcMessage,
  type WorkerReadyIpcMessage,
  type WorkerRequestReloadIpcMessage,
} from './ipc.ts'
export {
  type CircuitBreakerSnapshot,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_CRASH_WINDOW_MS,
  DEFAULT_FORCE_KILL_GRACE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_CRASHES_IN_WINDOW,
  DEFAULT_MAX_MISSED_HEARTBEATS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_STABLE_UPTIME_MS,
  type HeartbeatTimeoutSnapshot,
  ProcessSupervisor,
  runSupervisor,
  type SupervisorForkFn,
  type SupervisorMode,
  type SupervisorOptions,
  SupervisorState,
  type WorkerExitSnapshot,
} from './supervisor.ts'

if (isDirectModuleExecution(import.meta.url)) {
  void runCli(process.argv.slice(CLI_ARG_OFFSET))
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch((error: unknown) => {
      process.stderr.write(`CLI 发生未预期错误：${formatCliError(error)}\n`)
      process.exitCode = ExitCode.FATAL_STARTUP
    })
}
