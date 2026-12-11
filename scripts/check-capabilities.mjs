#!/usr/bin/env node
/**
 * Static AST capability consistency auditor (`check:capabilities`).
 *
 * Prevents fail-closed `UNKNOWN_CAPABILITY` regressions (such as `R2-N8`) by verifying that
 * every statically declared capability inside `requiredCapabilities: [...]` across all
 * workspace `packages/` and `plugins/` source files has a corresponding registration via
 * `registerCapability(...)`, a capability spec catalog (`{ id, defaultTier }`), or a
 * `commands.register({ requiredCapabilities, defaultTier })` entry.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROOT_FLAG = '--root'
const NOT_FOUND_INDEX = -1
const CLI_ARGS_OFFSET = 2
const FIRST_LINE_OFFSET = 1
const EXIT_OK = 0
const EXIT_VIOLATION = 1

const SCAN_ROOT_DIRS = ['packages', 'plugins']
const SOURCE_DIR_NAME = 'src'
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts'])
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage'])
const REQUIRED_CAPABILITIES_PROP = 'requiredCapabilities'
const DEFAULT_TIER_PROP = 'defaultTier'
const ID_PROP = 'id'
const REGISTER_CAPABILITY_METHOD = 'registerCapability'

export const CAPABILITY_RULE_CODE = 'CAPABILITY/unregistered'

function formatRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/')
}

function getNodeLine(sourceFile, node) {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + FIRST_LINE_OFFSET
  )
}

function unwrapExpression(node) {
  let cursor = node
  while (
    ts.isParenthesizedExpression(cursor) ||
    ts.isAsExpression(cursor) ||
    ts.isSatisfiesExpression(cursor) ||
    ts.isTypeAssertionExpression(cursor) ||
    ts.isNonNullExpression(cursor)
  ) {
    cursor = cursor.expression
  }
  return cursor
}

function collectSourceFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(fullPath)
    }
  }
  return out
}

function discoverPackageSourceFiles(rootDir) {
  const files = []
  for (const container of SCAN_ROOT_DIRS) {
    const containerPath = path.join(rootDir, container)
    if (!fs.existsSync(containerPath)) continue
    for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const srcDir = path.join(containerPath, entry.name, SOURCE_DIR_NAME)
      collectSourceFiles(srcDir, files)
    }
  }
  return files
}

function getPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text
  if (ts.isNoSubstitutionTemplateLiteral(nameNode)) return nameNode.text
  return null
}

function tryEvalString(expr, localConsts, globalConsts, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text
    for (const span of node.templateSpans) {
      const part = tryEvalString(span.expression, localConsts, globalConsts, visited)
      if (part === null) return null
      text += part + span.literal.text
    }
    return text
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvalString(node.left, localConsts, globalConsts, visited)
    const right = tryEvalString(node.right, localConsts, globalConsts, visited)
    return left !== null && right !== null ? left + right : null
  }
  if (ts.isIdentifier(node)) {
    if (visited.has(node.text)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(node.text)
    const localExpr = localConsts.get(node.text)
    if (localExpr !== undefined) {
      return tryEvalString(localExpr, localConsts, globalConsts, nextVisited)
    }
    return globalConsts.get(node.text) ?? null
  }
  return null
}

function collectFileStringConstNodes(sourceFile) {
  const consts = new Map()
  const visit = (node) => {
    if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0
      if (isConst) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            consts.set(decl.name.text, decl.initializer)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return consts
}

function resolveGlobalStringConsts(parsedFiles) {
  const globalConsts = new Map()
  const maxPasses = 4
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false
    for (const { localConsts } of parsedFiles) {
      for (const [name, expr] of localConsts.entries()) {
        if (globalConsts.has(name)) continue
        const resolved = tryEvalString(expr, localConsts, globalConsts)
        if (resolved !== null) {
          globalConsts.set(name, resolved)
          changed = true
        }
      }
    }
    if (!changed) break
  }
  return globalConsts
}

function readObjectProps(objLiteral) {
  const props = new Map()
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name)
      if (key !== null) props.set(key, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      props.set(prop.name.text, prop.name)
    }
  }
  return props
}

function extractStaticCapabilityList(expr, localConsts, globalConsts) {
  const target = unwrapExpression(expr)
  let arrayNode = null
  if (ts.isArrayLiteralExpression(target)) {
    arrayNode = target
  } else if (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    target.expression.name.text === 'freeze' &&
    target.arguments[0] &&
    ts.isArrayLiteralExpression(unwrapExpression(target.arguments[0]))
  ) {
    arrayNode = unwrapExpression(target.arguments[0])
  }
  if (arrayNode === null) return []

  const results = []
  for (const element of arrayNode.elements) {
    const val = tryEvalString(element, localConsts, globalConsts)
    if (val !== null && val.length > 0) {
      results.push(val)
    }
  }
  return results
}

function collectCapabilitiesFromFile(parsedFile, globalConsts, required, registered) {
  const { sourceFile, relFile, localConsts } = parsedFile
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression)
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === REGISTER_CAPABILITY_METHOD &&
        node.arguments[0]
      ) {
        const arg = unwrapExpression(node.arguments[0])
        if (ts.isObjectLiteralExpression(arg)) {
          const idExpr = readObjectProps(arg).get(ID_PROP)
          const idVal = idExpr ? tryEvalString(idExpr, localConsts, globalConsts) : null
          if (idVal !== null) registered.add(idVal)
        }
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const props = readObjectProps(node)
      const idExpr = props.get(ID_PROP)
      const defaultTierExpr = props.get(DEFAULT_TIER_PROP)
      const requiredCapsExpr = props.get(REQUIRED_CAPABILITIES_PROP)

      if (idExpr !== undefined && defaultTierExpr !== undefined) {
        const idVal = tryEvalString(idExpr, localConsts, globalConsts)
        if (idVal !== null && idVal.length > 0) {
          registered.add(idVal)
        }
      }

      if (requiredCapsExpr !== undefined) {
        const caps = extractStaticCapabilityList(requiredCapsExpr, localConsts, globalConsts)
        const line = getNodeLine(sourceFile, requiredCapsExpr)
        for (const cap of caps) {
          required.push({ capability: cap, file: relFile, line })
          if (defaultTierExpr !== undefined) {
            registered.add(cap)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
}

/**
 * Audit static `requiredCapabilities` declarations against registered capability specs.
 *
 * @param {string} [rootDir] - Absolute repository root path.
 * @returns {{ fileCount: number, requiredCount: number, registeredCount: number, violations: Array<{ rule: string, file: string, message: string }> }}
 */
export function auditCapabilities(rootDir = DEFAULT_REPO_ROOT) {
  const files = discoverPackageSourceFiles(rootDir)
  const parsedFiles = files.map((filePath) => {
    const raw = fs.readFileSync(filePath, 'utf8')
    const sourceFile = ts.createSourceFile(
      filePath,
      raw,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    return {
      filePath,
      relFile: formatRelPath(rootDir, filePath),
      sourceFile,
      localConsts: collectFileStringConstNodes(sourceFile),
    }
  })

  const globalConsts = resolveGlobalStringConsts(parsedFiles)
  const required = []
  const registered = new Set()

  for (const parsedFile of parsedFiles) {
    collectCapabilitiesFromFile(parsedFile, globalConsts, required, registered)
  }

  const violations = []
  const seen = new Set()
  for (const req of required) {
    if (registered.has(req.capability)) continue
    const dedupeKey = `${req.file}:${req.line}:${req.capability}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    violations.push({
      rule: CAPABILITY_RULE_CODE,
      file: `${req.file}:${req.line}`,
      message: `Required capability "${req.capability}" is never registered via registerCapability() or a tiered command`,
    })
  }

  return {
    fileCount: parsedFiles.length,
    requiredCount: required.length,
    registeredCount: registered.size,
    violations,
  }
}

function parseRootArg(argv) {
  const flagIndex = argv.indexOf(ROOT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_REPO_ROOT
  }
  return path.resolve(argv[flagIndex + 1])
}

/**
 * Execute the static capability audit CLI and print a concise pass/fail report.
 *
 * @param {readonly string[]} [argv] - CLI arguments (defaults to `process.argv.slice(2)`).
 * @returns {number} Exit code (`0` on pass, `1` on violations).
 */
export function runCheckCapabilitiesCli(argv = process.argv.slice(CLI_ARGS_OFFSET)) {
  const targetRoot = parseRootArg(argv)
  const result = auditCapabilities(targetRoot)
  console.log(
    `[check:capabilities] Scanned ${result.fileCount} source file(s), ${result.requiredCount} required reference(s), ${result.registeredCount} registered capability ID(s).`,
  )
  if (result.violations.length === 0) {
    console.log('[check:capabilities] PASS: 0 unregistered static capabilities found.')
    return EXIT_OK
  }
  console.error(`[check:capabilities] FAIL: ${result.violations.length} violation(s) found:`)
  for (const violation of result.violations) {
    console.error(`  [${violation.rule}] ${violation.file} - ${violation.message}`)
  }
  return EXIT_VIOLATION
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runCheckCapabilitiesCli())
}
