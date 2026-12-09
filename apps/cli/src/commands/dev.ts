import fs from 'node:fs'
import path from 'node:path'
import {
  type ConfigEntry,
  type DevHmrDecision,
  DevWatcher,
  type DevWatcherOptions,
} from '@elysia-ai/kernel'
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
import type { SupervisorDevChangeIpcMessage } from '../ipc.ts'
import { ProcessSupervisor, type SupervisorOptions } from '../supervisor.ts'

/** Default workspace-relative path prefixes that trigger immediate exit-51 restarts in dev mode. */
export const DEFAULT_DEV_CORE_RESTART_PREFIXES: readonly string[] = Object.freeze([
  'packages/',
  'apps/cli/',
  'package.json',
  'patches/',
])

/** Default subdirectories watched automatically when present under the deployment root. */
export const DEFAULT_DEV_WATCH_SUBDIRS: readonly string[] = Object.freeze([
  'plugins',
  'skills',
  'packages',
])

const PLUGINS_PREFIX = 'plugins/'
const SLASH_CHAR = '/'
const BACKSLASH_CHAR = '\\'
const DEV_SUBCOMMAND_NAME = 'dev'
const NO_SUPERVISOR_FLAG = '--no-supervisor'
const WATCH_FLAG = '--watch'
const DEV_LOGGER_SCOPE = 'cli:dev'
const DEFAULT_DEV_MODE = 'development' as const

/** Options configuring {@link attachDevWatcherToWorker}. */
export interface DevWatcherAttachmentOptions {
  /** Workspace root directory (defaults to `runtime.kernel.rootDir`). */
  readonly rootDir?: string
  /** Optional explicit watch directories (defaults to existing {@link DEFAULT_DEV_WATCH_SUBDIRS}). */
  readonly watchRoots?: readonly string[]
  /** Optional core path prefixes forcing exit-51 restart. */
  readonly coreRestartPrefixes?: readonly string[]
  /** Optional debounce window override in milliseconds. */
  readonly debounceMs?: number
  /** Optional local reload ceiling override before escalating to exit 51. */
  readonly maxLocalReloads?: number
  /** Optional dispose timeout override in milliseconds. */
  readonly disposeTimeoutMs?: number
  /** Optional `NODE_ENV` override for deterministic testing. */
  readonly nodeEnv?: string
  /** Optional watch factory override for deterministic unit tests. */
  readonly watchFn?: DevWatcherOptions['watchFn']
  /** Optional memory reader override for deterministic unit tests. */
  readonly getMemorySnapshot?: DevWatcherOptions['getMemorySnapshot']
  /** Callback invoked when `DevWatcher` escalates to a controlled exit-51 restart. */
  readonly onRestartRequested?: (decision: DevHmrDecision) => Promise<void> | void
}

/** Live handle returned by {@link attachDevWatcherToWorker}. */
export interface DevWatcherAttachment {
  /** Underlying kernel {@link DevWatcher} instance. */
  readonly watcher: DevWatcher
  /** Directories actively watched by this attachment. */
  readonly watchRoots: readonly string[]
  /** Stop filesystem watchers and release pending debounce timers. */
  stop(): void
}

/** Options accepted by {@link runDevCommand}. */
export interface DevCommandOptions extends CliOutputOptions {
  /** Working directory used to resolve relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Entrypoint script forked by the Supervisor when running supervised `elysia dev`. */
  readonly supervisorEntryScript?: string
  /** Optional custom Supervisor timing overrides. */
  readonly supervisorOptions?: Partial<SupervisorOptions>
  /** Optional overrides forwarded to {@link attachDevWatcherToWorker}. */
  readonly devWatcherOptions?: DevWatcherAttachmentOptions
  /** Optional custom Pino destination stream forwarded to direct dev workers. */
  readonly logDestination?: WorkerBootstrapOptions['logDestination']
}

/** Parsed CLI arguments produced by {@link parseDevCommandArgs}. */
export interface ParsedDevCommandArgs {
  /** Worker flags forwarded to {@link parseWorkerArgs}. */
  readonly workerArgs: readonly string[]
  /** Extra `--watch <dir>` paths explicitly requested by the user. */
  readonly watchDirs: readonly string[]
  /** Whether `--no-supervisor` was supplied. */
  readonly isSupervisorDisabled: boolean
}

function normalizePosixPath(filePath: string): string {
  return filePath.split(BACKSLASH_CHAR).join(SLASH_CHAR)
}

/**
 * Filter candidate watch directories down to existing filesystem directories.
 *
 * @param rootDir - Base deployment or workspace root directory.
 * @param explicitWatchDirs - Optional explicit directory overrides.
 * @returns Deduplicated list of existing absolute directory paths.
 */
export function resolveExistingWatchRoots(
  rootDir: string,
  explicitWatchDirs?: readonly string[],
): readonly string[] {
  const candidates =
    explicitWatchDirs !== undefined && explicitWatchDirs.length > 0
      ? explicitWatchDirs.map((dir) => path.resolve(rootDir, dir))
      : DEFAULT_DEV_WATCH_SUBDIRS.map((subdir) => path.join(rootDir, subdir))

  const existing: string[] = []
  const seen = new Set<string>()
  for (const dirPath of candidates) {
    if (seen.has(dirPath)) continue
    if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
      seen.add(dirPath)
      existing.push(dirPath)
    }
  }
  return Object.freeze(existing)
}

/**
 * Map workspace-relative modified file paths to affected declarative plugin entry IDs.
 *
 * @param entries - Configured plugin entries from `elysia.config.json`.
 * @param changedFiles - Workspace-relative modified file paths.
 * @returns Unique matching `entry.id` values.
 */
export function resolveAffectedEntriesForFiles(
  entries: readonly ConfigEntry[],
  changedFiles: readonly string[],
): readonly string[] {
  const affected = new Set<string>()
  for (const rawFile of changedFiles) {
    const normalized = normalizePosixPath(rawFile)
    if (!normalized.startsWith(PLUGINS_PREFIX)) continue
    const pluginDirName = normalized.slice(PLUGINS_PREFIX.length).split(SLASH_CHAR)[0]
    if (!pluginDirName) continue
    for (const entry of entries) {
      if (
        entry.id === pluginDirName ||
        entry.plugin.includes(pluginDirName) ||
        entry.plugin.endsWith(`/${pluginDirName}`)
      ) {
        affected.add(entry.id)
      }
    }
  }
  return [...affected]
}

/**
 * Parse `elysia dev` command-line arguments, separating `--watch <dir>` from standard worker flags.
 *
 * @param argv - Raw arguments following `dev`.
 * @returns Validated {@link ParsedDevCommandArgs}.
 */
export function parseDevCommandArgs(argv: readonly string[]): ParsedDevCommandArgs {
  const workerArgs: string[] = []
  const watchDirs: string[] = []

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    if (token === WATCH_FLAG) {
      watchDirs.push(readNextFlagValue(argv, index, token))
      index += 1
      continue
    }
    workerArgs.push(token)
  }

  const parsedWorker = parseWorkerArgs(workerArgs)
  return Object.freeze({
    workerArgs: Object.freeze(workerArgs),
    watchDirs: Object.freeze(watchDirs),
    isSupervisorDisabled: parsedWorker.isSupervisorDisabled === true,
  })
}

/**
 * Mount a kernel {@link DevWatcher} onto a running {@link WorkerRuntimeHandle},
 * routing leaf plugin edits through `ctx.loader.reconcile()` and escalating core/budget
 * redlines to controlled exit-51 restarts.
 *
 * @param runtime - Active worker runtime handle.
 * @param options - Watch roots, budgets, and restart escalation callback.
 * @returns Running {@link DevWatcherAttachment} whose `stop()` releases all OS watchers.
 */
export function attachDevWatcherToWorker(
  runtime: WorkerRuntimeHandle,
  options?: DevWatcherAttachmentOptions,
): DevWatcherAttachment {
  const rootDir = path.resolve(options?.rootDir ?? runtime.kernel.rootDir)
  const watchRoots = resolveExistingWatchRoots(rootDir, options?.watchRoots)
  const logger = runtime.kernel.root.logger(DEV_LOGGER_SCOPE)

  const watcher = new DevWatcher({
    enabled: true,
    rootDir,
    watchRoots,
    coreRestartPrefixes: options?.coreRestartPrefixes ?? DEFAULT_DEV_CORE_RESTART_PREFIXES,
    debounceMs: options?.debounceMs,
    maxLocalReloads: options?.maxLocalReloads,
    disposeTimeoutMs: options?.disposeTimeoutMs,
    nodeEnv: options?.nodeEnv,
    watchFn: options?.watchFn,
    getMemorySnapshot: options?.getMemorySnapshot,
    resolveAffectedEntries: (changedFiles) =>
      resolveAffectedEntriesForFiles(runtime.config.getSnapshot().data.entries, changedFiles),
    reloadLeafEntry: async (entryId) => {
      await runtime.loader.reloadEntry(entryId)
    },
    onProcessRestart: async (_exitCode, decision) => {
      logger.info({ reason: decision.reason }, 'DevWatcher escalating change to L2 exit 51 restart')
      await options?.onRestartRequested?.(decision)
    },
    onError: (error) => {
      logger.error({ err: error }, 'DevWatcher batch handling failed')
    },
  })

  watcher.start()
  return Object.freeze({
    watcher,
    watchRoots,
    stop(): void {
      watcher.stop()
    },
  })
}

/**
 * Start an in-process development worker with config watching and {@link DevWatcher} attached.
 *
 * Primarily used for programmatic control and deterministic integration tests.
 *
 * @param options - Worker bootstrap and dev watcher options.
 * @returns Combined runtime handle and live {@link DevWatcherAttachment}.
 */
export async function startDevWorker(
  options?: WorkerBootstrapOptions & {
    readonly devWatcherOptions?: DevWatcherAttachmentOptions
  },
): Promise<{
  readonly runtime: WorkerRuntimeHandle
  readonly devWatcher: DevWatcherAttachment
  shutdown: WorkerRuntimeHandle['shutdown']
}> {
  const runtime = await startWorkerBootstrap({
    ...options,
    shouldWatchConfig: options?.shouldWatchConfig ?? true,
  })
  const devWatcher = attachDevWatcherToWorker(runtime, options?.devWatcherOptions)
  return {
    runtime,
    devWatcher,
    async shutdown(shutdownOptions) {
      devWatcher.stop()
      return runtime.shutdown(shutdownOptions)
    },
  }
}

async function applyDevChangeMessage(
  runtime: WorkerRuntimeHandle,
  watcher: DevWatcher,
  message: SupervisorDevChangeIpcMessage,
  triggerControlledReload: (reason: string) => Promise<void>,
): Promise<void> {
  if (message.suggestedTier === 'L2') {
    await triggerControlledReload(`dev change (${message.changedPaths.join(', ')})`)
    return
  }
  if (message.changedPaths.some((filePath) => filePath.endsWith('.json'))) {
    await runtime.config.reloadFromDisk()
    return
  }
  await watcher.handleChangedFiles(message.changedPaths)
}

function runDirectDevWorker(
  parsed: ParsedDevCommandArgs,
  options: DevCommandOptions | undefined,
  writeStdout: (line: string) => void,
  writeStderr: (line: string) => void,
): Promise<ExitCode> {
  let activeAttachment: DevWatcherAttachment | undefined
  let activeRuntime: WorkerRuntimeHandle | undefined
  let activeReloadTrigger: ((reason: string) => Promise<void>) | undefined

  return runWorkerProcess(parsed.workerArgs, {
    cwd: options?.cwd,
    logDestination: options?.logDestination,
    shouldWatchConfig: true,
    writeStdout,
    writeStderr,
    onRuntimeReady(runtime, triggerControlledReload) {
      activeRuntime = runtime
      activeReloadTrigger = triggerControlledReload
      activeAttachment = attachDevWatcherToWorker(runtime, {
        ...options?.devWatcherOptions,
        watchRoots:
          parsed.watchDirs.length > 0 ? parsed.watchDirs : options?.devWatcherOptions?.watchRoots,
        onRestartRequested: async (decision) => {
          await options?.devWatcherOptions?.onRestartRequested?.(decision)
          await triggerControlledReload(decision.reason)
        },
      })
      return () => {
        activeAttachment?.stop()
      }
    },
    onDevChange(message) {
      if (activeRuntime && activeAttachment && activeReloadTrigger) {
        void applyDevChangeMessage(
          activeRuntime,
          activeAttachment.watcher,
          message,
          activeReloadTrigger,
        )
      }
    },
  })
}

/**
 * Execute `elysia dev`: starts the dual-process Supervisor in development mode by default,
 * or mounts {@link DevWatcher} directly on the Worker when `--no-supervisor` is supplied.
 *
 * @param argv - Raw arguments following `dev`.
 * @param options - Working directory, supervisor entrypoint, and output hooks.
 * @returns Deterministic {@link ExitCode}.
 */
export async function runDevCommand(
  argv: readonly string[],
  options?: DevCommandOptions,
): Promise<ExitCode> {
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)
  let parsed: ParsedDevCommandArgs
  try {
    parsed = parseDevCommandArgs(argv)
  } catch (error: unknown) {
    writeStderr(formatCliError(error))
    return ExitCode.FATAL_STARTUP
  }

  if (!parsed.isSupervisorDisabled && options?.supervisorEntryScript !== undefined) {
    const supervisor = new ProcessSupervisor({
      ...options.supervisorOptions,
      entryScript: options.supervisorEntryScript,
      workerArgs: [DEV_SUBCOMMAND_NAME, NO_SUPERVISOR_FLAG, ...argv],
      mode: DEFAULT_DEV_MODE,
      cwd: options.cwd,
      writeStdout,
      writeStderr,
    })
    return supervisor.run()
  }

  return runDirectDevWorker(parsed, options, writeStdout, writeStderr)
}
