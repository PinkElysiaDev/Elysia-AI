import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { KernelPlugin } from '../cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../errors.ts'
import { expandPluginShorthandCandidates } from './manifest.ts'

const RELATIVE_DOT_SLASH = './'
const RELATIVE_PARENT_SLASH = '../'
const RELATIVE_DOT_BACKSLASH = '.\\'
const RELATIVE_PARENT_BACKSLASH = '..\\'
const BACKSLASH_CHAR = '\\'
const FORWARD_SLASH_CHAR = '/'
const PARENT_ESCAPE_SEGMENT = '..'
const FILE_SCHEME_PREFIX = 'file:'
const VIRTUAL_SCHEME_PREFIX = 'virtual:'
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]+:/
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:[\\/]/
const PATH_SPLIT_PATTERN = /[\\/]/
const HMR_QUERY_PARAM = 'elysia_hmr'
const PACKAGE_MANIFEST_FILENAME = 'package.json'
const QUERY_SEPARATOR_CHAR = '?'
const QUERY_PARAM_AMPERSAND = '&'
const HTTP_STATUS_INTERNAL_ERROR = 500
const DEFAULT_EXPORT_KEY = 'default'
const NAMED_PLUGIN_EXPORT_KEY = 'plugin'

/** Injectable dynamic ESM importer hook used for unit tests or custom loaders. */
export type DynamicModuleImporter = (moduleSpecifier: string) => Promise<Record<string, unknown>>

/** Options accepted by {@link loadPluginModule}. */
export interface LoadPluginModuleOptions {
  /** Workspace or deployment root directory bounding local file resolution. */
  readonly rootDir: string
  /** Optional fallback anchor directories (e.g. CLI bundled system plugins). */
  readonly extraSearchDirs?: readonly string[]
  /** Optional dev-only query-busting version appended as `?elysia_hmr=<version>`. */
  readonly cacheBustVersion?: number
  /** Optional custom importer replacing native `import()` in tests. */
  readonly importer?: DynamicModuleImporter
}

/** Resolved pure-ESM plugin module descriptor ready for Cordis mounting. */
export interface ResolvedPluginModule {
  readonly moduleUrl: string
  readonly plugin: KernelPlugin
}

function createModuleResolutionError(specifier: string, message: string): ElysiaError {
  return new ElysiaError({
    code: KernelErrorCode.RECONCILE_FAILED,
    domain: ErrorDomain.KERNEL,
    message,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    details: { specifier },
  })
}

function hasParentTraversalSegment(specifier: string): boolean {
  return specifier.split(PATH_SPLIT_PATTERN).includes(PARENT_ESCAPE_SEGMENT)
}

function isLocalFileSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(RELATIVE_DOT_SLASH) ||
    specifier.startsWith(RELATIVE_PARENT_SLASH) ||
    specifier.startsWith(RELATIVE_DOT_BACKSLASH) ||
    specifier.startsWith(RELATIVE_PARENT_BACKSLASH) ||
    specifier.includes(BACKSLASH_CHAR) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(specifier) ||
    path.isAbsolute(specifier) ||
    path.win32.isAbsolute(specifier)
  )
}

/**
 * Check whether `candidatePath` stays strictly inside `rootDir` (blocks `../` traversal).
 *
 * @param candidatePath - Resolved target filesystem path.
 * @param rootDir - Allowed root directory boundary.
 * @returns `true` if `candidatePath` is inside or equal to `rootDir`.
 */
export function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const relative = path.relative(path.resolve(rootDir), path.resolve(candidatePath))
  return (
    relative !== PARENT_ESCAPE_SEGMENT &&
    !relative.startsWith(`${PARENT_ESCAPE_SEGMENT}${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

function assertLocalPathInsideRoot(
  resolvedPath: string,
  rootDir: string,
  specifier: string,
): string {
  if (!isPathInsideRoot(resolvedPath, rootDir)) {
    throw createModuleResolutionError(
      specifier,
      `Plugin specifier "${specifier}" escapes workspace root "${rootDir}"`,
    )
  }
  return pathToFileURL(resolvedPath).href
}

function resolveFileSchemeUrl(specifier: string, rootDir: string): string {
  let filePath: string
  try {
    filePath = fileURLToPath(specifier)
  } catch {
    throw createModuleResolutionError(
      specifier,
      `Malformed file URL plugin specifier "${specifier}"`,
    )
  }
  return assertLocalPathInsideRoot(filePath, rootDir, specifier)
}

/**
 * Resolve a plugin specifier (package name or workspace-relative file path) into a
 * pure-ESM importable URL/specifier while blocking disallowed URL schemes (`data:`,
 * `http:`, `https:`, `node:`, `blob:`, `ftp:`), out-of-root `file:` URLs, and POSIX
 * or Windows path traversal outside `rootDir`.
 *
 * @param specifier - Package name (e.g. `@elysia-ai/adapter-onebot`) or local file path.
 * @param rootDir - Deployment root directory bounding local file access.
 * @returns Normalized `file://` URL for local files or safe package specifier.
 * @throws {ElysiaError} With code `KERNEL_RECONCILE_FAILED` on disallowed scheme or traversal.
 */
export function resolvePluginModuleUrl(specifier: string, rootDir: string): string {
  const lowerSpecifier = specifier.toLowerCase()
  if (lowerSpecifier.startsWith(FILE_SCHEME_PREFIX)) {
    return resolveFileSchemeUrl(specifier, rootDir)
  }

  if (lowerSpecifier.startsWith(VIRTUAL_SCHEME_PREFIX)) {
    return specifier
  }

  if (!WINDOWS_DRIVE_PREFIX_PATTERN.test(specifier) && URL_SCHEME_PATTERN.test(specifier)) {
    throw createModuleResolutionError(
      specifier,
      `Disallowed protocol scheme in plugin specifier "${specifier}"`,
    )
  }

  if (hasParentTraversalSegment(specifier) && !isLocalFileSpecifier(specifier)) {
    throw createModuleResolutionError(
      specifier,
      `Parent traversal ".." is forbidden in package specifier "${specifier}"`,
    )
  }

  if (isLocalFileSpecifier(specifier)) {
    if (WINDOWS_DRIVE_PREFIX_PATTERN.test(specifier) && process.platform !== 'win32') {
      throw createModuleResolutionError(
        specifier,
        `Windows drive path "${specifier}" escapes POSIX workspace root "${rootDir}"`,
      )
    }
    const normalizedForResolve = WINDOWS_DRIVE_PREFIX_PATTERN.test(specifier)
      ? specifier
      : specifier.split(BACKSLASH_CHAR).join(FORWARD_SLASH_CHAR)
    const resolvedPath = path.resolve(rootDir, normalizedForResolve)
    return assertLocalPathInsideRoot(resolvedPath, rootDir, specifier)
  }

  return specifier
}

function isValidPluginExport(candidate: unknown): candidate is KernelPlugin {
  if (typeof candidate === 'function') return true
  if (candidate === null || typeof candidate !== 'object') return false
  return typeof (candidate as { readonly apply?: unknown }).apply === 'function'
}

/**
 * Normalize an imported ESM module namespace into a Cordis-compatible {@link KernelPlugin}.
 *
 * Accepts either a default export or a named `plugin` export satisfying `definePlugin`,
 * a plain apply function, or a `Service` constructor class.
 *
 * @param moduleNamespace - Imported ESM module namespace object.
 * @param specifier - Original specifier used in diagnostic error messages.
 * @returns Validated {@link KernelPlugin}.
 * @throws {ElysiaError} With code `KERNEL_RECONCILE_FAILED` when no valid export exists.
 */
export function normalizePluginModuleExport(
  moduleNamespace: Record<string, unknown>,
  specifier: string,
): KernelPlugin {
  const defaultExport = moduleNamespace[DEFAULT_EXPORT_KEY]
  if (isValidPluginExport(defaultExport)) {
    return defaultExport
  }
  const namedPluginExport = moduleNamespace[NAMED_PLUGIN_EXPORT_KEY]
  if (isValidPluginExport(namedPluginExport)) {
    return namedPluginExport
  }

  throw createModuleResolutionError(
    specifier,
    `Module "${specifier}" does not export a valid Elysia plugin or Service`,
  )
}

async function defaultDynamicImport(moduleSpecifier: string): Promise<Record<string, unknown>> {
  return (await import(moduleSpecifier)) as Record<string, unknown>
}

function isBarePackageSpecifier(moduleUrl: string): boolean {
  const lowerUrl = moduleUrl.toLowerCase()
  return !lowerUrl.startsWith(FILE_SCHEME_PREFIX) && !lowerUrl.startsWith(VIRTUAL_SCHEME_PREFIX)
}

function tryResolveViaImportMeta(specifier: string): string | null {
  try {
    const resolvedUrl = import.meta.resolve(specifier)
    return resolvedUrl.toLowerCase().startsWith(FILE_SCHEME_PREFIX) ? resolvedUrl : null
  } catch {
    return null
  }
}

function resolveBarePackageToFileUrl(
  specifier: string,
  rootDir: string,
  extraSearchDirs: readonly string[] = [],
): string {
  const candidates = expandPluginShorthandCandidates(specifier)
  const anchorDirs = [path.resolve(rootDir), ...extraSearchDirs.map((dir) => path.resolve(dir))]
  let lastError: unknown = null

  for (const candidate of candidates) {
    for (const anchorDir of anchorDirs) {
      const anchorManifestPath = path.join(anchorDir, PACKAGE_MANIFEST_FILENAME)
      try {
        const packageResolver = createRequire(anchorManifestPath)
        return pathToFileURL(packageResolver.resolve(candidate)).href
      } catch (error: unknown) {
        lastError = error
      }
    }
    const fallbackUrl = tryResolveViaImportMeta(candidate)
    if (fallbackUrl !== null) return fallbackUrl
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'not found')
  throw createModuleResolutionError(
    specifier,
    `Failed to resolve bare package specifier "${specifier}" from "${rootDir}": ${detail}`,
  )
}

function appendCacheBustQuery(moduleUrl: string, cacheBustVersion: number): string {
  const separator = moduleUrl.includes(QUERY_SEPARATOR_CHAR)
    ? QUERY_PARAM_AMPERSAND
    : QUERY_SEPARATOR_CHAR
  return `${moduleUrl}${separator}${HMR_QUERY_PARAM}=${String(cacheBustVersion)}`
}

/**
 * Resolve, dynamically import via pure ESM `import()`, and normalize a plugin module.
 *
 * Bare package specifiers are resolved relative to `options.rootDir/package.json` (with
 * host fallback) before native `import()` so plugins installed in an external deployment's
 * `node_modules` load reliably in both cold-start and HMR (`?elysia_hmr=<version>`) modes.
 *
 * @param specifier - Package specifier or workspace-relative file path.
 * @param options - Root directory guard, optional dev HMR cache-busting version, and importer hook.
 * @returns Resolved module URL and normalized {@link KernelPlugin}.
 */
export async function loadPluginModule(
  specifier: string,
  options: LoadPluginModuleOptions,
): Promise<ResolvedPluginModule> {
  const baseModuleUrl = resolvePluginModuleUrl(specifier, options.rootDir)
  const shouldResolveBarePackage =
    isBarePackageSpecifier(baseModuleUrl) &&
    (options.cacheBustVersion !== undefined || options.importer === undefined)
  const resolvedUrl = shouldResolveBarePackage
    ? resolveBarePackageToFileUrl(baseModuleUrl, options.rootDir, options.extraSearchDirs)
    : baseModuleUrl
  const importTarget =
    options.cacheBustVersion !== undefined
      ? appendCacheBustQuery(resolvedUrl, options.cacheBustVersion)
      : resolvedUrl
  const importer = options.importer ?? defaultDynamicImport
  const moduleNamespace = await importer(importTarget)

  return {
    moduleUrl: resolvedUrl,
    plugin: normalizePluginModuleExport(moduleNamespace, specifier),
  }
}
