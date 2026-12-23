import type { FilterAst } from '@elysia-ai/webui/contracts'
import { FilterScene } from './filter-model.ts'

/** Target identifier dimension supported by space allowlist/blocklist presets. */
export type ScopeTargetField = 'guildId' | 'channelId'

/** Supported quick-selection scope preset modes for per-plugin `filter` configuration. */
export const PluginScopePresetMode = {
  ALL: 'all',
  MULTI_SPACE: 'multi-space',
  DIRECT_ONLY: 'direct-only',
  PLATFORM_ONLY: 'platform-only',
  SPACE_ALLOWLIST: 'space-allowlist',
  SPACE_BLOCKLIST: 'space-blocklist',
  CUSTOM: 'custom',
} as const

/** Union of all {@link PluginScopePresetMode} identifiers. */
export type PluginScopePresetMode =
  (typeof PluginScopePresetMode)[keyof typeof PluginScopePresetMode]

/** Known cross-platform identifiers offered as quick checkbox filters. */
export const KNOWN_SCOPE_PLATFORMS: readonly string[] = [
  'qq',
  'onebot',
  'discord',
  'telegram',
  'lark',
  'satori',
  'bililive',
  'webui',
]

/** Canonical cross-platform conversation scene values offered as quick checkbox filters. */
export const KNOWN_SCOPE_SCENES: readonly FilterScene[] = [
  FilterScene.DIRECT,
  FilterScene.GROUP,
  FilterScene.CHANNEL,
  FilterScene.THREAD,
  FilterScene.LIVE,
  FilterScene.WEBUI,
]

/** Localized labels for canonical cross-platform {@link KNOWN_SCOPE_SCENES}. */
export const SCOPE_SCENE_LABELS: Readonly<Record<string, string>> = {
  [FilterScene.DIRECT]: '私聊会话',
  [FilterScene.GROUP]: '群组 / 群聊',
  [FilterScene.CHANNEL]: '服务器子频道',
  [FilterScene.THREAD]: '子话题 / 线程',
  [FilterScene.LIVE]: '直播间',
  [FilterScene.WEBUI]: 'WebUI 对话',
}

/** Decoded representation returned by {@link decompileFilterToPreset}. */
export interface DecodedScopePreset {
  readonly mode: PluginScopePresetMode
  readonly targetField: ScopeTargetField
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  readonly scenes: readonly string[]
  /** Whether the rule excludes direct messages (`isDirect == false` or legacy `guildId not_null`). */
  readonly isGroupOnly: boolean
  /** Original AST preserved verbatim whenever `mode` is `'custom'`. */
  readonly customAst: FilterAst | null
}

/** Input draft accepted by {@link compilePresetToFilter}. */
export interface ScopePresetDraft {
  readonly mode: PluginScopePresetMode
  readonly targetField?: ScopeTargetField
  readonly guildIds?: readonly string[]
  readonly platforms?: readonly string[]
  readonly scenes?: readonly string[]
  readonly isGroupOnly?: boolean
  readonly customAst?: FilterAst | null
}

const FILTER_FIELD_GUILD_ID = 'guildId'
const FILTER_FIELD_CHANNEL_ID = 'channelId'
const FILTER_FIELD_PLATFORM = 'platform'
const FILTER_FIELD_SCENE = 'scene'
const FILTER_FIELD_IS_DIRECT = 'isDirect'

const FILTER_OP = {
  EQ: 'eq',
  IN: 'in',
  NIN: 'nin',
  IS_NULL: 'is_null',
  NOT_NULL: 'not_null',
  AND: 'and',
} as const

type SpaceListPresetMode =
  | typeof PluginScopePresetMode.SPACE_ALLOWLIST
  | typeof PluginScopePresetMode.SPACE_BLOCKLIST

const TARGET_FIELD_LABELS: Readonly<Record<ScopeTargetField, string>> = {
  [FILTER_FIELD_GUILD_ID]: '空间 / 群组',
  [FILTER_FIELD_CHANNEL_ID]: '频道 / 房间',
}

const SCOPE_LABELS = {
  all: '全平台与场景',
  multiSpace: '仅多人空间',
  directOnly: '仅私聊会话',
  platformOnlyEmpty: '按接入平台限定',
  platformPrefix: '平台 ',
  scenePrefix: '场景 ',
  custom: '自定义组合规则',
  allowlistPrefix: '仅限 ',
  blocklistPrefix: '已排除 ',
  itemSeparator: '、',
  clauseSeparator: ' · ',
  overrideSuffix: ' 条作用域特例',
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

function isGuildIdNullPredicate(
  node: FilterAst,
  targetOp: typeof FILTER_OP.IS_NULL | typeof FILTER_OP.NOT_NULL,
): boolean {
  return node.op === targetOp && node.field === FILTER_FIELD_GUILD_ID
}

function isDirectEquals(node: FilterAst, expected: boolean): boolean {
  return (
    node.op === FILTER_OP.EQ && node.field === FILTER_FIELD_IS_DIRECT && node.value === expected
  )
}

function extractStringInClause(
  node: FilterAst,
  targetOp: typeof FILTER_OP.IN | typeof FILTER_OP.NIN,
  targetField:
    | typeof FILTER_FIELD_GUILD_ID
    | typeof FILTER_FIELD_CHANNEL_ID
    | typeof FILTER_FIELD_PLATFORM
    | typeof FILTER_FIELD_SCENE,
): readonly string[] | null {
  if (node.op !== targetOp || node.field !== targetField) return null
  return extractNonEmptyStringList(node.values)
}

function extractSpaceListClause(node: FilterAst): {
  readonly mode: SpaceListPresetMode
  readonly targetField: ScopeTargetField
  readonly ids: readonly string[]
} | null {
  for (const field of [FILTER_FIELD_GUILD_ID, FILTER_FIELD_CHANNEL_ID] as const) {
    const allowIds = extractStringInClause(node, FILTER_OP.IN, field)
    if (allowIds !== null) {
      return { mode: PluginScopePresetMode.SPACE_ALLOWLIST, targetField: field, ids: allowIds }
    }
    const blockIds = extractStringInClause(node, FILTER_OP.NIN, field)
    if (blockIds !== null) {
      return { mode: PluginScopePresetMode.SPACE_BLOCKLIST, targetField: field, ids: blockIds }
    }
  }
  return null
}

function createDecodedPreset(params: {
  readonly mode: PluginScopePresetMode
  readonly targetField?: ScopeTargetField
  readonly guildIds?: readonly string[]
  readonly platforms?: readonly string[]
  readonly scenes?: readonly string[]
  readonly isGroupOnly?: boolean
  readonly customAst?: FilterAst | null
}): DecodedScopePreset {
  return {
    mode: params.mode,
    targetField: params.targetField ?? FILTER_FIELD_GUILD_ID,
    guildIds: params.guildIds ?? [],
    platforms: params.platforms ?? [],
    scenes: params.scenes ?? [],
    isGroupOnly: params.isGroupOnly ?? false,
    customAst: params.customAst ?? null,
  }
}

interface ParsedCompoundClauses {
  spaceMode: SpaceListPresetMode | null
  targetField: ScopeTargetField
  guildIds: readonly string[]
  platforms: readonly string[]
  scenes: readonly string[]
  hasPlatformClause: boolean
  hasSceneClause: boolean
  hasMultiSpaceGuard: boolean
}

function consumeCompoundChild(child: FilterAst, acc: ParsedCompoundClauses): boolean {
  const spaceClause = extractSpaceListClause(child)
  if (spaceClause !== null) {
    if (acc.spaceMode !== null) return false
    acc.spaceMode = spaceClause.mode
    acc.targetField = spaceClause.targetField
    acc.guildIds = spaceClause.ids
    return true
  }

  const allowPlatforms = extractStringInClause(child, FILTER_OP.IN, FILTER_FIELD_PLATFORM)
  if (allowPlatforms !== null) {
    if (acc.hasPlatformClause) return false
    acc.hasPlatformClause = true
    acc.platforms = allowPlatforms
    return true
  }

  const allowScenes = extractStringInClause(child, FILTER_OP.IN, FILTER_FIELD_SCENE)
  if (allowScenes !== null) {
    if (acc.hasSceneClause) return false
    acc.hasSceneClause = true
    acc.scenes = allowScenes
    return true
  }

  if (isDirectEquals(child, false) || isGuildIdNullPredicate(child, FILTER_OP.NOT_NULL)) {
    if (acc.hasMultiSpaceGuard) return false
    acc.hasMultiSpaceGuard = true
    return true
  }

  return false
}

function decodeCompoundAndFilter(children: readonly FilterAst[]): DecodedScopePreset | null {
  if (children.length === 0) return null
  const acc: ParsedCompoundClauses = {
    spaceMode: null,
    targetField: FILTER_FIELD_GUILD_ID,
    guildIds: [],
    platforms: [],
    scenes: [],
    hasPlatformClause: false,
    hasSceneClause: false,
    hasMultiSpaceGuard: false,
  }

  for (const child of children) {
    if (!consumeCompoundChild(child, acc)) return null
  }

  if (acc.spaceMode !== null) {
    if (acc.hasMultiSpaceGuard && acc.spaceMode !== PluginScopePresetMode.SPACE_BLOCKLIST) {
      return null
    }
    return createDecodedPreset({
      mode: acc.spaceMode,
      targetField: acc.targetField,
      guildIds: acc.guildIds,
      platforms: acc.platforms,
      scenes: acc.scenes,
      isGroupOnly: acc.hasMultiSpaceGuard,
    })
  }

  if (acc.hasPlatformClause) {
    return createDecodedPreset({
      mode: PluginScopePresetMode.PLATFORM_ONLY,
      platforms: acc.platforms,
      scenes: acc.scenes,
      isGroupOnly: acc.hasMultiSpaceGuard,
    })
  }

  return null
}

/**
 * Losslessly decompile a persisted plugin {@link FilterAst} into a cross-platform scope preset.
 * Recognizes legacy `guildId` `not_null` / `is_null` predicates alongside modern `isDirect`,
 * `platform`, `scene`, and `channelId` shapes. Any unrecognized AST stays verbatim in `'custom'`.
 *
 * @param filter - Plugin filter AST (`null` / `undefined` means active across all platforms/scenes).
 * @returns Structured preset descriptor ready for {@link PluginScopeFilterPanel}.
 */
export function decompileFilterToPreset(filter: FilterAst | null | undefined): DecodedScopePreset {
  if (!filter) {
    return createDecodedPreset({ mode: PluginScopePresetMode.ALL })
  }
  if (isDirectEquals(filter, false) || isGuildIdNullPredicate(filter, FILTER_OP.NOT_NULL)) {
    return createDecodedPreset({ mode: PluginScopePresetMode.MULTI_SPACE, isGroupOnly: true })
  }
  if (isDirectEquals(filter, true) || isGuildIdNullPredicate(filter, FILTER_OP.IS_NULL)) {
    return createDecodedPreset({ mode: PluginScopePresetMode.DIRECT_ONLY })
  }

  const allowPlatforms = extractStringInClause(filter, FILTER_OP.IN, FILTER_FIELD_PLATFORM)
  if (allowPlatforms !== null) {
    return createDecodedPreset({
      mode: PluginScopePresetMode.PLATFORM_ONLY,
      platforms: allowPlatforms,
    })
  }

  const spaceClause = extractSpaceListClause(filter)
  if (spaceClause !== null) {
    return createDecodedPreset({
      mode: spaceClause.mode,
      targetField: spaceClause.targetField,
      guildIds: spaceClause.ids,
    })
  }

  if (filter.op === FILTER_OP.AND) {
    const decoded = decodeCompoundAndFilter(filter.children)
    if (decoded !== null) return decoded
  }

  return createDecodedPreset({ mode: PluginScopePresetMode.CUSTOM, customAst: filter })
}

function finalizeConjunctionClauses(clauses: readonly FilterAst[]): FilterAst | null {
  const [firstClause] = clauses
  if (firstClause === undefined) return null
  if (clauses.length === 1) return firstClause
  return { op: FILTER_OP.AND, children: clauses }
}

function buildOptionalDimensionClauses(preset: ScopePresetDraft): FilterAst[] {
  const platforms = normalizeUniqueStrings(preset.platforms)
  const scenes = normalizeUniqueStrings(preset.scenes)
  const clauses: FilterAst[] = []
  if (platforms.length > 0) {
    clauses.push({ op: FILTER_OP.IN, field: FILTER_FIELD_PLATFORM, values: platforms })
  }
  if (scenes.length > 0) {
    clauses.push({ op: FILTER_OP.IN, field: FILTER_FIELD_SCENE, values: scenes })
  }
  return clauses
}

function buildSpaceListFilter(
  mode: SpaceListPresetMode,
  preset: ScopePresetDraft,
): FilterAst | null {
  const targetField: ScopeTargetField =
    preset.targetField === FILTER_FIELD_CHANNEL_ID ? FILTER_FIELD_CHANNEL_ID : FILTER_FIELD_GUILD_ID
  const ids = normalizeUniqueStrings(preset.guildIds)
  const clauses = buildOptionalDimensionClauses(preset)
  if (mode === PluginScopePresetMode.SPACE_BLOCKLIST && preset.isGroupOnly) {
    clauses.push({ op: FILTER_OP.EQ, field: FILTER_FIELD_IS_DIRECT, value: false })
  }
  if (ids.length > 0) {
    clauses.push({
      op: mode === PluginScopePresetMode.SPACE_ALLOWLIST ? FILTER_OP.IN : FILTER_OP.NIN,
      field: targetField,
      values: ids,
    })
  }
  return finalizeConjunctionClauses(clauses)
}

function buildPlatformOnlyFilter(preset: ScopePresetDraft): FilterAst | null {
  const clauses = buildOptionalDimensionClauses(preset)
  if (preset.isGroupOnly) {
    clauses.push({ op: FILTER_OP.EQ, field: FILTER_FIELD_IS_DIRECT, value: false })
  }
  return finalizeConjunctionClauses(clauses)
}

/**
 * Compile a cross-platform scope preset draft back into a strict backend {@link FilterAst}
 * (or `null` when unrestricted). Never emits empty `{}` or empty `values: []` predicates.
 *
 * @param preset - User-edited scope preset draft.
 * @returns Compiled filter AST or `null` when unrestricted.
 */
export function compilePresetToFilter(preset: ScopePresetDraft): FilterAst | null {
  switch (preset.mode) {
    case PluginScopePresetMode.ALL:
      return null
    case PluginScopePresetMode.MULTI_SPACE:
      return { op: FILTER_OP.EQ, field: FILTER_FIELD_IS_DIRECT, value: false }
    case PluginScopePresetMode.DIRECT_ONLY:
      return { op: FILTER_OP.EQ, field: FILTER_FIELD_IS_DIRECT, value: true }
    case PluginScopePresetMode.PLATFORM_ONLY:
      return buildPlatformOnlyFilter(preset)
    case PluginScopePresetMode.SPACE_ALLOWLIST:
    case PluginScopePresetMode.SPACE_BLOCKLIST:
      return buildSpaceListFilter(preset.mode, preset)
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

function formatSceneLabel(scene: string): string {
  return SCOPE_SCENE_LABELS[scene] ?? scene
}

function formatExtraQualifiers(decoded: DecodedScopePreset): string {
  const parts: string[] = []
  if (decoded.platforms.length > 0) {
    parts.push(
      `${SCOPE_LABELS.platformPrefix}${decoded.platforms.join(SCOPE_LABELS.itemSeparator)}`,
    )
  }
  if (decoded.scenes.length > 0) {
    parts.push(
      `${SCOPE_LABELS.scenePrefix}${decoded.scenes.map(formatSceneLabel).join(SCOPE_LABELS.itemSeparator)}`,
    )
  }
  return parts.join(SCOPE_LABELS.clauseSeparator)
}

/**
 * Build a concise Chinese badge summary describing a plugin's cross-platform static scope filter
 * and optional count of dynamic scoped override rules.
 *
 * @param filter - Static plugin `filter` AST (`null` / `undefined` means all platforms/scenes).
 * @param overrideRuleCount - Optional count of scoped dynamic `channel_rules` rows.
 * @returns Short human-readable Chinese scope label.
 */
export function summarizePluginScope(
  filter: FilterAst | null | undefined,
  overrideRuleCount = 0,
): string {
  const decoded = decompileFilterToPreset(filter)
  const targetLabel = TARGET_FIELD_LABELS[decoded.targetField]
  const segments: string[] = []

  switch (decoded.mode) {
    case PluginScopePresetMode.ALL:
      segments.push(SCOPE_LABELS.all)
      break
    case PluginScopePresetMode.MULTI_SPACE:
      segments.push(SCOPE_LABELS.multiSpace)
      break
    case PluginScopePresetMode.DIRECT_ONLY:
      segments.push(SCOPE_LABELS.directOnly)
      break
    case PluginScopePresetMode.PLATFORM_ONLY: {
      const qualifiers = formatExtraQualifiers(decoded)
      segments.push(qualifiers.length > 0 ? qualifiers : SCOPE_LABELS.platformOnlyEmpty)
      break
    }
    case PluginScopePresetMode.SPACE_ALLOWLIST:
    case PluginScopePresetMode.SPACE_BLOCKLIST: {
      const listPrefix =
        decoded.mode === PluginScopePresetMode.SPACE_ALLOWLIST
          ? SCOPE_LABELS.allowlistPrefix
          : SCOPE_LABELS.blocklistPrefix
      segments.push(
        decoded.guildIds.length > 0
          ? `${listPrefix}${decoded.guildIds.length} 个${targetLabel}`
          : SCOPE_LABELS.platformOnlyEmpty,
      )
      const qualifiers = formatExtraQualifiers(decoded)
      if (qualifiers.length > 0) segments.push(qualifiers)
      break
    }
    case PluginScopePresetMode.CUSTOM:
      segments.push(SCOPE_LABELS.custom)
      break
  }

  if (overrideRuleCount > 0) {
    segments.push(`${overrideRuleCount}${SCOPE_LABELS.overrideSuffix}`)
  }
  return segments.join(SCOPE_LABELS.clauseSeparator)
}
