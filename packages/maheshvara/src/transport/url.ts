/**
 * Validated upstream target URL resolution and `{param}` path expansion
 * matching Go `protocol.ResolveTargetURL` and `protocol.ExpandOperationPath`,
 * including trailing-slash verbatim mode (`08c9382c`).
 */

import type { ProtocolOperationSpec } from '../spec/index.ts'

/** Allowed HTTP/HTTPS URL schemes for outbound protocol targets. */
export const ALLOWED_HTTP_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:'])

const PATH_PARAM_PATTERN = /\{([^{}]+)\}/g
const TRAILING_SLASH_PATTERN = /\/+$/
const AUTHORITY_PREFIX_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/
const DUMMY_BASE_ORIGIN = 'http://localhost'
const DUMMY_BASE_HOST = 'localhost'
const INVALID_TARGET_URL_ERROR = 'invalid protocol target URL'
const INVALID_SCHEME_ERROR = 'protocol target requires HTTP or HTTPS'
const EMBEDDED_CREDENTIALS_ERROR = 'protocol target requires a host without embedded credentials'
const UNRESOLVED_PATH_PARAM_ERROR = 'operation path has an unresolved parameter'
const RELATIVE_PATH_ERROR = 'operation path must stay relative to the configured host'

/** Detect an `@` userinfo delimiter directly in the raw URL authority prefix. */
export function hasRawUrlUserinfo(rawUrl: string): boolean {
  const match = AUTHORITY_PREFIX_PATTERN.exec(rawUrl)
  return match?.[1]?.includes('@') === true
}

function stripNonRootTrailingSlashes(pathname: string): string {
  if (pathname === '' || pathname === '/') {
    return pathname
  }
  const trimmed = pathname.replace(TRAILING_SLASH_PATTERN, '')
  return trimmed === '' ? '/' : trimmed
}

function parseAndValidateTargetUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(INVALID_TARGET_URL_ERROR)
  }
  if (!ALLOWED_HTTP_SCHEMES.has(parsed.protocol)) {
    throw new Error(INVALID_SCHEME_ERROR)
  }
  if (
    parsed.host === '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    hasRawUrlUserinfo(rawUrl)
  ) {
    throw new Error(EMBEDDED_CREDENTIALS_ERROR)
  }
  return parsed
}

/**
 * Substitute explicitly named `{param}` components with `encodeURIComponent`
 * escaping and verify the resulting path stays relative to the host.
 */
export function expandOperationPath(
  pathTemplate: string,
  parameters?: Readonly<Record<string, string>>,
): string {
  const expanded = pathTemplate.replace(PATH_PARAM_PATTERN, (fullMatch, name: string) => {
    const value =
      parameters !== undefined && Object.hasOwn(parameters, name) ? parameters[name] : undefined
    return value !== undefined ? encodeURIComponent(value) : fullMatch
  })
  if (expanded.includes('{') || expanded.includes('}')) {
    throw new Error(UNRESOLVED_PATH_PARAM_ERROR)
  }
  if (
    !expanded.startsWith('/') ||
    expanded.startsWith('//') ||
    expanded.includes('\\') ||
    expanded.includes('#')
  ) {
    throw new Error(RELATIVE_PATH_ERROR)
  }
  let parsed: URL
  try {
    parsed = new URL(expanded, DUMMY_BASE_ORIGIN)
  } catch {
    throw new Error(RELATIVE_PATH_ERROR)
  }
  if (parsed.host !== DUMMY_BASE_HOST || parsed.hash !== '') {
    throw new Error(RELATIVE_PATH_ERROR)
  }
  return expanded
}

/**
 * Resolve `baseUrl` and `operation.path` into a validated HTTP(S) `URL`.
 *
 * When the trimmed `baseUrl` ends with `/`, trailing-slash verbatim mode applies:
 * `operation.path` is not appended and trailing slashes are stripped from any
 * non-root pathname (while root `/` stays `/`).
 */
export function resolveTargetUrl(
  baseUrl: string,
  operation: ProtocolOperationSpec,
  parameters?: Readonly<Record<string, string>>,
): URL {
  const trimmed = baseUrl.trim()
  if (trimmed === '') {
    throw new Error(INVALID_TARGET_URL_ERROR)
  }
  if (trimmed.endsWith('/')) {
    const verbatim = parseAndValidateTargetUrl(trimmed)
    verbatim.pathname = stripNonRootTrailingSlashes(verbatim.pathname)
    return verbatim
  }
  const expandedPath = expandOperationPath(operation.path, parameters)
  return parseAndValidateTargetUrl(trimmed + expandedPath)
}
