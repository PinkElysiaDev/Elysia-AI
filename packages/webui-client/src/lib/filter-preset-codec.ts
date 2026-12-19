import type { FilterAst } from '@elysia-ai/webui/contracts'

/** Supported quick-selection scope preset modes for per-plugin `filter` configuration. */
export const PluginScopePresetMode = {
  ALL: 'all',
  GROUP_ONLY: 'group-only',
  DIRECT_ONLY: 'direct-only',
  GUILD_ALLOWLIST: 'guild-allowlist',
  GUILD_BLOCKLIST: 'guild-blocklist',
  CUSTOM: 'custom',
} as const

/** Union of all {@link PluginScopePresetMode} identifiers. */
export type PluginScopePresetMode =
  (typeof PluginScopePresetMode)[keyof typeof PluginScopePresetMode]

/** Known chat platform identifiers offered as quick checkbox filters. */
export const KNOWN_SCOPE_PLATFORMS: readonly string[] = [
  'onebot',
  'telegram',
  'discord',
  'lark',
  'satori',
  'bililive',
]

/** Decoded representation returned by {@link decompileFilterToPreset}. */
export interface DecodedScopePreset {
  readonly mode: PluginScopePresetMode
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  /** Whether a guild blocklist explicitly enforces `guildId not_null` (group messages only). */
  readonly isGroupOnly: boolean
  /** Original AST preserved verbatim whenever `mode` is `'custom'`. */
  readonly customAst: FilterAst | null
}

/** Input draft accepted by {@link compilePresetToFilter}. */
export interface ScopePresetDraft {
  readonly mode: PluginScopePresetMode
  readonly guildIds?: readonly string[]
  readonly platforms?: readonly string[]
  readonly isGroupOnly?: boolean
  readonly customAst?: FilterAst | null
}

const FILTER_FIELD_GUILD_ID = 'guildId'
const FILTER_FIELD_PLATFORM = 'platform'

type GuildListPresetMode =
  | typeof PluginScopePresetMode.GUILD_ALLOWLIST
  | typeof PluginScopePresetMode.GUILD_BLOCKLIST

const SCOPE_LABELS = {
  all: '全频道生效',
  groupOnly: '仅群聊生效',
  directOnly: '仅私聊生效',
  custom: '自定义过滤条件',
} as const

function normalizeUniqueStrings(values: readonly string[] | undefined): readonly string[] {
  if (!values || values.length === 0) return []
  const seen = new Set<string>()
  const uniqueStrings: string[] = []
  for (const rawValue of values) {
    const trimmed = rawValue.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    uniqueStrings.push(trimmed)
  }
  return uniqueStrings
}

function extractNonEmptyStringList(values: readonly (string | number)[]): readonly string[] | null {
  if (values.length === 0) return null
  const nonEmptyStrings: string[] = []
  for (const entry of values) {
    // Reject numeric values so mixed/numeric AST sets stay verbatim in custom mode.
    if (typeof entry !== 'string' || entry.trim().length === 0) return null
    nonEmptyStrings.push(entry)
  }
  return nonEmptyStrings
}

function isGuildIdNullPredicate(node: FilterAst, targetOp: 'is_null' | 'not_null'): boolean {
  return node.op === targetOp && node.field === FILTER_FIELD_GUILD_ID
}

function extractStringInClause(
  node: FilterAst,
  targetOp: 'in' | 'nin',
  targetField: typeof FILTER_FIELD_GUILD_ID | typeof FILTER_FIELD_PLATFORM,
): readonly string[] | null {
  if (node.op !== targetOp || node.field !== targetField) return null
  return extractNonEmptyStringList(node.values)
}

function createDecodedPreset(
  mode: PluginScopePresetMode,
  guildIds: readonly string[],
  platforms: readonly string[],
  isGroupOnly: boolean,
  customAst: FilterAst | null,
): DecodedScopePreset {
  return { mode, guildIds, platforms, isGroupOnly, customAst }
}

function decodeCompoundAndFilter(children: readonly FilterAst[]): DecodedScopePreset | null {
  if (children.length === 0) return null

  let guildMode: GuildListPresetMode | null = null
  let guildIds: readonly string[] = []
  let platforms: readonly string[] = []
  let hasPlatformClause = false
  let hasGuildNotNull = false

  for (const child of children) {
    const allowGuilds = extractStringInClause(child, 'in', FILTER_FIELD_GUILD_ID)
    if (allowGuilds !== null) {
      if (guildMode !== null) return null
      guildMode = PluginScopePresetMode.GUILD_ALLOWLIST
      guildIds = allowGuilds
      continue
    }

    const blockGuilds = extractStringInClause(child, 'nin', FILTER_FIELD_GUILD_ID)
    if (blockGuilds !== null) {
      if (guildMode !== null) return null
      guildMode = PluginScopePresetMode.GUILD_BLOCKLIST
      guildIds = blockGuilds
      continue
    }

    const allowPlatforms = extractStringInClause(child, 'in', FILTER_FIELD_PLATFORM)
    if (allowPlatforms !== null) {
      if (hasPlatformClause) return null
      hasPlatformClause = true
      platforms = allowPlatforms
      continue
    }

    if (isGuildIdNullPredicate(child, 'not_null')) {
      if (hasGuildNotNull) return null
      hasGuildNotNull = true
      continue
    }

    return null
  }

  if (guildMode === null) return null
  if (hasGuildNotNull && guildMode !== PluginScopePresetMode.GUILD_BLOCKLIST) return null

  return createDecodedPreset(guildMode, guildIds, platforms, hasGuildNotNull, null)
}

/**
 * Losslessly decompile a persisted plugin {@link FilterAst} into a visual scope preset.
 * Any AST node outside the 5 quick preset shapes is returned verbatim under `mode: 'custom'`.
 *
 * @param filter - Plugin filter AST (`null` / `undefined` means active in all channels).
 * @returns Structured preset descriptor ready for {@link PluginScopeFilterPanel}.
 */
export function decompileFilterToPreset(filter: FilterAst | null | undefined): DecodedScopePreset {
  if (!filter) {
    return createDecodedPreset(PluginScopePresetMode.ALL, [], [], false, null)
  }
  if (isGuildIdNullPredicate(filter, 'not_null')) {
    return createDecodedPreset(PluginScopePresetMode.GROUP_ONLY, [], [], true, null)
  }
  if (isGuildIdNullPredicate(filter, 'is_null')) {
    return createDecodedPreset(PluginScopePresetMode.DIRECT_ONLY, [], [], false, null)
  }

  const allowGuilds = extractStringInClause(filter, 'in', FILTER_FIELD_GUILD_ID)
  if (allowGuilds !== null) {
    return createDecodedPreset(PluginScopePresetMode.GUILD_ALLOWLIST, allowGuilds, [], false, null)
  }

  const blockGuilds = extractStringInClause(filter, 'nin', FILTER_FIELD_GUILD_ID)
  if (blockGuilds !== null) {
    return createDecodedPreset(PluginScopePresetMode.GUILD_BLOCKLIST, blockGuilds, [], false, null)
  }

  if (filter.op === 'and') {
    const decoded = decodeCompoundAndFilter(filter.children)
    if (decoded !== null) return decoded
  }

  return createDecodedPreset(PluginScopePresetMode.CUSTOM, [], [], false, filter)
}

function buildListClauseCollection(
  mode: GuildListPresetMode,
  preset: ScopePresetDraft,
): FilterAst | null {
  const guildIds = normalizeUniqueStrings(preset.guildIds)
  const platforms = normalizeUniqueStrings(preset.platforms)
  const clauses: FilterAst[] = []

  if (platforms.length > 0) {
    clauses.push({ op: 'in', field: FILTER_FIELD_PLATFORM, values: platforms })
  }
  if (mode === PluginScopePresetMode.GUILD_BLOCKLIST && preset.isGroupOnly) {
    clauses.push({ op: 'not_null', field: FILTER_FIELD_GUILD_ID })
  }
  if (guildIds.length > 0) {
    clauses.push({
      op: mode === PluginScopePresetMode.GUILD_ALLOWLIST ? 'in' : 'nin',
      field: FILTER_FIELD_GUILD_ID,
      values: guildIds,
    })
  }

  if (clauses.length === 0) return null
  if (clauses.length === 1) return clauses[0] ?? null
  return { op: 'and', children: clauses }
}

/**
 * Compile a quick scope preset draft back into a strict backend {@link FilterAst} (or `null`
 * when active in all channels). Never emits empty `{}` or empty `values: []` predicates.
 *
 * @param preset - User-edited scope preset draft.
 * @returns Compiled filter AST or `null` when unrestricted.
 */
export function compilePresetToFilter(preset: ScopePresetDraft): FilterAst | null {
  switch (preset.mode) {
    case PluginScopePresetMode.ALL:
      return null
    case PluginScopePresetMode.GROUP_ONLY:
      return { op: 'not_null', field: FILTER_FIELD_GUILD_ID }
    case PluginScopePresetMode.DIRECT_ONLY:
      return { op: 'is_null', field: FILTER_FIELD_GUILD_ID }
    case PluginScopePresetMode.GUILD_ALLOWLIST:
    case PluginScopePresetMode.GUILD_BLOCKLIST:
      return buildListClauseCollection(preset.mode, preset)
    case PluginScopePresetMode.CUSTOM:
      return preset.customAst ?? null
  }
}

/**
 * Coerce a raw plugin entry `filter` field into a typed {@link FilterAst} when it already carries
 * an object AST shape (`{ op: string, ... }`). Returns `null` for absent or non-AST values.
 *
 * @param rawFilter - Raw `entry.filter` value from the control plane API.
 * @returns Typed {@link FilterAst} node or `null`.
 */
export function coerceEntryFilterAst(
  rawFilter: string | Readonly<Record<string, unknown>> | undefined,
): FilterAst | null {
  if (
    !rawFilter ||
    typeof rawFilter !== 'object' ||
    typeof (rawFilter as { op?: unknown }).op !== 'string'
  ) {
    return null
  }
  return rawFilter as unknown as FilterAst
}

/**
 * Build a concise Chinese badge summary describing a plugin's static scope filter and
 * optional count of dynamic per-channel override rules.
 *
 * @param filter - Static plugin `filter` AST (`null` / `undefined` means all channels).
 * @param channelRuleCount - Optional count of scoped dynamic `channel_rules` rows.
 * @returns Short human-readable Chinese scope label.
 */
export function summarizePluginScope(
  filter: FilterAst | null | undefined,
  channelRuleCount = 0,
): string {
  const decoded = decompileFilterToPreset(filter)
  let baseLabel: string
  switch (decoded.mode) {
    case PluginScopePresetMode.ALL:
      baseLabel = SCOPE_LABELS.all
      break
    case PluginScopePresetMode.GROUP_ONLY:
      baseLabel = SCOPE_LABELS.groupOnly
      break
    case PluginScopePresetMode.DIRECT_ONLY:
      baseLabel = SCOPE_LABELS.directOnly
      break
    case PluginScopePresetMode.GUILD_ALLOWLIST:
      baseLabel = `仅限 ${decoded.guildIds.length} 个指定群聊`
      break
    case PluginScopePresetMode.GUILD_BLOCKLIST:
      baseLabel = `已排除 ${decoded.guildIds.length} 个群聊`
      break
    case PluginScopePresetMode.CUSTOM:
      baseLabel = SCOPE_LABELS.custom
      break
  }

  return channelRuleCount > 0 ? `${baseLabel} · ${channelRuleCount} 条单群特例` : baseLabel
}
