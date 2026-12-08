#!/usr/bin/env node
/**
 * Elysia-AI dependency boundary and erasable-TypeScript syntax gate.
 *
 * Enforces all 6 architecture red lines from docs/10-architecture/12-repo-and-file-structure.md
 * plus Node 24 erasableSyntaxOnly rules with zero third-party dependencies.
 *
 * Usage:
 *   node scripts/check-deps.mjs
 *   node scripts/check-deps.mjs --root <workspace-dir>
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const ROOT_FLAG = '--root'
const EXIT_OK = 0
const EXIT_VIOLATION = 1
const NEWLINE_CHAR_CODE = 10
const TWO_CHAR_TOKEN_LENGTH = 2
const SCOPED_PACKAGE_SEGMENTS = 2
const CLAUSE_CAPTURE_GROUP = 1
const SPECIFIER_CAPTURE_GROUP = 2
const NOT_FOUND_INDEX = -1

const EXPECTED_MODULE_TYPE = 'module'
const MANIFEST_FILENAME = 'package.json'
const ROOT_EXPORT_KEY = '.'
const WILDCARD_TOKEN = '*'
const RAW_SRC_PREFIX = './src/'
const WEBUI_CONTRACTS_SUBPATH = './contracts'

const PACKAGES_DIR = 'packages'
const PLUGINS_DIR = 'plugins'
const APPS_DIR = 'apps'
const WORKSPACE_CONTAINER_DIRS = [PACKAGES_DIR, PLUGINS_DIR, APPS_DIR]
const LIBRARY_CONTAINER_DIRS = new Set([PACKAGES_DIR, PLUGINS_DIR])
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git'])
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.js', '.mjs'])
const TYPESCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts'])

const DEV_DEPENDENCIES_FIELD = 'devDependencies'
const ALL_DEPENDENCY_FIELDS = [
  'dependencies',
  DEV_DEPENDENCIES_FIELD,
  'peerDependencies',
  'optionalDependencies',
]
const HARD_DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies']

const WORKSPACE_SCOPE = '@elysia-ai/'
const KERNEL_PACKAGE = '@elysia-ai/kernel'
const DATABASE_PACKAGE = '@elysia-ai/database'
const PROTOCOL_PACKAGE = '@elysia-ai/protocol'
const RUNTIME_PACKAGE = '@elysia-ai/runtime'
const AGENT_PACKAGE = '@elysia-ai/agent'
const BOT_AGENT_PACKAGE = '@elysia-ai/bot-agent'
const WEBUI_PACKAGE = '@elysia-ai/webui'
const WEBUI_CLIENT_PACKAGE = '@elysia-ai/webui-client'
const STARTER_PACKAGE = '@elysia-ai/starter'
const CORDIS_PACKAGE = 'cordis'
const CORDIS_SCOPE = '@cordisjs/'
const CORDIS_EXACT_VERSION = '4.0.0-rc.12'

const AGENT_FORBIDDEN_TARGETS = new Set([PROTOCOL_PACKAGE, RUNTIME_PACKAGE])
const PLUGIN_FORBIDDEN_TARGETS = new Set([WEBUI_PACKAGE, WEBUI_CLIENT_PACKAGE])
const PRIVATE_SUBPATH_PREFIXES = [RAW_SRC_PREFIX, './dist/', './test/']

const CORE_PACKAGE_LAYERS = new Map([
  [KERNEL_PACKAGE, 0],
  [DATABASE_PACKAGE, 1],
  [PROTOCOL_PACKAGE, 1],
  [RUNTIME_PACKAGE, 2],
  [AGENT_PACKAGE, 3],
  [BOT_AGENT_PACKAGE, 4],
  [WEBUI_PACKAGE, 5],
  [WEBUI_CLIENT_PACKAGE, 5],
])
const EXTENSION_LAYER = 6

const TABLE_WRITER_OWNERS = new Map([
  ['schema_migrations', DATABASE_PACKAGE],
  ['config_revisions', DATABASE_PACKAGE],
  ['users', RUNTIME_PACKAGE],
  ['identities', RUNTIME_PACKAGE],
  ['channels', RUNTIME_PACKAGE],
  ['channel_rules', RUNTIME_PACKAGE],
  ['permission_policies', RUNTIME_PACKAGE],
  ['scheduled_jobs', RUNTIME_PACKAGE],
  ['agent_sessions', AGENT_PACKAGE],
  ['agent_events', AGENT_PACKAGE],
  ['agent_approvals', AGENT_PACKAGE],
  ['agent_memories', AGENT_PACKAGE],
])

// Matched against literal-masked code (1:1 character offsets with raw source) using `d` indices.
const FROM_IMPORT_PATTERN =
  /\b(?:import|export)(?=\s|[*{])[^;'"`()=]+?\bfrom\s*(['"])([^'"\n]+)\1/dg
const SIDE_EFFECT_IMPORT_PATTERN = /\bimport\s*(['"])([^'"\n]+)\1/dg
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/dg
const TYPE_ONLY_IMPORT_PATTERN = /^\s*(?:import|export)\s+type(?:\s|\{)/

const WEBUI_INJECT_DB_CHECKS = [
  {
    clausePattern: /\binject(?:\s*:\s*[^=;{\n]+)?\s*(?:=|:|\()\s*\[([^\]]*)\]/dg,
    dbPattern: /['"]db['"]/,
    label: 'Cordis inject list',
  },
  {
    clausePattern: /\binject(?:\s*:\s*[^=;{\n]+)?\s*(?:=|:|\()\s*\{([^}]*)\}/dg,
    dbPattern: /(?:^|[,{\s])(?:['"]db['"]|db)\s*:/,
    label: 'Cordis inject map',
  },
]

const TABLE_WRITE_PATTERN =
  /\.(?:insertInto|updateTable|deleteFrom)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/dg
const WILDCARD_EVENT_PATTERN = /\.(?:on|once)\s*\(\s*(['"])([^'"\n]+)\1/dg

const TS_ONLY_SYNTAX_CHECKS = [
  {
    pattern: /\b(?:const\s+)?enum\s+[A-Za-z_$][\w$]*/g,
    formatMessage: (token) => `Forbidden TypeScript enum "${token}"; use an "as const" object`,
  },
  {
    pattern: /(?:^|[;{}])\s*@[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/gm,
    formatMessage: (token) => `Forbidden decorator syntax "${token}" (violates erasableSyntaxOnly)`,
  },
]
const UNIVERSAL_SYNTAX_CHECKS = [
  {
    pattern: /(?<!\.)\b(?:require\s*\(|module\.exports\b|require\.cache\b)/g,
    formatMessage: (token) => `Forbidden CommonJS syntax "${token}"; pure ESM is required`,
  },
]
const CONSTRUCTOR_OPEN_PATTERN = /(?<!\.)\bconstructor\s*\(/g
const PARAM_PROPERTY_PREFIX_PATTERN = /^\s*(?:public|private|protected|readonly)\s+[A-Za-z_$][\w$]*/
const TEST_PATH_PATTERN = /(?:^|\/)(?:test|__tests__)\//
const WHITESPACE_CHAR_PATTERN = /\s/
const IDENTIFIER_CHAR_PATTERN = /[A-Za-z0-9_$]/

const REGEX_PRECEDING_CHARS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
])
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  'else',
  'yield',
  'await',
])

const RULE_CODES = {
  CORDIS_ISOLATION: 'REDLINE-1/cordis-isolation',
  LAYER_CYCLE: 'REDLINE-2/layer-or-cycle',
  WEBUI_NO_DB: 'REDLINE-3/webui-no-hard-db',
  AGENT_NO_PLATFORM: 'REDLINE-4/agent-no-platform',
  PRIVATE_PATH_EXPORTS: 'REDLINE-5/exports-and-private-path',
  TABLE_SINGLE_WRITER: 'REDLINE-6/table-single-writer',
  FORBIDDEN_SYNTAX: 'SYNTAX/erasable-esm',
}

// ═══════════════════════════════════════════════════════════════════════════
// Source masking (1:1 character offset alignment with raw source)
// ═══════════════════════════════════════════════════════════════════════════

function countLineNumber(source, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === NEWLINE_CHAR_CODE) line += 1
  }
  return line
}

function isRegexLiteralStart(source, slashIndex) {
  let cursor = slashIndex - 1
  while (cursor >= 0 && WHITESPACE_CHAR_PATTERN.test(source[cursor])) cursor -= 1
  if (cursor < 0 || REGEX_PRECEDING_CHARS.has(source[cursor])) return true
  let wordStart = cursor
  while (wordStart >= 0 && IDENTIFIER_CHAR_PATTERN.test(source[wordStart])) {
    wordStart -= 1
  }
  return REGEX_PRECEDING_KEYWORDS.has(source.slice(wordStart + 1, cursor + 1))
}

function maskQuotedLiteral(source, startIndex, quoteChar) {
  const maskedChars = [quoteChar]
  let index = startIndex + 1
  while (index < source.length) {
    const currentChar = source[index]
    if (currentChar === '\\' && index + 1 < source.length) {
      maskedChars.push(source[index + 1] === '\n' ? ' \n' : '  ')
      index += TWO_CHAR_TOKEN_LENGTH
      continue
    }
    if (currentChar === quoteChar) {
      maskedChars.push(quoteChar)
      return { text: maskedChars.join(''), nextIndex: index + 1 }
    }
    maskedChars.push(currentChar === '\n' ? '\n' : ' ')
    index += 1
  }
  return { text: maskedChars.join(''), nextIndex: index }
}

function maskTemplateLiteral(source, startIndex) {
  const maskedChars = ['`']
  let index = startIndex + 1
  while (index < source.length) {
    const currentChar = source[index]
    const nextChar = source[index + 1]
    if (currentChar === '\\' && index + 1 < source.length) {
      maskedChars.push(nextChar === '\n' ? ' \n' : '  ')
      index += TWO_CHAR_TOKEN_LENGTH
      continue
    }
    if (currentChar === '$' && nextChar === '{') {
      // Recurse into interpolation code so inner quotes/backticks do not desync the template.
      const exprResult = maskRange(source, index + TWO_CHAR_TOKEN_LENGTH, true)
      maskedChars.push('${', exprResult.text)
      index = exprResult.nextIndex
      continue
    }
    if (currentChar === '`') {
      maskedChars.push('`')
      return { text: maskedChars.join(''), nextIndex: index + 1 }
    }
    maskedChars.push(currentChar === '\n' ? '\n' : ' ')
    index += 1
  }
  return { text: maskedChars.join(''), nextIndex: index }
}

function maskRegexLiteral(source, startIndex) {
  const maskedChars = ['/']
  let index = startIndex + 1
  let isInCharClass = false
  while (index < source.length) {
    const currentChar = source[index]
    if (currentChar === '\\' && index + 1 < source.length) {
      maskedChars.push('  ')
      index += TWO_CHAR_TOKEN_LENGTH
      continue
    }
    if (currentChar === '[') isInCharClass = true
    else if (currentChar === ']') isInCharClass = false
    else if (currentChar === '/' && !isInCharClass) {
      maskedChars.push('/')
      return { text: maskedChars.join(''), nextIndex: index + 1 }
    }
    maskedChars.push(currentChar === '\n' ? '\n' : ' ')
    index += 1
  }
  return { text: maskedChars.join(''), nextIndex: index }
}

function maskComment(source, startIndex) {
  if (source[startIndex + 1] === '/') {
    let index = startIndex + TWO_CHAR_TOKEN_LENGTH
    while (index < source.length && source[index] !== '\n') index += 1
    return { text: ' '.repeat(index - startIndex), nextIndex: index }
  }
  const maskedChars = ['  ']
  let index = startIndex + TWO_CHAR_TOKEN_LENGTH
  while (index < source.length) {
    if (source[index] === '*' && source[index + 1] === '/') {
      maskedChars.push('  ')
      return { text: maskedChars.join(''), nextIndex: index + TWO_CHAR_TOKEN_LENGTH }
    }
    maskedChars.push(source[index] === '\n' ? '\n' : ' ')
    index += 1
  }
  return { text: maskedChars.join(''), nextIndex: index }
}

function maskNextToken(source, index) {
  const currentChar = source[index]
  const nextChar = source[index + 1]
  if (currentChar === '/' && (nextChar === '/' || nextChar === '*')) {
    return maskComment(source, index)
  }
  if (currentChar === "'" || currentChar === '"') {
    return maskQuotedLiteral(source, index, currentChar)
  }
  if (currentChar === '`') {
    return maskTemplateLiteral(source, index)
  }
  if (currentChar === '/' && isRegexLiteralStart(source, index)) {
    return maskRegexLiteral(source, index)
  }
  return null
}

function maskRange(source, startIndex, shouldStopAtBrace) {
  const chunks = []
  let index = startIndex
  let braceDepth = shouldStopAtBrace ? 1 : 0
  while (index < source.length) {
    const token = maskNextToken(source, index)
    if (token) {
      chunks.push(token.text)
      index = token.nextIndex
      continue
    }
    const currentChar = source[index]
    chunks.push(currentChar)
    index += 1
    if (shouldStopAtBrace && currentChar === '{') braceDepth += 1
    if (shouldStopAtBrace && currentChar === '}') {
      braceDepth -= 1
      if (braceDepth === 0) return { text: chunks.join(''), nextIndex: index }
    }
  }
  return { text: chunks.join(''), nextIndex: index }
}

/**
 * Blank comments and string/template/regex interiors while preserving exact
 * character offsets and line breaks so RegExp `d` indices map back to raw source.
 */
function maskCommentsAndLiterals(source) {
  return maskRange(source, 0, false).text
}

function sliceRawGroup(rawSource, match, groupIndex) {
  const [start, end] = match.indices[groupIndex]
  return rawSource.slice(start, end)
}

function findMatchingCloseParen(code, openParenIndex) {
  let parenDepth = 1
  for (let index = openParenIndex + 1; index < code.length; index += 1) {
    const currentChar = code[index]
    if (currentChar === '(') parenDepth += 1
    else if (currentChar === ')') {
      parenDepth -= 1
      if (parenDepth === 0) return index
    }
  }
  return NOT_FOUND_INDEX
}

function splitTopLevelParams(paramList) {
  const params = []
  let segmentStart = 0
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0
  let angleDepth = 0
  for (let index = 0; index < paramList.length; index += 1) {
    const currentChar = paramList[index]
    if (currentChar === '=' && paramList[index + 1] === '>') {
      index += 1
      continue
    }
    if (currentChar === '(') parenDepth += 1
    else if (currentChar === ')') parenDepth -= 1
    else if (currentChar === '{') braceDepth += 1
    else if (currentChar === '}') braceDepth -= 1
    else if (currentChar === '[') bracketDepth += 1
    else if (currentChar === ']') bracketDepth -= 1
    else if (currentChar === '<') angleDepth += 1
    else if (currentChar === '>' && angleDepth > 0) angleDepth -= 1
    else if (
      currentChar === ',' &&
      parenDepth === 0 &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      angleDepth === 0
    ) {
      params.push(paramList.slice(segmentStart, index))
      segmentStart = index + 1
    }
  }
  params.push(paramList.slice(segmentStart))
  return params
}

// ═══════════════════════════════════════════════════════════════════════════
// Workspace discovery & import extraction
// ═══════════════════════════════════════════════════════════════════════════

function resolvePackageLayer(pkgName, containerDir) {
  const knownLayer = CORE_PACKAGE_LAYERS.get(pkgName)
  if (knownLayer !== undefined) return knownLayer
  if (containerDir === PLUGINS_DIR || containerDir === APPS_DIR) return EXTENSION_LAYER
  return undefined
}

function discoverWorkspacePackages(rootDir) {
  const packages = []
  for (const containerDir of WORKSPACE_CONTAINER_DIRS) {
    const containerPath = path.join(rootDir, containerDir)
    if (!fs.existsSync(containerPath)) continue
    for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgDir = path.join(containerPath, entry.name)
      const manifestPath = path.join(pkgDir, MANIFEST_FILENAME)
      if (!fs.existsSync(manifestPath)) continue
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      packages.push({
        name: manifest.name,
        containerDir,
        dir: pkgDir,
        manifestPath,
        manifest,
        layer: resolvePackageLayer(manifest.name, containerDir),
      })
    }
  }
  return packages
}

function collectSourceFiles(dirPath, collected = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, collected)
      continue
    }
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      collected.push(fullPath)
    }
  }
  return collected
}

function extractImports(rawSource, maskedCode) {
  const imports = []
  for (const match of maskedCode.matchAll(FROM_IMPORT_PATTERN)) {
    imports.push({
      specifier: sliceRawGroup(rawSource, match, SPECIFIER_CAPTURE_GROUP),
      line: countLineNumber(rawSource, match.index),
      isTypeOnly: TYPE_ONLY_IMPORT_PATTERN.test(match[0]),
    })
  }
  for (const pattern of [SIDE_EFFECT_IMPORT_PATTERN, DYNAMIC_IMPORT_PATTERN]) {
    for (const match of maskedCode.matchAll(pattern)) {
      imports.push({
        specifier: sliceRawGroup(rawSource, match, SPECIFIER_CAPTURE_GROUP),
        line: countLineNumber(rawSource, match.index),
        isTypeOnly: false,
      })
    }
  }
  return imports
}

function parseWorkspaceSpecifier(specifier) {
  if (!specifier.startsWith(WORKSPACE_SCOPE)) return null
  const segments = specifier.split('/')
  const packageName = `${segments[0]}/${segments[1]}`
  const subpath =
    segments.length > SCOPED_PACKAGE_SEGMENTS
      ? `./${segments.slice(SCOPED_PACKAGE_SEGMENTS).join('/')}`
      : ROOT_EXPORT_KEY
  return { packageName, subpath }
}

function isCordisSpecifier(specifier) {
  return (
    specifier === CORDIS_PACKAGE ||
    specifier.startsWith(`${CORDIS_PACKAGE}/`) ||
    specifier.startsWith(CORDIS_SCOPE)
  )
}

function isPathInsideDir(targetPath, baseDir) {
  const relative = path.relative(baseDir, targetPath)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function formatRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join('/')
}

function addViolation(violations, rule, file, message) {
  violations.push({ rule, file, message })
}

function forEachDeclaredDependency(manifest, fields, callback) {
  for (const field of fields) {
    for (const depName of Object.keys(manifest[field] ?? {})) {
      callback(depName, field)
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Red line validators (1 through 6 + syntax)
// ═══════════════════════════════════════════════════════════════════════════

function checkPackageManifest(pkg, rootDir, violations) {
  const relManifest = formatRelPath(rootDir, pkg.manifestPath)
  if (pkg.manifest.type !== EXPECTED_MODULE_TYPE) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      relManifest,
      `${pkg.name} must declare "type": "${EXPECTED_MODULE_TYPE}"`,
    )
  }

  checkManifestCordisRule(pkg, relManifest, violations)
  checkManifestExportsRule(pkg, relManifest, violations)
  checkManifestBoundaryRules(pkg, relManifest, violations)
}

function checkManifestCordisRule(pkg, relManifest, violations) {
  if (pkg.name === KERNEL_PACKAGE) {
    const pinnedVersion = pkg.manifest.dependencies?.[CORDIS_PACKAGE]
    if (pinnedVersion !== CORDIS_EXACT_VERSION) {
      addViolation(
        violations,
        RULE_CODES.CORDIS_ISOLATION,
        relManifest,
        `${KERNEL_PACKAGE} must pin "${CORDIS_PACKAGE}" to exact "${CORDIS_EXACT_VERSION}"`,
      )
    }
    return
  }
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
    if (!isCordisSpecifier(depName)) return
    addViolation(
      violations,
      RULE_CODES.CORDIS_ISOLATION,
      relManifest,
      `${pkg.name} must not declare "${depName}" in ${field} (only ${KERNEL_PACKAGE} may depend on cordis)`,
    )
  })
}

function hasWildcardExportTarget(value) {
  if (typeof value === 'string') {
    return value.includes(WILDCARD_TOKEN) || value.startsWith(RAW_SRC_PREFIX)
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasWildcardExportTarget)
  }
  return false
}

function checkManifestExportsRule(pkg, relManifest, violations) {
  if (!LIBRARY_CONTAINER_DIRS.has(pkg.containerDir)) return
  const exportsField = pkg.manifest.exports
  const isValidExportsMap =
    exportsField !== null &&
    typeof exportsField === 'object' &&
    !Array.isArray(exportsField) &&
    Object.keys(exportsField).length > 0

  if (!isValidExportsMap) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      relManifest,
      `${pkg.name} must define an explicit non-empty "exports" whitelist`,
    )
    return
  }

  for (const [subpathKey, target] of Object.entries(exportsField)) {
    if (subpathKey.includes(WILDCARD_TOKEN) || hasWildcardExportTarget(target)) {
      addViolation(
        violations,
        RULE_CODES.PRIVATE_PATH_EXPORTS,
        relManifest,
        `${pkg.name} exports key "${subpathKey}" exposes wildcards or raw ${RAW_SRC_PREFIX} internals`,
      )
    }
  }
}

function checkManifestBoundaryRules(pkg, relManifest, violations) {
  if (pkg.name === WEBUI_PACKAGE) {
    forEachDeclaredDependency(pkg.manifest, HARD_DEPENDENCY_FIELDS, (depName, field) => {
      if (depName !== DATABASE_PACKAGE) return
      addViolation(
        violations,
        RULE_CODES.WEBUI_NO_DB,
        relManifest,
        `${WEBUI_PACKAGE} must not hard-depend on ${DATABASE_PACKAGE} in ${field}`,
      )
    })
    return
  }

  if (pkg.name === WEBUI_CLIENT_PACKAGE) {
    forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
      if (!depName.startsWith(WORKSPACE_SCOPE)) return
      const isAllowedDevTypes = depName === WEBUI_PACKAGE && field === DEV_DEPENDENCIES_FIELD
      if (isAllowedDevTypes) return
      addViolation(
        violations,
        RULE_CODES.LAYER_CYCLE,
        relManifest,
        `${WEBUI_CLIENT_PACKAGE} must not depend on server package ${depName} in ${field}`,
      )
    })
    return
  }

  if (pkg.name !== AGENT_PACKAGE) return
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
    if (!AGENT_FORBIDDEN_TARGETS.has(depName)) return
    addViolation(
      violations,
      RULE_CODES.AGENT_NO_PLATFORM,
      relManifest,
      `${AGENT_PACKAGE} must not depend on ${depName} in ${field}`,
    )
  })
}

function isLayerDirectionAllowed(sourcePkg, targetPkg) {
  if (sourcePkg.name === WEBUI_CLIENT_PACKAGE) return true
  if (
    sourcePkg.containerDir === PLUGINS_DIR &&
    (PLUGIN_FORBIDDEN_TARGETS.has(targetPkg.name) || targetPkg.containerDir === APPS_DIR)
  ) {
    return false
  }
  if (
    sourcePkg.layer === undefined ||
    targetPkg.layer === undefined ||
    sourcePkg.layer > targetPkg.layer
  ) {
    return true
  }
  if (sourcePkg.layer < targetPkg.layer) return false
  // Same-layer exceptions: webui hosts webui-client static assets; starter composes L6 CLI/plugins.
  return (
    (sourcePkg.name === WEBUI_PACKAGE && targetPkg.name === WEBUI_CLIENT_PACKAGE) ||
    sourcePkg.name === STARTER_PACKAGE
  )
}

function checkPrivateSubpathExport(relFile, line, specifier, subpath, targetPkg, violations) {
  if (PRIVATE_SUBPATH_PREFIXES.some((prefix) => subpath.startsWith(prefix))) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      `${relFile}:${line}`,
      `Forbidden private internal path import "${specifier}"`,
    )
    return
  }
  const exportsField = targetPkg?.manifest.exports
  if (subpath === ROOT_EXPORT_KEY || typeof exportsField !== 'object' || exportsField === null) {
    return
  }
  if (!Object.hasOwn(exportsField, subpath)) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      `${relFile}:${line}`,
      `Subpath "${subpath}" is not exported by ${targetPkg.name}`,
    )
  }
}

function checkWorkspaceImport(pkg, relFile, importEntry, packageByName, violations) {
  const { specifier, line, isTypeOnly } = importEntry
  if (isCordisSpecifier(specifier) && pkg.name !== KERNEL_PACKAGE) {
    addViolation(
      violations,
      RULE_CODES.CORDIS_ISOLATION,
      `${relFile}:${line}`,
      `${pkg.name} must not import "${specifier}" directly; import from ${KERNEL_PACKAGE}`,
    )
    return null
  }

  const parsed = parseWorkspaceSpecifier(specifier)
  if (!parsed) return null

  const { packageName: targetName, subpath } = parsed
  if (pkg.name === AGENT_PACKAGE && AGENT_FORBIDDEN_TARGETS.has(targetName)) {
    addViolation(
      violations,
      RULE_CODES.AGENT_NO_PLATFORM,
      `${relFile}:${line}`,
      `${AGENT_PACKAGE} must not import "${specifier}"`,
    )
  }
  if (pkg.name === WEBUI_PACKAGE && targetName === DATABASE_PACKAGE && !isTypeOnly) {
    addViolation(
      violations,
      RULE_CODES.WEBUI_NO_DB,
      `${relFile}:${line}`,
      `${WEBUI_PACKAGE} must not value-import ${DATABASE_PACKAGE}; probe via ctx.get('db', true)`,
    )
  }

  const isTypeOnlyContracts =
    targetName === WEBUI_PACKAGE && subpath === WEBUI_CONTRACTS_SUBPATH && isTypeOnly
  if (pkg.name === WEBUI_CLIENT_PACKAGE && !isTypeOnlyContracts) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      `${relFile}:${line}`,
      `${WEBUI_CLIENT_PACKAGE} must not import "${specifier}" (only type-only ${WEBUI_PACKAGE}/contracts is allowed)`,
    )
  }

  checkPrivateSubpathExport(
    relFile,
    line,
    specifier,
    subpath,
    packageByName.get(targetName),
    violations,
  )
  return targetName
}

function checkRelativeEscape(pkg, filePath, relFile, importEntry, violations) {
  if (!importEntry.specifier.startsWith('.')) return
  const resolved = path.resolve(path.dirname(filePath), importEntry.specifier)
  if (isPathInsideDir(resolved, pkg.dir)) return
  addViolation(
    violations,
    RULE_CODES.PRIVATE_PATH_EXPORTS,
    `${relFile}:${importEntry.line}`,
    `Relative import "${importEntry.specifier}" escapes package root ${pkg.name}`,
  )
}

function checkWebuiInjectDb(pkg, relFile, rawSource, maskedCode, violations) {
  if (pkg.name !== WEBUI_PACKAGE) return
  for (const check of WEBUI_INJECT_DB_CHECKS) {
    for (const match of maskedCode.matchAll(check.clausePattern)) {
      const injectClause = sliceRawGroup(rawSource, match, CLAUSE_CAPTURE_GROUP)
      if (!check.dbPattern.test(injectClause)) continue
      addViolation(
        violations,
        RULE_CODES.WEBUI_NO_DB,
        `${relFile}:${countLineNumber(rawSource, match.index)}`,
        `${WEBUI_PACKAGE} must not include 'db' in ${check.label}`,
      )
    }
  }
}

function checkTableOwnership(pkg, relFile, rawSource, maskedCode, violations) {
  for (const match of maskedCode.matchAll(TABLE_WRITE_PATTERN)) {
    const tableName = sliceRawGroup(rawSource, match, SPECIFIER_CAPTURE_GROUP)
    const owner = TABLE_WRITER_OWNERS.get(tableName)
    if (!owner || owner === pkg.name) continue
    addViolation(
      violations,
      RULE_CODES.TABLE_SINGLE_WRITER,
      `${relFile}:${countLineNumber(rawSource, match.index)}`,
      `${pkg.name} must not write table "${tableName}" (sole writer: ${owner})`,
    )
  }
}

function runDirectSyntaxChecks(checks, relFile, rawSource, maskedCode, violations) {
  for (const check of checks) {
    for (const match of maskedCode.matchAll(check.pattern)) {
      addViolation(
        violations,
        RULE_CODES.FORBIDDEN_SYNTAX,
        `${relFile}:${countLineNumber(rawSource, match.index)}`,
        check.formatMessage(match[0].trim()),
      )
    }
  }
}

function checkConstructorParamProperties(relFile, rawSource, maskedCode, violations) {
  for (const match of maskedCode.matchAll(CONSTRUCTOR_OPEN_PATTERN)) {
    const openParenIndex = match.index + match[0].length - 1
    const closeParenIndex = findMatchingCloseParen(maskedCode, openParenIndex)
    if (closeParenIndex === NOT_FOUND_INDEX) continue
    const paramBody = maskedCode.slice(openParenIndex + 1, closeParenIndex)
    const hasParamProperty = splitTopLevelParams(paramBody).some((param) =>
      PARAM_PROPERTY_PREFIX_PATTERN.test(param),
    )
    if (!hasParamProperty) continue
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${countLineNumber(rawSource, match.index)}`,
      'Forbidden constructor parameter property (violates erasableSyntaxOnly)',
    )
  }
}

function checkForbiddenSyntax(filePath, relFile, rawSource, maskedCode, violations) {
  runDirectSyntaxChecks(UNIVERSAL_SYNTAX_CHECKS, relFile, rawSource, maskedCode, violations)
  for (const match of maskedCode.matchAll(WILDCARD_EVENT_PATTERN)) {
    const eventName = sliceRawGroup(rawSource, match, SPECIFIER_CAPTURE_GROUP)
    if (!eventName.includes(WILDCARD_TOKEN)) continue
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${countLineNumber(rawSource, match.index)}`,
      `Forbidden wildcard event subscription "${eventName}"`,
    )
  }

  if (!TYPESCRIPT_EXTENSIONS.has(path.extname(filePath))) return
  runDirectSyntaxChecks(TS_ONLY_SYNTAX_CHECKS, relFile, rawSource, maskedCode, violations)
  checkConstructorParamProperties(relFile, rawSource, maskedCode, violations)
}

// ═══════════════════════════════════════════════════════════════════════════
// Graph construction & cycle detection
// ═══════════════════════════════════════════════════════════════════════════

function recordDependencyEdge(
  graph,
  sourcePkg,
  targetName,
  originLabel,
  packageByName,
  violations,
) {
  const targetPkg = targetName === sourcePkg.name ? undefined : packageByName.get(targetName)
  if (!targetPkg) return

  const edges = graph.get(sourcePkg.name)
  if (!edges.has(targetName)) {
    edges.set(targetName, originLabel)
  }

  if (!isLayerDirectionAllowed(sourcePkg, targetPkg)) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      originLabel,
      `Layer violation: ${sourcePkg.name} (L${sourcePkg.layer}) cannot depend on ${targetPkg.name} (L${targetPkg.layer})`,
    )
  }
}

function recordManifestEdges(pkg, relManifest, packageByName, graph, violations) {
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName) => {
    recordDependencyEdge(graph, pkg, depName, relManifest, packageByName, violations)
  })
}

function reportCycle(activeStack, neighborName, origin, reportedCycles, violations) {
  const cycleStart = activeStack.indexOf(neighborName)
  const cyclePath = [...activeStack.slice(cycleStart), neighborName].join(' -> ')
  if (reportedCycles.has(cyclePath)) return
  reportedCycles.add(cyclePath)
  addViolation(
    violations,
    RULE_CODES.LAYER_CYCLE,
    origin,
    `Circular package dependency detected: ${cyclePath}`,
  )
}

function detectDependencyCycles(graph, violations) {
  const visiting = new Set()
  const visited = new Set()
  const activeStack = []
  const reportedCycles = new Set()

  function walk(nodeName) {
    visiting.add(nodeName)
    activeStack.push(nodeName)
    for (const [neighborName, origin] of graph.get(nodeName)) {
      if (visiting.has(neighborName)) {
        reportCycle(activeStack, neighborName, origin, reportedCycles, violations)
        continue
      }
      if (!visited.has(neighborName)) walk(neighborName)
    }
    activeStack.pop()
    visiting.delete(nodeName)
    visited.add(nodeName)
  }

  for (const nodeName of graph.keys()) {
    if (!visited.has(nodeName)) walk(nodeName)
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Orchestration & CLI entrypoint
// ═══════════════════════════════════════════════════════════════════════════

function auditPackageSources(pkg, rootDir, packageByName, graph, violations) {
  const sourceFiles = collectSourceFiles(pkg.dir)
  for (const filePath of sourceFiles) {
    const relFile = formatRelPath(rootDir, filePath)
    const rawSource = fs.readFileSync(filePath, 'utf8')
    const maskedCode = maskCommentsAndLiterals(rawSource)
    const isTestFile = TEST_PATH_PATTERN.test(relFile)

    for (const importEntry of extractImports(rawSource, maskedCode)) {
      checkRelativeEscape(pkg, filePath, relFile, importEntry, violations)
      const targetName = checkWorkspaceImport(pkg, relFile, importEntry, packageByName, violations)
      if (targetName) {
        recordDependencyEdge(
          graph,
          pkg,
          targetName,
          `${relFile}:${importEntry.line}`,
          packageByName,
          violations,
        )
      }
    }

    if (!isTestFile) {
      checkWebuiInjectDb(pkg, relFile, rawSource, maskedCode, violations)
      checkTableOwnership(pkg, relFile, rawSource, maskedCode, violations)
    }
    checkForbiddenSyntax(filePath, relFile, rawSource, maskedCode, violations)
  }
  return sourceFiles.length
}

/**
 * Audit a workspace directory against all 6 dependency red lines and erasable-TS syntax rules.
 *
 * @param {string} rootDir - Absolute path to the repository root to inspect.
 * @returns {{ packageCount: number, fileCount: number, violations: Array<{ rule: string, file: string, message: string }> }}
 */
export function auditRepository(rootDir = DEFAULT_REPO_ROOT) {
  const packages = discoverWorkspacePackages(rootDir)
  const packageByName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  const graph = new Map(packages.map((pkg) => [pkg.name, new Map()]))
  const violations = []
  let fileCount = 0

  for (const pkg of packages) {
    const relManifest = formatRelPath(rootDir, pkg.manifestPath)
    checkPackageManifest(pkg, rootDir, violations)
    recordManifestEdges(pkg, relManifest, packageByName, graph, violations)
    fileCount += auditPackageSources(pkg, rootDir, packageByName, graph, violations)
  }

  detectDependencyCycles(graph, violations)
  return { packageCount: packages.length, fileCount, violations }
}

function parseRootArg(argv) {
  const flagIndex = argv.indexOf(ROOT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_REPO_ROOT
  }
  return path.resolve(argv[flagIndex + 1])
}

function printAuditReport(result) {
  console.log(
    `[check:deps] Scanned ${result.packageCount} package(s), ${result.fileCount} source file(s).`,
  )
  if (result.violations.length === 0) {
    console.log('[check:deps] PASS: 0 dependency or syntax violations found.')
    return
  }
  console.error(`[check:deps] FAIL: ${result.violations.length} violation(s) found:`)
  for (const violation of result.violations) {
    console.error(`  [${violation.rule}] ${violation.file} - ${violation.message}`)
  }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const targetRoot = parseRootArg(process.argv.slice(CLI_ARGS_OFFSET))
  const result = auditRepository(targetRoot)
  printAuditReport(result)
  process.exit(result.violations.length === 0 ? EXIT_OK : EXIT_VIOLATION)
}
