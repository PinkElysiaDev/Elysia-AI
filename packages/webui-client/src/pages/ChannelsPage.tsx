import type {
  ControlPlaneBotDetail,
  ControlPlaneChannelRoutingMode,
  ControlPlaneChannelSummary,
  ControlPlaneChannelType,
  ControlPlaneRoutingDiagnostic,
  ControlPlaneRoutingReasonCode,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, RefreshCw, Save } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import {
  StudioBadge,
  type StudioBadgeTone,
  StudioButton,
  StudioInput,
  StudioSectionCard,
  StudioSelect,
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
const SECTION_TITLE_CLASS = 'studio-display-title text-[15px]'
const EMPTY_LIST_STATE_CLASS = 'px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]'
const ALERT_BANNER_BASE_CLASS = 'px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border'
const UPDATE_ROUTING_ERROR_FALLBACK = '更新频道路由模式失败'
const BOTS_UNAVAILABLE_MESSAGE = '协议服务暂不可用，无法获取在线机器人列表。'
const CHANNELS_UNAVAILABLE_MESSAGE = '数据库服务暂不可用，无法读取频道列表，下方路由记录仍可查看。'
const ROUTING_UNAVAILABLE_MESSAGE = '消息路由服务暂未就绪。'
const ONLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['online', 'ready', 'connected'])
const OFFLINE_BOT_STATUSES: ReadonlySet<string> = new Set(['offline', 'error', 'disconnected'])

const CHANNEL_TYPE_LABELS: Readonly<Record<ControlPlaneChannelType, string>> = {
  group: '群组',
  direct: '私聊',
  channel: '频道',
  thread: '子区',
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

interface ChannelRoutingUpdatePayload {
  readonly platform: string
  readonly channelId: string
  readonly routingMode: ControlPlaneChannelRoutingMode
  readonly primaryBotId: string | null
}

/** Props accepted by {@link ChannelsPage}. */
export interface ChannelsPageProps {
  /** Strongly typed RPC client targeting `channels/*` control plane endpoints. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts routing-mode mutations when the authenticated principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Optional inspector callback overriding the global Inspector drawer. */
  readonly onInspect?: (title: string, payload: unknown) => void
}

function formatScopedKey(platform: string, entityId: string): string {
  return `${platform}:${entityId}`
}

function getBotStatusMeta(status: string): {
  readonly label: string
  readonly tone: StudioBadgeTone
} {
  const normalizedStatus = status.toLowerCase()
  if (ONLINE_BOT_STATUSES.has(normalizedStatus)) {
    return { label: '在线', tone: 'ok' }
  }
  if (OFFLINE_BOT_STATUSES.has(normalizedStatus)) {
    return { label: '离线', tone: 'danger' }
  }
  return { label: '连接中', tone: 'warn' }
}

function useOnlineBots(rpcClient: ControlPlaneRpcClient) {
  const liveBots = useStudioStore((state) => state.liveBots)
  const botsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.channelsBots,
    queryFn: ({ signal }) => rpcClient.call('channels/listBots', {}, signal),
    retry: false,
  })
  const bots: readonly ControlPlaneBotDetail[] = (botsQuery.data?.items ?? []).map((bot) => {
    const liveBot = liveBots[formatScopedKey(bot.platform, bot.botId)]
    return liveBot
      ? { ...bot, status: liveBot.status, selfName: liveBot.selfName ?? bot.selfName }
      : bot
  })
  return { botsQuery, bots }
}

function ServiceUnavailableAlert(props: { readonly message: string }): JSX.Element {
  return (
    <div
      role="alert"
      className={`${ALERT_BANNER_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn} flex items-center gap-2`}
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
      className="rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/40 px-3.5 py-2.5 text-xs space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-medium truncate">
          {bot.selfName ?? bot.botId}
          <span className="ml-1.5 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
            {bot.platform}:{bot.botId}
          </span>
        </div>
        <StudioBadge tone={statusMeta.tone} hasDot className="shrink-0">
          {statusMeta.label}
        </StudioBadge>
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
    return <ServiceUnavailableAlert message={BOTS_UNAVAILABLE_MESSAGE} />
  }
  if (props.bots.length === 0) {
    return (
      <div className={EMPTY_LIST_STATE_CLASS}>
        {props.isPending ? '正在加载在线机器人…' : '当前暂无已连接的平台机器人。'}
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
      {props.bots.map((bot) => (
        <BotInstanceCard key={formatScopedKey(bot.platform, bot.botId)} bot={bot} />
      ))}
    </div>
  )
}

function OnlineBotsSection(props: { readonly rpcClient: ControlPlaneRpcClient }): JSX.Element {
  const { botsQuery, bots } = useOnlineBots(props.rpcClient)

  return (
    <StudioSectionCard
      testId="channels-bots-section"
      title={<span className={SECTION_TITLE_CLASS}>在线机器人 ({bots.length})</span>}
      actions={
        <StudioButton
          variant="secondary"
          size="xs"
          icon={RefreshCw}
          onClick={() => void botsQuery.refetch()}
        >
          刷新
        </StudioButton>
      }
      bodyClassName="p-5"
    >
      <OnlineBotsBody bots={bots} isPending={botsQuery.isPending} error={botsQuery.error} />
    </StudioSectionCard>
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

function ChannelIdentityCell(props: { readonly channel: ControlPlaneChannelSummary }): JSX.Element {
  const { channel } = props
  return (
    <div className="min-w-0">
      <div className="font-medium truncate">
        {channel.name || channel.channelId}
        <span className="ml-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
          {channel.platform}/{channel.channelId}
        </span>
      </div>
      <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
        {CHANNEL_TYPE_LABELS[channel.type]}
        {channel.guildId ? ` · 群组 ${channel.guildId}` : ''}
      </div>
    </div>
  )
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
      <ChannelIdentityCell channel={channel} />
      <StudioSelect
        aria-label={`频道 ${channel.channelId} 路由模式`}
        size="sm"
        disabled={props.isReadOnly}
        value={routingMode}
        onChange={(event) => setRoutingMode(event.target.value as ControlPlaneChannelRoutingMode)}
      >
        {ROUTING_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
      <StudioSelect
        aria-label={`频道 ${channel.channelId} 主 Bot ID`}
        size="sm"
        disabled={props.isReadOnly}
        value={primaryBotId}
        onChange={(event) => setPrimaryBotId(event.target.value)}
      >
        <option value="">不指定主机器人</option>
        {botOptions.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
      {!props.isReadOnly && (
        <StudioButton
          variant="primary"
          size="sm"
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

function ChannelsFilterControls(props: {
  readonly platformFilter: string
  readonly modeFilter: ControlPlaneChannelRoutingMode | ''
  readonly onPlatformChange: (nextPlatform: string) => void
  readonly onModeChange: (nextMode: ControlPlaneChannelRoutingMode | '') => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="按平台筛选频道"
        placeholder="按平台筛选…"
        value={props.platformFilter}
        onChange={(event) => props.onPlatformChange(event.target.value)}
        className="w-36"
      />
      <StudioSelect
        aria-label="按路由模式筛选频道"
        size="sm"
        value={props.modeFilter}
        onChange={(event) =>
          props.onModeChange(event.target.value as ControlPlaneChannelRoutingMode | '')
        }
        wrapperClassName="w-auto min-w-[132px]"
      >
        <option value="">全部路由模式</option>
        {ROUTING_MODE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
      <StudioButton variant="secondary" size="sm" icon={RefreshCw} onClick={props.onRefresh}>
        刷新
      </StudioButton>
    </div>
  )
}

function useChannelRoutingController(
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
    mutationFn: (payload: ChannelRoutingUpdatePayload) =>
      rpcClient.call('channels/updateRouting', payload),
    onSuccess: (updatedChannel) => {
      setErrorMessage(null)
      toast({
        tone: 'success',
        message: `已更新 ${updatedChannel.channelId} 路由模式为「${ROUTING_MODE_LABEL_BY_VALUE[updatedChannel.routingMode]}」`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsList })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.channelsRoutingDiagnostics })
    },
    onError: (error) => {
      const message = extractErrorMessage(error, UPDATE_ROUTING_ERROR_FALLBACK)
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
  readonly onSaveRow: (payload: ChannelRoutingUpdatePayload) => void
}): JSX.Element {
  if (isServiceUnavailableError(props.error)) {
    return (
      <div className="p-5">
        <ServiceUnavailableAlert message={CHANNELS_UNAVAILABLE_MESSAGE} />
      </div>
    )
  }
  if (props.channels.length === 0) {
    return (
      <div className={EMPTY_LIST_STATE_CLASS}>
        {props.isPending ? '正在加载频道列表…' : '暂无频道路由记录。'}
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.channels.map((channel) => {
        const rowKey = formatScopedKey(channel.platform, channel.channelId)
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
      })}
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
  const { channelsQuery, updateRoutingMutation, errorMessage } = useChannelRoutingController(
    props.rpcClient,
    platformFilter,
    modeFilter,
  )
  const channels = channelsQuery.data?.items ?? []
  const savingChannelKey =
    updateRoutingMutation.isPending && updateRoutingMutation.variables
      ? formatScopedKey(
          updateRoutingMutation.variables.platform,
          updateRoutingMutation.variables.channelId,
        )
      : null

  return (
    <StudioSectionCard
      testId="channels-routing-section"
      title={<span className={SECTION_TITLE_CLASS}>频道路由设置</span>}
      actions={
        <ChannelsFilterControls
          platformFilter={platformFilter}
          modeFilter={modeFilter}
          onPlatformChange={setPlatformFilter}
          onModeChange={setModeFilter}
          onRefresh={() => void channelsQuery.refetch()}
        />
      }
    >
      {errorMessage && (
        <div
          role="alert"
          className={`mx-5 my-3 ${ALERT_BANNER_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger}`}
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
    </StudioSectionCard>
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

function DiagnosticsFilterControls(props: {
  readonly reasonCodeFilter: ControlPlaneRoutingReasonCode | ''
  readonly channelIdFilter: string
  readonly onReasonCodeChange: (nextReasonCode: ControlPlaneRoutingReasonCode | '') => void
  readonly onChannelIdChange: (nextChannelId: string) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <StudioSelect
        aria-label="按原因码筛选路由诊断"
        size="sm"
        value={props.reasonCodeFilter}
        onChange={(event) =>
          props.onReasonCodeChange(event.target.value as ControlPlaneRoutingReasonCode | '')
        }
        wrapperClassName="w-auto min-w-[160px]"
      >
        <option value="">全部路由原因</option>
        {ALL_ROUTING_REASON_CODES.map((code) => (
          <option key={code} value={code}>
            {ROUTING_REASON_LABELS[code]}
          </option>
        ))}
      </StudioSelect>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="按频道 ID 筛选路由诊断"
        placeholder="按频道筛选…"
        value={props.channelIdFilter}
        onChange={(event) => props.onChannelIdChange(event.target.value)}
        className="w-36"
      />
      <StudioButton variant="secondary" size="sm" icon={RefreshCw} onClick={props.onRefresh}>
        刷新
      </StudioButton>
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
      className="w-full px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-left text-xs hover:bg-[var(--studio-surface-hover)] cursor-pointer"
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <StudioBadge tone={isSkipped ? 'warn' : 'ok'} hasDot>
          {ROUTING_REASON_LABELS[entry.reasonCode]}
        </StudioBadge>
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

function RoutingDiagnosticsBody(props: {
  readonly isServiceUnavailable: boolean
  readonly isPending: boolean
  readonly diagnostics: readonly ControlPlaneRoutingDiagnostic[]
  readonly onInspectEntry: (entry: ControlPlaneRoutingDiagnostic) => void
}): JSX.Element {
  if (props.isServiceUnavailable) {
    return (
      <div className="p-5">
        <ServiceUnavailableAlert message={ROUTING_UNAVAILABLE_MESSAGE} />
      </div>
    )
  }
  if (props.diagnostics.length === 0) {
    return (
      <div className={EMPTY_LIST_STATE_CLASS}>
        {props.isPending ? '正在加载路由记录…' : '暂无路由记录。'}
      </div>
    )
  }
  return (
    <>
      {props.diagnostics.map((entry, index) => (
        <RoutingDiagnosticRow
          key={`${entry.traceId}-${entry.messageId}-${String(index)}`}
          entry={entry}
          onInspect={() => props.onInspectEntry(entry)}
        />
      ))}
    </>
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
  const diagnostics = diagnosticsQuery.data?.items ?? []
  const isRoutingUnavailable = isServiceUnavailableError(diagnosticsQuery.error)

  const handleInspectEntry = (entry: ControlPlaneRoutingDiagnostic): void => {
    const inspectorRecord = buildDiagnosticInspectorRecord(entry)
    if (props.onInspect) {
      props.onInspect(inspectorRecord.title, inspectorRecord.fields)
      return
    }
    openInspector(inspectorRecord)
  }

  return (
    <StudioSectionCard
      testId="channels-diagnostics-section"
      title={<span className={SECTION_TITLE_CLASS}>消息路由记录 ({diagnostics.length})</span>}
      actions={
        <DiagnosticsFilterControls
          reasonCodeFilter={reasonCodeFilter}
          channelIdFilter={channelIdFilter}
          onReasonCodeChange={setReasonCodeFilter}
          onChannelIdChange={setChannelIdFilter}
          onRefresh={() => void diagnosticsQuery.refetch()}
        />
      }
      isDivided={!isRoutingUnavailable && diagnostics.length > 0}
    >
      <RoutingDiagnosticsBody
        isServiceUnavailable={isRoutingUnavailable}
        isPending={diagnosticsQuery.isPending}
        diagnostics={diagnostics}
        onInspectEntry={handleInspectEntry}
      />
    </StudioSectionCard>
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
    <div className="space-y-6">
      {isReadOnly && (
        <div className={`${ALERT_BANNER_BASE_CLASS} px-4 py-2.5 ${STUDIO_TONE_CLASSES.info}`}>
          当前为只读模式
        </div>
      )}
      <OnlineBotsSection rpcClient={props.rpcClient} />
      <ChannelsRoutingSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
      <RoutingDiagnosticsSection rpcClient={props.rpcClient} onInspect={props.onInspect} />
    </div>
  )
}
