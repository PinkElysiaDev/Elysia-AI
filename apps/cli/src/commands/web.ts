import { spawn } from 'node:child_process'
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
const ALLOWED_BROWSER_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const UNSAFE_BROWSER_URL_PATTERN = /[\s"'`;&|<>^%!$\r\n\0]/
const WIN32_PLATFORM = 'win32'
const DARWIN_PLATFORM = 'darwin'
const WIN32_CMD_EXECUTABLE = 'cmd'
const DARWIN_OPEN_EXECUTABLE = 'open'
const LINUX_OPEN_EXECUTABLE = 'xdg-open'
const MIN_OPEN_PORT = 1
const MAX_OPEN_PORT = 65_535
const POSITIVE_INT_PATTERN = /^\d+$/

const WEB_ACTION_OPEN = 'open' as const
const WEB_ACTION_URL = 'url' as const
const WEB_ACTION_AUTH_RESET = 'auth-reset' as const
const WEB_ACTION_TOKEN_CREATE = 'token-create' as const

/** Cross-platform command tuple produced by {@link resolveBrowserOpenCommand}. */
export interface BrowserOpenCommand {
  /** Platform launcher binary (`cmd`, `open`, or `xdg-open`). */
  readonly command: string
  /** Safe argument vector passed directly to `spawn(..., { shell: false })`. */
  readonly args: readonly string[]
}

/** Injectable browser launcher callback used by {@link runWebOpenCommand} and {@link runWebCommand}. */
export type BrowserOpenFn = (url: string, platform: NodeJS.Platform) => Promise<void> | void

/** Options accepted by {@link runWebOpenCommand}. */
export interface WebOpenOptions extends CliOutputOptions {
  /** Explicit path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory used to resolve relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional host override taking precedence over configured `webui.host`. */
  readonly host?: string
  /** Optional port override taking precedence over configured `webui.port`. */
  readonly port?: number
  /** Print the resolved URL without invoking the platform browser opener when `true`. */
  readonly isNoOpen?: boolean
  /** Optional OS platform override for deterministic cross-platform command tests. */
  readonly platform?: NodeJS.Platform
  /** Optional browser opener hook replacing the default OS launcher. */
  readonly openBrowser?: BrowserOpenFn
}

/** Structured outcome returned by {@link runWebOpenCommand}. */
export interface WebOpenResult {
  /** Deterministic CLI exit code (`0` on success, `1` on invalid URL or launcher error). */
  readonly exitCode: ExitCode
  /** Validated control-plane `http(s)://` URL. */
  readonly url: string
  /** `true` when the browser opener was invoked (`false` when `--no-open` was set). */
  readonly opened: boolean
}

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
  /** Optional browser opener hook forwarded to `elysia web open`. */
  readonly openBrowser?: BrowserOpenFn
  /** Optional OS platform override forwarded to `elysia web open`. */
  readonly platform?: NodeJS.Platform
}

interface ParsedUrlSubcommandArgs {
  readonly configPath?: string
  readonly host?: string
  readonly port?: number
}

interface ParsedWebOpenArgs extends ParsedUrlSubcommandArgs {
  readonly isNoOpen: boolean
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

function parseOpenPortFlag(rawValue: string): number {
  if (!POSITIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(
      `无效的 --port 参数："${rawValue}"（须为 ${String(MIN_OPEN_PORT)}-${String(MAX_OPEN_PORT)} 整数）`,
    )
  }
  const parsed = Number(rawValue)
  if (!Number.isInteger(parsed) || parsed < MIN_OPEN_PORT || parsed > MAX_OPEN_PORT) {
    throw new Error(
      `无效的 --port 参数："${rawValue}"（须为 ${String(MIN_OPEN_PORT)}-${String(MAX_OPEN_PORT)} 整数）`,
    )
  }
  return parsed
}

/**
 * Parse CLI arguments accepted by `elysia web open [--no-open] [--config <path>] [--host <h>] [--port <p>]`.
 *
 * @param argv - Raw arguments following `web open`.
 * @returns Parsed flag values for {@link runWebOpenCommand}.
 */
export function parseWebOpenArgs(argv: readonly string[]): ParsedWebOpenArgs {
  let configPath: string | undefined
  let host: string | undefined
  let port: number | undefined
  let isNoOpen = false

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--no-open':
        isNoOpen = true
        break
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--host':
        host = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--port':
        port = parseOpenPortFlag(readNextFlagValue(argv, index, token))
        index += 1
        break
      default:
        throw new Error(`未知 web open 选项："${token}"`)
    }
  }

  return { configPath, host, port, isNoOpen }
}

/**
 * Validate that a candidate WebUI URL is a strict `http://` or `https://` URL free of
 * whitespace, control characters, and shell/cmd metacharacters.
 *
 * @param rawUrl - Candidate URL string to validate before browser launch.
 * @returns The validated URL string unchanged.
 * @throws {Error} When the scheme is not `http:`/`https:` or unsafe characters are present.
 */
export function assertSafeHttpBrowserUrl(rawUrl: string): string {
  if (rawUrl.length === 0 || UNSAFE_BROWSER_URL_PATTERN.test(rawUrl)) {
    throw new Error(`拒绝打开不安全的控制面 URL："${rawUrl}"（包含非法或可注入字符）`)
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`无效的控制面 URL："${rawUrl}"（仅支持合法 http:// 或 https:// 地址）`)
  }
  if (!ALLOWED_BROWSER_PROTOCOLS.has(parsed.protocol) || parsed.hostname.length === 0) {
    throw new Error(`不支持的控制面 URL 协议："${parsed.protocol}"（仅允许 http:// 或 https://）`)
  }
  return rawUrl
}

/**
 * Resolve the platform-native browser launcher executable and argument vector after
 * validating `url` via {@link assertSafeHttpBrowserUrl}.
 *
 * @param url - Validated `http(s)://` URL.
 * @param platform - Target OS platform (defaults to `process.platform`).
 * @returns Immutable {@link BrowserOpenCommand} safe for `spawn(..., { shell: false })`.
 */
export function resolveBrowserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserOpenCommand {
  const safeUrl = assertSafeHttpBrowserUrl(url)
  if (platform === WIN32_PLATFORM) {
    return Object.freeze({
      command: WIN32_CMD_EXECUTABLE,
      args: Object.freeze(['/c', 'start', '', safeUrl]),
    })
  }
  if (platform === DARWIN_PLATFORM) {
    return Object.freeze({
      command: DARWIN_OPEN_EXECUTABLE,
      args: Object.freeze([safeUrl]),
    })
  }
  return Object.freeze({
    command: LINUX_OPEN_EXECUTABLE,
    args: Object.freeze([safeUrl]),
  })
}

/**
 * Open a validated `http(s)://` URL in the user's default system browser without shell interpolation.
 *
 * @param url - Validated control-plane URL.
 * @param platform - Target OS platform (defaults to `process.platform`).
 */
export async function openUrlWithSystemBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const { command, args } = resolveBrowserOpenCommand(url, platform)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      detached: true,
      stdio: 'ignore',
      shell: false,
    })
    child.once('error', (error) => {
      reject(error)
    })
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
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
  const formattedHost =
    resolvedHost.includes(':') && !resolvedHost.startsWith('[') ? `[${resolvedHost}]` : resolvedHost
  const resolvedPort = portOverride ?? port
  const scheme = isTls ? HTTPS_SCHEME : HTTP_SCHEME
  return `${scheme}://${formattedHost}:${String(resolvedPort)}`
}

/**
 * Resolve the configured WebUI control-plane URL, validate it as a safe `http(s)://` URL,
 * optionally launch the platform browser unless `isNoOpen` is set, and print the URL.
 *
 * @param options - Config path, host/port overrides, `--no-open` toggle, and injectable opener.
 * @returns Frozen {@link WebOpenResult} with exit code `0`.
 */
export async function runWebOpenCommand(options?: WebOpenOptions): Promise<WebOpenResult> {
  const cwd = options?.cwd ?? process.cwd()
  const isNoOpen = options?.isNoOpen ?? false
  const platform = options?.platform ?? process.platform
  const openBrowser = options?.openBrowser ?? openUrlWithSystemBrowser
  const { writeStdout } = resolveCliOutputWriters(options)
  const { resolvedConfigPath } = resolveRootDir(cwd, options?.configPath)

  const rawUrl = await resolveConfiguredWebuiUrl(resolvedConfigPath, options?.host, options?.port)
  const safeUrl = assertSafeHttpBrowserUrl(rawUrl)
  if (!isNoOpen) {
    await openBrowser(safeUrl, platform)
  }
  writeStdout(safeUrl)
  return Object.freeze({
    exitCode: ExitCode.OK,
    url: safeUrl,
    opened: !isNoOpen,
  })
}

async function runWebOpenAction(
  argv: readonly string[],
  cwd: string,
  options: WebCommandOptions | undefined,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode> {
  const parsed = parseWebOpenArgs(argv)
  const result = await runWebOpenCommand({
    ...parsed,
    cwd,
    platform: options?.platform,
    openBrowser: options?.openBrowser,
    writeStdout,
    writeStderr,
  })
  return result.exitCode
}

async function dispatchWebSubAction(
  subAction: string | undefined,
  rest: readonly string[],
  cwd: string,
  options: WebCommandOptions | undefined,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode | null> {
  if (subAction === WEB_ACTION_OPEN) {
    return runWebOpenAction(rest, cwd, options, writeStdout, writeStderr)
  }
  if (subAction === WEB_ACTION_URL) {
    return runWebUrlAction(rest, cwd, writeStdout)
  }
  if (subAction === WEB_ACTION_AUTH_RESET) {
    return runWebAuthResetAction(rest, cwd, writeStdout)
  }
  if (subAction === WEB_ACTION_TOKEN_CREATE) {
    return runWebTokenCreateAction(rest, cwd, writeStdout)
  }
  return null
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
 * Execute `elysia web` subcommands (`open`, `url`, `auth-reset`, `token-create`) or boot the
 * WebUI control plane (standalone via `--no-supervisor`, or supervised when configured).
 *
 * @param argv - Raw arguments following `web`.
 * @param options - Working directory, supervisor entrypoint, browser opener, and output hooks.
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
    const subActionExit = await dispatchWebSubAction(
      subAction,
      rest,
      cwd,
      options,
      writeStdout,
      writeStderr,
    )
    if (subActionExit !== null) return subActionExit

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
