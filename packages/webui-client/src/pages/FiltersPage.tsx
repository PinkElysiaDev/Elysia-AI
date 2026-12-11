import type {
  ControlPlaneChannelRule,
  ControlPlaneRuleScopeType,
  FilterEvalInput,
  FilterExplainNode,
  FilterNode,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { DryRunPanel } from '../components/DryRunPanel.tsx'
import { RuleBuilder } from '../components/RuleBuilder.tsx'
import {
  type FilterEditorGroupNode,
  hydrateEditorTree,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  RpcClientError,
} from '../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../lib/scope-id.ts'
import { useStudioStore } from '../lib/store.ts'

const CHANNEL_RULES_QUERY_KEY = ['webui', 'filters', 'channelRules'] as const
const GLOBAL_SCOPE_ID = '*'
const DEFAULT_PLUGIN_ID = 'default'

const INITIAL_SAMPLE_AST: FilterNode = {
  op: 'and',
  children: [
    { op: 'eq', field: 'platform', value: 'onebot' },
    { op: 'in', field: 'guildId', values: ['10086', '10001'] },
  ],
}

const SCOPE_TYPE_OPTIONS: readonly {
  readonly value: ControlPlaneRuleScopeType
  readonly label: string
}[] = [
  { value: 'global', label: '全局 (global)' },
  { value: 'platform', label: '平台 (platform)' },
  { value: 'guild', label: '群组 / 社区 (guild)' },
  { value: 'channel', label: '频道 (channel)' },
]

interface ChannelRuleDraftMeta {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
}

interface RuleFeedbackBannerState {
  readonly kind: 'success' | 'error'
  readonly message: string
}

interface SaveChannelRulePayload {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  readonly filter: FilterNode
}

const INITIAL_RULE_META: ChannelRuleDraftMeta = {
  scopeType: 'global',
  scopeId: GLOBAL_SCOPE_ID,
  pluginId: DEFAULT_PLUGIN_ID,
  enabled: true,
}

const NEW_RULE_DRAFT_META: ChannelRuleDraftMeta = {
  scopeType: 'guild',
  scopeId: '',
  pluginId: '',
  enabled: true,
}

/** Props accepted by `FiltersPage`. */
export interface FiltersPageProps {
  /** Strongly typed RPC client wiring `filters/*` persistence and Dry-Run explain RPCs. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts editing when principal role is `observer`. */
  readonly isReadOnly?: boolean
}

function formatRuleRpcError(error: unknown, fallbackMessage: string): string {
  if (error instanceof RpcClientError) {
    return `[${error.code}] ${error.message}`
  }
  return error instanceof Error && error.message.length > 0 ? error.message : fallbackMessage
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

function validateAndBuildSavePayload(
  meta: ChannelRuleDraftMeta,
  ast: FilterNode,
):
  | { readonly ok: true; readonly payload: SaveChannelRulePayload }
  | { readonly ok: false; readonly errorMessage: string } {
  const trimmedScopeId = meta.scopeId.trim()
  const trimmedPluginId = meta.pluginId.trim()
  if (trimmedScopeId.length === 0 || trimmedPluginId.length === 0) {
    return {
      ok: false,
      errorMessage: '请填写非空的作用域 ID (scopeId) 与插件条目 ID (pluginId) 后再保存规则。',
    }
  }
  const scopeError = validateScopeIdInput(meta.scopeType, trimmedScopeId)
  if (scopeError !== null) {
    return { ok: false, errorMessage: scopeError }
  }
  return {
    ok: true,
    payload: {
      scopeType: meta.scopeType,
      scopeId: trimmedScopeId,
      pluginId: trimmedPluginId,
      enabled: meta.enabled,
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
  const statusTone = rule.enabled
    ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
    : 'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]'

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
          <span className="text-xs font-medium studio-mono truncate">{rule.pluginId}</span>
          <span className={`px-1.5 py-0.5 text-[10px] rounded border shrink-0 ${statusTone}`}>
            {rule.enabled ? '启用' : '停用'}
          </span>
        </div>
        <div className="text-[11px] studio-mono text-[var(--studio-ink-muted)] truncate">
          {rule.scopeType}:{rule.scopeId}
        </div>
      </button>
      {!isReadOnly && (
        <button
          type="button"
          aria-label={`删除规则 ${rule.pluginId}`}
          disabled={isDeleting}
          onClick={props.onDelete}
          className="p-1 rounded text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] disabled:opacity-50 cursor-pointer shrink-0"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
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
        className="m-3 p-2.5 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
      >
        {isServiceUnavailableError(props.listError)
          ? '过滤器服务 (ctx.filters) 当前离线 (503)，暂无法加载持久化规则。'
          : formatRuleRpcError(props.listError, '加载规则列表失败')}
      </div>
    )
  }
  if (props.isLoading) {
    return <div className="p-4 text-xs text-[var(--studio-ink-muted)]">正在加载频道规则…</div>
  }
  if (props.rules.length === 0) {
    return (
      <div className="p-4 text-xs text-[var(--studio-ink-muted)]">
        暂无持久化规则，可在右侧配置作用域与条件后点击「保存规则」。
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
    <aside
      aria-label="持久化频道规则列表"
      className="bg-[var(--studio-surface)] xl:studio-hairline-r flex flex-col min-h-0"
    >
      <div className="px-3 py-2.5 studio-hairline-b flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
          频道规则 (channel_rules)
        </h2>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label="刷新规则列表"
            onClick={props.onRefresh}
            className="p-1 rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
          {!props.isReadOnly && (
            <button
              type="button"
              onClick={props.onCreateNew}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              新建规则
            </button>
          )}
        </div>
      </div>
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
    </aside>
  )
}

function MetaScopeSelectField(props: {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly isReadOnly: boolean
  readonly onChangeScope: (nextScope: ControlPlaneRuleScopeType) => void
}): JSX.Element {
  return (
    <label className="space-y-1">
      <span className="text-[var(--studio-ink-secondary)]">作用域 (scopeType)</span>
      <select
        aria-label="规则作用域"
        disabled={props.isReadOnly}
        value={props.scopeType}
        onChange={(event) => props.onChangeScope(event.target.value as ControlPlaneRuleScopeType)}
        className="w-full px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        {SCOPE_TYPE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  )
}

function MetaTextField(props: {
  readonly label: string
  readonly ariaLabel: string
  readonly value: string
  readonly placeholder: string
  readonly isReadOnly: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  return (
    <label className="space-y-1">
      <span className="text-[var(--studio-ink-secondary)]">{props.label}</span>
      <input
        type="text"
        aria-label={props.ariaLabel}
        disabled={props.isReadOnly}
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
        className="w-full px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      />
    </label>
  )
}

function ChannelRuleMetaForm(props: {
  readonly meta: ChannelRuleDraftMeta
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onChangeMeta: (updater: (prev: ChannelRuleDraftMeta) => ChannelRuleDraftMeta) => void
}): JSX.Element {
  const { meta, isReadOnly, isSaving, onChangeMeta } = props
  return (
    <div className="p-3 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
          目标作用域与插件条目归属
        </span>
        {isSaving && (
          <span className="text-[11px] text-[var(--studio-info)] studio-mono">正在持久化…</span>
        )}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
        <MetaScopeSelectField
          scopeType={meta.scopeType}
          isReadOnly={isReadOnly}
          onChangeScope={(nextScope) =>
            onChangeMeta((prev) => transitionRuleScopeType(prev, nextScope))
          }
        />
        <MetaTextField
          label="作用域 ID (scopeId)"
          ariaLabel="作用域 ID"
          value={meta.scopeId}
          placeholder={resolveScopeIdPlaceholder(meta.scopeType)}
          isReadOnly={isReadOnly}
          onChange={(scopeId) => onChangeMeta((prev) => ({ ...prev, scopeId }))}
        />
        <MetaTextField
          label="插件条目 ID (pluginId)"
          ariaLabel="插件条目 ID"
          value={meta.pluginId}
          placeholder="对应配置 entry.id，例如 jukebox"
          isReadOnly={isReadOnly}
          onChange={(pluginId) => onChangeMeta((prev) => ({ ...prev, pluginId }))}
        />
      </div>
      <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
        <input
          type="checkbox"
          aria-label="启用规则"
          disabled={isReadOnly}
          checked={meta.enabled}
          onChange={(event) => onChangeMeta((prev) => ({ ...prev, enabled: event.target.checked }))}
        />
        <span>启用该动态规则 (enabled)</span>
      </label>
    </div>
  )
}

function RuleFeedbackBanner(props: {
  readonly feedback: RuleFeedbackBannerState | null
}): JSX.Element | null {
  if (!props.feedback) return null
  if (props.feedback.kind === 'success') {
    return (
      <div
        role="status"
        data-testid="filter-save-feedback"
        className="flex items-center gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]"
      >
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>{props.feedback.message}</span>
      </div>
    )
  }
  return (
    <div
      role="alert"
      data-testid="filter-save-error"
      className="flex items-center gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span>{props.feedback.message}</span>
    </div>
  )
}

function useChannelRulePersistence(
  rpcClient: ControlPlaneRpcClient,
  selectedRuleId: string | null,
  onSelectRuleId: (id: string | null) => void,
  onFeedback: (feedback: RuleFeedbackBannerState | null) => void,
) {
  const queryClient = useQueryClient()

  const rulesQuery = useQuery({
    queryKey: CHANNEL_RULES_QUERY_KEY,
    queryFn: ({ signal }) => rpcClient.call('filters/listChannelRules', {}, signal),
    retry: false,
  })

  const saveMutation = useMutation({
    mutationFn: (payload: SaveChannelRulePayload) =>
      rpcClient.call('filters/saveChannelRule', payload),
    onSuccess: (result) => {
      onSelectRuleId(result.rule.id)
      onFeedback({
        kind: 'success',
        message: `规则已持久化保存：${result.rule.pluginId} (${result.rule.scopeType}:${result.rule.scopeId})`,
      })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onFeedback({ kind: 'error', message: formatRuleRpcError(error, '保存频道规则失败') })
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
      onFeedback({
        kind: 'success',
        message: result.isDeleted
          ? `已删除规则：${result.pluginId} (${result.scopeType}:${result.scopeId})`
          : `规则不存在或已被删除：${result.pluginId}`,
      })
      void queryClient.invalidateQueries({ queryKey: CHANNEL_RULES_QUERY_KEY })
    },
    onError: (error) => {
      onFeedback({ kind: 'error', message: formatRuleRpcError(error, '删除频道规则失败') })
    },
  })

  return { rulesQuery, saveMutation, deleteMutation }
}

function toRuleDraftMeta(rule: ControlPlaneChannelRule): ChannelRuleDraftMeta {
  return {
    scopeType: rule.scopeType,
    scopeId: rule.scopeId,
    pluginId: rule.pluginId,
    enabled: rule.enabled,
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
  const [feedback, setFeedback] = useState<RuleFeedbackBannerState | null>(null)
  const [pendingDeleteRule, setPendingDeleteRule] = useState<ControlPlaneChannelRule | null>(null)

  useEffect(() => {
    useStudioStore.getState().setUnsavedDraft(isRuleDirty, isRuleDirty ? '过滤器规则' : null)
    return () => {
      useStudioStore.getState().setUnsavedDraft(false)
    }
  }, [isRuleDirty])

  const { rulesQuery, saveMutation, deleteMutation } = useChannelRulePersistence(
    rpcClient,
    selectedRuleId,
    setSelectedRuleId,
    (nextFeedback) => {
      if (nextFeedback?.kind === 'success') setIsRuleDirty(false)
      setFeedback(nextFeedback)
    },
  )
  const requestServerExplain = useServerExplainCallback(rpcClient)
  const currentValidAst = useMemo(() => {
    const serialized = serializeEditorTreeToAst(editorTree)
    return serialized.isValid ? serialized.ast : null
  }, [editorTree])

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
    setSelectedRuleId(rule.id)
    setRuleMeta(toRuleDraftMeta(rule))
    setEditorTree(hydrateEditorTree(rule.filter))
    setIsRuleDirty(false)
    setFeedback(null)
  }

  const handleCreateNewRule = (): void => {
    setSelectedRuleId(null)
    setRuleMeta(NEW_RULE_DRAFT_META)
    setEditorTree(hydrateEditorTree(INITIAL_SAMPLE_AST))
    setIsRuleDirty(false)
    setFeedback(null)
  }

  const handleSaveRule = (ast: FilterNode): void => {
    const validated = validateAndBuildSavePayload(ruleMeta, ast)
    if (!validated.ok) {
      setFeedback({ kind: 'error', message: validated.errorMessage })
      return
    }
    setFeedback(null)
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
    handleMetaChange,
    editorTree,
    handleTreeChange,
    explainTree,
    setExplainTree,
    feedback,
    pendingDeleteRule,
    setPendingDeleteRule,
    rulesQuery,
    saveMutation,
    deleteMutation,
    currentValidAst,
    requestServerExplain,
    handleSelectRule,
    handleCreateNewRule,
    handleSaveRule,
    handleConfirmDelete,
  }
}

/**
 * View 3: Visual Filter Rule Studio pairing persisted `channel_rules` management,
 * `RuleBuilder`, and live `DryRunPanel` explain traces.
 *
 * @param props - RPC client and optional read-only role flag.
 * @returns Three-column borderless rule management, authoring, and live explain workspace.
 */
export function FiltersPage(props: FiltersPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const controller = useFiltersPageController(rpcClient)

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[260px_1fr_360px] min-h-full">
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
      <div className="p-6 xl:studio-hairline-r space-y-4">
        <ChannelRuleMetaForm
          meta={controller.ruleMeta}
          isReadOnly={isReadOnly}
          isSaving={controller.saveMutation.isPending}
          onChangeMeta={controller.handleMetaChange}
        />
        <RuleFeedbackBanner feedback={controller.feedback} />
        <RuleBuilder
          tree={controller.editorTree}
          onChange={controller.handleTreeChange}
          explainTree={controller.explainTree}
          isReadOnly={isReadOnly}
          onSave={controller.handleSaveRule}
        />
      </div>
      <div className="p-5 bg-[var(--studio-surface)]">
        <DryRunPanel
          ast={controller.currentValidAst}
          onExplainResult={controller.setExplainTree}
          requestServerExplain={controller.requestServerExplain}
        />
      </div>
      <ConfirmDialog
        isOpen={controller.pendingDeleteRule !== null}
        title="确认删除动态频道规则"
        description={
          controller.pendingDeleteRule !== null
            ? `确定要删除插件「${controller.pendingDeleteRule.pluginId}」在作用域 ${controller.pendingDeleteRule.scopeType}:${controller.pendingDeleteRule.scopeId} 下的动态规则吗？`
            : ''
        }
        confirmLabel="确认删除"
        tone="danger"
        isPending={controller.deleteMutation.isPending}
        onCancel={() => controller.setPendingDeleteRule(null)}
        onConfirm={controller.handleConfirmDelete}
      />
    </div>
  )
}
