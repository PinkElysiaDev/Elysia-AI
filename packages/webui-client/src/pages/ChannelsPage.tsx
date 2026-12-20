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
import {
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  useStudioToast,
} from '../components/ui/index.ts'
import {
  buildLabeledOptions,
  extractErrorMessage,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const CHANNELS_FETCH_LIMIT = 100
const DIAGNOSTICS_FETCH_LIMIT = 50
const ONLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['online', 'ready', 'connected'])
const OFFLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['offline', 'error', 'disconnected'])

const CHANNEL_TYPE_LABELS: Readonly<Record<string, string>> = {
  group: '群组',
  direct: '私聊',
}

const ROUTING_MODE_LABEL_BY_VALUE: Readonly<Record<ControlPlaneChannelRoutingMode, string>> = {
  inherit: '继承默认',
  shared: '共享响应',
  'mention-only': '仅 @ 触发',
  'primary-bot': '主机器人接管',
  'exclusive-auto': '独占自动抢占',
  disabled: '静默禁用',
}

const ROUTING_MODE_OPTIONS = buildLabeledOptions(ROUTING_MODE_LABEL_BY_VALUE)

const ROUTING_REASON_LABELS: Readonly<Record<ControlPlaneRoutingReasonCode, string>> = {
  DIRECT_MESSAGE: '私聊直通放行',
  SHARED_ALLOW: '共享模式放行',
  MENTION_ALLOW: '命中 @ 提及放行',
  PRIMARY_BOT_ALLOW: '命中主机器人放行',
  EXCLUSIVE_CLAIMED: '独占模式抢占成功',
  ROUTING_SKIPPED_NOT_MENTIONED: '未 @ 提及跳过',
  ROUTING_SKIPPED_NOT_PRIMARY: '非指定主机器人跳过',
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

function getBotStatusMeta(status: string): {
  readonly label: string
  readonly tone: LunarTone
  readonly badgeClass: string
} {
  const normalized = status.toLowerCase()
  if (ONLINE_BOT_STATUSES.has(normalized)) {
    return { label: '在线', tone: 'ok', badgeClass: STUDIO_TONE_CLASSES.ok }
  }
  if (OFFLINE_BOT_STATUSES.has(normalized)) {
    return { label: '离线', tone: 'danger', badgeClass: STUDIO_TONE_CLASSES.danger }
  }
  return { label: '连接中', tone: 'warn', badgeClass: STUDIO_TONE_CLASSES.warn }
}

function useOnlineBots(rpcClient: ControlPlaneRpcClient) {
  const liveBots = useStudioStore((state) => state.liveBots)
  const botsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.channelsBots,
    queryFn: ({ signal }) => rpcClient.call('channels/listBots', {}, signal),
    retry: false,
  })
  const bots: readonly ControlPlaneBotDetail[] = (botsQuery.data?.items ?? []).map((bot) => {
    const live = liveBots[`${bot.platform}:${bot.botId}`]
    return live ? { ...bot, status: live.status, selfName: live.selfName ?? bot.selfName } : bot
  })
  return { botsQuery, bots }
}

function ServiceUnavailableAlert(props: { readonly message: string }): JSX.Element {
  return (
    <div
      role="alert"
      className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.warn} flex items-center gap-2`}
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span>{props.message}</span>
    </div>
  )
}

function BotInstanceCard(props: { readonly bot: ControlPlaneBotDetail }): JSX.Element {
  const { bot } = props
  const statusMeta = getBotStatusMeta(bot.status)
  return (
    <div
      data-testid={`bot-card-${bot.platform}-${bot.botId}`}
      className="studio-crystal px-3.5 py-2.5 text-xs space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-medium truncate">
          {bot.selfName ?? bot.botId}
          <span className="ml-1.5 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
            {bot.platform}:{bot.botId}
          </span>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--studio-radius-xs)] border text-[10px] shrink-0 ${statusMeta.badgeClass}`}
        >
          <LunarDiamondDot tone={statusMeta.tone} sizePx={5} />
          {statusMeta.label}
        </span>
      </div>
      {bot.features.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {bot.features.map((feature) => (
            <span
              key={feature}
              className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] studio-mono text-[10px]"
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
    return <ServiceUnavailableAlert message="协议服务暂不可用，无法获取在线机器人列表。" />
  }
  if (props.bots.length === 0) {
    return (
      <div className="studio-crystal px-4 py-5 text-center text-xs text-[var(--studio-ink-muted)]">
        {props.isPending ? '正在加载在线机器人…' : '当前暂无已连接的平台机器人。'}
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
  const { botsQuery, bots } = useOnlineBots(props.rpcClient)

  return (
    <section className="px-6 py-5 space-y-3" data-testid="channels-bots-section">
      <div className="flex items-center justify-between gap-2">
        <h2 className="studio-title text-sm flex items-center gap-1.5">
          <Bot className="w-4 h-4 text-[var(--studio-accent)]" />
          在线机器人 ({bots.length})
        </h2>
        <StudioButton
          variant="secondary"
          size="xs"
          icon={RefreshCw}
          onClick={() => void botsQuery.refetch()}
        >
          刷新
        </StudioButton>
      </div>
      <OnlineBotsBody bots={bots} isPending={botsQuery.isPending} error={botsQuery.error} />
    </section>
  )
}

function buildPrimaryBotOptions(
  bots: readonly ControlPlaneBotDetail[],
  platform: string,
  currentPrimaryBotId: string,
): readonly { readonly value: string; readonly label: string }[] {
  const platformBots = bots.filter((bot) => bot.platform === platform)
  const sourceBots = platformBots.length > 0 ? platformBots : bots
  const options = sourceBots.map((bot) => ({
    value: bot.botId,
    label: bot.selfName ? `${bot.selfName} · ${bot.botId}` : bot.botId,
  }))
  if (
    currentPrimaryBotId.length > 0 &&
    !options.some((item) => item.value === currentPrimaryBotId)
  ) {
    options.unshift({ value: currentPrimaryBotId, label: currentPrimaryBotId })
  }
  return options
}

function ChannelRoutingRow(props: {
  readonly channel: ControlPlaneChannelSummary
  readonly bots: readonly ControlPlaneBotDetail[]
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
  const botOptions = buildPrimaryBotOptions(props.bots, channel.platform, primaryBotId)

  return (
    <div
      data-testid={`channel-row-${channel.platform}-${channel.channelId}`}
      className="px-4 py-2.5 grid grid-cols-1 lg:grid-cols-[1fr_200px_200px_auto] gap-2.5 items-center text-xs"
    >
      <div className="min-w-0">
        <div className="font-medium truncate">
          {channel.name || channel.channelId}
          <span className="ml-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
            {channel.platform}/{channel.channelId}
          </span>
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
          {CHANNEL_TYPE_LABELS[channel.type] ?? channel.type}
          {channel.guildId ? ` · 群组 ${channel.guildId}` : ''}
        </div>
      </div>
      <select
        aria-label={`频道 ${channel.channelId} 路由模式`}
        disabled={props.isReadOnly}
        value={routingMode}
        onChange={(event) => setRoutingMode(event.target.value as ControlPlaneChannelRoutingMode)}
        className="studio-input"
      >
        {ROUTING_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <select
        aria-label={`频道 ${channel.channelId} 主 Bot ID`}
        disabled={props.isReadOnly}
        value={primaryBotId}
        onChange={(event) => setPrimaryBotId(event.target.value)}
        className="studio-input"
      >
        <option value="">不指定主机器人</option>
        {botOptions.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {!props.isReadOnly && (
        <StudioButton
          variant="primary"
          size="xs"
          icon={Save}
          disabled={!hasChanges}
          isLoading={props.isSaving}
          onClick={() => props.onSave(routingMode, trimmedPrimaryBotId)}
        >
          {props.isSaving ? '保存中…' : '应用路由'}
        </StudioButton>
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
      <h2 className="studio-title text-sm flex items-center gap-1.5">
        <Network className="w-4 h-4 text-[var(--studio-accent)]" />
        频道路由设置
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input
          type="text"
          aria-label="按平台筛选频道"
          placeholder="按平台筛选…"
          value={props.platformFilter}
          onChange={(event) => props.onPlatformChange(event.target.value)}
          className="studio-input studio-mono w-36"
        />
        <select
          aria-label="按路由模式筛选频道"
          value={props.modeFilter}
          onChange={(event) =>
            props.onModeChange(event.target.value as ControlPlaneChannelRoutingMode | '')
          }
          className="studio-input w-auto"
        >
          <option value="">全部路由模式</option>
          {ROUTING_MODE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <StudioButton variant="secondary" size="xs" icon={RefreshCw} onClick={props.onRefresh}>
          刷新
        </StudioButton>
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
  const toast = useStudioToast()
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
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
      setErrorMessage(null)
      toast({
        tone: 'success',
        message: `已更新 ${updated.channelId} 路由模式为「${ROUTING_MODE_LABEL_BY_VALUE[updated.routingMode]}」`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsList })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsRoutingDiagnostics })
    },
    onError: (error) => {
      const message = extractErrorMessage(error, '更新频道路由模式失败')
      setErrorMessage(message)
      toast({ tone: 'error', message })
    },
  })
  return { channelsQuery, updateRoutingMutation, errorMessage }
}

function ChannelsRoutingList(props: {
  readonly channels: readonly ControlPlaneChannelSummary[]
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly isPending: boolean
  readonly error: unknown
  readonly isReadOnly: boolean
  readonly savingChannelKey: string | null
  readonly onSaveRow: (payload: {
    readonly platform: string
    readonly channelId: string
    readonly routingMode: ControlPlaneChannelRoutingMode
    readonly primaryBotId: string | null
  }) => void
}): JSX.Element {
  if (isServiceUnavailableError(props.error)) {
    return (
      <ServiceUnavailableAlert message="数据库服务暂不可用，无法读取频道列表，下方路由记录仍可查看。" />
    )
  }
  return (
    <div className="studio-crystal divide-y divide-[var(--studio-hairline)] overflow-hidden">
      {props.channels.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
          {props.isPending ? '正在加载频道列表…' : '暂无频道路由记录。'}
        </div>
      ) : (
        props.channels.map((channel) => {
          const rowKey = `${channel.platform}:${channel.channelId}`
          return (
            <ChannelRoutingRow
              key={rowKey}
              channel={channel}
              bots={props.bots}
              isReadOnly={props.isReadOnly}
              isSaving={props.savingChannelKey === rowKey}
              onSave={(routingMode, primaryBotId) =>
                props.onSaveRow({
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
  const { bots } = useOnlineBots(props.rpcClient)
  const { channelsQuery, updateRoutingMutation, errorMessage } = useChannelsRoutingData(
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
    <section className="px-6 py-5 space-y-3" data-testid="channels-routing-section">
      <ChannelsFilterHeader
        platformFilter={platformFilter}
        modeFilter={modeFilter}
        onPlatformChange={setPlatformFilter}
        onModeChange={setModeFilter}
        onRefresh={() => void channelsQuery.refetch()}
      />
      {errorMessage && (
        <div
          role="alert"
          className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          {errorMessage}
        </div>
      )}
      <ChannelsRoutingList
        channels={channels}
        bots={bots}
        isPending={channelsQuery.isPending}
        error={channelsQuery.error}
        isReadOnly={props.isReadOnly}
        savingChannelKey={savingChannelKey}
        onSaveRow={(payload) => updateRoutingMutation.mutate(payload)}
      />
    </section>
  )
}

function buildDiagnosticInspectorRecord(entry: ControlPlaneRoutingDiagnostic) {
  return {
    title: `路由记录 · ${ROUTING_REASON_LABELS[entry.reasonCode]}`,
    subtitle: `${entry.platform}/${entry.channelId} · ${entry.botId}`,
    fields: {
      reason: ROUTING_REASON_LABELS[entry.reasonCode],
      effectiveMode: ROUTING_MODE_LABEL_BY_VALUE[entry.effectiveMode],
      primaryBotId: entry.primaryBotId,
      traceId: entry.traceId,
      messageId: entry.messageId,
      guildId: entry.guildId,
      timestamp: new Date(entry.timestamp).toLocaleString(),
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
      <h2 className="studio-title text-sm flex items-center gap-1.5">
        <Radio className="w-4 h-4 text-[var(--studio-warn)]" />
        消息路由记录 ({props.itemCount})
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          aria-label="按原因码筛选路由诊断"
          value={props.reasonCodeFilter}
          onChange={(event) =>
            props.onReasonCodeChange(event.target.value as ControlPlaneRoutingReasonCode | '')
          }
          className="studio-input w-auto"
        >
          <option value="">全部路由原因</option>
          {ALL_ROUTING_REASON_CODES.map((code) => (
            <option key={code} value={code}>
              {ROUTING_REASON_LABELS[code]}
            </option>
          ))}
        </select>
        <input
          type="text"
          aria-label="按频道 ID 筛选路由诊断"
          placeholder="按频道筛选…"
          value={props.channelIdFilter}
          onChange={(event) => props.onChannelIdChange(event.target.value)}
          className="studio-input studio-mono w-36"
        />
        <StudioButton variant="secondary" size="xs" icon={RefreshCw} onClick={props.onRefresh}>
          刷新
        </StudioButton>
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
  const modeLabel = ROUTING_MODE_LABEL_BY_VALUE[entry.effectiveMode]
  return (
    <button
      type="button"
      data-testid={`routing-diagnostic-${entry.traceId}`}
      onClick={props.onInspect}
      className="w-full px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left text-xs hover:bg-[var(--studio-surface-hover)] cursor-pointer"
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--studio-radius-xs)] border text-[11px] font-medium ${
            isSkipped ? STUDIO_TONE_CLASSES.warn : STUDIO_TONE_CLASSES.ok
          }`}
        >
          <LunarDiamondDot tone={isSkipped ? 'warn' : 'ok'} sizePx={5} />
          {ROUTING_REASON_LABELS[entry.reasonCode]}
        </span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
          {entry.platform}/{entry.channelId} · {entry.botId}
        </span>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-[var(--studio-ink-muted)] shrink-0">
        <span>{modeLabel}</span>
        {entry.primaryBotId && <span>主机器人 {entry.primaryBotId}</span>}
        <span className="studio-mono">{new Date(entry.timestamp).toLocaleTimeString()}</span>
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
    <section className="px-6 py-5 space-y-3" data-testid="channels-diagnostics-section">
      <DiagnosticsFilterHeader
        itemCount={items.length}
        reasonCodeFilter={reasonCodeFilter}
        channelIdFilter={channelIdFilter}
        onReasonCodeChange={setReasonCodeFilter}
        onChannelIdChange={setChannelIdFilter}
        onRefresh={() => void diagnosticsQuery.refetch()}
      />
      {isServiceUnavailableError(diagnosticsQuery.error) ? (
        <ServiceUnavailableAlert message="消息路由服务暂未就绪。" />
      ) : (
        <div className="studio-crystal divide-y divide-[var(--studio-hairline)] overflow-hidden">
          {items.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
              {diagnosticsQuery.isPending ? '正在加载路由记录…' : '暂无路由记录。'}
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
 * per-channel routing controls, and real-time routing decision records.
 *
 * @param props - Typed RPC client and RBAC read-only observer flag.
 * @returns Borderless Studio channels and routing workspace.
 */
export function ChannelsPage(props: ChannelsPageProps): JSX.Element {
  const isReadOnly = props.isReadOnly ?? false
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {isReadOnly && (
        <div className="px-6 py-2 text-xs bg-[var(--studio-info-soft)] text-[var(--studio-info)]">
          当前为只读模式，仅允许查看在线机器人与路由记录。
        </div>
      )}
      <OnlineBotsSection rpcClient={props.rpcClient} />
      <ChannelsRoutingSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
      <RoutingDiagnosticsSection rpcClient={props.rpcClient} onInspect={props.onInspect} />
    </div>
  )
}
