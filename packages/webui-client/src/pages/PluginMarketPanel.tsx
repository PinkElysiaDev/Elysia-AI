import type {
  ControlPlaneMarketSearchItem,
  ControlPlanePluginCategory,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { type JSX, useState } from 'react'
import { getPluginCategoryMeta, PLUGIN_CATEGORIES } from '../lib/plugin-categories.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { type PluginInstallLogEntry, useStudioStore } from '../lib/store.ts'

const MARKET_SEARCH_LIMIT = 30

/** Props accepted by {@link PluginMarketPanel}. */
export interface PluginMarketPanelProps {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onOpenInstalledPlugin: (packageName: string) => void
}

function InstallLogConsole(props: {
  readonly logs: readonly PluginInstallLogEntry[]
  readonly onClear: () => void
}): JSX.Element | null {
  if (props.logs.length === 0) return null
  return (
    <div
      data-testid="plugin-install-log-console"
      className="rounded-lg border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] overflow-hidden"
    >
      <div className="px-3 py-2 flex items-center justify-between bg-[var(--studio-surface-subtle)] studio-hairline-b">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--studio-ink-primary)]">
          <Terminal className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
          <span>插件安装实时终端日志（{props.logs.length} 行）</span>
        </span>
        <button
          type="button"
          onClick={props.onClear}
          className="inline-flex items-center gap-1 text-[11px] text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
        >
          <Trash2 className="w-3 h-3" />
          清空日志
        </button>
      </div>
      <div className="p-3 max-h-52 overflow-y-auto bg-[var(--studio-canvas)] studio-mono text-[11px] space-y-0.5">
        {props.logs.map((entry, idx) => {
          const lineClass =
            entry.stream === 'stderr'
              ? 'text-[var(--studio-danger)]'
              : entry.stream === 'system'
                ? 'text-[var(--studio-info)] font-medium'
                : 'text-[var(--studio-ink-primary)]'
          return (
            <div
              key={`${entry.jobId}-${String(entry.timestamp)}-${String(idx)}`}
              className={lineClass}
            >
              {entry.line}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function MarketPackageDetailDrawer(props: {
  readonly packageName: string
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isInstalling: boolean
  readonly onClose: () => void
  readonly onInstall: (pkgSpec: string, autoEnable: boolean) => void
}): JSX.Element {
  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsMarketDetail(props.packageName),
    queryFn: ({ signal }) =>
      props.rpcClient.call('plugins/marketDetail', { packageName: props.packageName }, signal),
  })

  const detail = detailQuery.data?.detail

  return (
    <div
      role="dialog"
      aria-label={`插件详情 ${props.packageName}`}
      className="rounded-lg border border-[var(--studio-accent)] bg-[var(--studio-surface)] p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold studio-mono truncate">{props.packageName}</h3>
            {detail?.isOfficial ? (
              <span className="px-1.5 py-0.5 text-[10px] font-medium rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]">
                官方插件
              </span>
            ) : null}
            {detail ? (
              <span className="text-xs studio-mono text-[var(--studio-ink-muted)]">
                v{detail.latestVersion}
              </span>
            ) : null}
          </div>
          {detail?.description ? (
            <p className="mt-1 text-xs text-[var(--studio-ink-secondary)]">{detail.description}</p>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="关闭插件详情"
          onClick={props.onClose}
          className="p-1 rounded text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {detailQuery.isPending ? (
        <div className="flex items-center gap-2 py-4 text-xs text-[var(--studio-ink-muted)]">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          正在从 npm 镜像拉取包详情...
        </div>
      ) : detailQuery.error ? (
        <div className="text-xs text-[var(--studio-danger)]">
          拉取详情失败：
          {detailQuery.error instanceof Error ? detailQuery.error.message : '未知错误'}
        </div>
      ) : detail ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--studio-ink-secondary)]">
            {detail.author ? <span>作者：{detail.author}</span> : null}
            {detail.license ? <span>协议：{detail.license}</span> : null}
            {detail.homepage ? (
              <a
                href={detail.homepage}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[var(--studio-accent)] hover:underline"
              >
                主页 <ExternalLink className="w-3 h-3" />
              </a>
            ) : null}
            {detail.repositoryUrl ? (
              <a
                href={detail.repositoryUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[var(--studio-accent)] hover:underline"
              >
                仓库 <ExternalLink className="w-3 h-3" />
              </a>
            ) : null}
          </div>

          {detail.readmeExcerpt ? (
            <pre className="p-3 max-h-48 overflow-y-auto rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[11px] whitespace-pre-wrap text-[var(--studio-ink-secondary)]">
              {detail.readmeExcerpt}
            </pre>
          ) : null}

          {!props.isReadOnly ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={props.isInstalling}
                onClick={() => props.onInstall(detail.packageName, true)}
                className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                {props.isInstalling ? '安装中...' : '安装并添加启用条目'}
              </button>
              <button
                type="button"
                disabled={props.isInstalling}
                onClick={() => props.onInstall(detail.packageName, false)}
                className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
              >
                仅安装插件包
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function MarketItemCard(props: {
  readonly item: ControlPlaneMarketSearchItem
  readonly isReadOnly: boolean
  readonly isInstallingThis: boolean
  readonly isAnyInstalling: boolean
  readonly onInspect: () => void
  readonly onInstall: (autoEnable: boolean) => void
  readonly onConfigure: () => void
}): JSX.Element {
  const { item } = props
  const categoryMeta = getPluginCategoryMeta(item.category)
  return (
    <div
      data-market-package={item.packageName}
      className="p-4 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] flex flex-col justify-between gap-3 hover:border-[var(--studio-hairline-strong)] transition-colors"
    >
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-sm font-semibold studio-mono text-[var(--studio-ink-primary)] truncate">
              {item.packageName}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="studio-mono text-[var(--studio-ink-muted)]">v{item.version}</span>
              <span className="px-1.5 py-0.25 rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]">
                {categoryMeta.shortLabel}
              </span>
              {item.isOfficial ? (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.25 rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]">
                  <ShieldCheck className="w-3 h-3" />
                  官方
                </span>
              ) : (
                <span className="px-1.5 py-0.25 rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)]">
                  社区
                </span>
              )}
              {item.isInstalled ? (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.25 rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]">
                  <CheckCircle2 className="w-3 h-3" />
                  已安装
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <p className="text-xs text-[var(--studio-ink-secondary)] line-clamp-2 min-h-[2rem]">
          {item.description || '暂无简介描述'}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-2 studio-hairline-t">
        <button
          type="button"
          onClick={props.onInspect}
          className="inline-flex items-center gap-1 text-xs text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
        >
          <Info className="w-3.5 h-3.5" />
          详情
        </button>

        <div className="flex items-center gap-1.5">
          {item.isInstalled ? (
            <button
              type="button"
              onClick={props.onConfigure}
              className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] hover:opacity-90 cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5" />
              去配置
            </button>
          ) : !props.isReadOnly ? (
            <button
              type="button"
              disabled={props.isAnyInstalling}
              onClick={() => props.onInstall(true)}
              className="inline-flex items-center gap-1 h-7 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {props.isInstallingThis ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              {props.isInstallingThis ? '安装中...' : '安装'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * Built-in live npm Plugin Market view searching `@elysia-ai/plugin-*` and `elysia-ai-plugin-*`
 * directly against the fastest reachable npm registry with real-time WS install log streaming.
 */
export function PluginMarketPanel(props: PluginMarketPanelProps): JSX.Element {
  const queryClient = useQueryClient()
  const installLogs = useStudioStore((state) => state.pluginInstallLogs)
  const clearInstallLogs = useStudioStore((state) => state.clearPluginInstallLogs)

  const [searchInput, setSearchInput] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<ControlPlanePluginCategory | ''>('')
  const [manualPackageSpec, setManualPackageSpec] = useState('')
  const [inspectPackage, setInspectPackage] = useState<string | null>(null)
  const [installingSpec, setInstallingSpec] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{
    readonly tone: 'success' | 'error'
    readonly message: string
  } | null>(null)

  const marketQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsMarketSearch(submittedQuery, categoryFilter),
    queryFn: ({ signal }) =>
      props.rpcClient.call(
        'plugins/marketSearch',
        {
          ...(submittedQuery.trim().length > 0 ? { query: submittedQuery.trim() } : {}),
          ...(categoryFilter !== '' ? { category: categoryFilter } : {}),
          size: MARKET_SEARCH_LIMIT,
        },
        signal,
      ),
  })

  const installMutation = useMutation({
    mutationFn: async (input: { readonly packageSpec: string; readonly autoEnable: boolean }) => {
      setInstallingSpec(input.packageSpec)
      setFeedback(null)
      return props.rpcClient.call('plugins/install', {
        packageSpec: input.packageSpec,
        autoAddEntry: input.autoEnable,
        enableEntry: input.autoEnable,
      })
    },
    onSuccess: (result) => {
      setInstallingSpec(null)
      setManualPackageSpec('')
      setFeedback({
        tone: 'success',
        message: `插件 ${result.packageName}${result.installedVersion ? `@${result.installedVersion}` : ''} 安装成功${
          result.addedEntryId ? `，已自动创建实例 "${result.addedEntryId}"` : ''
        }`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
      void marketQuery.refetch()
    },
    onError: (error: unknown) => {
      setInstallingSpec(null)
      setFeedback({
        tone: 'error',
        message: `安装失败：${error instanceof Error ? error.message : '未知错误'}`,
      })
    },
  })

  const triggerSearch = (): void => {
    setSubmittedQuery(searchInput)
  }

  return (
    <div data-testid="plugin-market-panel" className="space-y-4">
      <div className="p-4 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--studio-ink-muted)]" />
            <input
              type="text"
              aria-label="搜索 npm 插件市场"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') triggerSearch()
              }}
              placeholder="搜索官方 @elysia-ai/plugin-* 或社区 elysia-ai-plugin-* 插件..."
              className="w-full h-8 pl-8 pr-3 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
            />
          </div>
          <select
            aria-label="按市场分类筛选"
            value={categoryFilter}
            onChange={(event) =>
              setCategoryFilter(event.target.value as ControlPlanePluginCategory | '')
            }
            className="h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)]"
          >
            <option value="">全部分类</option>
            {PLUGIN_CATEGORIES.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={triggerSearch}
            className="inline-flex items-center gap-1 h-8 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer"
          >
            搜索市场
          </button>
          <button
            type="button"
            aria-label="刷新市场列表"
            onClick={() => void marketQuery.refetch()}
            className="inline-flex items-center justify-center h-8 w-8 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${marketQuery.isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 studio-hairline-t text-[11px] text-[var(--studio-ink-muted)]">
          <span>
            当前 npm 源：
            <span className="studio-mono text-[var(--studio-ink-secondary)]">
              {marketQuery.data?.registry ?? '自动竞速选择中...'}
            </span>
          </span>

          {!props.isReadOnly ? (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="按包名直接安装"
                value={manualPackageSpec}
                onChange={(event) => setManualPackageSpec(event.target.value)}
                placeholder="直接安装：elysia-ai-plugin-xxx"
                className="w-56 h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)]"
              />
              <button
                type="button"
                disabled={installMutation.isPending || manualPackageSpec.trim().length === 0}
                onClick={() =>
                  installMutation.mutate({
                    packageSpec: manualPackageSpec.trim(),
                    autoEnable: true,
                  })
                }
                className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                安装指定包
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {feedback !== null ? (
        <div
          role="status"
          className={`px-3 py-2 text-xs rounded border ${
            feedback.tone === 'success'
              ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
              : 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      <InstallLogConsole logs={installLogs} onClear={clearInstallLogs} />

      {inspectPackage !== null ? (
        <MarketPackageDetailDrawer
          packageName={inspectPackage}
          rpcClient={props.rpcClient}
          isReadOnly={props.isReadOnly}
          isInstalling={installMutation.isPending}
          onClose={() => setInspectPackage(null)}
          onInstall={(pkgSpec, autoEnable) =>
            installMutation.mutate({ packageSpec: pkgSpec, autoEnable })
          }
        />
      ) : null}

      {marketQuery.isPending ? (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--studio-ink-muted)]">
          <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
          正在从 npm 检索 Elysia 官方与社区插件...
        </div>
      ) : marketQuery.error ? (
        <div
          role="alert"
          className="p-4 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
        >
          市场检索失败：
          {marketQuery.error instanceof Error ? marketQuery.error.message : '网络不可达'}
        </div>
      ) : (marketQuery.data?.items.length ?? 0) === 0 ? (
        <div className="py-12 text-center text-xs text-[var(--studio-ink-muted)] rounded-lg border border-dashed border-[var(--studio-hairline-strong)]">
          未检索到匹配的 Elysia 插件，可尝试更换关键词或直接使用上方输入框按 npm 包名安装。
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {marketQuery.data?.items.map((item) => (
            <MarketItemCard
              key={item.packageName}
              item={item}
              isReadOnly={props.isReadOnly}
              isInstallingThis={installingSpec === item.packageName}
              isAnyInstalling={installMutation.isPending}
              onInspect={() => setInspectPackage(item.packageName)}
              onInstall={(autoEnable) =>
                installMutation.mutate({ packageSpec: item.packageName, autoEnable })
              }
              onConfigure={() => props.onOpenInstalledPlugin(item.packageName)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
