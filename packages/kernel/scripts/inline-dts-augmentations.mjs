#!/usr/bin/env node
/**
 * Post-process `@elysia-ai/kernel`'s bundled declaration file (`dist/index.d.ts`) to unwrap
 * internal `declare module 'cordis'` and `declare module './context.ts'` augmentations into
 * top-level merged declarations.
 *
 * Why this is needed:
 * `tsdown` / `rolldown-plugin-dts` bundles patched `cordis` JS and resolves its `.d.ts` types
 * into `@elysia-ai/kernel/dist/index.d.ts`, but preserves module-augmentation wrappers emitted
 * by Cordis internals (`declare module './context.ts'`) and the kernel facade (`declare module 'cordis'`).
 * Consumers outside this monorepo (such as `Elysia-Plugins` and `Elysia-Vtuber`) do not install
 * `cordis`, so those wrappers must be flattened into top-level declarations inside `@elysia-ai/kernel`.
 *
 * Usage:
 *   node packages/kernel/scripts/inline-dts-augmentations.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const KERNEL_PACKAGE_DIR = path.resolve(SCRIPT_DIR, '..')
const DEFAULT_DTS_PATH = path.join(KERNEL_PACKAGE_DIR, 'dist', 'index.d.ts')
const DEFAULT_JS_PATH = path.join(KERNEL_PACKAGE_DIR, 'dist', 'index.js')
const BUNDLED_NOTICE_BANNER =
  '/*! @elysia-ai/kernel (Apache-2.0) | Bundles cordis & cosmokit (MIT, Copyright Shigma) and @standard-schema/spec (MIT). See THIRD_PARTY_NOTICES.md. */\n'

const INLINE_MODULE_SPECIFIERS = new Set(['cordis', './context.ts'])
const TWO_SPACE_INDENT_PATTERN = /^ {2}/gm
const UTF8_ENCODING = 'utf8'
const EXPORT_KEYWORD_PREFIX = 'export '

function hasModifierKind(node, kind) {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
  return modifiers?.some((modifier) => modifier.kind === kind) ?? false
}

function collectTopLevelExportedInterfaceNames(sourceFile) {
  const exportedNames = new Set()
  for (const statement of sourceFile.statements) {
    if (
      ts.isInterfaceDeclaration(statement) &&
      hasModifierKind(statement, ts.SyntaxKind.ExportKeyword)
    ) {
      exportedNames.add(statement.name.text)
    }
  }
  return exportedNames
}

function unwrapModuleStatement(statement, source, topLevelExportedInterfaces) {
  const start = statement.getStart(sourceFileForStatement(statement))
  const end = statement.getEnd()
  const rawText = source.slice(start, end).replace(TWO_SPACE_INDENT_PATTERN, '')
  const needsExportKeyword =
    ts.isInterfaceDeclaration(statement) &&
    topLevelExportedInterfaces.has(statement.name.text) &&
    !hasModifierKind(statement, ts.SyntaxKind.ExportKeyword)
  return needsExportKeyword ? `${EXPORT_KEYWORD_PREFIX}${rawText}` : rawText
}

function sourceFileForStatement(statement) {
  return statement.getSourceFile()
}

function buildUnwrappedBlock(moduleDecl, source, topLevelExportedInterfaces) {
  if (moduleDecl.body === undefined || !ts.isModuleBlock(moduleDecl.body)) {
    return ''
  }
  const unwrappedStatements = moduleDecl.body.statements.map((statement) =>
    unwrapModuleStatement(statement, source, topLevelExportedInterfaces),
  )
  return unwrappedStatements.join('\n')
}

/**
 * Unwrap bundled Cordis module augmentations inside `dtsPath` in place.
 *
 * @param {string} [dtsPath] - Path to `@elysia-ai/kernel/dist/index.d.ts`.
 * @returns {{ readonly unwrappedBlockCount: number; readonly dtsPath: string }}
 */
export function inlineBundledDtsAugmentations(dtsPath = DEFAULT_DTS_PATH) {
  const source = fs.readFileSync(dtsPath, UTF8_ENCODING)
  const sourceFile = ts.createSourceFile(dtsPath, source, ts.ScriptTarget.Latest, true)
  const topLevelExportedInterfaces = collectTopLevelExportedInterfaceNames(sourceFile)

  const replacements = []
  for (const statement of sourceFile.statements) {
    if (!ts.isModuleDeclaration(statement) || !ts.isStringLiteral(statement.name)) {
      continue
    }
    if (!INLINE_MODULE_SPECIFIERS.has(statement.name.text)) {
      continue
    }
    replacements.push({
      start: statement.getStart(sourceFile),
      end: statement.getEnd(),
      text: buildUnwrappedBlock(statement, source, topLevelExportedInterfaces),
    })
  }

  if (replacements.length === 0) {
    return { unwrappedBlockCount: 0, dtsPath }
  }

  let updated = source
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const edit = replacements[index]
    updated = `${updated.slice(0, edit.start)}${edit.text}${updated.slice(edit.end)}`
  }

  fs.writeFileSync(dtsPath, updated, UTF8_ENCODING)
  return { unwrappedBlockCount: replacements.length, dtsPath }
}

/**
 * Ensure the bundled `@elysia-ai/kernel` ESM/declaration artifact retains an explicit MIT third-party license header.
 *
 * @param {string} [artifactPath] - Path to `@elysia-ai/kernel/dist/index.js` or `dist/index.d.ts`.
 * @returns {boolean} `true` if the banner was prepended, `false` if already present.
 */
export function ensureBundledNoticeBanner(artifactPath = DEFAULT_JS_PATH) {
  if (!fs.existsSync(artifactPath)) return false
  const source = fs.readFileSync(artifactPath, UTF8_ENCODING)
  if (source.startsWith(BUNDLED_NOTICE_BANNER)) return false
  fs.writeFileSync(artifactPath, `${BUNDLED_NOTICE_BANNER}${source}`, UTF8_ENCODING)
  return true
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const result = inlineBundledDtsAugmentations(DEFAULT_DTS_PATH)
  ensureBundledNoticeBanner(DEFAULT_JS_PATH)
  ensureBundledNoticeBanner(DEFAULT_DTS_PATH)
  console.log(
    `[kernel:dts] Unwrapped ${result.unwrappedBlockCount} bundled module augmentation block(s) in ${path.relative(KERNEL_PACKAGE_DIR, result.dtsPath)}`,
  )
}
