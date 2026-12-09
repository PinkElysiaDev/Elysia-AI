#!/usr/bin/env node
/**
 * Generate the authoritative Draft 2020-12 JSON Schema artifact for `elysia.config.json`
 * from `ElysiaRootConfigSchema` (`packages/kernel/schemas/elysia.config.schema.json`).
 *
 * Uses Node 24 native TypeScript type stripping so it runs both standalone and as the
 * post-build step of `@elysia-ai/kernel`.
 *
 * Usage:
 *   node packages/kernel/scripts/generate-schema.mjs
 */

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ElysiaRootConfigSchema } from '../src/config/schema.ts'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const KERNEL_PACKAGE_DIR = path.resolve(SCRIPT_DIR, '..')
const DEFAULT_OUTPUT_PATH = path.join(KERNEL_PACKAGE_DIR, 'schemas', 'elysia.config.schema.json')
const CLI_ARGS_OFFSET = 2
const OUTPUT_FLAG = '--output'
const NOT_FOUND_INDEX = -1

const JSON_SCHEMA_TARGET = 'draft-2020-12'
const JSON_SCHEMA_TITLE = 'Elysia-AI Root Configuration'
const JSON_SCHEMA_DESCRIPTION =
  'Authoritative strict JSON Schema (Draft 2020-12) for elysia.config.json.'
const UTF8_ENCODING = 'utf8'
const BIOME_INDENT_SPACES = 2
const BIOME_LINE_WIDTH = 100
const COMMA_SPACE = ', '
const COLON_SPACE = ': '

function formatCompactArray(items) {
  if (items.length === 0) return '[]'
  const parts = []
  for (const item of items) {
    const compact = formatCompactValue(item)
    if (compact === null) return null
    parts.push(compact)
  }
  return `[${parts.join(COMMA_SPACE)}]`
}

function formatCompactObject(record) {
  const entries = Object.entries(record)
  if (entries.length === 0) return '{}'
  const parts = []
  for (const [key, value] of entries) {
    const compact = formatCompactValue(value)
    if (compact === null) return null
    parts.push(`${JSON.stringify(key)}${COLON_SPACE}${compact}`)
  }
  return `{ ${parts.join(COMMA_SPACE)} }`
}

function formatCompactValue(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return formatCompactArray(value)
  }
  return formatCompactObject(value)
}

function formatExpandedArray(items, indentLevel) {
  const childIndent = ' '.repeat((indentLevel + 1) * BIOME_INDENT_SPACES)
  const closingIndent = ' '.repeat(indentLevel * BIOME_INDENT_SPACES)
  const lastIndex = items.length - 1
  const lines = items.map((item, index) => {
    const trailingWidth = index < lastIndex ? 1 : 0
    const formatted = formatBiomeJsonValue(
      item,
      indentLevel + 1,
      childIndent.length + trailingWidth,
    )
    return `${childIndent}${formatted}`
  })
  return `[\n${lines.join(',\n')}\n${closingIndent}]`
}

function formatExpandedObject(record, indentLevel) {
  const childIndent = ' '.repeat((indentLevel + 1) * BIOME_INDENT_SPACES)
  const closingIndent = ' '.repeat(indentLevel * BIOME_INDENT_SPACES)
  const entries = Object.entries(record)
  const lastIndex = entries.length - 1
  const lines = entries.map(([key, value], index) => {
    const prefix = `${childIndent}${JSON.stringify(key)}${COLON_SPACE}`
    const trailingWidth = index < lastIndex ? 1 : 0
    const formatted = formatBiomeJsonValue(value, indentLevel + 1, prefix.length + trailingWidth)
    return `${prefix}${formatted}`
  })
  return `{\n${lines.join(',\n')}\n${closingIndent}}`
}

function formatBiomeJsonValue(value, indentLevel, currentLinePrefixWidth) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  const compact = formatCompactValue(value)
  if (compact !== null && currentLinePrefixWidth + compact.length <= BIOME_LINE_WIDTH) {
    return compact
  }
  if (Array.isArray(value)) {
    return formatExpandedArray(value, indentLevel)
  }
  return formatExpandedObject(value, indentLevel)
}

/**
 * Build the Draft 2020-12 JSON Schema object for {@link ElysiaRootConfigSchema}.
 *
 * Uses `io: 'input'` so fields with `.default(...)` or `.prefault({})` remain optional
 * for human-authored `elysia.config.json` files while preserving defaults and `additionalProperties: false`.
 *
 * @returns Draft 2020-12 JSON Schema record ready for serialization.
 */
export function buildRootConfigJsonSchema() {
  const generated = z.toJSONSchema(ElysiaRootConfigSchema, {
    target: JSON_SCHEMA_TARGET,
    unrepresentable: 'any',
    io: 'input',
  })
  const { $schema, ...rest } = generated
  return {
    $schema,
    title: JSON_SCHEMA_TITLE,
    description: JSON_SCHEMA_DESCRIPTION,
    ...rest,
  }
}

/**
 * Serialize and write the root configuration JSON Schema artifact to `outputPath`.
 *
 * @param {string} [outputPath] - Destination file path (defaults to `packages/kernel/schemas/elysia.config.schema.json`).
 * @returns {Promise<{ readonly outputPath: string; readonly schema: Record<string, unknown> }>}
 */
export async function generateRootConfigSchemaArtifact(outputPath = DEFAULT_OUTPUT_PATH) {
  const schema = buildRootConfigJsonSchema()
  const serialized = `${formatBiomeJsonValue(schema, 0, 0)}\n`
  await mkdir(path.dirname(outputPath), { recursive: true })
  await writeFile(outputPath, serialized, UTF8_ENCODING)
  return { outputPath, schema }
}

function parseOutputPathArg(argv) {
  const flagIndex = argv.indexOf(OUTPUT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_OUTPUT_PATH
  }
  return path.resolve(argv[flagIndex + 1])
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const targetPath = parseOutputPathArg(process.argv.slice(CLI_ARGS_OFFSET))
  const { outputPath } = await generateRootConfigSchemaArtifact(targetPath)
  console.log(`[kernel:schema] Generated ${path.relative(KERNEL_PACKAGE_DIR, outputPath)}`)
}
