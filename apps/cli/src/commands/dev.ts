import fs from 'node:fs'
import path from 'node:path'
import {
  type ConfigEntry,
  type DevHmrDecision,
  DevWatcher,
  type DevWatcherOptions,
  isPathInsideRoot,
  isPlainRecord,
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
  'src',
])

const WORKSPACE_MANIFEST_FILENAME = 'pnpm-workspace.yaml'
const OPTIONAL_DYNAMIC_RESTART_DIRS: readonly string[] = Object.freeze(['native'])

const PLUGINS_DIR_NAME = 'plugins'
const PLUGINS_PREFIX = 'plugins/'
const NODE_MODULES_DIR_NAME = 'node_modules'
const PACKAGE_MANIFEST_FILENAME = 'package.json'
const SERVICE_PLUGIN_KIND = 'service'
const LEADING_DOT_SLASH = './'
const CURRENT_DIR_SEGMENT = '.'
const PARENT_DIR_SEGMENT = '..'
const SCOPED_PACKAGE_PREFIX = '@'
const SCHEME_SEPARATOR = ':'
const SLASH_CHAR = '/'
const BACKSLASH_CHAR = '\\'
const UTF8_ENCODING = 'utf8'
const SCOPED_PACKAGE_SEGMENT_COUNT = 2
const DEV_SUBCOMMAND_NAME = 'dev'
const NO_SUPERVISOR_FLAG = '--no-supervisor'
const WATCH_FLAG = '--watch'
const DEV_LOGGER_SCOPE = 'cli:dev'
const DEFAULT_DEV_MODE = 'development' as const
const DEV_WHEN_MODE = 'dev' as const
const L2_DEV_CHANGE_TIER = 'L2' as const
const JSON_FILE_EXTENSION = '.json'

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
  /** Whether human-readable pretty terminal logs are enabled (defaults to `true` in dev mode). */
  readonly prettyLogs?: boolean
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

interface LocalEntryLocation {
  readonly entryId: string
  readonly entryFileRel: string | null
  readonly entryDirRel: string
}

function normalizePosixPath(filePath: string): string {
  return filePath.split(BACKSLASH_CHAR).join(SLASH_CHAR)
}

function stripLeadingDotSlash(posixPath: string): string {
  return posixPath.startsWith(LEADING_DOT_SLASH)
    ? posixPath.slice(LEADING_DOT_SLASH.length)
    : posixPath
}

function normalizeRelativeFilePath(filePath: string): string {
  return path.posix.normalize(stripLeadingDotSlash(normalizePosixPath(filePath)))
}

function isExistingDirectory(targetPath: string): boolean {
  return fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
}

function resolveLocalEntryLocation(entry: ConfigEntry): LocalEntryLocation | null {
  const posixPlugin = normalizePosixPath(entry.plugin)
  if (!posixPlugin.startsWith(LEADING_DOT_SLASH)) return null
  const normalizedTarget = path.posix.normalize(stripLeadingDotSlash(posixPlugin))
  if (
    normalizedTarget === CURRENT_DIR_SEGMENT ||
    normalizedTarget === PARENT_DIR_SEGMENT ||
    normalizedTarget.startsWith(`${PARENT_DIR_SEGMENT}${SLASH_CHAR}`) ||
    path.posix.isAbsolute(normalizedTarget)
  ) {
    return null
  }
  const hasFileExtension = path.posix.extname(normalizedTarget).length > 0
  if (!hasFileExtension) {
    return {
      entryId: entry.id,
      entryFileRel: null,
      entryDirRel: normalizedTarget,
    }
  }
  return {
    entryId: entry.id,
    entryFileRel: normalizedTarget,
    entryDirRel: path.posix.dirname(normalizedTarget),
  }
}

function matchesLocalEntryLocation(normalizedFile: string, location: LocalEntryLocation): boolean {
  if (location.entryFileRel !== null && normalizedFile === location.entryFileRel) {
    return true
  }
  if (location.entryDirRel === CURRENT_DIR_SEGMENT) {
    return false
  }
  return (
    normalizedFile === location.entryDirRel ||
    normalizedFile.startsWith(`${location.entryDirRel}${SLASH_CHAR}`)
  )
}

function isSafePathSegment(segment: string | undefined): segment is string {
  return (
    segment !== undefined &&
    segment.length > 0 &&
    segment !== CURRENT_DIR_SEGMENT &&
    segment !== PARENT_DIR_SEGMENT &&
    !segment.includes(SLASH_CHAR) &&
    !segment.includes(BACKSLASH_CHAR)
  )
}

function isEntryMatchingPluginDir(entry: ConfigEntry, pluginDirName: string): boolean {
  if (
    entry.id === pluginDirName ||
    entry.plugin === pluginDirName ||
    entry.plugin.endsWith(`${SLASH_CHAR}${pluginDirName}`)
  ) {
    return true
  }
  const normalizedPlugin = stripLeadingDotSlash(normalizePosixPath(entry.plugin))
  return normalizedPlugin.startsWith(`${PLUGINS_PREFIX}${pluginDirName}${SLASH_CHAR}`)
}

function addSafeManifestCandidate(
  candidates: string[],
  seen: Set<string>,
  resolvedRoot: string,
  manifestPath: string,
): void {
  const resolved = path.resolve(manifestPath)
  const rootManifest = path.join(resolvedRoot, PACKAGE_MANIFEST_FILENAME)
  if (
    resolved === rootManifest ||
    seen.has(resolved) ||
    !isPathInsideRoot(resolved, resolvedRoot)
  ) {
    return
  }
  seen.add(resolved)
  candidates.push(resolved)
}

function parseBarePackageCoordinates(
  specifier: string,
): { readonly packageName: string; readonly dirName: string } | null {
  if (
    specifier.startsWith(CURRENT_DIR_SEGMENT) ||
    specifier.startsWith(SLASH_CHAR) ||
    specifier.includes(SCHEME_SEPARATOR)
  ) {
    return null
  }
  const segments = specifier.split(SLASH_CHAR)
  if (specifier.startsWith(SCOPED_PACKAGE_PREFIX)) {
    const scope = segments[0]
    const pkgDir = segments[1]
    if (
      segments.length < SCOPED_PACKAGE_SEGMENT_COUNT ||
      !isSafePathSegment(scope) ||
      !isSafePathSegment(pkgDir)
    ) {
      return null
    }
    return { packageName: `${scope}${SLASH_CHAR}${pkgDir}`, dirName: pkgDir }
  }
  const pkgName = segments[0]
  return isSafePathSegment(pkgName) ? { packageName: pkgName, dirName: pkgName } : null
}

function appendLocalManifestCandidates(
  candidates: string[],
  seen: Set<string>,
  resolvedRoot: string,
  entryPlugin: string,
): void {
  const normalizedPlugin = stripLeadingDotSlash(normalizePosixPath(entryPlugin))
  if (normalizedPlugin.startsWith(PLUGINS_PREFIX)) {
    const localDirName = normalizedPlugin.slice(PLUGINS_PREFIX.length).split(SLASH_CHAR)[0]
    if (isSafePathSegment(localDirName)) {
      addSafeManifestCandidate(
        candidates,
        seen,
        resolvedRoot,
        path.join(resolvedRoot, PLUGINS_DIR_NAME, localDirName, PACKAGE_MANIFEST_FILENAME),
      )
    }
    return
  }
  if (entryPlugin.startsWith(LEADING_DOT_SLASH)) {
    const pluginDir = path.dirname(path.resolve(resolvedRoot, normalizedPlugin))
    addSafeManifestCandidate(
      candidates,
      seen,
      resolvedRoot,
      path.join(pluginDir, PACKAGE_MANIFEST_FILENAME),
    )
  }
}

function appendBarePackageManifestCandidates(
  candidates: string[],
  seen: Set<string>,
  resolvedRoot: string,
  entryPlugin: string,
): void {
  const barePackage = parseBarePackageCoordinates(entryPlugin)
  if (barePackage === null) return
  addSafeManifestCandidate(
    candidates,
    seen,
    resolvedRoot,
    path.join(resolvedRoot, PLUGINS_DIR_NAME, barePackage.dirName, PACKAGE_MANIFEST_FILENAME),
  )
  addSafeManifestCandidate(
    candidates,
    seen,
    resolvedRoot,
    path.join(
      resolvedRoot,
      NODE_MODULES_DIR_NAME,
      barePackage.packageName,
      PACKAGE_MANIFEST_FILENAME,
    ),
  )
}

function resolvePluginManifestCandidates(rootDir: string, entry: ConfigEntry): readonly string[] {
  const resolvedRoot = path.resolve(rootDir)
  const candidates: string[] = []
  const seen = new Set<string>()

  appendLocalManifestCandidates(candidates, seen, resolvedRoot, entry.plugin)
  appendBarePackageManifestCandidates(candidates, seen, resolvedRoot, entry.plugin)
  if (isSafePathSegment(entry.id)) {
    addSafeManifestCandidate(
      candidates,
      seen,
      resolvedRoot,
      path.join(resolvedRoot, PLUGINS_DIR_NAME, entry.id, PACKAGE_MANIFEST_FILENAME),
    )
  }

  return candidates
}

function isServiceProviderManifest(manifest: unknown): boolean {
  if (!isPlainRecord(manifest)) return false
  const elysiaMeta = manifest.elysia
  if (!isPlainRecord(elysiaMeta)) return false
  if (elysiaMeta.kind === SERVICE_PLUGIN_KIND) return true
  const services = elysiaMeta.services
  if (!isPlainRecord(services) || !Array.isArray(services.provide)) return false
  return services.provide.some(
    (serviceName) => typeof serviceName === 'string' && serviceName.trim().length > 0,
  )
}

/**
 * Resolve workspace-relative path prefixes under `rootDir` that require an L2 exit-51 restart
 * when edited, combining core defaults with dynamically detected workspace manifests and
 * optional directories (`pnpm-workspace.yaml`, `native/`).
 *
 * @param rootDir - Base deployment or workspace root directory.
 * @param explicitPrefixes - Optional caller override taking precedence over auto-detection.
 * @returns Frozen list of normalized workspace-relative restart prefixes.
 */
export function resolveCoreRestartPrefixes(
  rootDir: string,
  explicitPrefixes?: readonly string[],
): readonly string[] {
  if (explicitPrefixes !== undefined) {
    return Object.freeze([...explicitPrefixes])
  }
  const resolvedRoot = path.resolve(rootDir)
  const detected: string[] = [...DEFAULT_DEV_CORE_RESTART_PREFIXES]
  if (fs.existsSync(path.join(resolvedRoot, WORKSPACE_MANIFEST_FILENAME))) {
    detected.push(WORKSPACE_MANIFEST_FILENAME)
  }
  for (const dirRel of OPTIONAL_DYNAMIC_RESTART_DIRS) {
    const absDir = path.join(resolvedRoot, dirRel)
    if (isExistingDirectory(absDir)) {
      detected.push(`${dirRel}${SLASH_CHAR}`)
    }
  }
  return Object.freeze(detected)
}

function collectLocalEntryWatchDirs(
  resolvedRoot: string,
  entries: readonly ConfigEntry[] | undefined,
): readonly string[] {
  if (entries === undefined || entries.length === 0) return []
  const localDirs: string[] = []
  for (const entry of entries) {
    const location = resolveLocalEntryLocation(entry)
    if (location === null) continue
    const targetRel = location.entryFileRel ?? location.entryDirRel
    const resolvedTarget = path.resolve(resolvedRoot, targetRel)
    if (!isPathInsideRoot(resolvedTarget, resolvedRoot)) continue
    const watchDir = isExistingDirectory(resolvedTarget)
      ? resolvedTarget
      : path.dirname(resolvedTarget)
    if (watchDir !== resolvedRoot && isPathInsideRoot(watchDir, resolvedRoot)) {
      localDirs.push(watchDir)
    }
  }
  return localDirs
}

/**
 * Filter candidate watch directories down to existing filesystem directories, including
 * workspace-detected default directories and any local relative plugin paths declared in entries.
 *
 * @param rootDir - Base deployment or workspace root directory.
 * @param explicitWatchDirs - Optional explicit directory overrides.
 * @param entries - Optional configured plugin entries used to discover local relative plugin roots.
 * @returns Deduplicated list of existing absolute directory paths.
 */
export function resolveExistingWatchRoots(
  rootDir: string,
  explicitWatchDirs?: readonly string[],
  entries?: readonly ConfigEntry[],
): readonly string[] {
  const resolvedRoot = path.resolve(rootDir)
  const candidates =
    explicitWatchDirs !== undefined && explicitWatchDirs.length > 0
      ? explicitWatchDirs.map((dir) => path.resolve(resolvedRoot, dir))
      : [
          ...DEFAULT_DEV_WATCH_SUBDIRS.map((subdir) => path.join(resolvedRoot, subdir)),
          ...collectLocalEntryWatchDirs(resolvedRoot, entries),
        ]

  const existing: string[] = []
  const seen = new Set<string>()
  for (const dirPath of candidates) {
    if (seen.has(dirPath)) continue
    if (isExistingDirectory(dirPath)) {
      seen.add(dirPath)
      existing.push(dirPath)
    }
  }
  return Object.freeze(existing)
}

/**
 * Map workspace-relative modified file paths to affected declarative plugin entry IDs
 * using exact `plugins/<dir>` segment matching as well as project-relative local plugin
 * directories with strict `/` path boundaries.
 *
 * @param entries - Configured plugin entries from `elysia.config.json`.
 * @param changedFiles - Workspace-relative modified file paths.
 * @returns Unique matching `entry.id` values.
 */
export function resolveAffectedEntriesForFiles(
  entries: readonly ConfigEntry[],
  changedFiles: readonly string[],
): readonly string[] {
  const localLocations = entries
    .map((entry) => resolveLocalEntryLocation(entry))
    .filter((location): location is LocalEntryLocation => location !== null)
  const affected = new Set<string>()

  for (const rawFile of changedFiles) {
    const normalized = normalizeRelativeFilePath(rawFile)
    if (normalized.startsWith(PLUGINS_PREFIX)) {
      const pluginDirName = normalized.slice(PLUGINS_PREFIX.length).split(SLASH_CHAR)[0]
      if (pluginDirName !== undefined && pluginDirName.length > 0) {
        for (const entry of entries) {
          if (isEntryMatchingPluginDir(entry, pluginDirName)) {
            affected.add(entry.id)
          }
        }
      }
    }
    for (const location of localLocations) {
      if (matchesLocalEntryLocation(normalized, location)) {
        affected.add(location.entryId)
      }
    }
  }
  return [...affected]
}

/**
 * Find the first changed non-entry sub-module file belonging to a local relative plugin entry.
 *
 * Native ESM cache-busting query strings only invalidate the entry module URL, so edits to
 * relative sub-modules (e.g. `./sub.mjs`) require a controlled exit-51 process restart.
 *
 * @param entry - Configured plugin entry to inspect.
 * @param changedFiles - Workspace-relative modified file paths.
 * @returns Normalized relative path of the changed sub-module, or `undefined` if only the entry changed.
 */
export function findSubModuleChangeForEntry(
  entry: ConfigEntry,
  changedFiles: readonly string[],
): string | undefined {
  const location = resolveLocalEntryLocation(entry)
  if (location === null || location.entryFileRel === null) return undefined
  for (const rawFile of changedFiles) {
    const normalized = normalizeRelativeFilePath(rawFile)
    if (matchesLocalEntryLocation(normalized, location) && normalized !== location.entryFileRel) {
      return normalized
    }
  }
  return undefined
}

/**
 * Determine whether a configured plugin entry provides Cordis services by inspecting its
 * `package.json#elysia` manifest (`kind === 'service'` or non-empty `services.provide`).
 *
 * Used by {@link attachDevWatcherToWorker} to enforce DevWatcher Redline 1 so edits to
 * service-providing plugins trigger controlled exit-51 restarts instead of local ESM HMR.
 *
 * @param rootDir - Deployment or workspace root directory.
 * @param entries - Configured plugin entries from `elysia.config.json`.
 * @param entryId - Target plugin entry ID to inspect.
 * @returns `true` when the entry's plugin manifest declares service provision or `kind === 'service'`.
 */
export function isServiceProviderEntry(
  rootDir: string,
  entries: readonly ConfigEntry[],
  entryId: string,
): boolean {
  const entry = entries.find((candidate) => candidate.id === entryId)
  if (entry === undefined) return false

  for (const manifestPath of resolvePluginManifestCandidates(rootDir, entry)) {
    if (!fs.existsSync(manifestPath)) continue
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, UTF8_ENCODING))
      return isServiceProviderManifest(parsed)
    } catch {
      return false
    }
  }
  return false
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
 * routing leaf plugin edits through `ctx.loader.reloadEntry()` with monotonic HMR
 * cache-busting versions and escalating service-provider/core/budget redlines to
 * controlled exit-51 restarts.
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
  const currentEntries = runtime.config.getSnapshot().data.entries
  const watchRoots = resolveExistingWatchRoots(rootDir, options?.watchRoots, currentEntries)
  const coreRestartPrefixes = resolveCoreRestartPrefixes(rootDir, options?.coreRestartPrefixes)
  const logger = runtime.kernel.root.logger(DEV_LOGGER_SCOPE)

  const watcher = new DevWatcher({
    enabled: true,
    rootDir,
    watchRoots,
    coreRestartPrefixes,
    debounceMs: options?.debounceMs,
    maxLocalReloads: options?.maxLocalReloads,
    disposeTimeoutMs: options?.disposeTimeoutMs,
    nodeEnv: options?.nodeEnv,
    watchFn: options?.watchFn,
    getMemorySnapshot: options?.getMemorySnapshot,
    resolveAffectedEntries: (changedFiles) =>
      resolveAffectedEntriesForFiles(runtime.config.getSnapshot().data.entries, changedFiles),
    isServiceProviderEntry: (entryId) =>
      isServiceProviderEntry(rootDir, runtime.config.getSnapshot().data.entries, entryId),
    resolveEntryRestartReason: (entryId, changedFiles) => {
      const entry = runtime.config
        .getSnapshot()
        .data.entries.find((candidate) => candidate.id === entryId)
      if (entry === undefined) return undefined
      const subModuleFile = findSubModuleChangeForEntry(entry, changedFiles)
      if (subModuleFile === undefined) return undefined
      return `Sub-module "${subModuleFile}" changed for local plugin "${entryId}"; restarting to avoid stale ESM module graph`
    },
    reloadLeafEntry: async (entryId, hmrVersion) => {
      await runtime.loader.reloadEntry(entryId, hmrVersion)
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
    mode: options?.mode ?? DEV_WHEN_MODE,
    prettyLogs: options?.prettyLogs ?? true,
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
  if (message.suggestedTier === L2_DEV_CHANGE_TIER) {
    await triggerControlledReload(`dev change (${message.changedPaths.join(', ')})`)
    return
  }
  if (message.changedPaths.some((filePath) => filePath.endsWith(JSON_FILE_EXTENSION))) {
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
    mode: DEV_WHEN_MODE,
    prettyLogs: options?.prettyLogs ?? true,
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
      if (
        activeRuntime === undefined ||
        activeAttachment === undefined ||
        activeReloadTrigger === undefined
      ) {
        return
      }
      const runtimeForLog = activeRuntime
      void applyDevChangeMessage(
        activeRuntime,
        activeAttachment.watcher,
        message,
        activeReloadTrigger,
      ).catch((error: unknown) => {
        runtimeForLog.kernel.root
          .logger(DEV_LOGGER_SCOPE)
          .error({ err: error }, 'failed to apply supervisor dev-change notification')
      })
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
