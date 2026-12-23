import type {
  ControlPlanePluginDryRunResult,
  ControlPlanePluginEntryView,
  FilterAst,
  FilterEvalInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Layers,
  MessageSquare,
  Play,
  Save,
  ShieldBan,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
import {
  type ComponentType,
  type JSX,
  type RefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  extractErrorMessage,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import {
  type FilterEditorGroupNode,
  FilterScene,
  hydrateEditorTree,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  coerceEntryFilterAst,
  compilePresetToFilter,
  type DecodedScopePreset,
  decompileFilterToPreset,
  KNOWN_SCOPE_PLATFORMS,
  KNOWN_SCOPE_SCENES,
  PluginScopePresetMode,
  SCOPE_SCENE_LABELS,
  type ScopeTargetField,
  summarizePluginScope,
} from '../lib/filter-preset-codec.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import type { UnsavedDraftChangeItem } from '../lib/store.ts'
import { scrollAndPulseElement, useUnsavedDraftRegistration } from '../lib/unsaved-draft-diff.ts'
import { BulkChipInput } from './BulkChipInput.tsx'
import {
  ScopeChannelOverridesSection,
  ScopeErrorAlert,
  useActiveBotsQuery,
  useChannelRulesQuery,
} from './plugin-scope/ScopeChannelOverridesSection.tsx'
import { RuleBuilder } from './RuleBuilder.tsx'
import {
  type FloatingDockSectionItem,
  LunarDiamondDot,
  StudioButton,
  StudioCheckbox,
  StudioCollapse,
  StudioFloatingDock,
  StudioInput,
  StudioSelect,
  useStudioToast,
} from './ui/index.ts'

const SCOPE_SECTION_ID_QUICK = 'quick'
const SCOPE_SECTION_ID_OVERRIDES = 'overrides'
const SCOPE_SECTION_ID_ADVANCED = 'advanced'
const ADVANCED_LOCATE_DELAY_MS = 140
const SCOPE_SECTION_TITLE = '跨平台生效范围'
const ADVANCED_SECTION_TITLE = '高级条件组合'
const SAVE_SCOPE_LABEL = '保存生效范围'
const SCOPE_DRAFT_SOURCE_PREFIX = 'plugin-scope:'
const SCOPE_DRAFT_LABEL_PREFIX = '生效范围 · '
const BOOLEAN_ENABLED_LABEL = '已开启'
const BOOLEAN_DISABLED_LABEL = '已关闭'
const DIRECT_SCENES: ReadonlySet<string> = new Set([FilterScene.DIRECT, FilterScene.WEBUI])

const SCOPE_OUTLINE_SECTIONS: readonly FloatingDockSectionItem[] = [
  { id: SCOPE_SECTION_ID_QUICK, title: '快捷生效范围' },
  { id: SCOPE_SECTION_ID_OVERRIDES, title: '作用域特例覆写' },
  { id: SCOPE_SECTION_ID_ADVANCED, title: '高级组合规则', isAdvanced: true },
]

const DEFAULT_DRY_RUN_PLATFORM = 'discord'
const DEFAULT_DRY_RUN_SCENE = 'channel'
const DEFAULT_DRY_RUN_GUILD_ID = '90001'
const DEFAULT_DRY_RUN_CHANNEL_ID = '90002'
const EMPTY_DIMENSION_SCOPE_ERROR = '请至少填写一个目标 ID，或勾选至少一个平台 / 会话场景后再保存。'
const EMPTY_PLATFORM_SCOPE_ERROR = '请至少勾选一个接入平台或会话场景后再保存。'
const INCOMPLETE_ADVANCED_RULE_ERROR = '高级条件存在未填写完整的项，请补全后再保存。'
const SAVE_SCOPE_ERROR_FALLBACK = '保存生效范围失败'
const HIT_TEST_ERROR_FALLBACK = '规则命中测试失败'

const MODE_CARD_BASE_CLASS =
  'studio-press p-3 rounded-[var(--studio-radius-sm)] border text-left space-y-1 cursor-pointer disabled:opacity-60'
const MODE_CARD_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] hover:bg-[var(--studio-surface-hover)]'
const FILTER_CHIP_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)]'

const TARGET_DIMENSION_META: Readonly<
  Record<
    ScopeTargetField,
    {
      readonly label: string
      readonly placeholder: string
      readonly ariaLabel: string
      readonly removePrefix: string
      readonly duplicateHint: (count: number) => string
    }
  >
> = {
  guildId: {
    label: '空间 / 群组 / 服务器 ID (guildId)',
    placeholder: '输入或粘贴空间 / 群组 / 服务器 ID（支持逗号、空格、换行批量粘贴）…',
    ariaLabel: '批量输入空间或群组 ID',
    removePrefix: '移除空间 ID ',
    duplicateHint: (count) => `已忽略 ${count} 个重复 ID`,
  },
  channelId: {
    label: '频道 / 房间 / 会话 ID (channelId)',
    placeholder: '输入或粘贴频道 / 直播间 / 会话 ID（支持逗号、空格、换行批量粘贴）…',
    ariaLabel: '批量输入频道或房间 ID',
    removePrefix: '移除频道 ID ',
    duplicateHint: (count) => `已忽略 ${count} 个重复 ID`,
  },
}

const CUSTOM_MODE_CARD = {
  title: '自定义组合规则',
  description: '使用 16 字段完整规则构建器',
} as const

interface QuickModeCardSpec {
  readonly mode: Exclude<PluginScopePresetMode, 'custom'>
  readonly title: string
  readonly description: string
}

const MODE_ICONS: Readonly<
  Record<QuickModeCardSpec['mode'], ComponentType<{ className?: string }>>
> = {
  [PluginScopePresetMode.ALL]: Globe,
  [PluginScopePresetMode.MULTI_SPACE]: Users,
  [PluginScopePresetMode.DIRECT_ONLY]: MessageSquare,
  [PluginScopePresetMode.PLATFORM_ONLY]: Layers,
  [PluginScopePresetMode.SPACE_ALLOWLIST]: ShieldCheck,
  [PluginScopePresetMode.SPACE_BLOCKLIST]: ShieldBan,
}

const QUICK_MODE_CARDS: readonly QuickModeCardSpec[] = [
  {
    mode: PluginScopePresetMode.ALL,
    title: '全平台与场景',
    description: '不限平台、会话场景与空间',
  },
  {
    mode: PluginScopePresetMode.MULTI_SPACE,
    title: '仅多人空间',
    description: '群组、服务器子频道与话题子区，排除私聊',
  },
  {
    mode: PluginScopePresetMode.DIRECT_ONLY,
    title: '仅私聊会话',
    description: '各平台单聊与私信',
  },
  {
    mode: PluginScopePresetMode.PLATFORM_ONLY,
    title: '按接入平台限定',
    description: '勾选目标平台与会话场景',
  },
  {
    mode: PluginScopePresetMode.SPACE_ALLOWLIST,
    title: '指定空间 / 频道白名单',
    description: '仅允许列出的空间或频道触发',
  },
  {
    mode: PluginScopePresetMode.SPACE_BLOCKLIST,
    title: '排除空间 / 频道黑名单',
    description: '屏蔽列出的空间或频道，其余放行',
  },
]

interface HitTestScenarioPreset {
  readonly id: string
  readonly label: string
  readonly platform: string
  readonly scene: string
  readonly guildId: string
  readonly channelId: string
  readonly userId: string
  readonly isDirect: boolean
}

const HIT_TEST_SCENARIO_PRESETS: readonly HitTestScenarioPreset[] = [
  {
    id: 'discord-channel',
    label: 'Discord 子频道',
    platform: 'discord',
    scene: 'channel',
    guildId: '90001',
    channelId: '90002',
    userId: 'u_discord',
    isDirect: false,
  },
  {
    id: 'telegram-group',
    label: 'Telegram 群组',
    platform: 'telegram',
    scene: 'group',
    guildId: '-100123456',
    channelId: '-100123456',
    userId: 'u_tg',
    isDirect: false,
  },
  {
    id: 'qq-onebot-group',
    label: 'QQ / OneBot 群聊',
    platform: 'onebot',
    scene: 'group',
    guildId: '10086',
    channelId: '10086',
    userId: 'u_qq',
    isDirect: false,
  },
  {
    id: 'direct-chat',
    label: '私聊会话',
    platform: 'telegram',
    scene: 'direct',
    guildId: '',
    channelId: 'dm:42',
    userId: 'u_dm',
    isDirect: true,
  },
  {
    id: 'bililive-room',
    label: 'BiliLive 直播间',
    platform: 'bililive',
    scene: 'live',
    guildId: '',
    channelId: '21452505',
    userId: 'u_viewer',
    isDirect: false,
  },
  {
    id: 'webui-chat',
    label: 'WebUI 对话',
    platform: 'webui',
    scene: 'webui',
    guildId: '',
    channelId: 'webui:owner',
    userId: 'u_owner',
    isDirect: true,
  },
]

/** Props accepted by {@link PluginScopeFilterPanel}. */
export interface PluginScopeFilterPanelProps {
  /** Target plugin entry whose `filter` and scoped `channel_rules` are edited. */
  readonly entry: ControlPlanePluginEntryView
  /** Current config revision passed to `plugins/updateEntry`. */
  readonly expectedRev: number
  /** Optional control plane RPC client powering save, scope overrides, and hit testing. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write controls when the active principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `plugins/updateEntry` successfully saves the static filter. */
  readonly onFilterSaved?: () => void
}

function isSpaceListMode(mode: PluginScopePresetMode): boolean {
  return (
    mode === PluginScopePresetMode.SPACE_ALLOWLIST || mode === PluginScopePresetMode.SPACE_BLOCKLIST
  )
}

function mergeAvailablePlatforms(
  botPlatforms: readonly string[],
  selectedPlatforms: readonly string[],
): readonly string[] {
  const merged = new Set<string>(KNOWN_SCOPE_PLATFORMS)
  for (const platform of botPlatforms) {
    if (platform.trim().length > 0) merged.add(platform.trim())
  }
  for (const platform of selectedPlatforms) {
    if (platform.trim().length > 0) merged.add(platform.trim())
  }
  return [...merged]
}

function toggleListItem(items: readonly string[], target: string): readonly string[] {
  return items.includes(target) ? items.filter((item) => item !== target) : [...items, target]
}

function PlatformCheckboxes(props: {
  readonly availablePlatforms: readonly string[]
  readonly selectedPlatforms: readonly string[]
  readonly isReadOnly: boolean
  readonly onChange: (nextPlatforms: readonly string[]) => void
}): JSX.Element {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">
        限定接入平台（可选，不勾选则不限平台）
      </div>
      <div className="flex flex-wrap gap-2">
        {props.availablePlatforms.map((platform) => {
          const isChecked = props.selectedPlatforms.includes(platform)
          return (
            <StudioCheckbox
              key={platform}
              isChecked={isChecked}
              disabled={props.isReadOnly}
              ariaLabel={platform}
              label={<span className="studio-mono text-xs">{platform}</span>}
              onCheckedChange={() =>
                props.onChange(toggleListItem(props.selectedPlatforms, platform))
              }
              className={`px-2.5 py-1 rounded-[var(--studio-radius-xs)] border ${
                isChecked ? STUDIO_TONE_CLASSES.accent : FILTER_CHIP_IDLE_CLASS
              }`}
            />
          )
        })}
      </div>
    </div>
  )
}

function SceneCheckboxes(props: {
  readonly selectedScenes: readonly string[]
  readonly isReadOnly: boolean
  readonly onChange: (nextScenes: readonly string[]) => void
}): JSX.Element {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">
        限定会话场景（可选，不勾选则不限场景）
      </div>
      <div className="flex flex-wrap gap-2">
        {KNOWN_SCOPE_SCENES.map((scene) => {
          const isChecked = props.selectedScenes.includes(scene)
          return (
            <StudioCheckbox
              key={scene}
              isChecked={isChecked}
              disabled={props.isReadOnly}
              ariaLabel={`场景 ${scene}`}
              label={
                <span className="text-xs">
                  {SCOPE_SCENE_LABELS[scene] ?? scene}{' '}
                  <span className="studio-mono text-[10px] opacity-70">{scene}</span>
                </span>
              }
              onCheckedChange={() => props.onChange(toggleListItem(props.selectedScenes, scene))}
              className={`px-2.5 py-1 rounded-[var(--studio-radius-xs)] border ${
                isChecked ? STUDIO_TONE_CLASSES.accent : FILTER_CHIP_IDLE_CLASS
              }`}
            />
          )
        })}
      </div>
    </div>
  )
}

function buildDryRunInput(draft: {
  readonly platform: string
  readonly scene: string
  readonly guildId: string
  readonly channelId: string
  readonly userId: string
  readonly isDirect: boolean
}): FilterEvalInput {
  const platform = draft.platform.trim()
  const scene = draft.scene.trim()
  const guildId = draft.guildId.trim()
  const channelId = draft.channelId.trim()
  const userId = draft.userId.trim()
  return {
    ...(platform.length > 0 ? { platform } : {}),
    ...(scene.length > 0 ? { scene } : {}),
    ...(guildId.length > 0 && !draft.isDirect ? { guildId } : {}),
    ...(channelId.length > 0 ? { channelId } : {}),
    ...(userId.length > 0 ? { userId } : {}),
    isDirect: draft.isDirect,
  }
}

function HitTestVerdictBanner(props: {
  readonly verdict: ControlPlanePluginDryRunResult | null
}): JSX.Element | null {
  const { verdict } = props
  if (!verdict) return null
  return (
    <div
      data-testid="plugin-scope-dry-run-verdict"
      className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border flex flex-wrap items-center gap-2 ${
        verdict.matched ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
      }`}
    >
      <LunarDiamondDot tone={verdict.matched ? 'ok' : 'danger'} />
      <span className="font-semibold">{verdict.matched ? '放行' : '拦截'}</span>
      <span className="studio-mono text-[11px]">{verdict.reason}</span>
    </div>
  )
}

function InlineHitTestBar(props: {
  readonly pluginId: string
  readonly currentAst: FilterAst | null
  readonly rpcClient?: ControlPlaneRpcClient
}): JSX.Element {
  const [platform, setPlatform] = useState(DEFAULT_DRY_RUN_PLATFORM)
  const [scene, setScene] = useState(DEFAULT_DRY_RUN_SCENE)
  const [guildId, setGuildId] = useState(DEFAULT_DRY_RUN_GUILD_ID)
  const [channelId, setChannelId] = useState(DEFAULT_DRY_RUN_CHANNEL_ID)
  const [userId, setUserId] = useState('')
  const [isDirect, setIsDirect] = useState(false)
  const [verdict, setVerdict] = useState<ControlPlanePluginDryRunResult | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const applyScenario = (preset: HitTestScenarioPreset): void => {
    setPlatform(preset.platform)
    setScene(preset.scene)
    setGuildId(preset.guildId)
    setChannelId(preset.channelId)
    setUserId(preset.userId)
    setIsDirect(preset.isDirect)
  }

  const hitTestMutation = useMutation({
    mutationFn: () =>
      requireRpcClient(props.rpcClient).call('filters/dryRunPlugin', {
        pluginId: props.pluginId,
        staticAst: props.currentAst,
        input: buildDryRunInput({ platform, scene, guildId, channelId, userId, isDirect }),
      }),
    onSuccess: (dryRunResult) => {
      setTestError(null)
      setVerdict(dryRunResult)
    },
    onError: (error) => {
      setVerdict(null)
      setTestError(extractErrorMessage(error, HIT_TEST_ERROR_FALLBACK))
    },
  })

  return (
    <div className="pt-3 studio-hairline-t space-y-2.5">
      <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">
        跨平台规则命中测试
      </div>
      <div className="flex flex-wrap gap-1.5">
        {HIT_TEST_SCENARIO_PRESETS.map((preset) => (
          <StudioButton
            key={preset.id}
            variant="ghost"
            size="xs"
            onClick={() => applyScenario(preset)}
            className="border border-[var(--studio-hairline)]"
          >
            {preset.label}
          </StudioButton>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟平台"
          value={platform}
          onChange={(event) => setPlatform(event.target.value)}
          placeholder="平台，如 discord"
          className="w-28"
        />
        <StudioSelect
          aria-label="模拟会话场景"
          size="sm"
          value={scene}
          onChange={(event) => {
            const nextScene = event.target.value
            setScene(nextScene)
            if (DIRECT_SCENES.has(nextScene)) setIsDirect(true)
            else if (nextScene.length > 0) setIsDirect(false)
          }}
          wrapperClassName="w-auto min-w-[126px]"
        >
          <option value="">自动推导场景</option>
          {KNOWN_SCOPE_SCENES.map((item) => (
            <option key={item} value={item}>
              {SCOPE_SCENE_LABELS[item] ?? item} ({item})
            </option>
          ))}
        </StudioSelect>
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟空间/群组 ID"
          disabled={isDirect}
          value={guildId}
          onChange={(event) => setGuildId(event.target.value)}
          placeholder="空间/群组 ID"
          className="w-32"
        />
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟频道/房间 ID"
          value={channelId}
          onChange={(event) => setChannelId(event.target.value)}
          placeholder="频道/房间 ID"
          className="w-32"
        />
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟用户 ID"
          value={userId}
          onChange={(event) => setUserId(event.target.value)}
          placeholder="用户 ID"
          className="w-28"
        />
        <StudioCheckbox isChecked={isDirect} onCheckedChange={setIsDirect} label="模拟私聊" />
        <StudioButton
          variant="secondary"
          size="sm"
          icon={Play}
          isLoading={hitTestMutation.isPending}
          disabled={!props.rpcClient}
          onClick={() => hitTestMutation.mutate()}
        >
          运行测试
        </StudioButton>
      </div>
      {testError && (
        <div role="alert" className="text-xs text-[var(--studio-danger)]">
          {testError}
        </div>
      )}
      <HitTestVerdictBanner verdict={verdict} />
    </div>
  )
}

function ScopeModeCardButton(props: {
  readonly icon: ComponentType<{ className?: string }>
  readonly title: string
  readonly description: string
  readonly isSelected: boolean
  readonly isReadOnly: boolean
  readonly onClick: () => void
}): JSX.Element {
  const ModeIcon = props.icon
  return (
    <button
      type="button"
      disabled={props.isReadOnly}
      aria-pressed={props.isSelected}
      onClick={props.onClick}
      className={`${MODE_CARD_BASE_CLASS} ${
        props.isSelected ? STUDIO_TONE_CLASSES.accent : MODE_CARD_IDLE_CLASS
      }`}
    >
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <ModeIcon className="w-4 h-4" />
        <span>{props.title}</span>
      </div>
      <div className="text-[11px] opacity-80">{props.description}</div>
    </button>
  )
}

function QuickModeCardGrid(props: {
  readonly mode: PluginScopePresetMode
  readonly isReadOnly: boolean
  readonly onSelectQuickMode: (nextMode: QuickModeCardSpec['mode']) => void
  readonly onSelectCustomMode: () => void
}): JSX.Element {
  return (
    <div
      data-testid="plugin-scope-quick-cards"
      className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2"
    >
      {QUICK_MODE_CARDS.map((card) => (
        <ScopeModeCardButton
          key={card.mode}
          icon={MODE_ICONS[card.mode]}
          title={card.title}
          description={card.description}
          isSelected={props.mode === card.mode}
          isReadOnly={props.isReadOnly}
          onClick={() => props.onSelectQuickMode(card.mode)}
        />
      ))}
      <ScopeModeCardButton
        icon={SlidersHorizontal}
        title={CUSTOM_MODE_CARD.title}
        description={CUSTOM_MODE_CARD.description}
        isSelected={props.mode === PluginScopePresetMode.CUSTOM}
        isReadOnly={props.isReadOnly}
        onClick={props.onSelectCustomMode}
      />
    </div>
  )
}

function AdvancedConditionsSection(props: {
  readonly pluginId: string
  readonly mode: PluginScopePresetMode
  readonly editorTree: FilterEditorGroupNode
  readonly currentAst: FilterAst | null
  readonly isAdvancedOpen: boolean
  readonly isReadOnly: boolean
  readonly rpcClient?: ControlPlaneRpcClient
  readonly onToggleOpen: () => void
  readonly onChangeEditorTree: (nextTree: FilterEditorGroupNode) => void
}): JSX.Element {
  return (
    <section
      data-testid="plugin-scope-advanced"
      data-scope-section="advanced"
      className="studio-crystal overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={props.isAdvancedOpen}
        onClick={props.onToggleOpen}
        className="w-full px-4 py-3 flex items-center justify-between gap-2 text-xs font-semibold hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          {props.isAdvancedOpen ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
          高级条件组合
        </span>
        {props.mode === PluginScopePresetMode.CUSTOM && (
          <span
            className={`px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.accent}`}
          >
            自定义组合规则
          </span>
        )}
      </button>
      <StudioCollapse isOpen={props.isAdvancedOpen}>
        <div className="px-4 pb-4 pt-3 studio-hairline-t space-y-4">
          <RuleBuilder
            tree={props.editorTree}
            isReadOnly={props.isReadOnly}
            onChange={props.onChangeEditorTree}
          />
          <InlineHitTestBar
            pluginId={props.pluginId}
            currentAst={props.currentAst}
            rpcClient={props.rpcClient}
          />
        </div>
      </StudioCollapse>
    </section>
  )
}

function useSaveScopeMutation(params: {
  readonly entryId: string
  readonly expectedRev: number
  readonly rpcClient?: ControlPlaneRpcClient
  readonly onError: (message: string | null) => void
  readonly onFilterSaved?: () => void
}) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()

  return useMutation({
    mutationFn: (filterToSave: FilterAst | null) =>
      requireRpcClient(params.rpcClient).call('plugins/updateEntry', {
        expectedRev: params.expectedRev,
        entryId: params.entryId,
        summary: `Update plugin scope filter for ${params.entryId}`,
        patch: { filter: filterToSave },
      }),
    onSuccess: () => {
      params.onError(null)
      toast({ tone: 'success', message: `已保存「${params.entryId}」的生效范围` })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({
        queryKey: STUDIO_QUERY_KEYS.pluginDetail(params.entryId),
      })
      params.onFilterSaved?.()
    },
    onError: (error) => {
      params.onError(extractErrorMessage(error, SAVE_SCOPE_ERROR_FALLBACK))
    },
  })
}

function TargetDimensionSelector(props: {
  readonly targetField: ScopeTargetField
  readonly isReadOnly: boolean
  readonly onChange: (nextField: ScopeTargetField) => void
}): JSX.Element {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">目标 ID 匹配维度</div>
      <div className="flex flex-wrap gap-2">
        {(['guildId', 'channelId'] as const).map((field) => {
          const isActive = props.targetField === field
          return (
            <button
              key={field}
              type="button"
              disabled={props.isReadOnly}
              aria-pressed={isActive}
              onClick={() => props.onChange(field)}
              className={`px-2.5 py-1 text-xs rounded-[var(--studio-radius-xs)] border cursor-pointer disabled:opacity-60 ${
                isActive ? STUDIO_TONE_CLASSES.accent : FILTER_CHIP_IDLE_CLASS
              }`}
            >
              {TARGET_DIMENSION_META[field].label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function DimensionScopeOptions(props: {
  readonly mode: PluginScopePresetMode
  readonly targetField: ScopeTargetField
  readonly guildIds: readonly string[]
  readonly availablePlatforms: readonly string[]
  readonly platforms: readonly string[]
  readonly scenes: readonly string[]
  readonly isGroupOnly: boolean
  readonly isReadOnly: boolean
  readonly onChangeTargetField: (nextField: ScopeTargetField) => void
  readonly onChangeGuildIds: (nextIds: readonly string[]) => void
  readonly onChangePlatforms: (nextPlatforms: readonly string[]) => void
  readonly onChangeScenes: (nextScenes: readonly string[]) => void
  readonly onChangeGroupOnly: (isGroupOnly: boolean) => void
}): JSX.Element | null {
  const isListMode = isSpaceListMode(props.mode)
  const isPlatformMode = props.mode === PluginScopePresetMode.PLATFORM_ONLY
  if (!isListMode && !isPlatformMode) return null

  const targetMeta = TARGET_DIMENSION_META[props.targetField]

  return (
    <div className="space-y-3 pt-2 studio-hairline-t">
      {isListMode && (
        <>
          <TargetDimensionSelector
            targetField={props.targetField}
            isReadOnly={props.isReadOnly}
            onChange={props.onChangeTargetField}
          />
          <BulkChipInput
            values={props.guildIds}
            inputAriaLabel={targetMeta.ariaLabel}
            removeAriaLabelPrefix={targetMeta.removePrefix}
            emptyPlaceholder={targetMeta.placeholder}
            filledPlaceholder={targetMeta.placeholder}
            formatDuplicateHint={targetMeta.duplicateHint}
            isInputMonospace
            isReadOnly={props.isReadOnly}
            onChange={props.onChangeGuildIds}
          />
        </>
      )}
      <PlatformCheckboxes
        availablePlatforms={props.availablePlatforms}
        selectedPlatforms={props.platforms}
        isReadOnly={props.isReadOnly}
        onChange={props.onChangePlatforms}
      />
      <SceneCheckboxes
        selectedScenes={props.scenes}
        isReadOnly={props.isReadOnly}
        onChange={props.onChangeScenes}
      />
      {(props.mode === PluginScopePresetMode.SPACE_BLOCKLIST || isPlatformMode) && (
        <StudioCheckbox
          isChecked={props.isGroupOnly}
          disabled={props.isReadOnly}
          onCheckedChange={props.onChangeGroupOnly}
          label="仅限多人空间（排除私聊会话）"
        />
      )}
    </div>
  )
}

function QuickScopeSection(props: {
  readonly toolbarRef: RefObject<HTMLDivElement | null>
  readonly mode: PluginScopePresetMode
  readonly targetField: ScopeTargetField
  readonly currentAst: FilterAst | null
  readonly ruleCount: number
  readonly guildIds: readonly string[]
  readonly availablePlatforms: readonly string[]
  readonly platforms: readonly string[]
  readonly scenes: readonly string[]
  readonly isGroupOnly: boolean
  readonly scopeError: string | null
  readonly hasRpcClient: boolean
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onSelectQuickMode: (nextMode: QuickModeCardSpec['mode']) => void
  readonly onSelectCustomMode: () => void
  readonly onChangeTargetField: (nextField: ScopeTargetField) => void
  readonly onChangeGuildIds: (nextIds: readonly string[]) => void
  readonly onChangePlatforms: (nextPlatforms: readonly string[]) => void
  readonly onChangeScenes: (nextScenes: readonly string[]) => void
  readonly onChangeGroupOnly: (isGroupOnly: boolean) => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <section data-scope-section="quick" className="studio-crystal p-4 space-y-4">
      <div ref={props.toolbarRef} className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="studio-title text-xs">跨平台生效范围</h3>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">
            当前规则：{summarizePluginScope(props.currentAst, props.ruleCount)}
          </p>
        </div>
        {!props.isReadOnly && (
          <StudioButton
            variant="primary"
            size="sm"
            icon={Save}
            data-testid="plugin-scope-save-btn"
            isLoading={props.isSaving}
            disabled={!props.hasRpcClient}
            onClick={props.onSave}
          >
            保存生效范围
          </StudioButton>
        )}
      </div>

      <QuickModeCardGrid
        mode={props.mode}
        isReadOnly={props.isReadOnly}
        onSelectQuickMode={props.onSelectQuickMode}
        onSelectCustomMode={props.onSelectCustomMode}
      />

      <DimensionScopeOptions
        mode={props.mode}
        targetField={props.targetField}
        guildIds={props.guildIds}
        availablePlatforms={props.availablePlatforms}
        platforms={props.platforms}
        scenes={props.scenes}
        isGroupOnly={props.isGroupOnly}
        isReadOnly={props.isReadOnly}
        onChangeTargetField={props.onChangeTargetField}
        onChangeGuildIds={props.onChangeGuildIds}
        onChangePlatforms={props.onChangePlatforms}
        onChangeScenes={props.onChangeScenes}
        onChangeGroupOnly={props.onChangeGroupOnly}
      />

      <ScopeErrorAlert message={props.scopeError} />
    </section>
  )
}

function computeScopeDraftChanges(params: {
  readonly initialPreset: DecodedScopePreset
  readonly initialAst: FilterAst | null
  readonly mode: PluginScopePresetMode
  readonly targetField: ScopeTargetField
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  readonly scenes: readonly string[]
  readonly isGroupOnly: boolean
  readonly currentAst: FilterAst | null
  readonly onLocateQuick: () => void
  readonly onLocateAdvanced: () => void
}): readonly UnsavedDraftChangeItem[] {
  const { initialPreset, onLocateQuick, onLocateAdvanced } = params
  const items: UnsavedDraftChangeItem[] = []
  if (params.mode !== initialPreset.mode) {
    items.push({
      id: 'scope-mode',
      label: '生效模式',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: `${initialPreset.mode} → ${params.mode}`,
      onLocate: onLocateQuick,
    })
  }
  if (JSON.stringify(params.platforms) !== JSON.stringify(initialPreset.platforms)) {
    items.push({
      id: 'scope-platforms',
      label: '限定接入平台',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: `共 ${String(params.platforms.length)} 项`,
      onLocate: onLocateQuick,
    })
  }
  if (JSON.stringify(params.scenes) !== JSON.stringify(initialPreset.scenes)) {
    items.push({
      id: 'scope-scenes',
      label: '限定会话场景',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: `共 ${String(params.scenes.length)} 项`,
      onLocate: onLocateQuick,
    })
  }
  if (
    params.targetField !== initialPreset.targetField ||
    JSON.stringify(params.guildIds) !== JSON.stringify(initialPreset.guildIds)
  ) {
    items.push({
      id: 'scope-space-ids',
      label: '空间 / 频道目标 ID',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: `共 ${String(params.guildIds.length)} 项`,
      onLocate: onLocateQuick,
    })
  }
  if (params.isGroupOnly !== initialPreset.isGroupOnly) {
    items.push({
      id: 'scope-group-only',
      label: '仅限多人空间',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: params.isGroupOnly ? BOOLEAN_ENABLED_LABEL : BOOLEAN_DISABLED_LABEL,
      onLocate: onLocateQuick,
    })
  }
  if (
    params.mode === PluginScopePresetMode.CUSTOM &&
    JSON.stringify(params.currentAst) !== JSON.stringify(params.initialAst)
  ) {
    items.push({
      id: 'scope-editor-tree',
      label: '高级组合规则',
      sectionTitle: ADVANCED_SECTION_TITLE,
      summary: '规则条件已变更',
      onLocate: onLocateAdvanced,
    })
  }
  return items
}

function validateScopeBeforeSave(params: {
  readonly mode: PluginScopePresetMode
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  readonly scenes: readonly string[]
  readonly currentAst: FilterAst | null
}): string | null {
  const hasAnyDimension = params.platforms.length > 0 || params.scenes.length > 0
  if (isSpaceListMode(params.mode) && params.guildIds.length === 0 && !hasAnyDimension) {
    return EMPTY_DIMENSION_SCOPE_ERROR
  }
  if (params.mode === PluginScopePresetMode.PLATFORM_ONLY && !hasAnyDimension) {
    return EMPTY_PLATFORM_SCOPE_ERROR
  }
  if (params.mode === PluginScopePresetMode.CUSTOM && params.currentAst === null) {
    return INCOMPLETE_ADVANCED_RULE_ERROR
  }
  return null
}

/**
 * Progressive 3-layer cross-platform per-plugin scope & filter configuration panel:
 * 1. Cross-platform quick presets (platform, scene, space/channel ID dimension) + bulk chips
 * 2. Scoped `platform` / `guild` / `channel` dynamic override rules with live suggestions
 * 3. Collapsible 16-field `<RuleBuilder />` + cross-platform inline hit-test panel
 *
 * @param props - Target plugin entry, config revision, optional RPC client, and callbacks.
 * @returns Layered cross-platform scope editor panel.
 */
export function PluginScopeFilterPanel(props: PluginScopeFilterPanelProps): JSX.Element {
  const { entry, expectedRev, rpcClient, isReadOnly = false, onFilterSaved } = props
  const initialAst = useMemo(() => coerceEntryFilterAst(entry.filter), [entry.filter])
  const initialPreset = useMemo(() => decompileFilterToPreset(initialAst), [initialAst])

  const [mode, setMode] = useState<PluginScopePresetMode>(initialPreset.mode)
  const [targetField, setTargetField] = useState<ScopeTargetField>(initialPreset.targetField)
  const [guildIds, setGuildIds] = useState<readonly string[]>(initialPreset.guildIds)
  const [platforms, setPlatforms] = useState<readonly string[]>(initialPreset.platforms)
  const [scenes, setScenes] = useState<readonly string[]>(initialPreset.scenes)
  const [isGroupOnly, setIsGroupOnly] = useState<boolean>(initialPreset.isGroupOnly)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateEditorTree(initialPreset.customAst ?? initialAst),
  )
  const [isAdvancedOpen, setIsAdvancedOpen] = useState<boolean>(
    initialPreset.mode === PluginScopePresetMode.CUSTOM,
  )
  const [scopeError, setScopeError] = useState<string | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)

  const currentAst = useMemo(() => {
    if (mode === PluginScopePresetMode.CUSTOM) {
      const serializedResult = serializeEditorTreeToAst(editorTree)
      return serializedResult.isValid ? serializedResult.ast : null
    }
    return compilePresetToFilter({ mode, targetField, guildIds, platforms, scenes, isGroupOnly })
  }, [editorTree, guildIds, isGroupOnly, mode, platforms, scenes, targetField])

  const locateQuickScope = useCallback((): void => {
    scrollAndPulseElement(`[data-scope-section="${SCOPE_SECTION_ID_QUICK}"]`, {
      shouldFocus: false,
    })
  }, [])
  const locateAdvancedScope = useCallback((): void => {
    setIsAdvancedOpen(true)
    scrollAndPulseElement(`[data-scope-section="${SCOPE_SECTION_ID_ADVANCED}"]`, {
      delayMs: ADVANCED_LOCATE_DELAY_MS,
      shouldFocus: false,
    })
  }, [])

  const scopeChanges = useMemo(
    () =>
      computeScopeDraftChanges({
        initialPreset,
        initialAst,
        mode,
        targetField,
        guildIds,
        platforms,
        scenes,
        isGroupOnly,
        currentAst,
        onLocateQuick: locateQuickScope,
        onLocateAdvanced: locateAdvancedScope,
      }),
    [
      currentAst,
      guildIds,
      initialAst,
      initialPreset,
      isGroupOnly,
      locateAdvancedScope,
      locateQuickScope,
      mode,
      platforms,
      scenes,
      targetField,
    ],
  )

  useUnsavedDraftRegistration({
    sourceId: `${SCOPE_DRAFT_SOURCE_PREFIX}${entry.id}`,
    label: `${SCOPE_DRAFT_LABEL_PREFIX}${entry.id}`,
    isDirty: scopeChanges.length > 0,
    changes: scopeChanges,
  })

  const botsQuery = useActiveBotsQuery(rpcClient)
  const availablePlatforms = useMemo(
    () =>
      mergeAvailablePlatforms(
        (botsQuery.data?.items ?? []).map((bot) => bot.platform),
        platforms,
      ),
    [botsQuery.data?.items, platforms],
  )

  const channelRulesQuery = useChannelRulesQuery(entry.id, rpcClient)
  const ruleCount = channelRulesQuery.data?.items.length ?? 0
  const saveScopeMutation = useSaveScopeMutation({
    entryId: entry.id,
    expectedRev,
    rpcClient,
    onError: setScopeError,
    onFilterSaved,
  })

  const handleSelectQuickMode = (nextMode: QuickModeCardSpec['mode']): void => {
    setMode(nextMode)
    setScopeError(null)
    const nextAst = compilePresetToFilter({
      mode: nextMode,
      targetField,
      guildIds,
      platforms,
      scenes,
      isGroupOnly,
    })
    setEditorTree(hydrateEditorTree(nextAst))
  }

  const handleSaveScope = (): void => {
    const validationError = validateScopeBeforeSave({
      mode,
      guildIds,
      platforms,
      scenes,
      currentAst,
    })
    if (validationError !== null) {
      setScopeError(validationError)
      return
    }
    setScopeError(null)
    saveScopeMutation.mutate(currentAst)
  }

  const handleSelectOutlineSection = (section: FloatingDockSectionItem): void => {
    if (section.id === SCOPE_SECTION_ID_ADVANCED) {
      locateAdvancedScope()
      return
    }
    scrollAndPulseElement(`[data-scope-section="${section.id}"]`, { shouldFocus: false })
  }

  return (
    <div className="space-y-4">
      <QuickScopeSection
        toolbarRef={toolbarRef}
        mode={mode}
        targetField={targetField}
        currentAst={currentAst}
        ruleCount={ruleCount}
        guildIds={guildIds}
        availablePlatforms={availablePlatforms}
        platforms={platforms}
        scenes={scenes}
        isGroupOnly={isGroupOnly}
        scopeError={scopeError}
        hasRpcClient={Boolean(rpcClient)}
        isReadOnly={isReadOnly}
        isSaving={saveScopeMutation.isPending}
        onSelectQuickMode={handleSelectQuickMode}
        onSelectCustomMode={() => {
          setMode(PluginScopePresetMode.CUSTOM)
          setIsAdvancedOpen(true)
        }}
        onChangeTargetField={setTargetField}
        onChangeGuildIds={setGuildIds}
        onChangePlatforms={setPlatforms}
        onChangeScenes={setScenes}
        onChangeGroupOnly={setIsGroupOnly}
        onSave={handleSaveScope}
      />

      <div data-scope-section={SCOPE_SECTION_ID_OVERRIDES}>
        <ScopeChannelOverridesSection
          entryId={entry.id}
          rpcClient={rpcClient}
          isReadOnly={isReadOnly}
        />
      </div>

      <AdvancedConditionsSection
        pluginId={entry.id}
        mode={mode}
        editorTree={editorTree}
        currentAst={currentAst}
        isAdvancedOpen={isAdvancedOpen}
        isReadOnly={isReadOnly}
        rpcClient={rpcClient}
        onToggleOpen={() => setIsAdvancedOpen((prev) => !prev)}
        onChangeEditorTree={(nextTree) => {
          setMode(PluginScopePresetMode.CUSTOM)
          setEditorTree(nextTree)
        }}
      />

      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty={scopeChanges.length > 0}
        isSaving={saveScopeMutation.isPending}
        isSaveDisabled={isReadOnly || !rpcClient}
        saveLabel={SAVE_SCOPE_LABEL}
        onSave={isReadOnly || !rpcClient ? undefined : handleSaveScope}
        sections={SCOPE_OUTLINE_SECTIONS}
        onSelectSection={handleSelectOutlineSection}
      />
    </div>
  )
}
