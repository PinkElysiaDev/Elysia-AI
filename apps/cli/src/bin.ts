#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDirectModuleExecution, parseWorkerArgs, runWorkerProcess } from './bootstrap.ts'
import { runConfigValidateCommand } from './commands/config-validate.ts'
import { runDevCommand } from './commands/dev.ts'
import { parseDoctorArgs, runDoctorCommand } from './commands/doctor.ts'
import { parseExportSessionArgs, runExportSessionCommand } from './commands/export-session.ts'
import { runInitCommand } from './commands/init.ts'
import { runWebCommand } from './commands/web.ts'
import {
  type CliOutputOptions,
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
                                        启动 WebUI 控制平面（支持 --port 0 及 url / auth-reset / token-create）
  config validate [path]                离线校验 JSONC 语法、Zod Schema 与密钥引用
  doctor [--config <path>] [--json] [--fix-perms]
                                        全链路环境体检（Node 版本、配置/密钥、目录权限、端口与 SQLite 完整性）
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
  /** Optional environment map forwarded to offline config validation and doctor checks. */
  readonly env?: Readonly<Record<string, string | undefined>>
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
      throw new Error(`未知 init 选项："${token}"`)
    }
    if (hasTargetDir) {
      throw new Error(`多余的位置参数："${token}"`)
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
      throw new Error(`未知 config validate 选项："${token}"`)
    }
    if (configPath !== undefined) {
      throw new Error(`多余的位置参数："${token}"`)
    }
    configPath = token
  }

  return { configPath, secretsPath }
}

async function routeConfigSubcommand(
  subArgs: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode> {
  const [action, ...rest] = subArgs
  if (action !== 'validate') {
    writeStderr(`未知 config 子命令："${action ?? ''}"（当前支持：elysia config validate [path]）`)
    return ExitCode.FATAL_STARTUP
  }
  const parsed = parseConfigValidateArgs(rest)
  const result = await runConfigValidateCommand({
    configPath: parsed.configPath,
    secretsPath: parsed.secretsPath,
    cwd,
    env,
    writeStdout,
    writeStderr,
  })
  return result.exitCode
}

async function routeStartCommand(
  args: readonly string[],
  cwd: string,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode> {
  const parsed = parseWorkerArgs(args)
  if (parsed.isSupervisorDisabled) {
    return runWorkerProcess(args, { cwd, writeStdout, writeStderr })
  }
  const supervisor = new ProcessSupervisor({
    entryScript: CURRENT_CLI_ENTRY_SCRIPT,
    workerArgs: [START_SUBCOMMAND_NAME, NO_SUPERVISOR_FLAG, ...args],
    mode: 'production',
    cwd,
    writeStdout,
    writeStderr,
  })
  return supervisor.run()
}

async function dispatchSubcommand(
  command: string,
  rest: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode | null> {
  if (command === 'init') {
    const parsed = parseInitArgs(rest, cwd)
    const result = await runInitCommand({ ...parsed, writeStdout, writeStderr })
    return result.exitCode
  }
  if (command === 'config') {
    return routeConfigSubcommand(rest, cwd, env, writeStdout, writeStderr)
  }
  if (command === 'start') {
    return routeStartCommand(rest, cwd, writeStdout, writeStderr)
  }
  if (command === 'dev') {
    return runDevCommand(rest, {
      cwd,
      supervisorEntryScript: CURRENT_CLI_ENTRY_SCRIPT,
      writeStdout,
      writeStderr,
    })
  }
  if (command === 'web') {
    return runWebCommand(rest, {
      cwd,
      supervisorEntryScript: CURRENT_CLI_ENTRY_SCRIPT,
      writeStdout,
      writeStderr,
    })
  }
  if (command === 'doctor') {
    const parsed = parseDoctorArgs(rest)
    const result = await runDoctorCommand({ ...parsed, cwd, env, writeStdout, writeStderr })
    return result.exitCode
  }
  if (command === 'export-session') {
    const parsed = parseExportSessionArgs(rest)
    const result = await runExportSessionCommand({ ...parsed, cwd, env, writeStdout, writeStderr })
    return result.exitCode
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
 * Dispatch an Elysia-AI CLI invocation (`init`, `start`, `dev`, `web`, `config validate`,
 * `doctor`, `export-session`, `--help`, `--version`).
 *
 * @param argv - Raw argument array excluding `node` and script path.
 * @param options - Optional working directory, environment map, and output writers.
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
    const exitCode = await dispatchSubcommand(
      command,
      rest,
      cwd,
      options?.env,
      writeStdout,
      writeStderr,
    )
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
  runWebCommand,
  type StartWebControlPlaneOptions,
  startWebControlPlane,
  type WebCommandOptions,
  type WebControlPlaneHandle,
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
  void runCli(process.argv.slice(CLI_ARG_OFFSET)).then((exitCode) => {
    process.exitCode = exitCode
  })
}
