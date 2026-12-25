import type {
  ControlPlaneChannelRule,
  ControlPlaneInstalledPluginSummary,
  ControlPlaneRuleScopeType,
  FilterEvalInput,
  FilterExplainNode,
  FilterNode,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { type JSX, useCallback, useId, useMemo, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { DryRunPanel } from '../components/DryRunPanel.tsx'
import { SimulatorSectionHeader } from '../components/filter/AdapterSimulatorFields.tsx'
import { FilterScopeVennDiagram } from '../components/filter/FilterScopeVennDiagram.tsx'
import { RuleBuilder } from '../components/RuleBuilder.tsx'
import {
  LunarDiamondDot,
  StudioBadge,
  StudioButton,
  StudioCheckbox,
  StudioSectionCard,
  StudioSelect,
  useStudioToast,
} from '../components/ui/index.ts'
import {
  extractErrorMessage,
  RULE_SCOPE_LABELS,
  RULE_SCOPE_OPTIONS,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import {
  collectReferencedFilterFields,
  collectReferencedPlatformValues,
  type FilterEditorGroupNode,
  type FilterField,
  hydrateRootEditorTree,
  serializeEditorCanonicalSignature,
  serializeRootEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../lib/scope-id.ts'
import type { UnsavedDraftChangeItem } from '../lib/store.ts'
import {
  scrollAndPulseElement,
  useDraftDiscardReset,
  useUnsavedDraftRegistration,
} from '../lib/unsaved-draft-diff.ts'

const CHANNEL_RULES_QUERY_KEY = ['webui', 'filters', 'channelRules'] as const
const GLOBAL_SCOPE_ID = '*'
const DEFAULT_PLUGIN_ID = 'default'
const GLOBAL_PLUGINS_OPTION_LABEL = '全局所有插件 (*)'
const FILTERS_DRAFT_SOURCE_ID = 'filters-rule-editor'
const FILTERS_DRAFT_LABEL = '过滤器规则'
const FILTER_BUILDER_SECTION_TITLE = '规则构建器'
const FILTER_AST_MODIFIED_SUMMARY = '条件已修改'
const FILTERS_SIMULATOR_DESCRIPTION = '默认关闭；开启后将基于已装载适配器构造样本并实时调用校验链路'
const EMPTY_VALUE_LABEL = '空'
const BOOLEAN_ENABLED_LABEL = '已开启'
const BOOLEAN_DISABLED_LABEL = '已关闭'
const FILTER_META_SECTION_ID = 'meta'
const FILTER_BUILDER_SECTION_ID = 'builder'
const FILTER_META_SECTION_SELECTOR = `[data-filter-section="${FILTER_META_SECTION_ID}"]`
const FILTER_BUILDER_SECTION_SELECTOR = `[data-filter-section="${FILTER_BUILDER_SECTION_ID}"]`
const RULE_STATUS_DOT_SIZE_PX = 5
const OFFLINE_SERVICE_MESSAGE = '过滤服务暂不可用，请稍后重试。'
const LOAD_RULES_ERROR_FALLBACK = '加载规则列表失败'
const SAVE_RULE_ERROR_FALLBACK = '保存动态作用域规则失败'
const DELETE_RULE_ERROR_FALLBACK = '删除动态作用域规则失败'
const INLINE_ALERT_BASE_CLASS =
  'flex items-center gap-2 px-3 text-xs rounded-[var(--studio-radius-sm)] border'

const EMPTY_CATALOG_ITEMS: readonly ControlPlaneInstalledPluginSummary[] = []
const EMPTY_CHANNEL_RULES: readonly ControlPlaneChannelRule[] = []

const INITIAL_SAMPLE_AST: FilterNode = {
  op: 'and',
  children: [
    { op: 'in', field: 'platform', values: ['discord', 'telegram', 'onebot'] },
    { op: 'eq', field: 'isDirect', value: false },
  ],
}

interface ChannelRuleDraftMeta {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly isEnabled: boolean
}

interface PluginSelectOption {
  readonly value: string
  readonly label: string
}

interface SaveChannelRulePayload {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  readonly filter: FilterNode | null
}

type PendingDiscardAction =
  | { readonly kind: 'select'; readonly rule: ControlPlaneChannelRule }
  | { readonly kind: 'create' }

const INITIAL_RULE_META: ChannelRuleDraftMeta = {
  scopeType: 'global',
  scopeId: GLOBAL_SCOPE_ID,
  pluginId: DEFAULT_PLUGIN_ID,
  isEnabled: true,
}

const NEW_RULE_DRAFT_META: ChannelRuleDraftMeta = {
  scopeType: 'guild',
  scopeId: '',
  pluginId: '',
  isEnabled: true,
}

/** Props accepted by `FiltersPage`. */
export interface FiltersPageProps {
  /** Strongly typed RPC client wiring `filters/*` persistence and explain RPCs. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts editing when principal role is `observer`. */
  readonly isReadOnly?: boolean
}

function transitionRuleScopeType(
  prev: ChannelRuleDraftMeta,
  nextScope: ControlPlaneRuleScopeType,
): ChannelRuleDraftMeta {
  if (nextScope === 'global') {
    return { ...prev, scopeType: nextScope, scopeId: GLOBAL_SCOPE_ID }
  }
  const nextScopeId =
    prev.scopeType === 'global' && prev.scopeId.trim() === GLOBAL_SCOPE_ID ? '' : prev.scopeId
  return { ...prev, scopeType: nextScope, scopeId: nextScopeId }
}

function buildConfiguredPluginOptions(
  catalogItems: readonly ControlPlaneInstalledPluginSummary[],
  currentPluginId: string,
): readonly PluginSelectOption[] {
  const options: PluginSelectOption[] = [
    { value: GLOBAL_SCOPE_ID, label: GLOBAL_PLUGINS_OPTION_LABEL },
  ]
  const seenIds = new Set<string>([GLOBAL_SCOPE_ID])
  for (const item of catalogItems) {
    for (const entry of item.entries) {
      if (seenIds.has(entry.id)) continue
      seenIds.add(entry.id)
      options.push({
        value: entry.id,
        label: `${item.manifest.displayName} · ${entry.id}`,
      })
    }
  }
  const trimmedCurrent = currentPluginId.trim()
  if (trimmedCurrent.length > 0 && !seenIds.has(trimmedCurrent)) {
    options.push({ value: trimmedCurrent, label: trimmedCurrent })
  }
  return options
}

function validateAndBuildSavePayload(
  meta: ChannelRuleDraftMeta,
  ast: FilterNode | null,
):
  | { readonly isValid: true; readonly payload: SaveChannelRulePayload }
  | { readonly isValid: false; readonly errorMessage: string } {
  const trimmedScopeId = meta.scopeId.trim()
  const trimmedPluginId = meta.pluginId.trim()
  if (trimmedScopeId.length === 0 || trimmedPluginId.length === 0) {
    return {
      isValid: false,
      errorMessage: '请填写完整的作用域标识并选择目标插件后再保存规则。',
    }
  }
  const scopeError = validateScopeIdInput(meta.scopeType, trimmedScopeId)
  if (scopeError !== null) {
    return { isValid: false, errorMessage: scopeError }
  }
  return {
    isValid: true,
    payload: {
      scopeType: meta.scopeType,
      scopeId: trimmedScopeId,
      pluginId: trimmedPluginId,
      enabled: meta.isEnabled,
      filter: ast,
    },
  }
}

function ChannelRuleListItem(props: {
  readonly rule: ControlPlaneChannelRule
  readonly isSelected: boolean
  readonly isReadOnly: boolean
  readonly isDeleting: boolean
  readonly onSelect: () => void
  readonly onDelete: () => void
}): JSX.Element {
  const { rule, isSelected, isReadOnly, isDeleting } = props
  const statusToneClass = rule.enabled ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.muted

  return (
    <div
      data-testid={`channel-rule-item-${rule.id}`}
      className={`px-3 py-2.5 flex items-start justify-between gap-2 transition-colors ${
        isSelected
          ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
          : 'hover:bg-[var(--studio-surface-hover)]'
      }`}
    >
      <button
        type="button"
        aria-pressed={isSelected}
        onClick={props.onSelect}
        className="flex-1 min-w-0 text-left space-y-1 cursor-pointer"
      >
        <div className="flex items-center gap-1.5">
          <LunarDiamondDot tone={rule.enabled ? 'ok' : 'idle'} sizePx={RULE_STATUS_DOT_SIZE_PX} />
          <span className="text-xs font-medium studio-mono truncate">{rule.pluginId}</span>
          <span
            className={`px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border shrink-0 ${statusToneClass}`}
          >
            {rule.enabled ? '启用' : '停用'}
          </span>
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
          {RULE_SCOPE_LABELS[rule.scopeType]} · <span className="studio-mono">{rule.scopeId}</span>
        </div>
      </button>
      {!isReadOnly && (
        <StudioButton
          variant="danger-ghost"
          size="xs"
          isIconOnly
          icon={Trash2}
          aria-label={`删除规则 ${rule.pluginId}`}
          disabled={isDeleting}
          onClick={props.onDelete}
        />
      )}
    </div>
  )
}

function ChannelRuleListBody(props: {
  readonly rules: readonly ControlPlaneChannelRule[]
  readonly selectedRuleId: string | null
  readonly isLoading: boolean
  readonly listError: unknown
  readonly isReadOnly: boolean
  readonly isDeleting: boolean
  readonly onSelectRule: (rule: ControlPlaneChannelRule) => void
  readonly onDeleteRule: (rule: ControlPlaneChannelRule) => void
}): JSX.Element {
  if (props.listError) {
    return (
      <div
        role="alert"
        data-testid="channel-rules-list-error"
        className={`m-3 p-2.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
      >
        {isServiceUnavailableError(props.listError)
          ? OFFLINE_SERVICE_MESSAGE
          : extractErrorMessage(props.listError, LOAD_RULES_ERROR_FALLBACK)}
      </div>
    )
  }
  if (props.isLoading) {
    return <div className="p-4 text-xs text-[var(--studio-ink-muted)]">正在加载动态作用域规则…</div>
  }
  if (props.rules.length === 0) {
    return <div className="p-4 text-xs text-[var(--studio-ink-muted)]">暂无动态作用域规则</div>
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.rules.map((rule) => (
        <ChannelRuleListItem
          key={rule.id}
          rule={rule}
          isSelected={rule.id === props.selectedRuleId}
          isReadOnly={props.isReadOnly}
          isDeleting={props.isDeleting}
          onSelect={() => props.onSelectRule(rule)}
          onDelete={() => props.onDeleteRule(rule)}
        />
      ))}
    </div>
  )
}

function ChannelRuleListRail(props: {
  readonly rules: readonly ControlPlaneChannelRule[]
  readonly selectedRuleId: string | null
  readonly isLoading: boolean
  readonly listError: unknown
  readonly isReadOnly: boolean
  readonly isDeleting: boolean
  readonly onRefresh: () => void
  readonly onCreateNew: () => void
  readonly onSelectRule: (rule: ControlPlaneChannelRule) => void
  readonly onDeleteRule: (rule: ControlPlaneChannelRule) => void
}): JSX.Element {
  return (
    <aside aria-label="动态作用域规则列表" className="min-w-0">
      <StudioSectionCard
        title={<span className="studio-display-title text-[15px]">动态作用域规则</span>}
        actions={
          <div className="flex items-center gap-1 shrink-0">
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={RefreshCw}
              aria-label="刷新规则列表"
              onClick={props.onRefresh}
            />
            {!props.isReadOnly && (
              <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onCreateNew}>
                新建规则
              </StudioButton>
            )}
          </div>
        }
      >
        <ChannelRuleListBody
          rules={props.rules}
          selectedRuleId={props.selectedRuleId}
          isLoading={props.isLoading}
          listError={props.listError}
          isReadOnly={props.isReadOnly}
          isDeleting={props.isDeleting}
          onSelectRule={props.onSelectRule}
          onDeleteRule={props.onDeleteRule}
        />
      </StudioSectionCard>
    </aside>
  )
}

function MetaScopeSelectField(props: {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly isReadOnly: boolean
  readonly onChangeScope: (nextScope: ControlPlaneRuleScopeType) => void
}): JSX.Element {
  const selectId = useId()
  return (
    <div className="space-y-1">
      <label htmlFor={selectId} className="block text-[var(--studio-ink-secondary)]">
        作用域类型
      </label>
      <StudioSelect
        id={selectId}
        aria-label="规则作用域"
        disabled={props.isReadOnly}
        value={props.scopeType}
        onChange={(event) => props.onChangeScope(event.target.value as ControlPlaneRuleScopeType)}
      >
        {RULE_SCOPE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
    </div>
  )
}

function MetaScopeIdField(props: {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly value: string
  readonly isReadOnly: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  return (
    <label className="space-y-1">
      <span className="text-[var(--studio-ink-secondary)]">作用域标识</span>
      <input
        type="text"
        aria-label="作用域 ID"
        disabled={props.isReadOnly}
        value={props.value}
        placeholder={resolveScopeIdPlaceholder(props.scopeType)}
        onChange={(event) => props.onChange(event.target.value)}
        className="studio-input studio-mono"
      />
    </label>
  )
}

function MetaTargetPluginSelectField(props: {
  readonly value: string
  readonly options: readonly PluginSelectOption[]
  readonly isReadOnly: boolean
  readonly onChange: (nextPluginId: string) => void
}): JSX.Element {
  const selectId = useId()
  return (
    <div className="space-y-1">
      <label htmlFor={selectId} className="block text-[var(--studio-ink-secondary)]">
        目标插件
      </label>
      <StudioSelect
        id={selectId}
        aria-label="插件条目 ID"
        disabled={props.isReadOnly}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        <option value="">请选择目标插件…</option>
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
    </div>
  )
}

function ChannelRuleMetaForm(props: {
  readonly meta: ChannelRuleDraftMeta
  readonly pluginOptions: readonly PluginSelectOption[]
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onChangeMeta: (updater: (prev: ChannelRuleDraftMeta) => ChannelRuleDraftMeta) => void
}): JSX.Element {
  const { meta, pluginOptions, isReadOnly, isSaving, onChangeMeta } = props
  return (
    <StudioSectionCard
      title={<span className="studio-display-title text-[15px]">生效范围与目标插件</span>}
      actions={isSaving ? <StudioBadge tone="accent">保存中…</StudioBadge> : undefined}
      bodyClassName="p-5 space-y-3"
    >
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
        <MetaScopeSelectField
          scopeType={meta.scopeType}
          isReadOnly={isReadOnly}
          onChangeScope={(nextScope) =>
            onChangeMeta((prev) => transitionRuleScopeType(prev, nextScope))
          }
        />
        <MetaScopeIdField
          scopeType={meta.scopeType}
          value={meta.scopeId}
          isReadOnly={isReadOnly}
          onChange={(scopeId) => onChangeMeta((prev) => ({ ...prev, scopeId }))}
        />
        <MetaTargetPluginSelectField
          value={meta.pluginId}
          options={pluginOptions}
          isReadOnly={isReadOnly}
          onChange={(pluginId) => onChangeMeta((prev) => ({ ...prev, pluginId }))}
        />
      </div>
      <StudioCheckbox
        isChecked={meta.isEnabled}
        disabled={isReadOnly}
        ariaLabel="启用规则"
        label="启用该规则"
        onCheckedChange={(isEnabled) => onChangeMeta((prev) => ({ ...prev, isEnabled }))}
      />
    </StudioSectionCard>
  )
}

function RuleInlineAlerts(props: {
  readonly errorMessage: string | null
  readonly savedMessage: string | null
}): JSX.Element | null {
  if (!props.errorMessage && !props.savedMessage) return null
  return (
    <div className="space-y-2">
      {props.errorMessage && (
        <div
          role="alert"
          data-testid="filter-save-error"
          className={`${INLINE_ALERT_BASE_CLASS} py-2 ${STUDIO_TONE_CLASSES.danger}`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{props.errorMessage}</span>
        </div>
      )}
      {props.savedMessage && (
        <div
          data-testid="filter-save-feedback"
          className={`${INLINE_ALERT_BASE_CLASS} py-1.5 ${STUDIO_TONE_CLASSES.ok}`}
        >
          <LunarDiamondDot tone="ok" />
          <span>{props.savedMessage}</span>
        </div>
      )}
    </div>
  )
}

function useChannelRulePersistence(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly onRuleSaved: (savedRule: ControlPlaneChannelRule, message: string) => void
  readonly onRuleDeleted: (deletedRule: ControlPlaneChannelRule, message: string) => void
  readonly onMutationError: (message: string) => void
}) {
  const { rpcClient, onRuleSaved, onRuleDeleted, onMutationError } = params
  const queryClient = useQueryClient()
  const toast = useStudioToast()

  const rulesQuery = useQuery({
    queryKey: CHANNEL_RULES_QUERY_KEY,
    queryFn: ({ signal }) => rpcClient.call('filters/listChannelRules', {}, signal),
    retry: false,
  })

  const catalogQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsCatalog,
    queryFn: ({ signal }) => rpcClient.call('plugins/catalog', {}, signal),
    retry: false,
  })

  const saveMutation = useMutation({
    mutationFn: (payload: SaveChannelRulePayload) =>
      rpcClient.call('filters/saveChannelRule', payload),
    onSuccess: (result) => {
      const message = `已保存规则：${result.rule.pluginId} (${result.rule.scopeId})`
      onRuleSaved(result.rule, message)
      toast({ tone: 'success', message })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onMutationError(extractErrorMessage(error, SAVE_RULE_ERROR_FALLBACK))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (rule: ControlPlaneChannelRule) =>
      rpcClient.call('filters/deleteChannelRule', {
        scopeType: rule.scopeType,
        scopeId: rule.scopeId,
        pluginId: rule.pluginId,
      }),
    onSuccess: (result, deletedRule) => {
      const message = result.isDeleted
        ? `已删除规则：${result.pluginId}`
        : `规则已被移除：${result.pluginId}`
      onRuleDeleted(deletedRule, message)
      toast({ tone: 'success', message })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onMutationError(extractErrorMessage(error, DELETE_RULE_ERROR_FALLBACK))
    },
  })

  return { rulesQuery, catalogQuery, saveMutation, deleteMutation }
}

function toRuleDraftMeta(rule: ControlPlaneChannelRule): ChannelRuleDraftMeta {
  return {
    scopeType: rule.scopeType,
    scopeId: rule.scopeId,
    pluginId: rule.pluginId,
    isEnabled: rule.enabled,
  }
}

function useServerExplainCallback(rpcClient: ControlPlaneRpcClient) {
  return useCallback(
    async (
      ast: FilterNode,
      evalInput: FilterEvalInput,
      signal?: AbortSignal,
    ): Promise<FilterExplainNode> => {
      const response = await rpcClient.call('filters/explain', { ast, input: evalInput }, signal)
      return response.tree
    },
    [rpcClient],
  )
}

function computeFilterRuleDraftChanges(params: {
  readonly baselineMeta: ChannelRuleDraftMeta
  readonly ruleMeta: ChannelRuleDraftMeta
  readonly baselineTreeSignature: string
  readonly currentTreeSignature: string
  readonly onLocateMeta: () => void
  readonly onLocateBuilder: () => void
}): readonly UnsavedDraftChangeItem[] {
  const { baselineMeta, ruleMeta, onLocateMeta, onLocateBuilder } = params
  const items: UnsavedDraftChangeItem[] = []
  if (ruleMeta.scopeType !== baselineMeta.scopeType) {
    items.push({
      id: 'filter-scope-type',
      label: '作用域类型',
      sectionTitle: FILTERS_DRAFT_LABEL,
      summary: `${RULE_SCOPE_LABELS[baselineMeta.scopeType]} → ${RULE_SCOPE_LABELS[ruleMeta.scopeType]}`,
      onLocate: onLocateMeta,
    })
  }
  if (ruleMeta.scopeId !== baselineMeta.scopeId) {
    items.push({
      id: 'filter-scope-id',
      label: '作用域 ID',
      sectionTitle: FILTERS_DRAFT_LABEL,
      summary: `${baselineMeta.scopeId || EMPTY_VALUE_LABEL} → ${ruleMeta.scopeId || EMPTY_VALUE_LABEL}`,
      onLocate: onLocateMeta,
    })
  }
  if (ruleMeta.pluginId !== baselineMeta.pluginId) {
    items.push({
      id: 'filter-plugin-id',
      label: '目标插件',
      sectionTitle: FILTERS_DRAFT_LABEL,
      summary: `${baselineMeta.pluginId || EMPTY_VALUE_LABEL} → ${ruleMeta.pluginId || EMPTY_VALUE_LABEL}`,
      onLocate: onLocateMeta,
    })
  }
  if (ruleMeta.isEnabled !== baselineMeta.isEnabled) {
    items.push({
      id: 'filter-enabled',
      label: '启用状态',
      sectionTitle: FILTERS_DRAFT_LABEL,
      summary: ruleMeta.isEnabled ? BOOLEAN_ENABLED_LABEL : BOOLEAN_DISABLED_LABEL,
      onLocate: onLocateMeta,
    })
  }
  if (params.currentTreeSignature !== params.baselineTreeSignature) {
    items.push({
      id: 'filter-ast',
      label: '规则条件表达式',
      sectionTitle: FILTER_BUILDER_SECTION_TITLE,
      summary: FILTER_AST_MODIFIED_SUMMARY,
      onLocate: onLocateBuilder,
    })
  }
  return items
}

function useFiltersDirtyRegistration(params: {
  readonly baselineMeta: ChannelRuleDraftMeta
  readonly ruleMeta: ChannelRuleDraftMeta
  readonly baselineTreeSignature: string
  readonly currentTreeSignature: string
}): boolean {
  const locateMetaSection = useCallback(() => {
    scrollAndPulseElement(FILTER_META_SECTION_SELECTOR)
  }, [])
  const locateBuilderSection = useCallback(() => {
    scrollAndPulseElement(FILTER_BUILDER_SECTION_SELECTOR, { shouldFocus: false })
  }, [])

  const unsavedRuleChanges = useMemo(
    () =>
      computeFilterRuleDraftChanges({
        baselineMeta: params.baselineMeta,
        ruleMeta: params.ruleMeta,
        baselineTreeSignature: params.baselineTreeSignature,
        currentTreeSignature: params.currentTreeSignature,
        onLocateMeta: locateMetaSection,
        onLocateBuilder: locateBuilderSection,
      }),
    [
      params.baselineMeta,
      params.baselineTreeSignature,
      params.currentTreeSignature,
      params.ruleMeta,
      locateBuilderSection,
      locateMetaSection,
    ],
  )
  const isRuleDirty = unsavedRuleChanges.length > 0

  useUnsavedDraftRegistration({
    sourceId: FILTERS_DRAFT_SOURCE_ID,
    label: FILTERS_DRAFT_LABEL,
    isDirty: isRuleDirty,
    changes: unsavedRuleChanges,
  })

  return isRuleDirty
}

function useFiltersPageController(rpcClient: ControlPlaneRpcClient) {
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null)
  const [ruleMeta, setRuleMeta] = useState<ChannelRuleDraftMeta>(INITIAL_RULE_META)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateRootEditorTree(INITIAL_SAMPLE_AST),
  )
  const [baselineMeta, setBaselineMeta] = useState<ChannelRuleDraftMeta>(INITIAL_RULE_META)
  const [baselineTreeSignature, setBaselineTreeSignature] = useState<string>(() =>
    serializeEditorCanonicalSignature(editorTree),
  )
  const [isSimulatorOpen, setIsSimulatorOpen] = useState(false)
  const [activeSampleInput, setActiveSampleInput] = useState<FilterEvalInput | null>(null)
  const [explainTree, setExplainTree] = useState<FilterExplainNode | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [savedMessage, setSavedMessage] = useState<string | null>(null)
  const [pendingDeleteRule, setPendingDeleteRule] = useState<ControlPlaneChannelRule | null>(null)
  const [pendingDiscardAction, setPendingDiscardAction] = useState<PendingDiscardAction | null>(
    null,
  )

  const currentTreeSignature = useMemo(
    () => serializeEditorCanonicalSignature(editorTree),
    [editorTree],
  )
  const isRuleDirty = useFiltersDirtyRegistration({
    baselineMeta,
    ruleMeta,
    baselineTreeSignature,
    currentTreeSignature,
  })

  const resetEditorDraft = (
    nextRuleId: string | null,
    nextMeta: ChannelRuleDraftMeta,
    nextAst: FilterNode | null,
    nextSavedMessage: string | null = null,
  ): void => {
    const nextTree = hydrateRootEditorTree(nextAst)
    setSelectedRuleId(nextRuleId)
    setRuleMeta(nextMeta)
    setBaselineMeta(nextMeta)
    setEditorTree(nextTree)
    setBaselineTreeSignature(serializeEditorCanonicalSignature(nextTree))
    setErrorMessage(null)
    setSavedMessage(nextSavedMessage)
  }

  const { rulesQuery, catalogQuery, saveMutation, deleteMutation } = useChannelRulePersistence({
    rpcClient,
    onRuleSaved: (savedRule, message) => {
      resetEditorDraft(savedRule.id, toRuleDraftMeta(savedRule), savedRule.filter, message)
    },
    onRuleDeleted: (deletedRule, message) => {
      if (selectedRuleId === deletedRule.id) {
        resetEditorDraft(null, INITIAL_RULE_META, null, message)
        return
      }
      setErrorMessage(null)
      setSavedMessage(message)
    },
    onMutationError: (message) => {
      setSavedMessage(null)
      setErrorMessage(message)
    },
  })

  const selectedRule = rulesQuery.data?.items.find((rule) => rule.id === selectedRuleId) ?? null
  useDraftDiscardReset(() => {
    const restoredTree = hydrateRootEditorTree(selectedRule?.filter ?? null)
    setRuleMeta(baselineMeta)
    setEditorTree(restoredTree)
    setBaselineTreeSignature(serializeEditorCanonicalSignature(restoredTree))
    setErrorMessage(null)
  })

  const requestServerExplain = useServerExplainCallback(rpcClient)
  const currentValidAst = useMemo(() => serializeRootEditorTreeToAst(editorTree).ast, [editorTree])
  const referencedFields = useMemo(() => collectReferencedFilterFields(editorTree), [editorTree])
  const preferredPlatforms = useMemo(
    () => collectReferencedPlatformValues(editorTree),
    [editorTree],
  )
  const catalogItems = catalogQuery.data?.items ?? EMPTY_CATALOG_ITEMS
  const pluginOptions = useMemo(
    () => buildConfiguredPluginOptions(catalogItems, ruleMeta.pluginId),
    [catalogItems, ruleMeta.pluginId],
  )

  const applySelectRule = (rule: ControlPlaneChannelRule): void =>
    resetEditorDraft(rule.id, toRuleDraftMeta(rule), rule.filter)

  const applyCreateNewRule = (): void =>
    resetEditorDraft(null, NEW_RULE_DRAFT_META, INITIAL_SAMPLE_AST)

  const handleToggleSimulator = (): void => {
    setIsSimulatorOpen((prevOpen) => {
      if (prevOpen) {
        setExplainTree(null)
        setActiveSampleInput(null)
      }
      return !prevOpen
    })
  }

  const handleSelectRule = (rule: ControlPlaneChannelRule): void => {
    if (isRuleDirty && rule.id !== selectedRuleId) {
      setPendingDiscardAction({ kind: 'select', rule })
      return
    }
    applySelectRule(rule)
  }

  const handleCreateNewRule = (): void => {
    if (isRuleDirty) {
      setPendingDiscardAction({ kind: 'create' })
      return
    }
    applyCreateNewRule()
  }

  const handleConfirmDiscard = (): void => {
    const action = pendingDiscardAction
    setPendingDiscardAction(null)
    if (!action) return
    if (action.kind === 'select') applySelectRule(action.rule)
    else applyCreateNewRule()
  }

  const handleSaveRule = (ast: FilterNode | null): void => {
    const validated = validateAndBuildSavePayload(ruleMeta, ast)
    if (!validated.isValid) {
      setSavedMessage(null)
      setErrorMessage(validated.errorMessage)
      return
    }
    setErrorMessage(null)
    saveMutation.mutate(validated.payload)
  }

  const handleConfirmDelete = (): void => {
    if (pendingDeleteRule === null) return
    const target = pendingDeleteRule
    setPendingDeleteRule(null)
    deleteMutation.mutate(target)
  }

  return {
    selectedRuleId,
    ruleMeta,
    isRuleDirty,
    pluginOptions,
    handleMetaChange: setRuleMeta,
    editorTree,
    handleTreeChange: setEditorTree,
    isSimulatorOpen,
    handleToggleSimulator,
    activeSampleInput,
    setActiveSampleInput,
    explainTree,
    setExplainTree,
    referencedFields,
    preferredPlatforms,
    errorMessage,
    savedMessage,
    pendingDeleteRule,
    setPendingDeleteRule,
    pendingDiscardAction,
    setPendingDiscardAction,
    rulesQuery,
    saveMutation,
    deleteMutation,
    currentValidAst,
    requestServerExplain,
    handleSelectRule,
    handleCreateNewRule,
    handleConfirmDiscard,
    handleSaveRule,
    handleConfirmDelete,
  }
}

function FiltersConfirmDialog(props: {
  readonly pendingDeleteRule: ControlPlaneChannelRule | null
  readonly pendingDiscardAction: PendingDiscardAction | null
  readonly isDeleting: boolean
  readonly onCancelDelete: () => void
  readonly onCancelDiscard: () => void
  readonly onConfirmDelete: () => void
  readonly onConfirmDiscard: () => void
}): JSX.Element {
  const isDeleteMode = props.pendingDeleteRule !== null
  const isOpen = isDeleteMode || props.pendingDiscardAction !== null
  const title = isDeleteMode ? '确认删除动态作用域规则' : '放弃未保存的规则修改？'
  const description = isDeleteMode
    ? `确定要删除插件「${props.pendingDeleteRule.pluginId}」在作用域 ${props.pendingDeleteRule.scopeId} 下的规则吗？`
    : '当前规则存在尚未保存的更改，继续切换将丢失这些修改。'
  return (
    <ConfirmDialog
      isOpen={isOpen}
      title={title}
      description={description}
      confirmLabel={isDeleteMode ? '确认删除' : '放弃并切换'}
      tone="danger"
      isPending={isDeleteMode && props.isDeleting}
      onCancel={isDeleteMode ? props.onCancelDelete : props.onCancelDiscard}
      onConfirm={isDeleteMode ? props.onConfirmDelete : props.onConfirmDiscard}
    />
  )
}

function FilterPolicyEditorCard(props: {
  readonly editorTree: FilterEditorGroupNode
  readonly explainTree: FilterExplainNode | null
  readonly isRuleDirty: boolean
  readonly isReadOnly: boolean
  readonly onChangeTree: (nextTree: FilterEditorGroupNode) => void
  readonly onSaveRule: (ast: FilterNode | null) => void
}): JSX.Element {
  return (
    <div data-filter-section={FILTER_BUILDER_SECTION_ID}>
      <StudioSectionCard bodyClassName="p-5 space-y-4">
        <div className="space-y-0.5">
          <h2 className="studio-title text-sm">过滤策略条件</h2>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">
            0 条条件即默认全量放行；点击「+ 添加条件」按需收窄生效范围
          </p>
        </div>
        <RuleBuilder
          tree={props.editorTree}
          canAllowEmptyRoot
          onChange={props.onChangeTree}
          explainTree={props.explainTree}
          isDirty={props.isRuleDirty}
          isReadOnly={props.isReadOnly}
          onSaveRoot={props.onSaveRule}
        />
      </StudioSectionCard>
    </div>
  )
}

function FilterSimulatorSectionCard(props: {
  readonly isOpen: boolean
  readonly currentValidAst: FilterNode | null
  readonly rpcClient: ControlPlaneRpcClient
  readonly referencedFields: ReadonlySet<FilterField>
  readonly preferredPlatforms: readonly string[]
  readonly onToggle: () => void
  readonly onSampleInputChange: (evalInput: FilterEvalInput | null) => void
  readonly onExplainResult: (explainNode: FilterExplainNode | null) => void
  readonly requestServerExplain: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>
}): JSX.Element {
  return (
    <StudioSectionCard bodyClassName="p-5 space-y-4">
      <SimulatorSectionHeader
        description={FILTERS_SIMULATOR_DESCRIPTION}
        isOpen={props.isOpen}
        onToggle={props.onToggle}
      />
      {props.isOpen && (
        <div className="pt-3 studio-hairline-t">
          <DryRunPanel
            ast={props.currentValidAst}
            rpcClient={props.rpcClient}
            referencedFields={props.referencedFields}
            preferredPlatforms={props.preferredPlatforms}
            onSampleInputChange={props.onSampleInputChange}
            onExplainResult={props.onExplainResult}
            requestServerExplain={props.requestServerExplain}
          />
        </div>
      )}
    </StudioSectionCard>
  )
}

/**
 * Visual filter rule workspace pairing persisted channel rule management, zero-toggle
 * `<RuleBuilder />`, default-OFF adapter-driven `<DryRunPanel />`, and interactive Venn diagram.
 *
 * @param props - RPC client and optional read-only role flag.
 * @returns Responsive rule management, authoring, and hit-test workspace.
 */
export function FiltersPage(props: FiltersPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const controller = useFiltersPageController(rpcClient)

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr] gap-6 items-start">
      <ChannelRuleListRail
        rules={controller.rulesQuery.data?.items ?? EMPTY_CHANNEL_RULES}
        selectedRuleId={controller.selectedRuleId}
        isLoading={controller.rulesQuery.isLoading}
        listError={controller.rulesQuery.error}
        isReadOnly={isReadOnly}
        isDeleting={controller.deleteMutation.isPending}
        onRefresh={() => void controller.rulesQuery.refetch()}
        onCreateNew={controller.handleCreateNewRule}
        onSelectRule={controller.handleSelectRule}
        onDeleteRule={(rule) => controller.setPendingDeleteRule(rule)}
      />
      <div className="min-w-0 space-y-6">
        <div data-filter-section={FILTER_META_SECTION_ID}>
          <ChannelRuleMetaForm
            meta={controller.ruleMeta}
            pluginOptions={controller.pluginOptions}
            isReadOnly={isReadOnly}
            isSaving={controller.saveMutation.isPending}
            onChangeMeta={controller.handleMetaChange}
          />
        </div>
        <RuleInlineAlerts
          errorMessage={controller.errorMessage}
          savedMessage={controller.savedMessage}
        />
        <FilterPolicyEditorCard
          editorTree={controller.editorTree}
          explainTree={controller.isSimulatorOpen ? controller.explainTree : null}
          isRuleDirty={controller.isRuleDirty}
          isReadOnly={isReadOnly}
          onChangeTree={controller.handleTreeChange}
          onSaveRule={controller.handleSaveRule}
        />
        <FilterSimulatorSectionCard
          isOpen={controller.isSimulatorOpen}
          currentValidAst={controller.currentValidAst}
          rpcClient={rpcClient}
          referencedFields={controller.referencedFields}
          preferredPlatforms={controller.preferredPlatforms}
          onToggle={controller.handleToggleSimulator}
          onSampleInputChange={controller.setActiveSampleInput}
          onExplainResult={controller.setExplainTree}
          requestServerExplain={controller.requestServerExplain}
        />
        <StudioSectionCard bodyClassName="p-5">
          <FilterScopeVennDiagram
            tree={controller.editorTree}
            isUnrestricted={controller.editorTree.children.length === 0}
            sampleInput={controller.isSimulatorOpen ? controller.activeSampleInput : null}
          />
        </StudioSectionCard>
      </div>
      <FiltersConfirmDialog
        pendingDeleteRule={controller.pendingDeleteRule}
        pendingDiscardAction={controller.pendingDiscardAction}
        isDeleting={controller.deleteMutation.isPending}
        onCancelDelete={() => controller.setPendingDeleteRule(null)}
        onCancelDiscard={() => controller.setPendingDiscardAction(null)}
        onConfirmDelete={controller.handleConfirmDelete}
        onConfirmDiscard={controller.handleConfirmDiscard}
      />
    </div>
  )
}
