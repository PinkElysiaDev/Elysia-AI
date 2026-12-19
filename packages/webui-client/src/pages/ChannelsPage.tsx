import type {
  ControlPlaneBotDetail,
  ControlPlaneChannelRoutingMode,
  ControlPlaneChannelSummary,
  ControlPlaneRoutingDiagnostic,
  ControlPlaneRoutingReasonCode,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Bot, Network, Radio, RefreshCw, Save } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const CHANNELS_FETCH_LIMIT = 100
const DIAGNOSTICS_FETCH_LIMIT = 50
const PRIMARY_BOT_ROUTING_MODE: ControlPlaneChannelRoutingMode = 'primary-bot'
const ONLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['online', 'ready', 'connected'])
const OFFLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['offline', 'error', 'disconnected'])

const ROUTING_MODE_OPTIONS: readonly {
  readonly value: ControlPlaneChannelRoutingMode
  readonly label: string
}[] = [
  { value: 'inherit', label: 'inherit · 继承默认' },
  { value: 'shared', label: 'shared · 共享响应' },
  { value: 'mention-only', label: 'mention-only · 仅 @ 触发' },
  { value: 'primary-bot', label: 'primary-bot · 主 Bot 接管' },
  { value: 'exclusive-auto', label: 'exclusive-auto · 独占自动抢占' },
  { value: 'disabled', label: 'disabled · 静默禁用' },
]

const ROUTING_REASON_LABELS: Readonly<Record<ControlPlaneRoutingReasonCode, string>> = {
  DIRECT_MESSAGE: '私聊直通放行',
  SHARED_ALLOW: '共享模式放行',
  MENTION_ALLOW: '命中 @ 提及放行',
  PRIMARY_BOT_ALLOW: '命中主 Bot 放行',
  EXCLUSIVE_CLAIMED: '独占模式抢占成功',
  ROUTING_SKIPPED_NOT_MENTIONED: '未 @ 提及跳过',
  ROUTING_SKIPPED_NOT_PRIMARY: '非指定主 Bot 跳过',
  ROUTING_UNCLAIMED_SILENT: '未抢占独占静默跳过',
  ROUTING_CHANNEL_DISABLED: '频道路由已禁用跳过',
}

const ALL_ROUTING_REASON_CODES: readonly ControlPlaneRoutingReasonCode[] = [
  'ROUTING_SKIPPED_NOT_MENTIONED',
  'ROUTING_SKIPPED_NOT_PRIMARY',
  'ROUTING_UNCLAIMED_SILENT',
  'ROUTING_CHANNEL_DISABLED',
  'DIRECT_MESSAGE',
  'SHARED_ALLOW',
  'MENTION_ALLOW',
  'PRIMARY_BOT_ALLOW',
  'EXCLUSIVE_CLAIMED',
]

const SKIP_REASON_CODES: ReadonlySet<ControlPlaneRoutingReasonCode> = new Set([
  'ROUTING_SKIPPED_NOT_MENTIONED',
  'ROUTING_SKIPPED_NOT_PRIMARY',
  'ROUTING_UNCLAIMED_SILENT',
  'ROUTING_CHANNEL_DISABLED',
])

/** Props accepted by {@link ChannelsPage}. */
export interface ChannelsPageProps {
  /** Strongly typed RPC client targeting `channels/*` control plane endpoints. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts routing-mode mutations when the authenticated principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Optional inspector callback overriding the global Inspector drawer. */
  readonly onInspect?: (title: string, payload: unknown) => void
}

interface PendingRoutingChange {
  readonly platform: string
  readonly channelId: string
  readonly routingMode: ControlPlaneChannelRoutingMode
  readonly primaryBotId: string | null
}

function getBotStatusBadgeClass(status: string): string {
  const normalized = status.toLowerCase()
  if (ONLINE_BOT_STATUSES.has(normalized)) {
    return 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
  }
  if (OFFLINE_BOT_STATUSES.has(normalized)) {
    return 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
  }
  return 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
}

function ServiceUnavailableAlert(props: { readonly message: string }): JSX.Element {
  return (
    <div
      role="alert"
      className="px-3 py-2 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] flex items-center gap-2"
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span>{props.message}</span>
    </div>
  )
}

function buildConfirmRoutingDescription(pending: PendingRoutingChange | null): string {
  if (pending === null) return ''
  const primarySuffix = pending.primaryBotId ? `（主 Bot：${pending.primaryBotId}）` : ''
  return `确定要将频道 ${pending.platform}/${pending.channelId} 的路由模式修改为「${pending.routingMode}」${primarySuffix}吗？该变更将立即影响线上消息分发。`
}

function BotInstanceCard(props: { readonly bot: ControlPlaneBotDetail }): JSX.Element {
  const { bot } = props
  return (
    <div
      data-testid={`bot-card-${bot.platform}-${bot.botId}`}
      className="px-3.5 py-2.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-xs space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-medium truncate">
          {bot.selfName ?? bot.botId}
          <span className="ml-1.5 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
            {bot.platform}:{bot.botId}
          </span>
        </div>
        <span
          className={`px-1.5 py-0.5 rounded border studio-mono text-[10px] uppercase shrink-0 ${getBotStatusBadgeClass(bot.status)}`}
        >
          {bot.status}
        </span>
      </div>
      {bot.features.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {bot.features.map((feature) => (
            <span
              key={feature}
              className="px-1.5 py-0.5 rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] studio-mono text-[10px]"
            >
              {feature}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function OnlineBotsBody(props: {
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly isPending: boolean
  readonly error: unknown
}): JSX.Element {
  if (isServiceUnavailableError(props.error)) {
    return (
      <ServiceUnavailableAlert message="协议服务 (`ctx.protocol`) 当前离线 (503)，暂无法列举已注册 Bot 实例。" />
    )
  }
  if (props.bots.length === 0) {
    return (
      <div className="px-4 py-5 text-center text-xs text-[var(--studio-ink-muted)] border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]">
        {props.isPending ? '加载在线 Bot 列表中…' : '当前无已注册平台 Bot 实例。'}
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
      {props.bots.map((bot) => (
        <BotInstanceCard key={`${bot.platform}:${bot.botId}`} bot={bot} />
      ))}
    </div>
  )
}

function OnlineBotsSection(props: { readonly rpcClient: ControlPlaneRpcClient }): JSX.Element {
  const liveBots = useStudioStore((state) => state.liveBots)
  const botsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.channelsBots,
    queryFn: ({ signal }) => props.rpcClient.call('channels/listBots', {}, signal),
    retry: false,
  })
  const bots: readonly ControlPlaneBotDetail[] = (botsQuery.data?.items ?? []).map((bot) => {
    const live = liveBots[`${bot.platform}:${bot.botId}`]
    return live ? { ...bot, status: live.status, selfName: live.selfName ?? bot.selfName } : bot
  })

  return (
    <section className="px-6 py-4 space-y-3" data-testid="channels-bots-section">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
          <Bot className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
          在线平台 Bot 实例 ({bots.length})
        </h2>
        <button
          type="button"
          onClick={() => void botsQuery.refetch()}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新 Bot
        </button>
      </div>
      <OnlineBotsBody bots={bots} isPending={botsQuery.isPending} error={botsQuery.error} />
    </section>
  )
}

function ChannelRoutingRow(props: {
  readonly channel: ControlPlaneChannelSummary
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onSave: (
    routingMode: ControlPlaneChannelRoutingMode,
    primaryBotId: string | null,
  ) => void
}): JSX.Element {
  const { channel } = props
  const [routingMode, setRoutingMode] = useState(channel.routingMode)
  const [primaryBotId, setPrimaryBotId] = useState(channel.primaryBotId ?? '')

  useEffect(() => {
    setRoutingMode(channel.routingMode)
    setPrimaryBotId(channel.primaryBotId ?? '')
  }, [channel.routingMode, channel.primaryBotId])

  const trimmedPrimaryBotId = primaryBotId.trim() || null
  const hasChanges =
    routingMode !== channel.routingMode || trimmedPrimaryBotId !== channel.primaryBotId

  return (
    <div
      data-testid={`channel-row-${channel.platform}-${channel.channelId}`}
      className="px-4 py-2.5 grid grid-cols-1 lg:grid-cols-[1fr_220px_180px_auto] gap-2.5 items-center text-xs"
    >
      <div className="min-w-0">
        <div className="font-medium truncate">
          {channel.name || channel.channelId}
          <span className="ml-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
            {channel.platform}/{channel.channelId}
          </span>
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)] studio-mono truncate">
          type: {channel.type}
          {channel.guildId ? ` · guild: ${channel.guildId}` : ''}
        </div>
      </div>
      <select
        aria-label={`频道 ${channel.channelId} 路由模式`}
        disabled={props.isReadOnly}
        value={routingMode}
        onChange={(event) => setRoutingMode(event.target.value as ControlPlaneChannelRoutingMode)}
        className="px-2 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      >
        {ROUTING_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <input
        type="text"
        aria-label={`频道 ${channel.channelId} 主 Bot ID`}
        disabled={props.isReadOnly}
        placeholder={
          routingMode === PRIMARY_BOT_ROUTING_MODE ? '必填：主 Bot ID' : '主 Bot ID（可选）'
        }
        value={primaryBotId}
        onChange={(event) => setPrimaryBotId(event.target.value)}
        className="px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
      {!props.isReadOnly && (
        <button
          type="button"
          disabled={!hasChanges || props.isSaving}
          onClick={() => props.onSave(routingMode, trimmedPrimaryBotId)}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-[var(--studio-accent)] text-white disabled:opacity-40 cursor-pointer shrink-0"
        >
          <Save className="w-3 h-3" />
          {props.isSaving ? '保存中…' : '应用路由'}
        </button>
      )}
    </div>
  )
}

function ChannelsFilterHeader(props: {
  readonly platformFilter: string
  readonly modeFilter: ControlPlaneChannelRoutingMode | ''
  readonly onPlatformChange: (value: string) => void
  readonly onModeChange: (value: ControlPlaneChannelRoutingMode | '') => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
        <Network className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
        频道 6 态路由管理 (`channels.routing_mode`)
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input
          type="text"
          aria-label="按平台筛选频道"
          placeholder="过滤 platform…"
          value={props.platformFilter}
          onChange={(event) => props.onPlatformChange(event.target.value)}
          className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        />
        <select
          aria-label="按路由模式筛选频道"
          value={props.modeFilter}
          onChange={(event) =>
            props.onModeChange(event.target.value as ControlPlaneChannelRoutingMode | '')
          }
          className="px-2 py-1 border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        >
          <option value="">全部路由模式</option>
          {ROUTING_MODE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.value}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 px-2 py-1 border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新
        </button>
      </div>
    </div>
  )
}

function useChannelsRoutingData(
  rpcClient: ControlPlaneRpcClient,
  platformFilter: string,
  modeFilter: ControlPlaneChannelRoutingMode | '',
) {
  const queryClient = useQueryClient()
  const [feedback, setFeedback] = useState<{
    readonly tone: 'ok' | 'error'
    readonly text: string
  } | null>(null)
  const trimmedPlatform = platformFilter.trim()

  const channelsQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.channelsList, trimmedPlatform, modeFilter],
    queryFn: ({ signal }) =>
      rpcClient.call(
        'channels/listChannels',
        {
          limit: CHANNELS_FETCH_LIMIT,
          ...(trimmedPlatform.length > 0 ? { platform: trimmedPlatform } : {}),
          ...(modeFilter !== '' ? { routingMode: modeFilter } : {}),
        },
        signal,
      ),
    retry: false,
  })
  const updateRoutingMutation = useMutation({
    mutationFn: (payload: {
      readonly platform: string
      readonly channelId: string
      readonly routingMode: ControlPlaneChannelRoutingMode
      readonly primaryBotId: string | null
    }) => rpcClient.call('channels/updateRouting', payload),
    onSuccess: (updated) => {
      setFeedback({
        tone: 'ok',
        text: `已更新 ${updated.platform}/${updated.channelId} 路由模式为 ${updated.routingMode}。`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsList })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsRoutingDiagnostics })
    },
    onError: (error) => {
      setFeedback({
        tone: 'error',
        text: error instanceof Error ? error.message : '更新频道路由模式失败',
      })
    },
  })
  return { channelsQuery, updateRoutingMutation, feedback }
}

function ChannelsRoutingList(props: {
  readonly channels: readonly ControlPlaneChannelSummary[]
  readonly isPending: boolean
  readonly error: unknown
  readonly isReadOnly: boolean
  readonly savingChannelKey: string | null
  readonly onRequestSave: (change: PendingRoutingChange) => void
}): JSX.Element {
  if (isServiceUnavailableError(props.error)) {
    return (
      <ServiceUnavailableAlert message="数据库服务 (`ctx.db`) 当前离线 (503)，无法查询频道表，实时路由诊断仍可独立查看。" />
    )
  }
  return (
    <div className="border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)] divide-y divide-[var(--studio-hairline)]">
      {props.channels.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
          {props.isPending ? '加载频道列表中…' : '暂无已物化的频道路由记录。'}
        </div>
      ) : (
        props.channels.map((channel) => {
          const rowKey = `${channel.platform}:${channel.channelId}`
          return (
            <ChannelRoutingRow
              key={rowKey}
              channel={channel}
              isReadOnly={props.isReadOnly}
              isSaving={props.savingChannelKey === rowKey}
              onSave={(routingMode, primaryBotId) =>
                props.onRequestSave({
                  platform: channel.platform,
                  channelId: channel.channelId,
                  routingMode,
                  primaryBotId,
                })
              }
            />
          )
        })
      )}
    </div>
  )
}

function ChannelsRoutingSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [platformFilter, setPlatformFilter] = useState('')
  const [modeFilter, setModeFilter] = useState<ControlPlaneChannelRoutingMode | ''>('')
  const [pendingRoutingChange, setPendingRoutingChange] = useState<PendingRoutingChange | null>(
    null,
  )
  const { channelsQuery, updateRoutingMutation, feedback } = useChannelsRoutingData(
    props.rpcClient,
    platformFilter,
    modeFilter,
  )
  const channels = channelsQuery.data?.items ?? []
  const savingChannelKey =
    updateRoutingMutation.isPending && updateRoutingMutation.variables
      ? `${updateRoutingMutation.variables.platform}:${updateRoutingMutation.variables.channelId}`
      : null

  return (
    <section className="px-6 py-4 space-y-3" data-testid="channels-routing-section">
      <ChannelsFilterHeader
        platformFilter={platformFilter}
        modeFilter={modeFilter}
        onPlatformChange={setPlatformFilter}
        onModeChange={setModeFilter}
        onRefresh={() => void channelsQuery.refetch()}
      />
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`px-3 py-2 text-xs rounded border ${
            feedback.tone === 'error'
              ? 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
              : 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
          }`}
        >
          {feedback.text}
        </div>
      )}
      <ChannelsRoutingList
        channels={channels}
        isPending={channelsQuery.isPending}
        error={channelsQuery.error}
        isReadOnly={props.isReadOnly}
        savingChannelKey={savingChannelKey}
        onRequestSave={setPendingRoutingChange}
      />
      <ConfirmDialog
        isOpen={pendingRoutingChange !== null}
        title="确认更新频道路由模式"
        description={buildConfirmRoutingDescription(pendingRoutingChange)}
        confirmLabel="确认应用"
        tone="primary"
        isPending={updateRoutingMutation.isPending}
        onCancel={() => setPendingRoutingChange(null)}
        onConfirm={() => {
          if (pendingRoutingChange === null) return
          const payload = pendingRoutingChange
          setPendingRoutingChange(null)
          updateRoutingMutation.mutate(payload)
        }}
      />
    </section>
  )
}

function buildDiagnosticInspectorRecord(entry: ControlPlaneRoutingDiagnostic) {
  return {
    title: `路由诊断 · ${entry.reasonCode}`,
    subtitle: `${entry.platform}/${entry.channelId} · bot:${entry.botId}`,
    fields: {
      reasonCode: entry.reasonCode,
      reasonLabel: ROUTING_REASON_LABELS[entry.reasonCode],
      effectiveMode: entry.effectiveMode,
      primaryBotId: entry.primaryBotId,
      traceId: entry.traceId,
      messageId: entry.messageId,
      guildId: entry.guildId,
      timestamp: new Date(entry.timestamp).toISOString(),
    },
  }
}

function DiagnosticsFilterHeader(props: {
  readonly itemCount: number
  readonly reasonCodeFilter: ControlPlaneRoutingReasonCode | ''
  readonly channelIdFilter: string
  readonly onReasonCodeChange: (value: ControlPlaneRoutingReasonCode | '') => void
  readonly onChannelIdChange: (value: string) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
        <Radio className="w-3.5 h-3.5 text-[var(--studio-warn)]" />
        实时路由跳过 `reasonCode` 诊断流水 ({props.itemCount})
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          aria-label="按原因码筛选路由诊断"
          value={props.reasonCodeFilter}
          onChange={(event) =>
            props.onReasonCodeChange(event.target.value as ControlPlaneRoutingReasonCode | '')
          }
          className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        >
          <option value="">全部 reasonCode</option>
          {ALL_ROUTING_REASON_CODES.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
        <input
          type="text"
          aria-label="按频道 ID 筛选路由诊断"
          placeholder="过滤 channelId…"
          value={props.channelIdFilter}
          onChange={(event) => props.onChannelIdChange(event.target.value)}
          className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        />
        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 px-2 py-1 border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新诊断
        </button>
      </div>
    </div>
  )
}

function RoutingDiagnosticRow(props: {
  readonly entry: ControlPlaneRoutingDiagnostic
  readonly onInspect: () => void
}): JSX.Element {
  const { entry } = props
  const isSkipped = SKIP_REASON_CODES.has(entry.reasonCode)
  return (
    <button
      type="button"
      data-testid={`routing-diagnostic-${entry.traceId}`}
      onClick={props.onInspect}
      className="w-full px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left text-xs hover:bg-[var(--studio-surface-hover)] cursor-pointer"
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span
          className={`px-2 py-0.5 rounded border studio-mono text-[11px] font-semibold ${
            isSkipped
              ? 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
              : 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
          }`}
        >
          {entry.reasonCode}
        </span>
        <span className="text-[var(--studio-ink-secondary)]">
          {ROUTING_REASON_LABELS[entry.reasonCode]}
        </span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
          {entry.platform}/{entry.channelId} · bot:{entry.botId}
        </span>
      </div>
      <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-ink-muted)] shrink-0">
        <span>mode:{entry.effectiveMode}</span>
        {entry.primaryBotId && <span>primary:{entry.primaryBotId}</span>}
        <span>{new Date(entry.timestamp).toLocaleTimeString()}</span>
      </div>
    </button>
  )
}

function RoutingDiagnosticsSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly onInspect?: (title: string, payload: unknown) => void
}): JSX.Element {
  const openInspector = useStudioStore((state) => state.openInspector)
  const [reasonCodeFilter, setReasonCodeFilter] = useState<ControlPlaneRoutingReasonCode | ''>('')
  const [channelIdFilter, setChannelIdFilter] = useState('')
  const trimmedChannelId = channelIdFilter.trim()

  const diagnosticsQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.channelsRoutingDiagnostics, reasonCodeFilter, trimmedChannelId],
    queryFn: ({ signal }) =>
      props.rpcClient.call(
        'channels/getRoutingDiagnostics',
        {
          limit: DIAGNOSTICS_FETCH_LIMIT,
          ...(reasonCodeFilter !== '' ? { reasonCode: reasonCodeFilter } : {}),
          ...(trimmedChannelId.length > 0 ? { channelId: trimmedChannelId } : {}),
        },
        signal,
      ),
    retry: false,
  })
  const items = diagnosticsQuery.data?.items ?? []

  return (
    <section className="px-6 py-4 space-y-3" data-testid="channels-diagnostics-section">
      <DiagnosticsFilterHeader
        itemCount={items.length}
        reasonCodeFilter={reasonCodeFilter}
        channelIdFilter={channelIdFilter}
        onReasonCodeChange={setReasonCodeFilter}
        onChannelIdChange={setChannelIdFilter}
        onRefresh={() => void diagnosticsQuery.refetch()}
      />
      {isServiceUnavailableError(diagnosticsQuery.error) ? (
        <ServiceUnavailableAlert message="运行时路由诊断环 (`ctx.runtime`) 当前未就绪 (503)。" />
      ) : (
        <div className="border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)] divide-y divide-[var(--studio-hairline)]">
          {items.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
              {diagnosticsQuery.isPending ? '加载路由诊断流水中…' : '暂无路由跳过或放行诊断记录。'}
            </div>
          ) : (
            items.map((entry, index) => (
              <RoutingDiagnosticRow
                key={`${entry.traceId}-${entry.messageId}-${String(index)}`}
                entry={entry}
                onInspect={() => {
                  const record = buildDiagnosticInspectorRecord(entry)
                  if (props.onInspect) {
                    props.onInspect(record.title, record.fields)
                  } else {
                    openInspector(record)
                  }
                }}
              />
            ))
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Multi-Bot Channels & Routing Diagnostics page displaying online platform bots,
 * 6-state per-channel routing controls, and real-time `reasonCode` skip diagnostics.
 *
 * @param props - Typed RPC client and RBAC read-only observer flag.
 * @returns Borderless Studio channels and routing diagnostics workspace.
 */
export function ChannelsPage(props: ChannelsPageProps): JSX.Element {
  const isReadOnly = props.isReadOnly ?? false
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {isReadOnly && (
        <div className="px-6 py-2 text-xs bg-[var(--studio-info-soft)] text-[var(--studio-info)]">
          当前为只读观察者模式 (`observer`)，仅允许查看在线 Bot 与路由诊断流水。
        </div>
      )}
      <OnlineBotsSection rpcClient={props.rpcClient} />
      <ChannelsRoutingSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
      <RoutingDiagnosticsSection rpcClient={props.rpcClient} onInspect={props.onInspect} />
    </div>
  )
}
