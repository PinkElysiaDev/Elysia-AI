import type { ControlPlaneChannelRule } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Plus, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  extractErrorMessage,
  isOptionalServiceUnavailable,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../../lib/display-labels.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../../lib/scope-id.ts'
import { LunarDiamondDot, StudioButton, StudioSelect, useStudioToast } from '../ui/index.ts'

const OFFLINE_SERVICE_MESSAGE = '过滤服务暂不可用'

interface SaveChannelRulePayload {
  readonly scopeType: 'guild' | 'channel'
  readonly scopeId: string
  readonly isEnabled: boolean
}

/** Query channel override rules scoped to a single plugin entry. */
export function useChannelRulesQuery(
  entryId: string,
  rpcClient: ControlPlaneRpcClient | undefined,
) {
  return useQuery({
    queryKey: STUDIO_QUERY_KEYS.filterChannelRules(entryId),
    enabled: Boolean(rpcClient),
    queryFn: ({ signal }) =>
      requireRpcClient(rpcClient).call('filters/listChannelRules', { pluginId: entryId }, signal),
    retry: false,
  })
}

/** Shared inline danger alert for scope filter validation and RPC failures. */
export function ScopeErrorAlert(props: { readonly message: string | null }): JSX.Element | null {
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

function useChannelRuleMutations(
  entryId: string,
  rpcClient: ControlPlaneRpcClient | undefined,
  onError: (message: string | null) => void,
  onRuleSaved: () => void,
) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const rulesQueryKey = STUDIO_QUERY_KEYS.filterChannelRules(entryId)

  const saveMutation = useMutation({
    mutationFn: (payload: SaveChannelRulePayload) =>
      requireRpcClient(rpcClient).call('filters/saveChannelRule', {
        scopeType: payload.scopeType,
        scopeId: payload.scopeId,
        pluginId: entryId,
        enabled: payload.isEnabled,
        filter: null,
      }),
    onSuccess: (result) => {
      onError(null)
      onRuleSaved()
      toast({
        tone: 'success',
        message: `已保存特例：${result.rule.scopeId}（${result.rule.enabled ? '单独启用' : '单独停用'}）`,
      })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onError(extractErrorMessage(error, '保存单群特例失败'))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (rule: ControlPlaneChannelRule) =>
      requireRpcClient(rpcClient).call('filters/deleteChannelRule', {
        scopeType: rule.scopeType,
        scopeId: rule.scopeId,
        pluginId: entryId,
      }),
    onSuccess: (_result, deletedRule) => {
      onError(null)
      toast({ tone: 'success', message: `已移除特例 ${deletedRule.scopeId}` })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onError(extractErrorMessage(error, '删除单群特例失败'))
    },
  })

  return { saveMutation, deleteMutation }
}

function ChannelOverrideForm(props: {
  readonly scopeType: 'guild' | 'channel'
  readonly scopeId: string
  readonly isRuleEnabled: boolean
  readonly isSaving: boolean
  readonly onChangeScopeType: (nextType: 'guild' | 'channel') => void
  readonly onChangeScopeId: (nextId: string) => void
  readonly onChangeRuleEnabled: (isEnabled: boolean) => void
  readonly onSubmit: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <StudioSelect
        aria-label="特例作用域类型"
        size="sm"
        value={props.scopeType}
        onChange={(event) => props.onChangeScopeType(event.target.value as 'guild' | 'channel')}
        wrapperClassName="w-auto min-w-[96px]"
      >
        <option value="guild">群组</option>
        <option value="channel">频道</option>
      </StudioSelect>
      <input
        type="text"
        aria-label="特例作用域 ID"
        value={props.scopeId}
        onChange={(event) => props.onChangeScopeId(event.target.value)}
        placeholder={resolveScopeIdPlaceholder(props.scopeType)}
        className="studio-input studio-mono flex-1 min-w-[200px]"
      />
      <StudioSelect
        aria-label="特例启停策略"
        size="sm"
        value={props.isRuleEnabled ? 'enable' : 'disable'}
        onChange={(event) => props.onChangeRuleEnabled(event.target.value === 'enable')}
        wrapperClassName="w-auto min-w-[144px]"
      >
        <option value="enable">在此群单独启用</option>
        <option value="disable">在此群单独停用</option>
      </StudioSelect>
      <StudioButton
        variant="secondary"
        size="sm"
        icon={Plus}
        isLoading={props.isSaving}
        onClick={props.onSubmit}
      >
        添加特例
      </StudioButton>
    </div>
  )
}

function ChannelOverrideList(props: {
  readonly rules: readonly ControlPlaneChannelRule[]
  readonly isLoading: boolean
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly isDeleting: boolean
  readonly onToggleRule: (rule: ControlPlaneChannelRule) => void
  readonly onDeleteRule: (rule: ControlPlaneChannelRule) => void
}): JSX.Element {
  if (props.isLoading) {
    return <div className="text-xs text-[var(--studio-ink-muted)]">正在加载单群特例…</div>
  }
  if (props.rules.length === 0) {
    return (
      <div className="text-xs text-[var(--studio-ink-muted)]">
        当前插件暂无单群或单频道特例覆写。
      </div>
    )
  }

  return (
    <div className="divide-y divide-[var(--studio-hairline)] studio-hairline-t">
      {props.rules.map((rule) => (
        <div
          key={rule.id}
          className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            <LunarDiamondDot tone={rule.enabled ? 'ok' : 'danger'} />
            <span className="studio-mono truncate">
              {rule.scopeType}:{rule.scopeId}
            </span>
            <span
              className={`px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border ${
                rule.enabled ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
              }`}
            >
              {rule.enabled ? '单独启用' : '单独停用'}
            </span>
          </div>
          {!props.isReadOnly && (
            <div className="flex items-center gap-1.5 shrink-0">
              <StudioButton
                variant="secondary"
                size="xs"
                disabled={props.isSaving}
                onClick={() => props.onToggleRule(rule)}
              >
                改为{rule.enabled ? '停用' : '启用'}
              </StudioButton>
              <StudioButton
                variant="danger-ghost"
                size="xs"
                isIconOnly
                icon={Trash2}
                aria-label={`删除特例 ${rule.scopeId}`}
                disabled={props.isDeleting}
                onClick={() => props.onDeleteRule(rule)}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function ChannelOverridesBody(props: {
  readonly hasRpcClient: boolean
  readonly queryError: unknown
  readonly rules: readonly ControlPlaneChannelRule[]
  readonly isLoading: boolean
  readonly isReadOnly: boolean
  readonly scopeType: 'guild' | 'channel'
  readonly scopeId: string
  readonly isRuleEnabled: boolean
  readonly overrideError: string | null
  readonly isSaving: boolean
  readonly isDeleting: boolean
  readonly onChangeScopeType: (nextType: 'guild' | 'channel') => void
  readonly onChangeScopeId: (nextId: string) => void
  readonly onChangeRuleEnabled: (isEnabled: boolean) => void
  readonly onAddRule: () => void
  readonly onToggleRule: (rule: ControlPlaneChannelRule) => void
  readonly onDeleteRule: (rule: ControlPlaneChannelRule) => void
}): JSX.Element {
  if (!props.hasRpcClient) {
    return <div className="text-xs text-[var(--studio-ink-muted)]">暂未连接到服务端。</div>
  }
  if (props.queryError) {
    return (
      <div
        role="alert"
        className={`p-2.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.warn}`}
      >
        {isOptionalServiceUnavailable(props.queryError)
          ? OFFLINE_SERVICE_MESSAGE
          : extractErrorMessage(props.queryError, '加载单群特例失败')}
      </div>
    )
  }
  return (
    <>
      {!props.isReadOnly && (
        <ChannelOverrideForm
          scopeType={props.scopeType}
          scopeId={props.scopeId}
          isRuleEnabled={props.isRuleEnabled}
          isSaving={props.isSaving}
          onChangeScopeType={props.onChangeScopeType}
          onChangeScopeId={props.onChangeScopeId}
          onChangeRuleEnabled={props.onChangeRuleEnabled}
          onSubmit={props.onAddRule}
        />
      )}
      <ScopeErrorAlert message={props.overrideError} />
      <ChannelOverrideList
        rules={props.rules}
        isLoading={props.isLoading}
        isReadOnly={props.isReadOnly}
        isSaving={props.isSaving}
        isDeleting={props.isDeleting}
        onToggleRule={props.onToggleRule}
        onDeleteRule={props.onDeleteRule}
      />
    </>
  )
}

/** Layer-2 scoped single-guild and single-channel override section inside `PluginScopeFilterPanel`. */
export function ScopeChannelOverridesSection(props: {
  readonly entryId: string
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [scopeType, setScopeType] = useState<'guild' | 'channel'>('guild')
  const [scopeId, setScopeId] = useState('')
  const [isRuleEnabled, setIsRuleEnabled] = useState(true)
  const [overrideError, setOverrideError] = useState<string | null>(null)

  const rulesQuery = useChannelRulesQuery(props.entryId, props.rpcClient)
  const { saveMutation, deleteMutation } = useChannelRuleMutations(
    props.entryId,
    props.rpcClient,
    setOverrideError,
    () => setScopeId(''),
  )

  const handleAddRule = (): void => {
    const trimmed = scopeId.trim()
    const errorMessage = validateScopeIdInput(scopeType, trimmed)
    if (errorMessage !== null) {
      setOverrideError(errorMessage)
      return
    }
    setOverrideError(null)
    saveMutation.mutate({ scopeType, scopeId: trimmed, isEnabled: isRuleEnabled })
  }

  const handleToggleRule = (rule: ControlPlaneChannelRule): void => {
    saveMutation.mutate({
      scopeType: rule.scopeType === 'channel' ? 'channel' : 'guild',
      scopeId: rule.scopeId,
      isEnabled: !rule.enabled,
    })
  }

  return (
    <section data-testid="plugin-channel-overrides" className="studio-crystal p-4 space-y-3">
      <div className="space-y-0.5">
        <h3 className="studio-title text-xs">单群 / 单频道特例覆写</h3>
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          仅作用于当前实例，优先级高于上方通用生效范围。
        </p>
      </div>
      <ChannelOverridesBody
        hasRpcClient={Boolean(props.rpcClient)}
        queryError={rulesQuery.error}
        rules={rulesQuery.data?.items ?? []}
        isLoading={rulesQuery.isLoading}
        isReadOnly={props.isReadOnly}
        scopeType={scopeType}
        scopeId={scopeId}
        isRuleEnabled={isRuleEnabled}
        overrideError={overrideError}
        isSaving={saveMutation.isPending}
        isDeleting={deleteMutation.isPending}
        onChangeScopeType={setScopeType}
        onChangeScopeId={setScopeId}
        onChangeRuleEnabled={setIsRuleEnabled}
        onAddRule={handleAddRule}
        onToggleRule={handleToggleRule}
        onDeleteRule={(rule) => deleteMutation.mutate(rule)}
      />
    </section>
  )
}
