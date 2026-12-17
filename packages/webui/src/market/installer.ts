/**
 * Safe, serialized npm/pnpm plugin package installer and uninstaller.
 *
 * Enforces strict Elysia plugin naming validation, protected core plugin guards,
 * in-process + file-level mutual exclusion, automatic `package.json` backup/rollback
 * on failure, redacted streaming log lines, and cancellation via `AbortSignal`.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isElysiaPluginPackageName,
  isProtectedPluginPackage,
  readInstalledPluginRecord,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { WebuiErrorCode } from '../contracts/types.ts'
import { createWebuiError, WebuiHttpStatus } from '../webui-errors.ts'
import { resolveFastestRegistry } from './npm-market.ts'

const WINDOWS_PLATFORM = 'win32'
const UTF8_ENCODING = 'utf8'
const LOCK_RELATIVE_PATH = path.join('data', '.plugin-install.lock')
const PACKAGE_JSON_FILENAME = 'package.json'
const INSTALL_TIMEOUT_MS = 5 * 60 * 1_000
const MAX_LINE_CHARS = 2_048

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/
const VERSION_RANGE_PATTERN = /^[a-zA-Z0-9.+~^<>=*-]{1,64}$/
const SHELL_METACHARS_PATTERN = /[;&|`$<>()\\'"\r\n]/

/** Single streaming log event emitted during plugin install/uninstall execution. */
export interface PluginInstallLogEvent {
  readonly jobId: string
  readonly action: 'install' | 'uninstall'
  readonly packageSpec: string
  readonly stream: 'stdout' | 'stderr' | 'system'
  readonly line: string
  readonly timestamp: number
  readonly done?: boolean
  readonly ok?: boolean
}

/** Injectable child-process runner allowing deterministic unit tests without network/pnpm. */
export type PluginCommandRunner = (params: {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly onLine: (stream: 'stdout' | 'stderr', line: string) => void
}) => Promise<{ readonly exitCode: number }>

/** Parsed package name and optional version specifier from a validated package spec. */
export interface ParsedPluginPackageSpec {
  readonly packageName: string
  readonly versionSpec?: string
  readonly normalizedSpec: string
}

/** Options accepted by {@link installPluginPackage} and {@link uninstallPluginPackage}. */
export interface PluginPackageOperationOptions {
  readonly rootDir: string
  readonly registryOverride?: string
  readonly signal?: AbortSignal
  readonly redactor?: SecretRedactor
  readonly onLog?: (event: PluginInstallLogEvent) => void
  readonly commandRunner?: PluginCommandRunner
}

/** Outcome returned by {@link installPluginPackage}. */
export interface InstallPluginPackageResult {
  readonly jobId: string
  readonly packageName: string
  readonly installedVersion?: string
  readonly registry: string
  readonly durationMs: number
}

/** Outcome returned by {@link uninstallPluginPackage}. */
export interface UninstallPluginPackageResult {
  readonly jobId: string
  readonly packageName: string
  readonly durationMs: number
}

/**
 * Validate and split an npm plugin package specifier (`@elysia-ai/plugin-foo@1.0.0`
 * or `elysia-ai-plugin-bar@latest`), rejecting shell metacharacters, arbitrary URLs,
 * and non-Elysia package names.
 *
 * @param rawSpec - Raw package specifier string.
 * @returns Validated {@link ParsedPluginPackageSpec}.
 */
export function parseAndValidatePluginPackageSpec(rawSpec: string): ParsedPluginPackageSpec {
  const trimmed = rawSpec.trim()
  if (trimmed.length === 0 || SHELL_METACHARS_PATTERN.test(trimmed)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `非法插件包名或包含不允许的字符："${rawSpec}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  let packageName = trimmed
  let versionSpec: string | undefined
  const versionSeparatorIndex = trimmed.startsWith('@')
    ? trimmed.indexOf('@', 1)
    : trimmed.indexOf('@')
  if (versionSeparatorIndex > 0) {
    packageName = trimmed.slice(0, versionSeparatorIndex)
    versionSpec = trimmed.slice(versionSeparatorIndex + 1)
    if (!VERSION_RANGE_PATTERN.test(versionSpec)) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `非法插件版本号或标签："${versionSpec}"`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
      })
    }
  }

  if (!PACKAGE_NAME_PATTERN.test(packageName) || !isElysiaPluginPackageName(packageName)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `仅允许安装符合命名规范的 Elysia 插件（@elysia-ai/plugin-* 或 elysia-ai-plugin-*），收到："${packageName}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  return Object.freeze({
    packageName,
    ...(versionSpec !== undefined ? { versionSpec } : {}),
    normalizedSpec: versionSpec !== undefined ? `${packageName}@${versionSpec}` : packageName,
  })
}

function defaultSpawnCommandRunner(params: {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly onLine: (stream: 'stdout' | 'stderr', line: string) => void
}): Promise<{ readonly exitCode: number }> {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === WINDOWS_PLATFORM
    const spawnBin = isWindows ? 'cmd.exe' : params.command
    const spawnArgs = isWindows
      ? ['/d', '/s', '/c', params.command, ...params.args]
      : [...params.args]

    const child = spawn(spawnBin, spawnArgs, {
      cwd: params.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const forwardStream = (
      streamName: 'stdout' | 'stderr',
      readable: NodeJS.ReadableStream | null,
    ): void => {
      if (readable === null) return
      let buffer = ''
      readable.setEncoding(UTF8_ENCODING)
      readable.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.length > 0) params.onLine(streamName, line.slice(0, MAX_LINE_CHARS))
        }
      })
      readable.on('end', () => {
        if (buffer.length > 0) params.onLine(streamName, buffer.slice(0, MAX_LINE_CHARS))
      })
    }

    forwardStream('stdout', child.stdout)
    forwardStream('stderr', child.stderr)

    const onAbort = (): void => {
      child.kill('SIGTERM')
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    child.once('error', (error: Error) => {
      params.signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', (code: number | null) => {
      params.signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode: code ?? 1 })
    })
  })
}

let activeInstallChain: Promise<void> = Promise.resolve()

async function runSerializedWithLock<TResult>(
  rootDir: string,
  task: () => Promise<TResult>,
): Promise<TResult> {
  const previous = activeInstallChain
  let releaseNext: () => void = () => undefined
  activeInstallChain = new Promise<void>((resolve) => {
    releaseNext = resolve
  })

  await previous
  const lockPath = path.join(rootDir, LOCK_RELATIVE_PATH)
  await mkdir(path.dirname(lockPath), { recursive: true })
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    UTF8_ENCODING,
  )
  try {
    return await task()
  } finally {
    await unlink(lockPath).catch(() => undefined)
    releaseNext()
  }
}

async function ensureHostPackageJson(rootDir: string): Promise<string | null> {
  const pkgJsonPath = path.join(rootDir, PACKAGE_JSON_FILENAME)
  try {
    return await readFile(pkgJsonPath, UTF8_ENCODING)
  } catch {
    const scaffold = `${JSON.stringify(
      {
        name: 'elysia-deployment',
        private: true,
        type: 'module',
        dependencies: {},
      },
      null,
      2,
    )}\n`
    await writeFile(pkgJsonPath, scaffold, UTF8_ENCODING)
    return null
  }
}

async function restoreHostPackageJson(
  rootDir: string,
  previousContent: string | null,
): Promise<void> {
  const pkgJsonPath = path.join(rootDir, PACKAGE_JSON_FILENAME)
  if (previousContent !== null) {
    await writeFile(pkgJsonPath, previousContent, UTF8_ENCODING).catch(() => undefined)
  }
}

function emitSanitizedLog(
  options: PluginPackageOperationOptions,
  event: Omit<PluginInstallLogEvent, 'timestamp'>,
): void {
  const safeLine =
    options.redactor !== undefined ? options.redactor.redactString(event.line) : event.line
  options.onLog?.(Object.freeze({ ...event, line: safeLine, timestamp: Date.now() }))
}

/**
 * Install an npm Elysia plugin package into `rootDir` using `pnpm add` against the
 * fastest reachable registry, streaming live logs and rolling back `package.json` on failure.
 *
 * @param packageSpec - Validated Elysia plugin package name (with optional `@version`).
 * @param options - Deployment root, registry override, cancellation signal, and log sink.
 * @returns Job ID, resolved package name, installed version, registry, and duration.
 */
export async function installPluginPackage(
  packageSpec: string,
  options: PluginPackageOperationOptions,
): Promise<InstallPluginPackageResult> {
  const parsed = parseAndValidatePluginPackageSpec(packageSpec)
  const jobId = randomUUID()
  const startedAt = Date.now()
  const rootDir = path.resolve(options.rootDir)

  return runSerializedWithLock(rootDir, async () => {
    const registry = await resolveFastestRegistry({
      registryOverride: options.registryOverride,
      signal: options.signal,
    })
    const previousPkgJson = await ensureHostPackageJson(rootDir)
    emitSanitizedLog(options, {
      jobId,
      action: 'install',
      packageSpec: parsed.normalizedSpec,
      stream: 'system',
      line: `正在从 ${registry} 安装插件 ${parsed.normalizedSpec} ...`,
    })

    const runner = options.commandRunner ?? defaultSpawnCommandRunner
    const combinedSignal =
      options.signal !== undefined
        ? AbortSignal.any([options.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)])
        : AbortSignal.timeout(INSTALL_TIMEOUT_MS)

    let exitCode = 1
    try {
      const outcome = await runner({
        command: 'pnpm',
        args: ['add', parsed.normalizedSpec, '--registry', registry],
        cwd: rootDir,
        signal: combinedSignal,
        onLine: (stream, line) => {
          emitSanitizedLog(options, {
            jobId,
            action: 'install',
            packageSpec: parsed.normalizedSpec,
            stream,
            line,
          })
        },
      })
      exitCode = outcome.exitCode
    } catch (error: unknown) {
      await restoreHostPackageJson(rootDir, previousPkgJson)
      const message = error instanceof Error ? error.message : String(error)
      emitSanitizedLog(options, {
        jobId,
        action: 'install',
        packageSpec: parsed.normalizedSpec,
        stream: 'system',
        line: `安装异常，已回滚 package.json：${message}`,
        done: true,
        ok: false,
      })
      throw createWebuiError({
        code: WebuiErrorCode.INTERNAL_ERROR,
        message: `安装插件 "${parsed.normalizedSpec}" 失败：${message}`,
        httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
      })
    }

    if (exitCode !== 0) {
      await restoreHostPackageJson(rootDir, previousPkgJson)
      emitSanitizedLog(options, {
        jobId,
        action: 'install',
        packageSpec: parsed.normalizedSpec,
        stream: 'system',
        line: `pnpm add 退出码 ${String(exitCode)}，已自动回滚 package.json`,
        done: true,
        ok: false,
      })
      throw createWebuiError({
        code: WebuiErrorCode.INTERNAL_ERROR,
        message: `安装插件 "${parsed.normalizedSpec}" 失败（pnpm exit ${String(exitCode)}），已回滚 package.json`,
        httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
      })
    }

    const installed = await readInstalledPluginRecord(parsed.packageName, { rootDir })
    emitSanitizedLog(options, {
      jobId,
      action: 'install',
      packageSpec: parsed.normalizedSpec,
      stream: 'system',
      line: `安装完成：${parsed.packageName}@${installed?.version ?? 'latest'}`,
      done: true,
      ok: true,
    })

    return Object.freeze({
      jobId,
      packageName: parsed.packageName,
      ...(installed?.version !== undefined ? { installedVersion: installed.version } : {}),
      registry,
      durationMs: Date.now() - startedAt,
    })
  })
}

/**
 * Uninstall a non-protected Elysia plugin package from `rootDir` using `pnpm remove`,
 * streaming live logs and rolling back `package.json` on failure.
 *
 * @param packageName - Validated Elysia plugin package name.
 * @param options - Deployment root, cancellation signal, and log sink.
 * @returns Job ID, package name, and elapsed duration.
 */
export async function uninstallPluginPackage(
  packageName: string,
  options: PluginPackageOperationOptions,
): Promise<UninstallPluginPackageResult> {
  const parsed = parseAndValidatePluginPackageSpec(packageName)
  if (isProtectedPluginPackage(parsed.packageName)) {
    throw createWebuiError({
      code: WebuiErrorCode.FORBIDDEN,
      message: `核心系统插件 "${parsed.packageName}" 受保护，禁止卸载`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
    })
  }

  const jobId = randomUUID()
  const startedAt = Date.now()
  const rootDir = path.resolve(options.rootDir)

  return runSerializedWithLock(rootDir, async () => {
    const previousPkgJson = await ensureHostPackageJson(rootDir)
    emitSanitizedLog(options, {
      jobId,
      action: 'uninstall',
      packageSpec: parsed.packageName,
      stream: 'system',
      line: `正在卸载插件 ${parsed.packageName} ...`,
    })

    const runner = options.commandRunner ?? defaultSpawnCommandRunner
    const combinedSignal =
      options.signal !== undefined
        ? AbortSignal.any([options.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)])
        : AbortSignal.timeout(INSTALL_TIMEOUT_MS)

    const outcome = await runner({
      command: 'pnpm',
      args: ['remove', parsed.packageName],
      cwd: rootDir,
      signal: combinedSignal,
      onLine: (stream, line) => {
        emitSanitizedLog(options, {
          jobId,
          action: 'uninstall',
          packageSpec: parsed.packageName,
          stream,
          line,
        })
      },
    }).catch(async (error: unknown) => {
      await restoreHostPackageJson(rootDir, previousPkgJson)
      throw error
    })

    if (outcome.exitCode !== 0) {
      await restoreHostPackageJson(rootDir, previousPkgJson)
      emitSanitizedLog(options, {
        jobId,
        action: 'uninstall',
        packageSpec: parsed.packageName,
        stream: 'system',
        line: `pnpm remove 退出码 ${String(outcome.exitCode)}，已回滚 package.json`,
        done: true,
        ok: false,
      })
      throw createWebuiError({
        code: WebuiErrorCode.INTERNAL_ERROR,
        message: `卸载插件 "${parsed.packageName}" 失败（pnpm exit ${String(outcome.exitCode)}）`,
        httpStatus: WebuiHttpStatus.INTERNAL_ERROR,
      })
    }

    emitSanitizedLog(options, {
      jobId,
      action: 'uninstall',
      packageSpec: parsed.packageName,
      stream: 'system',
      line: `已卸载插件 ${parsed.packageName}`,
      done: true,
      ok: true,
    })

    return Object.freeze({
      jobId,
      packageName: parsed.packageName,
      durationMs: Date.now() - startedAt,
    })
  })
}
