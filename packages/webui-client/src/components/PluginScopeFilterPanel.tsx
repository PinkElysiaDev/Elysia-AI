import type {
  ControlPlaneChannelRule,
  ControlPlanePluginDryRunResult,
  ControlPlanePluginEntryView,
  FilterAst,
  FilterEvalInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  Play,
  Plus,
  Save,
  ShieldBan,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Users,
  X,
  XCircle,
} from 'lucide-react'
import { type ClipboardEvent, type JSX, type KeyboardEvent, useMemo, useState } from 'react'
import {
  type FilterEditorGroupNode,
  hydrateEditorTree,
  parseBulkChipTokens,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import {
  compilePresetToFilter,
  decompileFilterToPreset,
  KNOWN_SCOPE_PLATFORMS,
  PluginScopePresetMode,
  summarizePluginScope,
} from '../lib/filter-preset-codec.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  RpcClientError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../lib/scope-id.ts'
import { RuleBuilder } from './RuleBuilder.tsx'

const HTTP_STATUS_NOT_FOUND = 404
const RPC_UNAVAILABLE_ERROR_MESSAGE = 'RPC client unavailable'
const DEFAULT_DRY_RUN_PLATFORM = 'onebot'
const DEFAULT_DRY_RUN_GUILD_ID = '10086'

const STUDIO_TONE_CLASSES = {
  ok: 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]',
  warn: 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]',
  danger:
    'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]',
  accent:
    'border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]',
} as const

const MODE_CARD_BASE_CLASS =
  'p-3 rounded border text-left space-y-1 transition-colors cursor-pointer disabled:opacity-60'
const MODE_CARD_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] hover:bg-[var(--studio-surface-hover)]'

interface QuickModeCardSpec {
  readonly mode: Exclude<PluginScopePresetMode, 'custom'>
  readonly title: string
  readonly description: string
}

const QUICK_MODE_CARDS: readonly QuickModeCardSpec[] = [
  { mode: PluginScopePresetMode.ALL, title: '全频道生效', description: '不限群聊或私聊均响应' },
  {
    mode: PluginScopePresetMode.GROUP_ONLY,
    title: '仅群聊生效',
    description: '仅在存在群号时启用',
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

interface FeedbackBannerState {
  readonly kind: 'success' | 'error'
  readonly message: string
}

/** Props accepted by {@link PluginScopeFilterPanel}. */
export interface PluginScopeFilterPanelProps {
  /** Target plugin entry whose `filter` and scoped `channel_rules` are edited. */
  readonly entry: ControlPlanePluginEntryView
  /** Current config revision passed to `plugins/updateEntry`. */
  readonly expectedRev: number
  /** Optional control plane RPC client powering save, channel overrides, and dry-run. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write controls when the active principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `plugins/updateEntry` successfully saves the static filter. */
  readonly onFilterSaved?: () => void
}

function requireRpcClient(rpcClient: ControlPlaneRpcClient | undefined): ControlPlaneRpcClient {
  if (!rpcClient) throw new Error(RPC_UNAVAILABLE_ERROR_MESSAGE)
  return rpcClient
}

function isGuildListMode(mode: PluginScopePresetMode): boolean {
  return (
    mode === PluginScopePresetMode.GUILD_ALLOWLIST || mode === PluginScopePresetMode.GUILD_BLOCKLIST
  )
}

function coerceEntryFilterAst(
  rawFilter: string | Readonly<Record<string, unknown>> | undefined,
): FilterAst | null {
  if (
    !rawFilter ||
    typeof rawFilter !== 'object' ||
    typeof (rawFilter as { op?: unknown }).op !== 'string'
  ) {
    return null
  }
  return rawFilter as unknown as FilterAst
}

function formatPanelRpcError(error: unknown, fallback: string): string {
  if (error instanceof RpcClientError) return `[${error.code}] ${error.message}`
  return error instanceof Error && error.message.length > 0 ? error.message : fallback
}

function isOptionalRuleServiceOffline(error: unknown): boolean {
  return (
    isServiceUnavailableError(error) ||
    (error instanceof RpcClientError && error.status === HTTP_STATUS_NOT_FOUND)
  )
}

function useChannelRulesQuery(entryId: string, rpcClient: ControlPlaneRpcClient | undefined) {
  return useQuery({
    queryKey: STUDIO_QUERY_KEYS.filterChannelRules(entryId),
    enabled: Boolean(rpcClient),
    queryFn: ({ signal }) =>
      requireRpcClient(rpcClient).call('filters/listChannelRules', { pluginId: entryId }, signal),
    retry: false,
  })
}

function ScopeFeedbackBanner(props: {
  readonly feedback: FeedbackBannerState | null
  readonly hasIcon?: boolean
}): JSX.Element | null {
  if (!props.feedback) return null
  const isSuccess = props.feedback.kind === 'success'
  const toneClass = isSuccess ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger

  if (!props.hasIcon) {
    return (
      <div
        role={isSuccess ? 'status' : 'alert'}
        className={`px-2.5 py-1.5 text-xs rounded border ${toneClass}`}
      >
        {props.feedback.message}
      </div>
    )
  }

  return (
    <div
      role={isSuccess ? 'status' : 'alert'}
      className={`flex items-center gap-2 px-3 py-2 text-xs rounded border ${toneClass}`}
    >
      {isSuccess ? (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      )}
      <span>{props.feedback.message}</span>
    </div>
  )
}

function renderModeIcon(mode: QuickModeCardSpec['mode']): JSX.Element {
  switch (mode) {
    case PluginScopePresetMode.ALL:
      return <Globe className="w-4 h-4" />
    case PluginScopePresetMode.GROUP_ONLY:
      return <Users className="w-4 h-4" />
    case PluginScopePresetMode.DIRECT_ONLY:
      return <SlidersHorizontal className="w-4 h-4" />
    case PluginScopePresetMode.GUILD_ALLOWLIST:
      return <ShieldCheck className="w-4 h-4" />
    case PluginScopePresetMode.GUILD_BLOCKLIST:
      return <ShieldBan className="w-4 h-4" />
  }
}

function GuildChipsEditor(props: {
  readonly guildIds: readonly string[]
  readonly isReadOnly: boolean
  readonly onChange: (nextIds: readonly string[]) => void
}): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const [duplicateHint, setDuplicateHint] = useState<string | null>(null)

  const commitTokens = (raw: string): void => {
    const parsed = parseBulkChipTokens(raw, props.guildIds)
    setDuplicateHint(
      parsed.duplicates.length > 0 ? `已忽略 ${parsed.duplicates.length} 个重复群号` : null,
    )
    if (parsed.added.length > 0) props.onChange(parsed.nextValues)
    setDraftText('')
  }

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData('text')
    if (!pasted) return
    event.preventDefault()
    commitTokens(pasted)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || draftText.trim().length === 0) return
    event.preventDefault()
    commitTokens(draftText)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 p-2 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]">
        {props.guildIds.map((guildId) => (
          <span
            key={guildId}
            data-chip-value={guildId}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]"
          >
            {guildId}
            {!props.isReadOnly && (
              <button
                type="button"
                aria-label={`移除群号 ${guildId}`}
                onClick={() => props.onChange(props.guildIds.filter((item) => item !== guildId))}
                className="hover:text-[var(--studio-danger)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </span>
        ))}
        {!props.isReadOnly && (
          <input
            type="text"
            aria-label="批量输入群号"
            value={draftText}
            onChange={(event) => setDraftText(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            onBlur={() => {
              if (draftText.trim().length > 0) commitTokens(draftText)
            }}
            placeholder="输入或粘贴群号（支持逗号/空格/换行批量粘贴）…"
            className="flex-1 min-w-[200px] bg-transparent text-xs outline-none px-1 py-0.5 studio-mono"
          />
        )}
      </div>
      {duplicateHint && (
        <div role="status" className="text-[11px] text-[var(--studio-info)]">
          {duplicateHint}
        </div>
      )}
    </div>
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
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs studio-mono rounded border cursor-pointer ${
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

interface SaveChannelRulePayload {
  readonly scopeType: 'guild' | 'channel'
  readonly scopeId: string
  readonly isEnabled: boolean
}

function useChannelRuleMutations(
  entryId: string,
  rpcClient: ControlPlaneRpcClient | undefined,
  onFeedback: (feedback: FeedbackBannerState | null) => void,
  onRuleSaved: () => void,
) {
  const queryClient = useQueryClient()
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
      onRuleSaved()
      onFeedback({
        kind: 'success',
        message: `已保存特例：${result.rule.scopeType}:${result.rule.scopeId}（${result.rule.enabled ? '单独启用' : '单独停用'}）`,
      })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onFeedback({
        kind: 'error',
        message: formatPanelRpcError(error, '保存单群特例失败'),
      })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (rule: ControlPlaneChannelRule) =>
      requireRpcClient(rpcClient).call('filters/deleteChannelRule', {
        scopeType: rule.scopeType,
        scopeId: rule.scopeId,
        pluginId: entryId,
      }),
    onSuccess: () => {
      onFeedback({ kind: 'success', message: '已移除单群/单频道特例。' })
      void queryClient.invalidateQueries({ queryKey: rulesQueryKey })
    },
    onError: (error) => {
      onFeedback({
        kind: 'error',
        message: formatPanelRpcError(error, '删除单群特例失败'),
      })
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
      <select
        aria-label="特例作用域类型"
        value={props.scopeType}
        onChange={(event) => props.onChangeScopeType(event.target.value as 'guild' | 'channel')}
        className="px-2 py-1.5 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
      >
        <option value="guild">群组 (guild)</option>
        <option value="channel">频道 (channel)</option>
      </select>
      <input
        type="text"
        aria-label="特例作用域 ID"
        value={props.scopeId}
        onChange={(event) => props.onChangeScopeId(event.target.value)}
        placeholder={resolveScopeIdPlaceholder(props.scopeType)}
        className="flex-1 min-w-[200px] px-2.5 py-1.5 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
      />
      <select
        aria-label="特例启停策略"
        value={props.isRuleEnabled ? 'enable' : 'disable'}
        onChange={(event) => props.onChangeRuleEnabled(event.target.value === 'enable')}
        className="px-2 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
      >
        <option value="enable">在此群单独启用</option>
        <option value="disable">在此群单独停用</option>
      </select>
      <button
        type="button"
        disabled={props.isSaving}
        onClick={props.onSubmit}
        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
      >
        <Plus className="w-3.5 h-3.5" />
        添加特例
      </button>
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
        当前插件暂无单群/单频道特例覆写。
      </div>
    )
  }

  return (
    <div className="divide-y divide-[var(--studio-hairline)] border border-[var(--studio-hairline)] rounded">
      {props.rules.map((rule) => (
        <div
          key={rule.id}
          className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="studio-mono truncate">
              {rule.scopeType}:{rule.scopeId}
            </span>
            <span
              className={`px-1.5 py-0.5 text-[10px] rounded border ${
                rule.enabled ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
              }`}
            >
              {rule.enabled ? '单独启用' : '单独停用'}
            </span>
          </div>
          {!props.isReadOnly && (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={props.isSaving}
                onClick={() => props.onToggleRule(rule)}
                className="px-2 py-0.5 text-[11px] rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
              >
                改为{rule.enabled ? '停用' : '启用'}
              </button>
              <button
                type="button"
                aria-label={`删除特例 ${rule.scopeId}`}
                disabled={props.isDeleting}
                onClick={() => props.onDeleteRule(rule)}
                className="p-1 rounded text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function ScopeChannelOverridesSection(props: {
  readonly entryId: string
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [scopeType, setScopeType] = useState<'guild' | 'channel'>('guild')
  const [scopeId, setScopeId] = useState('')
  const [isRuleEnabled, setIsRuleEnabled] = useState(true)
  const [overrideFeedback, setOverrideFeedback] = useState<FeedbackBannerState | null>(null)

  const rulesQuery = useChannelRulesQuery(props.entryId, props.rpcClient)
  const { saveMutation, deleteMutation } = useChannelRuleMutations(
    props.entryId,
    props.rpcClient,
    setOverrideFeedback,
    () => setScopeId(''),
  )

  const handleAddRule = (): void => {
    const trimmed = scopeId.trim()
    const errorMessage = validateScopeIdInput(scopeType, trimmed)
    if (errorMessage !== null) {
      setOverrideFeedback({ kind: 'error', message: errorMessage })
      return
    }
    setOverrideFeedback(null)
    saveMutation.mutate({ scopeType, scopeId: trimmed, isEnabled: isRuleEnabled })
  }

  const handleToggleRule = (rule: ControlPlaneChannelRule): void => {
    saveMutation.mutate({
      scopeType: rule.scopeType === 'channel' ? 'channel' : 'guild',
      scopeId: rule.scopeId,
      isEnabled: !rule.enabled,
    })
  }

  const renderSectionBody = (): JSX.Element => {
    if (!props.rpcClient) {
      return <div className="text-xs text-[var(--studio-ink-muted)]">未连接 RPC 服务。</div>
    }
    if (rulesQuery.error) {
      return (
        <div className={`p-2.5 text-xs rounded border ${STUDIO_TONE_CLASSES.warn}`}>
          {isOptionalRuleServiceOffline(rulesQuery.error)
            ? '过滤器数据库服务 (ctx.filters / db) 当前离线，暂无法管理单群特例。'
            : formatPanelRpcError(rulesQuery.error, '加载单群特例失败')}
        </div>
      )
    }
    return (
      <>
        {!props.isReadOnly && (
          <ChannelOverrideForm
            scopeType={scopeType}
            scopeId={scopeId}
            isRuleEnabled={isRuleEnabled}
            isSaving={saveMutation.isPending}
            onChangeScopeType={setScopeType}
            onChangeScopeId={setScopeId}
            onChangeRuleEnabled={setIsRuleEnabled}
            onSubmit={handleAddRule}
          />
        )}
        <ScopeFeedbackBanner feedback={overrideFeedback} />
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
    )
  }

  return (
    <section
      data-testid="plugin-channel-overrides"
      className="p-4 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-3"
    >
      <div className="space-y-0.5">
        <h3 className="text-xs font-semibold">单群 / 单频道特例覆写</h3>
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          仅作用于当前插件条目 <span className="studio-mono">{props.entryId}</span>
          ，优先级高于静态生效范围。
        </p>
      </div>
      {renderSectionBody()}
    </section>
  )
}

function InlineDryRunBar(props: {
  readonly pluginId: string
  readonly currentAst: FilterAst | null
  readonly rpcClient?: ControlPlaneRpcClient
}): JSX.Element {
  const [platform, setPlatform] = useState(DEFAULT_DRY_RUN_PLATFORM)
  const [guildId, setGuildId] = useState(DEFAULT_DRY_RUN_GUILD_ID)
  const [isDirect, setIsDirect] = useState(false)
  const [verdict, setVerdict] = useState<ControlPlanePluginDryRunResult | null>(null)
  const [dryRunError, setDryRunError] = useState<string | null>(null)

  const dryRunMutation = useMutation({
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
      setDryRunError(null)
      setVerdict(result)
    },
    onError: (error) => {
      setVerdict(null)
      setDryRunError(formatPanelRpcError(error, '模拟测试失败'))
    },
  })

  return (
    <div className="pt-3 studio-hairline-t space-y-2">
      <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">
        模拟测试 (Dry-Run)
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input
          type="text"
          aria-label="模拟平台"
          value={platform}
          onChange={(event) => setPlatform(event.target.value)}
          placeholder="platform，如 onebot"
          className="w-32 px-2 py-1 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
        />
        <input
          type="text"
          aria-label="模拟群号"
          disabled={isDirect}
          value={guildId}
          onChange={(event) => setGuildId(event.target.value)}
          placeholder="guildId，如 10086"
          className="w-36 px-2 py-1 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] disabled:opacity-50"
        />
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={isDirect}
            onChange={(event) => setIsDirect(event.target.checked)}
          />
          <span>模拟私聊</span>
        </label>
        <button
          type="button"
          disabled={!props.rpcClient || dryRunMutation.isPending}
          onClick={() => dryRunMutation.mutate()}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          <Play className="w-3 h-3" />
          运行模拟
        </button>
      </div>
      {dryRunError && (
        <div role="alert" className="text-xs text-[var(--studio-danger)]">
          {dryRunError}
        </div>
      )}
      {verdict && (
        <div
          data-testid="plugin-scope-dry-run-verdict"
          className={`px-3 py-2 text-xs rounded border flex flex-wrap items-center gap-2 ${
            verdict.matched ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
          }`}
        >
          {verdict.matched ? (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <XCircle className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="font-semibold">
            {verdict.matched ? '命中生效 (ALLOW)' : '已拦截跳过 (SKIP)'}
          </span>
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
              {renderModeIcon(card.mode)}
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
          <span>自定义高级条件树</span>
        </div>
        <div className="text-[11px] opacity-80">任意布尔组合与字段匹配</div>
      </button>
    </div>
  )
}

function AdvancedAstSection(props: {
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
      className="rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] overflow-hidden"
    >
      <button
        type="button"
        onClick={props.onToggleOpen}
        className="w-full px-4 py-3 flex items-center justify-between gap-2 text-xs font-semibold hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          {props.isAdvancedOpen ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
          高级 AST 条件树 &amp; 实时命中模拟
        </span>
        {props.mode === PluginScopePresetMode.CUSTOM && (
          <span
            className={`px-1.5 py-0.5 text-[10px] rounded border ${STUDIO_TONE_CLASSES.accent}`}
          >
            当前为自定义模式
          </span>
        )}
      </button>
      {props.isAdvancedOpen && (
        <div className="px-4 pb-4 pt-2 studio-hairline-t space-y-4">
          <RuleBuilder
            tree={props.editorTree}
            isReadOnly={props.isReadOnly}
            onChange={props.onChangeEditorTree}
          />
          <InlineDryRunBar
            pluginId={props.pluginId}
            currentAst={props.currentAst}
            rpcClient={props.rpcClient}
          />
        </div>
      )}
    </section>
  )
}

/**
 * Progressive 3-layer per-plugin scope & filter configuration panel:
 * 1. Quick visual preset cards + bulk-paste guild chips
 * 2. Scoped single-guild/channel dynamic rule overrides (`channel_rules`)
 * 3. Collapsible advanced AST `<RuleBuilder />` + inline Dry-Run simulator
 *
 * @param props - Target plugin entry, config revision, optional RPC client, and callbacks.
 * @returns Layered scope editor panel.
 */
export function PluginScopeFilterPanel(props: PluginScopeFilterPanelProps): JSX.Element {
  const { entry, expectedRev, rpcClient, isReadOnly = false, onFilterSaved } = props
  const queryClient = useQueryClient()
  const initialAst = useMemo(() => coerceEntryFilterAst(entry.filter), [entry.filter])
  const initialPreset = useMemo(() => decompileFilterToPreset(initialAst), [initialAst])

  const [mode, setMode] = useState<PluginScopePresetMode>(initialPreset.mode)
  const [guildIds, setGuildIds] = useState<readonly string[]>(initialPreset.guildIds)
  const [platforms, setPlatforms] = useState<readonly string[]>(initialPreset.platforms)
  const [isGroupOnlyBlock, setIsGroupOnlyBlock] = useState<boolean>(initialPreset.isGroupOnly)
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateEditorTree(initialPreset.customAst ?? initialAst),
  )
  const [isAdvancedOpen, setIsAdvancedOpen] = useState<boolean>(
    initialPreset.mode === PluginScopePresetMode.CUSTOM,
  )
  const [feedback, setFeedback] = useState<FeedbackBannerState | null>(null)

  const currentAst = useMemo(() => {
    if (mode === PluginScopePresetMode.CUSTOM) {
      const serialized = serializeEditorTreeToAst(editorTree)
      return serialized.isValid ? serialized.ast : null
    }
    return compilePresetToFilter({
      mode,
      guildIds,
      platforms,
      isGroupOnly: isGroupOnlyBlock,
    })
  }, [editorTree, guildIds, isGroupOnlyBlock, mode, platforms])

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
      setFeedback({ kind: 'success', message: `已保存插件「${entry.id}」的生效范围。` })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginDetail(entry.id) })
      onFilterSaved?.()
    },
    onError: (error) => {
      setFeedback({
        kind: 'error',
        message: formatPanelRpcError(error, '保存生效范围失败'),
      })
    },
  })

  const handleSelectQuickMode = (nextMode: QuickModeCardSpec['mode']): void => {
    setMode(nextMode)
    setFeedback(null)
    const nextAst = compilePresetToFilter({
      mode: nextMode,
      guildIds,
      platforms,
      isGroupOnly: isGroupOnlyBlock,
    })
    setEditorTree(hydrateEditorTree(nextAst))
  }

  const handleSaveScope = (): void => {
    if (isGuildListMode(mode) && guildIds.length === 0 && platforms.length === 0) {
      setFeedback({
        kind: 'error',
        message: '请至少填写一个群号或勾选一个限定平台后再保存。',
      })
      return
    }
    if (mode === PluginScopePresetMode.CUSTOM && currentAst === null) {
      setFeedback({
        kind: 'error',
        message: '高级条件树包含未填完的草稿行，请补全后再保存。',
      })
      return
    }
    setFeedback(null)
    saveScopeMutation.mutate(currentAst)
  }

  const shouldShowListEditor = isGuildListMode(mode)

  return (
    <div className="space-y-4">
      <section className="p-4 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold">快捷生效范围</h3>
            <p className="text-[11px] text-[var(--studio-ink-muted)]">
              当前摘要：{summarizePluginScope(currentAst, ruleCount)}
            </p>
          </div>
          {!isReadOnly && (
            <button
              type="button"
              data-testid="plugin-scope-save-btn"
              disabled={!rpcClient || saveScopeMutation.isPending}
              onClick={handleSaveScope}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              保存生效范围
            </button>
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

        {shouldShowListEditor && (
          <div className="space-y-3 pt-2 studio-hairline-t">
            <GuildChipsEditor guildIds={guildIds} isReadOnly={isReadOnly} onChange={setGuildIds} />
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
                  checked={isGroupOnlyBlock}
                  onChange={(event) => setIsGroupOnlyBlock(event.target.checked)}
                />
                <span>同时限制为仅群聊生效（排除私聊）</span>
              </label>
            )}
          </div>
        )}

        <ScopeFeedbackBanner feedback={feedback} hasIcon />
      </section>

      <ScopeChannelOverridesSection
        entryId={entry.id}
        rpcClient={rpcClient}
        isReadOnly={isReadOnly}
      />

      <AdvancedAstSection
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
