import { z } from 'zod'
import { toJsonPointer } from '../config/parser.ts'
import { collectSchemaSecretPaths } from '../config/schema.ts'
import { type ConfigValidationIssue, HotReloadLevel } from '../config/types.ts'
import {
  type ProjectedConfigSchema,
  type UiFormAction,
  UiFormActionSchema,
  type UiGroupSpec,
  UiGroupSpecSchema,
  type UiPresetSpec,
  UiPresetSpecSchema,
} from './ui-meta.ts'

const DEFAULT_VALIDATION_FILE_PATH = '<plugin-config>'
const DEFAULT_VALIDATION_LINE = 1
const DEFAULT_VALIDATION_COLUMN = 1
const JSON_SCHEMA_DRAFT_TARGET = 'draft-2020-12' as const
const JSON_SCHEMA_IO_INPUT = 'input' as const
const JSON_SCHEMA_UNREPRESENTABLE = 'any' as const
const RELOAD_TIER_META_KEY = 'reloadTier'
const VALID_RELOAD_TIERS: ReadonlySet<string> = new Set(Object.values(HotReloadLevel))

function readSchemaMetaRecord(schema: z.ZodType): Readonly<Record<string, unknown>> | null {
  const metaFn = (schema as { readonly meta?: () => unknown }).meta
  if (typeof metaFn !== 'function') return null
  const rawMeta = metaFn.call(schema)
  if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    return rawMeta as Readonly<Record<string, unknown>>
  }
  return null
}

function collectReloadTiersFromJsonSchema(
  node: unknown,
  pathSegments: readonly string[],
  out: Record<string, HotReloadLevel>,
): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  const record = node as Readonly<Record<string, unknown>>

  const rawTier = record[RELOAD_TIER_META_KEY]
  if (typeof rawTier === 'string' && VALID_RELOAD_TIERS.has(rawTier) && pathSegments.length > 0) {
    out[toJsonPointer(pathSegments)] = rawTier as HotReloadLevel
  }

  const properties = record.properties
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    for (const [key, propNode] of Object.entries(properties as Record<string, unknown>)) {
      collectReloadTiersFromJsonSchema(propNode, [...pathSegments, key], out)
    }
  }

  for (const branchKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = record[branchKey]
    if (!Array.isArray(branches)) continue
    for (const branch of branches) {
      collectReloadTiersFromJsonSchema(branch, pathSegments, out)
    }
  }
}

function parseRootUiList<T>(raw: unknown, itemSchema: z.ZodType<T>): readonly T[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const valid: T[] = []
  for (const item of raw) {
    const parsed = itemSchema.safeParse(item)
    if (parsed.success) valid.push(parsed.data)
  }
  return Object.freeze(valid)
}

/**
 * Project a plugin's Zod v4 `Config` schema into JSON Schema Draft 2020-12 (`io: 'input'`)
 * together with extracted secret field pointers, per-field reload tiers, and root UI layout
 * metadata (`uiGroups`, `uiActions`, `uiPresets`).
 *
 * @param configSchema - Plugin Zod v4 `Config` schema.
 * @returns Frozen {@link ProjectedConfigSchema} ready for WebUI `<SchemaForm />` rendering.
 */
export function projectPluginConfigSchema(configSchema: z.ZodType): ProjectedConfigSchema {
  const rawJsonSchema = z.toJSONSchema(configSchema, {
    target: JSON_SCHEMA_DRAFT_TARGET,
    io: JSON_SCHEMA_IO_INPUT,
    unrepresentable: JSON_SCHEMA_UNREPRESENTABLE,
  }) as Record<string, unknown>

  const secretPaths = Object.freeze(
    collectSchemaSecretPaths(configSchema).map((segments) => toJsonPointer(segments)),
  )
  const reloadTiers: Record<string, HotReloadLevel> = {}
  collectReloadTiersFromJsonSchema(rawJsonSchema, [], reloadTiers)

  const rootMeta = readSchemaMetaRecord(configSchema)
  const uiGroups: readonly UiGroupSpec[] = parseRootUiList(rootMeta?.uiGroups, UiGroupSpecSchema)
  const uiActions: readonly UiFormAction[] = parseRootUiList(
    rootMeta?.uiActions,
    UiFormActionSchema,
  )
  const uiPresets: readonly UiPresetSpec[] = parseRootUiList(
    rootMeta?.uiPresets,
    UiPresetSpecSchema,
  )

  return Object.freeze({
    jsonSchema: rawJsonSchema,
    secretPaths,
    reloadTiers: Object.freeze(reloadTiers),
    uiGroups,
    uiActions,
    uiPresets,
  })
}

/**
 * Validate a raw plugin `config` object against its Zod v4 `Config` schema, returning
 * structured {@link ConfigValidationIssue} items suitable for pre-write config validation.
 *
 * @param configSchema - Plugin Zod v4 `Config` schema.
 * @param rawConfig - Candidate plugin config object.
 * @param pointerPrefix - Optional JSON Pointer prefix (for example `"/entries/2/config"`).
 * @returns Array of validation issues (empty when valid).
 */
export function validatePluginConfigWithSchema(
  configSchema: z.ZodType,
  rawConfig: unknown,
  pointerPrefix: string = '',
): readonly ConfigValidationIssue[] {
  const parsed = configSchema.safeParse(rawConfig)
  if (parsed.success) return Object.freeze([])

  const issues: ConfigValidationIssue[] = parsed.error.issues.map((issue) => {
    const segments = issue.path.map((segment) => String(segment))
    const suffix = segments.length > 0 ? toJsonPointer(segments) : ''
    return {
      filePath: DEFAULT_VALIDATION_FILE_PATH,
      line: DEFAULT_VALIDATION_LINE,
      column: DEFAULT_VALIDATION_COLUMN,
      jsonPointer: `${pointerPrefix}${suffix}` || '/',
      code: issue.code,
      message: issue.message,
    }
  })
  return Object.freeze(issues)
}
