import fs from 'node:fs/promises'
import path from 'node:path'
import { validateConfigDocument } from '@elysia-ai/kernel'
import { DEFAULT_WEBUI_AUTH_RELATIVE_PATH, WebuiAuthManager, WebuiRole } from '@elysia-ai/webui'
import {
  parseWorkerArgs,
  runWorkerProcess,
  startWorkerBootstrap,
  type WorkerBootstrapOptions,
  type WorkerRuntimeHandle,
} from '../bootstrap.ts'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { ProcessSupervisor, type SupervisorOptions } from '../supervisor.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

const DEFAULT_WEBUI_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_OWNER_USERNAME = 'admin'
const DEFAULT_TOKEN_NAME = 'cli-token'
const UTF8_ENCODING = 'utf8'
const WEB_SUBCOMMAND_NAME = 'web'
const NO_SUPERVISOR_FLAG = '--no-supervisor'
const HTTP_SCHEME = 'http'
const HTTPS_SCHEME = 'https'

const WEB_ACTION_URL = 'url' as const
const WEB_ACTION_AUTH_RESET = 'auth-reset' as const
const WEB_ACTION_TOKEN_CREATE = 'token-create' as const

/** Options accepted by {@link startWebControlPlane}. */
export interface StartWebControlPlaneOptions extends WorkerBootstrapOptions {
  /** Bind host override (defaults to config `webui.host`). */
  readonly host?: string
  /** Bind port override (`0` selects an ephemeral port; defaults to config `webui.port`). */
  readonly port?: number
}

/** Live handle returned by {@link startWebControlPlane}. */
export interface WebControlPlaneHandle {
  /** Underlying worker runtime hosting `ctx.webui`. */
  readonly runtime: WorkerRuntimeHandle
  /** Bound control-plane base URL (for example `http://127.0.0.1:54321`). */
  readonly url: string
  /** Execute the 6-step graceful kernel shutdown sequence. */
  shutdown: WorkerRuntimeHandle['shutdown']
}

/** Options accepted by {@link runWebCommand}. */
export interface WebCommandOptions extends CliOutputOptions {
  /** Working directory used to resolve relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional custom Pino destination stream forwarded to direct workers. */
  readonly logDestination?: WorkerBootstrapOptions['logDestination']
  /** Optional supervisor entrypoint script used when launching supervised `elysia web`. */
  readonly supervisorEntryScript?: string
  /** Optional supervisor timing overrides. */
  readonly supervisorOptions?: Partial<SupervisorOptions>
}

interface ParsedUrlSubcommandArgs {
  readonly configPath?: string
  readonly host?: string
  readonly port?: number
}

interface ParsedAuthResetArgs {
  readonly configPath?: string
  readonly username: string
  readonly password?: string
}

interface ParsedTokenCreateArgs {
  readonly configPath?: string
  readonly name: string
  readonly role: WebuiRole
}

function resolveRootDir(
  cwd: string,
  configPath?: string,
): {
  readonly resolvedConfigPath: string
  readonly rootDir: string
} {
  const resolvedConfigPath = path.resolve(cwd, configPath ?? DEFAULT_CONFIG_FILENAME)
  return { resolvedConfigPath, rootDir: path.dirname(resolvedConfigPath) }
}

function parseUrlActionArgs(argv: readonly string[]): ParsedUrlSubcommandArgs {
  const parsed = parseWorkerArgs(argv)
  return {
    configPath: parsed.configPath,
    host: parsed.webuiHost,
    port: parsed.webuiPort,
  }
}

function parseAuthResetArgs(argv: readonly string[]): ParsedAuthResetArgs {
  let configPath: string | undefined
  let username = DEFAULT_OWNER_USERNAME
  let password: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--username':
        username = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--password':
        password = readNextFlagValue(argv, index, token)
        index += 1
        break
      default:
        throw new Error(`未知 web auth-reset 选项："${token}"`)
    }
  }

  return { configPath, username, password }
}

function parseWebuiRoleFlag(rawRole: string): WebuiRole {
  if (rawRole === WebuiRole.OWNER || rawRole === WebuiRole.OBSERVER) {
    return rawRole
  }
  throw new Error(`无效的 --role 参数："${rawRole}"（仅支持 owner | observer）`)
}

function parseTokenCreateArgs(argv: readonly string[]): ParsedTokenCreateArgs {
  let configPath: string | undefined
  let name = DEFAULT_TOKEN_NAME
  let role: WebuiRole = WebuiRole.OBSERVER

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--name':
        name = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--role':
        role = parseWebuiRoleFlag(readNextFlagValue(argv, index, token))
        index += 1
        break
      default:
        throw new Error(`未知 web token-create 选项："${token}"`)
    }
  }

  return { configPath, name, role }
}

async function resolveConfiguredWebuiUrl(
  configPath: string,
  hostOverride?: string,
  portOverride?: number,
): Promise<string> {
  let host = DEFAULT_WEBUI_HOST
  let port = DEFAULT_WEBUI_PORT
  let isTls = false

  try {
    const rawJsonc = await fs.readFile(configPath, UTF8_ENCODING)
    const outcome = validateConfigDocument(rawJsonc, { filePath: configPath })
    if (outcome.ok) {
      host = outcome.config.webui.host
      port = outcome.config.webui.port
      isTls = outcome.config.webui.tls !== undefined
    }
  } catch {
    // Fall back to canonical WebUI defaults when no config file exists yet.
  }

  const resolvedHost = hostOverride ?? host
  const resolvedPort = portOverride ?? port
  const scheme = isTls ? HTTPS_SCHEME : HTTP_SCHEME
  return `${scheme}://${resolvedHost}:${String(resolvedPort)}`
}

async function runWebUrlAction(
  argv: readonly string[],
  cwd: string,
  writeStdout: (line: string) => void,
): Promise<ExitCode> {
  const parsed = parseUrlActionArgs(argv)
  const { resolvedConfigPath } = resolveRootDir(cwd, parsed.configPath)
  const url = await resolveConfiguredWebuiUrl(resolvedConfigPath, parsed.host, parsed.port)
  writeStdout(url)
  return ExitCode.OK
}

async function runWebAuthResetAction(
  argv: readonly string[],
  cwd: string,
  writeStdout: (line: string) => void,
): Promise<ExitCode> {
  const parsed = parseAuthResetArgs(argv)
  const { rootDir } = resolveRootDir(cwd, parsed.configPath)
  const authFilePath = path.join(rootDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH)
  const authManager = new WebuiAuthManager({ authFilePath })

  if (parsed.password !== undefined) {
    await authManager.loadOrInitialize()
    await authManager.upsertUser(parsed.username, parsed.password, WebuiRole.OWNER)
    writeStdout(`已重置 WebUI 管理员账户 "${parsed.username}" 的凭据（${authFilePath}）`)
    return ExitCode.OK
  }

  await fs.rm(authFilePath, { force: true })
  await authManager.loadOrInitialize()
  const bootstrapToken = authManager.getGeneratedBootstrapToken() ?? ''
  writeStdout(`已重置 WebUI 鉴权文件：${authFilePath}`)
  writeStdout(`一次性初始化令牌：${bootstrapToken}`)
  return ExitCode.OK
}

async function runWebTokenCreateAction(
  argv: readonly string[],
  cwd: string,
  writeStdout: (line: string) => void,
): Promise<ExitCode> {
  const parsed = parseTokenCreateArgs(argv)
  const { rootDir } = resolveRootDir(cwd, parsed.configPath)
  const authFilePath = path.join(rootDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH)
  const authManager = new WebuiAuthManager({ authFilePath })
  await authManager.loadOrInitialize()
  const issued = await authManager.createApiToken(parsed.name, parsed.role)
  writeStdout(
    `已签发 WebUI 令牌（name=${issued.record.name}，role=${issued.record.role}）：${issued.plaintextToken}`,
  )
  return ExitCode.OK
}

/**
 * Start the Elysia-AI WebUI control plane directly in-process with `isWebuiEnabled = true`,
 * supporting ephemeral `--port 0` allocation for tests and embedded tooling.
 *
 * @param options - Configuration path, bind host/port overrides, and worker bootstrap options.
 * @returns Running {@link WebControlPlaneHandle} exposing the bound URL and safe shutdown.
 */
export async function startWebControlPlane(
  options?: StartWebControlPlaneOptions,
): Promise<WebControlPlaneHandle> {
  const runtime = await startWorkerBootstrap({
    ...options,
    isWebuiEnabled: true,
    webuiHost: options?.host ?? options?.webuiHost,
    webuiPort: options?.port ?? options?.webuiPort,
  })
  const boundUrl = runtime.webui?.baseUrl
  if (!boundUrl) {
    await runtime.shutdown()
    throw new Error('WebUI 控制平面未成功绑定监听地址')
  }
  return Object.freeze({
    runtime,
    url: boundUrl,
    shutdown: runtime.shutdown,
  })
}

/**
 * Execute `elysia web` subcommands (`url`, `auth-reset`, `token-create`) or boot the
 * WebUI control plane (standalone via `--no-supervisor`, or supervised when configured).
 *
 * @param argv - Raw arguments following `web`.
 * @param options - Working directory, supervisor entrypoint, and output hooks.
 * @returns Deterministic {@link ExitCode}.
 */
export async function runWebCommand(
  argv: readonly string[],
  options?: WebCommandOptions,
): Promise<ExitCode> {
  const cwd = options?.cwd ?? process.cwd()
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  const [subAction, ...rest] = argv

  try {
    if (subAction === WEB_ACTION_URL) {
      return await runWebUrlAction(rest, cwd, writeStdout)
    }
    if (subAction === WEB_ACTION_AUTH_RESET) {
      return await runWebAuthResetAction(rest, cwd, writeStdout)
    }
    if (subAction === WEB_ACTION_TOKEN_CREATE) {
      return await runWebTokenCreateAction(rest, cwd, writeStdout)
    }

    const parsed = parseWorkerArgs(argv)
    if (!parsed.isSupervisorDisabled && options?.supervisorEntryScript !== undefined) {
      const supervisor = new ProcessSupervisor({
        ...options.supervisorOptions,
        entryScript: options.supervisorEntryScript,
        workerArgs: [WEB_SUBCOMMAND_NAME, NO_SUPERVISOR_FLAG, ...argv],
        cwd,
        writeStdout,
        writeStderr,
      })
      return supervisor.run()
    }

    return await runWorkerProcess(argv, {
      cwd,
      isWebuiEnabled: true,
      logDestination: options?.logDestination,
      writeStdout,
      writeStderr,
    })
  } catch (error: unknown) {
    writeStderr(formatCliError(error))
    return ExitCode.FATAL_STARTUP
  }
}
