/**
 * Symlink-safe, `lstat`/`realpath`-confined static asset server for author-owned custom
 * plugin UI bundles under `/api/plugin-ui/:pluginId/*`.
 *
 * Strictly requires authenticated control plane access (`RpcAccessLevel.OBSERVER`),
 * confines all reads to `<installedPlugin.packageDir>/<manifest.ui.distDir || 'dist/ui'>`,
 * and serves ESM/CSS/asset files with `X-Content-Type-Options: nosniff`.
 */

import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { LoaderService } from '@elysia-ai/kernel'
import {
  isPathInsideDirectory,
  resolveSafeStaticAssetPath,
  WebuiHttpStatus,
} from '../webui-errors.ts'

const FORBIDDEN_ENCODED_PATTERN = /%(?:00|5c|2e|2f|25|3a)/i
const HEADER_CONTENT_TYPE = 'Content-Type'
const HEADER_NOSNIFF = 'X-Content-Type-Options'
const HEADER_CACHE_CONTROL = 'Cache-Control'
const VALUE_NOSNIFF = 'nosniff'
const VALUE_NO_CACHE = 'no-cache'

const PLUGIN_UI_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8',
}

async function resolveConfinedRealFile(
  distRoot: string,
  requestedRelativePath: string,
): Promise<string | null> {
  if (FORBIDDEN_ENCODED_PATTERN.test(requestedRelativePath)) return null
  const candidatePath = resolveSafeStaticAssetPath(distRoot, requestedRelativePath)
  if (candidatePath === null) return null

  try {
    const [realDistRoot, realTarget, targetLstat, targetStat] = await Promise.all([
      realpath(distRoot),
      realpath(candidatePath),
      lstat(candidatePath),
      stat(candidatePath),
    ])
    if (targetLstat.isSymbolicLink() || !targetStat.isFile()) return null
    if (!isPathInsideDirectory(realTarget, realDistRoot)) return null
    return realTarget
  } catch {
    return null
  }
}

/**
 * Serve a static asset belonging to an installed plugin's declared `elysia.ui.distDir`
 * directory from `GET /api/plugin-ui/:pluginId/*`.
 *
 * @param params - Loader service, URL-decoded plugin package/ID, and requested asset subpath.
 * @returns HTTP `Response` with asset bytes or `404`/`403` error status.
 */
export async function servePluginUiAsset(params: {
  readonly loader: LoaderService
  readonly rawPluginId: string
  readonly rawAssetPath: string
  readonly method: string
}): Promise<Response> {
  if (params.method !== 'GET' && params.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
  }

  let pluginKey: string
  try {
    pluginKey = decodeURIComponent(params.rawPluginId)
  } catch {
    return new Response('Bad Request', { status: WebuiHttpStatus.BAD_REQUEST })
  }

  const installed = await params.loader.getInstalledPlugin(pluginKey)
  if (installed === null || installed.manifest.ui.entry === undefined) {
    return new Response('Not Found', { status: WebuiHttpStatus.NOT_FOUND })
  }

  const distDir = path.resolve(installed.packageDir, 'dist')
  const realPkgRoot = await realpath(installed.packageDir).catch(() => null)
  const realDistDir = await realpath(distDir).catch(() => null)
  if (
    realPkgRoot === null ||
    realDistDir === null ||
    !isPathInsideDirectory(realDistDir, realPkgRoot)
  ) {
    return new Response('Forbidden', { status: WebuiHttpStatus.FORBIDDEN })
  }

  const normalizedRel = params.rawAssetPath.replace(/^\/+/, '').replace(/^dist\//, '')
  const assetRelPath = `/${normalizedRel}`
  const realAssetPath = await resolveConfinedRealFile(realDistDir, assetRelPath)
  if (realAssetPath === null) {
    return new Response('Not Found', { status: WebuiHttpStatus.NOT_FOUND })
  }

  const contentType =
    PLUGIN_UI_MIME_BY_EXT[path.extname(realAssetPath).toLowerCase()] ?? 'application/octet-stream'
  const headers = {
    [HEADER_CONTENT_TYPE]: contentType,
    [HEADER_NOSNIFF]: VALUE_NOSNIFF,
    [HEADER_CACHE_CONTROL]: VALUE_NO_CACHE,
  }
  if (params.method === 'HEAD') {
    return new Response(null, { status: WebuiHttpStatus.OK, headers })
  }
  const bytes = await readFile(realAssetPath)
  return new Response(new Uint8Array(bytes), { status: WebuiHttpStatus.OK, headers })
}
