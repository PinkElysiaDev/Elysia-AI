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
import { type JSX, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { DryRunPanel } from '../components/DryRunPanel.tsx'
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
  type FilterEditorGroupNode,
  hydrateEditorTree,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../lib/scope-id.ts'
import { useStudioStore } from '../lib/store.ts'

const CHANNEL_RULES_QUERY_KEY = ['webui', 'filters', 'channelRules'] as const
const GLOBAL_SCOPE_ID = '*'
const DEFAULT_PLUGIN_ID = 'default'
const RULE_STATUS_DOT_SIZE_PX = 5
const OFFLINE_SERVICE_MESSAGE = '过滤服务暂不可用，请稍后重试。'

const INITIAL_SAMPLE_AST: FilterNode = {
  op: 'and',
  children: [
    { op: 'eq', field: 'platform', value: 'onebot' },
    { op: 'in', field: 'guildId', values: ['10086', '10001'] },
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
  readonly filter: FilterNode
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
  const options: PluginSelectOption[] = []
  const seenIds = new Set<string>()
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
    options.unshift({ value: trimmedCurrent, label: trimmedCurrent })
  }
  return options
}

function validateAndBuildSavePayload(
  meta: ChannelRuleDraftMeta,
  ast: FilterNode,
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
  const statusTone = rule.enabled ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.muted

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
            className={`px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border shrink-0 ${statusTone}`}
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
          : extractErrorMessage(props.listError, '加载规则列表失败')}
      </div>
    )
  }
  if (props.isLoading) {
    return <div className="p-4 text-xs text-[var(--studio-ink-muted)]">正在加载频道规则…</div>
  }
  if (props.rules.length === 0) {
    return (
      <div className="p-4 text-xs text-[var(--studio-ink-muted)]">
        暂无频道规则，可在右侧配置范围与条件后保存。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)] overflow-y-auto">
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
    <aside aria-label="频道规则列表" className="min-w-0">
      <StudioSectionCard
        title={<span className="studio-display-title text-[15px]">频道规则</span>}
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
          className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{props.errorMessage}</span>
        </div>
      )}
      {props.savedMessage && (
        <div
          data-testid="filter-save-feedback"
          className={`flex items-center gap-2 px-3 py-1.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.ok}`}
        >
          <LunarDiamondDot tone="ok" />
          <span>{props.savedMessage}</span>
        </div>
      )}
    </div>
  )
}

function useChannelRulePersistence(
  rpcClient: ControlPlaneRpcClient,
  selectedRuleId: string | null,
  onSelectRuleId: (id: string | null) => void,
  onSavedSuccess: (message: string) => void,
  onMutationError: (message: string) => void,
) {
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
      onSelectRuleId(result.rule.id)
      const message = `已保存规则：${result.rule.pluginId} (${result.rule.scopeId})`
      onSavedSuccess(message)
      toast({ tone: 'success', message })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onMutationError(extractErrorMessage(error, '保存频道规则失败'))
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
      if (selectedRuleId === deletedRule.id) onSelectRuleId(null)
      const message = result.isDeleted
        ? `已删除规则：${result.pluginId}`
        : `规则已被移除：${result.pluginId}`
      onSavedSuccess(message)
      toast({ tone: 'success', message })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onMutationError(extractErrorMessage(error, '删除频道规则失败'))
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

function useFiltersPageController(rpcClient: ControlPlaneRpcClient) {
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null)
  const [ruleMeta, setRuleMeta] = useState<ChannelRuleDraftMeta>(INITIAL_RULE_META)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateEditorTree(INITIAL_SAMPLE_AST),
  )
  const [isRuleDirty, setIsRuleDirty] = useState(false)
  const [explainTree, setExplainTree] = useState<FilterExplainNode | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [savedMessage, setSavedMessage] = useState<string | null>(null)
  const [pendingDeleteRule, setPendingDeleteRule] = useState<ControlPlaneChannelRule | null>(null)
  const [pendingDiscardAction, setPendingDiscardAction] = useState<PendingDiscardAction | null>(
    null,
  )

  useEffect(() => {
    useStudioStore.getState().setUnsavedDraft(isRuleDirty, isRuleDirty ? '过滤器规则' : null)
    return () => {
      useStudioStore.getState().setUnsavedDraft(false)
    }
  }, [isRuleDirty])

  const { rulesQuery, catalogQuery, saveMutation, deleteMutation } = useChannelRulePersistence(
    rpcClient,
    selectedRuleId,
    setSelectedRuleId,
    (message) => {
      setIsRuleDirty(false)
      setErrorMessage(null)
      setSavedMessage(message)
    },
    (message) => {
      setSavedMessage(null)
      setErrorMessage(message)
    },
  )
  const requestServerExplain = useServerExplainCallback(rpcClient)
  const currentValidAst = useMemo(() => {
    const serialized = serializeEditorTreeToAst(editorTree)
    return serialized.isValid ? serialized.ast : null
  }, [editorTree])

  const pluginOptions = useMemo(
    () => buildConfiguredPluginOptions(catalogQuery.data?.items ?? [], ruleMeta.pluginId),
    [catalogQuery.data?.items, ruleMeta.pluginId],
  )

  const resetEditorDraft = (
    nextRuleId: string | null,
    nextMeta: ChannelRuleDraftMeta,
    nextAst: FilterNode | null,
  ): void => {
    setSelectedRuleId(nextRuleId)
    setRuleMeta(nextMeta)
    setEditorTree(hydrateEditorTree(nextAst))
    setIsRuleDirty(false)
    setErrorMessage(null)
    setSavedMessage(null)
  }

  const applySelectRule = (rule: ControlPlaneChannelRule): void =>
    resetEditorDraft(rule.id, toRuleDraftMeta(rule), rule.filter)

  const applyCreateNewRule = (): void =>
    resetEditorDraft(null, NEW_RULE_DRAFT_META, INITIAL_SAMPLE_AST)

  const handleMetaChange = (
    updater: (prev: ChannelRuleDraftMeta) => ChannelRuleDraftMeta,
  ): void => {
    setRuleMeta(updater)
    setIsRuleDirty(true)
  }

  const handleTreeChange = (nextTree: FilterEditorGroupNode): void => {
    setEditorTree(nextTree)
    setIsRuleDirty(true)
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

  const handleSaveRule = (ast: FilterNode): void => {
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
    pluginOptions,
    handleMetaChange,
    editorTree,
    handleTreeChange,
    explainTree,
    setExplainTree,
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
  const title = isDeleteMode ? '确认删除频道规则' : '放弃未保存的规则修改？'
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

/**
 * Visual filter rule workspace pairing persisted channel rule management,
 * `<RuleBuilder />`, and live `<DryRunPanel />` hit testing.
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
        rules={controller.rulesQuery.data?.items ?? []}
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
        <ChannelRuleMetaForm
          meta={controller.ruleMeta}
          pluginOptions={controller.pluginOptions}
          isReadOnly={isReadOnly}
          isSaving={controller.saveMutation.isPending}
          onChangeMeta={controller.handleMetaChange}
        />
        <RuleInlineAlerts
          errorMessage={controller.errorMessage}
          savedMessage={controller.savedMessage}
        />
        <StudioSectionCard bodyClassName="p-5">
          <RuleBuilder
            tree={controller.editorTree}
            onChange={controller.handleTreeChange}
            explainTree={controller.explainTree}
            isReadOnly={isReadOnly}
            onSave={controller.handleSaveRule}
          />
        </StudioSectionCard>
        <StudioSectionCard bodyClassName="p-5">
          <DryRunPanel
            ast={controller.currentValidAst}
            onExplainResult={controller.setExplainTree}
            requestServerExplain={controller.requestServerExplain}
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
