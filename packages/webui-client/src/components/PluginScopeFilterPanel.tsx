import type {
  ControlPlanePluginDryRunResult,
  ControlPlanePluginEntryView,
  FilterAst,
  FilterEvalInput,
  FilterExplainNode,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ExternalLink, Play, Save } from 'lucide-react'
import { type JSX, useCallback, useMemo, useRef, useState } from 'react'
import {
  extractErrorMessage,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import { explainFilterAstLocal } from '../lib/filter-explain-local.ts'
import {
  type FilterEditorGroupNode,
  FilterScene,
  hydrateEditorTree,
  serializeEditorCanonicalSignature,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  coerceEntryFilterAst,
  KNOWN_SCOPE_SCENES,
  SCOPE_SCENE_LABELS,
} from '../lib/filter-preset-codec.ts'
import { PLUGIN_PACKAGE_RUNTIME, TAB_FILTERS } from '../lib/plugin-workbench-tabs.ts'
import { navigateStudioRoute, StudioRouteKind } from '../lib/router.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import type { UnsavedDraftChangeItem } from '../lib/store.ts'
import { scrollAndPulseElement, useUnsavedDraftRegistration } from '../lib/unsaved-draft-diff.ts'
import { FilterScopeVennDiagram } from './filter/FilterScopeVennDiagram.tsx'
import { RuleExecutionSummary } from './filter/RuleExecutionSummary.tsx'
import { RuleBuilder } from './RuleBuilder.tsx'
import {
  type FloatingDockSectionItem,
  LunarDiamondDot,
  StudioButton,
  StudioCheckbox,
  StudioFloatingDock,
  StudioInput,
  StudioSegmentedControl,
  StudioSelect,
  useStudioToast,
} from './ui/index.ts'

/** 2-state static filter strategy mode for a plugin entry. */
type PluginFilterPolicyMode = 'unrestricted' | 'conditional'

const SCOPE_SECTION_ID_POLICY = 'policy'
const SCOPE_SECTION_ID_SIMULATOR = 'simulator'
const SCOPE_SECTION_ID_VENN = 'venn'
const SCOPE_SECTION_TITLE = '生效范围与过滤'
const SAVE_SCOPE_LABEL = '保存生效范围'
const SCOPE_DRAFT_SOURCE_PREFIX = 'plugin-scope:'
const SCOPE_DRAFT_LABEL_PREFIX = '生效范围 · '
const DIRECT_SCENES: ReadonlySet<string> = new Set([FilterScene.DIRECT, FilterScene.WEBUI])

const POLICY_MODE_OPTIONS: readonly {
  readonly value: PluginFilterPolicyMode
  readonly label: string
}[] = [
  { value: 'unrestricted', label: '全量放行（无限制）' },
  { value: 'conditional', label: '按条件组合过滤' },
]

const SCOPE_OUTLINE_SECTIONS: readonly FloatingDockSectionItem[] = [
  { id: SCOPE_SECTION_ID_POLICY, title: '策略与条件组合' },
  { id: SCOPE_SECTION_ID_SIMULATOR, title: '跨平台命中测试' },
  { id: SCOPE_SECTION_ID_VENN, title: '放行/拒绝维恩图' },
]

const DEFAULT_DRY_RUN_FORM = {
  platform: 'discord',
  scene: 'channel',
  guildId: '90001',
  channelId: '90002',
  userId: '',
  isDirect: false,
} as const

const INCOMPLETE_RULE_ERROR = '过滤条件存在未填写完整的项，请补全后再保存。'
const SAVE_SCOPE_ERROR_FALLBACK = '保存生效范围失败'
const HIT_TEST_ERROR_FALLBACK = '规则命中测试失败'
const SWITCH_UNRESTRICTED_SUMMARY = '切换为全量放行（无限制）'
const SWITCH_CONDITIONAL_SUMMARY = '切换为按条件组合过滤'

interface DryRunSampleDraft {
  readonly platform: string
  readonly scene: string
  readonly guildId: string
  readonly channelId: string
  readonly userId: string
  readonly isDirect: boolean
}

interface HitTestScenarioPreset extends DryRunSampleDraft {
  readonly id: string
  readonly label: string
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
  /** Target plugin entry whose static `filter` AST is edited. */
  readonly entry: ControlPlanePluginEntryView
  /** Current config revision passed to `plugins/updateEntry`. */
  readonly expectedRev: number
  /** Optional control plane RPC client powering save, legacy rule probe, and hit testing. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write controls when the active principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `plugins/updateEntry` successfully saves the static filter. */
  readonly onFilterSaved?: () => void
}

function buildDryRunInput(draft: DryRunSampleDraft): FilterEvalInput {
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

function useLegacyChannelRulesCountQuery(
  entryId: string,
  rpcClient: ControlPlaneRpcClient | undefined,
): number {
  const query = useQuery({
    queryKey: STUDIO_QUERY_KEYS.filterChannelRules(entryId),
    enabled: Boolean(rpcClient),
    queryFn: async ({ signal }) => {
      try {
        return await requireRpcClient(rpcClient).call(
          'filters/listChannelRules',
          { pluginId: entryId },
          signal,
        )
      } catch {
        return null
      }
    },
    retry: false,
  })
  return query.data?.items.length ?? 0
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

function LegacyRulesNoticeBanner(props: { readonly count: number }): JSX.Element | null {
  if (props.count <= 0) return null
  const handleNavigate = (): void => {
    navigateStudioRoute({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: TAB_FILTERS,
    })
  }
  return (
    <div
      role="note"
      data-testid="plugin-scope-legacy-rules-notice"
      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.info}`}
    >
      <span>
        该实例在「核心运行时 → 过滤器规则」中还存有 <strong>{props.count}</strong>{' '}
        条动态作用域规则，运行时将与下方过滤条件叠加生效
      </span>
      <StudioButton variant="secondary" size="xs" icon={ExternalLink} onClick={handleNavigate}>
        查看动态规则
      </StudioButton>
    </div>
  )
}

function ScopeErrorAlert(props: { readonly message: string | null }): JSX.Element | null {
  if (!props.message) return null
  return (
    <div
      role="alert"
      className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span>{props.message}</span>
    </div>
  )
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
  readonly sampleDraft: DryRunSampleDraft
  readonly onChangeSampleDraft: (nextDraft: DryRunSampleDraft) => void
  readonly rpcClient?: ControlPlaneRpcClient
}): JSX.Element {
  const { sampleDraft, onChangeSampleDraft } = props
  const [verdict, setVerdict] = useState<ControlPlanePluginDryRunResult | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const hitTestMutation = useMutation({
    mutationFn: () =>
      requireRpcClient(props.rpcClient).call('filters/dryRunPlugin', {
        pluginId: props.pluginId,
        staticAst: props.currentAst,
        input: buildDryRunInput(sampleDraft),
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
    <div data-scope-section={SCOPE_SECTION_ID_SIMULATOR} className="space-y-2.5">
      <div className="space-y-0.5">
        <h3 className="studio-title text-xs">跨平台规则命中测试</h3>
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          选择预设场景或自定义字段，实时在下方维恩图中标出测试样本落点
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {HIT_TEST_SCENARIO_PRESETS.map((preset) => (
          <StudioButton
            key={preset.id}
            variant="ghost"
            size="xs"
            onClick={() =>
              onChangeSampleDraft({
                platform: preset.platform,
                scene: preset.scene,
                guildId: preset.guildId,
                channelId: preset.channelId,
                userId: preset.userId,
                isDirect: preset.isDirect,
              })
            }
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
          value={sampleDraft.platform}
          onChange={(event) =>
            onChangeSampleDraft({ ...sampleDraft, platform: event.target.value })
          }
          placeholder="平台，如 discord"
          className="w-28"
        />
        <StudioSelect
          aria-label="模拟会话场景"
          size="sm"
          value={sampleDraft.scene}
          onChange={(event) => {
            const nextScene = event.target.value
            const isNextDirect = DIRECT_SCENES.has(nextScene)
              ? true
              : nextScene.length > 0
                ? false
                : sampleDraft.isDirect
            onChangeSampleDraft({ ...sampleDraft, scene: nextScene, isDirect: isNextDirect })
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
          disabled={sampleDraft.isDirect}
          value={sampleDraft.guildId}
          onChange={(event) => onChangeSampleDraft({ ...sampleDraft, guildId: event.target.value })}
          placeholder="空间/群组 ID"
          className="w-32"
        />
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟频道/房间 ID"
          value={sampleDraft.channelId}
          onChange={(event) =>
            onChangeSampleDraft({ ...sampleDraft, channelId: event.target.value })
          }
          placeholder="频道/房间 ID"
          className="w-32"
        />
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="模拟用户 ID"
          value={sampleDraft.userId}
          onChange={(event) => onChangeSampleDraft({ ...sampleDraft, userId: event.target.value })}
          placeholder="用户 ID"
          className="w-28"
        />
        <StudioCheckbox
          isChecked={sampleDraft.isDirect}
          onCheckedChange={(isDirect) => onChangeSampleDraft({ ...sampleDraft, isDirect })}
          label="模拟私聊"
        />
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

function computeScopeDraftChanges(params: {
  readonly initialMode: PluginFilterPolicyMode
  readonly currentMode: PluginFilterPolicyMode
  readonly initialTreeSignature: string
  readonly currentTreeSignature: string
  readonly onLocatePolicy: () => void
}): readonly UnsavedDraftChangeItem[] {
  const { initialMode, currentMode, initialTreeSignature, currentTreeSignature, onLocatePolicy } =
    params
  const items: UnsavedDraftChangeItem[] = []
  if (currentMode !== initialMode) {
    items.push({
      id: 'scope-policy-mode',
      label: '过滤策略模式',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary:
        currentMode === 'unrestricted' ? SWITCH_UNRESTRICTED_SUMMARY : SWITCH_CONDITIONAL_SUMMARY,
      onLocate: onLocatePolicy,
    })
  } else if (currentMode === 'conditional' && currentTreeSignature !== initialTreeSignature) {
    items.push({
      id: 'scope-editor-tree',
      label: '条件组合表达式',
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: '过滤条件已变更',
      onLocate: onLocatePolicy,
    })
  }
  return items
}

/**
 * First-class per-plugin scope & filter configuration panel built around a 2-state policy
 * switch (`全量放行（无限制）` vs `按条件组合过滤`), direct `<RuleBuilder />`, structured
 * execution summary, live cross-platform hit-test simulator, and interactive Venn diagram.
 *
 * @param props - Target plugin entry, config revision, optional RPC client, and callbacks.
 * @returns Scope & filter authoring and visualization panel.
 */
export function PluginScopeFilterPanel(props: PluginScopeFilterPanelProps): JSX.Element {
  const { entry, expectedRev, rpcClient, isReadOnly = false, onFilterSaved } = props

  const initialAst = useMemo(() => coerceEntryFilterAst(entry.filter), [entry.filter])
  const initialMode: PluginFilterPolicyMode = initialAst === null ? 'unrestricted' : 'conditional'
  const initialTree = useMemo(() => hydrateEditorTree(initialAst), [initialAst])
  const initialTreeSignature = useMemo(
    () => serializeEditorCanonicalSignature(initialTree),
    [initialTree],
  )

  const [policyMode, setPolicyMode] = useState<PluginFilterPolicyMode>(initialMode)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(initialTree)
  const [scopeError, setScopeError] = useState<string | null>(null)
  const [sampleDraft, setSampleDraft] = useState<DryRunSampleDraft>(DEFAULT_DRY_RUN_FORM)
  const toolbarRef = useRef<HTMLDivElement | null>(null)

  const currentTreeSignature = useMemo(
    () => serializeEditorCanonicalSignature(editorTree),
    [editorTree],
  )
  const currentAst = useMemo(() => {
    if (policyMode === 'unrestricted') return null
    const serialized = serializeEditorTreeToAst(editorTree)
    return serialized.isValid ? serialized.ast : null
  }, [editorTree, policyMode])

  const sampleInput = useMemo(() => buildDryRunInput(sampleDraft), [sampleDraft])
  const localExplainTree = useMemo<FilterExplainNode | null>(() => {
    if (policyMode === 'unrestricted' || currentAst === null) return null
    return explainFilterAstLocal(currentAst, sampleInput)
  }, [currentAst, policyMode, sampleInput])

  const locatePolicySection = useCallback((): void => {
    scrollAndPulseElement(`[data-scope-section="${SCOPE_SECTION_ID_POLICY}"]`, {
      shouldFocus: false,
    })
  }, [])

  const scopeChanges = useMemo(
    () =>
      computeScopeDraftChanges({
        initialMode,
        currentMode: policyMode,
        initialTreeSignature,
        currentTreeSignature,
        onLocatePolicy: locatePolicySection,
      }),
    [initialMode, initialTreeSignature, currentTreeSignature, locatePolicySection, policyMode],
  )
  const isDirty = scopeChanges.length > 0

  useUnsavedDraftRegistration({
    sourceId: `${SCOPE_DRAFT_SOURCE_PREFIX}${entry.id}`,
    label: `${SCOPE_DRAFT_LABEL_PREFIX}${entry.id}`,
    isDirty,
    changes: scopeChanges,
  })

  const legacyDbRuleCount = useLegacyChannelRulesCountQuery(entry.id, rpcClient)
  const saveScopeMutation = useSaveScopeMutation({
    entryId: entry.id,
    expectedRev,
    rpcClient,
    onError: setScopeError,
    onFilterSaved,
  })

  const handleSaveScope = (): void => {
    if (policyMode === 'conditional' && currentAst === null) {
      setScopeError(INCOMPLETE_RULE_ERROR)
      return
    }
    setScopeError(null)
    saveScopeMutation.mutate(policyMode === 'unrestricted' ? null : currentAst)
  }

  return (
    <div className="space-y-4">
      <section
        data-scope-section={SCOPE_SECTION_ID_POLICY}
        className="studio-crystal p-4 space-y-4"
      >
        <div ref={toolbarRef} className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="studio-title text-sm">生效范围与过滤</h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <StudioSegmentedControl
              size="sm"
              layoutGroupId={`plugin-scope-policy-${entry.id}`}
              ariaLabel="过滤策略模式"
              testId="plugin-scope-policy-mode"
              options={POLICY_MODE_OPTIONS}
              value={policyMode}
              onChange={(nextMode) => {
                if (isReadOnly) return
                setPolicyMode(nextMode)
                setScopeError(null)
              }}
            />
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
                {SAVE_SCOPE_LABEL}
              </StudioButton>
            )}
          </div>
        </div>

        <LegacyRulesNoticeBanner count={legacyDbRuleCount} />

        <RuleExecutionSummary
          mode={policyMode}
          tree={editorTree}
          isDirty={isDirty}
          legacyOverrideCount={legacyDbRuleCount}
        />

        {policyMode === 'conditional' && (
          <RuleBuilder
            tree={editorTree}
            isDirty={isDirty}
            isSummaryHidden
            explainTree={localExplainTree}
            isReadOnly={isReadOnly}
            onChange={(nextTree) => {
              setEditorTree(nextTree)
              if (scopeError) setScopeError(null)
            }}
          />
        )}

        <ScopeErrorAlert message={scopeError} />
      </section>

      <section className="studio-crystal p-4 space-y-5">
        <InlineHitTestBar
          pluginId={entry.id}
          currentAst={currentAst}
          sampleDraft={sampleDraft}
          onChangeSampleDraft={setSampleDraft}
          rpcClient={rpcClient}
        />
        <div data-scope-section={SCOPE_SECTION_ID_VENN} className="pt-4 studio-hairline-t">
          <FilterScopeVennDiagram
            tree={editorTree}
            isUnrestricted={policyMode === 'unrestricted'}
            sampleInput={sampleInput}
          />
        </div>
      </section>

      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty={isDirty}
        isSaving={saveScopeMutation.isPending}
        isSaveDisabled={isReadOnly || !rpcClient}
        saveLabel={SAVE_SCOPE_LABEL}
        onSave={isReadOnly || !rpcClient ? undefined : handleSaveScope}
        sections={SCOPE_OUTLINE_SECTIONS}
        onSelectSection={(section) =>
          scrollAndPulseElement(`[data-scope-section="${section.id}"]`, { shouldFocus: false })
        }
      />
    </div>
  )
}
