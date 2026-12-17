import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  type InstalledPluginRecord,
  isElysiaPluginPackageName,
  isOfficialPluginPackageName,
  parseElysiaPluginManifest,
} from './manifest.ts'
import { isPathInsideRoot } from './module-resolver.ts'

const PACKAGE_MANIFEST_FILENAME = 'package.json'
const NODE_MODULES_DIR_NAME = 'node_modules'
const OFFICIAL_SCOPE_DIR = '@elysia-ai'
const COMMUNITY_PREFIX = 'elysia-ai-plugin-'
const UTF8_ENCODING = 'utf8'
const MAX_ICON_FILE_BYTES = 256 * 1024
const DEPENDENCY_SECTIONS = ['dependencies', 'optionalDependencies', 'devDependencies'] as const

const ICON_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/** Options controlling {@link scanInstalledPlugins}. */
export interface LocalPluginScanOptions {
  /** Primary deployment root directory containing `package.json` and `node_modules`. */
  readonly rootDir: string
  /** Optional additional anchor directories (for example CLI bundled system plugins). */
  readonly extraSearchDirs?: readonly string[]
}

async function readJsonFileSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, UTF8_ENCODING)
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function extractRepositoryUrl(rawRepo: unknown): string | undefined {
  if (typeof rawRepo === 'string' && rawRepo.trim().length > 0) {
    return rawRepo.trim()
  }
  if (rawRepo !== null && typeof rawRepo === 'object') {
    const url = (rawRepo as Readonly<Record<string, unknown>>).url
    if (typeof url === 'string' && url.trim().length > 0) {
      return url.replace(/^git\+/, '').replace(/\.git$/, '')
    }
  }
  return undefined
}

async function readRelativeIconDataUrl(
  packageDir: string,
  iconField: string | undefined,
): Promise<string | undefined> {
  if (iconField === undefined) return undefined
  const ext = path.extname(iconField).toLowerCase()
  const mime = ICON_MIME_BY_EXTENSION[ext]
  if (mime === undefined) return undefined

  const candidatePath = path.resolve(packageDir, iconField)
  if (!isPathInsideRoot(candidatePath, packageDir)) return undefined

  try {
    const stat = await fs.stat(candidatePath)
    if (!stat.isFile() || stat.size > MAX_ICON_FILE_BYTES) return undefined
    const bytes = await fs.readFile(candidatePath)
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch {
    return undefined
  }
}

async function detectIsWorkspaceLink(packageDir: string): Promise<boolean> {
  try {
    const realDir = await fs.realpath(packageDir)
    const normalized = realDir.split(path.sep).join('/')
    return !normalized.includes(`/${NODE_MODULES_DIR_NAME}/`)
  } catch {
    return false
  }
}

async function buildInstalledPluginRecord(
  manifestPath: string,
): Promise<InstalledPluginRecord | null> {
  const rawPkg = await readJsonFileSafe(manifestPath)
  if (rawPkg === null) return null

  const manifest = parseElysiaPluginManifest(rawPkg)
  if (manifest === null) return null

  const packageDir = path.dirname(manifestPath)
  const [isWorkspaceLink, iconDataUrl] = await Promise.all([
    detectIsWorkspaceLink(packageDir),
    readRelativeIconDataUrl(packageDir, manifest.icon),
  ])

  const homepage =
    typeof rawPkg.homepage === 'string' && rawPkg.homepage.trim().length > 0
      ? rawPkg.homepage.trim()
      : undefined

  return Object.freeze({
    packageName: manifest.name,
    version: manifest.version,
    packageDir,
    isWorkspaceLink,
    isOfficial: isOfficialPluginPackageName(manifest.name),
    isProtected: manifest.protected,
    manifest,
    iconDataUrl,
    homepage,
    repositoryUrl: extractRepositoryUrl(rawPkg.repository),
  })
}

async function collectNodeModulesManifestPaths(anchorDir: string): Promise<readonly string[]> {
  const nodeModulesDir = path.join(anchorDir, NODE_MODULES_DIR_NAME)
  const manifestPaths: string[] = []

  const topEntries = await fs
    .readdir(nodeModulesDir, { withFileTypes: true })
    .catch(() => [] as const)

  for (const entry of topEntries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

    if (entry.name === OFFICIAL_SCOPE_DIR || entry.name.startsWith('@')) {
      const scopeDir = path.join(nodeModulesDir, entry.name)
      const scopedEntries = await fs
        .readdir(scopeDir, { withFileTypes: true })
        .catch(() => [] as const)
      for (const scoped of scopedEntries) {
        if (!scoped.isDirectory() && !scoped.isSymbolicLink()) continue
        const fullName = `${entry.name}/${scoped.name}`
        if (isElysiaPluginPackageName(fullName)) {
          manifestPaths.push(path.join(scopeDir, scoped.name, PACKAGE_MANIFEST_FILENAME))
        }
      }
      continue
    }

    if (entry.name.startsWith(COMMUNITY_PREFIX)) {
      manifestPaths.push(path.join(nodeModulesDir, entry.name, PACKAGE_MANIFEST_FILENAME))
    }
  }

  return manifestPaths
}

async function collectDeclaredDependencyManifestPaths(
  anchorDir: string,
): Promise<readonly string[]> {
  const rootPkgPath = path.join(anchorDir, PACKAGE_MANIFEST_FILENAME)
  const rootPkg = await readJsonFileSafe(rootPkgPath)
  if (rootPkg === null) return []

  const candidateNames = new Set<string>()
  for (const section of DEPENDENCY_SECTIONS) {
    const deps = rootPkg[section]
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) continue
    for (const depName of Object.keys(deps as Record<string, unknown>)) {
      if (isElysiaPluginPackageName(depName)) {
        candidateNames.add(depName)
      }
    }
  }

  if (candidateNames.size === 0) return []
  const resolver = createRequire(rootPkgPath)
  const manifestPaths: string[] = []
  for (const depName of candidateNames) {
    try {
      manifestPaths.push(resolver.resolve(`${depName}/${PACKAGE_MANIFEST_FILENAME}`))
    } catch {
      // Uninstalled or unresolved optional dependency — skip cleanly without failing scan.
    }
  }
  return manifestPaths
}

/**
 * Discover all locally installed Elysia plugins (`@elysia-ai/plugin-*`, `elysia-ai-plugin-*`,
 * `@scope/elysia-ai-plugin-*`) from `rootDir` and optional `extraSearchDirs` strictly by reading
 * `package.json` metadata — never executing plugin JavaScript.
 *
 * @param options - Primary deployment root and optional extra search anchor directories.
 * @returns Deduplicated, sorted array of {@link InstalledPluginRecord}.
 */
export async function scanInstalledPlugins(
  options: LocalPluginScanOptions,
): Promise<readonly InstalledPluginRecord[]> {
  const anchorDirs = [path.resolve(options.rootDir)]
  for (const extra of options.extraSearchDirs ?? []) {
    const resolvedExtra = path.resolve(extra)
    if (!anchorDirs.includes(resolvedExtra)) {
      anchorDirs.push(resolvedExtra)
    }
  }

  const byName = new Map<string, InstalledPluginRecord>()

  for (const anchorDir of anchorDirs) {
    const [declaredPaths, scannedPaths] = await Promise.all([
      collectDeclaredDependencyManifestPaths(anchorDir),
      collectNodeModulesManifestPaths(anchorDir),
    ])
    const uniquePaths = new Set([...declaredPaths, ...scannedPaths])
    for (const manifestPath of uniquePaths) {
      const record = await buildInstalledPluginRecord(manifestPath)
      if (record !== null && !byName.has(record.packageName)) {
        byName.set(record.packageName, record)
      }
    }
  }

  const sorted = [...byName.values()].sort((a, b) => a.packageName.localeCompare(b.packageName))
  return Object.freeze(sorted)
}

async function findPackageManifestUpward(
  startFilePath: string,
  expectedName: string,
): Promise<string | null> {
  let dir = path.dirname(startFilePath)
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, PACKAGE_MANIFEST_FILENAME)
    const raw = await readJsonFileSafe(candidate)
    if (raw !== null && raw.name === expectedName) {
      return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Resolve a single installed plugin's `package.json` metadata record by package name or shorthand
 * without executing any plugin JavaScript.
 *
 * @param packageName - Full package name (e.g. `@elysia-ai/plugin-memory`).
 * @param options - Deployment root and optional extra search directories.
 * @returns Matching {@link InstalledPluginRecord}, or `null` if not installed.
 */
export async function readInstalledPluginRecord(
  packageName: string,
  options: LocalPluginScanOptions,
): Promise<InstalledPluginRecord | null> {
  const anchorDirs = [path.resolve(options.rootDir), ...(options.extraSearchDirs ?? [])]
  const pkgSegments = packageName.split('/')
  for (const anchorDir of anchorDirs) {
    const resolvedAnchor = path.resolve(anchorDir)
    const directManifestPath = path.join(
      resolvedAnchor,
      NODE_MODULES_DIR_NAME,
      ...pkgSegments,
      PACKAGE_MANIFEST_FILENAME,
    )
    const directRecord = await buildInstalledPluginRecord(directManifestPath)
    if (directRecord !== null) return directRecord

    try {
      const resolver = createRequire(path.join(resolvedAnchor, PACKAGE_MANIFEST_FILENAME))
      const entryPath = resolver.resolve(packageName)
      const manifestPath = await findPackageManifestUpward(entryPath, packageName)
      if (manifestPath !== null) {
        const record = await buildInstalledPluginRecord(manifestPath)
        if (record !== null) return record
      }
    } catch {
      // Continue trying fallback anchor directories.
    }
  }
  return null
}
