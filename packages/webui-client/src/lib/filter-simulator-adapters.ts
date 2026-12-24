import type {
  FilterField as ContractFilterField,
  ControlPlaneBotDetail,
  ControlPlaneChannelSummary,
  ControlPlaneInstalledPluginSummary,
  FilterEvalInput,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { useContext, useEffect, useMemo, useState } from 'react'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from './rpc-client.ts'

/** Sentinel `<option>` value revealing the inline custom platform text input. */
export const CUSTOM_PLATFORM_OPTION_VALUE = '__custom__'

const WEBUI_PLUGIN_PACKAGE = '@elysia-ai/plugin-webui'
const WEBUI_PLATFORM_ID = 'webui'
const DEFAULT_FALLBACK_SCENE: SimulatorSceneId = 'webui'
const DEFAULT_PLATFORM_SCENE: SimulatorSceneId = 'group'
const RECENT_CHANNELS_FETCH_LIMIT = 30
const COMMUNITY_ADAPTER_PACKAGE_PATTERN = /(?:^|\/)(?:elysia-ai-)?plugin-adapter-([a-z0-9_-]+)$/i
const GUILD_SCENES: ReadonlySet<SimulatorSceneId> = new Set(['group', 'channel', 'thread'])
const RESET_CHANNEL_FROM_SCENES: ReadonlySet<SimulatorSceneId> = new Set([
  'group',
  'direct',
  'live',
  'webui',
])
const DEFAULT_COMMUNITY_SCENES: readonly SimulatorSceneId[] = [
  'group',
  'direct',
  'channel',
  'thread',
]
const ALL_SIMULATOR_SCENES: readonly SimulatorSceneId[] = [
  'group',
  'direct',
  'channel',
  'thread',
  'live',
  'webui',
]

/** Canonical cross-platform scene identifiers supported by the simulator. */
export type SimulatorSceneId = 'direct' | 'group' | 'channel' | 'thread' | 'live' | 'webui'

/** Human-readable Chinese scene labels displayed inside the `会话场景` select. */
export const SIMULATOR_SCENE_LABELS: Readonly<Record<SimulatorSceneId, string>> = {
  group: '群聊 (group)',
  direct: '私聊会话 (direct)',
  channel: '频道子频道 (channel)',
  thread: '子话题 / 帖子 (thread)',
  live: '直播间 (live)',
  webui: 'WebUI 本地对话 (webui)',
}

/** Platform metadata describing a mounted, live, or rule-referenced adapter. */
export interface SimulatorAdapterProfile {
  readonly platform: string
  readonly label: string
  readonly sourceTag: string
  readonly scenes: readonly SimulatorSceneId[]
  readonly isMounted: boolean
  readonly isEnabled: boolean
  readonly isRuleReferenced: boolean
}

/** Controlled state draft shared across `PluginScopeFilterPanel` and `DryRunPanel`. */
export interface SimulatorSampleDraft {
  readonly platform: string
  readonly isCustomPlatform: boolean
  readonly scene: SimulatorSceneId
  readonly botId: string
  readonly guildId: string
  readonly channelId: string
  readonly threadId: string
  readonly userId: string
  readonly platformUid: string
  readonly text: string
  readonly level: string
  readonly levelId: string
  readonly locale: string
  readonly isMentionedSelf: boolean
  readonly isBot: boolean
  readonly isSelf: boolean
}

/** Resolved dynamic simulator context derived from mounted adapters and soft-queried channels. */
export interface MountedSimulatorContext {
  readonly platforms: readonly SimulatorAdapterProfile[]
  readonly defaultProfile: SimulatorAdapterProfile
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly recentChannels: readonly ControlPlaneChannelSummary[]
}

/** Controlled simulator state and derived runtime input returned by {@link useSimulatorDraftController}. */
export interface SimulatorDraftController {
  readonly draft: SimulatorSampleDraft
  readonly setDraft: (nextDraft: SimulatorSampleDraft) => void
  readonly evalInput: FilterEvalInput
  readonly context: MountedSimulatorContext
}

/** Check whether a conversation scene carries a parent space / group `guildId`. */
export function hasGuildForScene(scene: SimulatorSceneId): boolean {
  return GUILD_SCENES.has(scene)
}

interface KnownAdapterSpec {
  readonly platform: string
  readonly label: string
  readonly scenes: readonly SimulatorSceneId[]
}

const KNOWN_ADAPTER_SPECS: Readonly<Record<string, KnownAdapterSpec>> = {
  '@elysia-ai/plugin-adapter-qq': {
    platform: 'qq',
    label: 'QQ 官方',
    scenes: ['group', 'direct', 'channel'],
  },
  '@elysia-ai/plugin-adapter-onebot': {
    platform: 'onebot',
    label: 'OneBot',
    scenes: ['group', 'direct'],
  },
  '@elysia-ai/plugin-adapter-discord': {
    platform: 'discord',
    label: 'Discord',
    scenes: ['channel', 'thread', 'direct'],
  },
  '@elysia-ai/plugin-adapter-telegram': {
    platform: 'telegram',
    label: 'Telegram',
    scenes: ['group', 'thread', 'direct'],
  },
  '@elysia-ai/plugin-adapter-lark': {
    platform: 'lark',
    label: '飞书 Lark',
    scenes: ['group', 'thread', 'direct'],
  },
  '@elysia-ai/plugin-adapter-bililive': {
    platform: 'bililive',
    label: 'B 站直播',
    scenes: ['live'],
  },
  '@elysia-ai/plugin-adapter-satori': {
    platform: 'satori',
    label: 'Satori 联邦',
    scenes: ['group', 'channel', 'thread', 'direct'],
  },
  [WEBUI_PLUGIN_PACKAGE]: {
    platform: WEBUI_PLATFORM_ID,
    label: 'WebUI 控制台对话',
    scenes: ['webui'],
  },
}

const KNOWN_PLATFORM_SPEC_MAP: ReadonlyMap<string, KnownAdapterSpec> = new Map(
  Object.values(KNOWN_ADAPTER_SPECS).map((spec) => [spec.platform, spec]),
)

const EMPTY_BOTS: readonly ControlPlaneBotDetail[] = []
const EMPTY_CHANNELS: readonly ControlPlaneChannelSummary[] = []
const EMPTY_CATALOG_ITEMS: readonly ControlPlaneInstalledPluginSummary[] = []
const DETACHED_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
})

const WEBUI_FALLBACK_PROFILE: SimulatorAdapterProfile = {
  platform: WEBUI_PLATFORM_ID,
  label: 'WebUI 控制台对话',
  sourceTag: 'core-webui',
  scenes: ['webui'],
  isMounted: true,
  isEnabled: true,
  isRuleReferenced: false,
}

const SCENE_DEFAULT_IDS: Readonly<
  Record<
    SimulatorSceneId,
    {
      readonly guildId: string
      readonly channelId: string
      readonly threadId: string
      readonly userId: string
    }
  >
> = {
  group: { guildId: '10086', channelId: '10086', threadId: '', userId: 'u_1001' },
  channel: { guildId: '90001', channelId: '90002', threadId: '', userId: 'u_1001' },
  thread: { guildId: '90001', channelId: '90002', threadId: 'thread_01', userId: 'u_1001' },
  direct: { guildId: '', channelId: 'dm:42', threadId: '', userId: 'u_1001' },
  live: { guildId: '', channelId: '21452505', threadId: '', userId: 'u_viewer' },
  webui: { guildId: '', channelId: 'webui:studio', threadId: '', userId: 'u_owner' },
}

const EMPTY_DRAFT_EXTRAS = {
  botId: '',
  platformUid: '',
  text: '',
  level: '',
  levelId: '',
  locale: '',
  isMentionedSelf: false,
  isBot: false,
  isSelf: false,
} as const

function trimNonEmpty(rawValue: string): string | undefined {
  const trimmed = rawValue.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveAdapterSpecFromCatalogItem(
  item: ControlPlaneInstalledPluginSummary,
): KnownAdapterSpec | null {
  const knownSpec = KNOWN_ADAPTER_SPECS[item.packageName]
  if (knownSpec) return knownSpec
  if (item.manifest.kind !== 'adapter') return null
  const match = COMMUNITY_ADAPTER_PACKAGE_PATTERN.exec(item.packageName)
  const inferredPlatform = match?.[1]?.toLowerCase() ?? item.manifest.name.toLowerCase()
  return {
    platform: inferredPlatform,
    label: item.manifest.displayName || inferredPlatform,
    scenes: DEFAULT_COMMUNITY_SCENES,
  }
}

function resolveProfileForPlatform(
  platform: string,
  profiles: readonly SimulatorAdapterProfile[],
): SimulatorAdapterProfile | null {
  return profiles.find((profile) => profile.platform === platform) ?? null
}

/**
 * Look up allowed simulator scenes for a given platform identifier.
 *
 * @param platform - Target platform ID (or empty string for custom input).
 * @param profiles - Dynamic adapter profiles returned by {@link useMountedSimulatorContext}.
 * @returns Ordered valid scenes for the platform.
 */
export function listScenesForPlatform(
  platform: string,
  profiles: readonly SimulatorAdapterProfile[],
): readonly SimulatorSceneId[] {
  const matched = resolveProfileForPlatform(platform, profiles)
  if (matched) return matched.scenes
  const known = KNOWN_PLATFORM_SPEC_MAP.get(platform)
  return known ? known.scenes : ALL_SIMULATOR_SCENES
}

/**
 * Format a concise human-readable `<option>` label for a simulator adapter profile.
 *
 * @param profile - Adapter profile metadata.
 * @returns Option display text including source tag and unmounted hint when applicable.
 */
export function formatAdapterOptionLabel(profile: SimulatorAdapterProfile): string {
  if (profile.isRuleReferenced && !profile.isMounted) {
    return `${profile.label} (${profile.platform})（规则引用·未装载）`
  }
  const sourceSuffix = profile.sourceTag.length > 0 ? ` · ${profile.sourceTag}` : ''
  return `${profile.label} (${profile.platform})${sourceSuffix}`
}

/**
 * Build an initial {@link SimulatorSampleDraft} tailored to a selected adapter profile.
 *
 * @param profile - Default adapter profile chosen when opening the simulator.
 * @param bots - Live registered bots used to prefill a realistic `botId` when available.
 * @returns Complete initialized simulator draft.
 */
export function createInitialSimulatorDraft(
  profile: SimulatorAdapterProfile,
  bots: readonly ControlPlaneBotDetail[] = [],
): SimulatorSampleDraft {
  const scene = profile.scenes[0] ?? DEFAULT_FALLBACK_SCENE
  const sceneIds = SCENE_DEFAULT_IDS[scene]
  const matchedBot = bots.find((bot) => bot.platform === profile.platform)
  return {
    platform: profile.platform,
    isCustomPlatform: false,
    scene,
    ...EMPTY_DRAFT_EXTRAS,
    botId: matchedBot?.botId ?? '',
    guildId: sceneIds.guildId,
    channelId: sceneIds.channelId,
    threadId: sceneIds.threadId,
    userId: sceneIds.userId,
  }
}

function resolveNextChannelId(
  currentDraft: SimulatorSampleDraft,
  nextScene: SimulatorSceneId,
  nextGuildId: string,
  defaultChannelId: string,
): string {
  if (nextScene === 'group') return nextGuildId || defaultChannelId
  if (RESET_CHANNEL_FROM_SCENES.has(currentDraft.scene)) return defaultChannelId
  return currentDraft.channelId || defaultChannelId
}

/**
 * Transition a draft cleanly to a different conversation scene while resetting scene-specific
 * placeholder IDs only when switching into a structurally incompatible scene (e.g. `direct`/`live`).
 *
 * @param currentDraft - Previous simulator draft state.
 * @param nextScene - Newly chosen scene identifier.
 * @returns Updated simulator draft with consistent `isDirect` / `guildId` / `channelId`.
 */
export function applySceneChangeToDraft(
  currentDraft: SimulatorSampleDraft,
  nextScene: SimulatorSceneId,
): SimulatorSampleDraft {
  const defaults = SCENE_DEFAULT_IDS[nextScene]
  const nextGuildId = hasGuildForScene(nextScene) ? currentDraft.guildId || defaults.guildId : ''
  const nextChannelId = resolveNextChannelId(
    currentDraft,
    nextScene,
    nextGuildId,
    defaults.channelId,
  )
  const nextThreadId = nextScene === 'thread' ? currentDraft.threadId || defaults.threadId : ''
  return {
    ...currentDraft,
    scene: nextScene,
    guildId: nextGuildId,
    channelId: nextChannelId,
    threadId: nextThreadId,
    userId: currentDraft.userId || defaults.userId,
  }
}

/**
 * Transition a draft cleanly when switching the selected platform, snapping `scene`
 * into the platform's supported scene list when needed.
 *
 * @param currentDraft - Previous simulator draft state.
 * @param nextPlatform - Newly selected platform identifier.
 * @param profiles - Dynamic adapter profiles.
 * @param bots - Live registered bots for prefilling `botId`.
 * @returns Updated simulator draft.
 */
export function applyPlatformChangeToDraft(
  currentDraft: SimulatorSampleDraft,
  nextPlatform: string,
  profiles: readonly SimulatorAdapterProfile[],
  bots: readonly ControlPlaneBotDetail[],
): SimulatorSampleDraft {
  const validScenes = listScenesForPlatform(nextPlatform, profiles)
  const nextScene = validScenes.includes(currentDraft.scene)
    ? currentDraft.scene
    : (validScenes[0] ?? DEFAULT_PLATFORM_SCENE)
  const matchedBot = bots.find((bot) => bot.platform === nextPlatform)
  const defaults = SCENE_DEFAULT_IDS[nextScene]
  return {
    ...currentDraft,
    platform: nextPlatform,
    isCustomPlatform: false,
    scene: nextScene,
    botId: matchedBot?.botId ?? currentDraft.botId,
    guildId: defaults.guildId,
    channelId: defaults.channelId,
    threadId: defaults.threadId,
    userId: currentDraft.userId || defaults.userId,
  }
}

/**
 * Populate a simulator draft from a real recorded conversation row returned by
 * `channels/listChannels`.
 *
 * @param currentDraft - Previous simulator draft state.
 * @param channel - Recorded channel metadata row.
 * @returns Draft prefilled with the channel's real platform, scene, guildId, and channelId.
 */
export function applyRecordedChannelToDraft(
  currentDraft: SimulatorSampleDraft,
  channel: ControlPlaneChannelSummary,
): SimulatorSampleDraft {
  const nextScene: SimulatorSceneId = channel.type
  const isThread = nextScene === 'thread'
  return {
    ...currentDraft,
    platform: channel.platform,
    isCustomPlatform: false,
    scene: nextScene,
    botId: channel.primaryBotId ?? currentDraft.botId,
    guildId: nextScene === 'direct' ? '' : (channel.guildId ?? ''),
    channelId: channel.channelId,
    threadId: isThread ? currentDraft.threadId : '',
  }
}

/**
 * Convert a {@link SimulatorSampleDraft} into a strict runtime {@link FilterEvalInput}.
 * Enforces real DM isolation (`isDirect === true` when `scene === 'direct'`, omitting `guildId`).
 *
 * @param draft - Controlled simulator form draft.
 * @param referencedFields - Optional referenced fields so unset optional flags stay accurate.
 * @returns Strict runtime evaluation input payload.
 */
export function buildSimulatorEvalInput(
  draft: SimulatorSampleDraft,
  referencedFields?: ReadonlySet<ContractFilterField>,
): FilterEvalInput {
  const isDirect = draft.scene === 'direct'
  const platform = trimNonEmpty(draft.platform)
  const botId = trimNonEmpty(draft.botId)
  const guildId = isDirect ? undefined : trimNonEmpty(draft.guildId)
  const channelId = trimNonEmpty(draft.channelId)
  const threadId = trimNonEmpty(draft.threadId)
  const userId = trimNonEmpty(draft.userId)
  const platformUid = trimNonEmpty(draft.platformUid)
  const text = trimNonEmpty(draft.text)
  const locale = trimNonEmpty(draft.locale)
  const rawLevel = trimNonEmpty(draft.level)
  const parsedLevel = rawLevel !== undefined ? Number(rawLevel) : undefined
  const validLevel =
    parsedLevel !== undefined && Number.isFinite(parsedLevel) ? parsedLevel : undefined
  const levelId = trimNonEmpty(draft.levelId)
  const hasPrincipal = validLevel !== undefined || levelId !== undefined

  return {
    ...(platform !== undefined ? { platform } : {}),
    ...(botId !== undefined ? { botId } : {}),
    scene: draft.scene,
    ...(guildId !== undefined ? { guildId } : {}),
    ...(channelId !== undefined ? { channelId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(platformUid !== undefined ? { platformUid } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(locale !== undefined ? { locale } : {}),
    isDirect,
    ...(draft.isMentionedSelf || referencedFields?.has('isMentionedSelf')
      ? { isMentionedSelf: draft.isMentionedSelf }
      : {}),
    ...(draft.isBot || referencedFields?.has('isBot') ? { isBot: draft.isBot } : {}),
    ...(draft.isSelf || referencedFields?.has('isSelf') ? { isSelf: draft.isSelf } : {}),
    ...(hasPrincipal
      ? {
          principal: {
            ...(validLevel !== undefined ? { level: validLevel } : {}),
            ...(levelId !== undefined ? { levelId } : {}),
          },
        }
      : {}),
  }
}

function buildDynamicAdapterProfiles(params: {
  readonly catalogItems: readonly ControlPlaneInstalledPluginSummary[]
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly preferredPlatforms: readonly string[]
}): readonly SimulatorAdapterProfile[] {
  const byPlatform = new Map<string, SimulatorAdapterProfile>()
  const preferredSet = new Set(params.preferredPlatforms)

  for (const item of params.catalogItems) {
    if (item.entries.length === 0) continue
    const spec = resolveAdapterSpecFromCatalogItem(item)
    if (!spec) continue
    const isEnabled = item.entries.some((entry) => entry.enabled)
    const firstEntryId = item.entries[0]?.id ?? item.packageName
    byPlatform.set(spec.platform, {
      platform: spec.platform,
      label: spec.label,
      sourceTag: firstEntryId,
      scenes: spec.scenes,
      isMounted: true,
      isEnabled,
      isRuleReferenced: preferredSet.has(spec.platform),
    })
  }

  for (const bot of params.bots) {
    if (byPlatform.has(bot.platform)) continue
    const known = KNOWN_PLATFORM_SPEC_MAP.get(bot.platform)
    byPlatform.set(bot.platform, {
      platform: bot.platform,
      label: known?.label ?? bot.platform,
      sourceTag: bot.botId,
      scenes: known?.scenes ?? DEFAULT_COMMUNITY_SCENES,
      isMounted: true,
      isEnabled: true,
      isRuleReferenced: preferredSet.has(bot.platform),
    })
  }

  for (const platform of params.preferredPlatforms) {
    if (byPlatform.has(platform)) continue
    const known = KNOWN_PLATFORM_SPEC_MAP.get(platform)
    byPlatform.set(platform, {
      platform,
      label: known?.label ?? platform,
      sourceTag: '',
      scenes: known?.scenes ?? ALL_SIMULATOR_SCENES,
      isMounted: false,
      isEnabled: false,
      isRuleReferenced: true,
    })
  }

  if (byPlatform.size === 0) {
    byPlatform.set(WEBUI_PLATFORM_ID, WEBUI_FALLBACK_PROFILE)
  }

  return [...byPlatform.values()]
}

function pickDefaultAdapterProfile(
  profiles: readonly SimulatorAdapterProfile[],
  preferredPlatforms: readonly string[],
): SimulatorAdapterProfile {
  for (const platform of preferredPlatforms) {
    const referenced = resolveProfileForPlatform(platform, profiles)
    if (referenced) return referenced
  }
  const firstEnabledExternal = profiles.find(
    (profile) => profile.isMounted && profile.isEnabled && profile.platform !== WEBUI_PLATFORM_ID,
  )
  if (firstEnabledExternal) return firstEnabledExternal
  const firstExternal = profiles.find(
    (profile) => profile.isMounted && profile.platform !== WEBUI_PLATFORM_ID,
  )
  if (firstExternal) return firstExternal
  return (
    resolveProfileForPlatform(WEBUI_PLATFORM_ID, profiles) ?? profiles[0] ?? WEBUI_FALLBACK_PROFILE
  )
}

async function runSoftQuery<TResult>(
  load: () => Promise<TResult>,
  fallback: TResult,
): Promise<TResult> {
  try {
    return await load()
  } catch {
    return fallback
  }
}

/**
 * Dynamically discover mounted/configured adapters (`plugins/catalog`), live bots
 * (`channels/listBots`), and recent conversations (`channels/listChannels`) with soft
 * fallbacks on offline services.
 *
 * @param rpcClient - Optional control-plane RPC client.
 * @param preferredPlatformsFromAst - Positive `platform` values referenced by the active rule AST.
 * @returns Dynamic adapter profiles, preferred default selection, live bots, and recent channels.
 */
export function useMountedSimulatorContext(
  rpcClient: ControlPlaneRpcClient | undefined,
  preferredPlatformsFromAst: readonly string[],
): MountedSimulatorContext {
  const existingQueryClient = useContext(QueryClientContext)
  const targetQueryClient = existingQueryClient ?? DETACHED_QUERY_CLIENT
  const canQueryRemote = Boolean(rpcClient && existingQueryClient)

  const catalogQuery = useQuery(
    {
      queryKey: STUDIO_QUERY_KEYS.pluginsCatalog,
      enabled: canQueryRemote,
      queryFn: ({ signal }) =>
        runSoftQuery(
          async () => (await rpcClient?.call('plugins/catalog', {}, signal)) ?? null,
          null,
        ),
      retry: false,
    },
    targetQueryClient,
  )

  const botsQuery = useQuery(
    {
      queryKey: STUDIO_QUERY_KEYS.channelsBots,
      enabled: canQueryRemote,
      queryFn: ({ signal }) =>
        runSoftQuery(
          async () => (await rpcClient?.call('channels/listBots', {}, signal))?.items ?? EMPTY_BOTS,
          EMPTY_BOTS,
        ),
      retry: false,
    },
    targetQueryClient,
  )

  const channelsQuery = useQuery(
    {
      queryKey: STUDIO_QUERY_KEYS.channelsList,
      enabled: canQueryRemote,
      queryFn: ({ signal }) =>
        runSoftQuery(
          async () =>
            (
              await rpcClient?.call(
                'channels/listChannels',
                { limit: RECENT_CHANNELS_FETCH_LIMIT },
                signal,
              )
            )?.items ?? EMPTY_CHANNELS,
          EMPTY_CHANNELS,
        ),
      retry: false,
    },
    targetQueryClient,
  )

  const bots = botsQuery.data ?? EMPTY_BOTS
  const recentChannels = channelsQuery.data ?? EMPTY_CHANNELS
  const catalogItems = catalogQuery.data?.items ?? EMPTY_CATALOG_ITEMS

  return useMemo(() => {
    const platforms = buildDynamicAdapterProfiles({
      catalogItems,
      bots,
      preferredPlatforms: preferredPlatformsFromAst,
    })
    const defaultProfile = pickDefaultAdapterProfile(platforms, preferredPlatformsFromAst)
    return {
      platforms,
      defaultProfile,
      bots,
      recentChannels,
    }
  }, [bots, catalogItems, preferredPlatformsFromAst, recentChannels])
}

/**
 * Shared simulator state hook managing dynamic adapter context, controlled sample draft overrides,
 * derived {@link FilterEvalInput}, and parent sample synchronization lifecycle.
 *
 * @param params - Optional RPC client, AST-referenced platforms/fields, and sample change listener.
 * @returns Active draft, updater, compiled evaluation input, and mounted adapter context.
 */
export function useSimulatorDraftController(params: {
  readonly rpcClient: ControlPlaneRpcClient | undefined
  readonly preferredPlatforms: readonly string[]
  readonly referencedFields: ReadonlySet<ContractFilterField>
  readonly onSampleInputChange?: (evalInput: FilterEvalInput | null) => void
}): SimulatorDraftController {
  const { rpcClient, preferredPlatforms, referencedFields, onSampleInputChange } = params
  const context = useMountedSimulatorContext(rpcClient, preferredPlatforms)
  const [draftOverride, setDraftOverride] = useState<SimulatorSampleDraft | null>(null)

  const draft = useMemo(
    () => draftOverride ?? createInitialSimulatorDraft(context.defaultProfile, context.bots),
    [draftOverride, context.bots, context.defaultProfile],
  )
  const evalInput = useMemo(
    () => buildSimulatorEvalInput(draft, referencedFields),
    [draft, referencedFields],
  )

  useEffect(() => {
    onSampleInputChange?.(evalInput)
  }, [evalInput, onSampleInputChange])

  useEffect(() => {
    return () => {
      onSampleInputChange?.(null)
    }
  }, [onSampleInputChange])

  return { draft, setDraft: setDraftOverride, evalInput, context }
}
