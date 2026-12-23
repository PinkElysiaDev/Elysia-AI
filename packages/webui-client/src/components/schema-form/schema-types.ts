import type {
  ControlPlaneHotReloadLevel,
  ControlPlaneProjectedConfigSchema,
  ControlPlaneUiConditionExpr,
  ControlPlaneUiFormAction,
  ControlPlaneUiGroupSpec,
  ControlPlaneUiOptionsSource,
  ControlPlaneUiPresetSpec,
} from '@elysia-ai/webui/contracts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import { readUiFieldValue } from '../../lib/ui-condition.ts'

/** Canonical widget identifiers recognized by `<SchemaForm />`. */
export type SchemaWidgetKind =
  | 'auto'
  | 'switch'
  | 'input'
  | 'textarea'
  | 'number'
  | 'slider'
  | 'select'
  | 'segmented'
  | 'radio'
  | 'multi-select'
  | 'tags'
  | 'combobox'
  | 'secret'
  | 'kv-table'
  | 'object-list'
  | 'code'
  | 'color'
  | 'path'
  | 'object'

/** Structural Draft 2020-12 JSON Schema node produced by `projectPluginConfigSchema`. */
export interface JsonSchemaNode {
  readonly type?: string | readonly string[]
  readonly title?: string
  readonly description?: string
  readonly default?: unknown
  readonly enum?: readonly unknown[]
  readonly const?: unknown
  readonly minimum?: number
  readonly maximum?: number
  readonly exclusiveMinimum?: number
  readonly exclusiveMaximum?: number
  readonly multipleOf?: number
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string
  readonly format?: string
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | JsonSchemaNode
  readonly items?: JsonSchemaNode
  readonly anyOf?: readonly JsonSchemaNode[]
  readonly oneOf?: readonly JsonSchemaNode[]
  // Elysia declarative UI extensions preserved by Zod v4 `.meta({ ... })`
  readonly placeholder?: string
  readonly group?: string
  readonly order?: number
  readonly span?: 'full' | 'half'
  readonly advanced?: boolean
  readonly unit?: string
  readonly helpUrl?: string
  readonly badge?: 'experimental' | 'deprecated' | 'recommended'
  readonly widget?: SchemaWidgetKind
  readonly secret?: boolean
  readonly secretKeyHint?: string
  readonly reloadTier?: ControlPlaneHotReloadLevel
  readonly visibleWhen?: ControlPlaneUiConditionExpr
  readonly disabledWhen?: ControlPlaneUiConditionExpr
  readonly requiredWhen?: ControlPlaneUiConditionExpr
  readonly optionsSource?: ControlPlaneUiOptionsSource
}

/** Single normalized field entry ready for layout and rendering. */
export interface ResolvedFieldSpec {
  readonly key: string
  readonly path: readonly string[]
  readonly dottedPath: string
  readonly schema: JsonSchemaNode
  readonly effectiveSchema: JsonSchemaNode
  readonly widget: SchemaWidgetKind
  readonly label: string
  readonly description?: string
  readonly isRequiredBase: boolean
  readonly isSecret: boolean
  readonly reloadTier?: ControlPlaneHotReloadLevel
  readonly groupId: string
  readonly order: number
  readonly isAdvanced: boolean
  readonly span: 'full' | 'half'
  readonly enumValues?: readonly unknown[]
}

/** Visual group card section containing sorted fields and optional group-scoped RPC actions. */
export interface ResolvedGroupSection {
  readonly spec: ControlPlaneUiGroupSpec
  readonly fields: readonly ResolvedFieldSpec[]
  readonly actions: readonly ControlPlaneUiFormAction[]
}

/** Notification callback passed into `<SchemaForm />` and custom plugin UIs. */
export type SchemaFormNotifyFn = (
  message: string,
  tone?: 'info' | 'success' | 'warn' | 'error',
) => void

/** Descriptor describing a navigable section card inside `<SchemaForm />`. */
export interface SchemaFormSectionDescriptor {
  readonly id: string
  readonly title: string
  readonly isAdvanced: boolean
  readonly fieldCount: number
}

/** Controlled imperative locate request jumping `<SchemaForm />` to a field or section card. */
export interface SchemaFormLocateRequest {
  readonly nonce: number
  readonly kind: 'field' | 'section'
  readonly targetId: string
  readonly groupId?: string
  readonly isAdvanced?: boolean
}

/** Props accepted by `<SchemaForm />`. */
export interface SchemaFormProps {
  /** Projected plugin configuration schema returned by `plugins/getDetail` or `plugins/inspect`. */
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  /** Live configuration draft value edited by the operator. */
  readonly value: Readonly<Record<string, unknown>>
  /** Invoked whenever any field, preset, or RPC action updates the configuration draft. */
  readonly onChange: (nextValue: Record<string, unknown>) => void
  /** Control plane RPC client used by `SecretVaultField`, `optionsSource`, and `uiActions`. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional plugin entry ID used to suggest readable Vault secret keys. */
  readonly entryId?: string
  /** Whether the form is read-only (for example when logged in as `observer`). */
  readonly readOnly?: boolean
  /** Optional server-side or external validation error map keyed by dotted field path. */
  readonly fieldErrors?: Readonly<Record<string, string>>
  /** Optional toast/status notification sink for preset & RPC action feedback. */
  readonly onNotify?: SchemaFormNotifyFn
  /** Optional imperative locate request scrolling to and pulsing a field or section. */
  readonly locateRequest?: SchemaFormLocateRequest | null
  /** Optional CSS class applied to the outer container. */
  readonly className?: string
}

/** Suffix appended to group section IDs when rendered inside the collapsible Advanced area. */
export const ADVANCED_SECTION_SUFFIX = '-adv'

const DEFAULT_GROUP_ID = '__default__'
const DEFAULT_GROUP_TITLE = '基础配置'
const DEFAULT_GROUP_ORDER = -1
const MAX_SEGMENTED_ENUM_CHOICES = 4
const FALLBACK_FIELD_ORDER = 1_000
const FALLBACK_GROUP_ORDER = 500
const SECRET_FIELD_NAME_PATTERN = /(?:api[_-]?key|token|secret|password|passwd|private[_-]?key)/i
const FIELD_PATH_SEGMENT_PATTERN = /[./]/
const WIDE_WIDGET_KINDS: ReadonlySet<SchemaWidgetKind> = new Set([
  'object',
  'object-list',
  'kv-table',
  'textarea',
  'code',
  'tags',
  'multi-select',
])

/** Check whether an unknown value is a non-null plain object record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Check whether a value is a non-null plain JSON schema object. */
export function isJsonSchemaNode(value: unknown): value is JsonSchemaNode {
  return isPlainRecord(value)
}

/**
 * Extract an RPC parameter map from `paramsFromFields` paths against the live form values.
 *
 * @param paramsFromFields - Field path expressions declared by an RPC action or `optionsSource`.
 * @param rootValues - Current root form values.
 * @param parentPath - Optional parent path segments for relative lookups.
 * @returns Plain parameter object keyed by each path's leaf segment.
 */
export function extractRpcFieldParams(
  paramsFromFields: readonly string[] | undefined,
  rootValues: Readonly<Record<string, unknown>>,
  parentPath?: readonly string[],
): Readonly<Record<string, unknown>> {
  const params: Record<string, unknown> = {}
  for (const fieldPath of paramsFromFields ?? []) {
    const fieldValue = readUiFieldValue(rootValues, fieldPath, parentPath)
    if (fieldValue !== undefined) {
      const leafKey = fieldPath.split(FIELD_PATH_SEGMENT_PATTERN).pop() ?? fieldPath
      params[leafKey] = fieldValue
    }
  }
  return params
}

function cloneSchemaDefault(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneSchemaDefault(item))
  }
  if (isPlainRecord(value)) {
    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      copy[key] = cloneSchemaDefault(child)
    }
    return copy
  }
  return value
}

function extractObjectDefaults(objectSchema: JsonSchemaNode): Record<string, unknown> | undefined {
  const properties = objectSchema.properties
  if (!properties) return undefined
  const defaults: Record<string, unknown> = {}
  let hasAnyDefault = false
  for (const [key, rawChild] of Object.entries(properties)) {
    if (!isJsonSchemaNode(rawChild)) continue
    const childDefault = extractNodeDefault(rawChild)
    if (childDefault !== undefined) {
      defaults[key] = childDefault
      hasAnyDefault = true
    }
  }
  return hasAnyDefault ? defaults : undefined
}

function extractNodeDefault(rawNode: JsonSchemaNode): unknown {
  const effective = unwrapEffectiveSchema(rawNode)
  const clonedDefault =
    effective.default !== undefined ? cloneSchemaDefault(effective.default) : undefined
  if (resolvePrimarySchemaType(effective) !== 'object' || effective.properties === undefined) {
    return clonedDefault
  }
  const childDefaults = extractObjectDefaults(effective)
  if (childDefaults === undefined) return clonedDefault
  if (clonedDefault === undefined) return childDefaults
  // Zod v4 `.prefault({})` emits `default: {}` on object nodes alongside child defaults;
  // merge instead of short-circuiting so nested defaults remain visible.
  return isPlainRecord(clonedDefault)
    ? mergeSchemaDefaultsWithValues(childDefaults, clonedDefault)
    : clonedDefault
}

/**
 * Recursively merge schema default values with a live config draft without mutating either input.
 * Explicit draft entries (including `""`, `0`, `false`, and `null`) take precedence; only
 * `undefined` properties fall back to their corresponding schema defaults.
 *
 * @param defaults - Default object extracted from the projected JSON Schema.
 * @param values - Live configuration object edited or persisted by the operator.
 * @returns New merged record combining schema defaults with explicit draft values.
 */
export function mergeSchemaDefaultsWithValues(
  defaults: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...defaults }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue
    const defaultValue = defaults[key]
    merged[key] =
      isPlainRecord(value) && isPlainRecord(defaultValue)
        ? mergeSchemaDefaultsWithValues(defaultValue, value)
        : value
  }
  return merged
}

/**
 * Extract a cloned default configuration object from a projected plugin config schema,
 * recursing into nested `object` properties whenever defaults exist.
 *
 * @param schema - Projected schema returned by `plugins/getDetail`, or null/undefined.
 * @returns Plain config object pre-populated with schema defaults (`{}` when none exist).
 */
export function buildSchemaDefaultConfig(
  schema: ControlPlaneProjectedConfigSchema | null | undefined,
): Record<string, unknown> {
  if (!schema || !isJsonSchemaNode(schema.jsonSchema)) return {}
  return extractObjectDefaults(schema.jsonSchema) ?? {}
}

function isNullSchemaBranch(branch: JsonSchemaNode): boolean {
  return branch.type === 'null' || branch.const === null
}

/**
 * Unwrap nullable `anyOf`/`oneOf` wrappers (e.g. `z.string().nullable()`) and flatten
 * pure literal unions into a single effective schema node while preserving outer UI metadata.
 *
 * @param node - Raw Draft 2020-12 schema node.
 * @returns Effective normalized schema node.
 */
export function unwrapEffectiveSchema(node: JsonSchemaNode): JsonSchemaNode {
  const unionBranches = node.anyOf ?? node.oneOf
  if (!unionBranches || unionBranches.length === 0) return node

  const nonNullBranches = unionBranches.filter((branch) => !isNullSchemaBranch(branch))
  const [soleBranch] = nonNullBranches
  if (nonNullBranches.length === 1 && soleBranch !== undefined) {
    return {
      ...soleBranch,
      ...node,
      type: soleBranch.type ?? node.type,
      enum: soleBranch.enum ?? node.enum,
      properties: soleBranch.properties ?? node.properties,
      items: soleBranch.items ?? node.items,
      additionalProperties: soleBranch.additionalProperties ?? node.additionalProperties,
      minimum: soleBranch.minimum ?? node.minimum,
      maximum: soleBranch.maximum ?? node.maximum,
    }
  }

  const literalValues: unknown[] = []
  let isAllLiterals = nonNullBranches.length > 0
  for (const branch of nonNullBranches) {
    if (branch.const !== undefined) {
      literalValues.push(branch.const)
    } else if (Array.isArray(branch.enum)) {
      literalValues.push(...branch.enum)
    } else {
      isAllLiterals = false
      break
    }
  }
  if (isAllLiterals && literalValues.length > 0) {
    return { ...node, enum: literalValues }
  }
  return node
}

/**
 * Extract the primary JSON Schema primitive type string (`string`, `number`, `integer`,
 * `boolean`, `array`, `object`) from a normalized schema node.
 *
 * @param node - Effective schema node.
 * @returns Primary type name or `undefined`.
 */
export function resolvePrimarySchemaType(node: JsonSchemaNode): string | undefined {
  if (typeof node.type === 'string') return node.type
  if (Array.isArray(node.type)) {
    return node.type.find((item) => item !== 'null')
  }
  if (node.properties !== undefined || node.additionalProperties !== undefined) return 'object'
  if (node.items !== undefined) return 'array'
  return undefined
}

/**
 * Resolve the concrete visual widget for a field given explicit `.meta({ widget })`,
 * secret annotations, `optionsSource`, and underlying JSON Schema type/constraints.
 *
 * @param key - Property key name.
 * @param schema - Normalized effective schema node.
 * @param isSecret - Whether the field is flagged as secret via metadata or projected `secretPaths`.
 * @returns Concrete {@link SchemaWidgetKind}.
 */
export function resolveFieldWidget(
  key: string,
  schema: JsonSchemaNode,
  isSecret: boolean,
): SchemaWidgetKind {
  if (schema.widget !== undefined && schema.widget !== 'auto') {
    return schema.widget
  }
  const primaryType = resolvePrimarySchemaType(schema)
  if (isSecret && (primaryType === 'string' || primaryType === undefined)) {
    return 'secret'
  }
  if (schema.optionsSource !== undefined) {
    return 'combobox'
  }
  if (primaryType === 'boolean') return 'switch'
  if (primaryType === 'number' || primaryType === 'integer') {
    if (schema.minimum !== undefined && schema.maximum !== undefined) {
      return 'slider'
    }
    return 'number'
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.length <= MAX_SEGMENTED_ENUM_CHOICES ? 'segmented' : 'select'
  }
  if (primaryType === 'array') {
    const itemSchema = schema.items ? unwrapEffectiveSchema(schema.items) : undefined
    const itemType = itemSchema ? resolvePrimarySchemaType(itemSchema) : undefined
    if (itemSchema && Array.isArray(itemSchema.enum) && itemSchema.enum.length > 0) {
      return 'multi-select'
    }
    if (itemType === 'object' && itemSchema?.properties !== undefined) {
      return 'object-list'
    }
    return 'tags'
  }
  if (primaryType === 'object') {
    if (schema.properties !== undefined && Object.keys(schema.properties).length > 0) {
      return 'object'
    }
    return 'kv-table'
  }
  if (schema.format === 'color') return 'color'
  if (SECRET_FIELD_NAME_PATTERN.test(key) && primaryType === 'string') {
    return 'secret'
  }
  return 'input'
}

/**
 * Resolve child field specs for an object JSON Schema node.
 *
 * @param objectSchema - Object schema containing `properties`.
 * @param parentPath - Dotted path segments leading to `objectSchema`.
 * @param projected - Root projected schema carrying `secretPaths` and `reloadTiers`.
 * @returns Ordered list of {@link ResolvedFieldSpec} items.
 */
export function resolveObjectFields(
  objectSchema: JsonSchemaNode,
  parentPath: readonly string[],
  projected: ControlPlaneProjectedConfigSchema,
): readonly ResolvedFieldSpec[] {
  const properties = objectSchema.properties
  if (!properties) return []
  const requiredSet = new Set(objectSchema.required ?? [])
  const secretPathSet = new Set(projected.secretPaths)

  const fields: ResolvedFieldSpec[] = []
  let index = 0
  for (const [key, rawChild] of Object.entries(properties)) {
    if (!isJsonSchemaNode(rawChild)) continue
    const path = [...parentPath, key]
    const dottedPath = path.join('.')
    const pointerPath = `/${path.join('/')}`
    const effective = unwrapEffectiveSchema(rawChild)
    const isSecret =
      Boolean(effective.secret) ||
      Boolean(rawChild.secret) ||
      secretPathSet.has(dottedPath) ||
      secretPathSet.has(pointerPath)
    const widget = resolveFieldWidget(key, effective, isSecret)
    const reloadTier =
      effective.reloadTier ??
      projected.reloadTiers[dottedPath] ??
      projected.reloadTiers[pointerPath]
    const isWideWidget = WIDE_WIDGET_KINDS.has(widget)

    fields.push({
      key,
      path,
      dottedPath,
      schema: rawChild,
      effectiveSchema: effective,
      widget,
      label: effective.title ?? rawChild.title ?? key,
      description: effective.description ?? rawChild.description,
      isRequiredBase: requiredSet.has(key),
      isSecret,
      reloadTier,
      groupId: effective.group ?? rawChild.group ?? DEFAULT_GROUP_ID,
      order: effective.order ?? rawChild.order ?? FALLBACK_FIELD_ORDER + index,
      isAdvanced: Boolean(effective.advanced ?? rawChild.advanced),
      span: effective.span ?? rawChild.span ?? (isWideWidget ? 'full' : 'half'),
      enumValues: effective.enum,
    })
    index += 1
  }

  fields.sort((left, right) => left.order - right.order)
  return fields
}

function appendToMapBucket<TItem>(map: Map<string, TItem[]>, key: string, item: TItem): void {
  const bucket = map.get(key)
  if (bucket !== undefined) {
    bucket.push(item)
    return
  }
  map.set(key, [item])
}

/**
 * Partition root fields into sorted visual groups matching `projectedSchema.uiGroups`,
 * synthesizing a default "基础配置" card when ungrouped fields exist.
 *
 * @param projected - Projected plugin configuration schema.
 * @returns Ordered list of {@link ResolvedGroupSection} cards.
 */
export function buildResolvedGroupSections(
  projected: ControlPlaneProjectedConfigSchema,
): readonly ResolvedGroupSection[] {
  const rootSchema = isJsonSchemaNode(projected.jsonSchema) ? projected.jsonSchema : {}
  const allFields = resolveObjectFields(rootSchema, [], projected)

  const declaredGroups = new Map<string, ControlPlaneUiGroupSpec>()
  for (const group of projected.uiGroups) {
    declaredGroups.set(group.id, group)
  }

  const fieldsByGroup = new Map<string, ResolvedFieldSpec[]>()
  for (const field of allFields) {
    const targetGroupId = declaredGroups.has(field.groupId) ? field.groupId : DEFAULT_GROUP_ID
    appendToMapBucket(fieldsByGroup, targetGroupId, field)
  }

  const actionsByGroup = new Map<string, ControlPlaneUiFormAction[]>()
  for (const action of projected.uiActions) {
    if (action.group === undefined) continue
    appendToMapBucket(actionsByGroup, action.group, action)
  }

  const sections: ResolvedGroupSection[] = []
  const defaultFields = fieldsByGroup.get(DEFAULT_GROUP_ID) ?? []
  if (defaultFields.length > 0) {
    sections.push({
      spec: {
        id: DEFAULT_GROUP_ID,
        title: DEFAULT_GROUP_TITLE,
        order: DEFAULT_GROUP_ORDER,
      },
      fields: defaultFields,
      actions: [],
    })
  }

  const sortedDeclared = [...projected.uiGroups].sort(
    (left, right) => (left.order ?? FALLBACK_GROUP_ORDER) - (right.order ?? FALLBACK_GROUP_ORDER),
  )
  for (const spec of sortedDeclared) {
    const fields = fieldsByGroup.get(spec.id) ?? []
    const actions = actionsByGroup.get(spec.id) ?? []
    if (fields.length === 0 && actions.length === 0) continue
    sections.push({ spec, fields, actions })
  }

  return sections
}

/**
 * Collect top-level RPC actions not bound to a specific `group` card.
 *
 * @param projected - Projected plugin configuration schema.
 * @returns Top-level form actions.
 */
export function getTopLevelFormActions(
  projected: ControlPlaneProjectedConfigSchema,
): readonly ControlPlaneUiFormAction[] {
  return projected.uiActions.filter((action) => action.group === undefined)
}

/**
 * Resolve the effective single-object field when a group section wraps exactly one nested
 * `object` field with declared child properties, eliminating duplicate section headings.
 *
 * @param section - Group section candidate.
 * @returns The sole object field to flatten, or `null` if the section should render normally.
 */
export function getFlattenedSoleObjectField(
  section: ResolvedGroupSection,
): ResolvedFieldSpec | null {
  if (section.fields.length !== 1) return null
  const soleField = section.fields[0]
  if (soleField?.widget !== 'object') return null
  const properties = soleField.effectiveSchema.properties
  if (!properties || Object.keys(properties).length === 0) return null
  return soleField
}

/**
 * Check whether any field or group in the projected schema is flagged `advanced: true`.
 *
 * @param sections - Resolved group sections.
 * @param projected - Optional projected schema used to inspect flattened single-object children.
 * @returns `true` if the Advanced Settings toggle should be displayed.
 */
export function hasAdvancedSchemaItems(
  sections: readonly ResolvedGroupSection[],
  projected?: ControlPlaneProjectedConfigSchema,
): boolean {
  return sections.some((section) => {
    if (section.spec.advanced) return true
    if (section.fields.some((field) => field.isAdvanced)) return true
    if (!projected) return false
    const flattened = getFlattenedSoleObjectField(section)
    if (!flattened) return false
    return resolveObjectFields(flattened.effectiveSchema, flattened.path, projected).some(
      (child) => child.isAdvanced,
    )
  })
}

/** Return top-level presets declared by the projected schema. */
export function getSchemaPresets(
  projected: ControlPlaneProjectedConfigSchema,
): readonly ControlPlaneUiPresetSpec[] {
  return projected.uiPresets
}

/**
 * Count the total number of basic + advanced leaf fields inside a projected schema (expanding
 * flattened sole-object groups) to estimate full expanded page height.
 *
 * @param projected - Projected plugin configuration schema, or null/undefined.
 * @returns Total field count across all groups.
 */
export function countTotalSchemaFields(
  projected: ControlPlaneProjectedConfigSchema | null | undefined,
): number {
  if (!projected) return 0
  const sections = buildResolvedGroupSections(projected)
  let total = 0
  for (const section of sections) {
    const flattened = getFlattenedSoleObjectField(section)
    if (flattened !== null) {
      total += resolveObjectFields(flattened.effectiveSchema, flattened.path, projected).length
      continue
    }
    total += section.fields.length
  }
  return total
}

/**
 * Build an ordered outline descriptor list covering both basic and advanced section cards
 * in `<SchemaForm />`, using the same `-adv` ID suffix as `data-schema-section`.
 *
 * @param projected - Projected plugin configuration schema, or null/undefined.
 * @returns Navigable {@link SchemaFormSectionDescriptor} items.
 */
export function extractSchemaOutlineSections(
  projected: ControlPlaneProjectedConfigSchema | null | undefined,
): readonly SchemaFormSectionDescriptor[] {
  if (!projected) return []
  const sections = buildResolvedGroupSections(projected)
  const basic: SchemaFormSectionDescriptor[] = []
  const advanced: SchemaFormSectionDescriptor[] = []

  for (const section of sections) {
    const isSectionAdvanced = Boolean(section.spec.advanced)
    const flattened = getFlattenedSoleObjectField(section)
    const effectiveFields =
      flattened !== null
        ? resolveObjectFields(flattened.effectiveSchema, flattened.path, projected)
        : section.fields
    const basicCount = isSectionAdvanced
      ? 0
      : effectiveFields.filter((field) => !field.isAdvanced).length
    const advancedCount = isSectionAdvanced
      ? effectiveFields.length
      : effectiveFields.filter((field) => field.isAdvanced).length

    if (basicCount > 0 || (!isSectionAdvanced && section.actions.length > 0)) {
      basic.push({
        id: section.spec.id,
        title: section.spec.title,
        isAdvanced: false,
        fieldCount: basicCount,
      })
    }
    if (advancedCount > 0 || (isSectionAdvanced && section.actions.length > 0)) {
      advanced.push({
        id: `${section.spec.id}${ADVANCED_SECTION_SUFFIX}`,
        title: section.spec.title,
        isAdvanced: true,
        fieldCount: advancedCount,
      })
    }
  }

  return [...basic, ...advanced]
}
