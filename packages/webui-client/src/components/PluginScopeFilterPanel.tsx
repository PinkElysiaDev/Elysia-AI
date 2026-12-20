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
import { LunarDiamondDot, StudioButton, StudioCollapse, useStudioToast } from './ui/index.ts'

const DEFAULT_DRY_RUN_PLATFORM = 'onebot'
const DEFAULT_DRY_RUN_GUILD_ID = '10086'

const MODE_CARD_BASE_CLASS =
  'studio-press p-3 rounded-[var(--studio-radius-sm)] border text-left space-y-1 cursor-pointer disabled:opacity-60'
const MODE_CARD_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] hover:bg-[var(--studio-surface-hover)]'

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
            <label
              key={platform}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs studio-mono rounded-[var(--studio-radius-xs)] border cursor-pointer ${
                isChecked
                  ? STUDIO_TONE_CLASSES.accent
                  : 'border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)]'
              }`}
            >
              <input
                type="checkbox"
                disabled={props.isReadOnly}
                checked={isChecked}
                onChange={() => togglePlatform(platform)}
              />
              <span>{platform}</span>
            </label>
          )
        })}
      </div>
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
    mutationFn: () => {
      const client = requireRpcClient(props.rpcClient)
      const input: FilterEvalInput = {
        ...(platform.trim() ? { platform: platform.trim() } : {}),
        ...(isDirect
          ? { isDirect: true }
          : { isDirect: false, ...(guildId.trim() ? { guildId: guildId.trim() } : {}) }),
      }
      return client.call('filters/dryRunPlugin', {
        pluginId: props.pluginId,
        staticAst: props.currentAst,
        input,
      })
    },
    onSuccess: (result) => {
      setTestError(null)
      setVerdict(result)
    },
    onError: (error) => {
      setVerdict(null)
      setTestError(extractErrorMessage(error, '规则命中测试失败'))
    },
  })

  return (
    <div className="pt-3 studio-hairline-t space-y-2">
      <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">规则命中测试</div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input
          type="text"
          aria-label="模拟平台"
          value={platform}
          onChange={(event) => setPlatform(event.target.value)}
          placeholder="平台，如 onebot"
          className="studio-input studio-mono w-32"
        />
        <input
          type="text"
          aria-label="模拟群号"
          disabled={isDirect}
          value={guildId}
          onChange={(event) => setGuildId(event.target.value)}
          placeholder="群号，如 10086"
          className="studio-input studio-mono w-36"
        />
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={isDirect}
            onChange={(event) => setIsDirect(event.target.checked)}
          />
          <span>模拟私聊</span>
        </label>
        <StudioButton
          variant="secondary"
          size="xs"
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
      {verdict && (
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
      )}
    </div>
  )
}

function QuickModeCardGrid(props: {
  readonly mode: PluginScopePresetMode
  readonly isReadOnly: boolean
  readonly onSelectQuickMode: (nextMode: QuickModeCardSpec['mode']) => void
  readonly onSelectCustomMode: () => void
}): JSX.Element {
  const isCustomSelected = props.mode === PluginScopePresetMode.CUSTOM
  return (
    <div
      data-testid="plugin-scope-quick-cards"
      className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2"
    >
      {QUICK_MODE_CARDS.map((card) => {
        const isSelected = props.mode === card.mode
        const ModeIcon = MODE_ICONS[card.mode]
        return (
          <button
            key={card.mode}
            type="button"
            disabled={props.isReadOnly}
            aria-pressed={isSelected}
            onClick={() => props.onSelectQuickMode(card.mode)}
            className={`${MODE_CARD_BASE_CLASS} ${
              isSelected ? STUDIO_TONE_CLASSES.accent : MODE_CARD_IDLE_CLASS
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <ModeIcon className="w-4 h-4" />
              <span>{card.title}</span>
            </div>
            <div className="text-[11px] opacity-80">{card.description}</div>
          </button>
        )
      })}
      <button
        type="button"
        disabled={props.isReadOnly}
        aria-pressed={isCustomSelected}
        onClick={props.onSelectCustomMode}
        className={`${MODE_CARD_BASE_CLASS} ${
          isCustomSelected ? STUDIO_TONE_CLASSES.accent : MODE_CARD_IDLE_CLASS
        }`}
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <SlidersHorizontal className="w-4 h-4" />
          <span>自定义规则</span>
        </div>
        <div className="text-[11px] opacity-80">按多字段组合精细匹配条件</div>
      </button>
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
  const queryClient = useQueryClient()
  const toast = useStudioToast()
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
      const serialized = serializeEditorTreeToAst(editorTree)
      return serialized.isValid ? serialized.ast : null
    }
    return compilePresetToFilter({ mode, guildIds, platforms, isGroupOnly })
  }, [editorTree, guildIds, isGroupOnly, mode, platforms])

  const channelRulesQuery = useChannelRulesQuery(entry.id, rpcClient)
  const ruleCount = channelRulesQuery.data?.items.length ?? 0

  const saveScopeMutation = useMutation({
    mutationFn: (filterToSave: FilterAst | null) =>
      requireRpcClient(rpcClient).call('plugins/updateEntry', {
        expectedRev,
        entryId: entry.id,
        summary: `Update plugin scope filter for ${entry.id}`,
        patch: { filter: filterToSave },
      }),
    onSuccess: () => {
      setScopeError(null)
      toast({ tone: 'success', message: `已保存「${entry.id}」的生效范围` })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginDetail(entry.id) })
      onFilterSaved?.()
    },
    onError: (error) => {
      setScopeError(extractErrorMessage(error, '保存生效范围失败'))
    },
  })

  const handleSelectQuickMode = (nextMode: QuickModeCardSpec['mode']): void => {
    setMode(nextMode)
    setScopeError(null)
    const nextAst = compilePresetToFilter({ mode: nextMode, guildIds, platforms, isGroupOnly })
    setEditorTree(hydrateEditorTree(nextAst))
  }

  const handleSaveScope = (): void => {
    if (isGuildListMode(mode) && guildIds.length === 0 && platforms.length === 0) {
      setScopeError('请至少填写一个群号或勾选一个限定平台后再保存。')
      return
    }
    if (mode === PluginScopePresetMode.CUSTOM && currentAst === null) {
      setScopeError('高级条件存在未填写完整的项，请补全后再保存。')
      return
    }
    setScopeError(null)
    saveScopeMutation.mutate(currentAst)
  }

  return (
    <div className="space-y-4">
      <section className="studio-crystal p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h3 className="studio-title text-xs">快捷生效范围</h3>
            <p className="text-[11px] text-[var(--studio-ink-muted)]">
              当前规则：{summarizePluginScope(currentAst, ruleCount)}
            </p>
          </div>
          {!isReadOnly && (
            <StudioButton
              variant="primary"
              size="sm"
              icon={Save}
              data-testid="plugin-scope-save-btn"
              isLoading={saveScopeMutation.isPending}
              disabled={!rpcClient}
              onClick={handleSaveScope}
            >
              保存生效范围
            </StudioButton>
          )}
        </div>

        <QuickModeCardGrid
          mode={mode}
          isReadOnly={isReadOnly}
          onSelectQuickMode={handleSelectQuickMode}
          onSelectCustomMode={() => {
            setMode(PluginScopePresetMode.CUSTOM)
            setIsAdvancedOpen(true)
          }}
        />

        {isGuildListMode(mode) && (
          <div className="space-y-3 pt-2 studio-hairline-t">
            <BulkChipInput
              values={guildIds}
              inputAriaLabel="批量输入群号"
              removeAriaLabelPrefix="移除群号 "
              emptyPlaceholder="输入或粘贴群号（支持逗号、空格、换行批量粘贴）…"
              filledPlaceholder="输入或粘贴群号（支持逗号、空格、换行批量粘贴）…"
              formatDuplicateHint={(count) => `已忽略 ${count} 个重复群号`}
              isInputMonospace
              isReadOnly={isReadOnly}
              onChange={setGuildIds}
            />
            <PlatformCheckboxes
              selectedPlatforms={platforms}
              isReadOnly={isReadOnly}
              onChange={setPlatforms}
            />
            {mode === PluginScopePresetMode.GUILD_BLOCKLIST && (
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isReadOnly}
                  checked={isGroupOnly}
                  onChange={(event) => setIsGroupOnly(event.target.checked)}
                />
                <span>同时限制为仅群聊生效（排除私聊）</span>
              </label>
            )}
          </div>
        )}

        <ScopeErrorAlert message={scopeError} />
      </section>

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
