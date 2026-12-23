import type { ControlPlaneChannelRule, ControlPlaneRuleScopeType } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Plus, Trash2 } from 'lucide-react'
import { type JSX, useId, useMemo, useState } from 'react'
import {
  extractErrorMessage,
  isOptionalServiceUnavailable,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../../lib/display-labels.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../../lib/scope-id.ts'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSelect,
  useStudioToast,
} from '../ui/index.ts'

type OverrideScopeType = 'platform' | 'guild' | 'channel'

const OVERRIDE_ACTION_ENABLE = 'enable'
const OVERRIDE_ACTION_DISABLE = 'disable'
const OVERRIDE_ENABLED_LABEL = '单独启用'
const OVERRIDE_DISABLED_LABEL = '单独停用'
const OFFLINE_SERVICE_MESSAGE = '过滤服务暂不可用'
const SAVE_RULE_ERROR_FALLBACK = '保存作用域特例失败'
const DELETE_RULE_ERROR_FALLBACK = '删除作用域特例失败'
const LOAD_RULES_ERROR_FALLBACK = '加载作用域特例失败'
const SUGGESTION_QUERY_LIMIT = 50
const MAX_QUICK_FILL_CHIPS = 8
const MUTED_STATUS_CLASS = 'text-xs text-[var(--studio-ink-muted)]'
const ALERT_CONTAINER_BASE_CLASS = 'text-xs rounded-[var(--studio-radius-sm)] border'

const OVERRIDE_SCOPE_TYPE_LABELS: Readonly<Record<OverrideScopeType, string>> = {
  platform: '平台',
  guild: '空间·群组',
  channel: '频道·房间',
}

interface SaveChannelRulePayload {
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly isEnabled: boolean
}

interface ScopeSuggestionOption {
  readonly value: string
  readonly label: string
}

function formatOverrideActionLabel(isEnabled: boolean): string {
  return isEnabled ? OVERRIDE_ENABLED_LABEL : OVERRIDE_DISABLED_LABEL
}

/** Query dynamic override rules scoped to a single plugin entry. */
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

/** Query active bots softly for dynamic platform suggestions; ignores offline/unmocked RPC errors. */
export function useActiveBotsQuery(rpcClient: ControlPlaneRpcClient | undefined) {
  return useQuery({
    queryKey: STUDIO_QUERY_KEYS.channelsBots,
    enabled: Boolean(rpcClient),
    queryFn: async ({ signal }) => {
      try {
        return await requireRpcClient(rpcClient).call('channels/listBots', {}, signal)
      } catch {
        return null
      }
    },
    retry: false,
  })
}

function useActiveChannelsQuery(rpcClient: ControlPlaneRpcClient | undefined) {
  return useQuery({
    queryKey: STUDIO_QUERY_KEYS.channelsList,
    enabled: Boolean(rpcClient),
    queryFn: async ({ signal }) => {
      try {
        return await requireRpcClient(rpcClient).call(
          'channels/listChannels',
          { limit: SUGGESTION_QUERY_LIMIT },
          signal,
        )
      } catch {
        return null
      }
    },
    retry: false,
  })
}

function buildScopeSuggestions(
  scopeType: OverrideScopeType,
  botPlatforms: readonly string[],
  channels: readonly {
    readonly platform: string
    readonly channelId: string
    readonly guildId: string | null
    readonly name: string
  }[],
): readonly ScopeSuggestionOption[] {
  const seen = new Set<string>()
  const options: ScopeSuggestionOption[] = []
  const pushUnique = (value: string, label: string): void => {
    if (value.length === 0 || seen.has(value)) return
    seen.add(value)
    options.push({ value, label })
  }

  if (scopeType === 'platform') {
    for (const platform of botPlatforms) pushUnique(platform, platform)
    for (const channel of channels) pushUnique(channel.platform, channel.platform)
    return options
  }

  if (scopeType === 'guild') {
    for (const channel of channels) {
      if (!channel.guildId) continue
      const qualified = `${channel.platform}:${channel.guildId}`
      pushUnique(qualified, qualified)
    }
    return options
  }

  for (const channel of channels) {
    const qualified = `${channel.platform}:${channel.channelId}`
    const label = channel.name.trim().length > 0 ? `${channel.name} (${qualified})` : qualified
    pushUnique(qualified, label)
  }
  return options
}

/** Shared inline danger alert for scope filter validation and RPC failures. */
export function ScopeErrorAlert(props: { readonly message: string | null }): JSX.Element | null {
  if (!props.message) return null
  return (
    <div
      role="alert"
      className={`flex items-center gap-2 px-3 py-2 ${ALERT_CONTAINER_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger}`}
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
    onSuccess: (savedResponse) => {
      onError(null)
      onRuleSaved()
      toast({
        tone: 'success',
        message: `已保存特例：${savedResponse.rule.scopeId}（${formatOverrideActionLabel(savedResponse.rule.enabled)}）`,
      })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onError(extractErrorMessage(error, SAVE_RULE_ERROR_FALLBACK))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (rule: ControlPlaneChannelRule) =>
      requireRpcClient(rpcClient).call('filters/deleteChannelRule', {
        scopeType: rule.scopeType,
        scopeId: rule.scopeId,
        pluginId: entryId,
      }),
    onSuccess: (_response, deletedRule) => {
      onError(null)
      toast({ tone: 'success', message: `已移除特例 ${deletedRule.scopeId}` })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onError(extractErrorMessage(error, DELETE_RULE_ERROR_FALLBACK))
    },
  })

  return { saveMutation, deleteMutation }
}

function ScopeSuggestionChips(props: {
  readonly suggestions: readonly ScopeSuggestionOption[]
  readonly onSelect: (value: string) => void
}): JSX.Element | null {
  if (props.suggestions.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
      <span className="text-[var(--studio-ink-muted)]">快捷填入：</span>
      {props.suggestions.slice(0, MAX_QUICK_FILL_CHIPS).map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => props.onSelect(option.value)}
          className="px-2 py-0.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] studio-mono cursor-pointer"
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function ChannelOverrideForm(props: {
  readonly scopeType: OverrideScopeType
  readonly scopeId: string
  readonly isRuleEnabled: boolean
  readonly isSaving: boolean
  readonly suggestions: readonly ScopeSuggestionOption[]
  readonly onChangeScopeType: (nextType: OverrideScopeType) => void
  readonly onChangeScopeId: (nextId: string) => void
  readonly onChangeRuleEnabled: (isEnabled: boolean) => void
  readonly onSubmit: () => void
}): JSX.Element {
  const datalistId = useId()
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StudioSelect
          aria-label="特例作用域类型"
          size="sm"
          value={props.scopeType}
          onChange={(event) => props.onChangeScopeType(event.target.value as OverrideScopeType)}
          wrapperClassName="w-auto min-w-[108px]"
        >
          <option value="platform">{OVERRIDE_SCOPE_TYPE_LABELS.platform}</option>
          <option value="guild">{OVERRIDE_SCOPE_TYPE_LABELS.guild}</option>
          <option value="channel">{OVERRIDE_SCOPE_TYPE_LABELS.channel}</option>
        </StudioSelect>
        <StudioInput
          type="text"
          size="sm"
          isMono
          list={props.suggestions.length > 0 ? datalistId : undefined}
          aria-label="特例作用域 ID"
          value={props.scopeId}
          onChange={(event) => props.onChangeScopeId(event.target.value)}
          placeholder={resolveScopeIdPlaceholder(props.scopeType)}
          className="flex-1 min-w-[220px]"
        />
        {props.suggestions.length > 0 && (
          <datalist id={datalistId}>
            {props.suggestions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </datalist>
        )}
        <StudioSelect
          aria-label="特例启停策略"
          size="sm"
          value={props.isRuleEnabled ? OVERRIDE_ACTION_ENABLE : OVERRIDE_ACTION_DISABLE}
          onChange={(event) =>
            props.onChangeRuleEnabled(event.target.value === OVERRIDE_ACTION_ENABLE)
          }
          wrapperClassName="w-auto min-w-[152px]"
        >
          <option value={OVERRIDE_ACTION_ENABLE}>在此作用域单独启用</option>
          <option value={OVERRIDE_ACTION_DISABLE}>在此作用域单独停用</option>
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
      <ScopeSuggestionChips suggestions={props.suggestions} onSelect={props.onChangeScopeId} />
    </div>
  )
}

function ChannelOverrideRow(props: {
  readonly rule: ControlPlaneChannelRule
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly isDeleting: boolean
  readonly onToggleRule: (rule: ControlPlaneChannelRule) => void
  readonly onDeleteRule: (rule: ControlPlaneChannelRule) => void
}): JSX.Element {
  const { rule } = props
  return (
    <div className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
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
          {formatOverrideActionLabel(rule.enabled)}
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
    return <div className={MUTED_STATUS_CLASS}>正在加载作用域特例…</div>
  }
  if (props.rules.length === 0) {
    return <div className={MUTED_STATUS_CLASS}>当前实例暂无平台、空间或频道级特例覆写。</div>
  }

  return (
    <div className="divide-y divide-[var(--studio-hairline)] studio-hairline-t">
      {props.rules.map((rule) => (
        <ChannelOverrideRow
          key={rule.id}
          rule={rule}
          isReadOnly={props.isReadOnly}
          isSaving={props.isSaving}
          isDeleting={props.isDeleting}
          onToggleRule={props.onToggleRule}
          onDeleteRule={props.onDeleteRule}
        />
      ))}
    </div>
  )
}

function ChannelOverridesUnavailableState(props: {
  readonly hasRpcClient: boolean
  readonly queryError: unknown
}): JSX.Element {
  if (!props.hasRpcClient) {
    return <div className={MUTED_STATUS_CLASS}>暂未连接到服务端。</div>
  }
  return (
    <div role="alert" className={`p-2.5 ${ALERT_CONTAINER_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn}`}>
      {isOptionalServiceUnavailable(props.queryError)
        ? OFFLINE_SERVICE_MESSAGE
        : extractErrorMessage(props.queryError, LOAD_RULES_ERROR_FALLBACK)}
    </div>
  )
}

/** Layer-2 cross-platform scoped override section (`platform` / `guild` / `channel`) inside `PluginScopeFilterPanel`. */
export function ScopeChannelOverridesSection(props: {
  readonly entryId: string
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [scopeType, setScopeType] = useState<OverrideScopeType>('guild')
  const [scopeId, setScopeId] = useState('')
  const [isRuleEnabled, setIsRuleEnabled] = useState(true)
  const [overrideError, setOverrideError] = useState<string | null>(null)

  const rulesQuery = useChannelRulesQuery(props.entryId, props.rpcClient)
  const botsQuery = useActiveBotsQuery(props.rpcClient)
  const channelsQuery = useActiveChannelsQuery(props.rpcClient)
  const { saveMutation, deleteMutation } = useChannelRuleMutations(
    props.entryId,
    props.rpcClient,
    setOverrideError,
    () => setScopeId(''),
  )

  const suggestions = useMemo(() => {
    const botPlatforms = (botsQuery.data?.items ?? []).map((bot) => bot.platform)
    const channels = channelsQuery.data?.items ?? []
    return buildScopeSuggestions(scopeType, botPlatforms, channels)
  }, [botsQuery.data?.items, channelsQuery.data?.items, scopeType])

  const handleAddRule = (): void => {
    const trimmedScopeId = scopeId.trim()
    const validationError = validateScopeIdInput(scopeType, trimmedScopeId)
    if (validationError !== null) {
      setOverrideError(validationError)
      return
    }
    setOverrideError(null)
    saveMutation.mutate({ scopeType, scopeId: trimmedScopeId, isEnabled: isRuleEnabled })
  }

  const handleToggleRule = (rule: ControlPlaneChannelRule): void => {
    saveMutation.mutate({
      scopeType: rule.scopeType,
      scopeId: rule.scopeId,
      isEnabled: !rule.enabled,
    })
  }

  const isUnavailable = !props.rpcClient || Boolean(rulesQuery.error)

  return (
    <section data-testid="plugin-channel-overrides" className="studio-crystal p-4 space-y-3">
      <div className="space-y-0.5">
        <h3 className="studio-title text-xs">作用域特例覆写</h3>
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          按平台、空间/群组或频道/房间单独覆写，优先级高于上方通用生效范围。
        </p>
      </div>
      {isUnavailable ? (
        <ChannelOverridesUnavailableState
          hasRpcClient={Boolean(props.rpcClient)}
          queryError={rulesQuery.error}
        />
      ) : (
        <>
          {!props.isReadOnly && (
            <ChannelOverrideForm
              scopeType={scopeType}
              scopeId={scopeId}
              isRuleEnabled={isRuleEnabled}
              isSaving={saveMutation.isPending}
              suggestions={suggestions}
              onChangeScopeType={(nextType) => {
                setScopeType(nextType)
                setOverrideError(null)
              }}
              onChangeScopeId={setScopeId}
              onChangeRuleEnabled={setIsRuleEnabled}
              onSubmit={handleAddRule}
            />
          )}
          <ScopeErrorAlert message={overrideError} />
          <ChannelOverrideList
            rules={rulesQuery.data?.items ?? []}
            isLoading={rulesQuery.isLoading}
            isReadOnly={props.isReadOnly}
            isSaving={saveMutation.isPending}
            isDeleting={deleteMutation.isPending}
            onToggleRule={handleToggleRule}
            onDeleteRule={(rule) => deleteMutation.mutate(rule)}
          />
        </>
      )}
    </section>
  )
}
