import type {
  ControlPlaneEntryRecord,
  ControlPlaneHealthSnapshot,
  ControlPlaneServiceStatus,
} from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, ArrowRight, Cpu, Database, RefreshCw, Sparkles, Wrench } from 'lucide-react'
import type { JSX } from 'react'
import { LunarDiamondDot, type LunarTone, StudioButton } from '../components/ui/index.ts'
import { ENTRY_STATUS_META, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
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

const HEALTH_STATUS_META: Readonly<
  Record<ControlPlaneHealthSnapshot['status'], { readonly label: string; readonly tone: LunarTone }>
> = {
  ok: { label: '运行正常', tone: 'ok' },
  degraded: { label: '部分降级', tone: 'warn' },
  shutting_down: { label: '正在关闭', tone: 'danger' },
}

const SERVICE_STATUS_META: Readonly<
  Record<
    ControlPlaneServiceStatus,
    { readonly label: string; readonly tone: LunarTone; readonly badgeClass: string }
  >
> = {
  active: { label: '正常', tone: 'ok', badgeClass: STUDIO_TONE_CLASSES.ok },
  loading: { label: '启动中', tone: 'accent', badgeClass: STUDIO_TONE_CLASSES.info },
  unavailable: { label: '不可用', tone: 'danger', badgeClass: STUDIO_TONE_CLASSES.danger },
}

const SERVICE_NAME_LABELS: Readonly<Record<string, string>> = {
  config: '配置中心',
  loader: '插件加载',
  db: '数据库',
  llm: '大模型',
  agent: '智能体',
  runtime: '消息总线',
  protocol: '协议接入',
  filters: '消息过滤',
  permissions: '权限系统',
  memory: '长期记忆',
  mcp: 'MCP 服务',
}

/** Props accepted by `DashboardPage`. */
export interface DashboardPageProps {
  /** HTTP RPC client used by TanStack Query hooks. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional route navigation callback wired by the root router. */
  readonly onNavigateRoute?: (route: StudioRoute) => void
  /** Optional callback opening a plugin's workbench when a failed plugin row is clicked. */
  readonly onOpenPluginWorkbench?: (packageName: string, entryId: string) => void
}

function formatUptime(uptimeMs: number): string {
  const totalSeconds = Math.floor(uptimeMs / MS_PER_SECOND)
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
  const seconds = totalSeconds % SECONDS_PER_MINUTE
  return `${minutes}m ${seconds}s`
}

function LlmOnboardingBanner(props: { readonly onConfigureLlm: () => void }): JSX.Element {
  return (
    <div
      data-testid="llm-onboarding-banner"
      className="px-6 py-3 flex flex-wrap items-center justify-between gap-3 bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] text-xs"
    >
      <span className="flex items-center gap-2">
        <Sparkles className="w-4 h-4 shrink-0 text-[var(--studio-accent)]" />
        <span>尚未配置大模型接入，完成配置后即可开始对话。</span>
      </span>
      <StudioButton variant="primary" size="xs" onClick={props.onConfigureLlm}>
        前往配置大模型
        <ArrowRight className="w-3.5 h-3.5" />
      </StudioButton>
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
        <span>数据库当前离线或正在重载，请前往配置页检查数据库连接设置。</span>
      </span>
      <StudioButton variant="secondary" size="xs" icon={Wrench} onClick={props.onOpenConfig}>
        前往修复配置
      </StudioButton>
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
  const healthMeta = health
    ? HEALTH_STATUS_META[health.status]
    : { label: '连接中', tone: 'idle' as const }

  return (
    <section className="px-6 py-4 grid grid-cols-2 lg:grid-cols-4 gap-4">
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">控制面状态</div>
        <div className="flex items-center gap-2 text-base font-semibold">
          <LunarDiamondDot tone={healthMeta.tone} sizePx={7} />
          <span>{healthMeta.label}</span>
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)] studio-mono">
          {health ? `已运行 ${formatUptime(health.uptimeMs)}` : '加载中…'}
        </div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">插件运行状态</div>
        <div className="text-base font-semibold studio-mono">
          {health
            ? `${health.fibers.active} 活跃 / ${health.fibers.pending} 等待 / ${health.fibers.failed} 故障`
            : '—'}
        </div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">各插件独立运行互不影响</div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">在线机器人</div>
        <div className="text-base font-semibold studio-mono">{props.botCount}</div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">实时连接状态</div>
      </div>
      <div className="space-y-1">
        <div className="text-[11px] text-[var(--studio-ink-muted)]">待审批操作</div>
        <div className="text-base font-semibold studio-mono">{props.pendingApprovalCount}</div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">
          {props.volatileChannelCount > 0
            ? `实时通道 ${props.volatileChannelCount} 个`
            : '多端状态同步正常'}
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
        <h2 className="studio-overline flex items-center gap-1.5">
          <Database className="w-3.5 h-3.5" />
          系统服务状态
        </h2>
        <StudioButton variant="secondary" size="xs" icon={RefreshCw} onClick={props.onRefresh}>
          刷新诊断
        </StudioButton>
      </div>
      <div className="flex flex-wrap gap-2">
        {Object.entries(props.services).map(([serviceKey, status]) => {
          const meta = SERVICE_STATUS_META[status]
          const serviceName = SERVICE_NAME_LABELS[serviceKey] ?? serviceKey
          return (
            <span
              key={serviceKey}
              title={serviceKey}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-[var(--studio-radius-xs)] border ${meta.badgeClass}`}
            >
              <LunarDiamondDot tone={meta.tone} sizePx={5} />
              <span>{serviceName}</span>
              <span className="opacity-80">· {meta.label}</span>
            </span>
          )
        })}
      </div>
    </section>
  )
}

function PluginDiagnosticsTable(props: {
  readonly entries: readonly ControlPlaneEntryRecord[]
  readonly canOpenWorkbench: boolean
  readonly onRowClick: (entry: ControlPlaneEntryRecord) => void
}): JSX.Element {
  if (props.entries.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-[var(--studio-ink-muted)]">
        当前暂无已配置插件条目。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.entries.map((entry) => {
        const statusMeta = ENTRY_STATUS_META[entry.status]
        const isFailedWorkbenchAction = entry.status === 'failed' && props.canOpenWorkbench
        return (
          <button
            key={entry.id}
            type="button"
            data-testid={`dashboard-plugin-row-${entry.id}`}
            onClick={() => props.onRowClick(entry)}
            className="w-full px-6 py-2.5 flex items-center justify-between gap-4 text-left hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs font-medium">
                <span className="studio-mono truncate">{entry.id}</span>
                <span className="text-[var(--studio-ink-muted)] truncate">{entry.plugin}</span>
              </div>
              {entry.diagnostic && (
                <div className="text-[11px] text-[var(--studio-danger)] truncate mt-0.5">
                  {entry.diagnostic.missingServices?.length
                    ? `等待缺失服务: ${entry.diagnostic.missingServices.join(', ')}`
                    : entry.diagnostic.message}
                </div>
              )}
            </div>
            <div className="shrink-0 flex items-center gap-3 text-xs">
              <span className="text-[var(--studio-ink-muted)]">重载 {entry.reloadCount} 次</span>
              <span
                className={`inline-flex items-center gap-1.5 font-medium ${statusMeta.textClass}`}
              >
                <LunarDiamondDot tone={statusMeta.tone} sizePx={5} />
                {statusMeta.label}
              </span>
              {isFailedWorkbenchAction && (
                <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--studio-accent)]">
                  前往排查
                  <ArrowRight className="w-3 h-3" />
                </span>
              )}
            </div>
          </button>
        )
      })}
    </div>
  )
}

function buildEntryInspectorRecord(entry: ControlPlaneEntryRecord) {
  return {
    title: `Fiber · ${entry.id}`,
    subtitle: entry.plugin,
    fields: {
      status: ENTRY_STATUS_META[entry.status].label,
      enabled: entry.enabled,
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
 * System Status Dashboard displaying runtime health, service readiness,
 * and plugin execution diagnostics (navigating failed plugin rows to their workbench when wired).
 *
 * @param props - Typed RPC client, optional route navigator, and optional failed-plugin workbench handler.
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

  const handlePluginRowClick = (entry: ControlPlaneEntryRecord): void => {
    if (entry.status === 'failed' && props.onOpenPluginWorkbench) {
      props.onOpenPluginWorkbench(entry.plugin, entry.id)
      return
    }
    openInspector(buildEntryInspectorRecord(entry))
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
        <div className="px-6 py-2 flex items-center gap-1.5 studio-overline">
          <Cpu className="w-3.5 h-3.5" />
          插件运行明细
        </div>
        <PluginDiagnosticsTable
          entries={pluginsQuery.data?.items ?? []}
          canOpenWorkbench={Boolean(props.onOpenPluginWorkbench)}
          onRowClick={handlePluginRowClick}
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
