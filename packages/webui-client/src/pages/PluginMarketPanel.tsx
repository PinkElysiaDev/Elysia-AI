import type {
  ControlPlaneMarketPackageDetail,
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
import { type JSX, useEffect, useState } from 'react'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSelect,
  StudioSlideOver,
  useStudioToast,
} from '../components/ui/index.ts'
import { extractErrorMessage } from '../lib/display-labels.ts'
import { getPluginCategoryMeta, PLUGIN_CATEGORIES } from '../lib/plugin-categories.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { type PluginInstallLogEntry, useStudioStore } from '../lib/store.ts'

const MARKET_SEARCH_LIMIT = 30
const SEARCH_DEBOUNCE_MS = 300
const DETAIL_SLIDE_OVER_WIDTH_PX = 520
const KEY_SUBMIT_SEARCH = 'Enter'
const REGISTRY_PROBING_LABEL = '正在选择最快的镜像…'
const UNKNOWN_ERROR_TEXT = '未知错误'
const NETWORK_UNREACHABLE_TEXT = '网络不可达'

const PACKAGE_PREFIX_PATTERN = /^(?:@elysia-ai\/(?:plugin-)?|elysia-ai-plugin-|@[^/]+\/)/
const INSTALL_LOG_STREAM_CLASS: Readonly<Record<PluginInstallLogEntry['stream'], string>> = {
  stderr: 'text-[var(--studio-danger)]',
  system: 'text-[var(--studio-info)] font-medium',
  stdout: 'text-[var(--studio-ink-primary)]',
}

function formatMarketDisplayName(packageName: string): string {
  const trimmed = packageName.replace(PACKAGE_PREFIX_PATTERN, '').trim()
  if (trimmed.length === 0) return packageName
  return trimmed
    .split(/[-_]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
    .join(' ')
}

/** Props accepted by {@link PluginMarketPanel}. */
export interface PluginMarketPanelProps {
  /** Strongly typed RPC client powering market search, detail lookup, and installs. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Disables package installation controls for read-only `observer` principals. */
  readonly isReadOnly: boolean
  /** Callback opening the dedicated configuration page for an installed plugin. */
  readonly onOpenInstalledPlugin: (packageName: string) => void
}

function InstallLogConsole(props: {
  readonly logs: readonly PluginInstallLogEntry[]
  readonly onClear: () => void
}): JSX.Element | null {
  if (props.logs.length === 0) return null
  return (
    <div data-testid="plugin-install-log-console" className="studio-crystal overflow-hidden">
      <div className="px-3.5 py-2 flex items-center justify-between bg-[var(--studio-surface-subtle)] studio-hairline-b">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--studio-ink-primary)]">
          <Terminal className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
          <span>安装日志（{props.logs.length} 行）</span>
        </span>
        <StudioButton variant="ghost" size="xs" icon={Trash2} onClick={props.onClear}>
          清空日志
        </StudioButton>
      </div>
      <div className="p-3 max-h-52 overflow-y-auto bg-[var(--studio-canvas)] studio-mono text-[11px] space-y-0.5">
        {props.logs.map((entry, idx) => (
          <div
            key={`${entry.jobId}-${String(entry.timestamp)}-${String(idx)}`}
            className={INSTALL_LOG_STREAM_CLASS[entry.stream]}
          >
            {entry.line}
          </div>
        ))}
      </div>
    </div>
  )
}

function MarketDetailBody(props: {
  readonly detail: ControlPlaneMarketPackageDetail | undefined
  readonly isPending: boolean
  readonly error: unknown
}): JSX.Element | null {
  if (props.isPending) {
    return (
      <div className="flex items-center gap-2 py-6 text-xs text-[var(--studio-ink-muted)]">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--studio-accent)]" />
        正在获取插件详情…
      </div>
    )
  }
  if (props.error) {
    return (
      <div role="alert" className="text-xs text-[var(--studio-danger)]">
        获取详情失败：{extractErrorMessage(props.error, UNKNOWN_ERROR_TEXT)}
      </div>
    )
  }
  const { detail } = props
  if (!detail) return null
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="studio-mono text-[var(--studio-ink-muted)]">v{detail.latestVersion}</span>
        {detail.isOfficial && (
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--studio-ok)]">
            <LunarDiamondDot tone="ok" />
            官方插件
          </span>
        )}
        {detail.author && (
          <span className="text-[11px] text-[var(--studio-ink-secondary)]">
            作者：{detail.author}
          </span>
        )}
        {detail.license && (
          <span className="text-[11px] text-[var(--studio-ink-secondary)]">
            协议：{detail.license}
          </span>
        )}
      </div>

      {detail.description && (
        <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
          {detail.description}
        </p>
      )}

      {(detail.homepage || detail.repositoryUrl) && (
        <div className="flex flex-wrap items-center gap-4 text-xs">
          {detail.homepage && (
            <a
              href={detail.homepage}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[var(--studio-accent)] hover:underline"
            >
              主页 <ExternalLink className="w-3 h-3" />
            </a>
          )}
          {detail.repositoryUrl && (
            <a
              href={detail.repositoryUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[var(--studio-accent)] hover:underline"
            >
              仓库 <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      )}

      {detail.readmeExcerpt && (
        <div className="space-y-1.5">
          <div className="studio-overline">说明文档</div>
          <pre className="p-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[11px] leading-relaxed whitespace-pre-wrap break-words text-[var(--studio-ink-secondary)] overflow-x-auto overflow-y-hidden">
            {detail.readmeExcerpt}
          </pre>
        </div>
      )}
    </div>
  )
}

function MarketPackageDetailSlideOver(props: {
  readonly packageName: string | null
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isInstalling: boolean
  readonly onClose: () => void
  readonly onInstall: (packageSpec: string, shouldAutoEnable: boolean) => void
}): JSX.Element {
  const packageName = props.packageName
  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsMarketDetail(packageName ?? ''),
    queryFn: ({ signal }) =>
      props.rpcClient.call('plugins/marketDetail', { packageName: packageName ?? '' }, signal),
    enabled: packageName !== null,
  })

  const detail = detailQuery.data?.detail
  const displayName =
    detail?.manifest?.displayName ?? (packageName ? formatMarketDisplayName(packageName) : '')

  const footer =
    detail && !props.isReadOnly ? (
      <>
        <StudioButton
          variant="secondary"
          size="sm"
          disabled={props.isInstalling}
          onClick={() => props.onInstall(detail.packageName, false)}
        >
          仅安装插件包
        </StudioButton>
        <StudioButton
          variant="primary"
          size="sm"
          icon={Download}
          isLoading={props.isInstalling}
          onClick={() => props.onInstall(detail.packageName, true)}
        >
          {props.isInstalling ? '安装中…' : '安装并启用'}
        </StudioButton>
      </>
    ) : undefined

  return (
    <StudioSlideOver
      isOpen={packageName !== null}
      onClose={props.onClose}
      widthPx={DETAIL_SLIDE_OVER_WIDTH_PX}
      title={displayName}
      description={packageName ?? undefined}
      footer={footer}
      testId="market-package-detail-drawer"
    >
      <MarketDetailBody
        detail={detail}
        isPending={detailQuery.isPending}
        error={detailQuery.error}
      />
    </StudioSlideOver>
  )
}

function MarketCardAction(props: {
  readonly isInstalled: boolean
  readonly isReadOnly: boolean
  readonly isInstallingThis: boolean
  readonly isAnyInstalling: boolean
  readonly onConfigure: () => void
  readonly onInstall: (shouldAutoEnable: boolean) => void
}): JSX.Element | null {
  if (props.isInstalled) {
    return (
      <StudioButton variant="secondary" size="xs" icon={Settings} onClick={props.onConfigure}>
        去配置
      </StudioButton>
    )
  }
  if (props.isReadOnly) return null
  return (
    <StudioButton
      variant="primary"
      size="xs"
      icon={Download}
      disabled={props.isAnyInstalling}
      isLoading={props.isInstallingThis}
      onClick={() => props.onInstall(true)}
    >
      {props.isInstallingThis ? '安装中…' : '安装'}
    </StudioButton>
  )
}

function MarketItemCard(props: {
  readonly item: ControlPlaneMarketSearchItem
  readonly isReadOnly: boolean
  readonly isInstallingThis: boolean
  readonly isAnyInstalling: boolean
  readonly onInspect: () => void
  readonly onInstall: (shouldAutoEnable: boolean) => void
  readonly onConfigure: () => void
}): JSX.Element {
  const { item } = props
  const categoryMeta = getPluginCategoryMeta(item.category)
  const displayName = formatMarketDisplayName(item.packageName)

  return (
    <div
      data-market-package={item.packageName}
      className="studio-crystal p-4 flex flex-col justify-between gap-3"
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[var(--studio-ink-primary)] truncate">
              {displayName}
            </h3>
            <div className="text-[11px] studio-mono text-[var(--studio-ink-faint)] truncate">
              {item.packageName}
            </div>
          </div>
          <span className="text-[11px] studio-mono text-[var(--studio-ink-muted)] shrink-0">
            v{item.version}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--studio-ink-faint)]">
          <span>{categoryMeta.shortLabel}</span>
          {item.isOfficial ? (
            <span className="inline-flex items-center gap-1 text-[var(--studio-ok)]">
              <ShieldCheck className="w-3 h-3" />
              官方
            </span>
          ) : (
            <span>社区</span>
          )}
          {item.isInstalled && (
            <span className="inline-flex items-center gap-1 text-[var(--studio-accent)]">
              <CheckCircle2 className="w-3 h-3" />
              已安装
            </span>
          )}
        </div>

        {item.description.trim().length > 0 && (
          <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)] line-clamp-2">
            {item.description}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 pt-2.5 studio-hairline-t">
        <StudioButton variant="ghost" size="xs" icon={Info} onClick={props.onInspect}>
          详情
        </StudioButton>

        <div className="flex items-center gap-1.5">
          <MarketCardAction
            isInstalled={item.isInstalled}
            isReadOnly={props.isReadOnly}
            isInstallingThis={props.isInstallingThis}
            isAnyInstalling={props.isAnyInstalling}
            onConfigure={props.onConfigure}
            onInstall={props.onInstall}
          />
        </div>
      </div>
    </div>
  )
}

function MarketResultsSection(props: {
  readonly items: readonly ControlPlaneMarketSearchItem[]
  readonly isPending: boolean
  readonly error: unknown
  readonly isReadOnly: boolean
  readonly installingSpec: string | null
  readonly isAnyInstalling: boolean
  readonly onInspect: (packageName: string) => void
  readonly onInstall: (packageSpec: string, shouldAutoEnable: boolean) => void
  readonly onConfigure: (packageName: string) => void
}): JSX.Element {
  if (props.isPending) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--studio-ink-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        正在检索插件市场…
      </div>
    )
  }
  if (props.error) {
    return (
      <div
        role="alert"
        className="p-4 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        市场检索失败：{extractErrorMessage(props.error, NETWORK_UNREACHABLE_TEXT)}
      </div>
    )
  }
  if (props.items.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-[var(--studio-ink-muted)] rounded-[var(--studio-radius-md)] border border-dashed border-[var(--studio-hairline-strong)]">
        未找到匹配的插件，可尝试更换关键词或按包名直接安装。
      </div>
    )
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {props.items.map((item) => (
        <MarketItemCard
          key={item.packageName}
          item={item}
          isReadOnly={props.isReadOnly}
          isInstallingThis={props.installingSpec === item.packageName}
          isAnyInstalling={props.isAnyInstalling}
          onInspect={() => props.onInspect(item.packageName)}
          onInstall={(shouldAutoEnable) => props.onInstall(item.packageName, shouldAutoEnable)}
          onConfigure={() => props.onConfigure(item.packageName)}
        />
      ))}
    </div>
  )
}

function MarketSearchToolbar(props: {
  readonly searchInput: string
  readonly categoryFilter: ControlPlanePluginCategory | ''
  readonly registryLabel: string
  readonly manualPackageSpec: string
  readonly isReadOnly: boolean
  readonly isFetching: boolean
  readonly isInstalling: boolean
  readonly onSearchInputChange: (nextValue: string) => void
  readonly onSubmitSearch: () => void
  readonly onClearSearch: () => void
  readonly onCategoryFilterChange: (nextCategory: ControlPlanePluginCategory | '') => void
  readonly onRefresh: () => void
  readonly onManualPackageSpecChange: (nextValue: string) => void
  readonly onInstallManualPackage: () => void
}): JSX.Element {
  return (
    <div className="studio-crystal p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <StudioInput
          type="text"
          size="sm"
          icon={Search}
          aria-label="搜索插件市场"
          value={props.searchInput}
          onChange={(event) => props.onSearchInputChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === KEY_SUBMIT_SEARCH) props.onSubmitSearch()
          }}
          placeholder="搜索官方或社区插件…"
          wrapperClassName="flex-1 min-w-[220px]"
          trailing={
            props.searchInput.length > 0 ? (
              <StudioButton
                variant="ghost"
                size="xs"
                isIconOnly
                icon={X}
                aria-label="清空搜索"
                onClick={props.onClearSearch}
                className="text-[var(--studio-ink-faint)]"
              />
            ) : undefined
          }
        />
        <StudioSelect
          size="sm"
          aria-label="按市场分类筛选"
          value={props.categoryFilter}
          onChange={(event) =>
            props.onCategoryFilterChange(event.target.value as ControlPlanePluginCategory | '')
          }
          wrapperClassName="w-auto min-w-[132px]"
        >
          <option value="">全部分类</option>
          {PLUGIN_CATEGORIES.map((category) => (
            <option key={category.id} value={category.id}>
              {category.label}
            </option>
          ))}
        </StudioSelect>
        <StudioButton variant="primary" size="sm" onClick={props.onSubmitSearch}>
          搜索市场
        </StudioButton>
        <StudioButton
          variant="secondary"
          size="sm"
          isIconOnly
          icon={RefreshCw}
          isLoading={props.isFetching}
          aria-label="刷新市场列表"
          onClick={props.onRefresh}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 studio-hairline-t text-[11px] text-[var(--studio-ink-muted)]">
        <span>
          当前源：
          <span className="studio-mono text-[var(--studio-ink-secondary)]">
            {props.registryLabel}
          </span>
        </span>

        {!props.isReadOnly && (
          <div className="flex items-center gap-1.5">
            <StudioInput
              type="text"
              size="xs"
              isMono
              aria-label="按包名直接安装"
              value={props.manualPackageSpec}
              onChange={(event) => props.onManualPackageSpecChange(event.target.value)}
              placeholder="按包名安装，如 elysia-ai-plugin-xxx"
              className="w-56"
            />
            <StudioButton
              variant="secondary"
              size="xs"
              icon={Download}
              disabled={props.isInstalling || props.manualPackageSpec.trim().length === 0}
              onClick={props.onInstallManualPackage}
            >
              安装指定包
            </StudioButton>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Built-in live npm Plugin Market view searching official and community Elysia plugins
 * with 300ms debounced search, slide-over package details, and WS install log streaming.
 */
export function PluginMarketPanel(props: PluginMarketPanelProps): JSX.Element {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()
  const installLogs = useStudioStore((state) => state.pluginInstallLogs)
  const clearInstallLogs = useStudioStore((state) => state.clearPluginInstallLogs)

  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<ControlPlanePluginCategory | ''>('')
  const [manualPackageSpec, setManualPackageSpec] = useState('')
  const [inspectPackage, setInspectPackage] = useState<string | null>(null)
  const [installingSpec, setInstallingSpec] = useState<string | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const marketQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginsMarketSearch(debouncedQuery, categoryFilter),
    queryFn: ({ signal }) =>
      props.rpcClient.call(
        'plugins/marketSearch',
        {
          ...(debouncedQuery.trim().length > 0 ? { query: debouncedQuery.trim() } : {}),
          ...(categoryFilter !== '' ? { category: categoryFilter } : {}),
          size: MARKET_SEARCH_LIMIT,
        },
        signal,
      ),
  })

  const installMutation = useMutation({
    mutationFn: async (input: {
      readonly packageSpec: string
      readonly shouldAutoEnable: boolean
    }) => {
      setInstallingSpec(input.packageSpec)
      return props.rpcClient.call('plugins/install', {
        packageSpec: input.packageSpec,
        autoAddEntry: input.shouldAutoEnable,
        enableEntry: input.shouldAutoEnable,
      })
    },
    onSuccess: (result) => {
      setManualPackageSpec('')
      pushToast({
        tone: 'success',
        message: `插件 ${result.packageName}${result.installedVersion ? `@${result.installedVersion}` : ''} 安装成功`,
        ...(result.addedEntryId ? { description: `已自动添加配置「${result.addedEntryId}」` } : {}),
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
      void marketQuery.refetch()
    },
    onError: (error: unknown) => {
      pushToast({
        tone: 'error',
        message: `安装失败：${extractErrorMessage(error, UNKNOWN_ERROR_TEXT)}`,
      })
    },
    onSettled: () => {
      setInstallingSpec(null)
    },
  })

  const clearSearch = (): void => {
    setSearchInput('')
    setDebouncedQuery('')
  }

  return (
    <div data-testid="plugin-market-panel" className="space-y-4">
      <MarketSearchToolbar
        searchInput={searchInput}
        categoryFilter={categoryFilter}
        registryLabel={marketQuery.data?.registry ?? REGISTRY_PROBING_LABEL}
        manualPackageSpec={manualPackageSpec}
        isReadOnly={props.isReadOnly}
        isFetching={marketQuery.isFetching}
        isInstalling={installMutation.isPending}
        onSearchInputChange={setSearchInput}
        onSubmitSearch={() => setDebouncedQuery(searchInput)}
        onClearSearch={clearSearch}
        onCategoryFilterChange={setCategoryFilter}
        onRefresh={() => void marketQuery.refetch()}
        onManualPackageSpecChange={setManualPackageSpec}
        onInstallManualPackage={() =>
          installMutation.mutate({
            packageSpec: manualPackageSpec.trim(),
            shouldAutoEnable: true,
          })
        }
      />

      <InstallLogConsole logs={installLogs} onClear={clearInstallLogs} />

      <MarketPackageDetailSlideOver
        packageName={inspectPackage}
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        isInstalling={installMutation.isPending}
        onClose={() => setInspectPackage(null)}
        onInstall={(packageSpec, shouldAutoEnable) =>
          installMutation.mutate({ packageSpec, shouldAutoEnable })
        }
      />

      <MarketResultsSection
        items={marketQuery.data?.items ?? []}
        isPending={marketQuery.isPending}
        error={marketQuery.error}
        isReadOnly={props.isReadOnly}
        installingSpec={installingSpec}
        isAnyInstalling={installMutation.isPending}
        onInspect={setInspectPackage}
        onInstall={(packageSpec, shouldAutoEnable) =>
          installMutation.mutate({ packageSpec, shouldAutoEnable })
        }
        onConfigure={props.onOpenInstalledPlugin}
      />
    </div>
  )
}
