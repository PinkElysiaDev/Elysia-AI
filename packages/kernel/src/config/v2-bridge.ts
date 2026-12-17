import type { ConfigEntry, JsoncPatchOp } from './types.ts'

/** Legacy v1 root configuration schema version. */
export const CONFIG_SCHEMA_VERSION_V1 = 1 as const

/** Current unified all-plugin root configuration schema version. */
export const CONFIG_SCHEMA_VERSION_CURRENT = 2 as const

/** Canonical package specifiers for the 5 built-in system plugins in `schemaVersion: 2`. */
export const SystemPluginPackage = {
  WEBUI: '@elysia-ai/plugin-webui',
  DATABASE: '@elysia-ai/plugin-database',
  RUNTIME: '@elysia-ai/plugin-runtime',
  AGENT: '@elysia-ai/plugin-agent',
  BOT_AGENT: '@elysia-ai/plugin-bot-agent',
} as const

/** Union of built-in system plugin package names. */
export type SystemPluginPackage = (typeof SystemPluginPackage)[keyof typeof SystemPluginPackage]

/** Mapping descriptor connecting a built-in system plugin package to its default entry & v1 block. */
export interface SystemPluginBridgeSpec {
  readonly packageName: SystemPluginPackage
  readonly shorthand: string
  readonly defaultEntryId: string
  readonly legacyRootKey: 'webui' | 'database' | 'runtime' | 'agent' | 'fusion'
  readonly isRequiredByDefault: boolean
}

/** Ordered list of all 5 built-in system plugin bridge specifications. */
export const SYSTEM_PLUGIN_BRIDGE_SPECS: readonly SystemPluginBridgeSpec[] = Object.freeze([
  {
    packageName: SystemPluginPackage.WEBUI,
    shorthand: 'webui',
    defaultEntryId: 'webui',
    legacyRootKey: 'webui',
    isRequiredByDefault: true,
  },
  {
    packageName: SystemPluginPackage.DATABASE,
    shorthand: 'database',
    defaultEntryId: 'database',
    legacyRootKey: 'database',
    isRequiredByDefault: true,
  },
  {
    packageName: SystemPluginPackage.RUNTIME,
    shorthand: 'runtime',
    defaultEntryId: 'runtime',
    legacyRootKey: 'runtime',
    isRequiredByDefault: true,
  },
  {
    packageName: SystemPluginPackage.AGENT,
    shorthand: 'agent',
    defaultEntryId: 'agent',
    legacyRootKey: 'agent',
    isRequiredByDefault: false,
  },
  {
    packageName: SystemPluginPackage.BOT_AGENT,
    shorthand: 'bot-agent',
    defaultEntryId: 'bot-agent',
    legacyRootKey: 'fusion',
    isRequiredByDefault: false,
  },
])

const SYSTEM_SPEC_BY_PACKAGE = new Map<string, SystemPluginBridgeSpec>()
for (const spec of SYSTEM_PLUGIN_BRIDGE_SPECS) {
  SYSTEM_SPEC_BY_PACKAGE.set(spec.packageName, spec)
  SYSTEM_SPEC_BY_PACKAGE.set(spec.shorthand, spec)
}

/** Legacy v1 root keys forbidden at top-level in `schemaVersion: 2`. */
export const LEGACY_V1_ROOT_KEYS = ['runtime', 'database', 'webui', 'agent', 'fusion'] as const

const KERNEL_HOISTED_RUNTIME_KEYS = ['strictSecrets', 'log', 'shutdown', 'otel'] as const

/**
 * Look up the {@link SystemPluginBridgeSpec} for a plugin specifier (package name or shorthand).
 *
 * @param pluginSpecifier - Configured `entry.plugin` value.
 * @returns Matching bridge spec, or `undefined` for non-system plugins.
 */
export function findSystemPluginBridgeSpec(
  pluginSpecifier: string,
): SystemPluginBridgeSpec | undefined {
  return SYSTEM_SPEC_BY_PACKAGE.get(pluginSpecifier)
}

/** Single comment-preserving migration action produced by {@link buildV1ToV2MigrationActions}. */
export interface V1ToV2MigrationAction {
  readonly description: string
  readonly edit: JsoncPatchOp
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractKernelAndRuntimeSplit(rawRuntime: Record<string, unknown>): {
  readonly kernelFields: Record<string, unknown>
  readonly runtimePluginConfig: Record<string, unknown>
} {
  const kernelFields: Record<string, unknown> = {}
  const runtimePluginConfig: Record<string, unknown> = {}
  const hoistedSet = new Set<string>(KERNEL_HOISTED_RUNTIME_KEYS)

  for (const [key, value] of Object.entries(rawRuntime)) {
    if (hoistedSet.has(key)) {
      kernelFields[key] = value
    } else {
      runtimePluginConfig[key] = value
    }
  }
  return { kernelFields, runtimePluginConfig }
}

/**
 * Build an ordered, comment-preserving list of JSONC patch operations that migrates a
 * `schemaVersion: 1` (or unversioned) configuration object into unified `schemaVersion: 2`
 * all-plugin `entries[]` form.
 *
 * @param rawObject - Parsed root JSONC object before migration.
 * @returns Ordered migration actions ready for `applyJsoncEdits`.
 */
export function buildV1ToV2MigrationActions(
  rawObject: Readonly<Record<string, unknown>>,
): readonly V1ToV2MigrationAction[] {
  const actions: V1ToV2MigrationAction[] = [
    {
      description: `升级配置版本号至 "schemaVersion": ${String(CONFIG_SCHEMA_VERSION_CURRENT)}（全基础能力插件化）`,
      edit: { path: ['schemaVersion'], value: CONFIG_SCHEMA_VERSION_CURRENT },
    },
  ]

  const existingEntries: Record<string, unknown>[] = Array.isArray(rawObject.entries)
    ? rawObject.entries.filter(isPlainObj).map((entry) => ({ ...entry }))
    : []
  const existingSystemKeys = new Set<string>()
  for (const entry of existingEntries) {
    if (typeof entry.plugin === 'string') {
      const spec = findSystemPluginBridgeSpec(entry.plugin)
      if (spec !== undefined) existingSystemKeys.add(spec.legacyRootKey)
    }
  }

  const rawRuntime = isPlainObj(rawObject.runtime) ? rawObject.runtime : {}
  const { kernelFields, runtimePluginConfig } = extractKernelAndRuntimeSplit(rawRuntime)

  for (const [kernelKey, kernelVal] of Object.entries(kernelFields)) {
    if (rawObject[kernelKey] === undefined) {
      actions.push({
        description: `将 L0 内核配置 "runtime.${kernelKey}" 提升至顶层 "${kernelKey}"`,
        edit: { path: [kernelKey], value: kernelVal },
      })
    }
  }

  const prependedSystemEntries: Record<string, unknown>[] = []
  for (const spec of SYSTEM_PLUGIN_BRIDGE_SPECS) {
    if (existingSystemKeys.has(spec.legacyRootKey)) continue

    let pluginConfig: Record<string, unknown> = {}
    let isEnabled = true
    if (spec.legacyRootKey === 'runtime') {
      pluginConfig = runtimePluginConfig
    } else if (isPlainObj(rawObject[spec.legacyRootKey])) {
      pluginConfig = { ...(rawObject[spec.legacyRootKey] as Record<string, unknown>) }
      if (spec.legacyRootKey === 'webui' && typeof pluginConfig.enabled === 'boolean') {
        isEnabled = pluginConfig.enabled
      }
    }

    const entryRecord: Record<string, unknown> = {
      id: spec.defaultEntryId,
      plugin: spec.packageName,
      enabled: isEnabled,
      ...(spec.isRequiredByDefault ? { required: true } : {}),
      config: pluginConfig,
    }
    prependedSystemEntries.push(entryRecord)
  }

  if (prependedSystemEntries.length > 0) {
    const mergedEntries = [...prependedSystemEntries, ...existingEntries]
    actions.push({
      description: `将 ${String(prependedSystemEntries.length)} 个系统基础能力迁入 entries[] 标准插件条目（@elysia-ai/plugin-*）`,
      edit: { path: ['entries'], value: mergedEntries },
    })
  }

  for (const legacyKey of LEGACY_V1_ROOT_KEYS) {
    if (rawObject[legacyKey] !== undefined) {
      actions.push({
        description: `移除已迁移至插件条目的旧版顶层区块 "${legacyKey}"`,
        edit: { path: [legacyKey], value: undefined },
      })
    }
  }

  return Object.freeze(actions)
}

/**
 * Find the first configured entry in `entries` matching a built-in system plugin package.
 *
 * @param entries - Configured plugin entries.
 * @param systemPackage - Target built-in system plugin package.
 * @returns Matching {@link ConfigEntry}, or `undefined`.
 */
export function findSystemEntryInList(
  entries: readonly ConfigEntry[],
  systemPackage: SystemPluginPackage,
): ConfigEntry | undefined {
  const spec = findSystemPluginBridgeSpec(systemPackage)
  if (spec === undefined) return undefined
  return entries.find(
    (entry) => entry.plugin === spec.packageName || entry.plugin === spec.shorthand,
  )
}
