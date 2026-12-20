import type { ControlPlaneInstalledPluginSummary } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, RefreshCw, Search, Store, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type JSX, useMemo, useState } from 'react'
import { PluginCatalogCard } from '../components/plugins/PluginCatalogCard.tsx'
import {
  StudioButton,
  type StudioTabItem,
  StudioTabStrip,
  useStudioToast,
} from '../components/ui/index.ts'
import { pickTransition, TAB_PANE_VARIANTS, TRANSITION_FEATHER_SETTLE } from '../lib/motion.ts'
import { PLUGIN_CATEGORIES, type PluginsHubTab } from '../lib/plugin-categories.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import { PluginMarketPanel } from './PluginMarketPanel.tsx'

const DEFAULT_HUB_TAB: PluginsHubTab = 'all'
const MARKET_HUB_TAB: PluginsHubTab = 'market'
const DEFAULT_PLUGIN_OPEN_TAB = 'config'
const UNKNOWN_ERROR_TEXT = '未知错误'
const HUB_TABS_LAYOUT_ID = 'plugins-hub-tabs'
const EMPTY_PLUGIN_ITEMS: readonly ControlPlaneInstalledPluginSummary[] = []

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : UNKNOWN_ERROR_TEXT
}

function renderTabCountBadge(count: number): JSX.Element | undefined {
  if (count <= 0) return undefined
  return <span className="text-[10px] studio-mono text-[var(--studio-ink-faint)]">{count}</span>
}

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
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--studio-ink-muted)] pointer-events-none" />
        <input
          type="text"
          aria-label="筛选已安装插件"
          value={props.keyword}
          onChange={(event) => props.onKeywordChange(event.target.value)}
          placeholder="按名称、包名或功能筛选…"
          className={`studio-input !pl-8 ${props.keyword.length > 0 ? '!pr-8' : ''}`}
        />
        {props.keyword.length > 0 && (
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={X}
            aria-label="清空筛选关键词"
            onClick={() => props.onKeywordChange('')}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-[var(--studio-ink-faint)]"
          />
        )}
      </div>

      <div className="flex items-center gap-3">
        <label className="inline-flex items-center gap-1.5 text-xs text-[var(--studio-ink-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={props.isConfiguredOnly}
            onChange={(event) => props.onConfiguredOnlyChange(event.target.checked)}
            className="accent-[var(--studio-accent)]"
          />
          <span>仅显示已配置</span>
        </label>
        <StudioButton
          variant="secondary"
          size="sm"
          icon={RefreshCw}
          isLoading={props.isFetching}
          onClick={props.onRefresh}
        >
          刷新
        </StudioButton>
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
        正在加载本地插件…
      </div>
    )
  }
  if (props.error) {
    return (
      <div
        role="alert"
        className="p-4 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        加载插件列表失败：{extractErrorMessage(props.error)}
      </div>
    )
  }
  if (props.items.length === 0) {
    return (
      <div className="py-12 text-center space-y-3 rounded-[var(--studio-radius-md)] border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)]">
        <p className="text-xs text-[var(--studio-ink-muted)]">当前分类下暂无匹配插件。</p>
        <StudioButton variant="primary" size="sm" icon={Store} onClick={props.onOpenMarket}>
          前往插件市场
        </StudioButton>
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
  const pushToast = useStudioToast()
  const isReducedMotion = useReducedMotion()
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
    onSuccess: (_result, variables) => {
      pushToast({
        tone: 'success',
        message: variables.enabled ? '插件已启用' : '插件已停用',
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
    },
    onError: (error: unknown) => {
      pushToast({
        tone: 'error',
        message: extractErrorMessage(error),
      })
    },
  })

  const allItems = catalogQuery.data?.items ?? EMPTY_PLUGIN_ITEMS

  const countsByCategory = useMemo(() => {
    const counts: Record<string, number> = { all: allItems.length }
    for (const item of allItems) {
      counts[item.manifest.category] = (counts[item.manifest.category] ?? 0) + 1
    }
    return counts
  }, [allItems])

  const tabItems: readonly StudioTabItem[] = useMemo(
    () => [
      {
        id: DEFAULT_HUB_TAB,
        label: '全部插件',
        badge: renderTabCountBadge(countsByCategory.all ?? 0),
      },
      ...PLUGIN_CATEGORIES.map((category) => ({
        id: category.id,
        label: category.label,
        badge: renderTabCountBadge(countsByCategory[category.id] ?? 0),
      })),
      { id: MARKET_HUB_TAB, label: '插件市场', icon: Store },
    ],
    [countsByCategory],
  )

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

  const paneTransition = pickTransition(isReducedMotion, TRANSITION_FEATHER_SETTLE)

  return (
    <div data-testid="plugins-hub-page" className="min-h-full flex flex-col">
      <div className="px-6 pt-4 pb-0 studio-glass studio-hairline-b space-y-2.5">
        <h2 className="studio-title text-base">插件中心</h2>
        <StudioTabStrip
          items={tabItems}
          activeId={activeTab}
          layoutGroupId={HUB_TABS_LAYOUT_ID}
          ariaLabel="插件分类标签"
          onSelect={(tabId) => handleSelectTab(tabId as PluginsHubTab)}
        />
      </div>

      <div className="flex-1 p-6 max-w-6xl w-full mx-auto">
        <AnimatePresence mode="wait">
          {activeTab === MARKET_HUB_TAB ? (
            <motion.div
              key="market"
              variants={TAB_PANE_VARIANTS}
              initial="hidden"
              animate="visible"
              exit="exit"
              transition={paneTransition}
            >
              <PluginMarketPanel
                rpcClient={props.rpcClient}
                isReadOnly={props.isReadOnly}
                onOpenInstalledPlugin={(packageName) =>
                  props.onOpenPluginPage(packageName, undefined, DEFAULT_PLUGIN_OPEN_TAB)
                }
              />
            </motion.div>
          ) : (
            <motion.div
              key="catalog"
              variants={TAB_PANE_VARIANTS}
              initial="hidden"
              animate="visible"
              exit="exit"
              transition={paneTransition}
              className="space-y-4"
            >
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
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}
