/**
 * Direct npm registry client for the built-in Elysia Plugin Market.
 *
 * Races `registry.npmmirror.com` vs `registry.npmjs.org` to select the fastest reachable
 * registry, searches for official (`@elysia-ai/plugin-*`) and community
 * (`elysia-ai-plugin-*` / `@<scope>/elysia-ai-plugin-*`) packages, and caches results
 * in memory for 60 seconds.
 */

import {
  COMMUNITY_PLUGIN_PACKAGE_PREFIX,
  isElysiaPluginPackageName,
  isOfficialPluginPackageName,
  OFFICIAL_PLUGIN_PACKAGE_PREFIX,
  PluginCategory,
  parseElysiaPluginManifest,
} from '@elysia-ai/kernel'
import type {
  ControlPlaneMarketPackageDetail,
  ControlPlaneMarketSearchItem,
  ControlPlanePluginCategory,
  ControlPlanePluginManifest,
} from '../contracts/types.ts'
import { WebuiErrorCode } from '../contracts/types.ts'
import { createWebuiError, WebuiHttpStatus } from '../webui-errors.ts'

/** Default China mirror npm registry raced against npmjs.org. */
export const NPM_MIRROR_REGISTRY = 'https://registry.npmmirror.com'

/** Official public npm registry. */
export const NPM_OFFICIAL_REGISTRY = 'https://registry.npmjs.org'

const DEFAULT_REGISTRIES: readonly string[] = [NPM_MIRROR_REGISTRY, NPM_OFFICIAL_REGISTRY]
const REGISTRY_PROBE_TIMEOUT_MS = 3_000
const REGISTRY_CACHE_TTL_MS = 10 * 60 * 1_000
const SEARCH_CACHE_TTL_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_SEARCH_SIZE = 30
const MAX_SEARCH_SIZE = 100
const MAX_VERSIONS_RETURNED = 20
const MAX_README_EXCERPT_CHARS = 8_000
const VALID_NPM_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/

/** Injectable fetch implementation used for deterministic testing. */
export type MarketFetchFn = typeof fetch

/** Options accepted by {@link searchNpmPlugins}. */
export interface SearchNpmPluginsOptions {
  readonly query?: string
  readonly category?: ControlPlanePluginCategory
  readonly size?: number
  readonly registryOverride?: string
  readonly fetchFn?: MarketFetchFn
  readonly signal?: AbortSignal
  readonly installedVersionsByPackage?: ReadonlyMap<string, string>
  readonly configuredCountsByPackage?: ReadonlyMap<string, number>
}

/** Result returned by {@link searchNpmPlugins}. */
export interface SearchNpmPluginsResult {
  readonly registry: string
  readonly items: readonly ControlPlaneMarketSearchItem[]
  readonly total: number
}

/** Options accepted by {@link fetchNpmPackageDetail}. */
export interface FetchNpmPackageDetailOptions {
  readonly registryOverride?: string
  readonly fetchFn?: MarketFetchFn
  readonly signal?: AbortSignal
  readonly installedVersion?: string
}

/** Result returned by {@link fetchNpmPackageDetail}. */
export interface FetchNpmPackageDetailResult {
  readonly registry: string
  readonly detail: ControlPlaneMarketPackageDetail
}

interface CachedRegistryChoice {
  readonly registry: string
  readonly expiresAt: number
}

interface CachedSearchEntry {
  readonly result: SearchNpmPluginsResult
  readonly expiresAt: number
}

interface RawNpmSearchObject {
  readonly package?: {
    readonly name?: unknown
    readonly version?: unknown
    readonly description?: unknown
    readonly date?: unknown
    readonly keywords?: unknown
    readonly author?: { readonly name?: unknown } | string
    readonly publisher?: { readonly username?: unknown }
    readonly links?: { readonly homepage?: unknown; readonly repository?: unknown }
  }
}

let cachedFastestRegistry: CachedRegistryChoice | null = null
const searchCache = new Map<string, CachedSearchEntry>()

/** Clear cached registry probe and search results (useful for deterministic tests). */
export function resetNpmMarketCaches(): void {
  cachedFastestRegistry = null
  searchCache.clear()
}

function normalizeRegistryUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '')
}

function createTimedSignal(timeoutMs: number, parentSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return parentSignal !== undefined ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal
}

async function probeSingleRegistry(
  registryUrl: string,
  fetchFn: MarketFetchFn,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetchFn(`${registryUrl}/-/ping`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: createTimedSignal(REGISTRY_PROBE_TIMEOUT_MS, signal),
  })
  if (!response.ok) {
    throw new Error(`Registry probe failed with status ${String(response.status)}`)
  }
  return registryUrl
}

/**
 * Race `registry.npmmirror.com` and `registry.npmjs.org` and return the fastest reachable
 * npm registry base URL, caching the winner for 10 minutes.
 *
 * @param options - Optional registry override, custom `fetch`, and cancellation signal.
 * @returns Normalized registry base URL without trailing slash.
 */
export async function resolveFastestRegistry(options?: {
  readonly registryOverride?: string
  readonly fetchFn?: MarketFetchFn
  readonly signal?: AbortSignal
}): Promise<string> {
  if (options?.registryOverride !== undefined && options.registryOverride.trim().length > 0) {
    return normalizeRegistryUrl(options.registryOverride)
  }
  const envRegistry = process.env.ELYSIA_NPM_REGISTRY?.trim()
  if (envRegistry !== undefined && envRegistry.length > 0) {
    return normalizeRegistryUrl(envRegistry)
  }

  const now = Date.now()
  if (
    options?.fetchFn === undefined &&
    cachedFastestRegistry !== null &&
    cachedFastestRegistry.expiresAt > now
  ) {
    return cachedFastestRegistry.registry
  }

  const fetchImpl = options?.fetchFn ?? fetch
  try {
    const fastest = await Promise.any(
      DEFAULT_REGISTRIES.map((registryUrl) =>
        probeSingleRegistry(registryUrl, fetchImpl, options?.signal),
      ),
    )
    if (options?.fetchFn === undefined) {
      cachedFastestRegistry = { registry: fastest, expiresAt: now + REGISTRY_CACHE_TTL_MS }
    }
    return fastest
  } catch {
    return NPM_OFFICIAL_REGISTRY
  }
}

function inferMarketCategory(
  packageName: string,
  keywords: readonly string[],
): ControlPlanePluginCategory {
  const haystack = `${packageName} ${keywords.join(' ')}`.toLowerCase()
  if (haystack.includes('llm') || haystack.includes('openai') || haystack.includes('anthropic')) {
    return PluginCategory.LLM
  }
  if (
    haystack.includes('adapter') ||
    haystack.includes('onebot') ||
    haystack.includes('telegram') ||
    haystack.includes('discord') ||
    haystack.includes('lark') ||
    haystack.includes('satori')
  ) {
    return PluginCategory.ADAPTER
  }
  if (haystack.includes('memory') || haystack.includes('agent')) {
    return PluginCategory.AGENT
  }
  if (
    haystack.includes('tts') ||
    haystack.includes('live2d') ||
    haystack.includes('voice') ||
    haystack.includes('audio')
  ) {
    return PluginCategory.MEDIA
  }
  if (
    haystack.includes('live-studio') ||
    haystack.includes('jukebox') ||
    haystack.includes('bililive') ||
    haystack.includes('vtuber')
  ) {
    return PluginCategory.STREAMING
  }
  if (haystack.includes('tool') || haystack.includes('mcp') || haystack.includes('search')) {
    return PluginCategory.TOOLS
  }
  return PluginCategory.OTHER
}

function extractAuthorName(
  author: { readonly name?: unknown } | string | undefined,
  publisher: { readonly username?: unknown } | undefined,
): string | undefined {
  if (typeof author === 'string' && author.trim().length > 0) return author.trim()
  if (author !== undefined && typeof author === 'object' && typeof author.name === 'string') {
    return author.name.trim() || undefined
  }
  if (typeof publisher?.username === 'string' && publisher.username.trim().length > 0) {
    return publisher.username.trim()
  }
  return undefined
}

async function fetchNpmSearchQuery(
  registry: string,
  text: string,
  size: number,
  fetchFn: MarketFetchFn,
  signal?: AbortSignal,
): Promise<readonly RawNpmSearchObject[]> {
  const url = `${registry}/-/v1/search?text=${encodeURIComponent(text)}&size=${String(size)}`
  const response = await fetchFn(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: createTimedSignal(REQUEST_TIMEOUT_MS, signal),
  })
  if (!response.ok) {
    throw new Error(`npm search failed (${String(response.status)}) on ${registry}`)
  }
  const payload = (await response.json()) as { readonly objects?: unknown }
  return Array.isArray(payload.objects) ? (payload.objects as RawNpmSearchObject[]) : []
}

function buildSearchTexts(userQuery: string | undefined): readonly string[] {
  const trimmed = userQuery?.trim() ?? ''
  if (trimmed.length === 0) {
    return [OFFICIAL_PLUGIN_PACKAGE_PREFIX, COMMUNITY_PLUGIN_PACKAGE_PREFIX]
  }
  if (isElysiaPluginPackageName(trimmed)) {
    return [trimmed]
  }
  return [
    `${OFFICIAL_PLUGIN_PACKAGE_PREFIX} ${trimmed}`,
    `${COMMUNITY_PLUGIN_PACKAGE_PREFIX} ${trimmed}`,
  ]
}

function normalizeMarketSearchItem(
  rawObj: RawNpmSearchObject,
  installedVersions: ReadonlyMap<string, string>,
  configuredCounts: ReadonlyMap<string, number>,
): ControlPlaneMarketSearchItem | null {
  const pkg = rawObj.package
  if (pkg === undefined || typeof pkg.name !== 'string') return null
  if (!isElysiaPluginPackageName(pkg.name)) return null

  const keywords = Array.isArray(pkg.keywords)
    ? pkg.keywords.filter((item): item is string => typeof item === 'string')
    : []
  const installedVersion = installedVersions.get(pkg.name)
  const author = extractAuthorName(pkg.author, pkg.publisher)

  return Object.freeze({
    packageName: pkg.name,
    version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
    description: typeof pkg.description === 'string' ? pkg.description : '',
    ...(author !== undefined ? { author } : {}),
    ...(typeof pkg.date === 'string' ? { date: pkg.date } : {}),
    keywords: Object.freeze(keywords),
    ...(typeof pkg.links?.homepage === 'string' ? { homepage: pkg.links.homepage } : {}),
    ...(typeof pkg.links?.repository === 'string' ? { repositoryUrl: pkg.links.repository } : {}),
    isOfficial: isOfficialPluginPackageName(pkg.name),
    isInstalled: installedVersion !== undefined,
    ...(installedVersion !== undefined ? { installedVersion } : {}),
    configuredEntryCount: configuredCounts.get(pkg.name) ?? 0,
    category: inferMarketCategory(pkg.name, keywords),
  })
}

/**
 * Search npm directly for official `@elysia-ai/plugin-*` and community `elysia-ai-plugin-*`
 * packages with automatic mirror/official fallback and 60s caching.
 *
 * @param options - Optional search keyword, category filter, result limit, and local install maps.
 * @returns Deduplicated, official-prioritized plugin search results.
 */
export async function searchNpmPlugins(
  options?: SearchNpmPluginsOptions,
): Promise<SearchNpmPluginsResult> {
  const size = Math.min(MAX_SEARCH_SIZE, Math.max(1, options?.size ?? DEFAULT_SEARCH_SIZE))
  const normalizedQuery = options?.query?.trim().toLowerCase() ?? ''
  const cacheKey = `${options?.registryOverride ?? ''}|${normalizedQuery}|${options?.category ?? ''}|${String(size)}`
  const useCache =
    options?.fetchFn === undefined && options?.installedVersionsByPackage === undefined
  const now = Date.now()

  if (useCache) {
    const cached = searchCache.get(cacheKey)
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.result
    }
  }

  const fetchImpl = options?.fetchFn ?? fetch
  const primaryRegistry = await resolveFastestRegistry({
    registryOverride: options?.registryOverride,
    fetchFn: options?.fetchFn,
    signal: options?.signal,
  })
  const fallbackRegistry =
    primaryRegistry === NPM_MIRROR_REGISTRY ? NPM_OFFICIAL_REGISTRY : NPM_MIRROR_REGISTRY
  const registriesToTry =
    options?.registryOverride !== undefined
      ? [primaryRegistry]
      : [primaryRegistry, fallbackRegistry]

  const queries = buildSearchTexts(options?.query)
  const installedVersions = options?.installedVersionsByPackage ?? new Map<string, string>()
  const configuredCounts = options?.configuredCountsByPackage ?? new Map<string, number>()

  let activeRegistry = primaryRegistry
  let rawObjects: RawNpmSearchObject[] = []
  let lastError: unknown

  for (const registry of registriesToTry) {
    try {
      const batchResults = await Promise.all(
        queries.map((text) =>
          fetchNpmSearchQuery(registry, text, size, fetchImpl, options?.signal),
        ),
      )
      activeRegistry = registry
      rawObjects = batchResults.flat()
      lastError = undefined
      break
    } catch (error: unknown) {
      lastError = error
    }
  }

  if (lastError !== undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `无法访问 npm 插件市场：${lastError instanceof Error ? lastError.message : String(lastError)}`,
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
      retryable: true,
    })
  }

  const deduped = new Map<string, ControlPlaneMarketSearchItem>()
  for (const rawObj of rawObjects) {
    const item = normalizeMarketSearchItem(rawObj, installedVersions, configuredCounts)
    if (item === null) continue
    if (options?.category !== undefined && item.category !== options.category) continue
    if (
      normalizedQuery.length > 0 &&
      !item.packageName.toLowerCase().includes(normalizedQuery) &&
      !item.description.toLowerCase().includes(normalizedQuery) &&
      !item.keywords.some((kw) => kw.toLowerCase().includes(normalizedQuery))
    ) {
      continue
    }
    if (!deduped.has(item.packageName)) {
      deduped.set(item.packageName, item)
    }
  }

  const sortedItems = [...deduped.values()].sort((left, right) => {
    if (left.isOfficial !== right.isOfficial) return left.isOfficial ? -1 : 1
    return left.packageName.localeCompare(right.packageName)
  })

  const result: SearchNpmPluginsResult = Object.freeze({
    registry: activeRegistry,
    items: Object.freeze(sortedItems.slice(0, size)),
    total: sortedItems.length,
  })
  if (useCache) {
    searchCache.set(cacheKey, { result, expiresAt: now + SEARCH_CACHE_TTL_MS })
  }
  return result
}

function encodeNpmPackagePath(packageName: string): string {
  return packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName)
}

function extractRepositoryUrl(rawRepo: unknown): string | undefined {
  if (typeof rawRepo === 'string' && rawRepo.trim().length > 0) {
    return rawRepo
      .trim()
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
  }
  if (rawRepo !== null && typeof rawRepo === 'object') {
    const url = (rawRepo as { readonly url?: unknown }).url
    if (typeof url === 'string' && url.trim().length > 0) {
      return url
        .trim()
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
    }
  }
  return undefined
}

/**
 * Fetch detailed packument metadata (versions, README excerpt, `elysia` manifest)
 * for a single Elysia plugin package from npm.
 *
 * @param packageName - Validated Elysia plugin package name (`@elysia-ai/plugin-*` or `elysia-ai-plugin-*`).
 * @param options - Optional registry override, custom `fetch`, and local install info.
 * @returns Registry URL and parsed {@link ControlPlaneMarketPackageDetail}.
 */
export async function fetchNpmPackageDetail(
  packageName: string,
  options?: FetchNpmPackageDetailOptions,
): Promise<FetchNpmPackageDetailResult> {
  const trimmedName = packageName.trim()
  if (
    !VALID_NPM_PACKAGE_NAME_PATTERN.test(trimmedName) ||
    !isElysiaPluginPackageName(trimmedName)
  ) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Invalid Elysia plugin package name "${packageName}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  const fetchImpl = options?.fetchFn ?? fetch
  const registry = await resolveFastestRegistry({
    registryOverride: options?.registryOverride,
    fetchFn: options?.fetchFn,
    signal: options?.signal,
  })

  const response = await fetchImpl(`${registry}/${encodeNpmPackagePath(trimmedName)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: createTimedSignal(REQUEST_TIMEOUT_MS, options?.signal),
  })
  if (response.status === WebuiHttpStatus.NOT_FOUND) {
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: `npm 上未找到插件包 "${trimmedName}"`,
      httpStatus: WebuiHttpStatus.NOT_FOUND,
    })
  }
  if (!response.ok) {
    throw createWebuiError({
      code: WebuiErrorCode.INTERNAL_ERROR,
      message: `读取插件包元数据失败（HTTP ${String(response.status)}）`,
      httpStatus: WebuiHttpStatus.BAD_GATEWAY,
      retryable: true,
    })
  }

  const packument = (await response.json()) as Readonly<Record<string, unknown>>
  const distTags =
    packument['dist-tags'] !== null && typeof packument['dist-tags'] === 'object'
      ? (packument['dist-tags'] as Readonly<Record<string, unknown>>)
      : {}
  const versionsMap =
    packument.versions !== null && typeof packument.versions === 'object'
      ? (packument.versions as Readonly<Record<string, Readonly<Record<string, unknown>>>>)
      : {}
  const versionKeys = Object.keys(versionsMap)
  const latestVersion =
    typeof distTags.latest === 'string'
      ? distTags.latest
      : (versionKeys[versionKeys.length - 1] ?? '0.0.0')
  const latestPkg = versionsMap[latestVersion] ?? {}

  let manifest: ControlPlanePluginManifest | undefined
  if (latestPkg.elysia !== undefined) {
    const parsedManifest = parseElysiaPluginManifest({
      name: trimmedName,
      version: latestVersion,
      description: typeof latestPkg.description === 'string' ? latestPkg.description : undefined,
      elysia: latestPkg.elysia,
    })
    manifest = parsedManifest as ControlPlanePluginManifest
  }

  const rawKeywords = latestPkg.keywords ?? packument.keywords
  const keywords = Array.isArray(rawKeywords)
    ? rawKeywords.filter((item): item is string => typeof item === 'string')
    : []
  const author = extractAuthorName(
    (latestPkg.author ?? packument.author) as { readonly name?: unknown } | string | undefined,
    undefined,
  )
  const repositoryUrl = extractRepositoryUrl(latestPkg.repository ?? packument.repository)
  const rawReadme = typeof packument.readme === 'string' ? packument.readme.trim() : ''
  const readmeExcerpt =
    rawReadme.length > 0 ? rawReadme.slice(0, MAX_README_EXCERPT_CHARS) : undefined

  const detail: ControlPlaneMarketPackageDetail = Object.freeze({
    packageName: trimmedName,
    latestVersion,
    description:
      typeof latestPkg.description === 'string'
        ? latestPkg.description
        : typeof packument.description === 'string'
          ? packument.description
          : '',
    ...(author !== undefined ? { author } : {}),
    ...(typeof latestPkg.license === 'string'
      ? { license: latestPkg.license }
      : typeof packument.license === 'string'
        ? { license: packument.license }
        : {}),
    ...(typeof latestPkg.homepage === 'string'
      ? { homepage: latestPkg.homepage }
      : typeof packument.homepage === 'string'
        ? { homepage: packument.homepage }
        : {}),
    ...(repositoryUrl !== undefined ? { repositoryUrl } : {}),
    keywords: Object.freeze(keywords),
    versions: Object.freeze(versionKeys.slice(-MAX_VERSIONS_RETURNED).reverse()),
    ...(readmeExcerpt !== undefined ? { readmeExcerpt } : {}),
    isOfficial: isOfficialPluginPackageName(trimmedName),
    isInstalled: options?.installedVersion !== undefined,
    ...(options?.installedVersion !== undefined
      ? { installedVersion: options.installedVersion }
      : {}),
    ...(manifest !== undefined ? { manifest } : {}),
  })

  return Object.freeze({ registry, detail })
}
