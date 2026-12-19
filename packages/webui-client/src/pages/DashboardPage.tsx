import type {
  ControlPlaneEntryRecord,
  ControlPlaneHealthSnapshot,
  ControlPlaneServiceStatus,
} from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Database,
  RefreshCw,
  Sparkles,
  Wrench,
} from 'lucide-react'
import type { JSX } from 'react'
import { type StudioRoute, StudioRouteKind } from '../lib/router.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import { SlotHost, SlotKind, SlotScope } from '../slots/index.ts'

const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const DASHBOARD_PLUGINS_LIMIT = 100
const DATABASE_PLUGIN_PACKAGE = '@elysia-ai/plugin-database'
const DASHBOARD_WIDGETS_SLOT = 'dashboard.widgets'
const LLM_HUB_TAB = 'llm'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const

/** Props accepted by `DashboardPage`. */
export interface DashboardPageProps {
  /** HTTP RPC client used by TanStack Query hooks. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional route navigation callback wired by the root router. */
  readonly onNavigateRoute?: (route: StudioRoute) => void
}

function formatUptime(uptimeMs: number): string {
  const totalSeconds = Math.floor(uptimeMs / MS_PER_SECOND)
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
  const seconds = totalSeconds % SECONDS_PER_MINUTE
  return `${minutes}m ${seconds}s`
}

function getServiceBadgeClass(status: ControlPlaneServiceStatus): string {
  if (status === 'active') {
    return 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
  }
  if (status === 'loading') {
    return 'border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]'
  }
  return 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
}

function getFiberStatusClass(status: ControlPlaneEntryRecord['status']): string {
  if (status === 'active') return 'text-[var(--studio-ok)]'
  if (status === 'failed') return 'text-[var(--studio-danger)]'
  if (status === 'pending') return 'text-[var(--studio-warn)]'
  return 'text-[var(--studio-info)]'
}

function LlmOnboardingBanner(props: { readonly onConfigureLlm: () => void }): JSX.Element {
  return (
    <div
      data-testid="llm-onboarding-banner"
      className="px-6 py-3 flex flex-wrap items-center justify-between gap-3 bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] text-xs"
    >
      <span className="flex items-center gap-2">
        <Sparkles className="w-4 h-4 shrink-0 text-[var(--studio-accent)]" />
        <span>
          尚未配置大模型提供商——前往「插件中心 → 大模型」启用并配置 OpenAI / DeepSeek / Anthropic /
          Ollama 后即可开启智能对话。
        </span>
      </span>
      <button
        type="button"
        onClick={props.onConfigureLlm}
        className="shrink-0 inline-flex items-center gap-1 px-3 py-1 rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer font-medium"
      >
        前往配置大模型
        <ArrowRight className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

function DbOfflineBanner(props: { readonly onOpenConfig: () => void }): JSX.Element {
  return (
    <div
      role="alert"
      data-testid="db-degraded-banner"
      className="px-6 py-3 flex items-center justify-between gap-3 bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
    >
      <span className="flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <span>
          数据库服务 (`ctx.db`) 当前离线或重载中，控制平面塔台保持在线——可直接前往配置页修正
          `database.url`。
        </span>
      </span>
      <button
        type="button"
        onClick={props.onOpenConfig}
        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
      >
        <Wrench className="w-3 h-3" />
        前往修复配置
      </button>
    </div>
  )
}

function HealthMetricsGrid(props: {
  readonly health: ControlPlaneHealthSnapshot | undefined
  readonly botCount: number
  readonly pendingApprovalCount: number
  readonly volatileChannelCount: number
}): JSX.Element {
  const { health } = props
  return (
    <section className="px-6 py-4 grid grid-cols-2 lg:grid-cols-4 gap-4">
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">控制面状态</div>
        <div className="flex items-center gap-1.5 text-base font-semibold studio-mono">
          <CheckCircle2 className="w-4 h-4 text-[var(--studio-ok)]" />
          <span>{health?.status ?? 'connecting'}</span>
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)] studio-mono">
          {health ? `运行 ${formatUptime(health.uptimeMs)}` : '加载中…'}
        </div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">插件 Fiber 拓扑</div>
        <div className="text-base font-semibold studio-mono">
          {health
            ? `${health.fibers.active} 活跃 / ${health.fibers.pending} 等待 / ${health.fibers.failed} 故障`
            : '—'}
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">单条目故障严格隔离</div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">在线平台 Bot</div>
        <div className="text-base font-semibold studio-mono">{props.botCount}</div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">WS `bot.status` 瞬时同步</div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">待处理高危审批</div>
        <div className="text-base font-semibold studio-mono">{props.pendingApprovalCount}</div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">
          {props.volatileChannelCount > 0
            ? `易失遥测通道: ${props.volatileChannelCount}`
            : '跨端 CAS 同步就绪'}
        </div>
      </div>
    </section>
  )
}

function ServicesMatrixSection(props: {
  readonly services: Readonly<Record<string, ControlPlaneServiceStatus>>
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <section className="px-6 py-4 space-y-2.5">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
          <Database className="w-3.5 h-3.5" />
          核心与可选服务就绪矩阵
        </h2>
        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新诊断
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {Object.entries(props.services).map(([serviceKey, status]) => (
          <span
            key={serviceKey}
            className={`px-2.5 py-1 text-xs studio-mono rounded border ${getServiceBadgeClass(status)}`}
          >
            ctx.{serviceKey}: {status}
          </span>
        ))}
      </div>
    </section>
  )
}

function PluginDiagnosticsTable(props: {
  readonly entries: readonly ControlPlaneEntryRecord[]
  readonly onInspect: (entry: ControlPlaneEntryRecord) => void
}): JSX.Element {
  if (props.entries.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-[var(--studio-ink-muted)]">
        当前无声明式插件条目记录。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.entries.map((entry) => (
        <button
          key={entry.id}
          type="button"
          onClick={() => props.onInspect(entry)}
          className="w-full px-4 py-2.5 flex items-center justify-between gap-4 text-left hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-medium">
              <span className="studio-mono truncate">{entry.id}</span>
              <span className="text-[var(--studio-ink-muted)] truncate">{entry.plugin}</span>
            </div>
            {entry.diagnostic && (
              <div className="text-[11px] text-[var(--studio-danger)] studio-mono truncate mt-0.5">
                {entry.diagnostic.missingServices?.length
                  ? `等待缺失服务: ${entry.diagnostic.missingServices.join(', ')}`
                  : entry.diagnostic.message}
              </div>
            )}
          </div>
          <div className="shrink-0 flex items-center gap-3 text-xs studio-mono">
            <span className="text-[var(--studio-ink-muted)]">reload:{entry.reloadCount}</span>
            <span className={`uppercase font-semibold ${getFiberStatusClass(entry.status)}`}>
              {entry.status}
            </span>
          </div>
        </button>
      ))}
    </div>
  )
}

function buildEntryInspectorRecord(entry: ControlPlaneEntryRecord) {
  return {
    title: `Fiber · ${entry.id}`,
    subtitle: entry.plugin,
    fields: {
      status: entry.status,
      enabled: entry.enabled,
      epoch: entry.epoch,
      reloadCount: entry.reloadCount,
      diagnostic: entry.diagnostic ?? '无错误',
    },
  }
}

function useDashboardQueries(rpcClient: ControlPlaneRpcClient) {
  const healthQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.systemHealth,
    queryFn: ({ signal }) => rpcClient.call('system/health', {}, signal),
  })
  const pluginsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins,
    queryFn: ({ signal }) =>
      rpcClient.call('diagnostics/plugins', { limit: DASHBOARD_PLUGINS_LIMIT }, signal),
  })
  const llmModelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.llmModels,
    queryFn: ({ signal }) => rpcClient.call('llm/listModels', {}, signal),
    retry: false,
  })
  return { healthQuery, pluginsQuery, llmModelsQuery }
}

/**
 * View 1: Dashboard & Diagnostics (remains fully operational even when `ctx.db` is offline).
 *
 * @param props - Typed RPC client for control plane health and fiber diagnostics.
 * @returns Borderless Studio diagnostics dashboard.
 */
export function DashboardPage(props: DashboardPageProps): JSX.Element {
  const openPluginsHub = useStudioStore((state) => state.openPluginsHub)
  const openPluginDetail = useStudioStore((state) => state.openPluginDetail)
  const openInspector = useStudioStore((state) => state.openInspector)
  const botCount = useStudioStore((state) => Object.keys(state.liveBots).length)
  const pendingApprovalCount = useStudioStore((state) => state.pendingApprovals.length)
  const volatileCount = useStudioStore((state) => Object.keys(state.volatileLevels).length)
  const { healthQuery, pluginsQuery, llmModelsQuery } = useDashboardQueries(props.rpcClient)
  const health = healthQuery.data
  const shouldShowLlmOnboarding =
    llmModelsQuery.isSuccess &&
    Array.isArray(llmModelsQuery.data?.items) &&
    llmModelsQuery.data.items.length === 0 &&
    typeof llmModelsQuery.data.defaultModel === 'string'

  const handleOpenDatabaseConfig = (): void => {
    if (props.onNavigateRoute) {
      props.onNavigateRoute({
        kind: StudioRouteKind.PLUGIN_DETAIL,
        packageName: DATABASE_PLUGIN_PACKAGE,
      })
      return
    }
    openPluginDetail(DATABASE_PLUGIN_PACKAGE)
  }

  const handleConfigureLlm = (): void => {
    if (props.onNavigateRoute) {
      props.onNavigateRoute({ kind: StudioRouteKind.SPLASH })
      return
    }
    openPluginsHub(LLM_HUB_TAB)
  }

  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {health?.services.db === 'unavailable' && (
        <DbOfflineBanner onOpenConfig={handleOpenDatabaseConfig} />
      )}
      {shouldShowLlmOnboarding && <LlmOnboardingBanner onConfigureLlm={handleConfigureLlm} />}
      <HealthMetricsGrid
        health={health}
        botCount={botCount}
        pendingApprovalCount={pendingApprovalCount}
        volatileChannelCount={volatileCount}
      />
      <ServicesMatrixSection
        services={health?.services ?? {}}
        onRefresh={() => {
          void healthQuery.refetch()
          void pluginsQuery.refetch()
        }}
      />
      <section className="py-2">
        <div className="px-6 py-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
          <Cpu className="w-3.5 h-3.5" />
          Fiber 生命周期与依赖审计
        </div>
        <PluginDiagnosticsTable
          entries={pluginsQuery.data?.items ?? []}
          onInspect={(entry) => openInspector(buildEntryInspectorRecord(entry))}
        />
      </section>
      <section className="px-6 py-4">
        <SlotHost
          targetSlot={DASHBOARD_WIDGETS_SLOT}
          kind={SlotKind.LIST}
          context={ROOT_SLOT_CONTEXT}
        />
      </section>
    </div>
  )
}
