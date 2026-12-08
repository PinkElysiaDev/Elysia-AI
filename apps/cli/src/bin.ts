#!/usr/bin/env node
import path from 'node:path'
import { isDirectModuleExecution, runWorkerProcess } from './bootstrap.ts'
import { runConfigValidateCommand } from './commands/config-validate.ts'
import { runInitCommand } from './commands/init.ts'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from './exit-codes.ts'

/** Canonical workspace package identifier for `@elysia-ai/cli`. */
export const CLI_PACKAGE_NAME = '@elysia-ai/cli' as const

/** Current CLI semantic version string reported by `--version`. */
export const CLI_VERSION = '0.1.0' as const

const CLI_ARG_OFFSET = 2
const HELP_TEXT = `Elysia-AI CLI (${CLI_VERSION})

用法:
  elysia <command> [options]

命令:
  init [dir] [--force]                  初始化部署目录、带注释 JSONC 配置与 0600 密钥库
  start [--config <path>] [--safe-mode] 启动 Elysia-AI Worker（P0 -> P4 与 6 步优雅关机）
  web [--config <path>] [--host <host>] [--port <port>] [--safe-mode]
                                        快捷启动 Worker 并启用常驻 WebUI 控制平面（支持 --host / --port 覆写）
  config validate [path]                离线校验 JSONC 语法、Zod Schema 与密钥引用

全局选项:
  -h, --help                            显示帮助信息
  -v, --version                         显示版本号`

/**
 * Dependency-injection options for {@link runCli} enabling deterministic testing.
 */
export interface RunCliOptions extends CliOutputOptions {
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional environment map forwarded to offline config validation. */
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
    } else if (token.startsWith('-')) {
      throw new Error(`未知 init 选项："${token}"`)
    } else if (!hasTargetDir) {
      targetDir = path.resolve(cwd, token)
      hasTargetDir = true
    } else {
      throw new Error(`多余的位置参数："${token}"`)
    }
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
    } else if (token.startsWith('-')) {
      throw new Error(`未知 config validate 选项："${token}"`)
    } else if (configPath === undefined) {
      configPath = token
    } else {
      throw new Error(`多余的位置参数："${token}"`)
    }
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

/**
 * Format the top-level CLI usage banner.
 *
 * @returns Multi-line CLI help string.
 */
export function formatCliHelp(): string {
  return HELP_TEXT
}

/**
 * Dispatch an Elysia-AI CLI invocation (`init`, `start`, `web`, `config validate`, `--help`, `--version`).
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
    if (command === 'init') {
      const parsed = parseInitArgs(rest, cwd)
      const result = await runInitCommand({
        targetDir: parsed.targetDir,
        isForce: parsed.isForce,
        writeStdout,
        writeStderr,
      })
      return result.exitCode
    }
    if (command === 'config') {
      return await routeConfigSubcommand(rest, cwd, options?.env, writeStdout, writeStderr)
    }
    if (command === 'start') {
      return await runWorkerProcess(rest, { cwd, writeStdout, writeStderr })
    }
    if (command === 'web') {
      return await runWorkerProcess(rest, {
        cwd,
        isWebuiEnabled: true,
        writeStdout,
        writeStderr,
      })
    }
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
export { ExitCode } from './exit-codes.ts'

if (isDirectModuleExecution(import.meta.url)) {
  void runCli(process.argv.slice(CLI_ARG_OFFSET)).then((exitCode) => {
    process.exitCode = exitCode
  })
}
