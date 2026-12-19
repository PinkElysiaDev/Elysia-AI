import type { ControlPlaneInstalledPluginSummary } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Lock,
  Power,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Store,
} from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import {
  getPluginCategoryMeta,
  PLUGIN_CATEGORIES,
  type PluginsHubTab,
} from '../lib/plugin-categories.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import { PluginMarketPanel } from './PluginMarketPanel.tsx'

const DEFAULT_HUB_TAB: PluginsHubTab = 'all'
const MARKET_HUB_TAB: PluginsHubTab = 'market'
const DEFAULT_PLUGIN_OPEN_TAB = 'config'
const DEFAULT_PLUGIN_DESCRIPTION = '点击配置查看该插件的详细参数与运行状态。'
const UNKNOWN_ERROR_TEXT = '未知错误'

/** Props accepted by {@link PluginsHubPage}. */
export interface PluginsHubPageProps {
  /** Strongly typed control plane RPC client powering catalog and market queries. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Disables write mutations when viewing as a read-only `observer` principal. */
  readonly isReadOnly: boolean
  /** Optional controlled active hub tab synchronized with the URL query string. */
  readonly activeTab?: PluginsHubTab
  /** Optional callback invoked when the operator selects a category or Market tab. */
  readonly onChangeTab?: (tab: PluginsHubTab) => void
  /** Callback navigating to the dedicated `/plugin/<packageName>` workbench page. */
  readonly onOpenPluginPage: (packageName: string, entryId?: string, tab?: string) => void
}

interface PluginStatusSummary {
  readonly label: string
  readonly dotClass: string
}

function summarizePluginStatus(item: ControlPlaneInstalledPluginSummary): PluginStatusSummary {
  if (item.entries.length === 0) {
    return { label: '未配置', dotClass: 'bg-[var(--studio-ink-muted)]' }
  }
  if (item.entries.some((entry) => entry.status === 'failed')) {
    return { label: '运行故障', dotClass: 'bg-[var(--studio-danger)]' }
  }
  const activeCount = item.entries.filter((entry) => entry.status === 'active').length
  if (activeCount > 0) {
    return {
      label: item.entries.length > 1 ? `运行中 (${activeCount}/${item.entries.length})` : '运行中',
      dotClass: 'bg-[var(--studio-ok)]',
    }
  }
  if (item.entries.some((entry) => entry.enabled)) {
    return { label: '等待依赖', dotClass: 'bg-[var(--studio-warn)]' }
  }
  return { label: '已停用', dotClass: 'bg-[var(--studio-ink-muted)]' }
}

function PluginCardHeader(props: {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly status: PluginStatusSummary
}): JSX.Element {
  const { item, status } = props
  const categoryMeta = getPluginCategoryMeta(item.manifest.category)
  const CategoryIcon = categoryMeta.icon

  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex items-start gap-2.5 min-w-0">
        <div className="w-9 h-9 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden">
          {item.iconDataUrl ? (
            <img src={item.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
          ) : (
            <CategoryIcon className="w-4 h-4 text-[var(--studio-accent)]" />
          )}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-semibold text-[var(--studio-ink-primary)] truncate">
              {item.manifest.displayName}
            </h3>
            {item.isProtected ? (
              <Lock
                className="w-3.5 h-3.5 text-[var(--studio-warn)] shrink-0"
                aria-label="核心保护插件"
              />
            ) : null}
          </div>
          <div className="text-[11px] studio-mono text-[var(--studio-ink-muted)] truncate">
            {item.packageName} · v{item.version}
          </div>
        </div>
      </div>

      <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-secondary)] shrink-0">
        <span className={`w-2 h-2 rounded-full ${status.dotClass}`} />
        <span>{status.label}</span>
      </span>
    </div>
  )
}

function PluginCardBadges(props: {
  readonly item: ControlPlaneInstalledPluginSummary
}): JSX.Element {
  const { item } = props
  const categoryMeta = getPluginCategoryMeta(item.manifest.category)

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
      <span className="px-1.5 py-0.5 rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]">
        {categoryMeta.shortLabel}
      </span>
      {item.isOfficial ? (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]">
          <ShieldCheck className="w-3 h-3" />
          官方
        </span>
      ) : null}
      {item.manifest.ui.mode !== 'schema' ? (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]">
          <Sparkles className="w-3 h-3" />
          专属前端
        </span>
      ) : null}
      {item.entries.length > 1 ? (
        <span className="px-1.5 py-0.5 rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)] studio-mono">
          {item.entries.length} 个实例
        </span>
      ) : null}
      {!item.isInstalled ? (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]">
          <AlertCircle className="w-3 h-3" />
          未安装
        </span>
      ) : null}
    </div>
  )
}

function PluginCardFooterStatus(props: {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly onQuickToggle: (entryId: string, enabled: boolean) => void
}): JSX.Element {
  const { item } = props
  const singleEntry = item.entries.length === 1 ? item.entries[0] : undefined
  if (!props.isReadOnly && !item.isProtected && singleEntry !== undefined) {
    return (
      <button
        type="button"
        disabled={props.isToggling}
        onClick={() => props.onQuickToggle(singleEntry.id, !singleEntry.enabled)}
        className={`inline-flex items-center gap-1 h-7 px-2.5 text-xs rounded border cursor-pointer disabled:opacity-50 ${
          singleEntry.enabled
            ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
            : 'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)]'
        }`}
      >
        <Power className="w-3 h-3" />
        {singleEntry.enabled ? '已启用' : '已停用'}
      </button>
    )
  }
  if (item.isProtected) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-[var(--studio-ink-muted)]">
        <CheckCircle2 className="w-3.5 h-3.5 text-[var(--studio-ok)]" />
        系统常驻
      </span>
    )
  }
  return (
    <span className="text-[11px] text-[var(--studio-ink-muted)]">
      {item.entries.length > 1 ? '多实例插件' : '待创建实例'}
    </span>
  )
}

function PluginCatalogCard(props: {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly onOpenPage: () => void
  readonly onQuickToggle: (entryId: string, enabled: boolean) => void
}): JSX.Element {
  const { item } = props
  const status = summarizePluginStatus(item)
  const actionLabel = item.entries.length === 0 ? '启用并配置' : '配置'

  return (
    <div
      data-plugin-card={item.packageName}
      className="p-4 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] hover:border-[var(--studio-hairline-strong)] transition-colors flex flex-col justify-between gap-3"
    >
      <div className="space-y-2">
        <PluginCardHeader item={item} status={status} />
        <p className="text-xs text-[var(--studio-ink-secondary)] line-clamp-2 min-h-[2rem]">
          {item.description || DEFAULT_PLUGIN_DESCRIPTION}
        </p>
        <PluginCardBadges item={item} />
      </div>

      <div className="flex items-center justify-between gap-2 pt-2.5 studio-hairline-t">
        <PluginCardFooterStatus
          item={item}
          isReadOnly={props.isReadOnly}
          isToggling={props.isToggling}
          onQuickToggle={props.onQuickToggle}
        />

        <button
          type="button"
          onClick={props.onOpenPage}
          className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer"
        >
          <Settings className="w-3.5 h-3.5" />
          {actionLabel}
        </button>
      </div>
    </div>
  )
}

function HubTabStrip(props: {
  readonly activeTab: PluginsHubTab
  readonly countsByCategory: Readonly<Record<string, number>>
  readonly onSelectTab: (tab: PluginsHubTab) => void
}): JSX.Element {
  const tabs: readonly {
    readonly key: PluginsHubTab
    readonly label: string
    readonly count?: number
    readonly isMarket?: boolean
  }[] = [
    { key: DEFAULT_HUB_TAB, label: '全部插件', count: props.countsByCategory.all ?? 0 },
    ...PLUGIN_CATEGORIES.map((category) => ({
      key: category.id as PluginsHubTab,
      label: category.label,
      count: props.countsByCategory[category.id] ?? 0,
    })),
    { key: MARKET_HUB_TAB, label: '插件市场', isMarket: true },
  ]

  return (
    <div
      role="tablist"
      aria-label="插件分类标签"
      className="flex items-center gap-1 overflow-x-auto pb-2"
    >
      {tabs.map((tab) => {
        const isSelected = props.activeTab === tab.key
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={isSelected}
            data-plugin-tab={tab.key}
            onClick={() => props.onSelectTab(tab.key)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded whitespace-nowrap cursor-pointer transition-colors ${
              isSelected
                ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-semibold'
                : 'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
            }`}
          >
            {tab.isMarket ? <Store className="w-3.5 h-3.5" /> : null}
            <span>{tab.label}</span>
            {tab.count !== undefined && tab.count > 0 ? (
              <span className="px-1.5 py-0.25 text-[10px] studio-mono rounded-full bg-[var(--studio-surface)] border border-[var(--studio-hairline)]">
                {tab.count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

function CatalogFilterBar(props: {
  readonly keyword: string
  readonly isConfiguredOnly: boolean
  readonly isFetching: boolean
  readonly onKeywordChange: (nextValue: string) => void
  readonly onConfiguredOnlyChange: (isChecked: boolean) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="relative flex-1 min-w-[220px] max-w-md">
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--studio-ink-muted)]" />
        <input
          type="text"
          aria-label="筛选已安装插件"
          value={props.keyword}
          onChange={(event) => props.onKeywordChange(event.target.value)}
          placeholder="按名称、包名或功能简介筛选..."
          className="w-full h-8 pl-8 pr-3 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
        />
      </div>

      <div className="flex items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-xs text-[var(--studio-ink-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={props.isConfiguredOnly}
            onChange={(event) => props.onConfiguredOnlyChange(event.target.checked)}
            className="accent-[var(--studio-accent)]"
          />
          <span>仅显示已配置</span>
        </label>
        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${props.isFetching ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>
    </div>
  )
}

function PluginCatalogGrid(props: {
  readonly items: readonly ControlPlaneInstalledPluginSummary[]
  readonly isPending: boolean
  readonly error: unknown
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly onOpenMarket: () => void
  readonly onOpenPluginPage: (packageName: string, entryId?: string, tab?: string) => void
  readonly onQuickToggle: (entryId: string, enabled: boolean) => void
}): JSX.Element {
  if (props.isPending) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--studio-ink-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        正在扫描本地插件目录...
      </div>
    )
  }
  if (props.error) {
    return (
      <div
        role="alert"
        className="p-4 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        加载插件目录失败：
        {props.error instanceof Error ? props.error.message : UNKNOWN_ERROR_TEXT}
      </div>
    )
  }
  if (props.items.length === 0) {
    return (
      <div className="py-12 text-center space-y-2 rounded-lg border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)]">
        <p className="text-xs text-[var(--studio-ink-muted)]">当前分类下暂无匹配插件。</p>
        <button
          type="button"
          onClick={props.onOpenMarket}
          className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer"
        >
          <Store className="w-3.5 h-3.5" />
          前往插件市场发现更多插件
        </button>
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {props.items.map((item) => (
        <PluginCatalogCard
          key={item.packageName}
          item={item}
          isReadOnly={props.isReadOnly}
          isToggling={props.isToggling}
          onOpenPage={() =>
            props.onOpenPluginPage(item.packageName, item.entries[0]?.id, DEFAULT_PLUGIN_OPEN_TAB)
          }
          onQuickToggle={props.onQuickToggle}
        />
      ))}
    </div>
  )
}

/**
 * Pure Plugins Hub catalog & npm Market page. Never mounts plugin detail or workbench pages
 * inline; every card and Market action routes directly to `/plugin/<packageName>`.
 *
 * @param props - RPC client, read-only guard, optional controlled tab, and page opener callback.
 * @returns Catalog grid and Market panel view.
 */
export function PluginsHubPage(props: PluginsHubPageProps): JSX.Element {
  const queryClient = useQueryClient()
  const storeHubTab = useStudioStore((state) => state.pluginsHubTab)
  const setStoreHubTab = useStudioStore((state) => state.setPluginsHubTab)
  const activeTab = props.activeTab ?? storeHubTab
  const handleSelectTab = (tab: PluginsHubTab): void => {
    setStoreHubTab(tab)
    props.onChangeTab?.(tab)
  }

  const [keyword, setKeyword] = useState('')
  const [isConfiguredOnly, setIsConfiguredOnly] = useState(false)

  const catalogQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsCatalog,
    queryFn: ({ signal }) => props.rpcClient.call('plugins/catalog', {}, signal),
  })

  const quickToggleMutation = useMutation({
    mutationFn: (payload: { readonly id: string; readonly enabled: boolean }) =>
      props.rpcClient.call('plugins/toggle', payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
    },
  })

  const allItems = catalogQuery.data?.items ?? []

  const countsByCategory = useMemo(() => {
    const counts: Record<string, number> = { all: allItems.length }
    for (const item of allItems) {
      counts[item.manifest.category] = (counts[item.manifest.category] ?? 0) + 1
    }
    return counts
  }, [allItems])

  const filteredItems = useMemo(() => {
    if (activeTab === MARKET_HUB_TAB) return []
    const lowerQuery = keyword.trim().toLowerCase()
    return allItems.filter((item) => {
      if (activeTab !== DEFAULT_HUB_TAB && item.manifest.category !== activeTab) return false
      if (isConfiguredOnly && item.entries.length === 0) return false
      if (lowerQuery.length === 0) return true
      return (
        item.packageName.toLowerCase().includes(lowerQuery) ||
        item.manifest.displayName.toLowerCase().includes(lowerQuery) ||
        item.description.toLowerCase().includes(lowerQuery)
      )
    })
  }, [activeTab, allItems, isConfiguredOnly, keyword])

  return (
    <div data-testid="plugins-hub-page" className="min-h-full flex flex-col">
      <div className="px-6 pt-4 pb-0 bg-[var(--studio-surface)] studio-hairline-b space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--studio-ink-primary)]">
              插件中心与可视化配置
            </h2>
            <p className="text-xs text-[var(--studio-ink-secondary)]">
              所有系统底座能力与业务插件均按分类统一管理，点击卡片将进入该插件的专属工作台页面。
            </p>
          </div>
          {catalogQuery.data ? (
            <span className="px-2 py-1 text-[11px] studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]">
              schema v{catalogQuery.data.schemaVersion} · rev #{catalogQuery.data.rev}
            </span>
          ) : null}
        </div>

        <HubTabStrip
          activeTab={activeTab}
          countsByCategory={countsByCategory}
          onSelectTab={handleSelectTab}
        />
      </div>

      <div className="flex-1 p-6 max-w-6xl w-full mx-auto space-y-4">
        {activeTab === MARKET_HUB_TAB ? (
          <PluginMarketPanel
            rpcClient={props.rpcClient}
            isReadOnly={props.isReadOnly}
            onOpenInstalledPlugin={(packageName) =>
              props.onOpenPluginPage(packageName, undefined, DEFAULT_PLUGIN_OPEN_TAB)
            }
          />
        ) : (
          <>
            <CatalogFilterBar
              keyword={keyword}
              isConfiguredOnly={isConfiguredOnly}
              isFetching={catalogQuery.isFetching}
              onKeywordChange={setKeyword}
              onConfiguredOnlyChange={setIsConfiguredOnly}
              onRefresh={() => void catalogQuery.refetch()}
            />
            <PluginCatalogGrid
              items={filteredItems}
              isPending={catalogQuery.isPending}
              error={catalogQuery.error}
              isReadOnly={props.isReadOnly}
              isToggling={quickToggleMutation.isPending}
              onOpenMarket={() => handleSelectTab(MARKET_HUB_TAB)}
              onOpenPluginPage={props.onOpenPluginPage}
              onQuickToggle={(entryId, enabled) =>
                quickToggleMutation.mutate({ id: entryId, enabled })
              }
            />
          </>
        )}
      </div>
    </div>
  )
}
