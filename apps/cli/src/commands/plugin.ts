/**
 * CLI `elysia plugin` command family (`list`, `search`, `install`, `remove`).
 *
 * Reuses `@elysia-ai/kernel` code-free plugin scanner and `@elysia-ai/webui` direct npm
 * market/installer engine so WebUI and CLI share identical validation, registry racing,
 * protected core guards, and comment-preserving JSONC updates.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isProtectedPluginPackage,
  parseJsoncDocument,
  scanInstalledPlugins,
  writePatchedConfigFile,
} from '@elysia-ai/kernel'
import {
  installPluginPackage,
  type MarketFetchFn,
  type PluginCommandRunner,
  searchNpmPlugins,
  uninstallPluginPackage,
} from '@elysia-ai/webui'
import {
  type CliOutputOptions,
  createCliUsageError,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

const UTF8_ENCODING = 'utf8'
const INITIAL_REVISION = 1
const CLI_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SAFE_ENTRY_ID_PATTERN = /[^a-zA-Z0-9._:-]+/g

/** Options accepted by {@link runPluginListCommand}. */
export interface PluginListCommandOptions extends CliOutputOptions {
  readonly cwd?: string
  readonly configPath?: string
  readonly isJsonOutput?: boolean
}

/** Options accepted by {@link runPluginSearchCommand}. */
export interface PluginSearchCommandOptions extends CliOutputOptions {
  readonly cwd?: string
  readonly query?: string
  readonly size?: number
  readonly registryOverride?: string
  readonly isJsonOutput?: boolean
  readonly fetchFn?: MarketFetchFn
}

/** Options accepted by {@link runPluginInstallCommand}. */
export interface PluginInstallCommandOptions extends CliOutputOptions {
  readonly cwd?: string
  readonly configPath?: string
  readonly packageSpec: string
  readonly shouldAddConfigEntry?: boolean
  readonly shouldEnableEntry?: boolean
  readonly entryId?: string
  readonly registryOverride?: string
  readonly commandRunner?: PluginCommandRunner
}

/** Options accepted by {@link runPluginRemoveCommand}. */
export interface PluginRemoveCommandOptions extends CliOutputOptions {
  readonly cwd?: string
  readonly configPath?: string
  readonly packageName: string
  readonly shouldKeepConfig?: boolean
  readonly commandRunner?: PluginCommandRunner
}

function resolveConfigFilePath(cwd: string, configPath?: string): string {
  return path.resolve(cwd, configPath ?? DEFAULT_CONFIG_FILENAME)
}

async function readConfiguredEntriesSoft(
  configPath: string,
): Promise<readonly { readonly id: string; readonly plugin: string; readonly enabled: boolean }[]> {
  try {
    const raw = await fs.readFile(configPath, UTF8_ENCODING)
    const parsed = parseJsoncDocument(raw, configPath)
    if (parsed.value === null || typeof parsed.value !== 'object') return []
    const entries = (parsed.value as { readonly entries?: unknown }).entries
    if (!Array.isArray(entries)) return []
    return entries.filter(
      (item): item is { readonly id: string; readonly plugin: string; readonly enabled: boolean } =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { readonly id?: unknown }).id === 'string' &&
        typeof (item as { readonly plugin?: unknown }).plugin === 'string',
    )
  } catch {
    return []
  }
}

function deriveCliEntryId(packageName: string, existingIds: ReadonlySet<string>): string {
  const clean = packageName
    .replace(/^@elysia-ai\/plugin-/, '')
    .replace(/^@[^/]+\/elysia-ai-plugin-/, '')
    .replace(/^elysia-ai-plugin-/, '')
    .replace(SAFE_ENTRY_ID_PATTERN, '-')
    .replace(/^-+|-+$/g, '')
  const base = clean.length > 0 ? clean : 'plugin'
  if (!existingIds.has(base)) return base
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${String(i)}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${base}-${String(Date.now())}`
}

/**
 * List all locally installed Elysia plugins and their configured entry status (`elysia plugin list`).
 */
export async function runPluginListCommand(
  options?: PluginListCommandOptions,
): Promise<{ readonly exitCode: ExitCode }> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = resolveConfigFilePath(cwd, options?.configPath)
  const { writeStdout } = resolveCliOutputWriters(options)

  const [installed, entries] = await Promise.all([
    scanInstalledPlugins({ rootDir: cwd, extraSearchDirs: [CLI_PACKAGE_ROOT] }),
    readConfiguredEntriesSoft(configPath),
  ])

  const items = installed.map((record) => {
    const matchedEntries = entries.filter((entry) => entry.plugin === record.packageName)
    return {
      packageName: record.packageName,
      version: record.version,
      category: record.manifest.category,
      displayName: record.manifest.displayName,
      protected: isProtectedPluginPackage(record.packageName, record.manifest),
      entries: matchedEntries.map((entry) => ({ id: entry.id, enabled: entry.enabled })),
    }
  })

  if (options?.isJsonOutput) {
    writeStdout(JSON.stringify({ items }, null, 2))
    return { exitCode: ExitCode.OK }
  }

  if (items.length === 0) {
    writeStdout('当前目录未检测到已安装的 Elysia 插件。')
    return { exitCode: ExitCode.OK }
  }

  writeStdout(`已安装插件（共 ${String(items.length)} 个）：`)
  for (const item of items) {
    const lockTag = item.protected ? ' [核心受保护]' : ''
    const statusTag =
      item.entries.length === 0
        ? '未配置'
        : item.entries
            .map((entry) => `${entry.id}:${entry.enabled ? '已启用' : '已停用'}`)
            .join(', ')
    writeStdout(
      `  - ${item.packageName}@${item.version} (${item.category}) — ${item.displayName}${lockTag} [${statusTag}]`,
    )
  }
  return { exitCode: ExitCode.OK }
}

/**
 * Search npm directly for Elysia plugins (`elysia plugin search [keyword]`).
 */
export async function runPluginSearchCommand(
  options?: PluginSearchCommandOptions,
): Promise<{ readonly exitCode: ExitCode }> {
  const cwd = options?.cwd ?? process.cwd()
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  try {
    const installed = await scanInstalledPlugins({
      rootDir: cwd,
      extraSearchDirs: [CLI_PACKAGE_ROOT],
    })
    const installedVersions = new Map<string, string>(
      installed.map((record) => [record.packageName, record.version]),
    )
    const result = await searchNpmPlugins({
      query: options?.query,
      size: options?.size,
      registryOverride: options?.registryOverride,
      fetchFn: options?.fetchFn,
      installedVersionsByPackage: installedVersions,
    })

    if (options?.isJsonOutput) {
      writeStdout(JSON.stringify(result, null, 2))
      return { exitCode: ExitCode.OK }
    }

    writeStdout(
      `npm 插件市场（源：${result.registry}，共找到 ${String(result.total)} 个匹配插件）：`,
    )
    for (const item of result.items) {
      const badges = [
        item.isOfficial ? '官方' : '社区',
        item.isInstalled ? `已装 v${item.installedVersion ?? item.version}` : '未安装',
      ].join(' | ')
      writeStdout(`  - ${item.packageName}@${item.version} [${badges}]`)
      if (item.description.length > 0) {
        writeStdout(`    ${item.description}`)
      }
    }
    return { exitCode: ExitCode.OK }
  } catch (error: unknown) {
    writeStderr(`搜索 npm 插件失败：${formatCliError(error)}`)
    return { exitCode: ExitCode.FATAL_STARTUP }
  }
}

/**
 * Install an Elysia plugin from npm and optionally append a config entry (`elysia plugin install`).
 */
export async function runPluginInstallCommand(
  options: PluginInstallCommandOptions,
): Promise<{ readonly exitCode: ExitCode }> {
  const cwd = options.cwd ?? process.cwd()
  const configPath = resolveConfigFilePath(cwd, options.configPath)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  try {
    const result = await installPluginPackage(options.packageSpec, {
      rootDir: cwd,
      registryOverride: options.registryOverride,
      commandRunner: options.commandRunner,
      onLog: (event) => {
        if (event.stream === 'stderr') writeStderr(event.line)
        else writeStdout(event.line)
      },
    })

    if (options.shouldAddConfigEntry !== false) {
      const rawText = await fs.readFile(configPath, UTF8_ENCODING).catch(() => null)
      if (rawText !== null) {
        const parsed = parseJsoncDocument(rawText, configPath)
        const rawObj =
          parsed.value !== null && typeof parsed.value === 'object'
            ? (parsed.value as { readonly entries?: unknown })
            : {}
        const existingEntries = Array.isArray(rawObj.entries)
          ? (rawObj.entries as readonly Record<string, unknown>[])
          : []
        const existingIds = new Set(
          existingEntries
            .map((entry) => entry.id)
            .filter((id): id is string => typeof id === 'string'),
        )
        const entryId = options.entryId ?? deriveCliEntryId(result.packageName, existingIds)
        const nextEntries = [
          ...existingEntries,
          {
            id: entryId,
            plugin: result.packageName,
            enabled: options.shouldEnableEntry ?? false,
            config: {},
          },
        ]
        await writePatchedConfigFile({
          configPath,
          baseText: rawText,
          expectedRev: INITIAL_REVISION,
          currentRev: INITIAL_REVISION,
          edits: [{ path: ['entries'], value: nextEntries }],
        })
        writeStdout(
          `已将插件条目 "${entryId}" 写入 ${configPath}（enabled=${String(options.shouldEnableEntry ?? false)}）`,
        )
      }
    }

    return { exitCode: ExitCode.OK }
  } catch (error: unknown) {
    writeStderr(`安装插件失败：${formatCliError(error)}`)
    return { exitCode: ExitCode.FATAL_STARTUP }
  }
}

/**
 * Remove a non-protected Elysia plugin and optionally clean up matching config entries (`elysia plugin remove`).
 */
export async function runPluginRemoveCommand(
  options: PluginRemoveCommandOptions,
): Promise<{ readonly exitCode: ExitCode }> {
  const cwd = options.cwd ?? process.cwd()
  const configPath = resolveConfigFilePath(cwd, options.configPath)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  try {
    await uninstallPluginPackage(options.packageName, {
      rootDir: cwd,
      commandRunner: options.commandRunner,
      onLog: (event) => {
        if (event.stream === 'stderr') writeStderr(event.line)
        else writeStdout(event.line)
      },
    })

    if (!options.shouldKeepConfig) {
      const rawText = await fs.readFile(configPath, UTF8_ENCODING).catch(() => null)
      if (rawText !== null) {
        const parsed = parseJsoncDocument(rawText, configPath)
        const rawObj =
          parsed.value !== null && typeof parsed.value === 'object'
            ? (parsed.value as { readonly entries?: unknown })
            : {}
        const existingEntries = Array.isArray(rawObj.entries)
          ? (rawObj.entries as readonly Record<string, unknown>[])
          : []
        const remaining = existingEntries.filter((entry) => entry.plugin !== options.packageName)
        if (remaining.length !== existingEntries.length) {
          await writePatchedConfigFile({
            configPath,
            baseText: rawText,
            expectedRev: INITIAL_REVISION,
            currentRev: INITIAL_REVISION,
            edits: [{ path: ['entries'], value: remaining }],
          })
          writeStdout(
            `已从 ${configPath} 移除 ${String(existingEntries.length - remaining.length)} 条关联配置条目`,
          )
        }
      }
    }

    return { exitCode: ExitCode.OK }
  } catch (error: unknown) {
    writeStderr(`卸载插件失败：${formatCliError(error)}`)
    return { exitCode: ExitCode.FATAL_STARTUP }
  }
}

/**
 * Route `elysia plugin <list|search|install|remove>` subcommands.
 */
export async function runPluginSubcommand(
  subArgs: readonly string[],
  io: CliOutputOptions & { readonly cwd: string },
): Promise<ExitCode> {
  const [action, ...rest] = subArgs
  if (action === 'list') {
    let configPath: string | undefined
    let isJsonOutput = false
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      if (token === '--config' || token === '-c') {
        configPath = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token === '--json') {
        isJsonOutput = true
      } else {
        throw createCliUsageError(`未知 plugin list 选项："${token ?? ''}"`)
      }
    }
    return (await runPluginListCommand({ ...io, configPath, isJsonOutput })).exitCode
  }

  if (action === 'search') {
    let query: string | undefined
    let isJsonOutput = false
    let registryOverride: string | undefined
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      if (token === undefined) continue
      if (token === '--json') {
        isJsonOutput = true
      } else if (token === '--registry') {
        registryOverride = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token.startsWith('-')) {
        throw createCliUsageError(`未知 plugin search 选项："${token}"`)
      } else {
        query = query === undefined ? token : `${query} ${token}`
      }
    }
    return (await runPluginSearchCommand({ ...io, query, isJsonOutput, registryOverride })).exitCode
  }

  if (action === 'install') {
    let packageSpec: string | undefined
    let configPath: string | undefined
    let shouldAddConfigEntry = true
    let shouldEnableEntry = false
    let entryId: string | undefined
    let registryOverride: string | undefined
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      if (token === undefined) continue
      if (token === '--config' || token === '-c') {
        configPath = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token === '--no-config') {
        shouldAddConfigEntry = false
      } else if (token === '--enable') {
        shouldEnableEntry = true
      } else if (token === '--id') {
        entryId = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token === '--registry') {
        registryOverride = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token.startsWith('-')) {
        throw createCliUsageError(`未知 plugin install 选项："${token}"`)
      } else if (packageSpec === undefined) {
        packageSpec = token
      } else {
        throw createCliUsageError(`多余的位置参数："${token}"`)
      }
    }
    if (packageSpec === undefined) {
      throw createCliUsageError('缺少插件包名：请使用 `elysia plugin install <package>`')
    }
    return (
      await runPluginInstallCommand({
        ...io,
        configPath,
        packageSpec,
        shouldAddConfigEntry,
        shouldEnableEntry,
        entryId,
        registryOverride,
      })
    ).exitCode
  }

  if (action === 'remove' || action === 'uninstall') {
    let packageName: string | undefined
    let configPath: string | undefined
    let shouldKeepConfig = false
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]
      if (token === undefined) continue
      if (token === '--config' || token === '-c') {
        configPath = readNextFlagValue(rest, i, token)
        i += 1
      } else if (token === '--keep-config') {
        shouldKeepConfig = true
      } else if (token.startsWith('-')) {
        throw createCliUsageError(`未知 plugin remove 选项："${token}"`)
      } else if (packageName === undefined) {
        packageName = token
      } else {
        throw createCliUsageError(`多余的位置参数："${token}"`)
      }
    }
    if (packageName === undefined) {
      throw createCliUsageError('缺少插件包名：请使用 `elysia plugin remove <package>`')
    }
    return (await runPluginRemoveCommand({ ...io, configPath, packageName, shouldKeepConfig }))
      .exitCode
  }

  throw createCliUsageError(
    `未知 plugin 子命令："${action ?? ''}"（支持：list | search | install | remove）`,
  )
}
