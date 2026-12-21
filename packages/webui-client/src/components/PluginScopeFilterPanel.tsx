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
  Play,
  Save,
  ShieldBan,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
import { type ComponentType, type JSX, useMemo, useState } from 'react'
import {
  extractErrorMessage,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import {
  type FilterEditorGroupNode,
  hydrateEditorTree,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  coerceEntryFilterAst,
  compilePresetToFilter,
  decompileFilterToPreset,
  KNOWN_SCOPE_PLATFORMS,
  PluginScopePresetMode,
  summarizePluginScope,
} from '../lib/filter-preset-codec.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { BulkChipInput } from './BulkChipInput.tsx'
import {
  ScopeChannelOverridesSection,
  ScopeErrorAlert,
  useChannelRulesQuery,
} from './plugin-scope/ScopeChannelOverridesSection.tsx'
import { RuleBuilder } from './RuleBuilder.tsx'
import {
  LunarDiamondDot,
  StudioButton,
  StudioCheckbox,
  StudioCollapse,
  StudioInput,
  useStudioToast,
} from './ui/index.ts'

const DEFAULT_DRY_RUN_PLATFORM = 'onebot'
const DEFAULT_DRY_RUN_GUILD_ID = '10086'
const GUILD_CHIP_INPUT_PLACEHOLDER = '输入或粘贴群号（支持逗号、空格、换行批量粘贴）…'
const EMPTY_GUILD_SCOPE_ERROR = '请至少填写一个群号或勾选一个限定平台后再保存。'
const INCOMPLETE_ADVANCED_RULE_ERROR = '高级条件存在未填写完整的项，请补全后再保存。'
const SAVE_SCOPE_ERROR_FALLBACK = '保存生效范围失败'
const HIT_TEST_ERROR_FALLBACK = '规则命中测试失败'

const MODE_CARD_BASE_CLASS =
  'studio-press p-3 rounded-[var(--studio-radius-sm)] border text-left space-y-1 cursor-pointer disabled:opacity-60'
const MODE_CARD_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] hover:bg-[var(--studio-surface-hover)]'
const PLATFORM_CHIP_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)]'

const CUSTOM_MODE_CARD = {
  title: '自定义规则',
  description: '按多字段组合精细匹配条件',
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
  [PluginScopePresetMode.GROUP_ONLY]: Users,
  [PluginScopePresetMode.DIRECT_ONLY]: SlidersHorizontal,
  [PluginScopePresetMode.GUILD_ALLOWLIST]: ShieldCheck,
  [PluginScopePresetMode.GUILD_BLOCKLIST]: ShieldBan,
}

const QUICK_MODE_CARDS: readonly QuickModeCardSpec[] = [
  { mode: PluginScopePresetMode.ALL, title: '全频道生效', description: '不限群聊或私聊均响应' },
  {
    mode: PluginScopePresetMode.GROUP_ONLY,
    title: '仅群聊生效',
    description: '仅在群聊中触发',
  },
  {
    mode: PluginScopePresetMode.DIRECT_ONLY,
    title: '仅私聊生效',
    description: '仅在私聊会话中响应',
  },
  {
    mode: PluginScopePresetMode.GUILD_ALLOWLIST,
    title: '指定群聊白名单',
    description: '仅允许列出的群聊触发',
  },
  {
    mode: PluginScopePresetMode.GUILD_BLOCKLIST,
    title: '排除群聊黑名单',
    description: '屏蔽列出的群聊，其余放行',
  },
]

/** Props accepted by {@link PluginScopeFilterPanel}. */
export interface PluginScopeFilterPanelProps {
  /** Target plugin entry whose `filter` and scoped `channel_rules` are edited. */
  readonly entry: ControlPlanePluginEntryView
  /** Current config revision passed to `plugins/updateEntry`. */
  readonly expectedRev: number
  /** Optional control plane RPC client powering save, channel overrides, and hit testing. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write controls when the active principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `plugins/updateEntry` successfully saves the static filter. */
  readonly onFilterSaved?: () => void
}

function isGuildListMode(mode: PluginScopePresetMode): boolean {
  return (
    mode === PluginScopePresetMode.GUILD_ALLOWLIST || mode === PluginScopePresetMode.GUILD_BLOCKLIST
  )
}

function PlatformCheckboxes(props: {
  readonly selectedPlatforms: readonly string[]
  readonly isReadOnly: boolean
  readonly onChange: (nextPlatforms: readonly string[]) => void
}): JSX.Element {
  const togglePlatform = (platform: string): void => {
    const isSelected = props.selectedPlatforms.includes(platform)
    props.onChange(
      isSelected
        ? props.selectedPlatforms.filter((item) => item !== platform)
        : [...props.selectedPlatforms, platform],
    )
  }

  return (
    <div className="space-y-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">
        限定平台（可选，不勾选则不限平台）
      </div>
      <div className="flex flex-wrap gap-2">
        {KNOWN_SCOPE_PLATFORMS.map((platform) => {
          const isChecked = props.selectedPlatforms.includes(platform)
          return (
            <StudioCheckbox
              key={platform}
              isChecked={isChecked}
              disabled={props.isReadOnly}
              ariaLabel={platform}
              label={<span className="studio-mono text-xs">{platform}</span>}
              onCheckedChange={() => togglePlatform(platform)}
              className={`px-2.5 py-1 rounded-[var(--studio-radius-xs)] border ${
                isChecked ? STUDIO_TONE_CLASSES.accent : PLATFORM_CHIP_IDLE_CLASS
              }`}
            />
          )
        })}
      </div>
    </div>
  )
}

function buildDryRunInput(platform: string, guildId: string, isDirect: boolean): FilterEvalInput {
  const trimmedPlatform = platform.trim()
  const trimmedGuildId = guildId.trim()
  const baseInput: FilterEvalInput = {
    ...(trimmedPlatform.length > 0 ? { platform: trimmedPlatform } : {}),
    isDirect,
  }
  if (isDirect || trimmedGuildId.length === 0) return baseInput
  return { ...baseInput, guildId: trimmedGuildId }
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
  const [guildId, setGuildId] = useState(DEFAULT_DRY_RUN_GUILD_ID)
  const [isDirect, setIsDirect] = useState(false)
  const [verdict, setVerdict] = useState<ControlPlanePluginDryRunResult | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const hitTestMutation = useMutation({
    mutationFn: () =>
      requireRpcClient(props.rpcClient).call('filters/dryRunPlugin', {
        pluginId: props.pluginId,
        staticAst: props.currentAst,
        input: buildDryRunInput(platform, guildId, isDirect),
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
    <div className="pt-3 studio-hairline-t space-y-2">
      <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">规则命中测试</div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟平台"
          value={platform}
          onChange={(event) => setPlatform(event.target.value)}
          placeholder="平台，如 onebot"
          className="w-32"
        />
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟群号"
          disabled={isDirect}
          value={guildId}
          onChange={(event) => setGuildId(event.target.value)}
          placeholder="群号，如 10086"
          className="w-36"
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
    <section data-testid="plugin-scope-advanced" className="studio-crystal overflow-hidden">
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
            自定义规则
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

function GuildScopeOptions(props: {
  readonly mode: PluginScopePresetMode
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  readonly isGroupOnly: boolean
  readonly isReadOnly: boolean
  readonly onChangeGuildIds: (nextGuildIds: readonly string[]) => void
  readonly onChangePlatforms: (nextPlatforms: readonly string[]) => void
  readonly onChangeGroupOnly: (isGroupOnly: boolean) => void
}): JSX.Element | null {
  if (!isGuildListMode(props.mode)) return null
  return (
    <div className="space-y-3 pt-2 studio-hairline-t">
      <BulkChipInput
        values={props.guildIds}
        inputAriaLabel="批量输入群号"
        removeAriaLabelPrefix="移除群号 "
        emptyPlaceholder={GUILD_CHIP_INPUT_PLACEHOLDER}
        filledPlaceholder={GUILD_CHIP_INPUT_PLACEHOLDER}
        formatDuplicateHint={(count) => `已忽略 ${count} 个重复群号`}
        isInputMonospace
        isReadOnly={props.isReadOnly}
        onChange={props.onChangeGuildIds}
      />
      <PlatformCheckboxes
        selectedPlatforms={props.platforms}
        isReadOnly={props.isReadOnly}
        onChange={props.onChangePlatforms}
      />
      {props.mode === PluginScopePresetMode.GUILD_BLOCKLIST && (
        <StudioCheckbox
          isChecked={props.isGroupOnly}
          disabled={props.isReadOnly}
          onCheckedChange={props.onChangeGroupOnly}
          label="同时限制为仅群聊生效（排除私聊）"
        />
      )}
    </div>
  )
}

function QuickScopeSection(props: {
  readonly mode: PluginScopePresetMode
  readonly currentAst: FilterAst | null
  readonly ruleCount: number
  readonly guildIds: readonly string[]
  readonly platforms: readonly string[]
  readonly isGroupOnly: boolean
  readonly scopeError: string | null
  readonly hasRpcClient: boolean
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onSelectQuickMode: (nextMode: QuickModeCardSpec['mode']) => void
  readonly onSelectCustomMode: () => void
  readonly onChangeGuildIds: (nextGuildIds: readonly string[]) => void
  readonly onChangePlatforms: (nextPlatforms: readonly string[]) => void
  readonly onChangeGroupOnly: (isGroupOnly: boolean) => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <section className="studio-crystal p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="studio-title text-xs">快捷生效范围</h3>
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

      <GuildScopeOptions
        mode={props.mode}
        guildIds={props.guildIds}
        platforms={props.platforms}
        isGroupOnly={props.isGroupOnly}
        isReadOnly={props.isReadOnly}
        onChangeGuildIds={props.onChangeGuildIds}
        onChangePlatforms={props.onChangePlatforms}
        onChangeGroupOnly={props.onChangeGroupOnly}
      />

      <ScopeErrorAlert message={props.scopeError} />
    </section>
  )
}

/**
 * Progressive 3-layer per-plugin scope & filter configuration panel:
 * 1. Quick visual preset cards + bulk-paste guild chips
 * 2. Scoped single-guild/channel dynamic rule overrides
 * 3. Collapsible advanced `<RuleBuilder />` + inline rule hit-test panel
 *
 * @param props - Target plugin entry, config revision, optional RPC client, and callbacks.
 * @returns Layered scope editor panel.
 */
export function PluginScopeFilterPanel(props: PluginScopeFilterPanelProps): JSX.Element {
  const { entry, expectedRev, rpcClient, isReadOnly = false, onFilterSaved } = props
  const initialAst = useMemo(() => coerceEntryFilterAst(entry.filter), [entry.filter])
  const initialPreset = useMemo(() => decompileFilterToPreset(initialAst), [initialAst])

  const [mode, setMode] = useState<PluginScopePresetMode>(initialPreset.mode)
  const [guildIds, setGuildIds] = useState<readonly string[]>(initialPreset.guildIds)
  const [platforms, setPlatforms] = useState<readonly string[]>(initialPreset.platforms)
  const [isGroupOnly, setIsGroupOnly] = useState<boolean>(initialPreset.isGroupOnly)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateEditorTree(initialPreset.customAst ?? initialAst),
  )
  const [isAdvancedOpen, setIsAdvancedOpen] = useState<boolean>(
    initialPreset.mode === PluginScopePresetMode.CUSTOM,
  )
  const [scopeError, setScopeError] = useState<string | null>(null)

  const currentAst = useMemo(() => {
    if (mode === PluginScopePresetMode.CUSTOM) {
      const serializedResult = serializeEditorTreeToAst(editorTree)
      return serializedResult.isValid ? serializedResult.ast : null
    }
    return compilePresetToFilter({ mode, guildIds, platforms, isGroupOnly })
  }, [editorTree, guildIds, isGroupOnly, mode, platforms])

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
    const nextAst = compilePresetToFilter({ mode: nextMode, guildIds, platforms, isGroupOnly })
    setEditorTree(hydrateEditorTree(nextAst))
  }

  const handleSaveScope = (): void => {
    if (isGuildListMode(mode) && guildIds.length === 0 && platforms.length === 0) {
      setScopeError(EMPTY_GUILD_SCOPE_ERROR)
      return
    }
    if (mode === PluginScopePresetMode.CUSTOM && currentAst === null) {
      setScopeError(INCOMPLETE_ADVANCED_RULE_ERROR)
      return
    }
    setScopeError(null)
    saveScopeMutation.mutate(currentAst)
  }

  return (
    <div className="space-y-4">
      <QuickScopeSection
        mode={mode}
        currentAst={currentAst}
        ruleCount={ruleCount}
        guildIds={guildIds}
        platforms={platforms}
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
        onChangeGuildIds={setGuildIds}
        onChangePlatforms={setPlatforms}
        onChangeGroupOnly={setIsGroupOnly}
        onSave={handleSaveScope}
      />

      <ScopeChannelOverridesSection
        entryId={entry.id}
        rpcClient={rpcClient}
        isReadOnly={isReadOnly}
      />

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
    </div>
  )
}
